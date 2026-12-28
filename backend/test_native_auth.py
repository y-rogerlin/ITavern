"""Tests for the opt-in native-client bootstrap auth.

Run: python -m unittest backend.test_native_auth -v

Uses only generated, throwaway tokens and real loopback HTTP servers with
temporary data directories. No real credentials are read or written.
"""
from __future__ import annotations

import base64
import contextlib
import http.client
import io
import json
import os
import pathlib
import secrets
import shutil
import tempfile
import threading
import time
import unittest
from email.message import Message
from http.server import ThreadingHTTPServer
from types import SimpleNamespace
from unittest import mock

from backend import main as backend_main
from backend import native_auth as native_auth_mode
from backend.test_backend import MockUpstreamHandler, parse_sse

ENV = native_auth_mode.ENV_NATIVE_TOKEN
HEADER = native_auth_mode.NATIVE_TOKEN_HEADER
NativeAuthError = native_auth_mode.NativeAuthError


def _hget(headers: dict, name: str) -> str:
    for key, value in headers.items():
        if key.lower() == name.lower():
            return value
    return ""


def _restore_env(name: str, value) -> None:
    if value is None:
        os.environ.pop(name, None)
    else:
        os.environ[name] = value


def _make_site(root: pathlib.Path) -> str:
    site = root / "site"
    (site / "assets").mkdir(parents=True)
    (site / "index.html").write_text("<!doctype html><title>ITavern Native Test Site</title>", encoding="utf-8")
    (site / "assets" / "app.js").write_text("console.log('native test');", encoding="utf-8")
    return str(site)


