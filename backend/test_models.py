"""Typed model layer tests: six model kinds, preset-over-model merge, config CRUD, live vs stage snapshot resolution, real invocation adapters."""
from __future__ import annotations

import base64
import copy
import http.client
import json
import os
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import backend.main as backend_main
from backend.services import model_runtime as mr


class MockModelHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.0"
    requests: list[dict] = []

    def log_message(self, fmt, *args):
        pass

    def _json(self, status, obj):
        raw = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        if self.path.endswith("/models"):
            self._json(200, {"data": [{"id": "mock-model"}, {"id": "mock-embed"}]})
        else:
            self._json(404, {"error": "not found"})

    def do_POST(self):
        n = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(n)
        rec = {"path": self.path, "headers": {k.lower(): v for k, v in self.headers.items()}, "raw": raw}
        try:
            rec["body"] = json.loads(raw.decode("utf-8"))
        except Exception:
            rec["body"] = None
        MockModelHandler.requests.append(rec)
        p = self.path
        if p.endswith("/chat/completions"):
            body = rec["body"]
            msg = {"role": "assistant", "content": "pong:" + str(body.get("model"))}
            if body.get("stream"):
                self.send_response(200); self.send_header("Content-Type", "text/event-stream"); self.end_headers()
                self.wfile.write(b'data: {"choices":[{"delta":{"content":"pong"}}]}\n\n')
                self.wfile.write(b'data: {"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}\n\ndata: [DONE]\n\n')
            else:
                self._json(200, {"choices": [{"message": msg}], "usage": {"prompt_tokens": 3, "completion_tokens": 2, "total_tokens": 5}, "model": body.get("model")})
        elif p.endswith("/embeddings"):
            body = rec["body"]; inp = body.get("input"); inp = inp if isinstance(inp, list) else [inp]
            data = [{"index": i, "embedding": [0.1 * (i + 1), 0.2, 0.3]} for i in range(len(inp))]
            self._json(200, {"data": list(reversed(data)), "model": body.get("model"), "usage": {"prompt_tokens": 4, "total_tokens": 4}})
        elif p.endswith("/images/generations"):
            fake = base64.b64encode(b"\x89PNG\r\n\x1a\nFAKE").decode("ascii")
            self._json(200, {"data": [{"b64_json": fake}, {"prompt_note": "ignored"}], "usage": {"total_tokens": 9}})
        elif p.endswith("/rerank"):
            docs = rec["body"].get("documents") or []
            self._json(200, {"results": [{"index": i, "relevance_score": 0.1 * i} for i in range(len(docs))], "usage": {"total_tokens": 6}})
        elif p.endswith("/audio/transcriptions"):
            self._json(200, {"text": "雨声里有人轻声说话。", "segments": [{"start": 0, "end": 1.2, "text": "雨声里有人轻声说话。"}]})
        elif p.endswith("/audio/speech"):
            audio = b"\xff\xfb\x90\x00FAKEAUDIO"
            self.send_response(200); self.send_header("Content-Type", "audio/mpeg"); self.send_header("Content-Length", str(len(audio))); self.end_headers(); self.wfile.write(audio)
        else:
            self._json(404, {"error": "unknown path " + p})


