"""Versioned contracts for the Stage engine: defaults, SSE envelopes, decision parsing."""
from __future__ import annotations

import copy
import json
import math
import re
from datetime import datetime, timezone
from typing import Any

PROTOCOL_VERSION = "stage.event.v1"
ROLE_MARKER = "[ITAVERN_STAGE_ROLE={role}]"

ROLE_NAMES = ("director", "world", "character", "narrator")

CHARACTER_FIELD_KEYS = ("description", "personality", "scenario", "systemPrompt", "postHistoryInstructions", "mesExample", "firstMes", "alternateGreetings", "tags", "creatorNotes")
DEFAULT_CHARACTER_FIELDS: dict[str, bool] = {
    "description": True, "personality": True, "scenario": True, "systemPrompt": True,
    "postHistoryInstructions": True, "mesExample": True, "firstMes": True,
    "alternateGreetings": False, "tags": True, "creatorNotes": False,
}
DEFAULT_LORE_SETTINGS: dict[str, Any] = {
    "enabled": True,
    "embeddedWorldbook": True,
    "linkedBooks": True,
    "globalBooks": True,
    "triggerMode": "triggered",
    "maxEntries": 48,
    "maxChars": 3600,
    "maxEntryChars": 1200,
    "scanRecentEvents": 8,
}

DEFAULT_STAGE_CONFIG: dict[str, Any] = {
    "enabled": False,
    # Stage role routes bind a saved Configuration (model + preset). Effective params are resolved & snapshotted per session.
    "roleRoutes": {
        "director": {"configId": None},
        "world": {"configId": None},
        "character": {"configId": None},
        "narrator": {"configId": None},
    },
    "performance": {
        "characterFields": copy.deepcopy(DEFAULT_CHARACTER_FIELDS),
        "lore": copy.deepcopy(DEFAULT_LORE_SETTINGS),
    },
    "runtime": {
        "autoPlay": True,
        "maxAutoBeats": 2,
        "tickIntervalSeconds": 30.0,
        "tickMinutes": 10,
        "pauseOnLeave": True,
        "maxCallsPerBeat": 64,
        "decisionRetries": 1,
        "maxBeatsPerSession": 200,
        "maxTokensPerSession": 2000000,
        "recentEvents": 24,
        "snapshotEvery": 1,
        # Default card theater; legacy/world workbench remain explicit compatibility options.
        "engine": "card",
        # Legacy cap for fixed-rotation casting; world-show director casting is limited only by budgets.
        "maxCharactersPerTick": 4,
        "maxTokensPerBeat": 96000,
        "globalMaxConcurrentCalls": 4,
        "characterCooldownSeconds": 0,
        "directorEveryTicks": 4,
        "directorMaxInterventions": 20,
        "proposalTimeout": 45,
        "narratorFallback": True,
    },
    "memory": {"topK": 4, "threshold": 0.42},
    "media": {"imageConfigId": None, "ttsConfigId": None, "sttConfigId": None, "autoIllustrate": False, "autoNarrate": False, "voiceMap": {}},
}

EMOTIONS: dict[str, str] = {
    "calm": "平静", "tense": "紧绷", "warm": "温和", "sad": "低落", "angry": "愠怒",
    "surprised": "惊讶", "guarded": "戒备", "amused": "饶有兴致", "fearful": "不安", "tired": "疲惫",
}
INTENTS = ("speak", "act", "move", "observe", "retreat", "end")
COMMAND_TYPES = ("player.act", "player.interject", "auto.start", "auto.stop", "tick.manual", "pause", "resume", "skip", "advance")
PACING_PHASES = ("idle", "waiting", "running")
# observe/retreat/end naturally yield the stage back to the player.
YIELD_INTENTS = {"observe", "retreat", "end"}
SESSION_STATUSES = ("waiting_player", "running", "paused", "exhausted", "error", "ended")


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def deep_merge(base: Any, override: Any) -> Any:
    if isinstance(base, dict) and isinstance(override, dict):
        out = copy.deepcopy(base)
        for key, val in override.items():
            out[key] = deep_merge(out[key], val) if key in out else copy.deepcopy(val)
        return out
    return copy.deepcopy(override)


