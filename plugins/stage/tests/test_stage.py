"""Integration tests for the Stage (event-driven performance) engine.

Run: python tools/run_plugin_tests.py test_stage -v (or python -m unittest plugins.stage.tests.test_stage -v)
Uses real ThreadingHTTPServer + real asyncio actor + mock OpenAI-compatible upstream.
"""
from __future__ import annotations

import copy
import http.client
import json
import os
import pathlib
import shutil
import sqlite3
import sys
import tempfile
import threading
import time
import unittest
from collections import Counter
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from backend import main as backend_main
from backend.database.repo import Repo
from backend.stage.contracts import (
    DEFAULT_STAGE_CONFIG, EMOTIONS, PROTOCOL_VERSION, clean_narration, event_text, make_envelope,
    normalize_stage_config, parse_decision,
)
from backend.stage.gateway import normalize_usage
from backend.stage.service import StageService
from backend.stage.store import StageStore
from tools.sign_plugin_package import generate_keypair, load_signing_key

ROOT = pathlib.Path(__file__).resolve().parents[3]

DEFAULT_DECISIONS = [
    {"intent": "speak", "action": "把铜灯拨亮了一格", "dialogue": "雨停之前，你最好别打开那封信。", "emotion": "guarded", "target": "旅人", "reason": "试探来意"},
    {"intent": "act", "action": "从柜台下抽出值更簿，翻到今晚那一页", "dialogue": "", "emotion": "tense", "target": "值更簿", "reason": "核对潮汐"},
    {"intent": "observe", "action": "垂眼看着信封上的邮戳", "dialogue": "", "emotion": "calm", "target": "", "reason": "等待旅人决定"},
]
DEFAULT_NARRATION = ["她把铜灯拨亮了一格，昏黄的光落在信封上。", "「雨停之前，」她低声说，", "「你最好别打开那封信。」"]
SLOW_NARRATION = ["她把铜灯拨亮了一格，", "昏黄的光落在信封上，", "雨声在窗外一阵紧过一阵，", "像有人翻着旧账。", "「雨停之前，」她低声说，", "「你最好别打开那封信。」"]


def wait_until(predicate, timeout=8.0, message="condition not met", interval=0.02):
    deadline = time.time() + timeout
    last = None
    while time.time() < deadline:
        try:
            last = predicate()
            if last:
                return last
        except Exception as exc:  # transient HTTP/process states while polling
            last = exc
        time.sleep(interval)
    raise AssertionError(f"{message} (last={last!r})")


def role_of(payload: dict) -> str:
    msgs = payload.get("messages") or []
    if msgs and isinstance(msgs[0], dict):
        content = str(msgs[0].get("content") or "")
        for role in ("character", "narrator", "director", "world"):
            if f"[ITAVERN_STAGE_ROLE={role}]" in content:
                return role
    return "unknown"


class StageMockHandler(BaseHTTPRequestHandler):
    requests: list[dict] = []
    decision_outputs: list[str] = []
    default_index = 0
    narration_chunks: list[str] = list(DEFAULT_NARRATION)
    narration_delay = 0.0
    narrator_error = False
    usage_char = {"prompt_tokens": 30, "completion_tokens": 10, "total_tokens": 40}
    usage_narr = {"prompt_tokens": 100, "completion_tokens": 50, "total_tokens": 150}

    @classmethod
    def reset(cls, *, chunks=None, delay=0.0, narrator_error=False, decisions=None, usage_char=None, usage_narr=None):
        cls.requests = []
        cls.decision_outputs = list(decisions or [])
        cls.default_index = 0
        cls.narration_chunks = list(chunks if chunks is not None else DEFAULT_NARRATION)
        cls.narration_delay = float(delay)
        cls.narrator_error = bool(narrator_error)
        cls.usage_char = dict(usage_char or {"prompt_tokens": 30, "completion_tokens": 10, "total_tokens": 40})
        cls.usage_narr = dict(usage_narr or {"prompt_tokens": 100, "completion_tokens": 50, "total_tokens": 150})

    def log_message(self, fmt, *args):
        pass

    def _json(self, status: int, obj):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        StageMockHandler.requests.append({"method": "GET", "path": self.path})
        self._json(200, {"data": [{"id": "stage-char"}, {"id": "stage-narr"}]})

    def do_POST(self):
        n = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(n).decode("utf-8") if n else "{}"
        try:
            payload = json.loads(raw or "{}")
        except Exception:
            payload = {}
        role = role_of(payload)
        StageMockHandler.requests.append({"method": "POST", "path": self.path, "role": role, "payload": payload})
        if role == "character":
            if StageMockHandler.decision_outputs:
                content = StageMockHandler.decision_outputs.pop(0)
            else:
                decision = DEFAULT_DECISIONS[StageMockHandler.default_index % len(DEFAULT_DECISIONS)]
                StageMockHandler.default_index += 1
                content = json.dumps(decision, ensure_ascii=False)
            self._json(200, {"choices": [{"message": {"role": "assistant", "content": content}}], "usage": StageMockHandler.usage_char})
            return
        if role == "narrator":
            if StageMockHandler.narrator_error:
                self._json(500, {"error": {"message": "mock narrator failure"}})
                return
            chunks = StageMockHandler.narration_chunks
            usage = StageMockHandler.usage_narr
            if payload.get("stream"):
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream; charset=utf-8")
                self.send_header("Cache-Control", "no-cache")
                self.send_header("Connection", "close")
                self.end_headers()
                try:
                    for piece in chunks:
                        self.wfile.write(("data: " + json.dumps({"choices": [{"delta": {"content": piece}}]}, ensure_ascii=False) + "\n\n").encode("utf-8"))
                        self.wfile.flush()
                        if StageMockHandler.narration_delay:
                            time.sleep(StageMockHandler.narration_delay)
                    self.wfile.write(("data: " + json.dumps({"choices": [], "usage": usage}, ensure_ascii=False) + "\n\n").encode("utf-8"))
                    self.wfile.write(b"data: [DONE]\n\n")
                    self.wfile.flush()
                except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
                    pass
                return
            self._json(200, {"choices": [{"message": {"role": "assistant", "content": "".join(chunks)}}], "usage": usage})
            return
        self._json(400, {"error": {"message": "unknown stage role"}})


class SSECollector(threading.Thread):
    def __init__(self, port: int, sid: str, after_seq: int = 0):
        super().__init__(daemon=True)
        self.port, self.sid, self.after = port, sid, after_seq
        self.messages: list[dict] = []
        self.lock = threading.Lock()
        self.connected = threading.Event()
        self.status = 0
        self.error: Exception | None = None
        self.conn: http.client.HTTPConnection | None = None

    def run(self):
        try:
            conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=30)
            self.conn = conn
            conn.request("GET", f"/api/stage/sessions/{self.sid}/stream?after_seq={self.after}")
            resp = conn.getresponse()
            self.status = resp.status
            self.connected.set()
            if resp.status != 200:
                resp.read()
                return
            while True:
                raw = resp.fp.readline()
                if not raw:
                    break
                line = raw.decode("utf-8", "replace").rstrip("\r\n")
                if line.startswith("data: "):
                    try:
                        msg = json.loads(line[6:])
                    except Exception:
                        continue
                    with self.lock:
                        self.messages.append(msg)
                    if msg.get("kind") == "overflow":
                        break
        except Exception as exc:
            self.error = exc
        finally:
            self.connected.set()

    def snapshot(self) -> list[dict]:
        with self.lock:
            return list(self.messages)

    def events(self) -> list[dict]:
        return [m for m in self.snapshot() if m.get("kind") == "event"]

    def transients(self, type_: str | None = None) -> list[dict]:
        items = [m for m in self.snapshot() if m.get("kind") == "transient"]
        return [m for m in items if type_ is None or m.get("type") == type_]

    def close(self):
        try:
            if self.conn:
                self.conn.close()
        except Exception:
            pass


