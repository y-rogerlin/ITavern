"""Opt-in bootstrap authentication for native clients of the embedded local backend.

Native mode is OFF unless explicitly configured. It is intended for a native
client that launches its own loopback backend, not for browser deployments.

Bootstrap contract
------------------
Environment (Windows sidecar): the parent generates one token per launch with
``generate_token()`` (``secrets.token_urlsafe(32)``, 256 random bits) and puts it
ONLY in the child process environment as ``LIN_TAVERN_NATIVE_TOKEN``. Never pass
it in argv, write it to logs/files, or put it in a URL.

In-process (Android/Chaquopy):::

    from backend import native_auth, main
    token = native_auth.activate()          # fresh random token for this launch
    server = main.create_server("127.0.0.1", 0, ...)

``activate()`` returns the generated token so Kotlin can use it in-process; it
is never logged or returned by HTTP. Pass an explicit token only if you already
generated one with ``generate_token()``. A token must be at least 43 characters
from ``[A-Za-z0-9_-]``, i.e. at least 32 bytes of CSPRNG output.

Request contract
----------------
Send ``X-ITavern-Native-Token: <token>`` on every request. The comparison is
constant-time. In native mode ``create_server`` refuses any bind host other than
``127.0.0.1`` or ``::1``. Every route except ``GET``/``HEAD /api/health`` needs
the header; a missing or wrong token receives HTTP 401 JSON. A valid token
authorizes APIs and SSE without browser cookies, Origin, or CSRF checks.
Native mode is token-only: browser cookies never authorize, and browser-only
surfaces (static files, ``/login``, ``/logout``) are not served even with the
token; they return 404. ``/api/health`` stays public liveness and includes
storage/database details only for a valid token.

The token is snapshotted into each server at ``create_server`` time. Rotate it
by starting a new server/process with a new token; ``deactivate()`` clears only
the in-process setting used by future launches. When native mode is not
configured, the existing browser cookie/CSRF ``AuthGate`` path is unchanged.
"""
from __future__ import annotations

import hmac
import os
import secrets
import threading

ENV_NATIVE_TOKEN = "LIN_TAVERN_NATIVE_TOKEN"
NATIVE_TOKEN_HEADER = "X-ITavern-Native-Token"
MIN_TOKEN_CHARS = 43
_TOKEN_ALPHABET = frozenset("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_")
_LOOPBACK_BIND_HOSTS = frozenset(("127.0.0.1", "::1"))


class NativeAuthError(ValueError):
    """Invalid native auth configuration. Messages never contain token material."""


def generate_token() -> str:
    """Return a fresh 256-bit URL-safe token (43 characters)."""
    return secrets.token_urlsafe(32)


def is_loopback_bind_host(host) -> bool:
    """True only for the loopback literals native mode is allowed to bind."""
    return isinstance(host, str) and host in _LOOPBACK_BIND_HOSTS


def _check_token(token) -> bytes:
    if isinstance(token, bytes):
        try:
            text = token.decode("ascii")
        except UnicodeDecodeError:
            raise NativeAuthError("native token must use URL-safe ASCII characters") from None
    elif isinstance(token, str):
        text = token
    else:
        raise NativeAuthError("native token must be a string")
    if len(text) < MIN_TOKEN_CHARS or any(ch not in _TOKEN_ALPHABET for ch in text):
        raise NativeAuthError(
            "native token must be at least 43 URL-safe characters (32 bytes of entropy); "
            "use backend.native_auth.generate_token()"
        )
    return text.encode("ascii")


class NativeAuth:
    """Immutable token verifier. Its repr/str never reveal the token."""

    __slots__ = ("_token",)

    def __init__(self, token):
        self._token = _check_token(token)

    def __repr__(self) -> str:
        return "NativeAuth(enabled=True, token=<redacted>)"

    __str__ = __repr__

    def redact(self, text: str) -> str:
        """Replace this gate's token with [redacted] in diagnostic text."""
        secret = self._token.decode("ascii")
        return text.replace(secret, "[redacted]") if secret in text else text

    def authorized(self, headers) -> bool:
        """Constant-time check of exactly one native token header."""
        if headers is None:
            return False
        get_all = getattr(headers, "get_all", None)
        if callable(get_all):
            values = get_all(NATIVE_TOKEN_HEADER)
        else:
            try:
                items = headers.items()
            except Exception:
                return False
            wanted = NATIVE_TOKEN_HEADER.lower()
            values = [value for name, value in items if str(name).lower() == wanted]
        if not isinstance(values, list):
            values = list(values) if values is not None else []
        if len(values) != 1 or not isinstance(values[0], str):
            return False
        try:
            supplied = values[0].encode("ascii")
        except UnicodeEncodeError:
            return False
        return hmac.compare_digest(supplied, self._token)


_lock = threading.RLock()
_installed: NativeAuth | None = None


def activate(token=None) -> str:
    """Enable native mode for servers created later in this process and return the token.

    With no argument a fresh random token is generated. The returned string is
    the credential: hand it to the in-process client, never log it.
    """
    global _installed
    text = generate_token() if token is None else token
    gate = NativeAuth(text)  # validates without echoing token material
    with _lock:
        _installed = gate
    return gate._token.decode("ascii")


def deactivate() -> None:
    """Clear the in-process setting. Already-created servers keep their snapshot."""
    global _installed
    with _lock:
        _installed = None


def resolve() -> NativeAuth | None:
    """Return the gate for a new server launch, or None when native mode is off.

    Raises NativeAuthError for malformed environment tokens or ambiguous
    configuration (both in-process and environment tokens present).
    """
    with _lock:
        installed = _installed
    raw = os.environ.get(ENV_NATIVE_TOKEN)
    if installed is not None and raw is not None:
        raise NativeAuthError("native auth configured both in-process and via " + ENV_NATIVE_TOKEN)
    if installed is not None:
        return installed
    if raw is None:
        return None
    return NativeAuth(raw)
