"""Deterministic world model for Stage v2: initial state, canonical event validation, reducer and projection.

Only `apply_event` mutates world state. Models/proposals/narration never write state directly.
All state transitions are derived from validated canonical events so snapshots, live commits and replay share one reducer.
"""
from __future__ import annotations

import copy
import hashlib
import json
import math
import re
from typing import Any

WORLD_SCHEMA_VERSION = "world.v1"
EVENT_SCHEMA_VERSION = 1
REL_DIMENSIONS = ("affinity", "trust", "tension", "respect")
REL_LIMITS = (-100.0, 100.0)
MAX_REL_DELTA = 25.0
PLOT_STATUSES = ("open", "active", "resolved", "failed")
PLOT_TRANSITIONS = {
    "open": {"open", "active", "resolved", "failed"},
    "active": {"active", "resolved", "failed"},
    "resolved": {"resolved"},
    "failed": {"failed"},
}
ENVIRONMENT_FIELDS = {"weather": 40, "lighting": 40, "ambient": 200, "label": 80}
DIRECTOR_KINDS = {"environment", "plot"}

_ID_RE = re.compile(r"^[A-Za-z0-9_.\-]{1,80}$")
_HEX64 = re.compile(r"^[0-9a-f]{16}$")
MASK64 = (1 << 64) - 1


class CanonicalEventError(ValueError):
    """Raised when an event violates the canonical schema/version/causality rules."""

    def __init__(self, message: str, code: str = "invalid_event"):
        super().__init__(message)
        self.message = message
        self.code = code


def _finite(v: Any) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(float(v))


def _int(v: Any, low: int, high: int, name: str) -> int:
    if isinstance(v, bool) or not isinstance(v, (int, float)) or int(v) != v:
        raise CanonicalEventError(f"{name} 必须是整数", "schema")
    n = int(v)
    if n < low or n > high:
        raise CanonicalEventError(f"{name} 超出范围 {low}..{high}", "range")
    return n


def _id(v: Any, name: str) -> str:
    s = str(v or "")
    if not _ID_RE.fullmatch(s):
        raise CanonicalEventError(f"{name} 标识无效", "schema")
    return s


def _short_text(v: Any, limit: int, name: str, *, allow_empty: bool = True) -> str:
    if v is None:
        v = ""
    if not isinstance(v, str):
        raise CanonicalEventError(f"{name} 必须是字符串", "schema")
    s = v.strip()
    if not allow_empty and not s:
        raise CanonicalEventError(f"{name} 不能为空", "schema")
    if len(s) > limit:
        raise CanonicalEventError(f"{name} 超过 {limit} 字符", "range")
    return s


def new_rng_state(seed: int) -> str:
    if isinstance(seed, str):
        try:
            seed = int(seed, 0)
        except ValueError:
            seed = int(hashlib.sha256(seed.encode("utf-8")).hexdigest()[:16], 16)
    return f"{(int(seed) + 0x9E3779B97F4A7C15) & MASK64:016x}"


def draw_random(rng_state: str) -> tuple[float, str]:
    if not isinstance(rng_state, str) or not _HEX64.fullmatch(rng_state):
        raise ValueError("invalid rngState")
    state = (int(rng_state, 16) + 0x9E3779B97F4A7C15) & MASK64
    z = state
    z = ((z ^ (z >> 30)) * 0xBF58476D1CE4E5B9) & MASK64
    z = ((z ^ (z >> 27)) * 0x94D049BB133111EB) & MASK64
    z = z ^ (z >> 31)
    return ((z >> 11) / float(1 << 53)), f"{state:016x}"


def _default_locations(locations: Any) -> dict[str, dict[str, Any]]:
    raw = locations if isinstance(locations, list) and locations else [{"id": "loc-main", "name": "", "description": ""}]
    out: dict[str, dict[str, Any]] = {}
    for item in raw:
        if isinstance(item, str):
            item = {"id": item, "name": item}
        if not isinstance(item, dict):
            continue
        lid = _id(item.get("id") or f"loc-{len(out)+1}", "location.id")
        out[lid] = {
            "id": lid, "name": _short_text(item.get("name") or "", 60, "location.name"),
            "description": _short_text(item.get("description") or "", 1200, "location.description"),
            "adjacent": [],
        }
    if not out:
        out["loc-main"] = {"id": "loc-main", "name": "", "description": "", "adjacent": []}
    # Adjacency: explicit items {"to","cost"} or bare ids. First location is connected to all others when no graph is supplied.
    explicit_any = False
    for item in raw:
        if isinstance(item, dict) and item.get("id") in out and isinstance(item.get("adjacent"), list):
            lid = item["id"]
            for edge in item["adjacent"]:
                explicit_any = True
                if isinstance(edge, str):
                    to, cost = edge, 10
                elif isinstance(edge, dict):
                    to, cost = str(edge.get("to") or ""), edge.get("cost", 10)
                else:
                    continue
                if to not in out or to == lid:
                    continue
                c = max(1, min(1440, int(cost) if _finite(cost) else 10))
                _set_edge(out, lid, to, c)
    if not explicit_any and len(out) > 1:
        ids = list(out.keys())
        for i, a in enumerate(ids):
            for b in ids[i + 1:]:
                _set_edge(out, a, b, 10)
                _set_edge(out, b, a, 10)
    return out


