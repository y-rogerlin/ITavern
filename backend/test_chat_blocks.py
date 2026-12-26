"""v3.1 inline chat media blocks: placement, migration, character ownership, turn binding, cascade and HTTP routes."""
from __future__ import annotations

import base64
import http.client
import json
import os
import sqlite3
import tempfile
import threading
import time
import unittest
from contextlib import closing
from http.server import ThreadingHTTPServer
from unittest.mock import patch

import backend.main as backend_main
from backend.chat_media import ChatMediaError, ChatMediaManager
from backend.chat_blocks import sanitize_placement
from backend.chat_orchestrator import ChatToolOrchestrator
from backend.chat_tools import parse_actions, planner_messages, tool_result_message
from backend.database.connection import connect, transaction
from backend.database.repo import Repo
from backend.test_models import MockModelHandler

FALLBACK = {"slot": "inline", "target": "current_reply", "anchor": "end", "owner": "current_speaker", "characterId": None, "caption": "", "alt": ""}


class FakePlannerResponse:
    def __init__(self, content): self.content = content
    def read(self, n=0): return json.dumps({"choices": [{"message": {"content": self.content}}], "usage": {"prompt_tokens": 5, "completion_tokens": 3, "total_tokens": 8}}).encode("utf-8")
    def close(self): pass


class ChatBlockManagerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        MockModelHandler.requests = []
        cls.upstream = ThreadingHTTPServer(("127.0.0.1", 0), MockModelHandler); cls.upstream.daemon_threads = True
        threading.Thread(target=cls.upstream.serve_forever, daemon=True).start(); cls.uport = cls.upstream.server_port

    @classmethod
    def tearDownClass(cls):
        cls.upstream.shutdown(); cls.upstream.server_close()

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="itavern-chat-blocks-"); self.addCleanup(self.tmp.cleanup)
        self.repo = Repo(self.tmp.name); self.repo.init(); MockModelHandler.requests.clear()
        self.repo.create_character({"id": "c", "name": "块角色"}); self.repo.create_character({"id": "other", "name": "局外角色"})
        self.sid = self.repo.create_session({"charId": "c", "title": "块会话"})["id"]
        self.configs = {}
        for kind in ("image", "tts", "stt"):
            p = self.repo.create_provider({"name": kind + "-blocks", "kind": kind, "baseUrl": f"http://127.0.0.1:{self.uport}/v1", "apiKey": "sk-test-block-secret-123", "model": "mock-" + kind, "timeout": 5, "proxy": "", "extraParams": {}, "extraHeaders": {}, "defaults": {}})
            pr = self.repo.create_preset({"name": kind + "-blocks", "kind": kind, "params": {}, "prompts": []})
            self.configs[kind] = self.repo.create_config({"name": kind + "-blocks", "modelId": p["id"], "presetId": pr["id"]})
        self.repo.save_settings({"chatMedia": {"imageConfigId": self.configs["image"]["id"], "ttsConfigId": self.configs["tts"]["id"], "sttConfigId": self.configs["stt"]["id"]}})
        self.manager = ChatMediaManager(self.repo, start_worker=False, lease_seconds=30)

    def msg(self, role="assistant", content="正文", mid=None, sid=None):
        data = {"role": role, "candidates": [content], "activeSwipe": 0, "included": True}
        if mid:
            data["id"] = mid
        return self.repo.create_message(sid or self.sid, data)

    def image(self, **kw):
        return self.manager.create_job({"sessionId": self.sid, "kind": "image", "prompt": "雨夜港口", **kw})

    def blocks(self, sid=None):
        return self.manager.list_blocks(sid or self.sid)

    def block_for(self, job):
        return next(b for b in self.blocks() if b["jobId"] == job["id"])

    def test_gallery_default_inline_existing_tts_and_stt_skip(self):
        manual = self.image()
        self.assertEqual(manual["blockId"], self.block_for(manual)["id"]); self.assertEqual(manual["placement"]["slot"], "gallery")
        block = self.block_for(manual)
        self.assertEqual((block["kind"], block["slot"], block["ownerType"], block["ownerId"]), ("image", "gallery", "session", self.sid))
        for key in ("triggerMessageId", "targetMessageId", "turnId", "targetCharacterId"): self.assertIsNone(block[key])
        self.assertNotIn("contentUrl", block)
        self.assertEqual((block["status"], block["error"], block["mime"], block["source"], block["automation"]), ("pending", "", "", "image.generate", ""))
        self.assertIsInstance(block["order"], int); self.assertEqual((block["caption"], block["alt"], block["anchor"]), ("", "", "end"))
        self.assertEqual(set(block), {"id", "sessionId", "jobId", "triggerMessageId", "targetMessageId", "turnId", "kind", "ownerType", "ownerId", "targetCharacterId", "slot", "anchor", "caption", "alt", "order", "status", "error", "mime", "source", "automation", "createdAt"})
        self.assertTrue(self.manager.process_next()); done = self.block_for(manual)
        self.assertEqual((done["status"], done["mime"], done["error"]), ("ready", "image/png", "")); self.assertEqual(done["contentUrl"], f"/api/chat/media/{manual['id']}/content")
        self.assertEqual(self.manager.get_job(manual["id"])["blockId"], block["id"])
        dumped = json.dumps(self.blocks(), ensure_ascii=False)
        for forbidden in ("output_data", "input_audio", "b64_json", "sk-test-block-secret-123", "iVBOR", "雨夜港口", "FAKE"): self.assertNotIn(forbidden, dumped)
        self.assertTrue(self.manager.content(manual["id"])["data"].startswith(b"\x89PNG"))

        saved = self.msg("assistant", "已经保存的回复")
        self.repo.save_settings({"chatAutomation": {"autoIllustrate": True, "maxAutoImagesPerSession": 5, "autoImageMinIntervalSeconds": 0}})
        auto = self.image(messageId=saved["id"], prompt="自动插画", automation="illustrate")
        auto_block = self.block_for(auto)
        self.assertEqual((auto_block["kind"], auto_block["slot"], auto_block["ownerType"], auto_block["ownerId"]), ("image", "inline", "message", saved["id"]))
        self.assertEqual((auto_block["targetMessageId"], auto_block["triggerMessageId"], auto_block["turnId"], auto_block["automation"]), (saved["id"], saved["id"], None, "illustrate"))
        self.assertEqual(self.manager.get_job(auto["id"])["placement"]["slot"], "inline")
        self.assertTrue(self.manager.process_next()); self.assertEqual(self.block_for(auto)["status"], "ready")

        with self.assertRaises(ChatMediaError) as missing: self.manager.create_job({"sessionId": self.sid, "kind": "tts", "text": "没有消息"})
        self.assertEqual((missing.exception.status, missing.exception.code), (400, "message_required"))
        tts = self.manager.create_job({"sessionId": self.sid, "kind": "tts", "messageId": saved["id"], "text": "朗读正文", "placement": {"slot": "character_card", "target": "character", "characterId": "c", "anchor": "start", "caption": "语音标题"}})
        tts_block = self.block_for(tts)
        self.assertEqual((tts_block["kind"], tts_block["slot"], tts_block["anchor"], tts_block["ownerType"], tts_block["ownerId"]), ("tts", "inline", "end", "message", saved["id"]))
        self.assertEqual((tts_block["targetMessageId"], tts_block["triggerMessageId"], tts_block["turnId"], tts_block["targetCharacterId"]), (saved["id"], saved["id"], None, None))
        self.assertEqual((tts["placement"]["slot"], tts["placement"]["anchor"], tts["placement"]["owner"], tts_block["caption"]), ("inline", "end", "message", "语音标题"))
        self.assertEqual(tts_block["source"], "tts"); self.assertTrue(self.manager.process_next()); ready = self.block_for(tts)
        self.assertEqual((ready["status"], ready["mime"]), ("ready", "audio/mpeg")); self.assertTrue(ready["contentUrl"].endswith("/content"))

        before = len(self.blocks())
        wav = b"WEBM-fake-voice-input" * 2
        stt = self.manager.create_job({"sessionId": self.sid, "kind": "stt", "messageId": saved["id"], "audioBase64": "data:audio/webm;base64," + base64.b64encode(wav).decode("ascii"), "mimeType": "audio/webm", "filename": "voice.webm"})
        self.assertIsNone(stt["blockId"]); self.assertIsNone(stt["placement"]); self.assertEqual(len(self.blocks()), before, "STT never gets a block by default"); self.assertTrue(self.manager.process_next()); self.assertEqual(self.manager.get_job(stt["id"])["status"], "ready"); self.assertEqual(len(self.blocks()), before)

    def test_character_card_participants_caption_limits_and_unknown_placement_fallback(self):
        card = self.image(placement={"slot": "character_card", "target": "character", "characterId": "c", "anchor": "after_paragraph:2", "caption": "题注" * 200, "alt": "描述" * 300})
        block = self.block_for(card)
        self.assertEqual((block["slot"], block["targetCharacterId"], block["ownerType"], block["ownerId"]), ("character_card", "c", "character", "c"))
        self.assertEqual((block["targetMessageId"], block["triggerMessageId"], block["turnId"], block["anchor"]), (None, None, None, "paragraph:2"))
        self.assertEqual((len(block["caption"]), len(block["alt"])), (300, 500)); self.assertEqual(card["placement"], {"slot": "character_card", "target": "character", "anchor": "paragraph:2", "owner": "character", "characterId": "c", "caption": block["caption"], "alt": block["alt"]})
        alias = self.image(placement={"slot": "character_card", "target": "character"})
        self.assertEqual((self.block_for(alias)["targetCharacterId"], self.block_for(alias)["ownerId"]), ("c", "c"), "target alias character resolves the session character")
        self.assertEqual(sanitize_placement({"slot": "character_card", "target": "character"}, default_character_id="c", participants={"c"})["characterId"], "c")
        self.assertEqual(sanitize_placement({"slot": "inline", "target": "character", "characterId": "c"}, participants={"c"})["slot"], "character_card")

        for bad in ("other", "missing"):
            job = self.image(placement={"slot": "character_card", "target": "character", "characterId": bad, "caption": "应被丢弃"})
            b = self.block_for(job); self.assertEqual((b["slot"], b["ownerType"], b["ownerId"], b["targetCharacterId"], b["caption"]), ("gallery", "session", self.sid, None, ""))
            self.assertEqual(job["placement"], {"slot": "gallery", "target": "current_reply", "anchor": "end", "owner": "current_character", "characterId": None, "caption": "", "alt": ""})
        no_owner = self.image(placement={"slot": "character_card", "target": "current_reply"})
        self.assertEqual(self.block_for(no_owner)["slot"], "gallery")

        existing = self.msg("assistant", "已有回复")
        invalid = [
            {"slot": "floating", "target": "current_reply", "anchor": "end"}, {"slot": "inline", "target": "somewhere", "anchor": "end"},
            {"slot": "inline", "target": "current_reply", "anchor": "after_paragraph:0"}, {"slot": "inline", "target": "current_reply", "anchor": "after_paragraph:100"},
            {"slot": "inline", "target": "current_reply", "anchor": "weird"}, {"slot": "inline", "target": "current_reply", "anchor": "end", "owner": "admin"},
            {"slot": "inline", "target": "current_reply", "anchor": "end", "owner": "character", "characterId": "other"}, {"slot": 3}, {"slot": "inline", "caption": ["x"]}, "not-an-object", ["inline"],
        ]
        for raw in invalid:
            with self.subTest(raw=raw):
                job = self.image(messageId=existing["id"], placement=raw)
                b = self.block_for(job)
                self.assertEqual((b["slot"], b["targetMessageId"], b["anchor"], b["ownerType"], b["ownerId"], b["targetCharacterId"], b["caption"], b["alt"]), ("inline", existing["id"], "end", "message", existing["id"], None, "", ""))
                self.assertEqual(job["placement"], FALLBACK)
        for raw, expected in (("after_paragraph:1", "paragraph:1"), ("paragraph:99", "paragraph:99"), ("after_paragraph:007", "paragraph:7"), ("start", "start")):
            job = self.image(messageId=existing["id"], placement={"anchor": raw})
            self.assertEqual(self.block_for(job)["anchor"], expected); self.assertEqual(job["placement"]["anchor"], expected)

    def test_planner_turn_pending_last_assistant_current_user_and_binding(self):
        pending = self.image(turnId="m-plan-1", placement={"slot": "inline", "target": "current_reply", "anchor": "after_paragraph:3", "caption": "计划插图", "alt": "港口"})
        block = self.block_for(pending)
        self.assertEqual((block["targetMessageId"], block["turnId"], block["ownerType"], block["ownerId"], block["anchor"]), (None, "m-plan-1", "message", "m-plan-1", "paragraph:3"))
        self.assertEqual((block["slot"], block["caption"], block["alt"]), ("inline", "计划插图", "港口"))
        self.assertEqual(pending["placement"]["anchor"], "paragraph:3")
        self.assertEqual(self.manager.bind_turn_matches(self.sid, "m-plan-1"), 0, "no saved message yet")
        self.msg("assistant", "规划回复", mid="m-plan-1")
        self.assertEqual(self.manager.bind_turn_matches(self.sid, "m-plan-1"), 1); bound = self.block_for(pending)
        self.assertEqual((bound["targetMessageId"], bound["turnId"], bound["ownerId"], bound["status"]), ("m-plan-1", "m-plan-1", "m-plan-1", "pending"))
        self.assertEqual(self.manager.bind_turn_matches(self.sid, "m-plan-1"), 0, "binding is idempotent")

        user = self.msg("user", "用户原声", mid="m-user-voice"); self.msg("assistant", "助手较早回复", mid="m-assistant-old")
        by_user = self.image(turnId="m-plan-2", placement={"target": "current_user"})
        ublock = self.block_for(by_user); self.assertEqual((ublock["targetMessageId"], ublock["turnId"], ublock["ownerId"]), (user["id"], None, user["id"]))
        latest_assistant = self.msg("assistant", "最新助手回复", mid="m-assistant-new")
        by_last = self.image(turnId="m-plan-3", placement={"target": "last_assistant"})
        lblock = self.block_for(by_last); self.assertEqual((lblock["targetMessageId"], lblock["turnId"]), (latest_assistant["id"], None))
        pending_last = self.image(turnId="m-plan-4", placement={"target": "last_assistant"})
        self.assertEqual(self.block_for(pending_last)["targetMessageId"], latest_assistant["id"], "existing last assistant wins over pending turn")
        no_turn = self.image(placement={"target": "last_assistant"})
        self.assertEqual(self.block_for(no_turn)["slot"], "gallery", "manual image without messageId or turnId is never lost")

        # Automatic binding only accepts assistant messages; explicit bind-turn validates same-session ownership but allows user targets.
        user_turn_job = self.image(turnId="m-user-turn")
        self.assertEqual(self.block_for(user_turn_job)["turnId"], "m-user-turn")
        self.msg("user", "用户占位", mid="m-user-turn")
        self.assertEqual(self.manager.bind_turn_matches(self.sid, "m-user-turn"), 0); self.assertIsNone(self.block_for(user_turn_job)["targetMessageId"])
        result = self.manager.bind_turn({"sessionId": self.sid, "turnId": "m-user-turn", "messageId": "m-user-turn"})
        self.assertEqual((result["bound"], result["count"], len(result["blocks"])), (1, 1, 1)); explicit = self.block_for(user_turn_job)
        self.assertEqual((explicit["targetMessageId"], explicit["turnId"], explicit["ownerId"], explicit["ownerType"]), ("m-user-turn", "m-user-turn", "m-user-turn", "message"))
        self.assertEqual(self.manager.bind_turn(self.sid, "m-user-turn", "m-user-turn")["bound"], 0)

        other_sid = self.repo.create_session({"charId": "c", "title": "另一会话"})["id"]
        foreign_msg = self.msg("assistant", "别处消息", mid="m-foreign-msg", sid=other_sid)
        foreign = self.manager.create_job({"sessionId": other_sid, "kind": "image", "prompt": "别处", "turnId": "m-shared"})
        shared = self.image(turnId="m-shared"); self.msg("assistant", "本会话回复", mid="m-shared")
        self.assertEqual(self.manager.bind_turn_matches(self.sid, "m-shared"), 1)
        foreign_block = next(b for b in self.blocks(other_sid) if b["jobId"] == foreign["id"])
        self.assertIsNone(foreign_block["targetMessageId"], "other session blocks stay unbound"); self.assertEqual(foreign_block["turnId"], "m-shared")
        for kwargs, code, status in (({"sessionId": "missing", "turnId": "m-shared", "messageId": "m-shared"}, "session_not_found", 404), ({"sessionId": self.sid, "turnId": "m-shared", "messageId": foreign_msg["id"]}, "message_not_found", 404), ({"sessionId": self.sid, "turnId": "", "messageId": "m-shared"}, "binding_required", 400), ({"sessionId": self.sid, "turnId": "m-shared", "messageId": "missing"}, "message_not_found", 404)):
            with self.subTest(kwargs=kwargs), self.assertRaises(ChatMediaError) as err: self.manager.bind_turn(kwargs)
            self.assertEqual((err.exception.code, err.exception.status), (code, status))
        self.assertEqual(self.block_for(shared)["targetMessageId"], "m-shared")
        self.assertIsNone(next(b for b in self.blocks(other_sid) if b["jobId"] == foreign["id"])["targetMessageId"])

    def test_block_status_follows_ready_failed_retry_cancel(self):
        good = self.image(placement={"slot": "gallery"})
        self.assertEqual(self.block_for(good)["status"], "pending"); self.assertTrue(self.manager.process_next()); ready = self.block_for(good)
        self.assertEqual((ready["status"], ready["mime"], bool(ready["contentUrl"])), ("ready", "image/png", True))
        provider = self.repo.get_config(self.configs["image"]["id"])["modelId"]
        self.repo.update_provider(provider, {"baseUrl": "http://127.0.0.1:9/v1", "timeout": 1})
        bad = self.image()
        for _ in range(3): self.assertTrue(self.manager.process_next())
        failed = self.block_for(bad)
        self.assertEqual((failed["status"], failed["error"] != "", "contentUrl" in failed), ("failed", True, False)); self.assertNotIn("sk-test-block-secret-123", failed["error"])
        self.assertEqual(self.manager.retry(bad["id"])["status"], "pending"); retried = self.block_for(bad); self.assertEqual((retried["status"], retried["error"]), ("pending", ""))
        self.assertEqual(self.manager.cancel(bad["id"])["status"], "cancelled"); cancelled = self.block_for(bad); self.assertEqual((cancelled["status"], cancelled["error"], "contentUrl" in cancelled), ("cancelled", "已取消", False))
        self.repo.update_provider(provider, {"baseUrl": f"http://127.0.0.1:{self.uport}/v1", "timeout": 5})
        self.assertEqual(self.manager.retry(bad["id"])["status"], "pending"); self.assertTrue(self.manager.process_next()); final = self.block_for(bad)
        self.assertEqual((final["status"], final["error"], final["mime"], bool(final["contentUrl"])), ("ready", "", "image/png", True))
        self.assertEqual(self.block_for(good)["status"], "ready")

    def test_real_background_worker_updates_ready_block(self):
        job = self.image()
        self.assertEqual(self.block_for(job)["status"], "pending")
        worker = ChatMediaManager(self.repo, start_worker=True, poll_seconds=0.03, lease_seconds=30); worker.start()
        try:
            deadline = time.time() + 8
            while time.time() < deadline and self.block_for(job)["status"] != "ready": time.sleep(0.03)
        finally:
            worker.shutdown()
        self.assertEqual(self.block_for(job)["status"], "ready"); self.assertEqual(self.manager.get_job(job["id"])["blockId"], self.block_for(job)["id"])

    def test_target_message_delete_preserves_gallery_and_session_delete_cascades(self):
        target = self.msg("assistant", "将被删除")
        ready_job = self.image(messageId=target["id"]); self.assertTrue(self.manager.process_next())
        b = self.block_for(ready_job); self.assertEqual((b["slot"], b["targetMessageId"], b["triggerMessageId"]), ("inline", target["id"], target["id"]))
        self.repo.delete_message(self.sid, target["id"]); orphan = self.block_for(ready_job)
        self.assertEqual((orphan["slot"], orphan["ownerType"], orphan["ownerId"], orphan["targetCharacterId"], orphan["status"]), ("gallery", "session", self.sid, None, "ready"))
        self.assertIsNone(orphan["targetMessageId"]); self.assertIsNone(orphan["triggerMessageId"]); self.assertIsNone(orphan["turnId"])
        self.assertEqual(orphan["contentUrl"], f"/api/chat/media/{ready_job['id']}/content", "media stays reachable after its message is deleted")
        card = self.image(placement={"slot": "character_card", "characterId": "c"}); other_sid = self.repo.create_session({"charId": "c", "title": "保留会话"})["id"]
        other_job = self.manager.create_job({"sessionId": other_sid, "kind": "image", "prompt": "保留图片"}); other_block = self.blocks(other_sid)[0]
        self.assertEqual(other_block["jobId"], other_job["id"])
        self.repo.delete_session(self.sid)
        with self.assertRaises(ChatMediaError) as gone: self.blocks(self.sid)
        self.assertEqual((gone.exception.status, gone.exception.code), (404, "session_not_found")); self.assertIsNone(self.manager.get_job(ready_job["id"])); self.assertIsNone(self.manager.get_job(card["id"])); self.assertIsNone(self.manager.content(ready_job["id"]))
        with closing(connect(self.repo.db_path)) as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM chat_media_blocks WHERE session_id=?", (self.sid,)).fetchone()[0], 0)
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM chat_media_jobs WHERE session_id=?", (self.sid,)).fetchone()[0], 0)
        self.assertEqual([b["id"] for b in self.blocks(other_sid)], [other_block["id"]])

    def test_planner_schema_parse_actions_orchestrator_turn_and_tool_summary(self):
        system = planner_messages("画港口", [], image_available=True)[0]["content"]
        for token in ("placement", "presentation hint", "current_reply", "last_assistant", "current_user", "character", "character_card", "gallery", "after_paragraph:N", "characterId", "caption", "inline"):
            self.assertIn(token, system)
        raw = {"actions": [
            {"tool": "image.generate", "arguments": {"prompt": "雨夜港口", "size": "1024x1024", "placement": {
                "slot": "character_card", "target": "character", "characterId": "c", "anchor": "after_paragraph:4", "caption": "题注", "alt": "描述", "extra": "drop"}}}
        ]}
        actions = parse_actions(json.dumps(raw, ensure_ascii=False))
        self.assertEqual(actions[0]["arguments"]["prompt"], "雨夜港口"); self.assertEqual(actions[0]["arguments"]["size"], "1024x1024")
        self.assertEqual(actions[0]["arguments"]["placement"], {"slot": "character_card", "target": "character", "anchor": "paragraph:4", "owner": "character", "characterId": "c", "caption": "题注", "alt": "描述"})
        self.assertEqual(parse_actions('{"actions":[{"tool":"image.generate","arguments":{"prompt":"港口"}}]}')[0]["arguments"], {"prompt": "港口"})
        bad = parse_actions('{"actions":[{"tool":"image.generate","arguments":{"prompt":"港口","placement":{"slot":"floating","target":"elsewhere","owner":"root","anchor":"after_paragraph:0"}}}]}')
        self.assertEqual(bad[0]["arguments"]["placement"], FALLBACK)
        secret_free = tool_result_message({"tool": "image.generate"}, {"id": "cmedia-x", "kind": "image", "status": "pending", "blockId": "cblock-y", "placement": {"slot": "inline", "target": "current_reply", "anchor": "paragraph:2", "owner": "current_speaker", "characterId": None, "caption": "秘密题注"}, "prompt": "秘密提示词", "output_data": b"binary"})
        self.assertEqual(secret_free["role"], "system"); self.assertIn("cblock-y", secret_free["content"]); self.assertIn("paragraph:2", secret_free["content"])
        for hidden in ("秘密题注", "秘密提示词", "binary", "output_data"): self.assertNotIn(hidden, secret_free["content"])

        provider = self.repo.create_provider({"name": "chat-blocks", "kind": "chat", "baseUrl": "http://127.0.0.1:9/v1", "apiKey": "sk-chat-planner-secret", "model": "mock-chat", "timeout": 3, "proxy": "", "extraParams": {}, "extraHeaders": {}, "defaults": {}})
        preset = self.repo.create_preset({"name": "chat-blocks", "kind": "chat", "params": {}, "prompts": []}); config = self.repo.create_config({"name": "chat-blocks", "modelId": provider["id"], "presetId": preset["id"]})
        self.repo.save_settings({"chatTools": {"enabled": True, "plannerConfigId": config["id"], "maxPlannerCallsPerTurn": 1, "maxToolsPerTurn": 2, "maxImageCallsPerTurn": 2}})
        orchestrator = ChatToolOrchestrator(self.repo, self.manager)
        planner_reply = json.dumps({"actions": [{"tool": "image.generate", "arguments": {"prompt": "雨夜港口，铜灯微亮", "placement": {"slot": "inline", "target": "current_reply", "anchor": "after_paragraph:2", "caption": "计划题注"}}}]}, ensure_ascii=False)
        with patch("backend.chat_orchestrator.upstream.open_chat_stream", return_value=(FakePlannerResponse(planner_reply), False, {})):
            result = orchestrator.plan({"sessionId": self.sid, "turnId": "m-orch-turn", "messageId": "m-orch-turn", "userText": "画港口", "recent": [{"role": "assistant", "content": "风很冷。"}]})
        self.assertEqual(result["warning"], ""); self.assertEqual(len(result["jobs"]), 1); job = result["jobs"][0]
        self.assertEqual(result["actions"][0]["arguments"]["placement"]["anchor"], "paragraph:2")
        self.assertTrue(job["blockId"]); self.assertEqual((job["blockId"], job["placement"]["anchor"], job["placement"]["caption"]), (job["blockId"], "paragraph:2", "计划题注"))
        block = self.block_for(job); self.assertEqual((block["targetMessageId"], block["turnId"], block["anchor"], block["caption"], block["ownerType"], block["ownerId"]), (None, "m-orch-turn", "paragraph:2", "计划题注", "message", "m-orch-turn"))
        self.assertIn(job["blockId"], result["toolResults"][0]["content"]); self.assertNotIn("计划题注", result["toolResults"][0]["content"]); self.assertNotIn("雨夜港口", result["toolResults"][0]["content"]); self.assertNotIn("sk-chat-planner-secret", json.dumps(result, ensure_ascii=False))
        self.msg("assistant", "规划器配图所在回复", mid="m-orch-turn"); self.assertEqual(self.manager.bind_turn_matches(self.sid, "m-orch-turn"), 1)
        bound = self.block_for(job); self.assertEqual((bound["targetMessageId"], bound["turnId"], bound["ownerId"], bound["anchor"]), ("m-orch-turn", "m-orch-turn", "m-orch-turn", "paragraph:2"))
        with patch("backend.chat_orchestrator.upstream.open_chat_stream", return_value=(FakePlannerResponse(json.dumps({"actions": [{"tool": "image.generate", "arguments": {"prompt": "无回合占位图"}}]})), False, {})):
            gallery_plan = orchestrator.plan({"sessionId": self.sid, "messageId": "unsaved-local-legacy", "userText": "画港口", "recent": []})
        self.assertEqual(len(gallery_plan["jobs"]), 1); gb = self.block_for(gallery_plan["jobs"][0]); self.assertEqual((gb["slot"], gb["targetMessageId"], gb["turnId"], gb["ownerType"], gb["ownerId"]), ("gallery", None, None, "session", self.sid))

    def _legacy_job(self, conn, jid, kind, status, message_id=None, params=None, output=None, error=""):
        now = f"2026-01-01T00:00:{int(jid[-2:]):02d}+08:00"
        conn.execute("INSERT INTO chat_media_jobs(id,session_id,message_id,kind,status,config_id,config_name,model,prompt,params_json,output_data,output_mime,output_filename,error,attempts,max_attempts,result_json,created_at,updated_at,completed_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                     (jid, self.sid, message_id, kind, status, None, "legacy", "legacy-model", "秘密提示词 sk-legacy-secret", json.dumps(params or {}), output, "image/png" if output else "", "legacy.png" if output else "", error, 0, 3, "{}", now, now, now if status in ("ready", "failed", "cancelled") else None))

    def test_legacy_migration_is_idempotent_and_preserves_status_automation_without_bytes(self):
        saved = self.msg("assistant", "旧消息")
        with closing(connect(self.repo.db_path)) as conn:
            with transaction(conn):
                self._legacy_job(conn, "legacy-img-01", "image", "ready", saved["id"], {"automation": "illustrate"}, sqlite3.Binary(b"\x89PNG\r\n\x1a\nLEGACY-BYTES"))
                self._legacy_job(conn, "legacy-img-02", "image", "pending")
                self._legacy_job(conn, "legacy-img-03", "image", "failed", None, {}, None, "boom sk-legacy-secret")
                self._legacy_job(conn, "legacy-tts-04", "tts", "cancelled", saved["id"], {"automation": "narrate"}, None, "已取消")
                self._legacy_job(conn, "legacy-tts-05", "tts", "pending", None)
                self._legacy_job(conn, "legacy-stt-06", "stt", "ready", saved["id"])
                self._legacy_job(conn, "legacy-img-07", "image", "ready", "missing-message", {}, sqlite3.Binary(b"orphan-bytes"))
        second = ChatMediaManager(self.repo, start_worker=False, lease_seconds=30)
        migrated = second.list_blocks(self.sid); by_job = {b["jobId"]: b for b in migrated}
        self.assertEqual(set(by_job), {"legacy-img-01", "legacy-img-02", "legacy-img-03", "legacy-tts-04", "legacy-img-07"})
        inline = by_job["legacy-img-01"]; self.assertEqual((inline["kind"], inline["slot"], inline["ownerType"], inline["ownerId"], inline["targetMessageId"], inline["triggerMessageId"], inline["turnId"]), ("image", "inline", "message", saved["id"], saved["id"], saved["id"], None))
        self.assertEqual((inline["status"], inline["mime"], inline["source"], inline["automation"], inline["error"]), ("ready", "image/png", "migration", "illustrate", "")); self.assertTrue(inline["contentUrl"].endswith("/content"))
        for jid in ("legacy-img-02", "legacy-img-03", "legacy-img-07"):
            b = by_job[jid]; self.assertEqual((b["slot"], b["ownerType"], b["ownerId"], b["triggerMessageId"], b["targetMessageId"], b["targetCharacterId"], b["turnId"], b["source"]), ("gallery", "session", self.sid, None, None, None, None, "migration"))
        self.assertEqual((by_job["legacy-img-02"]["status"], by_job["legacy-img-02"]["error"], "contentUrl" in by_job["legacy-img-02"]), ("pending", "", False))
        self.assertEqual((by_job["legacy-img-03"]["status"], "legacy-secret" in by_job["legacy-img-03"]["error"], "contentUrl" in by_job["legacy-img-03"]), ("failed", False, False))
        self.assertEqual((by_job["legacy-tts-04"]["kind"], by_job["legacy-tts-04"]["slot"], by_job["legacy-tts-04"]["ownerType"], by_job["legacy-tts-04"]["status"], by_job["legacy-tts-04"]["error"], by_job["legacy-tts-04"]["automation"]), ("tts", "inline", "message", "cancelled", "已取消", "narrate"))
        self.assertEqual(by_job["legacy-tts-04"]["mime"], "")
        self.assertEqual(second.get_job("legacy-img-01")["blockId"], inline["id"]); self.assertEqual(second.get_job("legacy-img-01")["placement"]["slot"], "inline")
        self.assertEqual(second.get_job("legacy-img-02")["placement"]["slot"], "gallery"); self.assertIsNone(second.get_job("legacy-stt-06")["blockId"]); self.assertIsNone(second.get_job("legacy-stt-06")["placement"])
        dumped = json.dumps(migrated, ensure_ascii=False)
        for forbidden in ("LEGACY-BYTES", "orphan-bytes", "output_data", "input_audio", "sk-legacy-secret", "秘密提示词", "iVBOR", "b64_json"): self.assertNotIn(forbidden, dumped)
        self.assertTrue(second.content("legacy-img-01")["data"].endswith(b"LEGACY-BYTES"))
        ids = {b["jobId"]: b["id"] for b in migrated}
        third = ChatMediaManager(self.repo, start_worker=False, lease_seconds=30); again = third.list_blocks(self.sid)
        self.assertEqual(len(again), len(migrated)); self.assertEqual({b["jobId"]: b["id"] for b in again}, ids)
        self.assertEqual(third.blocks.init(), 0, "re-running migration creates nothing")
        with closing(connect(self.repo.db_path)) as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM chat_media_blocks WHERE job_id LIKE 'legacy-%'").fetchone()[0], len(migrated))
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM chat_media_blocks GROUP BY job_id HAVING COUNT(*) > 1").fetchall(), [])
        fresh = third.create_job({"sessionId": self.sid, "kind": "image", "prompt": "迁移后的新任务"}); new_block = next(b for b in third.list_blocks(self.sid) if b["jobId"] == fresh["id"])
        self.assertEqual((new_block["source"], new_block["slot"], new_block["order"]), ("image.generate", "gallery", len(migrated)))


class ChatBlocksApiTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory(prefix="itavern-chat-blocks-api-"); cls.data_dir = os.path.join(cls.tmp.name, "data")
        cls.previous_worker = os.environ.get("LIN_TAVERN_CHAT_MEDIA_WORKER")
        os.environ["LIN_TAVERN_CHAT_MEDIA_WORKER"] = "0"
        try:
            cls.server = backend_main.create_server("127.0.0.1", 0, data_dir=cls.data_dir, auth_enabled=False)
        finally:
            if cls.previous_worker is None: os.environ.pop("LIN_TAVERN_CHAT_MEDIA_WORKER", None)
            else: os.environ["LIN_TAVERN_CHAT_MEDIA_WORKER"] = cls.previous_worker
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True); cls.thread.start(); cls.port = cls.server.server_port
        cls.repo = backend_main.REPO
        cls.repo.create_character({"id": "api-c", "name": "接口角色"}); cls.repo.create_character({"id": "api-other", "name": "接口局外"})
        cls.sid = cls.repo.create_session({"charId": "api-c", "title": "接口会话"})["id"]
        provider = cls.repo.create_provider({"name": "api-image", "kind": "image", "baseUrl": "http://127.0.0.1:9/v1", "apiKey": "sk-api-block-secret", "model": "mock-image", "timeout": 3, "proxy": "", "extraParams": {}, "extraHeaders": {}, "defaults": {}})
        preset = cls.repo.create_preset({"name": "api-image", "kind": "image", "params": {}, "prompts": []})
        cls.image_config = cls.repo.create_config({"name": "api-image", "modelId": provider["id"], "presetId": preset["id"]})
        cls.repo.save_settings({"chatMedia": {"imageConfigId": cls.image_config["id"], "ttsConfigId": None, "sttConfigId": None}})

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown(); cls.server.server_close(); cls.thread.join(timeout=5); cls.tmp.cleanup()

    def call(self, method, path, body=None):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=20)
        raw = json.dumps(body, ensure_ascii=False).encode("utf-8") if body is not None else None
        headers = {"Content-Type": "application/json"} if body is not None else {}
        conn.request(method, path, body=raw, headers=headers); resp = conn.getresponse(); data = resp.read(); status = resp.status; conn.close()
        return status, json.loads(data.decode("utf-8")) if data else None

    def test_media_session_blocks_bind_turn_and_message_endpoints(self):
        status, created = self.call("POST", "/api/chat/media", {"sessionId": self.sid, "kind": "image", "prompt": "接口画廊图", "placement": {"slot": "gallery", "caption": "画廊题注"}})
        self.assertEqual(status, 200, created); job = created["job"]; self.assertTrue(job["blockId"]); self.assertEqual(job["placement"]["slot"], "gallery")
        status, media = self.call("GET", f"/api/chat/media?sessionId={self.sid}"); self.assertEqual(status, 200); self.assertEqual(media["items"][0]["id"], job["id"]); self.assertEqual(media["blocks"][0]["id"], job["blockId"])
        self.assertEqual((media["blocks"][0]["slot"], media["blocks"][0]["caption"], media["blocks"][0]["status"]), ("gallery", "画廊题注", "pending"))
        status, session = self.call("GET", f"/api/sessions/{self.sid}"); self.assertEqual(status, 200); self.assertEqual(session["mediaBlocks"][0]["id"], job["blockId"]); self.assertEqual(session["mediaJobs"][0]["id"], job["id"])
        status, listed = self.call("GET", f"/api/chat/blocks?sessionId={self.sid}&limit=10"); self.assertEqual(status, 200); self.assertEqual([b["id"] for b in listed["items"]], [job["blockId"]]); self.assertEqual([b["id"] for b in listed["blocks"]], [job["blockId"]])
        self.assertEqual(self.call("GET", "/api/chat/blocks")[0], 400); self.assertEqual(self.call("GET", "/api/chat/blocks?sessionId=missing")[0], 404)
        self.assertNotIn("sk-api-block-secret", json.dumps(listed, ensure_ascii=False))

        # Planner-style pending block: POST message save auto-binds only when the assistant placeholder is actually saved under turnId.
        status, planned = self.call("POST", "/api/chat/media", {"sessionId": self.sid, "kind": "image", "prompt": "接口计划图", "turnId": "api-turn-1", "placement": {"target": "current_reply", "anchor": "after_paragraph:2"}}); self.assertEqual(status, 200, planned)
        planned_job = planned["job"]; planned_block = next(b for b in self.call("GET", f"/api/chat/blocks?sessionId={self.sid}")[1]["items"] if b["jobId"] == planned_job["id"])
        self.assertEqual((planned_block["targetMessageId"], planned_block["turnId"], planned_block["anchor"], planned_block["ownerId"]), (None, "api-turn-1", "paragraph:2", "api-turn-1"))
        status, saved = self.call("POST", f"/api/sessions/{self.sid}/messages", {"id": "api-turn-1", "role": "assistant", "candidates": ["接口回复"], "activeSwipe": 0, "included": True}); self.assertEqual(status, 200, saved)
        bound = next(b for b in self.call("GET", f"/api/chat/blocks?sessionId={self.sid}")[1]["items"] if b["jobId"] == planned_job["id"])
        self.assertEqual((bound["targetMessageId"], bound["turnId"], bound["ownerId"]), ("api-turn-1", "api-turn-1", "api-turn-1"))

        # PATCH to an assistant message also binds; a user message with the turn id is not auto-bound.
        status, patch_job = self.call("POST", "/api/chat/media", {"sessionId": self.sid, "kind": "image", "prompt": "补丁绑定图", "turnId": "api-patch-1"}); self.assertEqual(status, 200, patch_job)
        status, _ = self.call("POST", f"/api/sessions/{self.sid}/messages", {"id": "api-patch-1", "role": "user", "content": "临时用户"}); self.assertEqual(status, 200)
        self.assertIsNone(next(b for b in self.call("GET", f"/api/chat/blocks?sessionId={self.sid}")[1]["items"] if b["jobId"] == patch_job["job"]["id"])["targetMessageId"], "user save does not auto-bind")
        status, patched = self.call("PATCH", f"/api/sessions/{self.sid}/messages/api-patch-1", {"role": "assistant"}); self.assertEqual(status, 200, patched); self.assertEqual(patched["role"], "assistant")
        pb = next(b for b in self.call("GET", f"/api/chat/blocks?sessionId={self.sid}")[1]["items"] if b["jobId"] == patch_job["job"]["id"]); self.assertEqual(pb["targetMessageId"], "api-patch-1")

        # Explicit bind-turn validates same-session ownership and allows binding a pending block to a user message.
        status, explicit_job = self.call("POST", "/api/chat/media", {"sessionId": self.sid, "kind": "image", "prompt": "显式绑定图", "turnId": "api-user-1"}); self.assertEqual(status, 200, explicit_job)
        status, _ = self.call("POST", f"/api/sessions/{self.sid}/messages", {"id": "api-user-1", "role": "user", "content": "用户消息"}); self.assertEqual(status, 200)
        self.assertEqual(self.call("POST", "/api/chat/blocks/bind-turn", {"sessionId": self.sid, "turnId": "api-user-1", "messageId": "missing"})[0], 404)
        status, result = self.call("POST", "/api/chat/blocks/bind-turn", {"sessionId": self.sid, "turnId": "api-user-1", "messageId": "api-user-1"}); self.assertEqual(status, 200, result)
        self.assertEqual((result["bound"], len(result["blocks"]), result["blocks"][0]["jobId"], result["blocks"][0]["targetMessageId"]), (1, 1, explicit_job["job"]["id"], "api-user-1"))
        self.assertEqual(self.call("POST", "/api/chat/blocks/bind-turn", {"sessionId": "missing", "turnId": "x", "messageId": "y"})[0], 404)

        # Invalid placement never fails creation; session delete hides blocks and cascades them.
        status, fallback = self.call("POST", "/api/chat/media", {"sessionId": self.sid, "kind": "image", "prompt": "回退图", "messageId": "api-user-1", "placement": {"slot": "bad", "owner": "bad"}}); self.assertEqual(status, 200, fallback)
        fb = next(b for b in self.call("GET", f"/api/chat/blocks?sessionId={self.sid}")[1]["items"] if b["jobId"] == fallback["job"]["id"])
        self.assertEqual((fb["slot"], fb["targetMessageId"], fb["anchor"], fallback["job"]["placement"]), ("inline", "api-user-1", "end", FALLBACK))
        self.assertEqual(self.call("DELETE", f"/api/sessions/{self.sid}")[0], 200)
        self.assertEqual(self.call("GET", f"/api/chat/blocks?sessionId={self.sid}")[0], 404); self.assertEqual(self.call("GET", f"/api/chat/media?sessionId={self.sid}")[0], 404)
        with closing(connect(self.repo.db_path)) as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM chat_media_blocks WHERE session_id=?", (self.sid,)).fetchone()[0], 0)


if __name__ == "__main__": unittest.main()
