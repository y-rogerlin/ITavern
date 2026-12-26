"""Security regressions for native plugin publisher-signature trust (audit S-01).

Run: python -m unittest backend.test_plugin_signing -v
Every publisher key and installed plugin lives in temporary directories. The release private key
is never read here; the built-in public trust root is exercised with a public signed vector.
"""
from __future__ import annotations

import base64
import hashlib
import io
import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import unittest
import zipfile
from unittest import mock

from backend.database.repo import Repo
from backend.plugins import (
    OFFICIAL_PLUGIN_TRUST_FILE,
    TRUSTED_KEYS_ENV,
    PluginError,
    PluginManager,
    load_trusted_plugin_keys,
    normalize_plugin_manifest,
    validate_package,
    verify_manifest_signature,
)
from tools.package_stage_plugin import PackageError, build_stage_package_bytes
from tools.sign_plugin_package import SIGNING_KEY_ENV, SigningError, generate_keypair, load_signing_key, sign_plugin_manifest

ROOT = pathlib.Path(__file__).resolve().parent.parent
STAGE_SOURCE = ROOT / "plugins" / "stage"
STAGE_FRONTEND = STAGE_SOURCE / "frontend-dist"
VECTOR_HTML = b'<!doctype html><html><body>ITavern official publisher-signature test vector</body></html>\n'

# Public artifact signed with the release key held outside the repository
# (~/.itavern-release/official-stage-ed25519.pem). It contains only static HTML.
OFFICIAL_SIGNED_TEST_VECTOR = (
    "UEsDBBQAAAAIAAAAIVz1ttCZUQAAAFoAAAATAAAAZnJvbnRlbmQvaW5kZXguaHRtbLNRTMlPLqksSFXIKMnNsbOBkEn5KZV2niGJZalFeQr5aWmZyZmJOQoFpUk5mcUZqUW6xZnpeYklpUWpCiWpxSUKZanJJflFNvpgbTb6YDO4AFBLAwQUAAAACAAAACFctGAl/IEBAABoAgAACwAAAHBsdWdpbi5qc29ubZHNbqMwFEb3eQqL7aQZm18zVTe0EVKVqlFHQlVHXdjGkNs4hoJJSau8ezFkoiy6Ap37feca/DVDyIHc+YOcqihAAFNXLZQadHm1l8JUjTO3Ec120oYeTyF0CiEjW4Muk7lsRQO1gUrbwrrjCoQ6DJkGCmBcSbTM3SAg8ehgpmskKqC3z2skKm0Y6BbpCsleis6MDVHlcjH5B097cpMFXuCJshqy84CMSLCacVBgQLYD/DewgXbgDC+vY4IzsZXafrzulBpR0QwHmNjXVKiZ2dhl58l84lKb5mAHoHPZLzZmp6z5OGlAXSydTD+4fl905/9D7Ya5QWhj3I8o5p7wMQ3ywJd+SIWHCSYR8+JQhJGkIQtc5mJGOA1iLwy8KMwLr3ADPlQvnPBpry/GIzie/8D5Buy6tF8m9Kl8SL1VyeMoIfHOdYncl2v88lT7it7rfv2WHMivdEVUlt2l9J09f5rt48rd3NIXf/v8sfubJjLD/E29L+8e9llS3tw4s+PsG1BLAQIUAxQAAAAIAAAAIVz1ttCZUQAAAFoAAAATAAAAAAAAAAAAAACkgQAAAABmcm9udGVuZC9pbmRleC5odG1sUEsBAhQDFAAAAAgAAAAhXLRgJfyBAQAAaAIAAAsAAAAAAAAAAAAAAKSBggAAAHBsdWdpbi5qc29uUEsFBgAAAAACAAIAegAAACwCAAAAAA=="
)
OFFICIAL_VECTOR_SHA256 = "845e96fe33c60ef4d50a59f6eeb22f2d10c5e29da7aeecdb840d0fc7b3ad1b2d"


