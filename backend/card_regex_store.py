"""Durable character regex scripts, explicit trust, and message text variants.

Callers must use a foreign-keys-ON connection (as backend.database.connection.connect does).
Message versions are keyed by (session_id, message_id) because messages.id is only unique per session.
"""
from __future__ import annotations

import hashlib
import json
import sqlite3
import threading
import uuid
from collections.abc import Iterable, Mapping
from contextlib import contextmanager
from typing import Any

from backend.database.connection import new_id, now_iso

SCRIPT_SOURCES = ("card", "manual")
MESSAGE_VARIANTS = ("raw", "display", "stored")
DERIVED_VARIANTS = ("display", "stored")
TRUST_SCOPE = "full"

_CANONICAL_KEYS = (
    "name",
    "find_regex",
    "replace_string",
    "placement",
    "markdown_only",
    "prompt_only",
    "run_on_edit",
    "trim_strings",
    "min_depth",
    "max_depth",
    "disabled",
)

_SCHEMA = (
    """CREATE TABLE IF NOT EXISTS character_regex_scripts (
      id TEXT PRIMARY KEY,
      character_id TEXT NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
      name TEXT NOT NULL DEFAULT '',
      find_regex TEXT NOT NULL DEFAULT '',
      replace_string TEXT NOT NULL DEFAULT '',
      placement_json TEXT NOT NULL DEFAULT '[]',
      markdown_only INTEGER NOT NULL DEFAULT 0 CHECK (markdown_only IN (0, 1)),
      prompt_only INTEGER NOT NULL DEFAULT 0 CHECK (prompt_only IN (0, 1)),
      run_on_edit INTEGER NOT NULL DEFAULT 0 CHECK (run_on_edit IN (0, 1)),
      trim_strings_json TEXT NOT NULL DEFAULT '[]',
      min_depth INTEGER,
      max_depth INTEGER,
      disabled INTEGER NOT NULL DEFAULT 0 CHECK (disabled IN (0, 1)),
      position INTEGER NOT NULL,
      source TEXT NOT NULL DEFAULT 'card' CHECK (source IN ('card', 'manual')),
      source_fingerprint TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      substitute_regex INTEGER NOT NULL DEFAULT 0 CHECK (substitute_regex IN (0, 1, 2)),
      UNIQUE (character_id, position)
    )""",
    """CREATE TABLE IF NOT EXISTS character_regex_trust (
      character_id TEXT PRIMARY KEY REFERENCES characters(id) ON DELETE CASCADE,
      trusted INTEGER NOT NULL DEFAULT 0 CHECK (trusted IN (0, 1)),
      scope TEXT NOT NULL DEFAULT 'full',
      fingerprint TEXT,
      trusted_at TEXT,
      revoked_at TEXT
    )""",
    """CREATE TABLE IF NOT EXISTS message_text_versions (
      session_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      variant TEXT NOT NULL CHECK (variant IN ('raw', 'display', 'stored')),
      content TEXT NOT NULL DEFAULT '',
      revision TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL,
      PRIMARY KEY (session_id, message_id, variant),
      FOREIGN KEY (session_id, message_id) REFERENCES messages(session_id, id) ON DELETE CASCADE
    )""",
    """CREATE TRIGGER IF NOT EXISTS trg_character_regex_scripts_ai_revoke_trust
    AFTER INSERT ON character_regex_scripts
    BEGIN
      UPDATE character_regex_trust
      SET trusted = 0, fingerprint = NULL, trusted_at = NULL,
          revoked_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
      WHERE character_id = NEW.character_id AND trusted = 1;
    END""",
    """CREATE TRIGGER IF NOT EXISTS trg_character_regex_scripts_ad_revoke_trust
    AFTER DELETE ON character_regex_scripts
    BEGIN
      UPDATE character_regex_trust
      SET trusted = 0, fingerprint = NULL, trusted_at = NULL,
          revoked_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
      WHERE character_id = OLD.character_id AND trusted = 1;
    END""",
)

