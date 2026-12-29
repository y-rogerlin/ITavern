#!/usr/bin/env python3
"""ITavern normalized backend: REST resources + SSE proxy, Python/SQLite only."""
from __future__ import annotations

import argparse
import json
import mimetypes
import os
import pathlib
import re
import socket
import ssl
import sys
import time
import traceback
from email.parser import BytesParser
from email.policy import default as email_policy
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit, parse_qs

ROOT = pathlib.Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
from server import auth as legacy_auth, upstream
from backend import native_auth as native_auth_mode
from backend import card_regex_store, card_script_grants, card_stage_bundle, card_stage_gateway, card_stage_generation, card_stage_generation_http, card_widget_runtime
from backend.database.repo import Repo, backfill_character_regexes
from backend.services import importer as import_service
from backend.services import model_runtime as mr
from backend.chat_media import ChatMediaError, ChatMediaManager
from backend.chat_orchestrator import ChatToolOrchestrator
from backend.chat_options import ChatOptionsError, generate_options
from backend.security import redact_urls_in_text
from backend.plugins import MAX_INSTALL_JSON_BYTES, MAX_PACKAGE_BYTES, PluginError, PluginManager, decode_base64_package
from backend.st_compat import ST_THIRD_PARTY_ASSET_PREFIX, ST_VIRTUAL_MODULES, STCompatError, STCompatManager
from backend.summaryception_adapter import API_BASE as SUMMARY_ADAPTER_API_BASE, SummaryceptionAdapter

REPO = Repo(os.environ.get("LIN_TAVERN_DATA_DIR") or None)
CHAT_MEDIA: ChatMediaManager | None = None
CHAT_ORCHESTRATOR: ChatToolOrchestrator | None = None
STAGE = None
PLUGIN_MANAGER: PluginManager | None = None
ST_COMPAT_MANAGER: STCompatManager | None = None
SUMMARY_ADAPTER: SummaryceptionAdapter | None = None
ST_COMPAT_API_PREFIX = "/api/st-compat/"
ST_COMPAT_ASSET_PREFIX = "/st-extensions/"
SITE_DIR = pathlib.Path(os.environ.get("LIN_TAVERN_SITE") or (ROOT / "dist")).resolve()
AUTH = legacy_auth.AuthGate(
    enabled=os.environ.get("LIN_TAVERN_AUTH_REQUIRED", "0") == "1",
    auth_file=os.environ.get("LIN_TAVERN_AUTH_FILE") or str(ROOT / "auth.json"),
    login_page=os.environ.get("LIN_TAVERN_LOGIN_PAGE") or str(ROOT / "deploy" / "login.html"),
    session_ttl=int(os.environ.get("LIN_TAVERN_SESSION_TTL", str(7 * 24 * 3600)) or 7 * 24 * 3600),
)
PING = "\u4e00"
APP_VERSION = "1.16.0"


def _character_regex_payload(character_id: str) -> dict:
    """Compact, log-safe regex trust state for one character (rule content is never returned)."""
    cid = str(character_id)
    with REPO.db() as conn:
        backfill_character_regexes(conn, cid)
        state = card_regex_store.get_trust(conn, cid)
        masked = card_regex_store.list_rules(conn, cid, mask=True)
        # Full executable rules are released only for an effectively trusted character.
        effective_rules = card_regex_store.list_rules(conn, cid, mask=False) if state.get("trusted") else []
    enabled = [r for r in masked if not r.get("disabled")]
    prompt_only = [r for r in enabled if r.get("prompt_only")]
    ordinary = [r for r in enabled if not r.get("prompt_only") and not r.get("markdown_only")]
    display_only = [r for r in enabled if r.get("markdown_only") and not r.get("prompt_only")]
    both = [r for r in enabled if r.get("markdown_only") and r.get("prompt_only")]
    counts = {
        "total": len(masked),
        "enabled": len(enabled),
        "promptOnly": len(prompt_only),
        "ordinary": len(ordinary),
        "displayOnly": len(display_only),
        "displayAndPrompt": len(both),
        "promptCapable": len(prompt_only) + len(ordinary),
    }
    current = state.get("current_fingerprint")
    executable = [{
        "id": r["id"], "name": r["name"], "findRegex": r["find_regex"], "replaceString": r["replace_string"],
        "trimStrings": list(r["trim_strings"]), "placement": list(r["placement"]),
        "markdownOnly": bool(r["markdown_only"]), "promptOnly": bool(r["prompt_only"]),
        "runOnEdit": bool(r["run_on_edit"]), "minDepth": r["min_depth"], "maxDepth": r["max_depth"],
        "disabled": bool(r["disabled"]), "position": r["position"], "source": r["source"],
    } for r in effective_rules]
    return {
        "characterId": cid,
        # Trusted: full executable rules (camelCase, ready for normalizeRegexRules); untrusted: masked summaries only.
        "rules": executable if state.get("trusted") else masked,
        "effectiveRules": executable,
        "count": len(masked),
        "counts": counts,
        "trusted": bool(state.get("trusted")),
        "effective": bool(state.get("effective")),
        "fingerprint": current,
        "currentFingerprint": current,
        "trustedFingerprint": state.get("fingerprint") if state.get("trusted") else None,
        "scope": state.get("scope"),
        "reason": state.get("reason"),
        "trustedAt": state.get("trusted_at"),
        "revokedAt": state.get("revoked_at"),
        "status": {
            "trusted": bool(state.get("trusted")),
            "effective": bool(state.get("effective")),
            "reason": state.get("reason"),
            "fingerprint": current,
            "trustedFingerprint": state.get("fingerprint") if state.get("trusted") else None,
            "trustedAt": state.get("trusted_at"),
            "revokedAt": state.get("revoked_at"),
            "rulesCount": state.get("rules_count"),
            "counts": counts,
        },
    }


def _json_bytes(obj) -> bytes:
    return json.dumps(obj, ensure_ascii=False).encode("utf-8")


def _flag(value) -> bool:
    if isinstance(value, bool):
        return value
    return str(value or "").strip().lower() in ("1", "true", "yes", "on")


