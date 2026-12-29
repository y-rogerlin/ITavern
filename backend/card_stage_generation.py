"""Server-authoritative card generation core: trusted host bindings, bounded card input, in-memory leases and sanitized results."""
from __future__ import annotations

import hashlib
import json
import logging
import math
import secrets
import threading
import time
import uuid
from dataclasses import dataclass, field
from typing import Any, Callable, Protocol

_LOGGER = logging.getLogger(__name__)

GENERATION_MODE = "card_stage"
PROTOCOL_VERSION = "1"

# A card-supplied system message is prompt content authorized by the trusted card, not a host
# system instruction. The gateway never injects host prompts, secrets or credentials into messages.
ALLOWED_MESSAGE_ROLES = ("system", "user", "assistant")
ALLOWED_SAMPLING_FIELDS = (
    "temperature", "top_p", "top_k", "max_tokens", "presence_penalty", "frequency_penalty", "stop", "stream",
)
MAX_MESSAGES = 32
MAX_PROMPT_CHARS = 32_000
MAX_MESSAGE_CHARS = 16_000
MAX_TOTAL_INPUT_CHARS = 64_000
MAX_TOKENS_PER_CALL = 4_096
DEFAULT_MAX_TOKENS = 512
MAX_TOP_K = 1_000
MAX_STOP_SEQUENCES = 4
MAX_STOP_CHARS = 256
MAX_OUTPUT_CHARS = 262_144
MAX_FINISH_REASON_CHARS = 64
MAX_REPORTED_TOKENS = 2_147_483_647

HARD_MAX_CONCURRENT = 4
HARD_MAX_CALLS = 8
HARD_MAX_INPUT_CHARS = 200_000
HARD_MAX_OUTPUT_TOKENS = 4_096
HARD_MAX_LEASE_SECONDS = 300.0
HARD_MAX_CALL_SECONDS = 120.0

EVENT_START = "start"
EVENT_SUCCESS = "success"
EVENT_ERROR = "error"
EVENT_TIMEOUT = "timeout"
EVENT_CANCELLED = "cancelled"
EVENT_REJECTED = "rejected"
LEDGER_EVENTS = (EVENT_START, EVENT_SUCCESS, EVENT_ERROR, EVENT_TIMEOUT, EVENT_CANCELLED, EVENT_REJECTED)

_FORBIDDEN_FIELD_PARTS = (
    "apikey", "secret", "password", "passwd", "credential", "authorization", "bearer", "cookie",
    "token", "header", "proxy", "baseurl", "baseuri", "endpoint", "url", "uri", "customapi",
    "model", "provider", "config", "preset", "upstream", "host", "route", "connection",
)
_FORBIDDEN_EXACT_FIELDS = frozenset({"key", "keys", "auth", "accesskey", "api"})


def _number_in_range(value: Any, low: float, high: float) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    try:
        number = float(value)
    except (OverflowError, ValueError):
        return None
    if not math.isfinite(number) or number < low or number > high:
        return None
    return number


def _int_in_range(value: Any, low: int, high: int) -> int | None:
    if isinstance(value, bool) or not isinstance(value, int) or value < low or value > high:
        return None
    return value


def _clean_text(value: Any, max_chars: int, *, allow_empty: bool = False) -> bool:
    if not isinstance(value, str) or len(value) > max_chars:
        return False
    if not allow_empty and not value.strip():
        return False
    return not any(ord(ch) < 32 or ord(ch) == 127 for ch in value)


def _lease_digest(lease_id: str) -> str:
    return hashlib.sha256(lease_id.encode("utf-8", "surrogatepass")).hexdigest()


class GenerationRejected(Exception):
    """Refused generation request or lease grant with a stable, sanitized code and an HTTP-like status."""

    def __init__(self, code: str, message: str, *, status: int = 400):
        super().__init__(message)
        self.code = str(code)
        self.reason = self.code
        self.message = str(message)
        self.status = int(status)


@dataclass(frozen=True, slots=True)
class GenerationUsage:
    """Token counts reported by the trusted invoker; completion_tokens is settled against the output budget."""

    prompt_tokens: int = 0
    completion_tokens: int = 0
    total_tokens: int = 0

    def as_dict(self) -> dict[str, int]:
        """Return camelCase counts suitable for a host transport."""
        return {
            "promptTokens": self.prompt_tokens,
            "completionTokens": self.completion_tokens,
            "totalTokens": self.total_tokens,
        }


@dataclass(frozen=True, slots=True)
class GenerationResult:
    """Sanitized result returned by the gateway; an invoker supplies text, finish_reason and usage with status ok."""

    call_id: str = ""
    status: str = "ok"
    text: str = ""
    finish_reason: str | None = None
    usage: GenerationUsage = field(default_factory=GenerationUsage)
    duration_ms: int = 0
    error: str | None = None

    @property
    def ok(self) -> bool:
        """Whether the call was admitted, completed before its deadline and accepted while the lease was live."""
        return self.status == "ok"

    def as_dict(self) -> dict[str, Any]:
        """Return only the public result fields in camelCase."""
        return {
            "callId": self.call_id,
            "status": self.status,
            "text": self.text,
            "finishReason": self.finish_reason,
            "usage": self.usage.as_dict(),
            "durationMs": self.duration_ms,
            "error": self.error,
        }


