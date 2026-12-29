"""HTTP service adapter for Card Stage generation.

The card-facing request is only a raw generateRaw options object. Which saved chat
configuration may be called is decided server-side from an explicit host setting
(``settings.cardStage.scriptGenerationConfigId``) that only the dedicated,
CSRF-protected host route can write. The card stage lease remains the capability:
every call re-validates it through the snapshot gateway and maps it to one
in-memory generation lease for concurrency, cancellation and deadlines. Calls,
input characters and output tokens are charged to durable per-character UTC-day
budgets in SQLite before the invoker starts, so they survive lease changes,
rebinding and process restarts. Nothing here logs or returns prompts, tokens,
credentials or upstream response bodies.
"""
from __future__ import annotations

import hashlib
import os
import threading
import time
from dataclasses import dataclass, replace
from typing import Any, Callable, Mapping

from backend import card_stage_budget, card_stage_gateway
from backend.card_stage_generation import (
    GENERATION_MODE,
    HARD_MAX_CALLS,
    HARD_MAX_INPUT_CHARS,
    HARD_MAX_OUTPUT_TOKENS,
    MAX_REPORTED_TOKENS,
    GenerationBudget,
    GenerationGateway,
    GenerationRejected,
    GenerationResult,
    GenerationUsage,
    HostBinding,
    TrustedContext,
)
from backend.database.connection import transaction
from backend.database.repo import Repo
from backend.services import model_runtime as mr

SETTINGS_SECTION = "cardStage"
BINDING_KEY = "scriptGenerationConfigId"
MAX_REQUEST_BYTES = 1024 * 1024
MAX_SETTING_BYTES = 16 * 1024

DEFAULT_DAILY_CALLS = HARD_MAX_CALLS
DEFAULT_DAILY_INPUT_CHARS = HARD_MAX_INPUT_CHARS
DEFAULT_DAILY_OUTPUT_TOKENS = HARD_MAX_OUTPUT_TOKENS
MAX_DAILY_CALLS = 10_000
MAX_DAILY_INPUT_CHARS = 100_000_000
MAX_DAILY_OUTPUT_TOKENS = 32_000_000
ENV_DAILY_CALLS = "LIN_TAVERN_CARD_GEN_DAILY_CALLS"
ENV_DAILY_INPUT_CHARS = "LIN_TAVERN_CARD_GEN_DAILY_INPUT_CHARS"
ENV_DAILY_OUTPUT_TOKENS = "LIN_TAVERN_CARD_GEN_DAILY_OUTPUT_TOKENS"


def _bounded_env_int(environ: Mapping[str, str], name: str, default: int, maximum: int) -> int:
    raw = environ.get(name)
    if not isinstance(raw, str) or not raw.strip():
        return default
    try:
        value = int(raw.strip(), 10)
    except ValueError:
        return default
    return max(0, min(value, maximum))


def budget_limits_from_env(environ: Mapping[str, str] | None = None) -> card_stage_budget.BudgetLimits:
    """Resolve host-tunable daily quotas; invalid values use defaults and out-of-range values clamp."""
    source = os.environ if environ is None else environ
    return card_stage_budget.BudgetLimits(
        max_calls=_bounded_env_int(source, ENV_DAILY_CALLS, DEFAULT_DAILY_CALLS, MAX_DAILY_CALLS),
        max_input_chars=_bounded_env_int(source, ENV_DAILY_INPUT_CHARS, DEFAULT_DAILY_INPUT_CHARS, MAX_DAILY_INPUT_CHARS),
        max_output_tokens=_bounded_env_int(source, ENV_DAILY_OUTPUT_TOKENS, DEFAULT_DAILY_OUTPUT_TOKENS, MAX_DAILY_OUTPUT_TOKENS),
    )


