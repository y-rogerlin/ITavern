"""World Tick scheduler: who may act now, when the next simulation cycle is due, and scheduled world effects."""
from __future__ import annotations

from typing import Any


class WorldTickScheduler:
    """Pure scheduling queries over a WorldState snapshot. No model calls, no mutation of input."""

    @staticmethod
    def eligible_actors(world: dict[str, Any]) -> list[str]:
        tick = int(world.get("tick") or 0)
        out = []
        for cid, ch in (world.get("characters") or {}).items():
            if ch.get("isPlayer"):
                continue
            if not ch.get("active", True):
                continue
            if int(ch.get("busyUntilTick") or 0) <= tick:
                out.append(cid)
        return sorted(out)

    @staticmethod
    def busy_actors(world: dict[str, Any]) -> list[str]:
        tick = int(world.get("tick") or 0)
        return sorted(cid for cid, ch in (world.get("characters") or {}).items() if not ch.get("isPlayer") and ch.get("active", True) and int(ch.get("busyUntilTick") or 0) > tick)

    @staticmethod
    def due_schedules(world: dict[str, Any], tick: int | None = None) -> list[dict[str, Any]]:
        now = int(world.get("tick") if tick is None else tick)
        due = [s for s in (world.get("schedules") or []) if s.get("status") == "pending" and int(s.get("dueTick") or 0) <= now]
        return sorted(due, key=lambda s: (int(s.get("dueTick") or 0), str(s.get("id") or "")))

    @staticmethod
    def next_tick(world: dict[str, Any]) -> int:
        """Earliest future tick at which any active character is free or a pending schedule is due. Always > current."""
        now = int(world.get("tick") or 0)
        candidates: list[int] = []
        for ch in (world.get("characters") or {}).values():
            if ch.get("isPlayer") or not ch.get("active", True):
                continue
            candidates.append(max(now + 1, int(ch.get("busyUntilTick") or 0)))
        for s in world.get("schedules") or []:
            if s.get("status") == "pending" and int(s.get("dueTick") or 0) > now:
                candidates.append(int(s["dueTick"]))
        return min(candidates) if candidates else now + 1

    @staticmethod
    def schedule_effect_events(world: dict[str, Any], schedule: dict[str, Any], tick_id: str) -> list[dict[str, Any]]:
        """Translate deterministic due schedule into canonical events; world tick must already equal/exceed dueTick."""
        due_tick = int(world.get("tick") or 0)
        sid = str(schedule.get("id") or "")
        kind = schedule.get("kind")
        payload = schedule.get("payload") or {}
        cause = f"{tick_id}:schedule:{sid}"
        events: list[dict[str, Any]] = [{
            "type": "schedule.fired", "actorId": "world", "worldTick": due_tick, "causationId": cause, "visibility": "system",
            "payload": {"scheduleId": sid, "kind": kind},
        }]
        if kind == "environment":
            events.append({"type": "world.environment_changed", "actorId": "world", "worldTick": due_tick, "causationId": cause, "payload": {"changes": dict(payload), "reason": f"日程：{sid}"}})
        elif kind == "plot":
            events.append({"type": "plot.changed", "actorId": "world", "worldTick": due_tick, "causationId": cause, "payload": {
                "plotId": payload.get("plotId"), "title": payload.get("title") or "", "kind": payload.get("kind") or "random",
                "status": payload.get("status") or "active", "progressDelta": 0, "priority": payload.get("priority"), "note": payload.get("note") or "",
            }})
        return events

    @staticmethod
    def advance_events(world: dict[str, Any], target_tick: int, tick_id: str, *, rng_state_after: str | None = None) -> list[dict[str, Any]]:
        """Emit the time transition event for a tick that has not been applied yet."""
        now = int(world.get("tick") or 0)
        target = int(target_tick)
        if target <= now:
            return []
        payload: dict[str, Any] = {"previousTick": now, "tick": target, "delta": target - now, "reason": "simulation"}
        if rng_state_after:
            payload["rngStateAfter"] = rng_state_after
        return [{"type": "time.advanced", "actorId": "world", "worldTick": target, "causationId": tick_id, "visibility": "system", "payload": payload}]

    @staticmethod
    def fire_due(world: dict[str, Any], tick_id: str) -> list[dict[str, Any]]:
        """Events for all schedules already due at the world's current tick (state must already be at that tick)."""
        out: list[dict[str, Any]] = []
        for schedule in WorldTickScheduler.due_schedules(world):
            out.extend(WorldTickScheduler.schedule_effect_events(world, schedule, tick_id))
        return out
