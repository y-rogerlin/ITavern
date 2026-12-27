"""Experimental SillyTavern plain-extension compatibility manager.

Extensions are fetched only from public GitHub repositories at an immutable commit and are
never executed during installation. Runtime assets are served for a sandboxed iframe that
bridges a deliberately small subset of the SillyTavern extension API.
"""
from __future__ import annotations

import copy
import hashlib
import html
import io
import json
import os
import pathlib
import posixpath
import re
import shutil
import sys
import tarfile
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from datetime import datetime, timezone
from typing import Any

API_LEVEL = 1
REGISTRY_VERSION = 1
ST_THIRD_PARTY_ASSET_PREFIX = "/scripts/extensions/third-party/"
# Root paths are what the browser resolves the deep relative ST imports to from /st-extensions/<id>/index.js.
# Each shim exports ONLY the named symbols below; this is not general SillyTavern module emulation.
ST_VIRTUAL_MODULES: dict[str, frozenset[str]] = {
    "/script.js": frozenset({"name2", "eventSource", "event_types", "isStreamingEnabled", "saveSettingsDebounced"}),
    "/extensions.js": frozenset({"extension_settings"}),
    "/group-chats.js": frozenset({"selected_group"}),
    "/i18n.js": frozenset({"t"}),
}
_VIRTUAL_MODULE_TEMPLATES = {path: "virtual/" + path.lstrip("/") for path in ST_VIRTUAL_MODULES}
# Explicit first-party adapter profile for one audited upstream extension and pinned commit family only.
SUMMARYCEPTION_ADAPTER = {
    "owner": "lodactio",
    "repo": "extension-summaryception",
    "commit": "db24fd70847cde07e1feb11317a14eacd7d697d3",
    "version": "6.7.0",
    "profile": "summaryception-ui-only",
    "mode": "experimental-ui-only",
    "label": "实验性 UI 适配（仅设置面板；不生成摘要）",
    "capabilities": {
        "settingsPanel": True,
        "summarization": False,
        "promptInjection": False,
        "modelConnections": False,
        "regexRewrite": False,
        "memoryPersistence": False,
    },
}
SUMMARYCEPTION_ADAPTER_TEMPLATE = "adapters/summaryception-ui-only.js"
SUMMARYCEPTION_REGEX_STUB_TEMPLATE = "adapters/summaryception-regex-stub.js"
# Explicit first-party adapter for the official TopInfoBar at one audited upstream commit.
TOPINFO_ADAPTER = {
    "owner": "sillytavern",
    "repo": "extension-topinfobar",
    "commit": "5e7a723a46cb0cf9bc8c7cf24e63c6f707821025",
    "version": "1.0.0",
    "profile": "topinfobar-chat-actions",
    "mode": "experimental-chat-actions",
    "label": "实验性聊天快捷操作适配（列表/切换/新建/只读搜索）",
    "capabilities": {
        "topBar": True, "chatList": True, "switchChat": True, "newChat": True, "searchReadOnlyMirror": True,
        "renameChat": False, "deleteChat": False, "closeChat": False, "chatManager": False, "connectionProfiles": False,
    },
}
TOPINFO_ADAPTER_TEMPLATE = "adapters/topinfobar-chat-actions.js"
TOPINFO_VIRTUAL_TEMPLATES = {
    "/script.js": "adapters/topinfobar/script.js",
    "/group-chats.js": "adapters/topinfobar/group-chats.js",
    "/utils.js": "adapters/topinfobar/utils.js",
    "/constants.js": "adapters/topinfobar/constants.js",
}
# Profile-scoped virtual exports: only the audited TopInfoBar frame may import these symbols.
TOPINFO_VIRTUAL_MODULES: dict[str, frozenset[str]] = {
    **ST_VIRTUAL_MODULES,
    "/script.js": frozenset({"name2", "eventSource", "event_types", "isStreamingEnabled", "saveSettingsDebounced",
                              "getPastCharacterChats", "animation_duration", "animation_easing", "getGeneratingApi"}),
    "/group-chats.js": frozenset({"selected_group", "getGroupPastChats"}),
    "/utils.js": frozenset({"debounce", "timestampToMoment", "sortMoments", "uuidv4", "waitUntilCondition"}),
    "/constants.js": frozenset({"debounce_timeout"}),
}
MAX_ARCHIVE_BYTES = 25 * 1024 * 1024
MAX_ARCHIVE_ENTRIES = 1200
MAX_UNCOMPRESSED_BYTES = 64 * 1024 * 1024
MAX_FILE_BYTES = 20 * 1024 * 1024
MAX_FILES = 400
MAX_MANIFEST_BYTES = 1024 * 1024
MAX_SETTINGS_BYTES = 512 * 1024
MAX_REF_LENGTH = 120
MAX_REDIRECTS = 5
UPSTREAM_TIMEOUT = 15
UPSTREAM_JSON_BYTES = 1024 * 1024
USER_AGENT = "ITavern-STCompat/1.0"
ALLOWED_DOWNLOAD_HOSTS = frozenset({"api.github.com", "codeload.github.com", "github.com", "objects.githubusercontent.com"})
ID_RE = re.compile(r"^st-[a-z0-9][a-z0-9-]{0,46}$")
_COMMIT_RE = re.compile(r"^[0-9a-fA-F]{40}$")
_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
_NAME_RE = re.compile(r"^[A-Za-z0-9._-]{1,100}$")
_REF_RE = re.compile(r"^[A-Za-z0-9._/-]+$")
_WINDOWS_RESERVED = {"con", "prn", "aux", "nul", *(f"com{i}" for i in range(1, 10)), *(f"lpt{i}" for i in range(1, 10))}
_MIME = {
    ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8",
    ".map": "application/json; charset=utf-8", ".html": "text/html; charset=utf-8",
    ".htm": "text/html; charset=utf-8", ".txt": "text/plain; charset=utf-8",
    ".svg": "image/svg+xml; charset=utf-8", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
    ".gif": "image/gif", ".webp": "image/webp", ".ico": "image/x-icon",
    ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf", ".otf": "font/otf",
    ".wasm": "application/wasm",
}
_CSP = "sandbox allow-scripts; frame-ancestors 'self'"
_ASSET_HEADERS = {"Access-Control-Allow-Origin": "*", "Content-Security-Policy": _CSP, "Cache-Control": "no-store"}
_RUNTIME_NOTE = (
    "Experimental SillyTavern plain-extension compatibility. Extensions run in a sandboxed opaque-origin iframe "
    "without host DOM access; only a small subset of the SillyTavern extension API is bridged. The frame exposes "
    "only a minimal, inert SillyTavern-shaped DOM scaffold (#send_textarea, #rightSendForm and similar containers); "
    "it is not the full SillyTavern DOM and does not reproduce SillyTavern CSS, theme variables or icon fonts. "
    "In the opaque-origin frame, localStorage and sessionStorage are bounded, frame-local in-memory Storage fallbacks "
    "that are discarded on reload and never reach host storage. Hardcoded /scripts/extensions/third-party/<repo>/ paths "
    "are resolved only to that same installed extension's verified files. "
    "A small allowlist of SillyTavern internal module imports is satisfied by ITavern-authored static virtual-module "
    "shims exporting only pinned symbols; this is not general module emulation and other internal imports remain blocked. "
    "The global $ compatibility shim supports only $(Element).show/hide callbacks, not jQuery. "
    "A separate experimental-ui-only adapter profile exists solely for the audited Summaryception 6.7.0 commit: it may load that official settings panel with scoped first-party APIs and disabled functional controls, but it does not generate summaries, inject prompts, connect models, rewrite regex or persist memory and is not general compatibility. "
    "Installation never runs git hooks, submodules, npm, package scripts, or extension code."
)


class STCompatError(Exception):
    def __init__(self, message: str, status: int = 400, code: str = "st_compat_error", **extra):
        super().__init__(message)
        self.message = message
        self.status = int(status)
        self.code = code
        self.extra = {k: v for k, v in extra.items() if v is not None}


def _log(message: str) -> None:
    try:
        sys.stderr.write(f"[itavern] {message}\n")
        sys.stderr.flush()
    except Exception:
        pass


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _safe_rel_path(name: Any, *, code: str = "invalid_path") -> str:
    if not isinstance(name, str) or not name:
        raise STCompatError("invalid path", 400, code)
    if len(name) > 400 or "\x00" in name or "\\" in name or name.startswith("/") or re.match(r"^[A-Za-z]:", name):
        raise STCompatError(f"unsafe path: {name!r}", 400, code)
    parts = name.split("/")
    for part in parts:
        if part in ("", ".", ".."):
            raise STCompatError(f"unsafe path: {name!r}", 400, code)
        if any(ord(ch) < 32 for ch in part) or any(ch in '<>:"|?*' for ch in part):
            raise STCompatError(f"unsafe path: {name!r}", 400, code)
        if part.startswith(" ") or part.endswith(" ") or part.endswith("."):
            raise STCompatError(f"unsafe path: {name!r}", 400, code)
        if part.split(".", 1)[0].lower() in _WINDOWS_RESERVED:
            raise STCompatError(f"unsafe path: {name!r}", 400, code)
    return "/".join(parts)


