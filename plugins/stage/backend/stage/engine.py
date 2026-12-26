"""SimulationEngine: compose scheduler + arbiter + reducer into a single deterministic tick settlement and store commit."""
from __future__ import annotations

import copy
import hashlib
import json
from dataclasses import dataclass
from typing import Any

from .arbiter import StaleProposalError, settle_actions
from .scheduler import WorldTickScheduler
from .store import StageStore, StageTickError
from .world import CanonicalEventError, apply_event, rebuild_world, validate_event


@dataclass
class Settlement:
    tick_id: str
    base_version: int
    events: list[dict[str, Any]]
    world: dict[str, Any]
    rng_state: str
    accepted: list[str]
    rejected: list[dict[str, Any]]
    due_schedules: list[str]

    def to_dict(self) -> dict[str, Any]:
        return {"tickId": self.tick_id, "baseVersion": self.base_version, "stateVersion": int(self.world.get("version", 0)), "events": self.events, "world": self.world, "rngState": self.rng_state, "accepted": self.accepted, "rejected": self.rejected, "dueSchedules": self.due_schedules}


def input_digest(world: dict[str, Any], tick_id: str, proposals: list[dict[str, Any]]) -> str:
    canonical = sorted(({"proposalId": p.get("proposalId"), "actorId": p.get("actorId"), "kind": p.get("kind"), "baseVersion": p.get("baseVersion"), "tickId": p.get("tickId"), "intent": p.get("intent"), "action": p.get("action"), "dialogue": p.get("dialogue"), "target": p.get("target"), "priority": p.get("priority"), "duration": p.get("duration"), "tags": p.get("tags")} for p in proposals if isinstance(p, dict)), key=lambda x: str(x.get("proposalId") or ""))
    # Version is intentionally excluded: a retry after the response was lost reloads the (now committed) world snapshot,
    # and the same tickId + normalized proposals must still hash identically for idempotent replay.
    raw = json.dumps({"tickId": tick_id, "proposals": canonical}, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


class SimulationEngine:
    """Pure planning-to-canonical settlement. Store classmethods provide optimistic transactional commit and recovery."""

    @staticmethod
    def settle_tick(world: dict[str, Any], proposals: list[dict[str, Any]], tick_id: str, *, advance_clock: bool = True) -> Settlement:
        if not isinstance(tick_id, str) or not tick_id.strip():
            raise StaleProposalError("tickId 不能为空", "schema")
        base_version = int(world.get("version", 0))
        tick = int(world.get("tick") or 0)
        # Version fence before doing any work: a single stale proposal invalidates this planning batch rather than being silently executed.
        for raw in proposals:
            if not isinstance(raw, dict):
                raise StaleProposalError("提议必须是对象", "schema")
            if raw.get("baseVersion") != base_version:
                raise StaleProposalError(f"提议 {raw.get('proposalId')} 基于版本 {raw.get('baseVersion')}，当前世界版本为 {base_version}", "stale_world")
            if raw.get("tickId") not in (None, tick_id):
                raise StaleProposalError(f"提议 {raw.get('proposalId')} 属于其他 tickId", "stale_tick")
            if raw.get("tick") is not None and raw.get("tick") != tick:
                raise StaleProposalError(f"提议 {raw.get('proposalId')} 基于第 {raw.get('tick')} 刻，当前为第 {tick} 刻", "stale_tick")
        working = copy.deepcopy(world)
        events: list[dict[str, Any]] = []
        fired: list[str] = []
        # Schedules already due at the current tick fire deterministically before actor actions.
        for raw_ev in WorldTickScheduler.fire_due(working, tick_id):
            ev = validate_event(raw_ev, working)
            working = apply_event(working, ev)
            events.append(ev)
            if ev["type"] == "schedule.fired":
                fired.append(ev["payload"]["scheduleId"])
        result = settle_actions(working, proposals, tick_id)
        events.extend(result["events"])
        working = result["world"]
        rng_state = result["rngState"]
        if advance_clock:
            target = WorldTickScheduler.next_tick(working)
            advance = WorldTickScheduler.advance_events(working, target, tick_id, rng_state_after=rng_state)
            for raw_ev in advance:
                ev = validate_event(raw_ev, working)
                working = apply_event(working, ev)
                events.append(ev)
        else:
            working["rngState"] = rng_state
        working["version"] = base_version + 1
        return Settlement(tick_id=tick_id, base_version=base_version, events=events, world=working, rng_state=str(working.get("rngState") or rng_state), accepted=list(result["accepted"]), rejected=list(result["rejected"]), due_schedules=fired)

    @staticmethod
    def commit(store: StageStore, sid: str, world: dict[str, Any], proposals: list[dict[str, Any]], tick_id: str, *, advance_clock: bool = True, status: str | None = None, error: str = "") -> dict[str, Any]:
        """Full durable tick: begin_tick -> settle -> idempotent commit_world_tick. Caller serializes per-session writes."""
        digest = input_digest(world, tick_id, proposals)
        tick = store.begin_tick(sid, tick_id, base_version=int(world.get("version", 0)), input_hash=digest)
        if tick and tick.get("status") == "committed":
            if tick.get("inputHash") and tick.get("inputHash") != digest:
                raise StageTickError("同一 tickId 已用不同输入提交过，拒绝覆盖", "tick_idempotency_conflict")
            res = store.commit_world_tick(sid, tick_id, int(tick.get("baseVersion") or world.get("version", 0)), [])
            return {**res, "settlement": None, "rejected": [], "accepted": []}
        if tick and tick.get("status") == "aborted":
            raise StageTickError("该 tickId 已作废；重试请使用新的 tickId", "tick_aborted")
        try:
            settlement = SimulationEngine.settle_tick(world, proposals, tick_id, advance_clock=advance_clock)
        except Exception as exc:
            store.abort_tick(sid, tick_id, f"settle_failed:{exc}")
            raise
        try:
            res = store.commit_world_tick(sid, tick_id, int(world.get("version", 0)), settlement.events, input_hash=digest, status=status, error=error)
        except Exception as exc:
            if isinstance(exc, StageTickError) and exc.code == "stale_world":
                raise
            store.abort_tick(sid, tick_id, f"commit_failed:{exc}")
            raise
        return {**res, "settlement": settlement, "accepted": settlement.accepted, "rejected": settlement.rejected}

    @staticmethod
    def project(world_snapshot: dict[str, Any], events: list[dict[str, Any]]) -> dict[str, Any]:
        return rebuild_world(world_snapshot, events)