class NativeAuthUnitTests(unittest.TestCase):
    def setUp(self):
        self._saved_env = os.environ.get(ENV)
        os.environ.pop(ENV, None)
        native_auth_mode.deactivate()

    def tearDown(self):
        native_auth_mode.deactivate()
        _restore_env(ENV, self._saved_env)

    def test_generated_tokens_have_32_bytes_of_entropy_material(self):
        tokens = {native_auth_mode.generate_token() for _ in range(8)}
        self.assertEqual(len(tokens), 8)
        for token in tokens:
            self.assertIsInstance(token, str)
            self.assertEqual(len(token), 43)
            self.assertTrue(set(token) <= set("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"))
            raw = base64.urlsafe_b64decode(token + "=" * (-len(token) % 4))
            self.assertGreaterEqual(len(raw), 32)

    def test_accepts_urlsafe_and_hex_tokens_but_rejects_weak_or_malformed(self):
        for valid in (secrets.token_urlsafe(32), secrets.token_hex(32), "A" * 43):
            gate = native_auth_mode.NativeAuth(valid)
            self.assertTrue(gate.authorized({HEADER: valid}))
        raw = secrets.token_urlsafe(32)
        bad_tokens = ["", "short", "A" * 42, "A" * 42 + "=", "A" * 42 + "!", "A" * 42 + " ", "A" * 42 + "\n", "A" * 42 + "\t", "é" * 43, "A" * 42 + "é"]
        bad_tokens += [b"short", b"\xff" * 43, 123, object()]
        for bad in bad_tokens:
            with self.subTest(bad=type(bad).__name__):
                with self.assertRaises(NativeAuthError) as caught:
                    native_auth_mode.NativeAuth(bad)
                if isinstance(bad, str) and len(bad) >= 8:
                    self.assertNotIn(bad, str(caught.exception))
                    self.assertNotIn(bad[:42], str(caught.exception))
        with self.assertRaises(NativeAuthError):
            native_auth_mode.activate("too-short")
        self.assertIsNone(native_auth_mode.resolve())

    def test_authorized_requires_exactly_one_exact_header(self):
        token = native_auth_mode.generate_token()
        gate = native_auth_mode.NativeAuth(token)
        self.assertTrue(gate.authorized({HEADER: token}))
        self.assertTrue(gate.authorized({HEADER.lower(): token}))
        self.assertFalse(gate.authorized(None))
        self.assertFalse(gate.authorized({}))
        self.assertFalse(gate.authorized({"X-Wrong-Header": token}))
        self.assertFalse(gate.authorized({HEADER: token[:-1] + ("A" if token[-1] != "A" else "B")}))
        self.assertFalse(gate.authorized({HEADER: token + " "}))
        self.assertFalse(gate.authorized({HEADER: " " + token}))
        self.assertFalse(gate.authorized({HEADER: token.encode("ascii")}))
        self.assertFalse(gate.authorized({HEADER: "é" * 43}))
        # Duplicate headers must not let one of several values pass.
        single = Message()
        single[HEADER] = token
        self.assertTrue(gate.authorized(single))
        duplicate = Message()
        duplicate[HEADER] = token
        duplicate[HEADER] = token
        self.assertFalse(gate.authorized(duplicate))
        mixed = {HEADER: token, HEADER.lower(): token}
        self.assertFalse(gate.authorized(mixed))

    def test_in_process_activation_generates_and_rotates_the_gate(self):
        first = native_auth_mode.activate()
        first_gate = native_auth_mode.resolve()
        self.assertIsInstance(first_gate, native_auth_mode.NativeAuth)
        self.assertTrue(first_gate.authorized({HEADER: first}))
        second = native_auth_mode.activate()
        self.assertNotEqual(first, second)
        second_gate = native_auth_mode.resolve()
        self.assertTrue(second_gate.authorized({HEADER: second}))
        self.assertFalse(second_gate.authorized({HEADER: first}))
        # A server already launched keeps its snapshot; rotation applies to new launches.
        self.assertTrue(first_gate.authorized({HEADER: first}))
        explicit = native_auth_mode.generate_token()
        self.assertEqual(native_auth_mode.activate(explicit), explicit)
        self.assertTrue(native_auth_mode.resolve().authorized({HEADER: explicit}))
        native_auth_mode.deactivate()
        self.assertIsNone(native_auth_mode.resolve())

    def test_env_resolution_conflicts_redaction_and_bad_configuration(self):
        token = native_auth_mode.generate_token()
        os.environ[ENV] = token
        gate = native_auth_mode.resolve()
        self.assertIsInstance(gate, native_auth_mode.NativeAuth)
        self.assertTrue(gate.authorized({HEADER: token}))
        self.assertNotIn(token, repr(gate))
        self.assertNotIn(token, str(gate))
        self.assertIn("<redacted>", repr(gate))
        self.assertEqual(gate.redact("before " + token + " after"), "before [redacted] after")
        self.assertEqual(gate.redact("no secret here"), "no secret here")
        self.assertEqual(gate.__slots__, ("_token",))
        with self.assertRaises(AttributeError):
            gate.__dict__

        native_auth_mode.activate(token)
        with self.assertRaises(NativeAuthError) as caught:
            native_auth_mode.resolve()
        self.assertNotIn(token, str(caught.exception))
        native_auth_mode.deactivate()
        for bad in ("", "A" * 42, "A" * 42 + "=", "not a token"):
            with self.subTest(bad_length=len(bad)):
                os.environ[ENV] = bad
                with self.assertRaises(NativeAuthError) as caught:
                    native_auth_mode.resolve()
                if bad:
                    self.assertNotIn(bad, str(caught.exception))
        os.environ.pop(ENV, None)
        self.assertIsNone(native_auth_mode.resolve())

    def test_loopback_bind_host_allowlist_is_strict(self):
        for host in ("127.0.0.1", "::1"):
            self.assertTrue(native_auth_mode.is_loopback_bind_host(host), host)
        for host in ("0.0.0.0", "::", "localhost", "127.0.0.2", "192.168.1.10", "[::1]", "127.0.0.1 ", "", None, 123):
            self.assertFalse(native_auth_mode.is_loopback_bind_host(host), repr(host))


class NativeAuthHttpTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix="itavern-native-auth-test-")
        cls.data_dir = os.path.join(cls.tmp, "data")
        cls.site_dir = _make_site(pathlib.Path(cls.tmp))
        cls._saved_env = os.environ.get(ENV)
        cls._saved_auth_enabled = backend_main.AUTH.enabled
        native_auth_mode.deactivate()
        cls.token = native_auth_mode.generate_token()
        os.environ[ENV] = cls.token
        try:
            cls.server = backend_main.create_server("127.0.0.1", 0, site_dir=cls.site_dir, data_dir=cls.data_dir, auth_enabled=False)
        except Exception:
            native_auth_mode.deactivate()
            _restore_env(ENV, cls._saved_env)
            backend_main.AUTH.enabled = cls._saved_auth_enabled
            shutil.rmtree(cls.tmp, ignore_errors=True)
            raise
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        cls.port = cls.server.server_port

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join(timeout=5)
        native_auth_mode.deactivate()
        _restore_env(ENV, cls._saved_env)
        backend_main.AUTH.enabled = cls._saved_auth_enabled
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def setUp(self):
        native_auth_mode.deactivate()
        os.environ[ENV] = self.token
        backend_main.REPO.reset_all()

    def request(self, method: str, path: str, body=None, headers: dict | None = None):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=30)
        hdrs = dict(headers or {})
        send_body = body
        if body is not None and not isinstance(body, (bytes, bytearray)):
            send_body = json.dumps(body, ensure_ascii=False).encode("utf-8")
            hdrs.setdefault("Content-Type", "application/json")
        try:
            conn.request(method, path, body=send_body, headers=hdrs)
            resp = conn.getresponse()
            data = resp.read()
            return resp.status, dict(resp.getheaders()), data
        finally:
            conn.close()

    def json_request(self, method: str, path: str, body=None, headers: dict | None = None):
        status, hdrs, data = self.request(method, path, body, headers)
        obj = None
        if data:
            try:
                obj = json.loads(data.decode("utf-8"))
            except Exception:
                obj = None
        return status, obj

    def wrong_token(self) -> str:
        return self.token[:-1] + ("A" if self.token[-1] != "A" else "B")

    def test_missing_or_wrong_token_gets_401_json_for_reads_writes_and_streams(self):
        wrong = self.wrong_token()
        cookie = "lin_session=" + "A" * 43
        rejected_headers = [
            {},
            {HEADER: wrong},
            {HEADER: "A" * 43},
            {HEADER: ""},
            {HEADER: self.token + " "},
            {"Cookie": cookie},
            {"Cookie": cookie, "X-CSRF-Token": "A" * 43},
            {"Authorization": "Bearer " + self.token},
        ]
        targets = [
            ("GET", "/api/characters", None),
            ("GET", "/api/providers", None),
            ("GET", "/api/bootstrap", None),
            ("GET", "/api/settings", None),
            ("GET", "/api/export", None),
            ("POST", "/api/characters", {"name": "Must Not Exist"}),
            ("POST", "/api/settings", {"settings": {"msgSize": 9}}),
            ("PATCH", "/api/settings", {"settings": {"msgSize": 9}}),
            ("DELETE", "/api/characters/missing", None),
            ("POST", "/api/chat/completions", {"messages": [{"role": "user", "content": "hi"}]}),
            ("GET", "/api/stage/sessions/unknown/stream", None),
        ]
        for headers in rejected_headers:
            for method, path, body in targets:
                with self.subTest(method=method, path=path, headers=sorted(headers)):
                    status, out_headers, data = self.request(method, path, body, headers)
                    self.assertEqual(status, 401, data[:300])
                    self.assertIn("application/json", _hget(out_headers, "Content-Type"))
                    obj = json.loads(data.decode("utf-8"))
                    self.assertEqual(obj.get("code"), "native_auth_required")
                    self.assertIn("error", obj)
                    self.assertNotIn(self.token.encode("ascii"), data)
                    self.assertNotIn(wrong.encode("ascii"), data)
        # A token in the query string is never accepted as a substitute for the header.
        status, obj = self.json_request("GET", "/api/characters?token=" + self.token)
        self.assertEqual(status, 401)
        self.assertNotIn(self.token, json.dumps(obj))
        # None of the rejected writes changed state.
        status, obj = self.json_request("GET", "/api/characters", headers={HEADER: self.token})
        self.assertEqual(status, 200)
        self.assertEqual(obj["items"], [])
        status, obj = self.json_request("GET", "/api/settings", headers={HEADER: self.token})
        self.assertEqual(status, 200)
        self.assertEqual(obj["settings"]["msgSize"], 17)

    def test_valid_token_allows_reads_and_mutations_without_cookies_or_csrf(self):
        status, obj = self.json_request("GET", "/api/providers", headers={HEADER: self.token})
        self.assertEqual(status, 200, obj)
        self.assertEqual(obj["items"], [])
        cross_site = {HEADER: self.token, "Origin": "https://evil.example", "Sec-Fetch-Site": "cross-site"}
        status, created = self.json_request("POST", "/api/characters", {"name": "Native Only", "description": "created without browser auth"}, cross_site)
        self.assertEqual(status, 200, created)
        cid = created["id"]
        # Header names are case-insensitive; no cookie jar or CSRF pair is involved.
        status, patched = self.json_request("PATCH", "/api/characters/" + cid, {"name": "Native Updated"}, {HEADER.lower(): self.token, "Origin": "https://evil.example", "Sec-Fetch-Site": "cross-site"})
        self.assertEqual(status, 200, patched)
        self.assertEqual(patched["name"], "Native Updated")
        status, settings = self.json_request("PATCH", "/api/settings", {"settings": {"msgSize": 23}}, cross_site)
        self.assertEqual(status, 200, settings)
        self.assertEqual(settings["settings"]["msgSize"], 23)
        status, listing = self.json_request("GET", "/api/characters", headers={HEADER: self.token})
        self.assertEqual(status, 200)
        self.assertEqual([item["id"] for item in listing["items"]], [cid])
        status, again = self.json_request("GET", "/api/settings", headers={HEADER: self.token})
        self.assertEqual(status, 200)
        self.assertEqual(again["settings"]["msgSize"], 23)
        status, removed = self.json_request("DELETE", "/api/characters/" + cid, headers={HEADER: self.token})
        self.assertEqual(status, 200)
        self.assertTrue(removed["removed"])

    def test_browser_session_cookie_does_not_replace_native_token_when_auth_enabled(self):
        saved_enabled = backend_main.AUTH.enabled
        session = native_auth_mode.generate_token()
        backend_main.AUTH.enabled = True
        backend_main.AUTH.sessions[session] = time.time() + 3600
        try:
            cookie = "lin_session=" + session
            fake_handler = SimpleNamespace(headers={"Cookie": cookie})
            self.assertTrue(backend_main.AUTH.is_authenticated(fake_handler))
            # A real, unexpired browser session is not enough on its own in native mode.
            status, obj = self.json_request("GET", "/api/providers", headers={"Cookie": cookie})
            self.assertEqual(status, 401, obj)
            status, obj = self.json_request("GET", "/api/providers", headers={"Cookie": cookie, "Sec-Fetch-Site": "cross-site"})
            self.assertEqual(status, 401, obj)
            # The native token works even with browser auth enabled and no CSRF/cookie pair.
            status, providers = self.json_request("GET", "/api/providers", headers={HEADER: self.token, "Cookie": cookie, "Origin": "https://evil.example", "Sec-Fetch-Site": "cross-site"})
            self.assertEqual(status, 200, providers)
            self.assertEqual(providers["items"], [])
            status, created = self.json_request("POST", "/api/characters", {"name": "With Browser Auth Enabled"}, {HEADER: self.token, "Origin": "https://evil.example", "Sec-Fetch-Site": "cross-site"})
            self.assertEqual(status, 200, created)
        finally:
            backend_main.AUTH.sessions.pop(session, None)
            backend_main.AUTH.enabled = saved_enabled

    def test_health_stays_public_liveness_but_details_need_token(self):
        for headers in ({}, {HEADER: self.wrong_token()}):
            status, obj = self.json_request("GET", "/api/health", headers=headers)
            self.assertEqual(status, 200, obj)
            self.assertTrue(obj["ok"])
            self.assertEqual(obj["app"], "itavern")
            self.assertEqual(obj["auth"], "required")
            self.assertNotIn("storage", obj)
            self.assertNotIn("db", obj)
            self.assertNotIn("architecture", obj)
        status, obj = self.json_request("GET", "/api/health", headers={HEADER: self.token})
        self.assertEqual(status, 200)
        self.assertTrue(obj["ok"])
        self.assertIn("storage", obj)
        self.assertIn("db", obj)
        self.assertEqual(obj["architecture"], "normalized")
        status, hdrs, data = self.request("HEAD", "/api/health")
        self.assertEqual(status, 200)
        self.assertEqual(data, b"")
        self.assertTrue(int(_hget(hdrs, "Content-Length")) > 0)

    def test_native_mode_is_api_only_and_never_serves_browser_surfaces(self):
        browser_paths = ("/", "/index.html", "/assets/app.js", "/login", "/logout", "/plugin-assets/anything", "/st-extensions/anything", "/missing-file.js")
        for path in browser_paths:
            with self.subTest(path=path, token=False):
                status, hdrs, data = self.request("GET", path)
                self.assertEqual(status, 401, data[:200])
                self.assertIn("application/json", _hget(hdrs, "Content-Type"))
                self.assertEqual(_hget(hdrs, "Set-Cookie"), "")
                self.assertNotIn(b"ITavern Native Test Site", data)
                self.assertNotIn(b"console.log('native test')", data)
            with self.subTest(path=path, token=True):
                status, hdrs, data = self.request("GET", path, headers={HEADER: self.token})
                self.assertEqual(status, 404, data[:200])
                self.assertNotIn(b"ITavern Native Test Site", data)
                self.assertNotIn(b"console.log('native test')", data)
                self.assertEqual(_hget(hdrs, "Set-Cookie"), "")
        form = b"username=admin&password=not-a-real-password&next=/"
        for headers, expected in (({}, 401), ({"Content-Type": "application/x-www-form-urlencoded"}, 401), ({HEADER: self.token, "Content-Type": "application/x-www-form-urlencoded"}, 404)):
            status, hdrs, data = self.request("POST", "/login", form, headers)
            self.assertEqual(status, expected, data[:200])
            self.assertEqual(_hget(hdrs, "Set-Cookie"), "")
        status, hdrs, data = self.request("POST", "/logout", headers={HEADER: self.token})
        self.assertEqual(status, 404)
        self.assertEqual(_hget(hdrs, "Set-Cookie"), "")

    def test_sse_chat_completions_requires_and_accepts_the_native_token(self):
        MockUpstreamHandler.mode = "stream"
        MockUpstreamHandler.requests.clear()
        upstream = ThreadingHTTPServer(("127.0.0.1", 0), MockUpstreamHandler)
        upstream.daemon_threads = True
        upstream_thread = threading.Thread(target=upstream.serve_forever, daemon=True)
        upstream_thread.start()
        try:
            payload = {
                "connection": {"baseUrl": f"http://127.0.0.1:{upstream.server_port}/v1", "apiKey": "sk-local-test", "model": "mock-model", "timeout": 20, "proxy": ""},
                "params": {"stream": True, "max_tokens": 32},
                "messages": [{"role": "user", "content": "Hello from native"}],
            }
            for headers in ({}, {HEADER: self.wrong_token()}):
                status, hdrs, data = self.request("POST", "/api/chat/completions", payload, headers)
                self.assertEqual(status, 401, data[:200])
                self.assertIn("application/json", _hget(hdrs, "Content-Type"))
            self.assertEqual(MockUpstreamHandler.requests, [])
            status, hdrs, data = self.request("POST", "/api/chat/completions", payload, {HEADER: self.token, "Origin": "https://evil.example", "Sec-Fetch-Site": "cross-site"})
            self.assertEqual(status, 200, data[:400])
            self.assertIn("text/event-stream", _hget(hdrs, "Content-Type"))
            events = parse_sse(data)
            self.assertEqual("".join(ev.get("delta", "") for ev in events if "delta" in ev), "你好，来自测试上游。")
            self.assertTrue(events[-1].get("done"))
            self.assertFalse(any("error" in ev for ev in events))
            self.assertEqual(len(MockUpstreamHandler.requests), 1)
            self.assertNotIn(self.token.encode("ascii"), data)
        finally:
            upstream.shutdown()
            upstream.server_close()
            upstream_thread.join(timeout=5)

    def test_non_loopback_hosts_are_refused_before_any_socket(self):
        refused_data_dir = os.path.join(self.tmp, "must-not-be-created")
        for host in ("0.0.0.0", "::", "192.0.2.10", "localhost", "127.0.0.2", ""):
            with self.subTest(host=host):
                with mock.patch.object(backend_main, "PluginHTTPServer") as v4, mock.patch.object(backend_main, "PluginHTTPServerV6") as v6:
                    with self.assertRaises(NativeAuthError) as caught:
                        backend_main.create_server(host, 0, data_dir=refused_data_dir, auth_enabled=False)
                    v4.assert_not_called()
                    v6.assert_not_called()
                    self.assertNotIn(self.token, str(caught.exception))
        self.assertFalse(os.path.exists(refused_data_dir))

    def test_weak_env_token_refuses_startup_without_echo_or_bind(self):
        saved = os.environ[ENV]
        try:
            for bad in ("too-short", "", "A" * 42, "A" * 42 + "="):
                os.environ[ENV] = bad
                with self.subTest(length=len(bad)):
                    with mock.patch.object(backend_main, "PluginHTTPServer") as v4, mock.patch.object(backend_main, "PluginHTTPServerV6") as v6:
                        with self.assertRaises(NativeAuthError) as caught:
                            backend_main.create_server("127.0.0.1", 0, data_dir=os.path.join(self.tmp, "never"), auth_enabled=False)
                        v4.assert_not_called()
                        v6.assert_not_called()
                        if bad:
                            self.assertNotIn(bad, str(caught.exception))
        finally:
            os.environ[ENV] = saved

    def test_env_token_is_not_in_logs_responses_or_repr(self):
        out, err = io.StringIO(), io.StringIO()
        bodies = []
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            for headers in ({}, {HEADER: self.wrong_token()}, {HEADER: self.token}):
                status, hdrs, data = self.request("GET", "/api/providers", headers=headers)
                bodies.append(data)
                self.assertIn(status, (200, 401))
            status, hdrs, data = self.request("POST", "/api/characters", {"name": "Log Probe"}, {HEADER: self.token})
            self.assertEqual(status, 200, data[:200])
            bodies.append(data)
            status, hdrs, data = self.request("GET", "/", headers={HEADER: self.token})
            self.assertEqual(status, 404)
            bodies.append(data)
            # Even a misdirected token in a query string is never accepted or written to the access log.
            status, hdrs, data = self.request("GET", "/api/providers?token=" + self.token)
            self.assertEqual(status, 401)
            bodies.append(data)
        logs = out.getvalue() + err.getvalue()
        self.assertIn("[itavern]", logs)  # request log lines were actually captured
        self.assertNotIn(self.token, logs)
        self.assertIn("[redacted]", logs)
        for data in bodies:
            self.assertNotIn(self.token.encode("ascii"), data)
        gate = self.server.native_auth
        self.assertNotIn(self.token, repr(gate))
        self.assertNotIn(self.token, str(gate))
        self.assertIn("<redacted>", repr(gate))


class InProcessNativeAuthHttpTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix="itavern-native-inproc-test-")
        cls._saved_env = os.environ.get(ENV)
        cls._saved_auth_enabled = backend_main.AUTH.enabled
        os.environ.pop(ENV, None)
        cls.token = native_auth_mode.activate()
        try:
            cls.server = backend_main.create_server("127.0.0.1", 0, data_dir=os.path.join(cls.tmp, "data"), auth_enabled=False)
        except Exception:
            native_auth_mode.deactivate()
            _restore_env(ENV, cls._saved_env)
            backend_main.AUTH.enabled = cls._saved_auth_enabled
            shutil.rmtree(cls.tmp, ignore_errors=True)
            raise
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        cls.port = cls.server.server_port

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join(timeout=5)
        native_auth_mode.deactivate()
        _restore_env(ENV, cls._saved_env)
        backend_main.AUTH.enabled = cls._saved_auth_enabled
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def request(self, method: str, path: str, body=None, headers: dict | None = None):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=30)
        hdrs = dict(headers or {})
        send_body = body
        if body is not None and not isinstance(body, (bytes, bytearray)):
            send_body = json.dumps(body, ensure_ascii=False).encode("utf-8")
            hdrs.setdefault("Content-Type", "application/json")
        try:
            conn.request(method, path, body=send_body, headers=hdrs)
            resp = conn.getresponse()
            return resp.status, dict(resp.getheaders()), resp.read()
        finally:
            conn.close()

    def test_in_process_activated_token_authorizes_real_requests(self):
        self.assertIs(self.server.native_auth, native_auth_mode.resolve())
        self.assertIsInstance(self.server.native_auth, native_auth_mode.NativeAuth)
        self.assertNotIn(self.token, repr(self.server.native_auth))
        status, hdrs, data = self.request("GET", "/api/providers")
        self.assertEqual(status, 401)
        self.assertIn("application/json", _hget(hdrs, "Content-Type"))
        status, hdrs, data = self.request("GET", "/api/providers", headers={HEADER: self.token})
        self.assertEqual(status, 200, data[:200])
        self.assertEqual(json.loads(data.decode("utf-8"))["items"], [])
        status, hdrs, data = self.request("POST", "/api/characters", {"name": "Chaquopy Style"}, {HEADER: self.token, "Origin": "https://evil.example", "Sec-Fetch-Site": "cross-site"})
        self.assertEqual(status, 200, data[:300])
        self.assertEqual(json.loads(data.decode("utf-8"))["name"], "Chaquopy Style")


if __name__ == "__main__":
    unittest.main()