def _validate_ref(ref: Any) -> str | None:
    if ref is None:
        return None
    if not isinstance(ref, str):
        raise STCompatError("ref must be a string", 400, "invalid_ref")
    if ref == "":
        return None
    if (len(ref) > MAX_REF_LENGTH or not _REF_RE.fullmatch(ref) or ".." in ref or ref.startswith(("/", "-"))
            or "//" in ref or ref.endswith("/") or ref.endswith(".")):
        raise STCompatError("ref must be a clean Git ref (letters, digits, '.', '_', '-', '/'; max 120 chars)", 400, "invalid_ref")
    return ref


def parse_github_source(url: Any, ref: Any = None) -> tuple[str, str, str | None]:
    """Return (owner, repo, requested_ref) and strictly validate a github.com repo URL."""
    if not isinstance(url, str) or not url or len(url) > 600:
        raise STCompatError("GitHub repository URL is required", 400, "invalid_github_url")
    if any(ord(ch) < 33 or ord(ch) > 126 for ch in url):
        raise STCompatError("GitHub URL contains invalid characters", 400, "invalid_github_url")
    prefix = "https://github.com/"
    if not url.startswith(prefix):
        raise STCompatError("only https://github.com/<owner>/<repo> links are supported", 400, "invalid_github_url")
    rest = url[len(prefix):]
    fragment = None
    if "#" in rest:
        rest, fragment = rest.split("#", 1)
        if not fragment or "#" in fragment:
            raise STCompatError("invalid GitHub URL fragment", 400, "invalid_github_url")
    if "?" in rest or "%" in rest or "\\" in rest:
        raise STCompatError("GitHub URL must not contain a query, credentials, or escapes", 400, "invalid_github_url")
    parts = rest.split("/")
    if len(parts) != 2:
        raise STCompatError("URL must point at a repository root: https://github.com/<owner>/<repo>", 400, "invalid_github_url")
    owner, repo = parts
    if repo.endswith(".git"):
        repo = repo[:-4]
    if not _NAME_RE.fullmatch(owner) or owner in (".", "..") or not _NAME_RE.fullmatch(repo) or repo in (".", ".."):
        raise STCompatError("invalid GitHub owner or repository name", 400, "invalid_github_url")
    requested = _validate_ref(ref)
    fragment_ref = _validate_ref(fragment) if fragment is not None else None
    if fragment_ref is not None:
        if requested is not None and requested != fragment_ref:
            raise STCompatError("ref conflicts with the URL fragment", 400, "invalid_ref")
        requested = fragment_ref
    return owner, repo, requested


def extension_id(owner: str, repo: str) -> str:
    def slug(value: str) -> str:
        cleaned = re.sub(r"[^a-z0-9]+", "-", value.lower()).strip("-")
        return cleaned or "x"
    base = f"st-{slug(owner)}-{slug(repo)}"
    if len(base) <= 50:
        return base
    suffix = hashlib.sha256(f"{owner}/{repo}".lower().encode("utf-8")).hexdigest()[:8]
    prefix = base[: 50 - len(suffix) - 1].rstrip("-")
    return f"{prefix}-{suffix}"


def _atomic_write_json(path: pathlib.Path, obj: Any, mode: int = 0o600) -> None:
    payload = json.dumps(obj, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode("utf-8")
    fd, tmp = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=str(path.parent))
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(payload)
            handle.flush()
            os.fsync(handle.fileno())
        try:
            os.chmod(tmp, mode)
        except OSError:
            pass
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


# ---------------------------------------------------------------------------
# GitHub client
# ---------------------------------------------------------------------------

class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _validate_upstream_url(url: str) -> str:
    try:
        parts = urllib.parse.urlsplit(url)
        port = parts.port
    except ValueError:
        raise STCompatError("GitHub returned an invalid redirect URL", 502, "github_bad_redirect")
    if (parts.scheme.lower() != "https" or parts.username is not None or parts.password is not None
            or (parts.hostname or "").lower() not in ALLOWED_DOWNLOAD_HOSTS or port not in (None, 443)):
        raise STCompatError("GitHub redirected to a host outside the download allowlist", 502, "github_bad_redirect")
    return url


class GitHubArchiveClient:
    """Fetches repository metadata and tarballs from fixed GitHub API endpoints only."""

    API_BASE = "https://api.github.com"

    def __init__(self, opener=None):
        self._opener = opener or urllib.request.build_opener(_NoRedirect())

    def _get(self, url: str, accept: str, max_bytes: int):
        current = _validate_upstream_url(url)
        for redirects in range(MAX_REDIRECTS + 1):
            request = urllib.request.Request(current, headers={
                "User-Agent": USER_AGENT, "Accept": accept, "X-GitHub-Api-Version": "2022-11-28",
            })
            try:
                response = self._opener.open(request, timeout=UPSTREAM_TIMEOUT)
            except urllib.error.HTTPError as exc:
                if exc.code in (301, 302, 303, 307, 308):
                    location = exc.headers.get("Location") if exc.headers else None
                    exc.close()
                    if not location or redirects >= MAX_REDIRECTS:
                        raise STCompatError("GitHub redirect was missing or too long", 502, "github_bad_redirect")
                    try:
                        current = _validate_upstream_url(urllib.parse.urljoin(current, location.strip()))
                    except STCompatError:
                        raise
                    except Exception:
                        raise STCompatError("GitHub returned an invalid redirect URL", 502, "github_bad_redirect")
                    continue
                status = exc.code
                exc.close()
                if status == 404:
                    raise STCompatError("GitHub repository or commit was not found", 404, "github_not_found")
                if status in (403, 429):
                    raise STCompatError("GitHub API refused the request (rate limit or access denied)", 502, "github_unavailable")
                raise STCompatError(f"GitHub returned HTTP {status}", 502, "github_unavailable")
            except STCompatError:
                raise
            except Exception as exc:
                raise STCompatError(f"could not reach GitHub: {type(exc).__name__}", 502, "github_unavailable")
            final_url = getattr(response, "geturl", lambda: current)() or current
            _validate_upstream_url(final_url)
            status = getattr(response, "status", None) or response.getcode()
            if status in (301, 302, 303, 307, 308):
                location = response.headers.get("Location") if response.headers else None
                response.close()
                if not location or redirects >= MAX_REDIRECTS:
                    raise STCompatError("GitHub redirect was missing or too long", 502, "github_bad_redirect")
                current = _validate_upstream_url(urllib.parse.urljoin(current, location.strip()))
                continue
            if status != 200:
                response.close()
                raise STCompatError(f"GitHub returned HTTP {status}", 502, "github_unavailable")
            try:
                length = int(response.headers.get("Content-Length") or "0")
            except (TypeError, ValueError):
                length = 0
            if length > max_bytes:
                response.close()
                raise STCompatError("GitHub response exceeds the size limit", 413, "archive_too_large" if max_bytes > UPSTREAM_JSON_BYTES else "github_response_too_large")
            chunks: list[bytes] = []
            total = 0
            try:
                while True:
                    chunk = response.read(64 * 1024)
                    if not chunk:
                        break
                    total += len(chunk)
                    if total > max_bytes:
                        response.close()
                        raise STCompatError("GitHub response exceeds the size limit", 413, "archive_too_large" if max_bytes > UPSTREAM_JSON_BYTES else "github_response_too_large")
                    chunks.append(chunk)
            except STCompatError:
                raise
            except Exception as exc:
                response.close()
                raise STCompatError(f"GitHub download failed: {type(exc).__name__}", 502, "github_unavailable")
            finally:
                try:
                    response.close()
                except Exception:
                    pass
            return b"".join(chunks)
        raise STCompatError("too many redirects from GitHub", 502, "github_bad_redirect")

    def resolve(self, url: str, ref: str | None = None) -> dict:
        owner, repo, requested = parse_github_source(url, ref)
        if requested is None:
            endpoint = f"{self.API_BASE}/repos/{owner}/{repo}/commits/HEAD"
        else:
            endpoint = f"{self.API_BASE}/repos/{owner}/{repo}/commits/{urllib.parse.quote(requested, safe='')}"
        raw = self._get(endpoint, "application/vnd.github+json", UPSTREAM_JSON_BYTES)
        try:
            data = json.loads(raw.decode("utf-8"))
        except Exception:
            raise STCompatError("GitHub returned invalid commit metadata", 502, "github_resolve_failed")
        commit = data.get("sha") if isinstance(data, dict) else None
        if not isinstance(commit, str) or not _COMMIT_RE.fullmatch(commit):
            raise STCompatError("GitHub commit metadata has no valid commit SHA", 502, "github_resolve_failed")
        return {
            "sourceUrl": f"https://github.com/{owner}/{repo}", "owner": owner, "repo": repo,
            "requestedRef": requested or "HEAD", "commit": commit.lower(),
        }

    def download(self, meta: dict) -> bytes:
        owner, repo = meta.get("owner"), meta.get("repo")
        commit = meta.get("commit")
        if not isinstance(owner, str) or not _NAME_RE.fullmatch(owner) or not isinstance(repo, str) or not _NAME_RE.fullmatch(repo):
            raise STCompatError("invalid GitHub repository metadata", 502, "github_download_failed")
        if not isinstance(commit, str) or not _COMMIT_RE.fullmatch(commit):
            raise STCompatError("invalid GitHub commit metadata", 502, "github_download_failed")
        endpoint = f"{self.API_BASE}/repos/{owner}/{repo}/tarball/{commit}"
        # GitHub's tarball endpoint rejects application/octet-stream with HTTP 415; it redirects to codeload for JSON media types.
        return self._get(endpoint, "application/vnd.github+json", MAX_ARCHIVE_BYTES)


