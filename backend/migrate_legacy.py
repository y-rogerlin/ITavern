#!/usr/bin/env python3
"""Migrate a legacy single-row ITavern state into normalized SQLite tables.

Usage:
  python -m backend.migrate_legacy --legacy-db /path/lin-tavern.db --data-dir /path/new-data
  python -m backend.migrate_legacy --legacy-json /path/exported-state.json --data-dir /path/new-data
  python -m backend.migrate_legacy --legacy-db data/lin-tavern.db --data-dir data --copy-files   # in-place
"""
from __future__ import annotations

import argparse
import json
import pathlib
import shutil
import sqlite3
from .database.connection import new_id, now_iso, transaction
from .database.repo import Repo, jdumps, _to_int, _truthy
from .models.defaults import default_settings

ROLES = ("user", "assistant", "system")


def _claim(used: set[str], wanted, prefix: str) -> str:
    wanted = str(wanted or "")
    if not wanted:
        candidate = new_id(prefix)
        while candidate in used:
            candidate = new_id(prefix)
        used.add(candidate)
        return candidate
    if wanted not in used:
        used.add(wanted)
        return wanted
    n = 2
    candidate = f"{wanted}-{n}"
    while candidate in used:
        n += 1
        candidate = f"{wanted}-{n}"
    used.add(candidate)
    return candidate


def _items(value, key: str = "items") -> list[dict]:
    """Accept a list, {key: [...]}, or a mapping id -> item."""
    if isinstance(value, list):
        return [x for x in value if isinstance(x, dict)]
    if isinstance(value, dict):
        if isinstance(value.get(key), list):
            return [x for x in value[key] if isinstance(x, dict)]
        out = []
        for k, v in value.items():
            if isinstance(v, dict):
                v = dict(v)
                v.setdefault("id", k)
                out.append(v)
        return out
    return []


def _messages(value) -> list[dict]:
    if isinstance(value, list):
        return [x for x in value if isinstance(x, dict)]
    if isinstance(value, dict):
        out = _items(value)
        if any("sequence" in m for m in out):
            out.sort(key=lambda m: _to_int(m.get("sequence"), 0))
        return out
    return []


def _first_text(value) -> str:
    if value is None:
        return ""
    if isinstance(value, str):
        return value
    return str(value)


def _legacy_usage(usage):
    if not isinstance(usage, dict):
        return None
    normalized = any(k in usage for k in ("input", "output", "cacheHit", "cacheMiss", "hitRate"))
    raw = any(k in usage for k in ("prompt_tokens", "completion_tokens", "total_tokens"))
    if normalized and not raw:
        out = {}
        if usage.get("input") is not None:
            out["prompt_tokens"] = usage["input"]
        if usage.get("output") is not None:
            out["completion_tokens"] = usage["output"]
        if usage.get("total") is not None:
            out["total_tokens"] = usage["total"]
        if usage.get("cacheHit") is not None:
            out["prompt_tokens_details"] = {"cached_tokens": usage["cacheHit"]}
        if usage.get("cacheMiss") is not None:
            out["prompt_cache_miss_tokens"] = usage["cacheMiss"]
        return out or dict(usage)
    return usage


def _usage_for(m: dict, active: int):
    usage = None
    by_candidate = m.get("usageByCandidate")
    if isinstance(by_candidate, dict):
        if str(active) in by_candidate:
            usage = by_candidate.get(str(active))
        elif active in by_candidate:
            usage = by_candidate.get(active)
    if usage is None:
        usage = m.get("usage")
    return _legacy_usage(usage)


_POSITION_LABELS = {0: "角色定义前", 1: "角色定义后", 2: "作者注前", 3: "作者注后", 5: "示例消息前", 6: "Outlet"}


