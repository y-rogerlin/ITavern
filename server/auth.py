"""Optional server-side login gate for the full-stack server.

The public preview currently runs with LIN_TAVERN_AUTH_REQUIRED unset (open for
real-data testing). Set the env var to 1 and point the paths at the existing
login page/auth file to restore the same gate used earlier on the static build.
The gate is applied before reading state or static files.
"""
from __future__ import annotations

import hashlib
import hmac
import html
import ipaddress
import json
import math
import os
import secrets
import ssl
import threading
import time
from http.cookies import SimpleCookie
from urllib.parse import parse_qs, quote, unquote, urlsplit

COOKIE_NAME = "lin_session"
MAX_FAILS = 5
LOCK_SECONDS = 60


def _unsafe_next(value: str) -> bool:
    if not value.startswith("/") or value.startswith("//") or "\\" in value:
        return True
    return any(ord(ch) < 0x20 or ord(ch) == 0x7f for ch in value)


def _safe_next(raw: str) -> str:
    value = str(raw or "/")
    probe = value
    # Check the raw value and two percent-decoding passes; browsers normalize both controls and backslashes.
    for _ in range(3):
        if _unsafe_next(probe):
            return "/"
        decoded = unquote(probe)
        if decoded == probe:
            break
        probe = decoded
    return value


def _port_is_valid(text: str) -> bool:
    return text.isascii() and text.isdigit() and 1 <= int(text) <= 65535


def _is_loopback_host(host_header: str) -> bool:
    raw = str(host_header or "").strip().lower()
    if not raw or any(ord(ch) < 0x20 or ord(ch) == 0x7f or ch in "/\\@?#" for ch in raw):
        return False
    if raw.startswith("["):
        end = raw.find("]")
        if end < 0:
            return False
        host, rest = raw[1:end], raw[end + 1:]
        if not host or "%" in host:
            return False
        if rest and (not rest.startswith(":") or not _port_is_valid(rest[1:])):
            return False
        try:
            return ipaddress.IPv6Address(host) == ipaddress.IPv6Address("::1")
        except ValueError:
            return False
    if raw.count(":") > 1:
        return False
    host, sep, port = raw.partition(":")
    if not host or (sep and not _port_is_valid(port)):
        return False
    if host == "localhost":
        return True
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        return False
    return ip.version == 4 and ip.is_loopback


def _request_is_https(handler) -> bool:
    if os.environ.get("LIN_TAVERN_SECURE_COOKIE", "") == "1":
        return True
    if (handler.headers.get("X-Forwarded-Proto") or "").strip().lower() == "https":
        return True
    return isinstance(getattr(handler, "connection", None), ssl.SSLSocket)


