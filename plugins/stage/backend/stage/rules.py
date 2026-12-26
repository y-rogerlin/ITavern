"""Rule engine for Stage v2: proposal schema normalization and deterministic bounded effects.

LLM output is untrusted input: it may only choose an intent from a closed set, bounded duration and known tags.
Relationship/faction/plot effects come from this rule table (or validated arbiter rules), never from free-form model numbers.
"""
from __future__ import annotations

import copy
import re
from typing import Any

from .world import CanonicalEventError, ENVIRONMENT_FIELDS, DIRECTOR_KINDS, MAX_REL_DELTA, REL_DIMENSIONS, validate_event

PROPOSAL_KINDS = ("character.action", "player.action", "director.intervention")
INTENTS = ("speak", "act", "move", "observe", "retreat", "end")
EMOTION_RE = re.compile(r"^[a-z_]{1,24}$")
TAG_RE = re.compile(r"^[a-z_]{1,30}$")
ID_RE = re.compile(r"^[A-Za-z0-9_.\-]{1,80}$")
INTENT_PRIORITY = {"act": 60, "move": 55, "retreat": 55, "speak": 50, "observe": 25, "end": 10}
INTENT_DEFAULT_DURATION = {"speak": 1, "act": 1, "move": 1, "observe": 1, "retreat": 2, "end": 1}
MAX_DURATION = 240

# Tags are the only channel through which a character proposal can request a relationship effect.
# Deltas are bounded per tag, summed and clamped by the arbiter/validator.
TAG_RELATION_EFFECTS: dict[str, dict[str, float]] = {
    "comfort": {"affinity": 1.0, "trust": 1.0},
    "help": {"trust": 2.0, "affinity": 1.0},
    "assist": {"trust": 1.0},
    "praise": {"affinity": 1.0, "respect": 1.0},
    "apologize": {"affinity": 1.0, "tension": -1.0},
    "threaten": {"tension": 2.0, "trust": -1.0},
    "insult": {"affinity": -1.0, "tension": 1.0},
    "block_move": {"tension": 1.0},
}


class ProposalError(ValueError):
    def __init__(self, message: str, code: str = "invalid_proposal"):
        super().__init__(message)
        self.message = message
        self.code = code


def _short(v: Any, limit: int, name: str) -> str:
    if v is None:
        return ""
    if not isinstance(v, str):
        raise ProposalError(f"{name} 必须是字符串", "schema")
    s = v.strip()
    if len(s) > limit:
        raise ProposalError(f"{name} 超过 {limit} 字符", "schema")
    return s


def target_character_id(world: dict[str, Any], target: Any) -> str | None:
    if not isinstance(target, str) or not target:
        return None
    t = target[9:] if target.startswith("character:") else target
    return t if t in (world.get("characters") or {}) else None


