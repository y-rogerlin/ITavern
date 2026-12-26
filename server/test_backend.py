"""Backend integration tests for ITavern (run: python -m unittest server.test_backend -v)."""
from __future__ import annotations

import base64
import http.client
import json
import os
import pathlib
import shutil
import struct
import tempfile
import threading
import unittest
import zlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = pathlib.Path(__file__).resolve().parent.parent
TEST_DATA = tempfile.mkdtemp(prefix="lin-tavern-test-")
os.environ["LIN_TAVERN_DATA_DIR"] = TEST_DATA
os.environ["LIN_TAVERN_AUTH_REQUIRED"] = "0"

from server import http_server, upstream  # noqa: E402


def png_chunk(kind: bytes, data: bytes) -> bytes:
    return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)


def make_png_card(card: dict) -> bytes:
    """A minimal valid 1x1 RGB PNG carrying a base64 ST V2 chara tEXt chunk."""
    ihdr = struct.pack(">IIBBBBB", 1, 1, 8, 2, 0, 0, 0)
    idat = zlib.compress(b"\x00\x10\x0f\x0f")
    text = b"chara\x00" + base64.b64encode(json.dumps(card, ensure_ascii=False).encode("utf-8"))
    return b"\x89PNG\r\n\x1a\n" + png_chunk(b"IHDR", ihdr) + png_chunk(b"tEXt", text) + png_chunk(b"IDAT", idat) + png_chunk(b"IEND", b"")


def card_fixture() -> dict:
    return {
        "spec": "chara_card_v2",
        "spec_version": "2.0",
        "data": {
            "name": "测试角色·恢复版",
            "description": "一个用于后端回归的角色。",
            "personality": "冷静、简洁。",
            "scenario": "旧港雨夜。",
            "first_mes": "雨下大了，你来得正好。",
            "alternate_greetings": ["码头已经封了。"],
            "mes_example": "",
            "creator_notes": "creator notes preview",
            "system_prompt": "系统提示：不要替旅人行动。",
            "post_history_instructions": "结尾留一个小问题。",
            "tags": ["测试", "导入"],
            "creator": "回归测试",
            "character_version": "v1.3",
            "character_book": {
                "name": "内嵌测试书",
                "entries": [
                    {"comment": "钟楼", "keys": ["钟楼"], "content": "钟楼的钟声停在十一点。", "enabled": True, "constant": False, "insertion_order": 10, "position": "before_char"}
                ],
            },
            "extensions": {},
        },
    }


def preset_fixture() -> dict:
    return {
        "name": "恢复版预设",
        "temperature": 0.7,
        "top_p": 0.9,
        "openai_max_tokens": 1024,
        "openai_max_context": 8192,
        "prompts": [
            {"identifier": "main", "name": "主提示词", "role": "system", "content": "你正在扮演 {{char}}。"},
            {"identifier": "charDescription", "name": "Char Description", "role": "system", "content": "{{char_description}}", "marker": True},
        ],
        "prompt_order": [
            {"character_id": 100001, "order": [{"identifier": "main", "enabled": True}, {"identifier": "charDescription", "enabled": True}]}
        ],
    }


class MockUpstreamHandler(BaseHTTPRequestHandler):
    requests: list[dict] = []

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
        self._send_json(200, {"data": [{"id": "mock-model"}]})

    def do_POST(self):
        n = int(self.headers.get("Content-Length") or 0)
        payload = json.loads(self.rfile.read(n).decode("utf-8") or "{}")
        MockUpstreamHandler.requests.append(payload)
        if not payload.get("stream"):
            self._send_json(200, {"choices": [{"message": {"role": "assistant", "content": "你好，来自测试上游。"}}], "usage": {"prompt_tokens": 3, "completion_tokens": 2}})
            return
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        events = [
            {"choices": [{"delta": {"content": "你好，"}}]},
            {"choices": [{"delta": {"content": "来自测试上游。"}}]},
            {"choices": [], "usage": {"prompt_tokens": 42, "completion_tokens": 5, "total_tokens": 47, "prompt_tokens_details": {"cached_tokens": 12}}},
        ]
        for ev in events:
            self.wfile.write(b"data: " + json.dumps(ev, ensure_ascii=False).encode("utf-8") + b"\n\n")
            self.wfile.flush()
        self.wfile.write(b"data: [DONE]\n\n")
        self.wfile.flush()


