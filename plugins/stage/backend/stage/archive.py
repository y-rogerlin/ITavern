"""Stage archive/fork utilities (phase 4): independent event-boundary forks, secret-free export/import bundles."""
from __future__ import annotations

import base64
import copy
import hashlib
import json
import math
import struct
from contextlib import closing
from typing import Any

from ..database.connection import connect, new_id, now_iso, transaction
from ..database.repo import jdumps
from ..security import compact_key, is_sensitive_key, redact_export_headers, redact_export_params, redact_urls_in_text, sanitize_url_credentials
from .background import validate_background

ARCHIVE_SCHEMA = "itavern.stage.archive.v1"
MAX_ARCHIVE_ASSET_BYTES = 32 * 1024 * 1024
_SECRET_KEYS = {"apikey", "api_key", "authorization", "x-api-key", "proxy-authorization", "cookie", "set-cookie"}
_SECRET_KEYS_COMPACT = {compact_key(k) for k in _SECRET_KEYS}
_PARAM_CONTAINERS = {"extraparams", "params", "defaults"}
_HEADER_CONTAINERS = {"extraheaders", "headers"}
_ENV_CONTAINERS = {"env", "envvars", "environmentvariables", "envmap"}
_URL_KEYS = {"baseurl", "proxy", "url", "endpoint", "remoteurl", "uri"}
_ERROR_KEYS = {"error", "errormessage", "error_message", "lasterror", "last_error"}


class ArchiveError(ValueError):
    pass


def _loads(v: Any, default: Any):
    if v is None or v == "":
        return default
    try:
        return json.loads(v)
    except Exception:
        return default


def _normalize_numbers(obj: Any) -> Any:
    """JSON round-trip stable numbers: JS turns 0.0/-0.0 into 0, so integral floats are canonicalized to ints."""
    if isinstance(obj, float):
        if not math.isfinite(obj):
            raise ArchiveError("归档包含非有限数值")
        return int(obj) if obj.is_integer() else obj
    if isinstance(obj, dict):
        return {k: _normalize_numbers(v) for k, v in obj.items()}
    if isinstance(obj, list):
        return [_normalize_numbers(x) for x in obj]
    return obj