def _new_publisher(tmp: pathlib.Path, name: str) -> dict:
    private_path = tmp / f"{name}.pem"
    trust_path = tmp / f"{name}.json"
    generate_keypair(private_path, trust_path, name)
    return {"name": name, "private": private_path, "trust": trust_path, "key": load_signing_key(private_path)}


def _combined_trust(tmp: pathlib.Path, publishers: list[dict]) -> pathlib.Path:
    entries = []
    for publisher in publishers:
        entries.extend(json.loads(pathlib.Path(publisher["trust"]).read_text(encoding="utf-8"))["keys"])
    target = tmp / "combined-trust.json"
    target.write_text(json.dumps({"version": 1, "keys": entries}, indent=2) + "\n", encoding="utf-8")
    return target


def _make_zip(entries: dict[str, bytes]) -> bytes:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        for name in sorted(entries):
            archive.writestr(name, entries[name])
    return buffer.getvalue()


def _demo_package(signing_key, *, pid: str = "demo-plugin", version: str = "1.0.0") -> tuple[bytes, dict]:
    html = b"<!doctype html><html><body>signed demo</body></html>\n"
    manifest = normalize_plugin_manifest({
        "id": pid, "name": "Signed demo", "description": "publisher-signature regression fixture",
        "version": version, "apiVersion": 1, "capabilities": ["ui"],
        "frontend": {"path": "frontend", "entry": "index.html"},
        "files": [{"path": "frontend/index.html", "sha256": hashlib.sha256(html).hexdigest(), "size": len(html)}],
    })
    signed = sign_plugin_manifest(manifest, signing_key)
    raw = _make_zip({"frontend/index.html": html, "plugin.json": (json.dumps(signed, indent=2) + "\n").encode("utf-8")})
    return raw, signed


def _build_stage(*, signing_key=None, allow_unsigned: bool = False) -> tuple[bytes, dict]:
    return build_stage_package_bytes(source_dir=STAGE_SOURCE, frontend_dir=STAGE_FRONTEND, signing_key=signing_key, allow_unsigned=allow_unsigned)


def _rewrite_package(raw: bytes, *, manifest_change=None, replacements: dict[str, bytes] | None = None) -> bytes:
    output = io.BytesIO()
    with zipfile.ZipFile(io.BytesIO(raw)) as source, zipfile.ZipFile(output, "w", compression=zipfile.ZIP_DEFLATED) as target:
        for info in source.infolist():
            data = source.read(info.filename)
            if info.filename == "plugin.json" and manifest_change is not None:
                manifest = json.loads(data.decode("utf-8"))
                manifest_change(manifest)
                data = (json.dumps(manifest, indent=2) + "\n").encode("utf-8")
            elif replacements and info.filename in replacements:
                data = replacements[info.filename]
            target.writestr(info.filename, data)
    return output.getvalue()


def _tiny_stage_dirs(tmp: pathlib.Path) -> tuple[pathlib.Path, pathlib.Path]:
    source = tmp / "tiny-stage-source"
    backend = source / "backend" / "stage"
    backend.mkdir(parents=True)
    (backend / "__init__.py").write_bytes(b"")
    (backend / "service.py").write_bytes(b"class StageService:\n    pass\n")
    (backend / "schema.sql").write_bytes(b"-- fixture schema\n")
    frontend = tmp / "tiny-stage-frontend"
    frontend.mkdir()
    (frontend / "index.html").write_bytes(b"<!doctype html><html><body>tiny fixture</body></html>\n")
    return source, frontend