def _set_edge(locations: dict[str, dict[str, Any]], a: str, b: str, cost: int) -> None:
    for e in locations[a]["adjacent"]:
        if e["to"] == b:
            e["cost"] = cost
            return
    locations[a]["adjacent"].append({"to": b, "cost": cost})
    locations[a]["adjacent"].sort(key=lambda e: e["to"])


def _normalize_rel(raw: Any) -> dict[str, float]:
    out = {d: 0.0 for d in REL_DIMENSIONS}
    if isinstance(raw, dict):
        for d in REL_DIMENSIONS:
            v = raw.get(d, 0)
            if _finite(v):
                out[d] = max(REL_LIMITS[0], min(REL_LIMITS[1], float(v)))
    return out


def initial_world(
    *,
    seed: int = 0,
    tick: int = 0,
    tick_minutes: int = 10,
    start_label: str = "",
    locations: Any = None,
    cast: list[dict[str, Any]] | None = None,
    player: dict[str, Any] | None = None,
    scene: dict[str, Any] | None = None,
    relationships: list[dict[str, Any]] | None = None,
    factions: list[dict[str, Any]] | None = None,
    plots: list[dict[str, Any]] | None = None,
    schedules: list[dict[str, Any]] | None = None,
    environment: dict[str, Any] | None = None,
) -> dict[str, Any]:
    if not _finite(seed):
        seed = 0
    locs = _default_locations(locations)
    first_loc = next(iter(locs))
    characters: dict[str, dict[str, Any]] = {}

    def add_char(item: dict[str, Any], is_player: bool = False) -> None:
        cid = _id(item.get("id") or ("player" if is_player else f"char-{len(characters)+1}"), "character.id")
        loc = str(item.get("location") or first_loc)
        if loc not in locs:
            loc = first_loc
        character = {
            "id": cid, "name": _short_text(item.get("name") or ("" if is_player else cid), 80, "character.name") or ("" if is_player else cid),
            "location": loc, "emotion": str(item.get("emotion") or "calm")[:24], "expression": _short_text(item.get("expression") or "", 40, "character.expression"),
            "goal": _short_text(item.get("goal") or "", 300, "character.goal"), "lastAction": _short_text(item.get("lastAction") or "", 500, "character.lastAction"),
            "active": bool(item.get("active", not is_player)), "isPlayer": is_player,
            "initiative": int(max(-100, min(100, int(item.get("initiative") or 0)))) if _finite(item.get("initiative", 0)) else 0,
            "speed": float(max(0.1, min(10.0, float(item.get("speed") or 1)))) if _finite(item.get("speed", 1)) else 1.0,
            "busyUntilTick": max(int(tick), int(item.get("busyUntilTick") or tick)) if _finite(item.get("busyUntilTick", tick)) else int(tick),
            "factions": [str(f) for f in (item.get("factions") or []) if str(f) in {str(x.get("id")) for x in (factions or []) if isinstance(x, dict)}],
            "updatedSeq": 0,
        }
        characters[cid] = character

    for c in cast or []:
        if isinstance(c, dict):
            add_char(c)
    if player and isinstance(player, dict):
        add_char(player, True)

    rels: dict[str, dict[str, Any]] = {}
    ids = list(characters.keys())
    for a in ids:
        for b in ids:
            if a != b:
                rels[f"{a}->{b}"] = {"from": a, "to": b, **_normalize_rel(None), "updatedSeq": 0}
    for r in relationships or []:
        if isinstance(r, dict) and r.get("from") in characters and r.get("to") in characters and r.get("from") != r.get("to"):
            rels[f"{r['from']}->{r['to']}"] = {"from": r["from"], "to": r["to"], **_normalize_rel(r), "updatedSeq": 0}

    facs: dict[str, dict[str, Any]] = {}
    member_map = {cid: list(c["factions"]) for cid, c in characters.items()}
    for f in factions or []:
        if not isinstance(f, dict) or not f.get("id"):
            continue
        fid = _id(f["id"], "faction.id")
        members = [str(m) for m in (f.get("members") or []) if str(m) in characters]
        facs[fid] = {"id": fid, "name": _short_text(f.get("name") or fid, 80, "faction.name") or fid, "description": _short_text(f.get("description") or "", 600, "faction.description"), "members": sorted(set(members)), "reputation": float(max(-100.0, min(100.0, float(f.get("reputation") or 0)))) if _finite(f.get("reputation", 0)) else 0.0}
        for m in facs[fid]["members"]:
            if fid not in member_map[m]:
                member_map[m].append(fid)
    for cid, fs in member_map.items():
        characters[cid]["factions"] = sorted(set(fs))

    plots_out: dict[str, dict[str, Any]] = {}
    for p in plots or []:
        if not isinstance(p, dict) or not p.get("id"):
            continue
        pid = _id(p["id"], "plot.id")
        status = p.get("status") if p.get("status") in PLOT_STATUSES else "open"
        plots_out[pid] = {"id": pid, "title": _short_text(p.get("title") or pid, 120, "plot.title") or pid, "kind": str(p.get("kind") or "main") if str(p.get("kind") or "main") in ("main", "side", "random") else "main", "status": status, "priority": max(0, min(100, int(p.get("priority") or 50))) if _finite(p.get("priority", 50)) else 50, "progress": max(0, min(100, int(p.get("progress") or 0))) if _finite(p.get("progress", 0)) else 0, "note": _short_text(p.get("note") or "", 400, "plot.note")}

    sched_out: list[dict[str, Any]] = []
    seen_sched: set[str] = set()
    for i, s in enumerate(schedules or []):
        if not isinstance(s, dict):
            continue
        sid = _id(s.get("id") or f"sched-{i+1}", "schedule.id")
        if sid in seen_sched:
            continue
        seen_sched.add(sid)
        due = s.get("dueTick", s.get("due_tick", 1))
        due = int(due) if _finite(due) else 1
        if due < int(tick):
            continue
        payload = s.get("payload") if isinstance(s.get("payload"), dict) else {}
        kind = _short_text(s.get("kind") or "", 40, "schedule.kind")
        if kind not in ("environment", "plot"):
            continue
        sched_out.append({"id": sid, "dueTick": due, "kind": kind, "payload": copy.deepcopy(payload), "status": "pending", "createdSeq": 0})
    sched_out.sort(key=lambda x: (x["dueTick"], x["id"]))

    scene_out = {"id": str((scene or {}).get("id") or "scene-main")[:80], "title": _short_text((scene or {}).get("title") or "", 120, "scene.title"), "locationId": str((scene or {}).get("locationId") or (scene or {}).get("location") or first_loc)[:80]}
    if scene_out["locationId"] not in locs:
        scene_out["locationId"] = first_loc
    env = {"weather": "clear", "lighting": "day", "ambient": "", "label": _short_text(start_label, 80, "environment.label") or f"第{int(tick)}刻"}
    for k, limit in ENVIRONMENT_FIELDS.items():
        if isinstance(environment, dict) and k in environment:
            v = _short_text(environment[k], limit, f"environment.{k}")
            if k == "label" and not v:
                continue
            env[k] = v
    tick_minutes = max(1, min(1440, int(tick_minutes or 10)))
    return {
        "schemaVersion": WORLD_SCHEMA_VERSION, "version": 0, "seed": int(seed), "rngState": new_rng_state(seed),
        "tick": int(tick), "clock": {"tickMinutes": tick_minutes, "startTick": int(tick), "startLabel": start_label or ""},
        "scene": scene_out, "locations": locs, "characters": characters, "relationships": rels, "factions": facs,
        "plots": plots_out, "schedules": sched_out, "environment": env, "flags": {},
        "metrics": {"ticks": 0, "beats": 0, "rejectedProposals": 0, "directorInterventions": 0}, "history": [],
    }


