"""Consent storage for scripts embedded in character cards.

This module is storage and policy only: it never executes, evaluates, or returns
script bodies. Inventory exposes whitelisted metadata (id, name, enabled, byte
size) and a SHA-256 fingerprint over canonical script data. Approval is layered:
the global switch must be on, a per-character grant must exist, its fingerprint
must still match the card's current scripts, and the scope must be available.
Global off pauses grants without forgetting them; card changes make old grants
stale and are lazily marked revoked on the next read.
"""
from __future__ import annotations

import hashlib
import json
import re
import sqlite3
import uuid
from contextlib import contextmanager
from typing import Any

from backend.database.connection import now_iso

RUNTIME_PROTOCOL = "itavern-card-script-runtime/1"
SCOPES = ("isolated", "connected")
ACTIVE_SCOPE = "isolated"
ACTIVE_NETWORK_POLICY = "none"
MAX_NAME_CHARS = 160
MAX_ID_CHARS = 128
_MAX_DECODE_DEPTH = 4

# Inline scripts live in regex replacement strings as HTML script tags. The regex
# is intentionally case-insensitive and whitespace tolerant; the whole replacement
# string is hashed so any edit to the executable payload invalidates consent.
_INLINE_SCRIPT_RE = re.compile(r"<\s*script\b", re.IGNORECASE)

_SCHEMA = (
    """CREATE TABLE IF NOT EXISTS card_script_global (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
      updated_at TEXT
    )""",
    """CREATE TABLE IF NOT EXISTS card_script_grants (
      character_id TEXT PRIMARY KEY REFERENCES characters(id) ON DELETE CASCADE,
      fingerprint TEXT NOT NULL,
      scope TEXT NOT NULL DEFAULT 'isolated' CHECK (scope IN ('isolated', 'connected')),
      network_policy TEXT NOT NULL DEFAULT 'none',
      granted_at TEXT NOT NULL,
      revoked_at TEXT
    )""",
)


class GrantError(Exception):
    """Refused consent operation with a stable HTTP-friendly code."""

    def __init__(self, status: int, code: str, message: str):
        super().__init__(message)
        self.status = int(status)
        self.code = code
        self.message = message


class ScriptLeaseError(PermissionError):
    """Raised by assert_runtime_lease when no active consent exists."""

    def __init__(self, reason: str, character_id: str):
        super().__init__(f"card script lease denied: {reason}")
        self.reason = reason
        self.code = reason
        self.character_id = character_id


@contextmanager
def _write_tx(conn: sqlite3.Connection):
    if conn.in_transaction:
        name = f"card_script_{uuid.uuid4().hex[:12]}"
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


# ---------------- inventory (metadata + fingerprint only) ----------------

def _reject_constant(_token: str) -> Any:
    raise ValueError("non-standard JSON constant")


def _decode(value: Any) -> Any:
    """Unwrap JSON text that encodes a container (bounded, never raises)."""
    node = value
    for _ in range(3):
        if not isinstance(node, str):
            break
        text = node.strip()
        if not text or text[0] not in '{["':
            break
        try:
            parsed = json.loads(text, parse_constant=_reject_constant)
        except Exception:
            break
        if parsed is node:
            break
        node = parsed
    return node


def _looks_like_script(node: Any) -> bool:
    return isinstance(node, dict) and (node.get("type") == "script" or "content" in node)


def _scripts_from_container(value: Any, depth: int = 0) -> list[dict]:
    if depth > _MAX_DECODE_DEPTH:
        return []
    node = _decode(value)
    out: list[dict] = []
    if isinstance(node, list):
        for item in node:
            item = _decode(item)
            if isinstance(item, dict):
                if "scripts" in item and not _looks_like_script(item):
                    out.extend(_scripts_from_container(item["scripts"], depth + 1))
                else:
                    out.append(item)
            elif isinstance(item, list) and len(item) == 2 and item[0] == "scripts":
                out.extend(_scripts_from_container(item[1], depth + 1))
        return out
    if isinstance(node, dict):
        if _looks_like_script(node):
            return [node]
        if "scripts" in node:
            return _scripts_from_container(node["scripts"], depth + 1)
        for item in node.values():
            item = _decode(item)
            if _looks_like_script(item):
                out.append(item)
    return out


