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
import tempfile
import threading
import time
from http.cookies import SimpleCookie
from urllib.parse import parse_qs, quote, unquote, urlsplit

COOKIE_NAME = "lin_session"
CSRF_COOKIE = "lin_csrf"
MAX_FAILS = 5
LOCK_SECONDS = 60


def _log(message: str) -> None:
    print(f"[itavern-auth] {message}", flush=True)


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

    @staticmethod
    def _cookie_value(handler, name: str) -> str:
        raw = getattr(handler, "headers", {}).get("Cookie")
        if not raw:
            return ""
        c = SimpleCookie()
        try:
            c.load(raw)
        except Exception:
            return ""
        morsel = c.get(name)
        value = morsel.value if morsel else ""
        return value if isinstance(value, str) and 20 <= len(value) <= 128 and value.isascii() else ""

    def _csrf_cookie(self, token: str, max_age: int, secure: bool = False) -> str:
        # Readable by the same-origin app for the double-submit header; never carries session authority itself.
        value = f"{CSRF_COOKIE}={token}; Path=/; Max-Age={int(max_age)}; SameSite=Lax"
        if secure:
            value += "; Secure"
        return value

    @classmethod
    def _csrf_ok(cls, handler) -> bool:
        cookie = cls._cookie_value(handler, CSRF_COOKIE)
        supplied = str(getattr(handler, "headers", {}).get("X-CSRF-Token") or "").strip()
        return bool(cookie and supplied and hmac.compare_digest(cookie, supplied))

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

    @classmethod
    def _same_origin(cls, handler) -> bool:
        """Host-independent write check: canonical same-origin metadata OR a cookie-bound CSRF token.

        The token fallback keeps login/API writes working behind proxies or NATs that rewrite Host, without a
        deployment-specific hostname list in the product.
        """
        if getattr(handler, "command", "GET") in ("GET", "HEAD", "OPTIONS"):
            return True
        fetch_site = (handler.headers.get("Sec-Fetch-Site") or "").strip().lower()
        origin = (handler.headers.get("Origin") or "").strip()
        if not origin and fetch_site not in ("cross-site", "same-site"):
            return True
        if origin and fetch_site not in ("cross-site", "same-site"):
            try:
                o = urlsplit(origin)
                host = (handler.headers.get("Host") or "").strip().lower()
                if o.scheme in ("http", "https") and bool(o.netloc) and o.netloc.lower() == host:
                    return True
            except Exception:
                pass
        if fetch_site == "cross-site":
            return False
        return cls._csrf_ok(handler)

    def guard(self, handler, is_api: bool = False) -> bool:
        """Return True when request may proceed; otherwise send a response and False."""
        if not self.enabled and not _is_loopback_host(handler.headers.get("Host", "")):
            handler._error_json(403, "未启用登录时仅允许通过本机回环地址访问")
            return False
        if not self._same_origin(handler):
            _log(f"origin rejected: path={urlsplit(handler.path).path[:100]} host={(handler.headers.get('Host') or '')[:80]} origin={(handler.headers.get('Origin') or '')[:100]} sec-fetch-site={(handler.headers.get('Sec-Fetch-Site') or '')[:20]}")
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
        token = self._cookie_value(handler, CSRF_COOKIE) or secrets.token_urlsafe(32)
        page = page.replace("{{ERROR_HTML}}", error_html).replace("{{NEXT}}", html.escape(_safe_next(next_path), quote=True)).replace("{{CSRF_TOKEN}}", token)
        field = f'<input type="hidden" name="csrf_token" value="{token}">'
        if "{{CSRF_FIELD}}" in page:
            page = page.replace("{{CSRF_FIELD}}", field)
        elif 'name="csrf_token"' not in page:
            page = page.replace("</form>", field + "</form>", 1)
        handler._send(status, page, "text/html; charset=utf-8", {
            "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'self'; base-uri 'none'",
            "Set-Cookie": self._csrf_cookie(token, self.session_ttl, _request_is_https(handler)),
        })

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
        write_ok = self._same_origin(handler)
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
        if not write_ok:
            cookie = self._cookie_value(handler, CSRF_COOKIE)
            form_token = fields.get("csrf_token", [""])[0]
            cross_site = (handler.headers.get("Sec-Fetch-Site") or "").strip().lower() == "cross-site"
            if cross_site or not cookie or not form_token or not hmac.compare_digest(cookie, form_token):
                _log(f"origin rejected: path={urlsplit(handler.path).path[:100]} host={(handler.headers.get('Host') or '')[:80]} origin={(handler.headers.get('Origin') or '')[:100]} sec-fetch-site={(handler.headers.get('Sec-Fetch-Site') or '')[:20]} csrf=missing_or_mismatch")
                handler._error_json(403, "跨站请求已拒绝")
                return
        username = fields.get("username", [""])[0]
        password = fields.get("password", [""])[0]
        next_path = _safe_next(fields.get("next", ["/"])[0])
        # Keep verification and the resulting session/failure update in one critical section so a
        # password rotation cannot clear sessions between an old-password check and token creation.
        token = None
        locked_now = False
        with self.lock:
            verified = self._verify(username, password)
            if verified:
                self.attempts.pop(ip, None)
                token = secrets.token_urlsafe(32)
                expired = [k for k, v in self.sessions.items() if v <= now]
                for k in expired:
                    self.sessions.pop(k, None)
                self.sessions[token] = now + self.session_ttl
            else:
                state = self.attempts.setdefault(ip, {"count": 0, "blocked_until": 0})
                state["count"] += 1
                if state["count"] >= MAX_FAILS:
                    state["blocked_until"] = now + LOCK_SECONDS
                    state["count"] = 0
                    locked_now = True
        if token is not None:
            secure = _request_is_https(handler)
            handler.send_response(303)
            handler.send_header("Set-Cookie", self._cookie(token, self.session_ttl, secure))
            handler.send_header("Set-Cookie", self._csrf_cookie(secrets.token_urlsafe(32), self.session_ttl, secure))
            handler.send_header("Location", next_path)
            handler.send_header("Cache-Control", "no-store, max-age=0")
            handler.send_header("Content-Length", "0")
            handler.end_headers()
            return
        msg = "账号或密码不正确。"
        if locked_now:
            msg += f" 尝试次数过多，请 {LOCK_SECONDS} 秒后再试。"
        self.send_login(handler, next_path, msg, 429 if locked_now else 401)

    def _write_auth_config(self, cfg: dict) -> None:
        directory = os.path.dirname(os.path.abspath(self.auth_file)) or "."
        fd, tmp = tempfile.mkstemp(prefix=".auth-change-", dir=directory)
        try:
            with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as out:
                json.dump(cfg, out, ensure_ascii=False, indent=2)
                out.write("\n")
                out.flush()
                os.fsync(out.fileno())
            try:
                os.chmod(tmp, 0o600)
            except OSError:
                pass
            os.replace(tmp, self.auth_file)
        except Exception:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise

    def handle_change_password(self, handler) -> None:
        if not self.enabled:
            handler._json(400, {"ok": False, "error": "当前未启用登录门，无需修改密码"})
            return
        ip = handler.client_address[0]
        try:
            length = int(handler.headers.get("Content-Length", "0") or "0")
            if length <= 0 or length > 8192:
                raise ValueError("invalid body length")
            body = json.loads(handler.rfile.read(length).decode("utf-8"))
            if not isinstance(body, dict):
                raise ValueError("invalid body")
            current = body.get("currentPassword")
            new = body.get("newPassword")
            if not isinstance(current, str) or not isinstance(new, str) or not current or len(current) > 256:
                raise ValueError("请输入当前密码和新密码")
        except Exception:
            handler._json(400, {"ok": False, "error": "提交内容无效，请重新填写"})
            return
        if len(new) < 8:
            handler._json(400, {"ok": False, "error": "新密码至少需要 8 个字符"})
            return
        if len(new) > 128 or len(new.encode("utf-8")) > 256:
            handler._json(400, {"ok": False, "error": "新密码过长，最多 128 个字符"})
            return
        if new == current:
            handler._json(400, {"ok": False, "error": "新密码不能与当前密码相同"})
            return
        if new != new.strip():
            handler._json(400, {"ok": False, "error": "新密码首尾不能包含空白字符"})
            return
        now = time.time()
        with self.lock:
            state = self.attempts.get(ip)
            if state and state.get("blocked_until", 0) > now:
                wait = max(1, math.ceil(state["blocked_until"] - now))
                handler._json(429, {"ok": False, "error": f"尝试次数过多，请在 {wait} 秒后重试"})
                return
            if state and state.get("blocked_until", 0):
                self.attempts.pop(ip, None)
            try:
                cfg = self._config()
            except Exception:
                handler._json(500, {"ok": False, "error": "认证配置不可读，密码未修改"})
                return
            if not self._verify(str(cfg["username"]), current):
                state = self.attempts.setdefault(ip, {"count": 0, "blocked_until": 0})
                state["count"] += 1
                if state["count"] >= MAX_FAILS:
                    state["blocked_until"] = now + LOCK_SECONDS
                    state["count"] = 0
                    handler._json(429, {"ok": False, "error": f"当前密码不正确，尝试次数过多，请 {LOCK_SECONDS} 秒后再试"})
                else:
                    left = MAX_FAILS - int(state["count"])
                    handler._json(403, {"ok": False, "error": f"当前密码不正确，还可尝试 {left} 次"})
                return
            # Upgrade to at least 600k PBKDF2-SHA256 iterations; preserve unrelated fields and the username.
            iterations = max(600_000, int(cfg.get("iterations") or 0))
            salt = secrets.token_bytes(32)
            updated = dict(cfg)
            updated["salt"] = salt.hex()
            updated["iterations"] = iterations
            updated["password_hash"] = hashlib.pbkdf2_hmac("sha256", new.encode("utf-8"), salt, iterations).hex()
            try:
                self._write_auth_config(updated)
            except Exception:
                handler._json(500, {"ok": False, "error": "密码保存失败，原密码仍然有效，请稍后重试"})
                return
            # Every existing cookie becomes invalid, including this browser. Old password verifies no further.
            self.sessions.clear()
            self.attempts.clear()
        handler._json(200, {"ok": True, "reloginRequired": True}, {"Set-Cookie": self._cookie("", 0, _request_is_https(handler))})

    def handle_logout(self, handler):
        token = self.session_token(handler) if self.enabled else None
        if token:
            with self.lock:
                self.sessions.pop(token, None)
        handler.send_response(303)
        handler.send_header("Set-Cookie", self._cookie("", 0))
        handler.send_header("Set-Cookie", self._csrf_cookie("", 0))
        handler.send_header("Location", "/login")
        handler.send_header("Cache-Control", "no-store, max-age=0")
        handler.send_header("Content-Length", "0")
        handler.end_headers()
