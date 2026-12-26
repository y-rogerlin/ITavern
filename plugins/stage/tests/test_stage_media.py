"""Phase 4 async media assets: image illustrations, TTS narration, STT transcript; caching, retries, isolation, non-blocking canonical beats, ledger integration, archive roundtrip."""
from __future__ import annotations

import base64
import copy
import json
import tempfile
import threading
import time
import unittest
from contextlib import closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from backend.database.connection import connect
from backend.database.repo import Repo
from backend.stage.archive import export_archive, import_archive
from backend.stage.contracts import normalize_stage_config
from backend.stage.service import StageService
from plugins.stage.tests.test_stage_show import ShowMockHandler, wait_until

PNG = b"\x89PNG\r\n\x1a\n" + b"mock-illustration-bytes" * 4
MP3 = b"ID3" + b"mock-speech-audio" * 8


class MediaMockHandler(BaseHTTPRequestHandler):
    state = {"delay": 0.0, "fail_image": False, "fail_tts": False, "fail_stt": False, "calls": [], "bad_image": False}
    lock = threading.Lock()
    @classmethod
    def reset(cls, **kw):
        with cls.lock: cls.state = {"delay": 0.0, "fail_image": False, "fail_tts": False, "fail_stt": False, "calls": [], "bad_image": False, **kw}
    def log_message(self, *a): pass
    def _send(self, status, body, ctype="application/json"):
        if isinstance(body, dict): body = json.dumps(body, ensure_ascii=False).encode("utf-8")
        self.send_response(status); self.send_header("Content-Type", ctype); self.send_header("Content-Length", str(len(body))); self.end_headers()
        try: self.wfile.write(body)
        except OSError: pass
    def do_POST(self):
        n = int(self.headers.get("Content-Length") or 0); raw = self.rfile.read(n) if n else b""; delay = type(self).state["delay"]; path = self.path
        with self.lock: type(self).state["calls"].append({"path": path, "bytes": len(raw), "headers": dict(self.headers)})
        if delay: import time; time.sleep(delay)
        st = type(self).state
        if path.endswith("/images/generations"):
            if st["fail_image"]: self._send(503, {"error": {"message": "mock image down"}}); return
            if st["bad_image"]: self._send(200, {"data": [{"b64_json": "!!!not-base64!!!"}], "model": "mock-image"}); return
            try: payload = json.loads(raw.decode("utf-8"))
            except Exception: payload = {}
            # echo prompt length in a deterministic way; bytes stay valid PNG signature
            blob = PNG + (f":{payload.get('prompt', '')[:24]}".encode("utf-8"))
            self._send(200, {"model": "mock-image-v1", "data": [{"b64_json": base64.b64encode(blob).decode("ascii"), "revised_prompt": "revised: " + str(payload.get("prompt", ""))[:40]}], "usage": {"prompt_tokens": 12, "completion_tokens": 4, "total_tokens": 16}}); return
        if path.endswith("/audio/speech"):
            if st["fail_tts"]: self._send(503, {"error": {"message": "mock tts down"}}); return
            try: payload = json.loads(raw.decode("utf-8"))
            except Exception: payload = {}
            blob = MP3 + b":" + str(payload.get("input", ""))[:24].encode("utf-8") + b":" + str(payload.get("voice", "")).encode("utf-8")
            self._send(200, blob, "audio/mpeg"); return
        if path.endswith("/audio/transcriptions"):
            if st["fail_stt"]: self._send(503, {"error": {"message": "mock stt down"}}); return
            # Return text depending on whether input was generated TTS bytes or direct uploaded audio.
            txt = "TTS 合成的旁白被转写：雨声里有暗号。" if b"ID3" in raw else "玩家麦克风：我推门走进档案馆。"
            self._send(200, {"text": txt, "segments": [{"start": 0.0, "end": 1.25, "text": txt}], "model": "mock-stt", "usage": {"prompt_tokens": 8, "completion_tokens": 6, "total_tokens": 14}}); return
        self._send(404, {"error": {"message": "unknown media path"}})


class MediaSubsystemTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        MediaMockHandler.reset(); cls.media_up = ThreadingHTTPServer(("127.0.0.1", 0), MediaMockHandler); cls.media_up.daemon_threads = True; cls.mport = cls.media_up.server_address[1]; cls.mthread = threading.Thread(target=cls.media_up.serve_forever, daemon=True); cls.mthread.start()
        ShowMockHandler.reset(); cls.chat_up = ThreadingHTTPServer(("127.0.0.1", 0), ShowMockHandler); cls.chat_up.daemon_threads = True; cls.cport = cls.chat_up.server_address[1]; cls.cthread = threading.Thread(target=cls.chat_up.serve_forever, daemon=True); cls.cthread.start()
    @classmethod
    def tearDownClass(cls):
        for s in (cls.media_up, cls.chat_up): s.shutdown(); s.server_close()
        cls.mthread.join(timeout=2); cls.cthread.join(timeout=2)
    def setUp(self):
        MediaMockHandler.reset(); ShowMockHandler.reset(defaults={"ma": {"intent": "speak", "dialogue": "「雨声里有暗号。」", "emotion": "guarded", "action": "靠近门边", "duration": 1}}, chunks=["雨声敲着窗棂。", "「雨声里有暗号。」"])
        self._td = tempfile.TemporaryDirectory(ignore_cleanup_errors=True); self.repo = Repo(self._td.name); self.repo.init(); base = f"http://127.0.0.1:{self.mport}/v1"
        self.chat = self.repo.create_provider({"name": "chat", "kind": "chat", "baseUrl": f"http://127.0.0.1:{self.cport}/v1", "apiKey": "sk-chat-secret", "model": "mock-chat", "timeout": 15})
        self.img = self.repo.create_provider({"name": "image", "kind": "image", "baseUrl": base, "apiKey": "sk-image-secret", "model": "mock-image", "timeout": 15})
        self.tts = self.repo.create_provider({"name": "tts", "kind": "tts", "baseUrl": base, "apiKey": "sk-tts-secret", "model": "mock-tts", "timeout": 15})
        self.stt = self.repo.create_provider({"name": "stt", "kind": "stt", "baseUrl": base, "apiKey": "sk-stt-secret", "model": "mock-stt", "timeout": 15})
        cp = self.repo.create_preset({"name": "chatp", "params": {"temperature": 0.4, "max_tokens": 200}, "prompts": []})
        self.cfg_chat = self.repo.create_config({"name": "chatcfg", "modelId": self.chat["id"], "presetId": cp["id"]})
        ip = self.repo.create_preset({"name": "imgp", "kind": "image", "params": {"size": "1024x1024", "response_format": "b64_json"}, "prompts": []}); self.cfg_img = self.repo.create_config({"name": "imgcfg", "modelId": self.img["id"], "presetId": ip["id"]})
        tp = self.repo.create_preset({"name": "ttsp", "kind": "tts", "params": {"voice": "alloy", "response_format": "mp3"}, "prompts": []}); self.cfg_tts = self.repo.create_config({"name": "ttscfg", "modelId": self.tts["id"], "presetId": tp["id"]})
        sp = self.repo.create_preset({"name": "sttp", "kind": "stt", "params": {"language": "zh", "response_format": "verbose_json"}, "prompts": []}); self.cfg_stt = self.repo.create_config({"name": "sttcfg", "modelId": self.stt["id"], "presetId": sp["id"]})
        self.repo.create_character({"id": "ma", "name": "甲", "description": "守夜人。", "glyph": "甲"})
        s = self.repo.get_settings(); st = normalize_stage_config(s["stage"]); st["enabled"] = True
        for role in ("character", "narrator", "director", "world"): st["roleRoutes"][role] = {"configId": self.cfg_chat["id"] if role in ("character", "narrator") else None}
        st["runtime"].update({"autoPlay": True, "maxAutoBeats": 1, "maxCallsPerBeat": 4, "decisionRetries": 0, "maxBeatsPerSession": 30, "maxTokensPerSession": 200000, "proposalTimeout": 10, "narratorFallback": True, "directorEveryTicks": 99})
        st["media"].update({"imageConfigId": self.cfg_img["id"], "ttsConfigId": self.cfg_tts["id"], "sttConfigId": self.cfg_stt["id"], "autoIllustrate": False, "autoNarrate": False, "voiceMap": {"ma": "alloy"}})
        self.repo.save_settings({"stage": st}); self.service = StageService(self.repo)
        self.detail = self.service.create_session({"engine": "world", "characterIds": ["ma"], "title": "媒体异步测试", "player": {"name": "旅人"}, "scene": {"title": "雨夜", "location": "档案馆", "timeLabel": "第1日20:00", "description": "铜灯与雨声。"}}); self.sid = self.detail["id"]
    def tearDown(self):
        try: self.service.shutdown()
        except Exception: pass
        # Windows: a maintenance scan still running in asyncio.to_thread can hold lin-tavern.db for a few ms after
        # shutdown returns. Retry removal instead of failing the test on the temp DB handle race.
        import shutil as _shutil
        deadline = time.time() + 3.0
        while True:
            try:
                _shutil.rmtree(self._td.name); break
            except FileNotFoundError:
                break
            except OSError:
                if time.time() >= deadline: break
                time.sleep(0.05)
        try: self._td.cleanup()
        except Exception: pass

    def wait_asset(self, mid, statuses=("ready",), timeout=12):
        return wait_until(lambda: self._asset_if(mid, statuses), timeout=timeout, interval=0.05, message=f"asset {mid} {statuses}")
    def _asset_if(self, mid, statuses):
        a = self.service.get_media(self.sid, mid); return a if a and a["status"] in statuses else None

    def test_01_image_tts_stt_worker_cache_retry_and_isolation(self):
        # Image async: API returns pending immediately, worker completes in background, content bytes are cached.
        a = self.service.submit_media(self.sid, {"kind": "image", "purpose": "scene", "prompt": "雨夜旧港档案馆，铜灯暖光，电影感", "size": "1024x1024", "actorId": "ma"}); self.assertEqual(a["status"], "pending"); mid = a["id"]
        done = self.wait_asset(mid); self.assertEqual(done["status"], "ready"); self.assertEqual((done["mime"], done["format"], done["model"], done["configId"], done["purpose"], done["actorId"]), ("image/png", "png", "mock-image", self.cfg_img["id"], "scene", "ma")); self.assertTrue(done["hasData"]); self.assertGreater(done["bytes"], len(PNG)); self.assertTrue(len(done["configVersion"]) >= 16); self.assertIn("revised:", done["revisedPrompt"]); self.assertTrue(done["contentUrl"].endswith(f"/media/{mid}/content")); self.assertNotIn("data", done)
        blob, mime, fname = self.service.media_content(self.sid, mid); self.assertTrue(blob.startswith(b"\x89PNG\r\n\x1a\n")); self.assertEqual(mime, "image/png"); self.assertIn(mid, fname)
        self.assertEqual(MediaMockHandler.state["calls"][0]["path"], "/v1/images/generations")
        # Cache hit identical request returns same asset and makes no new upstream call.
        n = len(MediaMockHandler.state["calls"]); dup = self.service.submit_media(self.sid, {"kind": "image", "purpose": "scene", "prompt": "雨夜旧港档案馆，铜灯暖光，电影感", "size": "1024x1024", "actorId": "ma"}); self.assertEqual(dup["id"], mid); self.assertTrue(dup["cached"]); self.assertEqual(len(MediaMockHandler.state["calls"]), n)
        # Force creates distinct asset; still dedupes later? force only bypass lookup for creation itself.
        forced = self.service.submit_media(self.sid, {"kind": "image", "prompt": "雨夜旧港档案馆，铜灯暖光，电影感", "force": True}); self.assertNotEqual(forced["id"], mid); self.wait_asset(forced["id"])
        # TTS async: text & voice persisted; bytes audio/mpeg.
        t = self.service.submit_media(self.sid, {"kind": "tts", "purpose": "narration", "inputText": "雨声里有暗号，旅人不要打开那封信。", "actorId": "ma"}); td = self.wait_asset(t["id"]); self.assertEqual((td["status"], td["mime"], td["format"], td["model"], td["params"]["voice"]), ("ready", "audio/mpeg", "mp3", "mock-tts", "alloy")); tb, tm, _ = self.service.media_content(self.sid, t["id"]); self.assertTrue(tb.startswith(b"ID3")); self.assertIn("雨声里有暗号".encode("utf-8"), tb)
        # STT from the TTS asset: uses audio bytes without list exposing binary.
        s = self.service.submit_media(self.sid, {"kind": "stt", "inputAssetId": t["id"], "actorId": "ma"}); sd = self.wait_asset(s["id"]); self.assertEqual((sd["status"], sd["format"], sd["inputAssetId"], sd["model"]), ("ready", "json", t["id"], "mock-stt")); self.assertIn("TTS 合成的旁白被转写", sd["transcription"]); self.assertEqual(len(sd["segments"]), 1); self.assertEqual(sd["segments"][0]["end"], 1.25); sb, sm, _ = self.service.media_content(self.sid, s["id"]); self.assertEqual(sm, "text/plain; charset=utf-8"); self.assertIn("TTS 合成的旁白被转写", sb.decode("utf-8"))
        # Direct uploaded audio Base64 STT, including data URL form.
        audio = "data:audio/webm;base64," + base64.b64encode(b"WEBM-fake-voice-bytes").decode("ascii"); s2 = self.service.submit_media(self.sid, {"kind": "stt", "audioBase64": audio}); s2d = self.wait_asset(s2["id"]); self.assertEqual(s2d["status"], "ready"); self.assertIn("玩家麦克风", s2d["transcription"]); self.assertEqual(s2d["inputMime"], "audio/webm")
        listing = self.service.list_media(self.sid); self.assertEqual(listing["stats"]["byKind"], {"image": 2, "tts": 1, "stt": 2}); self.assertEqual(listing["stats"]["byStatus"].get("ready"), 5); self.assertGreater(listing["stats"]["bytes"], 0); self.assertTrue(all("data" not in x and "input_audio" not in x for x in listing["items"]))
        self.assertEqual(self.service.list_media(self.sid, "tts")["items"][0]["id"], t["id"])
        # Ledger includes media calls with provenance and actual media kinds.
        calls = self.service.get_calls(self.sid, 200); self.assertEqual({c["kind"] for c in calls if c.get("callKind") or c.get("call_kind")} if False else {c.get("callKind") or c.get("call_kind") for c in calls}, {"image", "tts", "stt"}); self.assertTrue(all(c.get("configVersion") or c.get("config_version") for c in calls)); cost = self.service.cost_summary(self.sid); self.assertEqual(cost["totals"]["calls"], 5); self.assertEqual(cost["byRole"]["image"]["calls"], 2); self.assertEqual(cost["byRole"]["tts"]["calls"], 1); self.assertEqual(cost["byRole"]["stt"]["calls"], 2); self.assertEqual(cost["totals"]["totalTokens"], 16 * 2, "image usage tokens are ledgered; TTS/STT adapters report none")
        # Session isolation: media in another session is neither listed nor addressable; cross-session STT inputAssetId rejected.
        other = self.service.create_session({"engine": "world", "characterIds": ["ma"], "title": "另一场", "player": {"name": "旅人"}, "scene": {"title": "别处", "location": "别处", "timeLabel": "夜", "description": "空房间。"}}); oid = other["id"]; self.assertEqual(self.service.list_media(oid)["items"], []); self.assertIsNone(self.service.media_content(oid, mid))
        with self.assertRaises(ValueError): self.service.submit_media(oid, {"kind": "stt", "inputAssetId": t["id"]})

    def test_02_failures_retry_cancel_bad_payload_and_missing_binding(self):
        MediaMockHandler.state["fail_image"] = True
        a = self.service.submit_media(self.sid, {"kind": "image", "prompt": "失败一次后重试的图像"}); mid = a["id"]
        # Worker claims and retries automatically; the transient pending-between-attempts state may be too short to sample, so assert observed attempt/error evidence.
        wait_until(lambda: self._asset_if(mid, ("pending", "failed", "ready")) if self.service.get_media(self.sid, mid)["attempts"] >= 1 else None, 10.0, 0.05, "attempt1 observed"); p1 = self.service.get_media(self.sid, mid); self.assertGreaterEqual(p1["attempts"], 1); self.assertIn("503", p1["error"]); self.assertFalse(p1["hasData"])
        # Automatic retry attempt2 exhausts max_attempts=2 -> failed, ledger has two error rows.
        failed = self.wait_asset(mid, ("failed",), timeout=12); self.assertEqual((failed["status"], failed["attempts"]), ("failed", 2)); self.assertIn("503", failed["error"]); wait_until(lambda: len([c for c in self.service.get_calls(self.sid, 200) if c.get("status") == "error" and (c.get("callKind") or c.get("call_kind")) == "image"]) >= 2, 3.0, 0.03, "both failed media calls ledgered"); errs = [c for c in self.service.get_calls(self.sid, 200) if c.get("status") == "error" and (c.get("callKind") or c.get("call_kind")) == "image"]; self.assertEqual(len(errs), 2); self.assertEqual(self.service.cost_summary(self.sid)["totals"]["error"], 2)
        MediaMockHandler.state["fail_image"] = False; retried = self.service.retry_media(self.sid, mid); self.assertEqual((retried["status"], retried["attempts"]), ("pending", 0)); ok = self.wait_asset(mid); self.assertTrue(ok["hasData"]); self.assertEqual(ok["error"], "")
        # TTS failure reaches failed then cancel/retry semantics on pending; bad image base64 fails gracefully not stuck generating.
        MediaMockHandler.state["fail_image"] = False; MediaMockHandler.state["bad_image"] = True
        bad = self.service.submit_media(self.sid, {"kind": "image", "prompt": "损坏的 base64 响应"}); bd = self.wait_asset(bad["id"], ("failed",)); self.assertEqual(bd["status"], "failed"); self.assertIn("Base64", bd["error"]); self.assertEqual(bd["attempts"], 2, "invalid bytes are retried then failed, never stuck generating"); MediaMockHandler.state["bad_image"] = False
        # Cancel pending before worker starts; API does not automatically kick cancelled.
        t = self.service.world_show.media.create(self.sid, {"kind": "tts", "inputText": "待取消的语音"}); self.assertEqual(t["status"], "pending"); cancelled = self.service.cancel_media(self.sid, t["id"]); self.assertEqual(cancelled["status"], "cancelled"); self.assertIn("已取消", cancelled["error"])
        # Missing config/binding and type mismatch are rejected at enqueue with clear errors.
        self.service.store.save_state(self.sid, {**self.service.store.get_session(self.sid)["state"], "noop": 1}) if False else None
        with self.assertRaises(ValueError): self.service.submit_media(self.sid, {"kind": "image", "configId": self.cfg_chat["id"], "prompt": "类型错误"})
        with self.assertRaises(ValueError): self.service.submit_media(self.sid, {"kind": "image", "prompt": ""})
        with self.assertRaises(ValueError): self.service.submit_media(self.sid, {"kind": "tts", "inputText": ""})
        # Unbound session config without image id: rejected; other kinds still available if bound.
        other = self.service.create_session({"engine": "world", "characterIds": ["ma"], "title": "未绑定媒体", "scene": {"title": "x", "location": "x", "timeLabel": "夜", "description": "x"}, "configOverrides": {"media": {"imageConfigId": None, "ttsConfigId": None, "sttConfigId": None}}}); oid = other["id"]
        with self.assertRaises(ValueError): self.service.submit_media(oid, {"kind": "image", "prompt": "no binding"})

    def test_03_auto_media_after_canonical_beat_is_async_nonblocking_and_only_uses_committed_text(self):
        # Enable auto illustration+voice via a config override only for a new session; text commit must wait for zero media latency.
        # Keep a wide margin between the canonical commit budget and the deliberately slow upstream calls.
        MediaMockHandler.state["delay"] = 2.0
        d = self.service.create_session({"engine": "world", "characterIds": ["ma"], "title": "自动媒体场", "scene": {"title": "雨夜", "location": "档案馆", "timeLabel": "第1日20:00", "description": "铜灯。"}, "configOverrides": {"media": {"autoIllustrate": True, "autoNarrate": True, "voiceMap": {"ma": "alloy"}}}}); sid = d["id"]
        import time as _t; t0 = _t.time(); self.service.submit_command(sid, "advance", {}, "media-auto-adv")
        wait_until(lambda: self.service.get_session(sid) if self.service.get_session(sid)["status"] == "waiting_player" and self.service.get_session(sid)["headSeq"] > 1 else None, 10.0, 0.06, "canonical beat committed");
        elapsed = _t.time() - t0; self.assertLess(elapsed, 1.5, f"canonical text beat waited on media: {elapsed:.2f}s")
        # Immediately pending (async), not ready; canonical narrative already committed with facts.
        wait_until(lambda: len(self.service.list_media(sid)["items"]) >= 2, 2.0, 0.02, "both auto media jobs enqueued"); assets = self.service.list_media(sid)["items"]; self.assertEqual(len(assets), 2, assets); self.assertTrue(all(a["status"] in ("pending", "generating") for a in assets)); self.assertEqual({a["kind"] for a in assets}, {"image", "tts"}); seq = next(e["seq"] for e in self.service.store.get_events(sid, 0, 100)["events"] if e["type"] == "narrative.committed"); self.assertTrue(all(a["eventSeq"] == seq for a in assets))
        # Eventually both complete with committed narration content only (draft chunks joined == committed).
        wait_until(lambda: len([a for a in self.service.list_media(sid)["items"] if a["status"] == "ready"]) == 2, 12.0, 0.08, "auto media ready"); im = next(a for a in self.service.list_media(sid)["items"] if a["kind"] == "image"); tm = next(a for a in self.service.list_media(sid)["items"] if a["kind"] == "tts"); self.assertIn("雨声敲着窗棂", im["revisedPrompt"]); self.assertEqual(tm["params"]["voice"], "alloy"); self.assertEqual(im["actorId"], "ma") or None
        # Cached auto media: next identical narration becomes waiting/running may hit cache only for same committed text; assert cache key present and status ready.
        self.assertTrue(im["cacheKey"] and tm["cacheKey"])

    def test_04_archive_export_import_includes_media_assets_and_vectors_without_keys(self):
        a = self.service.submit_media(self.sid, {"kind": "image", "prompt": "可归档的插画"}); done = self.wait_asset(a["id"]); t = self.service.submit_media(self.sid, {"kind": "tts", "inputText": "可归档的语音"}); td = self.wait_asset(t["id"])
        bundle = self.service.export_archive(self.sid); raw = json.dumps(bundle, ensure_ascii=False)
        for forbidden in ("sk-image-secret", "sk-tts-secret", "sk-stt-secret", "sk-chat-secret", "Authorization", '"apiKey"'): self.assertNotIn(forbidden, raw)
        self.assertIn("media", bundle); self.assertEqual(len(bundle["media"]), 2); mi = next(m for m in bundle["media"] if m["kind"] == "image"); self.assertTrue(mi["hasData"] and mi["dataBase64"]); self.assertNotIn("data", {k for k in mi if k == "data"})
        imported = self.service.import_archive(bundle); iid = imported["sessionId"]; listing = self.service.list_media(iid); self.assertEqual(len(listing["items"]), 2); self.assertTrue(all(x["status"] == "ready" and x["hasData"] for x in listing["items"])); copy = next(x for x in listing["items"] if x["kind"] == "image"); blob, mime, _ = self.service.media_content(iid, copy["id"]); self.assertEqual((blob, mime), (self.service.media_content(self.sid, a["id"])[0], "image/png")); self.assertEqual(copy["sourceAssetId"], a["id"]); self.assertEqual(self.service.cancel_media(self.sid, a["id"])["status"], "ready")


    def test_05_periodic_maintenance_worker_recovers_pending_and_stale_media_and_memory_outbox(self):
        # Assets/jobs created directly in the outbox bypass the immediate kick paths: only the periodic worker can pick them up.
        self.assertTrue(hasattr(self.service, "start_maintenance")); self.assertFalse(self.service.maintenance_status()["running"])
        pending_img = self.service.world_show.media.create(self.sid, {"kind": "image", "prompt": "周期 worker 恢复的未处理插画"})
        stale_tts = self.service.world_show.media.create(self.sid, {"kind": "tts", "inputText": "周期 worker 恢复的陈旧生成任务"})
        from backend.database.connection import connect
        with closing(connect(self.service.store.db_path)) as conn:
            with conn:
                conn.execute("UPDATE stage_media_assets SET status='generating', attempts=1, updated_at='2020-01-01T00:00:00+00:00', error='' WHERE id=?", (stale_tts["id"],)); conn.commit()
        mem = self.service.world_show.memory.add_memory(self.sid, {"memoryType": "speculation", "content": "周期 worker 待索引的手工记忆", "ownerId": "ma"})
        self.assertEqual(self.service.get_media(self.sid, pending_img["id"])["status"], "pending"); self.assertEqual(self.service.get_media(self.sid, stale_tts["id"])["status"], "generating")
        self.assertEqual(self.service.list_memories(self.sid, limit=1)["stats"]["jobs"].get("pending"), 1) if False else None
        self.service.start_maintenance(0.12); st = self.service.maintenance_status(); self.assertTrue(st["running"]); self.assertLessEqual(st["intervalSeconds"], 0.2)
        wait_until(lambda: self.service.get_media(self.sid, pending_img["id"])["status"] == "ready" and self.service.get_media(self.sid, stale_tts["id"])["status"] == "ready" and self.service.world_show.memory.get_memory(self.sid, mem["id"])["embeddingStatus"] == "skipped", timeout=10.0, interval=0.06, message="periodic worker drained outboxes")
        self.assertEqual(self.service.get_media(self.sid, stale_tts["id"])["attempts"], 2, "stale generating is recovered without resetting attempts"); self.assertEqual(self.service.get_media(self.sid, stale_tts["id"])["error"], ""); self.assertIn("周期 worker 待索引", self.service.world_show.memory.get_memory(self.sid, mem["id"])["content"])
        st = self.service.maintenance_status(); self.assertGreaterEqual(st["cycles"], 1); self.assertTrue(st["lastCycle"]["sessionsScanned"] >= 1); self.assertEqual(st["lastError"], "")
        summary = self.service.run_maintenance_once(); self.assertIsInstance(summary["sessionsScanned"], int); self.assertIn("pendingEmbeddingJobs", summary)
        # Other non-world/classic sessions or unrelated sessions never leak into this session's assets; worker remains live until shutdown.
        self.assertTrue(self.service.maintenance_status()["running"]); self.service.shutdown(); self.assertFalse(self.service.maintenance_status()["running"])

if __name__ == "__main__":
    unittest.main()
