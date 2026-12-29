"""Durable macro variable state for card rendering (SQLite, additive schema).

Integration
-----------
1. Before building the prompt / calling ``render_macros``, load the persisted
   snapshot on the same connection::

       from backend.card_macro_state import load_variables, apply_operations

       variables = load_variables(conn, session_id)   # {"chat": {...}, "globals": {...}}
       rendered, operations = render_macros(text, char=char, context=context, variables=variables)

2. Only after rendering succeeded, persist the engine's authoritative ordered
   write log. Prefer calling this inside the same connection and transaction
   that already saves the assistant message, so the message and its variable
   writes commit or roll back together::

       updated, changed = apply_operations(conn, session_id, operations["ops"])

   ``operations["sets"]`` / ``operations["deletes"]`` are only a net summary; do
   not replay them. If rendering raises, apply nothing. Load again on the next
   render rather than trusting ``updated`` across turns.
3. ``apply_operations`` is atomic: without a surrounding transaction it uses
   ``BEGIN IMMEDIATE`` and commits; inside a caller transaction it uses a
   SAVEPOINT and leaves COMMIT/ROLLBACK to the caller. Any invalid operation or
   limit violation raises ``ValueError`` with a generic message (never the
   value) and leaves both scopes unchanged.

Scopes and limits
-----------------
* ``chat`` lives in ``session_variables`` keyed by ``(session_id, name)`` and is
  removed by ``ON DELETE CASCADE`` when the session is deleted. The connection
  must have ``PRAGMA foreign_keys = ON`` (as ``backend.database.connection``
  does). ``globals`` lives in ``global_variables`` keyed by ``name`` and is
  shared by all sessions.
* Values are plain JSON: null, boolean, finite number, string, list, or object
  with string keys. Tuples, sets, bytes, non-finite floats and non-string object
  keys are rejected. Storage is canonical compact JSON (sorted object keys, no
  whitespace) so equal values always serialize identically.
* Per scope: at most ``MAX_KEYS_PER_SCOPE`` names, each canonical value at most
  ``MAX_VALUE_JSON_CHARS`` characters, and at most ``MAX_TOTAL_JSON_CHARS``
  characters in total. Names are non-empty, at most ``MAX_NAME_CHARS``
  characters, and contain no ASCII control characters. Values and names must be
  valid Unicode (no lone surrogates). Limits are measured in characters of the
  canonical JSON text and are checked against the final state after replaying
  the whole batch in order (so set-then-delete leaves no trace and does not
  count as a change).

Reading and repair
------------------
``load_variables`` is deliberately fault-tolerant for rendering: a stored row
with malformed JSON, a disallowed value, a bad name or over-limit size is
skipped, as are rows beyond the scope limits (rows are visited in name order),
so one corrupt row cannot brick a conversation. ``load_variables(..., strict=True)``
and ``apply_operations`` instead raise ``ValueError`` when stored state is
invalid; ``apply_operations`` never writes on top of state it could not read.
``reset_variables`` removes raw rows for repair or explicit user reset. None of
these functions log names or values.
"""
from __future__ import annotations

import json
import math
import sqlite3
import uuid
from collections.abc import Iterable, Mapping
from contextlib import contextmanager
from typing import Any

from backend.database.connection import now_iso

SCOPES = ("chat", "globals")
MAX_NAME_CHARS = 128
MAX_KEYS_PER_SCOPE = 256
MAX_VALUE_JSON_CHARS = 32768
MAX_TOTAL_JSON_CHARS = 262144
MAX_VALUE_DEPTH = 32

_MISSING = object()
_INVALID_STORED = "stored variable state is invalid or exceeds persistence limits"

_SCHEMA = (
    """CREATE TABLE IF NOT EXISTS session_variables (
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      value_json TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (session_id, name)
    )""",
    """CREATE TABLE IF NOT EXISTS global_variables (
      name TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )""",
)