def _extract_tavern_scripts(value: Any) -> list[dict]:
    """Read TavernHelper scripts from list-of-pairs, dict, direct list, or JSON text."""
    node = _decode(value)
    if isinstance(node, dict):
        if "scripts" in node and not _looks_like_script(node):
            return _scripts_from_container(node["scripts"])
        if _looks_like_script(node):
            return [node]
        return []
    if not isinstance(node, list):
        return []
    out: list[dict] = []
    for item in node:
        item = _decode(item)
        if isinstance(item, dict):
            if "scripts" in item and not _looks_like_script(item):
                out.extend(_scripts_from_container(item["scripts"]))
            elif _looks_like_script(item):
                out.append(item)
        elif isinstance(item, list) and len(item) == 2 and isinstance(item[0], str) and item[0] == "scripts":
            out.extend(_scripts_from_container(item[1]))
    return out


def _extension_dicts(source: Any) -> list[dict]:
    """Find extension dictionaries in a preserved card, wrapper, or extensions blob."""
    root = _decode(source)
    out: list[dict] = []

    def walk(node: Any, depth: int) -> None:
        if depth > _MAX_DECODE_DEPTH or len(out) >= 32:
            return
        node = _decode(node)
        if isinstance(node, dict):
            ext = _decode(node.get("extensions"))
            if isinstance(ext, dict):
                out.append(ext)
            inner = _decode(node.get("data"))
            if isinstance(inner, dict):
                walk(inner, depth + 1)
            if "tavern_helper" in node or "regex_scripts" in node:
                out.append(node)
        elif isinstance(node, list):
            for item in node[:64]:
                if isinstance(item, (dict, list, str)):
                    walk(item, depth + 1)

    walk(root, 0)
    return out


def _regex_rules(value: Any) -> list[dict]:
    node = _decode(value)
    if isinstance(node, list):
        return [item for raw in node if isinstance((item := _decode(raw)), dict)]
    if isinstance(node, dict):
        if any(isinstance(node.get(key), str) for key in ("replaceString", "replace_string", "replace")):
            return [node]
        return [item for raw in node.values() if isinstance((item := _decode(raw)), dict)]
    return []


def _replacement_text(rule: dict) -> str | None:
    for key in ("replaceString", "replace_string", "replace"):
        value = rule.get(key)
        if isinstance(value, str):
            return value
    return None


def _card_regex_replacements(extension_dicts: list[dict]) -> list[str]:
    for ext in extension_dicts:
        if "regex_scripts" not in ext:
            continue
        replacements = []
        for rule in _regex_rules(ext.get("regex_scripts")):
            text = _replacement_text(rule)
            if text is not None:
                replacements.append(text)
        if replacements:
            return replacements
    return []


def _stored_regex_replacements(conn: sqlite3.Connection, character_id: str) -> list[str]:
    """Replacement strings from the regex store (imported card rules plus manual ones)."""
    try:
        if not conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='character_regex_scripts'").fetchone():
            return []
        rows = conn.execute(
            "SELECT replace_string FROM character_regex_scripts WHERE character_id=? ORDER BY position",
            (str(character_id),),
        ).fetchall()
    except sqlite3.Error:
        return []
    return [row[0] for row in rows if isinstance(row[0], str) and row[0]]


def _extract_inventory(conn: sqlite3.Connection, character_id: str, raw_json: Any, extensions_json: Any) -> dict:
    """Raw script records and inline replacement strings, held only in memory for hashing."""
    extensions = _extension_dicts(raw_json)
    extensions += _extension_dicts(extensions_json)
    scripts: list[dict] = []
    for ext in extensions:
        if "tavern_helper" not in ext:
            continue
        scripts = _extract_tavern_scripts(ext.get("tavern_helper"))
        if scripts:
            break
    replacements = _card_regex_replacements(extensions)
    seen = set(replacements)
    extra: list[str] = []
    for text in _stored_regex_replacements(conn, character_id):
        if text not in seen:
            seen.add(text)
            extra.append(text)
    inline = [text for text in replacements + extra if _INLINE_SCRIPT_RE.search(text)]
    inline_count = sum(len(_INLINE_SCRIPT_RE.findall(text)) for text in inline)
    return {"scripts": scripts, "inline": inline, "inline_count": inline_count}