class PublisherTrustTests(unittest.TestCase):
    def setUp(self):
        self.tmp = pathlib.Path(tempfile.mkdtemp(prefix="itavern-plugin-signing-"))
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        patcher = mock.patch.dict(os.environ, {}, clear=False)
        patcher.start()
        self.addCleanup(patcher.stop)
        os.environ.pop(TRUSTED_KEYS_ENV, None)
        os.environ.pop(SIGNING_KEY_ENV, None)
        self.release = _new_publisher(self.tmp, "release-a")
        self.attacker = _new_publisher(self.tmp, "self-signed-b")
        os.environ[TRUSTED_KEYS_ENV] = str(self.release["trust"])

    def test_trusted_signed_stage_package_is_accepted(self):
        raw, built = _build_stage(signing_key=self.release["key"])
        package = validate_package(raw)
        self.assertEqual(package.manifest["id"], "stage")
        self.assertEqual(package.manifest["version"], "2.0.1")
        self.assertEqual(package.manifest["signature"], built["signature"])
        self.assertEqual(len(base64.b64decode(package.manifest["signature"], validate=True)), 64)
        self.assertIn("backend/stage/service.py", package.files)
        self.assertNotEqual(package.manifest["signature"], "")

    def test_unsigned_stage_package_is_rejected_with_official_and_configured_trust(self):
        raw, built = _build_stage(allow_unsigned=True)
        self.assertNotIn("signature", built)
        for env in (None, str(self.release["trust"])):
            with self.subTest(trust=env or "built-in official key"):
                if env is None:
                    os.environ.pop(TRUSTED_KEYS_ENV, None)
                else:
                    os.environ[TRUSTED_KEYS_ENV] = env
                with self.assertRaises(PluginError) as caught:
                    validate_package(raw)
                self.assertEqual(caught.exception.code, "signature_required")
                self.assertEqual(caught.exception.status, 400)

    def test_self_signed_stage_is_rejected_until_operator_pins_that_key(self):
        raw, signed = _build_stage(signing_key=self.attacker["key"])
        verify_manifest_signature(signed, [self.attacker["key"].public_key()])
        with self.assertRaises(PluginError) as caught:
            validate_package(raw)
        self.assertEqual(caught.exception.code, "untrusted_signature")
        self.assertEqual(caught.exception.status, 400)
        self.assertEqual(validate_package(raw, trusted_keys=self.attacker["trust"]).manifest["id"], "stage")

    def test_tampered_stage_is_rejected_even_when_manifest_hashes_are_recomputed(self):
        raw, _signed = _build_stage(signing_key=self.release["key"])
        malicious = b"raise SystemExit('unsigned payload must never execute')\n"

        def update_hash(manifest):
            for entry in manifest["files"]:
                if entry["path"] == "backend/stage/service.py":
                    entry["sha256"] = hashlib.sha256(malicious).hexdigest()
                    entry["size"] = len(malicious)

        tampered_manifest = _rewrite_package(raw, manifest_change=update_hash, replacements={"backend/stage/service.py": malicious})
        with self.assertRaises(PluginError) as caught:
            validate_package(tampered_manifest)
        self.assertEqual(caught.exception.code, "untrusted_signature")

        def change_metadata(manifest):
            manifest["description"] = "modified after signing"

        with self.assertRaises(PluginError) as caught:
            validate_package(_rewrite_package(raw, manifest_change=change_metadata))
        self.assertEqual(caught.exception.code, "untrusted_signature")
        self.assertEqual(validate_package(raw).manifest["id"], "stage")

    def test_malformed_missing_and_foreign_signatures_are_rejected(self):
        raw, _signed = _demo_package(self.release["key"])
        other_raw, other_manifest = _demo_package(self.release["key"], pid="other-plugin")
        self.assertEqual(validate_package(raw).manifest["id"], "demo-plugin")
        cases = {
            "missing": (lambda m: m.pop("signature"), "signature_required"),
            "null": (lambda m: m.__setitem__("signature", None), "invalid_signature"),
            "non-string": (lambda m: m.__setitem__("signature", ["not", "a", "string"]), "invalid_signature"),
            "not-base64": (lambda m: m.__setitem__("signature", "!!!not-base64!!!"), "invalid_signature"),
            "short": (lambda m: m.__setitem__("signature", base64.b64encode(b"x" * 63).decode("ascii")), "invalid_signature"),
            "all-zero-signature": (lambda m: m.__setitem__("signature", base64.b64encode(b"\x00" * 64).decode("ascii")), "untrusted_signature"),
            "foreign-signature": (lambda m: m.__setitem__("signature", other_manifest["signature"]), "untrusted_signature"),
        }
        for name, (mutate, code) in cases.items():
            with self.subTest(case=name):
                with self.assertRaises(PluginError) as caught:
                    validate_package(_rewrite_package(raw, manifest_change=mutate))
                self.assertEqual(caught.exception.code, code)
        self.assertEqual(validate_package(other_raw).manifest["id"], "other-plugin")

    def test_multiple_pinned_keys_support_rotation(self):
        next_release = _new_publisher(self.tmp, "release-c")
        combined = _combined_trust(self.tmp, [self.release, next_release])
        old_raw, _ = _demo_package(self.release["key"], pid="old-publisher-plugin")
        new_raw, _ = _demo_package(next_release["key"], pid="new-publisher-plugin")
        for raw, pid in ((old_raw, "old-publisher-plugin"), (new_raw, "new-publisher-plugin")):
            self.assertEqual(validate_package(raw, trusted_keys=combined).manifest["id"], pid)
            self.assertEqual(validate_package(raw, trusted_keys=[next_release["key"].public_key(), self.release["key"].public_key()]).manifest["id"], pid)

    def test_bad_or_missing_trust_configuration_fails_closed(self):
        raw, _ = _demo_package(self.release["key"])
        missing = self.tmp / "missing-trust.json"
        with mock.patch.dict(os.environ, {TRUSTED_KEYS_ENV: str(missing)}):
            with self.assertRaises(PluginError) as caught:
                validate_package(raw)
            self.assertEqual(caught.exception.code, "plugin_trust_unavailable")
            self.assertEqual(caught.exception.status, 500)
        valid = json.loads(self.release["trust"].read_text(encoding="utf-8"))
        malformed = {
            "not-json": "{broken",
            "wrong-version": json.dumps({"version": 2, "keys": valid["keys"]}),
            "empty-keys": json.dumps({"version": 1, "keys": []}),
            "duplicate-ids": json.dumps({"version": 1, "keys": valid["keys"] * 2}),
            "wrong-algorithm": json.dumps({"version": 1, "keys": [{**valid["keys"][0], "algorithm": "RSA"}]}),
            "bad-public-key": json.dumps({"version": 1, "keys": [{**valid["keys"][0], "publicKey": "AAAA"}]}),
            "non-ed25519": json.dumps({"version": 1, "keys": [{**valid["keys"][0], "publicKey": base64.b64encode(b"not-a-public-key").decode("ascii")}]}),
        }
        for name, contents in malformed.items():
            with self.subTest(config=name):
                path = self.tmp / f"bad-trust-{name}.json"
                path.write_text(contents, encoding="utf-8")
                with mock.patch.dict(os.environ, {TRUSTED_KEYS_ENV: str(path)}):
                    with self.assertRaises(PluginError) as caught:
                        validate_package(raw)
                    self.assertEqual(caught.exception.code, "invalid_plugin_trust_config")
                    self.assertEqual(caught.exception.status, 500)
                with self.assertRaises(PluginError) as caught:
                    validate_package(raw, trusted_keys=path)
                self.assertEqual(caught.exception.code, "invalid_plugin_trust_config")

    def test_constructor_keys_override_environment_for_manager_installs(self):
        raw, signed = _demo_package(self.release["key"])
        os.environ[TRUSTED_KEYS_ENV] = str(self.attacker["trust"])
        manager = PluginManager(data_dir=self.tmp / "data", plugins_dir=self.tmp / "plugins", package_dir=self.tmp / "catalog", trusted_keys=[self.release["key"].public_key()], start_maintenance=False)
        self.addCleanup(manager.shutdown)
        result = manager.install_package(raw)
        self.assertEqual(result["plugin"]["id"], "demo-plugin")
        self.assertIs(result["plugin"]["enabled"], True)
        installed = json.loads((self.tmp / "plugins" / "demo-plugin" / "1.0.0" / "plugin.json").read_text(encoding="utf-8"))
        self.assertEqual(installed["signature"], signed["signature"])
        self.assertEqual(manager.state()["items"][0]["version"], "1.0.0")

    def test_environment_can_replace_but_never_extend_builtin_trust(self):
        os.environ.pop(TRUSTED_KEYS_ENV, None)
        official = validate_package(base64.b64decode(OFFICIAL_SIGNED_TEST_VECTOR))
        self.assertEqual(official.manifest["id"], "official-signing-vector")
        os.environ[TRUSTED_KEYS_ENV] = str(self.release["trust"])
        with self.assertRaises(PluginError) as caught:
            validate_package(base64.b64decode(OFFICIAL_SIGNED_TEST_VECTOR))
        self.assertEqual(caught.exception.code, "untrusted_signature")


