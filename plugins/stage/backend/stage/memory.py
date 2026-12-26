"""Long-term memory subsystem (phase 3): deterministic extraction, lifecycle, visibility/ACL, FTS5 + async embeddings + hybrid retrieval.

- Only canonical events produce automatic memories. Narrator prose/LLM drafts never become memory facts.
- World truth != character knowledge: observed memories carry explicit known_by; secret events only reveal to owner/listed observers.
- Speculation/rumor/belief records carry confidence/confirmed and can be superseded/retracted; superseded rows are never retrieved.
- Embedding indexing is a persistent outbox; failure degrades to keyword-only retrieval and never blocks canonical play.
"""
from __future__ import annotations

import hashlib
import json
import math
import operator
import re
import struct
import threading
import time
from contextlib import closing
from pathlib import Path
from typing import Any

from ..database.connection import connect, new_id, now_iso, transaction
from ..database.repo import jdumps
from ..services import model_runtime as mr

MEMORY_TYPES = ("fact", "character_belief", "speculation", "rumor")
STATUSES = ("active", "superseded", "retracted")
DEFAULT_CONFIDENCE = {"fact": 1.0, "character_belief": 0.9, "speculation": 0.5, "rumor": 0.4}
DEFAULT_IMPORTANCE = {"fact": 0.5, "character_belief": 0.6, "speculation": 0.4, "rumor": 0.4}
HYBRID_WEIGHTS = {"semantic": 0.76, "keyword": 0.20, "importance": 0.03, "recency": 0.01}
KEYWORD_WEIGHTS = {"semantic": 0.0, "keyword": 0.72, "importance": 0.18, "recency": 0.10}
GRAPH_MAX_NEIGHBORS = 6
EMBEDDING_LEASE_SECONDS = 300.0

_EMBEDDING_LOCKS: dict[str, threading.Lock] = {}
_EMBEDDING_LOCKS_GUARD = threading.Lock()


def _embedding_lock_for_db(db_path: Any) -> threading.Lock:
    # One serializer per database file so every in-process service instance shares the outbox lock.
    key = str(Path(db_path).resolve())
    with _EMBEDDING_LOCKS_GUARD:
        return _EMBEDDING_LOCKS.setdefault(key, threading.Lock())


def _loads(v: Any, default: Any):
    if v is None or v == "":
        return default
    try:
        return json.loads(v)
    except Exception:
        return default


def _clamp(v: Any, low: float, high: float, default: float) -> float:
    try:
        n = float(v)
    except (TypeError, ValueError):
        return default
    if not math.isfinite(n):
        return default
    return max(low, min(high, n))


