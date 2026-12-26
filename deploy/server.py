#!/usr/bin/env python3
"""Protected static preview server for 临·酒馆 v0.4-lite (Ubuntu / Python 3.10).

The public preview is deliberately gated: every app page and static asset requires
a server-side session created by posting the account/password to /login. Login
credentials are stored outside the web root as a PBKDF2 hash in auth.json.
"""
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from http.cookies import SimpleCookie
from urllib.parse import parse_qs, urlsplit
from functools import partial
import hashlib
import hmac
import html
import json
import math
import os
import secrets
import sys
import threading
import time

BASE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.environ.get("LIN_TAVERN_SITE") or os.path.join(BASE, "site")
LOGIN_PAGE = os.path.join(BASE, "login.html")
AUTH_FILE = os.environ.get("LIN_TAVERN_AUTH_FILE") or os.path.join(BASE, "auth.json")
PORT = int(os.environ.get("PORT", "8000"))
HOST = os.environ.get("HOST", "0.0.0.0")
COOKIE_NAME = "lin_session"
try:
    SESSION_TTL = int(os.environ.get("LIN_TAVERN_SESSION_TTL", str(7 * 24 * 3600)))
except ValueError:
    SESSION_TTL = 7 * 24 * 3600
MAX_FAILS = 5
LOCK_SECONDS = 60

_sessions = {}   # token -> expiry timestamp
_attempts = {}   # ip -> {"count": int, "blocked_until": float}
_lock = threading.Lock()


def load_auth():
    with open(AUTH_FILE, "r", encoding="utf-8") as f:
        cfg = json.load(f)
    required = ("username", "salt", "iterations", "password_hash")
    if not isinstance(cfg, dict) or any(not cfg.get(k) for k in required):
        raise ValueError("auth.json is missing required fields")
    return cfg


def verify_credentials(username, password):
    try:
        cfg = load_auth()
    except Exception:
        return False
    expected_user = str(cfg.get("username", ""))
    if not hmac.compare_digest(str(username).encode("utf-8"), expected_user.encode("utf-8")):
        return False
    try:
        salt = bytes.fromhex(str(cfg["salt"]))
        iterations = int(cfg["iterations"])
        expected_hash = str(cfg["password_hash"])
    except (ValueError, KeyError):
        return False
    actual_hash = hashlib.pbkdf2_hmac("sha256", str(password).encode("utf-8"), salt, iterations).hex()
    return hmac.compare_digest(actual_hash, expected_hash)


def safe_next(raw):
    value = str(raw or "/")
    if not value.startswith("/") or value.startswith("//") or value.startswith("/\\") or "\r" in value or "\n" in value:
        return "/"
    return value


