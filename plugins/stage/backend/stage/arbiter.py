"""Deterministic Arbiter: plan-on-consistent-snapshot, settle proposals with conflict/dependency rules, emit canonical events.

The arbiter never calls a model. All proposals are normalized against the same base WorldState before any settlement result exists.
Settlement order is deterministic: priority -> initiative -> speed -> seeded tie -> proposalId.
Only validated domain events are returned; step outcomes are applied to a private copy solely to know resulting facts
(positions, presence, busy-until) so later proposals in the same batch can be checked against them. Model inputs are never re-read.
"""
from __future__ import annotations

import copy
from typing import Any

from .rules import (
    INTENT_PRIORITY, ProposalError, director_events, normalize_proposal, relationship_rule_events, target_character_id,
)
from .world import CanonicalEventError, apply_event, draw_random, validate_event


class StaleProposalError(ValueError):
    def __init__(self, message: str, code: str = "stale_world"):
        super().__init__(message)
        self.message = message
        self.code = code


def _char_name(world: dict[str, Any], cid: str) -> str:
    return str((world.get("characters") or {}).get(cid, {}).get("name") or cid)


def _apply(working: dict[str, Any], event: dict[str, Any]) -> dict[str, Any]:
    """Validate + reduce one event into working copy (raises if invalid)."""
    ev = validate_event(event, working)
    return apply_event(working, ev)


def _failure(world: dict[str, Any], n: dict[str, Any], tick_id: str, reason: str, code: str, duration: int = 1) -> dict[str, Any]:
    tick = int(world.get("tick") or 0)
    return {
        "type": "character.action_failed", "actorId": n["actorId"], "worldTick": tick,
        "causationId": f"{tick_id}:proposal:{n['proposalId']}", "correlationId": n["proposalId"], "visibility": "public",
        "payload": {"characterId": n["actorId"], "characterName": _char_name(world, n["actorId"]), "intent": n["intent"], "action": n["action"], "target": n.get("target"), "reason": reason[:200], "reasonCode": code[:40], "duration": max(1, int(duration)), "tickId": tick_id},
    }