@dataclass(frozen=True, slots=True)
class HostBinding:
    """Host-normalized model selection with no credential or routing fields; the gateway cannot verify saved config state."""

    config_id: str
    model: str
    kind: str = "chat"
    allowed: bool = False
    config_name: str = ""
    provider_id: str = ""
    provider_name: str = ""
    preset_id: str = ""
    preset_name: str = ""


@dataclass(frozen=True, slots=True)
class TrustedContext:
    """Server-authenticated session, character and host binding; never construct this from iframe-supplied fields."""

    session_id: str
    character_id: str
    binding: HostBinding | None


class DurableGenerationBudget(Protocol):
    """Trusted quota store called once before invocation and once at terminal settlement.

    ``reserve`` raises ``GenerationRejected`` (for example from ``card_stage_budget``)
    when a quota denies the call. Any other reservation or settlement exception is
    treated as an accounting failure, which fails closed without exposing its text.
    """

    def reserve(self, context: TrustedContext, *, input_chars: int, max_output_tokens: int) -> Any: ...

    def settle(self, reservation: Any, *, actual_output_tokens: int) -> None: ...


@dataclass(frozen=True, slots=True)
class GenerationBudget:
    """Per-lease fixed limits; reserve effective max_tokens, refunding unused completion allowance only on accepted success."""

    max_concurrent: int = 1
    max_calls: int = HARD_MAX_CALLS
    max_input_chars: int = HARD_MAX_INPUT_CHARS
    max_output_tokens: int = HARD_MAX_OUTPUT_TOKENS
    lease_seconds: float = HARD_MAX_LEASE_SECONDS
    call_timeout_seconds: float = HARD_MAX_CALL_SECONDS


@dataclass(frozen=True, slots=True)
class LeaseStatus:
    """In-memory lease counters; output_tokens_remaining is unreserved budget, not yet a settled usage total."""

    revoked: bool
    expired: bool
    active_calls: int
    calls_started: int
    calls_remaining: int
    input_chars_remaining: int
    output_tokens_remaining: int


@dataclass(frozen=True, slots=True)
class GenerationMessage:
    """One card-supplied system, user or assistant message; system is card prompt content only."""

    role: str
    content: str


@dataclass(frozen=True, slots=True)
class GenerationRequest:
    """Normalized request; fingerprint covers effective prompt and sampling only, and stream is a forwarded hint because results are unary."""

    fingerprint: str
    call_id: str
    prompt: str | None
    messages: tuple[GenerationMessage, ...] | None
    temperature: float | None
    top_p: float | None
    top_k: int | None
    max_tokens: int
    presence_penalty: float | None
    frequency_penalty: float | None
    stop: tuple[str, ...]
    stream: bool
    ignored_field_count: int
    timeout_seconds: float

    @property
    def input_chars(self) -> int:
        """Count prompt, or all message contents, in Unicode code points."""
        if self.prompt is not None:
            return len(self.prompt)
        return sum(len(message.content) for message in self.messages or ())


@dataclass(frozen=True, slots=True)
class _NormalizedInput:
    prompt: str | None
    messages: tuple[GenerationMessage, ...] | None
    input_chars: int
    temperature: float | None
    top_p: float | None
    top_k: int | None
    max_tokens: int | None
    presence_penalty: float | None
    frequency_penalty: float | None
    stop: tuple[str, ...]
    stream: bool
    ignored_field_count: int


@dataclass(slots=True)
class _CallState:
    call_id: str
    cancel_event: threading.Event
    deadline: float
    reserved_output_tokens: int
    started_at: float
    stream: bool = False
    thread: threading.Thread | None = None
    completed: bool = False
    finished_at: float | None = None
    reply: Any = None
    failed: bool = False
    terminal: bool = False
    durable_reservation: Any = None


@dataclass(slots=True)
class _LeaseState:
    lease_hash: str
    context: TrustedContext
    budget: GenerationBudget
    expires_at: float
    remaining_output_tokens: int
    calls_started: int = 0
    input_chars_used: int = 0
    revoked: bool = False
    active: dict[str, _CallState] = field(default_factory=dict)


def _is_forbidden_override(name: str) -> bool:
    canonical = "".join(ch for ch in name.lower() if ch.isalnum())
    if canonical in _FORBIDDEN_EXACT_FIELDS:
        return True
    return any(part in canonical for part in _FORBIDDEN_FIELD_PARTS)


