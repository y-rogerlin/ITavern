"""World-show runtime (phase 2.5): multi-character parallel proposals, director, narrator-over-committed-facts, budgets."""
from __future__ import annotations

import asyncio
import copy
import hashlib
import json
import math
import re
import time
from typing import Any, Callable

from ..database.connection import new_id, now_iso
from .arbiter import StaleProposalError
from .cast import plain_story_text
from .contracts import EMOTIONS, PACING_PHASES, PROTOCOL_VERSION, ROLE_MARKER, clean_narration, deep_merge, normalize_pacing_patch, normalize_stage_config, public_config
from .engine import SimulationEngine, input_digest
from .gateway import ModelGateway, StageModelError, normalize_usage
from .memory import StageMemoryService
from .proposals import gather_proposals
from .rules import INTENT_PRIORITY, ProposalError, normalize_proposal, target_character_id
from .scheduler import WorldTickScheduler
from .store import StageStore, StageTickError
from .world import initial_world, world_clock_label

PROMPT_VERSION_CHARACTER = "show.character.v2"
PROMPT_VERSION_DIRECTOR = "show.director.v3"
PROMPT_VERSION_NARRATOR = "show.narrator.v3"
PROPOSAL_SCHEMA_VERSION = "proposal.v1"
SHOW_ENGINE_VERSION = "show-runtime.v2"
MAX_PLAYER_ACTION = 4000

_DEFER_QUESTION_MARKERS = ("你想怎么做", "你想怎么", "你想去哪", "你想做什么", "你打算怎么做", "你打算做什么", "你要怎么做", "要我怎么做", "需要我做什么", "需要我帮你", "要不要我", "可以吗？", "请告诉我你想", "告诉我你想怎么做")


def _finite_number(value: Any) -> float | None:
    if isinstance(value, bool):
        return None
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if math.isfinite(number) else None


def _new_pacing(tick_interval_seconds: float, tick_minutes: int) -> dict[str, Any]:
    return {
        "auto": False,
        "indefinite": False,
        "tickIntervalSeconds": float(tick_interval_seconds),
        "tickMinutes": int(tick_minutes),
        "nextTickAt": None,
        "phase": "idle",
        "lastTickAt": None,
        "lastSelection": None,
    }


def _normalize_pacing_state(raw: Any, *, tick_interval_seconds: float, tick_minutes: int) -> dict[str, Any]:
    """Normalize wrapper pacing; config.runtime stays authoritative for the two tuning fields."""
    pacing = _new_pacing(tick_interval_seconds, tick_minutes)
    if not isinstance(raw, dict):
        return pacing
    pacing["auto"] = bool(raw.get("auto"))
    pacing["indefinite"] = bool(raw.get("indefinite"))
    next_at = _finite_number(raw.get("nextTickAt"))
    pacing["nextTickAt"] = next_at if next_at is not None and next_at > 0 else None
    phase = str(raw.get("phase") or "idle")
    pacing["phase"] = phase if phase in PACING_PHASES else "idle"
    pacing["lastTickAt"] = _finite_number(raw.get("lastTickAt"))
    selection = raw.get("lastSelection")
    if isinstance(selection, dict) and selection.get("source") in ("director", "fallback"):
        actor_ids = selection.get("actorIds") if isinstance(selection.get("actorIds"), list) else []
        pacing["lastSelection"] = {
            "source": selection["source"],
            "actorIds": [str(a) for a in actor_ids],
            "summary": str(selection.get("summary") or ""),
            "at": _finite_number(selection.get("at")),
        }
    return pacing


def _pacing_from_row(row: dict[str, Any]) -> dict[str, Any]:
    cfg = normalize_stage_config(row.get("config") or {})
    rt = cfg["runtime"]
    pacing = _normalize_pacing_state((row.get("state") or {}).get("pacing"), tick_interval_seconds=float(rt["tickIntervalSeconds"]), tick_minutes=int(rt["tickMinutes"]))
    if row.get("status") != "running":
        pacing.update({"auto": False, "indefinite": False, "nextTickAt": None, "phase": "idle"})
    elif not pacing["auto"]:
        pacing["nextTickAt"] = None
        if pacing["phase"] == "waiting":
            pacing["phase"] = "idle"
    elif pacing["phase"] == "idle":
        pacing["phase"] = "waiting"
    return pacing


def _is_idle_question(raw: dict[str, Any]) -> bool:
    if raw.get("intent") not in ("speak", "observe"):
        return False
    if str(raw.get("action") or "").strip():
        return False
    dialogue = str(raw.get("dialogue") or "").strip()
    if not dialogue or len(dialogue) > 120 or ("？" not in dialogue and "?" not in dialogue):
        return False
    probe = re.sub(r"[\s「」『』\"'？！?!，,。.…~～]", "", dialogue)
    if any(re.sub(r"[\s？?，,。.]", "", marker) in probe for marker in _DEFER_QUESTION_MARKERS):
        return True
    return bool(re.search(r"(你想|你要|你打算|你准备|你希望|需要我|要我|要不要我|请告诉我|告诉我你).{0,12}(怎么|什么|哪里|哪儿|去哪|是否|吗|么|哪)", probe))


def _render_opening(text: Any, player_name: str, primary_name: str) -> str:
    def _macro(match: re.Match[str]) -> str:
        return (player_name or "你") if "user" in match.group(0).lower() else (primary_name or "")

    value = re.sub(r"\{\{\s*(user|char)\s*\}\}|<user>|<bot>", _macro, str(text or ""), flags=re.IGNORECASE)
    return plain_story_text(value, 6000)


class ShowBudgetError(Exception):
    def __init__(self, message: str, code: str = "budget"):
        super().__init__(message)
        self.message = message
        self.code = code


class AsyncCallGate:
    """Async global concurrency gate shared by every world-show session in this process."""

    def __init__(self):
        self._cond: asyncio.Condition | None = None
        self.active = 0

    def _condition(self) -> asyncio.Condition:
        if self._cond is None:
            self._cond = asyncio.Condition()
        return self._cond

    async def acquire(self, limit: int):
        cond = self._condition()
        async with cond:
            await cond.wait_for(lambda: self.active < max(1, int(limit)))
            self.active += 1

    async def release(self) -> None:
        cond = self._condition()
        async with cond:
            self.active = max(0, self.active - 1)
            cond.notify_all()


def _extract_json(text: str) -> dict[str, Any]:
    raw = str(text or "").strip()
    if raw.startswith("```"):
        raw = re.sub(r"^```[a-zA-Z0-9_-]*\s*", "", raw)
        raw = re.sub(r"\s*```$", "", raw)
    start = raw.find("{")
    if start < 0:
        raise ValueError("不是 JSON 对象")
    try:
        obj, _ = json.JSONDecoder().raw_decode(raw[start:])
    except Exception as exc:
        raise ValueError(f"JSON 无法解析：{exc}") from exc
    if not isinstance(obj, dict):
        raise ValueError("必须是 JSON 对象")
    return obj


def _sha(obj: Any) -> str:
    return hashlib.sha256(json.dumps(obj, ensure_ascii=False, sort_keys=True, separators=(",", ":"), default=str).encode("utf-8")).hexdigest()


def _provenance(repo, info: dict[str, Any], role: str, prompt_version: str) -> dict[str, Any]:
    r = info.get("resolved") or {}
    preset = repo.get_preset(r.get("presetId") or "") or {}
    preset_fp = _sha({"presetId": r.get("presetId"), "updatedAt": preset.get("updatedAt"), "params": preset.get("params"), "extraParams": preset.get("extraParams"), "extraHeaders": preset.get("extraHeaders"), "prompts": [{"id": p.get("id"), "role": p.get("role"), "enabled": p.get("enabled"), "position": p.get("position"), "depth": p.get("depth"), "content": p.get("content"), "identifier": p.get("identifier")} for p in (preset.get("prompts") or [])]})[:16]
    config_fp = _sha({"configId": info.get("id"), "configName": info.get("name"), "providerId": r.get("providerId"), "model": r.get("model"), "params": r.get("params"), "extraParams": r.get("extraParams"), "extraHeaders": r.get("extraHeaders"), "presetVersion": preset_fp})[:20]
    return {"configId": info.get("id"), "configVersion": config_fp, "presetId": r.get("presetId"), "presetVersion": preset_fp, "model": r.get("model"), "providerId": r.get("providerId"), "promptVersion": prompt_version, "schemaVersion": PROPOSAL_SCHEMA_VERSION, "engineVersion": SHOW_ENGINE_VERSION}