class OfficialTrustTests(unittest.TestCase):
    def test_builtin_trust_is_public_only_and_accepts_release_signed_package(self):
        patcher = mock.patch.dict(os.environ, {}, clear=False)
        patcher.start()
        self.addCleanup(patcher.stop)
        os.environ.pop(TRUSTED_KEYS_ENV, None)
        bundle = json.loads(OFFICIAL_PLUGIN_TRUST_FILE.read_text(encoding="utf-8"))
        self.assertEqual(bundle["version"], 1)
        self.assertEqual([entry["id"] for entry in bundle["keys"]], ["official-2026-12"])
        self.assertTrue(all(set(entry) == {"id", "algorithm", "publicKey"} for entry in bundle["keys"]))
        self.assertNotIn("PRIVATE KEY", OFFICIAL_PLUGIN_TRUST_FILE.read_text(encoding="utf-8"))
        keys = load_trusted_plugin_keys()
        self.assertEqual(len(keys), 1)
        from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
        self.assertIsInstance(keys[0], Ed25519PublicKey)
        raw = base64.b64decode(OFFICIAL_SIGNED_TEST_VECTOR, validate=True)
        self.assertEqual(hashlib.sha256(raw).hexdigest(), OFFICIAL_VECTOR_SHA256)
        package = validate_package(raw)
        self.assertEqual(package.manifest["id"], "official-signing-vector")
        self.assertEqual(package.files["frontend/index.html"], VECTOR_HTML)
        self.assertEqual(len(base64.b64decode(package.manifest["signature"], validate=True)), 64)