def ensure_schema(conn: sqlite3.Connection) -> None:
    """Create the additive variable tables if absent; safe to call repeatedly."""
    for statement in _SCHEMA:
        conn.execute(statement)


@contextmanager
def _write_tx(conn: sqlite3.Connection):
    if conn.in_transaction:
        name = f"card_macro_{uuid.uuid4().hex[:12]}"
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


def _require_utf8(text: str, message: str) -> None:
    try:
        text.encode("utf-8")
    except UnicodeEncodeError:
        raise ValueError(message) from None


def _validate_session_id(session_id: Any) -> str:
    if not isinstance(session_id, str) or not session_id or "\x00" in session_id:
        raise ValueError("session_id must be a non-empty string without NUL characters")
    _require_utf8(session_id, "session_id must be valid Unicode text")
    return session_id


def _validate_name(name: Any) -> str:
    if not isinstance(name, str) or not name:
        raise ValueError("variable name must be a non-empty string")
    if len(name) > MAX_NAME_CHARS:
        raise ValueError("variable name exceeds the maximum length")
    if any(ord(char) < 0x20 or ord(char) == 0x7F for char in name):
        raise ValueError("variable name must not contain ASCII control characters")
    _require_utf8(name, "variable name must be valid Unicode text")
    return name


def _validate_json_value(value: Any, depth: int = 0) -> None:
    if value is None or isinstance(value, bool) or isinstance(value, str):
        if isinstance(value, str):
            _require_utf8(value, "variable strings must be valid Unicode text")
        return
    if isinstance(value, int):
        return
    if isinstance(value, float):
        if not math.isfinite(value):
            raise ValueError("variable numbers must be finite")
        return
    if isinstance(value, list):
        if depth >= MAX_VALUE_DEPTH:
            raise ValueError("variable value exceeds the maximum nesting depth")
        for item in value:
            _validate_json_value(item, depth + 1)
        return
    if isinstance(value, dict):
        if depth >= MAX_VALUE_DEPTH:
            raise ValueError("variable value exceeds the maximum nesting depth")
        for key, item in value.items():
            if not isinstance(key, str):
                raise ValueError("variable objects must use string keys")
            _require_utf8(key, "variable object keys must be valid Unicode text")
            _validate_json_value(item, depth + 1)
        return
    raise ValueError("variable value must be a JSON scalar, list, or object")


def _encode_value(value: Any) -> str:
    """Validate a Python value and return its canonical JSON text."""
    _validate_json_value(value)
    try:
        encoded = json.dumps(
            value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False,
        )
    except (TypeError, ValueError, OverflowError, RecursionError):
        raise ValueError("variable value is not representable as JSON") from None
    if len(encoded) > MAX_VALUE_JSON_CHARS:
        raise ValueError("variable value exceeds the maximum serialized length")
    return encoded


def _decode_stored(raw: Any) -> str:
    """Return canonical JSON text for a stored value or raise ValueError."""
    if not isinstance(raw, str) or len(raw) > MAX_VALUE_JSON_CHARS:
        raise ValueError("invalid stored value")

    def _reject_constant(_token: str) -> Any:
        raise ValueError("invalid stored value")

    try:
        value = json.loads(raw, parse_constant=_reject_constant)
        encoded = _encode_value(value)
    except (TypeError, ValueError, OverflowError, RecursionError):
        raise ValueError("invalid stored value") from None
    return encoded


def _read_scope(
    conn: sqlite3.Connection, *, session_id: str, scope: str, strict: bool,
) -> dict[str, str]:
    if scope == "chat":
        rows = conn.execute(
            "SELECT name, value_json FROM session_variables WHERE session_id=? ORDER BY name",
            (session_id,),
        ).fetchall()
    else:
        rows = conn.execute("SELECT name, value_json FROM global_variables ORDER BY name").fetchall()
    state: dict[str, str] = {}
    total = 0
    for row in rows:
        try:
            name = _validate_name(row[0])
            encoded = _decode_stored(row[1])
        except ValueError:
            if strict:
                raise ValueError(_INVALID_STORED) from None
            continue
        if len(state) >= MAX_KEYS_PER_SCOPE or total + len(encoded) > MAX_TOTAL_JSON_CHARS:
            if strict:
                raise ValueError(_INVALID_STORED)
            continue
        state[name] = encoded
        total += len(encoded)
    return state