# ---------------------------------------------------------------------------
# JavaScript import scanner
# ---------------------------------------------------------------------------

def _decode_js_string(raw: str) -> str:
    out: list[str] = []
    i = 0
    simple = {"n": "\n", "r": "\r", "t": "\t", "b": "\b", "f": "\f", "v": "\v", "0": "\0"}
    while i < len(raw):
        ch = raw[i]
        if ch != "\\":
            out.append(ch)
            i += 1
            continue
        i += 1
        if i >= len(raw):
            break
        esc = raw[i]
        i += 1
        if esc in ("\n", "\r"):
            if esc == "\r" and i < len(raw) and raw[i] == "\n":
                i += 1
            continue
        if esc in simple:
            out.append(simple[esc])
        elif esc == "x" and re.fullmatch(r"[0-9a-fA-F]{2}", raw[i:i + 2]):
            out.append(chr(int(raw[i:i + 2], 16)))
            i += 2
        elif esc == "u":
            if i < len(raw) and raw[i] == "{":
                end = raw.find("}", i + 1)
                digits = raw[i + 1:end] if end != -1 else ""
                if re.fullmatch(r"[0-9a-fA-F]{1,6}", digits) and int(digits, 16) <= 0x10FFFF:
                    out.append(chr(int(digits, 16)))
                    i = end + 1
                else:
                    out.append("u")
            elif re.fullmatch(r"[0-9a-fA-F]{4}", raw[i:i + 4]):
                out.append(chr(int(raw[i:i + 4], 16)))
                i += 4
            else:
                out.append("u")
        else:
            out.append(esc)
    return "".join(out)


def _js_module_specifiers(source: str, *, with_tokens: bool = False, with_details: bool = False):
    """Tokenize enough JavaScript to reliably extract literal import/export specifiers.

    with_tokens also returns the token stream so compatibility warnings can ignore comments; with_details
    returns import records (specifier, static/dynamic form and imported names) for virtual-module checks.
    """
    tokens: list[tuple[str, str]] = []
    n = len(source)
    i = 0
    regex_after_keywords = {"return", "throw", "case", "delete", "void", "typeof", "instanceof", "in", "of", "new", "yield", "await", "else", "do"}
    regex_after_punct = set("([{:;,=!?&|+-*%^~<>")

    def skip_string(pos: int) -> tuple[int, str]:
        quote = source[pos]
        start = pos + 1
        j = start
        while j < n:
            c = source[j]
            if c == "\\":
                j += 2
                continue
            if c == quote:
                return j + 1, source[start:j]
            if c in "\r\n":
                return j, source[start:j]
            j += 1
        return n, source[start:n]

    def skip_template(pos: int) -> int:
        j = pos + 1
        while j < n:
            c = source[j]
            if c == "\\":
                j += 2
                continue
            if c == "`":
                return j + 1
            if c == "$" and j + 1 < n and source[j + 1] == "{":
                j += 2
                depth = 1
                while j < n and depth > 0:
                    d = source[j]
                    if d in "'\"":
                        j, _ = skip_string(j)
                        continue
                    if d == "`":
                        j = skip_template(j)
                        continue
                    if d == "/" and j + 1 < n and source[j + 1] == "/":
                        end = source.find("\n", j + 2)
                        j = n if end == -1 else end + 1
                        continue
                    if d == "/" and j + 1 < n and source[j + 1] == "*":
                        end = source.find("*/", j + 2)
                        j = n if end == -1 else end + 2
                        continue
                    if d == "{":
                        depth += 1
                    elif d == "}":
                        depth -= 1
                    j += 1
                continue
            j += 1
        return n

    while i < n:
        ch = source[i]
        if ch.isspace():
            i += 1
            continue
        if ch == "/" and i + 1 < n and source[i + 1] == "/":
            end = source.find("\n", i + 2)
            i = n if end == -1 else end + 1
            continue
        if ch == "/" and i + 1 < n and source[i + 1] == "*":
            end = source.find("*/", i + 2)
            i = n if end == -1 else end + 2
            continue
        if ch in "'\"":
            i, raw = skip_string(i)
            tokens.append(("str", _decode_js_string(raw)))
            continue
        if ch == "`":
            i = skip_template(i)
            tokens.append(("template", ""))
            continue
        if ch == "/":
            prev = tokens[-1] if tokens else None
            is_regex = prev is None or (prev[0] == "punct" and prev[1] in regex_after_punct) or (prev[0] == "id" and prev[1] in regex_after_keywords)
            if is_regex:
                j = i + 1
                in_class = False
                while j < n:
                    d = source[j]
                    if d == "\\":
                        j += 2
                        continue
                    if d == "[":
                        in_class = True
                    elif d == "]":
                        in_class = False
                    elif d == "/" and not in_class:
                        j += 1
                        while j < n and (source[j].isalpha() or source[j] == "$"):
                            j += 1
                        break
                    elif d in "\r\n":
                        break
                    j += 1
                i = j
                tokens.append(("regex", ""))
                continue
        if ch.isalpha() or ch in "_$":
            j = i + 1
            while j < n and (source[j].isalnum() or source[j] in "_$"):
                j += 1
            tokens.append(("id", source[i:j]))
            i = j
            continue
        if ch.isdigit():
            j = i + 1
            while j < n and (source[j].isalnum() or source[j] in "._"):
                j += 1
            tokens.append(("num", source[i:j]))
            i = j
            continue
        tokens.append(("punct", ch))
        i += 1

    imports: list[dict[str, Any]] = []
    stop_words = {"import", "export", "const", "let", "var", "function", "class", "return", "if", "for", "while", "switch", "try"}

    def named_bindings(opening: int) -> list[str]:
        names: list[str] = []
        depth = 0
        probe = opening
        while probe < min(len(tokens), opening + 240):
            pk, pv = tokens[probe]
            if pk == "punct" and pv == "{":
                depth += 1
            elif pk == "punct" and pv == "}":
                depth -= 1
                if depth == 0:
                    break
            elif depth > 0 and pk in ("id", "str"):
                if pk == "id" and pv == "as":
                    probe += 1
                    continue
                previous = tokens[probe - 1] if probe else None
                if not (previous is not None and previous[0] == "id" and previous[1] == "as"):
                    names.append(pv)
            probe += 1
        return names

    for idx, (kind, value) in enumerate(tokens):
        if kind != "id" or value not in ("import", "export"):
            continue
        prev = tokens[idx - 1] if idx else None
        if prev is not None and prev[0] == "punct" and prev[1] in (".", ":"):
            continue
        nxt = tokens[idx + 1] if idx + 1 < len(tokens) else None
        if nxt is None:
            continue
        imported: list[str] | None = None
        form = ""
        if value == "import":
            if nxt[0] == "str":
                imports.append({"specifier": nxt[1], "kind": "side-effect", "imported": []})
                continue
            if nxt == ("punct", "("):
                arg = tokens[idx + 2] if idx + 2 < len(tokens) else None
                if arg is not None and arg[0] == "str":
                    imports.append({"specifier": arg[1], "kind": "dynamic", "imported": None})
                continue
            if nxt[0] == "punct" and nxt[1] not in ("{", "*"):
                continue
            if nxt == ("punct", "{"):
                imported = named_bindings(idx + 1)
                form = "named"
            elif nxt == ("punct", "*"):
                form = "namespace"
            else:
                form = "default"
        else:
            if nxt[0] != "punct" or nxt[1] not in ("*", "{"):
                continue
            form = "re-export"
            if nxt == ("punct", "{"):
                imported = named_bindings(idx + 1)
        found = False
        for probe in range(idx + 2, min(idx + 242, len(tokens))):
            pk, pv = tokens[probe]
            if pk == "punct" and pv == ";":
                break
            if pk == "id" and pv == "from" and probe + 1 < len(tokens) and tokens[probe + 1][0] == "str":
                imports.append({"specifier": tokens[probe + 1][1], "kind": form, "imported": imported})
                found = True
                break
            if pk == "id" and pv in stop_words and probe > idx + 2:
                break
        if found:
            continue
    specifiers = [item["specifier"] for item in imports]
    if with_details:
        return imports, tokens
    if with_tokens:
        return specifiers, tokens
    return specifiers


