"""Durable per-character card generation budgets stored in the caller's SQLite database.

This module is storage-only: it never invokes a model and never accepts or stores
prompts, completions, API credentials, lease tokens or other bearer secrets. The
tables contain only the trusted owner character id, normalized quota scope,
integer counters, UTC Unix-second audit timestamps and random 128-bit
reservation ids. The owner id is a quota key, not a secret; callers must not pass
a lease token as the owner.

API
---
``BudgetLimits(max_calls, max_input_chars, max_output_tokens)``
    Trusted non-negative per-scope limits (each at most ``2**63 - 1``); zero is
    valid and admits no new calls. Limits are supplied on every reservation, so
    lowering policy takes effect immediately without erasing stored usage.
``ensure_schema(conn)``
    Additive, idempotent table creation. Also sets a 30-second busy timeout and,
    when no transaction is active, enables WAL journaling. It is called lazily by
    the operations below and should also be called during application startup.
``day_scope(clock=None)``
    Return ``"day:YYYY-MM-DD"`` for the UTC date of the injected clock's current
    wall time. A clock returns an aware datetime or finite epoch seconds; naive
    datetimes are rejected. The default clock is the current UTC wall time.
``reserve(conn, owner, limits, *, day=None, input_chars, max_output_tokens, clock=None)``
    Atomically check and charge one call. ``day`` may be a normalized scope, an
    ISO date string or date/aware-datetime (converted to UTC), ``"lifetime"``,
    or None to derive the day from ``clock``. Returns ``Reservation`` whose
    ``id`` is the opaque random settlement handle and whose ``reserved_tokens``
    is the amount to charge if the call does not produce trusted usage.
    ``input_chars`` is a non-negative integer; ``max_output_tokens`` is the
    positive per-call reservation. A denial raises ``BudgetExceeded`` with
    ``code`` ``"call_budget_exhausted"``, ``"input_budget_exhausted"`` or
    ``"output_budget_exhausted"`` and changes nothing.
``settle(conn, reservation_id, *, actual_output_tokens, clock=None)``
    Finalize a reservation exactly once and return the updated ``Usage``.
    Committed output increases by the reported actual count, while the full
    reservation is removed from reserved output. Actual usage above the
    reservation is recorded verbatim, not clamped or refunded: committed output
    may then exceed the limit and all future reservations that do not fit are
    denied. Zero is valid and records no output. Unknown or already finalized
    ids raise ``ValueError`` without changing usage.
``get_usage(conn, owner, *, day=None, clock=None) -> Usage``
    Read one owner/scope snapshot; an untouched scope reports all counters as 0.

Accounting and recovery
-----------------------
A reservation immediately increments calls and input_chars and adds its output
allowance to reserved_tokens. Admission requires calls < max_calls, input used
plus this request <= max_input_chars, and committed + reserved + this request <=
max_output_tokens. Only settlement converts reserved output to committed
output. Errors, timeouts and cancellation must therefore be finalized explicitly
with ``actual_output_tokens=reservation.reserved_tokens`` to retain the full
charge; no exception is observed here. There is no automatic release, expiry or
cleanup: a worker that crashes after reserving leaves calls, input and reserved
output charged (fail-closed), and the unused reservation remains counted in its
scope. This is intentional; an explicit zero settlement is the only release.

Transactions and concurrency
----------------------------
The database serializes writers, including across processes. Without a caller
transaction each operation uses ``BEGIN IMMEDIATE`` and commits. Inside an
existing transaction it uses a uniquely named SAVEPOINT and leaves commit or
rollback to the caller; the caller-owned transaction must already hold its
write lock (for example via ``BEGIN IMMEDIATE`` or a prior write) for
concurrent admission. Use a file-backed database and call ``ensure_schema`` at
startup, before sharing it between workers. Invalid inputs raise ``ValueError``
and leave state unchanged; only real quota denials raise ``BudgetExceeded``.
"""
from __future__ import annotations

import math
import re
import sqlite3
import uuid
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import date, datetime, timezone
from typing import Any, Callable

BUSY_TIMEOUT_MS = 30_000
MAX_OWNER_CHARS = 256
MAX_RESERVATION_ID_CHARS = 128
MAX_SQLITE_INT = 2**63 - 1

_DAY_SCOPE_PREFIX = "day:"
_DATE_TEXT_RE = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}\Z")
_EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)

