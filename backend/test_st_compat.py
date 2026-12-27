"""ST compatibility backend tests: strict GitHub source, archive limits, scanner, lifecycle, HTTP.

Run: python -m unittest backend.test_st_compat -v
Everything uses temporary directories and an injected archive client; no production data or network.
"""
from __future__ import annotations

import contextlib
import hashlib
import http.client
import io
import json
import pathlib
import shutil
import tarfile
import tempfile
import threading
import time
import unittest
from unittest import mock

from backend import main as backend_main
from backend.st_compat import (
    MAX_ARCHIVE_BYTES, MAX_ARCHIVE_ENTRIES, MAX_FILE_BYTES, MAX_FILES, MAX_SETTINGS_BYTES,
    SUMMARYCEPTION_ADAPTER, TOPINFO_ADAPTER, STCompatError, STCompatManager, GitHubArchiveClient, extension_id, parse_github_source,
    scan_extension,
)

ROOT = pathlib.Path(__file__).resolve().parent.parent
COMMIT_A = "a" * 40
COMMIT_B = "b" * 40
URL = "https://github.com/Owner/DemoRepo"
ID = "st-owner-demporepo"
SIMPLE_JS = "import './helper.js';\nglobalThis.demoLoaded = true;\n"
SIMPLE_CSS = ".demo { color: #abc; }\n"

try:
    ID = extension_id("Owner", "DemoRepo")
except Exception:  # pragma: no cover - import assertions below surface construction errors
    ID = "st-owner-demorepo"


def tar_member(name: str, data: bytes | str = b"", *, kind: bytes = tarfile.REGTYPE, linkname: str = "") -> dict:
    if isinstance(data, str):
        data = data.encode("utf-8")
    return {"name": name, "data": data, "type": kind, "linkname": linkname}


def build_archive(entries: list[dict]) -> bytes:
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:gz", format=tarfile.PAX_FORMAT) as archive:
        for entry in entries:
            info = tarfile.TarInfo(entry["name"])
            info.type = entry["type"]
            info.mode = 0o755 if entry["type"] == tarfile.DIRTYPE else 0o644
            info.uid = info.gid = 0
            info.uname = info.gname = ""
            info.mtime = 1760000000
            if entry.get("linkname"):
                info.linkname = entry["linkname"]
            data = entry.get("data", b"")
            if info.type in (tarfile.REGTYPE, tarfile.AREGTYPE):
                info.size = len(data)
                archive.addfile(info, io.BytesIO(data))
            else:
                info.size = 0
                archive.addfile(info)
    return buffer.getvalue()


def make_archive(*, manifest=None, files=None, package_json=None, repo="DemoRepo", commit=COMMIT_A, top=None,
                 include_top=True, extra=None, include_manifest=True):
    top = f"{repo}-{commit[:7]}" if top is None else top
    entries: list[dict] = []
    if include_top:
        entries.append(tar_member(top, kind=tarfile.DIRTYPE))
    if include_manifest:
        if manifest is False:
            manifest_data = False
        else:
            raw_manifest = {
                "display_name": "Demo Extension", "js": "index.js", "css": "style.css", "version": "1.2.3",
                "author": "Tester", "homePage": "https://example.com/demo", "description": "A demo extension",
                "loading_order": 50,
            }
            if manifest:
                raw_manifest.update(manifest)
            manifest_data = json.dumps(raw_manifest, ensure_ascii=False).encode("utf-8")
    all_files: dict[str, bytes | str] = {}
    if include_manifest and manifest_data is not False:
        all_files["manifest.json"] = manifest_data
    if files is None:
        files = {"index.js": SIMPLE_JS, "helper.js": "export const helper = 1;\n", "style.css": SIMPLE_CSS}
    all_files.update(files)
    if package_json is not None:
        all_files["package.json"] = json.dumps(package_json).encode("utf-8")
    for rel, data in all_files.items():
        if isinstance(data, str):
            data = data.encode("utf-8")
        entries.append(tar_member(f"{top}/{rel}", data))
    if extra:
        for item in extra:
            if isinstance(item, dict) and "raw_name" in item:
                name = item["raw_name"]
            elif isinstance(item, dict) and not item["name"].startswith(top + "/") and item["name"] != top:
                name = item["name"]
            elif isinstance(item, dict):
                name = item["name"]
            else:
                name = item
            if isinstance(item, dict):
                cloned = dict(item)
                cloned["name"] = name
                cloned.pop("raw_name", None)
                entries.append(cloned)
            else:
                entries.append(tar_member(item, b"extra"))
    return build_archive(entries)


class FakeArchiveClient:
    def __init__(self):
        self.packages: dict[str, dict] = {}
        self.resolve_calls: list[tuple[str, str | None]] = []
        self.download_calls: list[dict] = []

    def publish(self, owner: str, repo: str, archive: bytes, *, commit: str = COMMIT_A, refs: dict | None = None):
        url = f"https://github.com/{owner}/{repo}"
        commits = {commit: archive}
        ref_map = {"HEAD": commit}
        for ref, value in (refs or {}).items():
            if isinstance(value, tuple):
                ref_commit, ref_archive = value
                commits[ref_commit] = ref_archive
            else:
                ref_commit = value
            ref_map[ref] = ref_commit
        self.packages[url] = {"commits": commits, "refs": ref_map}
        return url

    def resolve(self, url: str, ref: str | None = None) -> dict:
        self.resolve_calls.append((url, ref))
        package = self.packages.get(url)
        if package is None:
            raise STCompatError("not found", 404, "github_not_found")
        commit = package["refs"].get(ref or "HEAD")
        if commit is None:
            raise STCompatError("ref not found", 404, "github_not_found")
        return {"commit": commit, "requestedRef": ref or "HEAD"}

    def download(self, meta: dict) -> bytes:
        self.download_calls.append(dict(meta))
        package = self.packages.get(meta["sourceUrl"])
        if package is None or meta["commit"] not in package["commits"]:
            raise STCompatError("archive not found", 404, "github_not_found")
        return package["commits"][meta["commit"]]


def assert_error(test: unittest.TestCase, code: str, status: int, fn, *args, **kwargs) -> STCompatError:
    with test.assertRaises(STCompatError) as ctx:
        fn(*args, **kwargs)
    test.assertEqual(ctx.exception.code, code, ctx.exception.message)
    test.assertEqual(ctx.exception.status, status, ctx.exception.message)
    return ctx.exception


def issue_codes(compat: dict) -> list[str]:
    return [item["code"] for item in compat["issues"]]


def warning_codes(compat: dict) -> list[str]:
    return [item["code"] for item in compat["warnings"]]


class GitHubSourceTests(unittest.TestCase):
    def test_strict_url_parsing_accepts_repo_git_and_fragment_ref(self):
        self.assertEqual(parse_github_source("https://github.com/Owner/Repo"), ("Owner", "Repo", None))
        self.assertEqual(parse_github_source("https://github.com/Owner/Repo.git"), ("Owner", "Repo", None))
        self.assertEqual(parse_github_source(URL + "#v1.2.3"), ("Owner", "DemoRepo", "v1.2.3"))
        self.assertEqual(parse_github_source(URL, "feature/x"), ("Owner", "DemoRepo", "feature/x"))
        self.assertEqual(parse_github_source(URL + "#feature/x", "feature/x"), ("Owner", "DemoRepo", "feature/x"))
        self.assertEqual(parse_github_source(URL + "#refs/tags/v1.0", ""), ("Owner", "DemoRepo", "refs/tags/v1.0"))
        self.assertEqual(parse_github_source("https://github.com/a.b/c_d-e.f.git"), ("a.b", "c_d-e.f", None))

    def test_strict_url_parsing_rejects_non_github_and_unsafe_forms(self):
        bad_urls = [
            "http://github.com/Owner/Repo", "https://www.github.com/Owner/Repo", "https://github.com.evil.test/Owner/Repo",
            "https://evil.test/https://github.com/Owner/Repo", "git@github.com:Owner/Repo.git", "ssh://git@github.com/Owner/Repo",
            "https://user:pass@github.com/Owner/Repo", "https://token@github.com/Owner/Repo", "https://github.com/Owner/Repo?tab=readme",
            "https://github.com/Owner/Repo/tree/main", "https://github.com/Owner/Repo/", "https://github.com/Owner", "https://github.com/",
            "https://github.com/../Repo", "https://github.com/Owner/..", "https://github.com/Owner/.git", "https://github.com/Owner/Repo%2f..",
            "https://github.com/Owner/Repo#", "https://github.com/Owner/Repo##x", " https://github.com/Owner/Repo", "https://github.com/Owner/Repo\n",
            "javascript:alert(1)", "file:///etc/passwd", "", None, 123,
        ]
        for url in bad_urls:
            with self.subTest(url=url):
                assert_error(self, "invalid_github_url", 400, parse_github_source, url)
        assert_error(self, "invalid_github_url", 400, parse_github_source, "https://github.com/" + "a" * 101 + "/repo")
        assert_error(self, "invalid_github_url", 400, parse_github_source, "https://github.com/owner/repo#bad ref")

    def test_refs_are_bounded_and_clean(self):
        for ref in ["../main", "a..b", "/main", "-c", "a//b", "refs/heads/main/", "a.b.", "bad ref", "a%2fb", "x" * 121, "a~1", "a^2", "a:b", "中文"]:
            with self.subTest(ref=ref):
                assert_error(self, "invalid_ref", 400, parse_github_source, URL, ref)
        for bad_type in (1, [], {}):
            assert_error(self, "invalid_ref", 400, parse_github_source, URL, bad_type)
        assert_error(self, "invalid_ref", 400, parse_github_source, URL + "#v1", "v2")

    def test_deterministic_ids_are_valid_bounded_and_distinct(self):
        self.assertEqual(extension_id("Owner", "DemoRepo"), ID)
        self.assertRegex(ID, r"^st-[a-z0-9][a-z0-9-]{0,46}$")
        self.assertEqual(extension_id("owner", "demorepo"), extension_id("OWNER", "DemoRepo"))
        long_a = extension_id("Owner" * 20, "Repo" * 40)
        long_b = extension_id("Owner" * 20, "Repo" * 40 + "x")
        self.assertLessEqual(len(long_a), 50)
        self.assertRegex(long_a, r"^st-[a-z0-9][a-z0-9-]{0,46}$")
        self.assertLessEqual(len(long_b), 50)
        self.assertNotEqual(long_a, long_b)
        self.assertEqual(long_a, extension_id("Owner" * 20, "Repo" * 40))
        self.assertTrue(long_a.startswith("st-") and "owner" in long_a)
        self.assertRegex(extension_id("___", "!!!"), r"^st-[a-z0-9][a-z0-9-]{0,46}$")


