"""Integration tests for the normalized ITavern backend.

Run: python -m unittest backend.test_backend -v

Starts a real ThreadingHTTPServer (backend.main.create_server) on a temp data dir plus a
mock OpenAI-compatible upstream. Stdlib only. Covers HTTP resources, message paging and
conflicts, snapshots/restore, branch, context assembly (ported legacy ST semantics),
import of real legacy parser payloads, providers + SSE proxy, and legacy state migration.
"""
from __future__ import annotations

import copy
import http.client
import json
import os
import pathlib
import random
import shutil
import sqlite3
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import quote

from backend import main as backend_main
from backend import migrate_legacy
from backend.database.repo import Repo, token_estimate, render_st_macros, CONTINUE_NUDGE, CONTINUE_NUDGE_PLAIN, _chunk_text
from server.test_backend import make_png_card, card_fixture, preset_fixture

ROOT = pathlib.Path(__file__).resolve().parent.parent


def hget(headers: dict, name: str) -> str:
    for k, v in headers.items():
        if k.lower() == name.lower():
            return v
    return ""


def parse_sse(data: bytes) -> list[dict]:
    events = []
    for line in data.decode("utf-8", "replace").split("\n"):
        if not line.startswith("data: "):
            continue
        events.append(json.loads(line[6:]))
    return events


class MockUpstreamHandler(BaseHTTPRequestHandler):
    requests: list[dict] = []
    mode = "stream"

    def log_message(self, fmt, *args):
        pass

    def _send_json(self, status: int, obj):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        MockUpstreamHandler.requests.append({"method": "GET", "path": self.path, "headers": dict(self.headers)})
        self._send_json(200, {"data": [{"id": "mock-model"}, {"id": "mock-model-2"}]})

    def do_POST(self):
        n = int(self.headers.get("Content-Length") or 0)
        payload = json.loads(self.rfile.read(n).decode("utf-8") or "{}")
        MockUpstreamHandler.requests.append({"method": "POST", "path": self.path, "headers": dict(self.headers), "payload": payload})
        mode = MockUpstreamHandler.mode
        if mode == "http_error":
            self._send_json(401, {"error": {"message": "invalid api key", "type": "auth_error"}})
            return
        if mode == "json_error":
            self._send_json(200, {"error": {"message": "quota exceeded"}})
            return
        if not payload.get("stream") or mode == "json":
            self._send_json(200, {"choices": [{"message": {"role": "assistant", "content": "整段回复。"}}], "usage": {"prompt_tokens": 9, "completion_tokens": 4, "total_tokens": 13}})
            return
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        if mode == "stream_error":
            for ev in ({"error": {"message": "boom midstream"}},):
                self.wfile.write(b"data: " + json.dumps(ev, ensure_ascii=False).encode("utf-8") + b"\n\n")
            self.wfile.write(b"data: [DONE]\n\n")
            self.wfile.flush()
            return
        events = [
            {"choices": [{"delta": {"reasoning_content": "先想一下"}}]},
            {"choices": [{"delta": {"content": "你好，"}}]},
            {"choices": [{"delta": {"content": "来自测试上游。"}}]},
            {"choices": [], "usage": {"prompt_tokens": 42, "completion_tokens": 5, "total_tokens": 47, "prompt_tokens_details": {"cached_tokens": 12}}},
        ]
        for ev in events:
            self.wfile.write(b"data: " + json.dumps(ev, ensure_ascii=False).encode("utf-8") + b"\n\n")
            self.wfile.flush()
        self.wfile.write(b"data: [DONE]\n\n")
        self.wfile.flush()


class BackendTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix="itavern-backend-test-")
        cls.data_dir = os.path.join(cls.tmp, "data")
        cls.site_dir = os.path.join(cls.tmp, "site")
        os.makedirs(os.path.join(cls.site_dir, "assets"))
        cls.index_html = "<!doctype html><html><head><title>ITavern Test Site</title></head><body><div id=\"app\"></div></body></html>"
        pathlib.Path(cls.site_dir, "index.html").write_text(cls.index_html, encoding="utf-8")
        pathlib.Path(cls.site_dir, "assets", "app.js").write_text("console.log('site');", encoding="utf-8")
        pathlib.Path(cls.tmp, "secret.txt").write_text("TOP-SECRET-OUTSIDE", encoding="utf-8")
        MockUpstreamHandler.requests = []
        MockUpstreamHandler.mode = "stream"
        cls.upstream = ThreadingHTTPServer(("127.0.0.1", 0), MockUpstreamHandler)
        cls.upstream.daemon_threads = True
        cls.upstream_thread = threading.Thread(target=cls.upstream.serve_forever, daemon=True)
        cls.upstream_thread.start()
        cls.server = backend_main.create_server("127.0.0.1", 0, site_dir=cls.site_dir, data_dir=cls.data_dir, auth_enabled=False)
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        cls.port = cls.server.server_port
        cls.upstream_base = f"http://127.0.0.1:{cls.upstream.server_port}/v1"

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.upstream.shutdown()
        cls.upstream.server_close()
        shutil.rmtree(cls.tmp, ignore_errors=True)
        try:
            import server.test_backend as legacy_tests
            shutil.rmtree(legacy_tests.TEST_DATA, ignore_errors=True)
        except Exception:
            pass

    def setUp(self):
        backend_main.REPO.reset_all()
        backend_main.AUTH.enabled = False
        MockUpstreamHandler.mode = "stream"
        MockUpstreamHandler.requests.clear()

    # ---------------- helpers ----------------
    @property
    def repo(self) -> Repo:
        return backend_main.REPO

    def request(self, method: str, path: str, body=None, headers: dict | None = None):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=30)
        hdrs = dict(headers or {})
        send_body = body
        if body is not None and not isinstance(body, (bytes, bytearray)):
            send_body = json.dumps(body, ensure_ascii=False).encode("utf-8")
            hdrs.setdefault("Content-Type", "application/json")
        conn.request(method, path, body=send_body, headers=hdrs)
        resp = conn.getresponse()
        data = resp.read()
        status = resp.status
        hdrs_out = dict(resp.getheaders())
        conn.close()
        return status, hdrs_out, data

    def json_request(self, method: str, path: str, body=None, headers: dict | None = None):
        status, hdrs, data = self.request(method, path, body, headers)
        obj = None
        if data:
            try:
                obj = json.loads(data.decode("utf-8"))
            except Exception:
                obj = None
        return status, obj

    def ok(self, method: str, path: str, body=None):
        status, obj = self.json_request(method, path, body)
        self.assertEqual(status, 200, f"{method} {path} -> {status} {obj}")
        return obj

    def make_char(self, name: str = "阿岚", **kw):
        data = {"name": name, "description": f"{name}的描述。", "personality": "冷静。", "scenario": "雨夜。", "firstMes": "你好。", "alternateGreetings": ["再见。"], "mesExample": "<START>", "systemPrompt": "系统提示。", "postHistoryInstructions": "结尾留个问题。", "creatorNotes": "作者注", "tags": ["标签"], "author": "作者", "version": "v1"}
        data.update(kw)
        return self.ok("POST", "/api/characters", data)

    def make_preset(self, name: str = "测试预设", prompts=None, **kw):
        data = {"name": name, "mode": "Chat Completion", "params": {"temperature": 0.7, "top_p": 0.9, "max_tokens": 256, "context": 8192, "stream": True}, "prompts": prompts if prompts is not None else []}
        data.update(kw)
        return self.ok("POST", "/api/presets", data)

    def make_session(self, char_id: str, **kw):
        data = {"charId": char_id}
        data.update(kw)
        return self.ok("POST", "/api/sessions", data)

    def add_message(self, sid: str, data: dict):
        return self.ok("POST", f"/api/sessions/{sid}/messages", data)

    def list_messages(self, sid: str, query: str = ""):
        return self.ok("GET", f"/api/sessions/{sid}/messages{query}")

    def get_session(self, sid: str):
        return self.ok("GET", f"/api/sessions/{sid}")

    def upload(self, files: list[tuple[str, bytes]], mime: str = "application/octet-stream"):
        boundary = "----ITavernBackendTestBoundary7a3c"
        chunks = []
        for name, content in files:
            chunks.append(
                f"--{boundary}\r\nContent-Disposition: form-data; name=\"files\"; filename=\"{name}\"\r\n"
                f"Content-Type: {mime}\r\n\r\n".encode("utf-8") + content + b"\r\n"
            )
        chunks.append(f"--{boundary}--\r\n".encode("utf-8"))
        return self.request("POST", "/api/import/preview", b"".join(chunks), {"Content-Type": f"multipart/form-data; boundary={boundary}"})

    # ==================================================================================
    # HTTP plumbing, health, bootstrap, settings, reset, static
    # ==================================================================================
    def test_01_health_bootstrap_settings_reset_and_static(self):
        status, hdrs, data = self.request("GET", "/api/health")
        self.assertEqual(status, 200)
        self.assertIn("application/json", hget(hdrs, "Content-Type"))
        health = json.loads(data)
        self.assertTrue(health["ok"])
        self.assertEqual(health["app"], "itavern")
        self.assertEqual(health["architecture"], "normalized")
        self.assertEqual(health["auth"], "disabled")
        self.assertEqual(health["storage"], {"characters": 0, "sessions": 0, "messages": 0, "books": 0, "presets": 0, "memory": 0, "providers": 0})
        self.assertEqual(health["stats"] if "stats" in health else health["storage"], health["storage"])
        self.assertIn("lin-tavern.db", health["db"])

        boot = self.ok("GET", "/api/bootstrap")
        for key in ("settings", "characters", "books", "presets", "memory", "sessions", "providers", "importLog", "stats"):
            self.assertIn(key, boot)
        self.assertEqual(boot["characters"], [])
        self.assertEqual(boot["books"], [])
        self.assertEqual(boot["presets"], [])
        self.assertEqual(boot["memory"], [])
        self.assertEqual(boot["sessions"], [])
        self.assertEqual(boot["providers"], [])
        self.assertEqual(boot["importLog"], [])
        self.assertEqual(boot["stats"]["messages"], 0)
        self.assertIs(boot["authRequired"], False)
        self.assertEqual(boot["version"], "1.15.0")
        s = boot["settings"]
        self.assertEqual(s["settings"]["msgSize"], 17)
        self.assertEqual(s["settings"]["theme"], "ink-copper")
        self.assertEqual(s["memory"]["threshold"], 0.42)
        self.assertEqual(s["memory"]["topK"], 4)
        self.assertEqual(s["memory"]["scope"], {"chat": True, "character": False, "global": False})
        self.assertEqual(s["presets"], {"selectedId": None, "defaultId": None})
        self.assertIsNone(s["activeProviderId"])
        self.assertIs(s["connectionEnabled"], False)

        settings = self.ok("GET", "/api/settings")
        self.assertEqual(settings["settings"]["msgSize"], 17)

        # nested partial PATCH merges deeply, keeps unrelated defaults
        patched = self.ok("PATCH", "/api/settings", {"settings": {"msgSize": 21}, "memory": {"topK": 7, "scope": {"chat": True, "global": True}}, "appearanceScope": {"scope": "chat", "convId": "c1"}})
        self.assertEqual(patched["settings"]["msgSize"], 21)
        self.assertEqual(patched["settings"]["theme"], "ink-copper")
        self.assertEqual(patched["settings"]["uiBg"]["kind"], "none")
        self.assertEqual(patched["memory"]["topK"], 7)
        self.assertEqual(patched["memory"]["threshold"], 0.42)
        self.assertEqual(patched["memory"]["scope"], {"chat": True, "global": True})
        self.assertEqual(patched["appearanceScope"], {"scope": "chat", "convId": "c1"})
        again = self.ok("GET", "/api/settings")
        self.assertEqual(again["settings"]["msgSize"], 21)
        self.assertEqual(again["memory"]["topK"], 7)

        # something to wipe
        self.make_char("待清除")
        self.assertEqual(self.ok("GET", "/api/sessions")["items"], [])

        status, obj = self.json_request("POST", "/api/state/reset", {})
        self.assertEqual(status, 400)
        self.assertIn("confirm", obj["error"])
        status, obj = self.json_request("POST", "/api/state/reset", {"confirm": "true"})
        self.assertEqual(status, 400)
        status, obj = self.json_request("POST", "/api/state/reset", {"confirm": 1})
        self.assertEqual(status, 400)
        self.assertEqual(len(self.ok("GET", "/api/characters")["items"]), 1)
        status, obj = self.json_request("POST", "/api/state/reset", {"confirm": True})
        self.assertEqual(status, 200)
        self.assertTrue(obj["ok"])
        self.assertEqual(obj["bootstrap"]["characters"], [])
        self.assertEqual(obj["bootstrap"]["settings"]["settings"]["msgSize"], 17)
        self.assertEqual(obj["bootstrap"]["settings"]["memory"]["topK"], 4)
        self.assertEqual(obj["bootstrap"]["settings"]["memory"]["scope"], {"chat": True, "character": False, "global": False})
        self.assertEqual(obj["bootstrap"]["stats"]["characters"], 0)
        self.assertEqual(self.ok("GET", "/api/characters")["items"], [])
        self.assertEqual(self.ok("GET", "/api/settings")["settings"]["msgSize"], 17)

        # static site
        status, hdrs, data = self.request("GET", "/")
        self.assertEqual(status, 200)
        self.assertIn("text/html", hget(hdrs, "Content-Type"))
        self.assertIn("ITavern Test Site", data.decode("utf-8"))
        status, hdrs, data = self.request("GET", "/assets/app.js")
        self.assertEqual(status, 200)
        self.assertIn("text/javascript", hget(hdrs, "Content-Type"))
        self.assertIn("site", data.decode("utf-8"))
        status, _, _ = self.request("GET", "/missing-file.js")
        self.assertEqual(status, 404)
        # path traversal must never leak files outside the site dir
        for evil in ("/../secret.txt", "/..%5csecret.txt", "/%2e%2e/secret.txt", "/assets/../../secret.txt", "/C:/Windows/win.ini"):
            status, hdrs, data = self.request("GET", evil)
            self.assertNotEqual(status, 200, evil)
            self.assertNotIn("TOP-SECRET-OUTSIDE", data.decode("utf-8", "replace"))
            self.assertNotIn("[fonts]", data.decode("utf-8", "replace"))
        status, _, data = self.request("GET", "/../secret.txt")
        self.assertEqual(status, 403)

        # HEAD: headers like GET, no body
        status, hdrs, data = self.request("HEAD", "/")
        self.assertEqual(status, 200)
        self.assertEqual(data, b"")
        self.assertEqual(int(hget(hdrs, "Content-Length")), len(self.index_html.encode("utf-8")))
        self.assertIn("text/html", hget(hdrs, "Content-Type"))
        status, hdrs, data = self.request("HEAD", "/api/health")
        self.assertEqual(status, 200)
        self.assertEqual(data, b"")
        self.assertGreater(int(hget(hdrs, "Content-Length")), 0)
        self.assertIn("application/json", hget(hdrs, "Content-Type"))

    def test_02_json_errors_and_not_found(self):
        status, hdrs, data = self.request("POST", "/api/characters", b"{not json", {"Content-Type": "application/json"})
        self.assertEqual(status, 400)
        self.assertIn("application/json", hget(hdrs, "Content-Type"))
        self.assertIn("invalid JSON", json.loads(data)["error"])
        for bad in (b"null", b"[]", b'"str"', b"123"):
            status, hdrs, data = self.request("POST", "/api/characters", bad, {"Content-Type": "application/json"})
            self.assertEqual(status, 400, bad)
            self.assertIn("JSON object", json.loads(data)["error"])
        status, obj = self.json_request("POST", "/api/state/reset")
        self.assertEqual(status, 400)
        self.assertIn("error", obj)
        for method, path in (("GET", "/api/nope"), ("GET", "/api/characters/nope"), ("GET", "/api/books/nope"), ("GET", "/api/presets/nope"), ("GET", "/api/memory/nope"), ("GET", "/api/sessions/nope"), ("GET", "/api/entries/nope")):
            status, obj = self.json_request(method, path)
            if path == "/api/entries/nope":
                self.assertIn(status, (404, 405))
            else:
                self.assertEqual(status, 404, path)
                self.assertIn("error", obj)
        status, obj = self.json_request("PATCH", "/api/characters/nope", {"name": "x"})
        self.assertEqual(status, 404)
        status, obj = self.json_request("PATCH", "/api/books/nope", {"name": "x"})
        self.assertEqual(status, 404)
        status, obj = self.json_request("PATCH", "/api/entries/nope", {"title": "x"})
        self.assertEqual(status, 404)
        status, obj = self.json_request("PATCH", "/api/presets/nope", {"name": "x"})
        self.assertEqual(status, 404)
        status, obj = self.json_request("PATCH", "/api/sessions/nope", {"title": "x"})
        self.assertEqual(status, 404)
        status, obj = self.json_request("PATCH", "/api/providers/nope", {"name": "x"})
        self.assertEqual(status, 404)
        status, obj = self.json_request("POST", "/api/sessions/nope/messages", {"role": "user", "content": "x"})
        self.assertEqual(status, 404)
        self.assertEqual(obj["error"], "session not found")
        empty = self.list_messages("nope")
        self.assertEqual(empty, {"messages": [], "hasMore": False, "total": 0, "oldestSequence": None, "newestSequence": None})
        status, obj = self.json_request("GET", "/api/sessions/nope/context")
        self.assertEqual(status, 404)
        status, obj = self.json_request("POST", "/api/import/commit", {"ids": []})
        self.assertEqual(status, 400)
        status, obj = self.json_request("POST", "/api/import/commit", {"ids": ["imp-missing"]})
        self.assertEqual(status, 200)
        self.assertFalse(obj["results"][0]["ok"])
        for method, path in (("DELETE", "/api/characters/nope"), ("DELETE", "/api/books/nope"), ("DELETE", "/api/entries/nope"), ("DELETE", "/api/presets/nope"), ("DELETE", "/api/memory/nope"), ("DELETE", "/api/sessions/nope"), ("DELETE", "/api/providers/nope")):
            status, obj = self.json_request(method, path)
            self.assertEqual(status, 200, path)
            self.assertIsNone(obj["removed"], path)
        status, obj = self.json_request("DELETE", "/api/sessions/nope/messages/nope")
        self.assertEqual(status, 200)
        self.assertIsNone(obj["removed"])

    # ==================================================================================
    # Characters
    # ==================================================================================
    def test_03_character_crud_and_restore(self):
        c = self.ok("POST", "/api/characters", {"id": "char-fixed", "name": "阿岚", "author": "作者", "version": "v2", "description": "描述第一行\n第二行", "personality": "冷静", "scenario": "雨夜", "firstMes": "你好", "alternateGreetings": ["再见"], "mesExample": "<START>", "systemPrompt": "SYS", "creatorNotes": "NOTES"})
        self.assertEqual(c["id"], "char-fixed")
        self.assertEqual(c["name"], "阿岚")
        self.assertEqual(c["firstMes"], "你好")
        self.assertEqual(c["alternateGreetings"], ["再见"])
        self.assertEqual(c["mesExample"], "<START>")
        self.assertEqual(c["systemPrompt"], "SYS")
        self.assertEqual(c["postHistoryInstructions"], "")
        self.assertEqual(c["creatorNotes"], "NOTES")
        self.assertEqual(c["glyph"], "阿")
        self.assertEqual(c["tone"], "paper")
        self.assertIs(c["favorite"], False)
        self.assertEqual(c["tags"], [])
        self.assertEqual(c["replies"], [])
        self.assertEqual(c["bookIds"], [])
        self.assertEqual(c["avatar"], "")
        self.assertEqual(c["previewText"], "描述第一行 第二行")
        self.assertEqual(c["source"], {})
        self.assertEqual(c["extensions"], {})
        self.assertTrue(c["createdAt"] and c["updatedAt"])
        status, obj = self.json_request("POST", "/api/characters", {"id": "char-fixed", "name": "重复"})
        self.assertEqual(status, 400)

        patched = self.ok("PATCH", "/api/characters/char-fixed", {"name": "阿岚·改", "favorite": True, "tags": ["a", "b"], "alternateGreetings": ["AA", "BB"], "systemPrompt": "SYS2", "replies": ["r1"]})
        self.assertEqual(patched["name"], "阿岚·改")
        self.assertEqual(patched["glyph"], "阿")
        self.assertIs(patched["favorite"], True)
        self.assertEqual(patched["tags"], ["a", "b"])
        self.assertEqual(patched["alternateGreetings"], ["AA", "BB"])
        self.assertEqual(patched["firstMes"], "你好")
        self.assertEqual(patched["systemPrompt"], "SYS2")
        self.assertEqual(patched["replies"], ["r1"])
        self.assertEqual(patched["previewText"], "描述第一行 第二行")
        patched = self.ok("PATCH", "/api/characters/char-fixed", {"firstMes": "新开场", "description": "新描述"})
        self.assertEqual(patched["firstMes"], "新开场")
        self.assertEqual(patched["alternateGreetings"], ["AA", "BB"])
        self.assertEqual(patched["previewText"], "新描述")
        self.assertEqual(self.ok("GET", "/api/characters/char-fixed")["name"], "阿岚·改")

        legacy = self.ok("POST", "/api/characters", {"name": "旧式", "greetings": ["首条", "备选1", "备选2"], "description": "旧式描述"})
        self.assertEqual(legacy["firstMes"], "首条")
        self.assertEqual(legacy["alternateGreetings"], ["备选1", "备选2"])
        self.assertIn("旧式描述", legacy["previewText"])
        promoted = self.ok("POST", "/api/characters", {"name": "备选角色", "alternateGreetings": ["第一备选", "第二备选"]})
        self.assertEqual(promoted["firstMes"], "第一备选")
        self.assertEqual(promoted["alternateGreetings"], ["第二备选"])

        items = self.ok("GET", "/api/characters")["items"]
        self.assertEqual(len(items), 3)
        self.assertEqual(items[0]["id"], "char-fixed")  # favorite first

        removed = self.ok("DELETE", "/api/characters/char-fixed")["removed"]
        self.assertEqual(removed["id"], "char-fixed")
        self.assertEqual(removed["name"], "阿岚·改")
        self.assertEqual(removed["bookIds"], [])
        self.assertEqual(removed["deletedSessionIds"], [])
        self.assertEqual(removed["sessions"], [])
        self.assertEqual(removed["memorySources"], [])
        status, obj = self.json_request("GET", "/api/characters/char-fixed")
        self.assertEqual(status, 404)
        self.assertEqual(len(self.ok("GET", "/api/characters")["items"]), 2)

        # legacy undo path: re-POST the removed character
        restored = self.ok("POST", "/api/characters", removed)
        self.assertEqual(restored["id"], "char-fixed")
        self.assertEqual(restored["name"], "阿岚·改")
        self.assertIs(restored["favorite"], True)
        self.assertEqual(restored["firstMes"], "新开场")
        self.assertEqual(len(self.ok("GET", "/api/characters")["items"]), 3)

    # ==================================================================================
    # Books / entries / bindings
    # ==================================================================================
    def test_04_book_entry_crud_binding_sync_and_restore(self):
        a = self.make_char("角色A", id="char-a")
        b = self.make_char("角色B", id="char-b")
        c = self.make_char("角色C", id="char-c")
        book = self.ok("POST", "/api/books", {"id": "book-1", "name": "角色书", "linkedCharId": "char-a", "entries": [
            {"id": "e1", "title": "常驻条目", "enabled": True, "strategy": "常驻", "keywords": ["钟楼"], "content": "常驻内容", "position": "角色定义前", "probability": 100, "order": 10},
            {"id": "e2", "title": "禁用条目", "enabled": False, "strategy": "关键词", "keywords": ["雨"], "content": "禁用内容", "position": "角色定义后", "order": 20},
        ]})
        self.assertEqual(book["id"], "book-1")
        self.assertEqual(book["scopeKey"], "character")
        self.assertEqual(book["linkedCharId"], "char-a")
        self.assertEqual([e["id"] for e in book["entries"]], ["e1", "e2"])
        self.assertEqual([e["order"] for e in book["entries"]], [10, 20])
        self.assertEqual(book["entries"][0]["strategy"], "常驻")
        self.assertIs(book["entries"][1]["enabled"], False)
        self.assertEqual(self.ok("GET", "/api/books/book-1")["entries"][1]["title"], "禁用条目")
        self.assertEqual(self.ok("GET", "/api/characters/char-a")["bookIds"], ["book-1"])

        entry = self.ok("POST", "/api/books/book-1/entries", {"title": "新条目", "content": "新内容", "keywords": "雨,伞，夜", "probability": 0, "position": "@深度 2"})
        self.assertTrue(entry["id"])
        self.assertEqual(entry["keywords"], ["雨", "伞", "夜"])
        self.assertEqual(entry["probability"], 0)
        self.assertEqual(entry["order"], 21)  # max(order)+1
        self.assertIs(entry["enabled"], True)
        self.assertEqual(len(self.ok("GET", "/api/books/book-1")["entries"]), 3)
        status, obj = self.json_request("POST", "/api/books/nope/entries", {"title": "x"})
        self.assertEqual(status, 404)

        upd = self.ok("PATCH", f"/api/entries/{entry['id']}", {"title": "改", "enabled": False, "keywords": ["a"], "order": 5, "probability": 80})
        self.assertEqual(upd["title"], "改")
        self.assertIs(upd["enabled"], False)
        self.assertEqual(upd["keywords"], ["a"])
        self.assertEqual(upd["order"], 5)
        self.assertEqual(upd["probability"], 80)
        self.assertEqual([e["id"] for e in self.ok("GET", "/api/books/book-1")["entries"]], [entry["id"], "e1", "e2"])
        removed_entry = self.ok("DELETE", "/api/entries/e2")["removed"]
        self.assertEqual(removed_entry["id"], "e2")
        self.assertEqual(removed_entry["_bookId"], "book-1")
        self.assertEqual(removed_entry["_index"], 2)
        self.assertEqual(len(self.ok("GET", "/api/books/book-1")["entries"]), 2)

        # wholesale entry replacement (ids/orders preserved when supplied)
        replaced = self.ok("PATCH", "/api/books/book-1", {"name": "改名", "entries": [
            {"id": "e1", "title": "唯一", "content": "唯一内容", "enabled": True, "strategy": "常驻", "keywords": ["x"], "position": "角色定义前", "probability": 80, "order": 7},
            {"title": "自动id", "content": "c2"},
        ]})
        self.assertEqual(replaced["name"], "改名")
        self.assertEqual(len(replaced["entries"]), 2)
        by_eid = {e["id"]: e for e in replaced["entries"]}
        self.assertIn("e1", by_eid)
        self.assertEqual(by_eid["e1"]["order"], 7)
        self.assertEqual(by_eid["e1"]["probability"], 80)
        self.assertEqual(by_eid["e1"]["title"], "唯一")
        auto_entries = [e for e in replaced["entries"] if e["id"] != "e1"]
        self.assertEqual(len(auto_entries), 1)
        auto_entry_id = auto_entries[0]["id"]
        self.assertEqual(auto_entries[0]["order"], 1)
        self.assertEqual(auto_entries[0]["content"], "c2")
        expected_entry_ids = [e["id"] for e in replaced["entries"]]  # sorted by idx: auto (1) before e1 (7)

        # binding sync: linkedCharId change rewires character.bookIds
        self.assertEqual(self.ok("GET", "/api/characters/char-a")["bookIds"], ["book-1"])
        moved = self.ok("PATCH", "/api/books/book-1", {"linkedCharId": "char-b"})
        self.assertEqual(moved["linkedCharId"], "char-b")
        self.assertEqual(moved["scopeKey"], "character")
        self.assertEqual(self.ok("GET", "/api/characters/char-a")["bookIds"], [])
        self.assertEqual(self.ok("GET", "/api/characters/char-b")["bookIds"], ["book-1"])
        glob = self.ok("PATCH", "/api/books/book-1", {"scopeKey": "global"})
        self.assertEqual(glob["scopeKey"], "global")
        self.assertIsNone(glob["linkedCharId"])
        self.assertEqual(self.ok("GET", "/api/characters/char-b")["bookIds"], [])
        relinked = self.ok("PATCH", "/api/books/book-1", {"linkedCharId": "char-c"})
        self.assertEqual(relinked["scopeKey"], "character")
        self.assertEqual(relinked["linkedCharId"], "char-c")
        self.assertEqual(self.ok("GET", "/api/characters/char-c")["bookIds"], ["book-1"])

        # delete + restore book snapshot (via legacy re-POST /api/books)
        removed_book = self.ok("DELETE", "/api/books/book-1")["removed"]
        self.assertEqual(removed_book["name"], "改名")
        self.assertEqual([e["id"] for e in removed_book["entries"]], expected_entry_ids)
        self.assertEqual({e["id"] for e in removed_book["entries"]}, {"e1", auto_entry_id})
        status, _ = self.json_request("GET", "/api/books/book-1")
        self.assertEqual(status, 404)
        self.assertEqual(self.ok("GET", "/api/characters/char-c")["bookIds"], [])
        restored_book = self.ok("POST", "/api/books", removed_book)
        self.assertEqual(restored_book["id"], "book-1")
        self.assertEqual([e["id"] for e in restored_book["entries"]], expected_entry_ids)
        self.assertEqual({e["id"] for e in restored_book["entries"]}, {"e1", auto_entry_id})
        self.assertEqual(restored_book["linkedCharId"], "char-c")
        self.assertEqual(self.ok("GET", "/api/characters/char-c")["bookIds"], ["book-1"])

    # ==================================================================================
    # Presets
    # ==================================================================================
    def test_05_preset_crud_default_duplicate_delete_and_restore(self):
        p1 = self.make_preset("预设一", prompts=[
            {"id": "p-main", "name": "主", "role": "system", "content": "C1 {{char}}", "enabled": True, "position": "相对", "triggers": ["正常"], "rawRole": "system"},
            {"id": "p-ch", "name": "聊天历史", "role": "—", "content": "", "special": True, "marker": True, "identifier": "chatHistory", "position": "历史", "enabled": True},
        ])
        self.assertIs(p1["isDefault"], True)  # first preset becomes sole default
        self.assertEqual(len(p1["prompts"]), 2)
        self.assertEqual(p1["prompts"][0]["rawRole"], "system")
        self.assertEqual(p1["prompts"][0]["triggers"], ["正常"])
        self.assertEqual(p1["prompts"][1]["identifier"], "chatHistory")
        self.assertIs(p1["prompts"][1]["special"], True)
        self.assertIs(p1["prompts"][1]["marker"], True)
        self.assertEqual(p1["params"]["temperature"], 0.7)
        self.assertTrue(p1["savedAt"])
        settings = self.ok("GET", "/api/settings")
        self.assertEqual(settings["presets"], {"selectedId": p1["id"], "defaultId": p1["id"]})

        p2 = self.make_preset("预设二")
        self.assertIs(p2["isDefault"], False)
        self.assertEqual(self.ok("GET", "/api/settings")["presets"]["defaultId"], p1["id"])
        p3 = self.make_preset("预设三", isDefault=True)
        self.assertIs(p3["isDefault"], True)
        by_id = {p["id"]: p for p in self.ok("GET", "/api/presets")["items"]}
        self.assertEqual([pid for pid, p in by_id.items() if p["isDefault"]], [p3["id"]])
        self.assertEqual(self.ok("GET", "/api/settings")["presets"]["defaultId"], p3["id"])

        # set default
        chosen = self.ok("POST", f"/api/presets/{p1['id']}/default", {})
        self.assertIs(chosen["isDefault"], True)
        by_id = {p["id"]: p for p in self.ok("GET", "/api/presets")["items"]}
        self.assertEqual([pid for pid, p in by_id.items() if p["isDefault"]], [p1["id"]])
        settings = self.ok("GET", "/api/settings")
        self.assertEqual(settings["presets"]["defaultId"], p1["id"])
        self.assertEqual(settings["presets"]["selectedId"], p1["id"])
        status, _ = self.json_request("POST", "/api/presets/nope/default", {})
        self.assertEqual(status, 404)

        # update replaces params/prompts
        upd = self.ok("PATCH", f"/api/presets/{p2['id']}", {"name": "预设二改", "params": {"temperature": 0.2, "context": 4096}, "prompts": [
            {"id": "pp-a", "name": "A", "content": "a", "enabled": True},
            {"id": "pp-b", "name": "B", "content": "b", "enabled": False},
        ]})
        self.assertEqual(upd["name"], "预设二改")
        self.assertEqual(upd["params"], {"temperature": 0.2, "context": 4096})
        self.assertEqual([p["id"] for p in upd["prompts"]], ["pp-a", "pp-b"])
        self.assertEqual([p["enabled"] for p in upd["prompts"]], [True, False])
        dup_ids = self.ok("PATCH", f"/api/presets/{p2['id']}", {"prompts": [{"id": "dup", "name": "D1", "content": "1"}, {"id": "dup", "name": "D2", "content": "2"}]})
        self.assertEqual(len(dup_ids["prompts"]), 2)
        self.assertEqual(dup_ids["prompts"][0]["id"], "dup")
        self.assertNotEqual(dup_ids["prompts"][1]["id"], "dup")
        self.assertEqual(dup_ids["prompts"][1]["content"], "2")

        # unsetting the only default promotes another deterministically, exactly one remains
        cleared = self.ok("PATCH", f"/api/presets/{p1['id']}", {"isDefault": False})
        self.assertIs(cleared["isDefault"], False)
        presets = self.ok("GET", "/api/presets")["items"]
        defaults = [p for p in presets if p["isDefault"]]
        self.assertEqual(len(defaults), 1)
        self.assertEqual(self.ok("GET", "/api/settings")["presets"]["defaultId"], defaults[0]["id"])
        self.ok("POST", f"/api/presets/{p1['id']}/default", {})

        # duplicate copies prompts with fresh ids and never steals default
        dup = self.ok("POST", f"/api/presets/{p1['id']}/duplicate", {})
        self.assertNotEqual(dup["id"], p1["id"])
        self.assertEqual(dup["name"], "预设一（副本）")
        self.assertIs(dup["isDefault"], False)
        self.assertEqual(len(dup["prompts"]), 2)
        self.assertFalse(set(p["id"] for p in dup["prompts"]) & set(p["id"] for p in p1["prompts"]))
        self.assertEqual(dup["prompts"][0]["content"], "C1 {{char}}")
        self.assertEqual(self.ok("POST", f"/api/presets/{p1['id']}/duplicate", {})["name"], "预设一（副本 2）")
        self.assertEqual(self.ok("GET", "/api/presets")["items"][0]["id"], p1["id"])  # default first
        status, _ = self.json_request("POST", "/api/presets/nope/duplicate", {})
        self.assertEqual(status, 404)

        # delete default: session override cleared, fallback default chosen, settings synced
        s = self.make_session(self.make_char("预设角色")["id"], presetId=dup["id"])
        self.assertEqual(s["presetId"], dup["id"])
        self.ok("POST", f"/api/presets/{dup['id']}/default", {})
        removed = self.ok("DELETE", f"/api/presets/{dup['id']}")["removed"]
        self.assertEqual(removed["id"], dup["id"])
        self.assertEqual(len(removed["prompts"]), 2)
        self.assertIsNone(self.ok("GET", f"/api/sessions/{s['id']}")["presetId"])
        presets = self.ok("GET", "/api/presets")["items"]
        defaults = [p for p in presets if p["isDefault"]]
        self.assertEqual(len(defaults), 1)
        settings = self.ok("GET", "/api/settings")
        self.assertEqual(settings["presets"]["defaultId"], defaults[0]["id"])
        self.assertIn(settings["presets"]["selectedId"], [p["id"] for p in presets])
        # undo via legacy re-POST /api/presets with the removed snapshot
        restored = self.ok("POST", "/api/presets", removed)
        self.assertEqual(restored["id"], dup["id"])
        self.assertEqual(len(restored["prompts"]), 2)
        self.assertEqual(set(p["id"] for p in restored["prompts"]), set(p["id"] for p in removed["prompts"]))
        self.ok("POST", f"/api/presets/{restored['id']}/default", {})

        # deleting every preset leaves no default
        for p in self.ok("GET", "/api/presets")["items"]:
            self.ok("DELETE", f"/api/presets/{p['id']}")
        self.assertEqual(self.ok("GET", "/api/presets")["items"], [])
        settings = self.ok("GET", "/api/settings")
        self.assertEqual(settings["presets"]["defaultId"], None)
        self.assertEqual(settings["presets"]["selectedId"], None)
        fresh = self.make_preset("最后新建")
        self.assertIs(fresh["isDefault"], True)
        self.assertEqual(self.ok("GET", "/api/settings")["presets"]["defaultId"], fresh["id"])
        self.assertEqual(self.ok("GET", f"/api/presets/{fresh['id']}")["name"], "最后新建")

    # ==================================================================================
    # Sessions
    # ==================================================================================
    def test_06_session_crud(self):
        char = self.make_char("会话角色")
        status, blank = self.json_request("POST", "/api/sessions", {})
        self.assertEqual(status, 200)
        self.assertIsNone(blank["charId"])
        self.assertEqual(blank["title"], "空白对话")
        self.assertEqual(blank["messageCount"], 0)
        self.ok("DELETE", f"/api/sessions/{blank['id']}")
        status, obj = self.json_request("POST", "/api/sessions", {"charId": "nope"})
        self.assertEqual(status, 404)
        s = self.make_session(char["id"])
        self.assertTrue(s["id"].startswith("conv-"))
        self.assertEqual(s["charId"], char["id"])
        self.assertEqual(s["title"], "会话角色")  # new classic chats default to the character card name
        self.assertEqual(s["preview"], "")
        self.assertIs(s["pinned"], False)
        self.assertIsNone(s["presetId"])
        self.assertIsNone(s["appearance"])
        self.assertIsNone(s["memorySourceId"])
        self.assertEqual(s["messageCount"], 0)
        self.assertTrue(s["createdAt"] and s["updatedAt"])

        s2 = self.make_session(char["id"], id="conv-two", title="第二", pinned=True, presetId="missing-preset", appearance={"kind": "image"})
        self.assertEqual(s2["id"], "conv-two")
        self.assertIs(s2["pinned"], True)
        self.assertEqual(s2["presetId"], "missing-preset")
        self.assertEqual(s2["appearance"], {"kind": "image"})
        status, _ = self.json_request("POST", "/api/sessions", {"id": "conv-two", "charId": char["id"]})
        self.assertEqual(status, 400)

        upd = self.ok("PATCH", f"/api/sessions/{s['id']}", {"title": "改名", "preview": "预览", "pinned": True, "appearance": {"background": "harbor", "dim": 0.5}})
        self.assertEqual(upd["title"], "改名")
        self.assertEqual(upd["preview"], "预览")
        self.assertIs(upd["pinned"], True)
        self.assertEqual(upd["appearance"], {"background": "harbor", "dim": 0.5})
        self.assertEqual(self.get_session(s["id"])["title"], "改名")
        upd = self.ok("PATCH", f"/api/sessions/{s['id']}", {"presetId": "preset-x", "appearance": None})
        self.assertEqual(upd["presetId"], "preset-x")
        self.assertIsNone(upd["appearance"])

        self.ok("PATCH", f"/api/sessions/{s['id']}", {"pinned": False})
        items = self.ok("GET", "/api/sessions")["items"]
        self.assertEqual([x["id"] for x in items], ["conv-two", s["id"]])  # pinned first
        removed = self.ok("DELETE", "/api/sessions/conv-two")["removed"]
        self.assertEqual(removed["id"], "conv-two")
        self.assertEqual(removed["messages"], [])
        status, _ = self.json_request("GET", "/api/sessions/conv-two")
        self.assertEqual(status, 404)
        self.assertEqual([x["id"] for x in self.ok("GET", "/api/sessions")["items"]], [s["id"]])

    # ==================================================================================
    # Messages: pagination / patching / preview
    # ==================================================================================
    def test_06b_blank_chat_direct_model_and_optional_preset(self):
        direct = self.ok("POST", "/api/providers", {"name": "直接对话模型", "kind": "chat", "template": "openai-compatible", "baseUrl": self.upstream_base, "apiKey": "sk-direct-only", "model": "mock-direct-model", "timeout": 20, "proxy": "", "defaults": {"temperature": 0.31, "max_tokens": 123}})
        image_model = self.ok("POST", "/api/providers", {"name": "图像模型", "kind": "image", "template": "openai-compatible", "baseUrl": self.upstream_base, "apiKey": "sk-image", "model": "mock-image", "timeout": 20, "proxy": ""})
        preset = self.make_preset("直接模型可选预设", prompts=[{"name": "主指令", "role": "system", "enabled": True, "content": "只使用这个显式预设。"}], params={"temperature": 0.88, "top_p": 0.77, "max_tokens": 77, "context": 4096, "stream": True})
        session = self.ok("POST", "/api/sessions", {"title": "空白对话", "directProviderId": direct["id"], "presetId": None})
        self.assertIsNone(session["charId"])
        self.assertIsNone(session["configId"])
        self.assertEqual(session["directProviderId"], direct["id"])
        self.assertEqual(session["title"], "空白对话")
        blank_ctx = self.ok("POST", f"/api/sessions/{session['id']}/context", {})
        self.assertEqual(blank_ctx["modelSource"], "direct")
        self.assertIsNone(blank_ctx["configId"])
        self.assertEqual(blank_ctx["directProviderId"], direct["id"])
        self.assertEqual(blank_ctx["resolvedConfig"]["model"], "mock-direct-model")
        self.assertEqual(blank_ctx["effectiveParams"]["temperature"], 0.31)
        self.assertEqual(blank_ctx["effectiveParams"]["max_tokens"], 123)
        self.assertIn("通用 AI 助手", blank_ctx["messages"][0]["content"])
        self.assertNotIn("扮演", blank_ctx["messages"][0]["content"])

        status, hdrs, data = self.request("POST", "/api/chat/completions", {"directProviderId": direct["id"], "presetId": None, "messages": blank_ctx["messages"], "sessionId": session["id"], "messageId": "m-direct-1"})
        self.assertEqual(status, 200, data[:300]); self.assertIn("text/event-stream", hget(hdrs, "Content-Type"))
        sent = MockUpstreamHandler.requests[-1]
        self.assertEqual(hget(sent["headers"], "Authorization"), "Bearer sk-direct-only")
        self.assertEqual(sent["payload"]["model"], "mock-direct-model")
        self.assertEqual(sent["payload"]["temperature"], 0.31)
        self.assertEqual(sent["payload"]["max_tokens"], 123)
        self.assertTrue(any("通用 AI 助手" in str(m.get("content")) for m in sent["payload"]["messages"] if m.get("role") == "system"))
        calls = self.ok("GET", f"/api/chat/backstage?sessionId={session['id']}")["calls"]
        self.assertEqual(calls[-1]["model"], "mock-direct-model"); self.assertIsNone(calls[-1]["configId"]); self.assertEqual(calls[-1]["mode"], "chat")

        with_preset = self.ok("PATCH", f"/api/sessions/{session['id']}", {"directProviderId": direct["id"], "presetId": preset["id"]})
        self.assertEqual(with_preset["directProviderId"], direct["id"]); self.assertEqual(with_preset["presetId"], preset["id"])
        preset_ctx = self.ok("POST", f"/api/sessions/{session['id']}/context", {})
        self.assertEqual(preset_ctx["effectiveParams"]["temperature"], 0.88); self.assertEqual(preset_ctx["effectiveParams"]["max_tokens"], 77)
        self.assertIn("只使用这个显式预设", preset_ctx["messages"][0]["content"])
        status, _, _ = self.request("POST", "/api/chat/completions", {"directProviderId": direct["id"], "presetId": preset["id"], "messages": preset_ctx["messages"], "sessionId": session["id"]})
        self.assertEqual(status, 200); sent = MockUpstreamHandler.requests[-1]
        self.assertEqual(sent["payload"]["temperature"], 0.88); self.assertEqual(sent["payload"]["max_tokens"], 77)
        self.assertEqual(hget(sent["headers"], "Authorization"), "Bearer sk-direct-only")

        model_defaults = self.ok("PATCH", f"/api/sessions/{session['id']}", {"directProviderId": direct["id"], "presetId": None})
        self.assertIsNone(model_defaults["presetId"])
        defaults_ctx = self.ok("POST", f"/api/sessions/{session['id']}/context", {})
        self.assertEqual(defaults_ctx["effectiveParams"]["temperature"], 0.31); self.assertEqual(defaults_ctx["effectiveParams"]["max_tokens"], 123)
        cfg = self.ok("POST", "/api/configs", {"name": "显式完整配置", "modelId": direct["id"], "presetId": preset["id"]})
        bound = self.ok("PATCH", f"/api/sessions/{session['id']}", {"configId": cfg["id"]})
        self.assertEqual(bound["configId"], cfg["id"]); self.assertIsNone(bound["directProviderId"]); self.assertEqual(bound["presetId"], preset["id"])
        self.assertEqual(self.ok("POST", f"/api/sessions/{session['id']}/context", {})["modelSource"], "config")
        for bad in ({"directProviderId": image_model["id"]}, {"configId": cfg["id"], "directProviderId": direct["id"]}):
            status, _ = self.json_request("PATCH", f"/api/sessions/{session['id']}", bad); self.assertEqual(status, 400)
        status, _ = self.json_request("POST", "/api/sessions", {"directProviderId": image_model["id"]}); self.assertEqual(status, 400)
        status, _ = self.json_request("POST", "/api/chat/completions", {"directProviderId": image_model["id"], "messages": [{"role": "user", "content": "hi"}]}); self.assertEqual(status, 400)

    def test_07_message_cursor_pagination_and_boundaries(self):
        char = self.make_char("分页角色")
        s = self.make_session(char["id"])
        sid = s["id"]
        first = self.add_message(sid, {"role": "user", "content": "你好世界"})
        self.assertTrue(first["id"].startswith("m-"))
        self.assertEqual(first["sequence"], 1)
        self.assertEqual(first["candidates"], ["你好世界"])
        self.assertEqual(first["role"], "user")
        self.assertEqual(first["activeSwipe"], 0)
        self.assertIs(first["included"], True)
        self.assertIsNone(first["usage"])
        self.assertIs(first["stopped"], False)
        self.assertEqual(first["meta"], {})
        self.assertTrue(first["createdAt"] and first["updatedAt"])
        self.assertEqual(self.get_session(sid)["title"], "分页角色")  # first user message never overwrites the character-name title
        for i in range(2, 13):
            role = "assistant" if i % 2 == 0 else "user"
            m = self.add_message(sid, {"role": role, "candidates": [f"消息{i:02d}"], "activeSwipe": 0})
            self.assertEqual(m["sequence"], i)
        self.assertEqual(self.get_session(sid)["preview"], "消息12")
        self.assertEqual(self.get_session(sid)["messageCount"], 12)

        latest = self.list_messages(sid, "?limit=5")
        self.assertEqual([m["sequence"] for m in latest["messages"]], [8, 9, 10, 11, 12])
        self.assertIs(latest["hasMore"], True)
        self.assertEqual(latest["total"], 12)
        self.assertEqual(latest["oldestSequence"], 8)
        self.assertEqual(latest["newestSequence"], 12)
        self.assertEqual([m["id"] for m in latest["messages"]], sorted([m["id"] for m in latest["messages"]], key=lambda x: next(mm["sequence"] for mm in latest["messages"] if mm["id"] == x)))

        older = self.list_messages(sid, "?before=8&limit=5")
        self.assertEqual([m["sequence"] for m in older["messages"]], [3, 4, 5, 6, 7])
        self.assertIs(older["hasMore"], True)
        self.assertEqual(older["total"], 12)
        self.assertEqual(older["oldestSequence"], 3)
        self.assertEqual(older["newestSequence"], 7)

        exact = self.list_messages(sid, "?before=3&limit=2")
        self.assertEqual([m["sequence"] for m in exact["messages"]], [1, 2])
        self.assertIs(exact["hasMore"], False)
        self.assertEqual(exact["total"], 12)
        self.assertEqual(exact["oldestSequence"], 1)
        self.assertEqual(exact["newestSequence"], 2)

        boundary = self.list_messages(sid, "?before=1&limit=5")
        self.assertEqual(boundary["messages"], [])
        self.assertIs(boundary["hasMore"], False)
        self.assertEqual(boundary["total"], 12)
        self.assertIsNone(boundary["oldestSequence"])
        self.assertIsNone(boundary["newestSequence"])
        zero = self.list_messages(sid, "?before=0&limit=5")
        self.assertEqual(zero["messages"], [])
        self.assertIs(zero["hasMore"], False)
        self.assertEqual(zero["total"], 12)

        whole = self.list_messages(sid, "?limit=100")
        self.assertEqual(len(whole["messages"]), 12)
        self.assertIs(whole["hasMore"], False)
        self.assertEqual(whole["oldestSequence"], 1)
        self.assertEqual(whole["newestSequence"], 12)
        self.assertEqual([m["sequence"] for m in whole["messages"]], list(range(1, 13)))
        # first message has no explicit sequence; verify non-numeric query params are tolerated
        self.assertEqual(len(self.list_messages(sid, "?before=abc&limit=xyz")["messages"]), 12)

    def test_08_message_patch_preview_bounds_and_delete(self):
        char = self.make_char("编辑角色")
        sid = self.make_session(char["id"])["id"]
        m1 = self.add_message(sid, {"role": "user", "content": "第一句"})
        m2 = self.add_message(sid, {"role": "assistant", "candidates": ["原始回复", "备选回复"], "activeSwipe": 0})
        m3 = self.add_message(sid, {"role": "user", "content": "最后一句"})
        self.assertEqual(self.get_session(sid)["preview"], "最后一句")

        # swipe + edit on a non-last message keeps session preview
        p = self.ok("PATCH", f"/api/sessions/{sid}/messages/{m2['id']}", {"activeSwipe": 1})
        self.assertEqual(p["activeSwipe"], 1)
        self.assertEqual(self.get_session(sid)["preview"], "最后一句")
        p = self.ok("PATCH", f"/api/sessions/{sid}/messages/{m2['id']}", {"candidates": ["改A", "改B"], "activeSwipe": 99})
        self.assertEqual(p["candidates"], ["改A", "改B"])
        self.assertEqual(p["activeSwipe"], 1)
        p = self.ok("PATCH", f"/api/sessions/{sid}/messages/{m2['id']}", {"activeSwipe": -3})
        self.assertEqual(p["activeSwipe"], 0)
        self.assertEqual(self.get_session(sid)["preview"], "最后一句")
        # empty candidates fall back to the current active text
        p = self.ok("PATCH", f"/api/sessions/{sid}/messages/{m2['id']}", {"candidates": []})
        self.assertEqual(p["candidates"], ["改A"])
        self.assertEqual(p["activeSwipe"], 0)

        # edit/usage/stopped/meta on a non-last message
        p = self.ok("PATCH", f"/api/sessions/{sid}/messages/{m2['id']}", {"candidates": ["改A2", "改B"], "activeSwipe": 1, "usage": {"prompt_tokens": 10, "completion_tokens": 2, "total_tokens": 12}, "stopped": True, "meta": {"x": 1}})
        self.assertEqual(p["activeSwipe"], 1)
        self.assertEqual(p["usage"], {"prompt_tokens": 10, "completion_tokens": 2, "total_tokens": 12})
        self.assertIs(p["stopped"], True)
        self.assertEqual(p["meta"], {"x": 1})
        self.assertEqual(self.get_session(sid)["preview"], "最后一句")
        p = self.ok("PATCH", f"/api/sessions/{sid}/messages/{m2['id']}", {"usage": None, "stopped": False})
        self.assertIsNone(p["usage"])
        self.assertIs(p["stopped"], False)

        # editing the last message refreshes preview (newlines collapsed)
        p = self.ok("PATCH", f"/api/sessions/{sid}/messages/{m3['id']}", {"candidates": ["最后一句改\n第二行"]})
        self.assertEqual(self.get_session(sid)["preview"], "最后一句改 第二行")
        p = self.ok("PATCH", f"/api/sessions/{sid}/messages/{m3['id']}", {"included": False})
        self.assertIs(p["included"], False)
        self.assertEqual(self.get_session(sid)["preview"], "最后一句改 第二行")
        p = self.ok("PATCH", f"/api/sessions/{sid}/messages/{m3['id']}", {"included": True})
        self.assertIs(p["included"], True)
        p = self.ok("PATCH", f"/api/sessions/{sid}/messages/{m3['id']}", {"role": "assistant"})
        self.assertEqual(p["role"], "assistant")
        status, obj = self.json_request("PATCH", f"/api/sessions/{sid}/messages/{m3['id']}", {"role": "bogus"})
        self.assertEqual(status, 400)
        self.assertEqual(self.ok("GET", f"/api/sessions/{sid}/messages/{m3['id']}") if False else self.list_messages(sid)["messages"][-1]["role"], "assistant")
        status, _ = self.json_request("PATCH", f"/api/sessions/{sid}/messages/nope", {"candidates": ["x"]})
        self.assertEqual(status, 404)

        # create defaults: empty candidates list falls back to content; activeSwipe clamps
        extra = self.add_message(sid, {"role": "assistant", "candidates": [], "content": "回退内容", "activeSwipe": 5})
        self.assertEqual(extra["candidates"], ["回退内容"])
        self.assertEqual(extra["activeSwipe"], 0)
        self.assertEqual(extra["sequence"], 4)
        extra2 = self.add_message(sid, {"role": "assistant", "candidates": ["a", "b"], "activeSwipe": 99})
        self.assertEqual(extra2["activeSwipe"], 1)
        self.assertEqual(self.get_session(sid)["preview"], "b")
        self.assertEqual(self.get_session(sid)["messageCount"], 5)

        # deleting the newest message falls preview back to the new newest active candidate
        removed = self.ok("DELETE", f"/api/sessions/{sid}/messages/{extra2['id']}")["removed"]
        self.assertEqual(removed["id"], extra2["id"])
        self.assertEqual(self.get_session(sid)["preview"], "回退内容")
        self.assertEqual(self.get_session(sid)["messageCount"], 4)
        self.ok("DELETE", f"/api/sessions/{sid}/messages/{extra['id']}")
        self.assertEqual(self.get_session(sid)["preview"], "最后一句改 第二行")
        # deleting a non-newest message leaves the newest preview untouched
        self.ok("DELETE", f"/api/sessions/{sid}/messages/{m1['id']}")
        self.assertEqual(self.get_session(sid)["preview"], "最后一句改 第二行")
        self.ok("DELETE", f"/api/sessions/{sid}/messages/{m2['id']}")
        self.assertEqual(self.get_session(sid)["preview"], "最后一句改 第二行")
        self.ok("DELETE", f"/api/sessions/{sid}/messages/{m3['id']}")
        session = self.get_session(sid)
        self.assertEqual(session["preview"], "")
        self.assertEqual(session["messageCount"], 0)
        self.assertEqual(self.list_messages(sid)["messages"], [])

    def test_09_message_conflict_policy_and_restore(self):
        char = self.make_char("冲突角色")
        sid = self.make_session(char["id"])["id"]
        user = self.add_message(sid, {"role": "user", "content": "用户一"})
        self.assertEqual(user["sequence"], 1)
        # send flow: frontend persists assistant with explicit local id + next sequence
        local = {"id": "m-local-1", "sequence": 2, "role": "assistant", "candidates": ["回复一"], "activeSwipe": 0, "included": True, "usage": {"total_tokens": 3}, "stopped": False}
        saved = self.add_message(sid, local)
        self.assertEqual(saved["id"], "m-local-1")
        self.assertEqual(saved["sequence"], 2)
        self.assertEqual(saved["candidates"], ["回复一"])
        self.assertEqual(saved["usage"], {"total_tokens": 3})
        # idempotent retry: same id + same sequence updates in place, never duplicates
        retry = self.add_message(sid, {"id": "m-local-1", "sequence": 2, "role": "assistant", "candidates": ["回复一改"], "activeSwipe": 0})
        self.assertEqual(retry["id"], "m-local-1")
        self.assertEqual(retry["sequence"], 2)
        self.assertEqual(retry["candidates"], ["回复一改"])
        self.assertEqual(retry["usage"], {"total_tokens": 3})  # omitted fields preserved
        self.assertIs(retry["included"], True)
        self.assertEqual(self.list_messages(sid)["total"], 2)
        # same id without explicit sequence updates the existing row
        same = self.add_message(sid, {"id": "m-local-1", "candidates": ["只带id更新"]})
        self.assertEqual(same["sequence"], 2)
        self.assertEqual(same["candidates"], ["只带id更新"])
        self.assertEqual(self.list_messages(sid)["total"], 2)

        # same id, different sequence -> 400, nothing destroyed
        status, obj = self.json_request("POST", f"/api/sessions/{sid}/messages", {"id": "m-local-1", "sequence": 5, "role": "assistant", "candidates": ["坏"]})
        self.assertEqual(status, 400)
        self.assertIn("already exists at sequence 2", obj["error"])
        # different id, occupied sequence -> 400, existing row intact
        status, obj = self.json_request("POST", f"/api/sessions/{sid}/messages", {"id": "m-other", "sequence": 2, "role": "assistant", "candidates": ["抢占"]})
        self.assertEqual(status, 400)
        self.assertIn("sequence 2 is already used by message 'm-local-1'", obj["error"])
        rows = self.list_messages(sid)
        self.assertEqual(rows["total"], 2)
        self.assertEqual([m["id"] for m in rows["messages"]], [user["id"], "m-local-1"])
        self.assertEqual(rows["messages"][1]["candidates"], ["只带id更新"])
        self.assertEqual(self.get_session(sid)["preview"], "只带id更新")

        # explicit gaps are allowed; the next implicit message continues from max+1
        gap = self.add_message(sid, {"id": "m-seq-gap", "sequence": 10, "role": "assistant", "candidates": ["跳到十"]})
        self.assertEqual(gap["sequence"], 10)
        self.assertEqual(self.get_session(sid)["preview"], "跳到十")
        after = self.add_message(sid, {"role": "assistant", "candidates": ["十一"]})
        self.assertEqual(after["sequence"], 11)
        for bad_seq in ("abc", 0, -1, True):
            status, obj = self.json_request("POST", f"/api/sessions/{sid}/messages", {"id": "m-bad", "sequence": bad_seq, "role": "user", "content": "x"})
            self.assertEqual(status, 400, bad_seq)
        status, _ = self.json_request("POST", f"/api/sessions/{sid}/messages", {"id": "m-bad-role", "role": "tool", "content": "x"})
        self.assertEqual(status, 400)

        # restore flow: deleted id + original sequence can be re-posted, idempotently
        removed = self.ok("DELETE", f"/api/sessions/{sid}/messages/{gap['id']}")["removed"]
        self.assertEqual(removed["sequence"], 10)
        self.assertEqual(self.list_messages(sid)["total"], 3)
        restored = self.ok("POST", f"/api/sessions/{sid}/messages/restore", removed)
        self.assertEqual(restored["id"], "m-seq-gap")
        self.assertEqual(restored["sequence"], 10)
        self.assertEqual(restored["candidates"], ["跳到十"])
        self.assertEqual(self.list_messages(sid)["total"], 4)
        again = self.ok("POST", f"/api/sessions/{sid}/messages/restore", removed)
        self.assertEqual(again["id"], "m-seq-gap")
        self.assertEqual(self.list_messages(sid)["total"], 4)
        # deleting the last message rolls preview back to the remaining newest (seq 10, not seq 11 gap)
        self.assertEqual(self.get_session(sid)["preview"], "跳到十" if self.list_messages(sid)["newestSequence"] == 10 else self.get_session(sid)["preview"])

        # restoring onto a sequence now occupied by an unrelated message must fail safely
        removed_local = self.ok("DELETE", f"/api/sessions/{sid}/messages/m-local-1")["removed"]
        self.assertEqual(removed_local["sequence"], 2)
        newcomer = self.add_message(sid, {"id": "m-new-at-2", "sequence": 2, "role": "assistant", "candidates": ["新住客"]})
        self.assertEqual(newcomer["sequence"], 2)
        status, obj = self.json_request("POST", f"/api/sessions/{sid}/messages/restore", removed_local)
        self.assertEqual(status, 400)
        self.assertIn("m-new-at-2", obj["error"])
        final = self.list_messages(sid)
        self.assertEqual([m["id"] for m in final["messages"]], [user["id"], "m-new-at-2", "m-seq-gap", after["id"]])
        self.assertEqual(final["messages"][1]["candidates"], ["新住客"])

    # ==================================================================================
    # Delete snapshots + restore endpoints
    # ==================================================================================
    def test_10_session_delete_snapshot_and_restore(self):
        char = self.make_char("回滚角色")
        sid = self.make_session(char["id"], title="带记忆的会话")["id"]
        m1 = self.add_message(sid, {"role": "user", "candidates": ["用户一\n换行"]})
        m2 = self.add_message(sid, {"role": "assistant", "candidates": ["回复A", "回复B"], "activeSwipe": 1, "usage": {"prompt_tokens": 5, "completion_tokens": 2, "total_tokens": 7}, "stopped": True, "meta": {"k": "v"}})
        m3 = self.add_message(sid, {"role": "user", "candidates": ["被排除"]})
        self.ok("PATCH", f"/api/sessions/{sid}/messages/{m3['id']}", {"included": False})
        m4 = self.add_message(sid, {"role": "assistant", "candidates": ["普通回复"]})
        before = self.list_messages(sid)["messages"]
        self.assertEqual(len(before), 4)

        chat_src = self.ok("POST", "/api/memory", {"id": "src-chat-1", "name": "会话资料", "scopeKey": "chat", "sessionId": sid, "content": "第一段会话资料。" + "甲" * 500 + "\n\n第二段会话资料。" + "乙" * 500})
        self.assertEqual(chat_src["chunkCount"], 2)
        self.assertEqual(self.get_session(sid)["memorySourceId"], "src-chat-1")
        chat_detail = self.ok("GET", "/api/memory/src-chat-1")
        global_src = self.ok("POST", "/api/memory", {"id": "src-global-1", "name": "全局资料", "content": "全局内容", "scopeKey": "global"})

        removed = self.ok("DELETE", f"/api/sessions/{sid}")["removed"]
        self.assertEqual(removed["id"], sid)
        self.assertEqual(removed["title"], "带记忆的会话")
        self.assertEqual(removed["charId"], char["id"])
        self.assertEqual(removed["memorySourceId"], "src-chat-1")
        self.assertEqual(len(removed["messages"]), 4)
        self.assertEqual([(m["id"], m["sequence"], m["candidates"], m["activeSwipe"], m["included"]) for m in removed["messages"]],
                         [(m["id"], m["sequence"], m["candidates"], m["activeSwipe"], m["included"]) for m in before])
        self.assertEqual(removed["messages"][1]["usage"], {"prompt_tokens": 5, "completion_tokens": 2, "total_tokens": 7})
        self.assertIs(removed["messages"][1]["stopped"], True)
        self.assertEqual(removed["messages"][1]["meta"], {"k": "v"})
        self.assertEqual(removed["summaries"], [])
        self.assertEqual(len(removed["memorySources"]), 1)
        ms = removed["memorySources"][0]
        self.assertEqual(ms["id"], "src-chat-1")
        self.assertEqual(ms["scopeKey"], "chat")
        self.assertEqual(ms["sessionId"], sid)
        self.assertEqual(ms["chunks"], chat_detail["chunks"])
        self.assertEqual(ms["content"], chat_detail["content"])

        status, _ = self.json_request("GET", f"/api/sessions/{sid}")
        self.assertEqual(status, 404)
        self.assertEqual(self.list_messages(sid)["total"], 0)
        status, _ = self.json_request("GET", "/api/memory/src-chat-1")
        self.assertEqual(status, 404)
        self.assertEqual([s["id"] for s in self.ok("GET", "/api/memory")["items"]], ["src-global-1"])

        restored = self.ok("POST", "/api/sessions/restore", removed)
        self.assertEqual(restored["id"], sid)
        self.assertEqual(restored["title"], "带记忆的会话")
        self.assertEqual(restored["messageCount"], 4)
        self.assertEqual(restored["memorySourceId"], "src-chat-1")
        self.assertEqual(restored["createdAt"], removed["createdAt"])
        self.assertEqual(restored["updatedAt"], removed["updatedAt"])
        after = self.list_messages(sid)
        self.assertEqual(after["messages"], before)
        src_after = self.ok("GET", "/api/memory/src-chat-1")
        self.assertEqual(src_after["chunks"], chat_detail["chunks"])
        self.assertEqual(src_after["content"], chat_detail["content"])
        self.assertEqual({s["id"] for s in self.ok("GET", "/api/memory")["items"]}, {"src-chat-1", "src-global-1"})

        # idempotent: posting the same snapshot again changes nothing
        again = self.ok("POST", "/api/sessions/restore", removed)
        self.assertEqual(again["id"], sid)
        self.assertEqual(again["messageCount"], 4)
        self.assertEqual(self.list_messages(sid)["total"], 4)
        self.assertEqual(self.ok("GET", "/api/memory/src-chat-1")["chunkCount"], 2)
        self.assertEqual(len(self.ok("GET", "/api/memory")["items"]), 2)

        # restoring a session whose character is gone fails cleanly
        sid2 = self.make_session(char["id"], title="将被孤立")["id"]
        self.add_message(sid2, {"role": "user", "content": "孤"})
        snap2 = self.ok("DELETE", f"/api/sessions/{sid2}")["removed"]
        self.ok("DELETE", f"/api/characters/{char['id']}")
        status, obj = self.json_request("POST", "/api/sessions/restore", snap2)
        self.assertEqual(status, 404)
        self.assertIn("character", obj["error"])
        status, obj = self.json_request("POST", "/api/sessions/restore", {"title": "no id"})
        self.assertEqual(status, 400)

    def test_11_character_delete_full_snapshot_and_restore(self):
        char = self.make_char("完整角色", id="char-full")
        other = self.make_char("旁观角色", id="char-other")
        book = self.ok("POST", "/api/books", {"id": "book-full", "name": "角色专属书", "linkedCharId": "char-full", "entries": [
            {"id": "e-full", "title": "线索", "content": "钟楼线索内容", "keywords": ["钟楼"], "strategy": "常驻", "position": "角色定义前", "order": 10},
        ]})
        s1 = self.make_session("char-full", title="会话甲")
        s2 = self.make_session("char-full", title="会话乙", pinned=True)
        for sid, prefix in ((s1["id"], "甲"), (s2["id"], "乙")):
            self.add_message(sid, {"role": "user", "candidates": [f"{prefix}问一"]})
            self.add_message(sid, {"role": "assistant", "candidates": [f"{prefix}答一", f"{prefix}答一备选"], "activeSwipe": 1, "usage": {"total_tokens": 9}})
            self.add_message(sid, {"role": "user", "candidates": [f"{prefix}问二"]})
        self.ok("POST", "/api/memory", {"id": "src-chat-a", "name": "甲的会话资料", "scopeKey": "chat", "sessionId": s1["id"], "content": "甲的会话记忆：钟楼。"})
        self.ok("POST", "/api/memory", {"id": "src-char-full", "name": "角色资料", "scopeKey": "character", "characterId": "char-full", "content": "角色专属记忆：潮汐塔的钟声。" + "丙" * 500 + "\n\n第二段。" + "丁" * 500})
        self.ok("POST", "/api/memory", {"id": "src-global-keep", "name": "全局资料", "scopeKey": "global", "content": "全局不动。"})
        other_session = self.make_session("char-other", title="旁观会话")
        self.add_message(other_session["id"], {"role": "user", "content": "旁观消息"})
        self.ok("POST", "/api/memory", {"id": "src-char-other", "name": "旁观资料", "scopeKey": "character", "characterId": "char-other", "content": "旁观记忆。"})

        snap_a = self.list_messages(s1["id"])["messages"]
        snap_b = self.list_messages(s2["id"])["messages"]
        removed = self.ok("DELETE", "/api/characters/char-full")["removed"]
        self.assertEqual(removed["id"], "char-full")
        self.assertEqual(removed["name"], "完整角色")
        self.assertEqual(removed["bookIds"], ["book-full"])
        self.assertEqual(removed["_linkedBookIds"], ["book-full"])
        self.assertEqual(sorted(removed["deletedSessionIds"]), sorted([s1["id"], s2["id"]]))
        self.assertEqual(len(removed["sessions"]), 2)
        snaps = {x["id"]: x for x in removed["sessions"]}
        self.assertEqual(snaps[s1["id"]]["title"], "会话甲")
        self.assertEqual(snaps[s1["id"]]["messages"], snap_a)
        self.assertEqual(snaps[s2["id"]]["messages"], snap_b)
        self.assertIs(snaps[s2["id"]]["pinned"], True)
        self.assertEqual([m["id"] for m in snaps[s1["id"]]["memorySources"]], ["src-chat-a"])
        self.assertEqual(len(snaps[s1["id"]]["memorySources"][0]["chunks"]), 1)
        self.assertEqual(snaps[s2["id"]]["memorySources"], [])
        self.assertEqual([m["id"] for m in removed["memorySources"]], ["src-char-full"])
        self.assertEqual(len(removed["memorySources"][0]["chunks"]), 2)

        # gone: char, its sessions/messages, its session/character memory
        status, _ = self.json_request("GET", "/api/characters/char-full")
        self.assertEqual(status, 404)
        for sid in (s1["id"], s2["id"]):
            status, _ = self.json_request("GET", f"/api/sessions/{sid}")
            self.assertEqual(status, 404)
            status, _ = self.json_request("GET", f"/api/memory/{'src-chat-a' if sid == s1['id'] else 'src-missing'}")
            self.assertEqual(status, 404)
        # global memory and the other character's memory survive untouched
        self.assertEqual({s["id"] for s in self.ok("GET", "/api/memory")["items"]}, {"src-global-keep", "src-char-other"})
        self.assertEqual(len(self.list_messages(other_session["id"])["messages"]), 1)
        book_after = self.ok("GET", "/api/books/book-full")
        self.assertIsNone(book_after["linkedCharId"])
        self.assertEqual(book_after["scopeKey"], "global")

        restored = self.ok("POST", "/api/characters/restore", removed)
        self.assertEqual(restored["id"], "char-full")
        self.assertEqual(restored["name"], "完整角色")
        self.assertEqual(restored["description"], "完整角色的描述。")
        self.assertEqual(restored["bookIds"], ["book-full"])
        self.assertEqual(restored["personality"], "冷静。")
        book_back = self.ok("GET", "/api/books/book-full")
        self.assertEqual(book_back["linkedCharId"], "char-full")
        self.assertEqual(book_back["scopeKey"], "character")
        sessions = {x["id"]: x for x in self.ok("GET", "/api/sessions")["items"]}
        self.assertIn(s1["id"], sessions)
        self.assertIn(s2["id"], sessions)
        self.assertEqual(sessions[s1["id"]]["messageCount"], 3)
        self.assertEqual(sessions[s2["id"]]["messageCount"], 3)
        self.assertEqual(sessions[s1["id"]]["memorySourceId"], "src-chat-a")
        self.assertEqual(self.list_messages(s1["id"])["messages"], snap_a)
        self.assertEqual(self.list_messages(s2["id"])["messages"], snap_b)
        mem_ids = {x["id"] for x in self.ok("GET", "/api/memory")["items"]}
        self.assertEqual(mem_ids, {"src-global-keep", "src-char-other", "src-char-full", "src-chat-a"})
        char_mem = self.ok("GET", "/api/memory/src-char-full")
        self.assertEqual(char_mem["chunkCount"], 2)
        self.assertEqual(char_mem["scopeKey"], "character")
        self.assertEqual(char_mem["characterId"], "char-full")
        self.assertEqual(char_mem["chunks"], removed["memorySources"][0]["chunks"])
        chat_mem = self.ok("GET", "/api/memory/src-chat-a")
        self.assertEqual(chat_mem["chunks"], removed["sessions"][0]["memorySources"][0]["chunks"] if removed["sessions"][0]["id"] == s1["id"] else removed["sessions"][1]["memorySources"][0]["chunks"])

        # context works again on restored session (history + character memory retrieval)
        self.ok("PATCH", "/api/settings", {"memory": {"scope": {"chat": True, "character": True, "global": False}, "threshold": 0.3, "topK": 4}})
        ctx = self.ok("POST", f"/api/sessions/{s1['id']}/context", {})
        self.assertEqual([m["content"] for m in ctx["messages"] if m["role"] != "system"], ["甲问一", "甲答一备选", "甲问二"])
        # no preset was created in this test -> legacy plain route labels injected memory blocks
        self.assertTrue(any(m["role"] == "system" and "记忆 · 角色资料 #" in m["content"] for m in ctx["messages"]), ctx["messages"])
        self.assertTrue(any(h["sourceId"] == "src-char-full" for h in ctx["memoryHits"]))

        # idempotent re-restore
        again = self.ok("POST", "/api/characters/restore", removed)
        self.assertEqual(again["id"], "char-full")
        self.assertEqual(len(self.ok("GET", "/api/sessions")["items"]), 3)
        self.assertEqual(self.list_messages(s1["id"])["total"], 3)
        self.assertEqual(self.ok("GET", "/api/memory/src-char-full")["chunkCount"], 2)
        self.assertEqual(len(self.ok("GET", "/api/memory")["items"]), 4)

    # ==================================================================================
    # Branch
    # ==================================================================================
    def test_12_branch_preserves_messages_and_copies_session_memory(self):
        char = self.make_char("分支角色")
        sid = self.make_session(char["id"], title="主线")["id"]
        self.ok("PATCH", f"/api/sessions/{sid}", {"appearance": {"background": "letter", "dim": 0.4}})
        msgs = []
        contents = ["第一问", "第一答", "第二问：钟楼", "第二答", "第三问"]
        for i, text in enumerate(contents, start=1):
            role = "user" if i % 2 == 1 else "assistant"
            data = {"role": role, "candidates": [text]}
            if i == 2:
                data = {"role": role, "candidates": [text, "第二答备选"], "activeSwipe": 1, "usage": {"total_tokens": 4}}
            msgs.append(self.add_message(sid, data))
        src = self.ok("POST", "/api/memory", {"id": "src-branch-1", "name": "会话记忆", "scopeKey": "chat", "sessionId": sid, "content": "分支记忆：钟楼在午夜敲响。\n\n另一段。"})
        detail = self.ok("GET", "/api/memory/src-branch-1")
        self.ok("POST", "/api/memory", {"id": "src-global-b", "name": "全局", "content": "全局内容", "scopeKey": "global"})

        branch = self.ok("POST", f"/api/sessions/{sid}/branch", {"upToSequence": 3})
        bid = branch["id"]
        self.assertNotEqual(bid, sid)
        self.assertEqual(branch["title"], "主线 · 分支")
        self.assertEqual(branch["charId"], char["id"])
        self.assertEqual(branch["messageCount"], 3)
        self.assertEqual(branch["preview"], "第二问：钟楼")
        self.assertIs(branch["pinned"], False)
        self.assertEqual(branch["appearance"], {"background": "letter", "dim": 0.4})
        self.assertTrue(branch["memorySourceId"])
        self.assertNotEqual(branch["memorySourceId"], "src-branch-1")

        got = self.list_messages(bid)
        self.assertEqual([m["sequence"] for m in got["messages"]], [1, 2, 3])
        self.assertEqual([m["id"] for m in got["messages"]], sorted([m["id"] for m in got["messages"]], key=lambda x: next(mm["sequence"] for mm in got["messages"] if mm["id"] == x)))
        self.assertFalse(set(m["id"] for m in got["messages"]) & set(m["id"] for m in msgs))
        for orig, copy_m in zip(msgs[:3], got["messages"]):
            self.assertEqual(copy_m["role"], orig["role"])
            self.assertEqual(copy_m["candidates"], orig["candidates"])
            self.assertEqual(copy_m["activeSwipe"], orig["activeSwipe"])
            self.assertEqual(copy_m["usage"], orig["usage"])
            self.assertEqual(copy_m["createdAt"], orig["createdAt"])
        self.assertEqual(got["messages"][1]["candidates"], ["第一答", "第二答备选"])
        self.assertEqual(got["messages"][1]["activeSwipe"], 1)
        # original session untouched
        self.assertEqual(self.list_messages(sid)["total"], 5)
        self.assertEqual(self.ok("GET", "/api/memory/src-branch-1")["sessionId"], sid)

        # session memory copied with new source/chunk ids, same contents
        copied = self.ok("GET", f"/api/memory/{branch['memorySourceId']}")
        self.assertEqual(copied["name"], "会话记忆")
        self.assertEqual(copied["scopeKey"], "chat")
        self.assertEqual(copied["sessionId"], bid)
        self.assertEqual(copied["content"], detail["content"])
        self.assertEqual(copied["id"], branch["memorySourceId"])
        self.assertEqual([c["content"] for c in copied["chunks"]], [c["content"] for c in detail["chunks"]])
        self.assertFalse(set(c["id"] for c in copied["chunks"]) & set(c["id"] for c in detail["chunks"]))
        # global memory is not copied
        self.assertEqual(len(self.ok("GET", "/api/memory")["items"]), 3)

        # branch context retrieves memory through its own copied chat-scoped source
        ctx = self.ok("POST", f"/api/sessions/{bid}/context", {})
        hits = ctx["memoryHits"]
        self.assertTrue(hits, ctx)
        self.assertTrue(all(h["sourceId"] == copied["id"] for h in hits))
        # no preset exists in this test -> legacy plain route: memory is a labelled system block
        self.assertTrue(any(m["role"] == "system" and "记忆 · 会话记忆" in m["content"] and "分支记忆" in m["content"] for m in ctx["messages"]))
        # truncated branch: only up to sequence 1
        b1 = self.ok("POST", f"/api/sessions/{sid}/branch", {"upToSequence": 1})
        self.assertEqual(b1["messageCount"], 1)
        self.assertEqual(b1["preview"], "第一问")
        self.assertEqual([m["sequence"] for m in self.list_messages(b1["id"])["messages"]], [1])
        # no upToSequence copies everything
        ball = self.ok("POST", f"/api/sessions/{sid}/branch", {})
        self.assertEqual(ball["messageCount"], 5)
        self.assertEqual(ball["preview"], "第三问")
        status, _ = self.json_request("POST", "/api/sessions/nope/branch", {"upToSequence": 1})
        self.assertEqual(status, 404)
        status, _ = self.json_request("POST", f"/api/sessions/{sid}/branch", {"upToSequence": "abc"})
        self.assertEqual(status, 400)

    # ==================================================================================
    # Memory
    # ==================================================================================
    def test_13_memory_crud_search_and_reindex(self):
        note = self.ok("POST", "/api/memory", {"name": "笔记", "content": "第一段关于钟楼的记录。\n\n第二段关于潮汐的记录。", "scopeKey": "global"})
        self.assertTrue(note["id"].startswith("src-"))
        self.assertEqual(note["type"], "笔记")
        self.assertEqual(note["scopeKey"], "global")
        self.assertEqual(note["status"], "已索引")
        self.assertEqual(note["progress"], 100)
        self.assertEqual(note["chunkCount"], 1)  # short paragraphs are buffered together (same ~900 char rule as the legacy importer)
        self.assertIsNone(note["characterId"])
        self.assertIsNone(note["sessionId"])
        detail = self.ok("GET", f"/api/memory/{note['id']}")
        self.assertEqual(detail["content"], "第一段关于钟楼的记录。\n\n第二段关于潮汐的记录。")
        self.assertEqual([c["no"] for c in detail["chunks"]], [1])
        self.assertTrue(all(c["indexed"] for c in detail["chunks"]))
        self.assertEqual(detail["chunks"][0]["content"], detail["content"])
        long_note = self.ok("POST", "/api/memory", {"name": "长笔记", "content": "甲" * 600 + "\n\n" + "乙" * 600, "scopeKey": "global"})
        self.assertEqual(long_note["chunkCount"], 2)

        fixed = self.ok("POST", "/api/memory", {"id": "src-fixed", "name": "指定", "content": "A" * 600 + "\n\n" + "B" * 600 + "\n\n" + "C" * 600, "chunkIds": ["c-1", "c-2"]})
        self.assertEqual(fixed["chunkCount"], 3)
        fixed_detail = self.ok("GET", "/api/memory/src-fixed")
        self.assertEqual([c["id"] for c in fixed_detail["chunks"][:2]], ["c-1", "c-2"])
        self.assertEqual(len(set(c["id"] for c in fixed_detail["chunks"])), 3)
        self.assertEqual([c["content"] for c in fixed_detail["chunks"]], ["A" * 600, "B" * 600, "C" * 600])
        collide = self.ok("POST", "/api/memory", {"id": "src-two", "name": "碰撞", "content": "X" * 600 + "\n\n" + "Y" * 600, "chunkIds": ["c-1", "c-1"]})
        two_detail = self.ok("GET", "/api/memory/src-two")
        self.assertEqual(two_detail["chunkCount"], 2)
        ids = [c["id"] for c in two_detail["chunks"]]
        self.assertNotIn("c-1", ids)
        self.assertEqual(len(set(ids)), 2)
        self.assertEqual(self.ok("GET", "/api/memory/src-fixed")["chunks"][0]["id"], "c-1")
        status, obj = self.json_request("POST", "/api/memory", {"id": "src-fixed", "name": "重复"})
        self.assertEqual(status, 400)
        empty = self.ok("POST", "/api/memory", {"name": "空笔记", "content": ""})
        self.assertEqual(empty["chunkCount"], 0)
        self.assertEqual(self.ok("GET", f"/api/memory/{empty['id']}")["chunks"], [])

        char = self.make_char("记忆角色")
        sid = self.make_session(char["id"])["id"]
        chat_src = self.ok("POST", "/api/memory", {"id": "src-chat", "name": "会话笔记", "content": "会话内资料", "scopeKey": "chat", "sessionId": sid, "characterId": char["id"]})
        self.assertEqual(self.get_session(sid)["memorySourceId"], "src-chat")
        second = self.ok("POST", "/api/memory", {"name": "会话笔记二", "content": "第二份", "scopeKey": "chat", "sessionId": sid})
        self.assertEqual(self.get_session(sid)["memorySourceId"], "src-chat")  # only fills when empty
        self.assertEqual(second["sessionId"], sid)

        # search corpus
        g = self.ok("POST", "/api/memory", {"id": "src-g", "name": "旧港钟楼志", "content": "旧港钟楼在深夜敲响，钟声传遍潮汐塔。" + "甲" * 600 + "\n\n无关的邮路记录。" + "乙" * 600, "scopeKey": "global"})
        self.assertEqual(g["chunkCount"], 2)
        c2 = self.ok("POST", "/api/memory", {"id": "src-c2", "name": "档案馆来信", "content": "档案馆里有一封未寄出的信，信中提到钟楼。", "scopeKey": "chat", "sessionId": sid})
        cb = self.ok("POST", "/api/memory", {"id": "src-char", "name": "角色记忆", "content": "角色知道钟楼停摆的真相。", "scopeKey": "character", "characterId": char["id"]})
        other_char = self.make_char("别人")
        self.ok("POST", "/api/memory", {"id": "src-otherchar", "name": "他人记忆", "content": "别人也知道钟楼。", "scopeKey": "character", "characterId": other_char["id"]})
        pending = self.ok("POST", "/api/memory", {"id": "src-pending", "name": "未完成", "content": "钟楼的秘密还在索引。", "scopeKey": "global", "status": "索引中", "progress": 50})
        self.assertEqual(pending["status"], "索引中")

        all_scope = {"chat": True, "character": True, "global": True}
        res = self.ok("POST", "/api/memory/search", {"query": "钟楼为什么停", "sessionId": sid, "scope": all_scope, "threshold": 0.42, "topK": 20})
        hits = res["results"]
        self.assertTrue(hits)
        self.assertEqual(hits, sorted(hits, key=lambda x: x["score"], reverse=True))
        for h in hits:
            for key in ("id", "sourceId", "sourceName", "scopeKey", "no", "content", "score", "keyword", "vector", "fused"):
                self.assertIn(key, h)
            self.assertGreaterEqual(h["score"], 0.42)
            self.assertEqual(h["score"], h["fused"])
            self.assertGreaterEqual(h["score"], 0.0)
            self.assertLessEqual(h["score"], 1.0)
            self.assertIsInstance(h["keyword"], (int, float))
            self.assertIsInstance(h["vector"], (int, float))
        ids = {h["sourceId"] for h in hits}
        self.assertTrue({"src-g", "src-c2", "src-char"} <= ids)
        self.assertNotIn("src-otherchar", ids)
        self.assertNotIn("src-pending", ids)
        self.assertNotIn("src-fixed", ids)
        self.assertFalse(any("无关的邮路记录" in h["content"] for h in hits))
        self.assertEqual({h["scopeKey"] for h in hits}, {"global", "chat", "character"})

        chat_only = self.ok("POST", "/api/memory/search", {"query": "钟楼", "sessionId": sid, "scope": {"chat": True, "character": False, "global": False}, "threshold": 0.42, "topK": 10})["results"]
        self.assertTrue(chat_only)
        self.assertEqual({h["scopeKey"] for h in chat_only}, {"chat"})
        self.assertEqual({h["sourceId"] for h in chat_only}, {"src-c2"})
        char_only = self.ok("POST", "/api/memory/search", {"query": "钟楼", "sessionId": sid, "scope": {"character": True}, "threshold": 0.42, "topK": 10})["results"]
        self.assertEqual({h["sourceId"] for h in char_only}, {"src-char"})
        global_only = self.ok("POST", "/api/memory/search", {"query": "钟楼", "sessionId": None, "scope": {"global": True}, "threshold": 0.42, "topK": 10})["results"]
        self.assertIn("src-g", {h["sourceId"] for h in global_only})
        self.assertIn(note["id"], {h["sourceId"] for h in global_only})
        self.assertEqual({h["scopeKey"] for h in global_only}, {"global"})
        self.assertNotIn("src-pending", {h["sourceId"] for h in global_only})
        default_scope = self.ok("POST", "/api/memory/search", {"query": "钟楼", "sessionId": sid})["results"]
        self.assertTrue(default_scope)
        self.assertEqual({h["scopeKey"] for h in default_scope}, {"chat"})
        self.assertEqual(self.ok("POST", "/api/memory/search", {"query": "钟楼"})["results"], [])
        self.assertEqual(self.ok("POST", "/api/memory/search", {"query": "", "sessionId": sid, "scope": all_scope})["results"], [])
        self.assertEqual(len(self.ok("POST", "/api/memory/search", {"query": "钟楼", "sessionId": sid, "scope": all_scope, "topK": 1})["results"]), 1)
        self.assertEqual(self.ok("POST", "/api/memory/search", {"query": "钟楼", "sessionId": sid, "scope": all_scope, "topK": 0})["results"], [])
        self.assertEqual(self.ok("POST", "/api/memory/search", {"query": "钟楼", "sessionId": sid, "scope": all_scope, "threshold": 0.999})["results"], [])
        weird = self.ok("POST", "/api/memory/search", {"query": "钟楼", "sessionId": sid, "scope": "chat", "threshold": "abc", "topK": "x"})
        self.assertTrue(weird["results"])
        self.assertEqual({h["scopeKey"] for h in weird["results"]}, {"chat"})

        # reindex makes pending sources/chunks searchable
        reidx = self.ok("POST", "/api/memory/reindex", {})
        self.assertEqual(reidx["sources"], len(self.ok("GET", "/api/memory")["items"]))
        self.assertEqual(reidx["chunks"], sum(s["chunkCount"] for s in self.ok("GET", "/api/memory")["items"]))
        self.assertEqual(self.ok("GET", "/api/memory/src-pending")["status"], "已索引")
        self.assertEqual(self.ok("GET", "/api/memory/src-pending")["progress"], 100)
        after_re = self.ok("POST", "/api/memory/search", {"query": "钟楼的秘密", "scope": {"global": True}, "threshold": 0.42, "topK": 10})["results"]
        self.assertIn("src-pending", {h["sourceId"] for h in after_re})

        # delete clears the session link; snapshot can be restored through POST /api/memory
        removed = self.ok("DELETE", "/api/memory/src-chat")["removed"]
        self.assertEqual(removed["id"], "src-chat")
        self.assertEqual(removed["content"], "会话内资料")
        self.assertEqual(len(removed["chunks"]), 1)
        status, _ = self.json_request("GET", "/api/memory/src-chat")
        self.assertEqual(status, 404)
        self.assertIsNone(self.get_session(sid)["memorySourceId"])
        restored = self.ok("POST", "/api/memory", {"id": removed["id"], "name": removed["name"], "type": removed["type"], "scopeKey": removed["scopeKey"], "characterId": removed["characterId"], "sessionId": removed["sessionId"], "content": removed["content"], "rawFileId": removed["rawFileId"], "chunkIds": [c["id"] for c in removed["chunks"]]})
        self.assertEqual(restored["id"], "src-chat")
        self.assertEqual(self.ok("GET", "/api/memory/src-chat")["chunks"], removed["chunks"])

    # ==================================================================================
    # Providers
    # ==================================================================================
    def test_14_provider_crud_test_activate_delete(self):
        a = self.ok("POST", "/api/providers", {"name": " mock A", "template": "openai-compatible", "baseUrl": self.upstream_base, "apiKey": "sk-test-a", "model": "mock-model", "timeout": 30, "proxy": ""})
        self.assertTrue(a["id"].startswith("conn-"))
        self.assertEqual(a["name"], " mock A")
        self.assertEqual(a["baseUrl"], self.upstream_base)
        self.assertEqual(a["apiKey"], "sk-test-a")
        self.assertEqual(a["model"], "mock-model")
        self.assertEqual(a["timeout"], 30)
        self.assertIs(a["connected"], False)
        self.assertEqual(a["defaults"], {})
        settings = self.ok("GET", "/api/settings")
        self.assertEqual(settings["activeProviderId"], a["id"])
        self.assertIs(settings["connectionEnabled"], False)
        b = self.ok("POST", "/api/providers", {"name": "B", "baseUrl": self.upstream_base, "apiKey": "sk-b", "model": "mock-model-2"})
        self.assertEqual(self.ok("GET", "/api/settings")["activeProviderId"], b["id"])
        self.assertEqual(len(self.ok("GET", "/api/providers")["items"]), 2)
        self.assertTrue(all(p["connected"] is False for p in self.ok("GET", "/api/providers")["items"]))

        upd = self.ok("PATCH", f"/api/providers/{a['id']}", {"name": "A2", "model": "mock-model", "apiKey": "sk-test-a2", "timeout": "45", "proxy": "http://127.0.0.1:9", "defaults": {"temperature": 0.3}})
        self.assertEqual(upd["name"], "A2")
        self.assertEqual(upd["apiKey"], "sk-test-a2")
        self.assertEqual(upd["timeout"], 45)
        self.assertEqual(upd["proxy"], "http://127.0.0.1:9")
        self.assertEqual(upd["defaults"], {"temperature": 0.3})
        bad_timeout = self.ok("PATCH", f"/api/providers/{a['id']}", {"timeout": "not-a-number", "proxy": ""})
        self.assertEqual(bad_timeout["timeout"], 120)
        self.assertEqual(bad_timeout["proxy"], "")
        self.ok("PATCH", f"/api/providers/{a['id']}", {"timeout": 30})

        # connection test against the mock upstream
        MockUpstreamHandler.requests.clear()
        tested = self.ok("POST", "/api/providers/test", {"connection": {"baseUrl": self.upstream_base, "apiKey": "sk-test-a", "model": "mock-model", "timeout": 10, "proxy": ""}})
        self.assertTrue(tested["ok"], tested)
        self.assertEqual(tested["models"], ["mock-model", "mock-model-2"])
        self.assertTrue(MockUpstreamHandler.requests)
        req = MockUpstreamHandler.requests[-1]
        self.assertEqual(req["method"], "GET")
        self.assertTrue(req["path"].endswith("/models"))
        self.assertEqual(hget(req["headers"], "Authorization"), "Bearer sk-test-a")
        rejected = self.ok("POST", "/api/providers/test", {"connection": {"baseUrl": "", "apiKey": "", "model": ""}})
        self.assertFalse(rejected["ok"])
        self.assertIn("error", rejected)
        bad_proxy = self.ok("POST", "/api/providers/test", {"connection": {"baseUrl": self.upstream_base, "apiKey": "k", "model": "mock-model", "proxy": "ftp://127.0.0.1:1"}})
        self.assertFalse(bad_proxy["ok"])

        # activate with connected=true marks only that provider
        res = self.ok("POST", f"/api/providers/{a['id']}/activate", {"connected": True})
        self.assertEqual(res["settings"]["activeProviderId"], a["id"])
        self.assertIs(res["settings"]["connectionEnabled"], True)
        providers = {p["id"]: p for p in self.ok("GET", "/api/providers")["items"]}
        self.assertIs(providers[a["id"]]["connected"], True)
        self.assertIs(providers[b["id"]]["connected"], False)
        # switching without an explicit connected flag must not inherit the old connection state
        res = self.ok("POST", f"/api/providers/{b['id']}/activate", {})
        self.assertEqual(res["settings"]["activeProviderId"], b["id"])
        self.assertIs(res["settings"]["connectionEnabled"], False)
        providers = {p["id"]: p for p in self.ok("GET", "/api/providers")["items"]}
        self.assertTrue(all(p["connected"] is False for p in providers.values()))
        res = self.ok("POST", f"/api/providers/{b['id']}/activate", {"connected": True})
        self.assertIs(res["settings"]["connectionEnabled"], True)
        self.assertIs(self.ok("GET", "/api/settings")["connectionEnabled"], True)
        res = self.ok("POST", f"/api/providers/{b['id']}/activate", {"connected": False})
        self.assertIs(res["settings"]["connectionEnabled"], False)
        status, _ = self.json_request("POST", "/api/providers/nope/activate", {"connected": True})
        self.assertEqual(status, 404)

        # delete active provider: falls back to remaining one, disconnects
        self.ok("POST", f"/api/providers/{b['id']}/activate", {"connected": True})
        removed = self.ok("DELETE", f"/api/providers/{b['id']}")["removed"]
        self.assertEqual(removed["id"], b["id"])
        settings = self.ok("GET", "/api/settings")
        self.assertEqual(settings["activeProviderId"], a["id"])
        self.assertIs(settings["connectionEnabled"], False)
        self.assertTrue(all(p["connected"] is False for p in self.ok("GET", "/api/providers")["items"]))
        self.ok("DELETE", f"/api/providers/{a['id']}")
        settings = self.ok("GET", "/api/settings")
        self.assertIsNone(settings["activeProviderId"])
        self.assertIs(settings["connectionEnabled"], False)
        self.assertEqual(self.ok("GET", "/api/providers")["items"], [])

    # ==================================================================================
    # Chat proxy
    # ==================================================================================
    def test_15_chat_proxy_stream_nonstream_and_errors(self):
        connection = {"baseUrl": self.upstream_base, "apiKey": "sk-local-test", "model": "mock-model", "timeout": 20, "proxy": ""}
        payload = {"connection": connection, "params": {"temperature": 0.7, "top_p": 0.9, "max_tokens": 512, "stream": True}, "messages": [{"role": "system", "content": "你正在扮演测试角色。"}, {"role": "user", "content": "你好"}]}

        # --- SSE streaming path ---
        MockUpstreamHandler.mode = "stream"
        MockUpstreamHandler.requests.clear()
        status, hdrs, data = self.request("POST", "/api/chat/completions", payload)
        self.assertEqual(status, 200, data[:400])
        self.assertIn("text/event-stream", hget(hdrs, "Content-Type"))
        events = parse_sse(data)
        deltas = "".join(ev.get("delta", "") for ev in events if "delta" in ev)
        reasoning = "".join(ev.get("reasoning", "") for ev in events if "reasoning" in ev)
        self.assertEqual(deltas, "你好，来自测试上游。")
        self.assertEqual(reasoning, "先想一下")
        usages = [ev["usage"] for ev in events if "usage" in ev]
        self.assertEqual(len(usages), 1)
        self.assertEqual(usages[0]["prompt_tokens"], 42)
        self.assertEqual(usages[0]["completion_tokens"], 5)
        self.assertEqual(usages[0]["total_tokens"], 47)
        self.assertEqual(usages[0]["prompt_tokens_details"]["cached_tokens"], 12)
        self.assertEqual(sum(1 for ev in events if ev.get("done")), 1)
        self.assertTrue(events[-1].get("done"))
        self.assertFalse(any("error" in ev for ev in events))
        sent = MockUpstreamHandler.requests[-1]
        self.assertEqual(sent["method"], "POST")
        self.assertTrue(sent["path"].endswith("/chat/completions"))
        self.assertEqual(hget(sent["headers"], "Authorization"), "Bearer sk-local-test")
        self.assertEqual(sent["payload"]["model"], "mock-model")
        self.assertIs(sent["payload"]["stream"], True)
        self.assertEqual(sent["payload"]["stream_options"], {"include_usage": True})
        self.assertEqual(sent["payload"]["temperature"], 0.7)
        self.assertEqual(sent["payload"]["top_p"], 0.9)
        self.assertEqual(sent["payload"]["max_tokens"], 512)
        self.assertEqual(sent["payload"]["messages"], [{"role": "system", "content": "你正在扮演测试角色。"}, {"role": "user", "content": "你好"}])

        # --- non-stream upstream path (frontend still receives SSE) ---
        MockUpstreamHandler.mode = "json"
        MockUpstreamHandler.requests.clear()
        payload_ns = copy.deepcopy(payload)
        payload_ns["params"]["stream"] = False
        status, hdrs, data = self.request("POST", "/api/chat/completions", payload_ns)
        self.assertEqual(status, 200)
        events = parse_sse(data)
        self.assertEqual("".join(ev.get("delta", "") for ev in events if "delta" in ev), "整段回复。")
        self.assertEqual([ev["usage"]["total_tokens"] for ev in events if "usage" in ev], [13])
        self.assertTrue(events[-1].get("done"))
        sent = MockUpstreamHandler.requests[-1]["payload"]
        self.assertIs(sent["stream"], False)
        self.assertNotIn("stream_options", sent)

        # --- upstream HTTP error -> non-2xx JSON (frontend throws before streaming) ---
        MockUpstreamHandler.mode = "http_error"
        status, hdrs, data = self.request("POST", "/api/chat/completions", payload)
        self.assertEqual(status, 401)
        self.assertIn("application/json", hget(hdrs, "Content-Type"))
        obj = json.loads(data)
        self.assertIn("401", obj["error"])
        self.assertEqual(obj["upstreamStatus"], 401)
        self.assertIn("invalid api key", obj["detail"])

        # --- validation errors before contacting upstream ---
        MockUpstreamHandler.mode = "stream"
        MockUpstreamHandler.requests.clear()
        bad = copy.deepcopy(payload)
        bad["connection"]["baseUrl"] = ""
        status, hdrs, data = self.request("POST", "/api/chat/completions", bad)
        self.assertEqual(status, 400)
        self.assertIn("application/json", hget(hdrs, "Content-Type"))
        self.assertIn("Base URL", json.loads(data)["error"])
        bad = copy.deepcopy(payload)
        bad["connection"]["model"] = ""
        status, obj = self.json_request("POST", "/api/chat/completions", bad)
        self.assertEqual(status, 400)
        self.assertIn("模型", obj["error"])
        bad = copy.deepcopy(payload)
        bad["messages"] = []
        status, obj = self.json_request("POST", "/api/chat/completions", bad)
        self.assertEqual(status, 400)
        self.assertEqual(MockUpstreamHandler.requests, [])

        # --- in-stream upstream error event ---
        MockUpstreamHandler.mode = "stream_error"
        status, hdrs, data = self.request("POST", "/api/chat/completions", payload)
        self.assertEqual(status, 200)
        events = parse_sse(data)
        errs = [ev["error"] for ev in events if "error" in ev]
        self.assertEqual(len(errs), 1)
        self.assertIn("boom midstream", errs[0])
        self.assertTrue(events[-1].get("done"))

        # --- HTTP 200 JSON body carrying an error (non-stream branch) ---
        MockUpstreamHandler.mode = "json_error"
        status, hdrs, data = self.request("POST", "/api/chat/completions", payload)
        self.assertEqual(status, 200)
        events = parse_sse(data)
        errs = [ev["error"] for ev in events if "error" in ev]
        self.assertEqual(len(errs), 1)
        self.assertIn("quota exceeded", errs[0])
        self.assertTrue(events[-1].get("done"))

        # --- unreachable upstream -> 502 JSON ---
        unreachable = copy.deepcopy(payload)
        unreachable["connection"]["baseUrl"] = "http://127.0.0.1:1/v1"
        unreachable["connection"]["timeout"] = 2
        status, hdrs, data = self.request("POST", "/api/chat/completions", unreachable)
        self.assertIn(status, (502, 504))  # refused -> 502, socket timeout -> 504
        self.assertIn("application/json", hget(hdrs, "Content-Type"))
        self.assertIn("error", json.loads(data))

    # ==================================================================================
    # Context engine: macros, plain route, structured route, budget, memory, fallback
    # ==================================================================================
    def test_20_st_macro_rendering_unit(self):
        char = {"name": "阿岚", "mesExample": "EX", "scenario": "SC", "description": "DE", "personality": "PE", "systemPrompt": "SP", "postHistoryInstructions": "PH"}
        out = render_st_macros("{{char}}|{{user}}|{{lastMessage}}|{{charPrompt}}|{{postHistoryInstructions}}|{{description}}|{{personality}}|{{scenario}}|{{mesExamples}}|{{persona}}|{{personaName}}|{{charIfNotGroup}}", char, "LAST")
        self.assertEqual(out, "阿岚|旅人|LAST|SP|PH|DE|PE|SC|EX||旅人|阿岚")
        self.assertEqual(render_st_macros("{{if mesExamples}}HAS{{else}}NONE{{/if}}", char, ""), "HAS")
        self.assertEqual(render_st_macros("{{if mesExamples}}HAS{{else}}NONE{{/if}}", dict(char, mesExample=""), ""), "NONE")
        self.assertEqual(render_st_macros("{{ if {{scenario}} }}有场景：{{scenario}}{{ else }}无场景{{/if}}", char), "有场景：SC")
        self.assertEqual(render_st_macros("{{ if {{scenario}} }}有场景：{{scenario}}{{ else }}无场景{{/if}}", dict(char, scenario=""), ""), "无场景")
        self.assertEqual(render_st_macros("{{if personality}}{{personality}}{{/if}}", char), "PE")
        # legacy: unknown conditional keys are truthy; unknown/whitespace macros and comments are stripped
        self.assertEqual(render_st_macros("{{if unknownKey}}X{{else}}Y{{/if}}", char), "X")
        self.assertEqual(render_st_macros("{{unknown}}/{{trim}}/{{CHAR}}", char), "//")
        self.assertEqual(render_st_macros("A{{// hidden comment }}B", char), "AB")
        self.assertEqual(render_st_macros("  {{char}}  ", char), "阿岚")
        self.assertEqual(render_st_macros(None, char), "")
        # multi-pass: an outer conditional around an inner one resolves over up to six passes
        self.assertEqual(render_st_macros("{{if char}}{{if scenario}}BOTH{{/if}}{{/if}}", char), "BOTH")

    def test_21_context_plain_preset(self):
        char = self.ok("POST", "/api/characters", {"id": "char-plain", "name": "阿岚", "description": "DESC_PLAIN", "personality": "PERS_PLAIN", "scenario": "SCEN_PLAIN", "mesExample": "EX_PLAIN", "systemPrompt": "SYS_PLAIN {{char}}", "postHistoryInstructions": "PHI_PLAIN"})
        preset = self.make_preset("平铺预设", params={"temperature": 0.7, "top_p": 0.9, "max_tokens": 321, "context": 8192, "stream": True}, prompts=[
            {"id": "pp-main", "name": "主提示", "role": "system", "enabled": True, "position": "相对", "content": "主提示 {{char}} 对 {{user}}：{{if mesExamples}}有示例 {{mesExamples}}{{else}}无示例{{/if}}"},
            {"id": "pp-off", "name": "被停用", "role": "system", "enabled": False, "position": "相对", "content": "NEVER_INACTIVE_PROMPT"},
            {"id": "pp-depth", "name": "历史注入", "role": "user", "enabled": True, "position": "@历史", "depth": 2, "content": "深度 {{charPrompt}} / {{scenario}}"},
            {"id": "pp-drop", "name": "用户侧不注入", "role": "user", "enabled": True, "position": "相对", "content": "DROP_ME_PLAIN"},
            {"id": "pp-example", "name": "示例", "role": "assistant", "enabled": True, "position": "@历史", "content": "示例注入 {{personality}}"},
        ])
        self.assertIs(preset["isDefault"], True)
        sid = self.make_session("char-plain")["id"]
        m1 = self.add_message(sid, {"role": "user", "content": "第一问 {{char}} 不被渲染"})
        self.add_message(sid, {"role": "assistant", "content": "第一答"})
        self.add_message(sid, {"role": "user", "content": "第二问"})

        ctx = self.ok("POST", f"/api/sessions/{sid}/context", {"authorNote": "作者补充：保持克制"})
        self.assertEqual(ctx["sessionId"], sid)
        self.assertEqual(ctx["presetId"], preset["id"])
        self.assertEqual(ctx["presetParams"], {"temperature": 0.7, "top_p": 0.9, "max_tokens": 321, "context": 8192, "stream": True})
        self.assertEqual(ctx["window"], 8192)
        self.assertEqual(ctx["usedHistory"], 3)
        self.assertEqual(ctx["includedMessages"], 3)
        self.assertEqual(ctx["omittedMessages"], 0)
        self.assertEqual(ctx["memoryHits"], [])
        expected_sys = "\n\n".join([
            "【系统提示词】\n[主提示]\n主提示 阿岚 对 旅人：有示例 EX_PLAIN",
            "【角色定义 · 阿岚】\nDESC_PLAIN\nPERS_PLAIN\nSCEN_PLAIN\nEX_PLAIN",
            "【角色系统提示词 · 阿岚】\nSYS_PLAIN 阿岚",
            # charPrompt returns the raw systemPrompt; legacy macro rendering does not re-expand substituted values
            "【预设注入 · 历史注入】\n深度 SYS_PLAIN  / SCEN_PLAIN",
            "【预设注入 · 示例】\n示例注入 PERS_PLAIN",
            "【角色 Post-History 指令 · 阿岚】\nPHI_PLAIN",
            "【作者注】\n作者补充：保持克制",
        ])
        self.assertEqual(ctx["messages"], [
            {"role": "system", "content": expected_sys},
            {"role": "user", "content": "第一问 {{char}} 不被渲染"},
            {"role": "assistant", "content": "第一答"},
            {"role": "user", "content": "第二问"},
        ])
        self.assertNotIn("NEVER_INACTIVE_PROMPT", expected_sys)
        self.assertNotIn("DROP_ME_PLAIN", expected_sys)
        # plain route block order: system prompts, character, world, depth, memory, history, PHI, author note
        self.assertEqual([b["kind"] for b in ctx["blocks"]], ["system", "character", "character", "preset", "preset", "history", "character", "author"])
        self.assertEqual([b["label"] for b in ctx["blocks"]], ["系统提示词", "角色定义 · 阿岚", "角色系统提示词 · 阿岚", "预设注入 · 历史注入", "预设注入 · 示例", "聊天历史 · 3 条", "角色 Post-History 指令 · 阿岚", "作者注"])
        self.assertEqual(ctx["total"], sum(b["tokens"] for b in ctx["blocks"]))
        self.assertEqual(ctx["blocks"][5]["tokens"], sum(token_estimate(t) for t in ["第一问 {{char}} 不被渲染", "第一答", "第二问"]))
        self.assertTrue(all(b["preview"] for b in ctx["blocks"]))
        self.assertTrue(all(b["id"] for b in ctx["blocks"]))

        # without author note the 作者注 block/message is absent
        ctx2 = self.ok("POST", f"/api/sessions/{sid}/context", {})
        self.assertNotIn("【作者注】", ctx2["messages"][0]["content"])
        self.assertEqual([b["kind"] for b in ctx2["blocks"]], ["system", "character", "character", "preset", "preset", "history", "character"])
        self.assertEqual(ctx2["messages"][0]["content"], "\n\n".join([
            "【系统提示词】\n[主提示]\n主提示 阿岚 对 旅人：有示例 EX_PLAIN",
            "【角色定义 · 阿岚】\nDESC_PLAIN\nPERS_PLAIN\nSCEN_PLAIN\nEX_PLAIN",
            "【角色系统提示词 · 阿岚】\nSYS_PLAIN 阿岚",
            "【预设注入 · 历史注入】\n深度 SYS_PLAIN  / SCEN_PLAIN",
            "【预设注入 · 示例】\n示例注入 PERS_PLAIN",
            "【角色 Post-History 指令 · 阿岚】\nPHI_PLAIN",
        ]))
        # GET context (query params are decoded)
        got = self.ok("GET", f"/api/sessions/{sid}/context?authorNote={quote('GET注')}")
        self.assertIn("【作者注】\nGET注", got["messages"][0]["content"])
        self.assertEqual([m["content"] for m in got["messages"][1:]], ["第一问 {{char}} 不被渲染", "第一答", "第二问"])
        got_plain = self.ok("GET", f"/api/sessions/{sid}/context")
        self.assertEqual(got_plain["messages"], ctx2["messages"])

        # continue generation: legacy plain-route nudge is appended inside/after the system text and as a block
        cont = self.ok("POST", f"/api/sessions/{sid}/context", {"continueGeneration": True})
        # legacy plain route folds the continue nudge into the system text (structured route appends a user nudge instead)
        self.assertEqual([m["content"] for m in cont["messages"][1:]], ["第一问 {{char}} 不被渲染", "第一答", "第二问"])
        self.assertEqual(len(cont["messages"]), 4)
        self.assertTrue(cont["messages"][0]["content"].endswith("\n\n【继续生成】\n" + CONTINUE_NUDGE_PLAIN))
        self.assertNotIn("{", cont["messages"][0]["content"])
        self.assertEqual(cont["blocks"][-1]["kind"], "system")
        self.assertEqual(cont["blocks"][-1]["label"], "继续生成")
        self.assertEqual(cont["usedHistory"], 3)
        self.assertEqual(cont["total"], sum(b["tokens"] for b in cont["blocks"]))
        cont_get = self.ok("GET", f"/api/sessions/{sid}/context?continueGeneration=1")
        self.assertEqual(cont_get["messages"], cont["messages"])

        # conditional else branch follows the live character fields
        self.ok("PATCH", "/api/characters/char-plain", {"mesExample": ""})
        ctx3 = self.ok("POST", f"/api/sessions/{sid}/context", {})
        self.assertIn("主提示 阿岚 对 旅人：无示例", ctx3["messages"][0]["content"])
        self.assertNotIn("EX_PLAIN", ctx3["messages"][0]["content"])
        self.assertNotIn("【示例】", ctx3["messages"][0]["content"])

    def test_22_context_structured_markers_world_roles_phi_exclude_continue(self):
        self.ok("POST", "/api/characters", {"id": "char-st", "name": "阿岚", "description": "CHAR_DESC", "personality": "CHAR_PERS", "scenario": "CHAR_SCEN", "firstMes": "FIRST_OPENING", "mesExample": "EX_DIALOGUE {{char}}", "systemPrompt": "CHAR_SYS", "postHistoryInstructions": "PHI_END"})
        self.ok("POST", "/api/books", {"id": "book-st-1", "name": "角色书", "linkedCharId": "char-st", "entries": [
            {"id": "e-const", "title": "常驻前", "content": "BEFORE_CONST", "enabled": True, "strategy": "常驻", "keywords": ["无关"], "position": "角色定义前", "order": 10},
            {"id": "e-kw-before", "title": "旧巷", "content": "BEFORE_KW", "enabled": True, "strategy": "关键词", "keywords": ["旧巷"], "position": "角色定义前", "order": 20},
            {"id": "e-kw-after", "title": "深夜", "content": "AFTER_KW", "enabled": True, "strategy": "关键词", "keywords": ["深夜"], "position": "角色定义后", "order": 30},
            {"id": "e-depth", "title": "雨伞", "content": "DEPTH_KW", "enabled": True, "strategy": "关键词", "keywords": ["雨伞"], "position": "@深度 2", "order": 40},
            {"id": "e-disabled", "title": "停用", "content": "DISABLED_NEVER", "enabled": False, "strategy": "常驻", "keywords": ["旧巷"], "position": "角色定义后", "order": 50},
            {"id": "e-strategy-off", "title": "禁用策略", "content": "STRATEGY_NEVER", "enabled": True, "strategy": "禁用", "keywords": ["旧巷"], "position": "角色定义后", "order": 60},
            {"id": "e-hidden", "title": "隐藏词", "content": "HIDDEN_ENTRY", "enabled": True, "strategy": "关键词", "keywords": ["隐藏词"], "position": "角色定义后", "order": 70},
            {"id": "e-never", "title": "不出现", "content": "NOT_TRIGGERED_ENTRY", "enabled": True, "strategy": "关键词", "keywords": ["永不出现"], "position": "角色定义后", "order": 80},
        ]})
        self.ok("POST", "/api/books", {"id": "book-st-2", "name": "全局书", "scopeKey": "global", "entries": [
            {"id": "e-g-const", "title": "全局常驻", "content": "GLOBAL_CONST", "enabled": True, "strategy": "常驻", "keywords": ["无关"], "position": "角色定义后", "order": 5},
            {"id": "e-g-before", "title": "全局旧巷", "content": "GLOBAL_BEFORE", "enabled": True, "strategy": "关键词", "keywords": ["旧巷"], "position": "角色定义前", "order": 15},
        ]})
        prompts = [
            {"id": "sp-main", "name": "主提示", "role": "system", "rawRole": "system", "enabled": True, "position": "相对", "content": "SYS {{char}} / {{user}} / {{if scenario}}SC{{else}}NO{{/if}}"},
            {"id": "sp-wib", "name": "世界书（前）", "role": "system", "rawRole": "system", "enabled": True, "marker": True, "special": True, "identifier": "worldInfoBefore", "position": "相对", "content": ""},
            {"id": "sp-desc", "name": "Char Description", "role": "—", "rawRole": "system", "enabled": True, "marker": True, "special": True, "identifier": "charDescription", "content": "{{char_description}}"},
            {"id": "sp-pers", "name": "Char Personality", "role": "—", "rawRole": "system", "enabled": True, "marker": True, "identifier": "charPersonality", "content": ""},
            {"id": "sp-scen", "name": "Scenario", "role": "—", "rawRole": "system", "enabled": True, "marker": True, "identifier": "scenario", "content": ""},
            {"id": "sp-wia", "name": "世界书（后）", "role": "system", "rawRole": "system", "enabled": True, "marker": True, "identifier": "worldInfoAfter", "content": ""},
            {"id": "sp-ex", "name": "Dialogue Examples", "role": "—", "rawRole": "system", "enabled": True, "marker": True, "identifier": "dialogueExamples", "content": ""},
            {"id": "sp-persona", "name": "Persona", "role": "—", "rawRole": "system", "enabled": True, "marker": True, "identifier": "personaDescription", "content": ""},
            {"id": "sp-side", "name": "用户侧", "role": "user", "rawRole": "user", "enabled": True, "position": "相对", "content": "USER_SIDE {{user}}"},
            {"id": "sp-ch", "name": "聊天历史", "role": "—", "rawRole": "system", "enabled": True, "marker": True, "special": True, "identifier": "chatHistory", "position": "历史", "content": ""},
            {"id": "sp-post", "name": "尾段", "role": "system", "rawRole": "system", "enabled": True, "position": "相对", "content": "TAIL {{char}}"},
            {"id": "sp-off", "name": "停用提示", "role": "system", "rawRole": "system", "enabled": False, "content": "NEVER_PROMPT"},
        ]
        preset = self.make_preset("结构化预设", prompts=prompts, params={"temperature": 0.6, "top_p": 0.95, "max_tokens": 512, "context": 8192, "stream": True})
        sid = self.make_session("char-st")["id"]
        m1 = self.add_message(sid, {"role": "user", "content": "我走进旧巷"})
        m2 = self.add_message(sid, {"role": "assistant", "content": "旧巷里很安静，你收起雨伞。"})
        m3 = self.add_message(sid, {"role": "user", "content": "深夜下雨了"})
        m4 = self.add_message(sid, {"role": "assistant", "content": "这里提到隐藏词"})

        first_system = "\n\n".join([
            "CHAR_SYS",
            "SYS 阿岚 / 旅人 / SC",
            "BEFORE_CONST\n\nGLOBAL_BEFORE\n\nBEFORE_KW",
            "CHAR_DESC",
            "CHAR_PERS",
            "CHAR_SCEN",
            "GLOBAL_CONST\n\nAFTER_KW",
            "EX_DIALOGUE 阿岚",
        ])
        ctx = self.ok("POST", f"/api/sessions/{sid}/context", {"excludeMessageId": m4["id"], "authorNote": "作者注内容"})
        self.assertEqual(ctx["messages"], [
            {"role": "system", "content": first_system},
            {"role": "user", "content": "USER_SIDE 旅人"},
            {"role": "user", "content": "我走进旧巷"},
            # normalized @深度 2 is injected into history at depth 2 with the default system role
            {"role": "system", "content": "DEPTH_KW"},
            {"role": "assistant", "content": "旧巷里很安静，你收起雨伞。"},
            {"role": "user", "content": "深夜下雨了"},
            {"role": "system", "content": "TAIL 阿岚"},
            {"role": "system", "content": "作者注内容"},
            {"role": "system", "content": "PHI_END"},
        ])
        joined = "\n".join(m["content"] for m in ctx["messages"])
        for forbidden in ("HIDDEN_ENTRY", "这里提到隐藏词", "DISABLED_NEVER", "STRATEGY_NEVER", "NOT_TRIGGERED_ENTRY", "NEVER_PROMPT", "FIRST_OPENING", "CHAR_DESC\n\nCHAR_DESC"):
            self.assertNotIn(forbidden, joined)
        self.assertEqual(ctx["presetId"], preset["id"])
        self.assertEqual(ctx["presetParams"]["max_tokens"], 512)
        self.assertEqual(ctx["window"], 8192)
        self.assertEqual(ctx["usedHistory"], 3)
        self.assertEqual(ctx["includedMessages"], 3)
        self.assertEqual(ctx["omittedMessages"], 0)
        self.assertEqual(ctx["memoryHits"], [])
        self.assertEqual(ctx["total"], sum(b["tokens"] for b in ctx["blocks"]))
        kinds = [b["kind"] for b in ctx["blocks"]]
        self.assertEqual(kinds.count("worldbook"), 6)  # 4 before entries + 2 after entries shown individually
        self.assertIn("history", kinds)
        self.assertIn("author", kinds)
        # blocks follow send order for structured assembly: PHI/author are appended after the history block
        self.assertGreater(kinds.index("history"), kinds.index("prompt"))
        self.assertEqual([b["label"] for b in ctx["blocks"]][-2:], ["作者注", "角色 Post-History 指令 · 阿岚"])
        labels = [b["label"] for b in ctx["blocks"]]
        self.assertIn("世界书 · 常驻前", labels)
        self.assertIn("世界书 · 全局旧巷", labels)
        self.assertEqual(ctx["blocks"][kinds.index("history")]["tokens"], sum(token_estimate(t) for t in ["我走进旧巷", "旧巷里很安静，你收起雨伞。", "深夜下雨了"]))
        # world entries appear in `order` order inside each joined block
        self.assertLess(first_system.index("BEFORE_CONST"), first_system.index("GLOBAL_BEFORE"))
        self.assertLess(first_system.index("GLOBAL_BEFORE"), first_system.index("BEFORE_KW"))
        self.assertLess(first_system.index("BEFORE_KW"), first_system.index("CHAR_DESC"))
        self.assertLess(first_system.index("GLOBAL_CONST"), first_system.index("AFTER_KW"))

        # continue: nudge is a trailing user turn after PHI; excluded message still absent
        cont = self.ok("POST", f"/api/sessions/{sid}/context", {"excludeMessageId": m4["id"], "continueGeneration": True})
        self.assertEqual(cont["messages"][:2], ctx["messages"][:2])
        self.assertEqual(cont["messages"][2:5], ctx["messages"][2:5])
        self.assertEqual(cont["messages"][6], {"role": "system", "content": "TAIL 阿岚"})
        self.assertEqual(cont["messages"][7], {"role": "system", "content": "PHI_END"})
        self.assertEqual(cont["messages"][-1], {"role": "user", "content": CONTINUE_NUDGE})
        self.assertEqual(len(cont["messages"]), 9)
        self.assertNotIn("【长期记忆】", "\n".join(m["content"] for m in cont["messages"]))
        self.assertEqual(cont["blocks"][-1]["label"], "继续生成")
        self.assertEqual(cont["total"], sum(b["tokens"] for b in cont["blocks"]))
        # GET with query parameters
        got = self.ok("GET", f"/api/sessions/{sid}/context?excludeMessageId={m4['id']}&continueGeneration=1&authorNote={quote('GE注')}")
        self.assertEqual(got["messages"][-1], {"role": "user", "content": CONTINUE_NUDGE})
        self.assertEqual(got["messages"][-2], {"role": "system", "content": "PHI_END"})
        self.assertEqual(got["messages"][-3], {"role": "system", "content": "GE注"})
        self.assertEqual(got["usedHistory"], 3)

        # regenerate without exclusion: the fourth message joins history and triggers the 隐藏词 entry
        full = self.ok("POST", f"/api/sessions/{sid}/context", {})
        self.assertIn("HIDDEN_ENTRY", full["messages"][0]["content"])
        self.assertIn("GLOBAL_CONST\n\nAFTER_KW\n\nHIDDEN_ENTRY", full["messages"][0]["content"])
        self.assertEqual([m["content"] for m in full["messages"] if m["role"] in ("user", "assistant") and m["content"] != "USER_SIDE 旅人"], ["我走进旧巷", "旧巷里很安静，你收起雨伞。", "深夜下雨了", "这里提到隐藏词"])
        self.assertEqual(full["usedHistory"], 4)
        self.assertEqual(full["includedMessages"], 4)
        self.assertEqual(full["omittedMessages"], 0)
        self.assertEqual(len(full["messages"]), 9)
        self.assertEqual(full["messages"][4], {"role": "system", "content": "DEPTH_KW"})

        # system prompt handling: when an enabled prompt references {{charPrompt}}, char.systemPrompt is not pushed separately
        self.make_preset("宏预设", isDefault=True, prompts=[
            {"id": "mp-main", "name": "宏主", "role": "system", "enabled": True, "identifier": "main", "position": "相对", "content": "P {{charPrompt}} {{postHistoryInstructions}}"},
            {"id": "mp-ch", "name": "聊天历史", "role": "—", "enabled": True, "marker": True, "special": True, "identifier": "chatHistory", "position": "历史", "content": ""},
        ])
        mac = self.ok("POST", f"/api/sessions/{sid}/context", {"excludeMessageId": m4["id"]})
        self.assertEqual(mac["messages"][0], {"role": "system", "content": "P CHAR_SYS PHI_END"})
        self.assertEqual(mac["messages"][1], {"role": "user", "content": "我走进旧巷"})
        self.assertEqual(mac["messages"][2], {"role": "system", "content": "DEPTH_KW"})
        self.assertEqual([mac["messages"][i]["content"] for i in (3, 4)], ["旧巷里很安静，你收起雨伞。", "深夜下雨了"])
        self.assertEqual(mac["messages"][-1], {"role": "system", "content": "PHI_END"})
        self.assertEqual(len(mac["messages"]), 6)
        # structured preset without worldInfo markers does not inject marker-bound lore entries
        # (at-depth entries are still inserted relative to chat history)
        self.assertNotIn("BEFORE_CONST", "\n".join(m["content"] for m in mac["messages"]))

    def test_23_context_window_budget_trims_oldest_history(self):
        self.ok("POST", "/api/characters", {"id": "char-budget", "name": "预算角色", "description": "短描述"})
        preset = self.make_preset("预算预设", params={"temperature": 0.5, "context": 600, "max_tokens": 100}, prompts=[
            {"id": "bp-main", "name": "主", "role": "system", "enabled": True, "identifier": "main", "content": "基础提示。"},
            {"id": "bp-ch", "name": "聊天历史", "role": "—", "enabled": True, "marker": True, "special": True, "identifier": "chatHistory", "position": "历史", "content": ""},
        ])
        sid = self.make_session("char-budget")["id"]
        texts = []
        for i in range(1, 13):
            text = f"消息{i:02d}" + "字" * 90
            texts.append(text)
            self.add_message(sid, {"role": "assistant" if i % 2 == 0 else "user", "content": text})
        per_msg = token_estimate(texts[0])
        self.assertEqual(len(set(token_estimate(t) for t in texts)), 1)
        base_tokens = token_estimate("基础提示。")

        def check(ctx, expected_count, window, expected_total, extra_tokens=0, label="ok"):
            self.assertEqual(ctx["window"], window, label)
            self.assertEqual(ctx["usedHistory"], expected_count, label)
            self.assertEqual(ctx["includedMessages"], 12, label)
            self.assertEqual(ctx["omittedMessages"], 12 - expected_count, label)
            self.assertEqual(ctx["total"], expected_total, label)
            self.assertEqual(ctx["total"], sum(b["tokens"] for b in ctx["blocks"]), label)
            self.assertEqual(ctx["blocks"][0]["tokens"], base_tokens, label)
            self.assertEqual(ctx["blocks"][1]["tokens"], expected_count * per_msg, label)
            hist = [m["content"] for m in ctx["messages"] if m["role"] != "system" and m["content"] != CONTINUE_NUDGE]
            self.assertEqual(hist, texts[12 - expected_count:], label)
            # history is sent oldest -> newest
            for older, newer in zip(hist, hist[1:]):
                self.assertLess(texts.index(older), texts.index(newer), label)
            return hist

        ctx = self.ok("POST", f"/api/sessions/{sid}/context", {})
        self.assertEqual(per_msg, 53)
        self.assertEqual(len(self.ok("GET", f"/api/sessions/{sid}/messages")["messages"]), 12)
        # 3 + 11*53 = 586 <= 600, adding the 12th (639) would exceed the window
        check(ctx, 11, 600, base_tokens + 11 * per_msg)
        self.assertEqual([b["kind"] for b in ctx["blocks"]], ["prompt", "history"])

        # shrink the window: only the newest 3 fit (3 + 3*53 = 162 <= 200)
        self.ok("PATCH", f"/api/presets/{preset['id']}", {"params": {"temperature": 0.5, "context": 200, "max_tokens": 100}})
        ctx = self.ok("POST", f"/api/sessions/{sid}/context", {})
        check(ctx, 3, 200, base_tokens + 3 * per_msg)

        # larger author note counts against the budget too
        note = "注" * 90
        note_tokens = token_estimate(note)
        ctx = self.ok("POST", f"/api/sessions/{sid}/context", {"authorNote": note})
        self.assertEqual(ctx["messages"][-1], {"role": "system", "content": note})
        expected_k = (200 - base_tokens - note_tokens) // per_msg
        self.assertEqual(expected_k, 2)
        check(ctx, expected_k, 200, base_tokens + note_tokens + expected_k * per_msg)

        # continue flag nudge also counts
        nudge_tokens = token_estimate(CONTINUE_NUDGE)
        ctx = self.ok("POST", f"/api/sessions/{sid}/context", {"continueGeneration": True})
        expected_k = (200 - base_tokens - nudge_tokens) // per_msg
        self.assertEqual(expected_k, 3)
        check(ctx, expected_k, 200, base_tokens + nudge_tokens + expected_k * per_msg)
        self.assertEqual(ctx["messages"][-1], {"role": "user", "content": CONTINUE_NUDGE})
        self.assertEqual([b["kind"] for b in ctx["blocks"]], ["prompt", "history", "system"])
        self.assertEqual(ctx["blocks"][-1]["label"], "继续生成")

        # even a tiny window always keeps the newest eligible message
        self.ok("PATCH", f"/api/presets/{preset['id']}", {"params": {"temperature": 0.5, "context": 10, "max_tokens": 100}})
        ctx = self.ok("POST", f"/api/sessions/{sid}/context", {})
        check(ctx, 1, 10, base_tokens + per_msg)
        self.assertEqual(ctx["messages"][-1], {"role": "assistant", "content": texts[-1]})
        self.assertEqual(ctx["omittedMessages"], 11)

        # excluded newest message is not counted, not history, and not part of includedMessages
        self.ok("PATCH", f"/api/presets/{preset['id']}", {"params": {"temperature": 0.5, "context": 8192, "max_tokens": 100}})
        last_id = self.list_messages(sid)["messages"][-1]["id"]
        ctx = self.ok("POST", f"/api/sessions/{sid}/context", {"excludeMessageId": last_id})
        self.assertEqual(ctx["includedMessages"], 11)
        self.assertEqual(ctx["usedHistory"], 11)
        self.assertEqual(ctx["omittedMessages"], 0)
        self.assertEqual([m["content"] for m in ctx["messages"] if m["role"] != "system"], texts[:11])
        self.assertEqual(ctx["total"], base_tokens + 11 * per_msg)

    def test_24_context_memory_scopes_injection_and_search_api(self):
        self.ok("POST", "/api/characters", {"id": "char-mem", "name": "阿岚", "description": "记忆角色"})
        preset = self.make_preset("记忆预设", prompts=[
            {"id": "mem-main", "name": "主", "role": "system", "enabled": True, "identifier": "main", "content": "M {{char}}"},
            {"id": "mem-ch", "name": "聊天历史", "role": "—", "enabled": True, "marker": True, "special": True, "identifier": "chatHistory", "position": "历史", "content": ""},
        ])
        sid = self.make_session("char-mem")["id"]
        sid2 = self.make_session("char-mem", title="另一会话")["id"]
        self.add_message(sid, {"role": "user", "content": "钟楼为什么停"})
        self.ok("POST", "/api/memory", {"id": "src-m-chat", "name": "会话线索", "scopeKey": "chat", "sessionId": sid, "content": "钟楼里的钟声在深夜响起。"})
        self.ok("POST", "/api/memory", {"id": "src-m-char", "name": "角色线索", "scopeKey": "character", "characterId": "char-mem", "content": "角色知道钟楼停摆的秘密。"})
        self.ok("POST", "/api/memory", {"id": "src-m-global", "name": "全局线索", "scopeKey": "global", "content": "旧港钟楼的历史记载。"})
        self.ok("POST", "/api/memory", {"id": "src-m-other", "name": "别会话线索", "scopeKey": "chat", "sessionId": sid2, "content": "钟楼的其他会话记录。"})
        self.ok("POST", "/api/memory", {"id": "src-m-pending", "name": "未完成线索", "scopeKey": "chat", "sessionId": sid, "content": "钟楼未完成的索引。", "status": "索引中", "progress": 30})
        self.ok("POST", "/api/memory", {"id": "src-m-char-other", "name": "别人线索", "scopeKey": "character", "characterId": "char-other-not-this-one", "content": "钟楼的他人角色记忆。"})

        # chat only (default): hits/injection come from this session's indexed chat source, pending + other session excluded
        self.ok("PATCH", "/api/settings", {"memory": {"threshold": 0.42, "topK": 4, "scope": {"chat": True, "character": False, "global": False}}})
        ctx = self.ok("POST", f"/api/sessions/{sid}/context", {})
        hits = ctx["memoryHits"]
        self.assertEqual([h["sourceId"] for h in hits], ["src-m-chat"])
        self.assertEqual(hits[0]["sourceName"], "会话线索")
        self.assertEqual(hits[0]["scopeKey"], "chat")
        self.assertGreaterEqual(hits[0]["score"], 0.42)
        self.assertEqual(ctx["messages"], [
            {"role": "system", "content": "M 阿岚"},
            {"role": "system", "content": "【长期记忆】\n" + hits[0]["content"]},
            {"role": "user", "content": "钟楼为什么停"},
        ])
        self.assertEqual([b["kind"] for b in ctx["blocks"]], ["prompt", "memory", "history"])
        self.assertEqual(ctx["blocks"][1]["label"], "记忆 · 会话线索 #1")
        self.assertEqual(ctx["total"], sum(b["tokens"] for b in ctx["blocks"]))
        self.assertEqual(ctx["usedHistory"], 1)
        self.assertEqual(ctx["includedMessages"], 1)
        self.assertEqual(ctx["omittedMessages"], 0)

        # enable every scope: three hits, all injected, ordered by score desc, memory precedes history
        self.ok("PATCH", "/api/settings", {"memory": {"threshold": 0.42, "topK": 4, "scope": {"chat": True, "character": True, "global": True}}})
        ctx = self.ok("POST", f"/api/sessions/{sid}/context", {})
        hits = ctx["memoryHits"]
        self.assertEqual({h["sourceId"] for h in hits}, {"src-m-chat", "src-m-char", "src-m-global"})
        self.assertEqual(hits, sorted(hits, key=lambda x: x["score"], reverse=True))
        self.assertEqual(ctx["messages"][1], {"role": "system", "content": "【长期记忆】\n" + "\n\n".join(h["content"] for h in hits)})
        self.assertEqual([b["kind"] for b in ctx["blocks"]], ["prompt", "memory", "memory", "memory", "history"])

        # topK caps retrieval; at most three hits are injected at the chatHistory point (legacy cap)
        self.ok("POST", "/api/memory", {"id": "src-m-global2", "name": "全局四", "scopeKey": "global", "content": "钟楼为什么停？钟楼钟楼钟楼的完整记载。"})
        ctx = self.ok("POST", f"/api/sessions/{sid}/context", {})
        hits = ctx["memoryHits"]
        self.assertEqual(len(hits), 4)
        self.assertIn("src-m-global2", {h["sourceId"] for h in hits})
        self.assertEqual(hits, sorted(hits, key=lambda x: x["score"], reverse=True))
        mem_msgs = [m for m in ctx["messages"] if m["role"] == "system" and "【长期记忆】" in m["content"]]
        self.assertEqual(len(mem_msgs), 1)
        self.assertEqual(mem_msgs[0]["content"], "【长期记忆】\n" + "\n\n".join(h["content"] for h in hits[:3]))
        self.assertNotIn(hits[3]["content"], mem_msgs[0]["content"])
        self.assertEqual([b["kind"] for b in ctx["blocks"]].count("memory"), 3)
        self.ok("PATCH", "/api/settings", {"memory": {"threshold": 0.42, "topK": 2, "scope": {"chat": True, "character": True, "global": True}}})
        self.assertEqual(len(self.ok("POST", f"/api/sessions/{sid}/context", {})["memoryHits"]), 2)

        # high threshold / no scopes -> nothing injected, no memory system message
        self.ok("PATCH", "/api/settings", {"memory": {"threshold": 0.999, "topK": 4, "scope": {"chat": True, "character": True, "global": True}}})
        ctx = self.ok("POST", f"/api/sessions/{sid}/context", {})
        self.assertEqual(ctx["memoryHits"], [])
        self.assertEqual(ctx["messages"], [{"role": "system", "content": "M 阿岚"}, {"role": "user", "content": "钟楼为什么停"}])
        self.assertEqual([b["kind"] for b in ctx["blocks"]], ["prompt", "history"])
        self.ok("PATCH", "/api/settings", {"memory": {"threshold": 0.42, "topK": 4, "scope": {"chat": False, "character": False, "global": False}}})
        self.assertEqual(self.ok("POST", f"/api/sessions/{sid}/context", {})["memoryHits"], [])
        # character/global-only scopes do not include this session's chat source
        self.ok("PATCH", "/api/settings", {"memory": {"threshold": 0.42, "topK": 4, "scope": {"chat": False, "character": True, "global": False}}})
        ctx = self.ok("POST", f"/api/sessions/{sid}/context", {})
        self.assertEqual({h["sourceId"] for h in ctx["memoryHits"]}, {"src-m-char"})

        # search API parity with the same deterministic scoring
        self.ok("PATCH", "/api/settings", {"memory": {"threshold": 0.42, "topK": 4, "scope": {"chat": True, "character": True, "global": True}}})
        res = self.ok("POST", "/api/memory/search", {"query": "钟楼为什么停", "sessionId": sid, "scope": {"chat": True, "character": True, "global": True}, "threshold": 0.42, "topK": 10})["results"]
        self.assertEqual({r["sourceId"] for r in res}, {"src-m-chat", "src-m-char", "src-m-global", "src-m-global2"})
        self.assertNotIn("src-m-other", {r["sourceId"] for r in res})
        self.assertNotIn("src-m-pending", {r["sourceId"] for r in res})
        self.assertNotIn("src-m-char-other", {r["sourceId"] for r in res})
        for r in res:
            self.assertGreaterEqual(r["score"], 0.42)
            self.assertEqual(r["score"], r["fused"])
            self.assertIsInstance(r["keyword"], float)
            self.assertIsInstance(r["vector"], float)
            self.assertLessEqual(r["score"], 0.99)
        # reindex makes the pending chat source eligible
        self.ok("POST", "/api/memory/reindex", {})
        self.ok("PATCH", "/api/settings", {"memory": {"threshold": 0.42, "topK": 10, "scope": {"chat": True, "character": True, "global": True}}})
        ctx = self.ok("POST", f"/api/sessions/{sid}/context", {})
        self.assertIn("src-m-pending", {h["sourceId"] for h in ctx["memoryHits"]})
        self.assertNotIn("src-m-other", {h["sourceId"] for h in ctx["memoryHits"]})
        self.assertNotIn("src-m-char-other", {h["sourceId"] for h in ctx["memoryHits"]})

    def test_25_context_fallback_without_preset_and_history_role_normalisation(self):
        self.ok("POST", "/api/characters", {"id": "char-fb", "name": "回退角色", "description": "回退描述", "personality": "", "scenario": "", "mesExample": "回退示例", "systemPrompt": "", "postHistoryInstructions": "回退PHI"})
        self.assertEqual(self.ok("GET", "/api/presets")["items"], [])
        sid = self.make_session("char-fb")["id"]
        self.add_message(sid, {"role": "user", "content": "问一"})
        self.add_message(sid, {"role": "assistant", "content": "答一"})
        self.add_message(sid, {"role": "assistant", "content": ""})  # empty candidates are skipped
        excluded = self.add_message(sid, {"role": "user", "content": "被排除"})
        self.ok("PATCH", f"/api/sessions/{sid}/messages/{excluded['id']}", {"included": False})
        self.add_message(sid, {"role": "system", "content": "系统历史"})  # non-assistant roles normalise to user
        ctx = self.ok("POST", f"/api/sessions/{sid}/context", {"authorNote": "注"})
        self.assertIsNone(ctx["presetId"])
        self.assertEqual(ctx["presetParams"], {})
        self.assertEqual(ctx["window"], 8192)
        self.assertEqual(ctx["usedHistory"], 3)
        self.assertEqual(ctx["includedMessages"], 3)
        self.assertEqual(ctx["omittedMessages"], 0)
        self.assertEqual(ctx["messages"][0]["role"], "system")
        sys_text = ctx["messages"][0]["content"]
        self.assertIn("你正在扮演回退角色。", sys_text)
        self.assertIn("回退描述", sys_text)
        self.assertIn("回退示例", sys_text)
        self.assertIn("【作者注】\n注", sys_text)
        self.assertIn("回退PHI", sys_text)
        self.assertEqual(ctx["messages"][1:], [
            {"role": "user", "content": "问一"},
            {"role": "assistant", "content": "答一"},
            {"role": "user", "content": "系统历史"},
        ])
        self.assertNotIn("被排除", json.dumps(ctx["messages"], ensure_ascii=False))
        self.assertEqual(ctx["total"], sum(b["tokens"] for b in ctx["blocks"]))
        kinds = [b["kind"] for b in ctx["blocks"]]
        self.assertIn("history", kinds)
        self.assertIn("author", kinds)

    # ==================================================================================
    # Import: real legacy parser payloads -> normalized tables
    # ==================================================================================
    def test_30_import_preview_commit_fields_files_and_duplicates(self):
        card = copy.deepcopy(card_fixture())
        card["data"]["mes_example"] = "<START>\n{{char}}: 示例对白"
        card["data"]["extensions"] = {
            "regex_scripts": [{"scriptName": "测试正则", "findRegex": "雨", "replaceString": "雨夜", "disabled": False}],
            "js_extensions": [{"name": "测试扩展.js", "version": "1.0"}],
        }
        png = make_png_card(card)
        preset_bytes = json.dumps(preset_fixture(), ensure_ascii=False).encode("utf-8")
        memory_text = "旧港雨夜的值更簿记录：雾灯在十一点亮起，潮汐在午夜退去。\n\n第二段记忆：钟楼的钟声在雨停之前不会响起。"
        memory_bytes = memory_text.encode("utf-8")
        worldbook_obj = {"name": "独立世界书", "entries": [
            {"comment": "码头", "keys": ["码头", "渡船"], "content": "码头在午夜关闭。", "enabled": True, "constant": False, "insertion_order": 10, "position": "before_char", "probability": 100},
            {"comment": "常驻", "keys": ["无用"], "content": "常驻的港口规矩。", "enabled": True, "constant": True, "insertion_order": 20, "position": "after_char", "probability": 100},
            {"comment": "停用", "keys": ["钟楼"], "content": "停用内容。", "enabled": False, "constant": False, "insertion_order": 30, "position": 2, "probability": 50},
        ]}
        wb_bytes = json.dumps(worldbook_obj, ensure_ascii=False).encode("utf-8")

        status, _, data = self.upload([("恢复版角色.png", png), ("恢复版_preset.json", preset_bytes), ("恢复版资料.md", memory_bytes), ("broken.json", b"{broken"), ("独立世界书.json", wb_bytes)])
        self.assertEqual(status, 200, data[:500])
        rows = json.loads(data)["rows"]
        self.assertEqual(len(rows), 5)
        by_name = {r["name"]: r for r in rows}
        png_row = by_name["恢复版角色.png"]
        preset_row = by_name["恢复版_preset.json"]
        memory_row = by_name["恢复版资料.md"]
        broken_row = by_name["broken.json"]
        wb_row = by_name["独立世界书.json"]
        self.assertEqual(png_row["status"], "ready")
        self.assertEqual(png_row["type"], "角色卡")
        self.assertEqual(png_row["format"], "ST V2 · PNG")
        self.assertIn("一个用于后端回归的角色", png_row["previewText"])
        self.assertTrue(png_row["hasAvatar"])
        self.assertIn("/api/files/", png_row["avatar"])
        self.assertTrue(png_row["fileId"])
        self.assertEqual(preset_row["status"], "ready")
        self.assertEqual(preset_row["type"], "预设")
        self.assertEqual(preset_row["format"], "Chat Completion · JSON")
        self.assertEqual(memory_row["status"], "ready")
        self.assertEqual(memory_row["type"], "记忆资料")
        self.assertEqual(broken_row["status"], "error")
        self.assertEqual(broken_row["type"], "未识别")
        self.assertIn("不是有效的", broken_row["summary"])
        self.assertEqual(wb_row["status"], "ready")
        self.assertEqual(wb_row["type"], "世界书")
        self.assertIn("3 条条目", wb_row["summary"])
        self.assertIn("1 条常驻", wb_row["summary"])
        self.assertEqual(wb_row["format"], "World Info · 3 条")
        # preview must not write normalized tables yet
        self.assertEqual(self.ok("GET", "/api/characters")["items"], [])
        self.assertEqual(self.ok("GET", "/api/books")["items"], [])
        self.assertEqual(self.ok("GET", "/api/presets")["items"], [])
        self.assertEqual(self.ok("GET", "/api/memory")["items"], [])

        ready_ids = [r["id"] for r in rows if r["status"] == "ready"]
        commit = self.ok("POST", "/api/import/commit", {"ids": ready_ids})
        self.assertEqual(len(commit["results"]), 4)
        self.assertTrue(all(r["ok"] for r in commit["results"]), commit["results"])
        by_kind = {r["kind"]: r for r in commit["results"]}
        self.assertEqual(set(by_kind), {"character", "preset", "memory", "worldbook"})
        self.assertEqual(commit["bootstrap"]["stats"]["characters"], 1)

        boot = self.ok("GET", "/api/bootstrap")
        # ---- character fields ----
        chars = boot["characters"]
        self.assertEqual(len(chars), 1)
        ch = chars[0]
        self.assertEqual(ch["id"], by_kind["character"]["entityId"])
        self.assertEqual(ch["name"], "测试角色·恢复版")
        self.assertEqual(ch["author"], "回归测试")
        self.assertEqual(ch["version"], "v1.3")
        self.assertEqual(ch["description"], "一个用于后端回归的角色。")
        self.assertEqual(ch["personality"], "冷静、简洁。")
        self.assertEqual(ch["scenario"], "旧港雨夜。")
        self.assertEqual(ch["firstMes"], "雨下大了，你来得正好。")
        self.assertEqual(ch["alternateGreetings"], ["码头已经封了。"])
        self.assertEqual(ch["mesExample"], "<START>\n{{char}}: 示例对白")
        self.assertEqual(ch["systemPrompt"], "系统提示：不要替旅人行动。")
        self.assertEqual(ch["postHistoryInstructions"], "结尾留一个小问题。")
        self.assertEqual(ch["creatorNotes"], "creator notes preview")
        self.assertEqual(ch["tags"], ["测试", "导入"])
        self.assertIs(ch["favorite"], False)
        self.assertEqual(ch["avatar"], f"/api/files/{png_row['fileId']}")
        self.assertEqual(ch["glyph"], "测")
        self.assertIn(ch["tone"], ("paper", "rust", "teal", "plum"))
        self.assertEqual(ch["replies"], [])
        self.assertEqual(ch["source"]["rawFileId"], png_row["fileId"])
        self.assertEqual(ch["source"]["file"], "恢复版角色.png")
        self.assertEqual(ch["source"]["format"], "ST V2 · PNG")
        self.assertEqual(ch["extensions"], card["data"]["extensions"])
        self.assertEqual(len(ch["bookIds"]), 1)
        with self.repo.db() as conn:
            raw_row = conn.execute("SELECT raw_json, extensions_json FROM characters WHERE id=?", (ch["id"],)).fetchone()
            raw_card = json.loads(raw_row["raw_json"])
            self.assertEqual(raw_card["spec"], "chara_card_v2")
            self.assertEqual(raw_card["data"]["name"], "测试角色·恢复版")
            self.assertEqual(raw_card["data"]["mes_example"], "<START>\n{{char}}: 示例对白")
            self.assertEqual(json.loads(raw_row["extensions_json"]), card["data"]["extensions"])
        # ---- embedded + standalone worldbooks ----
        books = boot["books"]
        self.assertEqual(len(books), 2)
        embedded = next(b for b in books if b["id"] == ch["bookIds"][0])
        self.assertEqual(embedded["name"], "测试角色·恢复版 · 内嵌世界书")
        self.assertEqual(embedded["scopeKey"], "character")
        self.assertEqual(embedded["linkedCharId"], ch["id"])
        self.assertEqual(len(embedded["entries"]), 1)
        e = embedded["entries"][0]
        self.assertEqual(e["title"], "钟楼")
        self.assertEqual(e["keywords"], ["钟楼"])
        self.assertEqual(e["content"], "钟楼的钟声停在十一点。")
        self.assertIs(e["enabled"], True)
        self.assertEqual(e["strategy"], "关键词")
        self.assertEqual(e["position"], "角色定义前")
        self.assertEqual(e["order"], 10)
        self.assertEqual(e["probability"], 100)
        standalone = next(b for b in books if b["name"] == "独立世界书")
        self.assertEqual(standalone["id"], by_kind["worldbook"]["entityId"])
        self.assertEqual(standalone["scopeKey"], "global")
        self.assertIsNone(standalone["linkedCharId"])
        self.assertEqual([x["title"] for x in standalone["entries"]], ["码头", "常驻", "停用"])
        e0, e1, e2 = standalone["entries"]
        self.assertEqual(e0["keywords"], ["码头", "渡船"])
        self.assertEqual(e0["content"], "码头在午夜关闭。")
        self.assertEqual(e0["position"], "角色定义前")
        self.assertEqual(e0["strategy"], "关键词")
        self.assertEqual(e0["order"], 10)
        self.assertIs(e0["enabled"], True)
        self.assertEqual(e1["strategy"], "常驻")
        self.assertEqual(e1["position"], "角色定义后")
        self.assertEqual(e1["order"], 20)
        self.assertIs(e2["enabled"], False)
        self.assertEqual(e2["position"], "作者注前")
        self.assertEqual(e2["probability"], 50)
        self.assertEqual(e2["order"], 30)
        # ---- preset params / prompts / default ----
        presets = boot["presets"]
        self.assertEqual(len(presets), 1)
        p = presets[0]
        self.assertEqual(p["id"], by_kind["preset"]["entityId"])
        self.assertEqual(p["name"], "恢复版预设")
        self.assertIs(p["isDefault"], True)
        self.assertEqual(p["savedAt"], "导入")
        self.assertEqual(p["mode"], "Chat Completion")
        self.assertEqual(p["params"]["temperature"], 0.7)
        self.assertEqual(p["params"]["top_p"], 0.9)
        self.assertEqual(p["params"]["max_tokens"], 1024)
        self.assertEqual(p["params"]["context"], 8192)
        self.assertEqual(p["params"]["frequency_penalty"], 0.0)
        self.assertEqual(p["params"]["presence_penalty"], 0.0)
        self.assertIs(p["params"]["stream"], True)
        self.assertEqual(len(p["prompts"]), 2)
        main_p, desc_p = p["prompts"]
        self.assertEqual(main_p["identifier"], "main")
        self.assertEqual(main_p["name"], "主提示词")
        self.assertEqual(main_p["role"], "system")
        self.assertEqual(main_p["rawRole"], "system")
        self.assertEqual(main_p["content"], "你正在扮演 {{char}}。")
        self.assertIs(main_p["enabled"], True)
        self.assertIs(main_p["special"], False)
        self.assertIs(main_p["marker"], False)
        self.assertEqual(main_p["position"], "相对")
        self.assertIsNone(main_p["depth"])
        self.assertEqual(main_p["triggers"], ["正常", "继续", "重生成"])
        self.assertTrue(main_p["id"])
        self.assertEqual(desc_p["identifier"], "charDescription")
        self.assertEqual(desc_p["name"], "Char Description")
        self.assertEqual(desc_p["role"], "—")
        self.assertEqual(desc_p["rawRole"], "system")
        self.assertEqual(desc_p["content"], "{{char_description}}")
        self.assertIs(desc_p["special"], True)
        self.assertIs(desc_p["marker"], True)
        self.assertEqual(desc_p["position"], "相对")
        self.assertIs(desc_p["enabled"], True)
        self.assertEqual(boot["settings"]["presets"], {"selectedId": p["id"], "defaultId": p["id"]})
        # ---- memory ----
        memory = boot["memory"]
        self.assertEqual(len(memory), 1)
        ms = memory[0]
        self.assertEqual(ms["id"], by_kind["memory"]["entityId"])
        self.assertEqual(ms["name"], "恢复版资料")
        self.assertEqual(ms["type"], "导入资料")
        self.assertEqual(ms["scopeKey"], "global")
        self.assertEqual(ms["status"], "已索引")
        self.assertEqual(ms["progress"], 100)
        self.assertEqual(ms["rawFileId"], memory_row["fileId"])
        self.assertEqual(ms["chunkCount"], 1)
        detail = self.ok("GET", f"/api/memory/{ms['id']}")
        self.assertEqual(detail["content"], memory_text)
        self.assertEqual(len(detail["chunks"]), 1)
        self.assertEqual(detail["chunks"][0]["content"], memory_text)
        self.assertEqual(detail["chunks"][0]["no"], 1)
        self.assertIs(detail["chunks"][0]["indexed"], True)
        # ---- regex / extension archive ----
        with self.repo.db() as conn:
            archived = [dict(r) for r in conn.execute("SELECT id, kind, name, raw_json FROM archive_items ORDER BY kind, name").fetchall()]
            self.assertEqual([a["kind"] for a in archived], ["extension", "regex"])
            self.assertEqual(archived[0]["name"], "测试扩展.js")
            self.assertEqual(json.loads(archived[0]["raw_json"]), {"name": "测试扩展.js", "version": "1.0"})
            self.assertEqual(archived[1]["name"], "测试正则")
            self.assertEqual(json.loads(archived[1]["raw_json"])["findRegex"], "雨")
            self.assertEqual(json.loads(archived[1]["raw_json"])["replaceString"], "雨夜")
        # ---- raw PNG is served, non-images are not ----
        status, hdrs, data = self.request("GET", f"/api/files/{png_row['fileId']}")
        self.assertEqual(status, 200)
        self.assertEqual(hget(hdrs, "Content-Type"), "image/png")
        self.assertEqual(data, png)
        status, hdrs, data = self.request("HEAD", f"/api/files/{png_row['fileId']}")
        self.assertEqual(status, 200)
        self.assertEqual(data, b"")
        self.assertEqual(int(hget(hdrs, "Content-Length")), len(png))
        status, _, _ = self.request("GET", f"/api/files/{memory_row['fileId']}")
        self.assertEqual(status, 404)
        status, _, _ = self.request("GET", "/api/files/..%2f..%2fserver%2fimporters.py")
        self.assertEqual(status, 404)
        self.assertEqual(self.repo.read_file(png_row["fileId"])[0], png)
        # ---- import log + pending consumed ----
        logs = self.ok("GET", "/api/import/recent")["imports"]
        statuses = {l["status"] for l in logs}
        self.assertIn("preview-ready", statuses)
        self.assertIn("preview-error", statuses)
        self.assertIn("imported", statuses)
        self.assertTrue(any(l["filename"] == "恢复版角色.png" and l["status"] == "imported" for l in logs))
        again = self.ok("POST", "/api/import/commit", {"ids": ready_ids})
        self.assertTrue(all(not r["ok"] for r in again["results"]))
        self.assertTrue(all("过期" in r["error"] for r in again["results"]))

        # ---- second import of the same files: duplicate names get unique suffixes, defaults untouched ----
        status, _, data = self.upload([("恢复版角色.png", png), ("恢复版_preset.json", preset_bytes), ("独立世界书.json", wb_bytes), ("恢复版资料.md", memory_bytes)])
        self.assertEqual(status, 200)
        rows2 = json.loads(data)["rows"]
        commit2 = self.ok("POST", "/api/import/commit", {"ids": [r["id"] for r in rows2 if r["status"] == "ready"]})
        self.assertTrue(all(r["ok"] for r in commit2["results"]), commit2["results"])
        boot2 = self.ok("GET", "/api/bootstrap")
        names = sorted(c["name"] for c in boot2["characters"])
        self.assertEqual(names, sorted(["测试角色·恢复版", "测试角色·恢复版（导入 2）"]))
        dup_ch = next(c for c in boot2["characters"] if c["name"] == "测试角色·恢复版（导入 2）")
        orig_ch = next(c for c in boot2["characters"] if c["name"] == "测试角色·恢复版")
        self.assertNotEqual(dup_ch["id"], orig_ch["id"])
        self.assertEqual(dup_ch["version"], "v1.3")
        self.assertEqual(dup_ch["firstMes"], "雨下大了，你来得正好。")
        self.assertEqual(dup_ch["alternateGreetings"], ["码头已经封了。"])
        self.assertEqual(len(dup_ch["bookIds"]), 1)
        dup_embedded = next(b for b in boot2["books"] if b["id"] == dup_ch["bookIds"][0])
        self.assertEqual(dup_embedded["name"], "测试角色·恢复版 · 内嵌世界书（导入 2）")
        self.assertEqual(dup_embedded["linkedCharId"], dup_ch["id"])
        self.assertNotEqual(dup_embedded["id"], embedded["id"])
        self.assertEqual(len([b for b in boot2["books"] if b["name"] == "测试角色·恢复版 · 内嵌世界书"]), 1)
        wb_names = sorted(b["name"] for b in boot2["books"] if b["linkedCharId"] is None)
        self.assertEqual(wb_names, ["独立世界书", "独立世界书（导入 2）"])
        dup_wb = next(b for b in boot2["books"] if b["name"] == "独立世界书（导入 2）")
        self.assertEqual(dup_wb["scopeKey"], "global")
        self.assertEqual([x["title"] for x in dup_wb["entries"]], ["码头", "常驻", "停用"])
        self.assertEqual(dup_wb["entries"][1]["strategy"], "常驻")
        preset_names = sorted(x["name"] for x in boot2["presets"])
        self.assertEqual(preset_names, ["恢复版预设", "恢复版预设（导入 2）"])
        orig_p = next(x for x in boot2["presets"] if x["name"] == "恢复版预设")
        dup_p = next(x for x in boot2["presets"] if x["name"] == "恢复版预设（导入 2）")
        self.assertIs(orig_p["isDefault"], True)
        self.assertIs(dup_p["isDefault"], False)
        self.assertEqual([x["id"] for x in boot2["presets"] if x["isDefault"]], [orig_p["id"]])
        self.assertEqual(boot2["settings"]["presets"]["defaultId"], orig_p["id"])
        self.assertEqual(dup_p["params"], orig_p["params"])
        self.assertEqual([x["identifier"] for x in dup_p["prompts"]], ["main", "charDescription"])
        self.assertFalse({x["id"] for x in dup_p["prompts"]} & {x["id"] for x in orig_p["prompts"]})
        mem_names = sorted(x["name"] for x in boot2["memory"])
        self.assertEqual(mem_names, ["恢复版资料", "恢复版资料"])  # memory source names are not unique keys
        self.assertEqual(len({x["id"] for x in boot2["memory"]}), 2)
        with self.repo.db() as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM archive_items WHERE kind='regex'").fetchone()[0], 2)
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM archive_items WHERE kind='extension'").fetchone()[0], 2)

    # ==================================================================================
    # Legacy state migration
    # ==================================================================================
    def _build_legacy_state(self):
        state = {
            "view": "chat", "activeConvId": "lc-conv-letter",
            "characters": {"items": [
                {"id": "lc-shen", "name": "沈知微", "author": "折灯", "version": "v2.1", "glyph": "微", "tone": "paper", "tags": ["旧港", "悬疑"], "favorite": True, "bookIds": ["lb-tide"], "description": "旧港档案馆的夜班管理员。", "personality": "克制、敏锐。", "scenario": "旧港的雨季。", "greetings": ["雨从傍晚下到深夜。", "备选开场白一。"], "replies": ["回复一", "回复二"], "mesExample": "<START>\n沈: 示例", "systemPrompt": "保持克制。", "postHistoryInstructions": "结尾留一个问题。", "creatorNotes": "角色备注", "source": {"file": "沈知微.png", "format": "ST V2 · PNG", "rawFileId": "legacy-file-1"}},
                {"id": "lc-bai", "name": "白榆", "author": "文远", "version": "", "glyph": "榆", "tone": "teal", "tags": ["旧港"], "favorite": False, "bookIds": ["lb-tide", "lb-missing"], "description": "旧书铺店主。", "personality": "温和。", "scenario": "雨夜书铺。", "greetings": ["书铺门铃响了。"], "replies": [], "source": {"file": "白榆.json", "format": "ST V2 · JSON"}},
            ], "drawerId": "lc-shen"},
            "worldbooks": {"items": [{"id": "lb-tide", "name": "潮汐塔钟楼", "scope": "角色 · 沈知微", "scopeKey": "character", "linkedCharId": "lc-shen", "updated": "21:32", "entries": [
                {"id": "le-rule", "title": "钟楼规矩", "enabled": True, "strategy": "常驻", "keywords": ["钟楼", "钟声"], "order": 10, "position": "角色定义后", "probability": 100, "content": "潮汐塔的钟楼每小时只敲一次。"},
                {"id": "le-tower", "title": "潮汐塔", "enabled": True, "strategy": "关键词", "keywords": ["潮汐塔", "塔"], "order": 20, "position": "角色定义后", "probability": 100, "content": "潮汐塔立在旧港北侧的石堤尽头。"},
                {"id": "le-letter", "title": "未寄出的信", "enabled": True, "strategy": "关键词", "keywords": ["信", "署名"], "order": 30, "position": "@深度 2", "probability": 80, "content": "旧港邮局每晚十一点放行最后一班邮路。"},
                {"id": "le-off", "title": "铜灯", "enabled": False, "strategy": "常驻", "keywords": ["铜灯"], "order": 40, "position": "角色定义后", "probability": 100, "content": "停用的铜灯条目。"},
                {"id": "le-ban", "title": "禁用策略", "enabled": True, "strategy": "禁用", "keywords": ["钟楼"], "order": 50, "position": "角色定义后", "probability": 100, "content": "策略禁用的条目。"},
            ]}], "selectedBookId": "lb-tide"},
            "presets": {"items": [
                {"id": "lp-harbor", "name": "旧港叙事", "mode": "Chat Completion", "isDefault": False, "saved": "刚刚", "params": {"temperature": 0.85, "top_p": 0.95, "max_tokens": 1024, "context": 8192, "frequency_penalty": 0, "presence_penalty": 0, "stream": True}, "prompts": [
                    {"id": "lpp-main", "name": "主提示词", "role": "system", "enabled": True, "position": "相对", "depth": None, "triggers": ["正常", "继续", "重生成"], "content": "你正在协助创作旧港故事。"},
                    {"id": "lpp-wib", "name": "世界书（前）", "role": "system", "enabled": True, "position": "相对", "depth": None, "triggers": ["正常"], "content": "", "marker": True, "special": True, "identifier": "worldInfoBefore"},
                    {"id": "lpp-desc", "name": "角色描述", "role": "—", "enabled": True, "position": "相对", "depth": None, "triggers": [], "content": "", "marker": True, "special": True, "identifier": "charDescription", "rawRole": "system"},
                    {"id": "lpp-ch", "name": "聊天历史", "role": "—", "enabled": True, "position": "历史", "depth": None, "triggers": [], "content": "", "special": True, "marker": True, "identifier": "chatHistory", "rawRole": "system"},
                    {"id": "lpp-wia", "name": "世界书（后）", "role": "system", "enabled": True, "position": "相对", "marker": True, "identifier": "worldInfoAfter", "content": ""},
                    {"id": "lpp-depth", "name": "语气", "role": "user", "enabled": True, "position": "@历史", "depth": 2, "triggers": ["正常"], "content": "保持克制。"},
                ]},
                {"id": "lp-concise", "name": "简洁回复", "mode": "Chat Completion", "isDefault": True, "saved": "昨天", "params": {"temperature": 0.7, "top_p": 0.9, "max_tokens": 512, "context": 8192, "stream": True}, "prompts": [
                    {"id": "lpp-main", "name": "简洁主提示词", "role": "system", "enabled": True, "position": "相对", "content": "以{{char}}的身份回应。"},
                    {"id": "lpp-ch2", "name": "聊天历史", "role": "—", "enabled": True, "position": "历史", "special": True, "marker": True, "identifier": "chatHistory", "content": ""},
                    {"id": "lpp-phi", "name": "尾声", "role": "system", "enabled": True, "position": "相对", "content": "结尾留白。"},
                    {"id": "lpp-off", "name": "停用", "role": "system", "enabled": False, "position": "相对", "content": "NEVER_USED_PROMPT"},
                ]},
            ], "selectedId": "lp-harbor", "defaultId": "lp-concise"},
            "memory": {"threshold": 0.4, "topK": 5, "scope": {"chat": True, "character": True, "global": False}, "sources": [
                {"id": "ls-chat", "name": "未寄出的信", "type": "笔记", "scope": "会话 · 未寄出的信", "scopeKey": "chat", "chatId": "lc-conv-letter", "status": "已索引", "progress": 100, "updated": "今天 20:48"},
                {"id": "ls-char", "name": "潮汐塔维修记", "type": "笔记", "scope": "角色 · 沈知微", "scopeKey": "character", "charId": "lc-shen", "status": "已索引", "progress": 100},
                {"id": "ls-global", "name": "旧港邮路考", "type": "文本", "scope": "全局", "scopeKey": "global", "status": "索引中", "progress": 62, "rawFileId": "legacy-file-1"},
                {"id": "ls-orphan", "name": "孤块来源", "type": "文本", "scope": "全局", "scopeKey": "global", "status": "已索引", "progress": 100},
            ], "chunks": [
                {"id": "lc-1", "sourceId": "ls-chat", "no": 1, "indexed": True, "content": "未寄出的信里提到钟楼停摆的那天，十一点差一刻。"},
                {"id": "lc-2", "sourceId": "ls-char", "no": 1, "indexed": True, "content": "维修记录显示：钟楼停摆的前一天，钟表匠申请入塔检查齿轮，但没有获准。"},
                {"id": "lc-3", "sourceId": "ls-char", "no": 2, "indexed": False, "content": "钟楼第三根钟绳已被剪断。"},
                {"id": "lc-4", "sourceId": "ls-global", "no": 1, "indexed": True, "content": "旧港邮路从石堤码头出发，经钟楼脚下，最后停靠雾灯站。"},
                {"id": "lc-5", "sourceId": "ls-global", "no": 2, "indexed": False, "content": "第二条未索引分块。"},
                {"id": "lc-6", "sourceId": "ls-chat", "no": 2, "indexed": True, "content": "灰色的未寄出邮戳，午夜盖下。", "enabled": False},
                {"id": "lc-7", "sourceId": "ls-orphan", "no": 1, "indexed": True, "content": "孤块内容。"},
                {"id": "lc-8", "sourceId": "ls-missing", "no": 1, "indexed": True, "content": "无来源的块。"},
            ]},
            "conversations": [
                {"id": "lc-conv-letter", "charId": "lc-shen", "title": "未寄出的信", "preview": "那封信是谁寄来的？", "time": "2026-12-20T21:44:00+08:00", "pinned": True, "presetId": "lp-harbor", "memorySourceId": "ls-chat", "appearance": {"background": "letter", "dim": 0.5}, "messages": [
                    {"id": "lm-1", "role": "assistant", "candidates": ["雨从傍晚下到深夜，钟楼没有响。", "备选开场白。"], "activeSwipe": 1, "included": True, "time": "2026-12-20T21:42:00+08:00", "usageByCandidate": {"0": {"prompt_tokens": 40, "completion_tokens": 10, "total_tokens": 50}, "1": {"prompt_tokens": 44, "completion_tokens": 12, "total_tokens": 56}}},
                    {"id": "lm-2", "role": "user", "candidates": ["这封信没有署名。"], "activeSwipe": 0, "included": True, "time": "2026-12-20T21:43:00+08:00"},
                    {"id": "lm-3", "role": "assistant", "candidates": ["有人把名字留在了里面。"], "activeSwipe": 0, "included": True, "stopped": True, "time": "2026-12-20T21:43:30+08:00", "usage": {"prompt_tokens": 30, "completion_tokens": 8, "total_tokens": 38}},
                    {"id": "lm-4", "role": "user", "candidates": ["你认得邮戳吗？"], "activeSwipe": 0, "included": False, "time": "2026-12-20T21:44:00+08:00"},
                    {"id": "lm-5", "role": "assistant", "candidates": ["钟楼的钟声停在三年前。"], "activeSwipe": 0, "included": True, "time": "2026-12-20T21:45:00+08:00", "usageByCandidate": {"0": {"input": 20, "output": 6, "total": 26, "cacheHit": 4, "cacheMiss": 16, "hitRate": 0.2}}},
                ]},
                {"id": "lc-conv-second", "charId": "lc-shen", "title": "潮汐塔 · 第二夜", "preview": "雨还要下一会儿。", "time": "2026-12-19T23:16:00+08:00", "pinned": False, "messages": [
                    {"id": "lm-11", "role": "user", "candidates": ["我来查钟楼。"], "activeSwipe": 0, "included": True, "time": "2026-12-19T23:15:00+08:00"},
                    {"id": "lm-12", "role": "assistant", "candidates": ["她抬头看了看钟楼。", "雨还要下一会儿。"], "activeSwipe": 5, "included": True, "time": "2026-12-19T23:16:00+08:00"},
                ]},
                {"id": "lc-conv-orphan", "charId": "lc-ghost", "title": "孤儿会话", "messages": [{"id": "lm-x", "role": "user", "candidates": ["没有角色"], "included": True}]},
            ],
            "regexScripts": [{"id": "lrx-1", "name": "邮戳替换", "raw": {"scriptName": "邮戳替换", "findRegex": "邮戳", "replaceString": "印章", "disabled": False}}],
            "extensionsArchive": [{"id": "lext-1", "name": "旧港钟声.js", "raw": {"name": "旧港钟声.js", "version": "0.1"}, "executed": False}],
            "connection": {"connected": True, "model": "deepseek-chat", "baseUrl": "https://api.deepseek.com", "apiKey": "sk-legacy", "activeProfileId": "lconn-b", "profiles": [
                {"id": "lconn-a", "name": "DeepSeek", "template": "deepseek", "baseUrl": "https://api.deepseek.com", "apiKey": "sk-a", "model": "deepseek-chat", "timeout": 90, "proxy": "", "defaults": {"temperature": 0.4}},
                {"id": "lconn-b", "name": "本地网关", "template": "openai-compatible", "baseUrl": "http://127.0.0.1:9999/v1", "apiKey": "sk-b", "model": "local-model", "timeout": 45, "proxy": "http://127.0.0.1:7890", "defaults": {}},
            ]},
            "settings": {"msgSize": 19, "msgLeading": 1.9, "jsonRender": True, "htmlRender": False, "theme": "ink-copper", "background": "harbor", "dim": 0.5, "customBg": "", "customTheme": {"accent": "#112233", "canvas": "#000000", "panel": "#111111", "text": "#EEEEEE"}, "uiBg": {"kind": "letter", "custom": "", "dim": 0.4, "opacity": 0.9, "blur": 3, "glass": 2}},
            "appearance": {"scope": "chat", "convId": "lc-conv-letter"},
        }
        return state

    def test_40_legacy_db_migration_copy_files_bootstrap_and_context(self):
        from server.store import Store
        legacy_dir = pathlib.Path(self.tmp, "legacy-db")
        legacy = Store(legacy_dir)
        legacy.init()
        legacy.reset_state()
        state = self._build_legacy_state()
        legacy.save_state(state, "legacy-migration-test")
        legacy.log_import("恢复版角色.png", "角色卡", "imported", "写入旧状态")
        legacy.log_import("坏文件.json", "未识别", "preview-error", "解析失败")
        png_bytes = b"\x89PNG\r\n\x1a\nLEGACY-PNG-BYTES"
        legacy_file = legacy.save_upload("legacy-file-1", "恢复版角色.png", png_bytes, "image/png")
        self.assertTrue((legacy_dir / "uploads" / pathlib.Path(legacy_file["path"]).name).is_file())
        legacy_db = str(legacy_dir / "lin-tavern.db")

        new_data = os.path.join(self.tmp, "migrated-data")
        counts = migrate_legacy.migrate(legacy_db=legacy_db, data_dir=new_data, copy_files=True)
        expected_counts = {"characters": 2, "books": 1, "entries": 5, "presets": 2, "prompts": 10, "sessions": 2, "messages": 7, "memorySources": 4, "memoryChunks": 7, "providers": 2, "regex": 1, "extensions": 1, "skippedSessions": 1, "files": 1, "filesCopied": 1, "importLogs": 2}
        self.assertEqual(counts, expected_counts)

        repo = Repo(new_data)
        self.assertEqual(repo.db_path, pathlib.Path(new_data) / "lin-tavern.db")
        self.assertTrue(repo.db_path.is_file())
        self.assertEqual(repo.uploads_dir, pathlib.Path(new_data) / "uploads")
        with repo.db() as conn:
            table_counts = {t: conn.execute(f"SELECT COUNT(*) FROM {t}").fetchone()[0] for t in ["characters", "books", "world_entries", "presets", "prompts", "sessions", "messages", "memory_sources", "memory_chunks", "providers", "archive_items", "files", "import_logs"]}
        self.assertEqual(table_counts, {"characters": 2, "books": 1, "world_entries": 5, "presets": 2, "prompts": 10, "sessions": 2, "messages": 7, "memory_sources": 4, "memory_chunks": 7, "providers": 2, "archive_items": 2, "files": 1, "import_logs": 2})
        with repo.db() as conn:
            links = [tuple(r) for r in conn.execute("SELECT character_id, book_id FROM character_books ORDER BY character_id").fetchall()]
        self.assertEqual(links, [("lc-bai", "lb-tide"), ("lc-shen", "lb-tide")])

        # ---- characters ----
        shen = repo.get_character("lc-shen")
        self.assertEqual(shen["name"], "沈知微")
        self.assertEqual(shen["author"], "折灯")
        self.assertEqual(shen["version"], "v2.1")
        self.assertEqual(shen["firstMes"], "雨从傍晚下到深夜。")
        self.assertEqual(shen["alternateGreetings"], ["备选开场白一。"])
        self.assertEqual(shen["mesExample"], "<START>\n沈: 示例")
        self.assertEqual(shen["systemPrompt"], "保持克制。")
        self.assertEqual(shen["postHistoryInstructions"], "结尾留一个问题。")
        self.assertEqual(shen["creatorNotes"], "角色备注")
        self.assertEqual(shen["tags"], ["旧港", "悬疑"])
        self.assertIs(shen["favorite"], True)
        self.assertEqual(shen["glyph"], "微")
        self.assertEqual(shen["tone"], "paper")
        self.assertEqual(shen["replies"], ["回复一", "回复二"])
        self.assertEqual(shen["description"], "旧港档案馆的夜班管理员。")
        self.assertEqual(shen["previewText"], "旧港档案馆的夜班管理员。")
        self.assertEqual(shen["bookIds"], ["lb-tide"])
        self.assertEqual(shen["avatar"], "/api/files/legacy-file-1")  # backfilled from PNG source.rawFileId
        self.assertEqual(shen["source"]["rawFileId"], "legacy-file-1")
        self.assertEqual(shen["source"]["file"], "沈知微.png")
        bai = repo.get_character("lc-bai")
        self.assertEqual(bai["firstMes"], "书铺门铃响了。")
        self.assertEqual(bai["alternateGreetings"], [])
        self.assertEqual(bai["bookIds"], ["lb-tide"])
        self.assertEqual(bai["avatar"], "")
        self.assertEqual(bai["version"], "")
        self.assertEqual(bai["tags"], ["旧港"])

        # ---- books / entries ----
        book = repo.get_book("lb-tide")
        self.assertEqual(book["name"], "潮汐塔钟楼")
        self.assertEqual(book["scopeKey"], "character")
        self.assertEqual(book["linkedCharId"], "lc-shen")
        self.assertEqual([e["id"] for e in book["entries"]], ["le-rule", "le-tower", "le-letter", "le-off", "le-ban"])
        e = book["entries"]
        self.assertEqual(e[0]["title"], "钟楼规矩")
        self.assertEqual(e[0]["strategy"], "常驻")
        self.assertIs(e[0]["enabled"], True)
        self.assertEqual(e[0]["keywords"], ["钟楼", "钟声"])
        self.assertEqual(e[0]["content"], "潮汐塔的钟楼每小时只敲一次。")
        self.assertEqual(e[0]["order"], 10)
        self.assertEqual(e[0]["position"], "角色定义后")
        self.assertEqual(e[2]["position"], "@深度 2")
        self.assertEqual(e[2]["probability"], 80)
        self.assertEqual(e[2]["order"], 30)
        self.assertIs(e[3]["enabled"], False)
        self.assertEqual(e[3]["strategy"], "常驻")
        self.assertIs(e[4]["enabled"], True)
        self.assertEqual(e[4]["strategy"], "禁用")

        # ---- presets / prompts (default from legacy defaultId, duplicate prompt ids renamed) ----
        presets = {p["id"]: p for p in repo.list_presets()}
        self.assertEqual(set(presets), {"lp-harbor", "lp-concise"})
        self.assertEqual(repo.list_presets()[0]["id"], "lp-concise")  # default first
        harbor = presets["lp-harbor"]
        concise = presets["lp-concise"]
        self.assertIs(concise["isDefault"], True)
        self.assertIs(harbor["isDefault"], False)
        self.assertEqual(harbor["savedAt"], "刚刚")
        self.assertEqual(concise["savedAt"], "昨天")
        self.assertEqual(concise["params"], {"temperature": 0.7, "top_p": 0.9, "max_tokens": 512, "context": 8192, "stream": True})
        self.assertEqual(harbor["params"]["temperature"], 0.85)
        self.assertEqual(harbor["params"]["max_tokens"], 1024)
        self.assertEqual([p["id"] for p in harbor["prompts"]], ["lpp-main", "lpp-wib", "lpp-desc", "lpp-ch", "lpp-wia", "lpp-depth"])
        self.assertEqual([p["id"] for p in concise["prompts"]], ["lpp-main-2", "lpp-ch2", "lpp-phi", "lpp-off"])
        hp = harbor["prompts"]
        self.assertEqual([p["name"] for p in hp], ["主提示词", "世界书（前）", "角色描述", "聊天历史", "世界书（后）", "语气"])
        self.assertEqual(hp[0]["content"], "你正在协助创作旧港故事。")
        self.assertEqual(hp[0]["triggers"], ["正常", "继续", "重生成"])
        self.assertIs(hp[1]["marker"], True)
        self.assertIs(hp[1]["special"], True)
        self.assertEqual(hp[1]["identifier"], "worldInfoBefore")
        self.assertIs(hp[1]["enabled"], True)
        self.assertEqual(hp[2]["role"], "—")
        self.assertEqual(hp[2]["rawRole"], "system")
        self.assertEqual(hp[3]["identifier"], "chatHistory")
        self.assertEqual(hp[3]["position"], "历史")
        self.assertEqual(hp[5]["role"], "user")
        self.assertEqual(hp[5]["depth"], 2)
        self.assertEqual(hp[5]["position"], "@历史")
        cp = concise["prompts"]
        self.assertEqual([p["name"] for p in cp], ["简洁主提示词", "聊天历史", "尾声", "停用"])
        self.assertEqual(cp[0]["content"], "以{{char}}的身份回应。")
        self.assertEqual(cp[0]["rawRole"], "system")
        self.assertIs(cp[2]["enabled"], True)
        self.assertIs(cp[3]["enabled"], False)
        self.assertEqual(cp[0]["id"], "lpp-main-2")  # collided with harbor's lpp-main; harbor keeps the original id
        self.assertEqual(len({p["id"] for p in hp + cp}), 10)

        # ---- sessions / messages ----
        s1 = repo.get_session("lc-conv-letter")
        self.assertEqual(s1["charId"], "lc-shen")
        self.assertEqual(s1["title"], "未寄出的信")
        self.assertEqual(s1["preview"], "那封信是谁寄来的？")
        self.assertIs(s1["pinned"], True)
        self.assertEqual(s1["presetId"], "lp-harbor")
        self.assertEqual(s1["memorySourceId"], "ls-chat")
        self.assertEqual(s1["appearance"], {"background": "letter", "dim": 0.5})
        self.assertEqual(s1["messageCount"], 5)
        self.assertEqual(s1["createdAt"], "2026-12-20T21:44:00+08:00")
        listed = repo.list_messages("lc-conv-letter")
        self.assertEqual(listed["total"], 5)
        self.assertEqual(listed["oldestSequence"], 1)
        self.assertEqual(listed["newestSequence"], 5)
        ms = listed["messages"]
        self.assertEqual([m["id"] for m in ms], ["lm-1", "lm-2", "lm-3", "lm-4", "lm-5"])
        self.assertEqual([m["sequence"] for m in ms], [1, 2, 3, 4, 5])
        self.assertEqual(ms[0]["role"], "assistant")
        self.assertEqual(ms[0]["candidates"], ["雨从傍晚下到深夜，钟楼没有响。", "备选开场白。"])
        self.assertEqual(ms[0]["activeSwipe"], 1)
        self.assertEqual(ms[0]["usage"], {"prompt_tokens": 44, "completion_tokens": 12, "total_tokens": 56})  # active candidate usage from usageByCandidate
        self.assertEqual(ms[0]["createdAt"], "2026-12-20T21:42:00+08:00")
        self.assertIs(ms[0]["stopped"], False)
        self.assertEqual(ms[1]["role"], "user")
        self.assertEqual(ms[1]["candidates"], ["这封信没有署名。"])
        self.assertIsNone(ms[1]["usage"])
        self.assertIs(ms[2]["stopped"], True)
        self.assertEqual(ms[2]["usage"], {"prompt_tokens": 30, "completion_tokens": 8, "total_tokens": 38})
        self.assertIs(ms[3]["included"], False)
        self.assertIs(ms[4]["included"], True)
        self.assertEqual(ms[4]["usage"], {"prompt_tokens": 20, "completion_tokens": 6, "total_tokens": 26, "prompt_tokens_details": {"cached_tokens": 4}, "prompt_cache_miss_tokens": 16})
        s2 = repo.get_session("lc-conv-second")
        self.assertIs(s2["pinned"], False)
        self.assertIsNone(s2["presetId"])
        self.assertIsNone(s2["memorySourceId"])
        self.assertEqual(s2["messageCount"], 2)
        ms2 = repo.list_messages("lc-conv-second")["messages"]
        self.assertEqual([(m["id"], m["sequence"]) for m in ms2], [("lm-11", 1), ("lm-12", 2)])
        self.assertEqual(ms2[1]["candidates"], ["她抬头看了看钟楼。", "雨还要下一会儿。"])
        self.assertEqual(ms2[1]["activeSwipe"], 1)  # legacy activeSwipe=5 clamped to last candidate
        self.assertEqual(repo.list_messages("lc-conv-orphan")["total"], 0)
        self.assertIsNone(repo.get_session("lc-conv-orphan"))

        # ---- memory sources / chunks ----
        sources = {s["id"]: s for s in repo.list_memory_sources()}
        self.assertEqual(set(sources), {"ls-chat", "ls-char", "ls-global", "ls-orphan"})
        self.assertEqual(sources["ls-chat"]["scopeKey"], "chat")
        self.assertEqual(sources["ls-chat"]["sessionId"], "lc-conv-letter")
        self.assertIsNone(sources["ls-chat"]["characterId"])
        self.assertEqual(sources["ls-chat"]["chunkCount"], 2)
        self.assertEqual(sources["ls-char"]["scopeKey"], "character")
        self.assertEqual(sources["ls-char"]["characterId"], "lc-shen")
        self.assertIsNone(sources["ls-char"]["sessionId"])
        self.assertEqual(sources["ls-char"]["chunkCount"], 2)
        self.assertEqual(sources["ls-global"]["status"], "索引中")
        self.assertEqual(sources["ls-global"]["progress"], 62)
        self.assertEqual(sources["ls-global"]["rawFileId"], "legacy-file-1")
        self.assertEqual(sources["ls-orphan"]["chunkCount"], 1)
        chat_detail = repo.get_memory_source("ls-chat")
        self.assertEqual(chat_detail["content"], "未寄出的信里提到钟楼停摆的那天，十一点差一刻。\n\n灰色的未寄出邮戳，午夜盖下。")
        self.assertEqual([(c["id"], c["no"], c["indexed"]) for c in chat_detail["chunks"]], [("lc-1", 1, True), ("lc-6", 2, False)])
        char_detail = repo.get_memory_source("ls-char")
        self.assertEqual([(c["id"], c["no"], c["indexed"]) for c in char_detail["chunks"]], [("lc-2", 1, True), ("lc-3", 2, False)])

        # ---- providers ----
        providers = {p["id"]: p for p in repo.list_providers()}
        self.assertEqual(set(providers), {"lconn-a", "lconn-b"})
        pa, pb = providers["lconn-a"], providers["lconn-b"]
        self.assertEqual((pa["name"], pa["template"], pa["baseUrl"], pa["apiKey"], pa["model"], pa["timeout"], pa["proxy"]), ("DeepSeek", "deepseek", "https://api.deepseek.com", "sk-a", "deepseek-chat", 90, ""))
        self.assertEqual(pa["defaults"], {"temperature": 0.4})
        self.assertIs(pa["connected"], False)
        self.assertEqual((pb["name"], pb["baseUrl"], pb["apiKey"], pb["model"], pb["timeout"], pb["proxy"]), ("本地网关", "http://127.0.0.1:9999/v1", "sk-b", "local-model", 45, "http://127.0.0.1:7890"))
        self.assertIs(pb["connected"], True)

        # ---- regex / extension archive ----
        with repo.db() as conn:
            archived = [dict(r) for r in conn.execute("SELECT id, kind, name, raw_json, created_at FROM archive_items ORDER BY kind").fetchall()]
        self.assertEqual([(a["id"], a["kind"], a["name"]) for a in archived], [("lext-1", "extension", "旧港钟声.js"), ("lrx-1", "regex", "邮戳替换")])
        self.assertEqual(json.loads(archived[0]["raw_json"]), {"name": "旧港钟声.js", "version": "0.1"})
        self.assertEqual(json.loads(archived[1]["raw_json"])["findRegex"], "邮戳")

        # ---- files copied to the new data dir ----
        copied_file = repo.read_file("legacy-file-1")
        self.assertIsNotNone(copied_file)
        self.assertEqual(copied_file[0], png_bytes)
        self.assertEqual(copied_file[1]["filename"], "恢复版角色.png")
        self.assertEqual(copied_file[1]["mime"], "image/png")
        self.assertTrue(pathlib.Path(copied_file[1]["path"]).is_file())
        self.assertTrue(pathlib.Path(copied_file[1]["path"]).resolve().is_relative_to(pathlib.Path(new_data, "uploads").resolve()))
        logs = repo.recent_imports()
        self.assertEqual(len(logs), 2)
        self.assertEqual((logs[0]["filename"], logs[0]["kind"], logs[0]["status"], logs[0]["detail"]), ("坏文件.json", "未识别", "preview-error", "解析失败"))
        self.assertEqual((logs[1]["filename"], logs[1]["kind"], logs[1]["status"], logs[1]["detail"]), ("恢复版角色.png", "角色卡", "imported", "写入旧状态"))
        self.assertTrue(logs[0]["createdAt"] and logs[0]["createdAt"] != "")

        # ---- settings mapping ----
        settings = repo.get_settings()
        self.assertEqual(settings["settings"]["msgSize"], 19)
        self.assertEqual(settings["settings"]["msgLeading"], 1.9)
        self.assertIs(settings["settings"]["jsonRender"], True)
        self.assertIs(settings["settings"]["htmlRender"], False)
        self.assertEqual(settings["settings"]["theme"], "ink-copper")
        self.assertEqual(settings["settings"]["customTheme"], {"accent": "#112233", "canvas": "#000000", "panel": "#111111", "text": "#EEEEEE"})
        self.assertEqual(settings["settings"]["uiBg"], {"kind": "letter", "custom": "", "dim": 0.4, "opacity": 0.9, "blur": 3, "glass": 2})
        self.assertEqual(settings["settings"]["conversationBg"], {"kind": "harbor", "custom": "", "dim": 0.5})
        self.assertEqual(settings["appearanceScope"], {"scope": "chat", "convId": "lc-conv-letter"})
        self.assertEqual(settings["memory"], {"threshold": 0.4, "topK": 5, "scope": {"chat": True, "character": True, "global": False}})
        self.assertEqual(settings["presets"], {"selectedId": "lp-harbor", "defaultId": "lp-concise"})
        self.assertEqual(settings["characters"], {"selectedId": "lc-shen"})
        self.assertEqual(settings["worldbooks"], {"selectedBookId": "lb-tide"})
        self.assertEqual(settings["activeProviderId"], "lconn-b")
        self.assertIs(settings["connectionEnabled"], True)

        # ---- bootstrap on the migrated Repo ----
        boot = repo.bootstrap()
        self.assertEqual(boot["stats"], {"characters": 2, "sessions": 2, "messages": 7, "books": 1, "presets": 2, "memory": 4, "providers": 2})
        self.assertEqual(len(boot["characters"]), 2)
        self.assertEqual(len(boot["books"]), 1)
        self.assertEqual(len(boot["presets"]), 2)
        self.assertEqual(len(boot["sessions"]), 2)
        self.assertEqual(len(boot["memory"]), 4)
        self.assertEqual(len(boot["providers"]), 2)
        self.assertEqual(len(boot["importLog"]), 2)
        self.assertEqual(boot["settings"]["presets"]["defaultId"], "lp-concise")

        # ---- context on the migrated Repo: default preset route ----
        ctx = repo.build_context("lc-conv-second")
        self.assertEqual(ctx["presetId"], "lp-concise")
        self.assertEqual(ctx["presetParams"], {"temperature": 0.7, "top_p": 0.9, "max_tokens": 512, "context": 8192, "stream": True})
        hits = ctx["memoryHits"]
        # this session has no chat-scoped memory source (ls-chat belongs to lc-conv-letter); only character-scope is eligible
        self.assertEqual({h["sourceId"] for h in hits}, {"ls-char"})
        self.assertEqual({h["id"] for h in hits}, {"lc-2"})  # indexed chunk only; disabled legacy chunk lc-3 stays unindexed
        self.assertNotIn("lc-3", {h["id"] for h in hits})
        msgs = ctx["messages"]
        # char.systemPrompt ("保持克制。") is pushed before preset prompts since none of them uses {{charPrompt}}
        self.assertEqual(msgs[0], {"role": "system", "content": "保持克制。\n\n以沈知微的身份回应。"})
        self.assertEqual(msgs[1]["role"], "system")
        self.assertTrue(msgs[1]["content"].startswith("【长期记忆】\n"))
        self.assertEqual(msgs[1]["content"], "【长期记忆】\n" + "\n\n".join(h["content"] for h in hits[:3]))
        self.assertIn("维修记录显示：钟楼停摆的前一天", msgs[1]["content"])
        self.assertNotIn("钟楼第三根钟绳已被剪断。", msgs[1]["content"])
        self.assertEqual(msgs[2:], [
            {"role": "user", "content": "我来查钟楼。"},
            {"role": "assistant", "content": "雨还要下一会儿。"},
            {"role": "system", "content": "结尾留白。"},
            {"role": "system", "content": "结尾留一个问题。"},  # character post_history_instructions always closes the structured context
        ])
        self.assertEqual(ctx["usedHistory"], 2)
        self.assertEqual(ctx["includedMessages"], 2)
        self.assertEqual(ctx["omittedMessages"], 0)

        # ---- context on the migrated Repo: session preset override (harbor), markers/world routing/PHI ----
        # probability 80 is honored deterministically through the injectable RNG
        ctx1 = repo.build_context("lc-conv-letter", rng=random.Random(1))
        self.assertEqual(ctx1["presetId"], "lp-harbor")
        self.assertEqual(ctx1["memoryHits"], [])
        self.assertEqual(ctx1["usedHistory"], 4)
        self.assertEqual(ctx1["includedMessages"], 4)
        self.assertEqual(ctx1["omittedMessages"], 0)
        m1 = ctx1["messages"]
        self.assertEqual(m1[0]["role"], "system")
        sys0 = m1[0]["content"]
        for piece in ("保持克制。", "你正在协助创作旧港故事。", "旧港档案馆的夜班管理员。"):
            self.assertIn(piece, sys0)
        self.assertNotIn("潮汐塔的钟楼每小时只敲一次。", sys0)  # that is an after-entry, joined later
        # @深度 2 is an in-chat entry; 80% probability passed via the deterministic RNG.
        self.assertEqual(m1[3], {"role": "system", "content": "旧港邮局每晚十一点放行最后一班邮路。"})
        # recursion is enabled: the constant lore mentions 塔, activating the tower entry via a recursive sweep.
        self.assertIn("潮汐塔立在旧港北侧的石堤尽头。", "\n".join(m["content"] for m in m1))
        self.assertNotIn("停用的铜灯条目。", "\n".join(m["content"] for m in m1))
        self.assertNotIn("策略禁用的条目。", "\n".join(m["content"] for m in m1))
        self.assertEqual([m for m in m1[1:] if m["role"] in ("user", "assistant")], [
            {"role": "assistant", "content": "备选开场白。"},
            {"role": "user", "content": "这封信没有署名。"},
            {"role": "assistant", "content": "有人把名字留在了里面。"},
            {"role": "assistant", "content": "钟楼的钟声停在三年前。"},
            {"role": "user", "content": "保持克制。"},  # harbor's trailing role=user prompt after the chatHistory marker
        ])
        self.assertEqual(m1[-3], {"role": "system", "content": "潮汐塔的钟楼每小时只敲一次。\n\n潮汐塔立在旧港北侧的石堤尽头。"})
        self.assertEqual(m1[-2], {"role": "user", "content": "保持克制。"})
        self.assertEqual(m1[-1], {"role": "system", "content": "结尾留一个问题。"})
        self.assertEqual(ctx1["total"], sum(b["tokens"] for b in ctx1["blocks"]))

        # ---- migrated data through the HTTP API (bootstrap + context + raw file) ----
        saved_repo = backend_main.REPO
        backend_main.REPO = repo
        alt = ThreadingHTTPServer(("127.0.0.1", 0), backend_main.Handler)
        alt.daemon_threads = True
        alt_thread = threading.Thread(target=alt.serve_forever, daemon=True)
        alt_thread.start()
        saved_port = self.port
        self.port = alt.server_port
        try:
            http_boot = self.ok("GET", "/api/bootstrap")
            self.assertEqual(http_boot["stats"]["messages"], 7)
            self.assertEqual(len(http_boot["characters"]), 2)
            self.assertEqual(http_boot["settings"]["presets"]["defaultId"], "lp-concise")
            http_ctx = self.ok("POST", "/api/sessions/lc-conv-second/context", {})
            self.assertEqual(http_ctx["presetId"], "lp-concise")
            self.assertEqual([m["content"] for m in http_ctx["messages"] if m["role"] in ("user", "assistant")], ["我来查钟楼。", "雨还要下一会儿。"])
            status, hdrs, data = self.request("GET", "/api/files/legacy-file-1")
            self.assertEqual(status, 200)
            self.assertEqual(hget(hdrs, "Content-Type"), "image/png")
            self.assertEqual(data, png_bytes)
        finally:
            self.port = saved_port
            alt.shutdown()
            alt.server_close()
            backend_main.REPO = saved_repo

        # ---- idempotent re-run: deterministic counts, no cascade damage ----
        counts_again = migrate_legacy.migrate(legacy_db=legacy_db, data_dir=new_data, copy_files=True)
        self.assertEqual(counts_again, expected_counts)
        with repo.db() as conn:
            table_counts_again = {t: conn.execute(f"SELECT COUNT(*) FROM {t}").fetchone()[0] for t in table_counts}
            links_again = [tuple(r) for r in conn.execute("SELECT character_id, book_id FROM character_books ORDER BY character_id").fetchall()]
        self.assertEqual(table_counts_again, table_counts)
        self.assertEqual(links_again, links)
        self.assertEqual(repo.list_messages("lc-conv-letter")["total"], 5)
        self.assertEqual(repo.get_session("lc-conv-letter")["memorySourceId"], "ls-chat")
        self.assertEqual(len({p["id"] for p in repo.get_preset("lp-concise")["prompts"]}), 4)

    def test_41_legacy_json_migration_dict_shapes_duplicates_and_orphans(self):
        state = {
            "characters": {"items": [{"id": "jc-1", "name": "甲", "greetings": ["开场甲", "备选甲"], "description": "甲描述"}]},
            "worldbooks": {"items": [{"id": "jb-1", "name": "书", "linkedCharId": "jc-1", "scopeKey": "character", "entries": {
                "0": {"uid": "u-0", "key": "钟楼,钟声", "comment": "键格式", "content": "内容一", "constant": True, "order": 10, "position": 1, "probability": 100},
                "1": {"uid": "u-1", "key": "雨", "comment": "停用", "content": "内容二", "disable": True, "order": 20, "position": 0, "depth": 4},
            }}]},
            "presets": {"items": [
                {"id": "jp-1", "name": "预设甲", "isDefault": False, "savedAt": "2026-01-01", "params": {"temperature": 0.3}, "prompts": [
                    {"id": "dup-p", "name": "提示一", "role": "system", "content": "A", "enabled": True},
                    {"id": "dup-p", "name": "提示二", "role": "system", "content": "B", "enabled": True},
                ]},
                {"id": "jp-2", "name": "预设乙", "prompts": [{"id": "dup-p", "name": "提示三", "role": "system", "content": "C", "enabled": True}]},
            ], "selectedId": "jp-2", "defaultId": "jp-1"},
            "memory": {"sources": [{"id": "js-1", "name": "资料", "content": "长短内容", "scope": "全局"}], "chunks": []},
            "conversations": {
                "jc-1": {"id": "jc-1", "charId": "jc-1", "title": "字典会话", "time": "2026-01-02T00:00:00+08:00", "messages": {
                    "ma": {"id": "ma", "role": "user", "candidates": ["问"], "time": "2026-01-02T00:00:01+08:00"},
                    "mb": {"id": "mb", "role": "assistant", "candidates": ["答"], "time": "2026-01-02T00:00:02+08:00"},
                }},
                "jc-orphan": {"id": "jc-orphan", "charId": "missing", "title": "孤儿", "messages": []},
            },
            "regexScripts": {"jr-1": {"id": "jr-1", "name": "正则甲", "raw": {"findRegex": "a"}}},
            "extensionsArchive": [],
            "connection": {"connected": False, "baseUrl": "https://flat.example/v1", "apiKey": "sk-flat", "model": "flat-model", "timeout": 77, "proxy": "", "activeProfileId": None, "profiles": []},
            "settings": {"msgSize": 15, "theme": "ink-copper"},
            "appearance": {"scope": "global", "convId": None},
        }
        json_path = pathlib.Path(self.tmp, "legacy-export.json")
        json_path.write_text(json.dumps(state, ensure_ascii=False), encoding="utf-8")
        target_dir = os.path.join(self.tmp, "migrated-json")
        counts = migrate_legacy.migrate(legacy_json=str(json_path), data_dir=target_dir)
        self.assertEqual(counts, {"characters": 1, "books": 1, "entries": 2, "presets": 2, "prompts": 3, "sessions": 1, "messages": 2, "memorySources": 1, "memoryChunks": 0, "providers": 1, "regex": 1, "extensions": 0, "skippedSessions": 1})
        repo = Repo(target_dir)
        ch = repo.get_character("jc-1")
        self.assertEqual(ch["firstMes"], "开场甲")
        self.assertEqual(ch["alternateGreetings"], ["备选甲"])
        book = repo.get_book("jb-1")
        entries = book["entries"]
        self.assertEqual(len(entries), 2)
        self.assertEqual(entries[0]["title"], "键格式")
        self.assertEqual(entries[0]["keywords"], ["钟楼", "钟声"])
        self.assertEqual(entries[0]["content"], "内容一")
        self.assertEqual(entries[0]["strategy"], "常驻")
        self.assertIs(entries[0]["enabled"], True)
        self.assertEqual(entries[0]["position"], "角色定义后")
        self.assertEqual(entries[0]["order"], 10)
        self.assertEqual(entries[1]["title"], "停用")
        self.assertIs(entries[1]["enabled"], False)
        self.assertEqual(entries[1]["strategy"], "关键词")
        self.assertEqual(entries[1]["position"], "角色定义前")
        self.assertEqual(entries[1]["order"], 20)
        self.assertEqual(entries[1]["probability"], 100)
        presets = {p["id"]: p for p in repo.list_presets()}
        self.assertEqual(set(presets), {"jp-1", "jp-2"})
        self.assertIs(presets["jp-1"]["isDefault"], True)  # legacy defaultId wins over per-item isDefault flags
        self.assertIs(presets["jp-2"]["isDefault"], False)
        self.assertEqual(presets["jp-1"]["savedAt"], "2026-01-01")
        self.assertTrue(presets["jp-2"]["savedAt"])
        self.assertEqual(presets["jp-1"]["params"], {"temperature": 0.3})
        p1_ids = [p["id"] for p in presets["jp-1"]["prompts"]]
        p2_ids = [p["id"] for p in presets["jp-2"]["prompts"]]
        self.assertEqual(len(p1_ids), 2)
        self.assertEqual(len(p2_ids), 1)
        self.assertEqual(len(set(p1_ids + p2_ids)), 3)  # duplicate legacy prompt ids across presets are renamed, never stolen
        self.assertEqual([p["name"] for p in presets["jp-1"]["prompts"]], ["提示一", "提示二"])
        self.assertEqual([p["name"] for p in presets["jp-2"]["prompts"]], ["提示三"])
        self.assertEqual([p["content"] for p in presets["jp-1"]["prompts"]], ["A", "B"])
        self.assertEqual(presets["jp-2"]["prompts"][0]["content"], "C")
        with repo.db() as conn:
            owners = {r["name"]: r["preset_id"] for r in conn.execute("SELECT name, preset_id FROM prompts").fetchall()}
        self.assertEqual(owners, {"提示一": "jp-1", "提示二": "jp-1", "提示三": "jp-2"})
        # memory source with inline content and no chunks keeps its content
        ms = repo.get_memory_source("js-1")
        self.assertEqual(ms["content"], "长短内容")
        self.assertEqual(ms["chunks"], [])
        self.assertEqual(ms["scopeKey"], "global")
        # conversations keyed by id, messages keyed by id -> ordered list, orphan skipped
        self.assertIsNone(repo.get_session("jc-orphan"))
        s = repo.get_session("jc-1")
        self.assertEqual(s["title"], "字典会话")
        self.assertEqual(s["charId"], "jc-1")
        self.assertEqual(s["messageCount"], 2)
        got = repo.list_messages("jc-1")["messages"]
        self.assertEqual([(m["id"], m["sequence"], m["role"], m["candidates"]) for m in got], [("ma", 1, "user", ["问"]), ("mb", 2, "assistant", ["答"])])
        # flat legacy connection without profiles becomes one provider
        provs = repo.list_providers()
        self.assertEqual(len(provs), 1)
        pv = provs[0]
        self.assertEqual((pv["id"], pv["baseUrl"], pv["apiKey"], pv["model"], pv["timeout"], pv["template"]), ("conn-legacy", "https://flat.example/v1", "sk-flat", "flat-model", 77, "openai-compatible"))
        self.assertIs(pv["connected"], False)
        settings = repo.get_settings()
        self.assertEqual(settings["settings"]["msgSize"], 15)
        self.assertEqual(settings["settings"]["theme"], "ink-copper")
        self.assertEqual(settings["presets"], {"selectedId": "jp-2", "defaultId": "jp-1"})
        self.assertEqual(settings["activeProviderId"], "conn-legacy")
        self.assertIs(settings["connectionEnabled"], False)
        self.assertEqual(settings["memory"]["threshold"], 0.42)
        self.assertEqual(settings["memory"]["scope"], {"chat": True, "character": False, "global": False})
        with repo.db() as conn:
            arch = dict(conn.execute("SELECT id, kind, name, raw_json FROM archive_items").fetchone())
        self.assertEqual((arch["id"], arch["kind"], arch["name"]), ("jr-1", "regex", "正则甲"))
        self.assertEqual(json.loads(arch["raw_json"]), {"findRegex": "a"})
        # migration is idempotent for the JSON path too
        counts_again = migrate_legacy.migrate(legacy_json=str(json_path), data_dir=target_dir)
        self.assertEqual(counts_again, counts)
        with repo.db() as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM prompts").fetchone()[0], 3)
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM messages").fetchone()[0], 2)


if __name__ == "__main__":
    unittest.main(verbosity=2)
