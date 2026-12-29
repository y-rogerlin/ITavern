"""Audit tests for progressive lite bootstrap and its NDJSON stage stream.

Run: python -m unittest backend.test_audit_bootstrap_lite -v

Uses a real ThreadingHTTPServer with an isolated temp data directory; never touches production data.
"""
from __future__ import annotations

import http.client
import json
import os
import pathlib
import shutil
import socket
import struct
import tempfile
import threading
import time
import unittest
from contextlib import ExitStack
from unittest import mock

from backend import main as backend_main

HUGE = 2 * 1024 * 1024
LITE_KEYS = {"lite", "version", "authRequired", "deferred", "settings", "providers", "configs", "characters", "presets", "sessions", "stats"}
FULL_KEYS = {"settings", "characters", "books", "presets", "configs", "memory", "sessions", "providers", "importLog", "stats", "version", "authRequired"}
CHARACTER_LITE_KEYS = {"id", "name", "avatar", "glyph", "tone", "source", "version", "author", "description"}
PRESET_LITE_KEYS = {"id", "name", "mode", "kind", "isDefault", "params", "extraParams", "extraHeaders", "savedAt", "dirty", "createdAt", "updatedAt", "promptCount"}
SESSION_LITE_KEYS = {"id", "charId", "title", "preview", "pinned", "presetId", "configId", "directProviderId", "memorySourceId", "messageCount", "createdAt", "updatedAt"}
STAGES = ["auth", "settings", "providers_configs", "characters_lite", "presets", "sessions", "done"]


def hget(headers: dict, name: str) -> str:
    for k, v in headers.items():
        if k.lower() == name.lower():
            return v
    return ""


class BootstrapLiteTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix="itavern-bootstrap-lite-test-")
        cls.data_dir = os.path.join(cls.tmp, "data")
        cls.site_dir = os.path.join(cls.tmp, "site")
        os.makedirs(cls.site_dir)
        pathlib.Path(cls.site_dir, "index.html").write_text("<!doctype html><title>lite audit</title>", encoding="utf-8")
        cls.server = backend_main.create_server("127.0.0.1", 0, site_dir=cls.site_dir, data_dir=cls.data_dir, auth_enabled=False)
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        cls.port = cls.server.server_port

    @classmethod
    def tearDownClass(cls):
        backend_main.AUTH.enabled = False
        cls.server.shutdown()
        cls.server.server_close()
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def setUp(self):
        self.repo = backend_main.REPO
        self.repo.reset_all()
        backend_main.AUTH.enabled = False

    # ---------------- helpers ----------------
    def request(self, method: str, path: str, headers: dict | None = None, timeout: float = 30):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=timeout)
        try:
            conn.request(method, path, headers=dict(headers or {}))
            resp = conn.getresponse()
            data = resp.read()
            return resp.status, dict(resp.getheaders()), data
        finally:
            conn.close()

    def json_get(self, path: str):
        status, headers, data = self.request("GET", path)
        self.assertEqual(status, 200, f"GET {path} -> {status} {data[:300]!r}")
        return json.loads(data.decode("utf-8"))

    def seed_huge_character(self):
        big = "B" * 300_000
        huge_ext = {"huge_blob": "E" * HUGE, "regex_scripts": [{"script": "x" * 10_000}]}
        raw_card = {"spec": "chara_card_v2", "data": {"name": "巨型卡", "extensions": {"huge_blob": "R" * HUGE}}}
        self.repo.create_character({
            "id": "char-huge", "name": "巨型卡", "avatar": "/api/files/avatar-huge.png", "glyph": "巨", "tone": "ink",
            "version": "v9", "author": "作者甲", "description": "描" * 800,
            "personality": big, "scenario": big, "firstMes": big, "alternateGreetings": [big], "mesExample": big,
            "systemPrompt": big, "postHistoryInstructions": big, "creatorNotes": big, "replies": [big],
            "tags": ["标签甲", "标签乙"], "favorite": True,
            "source": {"file": "huge.png", "format": "chara_card_v2", "size": "2MB", "rawFileId": "raw-huge", "ignored": "Z" * 20_000},
            "extensions": huge_ext,
        })
        with self.repo.db() as conn:
            conn.execute("UPDATE characters SET raw_json=?, extensions_json=? WHERE id=?", (json.dumps(raw_card, ensure_ascii=False), json.dumps(huge_ext, ensure_ascii=False), "char-huge"))

    def seed_full_scenario(self):
        self.seed_huge_character()
        self.repo.create_preset({
            "id": "preset-big", "name": "超大提示词预设", "kind": "chat", "isDefault": True,
            "params": {"temperature": 0.5, "top_p": 0.9, "max_tokens": 256, "context": 8192, "stream": True},
            "prompts": [
                {"id": "prompt-big", "name": "巨型系统提示", "role": "system", "content": "PROMPT" * 60_000},
                {"id": "prompt-small", "name": "小提示", "role": "user", "content": "短提示"},
            ],
        })
        self.repo.create_provider({"id": "prov-1", "name": "测试模型", "kind": "chat", "baseUrl": "http://127.0.0.1:9/v1", "apiKey": "sk-test", "model": "mock-model", "template": "openai-compatible"})
        self.repo.create_config({"id": "cfg-1", "name": "测试配置", "modelId": "prov-1", "presetId": "preset-big"})
        self.repo.create_session({
            "id": "conv-big", "charId": "char-huge", "configId": "cfg-1",
            "appearance": {"kind": "custom", "customBg": "data:image/jpeg;base64," + "A" * 300_000, "palette": {"accent": "#fff", "canvas": "#000", "panel": "#111", "text": "#eee"}},
        })
        self.repo.create_message("conv-big", {"role": "user", "content": "你好"})
        self.repo.create_message("conv-big", {"role": "assistant", "content": "你好，旅人。"})
        self.repo.create_book({"id": "book-1", "name": "测试世界书", "entries": [{"title": "条目", "content": "ENTRY" * 1000, "keywords": ["雨夜"]}]})
        self.repo.create_memory_source({"id": "mem-1", "name": "测试资料", "content": "MEMORY " * 1000})
        self.repo.log_import("huge.png", "character", "ok", "巨型卡")

    # ---------------- lite payload ----------------
    def test_lite_bootstrap_is_small_and_keeps_basic_character_fields(self):
        self.seed_huge_character()
        with self.repo.db() as conn:
            stored = conn.execute("SELECT LENGTH(CAST(raw_json AS BLOB)) AS raw_len, LENGTH(CAST(extensions_json AS BLOB)) AS ext_len FROM characters WHERE id='char-huge'").fetchone()
        self.assertGreaterEqual(stored["raw_len"], HUGE)
        self.assertGreaterEqual(stored["ext_len"], HUGE)
        status, headers, lite_raw = self.request("GET", "/api/bootstrap/lite")
        self.assertEqual(status, 200)
        self.assertIn("application/json", hget(headers, "Content-Type").lower())
        self.assertIn("no-store", hget(headers, "Cache-Control"))
        self.assertEqual(hget(headers, "X-Content-Type-Options"), "nosniff")
        lite = json.loads(lite_raw.decode("utf-8"))
        self.assertEqual(set(lite), LITE_KEYS)
        self.assertIs(lite["lite"], True)
        self.assertEqual(lite["version"], "1.15.0")
        self.assertIs(lite["authRequired"], False)
        self.assertEqual(lite["deferred"], ["characterDetails", "books", "memory", "importLog"])
        for omitted in ("books", "memory", "importLog"):
            self.assertNotIn(omitted, lite)
        self.assertLess(len(lite_raw), 200 * 1024, "lite bootstrap must stay below 200KB with a huge card")
        self.assertEqual(len(lite["characters"]), 1)
        char = lite["characters"][0]
        self.assertEqual(set(char), CHARACTER_LITE_KEYS)
        self.assertEqual(char["id"], "char-huge")
        self.assertEqual(char["name"], "巨型卡")
        self.assertEqual(char["avatar"], "/api/files/avatar-huge.png")
        self.assertEqual(char["glyph"], "巨")
        self.assertEqual(char["tone"], "ink")
        self.assertEqual(char["version"], "v9")
        self.assertEqual(char["author"], "作者甲")
        self.assertEqual(char["source"], {"file": "huge.png", "format": "chara_card_v2", "size": "2MB", "rawFileId": "raw-huge"})
        self.assertEqual(len(char["description"]), 241)
        self.assertTrue(char["description"].endswith("…"))
        for forbidden in ("extensions", "raw", "raw_json", "firstMes", "alternateGreetings", "replies", "personality", "scenario", "mesExample", "systemPrompt", "creatorNotes", "tags", "bookIds"):
            self.assertNotIn(forbidden, char)
        self.assertNotIn(b"E" * 1000, lite_raw)
        self.assertNotIn(("描" * 300).encode("utf-8"), lite_raw)

        # Query alias and full old client contract.
        self.assertEqual(self.json_get("/api/bootstrap?lite=1"), lite)
        full = self.json_get("/api/bootstrap")
        self.assertEqual(set(full), FULL_KEYS)
        self.assertEqual(full["version"], "1.15.0")
        self.assertIs(full["authRequired"], False)
        self.assertEqual(len(full["characters"]), 1)
        full_char = full["characters"][0]
        self.assertEqual(len(full_char["extensions"]["huge_blob"]), HUGE)
        self.assertEqual(len(full_char["firstMes"]), 300_000)
        self.assertEqual(len(full_char["alternateGreetings"][0]), 300_000)
        self.assertEqual(len(full_char["replies"][0]), 300_000)
        self.assertEqual(full["characters"][0]["tags"], ["标签甲", "标签乙"])
        self.assertEqual(len(full["books"]), 0)
        self.assertEqual(len(full["memory"]), 0)
        self.assertEqual(full["importLog"], [])
        self.assertGreater(len(json.dumps(full, ensure_ascii=False).encode("utf-8")), 2 * 1024 * 1024)
        direct = self.repo.bootstrap()
        direct["authRequired"] = False
        direct["version"] = "1.15.0"
        self.assertEqual(full, direct, "full /api/bootstrap must stay byte-for-byte equivalent to Repo.bootstrap() + flags")
        self.assertEqual(self.json_get("/api/bootstrap?lite=0"), full)
        self.assertEqual(self.json_get("/api/bootstrap?lite=false"), full)

    def test_lite_omits_presets_prompts_session_appearance_and_still_serves_lazy_resources(self):
        self.seed_full_scenario()
        status, _, lite_raw = self.request("GET", "/api/bootstrap/lite")
        self.assertEqual(status, 200)
        self.assertLess(len(lite_raw), 200 * 1024)
        lite = json.loads(lite_raw.decode("utf-8"))
        self.assertEqual(set(lite), LITE_KEYS)

        self.assertEqual(len(lite["providers"]), 1)
        self.assertEqual(len(lite["configs"]), 1)
        config = lite["configs"][0]
        self.assertEqual(config["id"], "cfg-1")
        self.assertTrue(config["valid"])
        self.assertEqual(config["presetName"], "超大提示词预设")
        self.assertEqual(config["resolved"]["params"]["temperature"], 0.5)
        self.assertNotIn("apiKey", config["resolved"])

        self.assertEqual(len(lite["presets"]), 1)
        preset = lite["presets"][0]
        self.assertEqual(set(preset), PRESET_LITE_KEYS)
        self.assertEqual(preset["id"], "preset-big")
        self.assertEqual(preset["promptCount"], 2)
        self.assertEqual(preset["params"]["temperature"], 0.5)
        self.assertNotIn("prompts", preset)

        self.assertEqual(len(lite["sessions"]), 1)
        session = lite["sessions"][0]
        self.assertEqual(set(session), SESSION_LITE_KEYS)
        self.assertEqual(session["id"], "conv-big")
        self.assertEqual(session["charId"], "char-huge")
        self.assertEqual(session["configId"], "cfg-1")
        self.assertEqual(session["messageCount"], 2)
        self.assertNotIn("appearance", session)

        text = lite_raw.decode("utf-8")
        self.assertNotIn("PROMPT" * 100, text)
        self.assertNotIn("A" * 1000, text)
        self.assertNotIn("E" * 1000, text)
        self.assertEqual(lite["stats"], {"characters": 1, "sessions": 1, "messages": 2, "books": 1, "presets": 1, "memory": 1, "providers": 1})

        # Existing endpoints remain the lazy sources for everything the lite snapshot leaves out.
        characters = self.json_get("/api/characters")["items"]
        self.assertEqual(len(characters), 1)
        self.assertEqual(len(characters[0]["extensions"]["huge_blob"]), HUGE)
        self.assertEqual(len(characters[0]["firstMes"]), 300_000)
        full_char = self.json_get("/api/characters/char-huge")
        self.assertEqual(full_char["id"], "char-huge")
        self.assertEqual(full_char["replies"], ["B" * 300_000])

        presets = self.json_get("/api/presets")["items"]
        self.assertEqual(len(presets[0]["prompts"]), 2)
        self.assertEqual(len(presets[0]["prompts"][0]["content"]), 360_000)
        full_preset = self.json_get("/api/presets/preset-big")
        self.assertEqual(full_preset["prompts"][0]["id"], "prompt-big")

        sessions = self.json_get("/api/sessions")["items"]
        self.assertTrue(sessions[0]["appearance"]["customBg"].startswith("data:image/jpeg;base64,"))
        self.assertEqual(len(sessions[0]["appearance"]["customBg"]), len("data:image/jpeg;base64,") + 300_000)
        full_session = self.json_get("/api/sessions/conv-big")
        self.assertEqual(full_session["messageCount"], 2)
        self.assertEqual(len(full_session["appearance"]["customBg"]), len("data:image/jpeg;base64,") + 300_000)

        books = self.json_get("/api/books")["items"]
        self.assertEqual(books[0]["id"], "book-1")
        self.assertEqual(len(books[0]["entries"]), 1)
        self.assertEqual(len(books[0]["entries"][0]["content"]), 5000)
        self.assertEqual(self.json_get("/api/books/book-1")["name"], "测试世界书")

        memory_items = self.json_get("/api/memory")["items"]
        self.assertEqual(memory_items[0]["id"], "mem-1")
        self.assertEqual(memory_items[0]["chunkCount"], len(self.repo.get_memory_source("mem-1")["chunks"]))
        self.assertIn("content", self.json_get("/api/memory/mem-1"))

        imports = self.json_get("/api/import/recent")["imports"]
        self.assertEqual(imports[0]["filename"], "huge.png")
        self.assertEqual(len(self.json_get("/api/configs")["items"]), 1)
        self.assertEqual(len(self.json_get("/api/providers")["items"]), 1)
        self.assertIn("settings", self.json_get("/api/settings"))

    # ---------------- NDJSON progress ----------------
    def test_progress_streams_real_stages_and_ends_with_lite_payload(self):
        self.seed_full_scenario()
        repo = self.repo
        tracked = ["get_settings", "list_providers", "list_configs", "list_characters_lite", "list_presets_lite", "list_sessions_lite", "stats"]
        original = {name: getattr(repo, name) for name in tracked}
        calls: list[str] = []

        def recorder(name):
            def wrapper(*args, **kwargs):
                calls.append(name)
                return original[name](*args, **kwargs)
            return wrapper

        with ExitStack() as stack:
            for name in tracked:
                stack.enter_context(mock.patch.object(repo, name, new=recorder(name)))
            for name in ("bootstrap", "list_characters", "list_books", "list_memory_sources", "recent_imports", "list_presets", "list_sessions"):
                stack.enter_context(mock.patch.object(repo, name, side_effect=AssertionError(f"heavy method must not run during lite progress: {name}")))
            status, headers, raw = self.request("GET", "/api/bootstrap/progress")
        self.assertEqual(status, 200, raw[:300])
        self.assertEqual(hget(headers, "Content-Type"), "application/x-ndjson; charset=utf-8")
        self.assertIn("no-store", hget(headers, "Cache-Control"))
        self.assertEqual(hget(headers, "X-Accel-Buffering"), "no")
        self.assertEqual(hget(headers, "Content-Length"), "")
        self.assertEqual(hget(headers, "X-Content-Type-Options"), "nosniff")
        self.assertEqual(hget(headers, "Referrer-Policy"), "no-referrer")
        self.assertEqual(hget(headers, "X-Frame-Options"), "SAMEORIGIN")
        self.assertEqual(hget(headers, "Connection"), "close")
        self.assertTrue(raw.endswith(b"\n"))
        self.assertEqual(len(raw.splitlines()), 7)
        events = [json.loads(line.decode("utf-8")) for line in raw.splitlines()]
        self.assertEqual([e["stage"] for e in events], STAGES)
        self.assertEqual(calls, tracked, "each stage must perform its own repository read, in order")
        self.assertEqual([e["percent"] for e in events], [14, 29, 43, 57, 71, 86, 100])
        self.assertEqual([e["items"] for e in events], [0, 1, 2, 1, 1, 1, 1])
        self.assertEqual([e["totalItems"] for e in events], [0, 1, 3, 4, 5, 6, 7])

        running_bytes = 0
        previous_elapsed = 0.0
        for index, event in enumerate(events):
            self.assertEqual(event["type"], "stage")
            self.assertEqual(event["status"], "done")
            self.assertEqual(event["index"], index)
            self.assertEqual(event["totalStages"], 7)
            self.assertEqual(event["completedStages"], index + 1)
            self.assertEqual(event["percent"], round((index + 1) * 100 / 7))
            self.assertGreater(event["bytes"], 0)
            running_bytes += event["bytes"]
            self.assertEqual(event["totalBytes"], running_bytes)
            self.assertGreaterEqual(event["elapsedMs"], previous_elapsed)
            previous_elapsed = event["elapsedMs"]
            if index < len(events) - 1:
                self.assertIn("data", event)
                self.assertNotIn("payload", event)
            else:
                self.assertNotIn("data", event)
                self.assertIn("payload", event)
        # Every event is independently decodable and carries actual per-stage payload bytes.
        payload = events[-1]["payload"]
        self.assertEqual(set(payload), LITE_KEYS)
        self.assertEqual(events[0]["data"], {"authRequired": False, "version": "1.15.0"})
        self.assertEqual(events[1]["data"], {"settings": payload["settings"]})
        self.assertEqual(events[2]["data"], {"providers": payload["providers"], "configs": payload["configs"]})
        self.assertEqual(events[3]["data"], {"characters": payload["characters"]})
        self.assertEqual(events[4]["data"], {"presets": payload["presets"]})
        self.assertEqual(events[5]["data"], {"sessions": payload["sessions"]})
        self.assertEqual(len(payload["characters"]), 1)
        self.assertEqual(len(payload["presets"]), 1)
        self.assertEqual(len(payload["sessions"]), 1)
        self.assertEqual(payload["stats"]["messages"], 2)
        self.assertNotIn(b"PROMPT" * 100, raw)
        self.assertNotIn(b"E" * 1000, raw)
        self.assertNotIn(b"A" * 1000, raw)
        # Final done payload is the exact same snapshot as the one-shot lite route (no second fetch needed).
        self.assertEqual(payload, self.json_get("/api/bootstrap/lite"))

    def test_progress_flushes_completed_stage_before_later_stage_work_finishes(self):
        self.seed_full_scenario()
        entered = threading.Event()
        release = threading.Event()
        original = self.repo.list_sessions_lite

        def blocked_sessions():
            entered.set()
            if not release.wait(10):
                raise RuntimeError("test did not release sessions stage")
            return original()

        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        try:
            with mock.patch.object(self.repo, "list_sessions_lite", new=blocked_sessions):
                conn.request("GET", "/api/bootstrap/progress")
                resp = conn.getresponse()
                self.assertEqual(resp.status, 200)
                seen = []
                for _ in range(5):
                    line = resp.readline()
                    self.assertTrue(line, "stream closed before early stage lines arrived")
                    self.assertTrue(line.endswith(b"\n"))
                    seen.append(json.loads(line.decode("utf-8")))
                self.assertEqual([e["stage"] for e in seen], STAGES[:5])
                # The server is blocked inside the sessions DB stage, yet all earlier lines were flushed and readable.
                self.assertTrue(entered.wait(5), "sessions stage was never reached")
                self.assertEqual([e["percent"] for e in seen], [14, 29, 43, 57, 71])
                release.set()
                remaining = resp.read()
            rest = [json.loads(line.decode("utf-8")) for line in remaining.splitlines() if line.strip()]
            self.assertEqual([e["stage"] for e in rest], ["sessions", "done"])
            self.assertEqual(rest[-1]["percent"], 100)
            self.assertEqual(set(rest[-1]["payload"]), LITE_KEYS)
        finally:
            release.set()
            conn.close()

    def test_progress_client_disconnect_is_quiet(self):
        self.seed_full_scenario()
        entered = threading.Event()
        release = threading.Event()
        original = self.repo.list_sessions_lite

        def blocked_sessions():
            entered.set()
            release.wait(5)
            return original()

        sock = socket.create_connection(("127.0.0.1", self.port), timeout=5)
        try:
            with mock.patch.object(self.repo, "list_sessions_lite", new=blocked_sessions), mock.patch.object(backend_main.traceback, "print_exc") as print_exc:
                request = f"GET /api/bootstrap/progress HTTP/1.0\r\nHost: 127.0.0.1:{self.port}\r\n\r\n".encode("ascii")
                sock.sendall(request)
                received = b""
                while b"\n" not in received or b"settings" not in received:
                    chunk = sock.recv(4096)
                    if not chunk:
                        break
                    received += chunk
                self.assertTrue(entered.wait(5), "sessions stage was never reached")
                # Abort with RST so the next flushed stage write hits a closed socket.
                sock.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, struct.pack("ii", 1, 0))
                sock.close()
                release.set()
                time.sleep(0.3)
                self.assertFalse(print_exc.called, "client disconnect must not print a traceback")
        finally:
            release.set()
            try:
                sock.close()
            except OSError:
                pass

    # ---------------- auth + performance ----------------
    def test_lite_and_progress_require_authentication(self):
        self.seed_full_scenario()
        backend_main.AUTH.enabled = True
        try:
            for path in ("/api/bootstrap/lite", "/api/bootstrap?lite=1", "/api/bootstrap/progress", "/api/bootstrap"):
                with self.subTest(path=path):
                    status, headers, raw = self.request("GET", path)
                    self.assertEqual(status, 401, f"{path} must not bypass the auth gate")
                    self.assertIn("application/json", hget(headers, "Content-Type").lower())
                    body = json.loads(raw.decode("utf-8"))
                    self.assertIn("error", body)
                    self.assertNotIn("stage", body)
                    self.assertNotIn("characters", body)
                    self.assertNotIn(b"PROMPT", raw)
        finally:
            backend_main.AUTH.enabled = False

    def test_basic_lite_bootstrap_is_under_one_second_on_temp_db(self):
        self.repo.create_character({"id": "char-small", "name": "轻量角色", "description": "短描述", "extensions": {"small": True}})
        self.assertEqual(self.request("GET", "/api/bootstrap/lite")[0], 200)  # warm up server / sqlite
        lite_times = []
        for _ in range(3):
            started = time.perf_counter()
            status, _, raw = self.request("GET", "/api/bootstrap/lite")
            elapsed = time.perf_counter() - started
            self.assertEqual(status, 200)
            self.assertLess(len(raw), 50 * 1024)
            lite_times.append(elapsed)
        self.assertLess(max(lite_times), 1.0, f"lite bootstrap exceeded 1s: {lite_times}")
        started = time.perf_counter()
        status, _, raw = self.request("GET", "/api/bootstrap/progress")
        stream_elapsed = time.perf_counter() - started
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(raw.splitlines()[-1].decode("utf-8"))["stage"], "done")
        self.assertLess(stream_elapsed, 1.0, f"lite progress stream exceeded 1s: {stream_elapsed:.3f}s")


if __name__ == "__main__":
    unittest.main()
