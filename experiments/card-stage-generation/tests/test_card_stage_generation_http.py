"""Integration tests for the Card Stage generation HTTP boundary.

A real threaded backend and a local mock chat upstream are used. The mock records
the outbound request so tests can assert which saved chat configuration, prompt,
sampling and credentials the trusted host chose. No real network is used.
"""
from __future__ import annotations

import contextlib
import http.client
import json
import pathlib
import shutil
import sqlite3
import tempfile
import threading
import time
import unittest
from datetime import datetime, timedelta, timezone
from unittest import mock

from backend import card_stage_budget as durable
from backend import card_stage_gateway as gateway
from backend import card_stage_generation as generation
from backend import card_stage_generation_http as generation_http
from backend import main as backend_main
from backend.database.repo import Repo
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

    @contextlib.contextmanager
    def temporary_service(self, *, repo=None, **kwargs):
        original = self.server.card_stage_generation
        service = generation_http.CardStageGenerationService(repo or backend_main.REPO, **kwargs)
        self.server.card_stage_generation = service
        try:
            yield service
        finally:
            self.server.card_stage_generation = original
            service.close()

    def usage(self, cid=None, *, headers=None, query=True):
        path = "/api/card-stage/generation-usage"
        if query:
            from urllib.parse import quote
            path += "?characterId=" + quote(str(cid or ""), safe="")
        hdrs = self.auth_headers() if headers is None else headers
        return self.json_request("GET", path, headers=hdrs)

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
            {"role": "system", "content": "card prompt rules"},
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
        status, obj = self.generate(token, {"messages": [{"role": "tool", "content": "not allowed"}]})
        self.assertEqual(status, 400, obj)
        self.assertEqual(obj["code"], "role_not_allowed")
        self.assertEqual(len(_MockChatUpstream.requests), 0)
        # A trusted card may supply system prompt content; it is forwarded as an ordinary message,
        # never merged with host instructions or credentials.
        card_messages = [
            {"role": "system", "content": "card prompt rules"},
            {"role": "user", "content": "card user message"},
            {"role": "assistant", "content": "card assistant message"},
            {"role": "user", "content": "card follow-up"},
        ]
        status, obj = self.generate(token, {"messages": card_messages})
        self.assertEqual(status, 200, obj)
        self.assertEqual(obj["status"], "ok")
        self.assertEqual(len(_MockChatUpstream.requests), 1)
        upstream = _MockChatUpstream.requests[0]["body"]
        self.assertEqual(upstream["messages"], card_messages)
        self.assertEqual(upstream["model"], "bound-model")
        self.assertNotIn("apiKey", upstream)
        self.assertNotIn("sk-bound-secret", json.dumps(upstream))
        self.assertEqual(self.ok("GET", "/api/card-stage/generation-binding")["binding"]["configId"], bound["config"]["id"])
        rows = self.calls(fx["sid"])
        self.assertEqual(len(rows), len(overrides) + 5)
        self.assertTrue(all(row["mode"] == "card_stage" for row in rows))
        self.assertTrue(all(row["configId"] == bound["config"]["id"] for row in rows))
        accepted_rows = [row for row in rows if row["status"] == "ok"]
        self.assertEqual(len(accepted_rows), 1)
        self.assertEqual(accepted_rows[0]["error"], "")
        self.assertTrue(all(row["status"] == "error" for row in rows if row is not accepted_rows[0]))
        codes = {row["error"] for row in rows}
        self.assertIn("forbidden_override", codes)
        self.assertIn("ambiguous_prompt", codes)
        self.assertIn("missing_prompt", codes)
        self.assertIn("role_not_allowed", codes)
        status, obj = self.generate(token, {"prompt": "valid after rejections", "max_tokens": 16})
        self.assertEqual(status, 200, obj)
        self.assertEqual(len(_MockChatUpstream.requests), 2)
        self.assertEqual(_MockChatUpstream.requests[1]["body"]["model"], "bound-model")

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

    def test_15_daily_call_budget_persists_across_calls_and_new_stage_leases(self):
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
        self.assertEqual(status, 429, obj)
        self.assertEqual(obj["code"], "call_budget_exhausted")
        self.assertEqual(len(_MockChatUpstream.requests), 8)
        rows = self.calls(sid)
        self.assertEqual(sum(1 for row in rows if row["status"] == "ok"), 8)
        rejected = [row for row in rows if row["error"] == "call_budget_exhausted"]
        self.assertEqual(len(rejected), 2)
        self.assertTrue(all(row["mode"] == "card_stage" and row["status"] == "error" for row in rejected))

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

    # ---------------- durable per-character budgets ----------------

    def test_19_durable_usage_survives_new_repo_and_service_on_same_database(self):
        other, bound = self.bound_stack()
        fx = self.setup_stage()
        self.bind(bound["config"]["id"])
        with self.temporary_service() as first:
            for index in range(8):
                status, obj = self.generate(fx["token"], {"prompt": f"restart call {index}", "max_tokens": 8})
                self.assertEqual(status, 200, (index, obj))
            self.assertEqual(len(_MockChatUpstream.requests), 8)
        # The first service and its in-memory gateway leases are now closed. Build a
        # fresh Repo/service on the same SQLite file; neither quotas nor usage reset.
        restarted_repo = Repo(self.data_dir)
        with self.temporary_service(repo=restarted_repo) as restarted:
            self.assertIs(restarted.repo, restarted_repo)
            self.assertEqual(restarted.active_lease_count(), 0)
            status, obj = self.generate(fx["token"], {"prompt": "after restart", "max_tokens": 8})
            self.assertEqual(status, 429, obj)
            self.assertEqual(obj["code"], "call_budget_exhausted")
            self.assertEqual(len(_MockChatUpstream.requests), 8)
            self.assertEqual(restarted.active_lease_count(), 1)
            status, obj = self.bind(other["config"]["id"])
            self.assertEqual(status, 200, obj)
            status, issued = self.issue(fx["cid"], fx["sid"])
            self.assertEqual(status, 200, issued)
            status, obj = self.generate(issued["leaseToken"], {"prompt": "new lease and binding", "max_tokens": 8})
            self.assertEqual(status, 429, obj)
            self.assertEqual(obj["code"], "call_budget_exhausted")
            self.assertEqual(len(_MockChatUpstream.requests), 8)
            rows = self.calls(fx["sid"])
            self.assertEqual(sum(1 for row in rows if row["status"] == "ok"), 8)
            rejected = list(reversed([row for row in rows if row["error"] == "call_budget_exhausted"]))
            self.assertEqual(len(rejected), 2)
            self.assertTrue(all(row["mode"] == "card_stage" and row["status"] == "error" for row in rejected))
            self.assertEqual(rejected[-1]["configId"], other["config"]["id"])

    def test_20_usage_endpoint_reports_character_day_limits_and_requires_host_auth(self):
        _other, bound = self.bound_stack()
        fx = self.setup_stage()
        self.bind(bound["config"]["id"])
        fixed = datetime(2026, 12, 29, 12, 0, tzinfo=timezone.utc)
        limits = durable.BudgetLimits(max_calls=3, max_input_chars=1000, max_output_tokens=50)
        with self.temporary_service(limits=limits, wall_clock=lambda: fixed):
            status, obj = self.usage(headers={gateway.LEASE_HEADER: fx["token"]})
            self.assertEqual(status, 401, obj)
            status, obj = self.usage(headers={"Cookie": "lin_session=" + "x" * 32})
            self.assertEqual(status, 401, obj)
            expected_limits = {"calls": 3, "inputChars": 1000, "outputTokens": 50}
            status, obj = self.usage(fx["cid"])
            self.assertEqual(status, 200, obj)
            self.assertEqual(obj, {"day": "2026-12-29", "calls": 0, "inputChars": 0, "outputTokens": 0, "limits": expected_limits})
            for bad in ("", "   "):
                status, obj = self.usage(bad)
                self.assertEqual(status, 400, obj)
                self.assertEqual(obj["code"], "invalid_character_id")
            status, obj = self.usage(query=False)
            self.assertEqual(status, 400, obj)
            self.assertEqual(obj["code"], "invalid_character_id")
            prompt = "abcde"
            status, obj = self.generate(fx["token"], {"prompt": prompt, "max_tokens": 10})
            self.assertEqual(status, 200, obj)
            expected = {"day": "2026-12-29", "calls": 1, "inputChars": 5, "outputTokens": 7, "limits": expected_limits}
            status, obj = self.usage(fx["cid"])
            self.assertEqual(status, 200, obj)
            self.assertEqual(obj, expected)
            status, by_lease = self.usage(query=False, headers=self.auth_headers(lease=fx["token"]))
            self.assertEqual(status, 200, by_lease)
            self.assertEqual(by_lease, expected)
            serialized = json.dumps((obj, by_lease))
            self.assertNotIn(prompt, serialized)
            self.assertNotIn(fx["token"], serialized)
            self.assertNotIn("sk-bound-secret", serialized)
            status, unknown = self.usage("char-without-usage")
            self.assertEqual(status, 200, unknown)
            self.assertEqual(unknown, {"day": "2026-12-29", "calls": 0, "inputChars": 0, "outputTokens": 0, "limits": expected_limits})

    def test_21_input_character_budget_rejects_valid_overage_without_charging_invalid_payloads(self):
        _other, bound = self.bound_stack()
        fx = self.setup_stage()
        self.bind(bound["config"]["id"])
        limits = durable.BudgetLimits(max_calls=10, max_input_chars=10, max_output_tokens=100)
        with self.temporary_service(limits=limits):
            status, obj = self.generate(fx["token"], {"prompt": "123456", "max_tokens": 10})
            self.assertEqual(status, 200, obj)
            self.assertEqual(len(_MockChatUpstream.requests), 1)
            for bad, code in (({"prompt": "x" * 40000}, "prompt_too_long"), ({"prompt": "x", "model": "evil"}, "forbidden_override")):
                status, obj = self.generate(fx["token"], bad)
                self.assertEqual(status, 400, (code, obj))
                self.assertEqual(obj["code"], code)
            status, obj = self.generate(fx["token"], {"prompt": "12345", "max_tokens": 10})
            self.assertEqual(status, 429, obj)
            self.assertEqual(obj["code"], "input_budget_exhausted")
            self.assertEqual(len(_MockChatUpstream.requests), 1)
            status, obj = self.usage(fx["cid"])
            self.assertEqual(status, 200, obj)
            self.assertEqual((obj["calls"], obj["inputChars"], obj["outputTokens"]), (1, 6, 7))
            # Exactly reaching the daily character allowance is admitted.
            status, obj = self.generate(fx["token"], {"prompt": "7890", "max_tokens": 10})
            self.assertEqual(status, 200, obj)
            self.assertEqual(len(_MockChatUpstream.requests), 2)
            status, obj = self.usage(fx["cid"])
            self.assertEqual((obj["calls"], obj["inputChars"], obj["outputTokens"]), (2, 10, 14))
            rows = self.calls(fx["sid"])
            self.assertEqual(sum(1 for row in rows if row["status"] == "ok"), 2)
            self.assertEqual({row["error"] for row in rows if row["status"] == "error"},
                             {"prompt_too_long", "forbidden_override", "input_budget_exhausted"})

    def test_22_output_budget_records_reported_overshoot_verbatim_and_denies_the_next_call(self):
        _other, bound = self.bound_stack()
        fx = self.setup_stage()
        self.bind(bound["config"]["id"])
        limits = durable.BudgetLimits(max_calls=5, max_input_chars=1000, max_output_tokens=20)
        with self.temporary_service(limits=limits):
            _MockChatUpstream.set_usage(prompt=1, completion=7, total=8)
            status, obj = self.generate(fx["token"], {"prompt": "a", "max_tokens": 10})
            self.assertEqual(status, 200, obj)
            _MockChatUpstream.set_usage(prompt=1, completion=15, total=16)
            status, obj = self.generate(fx["token"], {"prompt": "bb", "max_tokens": 10})
            self.assertEqual(status, 200, obj)
            self.assertEqual(obj["usage"], {"promptTokens": 1, "completionTokens": 15, "totalTokens": 16})
            self.assertEqual([rec["body"]["max_tokens"] for rec in _MockChatUpstream.requests], [10, 10])
            status, obj = self.generate(fx["token"], {"prompt": "c", "max_tokens": 1})
            self.assertEqual(status, 429, obj)
            self.assertEqual(obj["code"], "output_budget_exhausted")
            self.assertEqual(len(_MockChatUpstream.requests), 2)
            status, obj = self.usage(fx["cid"])
            self.assertEqual(status, 200, obj)
            self.assertEqual((obj["calls"], obj["inputChars"], obj["outputTokens"]), (2, 3, 22))
            rows = list(reversed(self.calls(fx["sid"])))
            self.assertEqual([row["status"] for row in rows], ["ok", "ok", "error"])
            self.assertEqual(rows[1]["completionTokens"], 15)
            self.assertEqual(rows[2]["error"], "output_budget_exhausted")
            self.assertEqual(rows[2]["configId"], bound["config"]["id"])

    def test_23_upstream_errors_and_timeouts_retain_full_output_reservations(self):
        _other, bound = self.bound_stack()
        fx = self.setup_stage()
        self.bind(bound["config"]["id"])
        limits = durable.BudgetLimits(max_calls=6, max_input_chars=1000, max_output_tokens=100)
        transport = generation.GenerationBudget(call_timeout_seconds=0.2, lease_seconds=5)
        cls = _MockChatUpstream
        with self.temporary_service(limits=limits, budget=transport):
            with cls.lock:
                cls.status = 500
            status, obj = self.generate(fx["token"], {"prompt": "err", "max_tokens": 16})
            self.assertEqual(status, 502, obj)
            self.assertEqual(obj["code"], "generation_failed")
            status, obj = self.usage(fx["cid"])
            self.assertEqual((obj["calls"], obj["inputChars"], obj["outputTokens"]), (1, 3, 16))
            with cls.lock:
                cls.status = 200
            _MockChatUpstream.set_usage(prompt=1, completion=7, total=8)
            status, obj = self.generate(fx["token"], {"prompt": "success", "max_tokens": 12})
            self.assertEqual(status, 200, obj)
            self.assertEqual(obj["usage"]["completionTokens"], 7)
            status, obj = self.usage(fx["cid"])
            self.assertEqual((obj["calls"], obj["inputChars"], obj["outputTokens"]), (2, 10, 23))
            received, release = threading.Event(), threading.Event()
            with cls.lock:
                cls.gate_enabled = True
                cls.gate_received = received
                cls.gate_release = release
            try:
                status, obj = self.generate(fx["token"], {"prompt": "slow timeout", "max_tokens": 20})
            finally:
                release.set()
            self.assertEqual(status, 504, obj)
            self.assertEqual(obj["code"], "generation_timeout")
            self.assertEqual((obj["result"]["status"], obj["result"]["error"], obj["result"]["text"]), ("timeout", "timeout", ""))
            self.assertTrue(received.is_set())
            self.assertEqual(len(cls.requests), 3)
            self.assertEqual(cls.requests[-1]["body"]["max_tokens"], 20)
            status, obj = self.usage(fx["cid"])
            self.assertEqual((obj["calls"], obj["inputChars"], obj["outputTokens"]), (3, 22, 43))
            rows = list(reversed(self.calls(fx["sid"])))
            self.assertEqual([(row["status"], row["error"]) for row in rows],
                             [("error", "invoker_error"), ("ok", ""), ("error", "timeout")])

    def test_24_concurrent_http_calls_are_atomically_capped_by_durable_call_budget(self):
        _other, bound = self.bound_stack()
        fx = self.setup_stage()
        self.bind(bound["config"]["id"])
        limits = durable.BudgetLimits(max_calls=2, max_input_chars=1000, max_output_tokens=100)
        transport = generation.GenerationBudget(max_concurrent=4)
        cls = _MockChatUpstream
        release = threading.Event()
        results: list[tuple[int, object] | None] = [None] * 5
        with cls.lock:
            cls.gate_enabled = True
            cls.gate_received = threading.Event()
            cls.gate_release = release
        with self.temporary_service(limits=limits, budget=transport):
            def invoke(index):
                try:
                    results[index] = self.generate(fx["token"], {"prompt": f"parallel {index}", "max_tokens": 8})
                except Exception as exc:  # pragma: no cover - surfaced by assertions
                    results[index] = (-1, repr(exc))

            workers = [threading.Thread(target=invoke, args=(index,), daemon=True) for index in range(5)]
            try:
                for worker in workers:
                    worker.start()
                deadline = time.monotonic() + 8
                # Rejected calls settle immediately; the two admitted calls must also have reached
                # the gated upstream before asserting the request count, or this observes a race.
                while time.monotonic() < deadline and (sum(result is not None for result in results) < 3 or len(cls.requests) < 2):
                    time.sleep(0.01)
                self.assertEqual(sum(result is not None for result in results), 3, results)
                self.assertEqual(len(cls.requests), 2, "only the two reserved calls may reach upstream")
            finally:
                release.set()
                for worker in workers:
                    worker.join(10)
            self.assertTrue(all(not worker.is_alive() for worker in workers))
            self.assertEqual(len(cls.requests), 2)
            statuses = [result[0] if result is not None else None for result in results]
            self.assertEqual(sorted(statuses), [200, 200, 429, 429, 429])
            denied = [result[1] for result in results if result is not None and result[0] == 429]
            self.assertTrue(all(obj["code"] == "call_budget_exhausted" for obj in denied))
            self.assertEqual(cls.requests[0]["body"]["max_tokens"], 8)
            status, obj = self.usage(fx["cid"])
            self.assertEqual(status, 200, obj)
            prompts = [rec["body"]["messages"][0]["content"] for rec in cls.requests]
            self.assertEqual((obj["calls"], obj["inputChars"], obj["outputTokens"]),
                             (2, sum(len(prompt) for prompt in prompts), 14))
            rows = self.calls(fx["sid"])
            self.assertEqual(len(rows), 5)
            self.assertEqual(sum(1 for row in rows if row["status"] == "ok"), 2)
            rejected = [row for row in rows if row["status"] != "ok"]
            self.assertEqual(len(rejected), 3)
            self.assertTrue(all(row["mode"] == "card_stage" and row["error"] == "call_budget_exhausted" for row in rejected))

    def test_25_settlement_failure_fails_closed_logs_sanitized_and_keeps_the_hold(self):
        _other, bound = self.bound_stack()
        fx = self.setup_stage()
        self.bind(bound["config"]["id"])
        limits = durable.BudgetLimits(max_calls=5, max_input_chars=1000, max_output_tokens=20)
        prompt = "SETTLEMENT_PROMPT_CANARY_71d1"
        with self.temporary_service(limits=limits):
            canary = "SETTLEMENT_SECRET_CANARY_44f0 sk-settlement-secret"
            with mock.patch.object(durable, "settle", side_effect=sqlite3.OperationalError(canary)):
                with self.assertLogs("backend.card_stage_generation", level="WARNING") as captured:
                    status, obj = self.generate(fx["token"], {"prompt": prompt, "max_tokens": 15})
            self.assertEqual(status, 503, obj)
            self.assertEqual(obj["code"], "accounting_error")
            self.assertEqual(obj["result"]["status"], "error")
            self.assertEqual(obj["result"]["error"], "accounting_error")
            self.assertEqual(obj["result"]["text"], "")
            self.assertEqual(obj["result"]["usage"], {"promptTokens": 0, "completionTokens": 0, "totalTokens": 0})
            self.assertEqual(len(_MockChatUpstream.requests), 1)
            serialized = json.dumps(obj) + "\n".join(captured.output)
            for forbidden in ("SETTLEMENT_SECRET_CANARY", "sk-settlement-secret", "Synthetic card stage reply 42", prompt):
                self.assertNotIn(forbidden, serialized)
            self.assertIn("OperationalError", "\n".join(captured.output))
            rows = self.calls(fx["sid"])
            self.assertEqual(len(rows), 1)
            self.assertEqual((rows[0]["mode"], rows[0]["status"], rows[0]["error"], rows[0]["configId"]),
                             ("card_stage", "error", "accounting_error", bound["config"]["id"]))
            status, obj = self.usage(fx["cid"])
            self.assertEqual((obj["calls"], obj["inputChars"], obj["outputTokens"]), (1, len(prompt), 0))
            with backend_main.REPO.db() as conn:
                raw = durable.get_usage(conn, fx["cid"], day=durable.day_scope())
            self.assertEqual((raw.calls, raw.input_chars, raw.output_tokens, raw.reserved_tokens),
                             (1, len(prompt), 0, 15))
            # The unfinalized hold remains charged, so another call cannot fit.
            status, obj = self.generate(fx["token"], {"prompt": "after failed settlement", "max_tokens": 6})
            self.assertEqual(status, 429, obj)
            self.assertEqual(obj["code"], "output_budget_exhausted")
            self.assertEqual(len(_MockChatUpstream.requests), 1)
            self.assertEqual(len(self.calls(fx["sid"])), 2)

    def test_26_reservation_store_failure_fails_closed_before_upstream(self):
        _other, bound = self.bound_stack()
        fx = self.setup_stage()
        self.bind(bound["config"]["id"])
        limits = durable.BudgetLimits(max_calls=5, max_input_chars=1000, max_output_tokens=100)
        prompt = "RESERVATION_PROMPT_CANARY_92b2"
        with self.temporary_service(limits=limits):
            canary = "RESERVATION_SECRET_CANARY_8b9c sk-reservation-secret"
            with mock.patch.object(durable, "reserve", side_effect=sqlite3.OperationalError(canary)):
                with self.assertLogs("backend.card_stage_generation", level="WARNING") as captured:
                    status, obj = self.generate(fx["token"], {"prompt": prompt, "max_tokens": 15})
            self.assertEqual(status, 503, obj)
            self.assertEqual(obj["code"], "budget_unavailable")
            self.assertEqual(len(_MockChatUpstream.requests), 0)
            logs = "\n".join(captured.output)
            serialized = json.dumps(obj) + logs + self.raw_ledger_dump()
            for forbidden in ("RESERVATION_SECRET_CANARY", "sk-reservation-secret", prompt, fx["token"]):
                self.assertNotIn(forbidden, serialized)
            self.assertIn("OperationalError", logs)
            rows = self.calls(fx["sid"])
            self.assertEqual(len(rows), 1)
            self.assertEqual((rows[0]["mode"], rows[0]["status"], rows[0]["error"], rows[0]["configId"]),
                             ("card_stage", "error", "budget_unavailable", bound["config"]["id"]))
            status, obj = self.usage(fx["cid"])
            self.assertEqual((obj["calls"], obj["inputChars"], obj["outputTokens"]), (0, 0, 0))

    def test_27_environment_budget_limits_have_defaults_clamps_and_explicit_override(self):
        env = generation_http
        self.assertEqual(env.budget_limits_from_env({}), durable.BudgetLimits(max_calls=8, max_input_chars=200000, max_output_tokens=4096))
        tuned = {
            env.ENV_DAILY_CALLS: " 3 ", env.ENV_DAILY_INPUT_CHARS: "1200", env.ENV_DAILY_OUTPUT_TOKENS: "75",
        }
        self.assertEqual(env.budget_limits_from_env(tuned), durable.BudgetLimits(max_calls=3, max_input_chars=1200, max_output_tokens=75))
        huge = {
            env.ENV_DAILY_CALLS: str(env.MAX_DAILY_CALLS + 1),
            env.ENV_DAILY_INPUT_CHARS: str(env.MAX_DAILY_INPUT_CHARS + 1),
            env.ENV_DAILY_OUTPUT_TOKENS: str(env.MAX_DAILY_OUTPUT_TOKENS + 1),
        }
        self.assertEqual(env.budget_limits_from_env(huge), durable.BudgetLimits(
            max_calls=env.MAX_DAILY_CALLS, max_input_chars=env.MAX_DAILY_INPUT_CHARS, max_output_tokens=env.MAX_DAILY_OUTPUT_TOKENS,
        ))
        nonpositive = {env.ENV_DAILY_CALLS: "-5", env.ENV_DAILY_INPUT_CHARS: "-1", env.ENV_DAILY_OUTPUT_TOKENS: "-100"}
        self.assertEqual(env.budget_limits_from_env(nonpositive), durable.BudgetLimits(max_calls=0, max_input_chars=0, max_output_tokens=0))
        invalid = {env.ENV_DAILY_CALLS: "many", env.ENV_DAILY_INPUT_CHARS: "2.5", env.ENV_DAILY_OUTPUT_TOKENS: ""}
        self.assertEqual(env.budget_limits_from_env(invalid), durable.BudgetLimits(max_calls=8, max_input_chars=200000, max_output_tokens=4096))
        with mock.patch.dict("os.environ", tuned):
            with self.temporary_service() as configured:
                self.assertEqual(configured.limits, durable.BudgetLimits(max_calls=3, max_input_chars=1200, max_output_tokens=75))
            explicit = durable.BudgetLimits(max_calls=4, max_input_chars=4321, max_output_tokens=99)
            with self.temporary_service(limits=explicit) as overridden:
                self.assertEqual(overridden.limits, explicit)

    def test_28_daily_budget_is_per_character_and_rolls_over_at_utc_midnight(self):
        _other, bound = self.bound_stack()
        self.bind(bound["config"]["id"])
        clock = {"now": datetime(2026, 12, 30, 7, 30, tzinfo=timezone(timedelta(hours=8)))}
        limits = durable.BudgetLimits(max_calls=1, max_input_chars=1000, max_output_tokens=100)
        with self.temporary_service(limits=limits, wall_clock=lambda: clock["now"]):
            first = self.setup_stage()
            second = self.setup_stage()
            status, obj = self.generate(first["token"], {"prompt": "first", "max_tokens": 8})
            self.assertEqual(status, 200, obj)
            status, obj = self.generate(first["token"], {"prompt": "second", "max_tokens": 8})
            self.assertEqual(status, 429, obj)
            self.assertEqual(obj["code"], "call_budget_exhausted")
            status, usage = self.usage(first["cid"])
            self.assertEqual(status, 200, usage)
            self.assertEqual((usage["day"], usage["calls"], usage["inputChars"], usage["outputTokens"]), ("2026-12-29", 1, 5, 7))
            status, obj = self.generate(second["token"], {"prompt": "other", "max_tokens": 8})
            self.assertEqual(status, 200, obj)
            status, usage = self.usage(second["cid"])
            self.assertEqual((usage["day"], usage["calls"], usage["outputTokens"]), ("2026-12-29", 1, 7))
            # Just after UTC midnight the same character receives a fresh daily allowance.
            clock["now"] = datetime(2026, 12, 30, 0, 1, tzinfo=timezone.utc)
            status, obj = self.generate(first["token"], {"prompt": "next day", "max_tokens": 8})
            self.assertEqual(status, 200, obj)
            status, usage = self.usage(first["cid"])
            self.assertEqual((usage["day"], usage["calls"], usage["inputChars"], usage["outputTokens"]), ("2026-12-30", 1, 8, 7))
            status, usage = self.usage(second["cid"])
            self.assertEqual((usage["day"], usage["calls"], usage["inputChars"], usage["outputTokens"]), ("2026-12-30", 0, 0, 0))
            self.assertEqual(len(_MockChatUpstream.requests), 3)

    def test_29_configured_daily_limits_above_gateway_defaults_are_authoritative(self):
        stack = self.make_chat_stack("Raised Limits", model="raised-model", api_key="sk-raised-secret", params={})
        fx = self.setup_stage()
        self.bind(stack["config"]["id"])
        limits = durable.BudgetLimits(max_calls=11, max_input_chars=300000, max_output_tokens=6000)
        _MockChatUpstream.set_usage(prompt=1, completion=500, total=501)
        prompts = []
        with self.temporary_service(limits=limits):
            for index in range(11):
                prefix = f"raised {index} "
                prompt = prefix + "x" * (20000 - len(prefix))
                prompts.append(prompt)
                status, obj = self.generate(fx["token"], {"prompt": prompt, "max_tokens": 500})
                self.assertEqual(status, 200, (index, obj))
                self.assertEqual(obj["usage"]["completionTokens"], 500)
            self.assertEqual(len(_MockChatUpstream.requests), 11)
            self.assertEqual([rec["body"]["max_tokens"] for rec in _MockChatUpstream.requests], [500] * 11)
            status, obj = self.generate(fx["token"], {"prompt": "twelve", "max_tokens": 500})
            self.assertEqual(status, 429, obj)
            self.assertEqual(obj["code"], "call_budget_exhausted")
            self.assertEqual(len(_MockChatUpstream.requests), 11)
            status, usage = self.usage(fx["cid"])
            self.assertEqual(status, 200, usage)
            self.assertEqual((usage["calls"], usage["inputChars"], usage["outputTokens"]), (11, sum(map(len, prompts)), 5500))
            self.assertEqual(usage["limits"], {"calls": 11, "inputChars": 300000, "outputTokens": 6000})
            rows = self.calls(fx["sid"])
            self.assertEqual(sum(1 for row in rows if row["status"] == "ok"), 11)
            self.assertEqual([row["error"] for row in rows if row["status"] != "ok"], ["call_budget_exhausted"])
            self.assertNotIn("raised 0", self.raw_ledger_dump())
            self.assertNotIn("x" * 100, self.raw_ledger_dump())


if __name__ == "__main__":
    unittest.main()