class _DurableGenerationBudget:
    """Adapts the SQLite budget store to the gateway's reserve/settle hook."""

    def __init__(self, repo: Repo, limits: card_stage_budget.BudgetLimits, wall_clock: Callable[[], Any] | None):
        self._repo = repo
        self._limits = limits
        self._wall_clock = wall_clock

    def reserve(self, context: TrustedContext, *, input_chars: int, max_output_tokens: int) -> card_stage_budget.Reservation:
        try:
            with self._repo.db() as conn:
                return card_stage_budget.reserve(
                    conn, context.character_id, self._limits,
                    input_chars=input_chars, max_output_tokens=max_output_tokens, clock=self._wall_clock,
                )
        except card_stage_budget.BudgetExceeded as exc:
            raise GenerationRejected(exc.code, exc.message, status=429) from None

    def settle(self, reservation: card_stage_budget.Reservation, *, actual_output_tokens: int) -> None:
        with self._repo.db() as conn:
            card_stage_budget.settle(
                conn, reservation.id, actual_output_tokens=actual_output_tokens, clock=self._wall_clock,
            )


class CardStageGenerationError(Exception):
    """Structured refusal with an HTTP status and stable, sanitized code."""

    def __init__(self, code: str, message: str, *, status: int = 409, reason: str | None = None):
        super().__init__(message)
        self.code = str(code)
        self.message = str(message)
        self.status = int(status)
        self.reason = str(reason) if reason else None
        self.extra = {"reason": self.reason} if self.reason else {}


def _unavailable(reason: str, message: str = "the configured card stage generation model is unavailable") -> CardStageGenerationError:
    return CardStageGenerationError("generation_unavailable", message, status=409, reason=reason)


def _valid_config_id(value: Any) -> bool:
    if not isinstance(value, str) or not value or len(value) > 256 or not value.strip():
        return False
    return not any(ord(ch) < 32 or ord(ch) == 127 for ch in value)


def _clean_label(value: Any, limit: int = 256) -> str:
    if not isinstance(value, str):
        return ""
    text = "".join(" " if ord(ch) < 32 or ord(ch) == 127 else ch for ch in value).strip()
    return text[:limit]


def _parse_iso_epoch(value: Any) -> float | None:
    if not isinstance(value, str) or not value:
        return None
    text = value.strip()
    try:
        from datetime import datetime, timezone

        parsed = datetime.fromisoformat(text[:-1] + "+00:00" if text.endswith(("Z", "z")) else text)
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=timezone.utc)
        return parsed.timestamp()
    except (ValueError, OverflowError, OSError):
        return None


def _configured_config_id(repo: Repo) -> str | None:
    try:
        settings = repo.get_settings()
    except Exception:
        raise _unavailable("settings_unavailable") from None
    if not isinstance(settings, dict):
        return None
    section = settings.get(SETTINGS_SECTION)
    if not isinstance(section, dict):
        return None
    raw = section.get(BINDING_KEY)
    if raw is None or raw == "":
        return None
    if not _valid_config_id(raw):
        raise _unavailable("invalid_binding_setting")
    return raw


def _resolve_binding_for_config(repo: Repo, config_id: str) -> HostBinding:
    try:
        cfg = repo.get_config(config_id)
    except Exception:
        raise _unavailable("config_unresolvable") from None
    if not isinstance(cfg, dict):
        raise _unavailable("config_not_found")
    if (cfg.get("kind") or "") != "chat":
        raise _unavailable("config_not_chat")
    if not cfg.get("valid"):
        raise _unavailable("config_invalid")
    try:
        resolved = mr.resolve_config_by_id(repo, config_id)
    except mr.ModelRuntimeError:
        raise _unavailable("config_unresolvable") from None
    except Exception:
        raise _unavailable("config_unresolvable") from None
    if not isinstance(resolved, dict) or resolved.get("kind") != "chat" or resolved.get("configId") != config_id:
        raise _unavailable("config_invalid")
    model = resolved.get("model")
    if not isinstance(model, str) or not model or len(model) > 512 or any(ord(ch) < 32 or ord(ch) == 127 for ch in model):
        raise _unavailable("config_invalid")
    return HostBinding(
        config_id=config_id,
        model=model,
        kind="chat",
        allowed=True,
        config_name=_clean_label(resolved.get("configName") or cfg.get("name") or ""),
        provider_id=_clean_label(resolved.get("providerId") or ""),
        provider_name=_clean_label(resolved.get("providerName") or ""),
        preset_id=_clean_label(resolved.get("presetId") or ""),
        preset_name=_clean_label(resolved.get("presetName") or ""),
    )