class LegacyUnsignedInstallationTests(unittest.TestCase):
    def setUp(self):
        self.tmp = pathlib.Path(tempfile.mkdtemp(prefix="itavern-plugin-legacy-"))
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        patcher = mock.patch.dict(os.environ, {}, clear=False)
        patcher.start()
        self.addCleanup(patcher.stop)
        os.environ.pop(TRUSTED_KEYS_ENV, None)
        os.environ.pop(SIGNING_KEY_ENV, None)

    def _install_like_legacy_release(self, raw: bytes) -> tuple[pathlib.Path, pathlib.Path]:
        plugins = self.tmp / "plugins"
        target = plugins / "stage" / "2.0.1"
        target.mkdir(parents=True)
        with zipfile.ZipFile(io.BytesIO(raw)) as archive:
            for info in archive.infolist():
                rel = pathlib.PurePosixPath(info.filename)
                self.assertNotIn("..", rel.parts)
                dest = target.joinpath(*rel.parts)
                dest.parent.mkdir(parents=True, exist_ok=True)
                dest.write_bytes(archive.read(info.filename))
        registry = {"version": 1, "plugins": {"stage": {"id": "stage", "version": "2.0.1", "enabled": True, "installedAt": "2026-12-25T00:00:00.000Z", "sha256": hashlib.sha256(raw).hexdigest()}}}
        (plugins / "registry.json").write_text(json.dumps(registry, indent=2) + "\n", encoding="utf-8")
        return plugins, self.tmp / "data"

    def test_existing_unsigned_v201_still_loads_enables_and_rejects_unsigned_reinstall(self):
        raw, manifest = _build_stage(allow_unsigned=True)
        self.assertEqual(manifest["version"], "2.0.1")
        self.assertNotIn("signature", manifest)
        plugins, data = self._install_like_legacy_release(raw)
        saved = {name: module for name, module in list(sys.modules.items()) if name == "backend.stage" or name.startswith("backend.stage.")}
        repo = Repo(str(data))
        repo.init()
        manager = PluginManager(data_dir=data, plugins_dir=plugins, repo=repo, start_maintenance=False)
        try:
            state = manager.initialize()
            self.assertEqual(manager.stage_gate_state(), "enabled")
            self.assertIsNotNone(manager.stage_service)
            self.assertEqual(manager._errors, {})
            self.assertEqual(state["items"][0]["version"], "2.0.1")
            self.assertIs(state["items"][0]["enabled"], True)
            self.assertEqual(state["items"][0]["runtime"], "active")
            active = manager.stage_service

            with self.assertRaises(PluginError) as caught:
                manager.install_package(raw)
            self.assertEqual(caught.exception.code, "signature_required")
            self.assertIs(manager.stage_service, active)
            self.assertEqual(manager.stage_gate_state(), "enabled")

            manager.disable("stage")
            self.assertEqual(manager.stage_gate_state(), "disabled")
            enabled = manager.enable("stage")
            self.assertIs(enabled["plugin"]["enabled"], True)
            self.assertIsNotNone(manager.stage_service)
            self.assertIsNot(manager.stage_service, active)
            self.assertEqual(manager.stage_gate_state(), "enabled")
        finally:
            manager.shutdown()
            for name, module in saved.items():
                sys.modules[name] = module
                parent_name, _, child = name.rpartition(".")
                parent = sys.modules.get(parent_name)
                if parent is not None and child:
                    setattr(parent, child, module)