def _validate_binding(context: Any) -> HostBinding:
    if type(context) is not TrustedContext:
        raise GenerationRejected("invalid_context", "trusted generation context is required")
    if not _clean_text(context.session_id, 256) or not _clean_text(context.character_id, 256):
        raise GenerationRejected("invalid_context", "trusted context identifiers are invalid")
    binding = context.binding
    if type(binding) is not HostBinding:
        raise GenerationRejected("invalid_binding", "host binding is required", status=403)
    if not _clean_text(binding.config_id, 256) or not _clean_text(binding.model, 512):
        raise GenerationRejected("invalid_binding", "host binding identifiers are invalid", status=403)
    for label in (binding.config_name, binding.provider_id, binding.provider_name, binding.preset_id, binding.preset_name):
        if not _clean_text(label, 256, allow_empty=True):
            raise GenerationRejected("invalid_binding", "host binding metadata is invalid", status=403)
    if binding.allowed is not True:
        raise GenerationRejected("binding_not_allowed", "host model binding is not allowed", status=403)
    if not isinstance(binding.kind, str) or binding.kind != "chat":
        raise GenerationRejected("binding_kind_not_chat", "host model binding must be a chat model", status=403)
    return binding


def _validate_budget(budget: Any) -> GenerationBudget:
    if type(budget) is not GenerationBudget:
        raise GenerationRejected("invalid_budget", "generation budget is invalid")
    if _int_in_range(budget.max_concurrent, 1, HARD_MAX_CONCURRENT) is None:
        raise GenerationRejected("invalid_budget", "max_concurrent is outside the supported range")
    if _int_in_range(budget.max_calls, 1, HARD_MAX_CALLS) is None:
        raise GenerationRejected("invalid_budget", "max_calls is outside the supported range")
    if _int_in_range(budget.max_input_chars, 1, HARD_MAX_INPUT_CHARS) is None:
        raise GenerationRejected("invalid_budget", "max_input_chars is outside the supported range")
    if _int_in_range(budget.max_output_tokens, 1, HARD_MAX_OUTPUT_TOKENS) is None:
        raise GenerationRejected("invalid_budget", "max_output_tokens is outside the supported range")
    if _number_in_range(budget.lease_seconds, 1e-9, HARD_MAX_LEASE_SECONDS) is None:
        raise GenerationRejected("invalid_budget", "lease_seconds is outside the supported range")
    if _number_in_range(budget.call_timeout_seconds, 1e-9, HARD_MAX_CALL_SECONDS) is None:
        raise GenerationRejected("invalid_budget", "call_timeout_seconds is outside the supported range")
    return budget


