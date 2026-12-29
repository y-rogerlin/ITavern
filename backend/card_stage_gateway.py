"""Read-only Card Stage host snapshot gateway (protocol 1).

This module is the trusted host boundary for the first Card Stage gate. It never
runs JavaScript, accepts no card-supplied command, and returns no write handle.
A lease is a random 256-bit bearer capability; only its SHA-256 digest is stored.
The raw token is returned once by ``issue_snapshot`` and is then presented to
``resolve_lease`` / ``get_snapshot``. Tokens are never put into error text.

Contract (all coordinates camelCase, timestamps UTC ISO-8601)::

    lease:  {protocolVersion:"1", kind:"card-stage.lease", lease:{...}, leaseToken}
    snap:   {protocolVersion:"1", kind:"card-stage.snapshot", readOnly:true,
             lease:{...}, character:{kind:"character",...},
             persona:{kind:"persona",...}, chat:{kind:"chat",...},
             variables:{kind:"variables", chat:{...}},
             lorebook:{kind:"lorebook", books:[...]}}

Scope of v1:
* A lease is issued only for the session's own card (``sessions.character_id``
  must equal the character). Blank and other-card sessions are refused. Core
  sessions have no multi-character participant table, so no other binding is
  guessed. A new lease supersedes active leases for the same card and chat.
* Snapshot reads only the associated session's persisted messages, the card's
  safe identity fields/avatar digest, the selected persona name/description,
  chat-scope macro variables, and books directly linked to this card. Global
  variables, global/unlinked books, regex output, prompts, provider/config data,
  message usage/meta, script bodies and extensions are excluded. Global scopes
  need their own future grant.
* Messages are the latest contiguous suffix of at most ``MAX_MESSAGES`` with the
  active swipe text only, newest kept first under ``MAX_MESSAGE_BYTES`` measured
  as compact UTF-8 JSON of each projected message. Older messages are omitted
  whole and flagged; content is never rewritten or truncated. Attachments, when
  the media tables exist, expose only id/kind/basename/mime for blocks targeting
  the message, never bytes or prompts.
* Lorebook entries are from character-linked books only and carry base fields
  plus allowlisted secondary keys/depth. They are bounded by entry count and
  projected entry bytes. Omitted data is always reported by flags/counts.
* Core persistence has no branch parent column; branched chats are copied into
  independent sessions. ``chat.branch`` therefore reports lineage as unavailable
  rather than inventing a parent, and only this session is returned.
* ``get_snapshot`` and ``resolve_lease`` do not revoke, update or create rows or
  tables. Revocation and expiry cleanup are explicit write helpers. Revoking or
  re-granting consent through the host API bulk-revokes the card's leases; direct
  callers of the grant store should call ``revoke_leases`` before re-granting.
  Grant deactivation also fails closed immediately on every resolve.
"""
from __future__ import annotations

import hashlib
import json
import math
import re
import secrets
import sqlite3
import time
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from typing import Any

from backend import card_macro_state, card_script_grants

PROTOCOL_VERSION = "1"
LEASE_KIND = "card-stage.lease"
SNAPSHOT_KIND = "card-stage.snapshot"
CHARACTER_KIND = "character"
PERSONA_KIND = "persona"
CHAT_KIND = "chat"
VARIABLES_KIND = "variables"
LOREBOOK_KIND = "lorebook"
LOREBOOK_BOOK_KIND = "lorebook.book"
LOREBOOK_ENTRY_KIND = "lorebook.entry"
KINDS = (
    CHARACTER_KIND,
    PERSONA_KIND,
    CHAT_KIND,
    VARIABLES_KIND,
    LOREBOOK_KIND,
)
LEASE_HEADER = "X-Card-Stage-Lease"

MIN_TTL_SECONDS = 1
MAX_TTL_SECONDS = 300
DEFAULT_TTL_SECONDS = 60
MAX_MESSAGES = 200
MAX_MESSAGE_BYTES = 2 * 1024 * 1024
MAX_LOREBOOK_ENTRIES = 512
MAX_LOREBOOK_BYTES = 4 * 1024 * 1024
MAX_ATTACHMENTS_PER_MESSAGE = 16
MAX_NAME_CHARS = 512
_DEFAULT_PERSONA_NAME = "\u65c5\u4eba"

