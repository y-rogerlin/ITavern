"""Short reply-options generation: strict parsing, model-route/cache semantics, privacy and failure isolation."""
from __future__ import annotations

import json
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from backend.chat_options import ChatOptionsError, generate_options, options_messages, parse_options
from backend.database.repo import Repo


class OptionsMockHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.0"
    calls: list[dict] = []
    mode = "ok"

    def log_message(self, *args):
        pass

    def do_POST(self):
        raw = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        body = json.loads(raw.decode("utf-8"))
        type(self).calls.append({"headers": dict(self.headers), "body": body})
        if type(self).mode == "error":
            code, obj = 502, {"error": {"message": "upstream failed bearer sk-secret-options"}}
        elif type(self).mode == "invalid":
            code, obj = 200, {"choices": [{"message": {"content": "当然，没问题！"}}], "usage": {"prompt_tokens": 10, "completion_tokens": 3, "total_tokens": 13}}
        else:
            options = ["追问铜灯上的刻字", "先把门掩上再靠近她", "笑着把伞递过去", "安静观察窗外雨势"]
            obj = {"choices": [{"message": {"content": "```json\n" + json.dumps({"options": options}, ensure_ascii=False) + "\n```"}}], "usage": {"prompt_tokens": 40, "completion_tokens": 25, "total_tokens": 65}}
            code = 200
        data = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code); self.send_header("Content-Type", "application/json"); self.send_header("Content-Length", str(len(data))); self.end_headers(); self.wfile.write(data)


class ChatOptionsTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.upstream = ThreadingHTTPServer(("127.0.0.1", 0), OptionsMockHandler); cls.upstream.daemon_threads = True
        threading.Thread(target=cls.upstream.serve_forever, daemon=True).start(); cls.port = cls.upstream.server_port

    @classmethod
    def tearDownClass(cls):
        cls.upstream.shutdown(); cls.upstream.server_close()

    def setUp(self):
        OptionsMockHandler.calls = []; OptionsMockHandler.mode = "ok"
        self.tmp = tempfile.TemporaryDirectory(prefix="itavern-chat-options-"); self.addCleanup(self.tmp.cleanup)
        self.repo = Repo(self.tmp.name); self.repo.init()
        char = self.repo.create_character({"id": "c", "name": "晴汐"})
        self.session = self.repo.create_session({"charId": "c", "title": "晴汐"})
        self.user = self.repo.create_message(self.session["id"], {"role": "user", "candidates": ["没有"], "activeSwipe": 0, "included": True})
        self.assistant = self.repo.create_message(self.session["id"], {"role": "assistant", "candidates": ["她放下茶杯，抬眼看你。"], "activeSwipe": 0, "included": True})
        self.provider = self.repo.create_provider({"name": "对话模型", "kind": "chat", "baseUrl": f"http://127.0.0.1:{self.port}/v1", "apiKey": "sk-secret-options", "model": "mock-options", "timeout": 5, "proxy": "", "extraParams": {}, "extraHeaders": {}, "defaults": {"temperature": 0.4, "max_tokens": 1200}})
        self.preset = self.repo.create_preset({"name": "预设", "kind": "chat", "params": {"temperature": 0.6}, "prompts": []})
        self.config = self.repo.create_config({"name": "配置", "modelId": self.provider["id"], "presetId": self.preset["id"]})
        self.payload = {"sessionId": self.session["id"], "messageId": self.assistant["id"], "configId": self.config["id"]}

    def test_parse_strict_json_and_plain_text_rejection(self):
        self.assertEqual(parse_options('```json\n{"options":["一","二","三","四","五"]}\n```'), ["一", "二", "三", "四"])
        self.assertEqual(parse_options(json.dumps({"options": ["  第一选项  ", "第一选项", "第二选项", "x" * 97, "第三选项"]}, ensure_ascii=False)), ["第一选项", "第二选项", "第三选项"])
        for bad in ("", "不是 JSON", '{"options":["只有一个"]}', '{"options":"不对"}', '{"choices":["一","二"]}'):
            with self.subTest(bad=bad), self.assertRaises(ChatOptionsError) as ctx: parse_options(bad)
        self.assertEqual(ctx.exception.status, 502)

    def test_generates_four_real_model_options_cached_for_same_anchor_and_force_refreshes(self):
        out = generate_options(self.repo, self.payload)
        self.assertEqual(out["count"], 4); self.assertFalse(out["cached"]); self.assertEqual(out["model"], "mock-options")
        self.assertEqual(len(OptionsMockHandler.calls), 1); call = OptionsMockHandler.calls[0]; body = call["body"]
        self.assertEqual(call["headers"]["Authorization"], "Bearer sk-secret-options"); self.assertEqual(body["model"], "mock-options"); self.assertFalse(body["stream"]); self.assertEqual(body["max_tokens"], 360); self.assertEqual(body["temperature"], 0.6)
        self.assertIn("用户：没有", body["messages"][1]["content"]); self.assertIn("助手：她放下茶杯", body["messages"][1]["content"]); self.assertNotIn("{\"options\": [\"追问", body["messages"][1]["content"])
        again = generate_options(self.repo, self.payload); self.assertTrue(again["cached"]); self.assertEqual(again["options"], out["options"]); self.assertEqual(len(OptionsMockHandler.calls), 1)
        force = generate_options(self.repo, {**self.payload, "force": True}); self.assertFalse(force["cached"]); self.assertEqual(len(OptionsMockHandler.calls), 2)
        rows = self.repo.list_chat_calls(self.session["id"], limit=20); self.assertEqual([r["mode"] for r in rows[:2]], ["options", "options"]); self.assertTrue(all(r["status"] == "ok" and r["totalTokens"] == 65 for r in rows[:2]))

    def test_cache_key_changes_with_selected_candidate_and_stale_anchor_is_rejected(self):
        generate_options(self.repo, self.payload)
        self.repo.update_message(self.session["id"], self.assistant["id"], {"candidates": ["她放下茶杯，抬眼看你。", "她轻轻笑了。"], "activeSwipe": 1})
        changed = generate_options(self.repo, self.payload); self.assertFalse(changed["cached"]); self.assertEqual(len(OptionsMockHandler.calls), 2)
        latest = self.repo.create_message(self.session["id"], {"role": "user", "candidates": ["我走过去"], "activeSwipe": 0, "included": True})
        with self.assertRaises(ChatOptionsError) as ctx: generate_options(self.repo, self.payload)
        self.assertEqual(ctx.exception.status, 409); self.assertEqual(ctx.exception.code, "reply_options_not_latest")

    def test_wrong_source_empty_anchor_and_upstream_failure_are_isolated(self):
        image = self.repo.create_provider({"name": "图像", "kind": "image", "baseUrl": f"http://127.0.0.1:{self.port}/v1", "model": "img", "timeout": 5})
        with self.assertRaises(ChatOptionsError) as ctx: generate_options(self.repo, {**self.payload, "directProviderId": image["id"], "configId": None})
        self.assertIn("对话类型", ctx.exception.message); self.assertEqual(ctx.exception.status, 400)
        with self.assertRaises(ChatOptionsError) as ctx: generate_options(self.repo, {**self.payload, "messageId": self.user["id"]})
        self.assertEqual(ctx.exception.status, 409)
        OptionsMockHandler.mode = "error"
        with self.assertRaises(ChatOptionsError) as ctx: generate_options(self.repo, self.payload)
        self.assertNotIn("sk-secret-options", ctx.exception.message); row = self.repo.list_chat_calls(self.session["id"], limit=1)[0]; self.assertEqual(row["status"], "error"); self.assertNotIn("sk-secret-options", row["error"]); self.assertEqual(row["mode"], "options")
        OptionsMockHandler.mode = "invalid"
        with self.assertRaises(ChatOptionsError) as ctx: generate_options(self.repo, {**self.payload, "force": True})
        self.assertEqual(ctx.exception.code, "invalid_reply_options")
        with self.repo.db() as conn: self.assertEqual(conn.execute("SELECT COUNT(*) FROM chat_reply_options").fetchone()[0], 0)

    def test_prompt_is_bounded_and_no_host_secrets_or_system_prompt_are_sent(self):
        msgs = options_messages([{"role": "system", "content": "SECRET"}, {"role": "assistant", "content": "长" * 3000}])
        self.assertIn("严格 JSON", msgs[0]["content"]); self.assertNotIn("SECRET", msgs[1]["content"]); self.assertEqual(len(msgs[1]["content"]), len("助手：") + 1600)


if __name__ == "__main__": unittest.main()