_SCHEMA = (
    """CREATE TABLE IF NOT EXISTS card_stage_usage (
      character_id TEXT NOT NULL,
      scope TEXT NOT NULL,
      calls INTEGER NOT NULL DEFAULT 0 CHECK (calls >= 0),
      input_chars INTEGER NOT NULL DEFAULT 0 CHECK (input_chars >= 0),
      output_tokens INTEGER NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
      reserved_tokens INTEGER NOT NULL DEFAULT 0 CHECK (reserved_tokens >= 0),
      PRIMARY KEY (character_id, scope)
    )""",
    """CREATE TABLE IF NOT EXISTS card_stage_budget_reservations (
      id TEXT PRIMARY KEY NOT NULL,
      character_id TEXT NOT NULL,
      scope TEXT NOT NULL,
      reserved_tokens INTEGER NOT NULL CHECK (reserved_tokens > 0),
      created_at INTEGER NOT NULL,
      finalized_at INTEGER,
      actual_output_tokens INTEGER CHECK (actual_output_tokens IS NULL OR actual_output_tokens >= 0),
      CHECK (
        (finalized_at IS NULL AND actual_output_tokens IS NULL)
        OR (finalized_at IS NOT NULL AND actual_output_tokens IS NOT NULL)
      )
    )""",
)