class WorldShowRuntime:
    """Owns world-show actors on the shared StageService asyncio loop."""

    def __init__(self, service):
        self.service = service
        self.repo = service.repo
        self.store: StageStore = service.store
        self.gateway: ModelGateway = service.gateway
        self.hub = service.hub
        self.actors: dict[str, "ShowActor"] = {}
        self.call_gate = AsyncCallGate()
        from .media import StageMediaService
        self.memory = StageMemoryService(self.store, self.repo)
        self.media = StageMediaService(self.store, self.repo)
        self.index_tasks: dict[str, asyncio.Task] = {}
        self.media_tasks: dict[str, asyncio.Task] = {}
        self.maintenance_task: asyncio.Task | None = None
        self.maintenance_interval: float = 15.0
        self.maintenance_cycles: int = 0
        self.maintenance_last: dict[str, Any] = {}
        self.maintenance_last_error: str = ""
        self.maintenance_started_at: str | None = None

    def kick_indexer(self, sid: str) -> None:
        """Schedule asynchronous embedding outbox draining for one session on the runtime loop."""
        try:
            if not asyncio.get_running_loop(): return
        except RuntimeError:
            return
        try:
            if self.memory.embedding_paused(sid): return
        except KeyError:
            return
        task = self.index_tasks.get(sid)
        if task and not task.done():
            return
        self.index_tasks[sid] = asyncio.create_task(self._index_loop(sid), name=f"memory-index-{sid}")

    def save_actor_state(self, sid: str, state: dict[str, Any], *, status: str | None = None, error: str | None = None) -> None:
        """Persist actor wrapper state without clobbering the durable memory-embedding pause flag."""
        try:
            state["memoryEmbeddingPaused"] = self.memory.embedding_paused(sid)
        except KeyError:
            return
        self.store.save_state(sid, state, status=status, error=error)

    def set_memory_embedding_paused(self, sid: str, paused: bool) -> dict[str, Any]:
        res = self.memory.set_embedding_paused(sid, paused)
        actor = self.actors.get(sid)
        if actor is not None and not getattr(actor, "closed", False):
            try: actor.state["memoryEmbeddingPaused"] = res["paused"]
            except Exception: pass
        def _after() -> None:
            if not res["paused"]: self.kick_indexer(sid)
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            loop = None
        if loop is not None:
            _after()
        else:
            try:
                self.service._ensure_loop(); self.service._loop.call_soon_threadsafe(_after)
            except Exception:
                pass
        return res

    async def _index_loop(self, sid: str) -> None:
        try:
            while True:
                try:
                    if self.memory.embedding_paused(sid): break
                except KeyError:
                    break
                from .memory import normalize_memory_config
                cfg = normalize_memory_config((self.store.get_session(sid) or {}).get("config") or {})
                if cfg.get("embeddingConfigId"):
                    # Historical active rows without a live job are queued only while a real embedding config is bound and paused is false.
                    try:
                        self.memory.backfill_missing(sid)
                    except Exception:
                        pass
                    if self.memory.embedding_paused(sid): break
                    res = await asyncio.to_thread(self.memory.process_pending, sid, 32)
                else:
                    # No embedding binding: degradation to keyword-only is pure local SQLite, safe to run inline.
                    res = self.memory.process_pending(sid, 32)
                if self.memory.embedding_paused(sid): break
                if res.get("paused"):
                    # Pause observed mid-batch but already resumed: continue draining instead of idling/spinning.
                    await asyncio.sleep(0); continue
                if not res.get("processed"):
                    break
                await asyncio.sleep(0)
        except asyncio.CancelledError:
            raise
        except Exception:
            pass
        finally:
            if self.index_tasks.get(sid) is asyncio.current_task():
                self.index_tasks.pop(sid, None)

    # ---------- periodic background maintenance (phase 4) ----------
    def _maintenance_scan(self) -> dict[str, Any]:
        from datetime import datetime, timezone
        now = datetime.now(timezone.utc); cutoff = now.timestamp()
        from ..database.connection import connect
        from contextlib import closing
        sessions = [s for s in self.store.list_sessions() if s.get("engine") == "world"]
        index_sids: list[str] = []; media_sids: list[str] = []; paused_embed_sids: list[str] = []; backfilled = 0; pending_embed = 0; pending_media = 0; stale_generating = 0; stuck_embed = 0
        for s in sessions:
            sid = s["id"]
            try:
                if self.memory.embedding_paused(sid):
                    paused_embed_sids.append(sid)
                else:
                    backfilled += int(self.memory.backfill_missing(sid).get("queued") or 0)
            except Exception:
                pass
        with closing(connect(self.store.db_path)) as conn:
            for s in sessions:
                sid = s["id"]
                emb = int(conn.execute("SELECT COUNT(*) FROM stage_memory_jobs WHERE session_id=? AND status IN ('pending','retry')", (sid,)).fetchone()[0] or 0)
                if emb:
                    pending_embed += emb
                    if sid not in paused_embed_sids: index_sids.append(sid)
                m_rows = conn.execute("SELECT status, updated_at FROM stage_media_assets WHERE session_id=? AND status IN ('pending','generating')", (sid,)).fetchall()
                need = False
                for r in m_rows:
                    if r["status"] == "pending": pending_media += 1; need = True
                    elif r["status"] == "generating":
                        try: age = cutoff - datetime.fromisoformat(str(r["updated_at"])).timestamp()
                        except Exception: age = 99999
                        if age >= 600: stale_generating += 1; pending_media += 1; need = True
                if need: media_sids.append(sid)
        return {"at": now.isoformat(), "sessionsScanned": len(sessions), "pendingEmbeddingJobs": pending_embed, "pendingMediaAssets": pending_media, "staleGeneratingAssets": stale_generating, "indexSessionIds": index_sids, "mediaSessionIds": media_sids, "pausedEmbeddingSessionIds": paused_embed_sids, "backfilledEmbeddingJobs": backfilled}

    async def run_maintenance_once(self) -> dict[str, Any]:
        summary = await asyncio.to_thread(self._maintenance_scan)
        summary["kickedIndex"] = []; summary["kickedMedia"] = []
        for sid in summary.get("indexSessionIds") or []:
            self.kick_indexer(sid); summary["kickedIndex"].append(sid)
        for sid in summary.get("mediaSessionIds") or []:
            self.kick_media(sid); summary["kickedMedia"].append(sid)
        self.maintenance_cycles += 1; self.maintenance_last = summary; self.maintenance_last_error = ""
        return summary

    async def _maintenance_loop(self, interval: float) -> None:
        try:
            while True:
                await asyncio.sleep(interval)
                try: await self.run_maintenance_once()
                except asyncio.CancelledError: raise
                except Exception as exc: self.maintenance_last_error = f"{type(exc).__name__}: {exc}"
        except asyncio.CancelledError:
            raise
        finally:
            if self.maintenance_task is asyncio.current_task(): self.maintenance_task = None

    def start_maintenance(self, interval: float | None = None) -> None:
        if interval is not None:
            try: self.maintenance_interval = max(0.05, min(3600.0, float(interval)))
            except Exception: pass
        try: loop = asyncio.get_running_loop()
        except RuntimeError: loop = None
        async def _start() -> None:
            task = self.maintenance_task
            if task and not task.done(): return
            from datetime import datetime, timezone
            self.maintenance_started_at = datetime.now(timezone.utc).isoformat(); self.maintenance_last_error = ""
            self.maintenance_task = asyncio.create_task(self._maintenance_loop(self.maintenance_interval), name="stage-maintenance")
        if loop is not None: loop.create_task(_start())
        else:
            self.service._ensure_loop(); asyncio.run_coroutine_threadsafe(_start(), self.service._loop).result(timeout=5.0)

    def maintenance_status(self) -> dict[str, Any]:
        task = self.maintenance_task; return {"running": bool(task and not task.done()), "intervalSeconds": self.maintenance_interval, "cycles": self.maintenance_cycles, "startedAt": self.maintenance_started_at, "lastCycle": self.maintenance_last, "lastError": self.maintenance_last_error, "activeIndexTasks": sum(1 for t in self.index_tasks.values() if t and not t.done()), "activeMediaTasks": sum(1 for t in self.media_tasks.values() if t and not t.done())}

    # ---------- async media outbox (image / TTS / STT) ----------
    def kick_media(self, sid: str) -> None:
        try:
            if not asyncio.get_running_loop(): return
        except RuntimeError:
            return
        task = self.media_tasks.get(sid)
        if task and not task.done(): return
        self.media_tasks[sid] = asyncio.create_task(self._media_loop(sid), name=f"media-outbox-{sid}")

    def _publish_media(self, sid: str, summary: dict[str, Any]) -> None:
        for asset in summary.get("assets") or []:
            self.hub.publish(sid, {"kind": "transient", "protocol": PROTOCOL_VERSION, "sessionId": sid, "type": "media.asset", "asset": asset})

    async def _media_loop(self, sid: str) -> None:
        try:
            while True:
                res = await asyncio.to_thread(self.media.process_pending, sid, 2)
                self._publish_media(sid, res)
                if not res.get("processed"): break
                await asyncio.sleep(0)
        except asyncio.CancelledError:
            raise
        except Exception:
            pass
        finally:
            if self.media_tasks.get(sid) is asyncio.current_task():
                self.media_tasks.pop(sid, None)

    def submit_media(self, sid: str, data: dict[str, Any]) -> dict[str, Any]:
        asset = self.media.create(sid, data)
        if asset.get("status") == "pending" and not asset.get("deduplicated"):
            self.service._ensure_loop()
            if self.service._loop:
                self.service._loop.call_soon_threadsafe(self.kick_media, sid)
        return asset

    async def _media_once(self, sid: str) -> dict[str, Any]:
        res = await asyncio.to_thread(self.media.process_pending, sid, 4)
        self._publish_media(sid, res); return res

    # ---------- session creation ----------
    def create_session(self, data: dict[str, Any]) -> dict[str, Any]:
        if not isinstance(data, dict):
            raise ValueError("request body must be an object")
        registry_mode = bool(str(data.get("primaryCardId") or "").strip()) or ("actorIds" in data)
        primary_card: dict[str, Any] | None = None
        cast_cards: list[dict[str, Any]] = []
        characters: list[dict[str, Any]] = []
        if registry_mode:
            primary_id = str(data.get("primaryCardId") or "").strip()
            if not primary_id:
                raise ValueError("请先选择主卡：主卡提供开场、世界书与叙事基调")
            primary_card = self.repo.get_character(primary_id)
            if not primary_card:
                raise ValueError(f"主卡不存在：{primary_id}")
            actor_ids = data.get("actorIds")
            if not isinstance(actor_ids, list) or not actor_ids:
                raise ValueError("至少勾选一名演出角色；可在演出左侧「角色」中从角色卡、世界书人物或手动添加创建")
            raw_global = self.repo.get_settings().get("stage")
            raw_global = raw_global if isinstance(raw_global, dict) else {}
            if not normalize_stage_config(raw_global).get("enabled"):
                raise ValueError("演出模式未开启，请先在 设置 → 演出模式 中开启。")
            cast_cards = self.service.cast.resolve_actors(actor_ids, primary_card_id=primary_id)
        else:
            ids = data.get("characterIds")
            if not isinstance(ids, list) or not ids:
                raise ValueError("至少选择一名角色")
            ids = [str(x) for x in ids][:8]
            for cid in ids:
                ch = self.repo.get_character(cid)
                if not ch:
                    raise ValueError(f"角色不存在：{cid}")
                characters.append(ch)
        raw_global = self.repo.get_settings().get("stage")
        raw_global = raw_global if isinstance(raw_global, dict) else {}
        if not normalize_stage_config(raw_global).get("enabled"):
            raise ValueError("演出模式未开启，请先在 设置 → 演出模式 中开启。")
        overrides = data.get("configOverrides") if isinstance(data.get("configOverrides"), dict) else {}
        overrides = {k: v for k, v in overrides.items() if k != "enabled"}
        cfg = normalize_stage_config(deep_merge(raw_global, overrides))
        cfg["enabled"] = True
        cfg["runtime"]["engine"] = "world"
        resolved_routes: dict[str, Any] = {}
        provenance: dict[str, Any] = {}
        final_routes: dict[str, Any] = {}
        for role in ("director", "world", "character", "narrator"):
            route = cfg["roleRoutes"].get(role) or {}
            cid = route.get("configId")
            if not cid and route.get("legacyProviderId") and route.get("legacyPresetId"):
                info = self.repo.ensure_config_for(route["legacyProviderId"], route["legacyPresetId"])
                cid = info["id"] if info else None
            final_routes[role] = {"configId": cid or None}
            if not cid:
                continue
            info = self.repo.get_config(cid)
            if not info or not info.get("valid") or info.get("kind") != "chat" or not info.get("resolved"):
                continue
            r = info["resolved"]
            params = r.get("params") or {}
            resolved_routes[role] = {
                "configId": cid, "configName": info.get("name") or r.get("configName") or "",
                "providerId": r["providerId"], "presetId": r["presetId"], "presetName": r.get("presetName") or "", "model": r["model"],
                "timeout": r["timeout"], "params": copy.deepcopy(params), "temperature": params.get("temperature"), "topP": params.get("top_p"),
                "maxTokens": params.get("max_tokens"), "frequencyPenalty": params.get("frequency_penalty", 0), "presencePenalty": params.get("presence_penalty", 0),
                "stop": params.get("stop") or [], "stream": bool(params.get("stream", True)), "extraParams": copy.deepcopy(r.get("extraParams") or {}),
                "extraHeaders": copy.deepcopy(r.get("extraHeaders") or {}),
            }
            prompt_version = {"character": PROMPT_VERSION_CHARACTER, "narrator": PROMPT_VERSION_NARRATOR, "director": PROMPT_VERSION_DIRECTOR}.get(role, "show.world.v1")
            provenance[role] = _provenance(self.repo, info, role, prompt_version)
        cfg["roleRoutes"] = final_routes
        cfg["resolvedRoutes"] = resolved_routes
        cfg["provenance"] = provenance
        missing_roles = [role for role in ("character", "narrator") if role not in resolved_routes]
        if missing_roles:
            raise ValueError("演出配置缺少可用的对话配置：" + "、".join(missing_roles) + "。请先在设置 → 演出模式中绑定配置。")
        # Per-actor model binding: each actor either snapshots its own chat config or inherits the default character route.
        actor_routes: dict[str, Any] = {}
        actor_provenance: dict[str, Any] = {}
        default_actor_cid = final_routes.get("character", {}).get("configId")
        for card in cast_cards:
            chosen_cid = card.get("configId") or default_actor_cid
            if not chosen_cid:
                continue
            info = self.repo.get_config(chosen_cid)
            if not info or not info.get("valid") or info.get("kind") != "chat" or not info.get("resolved"):
                if card.get("configId"):
                    raise ValueError(f"角色「{card.get('name') or card.get('id')}」独立绑定的模型配置不可用，请在演出左侧「角色」中重新绑定有效对话配置。")
                continue
            r = info["resolved"]
            params = r.get("params") or {}
            actor_routes[card["id"]] = {
                "configId": chosen_cid, "configName": info.get("name") or r.get("configName") or "",
                "providerId": r["providerId"], "presetId": r["presetId"], "presetName": r.get("presetName") or "", "model": r["model"],
                "timeout": r["timeout"], "params": copy.deepcopy(params), "temperature": params.get("temperature"), "topP": params.get("top_p"),
                "maxTokens": params.get("max_tokens"), "frequencyPenalty": params.get("frequency_penalty", 0), "presencePenalty": params.get("presence_penalty", 0),
                "stop": params.get("stop") or [], "stream": bool(params.get("stream", True)), "extraParams": copy.deepcopy(r.get("extraParams") or {}),
                "extraHeaders": copy.deepcopy(r.get("extraHeaders") or {}),
            }
            actor_provenance[card["id"]] = _provenance(self.repo, info, "character", PROMPT_VERSION_CHARACTER)
        cfg["actorRoutes"] = actor_routes
        cfg["actorProvenance"] = actor_provenance
        player_in = data.get("player") if isinstance(data.get("player"), dict) else {}
        player = {"name": str(player_in.get("name") or "").strip()[:40], "description": str(player_in.get("description") or "")[:1200]}
        scene_in = data.get("scene") if isinstance(data.get("scene"), dict) else {}
        scene_title = str(scene_in.get("title") or "").strip()[:80]
        scene_location = str(scene_in.get("location") or "").strip()[:80]
        scene_time = str(scene_in.get("timeLabel") or "").strip()[:40]
        scene_desc = str(scene_in.get("description") or "")[:1600]
        sid = new_id("stage")
        scene_id = new_id("scene")
        all_books = self.repo.list_books()
        if not registry_mode:
            for ch in characters:
                cast_cards.append({
                    "id": ch["id"], "name": ch.get("name") or "角色", "glyph": ch.get("glyph") or (ch.get("name") or "角")[:1], "tone": ch.get("tone") or "paper",
                    "avatar": ch.get("avatar") or "", "description": ch.get("description") or "", "personality": ch.get("personality") or "",
                    "scenario": ch.get("scenario") or "", "systemPrompt": ch.get("systemPrompt") or "", "postHistoryInstructions": ch.get("postHistoryInstructions") or "",
                    "firstMes": ch.get("firstMes") or "", "alternateGreetings": list(ch.get("alternateGreetings") or []), "mesExample": ch.get("mesExample") or "",
                    "creatorNotes": ch.get("creatorNotes") or "", "tags": list(ch.get("tags") or []), "sourceKind": "card",
                    "linkedBookIds": [b["id"] for b in all_books if b.get("id") in (ch.get("bookIds") or []) or b.get("linkedCharId") == ch["id"]],
                })
        lore_cfg = (cfg.get("performance") or {}).get("lore") or {}
        lore: list[dict[str, Any]] = []
        if lore_cfg.get("enabled", True):
            max_lore = max(1, int(lore_cfg.get("maxEntries") or 48)); max_entry_chars = max(80, int(lore_cfg.get("maxEntryChars") or 1200))
            for book in all_books:
                if registry_mode:
                    linked_ids = [primary_card["id"]] if primary_card and (book.get("id") in (primary_card.get("bookIds") or []) or book.get("linkedCharId") == primary_card["id"]) else []
                else:
                    linked_ids = [ch["id"] for ch in characters if book.get("id") in (ch.get("bookIds") or []) or book.get("linkedCharId") == ch["id"]]
                if linked_ids:
                    is_embedded = "内嵌世界书" in str(book.get("name") or "")
                    if is_embedded:
                        if not lore_cfg.get("embeddedWorldbook", True): continue
                        source = "embedded"
                    else:
                        if not lore_cfg.get("linkedBooks", True): continue
                        source = "linked"
                    owner_id: str | None = linked_ids[0]
                elif book.get("scopeKey") == "global":
                    if not lore_cfg.get("globalBooks", True): continue
                    source = "global"; owner_id = None
                else:
                    continue
                for entry in book.get("entries") or []:
                    if not entry.get("enabled"): continue
                    try:
                        if int(entry.get("probability", 100)) <= 0: continue
                    except (TypeError, ValueError):
                        pass
                    lore.append({"bookId": book["id"], "bookName": book.get("name") or "", "title": entry.get("title") or "", "content": str(entry.get("content") or "")[:max_entry_chars], "keywords": entry.get("keywords") or [], "strategy": entry.get("strategy") or "", "position": entry.get("position") or "", "probability": entry.get("probability", 100), "order": entry.get("order", 0), "source": source, "ownerCharacterId": owner_id})
                    if len(lore) >= max_lore: break
                if len(lore) >= max_lore: break
        world_tree: dict[str, Any] = {}
        if registry_mode and primary_card:
            opening = _render_opening(primary_card.get("firstMes"), player["name"], primary_card.get("name") or "")
            style_bits = []
            for key in ("description", "personality", "scenario", "systemPrompt"):
                val = str(primary_card.get(key) or "").strip()
                if val:
                    style_bits.append(val[:900])
            world_tree = {
                "cardId": primary_card["id"], "name": primary_card.get("name") or "主卡", "openingText": opening,
                "styleText": "\n".join(style_bits)[:2600], "ownsWorldbook": True, "ownsOpening": True,
            }
        config = copy.deepcopy(cfg)
        config.update({"protocol": PROTOCOL_VERSION, "engine": "world", "cast": cast_cards, "lore": lore, "resolvedRoutes": resolved_routes, "provenance": provenance, "actorRoutes": actor_routes, "actorProvenance": actor_provenance, "worldTree": world_tree, "player": player, "scene": {"id": scene_id, "title": scene_title, "location": scene_location, "timeLabel": scene_time, "description": scene_desc}, "createdFrom": "card-theater" if registry_mode else "world-show-wizard"})
        config = public_config(config)
        winit = data.get("world") if isinstance(data.get("world"), dict) else {}
        locations = winit.get("locations") or [{"id": "loc-main", "name": scene_location, "description": scene_desc}]
        loc_id = str(scene_in.get("locationId") or "")
        if not any(isinstance(x, dict) and x.get("id") == loc_id for x in locations):
            loc_id = str(locations[0].get("id") if isinstance(locations[0], dict) else locations[0])
        clock = int(cfg["runtime"]["tickMinutes"])
        start_label = scene_time
        seed = winit.get("seed")
        if seed is None:
            seed = int(hashlib.sha256(sid.encode("utf-8")).hexdigest()[:8], 16)
        world = initial_world(seed=seed, tick=int(winit.get("tick") or 0), tick_minutes=clock, start_label=start_label, locations=locations, cast=[{"id": c["id"], "name": c["name"], "location": loc_id, "expression": EMOTIONS["calm"], **({k: winit["cast"][c["id"]].get(k) for k in ("initiative", "speed", "goal", "factions") if k in (winit.get("cast") or {}).get(c["id"], {})} if isinstance(winit.get("cast"), dict) and c["id"] in winit["cast"] else {})} for c in cast_cards], player={"id": "player", "name": player["name"], "description": player["description"], "location": loc_id}, scene={"id": scene_id, "title": scene_title, "locationId": loc_id}, relationships=winit.get("relationships"), factions=winit.get("factions"), plots=winit.get("plots"), schedules=winit.get("schedules"), environment=winit.get("environment") or {"label": scene_time})
        initial_pacing = _new_pacing(float(cfg["runtime"]["tickIntervalSeconds"]), int(cfg["runtime"]["tickMinutes"]))
        state = {"protocol": PROTOCOL_VERSION, "sessionId": sid, "status": "waiting_player", "tick": int(world["tick"]), "headSeq": 0, "sceneId": scene_id, "error": "", "usage": {"promptTokens": 0, "completionTokens": 0, "totalTokens": 0, "cachedTokens": 0}, "autoBeats": 0, "beatCount": 0, "show": {"rotation": 0, "lastDirectorTick": None, "engineVersion": SHOW_ENGINE_VERSION, "createdAt": now_iso()}, "pacing": initial_pacing}
        fallback_title = (primary_card or cast_cards[0]).get("name") or ""
        if scene_title:
            fallback_title = f"{fallback_title} · {scene_title}" if fallback_title else scene_title
        title = str(data.get("title") or fallback_title).strip()[:100] or (primary_card or cast_cards[0]).get("id") or "untitled"
        self.store.create_world_session(sid, title, world, config=config, status="waiting_player", extra_state=state)
        now = now_iso()
        scene_open = {"type": "scene.open", "actorId": "system", "worldTick": int(world["tick"]), "visibility": "public", "payload": {"sceneId": scene_id, "title": scene_title, "location": loc_id, "locationName": scene_location, "timeLabel": world_clock_label(world), "description": scene_desc, "cast": [{"id": c["id"], "name": c["name"], "glyph": c["glyph"], "tone": c["tone"], "sourceKind": c.get("sourceKind") or "card"} for c in cast_cards], "playerName": player["name"], "protocol": PROTOCOL_VERSION, "engine": "world", "openingText": world_tree.get("openingText") or "", "worldTree": {"cardId": world_tree.get("cardId"), "name": world_tree.get("name")}}}
        world["version"] = 1
        # Initial genesis event is committed as version 1 without advancing time or counting as a beat.
        self.store.begin_tick(sid, "init", base_version=0)
        res = self.store.commit_world_tick(sid, "init", 0, [scene_open], input_hash=_sha({"tickId": "init"}), status="waiting_player", error="")
        self.store.record_proposal(sid, "init", {"proposalId": "init", "actorId": "system", "baseVersion": 0, "status": "skipped", "reason": "genesis"})
        self.hub.set_presence(sid, {"status": "waiting_player", "error": "", "headSeq": res["commitSeq"], "tick": int(world["tick"]), "draft": None, "autoBeats": 0, "beatCount": 0, "usage": copy.deepcopy(state["usage"]), "pacing": copy.deepcopy(initial_pacing)})
        for ev in res["events"]:
            self.hub.publish(sid, ev)
        try:
            self.service._ensure_loop(); self.service._loop.call_soon_threadsafe(self.kick_indexer, sid)
        except Exception:
            pass
        return self.store.get_session(sid) or {}

    # ---------- per-session pacing ----------
    def _runtime_defaults_from_settings(self) -> dict[str, Any]:
        settings = self.repo.get_settings() or {}
        stage = normalize_stage_config(settings.get("stage") if isinstance(settings.get("stage"), dict) else {})
        rt = stage["runtime"]
        return {"tickIntervalSeconds": float(rt["tickIntervalSeconds"]), "tickMinutes": int(rt["tickMinutes"])}

    def get_pacing(self, sid: str) -> dict[str, Any]:
        row = self.store.get_session(sid)
        if not row:
            raise KeyError("stage session not found")
        if not isinstance((row.get("state") or {}).get("sim"), dict):
            raise ValueError("只有世界演出会话支持节奏设置")
        return {"pacing": _pacing_from_row(row), "defaults": self._runtime_defaults_from_settings(), "defaultsSource": "stage.runtime"}

    async def _update_pacing_async(self, sid: str, patch: dict[str, Any]) -> dict[str, Any]:
        actor = await self._ensure_actor(sid)
        return await actor.apply_pacing_update(patch)

    def update_pacing(self, sid: str, data: Any) -> dict[str, Any]:
        patch = normalize_pacing_patch(data)
        row = self.store.get_session(sid)
        if not row:
            raise KeyError("stage session not found")
        if not isinstance((row.get("state") or {}).get("sim"), dict):
            raise ValueError("只有世界演出会话支持节奏设置")
        self.service._ensure_loop()
        applied = self.service._run(self._update_pacing_async(sid, patch), timeout=20.0)
        # Saved global stage.runtime becomes the default for new sessions; other sessions keep their own config.
        settings = self.repo.get_settings() or {}
        raw_stage = settings.get("stage") if isinstance(settings.get("stage"), dict) else {}
        raw_stage = copy.deepcopy(raw_stage)
        raw_rt = raw_stage.get("runtime") if isinstance(raw_stage.get("runtime"), dict) else {}
        raw_rt = dict(raw_rt)
        raw_rt["tickIntervalSeconds"] = float(applied["pacing"]["tickIntervalSeconds"])
        raw_rt["tickMinutes"] = int(applied["pacing"]["tickMinutes"])
        raw_stage["runtime"] = raw_rt
        self.repo.save_settings({"stage": raw_stage})
        return self.get_pacing(sid)

    # ---------- actor lifecycle ----------
    async def _ensure_actor(self, sid: str) -> "ShowActor":
        actor = self.actors.get(sid)
        if actor and not actor.closed:
            await actor.ready.wait()
            return actor
        if not self.store.get_session(sid):
            raise KeyError("stage session not found")
        actor = ShowActor(self, sid)
        self.actors[sid] = actor
        await actor.start()
        return actor

    def submit_command(self, sid: str, type_: str, payload: Any, command_id: str | None = None) -> dict[str, Any]:
        if type_ not in ("player.act", "player.interject", "auto.start", "auto.stop", "tick.manual", "pause", "resume", "skip", "advance"):
            raise ValueError(f"未知演出命令：{type_}")
        payload = payload if isinstance(payload, dict) else {}
        cid = str(command_id or new_id("cmd"))[:80]
        existing = self.store.get_command(sid, cid)
        if existing:
            return {"accepted": True, "duplicate": True, "commandId": cid, "status": existing["status"], "sessionStatus": (self.store.get_session(sid) or {}).get("status")}
        self.service._ensure_loop()

        async def _submit():
            # Ensure the actor has finished replaying pre-existing pending commands BEFORE inserting this new one,
            # otherwise actor.start() and this submit would both enqueue it and the command would run twice.
            actor = await self._ensure_actor(sid)
            cmd = self.store.insert_command(sid, cid, type_, payload)
            if cmd is None:
                existing = self.store.get_command(sid, cid) or {}
                return {"accepted": True, "duplicate": True, "commandId": cid, "status": existing.get("status") or "queued", "sessionStatus": actor.state.get("status")}
            actor.mailbox.put_nowait(cmd)
            return {"accepted": True, "duplicate": False, "commandId": cid, "status": "queued", "sessionStatus": actor.state.get("status")}
        return self.service._run(_submit(), timeout=20.0)

    def pause_all(self, reason: str = "settings") -> None:
        if not self.service._has_loop():
            return
        async def _do():
            for actor in list(self.actors.values()):
                await actor.pause_from_system(reason)
        try:
            self.service._run(_do(), timeout=10.0)
        except Exception:
            pass

    async def shutdown_all(self) -> None:
        maintenance = self.maintenance_task
        if maintenance and not maintenance.done() and maintenance is not asyncio.current_task():
            maintenance.cancel()
            try: await maintenance
            except BaseException: pass
        self.maintenance_task = None
        for task in list(self.index_tasks.values()):
            if task and not task.done(): task.cancel()
        # Media workers use blocking model adapters in threads; let in-flight local bookkeeping finish so no SQLite handle outlives cleanup.
        for task in list(self.media_tasks.values()):
            if task and not task.done():
                try:
                    await asyncio.wait_for(asyncio.shield(task), timeout=5.0)
                except BaseException:
                    task.cancel()
                    try: await asyncio.wait_for(asyncio.shield(task), timeout=1.0)
                    except BaseException: pass
        for tasks in (self.index_tasks, self.media_tasks):
            for task in list(tasks.values()):
                if task and not task.done():
                    try: await asyncio.wait_for(asyncio.shield(task), timeout=1.0)
                    except BaseException: pass
            tasks.clear()
        for sid in list(self.actors):
            actor = self.actors.pop(sid, None)
            if actor:
                await actor.shutdown()

    def shutdown(self) -> None:
        if self.service._has_loop():
            try:
                self.service._run(self.shutdown_all(), timeout=15.0)
            except Exception:
                pass
        self.actors = {}

    async def delete_async(self, sid: str) -> bool:
        for tasks in (self.index_tasks, self.media_tasks):
            t = tasks.pop(sid, None)
            if t and not t.done():
                t.cancel()
        actor = self.actors.pop(sid, None)
        if actor:
            await actor.shutdown()
        self.hub.drop(sid)
        return self.store.delete_session(sid)

    def recover_on_startup(self) -> int:
        """World shows: unfinished ticks were already expired; running sessions resume as paused with auto pacing off."""
        recovered = 0
        for summary in self.store.list_sessions():
            if summary.get("engine") != "world":
                continue
            row = self.store.get_session(summary["id"])
            if not row or not isinstance((row.get("state") or {}).get("sim"), dict):
                continue
            state = copy.deepcopy(row["state"])
            rt = normalize_stage_config(row.get("config") or {})["runtime"]
            raw_pacing = state.get("pacing")
            pacing = _normalize_pacing_state(raw_pacing, tick_interval_seconds=float(rt["tickIntervalSeconds"]), tick_minutes=int(rt["tickMinutes"]))
            pacing.update({"auto": False, "nextTickAt": None, "phase": "idle"})
            state["pacing"] = pacing
            if summary.get("status") == "running":
                message = "服务重启中断了上一拍；已恢复到最近一次已提交事件与快照。"
                state["error"] = message
                self.store.save_state(row["id"], state, status="paused", error=message)
                self.hub.set_presence(row["id"], {"status": "paused", "error": message, "headSeq": int(row["headSeq"] or 0), "tick": int(row["worldTick"] or 0), "draft": None, "autoBeats": int(state.get("autoBeats") or 0), "beatCount": int(state.get("beatCount") or 0), "usage": copy.deepcopy(state.get("usage") or {}), "pacing": copy.deepcopy(pacing)})
                recovered += 1
            elif raw_pacing != pacing and (not isinstance(raw_pacing, dict) or raw_pacing.get("auto") or raw_pacing.get("nextTickAt") is not None or raw_pacing.get("phase") != "idle"):
                # Clean up stale auto markers left on a non-running session; never start work during recovery.
                self.store.save_state(row["id"], state)
        return recovered