class RealClientTests(unittest.TestCase):
    def test_real_client_rejects_non_allowlisted_redirect_before_following(self):
        class RedirectResponse:
            status = 302
            headers = {"Location": "https://evil.example/archive.tar.gz", "Content-Length": "0"}
            def getcode(self): return 302
            def geturl(self): return "https://api.github.com/repos/Owner/DemoRepo/tarball/" + COMMIT_A
            def read(self, n=-1): return b""
            def close(self): pass

        class Opener:
            def __init__(self): self.calls = []
            def open(self, request, timeout=None):
                self.calls.append((request.full_url, timeout, request.get_header("User-agent")))
                return RedirectResponse()

        opener = Opener()
        client = GitHubArchiveClient(opener=opener)
        error = assert_error(self, "github_bad_redirect", 502, client.resolve, URL, None)
        self.assertIn("allowlist", error.message)
        self.assertEqual(len(opener.calls), 1)
        self.assertEqual(opener.calls[0][0], "https://api.github.com/repos/Owner/DemoRepo/commits/HEAD")
        self.assertEqual(opener.calls[0][1], 15)
        self.assertEqual(opener.calls[0][2], "ITavern-STCompat/1.0")

    def test_real_client_accepts_allowlisted_https_redirect_and_encodes_ref(self):
        tarball = make_archive()
        class Response:
            def __init__(self, status, url, body, location=None):
                self.status, self._url, self._body = status, url, body
                self.headers = {"Content-Length": str(len(body))}
                if location:
                    self.headers["Location"] = location
            def getcode(self): return self.status
            def geturl(self): return self._url
            def read(self, n=-1):
                if not self._body:
                    return b""
                chunk, self._body = self._body[:n] if n and n > 0 else self._body, b""
                return chunk
            def close(self): pass

        class Opener:
            def __init__(self): self.urls = []
            def open(self, request, timeout=None):
                self.urls.append(request.full_url)
                if "/commits/" in request.full_url:
                    body = json.dumps({"sha": COMMIT_A}).encode()
                    return Response(200, request.full_url, body)
                if request.full_url == "https://api.github.com/repos/Owner/DemoRepo/tarball/" + COMMIT_A:
                    return Response(302, request.full_url, b"", "https://codeload.github.com/Owner/DemoRepo/legacy.tar.gz/" + COMMIT_A)
                return Response(200, request.full_url, tarball)

        opener = Opener()
        client = GitHubArchiveClient(opener=opener)
        meta = client.resolve(URL, "feature/v1.0")
        self.assertEqual(meta["commit"], COMMIT_A)
        self.assertIn("/commits/feature%2Fv1.0", opener.urls[0])
        self.assertEqual(client.download(meta), tarball)
        self.assertEqual(opener.urls[1], "https://api.github.com/repos/Owner/DemoRepo/tarball/" + COMMIT_A)
        self.assertEqual(opener.urls[2], "https://codeload.github.com/Owner/DemoRepo/legacy.tar.gz/" + COMMIT_A)

    def test_real_client_bounds_json_and_download(self):
        class Response:
            status = 200
            def __init__(self, body): self.body, self.headers = body, {}
            def getcode(self): return 200
            def geturl(self): return "https://api.github.com/repos/Owner/DemoRepo/commits/HEAD"
            def read(self, n=-1):
                chunk, self.body = self.body[:n], self.body[n:]
                return chunk
            def close(self): pass
        class Opener:
            def __init__(self, body): self.body = body
            def open(self, request, timeout=None): return Response(self.body)
        client = GitHubArchiveClient(opener=Opener(b"x" * (1024 * 1024 + 1)))
        assert_error(self, "github_response_too_large", 413, client.resolve, URL, None)
        huge = make_archive()
        client = GitHubArchiveClient(opener=Opener(huge + huge + b"0" * MAX_ARCHIVE_BYTES))
        assert_error(self, "archive_too_large", 413, client.download, {"owner": "Owner", "repo": "DemoRepo", "commit": COMMIT_A})


