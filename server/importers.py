"""Importers for real-world SillyTavern-compatible files.

Supported in this build:
  * Character cards: PNG (chara/ccv3 tEXt/iTXt/zTXt), JSON V1/V2/V3, CharX (.charx ZIP)
  * World Info / lorebooks (dict and list entry formats)
  * Chat Completion presets (prompts + prompt_order + sampling settings)
  * Regex script JSON files (stored for later execution; not executed automatically)
  * JS extension files (raw archive only; never executed)
  * Plain text / Markdown memory files (chunked for the memory workspace)

Unknown fields are preserved inside normalized payloads' `raw` data where feasible.
"""
from __future__ import annotations

import base64
import binascii
import hashlib
import io
import json
import re
import struct
import uuid
import zipfile
import zlib
from pathlib import Path

MAX_FILE_BYTES = 80 * 1024 * 1024
MAX_UNZIP_BYTES = 160 * 1024 * 1024
TONES = ("paper", "rust", "teal", "plum")


class ImportProblem(Exception):
    def __init__(self, message: str, warnings: list[str] | None = None):
        super().__init__(message)
        self.message = message
        self.warnings = warnings or []


def new_id(prefix: str) -> str:
    return f"{prefix}-{uuid.uuid4().hex[:12]}"


def human_size(size: int) -> str:
    if size >= 1048576:
        return f"{size / 1048576:.1f} MB"
    if size >= 1024:
        return f"{max(1, round(size / 1024))} KB"
    return f"{size} B"


