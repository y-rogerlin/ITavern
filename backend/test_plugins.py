"""Plugin architecture tests: integrity + publisher-signature zip validation, lifecycle HTTP API, static assets, CLI.

Run: python -m unittest backend.test_plugins -v
All state, including the throwaway test publisher key, lives in temporary directories; production
data and the release signing key are never touched. Dedicated trust-boundary regressions live in
backend.test_plugin_signing.
"""
from __future__ import annotations

import atexit
import base64
import contextlib
import hashlib
import http.client
import io
import json
import os
import pathlib
import shutil
import sqlite3
import stat
import subprocess
import sys
import tempfile
import threading
import unittest
import warnings
import zipfile
from unittest import mock

from backend import main as backend_main
from backend.plugins import MAX_PACKAGE_BYTES, PluginError, decode_base64_package, validate_package
from tools.sign_plugin_package import generate_keypair, load_signing_key, sign_plugin_manifest

ROOT = pathlib.Path(__file__).resolve().parent.parent
_TEST_KEYS_DIR = pathlib.Path(tempfile.mkdtemp(prefix="itavern-plugin-test-keys-"))
atexit.register(shutil.rmtree, _TEST_KEYS_DIR, True)
_TEST_PRIVATE_KEY = _TEST_KEYS_DIR / "publisher-private.pem"
_TEST_TRUST_FILE = _TEST_KEYS_DIR / "trusted-publishers.json"
generate_keypair(_TEST_PRIVATE_KEY, _TEST_TRUST_FILE, "test-release")
_TEST_SIGNING_KEY = load_signing_key(_TEST_PRIVATE_KEY)
PLACEHOLDER_HTML = b"<!doctype html><html><body><div id=\"stage-test\">stage plugin frontend placeholder</div></body></html>"
PLACEHOLDER_JS = b"window.__stagePluginTest = true;\n"
DEMO_HTML = b"<!doctype html><html><body><h1>Demo frontend-only plugin</h1></body></html>"
DEMO_JS = b"console.log('demo plugin');\n"


def build_zip(entries) -> bytes:
    buffer = io.BytesIO()
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
            for entry in entries:
                if isinstance(entry, tuple) and len(entry) == 3:
                    name, data, attr = entry
                    info = zipfile.ZipInfo(name, date_time=(2026, 1, 1, 0, 0, 0))
                    info.create_system = 3
                    info.external_attr = attr
                    archive.writestr(info, data)
                else:
                    name, data = entry
                    archive.writestr(name, data)
    return buffer.getvalue()


def rewrite_zip(raw: bytes, replacements: dict[str, bytes] | None = None, additions: dict[str, bytes] | None = None, removals=()) -> bytes:
    output = io.BytesIO()
    with zipfile.ZipFile(io.BytesIO(raw)) as source, zipfile.ZipFile(output, "w", zipfile.ZIP_DEFLATED) as target:
        for info in source.infolist():
            if info.filename in removals:
                continue
            data = source.read(info.filename)
            if replacements and info.filename in replacements:
                data = replacements[info.filename]
            target.writestr(info.filename, data)
        for name, data in (additions or {}).items():
            target.writestr(name, data)
    return output.getvalue()


def make_demo_zip(*, pid: str = "demo", version: str = "1.0.0", files: dict[str, bytes] | None = None,
                  manifest_change=None, hash_overrides: dict[str, str] | None = None,
                  extra_entries: list[tuple[str, bytes]] | None = None, include_frontend: bool = True,
                  include_manifest: bool = True, sign: bool = True, signing_key=None) -> bytes:
    files = dict(files if files is not None else {"frontend/index.html": DEMO_HTML, "frontend/assets/app.js": DEMO_JS})
    manifest = {
        "id": pid, "name": "Demo Plugin", "description": "frontend-only test plugin", "version": version,
        "apiVersion": 1, "capabilities": ["ui"],
        "files": [{"path": path, "sha256": hashlib.sha256(data).hexdigest(), "size": len(data)} for path, data in sorted(files.items())],
    }
    if include_frontend:
        manifest["frontend"] = {"path": "frontend", "entry": "index.html"}
    if hash_overrides:
        for entry in manifest["files"]:
            if entry["path"] in hash_overrides:
                entry["sha256"] = hash_overrides[entry["path"]]
    if manifest_change:
        manifest_change(manifest)
    if sign:
        manifest = sign_plugin_manifest(manifest, _TEST_SIGNING_KEY if signing_key is None else signing_key)
    entries: list[tuple[str, bytes]] = []
    if include_manifest:
        entries.append(("plugin.json", (json.dumps(manifest, ensure_ascii=False, indent=2) + "\n").encode("utf-8")))
    entries.extend(files.items())
    entries.extend(extra_entries or [])
    return build_zip(entries)


def make_stage_package(source_dir: pathlib.Path | None = None, *, signed: bool = True) -> bytes:
    from tools.package_stage_plugin import build_stage_package_bytes
    with tempfile.TemporaryDirectory(prefix="itavern-stage-fe-") as frontend:
        fe = pathlib.Path(frontend)
        (fe / "assets").mkdir()
        (fe / "index.html").write_bytes(PLACEHOLDER_HTML)
        (fe / "assets" / "app.js").write_bytes(PLACEHOLDER_JS)
        raw, _manifest = build_stage_package_bytes(
            source_dir=source_dir or (ROOT / "plugins" / "stage"), frontend_dir=fe,
            signing_key=_TEST_SIGNING_KEY if signed else None, allow_unsigned=not signed,
        )
    return raw