_TOKEN_RE = re.compile(r"^[A-Za-z0-9_-]{43}$")
_AVATAR_MIME_BY_SUFFIX = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
}

_SCHEMA = (
    """CREATE TABLE IF NOT EXISTS card_stage_leases (
      id TEXT PRIMARY KEY,
      character_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      epoch INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      revoked_at TEXT,
      max_actions INTEGER DEFAULT 0
    )""",
    "CREATE INDEX IF NOT EXISTS idx_card_stage_leases_character ON card_stage_leases(character_id, session_id)",
    "CREATE INDEX IF NOT EXISTS idx_card_stage_leases_expires ON card_stage_leases(expires_at)",
)


class StageLeaseError(PermissionError):
    """Refused Card Stage lease operation with a stable, token-free code."""

    def __init__(self, code: str, message: str, *, status: int = 403):
        super().__init__(message)
        self.code = str(code)
        self.reason = self.code
        self.message = str(message)
        self.status = int(status)


def _invalid_request(message: str) -> StageLeaseError:
    return StageLeaseError("invalid_request", message, status=400)


def _validate_id(value: Any, label: str) -> str:
    if not isinstance(value, str) or not value or len(value) > 256 or "\x00" in value:
        raise _invalid_request(f"{label} must be a non-empty string without NUL characters")
    return value


def _validate_ttl(ttl_seconds: Any) -> int:
    if isinstance(ttl_seconds, bool) or not isinstance(ttl_seconds, int):
        raise _invalid_request("ttl_seconds must be an integer between 1 and 300")
    if not MIN_TTL_SECONDS <= ttl_seconds <= MAX_TTL_SECONDS:
        raise _invalid_request("ttl_seconds must be between 1 and 300")
    return ttl_seconds


def _now_epoch(now: Any = None) -> float:
    if now is None:
        value = time.time()
    elif isinstance(now, bool):
        raise _invalid_request("now must be an epoch time or ISO-8601 timestamp")
    elif isinstance(now, (int, float)):
        value = float(now)
    elif isinstance(now, datetime):
        parsed = now if now.tzinfo is not None else now.replace(tzinfo=timezone.utc)
        value = parsed.timestamp()
    elif isinstance(now, str):
        text = now.strip()
        if not text:
            raise _invalid_request("now must be an epoch time or ISO-8601 timestamp")
        try:
            parsed = datetime.fromisoformat(text[:-1] + "+00:00" if text.endswith(("Z", "z")) else text)
        except ValueError:
            raise _invalid_request("now must be an epoch time or ISO-8601 timestamp") from None
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=timezone.utc)
        value = parsed.timestamp()
    else:
        raise _invalid_request("now must be an epoch time or ISO-8601 timestamp")
    if not math.isfinite(value):
        raise _invalid_request("now must be finite")
    return value


def _iso(epoch: float) -> str:
    return datetime.fromtimestamp(epoch, timezone.utc).isoformat(timespec="microseconds")


def _parse_iso(value: Any) -> float | None:
    if not isinstance(value, str) or not value:
        return None
    text = value.strip()
    try:
        parsed = datetime.fromisoformat(text[:-1] + "+00:00" if text.endswith(("Z", "z")) else text)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    try:
        epoch = parsed.timestamp()
    except (OverflowError, OSError, ValueError):
        return None
    return epoch if math.isfinite(epoch) else None


def _token_digest(raw_token: Any) -> str | None:
    if not isinstance(raw_token, str) or not _TOKEN_RE.fullmatch(raw_token):
        return None
    return hashlib.sha256(raw_token.encode("ascii")).hexdigest()


def _table_exists(conn: sqlite3.Connection, name: str) -> bool:
    return conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (name,)
    ).fetchone() is not None


def _columns(conn: sqlite3.Connection, table: str) -> set[str]:
    return {str(row[1]) for row in conn.execute(f"PRAGMA table_info({table})").fetchall()}


@contextmanager
def _write_tx(conn: sqlite3.Connection):
    if conn.in_transaction:
        name = f"card_stage_{uuid.uuid4().hex[:12]}"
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
    """Create the additive lease table/indexes if absent; safe to call repeatedly."""
    for statement in _SCHEMA:
        conn.execute(statement)


