"""SQLite persistence for the Stage engine (short synchronous transactions owned by one session actor)."""
from __future__ import annotations

import hashlib
import json
import sqlite3
from contextlib import closing
from pathlib import Path
from typing import Any

from ..database.connection import connect, new_id, now_iso, transaction
from ..database.repo import jdumps
from .world import CanonicalEventError, _apply_inplace, rebuild_world, validate_event


class StageTickError(Exception):
    def __init__(self, message: str, code: str = "tick_conflict"):
        super().__init__(message)
        self.message = message
        self.code = code

SCHEMA_FILE = Path(__file__).resolve().parent / "schema.sql"

STAGE_TABLES = [
    "stage_backgrounds",
    "stage_cast_profiles",
    "stage_media_assets",
    "stage_memory_jobs", "stage_rag_traces",
    "stage_proposals", "stage_ticks", "stage_world_snapshots",
    "stage_commands", "stage_model_calls", "stage_memories_fts", "stage_memories", "stage_schedules",
    "stage_plot_threads", "stage_relationships", "stage_character_states", "stage_snapshots", "stage_events",
    "stage_scenes", "stage_sessions",
]


def loads(value: Any, default: Any = None):
    if value is None or value == "":
        return default
    try:
        return json.loads(value)
    except Exception:
        return default