def _is_summaryception_source(owner: Any, repo: Any) -> bool:
    return str(owner or "").casefold() == SUMMARYCEPTION_ADAPTER["owner"] and str(repo or "").casefold() == SUMMARYCEPTION_ADAPTER["repo"]


def _summaryception_adapter(commit: Any, version: Any) -> dict | None:
    """Return the explicit adapter metadata only for the audited commit and manifest version."""
    if commit == SUMMARYCEPTION_ADAPTER["commit"] and version == SUMMARYCEPTION_ADAPTER["version"]:
        return {
            "profile": SUMMARYCEPTION_ADAPTER["profile"],
            "mode": SUMMARYCEPTION_ADAPTER["mode"],
            "label": SUMMARYCEPTION_ADAPTER["label"],
            "upstreamCommit": SUMMARYCEPTION_ADAPTER["commit"],
            "upstreamVersion": SUMMARYCEPTION_ADAPTER["version"],
            "capabilities": dict(SUMMARYCEPTION_ADAPTER["capabilities"]),
            "note": "Experimental UI-only adapter for this exact upstream commit. The settings panel loads, but summary generation, prompt injection, model connections, regex rewriting and memory persistence are not supported or enabled.",
        }
    return None


def _summaryception_adapter_for_record(record: dict) -> dict | None:
    source = record.get("source") or {}
    if not _is_summaryception_source(source.get("owner"), source.get("repo")):
        return None
    return _summaryception_adapter(source.get("commit"), record.get("version"))


def _is_topinfobar_source(owner: Any, repo: Any) -> bool:
    return str(owner or "").casefold() == TOPINFO_ADAPTER["owner"] and str(repo or "").casefold() == TOPINFO_ADAPTER["repo"]


def _topinfobar_adapter(commit: Any, version: Any) -> dict | None:
    if commit == TOPINFO_ADAPTER["commit"] and version == TOPINFO_ADAPTER["version"]:
        return {
            "profile": TOPINFO_ADAPTER["profile"],
            "mode": TOPINFO_ADAPTER["mode"],
            "label": TOPINFO_ADAPTER["label"],
            "upstreamCommit": TOPINFO_ADAPTER["commit"],
            "upstreamVersion": TOPINFO_ADAPTER["version"],
            "capabilities": dict(TOPINFO_ADAPTER["capabilities"]),
            "note": "Experimental first-party adapter for this exact TopInfoBar commit. It renders the official top bar in the sandbox; its sidebar lists/switches/new-chats real ITavern sessions through a narrow host RPC and search highlights a read-only mirror of the active chat. Rename/delete/close/chat-manager/connection-profile controls are visibly unsupported and disabled.",
        }
    return None


def _topinfobar_adapter_for_record(record: dict) -> dict | None:
    source = record.get("source") or {}
    if not _is_topinfobar_source(source.get("owner"), source.get("repo")):
        return None
    return _topinfobar_adapter(source.get("commit"), record.get("version"))


def _virtual_module_target(current: str, decoded: str, virtual_modules: dict[str, frozenset[str]] | None = None) -> str | None:
    """Return the allowlisted ST virtual module a relative import resolves to at runtime, if any."""
    if not decoded or decoded.startswith("/"):
        return None
    modules = ST_VIRTUAL_MODULES if virtual_modules is None else virtual_modules
    base = posixpath.join("/st-extensions/__compat_analyzer__", posixpath.dirname(current))
    resolved = posixpath.normpath(posixpath.join(base, decoded))
    return resolved if resolved in modules else None


def scan_extension(root: pathlib.Path, entry: str, files: set[str], *, virtual_modules: dict[str, frozenset[str]] | None = None) -> dict:
    issues: list[dict] = []
    warnings: list[dict] = []
    seen_issues: set[tuple] = set()
    seen_warnings: set[tuple] = set()
    scanned: list[str] = []
    visited: set[str] = set()
    queue: list[str] = [entry]

    def add_issue(code: str, message: str, file: str | None = None) -> None:
        key = (code, message, file)
        if key not in seen_issues:
            seen_issues.add(key)
            item = {"code": code, "message": message}
            if file is not None:
                item["file"] = file
            issues.append(item)

    def add_warning(code: str, message: str, file: str | None = None) -> None:
        key = (code, message, file)
        if key not in seen_warnings:
            seen_warnings.add(key)
            item = {"code": code, "message": message}
            if file is not None:
                item["file"] = file
            warnings.append(item)

    while queue:
        current = queue.pop(0)
        if current in visited or current not in files:
            continue
        if current != entry and posixpath.splitext(current)[1].lower() not in (".js", ".mjs"):
            visited.add(current)
            continue
        visited.add(current)
        scanned.append(current)
        try:
            source = (root / current).read_text(encoding="utf-8-sig")
        except (UnicodeDecodeError, OSError):
            add_issue("unreadable-module", "Module could not be decoded as UTF-8 text.", current)
            continue
        imports, tokens = _js_module_specifiers(source, with_details=True)
        # Runtime hazards the static import graph cannot see; warnings never block installation.
        # Token-kind checks keep comments from producing false warnings.
        if any(kind == "id" and value == "localStorage" for kind, value in tokens):
            add_warning("opaque-origin-localstorage",
                        "References localStorage; in the sandbox it resolves to a bounded, non-persistent in-memory fallback, not the browser's real Web Storage, so stored values are lost on reload and are not shared with SillyTavern.",
                        current)
        if any(kind == "str" and "/scripts/extensions/" in value for kind, value in tokens):
            add_warning("st-absolute-asset-path",
                        "Hard-codes an absolute SillyTavern /scripts/extensions/ asset path; compatibility mode only resolves /scripts/extensions/third-party/<source repo>/<file> to the same installed extension (other files are served under /st-extensions/<id>/), so other absolute ST assets remain unavailable.",
                        current)
        for item in imports:
            specifier = item["specifier"]
            if re.match(r"^https?://", specifier, re.IGNORECASE):
                add_warning("external-module", f"External module import is not scanned or bundled: {specifier}", current)
                continue
            if specifier.startswith("/"):
                add_issue("host-internal-import", f"Host-internal absolute import is not allowed: {specifier}", current)
                continue
            is_relative = specifier in (".", "..") or specifier.startswith(("./", "../"))
            if not is_relative:
                add_issue("bare-module-import", f"Bare module import requires npm/bundling and is not available: {specifier}", current)
                continue
            path_part = re.split(r"[?#]", specifier, maxsplit=1)[0]
            decoded = urllib.parse.unquote(path_part)
            if not decoded or "\x00" in decoded or "\\" in decoded:
                add_issue("missing-relative-import", f"Invalid relative import: {specifier}", current)
                continue
            virtual_path = _virtual_module_target(current, decoded, virtual_modules)
            if virtual_path is not None:
                allowed = (ST_VIRTUAL_MODULES if virtual_modules is None else virtual_modules)[virtual_path]
                exported = ", ".join(sorted(allowed))
                if item.get("kind") != "named" or item.get("imported") is None:
                    add_issue("unsupported-virtual-import",
                              f"SillyTavern virtual module {virtual_path} supports only named imports of: {exported}.",
                              current)
                    continue
                unsupported = sorted({name for name in item["imported"] if name not in allowed})
                if unsupported:
                    add_issue("unsupported-virtual-import",
                              f"SillyTavern virtual module {virtual_path} does not provide {', '.join(unsupported)}; supported named exports: {exported}.",
                              current)
                    continue
                add_warning("st-virtual-module-shim",
                            f"Uses an ITavern-authored virtual-module shim for {virtual_path} exporting only: {exported}. This is not general SillyTavern module emulation.",
                            current)
                continue
            resolved = posixpath.normpath(posixpath.join(posixpath.dirname(current), decoded))
            if resolved == ".." or resolved.startswith("../") or resolved.startswith("/"):
                add_issue("host-internal-import", f"Import resolves outside the extension directory: {specifier}", current)
                continue
            local = resolved if resolved in files else (resolved + ".js" if resolved + ".js" in files else None)
            if local is None:
                add_issue("missing-relative-import", f"Relative import does not exist in the extension: {specifier}", current)
                continue
            if local not in visited and posixpath.splitext(local)[1].lower() in (".js", ".mjs"):
                queue.append(local)

    return {
        "level": "blocked" if issues else "ready",
        "issues": issues,
        "warnings": warnings,
        "scannedFiles": scanned,
    }


# ---------------------------------------------------------------------------
# Manifest, archive, receipts
# ---------------------------------------------------------------------------

def _string_list(manifest: dict, key: str) -> list[str]:
    value = manifest.get(key, [])
    if value is None:
        return []
    if not isinstance(value, list) or len(value) > 50:
        raise STCompatError(f"manifest {key} must be an array of at most 50 strings", 400, "invalid_manifest")
    result: list[str] = []
    for item in value:
        if not isinstance(item, str) or not item or len(item) > 100 or any(ord(ch) < 32 for ch in item):
            raise STCompatError(f"manifest {key} must contain non-empty strings (max 100 chars)", 400, "invalid_manifest")
        if item not in result:
            result.append(item)
    return result