class PreviewHandler(SimpleHTTPRequestHandler):
    extensions_map = {
        **SimpleHTTPRequestHandler.extensions_map,
        ".html": "text/html; charset=utf-8",
        ".css": "text/css; charset=utf-8",
        ".js": "text/javascript; charset=utf-8",
        ".json": "application/json; charset=utf-8",
        ".svg": "image/svg+xml; charset=utf-8",
        ".png": "image/png",
        ".jpg": "image/jpeg",
        ".woff2": "font/woff2",
        ".txt": "text/plain; charset=utf-8",
    }

    # ----- response helpers -----------------------------------------------------------------
    def end_headers(self):
        self.send_header("Cache-Control", "no-store, max-age=0")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Referrer-Policy", "no-referrer")
        super().end_headers()

    def _send_bytes(self, status, body, content_type="text/plain; charset=utf-8", extra_headers=None):
        if isinstance(body, str):
            body = body.encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        for key, value in (extra_headers or []):
            self.send_header(key, value)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _send_json(self, status, payload):
        self._send_bytes(status, json.dumps(payload), "application/json; charset=utf-8")

    def _send_login(self, next_path="/", error="", status=200):
        try:
            with open(LOGIN_PAGE, "r", encoding="utf-8") as f:
                page = f.read()
        except OSError:
            self._send_bytes(503, "登录入口暂不可用。")
            return
        error_html = f'<div class="login-error" role="alert">{html.escape(error)}</div>' if error else ""
        page = page.replace("{{ERROR_HTML}}", error_html).replace("{{NEXT}}", html.escape(safe_next(next_path), quote=True))
        self._send_bytes(status, page, "text/html; charset=utf-8", extra_headers=[("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'self'; base-uri 'none'")])

    # ----- session helpers ------------------------------------------------------------------
    def _session_token(self):
        raw = self.headers.get("Cookie")
        if not raw:
            return None
        cookies = SimpleCookie()
        try:
            cookies.load(raw)
        except Exception:
            return None
        morsel = cookies.get(COOKIE_NAME)
        if not morsel:
            return None
        token = morsel.value
        now = time.time()
        with _lock:
            expiry = _sessions.get(token)
            if not expiry:
                return None
            if expiry <= now:
                _sessions.pop(token, None)
                return None
        return token

    def _is_authenticated(self):
        return self._session_token() is not None

    def _cookie_value(self, token, max_age):
        secure = os.environ.get("LIN_TAVERN_SECURE_COOKIE", "") == "1" or self.headers.get("X-Forwarded-Proto", "") == "https"
        value = f"{COOKIE_NAME}={token}; Path=/; Max-Age={int(max_age)}; HttpOnly; SameSite=Lax"
        if secure:
            value += "; Secure"
        return value

    def _new_session(self):
        token = secrets.token_urlsafe(32)
        now = time.time()
        with _lock:
            expired = [t for t, expiry in _sessions.items() if expiry <= now]
            for t in expired:
                _sessions.pop(t, None)
            _sessions[token] = now + SESSION_TTL
        return token

    def _guard(self):
        """Return True when the request may proceed; otherwise send a non-leaky response."""
        if self._is_authenticated():
            return True
        path = urlsplit(self.path).path
        if path.startswith("/assets/"):
            self._send_bytes(401, "需要登录后访问。")
        else:
            self.send_response(302)
            self.send_header("Location", "/login")
            self.send_header("Content-Length", "0")
            self.end_headers()
        return False

    # ----- GET / HEAD -----------------------------------------------------------------------
    def do_GET(self):
        path = urlsplit(self.path).path
        if path == "/healthz":
            self._send_json(200, {"ok": True})
            return
        if path == "/login":
            if self._is_authenticated():
                self.send_response(303)
                self.send_header("Location", "/")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            query = parse_qs(urlsplit(self.path).query)
            self._send_login(query.get("next", ["/"])[0])
            return
        if path == "/logout":
            self._handle_logout()
            return
        if not self._guard():
            return
        super().do_GET()

    def do_HEAD(self):
        path = urlsplit(self.path).path
        if path == "/healthz":
            self._send_json(200, {"ok": True})
            return
        if not self._guard():
            return
        super().do_HEAD()

    # ----- POST -----------------------------------------------------------------------------
    def do_POST(self):
        path = urlsplit(self.path).path
        if path == "/login":
            self._handle_login()
            return
        if path == "/logout":
            self._handle_logout()
            return
        if not self._guard():
            return
        self._send_json(405, {"error": "method not allowed"})

    def _handle_login(self):
        ip = self.client_address[0]
        now = time.time()
        with _lock:
            state = _attempts.get(ip)
            if state and state.get("blocked_until", 0) > now:
                wait = max(1, math.ceil(state["blocked_until"] - now))
                blocked = True
            else:
                blocked = False
                if state and state.get("blocked_until", 0):
                    _attempts.pop(ip, None)
        if blocked:
            self._send_login("/", f"尝试次数过多，请在 {wait} 秒后重试。", 429)
            return
        try:
            length = int(self.headers.get("Content-Length", "0") or "0")
        except ValueError:
            length = 0
        if length <= 0 or length > 8192:
            self._send_login("/", "提交内容无效，请重试。", 400)
            return
        raw = self.rfile.read(length).decode("utf-8", "replace")
        fields = parse_qs(raw, keep_blank_values=True)
        username = fields.get("username", [""])[0]
        password = fields.get("password", [""])[0]
        next_path = safe_next(fields.get("next", ["/"])[0])
        if verify_credentials(username, password):
            with _lock:
                _attempts.pop(ip, None)
            token = self._new_session()
            self.send_response(303)
            self.send_header("Set-Cookie", self._cookie_value(token, SESSION_TTL))
            self.send_header("Location", next_path)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        with _lock:
            state = _attempts.setdefault(ip, {"count": 0, "blocked_until": 0})
            state["count"] += 1
            if state["count"] >= MAX_FAILS:
                state["blocked_until"] = now + LOCK_SECONDS
                state["count"] = 0
                locked_now = True
            else:
                locked_now = False
        message = "账号或密码不正确。"
        if locked_now:
            message += f" 尝试次数过多，请 {LOCK_SECONDS} 秒后再试。"
        print(f"login failed from {ip}", flush=True)
        self._send_login(next_path, message, 429 if locked_now else 401)

    def _handle_logout(self):
        token = self._session_token()
        if token:
            with _lock:
                _sessions.pop(token, None)
        self.send_response(303)
        self.send_header("Set-Cookie", self._cookie_value("", 0))
        self.send_header("Location", "/login")
        self.send_header("Content-Length", "0")
        self.end_headers()

    # ----- static serving hardening ---------------------------------------------------------
    def list_directory(self, path):
        # Never expose a generated directory index even to authenticated visitors.
        self.send_error(404, "Not found")
        return None

    def log_message(self, fmt, *args):
        print("%s - %s" % (self.address_string(), fmt % args), flush=True)


if __name__ == "__main__":
    try:
        load_auth()
    except Exception as exc:
        print(f"Refusing to start without a valid auth.json: {exc}", file=sys.stderr)
        raise SystemExit(1)
    handler = partial(PreviewHandler, directory=ROOT)
    ThreadingHTTPServer((HOST, PORT), handler).serve_forever()