class SigningToolTests(unittest.TestCase):
    def setUp(self):
        self.tmp = pathlib.Path(tempfile.mkdtemp(prefix="itavern-plugin-tooling-"))
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        patcher = mock.patch.dict(os.environ, {}, clear=False)
        patcher.start()
        self.addCleanup(patcher.stop)
        os.environ.pop(TRUSTED_KEYS_ENV, None)
        os.environ.pop(SIGNING_KEY_ENV, None)
        self.release = _new_publisher(self.tmp, "release-tool")
        self.source, self.frontend = _tiny_stage_dirs(self.tmp)

    def _run(self, script: str, *args: str, env: dict[str, str] | None = None) -> subprocess.CompletedProcess:
        return subprocess.run([sys.executable, str(ROOT / "tools" / script), *args], cwd=str(ROOT), capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=60, env={**os.environ, **(env or {})})

    def test_keygen_writes_usable_keys_never_prints_private_key_and_refuses_overwrite(self):
        private_path = self.tmp / "outside-repo" / "publisher.pem"
        public_path = self.tmp / "public-trust.json"
        args = ("keygen", "--private-key", str(private_path), "--public-key", str(public_path), "--key-id", "tool-release")
        completed = self._run("sign_plugin_package.py", *args)
        self.assertEqual(completed.returncode, 0, completed.stderr)
        info = json.loads(completed.stdout)
        self.assertEqual(info["algorithm"], "Ed25519")
        self.assertEqual(info["keyId"], "tool-release")
        private_bytes = private_path.read_bytes()
        self.assertTrue(private_bytes.startswith(b"-----BEGIN PRIVATE KEY-----"))
        self.assertNotIn("BEGIN PRIVATE KEY", completed.stdout)
        self.assertNotIn(private_bytes.decode("ascii").splitlines()[1], completed.stdout)
        if os.name != "nt":
            self.assertEqual(private_path.stat().st_mode & 0o777, 0o600)
        bundle = json.loads(public_path.read_text(encoding="utf-8"))
        self.assertEqual(bundle["version"], 1)
        self.assertEqual(bundle["keys"][0]["id"], "tool-release")
        self.assertEqual(set(bundle["keys"][0]), {"id", "algorithm", "publicKey"})
        self.assertEqual(len(load_trusted_plugin_keys(public_path)), 1)
        public_before = public_path.read_bytes()
        again = self._run("sign_plugin_package.py", *args)
        self.assertEqual(again.returncode, 2)
        self.assertIn("refusing to overwrite", again.stderr)
        self.assertEqual(private_path.read_bytes(), private_bytes)
        self.assertEqual(public_path.read_bytes(), public_before)

    def test_keygen_refuses_overwrite_when_only_one_target_exists(self):
        existing_public = self.release["trust"]
        public_before = existing_public.read_bytes()
        unused_private = self.tmp / "new-private.pem"
        with self.assertRaises(SigningError):
            generate_keypair(unused_private, existing_public, "replacement")
        self.assertFalse(unused_private.exists())
        self.assertEqual(existing_public.read_bytes(), public_before)
        existing_private = self.release["private"]
        private_before = existing_private.read_bytes()
        unused_public = self.tmp / "new-public.json"
        with self.assertRaises(SigningError):
            generate_keypair(existing_private, unused_public, "replacement")
        self.assertFalse(unused_public.exists())
        self.assertEqual(existing_private.read_bytes(), private_before)

    def test_packager_refuses_unsigned_release_and_requires_explicit_dev_flag(self):
        output = self.tmp / "unsigned.zip"
        common = ("--source-dir", str(self.source), "--frontend-dir", str(self.frontend), "--output", str(output))
        refused = self._run("package_stage_plugin.py", *common)
        self.assertEqual(refused.returncode, 2)
        self.assertIn(SIGNING_KEY_ENV, refused.stderr)
        self.assertFalse(output.exists())
        missing_key = self.tmp / "missing.pem"
        refused_missing = self._run("package_stage_plugin.py", *common, env={SIGNING_KEY_ENV: str(missing_key)})
        self.assertEqual(refused_missing.returncode, 2)
        self.assertFalse(output.exists())
        with self.assertRaises(PackageError):
            build_stage_package_bytes(source_dir=self.source, frontend_dir=self.frontend)
        dev = self._run("package_stage_plugin.py", *common, "--unsigned-dev")
        self.assertEqual(dev.returncode, 0, dev.stderr)
        info = json.loads(dev.stdout)
        self.assertIs(info["signed"], False)
        raw = output.read_bytes()
        with zipfile.ZipFile(io.BytesIO(raw)) as archive:
            self.assertNotIn("signature", json.loads(archive.read("plugin.json")))
        with self.assertRaises(PluginError) as caught:
            validate_package(raw, trusted_keys=self.release["trust"])
        self.assertEqual(caught.exception.code, "signature_required")

    def test_packager_signs_from_environment_deterministically(self):
        first = self.tmp / "signed-first.zip"
        second = self.tmp / "signed-second.zip"
        env = {SIGNING_KEY_ENV: str(self.release["private"])}
        for output in (first, second):
            completed = self._run("package_stage_plugin.py", "--source-dir", str(self.source), "--frontend-dir", str(self.frontend), "--output", str(output), env=env)
            self.assertEqual(completed.returncode, 0, completed.stderr)
            self.assertIs(json.loads(completed.stdout)["signed"], True)
        self.assertEqual(first.read_bytes(), second.read_bytes())
        package = validate_package(first.read_bytes(), trusted_keys=self.release["trust"])
        self.assertEqual(len(base64.b64decode(package.manifest["signature"], validate=True)), 64)
        explicit_dev = self._run("package_stage_plugin.py", "--source-dir", str(self.source), "--frontend-dir", str(self.frontend), "--output", str(self.tmp / "still-signed.zip"), "--unsigned-dev", env=env)
        self.assertEqual(explicit_dev.returncode, 0, explicit_dev.stderr)
        self.assertIs(json.loads(explicit_dev.stdout)["signed"], True)


if __name__ == "__main__":
    unittest.main(verbosity=2)
