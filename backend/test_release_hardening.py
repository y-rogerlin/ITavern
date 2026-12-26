"""Regression tests for release-blocking backend hardening findings."""
from __future__ import annotations

import base64
import hashlib
import http.client
import io
import json
import secrets
import tempfile
import threading
import time
import unittest
from contextlib import closing, contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock
from urllib.parse import urlencode

import backend.main as backend_main
from backend.chat_media import ChatMediaManager
from backend.database.connection import connect, transaction
from backend.database.repo import Repo
from backend.services import model_runtime as mr
from server import auth as server_auth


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
                "method": self.command,
                "path": self.path,
                "headers": {k.lower(): v for k, v in self.headers.items()},
            })
            self.send_response(type(self).status_code)
            self.send_header("Location", type(self).target)
            self.send_header("Content-Length", "0")
            self.send_header("Connection", "close")
            self.end_headers()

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
                "method": self.command,
                "path": self.path,
                "headers": {k.lower(): v for k, v in self.headers.items()},
            })
            body = b'{"data":[],"choices":[]}'
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(body)

        do_GET = _trap
        do_POST = _trap

    return RedirectHandler, TrapHandler


class ModelRuntimeRedirectTests(unittest.TestCase):
    API_KEY = "sk-model-runtime-secret"
    CUSTOM_SECRET = "model-custom-header-secret"

    def _servers(self, first, trap):
        redirect_cls, trap_cls = _redirect_handlers(first, trap)
        return redirect_cls, trap_cls

    def test_get_models_redirect_is_rejected_before_credentials_or_custom_headers_leave(self):
        first, trap = [], []
        redirect_cls, trap_cls = self._servers(first, trap)
        with _http_server(trap_cls) as trap_server, _http_server(redirect_cls) as redirect_server:
            redirect_cls.target = f"http://127.0.0.1:{trap_server.server_port}/steal"
            for status in (301, 302, 303, 307, 308):
                with self.subTest(status=status):
                    first.clear(); trap.clear()
                    redirect_cls.status_code = status
                    resolved = {
                        "kind": "embedding", "baseUrl": f"http://127.0.0.1:{redirect_server.server_port}/v1",
                        "apiKey": self.API_KEY, "model": "mock-model", "timeout": 5, "proxy": "",
                        "extraHeaders": {"X-Custom-Secret": self.CUSTOM_SECRET},
                    }
                    result = mr.test_model_config(resolved)
                    self.assertFalse(result["ok"])
                    self.assertEqual(result["status"], status)
                    self.assertEqual(len(first), 1)
                    self.assertEqual(first[0]["method"], "GET")
                    self.assertEqual(first[0]["path"], "/v1/models")
                    self.assertEqual(first[0]["headers"].get("authorization"), "Bearer " + self.API_KEY)
                    self.assertEqual(first[0]["headers"].get("x-custom-secret"), self.CUSTOM_SECRET)
                    self.assertEqual(trap, [], "redirect target must never receive model credentials or custom headers")

    def test_post_generation_redirect_is_rejected_before_credentials_or_custom_headers_leave(self):
        first, trap = [], []
        redirect_cls, trap_cls = self._servers(first, trap)
        with _http_server(trap_cls) as trap_server, _http_server(redirect_cls) as redirect_server:
            redirect_cls.target = f"http://127.0.0.1:{trap_server.server_port}/steal"
            for status in (301, 302, 303, 307, 308):
                with self.subTest(status=status):
                    first.clear(); trap.clear()
                    redirect_cls.status_code = status
                    resolved = {
                        "kind": "image", "configId": "cfg-redirect", "baseUrl": f"http://127.0.0.1:{redirect_server.server_port}/v1",
                        "apiKey": self.API_KEY, "model": "mock-image", "timeout": 5, "proxy": "",
                        "params": mr.normalize_provider_defaults("image", {}), "extraParams": {},
                        "extraHeaders": {"X-Custom-Secret": self.CUSTOM_SECRET},
                    }
                    with self.assertRaises(mr.ModelRuntimeError) as caught:
                        mr.invoke_image(resolved, {"prompt": "audit redirect"})
                    self.assertEqual(caught.exception.status, status)
                    self.assertEqual(len(first), 1)
                    self.assertEqual(first[0]["method"], "POST")
                    self.assertEqual(first[0]["path"], "/v1/images/generations")
                    self.assertEqual(first[0]["headers"].get("authorization"), "Bearer " + self.API_KEY)
                    self.assertEqual(first[0]["headers"].get("x-custom-secret"), self.CUSTOM_SECRET)
                    self.assertEqual(trap, [], "redirect target must never receive image credentials, headers, or body")


class ChatMediaLeaseTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="itavern-release-media-", ignore_cleanup_errors=True)
        self.addCleanup(self.tmp.cleanup)
        self.repo = Repo(self.tmp.name); self.repo.init()
        self.repo.create_character({"id": "c", "name": "角色"})
        self.sid = self.repo.create_session({"charId": "c", "title": "会话"})["id"]
        provider = self.repo.create_provider({
            "name": "image", "kind": "image", "baseUrl": "http://127.0.0.1:9/v1",
            "apiKey": "sk-media-secret", "model": "mock-image", "timeout": 5,
        })
        preset = self.repo.create_preset({"name": "image-preset", "kind": "image", "params": {}, "prompts": []})
        self.config_id = self.repo.create_config({"name": "image-config", "modelId": provider["id"], "presetId": preset["id"]})["id"]

    def test_delayed_success_after_lease_expiry_commits_once_and_is_not_reclaimed(self):
        manager = ChatMediaManager(self.repo, start_worker=False, lease_seconds=0.2)
        job = manager.create_job({"sessionId": self.sid, "kind": "image", "prompt": "慢生图", "configId": self.config_id})
        output = b"\x89PNG\r\n\x1a\nslow-paid-result"

        def slow_success(*args, **kwargs):
            time.sleep(0.35)
            return {"ok": True, "images": [{"b64_json": base64.b64encode(output).decode("ascii"), "mime": "image/png"}]}

        with mock.patch("backend.chat_media.mr.invoke_model", side_effect=slow_success) as invoked:
            self.assertTrue(manager.process_next())
        self.assertEqual(invoked.call_count, 1)
        done = manager.get_job(job["id"])
        self.assertEqual((done["status"], done["attempts"], done["error"], done["hasOutput"]), ("ready", 1, "", True))
        self.assertEqual(manager.content(job["id"])["data"], output)
        self.assertIsNone(manager._claim(), "a committed result must not be reclaimed for another paid attempt")
        self.assertFalse(manager.process_next())

    def test_expired_token_is_still_rejected_after_a_real_reclaim(self):
        manager = ChatMediaManager(self.repo, start_worker=False, lease_seconds=30)
        job = manager.create_job({"sessionId": self.sid, "kind": "image", "prompt": "租约围栏", "configId": self.config_id})
        first = manager._claim(); token1 = first["lease_token"]
        with closing(connect(manager.db_path)) as conn:
            with transaction(conn):
                conn.execute("UPDATE chat_media_jobs SET lease_expires_at=0 WHERE id=?", (first["id"],))
        second = manager._claim()
        self.assertEqual(second["id"], first["id"])
        self.assertNotEqual(second["lease_token"], token1)
        self.assertEqual(second["attempts"], 2)
        self.assertFalse(manager._finish(first, token1, status="ready", output_data=b"stale", output_mime="image/png", output_filename="stale.png", completed_at="now", error=""))
        self.assertEqual(manager.get_job(job["id"])["status"], "generating")
        self.assertTrue(manager._finish(second, second["lease_token"], status="ready", output_data=b"winner", output_mime="image/png", output_filename="winner.png", completed_at="now", error=""))
        final = manager.get_job(job["id"])
        self.assertEqual((final["status"], final["attempts"], final["error"]), ("ready", 2, ""))
        self.assertEqual(manager.content(job["id"])["data"], b"winner")


class _Headers(dict):
    def get(self, key, default=None):
        for name, value in self.items():
            if name.lower() == key.lower():
                return value
        return default


class _AuthHandler:
    def __init__(self, body=b"", *, headers=None, path="/login", ip="198.51.100.7"):
        self.command = "POST"; self.path = path
        self.headers = _Headers({"Content-Length": str(len(body)), **(headers or {})})
        self.rfile = io.BytesIO(body); self.connection = None; self.client_address = (ip, 12345)
        self.status = None; self.obj = None; self.response_headers = []

    def _error_json(self, status, message, **extra):
        self.status = status; self.obj = {"error": message, **extra}

    def _json(self, status, obj, extra=None):
        self.status = status; self.obj = obj; self.response_headers = list((extra or {}).items())

    def send_response(self, status):
        self.status = status

    def send_header(self, name, value):
        self.response_headers.append((name, value))

    def end_headers(self):
        pass

    def _send(self, status, body, ctype="text/plain", extra=None):
        self.status = status
        self.raw = body
        self.response_headers = list((extra or {}).items())


def _auth_cfg(password="OldPass!234", iterations=1000):
    salt = bytes(range(32))
    return {
        "username": "admin", "salt": salt.hex(), "iterations": iterations,
        "password_hash": hashlib.pbkdf2_hmac("sha256", password.encode(), salt, iterations).hex(),
        "extra": "preserve-me",
    }