def _hash(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def pack_vector(vec: list[float]) -> bytes:
    return struct.pack("<" + "f" * len(vec), *[float(x) for x in vec])


def unpack_vector(blob: bytes | None, dims: int | None = None) -> list[float]:
    if not blob:
        return []
    n = len(blob) // 4
    return list(struct.unpack("<" + "f" * n, blob[: n * 4]))


def cosine(a: list[float], b: list[float]) -> float:
    if not a or len(a) != len(b):
        return 0.0
    dot = sum(x * y for x, y in zip(a, b)); na = math.sqrt(sum(x * x for x in a)); nb = math.sqrt(sum(y * y for y in b))
    if na == 0 or nb == 0:
        return 0.0
    return max(-1.0, min(1.0, dot / (na * nb)))


def _can_know(memory: dict[str, Any], actor_id: str) -> bool:
    actor = str(actor_id or "")
    if actor in ("director", "world", "debug", "system"):
        return True
    vis = memory.get("visibility") or "observed"
    if vis == "public":
        return True
    if actor and actor == memory.get("owner_id"):
        return True
    return actor in (memory.get("knownBy") or [])


def derive_memories(base_world: dict[str, Any], events: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Pure deterministic extraction from a freshly committed tick. Returns memory drafts (ids assigned on archive)."""
    probe = __import__("copy").deepcopy(base_world)
    out: list[dict[str, Any]] = []
    chars = probe.get("characters") or {}
    locs = probe.get("locations") or {}

    def name(cid: str) -> str:
        return str((probe.get("characters") or {}).get(cid, {}).get("name") or cid)

    def present_at(loc_id: str | None) -> list[str]:
        return sorted(cid for cid, ch in (probe.get("characters") or {}).items() if ch.get("location") == loc_id)

    for ev in events:
        etype = ev.get("type", ""); p = ev.get("payload") or {}; seq = int(ev.get("seq") or 0); tick = int(ev.get("worldTick") if ev.get("worldTick") is not None else probe.get("tick") or 0)
        eid = ev.get("eventId") or ""
        vis_env = str(ev.get("visibility") or "public")
        secret = vis_env in ("secret", "private", "system")
        draft: dict[str, Any] | None = None
        if etype == "scene.open":
            known = sorted(cid for cid, ch in chars.items() if cid != "director")
            loc = str(p.get("location") or (probe.get("scene") or {}).get("locationId") or "")
            draft = {"type": "fact", "content": f"场景「{p.get('title', '')}」在{locs.get(loc, {}).get('name', loc)}开始：{p.get('description', '')}", "owner": None, "visibility": "observed", "knownBy": known, "location": loc, "importance": 0.6}
        elif etype == "character.acted":
            cid = str(p.get("characterId") or ev.get("actorId") or ""); loc = str((chars.get(cid) or {}).get("location") or "")
            who = p.get("characterName") or name(cid)
            line = f"{who}在{locs.get(loc, {}).get('name', loc)}"
            if p.get("action"): line += f"，{p.get('action')}"
            if p.get("dialogue"): line += f"，说：「{p.get('dialogue')}」"
            if p.get("target"): line += f"（对象：{p.get('target')}）"
            known = [cid] if secret else sorted(set(present_at(loc)) | {cid})
            draft = {"type": "fact", "content": line, "owner": cid if secret else None, "visibility": "private" if secret else "observed", "knownBy": known, "location": loc, "importance": 0.55 if p.get("dialogue") else 0.5}
        elif etype == "character.moved":
            cid = str(p.get("characterId") or ""); src = str(p.get("from") or ""); dst = str(p.get("to") or "")
            who = p.get("characterName") or name(cid)
            observers = [cid] if secret else sorted(set(cid for c, ch in chars.items() if ch.get("location") in (src, dst)) | {cid})
            draft = {"type": "fact", "content": f"{who}从{locs.get(src, {}).get('name', src)}移动到{locs.get(dst, {}).get('name', dst)}（{p.get('action') or ''}）", "owner": cid if secret else None, "visibility": "private" if secret else "observed", "knownBy": observers, "location": dst, "importance": 0.55}
        elif etype == "character.action_failed":
            cid = str(p.get("characterId") or ""); loc = str((chars.get(cid) or {}).get("location") or ""); who = p.get("characterName") or name(cid)
            observers = [cid] if secret else sorted(set(present_at(loc)) | {cid})
            draft = {"type": "fact", "content": f"{who}尝试{p.get('action') or p.get('intent') or '行动'}失败：{p.get('reason')}（{locs.get(loc, {}).get('name', loc)}）", "owner": cid if secret else None, "visibility": "private" if secret else "observed", "knownBy": observers, "location": loc, "importance": 0.5}
        elif etype == "character.emotion_changed":
            cid = str(p.get("characterId") or ""); loc = str((chars.get(cid) or {}).get("location") or ""); observers = [cid] if secret else sorted(set(present_at(loc)) | {cid})
            draft = {"type": "fact", "content": f"{name(cid)}的神情变为「{p.get('expression', '')}」（{p.get('emotion', '')}）", "owner": cid if secret else None, "visibility": "private" if secret else "observed", "knownBy": observers, "location": loc, "importance": 0.4}
        elif etype == "relationship.changed":
            frm = str(p.get("from") or ""); to = str(p.get("to") or ""); dims = p.get("dimensions") or {}
            desc = "，".join({"affinity": "好感", "trust": "信任", "tension": "紧张", "respect": "尊重"}.get(k, k) + f"{'+' if float(v) > 0 else ''}{v}" for k, v in dims.items())
            draft = {"type": "character_belief", "content": f"（{name(frm)}的内心认知）我对{name(to)}的态度发生变化：{desc}（{p.get('reason') or '规则触发'}）", "owner": frm, "visibility": "private", "knownBy": [frm], "location": None, "importance": 0.65}
        elif etype == "world.environment_changed":
            changes = p.get("changes") or {}
            known = sorted(cid for cid, ch in chars.items())
            draft = {"type": "fact", "content": f"环境发生变化：{json.dumps(changes, ensure_ascii=False)}（{p.get('reason') or ''}）", "owner": None, "visibility": "public", "knownBy": known, "location": str((probe.get("scene") or {}).get("locationId") or ""), "importance": 0.55}
        elif etype == "faction.reputation_changed":
            fid = str(p.get("factionId") or ""); fac = (probe.get("factions") or {}).get(fid, {}); members = list(fac.get("members") or []); known = sorted(set(members))
            draft = {"type": "fact", "content": f"阵营「{fac.get('name') or fid}」声望变化 {p.get('delta')}（{p.get('reason') or ''}）", "owner": None, "visibility": "observed", "knownBy": known, "location": None, "importance": 0.55}
        elif etype == "faction.membership_changed":
            fid = str(p.get("factionId") or ""); fac = (probe.get("factions") or {}).get(fid, {}); cid = str(p.get("characterId") or ""); known = sorted(set(fac.get("members") or []) | {cid})
            draft = {"type": "fact", "content": f"{name(cid)}{'加入' if p.get('action') == 'join' else '离开'}阵营「{fac.get('name') or fid}」", "owner": None, "visibility": "observed", "knownBy": known, "location": None, "importance": 0.6}
        elif etype == "plot.changed":
            draft = {"type": "fact", "content": f"剧情线程「{p.get('title') or p.get('plotId')}」状态：{p.get('status')}，进度变化 {p.get('progressDelta', 0)}。{p.get('note') or ''}", "owner": "director", "visibility": "director", "knownBy": [], "location": None, "importance": 0.7, "kind": "plot"}
        elif etype == "director.intervention":
            draft = {"type": "fact", "content": f"导演进行了{p.get('kind')}干预：{p.get('summary', '')}", "owner": "director", "visibility": "director", "knownBy": [], "location": None, "importance": 0.45, "kind": "director"}
        elif etype == "schedule.fired":
            draft = {"type": "fact", "content": f"预定的世界日程「{p.get('scheduleId')}」到期触发（{p.get('kind')}）", "owner": "world", "visibility": "director", "knownBy": [], "location": None, "importance": 0.3, "kind": "schedule"}
        if draft:
            content = str(draft.pop("content")).strip()[:4000]
            known = [str(x) for x in draft.pop("knownBy") if str(x)]
            out.append({"memoryType": draft.pop("type"), "content": content, "ownerId": draft.pop("owner"), "visibility": draft.pop("visibility"), "knownBy": sorted(set(known)), "locationId": draft.pop("location"), "importance": _clamp(draft.pop("importance"), 0, 1, 0.5), "kind": draft.pop("kind", etype), "eventSeq": seq, "sourceEventStart": seq, "sourceEventEnd": seq, "sourceTick": tick, "tick": int(probe.get("tick") or 0), "originEventId": eid, "confidence": 1.0, "confirmed": True, **draft})
        # advance probe so later events see updated locations/relationships
        try:
            from .world import _apply_inplace
            norm = dict(ev); norm["payload"] = p
            _apply_inplace(probe, norm)
        except Exception:
            pass
    return out


class StageMemoryService:
    def __init__(self, store, repo, *, lease_seconds: float | None = None, clock=None):
        self.store = store; self.repo = repo; self.db_path = store.db_path
        self._embedding_process_lock = _embedding_lock_for_db(self.db_path)
        self._lease_seconds = float(EMBEDDING_LEASE_SECONDS if lease_seconds is None else lease_seconds)
        if self._lease_seconds <= 0: raise ValueError("lease_seconds must be positive")
        self._clock = clock or time.time
        self._index_tasks: dict[str, Any] = {}
        try:
            with closing(connect(self.db_path)) as conn:
                conn.execute("CREATE TABLE IF NOT EXISTS stage_memory_embedding_control (session_id TEXT PRIMARY KEY REFERENCES stage_sessions(id) ON DELETE CASCADE, paused INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL)")
        except Exception:
            pass

    # ---------- embedding pause (persisted in wrapper state; control table is the concurrency-safe authority) ----------
    def _paused_conn(self, conn, sid: str, state: dict[str, Any] | None = None) -> bool:
        try:
            row = conn.execute("SELECT paused FROM stage_memory_embedding_control WHERE session_id=?", (sid,)).fetchone()
        except Exception:
            row = None
        if row is not None:
            return bool(row["paused"])
        if state is None:
            s = conn.execute("SELECT state_json FROM stage_sessions WHERE id=?", (sid,)).fetchone()
            if not s: return False
            state = _loads(s["state_json"], {})
        return bool((state or {}).get("memoryEmbeddingPaused", False))

    def embedding_paused(self, sid: str) -> bool:
        with closing(connect(self.db_path)) as conn:
            row = conn.execute("SELECT state_json FROM stage_sessions WHERE id=?", (sid,)).fetchone()
            if not row: raise KeyError("stage session not found")
            return self._paused_conn(conn, sid, _loads(row["state_json"], {}))

    def set_embedding_paused(self, sid: str, paused: bool) -> dict[str, Any]:
        if not isinstance(paused, bool):
            raise ValueError("paused 必须是布尔值")
        now = now_iso()
        with closing(connect(self.db_path)) as conn:
            conn.execute("CREATE TABLE IF NOT EXISTS stage_memory_embedding_control (session_id TEXT PRIMARY KEY REFERENCES stage_sessions(id) ON DELETE CASCADE, paused INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL)")
            with transaction(conn):
                row = conn.execute("SELECT state_json FROM stage_sessions WHERE id=?", (sid,)).fetchone()
                if not row: raise KeyError("stage session not found")
                state = _loads(row["state_json"], {})
                if not isinstance(state, dict): state = {}
                state["memoryEmbeddingPaused"] = paused
                conn.execute("UPDATE stage_sessions SET state_json=?, updated_at=? WHERE id=?", (jdumps(state), now, sid))
                conn.execute("INSERT INTO stage_memory_embedding_control(session_id,paused,updated_at) VALUES(?,?,?) ON CONFLICT(session_id) DO UPDATE SET paused=excluded.paused,updated_at=excluded.updated_at", (sid, 1 if paused else 0, now))
                snap = conn.execute("SELECT seq, state_json FROM stage_snapshots WHERE session_id=? ORDER BY seq DESC LIMIT 1", (sid,)).fetchone()
                if snap:
                    sstate = _loads(snap["state_json"], {})
                    if isinstance(sstate, dict) and sstate.get("memoryEmbeddingPaused") is not paused:
                        sstate["memoryEmbeddingPaused"] = paused
                        conn.execute("UPDATE stage_snapshots SET state_json=? WHERE session_id=? AND seq=?", (jdumps(sstate), sid, snap["seq"]))
        return {"paused": paused}

    def _valid_embedding_config_id(self, sid: str) -> str | None:
        """Return the binding only when it points at a real, valid embedding config."""
        if self.repo is None: return None
        session = self.store.get_session(sid)
        if not session: return None
        cfg = normalize_memory_config(session.get("config") or {})
        cid = cfg.get("embeddingConfigId")
        if not cid: return None
        try:
            info = self.repo.get_config(str(cid))
            if info and info.get("valid") and info.get("kind") == "embedding": return str(cid)
        except Exception:
            pass
        return None

    def backfill_missing(self, sid: str) -> dict[str, Any]:
        """Queue active memories that have no vector and no live/failed job (historical rows, or rows skipped while unbound)."""
        if self.repo is None: return {"queued": 0, "paused": False}
        cid = self._valid_embedding_config_id(sid)
        if not cid: return {"queued": 0, "paused": False}
        now = now_iso(); queued = 0
        with closing(connect(self.db_path)) as conn:
            sess = conn.execute("SELECT state_json FROM stage_sessions WHERE id=?", (sid,)).fetchone()
            if not sess: raise KeyError("stage session not found")
            if self._paused_conn(conn, sid, _loads(sess["state_json"], {})): return {"queued": 0, "paused": True}
            rows = conn.execute("SELECT m.id, m.embedding_status, j.status AS job_status FROM stage_memories m LEFT JOIN stage_memory_jobs j ON j.memory_id=m.id WHERE m.session_id=? AND m.status='active' AND m.embedding IS NULL", (sid,)).fetchall()
            with transaction(conn):
                for r in rows:
                    js = r["job_status"]
                    if js in ("pending", "retry", "failed"): continue
                    queued += 1
                    conn.execute("INSERT INTO stage_memory_jobs(memory_id,session_id,status,attempts,max_attempts,last_error,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(memory_id) DO UPDATE SET status='pending',attempts=0,last_error='',lease_token=NULL,lease_expires_at=NULL,updated_at=excluded.updated_at", (r["id"], sid, "pending", 0, 3, "", now, now))
                    conn.execute("UPDATE stage_memories SET embedding=NULL, embedding_model=NULL, embedding_config_id=NULL, embedding_dimensions=NULL, embedding_status='pending', embedding_error='', embedding_attempts=0 WHERE id=?", (r["id"],))
        return {"queued": queued, "paused": False}

    # ---------- archive inside canonical commit ----------
    def archive_events(self, conn, sid: str, base_world: dict[str, Any], events: list[dict[str, Any]]) -> list[str]:
        drafts = derive_memories(base_world, events)
        now = now_iso(); ids: list[str] = []
        for d in drafts:
            mid = new_id("mem"); ids.append(mid)
            known = jdumps(d.get("knownBy") or [])
            conn.execute("INSERT INTO stage_memories(id,session_id,kind,memory_type,owner_id,event_seq,source_event_start,source_event_end,scene_id,location_id,world_tick,source_tick,content,importance,confidence,confirmed,status,superseded_by,visibility,known_by_json,embedding,embedding_model,embedding_config_id,embedding_dimensions,embedding_status,embedding_error,embedding_attempts,recall_count,origin_session_id,origin_memory_id,content_hash,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", (mid, sid, str(d.get("kind") or "event"), str(d.get("memoryType") or "fact"), d.get("ownerId"), d.get("eventSeq"), d.get("sourceEventStart"), d.get("sourceEventEnd"), None, d.get("locationId"), int(d.get("tick") or 0), int(d.get("sourceTick") or 0), d["content"], float(d.get("importance", 0.5)), float(d.get("confidence", 1.0)), 1 if d.get("confirmed", True) else 0, "active", None, str(d.get("visibility") or "observed"), known, None, None, None, None, "pending", "", 0, 0, sid, mid, _hash(d["content"]), now))
            conn.execute("INSERT INTO stage_memories_fts(memory_id,content) VALUES(?,?)", (mid, d["content"]))
            conn.execute("INSERT INTO stage_memory_jobs(memory_id,session_id,status,attempts,max_attempts,last_error,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)", (mid, sid, "pending", 0, 3, "", now, now))
        return ids

    # ---------- CRUD/lifecycle ----------
    def _row(self, row) -> dict[str, Any] | None:
        if row is None:
            return None
        d = dict(row)
        return {"id": d["id"], "sessionId": d["session_id"], "kind": d["kind"], "memoryType": d["memory_type"], "ownerId": d["owner_id"], "eventSeq": d["event_seq"], "sourceEventStart": d["source_event_start"], "sourceEventEnd": d["source_event_end"], "locationId": d["location_id"], "tick": d["world_tick"], "sourceTick": d["source_tick"], "content": d["content"], "importance": d["importance"], "confidence": d["confidence"], "confirmed": bool(d["confirmed"]), "status": d["status"], "supersededBy": d["superseded_by"], "visibility": d["visibility"], "knownBy": _loads(d["known_by_json"], []), "embeddingModel": d["embedding_model"], "embeddingConfigId": d["embedding_config_id"], "embeddingDimensions": d["embedding_dimensions"], "embeddingStatus": d["embedding_status"], "embeddingError": d["embedding_error"], "embeddingAttempts": d["embedding_attempts"], "recallCount": d["recall_count"], "originSessionId": d["origin_session_id"], "originMemoryId": d["origin_memory_id"], "contentHash": d["content_hash"], "createdAt": d["created_at"], "hasEmbedding": bool(d["embedding"])}

    def get_memory(self, sid: str, mid: str) -> dict[str, Any] | None:
        with closing(connect(self.db_path)) as conn:
            row = conn.execute("SELECT * FROM stage_memories WHERE session_id=? AND id=?", (sid, mid)).fetchone()
        return self._row(row)

    def list_memories(self, sid: str, *, memory_type: str | None = None, status: str | None = None, owner: str | None = None, limit: int = 200) -> dict[str, Any]:
        with closing(connect(self.db_path)) as conn:
            sess = conn.execute("SELECT state_json FROM stage_sessions WHERE id=?", (sid,)).fetchone()
            if not sess:
                raise KeyError("stage session not found")
            embedding_paused = self._paused_conn(conn, sid, _loads(sess["state_json"], {}))
            clauses = ["session_id=?"]; args: list[Any] = [sid]
            if memory_type: clauses.append("memory_type=?"); args.append(memory_type)
            if status: clauses.append("status=?"); args.append(status)
            if owner: clauses.append("(owner_id=? OR known_by_json LIKE ?)"); args.extend([owner, f'%"{owner}"%'])
            rows = conn.execute(f"SELECT * FROM stage_memories WHERE {' AND '.join(clauses)} ORDER BY world_tick DESC, rowid DESC LIMIT ?", (*args, max(1, min(int(limit or 200), 1000)))).fetchall()
            counts = {r["memory_type"]: r["c"] for r in conn.execute("SELECT memory_type, COUNT(*) AS c FROM stage_memories WHERE session_id=? GROUP BY memory_type", (sid,)).fetchall()}
            statuses = {r["status"]: r["c"] for r in conn.execute("SELECT status, COUNT(*) AS c FROM stage_memories WHERE session_id=? GROUP BY status", (sid,)).fetchall()}
            emb = {r["embedding_status"]: r["c"] for r in conn.execute("SELECT embedding_status, COUNT(*) AS c FROM stage_memories WHERE session_id=? GROUP BY embedding_status", (sid,)).fetchall()}
            jobs = {r["status"]: r["c"] for r in conn.execute("SELECT status, COUNT(*) AS c FROM stage_memory_jobs WHERE session_id=? GROUP BY status", (sid,)).fetchall()}
            traces = [dict(r) for r in conn.execute("SELECT * FROM stage_rag_traces WHERE session_id=? ORDER BY created_at DESC, rowid DESC LIMIT 10", (sid,)).fetchall()]
        return {"items": [self._row(r) for r in rows], "stats": {"total": sum(counts.values()), "byType": counts, "byStatus": statuses, "embedding": emb, "jobs": jobs, "embeddingPaused": embedding_paused}, "traces": [{"id": t["id"], "actorId": t["actor_id"], "query": t["query"], "mode": t["mode"], "trace": _loads(t["trace_json"], {}), "createdAt": t["created_at"]} for t in traces]}

    def add_memory(self, sid: str, data: dict[str, Any]) -> dict[str, Any]:
        if not isinstance(data, dict):
            raise ValueError("memory payload must be an object")
        mtype = str(data.get("memoryType") or data.get("type") or "fact").strip()
        if mtype not in MEMORY_TYPES:
            raise ValueError("memoryType 必须是 fact/character_belief/speculation/rumor 之一")
        content = str(data.get("content") or "").strip()
        if not content: raise ValueError("记忆内容不能为空")
        if len(content) > 4000: raise ValueError("记忆内容最多 4000 字符")
        owner = str(data.get("ownerId") or "").strip() or None
        known = [str(x).strip() for x in (data.get("knownBy") or []) if str(x).strip()]
        if owner and owner not in known: known.append(owner)
        visibility = str(data.get("visibility") or ("private" if owner else ("observed" if known else "public")))
        if visibility not in ("public", "observed", "private", "director"):
            raise ValueError("visibility 无效")
        confidence = _clamp(data.get("confidence", DEFAULT_CONFIDENCE[mtype]), 0.0, 1.0, DEFAULT_CONFIDENCE[mtype])
        confirmed = bool(data.get("confirmed", mtype in ("fact", "character_belief")))
        importance = _clamp(data.get("importance", DEFAULT_IMPORTANCE[mtype]), 0.0, 1.0, DEFAULT_IMPORTANCE[mtype])
        supersedes = str(data.get("supersedes") or "").strip() or None
        now = now_iso(); mid = new_id("mem")
        with closing(connect(self.db_path)) as conn:
            if not conn.execute("SELECT 1 FROM stage_sessions WHERE id=?", (sid,)).fetchone():
                raise KeyError("stage session not found")
            old = None
            if supersedes:
                old = conn.execute("SELECT * FROM stage_memories WHERE session_id=? AND id=?", (sid, supersedes)).fetchone()
                if not old: raise ValueError("被替代的记忆不存在")
            with transaction(conn):
                if old is not None:
                    conn.execute("UPDATE stage_memories SET status='superseded', superseded_by=? WHERE id=? AND session_id=?", (mid, supersedes, sid))
                conn.execute("INSERT INTO stage_memories(id,session_id,kind,memory_type,owner_id,event_seq,source_event_start,source_event_end,scene_id,location_id,world_tick,source_tick,content,importance,confidence,confirmed,status,superseded_by,visibility,known_by_json,embedding,embedding_model,embedding_config_id,embedding_dimensions,embedding_status,embedding_error,embedding_attempts,recall_count,origin_session_id,origin_memory_id,content_hash,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", (mid, sid, str(data.get("kind") or "manual"), mtype, owner, None, None, None, None, str(data.get("locationId") or "") or None, int(data.get("tick") or 0), int(data.get("tick") or 0), content, importance, confidence, 1 if confirmed else 0, "active", str(data.get("supersededBy") or "") or None, visibility, jdumps(sorted(set(known))), None, None, None, None, "pending", "", 0, 0, sid, mid, _hash(content), now))
                conn.execute("INSERT INTO stage_memories_fts(memory_id,content) VALUES(?,?)", (mid, content))
                conn.execute("INSERT INTO stage_memory_jobs(memory_id,session_id,status,attempts,max_attempts,last_error,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)", (mid, sid, "pending", 0, 3, "", now, now))
        return self.get_memory(sid, mid) or {}

    def update_memory(self, sid: str, mid: str, data: dict[str, Any]) -> dict[str, Any]:
        if not isinstance(data, dict): raise ValueError("memory patch must be an object")
        if "content" not in data:
            return self._update_memory(sid, mid, data)
        # A content patch re-queues the embedding job, so it must not interleave with an in-flight batch.
        with self._embedding_process_lock:
            return self._update_memory(sid, mid, data)

    def _update_memory(self, sid: str, mid: str, data: dict[str, Any]) -> dict[str, Any]:
        with closing(connect(self.db_path)) as conn:
            row = conn.execute("SELECT * FROM stage_memories WHERE session_id=? AND id=?", (sid, mid)).fetchone()
            if not row: raise KeyError("memory not found")
            sets, args = [], []
            if "status" in data:
                st = str(data["status"])
                if st not in STATUSES: raise ValueError("status 无效")
                sets.append("status=?"); args.append(st)
            if "confirmed" in data:
                sets.append("confirmed=?"); args.append(1 if data["confirmed"] else 0)
            if "confidence" in data:
                sets.append("confidence=?"); args.append(_clamp(data["confidence"], 0, 1, row["confidence"]))
            if "importance" in data:
                sets.append("importance=?"); args.append(_clamp(data["importance"], 0, 1, row["importance"]))
            if "supersededBy" in data:
                sets.append("superseded_by=?"); args.append(str(data["supersededBy"] or "") or None)
            if "content" in data:
                content = str(data["content"] or "").strip()
                if not content: raise ValueError("记忆内容不能为空")
                sets.append("content=?"); args.append(content[:4000]); sets.append("content_hash=?"); args.append(_hash(content[:4000]))
                if row["embedding"]:
                    sets.extend(["embedding=NULL", "embedding_model=NULL", "embedding_dimensions=NULL", "embedding_status='pending'"]); sets.append("embedding_error=''")
            if not sets: return self.get_memory(sid, mid) or {}
            with transaction(conn):
                conn.execute(f"UPDATE stage_memories SET {','.join(sets)} WHERE session_id=? AND id=?", (*args, sid, mid))
                if "content" in data:
                    conn.execute("DELETE FROM stage_memories_fts WHERE memory_id=?", (mid,)); conn.execute("INSERT INTO stage_memories_fts(memory_id,content) VALUES(?,?)", (mid, str(data["content"]).strip()[:4000]))
                    now = now_iso(); conn.execute("INSERT INTO stage_memory_jobs(memory_id,session_id,status,attempts,max_attempts,last_error,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(memory_id) DO UPDATE SET status='pending',attempts=0,last_error='',lease_token=NULL,lease_expires_at=NULL,updated_at=excluded.updated_at", (mid, sid, "pending", 0, 3, "", now, now))
        return self.get_memory(sid, mid) or {}

    def retract_memory(self, sid: str, mid: str) -> dict[str, Any]:
        return self.update_memory(sid, mid, {"status": "retracted"})

    # ---------- embedding outbox ----------
    def process_pending(self, sid: str | None = None, limit: int = 16) -> dict[str, Any]:
        with self._embedding_process_lock:
            return self._process_pending_locked(sid, limit)

    def _now_epoch(self) -> float:
        return float(self._clock())

    def _claim_batch(self, sid: str | None, limit: int, summary: dict[str, Any]) -> dict[tuple[str, str | None], list[dict[str, Any]]]:
        """Atomically lease claimable jobs. BEGIN IMMEDIATE serializes workers across threads and processes."""
        now = now_iso(); now_epoch = self._now_epoch(); expires_at = now_epoch + self._lease_seconds
        groups: dict[tuple[str, str | None], list[dict[str, Any]]] = {}
        with closing(connect(self.db_path)) as conn:
            with transaction(conn):
                sql = "SELECT j.memory_id, j.session_id, j.attempts, j.max_attempts, m.content, m.status AS memory_status, s.config_json FROM stage_memory_jobs j JOIN stage_memories m ON m.id=j.memory_id JOIN stage_sessions s ON s.id=j.session_id WHERE j.status IN ('pending','retry') AND (j.lease_token IS NULL OR j.lease_expires_at IS NULL OR j.lease_expires_at <= ?)"
                args: list[Any] = [now_epoch]
                if sid:
                    sql += " AND j.session_id=?"; args.append(sid)
                sql += " ORDER BY j.created_at, j.rowid LIMIT ?"; args.append(max(1, int(limit)))
                rows = conn.execute(sql, tuple(args)).fetchall()
                for r in rows:
                    rsid = r["session_id"]
                    if self._paused_conn(conn, rsid):
                        summary["paused"] = True; continue
                    summary["processed"] += 1
                    mid = r["memory_id"]; old_attempts = int(r["attempts"] or 0); max_attempts = int(r["max_attempts"] or 3)
                    free = "status IN ('pending','retry') AND attempts=? AND (lease_token IS NULL OR lease_expires_at IS NULL OR lease_expires_at <= ?)"
                    if r["memory_status"] != "active":
                        cur = conn.execute(f"UPDATE stage_memory_jobs SET status='skipped', last_error='memory not active', lease_token=NULL, lease_expires_at=NULL, updated_at=? WHERE memory_id=? AND {free} AND EXISTS (SELECT 1 FROM stage_memories m WHERE m.id=? AND m.embedding_status IN ('pending','retry'))", (now, mid, old_attempts, now_epoch, mid))
                        if cur.rowcount == 1:
                            conn.execute("UPDATE stage_memories SET embedding_status='skipped', embedding_error='memory not active', embedding_updated_at=? WHERE id=? AND embedding_status IN ('pending','retry')", (now, mid))
                            summary["skipped"] += 1
                        else:
                            summary["stale"] += 1
                        continue
                    if old_attempts >= max_attempts:
                        # An expired lease (or legacy row) already at its attempt limit is poison: retire it instead of redispatching forever.
                        err = "嵌入租约过期且已达最大尝试次数"
                        cur = conn.execute(f"UPDATE stage_memory_jobs SET status='failed', last_error=?, lease_token=NULL, lease_expires_at=NULL, updated_at=? WHERE memory_id=? AND {free} AND EXISTS (SELECT 1 FROM stage_memories m WHERE m.id=? AND m.embedding_status IN ('pending','retry'))", (err, now, mid, old_attempts, now_epoch, mid))
                        if cur.rowcount == 1:
                            conn.execute("UPDATE stage_memories SET embedding_status='failed', embedding_error=?, embedding_attempts=?, embedding_updated_at=? WHERE id=? AND embedding_status IN ('pending','retry')", (err, old_attempts, now, mid))
                            summary["failed"] += 1
                        else:
                            summary["stale"] += 1
                        continue
                    attempts = old_attempts + 1; token = new_id("lease")
                    cur = conn.execute(f"UPDATE stage_memory_jobs SET attempts=?, lease_token=?, lease_expires_at=?, updated_at=? WHERE memory_id=? AND {free}", (attempts, token, expires_at, now, mid, old_attempts, now_epoch))
                    if cur.rowcount != 1:
                        summary["stale"] += 1; summary["processed"] = max(0, summary["processed"] - 1); continue
                    conn.execute("UPDATE stage_memories SET embedding_attempts=? WHERE id=? AND embedding_status IN ('pending','retry')", (attempts, mid))
                    item = {"memory_id": mid, "session_id": rsid, "attempts": attempts, "max_attempts": max_attempts, "content": r["content"], "memory_status": r["memory_status"], "config_json": r["config_json"], "lease_token": token, "lease_expires_at": expires_at}
                    cfg = normalize_memory_config(_loads(r["config_json"], {}))
                    groups.setdefault((rsid, cfg.get("embeddingConfigId")), []).append(item)
        return groups

    def _release_claims(self, items: list[dict[str, Any]]) -> None:
        """Undo our own still-owned leases (pause path) so attempts are not consumed without a model result."""
        now = now_iso()
        with closing(connect(self.db_path)) as conn:
            with transaction(conn):
                for it in items:
                    token = it.get("lease_token"); mid = it["memory_id"]; attempts = int(it["attempts"] or 0); prior = max(0, attempts - 1)
                    cur = conn.execute("UPDATE stage_memory_jobs SET attempts=?, lease_token=NULL, lease_expires_at=NULL, updated_at=? WHERE memory_id=? AND status IN ('pending','retry') AND attempts=? AND lease_token=?", (prior, now, mid, attempts, token))
                    if cur.rowcount == 1:
                        conn.execute("UPDATE stage_memories SET embedding_attempts=? WHERE id=? AND embedding_status IN ('pending','retry') AND embedding_attempts=?", (prior, mid, attempts))

    def _process_pending_locked(self, sid: str | None = None, limit: int = 16) -> dict[str, Any]:
        summary = {"processed": 0, "done": 0, "skipped": 0, "retry": 0, "failed": 0, "stale": 0, "paused": False}
        if sid and self.embedding_paused(sid):
            summary["paused"] = True
            return summary
        groups = self._claim_batch(sid, limit, summary)
        for (session_id, config_id), items in groups.items():
            if self.embedding_paused(session_id):
                self._release_claims(items)
                summary["paused"] = True; summary["processed"] = max(0, summary["processed"] - len(items)); continue
            if not config_id:
                result = self._fail_jobs(items, "未绑定嵌入配置，已退化关键词检索", permanent=True)
                summary["skipped"] += result["skipped"]; summary["stale"] += result["stale"]; continue
            texts = [str(it["content"]) for it in items]
            try:
                if self.embedding_paused(session_id):
                    self._release_claims(items)
                    summary["paused"] = True; summary["processed"] = max(0, summary["processed"] - len(items)); continue
                out = mr.invoke_model(self.repo, str(config_id), "embedding", {"input": texts})
                if not out.get("ok"):
                    raise RuntimeError(str(out.get("error") or "embedding 调用失败"))
                vectors = out.get("vectors") or []
                if len(vectors) != len(items):
                    raise RuntimeError(f"嵌入返回数量不匹配：期望 {len(items)}，得到 {len(vectors)}")
                resolved = mr.resolve_config_by_id(self.repo, str(config_id))
                model_tag = f"{resolved['configId']}:{out.get('model') or resolved.get('model')}"
                parsed: list[tuple[Any, list[float]]] = []
                dim = None
                for item, vec in zip(items, vectors):
                    emb = vec.get("embedding") if isinstance(vec, dict) else None
                    if not isinstance(emb, list) or not emb or not all(isinstance(x, (int, float)) and math.isfinite(float(x)) for x in emb):
                        raise RuntimeError("嵌入响应向量格式无效")
                    if dim is None: dim = len(emb)
                    elif len(emb) != dim: raise RuntimeError("同一批嵌入向量维度不一致")
                    parsed.append((item, [float(x) for x in emb]))
                if self.embedding_paused(session_id):
                    self._release_claims(items)
                    summary["paused"] = True; summary["processed"] = max(0, summary["processed"] - len(items)); continue
                now = now_iso(); now_epoch = self._now_epoch()
                with closing(connect(self.db_path)) as conn:
                    with transaction(conn):
                        for item, emb in parsed:
                            attempts = int(item["attempts"]); token = item["lease_token"]; mid = item["memory_id"]
                            # Only the worker still holding this exact, unexpired lease/attempt may complete the job and store its vector.
                            cur = conn.execute("UPDATE stage_memory_jobs SET status='done', last_error='', lease_token=NULL, lease_expires_at=NULL, updated_at=? WHERE memory_id=? AND status IN ('pending','retry') AND attempts=? AND lease_token=? AND lease_expires_at IS NOT NULL AND lease_expires_at > ? AND EXISTS (SELECT 1 FROM stage_memories m WHERE m.id=? AND m.embedding_status IN ('pending','retry'))", (now, mid, attempts, token, now_epoch, mid))
                            if cur.rowcount != 1:
                                summary["stale"] += 1; continue
                            blob = pack_vector(emb)
                            conn.execute("UPDATE stage_memories SET embedding=?, embedding_model=?, embedding_config_id=?, embedding_dimensions=?, embedding_status='done', embedding_error='', embedding_updated_at=?, embedding_attempts=? WHERE id=? AND embedding_status IN ('pending','retry') AND embedding_attempts=?", (blob, model_tag, str(config_id), len(emb), now, attempts, mid, attempts))
                            summary["done"] += 1
            except Exception as exc:
                result = self._fail_jobs(items, f"嵌入失败：{exc}"[:500], permanent=False)
                summary["retry"] += result["retry"]; summary["failed"] += result["failed"]; summary["stale"] += result["stale"]
        return summary

    def _fail_jobs(self, items: list[Any], error: str, *, permanent: bool) -> dict[str, int]:
        now = now_iso(); now_epoch = self._now_epoch(); retry = failed = skipped = stale = 0
        with closing(connect(self.db_path)) as conn:
            with transaction(conn):
                for it in items:
                    token = it.get("lease_token") if isinstance(it, dict) else None
                    max_attempts = int(it["max_attempts"] or 3); mid = it["memory_id"]
                    if token:
                        expected = int(it["attempts"] or 0); attempts = expected
                    else:
                        expected = int(it["attempts"] or 0); attempts = expected + 1
                    if permanent:
                        job_status = "skipped"; mem_status = "skipped"
                    elif attempts >= max_attempts:
                        job_status = "failed"; mem_status = "failed"
                    else:
                        job_status = "retry"; mem_status = "retry"
                    # A late failure must never overwrite a newer claim, a completed job, or a reset/re-queued job.
                    if token:
                        cur = conn.execute("UPDATE stage_memory_jobs SET status=?, attempts=?, last_error=?, lease_token=NULL, lease_expires_at=NULL, updated_at=? WHERE memory_id=? AND status IN ('pending','retry') AND attempts=? AND lease_token=? AND lease_expires_at IS NOT NULL AND lease_expires_at > ? AND EXISTS (SELECT 1 FROM stage_memories m WHERE m.id=? AND m.embedding_status IN ('pending','retry'))", (job_status, attempts, error, now, mid, attempts, token, now_epoch, mid))
                    else:
                        cur = conn.execute("UPDATE stage_memory_jobs SET status=?, attempts=?, last_error=?, updated_at=? WHERE memory_id=? AND status IN ('pending','retry') AND attempts=? AND lease_token IS NULL AND EXISTS (SELECT 1 FROM stage_memories m WHERE m.id=? AND m.embedding_status IN ('pending','retry'))", (job_status, attempts, error, now, mid, expected, mid))
                    if cur.rowcount != 1:
                        stale += 1; continue
                    if token:
                        conn.execute("UPDATE stage_memories SET embedding_status=?, embedding_error=?, embedding_attempts=?, embedding_updated_at=? WHERE id=? AND embedding_status IN ('pending','retry') AND embedding_attempts=?", (mem_status, error, attempts, now, mid, attempts))
                    else:
                        conn.execute("UPDATE stage_memories SET embedding_status=?, embedding_error=?, embedding_attempts=?, embedding_updated_at=? WHERE id=? AND embedding_status IN ('pending','retry')", (mem_status, error, attempts, now, mid))
                    if job_status == "skipped": skipped += 1
                    elif job_status == "failed": failed += 1
                    else: retry += 1
        return {"retry": retry, "failed": failed, "skipped": skipped, "stale": stale}

    def reindex(self, sid: str, memory_ids: list[str] | None = None) -> dict[str, Any]:
        with self._embedding_process_lock:
            return self._reindex_locked(sid, memory_ids)

    def _reindex_locked(self, sid: str, memory_ids: list[str] | None = None) -> dict[str, Any]:
        now = now_iso()
        with closing(connect(self.db_path)) as conn:
            if not conn.execute("SELECT 1 FROM stage_sessions WHERE id=?", (sid,)).fetchone():
                raise KeyError("stage session not found")
            rows = conn.execute("SELECT id FROM stage_memories WHERE session_id=? AND status='active'" + (" AND id IN (%s)" % ",".join("?" * len(memory_ids)) if memory_ids else ""), (sid, *(memory_ids or []))).fetchall()
            ids = [r["id"] for r in rows]
            with transaction(conn):
                for mid in ids:
                    conn.execute("UPDATE stage_memories SET embedding=NULL, embedding_model=NULL, embedding_config_id=NULL, embedding_dimensions=NULL, embedding_status='pending', embedding_error='', embedding_attempts=0 WHERE id=?", (mid,))
                    conn.execute("INSERT INTO stage_memory_jobs(memory_id,session_id,status,attempts,max_attempts,last_error,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(memory_id) DO UPDATE SET status='pending',attempts=0,last_error='',lease_token=NULL,lease_expires_at=NULL,updated_at=excluded.updated_at", (mid, sid, "pending", 0, 3, "", now, now))
        return {"reset": len(ids)}

    def retry_failed(self, sid: str) -> dict[str, Any]:
        with self._embedding_process_lock:
            return self._retry_failed_locked(sid)

    def _retry_failed_locked(self, sid: str) -> dict[str, Any]:
        now = now_iso()
        with closing(connect(self.db_path)) as conn:
            rows = conn.execute("SELECT memory_id FROM stage_memory_jobs WHERE session_id=? AND status IN ('failed','retry','skipped')", (sid,)).fetchall()
            with transaction(conn):
                for r in rows:
                    conn.execute("UPDATE stage_memory_jobs SET status='pending', attempts=0, last_error='', lease_token=NULL, lease_expires_at=NULL, updated_at=? WHERE memory_id=?", (now, r["memory_id"]))
                    conn.execute("UPDATE stage_memories SET embedding_status='pending', embedding_error='', embedding_attempts=0 WHERE id=?", (r["memory_id"],))
            return {"reset": len(rows)}

    # ---------- hybrid retrieval ----------
    @staticmethod
    def _tokens(query: str) -> list[str]:
        q = str(query or "").lower()
        out: list[str] = []
        for run in re.findall(r"[a-z0-9_]{2,}|[\u4e00-\u9fff]{2,}", q):
            if re.fullmatch(r"[a-z0-9_]+", run):
                out.append(run)
            else:
                if len(run) <= 12: out.append(run)
                for i in range(len(run) - 1): out.append(run[i:i + 2])
        seen: set[str] = set(); res = []
        for t in out:
            if t not in seen:
                seen.add(t); res.append(t)
        return res[:80]

    def retrieve(self, sid: str, actor_id: str, query: str, *, top_k: int | None = None, threshold: float | None = None, config: dict[str, Any] | None = None, record_trace: bool = True, current_tick: int | None = None) -> dict[str, Any]:
        query = str(query or "").strip()
        if not query:
            return {"hits": [], "mode": "keyword", "trace": {"reason": "empty_query"}}
        cfg = normalize_memory_config(config if config is not None else (self.store.get_session(sid) or {}).get("config") or {})
        k = max(1, min(int(top_k if top_k is not None else cfg.get("topK", 4)), 20)); thr = _clamp(threshold if threshold is not None else cfg.get("threshold", 0.42), 0.0, 1.0, 0.42)
        trace: dict[str, Any] = {"sessionId": sid, "actorId": actor_id, "query": query, "topK": k, "threshold": thr, "ftsCandidates": 0, "keywordCandidates": 0, "vectorCandidates": 0, "accessible": 0, "embeddingConfigured": False, "embeddingOk": False, "embeddingError": "", "embeddingModel": "", "embeddingDimensions": 0, "fallbackReason": "", "rerankConfigured": False, "rerankUsed": False, "rerankError": "", "degradedReason": "", "mode": "keyword", "weights": dict(HYBRID_WEIGHTS), "ranking": {"strategy": "semantic_rank_fusion", "semanticRankWeight": HYBRID_WEIGHTS["semantic"], "keywordRankWeight": HYBRID_WEIGHTS["keyword"], "importanceWeight": HYBRID_WEIGHTS["importance"], "recencyWeight": HYBRID_WEIGHTS["recency"]}, "scoring": []}
        tokens = self._tokens(query)
        with closing(connect(self.db_path)) as conn:
            if not conn.execute("SELECT 1 FROM stage_sessions WHERE id=?", (sid,)).fetchone():
                raise KeyError("stage session not found")
            rows = conn.execute("SELECT * FROM stage_memories WHERE session_id=? AND status='active'", (sid,)).fetchall()
            memories = [self._row(r) for r in rows]
            memories = [m for m in memories if m and _can_know(m, actor_id)]
            trace["accessible"] = len(memories)
            # FTS5 candidates (trigram requires >=3 chars; short terms use substring fallback below).
            fts_ids: set[str] = set()
            terms = sorted({t for t in tokens if len(t) >= 3}, key=len, reverse=True)[:12]
            if terms:
                match = " OR ".join('"' + t.replace('"', '""') + '"' for t in terms)
                try:
                    for r in conn.execute("SELECT memory_id FROM stage_memories_fts WHERE stage_memories_fts MATCH ? LIMIT 500", (match,)).fetchall():
                        fts_ids.add(r["memory_id"])
                except Exception as exc:
                    trace["degradedReason"] = f"fts error: {exc}"
            trace["ftsCandidates"] = len(fts_ids & {m["id"] for m in memories})
            raw_kw: dict[str, float] = {}
            for m in memories:
                content = (m["content"] or "").lower(); matched = [t for t in tokens if t in content]
                # FTS candidate gets a small bonus even if tokenizer normalization differs.
                score = sum(len(t) for t in matched) + (0.5 if m["id"] in fts_ids else 0.0)
                if score > 0:
                    raw_kw[m["id"]] = score
            trace["keywordCandidates"] = len(raw_kw)
            max_kw = max(raw_kw.values()) if raw_kw else 0.0
            kw_norm = {mid: (v / max_kw if max_kw > 0 else 0.0) for mid, v in raw_kw.items()}

            embed_cfg_id = cfg.get("embeddingConfigId")
            query_vec: list[float] = []
            vec_scores: dict[str, float] = {}
            accessible_ids = {m["id"] for m in memories}
            if embed_cfg_id:
                trace["embeddingConfigured"] = True
                try:
                    info = self.repo.get_config(str(embed_cfg_id))
                    if not info or not info.get("valid") or info.get("kind") != "embedding":
                        raise RuntimeError("嵌入配置无效或类型不匹配")
                    out = mr.invoke_model(self.repo, str(embed_cfg_id), "embedding", {"input": [query]})
                    if not out.get("ok"):
                        raise RuntimeError(str(out.get("error") or "查询嵌入失败"))
                    vecs = out.get("vectors") or []
                    emb = vecs[0].get("embedding") if vecs and isinstance(vecs[0], dict) else None
                    if not isinstance(emb, list) or not emb or not all(isinstance(x, (int, float)) and math.isfinite(float(x)) for x in emb):
                        raise RuntimeError("查询嵌入响应无向量")
                    query_vec = [float(x) for x in emb]
                    model_tag = f"{info['id']}:{out.get('model') or info.get('resolved', {}).get('model') or ''}"
                    trace["embeddingModel"] = model_tag; trace["embeddingDimensions"] = len(query_vec)
                    trace["embeddingOk"] = True
                    for r in rows:
                        mid = r["id"]
                        if mid not in accessible_ids: continue
                        if not r["embedding"] or r["embedding_model"] != model_tag or r["embedding_config_id"] != info["id"] or int(r["embedding_dimensions"] or 0) != len(query_vec): continue
                        try:
                            stored_vec = unpack_vector(r["embedding"], r["embedding_dimensions"])
                        except Exception:
                            continue
                        if len(stored_vec) != len(query_vec) or not all(math.isfinite(x) for x in stored_vec): continue
                        vec_scores[mid] = cosine(query_vec, stored_vec)
                    trace["vectorCandidates"] = len(vec_scores)
                    if not vec_scores:
                        stored_dims = {int(r["embedding_dimensions"] or 0) for r in rows if r["id"] in accessible_ids and r["embedding"] and int(r["embedding_dimensions"] or 0) > 0}
                        if stored_dims and any(d != len(query_vec) for d in stored_dims):
                            trace["fallbackReason"] = "embedding_dimensions_mismatch"
                            trace["degradedReason"] = "embedding_dimensions_mismatch_fallback_keyword"
                        else:
                            trace["fallbackReason"] = "no_vectors"
                            trace["degradedReason"] = "embedding_no_vectors_fallback_keyword"
                except Exception as exc:
                    trace["embeddingError"] = str(exc)[:300]; trace["degradedReason"] = "embedding_failed_fallback_keyword"; trace["fallbackReason"] = "embedding_unavailable"
                    query_vec = []; vec_scores = {}
            else:
                trace["fallbackReason"] = "embedding_not_configured"
                trace["degradedReason"] = "embedding_not_configured_fallback_keyword"
            use_vector = bool(vec_scores) and bool(query_vec)
            trace["mode"] = "hybrid" if use_vector else "keyword"
            if use_vector:
                trace["weights"] = dict(HYBRID_WEIGHTS)
            else:
                trace["weights"] = dict(KEYWORD_WEIGHTS)
                trace["ranking"] = {"strategy": "keyword_only", "keywordWeight": KEYWORD_WEIGHTS["keyword"], "importanceWeight": KEYWORD_WEIGHTS["importance"], "recencyWeight": KEYWORD_WEIGHTS["recency"], "note": "semantic rank fusion unavailable"}
            current_tick = int(current_tick if current_tick is not None else (self._latest_tick(sid)))
            candidate_ids = set(kw_norm) | set(vec_scores)
            sem_rank: dict[str, int] = {}; sem_rank_score: dict[str, float] = {}
            kw_rank: dict[str, int] = {}; kw_rank_score: dict[str, float] = {}
            if use_vector:
                sem_order = sorted(vec_scores, key=lambda mid: (-vec_scores[mid], mid))
                n_sem = max(1, len(sem_order))
                for idx, mid in enumerate(sem_order):
                    sem_rank[mid] = idx + 1; sem_rank_score[mid] = 1.0 - idx / n_sem
                kw_order = sorted(raw_kw, key=lambda mid: (-raw_kw[mid], mid))
                n_kw = max(1, len(kw_order))
                for idx, mid in enumerate(kw_order):
                    kw_rank[mid] = idx + 1; kw_rank_score[mid] = 1.0 - idx / n_kw
            scored: list[dict[str, Any]] = []
            for m in memories:
                mid = m["id"]
                if mid not in candidate_ids: continue
                kw = kw_norm.get(mid, 0.0); vec_raw = vec_scores.get(mid); has_vec = use_vector and vec_raw is not None
                sem = max(0.0, vec_raw) if has_vec else 0.0
                if has_vec and vec_raw < thr and kw == 0.0:
                    continue
                age = max(0, current_tick - int(m["sourceTick"] or m["tick"] or 0)); recency = 1.0 / (1.0 + age / 50.0)
                if use_vector:
                    srs = sem_rank_score.get(mid, 0.0); krs = kw_rank_score.get(mid, 0.0)
                    score = HYBRID_WEIGHTS["semantic"] * srs + HYBRID_WEIGHTS["keyword"] * krs + HYBRID_WEIGHTS["importance"] * float(m["importance"]) + HYBRID_WEIGHTS["recency"] * recency
                else:
                    srs = 0.0; krs = 0.0
                    score = KEYWORD_WEIGHTS["keyword"] * kw + KEYWORD_WEIGHTS["importance"] * float(m["importance"]) + KEYWORD_WEIGHTS["recency"] * recency
                if m["memoryType"] in ("speculation", "rumor") or not m["confirmed"]:
                    score *= (0.55 + 0.45 * float(m["confidence"]))
                if score <= 0: continue
                scored.append({"memoryId": mid, "memoryType": m["memoryType"], "content": m["content"], "score": round(score, 6), "keywordScore": round(kw, 4), "vectorScore": round(float(vec_raw), 6) if vec_raw is not None else None, "semanticScore": round(sem, 6), "semanticRank": sem_rank.get(mid), "semanticRankScore": round(srs, 6), "keywordRank": kw_rank.get(mid), "keywordRankScore": round(krs, 6), "recencyScore": round(recency, 6), "importance": m["importance"], "confidence": m["confidence"], "confirmed": m["confirmed"], "visibility": m["visibility"], "ownerId": m["ownerId"], "knownBy": m["knownBy"], "sourceEventStart": m["sourceEventStart"], "sourceEventEnd": m["sourceEventEnd"], "sourceTick": m["sourceTick"], "hasEmbedding": m["hasEmbedding"]})
            scored.sort(key=lambda x: (-x["score"], x["memoryId"]))
            candidates_for_rerank = scored[: min(len(scored), max(k * 3, 12))]
            # Optional rerank over fused candidates; failure silently keeps fused ordering.
            rerank_cfg_id = cfg.get("rerankConfigId")
            if rerank_cfg_id and candidates_for_rerank:
                trace["rerankConfigured"] = True
                try:
                    info = self.repo.get_config(str(rerank_cfg_id))
                    if not info or not info.get("valid") or info.get("kind") != "rerank":
                        raise RuntimeError("重排配置无效或类型不匹配")
                    rr = mr.invoke_model(self.repo, str(rerank_cfg_id), "rerank", {"query": query, "documents": [c["content"] for c in candidates_for_rerank], "top_n": len(candidates_for_rerank)})
                    if not rr.get("ok"):
                        raise RuntimeError(str(rr.get("error") or "重排调用失败"))
                    results = rr.get("results") or []
                    max_rr = max((float(x.get("relevanceScore") or 0.0) for x in results), default=0.0) or 1.0
                    order_map = {int(x["index"]): max(0.0, min(1.0, float(x.get("relevanceScore") or 0.0) / max_rr)) for x in results if isinstance(x.get("index"), int) and 0 <= x["index"] < len(candidates_for_rerank)}
                    if order_map:
                        for idx, c in enumerate(candidates_for_rerank):
                            rr_score = order_map.get(idx, 0.0)
                            c["rerankScore"] = round(rr_score, 6); c["scoreBeforeRerank"] = c["score"]
                            c["score"] = round(0.7 * rr_score + 0.3 * c["score"], 6)
                        scored = sorted(scored, key=lambda x: (-x["score"], x["memoryId"]))
                        trace["rerankUsed"] = True
                except Exception as exc:
                    trace["rerankError"] = str(exc)[:300]
            hits = scored[:k]
            trace["scoring"] = [{kk: c.get(kk) for kk in ("memoryId", "score", "vectorScore", "semanticScore", "semanticRank", "semanticRankScore", "keywordScore", "keywordRank", "keywordRankScore", "importance", "recencyScore", "confidence", "confirmed", "rerankScore")} for c in scored[:max(k * 2, 10)]]
            if record_trace:
                now = now_iso(); tid = new_id("rag")
                with transaction(conn):
                    conn.execute("INSERT INTO stage_rag_traces(id,session_id,actor_id,query,mode,trace_json,created_at) VALUES(?,?,?,?,?,?,?)", (tid, sid, actor_id, query[:1000], trace["mode"], jdumps(trace), now))
                    for h in hits:
                        conn.execute("UPDATE stage_memories SET recall_count=recall_count+1, last_recalled_tick=? WHERE session_id=? AND id=?", (current_tick, sid, h["memoryId"]))
                trace["traceId"] = tid
        return {"hits": hits, "mode": trace["mode"], "trace": trace}

    def _latest_tick(self, sid: str) -> int:
        with closing(connect(self.db_path)) as conn:
            row = conn.execute("SELECT world_tick FROM stage_sessions WHERE id=?", (sid,)).fetchone()
        return int(row["world_tick"] or 0) if row else 0

    # ---------- branch material copy ----------
    def fork_memories(self, source_sid: str, target_sid: str, at_seq: int | None = None) -> dict[str, Any]:
        """Copy memories as of a canonical seq into another (new) session. Memory ownership/ACL stays independent; vectors reused by content hash."""
        now = now_iso(); copied = 0; vectors_reused = 0
        with closing(connect(self.db_path)) as conn:
            if not conn.execute("SELECT 1 FROM stage_sessions WHERE id=?", (target_sid,)).fetchone():
                raise KeyError("target session not found")
            if not conn.execute("SELECT 1 FROM stage_sessions WHERE id=?", (source_sid,)).fetchone():
                raise KeyError("source session not found")
            cutoff_tick: int | None = None
            if at_seq is not None:
                snap = conn.execute("SELECT state_json FROM stage_world_snapshots WHERE session_id=? AND seq<=? ORDER BY seq DESC, state_version DESC LIMIT 1", (source_sid, int(at_seq))).fetchone()
                if snap:
                    base = _loads(snap["state_json"], {}); cutoff_tick = int(base.get("tick") or 0)
            rows = conn.execute("SELECT * FROM stage_memories WHERE session_id=? AND status IN ('active','superseded') ORDER BY rowid", (source_sid,)).fetchall()
            with transaction(conn):
                for r in rows:
                    m = self._row(r)
                    if m is None: continue
                    if at_seq is not None:
                        end = r["source_event_end"] if r["source_event_end"] is not None else r["event_seq"]
                        if end is not None and int(end) > int(at_seq): continue
                        if cutoff_tick is not None and int(r["source_tick"] or r["world_tick"] or 0) > cutoff_tick and end is None: continue
                    existing = conn.execute("SELECT id FROM stage_memories WHERE session_id=? AND origin_memory_id=?", (target_sid, r["origin_memory_id"] or r["id"])).fetchone()
                    if existing: continue
                    mid = new_id("mem")
                    reuse = bool(r["embedding"]) and r["embedding_model"] is not None
                    conn.execute("INSERT INTO stage_memories(id,session_id,kind,memory_type,owner_id,event_seq,source_event_start,source_event_end,scene_id,location_id,world_tick,source_tick,content,importance,confidence,confirmed,status,superseded_by,visibility,known_by_json,embedding,embedding_model,embedding_config_id,embedding_dimensions,embedding_status,embedding_error,embedding_attempts,recall_count,origin_session_id,origin_memory_id,content_hash,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", (mid, target_sid, r["kind"], r["memory_type"], r["owner_id"], r["event_seq"], r["source_event_start"], r["source_event_end"], r["scene_id"], r["location_id"], r["world_tick"], r["source_tick"], r["content"], r["importance"], r["confidence"], r["confirmed"], r["status"], None, r["visibility"], r["known_by_json"], r["embedding"] if reuse else None, r["embedding_model"] if reuse else None, r["embedding_config_id"] if reuse else None, r["embedding_dimensions"] if reuse else None, "done" if reuse else "pending", "", r["embedding_attempts"] if reuse else 0, 0, source_sid, r["origin_memory_id"] or r["id"], r["content_hash"], now))
                    conn.execute("INSERT INTO stage_memories_fts(memory_id,content) VALUES(?,?)", (mid, r["content"]))
                    if not reuse:
                        conn.execute("INSERT INTO stage_memory_jobs(memory_id,session_id,status,attempts,max_attempts,last_error,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)", (mid, target_sid, "pending", 0, 3, "", now, now))
                    else:
                        vectors_reused += 1
                    copied += 1
                # remap superseded links within copied copies
                copies = conn.execute("SELECT id, origin_memory_id FROM stage_memories WHERE session_id=? AND origin_session_id=?", (target_sid, source_sid)).fetchall()
                mapping = {c["origin_memory_id"]: c["id"] for c in copies}
                src_sup = {r["id"]: r["superseded_by"] for r in rows}
                for c in copies:
                    target_sup = src_sup.get(c["origin_memory_id"])
                    if target_sup and target_sup in mapping:
                        conn.execute("UPDATE stage_memories SET superseded_by=? WHERE id=?", (mapping[target_sup], c["id"]))
        return {"copied": copied, "vectorsReused": vectors_reused}

    # ---------- read-only memory graph (vector or keyword fallback) ----------
    def get_memory_graph(self, sid: str, threshold: float = 0.55, limit: int = 240) -> dict[str, Any]:
        thr = _clamp(threshold, 0.0, 1.0, 0.55)
        try:
            lim = int(limit)
        except (TypeError, ValueError):
            lim = 240
        lim = max(20, min(500, lim))
        with closing(connect(self.db_path)) as conn:
            sess = conn.execute("SELECT config_json, state_json FROM stage_sessions WHERE id=?", (sid,)).fetchone()
            if not sess: raise KeyError("stage session not found")
            rows = conn.execute("SELECT rowid AS rid, * FROM stage_memories WHERE session_id=? ORDER BY world_tick DESC, importance DESC, rowid DESC", (sid,)).fetchall()
            paused = self._paused_conn(conn, sid, _loads(sess["state_json"], {}))
        cfg = normalize_memory_config(_loads(sess["config_json"], {}))
        active = [r for r in rows if r["status"] == "active"]
        selected = active[:lim]
        emb_counts = {"done": 0, "pending": 0, "failed": 0, "skipped": 0}
        for r in rows:
            st = str(r["embedding_status"] or "pending")
            if st == "retry": st = "pending"
            if st in emb_counts: emb_counts[st] += 1
        embed_cfg_id = cfg.get("embeddingConfigId")
        config_valid = False; current_model = ""; configured_dims = 0
        if embed_cfg_id and self.repo is not None:
            try:
                info = self.repo.get_config(str(embed_cfg_id))
                if info and info.get("valid") and info.get("kind") == "embedding":
                    resolved = info.get("resolved") or {}
                    model = str(resolved.get("model") or info.get("modelModel") or "")
                    if model:
                        config_valid = True; current_model = model
                        params = resolved.get("params") if isinstance(resolved.get("params"), dict) else {}
                        raw_dims = params.get("dimensions")
                        try:
                            d = int(raw_dims) if raw_dims not in (None, "") else 0
                        except (TypeError, ValueError):
                            d = 0
                        if 1 <= d <= 65536: configured_dims = d
            except Exception:
                config_valid = False
        usable: dict[str, tuple[int, list[float]]] = {}
        for r in active:
            vec = _valid_stored_vector(r)
            if vec is None: continue
            unit = _unit_vector(vec)
            if unit is not None: usable[r["id"]] = (len(vec), unit)
        usable_rows = [r for r in active if r["id"] in usable]
        compatible_ids: set[str] = set(); mode = "keyword"; fallback_reason = ""
        display_model = current_model if config_valid else ""
        if config_valid:
            same_model = [r for r in usable_rows if r["embedding_config_id"] == embed_cfg_id and _embedding_model_matches(r["embedding_model"], embed_cfg_id, current_model)]
            compat_rows: list[Any] = []
            if configured_dims > 0:
                compat_rows = [r for r in same_model if usable[r["id"]][0] == configured_dims]
                if not compat_rows:
                    if not usable_rows: fallback_reason = "no_vectors"
                    elif same_model or all(usable[r["id"]][0] != configured_dims for r in usable_rows): fallback_reason = "embedding_dimensions_mismatch"
                    else: fallback_reason = "embedding_unavailable"
            elif same_model:
                groups: dict[int, list[Any]] = {}
                for r in same_model: groups.setdefault(usable[r["id"]][0], []).append(r)
                chosen = max(groups, key=lambda d: (len(groups[d]), max(int(r["rid"]) for r in groups[d]), d))
                configured_dims = chosen; compat_rows = groups[chosen]
            else:
                fallback_reason = "embedding_unavailable" if usable_rows else "no_vectors"
            if compat_rows:
                mode = "vector"; compatible_ids = {r["id"] for r in compat_rows}; fallback_reason = ""
        else:
            if usable_rows:
                groups2: dict[tuple[str, int], list[Any]] = {}
                for r in usable_rows:
                    key = (str(r["embedding_model"] or ""), usable[r["id"]][0])
                    groups2.setdefault(key, []).append(r)
                best = max(groups2, key=lambda k: (len(groups2[k]), max(int(r["rid"]) for r in groups2[k]), k[0]))
                compat_rows = groups2[best]
                mode = "vector"; compatible_ids = {r["id"] for r in compat_rows}; fallback_reason = ""
                configured_dims = best[1]; display_model = best[0]
            else:
                fallback_reason = "embedding_unavailable" if embed_cfg_id else "embedding_not_configured"
        selected_ids = [r["id"] for r in selected]
        nodes_by_id: dict[str, dict[str, Any]] = {}
        for r in selected:
            nodes_by_id[r["id"]] = {"id": r["id"], "content": r["content"], "memoryType": r["memory_type"], "status": r["status"], "ownerId": r["owner_id"], "tick": int(r["world_tick"] or 0), "importance": float(r["importance"]), "confidence": float(r["confidence"]), "confirmed": bool(r["confirmed"]), "x": 0.0, "y": 0.0, "hasEmbedding": False, "degraded": True, "degree": 0}
        keyword_threshold: float | None = None
        if mode == "vector":
            emb_ids = [mid for mid in selected_ids if mid in compatible_ids]
            pos: dict[str, tuple[float, float]] = {}
            deg_by_id: dict[str, int] = {}
            edges: list[dict[str, Any]] = []
            if emb_ids:
                vecs = [usable[mid][1] for mid in emb_ids]
                m = len(emb_ids)
                sims = [[1.0 if i == j else 0.0 for j in range(m)] for i in range(m)]
                for i in range(m):
                    for j in range(i + 1, m):
                        w = max(-1.0, min(1.0, _dot(vecs[i], vecs[j])))
                        sims[i][j] = w; sims[j][i] = w
                cand = [(i, j, sims[i][j]) for i in range(m) for j in range(i + 1, m) if sims[i][j] + 1e-12 >= thr]
                edges, degs = _select_graph_edges(emb_ids, cand, "vector")
                deg_by_id = {mid: degs[i] for i, mid in enumerate(emb_ids)}
                pos = _project_vectors(sims, emb_ids)
            non_ids = sorted((mid for mid in selected_ids if mid not in compatible_ids), key=lambda mid: (int(nodes_by_id[mid]["tick"]), mid))
            for idx, mid in enumerate(non_ids):
                angle = -math.pi / 2 + 2 * math.pi * idx / max(1, len(non_ids))
                pos[mid] = (0.92 * math.cos(angle), 0.92 * math.sin(angle))
            for mid in selected_ids:
                node = nodes_by_id[mid]; has = mid in compatible_ids; x, y = pos.get(mid, (0.0, 0.0))
                node.update({"x": _coord(x), "y": _coord(y), "hasEmbedding": has, "degraded": not has, "degree": int(deg_by_id.get(mid, 0))})
        else:
            keyword_threshold = max(0.05, min(0.6, thr * 0.35))
            token_sets = [set(self._tokens(nodes_by_id[mid]["content"])) for mid in selected_ids]
            cand = []
            for i in range(len(selected_ids)):
                ti = token_sets[i]
                for j in range(i + 1, len(selected_ids)):
                    tj = token_sets[j]; union = ti | tj
                    if not union: continue
                    inter = len(ti & tj)
                    if inter and inter / len(union) + 1e-12 >= keyword_threshold:
                        cand.append((i, j, inter / len(union)))
            edges, degs = _select_graph_edges(selected_ids, cand, "keyword")
            order = sorted(selected_ids, key=lambda mid: (nodes_by_id[mid]["memoryType"], str(nodes_by_id[mid]["ownerId"] or ""), int(nodes_by_id[mid]["tick"]), mid))
            cpos = _circle_positions(order, 0.86)
            for idx, mid in enumerate(selected_ids):
                x, y = cpos[mid]
                nodes_by_id[mid].update({"x": _coord(x), "y": _coord(y), "hasEmbedding": False, "degraded": True, "degree": int(degs[idx])})
        nodes = [nodes_by_id[mid] for mid in selected_ids]
        by_type: dict[str, int] = {}
        for n in nodes: by_type[n["memoryType"]] = by_type.get(n["memoryType"], 0) + 1
        visible = sum(1 for n in nodes if n["hasEmbedding"])
        embedding_info = {"configured": bool(config_valid), "paused": bool(paused), "model": display_model, "dimensions": int(configured_dims if mode == "vector" or config_valid else 0), **emb_counts, "total": len(rows)}
        stats = {"nodes": len(nodes), "edges": len(edges), "total": len(active), "byType": by_type, "visibleVectorNodes": visible, "keywordOnlyNodes": len(nodes) - visible, "truncated": len(active) > len(selected)}
        out: dict[str, Any] = {"sessionId": sid, "mode": mode, "fallbackReason": fallback_reason, "embedding": embedding_info, "threshold": thr, "stats": stats, "nodes": nodes, "edges": edges}
        if keyword_threshold is not None: out["keywordThreshold"] = round(keyword_threshold, 6)
        return out


def _dot(a: list[float], b: list[float]) -> float:
    if not a or len(a) != len(b): return 0.0
    return float(sum(map(operator.mul, a, b)))


def _unit_vector(vec: list[float]) -> list[float] | None:
    norm = math.sqrt(_dot(vec, vec))
    if not math.isfinite(norm) or norm <= 1e-12: return None
    return [x / norm for x in vec]


def _coord(v: float) -> float:
    if not math.isfinite(v): return 0.0
    return round(max(-1.0, min(1.0, float(v))), 6)


def _embedding_model_matches(stored_tag: Any, cfg_id: Any, current_model: str) -> bool:
    prefix = f"{cfg_id}:"
    tag = str(stored_tag or "")
    if not tag.startswith(prefix): return False
    stored = tag[len(prefix):].strip().lower(); current = str(current_model or "").strip().lower()
    if not stored or not current: return False
    return stored == current or stored.rsplit("/", 1)[-1] == current.rsplit("/", 1)[-1]


def _valid_stored_vector(row: Any) -> list[float] | None:
    try:
        blob = row["embedding"]; dims = int(row["embedding_dimensions"] or 0)
    except Exception:
        return None
    if not blob or dims <= 0: return None
    try:
        raw = bytes(blob)
        if len(raw) != dims * 4: return None
        vec = list(struct.unpack("<" + "f" * dims, raw))
    except Exception:
        return None
    if not all(math.isfinite(x) for x in vec): return None
    return vec


def _circle_positions(ids: list[str], radius: float = 0.86) -> dict[str, tuple[float, float]]:
    n = len(ids)
    if n == 0: return {}
    if n == 1: return {ids[0]: (0.0, -radius)}
    out: dict[str, tuple[float, float]] = {}
    for i, mid in enumerate(ids):
        angle = -math.pi / 2 + 2 * math.pi * i / n
        out[mid] = (radius * math.cos(angle), radius * math.sin(angle))
    return out


def _top_components(gram: list[list[float]], count: int = 2) -> list[tuple[float, list[float]]]:
    n = len(gram)
    work = [row[:] for row in gram]
    basis: list[list[float]] = []; out: list[tuple[float, list[float]]] = []
    for comp in range(min(count, n)):
        v = [math.sin((i + 1) * (1.7 + 0.9 * comp) + 0.3 * (comp + 1)) + (0.2 if i == comp else 0.0) for i in range(n)]
        norm = math.sqrt(_dot(v, v))
        if norm <= 1e-15: break
        v = [x / norm for x in v]
        for u in basis:
            proj = _dot(v, u); v = [x - proj * y for x, y in zip(v, u)]
        norm = math.sqrt(_dot(v, v))
        if norm <= 1e-15: break
        v = [x / norm for x in v]
        lam = 0.0
        for _ in range(64):
            w = [float(sum(map(operator.mul, row, v))) for row in work]
            wn = math.sqrt(_dot(w, w))
            if not math.isfinite(wn) or wn <= 1e-14:
                lam = 0.0; v = [0.0] * n; break
            v = [x / wn for x in w]; lam = wn
        idx = max(range(n), key=lambda i: abs(v[i]))
        if v[idx] < 0: v = [-x for x in v]
        lam = max(0.0, lam)
        out.append((lam, v)); basis.append(v)
        for i in range(n):
            lv = lam * v[i]; row = work[i]
            for j in range(n): row[j] -= lv * v[j]
    return out


def _project_vectors(sims: list[list[float]], ids: list[str]) -> dict[str, tuple[float, float]]:
    n = len(ids)
    if n == 0: return {}
    if n == 1: return {ids[0]: (0.0, 0.0)}
    row_means = [sum(row) / n for row in sims]
    grand = sum(row_means) / n
    gram = [[sims[i][j] - row_means[i] - row_means[j] + grand for j in range(n)] for i in range(n)]
    comps = _top_components(gram, 2)
    if not comps or comps[0][0] <= 1e-10:
        return _circle_positions(sorted(ids), 0.55)
    lam1, v1 = comps[0]
    lam2, v2 = comps[1] if len(comps) > 1 else (0.0, [0.0] * n)
    s1 = math.sqrt(max(0.0, lam1)); s2 = math.sqrt(max(0.0, lam2))
    coords = [[s1 * v1[i], s2 * v2[i]] for i in range(n)]
    max_abs = max(max(abs(x), abs(y)) for x, y in coords)
    if not math.isfinite(max_abs) or max_abs <= 1e-12:
        return _circle_positions(sorted(ids), 0.55)
    scale = 0.78 / max_abs
    coords = [[x * scale, y * scale] for x, y in coords]
    if lam2 <= 1e-10:
        for i, c in enumerate(coords): c[1] += 0.05 * math.sin((i + 1) * 2.399963229728653)
    seen: dict[tuple[float, float], int] = {}
    for i, c in enumerate(coords):
        key = (round(c[0], 4), round(c[1], 4)); dup = seen.get(key, 0); seen[key] = dup + 1
        if dup:
            angle = dup * 2.399963229728653 + i * 0.3; r = min(0.08, 0.02 * dup)
            c[0] += r * math.cos(angle); c[1] += r * math.sin(angle)
    return {ids[i]: (_coord(coords[i][0]), _coord(coords[i][1])) for i in range(n)}


def _select_graph_edges(ids: list[str], cand: list[tuple[int, int, float]], kind: str) -> tuple[list[dict[str, Any]], list[int]]:
    n = len(ids); deg = [0] * n; edges: list[dict[str, Any]] = []
    ordered = sorted(cand, key=lambda t: (-t[2], ids[t[0]], ids[t[1]]))
    for i, j, w in ordered:
        if deg[i] >= GRAPH_MAX_NEIGHBORS or deg[j] >= GRAPH_MAX_NEIGHBORS: continue
        deg[i] += 1; deg[j] += 1
        edges.append({"source": ids[i], "target": ids[j], "weight": round(max(0.0, min(1.0, float(w))), 6), "kind": kind})
    return edges, deg


def normalize_memory_config(raw: Any) -> dict[str, Any]:
    cfg = raw if isinstance(raw, dict) else {}
    mem = cfg.get("memory") if isinstance(cfg.get("memory"), dict) else {}
    def clean_id(v: Any) -> str | None:
        s = str(v or "").strip()
        return s[:120] or None
    return {"topK": max(1, min(20, int(mem.get("topK") or 4))) if isinstance(mem.get("topK"), (int, float, str)) and str(mem.get("topK") or "4").replace(".", "", 1).isdigit() else 4, "threshold": _clamp(mem.get("threshold", 0.42), 0.0, 1.0, 0.42), "embeddingConfigId": clean_id(mem.get("embeddingConfigId")), "rerankConfigId": clean_id(mem.get("rerankConfigId"))}