class ProxyStubHandler(BaseHTTPRequestHandler):
    requests: list[str] = []

    def log_message(self, fmt, *args):
        pass

    def do_GET(self):
        ProxyStubHandler.requests.append(self.path)
        data = json.dumps({"data": [{"id": "via-proxy-model"}]}).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


class BackendTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        MockUpstreamHandler.requests = []
        ProxyStubHandler.requests = []
        cls.upstream = ThreadingHTTPServer(("127.0.0.1", 0), MockUpstreamHandler)
        cls.upstream.daemon_threads = True
        cls.upstream_thread = threading.Thread(target=cls.upstream.serve_forever, daemon=True)
        cls.upstream_thread.start()
        cls.proxy = ThreadingHTTPServer(("127.0.0.1", 0), ProxyStubHandler)
        cls.proxy.daemon_threads = True
        cls.proxy_thread = threading.Thread(target=cls.proxy.serve_forever, daemon=True)
        cls.proxy_thread.start()

        http_server.AUTH.enabled = False
        http_server.STORE.init()
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), http_server.Handler)
        cls.server.daemon_threads = True
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        cls.port = cls.server.server_port

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.upstream.shutdown()
        cls.upstream.server_close()
        cls.proxy.shutdown()
        cls.proxy.server_close()
        shutil.rmtree(TEST_DATA, ignore_errors=True)

    def setUp(self):
        http_server.STORE.reset_state()
        with http_server.PENDING_LOCK:
            http_server.PENDING.clear()
        self.upstream_base = f"http://127.0.0.1:{self.upstream.server_port}/v1"

    def request(self, method: str, path: str, body: bytes | None = None, headers: dict | None = None):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=15)
        conn.request(method, path, body=body, headers=headers or {})
        resp = conn.getresponse()
        data = resp.read()
        status = resp.status
        hdrs = dict(resp.getheaders())
        conn.close()
        return status, hdrs, data

    def upload(self, files: list[tuple[str, bytes]], mime: str = "application/octet-stream"):
        boundary = "----ITavernTestBoundary6f2a"
        chunks = []
        for name, content in files:
            chunks.append(
                f"--{boundary}\r\nContent-Disposition: form-data; name=\"files\"; filename=\"{name}\"\r\n"
                f"Content-Type: {mime}\r\n\r\n".encode("utf-8") + content + b"\r\n"
            )
        chunks.append(f"--{boundary}--\r\n".encode("utf-8"))
        return self.request("POST", "/api/import/preview", b"".join(chunks), {"Content-Type": f"multipart/form-data; boundary={boundary}"})

    def test_01_static_health_state_and_reset(self):
        status, _, data = self.request("GET", "/api/health")
        self.assertEqual(status, 200)
        health = json.loads(data)
        self.assertTrue(health["ok"])
        self.assertIn(health["auth"], ("disabled", "required"))
        status, _, data = self.request("GET", "/")
        self.assertEqual(status, 200)
        self.assertIn("ITavern", data.decode("utf-8"))
        status, _, data = self.request("GET", "/assets/runtime.js")
        self.assertEqual(status, 200)
        self.assertIn("LIN_SERVER_MODE = true", data.decode("utf-8"))
        status, _, data = self.request("GET", "/api/state")
        self.assertEqual(status, 200)
        state = json.loads(data)
        self.assertEqual(state["state"]["characters"]["items"], [])
        rev = state["revision"]
        changed = json.loads(json.dumps(state["state"]))
        changed["view"] = "library"
        status, _, data = self.request("PUT", "/api/state", json.dumps({"state": changed}).encode("utf-8"), {"Content-Type": "application/json"})
        self.assertEqual(status, 200)
        self.assertGreater(json.loads(data)["revision"], rev)
        status, _, data = self.request("GET", "/api/state")
        self.assertEqual(json.loads(data)["state"]["view"], "library")
        status, _, data = self.request("POST", "/api/state/reset", b"{}", {"Content-Type": "application/json"})
        self.assertEqual(status, 400)
        status, _, data = self.request("POST", "/api/state/reset", b'{"confirm": true}', {"Content-Type": "application/json"})
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(data)["state"]["characters"]["items"], [])

    def test_02_real_png_preset_memory_import_and_file_media(self):
        png = make_png_card(card_fixture())
        preset = json.dumps(preset_fixture(), ensure_ascii=False).encode("utf-8")
        memory = "旧港雨夜的值更簿记录：雾灯在十一点亮起，潮汐在午夜退去。".encode("utf-8")
        status, _, data = self.upload([
            ("恢复版角色.png", png),
            ("恢复版_preset.json", preset),
            ("恢复版资料.md", memory),
            ("broken.json", b"{broken"),
        ])
        self.assertEqual(status, 200, data[:500])
        rows = json.loads(data)["rows"]
        self.assertEqual(len(rows), 4)
        by_name = {r["name"]: r for r in rows}
        self.assertEqual(by_name["恢复版角色.png"]["status"], "ready")
        self.assertEqual(by_name["恢复版角色.png"]["type"], "角色卡")
        self.assertEqual(by_name["恢复版角色.png"]["format"], "ST V2 · PNG")
        self.assertIn("一个用于后端回归的角色", by_name["恢复版角色.png"]["previewText"])
        self.assertTrue(by_name["恢复版角色.png"]["hasAvatar"])
        self.assertIn("/api/files/", by_name["恢复版角色.png"]["avatar"])
        self.assertEqual(by_name["恢复版_preset.json"]["status"], "ready")
        self.assertEqual(by_name["恢复版资料.md"]["status"], "ready")
        self.assertEqual(by_name["broken.json"]["status"], "error")

        ready_ids = [r["id"] for r in rows if r["status"] == "ready"]
        status, _, data = self.request("POST", "/api/import/commit", json.dumps({"ids": ready_ids}).encode("utf-8"), {"Content-Type": "application/json"})
        self.assertEqual(status, 200, data[:500])
        result = json.loads(data)
        self.assertTrue(all(x["ok"] for x in result["results"]))
        state = http_server.STORE.get_state()[0]
        chars = state["characters"]["items"]
        self.assertEqual(len(chars), 1)
        ch = chars[0]
        self.assertEqual(ch["name"], "测试角色·恢复版")
        self.assertEqual(ch["version"], "v1.3")
        self.assertEqual(ch["source"]["rawFileId"], by_name["恢复版角色.png"]["fileId"])
        self.assertEqual(state["presets"]["items"][0]["name"], "恢复版预设")
        self.assertEqual(state["presets"]["items"][0]["params"]["temperature"], 0.7)
        book = state["worldbooks"]["items"][0]
        self.assertEqual(book["linkedCharId"], ch["id"])
        self.assertEqual(len(book["entries"]), 1)
        memory_src = [s for s in state["memory"]["sources"] if "恢复版资料" in s["name"]]
        self.assertEqual(len(memory_src), 1)
        status, headers, data = self.request("GET", f"/api/files/{ch['source']['rawFileId']}")
        self.assertEqual(status, 200)
        self.assertIn("image/png", headers.get("Content-Type", ""))
        self.assertEqual(data, png)
        db = http_server.STORE.db_path
        self.assertTrue(db.is_file())
        status, _, data = self.request("GET", "/api/import/recent")
        self.assertEqual(status, 200)
        self.assertTrue(json.loads(data)["imports"])

    def test_03_connection_test_and_streaming_chat_proxy(self):
        connection = {"baseUrl": self.upstream_base, "apiKey": "sk-local-test", "model": "mock-model", "timeout": 20, "proxy": ""}
        payload = {"connection": connection, "params": {"temperature": 0.7, "top_p": 0.9, "max_tokens": 512, "stream": True}, "messages": [{"role": "system", "content": "你正在扮演测试角色。"}, {"role": "user", "content": "你好"}]}
        status, _, data = self.request("POST", "/api/connections/test", json.dumps({"connection": connection}).encode("utf-8"), {"Content-Type": "application/json"})
        self.assertEqual(status, 200)
        result = json.loads(data)
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["models"], ["mock-model"])
        status, headers, data = self.request("POST", "/api/chat/completions", json.dumps(payload, ensure_ascii=False).encode("utf-8"), {"Content-Type": "application/json"})
        self.assertEqual(status, 200, data[:500])
        self.assertIn("text/event-stream", headers.get("Content-Type", ""))
        deltas, usage, done = [], None, False
        for line in data.decode("utf-8").split("\n"):
            if not line.startswith("data: "):
                continue
            ev = json.loads(line[6:])
            if "delta" in ev:
                deltas.append(ev["delta"])
            if "usage" in ev:
                usage = ev["usage"]
            done = done or bool(ev.get("done"))
        self.assertEqual("".join(deltas), "你好，来自测试上游。")
        self.assertEqual(usage["prompt_tokens"], 42)
        self.assertEqual(usage["completion_tokens"], 5)
        self.assertEqual(usage["prompt_tokens_details"]["cached_tokens"], 12)
        self.assertTrue(done)
        self.assertTrue(MockUpstreamHandler.requests)
        sent = MockUpstreamHandler.requests[-1]
        self.assertEqual(sent["model"], "mock-model")
        self.assertEqual(sent["stream_options"], {"include_usage": True})
        self.assertEqual(sent["messages"][0]["role"], "system")

    def test_04_provider_timeout_proxy_validation_and_proxy_routing(self):
        self.assertEqual(upstream.normalize_timeout(None), 120)
        self.assertEqual(upstream.normalize_timeout("45"), 45)
        with self.assertRaises(upstream.UpstreamError):
            upstream.normalize_timeout(0)
        with self.assertRaises(upstream.UpstreamError):
            upstream.normalize_proxy("socks5://127.0.0.1:1080")
        proxy_url = f"http://127.0.0.1:{self.proxy.server_port}"
        connection = {"baseUrl": self.upstream_base, "apiKey": "sk-test", "model": "mock-model", "timeout": 33, "proxy": proxy_url}
        status, _, data = self.request("POST", "/api/connections/test", json.dumps({"connection": connection}).encode("utf-8"), {"Content-Type": "application/json"})
        self.assertEqual(status, 200)
        result = json.loads(data)
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["models"], ["via-proxy-model"])
        self.assertTrue(ProxyStubHandler.requests)
        self.assertTrue(ProxyStubHandler.requests[-1].startswith(f"http://127.0.0.1:{self.upstream.server_port}/v1/models"))
        bad = dict(connection, proxy="ftp://127.0.0.1:1")
        status, _, data = self.request("POST", "/api/connections/test", json.dumps({"connection": bad}).encode("utf-8"), {"Content-Type": "application/json"})
        self.assertEqual(status, 200)
        self.assertFalse(json.loads(data)["ok"])
        bad_timeout = dict(connection, timeout=0)
        status, _, data = self.request("POST", "/api/connections/test", json.dumps({"connection": bad_timeout}).encode("utf-8"), {"Content-Type": "application/json"})
        self.assertEqual(status, 200)
        self.assertFalse(json.loads(data)["ok"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
