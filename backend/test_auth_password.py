"""Password change lifecycle: verify current, reject weak input, atomic hash update, revoke all sessions."""
from __future__ import annotations
import hashlib
import io
import json
import os
import pathlib
import tempfile
import unittest
from unittest import mock
from server import auth as server_auth


class _Headers(dict):
    def get(self, key, default=None):
        for k, v in self.items():
            if k.lower() == key.lower():
                return v
        return default


class _Handler:
    def __init__(self, body=b"", ip="198.51.100.7", headers=None):
        self.command = "POST"
        self.path = "/api/auth/change-password"
        self.headers = _Headers({"Content-Length": str(len(body)), **(headers or {})})
        self.rfile = io.BytesIO(body)
        self.connection = None
        self.client_address = (ip, 12345)
        self.status = None
        self.obj = None
        self.response_headers = []

    def _json(self, status, obj, extra=None):
        self.status = status
        self.obj = obj
        self.response_headers = list((extra or {}).items())


def _cfg(password="OldPass!234", iterations=1000):
    salt = bytes(range(32))
    return {"username": "admin", "salt": salt.hex(), "iterations": iterations, "password_hash": hashlib.pbkdf2_hmac("sha256", password.encode(), salt, iterations).hex(), "extra": "preserve-me"}


class PasswordChangeTests(unittest.TestCase):
    def setUp(self):
        self.td = tempfile.TemporaryDirectory()
        self.path = pathlib.Path(self.td.name) / "auth.json"
        self.path.write_text(json.dumps(_cfg()), encoding="utf-8")
        self.gate = server_auth.AuthGate(enabled=True, auth_file=str(self.path), login_page="unused")
        self.gate.sessions["current-token"] = 9e12
        self.gate.sessions["other-token"] = 9e12

    def tearDown(self):
        self.td.cleanup()

    def post(self, current="OldPass!234", new="NewStrong!567", **extra):
        payload = {"currentPassword": current, "newPassword": new, **extra}
        handler = _Handler(json.dumps(payload).encode())
        self.gate.handle_change_password(handler)
        return handler

    def test_success_replaces_hash_rotates_salt_preserves_fields_and_revokes_all_cookies(self):
        before = self.path.read_text(encoding="utf-8")
        h = self.post()
        self.assertEqual((h.status, h.obj["ok"], h.obj["reloginRequired"]), (200, True, True))
        cfg = json.loads(self.path.read_text(encoding="utf-8"))
        self.assertEqual(cfg["username"], "admin"); self.assertEqual(cfg["extra"], "preserve-me"); self.assertGreaterEqual(cfg["iterations"], 600000)
        self.assertNotEqual(cfg["salt"], json.loads(before)["salt"]); self.assertNotEqual(cfg["password_hash"], json.loads(before)["password_hash"])
        self.assertNotIn("NewStrong!567", self.path.read_text(encoding="utf-8")); self.assertNotIn("OldPass!234", self.path.read_text(encoding="utf-8"))
        self.assertEqual(self.gate.sessions, {}); self.assertFalse(self.gate._verify("admin", "OldPass!234")); self.assertTrue(self.gate._verify("admin", "NewStrong!567"))
        cookie = next(v for k, v in h.response_headers if k.lower() == "set-cookie"); self.assertIn("Max-Age=0", cookie); self.assertIn("HttpOnly", cookie)

    def test_wrong_current_password_never_changes_file_or_sessions_and_locks_after_five(self):
        before = self.path.read_bytes()
        for i in range(1, 5):
            h = self.post(current="wrong-secret")
            self.assertEqual(h.status, 403); self.assertIn(f"还可尝试 {5 - i} 次", h.obj["error"])
        h = self.post(current="wrong-secret"); self.assertEqual(h.status, 429); self.assertIn("尝试次数过多", h.obj["error"])
        h2 = self.post(); self.assertEqual(h2.status, 429)
        self.assertEqual(self.path.read_bytes(), before); self.assertEqual(set(self.gate.sessions), {"current-token", "other-token"})

    def test_weak_same_padded_and_malformed_passwords_rejected_before_write(self):
        before = self.path.read_bytes()
        for new in ("short", "OldPass!234", "NewStrong!567 ", "x" * 129):
            h = self.post(new=new); self.assertIn(h.status, (400,)); self.assertFalse(h.obj["ok"])
        for body in (b"{}", b"[]", b"not-json", b'{"currentPassword":"OldPass!234","newPassword":12345678}'):
            h = _Handler(body); self.gate.handle_change_password(h); self.assertEqual(h.status, 400)
        self.assertEqual(self.path.read_bytes(), before)
        disabled = server_auth.AuthGate(enabled=False, auth_file=self.path, login_page="unused"); h = _Handler(b"{}"); disabled.handle_change_password(h); self.assertEqual(h.status, 400)

    def test_atomic_replace_failure_keeps_old_password_and_sessions(self):
        before = self.path.read_bytes()
        with mock.patch.object(server_auth.os, "replace", side_effect=OSError("simulated disk failure")):
            h = self.post()
        self.assertEqual(h.status, 500); self.assertIn("原密码仍然有效", h.obj["error"])
        self.assertEqual(self.path.read_bytes(), before); self.assertTrue(self.gate._verify("admin", "OldPass!234")); self.assertIn("current-token", self.gate.sessions)
        self.assertEqual([p.name for p in pathlib.Path(self.td.name).iterdir()], ["auth.json"], "failed temp file cleaned up; no plaintext leaked into temp filename")


if __name__ == "__main__":
    unittest.main()
