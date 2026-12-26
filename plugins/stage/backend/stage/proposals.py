"""Proposal Manager: bounded concurrent collection of untrusted model proposals with version fencing, timeouts and cancel."""
from __future__ import annotations

import asyncio
import time
from typing import Any, Awaitable, Callable

from .rules import ProposalError, normalize_proposal

RequestSpec = dict[str, Any]  # {actorId, kind?, proposalId?, call: Callable[[], Awaitable[dict]]}


async def gather_proposals(
    world: dict[str, Any],
    tick_id: str,
    requests: list[RequestSpec],
    *,
    timeout: float = 60.0,
    max_concurrent: int = 4,
    is_current: Callable[[], bool] | None = None,
    version_provider: Callable[[], int] | None = None,
    on_record: Callable[[dict[str, Any]], None] | None = None,
) -> dict[str, Any]:
    """Run proposal producers concurrently and return only fresh, structurally valid proposals.

    - requests may each perform an LLM call; they never receive/write world state.
    - baseVersion/tickId are stamped here from the planning snapshot; producers cannot forge them.
    - per-proposal timeout, global semaphore concurrency limit, optional cancellation via cancelling the gather task.
    - results written after world version changed are rejected as stale_world and never returned as accepted.
    """
    base_version = int(world.get("version", 0))
    tick = int(world.get("tick") or 0)
    sem = asyncio.Semaphore(max(1, int(max_concurrent or 1)))
    records: dict[str, dict[str, Any]] = {}
    tasks: dict[str, asyncio.Task] = {}

    def emit(rec: dict[str, Any]) -> None:
        if on_record:
            try:
                on_record(rec)
            except Exception:
                pass

    async def run_one(req: RequestSpec) -> None:
        actor = str(req.get("actorId") or "")
        kind = str(req.get("kind") or ("player.action" if actor == "player" else "character.action"))
        pid = str(req.get("proposalId") or f"prop-{tick_id}-{actor}"[:120])
        started = time.perf_counter()
        rec: dict[str, Any] = {"proposalId": pid, "actorId": actor, "tickId": tick_id, "baseVersion": base_version, "status": "pending", "reason": "", "code": "", "proposal": None}
        try:
            async with sem:
                if is_current is not None and not is_current():
                    rec.update({"status": "cancelled", "code": "not_current", "reason": "会话已不在本拍规划状态"})
                    return
                call = req.get("call")
                if not callable(call):
                    rec.update({"status": "rejected", "code": "schema", "reason": "请求缺少 call 生产者"})
                    return
                raw = await asyncio.wait_for(call(), timeout=timeout)
                # Fencing after await: world may have advanced (interject/pause/another commit) while model was thinking.
                if is_current is not None and not is_current():
                    rec.update({"status": "cancelled", "code": "not_current", "reason": "等待提议期间规划版本已失效"})
                    return
                if version_provider is not None and int(version_provider()) != base_version:
                    rec.update({"status": "stale", "code": "stale_world", "reason": f"模型返回时世界版本已从 {base_version} 变更为 {version_provider()}"})
                    return
                if raw is None or (isinstance(raw, dict) and raw.get("__skip") is True):
                    # Producers such as the director may deliberately choose "no intervention"; this is not an error.
                    rec.update({"status": "skipped", "code": "noop", "reason": "本次不提议"})
                    return
                if not isinstance(raw, dict):
                    rec.update({"status": "rejected", "code": "schema", "reason": "模型提议不是 JSON 对象"})
                    return
                envelope = dict(raw)
                # Only designated envelope fields are stamped; kind/actor are enforced from the request to prevent spoofing.
                envelope.update({"proposalId": pid, "actorId": actor, "kind": kind, "baseVersion": base_version, "tickId": tick_id, "tick": tick})
                try:
                    normalized = normalize_proposal(envelope, world)
                except ProposalError as exc:
                    rec.update({"status": "rejected", "code": exc.code, "reason": exc.message, "proposal": raw})
                    return
                rec.update({"status": "accepted", "proposal": normalized})
        except asyncio.TimeoutError:
            rec.update({"status": "expired", "code": "timeout", "reason": f"提议超过 {timeout:g}s 超时，已取消"})
        except asyncio.CancelledError:
            rec.update({"status": "cancelled", "code": "cancelled", "reason": "提议被取消"})
            raise
        except Exception as exc:
            rec.update({"status": "rejected", "code": "model_error", "reason": f"模型提议失败：{exc}"[:300]})
        finally:
            rec["latencyMs"] = int((time.perf_counter() - started) * 1000)
            records[pid] = rec
            emit(rec)

    for req in requests:
        actor = str(req.get("actorId") or "")
        pid = str(req.get("proposalId") or f"prop-{tick_id}-{actor}"[:120])
        if pid in tasks:
            # Duplicate producer id: keep first, record a rejection for the duplicate without launching.
            rec = {"proposalId": f"{pid}-dup", "actorId": actor, "tickId": tick_id, "baseVersion": base_version, "status": "rejected", "code": "duplicate_id", "reason": "重复的 proposalId", "proposal": None}
            records[rec["proposalId"]] = rec
            emit(rec)
            continue
        tasks[pid] = asyncio.create_task(run_one(req), name=f"proposal-{pid}")

    cancelled_outer = False
    try:
        await asyncio.gather(*tasks.values())
    except asyncio.CancelledError:
        cancelled_outer = True
        for t in tasks.values():
            if not t.done():
                t.cancel()
        await asyncio.gather(*tasks.values(), return_exceptions=True)
    for pid, rec in list(records.items()):
        if rec["status"] == "pending":
            rec.update({"status": "cancelled", "code": "cancelled", "reason": "提议在完成前被取消"})
    if cancelled_outer:
        raise asyncio.CancelledError()

    ordered = [records[pid] for pid in sorted(records)]
    accepted = [r["proposal"] for r in ordered if r["status"] == "accepted" and r["proposal"] is not None]
    rejected = [{"proposalId": r["proposalId"], "actorId": r["actorId"], "code": r["code"], "status": r["status"], "reason": r["reason"]} for r in ordered if r["status"] != "accepted"]
    return {"tickId": tick_id, "baseVersion": base_version, "tick": tick, "accepted": accepted, "rejected": rejected, "records": ordered}