# Recreated (not just IF NOT EXISTS) so databases migrated before substitute_regex was added
# also revoke trust when that column is updated directly.
_AU_TRIGGER = """CREATE TRIGGER trg_character_regex_scripts_au_revoke_trust
    AFTER UPDATE OF character_id, name, find_regex, replace_string, placement_json,
      markdown_only, prompt_only, run_on_edit, trim_strings_json, min_depth,
      max_depth, disabled, position, source, substitute_regex ON character_regex_scripts
    BEGIN
      UPDATE character_regex_trust
      SET trusted = 0, fingerprint = NULL, trusted_at = NULL,
          revoked_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
      WHERE character_id IN (OLD.character_id, NEW.character_id) AND trusted = 1;
    END"""


_SCHEMA_LOCK = threading.RLock()
_REQUIRED_TABLES = frozenset(("character_regex_scripts", "character_regex_trust", "message_text_versions"))
_TRIGGER_NAMES = frozenset(("trg_character_regex_scripts_ai_revoke_trust", "trg_character_regex_scripts_ad_revoke_trust", "trg_character_regex_scripts_au_revoke_trust"))


def _schema_is_current(conn: sqlite3.Connection) -> bool:
    """Read-only fast path. DDL on a GET is unnecessary and a schema-write-lock hazard."""
    objects = conn.execute(
        "SELECT name, sql FROM sqlite_master WHERE type IN ('table','trigger') AND name IN (?,?,?,?,?,?)",
        (*sorted(_REQUIRED_TABLES), *sorted(_TRIGGER_NAMES)),
    ).fetchall()
    found = {row["name"]: row["sql"] or "" for row in objects}
    if set(found) != _REQUIRED_TABLES | _TRIGGER_NAMES:
        return False
    if "substitute_regex" not in found["trg_character_regex_scripts_au_revoke_trust"]:
        return False
    columns = {row[1] for row in conn.execute("PRAGMA table_info(character_regex_scripts)").fetchall()}
    return "substitute_regex" in columns


def ensure_schema(conn: sqlite3.Connection) -> None:
    """Create additive tables and migrate triggers once, never on every read.

    Serialized within the single-server process. Once current, this performs no
    writes and does not contend for SQLite's schema writer lock. Multi-process
    deployment must run migrations before serving.
    """
    if _schema_is_current(conn):
        return
    with _SCHEMA_LOCK:
        if _schema_is_current(conn):
            return
        for statement in _SCHEMA:
            conn.execute(statement)
        columns = {row[1] for row in conn.execute("PRAGMA table_info(character_regex_scripts)").fetchall()}
        if "substitute_regex" not in columns:
            conn.execute("ALTER TABLE character_regex_scripts ADD COLUMN substitute_regex INTEGER NOT NULL DEFAULT 0 CHECK (substitute_regex IN (0, 1, 2))")
        conn.execute("DROP TRIGGER IF EXISTS trg_character_regex_scripts_au_revoke_trust")
        conn.execute(_AU_TRIGGER)


@contextmanager
def _write_tx(conn: sqlite3.Connection):
    if conn.in_transaction:
        name = f"card_regex_{uuid.uuid4().hex[:12]}"
        conn.execute(f"SAVEPOINT {name}")
        try:
            yield
            conn.execute(f"RELEASE SAVEPOINT {name}")
        except BaseException:
            if conn.in_transaction:
                conn.execute(f"ROLLBACK TO SAVEPOINT {name}")
                conn.execute(f"RELEASE SAVEPOINT {name}")
            raise
        return
    conn.execute("BEGIN IMMEDIATE")
    try:
        yield
        conn.execute("COMMIT")
    except BaseException:
        if conn.in_transaction:
            conn.execute("ROLLBACK")
        raise


def _as_text(value: Any, field: str, index: int) -> str:
    if value is None:
        return ""
    if isinstance(value, str):
        return value
    raise ValueError(f"regex rule {index}: {field} must be a string")


def _as_bool(value: Any, field: str, index: int) -> bool:
    if isinstance(value, bool):
        return value
    if isinstance(value, int) and value in (0, 1):
        return bool(value)
    if isinstance(value, str):
        lowered = value.strip().lower()
        if lowered in ("1", "true", "yes", "on"):
            return True
        if lowered in ("0", "false", "no", "off", ""):
            return False
    raise ValueError(f"regex rule {index}: {field} must be a boolean")


