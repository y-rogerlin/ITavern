"""StageService: asyncio scheduler/runtime embedded in the existing HTTP server via a dedicated event-loop thread."""
from __future__ import annotations

import asyncio
import copy
import json
import queue
import re
import threading
import time
from typing import Any

from ..database.connection import new_id, now_iso, transaction
from ..database.repo import jdumps
from .background import parse_data_url
from .contracts import (
    CHARACTER_FIELD_KEYS, COMMAND_TYPES, DEFAULT_CHARACTER_FIELDS, EMOTIONS, INTENTS, PROTOCOL_VERSION, ROLE_MARKER, ROLE_NAMES, YIELD_INTENTS,
    clean_narration, deep_merge, event_text, normalize_stage_config, now_iso as iso_now, parse_decision, public_config,
)
from .gateway import ModelGateway, StageModelError
from .store import StageStore
from .world import world_clock_label

MAX_CAST = 8
MAX_PLAYER_ACTION = 4000
MAX_EVENTS_REPLAY_PAGE = 500


class BudgetExhausted(Exception):
    pass


class StageHub:
    """Thread-safe fan-out from the asyncio actor to blocking HTTP SSE handlers."""

    def __init__(self):
        self._lock = threading.RLock()
        self._subs: dict[str, list[queue.Queue]] = {}
        self._presence: dict[str, dict[str, Any]] = {}

    def subscribe(self, sid: str) -> queue.Queue:
        q: queue.Queue = queue.Queue(maxsize=2048)
        with self._lock:
            self._subs.setdefault(sid, []).append(q)
        return q

    def unsubscribe(self, sid: str, q: queue.Queue) -> None:
        with self._lock:
            subs = self._subs.get(sid)
            if subs and q in subs:
                subs.remove(q)
            if subs == []:
                self._subs.pop(sid, None)

    def publish(self, sid: str, msg: dict[str, Any]) -> None:
        with self._lock:
            subs = list(self._subs.get(sid) or [])
        for q in subs:
            try:
                q.put_nowait(msg)
            except queue.Full:
                # Canonical events live in SQLite; drop the lagging stream and let the client resume from last seq.
                try:
                    while True:
                        q.get_nowait()
                except queue.Empty:
                    pass
                try:
                    q.put_nowait({"kind": "overflow", "sessionId": sid})
                except queue.Full:
                    pass

    def set_presence(self, sid: str, presence: dict[str, Any]) -> None:
        with self._lock:
            self._presence[sid] = copy.deepcopy(presence)

    def get_presence(self, sid: str) -> dict[str, Any]:
        with self._lock:
            p = self._presence.get(sid)
            return copy.deepcopy(p) if p else {"status": "", "error": "", "draft": None}

    def drop(self, sid: str) -> None:
        with self._lock:
            self._presence.pop(sid, None)