class StageContractTests(unittest.TestCase):
    def test_defaults_and_normalization(self):
        self.assertFalse(DEFAULT_STAGE_CONFIG["enabled"])
        cfg = normalize_stage_config({"enabled": 1, "runtime": {"maxAutoBeats": 999, "maxCallsPerBeat": "bad", "maxTokensPerSession": -5}, "roleRoutes": {"narrator": {"providerId": " p1 ", "presetId": " preset-a ", "model": "legacy-override", "temperature": 9, "maxTokens": 100000, "timeout": 1}}, "performance": {"characterFields": {"alternateGreetings": 1, "creatorNotes": "yes", "unknown": True}, "lore": {"enabled": 0, "triggerMode": "ALL", "maxEntries": 9999, "maxChars": 1, "maxEntryChars": 99999, "scanRecentEvents": -3}}, "memory": {"topK": 0}})
        self.assertTrue(cfg["enabled"])
        self.assertEqual(cfg["runtime"]["maxAutoBeats"], 20)
        self.assertEqual(cfg["runtime"]["maxCallsPerBeat"], 64)  # runtime default (garbage "bad" falls back to it)
        self.assertEqual(normalize_stage_config({"runtime": {"maxCallsPerBeat": 4}})["runtime"]["maxCallsPerBeat"], 4)
        self.assertEqual(normalize_stage_config({"runtime": {"maxCallsPerBeat": 999}})["runtime"]["maxCallsPerBeat"], 128)
        self.assertEqual(cfg["runtime"]["maxTokensPerSession"], 1)
        # v0.8: role routes only carry configId; legacy provider/preset inputs are retained solely for StageService conversion.
        self.assertEqual(cfg["roleRoutes"]["narrator"]["configId"], None)
        self.assertEqual(cfg["roleRoutes"]["narrator"]["legacyProviderId"], "p1")
        self.assertEqual(cfg["roleRoutes"]["narrator"]["legacyPresetId"], "preset-a")
        self.assertNotIn("model", cfg["roleRoutes"]["narrator"])
        self.assertNotIn("temperature", cfg["roleRoutes"]["narrator"])
        self.assertEqual(cfg["roleRoutes"]["character"]["configId"], None)
        cfg2 = normalize_stage_config({"enabled": True, "roleRoutes": {"character": {"configId": " cfg-1 "}, "narrator": {"providerId": "p1", "presetId": "pr1"}}})
        self.assertEqual(cfg2["roleRoutes"]["character"], {"configId": "cfg-1"})
        self.assertEqual(cfg2["roleRoutes"]["narrator"]["legacyProviderId"], "p1")
        self.assertEqual(cfg2["roleRoutes"]["director"], {"configId": None})
        self.assertEqual(cfg["memory"]["topK"], 1)
        fields = cfg["performance"]["characterFields"]
        self.assertTrue(fields["alternateGreetings"])  # int 1 is accepted as bool true
        self.assertFalse(fields["creatorNotes"])  # non-boolean garbage falls back to default false
        self.assertTrue(fields["description"])
        self.assertNotIn("unknown", fields)
        lore = cfg["performance"]["lore"]
        self.assertFalse(lore["enabled"])
        self.assertEqual(lore["triggerMode"], "all")
        self.assertEqual(lore["maxEntries"], 200)
        self.assertEqual(lore["maxChars"], 200)
        self.assertEqual(lore["maxEntryChars"], 4000)
        self.assertEqual(lore["scanRecentEvents"], 0)
        self.assertEqual(normalize_stage_config(None), DEFAULT_STAGE_CONFIG)

    def test_parse_decision(self):
        good = parse_decision('```json\n{"intent":"Speak","action":" 抬头 ","dialogue":"「谁？」","emotion":"tense","target":"门","reason":"警觉","extra":1}\n```')
        self.assertEqual(good["intent"], "speak")
        self.assertEqual(good["action"], "抬头")
        self.assertEqual(good["dialogue"], "「谁？」")
        self.assertEqual(good["emotion"], "tense")
        self.assertEqual(good["target"], "门")
        cleaned = parse_decision('prefix {"intent":"observe","emotion":"calm"} suffix')
        self.assertEqual(cleaned["action"], "")
        for bad in ["", "not json", '{"intent":"fly","action":"x"}', '{"intent":"speak","emotion":"calm"}', '{"intent":"speak","action":"x","emotion":"hungry"}', '{"intent":"speak","action":"x","emotion":"calm"']:
            with self.assertRaises(ValueError, msg=bad):
                parse_decision(bad)
        trailing = parse_decision('{"intent":"act","action":"点头","emotion":"calm"} 以上是决策，仅供参考。')
        self.assertEqual(trailing["action"], "点头")

    def test_envelope_narration_and_events(self):
        ev = make_envelope(session_id="s1", seq=3, type="beat.narration", payload={"actorName": "甲", "emotionLabel": "平静", "text": "雨声。"}, actor_id="c1", world_tick=2, event_id="ev-1", created_at="2026-01-01T00:00:00Z")
        self.assertEqual(ev["kind"], "event")
        self.assertEqual(ev["protocol"], PROTOCOL_VERSION)
        self.assertEqual(ev["seq"], 3)
        self.assertEqual(ev["eventId"], "ev-1")
        self.assertEqual(ev["payload"]["text"], "雨声。")
        self.assertIn("甲", event_text(ev))
        self.assertEqual(event_text({"type": "player.action", "payload": {"content": "推门"}}), "[玩家] 推门")
        self.assertIn("玩家", event_text({"type": "player.action", "payload": {"content": "推门"}}))
        self.assertIn("场景", event_text({"type": "scene.open", "payload": {"title": "第一幕", "location": "档案馆", "timeLabel": "夜", "description": "雨"}}))
        self.assertEqual(clean_narration("  a\x00b\r\n\r\n\r\n\r\n\r\nc  "), "ab\n\n\nc")
        self.assertLessEqual(len(clean_narration("字" * 100, limit=12)), 12)
        self.assertEqual(set(EMOTIONS.values()) >= {"平静", "紧绷", "戒备"}, True)

    def test_usage_normalization(self):
        self.assertEqual(normalize_usage({"prompt_tokens": 12, "completion_tokens": 3, "total_tokens": 15, "prompt_tokens_details": {"cached_tokens": 7}}), {"promptTokens": 12, "completionTokens": 3, "totalTokens": 15, "cachedTokens": 7})
        self.assertEqual(normalize_usage(None), {"promptTokens": 0, "completionTokens": 0, "totalTokens": 0, "cachedTokens": 0})
        self.assertEqual(normalize_usage({"input_tokens": 5, "output_tokens": 2})["totalTokens"], 7)

    def test_stage_schema_is_additive_and_idempotent(self):
        d = tempfile.mkdtemp(prefix="itavern-stage-schema-")
        try:
            repo = Repo(d)
            repo.init()
            before = repo.stats()
            store = StageStore(repo.db_path)
            store.init()
            store.init()
            with sqlite3.connect(str(repo.db_path)) as conn:
                tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
                classic = {"characters", "books", "world_entries", "presets", "prompts", "sessions", "messages", "memory_sources", "memory_chunks", "providers", "files", "settings"}
                expected = {"stage_sessions", "stage_scenes", "stage_events", "stage_snapshots", "stage_character_states", "stage_relationships", "stage_plot_threads", "stage_schedules", "stage_memories", "stage_model_calls", "stage_commands"}
            self.assertTrue(classic <= tables)
            self.assertTrue(expected <= tables)
            self.assertEqual(repo.stats(), before)
            self.assertEqual(repo.get_settings()["stage"]["enabled"], False)
        finally:
            shutil.rmtree(d, ignore_errors=True)


class StageBackendTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tempdir = tempfile.mkdtemp(prefix="itavern-stage-it-")
        StageMockHandler.reset()
        cls.upstream = ThreadingHTTPServer(("127.0.0.1", 0), StageMockHandler)
        cls.upstream.daemon_threads = True
        cls.uport = cls.upstream.server_address[1]
        cls.uthread = threading.Thread(target=cls.upstream.serve_forever, daemon=True)
        cls.uthread.start()
        # Use an ephemeral test publisher, never the release private key, for this integration package.
        cls._previous_trusted_keys = os.environ.get("LIN_TAVERN_PLUGIN_TRUSTED_KEYS")
        signing_dir = pathlib.Path(tempfile.mkdtemp(prefix="itavern-stage-signing-"))
        cls._signing_dir = signing_dir
        private_key_path = signing_dir / "publisher.pem"
        trust_path = signing_dir / "trusted-publishers.json"
        generate_keypair(private_key_path, trust_path, "stage-integration-test")
        os.environ["LIN_TAVERN_PLUGIN_TRUSTED_KEYS"] = str(trust_path)
        cls.server = backend_main.create_server("127.0.0.1", 0, site_dir=str(ROOT / "dist"), data_dir=cls.tempdir, auth_enabled=False)
        # Core plugin activation replaces and later purges backend.stage.* in sys.modules. Keep the
        # test-collection-time module objects so modules imported after this class (archive, memory,
        # media, ...) keep class identity for ArchiveError / StageService / etc.
        cls._stage_modules_at_start = {n: m for n, m in list(sys.modules.items()) if n == "backend.stage" or n.startswith("backend.stage.")}
        # Fresh core starts without stage; install/enable the real plugin package built from plugin source.
        from tools.package_stage_plugin import build_stage_package_bytes
        with tempfile.TemporaryDirectory(prefix="itavern-stage-fe-") as frontend_dir:
            (pathlib.Path(frontend_dir) / "index.html").write_text("<!doctype html><html><body>stage backend test</body></html>", encoding="utf-8")
            package_raw, _manifest = build_stage_package_bytes(frontend_dir=frontend_dir, signing_key=load_signing_key(private_key_path))
        cls.server.plugin_manager.install_package(package_raw)
        cls.port = cls.server.server_address[1]
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        cls.provider = cls.call("POST", "/api/providers", {"name": "演出模拟上游", "template": "openai-compatible", "baseUrl": f"http://127.0.0.1:{cls.uport}/v1", "apiKey": "sk-stage-test", "model": "stage-char", "timeout": 20, "proxy": ""})[1]
        cls.provider_narr = cls.call("POST", "/api/providers", {"name": "演出旁白上游", "template": "openai-compatible", "baseUrl": f"http://127.0.0.1:{cls.uport}/v1", "apiKey": "sk-stage-test-narr", "model": "stage-narr", "timeout": 30, "proxy": ""})[1]
        # uport preset defaults invalid default; set active back to char provider for auto-bind-like checks
        cls.call("POST", f"/api/providers/{cls.provider['id']}/activate", {"connected": True})
        cls.preset_char = cls.call("POST", "/api/presets", {"name": "角色决策预设", "mode": "Chat Completion", "params": {"temperature": 0.65, "top_p": 0.9, "max_tokens": 600, "frequency_penalty": 0.1, "presence_penalty": 0.2, "stream": True}, "prompts": []})[1]
        cls.preset_narr = cls.call("POST", "/api/presets", {"name": "旁白演出预设", "mode": "Chat Completion", "params": {"temperature": 0.8, "top_p": 0.95, "max_tokens": 480, "frequency_penalty": 0.0, "presence_penalty": 0.3, "stream": True}, "prompts": []})[1]
        cls.call("POST", f"/api/presets/{cls.preset_char['id']}/default", {})
        cls.char1 = cls.call("POST", "/api/characters", {"id": "stage-char-1", "name": "沈知微", "description": "旧港档案馆的夜班管理员。", "personality": "冷静克制，习惯先核对值更簿。", "scenario": "雨夜，旧档案馆只亮着柜台的一盏铜灯。", "systemPrompt": "你是沈知微，叙述克制。", "postHistoryInstructions": "结尾只留一个悬而未决的小问题。", "mesExample": "<START>\n{{user}}: 钟声为什么停了？\n{{char}}: 十一点整，三分钟。", "firstMes": "雨下大了，你来得正好。", "alternateGreetings": ["备用开场白：码头已经封了。"], "creatorNotes": "作者备注不应默认注入。", "glyph": "微", "tone": "paper", "tags": ["旧港", "档案馆"]})[1]
        cls.char2 = cls.call("POST", "/api/characters", {"id": "stage-char-2", "name": "陆闻舟", "description": "码头上的守夜人。", "personality": "多疑但守诺。", "scenario": "潮汐塔钟楼。", "systemPrompt": "你是陆闻舟。", "glyph": "舟", "tone": "teal"})[1]
        cls.book = cls.call("POST", "/api/books", {"name": "旧港值更簿", "scopeKey": "character", "linkedCharId": "stage-char-1", "entries": [{"title": "潮汐塔钟楼", "enabled": True, "strategy": "常驻", "keywords": ["钟楼"], "content": "潮汐塔钟楼的钟声每晚十一点整会停三分钟。", "position": "角色定义前", "order": 10}, {"title": "被禁用的条目", "enabled": False, "content": "不应出现在演出上下文中。", "order": 20}]})[1]
        cls.collectors: list[SSECollector] = []

    @classmethod
    def tearDownClass(cls):
        if cls._previous_trusted_keys is None:
            os.environ.pop("LIN_TAVERN_PLUGIN_TRUSTED_KEYS", None)
        else:
            os.environ["LIN_TAVERN_PLUGIN_TRUSTED_KEYS"] = cls._previous_trusted_keys
        shutil.rmtree(cls._signing_dir, ignore_errors=True)
        for c in cls.collectors:
            c.close()
        try:
            cls.server.plugin_manager.shutdown()
        except Exception:
            pass
        # plugin_manager.shutdown() deactivates/purges the installed stage modules; restore the
        # original source-tree module objects (and package attributes) for the remaining test modules.
        for name, mod in cls._stage_modules_at_start.items():
            sys.modules[name] = mod
            parent_name, _, child = name.rpartition(".")
            parent = sys.modules.get(parent_name)
            if parent is not None and child:
                setattr(parent, child, mod)
        cls.server.shutdown()
        cls.server.server_close()
        cls.upstream.shutdown()
        cls.upstream.server_close()
        try:
            cls.thread.join(timeout=2)
            cls.uthread.join(timeout=2)
        except Exception:
            pass
        shutil.rmtree(cls.tempdir, ignore_errors=True)
        # server/plugin teardown may purge backend.stage.* again; make sure the source-tree module objects are
        # back in sys.modules for every test module that runs after this class.
        for name, mod in cls._stage_modules_at_start.items():
            sys.modules[name] = mod
            parent_name, _, child = name.rpartition(".")
            parent = sys.modules.get(parent_name)
            if parent is not None and child:
                setattr(parent, child, mod)

    @classmethod
    def call(cls, method: str, path: str, body=None, timeout=10):
        conn = http.client.HTTPConnection("127.0.0.1", cls.port, timeout=timeout)
        headers = {"Content-Type": "application/json"} if body is not None else {}
        raw = json.dumps(body, ensure_ascii=False).encode("utf-8") if body is not None else None
        conn.request(method, path, body=raw, headers=headers)
        resp = conn.getresponse()
        data = resp.read()
        status = resp.status
        conn.close()
        try:
            obj = json.loads(data.decode("utf-8")) if data else {}
        except Exception:
            obj = {"raw": data.decode("utf-8", "replace")}
        return status, obj if method != "RAW" else obj

    def api(self, method: str, path: str, body=None, expect=200, timeout=10):
        status, obj = self.call(method, path, body, timeout)
        self.assertEqual(status, expect, f"{method} {path} -> {status}: {obj}")
        return obj

    def configure(self, runtime: dict | None = None, enabled: bool = True, routes: dict | None = None):
        root = self.api("GET", "/api/settings")
        stage = copy.deepcopy(root["stage"])
        stage["enabled"] = enabled
        for role in ("director", "world", "character", "narrator"):
            stage["roleRoutes"][role] = {
                "providerId": self.provider_narr["id"] if role == "narrator" else self.provider["id"],
                "presetId": self.preset_narr["id"] if role == "narrator" else self.preset_char["id"],
            }
        stage["runtime"].update({"autoPlay": True, "maxAutoBeats": 2, "maxCallsPerBeat": 4, "decisionRetries": 1, "maxBeatsPerSession": 200, "maxTokensPerSession": 200000, "recentEvents": 24, "pauseOnLeave": True, "snapshotEvery": 1})
        if runtime:
            stage["runtime"].update(runtime)
        if routes:
            for role, patch in routes.items():
                stage["roleRoutes"][role].update(patch)
        saved = self.api("PATCH", "/api/settings", {"stage": stage})
        self.assertEqual(saved["stage"]["enabled"], enabled)
        return saved

    def create(self, *, chars=None, title="雨夜试演", overrides=None, scene=None, player=None):
        body = {"characterIds": chars or [self.char1["id"]], "title": title, "player": player or {"name": "旅人", "description": "刚推开档案馆的门。"}, "scene": scene or {"title": "第一幕 · 雨夜来客", "location": "旧港档案馆", "timeLabel": "夜 · 十一点", "description": "铜灯只照亮柜台一角，雨声漫过石阶。"}}
        if overrides:
            body["configOverrides"] = overrides
        return self.api("POST", "/api/stage/sessions", body)

    def submit(self, sid: str, ctype: str, payload=None, cmd_id=None, expect=200):
        body = {"type": ctype, "payload": payload or {}}
        if cmd_id:
            body["commandId"] = cmd_id
        return self.api("POST", f"/api/stage/sessions/{sid}/commands", body, expect=expect)

    def session(self, sid: str):
        return self.api("GET", f"/api/stage/sessions/{sid}")

    def state(self, sid: str, at_seq: int | None = None):
        return self.api("GET", f"/api/stage/sessions/{sid}/state" + (f"?at_seq={at_seq}" if at_seq is not None else ""))

    def events(self, sid: str, after: int = 0, limit: int = 1000):
        return self.api("GET", f"/api/stage/sessions/{sid}/events?after_seq={after}&limit={limit}")["events"]

    def calls(self, sid: str):
        return list(reversed(self.api("GET", f"/api/stage/sessions/{sid}/calls")["items"]))

    def commands(self, sid: str):
        return list(reversed(self.api("GET", f"/api/stage/sessions/{sid}/commands")["items"]))

    def presence(self, sid: str):
        return backend_main.STAGE.hub.get_presence(sid)

    def collector(self, sid: str, after: int = 0) -> SSECollector:
        c = SSECollector(self.port, sid, after)
        c.start()
        self.assertTrue(c.connected.wait(3), "SSE connection did not start")
        self.assertEqual(c.status, 200)
        self.collectors.append(c)
        return c

    def wait_status(self, sid: str, statuses=("waiting_player",), timeout=10.0):
        wanted = set(statuses) if not isinstance(statuses, str) else {statuses}
        return wait_until(lambda: (lambda s: s if s["status"] in wanted else None)(self.session(sid)), timeout=timeout, message=f"status not in {wanted}")

    def wait_events(self, sid: str, predicate, timeout=10.0, message="events not reached"):
        return wait_until(lambda: (lambda evs: evs if predicate(evs) else None)(self.events(sid, 0, 1000)), timeout=timeout, message=message)

    # ---------- tests ----------
    def test_01_mode_gate_and_classic_isolation(self):
        StageMockHandler.reset()
        self.configure(enabled=False)
        self.assertEqual(self.api("GET", "/api/settings")["stage"]["enabled"], False)
        status, obj = self.call("POST", "/api/stage/sessions", {"characterIds": [self.char1["id"]], "title": "不应创建"})
        self.assertEqual(status, 400)
        self.assertIn("未开启", obj.get("error", ""))
        root = self.api("GET", "/api/settings")
        self.assertIn("stage", root)
        boot = self.api("GET", "/api/bootstrap")
        self.assertEqual(set(boot["stats"].keys()), {"characters", "sessions", "messages", "books", "presets", "memory", "providers"})
        self.configure(enabled=True)
        s = self.create(title="隔离检查")
        self.assertIsInstance(s["id"], str)
        self.assertTrue(s["id"].startswith("stage-"))
        classic_sessions = self.api("GET", "/api/sessions")["items"]
        self.assertEqual(classic_sessions, [])
        with sqlite3.connect(str(backend_main.REPO.db_path)) as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM sessions").fetchone()[0], 0)
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM messages").fetchone()[0], 0)
            self.assertGreaterEqual(conn.execute("SELECT COUNT(*) FROM stage_events WHERE session_id=?", (s["id"],)).fetchone()[0], 1)
        # stage sessions are never listed by the classic chat API and vice versa
        stage_ids = {x["id"] for x in self.api("GET", "/api/stage/sessions")["items"]}
        self.assertIn(s["id"], stage_ids)
        self.assertNotIn(s["id"], {x["id"] for x in classic_sessions})
        self.api("DELETE", f"/api/stage/sessions/{s['id']}")
        self.assertEqual(self.call("GET", f"/api/stage/sessions/{s['id']}")[0], 404)

    def test_02_create_validates_and_snapshots_assets(self):
        StageMockHandler.reset()
        self.configure()
        self.assertEqual(self.call("POST", "/api/stage/sessions", {"characterIds": []})[0], 400)
        self.assertEqual(self.call("POST", "/api/stage/sessions", {"characterIds": ["missing-char"]})[0], 400)
        s = self.create(title="快照隔离", chars=[self.char1["id"], self.char2["id"]])
        self.assertEqual(s["status"], "waiting_player")
        self.assertEqual(s["headSeq"], 1)
        self.assertEqual(s["worldTick"], 0)
        self.assertEqual([c["name"] for c in s["config"]["cast"]], ["沈知微", "陆闻舟"])
        self.assertEqual([c["name"] for c in s["state"]["cast"]], ["沈知微", "陆闻舟"])
        cfg_snap = s["config"]
        self.assertNotIn("apiKey", json.dumps(cfg_snap, ensure_ascii=False))
        self.assertNotIn("sk-stage-test", json.dumps(cfg_snap, ensure_ascii=False))
        self.assertNotIn("baseUrl", json.dumps(cfg_snap.get("resolvedRoutes") or {}, ensure_ascii=False))
        # Role routes now reference saved Configurations; legacy configure() pairs were auto-converted into configs.
        ccid = cfg_snap["roleRoutes"]["character"]["configId"]
        ncid = cfg_snap["roleRoutes"]["narrator"]["configId"]
        self.assertTrue(ccid and ncid and ccid != ncid)
        configs = {c["id"]: c for c in self.api("GET", "/api/configs")["items"]}
        self.assertEqual(configs[ccid]["modelId"], self.provider["id"]); self.assertEqual(configs[ccid]["presetId"], self.preset_char["id"])
        self.assertEqual(configs[ncid]["modelId"], self.provider_narr["id"]); self.assertEqual(configs[ncid]["presetId"], self.preset_narr["id"])
        rr = cfg_snap["resolvedRoutes"]
        self.assertEqual(rr["character"]["configId"], ccid); self.assertEqual(rr["narrator"]["configId"], ncid)
        self.assertNotIn("apiKey", json.dumps(rr)); self.assertNotIn("sk-stage", json.dumps(cfg_snap))
        self.assertEqual(rr["character"]["model"], "stage-char")
        self.assertEqual(rr["character"]["presetId"], self.preset_char["id"])
        self.assertEqual(rr["character"]["temperature"], 0.65)
        self.assertEqual(rr["character"]["topP"], 0.9)
        self.assertEqual(rr["character"]["maxTokens"], 600)
        self.assertEqual(rr["character"]["frequencyPenalty"], 0.1)
        self.assertEqual(rr["character"]["presencePenalty"], 0.2)
        self.assertEqual(rr["character"]["timeout"], 20)
        self.assertEqual(rr["narrator"]["model"], "stage-narr")
        self.assertEqual(rr["narrator"]["presetId"], self.preset_narr["id"])
        self.assertEqual(rr["narrator"]["maxTokens"], 480)
        self.assertEqual(rr["narrator"]["timeout"], 30)
        self.assertIn("postHistoryInstructions", cfg_snap["cast"][0])
        self.assertEqual(cfg_snap["cast"][0]["alternateGreetings"], ["备用开场白：码头已经封了。"])
        self.assertTrue(cfg_snap["performance"]["characterFields"]["postHistoryInstructions"])
        self.assertFalse(cfg_snap["performance"]["characterFields"]["alternateGreetings"])
        self.assertEqual(cfg_snap["performance"]["lore"]["triggerMode"], "triggered")
        lore_titles = [x["title"] for x in cfg_snap["lore"]]
        self.assertIn("潮汐塔钟楼", lore_titles)
        self.assertNotIn("被禁用的条目", lore_titles)
        self.assertEqual(cfg_snap["lore"][0]["source"], "linked")
        self.assertEqual(cfg_snap["lore"][0]["strategy"], "常驻")
        ev = self.events(s["id"])
        self.assertEqual(len(ev), 1)
        self.assertEqual(ev[0]["type"], "scene.open")
        self.assertEqual(ev[0]["seq"], 1)
        self.assertEqual(ev[0]["protocol"], PROTOCOL_VERSION)
        self.assertEqual(ev[0]["payload"]["title"], "第一幕 · 雨夜来客")
        # editing the shared card after opening does not mutate the running session snapshot
        self.api("PATCH", f"/api/characters/{self.char1['id']}", {"name": "沈知微（改）"})
        try:
            again = self.session(s["id"])
            self.assertEqual(again["config"]["cast"][0]["name"], "沈知微")
            self.assertEqual(again["state"]["cast"][0]["name"], "沈知微")
        finally:
            self.api("PATCH", f"/api/characters/{self.char1['id']}", {"name": "沈知微"})
        # command validation
        self.assertEqual(self.call("POST", f"/api/stage/sessions/{s['id']}/commands", {"type": "player.act", "payload": {"content": "  "}})[0], 400)
        self.assertEqual(self.call("POST", f"/api/stage/sessions/{s['id']}/commands", {"type": "fly-away", "payload": {}})[0], 400)
        self.assertEqual(self.call("POST", "/api/stage/sessions/missing/commands", {"type": "pause", "payload": {}})[0], 404)
        self.assertEqual(self.call("POST", f"/api/stage/sessions/{s['id']}/commands", {"type": "pause", "commandId": "bad id!", "payload": {}})[0], 400)
        self.assertEqual(self.call("GET", "/api/stage/sessions/missing/events")[0], 404)
        self.assertEqual(self.call("GET", "/api/stage/sessions/missing/stream")[0], 404)

    def test_03_autonomous_beats_streaming_event_log_and_ledger(self):
        StageMockHandler.reset()
        self.configure(runtime={"maxAutoBeats": 2})
        s = self.create(title="两拍自主演出")
        sid = s["id"]
        col = self.collector(sid)
        ack = self.submit(sid, "player.act", {"content": "我把湿透的雨伞收在门边。"}, "cmd-act-1")
        self.assertTrue(ack["accepted"])
        self.assertFalse(ack["duplicate"])
        # idempotent retry must not create another player event or another beat
        dup = self.submit(sid, "player.act", {"content": "我把湿透的雨伞收在门边。"}, "cmd-act-1")
        self.assertTrue(dup["duplicate"])
        done = self.wait_status(sid, "waiting_player", timeout=12)
        self.assertEqual(done["worldTick"], 2)
        self.assertIsNone(self.presence(sid)["draft"])
        evs = self.events(sid)
        seqs = [e["seq"] for e in evs]
        self.assertEqual(seqs, list(range(1, len(evs) + 1)))
        types = [e["type"] for e in evs]
        self.assertEqual(types[:2], ["scene.open", "player.action"])
        self.assertEqual(types.count("player.action"), 1)
        self.assertEqual(types.count("beat.narration"), 2)
        self.assertEqual(types.count("time.advanced"), 2)
        self.assertEqual(types.count("runtime.error"), 0)
        self.assertEqual(evs[1]["payload"]["content"], "我把湿透的雨伞收在门边。")
        narrs = [e for e in evs if e["type"] == "beat.narration"]
        self.assertEqual(narrs[0]["payload"]["actorName"], "沈知微")
        self.assertEqual(narrs[0]["payload"]["intent"], "speak")
        self.assertEqual(narrs[0]["payload"]["emotionLabel"], "戒备")
        self.assertEqual(narrs[0]["payload"]["text"], "".join(DEFAULT_NARRATION))
        self.assertEqual(narrs[1]["payload"]["intent"], "act")
        self.assertEqual(narrs[1]["payload"]["actorId"], self.char1["id"])
        self.assertEqual([e["worldTick"] for e in narrs], [1, 2])
        exprs = [e for e in evs if e["type"] == "beat.expression"]
        self.assertEqual([e["payload"]["expression"] for e in exprs], ["戒备", "紧绷"])
        st = self.state(sid)["state"]
        self.assertEqual(self.state(sid)["status"], "waiting_player")
        self.assertEqual(st["tick"], 2)
        self.assertEqual(st["beatCount"], 2)
        self.assertEqual(st["autoBeats"], 2)
        self.assertEqual(st["cast"][0]["expression"], "紧绷")
        self.assertEqual(st["cast"][0]["emotion"], "tense")
        self.assertIn("值更簿", st["cast"][0]["lastAction"])
        self.assertEqual(st["usage"]["promptTokens"], 2 * (30 + 100))
        self.assertEqual(st["usage"]["completionTokens"], 2 * (10 + 50))
        self.assertEqual(st["usage"]["totalTokens"], 2 * (40 + 150))
        # SSE carried canonical events and transient deltas; text streamed only on the narrator role
        wait_until(lambda: len([m for m in col.events() if m["type"] == "beat.narration"]) >= 2, timeout=4, message="SSE canonical beats")
        starts = col.transients("beat.start")
        ends = col.transients("beat.end")
        deltas = col.transients("beat.delta")
        self.assertEqual(len(starts), 2)
        self.assertEqual(len(ends), 2)
        self.assertEqual(len(deltas), 2 * len(DEFAULT_NARRATION))
        self.assertEqual(starts[0]["payload"]["actorName"], "沈知微")
        self.assertEqual(deltas[0]["payload"]["delta"], DEFAULT_NARRATION[0])
        self.assertEqual(deltas[len(DEFAULT_NARRATION) - 1]["payload"]["text"], "".join(DEFAULT_NARRATION))
        self.assertTrue(all(e["payload"]["cancelled"] is False for e in ends))
        self.assertTrue(all(m["kind"] == "event" for m in col.events()))
        # ledger and model routing
        calls = self.calls(sid)
        self.assertEqual([c["role"] for c in calls], ["character", "narrator", "character", "narrator"])
        self.assertEqual([c["model"] for c in calls], ["stage-char", "stage-narr", "stage-char", "stage-narr"])
        self.assertTrue(all(c["status"] == "ok" for c in calls))
        self.assertEqual(sum(c["totalTokens"] for c in calls), st["usage"]["totalTokens"])
        self.assertEqual(calls[1]["promptTokens"], 100)
        self.assertEqual(calls[1]["completionTokens"], 50)
        self.assertGreater(len(calls[0]["responseExcerpt"]), 0)
        # provider requests carry role markers, role routing, lore, scene and decision separation
        posts = [r for r in StageMockHandler.requests if r.get("method") == "POST"]
        self.assertEqual(len(posts), 4)
        self.assertEqual([r["role"] for r in posts], ["character", "narrator", "character", "narrator"])
        self.assertEqual([r["payload"]["model"] for r in posts], ["stage-char", "stage-narr", "stage-char", "stage-narr"])
        first_char = posts[0]["payload"]
        self.assertIn("[ITAVERN_STAGE_ROLE=character]", first_char["messages"][0]["content"])
        self.assertIn("沈知微", first_char["messages"][0]["content"])
        self.assertIn("潮汐塔钟楼", first_char["messages"][0]["content"])
        self.assertNotIn("不应出现在演出上下文中", json.dumps(first_char, ensure_ascii=False))
        self.assertIn("第一幕 · 雨夜来客", first_char["messages"][0]["content"])
        self.assertEqual(first_char["stream"], False)
        # params come from the bound preset, never from per-route overrides
        self.assertEqual(first_char["model"], "stage-char")
        self.assertAlmostEqual(first_char["temperature"], 0.65)
        self.assertAlmostEqual(first_char["top_p"], 0.9)
        self.assertEqual(first_char["max_tokens"], 600)
        self.assertAlmostEqual(first_char["frequency_penalty"], 0.1)
        self.assertAlmostEqual(first_char["presence_penalty"], 0.2)
        # richer character card fields are actually consumed (default extraction)
        first_char_sys = first_char["messages"][0]["content"]
        self.assertIn("角色卡历史后指令（必须遵守）：结尾只留一个悬而未决的小问题。", first_char_sys)
        self.assertIn("对话示例（仅作语气与表演参考）：<START>", first_char_sys)
        self.assertIn("角色开场白（语气参考）：雨下大了，你来得正好。", first_char_sys)
        self.assertIn("角色标签：旧港、档案馆", first_char_sys)
        self.assertNotIn("备用开场白：码头已经封了。", first_char_sys)
        self.assertNotIn("作者备注不应默认注入。", first_char_sys)
        first_narr = posts[1]["payload"]
        self.assertIn("[ITAVERN_STAGE_ROLE=narrator]", first_narr["messages"][0]["content"])
        self.assertIn("已裁定的角色决策", first_narr["messages"][-1]["content"])
        self.assertIn("把铜灯拨亮了一格", first_narr["messages"][-1]["content"])
        self.assertTrue(first_narr.get("stream"))
        self.assertIn("角色卡历史后指令（必须遵守）：结尾只留一个悬而未决的小问题。", first_narr["messages"][0]["content"])
        self.assertIn("角色标签：旧港、档案馆", first_narr["messages"][0]["content"])
        self.assertEqual(first_narr["model"], "stage-narr")
        self.assertAlmostEqual(first_narr["temperature"], 0.8)
        self.assertAlmostEqual(first_narr["top_p"], 0.95)
        self.assertEqual(first_narr["max_tokens"], 480)
        self.assertAlmostEqual(first_narr["presence_penalty"], 0.3)
        second_char_text = posts[2]["payload"]["messages"][0]["content"]
        self.assertIn("我把湿透的雨伞收在门边", second_char_text)
        self.assertIn("她把铜灯拨亮了一格", second_char_text)
        # projections, snapshots and minimal memory rows stay consistent with the snapshot state
        with sqlite3.connect(str(backend_main.REPO.db_path)) as conn:
            row = conn.execute("SELECT expression,emotion,last_action,updated_seq FROM stage_character_states WHERE session_id=? AND character_id=?", (sid, self.char1["id"])).fetchone()
            snap = conn.execute("SELECT state_json FROM stage_snapshots WHERE session_id=? ORDER BY seq DESC LIMIT 1", (sid,)).fetchone()[0]
            mem_count = conn.execute("SELECT COUNT(*) FROM stage_memories WHERE session_id=?", (sid,)).fetchone()[0]
            fts_count = conn.execute("SELECT COUNT(*) FROM stage_memories_fts").fetchone()[0]
        self.assertEqual(list(row), ["紧绷", "tense", row[2], narrs[-1]["seq"]])
        self.assertEqual(json.loads(snap), st)
        self.assertEqual(mem_count, 2)
        self.assertGreaterEqual(fts_count, 2)
        # replay reads are pure: no model calls are made
        request_count = len(StageMockHandler.requests)
        replay1 = self.events(sid, 0)
        replay2 = self.events(sid, 0)
        after2 = self.events(sid, 2)
        self.assertEqual(replay1, replay2)
        self.assertEqual([e["seq"] for e in after2], list(range(3, len(evs) + 1)))
        self.assertEqual(len(StageMockHandler.requests), request_count)
        self.assertEqual(self.state(sid)["state"], st)
        cols = self.commands(sid)
        self.assertEqual(len(cols), 1)
        self.assertEqual(cols[0]["status"], "done")
        self.assertEqual(cols[0]["acceptedSeq"], 2)

    def test_04_continue_quota_advance_and_single_character_yield(self):
        StageMockHandler.reset()
        self.configure(runtime={"maxAutoBeats": 2})
        s = self.create(title="继续配额")
        sid = s["id"]
        self.submit(sid, "player.act", {"content": "我走近柜台。"}, "a1")
        self.wait_status(sid, "waiting_player", timeout=10)
        self.assertEqual(self.session(sid)["worldTick"], 2)
        # next default decision is observe -> yields to player after a single beat even though quota is 2
        self.submit(sid, "resume", {}, "r1")
        self.wait_status(sid, "waiting_player", timeout=10)
        self.assertEqual(self.session(sid)["worldTick"], 3)
        evs = self.events(sid)
        last_narr = [e for e in evs if e["type"] == "beat.narration"][-1]
        self.assertEqual(last_narr["payload"]["intent"], "observe")
        self.assertEqual([e["type"] for e in evs[-3:]].count("beat.narration"), 1)
        self.assertTrue(any(e["type"] == "runtime.resumed" and e["payload"]["by"] == "player" for e in evs))
        # explicit advance yields exactly one beat then waits again
        self.submit(sid, "advance", {}, "adv1")
        self.wait_status(sid, "waiting_player", timeout=10)
        self.assertEqual(self.session(sid)["worldTick"], 4)
        self.assertEqual(len([e for e in self.events(sid) if e["type"] == "beat.narration"]), 4)
        self.assertEqual(len([e for e in self.events(sid) if e["type"] == "runtime.resumed" and e["payload"].get("by") == "advance"]), 1)

    def test_05_invalid_decision_retry_and_error_resume(self):
        self.configure(runtime={"maxAutoBeats": 1, "maxCallsPerBeat": 4, "decisionRetries": 1})
        # first output is not JSON -> one structured retry -> succeeds
        StageMockHandler.reset(decisions=["这里不是 JSON", json.dumps({"intent": "speak", "action": "把信推回去", "dialogue": "收好它。", "emotion": "warm"}, ensure_ascii=False)])
        s = self.create(title="决策重试")
        sid = s["id"]
        self.submit(sid, "player.act", {"content": "我把信推回柜台。"}, "act")
        self.wait_status(sid, "waiting_player", timeout=10)
        self.assertEqual(self.session(sid)["worldTick"], 1)
        calls = self.calls(sid)
        self.assertEqual([c["role"] for c in calls], ["character", "character", "narrator"])
        self.assertEqual(calls[0]["status"], "ok")
        self.assertIn("这里不是 JSON", calls[0]["responseExcerpt"])
        char_posts = [r for r in StageMockHandler.requests if r.get("role") == "character"]
        self.assertEqual(len(char_posts), 2)
        self.assertIn("上一次输出未通过校验", char_posts[1]["payload"]["messages"][-1]["content"])
        narr = [e for e in self.events(sid) if e["type"] == "beat.narration"][0]
        self.assertEqual(narr["payload"]["emotionLabel"], "温和")
        self.assertEqual(narr["payload"]["text"], "".join(DEFAULT_NARRATION))
        # persistent invalid JSON -> runtime.error, no state/beat commit, then resume succeeds
        StageMockHandler.reset(decisions=["bad one", "bad two"])
        s2 = self.create(title="决策校验失败")
        sid2 = s2["id"]
        col = self.collector(sid2)
        self.submit(sid2, "player.act", {"content": "我翻开值更簿。"}, "act2")
        done = self.wait_status(sid2, ("error", "waiting_player"), timeout=10)
        self.assertEqual(done["status"], "error")
        self.assertIn("角色决策校验失败", done["error"])
        self.assertEqual(done["worldTick"], 0)
        evs2 = self.events(sid2)
        self.assertEqual(evs2[-1]["type"], "runtime.error")
        self.assertEqual(evs2[-1]["payload"]["code"], "model_error")
        self.assertEqual(len([e for e in evs2 if e["type"] == "beat.narration"]), 0)
        calls2 = self.calls(sid2)
        self.assertEqual([c["role"] for c in calls2], ["character", "character"])
        wait_until(lambda: any(m.get("type") == "runtime.status" and m["payload"]["status"] == "error" for m in col.transients()), timeout=3, message="runtime.status error via SSE")
        # resume clears the error and retries the same pending beat with a fresh per-beat call budget
        StageMockHandler.reset()
        self.submit(sid2, "resume", {}, "resume2")
        self.wait_status(sid2, "waiting_player", timeout=10)
        self.assertEqual(self.session(sid2)["worldTick"], 1)
        self.assertEqual(len([e for e in self.events(sid2) if e["type"] == "beat.narration"]), 1)

    def test_06_narrator_failure_and_call_cap(self):
        self.configure(runtime={"maxAutoBeats": 1, "maxCallsPerBeat": 4, "decisionRetries": 1})
        StageMockHandler.reset(narrator_error=True)
        s = self.create(title="旁白失败")
        sid = s["id"]
        col = self.collector(sid)
        self.submit(sid, "player.act", {"content": "我抬头看她。"}, "a")
        done = self.wait_status(sid, ("error", "waiting_player"), timeout=10)
        self.assertEqual(done["status"], "error")
        self.assertIn("上游", done["error"])
        self.assertEqual(done["worldTick"], 0)
        evs = self.events(sid)
        self.assertEqual([e["type"] for e in evs], ["scene.open", "player.action", "runtime.error"])
        self.assertEqual(evs[-1]["payload"]["code"], "model_error")
        self.assertIsNone(self.presence(sid)["draft"])
        calls = self.calls(sid)
        self.assertEqual([(c["role"], c["status"]) for c in calls], [("character", "ok"), ("narrator", "error")])
        self.assertIn("500", calls[1]["error"] or "")
        cancelled = [m for m in col.transients("beat.end") if m["payload"].get("cancelled")]
        self.assertTrue(cancelled)
        # resume with healthy narrator completes the beat
        StageMockHandler.reset()
        self.submit(sid, "resume", {}, "r")
        self.wait_status(sid, "waiting_player", timeout=10)
        self.assertEqual(self.session(sid)["worldTick"], 1)
        # per-beat call cap: a retry plus decision consumes both allowed calls, narrator is never started
        self.configure(runtime={"maxAutoBeats": 1, "maxCallsPerBeat": 2, "decisionRetries": 1})
        StageMockHandler.reset(decisions=["bad one", json.dumps({"intent": "act", "action": "合上值更簿", "emotion": "calm"}, ensure_ascii=False)])
        s2 = self.create(title="调用次数上限")
        sid2 = s2["id"]
        self.submit(sid2, "player.act", {"content": "我沉默。"}, "a2")
        done2 = self.wait_status(sid2, ("error", "waiting_player"), timeout=10)
        self.assertEqual(done2["status"], "error")
        self.assertIn("模型调用次数已达硬上限", done2["error"])
        calls2 = self.calls(sid2)
        self.assertEqual(len(calls2), 2)
        self.assertEqual([c["role"] for c in calls2], ["character", "character"])
        self.assertEqual(len([e for e in self.events(sid2) if e["type"] == "beat.narration"]), 0)
        self.assertEqual(self.session(sid2)["worldTick"], 0)

    def test_07_budget_hard_limits(self):
        # max beats per session
        self.configure(runtime={"maxAutoBeats": 5, "maxBeatsPerSession": 1, "maxTokensPerSession": 200000})
        StageMockHandler.reset()
        s = self.create(title="拍数硬上限")
        sid = s["id"]
        self.submit(sid, "player.act", {"content": "我开始记录。"}, "a")
        done = self.wait_status(sid, ("exhausted", "error"), timeout=10)
        self.assertEqual(done["status"], "exhausted")
        self.assertIn("自主拍数硬上限", done["error"])
        self.assertEqual(done["worldTick"], 1)
        evs = self.events(sid)
        self.assertEqual(evs[-1]["type"], "runtime.error")
        self.assertEqual(evs[-1]["payload"]["code"], "budget_max_beats")
        self.assertEqual(len(self.calls(sid)), 2)
        # resume after exhaustion is rejected and must not dispatch more model calls
        self.submit(sid, "resume", {}, "r")
        wait_until(lambda: self.commands(sid)[-1]["status"] == "error", timeout=3, message="resume command should be rejected")
        self.assertIn("上限", self.commands(sid)[-1]["error"])
        self.assertEqual(self.session(sid)["status"], "exhausted")
        self.assertEqual(len(self.calls(sid)), 2)
        # token budget: one beat may finish, the next beat must never start a model call
        self.configure(runtime={"maxAutoBeats": 5, "maxBeatsPerSession": 50, "maxTokensPerSession": 100})
        StageMockHandler.reset()
        s2 = self.create(title="token 硬上限")
        sid2 = s2["id"]
        self.submit(sid2, "player.act", {"content": "我望向窗外。"}, "a2")
        done2 = self.wait_status(sid2, ("exhausted", "error"), timeout=10)
        self.assertEqual(done2["status"], "exhausted")
        self.assertIn("token 预算硬上限", done2["error"])
        self.assertEqual(done2["worldTick"], 1)
        calls2 = self.calls(sid2)
        self.assertEqual(len(calls2), 2)
        self.assertEqual(sum(c["totalTokens"] for c in calls2), 190)
        evs2 = self.events(sid2)
        self.assertEqual(evs2[-1]["payload"]["code"], "budget_max_tokens")
        self.assertEqual(len([e for e in evs2 if e["type"] == "beat.narration"]), 1)

    def test_08_pause_resume_interject_skip_and_replay(self):
        self.configure(runtime={"maxAutoBeats": 2, "maxCallsPerBeat": 4, "decisionRetries": 1})
        # --- pause during narrator streaming: draft dropped, partial text never canon ---
        StageMockHandler.reset(chunks=SLOW_NARRATION, delay=0.09)
        s = self.create(title="暂停与继续")
        sid = s["id"]
        col = self.collector(sid)
        self.submit(sid, "player.act", {"content": "我把手放在信封上。"}, "act")
        wait_until(lambda: (self.presence(sid).get("draft") or {}).get("text"), timeout=5, message="streaming draft should be visible")
        draft_beat = self.presence(sid)["draft"]["beatId"]
        self.assertTrue(any(m["payload"]["beatId"] == draft_beat for m in col.transients("beat.delta")))
        self.submit(sid, "pause", {}, "pause1")
        paused = self.wait_status(sid, "paused", timeout=5)
        self.assertEqual(paused["worldTick"], 0)
        self.assertIsNone(self.presence(sid)["draft"])
        wait_until(lambda: any(m["payload"].get("beatId") == draft_beat and m["payload"].get("cancelled") for m in col.transients("beat.end")), timeout=3, message="cancelled beat.end")
        evs_paused = self.events(sid)
        self.assertEqual([e["type"] for e in evs_paused], ["scene.open", "player.action", "runtime.paused"])
        self.assertEqual(len([e for e in evs_paused if e["type"] == "beat.narration" and e["payload"]["beatId"] == draft_beat]), 0)
        wait_until(lambda: any(c["role"] == "narrator" and c["status"] == "cancelled" for c in self.calls(sid)), timeout=3, message="cancelled narrator ledger")
        self.assertEqual(self.session(sid)["status"], "paused")
        # replay of log while paused is pure and does not resume generation
        n_before = len(StageMockHandler.requests)
        _ = self.events(sid, 0)
        time.sleep(0.15)
        self.assertEqual(self.session(sid)["status"], "paused")
        self.assertEqual(len(StageMockHandler.requests), n_before)
        # resume produces fresh complete beats (fast mock now)
        StageMockHandler.reset()
        self.submit(sid, "resume", {}, "resume1")
        done = self.wait_status(sid, "waiting_player", timeout=10)
        self.assertEqual(done["worldTick"], 2)
        evs = self.events(sid)
        self.assertTrue(any(e["type"] == "runtime.resumed" for e in evs))
        self.assertEqual(len([e for e in evs if e["type"] == "beat.narration"]), 2)
        # --- interject while streaming: current draft invalidated, player action ordered after committed events ---
        StageMockHandler.reset(chunks=SLOW_NARRATION, delay=0.09)
        s2 = self.create(title="插话打断")
        sid2 = s2["id"]
        col2 = self.collector(sid2)
        self.submit(sid2, "player.act", {"content": "我先开口。"}, "first")
        wait_until(lambda: (self.presence(sid2).get("draft") or {}).get("text"), timeout=5, message="draft before interject")
        first_beat = self.presence(sid2)["draft"]["beatId"]
        self.submit(sid2, "player.interject", {"content": "我按住信封：先别说了。"}, "interject1")
        # fast normal mock for the beats that follow the interjection
        StageMockHandler.narration_chunks = list(DEFAULT_NARRATION)
        StageMockHandler.narration_delay = 0.0
        done2 = self.wait_status(sid2, "waiting_player", timeout=10)
        self.assertEqual(done2["worldTick"], 2)
        evs2 = self.events(sid2)
        players = [e for e in evs2 if e["type"] == "player.action"]
        self.assertEqual(len(players), 2)
        self.assertEqual(players[0]["payload"]["content"], "我先开口。")
        self.assertTrue(players[1]["payload"]["interject"])
        self.assertEqual(players[1]["payload"]["content"], "我按住信封：先别说了。")
        self.assertLess(players[0]["seq"], players[1]["seq"])
        narrs2 = [e for e in evs2 if e["type"] == "beat.narration"]
        self.assertEqual(len(narrs2), 2)
        self.assertTrue(all(e["payload"]["beatId"] != first_beat for e in narrs2))
        self.assertEqual([n["worldTick"] for n in narrs2], [1, 2])
        self.assertTrue(any(m["payload"].get("beatId") == first_beat and m["payload"].get("cancelled") and m["payload"].get("reason") == "interject" for m in col2.transients("beat.end")))
        calls2 = self.calls(sid2)
        self.assertTrue(any(c["role"] == "narrator" and c["status"] == "cancelled" for c in calls2))
        # --- skip during streaming: beat abandoned, waiting_player, tick unchanged ---
        StageMockHandler.reset(chunks=SLOW_NARRATION, delay=0.09)
        s3 = self.create(title="跳过本拍")
        sid3 = s3["id"]
        col3 = self.collector(sid3)
        self.submit(sid3, "player.act", {"content": "我看了一眼钟楼。"}, "skip-act")
        wait_until(lambda: (self.presence(sid3).get("draft") or {}).get("text"), timeout=5, message="draft before skip")
        skipped_beat = self.presence(sid3)["draft"]["beatId"]
        self.submit(sid3, "skip", {}, "skip1")
        done3 = self.wait_status(sid3, "waiting_player", timeout=5)
        self.assertEqual(done3["worldTick"], 0)
        self.assertEqual(self.session(sid3)["status"], "waiting_player")
        evs3 = self.events(sid3)
        self.assertEqual([e["type"] for e in evs3], ["scene.open", "player.action", "runtime.interrupted"])
        self.assertEqual(evs3[-1]["payload"]["reason"], "skip")
        self.assertEqual(len([e for e in evs3 if e["type"] == "beat.narration"]), 0)
        self.assertTrue(any(m["payload"].get("beatId") == skipped_beat and m["payload"].get("cancelled") and m["payload"].get("reason") == "skipped" for m in col3.transients("beat.end")))
        # after skipping, resume continues normally and observation still works on the same log
        StageMockHandler.reset()
        StageMockHandler.default_index = 0
        self.submit(sid3, "resume", {}, "after-skip")
        done3b = self.wait_status(sid3, "waiting_player", timeout=10)
        self.assertEqual(done3b["worldTick"], 2)

    def test_09_settings_toggle_pauses_active_and_blocks_new_sessions(self):
        self.configure(runtime={"maxAutoBeats": 3}, enabled=True)
        StageMockHandler.reset(chunks=SLOW_NARRATION, delay=0.07)
        s = self.create(title="设置开关暂停")
        sid = s["id"]
        col = self.collector(sid)
        self.submit(sid, "player.act", {"content": "我推门而入。"}, "a")
        wait_until(lambda: (self.presence(sid).get("draft") or {}).get("text"), timeout=5, message="draft before disabling stage")
        root = self.api("GET", "/api/settings")
        stage = copy.deepcopy(root["stage"])
        stage["enabled"] = False
        saved = self.api("PATCH", "/api/settings", {"stage": stage})
        self.assertFalse(saved["stage"]["enabled"])
        paused = self.wait_status(sid, "paused", timeout=5)
        self.assertEqual(paused["worldTick"], 0)
        self.assertIsNone(self.presence(sid)["draft"])
        self.assertIn(sid, [x["id"] for x in self.api("GET", "/api/stage/sessions")["items"]], "toggling off must not delete sessions")
        self.assertTrue(any(e["type"] == "runtime.paused" and e["payload"].get("by") == "settings" for e in self.events(sid)))
        status, obj = self.call("POST", "/api/stage/sessions", {"characterIds": [self.char1["id"]], "title": "关闭时新建"})
        self.assertEqual(status, 400)
        self.assertIn("未开启", obj["error"])
        # classic chat remains usable with its own provider while stage mode is off
        classic = self.api("GET", "/api/sessions")["items"]
        self.assertIsInstance(classic, list)
        # re-enable: session stays paused until user resumes
        self.configure(runtime={"maxAutoBeats": 3}, enabled=True)
        self.assertEqual(self.session(sid)["status"], "paused")
        StageMockHandler.reset()
        self.submit(sid, "resume", {}, "resume-after-enable")
        done = self.wait_status(sid, "waiting_player", timeout=12)
        self.assertGreaterEqual(done["worldTick"], 1)
        wait_until(lambda: any(e["type"] == "beat.narration" for e in self.events(sid)), timeout=3)

    def test_10_missing_provider_route_errors_cleanly(self):
        self.configure(runtime={"maxAutoBeats": 1}, routes={"character": {"providerId": "conn-missing-xyz"}})
        StageMockHandler.reset()
        s = self.create(title="路由缺失")
        sid = s["id"]
        self.submit(sid, "player.act", {"content": "我等待回应。"}, "a")
        done = self.wait_status(sid, ("error", "waiting_player"), timeout=8)
        self.assertEqual(done["status"], "error")
        self.assertIn("尚未绑定可用的对话配置", done["error"])
        self.assertEqual(done["worldTick"], 0)
        evs = self.events(sid)
        self.assertEqual([e["type"] for e in evs], ["scene.open", "player.action", "runtime.error"])
        calls = self.calls(sid)
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0]["status"], "error")
        self.assertIsNone(calls[0]["providerId"])
        self.assertEqual(StageMockHandler.requests, [])


    def test_11_card_fields_embedded_worldbook_and_extraction_overrides(self):
        StageMockHandler.reset()
        self.configure(runtime={"maxAutoBeats": 1})
        rich = self.api("POST", "/api/characters", {
            "id": "stage-rich-card", "name": "苏槿", "author": "内置书测试", "version": "v2",
            "description": "档案修复师，指腹有薄茧。", "personality": "谨慎，不轻易许诺。", "scenario": "钟楼停摆后的清晨。",
            "systemPrompt": "保持克制的叙述依旧。", "postHistoryInstructions": "每次回复以一个细小动作收尾。",
            "mesExample": "<START>\n{{user}}: 这页还能修好吗？\n{{char}}: 要看纸愿不愿意。", "firstMes": "你终于来了。",
            "alternateGreetings": ["备选开场白正文不应默认出现", "第二条备选开场"], "creatorNotes": "作者私密备注不应默认出现",
            "tags": ["修复师", "旧港"], "glyph": "槿", "tone": "paper",
        })
        rid = rich["id"]
        embedded = self.api("POST", "/api/books", {"name": "苏槿 · 内嵌世界书", "scopeKey": "character", "linkedCharId": rid, "entries": [
            {"title": "常驻馆规", "enabled": True, "strategy": "常驻", "keywords": [], "content": "档案馆的铜灯永不熄灭。", "position": "角色定义前", "order": 10},
            {"title": "铜钥匙", "enabled": True, "strategy": "关键词", "keywords": ["铜钥匙", "门锁"], "content": "铜钥匙能打开地下阅览室的门锁。", "position": "角色定义后", "order": 20},
            {"title": "不会命中的条目", "enabled": True, "strategy": "关键词", "keywords": ["银河飞船"], "content": "不应出现的飞船设定。", "position": "角色定义后", "order": 30},
            {"title": "概率为零", "enabled": True, "strategy": "常驻", "probability": 0, "content": "概率为零不应进入快照。", "position": "角色定义后", "order": 40},
        ]})
        linked = self.api("POST", "/api/books", {"name": "苏槿外传补充", "scopeKey": "character", "linkedCharId": rid, "entries": [
            {"title": "腕上旧伤", "enabled": True, "strategy": "常驻", "content": "外传补充：她的左手腕有一道旧伤。", "position": "角色定义后", "order": 10},
        ]})
        glob = self.api("POST", "/api/books", {"name": "旧港全局设定", "scopeKey": "global", "entries": [
            {"title": "潮汐规律", "enabled": True, "strategy": "常驻", "content": "旧港的潮汐在午夜退去。", "position": "角色定义前", "order": 5},
            {"title": "全局关键词条目", "enabled": True, "strategy": "关键词", "keywords": ["雾号"], "content": "雾号只在能见度低于十米时响起。", "position": "角色定义前", "order": 6},
        ]})
        s = self.create(title="角色卡抓取默认", chars=[rid], overrides={"runtime": {"maxAutoBeats": 1}})
        sid = s["id"]
        cfg = s["config"]
        self.assertEqual(cfg["roleRoutes"]["character"], {"configId": cfg["resolvedRoutes"]["character"]["configId"]})
        self.assertEqual(cfg["resolvedRoutes"]["character"]["presetId"], self.preset_char["id"])
        self.assertEqual(cfg["resolvedRoutes"]["character"]["providerId"], self.provider["id"])
        self.assertEqual(cfg["resolvedRoutes"]["character"]["temperature"], 0.65)
        cast = cfg["cast"][0]
        self.assertEqual(cast["alternateGreetings"], ["备选开场白正文不应默认出现", "第二条备选开场"])
        self.assertEqual(cast["creatorNotes"], "作者私密备注不应默认出现")
        self.assertIn(embedded["id"], cast["linkedBookIds"])
        self.assertIn(linked["id"], cast["linkedBookIds"])
        self.assertNotIn(glob["id"], cast["linkedBookIds"])
        by_title = {e["title"]: e for e in cfg["lore"]}
        self.assertEqual(by_title["常驻馆规"]["source"], "embedded")
        self.assertEqual(by_title["常驻馆规"]["ownerCharacterId"], rid)
        self.assertEqual(by_title["铜钥匙"]["strategy"], "关键词")
        self.assertEqual(by_title["铜钥匙"]["position"], "角色定义后")
        self.assertEqual(by_title["腕上旧伤"]["source"], "linked")
        self.assertEqual(by_title["潮汐规律"]["source"], "global")
        self.assertIn("全局关键词条目", by_title)
        self.assertNotIn("概率为零", by_title)
        self.assertNotIn("被禁用的条目", by_title)
        # --- default extraction: all main fields, default-off alternates/creator notes, triggered lore ---
        self.submit(sid, "player.act", {"content": "我环顾四周，雨还在下。"}, "rich-act")
        self.wait_status(sid, "waiting_player", timeout=10)
        posts = [r for r in StageMockHandler.requests if r.get("method") == "POST"]
        self.assertEqual([r["role"] for r in posts], ["character", "narrator"])
        char_sys = posts[0]["payload"]["messages"][0]["content"]
        self.assertIn("角色卡系统设定：保持克制的叙述依旧。", char_sys)
        self.assertIn("角色描述：档案修复师，指腹有薄茧。", char_sys)
        self.assertIn("性格：谨慎，不轻易许诺。", char_sys)
        self.assertIn("角色处境：钟楼停摆后的清晨。", char_sys)
        self.assertIn("角色卡历史后指令（必须遵守）：每次回复以一个细小动作收尾。", char_sys)
        self.assertIn("对话示例（仅作语气与表演参考）：<START>", char_sys)
        self.assertIn("角色开场白（语气参考）：你终于来了。", char_sys)
        self.assertIn("角色标签：修复师、旧港", char_sys)
        self.assertNotIn("备选开场白正文不应默认出现", char_sys)
        self.assertNotIn("作者私密备注不应默认出现", char_sys)
        self.assertIn("档案馆的铜灯永不熄灭。", char_sys)
        self.assertIn("外传补充：她的左手腕有一道旧伤。", char_sys)
        self.assertIn("旧港的潮汐在午夜退去。", char_sys)
        self.assertIn("【内置世界书 · 苏槿 · 内嵌世界书 · 常驻馆规】", char_sys)
        self.assertNotIn("铜钥匙能打开地下阅览室的门锁。", char_sys)
        self.assertNotIn("不应出现的飞船设定。", char_sys)
        self.assertNotIn("雾号只在能见度低于十米时响起。", char_sys)
        narr_sys = posts[1]["payload"]["messages"][0]["content"]
        self.assertIn("角色卡历史后指令（必须遵守）：每次回复以一个细小动作收尾。", narr_sys)
        self.assertIn("角色描述：档案修复师，指腹有薄茧。", narr_sys)
        self.assertIn("【内置世界书 · 苏槿 · 内嵌世界书 · 常驻馆规】", narr_sys)
        self.assertIn("旧港的潮汐在午夜退去。", narr_sys)
        self.assertNotIn("作者私密备注不应默认出现", narr_sys)
        # preset params actually reach the upstream for both roles
        self.assertAlmostEqual(posts[0]["payload"]["temperature"], 0.65)
        self.assertEqual(posts[0]["payload"]["max_tokens"], 600)
        self.assertAlmostEqual(posts[1]["payload"]["temperature"], 0.8)
        self.assertEqual(posts[1]["payload"]["max_tokens"], 480)
        # --- per-session override: only alternates + creator notes, trigger lore by player keywords ---
        StageMockHandler.reset()
        s2 = self.create(title="角色卡抓取覆盖", chars=[rid], overrides={"runtime": {"maxAutoBeats": 1}, "performance": {
            "characterFields": {"alternateGreetings": True, "creatorNotes": True, "description": False, "personality": False, "scenario": False, "systemPrompt": False, "postHistoryInstructions": False, "mesExample": False, "firstMes": False, "tags": False},
            "lore": {"triggerMode": "triggered", "scanRecentEvents": 8},
        }})
        sid2 = s2["id"]
        self.assertEqual(s2["config"]["performance"]["characterFields"]["description"], False)
        self.assertEqual(s2["config"]["performance"]["characterFields"]["alternateGreetings"], True)
        self.submit(sid2, "player.act", {"content": "我拿起铜钥匙，走向地下阅览室的门锁。"}, "rich-key-act")
        self.wait_status(sid2, "waiting_player", timeout=10)
        posts2 = [r for r in StageMockHandler.requests if r.get("method") == "POST"]
        char_sys2 = posts2[0]["payload"]["messages"][0]["content"]
        self.assertIn("备选开场白（语气参考）：备选开场白正文不应默认出现 ／ 第二条备选开场", char_sys2)
        self.assertIn("创作者备注（演出参考）：作者私密备注不应默认出现", char_sys2)
        self.assertNotIn("角色描述：档案修复师", char_sys2)
        self.assertNotIn("角色卡系统设定：", char_sys2)
        self.assertNotIn("角色卡历史后指令", char_sys2)
        self.assertIn("铜钥匙能打开地下阅览室的门锁。", char_sys2)
        self.assertIn("【内置世界书 · 苏槿 · 内嵌世界书 · 铜钥匙】", char_sys2)
        self.assertIn("档案馆的铜灯永不熄灭。", char_sys2)
        self.assertNotIn("不应出现的飞船设定。", char_sys2)
        # --- scope filters snapshot only requested worldbook sources ---
        s3 = self.create(title="只抓全局世界书", chars=[rid], overrides={"performance": {"lore": {"embeddedWorldbook": False, "linkedBooks": False, "globalBooks": True, "triggerMode": "all"}}})
        titles3 = [e["title"] for e in s3["config"]["lore"]]
        self.assertEqual(titles3, ["潮汐规律", "全局关键词条目"])
        self.assertTrue(all(e["source"] == "global" for e in s3["config"]["lore"]))
        s4 = self.create(title="关闭世界书抓取", chars=[rid], overrides={"performance": {"lore": {"enabled": False}}})
        self.assertEqual(s4["config"]["lore"], [])

    def test_12_missing_preset_route_errors_cleanly(self):
        StageMockHandler.reset()
        self.configure(runtime={"maxAutoBeats": 1}, routes={"narrator": {"presetId": "preset-missing-xyz"}})
        s = self.create(title="预设缺失")
        sid = s["id"]
        self.assertNotIn("narrator", s["config"].get("resolvedRoutes") or {})
        self.submit(sid, "player.act", {"content": "我等待回应。"}, "a")
        done = self.wait_status(sid, ("error", "waiting_player"), timeout=8)
        self.assertEqual(done["status"], "error")
        self.assertIn("尚未绑定可用的对话配置", done["error"])
        self.assertEqual(done["worldTick"], 0)
        calls = self.calls(sid)
        self.assertEqual([c["status"] for c in calls], ["ok", "error"])
        self.assertEqual(calls[1]["role"], "narrator")
        self.assertIsNone(calls[1]["providerId"])
        self.assertIsNone((self.events(sid))[-1]["payload"].get("presetId"))


