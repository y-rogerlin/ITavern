#!/usr/bin/env python3
"""ITavern full-stack server: static frontend + local JSON API + real model proxy."""
from __future__ import annotations

import argparse
import json
import mimetypes
import os
import pathlib
import re
import sys
import threading
import time
import traceback
from email.parser import BytesParser
from email.policy import default as email_policy
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit

try:  # supports both `python -m server.http_server` and `python server/http_server.py`
    from . import auth, importers, upstream
    from .store import BASE_DIR, Store
except ImportError:  # pragma: no cover - direct script execution path
    import auth  # type: ignore
    import importers  # type: ignore
    import upstream  # type: ignore
    from store import BASE_DIR, Store  # type: ignore

SITE_DIR = pathlib.Path(os.environ.get("LIN_TAVERN_SITE") or BASE_DIR).resolve()
STORE = Store(os.environ.get("LIN_TAVERN_DATA_DIR") or None)
AUTH = auth.AuthGate(
    enabled=os.environ.get("LIN_TAVERN_AUTH_REQUIRED", "0") == "1",
    auth_file=os.environ.get("LIN_TAVERN_AUTH_FILE") or str(BASE_DIR / "auth.json"),
    login_page=os.environ.get("LIN_TAVERN_LOGIN_PAGE") or str(BASE_DIR / "deploy" / "login.html"),
    session_ttl=int(os.environ.get("LIN_TAVERN_SESSION_TTL", str(7 * 24 * 3600)) or 7 * 24 * 3600),
)
PENDING: dict[str, dict] = {}
PENDING_LOCK = threading.Lock()
PENDING_TTL = 2 * 60 * 60


def _json_bytes(obj) -> bytes:
    return json.dumps(obj, ensure_ascii=False).encode("utf-8")


def _cleanup_pending():
    now = time.time()
    with PENDING_LOCK:
        for key in [k for k, v in PENDING.items() if now - v.get("created", 0) > PENDING_TTL]:
            PENDING.pop(key, None)


def _backfill_character_media(state: dict) -> bool:
    """Populate avatar/preview fields for characters imported before this UI field existed."""
    changed = False
    by_file: dict[str, dict] = {}
    for ch in state.get("characters", {}).get("items", []):
        src = ch.get("source") or {}
        file_id = src.get("rawFileId") or ""
        fmt = str(src.get("format") or "").upper()
        if file_id and "PNG" in fmt and not ch.get("avatar"):
            ch["avatar"] = f"/api/files/{file_id}"
            ch.setdefault("avatarKind", "png-cover")
            changed = True
        if file_id:
            by_file[file_id] = ch
        if not ch.get("previewText"):
            preview = ch.get("description") or ch.get("creatorNotes") or ((ch.get("greetings") or [""])[0])
            preview = str(preview or "").strip()
            if preview:
                ch["previewText"] = preview[:420].rstrip() + ("…" if len(preview) > 420 else "")
                changed = True
    for row in state.get("importState", {}).get("rows", []):
        if row.get("type") != "角色卡" or not row.get("fileId"):
            continue
        ch = by_file.get(row["fileId"])
        if not ch:
            continue
        if ch.get("avatar") and not row.get("avatar"):
            row["avatar"] = ch["avatar"]
            row["hasAvatar"] = True
            changed = True
        if ch.get("previewText") and not row.get("previewText"):
            row["previewText"] = ch["previewText"]
            row["previewLabel"] = "角色简介"
            changed = True
    return changed


