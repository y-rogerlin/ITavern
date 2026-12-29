"""Declarative, validated variable actions for card widgets.

Widgets submit a plain JSON object to :func:`apply_card_action`; they never
submit macro templates or storage operations. Supported actions are ``set``
(and its alias ``choose``), ``inc``, ``delete`` and ``roll``. Variable names
are opaque literal keys using the persistence layer's naming rules, never
paths or expressions. Only the ``chat`` scope is allowed unless the server
explicitly widens ``allowed_scopes``; a payload can never widen its own scope.

Every call checks that the session exists, performs its reads and its single
``card_macro_state.apply_operations`` write inside one transaction, and returns
only the resulting variables for the acted-on scope. Outside a caller
transaction this module uses ``BEGIN IMMEDIATE``; inside one it uses a
SAVEPOINT, leaves COMMIT/ROLLBACK to the caller, and relies on the caller
having begun a write transaction for cross-connection serialization. Invalid
input raises ``ValueError`` with a stable message that never echoes names,
values, formulas or other payload data. SQLite failures propagate unchanged.
"""
from __future__ import annotations

import math
import re
import secrets
import sqlite3
import uuid
from collections.abc import Iterable
from contextlib import contextmanager
from dataclasses import dataclass
from typing import Any

from backend import card_macro_state

__all__ = ["apply_card_action", "load_card_state"]

MAX_INCREMENT_ABS = 1_000_000
MIN_DICE = 1
MAX_DICE = 20
MIN_SIDES = 2
MAX_SIDES = 1000
MAX_MODIFIER_ABS = 1000
MAX_FORMULA_CHARS = 32

_MISSING = object()
_SYSTEM_RANDOM = secrets.SystemRandom()

_ROLL_RE = re.compile(r"([1-9]\d*)d([1-9]\d*)([+-]\d+)?", re.ASCII | re.IGNORECASE)
_NUMBER_RE = re.compile(r"[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?", re.ASCII)
_INTEGER_RE = re.compile(r"[+-]?\d+", re.ASCII)

_ACTIONS = frozenset({"set", "choose", "inc", "delete", "roll"})
_FIELDS = {
    "set": frozenset({"action", "scope", "name", "value"}),
    "inc": frozenset({"action", "scope", "name", "by"}),
    "delete": frozenset({"action", "scope", "name"}),
    "roll": frozenset({"action", "scope", "name", "formula"}),
}


@dataclass(frozen=True)
class _Action:
    kind: str
    scope: str
    name: str | None = None
    value: Any = None
    by: int | float = 1
    formula: str | None = None


def _validate_session_id(session_id: Any) -> str:
    if not isinstance(session_id, str) or not session_id or "\x00" in session_id:
        raise ValueError("session_id must be a non-empty string without NUL characters")
    try:
        session_id.encode("utf-8")
    except UnicodeEncodeError:
        raise ValueError("session_id must be valid Unicode text") from None
    return session_id


def _normalize_allowed_scopes(values: Any) -> frozenset[str]:
    if isinstance(values, (str, bytes, bytearray)):
        raise ValueError("allowed_scopes must be an iterable of scope names")
    try:
        items = tuple(values)
    except TypeError:
        raise ValueError("allowed_scopes must be an iterable of scope names") from None
    allowed: set[str] = set()
    for item in items:
        if not isinstance(item, str) or item not in card_macro_state.SCOPES:
            raise ValueError("allowed_scopes contains an unsupported scope")
        allowed.add(item)
    return frozenset(allowed)


def _require_name(name: Any) -> str:
    if not isinstance(name, str) or not name:
        raise ValueError("variable name must be a non-empty string")
    if len(name) > card_macro_state.MAX_NAME_CHARS:
        raise ValueError("variable name exceeds the maximum length")
    if any(ord(char) < 0x20 or ord(char) == 0x7F for char in name):
        raise ValueError("variable name must not contain ASCII control characters")
    try:
        name.encode("utf-8")
    except UnicodeEncodeError:
        raise ValueError("variable name must be valid Unicode text") from None
    return name