def clone_world(world: dict[str, Any]) -> dict[str, Any]:
    return copy.deepcopy(world)


def world_digest(world: dict[str, Any]) -> str:
    return hashlib.sha256(json.dumps(world, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")).hexdigest()


def _require_character(world: dict[str, Any], cid: Any, name: str = "characterId") -> str:
    cid = _id(cid, name)
    if cid not in world.get("characters", {}):
        raise CanonicalEventError(f"角色「{cid}」不存在", "unknown_actor")
    return cid


def _require_location(world: dict[str, Any], lid: Any, name: str = "location") -> str:
    lid = _id(lid, name)
    if lid not in world.get("locations", {}):
        raise CanonicalEventError(f"地点「{lid}」不存在", "unknown_location")
    return lid


def _check_envelope(event: Any, world: dict[str, Any]) -> tuple[str, dict[str, Any]]:
    if not isinstance(event, dict):
        raise CanonicalEventError("事件必须是对象", "schema")
    etype = event.get("type")
    if not isinstance(etype, str) or not etype:
        raise CanonicalEventError("事件缺少 type", "schema")
    version = event.get("eventVersion", event.get("payload", {}).get("eventVersion", EVENT_SCHEMA_VERSION) if isinstance(event.get("payload"), dict) else EVENT_SCHEMA_VERSION)
    if version != EVENT_SCHEMA_VERSION:
        raise CanonicalEventError(f"不支持的事件版本：{version}", "version")
    payload = event.get("payload")
    if not isinstance(payload, dict):
        raise CanonicalEventError("事件 payload 必须是对象", "schema")
    # Causality: every non-genesis world event references a valid cause/correlation token if supplied; ticks are enforced at commit.
    for field in ("causationId", "correlationId"):
        val = event.get(field)
        if val is not None and (not isinstance(val, str) or len(val) > 160):
            raise CanonicalEventError(f"{field} 必须是短字符串", "causality")
    return etype, payload


def validate_event(event: Any, world: dict[str, Any] | None = None) -> dict[str, Any]:
    """Validate canonical event against schema, current world facts and bounds. Returns a normalized copy."""
    if not isinstance(event, dict):
        raise CanonicalEventError("事件必须是对象", "schema")
    ev = copy.deepcopy(event)
    world = world if world is not None else initial_world()
    etype, payload = _check_envelope(ev, world)
    p = copy.deepcopy(payload)
    otick = ev.get("worldTick")
    if otick is not None and not _finite(otick):
        raise CanonicalEventError("worldTick 必须是数字", "schema")

    if etype == "time.advanced":
        prev, tick, delta = payload.get("previousTick"), payload.get("tick"), payload.get("delta")
        if not all(_finite(v) for v in (prev, tick, delta)):
            raise CanonicalEventError("time.advanced 缺少 previousTick/tick/delta", "schema")
        if int(prev) != int(world["tick"]):
            raise CanonicalEventError(f"时间事件从第 {prev} 刻开始，但世界当前在第 {world['tick']} 刻", "stale_time")
        if int(delta) < 1 or int(tick) != int(prev) + int(delta):
            raise CanonicalEventError("time.advanced 的 tick 必须等于 previousTick + delta 且 delta≥1", "schema")
        p = {"previousTick": int(prev), "tick": int(tick), "delta": int(delta), "reason": _short_text(payload.get("reason") or "tick", 60, "reason")}
        if payload.get("rngStateAfter") is not None:
            rng_after = str(payload.get("rngStateAfter"))
            if not _HEX64.fullmatch(rng_after):
                raise CanonicalEventError("rngStateAfter 必须是 16 位十六进制", "schema")
            p["rngStateAfter"] = rng_after
    elif etype == "character.moved":
        cid = _require_character(world, payload.get("characterId"), "characterId")
        ch = world["characters"][cid]
        src, dst = _require_location(world, payload.get("from"), "from"), _require_location(world, payload.get("to"), "to")
        if src != ch["location"]:
            raise CanonicalEventError(f"角色「{cid}」不在来源地点「{src}」", "stale_position")
        edge = next((e for e in world["locations"][src]["adjacent"] if e["to"] == dst), None)
        if edge is None:
            raise CanonicalEventError(f"地点「{src}」与「{dst}」不相邻", "not_adjacent")
        if dst == src:
            raise CanonicalEventError("移动目标不能等于当前位置", "schema")
        duration = _int(payload.get("duration"), 1, 1440, "duration")
        if duration != int(edge["cost"]):
            raise CanonicalEventError(f"移动耗时必须等于路程耗时 {edge['cost']}", "duration_mismatch")
        p = {"characterId": cid, "characterName": _short_text(payload.get("characterName") or ch["name"], 80, "characterName"), "from": src, "to": dst, "duration": duration, "action": _short_text(payload.get("action") or f"前往{world['locations'][dst]['name']}", 400, "action"), "tickId": payload.get("tickId")}
    elif etype == "character.acted":
        cid = _require_character(world, payload.get("characterId"), "characterId")
        intent = payload.get("intent")
        if intent not in ("speak", "act", "observe", "retreat", "end", "move"):
            raise CanonicalEventError("intent 无效", "schema")
        action = _short_text(payload.get("action") or "", 500, "action")
        dialogue = _short_text(payload.get("dialogue") or "", 2000, "dialogue")
        if not action and not dialogue:
            raise CanonicalEventError("角色行动至少需要 action 或 dialogue", "schema")
        emotion = str(payload.get("emotion") or world["characters"][cid].get("emotion") or "calm")
        if not re.fullmatch(r"[a-z_]{1,24}", emotion):
            raise CanonicalEventError("emotion 无效", "schema")
        target = payload.get("target")
        if target is not None:
            target = str(target)[:120]
        duration = _int(payload.get("duration"), 1, 1440, "duration")
        p = {"characterId": cid, "characterName": _short_text(payload.get("characterName") or world["characters"][cid]["name"], 80, "characterName"), "intent": intent, "action": action, "dialogue": dialogue, "target": target, "emotion": emotion, "duration": duration, "tickId": payload.get("tickId"), "tags": [str(t)[:30] for t in (payload.get("tags") or []) if isinstance(t, str)][:8]}
    elif etype == "character.action_failed":
        cid = _require_character(world, payload.get("characterId"), "characterId")
        intent = payload.get("intent")
        if intent not in ("speak", "act", "observe", "retreat", "end", "move"):
            raise CanonicalEventError("intent 无效", "schema")
        duration = _int(payload.get("duration"), 1, 1440, "duration")
        p = {"characterId": cid, "characterName": _short_text(payload.get("characterName") or world["characters"][cid]["name"], 80, "characterName"), "intent": intent, "action": _short_text(payload.get("action") or "", 500, "action"), "target": str(payload.get("target") or "")[:120] or None, "reason": _short_text(payload.get("reason"), 200, "reason", allow_empty=False), "reasonCode": _short_text(payload.get("reasonCode") or "rejected", 40, "reasonCode"), "duration": duration, "tickId": payload.get("tickId")}
    elif etype == "character.emotion_changed":
        cid = _require_character(world, payload.get("characterId"), "characterId")
        emotion = str(payload.get("emotion") or "")
        if not re.fullmatch(r"[a-z_]{1,24}", emotion):
            raise CanonicalEventError("emotion 无效", "schema")
        p = {"characterId": cid, "emotion": emotion, "expression": _short_text(payload.get("expression") or "", 40, "expression")}
    elif etype == "relationship.changed":
        src = _require_character(world, payload.get("from"), "from")
        dst = _require_character(world, payload.get("to"), "to")
        if src == dst:
            raise CanonicalEventError("关系两端不能是同一角色", "schema")
        rawdims = payload.get("dimensions")
        if not isinstance(rawdims, dict) or not rawdims:
            raise CanonicalEventError("relationship.changed 需要非空 dimensions", "schema")
        dims: dict[str, float] = {}
        for k, v in rawdims.items():
            if k not in REL_DIMENSIONS:
                raise CanonicalEventError(f"未知关系维度：{k}", "schema")
            if not _finite(v) or abs(float(v)) > MAX_REL_DELTA:
                raise CanonicalEventError(f"关系变化 {k} 必须是 ±{MAX_REL_DELTA} 内的有限数", "range")
            if float(v) != 0:
                dims[k] = float(v)
        if not dims:
            raise CanonicalEventError("关系变化不能全部为 0", "schema")
        p = {"from": src, "to": dst, "dimensions": dims, "reason": _short_text(payload.get("reason") or "", 120, "reason")}
    elif etype == "faction.reputation_changed":
        fid = _id(payload.get("factionId"), "factionId")
        if fid not in world.get("factions", {}):
            raise CanonicalEventError(f"阵营「{fid}」不存在", "unknown_faction")
        delta = payload.get("delta")
        if not _finite(delta) or abs(float(delta)) > 20:
            raise CanonicalEventError("阵营声望变化必须是 ±20 内的有限数", "range")
        p = {"factionId": fid, "delta": float(delta), "reason": _short_text(payload.get("reason") or "", 120, "reason")}
    elif etype == "faction.membership_changed":
        fid = _id(payload.get("factionId"), "factionId")
        if fid not in world.get("factions", {}):
            raise CanonicalEventError(f"阵营「{fid}」不存在", "unknown_faction")
        cid = _require_character(world, payload.get("characterId"), "characterId")
        action = payload.get("action")
        if action not in ("join", "leave"):
            raise CanonicalEventError("成员关系 action 必须是 join/leave", "schema")
        p = {"factionId": fid, "characterId": cid, "action": action}
    elif etype == "plot.changed":
        raw_plots = world.get("plots", {})
        pid = _id(payload.get("plotId"), "plotId")
        existing = raw_plots.get(pid)
        title = _short_text(payload.get("title") or (existing or {}).get("title") or "", 120, "title")
        kind = payload.get("kind") or (existing or {}).get("kind") or "main"
        if kind not in ("main", "side", "random"):
            raise CanonicalEventError("剧情类型必须是 main/side/random", "schema")
        status = payload.get("status") or (existing or {}).get("status") or "open"
        if status not in PLOT_STATUSES:
            raise CanonicalEventError("剧情状态无效", "schema")
        if existing:
            old = existing.get("status") or "open"
            if status not in PLOT_TRANSITIONS.get(old, {old}):
                raise CanonicalEventError(f"剧情状态不能从 {old} 变为 {status}", "plot_transition")
        elif status == "resolved" or status == "failed":
            raise CanonicalEventError("新剧情线程不能直接以终态创建", "plot_transition")
        if not existing and not title:
            raise CanonicalEventError("新剧情线程需要 title", "schema")
        progress_delta = payload.get("progressDelta", 0)
        if not _finite(progress_delta) or abs(float(progress_delta)) > 40:
            raise CanonicalEventError("progressDelta 必须在 ±40 内", "range")
        priority = payload.get("priority")
        if priority is not None and not (isinstance(priority, int) and not isinstance(priority, bool) and 0 <= priority <= 100):
            raise CanonicalEventError("priority 必须是 0..100 整数", "range")
        p = {"plotId": pid, "title": title, "kind": kind, "status": status, "progressDelta": int(progress_delta) if float(progress_delta).is_integer() else float(progress_delta), "priority": priority, "note": _short_text(payload.get("note") or "", 400, "note")}
    elif etype == "schedule.fired":
        sched = next((s for s in world.get("schedules", []) if s.get("id") == payload.get("scheduleId")), None)
        if sched is None:
            raise CanonicalEventError("日程不存在", "unknown_schedule")
        if sched.get("status") != "pending":
            raise CanonicalEventError("日程已被触发", "schedule_consumed")
        if int(sched.get("dueTick", 0)) > int(world.get("tick", 0)):
            raise CanonicalEventError("日程尚未到触发刻", "schedule_not_due")
        p = {"scheduleId": sched["id"], "kind": sched["kind"]}
    elif etype == "schedule.created":
        sid = _id(payload.get("scheduleId"), "scheduleId")
        if any(s.get("id") == sid for s in world.get("schedules", [])):
            raise CanonicalEventError("日程 ID 已存在", "duplicate_schedule")
        due = _int(payload.get("dueTick"), int(world["tick"]), int(world["tick"]) + 1000000, "dueTick")
        kind = payload.get("kind")
        if kind not in ("environment", "plot"):
            raise CanonicalEventError("日程类型仅支持 environment/plot", "schema")
        raw_payload = payload.get("payload")
        if raw_payload is not None and not isinstance(raw_payload, dict):
            raise CanonicalEventError("日程 payload 必须是对象", "schema")
        p = {"scheduleId": sid, "dueTick": due, "kind": kind, "payload": _validate_schedule_payload(kind, raw_payload or {})}
    elif etype == "world.environment_changed":
        changed = payload.get("changes")
        if not isinstance(changed, dict) or not changed:
            raise CanonicalEventError("需要非空 changes", "schema")
        clean: dict[str, str] = {}
        for k, v in changed.items():
            if k not in ENVIRONMENT_FIELDS:
                raise CanonicalEventError(f"未知环境字段：{k}", "schema")
            s = _short_text(v, ENVIRONMENT_FIELDS[k], f"environment.{k}")
            if k == "label" and not s:
                raise CanonicalEventError("环境 label 不能为空", "schema")
            clean[k] = s
        p = {"changes": clean, "reason": _short_text(payload.get("reason") or "", 120, "reason")}
    elif etype == "director.intervention":
        kind = payload.get("kind")
        if kind not in DIRECTOR_KINDS:
            raise CanonicalEventError("导演干预类型仅支持 environment/plot", "schema")
        # Audit event only records intent; concrete state changes must arrive as separately validated
        # world.environment_changed / plot.changed events. The audit itself grants no write authority.
        p = {"directorId": _short_text(payload.get("directorId") or "director", 60, "directorId") or "director", "kind": kind, "summary": _short_text(payload.get("summary") or "", 300, "summary"), "tickId": payload.get("tickId")}
    elif etype == "narrative.committed":
        text = _short_text(payload.get("text"), 8000, "text", allow_empty=False)
        p = {"tickId": str(payload.get("tickId") or ""), "beatId": _short_text(payload.get("beatId") or "", 80, "beatId") or None, "text": text, "actorId": str(payload.get("actorId") or "narrator")[:80], "actorName": _short_text(payload.get("actorName") or "旁白", 80, "actorName"), "emotion": str(payload.get("emotion") or "")[:24], "expression": str(payload.get("expression") or "")[:40], "facts": [str(x)[:80] for x in (payload.get("facts") or []) if isinstance(x, str)][:30], "beats": [str(x)[:80] for x in (payload.get("beats") or []) if isinstance(x, str)][:30]}
        p["fallback"] = bool(payload.get("fallback", False))
        prov_in = payload.get("provenance")
        if isinstance(prov_in, dict):
            p["provenance"] = {str(k)[:40]: str(v)[:160] for k, v in list(prov_in.items())[:20] if isinstance(v, (str, int, float, bool))}
        selection = payload.get("directorSelection")
        if isinstance(selection, dict) and selection.get("source") in ("director", "fallback"):
            selected_ids = [str(x)[:80] for x in (selection.get("actorIds") or []) if isinstance(x, str)][:128]
            selected_at = selection.get("at")
            p["directorSelection"] = {
                "source": selection["source"], "actorIds": selected_ids,
                "summary": _short_text(selection.get("summary") or "", 300, "directorSelection.summary"),
                "at": float(selected_at) if _finite(selected_at) else None,
            }
    elif etype in ("player.action", "scene.open"):
        # Presentation/transcript events; no direct world-state mutation. Narrator/player text is not authority over facts.
        p = copy.deepcopy(payload)
    elif etype in ("runtime.paused", "runtime.resumed", "runtime.interrupted", "runtime.notice", "runtime.error"):
        # Runtime audit events are canonical for replay/SSE but never mutate WorldState.
        p = {"reason": _short_text(payload.get("reason") or payload.get("code") or "", 80, "reason"), "by": _short_text(payload.get("by") or payload.get("actorId") or "", 60, "by"), "message": _short_text(payload.get("message") or "", 800, "message")}
    else:
        raise CanonicalEventError(f"未知正典事件类型：{etype}", "unknown_type")

    ev["type"] = etype
    ev["payload"] = p
    ev["eventVersion"] = EVENT_SCHEMA_VERSION
    return ev


def _validate_schedule_payload(kind: str, raw: dict[str, Any]) -> dict[str, Any]:
    if kind == "environment":
        clean: dict[str, str] = {}
        for k, v in raw.items():
            if k not in ENVIRONMENT_FIELDS:
                raise CanonicalEventError(f"日程环境字段未知：{k}", "schema")
            s = _short_text(v, ENVIRONMENT_FIELDS[k], f"environment.{k}")
            if k == "label" and not s:
                raise CanonicalEventError("环境 label 不能为空", "schema")
            clean[k] = s
        if not clean:
            raise CanonicalEventError("环境日程 payload 不能为空", "schema")
        return clean
    # plot schedule payload contains a bounded plot change
    p: dict[str, Any] = {"plotId": _id(raw.get("plotId"), "plotId"), "title": _short_text(raw.get("title") or "", 120, "title"), "kind": raw.get("kind") or "random", "status": raw.get("status") or "active", "progressDelta": 0, "priority": None, "note": _short_text(raw.get("note") or "", 200, "note")}
    if p["kind"] not in ("main", "side", "random"):
        raise CanonicalEventError("日程剧情 kind 无效", "schema")
    if p["status"] not in PLOT_STATUSES or p["status"] in ("resolved", "failed"):
        raise CanonicalEventError("日程只能打开/推进未终结剧情", "schema")
    return p


def _apply_inplace(state: dict[str, Any], event: dict[str, Any]) -> None:
    etype = event["type"]
    p = event["payload"]
    if etype == "time.advanced":
        state["tick"] = int(p["tick"])
        state["metrics"]["ticks"] = int(state["metrics"].get("ticks", 0)) + 1
        if p.get("rngStateAfter"):
            state["rngState"] = p["rngStateAfter"]
    elif etype == "character.moved":
        ch = state["characters"][p["characterId"]]
        ch["location"] = p["to"]
        ch["lastAction"] = p["action"]
        ch["busyUntilTick"] = max(int(ch.get("busyUntilTick") or 0), int(state["tick"]) + int(p["duration"]))
        ch["updatedSeq"] = int(event.get("seq") or ch.get("updatedSeq") or 0)
    elif etype == "character.acted":
        ch = state["characters"][p["characterId"]]
        ch["lastAction"] = (p["action"] or p["dialogue"] or p["intent"])[:500]
        ch["emotion"] = p["emotion"]
        ch["busyUntilTick"] = max(int(ch.get("busyUntilTick") or 0), int(state["tick"]) + int(p["duration"]))
        ch["updatedSeq"] = int(event.get("seq") or ch.get("updatedSeq") or 0)
        state["metrics"]["beats"] = int(state["metrics"].get("beats", 0)) + 1
    elif etype == "character.action_failed":
        ch = state["characters"][p["characterId"]]
        ch["lastAction"] = f"未能完成：{p['action'] or p['intent']}（{p['reason']}）"[:500]
        ch["busyUntilTick"] = max(int(ch.get("busyUntilTick") or 0), int(state["tick"]) + int(p["duration"]))
        ch["updatedSeq"] = int(event.get("seq") or ch.get("updatedSeq") or 0)
        state["metrics"]["rejectedProposals"] = int(state["metrics"].get("rejectedProposals", 0)) + 1
    elif etype == "character.emotion_changed":
        ch = state["characters"][p["characterId"]]
        ch["emotion"] = p["emotion"]
        ch["expression"] = p["expression"]
        ch["updatedSeq"] = int(event.get("seq") or ch.get("updatedSeq") or 0)
    elif etype == "relationship.changed":
        key = f"{p['from']}->{p['to']}"
        rel = state["relationships"].setdefault(key, {"from": p["from"], "to": p["to"], "affinity": 0.0, "trust": 0.0, "tension": 0.0, "respect": 0.0, "updatedSeq": 0})
        for d, delta in p["dimensions"].items():
            val = max(REL_LIMITS[0], min(REL_LIMITS[1], float(rel.get(d, 0.0)) + float(delta)))
            rel[d] = round(val, 6)
        rel["updatedSeq"] = int(event.get("seq") or rel.get("updatedSeq") or 0)
    elif etype == "faction.reputation_changed":
        fac = state["factions"][p["factionId"]]
        fac["reputation"] = round(max(-100.0, min(100.0, float(fac.get("reputation", 0.0)) + float(p["delta"]))), 6)
    elif etype == "faction.membership_changed":
        fac = state["factions"][p["factionId"]]
        members = set(fac.get("members") or [])
        if p["action"] == "join":
            members.add(p["characterId"])
            chf = set(state["characters"][p["characterId"]].get("factions") or [])
            chf.add(p["factionId"])
            state["characters"][p["characterId"]]["factions"] = sorted(chf)
        else:
            members.discard(p["characterId"])
            chf = set(state["characters"][p["characterId"]].get("factions") or [])
            chf.discard(p["factionId"])
            state["characters"][p["characterId"]]["factions"] = sorted(chf)
        fac["members"] = sorted(members)
    elif etype == "plot.changed":
        plots = state["plots"]
        cur = plots.get(p["plotId"])
        if cur is None:
            cur = {"id": p["plotId"], "title": p["title"], "kind": p["kind"], "status": "open", "priority": 50, "progress": 0, "note": ""}
            plots[p["plotId"]] = cur
        elif p.get("title"):
            cur["title"] = p["title"]
        cur["kind"] = p["kind"]
        cur["status"] = p["status"]
        if p.get("priority") is not None:
            cur["priority"] = p["priority"]
        cur["progress"] = round(max(0.0, min(100.0, float(cur.get("progress", 0)) + float(p.get("progressDelta") or 0))), 6)
        if p.get("note"):
            cur["note"] = p["note"]
    elif etype == "schedule.fired":
        sched = next((s for s in state["schedules"] if s["id"] == p["scheduleId"]), None)
        if sched is not None:
            sched["status"] = "fired"
            sched["firedSeq"] = int(event.get("seq") or 0)
    elif etype == "schedule.created":
        state["schedules"].append({"id": p["scheduleId"], "dueTick": p["dueTick"], "kind": p["kind"], "payload": copy.deepcopy(p["payload"]), "status": "pending", "createdSeq": int(event.get("seq") or 0)})
        state["schedules"].sort(key=lambda s: (s["dueTick"], s["id"]))
    elif etype == "world.environment_changed":
        state["environment"].update(p["changes"])
    elif etype == "director.intervention":
        state["metrics"]["directorInterventions"] = int(state["metrics"].get("directorInterventions", 0)) + 1
    elif etype == "narrative.committed":
        state["metrics"]["beats"] = int(state["metrics"].get("beats", 0)) + 0  # presentation does not change simulation counters
    # player.action / scene.open / narrative.committed: canonical content only, never world state authority.
    # State version is owned by the transaction/replay wrapper, not by individual events.


def apply_event(world: dict[str, Any], event: Any) -> dict[str, Any]:
    """Pure reducer: returns a new world state with one canonical event applied."""
    out = copy.deepcopy(world)
    ev = validate_event(event, world)
    ev["seq"] = int(event.get("seq") or 0) if isinstance(event, dict) else 0
    _apply_inplace(out, ev)
    sv = event.get("stateVersion") if isinstance(event, dict) else None
    if isinstance(sv, int) and sv > int(out.get("version", 0)):
        out["version"] = sv
    out["history"] = []
    return out


def apply_batch(world: dict[str, Any], events: list[dict[str, Any]], *, state_version: int | None = None) -> dict[str, Any]:
    """Validate + reduce a complete tick batch. Version advances once per committed batch."""
    out = copy.deepcopy(world)
    base = int(world.get("version", 0))
    target = base + 1 if state_version is None else int(state_version)
    if target != base + 1:
        raise CanonicalEventError(f"状态版本必须从 {base} 原子递增到 {base+1}", "version")
    for idx, raw in enumerate(events):
        ev = validate_event(raw, out)
        ev["seq"] = int(raw.get("seq") or (idx + 1))
        _apply_inplace(out, ev)
    out["version"] = target
    return out


def rebuild_world(snapshot: dict[str, Any], events: list[dict[str, Any]], *, partial_last: bool = False) -> dict[str, Any]:
    """Projection from a snapshot + later canonical events grouped by stateVersion; pure and deterministic.

    partial_last=True is used only for read-only projection at a seq inside an uncommitted batch: those events are reduced
    for display but the world version is not advanced until the whole atomic batch is present.
    """
    world = copy.deepcopy(snapshot)
    base = int(world.get("version", 0))
    groups: list[tuple[int, list[dict[str, Any]]]] = []
    for ev in events:
        sv = int(ev.get("stateVersion") or 0)
        if sv <= base:
            continue
        if not groups or groups[-1][0] != sv:
            groups.append((sv, []))
        groups[-1][1].append(ev)
    for gi, (sv, evs) in enumerate(groups):
        if sv != int(world["version"]) + 1:
            raise CanonicalEventError(f"事件版本跳跃：期望 {int(world['version'])+1}，得到 {sv}", "version_gap")
        for ev in evs:
            normalized = validate_event(ev, world)
            normalized["seq"] = int(ev.get("seq") or 0)
            normalized["stateVersion"] = sv
            _apply_inplace(world, normalized)
        if partial_last and gi == len(groups) - 1:
            break
        world["version"] = sv
    return world


def public_world(world: dict[str, Any]) -> dict[str, Any]:
    """Projection for API/tests: drop no secrets (world has none) but keep stable key order."""
    return copy.deepcopy(world)


def world_clock_label(world: dict[str, Any]) -> str:
    clock = world.get("clock") or {}
    try:
        minutes = int(clock.get("startTick") or 0) * int(clock.get("tickMinutes") or 10) + int(world.get("tick") or 0) * int(clock.get("tickMinutes") or 10)
        start = str(clock.get("startLabel") or "").strip()
        if not start:
            return f"第{int(world.get('tick') or 0)}刻"
        m = re.match(r"第(\d+)日\s+(\d{1,2}):(\d{2})", start)
        if m:
            day, hh, mm = int(m.group(1)), int(m.group(2)), int(m.group(3))
            total = hh * 60 + mm + (int(world.get("tick") or 0) - int(clock.get("startTick") or 0)) * int(clock.get("tickMinutes") or 10)
            day += total // 1440
            rem = total % 1440
            return f"第{day}日 {rem // 60:02d}:{rem % 60:02d}"
        return f"{start} +{int(world.get('tick') or 0)}刻"
    except Exception:
        return f"第{world.get('tick', 0)}刻"