class Handler(BaseHTTPRequestHandler):
    server_version = "LinTavern/0.5"
    protocol_version = "HTTP/1.0"

    # ----- helpers --------------------------------------------------------------------
    def log_message(self, fmt, *args):
        sys.stdout.write("[lin-tavern] %s %s\n" % (self.address_string(), fmt % args))
        sys.stdout.flush()

    def _cors_headers(self):
        # Same-origin only; deliberately not a permissive CORS proxy.
        return None

    def _send(self, status: int, body: bytes, ctype: str = "application/octet-stream", extra: dict | None = None):
        if isinstance(body, str):
            body = body.encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store, max-age=0")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _json(self, status: int, obj, extra: dict | None = None):
        self._send(status, _json_bytes(obj), "application/json; charset=utf-8", extra)

    def _error_json(self, status: int, message: str, **more):
        payload = {"error": message}
        payload.update({k: v for k, v in more.items() if v is not None})
        self._json(status, payload)

    def _read_body(self, limit: int = 80 * 1024 * 1024) -> bytes:
        try:
            length = int(self.headers.get("Content-Length") or "0")
        except ValueError:
            length = 0
        if length < 0:
            length = 0
        if length > limit:
            raise ValueError(f"请求体超过 {limit // (1024 * 1024)} MB 上限")
        return self.rfile.read(length) if length else b""

    def _read_json(self, limit: int = 70 * 1024 * 1024):
        raw = self._read_body(limit)
        if not raw:
            return {}
        try:
            return json.loads(raw.decode("utf-8"))
        except Exception as exc:
            raise ValueError(f"JSON 请求体无效：{exc}")

    def _serve_static(self, path: str):
        if path == "/":
            path = "/index.html"
        if path not in ("/index.html",) and not path.startswith("/assets/"):
            self._send(404, "Not found", "text/plain; charset=utf-8")
            return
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
        if target.suffix == ".js":
            ctype = "text/javascript; charset=utf-8"
        elif target.suffix == ".css":
            ctype = "text/css; charset=utf-8"
        elif target.suffix == ".html":
            ctype = "text/html; charset=utf-8"
        elif target.suffix == ".woff2":
            ctype = "font/woff2"
        elif target.suffix == ".svg":
            ctype = "image/svg+xml; charset=utf-8"
        self._send(200, target.read_bytes(), ctype)

    # ----- GET ------------------------------------------------------------------------
    def do_GET(self):
        path = urlsplit(self.path).path
        try:
            if path == "/api/health":
                if not AUTH.enabled or AUTH.is_authenticated(self):
                    self._json(200, {"ok": True, "app": "lin-tavern", "version": "0.5.0", "auth": "required" if AUTH.enabled else "disabled", "storage": STORE.info()})
                else:
                    self._json(200, {"ok": True, "app": "lin-tavern", "version": "0.5.0", "auth": "required"})
                return
            if path == "/login":
                AUTH.handle_login_get(self)
                return
            if path == "/logout":
                AUTH.handle_logout(self)
                return
            if not AUTH.guard(self, is_api=path.startswith("/api/") or path == "/assets/runtime.js"):
                return
            if path == "/api/state":
                state, revision, updated_at = STORE.get_state()
                if _backfill_character_media(state):
                    saved = STORE.save_state(state, reason="media-backfill")
                    revision = saved["revision"]
                    updated_at = saved["updatedAt"]
                self._json(200, {"state": state, "revision": revision, "updatedAt": updated_at})
                return
            if path.startswith("/api/files/"):
                file_id = path[len("/api/files/"):].strip("/")
                if not re.fullmatch(r"[A-Za-z0-9_-]{1,80}", file_id or ""):
                    self._error_json(404, "文件不存在")
                    return
                result = STORE.read_file_bytes(file_id)
                if result is None:
                    self._error_json(404, "文件不存在")
                    return
                data, record = result
                suffix = pathlib.Path(record.get("filename") or "").suffix.lower()
                ctype = mimetypes.guess_type(record.get("filename") or "")[0] or record.get("mime") or ""
                if suffix == ".png":
                    ctype = "image/png"
                if not (str(ctype).startswith("image/") and suffix in (".png", ".jpg", ".jpeg", ".webp", ".gif")):
                    self._error_json(404, "文件不是可显示的图片")
                    return
                self._send(200, data, ctype)
                return
            if path == "/api/import/recent":
                self._json(200, {"imports": STORE.recent_imports()})
                return
            if path == "/assets/runtime.js":
                js = "window.LIN_SERVER_MODE = true; window.LIN_APP_VERSION = '0.5.0'; window.LIN_AUTH_REQUIRED = %s;\n" % ("true" if AUTH.enabled else "false")
                self._send(200, js, "text/javascript; charset=utf-8")
                return
            if path.startswith("/api/"):
                self._error_json(404, "接口不存在")
                return
            if self.command == "HEAD":
                # Reuse static logic without body writing by temporarily marking command.
                self._serve_static(path)
                return
            self._serve_static(path)
        except Exception as exc:
            traceback.print_exc()
            self._error_json(500, f"服务器错误：{exc}")

    def do_HEAD(self):
        self.do_GET()

    # ----- PUT ------------------------------------------------------------------------
    def do_PUT(self):
        path = urlsplit(self.path).path
        try:
            if not AUTH.guard(self, is_api=True):
                return
            if path == "/api/state":
                payload = self._read_json(70 * 1024 * 1024)
                state = payload.get("state") if isinstance(payload, dict) else None
                if not isinstance(state, dict):
                    self._error_json(400, "state 必须是 JSON 对象")
                    return
                result = STORE.save_state(state, reason="client-save")
                self._json(200, {"ok": True, **result})
                return
            self._error_json(404, "接口不存在")
        except ValueError as exc:
            self._error_json(400, str(exc))
        except Exception as exc:
            traceback.print_exc()
            self._error_json(500, f"服务器错误：{exc}")

    # ----- POST -----------------------------------------------------------------------
    def do_POST(self):
        path = urlsplit(self.path).path
        try:
            if path == "/login":
                AUTH.handle_login_post(self)
                return
            if path == "/logout":
                AUTH.handle_logout(self)
                return
            if not AUTH.guard(self, is_api=True):
                return
            if path == "/api/state/reset":
                payload = self._read_json(1024 * 1024)
                if not (isinstance(payload, dict) and payload.get("confirm") is True):
                    self._error_json(400, "需要 confirm: true 才能重置演示数据")
                    return
                result = STORE.reset_state()
                self._json(200, {"ok": True, **result})
                return
            if path == "/api/import/preview":
                self._handle_import_preview()
                return
            if path == "/api/import/commit":
                self._handle_import_commit()
                return
            if path == "/api/connections/test":
                self._handle_connection_test()
                return
            if path == "/api/chat/completions":
                self._handle_chat()
                return
            self._error_json(404, "接口不存在")
        except ValueError as exc:
            self._error_json(400, str(exc))
        except Exception as exc:
            traceback.print_exc()
            self._error_json(500, f"服务器错误：{exc}")

    # ----- import ---------------------------------------------------------------------
    def _multipart_files(self):
        ctype = self.headers.get("Content-Type", "")
        if not ctype.lower().startswith("multipart/form-data"):
            raise ValueError("需要 multipart/form-data 上传")
        body = self._read_body()
        message = BytesParser(policy=email_policy).parsebytes(
            b"Content-Type: " + ctype.encode("utf-8", "replace") + b"\r\nMIME-Version: 1.0\r\n\r\n" + body
        )
        files = []
        if not message.is_multipart():
            raise ValueError("上传内容不是 multipart/form-data")
        for part in message.iter_parts():
            filename = part.get_filename()
            if not filename:
                continue
            content = part.get_payload(decode=True)
            if content is None:
                continue
            files.append((pathlib.Path(filename).name, content, part.get_content_type() or "application/octet-stream"))
        if not files:
            raise ValueError("没有收到文件")
        if len(files) > 40:
            raise ValueError("一次最多上传 40 个文件")
        return files

    def _handle_import_preview(self):
        _cleanup_pending()
        files = self._multipart_files()
        rows = []
        for filename, content, mime in files:
            file_id = importers.new_id("f")[2:]
            try:
                STORE.save_upload(file_id, filename, content, mime)
            except Exception as exc:
                rows.append({"id": f"imp-{file_id}", "name": filename, "type": "未识别", "format": "未保存", "size": importers.human_size(len(content)), "status": "error", "selected": False, "summary": f"保存上传失败：{exc}", "target": "—", "glyph": "!", "tone": "red", "fields": "—", "mapped": 0, "unknown": 0, "mappingRows": [], "warnings": [str(exc)]})
                continue
            parsed = importers.parse_file(file_id, filename, content)
            row = parsed["row"]
            rows.append(row)
            if parsed.get("ok") and parsed.get("payload") is not None:
                with PENDING_LOCK:
                    PENDING[row["id"]] = {"created": time.time(), "fileId": file_id, "filename": filename, "payload": parsed["payload"], "rowId": row["id"]}
            STORE.log_import(filename, row.get("type", "未识别"), "preview-ready" if parsed.get("ok") else "preview-error", row.get("summary", ""))
        self._json(200, {"ok": True, "rows": rows})

    def _handle_import_commit(self):
        payload = self._read_json(4 * 1024 * 1024)
        ids = payload.get("ids") if isinstance(payload, dict) else None
        if not isinstance(ids, list) or not ids:
            self._error_json(400, "请选择要导入的文件")
            return
        ids = [str(x) for x in ids[:80]]
        state, _revision, _updated = STORE.get_state()
        results = []
        success_ids = set()
        failure_ids = {}
        with PENDING_LOCK:
            entries = {pid: PENDING.pop(pid, None) for pid in ids}
        for pid in ids:
            entry = entries.get(pid)
            if not entry:
                results.append({"id": pid, "ok": False, "error": "预览已过期或服务端重启，请重新添加文件"})
                failure_ids[pid] = "预览已过期，请重新添加文件"
                continue
            try:
                summary = importers.apply_payload(state, entry["payload"], entry.get("filename", ""))
                results.append({"id": pid, "ok": True, **summary})
                success_ids.add(pid)
                STORE.log_import(entry.get("filename", ""), summary.get("kind", ""), "imported", summary.get("name", ""))
            except Exception as exc:
                results.append({"id": pid, "ok": False, "error": f"写入失败：{exc}"})
                failure_ids[pid] = str(exc)
        # Update queue rows on the persisted document and keep a simple history entry.
        ui = state.setdefault("importState", {})
        rows = ui.setdefault("rows", [])
        for row in rows:
            rid = row.get("id")
            if rid in success_ids:
                row["status"] = "imported"
                row["selected"] = False
                row["summary"] = (row.get("summary") or "") + " · 已写入本机"
            elif rid in failure_ids:
                row["status"] = "error"
                row["selected"] = False
                row["summary"] = failure_ids[rid]
        ui["importing"] = False
        ui["token"] = None
        if success_ids:
            history = ui.setdefault("history", [])
            history.insert(0, {"id": importers.new_id("h"), "text": f"刚刚 · {len(success_ids)} 个文件 · 导入成功", "rows": len(success_ids)})
            history[:] = history[:30]
        saved = STORE.save_state(state, reason="import-commit")
        self._json(200, {"ok": True, "state": state, "results": results, **saved})

    def _handle_connection_test(self):
        payload = self._read_json(2 * 1024 * 1024)
        if not isinstance(payload, dict):
            raise ValueError("请求格式无效")
        conn = payload.get("connection") if isinstance(payload.get("connection"), dict) else payload
        try:
            result = upstream.test_connection(
                str(conn.get("baseUrl") or ""),
                str(conn.get("apiKey") or ""),
                str(conn.get("model") or ""),
                timeout=conn.get("timeout", upstream.DEFAULT_TIMEOUT),
                proxy=str(conn.get("proxy") or ""),
            )
        except upstream.UpstreamError as exc:
            result = {"ok": False, "error": exc.message, "status": exc.status, "detail": exc.detail}
        self._json(200, result)

    # ----- chat -----------------------------------------------------------------------
    def _handle_chat(self):
        payload = self._read_json(16 * 1024 * 1024)
        if not isinstance(payload, dict):
            raise ValueError("请求格式无效")
        try:
            resp, stream_enabled, body = upstream.open_chat_stream(payload)
        except upstream.UpstreamError as exc:
            status = exc.status if isinstance(exc.status, int) and 400 <= exc.status < 600 else 502
            self._error_json(status, exc.message, upstreamStatus=exc.status, detail=exc.detail)
            return
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-store, no-cache, must-revalidate")
        self.send_header("X-Accel-Buffering", "no")
        self.send_header("Connection", "close")
        self.end_headers()
        try:
            if stream_enabled:
                saw_done = False
                for event in upstream.iter_sse_data(resp):
                    if event.get("__done__"):
                        saw_done = True
                        break
                    content, reasoning, usage = upstream.extract_delta(event)
                    if content or reasoning or usage:
                        out = {"delta": content}
                        if reasoning:
                            out["reasoning"] = reasoning
                        if usage:
                            out["usage"] = usage
                        self.wfile.write(b"data: " + _json_bytes(out) + b"\n\n")
                        self.wfile.flush()
                if not saw_done:
                    pass
            else:
                raw = resp.read(32 * 1024 * 1024)
                try:
                    obj = json.loads(raw.decode("utf-8", "replace"))
                except Exception:
                    obj = {"error": {"message": raw.decode("utf-8", "replace")[:2000]}}
                if isinstance(obj, dict) and obj.get("error"):
                    err = obj["error"].get("message") if isinstance(obj["error"], dict) else str(obj["error"])
                    self.wfile.write(b"data: " + _json_bytes({"error": f"上游返回错误：{err}"}) + b"\n\n")
                else:
                    content, reasoning, usage = upstream.extract_delta(obj)
                    out = {"delta": content}
                    if reasoning:
                        out["reasoning"] = reasoning
                    if usage:
                        out["usage"] = usage
                    self.wfile.write(b"data: " + _json_bytes(out) + b"\n\n")
            self.wfile.write(b"data: " + _json_bytes({"done": True}) + b"\n\n")
            self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as exc:
            traceback.print_exc()
            try:
                self.wfile.write(b"data: " + _json_bytes({"error": f"代理流错误：{exc}"}) + b"\n\n")
                self.wfile.write(b"data: " + _json_bytes({"done": True}) + b"\n\n")
                self.wfile.flush()
            except Exception:
                pass
        finally:
            try:
                resp.close()
            except Exception:
                pass


def create_server(host: str = "127.0.0.1", port: int = 8765) -> ThreadingHTTPServer:
    STORE.init()
    server = ThreadingHTTPServer((host, port), Handler)
    server.daemon_threads = True
    return server


def main(argv=None):
    global SITE_DIR, STORE, AUTH
    parser = argparse.ArgumentParser(description="ITavern full-stack server")
    parser.add_argument("--host", default=os.environ.get("HOST", "127.0.0.1"))
    parser.add_argument("--port", type=int, default=int(os.environ.get("PORT", "8765")))
    parser.add_argument("--site-dir", default=str(SITE_DIR))
    parser.add_argument("--data-dir", default=str(STORE.data_dir))
    parser.add_argument("--auth-required", action="store_true", help="enable the optional server-side login gate")
    args = parser.parse_args(argv)
    SITE_DIR = pathlib.Path(args.site_dir).resolve()
    STORE = Store(args.data_dir)
    STORE.init()
    if args.auth_required:
        AUTH.enabled = True
    server = ThreadingHTTPServer((args.host, args.port), Handler)
    server.daemon_threads = True
    print(f"ITavern full-stack server: http://{args.host}:{args.port}/  (site={SITE_DIR}, data={STORE.data_dir})", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