class ManagerInstallTests(unittest.TestCase):
    def setUp(self):
        self.tmp = pathlib.Path(tempfile.mkdtemp(prefix="itavern-st-compat-test-"))
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        self.client = FakeArchiveClient()
        self.manager = STCompatManager(self.tmp / "data", client=self.client)

    def publish(self, archive=None, *, owner="Owner", repo="DemoRepo", commit=COMMIT_A, refs=None):
        return self.client.publish(owner, repo, archive if archive is not None else make_archive(commit=commit), commit=commit, refs=refs)

    def test_compatible_install_state_assets_and_frame(self):
        archive = make_archive(manifest={"display_name": 'Demo <b>"Safe"</b>'})
        self.publish(archive)
        record = self.manager.install_github(URL)
        self.assertEqual(record["id"], ID)
        self.assertEqual(record["name"], 'Demo <b>"Safe"</b>')
        self.assertEqual(record["version"], "1.2.3")
        self.assertEqual(record["author"], "Tester")
        self.assertEqual(record["homepage"], "https://example.com/demo")
        self.assertEqual(record["description"], "A demo extension")
        self.assertTrue(record["enabled"])
        self.assertEqual(record["compatibility"]["level"], "ready")
        self.assertEqual(record["compatibility"]["issues"], [])
        self.assertEqual(record["compatibility"]["warnings"], [])
        self.assertEqual(record["compatibility"]["scannedFiles"], ["index.js", "helper.js"])
        self.assertEqual(record["source"]["commit"], COMMIT_A)
        self.assertEqual(record["source"]["sourceUrl"], URL)
        self.assertEqual(record["source"]["url"], URL)
        self.assertEqual(record["source"]["requestedRef"], "HEAD")
        self.assertEqual(record["source"]["archiveSha256"], hashlib.sha256(archive).hexdigest())
        self.assertEqual(record["source"]["archiveBytes"], len(archive))
        self.assertEqual(record["manifest"]["homePage"], "https://example.com/demo")
        self.assertEqual(record["manifest"]["loading_order"], 50)
        self.assertEqual(record["fileCount"], 4)
        self.assertEqual(record["size"], sum(len(data) for data in (
            json.dumps({"display_name": 'Demo <b>"Safe"</b>', "js": "index.js", "css": "style.css", "version": "1.2.3", "author": "Tester",
                        "homePage": "https://example.com/demo", "description": "A demo extension", "loading_order": 50}).encode(),
            SIMPLE_JS.encode(), b"export const helper = 1;\n", SIMPLE_CSS.encode())))
        self.assertEqual(self.client.resolve_calls, [(URL, None)])
        self.assertEqual(self.client.download_calls[0]["commit"], COMMIT_A)
        installed = self.tmp / "data" / "st-extensions" / ID
        self.assertTrue((installed / "index.js").is_file())
        self.assertFalse((installed / ".." / ".." / "outside").exists())
        registry = self.tmp / "data" / "st-compat.json"
        self.assertTrue(registry.is_file())
        self.assertEqual(json.loads(registry.read_text(encoding="utf-8"))["version"], 1)

        state = self.manager.state()
        self.assertEqual(len(state["items"]), 1)
        self.assertEqual(state["items"][0]["id"], ID)
        self.assertEqual(state["runtime"]["mode"], "sandboxed-compat")
        self.assertEqual(state["runtime"]["apiLevel"], 1)
        self.assertIn("sandboxed", state["runtime"]["note"])
        self.assertEqual(state["limits"]["maxArchiveBytes"], MAX_ARCHIVE_BYTES)
        self.assertEqual(state["limits"]["maxFiles"], MAX_FILES)
        self.assertNotIn("settings", state["items"][0])

        data, mime = self.manager.read_asset(ID, "index.js")
        self.assertEqual(data, SIMPLE_JS.encode())
        self.assertTrue(mime.startswith("text/javascript"))
        data, mime = self.manager.read_asset(ID, "style.css")
        self.assertEqual(data, SIMPLE_CSS.encode())
        self.assertTrue(mime.startswith("text/css"))

        frame, mime = self.manager.read_asset(ID, "__compat__/frame.html")
        html_text = frame.decode("utf-8")
        self.assertTrue(mime.startswith("text/html"))
        self.assertIn("&lt;b&gt;&quot;Safe&quot;&lt;/b&gt;", html_text)
        self.assertNotIn("<b>", html_text)
        self.assertIn(f"/st-extensions/{ID}/__compat__/bridge.js?v={COMMIT_A}", html_text)
        self.assertIn('id="st-compat-mount"', html_text)
        self.assertIn('id="extensions_settings"', html_text)
        self.assertIn('id="extensions_settings2"', html_text)
        self.assertNotIn("__DISPLAY_NAME__", html_text)

        bridge, mime = self.manager.read_asset(ID, "__compat__/bridge.js")
        script = bridge.decode("utf-8")
        self.assertTrue(mime.startswith("text/javascript"))
        self.assertNotIn("__EXTENSION_ID__", script)
        self.assertNotIn("__ENTRY_URL__", script)
        self.assertIn(json.dumps(ID), script)
        self.assertIn(f"/st-extensions/{ID}/index.js?v={COMMIT_A}", script)
        for marker in ("getRequestHeaders", "getCurrentChatId", "getCharacters", "getContext", "saveSettingsDebounced",
                       "saveSettings", "eventSource", "extension_settings", "extensionTypes", "parentWindow.postMessage"):
            if marker == "extensionTypes":
                continue
            self.assertIn(marker, script)

    def test_frame_exposes_documented_minimal_st_dom_scaffold_before_bridge(self):
        self.publish()
        record = self.manager.install_github(URL)
        self.assertEqual(record["compatibility"]["level"], "ready")
        frame, mime = self.manager.read_asset(ID, "__compat__/frame.html")
        text = frame.decode("utf-8")
        self.assertTrue(mime.startswith("text/html"))
        for marker in (
            'id="st-compat-st-dom"', 'data-st-compat-dom="minimal-subset"',
            'id="sheld"', 'id="chat"', 'id="send_form"', 'id="leftSendForm"', 'id="rightSendForm"',
            'id="extensionsMenu"', 'id="extensions_settings"', 'id="extensions_settings2"',
        ):
            self.assertIn(marker, text)
        self.assertIn('<textarea id="send_textarea"', text)
        self.assertRegex(text, r'<textarea id="send_textarea"[^>]*></textarea>')
        self.assertIn('.displayNone { display: none !important; }', text)
        # The scaffold is static markup parsed before the only script (the bridge module).
        self.assertLess(text.index('id="st-compat-st-dom"'), text.index('<script type="module"'))
        self.assertEqual(text.count("<script"), 1)
        self.assertNotIn('src="/script.js"', text)
        self.assertNotIn('href="/style.css"', text)
        for disclaimer in ("最小子集", "不等同于完整 SillyTavern DOM", "不保证 SillyTavern CSS", "主题变量或图标字体"):
            self.assertIn(disclaimer, text)

        bridge, _ = self.manager.read_asset(ID, "__compat__/bridge.js")
        script = bridge.decode("utf-8")
        self.assertIn("id: 'minimal-subset'", script)
        self.assertIn("domScaffold: DOM_SCAFFOLD.id", script)
        self.assertIn("domScaffoldIds: DOM_SCAFFOLD.ids", script)
        self.assertIn("not the full SillyTavern DOM", script)
        self.assertIn("no SillyTavern stylesheet", script)
        for scaffold_id in ("sheld", "chat", "send_form", "send_textarea", "rightSendForm", "leftSendForm", "extensionsMenu"):
            self.assertIn(f"'{scaffold_id}'", script)
        # Opaque-origin storage fallback is installed before init and the extension import.
        self.assertIn("function installOpaqueStorageFallback()", script)
        self.assertIn("for (const name of ['localStorage', 'sessionStorage'])", script)
        self.assertIn("const ephemeralStorageNames = installOpaqueStorageFallback();", script)
        self.assertIn("storage: storageInfo", script)
        self.assertIn("persistent: ephemeralStorageNames.length === 0", script)
        self.assertIn("'QuotaExceededError'", script)
        self.assertLess(script.index("installOpaqueStorageFallback();"), script.index("import(entryUrl)"))
        self.assertLess(script.index("storage: storageInfo"), script.index("function handleInit"))
        # Scoped virtual-module metadata, minimal $ shim and generation_after_commands translation.
        for marker in ("const VIRTUAL_MODULE_SHIMS = Object.freeze({", "'/script.js': Object.freeze(['name2', 'eventSource', 'event_types', 'isStreamingEnabled', 'saveSettingsDebounced'])",
                       "'/extensions.js': Object.freeze(['extension_settings'])", "'/group-chats.js': Object.freeze(['selected_group'])", "'/i18n.js': Object.freeze(['t'])",
                       "const JQUERY_SHIM = 'minimal-show-hide-only'", "function createMinimalQueryShim()", "defineValue(window, '$', minimalQuery)", "defineValue(window, 'jQuery', minimalQuery)",
                       "window.dispatchEvent(new Event(CONTEXT_UPDATED_EVENT))", "async function dispatchHostEvent(name, args)", "await emitAsync(afterCommands, ...args)",
                       "ADAPTER_PROFILE === 'topinfobar-chat-actions' ? Object.freeze({", "}) : VIRTUAL_MODULE_SHIMS", "contextEvent: CONTEXT_UPDATED_EVENT", "jquery: ADAPTER_PROFILE === 'topinfobar-chat-actions' ? 'topinfobar-scoped-find-each-highlight-subset' : JQUERY_SHIM",
                       "window.addEventListener('message'"):
            self.assertIn(marker, script)
        self.assertLess(script.index("createMinimalQueryShim()"), script.index("import(entryUrl)"))
        self.assertLess(script.index("async function dispatchHostEvent"), script.index("function handleInit"))
        self.assertIn('id="typing_indicator_template"', text)
        self.assertIn("--SmartThemeBodyColor: #e6e7eb", text)
        self.assertIn(".inline-drawer-content", text)
        self.assertIn(".checkbox_label input[type=\"checkbox\"]", text)

        note = self.manager.state()["runtime"]["note"]
        self.assertIn("minimal, inert SillyTavern-shaped DOM scaffold", note)
        self.assertIn("not the full SillyTavern DOM", note)
        self.assertIn("does not reproduce SillyTavern CSS", note)
        self.assertIn("bounded, frame-local in-memory Storage fallbacks", note)
        self.assertIn("never reach host storage", note)
        self.assertIn("allowlist of SillyTavern internal module imports", note)
        self.assertIn("not general module emulation", note)
        self.assertIn("supports only $(Element).show/hide callbacks, not jQuery", note)

    def test_runtime_hazard_warnings_are_non_blocking_and_ignore_comments_and_strings(self):
        clean = make_archive(manifest={"css": None}, files={
            "index.js": (
                "// localStorage.getItem('language');\n"
                "/* window.localStorage['emoji-mart.x'] */\n"
                "const label = 'localStorage'; // a string, not an access\n"
                "export const clean = label;\n"
            ),
        })
        self.publish(clean)
        record = self.manager.install_github(URL)
        self.assertEqual(record["compatibility"]["level"], "ready")
        self.assertEqual(record["compatibility"]["warnings"], [])

        hazard_archive = make_archive(repo="HazardRepo", commit=COMMIT_B, manifest={"css": None}, files={
            "index.js": (
                "const publicPath = '/scripts/extensions/third-party/Extension-EmojiPicker/dist/';\n"
                "const language = localStorage.getItem('language');\n"
                "export { publicPath, language };\n"
            ),
        })
        hazard_url = self.publish(hazard_archive, repo="HazardRepo", commit=COMMIT_B)
        hazard = self.manager.install_github(hazard_url)
        self.assertEqual(hazard["compatibility"]["level"], "ready")
        self.assertTrue(hazard["enabled"])
        warnings = {item["code"]: item for item in hazard["compatibility"]["warnings"]}
        self.assertEqual(set(warnings), {"opaque-origin-localstorage", "st-absolute-asset-path"})
        for item in warnings.values():
            self.assertEqual(item["file"], "index.js")
        self.assertIn("non-persistent in-memory fallback", warnings["opaque-origin-localstorage"]["message"])
        self.assertIn("lost on reload", warnings["opaque-origin-localstorage"]["message"])
        self.assertIn("/st-extensions/<id>/", warnings["st-absolute-asset-path"]["message"])
        self.assertIn("only resolves /scripts/extensions/third-party/<source repo>/<file> to the same installed extension", warnings["st-absolute-asset-path"]["message"])

    def test_third_party_absolute_assets_only_resolve_to_same_verified_extension(self):
        chunk = "globalThis.__demoChunk = 714;\n"
        archive = make_archive(manifest={"css": "style.css"}, files={
            "index.js": SIMPLE_JS, "helper.js": "export const helper = 1;\n", "style.css": SIMPLE_CSS,
            "dist/714.index.js": chunk, "dist/style.css": SIMPLE_CSS, "__compat__/shadow.js": "not served\n",
        })
        self.publish(archive)
        self.manager.install_github(URL)
        data, mime = self.manager.read_third_party_asset("DemoRepo/dist/714.index.js")
        self.assertEqual(data, chunk.encode())
        self.assertTrue(mime.startswith("text/javascript"))
        # GitHub repo names are case-insensitive; the same extension still has to match.
        self.assertEqual(self.manager.read_third_party_asset("demorepo/dist/714.index.js"), (data, mime))
        # Absolute ST paths never expose the generated compat shims or arbitrary files.
        for rest in ("", "DemoRepo", "DemoRepo/", "/dist/714.index.js", "OtherRepo/dist/714.index.js", "Owner/DemoRepo/dist/714.index.js",
                     "DemoRepo/dist/missing.js", "DemoRepo/dist", "DemoRepo/__compat__/bridge.js", "DemoRepo/__compat__/frame.html",
                     "DemoRepo/__compat__/shadow.js", "DemoRepo/../st-compat.json", "DemoRepo/dist/../../st-compat.json",
                     "DemoRepo/dist\\714.index.js", "DemoRepo/dist/714.index.js\x00", "..", None):
            with self.subTest(rest=rest):
                assert_error(self, "compat_asset_not_found", 404, self.manager.read_third_party_asset, rest)
        # Disabled extensions serve nothing through the absolute path either.
        self.manager.disable(ID)
        assert_error(self, "compat_disabled", 403, self.manager.read_third_party_asset, "DemoRepo/dist/714.index.js")
        self.manager.enable(ID)
        # Bytes are checked against the installed manifest hash before serving.
        target = self.tmp / "data" / "st-extensions" / ID / "dist" / "714.index.js"
        target.write_bytes(b"globalThis.__demoChunk = 999;\n")
        assert_error(self, "compat_integrity_failed", 409, self.manager.read_third_party_asset, "DemoRepo/dist/714.index.js")

    def test_third_party_absolute_assets_fail_closed_when_repo_folder_is_ambiguous(self):
        first = make_archive(repo="DemoRepo", commit=COMMIT_A)
        second = make_archive(repo="DemoRepo", commit=COMMIT_B)
        url_a = self.publish(first, owner="Owner", repo="DemoRepo", commit=COMMIT_A)
        url_b = self.publish(second, owner="Other", repo="DemoRepo", commit=COMMIT_B)
        self.manager.install_github(url_a)
        self.manager.install_github(url_b)
        self.assertEqual(len(self.manager.state()["items"]), 2)
        assert_error(self, "compat_asset_not_found", 404, self.manager.read_third_party_asset, "DemoRepo/index.js")
        # Owner-qualified paths are not part of SillyTavern's absolute layout and are not guessed.
        assert_error(self, "compat_asset_not_found", 404, self.manager.read_third_party_asset, "Owner/DemoRepo/index.js")

    def test_virtual_module_allowlist_accepts_only_pinned_symbols_and_warns(self):
        source = (
            "import {\n"
            "    name2,\n"
            "    eventSource,\n"
            "    event_types,\n"
            "    isStreamingEnabled,\n"
            "    saveSettingsDebounced,\n"
            "} from '../../../../script.js';\n"
            "import { name2 as characterName, event_types as types, isStreamingEnabled as streaming } from '../../../../script.js';\n"
            "import { extension_settings } from '../../../extensions.js';\n"
            "import { selected_group } from '../../../group-chats.js';\n"
            "import { t } from '../../../i18n.js';\n"
            "export const pinned = [name2, characterName, types, streaming, extension_settings, selected_group, t];\n"
        )
        self.publish(make_archive(manifest={"css": None}, files={"index.js": source}))
        record = self.manager.install_github(URL)
        compat = record["compatibility"]
        self.assertEqual(compat["level"], "ready", compat)
        self.assertEqual(compat["issues"], [])
        self.assertTrue(record["enabled"])
        self.assertEqual(compat["scannedFiles"], ["index.js"])
        warnings = [item for item in compat["warnings"] if item["code"] == "st-virtual-module-shim"]
        self.assertEqual(len(warnings), 4, warnings)
        self.assertEqual({item["file"] for item in warnings}, {"index.js"})
        for path in ("/script.js", "/extensions.js", "/group-chats.js", "/i18n.js"):
            messages = [item["message"] for item in warnings if f"virtual-module shim for {path} " in item["message"]]
            self.assertEqual(len(messages), 1, path)
            self.assertIn("ITavern-authored", messages[0])
            self.assertIn("not general SillyTavern module emulation", messages[0])
        script_message = next(item["message"] for item in warnings if "for /script.js " in item["message"])
        for symbol in ("name2", "eventSource", "event_types", "isStreamingEnabled", "saveSettingsDebounced"):
            self.assertIn(symbol, script_message)

    def test_virtual_module_allowlist_blocks_other_symbols_forms_and_modules(self):
        cases = [
            ("unsupported symbol", "import { getContext } from '../../../../script.js';\n", "getContext"),
            ("supported plus unsupported", "import { name2, getContext } from '../../../../script.js';\n", "getContext"),
            ("wrong symbol for module", "import { t } from '../../../../script.js';\n", "does not provide t"),
            ("default import", "import script from '../../../../script.js';\n", "only named imports"),
            ("namespace import", "import * as script from '../../../../script.js';\n", "only named imports"),
            ("side effect import", "import '../../../../script.js';\n", "only named imports"),
            ("dynamic import", "const script = await import('../../../../script.js');\n", "only named imports"),
            ("re-export", "export { name2 } from '../../../../script.js';\n", "only named imports"),
            ("re-export star", "export * from '../../../../script.js';\n", "only named imports"),
            ("other internal module", "import { x } from '../../../../utils.js';\n", None),
            ("non-root virtual resolution", "import { t } from './src/sub/deep.js';\n", None),
        ]
        for name, source, mention in cases:
            with self.subTest(name=name):
                files = {"index.js": source}
                if "deep.js" in source:
                    files["src/sub/deep.js"] = "import { t } from '../../../i18n.js';\n"
                self.publish(make_archive(manifest={"css": None}, files=files))
                record = self.manager.install_github(URL)
                compat = record["compatibility"]
                self.assertEqual(compat["level"], "blocked", (name, compat))
                self.assertFalse(record["enabled"])
                if mention is None:
                    self.assertIn("host-internal-import", issue_codes(compat), name)
                else:
                    self.assertIn("unsupported-virtual-import", issue_codes(compat), name)
                    self.assertTrue(any(mention in item["message"] for item in compat["issues"]), (name, compat["issues"]))

    def test_virtual_shims_are_static_first_party_modules_without_host_apis(self):
        expected_exports = {
            "/script.js": ("name2", "eventSource", "event_types", "isStreamingEnabled", "saveSettingsDebounced"),
            "/extensions.js": ("extension_settings",),
            "/group-chats.js": ("selected_group",),
            "/i18n.js": ("t",),
        }
        for path, symbols in expected_exports.items():
            with self.subTest(path=path):
                data, mime = self.manager.read_virtual_module(path)
                self.assertTrue(mime.startswith("text/javascript"))
                source = data.decode("utf-8")
                self.assertIn("ITavern-authored code, not SillyTavern", source)
                self.assertIn("not general module emulation", source)
                for symbol in symbols:
                    self.assertRegex(source, rf"export (?:let|const|function) {symbol}\b")
                for forbidden in ("fetch(", "XMLHttpRequest", "document.cookie", "localStorage", "sessionStorage", "postMessage(", "import("):
                    self.assertNotIn(forbidden, source)
        for bad in ("", "/utils.js", "/scripts/extensions.js", "/script.js/extra", "/extensions.js/../script.js", "/i18n.js?x=1", None, 5):
            with self.subTest(bad=bad):
                assert_error(self, "compat_asset_not_found", 404, self.manager.read_virtual_module, bad)

    def test_summaryception_adapter_is_exact_pinned_commit_ui_only(self):
        summary_owner, summary_repo = "Lodactio", "Extension-Summaryception"
        summary_commit = SUMMARYCEPTION_ADAPTER["commit"]
        summary_id = extension_id(summary_owner, summary_repo)
        self.assertEqual(summary_id, "st-lodactio-extension-summaryception")
        manifest = {
            "display_name": "Summaryception", "version": "6.7.0", "author": "Lodactio", "js": "index.js", "css": "style.css",
            "generate_interceptor": "summaryceptionGenerateInterceptor",
        }
        archive = make_archive(repo=summary_repo, commit=summary_commit, manifest=manifest, files={
            "index.js": "export const adapterFixture = true;\n", "style.css": SIMPLE_CSS,
        })
        summary_url = self.publish(archive, owner=summary_owner, repo=summary_repo, commit=summary_commit)
        record = self.manager.install_github(summary_url)
        self.assertEqual(record["id"], summary_id)
        self.assertEqual(record["compatibility"]["level"], "ready")
        self.assertTrue(record["enabled"])
        self.assertEqual(record["compatibility"]["issues"], [])
        adapter = record["compatibility"]["adapter"]
        self.assertEqual(adapter["profile"], "summaryception-ui-only")
        self.assertEqual(adapter["mode"], "experimental-ui-only")
        self.assertEqual(adapter["upstreamCommit"], summary_commit)
        self.assertEqual(adapter["upstreamVersion"], "6.7.0")
        self.assertEqual(adapter["capabilities"], {
            "settingsPanel": True, "summarization": False, "promptInjection": False,
            "modelConnections": False, "regexRewrite": False, "memoryPersistence": False,
        })
        self.assertIn("UI-only", adapter["note"])
        self.assertIn("not supported or enabled", adapter["note"])
        codes = warning_codes(record["compatibility"])
        self.assertIn("adapter-experimental-ui-only", codes)
        self.assertIn("generate-interceptor-not-bridged", codes)
        adapter_warning = next(item for item in record["compatibility"]["warnings"] if item["code"] == "adapter-experimental-ui-only")
        self.assertIn("Experimental UI-only adapter (summaryception-ui-only)", adapter_warning["message"])
        self.assertIn("do not enter API keys", adapter_warning["message"])

        frame, _ = self.manager.read_asset(summary_id, "__compat__/frame.html")
        html_text = frame.decode("utf-8")
        stub_path = f"/st-extensions/{summary_id}/__compat__/adapter/summaryception-regex-stub.js?v={summary_commit}"
        self.assertEqual(html_text.count('<script type="importmap">'), 1)
        self.assertIn('"imports"', html_text)
        self.assertIn('"/regex/engine.js":"' + stub_path + '"', html_text)
        self.assertIn('"/scripts/extensions/regex/engine.js":"' + stub_path + '"', html_text)
        self.assertNotIn("__ADAPTER_HEAD__", html_text)

        bridge, _ = self.manager.read_asset(summary_id, "__compat__/bridge.js")
        script = bridge.decode("utf-8")
        self.assertIn('const ADAPTER_PROFILE = "summaryception-ui-only";', script)
        self.assertIn(f"/st-extensions/{summary_id}/__compat__/adapter/summaryception-ui-only.js?v={summary_commit}", script)
        self.assertNotIn("__ADAPTER_PROFILE__", script)
        self.assertNotIn("__ADAPTER_URL__", script)
        self.assertIn("adapterModule.install({ extensionId: EXTENSION_ID, profile: ADAPTER_PROFILE })", script)

        adapter_js, mime = self.manager.read_asset(summary_id, "__compat__/adapter/summaryception-ui-only.js")
        self.assertTrue(mime.startswith("text/javascript"))
        adapter_source = adapter_js.decode("utf-8")
        self.assertIn("ITavern-authored explicit UI-only adapter", adapter_source)
        self.assertIn("general jQuery/ST emulation", adapter_source)
        self.assertIn("export async function install", adapter_source)
        self.assertIn("credentials: 'omit'", adapter_source)
        self.assertIn("const templateUrl = `/st-extensions/${encodeURIComponent(extensionId)}/settings.html`;", adapter_source)
        self.assertIn("settings.enabled = false", adapter_source)
        self.assertIn("control.disabled = true", adapter_source)
        for forbidden in ("XMLHttpRequest", "/proxy/", "api/connection-manager/profiles", "document.cookie", "postMessage(", "localStorage", "sendStreamingRequest"):
            self.assertNotIn(forbidden, adapter_source)
        self.assertIn("ctx.setExtensionPrompt", adapter_source)
        self.assertNotIn("ctx.generateRaw", adapter_source)
        self.assertNotIn("generateRaw =", adapter_source)

        stub_js, mime = self.manager.read_asset(summary_id, "__compat__/adapter/summaryception-regex-stub.js")
        self.assertTrue(mime.startswith("text/javascript"))
        stub_source = stub_js.decode("utf-8")
        self.assertIn("__itavernSummaryceptionRegexStub", stub_source)
        self.assertIn("deliberately exports no getRegexedString", stub_source)
        self.assertNotIn("export function getRegexedString", stub_source)
        self.assertNotIn("export const getRegexedString", stub_source)

    def test_summaryception_other_commits_or_versions_stay_blocked(self):
        summary_owner, summary_repo = "Lodactio", "Extension-Summaryception"
        summary_commit = SUMMARYCEPTION_ADAPTER["commit"]
        cases = [
            ("other commit", COMMIT_B, "6.7.0"),
            ("other manifest version", summary_commit, "6.7.1"),
        ]
        for label, commit, version in cases:
            with self.subTest(label=label):
                manifest = {"display_name": "Summaryception", "version": version, "js": "index.js", "css": None, "generate_interceptor": "summaryceptionGenerateInterceptor"}
                archive = make_archive(repo=summary_repo, commit=commit, manifest=manifest, files={"index.js": "export const ok = true;\n"})
                summary_url = self.publish(archive, owner=summary_owner, repo=summary_repo, commit=commit)
                record = self.manager.install_github(summary_url)
                compat = record["compatibility"]
                self.assertEqual(compat["level"], "blocked", compat)
                self.assertFalse(record["enabled"])
                self.assertIsNone(compat.get("adapter"))
                self.assertIn("adapter-unsupported-version", issue_codes(compat))
                issue = next(item for item in compat["issues"] if item["code"] == "adapter-unsupported-version")
                self.assertIn(summary_commit, issue["message"])
                self.assertIn("v6.7.0", issue["message"])
                self.assertNotIn("adapter-experimental-ui-only", warning_codes(compat))
                assert_error(self, "compat_blocked", 409, self.manager.enable, record["id"])

    def test_adapter_assets_are_not_served_for_generic_extensions(self):
        self.publish()
        record = self.manager.install_github(URL)
        self.assertIsNone(record["compatibility"].get("adapter"))
        self.assertIsNone(record["compatibility"]["adapter"])
        for rel in ("__compat__/adapter/summaryception-ui-only.js", "__compat__/adapter/summaryception-regex-stub.js", "__compat__/adapter/other.js", "__compat__/adapter/../bridge.js"):
            with self.subTest(rel=rel):
                assert_error(self, "compat_asset_not_found", 404, self.manager.read_asset, ID, rel)
        frame, _ = self.manager.read_asset(ID, "__compat__/frame.html")
        html_text = frame.decode("utf-8")
        self.assertNotIn("importmap", html_text)
        self.assertNotIn("__ADAPTER_HEAD__", html_text)
        bridge, _ = self.manager.read_asset(ID, "__compat__/bridge.js")
        script = bridge.decode("utf-8")
        self.assertIn("const ADAPTER_PROFILE = null;", script)
        self.assertIn("const ADAPTER_URL = null;", script)
        self.assertNotIn("summaryception", script.lower())

    def test_topinfobar_adapter_is_exact_pinned_commit_and_scoped_virtual_exports(self):
        owner, repo = "SillyTavern", "Extension-TopInfoBar"
        commit = TOPINFO_ADAPTER["commit"]
        ext_id = extension_id(owner, repo)
        self.assertEqual(ext_id, "st-sillytavern-extension-topinfobar")
        manifest = {"display_name": "Chat Top Bar", "version": "1.0.0", "author": "Cohee1207", "js": "index.js", "css": "style.css"}
        source = (
            "import { getGroupPastChats } from '../../../group-chats.js';\n"
            "import { getPastCharacterChats, animation_duration, animation_easing, getGeneratingApi } from '../../../../script.js';\n"
            "import { debounce, timestampToMoment, sortMoments, uuidv4, waitUntilCondition } from '../../../utils.js';\n"
            "import { debounce_timeout } from '../../../constants.js';\n"
            "import { t } from '../../../i18n.js';\n"
            "export const ok = [getGroupPastChats, getPastCharacterChats, animation_duration, animation_easing, getGeneratingApi, debounce, timestampToMoment, sortMoments, uuidv4, waitUntilCondition, debounce_timeout, t];\n"
        )
        archive = make_archive(repo=repo, commit=commit, manifest=manifest, files={"index.js": source, "style.css": SIMPLE_CSS})
        url = self.publish(archive, owner=owner, repo=repo, commit=commit)
        record = self.manager.install_github(url)
        compat = record["compatibility"]
        self.assertEqual(compat["level"], "ready", compat)
        self.assertEqual(compat["issues"], [])
        self.assertTrue(record["enabled"])
        adapter = compat["adapter"]
        self.assertEqual(adapter["profile"], "topinfobar-chat-actions")
        self.assertEqual(adapter["mode"], "experimental-chat-actions")
        self.assertEqual(adapter["upstreamCommit"], commit)
        self.assertEqual(adapter["capabilities"], {
            "topBar": True, "chatList": True, "switchChat": True, "newChat": True, "searchReadOnlyMirror": True,
            "renameChat": False, "deleteChat": False, "closeChat": False, "chatManager": False, "connectionProfiles": False,
        })
        codes = warning_codes(compat)
        self.assertIn("adapter-topinfobar-experimental", codes)
        self.assertEqual(codes.count("st-virtual-module-shim"), 5)
        warning = next(item for item in compat["warnings"] if item["code"] == "adapter-topinfobar-experimental")
        self.assertIn("strict host RPC", warning["message"])
        self.assertIn("disabled and labelled unsupported", warning["message"])

        frame, _ = self.manager.read_asset(ext_id, "__compat__/frame.html")
        html_text = frame.decode("utf-8")
        self.assertEqual(html_text.count('<script type="importmap">'), 1)
        for root_path in ("/script.js", "/group-chats.js", "/utils.js", "/constants.js"):
            mapped = f"/st-extensions/{ext_id}/__compat__/adapter/topinfobar/{root_path.lstrip('/')}?v={commit}"
            self.assertIn(f'"{root_path}":"{mapped}"', html_text)
        self.assertNotIn("__ADAPTER_HEAD__", html_text)
        bridge, _ = self.manager.read_asset(ext_id, "__compat__/bridge.js")
        script = bridge.decode("utf-8")
        self.assertIn('const ADAPTER_PROFILE = "topinfobar-chat-actions";', script)
        self.assertIn(f"/__compat__/adapter/topinfobar-chat-actions.js?v={commit}", script)
        for rel, marker in {
            "__compat__/adapter/topinfobar-chat-actions.js": "export async function install",
            "__compat__/adapter/topinfobar/script.js": "export async function getPastCharacterChats",
            "__compat__/adapter/topinfobar/group-chats.js": "export async function getGroupPastChats",
            "__compat__/adapter/topinfobar/utils.js": "export function timestampToMoment",
            "__compat__/adapter/topinfobar/constants.js": "export const debounce_timeout",
        }.items():
            with self.subTest(rel=rel):
                data, mime = self.manager.read_asset(ext_id, rel)
                self.assertTrue(mime.startswith("text/javascript"))
                self.assertIn(marker, data.decode("utf-8"))
        adapter_source = self.manager.read_asset(ext_id, "__compat__/adapter/topinfobar-chat-actions.js")[0].decode("utf-8")
        for forbidden in ("XMLHttpRequest", "indexedDB", "document.cookie", "/api/sessions", "sk-"):
            self.assertNotIn(forbidden, adapter_source)
        self.assertIn("supportedActions: ['chats.list', 'chats.open', 'chats.create']", adapter_source)
        self.assertIn("window.fetch = async function scopedFetch", adapter_source)

    def test_topinfobar_other_commits_or_versions_stay_blocked(self):
        owner, repo = "SillyTavern", "Extension-TopInfoBar"
        for label, commit, version in (("other commit", COMMIT_B, "1.0.0"), ("other version", TOPINFO_ADAPTER["commit"], "1.0.1")):
            with self.subTest(label=label):
                manifest = {"display_name": "Chat Top Bar", "version": version, "js": "index.js", "css": None}
                archive = make_archive(repo=repo, commit=commit, manifest=manifest, files={"index.js": "export const ok = true;\n"})
                url = self.publish(archive, owner=owner, repo=repo, commit=commit)
                record = self.manager.install_github(url)
                compat = record["compatibility"]
                self.assertEqual(compat["level"], "blocked", compat)
                self.assertFalse(record["enabled"])
                self.assertIsNone(compat.get("adapter"))
                self.assertIn("adapter-unsupported-version", issue_codes(compat))
                assert_error(self, "compat_blocked", 409, self.manager.enable, record["id"])

    def test_topinfobar_adapter_assets_are_not_served_for_generic_extensions(self):
        self.publish()
        self.manager.install_github(URL)
        for rel in ("__compat__/adapter/topinfobar-chat-actions.js", "__compat__/adapter/topinfobar/script.js", "__compat__/adapter/topinfobar/utils.js"):
            with self.subTest(rel=rel):
                assert_error(self, "compat_asset_not_found", 404, self.manager.read_asset, ID, rel)

    def test_explicit_ref_and_fragment_are_passed_to_client(self):
        first = make_archive(manifest={"version": "1.0.0"})
        second = make_archive(manifest={"version": "2.0.0"}, commit=COMMIT_B)
        self.publish(first, commit=COMMIT_A, refs={"v2": (COMMIT_B, second)})
        via_ref = self.manager.install_github(URL, "v2")
        self.assertEqual(via_ref["source"]["commit"], COMMIT_B)
        self.assertEqual(via_ref["source"]["requestedRef"], "v2")
        self.assertEqual(via_ref["version"], "2.0.0")
        self.assertEqual(self.client.resolve_calls[-1], (URL, "v2"))
        via_fragment = self.manager.install_github(URL + "#v2")
        self.assertEqual(via_fragment["source"]["commit"], COMMIT_B)
        self.assertEqual(self.client.resolve_calls[-1], (URL, "v2"))
        assert_error(self, "invalid_ref", 400, self.manager.install_github, URL + "#v2", "v1")
        self.assertEqual(len(self.client.resolve_calls), 2)

    def test_defaults_and_camelcase_homepage(self):
        minimal = make_archive(manifest=False, files={"manifest.json": json.dumps({"js": "index.js"}).encode(), "index.js": "export default 1;\n"})
        self.publish(minimal)
        record = self.manager.install_github(URL + ".git")
        self.assertEqual(record["name"], "DemoRepo")
        self.assertEqual(record["version"], "0.0.0")
        self.assertEqual(record["author"], "")
        self.assertEqual(record["homepage"], "")
        self.assertEqual(record["description"], "")
        self.assertEqual(record["manifest"]["homePage"], "")
        self.assertEqual(record["manifest"]["loading_order"], 100)
        self.assertEqual(record["manifest"]["dependencies"], [])
        self.assertEqual(record["manifest"]["requires"], [])
        self.assertEqual(record["manifest"]["optional"], [])
        self.assertIsNone(record["manifest"]["css"])
        self.assertEqual(record["source"]["sourceUrl"], URL)
        camel = make_archive(manifest={"homePage": "https://camel.example/demo", "display_name": "", "version": "", "author": None})
        self.publish(camel)
        record2 = self.manager.install_github(URL)
        self.assertEqual(record2["name"], "DemoRepo")
        self.assertEqual(record2["version"], "0.0.0")
        self.assertEqual(record2["homepage"], "https://camel.example/demo")
        self.assertEqual(record2["manifest"]["homePage"], "https://camel.example/demo")
        legacy = make_archive(manifest=False, files={
            "manifest.json": json.dumps({"js": "index.js", "display_name": "Legacy", "homepage": "https://legacy.example"}).encode(),
            "index.js": "export default 1;\n",
        })
        self.publish(legacy)
        record3 = self.manager.install_github(URL)
        self.assertEqual(record3["homepage"], "https://legacy.example")
        self.assertEqual(record3["manifest"]["homePage"], "https://legacy.example")

    def test_manifest_validation_errors_do_not_install(self):
        cases = [
            ("missing manifest", make_archive(include_manifest=False), "invalid_manifest"),
            ("manifest not object", build_archive([tar_member("DemoRepo-aaaaaaa/manifest.json", "[]")]), "invalid_manifest"),
            ("manifest bad json", build_archive([tar_member("DemoRepo-aaaaaaa/manifest.json", "{bad")]), "invalid_manifest"),
            ("missing js", make_archive(manifest={"js": ""}), "invalid_manifest"),
            ("js not string", make_archive(manifest={"js": 42}), "invalid_manifest"),
            ("js absent file", make_archive(manifest={"js": "missing.js"}), "invalid_manifest"),
            ("js traversal", make_archive(manifest={"js": "../index.js"}), "invalid_manifest"),
            ("js backslash", make_archive(manifest={"js": "sub\\index.js"}), "invalid_manifest"),
            ("css absent file", make_archive(manifest={"css": "missing.css"}), "invalid_manifest"),
            ("css wrong type", make_archive(manifest={"css": 12}), "invalid_manifest"),
            ("version wrong type", make_archive(manifest={"version": 2}), "invalid_manifest"),
            ("version too long", make_archive(manifest={"version": "1" * 65}), "invalid_manifest"),
            ("display name wrong type", make_archive(manifest={"display_name": []}), "invalid_manifest"),
            ("homePage wrong type", make_archive(manifest={"homePage": 3}), "invalid_manifest"),
            ("loading_order bool", make_archive(manifest={"loading_order": True}), "invalid_manifest"),
            ("requires wrong type", make_archive(manifest={"requires": "extras"}), "invalid_manifest"),
            ("dependencies not strings", make_archive(manifest={"dependencies": [1]}), "invalid_manifest"),
            ("too many dependencies", make_archive(manifest={"dependencies": [f"dep-{i}" for i in range(51)]}), "invalid_manifest"),
            ("hooks wrong type", make_archive(manifest={"hooks": []}), "invalid_manifest"),
        ]
        for name, archive, code in cases:
            with self.subTest(name=name):
                self.publish(archive)
                assert_error(self, code, 400, self.manager.install_github, URL)
                self.assertFalse((self.tmp / "data" / "st-extensions" / ID).exists())
                self.assertEqual(self.manager.state()["items"], [])
        leftovers = [p.name for p in (self.tmp / "data" / "st-extensions").glob(".staging-*")]
        self.assertEqual(leftovers, [])

    def test_static_scan_blocks_host_bare_missing_and_extras(self):
        cases = [
            ("host relative", "import { x } from '../../../../utils.js';\n", "host-internal-import"),
            ("host absolute", "import '/script.js';\n", "host-internal-import"),
            ("host nested", "export * from '../../../../../utils.js';\n", "host-internal-import"),
            ("host protocol relative", "import '//evil.example/x.js';\n", "host-internal-import"),
            ("bare", "import React from 'react';\n", "bare-module-import"),
            ("bare scoped", "import x from '@scope/pkg';\n", "bare-module-import"),
            ("bare node", "import fs from 'node:fs';\n", "bare-module-import"),
            ("dynamic bare", "const m = await import('lodash');\n", "bare-module-import"),
            ("missing", "import './does-not-exist.js';\n", "missing-relative-import"),
            ("parent outside", "import '../does-not-exist.js';\n", "host-internal-import"),
            ("missing dynamic", "import('./nope.js');\n", "missing-relative-import"),
            ("extras", "export const ok = true;\n", "extras-requires"),
        ]
        for name, source, expected in cases:
            with self.subTest(name=name):
                manifest = {"requires": ["chromadb"]} if expected == "extras-requires" else {"css": None}
                archive = make_archive(manifest=manifest, files={"index.js": source, "style.css": SIMPLE_CSS})
                self.publish(archive)
                record = self.manager.install_github(URL)
                self.assertEqual(record["compatibility"]["level"], "blocked", record["compatibility"])
                self.assertIn(expected, issue_codes(record["compatibility"]))
                self.assertFalse(record["enabled"])
                error = assert_error(self, "compat_blocked", 409, self.manager.enable, ID)
                self.assertTrue(error.extra["issues"])
                self.assertIn(expected, [item["code"] for item in error.extra["issues"]])
                assert_error(self, "compat_disabled", 403, self.manager.read_asset, ID, "index.js")

    def test_nested_imports_cycles_extensionless_and_ignored_comments(self):
        files = {
            "index.js": (
                "// import 'react';\n/* import '../../../../script.js'; */\n"
                "const text = \"import 'left-pad'\";\n"
                "const regex = /import 'evil'/;\n"
                "import { a } from './lib/a';\n"
                "import './style.css';\n"
                "const b = await import('./lib/b.js');\n"
            ),
            "lib/a.js": "export { b } from './b.js';\nimport './a.js';\nexport const a = 1;\n",
            "lib/b.js": "import { a } from './a.js';\nimport '../helper.js';\nexport const b = 2;\n",
            "helper.js": "export const helper = 3;\n",
            "style.css": SIMPLE_CSS,
        }
        archive = make_archive(manifest={"css": None, "display_name": "Nested"}, files=files)
        self.publish(archive)
        record = self.manager.install_github(URL)
        compat = record["compatibility"]
        self.assertEqual(compat["level"], "ready", compat)
        self.assertEqual(compat["issues"], [])
        self.assertEqual(compat["scannedFiles"], ["index.js", "lib/a.js", "lib/b.js", "helper.js"])
        self.assertTrue(record["enabled"])

    def test_nested_outside_import_and_missing_nested_import_block(self):
        files = {
            "index.js": "import './lib/a.js';\n",
            "lib/a.js": "import '../../../../utils.js';\nimport './missing.js';\n",
            "style.css": SIMPLE_CSS,
        }
        archive = make_archive(manifest={"css": None}, files=files)
        self.publish(archive)
        record = self.manager.install_github(URL)
        compat = record["compatibility"]
        self.assertEqual(compat["level"], "blocked")
        self.assertEqual(sorted(issue_codes(compat)), ["host-internal-import", "missing-relative-import"])
        self.assertTrue(all(item.get("file") == "lib/a.js" for item in compat["issues"]))

    def test_warnings_do_not_block(self):
        files = {
            "index.js": "import { thing } from 'https://cdn.example/thing.js';\nimport './helper';\nglobalThis.ok = true;\n",
            "helper.js": "export const helper = 1;\n",
            "style.css": SIMPLE_CSS,
        }
        manifest = {"minimum_client_version": "1.20.1", "generate_interceptor": "intercept", "css": None}
        archive = make_archive(manifest=manifest, files=files, package_json={"name": "demo", "dependencies": {"lodash": "^4.0.0"}, "scripts": {"postinstall": "touch /tmp/bad"}})
        self.publish(archive)
        record = self.manager.install_github(URL)
        self.assertEqual(record["compatibility"]["level"], "ready", record["compatibility"])
        self.assertTrue(record["enabled"])
        codes = warning_codes(record["compatibility"])
        self.assertIn("external-module", codes)
        self.assertIn("st-version-dependent", codes)
        self.assertIn("generate-interceptor-not-bridged", codes)
        self.assertIn("npm-deps-not-installed", codes)
        self.assertFalse((pathlib.Path("/tmp/bad")).exists())
        self.assertFalse((self.tmp / "data" / "st-extensions" / ID / "node_modules").exists())
        self.assertEqual(record["manifest"]["minimum_client_version"], "1.20.1")
        self.assertEqual(record["manifest"]["generate_interceptor"], "intercept")

    def test_archive_security_rejections(self):
        top = f"DemoRepo-{COMMIT_A[:7]}"
        base_files = {"index.js": "export default 1;\n"}
        def with_extra(*extra, manifest=None, files=None, **kwargs):
            return make_archive(manifest=manifest or {"css": None}, files=files if files is not None else base_files, extra=list(extra), **kwargs)
        cases = [
            ("symlink", [tar_member(f"{top}/link.js", kind=tarfile.SYMTYPE, linkname="/etc/passwd")], "archive_disallowed_entry"),
            ("hardlink", [tar_member(f"{top}/hard.js", kind=tarfile.LNKTYPE, linkname=f"{top}/index.js")], "archive_disallowed_entry"),
            ("fifo", [tar_member(f"{top}/pipe", kind=tarfile.FIFOTYPE)], "archive_disallowed_entry"),
            ("char device", [tar_member(f"{top}/dev", kind=tarfile.CHRTYPE)], "archive_disallowed_entry"),
            ("outside top", [tar_member("other/evil.js", b"x")], "invalid_archive_root"),
            ("second top", [tar_member(f"DemoRepo-{COMMIT_B[:7]}/x.js", b"x")], "invalid_archive_root"),
            ("traversal", [tar_member(f"{top}/../evil.js", b"x")], "invalid_archive_path"),
            ("nested traversal", [tar_member(f"{top}/sub/../../evil.js", b"x")], "invalid_archive_path"),
            ("absolute", [tar_member("/tmp/evil.js", b"x")], "invalid_archive_path"),
            ("backslash", [tar_member(f"{top}/sub\\evil.js", b"x")], "invalid_archive_path"),
            ("windows reserved", [tar_member(f"{top}/CON.js", b"x")], "invalid_archive_path"),
            ("trailing dot", [tar_member(f"{top}/bad.", b"x")], "invalid_archive_path"),
            ("duplicate", [tar_member(f"{top}/index.js", b"evil")], "duplicate_archive_entry"),
            ("case duplicate", [tar_member(f"{top}/INDEX.js", b"evil")], "duplicate_archive_entry"),
            ("duplicate dir", [tar_member(f"{top}/sub", kind=tarfile.DIRTYPE), tar_member(f"{top}/sub/", kind=tarfile.DIRTYPE)], "duplicate_archive_entry"),
            ("file dir conflict", [tar_member(f"{top}/index.js/child.js", b"x")], "invalid_archive_path"),
        ]
        for name, extra, expected in cases:
            with self.subTest(name=name):
                archive = with_extra(*extra)
                self.publish(archive)
                assert_error(self, expected, 400 if expected != "archive_file_too_large" else 413, self.manager.install_github, URL) if expected != "duplicate_archive_entry" else None
                if expected == "duplicate_archive_entry":
                    try:
                        self.manager.install_github(URL)
                    except STCompatError as exc:
                        self.assertEqual(exc.code, expected, (name, exc.message))
                    else:
                        self.fail(f"{name} was not rejected")
                self.assertEqual(self.manager.state()["items"], [])
                self.assertFalse((self.tmp / "data" / "st-extensions" / ID).exists())

    def test_wrong_top_directory_and_top_level_file_rejected(self):
        for archive in (
            make_archive(top=f"DemoRepo-{COMMIT_B[:7]}", manifest={"css": None}, files={"index.js": "export default 1;\n"}),
            make_archive(top="Evil-aaaaaaa", manifest={"css": None}, files={"index.js": "export default 1;\n"}),
            build_archive([tar_member("manifest.json", json.dumps({"js": "index.js"}).encode()), tar_member("index.js", "export default 1;\n")]),
        ):
            self.publish(archive)
            assert_error(self, "invalid_archive_root", 400, self.manager.install_github, URL)
            self.assertEqual(self.manager.state()["items"], [])

    def test_archive_without_explicit_top_dir_entry_is_accepted(self):
        archive = make_archive(manifest={"css": None}, files={"index.js": "export default 1;\n"}, include_top=False)
        self.publish(archive)
        record = self.manager.install_github(URL)
        self.assertTrue(record["enabled"])
        self.assertIsNotNone(self.manager.read_asset(ID, "index.js")[0])

    def test_archive_sizes_counts_and_truncation(self):
        top = f"DemoRepo-{COMMIT_A[:7]}"
        def archive_with(files, manifest=None):
            return make_archive(manifest=manifest or {"css": None}, files=files)
        # One file over 20 MiB (mostly compressible).
        self.publish(archive_with({"index.js": "export default 1;\n", "big.bin": b"\0" * (MAX_FILE_BYTES + 1)}))
        assert_error(self, "archive_file_too_large", 413, self.manager.install_github, URL)
        # Total over 64 MiB with each file under 20 MiB: four 17 MiB files.
        files = {"index.js": "export default 1;\n", **{f"part{i}.bin": b"\0" * (17 * 1024 * 1024) for i in range(4)}}
        self.publish(archive_with(files))
        assert_error(self, "archive_too_large", 413, self.manager.install_github, URL)
        self.assertFalse((self.tmp / "data" / "st-extensions" / ID).exists())
        # Too many files (401 regular files besides the manifest).
        many = {"index.js": "export default 1;\n", **{f"f{i}.txt": b"" for i in range(MAX_FILES - 1)}}
        self.publish(archive_with(many))
        assert_error(self, "archive_too_many_files", 413, self.manager.install_github, URL)
        # Too many entries (1201 directories).
        entries = [tar_member(top, kind=tarfile.DIRTYPE), tar_member(f"{top}/manifest.json", json.dumps({"js": "index.js", "css": None}).encode()),
                   tar_member(f"{top}/index.js", b"export default 1;\n")]
        entries.extend(tar_member(f"{top}/d{i}", kind=tarfile.DIRTYPE) for i in range(MAX_ARCHIVE_ENTRIES))
        self.publish(build_archive(entries))
        assert_error(self, "archive_too_many_entries", 413, self.manager.install_github, URL)
        # Compressed archive over the limit is rejected before parsing, even when it is not a valid gzip stream.
        self.publish(b"x" * (MAX_ARCHIVE_BYTES + 1))
        assert_error(self, "archive_too_large", 413, self.manager.install_github, URL)
        # Truncated/garbage gzip.
        self.publish(b"not a gzip archive")
        assert_error(self, "invalid_archive", 400, self.manager.install_github, URL)
        # Nothing leaked into staging or the final directory after failures.
        extensions = self.tmp / "data" / "st-extensions"
        self.assertEqual([p.name for p in extensions.glob(".staging-*")], [])
        self.assertFalse((extensions / ID).exists())

    def test_client_errors_are_mapped_without_leaking_details(self):
        class FailingClient:
            def resolve(self, url, ref=None):
                raise TimeoutError("secret internal host")
            def download(self, meta):
                return b""
        manager = STCompatManager(self.tmp / "other", client=FailingClient())
        error = assert_error(self, "github_resolve_failed", 502, manager.install_github, URL)
        self.assertNotIn("secret internal host", error.message)

        class BadClient(FailingClient):
            def resolve(self, url, ref=None):
                return {"commit": "not-a-sha"}
        manager = STCompatManager(self.tmp / "other2", client=BadClient())
        assert_error(self, "github_resolve_failed", 502, manager.install_github, URL)

        class BadDownload(FailingClient):
            def resolve(self, url, ref=None):
                return {"commit": COMMIT_A}
            def download(self, meta):
                raise OSError("secret path")
        manager = STCompatManager(self.tmp / "other3", client=BadDownload())
        error = assert_error(self, "github_download_failed", 502, manager.install_github, URL)
        self.assertNotIn("secret path", error.message)