def _clamp_int(value: Any, default: int, low: int, high: int) -> int:
    try:
        n = int(value)
    except (TypeError, ValueError):
        return default
    return max(low, min(high, n))


def _clamp_float(value: Any, default: float, low: float, high: float) -> float:
    try:
        n = float(value)
    except (TypeError, ValueError):
        return default
    if not math.isfinite(n):
        return default
    return max(low, min(high, n))


def normalize_pacing_patch(data: Any) -> dict[str, Any]:
    """Validate a PATCH /pacing body. Only the two tuning fields are accepted; bad types raise ValueError."""
    if not isinstance(data, dict):
        raise ValueError("request body must be an object")
    unknown = sorted(k for k in data if k not in ("tickIntervalSeconds", "tickMinutes"))
    if unknown:
        raise ValueError("不支持的节奏设置字段：" + "、".join(str(k) for k in unknown))
    out: dict[str, Any] = {}
    if "tickIntervalSeconds" in data:
        value = data["tickIntervalSeconds"]
        if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(float(value)):
            raise ValueError("tickIntervalSeconds 必须是有限数字")
        out["tickIntervalSeconds"] = max(0.2, min(86400.0, float(value)))
    if "tickMinutes" in data:
        value = data["tickMinutes"]
        if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(float(value)) or float(value) != int(value):
            raise ValueError("tickMinutes 必须是整数")
        out["tickMinutes"] = max(1, min(1440, int(value)))
    return out