def normalize_proposal(raw: Any, world: dict[str, Any]) -> dict[str, Any]:
    """Structural validation of one proposal. Semantic/factual checks happen in the arbiter settlement phase."""
    if not isinstance(raw, dict):
        raise ProposalError("提议必须是 JSON 对象", "schema")
    kind = str(raw.get("kind") or "character.action")
    if kind not in PROPOSAL_KINDS:
        raise ProposalError(f"未知提议类型：{kind}", "schema")
    pid = str(raw.get("proposalId") or "")
    if not ID_RE.fullmatch(pid):
        raise ProposalError("proposalId 无效", "schema")
    actor_raw = str(raw.get("actorId") or "")
    base_version = raw.get("baseVersion")
    if isinstance(base_version, bool) or not isinstance(base_version, int) or base_version < 0:
        raise ProposalError("缺少有效 baseVersion", "schema")
    tick_id = _short(raw.get("tickId"), 120, "tickId")
    if not tick_id:
        raise ProposalError("缺少 tickId", "schema")
    if "tick" in raw:
        t = raw.get("tick")
        if isinstance(t, bool) or not isinstance(t, int) or t < 0:
            raise ProposalError("tick 无效", "schema")
    if kind == "director.intervention":
        actor_id = actor_raw or "director"
        if actor_id not in ("director", "world"):
            raise ProposalError("导演提议的 actorId 必须是 director/world", "schema")
        ikey = raw.get("kind") or raw.get("interventionKind")
        itype = str(raw.get("interventionKind") or raw.get("intervention") or "")
        if itype not in DIRECTOR_KINDS:
            raise ProposalError("导演提议必须是 environment/plot 之一", "schema")
        summary = _short(raw.get("summary"), 300, "summary")
        proposal = {"proposalId": pid, "kind": kind, "actorId": actor_id, "baseVersion": base_version, "tickId": tick_id, "interventionKind": itype, "summary": summary}
        if "tick" in raw:
            proposal["tick"] = raw["tick"]
        if itype == "environment":
            changes = raw.get("changes")
            if not isinstance(changes, dict) or not changes:
                raise ProposalError("环境干预需要非空 changes", "schema")
            clean = {}
            for k, v in changes.items():
                if k not in ENVIRONMENT_FIELDS:
                    raise ProposalError(f"未知环境字段：{k}", "schema")
                s = _short(v, ENVIRONMENT_FIELDS[k], f"changes.{k}")
                if k == "label" and not s:
                    raise ProposalError("changes.label 不能为空", "schema")
                clean[k] = s
            proposal["changes"] = clean
        else:
            plot = raw.get("plot")
            if not isinstance(plot, dict):
                raise ProposalError("剧情干预需要 plot 对象", "schema")
            proposal["plot"] = {
                "plotId": str(plot.get("plotId") or ""), "title": _short(plot.get("title"), 120, "plot.title"),
                "kind": plot.get("kind") or "side", "status": plot.get("status") or "active",
                "progressDelta": plot.get("progressDelta", 0), "priority": plot.get("priority"), "note": _short(plot.get("note"), 400, "plot.note"),
            }
            if not ID_RE.fullmatch(proposal["plot"]["plotId"]):
                raise ProposalError("plot.plotId 无效", "schema")
        return proposal

    # Character or player action. Player is represented as a normal actor record in the world.
    if kind == "player.action":
        actor_id = actor_raw or "player"
        if actor_id != "player":
            raise ProposalError("player.action 的 actorId 必须是 player", "schema")
    else:
        actor_id = actor_raw
        if not ID_RE.fullmatch(actor_id):
            raise ProposalError("actorId 无效", "schema")
        if actor_id == "player":
            raise ProposalError("玩家行动请使用 kind=player.action", "schema")
    if actor_id not in (world.get("characters") or {}):
        raise ProposalError(f"提议角色「{actor_id}」不存在", "unknown_actor")
    intent = str(raw.get("intent") or "")
    if intent not in INTENTS:
        raise ProposalError("intent 必须是 speak/act/move/observe/retreat/end 之一", "schema")
    action = _short(raw.get("action"), 500, "action")
    dialogue = _short(raw.get("dialogue"), 2000, "dialogue")
    target = raw.get("target")
    if target is not None:
        if not isinstance(target, str):
            raise ProposalError("target 必须是字符串或 null", "schema")
        target = target.strip()[:120] or None
        if target and target.startswith("character:"):
            target = target[9:]
    tags_raw = raw.get("tags") or []
    if not isinstance(tags_raw, list) or len(tags_raw) > 8:
        raise ProposalError("tags 必须是最多 8 项的数组", "schema")
    tags: list[str] = []
    for tag in tags_raw:
        if not isinstance(tag, str) or not TAG_RE.fullmatch(tag):
            raise ProposalError("tag 只能是小写字母/下划线，最长 30", "schema")
        if tag not in tags:
            tags.append(tag)
    emotion = str(raw.get("emotion") or (world["characters"][actor_id].get("emotion") or "calm"))
    if not EMOTION_RE.fullmatch(emotion):
        raise ProposalError("emotion 无效", "schema")
    priority_raw = raw.get("priority")
    if priority_raw is None:
        priority = INTENT_PRIORITY[intent]
    elif isinstance(priority_raw, bool) or not isinstance(priority_raw, int) or not (0 <= priority_raw <= 100):
        raise ProposalError("priority 必须是 0..100 整数", "schema")
    else:
        priority = priority_raw
    duration_raw = raw.get("duration")
    if duration_raw is None:
        duration = INTENT_DEFAULT_DURATION[intent]
    elif isinstance(duration_raw, bool) or not isinstance(duration_raw, int) or not (1 <= duration_raw <= MAX_DURATION):
        raise ProposalError(f"duration 必须是 1..{MAX_DURATION} 整数", "schema")
    else:
        duration = duration_raw
    if intent == "move":
        # Duration comes from location graph travel cost; the model cannot shorten/ignore it.
        action = action or ""
    elif not action and not dialogue:
        raise ProposalError("非移动行动至少需要 action 或对话 dialogue", "schema")
    # Player transcript must be available even if only text was supplied.
    if kind == "player.action" and not action and not dialogue:
        raise ProposalError("玩家行动需要 action 或 dialogue", "schema")
    return {"proposalId": pid, "kind": kind, "actorId": actor_id, "baseVersion": base_version, "tickId": tick_id, "intent": intent, "action": action, "dialogue": dialogue, "target": target, "emotion": emotion, "priority": priority, "duration": duration, "tags": tags, "interject": bool(raw.get("interject", False)), **({"tick": raw["tick"]} if "tick" in raw else {})}


