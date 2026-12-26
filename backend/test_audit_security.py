"""Regression tests for confirmed security audit findings.

Run: python -m unittest backend.test_audit_security -v
All servers, archives, and databases are local, temporary, or in-memory.
"""
from __future__ import annotations

import asyncio
import io
import os
import ssl
import tempfile
import threading
import time
import unittest
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock

import plugins.stage.tests  # noqa: F401  (registers plugins/stage/backend on backend.__path__)
from backend.st_compat import STCompatManager
from backend.stage.gateway import ModelGateway, StageModelError
from backend.test_st_compat import COMMIT_A, COMMIT_B, FakeArchiveClient, ID, URL, make_archive
from server import auth as server_auth
from server import upstream

COMMIT_C = "c" * 40


@contextmanager
def _http_server(handler_cls):
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler_cls)
    server.daemon_threads = True
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield server
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def _redirect_handlers(first_requests, trap_requests):
    class RedirectHandler(BaseHTTPRequestHandler):
        status_code = 302
        target = ""

        def log_message(self, fmt, *args):
            pass

        def _redirect(self):
            length = int(self.headers.get("Content-Length") or 0)
            if length:
                self.rfile.read(length)
            first_requests.append({
                "method": self.command, "path": self.path,
                "headers": {k.lower(): v for k, v in self.headers.items()},
            })
            body = b"redirecting"
            self.send_response(type(self).status_code)
            self.send_header("Location", type(self).target)
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Connection", "close")
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(body)

        do_GET = _redirect
        do_POST = _redirect

    class TrapHandler(BaseHTTPRequestHandler):
        def log_message(self, fmt, *args):
            pass

        def _trap(self):
            length = int(self.headers.get("Content-Length") or 0)
            if length:
                self.rfile.read(length)
            trap_requests.append({
                "method": self.command, "path": self.path,
                "headers": {k.lower(): v for k, v in self.headers.items()},
            })
            body = b'{"choices":[{"message":{"role":"assistant","content":"leaked"}}],"data":[{"id":"leaked"}]}'
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(body)

        do_GET = _trap
        do_POST = _trap

    return RedirectHandler, TrapHandler


class RedirectRegressionTests(unittest.TestCase):
    CORE_HEADERS = {
        "Authorization": "Bearer sk-core-redirect-secret",
        "X-Custom-Secret": "core-custom-redirect-secret",
        "Accept": "application/json",
    }

    def test_core_upstream_rejects_every_3xx_without_a_second_hop(self):
        first_requests, trap_requests = [], []
        redirect_cls, trap_cls = _redirect_handlers(first_requests, trap_requests)
        with _http_server(trap_cls) as trap, _http_server(redirect_cls) as first:
            redirect_cls.target = f"http://127.0.0.1:{trap.server_port}/steal"
            for status in (301, 302, 303, 307, 308):
                redirect_cls.status_code = status
                with self.subTest(status=status):
                    with self.assertRaises(upstream.UpstreamError) as caught:
                        upstream._request(f"http://127.0.0.1:{first.server_port}/v1/models", self.CORE_HEADERS, timeout=5, proxy="")
                    self.assertEqual(caught.exception.status, status)
                    self.assertIn("重定向", caught.exception.message)
                    self.assertIn("跟随", caught.exception.message)
            self.assertEqual(len(first_requests), 5)
            self.assertEqual(trap_requests, [])
            for request in first_requests:
                self.assertEqual(request["headers"].get("authorization"), "Bearer sk-core-redirect-secret")
                self.assertEqual(request["headers"].get("x-custom-secret"), "core-custom-redirect-secret")

    def test_stage_gateway_rejects_3xx_before_json_or_stream_handling(self):
        first_requests, trap_requests = [], []
        redirect_cls, trap_cls = _redirect_handlers(first_requests, trap_requests)
        messages = [{"role": "user", "content": "hello"}]
        with _http_server(trap_cls) as trap, _http_server(redirect_cls) as first:
            redirect_cls.target = f"http://127.0.0.1:{trap.server_port}/steal"
            route = {
                "baseUrl": f"http://127.0.0.1:{first.server_port}/v1", "apiKey": "sk-stage-redirect-secret",
                "model": "mock-model", "proxy": "", "timeout": 5, "params": {}, "extraParams": {},
                "extraHeaders": {"X-Custom-Secret": "stage-custom-redirect-secret"},
            }
            gateway = ModelGateway(repo=None)
            for status in (302, 307):
                redirect_cls.status_code = status
                for stream in (False, True):
                    with self.subTest(status=status, stream=stream):
                        before = len(first_requests)
                        with self.assertRaises(StageModelError) as caught:
                            asyncio.run(gateway.chat(route, messages, stream=stream))
                        self.assertEqual(caught.exception.status, status)
                        self.assertIn("重定向", caught.exception.message)
                        self.assertIn("跟随", caught.exception.message)
                        self.assertEqual(len(first_requests), before + 1)
            self.assertEqual(trap_requests, [])
            self.assertEqual(len(first_requests), 4)
            for request in first_requests:
                self.assertEqual(request["path"], "/v1/chat/completions")
                self.assertEqual(request["headers"].get("authorization"), "Bearer sk-stage-redirect-secret")
                self.assertEqual(request["headers"].get("x-custom-secret"), "stage-custom-redirect-secret")