class Handler(BaseHTTPRequestHandler):
    server_version = "ITavernNormalized/0.7"
    protocol_version = "HTTP/1.0"

    def log_message(self, fmt, *args):
        line = fmt % args
        gate = getattr(getattr(self, "server", None), "native_auth", None)
        if gate is not None:
            line = gate.redact(line)
        sys.stdout.write("[itavern] %s %s\n" % (self.address_string(), line))
        sys.stdout.flush()

    # ---------- plumbing ----------
    def _send(self, status: int, body: bytes | str, ctype: str = "application/octet-stream", extra: dict | None = None):
        if isinstance(body, str):
            body = body.encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        if not extra or "Cache-Control" not in extra:
            self.send_header("Cache-Control", "no-store, max-age=0")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Frame-Options", "SAMEORIGIN")
        self.send_header("Permissions-Policy", "camera=(), microphone=(self), geolocation=()")
        if getattr(self.server, "tls_enabled", False):
            self.send_header("Strict-Transport-Security", "max-age=31536000; includeSubDomains")
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _json(self, status: int, obj, extra: dict | None = None):
        self._send(status, _json_bytes(obj), "application/json; charset=utf-8", extra)

    def _error(self, status: int, message: str, **extra):
        payload = {"error": message}
        payload.update({k: v for k, v in extra.items() if v is not None})
        self._json(status, payload)

    # legacy server.auth.AuthGate calls handler._error_json on 401/404 paths
    def _error_json(self, status: int, message: str, **extra):
        self._error(status, message, **extra)

    def _stage_unavailable(self):
        state = PLUGIN_MANAGER.stage_gate_state() if PLUGIN_MANAGER is not None else "not_installed"
        if state == "disabled":
            status, reason = 503, "stage plugin is disabled"
        elif state == "unavailable":
            status, reason = 503, "stage plugin is unavailable"
        else:
            status, reason = 404, "stage plugin is not installed"
        self._error(status, f"plugin_not_installed: {reason}", code="plugin_not_installed", plugin="stage", pluginState=state)

    def _stage_protocol(self):
        return PLUGIN_MANAGER.protocol_version if PLUGIN_MANAGER is not None else None

    def _read_body(self, limit: int = 80 * 1024 * 1024) -> bytes:
        try:
            length = int(self.headers.get("Content-Length") or "0")
        except ValueError:
            length = 0
        if length < 0:
            length = 0
        if length > limit:
            raise ValueError("request body exceeds limit")
        return self.rfile.read(length) if length else b""

    def _json_body(self, limit: int = 20 * 1024 * 1024):
        raw = self._read_body(limit)
        if not raw:
            return {}
        try:
            decoded = json.loads(raw.decode("utf-8"))
        except Exception as exc:
            raise ValueError(f"invalid JSON: {exc}")
        if not isinstance(decoded, dict):
            raise ValueError("request body must be a JSON object")
        return decoded

    def _multipart(self, limit: int = 200 * 1024 * 1024):
        ctype = self.headers.get("Content-Type", "")
        if not ctype.lower().startswith("multipart/form-data"):
            raise ValueError("multipart/form-data is required")
        body = self._read_body(limit)
        msg = BytesParser(policy=email_policy).parsebytes(b"Content-Type: " + ctype.encode("utf-8", "replace") + b"\r\nMIME-Version: 1.0\r\n\r\n" + body)
        if not msg.is_multipart():
            raise ValueError("invalid multipart body")
        files = []
        for part in msg.iter_parts():
            filename = part.get_filename()
            if not filename:
                continue
            data = part.get_payload(decode=True)
            if data is None:
                continue
            files.append((pathlib.Path(filename).name, data, part.get_content_type() or "application/octet-stream"))
        if not files:
            raise ValueError("no files uploaded")
        if len(files) > 40:
            raise ValueError("at most 40 files per upload")
        return files

    def _serve_static(self, path: str):
        if path == "/":
            path = "/index.html"
        rel = path.lstrip("/")
        target = (SITE_DIR / rel).resolve()
        try:
            target.relative_to(SITE_DIR)
        except ValueError:
            self._send(403, "Forbidden", "text/plain; charset=utf-8")
            return
        if not target.is_file():
            self._send(404, "Not found", "text/plain; charset=utf-8")
            return
        ctype = mimetypes.guess_type(str(target))[0] or "application/octet-stream"
        if target.suffix == ".js": ctype = "text/javascript; charset=utf-8"
        elif target.suffix == ".css": ctype = "text/css; charset=utf-8"
        elif target.suffix == ".html": ctype = "text/html; charset=utf-8"
        elif target.suffix == ".woff2": ctype = "font/woff2"
        elif target.suffix == ".svg": ctype = "image/svg+xml; charset=utf-8"
        self._send(200, target.read_bytes(), ctype)

    def _serve_plugin_asset(self, path: str):
        manager = PLUGIN_MANAGER
        asset = manager.read_asset(path[len("/plugin-assets/"):]) if manager is not None else None
        if not asset:
            self._error(404, "plugin asset not found", code="plugin_asset_not_found")
            return
        data, ctype = asset
        self._send(200, data, ctype)

    # ---------- SillyTavern compatibility sandbox ----------
    def _st_compat(self) -> STCompatManager:
        manager = ST_COMPAT_MANAGER
        if manager is None:
            raise STCompatError("ST compatibility manager is not available", 503, "compat_manager_unavailable")
        return manager

    def _serve_st_compat_asset(self, path: str):
        manager = self._st_compat()
        from urllib.parse import unquote
        if path in ST_VIRTUAL_MODULES:
            data, ctype = manager.read_virtual_module(path)
        elif path.startswith(ST_THIRD_PARTY_ASSET_PREFIX):
            data, ctype = manager.read_third_party_asset(unquote(path[len(ST_THIRD_PARTY_ASSET_PREFIX):]))
        else:
            rest = path[len(ST_COMPAT_ASSET_PREFIX):]
            raw_id, _, raw_rel = rest.partition("/")
            item_id = unquote(raw_id)
            rel = unquote(raw_rel)
            data, ctype = manager.read_asset(item_id, rel)
        self._send(200, data, ctype, {
            "Access-Control-Allow-Origin": "*",
            "Content-Security-Policy": "sandbox allow-scripts; frame-ancestors 'self'",
            "Cache-Control": "no-store",
        })

    def _summary_adapter(self) -> SummaryceptionAdapter:
        adapter = SUMMARY_ADAPTER
        if adapter is None:
            raise STCompatError("Summaryception host adapter is not available", 503, "summary_adapter_unavailable")
        return adapter

    def _build_session_context(self, sid: str, author_note: str = "", exclude_message_id: str | None = None, continue_generation: bool = False) -> dict:
        context = REPO.build_context(sid, author_note, exclude_message_id, continue_generation)
        adapter = SUMMARY_ADAPTER
        return adapter.augment_context(context, sid) if adapter is not None else context

    def _maybe_schedule_summary(self, sid: str, message) -> None:
        adapter = SUMMARY_ADAPTER
        if adapter is None or not isinstance(message, dict) or message.get("role") != "assistant":
            return
        try:
            adapter.schedule_after_committed_message(sid, message)
        except Exception:
            # Summary memory is strictly auxiliary; it must never break message persistence or chat.
            traceback.print_exc()

    def _st_compat_get(self, path: str) -> bool:
        if path == SUMMARY_ADAPTER_API_BASE:
            query = parse_qs(urlsplit(self.path).query)
            sid = (query.get("sessionId") or [None])[0]
            self._json(200, self._summary_adapter().state(sid or None))
            return True
        if path == "/api/st-compat/extensions":
            self._json(200, self._st_compat().state())
            return True
        if not path.startswith(ST_COMPAT_API_PREFIX):
            return False
        manager = self._st_compat()
        m = re.fullmatch(r"/api/st-compat/extensions/([^/]+)/settings", path)
        if m:
            self._json(200, manager.get_settings(m.group(1)))
            return True
        self._error(404, "api not found")
        return True

    def _st_compat_save_settings(self, item_id: str, limit: int = 1024 * 1024):
        try:
            data = self._json_body(limit)
        except ValueError as exc:
            raise STCompatError(f"invalid settings request: {exc}", 400, "invalid_settings")
        if "settings" not in data or not isinstance(data.get("settings"), dict):
            raise STCompatError("request body must contain a settings object", 400, "invalid_settings")
        self._json(200, self._st_compat().save_settings(item_id, data["settings"]))

    def _route_st_compat_post(self, path: str) -> bool:
        if not path.startswith(ST_COMPAT_API_PREFIX):
            return False
        if path == SUMMARY_ADAPTER_API_BASE + "/settings":
            data = self._json_body(32 * 1024)
            sid = data.get("sessionId") if isinstance(data, dict) and isinstance(data.get("sessionId"), str) else None
            self._json(200, self._summary_adapter().update_settings(data, sid))
            return True
        if path == SUMMARY_ADAPTER_API_BASE + "/generate":
            data = self._json_body(16 * 1024)
            if not isinstance(data, dict):
                raise STCompatError("request body must be an object", 400, "invalid_summary_session")
            self._json(200, self._summary_adapter().generate(str(data.get("sessionId") or ""), message_id=str(data.get("messageId") or "") or None, trigger="manual"))
            return True
        if path == SUMMARY_ADAPTER_API_BASE + "/clear":
            data = self._json_body(16 * 1024)
            if not isinstance(data, dict):
                raise STCompatError("request body must be an object", 400, "invalid_summary_session")
            sid = data.get("sessionId")
            if sid is not None and not isinstance(sid, str):
                raise STCompatError("valid sessionId required", 400, "invalid_summary_session")
            self._json(200, self._summary_adapter().clear(sid or None))
            return True
        if path == "/api/st-compat/install-link":
            data = self._json_body(64 * 1024)
            if not isinstance(data.get("url"), str) or not data.get("url"):
                raise STCompatError("url is required", 400, "invalid_request")
            record = self._st_compat().install_github(data["url"], data.get("ref"))
            self._json(200, record)
            return True
        m = re.fullmatch(r"/api/st-compat/extensions/([^/]+)/(enable|disable|settings|report)", path)
        if m:
            manager = self._st_compat()
            item_id, action = m.group(1), m.group(2)
            if action == "enable":
                self._json(200, manager.enable(item_id))
            elif action == "disable":
                self._json(200, manager.disable(item_id))
            elif action == "settings":
                self._st_compat_save_settings(item_id)
            else:
                data = self._json_body(16 * 1024)
                self._json(200, manager.record_runtime(item_id, data))
            return True
        self._error(404, "api not found")
        return True

    def _route_st_compat_put(self, path: str):
        if not self._guard(is_api=True):
            return
        if path == "/api/card-scripts/settings":
            self._handle_card_script_settings(); return
        if not path.startswith(ST_COMPAT_API_PREFIX):
            self._error(404, "api not found")
            return
        m = re.fullmatch(r"/api/st-compat/extensions/([^/]+)/settings", path)
        if m:
            self._st_compat()
            self._st_compat_save_settings(m.group(1))
            return
        self._error(404, "api not found")

    def _route_st_compat_delete(self, path: str) -> bool:
        if not path.startswith(ST_COMPAT_API_PREFIX):
            return False
        manager = self._st_compat()
        m = re.fullmatch(r"/api/st-compat/extensions/([^/]+)", path)
        if m:
            self._json(200, manager.uninstall(m.group(1)))
            return True
        self._error(404, "api not found")
        return True

    # ---------- native-mode gate ----------
    def _drain_rejected_body(self, limit: int = 1024 * 1024) -> None:
        # Windows resets a socket closed with unread request bytes, which can hide the 401/404 response.
        try:
            length = int(self.headers.get("Content-Length") or "0")
        except (TypeError, ValueError):
            return
        if length <= 0 or length > limit:
            return
        remaining = length
        while remaining > 0:
            chunk = self.rfile.read(min(65536, remaining))
            if not chunk:
                break
            remaining -= len(chunk)

    def _native_preflight(self, path: str) -> bool:
        gate = getattr(self.server, "native_auth", None)
        if gate is None:
            return True
        if path == "/api/health":
            return True
        if not gate.authorized(self.headers):
            self._drain_rejected_body()
            self._error(401, "native authentication required", code="native_auth_required")
            return False
        if not path.startswith("/api/"):
            self._drain_rejected_body()
            self._error(404, "not found")
            return False
        return True

    def _guard(self, is_api: bool = False) -> bool:
        # In native mode every route has already passed _native_preflight; browser cookies/CSRF do not apply.
        if getattr(self.server, "native_auth", None) is not None:
            return True
        allowed = AUTH.guard(self, is_api=is_api)
        if not allowed:
            # Windows resets a loopback socket closed with unread request bytes, which can hide the 401/403 response.
            self._drain_rejected_body()
        return allowed

    # ---------- dispatch ----------
    def do_HEAD(self):
        self.do_GET()

    def do_GET(self):
        parsed = urlsplit(self.path)
        path = parsed.path
        if not self._native_preflight(path):
            return
        try:
            if path == "/api/health":
                native_gate = getattr(self.server, "native_auth", None)
                if native_gate is not None:
                    health_ok = native_gate.authorized(self.headers)
                else:
                    health_ok = not AUTH.enabled or AUTH.is_authenticated(self)
                if health_ok:
                    self._json(200, {"ok": True, "app": "itavern", "version": "1.16.0", "architecture": "normalized", "auth": "required" if AUTH.enabled else "disabled", "storage": REPO.stats(), "db": str(REPO.db_path)})
                else:
                    self._json(200, {"ok": True, "app": "itavern", "version": "1.16.0", "auth": "required"})
                return
            if path == "/login":
                AUTH.handle_login_get(self); return
            if path == "/logout":
                AUTH.handle_logout(self); return
            # Opaque-origin iframe modules cannot send the host session cookie or a same-origin header. These routes
            # serve only integrity-verified static files from an enabled installed extension; settings/API stay gated.
            if path.startswith(ST_COMPAT_ASSET_PREFIX) or path.startswith(ST_THIRD_PARTY_ASSET_PREFIX) or path in ST_VIRTUAL_MODULES:
                self._serve_st_compat_asset(path); return
            if not self._guard(is_api=path.startswith("/api/")):
                return
            if path == "/api/export":
                raw_flag = parse_qs(parsed.query).get("includeSecrets", ["0"])[0].strip().lower()
                self._json(200, REPO.export_state(include_secrets=raw_flag in ("1", "true", "yes"))); return
            if path == "/api/plugins":
                self._json(200, PLUGIN_MANAGER.state() if PLUGIN_MANAGER is not None else {"items": [], "available": []}); return
            if self._st_compat_get(path):
                return
            m = re.fullmatch(r"/api/plugins/package/([^/]+)", path)
            if m:
                if PLUGIN_MANAGER is None:
                    self._error(404, "plugin package not found", code="package_not_found"); return
                raw_package, package_entry = PLUGIN_MANAGER.download_package(m.group(1))
                safe_name = re.sub(r'[^A-Za-z0-9._-]', "_", package_entry["file"])
                self._send(200, raw_package, "application/zip", {"Content-Disposition": f'attachment; filename="{safe_name}"', "X-Content-SHA256": package_entry["sha256"]})
                return
            if path == "/api/stage" or path.startswith("/api/stage/"):
                if STAGE is None:
                    self._stage_unavailable(); return
            if path == "/api/bootstrap/progress":
                self._handle_bootstrap_progress(); return
            if path == "/api/bootstrap/lite" or (path == "/api/bootstrap" and _flag(parse_qs(parsed.query).get("lite", [""])[0])):
                data = REPO.bootstrap_lite()
                data["authRequired"] = AUTH.enabled
                data["version"] = APP_VERSION
                self._json(200, data); return
            if path == "/api/bootstrap":
                data = REPO.bootstrap()
                data["authRequired"] = AUTH.enabled
                data["version"] = APP_VERSION
                self._json(200, data); return
            if path == "/api/settings":
                self._json(200, REPO.get_settings()); return
            if path == "/api/card-scripts":
                with REPO.db() as conn:
                    state = card_script_grants.api_state(conn)
                self._json(200, state); return
            if path == "/api/card-stage/snapshot":
                self._handle_card_stage_snapshot(); return
            if path == "/api/card-stage/generation-binding":
                self._json(200, {"binding": self._card_stage_generation_service().binding_state()}, {"Cache-Control": "no-store, max-age=0", "Pragma": "no-cache"}); return
            if path == "/api/card-stage/generation-usage":
                query = parse_qs(parsed.query)
                character_id = (query.get("characterId") or query.get("character_id") or [None])[0]
                token = self.headers.get(card_stage_gateway.LEASE_HEADER) or ""
                try:
                    usage = self._card_stage_generation_service().generation_usage(character_id, raw_token=token)
                except card_stage_gateway.StageLeaseError as exc:
                    self._error(exc.status, exc.message, code=exc.code); return
                except card_stage_generation_http.CardStageGenerationError as exc:
                    self._error(exc.status, exc.message, code=exc.code, **exc.extra); return
                self._json(200, usage, {"Cache-Control": "no-store, max-age=0", "Pragma": "no-cache"}); return
            if path == "/api/card-stage/runtime-bundle":
                token = self.headers.get(card_stage_gateway.LEASE_HEADER) or ""
                try:
                    with REPO.db() as conn:
                        bundle = card_stage_bundle.get_runtime_bundle(conn, token)
                except card_stage_gateway.StageLeaseError as exc:
                    self._error(exc.status, exc.message, code=exc.code); return
                except card_stage_bundle.BundleError as exc:
                    self._error(exc.status, exc.message, code=exc.code); return
                self._json(200, bundle, {"Cache-Control": "no-store, max-age=0", "Pragma": "no-cache"}); return
            if path == "/api/stage/cast":
                self._json(200, STAGE.cast.snapshot() if STAGE else {"items": [], "counts": {}}); return
            if path == "/api/stage/cast/sources":
                self._json(200, STAGE.cast.sources() if STAGE else {"cards": {"total": 0, "active": 0}, "worldbooks": []}); return
            m = re.fullmatch(r"/api/stage/cast/cards/search", path)
            if m:
                q = parse_qs(parsed.query); raw_limit = q.get("limit", ["5"])[0]
                self._json(200, STAGE.cast.search_cards(q.get("q", [""])[0], int(raw_limit) if raw_limit.isdigit() else 5)); return
            m = re.fullmatch(r"/api/stage/cast/cards/([^/]+)", path)
            if m:
                self._json(200, STAGE.cast.card_detail(m.group(1))); return
            m = re.fullmatch(r"/api/stage/cast/worldbooks/([^/]+)/characters", path)
            if m:
                q = parse_qs(parsed.query); raw_offset = q.get("offset", ["0"])[0]; raw_limit = q.get("limit", ["12"])[0]
                self._json(200, STAGE.cast.list_worldbook_characters(m.group(1), q.get("q", [""])[0], int(raw_offset) if raw_offset.isdigit() else 0, int(raw_limit) if raw_limit.isdigit() else 12)); return
            if path == "/api/stage/sessions":
                self._json(200, {"items": STAGE.list_sessions() if STAGE else [], "protocol": self._stage_protocol()}); return
            m = re.fullmatch(r"/api/stage/sessions/([^/]+)/stream", path)
            if m:
                q = parse_qs(parsed.query)
                raw_after = q.get("after_seq", q.get("afterSeq", [self.headers.get("Last-Event-ID") or "0"]))[0]
                after = int(raw_after) if str(raw_after).isdigit() else 0
                self._handle_stage_stream(m.group(1), after); return
            m = re.fullmatch(r"/api/stage/sessions/([^/]+)/events", path)
            if m:
                q = parse_qs(parsed.query)
                raw_after = q.get("after_seq", q.get("afterSeq", ["0"]))[0]
                raw_limit = q.get("limit", ["200"])[0]
                self._json(200, STAGE.get_events(m.group(1), int(raw_after) if raw_after.isdigit() else 0, int(raw_limit) if raw_limit.isdigit() else 200)); return
            m = re.fullmatch(r"/api/stage/sessions/([^/]+)/state", path)
            if m:
                q = parse_qs(parsed.query)
                raw_at = q.get("at_seq", q.get("atSeq", [""]))[0]
                self._json(200, STAGE.get_state(m.group(1), int(raw_at) if raw_at.isdigit() else None)); return
            m = re.fullmatch(r"/api/stage/sessions/([^/]+)/pacing", path)
            if m:
                self._json(200, STAGE.get_pacing(m.group(1))); return
            m = re.fullmatch(r"/api/stage/sessions/([^/]+)/commands", path)
            if m:
                self._json(200, {"items": STAGE.get_commands(m.group(1))}); return
            m = re.fullmatch(r"/api/stage/sessions/([^/]+)/calls", path)
            if m:
                self._json(200, {"items": STAGE.get_calls(m.group(1))}); return
            m = re.fullmatch(r"/api/stage/sessions/([^/]+)/world", path)
            if m:
                q = parse_qs(parsed.query)
                raw_at = q.get("at_seq", q.get("atSeq", [""]))[0]
                self._json(200, STAGE.get_world(m.group(1), int(raw_at) if raw_at.isdigit() else None)); return
            m = re.fullmatch(r"/api/stage/sessions/([^/]+)/world/debug", path)
            if m:
                q = parse_qs(parsed.query)
                self._json(200, STAGE.get_world_debug(m.group(1), q.get("tick_id", [None])[0])); return
            m = re.fullmatch(r"/api/stage/sessions/([^/]+)/memories", path)
            if m:
                q = parse_qs(parsed.query)
                raw_limit = q.get("limit", ["200"])[0]
                self._json(200, STAGE.list_memories(m.group(1), memory_type=q.get("type", [None])[0], status=q.get("status", [None])[0], owner=q.get("owner", [None])[0], limit=int(raw_limit) if raw_limit.isdigit() else 200)); return
            m = re.fullmatch(r"/api/stage/sessions/([^/]+)/memory-graph", path)
            if m:
                q = parse_qs(parsed.query)
                try:
                    threshold = float(q.get("threshold", ["0.55"])[0])
                except (TypeError, ValueError):
                    threshold = 0.55
                raw_limit = q.get("limit", ["240"])[0]
                limit = int(raw_limit) if str(raw_limit).isdigit() else 240
                self._json(200, STAGE.get_memory_graph(m.group(1), threshold=threshold, limit=limit)); return
            m = re.fullmatch(r"/api/stage/sessions/([^/]+)/background", path)
            if m:
                bg = STAGE.background_content(m.group(1)) if STAGE else None
                if not bg: self._error(404, "story background not found"); return
                self._send(200, bg["data"], bg["mime"], {"Cache-Control": "private, max-age=31536000, immutable", "ETag": '"' + bg["version"] + '"', "Content-Disposition": "inline", "Content-Security-Policy": "default-src 'none'; sandbox"}); return
            m = re.fullmatch(r"/api/stage/sessions/([^/]+)/media/([^/]+)/content", path)
            if m:
                asset = STAGE.media_content(m.group(1), m.group(2)) if STAGE else None
                if not asset: self._error(404, "media asset content not found"); return
                blob, mime, filename = asset
                safe_mime = mime if (mime.startswith("image/") and mime in ("image/png", "image/jpeg", "image/webp", "image/gif") or mime.startswith("audio/") or mime.startswith("text/plain")) else "application/octet-stream"
                self._send(200, blob, safe_mime, {"Content-Disposition": f'inline; filename="{filename}"', "Content-Security-Policy": "default-src 'none'; sandbox"}); return
            m = re.fullmatch(r"/api/stage/sessions/([^/]+)/media", path)
            if m:
                q = parse_qs(parsed.query)
                self._json(200, STAGE.list_media(m.group(1), kind=q.get("kind", [None])[0])); return
            m = re.fullmatch(r"/api/stage/sessions/([^/]+)/archive", path)
            if m:
                self._json(200, STAGE.export_archive(m.group(1))); return
            m = re.fullmatch(r"/api/stage/sessions/([^/]+)/costs", path)
            if m:
                self._json(200, STAGE.cost_summary(m.group(1))); return
            if path == "/api/stage/costs":
                q = parse_qs(parsed.query)
                self._json(200, STAGE.cost_summary(q.get("sessionId", [None])[0])); return
            if path == "/api/stage/maintenance":
                self._json(200, {"worker": STAGE.maintenance_status()} if STAGE else {"worker": {"running": False}}); return
            m = re.fullmatch(r"/api/stage/sessions/([^/]+)", path)
            if m:
                s = STAGE.get_session(m.group(1)) if STAGE else None
                if not s: self._error(404, "stage session not found")
                else: self._json(200, s)
                return
            if path.startswith("/api/stage/"):
                self._error(404, "stage api not found"); return
            if path == "/api/characters":
                self._json(200, {"items": REPO.list_characters()}); return
            if path == "/api/books":
                self._json(200, {"items": REPO.list_books()}); return
            if path == "/api/presets":
                self._json(200, {"items": REPO.list_presets()}); return
            if path == "/api/configs":
                self._json(200, {"items": REPO.list_configs(), "activeConfigId": REPO.get_settings().get("activeConfigId")}); return
            if path == "/api/models/types":
                self._json(200, {"types": [{"id": k, "label": mr.KIND_LABELS[k], "defaults": mr.DEFAULT_TYPED_PARAMS[k]} for k in mr.MODEL_KINDS]}); return
            if path == "/api/memory":
                self._json(200, {"items": REPO.list_memory_sources()}); return
            if path == "/api/sessions":
                self._json(200, {"items": REPO.list_sessions()}); return
            if path == "/api/providers":
                self._json(200, {"items": REPO.list_providers()}); return
            if path == "/api/import/recent":
                self._json(200, {"imports": REPO.recent_imports()}); return
            if path.startswith("/api/files/"):
                fid = path[len("/api/files/"):].strip("/")
                if not re.fullmatch(r"[A-Za-z0-9_-]{1,80}", fid or ""):
                    self._error(404, "file not found"); return
                found = REPO.read_file(fid)
                if not found:
                    self._error(404, "file not found"); return
                data, rec = found
                suffix = pathlib.Path(rec.get("filename") or "").suffix.lower()
                ctype = mimetypes.guess_type(rec.get("filename") or "")[0] or rec.get("mime") or ""
                if suffix == ".png": ctype = "image/png"
                if not (str(ctype).startswith("image/") and suffix in (".png", ".jpg", ".jpeg", ".webp", ".gif")):
                    self._error(404, "file is not a displayable image"); return
                self._send(200, data, ctype); return
            m = re.fullmatch(r"/api/sessions/([^/]+)/card-state", path)
            if m:
                sid = m.group(1)
                with REPO.db() as conn:
                    if not conn.execute("SELECT 1 FROM sessions WHERE id=?", (sid,)).fetchone():
                        self._error(404, "session not found"); return
                    state = card_widget_runtime.load_card_state(conn, sid)
                self._json(200, {"ok": True, "sessionId": sid, "chat": state["chat"], "globals": state["globals"]}); return
            m = re.fullmatch(r"/api/sessions/([^/]+)/messages", path)
            if m:
                q = parse_qs(parsed.query)
                before = int(q["before"][0]) if q.get("before") and q["before"][0].isdigit() else None
                limit = int(q["limit"][0]) if q.get("limit") and q["limit"][0].isdigit() else 50
                self._json(200, REPO.list_messages(m.group(1), before, limit)); return
            m = re.fullmatch(r"/api/sessions/([^/]+)/context", path)
            if m:
                q = parse_qs(parsed.query)
                note = q.get("authorNote", [""])[0]
                exclude = q.get("excludeMessageId", [None])[0] or None
                cont = _flag(q.get("continueGeneration", [""])[0])
                self._json(200, self._build_session_context(m.group(1), note, exclude, cont)); return
            m = re.fullmatch(r"/api/sessions/([^/]+)", path)
            if m:
                s = REPO.get_session(m.group(1))
                if not s: self._error(404, "session not found")
                else:
                    if CHAT_MEDIA is not None:
                        try:
                            s["mediaBlocks"] = CHAT_MEDIA.list_blocks(s["id"])
                            s["mediaJobs"] = CHAT_MEDIA.list_jobs(s["id"], 50)
                        except Exception:
                            s.setdefault("mediaBlocks", []); s.setdefault("mediaJobs", [])
                    self._json(200, s)
                return
            m = re.fullmatch(r"/api/books/([^/]+)", path)
            if m:
                b = REPO.get_book(m.group(1))
                if not b: self._error(404, "book not found")
                else: self._json(200, b)
                return
            m = re.fullmatch(r"/api/memory/([^/]+)", path)
            if m:
                item = REPO.get_memory_source(m.group(1))
                if not item: self._error(404, "memory source not found")
                else: self._json(200, item)
                return
            m = re.fullmatch(r"/api/characters/([^/]+)/regex", path)
            if m:
                self._json(200, _character_regex_payload(m.group(1)))
                return
            m = re.fullmatch(r"/api/characters/([^/]+)", path)
            if m:
                c = REPO.get_character(m.group(1))
                if not c: self._error(404, "character not found")
                else: self._json(200, c)
                return
            m = re.fullmatch(r"/api/presets/([^/]+)", path)
            if m:
                p = REPO.get_preset(m.group(1))
                if not p: self._error(404, "preset not found")
                else: self._json(200, p)
                return
            if path == "/api/chat/backstage":
                q = parse_qs(parsed.query)
                sid = (q.get("sessionId") or [""])[0]
                if not sid:
                    self._error(400, "sessionId is required"); return
                raw_limit = (q.get("limit") or ["100"])[0]
                limit = int(raw_limit) if str(raw_limit).isdigit() else 100
                payload = REPO.chat_backstage(sid, limit)
                if CHAT_MEDIA is not None:
                    payload["mediaJobs"] = CHAT_MEDIA.list_jobs(sid, 50); payload["features"]["mediaTasks"] = True
                    try: payload["mediaBlocks"] = CHAT_MEDIA.list_blocks(sid)
                    except Exception: payload["mediaBlocks"] = []
                self._json(200, payload); return
            if path == "/api/chat/media/settings":
                cfg = REPO.get_settings().get("chatMedia") or {}
                options = {kind: [{"id": c["id"], "name": c["name"], "kind": c.get("kind"), "valid": bool(c.get("valid"))} for c in REPO.list_configs() if c.get("kind") == kind and c.get("valid")] for kind in ("image", "tts", "stt")}
                tools_cfg = REPO.get_settings().get("chatTools") or {}; auto_cfg = REPO.get_settings().get("chatAutomation") or {}
                planners = [{"id": c["id"], "name": c["name"], "valid": bool(c.get("valid"))} for c in REPO.list_configs() if c.get("kind") == "chat" and c.get("valid")]
                self._json(200, {"bindings": {kind: cfg.get(key) or None for kind, key in (("image", "imageConfigId"), ("tts", "ttsConfigId"), ("stt", "sttConfigId"))}, "options": options,
                                 "tools": {"enabled": bool(tools_cfg.get("enabled")), "plannerConfigId": tools_cfg.get("plannerConfigId") or None, "limits": {"maxPlannerCallsPerTurn": int(tools_cfg.get("maxPlannerCallsPerTurn", 1)), "maxToolsPerTurn": int(tools_cfg.get("maxToolsPerTurn", 2)), "maxImageCallsPerTurn": int(tools_cfg.get("maxImageCallsPerTurn", 1))}}, "planners": planners,
                                 "automation": {"autoIllustrate": bool(auto_cfg.get("autoIllustrate")), "autoNarrate": bool(auto_cfg.get("autoNarrate")), "voiceAutoSend": bool(auto_cfg.get("voiceAutoSend")), "maxAutoImagesPerSession": int(auto_cfg.get("maxAutoImagesPerSession", 6)), "maxAutoSpeechPerSession": int(auto_cfg.get("maxAutoSpeechPerSession", 20)), "autoImageMinIntervalSeconds": int(auto_cfg.get("autoImageMinIntervalSeconds", 30))}}); return
            if path == "/api/chat/media":
                if CHAT_MEDIA is None: self._error(503, "chat media manager is not available"); return
                q = parse_qs(parsed.query); sid = (q.get("sessionId") or [""])[0]
                if not sid: self._error(400, "sessionId is required"); return
                jobs = CHAT_MEDIA.list_jobs(sid); self._json(200, {"items": jobs, "blocks": CHAT_MEDIA.list_blocks(sid)}); return
            if path == "/api/chat/blocks":
                if CHAT_MEDIA is None: self._error(503, "chat media manager is not available"); return
                q = parse_qs(parsed.query); sid = (q.get("sessionId") or [""])[0]
                if not sid: self._error(400, "sessionId is required"); return
                raw_limit = (q.get("limit") or ["200"])[0]
                limit = int(raw_limit) if str(raw_limit).isdigit() else 200
                blocks = CHAT_MEDIA.list_blocks(sid, limit); self._json(200, {"items": blocks, "blocks": blocks}); return
            m = re.fullmatch(r"/api/chat/media/([^/]+)/content", path)
            if m:
                if CHAT_MEDIA is None: self._error(503, "chat media manager is not available"); return
                item = CHAT_MEDIA.content(m.group(1))
                if not item: self._error(404, "chat media content not found"); return
                safe = item["mime"] if item["mime"].startswith(("image/", "audio/")) else "application/octet-stream"
                self._send(200, item["data"], safe, {"Cache-Control": "private, max-age=31536000, immutable", "ETag": '"' + m.group(1) + '"', "Content-Disposition": "inline", "Content-Security-Policy": "default-src 'none'; sandbox"}); return
            m = re.fullmatch(r"/api/chat/media/([^/]+)", path)
            if m:
                if CHAT_MEDIA is None: self._error(503, "chat media manager is not available"); return
                item = CHAT_MEDIA.get_job(m.group(1))
                if not item: self._error(404, "chat media job not found")
                else: self._json(200, item)
                return
            if path.startswith("/api/"):
                self._error(404, "api not found"); return
            if path.startswith("/plugin-assets/"):
                self._serve_plugin_asset(path); return
            if path.startswith(ST_COMPAT_ASSET_PREFIX) or path.startswith(ST_THIRD_PARTY_ASSET_PREFIX) or path in ST_VIRTUAL_MODULES:
                self._serve_st_compat_asset(path); return
            self._serve_static(path)
        except PluginError as exc:
            self._error(exc.status, exc.message, code=exc.code, **exc.extra)
        except STCompatError as exc:
            self._error(exc.status, exc.message, code=exc.code, **exc.extra)
        except ChatMediaError as exc:
            self._error(exc.status, exc.message, code=exc.code)
        except ChatOptionsError as exc:
            self._error(exc.status, exc.message, code=exc.code)
        except KeyError as exc:
            self._error(404, str(exc).strip("'"))
        except ValueError as exc:
            self._error(400, str(exc))
        except Exception as exc:
            traceback.print_exc()
            self._error(500, f"server error: {exc}")

    def _card_script_error(self, exc: card_script_grants.GrantError):
        self._error(exc.status, exc.message, code=exc.code)

    def _card_stage_generation_service(self) -> card_stage_generation_http.CardStageGenerationService:
        service = getattr(self.server, "card_stage_generation", None)
        if service is None:
            service = card_stage_generation_http.for_repo(REPO)
        return service

    def _handle_card_script_settings(self):
        data = self._json_body(16 * 1024)
        try:
            with REPO.db() as conn:
                policy = card_script_grants.set_global(conn, data.get("enabled"), confirm=data.get("confirm") is True)
        except card_script_grants.GrantError as exc:
            self._card_script_error(exc); return
        if not policy.get("globalEnabled"):
            self._card_stage_generation_service().revoke_all()
        self._json(200, {"ok": True, **policy})

    def _handle_card_script_action(self, character_id: str, action: str):
        data = self._json_body(16 * 1024)
        try:
            with REPO.db() as conn:
                if action == "grant":
                    item = card_script_grants.grant_script(conn, character_id, data.get("fingerprint"), scope=data.get("scope", "isolated"), confirm=data.get("confirm") is True)
                else:
                    item = card_script_grants.revoke_script(conn, character_id, confirm=data.get("confirm") is True)
                # Any new consent decision invalidates previously issued stage views for this card.
                card_stage_gateway.revoke_leases(conn, character_id)
        except card_script_grants.GrantError as exc:
            self._card_script_error(exc); return
        self._card_stage_generation_service().revoke_for_character(character_id)
        self._json(200, {"ok": True, "item": item})

    def _handle_card_stage_issue(self):
        data = self._json_body(16 * 1024)
        try:
            with REPO.db() as conn:
                issued = card_stage_gateway.issue_snapshot(
                    conn, data.get("characterId"), data.get("sessionId"),
                    ttl_seconds=data.get("ttlSeconds", card_stage_gateway.DEFAULT_TTL_SECONDS),
                )
        except card_stage_gateway.StageLeaseError as exc:
            self._error(exc.status, exc.message, code=exc.code); return
        if isinstance(issued, dict) and isinstance(issued.get("lease"), dict):
            self._card_stage_generation_service().revoke_for_session(
                issued["lease"].get("characterId"), issued["lease"].get("sessionId")
            )
        self._json(200, issued, {"Cache-Control": "no-store, max-age=0", "Pragma": "no-cache"})

    def _handle_card_stage_generate(self):
        try:
            payload = self._json_body(card_stage_generation_http.MAX_REQUEST_BYTES)
        except ValueError:
            self._error(400, "request body must be a JSON object within the size limit", code="invalid_request"); return
        token = self.headers.get(card_stage_gateway.LEASE_HEADER) or ""
        try:
            status, body = self._card_stage_generation_service().generate(token, payload)
        except card_stage_gateway.StageLeaseError as exc:
            self._error(exc.status, exc.message, code=exc.code); return
        except card_stage_generation.GenerationRejected as exc:
            self._error(exc.status, exc.message, code=exc.code); return
        except card_stage_generation_http.CardStageGenerationError as exc:
            self._error(exc.status, exc.message, code=exc.code, **exc.extra); return
        self._json(status, body, {"Cache-Control": "no-store, max-age=0", "Pragma": "no-cache"})

    def _handle_card_stage_generation_binding(self):
        try:
            data = self._json_body(card_stage_generation_http.MAX_SETTING_BYTES)
        except ValueError:
            self._error(400, "request body must be a JSON object within the size limit", code="invalid_generation_binding"); return
        try:
            result = self._card_stage_generation_service().set_binding(data)
        except card_stage_generation_http.CardStageGenerationError as exc:
            self._error(exc.status, exc.message, code=exc.code, **exc.extra); return
        self._json(200, result, {"Cache-Control": "no-store, max-age=0", "Pragma": "no-cache"})

    def _handle_card_stage_snapshot(self):
        token = self.headers.get(card_stage_gateway.LEASE_HEADER) or ""
        try:
            with REPO.db() as conn:
                snapshot = card_stage_gateway.get_snapshot(conn, token)
        except card_stage_gateway.StageLeaseError as exc:
            self._error(exc.status, exc.message, code=exc.code); return
        self._json(200, snapshot)

    def _route_post(self, path: str):
        if path == "/login":
            AUTH.handle_login_post(self); return
        if path == "/logout":
            AUTH.handle_logout(self); return
        if not self._guard(is_api=True):
            return
        if self._route_st_compat_post(path):
            return
        m = re.fullmatch(r"/api/card-scripts/([^/]+)/(grant|revoke)", path)
        if m:
            self._handle_card_script_action(m.group(1), m.group(2)); return
        if path == "/api/card-stage/leases":
            self._handle_card_stage_issue(); return
        if path == "/api/card-stage/leases/revoke":
            token = self.headers.get(card_stage_gateway.LEASE_HEADER) or ""
            with REPO.db() as conn:
                changed = card_stage_gateway.revoke_lease(conn, token)
            self._card_stage_generation_service().revoke_for_stage_token(token)
            self._json(200, {"ok": True, "revoked": bool(changed)}, {"Cache-Control": "no-store, max-age=0", "Pragma": "no-cache"})
            return
        if path == "/api/card-stage/generate":
            self._handle_card_stage_generate(); return
        if path == "/api/card-stage/generation-binding":
            self._handle_card_stage_generation_binding(); return
        if path == "/api/auth/change-password":
            AUTH.handle_change_password(self); return
        if path == "/api/import":
            data = self._json_body(32 * 1024 * 1024)
            self._json(200, REPO.import_state(data)); return
        if path == "/api/chat/tools/plan":
            if CHAT_ORCHESTRATOR is None: raise ValueError("chat tool orchestrator is not available")
            self._json(200, CHAT_ORCHESTRATOR.plan(self._json_body(4 * 1024 * 1024))); return
        if path == "/api/chat/blocks/bind-turn":
            if CHAT_MEDIA is None: raise ChatMediaError("chat media manager is not available", 503)
            self._json(200, CHAT_MEDIA.bind_turn(self._json_body(1024 * 1024))); return
        if path == "/api/chat/media":
            if CHAT_MEDIA is None: raise ChatMediaError("chat media manager is not available", 503)
            self._json(200, {"job": CHAT_MEDIA.create_job(self._json_body(40 * 1024 * 1024))}); return
        m = re.fullmatch(r"/api/chat/media/([^/]+)/(retry|cancel)", path)
        if m:
            if CHAT_MEDIA is None: raise ChatMediaError("chat media manager is not available", 503)
            result = CHAT_MEDIA.retry(m.group(1)) if m.group(2) == "retry" else CHAT_MEDIA.cancel(m.group(1))
            self._json(200, {"job": result}); return
        if path == "/api/plugins/install":
            self._handle_plugin_install(); return
        m = re.fullmatch(r"/api/plugins/([a-z][a-z0-9-]{0,39})/(enable|disable)", path)
        if m:
            if PLUGIN_MANAGER is None:
                self._error(503, "plugin manager is not available", code="plugin_manager_unavailable"); return
            pid, action = m.group(1), m.group(2)
            self._json(200, PLUGIN_MANAGER.enable(pid) if action == "enable" else PLUGIN_MANAGER.disable(pid)); return
        if path == "/api/stage" or path.startswith("/api/stage/"):
            if STAGE is None:
                self._stage_unavailable(); return
        if path == "/api/state/reset":
            data = self._json_body(1024 * 1024)
            if not (isinstance(data, dict) and data.get("confirm") is True):
                self._error(400, "confirm: true is required"); return
            if STAGE: STAGE.reset_all()
            else: REPO.reset_all()
            self._json(200, {"ok": True, "bootstrap": REPO.bootstrap()}); return
        if path == "/api/stage/cast/cards":
            data = self._json_body()
            if not isinstance(data, dict) or not data.get("characterId"):
                self._error(400, "characterId is required"); return
            self._json(200, STAGE.cast.set_card_actor(str(data["characterId"]), bool(data.get("stageActor", True)), data.get("configId", ...))); return
        if path == "/api/stage/cast/bind":
            data = self._json_body()
            if not isinstance(data, dict) or not isinstance(data.get("actorIds"), list):
                self._error(400, "actorIds is required"); return
            self._json(200, STAGE.cast.bind_many(data["actorIds"], data.get("configId"))); return
        if path == "/api/stage/cast/manual":
            self._json(200, STAGE.cast.add_manual(self._json_body())); return
        if path == "/api/stage/sessions":
            self._json(200, STAGE.create_session(self._json_body())); return
        m = re.fullmatch(r"/api/stage/sessions/([^/]+)/background", path)
        if m:
            self._json(200, STAGE.set_background(m.group(1), self._json_body(12 * 1024 * 1024))); return
        m = re.fullmatch(r"/api/stage/sessions/([^/]+)/commands", path)
        if m:
            data = self._json_body()
            if not isinstance(data, dict):
                raise ValueError("request body must be an object")
            ctype = str(data.get("type") or ("player.act" if data.get("content") else ""))
            payload = data.get("payload") if data.get("payload") is not None else ({"content": data.get("content")} if data.get("content") is not None else {})
            command_id = data.get("commandId") or self.headers.get("X-Command-Id")
            self._json(200, STAGE.submit_command(m.group(1), ctype, payload, command_id)); return
        m = re.fullmatch(r"/api/stage/sessions/([^/]+)/fork", path)
        if m:
            data = self._json_body(2 * 1024 * 1024)
            self._json(200, STAGE.fork_session(m.group(1), data if isinstance(data, dict) else {})); return
        if path == "/api/stage/archive/import":
            self._json(200, STAGE.import_archive(self._json_body(80 * 1024 * 1024))); return
        m = re.fullmatch(r"/api/stage/sessions/([^/]+)/media", path)
        if m:
            self._json(202, STAGE.submit_media(m.group(1), self._json_body(40 * 1024 * 1024))); return
        m = re.fullmatch(r"/api/stage/sessions/([^/]+)/media/process", path)
        if m:
            self._json(200, STAGE.process_media(m.group(1), 4)); return
        m = re.fullmatch(r"/api/stage/sessions/([^/]+)/media/([^/]+)/retry", path)
        if m:
            self._json(202, STAGE.retry_media(m.group(1), m.group(2))); return
        m = re.fullmatch(r"/api/stage/sessions/([^/]+)/media/([^/]+)/cancel", path)
        if m:
            self._json(200, STAGE.cancel_media(m.group(1), m.group(2))); return
        m = re.fullmatch(r"/api/stage/sessions/([^/]+)/memories", path)
        if m:
            self._json(200, STAGE.add_memory(m.group(1), self._json_body())); return
        m = re.fullmatch(r"/api/stage/sessions/([^/]+)/memories/retrieve", path)
        if m:
            self._json(200, STAGE.retrieve_memories(m.group(1), self._json_body())); return
        m = re.fullmatch(r"/api/stage/sessions/([^/]+)/memories/reindex", path)
        if m:
            self._json(200, STAGE.reindex_memories(m.group(1), self._json_body() or {})); return
        m = re.fullmatch(r"/api/stage/sessions/([^/]+)/memories/embedding", path)
        if m:
            data = self._json_body()
            if not isinstance(data, dict) or not isinstance(data.get("paused"), bool):
                raise ValueError("paused 必须是布尔值")
            self._json(200, STAGE.set_memory_embedding_paused(m.group(1), data["paused"])); return
        m = re.fullmatch(r"/api/stage/sessions/([^/]+)/memories/process", path)
        if m:
            self._json(200, {"summary": STAGE.process_memories(m.group(1)), "stats": STAGE.list_memories(m.group(1), limit=1).get("stats", {})}); return
        m = re.fullmatch(r"/api/stage/sessions/([^/]+)/memories/retry", path)
        if m:
            self._json(200, STAGE.retry_memories(m.group(1))); return
        if path == "/api/import/preview":
            rows = import_service.preview_files(REPO, self._multipart())
            self._json(200, {"ok": True, "rows": rows}); return
        if path == "/api/import/commit":
            data = self._json_body(4 * 1024 * 1024)
            ids = data.get("ids") if isinstance(data, dict) else None
            if not isinstance(ids, list) or not ids:
                self._error(400, "ids is required"); return
            results = import_service.commit_payloads(REPO, [str(x) for x in ids[:80]])
            self._json(200, {"ok": True, "results": results, "bootstrap": REPO.bootstrap()}); return
        m = re.fullmatch(r"/api/characters/([^/]+)/regex/trust", path)
        if m:
            data = self._json_body(16 * 1024)
            if not isinstance(data.get("trusted"), bool):
                raise ValueError("trusted must be a boolean")
            if data["trusted"] and data.get("confirm") is not True:
                raise ValueError("confirm must be true to trust card regex rules")
            snapshot = data.get("fingerprint") if isinstance(data.get("fingerprint"), str) else None
            with REPO.db() as conn:
                backfill_character_regexes(conn, m.group(1))
                card_regex_store.set_trust(conn, m.group(1), data["trusted"], rules_snapshot=snapshot)
            self._json(200, _character_regex_payload(m.group(1))); return
        if path == "/api/characters":
            self._json(200, REPO.create_character(self._json_body())); return
        if path == "/api/characters/restore":
            self._json(200, REPO.restore_character(self._json_body())); return
        if path == "/api/books":
            self._json(200, REPO.create_book(self._json_body())); return
        m = re.fullmatch(r"/api/books/([^/]+)/entries", path)
        if m:
            self._json(200, REPO.create_entry(m.group(1), self._json_body())); return
        if path == "/api/presets":
            self._json(200, REPO.create_preset(self._json_body())); return
        m = re.fullmatch(r"/api/presets/([^/]+)/default", path)
        if m:
            self._json(200, REPO.set_default_preset(m.group(1))); return
        m = re.fullmatch(r"/api/presets/([^/]+)/duplicate", path)
        if m:
            self._json(200, REPO.duplicate_preset(m.group(1))); return
        if path == "/api/memory":
            self._json(200, REPO.create_memory_source(self._json_body())); return
        if path == "/api/memory/search":
            d = self._json_body()
            scope = d.get("scope") if isinstance(d.get("scope"), dict) else {"chat": True}
            try:
                threshold = float(d.get("threshold", 0.42))
            except (TypeError, ValueError):
                threshold = 0.42
            try:
                top_k = int(d.get("topK", 4))
            except (TypeError, ValueError):
                top_k = 4
            sid = d.get("sessionId")
            results = REPO.search_memory(str(d.get("query") or ""), str(sid) if sid else None, scope, threshold, top_k)
            self._json(200, {"results": results}); return
        if path == "/api/memory/reindex":
            self._json(200, REPO.reindex_memory()); return
        if path == "/api/sessions/restore":
            self._json(200, REPO.restore_session(self._json_body())); return
        if path == "/api/sessions":
            self._json(200, REPO.create_session(self._json_body())); return
        m = re.fullmatch(r"/api/sessions/([^/]+)/card-action", path)
        if m:
            payload = self._json_body(16 * 1024)
            with REPO.db() as conn:
                result = card_widget_runtime.apply_card_action(conn, m.group(1), payload)
            self._json(200, result); return
        m = re.fullmatch(r"/api/sessions/([^/]+)/messages", path)
        if m:
            saved = REPO.create_message(m.group(1), self._json_body())
            if CHAT_MEDIA is not None:
                try: CHAT_MEDIA.bind_turn_matches(m.group(1), saved.get("id"))
                except Exception: pass
            self._maybe_schedule_summary(m.group(1), saved)
            self._json(200, saved); return
        m = re.fullmatch(r"/api/sessions/([^/]+)/messages/restore", path)
        if m:
            saved = REPO.create_message(m.group(1), self._json_body())
            if CHAT_MEDIA is not None:
                try: CHAT_MEDIA.bind_turn_matches(m.group(1), saved.get("id"))
                except Exception: pass
            self._json(200, saved); return
        m = re.fullmatch(r"/api/sessions/([^/]+)/branch", path)
        if m:
            self._json(200, REPO.branch_session(m.group(1), self._json_body())); return
        m = re.fullmatch(r"/api/sessions/([^/]+)/context", path)
        if m:
            d = self._json_body()
            self._json(200, self._build_session_context(m.group(1), str(d.get("authorNote") or ""), d.get("excludeMessageId") or None, _flag(d.get("continueGeneration", d.get("continue"))))); return
        if path == "/api/providers":
            self._json(200, REPO.create_provider(self._json_body())); return
        if path == "/api/configs":
            self._json(200, REPO.create_config(self._json_body())); return
        if path == "/api/configs/restore":
            d = self._json_body()
            if not isinstance(d, dict): raise ValueError("config snapshot must be an object")
            self._json(200, REPO.create_config(d)); return
        m = re.fullmatch(r"/api/configs/([^/]+)/activate", path)
        if m:
            d = self._json_body()
            info = REPO.get_config(m.group(1))
            if not info: self._error(404, "config not found"); return
            if not info.get("valid"): self._error(400, info.get("error") or "配置无效"); return
            settings = REPO.activate_config(m.group(1), d.get("connected") if isinstance(d, dict) else None)
            self._json(200, {"settings": settings, "config": REPO.get_config(m.group(1))}); return
        m = re.fullmatch(r"/api/configs/([^/]+)/default", path)
        if m:
            self._json(200, REPO.set_default_config(m.group(1))); return
        m = re.fullmatch(r"/api/configs/([^/]+)/test", path)
        if m:
            info = REPO.get_config(m.group(1))
            if not info: self._error(404, "config not found"); return
            if not info.get("valid"): self._error(400, info.get("error") or "配置无效"); return
            try:
                resolved = mr.resolve_config_by_id(REPO, m.group(1))
                result = mr.test_model_config(resolved)
            except mr.ModelRuntimeError as exc:
                result = {"ok": False, "error": exc.message, "status": exc.status, "detail": exc.detail}
            self._json(200, result); return
        m = re.fullmatch(r"/api/models/([^/]+)/invoke", path)
        if m:
            kind = m.group(1)
            if kind == "chat":
                self._error(400, "对话模型请使用 /api/chat/completions"); return
            d = self._json_body(40 * 1024 * 1024)
            if not isinstance(d, dict): raise ValueError("request body must be an object")
            result = mr.invoke_model(REPO, str(d.get("configId") or ""), kind, d)
            self._json(200, result); return
        m = re.fullmatch(r"/api/providers/([^/]+)/activate", path)
        if m:
            d = self._json_body()
            self._json(200, {"settings": REPO.set_active_provider(m.group(1), d.get("connected"))}); return
        if path == "/api/providers/test":
            d = self._json_body()
            conn = d.get("connection") if isinstance(d, dict) else {}
            if not isinstance(conn, dict):
                conn = {}
            try:
                result = upstream.test_connection(str(conn.get("baseUrl") or ""), str(conn.get("apiKey") or ""), str(conn.get("model") or ""), timeout=conn.get("timeout", upstream.DEFAULT_TIMEOUT), proxy=str(conn.get("proxy") or ""))
            except upstream.UpstreamError as exc:
                result = {"ok": False, "error": exc.message, "status": exc.status, "detail": exc.detail}
            self._json(200, result); return
        if path == "/api/chat/options":
            self._json(200, generate_options(REPO, self._json_body())); return
        if path == "/api/chat/completions":
            self._handle_chat(); return
        self._error(404, "api not found")

    def _route_patch(self, path: str):
        if not self._guard(is_api=True):
            return
        if path.startswith(ST_COMPAT_API_PREFIX):
            self._route_st_compat_put(path)
            return
        if path == "/api/stage" or path.startswith("/api/stage/"):
            if STAGE is None:
                self._stage_unavailable(); return
        data = self._json_body()
        m = re.fullmatch(r"/api/stage/sessions/([^/]+)/pacing", path)
        if m:
            self._json(200, STAGE.update_pacing(m.group(1), data)); return
        m = re.fullmatch(r"/api/stage/cast/([^/]+)", path)
        if m:
            actor_id = m.group(1)
            if actor_id in ("cards", "bind", "manual"):
                self._error(400, "reserved cast route"); return
            self._json(200, STAGE.cast.update_actor(actor_id, data if isinstance(data, dict) else {})); return
        m = re.fullmatch(r"/api/stage/sessions/([^/]+)/memories/([^/]+)", path)
        if m:
            self._json(200, STAGE.update_memory(m.group(1), m.group(2), data if isinstance(data, dict) else {})); return
        m = re.fullmatch(r"/api/characters/([^/]+)", path)
        if m:
            item = REPO.update_character(m.group(1), data)
            if not item: self._error(404, "character not found")
            else: self._json(200, item)
            return
        m = re.fullmatch(r"/api/books/([^/]+)", path)
        if m:
            item = REPO.update_book(m.group(1), data)
            if not item: self._error(404, "book not found")
            else: self._json(200, item)
            return
        m = re.fullmatch(r"/api/entries/([^/]+)", path)
        if m:
            item = REPO.update_entry(m.group(1), data)
            if not item: self._error(404, "entry not found")
            else: self._json(200, item)
            return
        m = re.fullmatch(r"/api/presets/([^/]+)", path)
        if m:
            item = REPO.update_preset(m.group(1), data)
            if not item: self._error(404, "preset not found")
            else: self._json(200, item)
            return
        m = re.fullmatch(r"/api/configs/([^/]+)", path)
        if m:
            item = REPO.update_config(m.group(1), data)
            if not item: self._error(404, "config not found")
            else: self._json(200, item)
            return
        m = re.fullmatch(r"/api/sessions/([^/]+)", path)
        if m:
            item = REPO.update_session(m.group(1), data)
            if not item: self._error(404, "session not found")
            else: self._json(200, item)
            return
        m = re.fullmatch(r"/api/sessions/([^/]+)/messages/([^/]+)", path)
        if m:
            item = REPO.update_message(m.group(1), m.group(2), data)
            if not item: self._error(404, "message not found")
            else:
                if CHAT_MEDIA is not None and item.get("role") == "assistant":
                    try: CHAT_MEDIA.bind_turn_matches(m.group(1), item.get("id") or m.group(2))
                    except Exception: pass
                self._maybe_schedule_summary(m.group(1), item)
                self._json(200, item)
            return
        m = re.fullmatch(r"/api/providers/([^/]+)", path)
        if m:
            item = REPO.update_provider(m.group(1), data)
            if not item: self._error(404, "provider not found")
            else: self._json(200, item)
            return
        if path == "/api/settings":
            if isinstance(data, dict) and card_stage_generation_http.SETTINGS_SECTION in data:
                self._error(400, "card stage generation binding must be changed through the dedicated card-stage endpoint", code="generation_binding_requires_dedicated_endpoint"); return
            before = bool(REPO.get_settings().get("stage", {}).get("enabled"))
            saved = REPO.save_settings(data)
            after = bool(saved.get("stage", {}).get("enabled"))
            if STAGE and before and not after:
                STAGE.pause_active("settings")
            self._json(200, saved); return
        self._error(404, "api not found")

    def _route_delete(self, path: str):
        if not self._guard(is_api=True):
            return
        if self._route_st_compat_delete(path):
            return
        if path == "/api/stage" or path.startswith("/api/stage/"):
            if STAGE is None:
                self._stage_unavailable(); return
        m = re.fullmatch(r"/api/plugins/([a-z][a-z0-9-]{0,39})", path)
        if m:
            if PLUGIN_MANAGER is None:
                self._error(503, "plugin manager is not available", code="plugin_manager_unavailable"); return
            self._json(200, PLUGIN_MANAGER.uninstall(m.group(1))); return
        m = re.fullmatch(r"/api/stage/cast/([^/]+)", path)
        if m:
            if not STAGE.cast.delete_manual(m.group(1)): self._error(404, "manual actor not found")
            else: self._json(200, {"removed": True})
            return
        m = re.fullmatch(r"/api/stage/sessions/([^/]+)/background", path)
        if m:
            self._json(200, STAGE.delete_background(m.group(1))); return
        m = re.fullmatch(r"/api/stage/sessions/([^/]+)", path)
        if m:
            if not STAGE or not STAGE.exists(m.group(1)): self._error(404, "stage session not found")
            else: self._json(200, {"removed": STAGE.delete_session(m.group(1))})
            return
        m = re.fullmatch(r"/api/characters/([^/]+)", path)
        if m:
            self._json(200, {"removed": REPO.delete_character(m.group(1))}); return
        m = re.fullmatch(r"/api/books/([^/]+)", path)
        if m:
            self._json(200, {"removed": REPO.delete_book(m.group(1))}); return
        m = re.fullmatch(r"/api/entries/([^/]+)", path)
        if m:
            self._json(200, {"removed": REPO.delete_entry(m.group(1))}); return
        m = re.fullmatch(r"/api/presets/([^/]+)", path)
        if m:
            self._json(200, {"removed": REPO.delete_preset(m.group(1))}); return
        m = re.fullmatch(r"/api/configs/([^/]+)", path)
        if m:
            removed = REPO.delete_config(m.group(1))
            if not removed: self._error(404, "config not found")
            else:
                self._card_stage_generation_service().on_config_deleted(m.group(1))
                self._json(200, {"removed": removed, "settings": REPO.get_settings()})
            return
        m = re.fullmatch(r"/api/memory/([^/]+)", path)
        if m:
            self._json(200, {"removed": REPO.delete_memory_source(m.group(1))}); return
        m = re.fullmatch(r"/api/sessions/([^/]+)/messages/([^/]+)", path)
        if m:
            self._json(200, {"removed": REPO.delete_message(m.group(1), m.group(2))}); return
        m = re.fullmatch(r"/api/sessions/([^/]+)", path)
        if m:
            self._json(200, {"removed": REPO.delete_session(m.group(1))}); return
        m = re.fullmatch(r"/api/providers/([^/]+)", path)
        if m:
            self._json(200, {"removed": REPO.delete_provider(m.group(1))}); return
        self._error(404, "api not found")

    def _handle_plugin_install(self):
        manager = PLUGIN_MANAGER
        if manager is None:
            raise PluginError("plugin manager is not available", 503, "plugin_manager_unavailable")
        ctype = (self.headers.get("Content-Type") or "").split(";", 1)[0].strip().lower()
        if ctype in ("application/zip", "application/x-zip-compressed", "application/octet-stream"):
            try:
                length = int(self.headers.get("Content-Length") or "0")
            except ValueError:
                length = 0
            if length > MAX_PACKAGE_BYTES:
                raise PluginError("package exceeds the 40 MB limit", 413, "package_too_large")
            result = manager.install_package(self._read_body(MAX_PACKAGE_BYTES))
        else:
            data = self._json_body(MAX_INSTALL_JSON_BYTES)
            if "packageBase64" in data:
                result = manager.install_package(decode_base64_package(data.get("packageBase64")))
            elif "id" in data:
                if not isinstance(data.get("id"), str):
                    raise PluginError("id must be a string", 400, "invalid_request")
                result = manager.install_from_catalog(data["id"])
            else:
                raise PluginError("packageBase64 or id is required", 400, "invalid_request")
        self._json(200, result)

    def _safe(self, action):
        try:
            action()
        except PluginError as exc:
            self._error(exc.status, exc.message, code=exc.code, **exc.extra)
        except STCompatError as exc:
            self._error(exc.status, exc.message, code=exc.code, **exc.extra)
        except ChatMediaError as exc:
            self._error(exc.status, exc.message, code=exc.code)
        except ChatOptionsError as exc:
            self._error(exc.status, exc.message, code=exc.code)
        except KeyError as exc:
            self._error(404, str(exc).strip("'"))
        except mr.ModelRuntimeError as exc:
            self._error(exc.status if isinstance(exc.status, int) and 400 <= exc.status < 600 else 400, exc.message, detail=exc.detail)
        except ValueError as exc:
            self._error(400, str(exc))
        except Exception as exc:
            traceback.print_exc()
            self._error(500, f"server error: {exc}")

    def do_POST(self):
        path = urlsplit(self.path).path
        if not self._native_preflight(path):
            return
        self._safe(lambda: self._route_post(path))

    def do_PATCH(self):
        path = urlsplit(self.path).path
        if not self._native_preflight(path):
            return
        self._safe(lambda: self._route_patch(path))

    def do_PUT(self):
        path = urlsplit(self.path).path
        if not self._native_preflight(path):
            return
        self._safe(lambda: self._route_st_compat_put(path))

    def do_DELETE(self):
        path = urlsplit(self.path).path
        if not self._native_preflight(path):
            return
        self._safe(lambda: self._route_delete(path))

    # ---------- progressive lite bootstrap ----------
    def _start_ndjson_stream(self):
        self.send_response(200)
        self.send_header("Content-Type", "application/x-ndjson; charset=utf-8")
        self.send_header("Cache-Control", "no-store, no-cache, must-revalidate")
        self.send_header("X-Accel-Buffering", "no")
        self.send_header("Connection", "close")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Frame-Options", "SAMEORIGIN")
        self.send_header("Permissions-Policy", "camera=(), microphone=(self), geolocation=()")
        if getattr(self.server, "tls_enabled", False):
            self.send_header("Strict-Transport-Security", "max-age=31536000; includeSubDomains")
        self.end_headers()

    def _handle_bootstrap_progress(self):
        """Stream a lite-only bootstrap as NDJSON: one completed-stage line per flushed write."""
        total_stages = 7
        stream_closed = (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, ConnectionError, OSError, ValueError)
        if self.command == "HEAD":
            self._send(200, b"", "application/x-ndjson; charset=utf-8", {"Cache-Control": "no-store, no-cache, must-revalidate", "X-Accel-Buffering": "no"})
            return
        started = time.monotonic()
        state = {"stage": "auth", "items": 0, "bytes": 0}

        def emit(stage: str, index: int, *, data=None, payload=None, items: int = 0):
            state["stage"] = stage
            body = payload if payload is not None else (data if data is not None else {})
            blob = _json_bytes(body)
            state["items"] += int(items)
            state["bytes"] += len(blob)
            completed = index + 1
            event = {
                "type": "stage", "stage": stage, "status": "done",
                "index": index, "totalStages": total_stages, "completedStages": completed,
                "percent": int(round(completed * 100 / total_stages)),
                "items": int(items), "totalItems": state["items"],
                "bytes": len(blob), "totalBytes": state["bytes"],
                "elapsedMs": round((time.monotonic() - started) * 1000.0, 1),
            }
            if stage == "done":
                event["payload"] = payload
            else:
                event["data"] = data if data is not None else {}
            self.wfile.write(_json_bytes(event) + b"\n")
            self.wfile.flush()

        try:
            self._start_ndjson_stream()
            emit("auth", 0, data={"authRequired": AUTH.enabled, "version": APP_VERSION})
            parts: dict = {}
            index = 1
            for stage, data, items in REPO.iter_bootstrap_lite_stages():
                parts.update(data)
                emit(stage, index, data=data, items=items)
                index += 1
            payload = REPO.bootstrap_lite_payload(parts, REPO.stats())
            payload["authRequired"] = AUTH.enabled
            payload["version"] = APP_VERSION
            emit("done", index, payload=payload, items=1)
        except stream_closed:
            # Client aborts (fetch cancellation, navigation) are normal; never log a traceback for them.
            return
        except Exception:
            try:
                failure = {"type": "error", "stage": state["stage"], "status": "error", "code": "bootstrap_failed", "error": "bootstrap stage failed", "elapsedMs": round((time.monotonic() - started) * 1000.0, 1)}
                self.wfile.write(_json_bytes(failure) + b"\n")
                self.wfile.flush()
            except stream_closed:
                pass
            traceback.print_exc()

    # ---------- stage SSE bridge ----------
    def _handle_stage_stream(self, sid: str, after_seq: int = 0):
        if not STAGE or not STAGE.exists(sid):
            self._error(404, "stage session not found"); return
        from queue import Empty
        q = STAGE.hub.subscribe(sid)
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-store, no-cache, must-revalidate")
        self.send_header("X-Accel-Buffering", "no")
        self.send_header("Connection", "close")
        self.end_headers()
        last_sent = max(0, int(after_seq or 0))

        def write(obj) -> None:
            self.wfile.write(b"data: " + _json_bytes(obj) + b"\n\n")
            self.wfile.flush()

        def replay() -> int:
            cursor = last_sent
            while True:
                page = STAGE.get_events(sid, cursor, 500)
                events = page["events"]
                if not events:
                    break
                for ev in events:
                    write(ev)
                    cursor = int(ev["seq"])
                if not page["hasMore"]:
                    break
            return cursor

        try:
            write({"kind": "hello", "protocol": self._stage_protocol(), "sessionId": sid, "presence": STAGE.hub.get_presence(sid)})
            last_sent = replay()
            while True:
                try:
                    msg = q.get(timeout=12)
                except Empty:
                    self.wfile.write(b": ping\n\n"); self.wfile.flush(); continue
                if msg.get("kind") == "overflow":
                    write({"kind": "overflow", "sessionId": sid, "lastSeq": last_sent}); break
                if msg.get("kind") == "event":
                    seq = int(msg.get("seq") or 0)
                    if seq <= last_sent:
                        continue
                    if seq > last_sent + 1:
                        # A live event jumped ahead of our cursor: backfill the gap from SQLite, never skip it.
                        last_sent = replay()
                        if seq <= last_sent:
                            continue
                    write(msg)
                    last_sent = seq
                else:
                    write(msg)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError, ValueError):
            pass
        finally:
            STAGE.hub.unsubscribe(sid, q)

    # ---------- streaming chat proxy ----------
    @staticmethod
    def _ledger_error(message) -> str:
        text = redact_urls_in_text(str(message or ""))
        text = re.sub(r"(?i)(bearer\s+|sk-)[A-Za-z0-9._~+/=-]+", r"\1[redacted]", text)
        return text[:500]

    def _chat_ledger_finish(self, call_id, started, **kwargs):
        if not call_id:
            return
        try:
            REPO.finish_chat_call(call_id, latency_ms=max(0, int((time.monotonic() - started) * 1000)), **kwargs)
        except Exception:
            traceback.print_exc()

    def _handle_chat(self):
        original = self._json_body(16 * 1024 * 1024)
        if not isinstance(original, dict):
            raise ValueError("request format invalid")
        started = time.monotonic()
        payload = original
        resolved = None
        config_ref = str(original.get("configId") or "") or None
        call_id = None
        ledger_meta = {"session_id": original.get("sessionId"), "message_id": original.get("messageId"), "mode": str(original.get("mode") or "chat"),
                       "config_id": config_ref, "config_name": "", "model": "", "provider_id": None, "provider_name": "", "preset_id": None, "preset_name": "", "stream": True}
        if config_ref:
            try:
                resolved = mr.resolve_config_by_id(REPO, config_ref)
                if resolved.get("kind") != "chat":
                    raise mr.ModelRuntimeError("对话接口只能使用类型为「对话」的配置。", 400)
                params = dict(resolved.get("params") or {})
                params["stream"] = bool(params.get("stream", True))
                params["extraParams"] = resolved.get("extraParams") or {}
                payload = {
                    "connection": {"baseUrl": resolved["baseUrl"], "apiKey": resolved["apiKey"], "model": resolved["model"], "timeout": resolved["timeout"], "proxy": resolved.get("proxy") or "", "extraHeaders": resolved.get("extraHeaders") or {}},
                    "params": params, "messages": original.get("messages"),
                }
                ledger_meta.update({"config_name": resolved.get("configName") or "", "model": resolved.get("model") or "", "provider_id": resolved.get("providerId"), "provider_name": resolved.get("providerName") or "", "preset_id": resolved.get("presetId"), "preset_name": resolved.get("presetName") or "", "stream": bool(params["stream"])})
            except mr.ModelRuntimeError as exc:
                if original.get("sessionId"):
                    cfg = REPO.get_config(config_ref) or {}
                    try:
                        failed_id = REPO.begin_chat_call(session_id=original.get("sessionId"), message_id=original.get("messageId"), mode=str(original.get("mode") or "chat"), config_id=config_ref, config_name=cfg.get("name") or "")
                        self._chat_ledger_finish(failed_id, started, status="error", error=self._ledger_error(exc.message))
                    except Exception:
                        traceback.print_exc()
                self._error(exc.status if isinstance(exc.status, int) and 400 <= exc.status < 600 else 400, exc.message, detail=exc.detail)
                return
        elif original.get("directProviderId"):
            try:
                resolved = mr.resolve_direct_model(REPO, str(original.get("directProviderId")), str(original.get("presetId") or "") or None)
                params = dict(resolved.get("params") or {})
                params["stream"] = bool(params.get("stream", True))
                params["extraParams"] = resolved.get("extraParams") or {}
                payload = {
                    "connection": {"baseUrl": resolved["baseUrl"], "apiKey": resolved["apiKey"], "model": resolved["model"], "timeout": resolved["timeout"], "proxy": resolved.get("proxy") or "", "extraHeaders": resolved.get("extraHeaders") or {}},
                    "params": params, "messages": original.get("messages"),
                }
                ledger_meta.update({"config_name": resolved.get("configName") or "直接模型", "model": resolved.get("model") or "", "provider_id": resolved.get("providerId"), "provider_name": resolved.get("providerName") or "", "preset_id": resolved.get("presetId"), "preset_name": resolved.get("presetName") or "模型默认参数", "stream": bool(params["stream"])})
            except mr.ModelRuntimeError as exc:
                if original.get("sessionId"):
                    try:
                        failed_id = REPO.begin_chat_call(session_id=original.get("sessionId"), message_id=original.get("messageId"), mode=str(original.get("mode") or "chat"), config_name="直接模型解析失败")
                        self._chat_ledger_finish(failed_id, started, status="error", error=self._ledger_error(exc.message))
                    except Exception:
                        traceback.print_exc()
                self._error(exc.status if isinstance(exc.status, int) and 400 <= exc.status < 600 else 400, exc.message, detail=exc.detail)
                return
        else:
            raw_params = payload.get("params") if isinstance(payload.get("params"), dict) else {}
            raw_conn = payload.get("connection") if isinstance(payload.get("connection"), dict) else {}
            ledger_meta.update({"config_name": "直连上游参数", "model": raw_conn.get("model") or "", "stream": bool(raw_params.get("stream", False))})
        try:
            call_id = REPO.begin_chat_call(**ledger_meta)
        except Exception:
            traceback.print_exc()
            call_id = None
        try:
            resp, stream_enabled, body = upstream.open_chat_stream(payload)
        except upstream.UpstreamError as exc:
            self._chat_ledger_finish(call_id, started, status="error", error=self._ledger_error(getattr(exc, "message", exc)))
            status = exc.status if isinstance(exc.status, int) and 400 <= exc.status <= 599 else 502
            self._error(status, exc.message, upstreamStatus=exc.status, detail=exc.detail)
            return
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-store, no-cache, must-revalidate")
        self.send_header("X-Accel-Buffering", "no")
        self.send_header("Connection", "close")
        self.end_headers()
        status = "ok"
        ledger_error = ""
        usage_now: dict = {}
        output_chars = 0
        first_token_ms = None
        def mark(token: str):
            nonlocal output_chars, first_token_ms
            if not token:
                return
            output_chars += len(token)
            if first_token_ms is None:
                first_token_ms = max(0, int((time.monotonic() - started) * 1000))
        try:
            if stream_enabled:
                terminal_seen = False
                for event in upstream.iter_sse_data(resp):
                    if event.get("__done__"):
                        terminal_seen = True
                        break
                    if isinstance(event, dict) and event.get("choices"):
                        first_choice = event["choices"][0] if isinstance(event["choices"][0], dict) else {}
                        if first_choice.get("finish_reason") is not None:
                            terminal_seen = True
                    if isinstance(event, dict) and event.get("error") and not event.get("choices"):
                        err_obj = event["error"]
                        err_msg = err_obj.get("message") if isinstance(err_obj, dict) else str(err_obj)
                        status = "error"; ledger_error = self._ledger_error(err_msg)
                        self.wfile.write(b"data: " + _json_bytes({"error": f"upstream error: {err_msg}"}) + b"\n\n"); self.wfile.flush()
                        break
                    content, reasoning, usage = upstream.extract_delta(event)
                    if usage:
                        usage_now = usage
                    mark(content); mark(reasoning)
                    if content or reasoning or usage:
                        out = {"delta": content}
                        if reasoning: out["reasoning"] = reasoning
                        if usage: out["usage"] = usage
                        self.wfile.write(b"data: " + _json_bytes(out) + b"\n\n"); self.wfile.flush()
                if not terminal_seen and status == "ok":
                    raise RuntimeError("上游流提前结束，未收到完成标记")
            else:
                raw = resp.read(32 * 1024 * 1024)
                try: obj = json.loads(raw.decode("utf-8", "replace"))
                except Exception: obj = {"error": {"message": raw.decode("utf-8", "replace")[:2000]}}
                if isinstance(obj, dict) and obj.get("error"):
                    err = obj["error"].get("message") if isinstance(obj["error"], dict) else str(obj["error"])
                    status = "error"; ledger_error = self._ledger_error(err)
                    self.wfile.write(b"data: " + _json_bytes({"error": f"upstream error: {err}"}) + b"\n\n")
                else:
                    content, reasoning, usage = upstream.extract_delta(obj)
                    usage_now = usage or {}
                    mark(content); mark(reasoning)
                    out = {"delta": content}
                    if reasoning: out["reasoning"] = reasoning
                    if usage: out["usage"] = usage
                    self.wfile.write(b"data: " + _json_bytes(out) + b"\n\n")
            self.wfile.write(b"data: " + _json_bytes({"done": True}) + b"\n\n"); self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            status = "cancelled"; ledger_error = "客户端中途断开连接，已取消本次生成"
        except Exception as exc:
            traceback.print_exc()
            status = "error"; ledger_error = self._ledger_error(str(exc))
            try:
                self.wfile.write(b"data: " + _json_bytes({"error": f"proxy stream error: {exc}"}) + b"\n\n")
                self.wfile.write(b"data: " + _json_bytes({"done": True}) + b"\n\n"); self.wfile.flush()
            except Exception:
                pass
        finally:
            try: resp.close()
            except Exception: pass
            self._chat_ledger_finish(call_id, started, status=status, usage=usage_now, first_token_ms=first_token_ms, output_chars=output_chars, error=ledger_error)