def _normalize_payload(payload: Any) -> _NormalizedInput:
    if not isinstance(payload, dict):
        raise GenerationRejected("payload_not_object", "generateRaw options must be an object")
    if any(not isinstance(key, str) for key in payload):
        raise GenerationRejected("invalid_field_name", "generateRaw option names must be strings")
    ignored = 0
    for key in payload:
        if key in ("prompt", "messages") or key in ALLOWED_SAMPLING_FIELDS:
            continue
        if _is_forbidden_override(key):
            raise GenerationRejected("forbidden_override", "payload may not override host model, credential or routing fields")
        ignored += 1

    has_prompt = "prompt" in payload
    has_messages = "messages" in payload
    if has_prompt and has_messages:
        raise GenerationRejected("ambiguous_prompt", "provide exactly one of prompt or messages")
    if not has_prompt and not has_messages:
        raise GenerationRejected("missing_prompt", "provide exactly one of prompt or messages")

    prompt: str | None = None
    messages: tuple[GenerationMessage, ...] | None = None
    if has_prompt:
        raw_prompt = payload["prompt"]
        if not isinstance(raw_prompt, str):
            raise GenerationRejected("invalid_prompt", "prompt must be a string")
        if len(raw_prompt) > MAX_PROMPT_CHARS:
            raise GenerationRejected("prompt_too_long", "prompt exceeds the per-call character limit")
        if not raw_prompt.strip():
            raise GenerationRejected("empty_prompt", "prompt must not be empty")
        prompt = raw_prompt
        input_chars = len(raw_prompt)
    else:
        raw_messages = payload["messages"]
        if not isinstance(raw_messages, list):
            raise GenerationRejected("invalid_messages", "messages must be a list")
        if not raw_messages:
            raise GenerationRejected("empty_messages", "messages must not be empty")
        if len(raw_messages) > MAX_MESSAGES:
            raise GenerationRejected("too_many_messages", "messages exceed the per-call count limit")
        projected: list[GenerationMessage] = []
        input_chars = 0
        for item in raw_messages:
            if not isinstance(item, dict) or any(not isinstance(key, str) for key in item):
                raise GenerationRejected("invalid_message", "each message must be an object with role and content")
            extra = set(item) - {"role", "content"}
            if extra:
                if any(_is_forbidden_override(key) for key in extra):
                    raise GenerationRejected("forbidden_override", "messages may not carry host override fields")
                raise GenerationRejected("invalid_message", "each message may contain only role and content")
            if "role" not in item or "content" not in item:
                raise GenerationRejected("invalid_message", "each message requires role and content")
            role = item["role"]
            content = item["content"]
            if not isinstance(role, str):
                raise GenerationRejected("invalid_role", "message role must be a string")
            if role not in ALLOWED_MESSAGE_ROLES:
                raise GenerationRejected("role_not_allowed", "card messages support only system, user and assistant roles")
            if not isinstance(content, str):
                raise GenerationRejected("invalid_message_content", "message content must be a string")
            if len(content) > MAX_MESSAGE_CHARS:
                raise GenerationRejected("message_too_long", "a message exceeds the per-message character limit")
            if not content.strip():
                raise GenerationRejected("empty_message_content", "message content must not be empty")
            input_chars += len(content)
            if input_chars > MAX_TOTAL_INPUT_CHARS:
                raise GenerationRejected("input_too_long", "messages exceed the per-call total character limit")
            projected.append(GenerationMessage(role=role, content=content))
        messages = tuple(projected)

    temperature: float | None = None
    if "temperature" in payload:
        temperature = _number_in_range(payload["temperature"], 0.0, 2.0)
        if temperature is None:
            raise GenerationRejected("invalid_temperature", "temperature must be a finite number between 0 and 2")
    top_p: float | None = None
    if "top_p" in payload:
        top_p = _number_in_range(payload["top_p"], 0.0, 1.0)
        if top_p is None:
            raise GenerationRejected("invalid_top_p", "top_p must be a finite number between 0 and 1")
    top_k: int | None = None
    if "top_k" in payload:
        top_k = _int_in_range(payload["top_k"], 1, MAX_TOP_K)
        if top_k is None:
            raise GenerationRejected("invalid_top_k", "top_k must be an integer between 1 and 1000")
    requested_max_tokens: int | None = None
    if "max_tokens" in payload:
        requested_max_tokens = _int_in_range(payload["max_tokens"], 1, MAX_TOKENS_PER_CALL)
        if requested_max_tokens is None:
            raise GenerationRejected("invalid_max_tokens", "max_tokens must be an integer between 1 and 4096")
    presence_penalty: float | None = None
    if "presence_penalty" in payload:
        presence_penalty = _number_in_range(payload["presence_penalty"], -2.0, 2.0)
        if presence_penalty is None:
            raise GenerationRejected("invalid_presence_penalty", "presence_penalty must be a finite number between -2 and 2")
    frequency_penalty: float | None = None
    if "frequency_penalty" in payload:
        frequency_penalty = _number_in_range(payload["frequency_penalty"], -2.0, 2.0)
        if frequency_penalty is None:
            raise GenerationRejected("invalid_frequency_penalty", "frequency_penalty must be a finite number between -2 and 2")
    stop: tuple[str, ...] = ()
    if "stop" in payload:
        raw_stop = payload["stop"]
        if isinstance(raw_stop, str):
            raw_stop = [raw_stop]
        if not isinstance(raw_stop, list) or len(raw_stop) > MAX_STOP_SEQUENCES:
            raise GenerationRejected("invalid_stop", "stop must be a string or a list of at most four strings")
        cleaned: list[str] = []
        for sequence in raw_stop:
            if not isinstance(sequence, str) or not sequence or len(sequence) > MAX_STOP_CHARS:
                raise GenerationRejected("invalid_stop", "each stop sequence must be a non-empty bounded string")
            cleaned.append(sequence)
        stop = tuple(cleaned)
    stream = False
    if "stream" in payload:
        if not isinstance(payload["stream"], bool):
            raise GenerationRejected("invalid_stream", "stream must be a boolean")
        stream = payload["stream"]

    return _NormalizedInput(
        prompt=prompt, messages=messages, input_chars=input_chars, temperature=temperature, top_p=top_p,
        top_k=top_k, max_tokens=requested_max_tokens, presence_penalty=presence_penalty,
        frequency_penalty=frequency_penalty, stop=stop, stream=stream, ignored_field_count=ignored,
    )


def _build_request(normalized: _NormalizedInput, max_tokens: int, *, call_id: str, timeout_seconds: float) -> GenerationRequest:
    fingerprint_document = {
        "version": 1,
        "prompt": normalized.prompt,
        "messages": None if normalized.messages is None else [
            {"role": message.role, "content": message.content} for message in normalized.messages
        ],
        "params": {
            "temperature": normalized.temperature,
            "top_p": normalized.top_p,
            "top_k": normalized.top_k,
            "max_tokens": max_tokens,
            "presence_penalty": normalized.presence_penalty,
            "frequency_penalty": normalized.frequency_penalty,
            "stop": list(normalized.stop),
            "stream": normalized.stream,
        },
    }
    canonical = json.dumps(fingerprint_document, ensure_ascii=True, sort_keys=True, separators=(",", ":"), allow_nan=False)
    fingerprint = hashlib.sha256(canonical.encode("ascii")).hexdigest()
    return GenerationRequest(
        fingerprint=fingerprint, call_id=call_id, prompt=normalized.prompt, messages=normalized.messages,
        temperature=normalized.temperature, top_p=normalized.top_p, top_k=normalized.top_k, max_tokens=max_tokens,
        presence_penalty=normalized.presence_penalty, frequency_penalty=normalized.frequency_penalty,
        stop=normalized.stop, stream=normalized.stream, ignored_field_count=normalized.ignored_field_count,
        timeout_seconds=timeout_seconds,
    )