class StageStore:
    def __init__(self, db_path: Path | str):
        self.db_path = Path(db_path)

    @staticmethod
    def _row(row) -> dict[str, Any] | None:
        return dict(row) if row is not None else None

    def init(self) -> None:
        conn = connect(self.db_path)
        try:
            conn.executescript(SCHEMA_FILE.read_text(encoding="utf-8"))
            cols = {r[1] for r in conn.execute("PRAGMA table_info(stage_events)").fetchall()}
            if "state_version" not in cols:
                conn.execute("ALTER TABLE stage_events ADD COLUMN state_version INTEGER NOT NULL DEFAULT 0")
            if "origin_event_id" not in cols:
                conn.execute("ALTER TABLE stage_events ADD COLUMN origin_event_id TEXT")
            if "origin_session_id" not in cols:
                conn.execute("ALTER TABLE stage_events ADD COLUMN origin_session_id TEXT")
            mem_cols = {r[1] for r in conn.execute("PRAGMA table_info(stage_memories)").fetchall()}
            for name, decl in (("memory_type", "TEXT NOT NULL DEFAULT 'fact'"), ("source_event_start", "INTEGER"), ("source_event_end", "INTEGER"), ("location_id", "TEXT"), ("source_tick", "INTEGER NOT NULL DEFAULT 0"), ("confidence", "REAL NOT NULL DEFAULT 1.0"), ("confirmed", "INTEGER NOT NULL DEFAULT 1"), ("status", "TEXT NOT NULL DEFAULT 'active'"), ("superseded_by", "TEXT"), ("known_by_json", "TEXT NOT NULL DEFAULT '[]'"), ("embedding_config_id", "TEXT"), ("embedding_dimensions", "INTEGER"), ("embedding_status", "TEXT NOT NULL DEFAULT 'pending'"), ("embedding_error", "TEXT NOT NULL DEFAULT ''"), ("embedding_updated_at", "TEXT"), ("embedding_attempts", "INTEGER NOT NULL DEFAULT 0"), ("recall_count", "INTEGER NOT NULL DEFAULT 0"), ("last_recalled_tick", "INTEGER"), ("origin_session_id", "TEXT"), ("origin_memory_id", "TEXT"), ("content_hash", "TEXT NOT NULL DEFAULT ''")):
                if name not in mem_cols:
                    conn.execute(f"ALTER TABLE stage_memories ADD COLUMN {name} {decl}")
            job_cols = {r[1] for r in conn.execute("PRAGMA table_info(stage_memory_jobs)").fetchall()}
            for name, decl in (("lease_token", "TEXT"), ("lease_expires_at", "REAL")):
                if name not in job_cols:
                    conn.execute(f"ALTER TABLE stage_memory_jobs ADD COLUMN {name} {decl}")
            media_cols = {r[1] for r in conn.execute("PRAGMA table_info(stage_media_assets)").fetchall()}
            if "source_asset_id" not in media_cols:
                conn.execute("ALTER TABLE stage_media_assets ADD COLUMN source_asset_id TEXT")
            call_cols = {r[1] for r in conn.execute("PRAGMA table_info(stage_model_calls)").fetchall()}
            for name, decl in (("config_id", "TEXT"), ("config_version", "TEXT NOT NULL DEFAULT ''"), ("preset_id", "TEXT"), ("preset_version", "TEXT NOT NULL DEFAULT ''"), ("prompt_version", "TEXT NOT NULL DEFAULT ''"), ("schema_version", "TEXT NOT NULL DEFAULT ''"), ("call_kind", "TEXT NOT NULL DEFAULT 'chat'")):
                if name not in call_cols:
                    conn.execute(f"ALTER TABLE stage_model_calls ADD COLUMN {name} {decl}")
        finally:
            conn.close()

    # ---------------- sessions / scenes ----------------
    def create_session(self, *, sid: str, title: str, config: dict, state: dict, scene_id: str, status: str = "waiting_player") -> None:
        now = now_iso()
        with closing(connect(self.db_path)) as conn:
            with transaction(conn):
                conn.execute(
                    "INSERT INTO stage_sessions(id,title,status,head_seq,world_tick,scene_id,config_json,state_json,error,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
                    (sid, title, status, 0, int(state.get("tick") or 0), scene_id, jdumps(config), jdumps(state), "", now, now),
                )

    def commit(self, sid: str, events: list[dict], state: dict, *, status: str | None = None, error: str = "", snapshot: bool = True, extra_sql: list[tuple[str, tuple]] | None = None, causation_id: str | None = None) -> list[dict]:
        """Append events + persist projected state/projections atomically. Assigns seq/eventId/createdAt."""
        now = now_iso()
        with closing(connect(self.db_path)) as conn:
            with transaction(conn):
                row = conn.execute("SELECT head_seq, world_tick, status, scene_id FROM stage_sessions WHERE id=?", (sid,)).fetchone()
                if not row:
                    raise KeyError("stage session not found")
                seq = int(row["head_seq"])
                out = []
                for raw in events:
                    seq += 1
                    ev = dict(raw)
                    ev.setdefault("eventId", new_id("ev"))
                    ev.setdefault("createdAt", now)
                    ev.update({"sessionId": sid, "seq": seq, "kind": "event", "protocol": "stage.event.v1"})
                    ev.setdefault("causationId", causation_id)
                    payload = ev.get("payload") or {}
                    conn.execute(
                        "INSERT INTO stage_events(session_id,seq,event_id,type,actor_id,scene_id,world_tick,visibility,payload_json,causation_id,correlation_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
                        (sid, seq, ev["eventId"], ev["type"], ev.get("actorId") or "", ev.get("sceneId") or row["scene_id"], int(ev.get("worldTick") or 0), ev.get("visibility") or "public", jdumps(payload), ev.get("causationId"), ev.get("correlationId"), ev["createdAt"]),
                    )
                    out.append(ev)
                head = seq
                state["headSeq"] = head
                if status is None:
                    status = row["status"]
                state["status"] = status
                state["error"] = error
                conn.execute(
                    "UPDATE stage_sessions SET head_seq=?, world_tick=?, status=?, state_json=?, error=?, updated_at=? WHERE id=?",
                    (head, int(state.get("tick") or 0), status, jdumps(state), error, now, sid),
                )
                for ch in state.get("cast") or []:
                    conn.execute(
                        "INSERT INTO stage_character_states(session_id,character_id,name,location,emotion,expression,goal,last_action,active,updated_seq) VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(session_id,character_id) DO UPDATE SET name=excluded.name,location=excluded.location,emotion=excluded.emotion,expression=excluded.expression,goal=excluded.goal,last_action=excluded.last_action,active=excluded.active,updated_seq=excluded.updated_seq",
                        (sid, str(ch.get("id")), str(ch.get("name") or ""), str(ch.get("location") or ""), str(ch.get("emotion") or "calm"), str(ch.get("expression") or ""), str(ch.get("goal") or ""), str(ch.get("lastAction") or ""), 1 if ch.get("active", True) else 0, int(ch.get("updatedSeq") or 0)),
                    )
                for sql, args in (extra_sql or []):
                    conn.execute(sql, args)
                if snapshot:
                    conn.execute("INSERT OR REPLACE INTO stage_snapshots(session_id,seq,world_tick,state_json,created_at) VALUES(?,?,?,?,?)", (sid, head, int(state.get("tick") or 0), jdumps(state), now))
        return out

    def save_state(self, sid: str, state: dict, *, status: str | None = None, error: str | None = None) -> None:
        now = now_iso()
        with closing(connect(self.db_path)) as conn:
            with transaction(conn):
                row = conn.execute("SELECT status, error FROM stage_sessions WHERE id=?", (sid,)).fetchone()
                if not row:
                    return
                st = status if status is not None else row["status"]
                er = error if error is not None else row["error"]
                state["status"] = st
                state["error"] = er
                conn.execute("UPDATE stage_sessions SET status=?, state_json=?, error=?, updated_at=? WHERE id=?", (st, jdumps(state), er, now, sid))

    def update_config(self, sid: str, config: dict[str, Any]) -> None:
        now = now_iso()
        with closing(connect(self.db_path)) as conn:
            with transaction(conn):
                conn.execute("UPDATE stage_sessions SET config_json=?, updated_at=? WHERE id=?", (jdumps(config), now, sid))

    def get_session(self, sid: str) -> dict[str, Any] | None:
        with closing(connect(self.db_path)) as conn:
            row = conn.execute("SELECT * FROM stage_sessions WHERE id=?", (sid,)).fetchone()
        if not row:
            return None
        d = dict(row)
        return {
            "id": d["id"], "title": d["title"], "status": d["status"], "headSeq": d["head_seq"], "worldTick": d["world_tick"],
            "sceneId": d["scene_id"], "config": loads(d["config_json"], {}), "state": loads(d["state_json"], {}), "error": d["error"],
            "createdAt": d["created_at"], "updatedAt": d["updated_at"],
        }

    def get_state_snapshot(self, sid: str, at_seq: int | None = None) -> dict[str, Any] | None:
        with closing(connect(self.db_path)) as conn:
            if at_seq is None:
                row = conn.execute("SELECT state_json FROM stage_snapshots WHERE session_id=? ORDER BY seq DESC LIMIT 1", (sid,)).fetchone()
            else:
                row = conn.execute("SELECT state_json FROM stage_snapshots WHERE session_id=? AND seq<=? ORDER BY seq DESC LIMIT 1", (sid, int(at_seq))).fetchone()
        return loads(row["state_json"], None) if row else None

    def list_sessions(self) -> list[dict[str, Any]]:
        with closing(connect(self.db_path)) as conn:
            rows = conn.execute("SELECT * FROM stage_sessions ORDER BY updated_at DESC, created_at DESC").fetchall()
            call_rows = conn.execute("SELECT session_id, SUM(total_tokens) AS tokens, COUNT(*) AS calls FROM stage_model_calls GROUP BY session_id").fetchall()
        usage = {r["session_id"]: {"tokens": int(r["tokens"] or 0), "calls": int(r["calls"] or 0)} for r in call_rows}
        items = []
        for row in rows:
            d = dict(row)
            cfg = loads(d["config_json"], {})
            state = loads(d["state_json"], {})
            sim = state.get("sim") if isinstance(state.get("sim"), dict) else None
            if sim:
                from .world import world_clock_label
                cards = {c.get("id"): c for c in (cfg.get("cast") or [])}
                cast = [{"id": cid, "name": ch.get("name"), "glyph": (cards.get(cid) or {}).get("glyph") or (ch.get("name") or "角")[:1], "tone": (cards.get(cid) or {}).get("tone") or "paper"} for cid, ch in (sim.get("characters") or {}).items() if cid != "player"]
                locs = {lid: loc.get("name") or "" for lid, loc in (sim.get("locations") or {}).items()}
                cur_loc = (sim.get("scene") or {}).get("locationId") or ""
                conf_scene = cfg.get("scene") or {}
                scene = {"id": (sim.get("scene") or {}).get("id"), "title": conf_scene.get("title") or (sim.get("scene") or {}).get("title") or "", "location": locs.get(cur_loc, cur_loc), "timeLabel": world_clock_label(sim), "description": conf_scene.get("description") or ""}
                items.append({
                    "id": d["id"], "title": d["title"], "status": d["status"], "headSeq": d["head_seq"], "worldTick": d["world_tick"],
                    "sceneId": d["scene_id"], "error": d["error"], "cast": cast, "scene": scene,
                    "usage": usage.get(d["id"], {"tokens": 0, "calls": 0}), "playerName": (cfg.get("player") or {}).get("name") or "",
                    "createdAt": d["created_at"], "updatedAt": d["updated_at"], "engine": "world", "clockLabel": world_clock_label(sim), "worldVersion": int(sim.get("version") or 0), "beatCount": int(state.get("beatCount") or 0),
                })
                continue
            cast = [{"id": c.get("id"), "name": c.get("name")} for c in (state.get("cast") or [])]
            items.append({
                "id": d["id"], "title": d["title"], "status": d["status"], "headSeq": d["head_seq"], "worldTick": d["world_tick"],
                "sceneId": d["scene_id"], "error": d["error"], "cast": cast, "scene": state.get("scene"),
                "usage": usage.get(d["id"], {"tokens": 0, "calls": 0}), "playerName": (cfg.get("player") or {}).get("name") or "",
                "createdAt": d["created_at"], "updatedAt": d["updated_at"], "engine": "legacy",
            })
        return items

    def delete_session(self, sid: str) -> bool:
        with closing(connect(self.db_path)) as conn:
            with transaction(conn):
                cur = conn.execute("DELETE FROM stage_sessions WHERE id=?", (sid,))
            return cur.rowcount > 0

    # ---------------- per-story background ----------------
    def get_background_meta(self, sid: str) -> dict[str, Any] | None:
        with closing(connect(self.db_path)) as conn:
            row = conn.execute("SELECT session_id,mime,filename,size,version,updated_at FROM stage_backgrounds WHERE session_id=?", (sid,)).fetchone()
        if not row:
            return None
        return {"mime": row["mime"], "filename": row["filename"], "size": int(row["size"]), "version": row["version"], "updatedAt": row["updated_at"],
                "url": f"/api/stage/sessions/{sid}/background?v={row['version']}"}

    def get_background(self, sid: str) -> dict[str, Any] | None:
        with closing(connect(self.db_path)) as conn:
            row = conn.execute("SELECT * FROM stage_backgrounds WHERE session_id=?", (sid,)).fetchone()
        return dict(row) if row else None

    def set_background(self, sid: str, mime: str, filename: str, data: bytes) -> None:
        now = now_iso()
        with closing(connect(self.db_path)) as conn:
            with transaction(conn):
                conn.execute(
                    "INSERT INTO stage_backgrounds(session_id,mime,filename,data,size,version,updated_at) VALUES(?,?,?,?,?,?,?) "
                    "ON CONFLICT(session_id) DO UPDATE SET mime=excluded.mime,filename=excluded.filename,data=excluded.data,size=excluded.size,version=excluded.version,updated_at=excluded.updated_at",
                    (sid, mime, filename, sqlite3.Binary(data), len(data), new_id("bg"), now),
                )

    def delete_background(self, sid: str) -> bool:
        with closing(connect(self.db_path)) as conn:
            with transaction(conn):
                cur = conn.execute("DELETE FROM stage_backgrounds WHERE session_id=?", (sid,))
            return cur.rowcount > 0

    # ---------------- events ----------------
    def get_events(self, sid: str, after_seq: int = 0, limit: int = 200) -> dict[str, Any]:
        limit = max(1, min(int(limit or 200), 1000))
        after = max(0, int(after_seq or 0))
        with closing(connect(self.db_path)) as conn:
            rows = conn.execute("SELECT * FROM stage_events WHERE session_id=? AND seq>? ORDER BY seq ASC LIMIT ?", (sid, after, limit + 1)).fetchall()
            head_row = conn.execute("SELECT COALESCE(MAX(seq),0) AS h FROM stage_events WHERE session_id=?", (sid,)).fetchone()
            total = conn.execute("SELECT COUNT(*) AS c FROM stage_events WHERE session_id=?", (sid,)).fetchone()["c"]
        has_more = len(rows) > limit
        rows = rows[:limit]
        events = []
        for r in rows:
            events.append({
                "kind": "event", "protocol": "stage.event.v1", "eventId": r["event_id"], "sessionId": r["session_id"], "seq": r["seq"],
                "type": r["type"], "actorId": r["actor_id"], "sceneId": r["scene_id"], "worldTick": r["world_tick"],
                "visibility": r["visibility"], "payload": loads(r["payload_json"], {}), "causationId": r["causation_id"],
                "correlationId": r["correlation_id"], "stateVersion": int(r["state_version"] or 0), "originEventId": r["origin_event_id"] if "origin_event_id" in r.keys() else None, "originSessionId": r["origin_session_id"] if "origin_session_id" in r.keys() else None, "createdAt": r["created_at"],
            })
        return {"events": events, "headSeq": int(head_row["h"] or 0), "hasMore": has_more, "total": int(total), "afterSeq": after}

    def recent_events(self, sid: str, limit: int) -> list[dict[str, Any]]:
        """Newest N events returned oldest-first. Only reads the tail rows needed for a prompt."""
        limit = max(1, int(limit or 24))
        with closing(connect(self.db_path)) as conn:
            rows = conn.execute("SELECT * FROM stage_events WHERE session_id=? ORDER BY seq DESC LIMIT ?", (sid, limit)).fetchall()
        out = []
        for r in reversed(rows):
            out.append({"seq": r["seq"], "type": r["type"], "actorId": r["actor_id"], "worldTick": r["world_tick"], "payload": loads(r["payload_json"], {})})
        return out

    # ---------------- model ledger ----------------
    def record_model_call(self, sid: str, call: dict[str, Any]) -> None:
        with closing(connect(self.db_path)) as conn:
            with transaction(conn):
                conn.execute(
                    "INSERT INTO stage_model_calls(id,session_id,beat_id,role,actor_id,provider_id,config_id,config_version,preset_id,preset_version,prompt_version,schema_version,call_kind,model,status,attempt,prompt_tokens,completion_tokens,total_tokens,cached_tokens,latency_ms,error,response_excerpt,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    (call.get("id") or new_id("call"), sid, call.get("beatId"), call.get("role") or "", call.get("actorId") or "", call.get("providerId"), call.get("configId"), call.get("configVersion") or "", call.get("presetId"), call.get("presetVersion") or "", call.get("promptVersion") or "", call.get("schemaVersion") or "", call.get("callKind") or "chat", call.get("model") or "", call.get("status") or "ok", int(call.get("attempt") or 1), int(call.get("promptTokens") or 0), int(call.get("completionTokens") or 0), int(call.get("totalTokens") or 0), int(call.get("cachedTokens") or 0), int(call.get("latencyMs") or 0), str(call.get("error") or "")[:1000], str(call.get("responseExcerpt") or "")[:1000], call.get("createdAt") or now_iso()),
                )

    def list_model_calls(self, sid: str, limit: int = 100) -> list[dict[str, Any]]:
        with closing(connect(self.db_path)) as conn:
            rows = conn.execute("SELECT * FROM stage_model_calls WHERE session_id=? ORDER BY created_at DESC, rowid DESC LIMIT ?", (sid, max(1, min(int(limit or 100), 500)))).fetchall()
        return [{
            "id": r["id"], "beatId": r["beat_id"], "role": r["role"], "actorId": r["actor_id"], "providerId": r["provider_id"],
            "model": r["model"], "status": r["status"], "attempt": r["attempt"], "promptTokens": r["prompt_tokens"],
            "completionTokens": r["completion_tokens"], "totalTokens": r["total_tokens"], "cachedTokens": r["cached_tokens"],
            "latencyMs": r["latency_ms"], "error": r["error"], "responseExcerpt": r["response_excerpt"], "createdAt": r["created_at"],
            "configId": r["config_id"] if "config_id" in r.keys() else None, "configVersion": r["config_version"] if "config_version" in r.keys() else "",
            "presetId": r["preset_id"] if "preset_id" in r.keys() else None, "presetVersion": r["preset_version"] if "preset_version" in r.keys() else "",
            "promptVersion": r["prompt_version"] if "prompt_version" in r.keys() else "", "schemaVersion": r["schema_version"] if "schema_version" in r.keys() else "",
            "callKind": r["call_kind"] if "call_kind" in r.keys() else "chat",
        } for r in rows]

    # ---------------- commands ----------------
    def get_command(self, sid: str, command_id: str) -> dict[str, Any] | None:
        with closing(connect(self.db_path)) as conn:
            row = conn.execute("SELECT * FROM stage_commands WHERE session_id=? AND command_id=?", (sid, command_id)).fetchone()
        return self._command_row(row)

    @staticmethod
    def _command_row(row) -> dict[str, Any] | None:
        if not row:
            return None
        return {"commandId": row["command_id"], "sessionId": row["session_id"], "type": row["type"], "payload": loads(row["payload_json"], {}), "status": row["status"], "acceptedSeq": row["accepted_seq"], "error": row["error"], "createdAt": row["created_at"], "updatedAt": row["updated_at"]}

    def insert_command(self, sid: str, command_id: str, type: str, payload: dict[str, Any]) -> dict[str, Any] | None:
        """Insert queued command atomically; returns None if the id already exists (idempotent retry)."""
        now = now_iso()
        with closing(connect(self.db_path)) as conn:
            with transaction(conn):
                existing = conn.execute("SELECT * FROM stage_commands WHERE session_id=? AND command_id=?", (sid, command_id)).fetchone()
                if existing:
                    return None
                conn.execute("INSERT INTO stage_commands(session_id,command_id,type,payload_json,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?)", (sid, command_id, type, jdumps(payload), "queued", now, now))
                row = conn.execute("SELECT * FROM stage_commands WHERE session_id=? AND command_id=?", (sid, command_id)).fetchone()
        return self._command_row(row)

    def update_command(self, sid: str, command_id: str, *, status: str, accepted_seq: int | None = None, error: str = "") -> None:
        with closing(connect(self.db_path)) as conn:
            with transaction(conn):
                conn.execute("UPDATE stage_commands SET status=?, accepted_seq=COALESCE(?,accepted_seq), error=?, updated_at=? WHERE session_id=? AND command_id=?", (status, accepted_seq, error[:1000], now_iso(), sid, command_id))

    def pending_commands(self, sid: str) -> list[dict[str, Any]]:
        with closing(connect(self.db_path)) as conn:
            rows = conn.execute("SELECT * FROM stage_commands WHERE session_id=? AND status IN ('queued','running') ORDER BY created_at ASC, rowid ASC", (sid,)).fetchall()
        return [self._command_row(r) for r in rows if r]

    def list_commands(self, sid: str, limit: int = 50) -> list[dict[str, Any]]:
        with closing(connect(self.db_path)) as conn:
            rows = conn.execute("SELECT * FROM stage_commands WHERE session_id=? ORDER BY created_at DESC, rowid DESC LIMIT ?", (sid, max(1, min(int(limit or 50), 200)))).fetchall()
        return [self._command_row(r) for r in rows if r]

    # ---------------- world simulation foundation ----------------
    @staticmethod
    def _tick_row(row) -> dict[str, Any] | None:
        if not row:
            return None
        return {"sessionId": row["session_id"], "tickId": row["tick_id"], "worldTick": row["world_tick"], "baseVersion": row["base_version"], "status": row["status"], "inputHash": row["input_hash"], "resultHash": row["result_hash"], "commitSeq": row["commit_seq"], "error": row["error"], "createdAt": row["created_at"], "updatedAt": row["updated_at"], "committedAt": row["committed_at"]}

    def create_world_session(self, sid: str, title: str, world: dict[str, Any], *, config: dict[str, Any] | None = None, status: str = "waiting_player", extra_state: dict[str, Any] | None = None) -> None:
        """Create a Stage session driven by the deterministic world engine (state_json['sim'] holds WorldState v0)."""
        now = now_iso()
        state = {"sim": world, "tick": int(world.get("tick") or 0), "status": status, "error": "", "headSeq": 0, "version": int(world.get("version") or 0)}
        if isinstance(extra_state, dict):
            state.update(extra_state)
        with closing(connect(self.db_path)) as conn:
            with transaction(conn):
                conn.execute("INSERT INTO stage_sessions(id,title,status,head_seq,world_tick,scene_id,config_json,state_json,error,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)", (sid, title, status, 0, int(world.get("tick") or 0), (world.get("scene") or {}).get("locationId"), jdumps(config or {}), jdumps(state), "", now, now))
                conn.execute("INSERT INTO stage_world_snapshots(session_id,state_version,seq,world_tick,state_json,created_at) VALUES(?,?,?,?,?,?)", (sid, int(world.get("version") or 0), 0, int(world.get("tick") or 0), jdumps(world), now))
                self._project_world(conn, sid, world)

    def begin_tick(self, sid: str, tick_id: str, *, base_version: int | None = None, input_hash: str = "") -> dict[str, Any]:
        """Open a planning cycle. Idempotent for an existing tickId; never allows two open ticks for one session."""
        now = now_iso()
        with closing(connect(self.db_path)) as conn:
            with transaction(conn):
                sess = conn.execute("SELECT state_json, head_seq FROM stage_sessions WHERE id=?", (sid,)).fetchone()
                if not sess:
                    raise StageTickError("stage session not found", "not_found")
                state = loads(sess["state_json"], {})
                world = state.get("sim")
                if not isinstance(world, dict):
                    raise StageTickError("session is not driven by the world engine", "not_world_engine")
                existing = conn.execute("SELECT * FROM stage_ticks WHERE session_id=? AND tick_id=?", (sid, tick_id)).fetchone()
                if existing:
                    return self._tick_row(existing)
                open_row = conn.execute("SELECT tick_id FROM stage_ticks WHERE session_id=? AND status IN ('open','running') LIMIT 1", (sid,)).fetchone()
                if open_row:
                    raise StageTickError(f"已有未结算的拍 {open_row['tick_id']}", "tick_in_progress")
                current = int(world.get("version") or 0)
                if base_version is None:
                    base_version = current
                if int(base_version) != current:
                    raise StageTickError(f"基于版本 {base_version} 的拍已过期，当前世界版本为 {current}", "stale_world")
                conn.execute("INSERT INTO stage_ticks(session_id,tick_id,world_tick,base_version,status,input_hash,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)", (sid, tick_id, int(world.get("tick") or 0), current, "open", input_hash, now, now))
                row = conn.execute("SELECT * FROM stage_ticks WHERE session_id=? AND tick_id=?", (sid, tick_id)).fetchone()
            return self._tick_row(row)

    def record_proposal(self, sid: str, tick_id: str, record: dict[str, Any]) -> None:
        now = now_iso()
        status = str(record.get("status") or "pending")
        payload = record.get("proposal") if isinstance(record.get("proposal"), dict) else {}
        pid = str(record.get("proposalId") or "")
        if not pid:
            return
        with closing(connect(self.db_path)) as conn:
            with transaction(conn):
                conn.execute("INSERT INTO stage_proposals(session_id,tick_id,proposal_id,actor_id,base_version,kind,status,payload_json,error,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(session_id,proposal_id) DO UPDATE SET status=excluded.status, payload_json=excluded.payload_json, error=excluded.error, updated_at=excluded.updated_at", (sid, tick_id, pid, str(record.get("actorId") or ""), int(record.get("baseVersion") or 0), str((payload or {}).get("kind") or "character.action"), status, jdumps(payload or {}), str(record.get("reason") or "")[:500], now, now))

    def list_proposals(self, sid: str, tick_id: str | None = None) -> list[dict[str, Any]]:
        with closing(connect(self.db_path)) as conn:
            if tick_id is None:
                rows = conn.execute("SELECT * FROM stage_proposals WHERE session_id=? ORDER BY created_at, tick_id, proposal_id", (sid,)).fetchall()
            else:
                rows = conn.execute("SELECT * FROM stage_proposals WHERE session_id=? AND tick_id=? ORDER BY proposal_id", (sid, tick_id)).fetchall()
        return [{"proposalId": r["proposal_id"], "tickId": r["tick_id"], "actorId": r["actor_id"], "baseVersion": r["base_version"], "kind": r["kind"], "status": r["status"], "proposal": loads(r["payload_json"], {}), "error": r["error"], "createdAt": r["created_at"], "updatedAt": r["updated_at"]} for r in rows]

    def list_ticks(self, sid: str, limit: int = 100) -> list[dict[str, Any]]:
        with closing(connect(self.db_path)) as conn:
            rows = conn.execute("SELECT * FROM stage_ticks WHERE session_id=? ORDER BY created_at DESC, rowid DESC LIMIT ?", (sid, max(1, min(int(limit or 100), 500)))).fetchall()
        return [self._tick_row(r) for r in rows if r]

    def abort_tick(self, sid: str, tick_id: str, error: str = "aborted") -> None:
        now = now_iso()
        with closing(connect(self.db_path)) as conn:
            with transaction(conn):
                conn.execute("UPDATE stage_ticks SET status='aborted', error=?, updated_at=? WHERE session_id=? AND tick_id=? AND status IN ('open','running')", (error[:500], now, sid, tick_id))
                conn.execute("UPDATE stage_proposals SET status='cancelled', error=?, updated_at=? WHERE session_id=? AND tick_id=? AND status IN ('pending','accepted')", (error[:500], now, sid, tick_id))

    def commit_world_tick(self, sid: str, tick_id: str, base_version: int, events: list[dict[str, Any]], *, input_hash: str = "", status: str | None = None, error: str = "", state_patch: dict[str, Any] | None = None) -> dict[str, Any]:
        """Public wrapper: a stale optimistic commit must leave a durable aborted-tick record after transaction rollback."""
        try:
            return self._commit_world_tick_tx(sid, tick_id, base_version, events, input_hash=input_hash, status=status, error=error, state_patch=state_patch)
        except StageTickError as exc:
            if exc.code == "stale_world":
                self.abort_tick(sid, tick_id, exc.message)
            raise

    def _commit_world_tick_tx(self, sid: str, tick_id: str, base_version: int, events: list[dict[str, Any]], *, input_hash: str = "", status: str | None = None, error: str = "", state_patch: dict[str, Any] | None = None) -> dict[str, Any]:
        """Atomically validate + reduce canonical events, append log, snapshot and projections; idempotent per tickId."""
        now = now_iso()
        with closing(connect(self.db_path)) as conn:
            with transaction(conn):
                sess = conn.execute("SELECT head_seq, status, state_json FROM stage_sessions WHERE id=?", (sid,)).fetchone()
                if not sess:
                    raise StageTickError("stage session not found", "not_found")
                state = loads(sess["state_json"], {})
                if isinstance(state_patch, dict):
                    state.update(__import__("copy").deepcopy(state_patch))
                world = state.get("sim")
                if not isinstance(world, dict):
                    raise StageTickError("session is not driven by the world engine", "not_world_engine")
                tick_row = conn.execute("SELECT * FROM stage_ticks WHERE session_id=? AND tick_id=?", (sid, tick_id)).fetchone()
                if not tick_row:
                    raise StageTickError("拍尚未 begin_tick，不能提交", "tick_not_open")
                if tick_row["status"] == "committed":
                    old = conn.execute("SELECT * FROM stage_events WHERE session_id=? AND seq<=? ORDER BY seq", (sid, tick_row["commit_seq"] or 0)).fetchall()
                    # Return only the events from that committed tick (causationId or stateVersion match).
                    target_v = int(tick_row["base_version"]) + 1
                    evs = [self._event_row(r) for r in old if int(r["state_version"] or 0) == target_v]
                    return {"events": evs, "world": loads(conn.execute("SELECT state_json FROM stage_world_snapshots WHERE session_id=? AND state_version=?", (sid, target_v)).fetchone()["state_json"], {}), "idempotent": True, "stateVersion": target_v, "commitSeq": int(tick_row["commit_seq"] or 0)}
                if tick_row["status"] != "open":
                    raise StageTickError(f"拍已处于 {tick_row['status']} 状态，不能提交", "tick_aborted")
                current_version = int(world.get("version") or 0)
                if int(base_version) != current_version or int(tick_row["base_version"]) != current_version:
                    # Raising rolls back this transaction; the public wrapper durably marks the tick aborted afterwards.
                    raise StageTickError(f"提议基于版本 {base_version}，但当前世界版本为 {current_version}；整个拍已作废", "stale_world")
                if not isinstance(events, list):
                    raise StageTickError("events 必须是数组", "schema")
                target_version = current_version + 1
                working = __import__("copy").deepcopy(world)
                head = int(sess["head_seq"] or 0)
                out: list[dict[str, Any]] = []
                for raw in events:
                    if not isinstance(raw, dict):
                        raise CanonicalEventError("事件必须是对象", "schema")
                    seq = head + 1
                    ev = validate_event(raw, working)
                    ev["seq"] = seq
                    ev["stateVersion"] = target_version
                    ev["eventVersion"] = 1
                    if not ev.get("causationId"):
                        ev["causationId"] = tick_id
                    _apply_inplace(working, ev)
                    head = seq
                    actual = {
                        "kind": "event", "protocol": "stage.event.v1", "eventId": new_id("ev"), "sessionId": sid, "seq": seq,
                        "type": ev["type"], "actorId": ev.get("actorId") or "", "sceneId": ev.get("sceneId") or (world.get("scene") or {}).get("locationId"),
                        "worldTick": int(ev.get("worldTick") if ev.get("worldTick") is not None else working.get("tick") or 0),
                        "visibility": ev.get("visibility") or "public", "payload": ev["payload"], "causationId": ev.get("causationId"),
                        "correlationId": ev.get("correlationId"), "stateVersion": target_version, "createdAt": now,
                    }
                    conn.execute("INSERT INTO stage_events(session_id,seq,event_id,type,actor_id,scene_id,world_tick,visibility,payload_json,causation_id,correlation_id,state_version,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)", (sid, seq, actual["eventId"], actual["type"], actual["actorId"], actual["sceneId"], actual["worldTick"], actual["visibility"], jdumps(actual["payload"]), actual["causationId"], actual["correlationId"], target_version, now))
                    out.append(actual)
                working["version"] = target_version
                # Derive long-term memories from this atomic batch of canonical events (same transaction; deterministic).
                from .memory import StageMemoryService
                memory_ids = StageMemoryService(self, None).archive_events(conn, sid, world, out)
                state["sim"] = working
                state["tick"] = int(working.get("tick") or 0)
                state["version"] = target_version
                state["headSeq"] = head
                status_out = status or sess["status"]
                state["status"] = status_out
                state["error"] = error
                conn.execute("UPDATE stage_sessions SET head_seq=?, world_tick=?, status=?, state_json=?, error=?, updated_at=? WHERE id=?", (head, int(working.get("tick") or 0), status_out, jdumps(state), error, now, sid))
                conn.execute("INSERT INTO stage_snapshots(session_id,seq,world_tick,state_json,created_at) VALUES(?,?,?,?,?) ON CONFLICT(session_id,seq) DO UPDATE SET world_tick=excluded.world_tick,state_json=excluded.state_json,created_at=excluded.created_at", (sid, head, int(working.get("tick") or 0), jdumps(state), now))
                conn.execute("INSERT OR REPLACE INTO stage_world_snapshots(session_id,state_version,seq,world_tick,state_json,created_at) VALUES(?,?,?,?,?,?)", (sid, target_version, head, int(working.get("tick") or 0), jdumps(working), now))
                result_hash = hashlib.sha256(json.dumps([{"type": e["type"], "payload": e["payload"]} for e in out], ensure_ascii=False, sort_keys=True).encode("utf-8")).hexdigest()
                conn.execute("UPDATE stage_ticks SET status='committed', commit_seq=?, result_hash=?, input_hash=CASE WHEN input_hash='' THEN ? ELSE input_hash END, error='', updated_at=?, committed_at=? WHERE session_id=? AND tick_id=?", (head, result_hash, input_hash, now, now, sid, tick_id))
                conn.execute("UPDATE stage_proposals SET status='committed', updated_at=? WHERE session_id=? AND tick_id=? AND status='accepted'", (now, sid, tick_id))
                self._project_world(conn, sid, working)
            return {"events": out, "world": working, "idempotent": False, "stateVersion": target_version, "commitSeq": head}

    def _project_world(self, conn, sid: str, world: dict[str, Any]) -> None:
        """Rebuild inspectable relational projections in the same transaction as the canonical events."""
        conn.execute("DELETE FROM stage_character_states WHERE session_id=?", (sid,))
        for cid, ch in sorted((world.get("characters") or {}).items()):
            conn.execute("INSERT INTO stage_character_states(session_id,character_id,name,location,emotion,expression,goal,last_action,active,updated_seq) VALUES(?,?,?,?,?,?,?,?,?,?)", (sid, cid, str(ch.get("name") or ""), str(ch.get("location") or ""), str(ch.get("emotion") or "calm"), str(ch.get("expression") or ""), str(ch.get("goal") or ""), str(ch.get("lastAction") or "")[:500], 1 if ch.get("active", True) else 0, int(ch.get("updatedSeq") or 0)))
        conn.execute("DELETE FROM stage_relationships WHERE session_id=?", (sid,))
        for rel in (world.get("relationships") or {}).values():
            conn.execute("INSERT INTO stage_relationships(session_id,from_id,to_id,affinity,trust,flags_json,updated_seq) VALUES(?,?,?,?,?,?,?)", (sid, rel["from"], rel["to"], float(rel.get("affinity") or 0), float(rel.get("trust") or 0), jdumps({"tension": float(rel.get("tension") or 0), "respect": float(rel.get("respect") or 0)}), int(rel.get("updatedSeq") or 0)))
        conn.execute("DELETE FROM stage_plot_threads WHERE session_id=?", (sid,))
        for plot in (world.get("plots") or {}).values():
            conn.execute("INSERT INTO stage_plot_threads(id,session_id,title,kind,status,priority,data_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)", (f"{sid}:{plot['id']}", sid, str(plot.get("title") or ""), str(plot.get("kind") or "main"), str(plot.get("status") or "open"), int(plot.get("priority") or 50), jdumps({"progress": plot.get("progress", 0), "note": plot.get("note") or ""}), now_iso(), now_iso()))
        conn.execute("DELETE FROM stage_schedules WHERE session_id=?", (sid,))
        for sched in world.get("schedules") or []:
            conn.execute("INSERT INTO stage_schedules(id,session_id,due_tick,kind,payload_json,status,created_at) VALUES(?,?,?,?,?,?,?)", (f"{sid}:{sched['id']}", sid, int(sched.get("dueTick") or 0), str(sched.get("kind") or ""), jdumps(sched.get("payload") or {}), str(sched.get("status") or "pending"), now_iso()))

    @staticmethod
    def _event_row(r) -> dict[str, Any]:
        return {"kind": "event", "protocol": "stage.event.v1", "eventId": r["event_id"], "sessionId": r["session_id"], "seq": r["seq"], "type": r["type"], "actorId": r["actor_id"], "sceneId": r["scene_id"], "worldTick": r["world_tick"], "visibility": r["visibility"], "payload": loads(r["payload_json"], {}), "causationId": r["causation_id"], "correlationId": r["correlation_id"], "stateVersion": int(r["state_version"] or 0), "originEventId": r["origin_event_id"] if "origin_event_id" in r.keys() else None, "originSessionId": r["origin_session_id"] if "origin_session_id" in r.keys() else None, "createdAt": r["created_at"]}

    def recover_incomplete_ticks(self, sid: str | None = None) -> list[dict[str, Any]]:
        """Crash recovery: open ticks never became canonical; abort them and expire their proposals. World snapshots stay untouched."""
        now = now_iso()
        with closing(connect(self.db_path)) as conn:
            with transaction(conn):
                if sid:
                    rows = conn.execute("SELECT * FROM stage_ticks WHERE session_id=? AND status IN ('open','running')", (sid,)).fetchall()
                    conn.execute("UPDATE stage_ticks SET status='aborted', error='server_restart: unfinished tick discarded', updated_at=? WHERE session_id=? AND status IN ('open','running')", (now, sid))
                    conn.execute("UPDATE stage_proposals SET status='cancelled', error='server_restart', updated_at=? WHERE session_id=? AND status IN ('pending','accepted')", (now, sid))
                else:
                    rows = conn.execute("SELECT * FROM stage_ticks WHERE status IN ('open','running')").fetchall()
                    conn.execute("UPDATE stage_ticks SET status='aborted', error='server_restart: unfinished tick discarded', updated_at=? WHERE status IN ('open','running')", (now,))
                    conn.execute("UPDATE stage_proposals SET status='cancelled', error='server_restart', updated_at=? WHERE status IN ('pending','accepted')", (now,))
            out = []
            for r in rows:
                item = self._tick_row(r)
                item["status"] = "aborted"
                item["error"] = "server_restart: unfinished tick discarded"
                out.append(item)
            return out

    def get_world(self, sid: str, at_seq: int | None = None) -> dict[str, Any] | None:
        """Latest world projection or deterministic projection at/before a canonical seq from nearest snapshot + event replay."""
        with closing(connect(self.db_path)) as conn:
            if at_seq is None:
                row = conn.execute("SELECT state_json FROM stage_world_snapshots WHERE session_id=? ORDER BY state_version DESC LIMIT 1", (sid,)).fetchone()
                if row:
                    return loads(row["state_json"], None)
                sess = conn.execute("SELECT state_json FROM stage_sessions WHERE id=?", (sid,)).fetchone()
                return loads(sess["state_json"], {}).get("sim") if sess else None
            snap = conn.execute("SELECT state_json, seq FROM stage_world_snapshots WHERE session_id=? AND seq<=? ORDER BY seq DESC, state_version DESC LIMIT 1", (sid, int(at_seq))).fetchone()
            if not snap:
                return None
            base = loads(snap["state_json"], {})
            rows = conn.execute("SELECT * FROM stage_events WHERE session_id=? AND seq>? AND seq<=? AND state_version>? ORDER BY seq", (sid, int(snap["seq"]), int(at_seq), int(base.get("version") or 0))).fetchall()
            partial = False
            if rows:
                last_sv = int(rows[-1]["state_version"] or 0)
                if last_sv > 0:
                    total_in_batch = conn.execute("SELECT COUNT(*) AS c FROM stage_events WHERE session_id=? AND state_version=?", (sid, last_sv)).fetchone()["c"]
                    selected_in_batch = sum(1 for r in rows if int(r["state_version"] or 0) == last_sv)
                    partial = selected_in_batch < int(total_in_batch)
        events = [self._event_row(r) for r in rows]
        if not events:
            return base
        return rebuild_world(base, events, partial_last=partial)

    def get_world_snapshot_at(self, sid: str, at_seq: int | None = None) -> dict[str, Any] | None:
        with closing(connect(self.db_path)) as conn:
            if at_seq is None:
                row = conn.execute("SELECT * FROM stage_world_snapshots WHERE session_id=? ORDER BY state_version DESC LIMIT 1", (sid,)).fetchone()
            else:
                row = conn.execute("SELECT * FROM stage_world_snapshots WHERE session_id=? AND seq<=? ORDER BY seq DESC, state_version DESC LIMIT 1", (sid, int(at_seq))).fetchone()
        if not row:
            return None
        return {"stateVersion": row["state_version"], "seq": row["seq"], "worldTick": row["world_tick"], "world": loads(row["state_json"], {}), "createdAt": row["created_at"]}

    def cost_summary(self, sid: str | None = None) -> dict[str, Any]:
        """Aggregate model call ledger for a session or all sessions (usage/count/latency, no built-in vendor prices)."""
        where = "WHERE session_id=?" if sid else ""; args: tuple = (sid,) if sid else ()
        with closing(connect(self.db_path)) as conn:
            if sid and not conn.execute("SELECT 1 FROM stage_sessions WHERE id=?", (sid,)).fetchone():
                raise KeyError("stage session not found")
            rows = conn.execute(f"SELECT session_id,role,actor_id,model,status,config_id,config_version,call_kind,prompt_tokens,completion_tokens,total_tokens,cached_tokens,latency_ms FROM stage_model_calls {where}", args).fetchall()
        def bucket():
            return {"calls": 0, "ok": 0, "error": 0, "cancelled": 0, "promptTokens": 0, "completionTokens": 0, "totalTokens": 0, "cachedTokens": 0, "latencyMs": 0}
        totals = bucket(); by_role: dict[str, Any] = {}; by_model: dict[str, Any] = {}; by_actor: dict[str, Any] = {}; by_status: dict[str, Any] = {}; by_config: dict[str, Any] = {}; by_session: dict[str, Any] = {}
        def add(d: dict[str, Any], key: str, r) -> None:
            b = d.setdefault(key, bucket()); b["calls"] += 1; st = str(r["status"] or "ok"); b[st if st in ("ok", "error", "cancelled") else "error"] += 1
            for src, dst in (("prompt_tokens", "promptTokens"), ("completion_tokens", "completionTokens"), ("total_tokens", "totalTokens"), ("cached_tokens", "cachedTokens"), ("latency_ms", "latencyMs")): b[dst] += int(r[src] or 0)
        for r in rows:
            add({"t": totals}, "t", r); add(by_role, str(r["role"] or "unknown"), r); add(by_model, str(r["model"] or "unknown"), r); add(by_actor, str(r["actor_id"] or "unknown"), r); add(by_status, str(r["status"] or "ok"), r); add(by_config, f"{r['config_id'] or '-'}@{r['config_version'] or '-'}", r); add(by_session, str(r["session_id"]), r)
        return {"sessionId": sid, "totals": totals, "byRole": by_role, "byModel": by_model, "byActor": by_actor, "byStatus": by_status, "byConfigVersion": by_config, "bySession": by_session if not sid else {sid: by_session.get(sid, bucket())}, "pricing": {"included": False, "note": "账本提供 tokens/调用/延迟用量；金额需要按所选模型供应商单价另行估算"}}

    # ---------------- reset ----------------
    def clear_all(self) -> None:
        with closing(connect(self.db_path)) as conn:
            with transaction(conn):
                for table in STAGE_TABLES:
                    try:
                        conn.execute(f"DELETE FROM {table}")
                    except sqlite3.OperationalError:
                        pass