def relationship_rule_events(normalized: dict[str, Any], world: dict[str, Any], *, target_id: str | None, tick_id: str, tick: int) -> list[dict[str, Any]]:
    """Deterministic rule-table relationship deltas after a successful action toward a present character."""
    if not target_id or target_id not in (world.get("characters") or {}):
        return []
    if target_id == normalized["actorId"]:
        return []
    dims: dict[str, float] = {}
    used: list[str] = []
    for tag in normalized.get("tags") or []:
        effects = TAG_RELATION_EFFECTS.get(tag)
        if not effects:
            continue
        used.append(tag)
        for dim, delta in effects.items():
            dims[dim] = dims.get(dim, 0.0) + float(delta)
    dims = {k: max(-MAX_REL_DELTA, min(MAX_REL_DELTA, v)) for k, v in dims.items() if abs(v) > 1e-9}
    if not dims:
        return []
    return [{
        "type": "relationship.changed", "actorId": normalized["actorId"], "worldTick": tick, "causationId": f"{tick_id}:rule:{normalized['proposalId']}",
        "correlationId": normalized["proposalId"], "visibility": "system",
        "payload": {"from": normalized["actorId"], "to": target_id, "dimensions": {k: round(v, 6) for k, v in dims.items()}, "reason": "规则触发：" + ",".join(used)},
    }]


def director_events(normalized: dict[str, Any], world: dict[str, Any]) -> list[dict[str, Any]]:
    """Convert a validated director proposal into audit + bounded effect events. Raises ProposalError on rule rejection."""
    tick = int(world.get("tick") or 0)
    tid = normalized["tickId"]
    cause = f"{tid}:director:{normalized['proposalId']}"
    audit = {"type": "director.intervention", "actorId": normalized["actorId"], "worldTick": tick, "causationId": cause, "correlationId": normalized["proposalId"], "visibility": "system", "payload": {"directorId": normalized["actorId"], "kind": normalized["interventionKind"], "summary": normalized.get("summary") or "", "tickId": tid}}
    out = [audit]
    if normalized["interventionKind"] == "environment":
        out.append({"type": "world.environment_changed", "actorId": "director", "worldTick": tick, "causationId": cause, "correlationId": normalized["proposalId"], "payload": {"changes": normalized["changes"], "reason": "导演干预：" + (normalized.get("summary") or "")[:80]}})
    else:
        p = normalized["plot"]
        out.append({"type": "plot.changed", "actorId": "director", "worldTick": tick, "causationId": cause, "correlationId": normalized["proposalId"], "payload": {"plotId": p["plotId"], "title": p["title"], "kind": p["kind"], "status": p["status"], "progressDelta": p["progressDelta"], "priority": p["priority"], "note": p["note"]}})
    # Validate normalized effects against the current snapshot before returning (reject rather than coerce bad director output).
    probe = copy.deepcopy(world)
    for ev in out:
        try:
            validate_event(ev, probe)
        except CanonicalEventError as exc:
            raise ProposalError(exc.message, exc.code) from exc
        # local sequential validation for multiple effects is unnecessary beyond one effect; return raw validated.
    return out