def _check_scope_limits(state: Mapping[str, str]) -> None:
    if len(state) > MAX_KEYS_PER_SCOPE:
        raise ValueError("variable scope exceeds the maximum number of keys")
    if sum(len(encoded) for encoded in state.values()) > MAX_TOTAL_JSON_CHARS:
        raise ValueError("variable scope exceeds the maximum total serialized size")


def _materialize(state: Mapping[str, str]) -> dict[str, Any]:
    return {name: json.loads(state[name]) for name in sorted(state)}


def _load(
    conn: sqlite3.Connection, session_id: str, *, strict: bool,
) -> dict[str, dict[str, Any]]:
    return {
        "chat": _materialize(_read_scope(conn, session_id=session_id, scope="chat", strict=strict)),
        "globals": _materialize(_read_scope(conn, session_id=session_id, scope="globals", strict=strict)),
    }


def load_variables(
    conn: sqlite3.Connection, session_id: str, *, strict: bool = False,
) -> dict[str, dict[str, Any]]:
    """Return ``{"chat": {...}, "globals": {...}}`` for ``session_id``.

    Missing scopes or an unknown session yield empty maps. With ``strict=False``
    (default) corrupt/oversize stored rows are skipped; with ``strict=True`` any
    invalid stored row raises ``ValueError``. Returned dicts are fresh copies.
    """
    sid = _validate_session_id(session_id)
    ensure_schema(conn)
    return _load(conn, sid, strict=strict)


def _normalize_scopes(values: Any, field: str) -> frozenset[str]:
    if isinstance(values, (str, bytes, bytearray)):
        raise ValueError(f"{field} must be an iterable of scope names")
    try:
        items = tuple(values)
    except TypeError:
        raise ValueError(f"{field} must be an iterable of scope names") from None
    for item in items:
        if not isinstance(item, str) or item not in SCOPES:
            raise ValueError(f"{field} contains an unsupported scope")
    return frozenset(items)


def _stage_operations(ops: Any, allowed: frozenset[str]) -> list[tuple[str, str, str, str | None]]:
    if isinstance(ops, (Mapping, str, bytes, bytearray)):
        raise ValueError("ops must be an iterable of variable operations")
    try:
        iterator = iter(ops)
    except TypeError:
        raise ValueError("ops must be an iterable of variable operations") from None
    staged: list[tuple[str, str, str, str | None]] = []
    for op in iterator:
        if not isinstance(op, Mapping):
            raise ValueError("each variable operation must be a mapping")
        kind = op.get("op", _MISSING)
        if kind not in ("set", "delete"):
            raise ValueError("unsupported variable operation")
        scope = op.get("scope", _MISSING)
        if not isinstance(scope, str) or scope not in SCOPES:
            raise ValueError("unsupported variable scope")
        if scope not in allowed:
            raise ValueError("variable operation scope is not allowed")
        name = _validate_name(op.get("name", _MISSING))
        if kind == "set":
            if "value" not in op:
                raise ValueError("set operation requires a value")
            staged.append(("set", scope, name, _encode_value(op["value"])))
        else:
            staged.append(("delete", scope, name, None))
    return staged


