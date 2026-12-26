"""Phase 4 archive/fork/cost tests on real world-show runtime, SQLite and mock chat upstream."""
from __future__ import annotations

import copy
import hashlib
import json
import tempfile
import threading
import time
import unittest
from http.server import ThreadingHTTPServer

from backend.database.repo import Repo
from backend.stage.archive import ARCHIVE_SCHEMA, ArchiveError, _digest, export_archive
from backend.stage.contracts import normalize_stage_config
from backend.stage.service import StageService
from backend.stage.world import world_digest
from plugins.stage.tests.test_stage_show import ShowMockHandler, wait_until


class ArchiveForkCostTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        ShowMockHandler.reset()
        cls.upstream = ThreadingHTTPServer(("127.0.0.1", 0), ShowMockHandler); cls.upstream.daemon_threads = True; cls.uport = cls.upstream.server_address[1]; cls.uthread = threading.Thread(target=cls.upstream.serve_forever, daemon=True); cls.uthread.start()

    @classmethod
    def tearDownClass(cls):
        cls.upstream.shutdown(); cls.upstream.server_close(); cls.uthread.join(timeout=2)

    @staticmethod
    def director_outputs(count=8):
        # explicit casting: both characters act every tick (director cadence for intervention stays 99)
        return [{"actors": ["a", "b"], "intervene": False} for _ in range(count)]

    def setUp(self):
        ShowMockHandler.reset(defaults={"a": {"intent": "speak", "dialogue": "「雨声里有暗号。」", "emotion": "guarded", "action": "靠近门边", "duration": 1}, "b": {"intent": "act", "action": "拨亮铜灯", "emotion": "calm", "duration": 1}}, director=self.director_outputs(), chunks=["雨声敲着窗棂。", "「雨声里有暗号。」"])
        self._td = tempfile.TemporaryDirectory(); self.tempdir = self._td.name
        self.repo = Repo(self.tempdir); self.repo.init()
        self.provider = self.repo.create_provider({"name": "演出模拟", "kind": "chat", "baseUrl": f"http://127.0.0.1:{self.uport}/v1", "apiKey": "sk-chat-secret-XYZ", "model": "mock-chat", "timeout": 15, "extraHeaders": {"X-Custom-Token": "super-secret-token-999", "X-Trace": "visible-trace"}})
        self.preset = self.repo.create_preset({"name": "演出预设", "params": {"temperature": 0.55, "max_tokens": 300}, "prompts": []})
        self.cfg = self.repo.create_config({"name": "演出配置", "modelId": self.provider["id"], "presetId": self.preset["id"]})
        for cid, name in (("a", "甲"), ("b", "乙")):
            self.repo.create_character({"id": cid, "name": name, "description": f"{name}的角色描述。", "glyph": name})
        s = self.repo.get_settings(); stage = normalize_stage_config(s["stage"]); stage["enabled"] = True
        for role in ("character", "narrator", "director", "world"): stage["roleRoutes"][role] = {"configId": self.cfg["id"] if role in ("character", "narrator", "director") else None}
        stage["runtime"].update({"autoPlay": True, "maxAutoBeats": 1, "maxCallsPerBeat": 4, "decisionRetries": 0, "maxBeatsPerSession": 50, "maxTokensPerSession": 200000, "maxTokensPerBeat": 6000, "maxCharactersPerTick": 4, "proposalTimeout": 10, "narratorFallback": True, "directorEveryTicks": 99})
        stage["memory"].update({"topK": 4, "threshold": 0.2})
        self.repo.save_settings({"stage": stage})
        self.service = StageService(self.repo)
        self.source = self.service.create_session({"engine": "world", "characterIds": ["a", "b"], "title": "归档源演出", "player": {"name": "旅人"}, "scene": {"title": "雨夜档案馆", "location": "旧港档案馆", "timeLabel": "第1日 20:00", "description": "铜灯只照亮柜台。"}})
        self.sid = self.source["id"]

    def tearDown(self):
        try: self.service.shutdown()
        except Exception: pass
        self._td.cleanup()

    def tick(self, sid=None, content="我推门走进来。", cid=None):
        sid = sid or self.sid
        before = self.service.get_session(sid)["headSeq"]
        self.service.submit_command(sid, "player.act", {"content": content}, cid or f"cmd-{time.time_ns()}")
        wait_until(lambda: (lambda s: s if s["status"] == "waiting_player" and s["headSeq"] > before else None)(self.service.get_session(sid)), timeout=12, message="tick did not settle")
        return self.service.get_session(sid)

    def events(self, sid=None):
        return self.service.store.get_events(sid or self.sid, 0, 1000)["events"]

    def test_01_fork_copies_prefix_independent_log_and_memories_then_diverge(self):
        d1 = self.tick(cid="cmd-1"); first_head = d1["headSeq"]; n1 = len(self.events())
        d2 = self.tick(content="我关上门。", cid="cmd-2"); source_head = d2["headSeq"]; src_events = self.events(); src_world = self.service.get_world(self.sid, source_head)["world"]; src_mem = self.service.list_memories(self.sid)["items"]
        self.assertGreater(len(src_mem), 0); self.assertGreater(source_head, first_head)
        # fork at the earlier committed boundary: only prefix events/world as of tick1
        f1 = self.service.fork_session(self.sid, {"atSeq": first_head, "title": "从第一拍分支"}); fsid1 = f1["sessionId"]
        self.assertEqual((f1["atSeq"], f1["eventsCopied"]), (first_head, first_head)); self.assertNotEqual(fsid1, self.sid)
        ev_f1 = self.events(fsid1); self.assertEqual([e["seq"] for e in ev_f1], list(range(1, first_head + 1))); self.assertEqual([e["type"] for e in ev_f1], [e["type"] for e in src_events[:first_head]])
        self.assertTrue(all(e["eventId"] not in {s["eventId"] for s in src_events} for e in ev_f1)); self.assertTrue(all(e["originSessionId"] == self.sid and e["causationId"] is not None for e in ev_f1[:first_head]))
        # Need raw origin_event_id verification via DB because _event_row omits origin columns
        from backend.database.connection import connect
        from contextlib import closing
        with closing(connect(self.service.store.db_path)) as conn:
            row = conn.execute("SELECT origin_event_id, origin_session_id FROM stage_events WHERE session_id=? AND seq=1", (fsid1,)).fetchone(); self.assertEqual(row["origin_event_id"], src_events[0]["eventId"]); self.assertEqual(row["origin_session_id"], self.sid)
        self.assertEqual(world_digest(f1["world"]), world_digest(self.service.get_world(self.sid, first_head)["world"])); self.assertEqual(f1["stateVersion"], f1["world"]["version"])
        self.assertEqual(f1["memories"]["copied"], len([m for m in src_mem if (m["sourceEventEnd"] or 0) <= first_head or (m["sourceEventEnd"] is None and m["sourceTick"] <= f1["world"]["tick"])]))
        self.assertEqual(self.service.get_session(fsid1)["status"], "waiting_player"); self.assertEqual(self.service.get_session(fsid1)["config"]["forkedFrom"]["atSeq"], first_head); self.assertEqual(self.service.get_session(fsid1)["headSeq"], first_head)
        # fork at latest: all source events/memories; source untouched by fork divergence
        f2 = self.service.fork_session(self.sid, {}); fsid2 = f2["sessionId"]; self.assertEqual((f2["atSeq"], f2["eventsCopied"]), (source_head, len(src_events))); self.assertEqual(f2["stateVersion"], src_world["version"]); self.assertEqual(f2["memories"]["copied"], len(src_mem))
        targets = {m["id"]: m for m in self.service.list_memories(fsid2)["items"]}; self.assertEqual(set(targets), {m["id"] for m in targets.values()}); self.assertTrue(all(m["originSessionId"] == self.sid for m in targets.values())); self.assertFalse(set(targets) & {m["id"] for m in src_mem}); self.assertTrue(all(m["originMemoryId"] in {x["id"] for x in src_mem} for m in targets.values()))
        src_digest = world_digest(self.service.get_world(self.sid, source_head)["world"])
        # continue fork with a fresh tick: only fork appends, source stays byte-identical
        ShowMockHandler.reset(defaults={"a": {"intent": "speak", "dialogue": "「分支里的新台词。」", "emotion": "warm"}, "b": {"intent": "observe", "action": "静听", "emotion": "calm"}}, director=self.director_outputs(), chunks=["分支新一拍。"])
        fd = self.tick(fsid2, content="我在分支里行动。", cid="fork-tick"); self.assertGreater(fd["headSeq"], source_head); self.assertEqual(fd["status"], "waiting_player")
        fevs = self.events(fsid2); self.assertEqual([e["seq"] for e in fevs[:len(src_events)]], [e["seq"] for e in src_events]); self.assertEqual([e["stateVersion"] for e in fevs[:len(src_events)]], [e["stateVersion"] for e in src_events]); self.assertEqual({e["type"] for e in fevs[len(src_events):]} >= {"player.action", "narrative.committed", "time.advanced"}, True)
        self.assertEqual(self.service.get_session(self.sid)["headSeq"], source_head); self.assertEqual(world_digest(self.service.get_world(self.sid, source_head)["world"]), src_digest); self.assertEqual(len(self.events(self.sid)), len(src_events))
        # projections inside copied prefix remain replayable using copied snapshots
        for boundary in (first_head, source_head):
            wf = self.service.get_world(fsid2, boundary)["world"]; self.assertEqual(wf["version"], max(e["stateVersion"] for e in src_events if e["seq"] <= boundary))
            live = self.service.get_world(self.sid, boundary)["world"]; self.assertEqual(world_digest(wf), world_digest(live))
        # target memory edits don't affect source
        tmid = next(iter(targets)); self.service.update_memory(fsid2, tmid, {"status": "retracted"}); self.assertEqual(self.service.list_memories(self.sid, status="retracted")["items"], []); self.assertEqual(next(m for m in self.service.list_memories(self.sid)["items"] if m["id"] == src_mem[0]["id"])["status"], "active"); self.assertEqual(self.service.get_memory(fsid2, tmid)["status"], "retracted") if hasattr(self.service, "get_memory") else None

    def test_02_archive_export_redacts_secrets_detects_tamper_and_import_continues(self):
        self.tick(cid="ar-1"); d2 = self.tick(content="我检查铜灯。", cid="ar-2"); sid = self.sid; before = self.events(); world_before = self.service.get_world(sid)["world"]; mem_before = self.service.list_memories(sid)["items"]; calls_before = self.service.get_calls(sid, 500)
        bundle = self.service.export_archive(sid); raw = json.dumps(bundle, ensure_ascii=False)
        self.assertEqual(bundle["schema"], ARCHIVE_SCHEMA); self.assertEqual(bundle["checksum"], _digest({k: v for k, v in bundle.items() if k != "checksum"})); self.assertEqual(len(bundle["events"]), len(before)); self.assertEqual(len(bundle["memories"]), len(mem_before)); self.assertEqual(len(bundle["calls"]), len(calls_before)); self.assertEqual(world_digest(bundle["world"]), world_digest(world_before))
        # no API key / secret header value / credential key name in archive
        for forbidden in ("sk-chat-secret-XYZ", "super-secret-token-999", "Authorization", '"apiKey"', '"api_key"', "X-Custom-Token"):
            self.assertNotIn(forbidden, raw, f"archive leaked {forbidden}")
        self.assertNotIn("visible-trace", raw, "default archive redacts every custom header value")
        self.assertEqual(bundle["config"]["resolvedRoutes"]["character"]["extraHeaders"], {})
        # tampering detected
        bad = copy.deepcopy(bundle); bad["title"] = "被篡改"; 
        with self.assertRaises(ArchiveError): self.service.import_archive(bad)
        bad2 = copy.deepcopy(bundle); bad2["config"]["resolvedRoutes"]["character"]["apiKey"] = "injected-leak"; bad2["checksum"] = _digest({k: v for k, v in bad2.items() if k != "checksum"})
        with self.assertRaises(ArchiveError): self.service.import_archive(bad2)
        bad3 = copy.deepcopy(bundle); bad3["events"][0]["seq"] = 99; bad3["checksum"] = _digest({k: v for k, v in bad3.items() if k != "checksum"})
        with self.assertRaises(ArchiveError): self.service.import_archive(bad3)
        # import into same DB as new independent session
        # round-trip through plain JSON like a real browser download/upload (0.0 -> 0 number canonicalization)
        transported = json.loads(json.dumps(bundle, ensure_ascii=False)); self.assertEqual(transported["checksum"], _digest({k: v for k, v in transported.items() if k != "checksum"}))
        imported = self.service.import_archive({"archive": transported, "title": "导入副本"})
        isid = imported["sessionId"]; self.assertNotEqual(isid, sid); self.assertEqual((imported["eventsImported"], imported["memoriesImported"], imported["callsImported"]), (len(before), len(mem_before), len(calls_before)))
        ev2 = self.events(isid); self.assertEqual([(e["seq"], e["type"], e["stateVersion"]) for e in ev2], [(e["seq"], e["type"], e["stateVersion"]) for e in before]); self.assertTrue(all(e["eventId"] not in {x["eventId"] for x in before} for e in ev2))
        w2 = self.service.get_world(isid)["world"]; self.assertEqual(world_digest(w2), world_digest(world_before)); self.assertEqual(self.service.get_session(isid)["status"], "paused" if d2["status"] == "running" else d2["status"]); self.assertEqual(self.service.get_session(isid)["config"]["importedFrom"]["sessionId"], sid)
        self.assertNotIn("sk-chat-secret-XYZ", json.dumps(self.service.get_session(isid)["config"], ensure_ascii=False)); self.assertNotIn("super-secret-token-999", json.dumps(self.service.get_session(isid)["config"], ensure_ascii=False))
        imems = self.service.list_memories(isid)["items"]; self.assertEqual(len(imems), len(mem_before)); self.assertTrue(all(m["originSessionId"] == sid and m["originMemoryId"] in {x["id"] for x in mem_before} for m in imems)); self.assertTrue(all(m["embeddingStatus"] == "pending" for m in imems), "archived without embedding binding re-enqueues jobs")
        # FTS and ACL work on imported session
        vis = next(m for m in imems if "雨声里有暗号" in m["content"] or "拨亮铜灯" in m["content"]); self.assertIn("b", vis["knownBy"])
        self.assertTrue(any(h["memoryId"] == vis["id"] for h in self.service.retrieve_memories(isid, {"actorId": "b", "query": vis["content"], "topK": 8})["hits"]))
        # continue imported session: new events append after imported prefix, source untouched
        ShowMockHandler.reset(defaults={"a": {"intent": "speak", "dialogue": "「归档之后的新话。」", "emotion": "calm"}, "b": {"intent": "observe", "action": "看着", "emotion": "calm"}}, director=self.director_outputs(), chunks=["导入后新一拍。"])
        # imported status copy d2 was waiting_player, so advance works directly
        if self.service.get_session(isid)["status"] == "paused":
            self.service.submit_command(isid, "resume", {}, "imp-res"); time.sleep(0.1)
        before_imp_head = self.service.get_session(isid)["headSeq"]; self.service.submit_command(isid, "advance", {}, "imp-adv"); wait_until(lambda: (lambda s: s if s["status"] == "waiting_player" and s["headSeq"] > before_imp_head else None)(self.service.get_session(isid)), 12, message="imported session did not continue")
        self.assertEqual([(e["seq"], e["type"]) for e in self.events(isid)[:len(before)]], [(e["seq"], e["type"]) for e in before]); self.assertEqual(self.service.get_session(sid)["headSeq"], d2["headSeq"]); self.assertEqual(len(self.events(sid)), len(before))

    def test_03_cost_dashboard_aggregates_usage_by_role_model_actor_version(self):
        self.tick(cid="cost-1"); sid = self.sid
        res = self.service.cost_summary(sid); totals = res["totals"]
        # One tick with an explicit director cast ["a","b"]: director casting call + 2 character calls + 1 narrator call.
        self.assertEqual(res["sessionId"], sid); self.assertEqual(totals["calls"], 4); self.assertEqual(totals["ok"], 4); self.assertEqual(totals["error"], 0); self.assertEqual(totals["cancelled"], 0)
        self.assertEqual(totals["promptTokens"], 30 * 2 + 100 + 40); self.assertEqual(totals["completionTokens"], 10 * 2 + 50 + 10); self.assertEqual(totals["totalTokens"], 40 * 2 + 150 + 50); self.assertGreaterEqual(totals["latencyMs"], 0)
        self.assertEqual(set(res["byRole"]), {"character", "narrator", "director"}); self.assertEqual(res["byRole"]["character"]["calls"], 2); self.assertEqual(res["byRole"]["narrator"]["calls"], 1); self.assertEqual(res["byRole"]["director"]["calls"], 1); self.assertEqual(res["byModel"]["mock-chat"]["calls"], 4)
        # narrator calls are attributed to the tick's main actor: here "b" = 1 character + 1 narrator, "a" = 1 character
        by_actor = res["byActor"]
        self.assertEqual(by_actor["director"]["calls"], 1)
        self.assertEqual(sorted(by_actor[k]["calls"] for k in ("a", "b")), [1, 2])
        self.assertEqual(by_actor["a"]["calls"] + by_actor["b"]["calls"], 3)
        self.assertEqual(sum(v["calls"] for v in by_actor.values()), 4); self.assertTrue({"a", "b", "director"}.issubset(set(by_actor)))
        self.assertTrue(any("@" in k and len(k.split("@")[1]) >= 16 for k in res["byConfigVersion"])); self.assertEqual(sum(v["calls"] for v in res["byConfigVersion"].values()), 4)
        self.assertEqual(res["pricing"]["included"], False); self.assertEqual(res["byStatus"]["ok"]["calls"], 4)
        glob = self.service.cost_summary(None); self.assertGreaterEqual(glob["totals"]["calls"], 4); self.assertIn(sid, glob["bySession"]); self.assertEqual(glob["bySession"][sid]["calls"], 4)

    def test_04_fork_after_embeddings_copies_vector_bytes_without_source_jobs(self):
        # memory fork vector reuse already unit-tested directly; verify archive import preserves base64 embedding when present
        sid = self.sid; mid = self.service.add_memory(sid, {"memoryType": "fact", "content": "可复用向量的归档记忆", "visibility": "public"})["memory"]["id"]
        from backend.stage.memory import pack_vector
        vec = [0.1, 0.2, 0.3, 0.4]; blob = pack_vector(vec)
        from backend.database.connection import connect
        from contextlib import closing
        with closing(connect(self.service.store.db_path)) as conn:
            with conn:
                conn.execute("UPDATE stage_memories SET embedding=?, embedding_model=?, embedding_config_id=?, embedding_dimensions=4, embedding_status='done' WHERE id=?", (blob, "cfg-x:model-y", "cfg-x", mid)); conn.execute("UPDATE stage_memory_jobs SET status='done' WHERE memory_id=?", (mid,))
        bundle = self.service.export_archive(sid); mem = next(m for m in bundle["memories"] if m["id"] == mid); self.assertTrue(mem["hasEmbedding"]); self.assertEqual(len(mem["embeddingBase64"] or ""), 24)
        imp = self.service.import_archive(bundle); imems = self.service.list_memories(imp["sessionId"])["items"]; copy = next(m for m in imems if m["originMemoryId"] == mid); self.assertEqual((copy["embeddingStatus"], copy["embeddingDimensions"], copy["embeddingModel"], copy["hasEmbedding"]), ("done", 4, "cfg-x:model-y", True)); self.assertEqual(self.service.list_memories(imp["sessionId"])["stats"]["jobs"].get("done"), None, "reused vector needs no pending job")


    def test_05_custom_background_is_per_story_validated_and_survives_archive_fork(self):
        import base64
        bg = b"\x89PNG\r\n\x1a\n" + b"itavern-background-fixture" * 3
        data_url = "data:image/png;base64," + base64.b64encode(bg).decode("ascii")
        self.assertIsNone(self.service.get_session(self.sid)["background"])
        for bad in ("data:image/svg+xml;base64," + base64.b64encode(b"<svg/>").decode("ascii"),
                    "data:image/jpeg;base64," + base64.b64encode(bg).decode("ascii"),
                    "data:image/png;base64," + base64.b64encode(b"not-an-image").decode("ascii"), "not-a-data-url"):
            with self.assertRaises(ValueError): self.service.set_background(self.sid, {"dataUrl": bad})
        with self.assertRaises(ValueError): self.service.set_background(self.sid, {"dataUrl": "data:image/png;base64," + base64.b64encode(bg + b"x" * (8 * 1024 * 1024)).decode("ascii")})
        saved = self.service.set_background(self.sid, {"dataUrl": data_url, "filename": r"C:\fakepath\story night.png"})["background"]
        self.assertEqual((saved["mime"], saved["filename"], saved["size"]), ("image/png", "story night.png", len(bg))); self.assertTrue(saved["url"].endswith("?v=" + saved["version"]))
        content = self.service.background_content(self.sid); self.assertEqual((content["data"], content["mime"], content["filename"]), (bg, "image/png", "story night.png"))
        fork = self.service.fork_session(self.sid, {"title": "带背景分支"}); fb = self.service.get_session(fork["sessionId"])["background"]
        self.assertEqual(self.service.background_content(fork["sessionId"])["data"], bg); self.assertNotEqual(fb["version"], saved["version"])
        # Changing the fork does not affect the source story.
        bg2 = b"\xff\xd8\xff\xe0" + b"jpeg-fixture"
        self.service.set_background(fork["sessionId"], {"dataUrl": "data:image/jpeg;base64," + base64.b64encode(bg2).decode("ascii"), "filename": "other.jpg"})
        self.assertEqual(self.service.background_content(self.sid)["data"], bg); self.assertEqual(self.service.background_content(fork["sessionId"])["data"], bg2)
        bundle = self.service.export_archive(self.sid); self.assertEqual(base64.b64decode(bundle["background"]["dataBase64"]), bg)
        imported = self.service.import_archive(bundle); self.assertEqual(self.service.background_content(imported["sessionId"])["data"], bg)
        tampered = copy.deepcopy(bundle); tampered["background"]["dataBase64"] = base64.b64encode(b"<svg/>").decode("ascii"); tampered["checksum"] = _digest({k: v for k, v in tampered.items() if k != "checksum"})
        with self.assertRaises(ArchiveError): self.service.import_archive(tampered)
        self.assertTrue(self.service.delete_background(self.sid)["removed"]); self.assertIsNone(self.service.get_session(self.sid)["background"]); self.assertIsNone(self.service.background_content(self.sid))
        self.service.delete_session(fork["sessionId"]); self.assertIsNone(self.service.get_session(fork["sessionId"])); self.assertIsNone(self.service.store.get_background(fork["sessionId"]))


if __name__ == "__main__":
    unittest.main()
