"""Adapter from the recovered legacy importer payloads into normalized SQLite rows."""
from __future__ import annotations

import copy
import json

from server import importers as legacy
from ..database.connection import now_iso, new_id, transaction
from ..database.repo import Repo, jdumps, _loads, _str_items, _to_int, ensure_world_runtime, world_entry_raw
from .. import card_regex_store


def _unique(existing: set[str], name: str) -> str:
    if name not in existing:
        return name
    n = 2
    candidate = f"{name}（导入 {n}）"
    while candidate in existing:
        n += 1
        candidate = f"{name}（导入 {n}）"
    return candidate


def _card_extensions(raw_obj) -> dict:
    if isinstance(raw_obj, dict):
        inner = raw_obj.get("data") if isinstance(raw_obj.get("data"), dict) else raw_obj
        if isinstance(inner.get("extensions"), dict):
            return inner["extensions"]
    return {}


def preview_files(repo: Repo, files: list[tuple[str, bytes, str]]) -> list[dict]:
    rows = []
    for filename, content, mime in files:
        file_id = new_id("file")
        try:
            repo.save_upload(file_id, filename, content, mime)
            parsed = legacy.parse_file(file_id, filename, content)
            row = parsed["row"]
            row["name"] = filename
            row["fileId"] = file_id
            rows.append(row)
            if parsed.get("ok") and parsed.get("payload") is not None:
                repo.put_pending(row["id"], row, parsed["payload"], filename, file_id)
                repo.log_import(filename, row.get("type", ""), "preview-ready", row.get("summary", ""))
            else:
                repo.log_import(filename, row.get("type", ""), "preview-error", row.get("summary", ""))
        except Exception as exc:
            row = {"id": new_id("imp"), "name": filename, "fileId": file_id, "type": "未识别", "format": "解析失败", "size": legacy.human_size(len(content)), "status": "error", "selected": False, "summary": f"解析失败：{exc}", "warnings": [str(exc)], "target": "—", "glyph": "!", "tone": "red", "fields": "—", "mapped": 0, "unknown": 0, "mappingRows": []}
            rows.append(row)
            repo.log_import(filename, "未识别", "preview-error", str(exc))
    return rows


def _raw_book_entries(raw_book) -> list[dict] | None:
    if not isinstance(raw_book, dict):
        return None
    raw_entries = raw_book.get("entries")
    if isinstance(raw_entries, dict):
        return [v for v in raw_entries.values() if isinstance(v, dict)]
    if isinstance(raw_entries, list):
        return [v for v in raw_entries if isinstance(v, dict)]
    return None


def _raw_embedded_book_entries(raw_card) -> list[dict] | None:
    if not isinstance(raw_card, dict):
        return None
    inner = raw_card.get("data") if isinstance(raw_card.get("data"), dict) else raw_card
    return _raw_book_entries(inner.get("character_book"))


def _uploaded_raw_object(repo: Repo, file_id: str | None):
    if not file_id:
        return None
    found = repo.read_file(file_id)
    if not found:
        return None
    content, meta = found
    try:
        if content.startswith(b"\x89PNG\r\n\x1a\n"):
            obj, _fmt = legacy.parse_png_card(content)
            return obj if isinstance(obj, dict) else None
        if str(meta.get("filename") or "").lower().endswith(".json"):
            obj = json.loads(content.decode("utf-8-sig"))
            return obj if isinstance(obj, dict) else None
    except Exception:
        return None
    return None


def _raw_uploaded_book_entries(repo: Repo, file_id: str | None) -> list[dict] | None:
    obj = _uploaded_raw_object(repo, file_id)
    if isinstance(obj, dict) and isinstance(obj.get("data"), dict):
        embedded = _raw_book_entries(obj["data"])
        if embedded is not None:
            return embedded
    return _raw_book_entries(obj)


def _raw_uploaded_embedded_book_entries(repo: Repo, file_id: str | None, fallback_card=None) -> list[dict] | None:
    # normalize_worldbook currently folds top-level `selective` into entry.extensions in place,
    # so read the untouched upload bytes for the lossless raw copy.
    original = _uploaded_raw_object(repo, file_id)
    embedded = _raw_embedded_book_entries(original)
    if embedded is not None:
        return embedded
    return _raw_embedded_book_entries(fallback_card)