class SessionActor:
    def __init__(self, service: "StageService", sid: str):
        self.service = service
        self.store = service.store
        self.gateway = service.gateway
        self.hub = service.hub
        self.sid = sid
        self.mailbox: asyncio.Queue = asyncio.Queue()
        self.task: asyncio.Task | None = None
        self.runner: asyncio.Task | None = None
        self.ready = asyncio.Event()
        self.closed = False
        self.epoch = 0
        self.calls_this_beat = 0
        self.cancel_reason: str | None = None
        self.draft: dict[str, Any] | None = None
        self.state: dict[str, Any] = {}
        self.config: dict[str, Any] = {}
        self.title = ""
        self.scene_id: str | None = None

    # ---------- lifecycle ----------
    async def start(self) -> None:
        session = self.store.get_session(self.sid)
        if not session:
            raise KeyError("stage session not found")
        self.title = session["title"]
        self.scene_id = session.get("sceneId")
        self.state = self.store.get_state_snapshot(self.sid) or copy.deepcopy(session["state"])
        self.config = normalize_stage_config(session["config"])
        self.state["headSeq"] = int(session["headSeq"])
        self.state["status"] = session["status"]
        self.state["error"] = session["error"]
        if session["status"] == "running":
            # Crash/restart recovery: drafts were never canon; mark interrupted and wait for the user.
            message = "服务重启中断了上一拍；已恢复到最近一次已提交事件。"
            raw = {"type": "runtime.interrupted", "actorId": "runtime", "sceneId": self.scene_id, "worldTick": int(self.state.get("tick") or 0), "payload": {"reason": "server_restart", "message": message}}
            self.state["error"] = message
            events = self.store.commit(self.sid, [raw], self.state, status="paused", error=message)
            self._publish_events(events)
            self.state["error"] = message
        self._set_presence()
        pending = self.store.pending_commands(self.sid)
        self.task = asyncio.create_task(self._loop())
        self.ready.set()
        for cmd in pending:
            self.mailbox.put_nowait(cmd)

    async def shutdown(self) -> None:
        if self.closed:
            return
        self.closed = True
        self.epoch += 1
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
    def _set_presence(self) -> None:
        self.hub.set_presence(self.sid, {
            "status": self.state.get("status") or "", "error": self.state.get("error") or "", "headSeq": int(self.state.get("headSeq") or 0),
            "tick": int(self.state.get("tick") or 0), "draft": copy.deepcopy(self.draft),
            "autoBeats": int(self.state.get("autoBeats") or 0), "beatCount": int(self.state.get("beatCount") or 0),
            "usage": copy.deepcopy(self.state.get("usage") or {}),
        })

    def _publish_events(self, events: list[dict]) -> None:
        for ev in events:
            self.hub.publish(self.sid, ev)

    def _publish_transient(self, type_: str, payload: dict[str, Any]) -> None:
        self.hub.publish(self.sid, {"kind": "transient", "protocol": PROTOCOL_VERSION, "type": type_, "sessionId": self.sid, "createdAt": iso_now(), "payload": payload})

    def _publish_status(self) -> None:
        self._set_presence()
        self._publish_transient("runtime.status", {
            "status": self.state.get("status") or "", "error": self.state.get("error") or "", "headSeq": int(self.state.get("headSeq") or 0),
            "tick": int(self.state.get("tick") or 0), "autoBeats": int(self.state.get("autoBeats") or 0),
            "beatCount": int(self.state.get("beatCount") or 0), "usage": copy.deepcopy(self.state.get("usage") or {}),
        })

    def _publish_notice(self, message: str, command_id: str | None = None) -> None:
        self._publish_transient("runtime.notice", {"message": message, "commandId": command_id})

    # ---------- command loop ----------
    async def _loop(self) -> None:
        while not self.closed:
            cmd = await self.mailbox.get()
            if cmd is None:
                break
            try:
                await self._handle_command(cmd)
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # keep the actor alive even if one command is bad
                cid = cmd.get("commandId") if isinstance(cmd, dict) else None
                if cid:
                    try:
                        self.store.update_command(self.sid, cid, status="error", error=str(exc))
                    except Exception:
                        pass
                self._publish_notice(str(exc), cid)

    async def _handle_command(self, cmd: dict[str, Any]) -> None:
        cid = cmd["commandId"]
        ctype = cmd["type"]
        payload = cmd.get("payload") or {}
        self.store.update_command(self.sid, cid, status="running")
        try:
            if ctype in ("player.act", "player.interject"):
                content = str(payload.get("content") or "").strip()
                if not content:
                    raise ValueError("玩家行动不能为空")
                if len(content) > MAX_PLAYER_ACTION:
                    raise ValueError(f"玩家行动过长（最多 {MAX_PLAYER_ACTION} 字）")
                await self._cancel_runner("interject" if ctype == "player.interject" else "superseded")
                auto = bool(self.config["runtime"].get("autoPlay", True))
                event = {"type": "player.action", "actorId": "player", "sceneId": self.scene_id, "worldTick": int(self.state.get("tick") or 0), "payload": {"content": content, "interject": ctype == "player.interject", "playerName": (self.config.get("player") or {}).get("name") or ""}}
                self.state["autoBeats"] = 0
                self.state["error"] = ""
                committed = self.store.commit(self.sid, [event], self.state, status="running" if auto else "waiting_player", error="", causation_id=cid)
                self._publish_events(committed)
                self.store.update_command(self.sid, cid, status="done", accepted_seq=committed[-1]["seq"])
                self._publish_status()
                if auto:
                    self._ensure_runner()
                return
            if ctype == "pause":
                await self._cancel_runner("paused")
                if self.state.get("status") in ("ended", "exhausted"):
                    self.store.update_command(self.sid, cid, status="done")
                    return
                event = {"type": "runtime.paused", "actorId": "player", "sceneId": self.scene_id, "worldTick": int(self.state.get("tick") or 0), "payload": {"by": "player"}}
                committed = self.store.commit(self.sid, [event], self.state, status="paused", error="", causation_id=cid)
                self._publish_events(committed)
                self.store.update_command(self.sid, cid, status="done", accepted_seq=committed[-1]["seq"])
                self._publish_status()
                return
            if ctype == "resume":
                if self.state.get("status") == "exhausted":
                    raise ValueError(self.state.get("error") or "本会话预算已耗尽，请新建演出会话")
                if self.state.get("status") == "ended":
                    raise ValueError("演出已结束")
                event = {"type": "runtime.resumed", "actorId": "player", "sceneId": self.scene_id, "worldTick": int(self.state.get("tick") or 0), "payload": {"by": "player"}}
                self.state["autoBeats"] = 0
                self.state["error"] = ""
                committed = self.store.commit(self.sid, [event], self.state, status="running", error="", causation_id=cid)
                self._publish_events(committed)
                self.store.update_command(self.sid, cid, status="done", accepted_seq=committed[-1]["seq"])
                self._publish_status()
                self._ensure_runner()
                return
            if ctype == "advance":
                if self.state.get("status") == "exhausted":
                    raise ValueError(self.state.get("error") or "本会话预算已耗尽，请新建演出会话")
                if self.state.get("status") == "ended":
                    raise ValueError("演出已结束")
                await self._cancel_runner("advance")
                event = {"type": "runtime.resumed", "actorId": "player", "sceneId": self.scene_id, "worldTick": int(self.state.get("tick") or 0), "payload": {"by": "advance", "beats": 1}}
                self.state["autoBeats"] = max(0, int(self.config["runtime"]["maxAutoBeats"]) - 1)
                self.state["error"] = ""
                committed = self.store.commit(self.sid, [event], self.state, status="running", error="", causation_id=cid)
                self._publish_events(committed)
                self.store.update_command(self.sid, cid, status="done", accepted_seq=committed[-1]["seq"])
                self._publish_status()
                self._ensure_runner()
                return
            if ctype == "skip":
                await self._cancel_runner("skipped")
                if self.state.get("status") in ("running", "paused"):
                    self.state["autoBeats"] = int(self.config["runtime"]["maxAutoBeats"])
                    self.state["error"] = ""
                    event = {"type": "runtime.interrupted", "actorId": "player", "sceneId": self.scene_id, "worldTick": int(self.state.get("tick") or 0), "payload": {"reason": "skip", "message": "玩家跳过了当前一拍"}}
                    committed = self.store.commit(self.sid, [event], self.state, status="waiting_player", error="", causation_id=cid)
                    self._publish_events(committed)
                    self.store.update_command(self.sid, cid, status="done", accepted_seq=committed[-1]["seq"])
                    self._publish_status()
                else:
                    self.store.update_command(self.sid, cid, status="done")
                return
            raise ValueError(f"未知演出命令：{ctype}")
        except ValueError as exc:
            self.store.update_command(self.sid, cid, status="error", error=str(exc))
            self._publish_notice(str(exc), cid)

    async def pause_from_system(self, reason: str = "settings") -> None:
        await self._cancel_runner("settings_paused")
        if self.state.get("status") == "running":
            event = {"type": "runtime.paused", "actorId": "runtime", "sceneId": self.scene_id, "worldTick": int(self.state.get("tick") or 0), "payload": {"by": reason}}
            committed = self.store.commit(self.sid, [event], self.state, status="paused", error="")
            self._publish_events(committed)
            self._publish_status()

    # ---------- runner ----------
    def _ensure_runner(self) -> None:
        if self.closed or self.state.get("status") != "running":
            return
        if self.runner and not self.runner.done():
            return
        self.runner = asyncio.create_task(self._runner())

    async def _cancel_runner(self, reason: str) -> None:
        self.epoch += 1
        self.cancel_reason = reason
        task = self.runner
        self.runner = None
        if task and not task.done():
            task.cancel()
            try:
                await task
            except asyncio.CancelledError:
                pass
            except Exception:
                pass
        if self.draft:
            bid = self.draft.get("beatId")
            self.draft = None
            self._publish_transient("beat.end", {"beatId": bid, "cancelled": True, "reason": reason})
        self.cancel_reason = None
        self._set_presence()

    async def _runner(self) -> None:
        current = asyncio.current_task()
        try:
            while not self.closed and self.state.get("status") == "running":
                rt = self.config["runtime"]
                if int(self.state.get("beatCount") or 0) >= int(rt["maxBeatsPerSession"]):
                    await self._stop_with_error(f"已达到本会话自主拍数硬上限（{rt['maxBeatsPerSession']} 拍）。", "budget_max_beats", "exhausted")
                    break
                usage = self.state.get("usage") or {}
                if int(usage.get("totalTokens") or 0) > 0 and int(usage.get("totalTokens") or 0) >= int(rt["maxTokensPerSession"]):
                    await self._stop_with_error(f"已达到本会话 token 预算硬上限（{rt['maxTokensPerSession']}）。", "budget_max_tokens", "exhausted")
                    break
                try:
                    outcome = await self._run_beat()
                except BudgetExhausted as exc:
                    await self._stop_with_error(str(exc), "budget_exhausted", "exhausted")
                    break
                except StageModelError as exc:
                    await self._stop_with_error(exc.message, "model_error", "error")
                    break
                if outcome != "continue":
                    break
                await asyncio.sleep(0)
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # defensive: never leave a session stuck "running" on an unexpected bug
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
            bid = self.draft.get("beatId")
            self.draft = None
            self._publish_transient("beat.end", {"beatId": bid, "cancelled": True, "reason": code})
        self.state["error"] = message
        event = {"type": "runtime.error", "actorId": "runtime", "sceneId": self.scene_id, "worldTick": int(self.state.get("tick") or 0), "payload": {"code": code, "message": message}}
        committed = self.store.commit(self.sid, [event], self.state, status=status, error=message)
        self._publish_events(committed)
        self._publish_status()

    # ---------- one beat: decision (structured) -> rules -> narrator (stream) -> commit ----------
    def _recent_transcript(self, limit: int = 24, budget_chars: int = 8000) -> str:
        events = self.store.recent_events(self.sid, limit)
        lines = [event_text(ev) for ev in events]
        out: list[str] = []
        total = 0
        for line in reversed(lines):
            if total + len(line) > budget_chars and out:
                break
            out.append(line)
            total += len(line) + 1
        return "\n".join(reversed(out))

    def _lore_config(self) -> dict[str, Any]:
        perf = self.config.get("performance") if isinstance(self.config.get("performance"), dict) else {}
        lore = perf.get("lore") if isinstance(perf.get("lore"), dict) else {}
        return {
            "enabled": bool(lore.get("enabled", True)), "embeddedWorldbook": bool(lore.get("embeddedWorldbook", True)),
            "linkedBooks": bool(lore.get("linkedBooks", True)), "globalBooks": bool(lore.get("globalBooks", True)),
            "triggerMode": "all" if str(lore.get("triggerMode") or "triggered").lower() == "all" else "triggered",
            "maxEntries": max(1, int(lore.get("maxEntries") or 48)), "maxChars": max(200, int(lore.get("maxChars") or 3600)),
            "maxEntryChars": max(80, int(lore.get("maxEntryChars") or 1200)), "scanRecentEvents": max(0, int(lore.get("scanRecentEvents") if lore.get("scanRecentEvents") is not None else 8)),
        }

    def _lore_query_text(self, extra: str = "") -> str:
        lore_cfg = self._lore_config()
        scene = self.state.get("scene") or {}
        player = self.config.get("player") or {}
        parts = [str(scene.get("title") or ""), str(scene.get("location") or ""), str(scene.get("description") or ""), str(player.get("name") or ""), str(player.get("description") or ""), str(extra or "")]
        scan = int(lore_cfg.get("scanRecentEvents") or 0)
        if scan > 0:
            parts.append(self._recent_transcript(scan, 2400))
        return "\n".join(p for p in parts if p).lower()

    def _lore_text(self, budget_chars: int = 3600, extra_query: str = "") -> str:
        lore_cfg = self._lore_config()
        if not lore_cfg["enabled"]:
            return "（本场已关闭世界书注入）"
        budget = min(int(budget_chars or lore_cfg["maxChars"]), int(lore_cfg["maxChars"]))
        trigger_mode = lore_cfg["triggerMode"]
        query = self._lore_query_text(extra_query) if trigger_mode != "all" else ""
        out: list[str] = []
        total = 0
        for entry in self.config.get("lore") or []:
            source = str(entry.get("source") or "linked")
            if source == "embedded" and not lore_cfg["embeddedWorldbook"]:
                continue
            if source == "linked" and not lore_cfg["linkedBooks"]:
                continue
            if source == "global" and not lore_cfg["globalBooks"]:
                continue
            if trigger_mode != "all":
                strategy = str(entry.get("strategy") or "").strip().lower()
                always_on = (not strategy) or strategy.startswith("常驻") or "constant" in strategy or strategy in ("always", "always_on", "always-on", "permanent")
                if not always_on:
                    keywords = [str(k).strip().lower() for k in (entry.get("keywords") or []) if str(k).strip()]
                    if not any(k in query for k in keywords):
                        continue
            tag = {"embedded": "内置世界书", "linked": "关联世界书", "global": "全局世界书"}.get(source, "世界设定")
            line = f"【{tag} · {entry.get('bookName', '')} · {entry.get('title', '')}】{entry.get('content', '')}"
            if total + len(line) > budget and out:
                break
            out.append(line)
            total += len(line) + 1
        return "\n".join(out) or "（本轮没有命中的世界书条目）"

    def _card_field_lines(self, actor_card: dict[str, Any], mode: str = "decision") -> list[str]:
        perf = self.config.get("performance") if isinstance(self.config.get("performance"), dict) else {}
        # Sessions created before v0.7.1 have no extraction snapshot; they keep the original default field grab.
        enabled = perf.get("characterFields") if isinstance(perf.get("characterFields"), dict) else DEFAULT_CHARACTER_FIELDS
        limits = {
            "systemPrompt": (1400, "角色卡系统设定"), "description": (1400, "角色描述"), "personality": (900, "性格"),
            "scenario": (900, "角色处境"), "postHistoryInstructions": (1400, "角色卡历史后指令（必须遵守）"),
            "mesExample": (1800, "对话示例（仅作语气与表演参考）"), "firstMes": (900, "角色开场白（语气参考）"),
            "alternateGreetings": (1200, "备选开场白（语气参考）"), "tags": (300, "角色标签"), "creatorNotes": (900, "创作者备注（演出参考）"),
        }
        lines: list[str] = []
        for key in CHARACTER_FIELD_KEYS:
            if not enabled.get(key, False):
                continue
            value = actor_card.get(key)
            if key == "alternateGreetings":
                if isinstance(value, list) and value:
                    text = " ／ ".join(str(x).strip() for x in value[:4] if str(x).strip())
                else:
                    continue
            elif key == "tags":
                text = "、".join(str(x) for x in value) if isinstance(value, list) else str(value or "")
            else:
                text = str(value or "").strip()
            if not text:
                continue
            limit, label = limits[key]
            if len(text) > limit:
                text = text[:limit] + "…"
            lines.append(f"{label}：{text}")
        if not lines:
            return ["角色卡字段：（本场未启用任何角色卡字段抓取）"]
        return lines

    def _decision_messages(self, actor_state: dict[str, Any], actor_card: dict[str, Any]) -> list[dict[str, str]]:
        scene = self.state.get("scene") or {}
        player = self.config.get("player") or {}
        cast_names = "、".join(str(c.get("name") or "") for c in self.state.get("cast") or [])
        locations = "、".join(str(x) for x in (self.state.get("world") or {}).get("locations") or [])
        system = "\n".join([
            ROLE_MARKER.format(role="character"),
            "你是 ITavern 演出引擎中的「角色决策模型」。你只负责从指定角色的独立视角决定下一步意图，不写最终演出正文，也不替玩家行动。",
            f"角色：{actor_state.get('name')}",
            *self._card_field_lines(actor_card, "decision"),
            f"场景：{scene.get('title', '')} · {scene.get('location', '')} · {scene.get('timeLabel', '')}。{scene.get('description', '')}",
            f"玩家：{player.get('name') or '玩家'}。{player.get('description') or ''}",
            f"在场角色：{cast_names}",
            f"你当前的状态：神情「{actor_state.get('expression')}」({actor_state.get('emotion')})，位置「{actor_state.get('location')}」，上一动作：{actor_state.get('lastAction') or '尚未行动'}。",
            f"相关世界设定：\n{self._lore_text(extra_query=str(actor_state.get('name') or ''))}",
            f"最近演出记录（只读，按时间顺序）：\n{self._recent_transcript(int(self.config['runtime'].get('recentEvents') or 24))}",
            "规则：只输出一个 JSON 对象，不要 markdown 代码块，不要旁白正文。字段：",
            "intent: speak | act | move | observe | retreat | end 之一；action: 简短舞台动作意图（可为空）；dialogue: 想表达的话语要点（可为空）；emotion: calm | tense | warm | sad | angry | surprised | guarded | amused | fearful | tired 之一；target: 可选目标角色或地点名；reason: 一句私心动机（仅供调试）。",
            f"保持角色的独立目标与性格；若意图是 move，target 优先使用地点名：{locations}。",
        ])
        user = f"现在是第 {int(self.state.get('tick') or 0) + 1} 拍。请以「{actor_state.get('name')}」的身份给出本拍决策 JSON。"
        return [{"role": "system", "content": system}, {"role": "user", "content": user}]

    def _narrator_messages(self, actor_state: dict[str, Any], actor_card: dict[str, Any], decision: dict[str, Any], rule_summary: str) -> list[dict[str, str]]:
        scene = self.state.get("scene") or {}
        player = self.config.get("player") or {}
        system = "\n".join([
            ROLE_MARKER.format(role="narrator"),
            "你是 ITavern 演出引擎中的「旁白 / 演出表达模型」。请把已经裁定的角色决策渲染成一段连贯、克制、有画面感的中文演出文本（动作、神情、对白融在同一拍里）。只输出演出正文，不要 JSON、标题、列表、Markdown 或元说明。",
            f"本拍主演角色：{actor_state.get('name')}。以下角色卡字段用于把握语气、动作习惯与表演风格，但不得改变已裁定事实：",
            *self._card_field_lines(actor_card, "narrator"),
            f"场景：{scene.get('title', '')} · {scene.get('location', '')} · {scene.get('timeLabel', '')}。{scene.get('description', '')}",
            f"玩家：{player.get('name') or '玩家'}。{player.get('description') or ''}",
            f"相关世界设定：\n{self._lore_text(2000, extra_query=' '.join([str(actor_state.get('name') or ''), str(decision.get('action') or ''), str(decision.get('dialogue') or ''), str(decision.get('target') or '')]))}",
            f"最近演出记录（只读）：\n{self._recent_transcript(min(10, int(self.config['runtime'].get('recentEvents') or 24)), 4500)}",
            "要求：长度约 60–180 字；以角色自己的行动和对白为主；用「」包裹角色说出口的对白；不替玩家做决定或行动；不要引入未在设定中出现的人物；不要改变已裁定的事实、意图与情绪。",
        ])
        user = "\n".join([
            f"现在演出「{actor_state.get('name')}」的第 {int(self.state.get('tick') or 0) + 1} 拍。",
            "已裁定的角色决策（必须遵守，不得改写其意图与事实）：",
            json.dumps(decision, ensure_ascii=False),
            f"规则裁定：{rule_summary}",
            "请直接输出本拍演出正文。",
        ])
        return [{"role": "system", "content": system}, {"role": "user", "content": user}]

    async def _call_model(self, role: str, messages: list[dict[str, str]], actor_id: str, beat_id: str, *, attempt: int = 1, stream: bool = False, on_delta=None) -> dict[str, Any]:
        rt = self.config["runtime"]
        if self.calls_this_beat >= int(rt["maxCallsPerBeat"]):
            raise StageModelError(f"本拍模型调用次数已达硬上限（{rt['maxCallsPerBeat']} 次），已停止生成并保持最近一次已提交状态。", 429)
        usage_state = self.state.setdefault("usage", {"promptTokens": 0, "completionTokens": 0, "totalTokens": 0, "cachedTokens": 0})
        if int(usage_state.get("totalTokens") or 0) > 0 and int(usage_state.get("totalTokens") or 0) >= int(rt["maxTokensPerSession"]):
            raise BudgetExhausted(f"已达到本会话 token 预算硬上限（{rt['maxTokensPerSession']}）。")
        try:
            route = self.gateway.resolve_route(self.config, role)
        except StageModelError as exc:
            self.store.record_model_call(self.sid, {"beatId": beat_id, "role": role, "actorId": actor_id, "providerId": None, "model": "", "status": "error", "attempt": attempt, "latencyMs": 0, "error": exc.message})
            raise
        self.calls_this_beat += 1
        started = time.perf_counter()
        try:
            result = await self.gateway.chat(route, messages, stream=stream, on_delta=on_delta)
        except asyncio.CancelledError:
            self.store.record_model_call(self.sid, {"beatId": beat_id, "role": role, "actorId": actor_id, "providerId": route["providerId"], "model": route["model"], "status": "cancelled", "attempt": attempt, "latencyMs": int((time.perf_counter() - started) * 1000), "error": "cancelled before commit"})
            raise
        except StageModelError as exc:
            self.store.record_model_call(self.sid, {"beatId": beat_id, "role": role, "actorId": actor_id, "providerId": route["providerId"], "model": route["model"], "status": "error", "attempt": attempt, "latencyMs": int((time.perf_counter() - started) * 1000), "error": exc.message})
            raise
        u = result.get("usage") or {}
        self.store.record_model_call(self.sid, {
            "beatId": beat_id, "role": role, "actorId": actor_id, "providerId": route["providerId"], "model": route["model"], "status": "ok",
            "attempt": attempt, "promptTokens": u.get("promptTokens", 0), "completionTokens": u.get("completionTokens", 0),
            "totalTokens": u.get("totalTokens", 0), "cachedTokens": u.get("cachedTokens", 0), "latencyMs": result.get("latencyMs", 0),
            "responseExcerpt": str(result.get("content") or "")[:500],
        })
        for key in ("promptTokens", "completionTokens", "totalTokens", "cachedTokens"):
            usage_state[key] = int(usage_state.get(key) or 0) + int(u.get(key) or 0)
        # Persist consumed usage immediately so a cancelled draft still counts against the hard budget.
        self.service.world_show.save_actor_state(self.sid, self.state)
        return result

    def _on_delta(self, beat_id: str, epoch: int, actor_id: str, actor_name: str, delta: str, accumulated: str) -> None:
        if self.closed or epoch != self.epoch or not self.draft or self.draft.get("beatId") != beat_id:
            return
        self.draft["text"] = accumulated
        self.hub.set_presence(self.sid, {
            "status": self.state.get("status") or "running", "error": self.state.get("error") or "", "headSeq": int(self.state.get("headSeq") or 0),
            "tick": int(self.state.get("tick") or 0), "draft": copy.deepcopy(self.draft),
            "autoBeats": int(self.state.get("autoBeats") or 0), "beatCount": int(self.state.get("beatCount") or 0),
            "usage": copy.deepcopy(self.state.get("usage") or {}),
        })
        self._publish_transient("beat.delta", {"beatId": beat_id, "actorId": actor_id, "actorName": actor_name, "delta": delta, "text": accumulated})

    async def _run_beat(self) -> str:
        epoch = self.epoch
        state = self.state
        rt = self.config["runtime"]
        cast = state.get("cast") or []
        if not cast:
            raise StageModelError("演出会话没有可用角色。", 400)
        turn = state.setdefault("turn", {"rotation": 0})
        rotation = int(turn.get("rotation") or 0) % len(cast)
        actor_state = cast[rotation]
        actor_id = str(actor_state.get("id") or "")
        actor_name = str(actor_state.get("name") or "角色")
        actor_card = next((c for c in self.config.get("cast") or [] if c.get("id") == actor_id), {})
        beat_id = new_id("beat")
        self.calls_this_beat = 0
        # --- character brain (structured, retry invalid JSON only) ---
        decision = None
        last_error = ""
        retries = int(rt.get("decisionRetries") or 0)
        decision_messages = self._decision_messages(actor_state, actor_card)
        for attempt in range(1, retries + 2):
            if not self._is_current(epoch):
                return "stop"
            result = await self._call_model("character", decision_messages, actor_id, beat_id, attempt=attempt, stream=False)
            if not self._is_current(epoch):
                return "stop"
            try:
                decision = parse_decision(result.get("content") or "")
                break
            except ValueError as exc:
                last_error = str(exc)
                if attempt <= retries:
                    decision_messages = decision_messages[:2] + [{"role": "user", "content": f"上一次输出未通过校验：{last_error}。请只输出一个合法 JSON 对象，不要解释。"}]
                    continue
        if decision is None:
            raise StageModelError(f"角色决策校验失败：{last_error}", 422)
        # --- rules arbiter: normalize/validate effects before any performance text is produced ---
        intent = decision["intent"]
        emotion = decision["emotion"]
        emotion_label = EMOTIONS[emotion]
        previous_expression = str(actor_state.get("expression") or "")
        old_tick = int(state.get("tick") or 0)
        new_tick = old_tick + 1
        world = state.get("world") or {}
        locations = [str(x) for x in world.get("locations") or []]
        new_location = str(actor_state.get("location") or "")
        moved = False
        if intent == "move" and decision.get("target") and decision["target"] in locations:
            new_location = decision["target"]
            moved = new_location != str(actor_state.get("location") or "")
        rule_summary = f"意图 {intent}；情绪 {emotion_label}；世界时间从第 {old_tick} 刻推进到第 {new_tick} 刻" + (f"；移动到「{new_location}」" if moved else "；位置不变") + "。"
        # --- narrator performance: streamed transient deltas, never committed until complete ---
        self.draft = {"beatId": beat_id, "actorId": actor_id, "actorName": actor_name, "actorGlyph": actor_state.get("glyph") or actor_name[:1], "actorTone": actor_state.get("tone") or "paper", "intent": intent, "emotion": emotion, "emotionLabel": emotion_label, "action": decision["action"], "dialogue": decision["dialogue"], "target": decision["target"], "tick": new_tick, "text": ""}
        self._publish_transient("beat.start", {k: v for k, v in self.draft.items() if k != "text"})
        self._set_presence()
        narrator_messages = self._narrator_messages(actor_state, actor_card, decision, rule_summary)
        try:
            narration_result = await self._call_model("narrator", narrator_messages, actor_id, beat_id, attempt=1, stream=True, on_delta=lambda delta, accumulated, _u: self._on_delta(beat_id, epoch, actor_id, actor_name, delta, accumulated))
            if not self._is_current(epoch):
                return "stop"
            text = clean_narration(narration_result.get("content") or "")
            if not text:
                raise StageModelError("旁白模型返回了空演出正文。", 422)
        except asyncio.CancelledError:
            if self.draft and self.draft.get("beatId") == beat_id:
                self.draft = None
                self._publish_transient("beat.end", {"beatId": beat_id, "cancelled": True, "reason": self.cancel_reason or "cancelled"})
                self._set_presence()
            raise
        except (StageModelError, BudgetExhausted):
            if self.draft and self.draft.get("beatId") == beat_id:
                self.draft = None
                self._publish_transient("beat.end", {"beatId": beat_id, "cancelled": True, "reason": "error"})
                self._set_presence()
            raise
        # --- commit canonical events + projected state atomically ---
        if not self._is_current(epoch):
            return "stop"
        head_before = int(state.get("headSeq") or 0)
        narration_seq = head_before + 1
        actor_state["emotion"] = emotion
        actor_state["expression"] = emotion_label
        actor_state["lastAction"] = (decision["action"] or decision["dialogue"] or intent)[:200]
        actor_state["location"] = new_location
        actor_state["updatedSeq"] = narration_seq
        state["tick"] = new_tick
        state["world"] = {**world, "location": state.get("scene", {}).get("location") or world.get("location") or ""}
        state["turn"] = {"rotation": (rotation + 1) % len(cast)}
        state["autoBeats"] = int(state.get("autoBeats") or 0) + 1
        state["beatCount"] = int(state.get("beatCount") or 0) + 1
        will_wait = (intent in YIELD_INTENTS) or (state["autoBeats"] >= int(rt["maxAutoBeats"])) or (not rt["autoPlay"])
        status = "waiting_player" if will_wait else "running"
        events_in = [
            {"type": "beat.narration", "actorId": actor_id, "sceneId": self.scene_id, "worldTick": new_tick, "causationId": beat_id, "payload": {"beatId": beat_id, "actorId": actor_id, "actorName": actor_name, "actorGlyph": actor_state.get("glyph") or actor_name[:1], "actorTone": actor_state.get("tone") or "paper", "intent": intent, "action": decision["action"], "dialogue": decision["dialogue"], "target": decision["target"], "emotion": emotion, "emotionLabel": emotion_label, "text": text, "tick": new_tick}},
        ]
        if emotion_label != previous_expression:
            events_in.append({"type": "beat.expression", "actorId": actor_id, "sceneId": self.scene_id, "worldTick": new_tick, "causationId": beat_id, "payload": {"beatId": beat_id, "actorId": actor_id, "actorName": actor_name, "expression": emotion_label, "emotion": emotion, "previous": previous_expression}})
        events_in.append({"type": "time.advanced", "actorId": "world", "sceneId": self.scene_id, "worldTick": new_tick, "causationId": beat_id, "payload": {"tick": new_tick, "previousTick": old_tick, "delta": 1, "reason": "beat"}})
        mem_id = new_id("smem")
        memory_text = f"{actor_name}（{emotion_label}）：{text}"
        now = iso_now()
        extra_sql = [
            ("INSERT OR REPLACE INTO stage_memories(id,session_id,kind,owner_id,event_seq,scene_id,world_tick,content,importance,visibility,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)", (mem_id, self.sid, "beat", actor_id, narration_seq, self.scene_id, new_tick, memory_text, 0.5, "public", now)),
            ("INSERT INTO stage_memories_fts(memory_id,content) VALUES(?,?)", (mem_id, memory_text)),
        ]
        committed = self.store.commit(self.sid, events_in, state, status=status, error="", extra_sql=extra_sql)
        self._publish_events(committed)
        self.draft = None
        self._publish_transient("beat.end", {"beatId": beat_id, "cancelled": False, "committedSeq": committed[-1]["seq"], "tick": new_tick})
        self._publish_status()
        return "stop" if will_wait else "continue"

    def _is_current(self, epoch: int) -> bool:
        return (not self.closed) and epoch == self.epoch and self.state.get("status") == "running"