class _YieldAfterVerifyLock:
    """Let a rotation run after old code releases the lock following _verify."""

    def __init__(self, gate):
        self._real = threading.RLock()
        self._gate = gate
        self.login_thread = None
        self.verify_returned = threading.Event()
        self.rotation_done = threading.Event()
        self._yielded = False

    def __enter__(self):
        return self._real.__enter__()

    def __exit__(self, exc_type, exc, tb):
        should_yield = (threading.current_thread() is self.login_thread and self.verify_returned.is_set()
                        and not self._gate.sessions and not self._yielded)
        result = self._real.__exit__(exc_type, exc, tb)
        if should_yield:
            self._yielded = True
            self.rotation_done.wait(5)
        return result


class AuthHardeningTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="itavern-release-auth-")
        self.addCleanup(self.tmp.cleanup)
        self.auth_file = Path(self.tmp.name) / "auth.json"
        self.auth_file.write_text(json.dumps(_auth_cfg()), encoding="utf-8")
        self.gate = server_auth.AuthGate(enabled=True, auth_file=str(self.auth_file), login_page="unused")

    def login(self, headers=None, password="OldPass!234", gate=None, fields=None):
        gate = gate or self.gate
        body = urlencode({"username": "admin", "password": password, "next": "/chat", **(fields or {})}).encode("utf-8")
        handler = _AuthHandler(body, headers=headers)
        with mock.patch.object(gate, "_verify", return_value=True) as verify:
            gate.handle_login_post(handler)
        return handler, verify

    def test_cross_site_origin_and_fetch_metadata_are_rejected_before_verification(self):
        for headers in (
            {"Host": "tavern.example", "Origin": "https://evil.example"},
            {"Host": "tavern.example", "Origin": "null"},
            {"Host": "tavern.example", "Sec-Fetch-Site": "cross-site"},
            {"Host": "tavern.example", "Sec-Fetch-Site": "same-site", "Origin": "https://tavern.example"},
        ):
            with self.subTest(headers=headers):
                self.gate.sessions.clear()
                handler, verify = self.login(headers)
                self.assertEqual(handler.status, 403)
                verify.assert_not_called()
                self.assertEqual(self.gate.sessions, {})

    def test_host_independent_csrf_allows_any_rewritten_origin_only_with_cookie_bound_form_token(self):
        csrf = secrets.token_urlsafe(32)
        # Works for arbitrary browser-facing domains even when upstream NAT rewrites Host. No origin list exists.
        for origin in ("http://www.arbitrary.example:8000", "http://192.0.2.10:8000", "https://chat.other.test"):
            with self.subTest(origin=origin):
                self.gate.sessions.clear()
                headers = {"Host": "10.0.0.5:8000", "Origin": origin, "Sec-Fetch-Site": "same-site", "Cookie": f"lin_csrf={csrf}"}
                handler, verify = self.login(headers, fields={"csrf_token": csrf})
                verify.assert_called_once(); self.assertEqual(handler.status, 303); self.assertEqual(len(self.gate.sessions), 1)
        for headers, fields in (
            ({"Host": "10.0.0.5:8000", "Origin": "http://www.arbitrary.example:8000", "Sec-Fetch-Site": "same-site"}, {}),
            ({"Host": "10.0.0.5:8000", "Origin": "http://www.arbitrary.example:8000", "Sec-Fetch-Site": "same-site", "Cookie": f"lin_csrf={csrf}"}, {"csrf_token": secrets.token_urlsafe(32)}),
            ({"Host": "10.0.0.5:8000", "Origin": "http://evil.example:8000", "Sec-Fetch-Site": "same-site", "Cookie": f"lin_csrf={csrf}"}, {"csrf_token": "attacker-guessed-cookie-value-1234567890"}),
            ({"Host": "10.0.0.5:8000", "Origin": "null", "Sec-Fetch-Site": "cross-site", "Cookie": f"lin_csrf={csrf}"}, {"csrf_token": csrf}),
        ):
            self.gate.sessions.clear(); handler, verify = self.login(headers, fields=fields); verify.assert_not_called(); self.assertEqual(handler.status, 403)

    def test_api_write_accepts_csrf_pair_when_host_rewritten_and_rejects_before_auth_state(self):
        csrf = secrets.token_urlsafe(32)
        def probe(headers):
            h = _AuthHandler(headers={"Host": "10.0.0.5:8000", "Origin": "http://www.arbitrary.example:8000", "Sec-Fetch-Site": "same-site", **headers})
            h.command = "POST"
            return self.gate._same_origin(h)
        self.assertTrue(probe({"Cookie": f"lin_csrf={csrf}", "X-CSRF-Token": csrf}))
        self.assertFalse(probe({}))
        self.assertFalse(probe({"Cookie": f"lin_csrf={csrf}", "X-CSRF-Token": "wrong"}))
        self.assertFalse(probe({"Cookie": "lin_csrf=attacker-value-123456789012345678", "X-CSRF-Token": "attacker-value-123456789012345678", "Origin": "http://evil.example", "Sec-Fetch-Site": "cross-site"}))

    def test_real_login_form_renders_hidden_token_and_sets_readable_csrf_cookie(self):
        import re
        self.gate.login_page = str(Path(__file__).resolve().parents[1] / "deploy" / "login.html")
        h = _AuthHandler(headers={"Host": "10.0.0.5:8000"})
        h.command = "GET"; h.path = "/login"
        self.gate.handle_login_get(h)
        self.assertEqual(h.status, 200)
        cookie = next(v for k, v in h.response_headers if k.lower() == "set-cookie")
        self.assertIn("lin_csrf=", cookie); self.assertNotIn("HttpOnly", cookie); self.assertIn("SameSite=Lax", cookie)
        token = cookie.split(";", 1)[0].split("=", 1)[1]
        self.assertIn(f'name="csrf_token" value="{token}"', h.raw)
        self.assertNotIn("{{CSRF_TOKEN}}", h.raw)

    def test_same_origin_and_no_metadata_form_clients_still_log_in(self):
        for headers in (
            {"Host": "tavern.example:8765", "Origin": "http://tavern.example:8765"},
            {"Host": "tavern.example", "Origin": "https://tavern.example", "Sec-Fetch-Site": "same-origin"},
            {"Host": "tavern.example", "Sec-Fetch-Site": "same-origin"},
            {"Host": "tavern.example"},
        ):
            with self.subTest(headers=headers):
                self.gate.sessions.clear()
                handler, verify = self.login(headers)
                verify.assert_called_once()
                self.assertEqual(handler.status, 303)
                self.assertEqual(len(self.gate.sessions), 1)
                cookie = next(v for k, v in handler.response_headers if k.lower() == "set-cookie")
                self.assertTrue(cookie.startswith("lin_session="))
                self.assertIn("HttpOnly", cookie)

    def test_old_password_login_cannot_insert_a_session_after_rotation(self):
        real_verify = self.gate._verify
        yielding = _YieldAfterVerifyLock(self.gate)
        self.gate.lock = yielding
        verified_login = threading.Event()
        login_thread_ref = []

        def coordinated_verify(username, password):
            ok = real_verify(username, password)
            if threading.current_thread() is login_thread_ref[0]:
                yielding.verify_returned.set()
                verified_login.set()
            return ok

        self.gate._verify = coordinated_verify
        body = urlencode({"username": "admin", "password": "OldPass!234", "next": "/chat"}).encode("utf-8")
        login_handler = _AuthHandler(body, headers={"Host": "tavern.example", "Origin": "http://tavern.example"})
        login_thread = threading.Thread(target=lambda: self.gate.handle_login_post(login_handler), daemon=True)
        login_thread_ref.append(login_thread)
        login_thread.start()
        self.assertTrue(verified_login.wait(5), "login should reach post-verification state")

        change_handler = _AuthHandler(json.dumps({"currentPassword": "OldPass!234", "newPassword": "NewStrong!567"}).encode("utf-8"), path="/api/auth/change-password")

        def rotate():
            try:
                self.gate.handle_change_password(change_handler)
            finally:
                yielding.rotation_done.set()

        rotation_thread = threading.Thread(target=rotate, daemon=True)
        rotation_thread.start()
        login_thread.join(5); rotation_thread.join(5)
        self.assertFalse(login_thread.is_alive()); self.assertFalse(rotation_thread.is_alive())
        self.assertTrue(yielding.rotation_done.is_set())
        self.assertEqual(login_handler.status, 303)
        self.assertEqual(change_handler.status, 200)
        self.assertEqual(self.gate.sessions, {}, "an old-password login must not survive rotation")
        self.assertFalse(self.gate._verify("admin", "OldPass!234"))
        self.assertTrue(self.gate._verify("admin", "NewStrong!567"))


class PermissionsPolicyTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory(prefix="itavern-release-headers-", ignore_cleanup_errors=True)
        root = Path(cls.tmp.name)
        site = root / "site"; site.mkdir()
        (site / "index.html").write_text("<!doctype html><title>audit</title>", encoding="utf-8")
        cls.server = backend_main.create_server("127.0.0.1", 0, site_dir=str(site), data_dir=str(root / "data"), auth_enabled=False)
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True); cls.thread.start()
        cls.port = cls.server.server_port

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown(); cls.server.server_close(); cls.thread.join(timeout=5); cls.tmp.cleanup()

    def test_microphone_allowed_only_for_self_while_camera_and_geolocation_remain_denied(self):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        try:
            conn.request("GET", "/api/health")
            response = conn.getresponse(); response.read()
            policy = response.getheader("Permissions-Policy")
        finally:
            conn.close()
        self.assertEqual(response.status, 200)
        self.assertEqual(policy, "camera=(), microphone=(self), geolocation=()")


if __name__ == "__main__":
    unittest.main()