def _insert_worldbook(conn, wb: dict, linked_char_id: str | None = None, raw_entries: list[dict] | None = None) -> tuple[str, str]:
    ensure_world_runtime(conn)
    names = {r["name"] for r in conn.execute("SELECT name FROM books").fetchall()}
    name = _unique(names, str(wb.get("name") or "导入世界书"))
    bid = str(wb.get("id") or "")
    if not bid or conn.execute("SELECT 1 FROM books WHERE id=?", (bid,)).fetchone():
        bid = new_id("book")
    now = now_iso()
    conn.execute("INSERT INTO books(id,name,scope_key,linked_char_id,created_at,updated_at) VALUES(?,?,?,?,?,?)", (bid, name, "character" if linked_char_id else "global", linked_char_id, now, now))
    for i, entry in enumerate(wb.get("entries") or []):
        if not isinstance(entry, dict):
            continue
        eid = str(entry.get("id") or "")
        if not eid or conn.execute("SELECT 1 FROM world_entries WHERE id=?", (eid,)).fetchone():
            eid = new_id("entry")
        keys = entry.get("keywords")
        if keys is None:
            keys = entry.get("keys")
        prob = entry.get("probability", 100)
        prob = 100 if prob in (None, "") else max(0, min(100, _to_int(prob, 100)))
        order = entry.get("order")
        order = (i + 1) * 10 if order in (None, "") else _to_int(order, (i + 1) * 10)
        raw = None
        if isinstance(raw_entries, list) and i < len(raw_entries) and isinstance(raw_entries[i], dict):
            raw = raw_entries[i]
        raw_entry = copy.deepcopy(raw) if isinstance(raw, dict) else world_entry_raw(entry)
        conn.execute(
            "INSERT INTO world_entries(id,book_id,title,enabled,strategy,keywords_json,content,position,probability,idx,created_at,updated_at,raw_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (eid, bid, str(entry.get("title") or f"条目 {i + 1}"), 1 if entry.get("enabled", True) else 0, str(entry.get("strategy") or "关键词"), jdumps(_str_items(keys)), str(entry.get("content") or ""), str(entry.get("position") or "角色定义后"), prob, order, now, now, jdumps(raw_entry)),
        )
    return bid, name


def _insert_preset(conn, preset: dict, box) -> tuple[str, str]:
    names = {r["name"] for r in conn.execute("SELECT name FROM presets").fetchall()}
    name = _unique(names, str(preset.get("name") or "导入预设"))
    pid = str(preset.get("id") or "")
    if not pid or conn.execute("SELECT 1 FROM presets WHERE id=?", (pid,)).fetchone():
        pid = new_id("preset")
    now = now_iso()
    has_default = conn.execute("SELECT 1 FROM presets WHERE is_default=1").fetchone()
    want_default = bool(preset.get("isDefault")) or not has_default
    params_json = jdumps(preset.get("params") if isinstance(preset.get("params"), dict) else {})
    if params_json != "{}":
        params_json = box.encrypt(params_json, f"presets:{pid}:params")
    conn.execute(
        "INSERT INTO presets(id,name,mode,is_default,params_json,saved_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)",
        (pid, name, str(preset.get("mode") or "Chat Completion"), 0, params_json, str(preset.get("saved") or now), now, now),
    )
    for i, p in enumerate(preset.get("prompts") or []):
        if not isinstance(p, dict):
            continue
        prompt_id = str(p.get("id") or "")
        if not prompt_id or conn.execute("SELECT 1 FROM prompts WHERE id=?", (prompt_id,)).fetchone():
            prompt_id = new_id("prompt")
        depth = p.get("depth")
        depth = _to_int(depth, 0) if depth not in (None, "") else None
        conn.execute(
            "INSERT INTO prompts(id,preset_id,name,role,enabled,position,depth,triggers_json,content,special,marker,identifier,raw_role,idx,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (prompt_id, pid, str(p.get("name") or "提示词"), str(p.get("role") or "system"), 1 if p.get("enabled", True) else 0, str(p.get("position") or "相对"), depth, jdumps(_str_items(p.get("triggers"))), str(p.get("content") or ""), 1 if p.get("special") else 0, 1 if p.get("marker") else 0, str(p.get("identifier") or ""), str(p.get("rawRole") or p.get("role") or "system"), i, now, now),
        )
    default_id = Repo._normalize_default_preset(conn, pid if want_default else None)
    Repo._sync_preset_settings(conn, default_id, select=pid if want_default else None)
    return pid, name