def _session_row(conn: sqlite3.Connection, session_id: str):
    return conn.execute(
        "SELECT id, character_id, title FROM sessions WHERE id=?", (session_id,)
    ).fetchone()


def _require_association(conn: sqlite3.Connection, character_id: str, session_id: str):
    row = _session_row(conn, session_id)
    if row is None:
        raise StageLeaseError("session_not_found", "session not found", status=404)
    if row["character_id"] is None or str(row["character_id"]) != character_id:
        raise StageLeaseError(
            "session_not_associated",
            "character is not the session's bound card",
            status=403,
        )
    return row


def _grant_state(conn: sqlite3.Connection, character_id: str, *, read_only: bool = False) -> dict:
    try:
        if not read_only:
            return card_script_grants.effective_for_character(conn, character_id)
        # effective_for_character lazily stamps a stale grant revoked. Resolve must
        # not write, so evaluate the same policy with the grant store's read helpers.
        row = card_script_grants._character_row(conn, character_id)
        if row is None:
            return {"active": False, "scope": None, "reason": "unknown_character", "fingerprint": None}
        inventory = card_script_grants._extract_inventory(conn, character_id, row["raw_json"], row["extensions_json"])
        fingerprint = card_script_grants._fingerprint(character_id, inventory)
        grant = card_script_grants._grant_row(conn, character_id)
        state = card_script_grants._evaluate(fingerprint, card_script_grants._global_enabled(conn), grant)
        return {
            "active": state["active"],
            "scope": grant["scope"] if state["active"] and grant is not None else None,
            "reason": state["reason"],
            "fingerprint": fingerprint,
        }
    except sqlite3.Error:
        return {"active": False, "scope": None, "reason": "grant_unavailable", "fingerprint": None}


def issue_snapshot(
    conn: sqlite3.Connection,
    character_id: str,
    session_id: str,
    ttl_seconds: int = DEFAULT_TTL_SECONDS,
    *,
    now: Any = None,
) -> dict:
    """Mint a lease for the bound card/chat and return the raw token exactly once.

    Refuses unless the session is bound to this character and consent is
    effectively active. Starting a lease for a chat supersedes its prior active
    leases. Only a SHA-256 token digest is persisted.
    """
    cid = _validate_id(character_id, "character_id")
    sid = _validate_id(session_id, "session_id")
    ttl = _validate_ttl(ttl_seconds)
    issued_epoch = _now_epoch(now)
    _require_association(conn, cid, sid)
    state = _grant_state(conn, cid)
    if not state.get("active"):
        reason = str(state.get("reason") or "grant_inactive")
        status = 404 if reason == "unknown_character" else 403
        raise StageLeaseError(reason, "card stage snapshot requires active card consent", status=status)
    fingerprint = state.get("fingerprint")
    if not isinstance(fingerprint, str) or not fingerprint:
        raise StageLeaseError("grant_inactive", "card consent has no active fingerprint")

    raw_token = secrets.token_urlsafe(32)
    digest = hashlib.sha256(raw_token.encode("ascii")).hexdigest()
    created_at = _iso(issued_epoch)
    expires_at = _iso(issued_epoch + ttl)
    with _write_tx(conn):
        ensure_schema(conn)
        # One live host view per card/chat; a new issue or re-mount supersedes old leases.
        conn.execute(
            "UPDATE card_stage_leases SET revoked_at=?, epoch=epoch+1 WHERE character_id=? AND session_id=? AND revoked_at IS NULL",
            (created_at, cid, sid),
        )
        row = conn.execute(
            "SELECT COALESCE(MAX(epoch), 0) FROM card_stage_leases WHERE character_id=?", (cid,)
        ).fetchone()
        epoch = int(row[0] or 0) + 1
        conn.execute(
            """INSERT INTO card_stage_leases(id, character_id, session_id, fingerprint, epoch, created_at, expires_at, revoked_at, max_actions)
               VALUES(?, ?, ?, ?, ?, ?, ?, NULL, 0)""",
            (digest, cid, sid, fingerprint, epoch, created_at, expires_at),
        )
    lease = {
        "id": digest,
        "kind": LEASE_KIND,
        "characterId": cid,
        "sessionId": sid,
        "epoch": epoch,
        "issuedAt": created_at,
        "expiresAt": expires_at,
        "maxActions": 0,
    }
    return {
        "protocolVersion": PROTOCOL_VERSION,
        "kind": LEASE_KIND,
        "lease": lease,
        "leaseToken": raw_token,
    }


