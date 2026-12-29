"""Mock-only tests for the in-memory card generation gateway; no model, network, iframe or database is used."""
from __future__ import annotations

import hashlib
import json
import threading
import time
import unittest
import uuid

from backend import card_stage_generation as gen

_UNSET = object()


class _DurableStub:
    """In-memory stand-in for a durable quota store; records every reserve and settlement attempt."""

    def __init__(self, *, deny_code=None, settle_error=None):
        self.lock = threading.Lock()
        self.reserves = []
        self.settles = []
        self.settle_attempts = []
        self.deny_code = deny_code
        self.settle_error = settle_error

    def reserve(self, context, *, input_chars, max_output_tokens):
        with self.lock:
            self.reserves.append((context.character_id, input_chars, max_output_tokens))
            if self.deny_code is not None:
                raise gen.GenerationRejected(self.deny_code, "generation quota denied", status=429)
            return f"durable-{len(self.reserves)}"

    def settle(self, reservation, *, actual_output_tokens):
        with self.lock:
            self.settle_attempts.append((reservation, actual_output_tokens))
            if self.settle_error is not None:
                raise self.settle_error
            self.settles.append((reservation, actual_output_tokens))


class GenerationGatewayTests(unittest.TestCase):
    def setUp(self):
        self.ledger: list[dict] = []
        self.ledger_lock = threading.Lock()
        self.requests: list[gen.GenerationRequest] = []
        self.bindings: list[gen.HostBinding] = []
        self.cancel_events: list[threading.Event] = []
        self.handler = self._ok_handler
        self.gateway = gen.GenerationGateway(self._invoke, on_ledger=self._capture_ledger)
        self.addCleanup(self.gateway.close)

    def _capture_ledger(self, event):
        with self.ledger_lock:
            self.ledger.append(event)

    def _invoke(self, request, binding, cancel_event):
        self.requests.append(request)
        self.bindings.append(binding)
        self.cancel_events.append(cancel_event)
        return self.handler(request, binding, cancel_event)

    @staticmethod
    def _ok_handler(request, binding, cancel_event):
        return gen.GenerationResult(
            text="synthetic reply", finish_reason="stop",
            usage=gen.GenerationUsage(prompt_tokens=2, completion_tokens=1, total_tokens=3),
        )

    @staticmethod
    def _binding(**overrides):
        values = {
            "config_id": "cfg-1", "model": "mock/chat-model", "kind": "chat", "allowed": True,
            "config_name": "Saved Mock Config", "provider_id": "provider-1", "provider_name": "Mock Provider",
            "preset_id": "preset-1", "preset_name": "Mock Preset",
        }
        values.update(overrides)
        return gen.HostBinding(**values)

    def _context(self, binding=_UNSET, **overrides):
        values = {"session_id": "session-1", "character_id": "character-1"}
        values["binding"] = self._binding() if binding is _UNSET else binding
        values.update(overrides)
        return gen.TrustedContext(**values)

    def _open(self, gateway=None, *, budget=None, binding=_UNSET, context=None):
        target = self.gateway if gateway is None else gateway
        return target.open_lease(context or self._context(binding=binding), budget=budget)

    def _start(self, lease, payload, gateway=None):
        target = self.gateway if gateway is None else gateway
        box: dict = {}

        def run():
            try:
                box["result"] = target.generate(lease, payload)
            except BaseException as exc:
                box["error"] = exc

        thread = threading.Thread(target=run, daemon=True)
        thread.start()
        return thread, box

    @staticmethod
    def _join(test, thread, box, label="generation"):
        thread.join(2.5)
        test.assertFalse(thread.is_alive(), f"{label} thread did not finish")
        if "error" in box:
            raise box["error"]
        return box["result"]

    @staticmethod
    def _wait_until(predicate, timeout=2.0):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if predicate():
                return True
            threading.Event().wait(0.005)
        return predicate()

    def _assert_rejected(self, lease, payload, code, gateway=None):
        target = self.gateway if gateway is None else gateway
        with self.assertRaises(gen.GenerationRejected) as caught:
            target.generate(lease, payload)
        self.assertEqual(caught.exception.code, code)
        self.assertEqual(caught.exception.reason, code)
        return caught.exception

    def test_success_returns_only_sanitized_result_and_normalized_request(self):
        self.handler = lambda request, binding, cancel_event: gen.GenerationResult(
            call_id="invoker-spoofed-id", status="ok", text="Hello card", finish_reason="stop",
            usage=gen.GenerationUsage(prompt_tokens=7, completion_tokens=3, total_tokens=10),
            duration_ms=999999, error="RAW_INVOKER_ERROR_CANARY",
        )
        lease = self._open()
        payload = {
            "prompt": "  Keep exact whitespace\n", "temperature": 1, "top_p": 0.9, "top_k": 40,
            "max_tokens": 128, "presence_penalty": -0.5, "frequency_penalty": 0.25,
            "stop": ["END", "STOP"], "stream": False, "seed": 42, "foo": "DROPPED_VALUE_CANARY",
        }
        result = self.gateway.generate(lease, payload)

        self.assertTrue(result.ok)
        self.assertEqual(result.status, "ok")
        self.assertEqual(result.text, "Hello card")
        self.assertEqual(result.finish_reason, "stop")
        self.assertEqual(result.usage, gen.GenerationUsage(7, 3, 10))
        self.assertIsNone(result.error)
        self.assertEqual(uuid.UUID(result.call_id).version, 4)
        self.assertNotEqual(result.call_id, "invoker-spoofed-id")
        self.assertGreaterEqual(result.duration_ms, 0)
        self.assertNotEqual(result.duration_ms, 999999)
        self.assertEqual(
            set(result.as_dict()),
            {"callId", "status", "text", "finishReason", "usage", "durationMs", "error"},
        )
        self.assertEqual(result.as_dict()["usage"], {"promptTokens": 7, "completionTokens": 3, "totalTokens": 10})

        self.assertEqual(len(self.requests), 1)
        request = self.requests[0]
        self.assertEqual(request.call_id, result.call_id)
        self.assertEqual(request.prompt, "  Keep exact whitespace\n")
        self.assertIsNone(request.messages)
        self.assertEqual(request.input_chars, len(payload["prompt"]))
        self.assertEqual(request.temperature, 1.0)
        self.assertIsInstance(request.temperature, float)
        self.assertEqual(request.top_p, 0.9)
        self.assertEqual(request.top_k, 40)
        self.assertEqual(request.max_tokens, 128)
        self.assertEqual(request.presence_penalty, -0.5)
        self.assertEqual(request.frequency_penalty, 0.25)
        self.assertEqual(request.stop, ("END", "STOP"))
        self.assertFalse(request.stream)
        self.assertEqual(request.ignored_field_count, 2)
        self.assertEqual(request.timeout_seconds, 120.0)
        self.assertRegex(request.fingerprint, r"^[0-9a-f]{64}$")
        self.assertEqual(self.bindings[0], self._binding())
        self.assertEqual(self.bindings[0].config_id, "cfg-1")

        expected_hash = hashlib.sha256(lease.encode("ascii")).hexdigest()
        self.assertEqual([event["event"] for event in self.ledger], ["start", "success"])
        start, success = self.ledger
        for event in self.ledger:
            self.assertEqual(event["mode"], "card_stage")
            self.assertEqual(event["callId"], result.call_id)
            self.assertEqual(event["leaseIdHash"], expected_hash)
            self.assertEqual(event["sessionId"], "session-1")
            self.assertEqual(event["characterId"], "character-1")
            self.assertEqual(event["configId"], "cfg-1")
            self.assertEqual(event["configName"], "Saved Mock Config")
            self.assertEqual(event["model"], "mock/chat-model")
            self.assertEqual(event["providerId"], "provider-1")
            self.assertEqual(event["providerName"], "Mock Provider")
            self.assertEqual(event["presetId"], "preset-1")
            self.assertEqual(event["presetName"], "Mock Preset")
            self.assertFalse(event["stream"])
        self.assertEqual(start["status"], "running")
        self.assertEqual(start["error"], "")
        self.assertEqual(start["promptTokens"], 0)
        self.assertEqual(success["status"], "ok")
        self.assertEqual(success["error"], "")
        self.assertEqual(success["promptTokens"], 7)
        self.assertEqual(success["completionTokens"], 3)
        self.assertEqual(success["totalTokens"], 10)
        self.assertEqual(success["outputChars"], len("Hello card"))
        self.assertEqual(success["durationMs"], result.duration_ms)
        serialized = json.dumps(self.ledger)
        for canary in (lease, "Keep exact whitespace", "Hello card", "DROPPED_VALUE_CANARY", "RAW_INVOKER_ERROR_CANARY"):
            self.assertNotIn(canary, serialized)

    def test_fingerprint_is_stable_and_ignores_dropped_fields_and_call_metadata(self):
        self.handler = lambda request, binding, cancel_event: gen.GenerationResult(
            text="ok", usage=gen.GenerationUsage(prompt_tokens=1, completion_tokens=0, total_tokens=1),
        )
        first_lease = self._open()
        second_lease = self._open()
        self.gateway.generate(first_lease, {"prompt": "abc", "temperature": 0.5, "max_tokens": 10, "seed": 1})
        self.gateway.generate(second_lease, {"prompt": "abc", "temperature": 0.5, "max_tokens": 10, "other": "x", "third": "y"})
        self.gateway.generate(first_lease, {"prompt": "abcd", "temperature": 0.5, "max_tokens": 10})

        first, second, third = self.requests
        self.assertEqual(first.fingerprint, second.fingerprint)
        self.assertNotEqual(first.fingerprint, third.fingerprint)
        self.assertEqual(first.ignored_field_count, 1)
        self.assertEqual(second.ignored_field_count, 2)
        self.assertNotEqual(first.call_id, second.call_id)
        self.assertNotEqual(first.call_id, third.call_id)

    def test_messages_mode_preserves_order_and_accepts_parameter_boundaries(self):
        lease = self._open()
        payload = {
            "messages": [
                {"role": "system", "content": "Card prompt rules"},
                {"role": "user", "content": "Hi"}, {"role": "assistant", "content": "Hello"},
                {"role": "user", "content": "Continue"},
            ],
            "temperature": 0, "top_p": 0, "top_k": 1, "max_tokens": 4096,
            "presence_penalty": -2, "frequency_penalty": 2, "stop": "DONE", "stream": True,
        }
        self.handler = lambda request, binding, cancel_event: gen.GenerationResult(
            text="continued", finish_reason="length", usage=gen.GenerationUsage(4, 0, 4),
        )
        result = self.gateway.generate(lease, payload)
        self.assertTrue(result.ok)
        request = self.requests[0]
        self.assertIsNone(request.prompt)
        self.assertEqual(gen.ALLOWED_MESSAGE_ROLES, ("system", "user", "assistant"))
        self.assertEqual(request.messages, (
            gen.GenerationMessage("system", "Card prompt rules"),
            gen.GenerationMessage("user", "Hi"), gen.GenerationMessage("assistant", "Hello"),
            gen.GenerationMessage("user", "Continue"),
        ))
        self.assertEqual(request.input_chars, len("Card prompt rules") + len("Hi") + len("Hello") + len("Continue"))
        self.assertEqual(request.temperature, 0.0)
        self.assertEqual(request.top_p, 0.0)
        self.assertEqual(request.top_k, 1)
        self.assertEqual(request.presence_penalty, -2.0)
        self.assertEqual(request.frequency_penalty, 2.0)
        self.assertEqual(request.stop, ("DONE",))
        self.assertTrue(request.stream)
        self.assertEqual(request.ignored_field_count, 0)
        self.assertEqual([event["event"] for event in self.ledger], ["start", "success"])
        self.assertTrue(all(event["stream"] is True for event in self.ledger))
        self.assertEqual(result.finish_reason, "length")

    def test_rejects_non_objects_and_invalid_prompt_shapes(self):
        lease = self._open()
        cases = [
            (None, "payload_not_object"), ("prompt", "payload_not_object"), ([], "payload_not_object"),
            (42, "payload_not_object"), (True, "payload_not_object"),
            ({1: "x", "prompt": "valid"}, "invalid_field_name"),
            ({}, "missing_prompt"),
            ({"prompt": "x", "messages": [{"role": "user", "content": "y"}]}, "ambiguous_prompt"),
            ({"prompt": None}, "invalid_prompt"), ({"prompt": 5}, "invalid_prompt"),
            ({"prompt": ""}, "empty_prompt"), ({"prompt": "\n\t"}, "empty_prompt"),
            ({"prompt": "x" * (gen.MAX_PROMPT_CHARS + 1)}, "prompt_too_long"),
        ]
        for payload, code in cases:
            with self.subTest(code=code, payload_type=type(payload).__name__):
                self._assert_rejected(lease, payload, code)
        self.assertEqual(self.requests, [])
        self.assertEqual(len(self.ledger), len(cases))
        self.assertTrue(all(event["event"] == "rejected" for event in self.ledger))
        self.assertEqual([event["error"] for event in self.ledger], [code for _, code in cases])
        status = self.gateway.lease_status(lease)
        self.assertEqual(status.calls_started, 0)
        self.assertEqual(status.output_tokens_remaining, gen.HARD_MAX_OUTPUT_TOKENS)

    def test_rejects_invalid_message_shapes_roles_and_oversize_inputs(self):
        lease = self._open()
        cases = [
            ({"messages": "x"}, "invalid_messages"), ({"messages": {}}, "invalid_messages"),
            ({"messages": []}, "empty_messages"), ({"messages": ["x"]}, "invalid_message"),
            ({"messages": [{}]}, "invalid_message"),
            ({"messages": [{"role": "user"}]}, "invalid_message"),
            ({"messages": [{"content": "x"}]}, "invalid_message"),
            ({"messages": [{"role": "user", "content": "x", "name": "bob"}]}, "invalid_message"),
            ({"messages": [{"role": "user", "content": "x", 1: "extra"}]}, "invalid_message"),
            ({"messages": [{"role": "user", "content": "x", "api_key": "sk-SECRET"}]}, "forbidden_override"),
            ({"messages": [{"role": "user", "content": 1}]}, "invalid_message_content"),
            ({"messages": [{"role": "user", "content": "   "}]}, "empty_message_content"),
            ({"messages": [{"role": 1, "content": "x"}]}, "invalid_role"),
            ({"messages": [{"role": "user", "content": "x" * (gen.MAX_MESSAGE_CHARS + 1)}]}, "message_too_long"),
            ({"messages": [{"role": "user", "content": "x" * gen.MAX_MESSAGE_CHARS}] * 5}, "input_too_long"),
            ({"messages": [{"role": "user", "content": "x"}] * (gen.MAX_MESSAGES + 1)}, "too_many_messages"),
        ]
        cases.extend(({"messages": [{"role": role, "content": "x"}]}, "role_not_allowed")
                     for role in ("tool", "developer", "function", "User", "assistant "))
        for payload, code in cases:
            with self.subTest(code=code):
                self._assert_rejected(lease, payload, code)
        self.assertEqual(self.requests, [])
        self.assertEqual(len(self.ledger), len(cases))
        self.assertTrue(all(event["event"] == "rejected" and event["error"] == code for event, (_, code) in zip(self.ledger, cases)))
        self.assertEqual(self.gateway.lease_status(lease).calls_started, 0)

    def test_rejects_out_of_range_or_mistyped_sampling_parameters(self):
        lease = self._open()
        bad_values = {
            "temperature": ([-0.01, 2.01, True, False, "0.5", None, float("nan"), float("inf"), 10 ** 400], "invalid_temperature"),
            "top_p": ([-0.1, 1.01, True, "0.5", None, float("nan")], "invalid_top_p"),
            "top_k": ([0, -1, 1001, 1.0, True, "40", None], "invalid_top_k"),
            "max_tokens": ([0, -1, 4097, 1.0, True, "128", None], "invalid_max_tokens"),
            "presence_penalty": ([-2.01, 2.01, True, float("nan"), None, "0"], "invalid_presence_penalty"),
            "frequency_penalty": ([-2.01, 2.01, False, float("-inf"), None], "invalid_frequency_penalty"),
            "stop": ([["a"] * 5, [1], ["ok", 2], ("a", "b"), None, {"a": 1}, [""], ["x" * 257]], "invalid_stop"),
            "stream": ([1, 0, "true", None, [], {}], "invalid_stream"),
        }
        attempts = 0
        for field, (values, code) in bad_values.items():
            for value in values:
                attempts += 1
                with self.subTest(field=field, value_type=type(value).__name__):
                    self._assert_rejected(lease, {"prompt": "hello", field: value}, code)
        self.assertEqual(attempts, len(self.ledger))
        self.assertEqual(self.requests, [])
        self.assertEqual(self.gateway.lease_status(lease).calls_started, 0)

    def test_rejects_sensitive_override_fields_and_ignores_benign_unknowns(self):
        lease = self._open()
        sensitive = (
            "api_key", "apiKey", "API-KEY", "x-api-key", "base_url", "baseUrl", "baseURL", "headers",
            "extraHeaders", "proxy", "custom_api", "customApi", "config", "config_id", "model", "provider_id",
            "preset", "url", "base_uri", "endpoint", "authorization", "secret", "password", "token",
            "maxTokens", "access_key", "key", "auth", "api",
        )
        for field in sensitive:
            with self.subTest(field=field):
                exc = self._assert_rejected(lease, {"prompt": "valid", field: "sk-SECRET-CANARY"}, "forbidden_override")
                self.assertNotIn("sk-SECRET-CANARY", str(exc))
        self.assertEqual(self.requests, [])
        self.assertEqual(len(self.ledger), len(sensitive))
        self.assertNotIn("sk-SECRET-CANARY", json.dumps(self.ledger))

        self.handler = lambda request, binding, cancel_event: gen.GenerationResult(
            text="accepted", usage=gen.GenerationUsage(1, 0, 1),
        )
        result = self.gateway.generate(lease, {
            "prompt": "valid", "seed": 7, "logit_bias": {"1": 2}, "user": "card", "mystery": "ignored",
        })
        self.assertTrue(result.ok)
        self.assertEqual(self.requests[0].ignored_field_count, 4)
        self.assertEqual(self.requests[0].prompt, "valid")

    def test_binding_and_context_must_be_trusted_policy_approved_chat_grants(self):
        valid = self._binding()
        invalid_contexts = [
            None, {}, "context", self._context(binding=valid, session_id=""), self._context(binding=valid, character_id="  "),
            self._context(binding=valid, session_id="bad\nnewline"), self._context(binding=valid, character_id=5),
        ]
        for context in invalid_contexts:
            with self.subTest(context=type(context).__name__):
                with self.assertRaises(gen.GenerationRejected) as caught:
                    self.gateway.open_lease(context)
                self.assertEqual(caught.exception.code, "invalid_context")

        invalid_bindings = [
            None, {"config_id": "cfg", "model": "m", "kind": "chat", "allowed": True},
            self._binding(config_id=""), self._binding(config_id="   "), self._binding(model=""),
            self._binding(model=None), self._binding(config_name=5), self._binding(provider_id="bad\r\nvalue"),
            self._binding(preset_name="x" * 257),
        ]
        for binding in invalid_bindings:
            with self.subTest(binding=repr(binding)[:100]):
                with self.assertRaises(gen.GenerationRejected) as caught:
                    self.gateway.open_lease(self._context(binding=binding))
                self.assertEqual(caught.exception.code, "invalid_binding")

        for binding in (self._binding(allowed=False), self._binding(allowed=1), self._binding(allowed=None)):
            with self.assertRaises(gen.GenerationRejected) as caught:
                self.gateway.open_lease(self._context(binding=binding))
            self.assertEqual(caught.exception.code, "binding_not_allowed")
        for kind in ("embedding", "image", "CHAT", "", None):
            with self.assertRaises(gen.GenerationRejected) as caught:
                self.gateway.open_lease(self._context(binding=self._binding(kind=kind, allowed=True)))
            self.assertEqual(caught.exception.code, "binding_kind_not_chat")

        self.assertEqual(self.ledger, [])
        lease = self._open()
        self.assertTrue(gen.GenerationGateway(self._invoke).open_lease(self._context()))
        self.assertTrue(self.gateway.generate(lease, {"prompt": "allowed"}).ok)

    def test_budget_validation_only_accepts_bounded_host_grants(self):
        invalid = [
            gen.GenerationBudget(max_concurrent=0), gen.GenerationBudget(max_concurrent=gen.HARD_MAX_CONCURRENT + 1),
            gen.GenerationBudget(max_concurrent=True), gen.GenerationBudget(max_calls=0), gen.GenerationBudget(max_calls=9),
            gen.GenerationBudget(max_calls=True), gen.GenerationBudget(max_input_chars=0),
            gen.GenerationBudget(max_input_chars=gen.HARD_MAX_INPUT_CHARS + 1), gen.GenerationBudget(max_input_chars=True),
            gen.GenerationBudget(max_output_tokens=0), gen.GenerationBudget(max_output_tokens=gen.HARD_MAX_OUTPUT_TOKENS + 1),
            gen.GenerationBudget(max_output_tokens=True), gen.GenerationBudget(lease_seconds=0),
            gen.GenerationBudget(lease_seconds=-1), gen.GenerationBudget(lease_seconds=300.1),
            gen.GenerationBudget(lease_seconds=float("nan")), gen.GenerationBudget(lease_seconds=float("inf")),
            gen.GenerationBudget(lease_seconds=True), gen.GenerationBudget(lease_seconds="300"),
            gen.GenerationBudget(call_timeout_seconds=0), gen.GenerationBudget(call_timeout_seconds=120.1),
            gen.GenerationBudget(call_timeout_seconds=float("inf")), gen.GenerationBudget(call_timeout_seconds=True),
            gen.GenerationBudget(call_timeout_seconds="1"),
            {"max_concurrent": 1},
        ]
        for budget in invalid:
            with self.subTest(budget=repr(budget)[:120]):
                with self.assertRaises(gen.GenerationRejected) as caught:
                    self.gateway.open_lease(self._context(), budget=budget)
                self.assertEqual(caught.exception.code, "invalid_budget")
        valid = gen.GenerationBudget(max_concurrent=2, max_calls=3, max_input_chars=50, max_output_tokens=30,
                                     lease_seconds=5, call_timeout_seconds=2)
        self.assertIsInstance(self.gateway.open_lease(self._context(), budget=valid), str)
        with self.assertRaises(gen.GenerationRejected) as caught:
            gen.GenerationGateway(self._invoke, default_budget=gen.GenerationBudget(max_calls=9))
        self.assertEqual(caught.exception.code, "invalid_budget")

    def test_constructor_requires_callable_dependencies(self):
        for kwargs in ({"invoke": None}, {"invoke": "not-callable"}, {"invoke": self._invoke, "on_ledger": "bad"},
                       {"invoke": self._invoke, "clock": 42}):
            with self.subTest(keys=tuple(kwargs)):
                with self.assertRaises(TypeError):
                    gen.GenerationGateway(**kwargs)
        gateway = gen.GenerationGateway(self._invoke, clock=time.monotonic)
        self.addCleanup(gateway.close)
        self.assertTrue(gateway.generate(gateway.open_lease(self._context()), {"prompt": "ok"}).ok)
        for durable_budget in ("bad", 42, object(), {"reserve": lambda *a, **k: None}):
            with self.subTest(durable_budget=type(durable_budget).__name__):
                with self.assertRaises(TypeError):
                    gen.GenerationGateway(self._invoke, durable_budget=durable_budget)

    # ---------------- durable quota hook ----------------

    def test_durable_hook_validates_first_then_is_authoritative_beyond_local_limits(self):
        completions = {"longer": 4, "again!": 6, "z": 3}

        def handler(request, binding, cancel_event):
            return gen.GenerationResult(
                text=f"reply-{request.prompt}", finish_reason="stop",
                usage=gen.GenerationUsage(prompt_tokens=1, completion_tokens=completions[request.prompt], total_tokens=1 + completions[request.prompt]),
            )

        self.handler = handler
        durable = _DurableStub()
        transport = gen.GenerationBudget(
            max_concurrent=2, max_calls=1, max_input_chars=3, max_output_tokens=5,
            lease_seconds=5, call_timeout_seconds=2,
        )
        gateway = gen.GenerationGateway(
            self._invoke, on_ledger=self._capture_ledger, default_budget=transport, durable_budget=durable,
        )
        self.addCleanup(gateway.close)
        lease = gateway.open_lease(self._context())
        self._assert_rejected(lease, {"prompt": "   "}, "empty_prompt", gateway)
        self.assertEqual((durable.reserves, durable.settles, len(self.requests)), ([], [], 0))

        first = gateway.generate(lease, {"prompt": "longer", "max_tokens": 10})
        second = gateway.generate(lease, {"prompt": "again!", "max_tokens": 8})
        third = gateway.generate(lease, {"prompt": "z"})
        for result in (first, second, third):
            self.assertTrue(result.ok)
            self.assertTrue(result.text.startswith("reply-"))
        # Each call exceeded the in-memory lease allowance (calls/input/output), yet the hook admitted all three.
        self.assertEqual(durable.reserves, [("character-1", 6, 10), ("character-1", 6, 8), ("character-1", 1, 5)])
        self.assertEqual(durable.settles, [("durable-1", 4), ("durable-2", 6), ("durable-3", 3)])
        self.assertEqual([(request.prompt, request.max_tokens) for request in self.requests],
                         [("longer", 10), ("again!", 8), ("z", 5)])
        status = gateway.lease_status(lease)
        self.assertEqual((status.active_calls, status.calls_started), (0, 3))
        self.assertEqual([(event["event"], event["status"]) for event in self.ledger],
                         [("rejected", "rejected")] + [("start", "running"), ("success", "ok")] * 3)

    def test_durable_quota_denial_is_sanitized_and_never_invokes_or_settles(self):
        durable = _DurableStub(deny_code="call_budget_exhausted")
        gateway = gen.GenerationGateway(self._invoke, on_ledger=self._capture_ledger, durable_budget=durable)
        self.addCleanup(gateway.close)
        lease = gateway.open_lease(self._context())
        with self.assertRaises(gen.GenerationRejected) as caught:
            gateway.generate(lease, {"prompt": "DENIAL_PROMPT_CANARY_3a1", "max_tokens": 9})
        self.assertEqual((caught.exception.code, caught.exception.status), ("call_budget_exhausted", 429))
        self.assertEqual(durable.reserves, [("character-1", len("DENIAL_PROMPT_CANARY_3a1"), 9)])
        self.assertEqual((durable.settles, self.requests), ([], []))
        self.assertEqual([(event["event"], event["error"]) for event in self.ledger], [("rejected", "call_budget_exhausted")])
        self.assertEqual(gateway.lease_status(lease).calls_started, 0)
        serialized = json.dumps(self.ledger)
        for forbidden in (lease, "DENIAL_PROMPT_CANARY_3a1", "generation quota denied"):
            self.assertNotIn(forbidden, serialized)

    def test_durable_hook_retains_full_reservation_for_errors_invalid_replies_and_zero_usage(self):
        def handler(request, binding, cancel_event):
            prompt = request.prompt
            if prompt == "returned-error":
                return gen.GenerationResult(
                    status="error", text="SHOULD_NOT_LEAK", finish_reason="stop",
                    error="RAW_CANARY", usage=gen.GenerationUsage(prompt_tokens=9, completion_tokens=9, total_tokens=18),
                )
            if prompt == "raise":
                raise RuntimeError("RAW_UPSTREAM_EXCEPTION_CANARY")
            if prompt == "invalid-shape":
                return {"text": "INVALID_REPLY_CANARY", "usage": gen.GenerationUsage(1, 1, 2)}
            if prompt == "negative":
                return gen.GenerationResult(text="NEGATIVE_REPLY_CANARY", usage=gen.GenerationUsage(prompt_tokens=-1, completion_tokens=1))
            return gen.GenerationResult(
                text="explicit zero reply", finish_reason="stop",
                usage=gen.GenerationUsage(prompt_tokens=2, completion_tokens=0, total_tokens=2),
            )

        self.handler = handler
        durable = _DurableStub()
        gateway = gen.GenerationGateway(self._invoke, on_ledger=self._capture_ledger, durable_budget=durable)
        self.addCleanup(gateway.close)
        lease = gateway.open_lease(self._context())
        outputs = [
            gateway.generate(lease, {"prompt": "returned-error", "max_tokens": 12}),
            gateway.generate(lease, {"prompt": "raise", "max_tokens": 8}),
            gateway.generate(lease, {"prompt": "invalid-shape", "max_tokens": 7}),
            gateway.generate(lease, {"prompt": "negative", "max_tokens": 6}),
            gateway.generate(lease, {"prompt": "zero", "max_tokens": 5}),
        ]
        for index, result in enumerate(outputs[:4]):
            self.assertFalse(result.ok)
            self.assertEqual(result.status, "error")
            self.assertEqual(result.text, "")
            self.assertEqual(result.usage, gen.GenerationUsage())
            self.assertEqual(result.error, ["invoker_error", "invoker_error", "invalid_result", "invalid_result"][index])
        zero = outputs[4]
        self.assertTrue(zero.ok)
        self.assertEqual(zero.usage, gen.GenerationUsage(prompt_tokens=2, completion_tokens=0, total_tokens=2))
        self.assertEqual([reserve[2] for reserve in durable.reserves], [12, 8, 7, 6, 5])
        # Failures and a success with no positive completion evidence never refund the reservation.
        self.assertEqual(durable.settles, [("durable-1", 12), ("durable-2", 8), ("durable-3", 7), ("durable-4", 6), ("durable-5", 5)])
        serialized = json.dumps(self.ledger) + json.dumps([result.as_dict() for result in outputs])
        for forbidden in ("SHOULD_NOT_LEAK", "RAW_CANARY", "RAW_UPSTREAM_EXCEPTION_CANARY", "INVALID_REPLY_CANARY", "NEGATIVE_REPLY_CANARY"):
            self.assertNotIn(forbidden, serialized)
        self.assertEqual([event["event"] for event in self.ledger if event["event"] == "success"], ["success"])
        self.assertEqual([event["event"] for event in self.ledger if event["event"] == "error"], ["error"] * 4)

    def test_durable_hook_retains_full_reservation_for_timeout_cancellation_and_local_refusal(self):
        release = threading.Event()
        started = threading.Event()
        self.addCleanup(release.set)

        def handler(request, binding, cancel_event):
            if request.prompt == "timeout":
                cancel_event.wait(2)
                return gen.GenerationResult(text="LATE_TIMEOUT_SECRET", usage=gen.GenerationUsage(1, 8, 9))
            if request.prompt == "cancel":
                started.set()
                cancel_event.wait(2)
                return gen.GenerationResult(text="LATE_CANCEL_SECRET", usage=gen.GenerationUsage(1, 9, 10))
            if request.prompt == "hold":
                started.set()
                if not release.wait(2):
                    raise RuntimeError("test did not release")
                return gen.GenerationResult(text="held", finish_reason="stop", usage=gen.GenerationUsage(1, 1, 2))
            return gen.GenerationResult(text="fast", finish_reason="stop", usage=gen.GenerationUsage(1, 1, 2))

        self.handler = handler
        durable = _DurableStub()
        budget = gen.GenerationBudget(max_concurrent=1, max_output_tokens=100, lease_seconds=5, call_timeout_seconds=0.08)
        gateway = gen.GenerationGateway(self._invoke, on_ledger=self._capture_ledger, default_budget=budget, durable_budget=durable)
        self.addCleanup(gateway.close)
        lease = gateway.open_lease(self._context())
        timed_out = gateway.generate(lease, {"prompt": "timeout", "max_tokens": 11})
        self.assertEqual((timed_out.status, timed_out.error, timed_out.text), ("timeout", "timeout", ""))
        self.assertTrue(self._wait_until(lambda: gateway.lease_status(lease).active_calls == 0))

        thread, box = self._start(lease, {"prompt": "cancel", "max_tokens": 13}, gateway)
        self.assertTrue(started.wait(2))
        self.assertTrue(gateway.revoke(lease))
        cancelled = self._join(self, thread, box, "cancelled hook call")
        self.assertEqual((cancelled.status, cancelled.error, cancelled.text), ("cancelled", "lease_revoked", ""))
        self.assertTrue(self._wait_until(lambda: gateway.lease_status(lease).active_calls == 0))

        # A local concurrency refusal happens after reservation, so it is settled at the full reserved amount.
        fresh_lease = gateway.open_lease(self._context())
        started.clear()
        holder, holder_box = self._start(fresh_lease, {"prompt": "hold", "max_tokens": 7}, gateway)
        self.assertTrue(started.wait(2))
        self._assert_rejected(fresh_lease, {"prompt": "overlap", "max_tokens": 6}, "concurrency_limit", gateway)
        release.set()
        held = self._join(self, holder, holder_box, "held hook call")
        self.assertTrue(held.ok)
        self.assertEqual(durable.reserves, [
            ("character-1", 7, 11), ("character-1", 6, 13), ("character-1", 4, 7), ("character-1", 7, 6),
        ])
        self.assertEqual(durable.settles, [
            ("durable-1", 11), ("durable-2", 13), ("durable-4", 6), ("durable-3", 1),
        ])
        serialized = json.dumps(self.ledger) + json.dumps([timed_out.as_dict(), cancelled.as_dict(), held.as_dict()])
        for forbidden in ("LATE_TIMEOUT_SECRET", "LATE_CANCEL_SECRET"):
            self.assertNotIn(forbidden, serialized)

    def test_durable_settlement_failure_fails_closed_and_logs_no_exception_text(self):
        self.handler = lambda request, binding, cancel_event: gen.GenerationResult(
            text="MODEL_TEXT_MUST_NOT_ESCAPE", finish_reason="stop", usage=gen.GenerationUsage(1, 1, 2),
        )
        canary = "DURABLE_SETTLE_SECRET_CANARY_44b2"
        durable = _DurableStub(settle_error=RuntimeError(canary))
        gateway = gen.GenerationGateway(self._invoke, on_ledger=self._capture_ledger, durable_budget=durable)
        self.addCleanup(gateway.close)
        lease = gateway.open_lease(self._context())
        with self.assertLogs("backend.card_stage_generation", level="WARNING") as captured:
            result = gateway.generate(lease, {"prompt": "SETTLE_PROMPT_CANARY", "max_tokens": 8})
        self.assertFalse(result.ok)
        self.assertEqual((result.status, result.error, result.text, result.finish_reason, result.usage),
                         ("error", "accounting_error", "", None, gen.GenerationUsage()))
        self.assertEqual(len(self.requests), 1)
        self.assertEqual(durable.settle_attempts, [("durable-1", 1)])
        self.assertEqual(durable.settles, [])
        self.assertEqual([(event["event"], event["status"], event["error"]) for event in self.ledger],
                         [("start", "running", ""), ("error", "error", "accounting_error")])
        self.assertEqual(self.ledger[-1]["outputChars"], 0)
        logs = "\n".join(captured.output)
        self.assertIn("RuntimeError", logs)
        serialized = logs + json.dumps(self.ledger) + json.dumps(result.as_dict())
        for forbidden in (canary, "MODEL_TEXT_MUST_NOT_ESCAPE", "SETTLE_PROMPT_CANARY"):
            self.assertNotIn(forbidden, serialized)

    def test_successive_calls_succeed_until_the_call_budget_is_exhausted(self):
        self.handler = lambda request, binding, cancel_event: gen.GenerationResult(
            text="ok", usage=gen.GenerationUsage(1, 0, 1),
        )
        budget = gen.GenerationBudget(max_calls=3, max_output_tokens=30, max_input_chars=100,
                                      lease_seconds=5, call_timeout_seconds=2)
        lease = self._open(budget=budget)
        results = [self.gateway.generate(lease, {"prompt": f"call-{index}", "max_tokens": 5}) for index in range(3)]
        self.assertTrue(all(result.ok for result in results))
        self.assertEqual(len({result.call_id for result in results}), 3)
        for _ in range(2):
            self._assert_rejected(lease, {"prompt": "one-too-many", "max_tokens": 5}, "call_budget_exhausted")
        self.assertEqual(len(self.requests), 3)
        status = self.gateway.lease_status(lease)
        self.assertEqual((status.calls_started, status.calls_remaining, status.active_calls), (3, 0, 0))
        self.assertEqual(status.output_tokens_remaining, 30)
        self.assertEqual([event["event"] for event in self.ledger],
                         ["start", "success"] * 3 + ["rejected", "rejected"])
        self.assertTrue(all(event["error"] == "call_budget_exhausted" for event in self.ledger[-2:]))

    def test_output_budget_reconciles_actual_completion_tokens_and_caps_omitted_max_tokens(self):
        completions = {"a": 3, "b": 5, "c": 5, "d": 2}
        self.handler = lambda request, binding, cancel_event: gen.GenerationResult(
            text="ok", finish_reason="stop",
            usage=gen.GenerationUsage(prompt_tokens=1, completion_tokens=completions[request.prompt],
                                      total_tokens=1 + completions[request.prompt]),
        )
        budget = gen.GenerationBudget(max_calls=5, max_output_tokens=10, max_input_chars=1000,
                                      lease_seconds=5, call_timeout_seconds=2)
        lease = self._open(budget=budget)
        first = self.gateway.generate(lease, {"prompt": "a", "max_tokens": 8})
        self.assertTrue(first.ok)
        self.assertEqual(self.gateway.lease_status(lease).output_tokens_remaining, 7)
        self._assert_rejected(lease, {"prompt": "b", "max_tokens": 8}, "output_budget_exhausted")
        self.assertEqual(len(self.requests), 1)
        third = self.gateway.generate(lease, {"prompt": "c", "max_tokens": 5})
        self.assertTrue(third.ok)
        self.assertEqual(self.gateway.lease_status(lease).output_tokens_remaining, 2)
        fourth = self.gateway.generate(lease, {"prompt": "d"})
        self.assertTrue(fourth.ok)
        self.assertEqual(self.gateway.lease_status(lease).output_tokens_remaining, 0)
        self._assert_rejected(lease, {"prompt": "e"}, "output_budget_exhausted")
        self.assertEqual(len(self.requests), 3)
        self.assertEqual([(request.prompt, request.max_tokens) for request in self.requests],
                         [("a", 8), ("c", 5), ("d", 2)])
        self.assertEqual(self.requests[2].ignored_field_count, 0)
        status = self.gateway.lease_status(lease)
        self.assertEqual((status.calls_started, status.calls_remaining, status.output_tokens_remaining), (3, 2, 0))
        self.assertEqual(status.input_chars_remaining, 997)
        self.assertEqual([event["error"] for event in self.ledger if event["event"] == "rejected"],
                         ["output_budget_exhausted", "output_budget_exhausted"])

    def test_invalid_or_overrunning_invoker_replies_are_discarded_without_refund(self):
        def handler(request, binding, cancel_event):
            if request.prompt == "overrun":
                return gen.GenerationResult(
                    text="SHOULD_NOT_LEAK_OVERRUN", finish_reason="stop",
                    usage=gen.GenerationUsage(prompt_tokens=1, completion_tokens=6, total_tokens=7),
                )
            if request.prompt == "negative":
                return gen.GenerationResult(
                    text="SHOULD_NOT_LEAK_NEGATIVE", usage=gen.GenerationUsage(prompt_tokens=-1, completion_tokens=1),
                )
            return {"text": "INVALID_REPLY_SECRET", "usage": gen.GenerationUsage(prompt_tokens=1, completion_tokens=1)}

        self.handler = handler
        budget = gen.GenerationBudget(max_calls=5, max_output_tokens=12, max_input_chars=100,
                                      lease_seconds=5, call_timeout_seconds=2)
        lease = self._open(budget=budget)
        first = self.gateway.generate(lease, {"prompt": "overrun", "max_tokens": 5})
        second = self.gateway.generate(lease, {"prompt": "negative", "max_tokens": 5})
        third = self.gateway.generate(lease, {"prompt": "not-result", "max_tokens": 2})
        for result in (first, second, third):
            self.assertFalse(result.ok)
            self.assertEqual((result.status, result.error), ("error", "invalid_result"))
            self.assertEqual((result.text, result.finish_reason, result.usage), ("", None, gen.GenerationUsage()))
        self._assert_rejected(lease, {"prompt": "later", "max_tokens": 1}, "output_budget_exhausted")
        self.assertEqual(len(self.requests), 3)
        status = self.gateway.lease_status(lease)
        self.assertEqual((status.calls_started, status.output_tokens_remaining, status.active_calls), (3, 0, 0))
        self.assertEqual([(event["event"], event["error"]) for event in self.ledger],
                         [("start", ""), ("error", "invalid_result")] * 3 + [("rejected", "output_budget_exhausted")])
        serialized = json.dumps(self.ledger) + json.dumps([first.as_dict(), second.as_dict(), third.as_dict()])
        for canary in ("SHOULD_NOT_LEAK_OVERRUN", "SHOULD_NOT_LEAK_NEGATIVE", "INVALID_REPLY_SECRET"):
            self.assertNotIn(canary, serialized)
        self.assertTrue(all(event["outputChars"] == 0 and event["completionTokens"] == 0
                            for event in self.ledger if event["event"] == "error"))

    def test_invoker_exceptions_and_returned_error_status_are_sanitized(self):
        def handler(request, binding, cancel_event):
            if request.prompt == "raise":
                raise RuntimeError("RAW_UPSTREAM_ERROR sk-UPSTREAM-SECRET")
            return gen.GenerationResult(
                status="error", text="RAW_RETURNED_SECRET", finish_reason="error",
                error="RAW_ERROR_FIELD_SECRET", usage=gen.GenerationUsage(prompt_tokens=9, completion_tokens=9, total_tokens=18),
            )

        self.handler = handler
        budget = gen.GenerationBudget(max_calls=5, max_output_tokens=30, max_input_chars=100,
                                      lease_seconds=5, call_timeout_seconds=2)
        lease = self._open(budget=budget)
        raised = self.gateway.generate(lease, {"prompt": "raise", "max_tokens": 12})
        returned = self.gateway.generate(lease, {"prompt": "returned-error", "max_tokens": 5})
        for result in (raised, returned):
            self.assertFalse(result.ok)
            self.assertEqual(result.status, "error")
            self.assertEqual(result.error, "invoker_error")
            self.assertEqual(result.text, "")
            self.assertIsNone(result.finish_reason)
            self.assertEqual(result.usage, gen.GenerationUsage())
            self.assertEqual(uuid.UUID(result.call_id).version, 4)
            self.assertGreaterEqual(result.duration_ms, 0)
        self.assertEqual(len(self.requests), 2)
        status = self.gateway.lease_status(lease)
        self.assertEqual((status.calls_started, status.output_tokens_remaining, status.active_calls), (2, 13, 0))
        self.assertEqual([(event["event"], event["status"], event["error"]) for event in self.ledger],
                         [("start", "running", ""), ("error", "error", "invoker_error")] * 2)
        self.assertEqual([event["callId"] for event in self.ledger], [raised.call_id, raised.call_id, returned.call_id, returned.call_id])
        serialized = json.dumps(self.ledger) + json.dumps([raised.as_dict(), returned.as_dict()])
        for canary in ("RAW_UPSTREAM_ERROR", "sk-UPSTREAM-SECRET", "RAW_RETURNED_SECRET", "RAW_ERROR_FIELD_SECRET"):
            self.assertNotIn(canary, serialized)

    def test_two_concurrent_workers_reserve_output_and_reject_a_third_call(self):
        state_lock = threading.Lock()
        counters = {"entered": 0, "active": 0, "peak": 0}
        both_entered = threading.Event()
        barrier = threading.Barrier(2)
        release = threading.Event()
        self.addCleanup(release.set)

        def handler(request, binding, cancel_event):
            with state_lock:
                counters["entered"] += 1
                counters["active"] += 1
                counters["peak"] = max(counters["peak"], counters["active"])
                if counters["entered"] == 2:
                    both_entered.set()
            try:
                barrier.wait(timeout=2)
                if not release.wait(2):
                    raise RuntimeError("test did not release workers")
                return gen.GenerationResult(
                    text=f"reply-{request.prompt}", finish_reason="stop", usage=gen.GenerationUsage(1, 0, 1),
                )
            finally:
                with state_lock:
                    counters["active"] -= 1

        ledger: list[dict] = []
        budget = gen.GenerationBudget(max_concurrent=2, max_calls=5, max_output_tokens=20, max_input_chars=100,
                                      lease_seconds=5, call_timeout_seconds=2)
        with gen.GenerationGateway(handler, on_ledger=ledger.append, default_budget=budget) as gateway:
            lease = gateway.open_lease(self._context())
            first_thread, first_box = self._start(lease, {"prompt": "one", "max_tokens": 6}, gateway)
            second_thread, second_box = self._start(lease, {"prompt": "two", "max_tokens": 6}, gateway)
            self.assertTrue(both_entered.wait(2), "both mock invocations should run concurrently")
            status = gateway.lease_status(lease)
            self.assertEqual((status.active_calls, status.calls_started, status.output_tokens_remaining), (2, 2, 8))
            self._assert_rejected(lease, {"prompt": "three", "max_tokens": 6}, "concurrency_limit", gateway)
            self.assertEqual(counters["entered"], 2)
            self.assertEqual(gateway.lease_status(lease).output_tokens_remaining, 8)
            release.set()
            first = self._join(self, first_thread, first_box, "first worker")
            second = self._join(self, second_thread, second_box, "second worker")
            self.assertTrue(first.ok and second.ok)
            self.assertEqual({first.text, second.text}, {"reply-one", "reply-two"})
            self.assertEqual(counters["peak"], 2)
            status = gateway.lease_status(lease)
            self.assertEqual((status.active_calls, status.calls_started, status.output_tokens_remaining), (0, 2, 20))
            self.assertEqual([event["event"] for event in ledger], ["start", "start", "rejected", "success", "success"])
            self.assertEqual(sorted(event["callId"] for event in ledger[:2]), sorted([first.call_id, second.call_id]))
            self.assertEqual(ledger[2]["error"], "concurrency_limit")

    def test_default_concurrency_one_rejects_overlap_without_queueing(self):
        release = threading.Event()
        self.addCleanup(release.set)
        started = threading.Event()

        def handler(request, binding, cancel_event):
            if request.prompt == "first":
                started.set()
                if not release.wait(2):
                    raise RuntimeError("test did not release worker")
            return gen.GenerationResult(text=f"reply-{request.prompt}", usage=gen.GenerationUsage(1, 0, 1))

        self.handler = handler
        lease = self._open()
        first_thread, first_box = self._start(lease, {"prompt": "first"})
        self.assertTrue(started.wait(2))
        self._assert_rejected(lease, {"prompt": "second"}, "concurrency_limit")
        self.assertEqual(self.gateway.lease_status(lease).active_calls, 1)
        release.set()
        first = self._join(self, first_thread, first_box, "first call")
        self.assertTrue(first.ok)
        self.assertEqual(first.text, "reply-first")
        third = self.gateway.generate(lease, {"prompt": "third"})
        self.assertTrue(third.ok)
        self.assertEqual(len(self.requests), 2)
        status = self.gateway.lease_status(lease)
        self.assertEqual((status.active_calls, status.calls_started, status.output_tokens_remaining),
                         (0, 2, gen.HARD_MAX_OUTPUT_TOKENS))
        self.assertEqual([event["event"] for event in self.ledger], ["start", "rejected", "success", "start", "success"])

    def test_revoke_pending_discards_late_result_and_blocks_new_calls(self):
        started = threading.Event()
        observed = threading.Event()
        worker_cancel_observed: dict = {}

        def handler(request, binding, cancel_event):
            started.set()
            worker_cancel_observed["value"] = cancel_event.wait(2)
            observed.set()
            return gen.GenerationResult(
                text="LATE_RESULT_SECRET", finish_reason="stop", usage=gen.GenerationUsage(1, 7, 8),
            )

        self.handler = handler
        budget = gen.GenerationBudget(max_output_tokens=30, max_calls=5, max_input_chars=100,
                                      lease_seconds=5, call_timeout_seconds=2)
        lease = self._open(budget=budget)
        thread, box = self._start(lease, {"prompt": "pending", "max_tokens": 10})
        self.assertTrue(started.wait(2))
        self.assertTrue(self.gateway.revoke(lease))
        result = self._join(self, thread, box, "revoked call")
        self.assertTrue(observed.wait(2))
        self.assertTrue(worker_cancel_observed["value"])
        self.assertEqual((result.status, result.error), ("cancelled", "lease_revoked"))
        self.assertEqual((result.text, result.finish_reason, result.usage), ("", None, gen.GenerationUsage()))
        self.assertTrue(self._wait_until(lambda: self.gateway.lease_status(lease).active_calls == 0))
        self.assertFalse(self.gateway.revoke(lease))
        self._assert_rejected(lease, {"prompt": "after-revoke", "max_tokens": 5}, "lease_revoked")
        self.assertEqual(len(self.requests), 1)
        status = self.gateway.lease_status(lease)
        self.assertTrue(status.revoked)
        self.assertEqual((status.calls_started, status.output_tokens_remaining, status.active_calls), (1, 20, 0))
        self.assertEqual([(event["event"], event["error"]) for event in self.ledger],
                         [("start", ""), ("cancelled", "lease_revoked"), ("rejected", "lease_revoked")])
        self.assertEqual(self.ledger[1]["status"], "cancelled")
        self.assertEqual(self.ledger[1]["outputChars"], 0)
        serialized = json.dumps(self.ledger) + json.dumps(result.as_dict())
        self.assertNotIn("LATE_RESULT_SECRET", serialized)
        self.assertNotIn(lease, serialized)

    def test_cooperative_timeout_signals_cancel_discards_result_and_releases_slot(self):
        started = threading.Event()
        finished = threading.Event()
        worker_cancel_observed: dict = {}

        def handler(request, binding, cancel_event):
            if request.prompt == "slow":
                started.set()
                worker_cancel_observed["value"] = cancel_event.wait(2)
                finished.set()
                return gen.GenerationResult(
                    text="LATE_TIMEOUT_SECRET", finish_reason="stop", usage=gen.GenerationUsage(1, 4, 5),
                )
            return gen.GenerationResult(text="fast reply", finish_reason="stop", usage=gen.GenerationUsage(1, 1, 2))

        self.handler = handler
        budget = gen.GenerationBudget(max_concurrent=1, max_output_tokens=25, max_calls=5, max_input_chars=100,
                                      lease_seconds=2, call_timeout_seconds=0.06)
        lease = self._open(budget=budget)
        began = time.monotonic()
        slow = self.gateway.generate(lease, {"prompt": "slow", "max_tokens": 10})
        elapsed = time.monotonic() - began
        self.assertLess(elapsed, 1.0)
        self.assertGreaterEqual(elapsed, 0.03)
        self.assertEqual((slow.status, slow.error), ("timeout", "timeout"))
        self.assertEqual((slow.text, slow.finish_reason, slow.usage), ("", None, gen.GenerationUsage()))
        self.assertTrue(started.is_set())
        self.assertTrue(finished.wait(2))
        self.assertTrue(worker_cancel_observed["value"])
        self.assertTrue(self._wait_until(lambda: self.gateway.lease_status(lease).active_calls == 0))
        status = self.gateway.lease_status(lease)
        self.assertEqual((status.calls_started, status.output_tokens_remaining, status.active_calls), (1, 15, 0))

        fast = self.gateway.generate(lease, {"prompt": "fast", "max_tokens": 5})
        self.assertTrue(fast.ok)
        self.assertEqual(fast.text, "fast reply")
        self.assertEqual(self.gateway.lease_status(lease).output_tokens_remaining, 14)
        self.assertEqual(len(self.requests), 2)
        self.assertTrue(self.cancel_events[0].is_set())
        self.assertFalse(self.cancel_events[1].is_set())
        self.assertEqual([(event["event"], event["error"]) for event in self.ledger],
                         [("start", ""), ("timeout", "timeout"), ("start", ""), ("success", "")])
        self.assertEqual(self.ledger[1]["status"], "timeout")
        self.assertEqual(self.ledger[1]["outputChars"], 0)
        self.assertEqual(self.ledger[1]["completionTokens"], 0)
        self.assertNotIn("LATE_TIMEOUT_SECRET", json.dumps(self.ledger) + json.dumps(slow.as_dict()))

    def test_noncooperative_timeout_returns_but_keeps_slot_until_worker_exits(self):
        state_lock = threading.Lock()
        started = threading.Event()
        finished = threading.Event()
        release = threading.Event()
        self.addCleanup(release.set)
        invocations = {"count": 0}

        def handler(request, binding, cancel_event):
            with state_lock:
                invocations["count"] += 1
            if request.prompt == "slow":
                started.set()
                release.wait(3)
                finished.set()
                return gen.GenerationResult(
                    text="TOO_LATE_SECRET", finish_reason="stop", usage=gen.GenerationUsage(1, 3, 4),
                )
            return gen.GenerationResult(text="fast ok", finish_reason="stop", usage=gen.GenerationUsage(1, 1, 2))

        self.handler = handler
        budget = gen.GenerationBudget(max_concurrent=1, max_calls=5, max_output_tokens=30, max_input_chars=100,
                                      lease_seconds=2, call_timeout_seconds=0.06)
        lease = self._open(budget=budget)
        began = time.monotonic()
        slow = self.gateway.generate(lease, {"prompt": "slow", "max_tokens": 10})
        elapsed = time.monotonic() - began
        self.assertLess(elapsed, 1.0)
        self.assertTrue(started.is_set())
        self.assertEqual((slow.status, slow.error, slow.text, slow.usage), ("timeout", "timeout", "", gen.GenerationUsage()))
        status = self.gateway.lease_status(lease)
        self.assertEqual((status.active_calls, status.calls_started, status.output_tokens_remaining), (1, 1, 20))
        self._assert_rejected(lease, {"prompt": "blocked", "max_tokens": 5}, "concurrency_limit")
        self.assertEqual(invocations["count"], 1)
        self.assertEqual(self.gateway.lease_status(lease).output_tokens_remaining, 20)

        release.set()
        self.assertTrue(finished.wait(2))
        self.assertTrue(self._wait_until(lambda: self.gateway.lease_status(lease).active_calls == 0))
        status = self.gateway.lease_status(lease)
        self.assertEqual((status.calls_started, status.output_tokens_remaining, status.active_calls), (1, 20, 0))
        fast = self.gateway.generate(lease, {"prompt": "fast", "max_tokens": 5})
        self.assertTrue(fast.ok)
        self.assertEqual(fast.text, "fast ok")
        self.assertEqual(invocations["count"], 2)
        self.assertEqual(self.gateway.lease_status(lease).output_tokens_remaining, 19)
        self.assertEqual([(event["event"], event["error"]) for event in self.ledger],
                         [("start", ""), ("timeout", "timeout"), ("rejected", "concurrency_limit"), ("start", ""), ("success", "")])
        serialized = json.dumps(self.ledger) + json.dumps([slow.as_dict(), fast.as_dict()])
        self.assertNotIn("TOO_LATE_SECRET", serialized)

    def test_expired_lease_rejects_new_calls_without_invoking(self):
        budget = gen.GenerationBudget(max_output_tokens=10, max_calls=5, lease_seconds=0.06, call_timeout_seconds=1)
        lease = self._open(budget=budget)
        threading.Event().wait(0.09)
        self._assert_rejected(lease, {"prompt": "too-late", "max_tokens": 1}, "lease_expired")
        self.assertEqual(self.requests, [])
        status = self.gateway.lease_status(lease)
        self.assertTrue(status.expired)
        self.assertFalse(status.revoked)
        self.assertEqual((status.calls_started, status.output_tokens_remaining), (0, 10))
        self.assertEqual([(event["event"], event["error"]) for event in self.ledger], [("rejected", "lease_expired")])

    def test_lease_expiry_cancels_pending_call_before_call_timeout(self):
        started = threading.Event()
        observed = threading.Event()
        worker_cancel_observed: dict = {}

        def handler(request, binding, cancel_event):
            started.set()
            worker_cancel_observed["value"] = cancel_event.wait(2)
            observed.set()
            return gen.GenerationResult(
                text="LATE_EXPIRED_SECRET", finish_reason="stop", usage=gen.GenerationUsage(1, 4, 5),
            )

        self.handler = handler
        budget = gen.GenerationBudget(max_output_tokens=10, max_calls=5, lease_seconds=0.07, call_timeout_seconds=1.0)
        lease = self._open(budget=budget)
        thread, box = self._start(lease, {"prompt": "expires-while-pending", "max_tokens": 5})
        self.assertTrue(started.wait(2))
        result = self._join(self, thread, box, "expiring call")
        self.assertTrue(observed.wait(2))
        self.assertTrue(worker_cancel_observed["value"])
        self.assertEqual((result.status, result.error), ("cancelled", "lease_expired"))
        self.assertEqual((result.text, result.finish_reason, result.usage), ("", None, gen.GenerationUsage()))
        self.assertTrue(self._wait_until(lambda: self.gateway.lease_status(lease).active_calls == 0))
        status = self.gateway.lease_status(lease)
        self.assertTrue(status.expired)
        self.assertEqual((status.calls_started, status.output_tokens_remaining, status.active_calls), (1, 5, 0))
        self.assertEqual([(event["event"], event["error"]) for event in self.ledger],
                         [("start", ""), ("cancelled", "lease_expired")])
        self.assertNotIn("LATE_EXPIRED_SECRET", json.dumps(self.ledger) + json.dumps(result.as_dict()))

    def test_unknown_leases_and_raw_tokens_are_rejected_without_echo(self):
        secret_token = "sk-RAW_TOKEN_CANARY"
        for raw in ("no-such-lease", secret_token, 123, None, b"bytes-token"):
            with self.subTest(raw_type=type(raw).__name__):
                with self.assertRaises(gen.GenerationRejected) as caught:
                    self.gateway.generate(raw, {"prompt": "hello"})
                self.assertEqual(caught.exception.code, "unknown_lease")
                self.assertEqual(caught.exception.status, 403)
                if isinstance(raw, str):
                    self.assertNotIn(raw, str(caught.exception))
        self.assertEqual(len(self.ledger), 5)
        self.assertTrue(all(event["event"] == "rejected" and event["error"] == "unknown_lease" for event in self.ledger))
        self.assertEqual(self.ledger[0]["leaseIdHash"], hashlib.sha256(b"no-such-lease").hexdigest())
        self.assertEqual(self.ledger[1]["leaseIdHash"], hashlib.sha256(secret_token.encode("ascii")).hexdigest())
        self.assertEqual(self.ledger[2]["leaseIdHash"], "")
        self.assertEqual(self.ledger[3]["leaseIdHash"], "")
        self.assertEqual(self.ledger[4]["leaseIdHash"], "")
        self.assertTrue(all(event["configId"] is None and event["sessionId"] is None for event in self.ledger))
        serialized = json.dumps(self.ledger)
        self.assertNotIn("no-such-lease", serialized)
        self.assertNotIn(secret_token, serialized)
        self.assertEqual(self.requests, [])
        self.assertEqual(len({event["callId"] for event in self.ledger}), 5)

    def test_close_cancels_pending_calls_and_blocks_future_use(self):
        ledger: list[dict] = []
        started = threading.Event()
        observed = threading.Event()

        def handler(request, binding, cancel_event):
            started.set()
            observed.set() if cancel_event.wait(2) else None
            return gen.GenerationResult(text="AFTER_CLOSE_SECRET", usage=gen.GenerationUsage(1, 2, 3))

        gateway = gen.GenerationGateway(handler, on_ledger=ledger.append)
        lease = gateway.open_lease(self._context())
        thread, box = self._start(lease, {"prompt": "pending"}, gateway)
        self.assertTrue(started.wait(2))
        gateway.close(wait_timeout=1.0)
        result = self._join(self, thread, box, "call waiting during close")
        self.assertTrue(observed.wait(2))
        self.assertEqual((result.status, result.error), ("cancelled", "lease_revoked"))
        self.assertEqual((result.text, result.finish_reason, result.usage), ("", None, gen.GenerationUsage()))
        with self.assertRaises(gen.GenerationRejected) as caught:
            gateway.generate(lease, {"prompt": "after-close"})
        self.assertEqual((caught.exception.code, caught.exception.status), ("gateway_closed", 503))
        with self.assertRaises(gen.GenerationRejected) as caught:
            gateway.open_lease(self._context())
        self.assertEqual(caught.exception.code, "gateway_closed")
        self.assertFalse(gateway.revoke(lease))
        gateway.close()
        gateway.close()
        self.assertEqual([(event["event"], event["error"]) for event in ledger],
                         [("start", ""), ("cancelled", "lease_revoked"), ("rejected", "gateway_closed")])
        self.assertNotIn("AFTER_CLOSE_SECRET", json.dumps(ledger) + json.dumps(result.as_dict()))

    def test_ledger_callback_failures_do_not_break_the_call_or_echo_host_data(self):
        seen: list[str] = []

        def broken_ledger(event):
            seen.append(event["event"])
            raise RuntimeError("LEDGER_CALLBACK_SECRET")

        with gen.GenerationGateway(
            lambda request, binding, cancel_event: gen.GenerationResult(
                text="still delivered", usage=gen.GenerationUsage(prompt_tokens=1, completion_tokens=1, total_tokens=2),
            ),
            on_ledger=broken_ledger,
        ) as gateway:
            lease = gateway.open_lease(self._context())
            result = gateway.generate(lease, {"prompt": "LEDGER_INPUT_SECRET"})
        self.assertTrue(result.ok)
        self.assertEqual(result.text, "still delivered")
        self.assertEqual(seen, ["start", "success"])
        self.assertNotIn("LEDGER_CALLBACK_SECRET", json.dumps(result.as_dict()))
        self.assertNotIn("LEDGER_INPUT_SECRET", json.dumps(result.as_dict()))


if __name__ == "__main__":
    unittest.main()