class AuthGate:
    def __init__(self, enabled: bool, auth_file: str, login_page: str, session_ttl: int = 7 * 24 * 3600):
        self.enabled = bool(enabled)
        self.auth_file = auth_file
        self.login_page = login_page
        self.session_ttl = int(session_ttl or 7 * 24 * 3600)
        self.sessions: dict[str, float] = {}
        self.attempts: dict[str, dict] = {}
        self.lock = threading.RLock()

    def _config(self):
        with open(self.auth_file, "r", encoding="utf-8") as f:
            cfg = json.load(f)
        if not isinstance(cfg, dict) or any(not cfg.get(k) for k in ("username", "salt", "iterations", "password_hash")):
            raise ValueError("auth config missing required fields")
        return cfg

    def _verify(self, username: str, password: str) -> bool:
        try:
            cfg = self._config()
        except Exception:
            return False
        if not hmac.compare_digest(username.encode("utf-8"), str(cfg["username"]).encode("utf-8")):
            return False
        try:
            salt = bytes.fromhex(str(cfg["salt"]))
            iterations = int(cfg["iterations"])
            expected = str(cfg["password_hash"])
        except (ValueError, KeyError):
            return False
        actual = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, iterations).hex()
        return hmac.compare_digest(actual, expected)

    def _cookie(self, token: str, max_age: int, secure: bool = False) -> str:
        value = f"{COOKIE_NAME}={token}; Path=/; Max-Age={int(max_age)}; HttpOnly; SameSite=Lax"
        if secure:
            value += "; Secure"
        return value

    def session_token(self, handler):
        raw = handler.headers.get("Cookie")
        if not raw:
            return None
        c = SimpleCookie()
        try:
            c.load(raw)
        except Exception:
            return None
        morsel = c.get(COOKIE_NAME)
        if not morsel:
            return None
        token = morsel.value
        now = time.time()
        with self.lock:
            exp = self.sessions.get(token)
            if not exp:
                return None
            if exp <= now:
                self.sessions.pop(token, None)
                return None
        return token

    def is_authenticated(self, handler) -> bool:
        if not self.enabled:
            return True
        return self.session_token(handler) is not None

    @staticmethod
    def _same_origin(handler) -> bool:
        """Reject browser cross-site state changes; non-browser CLI requests have no Origin/Fetch metadata."""
        if getattr(handler, "command", "GET") in ("GET", "HEAD", "OPTIONS"):
            return True
        fetch_site = (handler.headers.get("Sec-Fetch-Site") or "").strip().lower()
        if fetch_site in ("cross-site", "same-site"):
            return False
        origin = (handler.headers.get("Origin") or "").strip()
        if not origin:
            return True
        try:
            o = urlsplit(origin)
            host = (handler.headers.get("Host") or "").strip().lower()
            return o.scheme in ("http", "https") and bool(o.netloc) and o.netloc.lower() == host
        except Exception:
            return False

    def guard(self, handler, is_api: bool = False) -> bool:
        """Return True when request may proceed; otherwise send a response and False."""
        if not self.enabled and not _is_loopback_host(handler.headers.get("Host", "")):
            handler._error_json(403, "未启用登录时仅允许通过本机回环地址访问")
            return False
        if not self._same_origin(handler):
            handler._error_json(403, "跨站请求已拒绝")
            return False
        if not self.enabled or self.is_authenticated(handler):
            return True
        path = urlsplit(handler.path).path
        if is_api or path.startswith("/assets/"):
            if is_api:
                handler._error_json(401, "需要登录后访问")
            else:
                handler._send(401, "需要登录后访问。", "text/plain; charset=utf-8")
            return False
        handler.send_response(302)
        handler.send_header("Location", "/login?next=" + quote(path, safe=""))
        handler.send_header("Cache-Control", "no-store, max-age=0")
        handler.send_header("Pragma", "no-cache")
        handler.send_header("Content-Length", "0")
        handler.end_headers()
        return False

    def send_login(self, handler, next_path="/", error="", status=200):
        try:
            with open(self.login_page, "r", encoding="utf-8") as f:
                page = f.read()
        except OSError:
            handler._send(503, "登录入口暂不可用。", "text/plain; charset=utf-8")
            return
        error_html = f'<div class="login-error" role="alert">{html.escape(error)}</div>' if error else ""
        page = page.replace("{{ERROR_HTML}}", error_html).replace("{{NEXT}}", html.escape(_safe_next(next_path), quote=True))
        handler._send(status, page, "text/html; charset=utf-8", {"Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'self'; base-uri 'none'"})

    def handle_login_get(self, handler):
        if not self.enabled:
            handler._error_json(404, "当前未启用登录门")
            return
        if self.is_authenticated(handler):
            handler.send_response(303); handler.send_header("Location", "/"); handler.send_header("Cache-Control", "no-store, max-age=0"); handler.send_header("Content-Length", "0"); handler.end_headers(); return
        query = parse_qs(urlsplit(handler.path).query)
        self.send_login(handler, query.get("next", ["/"])[0])

    def handle_login_post(self, handler):
        if not self.enabled:
            handler._error_json(404, "当前未启用登录门")
            return
        ip = handler.client_address[0]
        now = time.time()
        wait = 0
        with self.lock:
            state = self.attempts.get(ip)
            if state and state.get("blocked_until", 0) > now:
                wait = max(1, math.ceil(state["blocked_until"] - now))
            elif state and state.get("blocked_until", 0):
                self.attempts.pop(ip, None)
        if wait:
            self.send_login(handler, "/", f"尝试次数过多，请在 {wait} 秒后重试。", 429)
            return
        try:
            length = int(handler.headers.get("Content-Length", "0") or "0")
        except ValueError:
            length = 0
        if length <= 0 or length > 8192:
            self.send_login(handler, "/", "提交内容无效，请重试。", 400)
            return
        fields = parse_qs(handler.rfile.read(length).decode("utf-8", "replace"), keep_blank_values=True)
        username = fields.get("username", [""])[0]
        password = fields.get("password", [""])[0]
        next_path = _safe_next(fields.get("next", ["/"])[0])
        if self._verify(username, password):
            with self.lock:
                self.attempts.pop(ip, None)
                token = secrets.token_urlsafe(32)
                expired = [k for k, v in self.sessions.items() if v <= now]
                for k in expired:
                    self.sessions.pop(k, None)
                self.sessions[token] = now + self.session_ttl
            secure = _request_is_https(handler)
            handler.send_response(303)
            handler.send_header("Set-Cookie", self._cookie(token, self.session_ttl, secure))
            handler.send_header("Location", next_path)
            handler.send_header("Cache-Control", "no-store, max-age=0")
            handler.send_header("Content-Length", "0")
            handler.end_headers()
            return
        locked_now = False
        with self.lock:
            state = self.attempts.setdefault(ip, {"count": 0, "blocked_until": 0})
            state["count"] += 1
            if state["count"] >= MAX_FAILS:
                state["blocked_until"] = now + LOCK_SECONDS
                state["count"] = 0
                locked_now = True
        msg = "账号或密码不正确。"
        if locked_now:
            msg += f" 尝试次数过多，请 {LOCK_SECONDS} 秒后再试。"
        self.send_login(handler, next_path, msg, 429 if locked_now else 401)

    def handle_logout(self, handler):
        token = self.session_token(handler) if self.enabled else None
        if token:
            with self.lock:
                self.sessions.pop(token, None)
        handler.send_response(303)
        handler.send_header("Set-Cookie", self._cookie("", 0))
        handler.send_header("Location", "/login")
        handler.send_header("Cache-Control", "no-store, max-age=0")
        handler.send_header("Content-Length", "0")
        handler.end_headers()