def _fingerprint(character_id: str, inventory: dict) -> str | None:
    scripts = inventory["scripts"]
    inline = inventory["inline"]
    if not scripts and not inline:
        return None
    payload = {
        "protocol": RUNTIME_PROTOCOL,
        "characterId": str(character_id),
        "scripts": scripts,
        "inlineScripts": inline,
    }
    canonical = json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=True)
    return hashlib.sha256(canonical.encode("utf-8", "surrogatepass")).hexdigest()


def _clean_text(value: Any, fallback: str, limit: int) -> str:
    if value is None:
        text = ""
    elif isinstance(value, str):
        text = value
    else:
        text = str(value)
    text = "".join(" " if ord(ch) < 32 or ord(ch) == 127 else ch for ch in text).strip()
    return (text or fallback)[:limit]


def _script_enabled(record: dict) -> bool:
    if record.get("disabled") is True:
        return False
    if "enabled" in record:
        return bool(record.get("enabled"))
    if "disable" in record:
        return not bool(record.get("disable"))
    return True


def _script_metadata(record: dict, index: int) -> dict:
    raw_id = record.get("id", record.get("scriptId", record.get("uuid")))
    if raw_id is None or isinstance(raw_id, (dict, list)) or not str(raw_id).strip():
        raw_id = f"script-{index}"
    content = record.get("content")
    if isinstance(content, str):
        size = len(content.encode("utf-8", "surrogatepass"))
    elif content is None:
        size = 0
    else:
        size = len(json.dumps(content, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=True).encode("utf-8", "surrogatepass"))
    return {
        "id": _clean_text(raw_id, f"script-{index}", MAX_ID_CHARS),
        "name": _clean_text(record.get("name", record.get("scriptName")), "未命名脚本", MAX_NAME_CHARS),
        "enabled": _script_enabled(record),
        "size": size,
    }


# ---------------- schema + queries ----------------

def ensure_schema(conn: sqlite3.Connection) -> None:
    """Create additive consent tables and the default-off global row if absent."""
    for statement in _SCHEMA:
        conn.execute(statement)
    conn.execute("INSERT OR IGNORE INTO card_script_global(id, enabled, updated_at) VALUES(1, 0, NULL)")


def _global_enabled(conn: sqlite3.Connection) -> bool:
    row = conn.execute("SELECT enabled FROM card_script_global WHERE id=1").fetchone()
    return bool(row and row[0])


def _global_updated_at(conn: sqlite3.Connection) -> str | None:
    row = conn.execute("SELECT updated_at FROM card_script_global WHERE id=1").fetchone()
    return row[0] if row and row[0] is not None else None


def _character_row(conn: sqlite3.Connection, character_id: str):
    return conn.execute(
        "SELECT id, name, raw_json, extensions_json FROM characters WHERE id=?",
        (str(character_id),),
    ).fetchone()


def _grant_row(conn: sqlite3.Connection, character_id: str):
    return conn.execute(
        "SELECT character_id, fingerprint, scope, network_policy, granted_at, revoked_at FROM card_script_grants WHERE character_id=?",
        (str(character_id),),
    ).fetchone()


def _mark_stale_revoked(conn: sqlite3.Connection, character_id: str, grant, current_fingerprint: str | None):
    """Best-effort: stamp revoked_at when the stored grant no longer matches the card."""
    if grant is None or grant["revoked_at"]:
        return grant
    if current_fingerprint is not None and str(grant["fingerprint"]) == current_fingerprint:
        return grant
    try:
        with _write_tx(conn):
            conn.execute(
                "UPDATE card_script_grants SET revoked_at=? WHERE character_id=? AND revoked_at IS NULL",
                (now_iso(), str(character_id)),
            )
    except sqlite3.Error:
        return grant
    return _grant_row(conn, character_id) or grant


