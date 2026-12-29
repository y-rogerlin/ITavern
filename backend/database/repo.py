"""Normalized repository: every entity has its own table; messages are paged by (session_id, sequence)."""
from __future__ import annotations

import copy
import hashlib
import json
import math
import re
import sqlite3
from contextlib import contextmanager
from pathlib import Path

from .connection import connect, transaction, init_db, new_id, now_iso, DB_PATH as DEFAULT_DB_PATH
from ..models.defaults import default_settings
from ..security import REDACTED as _REDACTED, SecretBox, SecretError, is_encrypted as _is_encrypted, is_sensitive_key, redact_export_headers, redact_export_params, sanitize_url_credentials
from ..services import model_runtime as mr
from ..entity_kind import classify_world_entry, normalize_entity_kind
from .. import card_macro_state, card_regex_engine, card_regex_store, card_script_grants, st_macro_engine, st_worldbook_engine

CONTINUE_NUDGE = "请从最后一条助手回复的结尾自然续写下一段，只输出新续写的文字，不要重复已有内容。"
CONTINUE_NUDGE_PLAIN = "请从最后一条助手回复的结尾自然续写下一段，只输出新续写的文字，不要重复已有内容或角色名。"
ROLE_VALUES = ("user", "assistant", "system")
_STOP_CHARS = set("的了吗呢吧啊呀么什为是怎样是否可以把被让和与及在是有个这那它我你他她请能会要与到就从")
# Progressive startup payload contract: only these collections are materialised up front;
# everything else is fetched lazily through the existing resource endpoints.
LITE_DEFERRED = ("characterDetails", "books", "memory", "importLog")
_LITE_DESCRIPTION_LIMIT = 240
_LITE_META_LIMIT = 240
_LITE_AVATAR_LIMIT = 2048
_LITE_SOURCE_KEYS = ("file", "format", "size", "rawFileId")
_LITE_SESSION_TITLE_LIMIT = 200
_LITE_SESSION_PREVIEW_LIMIT = 240


def _loads(value, default):
    if value is None or value == "":
        return copy.deepcopy(default)
    try:
        return json.loads(value)
    except Exception:
        return copy.deepcopy(default)


def json_loads(value):
    return json.loads(value)


def jdumps(value) -> str:
    return json.dumps(value if value is not None else {}, ensure_ascii=False)


def token_estimate(text: str) -> int:
    s = str(text or "")
    return max(0, math.ceil(len(s) / 1.8)) if s else 0


def _truthy(value) -> bool:
    if isinstance(value, str):
        return value.strip().lower() not in ("", "0", "false", "no", "off", "null", "none")
    return bool(value)


def _to_int(value, default: int) -> int:
    try:
        if value is None or value == "":
            return default
        return int(value)
    except (TypeError, ValueError):
        return default


def _str_items(value) -> list[str]:
    if isinstance(value, str):
        return [s.strip() for s in re.split(r"[,\n，]+", value) if s.strip()]
    if isinstance(value, (list, tuple)):
        out = []
        for x in value:
            if x is None:
                continue
            s = str(x).strip()
            if s:
                out.append(s)
        return out
    return []


_WORLD_RAW_PASSTHROUGH = (
    "uid", "selectiveLogic", "selective_logic", "useRegex", "use_regex", "useRegexKeys", "use_regex_keys",
    "caseSensitive", "case_sensitive", "matchWholeWords", "match_whole_words", "group", "groupOverride",
    "group_override", "groupWeight", "group_weight", "useGroupScoring", "use_group_scoring", "excludeRecursion",
    "exclude_recursion", "preventRecursion", "prevent_recursion", "delayUntilRecursion", "delay_until_recursion",
    "sticky", "cooldown", "delay", "useProbability", "use_probability", "ignoreBudget", "ignore_budget",
    "scanDepth", "scan_depth", "outletName", "outlet_name", "role", "depth", "matchCharacterDescription",
    "matchCharacterPersonality", "matchCharacterDepthPrompt", "matchScenario", "matchCreatorNotes",
    "matchPersonaDescription", "triggers", "characterFilter", "vectorized", "addMemo", "world", "alwaysActive",
    "constant", "selective",
)
_WORLD_POSITION_LABELS = {
    "角色定义前": 0, "before_char": 0, "before_char_defs": 0, "before": 0,
    "角色定义后": 1, "after_char": 1, "after_char_defs": 1, "after": 1,
    "作者注前": 2, "before_an": 2, "before_author": 2, "an_top": 2,
    "作者注后": 3, "after_an": 3, "after_author": 3, "an_bottom": 3,
    "at_depth": 4, "in_chat": 4, "atdepth": 4, "@d": 4,
    "示例消息前": 5, "before_em": 5, "before_examples": 5, "example_messages_before": 5,
    "示例消息后": 6, "after_em": 6, "after_examples": 6, "example_messages_after": 6,
    "outlet": 7, "Outlet": 7,
}


def _raw_dict(value) -> dict | None:
    if isinstance(value, dict):
        return copy.deepcopy(value)
    if isinstance(value, str) and value.strip():
        try:
            parsed = json.loads(value)
        except (TypeError, ValueError):
            return None
        return copy.deepcopy(parsed) if isinstance(parsed, dict) else None
    return None


def _explicit_raw_entry(data: dict) -> dict | None:
    for key in ("raw_json", "rawJson", "raw"):
        if key in data:
            raw = _raw_dict(data.get(key))
            if raw is not None:
                return raw
    return None


def _raw_position(value, depth=None) -> tuple[int | None, int | None]:
    """Return (numeric position, depth parsed from an @深度 label)."""
    parsed_depth = None
    if isinstance(value, bool) or value is None:
        return None, None
    if isinstance(value, (int, float)):
        number = int(value)
        return (number if number in range(8) else None), None
    text = str(value).strip()
    if re.fullmatch(r"[+-]?\d+", text):
        number = int(text)
        return (number if number in range(8) else None), None
    found = re.search(r"@深度\s*([+-]?\d+)", text)
    if found:
        return 4, max(0, int(found.group(1)))
    low = text.lower()
    if low in _WORLD_POSITION_LABELS:
        return _WORLD_POSITION_LABELS[low], parsed_depth
    if text in _WORLD_POSITION_LABELS:
        return _WORLD_POSITION_LABELS[text], parsed_depth
    return None, parsed_depth


def _merge_raw_sources(raw: dict, data: dict) -> None:
    combined: dict = {}
    if isinstance(data.get("extensions"), dict):
        combined.update(copy.deepcopy(data["extensions"]))
    if isinstance(data.get("meta"), dict):
        combined.update(copy.deepcopy(data["meta"]))
    if combined:
        existing = raw.get("extensions") if isinstance(raw.get("extensions"), dict) else {}
        raw["extensions"] = {**existing, **combined}
        raw.update(combined)
    for key in _WORLD_RAW_PASSTHROUGH:
        if key in data and data[key] is not None:
            raw[key] = copy.deepcopy(data[key])


def _apply_normalized_raw_fields(raw: dict, data: dict, *, old_enabled: bool | None = None) -> None:
    if "title" in data or "comment" in data or "name" in data:
        raw["comment"] = str(data.get("title", data.get("comment", data.get("name", raw.get("comment", "")))) or "")
    if "content" in data:
        raw["content"] = str(data.get("content") or "")
    if "keywords" in data or "keys" in data:
        items = _str_items(data.get("keywords", data.get("keys")))
        target = "keys" if "keys" in raw and "key" not in raw else "key"
        raw[target] = items
        if target == "key" and "keys" in raw and "keys" not in data:
            raw.pop("keys", None)
    secondary_given = any(k in data for k in ("secondaryKeywords", "secondary_keywords", "secondaryKeys", "keysecondary", "secondary_keys"))
    if secondary_given:
        value = next((data[k] for k in ("secondaryKeywords", "secondary_keywords", "secondaryKeys", "keysecondary", "secondary_keys") if k in data), [])
        items = _str_items(value)
        target = "secondary_keys" if "secondary_keys" in raw and "keysecondary" not in raw else "keysecondary"
        raw[target] = items
        if target == "keysecondary" and "secondary_keys" in raw and "secondary_keys" not in data:
            raw.pop("secondary_keys", None)
    if "order" in data or "insertion_order" in data:
        value = data.get("order", data.get("insertion_order"))
        try:
            order = int(value)
        except (TypeError, ValueError):
            order = _to_int(value, 0)
        target = "insertion_order" if "insertion_order" in raw and "order" not in raw else "order"
        raw[target] = order
        if target == "order" and "insertion_order" in raw and "insertion_order" not in data:
            raw.pop("insertion_order", None)
    if "probability" in data:
        raw["probability"] = max(0, min(100, _to_int(data.get("probability"), 100)))
    if "enabled" in data:
        enabled = bool(data.get("enabled"))
        raw["enabled"] = enabled
        raw["disable"] = not enabled
    if "strategy" in data:
        strategy = str(data.get("strategy") or "关键词")
        if strategy == "常驻":
            raw["constant"] = True
        elif strategy == "关键词":
            raw["constant"] = False
        elif strategy == "禁用":
            raw["disable"] = True
        if strategy != "禁用" and "enabled" not in data and (old_enabled is not None or isinstance(raw.get("enabled"), bool)):
            enabled = old_enabled if old_enabled is not None else raw.get("enabled", True)
            if raw.get("disable") is True and "disable" not in data:
                raw["disable"] = not enabled
    if "position" in data:
        position, label_depth = _raw_position(data.get("position"))
        if position is not None:
            raw["position"] = position
            if position == 4 and label_depth is not None and "depth" not in data:
                raw["depth"] = label_depth
            elif position != 4:
                raw["depth"] = _to_int(data.get("depth", raw.get("depth", 4)), 4)
        if "depth" in data:
            raw["depth"] = max(0, _to_int(data.get("depth"), 4))
    elif "depth" in data:
        raw["depth"] = max(0, _to_int(data.get("depth"), 4))
    if "role" in data and data.get("role") is not None:
        raw["role"] = data.get("role")


def world_entry_raw(data: dict, fallback: dict | None = None, *, old_enabled: bool | None = None) -> dict:
    """Raw ST entry stored alongside normalized columns; explicit raw always wins."""
    explicit = _explicit_raw_entry(data)
    if explicit is not None:
        return explicit
    raw = copy.deepcopy(fallback) if isinstance(fallback, dict) else {}
    _merge_raw_sources(raw, data)
    _apply_normalized_raw_fields(raw, data, old_enabled=old_enabled)
    if not raw:
        raw = {"key": [], "keysecondary": [], "comment": "", "content": "", "constant": False, "disable": False,
               "position": 1, "order": 0, "probability": 100, "selective": True}
    raw.setdefault("selective", True)
    return raw


def _raw_from_world_row(row) -> dict:
    keys = row.keys()
    data = {
        "id": row["id"], "title": row["title"], "enabled": bool(row["enabled"]), "strategy": row["strategy"],
        "keywords": _loads(row["keywords_json"], []), "content": row["content"], "position": row["position"],
        "probability": row["probability"], "order": row["idx"],
    }
    if "entity_kind" in keys:
        data["entityKind"] = row["entity_kind"]
    return world_entry_raw(data)


def stored_world_entry_raw(row, *, fallback: dict | None = None) -> dict:
    keys = row.keys()
    raw = _raw_dict(row["raw_json"]) if "raw_json" in keys else None
    if raw:
        return raw
    return copy.deepcopy(fallback) if isinstance(fallback, dict) else _raw_from_world_row(row)


def ensure_world_runtime(conn) -> None:
    """Additive idempotent migration for raw world entries and per-session timed state."""
    entry_cols = {r[1] for r in conn.execute("PRAGMA table_info(world_entries)").fetchall()}
    if "raw_json" not in entry_cols:
        conn.execute("ALTER TABLE world_entries ADD COLUMN raw_json TEXT NOT NULL DEFAULT ''")
    session_cols = {r[1] for r in conn.execute("PRAGMA table_info(sessions)").fetchall()}
    if "world_state_json" not in session_cols:
        conn.execute("ALTER TABLE sessions ADD COLUMN world_state_json TEXT NOT NULL DEFAULT ''")
    rows = conn.execute(
        "SELECT id,book_id,title,enabled,strategy,keywords_json,content,position,probability,idx,entity_kind FROM world_entries "
        "WHERE raw_json IS NULL OR trim(raw_json)=''"
    ).fetchall()
    for row in rows:
        raw = _raw_from_world_row(row)
        conn.execute("UPDATE world_entries SET raw_json=? WHERE id=? AND (raw_json IS NULL OR trim(raw_json)='')", (jdumps(raw), row["id"]))


def _world_history_chain(rows: list[dict], limit: int | None = None) -> str:
    chain = ""
    selected = rows if limit is None else rows[:limit]
    for row in selected:
        content_hash = hashlib.sha256(str(row["text"]).encode("utf-8")).hexdigest()
        token = f"{row['id']}\x1f{row['sequence']}\x1f{row['role']}\x1f{row['active_swipe']}\x1f{content_hash}"
        chain = hashlib.sha256((chain + "\x1e" + token).encode("utf-8")).hexdigest()
    return chain


def _normalize_candidates(value, fallback: str = "") -> list[str]:
    if isinstance(value, str):
        value = [value]
    if not isinstance(value, list):
        value = []
    out = ["" if x is None else str(x) for x in value]
    if not out:
        out = [str(fallback or "")]
    return out


def _chunk_text(text: str, size: int = 900) -> list[str]:
    clean = str(text or "").strip()
    if not clean:
        return []
    paras = [p.strip() for p in re.split(r"\n\s*\n|\n(?=#)", clean) if p.strip()]
    out, buf = [], ""
    for para in paras:
        if len(para) > size:
            if buf:
                out.append(buf)
                buf = ""
            out.extend(para[i:i + size] for i in range(0, len(para), size))
            continue
        candidate = (buf + "\n\n" + para).strip() if buf else para
        if len(candidate) > size:
            out.append(buf)
            buf = para
        else:
            buf = candidate
    if buf:
        out.append(buf)
    return out or [clean]


def _preview_line(text: str, limit: int = 48) -> str:
    return str(text or "").replace("\r", " ").replace("\n", " ").strip()[:limit]


def _lite_text(value, limit: int) -> str:
    text = str(value or "")
    return text if len(text) <= limit else text[:limit] + "…"


# ---------------- legacy ST macro rendering (ported from assets/app.js) ----------------
_COND_RE = re.compile(r"\{\{if\s+([\w.-]+)\}\}([\s\S]*?)\{\{/if\}\}", re.ASCII)
_MACRO_RE = re.compile(r"\{\{\s*([\w.-]+)\s*\}\}", re.ASCII)


def st_macro_value(name: str, char: dict, last_message: str = ""):
    key = str(name or "").strip()
    if key == "char":
        return char.get("name") or ""
    if key == "user":
        return "旅人"
    if key == "lastMessage":
        return last_message or ""
    if key == "mesExamples":
        return char.get("mesExample") or ""
    if key == "scenario":
        return char.get("scenario") or ""
    if key == "description":
        return char.get("description") or ""
    if key == "personality":
        return char.get("personality") or ""
    if key == "charPrompt":
        return char.get("systemPrompt") or ""
    if key == "postHistoryInstructions":
        return char.get("postHistoryInstructions") or ""
    if key == "persona":
        return ""
    if key == "personaName":
        return "旅人"
    if key == "charIfNotGroup":
        return char.get("name") or ""
    return None


def render_st_macros(text, char: dict, last_message: str = "") -> str:
    if text is None:
        return ""
    s = str(text)
    s = re.sub(r"\{\{\s*if\s+\{\{\s*([\w.-]+)\s*\}\}\s*\}\}", r"{{if \1}}", s, flags=re.I | re.ASCII)
    s = re.sub(r"\{\{\s*if\s+([\w.-]+)\s*\}\}", r"{{if \1}}", s, flags=re.I | re.ASCII)
    s = re.sub(r"\{\{\s*else\s*\}\}", "{{else}}", s, flags=re.I | re.ASCII)
    s = re.sub(r"\{\{\s*/if\s*\}\}", "{{/if}}", s, flags=re.I | re.ASCII)
    for _ in range(6):
        changed = False

        def repl(m):
            nonlocal changed
            changed = True
            key, body = m.group(1), m.group(2)
            value = st_macro_value(key, char, last_message)
            if value is None:
                value = key
            parts = body.split("{{else}}")
            return parts[0] if str(value).strip() else "{{else}}".join(parts[1:])

        s = _COND_RE.sub(repl, s)
        if not changed:
            break

    def repl2(m):
        value = st_macro_value(m.group(1), char, last_message)
        return "" if value is None else str(value)

    s = _MACRO_RE.sub(repl2, s)
    s = re.sub(r"\{\{//[\s\S]*?\}\}", "", s)
    s = re.sub(r"\{\{[^{}]*\}\}", "", s)
    return s.strip()


def render_card_macros(text, char: dict, *, persona=None, context=None, variables=None):
    """Engine-backed macro rendering for prompts; returns (rendered_text, variable_operations).

    ``render_st_macros`` above is kept as the legacy direct-call API for callers/tests that depend on
    its unknown-macro stripping. Callers that receive operations must persist them if variable mutation
    is expected to survive the call (build_context currently passes no persisted variables).
    """
    return st_macro_engine.render_macros(text, char=char, persona=persona, context=context, variables=variables)


def _literalize_macro_braces(value):
    """Escape macro openers inside substituted field values so they are not re-expanded (legacy prompt parity)."""
    if isinstance(value, str):
        return value.replace("{{", "\\{\\{").replace("}}", "\\}\\}")
    if isinstance(value, dict):
        return {key: _literalize_macro_braces(item) for key, item in value.items()}
    if isinstance(value, list):
        return [_literalize_macro_braces(item) for item in value]
    return value


def _macro_persona_from_settings(settings: dict) -> dict:
    settings = settings if isinstance(settings, dict) else {}
    flat = settings.get("settings") if isinstance(settings.get("settings"), dict) else {}
    top = settings.get("persona") if isinstance(settings.get("persona"), dict) else {}
    name = (top.get("name") or flat.get("personaName") or flat.get("userName") or flat.get("user_name")
            or settings.get("personaName") or settings.get("userName") or "旅人")
    description = (top.get("description") or flat.get("personaDescription") or flat.get("persona")
                   or settings.get("personaDescription") or "")
    return {"name": str(name).strip() or "旅人", "description": str(description or "")}


# ---------------- memory scoring (legacy deterministic keyword + placeholder vector) ----------------
def _hash_str(s: str) -> int:
    h = 0
    for ch in str(s or ""):
        h = (h * 31 + ord(ch)) & 0xFFFFFFFF
    return h


def _round2(x: float) -> float:
    return math.floor(x * 100 + 0.5) / 100


def _is_word_char(ch: str) -> bool:
    return bool(ch) and ("\u3400" <= ch <= "\u9fff" or "A" <= ch <= "Z" or "a" <= ch <= "z" or "0" <= ch <= "9")


def _query_terms(q: str) -> list[str]:
    cleaned = "".join(ch for ch in str(q or "") if _is_word_char(ch) and ch not in _STOP_CHARS)
    terms: list[str] = []
    for i in range(len(cleaned) - 1):
        t = cleaned[i:i + 2].lower()
        if t not in terms:
            terms.append(t)
    if not terms and cleaned:
        terms.append(cleaned.lower())
    return terms


def _important_chars(q: str) -> list[str]:
    out: list[str] = []
    seen = set()
    for ch in str(q or ""):
        if _is_word_char(ch) and ch not in _STOP_CHARS:
            low = ch.lower()
            if low not in seen:
                seen.add(low)
                out.append(low)
    return out


def _raw_card_regex_scripts(raw, extensions) -> list[dict]:
    """Find extensions.regex_scripts in a preserved character card archive."""
    for candidate in (raw, extensions):
        if not isinstance(candidate, dict):
            continue
        inner = candidate.get("data") if isinstance(candidate.get("data"), dict) else candidate
        for holder in (inner, candidate):
            ext = holder.get("extensions") if isinstance(holder, dict) else None
            if isinstance(ext, dict) and isinstance(ext.get("regex_scripts"), list):
                return [item for item in ext["regex_scripts"] if isinstance(item, dict)]
        if isinstance(holder, dict) and isinstance(holder.get("regex_scripts"), list):
            return [item for item in holder["regex_scripts"] if isinstance(item, dict)]
    return []


def backfill_character_regexes(conn, character_id: str | None = None) -> dict:
    """Import raw card regex scripts into the store without granting trust.

    Only characters with no stored script rows are touched, so existing grants,
    manual rules and previously imported cards are never overwritten or revoked.
    """
    card_regex_store.ensure_schema(conn)
    if character_id is not None:
        rows = conn.execute("SELECT id, raw_json, extensions_json FROM characters WHERE id=?", (str(character_id),)).fetchall()
        if not rows:
            raise KeyError("character not found")
    else:
        rows = conn.execute("SELECT id, raw_json, extensions_json FROM characters ORDER BY created_at, id").fetchall()
    result = {"checked": len(rows), "imported": 0, "skipped": 0, "rules": 0}
    for row in rows:
        cid = row["id"]
        if conn.execute("SELECT 1 FROM character_regex_scripts WHERE character_id=? LIMIT 1", (cid,)).fetchone():
            result["skipped"] += 1
            continue
        scripts = _raw_card_regex_scripts(_loads(row["raw_json"], {}), _loads(row["extensions_json"], {}))
        if not scripts:
            result["skipped"] += 1
            continue
        imported = card_regex_store.import_character_regexes(conn, cid, scripts)
        result["imported"] += 1
        result["rules"] += int(imported.get("count") or 0)
    return result


