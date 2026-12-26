"""Phase 3 memory subsystem tests: extraction/ACL, lifecycle, FTS5+embedding hybrid, outbox degradation/retry, rerank, isolation/fork, prompt injection."""
from __future__ import annotations

import json
import math
import tempfile
import threading
import time
import unittest
from contextlib import closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest.mock import patch

from backend.database.repo import Repo
from backend.database.connection import connect, transaction
from backend.services import model_runtime as mr
from backend.stage.contracts import normalize_stage_config
from backend.stage.engine import SimulationEngine
from backend.stage.memory import StageMemoryService, unpack_vector
from backend.stage.service import StageService
from backend.stage.store import StageStore
from backend.stage.world import initial_world, world_digest
from plugins.stage.tests.test_stage_show import ShowMockHandler, wait_until


def _embed(text: str, dims: int = 16) -> list[float]:
    v = [0.0] * dims
    for ch in str(text or ""):
        v[ord(ch) % dims] += 1.0
    n = math.sqrt(sum(x * x for x in v)) or 1.0
    return [x / n for x in v]


class MemoryMockHandler(BaseHTTPRequestHandler):
    embed_fail = False; rerank_fail = False; calls: list[dict] = []; lock = threading.Lock()
    @classmethod
    def reset(cls, *, embed_fail=False, rerank_fail=False):
        with cls.lock: cls.embed_fail = embed_fail; cls.rerank_fail = rerank_fail; cls.calls = []
    def log_message(self, fmt, *args): pass
    def _json(self, status, obj):
        raw = json.dumps(obj, ensure_ascii=False).encode("utf-8"); self.send_response(status); self.send_header("Content-Type", "application/json; charset=utf-8"); self.send_header("Content-Length", str(len(raw))); self.end_headers()
        try: self.wfile.write(raw)
        except OSError: pass
    def do_POST(self):
        n = int(self.headers.get("Content-Length") or 0); payload = json.loads(self.rfile.read(n).decode("utf-8") or "{}") if n else {}
        with self.lock: type(self).calls.append({"path": self.path, "payload": payload})
        if self.path.endswith("/embeddings"):
            if type(self).embed_fail: self._json(503, {"error": {"message": "mock embedding down"}}); return
            inputs = payload.get("input") or []
            if isinstance(inputs, str): inputs = [inputs]
            self._json(200, {"model": "mock-embed", "data": [{"index": i, "embedding": _embed(t)} for i, t in enumerate(inputs)], "usage": {"prompt_tokens": 5 * len(inputs), "total_tokens": 5 * len(inputs)}}); return
        if self.path.endswith("/rerank"):
            if type(self).rerank_fail: self._json(503, {"error": {"message": "mock rerank down"}}); return
            q = str(payload.get("query") or ""); docs = payload.get("documents") or []
            scored = []
            for i, d in enumerate(docs):
                common = len(set(q) & set(str(d))); scored.append({"index": i, "relevance_score": float(common) / max(1.0, math.sqrt(len(str(d))))})
            scored.sort(key=lambda x: (-x["relevance_score"], x["index"])); self._json(200, {"model": "mock-rerank", "results": scored[: int(payload.get("top_n") or len(scored))]}); return
        self._json(404, {"error": {"message": "unknown mock path"}})


def ev(etype, payload, **kw):
    return {"type": etype, "payload": payload, **kw}


class MemorySubsystemTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.upstream = ThreadingHTTPServer(("127.0.0.1", 0), MemoryMockHandler); cls.upstream.daemon_threads = True; cls.mport = cls.upstream.server_address[1]; cls.mthread = threading.Thread(target=cls.upstream.serve_forever, daemon=True); cls.mthread.start()
        ShowMockHandler.reset()
        cls.chat_up = ThreadingHTTPServer(("127.0.0.1", 0), ShowMockHandler); cls.chat_up.daemon_threads = True; cls.cport = cls.chat_up.server_address[1]; cls.cthread = threading.Thread(target=cls.chat_up.serve_forever, daemon=True); cls.cthread.start()

    @classmethod
    def tearDownClass(cls):
        for srv in (cls.upstream, cls.chat_up):
            srv.shutdown(); srv.server_close()
        cls.mthread.join(timeout=2); cls.cthread.join(timeout=2)

    def setUp(self):
        MemoryMockHandler.reset(); ShowMockHandler.reset(defaults={"a": {"intent": "act", "action": "检查地砖", "emotion": "guarded"}, "b": {"intent": "observe", "action": "看着", "emotion": "calm"}}, director=[{"actors": ["a", "b"], "intervene": False} for _ in range(8)], chunks=["低语与雨声。", "暗处传来回响。"])
        self._td = tempfile.TemporaryDirectory(); self.tempdir = self._td.name
        self.repo = Repo(self.tempdir); self.repo.init(); self.store = StageStore(self.repo.db_path); self.store.init(); self.memory = StageMemoryService(self.store, self.repo)
        self.chat = self.repo.create_provider({"name": "chat", "kind": "chat", "baseUrl": f"http://127.0.0.1:{self.cport}/v1", "apiKey": "sk-chat-secret", "model": "mock-chat", "timeout": 15})
        self.embed = self.repo.create_provider({"name": "embed", "kind": "embedding", "baseUrl": f"http://127.0.0.1:{self.mport}/v1", "apiKey": "sk-embed-secret", "model": "mock-embed", "timeout": 10})
        self.rerank = self.repo.create_provider({"name": "rerank", "kind": "rerank", "baseUrl": f"http://127.0.0.1:{self.mport}/v1", "apiKey": "sk-rerank-secret", "model": "mock-rerank", "timeout": 10})
        self.chat_preset = self.repo.create_preset({"name": "chat p", "params": {"temperature": 0.4, "max_tokens": 200}, "prompts": []})
        self.embed_preset = self.repo.create_preset({"name": "embed p", "kind": "embedding", "params": {"encoding_format": "float"}, "prompts": []})
        self.rerank_preset = self.repo.create_preset({"name": "rerank p", "kind": "rerank", "params": {"top_n": 8}, "prompts": []})
        self.chat_cfg = self.repo.create_config({"name": "chat cfg", "modelId": self.chat["id"], "presetId": self.chat_preset["id"]})
        self.embed_cfg = self.repo.create_config({"name": "embed cfg", "modelId": self.embed["id"], "presetId": self.embed_preset["id"]})
        self.rerank_cfg = self.repo.create_config({"name": "rerank cfg", "modelId": self.rerank["id"], "presetId": self.rerank_preset["id"]})
        self.chars = {cid: self.repo.create_character({"id": cid, "name": name, "glyph": name}) for cid, name in (("a", "甲"), ("b", "乙"), ("c", "丙"))}

    def tearDown(self):
        try: self.service.shutdown()
        except Exception: pass
        self._td.cleanup()

    def new_session(self, sid, memory_cfg=None, locations=None, cast=None, player=None):
        w = initial_world(seed=3, locations=locations or [{"id": "room", "name": "房间", "adjacent": [{"to": "hall", "cost": 1}]}, {"id": "hall", "name": "走廊", "adjacent": [{"to": "room", "cost": 1}]}], cast=cast or [{"id": "a", "name": "甲", "location": "room"}, {"id": "b", "name": "乙", "location": "room"}, {"id": "c", "name": "丙", "location": "hall"}], player=player or {"id": "player", "name": "旅人", "location": "room"}, plots=[{"id": "p-main", "title": "雨夜来客", "kind": "main", "status": "open"}])
        config = {"memory": memory_cfg or {}, "runtime": {"topK": 4, "threshold": 0.42}}
        self.store.create_world_session(sid, "记忆测试", w, config=config, extra_state={"usage": {"promptTokens": 0, "completionTokens": 0, "totalTokens": 0, "cachedTokens": 0}})
        return w

    def commit_tick(self, sid, world, events, tick_id="t1", base=None):
        b = int(world["version"]) if base is None else base
        self.store.begin_tick(sid, tick_id, base_version=b)
        return self.store.commit_world_tick(sid, tick_id, b, events)

    # ---------- tests ----------
    def test_01_extraction_typed_observed_belief_system_and_atomic_rollback(self):
        w = self.new_session("stage-mem1")
        events = [
            ev("character.acted", {"characterId": "a", "characterName": "甲", "intent": "speak", "action": "压低声音", "dialogue": "钥匙藏在钟楼地砖下", "target": "b", "emotion": "guarded", "duration": 1, "tickId": "t1", "tags": []}, actorId="a", worldTick=0, visibility="public"),
            ev("relationship.changed", {"from": "a", "to": "b", "dimensions": {"trust": 2, "affinity": 1}, "reason": "规则触发：help"}, actorId="a", worldTick=0, visibility="system"),
            ev("world.environment_changed", {"changes": {"weather": "rain", "lighting": "dusk"}, "reason": "天气转坏"}, actorId="world", worldTick=0, visibility="public"),
            ev("plot.changed", {"plotId": "p-main", "title": "雨夜来客", "kind": "main", "status": "active", "progressDelta": 5}, actorId="director", worldTick=0, visibility="system"),
            ev("time.advanced", {"previousTick": 0, "tick": 1, "delta": 1, "reason": "simulation"}, actorId="world", worldTick=1, visibility="system"),
        ]
        res = self.commit_tick("stage-mem1", w, events)
        self.assertEqual(res["stateVersion"], 1); self.assertEqual(res["world"]["tick"], 1)
        listing = self.memory.list_memories("stage-mem1"); items = listing["items"]; stats = listing["stats"]
        self.assertEqual(stats["byType"].get("fact"), 3); self.assertEqual(stats["byType"].get("character_belief"), 1); self.assertTrue(all(m["status"] == "active" for m in items))
        acted = next(m for m in items if "钥匙藏在钟楼地砖下" in m["content"])
        self.assertEqual(acted["memoryType"], "fact"); self.assertEqual(acted["visibility"], "observed"); self.assertEqual(set(acted["knownBy"]), {"a", "b", "player"}); self.assertNotIn("c", acted["knownBy"]); self.assertEqual((acted["sourceEventStart"], acted["sourceEventEnd"], acted["tick"]), (1, 1, 0)); self.assertTrue(acted["confirmed"])
        belief = next(m for m in items if m["memoryType"] == "character_belief")
        self.assertEqual((belief["ownerId"], belief["visibility"], belief["knownBy"]), ("a", "private", ["a"])); self.assertIn("信任+2", belief["content"]); self.assertIn("好感+1", belief["content"])
        env = next(m for m in items if "weather" in m["content"]); self.assertEqual((env["visibility"], set(env["knownBy"])), ("public", {"a", "b", "c", "player"}))
        plot = next(m for m in items if "雨夜来客" in m["content"]); self.assertEqual((plot["visibility"], plot["ownerId"], plot["knownBy"]), ("director", "director", []))
        # hidden knowledge is not visible to unrelated characters; director sees all
        r_b = self.memory.retrieve("stage-mem1", "b", "钥匙藏在钟楼地砖下 信任"); self.assertTrue(any("钥匙" in h["content"] for h in r_b["hits"])); self.assertFalse(any(h["memoryType"] == "character_belief" for h in r_b["hits"])); self.assertFalse(any(h["visibility"] == "director" for h in r_b["hits"]))
        r_c = self.memory.retrieve("stage-mem1", "c", "钥匙藏在钟楼地砖下"); self.assertFalse(any("钥匙" in h["content"] for h in r_c["hits"]), "丙在走廊，不应自动知道房间里的对白")
        r_belief = self.memory.retrieve("stage-mem1", "a", "信任 帮助 关系"); self.assertTrue(any(h["memoryType"] == "character_belief" for h in r_belief["hits"]))
        r_none = self.memory.retrieve("stage-mem1", "b", "信任 关系"); self.assertFalse(any(h["memoryType"] == "character_belief" for h in r_none["hits"]), "乙不知道甲内心的信任变化")
        r_dir = self.memory.retrieve("stage-mem1", "director", "雨夜来客 剧情"); self.assertTrue(any(h["visibility"] == "director" for h in r_dir["hits"]))
        # bad canonical batch rolls back both world and memory archive atomically
        before_count = len(self.memory.list_memories("stage-mem1")["items"]); before_digest = world_digest(self.store.get_world("stage-mem1"))
        self.store.begin_tick("stage-mem1", "t-bad", base_version=1)
        with self.assertRaises(Exception):
            self.store.commit_world_tick("stage-mem1", "t-bad", 1, [ev("character.acted", {"characterId": "a", "intent": "speak", "dialogue": "这条不应入记忆", "emotion": "calm", "duration": 1}, actorId="a", worldTick=1), ev("relationship.changed", {"from": "a", "to": "guest", "dimensions": {"trust": 1}}, worldTick=1)])
        self.assertEqual(world_digest(self.store.get_world("stage-mem1")), before_digest); self.assertEqual(len(self.memory.list_memories("stage-mem1")["items"]), before_count); self.assertFalse(any("不应入记忆" in m["content"] for m in self.memory.list_memories("stage-mem1")["items"]))

    def test_02_secret_world_truth_does_not_become_other_characters_memory(self):
        w = self.new_session("stage-mem2")
        events = [
            ev("character.moved", {"characterId": "player", "characterName": "旅人", "from": "room", "to": "hall", "duration": 1, "action": "悄然离开房间", "tickId": "t1"}, actorId="player", worldTick=0, visibility="secret"),
            ev("time.advanced", {"previousTick": 0, "tick": 1, "delta": 1, "reason": "simulation"}, actorId="world", worldTick=1, visibility="system"),
        ]
        self.commit_tick("stage-mem2", w, events)
        live = self.store.get_world("stage-mem2"); self.assertEqual(live["characters"]["player"]["location"], "hall", "world state truth reflects the secret move")
        moved = next(m for m in self.memory.list_memories("stage-mem2")["items"] if "悄然离开房间" in m["content"])
        self.assertEqual((moved["ownerId"], moved["visibility"], moved["knownBy"]), ("player", "private", ["player"]))
        for actor in ("a", "b", "c"):
            res = self.memory.retrieve("stage-mem2", actor, "旅人 悄然离开房间 走廊 hall"); self.assertFalse(any("悄然离开房间" in h["content"] for h in res["hits"]), f"{actor} must not know secret move")
        self.assertTrue(any("悄然离开房间" in h["content"] for h in self.memory.retrieve("stage-mem2", "player", "旅人 悄然离开房间 走廊")["hits"]))
        self.assertTrue(any("悄然离开房间" in h["content"] for h in self.memory.retrieve("stage-mem2", "director", "旅人 离开")["hits"]))

    def test_03_lifecycle_confidence_supersede_retract_and_visibility(self):
        self.new_session("stage-mem3")
        rumor = self.memory.add_memory("stage-mem3", {"memoryType": "rumor", "content": "酒馆传言：钥匙藏在钟楼地砖下", "knownBy": ["b"], "importance": 0.5})
        self.assertEqual((rumor["memoryType"], rumor["confirmed"], rumor["confidence"], rumor["knownBy"]), ("rumor", False, 0.4, ["b"]))
        self.assertTrue(rumor["embeddingStatus"] == "pending")
        r_a = self.memory.retrieve("stage-mem3", "a", "钥匙 钟楼 地砖"); self.assertFalse(any(h["memoryId"] == rumor["id"] for h in r_a["hits"]), "rumor only known by b")
        r_b = self.memory.retrieve("stage-mem3", "b", "钥匙 钟楼 地砖"); hit_b = next(h for h in r_b["hits"] if h["memoryId"] == rumor["id"]); self.assertEqual(hit_b["memoryType"], "rumor"); self.assertFalse(hit_b["confirmed"])
        fact = self.memory.add_memory("stage-mem3", {"memoryType": "fact", "content": "确认：钥匙藏在钟楼地砖下，由甲保管", "knownBy": ["b"], "supersedes": rumor["id"]})
        old = self.memory.get_memory("stage-mem3", rumor["id"]); self.assertEqual((old["status"], old["supersededBy"]), ("superseded", fact["id"]))
        r2 = self.memory.retrieve("stage-mem3", "b", "钥匙 钟楼 地砖"); self.assertFalse(any(h["memoryId"] == rumor["id"] for h in r2["hits"]), "superseded memory never retrieved"); self.assertTrue(any(h["memoryId"] == fact["id"] and h["confirmed"] for h in r2["hits"]))
        spec = self.memory.add_memory("stage-mem3", {"memoryType": "speculation", "content": "我猜钟楼地砖下还藏着第二把钥匙", "ownerId": "a", "confidence": 0.3})
        self.assertEqual((spec["visibility"], spec["knownBy"], spec["confirmed"]), ("private", ["a"], False))
        r_spec = self.memory.retrieve("stage-mem3", "a", "钟楼 地砖 第二把钥匙"); self.assertTrue(any(h["memoryId"] == spec["id"] for h in r_spec["hits"])); self.assertFalse(any(h["memoryId"] == spec["id"] for h in self.memory.retrieve("stage-mem3", "b", "钟楼 地砖 第二把钥匙")["hits"]), "乙不能看到甲的私下猜测")
        self.memory.update_memory("stage-mem3", fact["id"], {"status": "retracted", "confirmed": False})
        self.assertEqual(self.memory.get_memory("stage-mem3", fact["id"])["status"], "retracted"); self.assertFalse(any(h["memoryId"] == fact["id"] for h in self.memory.retrieve("stage-mem3", "b", "钥匙 钟楼 地砖")["hits"]))
        stats = self.memory.list_memories("stage-mem3")["stats"]; self.assertEqual(stats["byType"], {"rumor": 1, "fact": 1, "speculation": 1}); self.assertEqual(stats["byStatus"].get("retracted"), 1); self.assertEqual(stats["byStatus"].get("superseded"), 1)
        with self.assertRaises(ValueError): self.memory.add_memory("stage-mem3", {"memoryType": "gossip", "content": "x"})

    def test_04_embedding_outbox_success_hybrid_retrieval_rerank_and_trace(self):
        self.new_session("stage-mem4", memory_cfg={"embeddingConfigId": self.embed_cfg["id"], "rerankConfigId": self.rerank_cfg["id"], "topK": 3, "threshold": 0.1})
        fact = self.memory.add_memory("stage-mem4", {"memoryType": "fact", "content": "密道钥匙藏在钟楼地砖下", "visibility": "public", "importance": 0.8})
        other = self.memory.add_memory("stage-mem4", {"memoryType": "fact", "content": "厨房里煮着一壶热茶", "visibility": "public", "importance": 0.8})
        before = self.memory.retrieve("stage-mem4", "a", "密道钥匙钟楼地砖", record_trace=False); self.assertEqual(before["mode"], "keyword"); self.assertEqual(before["hits"][0]["memoryId"], fact["id"]); self.assertTrue(before["trace"]["embeddingOk"]); self.assertEqual(before["trace"]["vectorCandidates"], 0)
        # Before processing, retrieve with binding shows vector not yet available (embeddingOk true but vectorCandidates 0 -> keyword)
        pre = self.memory.retrieve("stage-mem4", "a", "密道钥匙钟楼地砖", record_trace=False); self.assertEqual(pre["mode"], "keyword")
        summary = self.memory.process_pending("stage-mem4")
        self.assertEqual(summary["done"], 2); self.assertEqual(summary["processed"], 2)
        rec = self.memory.get_memory("stage-mem4", fact["id"]); self.assertEqual((rec["embeddingStatus"], rec["embeddingDimensions"], rec["hasEmbedding"], rec["embeddingModel"]), ("done", 16, True, f"{self.embed_cfg['id']}:mock-embed"))
        self.assertTrue(all(m["embeddingStatus"] == "done" for m in self.memory.list_memories("stage-mem4")["items"])); self.assertEqual(self.memory.list_memories("stage-mem4")["stats"]["jobs"].get("done"), 2)
        self.assertEqual(self.memory.process_pending("stage-mem4")["processed"], 0, "done jobs are not reprocessed")
        res = self.memory.retrieve("stage-mem4", "a", "密道钥匙钟楼地砖")
        self.assertEqual(res["mode"], "hybrid"); self.assertTrue(res["trace"]["embeddingOk"]); self.assertGreaterEqual(res["trace"]["vectorCandidates"], 2); self.assertEqual(res["hits"][0]["memoryId"], fact["id"]); self.assertIsNotNone(res["hits"][0]["vectorScore"]); self.assertGreater(res["hits"][0]["semanticScore"], 0.3)
        self.assertEqual(res["hits"][0]["sourceEventStart"], fact["eventSeq"]); self.assertTrue(res["trace"]["rerankConfigured"]); self.assertTrue(res["trace"]["rerankUsed"]); self.assertIn("rerankScore", res["hits"][0]); self.assertEqual(len(res["hits"]), 2)
        traces = self.memory.list_memories("stage-mem4")["traces"]; self.assertTrue(traces and traces[0]["mode"] == "hybrid" and traces[0]["actorId"] == "a"); self.assertTrue(traces[0]["trace"]["scoring"])
        self.assertEqual(self.memory.get_memory("stage-mem4", fact["id"])["recallCount"] >= 1, True)
        # cosine vectors persisted as float32; verify roundtrip sanity
        with closing(connect(self.store.db_path)) as conn: row = conn.execute("SELECT embedding, embedding_dimensions FROM stage_memories WHERE id=?", (fact["id"],)).fetchone(); vec = unpack_vector(row["embedding"], row["embedding_dimensions"])
        self.assertEqual(len(vec), 16); self.assertAlmostEqual(sum(x * x for x in vec), 1.0, places=4)

    def test_05_embedding_failure_retry_degrade_and_rerank_failure(self):
        self.new_session("stage-mem5", memory_cfg={"embeddingConfigId": self.embed_cfg["id"], "rerankConfigId": self.rerank_cfg["id"], "topK": 2})
        fact = self.memory.add_memory("stage-mem5", {"memoryType": "fact", "content": "密道钥匙藏在钟楼地砖下", "visibility": "public", "ownerId": None})
        self.memory.add_memory("stage-mem5", {"memoryType": "fact", "content": "厨房煮茶", "visibility": "public"})
        MemoryMockHandler.embed_fail = True
        s1 = self.memory.process_pending("stage-mem5"); self.assertEqual((s1["processed"], s1["retry"], s1["done"]), (2, 2, 0)); rec = self.memory.get_memory("stage-mem5", fact["id"]); self.assertEqual((rec["embeddingStatus"], rec["embeddingAttempts"]), ("retry", 1)); self.assertIn("嵌入失败", rec["embeddingError"]); self.assertIn("503", rec["embeddingError"])
        deg = self.memory.retrieve("stage-mem5", "a", "密道钥匙钟楼地砖"); self.assertEqual(deg["mode"], "keyword"); self.assertFalse(deg["trace"]["embeddingOk"]); self.assertIn("embedding_failed_fallback_keyword", deg["trace"]["degradedReason"]); self.assertEqual(deg["hits"][0]["memoryId"], fact["id"], "keyword retrieval still works while embeddings fail")
        s2 = self.memory.process_pending("stage-mem5"); self.assertEqual(s2["retry"], 2); self.assertEqual(s2["failed"], 0, "attempt2 of max3 should still be retry"); s3 = self.memory.process_pending("stage-mem5"); self.assertEqual((s3["retry"], s3["failed"]), (0, 2)); rec = self.memory.get_memory("stage-mem5", fact["id"]); self.assertEqual((rec["embeddingStatus"], rec["embeddingAttempts"]), ("failed", 3))
        # rerank failure keeps hybrid fused ranking without error
        MemoryMockHandler.embed_fail = False; rer = self.memory.retry_failed("stage-mem5"); self.assertEqual(rer["reset"], 2); self.assertEqual(self.memory.process_pending("stage-mem5")["done"], 2)
        MemoryMockHandler.rerank_fail = True
        ok = self.memory.retrieve("stage-mem5", "a", "密道钥匙钟楼地砖"); self.assertEqual(ok["mode"], "hybrid"); self.assertFalse(ok["trace"]["rerankUsed"]); self.assertIn("503", ok["trace"]["rerankError"]); self.assertEqual(ok["hits"][0]["memoryId"], fact["id"])
        # no embedding config: explicit skipped status, keyword-only remains
        self.new_session("stage-mem5b", memory_cfg={})
        m6 = self.memory.add_memory("stage-mem5b", {"memoryType": "fact", "content": "钟楼的旧钟已经停摆", "visibility": "public"})
        sm = self.memory.process_pending("stage-mem5b"); self.assertEqual((sm["processed"], sm["skipped"], sm["done"]), (1, 1, 0)); self.assertEqual(self.memory.get_memory("stage-mem5b", m6["id"])["embeddingStatus"], "skipped"); rr = self.memory.retrieve("stage-mem5b", "a", "钟楼旧钟停摆"); self.assertEqual(rr["mode"], "keyword"); self.assertTrue(any(h["memoryId"] == m6["id"] for h in rr["hits"]))
        MemoryMockHandler.rerank_fail = False

    def test_06_session_isolation_fork_copy_vectors_reused_and_source_untouched(self):
        self.new_session("stage-src", memory_cfg={"embeddingConfigId": self.embed_cfg["id"]})
        self.new_session("stage-other", memory_cfg={"embeddingConfigId": self.embed_cfg["id"]})
        src_public = self.memory.add_memory("stage-src", {"memoryType": "fact", "content": "甲的公开记忆：钟楼钥匙", "visibility": "public"})
        other_mem = self.memory.add_memory("stage-other", {"memoryType": "fact", "content": "另一场的记忆：钟楼钥匙", "visibility": "public"})
        res_src = self.memory.retrieve("stage-src", "a", "钟楼钥匙"); ids = {h["memoryId"] for h in res_src["hits"]}; self.assertIn(src_public["id"], ids); self.assertNotIn(other_mem["id"], ids); self.assertFalse(any("另一场" in h["content"] for h in res_src["hits"]))
        res_other = self.memory.retrieve("stage-other", "a", "钟楼钥匙"); self.assertEqual({h["memoryId"] for h in res_other["hits"]}, {other_mem["id"]})
        # embedding done -> fork reuses vector bytes but copies ownership independently
        self.memory.process_pending("stage-src"); src_before = self.memory.get_memory("stage-src", src_public["id"]); self.assertEqual(src_before["embeddingStatus"], "done")
        # target new world session
        self.new_session("stage-target", memory_cfg={"embeddingConfigId": self.embed_cfg["id"]}); out = self.memory.fork_memories("stage-src", "stage-target")
        self.assertEqual((out["copied"], out["vectorsReused"]), (1, 1))
        target_items = self.memory.list_memories("stage-target")["items"]; copy = target_items[0]; self.assertNotEqual(copy["id"], src_public["id"]); self.assertEqual((copy["originSessionId"], copy["originMemoryId"], copy["embeddingStatus"], copy["hasEmbedding"], copy["knownBy"]), ("stage-src", src_public["id"], "done", True, [])); self.assertEqual(copy["content"], src_public["content"])
        self.assertEqual(self.memory.list_memories("stage-target")["stats"]["jobs"].get("done"), None, "reused vectors need no new job")
        # mutate target copy only; source stays identical and both retrievals stay isolated
        self.memory.update_memory("stage-target", copy["id"], {"status": "retracted"}); self.assertEqual(self.memory.get_memory("stage-src", src_public["id"])["status"], "active"); self.assertEqual(self.memory.get_memory("stage-target", copy["id"])["status"], "retracted")
        self.memory.add_memory("stage-target", {"memoryType": "speculation", "content": "目标分支独有猜测", "ownerId": "a"})
        self.assertFalse(any("目标分支独有猜测" in m["content"] for m in self.memory.list_memories("stage-src")["items"])); self.assertFalse(any("甲的公开记忆" in m["content"] for m in self.memory.list_memories("stage-other")["items"]))
        # cutoff at seq 1 excludes memories sourced from later events
        self.new_session("stage-src2", memory_cfg={}); w = self.new_session("stage-src2b", memory_cfg={})
        self.memory.add_memory("stage-src2b", {"memoryType": "fact", "content": "来自事件一", "visibility": "public", "tick": 0})
        self.commit_tick("stage-src2b", w, [ev("character.acted", {"characterId": "a", "intent": "speak", "dialogue": "来自事件二", "emotion": "calm", "duration": 1}, actorId="a", worldTick=0), ev("time.advanced", {"previousTick": 0, "tick": 1, "delta": 1, "reason": "simulation"}, actorId="world", worldTick=1)])
        self.new_session("stage-src2t", memory_cfg={}); cut = self.memory.fork_memories("stage-src2b", "stage-src2t", at_seq=0); self.assertEqual(cut["copied"], 1, "at seq0 only the pre-existing manual tick0 memory exists; the event recorded at seq1 must be excluded"); self.assertTrue(any("来自事件一" in m["content"] for m in self.memory.list_memories("stage-src2t")["items"])); self.assertFalse(any("来自事件二" in m["content"] for m in self.memory.list_memories("stage-src2t")["items"]))
        self.new_session("stage-src2u", memory_cfg={}); cut2 = self.memory.fork_memories("stage-src2b", "stage-src2u", at_seq=2); self.assertEqual(cut2["copied"], 2); contents = {m["content"] for m in self.memory.list_memories("stage-src2u")["items"]}; self.assertTrue(any("来自事件一" in c for c in contents)); self.assertTrue(any("来自事件二" in c for c in contents))

    def test_07_prompt_injection_only_visible_memory_and_unknowns_labelled(self):
        # StageService world-show with chat mock; keyword-only memory binding
        s = self.repo.get_settings(); stage = normalize_stage_config(s["stage"]); stage["enabled"] = True
        for role in ("character", "narrator", "director", "world"): stage["roleRoutes"][role] = {"configId": self.chat_cfg["id"] if role in ("character", "narrator", "director") else None}
        stage["runtime"].update({"autoPlay": True, "maxAutoBeats": 1, "maxCallsPerBeat": 4, "decisionRetries": 0, "maxBeatsPerSession": 20, "maxTokensPerSession": 200000, "maxTokensPerBeat": 6000, "maxCharactersPerTick": 4, "proposalTimeout": 10, "narratorFallback": True, "directorEveryTicks": 99})
        stage["memory"].update({"topK": 3, "threshold": 0.1})
        self.repo.save_settings({"stage": stage})
        self.service = StageService(self.repo)
        detail = self.service.create_session({"engine": "world", "characterIds": ["a", "b"], "title": "记忆注入", "player": {"name": "旅人"}, "scene": {"title": "钟楼底层", "location": "钟楼", "timeLabel": "夜", "description": "钟楼地砖的密室传说"}, "configOverrides": {"runtime": {"maxAutoBeats": 1, "maxCallsPerBeat": 4, "decisionRetries": 0, "narratorFallback": True, "directorEveryTicks": 99}, "memory": {"topK": 3, "threshold": 0.1}}})
        sid = detail["id"]
        self.service.add_memory(sid, {"memoryType": "fact", "content": "机密：密道钥匙藏在钟楼地砖下", "ownerId": "a", "visibility": "private", "importance": 0.9})
        self.service.add_memory(sid, {"memoryType": "rumor", "content": "乙听来的传闻：密道钥匙或许在钟楼地砖下，但无人证实", "knownBy": ["b"], "importance": 0.6})
        self.service.add_memory(sid, {"memoryType": "speculation", "content": "乙胡乱猜测：钟楼地砖下面可能只是老鼠窝", "ownerId": "b", "confidence": 0.25, "importance": 0.4})
        self.service.add_memory(sid, {"memoryType": "fact", "content": "甲完全无关的私事：他小时候养过一只猫", "ownerId": "a", "visibility": "private", "importance": 0.2})
        self.service.submit_command(sid, "advance", {}, "cmd-mem-adv")
        wait_until(lambda: self.service.get_session(sid)["status"] == "waiting_player", 10, message="show tick did not settle")
        reqs = [r for r in ShowMockHandler.requests if r["role"] == "character"]; self.assertEqual(sorted(r["actor"] for r in reqs), ["a", "b"])
        # both characters were reasoned because the mock director explicitly cast ["a","b"] (not one-actor fallback)
        narrative = next(e for e in self.service.get_events(sid, 0, 100)["events"] if e["type"] == "narrative.committed")
        self.assertEqual(narrative["payload"]["directorSelection"]["source"], "director"); self.assertEqual(narrative["payload"]["directorSelection"]["actorIds"], ["a", "b"])
        sys_a = next(r["payload"]["messages"][0]["content"] for r in reqs if r["actor"] == "a"); sys_b = next(r["payload"]["messages"][0]["content"] for r in reqs if r["actor"] == "b")
        self.assertIn("机密：密道钥匙藏在钟楼地砖下", sys_a); self.assertIn("事实 · 已确认", sys_a); self.assertNotIn("乙听来的传闻", sys_a, "A must not see B-only rumor"); self.assertNotIn("他小时候养过一只猫", sys_b, "B must not see A private memory")
        self.assertIn("乙听来的传闻", sys_b); self.assertIn("传闻 · 未确认 · 置信 0.40", sys_b); self.assertIn("胡乱猜测", sys_b); self.assertIn("推测 · 未确认 · 置信 0.25", sys_b); self.assertNotIn("机密：密道钥匙藏在钟楼地砖下", sys_b)
        traces = self.service.list_memories(sid)["traces"]; self.assertTrue(any(t["actorId"] == "a" for t in traces) and any(t["actorId"] == "b" for t in traces)); self.assertTrue(all(t["trace"].get("accessible", 0) >= 0 for t in traces))
        # all automatic canonical memories exist as fact, narration prose was not stored as hallucinated fact
        items = self.service.list_memories(sid)["items"]; auto = [m for m in items if m["originMemoryId"] == m["id"] and m["tick"] >= 0 and m["kind"] != "manual"]; self.assertTrue(any(" kämpfte" not in m["content"] for m in auto)); self.assertFalse(any("低语与雨声" in m["content"] for m in auto), "narrator prose must not be canonical memory source")

    # ---------- cross-process outbox leases (two workers, separate connections, deterministic clock) ----------
    def _lease_job(self, mid):
        with closing(connect(self.store.db_path)) as conn:
            return dict(conn.execute("SELECT status, attempts, lease_token, lease_expires_at, last_error FROM stage_memory_jobs WHERE memory_id=?", (mid,)).fetchone())

    def _lease_vector(self, mid):
        with closing(connect(self.store.db_path)) as conn:
            row = conn.execute("SELECT embedding FROM stage_memories WHERE id=?", (mid,)).fetchone()
        return unpack_vector(row["embedding"], 4) if row and row["embedding"] else None

    def _run_two_workers(self, sid, mem, *, old_fails):
        clock = {"now": 1000.0}
        old_worker = StageMemoryService(self.store, self.repo, lease_seconds=30.0, clock=lambda: clock["now"])
        new_worker = StageMemoryService(self.store, self.repo, lease_seconds=30.0, clock=lambda: clock["now"])
        old_entered = threading.Event(); old_release = threading.Event(); new_entered = threading.Event(); new_release = threading.Event()
        upstream = []

        def fake_invoke(repo, config_id, kind, payload):
            name = threading.current_thread().name
            upstream.append((name, list(payload["input"])))
            if name == "lease-old":
                old_entered.set()
                if not old_release.wait(5): raise RuntimeError("old worker release timed out")
                if old_fails: raise RuntimeError("old upstream failure")
                return {"ok": True, "model": "mock-embed", "vectors": [{"embedding": [1.0, 0.0, 0.0, 0.0]} for _ in payload["input"]]}
            if name == "lease-new":
                new_entered.set()
                if not new_release.wait(5): raise RuntimeError("new worker release timed out")
                return {"ok": True, "model": "mock-embed", "vectors": [{"embedding": [0.0, 1.0, 0.0, 0.0]} for _ in payload["input"]]}
            raise AssertionError(f"unexpected worker thread {name}")

        old_out = {}; new_out = {}; errors = []

        def run(target, out):
            try: out.update(target())
            except BaseException as exc: errors.append(exc)

        new_thread = None
        with patch.object(mr, "invoke_model", side_effect=fake_invoke), patch.object(mr, "resolve_config_by_id", side_effect=lambda repo, cid: {"configId": cid, "model": "mock-embed"}):
            old_thread = threading.Thread(target=run, args=(lambda: old_worker.process_pending(sid), old_out), name="lease-old", daemon=True)
            old_thread.start()
            try:
                self.assertTrue(old_entered.wait(3), "old worker never claimed/called upstream")
                claimed = self._lease_job(mem["id"])
                token_a = claimed["lease_token"]
                self.assertEqual((claimed["status"], claimed["attempts"], claimed["lease_expires_at"]), ("pending", 1, 1030.0))
                self.assertTrue(token_a)
                # Live lease: a second worker on a fresh connection (separate service instance, bypassing only the in-process lock that another OS process would not share) must not claim it.
                before = new_worker._process_pending_locked(sid)
                self.assertEqual((before["processed"], before["done"], before["stale"]), (0, 0, 0))
                self.assertEqual([u[0] for u in upstream], ["lease-old"], "live lease blocks duplicate upstream call")
                self.assertEqual(self._lease_job(mem["id"])["lease_token"], token_a)
                clock["now"] = 1031.0
                new_thread = threading.Thread(target=run, args=(lambda: new_worker._process_pending_locked(sid), new_out), name="lease-new", daemon=True)
                new_thread.start()
                self.assertTrue(new_entered.wait(3), "new worker never reclaimed the expired lease")
                reclaimed = self._lease_job(mem["id"])
                token_b = reclaimed["lease_token"]
                self.assertNotEqual(token_b, token_a, "reclaim must mint a fresh fencing token")
                self.assertEqual((reclaimed["status"], reclaimed["attempts"], reclaimed["lease_token"], reclaimed["lease_expires_at"]), ("pending", 2, token_b, 1061.0))
                rec = self.memory.get_memory(sid, mem["id"]); self.assertEqual((rec["embeddingStatus"], rec["embeddingAttempts"], rec["hasEmbedding"]), ("pending", 2, False))
                # The old owner returns while the newer claim is still in flight: neither success nor failure may overwrite it.
                old_release.set(); old_thread.join(5)
                self.assertFalse(old_thread.is_alive()); self.assertEqual(errors, [])
                self.assertEqual((old_out["done"], old_out["stale"], old_out["retry"], old_out["failed"]), (0, 1, 0, 0))
                still_b = self._lease_job(mem["id"]); self.assertEqual((still_b["status"], still_b["attempts"], still_b["lease_token"], still_b["last_error"]), ("pending", 2, token_b, ""))
                rec = self.memory.get_memory(sid, mem["id"]); self.assertEqual((rec["embeddingStatus"], rec["embeddingAttempts"], rec["hasEmbedding"], rec["embeddingError"]), ("pending", 2, False, ""))
                self.assertIsNone(self._lease_vector(mem["id"]))
                new_release.set(); new_thread.join(5)
                self.assertFalse(new_thread.is_alive()); self.assertEqual(errors, [])
                self.assertEqual((new_out["done"], new_out["stale"], new_out["retry"], new_out["failed"]), (1, 0, 0, 0))
            finally:
                old_release.set(); new_release.set()
                if old_thread.is_alive(): old_thread.join(5)
                if new_thread is not None and new_thread.is_alive(): new_thread.join(5)
        final = self._lease_job(mem["id"])
        self.assertEqual((final["status"], final["attempts"], final["lease_token"], final["lease_expires_at"], final["last_error"]), ("done", 2, None, None, ""))
        rec = self.memory.get_memory(sid, mem["id"]); self.assertEqual((rec["embeddingStatus"], rec["embeddingAttempts"], rec["hasEmbedding"]), ("done", 2, True))
        self.assertEqual(self._lease_vector(mem["id"]), [0.0, 1.0, 0.0, 0.0], "only the newer lease owner's vector may be stored")
        self.assertEqual([u[0] for u in upstream], ["lease-old", "lease-new"])
        self.assertEqual(self.memory.list_memories(sid)["stats"]["jobs"], {"done": 1})

    def test_08_expired_lease_reclaim_fences_stale_success(self):
        sid = "stage-mem8"; self.new_session(sid, memory_cfg={"embeddingConfigId": self.embed_cfg["id"]})
        mem = self.memory.add_memory(sid, {"memoryType": "fact", "content": "密道钥匙藏在钟楼地砖下", "visibility": "public"})
        self._run_two_workers(sid, mem, old_fails=False)

    def test_09_expired_lease_reclaim_fences_stale_failure(self):
        sid = "stage-mem9"; self.new_session(sid, memory_cfg={"embeddingConfigId": self.embed_cfg["id"]})
        mem = self.memory.add_memory(sid, {"memoryType": "fact", "content": "厨房的炉火一直没有熄灭", "visibility": "public"})
        self._run_two_workers(sid, mem, old_fails=True)

    def test_10_expired_lease_at_attempt_limit_retires_failed_without_redispatch(self):
        sid = "stage-mem10"; self.new_session(sid, memory_cfg={"embeddingConfigId": self.embed_cfg["id"]})
        mem = self.memory.add_memory(sid, {"memoryType": "fact", "content": "钟楼的旧钟已经停摆", "visibility": "public"})
        with closing(connect(self.store.db_path)) as conn:
            with transaction(conn):
                # Simulate a worker that crashed while holding the final allowed attempt.
                conn.execute("UPDATE stage_memory_jobs SET status='retry', attempts=3, lease_token='dead-worker', lease_expires_at=1000.0 WHERE memory_id=?", (mem["id"],))
                conn.execute("UPDATE stage_memories SET embedding_status='retry', embedding_attempts=3 WHERE id=?", (mem["id"],))
        worker = StageMemoryService(self.store, self.repo, lease_seconds=30.0, clock=lambda: 1031.0)
        calls = []
        with patch.object(mr, "invoke_model", side_effect=lambda *a, **k: calls.append(a) or {"ok": True, "vectors": []}):
            summary = worker._process_pending_locked(sid)
        self.assertEqual((summary["processed"], summary["failed"], summary["done"], summary["stale"]), (1, 1, 0, 0))
        self.assertEqual(calls, [], "exhausted expired lease is retired, not sent upstream again")
        job = self._lease_job(mem["id"]); self.assertEqual((job["status"], job["attempts"], job["lease_token"], job["lease_expires_at"]), ("failed", 3, None, None)); self.assertIn("租约过期", job["last_error"])
        rec = self.memory.get_memory(sid, mem["id"]); self.assertEqual((rec["embeddingStatus"], rec["embeddingAttempts"], rec["hasEmbedding"]), ("failed", 3, False)); self.assertIn("租约过期", rec["embeddingError"])
        self.assertEqual(worker._process_pending_locked(sid)["processed"], 0, "retired job is not reclaimed")


if __name__ == "__main__":
    unittest.main()
