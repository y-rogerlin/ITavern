"""Integration tests for the Card Stage generation HTTP boundary.

A real threaded backend and a local mock chat upstream are used. The mock records
the outbound request so tests can assert which saved chat configuration, prompt,
sampling and credentials the trusted host chose. No real network is used.
"""
from __future__ import annotations

import http.client
import json
import pathlib
import shutil
import tempfile
import threading
import time
import unittest

from backend import card_stage_gateway as gateway
from backend import main as backend_main
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

BODY = "/* SYNTHETIC_GENERATION_SCRIPT_CANARY */ globalThis.__generationProbe = 1;"
_MISSING = object()


class _MockChatUpstream(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.0"
    lock = threading.Lock()
    requests: list[dict] = []
    status = 200
    content = "Synthetic card stage reply 42"
    finish_reason = "stop"
    prompt_tokens = 11
    completion_tokens = 7
    total_tokens = 18
    gate_enabled = False
    gate_received: threading.Event | None = None
    gate_release: threading.Event | None = None
    error_canary = "UPSTREAM_SECRET_CANARY_9d3e"

    def log_message(self, fmt, *args):
        pass

    @classmethod
    def reset(cls):
        with cls.lock:
            cls.requests = []
            cls.status = 200
            cls.content = "Synthetic card stage reply 42"
            cls.finish_reason = "stop"
            cls.prompt_tokens = 11
            cls.completion_tokens = 7
            cls.total_tokens = 18
            cls.gate_enabled = False
            cls.gate_received = None
            cls.gate_release = None

    @classmethod
    def set_usage(cls, *, prompt: int, completion: int, total: int | None = None):
        with cls.lock:
            cls.prompt_tokens = prompt
            cls.completion_tokens = completion
            cls.total_tokens = total if total is not None else prompt + completion

    def _send(self, status: int, obj: dict):
        raw = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        try:
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
            pass

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b""
        try:
            body = json.loads(raw.decode("utf-8"))
        except Exception:
            body = None
        rec = {"path": self.path, "headers": {k.lower(): v for k, v in self.headers.items()}, "body": body}
        cls = type(self)
        with cls.lock:
            cls.requests.append(rec)
            status = cls.status
            content = cls.content
            finish = cls.finish_reason
            usage = {"prompt_tokens": cls.prompt_tokens, "completion_tokens": cls.completion_tokens, "total_tokens": cls.total_tokens}
            gate_enabled = cls.gate_enabled
            gate_received = cls.gate_received
            gate_release = cls.gate_release
            canary = cls.error_canary
        if gate_enabled and gate_received is not None and gate_release is not None:
            gate_received.set()
            gate_release.wait(10)
        if status != 200:
            self._send(status, {"error": {"message": f"upstream exploded {canary}", "type": "synthetic_error"}})
            return
        model = body.get("model") if isinstance(body, dict) else None
        self._send(200, {
            "id": "chatcmpl-synthetic",
            "model": model,
            "choices": [{"index": 0, "message": {"role": "assistant", "content": content}, "finish_reason": finish}],
            "usage": usage,
        })


class CardStageGenerationHttpTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix="itavern-card-stage-generation-")
        cls.data_dir = pathlib.Path(cls.tmp) / "data"
        site_dir = pathlib.Path(cls.tmp) / "site"
        site_dir.mkdir(parents=True, exist_ok=True)
        (site_dir / "index.html").write_text("<!doctype html><title>card stage generation test</title>", encoding="utf-8")
        _MockChatUpstream.reset()
        cls.upstream = ThreadingHTTPServer(("127.0.0.1", 0), _MockChatUpstream)
        cls.upstream.daemon_threads = True
        cls.upstream_thread = threading.Thread(target=cls.upstream.serve_forever, daemon=True)
        cls.upstream_thread.start()
        cls.uport = cls.upstream.server_port
        cls.token = "g" * 32
        cls.server = backend_main.create_server("127.0.0.1", 0, site_dir=str(site_dir), data_dir=str(cls.data_dir), auth_enabled=True)
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        cls.port = cls.server.server_port

    @classmethod
    def tearDownClass(cls):
        try:
            backend_main.AUTH.enabled = False
            backend_main.AUTH.sessions.clear()
            cls.server.shutdown()
            cls.server.server_close()
            cls.upstream.shutdown()
            cls.upstream.server_close()
        finally:
            shutil.rmtree(cls.tmp, ignore_errors=True)

    def setUp(self):
        _MockChatUpstream.reset()
        backend_main.REPO.reset_all()
        self.service = self.server.card_stage_generation
        self.service.revoke_all()
        backend_main.AUTH.enabled = True
        backend_main.AUTH.sessions[self.token] = time.time() + 3600

    def tearDown(self):
        cls = _MockChatUpstream
        with cls.lock:
            cls.gate_enabled = False
            release = cls.gate_release
        if release is not None:
            release.set()

    # ---------------- HTTP plumbing ----------------

    def request_raw(self, method, path, body=_MISSING, headers=None, timeout=30):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=timeout)
        hdrs = dict(headers or {})
        send = None
        if body is not _MISSING:
            if isinstance(body, (bytes, bytearray)):
                send = bytes(body)
            else:
                send = json.dumps(body, ensure_ascii=False).encode("utf-8")
                hdrs.setdefault("Content-Type", "application/json")
        try:
            conn.request(method, path, body=send, headers=hdrs)
            resp = conn.getresponse()
            return resp.status, resp.read()
        finally:
            conn.close()

    def json_request(self, method, path, body=_MISSING, headers=None, timeout=30):
        status, raw = self.request_raw(method, path, body, headers, timeout)
        try:
            obj = json.loads(raw.decode("utf-8")) if raw else None
        except Exception:
            obj = raw.decode("utf-8", "replace")
        return status, obj

    def ok(self, method, path, body=_MISSING, headers=None):
        status, obj = self.json_request(method, path, body, self.auth_headers() if headers is None else headers)
        self.assertEqual(status, 200, f"{method} {path} -> {status} {obj}")
        return obj

    def auth_headers(self, *, lease=None, cross_site=False, csrf=None):
        hdrs = {"Cookie": f"lin_session={self.token}"}
        if lease is not None:
            hdrs[gateway.LEASE_HEADER] = lease
        if cross_site:
            hdrs["Origin"] = "http://evil.example"
            hdrs["Sec-Fetch-Site"] = "cross-site"
            if csrf:
                hdrs["X-CSRF-Token"] = csrf
                hdrs["Cookie"] = f"lin_session={self.token}; lin_csrf={csrf}"
        else:
            hdrs["Origin"] = f"http://127.0.0.1:{self.port}"
            hdrs["Sec-Fetch-Site"] = "same-origin"
        return hdrs

    # ---------------- fixtures ----------------

    def create_card(self, name="Generation API Card"):
        extensions = {"tavern_helper": [["scripts", [{"type": "script", "id": "s1", "name": "probe", "enabled": True, "content": BODY + name}]]]}
        obj = self.ok("POST", "/api/characters", {"name": name, "extensions": extensions})
        return obj["id"]

    def create_session(self, cid, title="Generation API Chat"):
        body = {"title": title}
        if cid is not None:
            body["charId"] = cid
        return self.ok("POST", "/api/sessions", body)["id"]

    def grant_card(self, cid):
        state = self.ok("GET", "/api/card-scripts")
        item = next(i for i in state["items"] if i["characterId"] == cid)
        if not state["globalEnabled"]:
            state = self.ok("PUT", "/api/card-scripts/settings", {"enabled": True, "confirm": True})
            self.assertTrue(state["globalEnabled"])
            state = self.ok("GET", "/api/card-scripts")
            item = next(i for i in state["items"] if i["characterId"] == cid)
        granted = self.ok("POST", f"/api/card-scripts/{cid}/grant", {"fingerprint": item["fingerprint"], "confirm": True})
        self.assertTrue(granted["item"]["active"])
        return item["fingerprint"]

    def issue(self, cid, sid, ttl=None):
        body = {"characterId": cid, "sessionId": sid}
        if ttl is not None:
            body["ttlSeconds"] = ttl
        return self.json_request("POST", "/api/card-stage/leases", body, self.auth_headers())

    def setup_stage(self, *, ttl=None, grant=True):
        cid = self.create_card()
        sid = self.create_session(cid)
        if grant:
            self.grant_card(cid)
        status, issued = self.issue(cid, sid, ttl)
        self.assertEqual(status, 200, issued)
        return {"cid": cid, "sid": sid, "token": issued["leaseToken"], "lease": issued["lease"]}

    def make_chat_stack(self, label, *, model, api_key, defaults=None, params=None, extra_params=None, extra_headers=None):
        provider = self.ok("POST", "/api/providers", {
            "name": f"{label} Model", "template": "openai-compatible", "kind": "chat",
            "baseUrl": f"http://127.0.0.1:{self.uport}/v1", "apiKey": api_key, "model": model, "timeout": 20, "proxy": "",
            "defaults": defaults or {}, "extraParams": extra_params or {}, "extraHeaders": extra_headers or {},
        })
        preset = self.ok("POST", "/api/presets", {
            "name": f"{label} Preset", "kind": "chat", "params": params or {}, "extraParams": {}, "extraHeaders": {},
        })
        config = self.ok("POST", "/api/configs", {"name": f"{label} Config", "modelId": provider["id"], "presetId": preset["id"]})
        return {"provider": provider, "preset": preset, "config": config}

    def bound_stack(self):
        other = self.make_chat_stack("Active Other", model="active-model", api_key="sk-active-secret", params={"temperature": 0.5, "max_tokens": 200})
        bound = self.make_chat_stack(
            "Bound Chat", model="bound-model", api_key="sk-bound-secret",
            defaults={"temperature": 0.1, "top_p": 0.2, "max_tokens": 100, "stream": True, "frequency_penalty": 0.0, "presence_penalty": 0.2},
            params={"temperature": 0.7, "top_p": 0.8, "max_tokens": 300, "frequency_penalty": 0.1},
            extra_params={"top_k": 40, "custom_bound": "yes"}, extra_headers={"X-Tier": "bound"},
        )
        return other, bound

    def bind(self, config_id, headers=None):
        return self.json_request("POST", "/api/card-stage/generation-binding", {"configId": config_id}, self.auth_headers() if headers is None else headers)

    def generate(self, token, payload, headers=None):
        hdrs = self.auth_headers(lease=token) if headers is None else headers
        return self.json_request("POST", "/api/card-stage/generate", payload, hdrs)

    def calls(self, sid):
        return backend_main.REPO.list_chat_calls(sid, 200)

    def raw_ledger_dump(self):
        with backend_main.REPO.db() as conn:
            rows = [dict(r) for r in conn.execute("SELECT * FROM chat_model_calls ORDER BY rowid").fetchall()]
        return json.dumps(rows, ensure_ascii=False)

    # ---------------- authentication / authorization ----------------

    def test_01_generate_and_binding_require_host_auth_and_same_origin_csrf(self):
        fx = self.setup_stage()
        token = fx["token"]
        status, obj = self.json_request("POST", "/api/card-stage/generate", {"prompt": "hi"}, {gateway.LEASE_HEADER: token})
        self.assertEqual(status, 401, obj)
        status, obj = self.json_request("POST", "/api/card-stage/generate", {"prompt": "hi"}, {"Cookie": "lin_session=" + "x" * 32, gateway.LEASE_HEADER: token})
        self.assertEqual(status, 401, obj)
        status, obj = self.json_request("GET", "/api/card-stage/generation-binding", headers={gateway.LEASE_HEADER: token})
        self.assertEqual(status, 401, obj)
        status, obj = self.json_request("POST", "/api/card-stage/generation-binding", {"configId": None}, {})
        self.assertEqual(status, 401, obj)
        cross = self.auth_headers(lease=token, cross_site=True)
        status, obj = self.generate(token, {"prompt": "hi"}, cross)
        self.assertEqual(status, 403, obj)
        status, obj = self.bind(None, self.auth_headers(cross_site=True))
        self.assertEqual(status, 403, obj)
        status, obj = self.bind(None, self.auth_headers(cross_site=True, csrf="forged-token-value-123456"))
        self.assertEqual(status, 403, obj)
        self.assertEqual(len(_MockChatUpstream.requests), 0)
        self.assertEqual(self.calls(fx["sid"]), [])
        self.assertEqual(self.service.active_lease_count(), 0)

    def test_02_requires_current_stage_lease_and_active_card_grant(self):
        cid = self.create_card()
        sid = self.create_session(cid)
        status, obj = self.generate(None, {"prompt": "hi"}, self.auth_headers())
        self.assertEqual(status, 403, obj)
        self.assertEqual(obj["code"], "invalid_lease")
        for bogus in ("x" * 43, "not-a-token"):
            status, obj = self.generate(bogus, {"prompt": "hi"})
            self.assertEqual(status, 403, obj)
            self.assertEqual(obj["code"], "invalid_lease")
        status, obj = self.issue(cid, sid)
        self.assertEqual(status, 403, obj)
        self.assertNotEqual(obj.get("code"), None)
        other = self.bound_stack()[0]
        other_id = other["config"]["id"]
        status, obj = self.bind(other_id)
        self.assertEqual(status, 200, obj)
        status, obj = self.generate("y" * 43, {"prompt": "hi"})
        self.assertEqual(status, 403, obj)
        self.assertEqual(obj["code"], "invalid_lease")
        self.assertEqual(len(_MockChatUpstream.requests), 0)
        self.assertEqual(self.service.active_lease_count(), 0)
        self.assertEqual(self.calls(sid), [])

    def test_03_binding_alone_never_grants_scripts_or_enables_generation(self):
        cid = self.create_card()
        sid = self.create_session(cid)
        bound = self.bound_stack()[1]
        status, obj = self.bind(bound["config"]["id"])
        self.assertEqual(status, 200, obj)
        self.assertTrue(obj["binding"]["configured"])
        status, obj = self.generate(None, {"prompt": "hi"}, self.auth_headers())
        self.assertEqual(status, 403, obj)
        self.assertEqual(obj["code"], "invalid_lease")
        status, obj = self.issue(cid, sid)
        self.assertEqual(status, 403, obj)
        state = self.ok("GET", "/api/card-scripts")
        item = next(i for i in state["items"] if i["characterId"] == cid)
        self.assertFalse(item["active"])
        self.assertEqual(len(_MockChatUpstream.requests), 0)
        self.assertEqual(self.service.active_lease_count(), 0)
        self.grant_card(cid)
        status, issued = self.issue(cid, sid)
        self.assertEqual(status, 200, issued)
        status, obj = self.generate(issued["leaseToken"], {"prompt": "after explicit grant"})
        self.assertEqual(status, 200, obj)
        self.assertEqual(len(_MockChatUpstream.requests), 1)

    # ---------------- explicit server-side binding ----------------

    def test_04_never_falls_back_to_active_or_default_config(self):
        other, _bound = self.bound_stack()
        fx = self.setup_stage()
        configs = self.ok("GET", "/api/configs")
        self.assertEqual(configs["activeConfigId"], other["config"]["id"])
        status, obj = self.generate(fx["token"], {"prompt": "should not use active config"})
        self.assertEqual(status, 409, obj)
        self.assertEqual(obj["code"], "generation_not_configured")
        self.assertEqual(obj["reason"], "not_configured")
        self.assertEqual(len(_MockChatUpstream.requests), 0)
        rows = self.calls(fx["sid"])
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["mode"], "card_stage")
        self.assertEqual(rows[0]["status"], "error")
        self.assertIsNone(rows[0]["configId"])
        self.assertIn("generation_not_configured", rows[0]["error"])
        state = self.ok("GET", "/api/card-stage/generation-binding")
        self.assertEqual(state["binding"], {"configured": False, "configId": None, "available": False, "reason": "not_configured"})

    def test_05_binding_endpoint_validates_saved_chat_config_and_blocks_generic_settings_writes(self):
        other, bound = self.bound_stack()
        image_provider = self.ok("POST", "/api/providers", {
            "name": "Image Model", "template": "openai-compatible", "kind": "image", "baseUrl": f"http://127.0.0.1:{self.uport}/v1",
            "apiKey": "sk-image-secret", "model": "img-model", "timeout": 20, "proxy": "", "defaults": {}, "extraParams": {}, "extraHeaders": {},
        })
        image_preset = self.ok("POST", "/api/presets", {"name": "Image Preset", "kind": "image", "params": {}, "extraParams": {}, "extraHeaders": {}})
        image_config = self.ok("POST", "/api/configs", {"name": "Image Config", "modelId": image_provider["id"], "presetId": image_preset["id"]})
        bound_id = bound["config"]["id"]
        for bad in ({}, {"configId": 123}, {"configId": ""}, {"configId": "   "}, {"configId": bound_id, "extra": True}):
            status, obj = self.json_request("POST", "/api/card-stage/generation-binding", bad, self.auth_headers())
            self.assertEqual(status, 400, (bad, obj))
            self.assertEqual(obj["code"], "invalid_generation_binding")
        status, obj = self.bind("cfg-does-not-exist")
        self.assertEqual(status, 404, obj)
        self.assertEqual(obj["code"], "generation_config_not_found")
        status, obj = self.bind(image_config["id"])
        self.assertEqual(status, 400, obj)
        self.assertEqual(obj["code"], "generation_binding_not_chat")
        status, obj = self.bind(bound_id)
        self.assertEqual(status, 200, obj)
        self.assertTrue(obj["changed"])
        self.assertEqual(obj["binding"], {"configured": True, "configId": bound_id, "available": True, "reason": None})
        state = self.ok("GET", "/api/card-stage/generation-binding")
        self.assertEqual(state["binding"]["configId"], bound_id)
        settings = self.ok("GET", "/api/settings")
        self.assertEqual(settings["cardStage"]["scriptGenerationConfigId"], bound_id)
        # The generic settings patch must not be a second, unvalidated path to the binding.
        status, obj = self.json_request("PATCH", "/api/settings", {"cardStage": {"scriptGenerationConfigId": other["config"]["id"]}}, self.auth_headers())
        self.assertEqual(status, 400, obj)
        self.assertEqual(obj["code"], "generation_binding_requires_dedicated_endpoint")
        status, obj = self.json_request("PATCH", "/api/settings", {"cardStage": {"scriptGenerationConfigId": None}}, self.auth_headers())
        self.assertEqual(status, 400, obj)
        self.assertEqual(self.ok("GET", "/api/card-stage/generation-binding")["binding"]["configId"], bound_id)
        status, obj = self.json_request("PATCH", "/api/settings", {"memory": {"threshold": 0.5}}, self.auth_headers())
        self.assertEqual(status, 200, obj)
        self.assertEqual(self.ok("GET", "/api/card-stage/generation-binding")["binding"]["configId"], bound_id)
        status, obj = self.bind(None)
        self.assertEqual(status, 200, obj)
        self.assertTrue(obj["changed"])
        self.assertEqual(obj["binding"], {"configured": False, "configId": None, "available": False, "reason": "not_configured"})
        settings = self.ok("GET", "/api/settings")
        self.assertNotIn("scriptGenerationConfigId", settings.get("cardStage") or {})
        status, obj = self.bind("cfg-does-not-exist-again")
        self.assertEqual(status, 404, obj)
        self.assertEqual(len(_MockChatUpstream.requests), 0)

    # ---------------- successful generation through the real runtime ----------------

    def test_06_generate_calls_bound_saved_chat_config_and_forwards_prompt_and_params(self):
        other, bound = self.bound_stack()
        fx = self.setup_stage()
        sid, config_id = fx["sid"], bound["config"]["id"]
        status, obj = self.bind(config_id)
        self.assertEqual(status, 200, obj)
        self.assertEqual(self.ok("GET", "/api/configs")["activeConfigId"], other["config"]["id"])
        prompt = "CARD_STAGE_PROMPT_CANARY_6f1a Hello {{user}}"
        status, obj = self.generate(fx["token"], {"prompt": prompt, "temperature": 0.2, "max_tokens": 64, "top_k": 5, "stop": ["END"]})
        self.assertEqual(status, 200, obj)
        self.assertEqual(set(obj.keys()), {"callId", "status", "text", "finishReason", "usage", "durationMs", "error"})
        self.assertTrue(obj["callId"])
        self.assertEqual(obj["status"], "ok")
        self.assertEqual(obj["text"], "Synthetic card stage reply 42")
        self.assertEqual(obj["finishReason"], "stop")
        self.assertEqual(obj["usage"], {"promptTokens": 11, "completionTokens": 7, "totalTokens": 18})
        self.assertIsInstance(obj["durationMs"], int)
        self.assertGreaterEqual(obj["durationMs"], 0)
        self.assertIsNone(obj["error"])
        self.assertNotIn("sk-bound", json.dumps(obj))
        self.assertNotIn(fx["token"], json.dumps(obj))
        # Outbound request went to the explicitly bound config, not the active/default one.
        self.assertEqual(len(_MockChatUpstream.requests), 1)
        rec = _MockChatUpstream.requests[0]
        body = rec["body"]
        self.assertEqual(rec["path"], "/v1/chat/completions")
        self.assertEqual(rec["headers"]["authorization"], "Bearer sk-bound-secret")
        self.assertEqual(rec["headers"]["x-tier"], "bound")
        self.assertEqual(body["model"], "bound-model")
        self.assertEqual(body["messages"], [{"role": "user", "content": prompt}])
        self.assertFalse(body["stream"])
        self.assertEqual(body["temperature"], 0.2)
        self.assertEqual(body["top_p"], 0.8)
        self.assertEqual(body["max_tokens"], 64)
        self.assertEqual(body["top_k"], 5)
        self.assertEqual(body["frequency_penalty"], 0.1)
        self.assertEqual(body["presence_penalty"], 0.2)
        self.assertEqual(body["custom_bound"], "yes")
        self.assertEqual(body["stop"], ["END"])
        for forbidden in ("apiKey", "baseUrl", "configId", "providerId"):
            self.assertNotIn(forbidden, body)
        self.assertEqual(self.ok("GET", "/api/configs")["activeConfigId"], other["config"]["id"])
        rows = self.calls(sid)
        self.assertEqual(len(rows), 1)
        row = rows[0]
        self.assertEqual(row["mode"], "card_stage")
        self.assertEqual(row["status"], "ok")
        self.assertEqual(row["configId"], config_id)
        self.assertEqual(row["configName"], "Bound Chat Config")
        self.assertEqual(row["model"], "bound-model")
        self.assertEqual(row["providerId"], bound["provider"]["id"])
        self.assertEqual(row["providerName"], "Bound Chat Model")
        self.assertEqual(row["presetId"], bound["preset"]["id"])
        self.assertEqual(row["presetName"], "Bound Chat Preset")
        self.assertFalse(row["stream"])
        self.assertEqual((row["promptTokens"], row["completionTokens"], row["totalTokens"]), (11, 7, 18))
        self.assertEqual(row["outputChars"], len(obj["text"]))
        self.assertGreaterEqual(row["latencyMs"], 0)
        self.assertEqual(row["error"], "")
        self.assertIsNotNone(row["finishedAt"])
        dump = self.raw_ledger_dump()
        self.assertNotIn(prompt, dump)
        self.assertNotIn(fx["token"], dump)
        self.assertNotIn("sk-bound-secret", dump)
        self.assertEqual(self.service.active_lease_count(), 1)

    def test_07_messages_payload_is_forwarded_with_bounded_saved_params_and_request_overrides(self):
        _other, bound = self.bound_stack()
        fx = self.setup_stage()
        self.bind(bound["config"]["id"])
        messages = [
            {"role": "user", "content": "first user message"},
            {"role": "assistant", "content": "prior assistant message"},
            {"role": "user", "content": "final user message"},
        ]
        status, obj = self.generate(fx["token"], {
            "messages": messages, "temperature": 1.1, "top_p": 0.5, "presence_penalty": -0.5,
            "frequency_penalty": 0.3, "stop": "STOP", "stream": True,
        })
        self.assertEqual(status, 200, obj)
        self.assertEqual(obj["status"], "ok")
        body = _MockChatUpstream.requests[-1]["body"]
        self.assertEqual(body["messages"], messages)
        self.assertFalse(body["stream"])
        self.assertEqual(body["model"], "bound-model")
        self.assertEqual(body["temperature"], 1.1)
        self.assertEqual(body["top_p"], 0.5)
        self.assertEqual(body["presence_penalty"], -0.5)
        self.assertEqual(body["frequency_penalty"], 0.3)
        self.assertEqual(body["stop"], ["STOP"])
        self.assertEqual(body["top_k"], 40)
        self.assertEqual(body["custom_bound"], "yes")
        # The card omitted max_tokens: the saved config ceiling applies and stays within the gateway reservation.
        self.assertEqual(body["max_tokens"], 300)
        row = self.calls(fx["sid"])[0]
        self.assertFalse(row["stream"])
        self.assertEqual(row["mode"], "card_stage")
        self.assertEqual(row["status"], "ok")

    def test_08_payload_cannot_override_model_credentials_or_routing(self):
        other, bound = self.bound_stack()
        fx = self.setup_stage()
        self.bind(bound["config"]["id"])
        token = fx["token"]
        overrides = [
            {"configId": other["config"]["id"]}, {"model": "evil-model"}, {"baseUrl": "http://evil.example/v1"},
            {"apiKey": "sk-evil"}, {"provider": "evil"}, {"headers": {"X-Evil": "1"}}, {"route": "evil"},
            {"preset": "evil"}, {"upstream": "evil"}, {"endpoint": "evil"},
        ]
        for extra in overrides:
            payload = {"prompt": "hello", **extra}
            status, obj = self.generate(token, payload)
            self.assertEqual(status, 400, (extra, obj))
            self.assertEqual(obj["code"], "forbidden_override", (extra, obj))
            self.assertNotIn(token, json.dumps(obj))
        status, obj = self.generate(token, {"messages": [{"role": "user", "content": "hi", "model": "evil"}]})
        self.assertEqual(status, 400, obj)
        self.assertEqual(obj["code"], "forbidden_override")
        status, obj = self.generate(token, {"prompt": "a", "messages": [{"role": "user", "content": "b"}]})
        self.assertEqual(status, 400, obj)
        self.assertEqual(obj["code"], "ambiguous_prompt")
        status, obj = self.generate(token, {"temperature": 0.5})
        self.assertEqual(status, 400, obj)
        self.assertEqual(obj["code"], "missing_prompt")
        status, obj = self.generate(token, {"messages": [{"role": "system", "content": "not allowed"}]})
        self.assertEqual(status, 400, obj)
        self.assertEqual(obj["code"], "role_not_allowed")
        self.assertEqual(len(_MockChatUpstream.requests), 0)
        self.assertEqual(self.ok("GET", "/api/card-stage/generation-binding")["binding"]["configId"], bound["config"]["id"])
        rows = self.calls(fx["sid"])
        self.assertEqual(len(rows), len(overrides) + 4)
        self.assertTrue(all(row["mode"] == "card_stage" and row["status"] == "error" for row in rows))
        self.assertTrue(all(row["configId"] == bound["config"]["id"] for row in rows))
        codes = {row["error"] for row in rows}
        self.assertIn("forbidden_override", codes)
        self.assertIn("ambiguous_prompt", codes)
        self.assertIn("missing_prompt", codes)
        self.assertIn("role_not_allowed", codes)
        status, obj = self.generate(token, {"prompt": "valid after rejections", "max_tokens": 16})
        self.assertEqual(status, 200, obj)
        self.assertEqual(len(_MockChatUpstream.requests), 1)
        self.assertEqual(_MockChatUpstream.requests[0]["body"]["model"], "bound-model")

    def test_09_deleted_or_unavailable_bound_config_returns_409_and_ledgers_without_upstream(self):
        other, bound = self.bound_stack()
        fx = self.setup_stage()
        bound_id = bound["config"]["id"]
        self.bind(bound_id)
        self.ok("DELETE", f"/api/configs/{bound_id}")
        status, obj = self.generate(fx["token"], {"prompt": "config is gone"})
        self.assertEqual(status, 409, obj)
        self.assertEqual(obj["code"], "generation_unavailable")
        self.assertEqual(obj["reason"], "config_not_found")
        self.assertEqual(len(_MockChatUpstream.requests), 0)
        rows = self.calls(fx["sid"])
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["mode"], "card_stage")
        self.assertEqual(rows[0]["status"], "error")
        self.assertEqual(rows[0]["configId"], bound_id)
        self.assertEqual(rows[0]["error"], "generation_unavailable:config_not_found")
        self.assertIsNotNone(rows[0]["finishedAt"])
        self.assertEqual(self.ok("GET", "/api/configs")["activeConfigId"], other["config"]["id"])
        state = self.ok("GET", "/api/card-stage/generation-binding")["binding"]
        self.assertEqual(state, {"configured": True, "configId": bound_id, "available": False, "reason": "config_not_found"})
        status, obj = self.bind(bound_id)
        self.assertEqual(status, 404, obj)
        self.assertEqual(obj["code"], "generation_config_not_found")
        self.assertEqual(self.service.active_lease_count(), 0)

    def test_10_live_config_resolution_and_model_edits_apply_to_later_calls(self):
        _other, bound = self.bound_stack()
        fx = self.setup_stage()
        self.bind(bound["config"]["id"])
        status, obj = self.generate(fx["token"], {"prompt": "first", "max_tokens": 16})
        self.assertEqual(status, 200, obj)
        body = _MockChatUpstream.requests[-1]["body"]
        self.assertEqual((body["temperature"], body["top_p"], body["top_k"], body["model"]), (0.7, 0.8, 40, "bound-model"))
        self.ok("PATCH", f"/api/presets/{bound['preset']['id']}", {"params": {"temperature": 0.33, "top_p": 0.44}})
        self.ok("PATCH", f"/api/providers/{bound['provider']['id']}", {"extraParams": {"top_k": 12, "custom_bound": "live"}})
        status, obj = self.generate(fx["token"], {"prompt": "second", "max_tokens": 16})
        self.assertEqual(status, 200, obj)
        body = _MockChatUpstream.requests[-1]["body"]
        self.assertEqual((body["temperature"], body["top_p"], body["top_k"], body["custom_bound"]), (0.33, 0.44, 12, "live"))
        self.assertEqual(body["model"], "bound-model")
        self.assertEqual(self.service.active_lease_count(), 1)
        self.ok("PATCH", f"/api/providers/{bound['provider']['id']}", {"model": "bound-model-v2"})
        status, obj = self.generate(fx["token"], {"prompt": "third", "max_tokens": 16})
        self.assertEqual(status, 200, obj)
        self.assertEqual(_MockChatUpstream.requests[-1]["body"]["model"], "bound-model-v2")
        rows = self.calls(fx["sid"])
        self.assertEqual(len(rows), 3)
        self.assertTrue(all(row["status"] == "ok" and row["mode"] == "card_stage" for row in rows))
        self.assertEqual(rows[0]["model"], "bound-model-v2")
        self.assertEqual(rows[0]["configId"], bound["config"]["id"])
        self.assertEqual(self.service.active_lease_count(), 1)

    # ---------------- lease/binding lifecycle ----------------

    def test_11_revoking_stage_lease_and_card_grant_invalidates_generation(self):
        _other, bound = self.bound_stack()
        fx = self.setup_stage()
        sid, cid, token = fx["sid"], fx["cid"], fx["token"]
        self.bind(bound["config"]["id"])
        status, obj = self.generate(token, {"prompt": "ok once", "max_tokens": 16})
        self.assertEqual(status, 200, obj)
        self.assertEqual(self.service.active_lease_count(), 1)
        status, obj = self.json_request("POST", "/api/card-stage/leases/revoke", {}, self.auth_headers(lease=token))
        self.assertEqual(status, 200, obj)
        self.assertTrue(obj["revoked"])
        self.assertEqual(self.service.active_lease_count(), 0)
        status, obj = self.generate(token, {"prompt": "after revoke"})
        self.assertEqual(status, 403, obj)
        self.assertEqual(obj["code"], "lease_revoked")
        self.assertEqual(len(_MockChatUpstream.requests), 1)
        self.assertEqual(len(self.calls(sid)), 1)
        status, issued = self.issue(cid, sid)
        self.assertEqual(status, 200, issued)
        token2 = issued["leaseToken"]
        status, obj = self.generate(token2, {"prompt": "fresh lease", "max_tokens": 16})
        self.assertEqual(status, 200, obj)
        self.assertEqual(len(_MockChatUpstream.requests), 2)
        self.assertEqual(self.service.active_lease_count(), 1)
        status, obj = self.json_request("POST", f"/api/card-scripts/{cid}/revoke", {"confirm": True}, self.auth_headers())
        self.assertEqual(status, 200, obj)
        self.assertEqual(self.service.active_lease_count(), 0)
        status, obj = self.generate(token2, {"prompt": "after grant revoke"})
        self.assertEqual(status, 403, obj)
        self.assertEqual(len(_MockChatUpstream.requests), 2)
        status, obj = self.issue(cid, sid)
        self.assertEqual(status, 403, obj)

    def test_12_global_script_disable_blocks_and_cleans_generation_leases(self):
        _other, bound = self.bound_stack()
        fx = self.setup_stage()
        cid, sid, token = fx["cid"], fx["sid"], fx["token"]
        self.bind(bound["config"]["id"])
        status, obj = self.generate(token, {"prompt": "before disable", "max_tokens": 16})
        self.assertEqual(status, 200, obj)
        self.assertEqual(self.service.active_lease_count(), 1)
        status, obj = self.json_request("PUT", "/api/card-scripts/settings", {"enabled": False}, self.auth_headers())
        self.assertEqual(status, 200, obj)
        self.assertFalse(obj["globalEnabled"])
        self.assertEqual(self.service.active_lease_count(), 0)
        status, obj = self.generate(token, {"prompt": "while disabled"})
        self.assertEqual(status, 403, obj)
        self.assertEqual(obj["code"], "global_disabled")
        self.assertEqual(len(_MockChatUpstream.requests), 1)
        obj = self.ok("PUT", "/api/card-scripts/settings", {"enabled": True, "confirm": True})
        self.assertTrue(obj["globalEnabled"])
        status, issued = self.issue(cid, sid)
        self.assertEqual(status, 200, issued)
        status, obj = self.generate(issued["leaseToken"], {"prompt": "after re-enable", "max_tokens": 16})
        self.assertEqual(status, 200, obj)
        self.assertEqual(len(_MockChatUpstream.requests), 2)

    def test_13_binding_change_revokes_previous_leases_and_uses_new_explicit_config(self):
        other, bound = self.bound_stack()
        fx = self.setup_stage()
        self.bind(bound["config"]["id"])
        status, obj = self.generate(fx["token"], {"prompt": "bound", "max_tokens": 16})
        self.assertEqual(status, 200, obj)
        self.assertEqual(_MockChatUpstream.requests[-1]["body"]["model"], "bound-model")
        status, obj = self.bind(other["config"]["id"])
        self.assertEqual(status, 200, obj)
        self.assertTrue(obj["changed"])
        self.assertEqual(self.service.active_lease_count(), 0)
        status, obj = self.generate(fx["token"], {"prompt": "switched", "max_tokens": 16})
        self.assertEqual(status, 200, obj)
        rec = _MockChatUpstream.requests[-1]
        self.assertEqual(rec["body"]["model"], "active-model")
        self.assertEqual(rec["headers"]["authorization"], "Bearer sk-active-secret")
        rows = self.calls(fx["sid"])
        self.assertEqual(len(rows), 2)
        self.assertEqual(rows[0]["configId"], other["config"]["id"])
        self.assertEqual(rows[0]["model"], "active-model")
        self.assertEqual(rows[1]["configId"], bound["config"]["id"])
        status, obj = self.bind(None)
        self.assertEqual(status, 200, obj)
        self.assertTrue(obj["changed"])
        self.assertEqual(self.service.active_lease_count(), 0)
        status, obj = self.generate(fx["token"], {"prompt": "no binding now"})
        self.assertEqual(status, 409, obj)
        self.assertEqual(obj["code"], "generation_not_configured")
        self.assertEqual(len(_MockChatUpstream.requests), 2)

    def test_14_expired_stage_lease_is_rejected_and_removed(self):
        _other, bound = self.bound_stack()
        fx = self.setup_stage(ttl=1)
        self.bind(bound["config"]["id"])
        status, obj = self.generate(fx["token"], {"prompt": "short lived", "max_tokens": 16})
        self.assertEqual(status, 200, obj)
        self.assertEqual(self.service.active_lease_count(), 1)
        time.sleep(1.15)
        status, obj = self.generate(fx["token"], {"prompt": "too late"})
        self.assertEqual(status, 403, obj)
        self.assertEqual(obj["code"], "lease_expired")
        self.assertEqual(self.service.active_lease_count(), 0)
        self.assertEqual(len(_MockChatUpstream.requests), 1)
        self.assertEqual(len(self.calls(fx["sid"])), 1)

    # ---------------- budgets / concurrency ----------------

    def test_15_call_budget_persists_across_calls_for_same_stage_lease(self):
        _other, bound = self.bound_stack()
        fx = self.setup_stage()
        sid, token = fx["sid"], fx["token"]
        bound_id = bound["config"]["id"]
        self.bind(bound_id)
        for index in range(8):
            status, obj = self.generate(token, {"prompt": f"budget call {index}", "max_tokens": 8})
            self.assertEqual(status, 200, (index, obj))
            self.assertEqual(obj["status"], "ok")
        self.assertEqual(len(_MockChatUpstream.requests), 8)
        self.assertEqual(self.service.active_lease_count(), 1)
        status, obj = self.generate(token, {"prompt": "one too many", "max_tokens": 8})
        self.assertEqual(status, 429, obj)
        self.assertEqual(obj["code"], "call_budget_exhausted")
        self.assertEqual(len(_MockChatUpstream.requests), 8)
        rows = self.calls(sid)
        self.assertEqual(sum(1 for row in rows if row["status"] == "ok"), 8)
        rejected = [row for row in rows if row["error"] == "call_budget_exhausted"]
        self.assertEqual(len(rejected), 1)
        self.assertEqual(rejected[0]["mode"], "card_stage")
        self.assertEqual(rejected[0]["status"], "error")
        self.assertEqual(rejected[0]["configId"], bound_id)
        status, issued = self.issue(fx["cid"], sid)
        self.assertEqual(status, 200, issued)
        status, obj = self.generate(issued["leaseToken"], {"prompt": "new stage lease", "max_tokens": 8})
        self.assertEqual(status, 200, obj)
        self.assertEqual(len(_MockChatUpstream.requests), 9)

    def test_16_output_token_budget_is_shared_and_settled_across_calls(self):
        _other, bound = self.bound_stack()
        fx = self.setup_stage()
        self.bind(bound["config"]["id"])
        _MockChatUpstream.set_usage(prompt=1, completion=3, total=4)
        status, obj = self.generate(fx["token"], {"prompt": "reserve all", "max_tokens": 4096})
        self.assertEqual(status, 200, obj)
        self.assertEqual(obj["usage"], {"promptTokens": 1, "completionTokens": 3, "totalTokens": 4})
        self.assertEqual(_MockChatUpstream.requests[-1]["body"]["max_tokens"], 300)
        status, obj = self.generate(fx["token"], {"prompt": "over remaining", "max_tokens": 4096})
        self.assertEqual(status, 429, obj)
        self.assertEqual(obj["code"], "output_budget_exhausted")
        self.assertEqual(len(_MockChatUpstream.requests), 1)
        status, obj = self.generate(fx["token"], {"prompt": "fits", "max_tokens": 100})
        self.assertEqual(status, 200, obj)
        self.assertEqual(len(_MockChatUpstream.requests), 2)
        rows = self.calls(fx["sid"])
        errors = [row for row in rows if row["status"] == "error"]
        self.assertEqual(len(errors), 1)
        self.assertEqual(errors[0]["error"], "output_budget_exhausted")
        self.assertEqual(errors[0]["configId"], bound["config"]["id"])

    def test_17_concurrent_calls_share_one_lease_and_hit_concurrency_limit(self):
        _other, bound = self.bound_stack()
        fx = self.setup_stage()
        self.bind(bound["config"]["id"])
        received, release = threading.Event(), threading.Event()
        cls = _MockChatUpstream
        with cls.lock:
            cls.gate_enabled = True
            cls.gate_received = received
            cls.gate_release = release
        first_result: list[tuple[int, object]] = []

        def first_call():
            try:
                first_result.append(self.generate(fx["token"], {"prompt": "slow first", "max_tokens": 16}))
            except Exception as exc:  # pragma: no cover - surfaced by assertion below
                first_result.append((-1, repr(exc)))

        worker = threading.Thread(target=first_call, daemon=True)
        try:
            worker.start()
            self.assertTrue(received.wait(8), "first upstream request never arrived")
            status, obj = self.generate(fx["token"], {"prompt": "concurrent second", "max_tokens": 16})
            self.assertEqual(status, 429, obj)
            self.assertEqual(obj["code"], "concurrency_limit")
        finally:
            release.set()
            worker.join(10)
        self.assertFalse(worker.is_alive())
        self.assertEqual(len(first_result), 1)
        self.assertEqual(first_result[0][0], 200, first_result[0][1])
        self.assertEqual(first_result[0][1]["status"], "ok")
        self.assertEqual(len(cls.requests), 1)
        rows = self.calls(fx["sid"])
        self.assertEqual(sum(1 for row in rows if row["status"] == "ok"), 1)
        rejected = [row for row in rows if row["error"] == "concurrency_limit"]
        self.assertEqual(len(rejected), 1)
        self.assertEqual(rejected[0]["mode"], "card_stage")
        self.assertEqual(rejected[0]["status"], "error")
        self.assertEqual(rejected[0]["configId"], bound["config"]["id"])
        self.assertEqual(self.service.active_lease_count(), 1)

    # ---------------- failure sanitization ----------------

    def test_18_upstream_failure_is_sanitized_and_ledgered_then_recovers(self):
        _other, bound = self.bound_stack()
        fx = self.setup_stage()
        self.bind(bound["config"]["id"])
        cls = _MockChatUpstream
        with cls.lock:
            cls.status = 500
        status, obj = self.generate(fx["token"], {"prompt": "UPSTREAM_PROMPT_CANARY_44aa", "max_tokens": 16})
        self.assertEqual(status, 502, obj)
        self.assertEqual(obj["code"], "generation_failed")
        self.assertEqual(obj["result"]["status"], "error")
        self.assertEqual(obj["result"]["error"], "invoker_error")
        self.assertEqual(obj["result"]["text"], "")
        self.assertNotIn(cls.error_canary, json.dumps(obj))
        self.assertNotIn("sk-bound-secret", json.dumps(obj))
        self.assertEqual(len(cls.requests), 1)
        rows = self.calls(fx["sid"])
        self.assertEqual(len(rows), 1)
        row = rows[0]
        self.assertEqual(row["mode"], "card_stage")
        self.assertEqual(row["status"], "error")
        self.assertEqual(row["configId"], bound["config"]["id"])
        self.assertEqual(row["model"], "bound-model")
        self.assertEqual(row["error"], "invoker_error")
        self.assertEqual((row["promptTokens"], row["completionTokens"], row["totalTokens"], row["outputChars"]), (0, 0, 0, 0))
        self.assertIsNotNone(row["finishedAt"])
        self.assertNotIn("UPSTREAM_PROMPT_CANARY_44aa", self.raw_ledger_dump())
        self.assertNotIn(cls.error_canary, self.raw_ledger_dump())
        self.assertNotIn(fx["token"], self.raw_ledger_dump())
        with cls.lock:
            cls.status = 200
        status, obj = self.generate(fx["token"], {"prompt": "recovers", "max_tokens": 16})
        self.assertEqual(status, 200, obj)
        self.assertEqual(obj["text"], "Synthetic card stage reply 42")
        rows = self.calls(fx["sid"])
        self.assertEqual(len(rows), 2)
        self.assertEqual(rows[0]["status"], "ok")
        self.assertEqual(rows[1]["status"], "error")


if __name__ == "__main__":
    unittest.main()