def _lease_from_row(row) -> dict:
    return {
        "id": str(row["id"]),
        "kind": LEASE_KIND,
        "characterId": str(row["character_id"]),
        "sessionId": str(row["session_id"]),
        "epoch": int(row["epoch"]),
        "issuedAt": str(row["created_at"]),
        "expiresAt": str(row["expires_at"]),
        "maxActions": int(row["max_actions"] or 0),
    }


def resolve_lease(
    conn: sqlite3.Connection,
    raw_token: str,
    character_id: str,
    session_id: str,
    *,
    now: Any = None,
) -> dict:
    """Validate a bearer token for this card/chat without changing database state."""
    cid = _validate_id(character_id, "character_id")
    sid = _validate_id(session_id, "session_id")
    current_epoch = _now_epoch(now)
    digest = _token_digest(raw_token)
    if digest is None or not _table_exists(conn, "card_stage_leases"):
        raise StageLeaseError("invalid_lease", "card stage lease is invalid", status=403)
    row = conn.execute(
        """SELECT id, character_id, session_id, fingerprint, epoch, created_at, expires_at, revoked_at, max_actions
           FROM card_stage_leases WHERE id=?""",
        (digest,),
    ).fetchone()
    if row is None:
        raise StageLeaseError("invalid_lease", "card stage lease is invalid", status=403)
    if str(row["character_id"]) != cid or str(row["session_id"]) != sid:
        raise StageLeaseError("lease_mismatch", "card stage lease does not belong to this character and chat", status=403)
    if row["revoked_at"] is not None:
        raise StageLeaseError("lease_revoked", "card stage lease was revoked", status=403)
    expires_epoch = _parse_iso(row["expires_at"])
    if expires_epoch is None:
        raise StageLeaseError("invalid_lease", "card stage lease is invalid", status=403)
    if current_epoch >= expires_epoch:
        raise StageLeaseError("lease_expired", "card stage lease has expired", status=403)
    _require_association(conn, cid, sid)
    state = _grant_state(conn, cid, read_only=True)
    if not state.get("active"):
        reason = str(state.get("reason") or "grant_inactive")
        status = 404 if reason == "unknown_character" else 403
        raise StageLeaseError(reason, "card consent is no longer active", status=status)
    if state.get("fingerprint") != row["fingerprint"]:
        raise StageLeaseError("fingerprint_mismatch", "card consent no longer matches this lease", status=403)
    return _lease_from_row(row)


def revoke_lease(conn: sqlite3.Connection, raw_token: str, *, now: Any = None) -> bool:
    """Revoke one lease by raw token. Idempotent; returns whether a live lease changed."""
    digest = _token_digest(raw_token)
    if digest is None or not _table_exists(conn, "card_stage_leases"):
        return False
    revoked_at = _iso(_now_epoch(now))
    with _write_tx(conn):
        cursor = conn.execute(
            "UPDATE card_stage_leases SET revoked_at=?, epoch=epoch+1 WHERE id=? AND revoked_at IS NULL",
            (revoked_at, digest),
        )
    return bool(cursor.rowcount)


def revoke_leases(
    conn: sqlite3.Connection,
    character_id: str,
    *,
    session_id: str | None = None,
    now: Any = None,
) -> int:
    """Revoke all live leases for a card (optionally one chat); returns count changed."""
    cid = _validate_id(character_id, "character_id")
    if session_id is not None:
        session_id = _validate_id(session_id, "session_id")
    if not _table_exists(conn, "card_stage_leases"):
        return 0
    revoked_at = _iso(_now_epoch(now))
    with _write_tx(conn):
        if session_id is None:
            cursor = conn.execute(
                "UPDATE card_stage_leases SET revoked_at=?, epoch=epoch+1 WHERE character_id=? AND revoked_at IS NULL",
                (revoked_at, cid),
            )
        else:
            cursor = conn.execute(
                "UPDATE card_stage_leases SET revoked_at=?, epoch=epoch+1 WHERE character_id=? AND session_id=? AND revoked_at IS NULL",
                (revoked_at, cid, session_id),
            )
    return int(cursor.rowcount or 0)