def _entry_fields(entry: dict, i: int) -> dict:
    depth = _to_int(entry.get("depth"), 4)
    raw_position = entry.get("position", "角色定义后")
    if isinstance(raw_position, (int, float)) and not isinstance(raw_position, bool):
        pos_int = int(raw_position)
        position = f"@深度 {depth}" if pos_int == 4 else _POSITION_LABELS.get(pos_int, "角色定义后")
    else:
        position = str(raw_position or "角色定义后")
    keys = entry.get("keywords")
    if keys is None:
        keys = entry.get("keys", entry.get("key"))
    keywords = []
    if isinstance(keys, str):
        keywords = [x.strip() for x in keys.replace("\n", ",").split(",") if x.strip()]
    elif isinstance(keys, (list, tuple)):
        keywords = [str(x).strip() for x in keys if x is not None and str(x).strip()]
    enabled = entry.get("enabled")
    if enabled is None:
        enabled = not (entry.get("disable") or entry.get("disabled"))
    strategy = entry.get("strategy")
    if not strategy:
        strategy = "常驻" if (entry.get("constant") or entry.get("alwaysActive")) else "关键词"
    prob = entry.get("probability", 100)
    prob = 100 if prob in (None, "") else max(0, min(100, _to_int(prob, 100)))
    order = entry.get("order")
    if order is None:
        order = entry.get("insertion_order", i * 10)
    return {
        "id": entry.get("id") or entry.get("uid"),
        "title": str(entry.get("title") or entry.get("comment") or entry.get("name") or f"条目 {i + 1}")[:200],
        "enabled": 1 if enabled else 0,
        "strategy": str(strategy),
        "keywords": keywords,
        "content": _first_text(entry.get("content", "")),
        "position": position,
        "probability": prob,
        "idx": _to_int(order, i * 10),
    }


def _card_extensions(raw) -> dict:
    if isinstance(raw, dict):
        inner = raw.get("data") if isinstance(raw.get("data"), dict) else raw
        if isinstance(inner.get("extensions"), dict):
            return inner["extensions"]
    return {}