class Api:
    def __init__(self, port: int):
        self.port = port

    def request(self, method: str, path: str, body=None, raw: bytes | None = None, headers: dict[str, str] | None = None, timeout: float = 30.0):
        hdrs = dict(headers or {})
        payload = raw
        if payload is None and body is not None:
            payload = json.dumps(body, ensure_ascii=False).encode("utf-8")
            hdrs.setdefault("Content-Type", "application/json")
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=timeout)
        try:
            conn.request(method, path, body=payload, headers=hdrs)
            response = conn.getresponse()
            data = response.read()
            status = response.status
            response_headers = {k.lower(): v for k, v in response.getheaders()}
        finally:
            conn.close()
        try:
            parsed = json.loads(data.decode("utf-8")) if data else None
        except Exception:
            parsed = None
        return status, response_headers, data, parsed


@contextlib.contextmanager
def running_server(root: pathlib.Path, *, catalog: pathlib.Path | None = None):
    server = backend_main.create_server(
        "127.0.0.1", 0, site_dir=str(ROOT / "dist"), data_dir=str(root / "data"), auth_enabled=False,
        plugins_dir=str(root / "plugins"), package_dir=str(catalog if catalog is not None else (root / "catalog")),
    )
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield Api(port), server, root / "data", root / "plugins", catalog if catalog is not None else root / "catalog"
    finally:
        server.shutdown()
        manager = getattr(server, "plugin_manager", None)
        if manager is not None:
            manager.shutdown()
        server.server_close()
        thread.join(timeout=5)


def call(api: Api, method: str, path: str, body=None, **kwargs):
    status, headers, raw, parsed = api.request(method, path, body=body, **kwargs)
    return status, headers, raw, parsed