def _canonical_bytes(obj: Any) -> bytes:
    return json.dumps(_normalize_numbers(obj), ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")


def _digest(obj: Any) -> str:
    return hashlib.sha256(_canonical_bytes(obj)).hexdigest()


def _sanitize(obj: Any) -> Any:
    """Recursively strip credential material from archived configuration/state.

    Free-form parameter/header/env maps keep only allowlisted scalar parameters; secret-named keys
    and every other custom value are omitted. URL fields lose userinfo and sensitive query values.
    """
    if isinstance(obj, dict):
        out = {}
        for k, v in obj.items():
            ck = compact_key(k)
            if ck in _SECRET_KEYS_COMPACT or is_sensitive_key(k):
                continue
            if ck in _PARAM_CONTAINERS and isinstance(v, dict):
                out[k] = redact_export_params(v, drop=True)
                continue
            if ck in _HEADER_CONTAINERS and isinstance(v, dict):
                out[k] = redact_export_headers(v, drop_sensitive=True, drop=True)
                continue
            if ck in _ENV_CONTAINERS and isinstance(v, dict):
                out[k] = redact_export_params(v, allowlist=frozenset(), drop=True)
                continue
            if ck in _URL_KEYS and isinstance(v, str):
                out[k] = sanitize_url_credentials(v)
                continue
            out[k] = _sanitize(v)
        return out
    if isinstance(obj, list):
        return [_sanitize(x) for x in obj]
    if isinstance(obj, str) and obj.startswith("data:") and ";base64," in obj[:100]:
        return obj  # data URLs for appearance/memory images are content, not credentials
    if isinstance(obj, str):
        return redact_urls_in_text(obj)
    return obj


def _strip_error_text(obj: Any) -> Any:
    """Error summaries may echo upstream bodies or proxy URLs; never export their free-form text."""
    if isinstance(obj, dict):
        out = {}
        for k, v in obj.items():
            if str(k).lower() in _ERROR_KEYS:
                if isinstance(v, str):
                    out[k] = ""
                elif isinstance(v, (dict, list)):
                    out[k] = "" if v else copy.deepcopy(v)
                else:
                    out[k] = v
                continue
            out[k] = _strip_error_text(v)
        return out
    if isinstance(obj, list):
        return [_strip_error_text(x) for x in obj]
    return obj


def _contains_secret(obj: Any) -> bool:
    if isinstance(obj, dict):
        for k, v in obj.items():
            if str(k).lower() in _SECRET_KEYS:
                return True
            if _contains_secret(v):
                return True
    elif isinstance(obj, list):
        return any(_contains_secret(x) for x in obj)
    return False


# ---------------- fork ----------------
def resolve_commit_boundary(conn, sid: str, at_seq: int | None) -> tuple[int, int]:
    """Return (seq, stateVersion) of the latest committed snapshot at or before at_seq."""
    if at_seq is None:
        row = conn.execute("SELECT seq, state_version FROM stage_world_snapshots WHERE session_id=? ORDER BY seq DESC, state_version DESC LIMIT 1", (sid,)).fetchone()
    else:
        row = conn.execute("SELECT seq, state_version FROM stage_world_snapshots WHERE session_id=? AND seq<=? ORDER BY seq DESC, state_version DESC LIMIT 1", (sid, max(0, int(at_seq)))).fetchone()
    if not row:
        return 0, 0
    return int(row["seq"] or 0), int(row["state_version"] or 0)


def fork_world_session(store, source_sid: str, *, at_seq: int | None = None, title: str | None = None) -> dict[str, Any]:
    """Fork a world-driven session at a committed canonical boundary into a new independent session (events copied, log separate)."""
    now = now_iso(); new_sid = new_id("stage")
    from .memory import StageMemoryService
    with closing(connect(store.db_path)) as conn:
        src = conn.execute("SELECT * FROM stage_sessions WHERE id=?", (source_sid,)).fetchone()
        if not src:
            raise KeyError("stage session not found")
        src_state = _loads(src["state_json"], {})
        if not isinstance(src_state.get("sim"), dict):
            raise ArchiveError("只有世界引擎会话支持从事件 Fork")
        boundary, version = resolve_commit_boundary(conn, source_sid, at_seq)
        snap = conn.execute("SELECT state_json FROM stage_world_snapshots WHERE session_id=? AND seq=? AND state_version=? LIMIT 1", (source_sid, boundary, version)).fetchone()
        if not snap and boundary > 0:
            raise ArchiveError("找不到该事件边界的已提交世界快照")
        world = copy.deepcopy(_loads(snap["state_json"], src_state["sim"]) if snap else src_state["sim"])
        if int(world.get("version") or 0) != version:
            version = int(world.get("version") or 0)
        source_title = str(src["title"] or "演出")
        new_title = str(title or f"{source_title} · 分支@{boundary}").strip()[:120]
        config = copy.deepcopy(_loads(src["config_json"], {}))
        config["forkedFrom"] = {"sessionId": source_sid, "atSeq": boundary, "stateVersion": version, "title": source_title, "forkedAt": now}
        wrapper = copy.deepcopy(src_state)
        wrapper.update({"sessionId": new_sid, "status": "waiting_player", "error": "", "headSeq": boundary, "tick": int(world.get("tick") or 0), "version": version, "sim": world, "autoBeats": 0, "beatCount": 0, "usage": {"promptTokens": 0, "completionTokens": 0, "totalTokens": 0, "cachedTokens": 0}, "showCooldowns": {}})
        show = dict(wrapper.get("show") or {}); show["createdAt"] = now; show["forkedFrom"] = config["forkedFrom"]; wrapper["show"] = show
        events_copied = 0
        with transaction(conn):
            conn.execute("INSERT INTO stage_sessions(id,title,status,head_seq,world_tick,scene_id,config_json,state_json,error,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)", (new_sid, new_title, "waiting_player", boundary, int(world.get("tick") or 0), src["scene_id"], jdumps(config), jdumps(wrapper), "", now, now))
            conn.execute("INSERT INTO stage_world_snapshots(session_id,state_version,seq,world_tick,state_json,created_at) VALUES(?,?,?,?,?,?)", (new_sid, version, boundary, int(world.get("tick") or 0), jdumps(world), now))
            conn.execute("INSERT INTO stage_snapshots(session_id,seq,world_tick,state_json,created_at) VALUES(?,?,?,?,?)", (new_sid, boundary, int(world.get("tick") or 0), jdumps(wrapper), now))
            # Preserve every committed world snapshot in the copied prefix so historical projections inside the fork stay available.
            for ws in conn.execute("SELECT * FROM stage_world_snapshots WHERE session_id=? AND seq<=? AND state_version<>? ORDER BY state_version", (source_sid, boundary, version)).fetchall():
                conn.execute("INSERT OR REPLACE INTO stage_world_snapshots(session_id,state_version,seq,world_tick,state_json,created_at) VALUES(?,?,?,?,?,?)", (new_sid, ws["state_version"], ws["seq"], ws["world_tick"], ws["state_json"], ws["created_at"]))
            src_events = conn.execute("SELECT * FROM stage_events WHERE session_id=? AND seq<=? ORDER BY seq", (source_sid, boundary)).fetchall()
            for r in src_events:
                conn.execute("INSERT INTO stage_events(session_id,seq,event_id,type,actor_id,scene_id,world_tick,visibility,payload_json,causation_id,correlation_id,state_version,origin_event_id,origin_session_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", (new_sid, r["seq"], new_id("ev"), r["type"], r["actor_id"], r["scene_id"], r["world_tick"], r["visibility"], r["payload_json"], r["causation_id"], r["correlation_id"], r["state_version"], r["origin_event_id"] or r["event_id"], r["origin_session_id"] or source_sid, r["created_at"]))
                events_copied += 1
            store._project_world(conn, new_sid, world)
            bg = conn.execute("SELECT * FROM stage_backgrounds WHERE session_id=?", (source_sid,)).fetchone()
            if bg:
                conn.execute("INSERT INTO stage_backgrounds(session_id,mime,filename,data,size,version,updated_at) VALUES(?,?,?,?,?,?,?)",
                             (new_sid, bg["mime"], bg["filename"], bg["data"], bg["size"], new_id("bg"), now))
    memory_info = StageMemoryService(store, None).fork_memories(source_sid, new_sid, boundary)
    row = store.get_session(new_sid) or {}
    return {"sessionId": new_sid, "title": new_title, "sourceSessionId": source_sid, "atSeq": boundary, "stateVersion": version, "eventsCopied": events_copied, "world": world, "memories": memory_info, "session": row}


# ---------------- export / import ----------------
def export_archive(store, sid: str) -> dict[str, Any]:
    with closing(connect(store.db_path)) as conn:
        sess = conn.execute("SELECT * FROM stage_sessions WHERE id=?", (sid,)).fetchone()
        if not sess:
            raise KeyError("stage session not found")
        state = _loads(sess["state_json"], {})
        if not isinstance(state.get("sim"), dict):
            raise ArchiveError("只有世界引擎会话支持导出演出归档")
        events = [store._event_row(r) for r in conn.execute("SELECT * FROM stage_events WHERE session_id=? ORDER BY seq", (sid,)).fetchall()]
        for ev in events:
            payload_in = ev.get("payload")
            if ev.get("type") == "runtime.error" and isinstance(payload_in, dict) and isinstance(payload_in.get("message"), str):
                payload_in["message"] = ""
        snap = conn.execute("SELECT * FROM stage_world_snapshots WHERE session_id=? ORDER BY state_version DESC LIMIT 1", (sid,)).fetchone()
        world = _loads(snap["state_json"], state["sim"]) if snap else state["sim"]
        mem_rows = conn.execute("SELECT * FROM stage_memories WHERE session_id=? ORDER BY rowid", (sid,)).fetchall()
        memories = []
        for r in mem_rows:
            m = {k: r[k] for k in r.keys() if k not in ("embedding", "session_id", "embedding_error")}
            m["knownBy"] = _loads(r["known_by_json"], []); m.pop("known_by_json", None)
            m["hasEmbedding"] = bool(r["embedding"])
            if r["embedding"]:
                m["embeddingBase64"] = base64.b64encode(r["embedding"]).decode("ascii")
            memories.append(m)
        call_rows = conn.execute("SELECT * FROM stage_model_calls WHERE session_id=? ORDER BY created_at, rowid", (sid,)).fetchall()
        calls = [{k: r[k] for k in r.keys() if k not in ("session_id", "id")} for r in call_rows]
        for c in calls:
            c["error"] = ""
            if c.get("status") not in ("ok", None):
                c["response_excerpt"] = ""
        ticks = [dict(r) for r in conn.execute("SELECT tick_id,world_tick,base_version,status,commit_seq,created_at,committed_at FROM stage_ticks WHERE session_id=? ORDER BY created_at, rowid", (sid,)).fetchall()]
        background_row = conn.execute("SELECT mime,filename,data,size FROM stage_backgrounds WHERE session_id=?", (sid,)).fetchone()
        background = None
        if background_row:
            background = {"mime": background_row["mime"], "filename": background_row["filename"], "size": int(background_row["size"]), "dataBase64": base64.b64encode(background_row["data"]).decode("ascii")}
        media = []
        try:
            for r in conn.execute("SELECT * FROM stage_media_assets WHERE session_id=? ORDER BY created_at, rowid", (sid,)).fetchall():
                d = {k: r[k] for k in r.keys() if k not in ("data", "input_audio", "session_id")}
                d["hasData"] = bool(r["data"]); d["hasInputAudio"] = bool(r["input_audio"])
                if r["data"]: d["dataBase64"] = base64.b64encode(r["data"]).decode("ascii")
                if r["input_audio"]: d["inputAudioBase64"] = base64.b64encode(r["input_audio"]).decode("ascii")
                if d["hasData"]: d["sourceAssetId"] = r["id"]
                if isinstance(d.get("remote_url"), str):
                    d["remote_url"] = sanitize_url_credentials(d["remote_url"])
                media.append(d)
        except Exception:
            media = []
    wrapper = {k: copy.deepcopy(v) for k, v in state.items() if k in ("protocol", "status", "usage", "autoBeats", "beatCount", "show", "showCooldowns")}
    wrapper["status"] = state.get("status"); wrapper["error"] = ""
    config = _sanitize(_loads(sess["config_json"], {}))
    payload = {"schema": ARCHIVE_SCHEMA, "exportedAt": now_iso(), "source": {"sessionId": sid, "title": sess["title"], "sceneId": sess["scene_id"], "createdAt": sess["created_at"]}, "title": sess["title"], "config": config, "world": world, "events": events, "memories": memories, "calls": calls, "ticks": ticks, "media": media, "background": background, "state": wrapper}
    payload = _strip_error_text(payload)
    if _contains_secret(payload):
        raise ArchiveError("归档仍含凭据字段，已拒绝导出")
    return {**payload, "checksum": _digest(payload)}


def import_archive(store, bundle: dict[str, Any], *, title: str | None = None, sid: str | None = None) -> dict[str, Any]:
    if not isinstance(bundle, dict): raise ArchiveError("归档必须是 JSON 对象")
    if bundle.get("schema") != ARCHIVE_SCHEMA: raise ArchiveError(f"不支持的归档版本：{bundle.get('schema')}")
    checksum = bundle.get("checksum")
    payload = {k: v for k, v in bundle.items() if k != "checksum"}
    if not isinstance(checksum, str) or checksum != _digest(payload): raise ArchiveError("归档校验和不匹配，文件可能损坏或被修改")
    world = payload.get("world"); events = payload.get("events"); memories = payload.get("memories"); config = payload.get("config")
    if not isinstance(world, dict) or world.get("schemaVersion") != "world.v1": raise ArchiveError("归档世界状态无效")
    if not isinstance(events, list) or not isinstance(memories, list) or not isinstance(config, dict): raise ArchiveError("归档结构不完整")
    if _contains_secret(config): raise ArchiveError("归档配置含凭据字段，拒绝导入；请先移除 API Key/认证请求头")
    # structural validation of event sequence & bounds
    prev = 0; max_version = 0
    for i, ev in enumerate(events):
        if not isinstance(ev, dict) or not isinstance(ev.get("type"), str) or not isinstance(ev.get("payload"), dict): raise ArchiveError(f"归档事件 #{i+1} 结构无效")
        seq = ev.get("seq")
        if not isinstance(seq, int) or seq != prev + 1: raise ArchiveError(f"归档事件 seq 不连续（期望 {prev+1}, 实际 {seq!r}）")
        prev = seq; max_version = max(max_version, int(ev.get("stateVersion") or 0))
        if len(ev.get("payload") or {}) > 0 and len(json.dumps(ev["payload"], ensure_ascii=False)) > 2 * 1024 * 1024: raise ArchiveError(f"归档事件 #{seq} 负载过大")
    version = int(world.get("version") or 0)
    if max_version > version: raise ArchiveError("归档事件版本超过世界快照版本")
    existing_ticks = payload.get("ticks") if isinstance(payload.get("ticks"), list) else []
    now = now_iso(); new_sid = str(sid or new_id("stage")); source_id = str((payload.get("source") or {}).get("sessionId") or "")
    new_title = str(title or payload.get("title") or "导入的演出").strip()[:120]
    if not new_title: new_title = "导入的演出"
    state_in = payload.get("state") if isinstance(payload.get("state"), dict) else {}
    status = str(state_in.get("status") or "waiting_player")
    if status == "running": status = "paused"
    if status not in ("waiting_player", "paused", "exhausted", "error", "ended"): status = "waiting_player"
    config_out = copy.deepcopy(config); config_out["importedFrom"] = {"sessionId": source_id, "title": payload.get("title"), "importedAt": now, "archiveSchema": ARCHIVE_SCHEMA, "checksum": checksum}
    wrapper = {"protocol": "stage.event.v1", "sessionId": new_sid, "status": status, "error": str(state_in.get("error") or ""), "headSeq": prev, "tick": int(world.get("tick") or 0), "version": version, "sim": copy.deepcopy(world), "usage": copy.deepcopy(state_in.get("usage") or {"promptTokens": 0, "completionTokens": 0, "totalTokens": 0, "cachedTokens": 0}), "autoBeats": 0, "beatCount": int(state_in.get("beatCount") or 0), "show": {**(state_in.get("show") or {}), "importedFrom": config_out["importedFrom"]}, "showCooldowns": {}}
    flags = 0
    with closing(connect(store.db_path)) as conn:
        if conn.execute("SELECT 1 FROM stage_sessions WHERE id=?", (new_sid,)).fetchone(): raise ArchiveError("目标 session id 已存在")
        with transaction(conn):
            conn.execute("INSERT INTO stage_sessions(id,title,status,head_seq,world_tick,scene_id,config_json,state_json,error,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)", (new_sid, new_title, status, prev, int(world.get("tick") or 0), (config_out.get("scene") or {}).get("id") or (world.get("scene") or {}).get("id"), jdumps(config_out), jdumps(wrapper), wrapper["error"], now, now))
            conn.execute("INSERT INTO stage_world_snapshots(session_id,state_version,seq,world_tick,state_json,created_at) VALUES(?,?,?,?,?,?)", (new_sid, version, prev, int(world.get("tick") or 0), jdumps(world), now))
            conn.execute("INSERT INTO stage_snapshots(session_id,seq,world_tick,state_json,created_at) VALUES(?,?,?,?,?)", (new_sid, prev, int(world.get("tick") or 0), jdumps(wrapper), now))
            src_tick_map = {}
            for t in existing_ticks:
                if not isinstance(t, dict): continue
                osid = str(t.get("session_id") or ""); tid = str(t.get("tick_id") or new_id("tick")); committed = t.get("status") == "committed"
                conn.execute("INSERT INTO stage_ticks(session_id,tick_id,world_tick,base_version,status,input_hash,result_hash,commit_seq,error,created_at,updated_at,committed_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)", (new_sid, tid, int(t.get("world_tick") or 0), int(t.get("base_version") or 0), "committed" if committed else "aborted", "", "", t.get("commit_seq"), "" if committed else "imported unfinished tick", str(t.get("created_at") or now), str(t.get("committed_at") or now), t.get("committed_at") if committed else None))
            for ev in events:
                payload_json = jdumps(ev["payload"]); etype = ev["type"]; seq = ev["seq"]; world_tick = int(ev.get("worldTick") if ev.get("worldTick") is not None else world.get("tick") or 0)
                conn.execute("INSERT INTO stage_events(session_id,seq,event_id,type,actor_id,scene_id,world_tick,visibility,payload_json,causation_id,correlation_id,state_version,origin_event_id,origin_session_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", (new_sid, seq, new_id("ev"), etype, str(ev.get("actorId") or ""), ev.get("sceneId"), world_tick, str(ev.get("visibility") or "public"), payload_json, ev.get("causationId"), ev.get("correlationId"), int(ev.get("stateVersion") or 0), ev.get("eventId") or ev.get("originEventId"), source_id or None, str(ev.get("createdAt") or now)))
            for m in memories:
                if not isinstance(m, dict) or not isinstance(m.get("content"), str): raise ArchiveError("归档记忆结构无效")
                mid = new_id("mem"); emb = None; emb_model = None; emb_cfg = None; dims = None; emb_status = "pending"; emb_error = ""; attempts = 0
                b64 = m.get("embeddingBase64")
                if isinstance(b64, str) and b64:
                    try:
                        raw = base64.b64decode(b64, validate=True); n = int(m.get("embedding_dimensions") or 0)
                        if n > 0 and len(raw) == n * 4: emb = raw; emb_model = m.get("embedding_model"); emb_cfg = m.get("embedding_config_id"); dims = n; emb_status = "done"
                    except Exception:
                        emb = None
                content = m["content"][:4000]; known = m.get("knownBy") if isinstance(m.get("knownBy"), list) else _loads(m.get("known_by_json"), [])
                conn.execute("INSERT INTO stage_memories(id,session_id,kind,memory_type,owner_id,event_seq,source_event_start,source_event_end,scene_id,location_id,world_tick,source_tick,content,importance,confidence,confirmed,status,superseded_by,visibility,known_by_json,embedding,embedding_model,embedding_config_id,embedding_dimensions,embedding_status,embedding_error,embedding_attempts,recall_count,origin_session_id,origin_memory_id,content_hash,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", (mid, new_sid, str(m.get("kind") or "event"), str(m.get("memory_type") or "fact"), m.get("owner_id"), m.get("event_seq"), m.get("source_event_start"), m.get("source_event_end"), m.get("scene_id"), m.get("location_id"), int(m.get("world_tick") or 0), int(m.get("source_tick") or 0), content, float(m.get("importance") or 0.5), float(m.get("confidence") if m.get("confidence") is not None else 1.0), 1 if m.get("confirmed", True) else 0, str(m.get("status") or "active"), None, str(m.get("visibility") or "observed"), jdumps(known), emb, emb_model, emb_cfg, dims, emb_status, emb_error, attempts, 0, source_id or None, m.get("id"), str(m.get("content_hash") or _digest(content)), now))
                conn.execute("INSERT INTO stage_memories_fts(memory_id,content) VALUES(?,?)", (mid, content))
                if emb is None:
                    conn.execute("INSERT INTO stage_memory_jobs(memory_id,session_id,status,attempts,max_attempts,last_error,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)", (mid, new_sid, "pending", 0, 3, "", now, now))
            assets_copied = 0
            for a in payload.get("media") or []:
                if not isinstance(a, dict) or a.get("kind") not in ("image", "tts", "stt"): continue
                mid = new_id("media"); blob = None; input_audio = None
                try:
                    if isinstance(a.get("dataBase64"), str) and a["dataBase64"]: blob = base64.b64decode(a["dataBase64"], validate=True)
                    if isinstance(a.get("inputAudioBase64"), str) and a["inputAudioBase64"]: input_audio = base64.b64decode(a["inputAudioBase64"], validate=True)
                except Exception:
                    blob = None; input_audio = None
                if isinstance(blob, bytes) and len(blob) > MAX_ARCHIVE_ASSET_BYTES: raise ArchiveError("归档媒体资产过大")
                status = str(a.get("status") or "pending")
                if status == "generating": status = "pending"
                if status == "ready" and not blob and not a.get("remote_url"): status = "pending"
                source_asset = a.get("sourceAssetId") or a.get("id")
                extra_params = _loads(a.get("params_json"), {}) if isinstance(a.get("params_json"), str) else (a.get("params") or {})
                conn.execute("INSERT INTO stage_media_assets(id,session_id,kind,purpose,status,config_id,config_version,model,cache_key,prompt,params_json,input_text,input_audio,input_mime,input_asset_id,event_seq,actor_id,mime,format,data,bytes,remote_url,revised_prompt,transcription,segments_json,error,attempts,max_attempts,created_at,updated_at,completed_at,source_asset_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", (mid, new_sid, str(a["kind"]), str(a.get("purpose") or "illustration"), status, a.get("config_id"), a.get("config_version"), a.get("model"), f"import:{source_asset}:{source_id}", str(a.get("prompt") or "")[:8000], jdumps(extra_params), str(a.get("input_text") or "")[:12000], input_audio, a.get("input_mime"), None, a.get("event_seq"), a.get("actor_id"), a.get("mime"), a.get("format"), blob, len(blob) if blob else int(a.get("bytes") or 0), a.get("remote_url"), a.get("revised_prompt"), a.get("transcription"), a.get("segments_json") or "[]", str(a.get("error") or "")[:1200], int(a.get("attempts") or 0), int(a.get("max_attempts") or 2), str(a.get("created_at") or now), str(a.get("updated_at") or now), a.get("completed_at"), source_asset)); assets_copied += 1
            bg_payload = payload.get("background")
            if isinstance(bg_payload, dict) and isinstance(bg_payload.get("dataBase64"), str):
                try:
                    bg_raw = base64.b64decode(bg_payload["dataBase64"], validate=True)
                    bg_mime, bg_filename, bg_raw = validate_background(str(bg_payload.get("mime") or ""), bg_raw, str(bg_payload.get("filename") or ""))
                except (ValueError, TypeError):
                    raise ArchiveError("归档中的自定义背景图片无效")
                conn.execute("INSERT INTO stage_backgrounds(session_id,mime,filename,data,size,version,updated_at) VALUES(?,?,?,?,?,?,?)",
                             (new_sid, bg_mime, bg_filename, bg_raw, len(bg_raw), new_id("bg"), now))
            for c in payload.get("calls") or []:
                if not isinstance(c, dict): continue
                conn.execute("INSERT INTO stage_model_calls(id,session_id,beat_id,role,actor_id,provider_id,config_id,config_version,preset_id,preset_version,prompt_version,schema_version,call_kind,model,status,attempt,prompt_tokens,completion_tokens,total_tokens,cached_tokens,latency_ms,error,response_excerpt,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", (new_id("call"), new_sid, c.get("beat_id"), c.get("role") or "", c.get("actor_id") or "", c.get("provider_id"), c.get("config_id"), c.get("config_version") or "", c.get("preset_id"), c.get("preset_version") or "", c.get("prompt_version") or "", c.get("schema_version") or "", c.get("call_kind") or "chat", c.get("model") or "", "cancelled" if c.get("status") == "running" else (c.get("status") or "ok"), int(c.get("attempt") or 1), int(c.get("prompt_tokens") or 0), int(c.get("completion_tokens") or 0), int(c.get("total_tokens") or 0), int(c.get("cached_tokens") or 0), int(c.get("latency_ms") or 0), str(c.get("error") or "")[:1000], str(c.get("response_excerpt") or "")[:1000], str(c.get("created_at") or now)))
            store._project_world(conn, new_sid, world)
            flags = len(events)
    row = store.get_session(new_sid) or {}
    return {"sessionId": new_sid, "title": new_title, "eventsImported": flags, "memoriesImported": len(memories), "callsImported": len(payload.get("calls") or []), "stateVersion": version, "session": row}