def migrate_state(conn: sqlite3.Connection, old: dict) -> dict:
    if not isinstance(old, dict):
        raise ValueError("legacy state must be a JSON object")
    counts = {"characters": 0, "books": 0, "entries": 0, "presets": 0, "prompts": 0, "sessions": 0, "messages": 0, "memorySources": 0, "memoryChunks": 0, "providers": 0, "regex": 0, "extensions": 0, "skippedSessions": 0}
    now = now_iso()

    # ---------- characters ----------
    chars_in = _items(old.get("characters"))
    char_ids: set[str] = set()
    char_id_map: dict[str, str] = {}
    char_book_ids: list[tuple[str, list]] = []
    for ch in chars_in:
        orig_id = ch.get("id")
        cid = _claim(char_ids, orig_id, "char")
        if orig_id is not None:
            char_id_map.setdefault(str(orig_id), cid)
        greetings = ch.get("greetings")
        if isinstance(greetings, list) and greetings:
            first = str(greetings[0] or "")
            alts = [str(x) for x in greetings[1:] if x is not None]
        else:
            first = str(ch.get("firstMes") or ch.get("first_mes") or "")
            alts = ch.get("alternateGreetings") if isinstance(ch.get("alternateGreetings"), list) else []
            alts = [str(x) for x in alts if x is not None]
            if not first and alts:
                first = alts[0]
                alts = alts[1:]
        src = ch.get("source") if isinstance(ch.get("source"), dict) else {}
        raw = ch.get("raw") if isinstance(ch.get("raw"), dict) else (src.get("raw") if isinstance(src.get("raw"), dict) else {})
        extensions = ch.get("extensions") if isinstance(ch.get("extensions"), dict) else _card_extensions(raw)
        avatar = str(ch.get("avatar") or "")
        if not avatar and src.get("rawFileId") and "PNG" in str(src.get("format") or "").upper():
            avatar = f"/api/files/{src['rawFileId']}"
        desc = _first_text(ch.get("description", ""))
        notes = _first_text(ch.get("creatorNotes", ch.get("creator_notes", "")))
        preview = str(ch.get("previewText") or desc or notes or ((greetings[0] if isinstance(greetings, list) and greetings else first) or ""))
        name = str(ch.get("name") or "未命名角色")
        replies = ch.get("replies") if isinstance(ch.get("replies"), list) else []
        values = (
            cid, name, str(ch.get("author") or ""), str(ch.get("version") or ""), desc,
            _first_text(ch.get("personality", "")), _first_text(ch.get("scenario", "")), first, jdumps(alts),
            _first_text(ch.get("mesExample", ch.get("mes_example", ""))),
            _first_text(ch.get("systemPrompt", ch.get("system_prompt", ""))),
            _first_text(ch.get("postHistoryInstructions", ch.get("post_history_instructions", ""))),
            notes, jdumps([str(t) for t in ch.get("tags") if t is not None] if isinstance(ch.get("tags"), list) else []),
            1 if _truthy(ch.get("favorite")) else 0, avatar, preview.replace("\n", " ")[:420],
            str(ch.get("glyph") or (name[:1] if name else "角")), str(ch.get("tone") or "paper"),
            jdumps([str(x) for x in replies]), jdumps(src), jdumps(raw), jdumps(extensions), now, now,
        )
        conn.execute(
            "INSERT INTO characters(id,name,author,version,description,personality,scenario,first_mes,alternate_greetings,mes_example,system_prompt,post_history_instructions,creator_notes,tags,favorite,avatar,preview_text,glyph,tone,replies_json,source_json,raw_json,extensions_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) "
            "ON CONFLICT(id) DO UPDATE SET name=excluded.name, author=excluded.author, version=excluded.version, description=excluded.description, personality=excluded.personality, scenario=excluded.scenario, first_mes=excluded.first_mes, alternate_greetings=excluded.alternate_greetings, mes_example=excluded.mes_example, system_prompt=excluded.system_prompt, post_history_instructions=excluded.post_history_instructions, creator_notes=excluded.creator_notes, tags=excluded.tags, favorite=excluded.favorite, avatar=excluded.avatar, preview_text=excluded.preview_text, glyph=excluded.glyph, tone=excluded.tone, replies_json=excluded.replies_json, source_json=excluded.source_json, raw_json=excluded.raw_json, extensions_json=excluded.extensions_json, updated_at=excluded.updated_at",
            values,
        )
        if isinstance(ch.get("bookIds"), list):
            char_book_ids.append((cid, ch["bookIds"]))
        counts["characters"] += 1

    # ---------- worldbooks + entries ----------
    book_ids: set[str] = set()
    book_id_map: dict[str, str] = {}
    entry_ids: set[str] = set()
    for book in _items(old.get("worldbooks")):
        orig_id = book.get("id")
        bid = _claim(book_ids, orig_id, "book")
        if orig_id is not None:
            book_id_map.setdefault(str(orig_id), bid)
        linked = book.get("linkedCharId") or book.get("linked_char_id") or None
        scope_key = str(book.get("scopeKey") or ("character" if linked else "global"))
        conn.execute(
            "INSERT INTO books(id,name,scope_key,linked_char_id,created_at,updated_at) VALUES(?,?,?,?,?,?) "
            "ON CONFLICT(id) DO UPDATE SET name=excluded.name, scope_key=excluded.scope_key, linked_char_id=excluded.linked_char_id, updated_at=excluded.updated_at",
            (bid, str(book.get("name") or "世界书"), scope_key, linked, now, now),
        )
        counts["books"] += 1
        raw_entries = None
        for key in ("entries", "items", "worldEntries", "entriesList"):
            if isinstance(book.get(key), (list, dict)):
                raw_entries = book.get(key)
                break
        entries = _items(raw_entries, key="entries") if isinstance(raw_entries, dict) else (raw_entries if isinstance(raw_entries, list) else [])
        entries = [e for e in entries if isinstance(e, dict)]
        for i, entry in enumerate(entries):
            fields = _entry_fields(entry, i)
            eid = _claim(entry_ids, fields["id"], "entry")
            conn.execute(
                "INSERT INTO world_entries(id,book_id,title,enabled,strategy,keywords_json,content,position,probability,idx,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?) "
                "ON CONFLICT(id) DO UPDATE SET book_id=excluded.book_id, title=excluded.title, enabled=excluded.enabled, strategy=excluded.strategy, keywords_json=excluded.keywords_json, content=excluded.content, position=excluded.position, probability=excluded.probability, idx=excluded.idx, updated_at=excluded.updated_at",
                (eid, bid, fields["title"], fields["enabled"], fields["strategy"], jdumps(fields["keywords"]), fields["content"], fields["position"], fields["probability"], fields["idx"], now, now),
            )
            counts["entries"] += 1
    for cid, listed in char_book_ids:
        for raw_bid in listed:
            bid = book_id_map.get(str(raw_bid))
            if bid and bid in book_ids:
                conn.execute("INSERT OR IGNORE INTO character_books(character_id,book_id) VALUES(?,?)", (cid, bid))

    # ---------- presets + prompts ----------
    presets_container = old.get("presets") if isinstance(old.get("presets"), dict) else {}
    presets_in = _items(presets_container)
    declared_default = presets_container.get("defaultId")
    preset_ids: set[str] = set()
    prompt_ids: set[str] = set()
    preset_id_map: dict[str, str] = {}
    claimed_presets: list[tuple[str, dict]] = []
    for preset in presets_in:
        orig_id = preset.get("id")
        pid = _claim(preset_ids, orig_id, "preset")
        if orig_id is not None:
            preset_id_map.setdefault(str(orig_id), pid)
        claimed_presets.append((pid, preset))
    default_pid = None
    if claimed_presets:
        if declared_default is not None and str(declared_default) in preset_id_map:
            default_pid = preset_id_map[str(declared_default)]
        else:
            for pid, preset in claimed_presets:
                if _truthy(preset.get("isDefault")):
                    default_pid = pid
                    break
            if default_pid is None:
                default_pid = claimed_presets[0][0]
    for pid, preset in claimed_presets:
        params = preset.get("params") if isinstance(preset.get("params"), dict) else {}
        saved = str(preset.get("saved") or preset.get("savedAt") or now)
        conn.execute(
            "INSERT INTO presets(id,name,mode,is_default,params_json,saved_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?) "
            "ON CONFLICT(id) DO UPDATE SET name=excluded.name, mode=excluded.mode, is_default=excluded.is_default, params_json=excluded.params_json, saved_at=excluded.saved_at, updated_at=excluded.updated_at",
            (pid, str(preset.get("name") or "未命名预设"), str(preset.get("mode") or "Chat Completion"), 1 if pid == default_pid else 0, jdumps(params), saved, now, now),
        )
        counts["presets"] += 1
        conn.execute("DELETE FROM prompts WHERE preset_id=?", (pid,))
        for i, p in enumerate(_items(preset.get("prompts"), key="prompts")):
            prompt_id = _claim(prompt_ids, p.get("id"), "prompt")
            role = str(p.get("role") or p.get("rawRole") or "system")
            if role not in ("system", "user", "assistant", "—"):
                role = "system"
            raw_role = str(p.get("rawRole") or p.get("raw_role") or (role if role != "—" else "system"))
            depth = p.get("depth")
            depth = _to_int(depth, 0) if depth not in (None, "") else None
            triggers = p.get("triggers") if isinstance(p.get("triggers"), list) else []
            conn.execute(
                "INSERT INTO prompts(id,preset_id,name,role,enabled,position,depth,triggers_json,content,special,marker,identifier,raw_role,idx,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) "
                "ON CONFLICT(id) DO UPDATE SET preset_id=excluded.preset_id, name=excluded.name, role=excluded.role, enabled=excluded.enabled, position=excluded.position, depth=excluded.depth, triggers_json=excluded.triggers_json, content=excluded.content, special=excluded.special, marker=excluded.marker, identifier=excluded.identifier, raw_role=excluded.raw_role, idx=excluded.idx, updated_at=excluded.updated_at",
                (prompt_id, pid, str(p.get("name") or "提示词"), role, 1 if p.get("enabled", True) else 0, str(p.get("position") or "相对"), depth, jdumps([str(x) for x in triggers]), str(p.get("content") or ""), 1 if p.get("special") else 0, 1 if p.get("marker") else 0, str(p.get("identifier") or ""), raw_role, i, now, now),
            )
            counts["prompts"] += 1

    # ---------- memory ----------
    mem = old.get("memory") if isinstance(old.get("memory"), dict) else {}
    sources_in = _items(mem.get("sources"), key="sources")
    chunks_in = _items(mem.get("chunks"), key="chunks")
    chunks_by_source: dict[str, list] = {}
    for c in chunks_in:
        chunks_by_source.setdefault(str(c.get("sourceId") or c.get("source_id") or ""), []).append(c)
    source_ids: set[str] = set()
    chunk_ids: set[str] = set()
    for src in sources_in:
        orig_id = src.get("id")
        sid = _claim(source_ids, orig_id, "src")
        chunks = chunks_by_source.get(str(orig_id), [])
        content = str(src.get("content") or "\n\n".join(str(c.get("content") or "") for c in chunks))
        scope_key = src.get("scopeKey")
        if not scope_key:
            scope_key = "character" if (src.get("charId") or src.get("characterId")) else ("chat" if (src.get("chatId") or src.get("sessionId")) else "global")
        status = str(src.get("status") or "已索引")
        progress = _to_int(src.get("progress", 100), 100)
        conn.execute(
            "INSERT INTO memory_sources(id,name,type,scope_key,character_id,session_id,status,progress,raw_file_id,content,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?) "
            "ON CONFLICT(id) DO UPDATE SET name=excluded.name, type=excluded.type, scope_key=excluded.scope_key, character_id=excluded.character_id, session_id=excluded.session_id, status=excluded.status, progress=excluded.progress, raw_file_id=excluded.raw_file_id, content=excluded.content, updated_at=excluded.updated_at",
            (sid, str(src.get("name") or "导入资料"), str(src.get("type") or "文件资料"), str(scope_key), src.get("charId") or src.get("characterId"), src.get("chatId") or src.get("sessionId"), status, progress, src.get("rawFileId"), content, now, now),
        )
        counts["memorySources"] += 1
        conn.execute("DELETE FROM memory_chunks WHERE source_id=?", (sid,))
        for i, c in enumerate(chunks):
            chunk_id = _claim(chunk_ids, c.get("id"), "chunk")
            indexed = 1 if (c.get("indexed", True) and c.get("enabled", True) is not False) else 0
            conn.execute("INSERT INTO memory_chunks(id,source_id,no,content,indexed) VALUES(?,?,?,?,?)", (chunk_id, sid, _to_int(c.get("no"), i + 1) or (i + 1), str(c.get("content") or ""), indexed))
            counts["memoryChunks"] += 1

    # ---------- conversations + messages ----------
    session_ids: set[str] = set()
    for conv in _items(old.get("conversations")):
        orig_sid = conv.get("id")
        sid = _claim(session_ids, orig_sid, "conv")
        char_orig = conv.get("charId", conv.get("characterId"))
        cid = char_id_map.get(str(char_orig)) if char_orig is not None else None
        if cid is None:
            counts["skippedSessions"] += 1
            continue
        created = str(conv.get("createdAt") or conv.get("time") or now)
        updated = str(conv.get("updatedAt") or created)
        preset_orig = conv.get("presetId")
        preset_link = preset_id_map.get(str(preset_orig)) if preset_orig is not None else None
        mem_orig = conv.get("memorySourceId")
        mem_link = mem_orig if mem_orig in source_ids else None
        appearance = conv.get("appearance") if isinstance(conv.get("appearance"), dict) else None
        conn.execute(
            "INSERT INTO sessions(id,character_id,title,preview,pinned,preset_id,appearance_json,memory_source_id,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?) "
            "ON CONFLICT(id) DO UPDATE SET character_id=excluded.character_id, title=excluded.title, preview=excluded.preview, pinned=excluded.pinned, preset_id=excluded.preset_id, appearance_json=excluded.appearance_json, memory_source_id=excluded.memory_source_id, updated_at=excluded.updated_at",
            (sid, cid, str(conv.get("title") or "新会话"), str(conv.get("preview") or ""), 1 if _truthy(conv.get("pinned")) else 0, preset_link, jdumps(appearance) if appearance else None, mem_link, created, updated),
        )
        counts["sessions"] += 1
        conn.execute("DELETE FROM messages WHERE session_id=?", (sid,))
        used_seq: set[int] = set()
        msg_ids: set[str] = set()
        for i, m in enumerate(_messages(conv.get("messages"))):
            raw_seq = m.get("sequence")
            seq = _to_int(raw_seq, i + 1) if raw_seq not in (None, "") else i + 1
            if seq < 1:
                seq = i + 1
            while seq in used_seq:
                seq += 1
            used_seq.add(seq)
            mid = _claim(msg_ids, m.get("id"), "m")
            role = str(m.get("role") or "assistant")
            if role not in ROLES:
                role = "user"
            cands = m.get("candidates")
            if isinstance(cands, str):
                cands = [cands]
            if not isinstance(cands, list) or not cands:
                cands = [str(m.get("content") or m.get("text") or "")]
            cands = ["" if x is None else str(x) for x in cands]
            active = _to_int(m.get("activeSwipe", m.get("active_swipe", 0)), 0)
            active = max(0, min(active, len(cands) - 1))
            usage = _usage_for(m, active)
            meta = m.get("meta") if isinstance(m.get("meta"), dict) else {}
            msg_created = str(m.get("createdAt") or m.get("time") or created)
            conn.execute(
                "INSERT INTO messages(session_id,sequence,id,role,candidates_json,active_swipe,included,usage_json,stopped,meta_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
                (sid, seq, mid, role, jdumps(cands), active, 1 if m.get("included", True) else 0, jdumps(usage) if usage else None, 1 if m.get("stopped") else 0, jdumps(meta), msg_created, now),
            )
            counts["messages"] += 1
    conn.execute("UPDATE sessions SET memory_source_id=NULL WHERE memory_source_id IS NOT NULL AND memory_source_id NOT IN (SELECT id FROM memory_sources)")

    # ---------- archived regex / extensions ----------
    archive_ids: set[str] = set()
    for r in _items(old.get("regexScripts")):
        rid = _claim(archive_ids, r.get("id"), "regex")
        raw = r.get("raw") if isinstance(r.get("raw"), dict) else r
        conn.execute(
            "INSERT INTO archive_items(id,kind,name,raw_json,created_at) VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET kind=excluded.kind, name=excluded.name, raw_json=excluded.raw_json",
            (rid, "regex", str(r.get("name") or raw.get("scriptName") or "正则脚本"), jdumps(raw), now),
        )
        counts["regex"] += 1
    for e in _items(old.get("extensionsArchive")):
        eid = _claim(archive_ids, e.get("id"), "ext")
        raw = e.get("raw") if isinstance(e.get("raw"), dict) else e
        conn.execute(
            "INSERT INTO archive_items(id,kind,name,raw_json,created_at) VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET kind=excluded.kind, name=excluded.name, raw_json=excluded.raw_json",
            (eid, "extension", str(e.get("name") or raw.get("name") or "扩展"), jdumps(raw), now),
        )
        counts["extensions"] += 1

    # ---------- providers ----------
    conn_src = old.get("connection") if isinstance(old.get("connection"), dict) else {}
    profiles = _items(conn_src.get("profiles"), key="profiles")
    flat_fallback = False
    if not profiles and any(conn_src.get(k) for k in ("baseUrl", "apiKey", "model")):
        flat_fallback = True
        profiles = [{
            "id": conn_src.get("activeProfileId") or "conn-legacy",
            "name": conn_src.get("name") or "模型提供商",
            "template": conn_src.get("template") or "openai-compatible",
            "baseUrl": conn_src.get("baseUrl") or "",
            "apiKey": conn_src.get("apiKey") or "",
            "model": conn_src.get("model") or "",
            "timeout": conn_src.get("timeout", 120),
            "proxy": conn_src.get("proxy", ""),
        }]
    active_orig = conn_src.get("activeProfileId")
    provider_ids: set[str] = set()
    provider_id_map: dict[str, str] = {}
    for p in profiles:
        orig_pid = p.get("id")
        pid = _claim(provider_ids, orig_pid, "conn")
        if orig_pid is not None:
            provider_id_map.setdefault(str(orig_pid), pid)
        timeout = _to_int(p.get("timeout", 120), 120)
        if timeout < 1:
            timeout = 120
        conn.execute(
            "INSERT INTO providers(id,name,template,base_url,api_key,model,timeout,proxy,defaults_json,connected,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?) "
            "ON CONFLICT(id) DO UPDATE SET name=excluded.name, template=excluded.template, base_url=excluded.base_url, api_key=excluded.api_key, model=excluded.model, timeout=excluded.timeout, proxy=excluded.proxy, defaults_json=excluded.defaults_json, connected=excluded.connected, updated_at=excluded.updated_at",
            (pid, str(p.get("name") or "模型提供商"), str(p.get("template") or "openai-compatible"), str(p.get("baseUrl") or ""), str(p.get("apiKey") or ""), str(p.get("model") or ""), timeout, str(p.get("proxy") or ""), jdumps(p.get("defaults") if isinstance(p.get("defaults"), dict) else {}), 0, now, now),
        )
        counts["providers"] += 1
    if flat_fallback and provider_ids:
        active_pid = next(iter(provider_id_map.values()))
    else:
        active_pid = provider_id_map.get(str(active_orig)) if active_orig is not None else None
    connection_enabled = bool(_truthy(conn_src.get("connected"))) and active_pid is not None
    conn.execute("UPDATE providers SET connected=CASE WHEN id=? THEN 1 ELSE 0 END", (active_pid if connection_enabled else "",))

    # ---------- settings ----------
    settings = default_settings()
    old_s = old.get("settings") if isinstance(old.get("settings"), dict) else {}
    for key in ("msgSize", "msgLeading", "jsonRender", "htmlRender", "theme"):
        if key in old_s:
            settings["settings"][key] = old_s[key]
    for key in ("customTheme", "uiBg"):
        if isinstance(old_s.get(key), dict):
            settings["settings"][key].update(old_s[key])
    if "personaDescription" in old_s:
        settings["settings"]["personaDescription"] = old_s["personaDescription"]
    if old_s.get("background") is not None or old_s.get("customBg") is not None:
        try:
            dim = float(old_s.get("dim", 0.68))
        except (TypeError, ValueError):
            dim = 0.68
        settings["settings"]["conversationBg"] = {"kind": old_s.get("background") or "none", "custom": old_s.get("customBg") or "", "dim": dim}
    appearance = old.get("appearance") if isinstance(old.get("appearance"), dict) else {}
    settings["appearanceScope"] = {"scope": appearance.get("scope") or "global", "convId": appearance.get("convId")}
    old_mem = mem
    scope = dict(default_settings()["memory"]["scope"])
    if isinstance(old_mem.get("scope"), dict):
        scope.update(old_mem.get("scope"))
    try:
        threshold = float(old_mem.get("threshold", 0.42))
    except (TypeError, ValueError):
        threshold = 0.42
    settings["memory"] = {"threshold": threshold, "topK": _to_int(old_mem.get("topK", 4), 4), "scope": scope}
    settings["activeProviderId"] = active_pid
    settings["connectionEnabled"] = connection_enabled
    selected_preset = presets_container.get("selectedId")
    selected_preset = preset_id_map.get(str(selected_preset)) if selected_preset is not None else None
    settings["presets"] = {"selectedId": selected_preset or default_pid, "defaultId": default_pid}
    selected_char = old.get("characters", {}).get("drawerId") if isinstance(old.get("characters"), dict) else None
    settings["characters"] = {"selectedId": char_id_map.get(str(selected_char)) if selected_char is not None else None}
    selected_book = old.get("worldbooks", {}).get("selectedBookId") if isinstance(old.get("worldbooks"), dict) else None
    settings["worldbooks"] = {"selectedBookId": book_id_map.get(str(selected_book)) if selected_book is not None else None}
    Repo._write_settings(conn, settings)
    return counts