def _as_int(value: Any, field: str, index: int, *, nullable: bool = False) -> int | None:
    if value is None or (isinstance(value, str) and not value.strip()):
        if nullable:
            return None
        raise ValueError(f"regex rule {index}: {field} must be an integer")
    if isinstance(value, bool):
        raise ValueError(f"regex rule {index}: {field} must be an integer")
    if isinstance(value, int):
        return value
    if isinstance(value, float):
        if value.is_integer():
            return int(value)
        raise ValueError(f"regex rule {index}: {field} must be an integer")
    if isinstance(value, str):
        try:
            return int(value.strip(), 10)
        except ValueError:
            pass
    raise ValueError(f"regex rule {index}: {field} must be an integer")


def _as_substitute_regex(value: Any) -> int:
    """ST semantics: only numeric 1 and 2 select macro expansion; anything else is 0 (raw)."""
    if value is None or isinstance(value, bool):
        return 0
    if isinstance(value, (int, float)):
        number = float(value)
    elif isinstance(value, str):
        try:
            number = float(value.strip() or "nan")
        except ValueError:
            return 0
    else:
        return 0
    return 1 if number == 1 else 2 if number == 2 else 0


def _as_list(value: Any, field: str, index: int) -> list[Any]:
    if value is None:
        return []
    if isinstance(value, str):
        try:
            value = json.loads(value)
        except (TypeError, ValueError):
            raise ValueError(f"regex rule {index}: {field} must be a JSON list") from None
    if isinstance(value, (list, tuple)):
        return list(value)
    raise ValueError(f"regex rule {index}: {field} must be a list")


def _pick(rule: Mapping[str, Any], *keys: str, default: Any = None) -> Any:
    for key in keys:
        if key in rule and rule[key] is not None:
            return rule[key]
    return default


def _normalize_rule(rule: Any, index: int) -> dict[str, Any]:
    if not isinstance(rule, Mapping):
        raise ValueError(f"regex rule {index}: expected an object")
    placement_raw = _as_list(_pick(rule, "placement", "placement_json", "placementJson", default=[]), "placement", index)
    placement = [_as_int(item, "placement", index) for item in placement_raw]
    trim_raw = _as_list(
        _pick(rule, "trim_strings", "trimStrings", "trim_strings_json", "trimStringsJson", default=[]),
        "trim_strings",
        index,
    )
    trim_strings: list[str] = []
    for item in trim_raw:
        if not isinstance(item, str):
            raise ValueError(f"regex rule {index}: trim_strings entries must be strings")
        trim_strings.append(item)
    if "disabled" in rule and rule["disabled"] is not None:
        disabled = _as_bool(rule["disabled"], "disabled", index)
    elif "enabled" in rule and rule["enabled"] is not None:
        disabled = not _as_bool(rule["enabled"], "enabled", index)
    else:
        disabled = False
    rule_id = _pick(rule, "id", default="")
    normalized: dict[str, Any] = {
        "name": _as_text(_pick(rule, "name", "scriptName", "script_name", default=""), "name", index),
        "find_regex": _as_text(_pick(rule, "find_regex", "findRegex", default=""), "find_regex", index),
        "replace_string": _as_text(_pick(rule, "replace_string", "replaceString", default=""), "replace_string", index),
        "placement": placement,
        "markdown_only": _as_bool(_pick(rule, "markdown_only", "markdownOnly", default=False), "markdown_only", index),
        "prompt_only": _as_bool(_pick(rule, "prompt_only", "promptOnly", default=False), "prompt_only", index),
        "run_on_edit": _as_bool(_pick(rule, "run_on_edit", "runOnEdit", default=False), "run_on_edit", index),
        "trim_strings": trim_strings,
        "min_depth": _as_int(_pick(rule, "min_depth", "minDepth", default=None), "min_depth", index, nullable=True),
        "max_depth": _as_int(_pick(rule, "max_depth", "maxDepth", default=None), "max_depth", index, nullable=True),
        "disabled": disabled,
        "substitute_regex": _as_substitute_regex(_pick(rule, "substitute_regex", "substituteRegex", default=0)),
        "id": "" if rule_id is None else str(rule_id),
    }
    return normalized


def _normalize_rules(rules: Any) -> list[dict[str, Any]]:
    if rules is None:
        return []
    if isinstance(rules, (str, bytes, Mapping)) or not isinstance(rules, Iterable):
        raise ValueError("rules must be an iterable of objects")
    return [_normalize_rule(rule, index) for index, rule in enumerate(rules)]