class _Headers:
    def __init__(self, values=None):
        self._values = {str(k).lower(): str(v) for k, v in (values or {}).items()}

    def get(self, key, default=None):
        return self._values.get(str(key).lower(), default)


class _StubHandler:
    def __init__(self, command="GET", path="/", headers=None, body=b"", connection=None):
        self.command = command
        self.path = path
        self.headers = _Headers(headers)
        self.rfile = io.BytesIO(body)
        self.connection = connection
        self.client_address = ("127.0.0.1", 12345)
        self.status = None
        self.response_headers = []
        self.json_error = None
        self.body = None

    def send_response(self, status):
        self.status = status

    def send_header(self, name, value):
        self.response_headers.append((name, value))

    def end_headers(self):
        pass

    def _error_json(self, status, message, **extra):
        self.status = status
        self.json_error = (message, extra)

    def _send(self, status, body, ctype="text/plain; charset=utf-8", extra=None):
        self.status = status
        self.body = body
        self.response_headers = list((extra or {}).items())


def _response_header(handler, name):
    for key, value in handler.response_headers:
        if key.lower() == name.lower():
            return value
    return None


class HostGuardRegressionTests(unittest.TestCase):
    def setUp(self):
        self.gate = server_auth.AuthGate(enabled=False, auth_file="unused", login_page="unused")

    def test_auth_disabled_rejects_non_loopback_host_for_get_and_static_requests(self):
        for host in (
            "evil.example", "evil.example:8765", "localhost.evil.example", "127.0.0.1.evil.example",
            "128.0.0.1", "10.0.0.1", "[::2]", "::1", "localhost:bad", "localhost:99999",
            "127.0.0.1:80:90", "localhost@evil.example", "evil.example#localhost", "localhost\\evil",
            "[::1", "[127.0.0.1]", "", "local\x00host",
        ):
            for is_api, path in ((True, "/api/bootstrap"), (False, "/index.html")):
                with self.subTest(host=host, path=path):
                    handler = _StubHandler("GET", path, {"Host": host, "Origin": f"http://{host}"})
                    self.assertFalse(self.gate.guard(handler, is_api=is_api))
                    self.assertEqual(handler.status, 403)

    def test_auth_disabled_accepts_loopback_hosts_with_optional_ports(self):
        for host in (
            "localhost", "LOCALHOST:8765", "127.0.0.1", "127.0.0.1:54321",
            "127.23.45.67:80", "[::1]", "[::1]:8765", "[0:0:0:0:0:0:0:1]:8765",
        ):
            with self.subTest(host=host):
                handler = _StubHandler("GET", "/api/bootstrap", {"Host": host})
                self.assertTrue(self.gate.guard(handler, is_api=True))
                self.assertIsNone(handler.status)

    def test_auth_enabled_keeps_public_host_behavior(self):
        gate = server_auth.AuthGate(enabled=True, auth_file="unused", login_page="unused")
        token = "valid-session-token"
        gate.sessions[token] = time.time() + 60
        authed = _StubHandler("GET", "/api/bootstrap", {"Host": "tavern.example.com", "Cookie": f"lin_session={token}"})
        self.assertTrue(gate.guard(authed, is_api=True))
        self.assertIsNone(authed.status)
        anonymous = _StubHandler("GET", "/api/bootstrap", {"Host": "tavern.example.com"})
        self.assertFalse(gate.guard(anonymous, is_api=True))
        self.assertEqual(anonymous.status, 401)