class ShowActor:
    def __init__(self, runtime: WorldShowRuntime, sid: str):
        self.runtime = runtime
        self.service = runtime.service
        self.repo = runtime.repo
        self.store = runtime.store
        self.gateway = runtime.gateway
        self.hub = runtime.hub
        self.sid = sid
        self.mailbox: asyncio.Queue = asyncio.Queue()
        self.task: asyncio.Task | None = None
        self.runner: asyncio.Task | None = None
        self.ready = asyncio.Event()
        self.closed = False
        self.epoch = 0
        self.cancel_reason: str | None = None
        self.state: dict[str, Any] = {}
        self.config: dict[str, Any] = {}
        self.world: dict[str, Any] = {}
        self.title = ""
        self.scene_id: str | None = None
        self.draft: dict[str, Any] | None = None
        self.calls_this_tick = 0
        self.tick_tokens_start = 0
        self.tick_usage_start = 0
        self.pending_players: list[dict[str, Any]] = []
        self._section_locks: dict[str, asyncio.Lock] = {}

    async def start(self) -> None:
        session = self.store.get_session(self.sid)
        if not session:
            raise KeyError("stage session not found")
        self.title = session["title"]; self.scene_id = session.get("sceneId")
        self.config = normalize_stage_config(session["config"]); self.config["runtime"]["engine"] = "world"
        rt = self.config["runtime"]
        self.state = copy.deepcopy(session["state"])
        raw_pacing = self.state.get("pacing")
        pacing = _normalize_pacing_state(raw_pacing, tick_interval_seconds=float(rt["tickIntervalSeconds"]), tick_minutes=int(rt["tickMinutes"]))
        pacing.update({"auto": False, "nextTickAt": None, "phase": "idle"})
        self.state["pacing"] = pacing
        if self.state.get("status") == "running":
            # Actor rehydration after a restart never resumes model work on its own; explicit auto.start/manual tick is required.
            message = "服务重启中断了上一拍；已恢复到最近一次已提交事件与快照。"
            self.state["error"] = message
            self.runtime.save_actor_state(self.sid, self.state, status="paused", error=message)
        elif pacing != raw_pacing:
            self.runtime.save_actor_state(self.sid, self.state)
        self.world = self.store.get_world(self.sid) or self.state.get("sim") or {}
        self.state["sim"] = self.world
        self._set_presence()
        pending = self.store.pending_commands(self.sid)
        self.task = asyncio.create_task(self._loop(), name=f"show-{self.sid}")
        self.ready.set()
        for cmd in pending:
            self.mailbox.put_nowait(cmd)

    async def shutdown(self) -> None:
        if self.closed:
            return
        self.closed = True; self.epoch += 1
        await self._cancel_runner("shutdown")
        self.mailbox.put_nowait(None)
        task = self.task
        if task and not task.done():
            task.cancel()
            try:
                await task
            except (asyncio.CancelledError, Exception):
                pass
        self.hub.drop(self.sid)

    # ---------- publishing ----------
    def _pacing(self) -> dict[str, Any]:
        rt = self.config["runtime"]
        pacing = _normalize_pacing_state(self.state.get("pacing"), tick_interval_seconds=float(rt["tickIntervalSeconds"]), tick_minutes=int(rt["tickMinutes"]))
        if self.state.get("status") != "running":
            pacing.update({"auto": False, "indefinite": False, "nextTickAt": None, "phase": "idle"})
        elif not pacing["auto"]:
            pacing["nextTickAt"] = None
            if pacing["phase"] == "waiting":
                pacing["phase"] = "idle"
        elif pacing["phase"] == "idle":
            pacing["phase"] = "waiting"
        self.state["pacing"] = pacing
        return pacing

    def _set_presence(self) -> None:
        if self.closed:
            return
        self.hub.set_presence(self.sid, {"status": self.state.get("status") or "waiting_player", "error": self.state.get("error") or "", "headSeq": int(self.state.get("headSeq") or 0), "tick": int(self.world.get("tick") if self.world else self.state.get("tick") or 0), "draft": copy.deepcopy(self.draft), "autoBeats": int(self.state.get("autoBeats") or 0), "beatCount": int(self.state.get("beatCount") or 0), "usage": copy.deepcopy(self.state.get("usage") or {}), "pacing": copy.deepcopy(self._pacing()), "engine": "world", "clockLabel": world_clock_label(self.world) if self.world else ""})

    def _publish_events(self, events: list[dict[str, Any]]) -> None:
        for ev in events:
            self.hub.publish(self.sid, ev)

    def _publish_transient(self, type_: str, payload: dict[str, Any]) -> None:
        self.hub.publish(self.sid, {"kind": "transient", "protocol": PROTOCOL_VERSION, "sessionId": self.sid, "type": type_, **payload})

    def _publish_status(self) -> None:
        self._set_presence()
        self._publish_transient("runtime.status", {"status": self.state.get("status") or "waiting_player", "error": self.state.get("error") or "", "headSeq": int(self.state.get("headSeq") or 0), "tick": int(self.world.get("tick") if self.world else self.state.get("tick") or 0), "autoBeats": int(self.state.get("autoBeats") or 0), "beatCount": int(self.state.get("beatCount") or 0), "usage": copy.deepcopy(self.state.get("usage") or {}), "pacing": copy.deepcopy(self._pacing()), "engine": "world", "clockLabel": world_clock_label(self.world) if self.world else ""})

    def _publish_notice(self, message: str, code: str = "notice") -> None:
        self._publish_transient("runtime.notice", {"code": code, "message": message})

    def _apply_result_state(self, res: dict[str, Any], world: dict[str, Any]) -> None:
        self.world = world
        session = self.store.get_session(self.sid) or {}
        fresh = copy.deepcopy(session.get("state") or self.state)
        fresh["sim"] = world
        self.state = fresh
        self.state["error"] = res.get("error") or self.state.get("error") or ""
        self._pacing()

    # ---------- commands ----------
    async def _loop(self) -> None:
        while not self.closed:
            cmd = await self.mailbox.get()
            if cmd is None:
                break
            try:
                await self._handle_command(cmd)
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                cid = cmd.get("commandId") if isinstance(cmd, dict) else None
                if cid:
                    try:
                        self.store.update_command(self.sid, cid, status="error", error=str(exc))
                    except Exception:
                        pass
                self._publish_notice(str(exc), "command_error")

    async def _commit_control(self, event_type: str, payload: dict[str, Any], status: str, *, error: str = "", state_patch: dict[str, Any] | None = None, causation: str | None = None) -> dict[str, Any]:
        world = self.store.get_world(self.sid) or self.world
        world["clock"] = {**(world.get("clock") or {}), "tickMinutes": int(self.config["runtime"]["tickMinutes"])}
        tick_id = new_id("tick")
        self.store.begin_tick(self.sid, tick_id, base_version=int(world.get("version") or 0))
        ev = {"type": event_type, "actorId": "player" if payload.get("by") == "player" else "runtime", "worldTick": int(world.get("tick") or 0), "causationId": causation or tick_id, "visibility": "system", "payload": payload}
        patch = dict(state_patch or {})
        # The clock lives in the world snapshot; pass the planning snapshot with the configured tickMinutes so controls never roll it back.
        patch["sim"] = world
        res = self.store.commit_world_tick(self.sid, tick_id, int(world.get("version") or 0), [ev], input_hash=_sha({"tickId": tick_id, "control": event_type}), status=status, error=error, state_patch=patch)
        self._apply_result_state(res, res["world"])
        self._publish_events(res["events"])
        self._publish_status()
        return res

    async def _handle_command(self, cmd: dict[str, Any]) -> None:
        cid = cmd["commandId"]; ctype = cmd["type"]; payload = cmd.get("payload") or {}
        self.store.update_command(self.sid, cid, status="running")
        try:
            rt = self.config["runtime"]
            if ctype in ("player.act", "player.interject"):
                content = str(payload.get("content") or "").strip()
                if not content: raise ValueError("玩家行动不能为空")
                if len(content) > MAX_PLAYER_ACTION: raise ValueError(f"玩家行动过长（最多 {MAX_PLAYER_ACTION} 字）")
                await self._cancel_runner("interject" if ctype == "player.interject" else "superseded")
                # Only one pending player input per cycle: a new input supersedes uncommitted previous input.
                for old in self.pending_players:
                    self.store.update_command(self.sid, str(old["commandId"]), status="error", error="superseded by newer player input")
                self.pending_players = [{"commandId": cid, "content": content, "interject": ctype == "player.interject"}]
                self.state["autoBeats"] = 0; self.state["error"] = ""
                # Player input triggers an immediate tick. auto stays as-is: enabled auto resumes its gap after this tick.
                self.state["pacing"] = self._pacing()
                self.state["status"] = "running"
                self.runtime.save_actor_state(self.sid, self.state, status="running", error="")
                self._publish_status()
                self._ensure_runner()
                return
            if ctype in ("auto.stop", "pause"):
                await self._cancel_runner("stopped" if ctype == "auto.stop" else "paused")
                if self.state.get("status") in ("ended", "exhausted"):
                    self.store.update_command(self.sid, cid, status="done"); return
                pacing = self._pacing()
                pacing.update({"auto": False, "indefinite": False, "nextTickAt": None, "phase": "idle"})
                self.state["pacing"] = pacing
                if self.state.get("status") == "paused":
                    # Already stopped: idempotent no-op (only normalize/persist pacing, no extra canonical control record).
                    self.runtime.save_actor_state(self.sid, self.state)
                    self.store.update_command(self.sid, cid, status="done"); return
                res = await self._commit_control("runtime.paused", {"by": "player"}, "paused", causation=cid, state_patch={"autoBeats": 0, "error": "", "pacing": copy.deepcopy(pacing)})
                self.store.update_command(self.sid, cid, status="done", accepted_seq=res.get("commitSeq"))
                return
            if ctype in ("auto.start", "resume"):
                status = self.state.get("status")
                pacing = self._pacing()
                if status == "running":
                    if pacing.get("auto"):
                        self.store.update_command(self.sid, cid, status="done"); return
                    raise ValueError("正在推进当前一刻，请稍候或先停止")
                if status == "exhausted":
                    raise ValueError(self.state.get("error") or "本会话预算已耗尽，请新建演出会话")
                if status == "ended":
                    raise ValueError("演出已结束")
                if status not in ("waiting_player", "paused", "error"):
                    raise ValueError(f"当前状态（{status}）无法开始自动演出")
                interval = float(rt["tickIntervalSeconds"])
                pacing.update({"auto": True, "indefinite": ctype == "auto.start", "tickIntervalSeconds": interval, "tickMinutes": int(rt["tickMinutes"]), "nextTickAt": time.time() + interval, "phase": "waiting"})
                self.state["pacing"] = pacing
                res = await self._commit_control("runtime.resumed", {"by": "auto.start", "tickIntervalSeconds": interval, "tickMinutes": int(rt["tickMinutes"])}, "running", causation=cid, state_patch={"autoBeats": 0, "error": "", "pacing": copy.deepcopy(pacing)})
                self.store.update_command(self.sid, cid, status="done", accepted_seq=res.get("commitSeq"))
                self._ensure_runner()
                return
            if ctype in ("tick.manual", "advance"):
                status = self.state.get("status")
                if status == "running":
                    raise ValueError("正在推进当前一刻，请稍候或先停止")
                if status == "exhausted":
                    raise ValueError(self.state.get("error") or "本会话预算已耗尽，请新建演出会话")
                if status == "ended":
                    raise ValueError("演出已结束")
                if status not in ("waiting_player", "paused", "error"):
                    raise ValueError(f"当前状态（{status}）无法手动推进")
                await self._cancel_runner("manual")
                pacing = self._pacing()
                pacing.update({"auto": False, "indefinite": False, "nextTickAt": None, "phase": "running"})
                self.state["pacing"] = pacing
                res = await self._commit_control("runtime.resumed", {"by": "manual", "ticks": 1}, "running", causation=cid, state_patch={"autoBeats": 0, "error": "", "pacing": copy.deepcopy(pacing)})
                self.store.update_command(self.sid, cid, status="done", accepted_seq=res.get("commitSeq"))
                self._ensure_runner()
                return
            if ctype == "skip":
                await self._cancel_runner("skipped")
                if self.state.get("status") in ("running", "paused"):
                    pacing = self._pacing()
                    pacing.update({"auto": False, "indefinite": False, "nextTickAt": None, "phase": "idle"})
                    self.state["pacing"] = pacing
                    res = await self._commit_control("runtime.interrupted", {"reason": "skip", "message": "玩家跳过了当前一拍"}, "waiting_player", causation=cid, state_patch={"autoBeats": int(rt["maxAutoBeats"]), "error": "", "pacing": copy.deepcopy(pacing)})
                    self.store.update_command(self.sid, cid, status="done", accepted_seq=res.get("commitSeq"))
                else:
                    self.store.update_command(self.sid, cid, status="done")
                return
            raise ValueError(f"未知演出命令：{ctype}")
        except ValueError as exc:
            self.store.update_command(self.sid, cid, status="error", error=str(exc))
            self._publish_notice(str(exc), "command_error")

    async def apply_pacing_update(self, patch: dict[str, Any]) -> dict[str, Any]:
        rt = self.config["runtime"]
        pacing = self._pacing()
        interval_changed = False
        if "tickIntervalSeconds" in patch:
            new_interval = float(patch["tickIntervalSeconds"])
            interval_changed = new_interval != float(rt["tickIntervalSeconds"]) or new_interval != float(pacing["tickIntervalSeconds"])
            rt["tickIntervalSeconds"] = new_interval
            pacing["tickIntervalSeconds"] = new_interval
        if "tickMinutes" in patch:
            new_minutes = int(patch["tickMinutes"])
            rt["tickMinutes"] = new_minutes
            pacing["tickMinutes"] = new_minutes
        if pacing["auto"] and self.state.get("status") == "running" and pacing["phase"] == "waiting" and interval_changed:
            # Sleeping countdown picks up the new gap now; an in-flight tick keeps its work and uses it for the next commit.
            pacing["nextTickAt"] = time.time() + float(rt["tickIntervalSeconds"])
        self.state["pacing"] = pacing
        self.store.update_config(self.sid, copy.deepcopy(self.config))
        self.runtime.save_actor_state(self.sid, self.state)
        self._publish_status()
        return {"pacing": copy.deepcopy(pacing)}

    async def pause_from_system(self, reason: str = "settings") -> None:
        await self._cancel_runner("settings_paused")
        if self.state.get("status") == "running":
            pacing = self._pacing()
            pacing.update({"auto": False, "nextTickAt": None, "phase": "idle"})
            self.state["pacing"] = pacing
            await self._commit_control("runtime.paused", {"by": reason}, "paused", state_patch={"error": "", "pacing": copy.deepcopy(pacing)})

    # ---------- runner ----------
    def _ensure_runner(self) -> None:
        if self.closed or self.state.get("status") != "running":
            return
        if self.runner and not self.runner.done():
            return
        self.runner = asyncio.create_task(self._runner(), name=f"show-run-{self.sid}")

    async def _cancel_runner(self, reason: str) -> None:
        self.epoch += 1; self.cancel_reason = reason
        task = self.runner; self.runner = None
        if task and not task.done():
            task.cancel()
            try:
                await task
            except asyncio.CancelledError:
                pass
            except Exception:
                pass
        if self.draft:
            bid = self.draft.get("beatId"); self.draft = None
            self._publish_transient("beat.end", {"beatId": bid, "cancelled": True, "reason": reason, "draftType": "narrative.draft"})

    def _is_current(self, epoch: int) -> bool:
        return (not self.closed) and epoch == self.epoch and self.state.get("status") == "running"

    async def _runner(self) -> None:
        current = asyncio.current_task()
        try:
            while not self.closed and self.state.get("status") == "running":
                pacing = self._pacing()
                if pacing.get("auto") and not self.pending_players:
                    next_at = _finite_number(pacing.get("nextTickAt"))
                    if next_at is None:
                        pacing["phase"] = "waiting"
                        pacing["nextTickAt"] = time.time() + float(self.config["runtime"]["tickIntervalSeconds"])
                        self.state["pacing"] = pacing
                        self.runtime.save_actor_state(self.sid, self.state)
                        self._publish_status()
                        continue
                    delay = next_at - time.time()
                    if delay > 0:
                        # Short slices re-read self.state so PATCH/auto.stop/player input take effect without waiting out a long gap.
                        await asyncio.sleep(min(delay, 0.2))
                        continue
                rt = self.config["runtime"]
                if int(self.state.get("beatCount") or 0) >= int(rt["maxBeatsPerSession"]):
                    await self._stop_with_error(f"已达到本会话自主拍数硬上限（{rt['maxBeatsPerSession']} 拍）。", "budget_max_beats", "exhausted"); break
                usage = self.state.get("usage") or {}
                if int(usage.get("totalTokens") or 0) > 0 and int(usage.get("totalTokens") or 0) >= int(rt["maxTokensPerSession"]):
                    await self._stop_with_error(f"已达到本会话 token 预算硬上限（{rt['maxTokensPerSession']}）。", "budget_max_tokens", "exhausted"); break
                try:
                    outcome = await self._run_tick()
                except asyncio.CancelledError:
                    raise
                except ShowBudgetError as exc:
                    await self._stop_with_error(exc.message, exc.code, "exhausted"); break
                except StageModelError as exc:
                    await self._stop_with_error(exc.message, "model_error", "error"); break
                if outcome != "continue":
                    break
                await asyncio.sleep(0)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            try:
                await self._stop_with_error(f"演出运行时异常：{exc}", "runtime_error", "error")
            except Exception:
                pass
        finally:
            if self.runner is current:
                self.runner = None

    async def _stop_with_error(self, message: str, code: str, status: str) -> None:
        if self.closed:
            return
        if self.draft:
            bid = self.draft.get("beatId"); self.draft = None
            self._publish_transient("beat.end", {"beatId": bid, "cancelled": True, "reason": code, "draftType": "narrative.draft"})
        self.state["error"] = message
        pacing = self._pacing()
        pacing.update({"auto": False, "nextTickAt": None, "phase": "idle"})
        self.state["pacing"] = pacing
        try:
            await self._commit_control("runtime.error", {"code": code, "message": message}, status, error=message, state_patch={"error": message, "pacing": copy.deepcopy(pacing)})
        except Exception:
            self.runtime.save_actor_state(self.sid, self.state, status=status, error=message)
            self._publish_status()

    # ---------- provenance / ledger ----------
    def _route_prov(self, role: str, actor_id: str | None = None) -> dict[str, Any]:
        source = self.config.get("provenance") or {}
        lookup = role
        if role == "character" and actor_id:
            actor_source = self.config.get("actorProvenance") or {}
            if isinstance(actor_source.get(actor_id), dict):
                source = actor_source
                lookup = actor_id
        prov = copy.deepcopy(source.get(lookup) or {})
        return {"configId": prov.get("configId"), "configVersion": prov.get("configVersion") or "", "presetId": prov.get("presetId"), "presetVersion": prov.get("presetVersion") or "", "promptVersion": prov.get("promptVersion") or "", "schemaVersion": prov.get("schemaVersion") or ""}

    async def _call_model(self, role: str, messages: list[dict[str, str]], actor_id: str, tick_id: str, *, attempt: int = 1, stream: bool = False, on_delta: Callable | None = None, route: dict[str, Any] | None = None) -> dict[str, Any]:
        rt = self.config["runtime"]
        max_calls = int(rt["maxCallsPerBeat"])
        if role == "narrator":
            if self.calls_this_tick >= max_calls:
                raise StageModelError(f"本拍模型调用次数已达硬上限（{max_calls} 次），旁白不可再用。", 429)
        else:
            # Always reserve one call slot for the narrator of this tick.
            if self.calls_this_tick >= max(0, max_calls - 1):
                raise ShowBudgetError(f"本拍非旁白模型调用预算已用尽（保留旁白 1 次，上限 {max_calls} 次）。", "budget_calls_per_beat")
        usage_state = self.state.setdefault("usage", {"promptTokens": 0, "completionTokens": 0, "totalTokens": 0, "cachedTokens": 0})
        if int(usage_state.get("totalTokens") or 0) > 0 and int(usage_state.get("totalTokens") or 0) >= int(rt["maxTokensPerSession"]):
            raise ShowBudgetError(f"已达到本会话 token 预算硬上限（{rt['maxTokensPerSession']}）。", "budget_max_tokens")
        used_tick = int(usage_state.get("totalTokens") or 0) - self.tick_tokens_start
        if used_tick >= int(rt["maxTokensPerBeat"]):
            raise ShowBudgetError(f"已达到本拍 token 预算硬上限（{rt['maxTokensPerBeat']}）。", "budget_tokens_per_beat")
        try:
            if route is None:
                route = self.gateway.resolve_route(self.config, role)
        except StageModelError as exc:
            self.store.record_model_call(self.sid, {"beatId": tick_id, "role": role, "actorId": actor_id, "status": "error", "attempt": attempt, "error": exc.message, **self._route_prov(role, actor_id)})
            raise
        self.calls_this_tick += 1
        started = time.perf_counter()
        await self.runtime.call_gate.acquire(int(rt.get("globalMaxConcurrentCalls") or 4))
        try:
            result = await self.gateway.chat(route, messages, stream=stream, on_delta=on_delta)
        except asyncio.CancelledError:
            self.store.record_model_call(self.sid, {"beatId": tick_id, "role": role, "actorId": actor_id, "providerId": route["providerId"], "model": route["model"], "status": "cancelled", "attempt": attempt, "latencyMs": int((time.perf_counter() - started) * 1000), "error": "cancelled before commit", **self._route_prov(role, actor_id)})
            raise
        except StageModelError as exc:
            self.store.record_model_call(self.sid, {"beatId": tick_id, "role": role, "actorId": actor_id, "providerId": route["providerId"], "model": route["model"], "status": "error", "attempt": attempt, "latencyMs": int((time.perf_counter() - started) * 1000), "error": exc.message, **self._route_prov(role, actor_id)})
            raise
        finally:
            await self.runtime.call_gate.release()
        u = result.get("usage") or {}
        self.store.record_model_call(self.sid, {"beatId": tick_id, "role": role, "actorId": actor_id, "providerId": route["providerId"], "model": route["model"], "status": "ok", "attempt": attempt, "promptTokens": u.get("promptTokens", 0), "completionTokens": u.get("completionTokens", 0), "totalTokens": u.get("totalTokens", 0), "cachedTokens": u.get("cachedTokens", 0), "latencyMs": result.get("latencyMs", 0), "responseExcerpt": str(result.get("content") or "")[:500], **self._route_prov(role, actor_id)})
        for key in ("promptTokens", "completionTokens", "totalTokens", "cachedTokens"):
            usage_state[key] = int(usage_state.get(key) or 0) + int(u.get(key) or 0)
        # Persist consumed usage immediately; a cancelled draft/fallback still counts against hard budgets.
        self.runtime.save_actor_state(self.sid, self.state)
        return result

    # ---------- context builders ----------
    def _runtime_of(self, actor_id: str) -> dict[str, Any]:
        if actor_id == "player":
            return {"id": "player", "name": (self.config.get("player") or {}).get("name") or "玩家", "description": (self.config.get("player") or {}).get("description") or "", "location": (self.world.get("characters") or {}).get("player", {}).get("location") or "", "isPlayer": True}
        card = next((c for c in self.config.get("cast") or [] if c.get("id") == actor_id), {}) or {}
        return card

    def _card_lines(self, card: dict[str, Any]) -> list[str]:
        perf = self.config.get("performance") if isinstance(self.config.get("performance"), dict) else {}
        from .contracts import CHARACTER_FIELD_KEYS, DEFAULT_CHARACTER_FIELDS
        enabled = perf.get("characterFields") if isinstance(perf.get("characterFields"), dict) else DEFAULT_CHARACTER_FIELDS
        limits = {"systemPrompt": (1400, "角色卡系统设定"), "description": (1400, "角色描述"), "personality": (900, "性格"), "scenario": (900, "角色处境"), "postHistoryInstructions": (1400, "角色卡历史后指令（必须遵守）"), "mesExample": (1800, "对话示例（仅作语气与表演参考）"), "firstMes": (900, "角色开场白（语气参考）"), "alternateGreetings": (1200, "备选开场白（语气参考）"), "tags": (300, "角色标签"), "creatorNotes": (900, "创作者备注（演出参考）")}
        lines = []
        for key in CHARACTER_FIELD_KEYS:
            if not enabled.get(key, False):
                continue
            value = card.get(key)
            if key == "alternateGreetings":
                text = " ／ ".join(str(x).strip() for x in (value or [])[:4] if str(x).strip()) if isinstance(value, list) else ""
            elif key == "tags":
                text = "、".join(str(x) for x in value) if isinstance(value, list) else str(value or "")
            else:
                text = str(value or "").strip()
            if not text: continue
            limit, label = limits[key]
            if len(text) > limit: text = text[:limit] + "…"
            lines.append(f"{label}：{text}")
        return lines or ["角色卡字段：（本场未启用任何角色卡字段抓取）"]

    def _recent_lines(self, limit: int = 24, budget_chars: int = 8000) -> list[str]:
        events = self.store.recent_events(self.sid, limit)
        lines = [_event_line(ev) for ev in events]
        out: list[str] = []; total = 0
        for line in reversed(lines):
            if total + len(line) > budget_chars and out: break
            out.append(line); total += len(line) + 1
        return list(reversed(out))

    def _lore_text(self, budget_chars: int, extra_query: str = "") -> str:
        perf = self.config.get("performance") if isinstance(self.config.get("performance"), dict) else {}
        lore_cfg = perf.get("lore") or {}
        if not lore_cfg.get("enabled", True):
            return "（本场已关闭世界书注入）"
        budget = min(int(budget_chars or lore_cfg.get("maxChars") or 3600), int(lore_cfg.get("maxChars") or 3600))
        trigger_mode = "all" if str(lore_cfg.get("triggerMode") or "triggered").lower() == "all" else "triggered"
        parts = [world_clock_label(self.world), (self.config.get("scene") or {}).get("title", ""), (self.config.get("scene") or {}).get("description", ""), (self.config.get("player") or {}).get("name", ""), (self.config.get("player") or {}).get("description", ""), extra_query]
        parts.extend(self._recent_lines(int(lore_cfg.get("scanRecentEvents") if lore_cfg.get("scanRecentEvents") is not None else 8), 2400))
        query = "\n".join(str(x) for x in parts if x).lower()
        out: list[str] = []; total = 0
        for entry in self.config.get("lore") or []:
            source = str(entry.get("source") or "linked")
            if source == "embedded" and not lore_cfg.get("embeddedWorldbook", True): continue
            if source == "linked" and not lore_cfg.get("linkedBooks", True): continue
            if source == "global" and not lore_cfg.get("globalBooks", True): continue
            if trigger_mode != "all":
                strategy = str(entry.get("strategy") or "").strip().lower()
                always_on = (not strategy) or strategy.startswith("常驻") or "constant" in strategy or strategy in ("always", "always_on", "always-on", "permanent")
                if not always_on:
                    keywords = [str(k).strip().lower() for k in (entry.get("keywords") or []) if str(k).strip()]
                    if not keywords or not any(k in query for k in keywords): continue
            tag = {"embedded": "内置世界书", "linked": "关联世界书", "global": "全局世界书"}.get(source, "世界设定")
            line = f"【{tag} · {entry.get('bookName', '')} · {entry.get('title', '')}】{entry.get('content', '')}"
            if total + len(line) > budget and out: break
            out.append(line); total += len(line) + 1
        return "\n".join(out) or "（本轮没有命中的世界书条目）"

    def _scene_lines(self) -> list[str]:
        world = self.world; locs = world.get("locations") or {}; scene = self.config.get("scene") or {}
        cur = scene.get("locationId") or (world.get("scene") or {}).get("locationId") or ""
        loc_lines = []
        for lid, loc in locs.items():
            edges = "、".join(f"{locs.get(e['to'], {}).get('name', e['to'])}({e['to']}, {e['cost']}刻)" for e in loc.get("adjacent") or [])
            loc_lines.append(f"- {loc.get('name')} [{lid}]：{loc.get('description') or ''}；可前往：{edges or '（无相邻地点）'}")
        env = world.get("environment") or {}
        return [f"世界时间：{world_clock_label(world)}（第 {world.get('tick')} 刻，每刻 {world.get('clock', {}).get('tickMinutes', 10)} 分钟）", f"环境：天气 {env.get('weather', '')}，光线 {env.get('lighting', '')}，场景 {scene.get('title', '')}（{(world.get('scene') or {}).get('locationId', '')}）：{scene.get('description', '')}", "地点图：", *loc_lines]

    def _memory_lines(self, actor_id: str, ch: dict[str, Any], goal: str) -> list[str]:
        from .memory import normalize_memory_config
        mcfg = normalize_memory_config(self.config)
        scene = self.config.get("scene") or {}
        recent = self._recent_lines(4, 1600)
        query = " ".join(x for x in [str(ch.get("name") or ""), str(goal or ""), str(scene.get("title") or ""), str((scene or {}).get("description") or ""), " ".join(recent[-2:])] if x)
        try:
            res = self.runtime.memory.retrieve(self.sid, actor_id, query, top_k=int(mcfg.get("topK") or 4), threshold=float(mcfg.get("threshold") or 0.42), config=self.config, current_tick=int(self.world.get("tick") or 0))
            lines = []
            for h in res.get("hits") or []:
                tag = {"fact": "事实", "character_belief": "角色认知", "speculation": "推测", "rumor": "传闻"}.get(h.get("memoryType"), h.get("memoryType") or "记忆")
                verified = "已确认" if h.get("confirmed") else "未确认"
                lines.append(f"【{tag} · {verified} · 置信 {float(h.get('confidence') or 0):.2f} · 相关度 {float(h.get('score') or 0):.2f}】{h.get('content')}")
            return lines or ["（没有与你当前处境相关的长期记忆）"]
        except Exception as exc:
            return [f"（长期记忆暂时不可用，已退化为仅凭当前场景；{str(exc)[:120]}）"]

    def _character_messages(self, actor_id: str, *, correction: str = "") -> list[dict[str, str]]:
        world = self.world; ch = world["characters"][actor_id]; card = self._runtime_of(actor_id)
        chars = world.get("characters") or {}; cur_loc = ch.get("location")
        same = [f"{c.get('name')}（{cid}）" for cid, c in chars.items() if cid not in (actor_id, "player") and c.get("location") == cur_loc]
        others = [f"{c.get('name')}（{cid}）在 {c.get('location')}" for cid, c in chars.items() if cid not in (actor_id, "player") and c.get("location") != cur_loc]
        goal = ch.get("goal") or next((p.get("title") for p in (world.get("plots") or {}).values() if p.get("status") in ("active", "open")), "") or "追随自己的欲望与判断，主动让处境、关系或谜团发生具体变化"
        system = "\n".join([
            ROLE_MARKER.format(role="character"),
            "你是 ITavern 世界模拟引擎中的「角色决策模型」。你只代表这一名角色独立决定本刻想尝试的行动；不写演出正文，不替玩家行动，也不知道其他角色本刻正在想什么。你的提议只是候选，将由确定性规则统一结算，可能失败或被阻止。",
            f"角色：{card.get('name') or ch.get('name')}（{actor_id}）",
            *self._card_lines(card),
            *self._scene_lines(),
            f"玩家：{(self.config.get('player') or {}).get('name') or '玩家'}。{(self.config.get('player') or {}).get('description') or ''}（可能在 {chars.get('player', {}).get('location', '')}）",
            f"你当前所在：{cur_loc}；神情：{ch.get('expression') or ''}（{ch.get('emotion') or 'calm'}）；目标：{goal}；上一行动：{ch.get('lastAction') or '尚未行动'}；状态：{'空闲' if int(ch.get('busyUntilTick') or 0) <= int(world.get('tick') or 0) else '忙碌至第 ' + str(ch.get('busyUntilTick')) + ' 刻'}。",
            "你是拥有自己目标、判断与行动能力的角色，不是等待玩家下指令的客服或问答助手。每刻都应基于自己的目标、关系与当前处境，主动做出具体、可结算的行动，让情节持续向前发展。",
            "除玩家明确要求确认或必须由玩家本人决定的事项外，不要用「你想怎么做？」「你打算去哪里？」「需要我帮你吗？」「要不要我……？」之类问题把推进责任交还玩家。遇到信息歧义时，在自己的权限内选择最符合性格与利益的判断并先行动；你可以邀请、试探、推动或制造事件，但不得替玩家做决定、不得编造玩家未说过的行动、不得改变未裁定的世界事实。",
            "优先给出有意图的具体动作或带下一步势头的对白，而非空泛观察、原地等待或连续追问。即使玩家只给出简短或模糊的行动，你也应主动延续自己的故事线，让其他角色与玩家有可回应的新变化。",
            f"同地点的其他角色：{'、'.join(same) or '无'}。其他角色位置：{'；'.join(others) or '无'}。角色ID与地点ID以方括号/括号内原文为准。",
            f"相关世界设定：\n{self._lore_text(3200, extra_query=str(ch.get('name') or '') + ' ' + goal)}",
            "长期记忆（只检索你可见的：你亲历/所属阵营/公开/你作为认知主体的记录；推测与传闻未确认时谨慎对待，不要当作世界真相当成已发生事实）：\n" + "\n".join(self._memory_lines(actor_id, ch, goal)),
            f"最近已发生的正典记录（只读，按时间顺序；最后一刻之前的事均已发生）：\n" + ("\n".join(self._recent_lines(int(self.config['runtime'].get('recentEvents') or 24))) or "（尚未开始）"),
            "规则：只输出一个 JSON 对象，不要 markdown 代码块、解释或旁白正文。字段：",
            "intent: speak | act | move | observe | retreat | end 之一。",
            "action: 简短舞台动作（speak 可为空；act/observe/retreat/end 可填）；dialogue: 想说出的对白（可为空）；emotion: calm|tense|warm|sad|angry|surprised|guarded|amused|fearful|tired；target: 可选，角色ID（如 \"b\"）或地点ID（move 必须是相邻地点ID）；duration: 可选的期望耗时 1..240 刻（move 的实际耗时强制取路程）；priority: 可选 0..100（越高越先结算）；tags: 可选数组，只能从 comfort, help, assist, praise, apologize, threaten, insult, block_move 中选（block_move 仅 act 且目标为正在移动的角色时生效）；reason: 一句私心动机（不入正典）。",
            "不要编造不在你视角中的信息；若只想等待可选 observe 或 end。",
        ])
        user = f"现在是第 {world.get('tick')} 刻（{world_clock_label(world)}）。请以「{ch.get('name')}」的身份给出本刻的提议 JSON。" + (f"\n上一次输出未通过校验：{correction}。请只输出一个合法 JSON 对象。" if correction else "")
        return [{"role": "system", "content": system}, {"role": "user", "content": user}]

    def _eligible_actors_now(self, world: dict[str, Any] | None = None) -> list[str]:
        world = world if world is not None else self.world
        cooldowns = self.state.get("showCooldowns") if isinstance(self.state.get("showCooldowns"), dict) else {}
        now = time.time()
        return [aid for aid in WorldTickScheduler.eligible_actors(world) if float(cooldowns.get(aid) or 0) <= now]

    def _director_due_now(self, world: dict[str, Any] | None = None) -> bool:
        world = world if world is not None else self.world
        rt = self.config["runtime"]
        if not (self.config.get("resolvedRoutes") or {}).get("director"):
            return False
        show_meta = self.state.get("show") or {}
        last = show_meta.get("lastDirectorTick")
        tick = int(world.get("tick") or 0)
        interventions = int((world.get("metrics") or {}).get("directorInterventions") or 0)
        return interventions < int(rt.get("directorMaxInterventions") or 0) and (last is None or tick - int(last) >= int(rt.get("directorEveryTicks") or 4))

    def _director_messages(self, *, correction: str = "", eligible_ids: list[str] | None = None, intervention_due: bool = False, max_chars: int | None = None) -> list[dict[str, str]]:
        world = self.world; env = world.get("environment") or {}; chars = world.get("characters") or {}; locs = world.get("locations") or {}
        eligible_ids = list(self._eligible_actors_now(world) if eligible_ids is None else eligible_ids)
        cooldowns = self.state.get("showCooldowns") if isinstance(self.state.get("showCooldowns"), dict) else {}
        tick = int(world.get("tick") or 0); now = time.time()
        plots = [f"- {p['id']}（{p.get('kind')} · {p.get('status')} · 进度 {p.get('progress')}% · 优先级 {p.get('priority')}）：{p.get('title')} {p.get('note') or ''}" for p in (world.get("plots") or {}).values()]
        actor_lines: list[str] = []
        for aid in eligible_ids:
            ch = chars.get(aid)
            if not isinstance(ch, dict):
                continue
            loc_id = str(ch.get("location") or "")
            loc_name = (locs.get(loc_id) or {}).get("name") or loc_id
            cooldown_left = max(0.0, float(cooldowns.get(aid) or 0) - now)
            actor_lines.append(
                f"- {aid}｜{ch.get('name') or aid}｜地点：{loc_name}（{loc_id}）｜神情：{ch.get('expression') or ''}（{ch.get('emotion') or 'calm'}）"
                f"｜目标：{str(ch.get('goal') or '（未设定，按性格与处境推断）')[:220]}｜最近行动：{str(ch.get('lastAction') or '尚未行动')[:260]}"
                f"｜忙碌至第 {int(ch.get('busyUntilTick') or 0)} 刻（当前第 {tick} 刻，本刻空闲）｜墙钟冷却剩余 {cooldown_left:.1f} 秒"
            )
        unavailable: list[str] = []
        for cid, ch in chars.items():
            if cid == "player" or not isinstance(ch, dict) or ch.get("isPlayer") or cid in eligible_ids or not ch.get("active", True):
                continue
            if int(ch.get("busyUntilTick") or 0) > tick:
                unavailable.append(f"{cid}（忙碌至第 {ch.get('busyUntilTick')} 刻）")
            elif float(cooldowns.get(cid) or 0) > now:
                unavailable.append(f"{cid}（墙钟冷却剩余 {float(cooldowns.get(cid) or 0) - now:.1f} 秒）")
        lines = [
            ROLE_MARKER.format(role="director"),
            "你是 ITavern 世界演出的导演模型。每一刻你都要先决定『这一拍由哪些角色行动』（选角），随后只有被选中的角色会各自调用角色决策模型；在少数允许干预的低频节点，你还可以决定是否做一次克制的环境/剧情干预。你不能替角色行动、不能直接修改世界状态、不能生成旁白正文；输出必须通过校验，否则会被重试或回退。",
            *self._scene_lines(),
            f"当前环境：天气 {env.get('weather', '')}，光线 {env.get('lighting', '')}，氛围 {env.get('ambient', '')}。",
            "剧情线程：\n" + ("\n".join(plots) or "（暂无剧情线程）"),
            "最近正典记录（只读，按时间顺序）：\n" + ("\n".join(self._recent_lines(14, 5200)) or "（暂无）"),
            "本刻合格且可选的角色（只能从此处列出的 ID 中选择）：\n" + ("\n".join(actor_lines) or "（本刻没有合格角色）"),
        ]
        if unavailable:
            lines.append("本刻不可选（未知、忙碌、冷却中或未激活的 ID 一律不得出现在 actors 中）：" + "、".join(unavailable[:40]))
        lines.append("选角标准：依据当下剧情需要、角色目标、关系、线索与最近正典，选出这一刻真正有具体行动动机、能推动局面的角色。人数完全由剧情需要决定，没有固定人数上限；不要默认全选，也不要按顺序轮值。有合格角色时至少选择 1 名；没有合格角色时 actors 为 []。未被选中的角色保持原状态、本刻不做决策。")
        if eligible_ids and max_chars is not None and max_chars < len(eligible_ids):
            lines.append(f"本拍角色模型调用预算的硬上限只允许选择至多 {max(1, int(max_chars))} 名角色；这是安全预算，不是固定人数要求，请在此范围内按剧情需要选角。")
        lines.append("输出格式：只输出一个 JSON 对象，不要 markdown、解释或正文。必须包含 \"actors\": [角色ID, ...]（数组元素为上方列表里的原始ID；不得重复，不得包含未知/忙碌/冷却中/未列出的ID）。")
        if intervention_due:
            lines.append("本刻是允许轻度导演干预的低频节点。若确实需要，可与选角写在同一个 JSON 中：{\"actors\":[\"a\"],\"intervene\":false} 表示只选角不干预；环境干预加 {\"interventionKind\":\"environment\",\"summary\":\"简短理由\",\"changes\":{\"weather\":\"rain\",\"lighting\":\"dusk\",\"ambient\":\"...\"}}（可用字段 weather/lighting/ambient/label）；剧情干预加 {\"interventionKind\":\"plot\",\"summary\":\"简短理由\",\"plot\":{\"plotId\":\"...\",\"title\":\"...\",\"kind\":\"main|side|random\",\"status\":\"open|active|resolved|failed\",\"progressDelta\":0,\"priority\":50,\"note\":\"...\"}}。干预必须克制、有明确动机，不要为了填字段而干预。")
        else:
            lines.append("本刻未到导演干预节点：只做选角，不要干预；\"intervene\" 必须为 false，且不要输出 changes、plot、interventionKind 或 intervention。例如 {\"actors\":[\"a\",\"b\"],\"intervene\":false}。")
        system = "\n".join(lines)
        user = f"世界刻 {tick}（{world_clock_label(world)}）。请先选出本刻应当行动的角色，写入 actors 数组" + ("，再判断是否需要一次克制的导演干预。" if intervention_due else "；本刻不做导演干预。") + (f"\n上一次输出未通过校验：{correction}。请只输出合法 JSON。" if correction else "")
        return [{"role": "system", "content": system}, {"role": "user", "content": user}]

    def _narrator_messages(self, facts: list[str], evidence: list[dict[str, Any]], main_actor: str) -> list[dict[str, str]]:
        world = self.world; cards = {c["id"]: c for c in self.config.get("cast") or []}
        actor_ids = []
        for ev in evidence:
            aid = ev.get("actorId") or (ev.get("payload") or {}).get("from")
            if aid in cards and aid not in actor_ids: actor_ids.append(aid)
        card_lines: list[str] = []
        for aid in actor_ids[:4]:
            card_lines.append(f"【{cards[aid].get('name')}】")
            card_lines.extend(self._card_lines(cards[aid])[:5])
        world_tree = self.config.get("worldTree") if isinstance(self.config.get("worldTree"), dict) else {}
        tree_lines: list[str] = []
        if world_tree.get("name"):
            tree_lines = [
                f"主卡「{world_tree.get('name')}」是开场、世界设定与叙述气质的唯一主来源。",
                *([] if not world_tree.get("styleText") else ["主卡风格参考（只学口吻与氛围，不增加未裁定事实）：" + str(world_tree.get("styleText"))[:2200]]),
                *([] if not world_tree.get("openingText") else ["主卡开场气质参考（不要逐字复述）：" + str(world_tree.get("openingText"))[:900]]),
            ]
        system = "\n".join([
            ROLE_MARKER.format(role="narrator"),
            "你是 ITavern 的旁白/演出表达模型。你只能描述下方已经由 Arbiter 裁定的事件事实，把它们渲染成连贯、克制、有画面感的中文正文（约 50–220 字）。",
            "绝对规则：不得新增、改变或省略关键事实；不得让人物移动到未结算的地点、不得改变关系数值/剧情状态/时间/环境；不得替玩家做决定或编造未结算的对白；结算为行动失败/被阻挡的角色只能描写其尝试失败，不能写成成功；不要 JSON、标题、列表、Markdown 或元说明。用「」包裹对白。",
            "以单张故事卡的方式续写当前这一幕，让行动带来新的局面与可延续的钩子，不要把推动剧情的责任用提问丢回给玩家。",
            *tree_lines,
            *self._scene_lines(),
            f"玩家：{(self.config.get('player') or {}).get('name') or '玩家'}。",
            "演出角色语气参考（仅用于把握表演风格，不能改变事实）：", *card_lines,
            f"相关世界设定：\n{self._lore_text(1800, extra_query=' '.join(facts[:6]))}",
            f"此前旁白（只读，不要重复）：\n" + ("\n".join([l for l in self._recent_lines(8, 2800) if l.startswith('[旁白]')]) or "（无）"),
        ])
        user = "本刻已裁定事实（唯一依据）：\n" + "\n".join(f"- {f}" for f in facts) + "\n\n请只输出描述这些事实的演出正文。"
        return [{"role": "system", "content": system}, {"role": "user", "content": user}]

    # ---------- proposal producers ----------
    async def _propose_character(self, actor_id: str, epoch: int) -> dict[str, Any]:
        rt = self.config["runtime"]; retries = int(rt.get("decisionRetries") or 0); correction = ""
        tick_id = self._current_tick_id
        route = self.gateway.resolve_route(self.config, "character", actor_id)
        for attempt in range(1, retries + 2):
            if not self._is_current(epoch): raise asyncio.CancelledError()
            messages = await asyncio.to_thread(self._character_messages, actor_id, correction=correction)
            result = await self._call_model("character", messages, actor_id, tick_id, attempt=attempt, stream=False, route=route)
            if not self._is_current(epoch): raise asyncio.CancelledError()
            try:
                obj = _extract_json(str(result.get("content") or ""))
                raw = {"intent": str(obj.get("intent") or "").strip().lower(), "emotion": str(obj.get("emotion") or "calm").strip().lower(), "action": obj.get("action") or "", "dialogue": obj.get("dialogue") or "", "target": obj.get("target"), "duration": obj.get("duration"), "priority": obj.get("priority"), "tags": obj.get("tags") or []}
                if _is_idle_question(raw) and attempt <= retries:
                    correction = "不要用问题把剧情推进责任交还玩家。请改成符合你性格与目标的主动行动，或带有明确意图、能推动局面的具体对白。"
                    continue
                # structural validation against the planning snapshot; semantic failures still belong to the Arbiter
                test = normalize_proposal({"proposalId": f"check-{actor_id}", "kind": "character.action", "actorId": actor_id, "baseVersion": self.world.get("version"), "tickId": tick_id, **{k: v for k, v in raw.items() if v is not None}}, self.world)
                return raw
            except (ValueError, ProposalError) as exc:
                correction = str(exc)
                if attempt > retries:
                    raise RuntimeError(f"角色决策校验失败：{correction}") from exc
        raise RuntimeError("角色决策校验失败")

    async def _director_plan(self, epoch: int, *, eligible_ids: list[str], intervention_due: bool, max_chars: int | None = None) -> dict[str, Any]:
        """One director call per tick: casting every tick plus an optional low-frequency intervention. Never raises for bad model output."""
        rt = self.config["runtime"]; retries = int(rt.get("decisionRetries") or 0); correction = ""
        tick_id = self._current_tick_id
        fallback = {"actors": [], "intervention": None, "source": "fallback", "fallback": True, "summary": "", "reason": ""}
        try:
            route = self.gateway.resolve_route(self.config, "director")
        except StageModelError as exc:
            return {**fallback, "reason": "route_unavailable", "summary": f"导演路由不可用（{exc.message}），本拍已回退为确定性轮转选角"}
        eligible_set = set(eligible_ids)
        max_calls = int(rt["maxCallsPerBeat"])
        remaining_before = max(0, max_calls - self.calls_this_tick)
        # Keep enough call budget for the fallback actor (if any) plus the narrator even if every director attempt fails.
        reserve = 2 if eligible_ids else 1
        attempts_allowed = min(retries + 1, remaining_before - reserve)
        if attempts_allowed <= 0:
            return {**fallback, "reason": "budget_calls_per_beat", "summary": "本拍模型调用预算不足，已回退为确定性轮转选角"}
        last_error = ""
        for attempt in range(1, attempts_allowed + 1):
            if not self._is_current(epoch):
                raise asyncio.CancelledError()
            remaining_now = max(0, max_calls - self.calls_this_tick)
            allowed_chars = max(0, remaining_now - 2) if eligible_ids else 0
            prompt_max = allowed_chars if max_chars is None else min(int(max_chars), allowed_chars)
            try:
                messages = await asyncio.to_thread(self._director_messages, correction=correction, eligible_ids=eligible_ids, intervention_due=intervention_due, max_chars=prompt_max if eligible_ids else None)
                result = await self._call_model("director", messages, "director", tick_id, attempt=attempt, stream=False, route=route)
            except asyncio.CancelledError:
                raise
            except (StageModelError, ShowBudgetError) as exc:
                last_error = str(getattr(exc, "message", None) or exc)
                if isinstance(exc, ShowBudgetError):
                    break
                correction = f"上一次导演调用失败：{last_error[:200]}。请只输出合法 JSON。"
                continue
            if not self._is_current(epoch):
                raise asyncio.CancelledError()
            try:
                obj = _extract_json(str(result.get("content") or ""))
                raw_actors = obj.get("actors")
                if not isinstance(raw_actors, list):
                    raise ValueError("导演输出缺少 actors 数组（即使没有合格角色也必须输出 []）")
                actors: list[str] = []
                for raw_id in raw_actors:
                    if not isinstance(raw_id, str) or not raw_id.strip():
                        raise ValueError("actors 只能包含角色ID字符串")
                    aid = raw_id.strip()
                    if aid in actors:
                        raise ValueError(f"actors 中角色「{aid}」重复，请去重")
                    if aid not in eligible_set:
                        known = aid in (self.world.get("characters") or {})
                        raise ValueError(f"角色「{aid}」" + ("本刻忙碌、冷却中或未激活，不能入选；请只从合格列表选择" if known else "不在合格角色列表或不存在"))
                    actors.append(aid)
                if eligible_ids and not actors:
                    raise ValueError("本刻有合格角色，至少选择 1 名角色行动")
                if actors and len(actors) > allowed_chars:
                    raise ValueError(f"选角 {len(actors)} 名超过本拍剩余调用预算允许的 {max(1, allowed_chars)} 名，请减少到不超过 {max(1, allowed_chars)} 名")
                intervention: dict[str, Any] | None = None
                if intervention_due:
                    has_intervention = obj.get("intervene") is not False and (
                        obj.get("intervene") is True or bool(obj.get("interventionKind")) or obj.get("intervention") is not None
                        or obj.get("changes") is not None or obj.get("plot") is not None or obj.get("kind") in ("environment", "plot")
                        or obj.get("intervention") in ("environment", "plot")
                    )
                    if has_intervention:
                        raw = {"interventionKind": obj.get("interventionKind") or obj.get("intervention") or obj.get("kind"), "summary": obj.get("summary") or "", "changes": obj.get("changes"), "plot": obj.get("plot")}
                        normalize_proposal({"proposalId": "check-director", "kind": "director.intervention", "actorId": "director", "baseVersion": self.world.get("version"), "tickId": tick_id, "tick": int(self.world.get("tick") or 0), **raw}, self.world)
                        intervention = raw
                return {"actors": actors, "intervention": intervention, "source": "director", "fallback": False, "summary": "", "reason": ""}
            except (ValueError, ProposalError) as exc:
                last_error = str(getattr(exc, "message", None) or exc)
                correction = last_error
                continue
        return {**fallback, "reason": "invalid_or_failed", "summary": "导演选角不可用或未通过校验，本拍已回退为确定性轮转选角" + (f"（{last_error[:160]}）" if last_error else "")}

    async def _propose_director(self, epoch: int) -> dict[str, Any]:
        """Compatibility wrapper for legacy callers/tests: returns raw intervention or {"__skip": True}."""
        eligible = self._eligible_actors_now()
        rt = self.config["runtime"]
        max_chars = max(0, int(rt["maxCallsPerBeat"]) - self.calls_this_tick - 2)
        plan = await self._director_plan(epoch, eligible_ids=eligible, intervention_due=self._director_due_now(), max_chars=max_chars)
        if plan.get("fallback") or not plan.get("intervention"):
            return {"__skip": True}
        return plan["intervention"]

    # ---------- one simulation cycle ----------
    async def _run_tick(self) -> str:
        epoch = self.epoch; rt = self.config["runtime"]; world = self.store.get_world(self.sid) or self.world
        # Per-session tickMinutes is applied to the planning snapshot before every settlement, including mid-session changes.
        world["clock"] = {**(world.get("clock") or {}), "tickMinutes": int(rt["tickMinutes"])}
        self.world = world
        tick_id = new_id("tick"); self._current_tick_id = tick_id
        base_version = int(world.get("version") or 0); tick = int(world.get("tick") or 0)
        self.calls_this_tick = 0
        usage = self.state.setdefault("usage", {"promptTokens": 0, "completionTokens": 0, "totalTokens": 0, "cachedTokens": 0})
        self.tick_tokens_start = int(usage.get("totalTokens") or 0)
        pacing = self._pacing()
        # Per-character wall-clock cooldown: if actors are world-ready but all still cooling down (and no pending player/director),
        # wait without opening a tick or busy-spinning clock-only commits.
        pre_meta = self.state.get("show") or {}
        ready_all = WorldTickScheduler.eligible_actors(world)
        pre_cd = self.state.get("showCooldowns") if isinstance(self.state.get("showCooldowns"), dict) else {}
        now_pre = time.time()
        ready_after_cd = [a for a in ready_all if float(pre_cd.get(a) or 0) <= now_pre]
        if ready_all and not ready_after_cd and not self.pending_players and not self._director_due_now(world):
            wait_s = min(float(pre_cd.get(a) or 0) - now_pre for a in ready_all)
            await asyncio.sleep(max(0.02, min(max(wait_s, 0.0) + 0.01, 1.0)))
            if pacing.get("auto"):
                pacing["phase"] = "waiting"
                pacing["nextTickAt"] = time.time() + max(0.02, min(float(rt["tickIntervalSeconds"]), max(wait_s, 0.0) + 0.01))
                self.state["pacing"] = pacing
                self.runtime.save_actor_state(self.sid, self.state)
                self._publish_status()
            return "continue"
        pacing.update({"tickIntervalSeconds": float(rt["tickIntervalSeconds"]), "tickMinutes": int(rt["tickMinutes"]), "phase": "running", "nextTickAt": None})
        self.state["pacing"] = pacing
        self.state["error"] = ""
        # Start-of-tick checkpoint is wrapper state only; canonical records change solely at settlement commit.
        self.runtime.save_actor_state(self.sid, self.state)
        self._publish_status()
        try:
            self.store.begin_tick(self.sid, tick_id, base_version=base_version)
        except StageTickError as exc:
            if exc.code == "tick_in_progress":
                # Another writer/crash residue: recover our own open tick then retry with a fresh tick id.
                self.store.recover_incomplete_ticks(self.sid)
                tick_id = new_id("tick"); self._current_tick_id = tick_id
                self.store.begin_tick(self.sid, tick_id, base_version=base_version)
            else:
                raise
        try:
            show_meta = copy.deepcopy(self.state.get("show") or {})
            eligible_set = set(self._eligible_actors_now(world))
            eligible = sorted(eligible_set)
            cooldowns = dict(self.state.get("showCooldowns") or {}) if isinstance(self.state.get("showCooldowns"), dict) else {}
            max_calls = int(rt["maxCallsPerBeat"])
            rotation = int(show_meta.get("rotation") or 0)
            director_available = bool((self.config.get("resolvedRoutes") or {}).get("director"))
            intervention_due = director_available and self._director_due_now(world)
            remaining_calls = max(0, max_calls - self.calls_this_tick)
            call_director = director_available and (bool(eligible) or intervention_due)
            fallback_summary = ""
            if call_director and remaining_calls < (3 if eligible else 2):
                call_director = False
                fallback_summary = "本拍模型调用预算不足，已使用确定性轮转选角"
            plan: dict[str, Any] | None = None
            if call_director:
                plan = await self._director_plan(epoch, eligible_ids=eligible, intervention_due=intervention_due, max_chars=max(0, remaining_calls - 2) if eligible else None)
                if not self._is_current(epoch):
                    raise asyncio.CancelledError()
            if plan is not None and not plan.get("fallback"):
                chosen_actors = list(plan.get("actors") or [])
                selection_source = "director"
            else:
                if plan is not None:
                    fallback_summary = str(plan.get("summary") or "导演选角不可用，已回退为确定性轮转选角")
                elif not fallback_summary:
                    fallback_summary = "导演路由不可用，本拍已回退为确定性轮转选角" if not director_available else "本刻没有合格角色可行动"
                chosen_actors = []
                if eligible:
                    chosen_actors = [eligible[rotation % len(eligible)]]
                    rotation = (rotation + 1) % len(eligible)
                    show_meta["rotation"] = rotation
                selection_source = "fallback"
            # Defense in depth: only eligible, unique character IDs can ever reach a character decision model.
            chosen_actors = [aid for i, aid in enumerate(chosen_actors) if aid in eligible_set and aid not in chosen_actors[:i]]
            if selection_source == "director":
                names = [str((world.get("characters") or {}).get(aid, {}).get("name") or aid) for aid in chosen_actors]
                selection_summary = "导演选定 " + ("、".join(names) if names else "（本刻无角色行动）")
            elif chosen_actors:
                name = str((world.get("characters") or {}).get(chosen_actors[0], {}).get("name") or chosen_actors[0])
                selection_summary = fallback_summary + f"；本拍由 {name} 行动"
            else:
                selection_summary = fallback_summary
            selection = {"source": selection_source, "actorIds": list(chosen_actors), "summary": selection_summary, "at": time.time()}
            if selection_source == "fallback" and chosen_actors:
                self._publish_notice(selection_summary, "director_fallback")
            requests: list[dict[str, Any]] = []
            for aid in chosen_actors:
                requests.append({"actorId": aid, "kind": "character.action", "call": (lambda aid=aid: self._propose_character(aid, epoch))})
            # Only director-selected actors get a character decision call; unselected characters make zero model calls this tick.
            batch = await gather_proposals(world, tick_id, requests, timeout=float(rt.get("proposalTimeout") or 45), max_concurrent=max(1, len(requests)), is_current=lambda: self._is_current(epoch), on_record=lambda rec: self.store.record_proposal(self.sid, tick_id, rec))
            if not self._is_current(epoch):
                raise asyncio.CancelledError()
            # Record cooldowns for actors that actually consumed a character call this tick.
            if chosen_actors and float(rt.get("characterCooldownSeconds") or 0) > 0:
                cd = float(rt.get("characterCooldownSeconds") or 0)
                cooldowns = {**cooldowns, **{aid: time.time() + cd for aid in chosen_actors}}
                self.state["showCooldowns"] = cooldowns
            proposals = list(batch["accepted"])
            # A single director call provides casting every tick and (only on due low-frequency nodes) an optional intervention proposal.
            if plan is not None and not plan.get("fallback") and intervention_due:
                director_pid = f"prop-{tick_id}-director"[:120]
                raw_intervention = plan.get("intervention")
                if raw_intervention:
                    try:
                        dp = normalize_proposal({"proposalId": director_pid, "kind": "director.intervention", "actorId": "director", "baseVersion": base_version, "tickId": tick_id, "tick": tick, **raw_intervention}, world)
                        proposals.append(dp)
                        self.store.record_proposal(self.sid, tick_id, {"proposalId": director_pid, "actorId": "director", "baseVersion": base_version, "status": "accepted", "proposal": dp})
                    except ProposalError as exc:
                        self.store.record_proposal(self.sid, tick_id, {"proposalId": director_pid, "actorId": "director", "baseVersion": base_version, "status": "rejected", "reason": exc.message, "proposal": raw_intervention})
                        self._publish_notice(f"导演干预未通过规则校验，本拍仅保留选角：{exc.message}", "director_intervention_rejected")
                else:
                    self.store.record_proposal(self.sid, tick_id, {"proposalId": director_pid, "actorId": "director", "baseVersion": base_version, "status": "skipped", "reason": "no_intervention", "proposal": {"kind": "director.intervention"}})
                show_meta["lastDirectorTick"] = tick
            # Pending player input becomes a proposal in this same tick/atomic settlement.
            player_cmds: list[dict[str, Any]] = []
            for pending in list(self.pending_players):
                try:
                    p = normalize_proposal({"proposalId": f"prop-{tick_id}-player", "kind": "player.action", "actorId": "player", "baseVersion": base_version, "tickId": tick_id, "tick": tick, "intent": "act", "action": pending["content"], "priority": 60, "interject": bool(pending.get("interject"))}, world)
                    proposals.append(p); player_cmds.append(pending)
                except ProposalError as exc:
                    self.store.update_command(self.sid, str(pending["commandId"]), status="error", error=exc.message)
            settlement = SimulationEngine.settle_tick(world, proposals, tick_id)
            evidence = [e for e in settlement.events if e.get("type") not in ("time.advanced", "runtime.paused", "runtime.resumed", "runtime.interrupted", "runtime.notice", "runtime.error")]
            rejected_model = [r for r in batch["rejected"] if r.get("status") in ("rejected", "expired") and r.get("proposalId") != "prop-check"]
            if rejected_model:
                for rj in rejected_model:
                    self._publish_notice(f"提议未采用（{rj.get('actorId') or '?'}）：{rj.get('reason') or rj.get('code') or '未知原因'}", "proposal_rejected")
            if not evidence:
                # Clock-only cycles (everyone busy) or all character model calls failed/degraded.
                if chosen_actors:
                    # No valid action was produced by any character model: do not spin burning calls; pause in error.
                    self.store.abort_tick(self.sid, tick_id, "no valid proposals")
                    reasons = "；".join(sorted({str(r.get("reason") or r.get("code") or "") for r in rejected_model}))[:500]
                    raise StageModelError("本刻没有产生可结算的角色行动" + (f"：{reasons}" if reasons else "（模型未返回有效提议）"), 422)
                now_done = time.time()
                no_active = not any(ch.get("active", True) and not ch.get("isPlayer") for ch in (world.get("characters") or {}).values())
                p = self._pacing()
                p["tickIntervalSeconds"] = float(rt["tickIntervalSeconds"]); p["tickMinutes"] = int(rt["tickMinutes"])
                p["lastTickAt"] = now_done; p["lastSelection"] = copy.deepcopy(selection)
                continue_auto = bool(p.get("auto")) and not no_active and (bool(p.get("indefinite")) or int(self.state.get("autoBeats") or 0) < int(rt["maxAutoBeats"]))
                if continue_auto:
                    status_next = "running"
                    p.update({"auto": True, "phase": "waiting", "nextTickAt": now_done + float(rt["tickIntervalSeconds"])})
                else:
                    status_next = "waiting_player"
                    p.update({"auto": False, "indefinite": False, "phase": "idle", "nextTickAt": None})
                self.state["pacing"] = p
                res = self.store.commit_world_tick(self.sid, tick_id, base_version, settlement.events, input_hash=input_digest(world, tick_id, proposals), status=status_next, error="", state_patch={"show": show_meta, "status": status_next, "pacing": copy.deepcopy(p), "sim": world, "error": ""})
                if no_active and self.pending_players:
                    for pc in self.pending_players:
                        self.store.update_command(self.sid, str(pc["commandId"]), status="done", accepted_seq=res.get("commitSeq"))
                    self.pending_players = []
                self._apply_result_state(res, res["world"]); self._publish_events(res["events"]); self._publish_status()
                return "continue" if continue_auto else "stop"

            # Narrator reads only settled evidence; draft is transient and never canonical.
            beat_id = new_id("beat")
            facts = [line for line in (_fact_line(e) for e in evidence) if line]
            main_actor = next((e.get("actorId") for e in evidence if e.get("actorId") in (world.get("characters") or {}) and e.get("actorId") != "player"), next((e.get("actorId") for e in evidence if e.get("actorId") in (world.get("characters") or {})), "narrator"))
            main_ch = world["characters"].get(main_actor) or {"name": "旁白", "emotion": "calm", "expression": ""}
            main_card = next((c for c in (self.config.get("cast") or []) if c.get("id") == main_actor), {}) or {}
            draft = {"beatId": beat_id, "draftType": "narrative.draft", "engine": "world", "tickId": tick_id, "actorId": main_actor, "actorName": main_ch.get("name") or "旁白", "actorGlyph": main_card.get("glyph") or main_ch.get("glyph") or (main_ch.get("name") or "旁")[:1], "actorTone": main_card.get("tone") or main_ch.get("tone") or "paper", "intent": "narrate", "emotion": main_ch.get("emotion") or "calm", "emotionLabel": EMOTIONS.get(main_ch.get("emotion") or "calm", main_ch.get("emotion") or ""), "action": "", "dialogue": "", "target": None, "tick": int(world.get("tick") or 0), "nextTick": int(settlement.world.get("tick") or 0), "clockLabel": world_clock_label(world), "text": ""}
            self.draft = draft
            self._publish_transient("beat.start", {k: v for k, v in draft.items() if k != "text"})
            self._set_presence()
            narrator_messages = self._narrator_messages(facts, evidence, main_actor)
            narrator_ok = False; narrator_text = ""; narrator_error = ""
            async def _on_delta(delta: str, accumulated: str, _u: Any) -> None:
                if self.closed or epoch != self.epoch or not self.draft or self.draft.get("beatId") != beat_id: return
                self.draft["text"] = accumulated
                self._set_presence()
                self._publish_transient("beat.delta", {"beatId": beat_id, "actorId": main_actor, "actorName": draft["actorName"], "delta": delta, "text": accumulated})
            try:
                nres = await self._call_model("narrator", narrator_messages, main_actor, tick_id, attempt=1, stream=True, on_delta=_on_delta)
                if not self._is_current(epoch): raise asyncio.CancelledError()
                narrator_text = clean_narration(str(nres.get("content") or ""), 6000)
                if not narrator_text.strip(): raise StageModelError("旁白模型返回了空正文。", 422)
                narrator_ok = True
            except asyncio.CancelledError:
                if self.draft and self.draft.get("beatId") == beat_id:
                    self.draft = None; self._publish_transient("beat.end", {"beatId": beat_id, "cancelled": True, "reason": self.cancel_reason or "cancelled", "draftType": "narrative.draft"}); self._set_presence()
                raise
            except (StageModelError, ShowBudgetError) as exc:
                narrator_error = str(exc)
                if not bool(rt.get("narratorFallback", True)):
                    if self.draft and self.draft.get("beatId") == beat_id:
                        self.draft = None; self._publish_transient("beat.end", {"beatId": beat_id, "cancelled": True, "reason": "error", "draftType": "narrative.draft"}); self._set_presence()
                    raise
                narrator_text = _fallback_narration(evidence)
                narrator_ok = False
                self._publish_notice(f"旁白模型不可用，已用确定性回退描述本刻已裁定事实：{narrator_error}", "narrator_fallback")
            provenance = self._route_prov("narrator")
            narrative_event = {"type": "narrative.committed", "actorId": "narrator", "worldTick": tick, "causationId": tick_id, "correlationId": main_actor if main_actor != "narrator" else None, "visibility": "public", "payload": {"tickId": tick_id, "beatId": beat_id, "text": narrator_text, "actorId": main_actor, "actorName": draft["actorName"], "emotion": main_ch.get("emotion") or "", "expression": main_ch.get("expression") or "", "facts": facts[:30], "beats": [str(e.get("type") or "") + ":" + str(e.get("actorId") or "") for e in evidence][:30], "directorSelection": copy.deepcopy(selection), "provenance": provenance, "fallback": not narrator_ok}}
            final_events = list(settlement.events)
            idx = next((i for i, e in enumerate(final_events) if e.get("type") == "time.advanced"), len(final_events))
            final_events.insert(idx, narrative_event)
            auto_beats = int(self.state.get("autoBeats") or 0) + 1
            beat_count = int(self.state.get("beatCount") or 0) + 1
            now_done = time.time()
            p = self._pacing()
            continue_auto = bool(p.get("auto")) and self.state.get("status") == "running" and (bool(p.get("indefinite")) or auto_beats < int(rt["maxAutoBeats"]))
            p["tickIntervalSeconds"] = float(rt["tickIntervalSeconds"]); p["tickMinutes"] = int(rt["tickMinutes"])
            p["lastTickAt"] = now_done; p["lastSelection"] = copy.deepcopy(selection)
            if continue_auto:
                status_next = "running"
                p.update({"auto": True, "phase": "waiting", "nextTickAt": now_done + float(rt["tickIntervalSeconds"])})
            else:
                status_next = "waiting_player"
                p.update({"auto": False, "indefinite": False, "phase": "idle", "nextTickAt": None})
            self.state["pacing"] = p
            patch = {"autoBeats": auto_beats, "beatCount": beat_count, "show": show_meta, "usage": copy.deepcopy(self.state.get("usage") or {}), "showCooldowns": copy.deepcopy(self.state.get("showCooldowns") or {}), "pacing": copy.deepcopy(p), "sim": world, "error": ""}
            if "showCooldowns" in self.state: patch["showCooldowns"] = copy.deepcopy(self.state["showCooldowns"])
            # Atomically commit domain facts + narrative.committed + time advancement + wrapper counters + pacing schedule.
            res = self.store.commit_world_tick(self.sid, tick_id, base_version, final_events, input_hash=input_digest(world, tick_id, proposals), status=status_next, error="", state_patch=patch)
            self.runtime.kick_indexer(self.sid)
            try:
                committed_narr = next((e for e in res.get("events", []) if e.get("type") == "narrative.committed"), None)
                # Only the committed canonical event (with its assigned seq) feeds optional media generation.
                auto_ids = self.runtime.media.auto_jobs(self.sid, [committed_narr]) if committed_narr else []
                if auto_ids: self.runtime.kick_media(self.sid)
            except Exception:
                pass  # optional media never blocks canonical settlement
            if player_cmds:
                for pc in player_cmds:
                    self.store.update_command(self.sid, str(pc["commandId"]), status="done", accepted_seq=res.get("commitSeq"))
                self.pending_players = []
            self._apply_result_state(res, res["world"])
            self.draft = None
            self._publish_events(res["events"])
            self._publish_transient("beat.end", {"beatId": beat_id, "cancelled": False, "committedSeq": res.get("commitSeq"), "tick": int((res.get("world") or {}).get("tick") or 0), "draftType": "narrative.draft", "fallback": not narrator_ok})
            self._publish_status()
            return "continue" if continue_auto else "stop"
        except asyncio.CancelledError:
            try:
                self.store.abort_tick(self.sid, tick_id, self.cancel_reason or "cancelled")
            except Exception:
                pass
            raise
        except (ShowBudgetError, StageModelError, StaleProposalError):
            try:
                self.store.abort_tick(self.sid, tick_id, "tick failed before commit")
            except Exception:
                pass
            raise


