"""Lease-gated delivery of a consenting card's enabled helper scripts to the host.

This module never evaluates code. The first-party host may retrieve the exact
enabled script sources for a currently valid stage lease; only a later Card
Stage runtime may load them in its isolated document. Disabled scripts and
inline scripts from regex replacements are not included: inline/model-derived
code requires its own separate consent.
"""
from __future__ import annotations

import hashlib
import json
import sqlite3
from typing import Any

from backend import card_script_grants as grants
from backend import card_stage_gateway as gateway

PROTOCOL_VERSION = "1"
BUNDLE_KIND = "card-stage.runtime-bundle"
MAX_ENABLED_SCRIPTS = 32
MAX_TOTAL_SOURCE_BYTES = 8 * 1024 * 1024


class BundleError(PermissionError):
    def __init__(self, code: str, message: str, *, status: int = 403):
        super().__init__(message)
        self.code = code
        self.message = message
        self.status = status


def _source_text(record: dict[str, Any]) -> str:
    content = record.get("content")
    if isinstance(content, str):
        return content
    if content is None:
        return ""
    return json.dumps(content, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=True)


def get_runtime_bundle(conn: sqlite3.Connection, raw_token: str, *, now: Any = None) -> dict[str, Any]:
    """Return enabled helper sources once a lease, policy and current grant check pass.

    Tokens are deliberately never included in the response or exceptions.
    Raises gateway.StageLeaseError for invalid/expired/revoked/unconsented
    leases and BundleError for a bundle that exceeds conservative limits.
    """
    snapshot = gateway.get_snapshot(conn, raw_token, now=now)
    character_id = snapshot["character"]["id"]
    row = conn.execute("SELECT raw_json, extensions_json FROM characters WHERE id=?", (character_id,)).fetchone()
    if row is None:
        raise BundleError("character_missing", "card no longer exists", status=404)
    inventory = grants._extract_inventory(conn, character_id, row["raw_json"], row["extensions_json"])
    scripts = inventory.get("scripts") or []
    enabled = [s for s in scripts if grants._script_enabled(s)]
    if len(enabled) > MAX_ENABLED_SCRIPTS:
        raise BundleError("bundle_too_large", "too many enabled scripts for the stage", status=413)
    projected: list[dict[str, Any]] = []
    total = 0
    for index, record in enumerate(enabled):
        meta = grants._script_metadata(record, index)
        source = _source_text(record)
        size = len(source.encode("utf-8", "surrogatepass"))
        if not source.strip() or size == 0:
            continue
        total += size
        if total > MAX_TOTAL_SOURCE_BYTES:
            raise BundleError("bundle_too_large", "enabled script sources exceed the stage limit", status=413)
        projected.append({
            "id": meta["id"],
            "name": meta["name"],
            "source": source,
            "size": size,
            "sha256": hashlib.sha256(source.encode("utf-8", "surrogatepass")).hexdigest(),
        })
    return {
        "protocolVersion": PROTOCOL_VERSION,
        "kind": BUNDLE_KIND,
        "characterId": character_id,
        "leaseId": snapshot["lease"]["id"],
        "scope": "isolated",
        "executionEnabled": False,
        "scripts": projected,
        "totalBytes": total,
        "omittedDisabledScripts": len(scripts) - len(enabled),
        "inlineScriptsOmitted": True,
        "inlineScriptReason": "separate_permission_required",
    }


__all__ = ["PROTOCOL_VERSION", "BUNDLE_KIND", "BundleError", "get_runtime_bundle", "MAX_ENABLED_SCRIPTS", "MAX_TOTAL_SOURCE_BYTES"]