def purge_expired_leases(conn: sqlite3.Connection, *, now: Any = None) -> int:
    """Delete expired or revoked lease rows. Active unexpired leases are untouched."""
    current_epoch = _now_epoch(now)
    if not _table_exists(conn, "card_stage_leases"):
        return 0
    with _write_tx(conn):
        rows = conn.execute(
            "SELECT id, expires_at, revoked_at FROM card_stage_leases"
        ).fetchall()
        doomed = []
        for row in rows:
            expires_epoch = _parse_iso(row["expires_at"])
            if row["revoked_at"] is not None or expires_epoch is None or current_epoch >= expires_epoch:
                doomed.append(str(row["id"]))
        for digest in doomed:
            conn.execute("DELETE FROM card_stage_leases WHERE id=?", (digest,))
    return len(doomed)


# ---------------- snapshot projections (reads only) ----------------

def _json_loads(value: Any, default: Any) -> Any:
    if not isinstance(value, str) or not value:
        return default
    try:
        return json.loads(value)
    except (ValueError, TypeError, RecursionError):
        return default


def _clean_label(value: Any, limit: int = MAX_NAME_CHARS) -> str:
    if not isinstance(value, str):
        return ""
    text = "".join(" " if ord(ch) < 32 or ord(ch) == 127 else ch for ch in value).strip()
    return text[:limit]


def _character_projection(conn: sqlite3.Connection, character_id: str) -> dict:
    row = conn.execute(
        "SELECT id, name, raw_json, extensions_json, avatar FROM characters WHERE id=?",
        (character_id,),
    ).fetchone()
    if row is None:
        raise StageLeaseError("unknown_character", "character not found", status=404)
    raw = _json_loads(row["raw_json"], {})
    raw = raw if isinstance(raw, dict) else {}
    inner = raw.get("data") if isinstance(raw.get("data"), dict) else raw
    raw_ext = inner.get("extensions") if isinstance(inner.get("extensions"), dict) else {}
    extensions = _json_loads(row["extensions_json"], {})
    extensions = extensions if isinstance(extensions, dict) else {}
    nickname = inner.get("nickname") if isinstance(inner.get("nickname"), str) else raw.get("nickname")
    talk_raw = raw_ext.get(
        "talkativeness",
        inner.get("talkativeness", raw.get("talkativeness", extensions.get("talkativeness", 0.5))),
    )
    try:
        talkativeness = float(talk_raw)
    except (TypeError, ValueError):
        talkativeness = 0.5
    if isinstance(talk_raw, bool) or not math.isfinite(talkativeness):
        talkativeness = 0.5
    talkativeness = min(1.0, max(0.0, talkativeness))

    avatar_raw = row["avatar"] if isinstance(row["avatar"], str) and row["avatar"] else ""
    avatar_bytes = avatar_raw.encode("utf-8", "surrogatepass")
    mime = None
    if avatar_raw.startswith("data:"):
        header = avatar_raw[5:].split(",", 1)[0]
        candidate = header.split(";", 1)[0].strip().lower()
        if candidate.startswith("image/") and len(candidate) <= 80:
            mime = candidate
    elif avatar_raw:
        suffix = avatar_raw.split("?", 1)[0].lower().rsplit(".", 1)[-1] if "." in avatar_raw.split("?", 1)[0] else ""
        mime = _AVATAR_MIME_BY_SUFFIX.get("." + suffix)
    return {
        "kind": CHARACTER_KIND,
        "id": str(row["id"]),
        "name": _clean_label(row["name"]),
        "nickname": _clean_label(nickname if isinstance(nickname, str) else ""),
        "talkativeness": talkativeness,
        "avatar": {
            "present": bool(avatar_raw),
            "bytes": len(avatar_bytes),
            "sha256": hashlib.sha256(avatar_bytes).hexdigest() if avatar_raw else None,
            "mime": mime,
        },
    }