def _require_increment(by: Any) -> int | float:
    if isinstance(by, bool) or not isinstance(by, (int, float)):
        raise ValueError("increment must be a finite number within +/-1000000")
    if isinstance(by, float) and not math.isfinite(by):
        raise ValueError("increment must be a finite number within +/-1000000")
    if abs(by) > MAX_INCREMENT_ABS:
        raise ValueError("increment must be a finite number within +/-1000000")
    return by


def _require_formula(formula: Any) -> str:
    if not isinstance(formula, str) or len(formula) > MAX_FORMULA_CHARS:
        raise ValueError("invalid dice formula")
    match = _ROLL_RE.fullmatch(formula)
    if match is None:
        raise ValueError("invalid dice formula")
    try:
        count = int(match.group(1))
        sides = int(match.group(2))
        modifier = int(match.group(3) or "0")
    except ValueError:
        raise ValueError("invalid dice formula") from None
    if not (
        MIN_DICE <= count <= MAX_DICE
        and MIN_SIDES <= sides <= MAX_SIDES
        and abs(modifier) <= MAX_MODIFIER_ABS
    ):
        raise ValueError("invalid dice formula")
    return formula


def _parse_payload(payload: Any, allowed: frozenset[str]) -> _Action:
    if not isinstance(payload, dict) or any(not isinstance(key, str) for key in payload):
        raise ValueError("payload must be a JSON object")
    raw_action = payload.get("action", _MISSING)
    if not isinstance(raw_action, str) or raw_action not in _ACTIONS:
        raise ValueError("unsupported card action")
    kind = "set" if raw_action == "choose" else raw_action
    if any(key not in _FIELDS[kind] for key in payload):
        raise ValueError("unsupported field for card action")

    scope = payload.get("scope", "chat")
    if not isinstance(scope, str) or scope not in card_macro_state.SCOPES:
        raise ValueError("unsupported variable scope")
    if scope not in allowed:
        raise ValueError("variable scope is not allowed")

    if kind == "roll":
        name = _require_name(payload["name"]) if "name" in payload else None
        formula = _require_formula(payload.get("formula", _MISSING))
        return _Action(kind=kind, scope=scope, name=name, formula=formula)

    name = _require_name(payload.get("name", _MISSING))
    if kind == "set":
        if "value" not in payload:
            raise ValueError("set action requires a value")
        return _Action(kind=kind, scope=scope, name=name, value=payload["value"])
    if kind == "inc":
        return _Action(
            kind=kind, scope=scope, name=name, by=_require_increment(payload.get("by", 1)),
        )
    return _Action(kind=kind, scope=scope, name=name)


def _coerce_inc_base(current: Any) -> int | float:
    if current is _MISSING or current is None or current == "":
        return 0
    if isinstance(current, bool):
        return int(current)
    if isinstance(current, int):
        return current
    if isinstance(current, float):
        if not math.isfinite(current):
            raise ValueError("cannot increment a non-numeric variable")
        return current
    if isinstance(current, str):
        text = current.strip()
        if not _NUMBER_RE.fullmatch(text):
            raise ValueError("cannot increment a non-numeric variable")
        if _INTEGER_RE.fullmatch(text):
            try:
                return int(text)
            except ValueError:
                raise ValueError("cannot increment a non-numeric variable") from None
        try:
            number = float(text)
        except (ValueError, OverflowError):
            raise ValueError("cannot increment a non-numeric variable") from None
        if not math.isfinite(number):
            raise ValueError("cannot increment a non-numeric variable")
        return number
    raise ValueError("cannot increment a non-numeric variable")


def _randbelow(upper: int, rng: Any) -> int:
    if rng is None:
        return _SYSTEM_RANDOM.randrange(upper)
    randrange = getattr(rng, "randrange", None)
    if callable(randrange):
        value = randrange(upper)
        if isinstance(value, bool) or not isinstance(value, int) or not 0 <= value < upper:
            raise ValueError("rng returned an invalid random value")
        return value
    if callable(rng):
        value = rng()
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            raise ValueError("rng returned an invalid random value")
        number = float(value)
        if not math.isfinite(number) or not 0 <= number < 1:
            raise ValueError("rng returned an invalid random value")
        return int(number * upper)
    raise ValueError("rng must be callable or provide randrange")