class ManagerLifecycleTests(unittest.TestCase):
    def setUp(self):
        self.tmp = pathlib.Path(tempfile.mkdtemp(prefix="itavern-st-compat-life-"))
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        self.data = self.tmp / "data"
        self.client = FakeArchiveClient()
        self.manager = STCompatManager(self.data, client=self.client)

    def publish(self, archive=None, *, owner="Owner", repo="DemoRepo", commit=COMMIT_A, refs=None, **kwargs):
        if archive is None:
            kwargs.setdefault("repo", repo)
            archive = make_archive(commit=commit, **kwargs)
        return self.client.publish(owner, repo, archive, commit=commit, refs=refs)

    def reload(self):
        return STCompatManager(self.data, client=self.client)

    def test_settings_roundtrip_persistence_and_limits(self):
        self.publish()
        self.manager.install_github(URL)
        self.assertEqual(self.manager.get_settings(ID), {"id": ID, "settings": {}})
        original = {"theme": "dark", "nested": {"list": [1, 2, {"ok": True}]}, "中文": "值", "empty": None}
        saved = self.manager.save_settings(ID, original)
        self.assertEqual(saved, {"id": ID, "settings": original})
        self.assertEqual(self.manager.get_settings(ID)["settings"], original)
        self.assertGreater(self.manager.state()["items"][0]["settingsBytes"], 0)
        reloaded = self.reload()
        self.assertEqual(reloaded.get_settings(ID)["settings"], original)
        # JSON canonicalization: tuples become arrays, invalid values are rejected.
        reloaded.save_settings(ID, {"tuple": (1, 2)})
        self.assertEqual(reloaded.get_settings(ID)["settings"], {"tuple": [1, 2]})
        for bad in ([], "x", None, 3):
            assert_error(self, "invalid_settings", 400, reloaded.save_settings, ID, bad)
        assert_error(self, "invalid_settings", 400, reloaded.save_settings, ID, {"bad": float("nan")})
        assert_error(self, "invalid_settings", 400, reloaded.save_settings, ID, {"bad": {1, 2}})
        oversized = {"blob": "x" * (MAX_SETTINGS_BYTES + 1)}
        assert_error(self, "settings_too_large", 413, reloaded.save_settings, ID, oversized)
        self.assertEqual(reloaded.get_settings(ID)["settings"], {"tuple": [1, 2]})
        assert_error(self, "compat_not_found", 404, reloaded.get_settings, "st-nope")
        assert_error(self, "compat_not_found", 404, reloaded.save_settings, "st-nope", {})

    def test_update_replaces_files_preserves_settings_and_rolls_back_on_save_failure(self):
        v1 = make_archive(manifest={"version": "1.0.0", "display_name": "Version One", "css": None}, files={
            "index.js": "export const version = 1;\n", "old-only.js": "export const old = true;\n"})
        self.publish(v1)
        first = self.manager.install_github(URL)
        self.assertTrue(first["enabled"])
        self.manager.save_settings(ID, {"keep": "me"})
        self.assertTrue((self.data / "st-extensions" / ID / "old-only.js").exists())

        v2 = make_archive(commit=COMMIT_B, manifest={"version": "2.0.0", "display_name": "Version Two", "css": None}, files={
            "index.js": "export const version = 2;\n", "new-only.js": "export const newer = true;\n"})
        self.publish(v2, commit=COMMIT_B)
        with mock.patch("backend.st_compat._atomic_write_json", side_effect=OSError("disk full")):
            with self.assertRaises(OSError):
                self.manager.install_github(URL)
        # Failed update leaves old files, old record, and settings exactly as they were.
        self.assertEqual(self.manager.read_asset(ID, "index.js")[0], b"export const version = 1;\n")
        self.assertTrue((self.data / "st-extensions" / ID / "old-only.js").exists())
        self.assertFalse((self.data / "st-extensions" / ID / "new-only.js").exists())
        self.assertEqual(self.manager.get_settings(ID)["settings"], {"keep": "me"})
        self.assertEqual(self.manager.state()["items"][0]["version"], "1.0.0")
        self.assertEqual(self.manager.state()["items"][0]["source"]["commit"], COMMIT_A)
        self.assertEqual([p.name for p in (self.data / "st-extensions").glob(".backup-*")], [])
        # A clean reload also still sees version one.
        self.assertEqual(self.reload().state()["items"][0]["version"], "1.0.0")

        fresh = self.reload()
        updated = fresh.install_github(URL)
        self.assertEqual(updated["version"], "2.0.0")
        self.assertEqual(updated["name"], "Version Two")
        self.assertEqual(updated["source"]["commit"], COMMIT_B)
        self.assertTrue(updated["enabled"])
        self.assertEqual(fresh.get_settings(ID)["settings"], {"keep": "me"})
        self.assertEqual(fresh.read_asset(ID, "index.js")[0], b"export const version = 2;\n")
        self.assertFalse((self.data / "st-extensions" / ID / "old-only.js").exists())
        self.assertTrue((self.data / "st-extensions" / ID / "new-only.js").exists())
        self.assertEqual([p.name for p in (self.data / "st-extensions").glob(".backup-*")], [])
        self.assertEqual([p.name for p in (self.data / "st-extensions").glob(".staging-*")], [])
        second = STCompatManager(self.data, client=self.client)
        self.assertEqual(second.state()["items"][0]["version"], "2.0.0")
        self.assertEqual(second.read_asset(ID, "new-only.js")[0], b"export const newer = true;\n")
        # Updating to a blocked build replaces files but refuses to keep it enabled.
        bad = make_archive(commit=COMMIT_A, manifest={"version": "3.0.0", "css": None}, files={"index.js": "import 'react';\n"})
        self.publish(bad, commit=COMMIT_A)
        blocked = second.install_github(URL)
        self.assertFalse(blocked["enabled"])
        self.assertEqual(blocked["compatibility"]["level"], "blocked")
        self.assertEqual(second.get_settings(ID)["settings"], {"keep": "me"})

    def test_enable_disable_dependencies_and_reload(self):
        self.publish(owner="Owner", repo="Dep")
        dep_id = extension_id("Owner", "Dep")
        dep_record = self.manager.install_github("https://github.com/Owner/Dep")
        self.assertTrue(dep_record["enabled"])
        child = make_archive(repo="Child", manifest={"dependencies": [dep_id], "css": None}, files={"index.js": "export default 1;\n"})
        self.publish(archive=child, owner="Owner", repo="Child")
        child_id = extension_id("Owner", "Child")
        record = self.manager.install_github("https://github.com/Owner/Child")
        self.assertEqual(record["compatibility"]["level"], "ready", record["compatibility"])
        self.assertTrue(record["enabled"])
        self.manager.disable(dep_id)
        child_view = next(item for item in self.manager.state()["items"] if item["id"] == child_id)
        self.assertEqual(child_view["compatibility"]["level"], "blocked")
        self.assertEqual(issue_codes(child_view["compatibility"]), ["extension-dependency-disabled"])
        child_view_again = self.manager.disable(child_id)
        self.assertFalse(child_view_again["enabled"])
        err = assert_error(self, "compat_blocked", 409, self.manager.enable, child_id)
        self.assertEqual([item["code"] for item in err.extra["issues"]], ["extension-dependency-disabled"])
        self.manager.enable(dep_id)
        self.assertTrue(self.manager.enable(child_id)["enabled"])
        reloaded = self.reload()
        self.assertTrue(next(item for item in reloaded.state()["items"] if item["id"] == child_id)["enabled"])

        # Disabled extensions do not serve assets; enabling an already enabled one is idempotent.
        self.assertTrue(self.manager.enable(child_id)["enabled"])
        self.manager.disable(child_id)
        assert_error(self, "compat_disabled", 403, self.manager.read_asset, child_id, "index.js")
        assert_error(self, "compat_disabled", 403, self.manager.read_asset, child_id, "__compat__/frame.html")
        self.manager.record_runtime(child_id, {"level": "error", "message": "failed before disable"})
        self.assertFalse(self.manager.state()["items"][[i["id"] for i in self.manager.state()["items"]].index(child_id)]["enabled"])
        self.assertEqual(self.manager.enable(child_id)["lastRun"]["level"], "error")

        # Missing dependency blocks installation and enable; installing the dependency later makes it ready.
        fresh = STCompatManager(self.tmp / "data2", client=self.client)
        missing_id = "st-owner-notinstalled"
        archive = make_archive(repo="NeedsDep", manifest={"dependencies": [missing_id], "css": None}, files={"index.js": "export default 1;\n"})
        url = self.client.publish("Owner", "NeedsDep", archive)
        missing = fresh.install_github(url)
        self.assertEqual(missing["compatibility"]["level"], "blocked")
        self.assertEqual(issue_codes(missing["compatibility"]), ["missing-extension-dependency"])
        self.assertFalse(missing["enabled"])
        err = assert_error(self, "compat_blocked", 409, fresh.enable, missing["id"])
        self.assertEqual(issue_codes({"issues": err.extra["issues"]}), ["missing-extension-dependency"])
        dep_archive = make_archive(repo="NotInstalled", manifest={"css": None}, files={"index.js": "export default 1;\n"})
        self.client.publish("Owner", "NotInstalled", dep_archive)
        dep_installed = fresh.install_github("https://github.com/Owner/NotInstalled")
        self.assertEqual(dep_installed["id"], missing_id)
        now_ready = next(item for item in fresh.state()["items"] if item["id"] == missing["id"])
        self.assertEqual(now_ready["compatibility"]["level"], "ready", now_ready["compatibility"])
        self.assertEqual(fresh.enable(missing["id"])["compatibility"]["level"], "ready")

    def test_self_and_mutual_dependencies_do_not_enable(self):
        self_dep = make_archive(repo="SelfDep", manifest={"dependencies": ["st-owner-selfdep"], "css": None}, files={"index.js": "export default 1;\n"})
        url = self.client.publish("Owner", "SelfDep", self_dep)
        self.assertEqual(self.manager.install_github(url)["compatibility"]["level"], "blocked")
        # A depends on B, B depends on A: neither can be enabled first.
        a_id, b_id = "st-owner-a", "st-owner-b"
        a_archive = make_archive(repo="A", manifest={"dependencies": [b_id], "css": None}, files={"index.js": "export default 1;\n"})
        b_archive = make_archive(repo="B", manifest={"dependencies": [a_id], "css": None}, files={"index.js": "export default 1;\n"})
        url_a = self.client.publish("Owner", "A", a_archive)
        self.client.publish("Owner", "B", b_archive)
        self.assertFalse(self.manager.install_github(url_a)["enabled"])
        self.assertFalse(self.manager.install_github("https://github.com/Owner/B")["enabled"])
        assert_error(self, "compat_blocked", 409, self.manager.enable, a_id)
        assert_error(self, "compat_blocked", 409, self.manager.enable, b_id)

    def test_runtime_reporting_and_uninstall(self):
        self.publish()
        self.manager.install_github(URL)
        info = self.manager.record_runtime(ID, {"level": "info", "message": "activated"})
        self.assertEqual(info["lastRun"]["level"], "info")
        self.assertEqual(info["lastRun"]["message"], "activated")
        self.assertTrue(info["lastRun"]["at"].endswith("Z"))
        self.assertTrue(info["enabled"])
        long_message = "e" * 800
        reported = self.manager.record_runtime(ID, {"level": "error", "message": long_message})
        self.assertEqual(len(reported["lastRun"]["message"]), 500)
        self.assertEqual(reported["lastRun"]["level"], "error")
        self.assertTrue(reported["enabled"])
        reloaded = self.reload()
        self.assertEqual(reloaded.state()["items"][0]["lastRun"]["message"], "e" * 500)
        for bad in (None, [], {"level": "warning", "message": "x"}, {"level": "info"}, {"level": "info", "message": 3}):
            assert_error(self, "invalid_runtime_report", 400, reloaded.record_runtime, ID, bad)
        assert_error(self, "compat_not_found", 404, reloaded.record_runtime, "st-nope", {"level": "info", "message": "x"})
        reloaded.save_settings(ID, {"remove": "me"})
        removed = reloaded.uninstall(ID)
        self.assertEqual(removed, {"removed": True, "id": ID})
        self.assertFalse((self.data / "st-extensions" / ID).exists())
        self.assertEqual(self.reload().state()["items"], [])
        assert_error(self, "compat_not_found", 404, reloaded.uninstall, ID)
        assert_error(self, "compat_not_found", 404, reloaded.enable, ID)
        assert_error(self, "compat_not_found", 404, reloaded.disable, ID)
        assert_error(self, "compat_not_found", 404, reloaded.read_asset, ID, "index.js")
        self.assertEqual([p.name for p in (self.data / "st-extensions").glob(".deleted-*")], [])

    def test_asset_paths_are_confined_and_tampering_detected(self):
        files = {
            "index.js": "export default 1;\n", "sub/asset.json": '{"ok":true}', "style.css": SIMPLE_CSS,
            "__compat__/shadow.js": "should not be served\n",
        }
        archive = make_archive(manifest={"css": "style.css"}, files=files)
        self.publish(archive)
        self.manager.install_github(URL)
        data, mime = self.manager.read_asset(ID, "sub/asset.json")
        self.assertEqual(data, b'{"ok":true}')
        self.assertTrue(mime.startswith("application/json"))
        data, mime = self.manager.read_asset(ID, "__compat__/frame.html")
        self.assertIn(b"st-compat-scaffold", data)
        data, mime = self.manager.read_asset(ID, "__compat__/bridge.js")
        self.assertNotEqual(data, b"should not be served\n")
        for rel in ("../st-compat.json", "../../st-compat.json", "sub/../../st-compat.json", "__compat__/shadow.js", "__compat__/../index.js",
                    "missing.js", "sub", "", "/index.js", "sub\\asset.json", "index.js\x00", "%2e%2e/st-compat.json"):
            with self.subTest(rel=rel):
                assert_error(self, "compat_asset_not_found", 404, self.manager.read_asset, ID, rel)
        for bad_id in ("../x", "st-owner-demporepo/../x", "demo", "", None):
            assert_error(self, "compat_not_found", 404, self.manager.read_asset, bad_id, "index.js")
        # Tampered bytes on disk are never served.
        target = self.data / "st-extensions" / ID / "sub" / "asset.json"
        target.write_bytes(b'{"ok":false}')
        assert_error(self, "compat_integrity_failed", 409, self.manager.read_asset, ID, "sub/asset.json")
        # Reload detects the modified install, blocks enable, and reports it in state.
        reloaded = self.reload()
        item = reloaded.state()["items"][0]
        self.assertEqual(item["compatibility"]["level"], "blocked")
        self.assertIn("installed-files-modified", issue_codes(item["compatibility"]))
        reloaded.disable(ID)
        assert_error(self, "compat_blocked", 409, reloaded.enable, ID)

    def test_corrupt_registry_fails_closed(self):
        self.publish()
        self.manager.install_github(URL)
        (self.data / "st-compat.json").write_text("{not-json", encoding="utf-8")
        broken = self.reload()
        assert_error(self, "compat_registry_corrupt", 500, broken.state)
        self.assertIn("{not-json", (self.data / "st-compat.json").read_text(encoding="utf-8"))


class StCompatHttpTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = pathlib.Path(tempfile.mkdtemp(prefix="itavern-st-compat-http-"))
        cls.client = FakeArchiveClient()
        cls.archive = make_archive(manifest={"display_name": "HTTP Demo"}, files={
            "index.js": SIMPLE_JS, "helper.js": "export const helper = 1;\n", "style.css": SIMPLE_CSS, "logo.svg": "<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>",
            "dist/714.index.js": "globalThis.__httpChunk = 714;\n",
        })
        cls.client.publish("Owner", "DemoRepo", cls.archive, commit=COMMIT_A)
        cls.server = backend_main.create_server("127.0.0.1", 0, site_dir=str(ROOT / "dist"), data_dir=str(cls.tmp / "data"), auth_enabled=False,
                                                plugins_dir=str(cls.tmp / "plugins"), package_dir=str(cls.tmp / "catalog"))
        cls.manager = STCompatManager(cls.tmp / "data", client=cls.client)
        backend_main.ST_COMPAT_MANAGER = cls.manager
        cls.server.st_compat_manager = cls.manager
        cls.port = cls.server.server_address[1]
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join(timeout=5)
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def request(self, method: str, path: str, body=None, headers=None):
        hdrs = dict(headers or {})
        payload = None
        if body is not None:
            payload = json.dumps(body, ensure_ascii=False).encode("utf-8")
            hdrs.setdefault("Content-Type", "application/json")
        # The HTTP/1.0 server may close a rejected request before draining its body; Windows can surface that as a reset.
        for attempt in range(3):
            conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
            try:
                conn.request(method, path, body=payload, headers=hdrs)
                response = conn.getresponse()
                raw = response.read()
                status = response.status
                response_headers = {k.lower(): v for k, v in response.getheaders()}
                break
            except (ConnectionResetError, ConnectionAbortedError, BrokenPipeError):
                if attempt == 2:
                    raise
                time.sleep(0.05)
            finally:
                conn.close()
        try:
            parsed = json.loads(raw.decode("utf-8")) if raw else None
        except Exception:
            parsed = None
        return status, response_headers, raw, parsed

    def test_full_http_lifecycle_headers_and_errors(self):
        status, headers, raw, payload = self.request("GET", "/api/st-compat/extensions")
        self.assertEqual(status, 200, raw)
        self.assertEqual(payload["items"], [])
        self.assertEqual(payload["runtime"]["mode"], "sandboxed-compat")

        # Validation happens before any upstream lookup.
        calls_before = len(self.client.resolve_calls)
        for body in ({}, {"url": ""}, {"url": 123}, {"url": "https://evil.example/Owner/DemoRepo"}, {"url": "http://github.com/Owner/DemoRepo"},
                     {"url": URL + "?x=1"}, {"url": URL, "ref": "../main"}, {"url": URL, "ref": 5}):
            with self.subTest(body=body):
                status, _, _, payload = self.request("POST", "/api/st-compat/install-link", body)
                self.assertEqual(status, 400, payload)
                self.assertIn("code", payload)
        self.assertEqual(len(self.client.resolve_calls), calls_before)
        status, _, _, payload = self.request("POST", "/api/st-compat/install-link", {"url": URL + "#" + "z" * 121})
        self.assertEqual(status, 400)
        self.assertEqual(payload["code"], "invalid_ref")
        status, _, _, payload = self.request("POST", "/api/st-compat/install-link", {"url": "https://github.com/Owner/Missing"})
        self.assertEqual(status, 404)
        self.assertEqual(payload["code"], "github_not_found")
        status, _, _, payload = self.request("POST", "/api/st-compat/install-link", None)
        self.assertEqual(status, 400)

        status, _, _, record = self.request("POST", "/api/st-compat/install-link", {"url": URL})
        self.assertEqual(status, 200, record)
        self.assertEqual(record["id"], ID)
        self.assertTrue(record["enabled"])
        self.assertEqual(record["compatibility"]["level"], "ready")
        status, _, _, listing = self.request("GET", "/api/st-compat/extensions")
        self.assertEqual(status, 200)
        self.assertEqual([item["id"] for item in listing["items"]], [ID])
        preview = listing["items"][0]
        self.assertEqual(preview["manifest"]["homePage"], "https://example.com/demo")
        for key in ("id", "name", "version", "author", "description", "homepage", "enabled", "installedAt", "source", "manifest", "compatibility", "size", "fileCount", "settingsBytes", "lastRun"):
            self.assertIn(key, preview)

        # Frame HTML: CSP sandbox without same-origin, CORS, no-store, nosniff.
        status, headers, raw, _ = self.request("GET", f"/st-extensions/{ID}/__compat__/frame.html?nonce=test-nonce-123&v={COMMIT_A}")
        self.assertEqual(status, 200)
        self.assertEqual(headers.get("content-security-policy"), "sandbox allow-scripts; frame-ancestors 'self'")
        self.assertEqual(headers.get("access-control-allow-origin"), "*")
        self.assertIn("no-store", headers.get("cache-control", ""))
        self.assertEqual(headers.get("x-content-type-options"), "nosniff")
        self.assertTrue(headers.get("content-type", "").startswith("text/html"))
        self.assertIn(b"HTTP Demo", raw)
        self.assertIn(f"/st-extensions/{ID}/__compat__/bridge.js?v={COMMIT_A}".encode(), raw)
        self.assertNotIn(b"test-nonce-123", raw)

        status, headers, raw, _ = self.request("GET", f"/st-extensions/{ID}/__compat__/bridge.js?v={COMMIT_A}&nonce=test-nonce-123")
        self.assertEqual(status, 200)
        self.assertTrue(headers.get("content-type", "").startswith("text/javascript"))
        self.assertEqual(headers.get("access-control-allow-origin"), "*")
        self.assertEqual(headers.get("content-security-policy"), "sandbox allow-scripts; frame-ancestors 'self'")
        self.assertIn("no-store", headers.get("cache-control", ""))
        script = raw.decode("utf-8")
        self.assertIn("searchParams.get('nonce')", script)
        self.assertIn("type: 'save-settings'", script)
        self.assertIn("type: 'activated'", script)
        self.assertNotIn("__ENTRY_URL__", script)

        status, headers, raw, _ = self.request("GET", f"/st-extensions/{ID}/index.js?v={COMMIT_A}")
        self.assertEqual(status, 200)
        self.assertEqual(raw, SIMPLE_JS.encode())
        self.assertTrue(headers.get("content-type", "").startswith("text/javascript"))
        self.assertEqual(headers.get("access-control-allow-origin"), "*")
        status, headers, raw, _ = self.request("GET", f"/st-extensions/{ID}/style.css")
        self.assertEqual(status, 200)
        self.assertTrue(headers.get("content-type", "").startswith("text/css"))
        status, headers, raw, _ = self.request("GET", f"/st-extensions/{ID}/logo.svg")
        self.assertEqual(status, 200)
        self.assertTrue(headers.get("content-type", "").startswith("image/svg+xml"))
        status, headers, raw, payload = self.request("GET", f"/st-extensions/{ID}/missing.js")
        self.assertEqual(status, 404)
        self.assertEqual(payload["code"], "compat_asset_not_found")

        # A bundled extension's hardcoded ST absolute chunk URL resolves only to its own verified file,
        # with the same sandbox/CORS/no-store headers as the compat asset route.
        for third_party_path in ("/scripts/extensions/third-party/DemoRepo/dist/714.index.js",
                                 "/scripts/extensions/third-party/demorepo/dist/714.index.js"):
            with self.subTest(third_party_path=third_party_path):
                status, headers, raw, _ = self.request("GET", third_party_path)
                self.assertEqual(status, 200, raw)
                self.assertEqual(raw, b"globalThis.__httpChunk = 714;\n")
                self.assertTrue(headers.get("content-type", "").startswith("text/javascript"))
                self.assertEqual(headers.get("access-control-allow-origin"), "*")
                self.assertEqual(headers.get("content-security-policy"), "sandbox allow-scripts; frame-ancestors 'self'")
                self.assertIn("no-store", headers.get("cache-control", ""))
                self.assertEqual(headers.get("x-content-type-options"), "nosniff")
        for path in ("/scripts/extensions/third-party/", "/scripts/extensions/third-party/DemoRepo/",
                     "/scripts/extensions/third-party/OtherRepo/dist/714.index.js",
                     "/scripts/extensions/third-party/Owner/DemoRepo/dist/714.index.js",
                     "/scripts/extensions/third-party/DemoRepo/dist/missing.js",
                     "/scripts/extensions/third-party/DemoRepo/__compat__/bridge.js",
                     "/scripts/extensions/third-party/DemoRepo/__compat__/frame.html",
                     "/scripts/extensions/third-party/DemoRepo/../st-compat.json",
                     "/scripts/extensions/third-party/DemoRepo/%2e%2e/%2e%2e/st-compat.json",
                     "/scripts/extensions/third-party/DemoRepo/..%2f..%2fst-compat.json",
                     "/scripts/extensions/third-party/DemoRepo/dist%5c..%5c..%5cst-compat.json",
                     "/scripts/extensions/third-party/DemoRepo/dist/714.index.js%00"):
            with self.subTest(path=path):
                status, _, raw, payload = self.request("GET", path)
                self.assertEqual(status, 404, (path, raw[:200]))
                self.assertEqual(payload["code"], "compat_asset_not_found")

        # Only the four exact root paths serve static ITavern-authored virtual-module shims; same headers, no cookies.
        for shim_path, marker in {
            "/script.js": b"export let name2", "/extensions.js": b"export const extension_settings",
            "/group-chats.js": b"export let selected_group", "/i18n.js": b"export function t(",
        }.items():
            with self.subTest(shim_path=shim_path):
                status, headers, raw, _ = self.request("GET", shim_path)
                self.assertEqual(status, 200, raw[:200])
                self.assertIn(marker, raw)
                self.assertIn(b"ITavern-authored code, not SillyTavern", raw)
                self.assertTrue(headers.get("content-type", "").startswith("text/javascript"))
                self.assertEqual(headers.get("access-control-allow-origin"), "*")
                self.assertEqual(headers.get("content-security-policy"), "sandbox allow-scripts; frame-ancestors 'self'")
                self.assertIn("no-store", headers.get("cache-control", ""))
                self.assertEqual(headers.get("x-content-type-options"), "nosniff")
                self.assertNotIn("set-cookie", headers)

        # Encoded traversal never escapes the extension asset root.
        for path in (f"/st-extensions/{ID}/%2e%2e/%2e%2e/st-compat.json", f"/st-extensions/{ID}/..%2f..%2fst-compat.json",
                     f"/st-extensions/{ID}/%2e%2e%5cst-compat.json", f"/st-extensions/{ID}/__compat__/evil.js"):
            with self.subTest(path=path):
                status, headers, raw, payload = self.request("GET", path)
                self.assertEqual(status, 404, (path, raw[:200]))
                self.assertEqual(payload["code"], "compat_asset_not_found")

        # Settings: GET, PUT wrapper, PATCH and POST aliases, strict validation.
        status, _, _, payload = self.request("GET", f"/api/st-compat/extensions/{ID}/settings")
        self.assertEqual(status, 200)
        self.assertEqual(payload, {"id": ID, "settings": {}})
        settings = {"theme": "dark", "values": [1, 2, 3]}
        for method in ("PUT", "PATCH", "POST"):
            with self.subTest(method=method):
                new_settings = {**settings, "via": method}
                status, _, _, payload = self.request(method, f"/api/st-compat/extensions/{ID}/settings", {"settings": new_settings})
                self.assertEqual(status, 200, payload)
                self.assertEqual(payload, {"id": ID, "settings": new_settings})
                status, _, _, payload = self.request("GET", f"/api/st-compat/extensions/{ID}/settings")
                self.assertEqual(payload["settings"], new_settings)
        for method in ("PUT", "PATCH", "POST"):
            for body in ({}, {"settings": []}, {"settings": "x"}, [1, 2]):
                with self.subTest(method=method, body=body):
                    status, _, _, payload = self.request(method, f"/api/st-compat/extensions/{ID}/settings", body)
                    self.assertEqual(status, 400, payload)
                    self.assertEqual(payload["code"], "invalid_settings")
        status, _, _, payload = self.request("PUT", f"/api/st-compat/extensions/{ID}/settings", {"settings": {"bad": "x" * (MAX_SETTINGS_BYTES + 1)}})
        self.assertEqual(status, 413)
        self.assertEqual(payload["code"], "settings_too_large")
        status, _, _, payload = self.request("PUT", "/api/st-compat/extensions/st-missing/settings", {"settings": {}})
        self.assertEqual(status, 404)
        self.assertEqual(payload["code"], "compat_not_found")

        # Runtime reports.
        status, _, _, payload = self.request("POST", f"/api/st-compat/extensions/{ID}/report", {"level": "error", "message": "boom"})
        self.assertEqual(status, 200, payload)
        self.assertEqual(payload["lastRun"]["level"], "error")
        self.assertEqual(payload["lastRun"]["message"], "boom")
        status, _, _, payload = self.request("POST", f"/api/st-compat/extensions/{ID}/report", {"level": "debug", "message": "x"})
        self.assertEqual(status, 400)
        self.assertEqual(payload["code"], "invalid_runtime_report")

        # Disable/enable gate asset serving.
        status, _, _, payload = self.request("POST", f"/api/st-compat/extensions/{ID}/disable", {})
        self.assertEqual(status, 200)
        self.assertFalse(payload["enabled"])
        status, _, _, payload = self.request("GET", f"/st-extensions/{ID}/index.js")
        self.assertEqual(status, 403)
        self.assertEqual(payload["code"], "compat_disabled")
        status, _, _, payload = self.request("GET", "/scripts/extensions/third-party/DemoRepo/dist/714.index.js")
        self.assertEqual(status, 403)
        self.assertEqual(payload["code"], "compat_disabled")
        status, _, _, payload = self.request("POST", f"/api/st-compat/extensions/{ID}/enable", {})
        self.assertEqual(status, 200)
        self.assertTrue(payload["enabled"])
        status, _, _, payload = self.request("GET", f"/st-extensions/{ID}/index.js")
        self.assertEqual(status, 200)
        status, _, raw, _ = self.request("GET", "/scripts/extensions/third-party/DemoRepo/dist/714.index.js")
        self.assertEqual(status, 200)
        self.assertEqual(raw, b"globalThis.__httpChunk = 714;\n")

        # A statically blocked package installs disabled and enable returns the full issues list.
        bad_archive = make_archive(repo="BlockedDemo", commit=COMMIT_B, manifest={"display_name": "Blocked Demo", "css": None}, files={"index.js": "import '../../../../utils.js';\nimport 'react';\n"})
        url_bad = self.client.publish("Owner", "BlockedDemo", bad_archive, commit=COMMIT_B)
        status, _, _, blocked = self.request("POST", "/api/st-compat/install-link", {"url": url_bad})
        self.assertEqual(status, 200, blocked)
        self.assertFalse(blocked["enabled"])
        self.assertEqual(blocked["compatibility"]["level"], "blocked")
        status, _, _, payload = self.request("POST", f"/api/st-compat/extensions/{blocked['id']}/enable", {})
        self.assertEqual(status, 409)
        self.assertEqual(payload["code"], "compat_blocked")
        self.assertEqual({item["code"] for item in payload["issues"]}, {"host-internal-import", "bare-module-import"})
        status, _, _, payload = self.request("GET", f"/st-extensions/{blocked['id']}/index.js")
        self.assertEqual(status, 403)

        # Unknown compatibility routes are JSON 404s while unrelated PUT remains unsupported.
        status, _, _, payload = self.request("GET", "/api/st-compat/unknown")
        self.assertEqual(status, 404)
        self.assertEqual(payload, {"error": "api not found"})
        status, _, _, payload = self.request("POST", "/api/st-compat/unknown", {})
        self.assertEqual(status, 404)
        status, _, _, payload = self.request("DELETE", "/api/st-compat/unknown")
        self.assertEqual(status, 404)
        status, _, _, payload = self.request("PUT", "/api/st-compat/unknown", {})
        self.assertEqual(status, 404)
        status, _, _, payload = self.request("PUT", "/api/settings", {})
        self.assertEqual(status, 404)

        # Uninstall removes both records; state reflects it.
        status, _, _, payload = self.request("DELETE", f"/api/st-compat/extensions/{blocked['id']}")
        self.assertEqual(status, 200, payload)
        self.assertEqual(payload, {"removed": True, "id": blocked["id"]})
        status, _, _, payload = self.request("DELETE", f"/api/st-compat/extensions/{ID}")
        self.assertEqual(status, 200)
        status, _, _, payload = self.request("DELETE", f"/api/st-compat/extensions/{ID}")
        self.assertEqual(status, 404)
        self.assertEqual(payload["code"], "compat_not_found")
        status, _, _, payload = self.request("GET", "/api/st-compat/extensions")
        self.assertEqual(payload["items"], [])
        status, _, _, payload = self.request("GET", f"/st-extensions/{ID}/index.js")
        self.assertEqual(status, 404)
        self.assertEqual(payload["code"], "compat_not_found")
        status, _, _, payload = self.request("GET", "/scripts/extensions/third-party/DemoRepo/dist/714.index.js")
        self.assertEqual(status, 404)
        self.assertEqual(payload["code"], "compat_asset_not_found")


if __name__ == "__main__":
    unittest.main()