class PackageValidationTests(unittest.TestCase):
    def setUp(self):
        patcher = mock.patch.dict(os.environ, {"LIN_TAVERN_PLUGIN_TRUSTED_KEYS": str(_TEST_TRUST_FILE)})
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_valid_frontend_only_package(self):
        raw = make_demo_zip()
        package = validate_package(raw)
        self.assertEqual(package.manifest["id"], "demo")
        self.assertEqual(package.manifest["version"], "1.0.0")
        self.assertEqual(package.manifest["backend"], None)
        self.assertEqual(package.manifest["frontend"], {"path": "frontend", "entry": "index.html"})
        self.assertEqual(set(package.files), {"frontend/index.html", "frontend/assets/app.js"})
        self.assertEqual(package.sha256, hashlib.sha256(raw).hexdigest())
        self.assertEqual(json.loads(package.manifest_bytes.decode("utf-8"))["id"], "demo")
        self.assertEqual(len(base64.b64decode(package.manifest["signature"], validate=True)), 64)

    def test_real_stage_package_is_deterministic_and_complete(self):
        first = make_stage_package()
        second = make_stage_package()
        self.assertEqual(first, second)
        package = validate_package(first)
        manifest = package.manifest
        self.assertEqual(manifest["id"], "stage")
        self.assertEqual(manifest["version"], "2.0.1")
        self.assertEqual(manifest["apiVersion"], 1)
        self.assertEqual(manifest["capabilities"], ["stage"])
        self.assertEqual(manifest["backend"], {"path": "backend", "package": "stage", "module": "stage.service", "service": "StageService"})
        self.assertEqual(manifest["frontend"], {"path": "frontend", "entry": "index.html"})
        self.assertEqual(len(base64.b64decode(manifest["signature"], validate=True)), 64)
        paths = set(package.files)
        for required in ("backend/stage/__init__.py", "backend/stage/service.py", "backend/stage/store.py", "backend/stage/show.py", "backend/stage/schema.sql", "frontend/index.html", "frontend/assets/app.js"):
            self.assertIn(required, paths)
        self.assertNotIn("plugin.json", paths)
        for rel in paths:
            self.assertTrue(rel.startswith("backend/stage/") or rel.startswith("frontend/"), rel)
            self.assertNotIn("__pycache__", rel)
            self.assertFalse(rel.endswith((".pyc", ".pyo")), rel)
        # No core modules outside the plugin backend package are smuggled in.
        self.assertFalse(any(rel.startswith("backend/database/") or rel.startswith("backend/main") for rel in paths))

    def test_rejects_unsafe_archive_paths(self):
        for bad in ("../evil.txt", "/tmp/evil.txt", "frontend\\..\\evil.js", "C:/evil.txt", "frontend/./index.html", "frontend/../evil.txt", "frontend/aux.js", "frontend/a:b.js"):
            with self.subTest(bad=bad):
                raw = build_zip([(bad, b"x"), ("plugin.json", b"{}")])
                with self.assertRaises(PluginError) as ctx:
                    validate_package(raw)
                self.assertEqual(ctx.exception.code, "invalid_path")

    def test_rejects_symlink_and_duplicate_entries(self):
        manifest = {"id": "demo", "name": "Demo", "description": "", "version": "1.0.0", "apiVersion": 1, "frontend": "frontend/index.html",
                    "files": [{"path": "frontend/index.html", "sha256": hashlib.sha256(DEMO_HTML).hexdigest()}]}
        manifest_bytes = json.dumps(manifest).encode("utf-8")
        symlink = build_zip([("frontend/link", b"../plugin.json", (stat.S_IFLNK | 0o777) << 16), ("plugin.json", manifest_bytes), ("frontend/index.html", DEMO_HTML)])
        with self.assertRaises(PluginError) as ctx:
            validate_package(symlink)
        self.assertEqual(ctx.exception.code, "invalid_path")
        duplicate = build_zip([("plugin.json", manifest_bytes), ("frontend/index.html", DEMO_HTML), ("frontend/INDEX.HTML", DEMO_HTML)])
        with self.assertRaises(PluginError) as ctx:
            validate_package(duplicate)
        self.assertEqual(ctx.exception.code, "invalid_path")

    def test_rejects_checksum_size_unlisted_and_missing_files(self):
        with self.assertRaises(PluginError) as ctx:
            validate_package(make_demo_zip(hash_overrides={"frontend/assets/app.js": "0" * 64}))
        self.assertEqual(ctx.exception.code, "checksum_mismatch")
        with self.assertRaises(PluginError) as ctx:
            validate_package(make_demo_zip(hash_overrides={"frontend/assets/app.js": "not-a-sha"}))
        self.assertEqual(ctx.exception.code, "invalid_manifest")

        def wrong_size(manifest):
            for entry in manifest["files"]:
                if entry["path"] == "frontend/assets/app.js":
                    entry["size"] = entry["size"] + 5
        with self.assertRaises(PluginError) as ctx:
            validate_package(make_demo_zip(manifest_change=wrong_size))
        self.assertEqual(ctx.exception.code, "checksum_mismatch")
        with self.assertRaises(PluginError) as ctx:
            validate_package(make_demo_zip(extra_entries=[("frontend/extra.js", b"smuggled")]))
        self.assertEqual(ctx.exception.code, "unlisted_file")

        def missing_file(manifest):
            manifest["files"].append({"path": "frontend/missing.js", "sha256": "a" * 64})
        with self.assertRaises(PluginError) as ctx:
            validate_package(make_demo_zip(manifest_change=missing_file))
        self.assertEqual(ctx.exception.code, "missing_file")

    def test_rejects_bad_manifest_non_zip_and_oversize(self):
        for raw in (b"", b"not a zip at all"):
            with self.assertRaises(PluginError) as ctx:
                validate_package(raw)
            self.assertEqual(ctx.exception.code, "invalid_zip")
        with self.assertRaises(PluginError) as ctx:
            validate_package(b"x" * (MAX_PACKAGE_BYTES + 1))
        self.assertEqual(ctx.exception.code, "package_too_large")
        self.assertEqual(ctx.exception.status, 413)
        with self.assertRaises(PluginError) as ctx:
            validate_package(build_zip([("frontend/index.html", DEMO_HTML)]))
        self.assertEqual(ctx.exception.code, "invalid_manifest")
        with self.assertRaises(PluginError) as ctx:
            validate_package(build_zip([("plugin.json", b"{broken")]))
        self.assertEqual(ctx.exception.code, "invalid_manifest")
        with self.assertRaises(PluginError) as ctx:
            validate_package(make_demo_zip(manifest_change=lambda m: m.update(apiVersion=2)))
        self.assertEqual(ctx.exception.code, "unsupported_api_version")
        with self.assertRaises(PluginError) as ctx:
            validate_package(make_demo_zip(manifest_change=lambda m: m.update(id="Bad_ID")))
        self.assertEqual(ctx.exception.code, "invalid_manifest")
        with self.assertRaises(PluginError) as ctx:
            validate_package(make_demo_zip(manifest_change=lambda m: m.update(backend={"path": "backend", "package": "stage", "module": "stage.service", "service": "StageService"})))
        self.assertEqual(ctx.exception.code, "unsupported_plugin")
        with self.assertRaises(PluginError) as ctx:
            validate_package(make_demo_zip(pid="stage", manifest_change=lambda m: m.update(backend={"path": "backend", "package": "stage", "module": "stage.service", "service": "StageService"}, capabilities=["stage"])))
        self.assertEqual(ctx.exception.code, "invalid_manifest")  # missing backend/frontend source files

    def test_base64_decoder(self):
        raw = make_demo_zip()
        self.assertEqual(decode_base64_package(base64.b64encode(raw).decode("ascii")), raw)
        self.assertEqual(decode_base64_package("data:application/zip;base64," + base64.b64encode(raw).decode("ascii")), raw)
        for bad in ("!!!not-base64!!!", "", None, 123):
            with self.assertRaises(PluginError) as ctx:
                decode_base64_package(bad)
            self.assertEqual(ctx.exception.code, "invalid_base64")


class PluginHttpTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.stage_raw = make_stage_package()
        cls.stage_sha = hashlib.sha256(cls.stage_raw).hexdigest()
        cls.demo_raw = make_demo_zip()

    def setUp(self):
        patcher = mock.patch.dict(os.environ, {"LIN_TAVERN_PLUGIN_TRUSTED_KEYS": str(_TEST_TRUST_FILE)})
        patcher.start()
        self.addCleanup(patcher.stop)
        self.tmp = pathlib.Path(tempfile.mkdtemp(prefix="itavern-plugin-test-"))
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        self.data = self.tmp / "data"
        self.plugins = self.tmp / "plugins"
        self.catalog = self.tmp / "catalog"

    def publish_stage(self) -> pathlib.Path:
        self.catalog.mkdir(parents=True, exist_ok=True)
        target = self.catalog / "stage-2.0.1.itavern-plugin.zip"
        target.write_bytes(self.stage_raw)
        return target

    def create_stage_session(self, api: Api) -> str:
        status, _, _, char = call(api, "POST", "/api/characters", {"id": "plugin-test-char", "name": "Plugin Test Character", "description": "A character for plugin persistence tests."})
        self.assertIn(status, (200, 201), char)
        status, _, _, _ = call(api, "PATCH", "/api/settings", {"stage": {"enabled": True}})
        self.assertEqual(status, 200)
        status, _, _, session = call(api, "POST", "/api/stage/sessions", {"characterIds": ["plugin-test-char"], "title": "Plugin persistence session"})
        self.assertEqual(status, 200, session)
        sid = session["id"]
        self.assertTrue(isinstance(sid, str) and sid)
        return sid

    def test_fresh_core_is_healthy_without_stage_plugin(self):
        with running_server(self.tmp) as (api, server, data, plugins, catalog):
            self.assertIsNone(backend_main.STAGE)
            self.assertIsNone(server.stage)
            self.assertIs(backend_main.PLUGIN_MANAGER, server.plugin_manager)
            status, _, _, health = call(api, "GET", "/api/health")
            self.assertEqual(status, 200)
            self.assertTrue(health["ok"])
            status, _, _, listing = call(api, "GET", "/api/plugins")
            self.assertEqual(status, 200)
            self.assertEqual(listing, {"items": [], "available": []})
            for method, path, body in (("GET", "/api/stage/sessions", None), ("GET", "/api/stage/cast", None), ("GET", "/api/stage/maintenance", None),
                                       ("POST", "/api/stage/sessions", {}), ("POST", "/api/stage/cast/manual", {}),
                                       ("PATCH", "/api/stage/sessions/abc/pacing", {}), ("DELETE", "/api/stage/sessions/abc", None)):
                with self.subTest(method=method, path=path):
                    status, _, _, payload = call(api, method, path, body)
                    self.assertEqual(status, 404)
                    self.assertEqual(payload["code"], "plugin_not_installed")
                    self.assertEqual(payload["pluginState"], "not_installed")
            status, _, _, settings = call(api, "GET", "/api/settings")
            self.assertEqual(status, 200)
            self.assertIs(settings["stage"]["enabled"], False)
            status, _, _, asset = call(api, "GET", "/plugin-assets/stage/index.html")
            self.assertEqual(status, 404)
            self.assertEqual(asset["code"], "plugin_not_installed")
            self.assertFalse((plugins / "registry.json").exists())
            self.assertFalse((plugins / "stage").exists())
        self.assertIsNone(backend_main.STAGE)

    def test_full_lifecycle_and_data_preservation(self):
        self.publish_stage()
        with running_server(self.tmp) as (api, server, data, plugins, catalog):
            status, _, _, listing = call(api, "GET", "/api/plugins")
            self.assertEqual(status, 200)
            self.assertEqual(listing["items"], [])
            self.assertEqual(len(listing["available"]), 1)
            available = listing["available"][0]
            self.assertEqual(available["id"], "stage")
            self.assertEqual(available["version"], "2.0.1")
            self.assertEqual(available["file"], "stage-2.0.1.itavern-plugin.zip")
            self.assertEqual(available["size"], len(self.stage_raw))
            self.assertEqual(available["sha256"], self.stage_sha)
            self.assertEqual(available["downloadUrl"], "/api/plugins/package/stage")
            self.assertIs(available["installed"], False)
            self.assertIsNone(available["installedVersion"])
            self.assertIs(available["updateAvailable"], False)

            status, headers, raw, _ = call(api, "GET", "/api/plugins/package/stage")
            self.assertEqual(status, 200)
            self.assertEqual(raw, self.stage_raw)
            self.assertEqual(headers.get("content-type"), "application/zip")
            self.assertIn("attachment", headers.get("content-disposition", ""))
            self.assertIn("stage-2.0.1.itavern-plugin.zip", headers.get("content-disposition", ""))
            status, _, _, missing = call(api, "GET", "/api/plugins/package/unknown")
            self.assertEqual(status, 404)
            self.assertEqual(missing["code"], "package_not_found")

            status, _, _, installed = call(api, "POST", "/api/plugins/install", {"packageBase64": base64.b64encode(self.stage_raw).decode("ascii")})
            self.assertEqual(status, 200, installed)
            self.assertIs(installed["ok"], True)
            item = installed["plugin"]
            self.assertEqual(item["id"], "stage")
            self.assertEqual(item["name"], "ITavern 舞台")
            self.assertEqual(item["version"], "2.0.1")
            self.assertEqual(item["apiVersion"], 1)
            self.assertIs(item["enabled"], True)
            self.assertIs(item["installed"], True)
            self.assertEqual(item["runtime"], "active")
            self.assertEqual(item["packageSha256"], self.stage_sha)
            self.assertEqual(item["sha256"], self.stage_sha)
            self.assertEqual(item["capabilities"], ["stage"])
            self.assertEqual(item["frontendUrl"], "/plugin-assets/stage/index.html")
            self.assertTrue(item["installedAt"].endswith("Z"))
            self.assertIsNone(item["error"])
            self.assertEqual([entry["id"] for entry in installed["items"]], ["stage"])
            self.assertIs(installed["available"][0]["installed"], True)
            self.assertEqual(installed["available"][0]["installedVersion"], "2.0.1")
            self.assertIs(installed["available"][0]["updateAvailable"], False)

            active_service = backend_main.STAGE
            self.assertIsNotNone(active_service)
            self.assertIs(server.stage, active_service)
            self.assertIs(server.plugin_manager.stage_service, active_service)
            self.assertEqual(server.plugin_manager.protocol_version, "stage.event.v1")
            install_dir = plugins / "stage" / "2.0.1"
            for rel in ("plugin.json", "backend/stage/__init__.py", "backend/stage/service.py", "backend/stage/schema.sql", "frontend/index.html", "frontend/assets/app.js"):
                self.assertTrue((install_dir / rel).is_file(), rel)
            registry = json.loads((plugins / "registry.json").read_text(encoding="utf-8"))
            record = registry["plugins"]["stage"]
            self.assertEqual(record["id"], "stage")
            self.assertEqual(record["version"], "2.0.1")
            self.assertIs(record["enabled"], True)
            self.assertEqual(record["sha256"], self.stage_sha)
            self.assertTrue(record["installedAt"].endswith("Z"))
            import backend as backend_pkg
            self.assertIn(str((install_dir / "backend").resolve()), backend_pkg.__path__)

            status, _, _, sessions = call(api, "GET", "/api/stage/sessions")
            self.assertEqual(status, 200)
            self.assertEqual(sessions["protocol"], "stage.event.v1")
            self.assertEqual(sessions["items"], [])
            sid = self.create_stage_session(api)
            status, _, _, session = call(api, "GET", f"/api/stage/sessions/{sid}")
            self.assertEqual(status, 200)
            self.assertEqual(session["id"], sid)

            status, headers, raw, _ = call(api, "GET", "/plugin-assets/stage/index.html")
            self.assertEqual(status, 200)
            self.assertEqual(raw, PLACEHOLDER_HTML)
            self.assertTrue(headers["content-type"].startswith("text/html"))
            status, headers, raw, _ = call(api, "GET", "/plugin-assets/stage/assets/app.js")
            self.assertEqual(status, 200)
            self.assertEqual(raw, PLACEHOLDER_JS)
            self.assertTrue(headers["content-type"].startswith("text/javascript"))
            status, _, raw, _ = call(api, "GET", "/plugin-assets/stage/")
            self.assertEqual(status, 200)
            self.assertEqual(raw, PLACEHOLDER_HTML)
            for traversal in ("/plugin-assets/stage/../plugin.json", "/plugin-assets/stage/%2e%2e/plugin.json", "/plugin-assets/stage/..%2fplugin.json", "/plugin-assets/stage/backend/stage/service.py"):
                status, _, _, payload = call(api, "GET", traversal)
                self.assertIn(status, (403, 404), traversal)
                self.assertEqual(payload["code"], "plugin_asset_not_found")

            status, _, _, disabled = call(api, "POST", "/api/plugins/stage/disable")
            self.assertEqual(status, 200, disabled)
            self.assertIs(disabled["ok"], True)
            self.assertIs(disabled["plugin"]["enabled"], False)
            self.assertIs(disabled["plugin"]["installed"], True)
            self.assertEqual(disabled["plugin"]["runtime"], "inactive")
            self.assertEqual(disabled["plugin"]["frontendUrl"], "/plugin-assets/stage/index.html")
            self.assertIsNone(backend_main.STAGE)
            self.assertIsNone(server.stage)
            self.assertIsNone(active_service._loop)
            self.assertTrue((install_dir / "backend/stage/service.py").is_file())
            record = json.loads((plugins / "registry.json").read_text(encoding="utf-8"))["plugins"]["stage"]
            self.assertIs(record["enabled"], False)
            status, _, _, payload = call(api, "GET", "/api/stage/sessions")
            self.assertEqual(status, 503)
            self.assertEqual(payload["code"], "plugin_not_installed")
            self.assertEqual(payload["pluginState"], "disabled")
            status, _, _, payload = call(api, "POST", "/api/stage/sessions", {"characterIds": ["plugin-test-char"]})
            self.assertEqual(status, 503)
            self.assertEqual(payload["code"], "plugin_not_installed")
            status, _, _, payload = call(api, "GET", "/plugin-assets/stage/index.html")
            self.assertEqual(status, 503)
            self.assertEqual(payload["pluginState"], "disabled")
            with sqlite3.connect(str(data / "lin-tavern.db")) as conn:
                self.assertEqual(conn.execute("SELECT COUNT(*) FROM stage_sessions WHERE id=?", (sid,)).fetchone()[0], 1)
            status, _, _, health = call(api, "GET", "/api/health")
            self.assertEqual(status, 200)

            status, _, _, enabled = call(api, "POST", "/api/plugins/stage/enable")
            self.assertEqual(status, 200, enabled)
            self.assertIs(enabled["plugin"]["enabled"], True)
            self.assertEqual(enabled["plugin"]["runtime"], "active")
            self.assertIsNotNone(backend_main.STAGE)
            self.assertIsNot(backend_main.STAGE, active_service)
            enabled_service = backend_main.STAGE
            status, _, _, session = call(api, "GET", f"/api/stage/sessions/{sid}")
            self.assertEqual(status, 200)
            self.assertEqual(session["id"], sid)
            status, _, _, _ = call(api, "GET", "/plugin-assets/stage/index.html")
            self.assertEqual(status, 200)

            # Reinstall the same version over an active plugin: old worker stops, new worker serves existing data.
            status, headers, raw, reinstalled = call(api, "POST", "/api/plugins/install", raw=self.stage_raw, headers={"Content-Type": "application/zip"})
            self.assertEqual(status, 200, reinstalled)
            self.assertEqual(headers.get("content-type", "").split(";")[0], "application/json")
            self.assertIs(reinstalled["plugin"]["enabled"], True)
            self.assertIsNot(backend_main.STAGE, enabled_service)
            self.assertIsNone(enabled_service._loop)
            status, _, _, session = call(api, "GET", f"/api/stage/sessions/{sid}")
            self.assertEqual(status, 200)
            leftovers = [p.name for p in (plugins / "stage").iterdir() if p.name.startswith(".")]
            self.assertEqual(leftovers, [])

            status, _, _, removed = call(api, "DELETE", "/api/plugins/stage")
            self.assertEqual(status, 200, removed)
            self.assertIs(removed["ok"], True)
            self.assertIs(removed["dataPreserved"], True)
            self.assertEqual(removed["plugin"], {"id": "stage", "enabled": False, "installed": False})
            self.assertEqual(removed["items"], [])
            self.assertIs(removed["available"][0]["installed"], False)
            self.assertIsNone(removed["available"][0]["installedVersion"])
            self.assertIsNone(backend_main.STAGE)
            self.assertIsNone(server.stage)
            self.assertFalse((plugins / "stage").exists())
            self.assertNotIn("stage", json.loads((plugins / "registry.json").read_text(encoding="utf-8"))["plugins"])
            self.assertTrue((data / "lin-tavern.db").is_file())
            with sqlite3.connect(str(data / "lin-tavern.db")) as conn:
                self.assertEqual(conn.execute("SELECT COUNT(*) FROM stage_sessions WHERE id=?", (sid,)).fetchone()[0], 1)
            status, _, _, payload = call(api, "GET", "/api/stage/sessions")
            self.assertEqual(status, 404)
            self.assertEqual(payload["code"], "plugin_not_installed")
            self.assertEqual(payload["pluginState"], "not_installed")
            status, _, _, payload = call(api, "GET", "/plugin-assets/stage/index.html")
            self.assertEqual(status, 404)
            status, _, _, health = call(api, "GET", "/api/health")
            self.assertEqual(status, 200)

            # Reinstall from the catalog by id: existing stage data is visible again.
            status, _, _, again = call(api, "POST", "/api/plugins/install", {"id": "stage"})
            self.assertEqual(status, 200, again)
            self.assertEqual(again["plugin"]["id"], "stage")
            self.assertIs(again["plugin"]["enabled"], True)
            self.assertIsNotNone(backend_main.STAGE)
            status, _, _, session = call(api, "GET", f"/api/stage/sessions/{sid}")
            self.assertEqual(status, 200)
            self.assertEqual(session["id"], sid)
        self.assertIsNone(backend_main.STAGE)

    def test_registry_persists_and_restart_autoloads_enabled_plugin(self):
        self.publish_stage()
        with running_server(self.tmp) as (api, server, data, plugins, catalog):
            status, _, _, installed = call(api, "POST", "/api/plugins/install", {"packageBase64": base64.b64encode(self.stage_raw).decode("ascii")})
            self.assertEqual(status, 200, installed)
            self.assertIsNotNone(backend_main.STAGE)
        self.assertIsNone(backend_main.STAGE)
        record = json.loads((self.plugins / "registry.json").read_text(encoding="utf-8"))["plugins"]["stage"]
        self.assertIs(record["enabled"], True)  # shutdown must not flip the persisted enable flag

        with running_server(self.tmp) as (api, server, data, plugins, catalog):
            self.assertIsNotNone(backend_main.STAGE)
            status, _, _, listing = call(api, "GET", "/api/plugins")
            self.assertEqual(status, 200)
            self.assertEqual(listing["items"][0]["enabled"], True)
            self.assertEqual(listing["items"][0]["runtime"], "active")
            status, _, _, sessions = call(api, "GET", "/api/stage/sessions")
            self.assertEqual(status, 200)
            status, _, _, disabled = call(api, "POST", "/api/plugins/stage/disable")
            self.assertEqual(status, 200, disabled)
            self.assertIsNone(backend_main.STAGE)
        record = json.loads((self.plugins / "registry.json").read_text(encoding="utf-8"))["plugins"]["stage"]
        self.assertIs(record["enabled"], False)

        with running_server(self.tmp) as (api, server, data, plugins, catalog):
            self.assertIsNone(backend_main.STAGE)
            status, _, _, listing = call(api, "GET", "/api/plugins")
            self.assertEqual(status, 200)
            self.assertEqual(len(listing["items"]), 1)
            self.assertIs(listing["items"][0]["enabled"], False)
            self.assertEqual(listing["items"][0]["runtime"], "inactive")
            self.assertIs(listing["available"][0]["installed"], True)
            status, _, _, payload = call(api, "GET", "/api/stage/sessions")
            self.assertEqual(status, 503)
            self.assertEqual(payload["pluginState"], "disabled")
            status, _, _, enabled = call(api, "POST", "/api/plugins/stage/enable")
            self.assertEqual(status, 200, enabled)
            self.assertIsNotNone(backend_main.STAGE)
            status, _, _, sessions = call(api, "GET", "/api/stage/sessions")
            self.assertEqual(status, 200)
        self.assertIsNone(backend_main.STAGE)

    def test_invalid_install_requests_leave_state_unchanged(self):
        with running_server(self.tmp) as (api, server, data, plugins, catalog):
            status, _, _, payload = call(api, "POST", "/api/plugins/install", {})
            self.assertEqual(status, 400)
            self.assertEqual(payload["code"], "invalid_request")
            status, _, _, payload = call(api, "POST", "/api/plugins/install", {"packageBase64": "!!!not-base64!!!"})
            self.assertEqual(status, 400)
            self.assertEqual(payload["code"], "invalid_base64")
            status, _, _, payload = call(api, "POST", "/api/plugins/install", {"id": "stage"})
            self.assertEqual(status, 404)
            self.assertEqual(payload["code"], "package_not_found")
            status, _, _, payload = call(api, "POST", "/api/plugins/install", raw=b"not a zip", headers={"Content-Type": "application/zip"})
            self.assertEqual(status, 400)
            self.assertEqual(payload["code"], "invalid_zip")
            tampered = rewrite_zip(self.stage_raw, replacements={"backend/stage/service.py": b"# tampered backend code\nraise SystemExit('should never run')\n"})
            status, _, _, payload = call(api, "POST", "/api/plugins/install", raw=tampered, headers={"Content-Type": "application/zip"})
            self.assertEqual(status, 400)
            self.assertEqual(payload["code"], "checksum_mismatch")
            traversal = build_zip([("../evil.txt", b"x"), ("plugin.json", b"{}")])
            status, _, _, payload = call(api, "POST", "/api/plugins/install", {"packageBase64": base64.b64encode(traversal).decode("ascii")})
            self.assertEqual(status, 400)
            self.assertEqual(payload["code"], "invalid_path")
            status, _, _, payload = call(api, "POST", "/api/plugins/stage/enable")
            self.assertEqual(status, 404)
            self.assertEqual(payload["code"], "plugin_not_installed")
            status, _, _, payload = call(api, "DELETE", "/api/plugins/stage")
            self.assertEqual(status, 404)
            self.assertEqual(payload["code"], "plugin_not_installed")
            self.assertIsNone(backend_main.STAGE)
            status, _, _, listing = call(api, "GET", "/api/plugins")
            self.assertEqual(listing["items"], [])
            self.assertFalse((self.plugins / "registry.json").exists())
            self.assertFalse((self.plugins / "stage").exists())
            if self.plugins.exists():
                self.assertEqual([p.name for p in self.plugins.iterdir() if p.name.startswith(".staging-")], [])
            self.assertEqual(call(api, "GET", "/api/health")[0], 200)

    def test_failed_activation_rolls_back_install(self):
        source = self.tmp / "broken-source"
        # Testing source faults must compile from the intentionally broken .py, never reuse copied bytecode.
        shutil.copytree(ROOT / "plugins" / "stage" / "backend", source / "backend", ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))
        service_file = source / "backend" / "stage" / "service.py"
        service_file.write_text(service_file.read_text(encoding="utf-8") + "\nthis is not valid python !!!\n", encoding="utf-8")
        broken_raw = make_stage_package(source_dir=source)
        with running_server(self.tmp) as (api, server, data, plugins, catalog):
            status, _, _, payload = call(api, "POST", "/api/plugins/install", raw=broken_raw, headers={"Content-Type": "application/zip"})
            self.assertEqual(status, 500, payload)
            self.assertEqual(payload["code"], "plugin_activation_failed")
            self.assertIsNone(backend_main.STAGE)
            self.assertIsNone(server.stage)
            self.assertIsNone(server.plugin_manager._active_backend_path)
            status, _, _, listing = call(api, "GET", "/api/plugins")
            self.assertEqual(status, 200)
            self.assertEqual(listing["items"], [])
            self.assertFalse((plugins / "stage" / "2.0.1").exists())
            self.assertFalse((plugins / "stage" / "2.0.1" / "backend" / "stage" / "service.py").exists())
            registry_plugins = json.loads((plugins / "registry.json").read_text(encoding="utf-8"))["plugins"] if (plugins / "registry.json").exists() else {}
            self.assertNotIn("stage", registry_plugins)
            import backend as backend_pkg
            self.assertNotIn(str((plugins / "stage" / "2.0.1" / "backend").resolve()), backend_pkg.__path__)
            self.assertEqual(call(api, "GET", "/api/health")[0], 200)
            self.assertEqual(call(api, "GET", "/api/stage/sessions")[0], 404)
            status, _, _, installed = call(api, "POST", "/api/plugins/install", raw=self.stage_raw, headers={"Content-Type": "application/zip"})
            self.assertEqual(status, 200, installed)
            self.assertIsNotNone(backend_main.STAGE)

    def test_frontend_only_plugin_is_inert_and_managed(self):
        with running_server(self.tmp) as (api, server, data, plugins, catalog):
            status, _, _, installed = call(api, "POST", "/api/plugins/install", raw=self.demo_raw, headers={"Content-Type": "application/zip"})
            self.assertEqual(status, 200, installed)
            self.assertEqual(installed["plugin"]["id"], "demo")
            self.assertIs(installed["plugin"]["enabled"], True)
            self.assertEqual(installed["plugin"]["frontendUrl"], "/plugin-assets/demo/index.html")
            self.assertIsNone(backend_main.STAGE)
            status, _, _, payload = call(api, "GET", "/api/stage/sessions")
            self.assertEqual(status, 404)
            self.assertEqual(payload["code"], "plugin_not_installed")
            status, headers, raw, _ = call(api, "GET", "/plugin-assets/demo/index.html")
            self.assertEqual(status, 200)
            self.assertEqual(raw, DEMO_HTML)
            self.assertTrue(headers["content-type"].startswith("text/html"))
            status, _, raw, _ = call(api, "GET", "/plugin-assets/demo/assets/app.js")
            self.assertEqual(status, 200)
            self.assertEqual(raw, DEMO_JS)
            status, _, _, disabled = call(api, "POST", "/api/plugins/demo/disable")
            self.assertEqual(status, 200)
            self.assertIs(disabled["plugin"]["enabled"], False)
            self.assertEqual(call(api, "GET", "/plugin-assets/demo/index.html")[0], 503)
            status, _, _, enabled = call(api, "POST", "/api/plugins/demo/enable")
            self.assertEqual(status, 200)
            self.assertIs(enabled["plugin"]["enabled"], True)
            status, _, _, removed = call(api, "DELETE", "/api/plugins/demo")
            self.assertEqual(status, 200)
            self.assertIs(removed["dataPreserved"], True)
            self.assertEqual(removed["items"], [])
            self.assertFalse((plugins / "demo").exists())
            self.assertEqual(call(api, "GET", "/plugin-assets/demo/index.html")[0], 404)

    def test_cli_one_off_install_persists_for_server_startup(self):
        self.publish_stage()
        command = [sys.executable, "-m", "backend.plugins", "install", str(self.catalog / "stage-2.0.1.itavern-plugin.zip"),
                   "--data-dir", str(self.data), "--plugins-dir", str(self.plugins), "--package-dir", str(self.catalog)]
        env = {"PYTHONIOENCODING": "utf-8", "SYSTEMROOT": os.environ.get("SYSTEMROOT", "")}
        completed = subprocess.run(command, cwd=str(ROOT), capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=120, env={**os.environ, **env})
        self.assertEqual(completed.returncode, 0, completed.stderr + "\n" + completed.stdout)
        output = json.loads(completed.stdout)
        self.assertIs(output["ok"], True)
        self.assertEqual(output["plugin"]["id"], "stage")
        self.assertIs(output["plugin"]["enabled"], True)
        self.assertEqual(output["plugin"]["runtime"], "active")
        self.assertTrue((self.plugins / "stage" / "2.0.1" / "backend" / "stage" / "service.py").is_file())
        record = json.loads((self.plugins / "registry.json").read_text(encoding="utf-8"))["plugins"]["stage"]
        self.assertIs(record["enabled"], True)
        self.assertEqual(record["sha256"], self.stage_sha)

        with running_server(self.tmp) as (api, server, data, plugins, catalog):
            self.assertIsNotNone(backend_main.STAGE)
            status, _, _, listing = call(api, "GET", "/api/plugins")
            self.assertEqual(status, 200)
            self.assertEqual(listing["items"][0]["id"], "stage")
            self.assertIs(listing["items"][0]["enabled"], True)
            self.assertEqual(listing["items"][0]["runtime"], "active")
            status, _, _, sessions = call(api, "GET", "/api/stage/sessions")
            self.assertEqual(status, 200)
            self.assertEqual(sessions["protocol"], "stage.event.v1")
        self.assertIsNone(backend_main.STAGE)

        disable_command = [sys.executable, "-m", "backend.plugins", "disable", "stage", "--data-dir", str(self.data), "--plugins-dir", str(self.plugins), "--package-dir", str(self.catalog)]
        completed = subprocess.run(disable_command, cwd=str(ROOT), capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=120)
        self.assertEqual(completed.returncode, 0, completed.stderr + "\n" + completed.stdout)
        self.assertIs(json.loads(completed.stdout)["plugin"]["enabled"], False)
        with running_server(self.tmp) as (api, server, data, plugins, catalog):
            self.assertIsNone(backend_main.STAGE)
            self.assertEqual(call(api, "GET", "/api/stage/sessions")[0], 503)


if __name__ == "__main__":
    unittest.main(verbosity=2)