def _validated_reply(reply: Any, reserved_output_tokens: int, *, allow_output_overshoot: bool = False) -> tuple[str, str | None, GenerationUsage] | None:
    if not isinstance(reply, GenerationResult):
        return None
    text = reply.text
    if not isinstance(text, str) or len(text) > MAX_OUTPUT_CHARS:
        return None
    finish_reason = reply.finish_reason
    if finish_reason is not None:
        if not isinstance(finish_reason, str) or len(finish_reason) > MAX_FINISH_REASON_CHARS:
            return None
        if any(ord(ch) < 32 or ord(ch) == 127 for ch in finish_reason):
            return None
    usage = reply.usage
    if not isinstance(usage, GenerationUsage):
        return None
    counts = []
    for value in (usage.prompt_tokens, usage.completion_tokens, usage.total_tokens):
        if isinstance(value, bool) or not isinstance(value, int) or value < 0 or value > MAX_REPORTED_TOKENS:
            return None
        counts.append(value)
    if counts[1] > reserved_output_tokens and not allow_output_overshoot:
        return None
    return text, finish_reason, GenerationUsage(prompt_tokens=counts[0], completion_tokens=counts[1], total_tokens=counts[2])


class GenerationGateway:
    """Single-process gateway for leases, concurrency and deadlines.

    Without ``durable_budget`` its call/input/output allowances are in-memory and
    lease-scoped. With a hook those three allowances become authoritative in the
    trusted store instead: local concurrency, expiry and timeouts still apply.
    """

    def __init__(self, invoke: Callable[[GenerationRequest, HostBinding, threading.Event], GenerationResult], *,
                 on_ledger: Callable[[dict[str, Any]], Any] | None = None,
                 default_budget: GenerationBudget | None = None, clock: Callable[[], float] | None = None,
                 durable_budget: DurableGenerationBudget | None = None):
        """Wire the trusted invoker, ledger sink, default budget, monotonic clock and optional durable quota hook."""
        if not callable(invoke):
            raise TypeError("invoke must be callable")
        if on_ledger is not None and not callable(on_ledger):
            raise TypeError("on_ledger must be callable")
        if clock is not None and not callable(clock):
            raise TypeError("clock must be callable")
        if durable_budget is not None and not (
            callable(getattr(durable_budget, "reserve", None)) and callable(getattr(durable_budget, "settle", None))
        ):
            raise TypeError("durable_budget must provide reserve and settle")
        self._invoke = invoke
        self._on_ledger = on_ledger
        self._clock = time.monotonic if clock is None else clock
        self._durable_budget = durable_budget
        self._default_budget = _validate_budget(GenerationBudget() if default_budget is None else default_budget)
        self._lock = threading.Lock()
        self._condition = threading.Condition(self._lock)
        self._leases: dict[str, _LeaseState] = {}
        self._threads: set[threading.Thread] = set()
        self._closed = False

    def __enter__(self) -> GenerationGateway:
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self.close()

    def open_lease(self, context: TrustedContext, *, budget: GenerationBudget | None = None) -> str:
        """Validate a host-built context and binding, then return an opaque bearer lease id with fixed budgets."""
        _validate_binding(context)
        selected = self._default_budget if budget is None else _validate_budget(budget)
        with self._condition:
            if self._closed:
                raise GenerationRejected("gateway_closed", "generation gateway is closed", status=503)
            now = self._clock()
            lease_id = secrets.token_urlsafe(32)
            digest = _lease_digest(lease_id)
            while digest in self._leases:
                lease_id = secrets.token_urlsafe(32)
                digest = _lease_digest(lease_id)
            self._leases[digest] = _LeaseState(
                lease_hash=digest, context=context, budget=selected, expires_at=now + float(selected.lease_seconds),
                remaining_output_tokens=selected.max_output_tokens,
            )
        return lease_id

    def revoke(self, lease_id: object) -> bool:
        """Revoke a known live lease, signal all pending invokers and return whether this call revoked it."""
        if not isinstance(lease_id, str):
            return False
        with self._condition:
            lease = self._leases.get(_lease_digest(lease_id))
            if lease is None:
                return False
            changed = not lease.revoked
            lease.revoked = True
            for call in lease.active.values():
                call.cancel_event.set()
            self._condition.notify_all()
            return changed

    def lease_status(self, lease_id: object) -> LeaseStatus:
        """Return a non-secret snapshot of the lease's in-memory counters, or raise unknown_lease."""
        with self._condition:
            if not isinstance(lease_id, str):
                raise GenerationRejected("unknown_lease", "generation lease is unknown", status=403)
            lease = self._leases.get(_lease_digest(lease_id))
            if lease is None:
                raise GenerationRejected("unknown_lease", "generation lease is unknown", status=403)
            now = self._clock()
            return LeaseStatus(
                revoked=lease.revoked, expired=now >= lease.expires_at, active_calls=len(lease.active),
                calls_started=lease.calls_started, calls_remaining=max(0, lease.budget.max_calls - lease.calls_started),
                input_chars_remaining=max(0, lease.budget.max_input_chars - lease.input_chars_used),
                output_tokens_remaining=max(0, lease.remaining_output_tokens),
            )

    def close(self, wait_timeout: float = 1.0) -> None:
        """Close the gateway, cancel pending invokers, clear leases and briefly join cooperative workers."""
        timeout = 0.0 if not isinstance(wait_timeout, (int, float)) or isinstance(wait_timeout, bool) else max(0.0, float(wait_timeout))
        with self._condition:
            if not self._closed:
                self._closed = True
                for lease in self._leases.values():
                    lease.revoked = True
                    for call in lease.active.values():
                        call.cancel_event.set()
                self._leases.clear()
                self._condition.notify_all()
            workers = list(self._threads)
        current = threading.current_thread()
        deadline = time.monotonic() + timeout
        for worker in workers:
            if worker is current:
                continue
            remaining = deadline - time.monotonic()
            if remaining > 0:
                worker.join(remaining)

    def _emit(self, event: dict[str, Any]) -> None:
        callback = self._on_ledger
        if callback is None:
            return
        try:
            callback(event)
        except Exception:
            pass

    @staticmethod
    def _event(*, event: str, status: str, call_id: str, lease_hash: str, context: TrustedContext | None = None,
               stream: bool | None = None, duration_ms: int = 0, usage: GenerationUsage | None = None,
               output_chars: int = 0, error: str = "") -> dict[str, Any]:
        binding = context.binding if context is not None and isinstance(context.binding, HostBinding) else None
        counts = usage if usage is not None else GenerationUsage()
        return {
            "mode": GENERATION_MODE, "event": event, "status": status, "callId": call_id, "leaseIdHash": lease_hash,
            "sessionId": context.session_id if context is not None else None,
            "characterId": context.character_id if context is not None else None,
            "configId": binding.config_id if binding is not None else None,
            "configName": binding.config_name if binding is not None else None,
            "model": binding.model if binding is not None else None,
            "providerId": binding.provider_id if binding is not None else None,
            "providerName": binding.provider_name if binding is not None else None,
            "presetId": binding.preset_id if binding is not None else None,
            "presetName": binding.preset_name if binding is not None else None,
            "stream": stream, "durationMs": max(0, int(duration_ms)), "promptTokens": counts.prompt_tokens,
            "completionTokens": counts.completion_tokens, "totalTokens": counts.total_tokens,
            "outputChars": max(0, int(output_chars)), "error": error,
        }

    def _emit_rejected(self, call_id: str, lease_hash: str, lease: _LeaseState | None, code: str, *,
                       stream: bool | None = None) -> None:
        self._emit(self._event(
            event=EVENT_REJECTED, status="rejected", call_id=call_id, lease_hash=lease_hash,
            context=lease.context if lease is not None else None, stream=stream, error=code,
        ))

    def generate(self, lease_id: object, payload: object) -> GenerationResult:
        """Authorize a lease, normalize untrusted generateRaw options and synchronously return a sanitized terminal result."""
        call_id = str(uuid.uuid4())
        lease_hash = _lease_digest(lease_id) if isinstance(lease_id, str) else ""
        lease: _LeaseState | None = None
        refusal: GenerationRejected | None = None
        with self._condition:
            if self._closed:
                refusal = GenerationRejected("gateway_closed", "generation gateway is closed", status=503)
            elif not isinstance(lease_id, str) or (lease := self._leases.get(lease_hash)) is None:
                lease = None
                refusal = GenerationRejected("unknown_lease", "generation lease is unknown", status=403)
            elif lease.revoked:
                refusal = GenerationRejected("lease_revoked", "generation lease was revoked", status=403)
            elif self._clock() >= lease.expires_at:
                refusal = GenerationRejected("lease_expired", "generation lease has expired", status=403)
        if refusal is not None:
            self._emit_rejected(call_id, lease_hash, lease, refusal.code)
            raise refusal
        assert lease is not None

        try:
            normalized = _normalize_payload(payload)
        except GenerationRejected as exc:
            self._emit_rejected(call_id, lease_hash, lease, exc.code)
            raise

        effective_max_tokens: int | None = None
        durable_reservation: Any = None
        if self._durable_budget is not None:
            effective_max_tokens = (
                min(DEFAULT_MAX_TOKENS, lease.budget.max_output_tokens) if normalized.max_tokens is None else normalized.max_tokens
            )
            try:
                durable_reservation = self._durable_budget.reserve(
                    lease.context, input_chars=normalized.input_chars, max_output_tokens=effective_max_tokens,
                )
                if durable_reservation is None:
                    raise ValueError("durable budget returned no reservation")
            except GenerationRejected as exc:
                self._emit_rejected(call_id, lease_hash, lease, exc.code, stream=normalized.stream)
                raise
            except Exception as exc:
                _LOGGER.warning("card stage generation budget reservation failed (%s)", type(exc).__name__)
                refusal = GenerationRejected("budget_unavailable", "generation budget is unavailable", status=503)
                self._emit_rejected(call_id, lease_hash, lease, refusal.code, stream=normalized.stream)
                raise refusal from None

        call: _CallState | None = None
        with self._condition:
            now = self._clock()
            budget = lease.budget
            if self._closed:
                refusal = GenerationRejected("gateway_closed", "generation gateway is closed", status=503)
            elif self._leases.get(lease_hash) is not lease:
                refusal = GenerationRejected("unknown_lease", "generation lease is unknown", status=403)
            elif lease.revoked:
                refusal = GenerationRejected("lease_revoked", "generation lease was revoked", status=403)
            elif now >= lease.expires_at:
                refusal = GenerationRejected("lease_expired", "generation lease has expired", status=403)
            elif len(lease.active) >= budget.max_concurrent:
                refusal = GenerationRejected("concurrency_limit", "generation concurrency limit reached", status=429)
            elif self._durable_budget is None:
                if lease.calls_started >= budget.max_calls:
                    refusal = GenerationRejected("call_budget_exhausted", "generation call budget exhausted", status=429)
                elif lease.input_chars_used + normalized.input_chars > budget.max_input_chars:
                    refusal = GenerationRejected("input_budget_exhausted", "generation input character budget exhausted", status=429)
                else:
                    available = lease.remaining_output_tokens
                    if available <= 0:
                        refusal = GenerationRejected("output_budget_exhausted", "generation output token budget exhausted", status=429)
                    else:
                        effective_max_tokens = min(DEFAULT_MAX_TOKENS, available) if normalized.max_tokens is None else normalized.max_tokens
                        if effective_max_tokens > available:
                            refusal = GenerationRejected("output_budget_exhausted", "requested output tokens exceed the remaining lease budget", status=429)
            if refusal is None and effective_max_tokens is not None:
                previous_remaining = lease.remaining_output_tokens
                if self._durable_budget is None:
                    lease.remaining_output_tokens -= effective_max_tokens
                else:
                    # Local counters remain informational; the durable hook is the quota authority.
                    lease.remaining_output_tokens = max(0, previous_remaining - effective_max_tokens)
                lease.calls_started += 1
                lease.input_chars_used += normalized.input_chars
                request = _build_request(normalized, effective_max_tokens, call_id=call_id,
                                         timeout_seconds=float(budget.call_timeout_seconds))
                call = _CallState(
                    call_id=call_id, cancel_event=threading.Event(), deadline=now + float(budget.call_timeout_seconds),
                    reserved_output_tokens=effective_max_tokens, started_at=now, stream=normalized.stream,
                    durable_reservation=durable_reservation,
                )
                worker = threading.Thread(target=self._run_call, args=(lease, call, request), daemon=True,
                                          name="card-stage-generation")
                call.thread = worker
                lease.active[call_id] = call
                self._threads.add(worker)
                try:
                    worker.start()
                except RuntimeError:
                    lease.active.pop(call_id, None)
                    self._threads.discard(worker)
                    lease.remaining_output_tokens = previous_remaining
                    lease.calls_started -= 1
                    lease.input_chars_used -= normalized.input_chars
                    call.terminal = True
                    call = None
                    refusal = GenerationRejected("worker_unavailable", "generation worker could not be started", status=503)
        if refusal is not None or call is None:
            if refusal is None:
                refusal = GenerationRejected("worker_unavailable", "generation worker could not be started", status=503)
            if durable_reservation is not None and not self._settle_durable(durable_reservation, effective_max_tokens or 0):
                refusal = GenerationRejected("accounting_error", "generation could not be accounted for", status=503)
            self._emit_rejected(call_id, lease_hash, lease, refusal.code, stream=normalized.stream)
            raise refusal

        self._emit(self._event(
            event=EVENT_START, status="running", call_id=call_id, lease_hash=lease_hash, context=lease.context,
            stream=normalized.stream,
        ))
        return self._finish_call(lease, call)

    def _run_call(self, lease: _LeaseState, call: _CallState, request: GenerationRequest) -> None:
        reply: Any = None
        failed = False
        try:
            reply = self._invoke(request, lease.context.binding, call.cancel_event)
        except BaseException:
            failed = True
        finally:
            with self._condition:
                call.finished_at = self._clock()
                call.failed = failed
                if not failed and not call.terminal:
                    call.reply = reply
                call.completed = True
                lease.active.pop(call.call_id, None)
                self._threads.discard(threading.current_thread())
                self._condition.notify_all()

    def _settle_durable(self, reservation: Any, actual_output_tokens: int) -> bool:
        budget = self._durable_budget
        if budget is None:
            return False
        try:
            budget.settle(reservation, actual_output_tokens=actual_output_tokens)
            return True
        except Exception as exc:
            _LOGGER.warning("card stage generation budget settlement failed (%s)", type(exc).__name__)
            return False

    def _finish_call(self, lease: _LeaseState, call: _CallState) -> GenerationResult:
        status = "error"
        error: str | None = "invoker_error"
        text = ""
        finish_reason: str | None = None
        usage = GenerationUsage()
        with self._condition:
            while True:
                now = self._clock()
                if lease.revoked:
                    status, error = "cancelled", "lease_revoked"
                    break
                if now >= lease.expires_at:
                    status, error = "cancelled", "lease_expired"
                    break
                if call.completed:
                    if call.finished_at is None:
                        status, error = "error", "invalid_result"
                    elif call.finished_at > call.deadline:
                        status, error = "timeout", "timeout"
                    elif call.failed:
                        status, error = "error", "invoker_error"
                    else:
                        reply = call.reply
                        call.reply = None
                        if not isinstance(reply, GenerationResult):
                            status, error = "error", "invalid_result"
                        elif reply.status != "ok":
                            status, error = "error", "invoker_error"
                        else:
                            validated = _validated_reply(
                                reply, call.reserved_output_tokens,
                                allow_output_overshoot=self._durable_budget is not None,
                            )
                            if validated is None:
                                status, error = "error", "invalid_result"
                            else:
                                text, finish_reason, usage = validated
                                status, error = "ok", None
                                if self._durable_budget is None:
                                    lease.remaining_output_tokens += call.reserved_output_tokens - usage.completion_tokens
                                else:
                                    lease.remaining_output_tokens = max(
                                        0, lease.remaining_output_tokens + call.reserved_output_tokens - usage.completion_tokens
                                    )
                    break
                if now >= call.deadline:
                    status, error = "timeout", "timeout"
                    break
                delay = min(call.deadline, lease.expires_at) - now
                if delay > 0:
                    self._condition.wait(delay)
            call.terminal = True
            call.reply = None
            if status != "ok":
                call.cancel_event.set()
            duration_ms = max(0, int((self._clock() - call.started_at) * 1000.0))

        if call.durable_reservation is not None:
            # Only a positive trusted completion count settles to actual; failures,
            # cancellation, timeout and absent/zero usage retain the whole hold.
            charge = usage.completion_tokens if status == "ok" and usage.completion_tokens > 0 else call.reserved_output_tokens
            if not self._settle_durable(call.durable_reservation, charge):
                status, error = "error", "accounting_error"
                text, finish_reason, usage = "", None, GenerationUsage()
        if status != "ok":
            text, finish_reason, usage = "", None, GenerationUsage()
        result = GenerationResult(
            call_id=call.call_id, status=status, text=text, finish_reason=finish_reason, usage=usage,
            duration_ms=duration_ms, error=error,
        )
        event_name = {"ok": EVENT_SUCCESS, "error": EVENT_ERROR, "timeout": EVENT_TIMEOUT, "cancelled": EVENT_CANCELLED}[status]
        self._emit(self._event(
            event=event_name, status=status, call_id=call.call_id, lease_hash=lease.lease_hash, context=lease.context,
            stream=call.stream, duration_ms=duration_ms, usage=usage, output_chars=len(text) if status == "ok" else 0,
            error=error or "",
        ))
        return result