def _evaluate(fingerprint: str | None, global_enabled: bool, grant) -> dict:
    if fingerprint is None:
        return {"status": "ineligible", "active": False, "reason": "no_scripts"}
    if grant is None:
        return {"status": "grant_required", "active": False, "reason": "not_granted"}
    if str(grant["fingerprint"] or "") != fingerprint:
        return {"status": "stale", "active": False, "reason": "fingerprint_mismatch"}
    if grant["revoked_at"]:
        return {"status": "revoked", "active": False, "reason": "revoked"}
    if grant["scope"] != ACTIVE_SCOPE or (grant["network_policy"] or "") != ACTIVE_NETWORK_POLICY:
        return {"status": "unavailable", "active": False, "reason": "not_available"}
    if not global_enabled:
        return {"status": "paused", "active": False, "reason": "global_disabled"}
    return {"status": "active", "active": True, "reason": "active"}


def _item_for_row(conn: sqlite3.Connection, row, global_enabled: bool) -> dict:
    cid = str(row["id"])
    inventory = _extract_inventory(conn, cid, row["raw_json"], row["extensions_json"])
    fingerprint = _fingerprint(cid, inventory)
    grant = _grant_row(conn, cid)
    if grant is not None and (fingerprint is None or str(grant["fingerprint"] or "") != fingerprint):
        grant = _mark_stale_revoked(conn, cid, grant, fingerprint)
    state = _evaluate(fingerprint, global_enabled, grant)
    scripts = [_script_metadata(record, index) for index, record in enumerate(inventory["scripts"])]
    return {
        "characterId": cid,
        "name": _clean_text(row["name"], "未命名角色", MAX_NAME_CHARS),
        "eligible": fingerprint is not None,
        "status": state["status"],
        "active": state["active"],
        "reason": state["reason"],
        "fingerprint": fingerprint,
        "scope": grant["scope"] if grant is not None else None,
        "networkPolicy": grant["network_policy"] if grant is not None else None,
        "grantedFingerprint": grant["fingerprint"] if grant is not None else None,
        "grantedAt": grant["granted_at"] if grant is not None else None,
        "revokedAt": grant["revoked_at"] if grant is not None else None,
        "scriptCount": len(scripts),
        "enabledScriptCount": sum(1 for item in scripts if item["enabled"]),
        "inlineScriptCount": inventory["inline_count"],
        "scripts": scripts,
    }


def get_policy(conn: sqlite3.Connection) -> dict:
    return {"globalEnabled": _global_enabled(conn)}


def list_cards(conn: sqlite3.Connection) -> list[dict]:
    """Safe inventory + consent status for every character; never includes script bodies."""
    global_enabled = _global_enabled(conn)
    rows = conn.execute("SELECT id, name, raw_json, extensions_json FROM characters ORDER BY created_at, id").fetchall()
    return [_item_for_row(conn, row, global_enabled) for row in rows]


def api_state(conn: sqlite3.Connection) -> dict:
    return {
        "globalEnabled": _global_enabled(conn),
        "globalUpdatedAt": _global_updated_at(conn),
        "items": list_cards(conn),
    }


def set_global(conn: sqlite3.Connection, enabled: bool, confirm: bool = False) -> dict:
    """Flip the master switch. Enabling requires confirm=True; disabling never does."""
    if not isinstance(enabled, bool):
        raise GrantError(400, "invalid_request", "enabled must be a boolean")
    if enabled and confirm is not True:
        raise GrantError(400, "confirm_required", "confirm: true is required to enable card scripts")
    with _write_tx(conn):
        row = conn.execute("SELECT enabled FROM card_script_global WHERE id=1").fetchone()
        if row is None:
            conn.execute(
                "INSERT INTO card_script_global(id, enabled, updated_at) VALUES(1, ?, ?)",
                (1 if enabled else 0, now_iso()),
            )
        elif bool(row[0]) != enabled:
            conn.execute(
                "UPDATE card_script_global SET enabled=?, updated_at=? WHERE id=1",
                (1 if enabled else 0, now_iso()),
            )
    return {"globalEnabled": _global_enabled(conn), "updatedAt": _global_updated_at(conn)}