def _canonical_from_normalized(rule: Mapping[str, Any]) -> dict[str, Any]:
    canonical = {key: rule[key] for key in _CANONICAL_KEYS}
    # Absent/0 must hash exactly like pre-substituteRegex canonicals so existing grants stay valid.
    if rule.get("substitute_regex"):
        canonical["substitute_regex"] = rule["substitute_regex"]
    return canonical


def _canonical_from_row(row: sqlite3.Row) -> dict[str, Any]:
    canonical = {
        "name": row["name"],
        "find_regex": row["find_regex"],
        "replace_string": row["replace_string"],
        "placement": json.loads(row["placement_json"]),
        "markdown_only": bool(row["markdown_only"]),
        "prompt_only": bool(row["prompt_only"]),
        "run_on_edit": bool(row["run_on_edit"]),
        "trim_strings": json.loads(row["trim_strings_json"]),
        "min_depth": row["min_depth"],
        "max_depth": row["max_depth"],
        "disabled": bool(row["disabled"]),
    }
    substitute = row["substitute_regex"] if "substitute_regex" in row.keys() else 0
    if substitute:
        canonical["substitute_regex"] = substitute
    return canonical


def canonical_rules(rules: Iterable[Mapping[str, Any]]) -> list[dict[str, Any]]:
    """Canonicalize rules (camelCase or snake_case) for hashing and snapshot comparison."""
    return [_canonical_from_normalized(rule) for rule in _normalize_rules(rules)]