def apply_operations(
    conn: sqlite3.Connection,
    session_id: str,
    ops: Iterable[Mapping[str, Any]],
    *,
    allowed_scopes: Iterable[str] = SCOPES,
) -> tuple[dict[str, dict[str, Any]], int]:
    """Atomically replay the engine's ordered ``ops`` log for ``session_id``.

    Each op is ``{"op": "set", "scope": "chat"|"globals", "name": str, "value": any}``
    or ``{"op": "delete", "scope": ..., "name": str}``. Ops are replayed strictly
    in order (last write to a name wins); only the net difference from the
    previously persisted state is written to SQLite. Only scopes listed in
    ``allowed_scopes`` may be touched. Unknown ops/scopes, missing fields,
    non-JSON or non-finite values, bad names, disallowed scopes and over-limit
    final states raise ``ValueError`` and roll back the whole batch.

    Returns ``(updated_maps, changed)`` where ``updated_maps`` has the same shape
    as ``load_variables`` and ``changed`` is the number of persisted variable
    keys whose canonical value was inserted, replaced or removed. Setting an
    identical value or deleting an absent name is not a change. Globals ops work
    even when no session row exists; a chat op for an unknown session raises
    ``sqlite3.IntegrityError`` and rolls back.
    """
    sid = _validate_session_id(session_id)
    allowed = _normalize_scopes(allowed_scopes, "allowed_scopes")
    staged = _stage_operations(ops, allowed)
    ensure_schema(conn)
    with _write_tx(conn):
        initial: dict[str, dict[str, str]] = {}
        current: dict[str, dict[str, str]] = {}
        for scope in SCOPES:
            state = _read_scope(conn, session_id=sid, scope=scope, strict=True)
            initial[scope] = dict(state)
            current[scope] = state
        changed = 0
        if staged:
            for kind, scope, name, encoded in staged:
                if kind == "set":
                    current[scope][name] = encoded  # type: ignore[assignment]
                else:
                    current[scope].pop(name, None)
            for scope in SCOPES:
                _check_scope_limits(current[scope])
            updated_at = now_iso()
            for scope in SCOPES:
                for name in sorted(set(initial[scope]) | set(current[scope])):
                    before = initial[scope].get(name, _MISSING)
                    after = current[scope].get(name, _MISSING)
                    if before == after:
                        continue
                    if scope == "chat":
                        if after is _MISSING:
                            conn.execute(
                                "DELETE FROM session_variables WHERE session_id=? AND name=?",
                                (sid, name),
                            )
                        else:
                            conn.execute(
                                "INSERT INTO session_variables(session_id, name, value_json, updated_at)"
                                " VALUES (?, ?, ?, ?) ON CONFLICT(session_id, name) DO UPDATE SET"
                                " value_json=excluded.value_json, updated_at=excluded.updated_at",
                                (sid, name, after, updated_at),
                            )
                    elif after is _MISSING:
                        conn.execute("DELETE FROM global_variables WHERE name=?", (name,))
                    else:
                        conn.execute(
                            "INSERT INTO global_variables(name, value_json, updated_at) VALUES (?, ?, ?)"
                            " ON CONFLICT(name) DO UPDATE SET"
                            " value_json=excluded.value_json, updated_at=excluded.updated_at",
                            (name, after, updated_at),
                        )
                    changed += 1
        updated = {
            "chat": _materialize(current["chat"]),
            "globals": _materialize(current["globals"]),
        }
    return updated, changed


def reset_variables(
    conn: sqlite3.Connection, session_id: str, *, scopes: Iterable[str] = SCOPES,
) -> int:
    """Delete persisted variables and return the number of raw rows removed.

    ``scopes=("chat",)`` clears only this session's variables; ``("globals",)``
    clears globals for every session; the default clears both. Invalid stored
    rows are removed too (useful for repair). The session row is not deleted.
    """
    sid = _validate_session_id(session_id)
    targets = _normalize_scopes(scopes, "scopes")
    ensure_schema(conn)
    removed = 0
    with _write_tx(conn):
        for scope in SCOPES:
            if scope not in targets:
                continue
            if scope == "chat":
                cursor = conn.execute("DELETE FROM session_variables WHERE session_id=?", (sid,))
            else:
                cursor = conn.execute("DELETE FROM global_variables")
            removed += int(cursor.rowcount or 0)
    return removed