def _event_line(ev: dict[str, Any]) -> str:
    p = ev.get("payload") or {}; kind = ev.get("type", "")
    if kind == "scene.open": return f"[场景] {p.get('title', '')} · {p.get('locationName', p.get('location', ''))} · {p.get('timeLabel', '')}：{p.get('description', '')}"
    if kind == "player.action": return f"[玩家{p.get('playerName') or ''}] {p.get('content', '')}"
    if kind == "narrative.committed": return f"[旁白] {p.get('text', '')}"
    if kind == "character.acted":
        parts = [f"[{p.get('characterName', '')}]", str(p.get('intent', '')), str(p.get('action') or ''), (f"「{p.get('dialogue')}」" if p.get('dialogue') else "")]
        return " ".join(x for x in parts if x).strip()
    if kind == "character.moved": return f"[{p.get('characterName', '')}] 从 {p.get('from')} 移动到 {p.get('to')}（耗时 {p.get('duration')} 刻）"
    if kind == "character.action_failed": return f"[{p.get('characterName', '')}] 未能完成 {p.get('intent', '')}：{p.get('reason', '')}"
    if kind == "character.emotion_changed": return f"[{p.get('characterName', '')}] 神情变为 {p.get('expression', '')}"
    if kind == "relationship.changed": return f"[关系变化] {p.get('from')} → {p.get('to')} {p.get('dimensions', {})}（{p.get('reason', '')}）"
    if kind == "plot.changed": return f"[剧情] {p.get('title', '')}（{p.get('plotId', '')}）状态 {p.get('status', '')}，进度变化 {p.get('progressDelta', 0)}：{p.get('note', '')}"
    if kind == "world.environment_changed": return f"[环境] {p.get('changes', {})}（{p.get('reason', '')}）"
    if kind == "faction.reputation_changed": return f"[阵营] {p.get('factionId', '')} 声望变化 {p.get('delta', 0)}"
    if kind == "time.advanced": return f"[世界时间] 推进到第 {p.get('tick', '')} 刻"
    if kind == "director.intervention": return f"[导演] {p.get('summary', '')}"
    if kind == "schedule.fired": return f"[日程] {p.get('scheduleId', '')} 触发"
    if kind.startswith("runtime."): return f"[运行时] {p.get('message', '') or p.get('reason', '') or kind}"
    return f"[{kind}]"