def _resolve_live_binding(repo: Repo) -> HostBinding:
    config_id = _configured_config_id(repo)
    if config_id is None:
        raise CardStageGenerationError(
            "generation_not_configured",
            "no saved chat model is bound for card stage generation",
            status=409,
            reason="not_configured",
        )
    return _resolve_binding_for_config(repo, config_id)


def _request_messages(request: Any) -> list[dict[str, str]]:
    if request.prompt is not None:
        return [{"role": "user", "content": request.prompt}]
    return [{"role": message.role, "content": message.content} for message in (request.messages or ())]


def _request_overrides(request: Any, resolved: dict[str, Any]) -> dict[str, Any]:
    overrides: dict[str, Any] = {}
    for attr in ("temperature", "top_p", "top_k", "presence_penalty", "frequency_penalty"):
        value = getattr(request, attr, None)
        if value is not None:
            overrides[attr] = value
    if request.stop:
        overrides["stop"] = list(request.stop)
    saved_max = (resolved.get("params") or {}).get("max_tokens")
    if isinstance(saved_max, int) and not isinstance(saved_max, bool) and saved_max > 0:
        # Never exceed the gateway's reserved output budget or the host-configured cap.
        overrides["max_tokens"] = min(int(request.max_tokens), saved_max)
    else:
        overrides["max_tokens"] = int(request.max_tokens)
    return overrides


def _usage_from_upstream(raw: Any) -> GenerationUsage:
    if not isinstance(raw, dict):
        return GenerationUsage()

    def count(*keys: str) -> int:
        for key in keys:
            value = raw.get(key)
            if isinstance(value, int) and not isinstance(value, bool) and value >= 0:
                return min(value, MAX_REPORTED_TOKENS)
        return 0

    prompt = count("prompt_tokens", "input_tokens")
    completion = count("completion_tokens", "output_tokens")
    total = count("total_tokens")
    if total <= 0:
        total = min(prompt + completion, MAX_REPORTED_TOKENS)
    return GenerationUsage(prompt_tokens=prompt, completion_tokens=completion, total_tokens=total)


def _finish_reason(raw: Any) -> str | None:
    if not isinstance(raw, str) or not raw or len(raw) > 64:
        return None
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in raw):
        return None
    return raw


def _runtime_invoker(repo: Repo) -> Callable[[Any, HostBinding, threading.Event], GenerationResult]:
    def invoke(request: Any, binding: HostBinding, cancel_event: threading.Event) -> GenerationResult:
        try:
            if cancel_event.is_set():
                return GenerationResult(status="error", error="invoker_error")
            resolved = mr.resolve_config_by_id(repo, binding.config_id)
            if resolved.get("kind") != "chat" or resolved.get("configId") != binding.config_id:
                return GenerationResult(status="error", error="invoker_error")
            payload = {"messages": _request_messages(request), "params": _request_overrides(request, resolved)}
            timeout = max(1, int(request.timeout_seconds))
            out = mr.invoke_chat(resolved, payload, timeout=timeout)
            if cancel_event.is_set() or not isinstance(out, dict) or not out.get("ok"):
                return GenerationResult(status="error", error="invoker_error")
            text = out.get("text")
            if not isinstance(text, str):
                text = ""
            return GenerationResult(
                call_id=request.call_id,
                status="ok",
                text=text,
                finish_reason=_finish_reason(out.get("finishReason")),
                usage=_usage_from_upstream(out.get("usage")),
            )
        except Exception:
            return GenerationResult(status="error", error="invoker_error")

    return invoke


@dataclass(slots=True)
class _GenerationLease:
    lease_id: str
    binding_id: str
    signature: tuple[Any, ...]
    character_id: str
    session_id: str
    stage_expires_epoch: float