def _persona_projection(conn: sqlite3.Connection) -> dict:
    settings: dict = {}
    if _table_exists(conn, "settings"):
        row = conn.execute("SELECT data_json FROM settings WHERE id=1").fetchone()
        if row is not None:
            loaded = _json_loads(row[0], {})
            if isinstance(loaded, dict):
                settings = loaded
    flat = settings.get("settings") if isinstance(settings.get("settings"), dict) else {}
    top = settings.get("persona") if isinstance(settings.get("persona"), dict) else {}
    name = (
        top.get("name") or flat.get("personaName") or flat.get("userName") or flat.get("user_name")
        or settings.get("personaName") or settings.get("userName") or _DEFAULT_PERSONA_NAME
    )
    description = (
        top.get("description") or flat.get("personaDescription") or flat.get("persona")
        or settings.get("personaDescription") or ""
    )
    name_text = str(name).strip() or _DEFAULT_PERSONA_NAME
    return {"kind": PERSONA_KIND, "name": name_text, "description": str(description or "")}


def _load_chat_variables(conn: sqlite3.Connection, session_id: str) -> dict:
    # Only invoke the macro loader on a fully initialized pair of tables; both
    # exist after host init, and load_variables itself only issues no-op IF NOT EXISTS.
    if not (_table_exists(conn, "session_variables") and _table_exists(conn, "global_variables")):
        return {}
    try:
        loaded = card_macro_state.load_variables(conn, session_id, strict=False)
    except sqlite3.Error:
        return {}
    chat = loaded.get("chat") if isinstance(loaded, dict) else {}
    return chat if isinstance(chat, dict) else {}


def _attachments_for_message(conn: sqlite3.Connection, session_id: str, message_id: str, media_ready: bool) -> list[dict]:
    if not media_ready:
        return []
    rows = conn.execute(
        """SELECT b.id, b.kind, j.output_filename, j.input_filename, j.output_mime, j.input_mime
           FROM chat_media_blocks b JOIN chat_media_jobs j ON j.id=b.job_id
           WHERE b.session_id=? AND b.target_message_id=?
           ORDER BY b.order_index, b.id LIMIT ?""",
        (session_id, message_id, MAX_ATTACHMENTS_PER_MESSAGE),
    ).fetchall()
    out = []
    for row in rows:
        raw_name = row["output_filename"] or row["input_filename"] or ""
        name = str(raw_name).replace("\\", "/").rsplit("/", 1)[-1]
        name = _clean_label(name, 160)
        mime = str(row["output_mime"] or row["input_mime"] or "")[:100]
        out.append({
            "id": str(row["id"]),
            "kind": str(row["kind"]),
            "name": name,
            "mime": mime,
        })
    return out


def _project_message(row, ordinal: int, attachments: list[dict]) -> dict:
    candidates = _json_loads(row["candidates_json"], [""])
    if not isinstance(candidates, list) or not candidates:
        candidates = [""]
    texts = [item if isinstance(item, str) else ("" if item is None else str(item)) for item in candidates]
    try:
        raw_index = int(row["active_swipe"] if row["active_swipe"] is not None else 0)
    except (TypeError, ValueError):
        raw_index = 0
    swipe_index = max(0, min(raw_index, len(texts) - 1))
    return {
        "id": str(row["id"]),
        "index": ordinal,
        "sequence": int(row["sequence"]),
        "role": str(row["role"]),
        "content": texts[swipe_index],
        "swipeIndex": swipe_index,
        "swipeCount": len(texts),
        "included": bool(row["included"]),
        "stopped": bool(row["stopped"]),
        "createdAt": str(row["created_at"]),
        "updatedAt": str(row["updated_at"]),
        "attachments": attachments,
    }