class Repo:
    def __init__(self, db_path: Path | str | None = None):
        # Accepts a data directory (documented CLI/create_server/LIN_TAVERN_DATA_DIR contract) or,
        # for direct use, an explicit SQLite file (*.db / existing file).
        if db_path in (None, ""):
            target = Path(DEFAULT_DB_PATH)
            self.db_path = target
            self.data_dir = target.parent
        else:
            target = Path(db_path)
            if (target.exists() and target.is_file()) or (not target.exists() and target.suffix.lower() == ".db"):
                self.db_path = target
                self.data_dir = target.parent
            else:
                self.data_dir = target
                self.db_path = target / "lin-tavern.db"
        self.uploads_dir = self.data_dir / "uploads"

    # ---------------- encryption at rest ----------------

    def _secrets(self) -> SecretBox:
        """Resolve the master key for this repo's data directory (auto-generates the default key file on first use)."""
        return SecretBox(self.data_dir)

    @staticmethod
    def _secret_context(table: str, row_id: str, field: str) -> str:
        return f"{table}:{row_id}:{field}"

    @staticmethod
    def _seal_json(obj: dict, context: str, box: SecretBox) -> str:
        text = jdumps(obj)
        if text in ("{}", "[]", "null", '""'):
            return text
        return box.encrypt(text, context)

    def _open_json(self, value, default, context: str):
        if value is None or value == "":
            return copy.deepcopy(default)
        return _loads(self._secrets().decrypt(value, context), default)

    def _open_text(self, value, context: str):
        if value is None or value == "":
            return value
        return self._secrets().decrypt(value, context)

    def _seal_existing_secrets(self, conn, box: SecretBox) -> int:
        """Idempotently encrypt legacy plaintext secret columns in place; verifies already-sealed rows. Returns rows changed."""
        changed = 0
        targets = (
            ("providers", (("api_key", "api_key"), ("extra_params_json", "extra_params"), ("extra_headers_json", "extra_headers"))),
            ("presets", (("params_json", "params"), ("extra_params_json", "extra_params"), ("extra_headers_json", "extra_headers"))),
        )
        for table, columns in targets:
            col_sql = ", ".join(col for col, _ in columns)
            for row in conn.execute(f"SELECT id, {col_sql} FROM {table}").fetchall():
                rid = str(row["id"])
                updates: dict[str, str] = {}
                for col, field in columns:
                    value = row[col]
                    if value is None or value == "":
                        continue
                    context = self._secret_context(table, rid, field)
                    if _is_encrypted(value):
                        box.decrypt(value, context)
                        continue
                    if col != "api_key" and value in ("{}", "[]", "null", '""'):
                        continue
                    updates[col] = box.encrypt(value, context)
                if updates:
                    sets = ", ".join(f"{col}=?" for col in updates)
                    conn.execute(f"UPDATE {table} SET {sets} WHERE id=?", [*updates.values(), rid])
                    changed += 1
        return changed

    @staticmethod
    def _scrub_after_migration(conn) -> None:
        """Rebuild/checkpoint best-effort so legacy plaintext does not linger in free pages or the WAL."""
        try:
            conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
            conn.execute("VACUUM")
            conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        except sqlite3.OperationalError:
            pass

    @contextmanager
    def db(self):
        conn = connect(self.db_path)
        try:
            yield conn
        finally:
            conn.close()

    def init(self):
        init_db(self.db_path)
        self.uploads_dir.mkdir(parents=True, exist_ok=True)
        (self.data_dir / "backups").mkdir(parents=True, exist_ok=True)
        box = self._secrets()  # fail clearly before touching existing rows when the master key is missing/invalid
        with self.db() as conn:
            with transaction(conn):
                row = conn.execute("SELECT data_json FROM settings WHERE id=1").fetchone()
                if not row:
                    conn.execute("INSERT INTO settings(id,data_json) VALUES(1,?)", (jdumps(default_settings()),))
                migrated = self._seal_existing_secrets(conn, box) > 0
            if migrated:
                self._scrub_after_migration(conn)
            with transaction(conn):
                self._ensure_model_catalog(conn)
                self._migrate_session_titles(conn)
                ensure_world_runtime(conn)
                card_regex_store.ensure_schema(conn)
                card_macro_state.ensure_schema(conn)
                card_script_grants.ensure_schema(conn)

    def backfill_character_regexes(self, character_id: str | None = None) -> dict:
        """Lazily import stored card regex scripts for characters that have no rule rows yet."""
        with self.db() as conn:
            return backfill_character_regexes(conn, character_id)

    def _migrate_session_titles(self, conn):
        """One-time: old auto titles came from placeholders/first user text; default them to character names."""
        columns = {r[1] for r in conn.execute("PRAGMA table_info(sessions)").fetchall()}
        if "title_locked" not in columns:
            conn.execute("ALTER TABLE sessions ADD COLUMN title_locked INTEGER NOT NULL DEFAULT 0")
        rows = conn.execute("SELECT s.id, s.title, c.name AS character_name FROM sessions s LEFT JOIN characters c ON c.id=s.character_id").fetchall()
        for row in rows:
            title = str(row["title"] or "")
            name = str(row["character_name"] or "").strip()
            first = conn.execute("SELECT candidates_json, active_swipe FROM messages WHERE session_id=? AND role='user' ORDER BY sequence ASC LIMIT 1", (row["id"],)).fetchone()
            auto_title = ""
            if first:
                candidates = _loads(first["candidates_json"], [""])
                index = int(first["active_swipe"] or 0)
                raw = str(candidates[index]) if isinstance(candidates, list) and 0 <= index < len(candidates) else ""
                auto_title = _preview_line(raw, 9999)
                if len(auto_title) > 12:
                    auto_title = auto_title[:11] + "…"
            auto_generated = title in ("", "新会话") or (bool(auto_title) and title == auto_title)
            if name and title == name:
                # Already migrated (or already named after the character); never re-lock automatic titles.
                continue
            if name and auto_generated:
                conn.execute("UPDATE sessions SET title=?, title_locked=0 WHERE id=?", (name, row["id"]))
            else:
                conn.execute("UPDATE sessions SET title_locked=1 WHERE id=?", (row["id"],))

    def _ensure_model_catalog(self, conn):
        """Idempotent v0.8 migration: create default configs for used model+preset pairs and convert stage routes."""
        settings = self._read_settings(conn)
        providers = [self._provider_from_row(r) for r in conn.execute("SELECT * FROM providers ORDER BY created_at, rowid").fetchall()]
        presets = [self._preset_from_row(conn, r) for r in conn.execute("SELECT * FROM presets ORDER BY is_default DESC, updated_at DESC, name").fetchall()]
        by_id = {p["id"]: p for p in providers}
        preset_map = {p["id"]: p for p in presets}
        chat_providers = [p for p in providers if p["kind"] == "chat"]
        chat_presets = [p for p in presets if p["kind"] == "chat"]

        def ensure_pair(pid, prid, name=None):
            if not pid or not prid:
                return None
            p, pr = by_id.get(pid), preset_map.get(prid)
            if not p or not pr or p["kind"] != pr["kind"]:
                return None
            row = conn.execute("SELECT * FROM configs WHERE model_id=? AND preset_id=?", (pid, prid)).fetchone()
            if row:
                return row["id"]
            cid = new_id("cfg")
            now = now_iso()
            conn.execute("INSERT INTO configs(id,name,model_id,preset_id,is_default,note,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)",
                         (cid, str(name or f"{p['name']} · {pr['name']}"), pid, prid, 0, "", now, now))
            return cid

        active_pid = settings.get("activeProviderId")
        default_prid = settings.get("presets", {}).get("defaultId") or next((p["id"] for p in chat_presets if p["isDefault"]), chat_presets[0]["id"] if chat_presets else None)
        # Legacy classic chat resolved active provider + default/session preset; keep those combinations available.
        used_pairs = []
        for row in conn.execute("SELECT id, preset_id, config_id FROM sessions WHERE preset_id IS NOT NULL").fetchall():
            if active_pid and row["preset_id"]:
                used_pairs.append((active_pid, row["preset_id"]))
                if not (row["config_id"] if "config_id" in row.keys() else None):
                    cid = ensure_pair(active_pid, row["preset_id"])
                    if cid:
                        conn.execute("UPDATE sessions SET config_id=? WHERE id=?", (cid, row["id"]))
        if active_pid:
            for pr in chat_presets:
                used_pairs.append((active_pid, pr["id"]))
        stage = settings.get("stage") if isinstance(settings.get("stage"), dict) else {}
        routes = stage.get("roleRoutes") if isinstance(stage.get("roleRoutes"), dict) else {}
        new_routes = {}
        for role in ("director", "world", "character", "narrator"):
            route = routes.get(role) if isinstance(routes.get(role), dict) else {}
            config_id = route.get("configId")
            if not config_id and route.get("providerId") and route.get("presetId"):
                config_id = ensure_pair(route["providerId"], route["presetId"])
            new_routes[role] = {"configId": config_id or None}
        for pid, prid in used_pairs:
            ensure_pair(pid, prid)
        rows = conn.execute("SELECT id, is_default FROM configs ORDER BY is_default DESC, created_at, rowid").fetchall()
        existing = [r["id"] for r in rows]
        active_cfg = settings.get("activeConfigId")
        if active_cfg not in existing:
            active_cfg = None
        if not active_cfg and rows:
            candidate = None
            if active_pid and default_prid:
                hit = conn.execute("SELECT id FROM configs WHERE model_id=? AND preset_id=?", (active_pid, default_prid)).fetchone()
                candidate = hit["id"] if hit else None
            active_cfg = candidate or next((r["id"] for r in rows if r["is_default"]), None) or rows[0]["id"]
        if active_cfg and not any(r["is_default"] for r in rows):
            conn.execute("UPDATE configs SET is_default=1 WHERE id=?", (active_cfg,))
            rows = conn.execute("SELECT id, is_default FROM configs ORDER BY is_default DESC, created_at, rowid").fetchall()
            existing = [r["id"] for r in rows]
        chosen_default = next((r["id"] for r in rows if r["is_default"]), None) or active_cfg or (existing[0] if existing else None)
        settings["activeConfigId"] = active_cfg
        settings.setdefault("configs", {})
        settings["configs"]["defaultId"] = chosen_default
        settings["configs"]["selectedId"] = chosen_default
        if isinstance(stage, dict):
            stage["roleRoutes"] = new_routes
            settings["stage"] = stage
        self._write_settings(conn, settings)

    @staticmethod
    def _sync_config_settings(conn, default_id: str | None, select: str | None = None, active: str | None = None):
        rows = conn.execute("SELECT id FROM configs ORDER BY is_default DESC, created_at, rowid").fetchall()
        existing = [r["id"] for r in rows]
        settings = Repo._read_settings(conn)
        cfgs = settings.setdefault("configs", {})
        cfgs["defaultId"] = default_id if default_id in existing else (existing[0] if existing else None)
        current = cfgs.get("selectedId")
        if select is not None and select in existing:
            cfgs["selectedId"] = select
        elif current in existing:
            cfgs["selectedId"] = current
        else:
            cfgs["selectedId"] = cfgs["defaultId"]
        if active is not None:
            if active in existing or active is False:
                settings["activeConfigId"] = active or None
        if settings.get("activeConfigId") not in existing:
            settings["activeConfigId"] = cfgs["defaultId"]
        Repo._write_settings(conn, settings)

    def list_configs(self) -> list[dict]:
        with self.db() as conn:
            rows = conn.execute("SELECT * FROM configs ORDER BY is_default DESC, updated_at DESC, name COLLATE NOCASE").fetchall()
            providers = {r["id"]: self._provider_from_row(r) for r in conn.execute("SELECT * FROM providers").fetchall()}
            presets = {r["id"]: self._preset_from_row(conn, r, with_prompts=False) for r in conn.execute("SELECT * FROM presets").fetchall()}
            out = []
            for r in rows:
                out.append(self._config_enriched(r, providers.get(r["model_id"]), presets.get(r["preset_id"])))
            return out

    def _config_enriched(self, row, provider=None, preset=None) -> dict:
        p = provider or next((x for x in self.list_providers() if x["id"] == row["model_id"]), None)
        pr = preset or self.get_preset(row["preset_id"])
        valid = bool(p and pr and p.get("kind") == pr.get("kind"))
        error = ""
        resolved = None
        if not p: error = "引用的模型已删除"
        elif not pr: error = "引用的预设已删除"
        elif not valid: error = f"类型不匹配：{p.get('kind')} 模型不能搭配 {pr.get('kind')} 预设"
        else:
            try:
                resolved = mr.public_resolved(mr.resolve_model_config(p, pr, {"id": row["id"], "name": row["name"]}))
            except Exception as exc:
                error = str(exc)
        return {"id": row["id"], "name": row["name"], "modelId": row["model_id"], "presetId": row["preset_id"], "kind": (p or {}).get("kind") or (pr or {}).get("kind") or "chat", "isDefault": bool(row["is_default"]), "note": row["note"], "createdAt": row["created_at"], "updatedAt": row["updated_at"], "valid": valid and not error, "error": error, "modelName": (p or {}).get("name") or "", "modelModel": (p or {}).get("model") or "", "presetName": (pr or {}).get("name") or "", "resolved": resolved}

    def get_config(self, cid: str) -> dict | None:
        with self.db() as conn:
            row = conn.execute("SELECT * FROM configs WHERE id=?", (cid,)).fetchone()
            if not row:
                return None
            return self._config_enriched(row, self._provider_from_row(conn.execute("SELECT * FROM providers WHERE id=?", (row["model_id"],)).fetchone()) if conn.execute("SELECT * FROM providers WHERE id=?", (row["model_id"],)).fetchone() else None, self._preset_from_row(conn, conn.execute("SELECT * FROM presets WHERE id=?", (row["preset_id"],)).fetchone()) if conn.execute("SELECT * FROM presets WHERE id=?", (row["preset_id"],)).fetchone() else None)

    def ensure_config_for(self, provider_id: str, preset_id: str, name: str | None = None) -> dict | None:
        with self.db() as conn:
            with transaction(conn):
                p = conn.execute("SELECT * FROM providers WHERE id=?", (provider_id,)).fetchone()
                pr = conn.execute("SELECT * FROM presets WHERE id=?", (preset_id,)).fetchone()
                if not p or not pr or (p["kind"] or "chat") != (pr["kind"] or "chat"):
                    return None
                row = conn.execute("SELECT * FROM configs WHERE model_id=? AND preset_id=?", (provider_id, preset_id)).fetchone()
                if row:
                    return self.get_config(row["id"])
                cid = new_id("cfg")
                now = now_iso()
                conn.execute("INSERT INTO configs(id,name,model_id,preset_id,is_default,note,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)", (cid, str(name or f"{p['name']} · {pr['name']}"), provider_id, preset_id, 0, "", now, now))
            return self.get_config(cid)

    def create_config(self, data: dict) -> dict:
        if not isinstance(data, dict):
            raise ValueError("config payload must be an object")
        model_id = str(data.get("modelId") or data.get("providerId") or "").strip()
        preset_id = str(data.get("presetId") or "").strip()
        if not model_id or not preset_id:
            raise ValueError("保存配置需要同时选择模型与预设")
        cid = str(data.get("id") or new_id("cfg"))
        now = now_iso()
        with self.db() as conn:
            p = conn.execute("SELECT * FROM providers WHERE id=?", (model_id,)).fetchone()
            pr = conn.execute("SELECT * FROM presets WHERE id=?", (preset_id,)).fetchone()
            if not p:
                raise ValueError("所选模型不存在")
            if not pr:
                raise ValueError("所选预设不存在")
            if (p["kind"] or "chat") != (pr["kind"] or "chat"):
                raise ValueError(f"类型不匹配：{p['kind']} 模型不能与 {pr['kind']} 预设组成配置")
            if conn.execute("SELECT 1 FROM configs WHERE id=?", (cid,)).fetchone():
                raise ValueError("config already exists")
            if conn.execute("SELECT 1 FROM configs WHERE model_id=? AND preset_id=?", (model_id, preset_id)).fetchone():
                raise ValueError("该模型与预设的组合已经保存为配置")
            name = str(data.get("name") or f"{p['name']} · {pr['name']}").strip()[:120] or f"{p['name']} · {pr['name']}"
            with transaction(conn):
                has_default = conn.execute("SELECT 1 FROM configs WHERE is_default=1").fetchone()
                want_default = _truthy(data.get("isDefault")) or not has_default
                conn.execute("INSERT INTO configs(id,name,model_id,preset_id,is_default,note,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)", (cid, name, model_id, preset_id, 1 if want_default else 0, str(data.get("note") or "")[:500], now, now))
                if want_default:
                    conn.execute("UPDATE configs SET is_default=(id=?)", (cid,))
                default_row = conn.execute("SELECT id FROM configs WHERE is_default=1 LIMIT 1").fetchone()
                default_id = default_row["id"] if default_row else None
                # First saved config becomes active automatically; later saves don't steal the user's active selection.
                settings = self._read_settings(conn)
                prev_active = settings.get("activeConfigId")
                self._sync_config_settings(conn, default_id, select=cid, active=cid if (not prev_active or data.get("activate")) else prev_active)
            return self.get_config(cid)

    def update_config(self, cid: str, data: dict) -> dict | None:
        if not isinstance(data, dict):
            raise ValueError("config patch must be an object")
        with self.db() as conn:
            row = conn.execute("SELECT * FROM configs WHERE id=?", (cid,)).fetchone()
            if not row:
                return None
            with transaction(conn):
                sets, args = [], []
                if "name" in data:
                    sets.append("name=?"); args.append(str(data["name"] or row["name"]).strip()[:120] or row["name"])
                if "note" in data:
                    sets.append("note=?"); args.append(str(data["note"] or "")[:500])
                if sets:
                    args.append(now_iso()); args.append(cid)
                    conn.execute(f"UPDATE configs SET {','.join(sets)}, updated_at=? WHERE id=?", args)
            return self.get_config(cid)

    def set_default_config(self, cid: str) -> dict:
        with self.db() as conn:
            row = conn.execute("SELECT * FROM configs WHERE id=?", (cid,)).fetchone()
            if not row:
                raise KeyError("config not found")
            with transaction(conn):
                conn.execute("UPDATE configs SET is_default=(id=?), updated_at=? WHERE id=?", (cid, now_iso(), cid))
                self._sync_config_settings(conn, cid, select=cid, active=cid)
            out = self.get_config(cid)
            if not out: raise KeyError("config not found")
            return out

    def activate_config(self, cid: str, connected: bool | None = None) -> dict:
        with self.db() as conn:
            row = conn.execute("SELECT * FROM configs WHERE id=?", (cid,)).fetchone()
            if not row:
                raise KeyError("config not found")
            with transaction(conn):
                settings = self._read_settings(conn)
                settings["activeConfigId"] = cid
                cfgs = settings.setdefault("configs", {})
                cfgs["selectedId"] = cid
                settings["activeProviderId"] = row["model_id"]
                enabled = True if connected is None else bool(connected)
                settings["connectionEnabled"] = enabled
                self._write_settings(conn, settings)
                conn.execute("UPDATE providers SET connected=0")
                if enabled:
                    conn.execute("UPDATE providers SET connected=1 WHERE id=?", (row["model_id"],))
            return self._read_settings(conn)

    def delete_config(self, cid: str) -> dict | None:
        with self.db() as conn:
            row = conn.execute("SELECT * FROM configs WHERE id=?", (cid,)).fetchone()
            if not row:
                return None
            snapshot = dict(row)
            with transaction(conn):
                conn.execute("UPDATE sessions SET config_id=NULL WHERE config_id=?", (cid,))
                conn.execute("DELETE FROM configs WHERE id=?", (cid,))
                remaining = conn.execute("SELECT id, is_default FROM configs ORDER BY is_default DESC, created_at, rowid").fetchall()
                if remaining and not any(r["is_default"] for r in remaining):
                    conn.execute("UPDATE configs SET is_default=1 WHERE id=?", (remaining[0]["id"],))
                default_id = next((r["id"] for r in remaining if r["is_default"]), remaining[0]["id"] if remaining else None)
                settings = self._read_settings(conn)
                stage = settings.get("stage") if isinstance(settings.get("stage"), dict) else None
                if stage and isinstance(stage.get("roleRoutes"), dict):
                    for role, route in stage["roleRoutes"].items():
                        if isinstance(route, dict) and route.get("configId") == cid:
                            stage["roleRoutes"][role] = {"configId": None}
                    settings["stage"] = stage
                self._write_settings(conn, settings)
                self._sync_config_settings(conn, default_id, select=None, active=False)
            return self._config_snapshot_for_restore(conn, row)

    @staticmethod
    def _config_snapshot_for_restore(conn, row) -> dict:
        cfg = {k: row[k] for k in row.keys() if k not in ("model_id", "preset_id")}
        cfg.update({"id": row["id"], "modelId": row["model_id"], "presetId": row["preset_id"], "isDefault": bool(row["is_default"])})
        return cfg

    # ---------------- typed providers / presets: shared helpers ----------------

    def _provider_from_row(self, r) -> dict:
        if r is None:
            return {}
        kind = r["kind"] or "chat"
        pid = r["id"]
        # API keeps exactly what the user/model stored; full typed defaults are materialised only when resolving requests.
        defaults = _loads(r["defaults_json"], {})
        api_key = self._open_text(r["api_key"], self._secret_context("providers", pid, "api_key"))
        extra_params = self._open_json(r["extra_params_json"], {}, self._secret_context("providers", pid, "extra_params"))
        extra_headers = self._open_json(r["extra_headers_json"], {}, self._secret_context("providers", pid, "extra_headers"))
        return {"id": pid, "name": r["name"], "template": r["template"], "kind": kind, "baseUrl": r["base_url"], "apiKey": api_key, "model": r["model"], "timeout": r["timeout"], "proxy": r["proxy"], "defaults": defaults, "extraParams": extra_params, "extraHeaders": extra_headers, "connected": bool(r["connected"]), "createdAt": r["created_at"], "updatedAt": r["updated_at"]}

    # ---------------- presets ----------------

    # ---------------- settings / bootstrap ----------------
    @staticmethod
    def _read_settings(conn) -> dict:
        row = conn.execute("SELECT data_json FROM settings WHERE id=1").fetchone()
        data = default_settings()
        if row:
            loaded = _loads(row["data_json"], {})
            if isinstance(loaded, dict):
                for key, val in loaded.items():
                    if isinstance(val, dict) and isinstance(data.get(key), dict):
                        merged = dict(data[key])
                        merged.update(val)
                        data[key] = merged
                    else:
                        data[key] = val
        return data

    @staticmethod
    def _write_settings(conn, data: dict):
        conn.execute(
            "INSERT INTO settings(id,data_json) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET data_json=excluded.data_json",
            (jdumps(data),),
        )

    @staticmethod
    def _merge_settings(data: dict, patch: dict) -> dict:
        for key, val in (patch or {}).items():
            if isinstance(val, dict) and isinstance(data.get(key), dict):
                merged = dict(data[key])
                merged.update(val)
                data[key] = merged
            else:
                data[key] = val
        return data

    def get_settings(self) -> dict:
        with self.db() as conn:
            return self._read_settings(conn)

    def save_settings(self, patch: dict) -> dict:
        if not isinstance(patch, dict):
            raise ValueError("settings patch must be an object")
        with self.db() as conn:
            with transaction(conn):
                current = self._merge_settings(self._read_settings(conn), patch)
                self._write_settings(conn, current)
        return current

    def bootstrap(self) -> dict:
        with self.db() as conn:
            providers = self.list_providers()
            return {
                "settings": self.get_settings(),
                "characters": self.list_characters(),
                "books": self.list_books(),
                "presets": self.list_presets(),
                "configs": self.list_configs(),
                "memory": self.list_memory_sources(),
                "sessions": self.list_sessions(),
                "providers": providers,
                "importLog": self.recent_imports(),
                "stats": self.stats(),
            }

    # ---------------- progressive lite bootstrap ----------------
    # The lite snapshot is deliberately a closed contract:
    #   {lite, settings, providers, configs, characters, presets, sessions, stats, deferred}
    # (the HTTP layer adds version/authRequired). books, memory, importLog and full character
    # payloads are intentionally absent and are loaded later through their resource endpoints.

    @staticmethod
    def _char_lite_from_row(row) -> dict:
        raw_source = _loads(row["source_json"], {})
        source = {}
        if isinstance(raw_source, dict):
            for key in _LITE_SOURCE_KEYS:
                value = raw_source.get(key)
                if isinstance(value, str) and value:
                    source[key] = _lite_text(value, _LITE_META_LIMIT)
        avatar = str(row["avatar"] or "")
        if len(avatar) > _LITE_AVATAR_LIMIT:
            # Oversized inline avatars remain available on the full character endpoints.
            avatar = ""
        return {
            "id": row["id"],
            "name": _lite_text(row["name"], _LITE_META_LIMIT),
            "avatar": avatar,
            "glyph": _lite_text(row["glyph"], 16),
            "tone": _lite_text(row["tone"], 32),
            "source": source,
            "version": _lite_text(row["version"], _LITE_META_LIMIT),
            "author": _lite_text(row["author"], _LITE_META_LIMIT),
            "description": _lite_text(row["description"], _LITE_DESCRIPTION_LIMIT),
        }

    def list_characters_lite(self) -> list[dict]:
        """Catalog summary only; never selects extensions_json, raw_json or long greeting/reply columns."""
        with self.db() as conn:
            rows = conn.execute(
                "SELECT id,name,author,version,description,avatar,glyph,tone,source_json FROM characters "
                "ORDER BY favorite DESC, updated_at DESC, name COLLATE NOCASE"
            ).fetchall()
            return [self._char_lite_from_row(r) for r in rows]

    def list_presets_lite(self) -> list[dict]:
        """Preset metadata and params without the (potentially huge) prompt stack."""
        with self.db() as conn:
            rows = conn.execute("SELECT * FROM presets ORDER BY is_default DESC, updated_at DESC, name").fetchall()
            counts = {r["preset_id"]: int(r["n"]) for r in conn.execute("SELECT preset_id, COUNT(*) AS n FROM prompts GROUP BY preset_id").fetchall()}
            out = []
            for r in rows:
                item = self._preset_from_row(conn, r, with_prompts=False)
                item["promptCount"] = counts.get(r["id"], 0)
                out.append(item)
            return out

    @staticmethod
    def _session_lite_from_row(row, message_count: int) -> dict:
        # appearance is omitted: uploaded conversation backgrounds can be large data URLs.
        return {
            "id": row["id"], "charId": row["character_id"],
            "title": _lite_text(row["title"], _LITE_SESSION_TITLE_LIMIT),
            "preview": _lite_text(row["preview"], _LITE_SESSION_PREVIEW_LIMIT),
            "pinned": bool(row["pinned"]), "presetId": row["preset_id"], "configId": row["config_id"],
            "directProviderId": row["direct_provider_id"], "memorySourceId": row["memory_source_id"],
            "messageCount": int(message_count), "createdAt": row["created_at"], "updatedAt": row["updated_at"],
        }

    def list_sessions_lite(self) -> list[dict]:
        with self.db() as conn:
            rows = conn.execute(
                "SELECT id,character_id,title,preview,pinned,preset_id,config_id,direct_provider_id,memory_source_id,created_at,updated_at "
                "FROM sessions ORDER BY pinned DESC, updated_at DESC"
            ).fetchall()
            counts = {r["session_id"]: int(r["n"]) for r in conn.execute("SELECT session_id, COUNT(*) AS n FROM messages GROUP BY session_id").fetchall()}
            return [self._session_lite_from_row(r, counts.get(r["id"], 0)) for r in rows]

    @staticmethod
    def bootstrap_lite_payload(parts: dict, stats: dict) -> dict:
        return {
            "lite": True,
            "settings": parts["settings"],
            "providers": parts["providers"],
            "configs": parts["configs"],
            "characters": parts["characters"],
            "presets": parts["presets"],
            "sessions": parts["sessions"],
            "stats": stats,
            "deferred": list(LITE_DEFERRED),
        }

    def iter_bootstrap_lite_stages(self):
        """Yield (stage, data, item_count); every stage completes its own short read before yielding.

        Successive stages use separate connections and no enclosing transaction, so a slow or
        large collection never keeps earlier work uncommitted or holds a snapshot open.
        """
        yield "settings", {"settings": self.get_settings()}, 1
        providers = self.list_providers()
        configs = self.list_configs()
        yield "providers_configs", {"providers": providers, "configs": configs}, len(providers) + len(configs)
        characters = self.list_characters_lite()
        yield "characters_lite", {"characters": characters}, len(characters)
        presets = self.list_presets_lite()
        yield "presets", {"presets": presets}, len(presets)
        sessions = self.list_sessions_lite()
        yield "sessions", {"sessions": sessions}, len(sessions)

    def bootstrap_lite(self) -> dict:
        """Startup-essential snapshot for the chat shell; full bootstrap stays unchanged for old clients."""
        parts = {}
        for _stage, data, _items in self.iter_bootstrap_lite_stages():
            parts.update(data)
        return self.bootstrap_lite_payload(parts, self.stats())

    def stats(self) -> dict:
        with self.db() as conn:
            def count(table):
                return conn.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]
            return {"characters": count("characters"), "sessions": count("sessions"), "messages": count("messages"), "books": count("books"), "presets": count("presets"), "memory": count("memory_sources"), "providers": count("providers")}

    # ---------------- characters ----------------
    def _char_from_row(self, conn, row) -> dict:
        book_ids = [r["book_id"] for r in conn.execute("SELECT book_id FROM character_books WHERE character_id=? ORDER BY book_id", (row["id"],))]
        extensions = _loads(row["extensions_json"], {})
        raw_card = _loads(row["raw_json"], {}) if "raw_json" in row.keys() else {}
        raw_inner = raw_card.get("data") if isinstance(raw_card.get("data"), dict) else raw_card
        raw_inner = raw_inner if isinstance(raw_inner, dict) else {}
        raw_ext = raw_inner.get("extensions") if isinstance(raw_inner.get("extensions"), dict) else {}
        group_only = raw_inner.get("group_only_greetings") if "group_only_greetings" in raw_inner else raw_card.get("group_only_greetings")
        group_only = [str(item) for item in group_only if isinstance(item, str) and item.strip()] if isinstance(group_only, list) else []
        nickname = raw_inner.get("nickname") if isinstance(raw_inner.get("nickname"), str) else raw_card.get("nickname")
        talk_raw = raw_ext.get("talkativeness", raw_inner.get("talkativeness", raw_card.get("talkativeness", extensions.get("talkativeness", 0.5))))
        try:
            talkativeness = float(talk_raw)
        except (TypeError, ValueError):
            talkativeness = 0.5
        if not math.isfinite(talkativeness):
            talkativeness = 0.5
        talkativeness = min(1.0, max(0.0, talkativeness))
        return {
            "id": row["id"], "name": row["name"], "author": row["author"], "version": row["version"],
            "description": row["description"], "personality": row["personality"], "scenario": row["scenario"],
            "firstMes": row["first_mes"], "alternateGreetings": _loads(row["alternate_greetings"], []),
            "groupOnlyGreetings": group_only, "talkativeness": talkativeness, "nickname": nickname if isinstance(nickname, str) else "",
            "mesExample": row["mes_example"], "systemPrompt": row["system_prompt"],
            "postHistoryInstructions": row["post_history_instructions"], "creatorNotes": row["creator_notes"],
            "tags": _loads(row["tags"], []), "favorite": bool(row["favorite"]), "avatar": row["avatar"],
            "previewText": row["preview_text"], "glyph": row["glyph"], "tone": row["tone"],
            "replies": _loads(row["replies_json"], []), "bookIds": book_ids, "stageActor": bool(row["stage_actor"]),
            "source": _loads(row["source_json"], {}), "extensions": extensions,
            "createdAt": row["created_at"], "updatedAt": row["updated_at"],
        }

    def list_characters(self) -> list[dict]:
        with self.db() as conn:
            rows = conn.execute("SELECT * FROM characters ORDER BY favorite DESC, updated_at DESC, name COLLATE NOCASE").fetchall()
            return [self._char_from_row(conn, r) for r in rows]

    def get_character(self, cid: str) -> dict | None:
        with self.db() as conn:
            row = conn.execute("SELECT * FROM characters WHERE id=?", (cid,)).fetchone()
            return self._char_from_row(conn, row) if row else None

    @staticmethod
    def _char_values(data: dict) -> dict:
        mapping = {
            "name": ("name", ""), "author": ("author", ""), "version": ("version", ""),
            "description": ("description", ""), "personality": ("personality", ""), "scenario": ("scenario", ""),
            "firstMes": ("first_mes", "first_mes"), "mesExample": ("mes_example", "mes_example"),
            "systemPrompt": ("system_prompt", "system_prompt"),
            "postHistoryInstructions": ("post_history_instructions", "post_history_instructions"),
            "creatorNotes": ("creator_notes", "creator_notes"),
        }
        out = {}
        for key, (col, oldkey) in mapping.items():
            if key in data or oldkey in data:
                out[col] = str(data.get(key, data.get(oldkey, "")) or "")
        if "alternateGreetings" in data or "greetings" in data:
            legacy_key = "greetings" in data and "alternateGreetings" not in data
            val = data.get("greetings") if legacy_key else data.get("alternateGreetings")
            if isinstance(val, str):
                val = [val]
            val = [str(x) for x in val if x is not None] if isinstance(val, list) else []
            # legacy greetings array includes the first message
            if legacy_key and "firstMes" not in data and "first_mes" not in data:
                out["first_mes"] = val[0] if val else ""
                val = val[1:]
            out["alternate_greetings"] = jdumps(val)
        if "tags" in data:
            out["tags"] = jdumps(_str_items(data.get("tags")))
        if "replies" in data:
            val = data.get("replies")
            out["replies_json"] = jdumps([str(x) for x in val] if isinstance(val, list) else ([str(val)] if val else []))
        if "source" in data:
            out["source_json"] = jdumps(data.get("source") if isinstance(data.get("source"), dict) else {})
        if "extensions" in data:
            out["extensions_json"] = jdumps(data.get("extensions") if isinstance(data.get("extensions"), dict) else {})
        if "favorite" in data:
            out["favorite"] = 1 if _truthy(data["favorite"]) else 0
        if "stageActor" in data:
            out["stage_actor"] = 1 if _truthy(data["stageActor"]) else 0
        if "avatar" in data:
            out["avatar"] = str(data.get("avatar") or "")
        if "previewText" in data:
            out["preview_text"] = str(data.get("previewText") or "")
        if "preview_text" in data:
            out["preview_text"] = str(data.get("preview_text") or "")
        if "glyph" in data:
            out["glyph"] = str(data.get("glyph") or "角")[:1] or "角"
        if "tone" in data:
            out["tone"] = str(data.get("tone") or "paper")
        return out

    @staticmethod
    def _link_books(conn, cid: str, book_ids) -> None:
        for bid in book_ids or []:
            bid = str(bid or "")
            if not bid:
                continue
            if conn.execute("SELECT 1 FROM books WHERE id=?", (bid,)).fetchone():
                conn.execute("INSERT OR IGNORE INTO character_books(character_id,book_id) VALUES(?,?)", (cid, bid))

    def _insert_character_row(self, conn, data: dict) -> str:
        now = now_iso()
        cid = str(data.get("id") or new_id("char"))
        vals = self._char_values(data)
        vals.setdefault("name", "未命名角色")
        vals.setdefault("glyph", (vals["name"][:1] or "角"))
        if "description" in vals and "preview_text" not in vals:
            vals["preview_text"] = vals["description"].replace("\n", " ")[:420]
        if not vals.get("first_mes") and vals.get("alternate_greetings") and "greetings" not in data and "firstMes" not in data and "first_mes" not in data:
            greetings = _loads(vals["alternate_greetings"], [])
            if isinstance(greetings, list) and greetings:
                vals["first_mes"] = str(greetings[0])
                vals["alternate_greetings"] = jdumps(greetings[1:])
                if "preview_text" not in vals:
                    vals["preview_text"] = vals["first_mes"].replace("\n", " ")[:420]
        vals.setdefault("first_mes", "")
        cols = list(vals.keys()) + ["id", "created_at", "updated_at"]
        args = list(vals.values()) + [cid, now, now]
        conn.execute(f"INSERT INTO characters({','.join(cols)}) VALUES({','.join('?' for _ in cols)})", args)
        self._link_books(conn, cid, data.get("bookIds"))
        # rollback for delete_character: reclaim book ownership that was released to global scope
        for bid in data.get("_linkedBookIds") or []:
            conn.execute(
                "UPDATE books SET linked_char_id=?, scope_key='character', updated_at=? WHERE id=? AND linked_char_id IS NULL AND scope_key='global'",
                (cid, now, str(bid)),
            )
        return cid

    def create_character(self, data: dict) -> dict:
        if not isinstance(data, dict):
            raise ValueError("character payload must be an object")
        cid = str(data.get("id") or new_id("char"))
        with self.db() as conn:
            if conn.execute("SELECT 1 FROM characters WHERE id=?", (cid,)).fetchone():
                raise ValueError("character already exists")
            with transaction(conn):
                self._insert_character_row(conn, dict(data, id=cid))
            row = conn.execute("SELECT * FROM characters WHERE id=?", (cid,)).fetchone()
            return self._char_from_row(conn, row)

    def _memory_snapshot(self, conn, row) -> dict:
        out = self._memory_summary(conn, row)
        out["content"] = row["content"]
        out["chunks"] = [{"id": c["id"], "no": c["no"], "indexed": bool(c["indexed"]), "content": c["content"]} for c in conn.execute("SELECT * FROM memory_chunks WHERE source_id=? ORDER BY no, rowid", (row["id"],)).fetchall()]
        return out

    def _restore_memory_snapshot(self, conn, snap: dict, default_session: str | None = None, default_char: str | None = None) -> str | None:
        if not isinstance(snap, dict):
            return None
        src_id = str(snap.get("id") or "")
        if src_id and conn.execute("SELECT 1 FROM memory_sources WHERE id=?", (src_id,)).fetchone():
            return src_id
        if not src_id:
            src_id = new_id("src")
        chunks = [c for c in (snap.get("chunks") or []) if isinstance(c, dict)]
        content = str(snap.get("content") or "\n\n".join(str(c.get("content") or "") for c in chunks))
        scope_key = str(snap.get("scopeKey") or ("chat" if default_session else "global"))
        char_id = snap.get("characterId")
        session_id = snap.get("sessionId")
        if scope_key == "chat":
            session_id = session_id or default_session
            char_id = char_id or default_char
        elif scope_key == "character":
            char_id = char_id or default_char
        now = now_iso()
        conn.execute(
            "INSERT INTO memory_sources(id,name,type,scope_key,character_id,session_id,status,progress,raw_file_id,content,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
            (src_id, str(snap.get("name") or "导入资料"), str(snap.get("type") or "笔记"), scope_key, char_id, session_id, str(snap.get("status") or "已索引"), _to_int(snap.get("progress", 100), 100), snap.get("rawFileId"), content, str(snap.get("createdAt") or now), str(snap.get("updatedAt") or now)),
        )
        if not chunks and content.strip():
            chunks = [{"no": i + 1, "indexed": True, "content": piece} for i, piece in enumerate(_chunk_text(content))]
        for i, c in enumerate(chunks):
            cid = str(c.get("id") or "")
            if not cid or conn.execute("SELECT 1 FROM memory_chunks WHERE id=?", (cid,)).fetchone():
                cid = new_id("chunk")
            conn.execute("INSERT INTO memory_chunks(id,source_id,no,content,indexed) VALUES(?,?,?,?,?)", (cid, src_id, _to_int(c.get("no"), i + 1) or (i + 1), str(c.get("content") or ""), 1 if c.get("indexed", True) else 0))
        return src_id

    def _restore_session_snapshot(self, conn, snap: dict, default_char: str | None = None) -> bool:
        sid = str(snap.get("id") or "")
        if not sid:
            raise ValueError("session snapshot requires id")
        raw_cid = snap.get("charId") or snap.get("characterId")
        explicit_blank = "charId" in snap or "characterId" in snap
        cid = str(raw_cid) if raw_cid else (None if explicit_blank else (str(default_char) if default_char else None))
        if cid and not conn.execute("SELECT 1 FROM characters WHERE id=?", (cid,)).fetchone():
            raise KeyError("character not found")
        if conn.execute("SELECT 1 FROM sessions WHERE id=?", (sid,)).fetchone():
            return False
        now = now_iso()
        preset_link = snap.get("presetId")
        if preset_link and not conn.execute("SELECT 1 FROM presets WHERE id=?", (preset_link,)).fetchone():
            preset_link = None
        appearance = snap.get("appearance")
        created = str(snap.get("createdAt") or now)
        updated = str(snap.get("updatedAt") or created)
        config_link = snap.get("configId")
        if config_link and not conn.execute("SELECT 1 FROM configs WHERE id=?", (config_link,)).fetchone():
            config_link = None
        direct_link = snap.get("directProviderId")
        if direct_link:
            direct_row = conn.execute("SELECT kind FROM providers WHERE id=?", (direct_link,)).fetchone()
            if not direct_row or (direct_row["kind"] or "chat") != "chat":
                direct_link = None
        if config_link:
            direct_link = None
        conn.execute(
            "INSERT INTO sessions(id,character_id,title,title_locked,preview,pinned,preset_id,config_id,direct_provider_id,appearance_json,memory_source_id,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (sid, cid, str(snap.get("title") or ("空白对话" if cid is None else "新会话")), 1 if cid is None or snap.get("titleLocked") else 0, str(snap.get("preview") or ""), 1 if _truthy(snap.get("pinned")) else 0, preset_link, config_link or None, direct_link or None, jdumps(appearance) if isinstance(appearance, dict) and appearance else None, None, created, updated),
        )
        for m in snap.get("memorySources") or []:
            if isinstance(m, dict):
                self._restore_memory_snapshot(conn, m, default_session=sid, default_char=cid)
        mem_link = snap.get("memorySourceId")
        if mem_link and not conn.execute("SELECT 1 FROM memory_sources WHERE id=?", (mem_link,)).fetchone():
            mem_link = None
        seen_seq: set[int] = set()
        seen_ids: set[str] = set()
        for m in snap.get("messages") or []:
            if not isinstance(m, dict):
                continue
            seq = _to_int(m.get("sequence"), 0)
            if seq < 1 or seq in seen_seq:
                continue
            mid = str(m.get("id") or "") or new_id("m")
            if mid in seen_ids:
                continue
            seen_seq.add(seq)
            seen_ids.add(mid)
            role = str(m.get("role") or "assistant")
            if role not in ROLE_VALUES:
                role = "assistant"
            cands = _normalize_candidates(m.get("candidates"), m.get("content") or "")
            active = max(0, min(_to_int(m.get("activeSwipe", m.get("active_swipe", 0)), 0), len(cands) - 1))
            usage = m.get("usage")
            meta = m.get("meta") if isinstance(m.get("meta"), dict) else {}
            msg_created = str(m.get("createdAt") or m.get("created_at") or now)
            msg_updated = str(m.get("updatedAt") or msg_created)
            conn.execute(
                "INSERT OR IGNORE INTO messages(session_id,sequence,id,role,candidates_json,active_swipe,included,usage_json,stopped,meta_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
                (sid, seq, mid, role, jdumps(cands), active, 1 if m.get("included", True) else 0, jdumps(usage) if usage else None, 1 if m.get("stopped") else 0, jdumps(meta), msg_created, msg_updated),
            )
        for sm in snap.get("summaries") or []:
            if not isinstance(sm, dict):
                continue
            smid = str(sm.get("id") or "")
            if not smid or conn.execute("SELECT 1 FROM session_summaries WHERE id=?", (smid,)).fetchone():
                smid = new_id("sum")
            conn.execute("INSERT OR IGNORE INTO session_summaries(id,session_id,content,covered_through,created_at) VALUES(?,?,?,?,?)", (smid, sid, str(sm.get("content") or ""), _to_int(sm.get("coveredThrough", sm.get("covered_through", 0)), 0), str(sm.get("createdAt") or now)))
        conn.execute("UPDATE sessions SET memory_source_id=? WHERE id=?", (mem_link, sid))
        return True

    def restore_session(self, snapshot: dict) -> dict:
        if not isinstance(snapshot, dict) or not snapshot.get("id"):
            raise ValueError("session snapshot with id is required")
        sid = str(snapshot["id"])
        with self.db() as conn:
            with transaction(conn):
                if not conn.execute("SELECT 1 FROM sessions WHERE id=?", (sid,)).fetchone():
                    self._restore_session_snapshot(conn, snapshot)
            row = conn.execute("SELECT * FROM sessions WHERE id=?", (sid,)).fetchone()
            return self._session_from_row(conn, row)

    def restore_character(self, snapshot: dict) -> dict:
        if not isinstance(snapshot, dict) or not snapshot.get("id"):
            raise ValueError("character snapshot with id is required")
        cid = str(snapshot["id"])
        with self.db() as conn:
            with transaction(conn):
                if not conn.execute("SELECT 1 FROM characters WHERE id=?", (cid,)).fetchone():
                    self._insert_character_row(conn, dict(snapshot, id=cid))
                for s in snapshot.get("sessions") or []:
                    if not isinstance(s, dict):
                        continue
                    ss = dict(s)
                    if not ss.get("id"):
                        continue
                    if conn.execute("SELECT 1 FROM sessions WHERE id=?", (str(ss["id"]),)).fetchone():
                        continue
                    ss["charId"] = ss.get("charId") or cid
                    self._restore_session_snapshot(conn, ss, default_char=cid)
                for m in snapshot.get("memorySources") or []:
                    if isinstance(m, dict):
                        self._restore_memory_snapshot(conn, m, default_char=cid)
            row = conn.execute("SELECT * FROM characters WHERE id=?", (cid,)).fetchone()
            return self._char_from_row(conn, row)

    def update_character(self, cid: str, data: dict) -> dict | None:
        if not isinstance(data, dict):
            raise ValueError("character patch must be an object")
        vals = self._char_values(data)
        if "description" in vals and "previewText" not in data and "preview_text" not in data:
            vals["preview_text"] = vals["description"].replace("\n", " ")[:420]
        if "name" in vals and "glyph" not in vals:
            vals["glyph"] = vals["name"][:1] or "角"
        now = now_iso()
        vals["updated_at"] = now
        with self.db() as conn:
            if not conn.execute("SELECT 1 FROM characters WHERE id=?", (cid,)).fetchone():
                return None
            with transaction(conn):
                sets = ",".join(f"{k}=?" for k in vals)
                conn.execute(f"UPDATE characters SET {sets} WHERE id=?", [*vals.values(), cid])
                if "bookIds" in data:
                    conn.execute("DELETE FROM character_books WHERE character_id=?", (cid,))
                    self._link_books(conn, cid, data.get("bookIds"))
            row = conn.execute("SELECT * FROM characters WHERE id=?", (cid,)).fetchone()
            return self._char_from_row(conn, row) if row else None

    def _session_snapshot(self, conn, row) -> dict:
        snap = self._session_from_row(conn, row)
        snap["messages"] = [self._message_from_row(r) for r in conn.execute("SELECT * FROM messages WHERE session_id=? ORDER BY sequence", (row["id"],)).fetchall()]
        snap["memorySources"] = [self._memory_snapshot(conn, s) for s in conn.execute("SELECT * FROM memory_sources WHERE scope_key='chat' AND session_id=? ORDER BY created_at, id", (row["id"],)).fetchall()]
        snap["summaries"] = [{"id": s["id"], "content": s["content"], "coveredThrough": s["covered_through"], "createdAt": s["created_at"]} for s in conn.execute("SELECT * FROM session_summaries WHERE session_id=? ORDER BY covered_through, created_at", (row["id"],)).fetchall()]
        return snap

    def delete_character(self, cid: str) -> dict | None:
        with self.db() as conn:
            row = conn.execute("SELECT * FROM characters WHERE id=?", (cid,)).fetchone()
            if not row:
                return None
            snapshot = self._char_from_row(conn, row)
            now = now_iso()
            session_rows = conn.execute("SELECT * FROM sessions WHERE character_id=? ORDER BY created_at, id", (cid,)).fetchall()
            char_memory_rows = conn.execute("SELECT * FROM memory_sources WHERE scope_key='character' AND character_id=? ORDER BY created_at, id", (cid,)).fetchall()
            with transaction(conn):
                session_ids = [r["id"] for r in session_rows]
                session_snaps = [self._session_snapshot(conn, r) for r in session_rows]
                memory_snaps = [self._memory_snapshot(conn, m) for m in char_memory_rows]
                for sid in session_ids:
                    conn.execute("DELETE FROM memory_sources WHERE scope_key='chat' AND session_id=?", (sid,))
                conn.execute("DELETE FROM memory_sources WHERE scope_key='character' AND character_id=?", (cid,))
                linked_ids = [r["id"] for r in conn.execute("SELECT id FROM books WHERE linked_char_id=?", (cid,))]
                for bid in linked_ids:
                    other = conn.execute(
                        "SELECT character_id FROM character_books WHERE book_id=? AND character_id<>? ORDER BY character_id LIMIT 1",
                        (bid, cid),
                    ).fetchone()
                    if other:
                        conn.execute("UPDATE books SET linked_char_id=?, scope_key='character', updated_at=? WHERE id=?", (other["character_id"], now, bid))
                    else:
                        conn.execute("UPDATE books SET linked_char_id=NULL, scope_key='global', updated_at=? WHERE id=?", (now, bid))
                conn.execute("DELETE FROM characters WHERE id=?", (cid,))
                settings = self._read_settings(conn)
                if settings.get("characters", {}).get("selectedId") == cid:
                    settings.setdefault("characters", {})["selectedId"] = None
                    self._write_settings(conn, settings)
            snapshot["deletedSessionIds"] = session_ids
            snapshot["_linkedBookIds"] = linked_ids
            snapshot["sessions"] = session_snaps
            snapshot["memorySources"] = memory_snaps
            return snapshot

    # ---------------- books / entries ----------------
    @staticmethod
    def _entry_from_row(r) -> dict:
        entity_kind = normalize_entity_kind(r["entity_kind"]) if "entity_kind" in r.keys() else ""
        return {"id": r["id"], "title": r["title"], "enabled": bool(r["enabled"]), "strategy": r["strategy"], "keywords": _loads(r["keywords_json"], []), "content": r["content"], "position": r["position"], "probability": r["probability"], "order": r["idx"], "entityKind": entity_kind or "auto", "isCharacter": classify_world_entry(r["title"], r["content"], entity_kind)}

    def _book_entries(self, conn, book_id: str) -> list[dict]:
        rows = conn.execute("SELECT * FROM world_entries WHERE book_id=? ORDER BY idx, rowid", (book_id,)).fetchall()
        return [self._entry_from_row(r) for r in rows]

    def _book_from_row(self, conn, row) -> dict:
        return {"id": row["id"], "name": row["name"], "scopeKey": row["scope_key"], "linkedCharId": row["linked_char_id"], "updatedAt": row["updated_at"], "entries": self._book_entries(conn, row["id"])}

    def list_books(self) -> list[dict]:
        with self.db() as conn:
            return [self._book_from_row(conn, r) for r in conn.execute("SELECT * FROM books ORDER BY updated_at DESC, name").fetchall()]

    def get_book(self, bid: str) -> dict | None:
        with self.db() as conn:
            row = conn.execute("SELECT * FROM books WHERE id=?", (bid,)).fetchone()
            return self._book_from_row(conn, row) if row else None

    def create_book(self, data: dict) -> dict:
        if not isinstance(data, dict):
            raise ValueError("book payload must be an object")
        bid = str(data.get("id") or new_id("book"))
        now = now_iso()
        linked = data.get("linkedCharId") or None
        scope_key = str(data.get("scopeKey") or ("character" if linked else "global"))
        with self.db() as conn:
            if conn.execute("SELECT 1 FROM books WHERE id=?", (bid,)).fetchone():
                raise ValueError("book already exists")
            with transaction(conn):
                conn.execute("INSERT INTO books(id,name,scope_key,linked_char_id,created_at,updated_at) VALUES(?,?,?,?,?,?)", (bid, str(data.get("name") or "新世界书"), scope_key, linked, now, now))
                for e in data.get("entries") or []:
                    if isinstance(e, dict):
                        self._insert_entry(conn, bid, e, e.get("order"))
                if linked and conn.execute("SELECT 1 FROM characters WHERE id=?", (linked,)).fetchone():
                    conn.execute("INSERT OR IGNORE INTO character_books(character_id,book_id) VALUES(?,?)", (linked, bid))
            return self._book_from_row(conn, conn.execute("SELECT * FROM books WHERE id=?", (bid,)).fetchone())

    def update_book(self, bid: str, data: dict) -> dict | None:
        if not isinstance(data, dict):
            raise ValueError("book patch must be an object")
        now = now_iso()
        with self.db() as conn:
            old_row = conn.execute("SELECT * FROM books WHERE id=?", (bid,)).fetchone()
            if not old_row:
                return None
            old_linked = old_row["linked_char_id"]
            old_scope = old_row["scope_key"]
            requested_scope = str(data["scopeKey"]) if "scopeKey" in data else old_scope
            requested_linked = (data.get("linkedCharId") or None) if "linkedCharId" in data else old_linked
            if "linkedCharId" not in data and requested_scope == "global":
                requested_linked = None
            elif "linkedCharId" in data and requested_linked and "scopeKey" not in data and old_scope == "global":
                requested_scope = "character"
            elif "linkedCharId" in data and requested_linked and "scopeKey" in data and requested_scope == "global":
                requested_scope = "character"
            elif "linkedCharId" in data and not requested_linked and "scopeKey" not in data:
                requested_scope = "global"
            sets = ["updated_at=?", "scope_key=?", "linked_char_id=?"]
            args = [now, requested_scope, requested_linked]
            if "name" in data:
                sets.append("name=?")
                args.append(str(data.get("name") or old_row["name"]))
            with transaction(conn):
                conn.execute(f"UPDATE books SET {','.join(sets)} WHERE id=?", [*args, bid])
                if requested_linked != old_linked:
                    if old_linked:
                        conn.execute("DELETE FROM character_books WHERE book_id=? AND character_id=?", (bid, old_linked))
                    if requested_linked:
                        conn.execute("INSERT OR IGNORE INTO character_books(character_id,book_id) SELECT ?,? WHERE EXISTS(SELECT 1 FROM characters WHERE id=?)", (requested_linked, bid, requested_linked))
                if "entries" in data and isinstance(data["entries"], list):
                    conn.execute("DELETE FROM world_entries WHERE book_id=?", (bid,))
                    for i, e in enumerate(data["entries"]):
                        if isinstance(e, dict):
                            self._insert_entry(conn, bid, e, e.get("order", i))
            row = conn.execute("SELECT * FROM books WHERE id=?", (bid,)).fetchone()
            return self._book_from_row(conn, row) if row else None

    def delete_book(self, bid: str) -> dict | None:
        with self.db() as conn:
            row = conn.execute("SELECT * FROM books WHERE id=?", (bid,)).fetchone()
            if not row:
                return None
            snapshot = self._book_from_row(conn, row)
            with transaction(conn):
                conn.execute("DELETE FROM books WHERE id=?", (bid,))
                settings = self._read_settings(conn)
                if settings.get("worldbooks", {}).get("selectedBookId") == bid:
                    settings.setdefault("worldbooks", {})["selectedBookId"] = None
                    self._write_settings(conn, settings)
            return snapshot

    def _insert_entry(self, conn, book_id: str, data: dict, idx=None) -> str:
        eid = str(data.get("id") or "")
        if not eid or conn.execute("SELECT 1 FROM world_entries WHERE id=?", (eid,)).fetchone():
            eid = new_id("entry")
        now = now_iso()
        if idx is None:
            idx = conn.execute("SELECT COALESCE(MAX(idx),-1)+1 AS n FROM world_entries WHERE book_id=?", (book_id,)).fetchone()["n"]
        else:
            idx = _to_int(idx, 0)
        prob = data.get("probability", 100)
        prob = 100 if prob in (None, "") else max(0, min(100, _to_int(prob, 100)))
        raw = world_entry_raw(data)
        conn.execute("INSERT INTO world_entries(id,book_id,title,enabled,strategy,keywords_json,content,position,probability,entity_kind,idx,created_at,updated_at,raw_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)", (eid, book_id, str(data.get("title") or "新条目"), 1 if data.get("enabled", True) else 0, str(data.get("strategy") or "关键词"), jdumps(_str_items(data.get("keywords"))), str(data.get("content") or ""), str(data.get("position") or "角色定义后"), prob, normalize_entity_kind(data.get("entityKind")), idx, now, now, jdumps(raw)))
        return eid

    def create_entry(self, book_id: str, data: dict) -> dict:
        if not isinstance(data, dict):
            raise ValueError("entry payload must be an object")
        with self.db() as conn:
            with transaction(conn):
                if not conn.execute("SELECT 1 FROM books WHERE id=?", (book_id,)).fetchone():
                    raise KeyError("book not found")
                eid = self._insert_entry(conn, book_id, data)
                conn.execute("UPDATE books SET updated_at=? WHERE id=?", (now_iso(), book_id))
            return next(e for e in self._book_entries(conn, book_id) if e["id"] == eid)

    def update_entry(self, eid: str, data: dict) -> dict | None:
        if not isinstance(data, dict):
            raise ValueError("entry patch must be an object")
        fields = {"title": "title", "enabled": "enabled", "strategy": "strategy", "content": "content", "position": "position", "probability": "probability", "order": "idx", "keywords": "keywords_json", "entityKind": "entity_kind"}
        sets, args = [], []
        for key, col in fields.items():
            if key in data:
                val = data[key]
                if key == "enabled":
                    val = 1 if val else 0
                elif key == "keywords":
                    val = jdumps(_str_items(val))
                elif key == "entityKind":
                    val = normalize_entity_kind(val)
                elif key in ("probability", "order"):
                    val = _to_int(val, 0)
                sets.append(f"{col}=?")
                args.append(val)
        sets.append("updated_at=?")
        args.append(now_iso())
        with self.db() as conn:
            row = conn.execute("SELECT * FROM world_entries WHERE id=?", (eid,)).fetchone()
            if not row:
                return None
            old_raw = stored_world_entry_raw(row)
            raw = world_entry_raw(data, old_raw, old_enabled=bool(row["enabled"]))
            sets.append("raw_json=?")
            args.append(jdumps(raw))
            with transaction(conn):
                conn.execute(f"UPDATE world_entries SET {','.join(sets)} WHERE id=?", [*args, eid])
                conn.execute("UPDATE books SET updated_at=? WHERE id=?", (now_iso(), row["book_id"]))
            return next((e for e in self._book_entries(conn, row["book_id"]) if e["id"] == eid), None)

    def delete_entry(self, eid: str) -> dict | None:
        with self.db() as conn:
            row = conn.execute("SELECT * FROM world_entries WHERE id=?", (eid,)).fetchone()
            if not row:
                return None
            entries = self._book_entries(conn, row["book_id"])
            idx = next((i for i, e in enumerate(entries) if e["id"] == eid), None)
            snapshot = dict(entries[idx], _bookId=row["book_id"], _index=idx) if idx is not None else None
            with transaction(conn):
                conn.execute("DELETE FROM world_entries WHERE id=?", (eid,))
                conn.execute("UPDATE books SET updated_at=? WHERE id=?", (now_iso(), row["book_id"]))
            return snapshot

    # ---------------- presets ----------------
    def _prompt_from_row(self, row) -> dict:
        return {"id": row["id"], "name": row["name"], "role": row["role"], "enabled": bool(row["enabled"]), "position": row["position"], "depth": row["depth"], "triggers": _loads(row["triggers_json"], []), "content": row["content"], "special": bool(row["special"]), "marker": bool(row["marker"]), "identifier": row["identifier"], "rawRole": row["raw_role"]}

    def _preset_from_row(self, conn, row, with_prompts=True) -> dict:
        kind = (row["kind"] if "kind" in row.keys() else None) or "chat"
        pid = row["id"]
        params = self._open_json(row["params_json"], {}, self._secret_context("presets", pid, "params"))
        extra_params = self._open_json(row["extra_params_json"], {}, self._secret_context("presets", pid, "extra_params")) if "extra_params_json" in row.keys() else {}
        extra_headers = self._open_json(row["extra_headers_json"], {}, self._secret_context("presets", pid, "extra_headers")) if "extra_headers_json" in row.keys() else {}
        out = {"id": pid, "name": row["name"], "mode": row["mode"], "kind": kind, "isDefault": bool(row["is_default"]) if kind == "chat" else False, "params": params, "extraParams": extra_params, "extraHeaders": extra_headers, "savedAt": row["saved_at"], "dirty": False, "createdAt": row["created_at"], "updatedAt": row["updated_at"]}
        if with_prompts:
            out["prompts"] = [self._prompt_from_row(x) for x in conn.execute("SELECT * FROM prompts WHERE preset_id=? ORDER BY idx, rowid", (row["id"],)).fetchall()]
        return out

    def list_presets(self) -> list[dict]:
        with self.db() as conn:
            rows = conn.execute("SELECT * FROM presets ORDER BY is_default DESC, updated_at DESC, name").fetchall()
            return [self._preset_from_row(conn, r) for r in rows]

    def get_preset(self, pid: str) -> dict | None:
        with self.db() as conn:
            row = conn.execute("SELECT * FROM presets WHERE id=?", (pid,)).fetchone()
            return self._preset_from_row(conn, row) if row else None

    def _insert_prompt(self, conn, preset_id: str, p: dict, idx: int):
        pid = str(p.get("id") or "")
        if not pid or conn.execute("SELECT 1 FROM prompts WHERE id=?", (pid,)).fetchone():
            pid = new_id("prompt")
        now = now_iso()
        depth = p.get("depth")
        depth = _to_int(depth, 0) if depth not in (None, "") else None
        conn.execute(
            "INSERT INTO prompts(id,preset_id,name,role,enabled,position,depth,triggers_json,content,special,marker,identifier,raw_role,idx,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (pid, preset_id, str(p.get("name") or "提示词"), str(p.get("role") or "system"), 1 if p.get("enabled", True) else 0, str(p.get("position") or "相对"), depth, jdumps(_str_items(p.get("triggers"))), str(p.get("content") or ""), 1 if p.get("special") else 0, 1 if p.get("marker") else 0, str(p.get("identifier") or ""), str(p.get("rawRole") or p.get("role") or "system"), idx, now, now),
        )
        return pid

    @staticmethod
    def _normalize_default_preset(conn, prefer_id: str | None = None, exclude_id: str | None = None) -> str | None:
        rows = conn.execute("SELECT id, is_default FROM presets WHERE kind='chat' ORDER BY is_default DESC, updated_at DESC, name COLLATE NOCASE, id").fetchall()
        if not rows:
            return None
        ids = [r["id"] for r in rows]
        candidates = [r for r in rows if r["id"] != exclude_id] or rows
        if prefer_id in ids and prefer_id != exclude_id:
            chosen = prefer_id
        else:
            chosen = next((r["id"] for r in candidates if r["is_default"]), candidates[0]["id"])
        conn.execute("UPDATE presets SET is_default=(id=?)", (chosen,))
        return chosen

    @staticmethod
    def _sync_preset_settings(conn, default_id: str | None, select: str | None = None):
        rows = conn.execute("SELECT id FROM presets WHERE kind='chat' ORDER BY is_default DESC, updated_at DESC, name COLLATE NOCASE, id").fetchall()
        existing = [r["id"] for r in rows]
        settings = Repo._read_settings(conn)
        presets = settings.setdefault("presets", {})
        presets["defaultId"] = default_id if default_id in existing else (existing[0] if existing else None)
        current = presets.get("selectedId")
        if select is not None and select in existing:
            presets["selectedId"] = select
        elif current in existing:
            presets["selectedId"] = current
        else:
            presets["selectedId"] = presets["defaultId"]
        Repo._write_settings(conn, settings)

    def create_preset(self, data: dict) -> dict:
        if not isinstance(data, dict):
            raise ValueError("preset payload must be an object")
        pid = str(data.get("id") or new_id("preset"))
        now = now_iso()
        with self.db() as conn:
            if conn.execute("SELECT 1 FROM presets WHERE id=?", (pid,)).fetchone():
                raise ValueError("preset already exists")
            with transaction(conn):
                kind = mr.normalize_kind(data.get("kind"))
                try:
                    extra_params = mr.normalize_custom_params(data.get("extraParams"), kind, field="preset.extraParams")
                    extra_headers = mr.normalize_headers(data.get("extraHeaders"), field="preset.extraHeaders")
                    preset_params = mr.normalize_preset_params(kind, data.get("params") if isinstance(data.get("params"), dict) else {})
                except ValueError as exc:
                    raise ValueError(str(exc))
                has_default = conn.execute("SELECT 1 FROM presets WHERE is_default=1").fetchone()
                want_default = kind == "chat" and (_truthy(data.get("isDefault")) or not has_default)
                mode = str(data.get("mode") or ("Chat Completion" if kind == "chat" else mr.KIND_LABELS.get(kind, kind)))
                box = self._secrets()
                conn.execute(
                    "INSERT INTO presets(id,name,mode,kind,is_default,params_json,extra_params_json,extra_headers_json,saved_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
                    (pid, str(data.get("name") or "新预设"), mode, kind, 0,
                     self._seal_json(preset_params, self._secret_context("presets", pid, "params"), box),
                     self._seal_json(extra_params, self._secret_context("presets", pid, "extra_params"), box),
                     self._seal_json(extra_headers, self._secret_context("presets", pid, "extra_headers"), box),
                     now, now, now),
                )
                for i, p in enumerate(data.get("prompts") or []):
                    if isinstance(p, dict):
                        self._insert_prompt(conn, pid, p, i)
                default_id = self._normalize_default_preset(conn, pid if want_default else None)
                self._sync_preset_settings(conn, default_id, select=pid if kind == "chat" else None)
            return self._preset_from_row(conn, conn.execute("SELECT * FROM presets WHERE id=?", (pid,)).fetchone())

    def update_preset(self, pid: str, data: dict) -> dict | None:
        if not isinstance(data, dict):
            raise ValueError("preset patch must be an object")
        now = now_iso()
        with self.db() as conn:
            row = conn.execute("SELECT * FROM presets WHERE id=?", (pid,)).fetchone()
            if not row:
                return None
            want_default = _truthy(data.get("isDefault")) if "isDefault" in data else False
            with transaction(conn):
                sets, args = ["updated_at=?", "saved_at=?"], [now, now]
                if "name" in data:
                    sets.append("name=?"); args.append(str(data["name"]))
                if "mode" in data:
                    sets.append("mode=?"); args.append(str(data["mode"]))
                kind = (row["kind"] if "kind" in row.keys() else None) or "chat"
                box = self._secrets()
                if "params" in data:
                    sealed = self._seal_json(mr.normalize_preset_params(kind, data["params"] if isinstance(data["params"], dict) else {}), self._secret_context("presets", pid, "params"), box)
                    sets.append("params_json=?"); args.append(sealed)
                if "extraParams" in data:
                    sealed = self._seal_json(mr.normalize_custom_params(data["extraParams"], kind, field="preset.extraParams"), self._secret_context("presets", pid, "extra_params"), box)
                    sets.append("extra_params_json=?"); args.append(sealed)
                if "extraHeaders" in data:
                    sealed = self._seal_json(mr.normalize_headers(data["extraHeaders"], field="preset.extraHeaders"), self._secret_context("presets", pid, "extra_headers"), box)
                    sets.append("extra_headers_json=?"); args.append(sealed)
                if "isDefault" in data and kind == "chat":
                    sets.append("is_default=?"); args.append(1 if want_default else 0)
                conn.execute(f"UPDATE presets SET {','.join(sets)} WHERE id=?", [*args, pid])
                if isinstance(data.get("prompts"), list):
                    conn.execute("DELETE FROM prompts WHERE preset_id=?", (pid,))
                    for i, p in enumerate(data["prompts"]):
                        if isinstance(p, dict):
                            self._insert_prompt(conn, pid, p, i)
                clearing_default = ("isDefault" in data) and not want_default
                default_id = self._normalize_default_preset(conn, pid if want_default else None, exclude_id=pid if clearing_default else None)
                self._sync_preset_settings(conn, default_id, select=pid if want_default else None)
            return self._preset_from_row(conn, conn.execute("SELECT * FROM presets WHERE id=?", (pid,)).fetchone())

    def set_default_preset(self, pid: str) -> dict:
        with self.db() as conn:
            row = conn.execute("SELECT * FROM presets WHERE id=?", (pid,)).fetchone()
            if not row:
                raise KeyError("preset not found")
            with transaction(conn):
                default_id = self._normalize_default_preset(conn, pid)
                conn.execute("UPDATE presets SET saved_at=?, updated_at=? WHERE id=?", (now_iso(), now_iso(), pid))
                self._sync_preset_settings(conn, default_id, select=pid)
            return self._preset_from_row(conn, conn.execute("SELECT * FROM presets WHERE id=?", (pid,)).fetchone())

    def delete_preset(self, pid: str) -> dict | None:
        with self.db() as conn:
            row = conn.execute("SELECT * FROM presets WHERE id=?", (pid,)).fetchone()
            if not row:
                return None
            snapshot = self._preset_from_row(conn, row)
            removed_configs = [r["id"] for r in conn.execute("SELECT id FROM configs WHERE preset_id=?", (pid,)).fetchall()]
            with transaction(conn):
                conn.execute("UPDATE sessions SET preset_id=NULL WHERE preset_id=?", (pid,))
                conn.execute("DELETE FROM configs WHERE preset_id=?", (pid,))
                conn.execute("DELETE FROM presets WHERE id=?", (pid,))
                default_id = self._normalize_default_preset(conn)
                self._sync_preset_settings(conn, default_id)
                if removed_configs:
                    settings = self._read_settings(conn)
                    stage = settings.get("stage") if isinstance(settings.get("stage"), dict) else None
                    if stage and isinstance(stage.get("roleRoutes"), dict):
                        for role, route in stage["roleRoutes"].items():
                            if isinstance(route, dict) and route.get("configId") in removed_configs:
                                stage["roleRoutes"][role] = {"configId": None}
                        settings["stage"] = stage
                        self._write_settings(conn, settings)
                    remaining = conn.execute("SELECT id, is_default FROM configs ORDER BY is_default DESC, created_at, rowid").fetchall()
                    if remaining and not any(r["is_default"] for r in remaining):
                        conn.execute("UPDATE configs SET is_default=1 WHERE id=?", (remaining[0]["id"],))
                        remaining = conn.execute("SELECT id, is_default FROM configs ORDER BY is_default DESC, created_at, rowid").fetchall()
                    self._sync_config_settings(conn, next((r["id"] for r in remaining if r["is_default"]), remaining[0]["id"] if remaining else None), select=None, active=False)
            return snapshot

    def duplicate_preset(self, pid: str) -> dict:
        original = self.get_preset(pid)
        if not original:
            raise KeyError("preset not found")
        existing = {p["name"] for p in self.list_presets()}
        base = f"{original['name']}（副本）"
        name = base
        n = 2
        while name in existing:
            name = f"{original['name']}（副本 {n}）"
            n += 1
        data = copy.deepcopy(original)
        data["id"] = None
        data["name"] = name
        data["isDefault"] = False
        for p in data.get("prompts", []):
            p["id"] = None
        return self.create_preset(data)

    # ---------------- memory ----------------
    def _memory_summary(self, conn, row) -> dict:
        count = conn.execute("SELECT COUNT(*) FROM memory_chunks WHERE source_id=?", (row["id"],)).fetchone()[0]
        return {"id": row["id"], "name": row["name"], "type": row["type"], "scopeKey": row["scope_key"], "characterId": row["character_id"], "sessionId": row["session_id"], "status": row["status"], "progress": row["progress"], "rawFileId": row["raw_file_id"], "chunkCount": count, "createdAt": row["created_at"], "updatedAt": row["updated_at"]}

    def list_memory_sources(self) -> list[dict]:
        with self.db() as conn:
            return [self._memory_summary(conn, r) for r in conn.execute("SELECT * FROM memory_sources ORDER BY updated_at DESC, created_at DESC").fetchall()]

    def get_memory_source(self, sid: str) -> dict | None:
        with self.db() as conn:
            row = conn.execute("SELECT * FROM memory_sources WHERE id=?", (sid,)).fetchone()
            if not row:
                return None
            out = self._memory_summary(conn, row)
            out["content"] = row["content"]
            out["chunks"] = [{"id": c["id"], "no": c["no"], "indexed": bool(c["indexed"]), "content": c["content"]} for c in conn.execute("SELECT * FROM memory_chunks WHERE source_id=? ORDER BY no, rowid", (sid,)).fetchall()]
            return out

    def create_memory_source(self, data: dict) -> dict:
        if not isinstance(data, dict):
            raise ValueError("memory payload must be an object")
        sid = str(data.get("id") or new_id("src"))
        content = str(data.get("content") or "")
        chunk_ids = data.get("chunkIds") if isinstance(data.get("chunkIds"), list) else []
        explicit_chunks = data.get("chunks") if isinstance(data.get("chunks"), list) else None
        now = now_iso()
        with self.db() as conn:
            if conn.execute("SELECT 1 FROM memory_sources WHERE id=?", (sid,)).fetchone():
                raise ValueError("memory source already exists")
            with transaction(conn):
                conn.execute("INSERT INTO memory_sources(id,name,type,scope_key,character_id,session_id,status,progress,raw_file_id,content,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)", (sid, str(data.get("name") or "未命名资料"), str(data.get("type") or "笔记"), str(data.get("scopeKey") or "global"), data.get("characterId"), data.get("sessionId"), str(data.get("status") or "已索引"), _to_int(data.get("progress", 100), 100), data.get("rawFileId"), content, now, now))
                if explicit_chunks is not None:
                    pieces = [(str(c.get("content") or "")) for c in explicit_chunks if isinstance(c, dict)]
                else:
                    pieces = _chunk_text(content)
                for i, chunk in enumerate(pieces):
                    wanted = str(explicit_chunks[i].get("id") or "") if explicit_chunks is not None and isinstance(explicit_chunks[i], dict) else (str(chunk_ids[i]) if i < len(chunk_ids) and chunk_ids[i] else "")
                    if not wanted or conn.execute("SELECT 1 FROM memory_chunks WHERE id=?", (wanted,)).fetchone():
                        wanted = new_id("chunk")
                    indexed = 1
                    if explicit_chunks is not None and isinstance(explicit_chunks[i], dict) and explicit_chunks[i].get("indexed") is False:
                        indexed = 0
                    conn.execute("INSERT INTO memory_chunks(id,source_id,no,content,indexed) VALUES(?,?,?,?,?)", (wanted, sid, i + 1, chunk, indexed))
                if data.get("sessionId"):
                    conn.execute("UPDATE sessions SET memory_source_id=? WHERE id=? AND memory_source_id IS NULL", (sid, data["sessionId"]))
            return self._memory_summary(conn, conn.execute("SELECT * FROM memory_sources WHERE id=?", (sid,)).fetchone())

    def delete_memory_source(self, sid: str) -> dict | None:
        with self.db() as conn:
            row = conn.execute("SELECT * FROM memory_sources WHERE id=?", (sid,)).fetchone()
            if not row:
                return None
            snapshot = self.get_memory_source(sid)
            with transaction(conn):
                conn.execute("DELETE FROM memory_sources WHERE id=?", (sid,))
                conn.execute("UPDATE sessions SET memory_source_id=NULL WHERE memory_source_id=?", (sid,))
            return snapshot

    def reindex_memory(self) -> dict:
        now = now_iso()
        with self.db() as conn:
            with transaction(conn):
                conn.execute("UPDATE memory_sources SET status='已索引', progress=100, updated_at=?", (now,))
                conn.execute("UPDATE memory_chunks SET indexed=1")
            return {"sources": conn.execute("SELECT COUNT(*) FROM memory_sources").fetchone()[0], "chunks": conn.execute("SELECT COUNT(*) FROM memory_chunks").fetchone()[0]}

    def _search_memory_conn(self, conn, query: str, session_id: str | None, scope, threshold, top_k) -> list[dict]:
        query = str(query or "").strip()
        if not query:
            return []
        if not isinstance(scope, dict):
            scope = {"chat": True}
        try:
            threshold = float(threshold)
        except (TypeError, ValueError):
            threshold = 0.42
        top = _to_int(top_k, 4)
        if top <= 0:
            return []
        session = conn.execute("SELECT * FROM sessions WHERE id=?", (session_id,)).fetchone() if session_id else None
        char_id = session["character_id"] if session else None
        allowed: list[tuple[str, str | None]] = []
        if scope.get("chat") and session_id:
            allowed.append(("chat", session_id))
        if scope.get("character") and char_id:
            allowed.append(("character", char_id))
        if scope.get("global"):
            allowed.append(("global", None))
        if not allowed:
            return []
        terms = _query_terms(query)
        important = _important_chars(query)
        ql = query.lower()
        scored = []
        for scope_key, owner in allowed:
            if scope_key == "chat":
                source_rows = conn.execute("SELECT * FROM memory_sources WHERE scope_key='chat' AND session_id=? AND status='已索引'", (owner,)).fetchall()
            elif scope_key == "character":
                source_rows = conn.execute("SELECT * FROM memory_sources WHERE scope_key='character' AND character_id=? AND status='已索引'", (owner,)).fetchall()
            else:
                source_rows = conn.execute("SELECT * FROM memory_sources WHERE scope_key='global' AND status='已索引'").fetchall()
            for src in source_rows:
                chunks = conn.execute("SELECT * FROM memory_chunks WHERE source_id=? AND indexed=1 ORDER BY no, rowid", (src["id"],)).fetchall()
                for ch in chunks:
                    text = str(ch["content"] or "")
                    low = text.lower()
                    matched = [t for t in terms if t in low]
                    term_ratio = (len(matched) / len(terms)) if terms else 0.0
                    char_hits = sum(1 for c in important if c in low) if important else 0
                    char_ratio = (char_hits / len(important)) if important else 0.0
                    keyword = min(1.0, term_ratio * 0.55 + char_ratio * 0.45)
                    if ql and ql in low:
                        keyword = 1.0
                    keyword = _round2(keyword)
                    h = (_hash_str(ch["id"]) % 100) / 100
                    if keyword == 0:
                        vector = _round2(0.05 + h * 0.08)
                    else:
                        vector = _round2(min(0.98, 0.52 + keyword * 0.42 + h * 0.05))
                    fused = _round2(0.45 * keyword + 0.55 * vector)
                    if fused >= threshold:
                        scored.append({"id": ch["id"], "sourceId": src["id"], "sourceName": src["name"], "scopeKey": src["scope_key"], "no": ch["no"], "content": text, "score": fused, "fused": fused, "keyword": keyword, "vector": vector, "tokens": token_estimate(text)})
        scored.sort(key=lambda x: (-x["score"], x["id"]))
        return scored[:top]

    def search_memory(self, query: str, session_id: str | None, scope, threshold=0.42, top_k=4) -> list[dict]:
        with self.db() as conn:
            return self._search_memory_conn(conn, query, session_id, scope, threshold, top_k)

    # ---------------- sessions / messages ----------------
    def _session_from_row(self, conn, row) -> dict:
        cnt = conn.execute("SELECT COUNT(*) FROM messages WHERE session_id=?", (row["id"],)).fetchone()[0]
        keys = row.keys()
        return {"id": row["id"], "charId": row["character_id"], "title": row["title"], "preview": row["preview"], "pinned": bool(row["pinned"]), "presetId": row["preset_id"], "configId": row["config_id"] if "config_id" in keys else None, "directProviderId": row["direct_provider_id"] if "direct_provider_id" in keys else None, "appearance": _loads(row["appearance_json"], None), "memorySourceId": row["memory_source_id"], "messageCount": cnt, "createdAt": row["created_at"], "updatedAt": row["updated_at"]}

    def list_sessions(self) -> list[dict]:
        with self.db() as conn:
            rows = conn.execute("SELECT * FROM sessions ORDER BY pinned DESC, updated_at DESC").fetchall()
            return [self._session_from_row(conn, r) for r in rows]

    def get_session(self, sid: str) -> dict | None:
        with self.db() as conn:
            row = conn.execute("SELECT * FROM sessions WHERE id=?", (sid,)).fetchone()
            return self._session_from_row(conn, row) if row else None

    def create_session(self, data: dict) -> dict:
        if not isinstance(data, dict):
            raise ValueError("session payload must be an object")
        cid = data.get("charId") or None
        config_id = data.get("configId") or None
        direct_provider_id = data.get("directProviderId") or None
        if config_id and direct_provider_id:
            raise ValueError("会话只能选择「使用配置」或「直接使用对话模型」其中一种来源")
        now = now_iso()
        sid = str(data.get("id") or new_id("conv"))
        with self.db() as conn:
            character = conn.execute("SELECT name FROM characters WHERE id=?", (cid,)).fetchone() if cid else None
            if cid and not character:
                raise KeyError("character not found")
            requested_title = str(data.get("title") or "").strip()
            auto_title = requested_title in ("", "新会话") or (character is not None and requested_title == str(character["name"] or "").strip())
            if cid is None:
                title = requested_title if requested_title and requested_title != "新会话" else "空白对话"
            else:
                title = (str(character["name"] or "").strip() or "未命名角色") if auto_title else requested_title
            if conn.execute("SELECT 1 FROM sessions WHERE id=?", (sid,)).fetchone():
                raise ValueError("session already exists")
            with transaction(conn):
                preset_id = data.get("presetId")
                if config_id:
                    cfg = conn.execute("SELECT * FROM configs WHERE id=?", (config_id,)).fetchone()
                    if not cfg:
                        raise ValueError("所选配置不存在")
                    pg = conn.execute("SELECT kind FROM providers WHERE id=?", (cfg["model_id"],)).fetchone()
                    pgg = conn.execute("SELECT kind FROM presets WHERE id=?", (cfg["preset_id"],)).fetchone()
                    if not pg or not pgg or pg["kind"] != "chat" or pgg["kind"] != "chat":
                        raise ValueError("经典对话只能选择由「对话」模型与「对话」预设组成的配置")
                    preset_id = cfg["preset_id"]
                elif direct_provider_id:
                    pg = conn.execute("SELECT kind, base_url, model FROM providers WHERE id=?", (direct_provider_id,)).fetchone()
                    if not pg or (pg["kind"] or "chat") != "chat":
                        raise ValueError("直接使用模式只能选择对话类型的模型")
                    if not str(pg["base_url"] or "").strip() or not str(pg["model"] or "").strip():
                        raise ValueError("所选对话模型缺少 Base URL 或模型 ID")
                    if preset_id:
                        pgg = conn.execute("SELECT kind FROM presets WHERE id=?", (preset_id,)).fetchone()
                        if not pgg or (pgg["kind"] or "chat") != "chat":
                            raise ValueError("直接模型只能叠加对话类型的预设")
                    else:
                        preset_id = None
                conn.execute("INSERT INTO sessions(id,character_id,title,title_locked,preview,pinned,preset_id,config_id,direct_provider_id,appearance_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)", (sid, cid, title, 1 if cid is None or not auto_title else 0, "", 1 if data.get("pinned") else 0, preset_id, config_id, direct_provider_id, jdumps(data.get("appearance")) if data.get("appearance") else None, now, now))
            return self._session_from_row(conn, conn.execute("SELECT * FROM sessions WHERE id=?", (sid,)).fetchone())

    def update_session(self, sid: str, data: dict) -> dict | None:
        if not isinstance(data, dict):
            raise ValueError("session patch must be an object")
        sets, args = [], []
        config_given = "configId" in data
        direct_given = "directProviderId" in data
        preset_given = "presetId" in data
        if data.get("configId") and data.get("directProviderId"):
            raise ValueError("会话只能选择「使用配置」或「直接使用对话模型」其中一种来源")
        if data.get("configId"):
            cfg = self.get_config(str(data["configId"]))
            if not cfg or not cfg.get("valid"):
                raise ValueError(cfg.get("error") if cfg else "所选配置不存在")
            if cfg.get("kind") != "chat":
                raise ValueError("经典对话只能选择类型为「对话」的配置")
            sets.extend(["config_id=?", "preset_id=?", "direct_provider_id=?"]); args.extend([cfg["id"], cfg["presetId"], None])
        elif direct_given and data.get("directProviderId"):
            provider_id = str(data["directProviderId"])
            provider = next((p for p in self.list_providers() if p.get("id") == provider_id), None)
            if not provider or (provider.get("kind") or "chat") != "chat":
                raise ValueError("直接使用模式只能选择对话类型的模型")
            if not str(provider.get("baseUrl") or "").strip() or not str(provider.get("model") or "").strip():
                raise ValueError("所选对话模型缺少 Base URL 或模型 ID")
            preset_value = data.get("presetId") if preset_given else None
            if preset_value:
                preset = self.get_preset(str(preset_value))
                if not preset or (preset.get("kind") or "chat") != "chat":
                    raise ValueError("直接模型只能叠加对话类型的预设")
            sets.extend(["config_id=?", "direct_provider_id=?", "preset_id=?"]); args.extend([None, provider_id, preset_value or None])
        elif config_given and not data.get("configId") and not direct_given:
            sets.append("config_id=?"); args.append(None)
        elif preset_given:
            if data.get("presetId"):
                preset = self.get_preset(str(data["presetId"]))
                if preset is not None and (preset.get("kind") or "chat") != "chat":
                    raise ValueError("会话只能叠加对话类型的预设")
            sets.append("preset_id=?"); args.append(data.get("presetId") or None)
        fields = {"title": "title", "preview": "preview", "pinned": "pinned", "memorySourceId": "memory_source_id"}
        for k, col in fields.items():
            if k in data:
                v = (1 if data[k] else 0) if k == "pinned" else data[k]
                sets.append(f"{col}=?"); args.append(v)
                if k == "title":
                    sets.append("title_locked=?"); args.append(1)
        if "appearance" in data:
            sets.append("appearance_json=?"); args.append(jdumps(data["appearance"]) if data["appearance"] else None)
        sets.append("updated_at=?"); args.append(now_iso())
        with self.db() as conn:
            if not conn.execute("SELECT 1 FROM sessions WHERE id=?", (sid,)).fetchone():
                return None
            with transaction(conn):
                conn.execute(f"UPDATE sessions SET {','.join(sets)} WHERE id=?", [*args, sid])
            return self._session_from_row(conn, conn.execute("SELECT * FROM sessions WHERE id=?", (sid,)).fetchone())

    def delete_session(self, sid: str) -> dict | None:
        with self.db() as conn:
            row = conn.execute("SELECT * FROM sessions WHERE id=?", (sid,)).fetchone()
            if not row:
                return None
            snapshot = self._session_snapshot(conn, row)
            with transaction(conn):
                conn.execute("DELETE FROM memory_sources WHERE scope_key='chat' AND session_id=?", (sid,))
                conn.execute("DELETE FROM sessions WHERE id=?", (sid,))
            return snapshot

    def _message_from_row(self, row) -> dict:
        return {"id": row["id"], "sequence": row["sequence"], "role": row["role"], "candidates": _normalize_candidates(_loads(row["candidates_json"], [""])), "activeSwipe": max(0, int(row["active_swipe"])), "included": bool(row["included"]), "usage": _loads(row["usage_json"], None), "stopped": bool(row["stopped"]), "meta": _loads(row["meta_json"], {}), "createdAt": row["created_at"], "updatedAt": row["updated_at"]}

    def list_messages(self, sid: str, before: int | None = None, limit: int = 50) -> dict:
        limit = max(1, min(_to_int(limit, 50), 300))
        empty = {"messages": [], "hasMore": False, "total": 0, "oldestSequence": None, "newestSequence": None}
        with self.db() as conn:
            if not conn.execute("SELECT 1 FROM sessions WHERE id=?", (sid,)).fetchone():
                return empty
            if before is not None:
                rows = conn.execute("SELECT * FROM messages WHERE session_id=? AND sequence < ? ORDER BY sequence DESC LIMIT ?", (sid, _to_int(before, 0), limit + 1)).fetchall()
            else:
                rows = conn.execute("SELECT * FROM messages WHERE session_id=? ORDER BY sequence DESC LIMIT ?", (sid, limit + 1)).fetchall()
            has_more = len(rows) > limit
            rows = list(reversed(rows[:limit]))
            total = conn.execute("SELECT COUNT(*) FROM messages WHERE session_id=?", (sid,)).fetchone()[0]
            messages = [self._message_from_row(r) for r in rows]
            return {"messages": messages, "hasMore": has_more, "total": total, "oldestSequence": messages[0]["sequence"] if messages else None, "newestSequence": messages[-1]["sequence"] if messages else None}

    def get_message(self, sid: str, mid: str) -> dict | None:
        with self.db() as conn:
            row = conn.execute("SELECT * FROM messages WHERE session_id=? AND id=?", (sid, mid)).fetchone()
            return self._message_from_row(row) if row else None

    @staticmethod
    def _refresh_preview(conn, sid: str, touch: bool = False):
        latest = conn.execute("SELECT candidates_json, active_swipe FROM messages WHERE session_id=? ORDER BY sequence DESC LIMIT 1", (sid,)).fetchone()
        preview = ""
        if latest:
            cand = _loads(latest["candidates_json"], [""])
            idx = int(latest["active_swipe"])
            preview = _preview_line(str(cand[idx]) if 0 <= idx < len(cand) else "")
        if touch:
            conn.execute("UPDATE sessions SET preview=?, updated_at=? WHERE id=?", (preview, now_iso(), sid))
        else:
            conn.execute("UPDATE sessions SET preview=? WHERE id=?", (preview, sid))

    def create_message(self, sid: str, data: dict) -> dict:
        if not isinstance(data, dict):
            raise ValueError("message payload must be an object")
        now = now_iso()
        raw_cands = data.get("candidates") if ("candidates" in data or "content" in data) else None
        candidates = _normalize_candidates(raw_cands, data.get("content") or "")
        explicit_seq = data.get("sequence")
        if explicit_seq is not None:
            if isinstance(explicit_seq, bool):
                raise ValueError("sequence must be an integer")
            try:
                explicit_seq = int(explicit_seq)
            except (TypeError, ValueError):
                raise ValueError("sequence must be an integer")
            if explicit_seq < 1:
                raise ValueError("sequence must be >= 1")
        mid = str(data.get("id") or "")
        role = data.get("role")
        if role is not None and role not in ROLE_VALUES:
            raise ValueError(f"invalid role: {role}")
        with self.db() as conn:
            session = conn.execute("SELECT * FROM sessions WHERE id=?", (sid,)).fetchone()
            if not session:
                raise KeyError("session not found")
            created_new = False
            appended = False
            with transaction(conn):
                existing = conn.execute("SELECT * FROM messages WHERE session_id=? AND id=?", (sid, mid)).fetchone() if mid else None
                if existing is not None:
                    if explicit_seq is not None and explicit_seq != existing["sequence"]:
                        raise ValueError(f"message id '{mid}' already exists at sequence {existing['sequence']}")
                    seq = existing["sequence"]
                    if "candidates" in data or "content" in data:
                        cands = _normalize_candidates(data.get("candidates"), data.get("content") or "")
                    else:
                        cands = _normalize_candidates(_loads(existing["candidates_json"], [""]))
                    active = max(0, min(_to_int(data.get("activeSwipe", data.get("active_swipe", existing["active_swipe"])), 0), len(cands) - 1))
                    new_role = role or existing["role"]
                    included = 1 if data.get("included", bool(existing["included"])) else 0
                    if "usage" in data:
                        usage_json = jdumps(data["usage"]) if data.get("usage") else None
                    else:
                        usage_json = existing["usage_json"]
                    stopped = 1 if data.get("stopped", bool(existing["stopped"])) else 0
                    if "meta" in data:
                        meta_json = jdumps(data["meta"] if isinstance(data.get("meta"), dict) else {})
                    else:
                        meta_json = existing["meta_json"]
                    created_at = existing["created_at"]
                    conn.execute(
                        "UPDATE messages SET role=?, candidates_json=?, active_swipe=?, included=?, usage_json=?, stopped=?, meta_json=?, updated_at=? WHERE session_id=? AND sequence=?",
                        (new_role, jdumps(cands), active, included, usage_json, stopped, meta_json, now, sid, seq),
                    )
                else:
                    if not mid:
                        mid = new_id("m")
                        while conn.execute("SELECT 1 FROM messages WHERE session_id=? AND id=?", (sid, mid)).fetchone():
                            mid = new_id("m")
                    if explicit_seq is None:
                        seq = conn.execute("SELECT COALESCE(MAX(sequence),0)+1 AS n FROM messages WHERE session_id=?", (sid,)).fetchone()["n"]
                        appended = True
                    else:
                        seq = explicit_seq
                    conflict = conn.execute("SELECT id FROM messages WHERE session_id=? AND sequence=?", (sid, seq)).fetchone()
                    if conflict is not None:
                        raise ValueError(f"sequence {seq} is already used by message '{conflict['id']}'")
                    active = max(0, min(_to_int(data.get("activeSwipe", data.get("active_swipe", 0)), 0), len(candidates) - 1))
                    new_role = role or "assistant"
                    usage_json = jdumps(data["usage"]) if data.get("usage") else None
                    meta_json = jdumps(data["meta"] if isinstance(data.get("meta"), dict) else {})
                    created_at = data.get("createdAt") or data.get("created_at") or now
                    conn.execute(
                        "INSERT INTO messages(session_id,sequence,id,role,candidates_json,active_swipe,included,usage_json,stopped,meta_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
                        (sid, seq, mid, new_role, jdumps(candidates), active, 1 if data.get("included", True) else 0, usage_json, 1 if data.get("stopped") else 0, meta_json, str(created_at), now),
                    )
                    created_new = True
                self._refresh_preview(conn, sid, touch=True)
            row = conn.execute("SELECT * FROM messages WHERE session_id=? AND id=?", (sid, mid)).fetchone()
            return self._message_from_row(row)

    def update_message(self, sid: str, mid: str, data: dict) -> dict | None:
        if not isinstance(data, dict):
            raise ValueError("message patch must be an object")
        with self.db() as conn:
            row = conn.execute("SELECT * FROM messages WHERE session_id=? AND id=?", (sid, mid)).fetchone()
            if not row:
                return None
            old = self._message_from_row(row)
            if "role" in data and data["role"] not in ROLE_VALUES:
                raise ValueError(f"invalid role: {data['role']}")
            cands = old["candidates"]
            if "candidates" in data:
                cands = _normalize_candidates(data.get("candidates"), old["candidates"][old["activeSwipe"]] if old["candidates"] else "")
            active = _to_int(data.get("activeSwipe", old["activeSwipe"]), old["activeSwipe"]) if "activeSwipe" in data else old["activeSwipe"]
            active = max(0, min(active, len(cands) - 1))
            role = data.get("role", old["role"])
            included = 1 if data.get("included", old["included"]) else 0
            stopped = 1 if data.get("stopped", old["stopped"]) else 0
            if "usage" in data:
                usage_json = jdumps(data["usage"]) if data.get("usage") else None
            else:
                usage_json = jdumps(old["usage"]) if old["usage"] is not None else None
            if "meta" in data:
                meta_json = jdumps(data["meta"] if isinstance(data.get("meta"), dict) else {})
            else:
                meta_json = jdumps(old["meta"] if isinstance(old["meta"], dict) else {})
            now = now_iso()
            with transaction(conn):
                conn.execute(
                    "UPDATE messages SET role=?, candidates_json=?, active_swipe=?, included=?, usage_json=?, stopped=?, meta_json=?, updated_at=? WHERE session_id=? AND id=?",
                    (role, jdumps(cands), active, included, usage_json, stopped, meta_json, now, sid, mid),
                )
                self._refresh_preview(conn, sid, touch=("candidates" in data or "activeSwipe" in data))
            row = conn.execute("SELECT * FROM messages WHERE session_id=? AND id=?", (sid, mid)).fetchone()
            return self._message_from_row(row)

    def delete_message(self, sid: str, mid: str) -> dict | None:
        with self.db() as conn:
            row = conn.execute("SELECT * FROM messages WHERE session_id=? AND id=?", (sid, mid)).fetchone()
            if not row:
                return None
            snapshot = self._message_from_row(row)
            with transaction(conn):
                conn.execute("DELETE FROM messages WHERE session_id=? AND id=?", (sid, mid))
                self._refresh_preview(conn, sid, touch=True)
            return snapshot

    def branch_session(self, sid: str, data: dict) -> dict:
        if not isinstance(data, dict):
            raise ValueError("branch payload must be an object")
        upto = data.get("upToSequence")
        if upto is not None:
            try:
                upto = int(upto)
            except (TypeError, ValueError):
                raise ValueError("upToSequence must be an integer")
        with self.db() as conn:
            orig = conn.execute("SELECT * FROM sessions WHERE id=?", (sid,)).fetchone()
            if not orig:
                raise KeyError("session not found")
            new_sid = new_id("conv")
            now = now_iso()
            with transaction(conn):
                conn.execute("INSERT INTO sessions(id,character_id,title,preview,pinned,preset_id,config_id,appearance_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)", (new_sid, orig["character_id"], f"{orig['title']} · 分支", "", 0, orig["preset_id"], orig["config_id"] if "config_id" in orig.keys() else None, orig["appearance_json"], now, now))
                if upto is None:
                    rows = conn.execute("SELECT * FROM messages WHERE session_id=? ORDER BY sequence", (sid,)).fetchall()
                else:
                    rows = conn.execute("SELECT * FROM messages WHERE session_id=? AND sequence<=? ORDER BY sequence", (sid, upto)).fetchall()
                for r in rows:
                    conn.execute("INSERT INTO messages(session_id,sequence,id,role,candidates_json,active_swipe,included,usage_json,stopped,meta_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)", (new_sid, r["sequence"], new_id("m"), r["role"], r["candidates_json"], r["active_swipe"], r["included"], r["usage_json"], r["stopped"], r["meta_json"], r["created_at"], now))
                # copy session-scoped memory so the branch inherits it independently
                mapped_memory: dict[str, str] = {}
                for src in conn.execute("SELECT * FROM memory_sources WHERE scope_key='chat' AND session_id=? ORDER BY created_at, id", (sid,)).fetchall():
                    new_src = new_id("src")
                    mapped_memory[src["id"]] = new_src
                    conn.execute("INSERT INTO memory_sources(id,name,type,scope_key,character_id,session_id,status,progress,raw_file_id,content,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)", (new_src, src["name"], src["type"], "chat", src["character_id"], new_sid, src["status"], src["progress"], src["raw_file_id"], src["content"], now, now))
                    for c in conn.execute("SELECT * FROM memory_chunks WHERE source_id=? ORDER BY no, rowid", (src["id"],)).fetchall():
                        conn.execute("INSERT INTO memory_chunks(id,source_id,no,content,indexed) VALUES(?,?,?,?,?)", (new_id("chunk"), new_src, c["no"], c["content"], c["indexed"]))
                mem_link = mapped_memory.get(orig["memory_source_id"]) if orig["memory_source_id"] else None
                preview = ""
                if rows:
                    last = rows[-1]
                    cand = _loads(last["candidates_json"], [""])
                    idx = int(last["active_swipe"])
                    preview = _preview_line(str(cand[idx]) if 0 <= idx < len(cand) else "")
                conn.execute("UPDATE sessions SET preview=?, memory_source_id=? WHERE id=?", (preview, mem_link, new_sid))
            return self._session_from_row(conn, conn.execute("SELECT * FROM sessions WHERE id=?", (new_sid,)).fetchone())

    # ---------------- context builder ----------------
    @staticmethod
    def _message_text_from_row(row) -> str:
        cands = _loads(row["candidates_json"], [""])
        idx = int(row["active_swipe"] or 0)
        if 0 <= idx < len(cands):
            return str(cands[idx] or "")
        return ""

    def _trigger_hit(self, conn, sid: str, exclude: str | None, keyword: str) -> bool:
        kw = str(keyword or "").strip()
        if not kw:
            return False
        expr = "COALESCE(CAST(json_extract(candidates_json, '$[' || active_swipe || ']') AS TEXT), '')"
        sql = f"SELECT 1 FROM messages WHERE session_id=? AND included=1 AND {expr} <> ''"
        args: list = [sid]
        if exclude:
            sql += " AND id<>?"
            args.append(exclude)
        sql += f" AND instr(lower({expr}), ?) > 0 LIMIT 1"
        args.append(kw.lower())
        return conn.execute(sql, args).fetchone() is not None

    def _triggered_entries(self, conn, sid: str, char_id: str, exclude: str | None) -> list[dict]:
        rows = conn.execute(
            """
            SELECT e.* FROM world_entries e JOIN books b ON b.id = e.book_id
            WHERE b.scope_key='global' OR b.linked_char_id=? OR b.id IN (SELECT book_id FROM character_books WHERE character_id=?)
            ORDER BY b.created_at, b.rowid, e.idx, e.rowid
            """,
            (char_id, char_id),
        ).fetchall()
        triggered = []
        for pos, r in enumerate(rows):
            e = self._entry_from_row(r)
            e["_pos"] = pos
            if not e["enabled"]:
                continue
            strategy = str(e.get("strategy") or "关键词")
            if strategy == "禁用":
                continue
            if strategy == "常驻":
                triggered.append(e)
                continue
            hit = False
            for kw in e.get("keywords") or []:
                try:
                    if self._trigger_hit(conn, sid, exclude, str(kw)):
                        hit = True
                        break
                except sqlite3.OperationalError:
                    # JSON1 unavailable: fall back to streaming the included rows through Python
                    hit = self._trigger_hit_python(conn, sid, exclude, str(kw))
                    if hit:
                        break
            if hit:
                triggered.append(e)
        triggered.sort(key=lambda e: (e.get("order", 0), e["_pos"]))
        return triggered

    def _trigger_hit_python(self, conn, sid: str, exclude: str | None, keyword: str) -> bool:
        kw = str(keyword or "").lower()
        if not kw:
            return False
        cur = conn.execute("SELECT id, candidates_json, active_swipe FROM messages WHERE session_id=? AND included=1 ORDER BY sequence DESC", (sid,))
        while True:
            batch = cur.fetchmany(128)
            if not batch:
                return False
            for r in batch:
                if exclude and r["id"] == exclude:
                    continue
                if kw in self._message_text_from_row(r).lower():
                    return True

    def _history_stream(self, conn, sid: str, exclude: str | None):
        sql = "SELECT id, role, candidates_json, active_swipe FROM messages WHERE session_id=? AND included=1"
        args: list = [sid]
        if exclude:
            sql += " AND id<>?"
            args.append(exclude)
        sql += " ORDER BY sequence DESC"
        cur = conn.execute(sql, args)
        while True:
            batch = cur.fetchmany(128)
            if not batch:
                break
            for r in batch:
                yield r

    def _count_history(self, conn, sid: str, exclude: str | None) -> int:
        expr = "COALESCE(CAST(json_extract(candidates_json, '$[' || active_swipe || ']') AS TEXT), '')"
        sql = f"SELECT COUNT(*) FROM messages WHERE session_id=? AND included=1 AND length(trim({expr})) > 0"
        args: list = [sid]
        if exclude:
            sql += " AND id<>?"
            args.append(exclude)
        try:
            return int(conn.execute(sql, args).fetchone()[0])
        except sqlite3.OperationalError:
            n = 0
            for r in self._history_stream(conn, sid, exclude):
                if self._message_text_from_row(r).strip():
                    n += 1
            return n

    def _last_user_text(self, conn, sid: str, exclude: str | None) -> str:
        expr = "COALESCE(CAST(json_extract(candidates_json, '$[' || active_swipe || ']') AS TEXT), '')"
        sql = f"SELECT candidates_json, active_swipe FROM messages WHERE session_id=? AND role='user' AND included=1 AND length(trim({expr})) > 0"
        args: list = [sid]
        if exclude:
            sql += " AND id<>?"
            args.append(exclude)
        sql += " ORDER BY sequence DESC LIMIT 8"
        try:
            rows = conn.execute(sql, args).fetchall()
        except sqlite3.OperationalError:
            rows = []
            for r in self._history_stream(conn, sid, exclude):
                if r["role"] == "user" and self._message_text_from_row(r).strip():
                    rows.append(r)
                    if len(rows) >= 8:
                        break
        for r in rows:
            text = self._message_text_from_row(r)
            if text.strip():
                return text
        return ""

    def _take_history(self, conn, sid: str, exclude: str | None, used: int, window: int) -> tuple[list[dict], int]:
        history_desc: list[dict] = []
        tokens = 0
        for r in self._history_stream(conn, sid, exclude):
            text = self._message_text_from_row(r).strip()
            if not text:
                continue
            tok = token_estimate(text)
            if used + tokens + tok > window and history_desc:
                break
            tokens += tok
            history_desc.append({"role": "assistant" if r["role"] == "assistant" else "user", "content": text})
        history_desc.reverse()
        return history_desc, tokens

    def _world_runtime_entries(self, conn, char_id: str | None) -> list[dict]:
        rows = conn.execute(
            """
            SELECT e.*, b.name AS book_name FROM world_entries e JOIN books b ON b.id = e.book_id
            WHERE b.scope_key='global' OR b.linked_char_id=? OR b.id IN (SELECT book_id FROM character_books WHERE character_id=?)
            ORDER BY b.created_at, b.rowid, e.idx, e.rowid
            """,
            (char_id, char_id),
        ).fetchall()
        entries: list[dict] = []
        for row in rows:
            raw = stored_world_entry_raw(row)
            raw["uid"] = row["id"]
            raw["world"] = row["book_id"]
            entries.append(raw)
        return entries

    def _world_history_rows(self, conn, sid: str, exclude: str | None) -> list[dict]:
        sql = "SELECT id, sequence, role, candidates_json, active_swipe FROM messages WHERE session_id=? AND included=1"
        args: list = [sid]
        if exclude:
            sql += " AND id<>?"
            args.append(exclude)
        sql += " ORDER BY sequence ASC"
        rows: list[dict] = []
        for row in conn.execute(sql, args).fetchall():
            text = self._message_text_from_row(row).strip()
            if text:
                rows.append({"id": row["id"], "sequence": row["sequence"], "role": row["role"],
                             "active_swipe": int(row["active_swipe"] or 0), "text": text})
        return rows

    @staticmethod
    def _depth_prompt_config(char_row, char: dict) -> dict | None:
        raw_card = {}
        if char_row is not None and "raw_json" in char_row.keys():
            raw_card = _loads(char_row["raw_json"], {})
        raw_inner = raw_card.get("data") if isinstance(raw_card.get("data"), dict) else raw_card
        config = None

        def from_extensions(ext) -> dict | None:
            if not isinstance(ext, dict):
                return None
            candidate = ext.get("depth_prompt") if ext.get("depth_prompt") is not None else ext.get("depthPrompt")
            return candidate if isinstance(candidate, dict) else None

        config = from_extensions(char.get("extensions"))
        holders = []
        if isinstance(char.get("source"), dict):
            holders.append(char["source"].get("raw"))
        holders.extend([raw_inner, raw_card])
        if config is None:
            for holder in holders:
                if not isinstance(holder, dict):
                    continue
                inner = holder.get("data") if isinstance(holder.get("data"), dict) else holder
                if not isinstance(inner, dict):
                    continue
                config = from_extensions(inner.get("extensions"))
                if config is not None:
                    break
                if holder is not raw_card and holder is not raw_inner:
                    config = from_extensions(holder)
                    if config is not None:
                        break
        if config is None:
            config = from_extensions(raw_inner) or from_extensions(raw_card)
        if not isinstance(config, dict):
            return None
        prompt = config.get("prompt")
        if not isinstance(prompt, str) or not prompt.strip():
            return None
        depth_raw = config.get("depth", 4)
        depth = max(0, _to_int(depth_raw, 4)) if not isinstance(depth_raw, bool) else 4
        role_raw = config.get("role", "system")
        if isinstance(role_raw, bool):
            role_name = "system"
        elif isinstance(role_raw, (int, float)):
            role_name = {1: "user", 2: "assistant"}.get(int(role_raw), "system")
        else:
            text = str(role_raw or "system").strip().lower()
            role_name = text if text in ("system", "user", "assistant") else "system"
        return {"prompt": prompt, "depth": depth, "role": role_name}

    def build_context(self, sid: str, author_note: str = "", exclude_message_id: str | None = None, continue_generation: bool = False, *, rng=None, now: int | None = None, scan_depth: int | None = None, token_budget: float | None = None, recursive: bool = True, case_sensitive: bool = False, match_whole_words: bool = False, use_group_scoring: bool = False, include_names: bool | None = None) -> dict:
        author_note = str(author_note or "").strip()
        exclude = str(exclude_message_id) if exclude_message_id not in (None, "") else None
        settings = self.get_settings()
        with self.db() as conn:
            session = conn.execute("SELECT * FROM sessions WHERE id=?", (sid,)).fetchone()
            if not session:
                raise KeyError("session not found")
            char_row = conn.execute("SELECT * FROM characters WHERE id=?", (session["character_id"],)).fetchone()
            blank_session = char_row is None
            if char_row is not None:
                char = self._char_from_row(conn, char_row)
            else:
                char = {"name": "通用助手", "description": "", "personality": "", "scenario": "", "firstMes": "", "alternateGreetings": [], "mesExample": "", "systemPrompt": "", "postHistoryInstructions": "", "creatorNotes": "", "tags": [], "bookIds": []}
            char_name = char.get("name") or "通用助手"
            macro_persona = _macro_persona_from_settings(settings)
            macro_maps = card_macro_state.load_variables(conn, sid)
            macro_ops: list[dict] = []
            macro_persist_error = ""

            def remember_macro_ops(operations) -> None:
                for operation in (operations or {}).get("ops", []):
                    if not isinstance(operation, dict):
                        continue
                    scope = operation.get("scope")
                    name = operation.get("name")
                    if scope not in ("chat", "globals") or not isinstance(name, str):
                        continue
                    macro_ops.append(operation)
                    target = macro_maps[scope]
                    if operation.get("op") == "set":
                        target[name] = copy.deepcopy(operation.get("value"))
                    elif operation.get("op") == "delete":
                        target.pop(name, None)

            regex_rules: list[dict] = []
            regex_state: dict = {"trusted": False, "effective": False, "reason": "no_rules", "rules_count": 0,
                                 "fingerprint": None, "current_fingerprint": None}
            if char_row is not None:
                cid = char_row["id"]
                try:
                    if not conn.execute("SELECT 1 FROM character_regex_scripts WHERE character_id=? LIMIT 1", (cid,)).fetchone():
                        backfill_character_regexes(conn, cid)
                except Exception:
                    pass
                try:
                    regex_state = card_regex_store.trusted_rules(conn, cid)
                    regex_rules = list(regex_state.get("rules") or []) if regex_state.get("trusted") else []
                except Exception:
                    regex_rules = []
                    regex_state = {"trusted": False, "effective": False, "reason": "unavailable", "rules_count": 0,
                                   "fingerprint": None, "current_fingerprint": None}
            preset_row = None
            active_config = None
            resolved_config = None
            model_source = None
            direct_provider_id = session["direct_provider_id"] if "direct_provider_id" in session.keys() else None
            direct_requested = bool(direct_provider_id)
            def load_chat_config(cid):
                nonlocal active_config, resolved_config
                if not cid:
                    return None
                crow = conn.execute("SELECT * FROM configs WHERE id=?", (cid,)).fetchone()
                if not crow:
                    return None
                prow = conn.execute("SELECT * FROM providers WHERE id=?", (crow["model_id"],)).fetchone()
                prrow = conn.execute("SELECT kind FROM presets WHERE id=?", (crow["preset_id"],)).fetchone()
                if prow is None or prrow is None or (prow["kind"] or "chat") != "chat" or (prrow["kind"] or "chat") != "chat":
                    return None
                pobj = self._provider_from_row(prow)
                if not str(pobj.get("model") or "").strip() or not str(pobj.get("baseUrl") or "").strip():
                    return None
                active_config = {"id": crow["id"], "name": crow["name"]}
                resolved_config = self._config_enriched(crow)
                return crow
            crow = None if direct_requested else load_chat_config(session["config_id"] if "config_id" in session.keys() else None)
            if direct_requested:
                try:
                    direct_resolved = mr.resolve_direct_model(self, str(direct_provider_id), session["preset_id"])
                except mr.ModelRuntimeError:
                    direct_resolved = None
                if direct_resolved is not None:
                    resolved_config = {"resolved": direct_resolved}
                    active_config = {"id": None, "name": direct_resolved.get("configName") or "直接模型"}
                    model_source = "direct"
                want_preset = session["preset_id"]
            elif crow is not None:
                want_preset = crow["preset_id"]
                model_source = "config" if active_config else None
            else:
                # Legacy sessions without either explicit source follow the global active chat configuration live.
                active_cid = settings.get("activeConfigId")
                if active_cid:
                    arow = conn.execute("SELECT preset_id FROM configs WHERE id=?", (active_cid,)).fetchone()
                    if arow and (not session["preset_id"] or session["preset_id"] == arow["preset_id"]):
                        crow = load_chat_config(active_cid)
                        if crow is not None:
                            model_source = "global"
                if crow is not None:
                    want_preset = crow["preset_id"]
                else:
                    want_preset = session["preset_id"] or settings.get("presets", {}).get("defaultId")
            if want_preset:
                preset_row = conn.execute("SELECT * FROM presets WHERE id=?", (want_preset,)).fetchone()
            if preset_row is None and crow is None and not direct_requested:
                preset_row = conn.execute("SELECT * FROM presets WHERE kind='chat' ORDER BY is_default DESC, updated_at DESC, name COLLATE NOCASE, id LIMIT 1").fetchone()
            preset = self._preset_from_row(conn, preset_row) if preset_row is not None else None
            prompts = preset["prompts"] if preset else []
            enabled = [p for p in prompts if p.get("enabled")]
            base_params = (preset.get("params") if preset else {}) or {}
            if resolved_config and resolved_config.get("resolved"):
                params = dict(resolved_config["resolved"].get("params") or {})
            else:
                params = base_params
            context_window = _to_int(params.get("context"), 8192)
            if context_window <= 0:
                context_window = 8192
            last_user_text = self._last_user_text(conn, sid, exclude)
            world_rows = self._world_history_rows(conn, sid, exclude)
            wb_settings = settings.get("worldbooks") if isinstance(settings.get("worldbooks"), dict) else {}
            world_scan_depth = _to_int(scan_depth if scan_depth is not None else wb_settings.get("scanDepth", wb_settings.get("scan_depth", 4)), 4)
            world_budget = token_budget if token_budget is not None else wb_settings.get("tokenBudget", wb_settings.get("token_budget"))
            if world_budget in (None, ""):
                world_budget = None
            world_clock = int(now) if now is not None else len(world_rows)
            stored_state_raw = session["world_state_json"] if "world_state_json" in session.keys() else ""
            stored_record = _loads(stored_state_raw, {}) if stored_state_raw else {}
            prior_world_state = None
            world_state_restored = False
            if isinstance(stored_record, dict) and stored_record.get("version") == 1:
                anchor = stored_record.get("anchor") if isinstance(stored_record.get("anchor"), dict) else {}
                count = anchor.get("count")
                if isinstance(count, int) and not isinstance(count, bool) and 0 <= count <= len(world_rows):
                    if _world_history_chain(world_rows, count) == str(anchor.get("hash") or ""):
                        prior_world_state = stored_record.get("state") if isinstance(stored_record.get("state"), dict) else None
                        world_state_restored = prior_world_state is not None
            world_result = st_worldbook_engine.activate_world_entries(
                self._world_runtime_entries(conn, session["character_id"]),
                [{"role": r["role"], "content": r["text"]} for r in world_rows],
                char=char, persona=macro_persona, scan_depth=world_scan_depth, budget=world_budget,
                rng=rng, token_counter=token_estimate, now=world_clock, state=prior_world_state,
                recursive=recursive, case_sensitive=case_sensitive, match_whole_words=match_whole_words,
                use_group_scoring=use_group_scoring, include_names=include_names,
            )
            world_state_record = {
                "version": 1,
                "anchor": {"count": len(world_rows), "hash": _world_history_chain(world_rows)},
                "state": world_result.next_state,
            }
            with transaction(conn):
                conn.execute("UPDATE sessions SET world_state_json=? WHERE id=?", (jdumps(world_state_record), sid))
            injected_all = settings.get("memory", {}) or {}
            mem_scope = injected_all.get("scope") or {"chat": True}
            hits = self._search_memory_conn(conn, last_user_text, sid, mem_scope, injected_all.get("threshold", 0.42), injected_all.get("topK", 4))
            injected_hits = hits[:3]
            included_messages = self._count_history(conn, sid, exclude)
            blocks: list[dict] = []

            def add_block(kind: str, label: str, text: str) -> int:
                tokens = token_estimate(text)
                blocks.append({"id": new_id("blk"), "kind": kind, "label": label, "tokens": tokens, "preview": str(text)[:600]})
                return tokens

            def content_of(value) -> str:
                source = value or ""
                try:
                    rendered, _operations = render_card_macros(
                        source,
                        _literalize_macro_braces(char),
                        persona=_literalize_macro_braces(macro_persona),
                        context={"lastMessage": _literalize_macro_braces(last_user_text)},
                        variables=macro_maps,
                    )
                    remember_macro_ops(_operations)
                except st_macro_engine.MacroLimitError:
                    return render_st_macros(source, char, last_user_text).strip()
                # Legacy prompt parity: macros introduced by substituted values and unknown tokens are stripped.
                rendered = re.sub(r"\{\{[^{}]*\}\}", "", rendered)
                return rendered.strip()

            def render_world_text(value) -> str:
                source = str(value or "")
                try:
                    rendered, _operations = render_card_macros(
                        source, char=char, persona=macro_persona, context={"lastMessage": last_user_text},
                        variables=macro_maps,
                    )
                    remember_macro_ops(_operations)
                except st_macro_engine.MacroLimitError:
                    return render_st_macros(source, char, last_user_text).strip()
                return rendered.strip()

            world_by_pos: dict[int, list[dict]] = {i: [] for i in range(8)}
            world_report_selected: list[dict] = []
            world_outlets: list[dict] = []
            for item in world_result.selected:
                rendered = render_world_text(item.content)
                record = {
                    "key": item.key, "uid": item.uid, "title": item.title, "position": item.position,
                    "positionName": item.position_name, "depth": item.depth, "role": item.role,
                    "roleName": item.role_name, "order": item.order, "reasons": list(item.reasons),
                    "via": item.via, "tokens": token_estimate(rendered),
                }
                world_report_selected.append(record)
                if item.position == 7:
                    world_outlets.append(dict(record, outletName=item.outlet_name))
                    continue
                if not rendered:
                    continue
                world_by_pos[item.position].append({
                    "uid": item.uid, "title": item.title, "content": rendered,
                    "tokens": token_estimate(rendered), "order": item.order, "depth": item.depth,
                    "role": item.role, "reasons": list(item.reasons),
                })

            depth_items: list[dict] = []
            for entry in world_by_pos[4]:
                depth_items.append({
                    "depth": max(0, _to_int(entry.get("depth"), 4)), "role_name": {1: "user", 2: "assistant"}.get(entry.get("role"), "system"),
                    "content": entry["content"], "kind": "worldbook", "label": f"世界书 · {entry['title']}",
                    "tokens": entry["tokens"],
                })
            depth_prompt = self._depth_prompt_config(char_row, char)
            depth_prompt_injected = False
            if depth_prompt is not None:
                rendered_depth = render_world_text(depth_prompt["prompt"])
                if rendered_depth:
                    depth_items.append({
                        "depth": depth_prompt["depth"], "role_name": depth_prompt["role"], "content": rendered_depth,
                        "kind": "character", "label": f"角色深度提示 · {char_name}", "tokens": token_estimate(rendered_depth),
                    })
                    depth_prompt_injected = True
            depth_extra_tokens = sum(item["tokens"] for item in depth_items)

            def inject_world_depth(items: list[dict], *, block_insert_at: int | None = None) -> list[dict]:
                if not depth_items:
                    return items
                base_len = len(items)
                buckets: dict[int, list[dict]] = {}
                for depth_item in depth_items:
                    boundary = max(0, base_len - max(0, int(depth_item["depth"])))
                    buckets.setdefault(boundary, []).append(depth_item)
                injected: list[dict] = []
                insert_at = block_insert_at
                for boundary in range(base_len + 1):
                    for depth_item in buckets.get(boundary, []):
                        if insert_at is None:
                            add_block(depth_item["kind"], depth_item["label"], depth_item["content"])
                        else:
                            blocks.insert(insert_at, {"id": new_id("blk"), "kind": depth_item["kind"], "label": depth_item["label"],
                                                      "tokens": token_estimate(depth_item["content"]), "preview": str(depth_item["content"])[:600]})
                            insert_at += 1
                        injected.append({"role": depth_item["role_name"], "content": depth_item["content"], "_world_injected": True})
                    if boundary < base_len:
                        injected.append(items[boundary])
                return injected

            def world_parts(entries: list[dict]) -> list[tuple[str, str, str]]:
                return [("worldbook", f"世界书 · {entry['title']}", entry["content"]) for entry in entries]

            compat_regex_report: dict = {
                "trusted": bool(regex_state.get("trusted")),
                "effective": bool(regex_state.get("effective")),
                "reason": regex_state.get("reason"),
                "scope": regex_state.get("scope"),
                "fingerprint": regex_state.get("current_fingerprint"),
                "trustedFingerprint": regex_state.get("fingerprint") if regex_state.get("trusted") else None,
                "rulesTotal": len(regex_rules),
                "applied": [],
                "appliedRules": 0,
                "replacements": 0,
                "messagesChanged": 0,
                "skipped": {} if regex_rules else ({"untrusted": int(regex_state.get("rules_count") or 0)} if regex_state.get("rules_count") else {}),
                "errors": [],
            }

            def apply_prompt_regex(items: list[dict]) -> list[dict]:
                """Rewrite a copy of the history only; stored raw messages are never touched."""
                nonlocal compat_regex_report
                if not regex_rules:
                    return items
                # Deterministic identity-only macro values (no chat variables/time/RNG); the engine never runs variable setters.
                macro_values = card_regex_engine.build_static_macro_values(char, macro_persona)
                rewritten, report = card_regex_engine.apply_prompt_rules(items, regex_rules, macro_context=macro_values)
                # The engine reports first-seen order while walking messages oldest-first.
                # Expose applied rules in trusted array/position order instead.
                order = {str(rule.get("id")): index for index, rule in enumerate(regex_rules) if rule.get("id") is not None}
                report["applied"] = [entry for _, entry in sorted(
                    enumerate(report.get("applied") or []),
                    key=lambda pair: (order.get(str(pair[1].get("id")), len(order) + pair[0]), pair[0]),
                )]
                compat_regex_report.update(report)
                return rewritten

            history: list[dict] = []
            history_tokens = 0
            messages: list[dict] = []
            structured = any(str(p.get("identifier") or "") for p in prompts)

            if not preset and not prompts:
                # last-resort fallback without any preset
                fallback_parts: list[tuple[str, str, str]] = []
                base = content_of(char.get("systemPrompt")) or ("你是一个友善、可靠的通用 AI 助手。请直接、自然地回应用户；不要自称是某个角色，也不要编造角色设定。" if blank_session else f"你正在扮演{char_name}。")
                fallback_parts.append(("system", "角色系统提示", base))
                fallback_parts.extend(world_parts(world_by_pos[0]))
                if world_by_pos[5] or world_by_pos[6]:
                    char_core = "\n".join(x for x in [content_of(char.get("description")), content_of(char.get("personality")), content_of(char.get("scenario"))] if x)
                    if char_core:
                        fallback_parts.append(("character", f"角色定义 · {char_name}", char_core))
                    fallback_parts.extend(world_parts(world_by_pos[5]))
                    examples = content_of(char.get("mesExample"))
                    if examples:
                        fallback_parts.append(("character", f"对话示例 · {char_name}", examples))
                    fallback_parts.extend(world_parts(world_by_pos[6]))
                else:
                    char_text = "\n".join(x for x in [content_of(char.get("description")), content_of(char.get("personality")), content_of(char.get("scenario")), content_of(char.get("mesExample"))] if x)
                    if char_text:
                        fallback_parts.append(("character", f"角色定义 · {char_name}", char_text))
                fallback_parts.extend(world_parts(world_by_pos[1]))
                for h in injected_hits:
                    fallback_parts.append(("memory", f"记忆 · {h['sourceName']} #{h['no']}", h["content"]))
                fallback_parts.extend(world_parts(world_by_pos[2]))
                phi = content_of(char.get("postHistoryInstructions"))
                if phi:
                    fallback_parts.append(("character", f"角色 Post-History 指令 · {char_name}", phi))
                if author_note:
                    fallback_parts.append(("author", "作者注", author_note))
                fallback_parts.extend(world_parts(world_by_pos[3]))
                used = sum(token_estimate(t) for _, _, t in fallback_parts) + depth_extra_tokens
                if continue_generation:
                    used += token_estimate(CONTINUE_NUDGE)
                history, history_tokens = self._take_history(conn, sid, exclude, used, context_window)
                history = apply_prompt_regex(history)
                history = inject_world_depth(history)
                for kind, label, text in fallback_parts:
                    add_block(kind, label, text)
                hist_text = "\n\n".join(("[assistant] " if h["role"] == "assistant" else "[user] ") + h["content"] for h in history)
                add_block("history", f"聊天历史 · {len([h for h in history if not h.get('_world_injected')])} 条", hist_text)
                if continue_generation:
                    add_block("system", "继续生成", CONTINUE_NUDGE)
                system_text = "\n\n".join(f"【{label}】\n{text}" for _, label, text in fallback_parts)
                if continue_generation:
                    system_text = (system_text + "\n\n【继续生成】\n" + CONTINUE_NUDGE_PLAIN).strip()
                if system_text.strip():
                    messages.append({"role": "system", "content": system_text})
                for h in history:
                    last = messages[-1] if messages else None
                    if last and last["role"] == h["role"] and not last.get("_world_injected") and not h.get("_world_injected"):
                        last["content"] += "\n\n" + h["content"]
                    else:
                        messages.append({"role": h["role"], "content": h["content"]})
            elif not structured:
                # legacy plain route: one labelled system message assembled from blocks, then merged history
                pre_parts: list[tuple[str, str, str]] = []
                post_parts: list[tuple[str, str, str]] = []
                sys_prompts = [p for p in enabled if not (p.get("marker") or p.get("special")) and p.get("role") == "system" and p.get("position") != "@历史"]
                if sys_prompts:
                    text = "\n\n".join(f"[{p.get('name') or '提示词'}]\n{t}" for p in sys_prompts for t in [content_of(p.get("content"))] if t)
                    if text:
                        pre_parts.append(("system", "系统提示词", text))
                pre_parts.extend(world_parts(world_by_pos[0]))
                if world_by_pos[5] or world_by_pos[6]:
                    char_core = "\n".join(x for x in [content_of(char.get("description")), content_of(char.get("personality")), content_of(char.get("scenario"))] if x)
                    if char_core:
                        pre_parts.append(("character", f"角色定义 · {char_name}", char_core))
                    pre_parts.extend(world_parts(world_by_pos[5]))
                    examples = content_of(char.get("mesExample"))
                    if examples:
                        pre_parts.append(("character", f"对话示例 · {char_name}", examples))
                    pre_parts.extend(world_parts(world_by_pos[6]))
                else:
                    char_text = "\n".join(x for x in [content_of(char.get("description")), content_of(char.get("personality")), content_of(char.get("scenario")), content_of(char.get("mesExample"))] if x)
                    if char_text:
                        pre_parts.append(("character", f"角色定义 · {char_name}", char_text))
                pre_parts.extend(world_parts(world_by_pos[1]))
                csp = content_of(char.get("systemPrompt"))
                if csp:
                    pre_parts.append(("character", f"角色系统提示词 · {char_name}", csp))
                for p in enabled:
                    if p.get("marker") or p.get("special"):
                        continue
                    if p.get("position") != "@历史":
                        continue
                    t = content_of(p.get("content"))
                    if t:
                        pre_parts.append(("preset", f"预设注入 · {p.get('name') or '提示词'}", t))
                for h in injected_hits:
                    pre_parts.append(("memory", f"记忆 · {h['sourceName']} #{h['no']}", h["content"]))
                post_parts.extend(world_parts(world_by_pos[2]))
                phi = content_of(char.get("postHistoryInstructions"))
                if phi:
                    post_parts.append(("character", f"角色 Post-History 指令 · {char_name}", phi))
                if author_note:
                    post_parts.append(("author", "作者注", author_note))
                post_parts.extend(world_parts(world_by_pos[3]))
                used = sum(token_estimate(t) for _, _, t in pre_parts + post_parts) + depth_extra_tokens
                if continue_generation:
                    used += token_estimate(CONTINUE_NUDGE_PLAIN)
                history, history_tokens = self._take_history(conn, sid, exclude, used, context_window)
                history = apply_prompt_regex(history)
                history = inject_world_depth(history)
                for kind, label, text in pre_parts:
                    add_block(kind, label, text)
                hist_text = "\n".join(f"[{h['role']}] {h['content']}" if h.get('_world_injected') else f"[{char_name if h['role'] == 'assistant' else '旅人'}] {h['content']}" for h in history)
                blocks.append({"id": new_id("blk"), "kind": "history", "label": f"聊天历史 · {len([h for h in history if not h.get('_world_injected')])} 条", "tokens": history_tokens, "preview": hist_text[:600]})
                for kind, label, text in post_parts:
                    add_block(kind, label, text)
                system_parts = pre_parts + post_parts
                system_text = "\n\n".join(f"【{label}】\n{text}" for _, label, text in system_parts)
                if continue_generation:
                    add_block("system", "继续生成", CONTINUE_NUDGE_PLAIN)
                    system_text = (system_text + "\n\n【继续生成】\n" + CONTINUE_NUDGE_PLAIN).strip()
                if system_text.strip():
                    messages.append({"role": "system", "content": system_text})
                for h in history:
                    last = messages[-1] if messages else None
                    if last and last["role"] == h["role"] and not last.get("_world_injected") and not h.get("_world_injected"):
                        last["content"] += "\n\n" + h["content"]
                    else:
                        messages.append({"role": h["role"], "content": h["content"]})
            else:
                # structured SillyTavern-style route
                has_before = any(p.get("identifier") == "worldInfoBefore" for p in enabled)
                has_after = any(p.get("identifier") == "worldInfoAfter" for p in enabled)
                has_examples_marker = any(p.get("identifier") == "dialogueExamples" for p in enabled)
                example_before = world_by_pos[5] if has_examples_marker else []
                example_after = world_by_pos[6] if has_examples_marker else []
                before_entries: list[dict] = []
                after_entries: list[dict] = []
                if has_before and has_after:
                    before_entries = list(world_by_pos[0])
                    after_entries = list(world_by_pos[1])
                    if not has_examples_marker:
                        before_entries.extend(world_by_pos[5])
                        before_entries.extend(world_by_pos[6])
                elif has_before:
                    before_entries = list(world_by_pos[0]) + list(world_by_pos[1])
                    if not has_examples_marker:
                        before_entries.extend(world_by_pos[5])
                        before_entries.extend(world_by_pos[6])
                elif has_after:
                    after_entries = list(world_by_pos[0]) + list(world_by_pos[1])
                    if not has_examples_marker:
                        after_entries.extend(world_by_pos[5])
                        after_entries.extend(world_by_pos[6])
                ops: list[tuple] = []
                sys_buf: list[str] = []
                history_inserted = False

                def op_sys(kind, label, text, display=True):
                    if display:
                        add_block(kind, label, text)
                    ops.append(("sys", text))

                def op_msg(role, kind, label, text, display=True):
                    if display:
                        add_block(kind, label, text)
                    ops.append(("msg", role, text))

                def op_history():
                    nonlocal history_inserted
                    ops.append(("flush",))
                    for h in injected_hits:
                        add_block("memory", f"记忆 · {h['sourceName']} #{h['no']}", h["content"])
                    blocks.append({"id": new_id("blk"), "kind": "history", "label": f"聊天历史 · {len(history)} 条", "tokens": 0, "preview": "", "_history": True})
                    ops.append(("history",))
                    history_inserted = True

                def add_content(role, value, kind, label, display=True):
                    text = content_of(value)
                    if not text:
                        return
                    r = role if role in ("user", "assistant") else "system"
                    if r == "system":
                        op_sys(kind, label, text, display)
                    else:
                        ops.append(("flush",))
                        op_msg(r, kind, label, text, display)

                def joined_content(role, entries, label):
                    raw = "\n\n".join(str(e.get("content") or "") for e in entries)
                    for e in entries:
                        add_block("worldbook", f"世界书 · {e['title']}", e["content"])
                    if not raw:
                        return
                    r = role if role in ("user", "assistant") else "system"
                    if r == "system":
                        op_sys("worldbook", label, raw, display=False)
                    else:
                        ops.append(("flush",))
                        op_msg(r, "worldbook", label, raw, display=False)

                has_char_prompt_macro = any(re.search(r"\{\{\s*charPrompt\s*\}\}", str(p.get("content") or ""), re.I) for p in enabled)
                cs = content_of(char.get("systemPrompt"))
                if cs and not has_char_prompt_macro:
                    op_sys("system", f"角色系统提示 · {char_name}", cs)
                for p in enabled:
                    raw_role = p.get("rawRole") or (p.get("role") if p.get("role") not in ("", "—", None) else "system")
                    ident = str(p.get("identifier") or "")
                    is_marker = bool(p.get("marker")) or bool(p.get("special"))
                    if not is_marker and ident != "chatHistory":
                        add_content(raw_role, p.get("content") or "", "prompt", p.get("name") or "提示词")
                        continue
                    if ident == "chatHistory":
                        op_history()
                        continue
                    if ident == "charDescription":
                        add_content(raw_role, char.get("description"), "character", "角色描述"); continue
                    if ident == "charPersonality":
                        add_content(raw_role, char.get("personality"), "character", "角色性格"); continue
                    if ident == "scenario":
                        add_content(raw_role, char.get("scenario"), "character", "场景"); continue
                    if ident == "personaDescription":
                        add_content(raw_role, (settings.get("settings") or {}).get("personaDescription") or "", "character", "用户人设"); continue
                    if ident == "worldInfoBefore":
                        joined_content(raw_role, before_entries, "世界书（前）"); continue
                    if ident == "worldInfoAfter":
                        joined_content(raw_role, after_entries, "世界书（后）"); continue
                    if ident == "dialogueExamples":
                        joined_content(raw_role, example_before, "世界书（示例前）")
                        add_content(raw_role, char.get("mesExample"), "character", "对话示例")
                        joined_content(raw_role, example_after, "世界书（示例后）"); continue
                    if ident == "enhanceDefinitions":
                        add_content(raw_role, p.get("content") or char.get("description") or "", "prompt", p.get("name") or "增强定义"); continue
                    add_content(raw_role, p.get("content") or "", "prompt", p.get("name") or ident or "提示词")
                if not history_inserted:
                    op_history()
                ops.append(("flush",))
                joined_content("system", world_by_pos[2], "世界书（作者注前）")
                if author_note:
                    op_msg("system", "author", "作者注", author_note)
                joined_content("system", world_by_pos[3], "世界书（作者注后）")
                phi = content_of(char.get("postHistoryInstructions"))
                if phi:
                    op_msg("system", "character", f"角色 Post-History 指令 · {char_name}", phi)
                if continue_generation:
                    op_msg("user", "system", "继续生成", CONTINUE_NUDGE)
                ops.append(("flush",))
                # non-history tokens first, then stream the newest rows until the window is exceeded
                used = sum(b["tokens"] for b in blocks if not b.get("_history")) + depth_extra_tokens
                history, history_tokens = self._take_history(conn, sid, exclude, used, context_window)
                history = apply_prompt_regex(history)
                history_block_at = next((i for i, b in enumerate(blocks) if b.get("_history")), len(blocks) - 1)
                history = inject_world_depth(history, block_insert_at=history_block_at + 1)
                for b in blocks:
                    if b.get("_history"):
                        b.pop("_history", None)
                        b["tokens"] = history_tokens
                        b["preview"] = "\n\n".join(("[assistant] " if h["role"] == "assistant" else "[user] ") + h["content"] for h in history)[:600]
                for op in ops:
                    if op[0] == "sys":
                        sys_buf.append(op[1])
                    elif op[0] == "flush":
                        text = "\n\n".join(sys_buf).strip()
                        if text:
                            messages.append({"role": "system", "content": text})
                        sys_buf = []
                    elif op[0] == "msg":
                        text = "\n\n".join(sys_buf).strip()
                        if text:
                            messages.append({"role": "system", "content": text})
                        sys_buf = []
                        messages.append({"role": op[1], "content": op[2]})
                    elif op[0] == "history":
                        if injected_hits:
                            messages.append({"role": "system", "content": "【长期记忆】\n" + "\n\n".join(x["content"] for x in injected_hits)})
                        for h in history:
                            messages.append({"role": h["role"], "content": h["content"]})
            total = sum(b["tokens"] for b in blocks)
            used_history = len([h for h in history if not h.get("_world_injected")])
            macro_persisted = False
            if macro_ops:
                try:
                    with transaction(conn):
                        card_macro_state.apply_operations(conn, sid, macro_ops)
                    macro_persisted = True
                except (ValueError, sqlite3.Error) as exc:
                    macro_persist_error = type(exc).__name__
            return {
                "sessionId": sid,
                "messages": messages,
                "blocks": blocks,
                "total": total,
                "window": context_window,
                "usedHistory": used_history,
                "includedMessages": included_messages,
                "omittedMessages": max(0, included_messages - used_history),
                "memoryHits": hits,
                "presetId": preset.get("id") if preset else None,
                "presetParams": base_params,
                "effectiveParams": params,
                "configId": active_config.get("id") if active_config else None,
                "configName": active_config.get("name") if active_config else None,
                "modelSource": model_source,
                "directProviderId": direct_provider_id if direct_requested else None,
                "presetId": preset.get("id") if preset else None,
                "resolvedConfig": mr.public_resolved(resolved_config["resolved"]) if resolved_config and resolved_config.get("resolved") else None,
                "compat": {"regex": compat_regex_report, "macro": {
                    "operations": len(macro_ops), "persisted": macro_persisted,
                    "error": macro_persist_error or None,
                }},
                "worldbook": {
                    "clock": world_clock, "scanDepth": world_scan_depth, "budget": world_budget,
                    "selected": world_report_selected, "outlets": world_outlets,
                    "skipped": dict(world_result.skipped), "stats": world_result.stats,
                    "state": world_result.next_state, "stateRestored": world_state_restored,
                    "historyCount": len(world_rows),
                    "depthPrompt": {
                        "configured": depth_prompt is not None, "injected": depth_prompt_injected,
                        "depth": depth_prompt["depth"] if depth_prompt else None,
                        "role": depth_prompt["role"] if depth_prompt else None,
                    },
                    "unsupported": ["generation_triggers", "character_persona_tag_filters", "activate_decorators", "world_info_regex_pipeline"],
                },
            }

    # ---------------- redacted export / import ----------------
    REDACTED = _REDACTED
    EXPORT_SCHEMA = "itavern.state.v1"

    @classmethod
    def _is_sensitive_param(cls, key) -> bool:
        return is_sensitive_key(key)

    @classmethod
    def _redact_secret_values(cls, value):
        return redact_export_params(value, redacted=cls.REDACTED)

    @classmethod
    def _redact_headers(cls, headers) -> dict:
        return redact_export_headers(headers, redacted=cls.REDACTED)

    @classmethod
    def _restore_secret_values(cls, incoming, existing):
        """Redacted values become the existing local values (same id); unrecoverable placeholders are dropped."""
        if not isinstance(incoming, dict):
            return copy.deepcopy(incoming)
        existing = existing if isinstance(existing, dict) else {}
        out = {}
        for k, v in incoming.items():
            if v == cls.REDACTED:
                if k in existing and existing[k] not in (None, "", {}, []):
                    out[k] = copy.deepcopy(existing[k])
                continue
            if isinstance(v, dict):
                restored = cls._restore_secret_values(v, existing.get(k) if isinstance(existing.get(k), dict) else {})
                if v and not restored:
                    continue  # whole subtree was redacted and there is no local value to restore
                out[k] = restored
            elif isinstance(v, list):
                prior = existing.get(k) if isinstance(existing.get(k), list) else []
                restored_list = []
                for i, item in enumerate(v):
                    old_item = prior[i] if i < len(prior) else None
                    if item == cls.REDACTED and old_item not in (None, "", {}, []):
                        restored_list.append(copy.deepcopy(old_item))
                    elif isinstance(item, dict):
                        restored_item = cls._restore_secret_values(item, old_item if isinstance(old_item, dict) else {})
                        if item and not restored_item:
                            continue
                        restored_list.append(restored_item)
                    elif item == cls.REDACTED:
                        continue
                    else:
                        restored_list.append(copy.deepcopy(item))
                if v and not restored_list:
                    continue
                out[k] = restored_list
            else:
                out[k] = copy.deepcopy(v)
        return out

    @classmethod
    def _restore_headers(cls, incoming, existing) -> dict:
        if not isinstance(incoming, dict):
            return {}
        by_lower = {str(k).lower(): v for k, v in (existing or {}).items()} if isinstance(existing, dict) else {}
        out = {}
        for k, v in incoming.items():
            if v == cls.REDACTED:
                local = by_lower.get(str(k).lower())
                if local is not None:
                    out[str(k)] = local
                continue
            out[str(k)] = v
        return out

    def export_state(self, include_secrets: bool = False) -> dict:
        """Portable state snapshot for models/presets/configs. Redacted by default; secrets are only included on explicit opt-in."""
        include = bool(include_secrets)
        with self.db() as conn:
            providers = [self._provider_from_row(r) for r in conn.execute("SELECT * FROM providers ORDER BY created_at, rowid").fetchall()]
            presets = [self._preset_from_row(conn, r) for r in conn.execute("SELECT * FROM presets ORDER BY created_at, rowid").fetchall()]
            configs = [{"id": r["id"], "name": r["name"], "modelId": r["model_id"], "presetId": r["preset_id"], "isDefault": bool(r["is_default"]), "note": r["note"], "createdAt": r["created_at"], "updatedAt": r["updated_at"]} for r in conn.execute("SELECT * FROM configs ORDER BY created_at, rowid").fetchall()]
        out_providers, out_presets = [], []
        for p in providers:
            item = copy.deepcopy(p)
            if not include:
                item["apiKey"] = ""
                item["baseUrl"] = sanitize_url_credentials(item.get("baseUrl") or "")
                item["proxy"] = sanitize_url_credentials(item.get("proxy") or "")
                item["defaults"] = self._redact_secret_values(item.get("defaults") or {})
                item["extraParams"] = self._redact_secret_values(item.get("extraParams") or {})
                item["extraHeaders"] = self._redact_headers(item.get("extraHeaders") or {})
            out_providers.append(item)
        for p in presets:
            item = copy.deepcopy(p)
            if not include:
                item["params"] = self._redact_secret_values(item.get("params") or {})
                item["extraParams"] = self._redact_secret_values(item.get("extraParams") or {})
                item["extraHeaders"] = self._redact_headers(item.get("extraHeaders") or {})
            out_presets.append(item)
        return {"schema": self.EXPORT_SCHEMA, "version": 1, "exportedAt": now_iso(), "secretsIncluded": include, "providers": out_providers, "presets": out_presets, "configs": configs}

    def _import_provider(self, conn, raw: dict, box: SecretBox, counts: dict) -> None:
        pid = str(raw.get("id") or "").strip()
        row = conn.execute("SELECT * FROM providers WHERE id=?", (pid,)).fetchone() if pid else None
        existing = self._provider_from_row(row) if row else None
        if not pid:
            pid = new_id("conn")
            existing = None
        kind = mr.normalize_kind(raw.get("kind") if raw.get("kind") not in (None, "") else ((existing or {}).get("kind") or "chat"))

        def pick(field, default):
            if field in raw and raw[field] is not None:
                return raw[field]
            if existing is not None and existing.get(field) is not None:
                return existing[field]
            return default

        name = str(pick("name", "新模型提供商"))
        template = str(pick("template", "openai-compatible"))
        base_url = str(pick("baseUrl", ""))
        model = str(pick("model", ""))
        proxy = str(pick("proxy", ""))
        timeout = max(1, min(3600, _to_int(pick("timeout", 120), 120) or 120))
        if isinstance(raw.get("defaults"), dict):
            defaults = mr.normalize_preset_params(kind, self._restore_secret_values(raw["defaults"], (existing or {}).get("defaults") or {}))
        elif existing is not None:
            defaults = copy.deepcopy(existing.get("defaults") or {})
        else:
            defaults = {}
        if "extraParams" in raw:
            incoming = raw["extraParams"] if isinstance(raw.get("extraParams"), dict) else {}
            extra_params = mr.normalize_custom_params(self._restore_secret_values(incoming, (existing or {}).get("extraParams") or {}), kind, field="model.extraParams")
        elif existing is not None:
            extra_params = copy.deepcopy(existing.get("extraParams") or {})
        else:
            extra_params = {}
        if "extraHeaders" in raw:
            incoming_h = raw["extraHeaders"] if isinstance(raw.get("extraHeaders"), dict) else {}
            extra_headers = mr.normalize_headers(self._restore_headers(incoming_h, (existing or {}).get("extraHeaders") or {}), field="model.extraHeaders")
        elif existing is not None:
            extra_headers = copy.deepcopy(existing.get("extraHeaders") or {})
        else:
            extra_headers = {}
        incoming_key = raw.get("apiKey")
        if incoming_key in (None, "", self.REDACTED):
            api_key = (existing or {}).get("apiKey") or ""
        else:
            incoming_key = str(incoming_key)
            if _is_encrypted(incoming_key):
                incoming_key = box.decrypt(incoming_key, self._secret_context("providers", pid, "api_key"))
            api_key = incoming_key
        ctx = lambda field: self._secret_context("providers", pid, field)
        sealed_key = box.encrypt(api_key, ctx("api_key"))
        sealed_params = self._seal_json(extra_params, ctx("extra_params"), box)
        sealed_headers = self._seal_json(extra_headers, ctx("extra_headers"), box)
        now = now_iso()
        updated_at = str(raw.get("updatedAt") or now)
        if existing is not None:
            conn.execute(
                "UPDATE providers SET name=?, template=?, kind=?, base_url=?, api_key=?, model=?, timeout=?, proxy=?, defaults_json=?, extra_params_json=?, extra_headers_json=?, updated_at=? WHERE id=?",
                (name, template, kind, base_url, sealed_key, model, timeout, proxy, jdumps(defaults), sealed_params, sealed_headers, updated_at, pid),
            )
            counts["providers"]["updated"] += 1
        else:
            conn.execute(
                "INSERT INTO providers(id,name,template,kind,base_url,api_key,model,timeout,proxy,defaults_json,extra_params_json,extra_headers_json,connected,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (pid, name, template, kind, base_url, sealed_key, model, timeout, proxy, jdumps(defaults), sealed_params, sealed_headers, 0, str(raw.get("createdAt") or now), updated_at),
            )
            counts["providers"]["created"] += 1

    def _import_preset(self, conn, raw: dict, box: SecretBox, counts: dict) -> None:
        pid = str(raw.get("id") or "").strip()
        row = conn.execute("SELECT * FROM presets WHERE id=?", (pid,)).fetchone() if pid else None
        existing = self._preset_from_row(conn, row, with_prompts=True) if row else None
        if not pid:
            pid = new_id("preset")
            existing = None
        kind = mr.normalize_kind(raw.get("kind") if raw.get("kind") not in (None, "") else ((existing or {}).get("kind") or "chat"))
        name = str(raw.get("name") if raw.get("name") is not None else ((existing or {}).get("name") or "导入预设")) or "导入预设"
        default_mode = "Chat Completion" if kind == "chat" else mr.KIND_LABELS.get(kind, kind)
        mode = str(raw.get("mode") if raw.get("mode") is not None else ((existing or {}).get("mode") or default_mode))
        if "params" in raw:
            incoming = raw["params"] if isinstance(raw.get("params"), dict) else {}
            params = mr.normalize_preset_params(kind, self._restore_secret_values(incoming, (existing or {}).get("params") or {}))
        elif existing is not None:
            params = copy.deepcopy(existing.get("params") or {})
        else:
            params = {}
        if "extraParams" in raw:
            incoming = raw["extraParams"] if isinstance(raw.get("extraParams"), dict) else {}
            extra_params = mr.normalize_custom_params(self._restore_secret_values(incoming, (existing or {}).get("extraParams") or {}), kind, field="preset.extraParams")
        elif existing is not None:
            extra_params = copy.deepcopy(existing.get("extraParams") or {})
        else:
            extra_params = {}
        if "extraHeaders" in raw:
            incoming_h = raw["extraHeaders"] if isinstance(raw.get("extraHeaders"), dict) else {}
            extra_headers = mr.normalize_headers(self._restore_headers(incoming_h, (existing or {}).get("extraHeaders") or {}), field="preset.extraHeaders")
        elif existing is not None:
            extra_headers = copy.deepcopy(existing.get("extraHeaders") or {})
        else:
            extra_headers = {}
        ctx = lambda field: self._secret_context("presets", pid, field)
        sealed_params = self._seal_json(params, ctx("params"), box)
        sealed_extra = self._seal_json(extra_params, ctx("extra_params"), box)
        sealed_headers = self._seal_json(extra_headers, ctx("extra_headers"), box)
        now = now_iso()
        updated_at = str(raw.get("updatedAt") or now)
        saved_at = str(raw.get("savedAt") or updated_at)
        if existing is not None:
            conn.execute(
                "UPDATE presets SET name=?, mode=?, kind=?, params_json=?, extra_params_json=?, extra_headers_json=?, saved_at=?, updated_at=? WHERE id=?",
                (name, mode, kind, sealed_params, sealed_extra, sealed_headers, saved_at, updated_at, pid),
            )
            counts["presets"]["updated"] += 1
        else:
            conn.execute(
                "INSERT INTO presets(id,name,mode,kind,is_default,params_json,extra_params_json,extra_headers_json,saved_at,created_at,updated_at) VALUES(?,?,?,?,0,?,?,?,?,?,?)",
                (pid, name, mode, kind, sealed_params, sealed_extra, sealed_headers, saved_at, str(raw.get("createdAt") or now), updated_at),
            )
            counts["presets"]["created"] += 1
        if kind == "chat" and "isDefault" in raw:
            if _truthy(raw.get("isDefault")):
                conn.execute("UPDATE presets SET is_default=(id=?)", (pid,))
            elif existing is not None:
                conn.execute("UPDATE presets SET is_default=0 WHERE id=?", (pid,))
        if isinstance(raw.get("prompts"), list):
            conn.execute("DELETE FROM prompts WHERE preset_id=?", (pid,))
            for i, p in enumerate(raw["prompts"]):
                if isinstance(p, dict):
                    self._insert_prompt(conn, pid, p, i)

    def _import_config(self, conn, raw: dict, counts: dict) -> None:
        cid = str(raw.get("id") or "").strip()
        existing = conn.execute("SELECT * FROM configs WHERE id=?", (cid,)).fetchone() if cid else None
        model_id = str(raw.get("modelId") or raw.get("providerId") or (existing["model_id"] if existing else "") or "").strip()
        preset_id = str(raw.get("presetId") or (existing["preset_id"] if existing else "") or "").strip()
        if not model_id or not preset_id:
            raise ValueError("导入配置需要 modelId 与 presetId")
        if not conn.execute("SELECT 1 FROM providers WHERE id=?", (model_id,)).fetchone():
            raise ValueError(f"导入配置引用的模型不存在：{model_id}")
        if not conn.execute("SELECT 1 FROM presets WHERE id=?", (preset_id,)).fetchone():
            raise ValueError(f"导入配置引用的预设不存在：{preset_id}")
        if existing is None:
            pair = conn.execute("SELECT * FROM configs WHERE model_id=? AND preset_id=?", (model_id, preset_id)).fetchone()
            if pair is not None:
                existing = pair
                cid = pair["id"]
        if not cid:
            cid = new_id("cfg")
        now = now_iso()
        if existing is not None:
            name = str(raw.get("name") or existing["name"]).strip()[:120] or existing["name"]
            note = str(raw.get("note") if raw.get("note") is not None else existing["note"])[:500]
            conn.execute("UPDATE configs SET name=?, note=?, updated_at=? WHERE id=?", (name, note, str(raw.get("updatedAt") or now), cid))
            counts["configs"]["updated"] += 1
        else:
            name = str(raw.get("name") or "导入配置").strip()[:120] or "导入配置"
            note = str(raw.get("note") or "")[:500]
            conn.execute(
                "INSERT INTO configs(id,name,model_id,preset_id,is_default,note,created_at,updated_at) VALUES(?,?,?,?,0,?,?,?)",
                (cid, name, model_id, preset_id, note, str(raw.get("createdAt") or now), str(raw.get("updatedAt") or now)),
            )
            counts["configs"]["created"] += 1
        if _truthy(raw.get("isDefault")):
            conn.execute("UPDATE configs SET is_default=(id=?)", (cid,))

    def _sync_defaults_after_import(self, conn) -> None:
        if conn.execute("SELECT 1 FROM presets WHERE kind='chat' LIMIT 1").fetchone():
            self._sync_preset_settings(conn, self._normalize_default_preset(conn))
        rows = conn.execute("SELECT id, is_default FROM configs ORDER BY is_default DESC, created_at, rowid").fetchall()
        if rows:
            if not any(r["is_default"] for r in rows):
                conn.execute("UPDATE configs SET is_default=1 WHERE id=?", (rows[0]["id"],))
                rows = conn.execute("SELECT id, is_default FROM configs ORDER BY is_default DESC, created_at, rowid").fetchall()
            self._sync_config_settings(conn, next((r["id"] for r in rows if r["is_default"]), rows[0]["id"]))

    def import_state(self, payload: dict) -> dict:
        """Upsert providers/presets/configs from an export bundle. Redacted placeholders keep existing local credentials; explicit plaintext is sealed at rest."""
        if not isinstance(payload, dict):
            raise ValueError("state payload must be an object")
        schema = payload.get("schema")
        if schema not in (None, "", self.EXPORT_SCHEMA):
            raise ValueError(f"不支持的导入格式：{schema}")
        lists = {}
        for key in ("providers", "presets", "configs"):
            value = payload.get(key)
            if value is None:
                value = []
            if not isinstance(value, list):
                raise ValueError(f"state.{key} 必须是数组")
            if len(value) > (2000 if key == "configs" else 500):
                raise ValueError(f"state.{key} 条目过多")
            lists[key] = [x for x in value if isinstance(x, dict)]
        box = self._secrets()
        counts = {"providers": {"created": 0, "updated": 0}, "presets": {"created": 0, "updated": 0}, "configs": {"created": 0, "updated": 0}}
        with self.db() as conn:
            with transaction(conn):
                for raw in lists["providers"]:
                    self._import_provider(conn, raw, box, counts)
                for raw in lists["presets"]:
                    self._import_preset(conn, raw, box, counts)
                for raw in lists["configs"]:
                    self._import_config(conn, raw, counts)
                self._sync_defaults_after_import(conn)
        return {"ok": True, "schema": self.EXPORT_SCHEMA, "importedAt": now_iso(), "secretsIncluded": bool(payload.get("secretsIncluded")), "counts": counts}

    # ---------------- providers ----------------
    def list_providers(self) -> list[dict]:
        with self.db() as conn:
            return [self._provider_from_row(r) for r in conn.execute("SELECT * FROM providers ORDER BY created_at, rowid").fetchall()]

    def create_provider(self, data: dict) -> dict:
        if not isinstance(data, dict):
            raise ValueError("provider payload must be an object")
        pid = str(data.get("id") or new_id("conn"))
        now = now_iso()
        with self.db() as conn:
            if conn.execute("SELECT 1 FROM providers WHERE id=?", (pid,)).fetchone():
                raise ValueError("provider already exists")
            kind = mr.normalize_kind(data.get("kind"))
            defaults = mr.normalize_preset_params(kind, data.get("defaults") if isinstance(data.get("defaults"), dict) else {})
            extra_params = mr.normalize_custom_params(data.get("extraParams"), kind, field="model.extraParams")
            extra_headers = mr.normalize_headers(data.get("extraHeaders"), field="model.extraHeaders")
            timeout = _to_int(data.get("timeout", 120), 120) or 120
            timeout = max(1, min(3600, timeout))
            box = self._secrets()
            sealed_key = box.encrypt(str(data.get("apiKey") or ""), self._secret_context("providers", pid, "api_key"))
            sealed_params = self._seal_json(extra_params, self._secret_context("providers", pid, "extra_params"), box)
            sealed_headers = self._seal_json(extra_headers, self._secret_context("providers", pid, "extra_headers"), box)
            with transaction(conn):
                conn.execute("INSERT INTO providers(id,name,template,kind,base_url,api_key,model,timeout,proxy,defaults_json,extra_params_json,extra_headers_json,connected,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", (pid, str(data.get("name") or "新模型提供商"), str(data.get("template") or "openai-compatible"), kind, str(data.get("baseUrl") or ""), sealed_key, str(data.get("model") or ""), timeout, str(data.get("proxy") or ""), jdumps(defaults), sealed_params, sealed_headers, 0, now, now))
                conn.execute("UPDATE providers SET connected=0")
                settings = self._read_settings(conn)
                # Legacy activeProviderId only tracks classic chat connections; typed non-chat models don't steal it.
                if kind == "chat":
                    settings["activeProviderId"] = pid
                    settings["connectionEnabled"] = False
                self._write_settings(conn, settings)
            return self._provider_from_row(conn.execute("SELECT * FROM providers WHERE id=?", (pid,)).fetchone())

    def update_provider(self, pid: str, data: dict) -> dict | None:
        if not isinstance(data, dict):
            raise ValueError("provider patch must be an object")
        fields = {"name": "name", "template": "template", "baseUrl": "base_url", "apiKey": "api_key", "model": "model", "timeout": "timeout", "proxy": "proxy", "connected": "connected", "kind": "kind"}
        sets, args = [], []
        with self.db() as conn:
            existing = conn.execute("SELECT * FROM providers WHERE id=?", (pid,)).fetchone()
            if not existing:
                return None
            kind = mr.normalize_kind(data.get("kind")) if "kind" in data else ((existing["kind"] if "kind" in existing.keys() else None) or "chat")
            if kind != ((existing["kind"] if "kind" in existing.keys() else None) or "chat"):
                if conn.execute("SELECT 1 FROM configs WHERE model_id=?", (pid,)).fetchone():
                    raise ValueError("该模型已保存为配置，不能更改模型类型；请新建一个模型")
            box = self._secrets()
            for k, col in fields.items():
                if k in data:
                    val = data[k]
                    if k == "connected":
                        val = 1 if _truthy(val) else 0
                    elif k == "timeout":
                        val = max(1, min(3600, _to_int(val, 120) or 120))
                    elif k == "kind":
                        val = kind
                    elif k in ("name", "template", "baseUrl", "apiKey", "model", "proxy"):
                        val = str(val if val is not None else "")
                        if k == "apiKey":
                            val = box.encrypt(val, self._secret_context("providers", pid, "api_key"))
                    sets.append(f"{col}=?"); args.append(val)
            if "defaults" in data:
                sets.append("defaults_json=?"); args.append(jdumps(mr.normalize_preset_params(kind, data["defaults"] if isinstance(data["defaults"], dict) else {})))
            if "extraParams" in data:
                sealed = self._seal_json(mr.normalize_custom_params(data["extraParams"], kind, field="model.extraParams"), self._secret_context("providers", pid, "extra_params"), box)
                sets.append("extra_params_json=?"); args.append(sealed)
            if "extraHeaders" in data:
                sealed = self._seal_json(mr.normalize_headers(data["extraHeaders"], field="model.extraHeaders"), self._secret_context("providers", pid, "extra_headers"), box)
                sets.append("extra_headers_json=?"); args.append(sealed)
            sets.append("updated_at=?"); args.append(now_iso())
            with transaction(conn):
                conn.execute(f"UPDATE providers SET {','.join(sets)} WHERE id=?", [*args, pid])
                if "connected" in data:
                    settings = self._read_settings(conn)
                    if settings.get("activeProviderId") == pid:
                        settings["connectionEnabled"] = bool(_truthy(data.get("connected")))
                        self._write_settings(conn, settings)
            return self._provider_from_row(conn.execute("SELECT * FROM providers WHERE id=?", (pid,)).fetchone())

    def delete_provider(self, pid: str) -> dict | None:
        with self.db() as conn:
            row = conn.execute("SELECT * FROM providers WHERE id=?", (pid,)).fetchone()
            if not row:
                return None
            snapshot = self._provider_from_row(row)
            snapshot["removedConfigs"] = [self._config_snapshot_for_restore(conn, r) for r in conn.execute("SELECT * FROM configs WHERE model_id=?", (pid,)).fetchall()]
            with transaction(conn):
                conn.execute("DELETE FROM configs WHERE model_id=?", (pid,))
                conn.execute("DELETE FROM providers WHERE id=?", (pid,))
                settings = self._read_settings(conn)
                if settings.get("activeProviderId") == pid:
                    nxt = conn.execute("SELECT id FROM providers ORDER BY created_at, rowid LIMIT 1").fetchone()
                    settings["activeProviderId"] = nxt["id"] if nxt else None
                    settings["connectionEnabled"] = False
                    self._write_settings(conn, settings)
                conn.execute("UPDATE providers SET connected=0 WHERE id<>?", (settings.get("activeProviderId") or "",))
                remaining = conn.execute("SELECT id, is_default FROM configs ORDER BY is_default DESC, created_at, rowid").fetchall()
                if remaining and not any(r["is_default"] for r in remaining):
                    conn.execute("UPDATE configs SET is_default=1 WHERE id=?", (remaining[0]["id"],))
                    remaining = conn.execute("SELECT id, is_default FROM configs ORDER BY is_default DESC, created_at, rowid").fetchall()
                default_id = next((r["id"] for r in remaining if r["is_default"]), remaining[0]["id"] if remaining else None)
                stage = settings.get("stage") if isinstance(settings.get("stage"), dict) else None
                if stage and isinstance(stage.get("roleRoutes"), dict):
                    for role, route in stage["roleRoutes"].items():
                        if isinstance(route, dict) and route.get("configId") and not conn.execute("SELECT 1 FROM configs WHERE id=?", (route["configId"],)).fetchone():
                            stage["roleRoutes"][role] = {"configId": None}
                    settings["stage"] = stage
                    self._write_settings(conn, settings)
                self._sync_config_settings(conn, default_id, select=None, active=False)
            return snapshot

    def set_active_provider(self, pid: str | None, connected: bool | None = None) -> dict:
        with self.db() as conn:
            if pid and not conn.execute("SELECT 1 FROM providers WHERE id=?", (pid,)).fetchone():
                raise KeyError("provider not found")
            with transaction(conn):
                settings = self._read_settings(conn)
                previous = settings.get("activeProviderId")
                settings["activeProviderId"] = pid or None
                if connected is not None:
                    settings["connectionEnabled"] = bool(connected) and bool(pid)
                elif pid != previous or not pid:
                    settings["connectionEnabled"] = False
                if pid:
                    default_prid = settings.get("presets", {}).get("defaultId")
                    row = None
                    if default_prid:
                        row = conn.execute("SELECT id FROM configs WHERE model_id=? AND preset_id=?", (pid, default_prid)).fetchone()
                    if not row:
                        row = conn.execute("SELECT id FROM configs WHERE model_id=? ORDER BY is_default DESC, created_at, rowid LIMIT 1", (pid,)).fetchone()
                    if row:
                        settings["activeConfigId"] = row["id"]
                        settings.setdefault("configs", {})["selectedId"] = row["id"]
                self._write_settings(conn, settings)
                conn.execute("UPDATE providers SET connected=0")
                if pid and settings.get("connectionEnabled"):
                    conn.execute("UPDATE providers SET connected=1 WHERE id=?", (pid,))
            return self._read_settings(conn)

    # ---------------- classic chat model-call ledger / backstage ----------------
    def begin_chat_call(self, *, session_id=None, message_id=None, mode="chat", config_id=None, config_name="", model="",
                        provider_id=None, provider_name="", preset_id=None, preset_name="", stream=True) -> str:
        call_id = new_id("chatcall")
        with self.db() as conn:
            with transaction(conn):
                if session_id and conn.execute("SELECT 1 FROM sessions WHERE id=?", (str(session_id),)).fetchone() is None:
                    session_id = None
                conn.execute(
                    "INSERT INTO chat_model_calls(id,session_id,message_id,mode,config_id,config_name,model,provider_id,provider_name,preset_id,preset_name,stream,status,started_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    (call_id, str(session_id) if session_id else None, str(message_id)[:160] if message_id else None, str(mode or "chat")[:32], config_id, str(config_name or "")[:200], str(model or "")[:200], provider_id, str(provider_name or "")[:200], preset_id, str(preset_name or "")[:200], 1 if stream else 0, "running", now_iso()),
                )
        return call_id

    @staticmethod
    def _chat_call_from_row(row) -> dict:
        return {
            "id": row["id"], "sessionId": row["session_id"], "messageId": row["message_id"], "mode": row["mode"],
            "configId": row["config_id"], "configName": row["config_name"], "model": row["model"], "providerId": row["provider_id"], "providerName": row["provider_name"],
            "presetId": row["preset_id"], "presetName": row["preset_name"], "stream": bool(row["stream"]), "status": row["status"],
            "promptTokens": int(row["prompt_tokens"] or 0), "completionTokens": int(row["completion_tokens"] or 0), "totalTokens": int(row["total_tokens"] or 0), "cachedTokens": int(row["cached_tokens"] or 0),
            "firstTokenMs": row["first_token_ms"], "latencyMs": row["latency_ms"], "outputChars": int(row["output_chars"] or 0), "error": row["error_message"], "startedAt": row["started_at"], "finishedAt": row["finished_at"],
        }

    def finish_chat_call(self, call_id: str, *, status: str, usage=None, first_token_ms=None, latency_ms=None, output_chars=0, error="") -> None:
        usage = usage if isinstance(usage, dict) else {}
        prompt = int(usage.get("prompt_tokens") or usage.get("input_tokens") or 0)
        completion = int(usage.get("completion_tokens") or usage.get("output_tokens") or 0)
        total = int(usage.get("total_tokens") or (prompt + completion))
        details = usage.get("prompt_tokens_details") if isinstance(usage.get("prompt_tokens_details"), dict) else {}
        cached = int(usage.get("cached_tokens") or (details or {}).get("cached_tokens") or 0)
        with self.db() as conn:
            with transaction(conn):
                conn.execute(
                    "UPDATE chat_model_calls SET status=?,prompt_tokens=?,completion_tokens=?,total_tokens=?,cached_tokens=?,first_token_ms=?,latency_ms=?,output_chars=?,error_message=?,finished_at=? WHERE id=? AND status='running'",
                    (status, max(0, prompt), max(0, completion), max(0, total), max(0, cached), first_token_ms, latency_ms, max(0, int(output_chars or 0)), str(error or "")[:500], now_iso(), call_id),
                )

    def list_chat_calls(self, session_id: str, limit: int = 100) -> list[dict]:
        limit = max(1, min(int(limit or 100), 200))
        with self.db() as conn:
            rows = conn.execute("SELECT * FROM chat_model_calls WHERE session_id=? ORDER BY started_at DESC, rowid DESC LIMIT ?", (session_id, limit)).fetchall()
        return [self._chat_call_from_row(r) for r in rows]

    def chat_backstage(self, session_id: str, limit: int = 100) -> dict:
        with self.db() as conn:
            sess = conn.execute("SELECT id,title,character_id,config_id,preset_id,updated_at FROM sessions WHERE id=?", (session_id,)).fetchone()
            if not sess:
                raise KeyError("session not found")
            agg = conn.execute(
                "SELECT COUNT(*) AS calls, COALESCE(SUM(status='ok'),0) AS ok, COALESCE(SUM(status='error'),0) AS error, COALESCE(SUM(status='cancelled'),0) AS cancelled, "
                "COALESCE(SUM(status='running'),0) AS running, COALESCE(SUM(prompt_tokens),0) AS prompt_tokens, COALESCE(SUM(completion_tokens),0) AS completion_tokens, "
                "COALESCE(SUM(total_tokens),0) AS total_tokens, COALESCE(SUM(cached_tokens),0) AS cached_tokens, AVG(CASE WHEN latency_ms IS NOT NULL THEN latency_ms END) AS avg_latency_ms, MAX(started_at) AS last_call_at "
                "FROM chat_model_calls WHERE session_id=?", (session_id,)
            ).fetchone()
            msg = conn.execute("SELECT COUNT(*) AS total, COALESCE(SUM(included),0) AS included FROM messages WHERE session_id=?", (session_id,)).fetchone()
        return {
            "sessionId": session_id, "session": {"id": sess["id"], "title": sess["title"], "characterId": sess["character_id"], "configId": sess["config_id"], "presetId": sess["preset_id"], "updatedAt": sess["updated_at"]},
            "messages": {"total": int(msg["total"] or 0), "included": int(msg["included"] or 0)},
            "stats": {"calls": int(agg["calls"] or 0), "ok": int(agg["ok"] or 0), "error": int(agg["error"] or 0), "cancelled": int(agg["cancelled"] or 0), "running": int(agg["running"] or 0),
                      "promptTokens": int(agg["prompt_tokens"] or 0), "completionTokens": int(agg["completion_tokens"] or 0), "totalTokens": int(agg["total_tokens"] or 0), "cachedTokens": int(agg["cached_tokens"] or 0),
                      "avgLatencyMs": round(float(agg["avg_latency_ms"]), 1) if agg["avg_latency_ms"] is not None else None, "lastCallAt": agg["last_call_at"]},
            "calls": self.list_chat_calls(session_id, limit),
            "features": {"mediaTasks": False, "automation": False},
        }

    # ---------------- files / import / logs ----------------
    def save_upload(self, file_id: str, filename: str, content: bytes, mime: str = "") -> dict:
        self.uploads_dir.mkdir(parents=True, exist_ok=True)
        safe_name = Path(str(filename or "upload.bin")).name or "upload.bin"
        path = self.uploads_dir / f"{file_id}-{safe_name}"
        path.write_bytes(content)
        digest = hashlib.sha256(content).hexdigest()
        with self.db() as conn:
            with transaction(conn):
                conn.execute("INSERT OR REPLACE INTO files(id,sha256,filename,size,mime,path,created_at) VALUES(?,?,?,?,?,?,?)", (file_id, digest, str(filename), len(content), mime, str(path), now_iso()))
        return {"id": file_id, "filename": str(filename), "size": len(content), "sha256": digest, "path": str(path)}

    def read_file(self, file_id: str) -> tuple[bytes, dict] | None:
        with self.db() as conn:
            row = conn.execute("SELECT * FROM files WHERE id=?", (file_id,)).fetchone()
            if not row:
                return None
            path = Path(row["path"])
            try:
                path.resolve().relative_to(self.data_dir.resolve())
            except (ValueError, OSError):
                return None
            if not path.is_file():
                return None
            return path.read_bytes(), dict(row)

    def log_import(self, filename: str, kind: str, status: str, detail: str = ""):
        with self.db() as conn:
            with transaction(conn):
                conn.execute("INSERT INTO import_logs(filename,kind,status,detail,created_at) VALUES(?,?,?,?,?)", (filename, kind, status, detail[:2000], now_iso()))

    def recent_imports(self) -> list[dict]:
        with self.db() as conn:
            return [{"id": r["id"], "filename": r["filename"], "kind": r["kind"], "status": r["status"], "detail": r["detail"], "createdAt": r["created_at"]} for r in conn.execute("SELECT * FROM import_logs ORDER BY id DESC LIMIT 20").fetchall()]

    def put_pending(self, pid: str, row: dict, payload, filename: str, file_id: str | None):
        with self.db() as conn:
            with transaction(conn):
                conn.execute("INSERT OR REPLACE INTO pending_imports(id,row_json,payload_json,filename,file_id,created_at) VALUES(?,?,?,?,?,?)", (pid, jdumps(row), jdumps(payload) if payload is not None else None, filename, file_id, now_iso()))

    def pop_pending(self, pid: str):
        with self.db() as conn:
            with transaction(conn):
                row = conn.execute("SELECT * FROM pending_imports WHERE id=?", (pid,)).fetchone()
                if row:
                    conn.execute("DELETE FROM pending_imports WHERE id=?", (pid,))
            return dict(row) if row else None

    def reset_all(self):
        with self.db() as conn:
            with transaction(conn):
                for table in ["archive_items", "pending_imports", "import_logs", "files", "memory_chunks", "memory_sources", "session_summaries", "messages", "sessions", "character_books", "world_entries", "books", "configs", "prompts", "presets", "characters", "providers"]:
                    conn.execute(f"DELETE FROM {table}")
                card_script_grants.set_global(conn, False)
                self._write_settings(conn, default_settings())
        # uploaded raw bytes are intentionally left on disk as forensic/rollback copies; files table records are cleared