def _digest(canonical: list[dict[str, Any]]) -> str:
    payload = json.dumps(canonical, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def rules_fingerprint(rules: Iterable[Mapping[str, Any]]) -> str:
    """Return the SHA-256 of canonical rules; rule, placement and trim list order are significant."""
    return _digest(canonical_rules(rules))


def _current_canonical(conn: sqlite3.Connection, character_id: str) -> list[dict[str, Any]]:
    rows = conn.execute(
        "SELECT * FROM character_regex_scripts WHERE character_id=? ORDER BY position ASC",
        (character_id,),
    ).fetchall()
    return [_canonical_from_row(row) for row in rows]


def _current_fingerprint(conn: sqlite3.Connection, character_id: str) -> tuple[list[dict[str, Any]], str | None]:
    canonical = _current_canonical(conn, character_id)
    return canonical, (_digest(canonical) if canonical else None)


def _rule_from_row(row: sqlite3.Row) -> dict[str, Any]:
    substitute = row["substitute_regex"] if "substitute_regex" in row.keys() else 0
    return {
        "id": row["id"],
        "character_id": row["character_id"],
        "name": row["name"],
        "find_regex": row["find_regex"],
        "replace_string": row["replace_string"],
        "placement": json.loads(row["placement_json"]),
        "markdown_only": bool(row["markdown_only"]),
        "prompt_only": bool(row["prompt_only"]),
        "run_on_edit": bool(row["run_on_edit"]),
        "trim_strings": json.loads(row["trim_strings_json"]),
        "min_depth": row["min_depth"],
        "max_depth": row["max_depth"],
        "disabled": bool(row["disabled"]),
        "substitute_regex": substitute,
        "substituteRegex": substitute,
        "position": row["position"],
        "source": row["source"],
        "source_fingerprint": row["source_fingerprint"],
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
    }


def list_rules(
    conn: sqlite3.Connection,
    character_id: str,
    *,
    include_disabled: bool = True,
    mask: bool = False,
) -> list[dict[str, Any]]:
    """List a character's stored rules by position; mask=True returns log-safe summaries."""
    ensure_schema(conn)
    cid = str(character_id)
    sql = "SELECT * FROM character_regex_scripts WHERE character_id=?"
    if not include_disabled:
        sql += " AND disabled=0"
    sql += " ORDER BY position ASC"
    rules = [_rule_from_row(row) for row in conn.execute(sql, (cid,)).fetchall()]
    return mask_rules(rules) if mask else rules


def mask_rule(rule: Mapping[str, Any]) -> dict[str, Any]:
    """Return a rule summary with regex and replacement text replaced by lengths."""
    normalized = _normalize_rule(rule, 0)
    return {
        "id": normalized["id"],
        "name": normalized["name"],
        "position": rule.get("position") if isinstance(rule, Mapping) else None,
        "source": rule.get("source") if isinstance(rule, Mapping) else None,
        "disabled": normalized["disabled"],
        "substitute_regex": normalized["substitute_regex"],
        "substituteRegex": normalized["substitute_regex"],
        "placement": normalized["placement"],
        "markdown_only": normalized["markdown_only"],
        "prompt_only": normalized["prompt_only"],
        "run_on_edit": normalized["run_on_edit"],
        "min_depth": normalized["min_depth"],
        "max_depth": normalized["max_depth"],
        "trim_strings_count": len(normalized["trim_strings"]),
        "find_regex_chars": len(normalized["find_regex"]),
        "replace_string_chars": len(normalized["replace_string"]),
    }


def mask_rules(rules: Iterable[Mapping[str, Any]]) -> list[dict[str, Any]]:
    """Mask any rules (stored rows or card input) so replacement content never reaches logs."""
    return [mask_rule(rule) for rule in rules]


def _allocate_script_id(conn: sqlite3.Connection, candidate: str) -> str:
    if candidate and not conn.execute("SELECT 1 FROM character_regex_scripts WHERE id=?", (candidate,)).fetchone():
        return candidate
    while True:
        generated = new_id("rxs")
        if not conn.execute("SELECT 1 FROM character_regex_scripts WHERE id=?", (generated,)).fetchone():
            return generated


def _trust_row(conn: sqlite3.Connection, character_id: str) -> dict[str, Any]:
    row = conn.execute("SELECT * FROM character_regex_trust WHERE character_id=?", (character_id,)).fetchone()
    if row is None:
        return {"character_id": character_id, "trusted": False, "scope": TRUST_SCOPE, "fingerprint": None, "trusted_at": None, "revoked_at": None}
    return {
        "character_id": character_id,
        "trusted": bool(row["trusted"]),
        "scope": row["scope"] or TRUST_SCOPE,
        "fingerprint": row["fingerprint"],
        "trusted_at": row["trusted_at"],
        "revoked_at": row["revoked_at"],
    }


def import_character_regexes(
    conn: sqlite3.Connection,
    character_id: str,
    rules: Iterable[Mapping[str, Any]],
    source_fingerprint: str | None = None,
) -> dict[str, Any]:
    """Atomically replace one character's card scripts, rebuilding positions.

    Returns count (imported card rules), total (card + preserved manual rules), fingerprint,
    revoked (a previously recorded trust grant was invalidated), and trusted (still effectively trusted).
    Identical canonical rules keep an existing grant; any difference revokes it permanently.
    """
    ensure_schema(conn)
    cid = str(character_id)
    normalized = _normalize_rules(rules)
    source_fp = None if source_fingerprint is None else str(source_fingerprint)
    with _write_tx(conn):
        if conn.execute("SELECT 1 FROM characters WHERE id=?", (cid,)).fetchone() is None:
            raise KeyError("character not found")
        now = now_iso()
        old_trust = _trust_row(conn, cid)
        old_current_fp = _current_fingerprint(conn, cid)[1]
        old_effective = (
            old_trust["trusted"]
            and old_trust["scope"] == TRUST_SCOPE
            and old_current_fp is not None
            and old_trust["fingerprint"] == old_current_fp
        )
        manual_ids = [
            row["id"]
            for row in conn.execute(
                "SELECT id FROM character_regex_scripts WHERE character_id=? AND source='manual' ORDER BY position ASC, id ASC",
                (cid,),
            ).fetchall()
        ]
        conn.execute("DELETE FROM character_regex_scripts WHERE character_id=? AND source='card'", (cid,))
        for index, script_id in enumerate(manual_ids):
            conn.execute(
                "UPDATE character_regex_scripts SET position=?, updated_at=? WHERE id=? AND character_id=?",
                (-(index + 1), now, script_id, cid),
            )
        for position, rule in enumerate(normalized):
            script_id = _allocate_script_id(conn, rule["id"])
            conn.execute(
                """INSERT INTO character_regex_scripts(
                  id, character_id, name, find_regex, replace_string, placement_json,
                  markdown_only, prompt_only, run_on_edit, trim_strings_json,
                  min_depth, max_depth, disabled, position, source, source_fingerprint,
                  created_at, updated_at, substitute_regex
                ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                (
                    script_id,
                    cid,
                    rule["name"],
                    rule["find_regex"],
                    rule["replace_string"],
                    json.dumps(rule["placement"], ensure_ascii=False, separators=(",", ":")),
                    1 if rule["markdown_only"] else 0,
                    1 if rule["prompt_only"] else 0,
                    1 if rule["run_on_edit"] else 0,
                    json.dumps(rule["trim_strings"], ensure_ascii=False, separators=(",", ":")),
                    rule["min_depth"],
                    rule["max_depth"],
                    1 if rule["disabled"] else 0,
                    position,
                    "card",
                    source_fp,
                    now,
                    now,
                    rule["substitute_regex"],
                ),
            )
        for index, script_id in enumerate(manual_ids):
            conn.execute(
                "UPDATE character_regex_scripts SET position=?, updated_at=? WHERE id=? AND character_id=?",
                (len(normalized) + index, now, script_id, cid),
            )
        canonical = _current_canonical(conn, cid)
        new_fp = _digest(canonical) if canonical else None
        keep_trust = bool(old_effective and new_fp is not None and new_fp == old_trust["fingerprint"])
        revoked = bool(old_trust["trusted"] and not keep_trust)
        if keep_trust:
            conn.execute(
                """INSERT INTO character_regex_trust(character_id, trusted, scope, fingerprint, trusted_at, revoked_at)
                VALUES(?,1,?,?,?,NULL)
                ON CONFLICT(character_id) DO UPDATE SET
                  trusted=1, scope=excluded.scope, fingerprint=excluded.fingerprint,
                  trusted_at=excluded.trusted_at, revoked_at=NULL""",
                (cid, TRUST_SCOPE, new_fp, old_trust["trusted_at"] or now),
            )
        elif old_trust["trusted"]:
            conn.execute(
                """UPDATE character_regex_trust
                SET trusted=0, fingerprint=NULL, trusted_at=NULL, revoked_at=?
                WHERE character_id=?""",
                (now, cid),
            )
        return {
            "character_id": cid,
            "count": len(normalized),
            "total": len(canonical),
            "fingerprint": new_fp,
            "revoked": revoked,
            "trusted": keep_trust,
        }


def _evaluate_trust(conn: sqlite3.Connection, character_id: str) -> dict[str, Any]:
    stored = _trust_row(conn, character_id)
    canonical, current_fp = _current_fingerprint(conn, character_id)
    count = len(canonical)
    if count == 0:
        reason: str | None = "no_rules"
    elif not stored["trusted"]:
        reason = "not_trusted"
    elif stored["scope"] != TRUST_SCOPE:
        reason = "scope_not_full"
    elif stored["fingerprint"] != current_fp:
        reason = "fingerprint_mismatch"
    else:
        reason = None
    effective = reason is None
    if stored["trusted"] and not effective:
        now = now_iso()
        with _write_tx(conn):
            conn.execute(
                """UPDATE character_regex_trust
                SET trusted=0, fingerprint=NULL, trusted_at=NULL, revoked_at=?
                WHERE character_id=? AND trusted=1""",
                (now, character_id),
            )
        stored = {**stored, "trusted": False, "fingerprint": None, "trusted_at": None, "revoked_at": now}
    return {
        "character_id": character_id,
        "trusted": effective,
        "effective": effective,
        "scope": stored["scope"],
        "fingerprint": stored["fingerprint"] if effective else None,
        "current_fingerprint": current_fp,
        "trusted_at": stored["trusted_at"] if effective else None,
        "revoked_at": stored["revoked_at"],
        "reason": reason,
        "rules_count": count,
    }


def get_trust(conn: sqlite3.Connection, character_id: str) -> dict[str, Any]:
    """Return effective trust state, current fingerprint, and the reason when not trusted."""
    ensure_schema(conn)
    return _evaluate_trust(conn, str(character_id))


def set_trust(
    conn: sqlite3.Connection,
    character_id: str,
    trusted: bool,
    rules_snapshot: Iterable[Mapping[str, Any]] | str | None = None,
) -> dict[str, Any]:
    """Explicitly grant or clear trust.

    Granting requires non-empty stored rules. If rules_snapshot is given (rule list, or a fingerprint
    string), it must match the currently stored rules exactly. Clearing wipes the active fingerprint.
    """
    ensure_schema(conn)
    cid = str(character_id)
    enabled = _as_bool(trusted, "trusted", 0)
    with _write_tx(conn):
        if conn.execute("SELECT 1 FROM characters WHERE id=?", (cid,)).fetchone() is None:
            raise KeyError("character not found")
        now = now_iso()
        if enabled:
            canonical, current_fp = _current_fingerprint(conn, cid)
            if not canonical or current_fp is None:
                raise ValueError("cannot trust regex rules: no stored rules")
            if rules_snapshot is not None:
                if isinstance(rules_snapshot, str):
                    snapshot_fp = rules_snapshot.strip()
                else:
                    snapshot_fp = rules_fingerprint(rules_snapshot)
                if snapshot_fp != current_fp:
                    raise ValueError("regex rules no longer match the reviewed snapshot")
            conn.execute(
                """INSERT INTO character_regex_trust(character_id, trusted, scope, fingerprint, trusted_at, revoked_at)
                VALUES(?,1,?,?,?,NULL)
                ON CONFLICT(character_id) DO UPDATE SET
                  trusted=1, scope=excluded.scope, fingerprint=excluded.fingerprint,
                  trusted_at=excluded.trusted_at, revoked_at=NULL""",
                (cid, TRUST_SCOPE, current_fp, now),
            )
        else:
            conn.execute(
                """INSERT INTO character_regex_trust(character_id, trusted, scope, fingerprint, trusted_at, revoked_at)
                VALUES(?,0,?,NULL,NULL,?)
                ON CONFLICT(character_id) DO UPDATE SET
                  trusted=0, scope=excluded.scope, fingerprint=NULL, trusted_at=NULL,
                  revoked_at=excluded.revoked_at""",
                (cid, TRUST_SCOPE, now),
            )
    return get_trust(conn, cid)


def trusted_rules(conn: sqlite3.Connection, character_id: str) -> dict[str, Any]:
    """Return rules only for an effectively trusted character; otherwise rules is empty."""
    ensure_schema(conn)
    state = _evaluate_trust(conn, str(character_id))
    if not state["trusted"]:
        return {**state, "rules": []}
    return {**state, "rules": list_rules(conn, character_id, include_disabled=True)}


def is_trusted(conn: sqlite3.Connection, character_id: str) -> bool:
    """True only when stored rules are non-empty and match the active full-scope grant."""
    ensure_schema(conn)
    return bool(_evaluate_trust(conn, str(character_id))["trusted"])


def _message_exists(conn: sqlite3.Connection, session_id: str, message_id: str) -> bool:
    return conn.execute("SELECT 1 FROM messages WHERE session_id=? AND id=?", (session_id, message_id)).fetchone() is not None


def _version_from_row(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "session_id": row["session_id"],
        "message_id": row["message_id"],
        "variant": row["variant"],
        "content": row["content"],
        "revision": row["revision"],
        "updated_at": row["updated_at"],
    }


def get_message_version(conn: sqlite3.Connection, session_id: str, message_id: str, variant: str) -> dict[str, Any] | None:
    """Return one stored text variant, or None."""
    ensure_schema(conn)
    row = conn.execute(
        "SELECT * FROM message_text_versions WHERE session_id=? AND message_id=? AND variant=?",
        (str(session_id), str(message_id), variant),
    ).fetchone()
    return _version_from_row(row) if row is not None else None


def get_message_versions(conn: sqlite3.Connection, session_id: str, message_id: str) -> dict[str, dict[str, Any]]:
    """Return all stored variants for a message keyed by variant."""
    ensure_schema(conn)
    rows = conn.execute(
        "SELECT * FROM message_text_versions WHERE session_id=? AND message_id=? ORDER BY variant",
        (str(session_id), str(message_id)),
    ).fetchall()
    return {row["variant"]: _version_from_row(row) for row in rows}


def get_raw_message(conn: sqlite3.Connection, session_id: str, message_id: str) -> str | None:
    """Return the preserved raw text for a message, or None if never captured."""
    version = get_message_version(conn, session_id, message_id, "raw")
    return None if version is None else version["content"]


def _text(content: Any) -> str:
    if not isinstance(content, str):
        raise TypeError("message content must be a string")
    return content


def _revision(revision: Any) -> str:
    return "" if revision is None else str(revision)


def save_raw_message(
    conn: sqlite3.Connection,
    session_id: str,
    message_id: str,
    content: str,
    *,
    revision: str | None = "",
    replace: bool = False,
) -> dict[str, Any]:
    """Capture raw text once; existing raw is returned unchanged unless replace=True."""
    ensure_schema(conn)
    sid, mid, text = str(session_id), str(message_id), _text(content)
    rev = _revision(revision)
    with _write_tx(conn):
        if not _message_exists(conn, sid, mid):
            raise KeyError("message not found")
        existing = conn.execute(
            "SELECT * FROM message_text_versions WHERE session_id=? AND message_id=? AND variant='raw'",
            (sid, mid),
        ).fetchone()
        now = now_iso()
        if existing is None:
            conn.execute(
                "INSERT INTO message_text_versions(session_id, message_id, variant, content, revision, updated_at) VALUES(?,?,'raw',?,?,?)",
                (sid, mid, text, rev, now),
            )
        elif replace:
            conn.execute(
                "UPDATE message_text_versions SET content=?, revision=?, updated_at=? WHERE session_id=? AND message_id=? AND variant='raw'",
                (text, rev, now, sid, mid),
            )
        else:
            return _version_from_row(existing)
        row = conn.execute(
            "SELECT * FROM message_text_versions WHERE session_id=? AND message_id=? AND variant='raw'",
            (sid, mid),
        ).fetchone()
        return _version_from_row(row)


def save_derived_message(
    conn: sqlite3.Connection,
    session_id: str,
    message_id: str,
    variant: str,
    content: str,
    *,
    revision: str | None = "",
    raw_content: str | None = None,
) -> dict[str, Any]:
    """Upsert a display/stored variant without changing raw.

    If raw was never captured, raw_content is required and is captured first. If raw already
    exists, raw_content is ignored so derived writes can never replace the raw source.
    """
    ensure_schema(conn)
    sid, mid, text, rev = str(session_id), str(message_id), _text(content), _revision(revision)
    if variant not in DERIVED_VARIANTS:
        raise ValueError("variant must be 'display' or 'stored'")
    raw_text = None if raw_content is None else _text(raw_content)
    with _write_tx(conn):
        if not _message_exists(conn, sid, mid):
            raise KeyError("message not found")
        now = now_iso()
        raw_row = conn.execute(
            "SELECT 1 FROM message_text_versions WHERE session_id=? AND message_id=? AND variant='raw'",
            (sid, mid),
        ).fetchone()
        if raw_row is None:
            if raw_text is None:
                raise ValueError("raw message must be captured before saving derived variants")
            conn.execute(
                "INSERT INTO message_text_versions(session_id, message_id, variant, content, revision, updated_at) VALUES(?,?,'raw',?,'',?)",
                (sid, mid, raw_text, now),
            )
        conn.execute(
            """INSERT INTO message_text_versions(session_id, message_id, variant, content, revision, updated_at)
            VALUES(?,?,?,?,?,?)
            ON CONFLICT(session_id, message_id, variant) DO UPDATE SET
              content=excluded.content, revision=excluded.revision, updated_at=excluded.updated_at""",
            (sid, mid, variant, text, rev, now),
        )
        row = conn.execute(
            "SELECT * FROM message_text_versions WHERE session_id=? AND message_id=? AND variant=?",
            (sid, mid, variant),
        ).fetchone()
        return _version_from_row(row)


def delete_derived_messages(
    conn: sqlite3.Connection,
    session_id: str,
    message_id: str,
    variant: str | None = None,
) -> int:
    """Delete display/stored variants (all derived variants when variant is None), keeping raw."""
    ensure_schema(conn)
    if variant is not None and variant not in DERIVED_VARIANTS:
        raise ValueError("only derived variants can be deleted")
    variants = (variant,) if variant is not None else DERIVED_VARIANTS
    with _write_tx(conn):
        placeholders = ",".join("?" for _ in variants)
        cursor = conn.execute(
            f"DELETE FROM message_text_versions WHERE session_id=? AND message_id=? AND variant IN ({placeholders})",
            (str(session_id), str(message_id), *variants),
        )
        return int(cursor.rowcount or 0)