def _compact_bytes(value: Any) -> int:
    return len(json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8"))


def _chat_projection(conn: sqlite3.Connection, session_id: str, session_row, character_id: str) -> tuple[dict, str]:
    title = _clean_label(session_row["title"], 400) if session_row["title"] is not None else ""
    total = int(conn.execute("SELECT COUNT(*) FROM messages WHERE session_id=?", (session_id,)).fetchone()[0])
    rows = conn.execute(
        """SELECT id, sequence, role, candidates_json, active_swipe, included, stopped, created_at, updated_at
           FROM messages WHERE session_id=? ORDER BY sequence DESC LIMIT ?""",
        (session_id, MAX_MESSAGES),
    ).fetchall()
    ascending = list(reversed(rows))
    first_ordinal = total - len(ascending)
    media_ready = _table_exists(conn, "chat_media_blocks") and _table_exists(conn, "chat_media_jobs")
    remaining = MAX_MESSAGE_BYTES
    used = 0
    selected: list[dict] = []
    for offset in range(len(ascending) - 1, -1, -1):
        row = ascending[offset]
        ordinal = first_ordinal + offset
        attachments = _attachments_for_message(conn, session_id, str(row["id"]), media_ready)
        projected = _project_message(row, ordinal, attachments)
        size = _compact_bytes(projected)
        if size > remaining:
            break
        selected.append(projected)
        remaining -= size
        used += size
    selected.reverse()
    returned = len(selected)
    omitted = total - returned
    return {
        "kind": CHAT_KIND,
        "sessionId": session_id,
        "characterId": character_id,
        "title": title,
        "branch": {"isBranch": None, "parentSessionId": None, "lineageStored": False},
        "messages": selected,
        "totalMessages": total,
        "returnedMessages": returned,
        "omittedMessages": omitted,
        "truncated": omitted > 0,
        "oldestIndex": selected[0]["index"] if selected else None,
        "newestIndex": selected[-1]["index"] if selected else None,
        "messageBytes": used,
        "maxMessages": MAX_MESSAGES,
        "maxMessageBytes": MAX_MESSAGE_BYTES,
    }, title


def _string_list(value: Any) -> list[str]:
    if not isinstance(value, list):
        return []
    out: list[str] = []
    for item in value:
        if isinstance(item, str):
            out.append(item)
        elif isinstance(item, (int, float)) and not isinstance(item, bool):
            out.append(str(item))
    return out


def _raw_secondary_keys(raw: dict) -> list[str]:
    for key in ("secondaryKeys", "keysecondary", "secondary_keys"):
        if key in raw:
            return _string_list(raw.get(key))
    return []


def _raw_depth(raw: dict) -> int | None:
    value = raw.get("depth")
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, float) and value.is_integer():
        return int(value)
    return None


def _lorebook_projection(conn: sqlite3.Connection, character_id: str) -> dict:
    books = conn.execute(
        """SELECT b.id, b.name FROM books b
           WHERE b.linked_char_id=? OR b.id IN (SELECT book_id FROM character_books WHERE character_id=?)
           ORDER BY b.created_at, b.id""",
        (character_id, character_id),
    ).fetchall()
    total_entries = int(conn.execute(
        """SELECT COUNT(*) FROM world_entries e JOIN books b ON b.id=e.book_id
           WHERE b.linked_char_id=? OR b.id IN (SELECT book_id FROM character_books WHERE character_id=?)""",
        (character_id, character_id),
    ).fetchone()[0])
    entry_columns = _columns(conn, "world_entries")
    extra_cols = []
    if "entity_kind" in entry_columns:
        extra_cols.append("entity_kind")
    if "raw_json" in entry_columns:
        extra_cols.append("raw_json")
    select_cols = ["id", "book_id", "title", "enabled", "strategy", "keywords_json", "content", "position", "probability", "idx"] + extra_cols
    out_books: list[dict] = []
    returned_entries = 0
    used = 0
    hit_cap = False
    for book in books:
        if hit_cap or returned_entries >= MAX_LOREBOOK_ENTRIES:
            break
        remaining_count = MAX_LOREBOOK_ENTRIES - returned_entries
        rows = conn.execute(
            f"SELECT {', '.join(select_cols)} FROM world_entries WHERE book_id=? ORDER BY idx, rowid LIMIT ?",
            (str(book["id"]), remaining_count + 1),
        ).fetchall()
        entries: list[dict] = []
        for row in rows:
            if returned_entries >= MAX_LOREBOOK_ENTRIES:
                hit_cap = True
                break
            keys = row.keys()
            raw = _json_loads(row["raw_json"], {}) if "raw_json" in keys else {}
            raw = raw if isinstance(raw, dict) else {}
            entry = {
                "kind": LOREBOOK_ENTRY_KIND,
                "id": str(row["id"]),
                "bookId": str(book["id"]),
                "title": _clean_label(row["title"]),
                "keys": _string_list(_json_loads(row["keywords_json"], [])),
                "secondaryKeys": _raw_secondary_keys(raw),
                "enabled": bool(row["enabled"]),
                "strategy": _clean_label(row["strategy"], 80),
                "content": row["content"] if isinstance(row["content"], str) else "",
                "position": _clean_label(row["position"], 80),
                "probability": int(row["probability"] or 0),
                "order": int(row["idx"] or 0),
                "entityKind": _clean_label(row["entity_kind"], 80) if "entity_kind" in keys else "",
                "depth": _raw_depth(raw),
            }
            size = _compact_bytes(entry)
            if used + size > MAX_LOREBOOK_BYTES:
                hit_cap = True
                break
            entries.append(entry)
            used += size
            returned_entries += 1
        if entries:
            out_books.append({
                "kind": LOREBOOK_BOOK_KIND,
                "id": str(book["id"]),
                "name": _clean_label(book["name"]),
                "entries": entries,
            })
        elif not rows and not hit_cap:
            out_books.append({
                "kind": LOREBOOK_BOOK_KIND,
                "id": str(book["id"]),
                "name": _clean_label(book["name"]),
                "entries": [],
            })
    omitted = total_entries - returned_entries
    return {
        "kind": LOREBOOK_KIND,
        "books": out_books,
        "totalBooks": len(books),
        "returnedBooks": len(out_books),
        "totalEntries": total_entries,
        "returnedEntries": returned_entries,
        "omittedEntries": omitted,
        "truncated": omitted > 0,
        "entryBytes": used,
        "maxEntries": MAX_LOREBOOK_ENTRIES,
        "maxEntryBytes": MAX_LOREBOOK_BYTES,
    }