def grant_script(conn: sqlite3.Connection, character_id: str, expected_fingerprint: str, scope: str = "isolated", confirm: bool = True) -> dict:
    """Grant consent for exactly the current scripts, isolated only. Returns the safe card item."""
    if confirm is not True:
        raise GrantError(400, "confirm_required", "confirm: true is required to grant card scripts")
    if not isinstance(scope, str) or scope not in SCOPES:
        raise GrantError(400, "invalid_scope", "scope must be isolated or connected")
    if not isinstance(expected_fingerprint, str) or not expected_fingerprint:
        raise GrantError(400, "invalid_fingerprint", "expected fingerprint is required")
    if scope != ACTIVE_SCOPE:
        raise GrantError(409, "not_available", "connected scope is not available")
    cid = str(character_id)
    with _write_tx(conn):
        row = _character_row(conn, cid)
        if row is None:
            raise GrantError(404, "character_not_found", "character not found")
        inventory = _extract_inventory(conn, cid, row["raw_json"], row["extensions_json"])
        fingerprint = _fingerprint(cid, inventory)
        if fingerprint is None:
            raise GrantError(409, "no_scripts", "character has no grantable scripts")
        if expected_fingerprint != fingerprint:
            raise GrantError(409, "fingerprint_mismatch", "fingerprint does not match the current card scripts")
        if not _global_enabled(conn):
            raise GrantError(409, "global_disabled", "card scripts are disabled globally")
        conn.execute(
            """INSERT INTO card_script_grants(character_id, fingerprint, scope, network_policy, granted_at, revoked_at)
               VALUES(?, ?, ?, ?, ?, NULL)
               ON CONFLICT(character_id) DO UPDATE SET
                 fingerprint=excluded.fingerprint, scope=excluded.scope, network_policy=excluded.network_policy,
                 granted_at=excluded.granted_at, revoked_at=NULL""",
            (cid, fingerprint, scope, ACTIVE_NETWORK_POLICY, now_iso()),
        )
    return _item_for_row(conn, row, True)


def revoke_script(conn: sqlite3.Connection, character_id: str, confirm: bool = True) -> dict:
    """Revoke a card grant (idempotent, allowed while globally paused). Returns the safe card item."""
    if confirm is not True:
        raise GrantError(400, "confirm_required", "confirm: true is required to revoke card scripts")
    cid = str(character_id)
    with _write_tx(conn):
        row = _character_row(conn, cid)
        if row is None:
            raise GrantError(404, "character_not_found", "character not found")
        grant = _grant_row(conn, cid)
        if grant is not None and not grant["revoked_at"]:
            conn.execute(
                "UPDATE card_script_grants SET revoked_at=? WHERE character_id=? AND revoked_at IS NULL",
                (now_iso(), cid),
            )
    return _item_for_row(conn, _character_row(conn, cid) or row, _global_enabled(conn))


def effective_for_character(conn: sqlite3.Connection, character_id: str) -> dict:
    """Authoritative consent check for one card: {active, scope, reason, fingerprint}."""
    cid = str(character_id)
    row = _character_row(conn, cid)
    if row is None:
        return {"active": False, "scope": None, "reason": "unknown_character", "fingerprint": None}
    inventory = _extract_inventory(conn, cid, row["raw_json"], row["extensions_json"])
    fingerprint = _fingerprint(cid, inventory)
    grant = _grant_row(conn, cid)
    if grant is not None and (fingerprint is None or str(grant["fingerprint"] or "") != fingerprint):
        grant = _mark_stale_revoked(conn, cid, grant, fingerprint)
    state = _evaluate(fingerprint, _global_enabled(conn), grant)
    return {
        "active": state["active"],
        "scope": grant["scope"] if state["active"] and grant is not None else None,
        "reason": state["reason"],
        "fingerprint": fingerprint,
    }


def assert_runtime_lease(conn: sqlite3.Connection, character_id: str, fingerprint: str | None = None, scope: str | None = None) -> dict:
    """Raise ScriptLeaseError unless consent is currently active (and matches any supplied lease)."""
    state = effective_for_character(conn, character_id)
    if not state["active"]:
        raise ScriptLeaseError(state["reason"], str(character_id))
    if fingerprint is not None and fingerprint != state["fingerprint"]:
        raise ScriptLeaseError("fingerprint_mismatch", str(character_id))
    if scope is not None and scope != state["scope"]:
        raise ScriptLeaseError("scope_mismatch", str(character_id))
    return state