def migrate(legacy_db: str | None = None, legacy_json: str | None = None, data_dir: str = "data", copy_files: bool = False) -> dict:
    target = Repo(data_dir)
    target.init()
    src = None
    if legacy_db:
        src = sqlite3.connect(str(legacy_db))
        src.row_factory = sqlite3.Row
        row = src.execute("SELECT state_json FROM app_state WHERE id=1").fetchone()
        if not row:
            src.close()
            raise SystemExit("legacy app_state row not found")
        old = json.loads(row["state_json"])
    elif legacy_json:
        old = json.loads(pathlib.Path(legacy_json).read_text(encoding="utf-8"))
    else:
        raise SystemExit("--legacy-db or --legacy-json is required")
    with target.db() as c:
        with transaction(c):
            counts = migrate_state(c, old)
    if src is not None:
        try:
            if copy_files:
                legacy_dir = pathlib.Path(legacy_db).resolve().parent
                legacy_uploads = legacy_dir / "uploads"
                try:
                    old_files = src.execute("SELECT * FROM files").fetchall()
                except sqlite3.Error:
                    old_files = []
                records = []
                copied = 0
                target.uploads_dir.mkdir(parents=True, exist_ok=True)
                for f in old_files:
                    keys = set(f.keys())
                    raw_path = str(f["path"] if "path" in keys else "")
                    old_path = pathlib.Path(raw_path) if raw_path else pathlib.Path("")
                    if raw_path and not old_path.is_absolute():
                        cand = [legacy_uploads / old_path.name, legacy_dir / old_path]
                        old_path = next((p for p in cand if p.is_file()), cand[0])
                    name = old_path.name if raw_path else ""
                    if not name:
                        continue
                    new_path = target.uploads_dir / name
                    try:
                        if old_path.is_file() and old_path.resolve() != new_path.resolve():
                            shutil.copy2(old_path, new_path)
                            copied += 1
                    except OSError:
                        pass
                    records.append((f["id"], f["sha256"], f["filename"], f["size"], f["mime"], str(new_path), f["created_at"]))
                with target.db() as c2:
                    with transaction(c2):
                        for rec in records:
                            c2.execute("INSERT OR REPLACE INTO files(id,sha256,filename,size,mime,path,created_at) VALUES(?,?,?,?,?,?,?)", rec)
                counts["files"] = len(records)
                counts["filesCopied"] = copied
                try:
                    logs = src.execute("SELECT * FROM import_log ORDER BY id ASC").fetchall()
                except sqlite3.Error:
                    logs = []
                log_records = []
                for l in logs:
                    keys = set(l.keys())
                    log_records.append((str(l["filename"] if "filename" in keys else ""), str(l["kind"] if "kind" in keys else ""), str(l["status"] if "status" in keys else ""), str(l["detail"] if "detail" in keys and l["detail"] is not None else "")[:2000], str(l["created_at"] if "created_at" in keys and l["created_at"] else now_iso())))
                with target.db() as c2:
                    with transaction(c2):
                        for rec in log_records:
                            # idempotent copy: skip a legacy log row already migrated verbatim
                            c2.execute(
                                "INSERT INTO import_logs(filename,kind,status,detail,created_at) SELECT ?,?,?,?,? "
                                "WHERE NOT EXISTS (SELECT 1 FROM import_logs WHERE filename=? AND kind=? AND status=? AND detail=? AND created_at=?)",
                                rec + rec,
                            )
                counts["importLogs"] = len(log_records)
        finally:
            src.close()
    return counts


if __name__ == "__main__":
    p = argparse.ArgumentParser(description="Migrate legacy ITavern single-row JSON state into normalized tables")
    p.add_argument("--legacy-db")
    p.add_argument("--legacy-json")
    p.add_argument("--data-dir", default="data")
    p.add_argument("--copy-files", action="store_true")
    a = p.parse_args()
    print(json.dumps(migrate(a.legacy_db, a.legacy_json, a.data_dir, a.copy_files), ensure_ascii=False))