def settle_actions(world: dict[str, Any], proposals: list[dict[str, Any]], tick_id: str) -> dict[str, Any]:
    """Pure deterministic settlement. Returns {events, world, rngState, accepted, rejected}. Does not bump state version."""
    base_version = int(world.get("version", 0))
    tick = int(world.get("tick") or 0)
    working = copy.deepcopy(world)
    events: list[dict[str, Any]] = []
    diagnostics: list[dict[str, Any]] = []
    rng_state = str(world.get("rngState") or "0000000000000000")
    raw_sorted = sorted((p for p in proposals if isinstance(p, dict)), key=lambda p: str(p.get("proposalId") or ""))

    normalized: list[dict[str, Any]] = []
    directors: list[dict[str, Any]] = []
    rejected: list[dict[str, Any]] = []
    for raw in raw_sorted:
        pid = str(raw.get("proposalId") or "")
        actor = str(raw.get("actorId") or "")
        base = raw.get("baseVersion")
        if base != base_version:
            rejected.append({"proposalId": pid, "actorId": actor, "code": "stale_world", "reason": f"提议基于版本 {base}，当前为 {base_version}"})
            continue
        if raw.get("tickId") not in (None, tick_id):
            rejected.append({"proposalId": pid, "actorId": actor, "code": "stale_tick", "reason": "提议属于其他 tickId"})
            continue
        if raw.get("tick") is not None and raw.get("tick") != tick:
            rejected.append({"proposalId": pid, "actorId": actor, "code": "stale_tick", "reason": f"提议基于第 {raw.get('tick')} 刻，当前为第 {tick} 刻"})
            continue
        try:
            n = normalize_proposal(raw, world)
        except ProposalError as exc:
            rejected.append({"proposalId": pid, "actorId": actor, "code": exc.code, "reason": exc.message})
            continue
        if n["kind"] == "director.intervention":
            directors.append(n)
        else:
            normalized.append(n)

    # One active proposal per actor per tick: keep the more urgent, then lexicographically smaller id. Others are diagnostics only.
    by_actor: dict[str, list[dict[str, Any]]] = {}
    for n in normalized:
        by_actor.setdefault(n["actorId"], []).append(n)
    chosen: list[dict[str, Any]] = []
    for actor in sorted(by_actor):
        lst = sorted(by_actor[actor], key=lambda n: (-int(n["priority"]), n["proposalId"]))
        chosen.append(lst[0])
        for loser in lst[1:]:
            rejected.append({"proposalId": loser["proposalId"], "actorId": actor, "code": "duplicate_actor", "reason": "同一角色一拍只能提交一个行动"})

    # Plan-time conflict graph computed entirely from the base WorldState (before any settlement output exists).
    blockers_by_mover: dict[str, list[str]] = {}
    mover_actors = {n["actorId"] for n in chosen if n["intent"] == "move"}
    for n in chosen:
        if n["intent"] != "act" or "block_move" not in (n.get("tags") or []):
            continue
        target = target_character_id(world, n.get("target"))
        if not target or target == n["actorId"] or target not in mover_actors:
            continue
        actor_loc = world["characters"][n["actorId"]].get("location")
        target_loc = world["characters"][target].get("location")
        if actor_loc == target_loc:
            blockers_by_mover.setdefault(target, []).append(n["proposalId"])

    # Seeded tie-breaking keys are drawn in proposalId order so input list order never changes the outcome.
    tie_keys: dict[str, float] = {}
    for n in sorted(chosen, key=lambda x: x["proposalId"]):
        val, rng_state = draw_random(rng_state)
        tie_keys[n["proposalId"]] = val

    def rank(n: dict[str, Any]):
        ch = world["characters"][n["actorId"]]
        return (-int(n["priority"]), -int(ch.get("initiative") or 0), -float(ch.get("speed") or 1.0), tie_keys[n["proposalId"]], n["proposalId"])

    ordered = sorted(chosen, key=rank)
    accepted: list[str] = []
    blocked_by: dict[str, str] = {}
    player_transcripts: list[dict[str, Any]] = []
    for n in ordered:
        if n["kind"] == "player.action":
            player_transcripts.append({"type": "player.action", "actorId": "player", "worldTick": tick, "causationId": f"{tick_id}:proposal:{n['proposalId']}", "correlationId": n["proposalId"], "visibility": "public", "payload": {"content": n["dialogue"] or n["action"], "intent": n["intent"], "target": n.get("target"), "interject": bool(n.get("interject", False)), "playerName": _char_name(world, "player")}})
    # Transcript events are presentation facts only; emit them before physical settlement so UI/players see accepted input at this tick.
    for ev in player_transcripts:
        events.append(ev)
    player_pid = {n["actorId"] + ":" + n["proposalId"] for n in ordered if n["kind"] == "player.action"}
    for n in ordered:
        accepted.append(n["proposalId"])
        actor_id = n["actorId"]
        actor = working["characters"].get(actor_id)
        if actor is None:
            rejected.append({"proposalId": n["proposalId"], "actorId": actor_id, "code": "unknown_actor", "reason": "角色不存在"})
            accepted.pop()
            continue
        # An eligible actor must not already be busy in the current world.
        if int(actor.get("busyUntilTick") or 0) > int(working["tick"]):
            ev = _failure(working, n, tick_id, f"角色「{actor['name']}」尚在行动冷却/忙碌中", "actor_busy")
            working = _apply(working, ev); events.append(ev)
            continue
        intent = n["intent"]
        if intent == "move":
            target = n.get("target")
            locs = working.get("locations") or {}
            cur_loc = actor.get("location")
            edge = next((e for e in locs.get(cur_loc, {}).get("adjacent") or [] if e.get("to") == target), None) if target in locs else None
            if not isinstance(target, str) or not target:
                ev = _failure(working, n, tick_id, "移动需要明确的目的地点", "missing_target")
                working = _apply(working, ev); events.append(ev); continue
            if target not in locs:
                ev = _failure(working, n, tick_id, f"目的地点「{target}」不存在", "unknown_location")
                working = _apply(working, ev); events.append(ev); continue
            if target == cur_loc:
                ev = _failure(working, n, tick_id, "目的地点就是当前位置", "same_location")
                working = _apply(working, ev); events.append(ev); continue
            if edge is None:
                ev = _failure(working, n, tick_id, f"「{locs[cur_loc]['name']}」与「{locs[target]['name']}」不相邻，不能一步到达", "not_adjacent")
                working = _apply(working, ev); events.append(ev); continue
            if actor_id in blocked_by:
                blocker = blocked_by[actor_id]
                reason = f"被「{_char_name(working, blocker)}」阻止，未能离开「{locs[cur_loc]['name']}」"
                ev = _failure(working, n, tick_id, reason, f"blocked_by:{blocker}", duration=1)
                working = _apply(working, ev); events.append(ev); continue
            ev = {"type": "character.moved", "actorId": actor_id, "worldTick": int(working["tick"]), "causationId": f"{tick_id}:proposal:{n['proposalId']}", "correlationId": n["proposalId"], "visibility": "public", "payload": {"characterId": actor_id, "characterName": actor["name"], "from": cur_loc, "to": target, "duration": int(edge["cost"]), "action": n["action"] or f"前往{locs[target]['name']}", "tickId": tick_id}}
            working = _apply(working, ev); events.append(ev); continue

        # Targeted non-move interactions: a character target must be present at the same location *at resolution*.
        target_id = target_character_id(working, n.get("target"))
        target_name = _char_name(working, target_id) if target_id else str(n.get("target") or "")
        if target_id and target_id != actor_id:
            if working["characters"][target_id].get("location") != actor.get("location"):
                ev = _failure(working, n, tick_id, f"目标「{target_name}」不在同一地点", "target_absent", duration=max(1, int(n["duration"])))
                working = _apply(working, ev); events.append(ev); continue
        if target_id == actor_id:
            target_id = None
            target_name = actor["name"]
        ev = {"type": "character.acted", "actorId": actor_id, "worldTick": int(working["tick"]), "causationId": f"{tick_id}:proposal:{n['proposalId']}", "correlationId": n["proposalId"], "visibility": "public", "payload": {"characterId": actor_id, "characterName": actor["name"], "intent": intent, "action": n["action"], "dialogue": n["dialogue"], "target": n.get("target"), "emotion": n["emotion"], "duration": int(n["duration"]), "tickId": tick_id, "tags": list(n.get("tags") or [])}}
        working = _apply(working, ev); events.append(ev)
        # A successful block_move action prevents the target's still-pending move later in this same tick.
        if intent == "act" and "block_move" in (n.get("tags") or []) and target_id and target_id in blockers_by_mover and actor_id in [p for pid in blockers_by_mover[target_id] for p in [next((x["actorId"] for x in chosen if x["proposalId"] == pid), "")]]:
            blocked_by.setdefault(target_id, actor_id)
        for rel_ev in relationship_rule_events(n, working, target_id=target_id, tick_id=tick_id, tick=int(working["tick"])):
            working = _apply(working, rel_ev); events.append(rel_ev)

    # Director interventions are independent of physical initiative and are validated against the post-action snapshot.
    for d in sorted(directors, key=lambda x: x["proposalId"]):
        try:
            devs = director_events(d, working)
        except ProposalError as exc:
            rejected.append({"proposalId": d["proposalId"], "actorId": d["actorId"], "code": exc.code, "reason": exc.message})
            continue
        ok = True
        for ev in devs:
            try:
                working = _apply(working, ev)
            except (CanonicalEventError, ProposalError) as exc:
                rejected.append({"proposalId": d["proposalId"], "actorId": d["actorId"], "code": getattr(exc, "code", "director_rejected"), "reason": getattr(exc, "message", str(exc))})
                ok = False
                break
            events.append(ev)
        if ok:
            accepted.append(d["proposalId"])

    working["rngState"] = rng_state
    diagnostics = rejected
    return {"events": events, "world": working, "rngState": rng_state, "accepted": accepted, "rejected": diagnostics}