class BudgetExceeded(Exception):
    """A reservation was denied by quota; ``code`` is stable for gateway mapping."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = str(code)
        self.reason = self.code
        self.message = str(message)


@dataclass(frozen=True, slots=True)
class BudgetLimits:
    """Trusted per-scope allowances; changing them never rewrites stored counters."""

    max_calls: int
    max_input_chars: int
    max_output_tokens: int

    def __post_init__(self) -> None:
        _checked_int(self.max_calls, "max_calls", minimum=0)
        _checked_int(self.max_input_chars, "max_input_chars", minimum=0)
        _checked_int(self.max_output_tokens, "max_output_tokens", minimum=0)


@dataclass(frozen=True, slots=True)
class Reservation:
    """Admission receipt; ``reserved_tokens`` is the full charge for an unsettled failure."""

    id: str
    character_id: str
    scope: str
    reserved_tokens: int


@dataclass(frozen=True, slots=True)
class Usage:
    """One consistent usage snapshot; output still in use is committed plus reserved."""

    character_id: str
    scope: str
    calls: int = 0
    input_chars: int = 0
    output_tokens: int = 0
    reserved_tokens: int = 0


def _checked_int(value: Any, name: str, *, minimum: int) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value < minimum or value > MAX_SQLITE_INT:
        raise ValueError(f"{name} must be an integer between {minimum} and {MAX_SQLITE_INT}")
    return value


def _checked_owner(owner: Any) -> str:
    if (
        not isinstance(owner, str)
        or not owner.strip()
        or len(owner) > MAX_OWNER_CHARS
        or any(ord(ch) < 32 or ord(ch) == 127 for ch in owner)
    ):
        raise ValueError("owner must be a non-empty trusted character identifier without control characters")
    try:
        owner.encode("utf-8")
    except UnicodeEncodeError:
        raise ValueError("owner must be valid Unicode text") from None
    return owner


def _as_utc(moment: datetime) -> datetime:
    if moment.tzinfo is None or moment.utcoffset() is None:
        raise ValueError("datetime values must be timezone-aware")
    try:
        return moment.astimezone(timezone.utc)
    except (OverflowError, OSError, ValueError):
        raise ValueError("datetime is outside the supported UTC range") from None


def _utc_now(clock: Any = None) -> datetime:
    if clock is not None and not callable(clock):
        raise ValueError("clock must be callable")
    value = datetime.now(timezone.utc) if clock is None else clock()
    if isinstance(value, datetime):
        return _as_utc(value)
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError("clock must return a timezone-aware datetime or finite epoch seconds")
    try:
        stamp = float(value)
        if not math.isfinite(stamp):
            raise ValueError
        return datetime.fromtimestamp(stamp, timezone.utc)
    except (OverflowError, OSError, ValueError):
        raise ValueError("clock must return a timezone-aware datetime or finite epoch seconds") from None


def _epoch_seconds(moment: datetime) -> int:
    delta = moment - _EPOCH
    return delta.days * 86_400 + delta.seconds


def _day_from_utc(moment: datetime) -> str:
    return _DAY_SCOPE_PREFIX + moment.date().isoformat()


def day_scope(clock: Callable[[], Any] | None = None) -> str:
    """Return the normalized current-day scope for the injected UTC wall clock."""
    return _day_from_utc(_utc_now(clock))


def _normalize_day(day: Any) -> str:
    if isinstance(day, datetime):
        return _day_from_utc(_as_utc(day))
    if isinstance(day, date):
        return _DAY_SCOPE_PREFIX + day.isoformat()
    if not isinstance(day, str):
        raise ValueError("day must be a date, aware datetime, 'YYYY-MM-DD', 'day:YYYY-MM-DD' or 'lifetime'")
    if day == "lifetime":
        return day
    text = day[len(_DAY_SCOPE_PREFIX):] if day.startswith(_DAY_SCOPE_PREFIX) else day
    if not _DATE_TEXT_RE.fullmatch(text):
        raise ValueError("day must be a date, aware datetime, 'YYYY-MM-DD', 'day:YYYY-MM-DD' or 'lifetime'")
    try:
        date.fromisoformat(text)
    except ValueError:
        raise ValueError("day must contain a valid calendar date") from None
    return _DAY_SCOPE_PREFIX + text


def _scope_for(day: Any, clock: Any = None) -> str:
    return day_scope(clock) if day is None else _normalize_day(day)


def _configure(conn: sqlite3.Connection) -> None:
    conn.execute(f"PRAGMA busy_timeout = {BUSY_TIMEOUT_MS}")


@contextmanager
def _write_tx(conn: sqlite3.Connection):
    if conn.in_transaction:
        name = f"card_stage_budget_{uuid.uuid4().hex}"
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


def ensure_schema(conn: sqlite3.Connection) -> None:
    """Add the budget tables if absent; idempotent and safe inside a transaction."""
    _configure(conn)
    if not conn.in_transaction:
        row = conn.execute("PRAGMA journal_mode").fetchone()
        if row is None or str(row[0]).lower() != "wal":
            conn.execute("PRAGMA journal_mode = WAL")
    with _write_tx(conn):
        for statement in _SCHEMA:
            conn.execute(statement)


def _snapshot(conn: sqlite3.Connection, character_id: str, scope: str) -> Usage:
    row = conn.execute(
        "SELECT calls, input_chars, output_tokens, reserved_tokens"
        " FROM card_stage_usage WHERE character_id = ? AND scope = ?",
        (character_id, scope),
    ).fetchone()
    if row is None:
        return Usage(character_id=character_id, scope=scope)
    return Usage(
        character_id=character_id,
        scope=scope,
        calls=int(row[0]),
        input_chars=int(row[1]),
        output_tokens=int(row[2]),
        reserved_tokens=int(row[3]),
    )


def get_usage(
    conn: sqlite3.Connection,
    owner: str,
    *,
    day: date | datetime | str | None = None,
    clock: Callable[[], Any] | None = None,
) -> Usage:
    """Return the stored counters for one owner/scope, or a zero snapshot."""
    character_id = _checked_owner(owner)
    scope = _scope_for(day, clock)
    ensure_schema(conn)
    return _snapshot(conn, character_id, scope)


def reserve(
    conn: sqlite3.Connection,
    owner: str,
    limits: BudgetLimits,
    *,
    day: date | datetime | str | None = None,
    input_chars: int,
    max_output_tokens: int,
    clock: Callable[[], Any] | None = None,
) -> Reservation:
    """Atomically admit and charge one call, or raise BudgetExceeded without changing usage."""
    character_id = _checked_owner(owner)
    if not isinstance(limits, BudgetLimits):
        raise ValueError("limits must be BudgetLimits")
    requested_input = _checked_int(input_chars, "input_chars", minimum=0)
    requested_output = _checked_int(max_output_tokens, "max_output_tokens", minimum=1)
    now = _utc_now(clock)
    scope = _day_from_utc(now) if day is None else _normalize_day(day)
    created_at = _epoch_seconds(now)
    ensure_schema(conn)
    with _write_tx(conn):
        conn.execute(
            "INSERT INTO card_stage_usage(character_id, scope) VALUES(?, ?)"
            " ON CONFLICT(character_id, scope) DO NOTHING",
            (character_id, scope),
        )
        row = conn.execute(
            "SELECT calls, input_chars, output_tokens, reserved_tokens"
            " FROM card_stage_usage WHERE character_id = ? AND scope = ?",
            (character_id, scope),
        ).fetchone()
        calls, used_input, committed_output, reserved_output = (
            int(row[0]), int(row[1]), int(row[2]), int(row[3]),
        )
        if calls >= limits.max_calls:
            raise BudgetExceeded("call_budget_exhausted", "generation call budget exhausted")
        if used_input + requested_input > limits.max_input_chars:
            raise BudgetExceeded("input_budget_exhausted", "generation input character budget exhausted")
        if committed_output + reserved_output + requested_output > limits.max_output_tokens:
            raise BudgetExceeded("output_budget_exhausted", "generation output token budget exhausted")
        reservation_id = uuid.uuid4().hex
        conn.execute(
            "UPDATE card_stage_usage SET calls = calls + 1, input_chars = input_chars + ?,"
            " reserved_tokens = reserved_tokens + ? WHERE character_id = ? AND scope = ?",
            (requested_input, requested_output, character_id, scope),
        )
        conn.execute(
            "INSERT INTO card_stage_budget_reservations"
            " (id, character_id, scope, reserved_tokens, created_at) VALUES(?, ?, ?, ?, ?)",
            (reservation_id, character_id, scope, requested_output, created_at),
        )
    return Reservation(
        id=reservation_id,
        character_id=character_id,
        scope=scope,
        reserved_tokens=requested_output,
    )


def _checked_reservation_id(reservation_id: Any) -> str:
    if (
        not isinstance(reservation_id, str)
        or not reservation_id
        or len(reservation_id) > MAX_RESERVATION_ID_CHARS
        or any(ord(ch) < 32 or ord(ch) == 127 for ch in reservation_id)
    ):
        raise ValueError("reservation_id must be a reservation identifier")
    return reservation_id


def settle(
    conn: sqlite3.Connection,
    reservation_id: str,
    *,
    actual_output_tokens: int,
    clock: Callable[[], Any] | None = None,
) -> Usage:
    """Finalize a reservation once, committing actual output and releasing only its reserved hold."""
    rid = _checked_reservation_id(reservation_id)
    actual = _checked_int(actual_output_tokens, "actual_output_tokens", minimum=0)
    finalized_at = _epoch_seconds(_utc_now(clock))
    ensure_schema(conn)
    with _write_tx(conn):
        reservation = conn.execute(
            "SELECT character_id, scope, reserved_tokens, finalized_at"
            " FROM card_stage_budget_reservations WHERE id = ?",
            (rid,),
        ).fetchone()
        if reservation is None:
            raise ValueError("reservation is unknown")
        if reservation[3] is not None:
            raise ValueError("reservation is already finalized")
        character_id, scope, reserved = str(reservation[0]), str(reservation[1]), int(reservation[2])
        usage = conn.execute(
            "SELECT output_tokens, reserved_tokens FROM card_stage_usage"
            " WHERE character_id = ? AND scope = ?",
            (character_id, scope),
        ).fetchone()
        if usage is None or int(usage[1]) < reserved:
            raise ValueError("stored budget state is inconsistent")
        if int(usage[0]) + actual > MAX_SQLITE_INT:
            raise ValueError("output usage exceeds the supported integer range")
        cursor = conn.execute(
            "UPDATE card_stage_usage SET reserved_tokens = reserved_tokens - ?,"
            " output_tokens = output_tokens + ?"
            " WHERE character_id = ? AND scope = ? AND reserved_tokens >= ?",
            (reserved, actual, character_id, scope, reserved),
        )
        if cursor.rowcount != 1:
            raise ValueError("stored budget state is inconsistent")
        cursor = conn.execute(
            "UPDATE card_stage_budget_reservations SET finalized_at = ?, actual_output_tokens = ?"
            " WHERE id = ? AND finalized_at IS NULL",
            (finalized_at, actual, rid),
        )
        if cursor.rowcount != 1:
            raise ValueError("reservation is already finalized")
        updated = _snapshot(conn, character_id, scope)
    return updated


__all__ = [
    "BUSY_TIMEOUT_MS", "MAX_OWNER_CHARS", "MAX_RESERVATION_ID_CHARS", "MAX_SQLITE_INT",
    "BudgetExceeded", "BudgetLimits", "Reservation", "Usage",
    "ensure_schema", "day_scope", "reserve", "settle", "get_usage",
]
