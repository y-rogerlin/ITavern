"""Phase 2.5 world-show runtime integration: parallel multi-model proposals, director cadence, narrator facts-only, provenance, budgets, controls."""
from __future__ import annotations

import asyncio
import copy
import json
import re
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from backend.database.repo import Repo
from backend.stage.contracts import normalize_stage_config
from backend.stage.service import StageService
from backend.stage.show import PROMPT_VERSION_CHARACTER, PROMPT_VERSION_DIRECTOR, PROMPT_VERSION_NARRATOR
from backend.stage.store import StageStore
from backend.stage.world import world_digest


def wait_until(pred, timeout=8.0, interval=0.02, message="condition not met"):
    deadline = time.time() + timeout; last = None
    while time.time() < deadline:
        try:
            last = pred()
            if last: return last
        except Exception as exc:
            last = exc
        time.sleep(interval)
    raise AssertionError(f"{message} (last={last!r})")


class ShowMockHandler(BaseHTTPRequestHandler):
    lock = threading.Lock()
    requests: list[dict] = []
    defaults: dict[str, dict] = {}
    outputs: dict[str, list] = {}
    director_outputs: list = []
    narration_chunks: list[str] = []
    narrator_failures = 0
    narrator_delay = 0.0
    actor_delay = 0.0
    active_actors = 0
    max_active_actors = 0
    usage = {"prompt_tokens": 30, "completion_tokens": 10, "total_tokens": 40}
    usage_narr = {"prompt_tokens": 100, "completion_tokens": 50, "total_tokens": 150}
    usage_dir = {"prompt_tokens": 40, "completion_tokens": 10, "total_tokens": 50}

    @classmethod
    def reset(cls, *, defaults=None, outputs=None, director=None, chunks=None, narrator_failures=0, narrator_delay=0.0, actor_delay=0.0, usage=None, usage_narr=None):
        with cls.lock:
            cls.requests = []; cls.defaults = dict(defaults or {}); cls.outputs = {k: list(v) for k, v in (outputs or {}).items()}
            cls.director_outputs = list(director or []); cls.narration_chunks = list(chunks or ["雨声里，甲抬眼看向门口。", "「你来了。」"]); cls.narrator_failures = int(narrator_failures)
            cls.narrator_delay = float(narrator_delay); cls.actor_delay = float(actor_delay); cls.active_actors = 0; cls.max_active_actors = 0
            cls.usage = dict(usage or {"prompt_tokens": 30, "completion_tokens": 10, "total_tokens": 40})
            cls.usage_narr = dict(usage_narr or {"prompt_tokens": 100, "completion_tokens": 50, "total_tokens": 150})

    def log_message(self, fmt, *args):
        pass

    def _send_json(self, status, obj):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status); self.send_header("Content-Type", "application/json; charset=utf-8"); self.send_header("Content-Length", str(len(body))); self.end_headers()
        try: self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError, OSError): pass

    def do_GET(self):
        self._send_json(200, {"data": [{"id": "mock-chat"}]})

    def do_POST(self):
        n = int(self.headers.get("Content-Length") or 0)
        payload = json.loads(self.rfile.read(n).decode("utf-8") or "{}") if n else {}
        msgs = payload.get("messages") or []
        system = str((msgs[0] if msgs else {}).get("content") or "")
        marker = re.search(r"\[ITAVERN_STAGE_ROLE=(\w+)\]", system)
        role = marker.group(1) if marker else "unknown"
        actor = ""
        if role in ("character", "director", "narrator"):
            m = re.search(r"^角色：.*（([A-Za-z0-9_.\-]+)）$", system, re.M)
            if m: actor = m.group(1)
        with self.lock:
            ShowMockHandler.requests.append({"role": role, "actor": actor, "payload": payload, "time": time.time()})
        if role == "character":
            with self.lock:
                ShowMockHandler.active_actors += 1
                ShowMockHandler.max_active_actors = max(ShowMockHandler.max_active_actors, ShowMockHandler.active_actors)
            try:
                if ShowMockHandler.actor_delay: time.sleep(ShowMockHandler.actor_delay)
                with self.lock:
                    queue = ShowMockHandler.outputs.get(actor) or []
                    item = queue.pop(0) if queue else ShowMockHandler.defaults.get(actor, {"intent": "observe", "action": "安静观察", "emotion": "calm"})
                if isinstance(item, tuple) and item and item[0] == "http":
                    self._send_json(int(item[1]), {"error": {"message": f"mock upstream {item[1]} for {actor}"}}); return
                if isinstance(item, dict) and item.get("__sleep"):
                    time.sleep(float(item["__sleep"]))
                content = item if isinstance(item, str) else json.dumps(item, ensure_ascii=False)
                self._send_json(200, {"choices": [{"message": {"role": "assistant", "content": content}}], "usage": ShowMockHandler.usage, "model": payload.get("model")})
            finally:
                with self.lock:
                    ShowMockHandler.active_actors -= 1
            return
        if role == "director":
            with self.lock:
                item = ShowMockHandler.director_outputs.pop(0) if ShowMockHandler.director_outputs else {"intervene": False}
            if isinstance(item, tuple) and item and item[0] == "http":
                self._send_json(int(item[1]), {"error": {"message": "mock director failure"}}); return
            content = item if isinstance(item, str) else json.dumps(item, ensure_ascii=False)
            self._send_json(200, {"choices": [{"message": {"role": "assistant", "content": content}}], "usage": ShowMockHandler.usage_dir, "model": payload.get("model")})
            return
        if role == "narrator":
            with self.lock:
                fail = ShowMockHandler.narrator_failures > 0
                if fail: ShowMockHandler.narrator_failures -= 1
            if fail:
                self._send_json(500, {"error": {"message": "mock narrator failure"}}); return
            chunks = list(ShowMockHandler.narration_chunks)
            if payload.get("stream"):
                self.send_response(200); self.send_header("Content-Type", "text/event-stream; charset=utf-8"); self.send_header("Cache-Control", "no-cache"); self.send_header("Connection", "close"); self.end_headers()
                try:
                    for piece in chunks:
                        with self.lock: delay = ShowMockHandler.narrator_delay
                        self.wfile.write(("data: " + json.dumps({"choices": [{"delta": {"content": piece}}]}, ensure_ascii=False) + "\n\n").encode("utf-8")); self.wfile.flush()
                        if delay: time.sleep(delay)
                    self.wfile.write(("data: " + json.dumps({"choices": [], "usage": ShowMockHandler.usage_narr}, ensure_ascii=False) + "\n\n").encode("utf-8")); self.wfile.write(b"data: [DONE]\n\n"); self.wfile.flush()
                except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
                    pass
                return
            self._send_json(200, {"choices": [{"message": {"role": "assistant", "content": "".join(chunks)}}], "usage": ShowMockHandler.usage_narr}); return
        self._send_json(400, {"error": {"message": f"unknown role {role}"}})


class StageShowRuntimeTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.upstream = ThreadingHTTPServer(("127.0.0.1", 0), ShowMockHandler)
        cls.upstream.daemon_threads = True
        cls.uport = cls.upstream.server_address[1]
        cls.uthread = threading.Thread(target=cls.upstream.serve_forever, daemon=True); cls.uthread.start()

    @classmethod
    def tearDownClass(cls):
        cls.upstream.shutdown(); cls.upstream.server_close(); cls.uthread.join(timeout=2)

    def setUp(self):
        ShowMockHandler.reset(defaults={
            "a": {"intent": "speak", "dialogue": "「你们听见雨声了吗？」", "emotion": "guarded", "action": "抬眼看向门口"},
            "b": {"intent": "act", "action": "把门闩轻轻放下", "emotion": "tense", "duration": 1},
            "c": {"intent": "observe", "action": "安静观察", "emotion": "calm"},
        })
        self._td = tempfile.TemporaryDirectory(); self.tempdir = self._td.name
        self.repo = Repo(self.tempdir); self.repo.init()
        self.provider = self.repo.create_provider({"name": "演出模拟", "template": "openai-compatible", "kind": "chat", "baseUrl": f"http://127.0.0.1:{self.uport}/v1", "apiKey": "sk-show-secret", "model": "mock-chat", "timeout": 15, "proxy": ""})
        self.preset = self.repo.create_preset({"name": "演出预设", "mode": "Chat Completion", "params": {"temperature": 0.55, "top_p": 0.9, "max_tokens": 300}, "prompts": []})
        self.cfg = self.repo.create_config({"name": "演出配置", "modelId": self.provider["id"], "presetId": self.preset["id"]})
        self.chars = {}
        for cid, name, desc in (("a", "甲", "守夜人，沉稳寡言。"), ("b", "乙", "性急的访客。"), ("c", "丙", "沉默的观察者。")):
            self.chars[cid] = self.repo.create_character({"id": cid, "name": name, "description": desc, "personality": "谨慎", "glyph": name, "tone": "paper"})
        self.service = StageService(self.repo)

    def tearDown(self):
        try: self.service.shutdown()
        except Exception: pass
        self._td.cleanup()

    def configure(self, runtime=None, director=False):
        s = self.repo.get_settings(); stage = normalize_stage_config(s.get("stage"))
        stage["enabled"] = True
        for role in ("director", "world", "character", "narrator"):
            stage["roleRoutes"][role] = {"configId": self.cfg["id"] if (role in ("character", "narrator") or director) else None}
        stage["runtime"].update({"autoPlay": True, "maxAutoBeats": 1, "tickIntervalSeconds": 0.2, "maxCallsPerBeat": 4, "decisionRetries": 1, "maxBeatsPerSession": 20, "maxTokensPerSession": 200000, "maxTokensPerBeat": 6000, "maxCharactersPerTick": 4, "directorEveryTicks": 4, "directorMaxInterventions": 10, "proposalTimeout": 10, "characterCooldownSeconds": 0, "globalMaxConcurrentCalls": 4})
        if runtime: stage["runtime"].update(runtime)
        self.repo.save_settings({"stage": stage})

    def create(self, chars=("a", "b"), *, title="世界演出", runtime=None, world=None, director=False, player=None, scene=None):
        self.configure(runtime=runtime, director=director)
        body = {"engine": "world", "characterIds": [self.chars[c]["id"] for c in chars], "title": title, "player": player or {"name": "旅人", "description": "推门而入的旅人。"}, "scene": scene or {"title": "第一幕 · 雨夜", "location": "旧港档案馆", "timeLabel": "第1日 20:00", "description": "雨夜，铜灯只照亮柜台。"}}
        if world: body["world"] = world
        return self.service.create_session(body)

    def events(self, sid):
        return self.service.get_events(sid, 0, 1000)["events"]

    def calls(self, sid):
        return list(reversed(self.service.get_calls(sid, 500)))

    def status(self, sid):
        return self.service.get_session(sid)["status"]

    def wait_done(self, sid, timeout=10):
        return wait_until(lambda: (lambda s: s if s["status"] in ("waiting_player", "error", "exhausted", "paused") else None)(self.service.get_session(sid)), timeout=timeout, message="show did not settle")

    def cmd(self, sid, type_, payload=None, cid=None):
        return self.service.submit_command(sid, type_, payload or {}, cid)

    # ---------- tests ----------
    def test_01_world_show_create_snapshots_provenance_and_hides_secrets(self):
        s = self.create(chars=("a", "b"))
        self.assertEqual(s["status"], "waiting_player")
        cfg = s["config"]; state = s["state"]
        self.assertEqual(cfg["engine"], "world"); self.assertEqual(cfg["runtime"]["engine"], "world")
        self.assertIsInstance(state["sim"], dict); self.assertEqual(state["sim"]["version"], 1)
        self.assertEqual(s["headSeq"], 1); self.assertEqual(s["worldTick"], 0)
        ev = self.events(s["id"]); self.assertEqual([e["type"] for e in ev], ["scene.open"]); self.assertEqual(ev[0]["stateVersion"], 1)
        for role, pv in (("character", PROMPT_VERSION_CHARACTER), ("narrator", PROMPT_VERSION_NARRATOR)):
            prov = cfg["provenance"][role]
            self.assertEqual(prov["configId"], self.cfg["id"]); self.assertEqual(prov["presetId"], self.preset["id"]); self.assertEqual(prov["model"], "mock-chat"); self.assertEqual(prov["promptVersion"], pv); self.assertEqual(prov["schemaVersion"], "proposal.v1")
            self.assertRegex(prov["configVersion"], r"^[0-9a-f]{20}$"); self.assertRegex(prov["presetVersion"], r"^[0-9a-f]{16}$")
            self.assertNotIn("apiKey", prov); self.assertNotIn("sk-show-secret", json.dumps(cfg, ensure_ascii=False))
            self.assertNotIn("apiKey", cfg["resolvedRoutes"][role]); self.assertEqual(cfg["resolvedRoutes"][role]["params"]["temperature"], 0.55)
        listed = self.service.list_sessions(); item = next(x for x in listed if x["id"] == s["id"])
        self.assertEqual(item["engine"], "world"); self.assertEqual([c["name"] for c in item["cast"]], ["甲", "乙"]); self.assertEqual(item["beatCount"], 0)
        self.assertEqual(self.service.get_world(s["id"])["clockLabel"], "第1日 20:00")

    def test_02_parallel_character_proposals_atomic_tick_narrator_facts_and_ledger(self):
        ShowMockHandler.reset(defaults={"a": {"intent": "speak", "dialogue": "「你们听见雨声了吗？」", "emotion": "guarded", "action": "抬眼看向门口", "tags": ["comfort"], "target": "b"}, "b": {"intent": "act", "action": "把门闩轻轻放下", "emotion": "tense", "duration": 1}}, director=[{"actors": ["a", "b"]}], chunks=["雨声里，甲抬眼看向门口。", "「你听见雨声了吗？」", "乙默默把门闩放下。"], actor_delay=0.12)
        s = self.create(chars=("a", "b"), director=True); sid = s["id"]
        q = self.service.hub.subscribe(sid)
        self.cmd(sid, "player.act", {"content": "我推门走进档案馆。"}, "cmd-1")
        done = self.wait_done(sid)
        self.assertEqual(done["status"], "waiting_player"); self.assertLessEqual(ShowMockHandler.max_active_actors, 2); self.assertEqual(ShowMockHandler.max_active_actors, 2, "both characters must be reasoned in parallel")
        evs = self.events(sid); types = [e["type"] for e in evs]
        self.assertEqual(types[0], "scene.open")
        tick1 = [e for e in evs if e["stateVersion"] == 2]
        self.assertIn("player.action", [e["type"] for e in tick1]); self.assertEqual(sum(1 for e in tick1 if e["type"] == "character.acted" and e["payload"]["characterId"] != "player"), 2)
        self.assertEqual(sorted(e["payload"]["characterId"] for e in tick1 if e["type"] == "character.acted" and e["payload"]["characterId"] != "player"), ["a", "b"])
        self.assertTrue(any(e["type"] == "character.acted" and e["payload"]["characterId"] == "player" and e["payload"]["action"] == "我推门走进档案馆。" for e in tick1))
        rel = [e for e in tick1 if e["type"] == "relationship.changed"]; self.assertTrue(any(e["payload"]["from"] == "a" and e["payload"]["to"] == "b" and e["payload"]["dimensions"].get("trust") == 1.0 for e in rel))
        narr = next(e for e in tick1 if e["type"] == "narrative.committed")
        self.assertEqual(narr["payload"]["text"], "雨声里，甲抬眼看向门口。「你听见雨声了吗？」乙默默把门闩放下。")
        self.assertEqual(narr["worldTick"], 0); self.assertFalse(narr["payload"]["fallback"])
        self.assertTrue(narr["payload"]["facts"]); facts = "\n".join(narr["payload"]["facts"]); self.assertIn("甲", facts); self.assertIn("乙", facts); self.assertIn("门闩", facts)
        self.assertNotIn("narrative.draft", types)
        # all domain facts precede narrative; time advance commits last in the same tick
        idx_n = next(i for i, e in enumerate(tick1) if e["type"] == "narrative.committed"); idx_t = next(i for i, e in enumerate(tick1) if e["type"] == "time.advanced")
        self.assertLess(max(i for i, e in enumerate(tick1) if e["type"] in ("character.acted", "character.moved", "relationship.changed")), idx_n); self.assertLess(idx_n, idx_t)
        self.assertEqual([e["seq"] for e in evs], list(range(1, len(evs) + 1)))
        done_state = done["state"]
        self.assertEqual(done_state["autoBeats"], 1); self.assertEqual(done_state["beatCount"], 1); self.assertEqual(done["worldTick"], 1)
        acted_ticks = [e["worldTick"] for e in tick1 if e["type"] in ("character.acted", "narrative.committed")]
        self.assertGreaterEqual(len(acted_ticks), 3); self.assertTrue(all(t == 0 for t in acted_ticks))
        # ledger: both characters and narrator recorded, with version provenance and request params from preset>model
        calls = self.calls(sid); chars_calls = [c for c in calls if c["role"] == "character"]; narr_calls = [c for c in calls if c["role"] == "narrator"]
        self.assertEqual(sorted(c["actorId"] for c in chars_calls), ["a", "b"]); self.assertEqual(len(narr_calls), 1); self.assertEqual(narr_calls[0]["status"], "ok")
        for c in calls:
            self.assertEqual(c["configId"], self.cfg["id"]); self.assertEqual(c["configVersion"], s["config"]["provenance"][c["role"]]["configVersion"]); self.assertEqual(c["presetVersion"], s["config"]["provenance"][c["role"]]["presetVersion"]); self.assertEqual(c["schemaVersion"], "proposal.v1"); self.assertEqual(c["model"], "mock-chat")
        self.assertEqual(narr["payload"]["provenance"]["configId"], self.cfg["id"]); self.assertEqual(narr["payload"]["provenance"]["promptVersion"], PROMPT_VERSION_NARRATOR)
        # prompts: each actor gets own perspective, no other actor's private decision; narrator prompt contains settled facts only
        reqs = ShowMockHandler.requests
        req_a = next(r for r in reqs if r["role"] == "character" and r["actor"] == "a"); req_b = next(r for r in reqs if r["role"] == "character" and r["actor"] == "b"); req_n = next(r for r in reqs if r["role"] == "narrator")
        self.assertIn("守夜人", req_a["payload"]["messages"][0]["content"]); self.assertNotIn("门闩", "\n".join(m["content"] for m in req_a["payload"]["messages"] if m["role"] == "system"))
        self.assertNotIn("把门闩轻轻放下", json.dumps(req_a["payload"]["messages"], ensure_ascii=False)); self.assertNotIn("抬眼看向门口", json.dumps(req_b["payload"]["messages"], ensure_ascii=False))
        self.assertIn("本刻已裁定事实（唯一依据）", req_n["payload"]["messages"][1]["content"]); self.assertIn("本刻已裁定事实（唯一依据）", req_n["payload"]["messages"][1]["content"])
        self.assertEqual(req_a["payload"].get("temperature"), 0.55); self.assertEqual(req_a["payload"].get("max_tokens"), 300)
        # SSE transient draft stream + canonical events all delivered. DB status flips at commit; hub publications follow slightly later on the actor loop.
        wait_until(lambda: self.service.hub.get_presence(sid).get("status") == "waiting_player" and self.service.hub.get_presence(sid).get("beatCount") == 1 and self.service.hub.get_presence(sid).get("headSeq") == tick1[-1]["seq"], timeout=3.0, message="actor finished publishing tick to hub")
        msgs = []
        while not q.empty(): msgs.append(q.get_nowait())
        self.assertTrue(any(m.get("kind") == "transient" and m.get("type") == "beat.delta" for m in msgs)); self.assertEqual([m["type"] for m in msgs if m.get("kind") == "event" and m.get("seq", 0) > 1], [e["type"] for e in tick1])
        self.assertTrue(any(m.get("kind") == "transient" and m.get("type") == "beat.end" and m.get("committedSeq") == tick1[-1]["seq"] for m in msgs))
        self.assertEqual(self.status(sid), "waiting_player"); self.assertEqual(self.service.get_world(sid)["world"]["characters"]["b"]["lastAction"], "把门闩轻轻放下")

    def test_03_durations_and_clock_only_ticks_allow_individual_action_cadence(self):
        # A: long action duration 2; B: short action duration 1; auto 2 beats
        ShowMockHandler.reset(defaults={"a": {"intent": "act", "action": "慢慢整理灯芯", "emotion": "calm", "duration": 2}, "b": {"intent": "speak", "dialogue": "「我先看看门外。」", "emotion": "guarded", "duration": 1}}, director=[{"actors": ["a", "b"]}, {"actors": ["b"]}], chunks=["第一拍。"])
        s = self.create(chars=("a", "b"), runtime={"maxAutoBeats": 2, "maxCallsPerBeat": 4, "autoPlay": True}, director=True); sid = s["id"]
        # auto.start enables autonomous pacing: tick0 both act, tick1 only the free actor is eligible and cast.
        self.cmd(sid, "resume", {}, "cmd-dur")
        done = self.wait_done(sid)
        self.assertEqual(done["status"], "waiting_player", done.get("error")); evs = self.events(sid); narrs = [e for e in evs if e["type"] == "narrative.committed"]
        self.assertEqual(len(narrs), 2); self.assertEqual(done["state"]["beatCount"], 2); self.assertEqual(done["state"]["autoBeats"], 2)
        self.assertFalse(done["state"]["pacing"]["auto"], "legacy resume still stops once maxAutoBeats autonomous beats are committed")
        acted_by_tick = [(e["worldTick"], e["payload"]["characterId"], e["payload"]["duration"]) for e in evs if e["type"] == "character.acted"]
        self.assertIn((0, "a", 2), acted_by_tick); self.assertIn((0, "b", 1), acted_by_tick)
        self.assertIn((1, "b", 1), acted_by_tick); self.assertNotIn((1, "a", 2), acted_by_tick)
        self.assertEqual([n["worldTick"] for n in narrs], [0, 1]); self.assertEqual(done["worldTick"], 2)
        # world clock-only transition from tick1 to tick2 did not burn an NPC call; A remains busy until tick2
        from collections import Counter
        carr = self.calls(sid); ok_actors = [c["actorId"] for c in carr if c["role"] == "character" and c["status"] == "ok"]; self.assertEqual(Counter(ok_actors), Counter({"a": 1, "b": 2}))
        self.assertEqual(self.service.get_world(sid)["world"]["characters"]["a"]["busyUntilTick"], 2)

    def test_04_director_low_frequency_audit_effect_and_noop(self):
        ShowMockHandler.reset(defaults={"a": {"intent": "speak", "dialogue": "「天色不对。」", "emotion": "guarded"}, "b": {"intent": "observe", "action": "看向窗外", "emotion": "calm"}}, director=[{"actors": ["a", "b"], "interventionKind": "environment", "summary": "雨势渐紧", "changes": {"weather": "storm", "lighting": "dim"}, "intervene": True}, {"actors": ["a", "b"], "intervene": False}], chunks=["导演介入后的一拍。"])
        s = self.create(chars=("a", "b"), runtime={"maxAutoBeats": 2, "directorEveryTicks": 2, "maxCallsPerBeat": 4}, director=True); sid = s["id"]
        self.cmd(sid, "resume", {}, "cmd-dir"); done = self.wait_done(sid)
        self.assertEqual(done["status"], "waiting_player", done.get("error")); evs = self.events(sid)
        d_audit = [e for e in evs if e["type"] == "director.intervention"]; self.assertEqual(len(d_audit), 1); self.assertEqual(d_audit[0]["payload"]["kind"], "environment")
        env = [e for e in evs if e["type"] == "world.environment_changed"]; self.assertTrue(any(e["payload"]["changes"].get("weather") == "storm" for e in env))
        # Director is called once per tick for casting; only the due low-frequency node may carry an intervention.
        dir_calls = [c for c in self.calls(sid) if c["role"] == "director"]; self.assertEqual(len(dir_calls), 2); self.assertTrue(all(c["promptVersion"] == PROMPT_VERSION_DIRECTOR and c["status"] == "ok" for c in dir_calls))
        world = self.service.get_world(sid)["world"]; self.assertEqual(world["environment"]["weather"], "storm"); self.assertEqual(world["metrics"]["directorInterventions"], 1); self.assertEqual(done["worldTick"], 2)
        self.assertEqual([e["worldTick"] for e in d_audit], [0]); self.assertEqual([e["worldTick"] for e in env if e["type"] == "world.environment_changed"][:1], [0])
        for e in evs:
            if e["type"] == "narrative.committed":
                self.assertEqual(e["payload"]["directorSelection"]["source"], "director"); self.assertEqual(e["payload"]["directorSelection"]["actorIds"], ["a", "b"])
        # fact sheet passed to narrator includes the director effect
        narr = next(e for e in evs if e["type"] == "narrative.committed"); self.assertTrue(any("环境变化" in f or "导演" in f for f in narr["payload"]["facts"]))

    def test_05_invalid_json_retry_partial_model_failure_and_narrator_fallback_recovery(self):
        ShowMockHandler.reset(outputs={"a": ["这不是 JSON", {"intent": "speak", "dialogue": "「我听见了。」", "emotion": "warm", "action": "侧耳倾听"}]}, defaults={"a": {"intent": "observe", "action": "点头", "emotion": "calm"}, "b": ("http", 500)}, director=[{"actors": ["a", "b"]}, {"actors": ["a", "b"]}], chunks=["不应使用"], narrator_failures=1)
        # Call cap must fit director casting (1) + a's two attempts (2) + b's failing call (1) + narrator (1) = 5.
        s = self.create(chars=("a", "b"), runtime={"maxAutoBeats": 1, "decisionRetries": 1, "maxCallsPerBeat": 5, "directorEveryTicks": 99}, director=True); sid = s["id"]
        self.cmd(sid, "player.act", {"content": "我压低声音。"}, "cmd-retry"); done = self.wait_done(sid)
        # B failed, A retried bad JSON and succeeded, narrator failed -> deterministic fallback still commits facts atomically
        self.assertEqual(done["status"], "waiting_player", done.get("error")); evs = self.events(sid); acted = [e for e in evs if e["type"] == "character.acted" and e["payload"]["characterId"] == "a"]; self.assertEqual(len(acted), 1); self.assertEqual(acted[0]["payload"]["dialogue"], "「我听见了。」")
        self.assertFalse(any(e["type"] == "character.acted" and e["payload"]["characterId"] == "b" for e in evs))
        narr = next(e for e in evs if e["type"] == "narrative.committed"); self.assertTrue(narr["payload"]["fallback"]); self.assertIn("甲", narr["payload"]["text"]); self.assertIn("我听见了", narr["payload"]["text"]); self.assertTrue(narr["payload"]["facts"])
        calls = self.calls(sid); a_calls = [c for c in calls if c["actorId"] == "a" and c["role"] == "character"]; b_calls = [c for c in calls if c["actorId"] == "b" and c["role"] == "character"]; n_calls = [c for c in calls if c["role"] == "narrator"]
        self.assertEqual(len(a_calls), 2); self.assertEqual([c["attempt"] for c in a_calls], [1, 2]); self.assertTrue(all(c["status"] == "ok" for c in a_calls))
        self.assertEqual(len(b_calls), 1); self.assertEqual(b_calls[0]["status"], "error")
        self.assertEqual(len(n_calls), 1); self.assertEqual(n_calls[0]["status"], "error")
        self.assertEqual(done["state"]["beatCount"], 1); self.assertEqual(done["state"]["sim"]["characters"]["a"]["name"], "甲"); self.assertEqual(done["state"]["sim"]["characters"]["a"]["lastAction"], "侧耳倾听")
        # Next cycle: narrator recovers; a healthy call succeeds again and fallback flag is false
        ShowMockHandler.narrator_failures = 0; ShowMockHandler.outputs["b"] = []
        # reset b to healthy default via outputs override? defaults has tuple; replace class defaults
        ShowMockHandler.defaults["b"] = {"intent": "observe", "action": "沉默地整理袖口", "emotion": "calm"}
        self.cmd(sid, "player.act", {"content": "我走近一步。"}, "cmd-recover"); done2 = self.wait_done(sid)
        self.assertEqual(done2["status"], "waiting_player"); narrs = [e for e in self.events(sid) if e["type"] == "narrative.committed"]; self.assertEqual(len(narrs), 2); self.assertFalse(narrs[-1]["payload"]["fallback"]); self.assertEqual(narrs[-1]["payload"]["text"], "不应使用")

    def test_06_all_character_calls_fail_then_resume_recovers(self):
        ShowMockHandler.reset(defaults={"a": ("http", 503), "b": ("http", 503)}, director=[{"actors": ["a", "b"]}])
        s = self.create(chars=("a", "b"), runtime={"maxAutoBeats": 1, "maxCallsPerBeat": 4}, director=True); sid = s["id"]
        self.cmd(sid, "advance", {}, "cmd-fail-adv")
        done = self.wait_done(sid); self.assertEqual(done["status"], "error"); self.assertIn("没有产生可结算", done["error"])
        evs = self.events(sid); self.assertFalse(any(e["type"] in ("character.acted", "narrative.committed", "player.action") for e in evs), "failed tick must remain uncommitted")
        self.assertEqual(done["worldTick"], 0); self.assertEqual(done["state"]["sim"]["environment"], self.service.store.get_world(sid)["environment"]); self.assertEqual(done["state"]["sim"]["characters"]["a"]["lastAction"], ""); self.assertTrue(any(t["status"] == "aborted" for t in self.service.store.list_ticks(sid)))
        calls = self.calls(sid); self.assertTrue(calls and all(c["status"] == "error" for c in calls if c["role"] == "character"))
        ShowMockHandler.reset(defaults={"a": {"intent": "speak", "dialogue": "「终于能开口了。」", "emotion": "warm"}, "b": {"intent": "observe", "action": "松了口气", "emotion": "calm"}}, director=[{"actors": ["a", "b"]}], chunks=["恢复后的一拍。"])
        res = self.cmd(sid, "resume", {}, "cmd-res"); self.assertTrue(res["accepted"]); done2 = self.wait_done(sid)
        self.assertEqual(done2["status"], "waiting_player", done2.get("error")); evs2 = self.events(sid)
        self.assertTrue(any(e["type"] == "character.acted" for e in evs2)); self.assertTrue(any(e["type"] == "narrative.committed" and e["payload"]["text"] == "恢复后的一拍。" for e in evs2)); self.assertEqual(done2["error"], "")

    def test_07_budget_limits_calls_tokens_and_exhausted_resume_rejected(self):
        # maxCallsPerBeat=2: 2 characters available but only one proposer + narrator fit the hard per-beat call cap.
        ShowMockHandler.reset(defaults={"a": {"intent": "speak", "dialogue": "「先说我。」", "emotion": "calm"}, "b": {"intent": "speak", "dialogue": "「还有我。」", "emotion": "calm"}}, chunks=["限额内的一拍。"])
        s = self.create(chars=("a", "b"), runtime={"maxAutoBeats": 1, "maxCallsPerBeat": 2}); sid = s["id"]
        self.cmd(sid, "player.act", {"content": "我环顾四周。"}, "cmd-cap"); done = self.wait_done(sid)
        self.assertEqual(done["status"], "waiting_player"); chars_calls = [c for c in self.calls(sid) if c["role"] == "character"]; narr_calls = [c for c in self.calls(sid) if c["role"] == "narrator"]
        self.assertEqual(len(chars_calls), 1); self.assertEqual(len(narr_calls), 1); self.assertEqual(len(self.calls(sid)), 2); self.assertLessEqual(len([e for e in self.events(sid) if e["type"] == "character.acted" and e["payload"]["characterId"] != "player"]), 1)

        # Session token hard limit: first call consumes >= limit; narrator denied (fallback), next loop marks exhausted and no further calls.
        ShowMockHandler.reset(defaults={"a": {"intent": "speak", "dialogue": "「耗尽前的话。」", "emotion": "calm"}, "b": {"intent": "observe", "action": "静立", "emotion": "calm"}}, chunks=["不会调用"], usage={"prompt_tokens": 60, "completion_tokens": 40, "total_tokens": 100}, usage_narr={"prompt_tokens": 100, "completion_tokens": 50, "total_tokens": 150})
        s2 = self.create(chars=("a", "b"), title="预算耗尽", runtime={"maxAutoBeats": 3, "maxTokensPerSession": 80, "maxCallsPerBeat": 4}); sid2 = s2["id"]
        # Autonomous pacing keeps the loop alive so the exhausted session is detected right after the overspending beat commits.
        self.cmd(sid2, "auto.start", {}, "cmd-budget"); done2 = self.wait_done(sid2)
        self.assertEqual(done2["status"], "exhausted"); self.assertIn("token 预算", done2["error"])
        calls2 = self.calls(sid2); self.assertTrue(all(c["role"] != "narrator" for c in calls2), "narrator must not be called once token budget is reached"); self.assertLessEqual(len(calls2), 2)
        narr2 = [e for e in self.events(sid2) if e["type"] == "narrative.committed"]; self.assertEqual(len(narr2), 1); self.assertTrue(narr2[0]["payload"]["fallback"])
        # exhausted is sticky: resume rejected and no new call dispatched
        before = len(self.calls(sid2)); res = self.cmd(sid2, "resume", {}, "cmd-resume-exhausted"); self.assertTrue(res["accepted"])
        wait_until(lambda: (self.service.store.get_command(sid2, "cmd-resume-exhausted") or {}).get("status") == "error", 3, message="exhausted resume should be rejected")
        self.assertEqual(self.status(sid2), "exhausted"); self.assertEqual(len(self.calls(sid2)), before)

        # Per-beat token limit: director (50) + two character calls (100 each) spend 250; narrator sees the overspent tick budget and falls back without calling.
        ShowMockHandler.reset(defaults={"a": {"intent": "speak", "dialogue": "「先消耗预算。」", "emotion": "calm"}, "b": {"intent": "act", "action": "踱步", "emotion": "calm"}}, director=[{"actors": ["a", "b"]}], usage={"prompt_tokens": 80, "completion_tokens": 20, "total_tokens": 100}, usage_narr={"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15}, chunks=["不会调用"])
        s3 = self.create(chars=("a", "b"), title="每拍token", runtime={"maxAutoBeats": 1, "maxTokensPerBeat": 250, "maxTokensPerSession": 200000, "maxCallsPerBeat": 4}, director=True); sid3 = s3["id"]
        self.cmd(sid3, "player.act", {"content": "我坐下。"}, "cmd-token"); done3 = self.wait_done(sid3)
        self.assertEqual(done3["status"], "waiting_player"); c3 = self.calls(sid3); self.assertEqual(len([c for c in c3 if c["role"] == "narrator"]), 0); self.assertEqual(len([c for c in c3 if c["role"] == "character"]), 2); narr3 = [e for e in self.events(sid3) if e["type"] == "narrative.committed"]; self.assertEqual(len(narr3), 1); self.assertTrue(narr3[0]["payload"]["fallback"])

    def test_08_character_cooldown_blocks_repeat_calls_until_elapsed(self):
        ShowMockHandler.reset(defaults={"a": {"intent": "speak", "dialogue": "「冷却前。」", "emotion": "calm", "duration": 1}}, chunks=["一拍。"])
        s = self.create(chars=("a",), runtime={"maxAutoBeats": 3, "characterCooldownSeconds": 0.35, "maxCallsPerBeat": 4}); sid = s["id"]
        started = time.time(); self.cmd(sid, "resume", {}, "cmd-cd"); done = self.wait_done(sid)
        elapsed = time.time() - started; self.assertEqual(done["status"], "waiting_player"); self.assertEqual(done["state"]["beatCount"], 3); self.assertGreaterEqual(elapsed, 0.55, "two cooldown waits of ~0.35s must separate three autonomous beats")
        ccalls = [c for c in self.calls(sid) if c["role"] == "character"]; self.assertEqual(len(ccalls), 3)
        stamps = [r["time"] for r in ShowMockHandler.requests if r["role"] == "character"]; gaps = [stamps[i + 1] - stamps[i] for i in range(len(stamps) - 1)]; self.assertTrue(all(g >= 0.30 for g in gaps), gaps)

    def test_09_pause_interject_skip_advance_cancel_drafts_without_partial_canon(self):
        ShowMockHandler.reset(defaults={"a": {"intent": "act", "action": "第一版动作", "emotion": "calm", "duration": 1}, "b": {"intent": "observe", "action": "看着", "emotion": "calm"}}, chunks=["第一段", "第二段", "第三段"], narrator_delay=0.22)
        s = self.create(chars=("a", "b"), runtime={"maxAutoBeats": 1, "maxCallsPerBeat": 4}); sid = s["id"]
        # --- pause mid-draft: cancels model call and leaves no canonical action/narrative from that tick
        self.cmd(sid, "player.act", {"content": "我先开口。"}, "cmd-pause-act")
        wait_until(lambda: any(r["role"] == "narrator" for r in ShowMockHandler.requests), 5)
        self.assertTrue(wait_until(lambda: (self.service.hub.get_presence(sid) or {}).get("draft"), 3))
        ev_before = self.events(sid); self.assertEqual(len(ev_before), 1, "nothing from the in-flight tick is canonical yet")
        self.cmd(sid, "pause", {}, "cmd-pause"); paused = self.wait_done(sid); self.assertEqual(paused["status"], "paused")
        self.assertEqual(len([e for e in self.events(sid) if e["type"] == "character.acted"]), 0); self.assertFalse(any(e["type"] == "narrative.committed" for e in self.events(sid)))
        self.assertTrue(any(c["role"] == "narrator" and c["status"] == "cancelled" for c in self.calls(sid))); self.assertFalse(self.service.hub.get_presence(sid).get("draft"))
        self.assertEqual(paused["worldTick"], 0); self.assertTrue(any(e["type"] == "runtime.paused" for e in self.events(sid)))
        self.assertTrue(any(t["status"] == "aborted" for t in self.service.store.list_ticks(sid)), "cancelled in-flight tick must be durably aborted")
        # --- resume replays pending player input into a fresh tick and commits it
        self.cmd(sid, "resume", {}, "cmd-resume"); self.wait_done(sid)
        self.assertTrue(any(e["type"] == "narrative.committed" for e in self.events(sid))); self.assertTrue(any(e["type"] == "player.action" for e in self.events(sid)))
        ShowMockHandler.narration_chunks = ["新一段", "新二段", "新三段"]; ShowMockHandler.narrator_delay = 0.22
        # --- interject mid-draft: old draft discarded, new player input settles in fresh tick
        self.cmd(sid, "advance", {}, "cmd-adv1"); wait_until(lambda: len([e for e in self.events(sid) if e["type"] == "narrative.committed"]) >= 1 and len([r for r in ShowMockHandler.requests if r["role"] == "narrator"]) >= 2, 5); self.cmd(sid, "pause", {}, "cmd-pause2"); self.wait_done(sid)
        narr_before = len([e for e in self.events(sid) if e["type"] == "narrative.committed"])
        ShowMockHandler.narrator_delay = 0.22
        self.cmd(sid, "advance", {}, "cmd-adv2"); wait_until(lambda: len([r for r in ShowMockHandler.requests if r["role"] == "narrator"]) >= 3, 5)
        self.cmd(sid, "player.interject", {"content": "我打断他们：先听我说！"}, "cmd-interject"); done3 = self.wait_done(sid)
        evs = self.events(sid); self.assertTrue(any(e["type"] == "player.action" and e["payload"].get("content") == "我打断他们：先听我说！" and e["payload"].get("interject") is True for e in evs)); self.assertFalse(any(e["type"] == "player.action" and "打断" in str(e["payload"].get("content")) and not e["payload"].get("interject") for e in evs))
        self.assertIn(done3["status"], ("waiting_player",))
        # --- skip mid-draft: uncommitted tick discarded, status waiting, world version unchanged by domain actions, clock unchanged
        ShowMockHandler.narrator_delay = 0.22; self.cmd(sid, "advance", {}, "cmd-adv3")
        wait_until(lambda: (self.service.hub.get_presence(sid) or {}).get("status") == "running" and (self.service.hub.get_presence(sid) or {}).get("draft"), 5)
        pres = self.service.hub.get_presence(sid); tick_before = self.service.get_world(sid)["world"]["tick"]; ver_before = self.service.get_world(sid)["world"]["version"]; narr_n_before = len([e for e in self.events(sid) if e["type"] == "narrative.committed"])
        self.cmd(sid, "skip", {}, "cmd-skip"); done4 = self.wait_done(sid); self.assertEqual(done4["status"], "waiting_player")
        after_skip = self.service.get_world(sid)["world"]
        self.assertEqual(after_skip["tick"], tick_before); self.assertEqual(len([e for e in self.events(sid) if e["type"] == "narrative.committed"]), narr_n_before); self.assertEqual(after_skip["version"], ver_before + 1, "only the runtime.interrupted control event version bump")
        self.assertTrue(any(e["type"] == "runtime.interrupted" and e["payload"].get("reason") == "skip" for e in self.events(sid)))
        # --- advance exactly one beat even with large auto quota
        ShowMockHandler.reset(defaults={"a": {"intent": "speak", "dialogue": "「推进一拍。」", "emotion": "calm"}, "b": {"intent": "observe", "action": "看着", "emotion": "calm"}}, chunks=["推进的一拍。"], narrator_delay=0.0)
        s2 = self.create(chars=("a", "b"), title="精确一拍", runtime={"maxAutoBeats": 5, "maxCallsPerBeat": 4}); sid2 = s2["id"]
        self.cmd(sid2, "advance", {}, "cmd-advance"); done5 = self.wait_done(sid2); self.assertEqual(done5["status"], "waiting_player"); self.assertEqual(done5["state"]["beatCount"], 1); self.assertEqual(done5["state"]["autoBeats"], 1); self.assertEqual(done5["state"]["pacing"]["auto"], False); self.assertEqual(done5["worldTick"], 1)
        self.assertEqual(len([e for e in self.events(sid2) if e["type"] == "narrative.committed"]), 1); self.assertTrue(any(e["type"] == "runtime.resumed" and e["payload"].get("by") == "manual" for e in self.events(sid2)))

    def test_10_config_version_snapshot_keeps_call_provenance_after_live_edit(self):
        s = self.create(chars=("a",), runtime={"maxAutoBeats": 1, "maxCallsPerBeat": 4}); sid = s["id"]
        old_char_prov = copy.deepcopy(s["config"]["provenance"]["character"]); old_narr_prov = copy.deepcopy(s["config"]["provenance"]["narrator"])
        # mutate underlying preset/model after show creation
        self.repo.update_preset(self.preset["id"], {"params": {"temperature": 1.7, "top_p": 0.2, "max_tokens": 42}, "name": "改名后的预设"})
        self.repo.update_provider(self.provider["id"], {"model": "mock-chat-v2", "apiKey": "sk-rotated", "defaults": {"temperature": 1.5, "max_tokens": 999}})
        ShowMockHandler.reset(defaults={"a": {"intent": "speak", "dialogue": "「旧快照仍有效。」", "emotion": "calm"}}, chunks=["旧快照仍有效的一拍。"])
        self.cmd(sid, "player.act", {"content": "我提醒他。"}, "cmd-prov"); done = self.wait_done(sid); self.assertEqual(done["status"], "waiting_player")
        # session snapshot still pins old config/params and old versions; no apiKey leaked in stored config
        self.assertEqual(done["config"]["provenance"]["character"], old_char_prov); self.assertEqual(done["config"]["provenance"]["narrator"], old_narr_prov)
        self.assertEqual(done["config"]["resolvedRoutes"]["character"]["params"]["temperature"], 0.55); self.assertEqual(done["config"]["resolvedRoutes"]["character"]["model"], "mock-chat")
        self.assertNotIn("sk-rotated", json.dumps(done["config"], ensure_ascii=False)); self.assertNotIn("sk-rotated", json.dumps(self.events(sid), ensure_ascii=False))
        calls = self.calls(sid); self.assertTrue(calls)
        for c in calls:
            self.assertEqual(c["configVersion"], old_char_prov["configVersion"] if c["role"] == "character" else old_narr_prov["configVersion"])
            self.assertEqual(c["presetVersion"], old_char_prov["presetVersion"] if c["role"] == "character" else old_narr_prov["presetVersion"])
            self.assertEqual(c["model"], "mock-chat")
        reqs = [r for r in ShowMockHandler.requests if r["role"] == "character"]; self.assertEqual(reqs[0]["payload"].get("temperature"), 0.55); self.assertEqual(reqs[0]["payload"].get("max_tokens"), 300)
        # API key is resolved live from provider at call time: Authorization header uses rotated key while model remains pinned snapshot.
        narr = next(e for e in self.events(sid) if e["type"] == "narrative.committed"); self.assertEqual(narr["payload"]["provenance"]["configVersion"], old_narr_prov["configVersion"])


if __name__ == "__main__":
    unittest.main()