def _fact_line(ev: dict[str, Any]) -> str:
    p = ev.get("payload") or {}; kind = ev.get("type", "")
    if kind == "character.acted":
        base = f"「{p.get('characterName')}」意图 {p.get('intent')}"
        if p.get('action'): base += f"，行动：{p.get('action')}"
        if p.get('dialogue'): base += f"，对白：「{p.get('dialogue')}」"
        if p.get('target'): base += f"，目标：{p.get('target')}"
        base += f"，情绪：{p.get('emotion')}，耗时 {p.get('duration')} 刻"
        return base
    if kind == "character.moved": return f"「{p.get('characterName')}」从「{p.get('from')}」移动到「{p.get('to')}」（{p.get('action')}），耗时 {p.get('duration')} 刻"
    if kind == "character.action_failed": return f"「{p.get('characterName')}」尝试 {p.get('intent')} 失败：{p.get('reason')}（耗时 {p.get('duration')} 刻）"
    if kind == "character.emotion_changed": return f"「{p.get('characterName')}」神情变为「{p.get('expression')}」"
    if kind == "relationship.changed": return f"关系 {p.get('from')} → {p.get('to')} 变化：{json.dumps(p.get('dimensions', {}), ensure_ascii=False)}（{p.get('reason', '')}）"
    if kind == "plot.changed": return f"剧情线程「{p.get('title') or p.get('plotId')}」状态为 {p.get('status')}，进度变化 {p.get('progressDelta', 0)}"
    if kind == "world.environment_changed": return f"环境变化：{json.dumps(p.get('changes', {}), ensure_ascii=False)}"
    if kind == "faction.reputation_changed": return f"阵营「{p.get('factionId')}」声望变化 {p.get('delta')}"
    if kind == "faction.membership_changed": return f"角色 {p.get('characterId')} {'加入' if p.get('action') == 'join' else '离开'}阵营「{p.get('factionId')}」"
    if kind == "director.intervention": return f"导演进行了 {p.get('kind')} 干预：{p.get('summary', '')}"
    if kind == "schedule.fired": return f"日程「{p.get('scheduleId')}」到期触发（{p.get('kind')}）"
    if kind == "player.action": return None  # transcript is already represented by the corresponding character.acted for player
    return _fact_line_fallback(ev)