class CardStageGenerationService:
    """Binding between verified stage leases, generation gateway leases and durable daily quotas.

    ``budget`` controls transport concurrency and deadlines. ``limits`` controls
    the durable per-character UTC-day call/input/output quotas; by default it is
    read from the ``LIN_TAVERN_CARD_GEN_DAILY_*`` environment variables and can
    be injected directly. ``wall_clock`` is the UTC clock used for day scoping.
    """

    def __init__(
        self,
        repo: Repo,
        *,
        invoker: Callable[[Any, HostBinding, threading.Event], GenerationResult] | None = None,
        budget: GenerationBudget | None = None,
        clock: Callable[[], float] | None = None,
        limits: card_stage_budget.BudgetLimits | None = None,
        wall_clock: Callable[[], Any] | None = None,
    ):
        if limits is not None and not isinstance(limits, card_stage_budget.BudgetLimits):
            raise TypeError("limits must be a BudgetLimits instance")
        if wall_clock is not None and not callable(wall_clock):
            raise TypeError("wall_clock must be callable")
        self.repo = repo
        self.limits = limits if limits is not None else budget_limits_from_env()
        self._wall_clock = wall_clock
        self._budget = budget if isinstance(budget, GenerationBudget) else GenerationBudget()
        with repo.db() as conn:
            card_stage_budget.ensure_schema(conn)
        self._durable_budget = _DurableGenerationBudget(repo, self.limits, wall_clock)
        self._gateway = GenerationGateway(
            invoker if invoker is not None else _runtime_invoker(repo),
            on_ledger=self._on_ledger,
            default_budget=self._budget,
            clock=clock,
            durable_budget=self._durable_budget,
        )
        self._lock = threading.Lock()
        self._leases: dict[str, _GenerationLease] = {}
        self._ledger_lock = threading.Lock()
        self._ledger_rows: dict[str, str] = {}
        self._closed = False

    # ---------------- lifecycle / cleanup ----------------

    def close(self, wait_timeout: float = 0.2) -> None:
        with self._lock:
            self._closed = True
            self._leases.clear()
        self._gateway.close(wait_timeout=wait_timeout)

    @staticmethod
    def _lease_key(raw_token: Any) -> str | None:
        if not isinstance(raw_token, str) or not raw_token:
            return None
        return hashlib.sha256(raw_token.encode("utf-8", "surrogatepass")).hexdigest()

    def _drop_locked(self, predicate: Callable[[_GenerationLease], bool]) -> int:
        doomed = [(key, entry) for key, entry in self._leases.items() if predicate(entry)]
        for key, entry in doomed:
            self._leases.pop(key, None)
            self._gateway.revoke(entry.lease_id)
        return len(doomed)

    def _sweep_locked(self) -> int:
        now = time.time()

        def stale(entry: _GenerationLease) -> bool:
            if entry.stage_expires_epoch <= now:
                return True
            try:
                status = self._gateway.lease_status(entry.lease_id)
            except GenerationRejected:
                return True
            return bool(status.revoked or status.expired)

        return self._drop_locked(stale)

    def sweep(self) -> int:
        with self._lock:
            return self._sweep_locked()

    def revoke_all(self) -> int:
        with self._lock:
            return self._drop_locked(lambda _entry: True)

    def revoke_for_stage_token(self, raw_token: Any) -> bool:
        key = self._lease_key(raw_token)
        if key is None:
            return False
        with self._lock:
            entry = self._leases.pop(key, None)
            if entry is None:
                return False
            self._gateway.revoke(entry.lease_id)
            return True

    def revoke_for_session(self, character_id: Any, session_id: Any) -> int:
        if not isinstance(character_id, str) or not isinstance(session_id, str):
            return 0
        with self._lock:
            return self._drop_locked(lambda entry: entry.character_id == character_id and entry.session_id == session_id)

    def revoke_for_character(self, character_id: Any) -> int:
        if not isinstance(character_id, str) or not character_id:
            return 0
        with self._lock:
            return self._drop_locked(lambda entry: entry.character_id == character_id)

    def on_config_deleted(self, config_id: Any) -> int:
        if not isinstance(config_id, str) or not config_id:
            return 0
        with self._lock:
            return self._drop_locked(lambda entry: entry.binding_id == config_id)

    def active_lease_count(self) -> int:
        with self._lock:
            self._sweep_locked()
            return len(self._leases)

    # ---------------- binding state / management ----------------

    def binding_state(self) -> dict[str, Any]:
        try:
            config_id = _configured_config_id(self.repo)
        except CardStageGenerationError as exc:
            return {"configured": True, "configId": None, "available": False, "reason": exc.reason}
        if config_id is None:
            return {"configured": False, "configId": None, "available": False, "reason": "not_configured"}
        try:
            _resolve_binding_for_config(self.repo, config_id)
        except CardStageGenerationError as exc:
            return {"configured": True, "configId": config_id, "available": False, "reason": exc.reason}
        return {"configured": True, "configId": config_id, "available": True, "reason": None}

    def set_binding(self, payload: Any) -> dict[str, Any]:
        if not isinstance(payload, dict):
            raise CardStageGenerationError("invalid_generation_binding", "request body must be a JSON object", status=400)
        if any(key != "configId" for key in payload):
            raise CardStageGenerationError("invalid_generation_binding", "request body may contain only configId", status=400)
        if "configId" not in payload:
            raise CardStageGenerationError("invalid_generation_binding", "configId is required (use null to clear)", status=400)
        raw = payload.get("configId")
        if raw is None:
            new_id: str | None = None
        else:
            if not _valid_config_id(raw):
                raise CardStageGenerationError("invalid_generation_binding", "configId must be a non-empty saved configuration id", status=400)
            new_id = raw
            try:
                cfg = self.repo.get_config(new_id)
            except Exception:
                raise _unavailable("config_unresolvable") from None
            if not isinstance(cfg, dict):
                raise CardStageGenerationError("generation_config_not_found", "saved configuration was not found", status=404)
            if (cfg.get("kind") or "") != "chat":
                raise CardStageGenerationError("generation_binding_not_chat", "card stage generation requires a chat configuration", status=400)
            _resolve_binding_for_config(self.repo, new_id)
        try:
            with self.repo.db() as conn:
                with transaction(conn):
                    settings = Repo._read_settings(conn)
                    section = settings.get(SETTINGS_SECTION)
                    section = dict(section) if isinstance(section, dict) else {}
                    previous = section.get(BINDING_KEY)
                    previous = previous if isinstance(previous, str) and previous else None
                    if new_id is None:
                        section.pop(BINDING_KEY, None)
                    else:
                        section[BINDING_KEY] = new_id
                    settings[SETTINGS_SECTION] = section
                    Repo._write_settings(conn, settings)
        except Exception:
            raise CardStageGenerationError("generation_unavailable", "the card stage generation binding could not be saved", status=503, reason="settings_write_failed") from None
        changed = previous != new_id
        if changed:
            self.revoke_all()
        return {"ok": True, "changed": changed, "binding": self.binding_state()}

    # ---------------- generation ----------------

    def _stage_lease(self, raw_token: str) -> dict[str, Any]:
        if not isinstance(raw_token, str) or not raw_token:
            raise card_stage_gateway.StageLeaseError("invalid_lease", "card stage lease is invalid", status=403)
        try:
            with self.repo.db() as conn:
                snapshot = card_stage_gateway.get_snapshot(conn, raw_token)
        except card_stage_gateway.StageLeaseError:
            raise
        except Exception:
            raise CardStageGenerationError("generation_unavailable", "card stage lease could not be verified", status=503, reason="lease_store_unavailable") from None
        lease = snapshot.get("lease") if isinstance(snapshot, dict) else None
        if not isinstance(lease, dict) or not lease.get("characterId") or not lease.get("sessionId"):
            raise card_stage_gateway.StageLeaseError("invalid_lease", "card stage lease is invalid", status=403)
        return lease

    def _ensure_generation_lease(self, raw_token: str, lease: dict[str, Any], binding: HostBinding) -> str:
        key = self._lease_key(raw_token)
        if key is None:
            raise card_stage_gateway.StageLeaseError("invalid_lease", "card stage lease is invalid", status=403)
        character_id = str(lease["characterId"])
        session_id = str(lease["sessionId"])
        stage_expires = _parse_iso_epoch(lease.get("expiresAt"))
        remaining = (stage_expires - time.time()) if stage_expires is not None else -1.0
        if remaining <= 0:
            raise card_stage_gateway.StageLeaseError("lease_expired", "card stage lease has expired", status=403)
        signature = (
            binding.config_id, binding.model, binding.kind, bool(binding.allowed), binding.config_name,
            binding.provider_id, binding.provider_name, binding.preset_id, binding.preset_name,
        )
        with self._lock:
            if self._closed:
                raise CardStageGenerationError("generation_unavailable", "generation service is unavailable", status=503, reason="service_closed")
            self._sweep_locked()
            entry = self._leases.get(key)
            if entry is not None:
                if (
                    entry.binding_id != binding.config_id
                    or entry.signature != signature
                    or entry.character_id != character_id
                    or entry.session_id != session_id
                ):
                    self._leases.pop(key, None)
                    self._gateway.revoke(entry.lease_id)
                    entry = None
                else:
                    return entry.lease_id
            lease_seconds = min(float(self._budget.lease_seconds), max(1e-6, remaining))
            budget = replace(self._budget, lease_seconds=max(1e-6, lease_seconds))
            context = TrustedContext(session_id=session_id, character_id=character_id, binding=binding)
            lease_id = self._gateway.open_lease(context, budget=budget)
            self._leases[key] = _GenerationLease(
                lease_id=lease_id,
                binding_id=binding.config_id,
                signature=signature,
                character_id=character_id,
                session_id=session_id,
                stage_expires_epoch=stage_expires if stage_expires is not None else time.time(),
            )
            return lease_id

    @staticmethod
    def _result_to_http(result: GenerationResult) -> tuple[int, dict[str, Any]]:
        data = result.as_dict()
        if result.ok:
            return 200, data
        error = result.error or ""
        if error == "accounting_error":
            return 503, {"error": "generation could not be accounted for", "code": "accounting_error", "result": data}
        if result.status == "timeout":
            return 504, {"error": "generation timed out", "code": "generation_timeout", "result": data}
        if result.status == "cancelled":
            if error in ("lease_revoked", "lease_expired"):
                return 403, {"error": "generation was cancelled because its lease ended", "code": error, "result": data}
            return 409, {"error": "generation was cancelled", "code": "generation_cancelled", "result": data}
        return 502, {"error": "generation failed", "code": "generation_failed", "result": data}

    def generation_usage(self, character_id: Any = None, *, raw_token: Any = None) -> dict[str, Any]:
        """Return today's durable usage and configured limits for an explicitly named or lease-bound character."""
        if (character_id is None or character_id == "") and raw_token:
            character_id = self._stage_lease(raw_token).get("characterId")
        if (
            not isinstance(character_id, str) or not character_id.strip()
            or len(character_id) > card_stage_budget.MAX_OWNER_CHARS
            or any(ord(ch) < 32 or ord(ch) == 127 for ch in character_id)
        ):
            raise CardStageGenerationError(
                "invalid_character_id", "a valid characterId query parameter or stage lease is required", status=400,
            )
        try:
            character_id.encode("utf-8")
        except UnicodeEncodeError:
            raise CardStageGenerationError("invalid_character_id", "characterId is invalid", status=400) from None
        try:
            scope = card_stage_budget.day_scope(self._wall_clock)
            with self.repo.db() as conn:
                usage = card_stage_budget.get_usage(conn, character_id, day=scope)
        except Exception:
            raise CardStageGenerationError(
                "generation_unavailable", "generation usage is unavailable", status=503, reason="budget_store_unavailable",
            ) from None
        limits = self.limits
        return {
            "day": scope[len("day:"):],
            "calls": usage.calls,
            "inputChars": usage.input_chars,
            "outputTokens": usage.output_tokens,
            "limits": {
                "calls": limits.max_calls,
                "inputChars": limits.max_input_chars,
                "outputTokens": limits.max_output_tokens,
            },
        }

    def generate(self, raw_token: Any, payload: Any) -> tuple[int, dict[str, Any]]:
        self.sweep()
        token = raw_token if isinstance(raw_token, str) else ""
        lease = self._stage_lease(token)
        try:
            binding = _resolve_live_binding(self.repo)
        except CardStageGenerationError as exc:
            self._record_unavailable(lease.get("sessionId"), exc)
            raise
        lease_id = self._ensure_generation_lease(token, lease, binding)
        result = self._gateway.generate(lease_id, payload)
        return self._result_to_http(result)

    # ---------------- ledger ----------------

    @staticmethod
    def _begin_fields(event: dict[str, Any]) -> dict[str, Any]:
        return {
            "session_id": event.get("sessionId"),
            "message_id": None,
            "mode": GENERATION_MODE,
            "config_id": event.get("configId"),
            "config_name": str(event.get("configName") or ""),
            "model": str(event.get("model") or ""),
            "provider_id": event.get("providerId"),
            "provider_name": str(event.get("providerName") or ""),
            "preset_id": event.get("presetId"),
            "preset_name": str(event.get("presetName") or ""),
            "stream": False,
        }

    def _record_unavailable(self, session_id: Any, exc: CardStageGenerationError) -> None:
        try:
            try:
                config_id = _configured_config_id(self.repo)
            except CardStageGenerationError:
                config_id = None
            row_id = self.repo.begin_chat_call(
                session_id=session_id, message_id=None, mode=GENERATION_MODE, config_id=config_id,
                config_name="", model="", provider_id=None, provider_name="", preset_id=None, preset_name="", stream=False,
            )
            label = f"{exc.code}:{exc.reason}" if exc.reason else exc.code
            self.repo.finish_chat_call(row_id, status="error", latency_ms=0, output_chars=0, error=label[:500])
        except Exception:
            pass

    def _on_ledger(self, event: Any) -> None:
        try:
            if not isinstance(event, dict) or event.get("mode") != GENERATION_MODE:
                return
            name = str(event.get("event") or "")
            call_id = str(event.get("callId") or "")
            if not call_id:
                return
            if name == "start":
                row_id = self.repo.begin_chat_call(**self._begin_fields(event))
                with self._ledger_lock:
                    self._ledger_rows[call_id] = row_id
                return
            if name == "rejected":
                if not event.get("configId"):
                    return
                row_id = self.repo.begin_chat_call(**self._begin_fields(event))
                self.repo.finish_chat_call(row_id, status="error", latency_ms=0, output_chars=0, error=str(event.get("error") or "rejected")[:500])
                return
            with self._ledger_lock:
                row_id = self._ledger_rows.pop(call_id, None)
            if not row_id:
                return
            duration = event.get("durationMs")
            duration = int(duration) if isinstance(duration, (int, float)) and not isinstance(duration, bool) and duration >= 0 else 0
            if name == "success" and event.get("status") == "ok":
                usage = {
                    "prompt_tokens": event.get("promptTokens") or 0,
                    "completion_tokens": event.get("completionTokens") or 0,
                    "total_tokens": event.get("totalTokens") or 0,
                }
                output_chars = event.get("outputChars")
                output_chars = int(output_chars) if isinstance(output_chars, int) and not isinstance(output_chars, bool) and output_chars > 0 else 0
                self.repo.finish_chat_call(row_id, status="ok", usage=usage, latency_ms=duration, output_chars=output_chars, error="")
                return
            status = "cancelled" if event.get("status") == "cancelled" else "error"
            code = str(event.get("error") or event.get("status") or "error")[:500]
            self.repo.finish_chat_call(row_id, status=status, latency_ms=duration, output_chars=0, error=code)
        except Exception:
            pass


_SERVICES: dict[int, CardStageGenerationService] = {}
_SERVICES_LOCK = threading.Lock()


def for_repo(repo: Repo) -> CardStageGenerationService:
    """Return the process-local service for a repo (used when a server has no attached service)."""
    with _SERVICES_LOCK:
        service = _SERVICES.get(id(repo))
        if service is not None and service.repo is repo:
            return service
        service = CardStageGenerationService(repo)
        _SERVICES[id(repo)] = service
        return service


__all__ = [
    "SETTINGS_SECTION", "BINDING_KEY", "MAX_REQUEST_BYTES", "MAX_SETTING_BYTES",
    "DEFAULT_DAILY_CALLS", "DEFAULT_DAILY_INPUT_CHARS", "DEFAULT_DAILY_OUTPUT_TOKENS",
    "MAX_DAILY_CALLS", "MAX_DAILY_INPUT_CHARS", "MAX_DAILY_OUTPUT_TOKENS",
    "ENV_DAILY_CALLS", "ENV_DAILY_INPUT_CHARS", "ENV_DAILY_OUTPUT_TOKENS",
    "budget_limits_from_env", "CardStageGenerationError", "CardStageGenerationService", "for_repo",
]