def _normalize_manifest(raw: dict, repo: str, files: set[str]) -> dict:
    def optional_text(key: str, limit: int, default: str = "") -> str:
        value = raw.get(key, default)
        if value is None:
            return default
        if not isinstance(value, str) or len(value) > limit or any(ord(ch) < 32 and ch not in "\t\n\r" for ch in value):
            raise STCompatError(f"manifest {key} must be a string of at most {limit} characters", 400, "invalid_manifest")
        return value.strip()

    js = raw.get("js")
    if not isinstance(js, str) or not js:
        raise STCompatError("manifest js entry is required", 400, "invalid_manifest")
    js = _safe_rel_path(js, code="invalid_manifest")
    if js not in files:
        raise STCompatError(f"manifest js entry does not exist: {js}", 400, "invalid_manifest")
    css_raw = raw.get("css")
    css = None
    if css_raw not in (None, ""):
        css = _safe_rel_path(css_raw, code="invalid_manifest") if isinstance(css_raw, str) else None
        if css is None:
            raise STCompatError("manifest css must be a safe relative path string", 400, "invalid_manifest")
        if css not in files:
            raise STCompatError(f"manifest css entry does not exist: {css}", 400, "invalid_manifest")

    display_name = optional_text("display_name", 120) or repo
    version = optional_text("version", 64) or "0.0.0"
    author = optional_text("author", 120)
    description = optional_text("description", 2000)
    home_page = raw.get("homePage", raw.get("homepage", ""))
    if home_page is None:
        home_page = ""
    if not isinstance(home_page, str) or len(home_page) > 512 or any(ord(ch) < 32 for ch in home_page):
        raise STCompatError("manifest homePage must be a string of at most 512 characters", 400, "invalid_manifest")
    loading_order = raw.get("loading_order", 100)
    if isinstance(loading_order, bool) or not isinstance(loading_order, int):
        raise STCompatError("manifest loading_order must be an integer", 400, "invalid_manifest")
    minimum_client_version = optional_text("minimum_client_version", 64) or None
    generate_interceptor = optional_text("generate_interceptor", 120) or None
    hooks = raw.get("hooks", {})
    if hooks is not None and not isinstance(hooks, dict):
        raise STCompatError("manifest hooks must be an object when present", 400, "invalid_manifest")
    return {
        "display_name": display_name, "js": js, "css": css, "version": version, "author": author,
        "description": description, "homePage": home_page.strip(), "loading_order": loading_order,
        "requires": _string_list(raw, "requires"), "optional": _string_list(raw, "optional"),
        "dependencies": _string_list(raw, "dependencies"), "minimum_client_version": minimum_client_version,
        "generate_interceptor": generate_interceptor,
    }


def _extract_archive(archive: bytes, repo: str, commit: str, extensions_dir: pathlib.Path, owner: str = "") -> tuple[pathlib.Path, list[dict]]:
    staging = pathlib.Path(tempfile.mkdtemp(prefix=".staging-", dir=str(extensions_dir)))
    files: list[dict] = []
    top: str | None = None
    # Legacy codeload tarballs use "<Owner>-<Repo>-<short-sha>"; also accept "<Repo>-<short-sha>".
    short = commit[:7].lower()
    allowed_tops = {f"{repo}-{short}".lower(), f"{owner}-{repo}-{short}".lower()}
    entries = 0
    total = 0
    declared_total = 0
    seen: set[str] = set()
    dirs: set[str] = set()
    file_folded: set[str] = set()
    try:
        try:
            tar = tarfile.open(fileobj=io.BytesIO(archive), mode="r|gz")
        except (tarfile.TarError, OSError, EOFError) as exc:
            raise STCompatError(f"invalid tar.gz archive: {exc}", 400, "invalid_archive")
        with tar:
            for member in tar:
                entries += 1
                if entries > MAX_ARCHIVE_ENTRIES:
                    raise STCompatError("archive contains too many entries", 413, "archive_too_many_entries")
                if not (member.isreg() or member.isdir()):
                    raise STCompatError("archive may contain only regular files and directories", 400, "archive_disallowed_entry")
                raw_name = member.name or ""
                is_dir = member.isdir()
                check_name = raw_name[:-1] if is_dir and raw_name.endswith("/") else raw_name
                if not check_name or "\x00" in check_name or "\\" in check_name or check_name.startswith("/") or re.match(r"^[A-Za-z]:", check_name):
                    raise STCompatError(f"unsafe archive entry: {raw_name!r}", 400, "invalid_archive_path")
                parts = check_name.split("/")
                if top is None:
                    top = parts[0]
                    if top.lower() not in allowed_tops:
                        raise STCompatError("archive entries must be under the GitHub tarball directory", 400, "invalid_archive_root")
                if parts[0] != top:
                    raise STCompatError("archive contains entries outside the single top-level directory", 400, "invalid_archive_root")
                if len(parts) == 1:
                    if not is_dir:
                        raise STCompatError("archive top-level entry must be a directory", 400, "invalid_archive_root")
                    if check_name != top:
                        raise STCompatError("invalid archive root", 400, "invalid_archive_root")
                    continue
                rel = _safe_rel_path("/".join(parts[1:]), code="invalid_archive_path")
                folded = rel.casefold()
                if folded in seen:
                    raise STCompatError(f"duplicate archive entry: {rel}", 400, "duplicate_archive_entry")
                seen.add(folded)
                ancestors = rel.split("/")[:-1]
                prefix_parts: list[str] = []
                for ancestor in ancestors:
                    prefix_parts.append(ancestor)
                    ancestor_key = "/".join(prefix_parts).casefold()
                    if ancestor_key in file_folded:
                        raise STCompatError("archive has a file/directory path conflict", 400, "invalid_archive_path")
                    dirs.add(ancestor_key)
                if is_dir:
                    if folded in file_folded:
                        raise STCompatError("archive has a file/directory path conflict", 400, "invalid_archive_path")
                    dirs.add(folded)
                    (staging / rel).mkdir(parents=True, exist_ok=True)
                    continue
                if folded in dirs:
                    raise STCompatError("archive has a file/directory path conflict", 400, "invalid_archive_path")
                if len(files) >= MAX_FILES:
                    raise STCompatError("archive contains too many files", 413, "archive_too_many_files")
                if member.size < 0 or member.size > MAX_FILE_BYTES:
                    raise STCompatError(f"archive file exceeds the per-file size limit: {rel}", 413, "archive_file_too_large")
                declared_total += member.size
                if declared_total > MAX_UNCOMPRESSED_BYTES:
                    raise STCompatError("archive exceeds the total uncompressed size limit", 413, "archive_too_large")
                source = tar.extractfile(member)
                if source is None:
                    raise STCompatError(f"archive file could not be read: {rel}", 400, "invalid_archive")
                target = staging / rel
                target.parent.mkdir(parents=True, exist_ok=True)
                digest = hashlib.sha256()
                written = 0
                with source, open(target, "xb") as out:
                    while True:
                        chunk = source.read(64 * 1024)
                        if not chunk:
                            break
                        written += len(chunk)
                        total += len(chunk)
                        if written > MAX_FILE_BYTES:
                            raise STCompatError(f"archive file exceeds the per-file size limit: {rel}", 413, "archive_file_too_large")
                        if total > MAX_UNCOMPRESSED_BYTES:
                            raise STCompatError("archive exceeds the total uncompressed size limit", 413, "archive_too_large")
                        out.write(chunk)
                        digest.update(chunk)
                file_folded.add(folded)
                files.append({"path": rel, "size": written, "sha256": digest.hexdigest()})
        if top is None or not files:
            raise STCompatError("archive contains no files", 400, "invalid_archive")
        # A regular file may not also be used as a directory prefix.
        file_paths = {item["path"].casefold() for item in files}
        for rel in file_paths:
            ancestors = rel.split("/")[:-1]
            for depth in range(1, len(ancestors) + 1):
                if "/".join(ancestors[:depth]) in file_paths:
                    raise STCompatError("archive has a file/directory path conflict", 400, "invalid_archive_path")
        return staging, sorted(files, key=lambda item: item["path"])
    except STCompatError:
        shutil.rmtree(staging, ignore_errors=True)
        raise
    except (tarfile.TarError, OSError, EOFError, ValueError):
        shutil.rmtree(staging, ignore_errors=True)
        raise STCompatError("invalid or corrupted tar.gz archive", 400, "invalid_archive")


def _package_warnings(files: list[dict], staging: pathlib.Path) -> list[dict]:
    if not any(item["path"] == "package.json" for item in files):
        return []
    try:
        raw = (staging / "package.json").read_bytes()
        if len(raw) > MAX_MANIFEST_BYTES:
            return [{"code": "package-json-invalid", "message": "package.json was ignored because it is too large.", "file": "package.json"}]
        data = json.loads(raw.decode("utf-8-sig"))
    except Exception:
        return [{"code": "package-json-invalid", "message": "package.json could not be parsed; it is not used for installation.", "file": "package.json"}]
    if isinstance(data, dict) and data.get("dependencies"):
        return [{"code": "npm-deps-not-installed", "message": "package.json declares npm dependencies. npm is never run and dependencies are not installed; bare module imports will be blocked.", "file": "package.json"}]
    return []