class StageService:
    def __init__(self, repo):
        self.repo = repo
        self.store = StageStore(repo.db_path)
        self.store.init()
        self.hub = StageHub()
        self.gateway = ModelGateway(repo)
        self._loop: asyncio.AbstractEventLoop | None = None
        self._thread: threading.Thread | None = None
        self._loop_lock = threading.RLock()
        self._actors: dict[str, SessionActor] = {}
        from .cast import StageCastService
        self.cast = StageCastService(repo)
        from .show import WorldShowRuntime
        self.world_show = WorldShowRuntime(self)

    def start_maintenance(self, interval: float | None = None) -> None:
        self._ensure_loop(); self.world_show.start_maintenance(interval)

    def maintenance_status(self) -> dict[str, Any]:
        return self.world_show.maintenance_status()

    def run_maintenance_once(self) -> dict[str, Any]:
        return self._run(self.world_show.run_maintenance_once(), timeout=20.0)

    def _kick_memory_index(self, sid: str) -> None:
        """Thread-safe nudge for the async memory outbox; paused sessions are never scheduled."""
        try:
            if self.world_show.memory.embedding_paused(sid): return
            self._ensure_loop()
            loop = self._loop
            if loop is not None: loop.call_soon_threadsafe(self.world_show.kick_indexer, sid)
        except Exception:
            pass

    def recover_on_startup(self) -> int:
        """Any session left 'running' by a previous process is marked interrupted before actors start."""
        # v0.9: unfinished deterministic ticks never became canonical; expire their proposals before any actor resumes.
        self.store.recover_incomplete_ticks()
        recovered = self.world_show.recover_on_startup()
        for summary in self.store.list_sessions():
            if summary.get("status") != "running":
                continue
            row = self.store.get_session(summary["id"])
            if not row:
                continue
            if isinstance((row.get("state") or {}).get("sim"), dict):
                continue  # world-show sessions were already paused by world_show.recover_on_startup
            state = self.store.get_state_snapshot(row["id"]) or copy.deepcopy(row["state"])
            state["headSeq"] = int(row["headSeq"])
            message = "服务重启中断了上一拍；已恢复到最近一次已提交事件。"
            state["error"] = message
            raw = {"type": "runtime.interrupted", "actorId": "runtime", "sceneId": row.get("sceneId"), "worldTick": int(state.get("tick") or 0), "payload": {"reason": "server_restart", "message": message}}
            self.store.commit(row["id"], [raw], state, status="paused", error=message)
            self.hub.set_presence(row["id"], {"status": "paused", "error": message, "headSeq": int(state.get("headSeq") or 0), "tick": int(state.get("tick") or 0), "draft": None, "autoBeats": int(state.get("autoBeats") or 0), "beatCount": int(state.get("beatCount") or 0), "usage": copy.deepcopy(state.get("usage") or {})})
            recovered += 1
        return recovered

    # ---------- loop bridge ----------
    def _ensure_loop(self) -> asyncio.AbstractEventLoop:
        with self._loop_lock:
            if self._loop and self._loop.is_running():
                return self._loop
            loop = asyncio.new_event_loop()
            thread = threading.Thread(target=self._run_loop_forever, args=(loop,), name="itavern-stage-runtime", daemon=True)
            self._loop, self._thread = loop, thread
            thread.start()
            return loop

    @staticmethod
    def _run_loop_forever(loop: asyncio.AbstractEventLoop) -> None:
        asyncio.set_event_loop(loop)
        loop.run_forever()

    def _run(self, coro, timeout: float = 20.0):
        loop = self._ensure_loop()
        return asyncio.run_coroutine_threadsafe(coro, loop).result(timeout)

    def _has_loop(self) -> bool:
        return bool(self._loop and self._loop.is_running())

    # ---------- session CRUD ----------
    def list_sessions(self) -> list[dict[str, Any]]:
        return self.store.list_sessions()

    def get_session(self, sid: str) -> dict[str, Any] | None:
        session = self.store.get_session(sid)
        if session is not None:
            session["background"] = self.store.get_background_meta(sid)
        return session

    def set_background(self, sid: str, data: Any) -> dict[str, Any]:
        if not self.exists(sid):
            raise KeyError("stage session not found")
        if not isinstance(data, dict):
            raise ValueError("request body must be an object")
        mime, filename, raw = parse_data_url(data.get("dataUrl") if isinstance(data.get("dataUrl"), str) else "", str(data.get("filename") or ""))
        self.store.set_background(sid, mime, filename, raw)
        return {"background": self.store.get_background_meta(sid)}

    def delete_background(self, sid: str) -> dict[str, Any]:
        if not self.exists(sid):
            raise KeyError("stage session not found")
        return {"removed": self.store.delete_background(sid), "background": None}

    def background_content(self, sid: str) -> dict[str, Any] | None:
        if not self.exists(sid):
            raise KeyError("stage session not found")
        return self.store.get_background(sid)

    def exists(self, sid: str) -> bool:
        return self.store.get_session(sid) is not None

    def get_events(self, sid: str, after_seq: int = 0, limit: int = 200) -> dict[str, Any]:
        if not self.exists(sid):
            raise KeyError("stage session not found")
        return self.store.get_events(sid, after_seq, limit)

    def get_state(self, sid: str, at_seq: int | None = None) -> dict[str, Any]:
        session = self.store.get_session(sid)
        if not session:
            raise KeyError("stage session not found")
        state = self.store.get_state_snapshot(sid, at_seq) or session["state"]
        return {"sessionId": sid, "state": state, "status": session["status"], "headSeq": session["headSeq"], "worldTick": session["worldTick"], "error": session["error"]}

    def get_world(self, sid: str, at_seq: int | None = None) -> dict[str, Any]:
        """Read-only deterministic world projection (latest snapshot or rebuilt at a canonical seq)."""
        if not self.exists(sid):
            raise KeyError("stage session not found")
        world = self.store.get_world(sid, at_seq)
        if world is None:
            raise KeyError("world state not found for this session")
        return {"sessionId": sid, "atSeq": at_seq, "world": world, "clockLabel": world_clock_label(world)}

    def get_world_debug(self, sid: str, tick_id: str | None = None) -> dict[str, Any]:
        if not self.exists(sid):
            raise KeyError("stage session not found")
        return {"sessionId": sid, "ticks": self.store.list_ticks(sid), "proposals": self.store.list_proposals(sid, tick_id), "snapshots": [t for t in self.store.list_ticks(sid) if t.get("status") == "committed"]}

    def get_pacing(self, sid: str) -> dict[str, Any]:
        return self.world_show.get_pacing(sid)

    def update_pacing(self, sid: str, data: Any) -> dict[str, Any]:
        return self.world_show.update_pacing(sid, data)

    # ---------- phase 4: fork / archive / costs ----------
    def fork_session(self, sid: str, data: dict[str, Any] | None = None) -> dict[str, Any]:
        from .archive import fork_world_session
        data = data if isinstance(data, dict) else {}
        raw_at = data.get("atSeq", data.get("at_seq"))
        at_seq = int(raw_at) if isinstance(raw_at, (int, float, str)) and str(raw_at).isdigit() else None
        return fork_world_session(self.store, sid, at_seq=at_seq, title=data.get("title"))

    def export_archive(self, sid: str) -> dict[str, Any]:
        from .archive import export_archive
        return export_archive(self.store, sid)

    def import_archive(self, data: dict[str, Any]) -> dict[str, Any]:
        from .archive import import_archive
        if not isinstance(data, dict): raise ValueError("request body must be an object")
        bundle = data.get("archive") if isinstance(data.get("archive"), dict) else data
        return import_archive(self.store, bundle, title=data.get("title") if isinstance(data.get("title"), str) else None)

    def cost_summary(self, sid: str | None = None) -> dict[str, Any]:
        return self.store.cost_summary(sid)

    # ---------- long-term memory (phase 3) ----------
    def list_memories(self, sid: str, *, memory_type: str | None = None, status: str | None = None, owner: str | None = None, limit: int = 200) -> dict[str, Any]:
        return self.world_show.memory.list_memories(sid, memory_type=memory_type, status=status, owner=owner, limit=limit)

    def add_memory(self, sid: str, data: dict[str, Any]) -> dict[str, Any]:
        rec = self.world_show.memory.add_memory(sid, data)
        self._kick_memory_index(sid)
        return {"memory": rec, **self.world_show.memory.list_memories(sid, limit=1).get("stats", {})}

    def update_memory(self, sid: str, mid: str, data: dict[str, Any]) -> dict[str, Any]:
        rec = self.world_show.memory.update_memory(sid, mid, data)
        if isinstance(data, dict) and "content" in data: self._kick_memory_index(sid)
        return rec

    def retrieve_memories(self, sid: str, data: dict[str, Any]) -> dict[str, Any]:
        if not isinstance(data, dict): raise ValueError("request body must be an object")
        actor = str(data.get("actorId") or data.get("actor") or "director")
        query = str(data.get("query") or "").strip()
        if not query: raise ValueError("query 不能为空")
        return self.world_show.memory.retrieve(sid, actor, query, top_k=data.get("topK"), threshold=data.get("threshold"), record_trace=True)

    def reindex_memories(self, sid: str, data: dict[str, Any] | None = None) -> dict[str, Any]:
        data = data if isinstance(data, dict) else {}
        ids = data.get("memoryIds") if isinstance(data.get("memoryIds"), list) else None
        res = self.world_show.memory.reindex(sid, memory_ids=[str(x) for x in ids] if ids else None)
        stats = self.world_show.memory.list_memories(sid, limit=1).get("stats", {})
        self._kick_memory_index(sid)
        return {**res, "pending": stats.get("jobs", {}), "embeddingPaused": stats.get("embeddingPaused", False)}

    def process_memories(self, sid: str, limit: int = 32) -> dict[str, Any]:
        return self.world_show.memory.process_pending(sid, limit=limit)

    def retry_memories(self, sid: str) -> dict[str, Any]:
        res = self.world_show.memory.retry_failed(sid)
        self._kick_memory_index(sid)
        return res

    def set_memory_embedding_paused(self, sid: str, paused: bool) -> dict[str, Any]:
        res = self.world_show.set_memory_embedding_paused(sid, paused)
        stats = self.world_show.memory.list_memories(sid, limit=1).get("stats", {})
        return {"paused": bool(res.get("paused")), "stats": stats}

    def get_memory_graph(self, sid: str, threshold: float = 0.55, limit: int = 240) -> dict[str, Any]:
        return self.world_show.memory.get_memory_graph(sid, threshold=threshold, limit=limit)

    # ---------- async media assets (phase 4) ----------
    def list_media(self, sid: str, kind: str | None = None) -> dict[str, Any]:
        return self.world_show.media.list(sid, kind)
    def get_media(self, sid: str, mid: str) -> dict[str, Any]:
        asset = self.world_show.media.get(sid, mid)
        if not asset: raise KeyError("media asset not found")
        return asset
    def submit_media(self, sid: str, data: dict[str, Any]) -> dict[str, Any]:
        return self.world_show.submit_media(sid, data)
    def process_media(self, sid: str, limit: int = 4) -> dict[str, Any]:
        self._ensure_loop(); return self._run(self.world_show._media_once(sid), timeout=90.0)
    def retry_media(self, sid: str, mid: str) -> dict[str, Any]:
        asset = self.world_show.media.retry(sid, mid)
        if asset.get("status") == "pending":
            self._ensure_loop(); self._loop.call_soon_threadsafe(self.world_show.kick_media, sid)
        return asset
    def cancel_media(self, sid: str, mid: str) -> dict[str, Any]:
        return self.world_show.media.cancel(sid, mid)
    def media_content(self, sid: str, mid: str):
        return self.world_show.media.content(sid, mid)

    def get_commands(self, sid: str, limit: int = 50) -> list[dict[str, Any]]:
        if not self.exists(sid):
            raise KeyError("stage session not found")
        return self.store.list_commands(sid, limit)

    def get_calls(self, sid: str, limit: int = 100) -> list[dict[str, Any]]:
        if not self.exists(sid):
            raise KeyError("stage session not found")
        return self.store.list_model_calls(sid, limit)

    def create_session(self, data: dict[str, Any]) -> dict[str, Any]:
        if not isinstance(data, dict):
            raise ValueError("request body must be an object")
        if str(data.get("engine") or "").strip().lower() == "world":
            return self.world_show.create_session(data)
        ids = data.get("characterIds")
        if not isinstance(ids, list) or not ids:
            raise ValueError("至少选择一名角色")
        ids = [str(x) for x in ids][:MAX_CAST]
        characters = []
        for cid in ids:
            char = self.repo.get_character(cid)
            if not char:
                raise ValueError(f"角色不存在：{cid}")
            characters.append(char)
        raw_global = self.repo.get_settings().get("stage")
        raw_global = raw_global if isinstance(raw_global, dict) else {}
        global_cfg = normalize_stage_config(raw_global)
        if not global_cfg.get("enabled"):
            raise ValueError("演出模式未开启，请先在 设置 → 演出模式 中开启。")
        overrides = data.get("configOverrides") if isinstance(data.get("configOverrides"), dict) else {}
        # Enabled is a global visibility flag, never a per-session override. Merge raw legacy fields before normalization.
        overrides = {k: v for k, v in overrides.items() if k != "enabled"}
        cfg = normalize_stage_config(deep_merge(raw_global, overrides))
        cfg["enabled"] = True
        # Bind each role to a saved Configuration (model+preset). Legacy provider+preset pairs are converted via ensure_config_for.
        final_routes: dict[str, Any] = {}
        resolved_routes: dict[str, Any] = {}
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
            if not info or not info.get("valid"):
                continue
            if info.get("kind") != "chat" or not info.get("resolved"):
                continue
            r = info["resolved"]
            params = r.get("params") or {}
            resolved_routes[role] = {
                "configId": cid, "configName": info.get("name") or r.get("configName") or "",
                "providerId": r["providerId"], "presetId": r["presetId"], "presetName": r.get("presetName") or "",
                "model": r["model"], "timeout": r["timeout"], "params": copy.deepcopy(params),
                "temperature": params.get("temperature"), "topP": params.get("top_p"), "maxTokens": params.get("max_tokens"),
                "frequencyPenalty": params.get("frequency_penalty", 0), "presencePenalty": params.get("presence_penalty", 0),
                "stop": params.get("stop") or [], "stream": bool(params.get("stream", True)),
                "extraParams": copy.deepcopy(r.get("extraParams") or {}), "extraHeaders": copy.deepcopy(r.get("extraHeaders") or {}),
            }
        cfg["roleRoutes"] = final_routes
        cfg["resolvedRoutes"] = resolved_routes
        player_in = data.get("player") if isinstance(data.get("player"), dict) else {}
        player = {"name": str(player_in.get("name") or "").strip()[:40], "description": str(player_in.get("description") or "")[:1200]}
        scene_in = data.get("scene") if isinstance(data.get("scene"), dict) else {}
        scene_title = str(scene_in.get("title") or "").strip()[:80]
        scene_location = str(scene_in.get("location") or "").strip()[:80]
        scene_time = str(scene_in.get("timeLabel") or "").strip()[:40]
        scene_desc = str(scene_in.get("description") or "")[:1600]
        sid = new_id("stage")
        scene_id = new_id("scene")
        # Cast card snapshot: later card edits never silently mutate an ongoing performance.
        all_books = self.repo.list_books()
        cast_cards = []
        for ch in characters:
            cast_cards.append({
                "id": ch["id"], "name": ch.get("name") or "角色", "glyph": ch.get("glyph") or (ch.get("name") or "角")[:1], "tone": ch.get("tone") or "paper",
                "avatar": ch.get("avatar") or "", "description": ch.get("description") or "", "personality": ch.get("personality") or "",
                "scenario": ch.get("scenario") or "", "systemPrompt": ch.get("systemPrompt") or "", "postHistoryInstructions": ch.get("postHistoryInstructions") or "",
                "firstMes": ch.get("firstMes") or "", "alternateGreetings": list(ch.get("alternateGreetings") or []), "mesExample": ch.get("mesExample") or "",
                "creatorNotes": ch.get("creatorNotes") or "", "tags": list(ch.get("tags") or []),
                "linkedBookIds": [b["id"] for b in all_books if b.get("id") in (ch.get("bookIds") or []) or b.get("linkedCharId") == ch["id"]],
            })
        # Effective routes (model + preset merged) were resolved above and are pinned in the session snapshot.
        # Provider credentials/baseUrl are always read live at call time; API keys are never snapshotted.
        # Lore snapshot: character-card embedded worldbooks + linked books + global books, enabled entries only.
        lore_cfg = (cfg.get("performance") or {}).get("lore") or {}
        lore: list[dict[str, Any]] = []
        if lore_cfg.get("enabled", True):
            max_lore = max(1, int(lore_cfg.get("maxEntries") or 48))
            max_entry_chars = max(80, int(lore_cfg.get("maxEntryChars") or 1200))
            for book in all_books:
                linked_ids = [ch["id"] for ch in characters if book.get("id") in (ch.get("bookIds") or []) or book.get("linkedCharId") == ch["id"]]
                if linked_ids:
                    is_embedded = "内嵌世界书" in str(book.get("name") or "")
                    if is_embedded:
                        if not lore_cfg.get("embeddedWorldbook", True):
                            continue
                        source = "embedded"
                    else:
                        if not lore_cfg.get("linkedBooks", True):
                            continue
                        source = "linked"
                    owner_id: str | None = linked_ids[0]
                elif book.get("scopeKey") == "global":
                    if not lore_cfg.get("globalBooks", True):
                        continue
                    source = "global"
                    owner_id = None
                else:
                    continue
                for entry in book.get("entries") or []:
                    if not entry.get("enabled"):
                        continue
                    try:
                        if int(entry.get("probability", 100)) <= 0:
                            continue
                    except (TypeError, ValueError):
                        pass
                    lore.append({
                        "bookId": book["id"], "bookName": book.get("name") or "", "title": entry.get("title") or "",
                        "content": str(entry.get("content") or "")[:max_entry_chars], "keywords": entry.get("keywords") or [],
                        "strategy": entry.get("strategy") or "", "position": entry.get("position") or "", "probability": entry.get("probability", 100),
                        "order": entry.get("order", 0), "source": source, "ownerCharacterId": owner_id,
                    })
                    if len(lore) >= max_lore:
                        break
                if len(lore) >= max_lore:
                    break
        config = copy.deepcopy(cfg)
        config.update({"protocol": PROTOCOL_VERSION, "cast": cast_cards, "lore": lore, "resolvedRoutes": resolved_routes, "player": player, "locations": [scene_location], "createdFrom": "stage-wizard"})
        config = public_config(config)
        cast_state = []
        for ch in cast_cards:
            cast_state.append({"id": ch["id"], "name": ch["name"], "glyph": ch["glyph"], "tone": ch["tone"], "avatar": ch["avatar"], "location": scene_location, "emotion": "calm", "expression": EMOTIONS["calm"], "goal": "", "lastAction": "", "active": True, "updatedSeq": 0})
        state = {
            "protocol": PROTOCOL_VERSION, "sessionId": sid, "status": "waiting_player", "tick": 0, "headSeq": 0, "sceneId": scene_id,
            "scene": {"id": scene_id, "title": scene_title, "location": scene_location, "timeLabel": scene_time, "description": scene_desc},
            "world": {"location": scene_location, "timeLabel": scene_time, "locations": [scene_location]},
            "player": {"name": player["name"]}, "cast": cast_state, "turn": {"rotation": 0}, "autoBeats": 0, "beatCount": 0,
            "usage": {"promptTokens": 0, "completionTokens": 0, "totalTokens": 0, "cachedTokens": 0}, "error": "", "snapshotEvery": int(cfg["runtime"].get("snapshotEvery") or 1),
            "budget": {"maxAutoBeats": int(cfg["runtime"]["maxAutoBeats"]), "maxBeatsPerSession": int(cfg["runtime"]["maxBeatsPerSession"]), "maxTokensPerSession": int(cfg["runtime"]["maxTokensPerSession"])},
        }
        fallback_title = f"{cast_cards[0]['name']} · {scene_title}" if scene_title else cast_cards[0]["name"]
        title = str(data.get("title") or fallback_title).strip()[:100] or cast_cards[0]["id"]
        self.store.create_session(sid=sid, title=title, config=config, state=state, scene_id=scene_id)
        now = iso_now()
        scene_open = {"type": "scene.open", "actorId": "system", "sceneId": scene_id, "worldTick": 0, "payload": {"sceneId": scene_id, "title": scene_title, "location": scene_location, "timeLabel": scene_time, "description": scene_desc, "cast": [{"id": c["id"], "name": c["name"], "glyph": c["glyph"], "tone": c["tone"]} for c in cast_cards], "playerName": player["name"], "protocol": PROTOCOL_VERSION}}
        extra_sql = [("INSERT OR REPLACE INTO stage_scenes(id,session_id,title,location,time_label,description,status,opened_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)", (scene_id, sid, scene_title, scene_location, scene_time, scene_desc, "open", 1, now, now))]
        events = self.store.commit(sid, [scene_open], state, status="waiting_player", error="", extra_sql=extra_sql)
        self.hub.set_presence(sid, {"status": "waiting_player", "error": "", "headSeq": int(state["headSeq"]), "tick": 0, "draft": None, "autoBeats": 0, "beatCount": 0, "usage": copy.deepcopy(state["usage"])})
        self.hub.publish(sid, events[0])
        return self.get_session(sid) or {}

    def delete_session(self, sid: str) -> bool:
        row = self.store.get_session(sid)
        if row and isinstance((row.get("state") or {}).get("sim"), dict):
            if self._has_loop():
                return bool(self._run(self.world_show.delete_async(sid)))
            self.hub.drop(sid)
            return self.store.delete_session(sid)
        if self._has_loop():
            return bool(self._run(self._delete_async(sid)))
        self.hub.drop(sid)
        return self.store.delete_session(sid)

    async def _delete_async(self, sid: str) -> bool:
        actor = self._actors.pop(sid, None)
        if actor:
            await actor.shutdown()
        self.hub.drop(sid)
        return self.store.delete_session(sid)

    # ---------- commands ----------
    def submit_command(self, sid: str, type_: str, payload: Any, command_id: str | None = None) -> dict[str, Any]:
        if type_ not in COMMAND_TYPES:
            raise ValueError(f"未知演出命令：{type_}")
        if payload is None:
            payload = {}
        if not isinstance(payload, dict):
            raise ValueError("command payload must be an object")
        if not self.exists(sid):
            raise KeyError("stage session not found")
        cid = str(command_id or new_id("cmd"))
        if not re.fullmatch(r"[A-Za-z0-9_-]{1,80}", cid):
            raise ValueError("commandId 格式无效（仅字母、数字、_、-，最多 80 位）")
        clean = dict(payload)
        if type_ in ("player.act", "player.interject"):
            content = str(clean.get("content") or "").strip()
            if not content:
                raise ValueError("玩家行动不能为空")
            if len(content) > MAX_PLAYER_ACTION:
                raise ValueError(f"玩家行动过长（最多 {MAX_PLAYER_ACTION} 字）")
            clean = {"content": content}
        row = self.store.get_session(sid) or {}
        if isinstance((row.get("state") or {}).get("sim"), dict):
            return self.world_show.submit_command(sid, type_, clean, cid)
        return self._run(self._submit_async(sid, type_, clean, cid), timeout=10.0)

    async def _submit_async(self, sid: str, type_: str, payload: dict[str, Any], command_id: str) -> dict[str, Any]:
        existing = self.store.get_command(sid, command_id)
        if existing:
            return {"accepted": True, "duplicate": True, "commandId": command_id, "status": existing["status"], "acceptedSeq": existing.get("acceptedSeq"), "sessionStatus": (self.store.get_session(sid) or {}).get("status")}
        actor = await self._ensure_actor(sid)
        cmd = self.store.insert_command(sid, command_id, type_, payload)
        if cmd is None:
            existing = self.store.get_command(sid, command_id) or {}
            return {"accepted": True, "duplicate": True, "commandId": command_id, "status": existing.get("status"), "acceptedSeq": existing.get("acceptedSeq"), "sessionStatus": self.store.get_session(sid)["status"]}
        actor.mailbox.put_nowait(cmd)
        return {"accepted": True, "duplicate": False, "commandId": command_id, "status": "queued", "sessionStatus": actor.state.get("status")}

    async def _ensure_actor(self, sid: str) -> SessionActor:
        actor = self._actors.get(sid)
        if actor and not actor.closed:
            await actor.ready.wait()
            return actor
        actor = SessionActor(self, sid)
        self._actors[sid] = actor
        await actor.start()
        return actor

    # ---------- settings/reset hooks ----------
    def pause_active(self, reason: str = "settings") -> None:
        """Called when Settings turns stage mode off: pause running sessions, never delete them."""
        if not self._has_loop():
            return
        async def _do():
            for actor in list(self._actors.values()):
                await actor.pause_from_system(reason)
        try:
            self._run(_do(), timeout=10.0)
        except Exception:
            pass
        self.world_show.pause_all(reason)

    async def _shutdown_all(self) -> None:
        await self.world_show.shutdown_all()
        for sid in list(self._actors.keys()):
            actor = self._actors.pop(sid, None)
            if actor:
                await actor.shutdown()

    def reset_all(self) -> None:
        if self._has_loop():
            try:
                self._run(self._shutdown_all(), timeout=10.0)
            except Exception:
                pass
        self._actors = {}
        self.world_show.actors = {}
        from .show import AsyncCallGate
        self.world_show.call_gate = AsyncCallGate()
        self.hub = StageHub()
        self.store.clear_all()
        self.repo.reset_all()

    def shutdown(self) -> None:
        if self._has_loop():
            try:
                self._run(self._shutdown_all(), timeout=10.0)
            except Exception:
                pass
        loop, thread = self._loop, self._thread
        self._loop = None
        self._thread = None
        if loop and loop.is_running():
            try:
                loop.call_soon_threadsafe(loop.stop)
            except Exception:
                pass
        if thread and thread.is_alive() and thread is not threading.current_thread():
            thread.join(timeout=3.0)