class SafeNextRegressionTests(unittest.TestCase):
    def test_allows_normal_same_site_paths_queries_and_percent_encoding(self):
        for raw in (
            "/", "/chat", "/chat?x=1", "/chat/room?tab=history&x=1", "/search?q=a%20b",
            "/chat/%E4%B8%AD%E6%96%87", "/chat?next=https%3A%2F%2Fexample.com",
        ):
            with self.subTest(raw=raw):
                self.assertEqual(server_auth._safe_next(raw), raw)

    def test_rejects_offsite_controls_backslashes_and_encoded_variants(self):
        for raw in (
            None, "", "https://evil.example", "//evil.example", "///evil.example",
            "/\\evil.example", "\\\\evil.example", "/chat\\evil", "\\evil.example",
            "/\t/evil.example", "/chat\t", "/\r\n/evil", "/\x00evil", "/\x1fevil", "/\x7fevil", " /chat",
            "/%09/evil.example", "/%0d%0aevil", "/%7fevil", "/%00evil",
            "/%5cevil.example", "/%5Cevil.example", "/%2f%2fevil.example", "/%2Fevil.example",
            "/%252F%252Fevil.example", "/%255cevil.example", "/%2509evil.example",
        ):
            with self.subTest(raw=raw):
                self.assertEqual(server_auth._safe_next(raw), "/")


class LoginCookieRegressionTests(unittest.TestCase):
    def _login(self, connection, headers=None, env=None):
        gate = server_auth.AuthGate(enabled=True, auth_file="unused", login_page="unused")
        body = b"username=user&password=pass&next=%2Fchat%3Fx%3D1"
        request_headers = {
            "Host": "127.0.0.1:8765", "Content-Length": str(len(body)),
            "Content-Type": "application/x-www-form-urlencoded",
        }
        request_headers.update(headers or {})
        handler = _StubHandler("POST", "/login", request_headers, body, connection=connection)
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("LIN_TAVERN_SECURE_COOKIE", None)
            if env is not None:
                os.environ["LIN_TAVERN_SECURE_COOKIE"] = env
            with mock.patch.object(gate, "_verify", return_value=True):
                gate.handle_login_post(handler)
        return handler

    def test_native_tls_connection_always_marks_cookie_secure(self):
        for env in (None, "0", "1"):
            with self.subTest(env=env):
                handler = self._login(ssl.SSLSocket.__new__(ssl.SSLSocket), env=env)
                self.assertEqual(handler.status, 303)
                cookie = _response_header(handler, "Set-Cookie")
                self.assertTrue(cookie and cookie.startswith("lin_session="))
                self.assertIn("; Secure", cookie)
                self.assertEqual(_response_header(handler, "Location"), "/chat?x=1")

    def test_plain_connection_keeps_env_and_forwarded_proto_controls(self):
        plain = self._login(object())
        self.assertNotIn("; Secure", _response_header(plain, "Set-Cookie"))
        forwarded = self._login(object(), headers={"X-Forwarded-Proto": "https"}, env="0")
        self.assertIn("; Secure", _response_header(forwarded, "Set-Cookie"))
        forced = self._login(object(), headers={"X-Forwarded-Proto": "http"}, env="1")
        self.assertIn("; Secure", _response_header(forced, "Set-Cookie"))


class STCompatReinstallRegressionTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="itavern-audit-st-")
        self.addCleanup(self.tmp.cleanup)
        self.data = Path(self.tmp.name) / "data"
        self.client = FakeArchiveClient()
        self.manager = STCompatManager(self.data, client=self.client)

    def _publish(self, commit, version):
        archive = make_archive(
            commit=commit, manifest={"version": version, "display_name": "Audit Extension", "css": None},
            files={"index.js": f"export const version = {version!r};\n"},
        )
        self.client.publish("Owner", "DemoRepo", archive, commit=commit)

    def test_reinstall_preserves_disabled_state_and_settings(self):
        self._publish(COMMIT_A, "1.0.0")
        first = self.manager.install_github(URL)
        self.assertEqual(first["id"], ID)
        self.assertTrue(first["enabled"])
        self.manager.save_settings(ID, {"keep": "me"})
        self.assertFalse(self.manager.disable(ID)["enabled"])

        self._publish(COMMIT_B, "2.0.0")
        reinstall = self.manager.install_github(URL)
        self.assertEqual(reinstall["version"], "2.0.0")
        self.assertEqual(reinstall["source"]["commit"], COMMIT_B)
        self.assertEqual(reinstall["compatibility"]["level"], "ready")
        self.assertFalse(reinstall["enabled"])
        self.assertEqual(self.manager.get_settings(ID)["settings"], {"keep": "me"})

        reloaded = STCompatManager(self.data, client=self.client)
        item = next(item for item in reloaded.state()["items"] if item["id"] == ID)
        self.assertEqual(item["version"], "2.0.0")
        self.assertFalse(item["enabled"])
        self.assertEqual(reloaded.get_settings(ID)["settings"], {"keep": "me"})

    def test_enabled_install_stays_enabled_after_compatible_update(self):
        self._publish(COMMIT_A, "1.0.0")
        first = self.manager.install_github(URL)
        self.assertTrue(first["enabled"])
        self.manager.save_settings(ID, {"keep": "me"})
        self.assertTrue(self.manager.enable(ID)["enabled"])

        self._publish(COMMIT_B, "2.0.0")
        updated = self.manager.install_github(URL)
        self.assertEqual(updated["version"], "2.0.0")
        self.assertEqual(updated["source"]["commit"], COMMIT_B)
        self.assertTrue(updated["enabled"])
        self.assertEqual(self.manager.get_settings(ID)["settings"], {"keep": "me"})

        self._publish(COMMIT_C, "3.0.0")
        updated_again = self.manager.install_github(URL)
        self.assertEqual(updated_again["version"], "3.0.0")
        self.assertTrue(updated_again["enabled"])


class CsrfBoundaryRegressionTests(unittest.TestCase):
    """Layered origin policy for cookie-authenticated state changes (no synchronizer-token protocol)."""

    def post(self, headers):
        return _StubHandler("POST", "/api/configs", {"Host": "tavern.example:8000", **headers})

    def test_cross_site_fetch_metadata_is_rejected_even_without_origin(self):
        for site in ("cross-site", "same-site", "Cross-Site"):
            with self.subTest(site=site):
                self.assertFalse(server_auth.AuthGate._same_origin(self.post({"Sec-Fetch-Site": site})))

    def test_mismatched_or_null_origin_is_rejected(self):
        for origin in ("https://evil.example", "null", "http://tavern.example:9999", "file://"):
            with self.subTest(origin=origin):
                self.assertFalse(server_auth.AuthGate._same_origin(self.post({"Origin": origin})))

    def test_matching_origin_or_same_origin_fetch_is_allowed(self):
        for headers in ({"Origin": "http://tavern.example:8000"}, {"Sec-Fetch-Site": "same-origin"}, {}):
            with self.subTest(headers=headers):
                self.assertTrue(server_auth.AuthGate._same_origin(self.post(headers)))

    def test_safe_methods_are_not_state_change_gate_but_still_require_auth_at_guard(self):
        handler = _StubHandler("GET", "/api/configs", {"Host": "tavern.example:8000", "Sec-Fetch-Site": "cross-site"})
        self.assertTrue(server_auth.AuthGate._same_origin(handler))
        gate = server_auth.AuthGate(enabled=True, auth_file="unused", login_page="unused")
        self.assertFalse(gate.guard(handler, is_api=True))
        self.assertEqual(handler.status, 401)


if __name__ == "__main__":
    unittest.main(verbosity=2)