def normalize_stage_config(raw: Any) -> dict[str, Any]:
    """Merge stored/global overrides onto defaults and clamp every tunable into safe bounds."""
    raw_cfg = raw if isinstance(raw, dict) else {}
    cfg = deep_merge(DEFAULT_STAGE_CONFIG, raw_cfg)
    cfg["enabled"] = bool(cfg.get("enabled"))
    raw_routes = raw_cfg.get("roleRoutes") if isinstance(raw_cfg.get("roleRoutes"), dict) else {}
    normalized_routes: dict[str, dict[str, Any]] = {}
    for role in ROLE_NAMES:
        route = raw_routes.get(role) if isinstance(raw_routes.get(role), dict) else {}
        # v0.8 route = saved configuration. Legacy v0.7 providerId+presetId inputs are kept only for StageService to convert.
        item: dict[str, Any] = {"configId": str(route.get("configId") or "").strip()[:120] or None}
        legacy_pid = str(route.get("providerId") or "").strip()[:120] or None
        legacy_prid = str(route.get("presetId") or "").strip()[:120] or None
        if legacy_pid:
            item["legacyProviderId"] = legacy_pid
        if legacy_prid:
            item["legacyPresetId"] = legacy_prid
        normalized_routes[role] = item
    cfg["roleRoutes"] = normalized_routes
    perf = cfg.setdefault("performance", {})
    fields_in = perf.get("characterFields") if isinstance(perf.get("characterFields"), dict) else {}
    fields: dict[str, bool] = {}
    for key in CHARACTER_FIELD_KEYS:
        val = fields_in.get(key, DEFAULT_CHARACTER_FIELDS[key])
        fields[key] = bool(val) if isinstance(val, (bool, int)) else DEFAULT_CHARACTER_FIELDS[key]
    perf["characterFields"] = fields
    lore = perf.get("lore") if isinstance(perf.get("lore"), dict) else {}
    normalized_lore = dict(DEFAULT_LORE_SETTINGS)
    for key in ("enabled", "embeddedWorldbook", "linkedBooks", "globalBooks"):
        val = lore.get(key, DEFAULT_LORE_SETTINGS[key])
        normalized_lore[key] = bool(val) if isinstance(val, (bool, int)) else DEFAULT_LORE_SETTINGS[key]
    normalized_lore["triggerMode"] = "all" if str(lore.get("triggerMode") or "triggered").strip().lower() == "all" else "triggered"
    normalized_lore["maxEntries"] = _clamp_int(lore.get("maxEntries"), 48, 1, 200)
    normalized_lore["maxChars"] = _clamp_int(lore.get("maxChars"), 3600, 200, 20000)
    normalized_lore["maxEntryChars"] = _clamp_int(lore.get("maxEntryChars"), 1200, 80, 4000)
    normalized_lore["scanRecentEvents"] = _clamp_int(lore.get("scanRecentEvents"), 8, 0, 50)
    perf["lore"] = normalized_lore
    cfg["performance"] = perf
    rt = cfg["runtime"]
    rt["autoPlay"] = bool(rt.get("autoPlay"))
    rt["pauseOnLeave"] = bool(rt.get("pauseOnLeave"))
    rt["maxAutoBeats"] = _clamp_int(rt.get("maxAutoBeats"), 2, 1, 20)
    rt["tickIntervalSeconds"] = _clamp_float(rt.get("tickIntervalSeconds"), 30.0, 0.2, 86400.0)
    rt["tickMinutes"] = _clamp_int(rt.get("tickMinutes"), 10, 1, 1440)
    rt["maxCallsPerBeat"] = _clamp_int(rt.get("maxCallsPerBeat"), 64, 2, 128)
    rt["decisionRetries"] = _clamp_int(rt.get("decisionRetries"), 1, 0, 3)
    rt["maxBeatsPerSession"] = _clamp_int(rt.get("maxBeatsPerSession"), 200, 1, 100000)
    rt["maxTokensPerSession"] = _clamp_int(rt.get("maxTokensPerSession"), 2000000, 1, 1000000000)
    rt["recentEvents"] = _clamp_int(rt.get("recentEvents"), 24, 2, 200)
    rt["snapshotEvery"] = _clamp_int(rt.get("snapshotEvery"), 1, 1, 100)
    engine = str(rt.get("engine") or "card").strip().lower()
    rt["engine"] = engine if engine in ("card", "legacy", "world") else "card"
    rt["maxCharactersPerTick"] = _clamp_int(rt.get("maxCharactersPerTick"), 4, 1, 8)
    rt["maxTokensPerBeat"] = _clamp_int(rt.get("maxTokensPerBeat"), 96000, 1, 10000000)
    rt["globalMaxConcurrentCalls"] = _clamp_int(rt.get("globalMaxConcurrentCalls"), 4, 1, 32)
    rt["characterCooldownSeconds"] = _clamp_float(rt.get("characterCooldownSeconds"), 0.0, 0.0, 3600.0)
    rt["directorEveryTicks"] = _clamp_int(rt.get("directorEveryTicks"), 4, 1, 1000)
    rt["directorMaxInterventions"] = _clamp_int(rt.get("directorMaxInterventions"), 20, 0, 1000)
    rt["proposalTimeout"] = _clamp_float(rt.get("proposalTimeout"), 45.0, 0.2, 600.0)
    rt["narratorFallback"] = bool(rt.get("narratorFallback", True))
    cfg["memory"]["topK"] = _clamp_int(cfg["memory"].get("topK"), 4, 1, 20)
    cfg["memory"]["threshold"] = _clamp_float(cfg["memory"].get("threshold"), 0.42, 0.0, 1.0)
    return cfg


def public_config(cfg: dict[str, Any]) -> dict[str, Any]:
    """Session-facing config: role routes without any secret material (keys are resolved at call time)."""
    return copy.deepcopy(cfg)