def short_hash(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _tone_for(name: str) -> str:
    return TONES[sum(ord(c) for c in name) % len(TONES)]


def _as_list(value) -> list:
    if isinstance(value, list):
        return value
    if value is None or value == "":
        return []
    if isinstance(value, str):
        return [x.strip() for x in value.split(",") if x.strip()]
    return [value]


def _as_text(value) -> str:
    if value is None:
        return ""
    if isinstance(value, str):
        return value
    if isinstance(value, (int, float, bool)):
        return str(value)
    return json.dumps(value, ensure_ascii=False, indent=2)


def _excerpt(value, limit: int = 420) -> str:
    text = _as_text(value).strip()
    if len(text) > limit:
        text = text[:limit].rstrip() + "…"
    return text


# ======================================================================================
# PNG character cards
# ======================================================================================
def _decode_card_blob(raw: bytes | str) -> dict | None:
    if isinstance(raw, str):
        raw = raw.encode("utf-8", "ignore")
    raw = raw.strip()
    if not raw:
        return None
    candidates = []
    # Most ST cards store base64 JSON. A few tools store plain JSON.
    try:
        candidates.append(json.loads(raw.decode("utf-8", "strict")))
    except Exception:
        pass
    try:
        decoded = base64.b64decode(raw + b"=" * (-len(raw) % 4))
        candidates.append(json.loads(decoded.decode("utf-8", "replace")))
    except Exception:
        pass
    for obj in candidates:
        if isinstance(obj, dict):
            return obj
    return None


def parse_png_card(data: bytes) -> tuple[dict, str]:
    if not data.startswith(b"\x89PNG\r\n\x1a\n"):
        raise ImportProblem("文件不是有效的 PNG")
    pos = 8
    blobs: dict[str, str] = {}
    while pos + 12 <= len(data):
        try:
            length = struct.unpack(">I", data[pos : pos + 4])[0]
        except struct.error:
            break
        ctype = data[pos + 4 : pos + 8]
        pos += 8
        payload = data[pos : pos + length]
        pos += length + 4
        if length > MAX_FILE_BYTES:
            break
        try:
            if ctype == b"tEXt":
                key, _, value = payload.partition(b"\x00")
                key_s = key.decode("latin-1", "ignore")
                if key_s in ("chara", "ccv3"):
                    blobs[key_s] = value.decode("latin-1", "ignore")
            elif ctype == b"zTXt":
                key, _, rest = payload.partition(b"\x00")
                key_s = key.decode("latin-1", "ignore")
                if key_s in ("chara", "ccv3") and rest[:1] == b"\x00":
                    blobs[key_s] = zlib.decompress(rest[1:]).decode("latin-1", "ignore")
            elif ctype == b"iTXt":
                key, sep, rest = payload.partition(b"\x00")
                key_s = key.decode("latin-1", "ignore")
                if sep and key_s in ("chara", "ccv3") and len(rest) >= 2:
                    comp_flag = rest[0]
                    comp_method = rest[1]
                    rest = rest[2:]
                    _lang, _, rest = rest.partition(b"\x00")
                    _trans, _, text = rest.partition(b"\x00")
                    if comp_flag == 1 and comp_method == 0:
                        text = zlib.decompress(text)
                    blobs[key_s] = text.decode("utf-8", "ignore")
        except Exception:
            continue
        if ctype == b"IEND":
            break
    for key in ("ccv3", "chara"):
        if key in blobs:
            obj = _decode_card_blob(blobs[key])
            if obj is not None:
                return obj, f"ST {'V3' if key == 'ccv3' else 'V2'} · PNG"
    raise ImportProblem("PNG 中未找到 chara / ccv3 角色卡数据（可能只是普通图片）")


# ======================================================================================
# JSON classifications and normalization
# ======================================================================================
def _card_inner(obj: dict) -> tuple[dict, str] | None:
    if not isinstance(obj, dict):
        return None
    spec = obj.get("spec")
    inner = obj.get("data") if isinstance(obj.get("data"), dict) else None
    if spec in ("chara_card_v2", "chara_card_v3") and inner is not None:
        return inner, "ST V3 · JSON" if spec.endswith("v3") else "ST V2 · JSON"
    if inner is not None and inner.get("spec") in ("chara_card_v2", "chara_card_v3"):
        return inner, "ST V3 · JSON" if inner.get("spec").endswith("v3") else "ST V2 · JSON"
    # V1 (or a loose V2-like object with fields at top level).
    fields = ("first_mes", "description", "personality", "scenario", "mes_example")
    if ("name" in obj or "char_name" in obj) and any(k in obj for k in fields) and not any(k in obj for k in ("prompts", "prompt_order")):
        if not isinstance(obj.get("entries"), (dict, list)):
            return obj, "ST V1 · JSON"
    return None


def _looks_like_worldbook(obj: dict) -> bool:
    if not isinstance(obj, dict):
        return False
    entries = obj.get("entries")
    if entries is None and isinstance(obj.get("data"), dict):
        entries = obj["data"].get("entries")
    if isinstance(entries, list):
        return any(isinstance(e, dict) and ("content" in e or "key" in e or "keys" in e) for e in entries[:8])
    if isinstance(entries, dict):
        return any(isinstance(e, dict) and ("content" in e or "key" in e or "keys" in e) for e in list(entries.values())[:8])
    # Some tools export a single entry as a JSON object.
    return "content" in obj and ("keys" in obj or "key" in obj) and "prompts" not in obj


def _looks_like_preset(obj: dict) -> bool:
    if not isinstance(obj, dict):
        return False
    if isinstance(obj.get("prompts"), list):
        return True
    if isinstance(obj.get("prompt_order"), list) and any(k in obj for k in ("temperature", "max_tokens", "openai_max_tokens", "context", "preset_settings")):
        return True
    return False


def _looks_like_regex(obj) -> bool:
    def is_regex(x):
        return isinstance(x, dict) and ("findRegex" in x or "find_regex" in x)
    if isinstance(obj, list):
        return any(is_regex(x) for x in obj[:10])
    if isinstance(obj, dict):
        if is_regex(obj):
            return True
        scripts = obj.get("scripts")
        return isinstance(scripts, list) and any(is_regex(x) for x in scripts[:10])
    return False


def _extract_world_entries(raw_entries) -> list[dict]:
    if isinstance(raw_entries, dict) and "entries" in raw_entries:
        raw_entries = raw_entries["entries"]
    if isinstance(raw_entries, dict):
        values = list(raw_entries.values())
    elif isinstance(raw_entries, list):
        values = raw_entries
    elif isinstance(raw_entries, dict):
        values = [raw_entries]
    else:
        values = []
    # A single entry object.
    if not values and isinstance(raw_entries, dict) and ("content" in raw_entries or "key" in raw_entries or "keys" in raw_entries):
        values = [raw_entries]
    return [v for v in values if isinstance(v, dict)]


def _position_label(position, depth) -> str:
    try:
        d = int(depth if depth is not None else 4)
    except Exception:
        d = 4
    if isinstance(position, str):
        low = position.lower()
        if low in ("before_char", "before_char_defs"):
            return "角色定义前"
        if low in ("after_char", "after_char_defs"):
            return "角色定义后"
        if low in ("before_an", "before_author"):
            return "作者注前"
        if low in ("after_an", "after_author"):
            return "作者注后"
        if low in ("at_depth", "in_chat"):
            return f"@深度 {d}"
        if low in ("before_em", "example_messages_before"):
            return "示例消息前"
        if low in ("after_em", "example_messages_after"):
            return "示例消息后"
        return position or "角色定义后"
    try:
        pos = int(position)
    except Exception:
        pos = 1
    return {0: "角色定义前", 1: "角色定义后", 2: "作者注前", 3: "作者注后", 4: f"@深度 {d}", 5: "示例消息前", 6: "Outlet"}.get(pos, "角色定义后")


def normalize_worldbook(raw_obj: dict, name: str, scope: str = "全局", scope_key: str = "global", linked_char_id: str | None = None) -> dict:
    raw_entries = raw_obj
    if isinstance(raw_obj, dict) and "entries" in raw_obj:
        raw_entries = raw_obj["entries"]
    elif isinstance(raw_obj, dict) and isinstance(raw_obj.get("data"), dict) and "entries" in raw_obj["data"]:
        raw_entries = raw_obj["data"]["entries"]
    entries_raw = _extract_world_entries(raw_entries)
    entries = []
    unknown_keys = set()
    for i, entry in enumerate(entries_raw):
        keys = _as_list(entry.get("keys", entry.get("key")))
        secondary = _as_list(entry.get("secondary_keys", entry.get("keysecondary")))
        ext = entry.get("extensions") if isinstance(entry.get("extensions"), dict) else {}
        title = str(entry.get("comment") or entry.get("name") or entry.get("title") or f"条目 {i + 1}")
        content = _as_text(entry.get("content", ""))
        enabled = True
        if entry.get("enabled") is False or entry.get("disable") is True or entry.get("disabled") is True:
            enabled = False
        constant = bool(entry.get("constant") or entry.get("alwaysActive") or entry.get("strategy") == "常驻")
        strategy = "常驻" if constant else "关键词"
        try:
            order = int(entry.get("insertion_order", entry.get("order", (i + 1) * 10)))
        except Exception:
            order = (i + 1) * 10
        raw_position = entry.get("position", ext.get("position", 1))
        depth = entry.get("depth", ext.get("depth", 4))
        try:
            prob = int(entry.get("probability", 100))
        except Exception:
            prob = 100
        if entry.get("useProbability") is False:
            prob = 100
        normalized = {
            "id": f"e-{uuid.uuid4().hex[:12]}",
            "title": title[:120],
            "enabled": enabled,
            "strategy": strategy,
            "keywords": [str(k) for k in keys if str(k).strip()],
            "secondaryKeywords": [str(k) for k in secondary if str(k).strip()],
            "order": order,
            "position": _position_label(raw_position, depth),
            "probability": max(0, min(100, prob)),
            "content": content,
        }
        if isinstance(ext, dict) and ext:
            normalized["meta"] = ext
        for key in ("group", "caseSensitive", "matchWholeWords", "selective", "groupOverride", "groupWeight", "scanDepth", "excludeRecursion", "preventRecursion", "delayUntilRecursion", "sticky", "cooldown", "delay", "displayIndex"):
            if key in entry:
                normalized.setdefault("meta", {})[key] = entry[key]
        entries.append(normalized)
    return {
        "id": new_id("wb"), "name": name, "scope": scope, "scopeKey": scope_key,
        **({"linkedCharId": linked_char_id} if linked_char_id else {}),
        "updated": "刚刚", "entries": entries,
    }


def normalize_character(obj: dict, fmt: str, filename: str, file_id: str, raw_sha256: str, size_label: str, raw_obj: dict, raw_text: str | None = None) -> dict:
    found = _card_inner(obj)
    if not found:
        raise ImportProblem("不是可识别的角色卡（缺少 name 与 first_mes/description 等字段）")
    inner, detected_fmt = found
    if fmt == "json":
        fmt_label = detected_fmt
    elif fmt == "charx":
        fmt_label = "CharX · ZIP"
    else:
        fmt_label = fmt
    name = str(inner.get("name") or inner.get("char_name") or Path(filename).stem).strip() or "未命名角色"
    greetings = []
    first = _as_text(inner.get("first_mes") or inner.get("first_message") or "").strip()
    if first:
        greetings.append(first)
    for alt in _as_list(inner.get("alternate_greetings")):
        if isinstance(alt, str) and alt.strip():
            greetings.append(alt)
    if not greetings:
        greetings = ["（这个角色卡没有开场白。）"]
    author = str(inner.get("creator") or inner.get("author") or "未知作者")
    # Never invent a version: only show what the card itself declares.
    version = str(inner.get("character_version") or "").strip()
    tags = [str(t) for t in _as_list(inner.get("tags")) if str(t).strip()]
    extensions = inner.get("extensions") if isinstance(inner.get("extensions"), dict) else {}
    regex_scripts = extensions.get("regex_scripts") if isinstance(extensions.get("regex_scripts"), list) else []
    js_ext = extensions.get("js_extensions") if isinstance(extensions.get("js_extensions"), list) else []
    # TavernHelper nests its bundle as [["scripts", [{...content...}]], ["variables", {...}]].
    # Count metadata only; script bodies stay in the original raw card and are never executed here.
    tavern_scripts: list[dict] = []
    def _collect_tavern_bundles(node, depth=0):
        if depth > 5:
            return
        if isinstance(node, dict):
            if node.get("type") == "script" and isinstance(node.get("content"), str):
                tavern_scripts.append({"name": str(node.get("name") or "未命名脚本"), "bytes": len(node["content"].encode("utf-8")), "enabled": node.get("enabled") is not False})
                return
            for value in node.values():
                if isinstance(value, (list, dict)):
                    _collect_tavern_bundles(value, depth + 1)
        elif isinstance(node, list):
            for value in node:
                _collect_tavern_bundles(value, depth + 1)
    _collect_tavern_bundles(extensions.get("tavern_helper"))
    tavern_bytes = sum(item["bytes"] for item in tavern_scripts)
    tavern_enabled = sum(1 for item in tavern_scripts if item["enabled"])
    known_fields = {
        "name", "char_name", "description", "personality", "scenario", "first_mes", "first_message",
        "alternate_greetings", "mes_example", "creator_notes", "system_prompt", "post_history_instructions",
        "tags", "creator", "author", "character_version", "extensions", "character_book", "spec", "spec_version", "data",
        "msg_example", "creatorcomment", "chat", "talkativeness", "fav", "world", "depth_prompt",
    }
    unknown_fields = sorted(k for k in inner.keys() if k not in known_fields)
    raw_keep = raw_obj if raw_obj is not None else (json.loads(raw_text) if raw_text else None)
    preview_source = inner.get("description") or inner.get("creator_notes") or (greetings[0] if greetings else "")
    char = {
        "id": new_id("char"), "name": name, "author": author, "version": version,
        "glyph": (name[:1] or "角"), "tone": _tone_for(name), "tags": tags,
        "favorite": False, "bookIds": [], "hasExtension": bool(js_ext), "recent": "刚刚",
        "description": _as_text(inner.get("description", "")),
        "personality": _as_text(inner.get("personality", "")),
        "scenario": _as_text(inner.get("scenario", "")),
        "greetings": greetings, "replies": [],
        "systemPrompt": _as_text(inner.get("system_prompt", "")),
        "postHistoryInstructions": _as_text(inner.get("post_history_instructions", "")),
        "creatorNotes": _as_text(inner.get("creator_notes", "")),
        "mesExample": _as_text(inner.get("mes_example", inner.get("msg_example", ""))),
        "previewText": _excerpt(preview_source),
        "regexCount": len(regex_scripts),
        "scriptBundles": {"tavernHelper": len(tavern_scripts), "tavernHelperEnabled": tavern_enabled, "tavernHelperBytes": tavern_bytes},
        "source": {
            "file": filename, "format": fmt_label, "size": size_label, "hash": raw_sha256[:12],
            "imported": "刚刚", "unknown": len(unknown_fields), "rawFileId": file_id,
            "unknownFields": unknown_fields, "raw": raw_keep,
        },
    }
    book = None
    cbook = inner.get("character_book") if isinstance(inner.get("character_book"), dict) else None
    if cbook is not None:
        book = normalize_worldbook(cbook, f"{name} · 内嵌世界书", f"角色 · {name}", "character", char["id"])
        book["sourceFile"] = filename
    return {"kind": "character", "character": char, "worldbook": book, "regexScripts": regex_scripts, "jsExtensions": js_ext, "raw": raw_keep}


def normalize_preset(obj: dict, filename: str, file_id: str) -> dict:
    raw_prompts = obj.get("prompts") if isinstance(obj.get("prompts"), list) else []
    order_ids: list[str] = []
    enabled_map: dict[str, bool] = {}
    po = obj.get("prompt_order")
    used_order_id = None
    group_count = 0
    if isinstance(po, list) and po:
        groups = [item for item in po if isinstance(item, dict) and isinstance(item.get("order"), list)]
        group_count = len(groups)
        chosen = None
        # SillyTavern's global Chat Completion strategy uses the synthetic
        # character_id 100001. Some older exports only have 100000. Prefer the
        # ST global group, then 100000, then the longest fallback group.
        for preferred in (100001, 100000):
            for item in groups:
                try:
                    cid = int(item.get("character_id"))
                except (TypeError, ValueError):
                    continue
                if cid == preferred:
                    chosen = item
                    used_order_id = cid
                    break
            if chosen is not None:
                break
        if chosen is None and groups:
            chosen = max(groups, key=lambda item: len(item.get("order") or []))
            try:
                used_order_id = int(chosen.get("character_id"))
            except (TypeError, ValueError):
                used_order_id = None
        order_block = chosen.get("order") if chosen is not None else None
        if order_block:
            for ent in order_block:
                if not isinstance(ent, dict):
                    continue
                ident = ent.get("identifier") or ent.get("id")
                if ident is not None:
                    ident = str(ident)
                    order_ids.append(ident)
                    enabled_map[ident] = ent.get("enabled", True) is not False
    by_id: dict[str, tuple[int, dict]] = {}
    for i, p in enumerate(raw_prompts):
        if not isinstance(p, dict):
            continue
        ident = str(p.get("identifier") or p.get("id") or p.get("name") or f"p{i}")
        by_id.setdefault(ident, (i, p))
    ordered_idents = []
    for ident in order_ids:
        if ident in by_id and ident not in ordered_idents:
            ordered_idents.append(ident)
    for ident in by_id:
        if ident not in ordered_idents:
            ordered_idents.append(ident)
    prompts = []
    for idx, ident in enumerate(ordered_idents):
        _, p = by_id[ident]
        marker = bool(p.get("marker")) or ident.lower() == "chathistory"
        raw_role = str(p.get("role") or "system").strip().lower()
        if raw_role not in ("system", "user", "assistant"):
            raw_role = "system"
        role = "—" if marker else raw_role
        name = str(p.get("name") or ident)
        content = _as_text(p.get("content", ""))
        depth = p.get("injection_depth", p.get("depth"))
        try:
            depth = int(depth) if depth is not None else 4
        except Exception:
            depth = 4
        if marker:
            pos = "历史" if ident.lower() == "chathistory" else "相对"
            depth = None
            triggers = []
            enabled = enabled_map.get(ident, True)
            if ident.lower() == "chathistory":
                name = "聊天历史"
        else:
            inj_pos = p.get("injection_position", p.get("injectionPosition", 0))
            if inj_pos in (1, "1", "in_chat", "at_depth") or (isinstance(inj_pos, str) and "chat" in inj_pos.lower()):
                pos = "@历史"
            else:
                pos = "相对"
                depth = None
            triggers = ["正常", "继续", "重生成"]
            enabled = enabled_map.get(ident, True if not order_ids else False)
        prompts.append({
            "id": f"imp-{file_id[:6]}-p{idx}", "name": name, "role": role,
            "enabled": bool(enabled), "position": pos, "depth": depth,
            "triggers": triggers, "content": content, "special": marker,
            "marker": marker, "rawRole": raw_role, "identifier": ident,
        })
    if not prompts:
        raise ImportProblem("预设文件中没有可读取的 prompts 列表")
    def num(*keys, default):
        for key in keys:
            if key in obj and isinstance(obj[key], (int, float)):
                return obj[key]
        return default
    params = {
        "temperature": float(num("temperature", default=0.85)),
        "top_p": float(num("top_p", "topP", default=0.95)),
        "max_tokens": int(num("openai_max_tokens", "max_tokens", "maxTokens", default=1024)),
        "context": int(num("openai_max_context", "context", "max_context", default=8192)),
        "frequency_penalty": float(num("frequency_penalty", default=0)),
        "presence_penalty": float(num("presence_penalty", default=0)),
        "stream": True,
    }
    stop = obj.get("stop") or obj.get("custom_stop") or obj.get("customStopStrings")
    if isinstance(stop, list) and stop:
        params["stop"] = [str(s) for s in stop if str(s).strip()]
    stem = Path(filename).stem
    name = str(obj.get("name") or obj.get("preset_name") or stem.replace("_预设", "") or "导入预设").strip()
    return {
        "kind": "preset",
        "preset": {
            "id": new_id("preset"), "name": name, "mode": "Chat Completion",
            "isDefault": False, "saved": "导入", "dirty": False, "params": params, "prompts": prompts,
            "source": {"file": filename, "format": "Chat Completion", "rawFileId": file_id},
            "promptOrderUsed": used_order_id,
            "promptOrderGroupCount": group_count,
        },
    }


def normalize_regex(obj, filename: str, file_id: str) -> dict:
    scripts = obj if isinstance(obj, list) else (obj.get("scripts") if isinstance(obj, dict) and isinstance(obj.get("scripts"), list) else [obj])
    normalized = []
    for i, s in enumerate(scripts):
        if not isinstance(s, dict):
            continue
        if not ("findRegex" in s or "find_regex" in s):
            continue
        normalized.append({
            "id": new_id("regex"), "name": str(s.get("scriptName") or s.get("name") or f"正则脚本 {i + 1}"),
            "findRegex": str(s.get("findRegex") or s.get("find_regex") or ""),
            "replaceString": str(s.get("replaceString") or s.get("replace_string") or ""),
            "trimStrings": s.get("trimStrings") if isinstance(s.get("trimStrings"), list) else [],
            "disabled": bool(s.get("disabled", False)),
            "affects": s.get("placement") or s.get("affects") or [],
            "depth": s.get("depth"),
            "raw": s,
        })
    if not normalized:
        raise ImportProblem("文件中没有找到有效的正则脚本（findRegex/scriptName）")
    return {"kind": "regex", "scripts": normalized, "source": {"file": filename, "rawFileId": file_id}}


def _strip_json_comments(text: str) -> str:
    # Presets and lorebooks are usually strict JSON; strip a leading BOM only for safety.
    return text.lstrip("\ufeff")


def parse_file(file_id: str, filename: str, content: bytes, size_label: str | None = None) -> dict:
    """Parse one uploaded file into {ok, row, payload?}. Never raises for user input."""
    name = Path(filename).name
    size_label = size_label or human_size(len(content))
    row_base = {
        "id": f"imp-{file_id}", "name": name, "size": size_label,
        "status": "ready", "selected": True, "glyph": "文", "tone": "paper",
        "fields": "—", "mapped": 0, "unknown": 0, "summary": "", "target": "—",
        "mappingRows": [], "warnings": [], "format": "待识别", "type": "未识别",
        "fileId": file_id,
    }
    if len(content) > MAX_FILE_BYTES:
        return {"ok": False, "row": {**row_base, "status": "error", "selected": False, "glyph": "!", "tone": "red", "summary": f"文件超过 {human_size(MAX_FILE_BYTES)} 上限"}}
    try:
        low = name.lower()
        ext = Path(low).suffix
        if content.startswith(b"\x89PNG\r\n\x1a\n"):
            obj, fmt = parse_png_card(content)
            payload = normalize_character(obj, fmt, name, file_id, short_hash(content), size_label, obj, None)
            # The original PNG is both the raw card and its cover image.
            payload["character"]["avatar"] = f"/api/files/{file_id}"
            payload["character"]["avatarKind"] = "png-cover"
            row = _row_for_payload(payload, row_base, fmt, name)
            return {"ok": True, "row": row, "payload": payload}
        if content[:4] == b"PK\x03\x04":
            return _parse_zip_payload(file_id, name, content, size_label, row_base)
        # Text / JSON / JS
        text = None
        for enc in ("utf-8-sig", "utf-8", "gb18030", "latin-1"):
            try:
                text = content.decode(enc)
                break
            except UnicodeDecodeError:
                continue
        if text is None:
            raise ImportProblem("无法识别文件编码或二进制格式")
        if ext == ".js" or (ext in (".mjs", ".cjs")):
            payload = {"kind": "extension", "extension": {"id": new_id("ext"), "name": name, "size": size_label, "rawFileId": file_id, "executed": False}}
            row = {**row_base, "type": "扩展", "format": "JS 扩展 · 仅存档", "target": "扩展存档", "glyph": "扩", "tone": "plum", "status": "ready", "fields": "— · 不执行", "summary": "已接收源码存档；当前版本不会执行第三方 JS 扩展", "warnings": ["JS 扩展仅保留原文，不执行。若未来启用执行，需要先加入沙盒与逐项授权。"], "mappingRows": [["整个 .js 文件", "扩展源码存档", "仅保留 / 不执行"]], "payload": payload}
            return {"ok": True, "row": row, "payload": payload}
        if ext in (".txt", ".md", ".markdown"):
            payload = _memory_payload(text, name, file_id)
            row = _row_for_payload(payload, row_base, "Text / Markdown", name)
            return {"ok": True, "row": row, "payload": payload}
        try:
            obj = json.loads(_strip_json_comments(text))
        except Exception as exc:
            hint = "PNG 角色卡" if ext == ".png" else "JSON"
            raise ImportProblem(f"文件内容不是有效的 {hint}：{exc}")
        if isinstance(obj, list) and _looks_like_regex(obj):
            payload = normalize_regex(obj, name, file_id)
            row = _row_for_payload(payload, row_base, "Regex Scripts · JSON", name)
            return {"ok": True, "row": row, "payload": payload}
        if isinstance(obj, dict) and _looks_like_regex(obj) and not _card_inner(obj):
            payload = normalize_regex(obj, name, file_id)
            row = _row_for_payload(payload, row_base, "Regex Scripts · JSON", name)
            return {"ok": True, "row": row, "payload": payload}
        if isinstance(obj, dict):
            card = _card_inner(obj)
            if card:
                payload = normalize_character(obj, "json", name, file_id, short_hash(content), size_label, obj, text)
                row = _row_for_payload(payload, row_base, payload_character_format(payload), name)
                return {"ok": True, "row": row, "payload": payload}
            if _looks_like_preset(obj):
                payload = normalize_preset(obj, name, file_id)
                row = _row_for_payload(payload, row_base, "Chat Completion · JSON", name)
                return {"ok": True, "row": row, "payload": payload}
            if _looks_like_worldbook(obj):
                base = str(obj.get("name") or Path(name).stem)
                payload = {"kind": "worldbook", "worldbook": normalize_worldbook(obj, base, "全局", "global")}
                row = _row_for_payload(payload, row_base, f"World Info · {len(payload['worldbook']['entries'])} 条", name)
                return {"ok": True, "row": row, "payload": payload}
        raise ImportProblem("JSON 内容无法识别为角色卡、世界书、预设或正则脚本")
    except ImportProblem as exc:
        row = {**row_base, "status": "error", "selected": False, "glyph": "!", "tone": "red", "summary": exc.message, "warnings": [exc.message] + exc.warnings}
        return {"ok": False, "row": row}
    except Exception as exc:
        row = {**row_base, "status": "error", "selected": False, "glyph": "!", "tone": "red", "summary": f"解析失败：{exc}"}
        return {"ok": False, "row": row}


def payload_character_format(payload: dict) -> str:
    return str(payload.get("character", {}).get("source", {}).get("format") or "ST 角色卡")


def _parse_zip_payload(file_id: str, name: str, content: bytes, size_label: str, row_base: dict) -> dict:
    try:
        zf = zipfile.ZipFile(io.BytesIO(content))
    except Exception as exc:
        raise ImportProblem(f"ZIP/CharX 解析失败：{exc}")
    infos = zf.infolist()
    if len(infos) > 2000 or sum(max(0, i.file_size) for i in infos) > MAX_UNZIP_BYTES:
        raise ImportProblem("ZIP/CharX 文件过大或包含过多条目")
    card_name = None
    for i in infos:
        if not i.is_dir() and Path(i.filename).name.lower() == "card.json":
            card_name = i.filename
            break
    if card_name is None:
        # A ZIP may wrap a single JSON card at its root.
        jsons = [i for i in infos if not i.is_dir() and i.filename.lower().endswith(".json")]
        if len(jsons) == 1:
            card_name = jsons[0].filename
        else:
            raise ImportProblem("ZIP 内没有找到 card.json；当前仅支持 CharX 角色卡压缩包")
    raw = zf.read(card_name)
    if len(raw) > MAX_FILE_BYTES:
        raise ImportProblem("CharX card.json 过大")
    try:
        obj = json.loads(raw.decode("utf-8-sig"))
    except Exception as exc:
        raise ImportProblem(f"CharX card.json 不是有效 JSON：{exc}")
    payload = normalize_character(obj, "charx", name, file_id, short_hash(content), size_label, obj, None)
    assets = [i.filename for i in infos if not i.is_dir() and i.filename != card_name]
    payload["charxAssets"] = assets[:200]
    if assets:
        payload["character"]["source"]["assets"] = len(assets)
    row = _row_for_payload(payload, row_base, "CharX · ZIP", name)
    if assets:
        row["warnings"].append(f"已保留 {len(assets)} 个 CharX 资源引用；本版界面不渲染扩展资源。")
        row["summary"] += f" · 资源 {len(assets)} 项"
    return {"ok": True, "row": row, "payload": payload}


def _memory_payload(text: str, filename: str, file_id: str) -> dict:
    clean = text.strip()
    if not clean:
        raise ImportProblem("文本文件为空")
    chunks = []
    # Split on blank lines first, then cap each chunk at roughly 900 characters.
    blocks = re.split(r"\n\s*\n+", clean)
    buf = ""
    for block in blocks:
        if buf and len(buf) + len(block) > 900:
            chunks.append(buf.strip())
            buf = ""
        while len(block) > 1200:
            chunks.append(block[:900].strip())
            block = block[900:]
        buf = (buf + "\n\n" + block).strip() if buf else block.strip()
    if buf:
        chunks.append(buf.strip())
    if not chunks:
        chunks = [clean[:900]]
    return {
        "kind": "memory", "source": {"id": new_id("src"), "name": Path(filename).stem, "type": "导入资料", "scope": "全局", "scopeKey": "global", "status": "已索引", "progress": 100, "updated": "刚刚", "rawFileId": file_id},
        "chunks": [{"id": new_id("c"), "sourceId": "", "no": i + 1, "indexed": True, "content": c} for i, c in enumerate(chunks)],
        "rawFileId": file_id, "filename": filename,
    }


def _row_for_payload(payload: dict, base: dict, fmt: str, filename: str) -> dict:
    kind = payload["kind"]
    row = {**base, "format": fmt}
    if kind == "character":
        ch = payload["character"]
        book = payload.get("worldbook")
        regex = payload.get("regexScripts") or []
        jsext = payload.get("jsExtensions") or []
        row.update({"type": "角色卡", "target": "角色库", "glyph": ch["glyph"], "tone": ch["tone"]})
        if ch.get("avatar"):
            row["avatar"] = ch["avatar"]
            row["hasAvatar"] = True
        if ch.get("previewText"):
            row["previewText"] = ch["previewText"]
            row["previewLabel"] = "角色简介"
        known = len([k for k in ("name", "description", "personality", "scenario", "first_mes", "alternate_greetings", "mes_example", "creator_notes", "system_prompt", "post_history_instructions", "tags", "character_version") if ch["source"].get("raw", {}).get("data", ch["source"].get("raw", {})).get(k) not in (None, "", [])]) if isinstance(ch["source"].get("raw"), dict) else 0
        known = max(known, 1)
        unknown = len(ch["source"].get("unknownFields", []))
        row.update({"fields": f"{known} / {known + unknown}", "mapped": 2 + (1 if book else 0), "unknown": unknown})
        row["summary"] = f"{len(ch['greetings'])} 条开场白" + (f" · 内嵌世界书 {len(book['entries'])} 条" if book else "") + (f" · 正则 {len(regex)} 条" if regex else "") + (f" · 扩展 {len(jsext)} 个" if jsext else "")
        mapping = [["data.name", "角色.名称", "保真"], ["data.description", "角色.描述", "保真"], ["data.first_mes", "第一条消息", "保真"]]
        if ch["greetings"][1:]:
            mapping.append(["data.alternate_greetings", f"备选开场白 {len(ch['greetings']) - 1} 条", "归一化"])
        if ch["personality"]:
            mapping.append(["data.personality", "角色.性格", "保真"])
        if ch["scenario"]:
            mapping.append(["data.scenario", "角色.场景", "保真"])
        if ch["mesExample"]:
            mapping.append(["data.mes_example", "示例对话", "保真"])
        if book:
            mapping.append(["data.character_book", f"内嵌世界书 {len(book['entries'])} 条", "归一化"])
        bundles = ch.get("scriptBundles") or {}
        tavern_count = int(bundles.get("tavernHelper") or 0)
        tavern_bytes = int(bundles.get("tavernHelperBytes") or 0)
        if regex:
            mapping.append(["extensions.regex_scripts", f"正则脚本 {len(regex)} 条", "默认未受信 · 可在设置授权"])
        if jsext:
            mapping.append(["extensions.js_extensions", f"JS 扩展 {len(jsext)} 个", "仅保留 · 不执行"])
        if tavern_count:
            mapping.append(["extensions.tavern_helper", f"TavernHelper 脚本 {tavern_count} 个（{max(1, round(tavern_bytes / 1024))} KB）", "仅保留 · 不执行"])
        for u in ch["source"].get("unknownFields", [])[:12]:
            mapping.append([f"未知字段 {u}", "原扩展字段", "原样保留"])
        row["mappingRows"] = mapping
        row["unknownNames"] = ch["source"].get("unknownFields", [])
        if regex:
            row["warnings"].append(f"内嵌正则 {len(regex)} 条默认未受信；确认来源可信后，可在「设置 → 功能开关 → 角色卡兼容」开启。只执行受支持的正则替换，不执行任意 JS。")
        if jsext:
            row["warnings"].append(f"内嵌 JS 扩展 {len(jsext)} 个已保留原文，但当前版本不会执行扩展代码。")
        if tavern_count:
            row["warnings"].append(f"内嵌 TavernHelper 脚本 {tavern_count} 个（约 {max(1, round(tavern_bytes / 1024))} KB）不会执行；依赖这些脚本的按钮、表单、状态更新或章节选择不可用，不能仅靠信任正则恢复。")
        if unknown:
            row["warnings"].append(f"未知字段 {unknown} 个已原样保留在角色原始 JSON 中。")
        if not ch["greetings"] or ch["greetings"] == ["（这个角色卡没有开场白。）"]:
            row["warnings"].append("角色卡没有 first_mes，已使用占位开场白。")
        if book:
            row["target"] = "角色库 + 世界书"
        raw = ch["source"].get("raw")
        if isinstance(raw, dict):
            row["typeSource"] = raw.get("spec") or "chara"
        return row
    if kind == "worldbook":
        book = payload["worldbook"]
        entries = book["entries"]
        enabled = sum(1 for e in entries if e.get("enabled"))
        const = sum(1 for e in entries if e.get("strategy") == "常驻")
        row.update({"type": "世界书", "target": "世界书", "glyph": "书", "tone": "teal"})
        row.update({"fields": f"{len(entries)} / {len(entries)}", "mapped": 5, "unknown": 0})
        row["summary"] = f"{len(entries)} 条条目 · {const} 条常驻 · {enabled} 条启用"
        row["mappingRows"] = [["entries[].keys", "条目.关键词", "归一化"], ["entries[].content", "条目.内容", "保真"], ["entries[].constant", "条目.策略", "归一化"], ["entries[].disable/enabled", "条目.启用", "归一化"], ["entries[].insertion_order", "条目.顺序", "归一化"], ["entries[].position/depth", "条目.位置", "归一化"]]
        if not entries:
            row["warnings"].append("世界书没有任何条目。")
        if const == 0:
            row["warnings"].append("没有常驻条目；需要关键词命中才会进入上下文。")
        row["bookName"] = book["name"]
        return row
    if kind == "preset":
        p = payload["preset"]
        n = len(p["prompts"])
        enabled = sum(1 for x in p["prompts"] if x["enabled"])
        row.update({"type": "预设", "target": "预设", "glyph": "预", "tone": "rust", "fields": f"{n} / {n}", "mapped": 4, "unknown": 0})
        row["summary"] = f"{n} 个提示词（{enabled} 启用） · temperature {p['params']['temperature']} · context {p['params']['context']:,}"
        row["mappingRows"] = [["prompts[]", f"提示词 {n} 个", "归一化"], ["prompt_order", "发送顺序与启停", "归一化"], ["temperature / top_p", "采样参数", "保真"], ["max_tokens / context", "长度与窗口", "保真"]]
        if not any(x["enabled"] for x in p["prompts"]):
            row["warnings"].append("预设没有启用任何提示词，请在保存前启用至少一项。")
        if p.get("promptOrderGroupCount", 0) > 1:
            row["warnings"].append(f"检测到多个 prompt_order 分组；已采用 SillyTavern 全局策略优先组 {p.get('promptOrderUsed')}。")
        return row
    if kind == "regex":
        scripts = payload["scripts"]
        row.update({"type": "正则", "target": "正则库", "glyph": "则", "tone": "plum", "fields": f"{len(scripts)} / {len(scripts)}", "mapped": 2, "unknown": 0})
        row["summary"] = f"{len(scripts)} 条正则脚本 · 不自动执行"
        row["mappingRows"] = [["scriptName", "脚本名称", "保真"], ["findRegex", "查找", "保真"], ["replaceString", "替换", "保真"], ["trimStrings", "裁剪字符串", "保真"], ["placement / depth", "作用范围", "保留"]]
        row["warnings"].append("正则脚本已导入保存；当前版本不会在生成或显示时自动执行。")
        return row
    if kind == "extension":
        ext = payload["extension"]
        row.update({"type": "扩展", "target": "扩展存档", "glyph": "扩", "tone": "plum", "fields": "—", "mapped": 0, "unknown": 0, "summary": "JS 扩展源码已保留，不执行", "mappingRows": [["整个 .js 文件", "扩展源码存档", "仅保留 / 不执行"]], "warnings": ["JS 扩展仅保留原文，不执行。"]})
        return row
    if kind == "memory":
        src = payload["source"]
        n = len(payload["chunks"])
        row.update({"type": "记忆资料", "target": "记忆", "glyph": "忆", "tone": "teal", "fields": f"{n} / {n}", "mapped": n, "unknown": 0, "summary": f"文本资料 · 切成 {n} 块 · 全局作用域默认关闭，需在记忆范围中手动启用"})
        row["mappingRows"] = [["文件正文", "记忆资料分块", "归一化"]]
        row["warnings"].append("导入为全局记忆资料；默认会话隔离下，需要到记忆工作区手动勾选「全局」才会参与检索。")
        return row
    raise ImportProblem("不支持的数据类型")


# ======================================================================================
# Applying a parsed payload to a state document at commit time
# ======================================================================================
def _unique_name(existing: set[str], name: str) -> str:
    if name not in existing:
        return name
    i = 2
    while f"{name}（导入 {i}）" in existing:
        i += 1
    return f"{name}（导入 {i}）"


def apply_payload(state: dict, payload: dict, filename: str = "") -> dict:
    """Mutate state with a parsed payload. Returns a small summary."""
    kind = payload["kind"]
    now = "刚刚"
    if kind == "character":
        chars = state.setdefault("characters", {}).setdefault("items", [])
        names = {c.get("name") for c in chars}
        ch = payload["character"]
        original_name = ch["name"]
        if original_name in names and payload.get("worldbook"):
            ch["name"] = _unique_name(names, original_name)
            ch["glyph"] = ch["name"][:1]
        if payload.get("worldbook"):
            wb = payload["worldbook"]
            books = state.setdefault("worldbooks", {}).setdefault("items", [])
            book_names = {b.get("name") for b in books}
            if wb["name"] in book_names:
                wb["name"] = _unique_name(book_names, wb["name"])
            books.append(wb)
            ch["bookIds"] = [wb["id"]]
        chars.insert(0, ch)
        if payload.get("regexScripts"):
            regs = state.setdefault("regexScripts", [])
            for s in payload["regexScripts"]:
                regs.append({"id": new_id("regex"), "name": str(s.get("scriptName") or "正则脚本"), "raw": s})
        if payload.get("jsExtensions"):
            ext = state.setdefault("extensionsArchive", [])
            for e in payload["jsExtensions"]:
                ext.append({"id": new_id("ext"), "name": str(e.get("name") or "扩展"), "raw": e, "executed": False})
        return {"kind": "character", "id": ch["id"], "name": ch["name"]}
    if kind == "worldbook":
        wb = payload["worldbook"]
        books = state.setdefault("worldbooks", {}).setdefault("items", [])
        names = {b.get("name") for b in books}
        if wb["name"] in names:
            wb["name"] = _unique_name(names, wb["name"])
        books.append(wb)
        return {"kind": "worldbook", "id": wb["id"], "name": wb["name"]}
    if kind == "preset":
        preset = payload["preset"]
        presets = state.setdefault("presets", {}).setdefault("items", [])
        names = {p.get("name") for p in presets}
        if preset["name"] in names:
            preset["name"] = f"{preset['name']}（导入）"
        # A fresh import must never start as dirty.
        preset["dirty"] = False
        presets.insert(0, preset)
        if not state.get("presets", {}).get("selectedId"):
            state["presets"]["selectedId"] = preset["id"]
        if not any(p.get("isDefault") for p in presets):
            preset["isDefault"] = True
        return {"kind": "preset", "id": preset["id"], "name": preset["name"]}
    if kind == "regex":
        arr = state.setdefault("regexScripts", [])
        for s in payload["scripts"]:
            arr.append(s)
        return {"kind": "regex", "count": len(payload["scripts"]), "name": payload["scripts"][0]["name"]}
    if kind == "extension":
        ext = payload["extension"]
        state.setdefault("extensionsArchive", []).append(ext)
        return {"kind": "extension", "id": ext["id"], "name": ext["name"]}
    if kind == "memory":
        src = payload["source"]
        mem = state.setdefault("memory", {})
        sources = mem.setdefault("sources", [])
        sources.insert(0, src)
        chunks = mem.setdefault("chunks", [])
        for c in payload["chunks"]:
            c["sourceId"] = src["id"]
            chunks.append(c)
        return {"kind": "memory", "id": src["id"], "name": src["name"], "chunks": len(payload["chunks"])}
    raise ValueError(f"unknown payload kind: {kind}")