def _json_size(value: Any) -> int:
    try:
        return len(json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode("utf-8"))
    except (TypeError, ValueError, UnicodeEncodeError):
        return -1


def _read_template(name: str) -> str:
    return (pathlib.Path(__file__).resolve().parent / "st_compat_assets" / name).read_text(encoding="utf-8")


class STCompatManager:
    def __init__(self, data_dir: str | os.PathLike, client: Any = None):
        self._data_dir = pathlib.Path(data_dir)
        self._extensions_dir = self._data_dir / "st-extensions"
        self._registry_path = self._data_dir / "st-compat.json"
        self._client = client or GitHubArchiveClient()
        self._lock = threading.RLock()
        self._loaded = False
        self._records: dict[str, dict] = {}
        self._integrity: dict[str, list[str]] = {}

    # ---- persistence ----

    def _ensure_loaded(self) -> None:
        if self._loaded:
            return
        items: dict[str, dict] = {}
        if self._registry_path.exists():
            try:
                data = json.loads(self._registry_path.read_text(encoding="utf-8"))
            except Exception:
                raise STCompatError("ST compatibility registry is unreadable or corrupt", 500, "compat_registry_corrupt")
            if not isinstance(data, dict) or data.get("version") != REGISTRY_VERSION or not isinstance(data.get("items"), dict):
                raise STCompatError("ST compatibility registry has an unsupported format", 500, "compat_registry_corrupt")
            for item_id, record in data["items"].items():
                if not isinstance(item_id, str) or not ID_RE.fullmatch(item_id) or not isinstance(record, dict) or record.get("id") != item_id:
                    raise STCompatError("ST compatibility registry contains an invalid record", 500, "compat_registry_corrupt")
                manifest = record.get("manifest")
                compat = record.get("compatibility")
                if not isinstance(manifest, dict) or not isinstance(compat, dict) or not isinstance(record.get("files"), list):
                    raise STCompatError("ST compatibility registry contains an incomplete record", 500, "compat_registry_corrupt")
                if not isinstance(record.get("settings"), dict):
                    record["settings"] = {}
                items[item_id] = record
        self._records = items
        self._integrity = {item_id: self._check_files(record) for item_id, record in items.items()}
        self._loaded = True

    def _save_records(self, records: dict[str, dict]) -> None:
        _atomic_write_json(self._registry_path, {"version": REGISTRY_VERSION, "items": records}, mode=0o600)

    def _install_dir(self, item_id: str) -> pathlib.Path:
        return self._extensions_dir / item_id

    def _check_files(self, record: dict) -> list[str]:
        problems: list[str] = []
        root = self._install_dir(record["id"])
        for item in record.get("files", []):
            rel = item.get("path") if isinstance(item, dict) else None
            try:
                rel = _safe_rel_path(rel, code="compat_integrity_failed")
            except STCompatError:
                problems.append("invalid manifest path")
                continue
            target = root.joinpath(*rel.split("/"))
            try:
                if target.is_symlink() or not target.is_file():
                    problems.append(f"missing file: {rel}")
                    continue
                data = target.read_bytes()
            except OSError:
                problems.append(f"unreadable file: {rel}")
                continue
            if len(data) != item.get("size") or hashlib.sha256(data).hexdigest() != item.get("sha256"):
                problems.append(f"modified file: {rel}")
        return problems

    # ---- compatibility/view helpers ----

    def _effective_compatibility(self, record: dict, records: dict[str, dict], visiting: set[str] | None = None) -> dict:
        base = record.get("compatibility") or {"level": "ready", "issues": [], "warnings": [], "scannedFiles": []}
        issues = [dict(item) for item in base.get("issues", [])]
        visiting = set() if visiting is None else set(visiting)
        visiting.add(record["id"])
        problems = self._integrity.get(record["id"], [])
        if problems:
            issues.append({"code": "installed-files-modified", "message": "Installed files failed integrity verification: " + "; ".join(problems[:3])})
        for dep in record.get("manifest", {}).get("dependencies", []):
            target = records.get(dep)
            if target is None:
                issues.append({"code": "missing-extension-dependency", "message": f"Required extension dependency is not installed: {dep}"})
            elif not target.get("enabled"):
                issues.append({"code": "extension-dependency-disabled", "message": f"Required extension dependency is installed but disabled: {dep}"})
            elif dep in visiting:
                issues.append({"code": "extension-dependency-cycle", "message": f"Extension dependency cycle detected at: {dep}"})
            else:
                dep_eff = self._effective_compatibility(target, records, visiting)
                if dep_eff["level"] == "blocked":
                    issues.append({"code": "extension-dependency-blocked", "message": f"Required extension dependency is not ready: {dep}"})
        return {
            "level": "blocked" if issues else "ready",
            "issues": issues,
            "warnings": copy.deepcopy(base.get("warnings", [])),
            "scannedFiles": list(base.get("scannedFiles", [])),
            "adapter": copy.deepcopy(base.get("adapter")),
        }

    def _public(self, record: dict, records: dict[str, dict] | None = None) -> dict:
        records = records if records is not None else self._records
        compat = self._effective_compatibility(record, records)
        manifest = copy.deepcopy(record.get("manifest", {}))
        return {
            "id": record["id"], "name": record.get("name", record["id"]), "version": record.get("version", "0.0.0"),
            "author": record.get("author", ""), "description": record.get("description", ""), "homepage": record.get("homepage", ""),
            "enabled": bool(record.get("enabled")), "installedAt": record.get("installedAt"),
            "source": copy.deepcopy(record.get("source", {})), "manifest": manifest, "compatibility": compat,
            "size": int(record.get("size", 0)), "fileCount": len(record.get("files", [])),
            "settingsBytes": max(0, _json_size(record.get("settings", {}))),
            "lastRun": copy.deepcopy(record.get("lastRun")),
        }

    def _require(self, item_id: Any) -> dict:
        if not isinstance(item_id, str) or not ID_RE.fullmatch(item_id):
            raise STCompatError("ST compatibility extension not found", 404, "compat_not_found")
        record = self._records.get(item_id)
        if record is None:
            raise STCompatError("ST compatibility extension not found", 404, "compat_not_found")
        return record

    def _commit(self, records: dict[str, dict]) -> None:
        self._save_records(records)
        self._records = records

    # ---- public API ----

    def state(self) -> dict:
        with self._lock:
            self._ensure_loaded()
            items = [self._public(self._records[item_id]) for item_id in sorted(self._records)]
            return {
                "items": items,
                "runtime": {"mode": "sandboxed-compat", "apiLevel": API_LEVEL, "note": _RUNTIME_NOTE},
                "limits": {
                    "maxArchiveBytes": MAX_ARCHIVE_BYTES, "maxArchiveEntries": MAX_ARCHIVE_ENTRIES,
                    "maxUncompressedBytes": MAX_UNCOMPRESSED_BYTES, "maxFileBytes": MAX_FILE_BYTES,
                    "maxFiles": MAX_FILES, "maxSettingsBytes": MAX_SETTINGS_BYTES, "maxRefLength": MAX_REF_LENGTH,
                    "upstreamTimeoutSeconds": UPSTREAM_TIMEOUT,
                },
            }

    def install_github(self, url: str, ref: str | None = None) -> dict:
        owner, repo, requested = parse_github_source(url, ref)
        item_id = extension_id(owner, repo)
        canonical = f"https://github.com/{owner}/{repo}"
        client = self._client
        try:
            resolved = client.resolve(canonical, requested)
        except STCompatError:
            raise
        except Exception as exc:
            raise STCompatError(f"could not resolve GitHub commit: {type(exc).__name__}", 502, "github_resolve_failed")
        commit = resolved.get("commit") if isinstance(resolved, dict) else None
        if not isinstance(commit, str) or not _COMMIT_RE.fullmatch(commit):
            raise STCompatError("GitHub commit metadata has no valid commit SHA", 502, "github_resolve_failed")
        commit = commit.lower()
        meta = {"sourceUrl": canonical, "url": canonical, "owner": owner, "repo": repo, "requestedRef": requested or "HEAD", "commit": commit}
        try:
            archive = client.download(meta)
        except STCompatError:
            raise
        except Exception as exc:
            raise STCompatError(f"could not download GitHub archive: {type(exc).__name__}", 502, "github_download_failed")
        if not isinstance(archive, (bytes, bytearray, memoryview)):
            raise STCompatError("GitHub archive download returned invalid data", 502, "github_download_failed")
        archive = bytes(archive)
        if not archive:
            raise STCompatError("GitHub archive is empty", 400, "invalid_archive")
        if len(archive) > MAX_ARCHIVE_BYTES:
            raise STCompatError("archive exceeds the 25 MiB compressed size limit", 413, "archive_too_large")
        meta["archiveSha256"] = hashlib.sha256(archive).hexdigest()
        meta["archiveBytes"] = len(archive)

        with self._lock:
            self._ensure_loaded()
            self._extensions_dir.mkdir(parents=True, exist_ok=True)
        staging: pathlib.Path | None = None
        try:
            staging, files = _extract_archive(archive, repo, commit, self._extensions_dir, owner)
            file_set = {item["path"] for item in files}
            manifest_info = next((item for item in files if item["path"] == "manifest.json"), None)
            if manifest_info is None:
                raise STCompatError("manifest.json is required at the repository root", 400, "invalid_manifest")
            if manifest_info["size"] > MAX_MANIFEST_BYTES:
                raise STCompatError("manifest.json exceeds the 1 MiB limit", 413, "invalid_manifest")
            try:
                raw_manifest = json.loads((staging / "manifest.json").read_text(encoding="utf-8-sig"))
            except Exception as exc:
                raise STCompatError(f"manifest.json is not valid JSON: {type(exc).__name__}", 400, "invalid_manifest")
            if not isinstance(raw_manifest, dict):
                raise STCompatError("manifest.json must contain a JSON object", 400, "invalid_manifest")
            manifest = _normalize_manifest(raw_manifest, repo, file_set)
            topinfo_adapter = _topinfobar_adapter(commit, manifest["version"]) if _is_topinfobar_source(owner, repo) else None
            compat = scan_extension(staging, manifest["js"], file_set, virtual_modules=TOPINFO_VIRTUAL_MODULES if topinfo_adapter is not None else None)
            if manifest["requires"]:
                issues = list(compat["issues"])
                issues.insert(0, {"code": "extras-requires", "message": "SillyTavern extras requirements are not supported: " + ", ".join(manifest["requires"])})
                compat = {**compat, "level": "blocked", "issues": issues}
            if manifest["minimum_client_version"]:
                compat["warnings"].append({"code": "st-version-dependent", "message": f"Declared minimum SillyTavern client version {manifest['minimum_client_version']} is not enforced by the compatibility sandbox."})
            if manifest["generate_interceptor"]:
                compat["warnings"].append({"code": "generate-interceptor-not-bridged", "message": "manifest generate_interceptor hooks are not bridged in this compatibility mode."})
            compat["warnings"].extend(_package_warnings(files, staging))
            if _is_topinfobar_source(owner, repo):
                if topinfo_adapter is not None:
                    compat["adapter"] = topinfo_adapter
                    compat["warnings"].append({
                        "code": "adapter-topinfobar-experimental",
                        "message": "Experimental TopInfoBar chat-actions adapter (topinfobar-chat-actions): the official bar renders in the sandbox. Its sidebar/new-chat actions use a strict host RPC for ITavern sessions and search highlights a read-only chat mirror. Rename, delete, close, chat-manager and connection-profile controls are disabled and labelled unsupported; no host fetch/filesystem/API-key access is provided.",
                    })
                else:
                    issues = list(compat["issues"])
                    issues.insert(0, {
                        "code": "adapter-unsupported-version",
                        "message": f"TopInfoBar is only adapted for the audited upstream commit {TOPINFO_ADAPTER['commit']} (v{TOPINFO_ADAPTER['version']}); this commit or manifest version is not verified and stays blocked.",
                    })
                    compat = {**compat, "level": "blocked", "issues": issues, "adapter": None}
            if _is_summaryception_source(owner, repo):
                adapter = _summaryception_adapter(commit, manifest["version"])
                if adapter is not None:
                    compat["adapter"] = adapter
                    compat["warnings"].append({
                        "code": "adapter-experimental-ui-only",
                        "message": "Experimental UI-only adapter (summaryception-ui-only): only the official settings panel is loaded. Summary generation, prompt injection, model connections, regex rewriting and memory persistence are disabled; do not enter API keys. Other upstream versions remain blocked.",
                    })
                else:
                    issues = list(compat["issues"])
                    issues.insert(0, {
                        "code": "adapter-unsupported-version",
                        "message": f"Summaryception is only adapted for the audited upstream commit {SUMMARYCEPTION_ADAPTER['commit']} (v{SUMMARYCEPTION_ADAPTER['version']}); this commit or manifest version is not verified and stays blocked.",
                    })
                    compat = {**compat, "level": "blocked", "issues": issues, "adapter": None}
            candidate = {
                "id": item_id, "name": manifest["display_name"], "version": manifest["version"], "author": manifest["author"],
                "description": manifest["description"], "homepage": manifest["homePage"], "enabled": False,
                "installedAt": None, "source": meta, "manifest": manifest, "compatibility": compat,
                "files": files, "size": sum(item["size"] for item in files), "settings": {}, "lastRun": None,
            }
            with self._lock:
                self._ensure_loaded()
                records = self._records
                existing = records.get(item_id)
                candidate["installedAt"] = _now_iso()
                candidate["settings"] = copy.deepcopy(existing.get("settings", {})) if isinstance(existing, dict) and isinstance(existing.get("settings"), dict) else {}
                trial = dict(records)
                trial[item_id] = candidate
                effective = self._effective_compatibility(candidate, trial)
                was_enabled = bool(existing.get("enabled")) if isinstance(existing, dict) else True
                candidate["enabled"] = was_enabled and effective["level"] == "ready"
                install_dir = self._install_dir(item_id)
                backup: pathlib.Path | None = None
                swapped = False
                try:
                    if install_dir.exists() or install_dir.is_symlink():
                        backup = self._extensions_dir / f".backup-{item_id}-{uuid.uuid4().hex}"
                        os.replace(install_dir, backup)
                    os.replace(staging, install_dir)
                    staging = None
                    swapped = True
                    self._save_records(trial)
                except BaseException:
                    try:
                        if swapped and install_dir.exists():
                            shutil.rmtree(install_dir, ignore_errors=True)
                        if backup is not None and backup.exists() and not install_dir.exists():
                            os.replace(backup, install_dir)
                    except OSError:
                        _log("failed to roll back ST compatibility install files")
                    raise
                self._records = trial
                self._integrity[item_id] = self._check_files(candidate)
                if backup is not None:
                    shutil.rmtree(backup, ignore_errors=True)
                return self._public(candidate)
        finally:
            if staging is not None:
                shutil.rmtree(staging, ignore_errors=True)

    def enable(self, item_id: str) -> dict:
        with self._lock:
            self._ensure_loaded()
            record = self._require(item_id)
            self._integrity[item_id] = self._check_files(record)
            compat = self._effective_compatibility(record, self._records)
            if compat["level"] == "blocked":
                raise STCompatError("extension cannot be enabled: compatibility checks failed", 409, "compat_blocked", issues=compat["issues"])
            if record.get("enabled"):
                return self._public(record)
            updated = copy.deepcopy(record)
            updated["enabled"] = True
            records = dict(self._records)
            records[item_id] = updated
            self._commit(records)
            return self._public(updated)

    def disable(self, item_id: str) -> dict:
        with self._lock:
            self._ensure_loaded()
            record = self._require(item_id)
            if not record.get("enabled"):
                return self._public(record)
            updated = copy.deepcopy(record)
            updated["enabled"] = False
            records = dict(self._records)
            records[item_id] = updated
            self._commit(records)
            return self._public(updated)

    def uninstall(self, item_id: str) -> dict:
        with self._lock:
            self._ensure_loaded()
            record = self._require(item_id)
            records = dict(self._records)
            del records[item_id]
            install_dir = self._install_dir(item_id)
            backup: pathlib.Path | None = None
            moved = False
            try:
                if install_dir.exists() or install_dir.is_symlink():
                    backup = self._extensions_dir / f".deleted-{item_id}-{uuid.uuid4().hex}"
                    os.replace(install_dir, backup)
                    moved = True
                self._save_records(records)
            except BaseException:
                try:
                    if moved and backup is not None and backup.exists() and not install_dir.exists():
                        os.replace(backup, install_dir)
                except OSError:
                    _log("failed to restore ST compatibility files after uninstall error")
                raise
            self._records = records
            self._integrity.pop(item_id, None)
            try:
                if backup is not None:
                    if backup.is_symlink() or backup.is_file():
                        backup.unlink()
                    else:
                        shutil.rmtree(backup, ignore_errors=True)
            except OSError:
                _log("failed to delete ST compatibility backup directory")
            return {"removed": True, "id": item_id}

    def get_settings(self, item_id: str) -> dict:
        with self._lock:
            self._ensure_loaded()
            record = self._require(item_id)
            return {"id": item_id, "settings": copy.deepcopy(record.get("settings", {}))}

    def save_settings(self, item_id: str, settings: Any) -> dict:
        if not isinstance(settings, dict):
            raise STCompatError("settings must be a JSON object", 400, "invalid_settings")
        try:
            encoded = json.dumps(settings, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode("utf-8")
            canonical = json.loads(encoded.decode("utf-8"))
        except (TypeError, ValueError, UnicodeError, RecursionError):
            raise STCompatError("settings must be JSON-serializable", 400, "invalid_settings")
        if len(encoded) > MAX_SETTINGS_BYTES:
            raise STCompatError("settings exceed the 512 KiB limit", 413, "settings_too_large")
        with self._lock:
            self._ensure_loaded()
            record = self._require(item_id)
            updated = copy.deepcopy(record)
            updated["settings"] = canonical
            records = dict(self._records)
            records[item_id] = updated
            self._commit(records)
            return {"id": item_id, "settings": copy.deepcopy(canonical)}

    def record_runtime(self, item_id: str, report: Any) -> dict:
        if not isinstance(report, dict):
            raise STCompatError("runtime report must be a JSON object", 400, "invalid_runtime_report")
        level = report.get("level")
        message = report.get("message")
        if level not in ("info", "error") or not isinstance(message, str):
            raise STCompatError("runtime report requires level 'info' or 'error' and a string message", 400, "invalid_runtime_report")
        with self._lock:
            self._ensure_loaded()
            record = self._require(item_id)
            updated = copy.deepcopy(record)
            updated["lastRun"] = {"level": level, "message": message[:500], "at": _now_iso()}
            records = dict(self._records)
            records[item_id] = updated
            self._commit(records)
            return self._public(updated)

    def read_asset(self, item_id: str, rel: str) -> tuple[bytes, str]:
        with self._lock:
            self._ensure_loaded()
            record = self._require(item_id)
            if not record.get("enabled"):
                raise STCompatError("ST compatibility extension is disabled", 403, "compat_disabled")
            if not isinstance(rel, str) or not rel or "\x00" in rel or "\\" in rel or rel.startswith("/"):
                raise STCompatError("asset not found", 404, "compat_asset_not_found")
            commit = record.get("source", {}).get("commit", "")
            adapter = _summaryception_adapter_for_record(record)
            topinfo_adapter = _topinfobar_adapter_for_record(record)
            if rel == "__compat__/frame.html":
                html_template = _read_template("frame.html")
                bridge_url = f"/st-extensions/{item_id}/__compat__/bridge.js?v={commit}"
                adapter_head = ""
                if adapter is not None:
                    # The official bundle probes two absolute regex-engine URLs. Keep those probes inside this scoped
                    # adapter by mapping them to a static first-party stub (which deliberately exports no engine API).
                    stub_url = f"/st-extensions/{item_id}/__compat__/adapter/summaryception-regex-stub.js?v={commit}"
                    import_map = {"imports": {"/regex/engine.js": stub_url, "/scripts/extensions/regex/engine.js": stub_url}}
                    serialized = json.dumps(import_map, ensure_ascii=True, separators=(",", ":")).replace("</", "<\\/")
                    adapter_head = '<script type="importmap">' + serialized + "</script>"
                elif topinfo_adapter is not None:
                    # Only this audited TopInfoBar frame gets profile-scoped virtual helpers mapped to first-party adapters.
                    imports = {path: f"/st-extensions/{item_id}/__compat__/adapter/topinfobar/{path.lstrip('/')}?v={commit}" for path in TOPINFO_VIRTUAL_TEMPLATES}
                    serialized = json.dumps({"imports": imports}, ensure_ascii=True, separators=(",", ":")).replace("</", "<\\/")
                    adapter_head = '<script type="importmap">' + serialized + "</script>"
                body = (html_template.replace("__DISPLAY_NAME__", html.escape(str(record.get("name", item_id)), quote=True))
                        .replace("__EXTENSION_ID__", html.escape(item_id, quote=True))
                        .replace("__BRIDGE_URL__", html.escape(bridge_url, quote=True))
                        .replace("__ADAPTER_HEAD__", adapter_head))
                return body.encode("utf-8"), "text/html; charset=utf-8"
            if rel == "__compat__/bridge.js":
                entry = record["manifest"]["js"]
                entry_url = f"/st-extensions/{item_id}/{urllib.parse.quote(entry, safe='/')}?v={commit}"
                css_entry = record["manifest"].get("css")
                style_url = f"/st-extensions/{item_id}/{urllib.parse.quote(css_entry, safe='/')}?v={commit}" if css_entry else None
                if adapter is not None:
                    adapter_profile = adapter["profile"]
                    adapter_url = f"/st-extensions/{item_id}/__compat__/adapter/summaryception-ui-only.js?v={commit}"
                elif topinfo_adapter is not None:
                    adapter_profile = topinfo_adapter["profile"]
                    adapter_url = f"/st-extensions/{item_id}/__compat__/adapter/topinfobar-chat-actions.js?v={commit}"
                else:
                    adapter_profile = None
                    adapter_url = None
                script = _read_template("bridge.js")
                script = script.replace("__EXTENSION_ID__", json.dumps(item_id, ensure_ascii=True))
                script = script.replace("__ENTRY_URL__", json.dumps(entry_url, ensure_ascii=True))
                script = script.replace("__STYLE_URL__", json.dumps(style_url, ensure_ascii=True))
                script = script.replace("__ADAPTER_PROFILE__", json.dumps(adapter_profile, ensure_ascii=True))
                script = script.replace("__ADAPTER_URL__", json.dumps(adapter_url, ensure_ascii=True))
                return script.encode("utf-8"), "text/javascript; charset=utf-8"
            if adapter is not None and rel in ("__compat__/adapter/summaryception-ui-only.js", "__compat__/adapter/summaryception-regex-stub.js"):
                template = SUMMARYCEPTION_ADAPTER_TEMPLATE if rel.endswith("ui-only.js") else SUMMARYCEPTION_REGEX_STUB_TEMPLATE
                return _read_template(template).encode("utf-8"), "text/javascript; charset=utf-8"
            if topinfo_adapter is not None:
                if rel == "__compat__/adapter/topinfobar-chat-actions.js":
                    return _read_template(TOPINFO_ADAPTER_TEMPLATE).encode("utf-8"), "text/javascript; charset=utf-8"
                prefix = "__compat__/adapter/topinfobar/"
                if rel.startswith(prefix):
                    name = rel[len(prefix):]
                    for virtual_path, template in TOPINFO_VIRTUAL_TEMPLATES.items():
                        if name == virtual_path.lstrip("/"):
                            return _read_template(template).encode("utf-8"), "text/javascript; charset=utf-8"
            if rel == "__compat__" or rel.startswith("__compat__/"):
                raise STCompatError("asset not found", 404, "compat_asset_not_found")
            try:
                safe = _safe_rel_path(rel, code="compat_asset_not_found")
            except STCompatError:
                raise STCompatError("asset not found", 404, "compat_asset_not_found")
            entry = next((item for item in record.get("files", []) if item.get("path") == safe), None)
            if entry is None:
                raise STCompatError("asset not found", 404, "compat_asset_not_found")
            root = self._install_dir(item_id)
            target = root.joinpath(*safe.split("/"))
            try:
                root_real = root.resolve(strict=True)
                target_real = target.resolve(strict=True)
                target_real.relative_to(root_real)
                if target.is_symlink() or not target.is_file():
                    raise ValueError
                data = target.read_bytes()
            except (OSError, ValueError):
                raise STCompatError("asset not found", 404, "compat_asset_not_found")
            if len(data) != entry.get("size") or hashlib.sha256(data).hexdigest() != entry.get("sha256"):
                raise STCompatError("asset failed integrity verification", 409, "compat_integrity_failed")
            ctype = _MIME.get(posixpath.splitext(safe)[1].lower(), "application/octet-stream")
            return data, ctype

    def read_virtual_module(self, path: str) -> tuple[bytes, str]:
        """Serve one of the fixed ITavern-authored ST virtual-module shims by exact root path."""
        template = _VIRTUAL_MODULE_TEMPLATES.get(path)
        if template is None:
            raise STCompatError("asset not found", 404, "compat_asset_not_found")
        return _read_template(template).encode("utf-8"), "text/javascript; charset=utf-8"

    def read_third_party_asset(self, rest: str) -> tuple[bytes, str]:
        """Resolve SillyTavern's absolute third-party asset path to the same installed, verified extension.

        ``rest`` is ``<repo>/<relative file>`` from ``/scripts/extensions/third-party/``. The first segment must
        uniquely match the GitHub source repo recorded at install time; files are then served through read_asset's
        enabled check, allow-list, path confinement and integrity verification. No other host path is mapped.
        """
        if not isinstance(rest, str) or not rest or "\x00" in rest or "\\" in rest:
            raise STCompatError("asset not found", 404, "compat_asset_not_found")
        folder, separator, rel = rest.partition("/")
        if not separator or not folder or not rel or folder in (".", "..") or rel == "__compat__" or rel.startswith("__compat__/"):
            raise STCompatError("asset not found", 404, "compat_asset_not_found")
        with self._lock:
            self._ensure_loaded()
            matches = [
                item_id for item_id, record in self._records.items()
                if str((record.get("source") or {}).get("repo") or "").casefold() == folder.casefold()
            ]
        if len(matches) != 1:
            raise STCompatError("asset not found", 404, "compat_asset_not_found")
        return self.read_asset(matches[0], rel)
