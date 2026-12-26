"""Phase B core chat media jobs: real runtime adapters, durable results, retries, cancel, lease fencing."""
from __future__ import annotations

import base64
import tempfile
import threading
import unittest
from contextlib import closing
from http.server import ThreadingHTTPServer

from backend.chat_media import ChatMediaError, ChatMediaManager
from backend.database.connection import connect, transaction
from backend.database.repo import Repo
from backend.test_models import MockModelHandler


class ChatMediaManagerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        MockModelHandler.requests = []
        cls.upstream = ThreadingHTTPServer(("127.0.0.1", 0), MockModelHandler); cls.upstream.daemon_threads = True
        threading.Thread(target=cls.upstream.serve_forever, daemon=True).start(); cls.uport = cls.upstream.server_port

    @classmethod
    def tearDownClass(cls):
        cls.upstream.shutdown(); cls.upstream.server_close()

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="itavern-chat-media-"); self.addCleanup(self.tmp.cleanup)
        self.repo = Repo(self.tmp.name); self.repo.init(); MockModelHandler.requests.clear()
        self.char = self.repo.create_character({"id": "c", "name": "媒体角色"})
        self.session = self.repo.create_session({"charId": "c", "title": "媒体会话"})
        self.configs = {}
        for kind in ("image", "tts", "stt"):
            p = self.repo.create_provider({"name": kind + "-model", "kind": kind, "baseUrl": f"http://127.0.0.1:{self.uport}/v1", "apiKey": "sk-test-media-secret-123", "model": "mock-" + kind, "timeout": 5, "proxy": "", "extraParams": {}, "extraHeaders": {}, "defaults": {}})
            pr = self.repo.create_preset({"name": kind + "-preset", "kind": kind, "params": {}, "prompts": []})
            self.configs[kind] = self.repo.create_config({"name": kind + "-config", "modelId": p["id"], "presetId": pr["id"]})
        self.repo.save_settings({"chatMedia": {"imageConfigId": self.configs["image"]["id"], "ttsConfigId": self.configs["tts"]["id"], "sttConfigId": self.configs["stt"]["id"]}})
        self.manager = ChatMediaManager(self.repo, start_worker=False, lease_seconds=30)

    def sid(self): return self.session["id"]

    def test_explicit_image_tts_stt_run_through_real_runtime_and_persist(self):
        image = self.manager.create_job({"sessionId": self.sid(), "kind": "image", "prompt": "雨夜港口，铜灯微亮", "size": "512x512"})
        self.assertEqual((image["kind"], image["status"], image["configName"], image["model"]), ("image", "pending", "image-config", "mock-image")); self.assertNotIn("contentUrl", image)
        self.assertTrue(self.manager.process_next()); done = self.manager.get_job(image["id"]); self.assertEqual((done["status"], done["mime"], done["attempts"]), ("ready", "image/png", 1)); self.assertTrue(done["contentUrl"].endswith("/content"))
        raw = self.manager.content(image["id"]); self.assertTrue(raw["data"].startswith(b"\x89PNG\r\n\x1a\n")); self.assertEqual(MockModelHandler.requests[-1]["path"], "/v1/images/generations"); self.assertEqual(MockModelHandler.requests[-1]["body"]["size"], "512x512")
        voice_msg = self.repo.create_message(self.sid(), {"role": "assistant", "candidates": ["雨声渐歇，铜灯亮着。"], "activeSwipe": 0, "included": True})
        tts = self.manager.create_job({"sessionId": self.sid(), "kind": "tts", "messageId": voice_msg["id"], "text": "雨声渐歇，铜灯亮着。", "voice": "nova"}); self.assertTrue(self.manager.process_next()); audio = self.manager.get_job(tts["id"])
        self.assertEqual((audio["status"], audio["mime"], audio["model"]), ("ready", "audio/mpeg", "mock-tts")); self.assertEqual(MockModelHandler.requests[-1]["body"]["voice"], "nova"); self.assertTrue(self.manager.content(tts["id"])["data"].startswith(b"\xff\xfb"))
        wav = b"WEBM-fake-voice-input" * 3; stt = self.manager.create_job({"sessionId": self.sid(), "kind": "stt", "audioBase64": "data:audio/webm;base64," + base64.b64encode(wav).decode("ascii"), "mimeType": "audio/webm;codecs=opus", "filename": "../voice.webm"})
        self.assertNotIn("audio", stt); self.assertTrue(self.manager.process_next()); trans = self.manager.get_job(stt["id"])
        self.assertEqual((trans["status"], trans["transcript"], trans["model"]), ("ready", "雨声里有人轻声说话。", "mock-stt")); self.assertEqual(self.manager.content(stt["id"])["data"], wav, "original recording stays available as attachment bytes")
        jobs = self.manager.list_jobs(self.sid()); self.assertEqual({j["kind"] for j in jobs}, {"image", "tts", "stt"}); self.assertTrue(all("output_data" not in j and "input_audio" not in j for j in jobs)); self.assertFalse(self.manager.process_next())
        # Session deletion removes task rows and bytes through the foreign key cascade.
        self.repo.delete_session(self.sid()); self.assertIsNone(self.manager.get_job(image["id"])); self.assertIsNone(self.manager.content(image["id"])); self.assertIsNone(self.manager.get_job(stt["id"])); self.assertIsNone(self.manager.get_job(tts["id"]))

    def test_validation_binding_mismatch_payload_limits_and_message_association(self):
        with self.assertRaises(ChatMediaError): self.manager.create_job({"sessionId": "missing", "kind": "image", "prompt": "x"})
        with self.assertRaises(ChatMediaError): self.manager.create_job({"sessionId": self.sid(), "kind": "video", "prompt": "x"})
        with self.assertRaises(ChatMediaError): self.manager.create_job({"sessionId": self.sid(), "kind": "image", "prompt": "  "})
        with self.assertRaises(ChatMediaError): self.manager.create_job({"sessionId": self.sid(), "kind": "image", "configId": self.configs["tts"]["id"], "prompt": "x"})
        with self.assertRaises(ChatMediaError): self.manager.create_job({"sessionId": self.sid(), "kind": "stt", "audioBase64": "data:text/plain;base64," + base64.b64encode(b"not audio").decode("ascii")})
        with self.assertRaises(ChatMediaError): self.manager.create_job({"sessionId": self.sid(), "kind": "stt", "audioBase64": "data:audio/webm;base64,%%%invalid%%%", "mimeType": "audio/webm"})
        with self.assertRaises(ChatMediaError): self.manager.create_job({"sessionId": self.sid(), "kind": "image", "messageId": "missing-message", "prompt": "x"})
        self.repo.save_settings({"chatMedia": {"imageConfigId": None, "ttsConfigId": None, "sttConfigId": None}})
        with self.assertRaises(ChatMediaError): self.manager.create_job({"sessionId": self.sid(), "kind": "image", "prompt": "x"})
        msg = self.repo.create_message(self.sid(), {"role": "assistant", "candidates": ["一段要朗读的正文"], "activeSwipe": 0, "included": True})
        job = self.manager.create_job({"sessionId": self.sid(), "kind": "tts", "configId": self.configs["tts"]["id"], "messageId": msg["id"], "text": "一段要朗读的正文"})
        self.assertEqual((job["messageId"], job["configId"]), (msg["id"], self.configs["tts"]["id"])); self.assertEqual(self.manager.list_jobs(self.sid())[0]["id"], job["id"])

    def test_retry_cancel_failure_and_lease_fencing_keep_one_winner(self):
        # Upstream failure retries up to max_attempts, records sanitized error, then can be manually retried or cancelled.
        self.repo.update_provider(self.repo.get_config(self.configs["image"]["id"])["modelId"], {"baseUrl": "http://127.0.0.1:9/v1", "timeout": 1})
        failed = self.manager.create_job({"sessionId": self.sid(), "kind": "image", "prompt": "失败任务"})
        for _ in range(3): self.assertTrue(self.manager.process_next())
        row = self.manager.get_job(failed["id"]); self.assertEqual((row["status"], row["attempts"], row["maxAttempts"]), ("failed", 3, 3)); self.assertTrue(row["error"]); self.assertNotIn("sk-test-media-secret-123", row["error"]); self.assertFalse(self.manager.process_next())
        retried = self.manager.retry(failed["id"]); self.assertEqual((retried["status"], retried["attempts"], retried["error"]), ("pending", 0, "")); cancelled = self.manager.cancel(failed["id"]); self.assertEqual(cancelled["status"], "cancelled"); self.assertFalse(self.manager.process_next()); self.assertEqual(self.manager.get_job(failed["id"])["status"], "cancelled"); self.assertEqual(self.manager.retry(failed["id"])["status"], "pending")
        # Two claims after expiry: old token cannot finish, only the newer owner can commit.
        first = self.manager._claim(); self.assertIsNotNone(first); token1 = first["lease_token"]
        with closing(connect(self.manager.db_path)) as conn:
            with transaction(conn): conn.execute("UPDATE chat_media_jobs SET lease_expires_at=0 WHERE id=?", (first["id"],))
        second = self.manager._claim(); self.assertEqual(second["id"], first["id"]); self.assertNotEqual(second["lease_token"], token1); self.assertEqual(second["attempts"], 2)
        self.assertFalse(self.manager._finish(first, token1, status="ready", error="stale result")); self.assertEqual(self.manager.get_job(first["id"])["status"], "generating")
        self.assertTrue(self.manager._finish(second, second["lease_token"], status="ready", output_data=b"winner", output_mime="image/png", output_filename="winner.png", completed_at="now", error="")); final = self.manager.get_job(first["id"]); self.assertEqual((final["status"], final["attempts"], final["error"]), ("ready", 2, "")); self.assertEqual(self.manager.content(first["id"])["data"], b"winner")


    def test_automation_is_disabled_by_default_server_budgeted_deduped_and_cooldown_enforced(self):
        msg1 = self.repo.create_message(self.sid(), {"role": "assistant", "candidates": ["第一条正文"], "activeSwipe": 0, "included": True}); msg2 = self.repo.create_message(self.sid(), {"role": "assistant", "candidates": ["第二条正文"], "activeSwipe": 0, "included": True})
        with self.assertRaises(ChatMediaError) as denied: self.manager.create_job({"sessionId": self.sid(), "kind": "image", "messageId": msg1["id"], "prompt": "插画正文", "automation": "illustrate"})
        self.assertEqual(denied.exception.code, "automation_disabled"); self.assertEqual(self.manager.list_jobs(self.sid()), [])
        with self.assertRaises(ChatMediaError): self.manager.create_job({"sessionId": self.sid(), "kind": "image", "prompt": "无来源", "automation": "illustrate"})
        self.repo.save_settings({"chatAutomation": {"autoIllustrate": True, "autoNarrate": True, "autoImageMinIntervalSeconds": 240, "maxAutoImagesPerSession": 2, "maxAutoSpeechPerSession": 1}})
        first = self.manager.create_job({"sessionId": self.sid(), "kind": "image", "messageId": msg1["id"], "prompt": "插画正文", "automation": "illustrate"}); self.assertEqual((first["automation"], first["status"]), ("illustrate", "pending")); same = self.manager.create_job({"sessionId": self.sid(), "kind": "image", "messageId": msg1["id"], "prompt": "插画正文", "automation": "illustrate"}); self.assertEqual(same["id"], first["id"]); self.assertEqual(len(self.manager.list_jobs(self.sid())), 1, "same source message is deduplicated")
        with self.assertRaises(ChatMediaError) as cool: self.manager.create_job({"sessionId": self.sid(), "kind": "image", "messageId": msg2["id"], "prompt": "另一条", "automation": "illustrate"})
        self.assertEqual(cool.exception.code, "automation_cooldown"); self.repo.save_settings({"chatAutomation": {"autoImageMinIntervalSeconds": 0, "maxAutoImagesPerSession": 1}})
        with self.assertRaises(ChatMediaError) as budget: self.manager.create_job({"sessionId": self.sid(), "kind": "image", "messageId": msg2["id"], "prompt": "另一条", "automation": "illustrate"})
        self.assertEqual(budget.exception.code, "automation_budget_exhausted")
        speech = self.manager.create_job({"sessionId": self.sid(), "kind": "tts", "messageId": msg1["id"], "text": "第一条正文", "automation": "narrate"}); self.assertEqual((speech["automation"], speech["status"]), ("narrate", "pending")); self.assertEqual(self.manager.create_job({"sessionId": self.sid(), "kind": "tts", "messageId": msg1["id"], "text": "第一条正文", "automation": "narrate"})["id"], speech["id"])
        with self.assertRaises(ChatMediaError) as tts_budget: self.manager.create_job({"sessionId": self.sid(), "kind": "tts", "messageId": msg2["id"], "text": "第二条正文", "automation": "narrate"})
        self.assertEqual(tts_budget.exception.code, "automation_budget_exhausted")
        with self.assertRaises(ChatMediaError): self.manager.create_job({"sessionId": self.sid(), "kind": "tts", "messageId": msg2["id"], "text": "x", "automation": "illustrate"})
        # Manual explicit jobs remain independent from automation budgets.
        manual = self.manager.create_job({"sessionId": self.sid(), "kind": "image", "prompt": "手动生图"}); self.assertEqual(manual["automation"], "")


if __name__ == "__main__":
    unittest.main()