def _fact_line_fallback(ev: dict[str, Any]) -> str:
    return _event_line(ev)


def _fallback_narration(evidence: list[dict[str, Any]]) -> str:
    lines: list[str] = []
    for ev in evidence:
        p = ev.get("payload") or {}; kind = ev.get("type", "")
        if kind == "character.acted":
            s = f"{p.get('characterName')}（{p.get('emotion')}）"
            if p.get('action'): s += f"{p.get('action')}，"
            if p.get('dialogue'): s += f"说道：「{p.get('dialogue')}」"
            elif p.get('action'): s = s.rstrip("，")
            lines.append(s)
        elif kind == "character.moved": lines.append(f"{p.get('characterName')}从{p.get('from')}前往{p.get('to')}。")
        elif kind == "character.action_failed": lines.append(f"{p.get('characterName')}的尝试未能成功：{p.get('reason')}。")
        elif kind == "character.emotion_changed": lines.append(f"{p.get('characterName')}的神情变为{p.get('expression')}。")
        elif kind == "relationship.changed": lines.append(f"{p.get('from')}与{p.get('to')}之间的关系发生了变化。")
        elif kind == "world.environment_changed": lines.append(f"环境发生了变化：{p.get('reason') or json.dumps(p.get('changes', {}), ensure_ascii=False)}。")
        elif kind == "plot.changed": lines.append(f"剧情「{p.get('title') or p.get('plotId')}」有了新进展。")
        elif kind == "director.intervention": lines.append(f"{p.get('summary') or '剧情的暗流悄然转向'}。")
        elif kind == "schedule.fired": lines.append(f"预定的时刻到来（{p.get('scheduleId')}）。")
    text = "".join(lines).strip()
    return clean_narration(text or "这一拍没有新的行动；时间静静流过。", 6000)