class StageRecoveryAndResetTests(unittest.TestCase):
    def _make_repo(self, d):
        repo = Repo(d)
        repo.init()
        provider = repo.create_provider({"name": "恢复模拟上游", "template": "openai-compatible", "baseUrl": f"http://127.0.0.1:{StageRecoveryAndResetTests.uport}/v1", "apiKey": "sk-recover", "model": "default", "timeout": 20})
        char = repo.create_character({"id": "recover-char", "name": "沈知微", "description": "旧港档案馆夜班管理员。", "personality": "冷静", "scenario": "雨夜。", "systemPrompt": "克制叙述。"})
        stage = normalize_stage_config(repo.get_settings().get("stage"))
        stage["enabled"] = True
        preset = repo.create_preset({"name": "恢复测试预设", "mode": "Chat Completion", "isDefault": True, "params": {"temperature": 0.7, "top_p": 0.9, "max_tokens": 512, "stream": True}, "prompts": []})
        for role in ("director", "world", "character", "narrator"):
            stage["roleRoutes"][role] = {"providerId": provider["id"], "presetId": preset["id"]}
        stage["runtime"].update({"maxAutoBeats": 2, "maxCallsPerBeat": 4, "maxBeatsPerSession": 50, "maxTokensPerSession": 200000})
        repo.save_settings({"stage": stage})
        return repo, char

    @classmethod
    def setUpClass(cls):
        StageMockHandler.reset()
        cls.upstream = ThreadingHTTPServer(("127.0.0.1", 0), StageMockHandler)
        cls.upstream.daemon_threads = True
        cls.uport = cls.upstream.server_address[1]
        cls.thread = threading.Thread(target=cls.upstream.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.upstream.shutdown()
        cls.upstream.server_close()

    def test_restart_mid_beat_marks_interrupted_and_resume_completes(self):
        d = tempfile.mkdtemp(prefix="itavern-stage-recover-")
        service = None
        service2 = None
        try:
            StageMockHandler.reset(chunks=SLOW_NARRATION, delay=0.09)
            repo, char = self._make_repo(d)
            service = StageService(repo)
            service.recover_on_startup()
            s = service.create_session({"characterIds": [char["id"]], "title": "崩溃恢复", "configOverrides": {"runtime": {"maxAutoBeats": 1}}})
            sid = s["id"]
            ack = service.submit_command(sid, "player.act", {"content": "我把信放回柜台。"}, "crash-act")
            self.assertTrue(ack["accepted"])
            wait_until(lambda: (service.hub.get_presence(sid).get("draft") or {}).get("text"), timeout=5, message="draft before crash")
            crashed_beat = service.hub.get_presence(sid)["draft"]["beatId"]
            # Simulate a process stop while the narrator call is in flight (no graceful pause committed).
            service.shutdown()
            service = None
            raw = sqlite3.connect(str(repo.db_path))
            raw.execute("UPDATE stage_sessions SET status='running' WHERE id=?", (sid,))
            raw.commit()
            raw.close()
            StageMockHandler.reset()
            repo2 = Repo(d)
            service2 = StageService(repo2)
            recovered = service2.recover_on_startup()
            self.assertEqual(recovered, 1)
            row = service2.get_session(sid)
            self.assertEqual(row["status"], "paused")
            self.assertIn("服务重启中断", row["error"])
            self.assertEqual(row["worldTick"], 0)
            evs = service2.store.get_events(sid)["events"]
            self.assertEqual(evs[-1]["type"], "runtime.interrupted")
            self.assertEqual(evs[-1]["payload"]["reason"], "server_restart")
            self.assertFalse(any(e["type"] == "beat.narration" and e["payload"]["beatId"] == crashed_beat for e in evs))
            self.assertTrue(any(c["role"] == "narrator" and c["status"] == "cancelled" for c in service2.get_calls(sid)))
            self.assertEqual(service2.recover_on_startup(), 0, "recovery must be idempotent")
            # resume completes a fresh beat after restart
            ack2 = service2.submit_command(sid, "resume", {}, "after-crash-resume")
            self.assertTrue(ack2["accepted"])
            wait_until(lambda: service2.get_session(sid)["status"] == "waiting_player", timeout=10, message="resume after recovery")
            final = service2.get_session(sid)
            self.assertEqual(final["worldTick"], 1)
            self.assertEqual(len([e for e in service2.store.get_events(sid)["events"] if e["type"] == "beat.narration"]), 1)
            final_calls = service2.get_calls(sid)
            self.assertEqual(len(final_calls), 4)
            self.assertEqual(Counter((c["role"], c["status"]) for c in final_calls), Counter({("character", "ok"): 2, ("narrator", "ok"): 1, ("narrator", "cancelled"): 1}))
        finally:
            for svc in (service, service2):
                if svc:
                    try:
                        svc.shutdown()
                    except Exception:
                        pass
            shutil.rmtree(d, ignore_errors=True)

    def test_reset_all_clears_stage_and_classic_and_restores_defaults(self):
        d = tempfile.mkdtemp(prefix="itavern-stage-reset-")
        service = None
        try:
            StageMockHandler.reset()
            repo, char = self._make_repo(d)
            repo.create_session({"charId": char["id"], "title": "经典会话不应串到演出"})
            service = StageService(repo)
            service.recover_on_startup()
            s = service.create_session({"characterIds": [char["id"]], "title": "将被重置"})
            service.reset_all()
            self.assertEqual(service.list_sessions(), [])
            self.assertEqual(repo.list_characters(), [])
            self.assertEqual(repo.list_sessions(), [])
            self.assertEqual(repo.get_settings()["stage"]["enabled"], False)
            with sqlite3.connect(str(repo.db_path)) as conn:
                for table in ("stage_sessions", "stage_events", "stage_snapshots", "stage_model_calls", "stage_commands", "stage_character_states", "stage_memories", "sessions", "messages"):
                    self.assertEqual(conn.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0], 0, table)
        finally:
            if service:
                try:
                    service.shutdown()
                except Exception:
                    pass
            shutil.rmtree(d, ignore_errors=True)


if __name__ == "__main__":
    unittest.main()