def parse_decision(text: str) -> dict[str, Any]:
    """Validate the character brain's structured output. Raises ValueError for anything unusable."""
    raw = str(text or "").strip()
    if not raw:
        raise ValueError("角色模型返回了空决策")
    if raw.startswith("```"):
        raw = re.sub(r"^```[a-zA-Z0-9_-]*\s*", "", raw)
        raw = re.sub(r"\s*```$", "", raw)
    start = raw.find("{")
    if start < 0:
        raise ValueError("角色决策不是 JSON 对象")
    try:
        # raw_decode takes the first complete object and tolerates harmless trailing explanation text.
        obj, _end = json.JSONDecoder().raw_decode(raw[start:])
    except Exception as exc:
        raise ValueError(f"角色决策 JSON 无法解析：{exc}") from exc
    if not isinstance(obj, dict):
        raise ValueError("角色决策必须是 JSON 对象")
    intent = str(obj.get("intent") or "").strip().lower()
    if intent not in INTENTS:
        raise ValueError(f"未知 intent：{intent or '（空）'}")
    emotion = str(obj.get("emotion") or "calm").strip().lower()
    if emotion not in EMOTIONS:
        raise ValueError(f"未知 emotion：{emotion}")
    def clean(value: Any, limit: int) -> str:
        return re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]", "", str(value if value is not None else "")).strip()[:limit]
    action = clean(obj.get("action"), 320)
    dialogue = clean(obj.get("dialogue"), 500)
    target = clean(obj.get("target"), 80)
    reason = clean(obj.get("reason"), 240)
    if intent in ("speak", "act", "move") and not (action or dialogue):
        raise ValueError("角色决策缺少 action 或 dialogue")
    return {"intent": intent, "action": action, "dialogue": dialogue, "emotion": emotion, "target": target, "reason": reason}


def clean_narration(text: str, limit: int = 4000) -> str:
    value = re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]", "", str(text or "")).replace("\r\n", "\n")
    value = re.sub(r"\n{4,}", "\n\n\n", value).strip()
    if len(value) > limit:
        value = value[:limit].rstrip()
    return value


def event_text(event: dict[str, Any]) -> str:
    """Compact human-readable line used in bounded stage prompts."""
    payload = event.get("payload") or {}
    kind = event.get("type", "")
    if kind == "scene.open":
        return f"[场景] {payload.get('title', '')} · {payload.get('location', '')} · {payload.get('timeLabel', '')}：{payload.get('description', '')}"
    if kind == "player.action":
        return f"[玩家] {payload.get('content', '')}"
    if kind == "beat.narration":
        return f"[{payload.get('actorName', '角色')}]（{payload.get('emotionLabel', '')}）{payload.get('text', '')}"
    if kind == "beat.expression":
        return f"[状态] {payload.get('actorName', '')} 的神情变为「{payload.get('expression', '')}」"
    if kind == "time.advanced":
        return f"[世界时间] 推进到第 {payload.get('tick', '')} 刻"
    if kind == "runtime.error":
        return f"[演出中断] {payload.get('message', '')}"
    if kind == "runtime.interrupted":
        return f"[恢复] {payload.get('reason', '')}"
    return f"[{kind}]"


def make_envelope(*, session_id: str, seq: int, type: str, payload: dict[str, Any], actor_id: str = "", scene_id: str | None = None,
                  world_tick: int = 0, visibility: str = "public", causation_id: str | None = None, correlation_id: str | None = None,
                  event_id: str | None = None, created_at: str | None = None) -> dict[str, Any]:
    import uuid
    return {
        "kind": "event", "protocol": PROTOCOL_VERSION, "eventId": event_id or ("ev-" + uuid.uuid4().hex[:16]),
        "sessionId": session_id, "seq": int(seq), "type": type, "actorId": actor_id, "sceneId": scene_id,
        "worldTick": int(world_tick), "visibility": visibility, "payload": payload or {},
        "causationId": causation_id, "correlationId": correlation_id, "createdAt": created_at or now_iso(),
    }