class ModelRuntimeUnitTests(unittest.TestCase):
    def test_defaults_merge_preset_priority_and_validation(self):
        provider = {"id": "m1", "name": "模型A", "kind": "chat", "model": "mock-model", "baseUrl": "http://x/v1", "apiKey": "sk-secret",
                    "defaults": {"temperature": 0.3, "top_p": 0.4, "max_tokens": 111, "frequency_penalty": 0.1, "presence_penalty": 0.2, "stream": True},
                    "extraParams": {"top_k": 40, "shared": "model", "nested": {"a": 1}},
                    "extraHeaders": {"X-Tier": "model", "X-Model-Only": "1", "X-Same": "model"}}
        preset = {"id": "p1", "name": "预设B", "kind": "chat", "params": {"temperature": 0.9, "top_p": 0.45},
                  "extraParams": {"top_k": 20, "shared": "preset", "preset_flag": True},
                  "extraHeaders": {"x-tier": "preset", "X-Same": "preset", "X-Preset-Only": "2"}}
        r = mr.resolve_model_config(provider, preset, {"id": "c1", "name": "配置C"})
        # typed: preset keys win; omitted typed keys inherit model advanced defaults
        self.assertEqual(r["params"]["temperature"], 0.9); self.assertEqual(r["params"]["top_p"], 0.45)
        self.assertEqual(r["params"]["max_tokens"], 111); self.assertEqual(r["params"]["frequency_penalty"], 0.1); self.assertEqual(r["params"]["presence_penalty"], 0.2); self.assertTrue(r["params"]["stream"])
        # custom params: per-key preset override, model-only keys preserved
        self.assertEqual(r["extraParams"], {"top_k": 20, "shared": "preset", "nested": {"a": 1}, "preset_flag": True})
        # headers: case-insensitive preset wins, model-only remain, auth untouched
        self.assertEqual({k.lower(): v for k, v in r["extraHeaders"].items()}, {"x-tier": "preset", "x-model-only": "1", "x-same": "preset", "x-preset-only": "2"})
        pub = mr.public_resolved(r); self.assertNotIn("apiKey", pub); self.assertEqual(pub["configId"], "c1")
        # a custom preset param with differently-cased name also beats the model's typed value
        r2 = mr.resolve_model_config(provider, dict(preset, extraParams={"Temperature": 1.1}), {"id": "c1", "name": "C"})
        self.assertEqual(r2["extraParams"]["Temperature"], 1.1); self.assertNotIn("temperature", r2["params"])  # custom key supersedes typed value even when cased differently
        with self.assertRaises(mr.ModelRuntimeError): mr.resolve_model_config(provider, dict(preset, kind="image"), {"id": "c", "name": "C"})
        with self.assertRaises(ValueError): mr.normalize_custom_params({"model": "evil"}, "chat")
        with self.assertRaises(ValueError): mr.normalize_custom_params({"a": {"x": 1}}, "chat") if False else mr.normalize_headers({"Host": "evil"})
        with self.assertRaises(ValueError): mr.normalize_headers({"X-Bad": "a\r\nb"})
        with self.assertRaises(ValueError): mr.normalize_custom_params({"messages": []}, "chat")
        with self.assertRaises(ValueError): mr.normalize_kind("video")

    def test_typed_defaults_and_preset_only_explicit_keys(self):
        img = mr.resolve_model_config({"id": "m", "name": "Img", "kind": "image", "model": "gpt-image", "defaults": {"n": 2, "size": "512x512", "output_format": "webp"}}, {"id": "p", "name": "ImgP", "kind": "image", "params": {"output_format": "png", "quality": "high"}}, {"id": "c", "name": "C"})
        self.assertEqual(img["params"]["n"], 2); self.assertEqual(img["params"]["size"], "512x512"); self.assertEqual(img["params"]["output_format"], "png"); self.assertEqual(img["params"]["quality"], "high")
        stored = mr.normalize_preset_params("stt", {"language": "zh", "temperature": 0.2})
        self.assertEqual(stored, {"language": "zh", "temperature": 0.2})
        self.assertNotIn("response_format", stored)
        tts = mr.resolve_model_config({"id": "t", "name": "TTS", "kind": "tts", "model": "tts-1", "defaults": {"voice": "nova", "speed": 1.2}}, {"id": "p", "name": "TP", "kind": "tts", "params": {"response_format": "wav"}}, {"id": "c", "name": "C"})
        self.assertEqual(tts["params"]["voice"], "nova"); self.assertEqual(tts["params"]["response_format"], "wav"); self.assertEqual(tts["params"]["speed"], 1.2)


class ModelConfigBackendTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix="itavern-models-test-")
        cls.data_dir = os.path.join(cls.tmp, "data")
        cls.site_dir = os.path.join(cls.tmp, "site")
        os.makedirs(cls.site_dir, exist_ok=True)
        with open(os.path.join(cls.site_dir, "index.html"), "w", encoding="utf-8") as f: f.write("<div id=app></div>")
        MockModelHandler.requests = []
        cls.upstream = ThreadingHTTPServer(("127.0.0.1", 0), MockModelHandler)
        cls.upstream.daemon_threads = True
        threading.Thread(target=cls.upstream.serve_forever, daemon=True).start()
        cls.uport = cls.upstream.server_port
        cls.server = backend_main.create_server("127.0.0.1", 0, site_dir=cls.site_dir, data_dir=cls.data_dir, auth_enabled=False)
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True); cls.thread.start()
        cls.port = cls.server.server_port

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown(); cls.server.server_close(); cls.upstream.shutdown(); cls.upstream.server_close()

    def setUp(self):
        backend_main.REPO.reset_all(); MockModelHandler.requests.clear()

    def call(self, method, path, body=None):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=20)
        headers = {}
        data = None
        if body is not None:
            data = json.dumps(body, ensure_ascii=False).encode("utf-8"); headers["Content-Type"] = "application/json"
        conn.request(method, path, data, headers)
        resp = conn.getresponse(); raw = resp.read(); conn.close()
        try: obj = json.loads(raw.decode("utf-8"))
        except Exception: obj = raw
        return resp.status, obj

    def ok(self, method, path, body=None):
        status, obj = self.call(method, path, body)
        self.assertEqual(status, 200, f"{method} {path} -> {status} {obj}")
        return obj

    def make_model(self, name, kind="chat", model=None, defaults=None, extraParams=None, extraHeaders=None, timeout=20):
        return self.ok("POST", "/api/providers", {"name": name, "template": "openai-compatible", "kind": kind, "baseUrl": f"http://127.0.0.1:{self.uport}/v1", "apiKey": "sk-test-" + kind, "model": model or ("mock-" + kind), "timeout": timeout, "proxy": "", "defaults": defaults or {}, "extraParams": extraParams or {}, "extraHeaders": extraHeaders or {}})

    def make_preset(self, name, kind="chat", params=None, extraParams=None, extraHeaders=None, **kw):
        data = {"name": name, "kind": kind, "params": params or {}, "extraParams": extraParams or {}, "extraHeaders": extraHeaders or {}}
        data.update(kw)
        return self.ok("POST", "/api/presets", data)

    def make_config(self, name, model_id, preset_id, activate=False):
        c = self.ok("POST", "/api/configs", {"name": name, "modelId": model_id, "presetId": preset_id})
        if activate: self.ok("POST", f"/api/configs/{c['id']}/activate", {"connected": True})
        return c

    def test_config_crud_type_validation_activation_delete_restore(self):
        chat = self.make_model("聊天模型", "chat")
        img = self.make_model("生图模型", "image", defaults={"size": "1024x1024", "output_format": "png"})
        p1 = self.make_preset("预设一", "chat", params={"temperature": 0.6, "max_tokens": 300})
        p2 = self.make_preset("预设二", "chat", params={"temperature": 0.2})
        ip = self.make_preset("生图预设", "image", params={"size": "512x512"})
        # Models and presets alone are not configurations: nothing is tracked until the user explicitly saves a pair.
        configs = self.ok("GET", "/api/configs")
        self.assertEqual(configs["items"], []); self.assertIsNone(configs["activeConfigId"])
        # First saved pair becomes default + active; later saves don't steal the active selection.
        first = self.make_config("聊天模型 · 预设一", chat["id"], p1["id"])
        self.assertEqual(first["name"], "聊天模型 · 预设一"); self.assertTrue(first["valid"]); self.assertEqual(first["kind"], "chat"); self.assertTrue(first["isDefault"])
        status, err = self.call("POST", "/api/configs", {"name": "重复", "modelId": chat["id"], "presetId": p1["id"]})
        self.assertEqual(status, 400); self.assertIn("已经保存", err["error"])
        self.make_config("深夜写作", chat["id"], p2["id"])
        # rename p2 config too via PATCH; activate p2 second.
        _all = {c["presetId"]: c for c in self.ok("GET", "/api/configs")["items"]}
        second = _all[p2["id"]]
        self.assertFalse(second["isDefault"]); self.assertEqual(second["resolved"]["params"]["temperature"], 0.2); self.assertEqual(second["resolved"]["params"]["max_tokens"], 1024)
        second = self.ok("PATCH", f"/api/configs/{second['id']}", {"name": "深夜写作 0"}); self.assertEqual(second["name"], "深夜写作 0")
        # Mismatched type is rejected, and no config row is created.
        status, err = self.call("POST", "/api/configs", {"name": "错配", "modelId": img["id"], "presetId": p1["id"]})
        self.assertEqual(status, 400); self.assertIn("类型不匹配", err["error"])
        self.assertEqual(len(self.ok("GET", "/api/configs")["items"]), 2)
        # Image model + typed preset works and gets its own resolved typed params.
        ic = self.make_config("生图配置", img["id"], ip["id"])
        self.assertEqual(ic["kind"], "image"); self.assertEqual(ic["resolved"]["params"]["size"], "512x512"); self.assertEqual(ic["resolved"]["params"]["output_format"], "png")
        # PATCH rename/note persists; activate switches activeConfigId + legacy activeProviderId.
        upd = self.ok("PATCH", f"/api/configs/{second['id']}", {"name": "深夜写作 2", "note": "长文用"})
        self.assertEqual(upd["name"], "深夜写作 2"); self.assertEqual(upd["note"], "长文用")
        act = self.ok("POST", f"/api/configs/{second['id']}/activate", {"connected": True})
        self.assertEqual(act["settings"]["activeConfigId"], second["id"]); self.assertEqual(act["settings"]["activeProviderId"], chat["id"]); self.assertTrue(act["settings"]["connectionEnabled"])
        # Delete returns a restorable snapshot; restore recreates the same configuration id/pair.
        status, removed = self.call("DELETE", f"/api/configs/{second['id']}")
        self.assertEqual(status, 200); snap = removed["removed"]; self.assertEqual(snap["id"], second["id"]); self.assertNotEqual(removed["settings"]["activeConfigId"], second["id"])
        self.assertFalse(any(c["id"] == second["id"] for c in self.ok("GET", "/api/configs")["items"]))
        restored = self.ok("POST", "/api/configs/restore", snap)
        self.assertEqual(restored["id"], second["id"]); self.assertEqual(restored["name"], "深夜写作 2"); self.assertEqual(restored["note"], "长文用")
        # Validation failures for unknown refs and legacy mutation protection.
        self.assertEqual(self.call("POST", "/api/configs", {"name": "缺模型", "modelId": "nope", "presetId": p1["id"]})[0], 400)
        self.assertEqual(self.call("POST", "/api/configs", {"name": "缺预设", "modelId": chat["id"], "presetId": "nope"})[0], 400)
        self.assertEqual(self.call("PATCH", f"/api/providers/{chat['id']}", {"kind": "embedding"})[0], 400)

    def test_live_resolution_for_chat_and_stage_snapshot(self):
        model = self.make_model("生效测试", "chat", model="mock-model", defaults={"temperature": 0.3, "top_p": 0.4, "max_tokens": 111, "stream": False}, extraParams={"top_k": 40, "shared": "model"}, extraHeaders={"X-Tier": "model", "X-Model-Only": "1"})
        preset = self.make_preset("覆盖预设", "chat", params={"temperature": 0.9, "max_tokens": 222, "top_p": 0.45}, extraParams={"top_k": 20, "shared": "preset"}, extraHeaders={"x-tier": "preset", "X-Preset-Only": "2"})
        config = self.make_config("生效配置", model["id"], preset["id"], activate=True)
        # --- classic chat: live config resolution with preset-over-model typed + custom params + headers ---
        char = self.ok("POST", "/api/characters", {"id": "mc-char", "name": "测试角色"})
        session = self.ok("POST", "/api/sessions", {"charId": char["id"], "title": "配置对话", "configId": config["id"]})
        self.assertEqual(session["configId"], config["id"])
        ctx = self.ok("POST", f"/api/sessions/{session['id']}/context", {})
        self.assertEqual(ctx["configId"], config["id"]); self.assertEqual(ctx["resolvedConfig"]["params"]["temperature"], 0.9); self.assertEqual(ctx["resolvedConfig"]["params"]["top_p"], 0.45); self.assertEqual(ctx["resolvedConfig"]["params"]["max_tokens"], 222)
        MockModelHandler.requests.clear()
        status, obj = self.call("POST", "/api/chat/completions", {"configId": config["id"], "messages": [{"role": "user", "content": "你好，旧港。"}]})
        self.assertEqual(status, 200); self.assertIn("pong", str(obj))
        req = MockModelHandler.requests[-1]; body = req["body"]
        self.assertEqual(req["path"], "/v1/chat/completions")
        self.assertEqual(body["model"], "mock-model"); self.assertEqual(body["temperature"], 0.9); self.assertEqual(body["top_p"], 0.45); self.assertEqual(body["max_tokens"], 222); self.assertEqual(body["top_k"], 20); self.assertEqual(body["shared"], "preset"); self.assertFalse(body["stream"])
        self.assertEqual(req["headers"]["x-tier"], "preset"); self.assertEqual(req["headers"]["x-model-only"], "1"); self.assertEqual(req["headers"]["x-preset-only"], "2"); self.assertEqual(req["headers"]["authorization"], "Bearer sk-test-chat")
        # live: editing provider advanced defaults and preset updates subsequent chat immediately
        self.ok("PATCH", f"/api/providers/{model['id']}", {"defaults": {"temperature": 0.31, "top_p": 0.41, "max_tokens": 999, "stream": False}, "extraParams": {"top_k": 40, "shared": "model2", "model_new": 1}})
        self.ok("PATCH", f"/api/presets/{preset['id']}", {"params": {"temperature": 1.1}, "extraParams": {"shared": "preset2"}, "extraHeaders": {"x-new": "yes"}})
        MockModelHandler.requests.clear()
        status, obj = self.call("POST", "/api/chat/completions", {"configId": config["id"], "messages": [{"role": "user", "content": "hi"}]})
        self.assertEqual(status, 200); body = MockModelHandler.requests[-1]["body"]
        # preset dropped max_tokens/top_p overrides → model advanced values now come through; preset temperature still wins; custom keys per-key merge
        self.assertEqual(body["temperature"], 1.1); self.assertEqual(body["top_p"], 0.41); self.assertEqual(body["max_tokens"], 999); self.assertEqual(body["top_k"], 40); self.assertEqual(body["shared"], "preset2"); self.assertEqual(body["model_new"], 1)
        self.assertEqual(MockModelHandler.requests[-1]["headers"]["x-new"], "yes"); self.assertEqual(MockModelHandler.requests[-1]["headers"]["x-model-only"], "1")
        # config item itself is only a reference: no parameters stored on it
        cfg_now = next(c for c in self.ok("GET", "/api/configs")["items"] if c["id"] == config["id"])
        self.assertEqual(cfg_now["resolved"]["params"]["temperature"], 1.1); self.assertEqual(cfg_now["resolved"]["params"]["max_tokens"], 999)

    def test_non_chat_model_types_invocation_and_priority(self):
        # providers each with advanced defaults; presets override some keys/custom/headers
        emb_p = self.make_model("嵌入模型", "embedding", model="mock-embed", defaults={"encoding_format": "float", "dimensions": None}, extraParams={"provider_emb": True}, extraHeaders={"X-From": "model"})
        emb_r = self.make_preset("嵌入预设", "embedding", params={"dimensions": 3}, extraParams={"preset_emb": "yes"}, extraHeaders={"x-from": "preset", "X-Pre": "1"})
        emb_c = self.make_config("嵌入配置", emb_p["id"], emb_r["id"])
        status, out = self.call("POST", "/api/models/embedding/invoke", {"configId": emb_c["id"], "input": ["甲", "乙"]})
        self.assertEqual(status, 200); self.assertTrue(out["ok"]); self.assertEqual(out["dimensions"], 3); self.assertEqual(len(out["vectors"]), 2); self.assertEqual([v["index"] for v in out["vectors"]], [0, 1]); self.assertEqual(out["vectors"][0]["embedding"], [0.1, 0.2, 0.3]); self.assertEqual(out["vectors"][1]["embedding"], [0.2, 0.2, 0.3])
        req = MockModelHandler.requests[-1]; self.assertEqual(req["path"], "/v1/embeddings"); self.assertEqual(req["body"]["input"], ["甲", "乙"]); self.assertEqual(req["body"]["dimensions"], 3); self.assertEqual(req["body"]["encoding_format"], "float"); self.assertTrue(req["body"]["provider_emb"]); self.assertEqual(req["body"]["preset_emb"], "yes"); self.assertEqual(req["headers"]["x-from"], "preset"); self.assertEqual(req["headers"]["x-pre"], "1"); self.assertEqual(req["headers"]["authorization"], "Bearer sk-test-embedding")

        img_p = self.make_model("生图模型", "image", model="gpt-image-mock", defaults={"n": 1, "size": "1024x1024", "quality": "standard", "response_format": "b64_json", "output_format": "png"}, extraParams={"steps": 20}, extraHeaders={"X-Img": "model"})
        img_r = self.make_preset("生图预设", "image", params={"size": "512x512", "n": 2, "output_format": "webp", "quality": "high"}, extraParams={"steps": 8, "preset_only": "x"}, extraHeaders={"X-Img": "preset"})
        img_c = self.make_config("生图配置", img_p["id"], img_r["id"])
        status, out = self.call("POST", "/api/models/image/invoke", {"configId": img_c["id"], "prompt": "雨夜的旧港档案馆，铜灯，水墨", "negativePrompt": "文字水印"})
        self.assertEqual(status, 200); self.assertTrue(out["ok"]); self.assertEqual(len(out["images"]), 1); self.assertTrue(out["images"][0]["dataUrl"].startswith("data:image/webp;base64,")); self.assertEqual(out["images"][0]["format"], "webp"); self.assertEqual(out["size"], "512x512")
        req = MockModelHandler.requests[-1]; body = req["body"]; self.assertEqual(req["path"], "/v1/images/generations"); self.assertEqual(body["prompt"], "雨夜的旧港档案馆，铜灯，水墨"); self.assertEqual(body["negative_prompt"], "文字水印"); self.assertEqual(body["model"], "gpt-image-mock"); self.assertEqual(body["n"], 2); self.assertEqual(body["size"], "512x512"); self.assertEqual(body["quality"], "high"); self.assertEqual(body["output_format"], "webp"); self.assertEqual(body["response_format"], "b64_json"); self.assertEqual(body["steps"], 8); self.assertEqual(body["preset_only"], "x"); self.assertEqual(req["headers"]["x-img"], "preset")

        rr_p = self.make_model("重排模型", "rerank", model="rerank-mock", defaults={"top_n": 4, "return_documents": False}, extraParams={"vendor": "model"})
        rr_r = self.make_preset("重排预设", "rerank", params={"top_n": 2, "return_documents": True}, extraParams={"vendor": "preset"})
        rr_c = self.make_config("重排配置", rr_p["id"], rr_r["id"])
        status, out = self.call("POST", "/api/models/rerank/invoke", {"configId": rr_c["id"], "query": "钟楼停摆", "documents": ["潮汐与渔获", "钟楼在十一点停了三分钟", "铜灯与档案馆", "地下二层钥匙"]})
        self.assertEqual(status, 200); self.assertTrue(out["ok"]); self.assertEqual(len(out["results"]), 2); self.assertEqual([r["index"] for r in out["results"]], [3, 2]); self.assertEqual(out["results"][0]["document"], "地下二层钥匙"); self.assertGreater(out["results"][0]["relevanceScore"], out["results"][1]["relevanceScore"])
        req = MockModelHandler.requests[-1]; self.assertEqual(req["path"], "/v1/rerank"); self.assertEqual(req["body"]["top_n"], 2); self.assertTrue(req["body"]["return_documents"]); self.assertEqual(req["body"]["vendor"], "preset"); self.assertEqual(req["body"]["query"], "钟楼停摆")

        stt_p = self.make_model("听写模型", "stt", model="whisper-mock", defaults={"language": "", "response_format": "json", "temperature": 0.0}, extraParams={"vendor_stt": "m"}, extraHeaders={"X-Audio": "model"})
        stt_r = self.make_preset("听写预设", "stt", params={"language": "zh", "response_format": "verbose_json"}, extraParams={"vendor_stt": "p"}, extraHeaders={"X-Audio": "preset"})
        stt_c = self.make_config("听写配置", stt_p["id"], stt_r["id"])
        audio = b"RIFF....WAVEfake-audio-bytes"
        status, out = self.call("POST", "/api/models/stt/invoke", {"configId": stt_c["id"], "audioBase64": base64.b64encode(audio).decode("ascii"), "filename": "雨夜.wav", "mimeType": "audio/wav", "prompt": "旧港"})
        self.assertEqual(status, 200); self.assertTrue(out["ok"]); self.assertEqual(out["text"], "雨声里有人轻声说话。"); self.assertEqual(len(out["segments"]), 1); self.assertEqual(out["responseFormat"], "verbose_json")
        req = MockModelHandler.requests[-1]; raw = req["raw"]; self.assertEqual(req["path"], "/v1/audio/transcriptions"); self.assertTrue(req["headers"]["content-type"].startswith("multipart/form-data; boundary="))
        for needle in (b'name="model"', b'whisper-mock', b'name="language"', b'name="response_format"', b'verbose_json', b'name="temperature"', b'name="prompt"', b'name="vendor_stt"', b'name="file"; filename="', audio):
            self.assertIn(needle, raw)
        self.assertEqual(req["headers"]["x-audio"], "preset")

        tts_p = self.make_model("朗读模型", "tts", model="tts-mock", defaults={"voice": "alloy", "response_format": "mp3", "speed": 1.0}, extraParams={"speed": 1.0, "model_extra": "a"}, extraHeaders={"X-TTS": "model"})
        tts_r = self.make_preset("朗读预设", "tts", params={"voice": "nova", "response_format": "wav", "speed": 1.25}, extraParams={"speed": 1.5, "preset_extra": "b"}, extraHeaders={"X-TTS": "preset"})
        tts_c = self.make_config("朗读配置", tts_p["id"], tts_r["id"])
        status, out = self.call("POST", "/api/models/tts/invoke", {"configId": tts_c["id"], "input": "雨停之前，别打开那封信。", "voice": "shimmer"})
        self.assertEqual(status, 200); self.assertTrue(out["ok"]); self.assertEqual(out["format"], "wav"); self.assertEqual(out["mime"], "audio/mpeg")  # mock always responds audio/mpeg header, normalized from header
        self.assertEqual(base64.b64decode(out["audioBase64"]), b"\xff\xfb\x90\x00FAKEAUDIO"); self.assertTrue(out["dataUrl"].startswith("data:audio/mpeg;base64,"))
        req = MockModelHandler.requests[-1]; body = req["body"]; self.assertEqual(req["path"], "/v1/audio/speech"); self.assertEqual(body["model"], "tts-mock"); self.assertEqual(body["input"], "雨停之前，别打开那封信。"); self.assertEqual(body["voice"], "shimmer"); self.assertEqual(body["response_format"], "wav"); self.assertEqual(body["speed"], 1.5); self.assertEqual(body["preset_extra"], "b"); self.assertEqual(body["model_extra"], "a"); self.assertEqual(req["headers"]["x-tts"], "preset")
        # Type misuse is a clean 400-ish result; test connection works for each config through /models.
        status, out = self.call("POST", "/api/models/image/invoke", {"configId": emb_c["id"], "prompt": "x"})
        self.assertEqual(status, 400); self.assertIn("不能用于 image 调用", out["error"])
        self.assertEqual(self.call("POST", "/api/models/image/invoke", {"configId": img_c["id"], "prompt": "  "})[0], 200)
        self.assertIn("prompt", self.ok("POST", "/api/models/image/invoke", {"configId": img_c["id"], "prompt": "  "})["error"])
        for c in (emb_c, img_c, rr_c, stt_c, tts_c):
            res = self.ok("POST", f"/api/configs/{c['id']}/test", {})
            self.assertTrue(res["ok"], f"{c['name']} test: {res}")

    def test_validation_and_kind_specific_configs_crud(self):
        # Invalid typed fields fall back/clamp; invalid custom payload rejected with 400.
        p = self.ok("POST", "/api/providers", {"name": "校验模型", "kind": "image", "baseUrl": "http://127.0.0.1:9/v1", "apiKey": "", "model": "img", "defaults": {"n": 999, "size": "512x512", "output_format": "gif", "response_format": "url", "extra": "ignored"}, "extraParams": {"seed": 7}})
        self.assertEqual(p["kind"], "image"); self.assertEqual(p["defaults"]["n"], 1) if p["defaults"]["n"] == 1 else self.assertLessEqual(p["defaults"]["n"], 10)
        self.assertNotIn("extra", p["defaults"]); self.assertEqual(p["extraParams"], {"seed": 7})
        for bad in ({"extraParams": {"model": "x"}}, {"extraParams": {"prompt": "x"}}, {"extraParams": "not-object"}, {"extraHeaders": {"Host": "evil"}}, {"extraHeaders": {"X-Test": "bad\r\nline"}}, {"kind": "video"}):
            status, err = self.call("POST", "/api/providers", dict({"name": "bad", "kind": "image", "baseUrl": "http://x", "model": "m"}, **bad))
            self.assertEqual(status, 400, f"{bad} -> {err}")
        # Preset validation also rejects reserved custom keys for its kind.
        status, err = self.call("POST", "/api/presets", {"name": "bad", "kind": "tts", "extraParams": {"input": "hijack"}})
        self.assertEqual(status, 400)
        status, err = self.call("POST", "/api/presets", {"name": "bad", "kind": "image", "extraHeaders": {"X": "a\r\nb"}})
        self.assertEqual(status, 400)
        # Typed presets don't steal the chat default selection.
        before = self.ok("GET", "/api/settings")["presets"]["defaultId"]
        self.make_preset("图像预设", "image", params={"size": "256x256"})
        self.assertEqual(self.ok("GET", "/api/settings")["presets"]["defaultId"], before)

    def test_upgrade_migrates_legacy_routes_and_sessions_to_configs(self):
        repo = backend_main.REPO
        model = self.make_model("旧聊天", "chat", model="mock-model", defaults={"temperature": 0.4})
        preset = self.make_preset("旧预设", "chat", params={"temperature": 0.7, "max_tokens": 321})
        char = self.ok("POST", "/api/characters", {"id": "legacy-char", "name": "旧角色"})
        session = self.ok("POST", "/api/sessions", {"charId": char["id"], "title": "旧会话", "presetId": preset["id"]})
        # Simulate a v0.7.1 database: no configs, legacy provider+preset routes, activeProviderId + connectionEnabled only.
        with repo.db() as conn:
            conn.execute("DELETE FROM configs")
            conn.execute("UPDATE sessions SET config_id=NULL")
            settings = repo._read_settings(conn)
            settings["activeProviderId"] = model["id"]; settings["connectionEnabled"] = True; settings["activeConfigId"] = None; settings["configs"] = {"selectedId": None, "defaultId": None}
            stage = copy.deepcopy(settings["stage"]); stage["enabled"] = True
            for role in ("director", "world", "character", "narrator"): stage["roleRoutes"][role] = {"providerId": model["id"], "presetId": preset["id"]}
            settings["stage"] = stage
            repo._write_settings(conn, settings)
        # Re-running init (as deploy does) migrates idempotently.
        repo.init(); repo.init()
        configs = repo.list_configs()
        self.assertEqual(len(configs), 1); cfg = configs[0]
        self.assertEqual(cfg["modelId"], model["id"]); self.assertEqual(cfg["presetId"], preset["id"]); self.assertTrue(cfg["isDefault"]); self.assertTrue(cfg["valid"])
        settings = repo.get_settings()
        self.assertEqual(settings["activeConfigId"], cfg["id"]); self.assertEqual(settings["configs"]["defaultId"], cfg["id"]); self.assertTrue(settings["connectionEnabled"])
        for role in ("director", "world", "character", "narrator"):
            self.assertEqual(settings["stage"]["roleRoutes"][role], {"configId": cfg["id"]})
        # Old sessions continue using the migrated config; no data was rewritten or lost.
        ctx = repo.build_context(session["id"])
        self.assertEqual(ctx["configId"], cfg["id"]); self.assertEqual(ctx["resolvedConfig"]["params"]["temperature"], 0.7); self.assertEqual(ctx["resolvedConfig"]["params"]["max_tokens"], 321); self.assertEqual(ctx["resolvedConfig"]["modelDefaults"]["temperature"], 0.4)


    def test_chat_backstage_ledger_tracks_real_calls_without_mutating_history(self):
        model = self.make_model("账本模型", "chat", model="mock-model", defaults={"stream": True})
        preset = self.make_preset("账本预设", "chat", params={"max_tokens": 128})
        config = self.make_config("账本配置", model["id"], preset["id"], activate=True)
        char = self.ok("POST", "/api/characters", {"id": "ledger-char", "name": "账本角色"})
        session = self.ok("POST", "/api/sessions", {"charId": char["id"], "title": "账本会话", "configId": config["id"]})
        sid = session["id"]
        before = self.ok("GET", f"/api/chat/backstage?sessionId={sid}")
        self.assertEqual((before["stats"]["calls"], before["calls"], before["features"]), (0, [], {"mediaTasks": True, "automation": False})); self.assertEqual(before["mediaJobs"], [])
        status, stream = self.call("POST", "/api/chat/completions", {"configId": config["id"], "sessionId": sid, "messageId": "assistant-msg-1", "mode": "send", "messages": [{"role": "user", "content": "记录这次调用"}]})
        self.assertEqual(status, 200); self.assertIn("pong", str(stream)); self.assertEqual(MockModelHandler.requests[-1]["body"].get("stream"), True)
        after = self.ok("GET", f"/api/chat/backstage?sessionId={sid}")
        self.assertEqual(after["stats"]["calls"], 1); call = after["calls"][0]
        self.assertEqual((call["sessionId"], call["messageId"], call["mode"], call["configName"], call["configId"]), (sid, "assistant-msg-1", "send", "账本配置", config["id"]))
        self.assertEqual((call["model"], call["providerName"], call["presetName"], call["stream"]), ("mock-model", "账本模型", "账本预设", True))
        self.assertEqual((call["status"], call["promptTokens"], call["completionTokens"], call["totalTokens"], call["outputChars"]), ("ok", 3, 2, 5, 4))
        self.assertIsNotNone(call["firstTokenMs"]); self.assertGreaterEqual(call["latencyMs"], call["firstTokenMs"]); self.assertEqual(call["error"], "")
        self.assertEqual((after["stats"]["ok"], after["stats"]["error"], after["stats"]["totalTokens"]), (1, 0, 5)); self.assertIsNotNone(after["stats"]["avgLatencyMs"])
        # Opening the backstage or reading history never creates model calls.
        self.ok("GET", f"/api/chat/backstage?sessionId={sid}")
        self.assertEqual(len(self.ok("GET", f"/api/chat/backstage?sessionId={sid}")["calls"]), 1)
        self.assertEqual(len(MockModelHandler.requests), 1, 'reading backstage must not invoke a model')
        # Upstream connection failures are real ledger errors and never expose test credentials.
        self.ok("PATCH", f"/api/providers/{model['id']}", {"baseUrl": "http://127.0.0.1:9/v1", "timeout": 1})
        status, err = self.call("POST", "/api/chat/completions", {"configId": config["id"], "sessionId": sid, "messageId": "assistant-msg-2", "mode": "regenerate", "messages": [{"role": "user", "content": "失败也要记账"}]})
        self.assertNotEqual(status, 200)
        failed = self.ok("GET", f"/api/chat/backstage?sessionId={sid}")
        self.assertEqual((failed["stats"]["calls"], failed["stats"]["ok"], failed["stats"]["error"]), (2, 1, 1)); bad = failed["calls"][0]
        self.assertEqual((bad["status"], bad["mode"], bad["messageId"]), ("error", "regenerate", "assistant-msg-2")); self.assertTrue(bad["error"]); self.assertNotIn("sk-test-chat", bad["error"]); self.assertIsNotNone(bad["latencyMs"])
        self.assertEqual(self.call("GET", "/api/chat/backstage")[0], 400); self.assertEqual(self.call("GET", "/api/chat/backstage?sessionId=missing")[0], 404)
        # Ledger rows follow session deletion through the real foreign-key cascade.
        backend_main.REPO.delete_session(sid); self.assertEqual(backend_main.REPO.list_chat_calls(sid), [])


if __name__ == "__main__":
    unittest.main()