def _roll_total(formula: str, rng: Any) -> int:
    match = _ROLL_RE.fullmatch(formula)
    if match is None:
        raise ValueError("invalid dice formula")
    count = int(match.group(1))
    sides = int(match.group(2))
    total = int(match.group(3) or "0")
    for _ in range(count):
        total += 1 + _randbelow(sides, rng)
    return total


@contextmanager
def _atomic(conn: sqlite3.Connection):
    if conn.in_transaction:
        name = f"card_action_{uuid.uuid4().hex[:12]}"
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


def load_card_state(conn: sqlite3.Connection, session_id: str) -> dict[str, dict[str, Any]]:
    """Return fresh, safe ``{"chat": {...}, "globals": {...}}`` maps for rendering.

    Corrupt or over-limit stored rows are skipped by the persistence layer, as
    are rows beyond the scope limits, so one bad row cannot break card display.
    Globals are included for read-only rendering; actions are a separate call.
    """
    state = card_macro_state.load_variables(conn, session_id)
    return {"chat": dict(state["chat"]), "globals": dict(state["globals"])}


def apply_card_action(
    conn: sqlite3.Connection,
    session_id: str,
    payload: Any,
    *,
    allowed_scopes: Iterable[str] = ("chat",),
    rng: Any = None,
) -> dict[str, Any]:
    """Validate and atomically apply one declarative card action.

    ``set``/``choose`` store any JSON value within persistence limits, ``inc``
    adds a bounded numeric ``by`` (default 1), ``delete`` removes a key, and
    ``roll`` evaluates only ``NdS[+/-M]`` with 1-20 dice, 2-1000 sides and a
    modifier in [-1000, 1000]. A named roll stores its integer total; an
    unnamed roll only reports ``result``. ``rng=None`` uses ``SystemRandom``;
    tests may inject a callable returning a float in [0, 1) or an object with
    ``randrange(upper)``. Increments coerce numeric strings and booleans like
    the macro engine, default missing, null and empty values to zero, keep
    integral floats as ints, and reject non-numeric current values without
    changing state.

    Returns ``{"ok": True, "sessionId": session_id, "scope": scope,
    "variables": updated_map_for_scope, "changed": int}`` plus ``"result"``
    for rolls. Only the acted-on scope is returned; globals require an
    explicit server-side ``allowed_scopes`` entry.
    """
    sid = _validate_session_id(session_id)
    allowed = _normalize_allowed_scopes(allowed_scopes)
    action = _parse_payload(payload, allowed)
    roll_total = _roll_total(action.formula, rng) if action.kind == "roll" else None

    with _atomic(conn):
        row = conn.execute("SELECT 1 FROM sessions WHERE id = ?", (sid,)).fetchone()
        if row is None:
            raise ValueError("session not found")
        if action.kind == "roll":
            if action.name is None:
                ops: list[dict[str, Any]] = []
            else:
                ops = [{
                    "op": "set", "scope": action.scope, "name": action.name,
                    "value": roll_total,
                }]
        elif action.kind == "set":
            ops = [{
                "op": "set", "scope": action.scope, "name": action.name,
                "value": action.value,
            }]
        elif action.kind == "delete":
            ops = [{"op": "delete", "scope": action.scope, "name": action.name}]
        else:
            current = card_macro_state.load_variables(conn, sid, strict=True)[action.scope]
            base = _coerce_inc_base(current.get(action.name, _MISSING))
            try:
                result: int | float = base + action.by
            except (OverflowError, ValueError):
                raise ValueError("increment result must be finite") from None
            if isinstance(result, float):
                if not math.isfinite(result):
                    raise ValueError("increment result must be finite")
                if result.is_integer():
                    result = int(result)
            ops = [{
                "op": "set", "scope": action.scope, "name": action.name,
                "value": result,
            }]
        updated, changed = card_macro_state.apply_operations(
            conn, sid, ops, allowed_scopes=allowed,
        )

    response: dict[str, Any] = {
        "ok": True,
        "sessionId": sid,
        "scope": action.scope,
        "variables": updated[action.scope],
        "changed": changed,
    }
    if action.kind == "roll":
        response["result"] = roll_total
    return response