def get_snapshot(conn: sqlite3.Connection, raw_token: str, *, now: Any = None) -> dict:
    """Return a fresh, bounded, read-only snapshot for a valid bearer token."""
    digest = _token_digest(raw_token)
    if digest is None or not _table_exists(conn, "card_stage_leases"):
        raise StageLeaseError("invalid_lease", "card stage lease is invalid", status=403)
    owner = conn.execute(
        "SELECT character_id, session_id FROM card_stage_leases WHERE id=?", (digest,)
    ).fetchone()
    if owner is None:
        raise StageLeaseError("invalid_lease", "card stage lease is invalid", status=403)
    character_id = str(owner["character_id"])
    session_id = str(owner["session_id"])
    lease = resolve_lease(conn, raw_token, character_id, session_id, now=now)
    session_row = _require_association(conn, character_id, session_id)
    chat, _title = _chat_projection(conn, session_id, session_row, character_id)
    return {
        "protocolVersion": PROTOCOL_VERSION,
        "kind": SNAPSHOT_KIND,
        "readOnly": True,
        "lease": lease,
        "character": _character_projection(conn, character_id),
        "persona": _persona_projection(conn),
        "chat": chat,
        "variables": {
            "kind": VARIABLES_KIND,
            "chat": _load_chat_variables(conn, session_id),
            "availableScopes": ["chat"],
        },
        "lorebook": _lorebook_projection(conn, character_id),
    }


__all__ = [
    "PROTOCOL_VERSION", "LEASE_KIND", "SNAPSHOT_KIND", "KINDS", "LEASE_HEADER",
    "CHARACTER_KIND", "PERSONA_KIND", "CHAT_KIND", "VARIABLES_KIND", "LOREBOOK_KIND",
    "LOREBOOK_BOOK_KIND", "LOREBOOK_ENTRY_KIND",
    "MIN_TTL_SECONDS", "MAX_TTL_SECONDS", "DEFAULT_TTL_SECONDS",
    "MAX_MESSAGES", "MAX_MESSAGE_BYTES", "MAX_LOREBOOK_ENTRIES", "MAX_LOREBOOK_BYTES",
    "MAX_ATTACHMENTS_PER_MESSAGE", "StageLeaseError", "ensure_schema",
    "issue_snapshot", "resolve_lease", "get_snapshot", "revoke_lease",
    "revoke_leases", "purge_expired_leases",
]