def commit_payloads(repo: Repo, ids: list[str]) -> list[dict]:
    results = []
    for pid in ids:
        pending = repo.pop_pending(pid)
        if not pending or not pending.get("payload_json"):
            results.append({"id": pid, "ok": False, "error": "预览已过期，请重新添加文件"})
            continue
        payload = _loads(pending["payload_json"], {})
        filename = pending.get("filename") or ""
        kind = payload.get("kind")
        log_kind = str(kind or "")
        log_name = ""
        try:
            with repo.db() as conn:
                with transaction(conn):
                    now = now_iso()
                    if kind == "character":
                        ch = dict(payload.get("character") or {})
                        names = {r["name"] for r in conn.execute("SELECT name FROM characters").fetchall()}
                        original_name = str(ch.get("name") or "未命名角色")
                        name = _unique(names, original_name)
                        ch["name"] = name
                        if name != original_name:
                            ch["glyph"] = name[:1] or "角"
                        cid = str(ch.get("id") or "")
                        if not cid or conn.execute("SELECT 1 FROM characters WHERE id=?", (cid,)).fetchone():
                            cid = new_id("char")
                        ch["id"] = cid
                        greetings = ch.get("greetings") if isinstance(ch.get("greetings"), list) else []
                        greetings = [str(g) for g in greetings]
                        first_mes = str(greetings[0] if greetings else ch.get("firstMes") or ch.get("first_mes") or "")
                        alts = greetings[1:] if greetings else (ch.get("alternateGreetings") if isinstance(ch.get("alternateGreetings"), list) else [])
                        src = ch.get("source") if isinstance(ch.get("source"), dict) else {}
                        raw_file_id = src.get("rawFileId") or pending.get("file_id")
                        fmt = str(src.get("format") or "").upper()
                        avatar = ch.get("avatar") or (f"/api/files/{raw_file_id}" if raw_file_id and "PNG" in fmt else "")
                        raw_card = payload.get("raw") if isinstance(payload.get("raw"), dict) else (src.get("raw") if isinstance(src.get("raw"), dict) else {})
                        extensions = ch.get("extensions") if isinstance(ch.get("extensions"), dict) else _card_extensions(raw_card)
                        preview = str(ch.get("previewText") or ch.get("description") or ch.get("creatorNotes") or first_mes or "")[:420]
                        replies = ch.get("replies") if isinstance(ch.get("replies"), list) else []
                        conn.execute(
                            "INSERT INTO characters(id,name,author,version,description,personality,scenario,first_mes,alternate_greetings,mes_example,system_prompt,post_history_instructions,creator_notes,tags,favorite,avatar,preview_text,glyph,tone,replies_json,source_json,raw_json,extensions_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                            (cid, name, str(ch.get("author") or ""), str(ch.get("version") or ""), str(ch.get("description") or ""), str(ch.get("personality") or ""), str(ch.get("scenario") or ""), first_mes, jdumps(alts), str(ch.get("mesExample") or ""), str(ch.get("systemPrompt") or ""), str(ch.get("postHistoryInstructions") or ""), str(ch.get("creatorNotes") or ""), jdumps(_str_items(ch.get("tags"))), 1 if ch.get("favorite") else 0, avatar, preview, str(ch.get("glyph") or (name[:1] if name else "角")), str(ch.get("tone") or "paper"), jdumps(replies), jdumps(src), jdumps(raw_card), jdumps(extensions), now, now),
                        )
                        if payload.get("worldbook"):
                            raw_embedded = _raw_uploaded_embedded_book_entries(repo, pending.get("file_id"), raw_card)
                            bid, _book_name = _insert_worldbook(conn, payload["worldbook"], cid, raw_embedded)
                            conn.execute("INSERT OR IGNORE INTO character_books(character_id,book_id) VALUES(?,?)", (cid, bid))
                        else:
                            # ST extensions.world is a lorebook name reference; only link an existing
                            # standalone book, never synthesize or duplicate an embedded one.
                            world_name = str(extensions.get("world") or "").strip()
                            if world_name:
                                existing = conn.execute("SELECT id FROM books WHERE name=? ORDER BY created_at, id LIMIT 1", (world_name,)).fetchone()
                                if existing:
                                    conn.execute("INSERT OR IGNORE INTO character_books(character_id,book_id) VALUES(?,?)", (cid, existing["id"]))
                        regex_scripts = [r for r in payload.get("regexScripts") or [] if isinstance(r, dict)]
                        if regex_scripts:
                            # Stored untrusted: importing must never grant execution without explicit trust.
                            card_regex_store.import_character_regexes(conn, cid, regex_scripts)
                        for r in regex_scripts:
                            conn.execute("INSERT INTO archive_items(id,kind,name,raw_json,created_at) VALUES(?,?,?,?,?)", (new_id("regex"), "regex", str(r.get("scriptName") or r.get("name") or "正则脚本"), jdumps(r), now))
                        for e in payload.get("jsExtensions") or []:
                            if isinstance(e, dict):
                                conn.execute("INSERT INTO archive_items(id,kind,name,raw_json,created_at) VALUES(?,?,?,?,?)", (new_id("ext"), "extension", str(e.get("name") or "扩展"), jdumps(e), now))
                        results.append({"id": pid, "ok": True, "kind": "character", "entityId": cid, "name": name})
                    elif kind == "worldbook":
                        raw_entries = _raw_uploaded_book_entries(repo, pending.get("file_id"))
                        bid, book_name = _insert_worldbook(conn, payload["worldbook"], None, raw_entries)
                        results.append({"id": pid, "ok": True, "kind": "worldbook", "entityId": bid, "name": book_name})
                    elif kind == "preset":
                        preset_pid, preset_name = _insert_preset(conn, payload["preset"], repo._secrets())
                        results.append({"id": pid, "ok": True, "kind": "preset", "entityId": preset_pid, "name": preset_name})
                    elif kind == "memory":
                        src = payload.get("source") or {}
                        chunks = payload.get("chunks") or []
                        sid = str(src.get("id") or "")
                        if not sid or conn.execute("SELECT 1 FROM memory_sources WHERE id=?", (sid,)).fetchone():
                            sid = new_id("src")
                        scope_key = str(src.get("scopeKey") or "global")
                        content = "\n\n".join(str(c.get("content") or "") for c in chunks if isinstance(c, dict))
                        conn.execute(
                            "INSERT INTO memory_sources(id,name,type,scope_key,character_id,session_id,status,progress,raw_file_id,content,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
                            (sid, str(src.get("name") or "导入资料"), str(src.get("type") or "导入资料"), scope_key, src.get("charId") or src.get("characterId"), src.get("chatId") or src.get("sessionId"), "已索引", 100, src.get("rawFileId") or pending.get("file_id"), content, now, now),
                        )
                        for i, c in enumerate(chunks):
                            if not isinstance(c, dict):
                                continue
                            chunk_id = str(c.get("id") or "")
                            if not chunk_id or conn.execute("SELECT 1 FROM memory_chunks WHERE id=?", (chunk_id,)).fetchone():
                                chunk_id = new_id("chunk")
                            conn.execute("INSERT INTO memory_chunks(id,source_id,no,content,indexed) VALUES(?,?,?,?,?)", (chunk_id, sid, _to_int(c.get("no"), i + 1) or (i + 1), str(c.get("content") or ""), 1 if c.get("indexed", True) else 0))
                        results.append({"id": pid, "ok": True, "kind": "memory", "entityId": sid, "name": src.get("name")})
                    elif kind in ("regex", "extension"):
                        items = payload.get("scripts") if kind == "regex" else [payload.get("extension")]
                        for item in items or []:
                            if not isinstance(item, dict):
                                continue
                            conn.execute("INSERT INTO archive_items(id,kind,name,raw_json,created_at) VALUES(?,?,?,?,?)", (new_id(kind[:3]), kind, str(item.get("name") or item.get("scriptName") or kind), jdumps(item), now))
                        results.append({"id": pid, "ok": True, "kind": kind})
                    else:
                        raise ValueError(f"未知导入类型：{kind}")
                    log_name = str(results[-1].get("name") or "")
            # logging uses its own connection: only after the write transaction has committed
            repo.log_import(filename, log_kind, "imported", log_name)
        except Exception as exc:
            results.append({"id": pid, "ok": False, "error": f"写入失败：{exc}"})
            repo.log_import(filename, log_kind, "error", str(exc))
    return results