class PluginHTTPServer(ThreadingHTTPServer):
    daemon_threads = True

    def process_request_thread(self, request, client_address):
        # The listening socket must stay plain TCP: accepting and handshaking must not serialize in the accept loop.
        ctx = getattr(self, "ssl_context", None)
        if ctx is not None:
            try:
                request.settimeout(10)
                request = ctx.wrap_socket(request, server_side=True)
                request.settimeout(None)
            except (ssl.SSLError, OSError, ValueError):
                try:
                    request.close()
                except OSError:
                    pass
                return
        try:
            super().process_request_thread(request, client_address)
        except (ssl.SSLError, OSError):
            try:
                request.close()
            except OSError:
                pass

    def server_close(self):
        manager = getattr(self, "plugin_manager", None)
        if manager is not None:
            try:
                manager.shutdown()
            except Exception:
                traceback.print_exc()
        super().server_close()


class PluginHTTPServerV6(PluginHTTPServer):
    address_family = socket.AF_INET6


def create_server(host: str = "127.0.0.1", port: int = 8765, site_dir: str | None = None, data_dir: str | None = None, auth_enabled: bool | None = None,
                  plugins_dir: str | None = None, package_dir: str | None = None, tls_cert: str | None = None, tls_key: str | None = None):
    global REPO, SITE_DIR, AUTH, STAGE, PLUGIN_MANAGER, ST_COMPAT_MANAGER, SUMMARY_ADAPTER, CHAT_MEDIA, CHAT_ORCHESTRATOR
    native_gate = native_auth_mode.resolve()
    if native_gate is not None and not native_auth_mode.is_loopback_bind_host(host):
        raise native_auth_mode.NativeAuthError("native mode only binds loopback hosts: 127.0.0.1 or ::1")
    if data_dir:
        REPO = Repo(data_dir)
    REPO.init()
    SUMMARY_ADAPTER = SummaryceptionAdapter(REPO, data_dir=getattr(REPO, "data_dir", data_dir))
    CHAT_MEDIA = ChatMediaManager(REPO, start_worker=os.environ.get("LIN_TAVERN_CHAT_MEDIA_WORKER", "1") != "0")
    CHAT_MEDIA.start()
    CHAT_ORCHESTRATOR = ChatToolOrchestrator(REPO, CHAT_MEDIA)
    if site_dir:
        SITE_DIR = pathlib.Path(site_dir).resolve()
    if auth_enabled is not None:
        AUTH.enabled = bool(auth_enabled)
    STAGE = None
    server = (PluginHTTPServerV6 if host == "::1" else PluginHTTPServer)((host, port), Handler)
    server.native_auth = native_gate  # type: ignore[attr-defined]
    server.card_stage_generation = card_stage_generation_http.CardStageGenerationService(REPO)  # type: ignore[attr-defined]
    server.daemon_threads = True
    cert = tls_cert or os.environ.get("LIN_TAVERN_TLS_CERT") or ""
    key = tls_key or os.environ.get("LIN_TAVERN_TLS_KEY") or ""
    if bool(cert) != bool(key):
        server.server_close()
        raise ValueError("both LIN_TAVERN_TLS_CERT and LIN_TAVERN_TLS_KEY are required")
    server.tls_enabled = bool(cert and key)  # type: ignore[attr-defined]
    if server.tls_enabled:
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.minimum_version = ssl.TLSVersion.TLSv1_2
        ctx.load_cert_chain(certfile=cert, keyfile=key)
        server.ssl_context = ctx  # type: ignore[attr-defined]
    manager = PluginManager(data_dir=REPO.data_dir, plugins_dir=plugins_dir, package_dir=package_dir,
                            main_module=sys.modules[__name__], server=server, repo=REPO)
    PLUGIN_MANAGER = manager
    server.plugin_manager = manager  # type: ignore[attr-defined]
    server.stage = None  # type: ignore[attr-defined]
    raw_server_close = server.server_close

    def close_server_and_plugins():
        try:
            manager.shutdown()
        finally:
            try:
                if CHAT_MEDIA is not None: CHAT_MEDIA.shutdown()
            finally:
                try:
                    service = getattr(server, "card_stage_generation", None)
                    if service is not None:
                        service.close(wait_timeout=0.2)
                finally:
                    raw_server_close()

    server.server_close = close_server_and_plugins  # type: ignore[method-assign]
    try:
        manager.initialize()
    except Exception:
        traceback.print_exc()
        server.server_close()
        raise
    STAGE = manager.stage_service
    ST_COMPAT_MANAGER = STCompatManager(data_dir=REPO.data_dir)
    server.st_compat_manager = ST_COMPAT_MANAGER  # type: ignore[attr-defined]
    if SUMMARY_ADAPTER is not None:
        SUMMARY_ADAPTER.set_attachment_check(lambda: any(item.get("enabled") and (item.get("compatibility", {}).get("adapter") or {}).get("mode") == "experimental-ui-only" for item in ST_COMPAT_MANAGER.state().get("items", [])))
    return server


def main(argv=None):
    parser = argparse.ArgumentParser(description="ITavern normalized backend")
    parser.add_argument("--host", default=os.environ.get("HOST", "127.0.0.1"))
    parser.add_argument("--port", type=int, default=int(os.environ.get("PORT", "8765")))
    parser.add_argument("--site-dir", default=os.environ.get("LIN_TAVERN_SITE") or str(ROOT / "dist"))
    parser.add_argument("--data-dir", default=os.environ.get("LIN_TAVERN_DATA_DIR") or str(ROOT / "data"))
    parser.add_argument("--auth-required", action="store_true")
    args = parser.parse_args(argv)
    server = create_server(args.host, args.port, args.site_dir, args.data_dir, True if args.auth_required else None)
    print(f"ITavern normalized backend: http://{args.host}:{args.port}/ (site={SITE_DIR}, db={REPO.db_path})", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