__all__ = [
    "GENERATION_MODE", "PROTOCOL_VERSION", "ALLOWED_MESSAGE_ROLES", "ALLOWED_SAMPLING_FIELDS",
    "MAX_MESSAGES", "MAX_PROMPT_CHARS", "MAX_MESSAGE_CHARS", "MAX_TOTAL_INPUT_CHARS", "MAX_TOKENS_PER_CALL",
    "DEFAULT_MAX_TOKENS", "MAX_TOP_K", "MAX_STOP_SEQUENCES", "MAX_STOP_CHARS", "MAX_OUTPUT_CHARS",
    "MAX_FINISH_REASON_CHARS", "MAX_REPORTED_TOKENS", "HARD_MAX_CONCURRENT", "HARD_MAX_CALLS",
    "HARD_MAX_INPUT_CHARS", "HARD_MAX_OUTPUT_TOKENS", "HARD_MAX_LEASE_SECONDS", "HARD_MAX_CALL_SECONDS",
    "EVENT_START", "EVENT_SUCCESS", "EVENT_ERROR", "EVENT_TIMEOUT", "EVENT_CANCELLED", "EVENT_REJECTED", "LEDGER_EVENTS",
    "GenerationRejected", "GenerationUsage", "GenerationResult", "HostBinding", "TrustedContext",
    "GenerationBudget", "DurableGenerationBudget", "LeaseStatus", "GenerationMessage", "GenerationRequest", "GenerationGateway",
]
