"""Contract and security tests for the read-only Card Stage snapshot gateway.

Only synthetic cards/messages/lore are used. Tests exercise storage, policy,
bounded projections, redaction, read-only behavior and the authenticated API;
they never execute card JavaScript.
"""
from __future__ import annotations

import hashlib
import http.client
import json
import pathlib
import shutil
import tempfile
import threading
import time
import unittest
from datetime import datetime, timedelta, timezone

from backend import chat_blocks
from backend import card_macro_state as macro
from backend import card_script_grants as grants
from backend import card_stage_gateway as gateway
from backend import main as backend_main
from backend.database.connection import connect, init_db

BODY = "/* SYNTHETIC_SCRIPT_BODY_CANARY_7f3a */ globalThis.__stageProbe = 1;"
BODY_CHANGED = "/* SYNTHETIC_SCRIPT_BODY_CHANGED_CANARY_91bc */"
T0 = 1_800_000_000.0
FIXED_ISO = "2027-01-15T08:00:00+00:00"
_MISSING = object()


class GatewayTestBase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db_path = pathlib.Path(self.tmp.name) / "stage-gateway.db"
        init_db(self.db_path)
        self.conn = connect(self.db_path)
        grants.ensure_schema(self.conn)
        macro.ensure_schema(self.conn)
        if "raw_json" not in {r[1] for r in self.conn.execute("PRAGMA table_info(world_entries)").fetchall()}:
            self.conn.execute("ALTER TABLE world_entries ADD COLUMN raw_json TEXT NOT NULL DEFAULT ''")
        self.conn.execute(
            "INSERT INTO settings(id, data_json) VALUES(1, ?)",
            (json.dumps({"persona": {"name": "Synthetic User", "description": "Persona description."}, "otherConfig": "SETTING_CANARY_BASE"}),),
        )
        self._add_character("char-one", name="Synthetic Card", scripts=BODY, nickname="Nova", talkativeness=0.75)
        self._add_character("char-other", name="Other Card", scripts=BODY)
        self._add_session("chat-one", "char-one", "First Chat")
        self._add_session("chat-two", "char-one", "Second Chat")
        self._add_session("chat-other", "char-other", "Other Chat")
        self._add_session("chat-blank", None, "Blank Chat")
        self._add_message("chat-one", 1, "msg-1", role="user", content="Hello raw {{user}}")
        self._add_message("chat-one", 2, "msg-2", role="assistant", candidates=["Draft zero", "Chosen reply"], active=1)
        self.conn.execute(
            "INSERT INTO session_variables(session_id, name, value_json, updated_at) VALUES(?,?,?,?)",
            ("chat-one", "mood", json.dumps("calm"), FIXED_ISO),
        )

    def tearDown(self):
        self.conn.close()
        self.tmp.cleanup()

    # ---------------- fixtures ----------------
    def _add_character(self, cid, *, name="Card", scripts=BODY, nickname="", talkativeness=0.5, avatar="", extensions_json=None):
        extensions = {
            "talkativeness": talkativeness,
            "tavern_helper": [["scripts", [{"type": "script", "id": "s1", "name": "probe", "enabled": True, "content": scripts}]]],
        }
        raw = {"spec": "chara_card_v3", "spec_version": "3.0", "data": {"name": name, "nickname": nickname, "extensions": extensions}}
        self.conn.execute(
            "INSERT INTO characters(id, name, raw_json, extensions_json, avatar, created_at, updated_at) VALUES(?,?,?,?,?,?,?)",
            (cid, name, json.dumps(raw, ensure_ascii=False), json.dumps(extensions_json or {}, ensure_ascii=False), avatar, FIXED_ISO, FIXED_ISO),
        )

    def _rewrite_scripts(self, cid, scripts):
        row = self.conn.execute("SELECT raw_json FROM characters WHERE id=?", (cid,)).fetchone()
        raw = json.loads(row["raw_json"])
        raw["data"]["extensions"]["tavern_helper"] = [["scripts", [{"type": "script", "id": "s1", "name": "probe", "enabled": True, "content": scripts}]]]
        self.conn.execute("UPDATE characters SET raw_json=? WHERE id=?", (json.dumps(raw, ensure_ascii=False), cid))

    def _add_session(self, sid, cid, title):
        self.conn.execute(
            "INSERT INTO sessions(id, character_id, title, created_at, updated_at) VALUES(?,?,?,?,?)",
            (sid, cid, title, FIXED_ISO, FIXED_ISO),
        )

    def _add_message(self, sid, seq, mid, *, role="assistant", content="", candidates=None, active=0, included=1, stopped=0, meta=None, usage=None):
        if candidates is None:
            candidates = [content]
        self.conn.execute(
            """INSERT INTO messages(session_id, sequence, id, role, candidates_json, active_swipe, included, usage_json, stopped, meta_json, created_at, updated_at)
               VALUES(?,?,?,?,?,?,?,?,?,?,?,?)""",
            (sid, seq, mid, role, json.dumps(candidates, ensure_ascii=False), active, included,
             json.dumps(usage) if usage is not None else None, stopped, json.dumps(meta or {}, ensure_ascii=False), FIXED_ISO, FIXED_ISO),
        )

    def _add_book(self, bid, name="Book"):
        self.conn.execute(
            "INSERT INTO books(id, name, scope_key, linked_char_id, updated_at, created_at) VALUES(?,?,?,?,?,?)",
            (bid, name, "character", None, FIXED_ISO, FIXED_ISO),
        )

    def _link_book(self, bid, cid):
        self.conn.execute("INSERT OR IGNORE INTO character_books(character_id, book_id) VALUES(?,?)", (cid, bid))

    def _add_entry(self, bid, eid, *, title="Entry", content="Lore", keys=None, secondary=None, enabled=1, idx=0, raw_extra=None, probability=100, position="after_char"):
        raw = {"key": keys or [], "keysecondary": secondary or [], "depth": 4, "disable": not enabled}
        if raw_extra:
            raw.update(raw_extra)
        self.conn.execute(
            """INSERT INTO world_entries(id, book_id, title, enabled, strategy, keywords_json, content, position, probability, entity_kind, idx, raw_json, created_at, updated_at)
               VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
            (eid, bid, title, enabled, "normal", json.dumps(keys or [], ensure_ascii=False), content, position, probability, "", idx,
             json.dumps(raw, ensure_ascii=False), FIXED_ISO, FIXED_ISO),
        )

    def _grant_fp(self, cid="char-one"):
        if not grants.get_policy(self.conn)["globalEnabled"]:
            grants.set_global(self.conn, True, confirm=True)
        item = next(item for item in grants.list_cards(self.conn) if item["characterId"] == cid)
        grants.grant_script(self.conn, cid, item["fingerprint"], confirm=True)
        return item["fingerprint"]

    def _issue(self, sid="chat-one", cid="char-one", ttl=60, now=T0):
        return gateway.issue_snapshot(self.conn, cid, sid, ttl, now=now)

    def _assert_code(self, code, fn, *args, **kwargs):
        with self.assertRaises(gateway.StageLeaseError) as caught:
            fn(*args, **kwargs)
        self.assertEqual(caught.exception.code, code)
        self.assertTrue(caught.exception.message)
        return caught.exception

    def _lease_count(self):
        if not self.conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='card_stage_leases'").fetchone():
            return 0
        return self.conn.execute("SELECT COUNT(*) FROM card_stage_leases").fetchone()[0]

    # ---------------- issuance policy ----------------
    def test_01_issue_requires_enabled_global_and_per_card_grant(self):
        self._assert_code("not_granted", self._issue)
        self.assertEqual(self._lease_count(), 0)
        self._grant_fp()
        grants.set_global(self.conn, False)
        self._assert_code("global_disabled", self._issue)
        self.assertEqual(self._lease_count(), 0)
        grants.set_global(self.conn, True, confirm=True)
        issued = self._issue()
        self.assertIn("leaseToken", issued)
        self.assertEqual(self._lease_count(), 1)

    def test_02_issue_rejects_blank_other_card_unknown_and_missing_sessions(self):
        self._grant_fp()
        self._assert_code("session_not_associated", self._issue, "chat-other")
        self._assert_code("session_not_associated", self._issue, "chat-blank")
        self._assert_code("session_not_associated", self._issue, "chat-one", "char-missing")
        self._assert_code("session_not_found", self._issue, "chat-missing")
        self._assert_code("not_granted", self._issue, "chat-other", "char-other")
        self.assertEqual(self._lease_count(), 0)

    def test_03_ttl_is_integer_bounded_and_clock_accepts_epoch_datetime_iso(self):
        self._grant_fp()
        for bad in (0, -1, 301, 10_000, True, 1.5, "60", None):
            self._assert_code("invalid_request", gateway.issue_snapshot, self.conn, "char-one", "chat-one", bad, now=T0)
        self._assert_code("invalid_request", gateway.issue_snapshot, self.conn, "", "chat-one", 60, now=T0)
        self._assert_code("invalid_request", gateway.issue_snapshot, self.conn, "char-one", None, 60, now=T0)
        minute = self._issue(ttl=1, now=T0)
        self.assertEqual(minute["lease"]["expiresAt"], gateway._iso(T0 + 1))
        maxed = self._issue(ttl=300, now=datetime.fromtimestamp(T0, timezone.utc))
        self.assertEqual(maxed["lease"]["issuedAt"], gateway._iso(T0))
        self.assertEqual(gateway._parse_iso(maxed["lease"]["expiresAt"]), T0 + 300)
        iso = self._issue(ttl=30, now="2026-12-29T12:00:00Z")
        self.assertEqual(gateway.resolve_lease(self.conn, iso["leaseToken"], "char-one", "chat-one", now="2026-12-29T12:00:29Z")["epoch"], iso["lease"]["epoch"])
        self._assert_code("lease_expired", gateway.resolve_lease, self.conn, iso["leaseToken"], "char-one", "chat-one", now="2026-12-29T12:00:30Z")

    def test_04_token_is_random_hashed_never_stored_plain_and_not_in_read_results(self):
        fp = self._grant_fp()
        first = self._issue()
        second = self._issue()
        token = second["leaseToken"]
        self.assertNotEqual(first["leaseToken"], token)
        self.assertEqual(len(token), 43)
        self.assertTrue(token.replace("-", "").replace("_", "").isalnum())
        digest = hashlib.sha256(token.encode("ascii")).hexdigest()
        rows = self.conn.execute("SELECT * FROM card_stage_leases").fetchall()
        for row in rows:
            self.assertEqual(len(row["id"]), 64)
            for value in tuple(row):
                if isinstance(value, str):
                    self.assertNotIn(token, value)
        row = self.conn.execute("SELECT * FROM card_stage_leases WHERE id=?", (digest,)).fetchone()
        self.assertIsNotNone(row)
        self.assertEqual(row["fingerprint"], fp)
        self.assertEqual(row["max_actions"], 0)
        self.assertIsNone(row["revoked_at"])
        traced = []
        self.conn.set_trace_callback(traced.append)
        try:
            lease = gateway.resolve_lease(self.conn, token, "char-one", "chat-one", now=T0 + 1)
            snapshot = gateway.get_snapshot(self.conn, token, now=T0 + 1)
        finally:
            self.conn.set_trace_callback(None)
        self.assertEqual(lease["id"], digest)
        self.assertEqual(snapshot["lease"]["id"], digest)
        for statement in traced:
            self.assertNotIn(token, statement)
        self.assertNotIn(token, json.dumps(lease))
        self.assertNotIn(token, json.dumps(snapshot))

    def test_05_resolve_and_snapshot_succeed_until_injected_expiry(self):
        self._grant_fp()
        issued = self._issue(ttl=30, now=T0)
        token = issued["leaseToken"]
        self.assertEqual(issued["lease"]["issuedAt"], gateway._iso(T0))
        self.assertEqual(issued["lease"]["expiresAt"], gateway._iso(T0 + 30))
        self.assertEqual(gateway.resolve_lease(self.conn, token, "char-one", "chat-one", now=T0 + 29.999)["id"], issued["lease"]["id"])
        self.assertEqual(gateway.get_snapshot(self.conn, token, now=T0 + 29.999)["chat"]["sessionId"], "chat-one")
        self._assert_code("lease_expired", gateway.resolve_lease, self.conn, token, "char-one", "chat-one", now=T0 + 30)
        self._assert_code("lease_expired", gateway.get_snapshot, self.conn, token, now=T0 + 30)
        self.assertIsNone(self.conn.execute("SELECT revoked_at FROM card_stage_leases").fetchone()["revoked_at"])

    def test_06_invalid_mismatched_and_malformed_tokens_are_specific_and_token_free(self):
        self._grant_fp()
        issued = self._issue()
        token = issued["leaseToken"]
        err = self._assert_code("lease_mismatch", gateway.resolve_lease, self.conn, token, "char-one", "chat-two", now=T0 + 1)
        self.assertNotIn(token, str(err))
        self._assert_code("lease_mismatch", gateway.resolve_lease, self.conn, token, "char-other", "chat-one", now=T0 + 1)
        other = gateway.secrets.token_urlsafe(32)
        err = self._assert_code("invalid_lease", gateway.resolve_lease, self.conn, other, "char-one", "chat-one", now=T0 + 1)
        self.assertNotIn(other, str(err))
        for bad in ("short", "", None, 123, token + "x", "!" * 43):
            self._assert_code("invalid_lease", gateway.resolve_lease, self.conn, bad, "char-one", "chat-one", now=T0 + 1)
            self._assert_code("invalid_lease", gateway.get_snapshot, self.conn, bad, now=T0 + 1)

    def test_07_revoke_lease_invalidates_immediately_and_is_idempotent(self):
        self._grant_fp()
        issued = self._issue(now=T0)
        token = issued["leaseToken"]
        self.assertTrue(gateway.revoke_lease(self.conn, token, now=T0 + 2))
        row = self.conn.execute("SELECT * FROM card_stage_leases").fetchone()
        self.assertEqual(row["revoked_at"], gateway._iso(T0 + 2))
        self.assertEqual(row["epoch"], issued["lease"]["epoch"] + 1)
        self._assert_code("lease_revoked", gateway.resolve_lease, self.conn, token, "char-one", "chat-one", now=T0 + 3)
        self._assert_code("lease_revoked", gateway.get_snapshot, self.conn, token, now=T0 + 3)
        self.assertFalse(gateway.revoke_lease(self.conn, token, now=T0 + 4))
        self.assertFalse(gateway.revoke_lease(self.conn, "malformed", now=T0 + 4))
        self.assertEqual(gateway.revoke_leases(self.conn, "char-one"), 0)

    def test_08_new_issue_supersedes_same_chat_only(self):
        self._grant_fp()
        first = self._issue()["leaseToken"]
        second = self._issue()["leaseToken"]
        self._assert_code("lease_revoked", gateway.get_snapshot, self.conn, first, now=T0 + 1)
        self.assertEqual(gateway.get_snapshot(self.conn, second, now=T0 + 1)["chat"]["sessionId"], "chat-one")
        third = self._issue("chat-two")["leaseToken"]
        self.assertEqual(gateway.get_snapshot(self.conn, second, now=T0 + 1)["chat"]["sessionId"], "chat-one")
        self.assertEqual(gateway.get_snapshot(self.conn, third, now=T0 + 1)["chat"]["sessionId"], "chat-two")

    def test_09_global_off_pauses_lease_and_grant_revoke_bulk_revokes_until_new_issue(self):
        self._grant_fp()
        token = self._issue()["leaseToken"]
        grants.set_global(self.conn, False)
        self._assert_code("global_disabled", gateway.resolve_lease, self.conn, token, "char-one", "chat-one", now=T0 + 1)
        self._assert_code("global_disabled", gateway.get_snapshot, self.conn, token, now=T0 + 1)
        grants.set_global(self.conn, True, confirm=True)
        self.assertEqual(gateway.get_snapshot(self.conn, token, now=T0 + 2)["protocolVersion"], "1")
        grants.revoke_script(self.conn, "char-one", confirm=True)
        self._assert_code("revoked", gateway.get_snapshot, self.conn, token, now=T0 + 3)
        self.assertEqual(gateway.revoke_leases(self.conn, "char-one", now=T0 + 3), 1)
        self._assert_code("lease_revoked", gateway.get_snapshot, self.conn, token, now=T0 + 4)

    def test_10_changed_fingerprint_and_regrant_reject_old_lease(self):
        old_fp = self._grant_fp()
        token = self._issue()["leaseToken"]
        self._rewrite_scripts("char-one", BODY_CHANGED)
        self._assert_code("fingerprint_mismatch", gateway.get_snapshot, self.conn, token, now=T0 + 1)
        # A refused snapshot is still read-only: it must not lazily stamp the stale grant.
        self.assertIsNone(self.conn.execute("SELECT revoked_at FROM card_script_grants WHERE character_id='char-one'").fetchone()["revoked_at"])
        new_fp = self._grant_fp()
        self.assertNotEqual(new_fp, old_fp)
        self._assert_code("fingerprint_mismatch", gateway.resolve_lease, self.conn, token, "char-one", "chat-one", now=T0 + 2)
        fresh = self._issue(now=T0 + 3)
        self.assertEqual(gateway.get_snapshot(self.conn, fresh["leaseToken"], now=T0 + 4)["lease"]["epoch"], fresh["lease"]["epoch"])
        # Re-granting identical scripts needs explicit lease invalidation by direct grant-store callers.
        second = self._issue(now=T0 + 5)["leaseToken"]
        grants.revoke_script(self.conn, "char-one", confirm=True)
        self._grant_fp()
        self.assertEqual(gateway.revoke_leases(self.conn, "char-one", now=T0 + 6), 1)
        self._assert_code("lease_revoked", gateway.get_snapshot, self.conn, second, now=T0 + 7)

    # ---------------- snapshot contract and projections ----------------
    def test_11_snapshot_has_versioned_typed_contract_and_expected_identity(self):
        self._grant_fp()
        issued = self._issue()
        snap = gateway.get_snapshot(self.conn, issued["leaseToken"], now=T0 + 1)
        self.assertEqual(snap["protocolVersion"], "1")
        self.assertEqual(snap["kind"], gateway.SNAPSHOT_KIND)
        self.assertIs(snap["readOnly"], True)
        self.assertEqual(snap["lease"]["id"], issued["lease"]["id"])
        self.assertEqual(snap["lease"]["characterId"], "char-one")
        self.assertEqual(snap["lease"]["sessionId"], "chat-one")
        self.assertEqual(snap["lease"]["maxActions"], 0)
        self.assertEqual(snap["character"]["kind"], "character")
        self.assertEqual(snap["character"]["id"], "char-one")
        self.assertEqual(snap["character"]["name"], "Synthetic Card")
        self.assertEqual(snap["character"]["nickname"], "Nova")
        self.assertEqual(snap["character"]["talkativeness"], 0.75)
        self.assertEqual(snap["character"]["avatar"], {"present": False, "bytes": 0, "sha256": None, "mime": None})
        self.assertEqual(snap["persona"], {"kind": "persona", "name": "Synthetic User", "description": "Persona description."})
        self.assertEqual(snap["chat"]["kind"], "chat")
        self.assertEqual(snap["chat"]["sessionId"], "chat-one")
        self.assertEqual(snap["chat"]["title"], "First Chat")
        self.assertEqual(snap["chat"]["branch"], {"isBranch": None, "parentSessionId": None, "lineageStored": False})
        self.assertEqual(snap["variables"]["kind"], "variables")
        self.assertEqual(snap["variables"]["chat"], {"mood": "calm"})
        self.assertEqual(snap["variables"]["availableScopes"], ["chat"])
        self.assertNotIn("globals", snap["variables"])
        self.assertEqual(snap["lorebook"]["kind"], "lorebook")
        self.assertEqual(snap["lorebook"]["books"], [])
        self.assertEqual(snap["lorebook"]["totalEntries"], 0)
        self.assertEqual(set(gateway.KINDS), {"character", "persona", "chat", "variables", "lorebook"})
        for key in ("protocolVersion", "kind", "readOnly", "lease", "character", "persona", "chat", "variables", "lorebook"):
            self.assertIn(key, snap)

    def test_12_message_projection_uses_active_swipe_raw_text_and_global_chat_indexes(self):
        self._grant_fp()
        self.conn.execute(
            "INSERT INTO messages(session_id, sequence, id, role, candidates_json, active_swipe, included, stopped, meta_json, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
            ("chat-one", 5, "msg-hidden", "user", json.dumps(["Hidden raw *markdown* {{char}}"]), 0, 0, 1, json.dumps({"k": "v"}), FIXED_ISO, FIXED_ISO),
        )
        snap = gateway.get_snapshot(self.conn, self._issue()["leaseToken"], now=T0 + 1)
        chat = snap["chat"]
        self.assertEqual(chat["totalMessages"], 3)
        self.assertEqual(chat["returnedMessages"], 3)
        self.assertEqual(chat["omittedMessages"], 0)
        self.assertFalse(chat["truncated"])
        self.assertEqual([m["id"] for m in chat["messages"]], ["msg-1", "msg-2", "msg-hidden"])
        self.assertEqual([m["index"] for m in chat["messages"]], [0, 1, 2])
        self.assertEqual([m["sequence"] for m in chat["messages"]], [1, 2, 5])
        self.assertEqual([m["role"] for m in chat["messages"]], ["user", "assistant", "user"])
        self.assertEqual(chat["messages"][0]["content"], "Hello raw {{user}}")
        second = chat["messages"][1]
        self.assertEqual(second["content"], "Chosen reply")
        self.assertEqual(second["swipeIndex"], 1)
        self.assertEqual(second["swipeCount"], 2)
        self.assertTrue(second["included"])
        self.assertNotIn("Draft zero", json.dumps(snap, ensure_ascii=False))
        hidden = chat["messages"][2]
        self.assertEqual(hidden["content"], "Hidden raw *markdown* {{char}}")
        self.assertFalse(hidden["included"])
        self.assertTrue(hidden["stopped"])
        self.assertEqual(hidden["attachments"], [])
        for dropped in ("candidates", "activeSwipe", "usage", "meta", "session_id", "candidate_swipes"):
            self.assertNotIn(dropped, second)
        self.assertEqual(chat["oldestIndex"], 0)
        self.assertEqual(chat["newestIndex"], 2)

    def test_13_snapshot_redacts_secrets_other_chats_globals_unrelated_worldbooks_and_binary(self):
        self.conn.executescript(chat_blocks._SCHEMA)
        avatar_path = "C:/private/folder/AVATAR_PATH_CANARY.png"
        raw = json.loads(self.conn.execute("SELECT raw_json FROM characters WHERE id='char-one'").fetchone()["raw_json"])
        raw["data"]["system_prompt"] = "HOST_SYSTEM_PROMPT_CANARY"
        raw["data"]["description"] = "CHARACTER_DESCRIPTION_CANARY"
        raw["data"]["extensions"]["raw_extension_canary"] = "RAW_EXTENSION_CANARY"
        self.conn.execute(
            "UPDATE characters SET raw_json=?, extensions_json=?, avatar=? WHERE id='char-one'",
            (json.dumps(raw, ensure_ascii=False), json.dumps({"other_extension_canary": "EXT_JSON_CANARY"}), avatar_path),
        )
        settings = {
            "persona": {"name": "Visible Persona", "description": "PERSONA_DESCRIPTION_VISIBLE"},
            "settings": {"personaDescription": "FLAT_PERSONA_CANARY", "systemPrompt": "HOST_PROMPT_SETTINGS_CANARY", "apiKey": "SETTINGS_API_KEY_CANARY"},
            "apiKey": "TOP_SETTINGS_API_KEY_CANARY",
            "providers": [{"apiKey": "PROVIDER_CONFIG_CANARY", "baseUrl": "https://secret.example"}],
        }
        self.conn.execute("UPDATE settings SET data_json=? WHERE id=1", (json.dumps(settings, ensure_ascii=False),))
        self.conn.execute(
            "INSERT INTO providers(id, name, api_key, base_url, model, created_at, updated_at) VALUES(?,?,?,?,?,?,?)",
            ("prov-canary", "Canary", "PROVIDER_TABLE_API_KEY_CANARY", "https://secret.example", "model", FIXED_ISO, FIXED_ISO),
        )
        self.conn.execute(
            "UPDATE messages SET meta_json=?, usage_json=? WHERE session_id='chat-one' AND id='msg-2'",
            (json.dumps({"apiKey": "MESSAGE_META_API_KEY_CANARY", "path": "FILESYSTEM_PATH_CANARY"}), json.dumps({"cost": "USAGE_CANARY", "model": "MODEL_CANARY"})),
        )
        self.conn.execute(
            "INSERT INTO global_variables(name, value_json, updated_at) VALUES(?,?,?)",
            ("otherCardShared", json.dumps("GLOBAL_VARIABLE_CANARY"), FIXED_ISO),
        )
        self._add_message("chat-other", 1, "other-msg", content="OTHER_CHAR_SESSION_CANARY")
        self._add_message("chat-two", 1, "other-same-card-msg", content="OTHER_SAME_CARD_SESSION_CANARY")
        self._add_book("book-global")
        self.conn.execute("UPDATE books SET scope_key='global' WHERE id='book-global'")
        self._add_entry("book-global", "entry-global", content="UNLINKED_GLOBAL_BOOK_CANARY")
        self._add_book("book-other")
        self.conn.execute("UPDATE books SET linked_char_id='char-other' WHERE id='book-other'")
        self._add_entry("book-other", "entry-other", content="OTHER_CHARACTER_BOOK_CANARY")
        self._add_book("book-linked")
        self.conn.execute("UPDATE books SET linked_char_id='char-one' WHERE id='book-linked'")
        self._add_entry("book-linked", "entry-linked", title="Moon Lore", keys=["moon"], secondary=["night"], content="LINKED_LORE_VISIBLE", raw_extra={"unknownSecret": "RAW_WORLD_ENTRY_CANARY"})
        self._add_entry("book-linked", "entry-disabled", title="Disabled Lore", content="DISABLED_LINKED_LORE_VISIBLE", enabled=0, idx=1)
        self._add_book("book-joined")
        self._link_book("book-joined", "char-one")
        self._add_entry("book-joined", "entry-joined", title="Joined Lore", content="JOINED_LINKED_LORE_VISIBLE")
        self.conn.execute(
            """INSERT INTO chat_media_jobs(id, session_id, message_id, kind, status, prompt, params_json, output_data, output_mime, output_filename, created_at, updated_at)
               VALUES(?,?,?,?,?,?,?,?,?,?,?,?)""",
            ("job-canary", "chat-one", "msg-2", "image", "ready", "MEDIA_JOB_PROMPT_CANARY", "{}", b"BINARY_MEDIA_BYTES_CANARY", "image/png", "C:\\Users\\private\\picture.png", FIXED_ISO, FIXED_ISO),
        )
        self.conn.execute(
            """INSERT INTO chat_media_blocks(id, session_id, target_message_id, job_id, kind, created_at, updated_at)
               VALUES(?,?,?,?,?,?,?)""",
            ("block-canary", "chat-one", "msg-2", "job-canary", "image", FIXED_ISO, FIXED_ISO),
        )
        self._grant_fp()
        token = self._issue()["leaseToken"]
        snap = gateway.get_snapshot(self.conn, token, now=T0 + 1)
        dump = json.dumps(snap, ensure_ascii=False)
        forbidden = (
            BODY, "SCRIPT_BODY_CANARY", "HOST_SYSTEM_PROMPT_CANARY", "CHARACTER_DESCRIPTION_CANARY", "RAW_EXTENSION_CANARY",
            "EXT_JSON_CANARY", "FLAT_PERSONA_CANARY", "HOST_PROMPT_SETTINGS_CANARY", "SETTINGS_API_KEY_CANARY",
            "TOP_SETTINGS_API_KEY_CANARY", "PROVIDER_CONFIG_CANARY", "PROVIDER_TABLE_API_KEY_CANARY", "https://secret.example",
            "MESSAGE_META_API_KEY_CANARY", "FILESYSTEM_PATH_CANARY", "USAGE_CANARY", "MODEL_CANARY", "GLOBAL_VARIABLE_CANARY",
            "OTHER_CHAR_SESSION_CANARY", "OTHER_SAME_CARD_SESSION_CANARY", "UNLINKED_GLOBAL_BOOK_CANARY",
            "OTHER_CHARACTER_BOOK_CANARY", "RAW_WORLD_ENTRY_CANARY", "MEDIA_JOB_PROMPT_CANARY", "BINARY_MEDIA_BYTES_CANARY",
            "Users\\private", "private/picture", "AVATAR_PATH_CANARY", "unknownSecret", "keysecondary", token,
        )
        for canary in forbidden:
            self.assertNotIn(canary, dump)
        self.assertEqual(snap["persona"], {"kind": "persona", "name": "Visible Persona", "description": "PERSONA_DESCRIPTION_VISIBLE"})
        self.assertEqual(snap["character"]["avatar"], {
            "present": True,
            "bytes": len(avatar_path.encode("utf-8")),
            "sha256": hashlib.sha256(avatar_path.encode("utf-8")).hexdigest(),
            "mime": "image/png",
        })
        self.assertEqual(snap["variables"]["chat"], {"mood": "calm"})
        lore_texts = [entry["content"] for book in snap["lorebook"]["books"] for entry in book["entries"]]
        self.assertEqual(sorted(lore_texts), sorted(["LINKED_LORE_VISIBLE", "DISABLED_LINKED_LORE_VISIBLE", "JOINED_LINKED_LORE_VISIBLE"]))
        self.assertEqual([book["id"] for book in snap["lorebook"]["books"]], ["book-joined", "book-linked"])
        attachment = snap["chat"]["messages"][1]["attachments"]
        self.assertEqual(attachment, [{"id": "block-canary", "kind": "image", "name": "picture.png", "mime": "image/png"}])

    def test_14_message_count_limit_returns_latest_200_with_global_indexes(self):
        self._grant_fp()
        self.conn.execute("DELETE FROM messages WHERE session_id='chat-one'")
        for i in range(1, 206):
            self._add_message("chat-one", i, f"m-{i:04d}", role="user", content=f"message {i}")
        chat = gateway.get_snapshot(self.conn, self._issue()["leaseToken"], now=T0 + 1)["chat"]
        self.assertEqual(chat["totalMessages"], 205)
        self.assertEqual(chat["returnedMessages"], 200)
        self.assertEqual(chat["omittedMessages"], 5)
        self.assertTrue(chat["truncated"])
        self.assertEqual(len(chat["messages"]), 200)
        self.assertEqual(chat["messages"][0]["id"], "m-0006")
        self.assertEqual(chat["messages"][-1]["id"], "m-0205")
        self.assertEqual([chat["messages"][0]["index"], chat["messages"][-1]["index"]], [5, 204])
        self.assertEqual([chat["messages"][0]["sequence"], chat["messages"][-1]["sequence"]], [6, 205])
        self.assertEqual(chat["oldestIndex"], 5)
        self.assertEqual(chat["newestIndex"], 204)
        self.assertEqual(chat["maxMessages"], gateway.MAX_MESSAGES)
        self.assertEqual(chat["maxMessageBytes"], gateway.MAX_MESSAGE_BYTES)

    def test_15_message_byte_cap_keeps_newest_full_messages_and_reports_omissions(self):
        self._grant_fp()
        self.conn.execute("DELETE FROM messages WHERE session_id='chat-one'")
        size = 700_000
        contents = {}
        for i in range(1, 6):
            contents[i] = str(i) + ("x" * (size - 1))
            self._add_message("chat-one", i, f"big-{i}", role="user", content=contents[i])
        chat = gateway.get_snapshot(self.conn, self._issue()["leaseToken"], now=T0 + 1)["chat"]
        self.assertEqual(chat["totalMessages"], 5)
        self.assertEqual([m["id"] for m in chat["messages"]], ["big-4", "big-5"])
        self.assertEqual([m["index"] for m in chat["messages"]], [3, 4])
        self.assertEqual(chat["returnedMessages"], 2)
        self.assertEqual(chat["omittedMessages"], 3)
        self.assertTrue(chat["truncated"])
        self.assertLessEqual(chat["messageBytes"], gateway.MAX_MESSAGE_BYTES)
        self.assertEqual(chat["messageBytes"], sum(gateway._compact_bytes(m) for m in chat["messages"]))
        for msg in chat["messages"]:
            original = contents[msg["sequence"]]
            self.assertEqual(len(msg["content"]), size)
            self.assertEqual(msg["content"], original)

    def test_16_variables_use_chat_scope_only_and_skip_corrupt_rows(self):
        self._grant_fp()
        self.conn.execute("DELETE FROM session_variables WHERE session_id='chat-one'")
        self.conn.execute("INSERT INTO session_variables(session_id, name, value_json, updated_at) VALUES(?,?,?,?)", ("chat-one", "count", "3", FIXED_ISO))
        self.conn.execute("INSERT INTO session_variables(session_id, name, value_json, updated_at) VALUES(?,?,?,?)", ("chat-one", "broken", "{not-json", FIXED_ISO))
        self.conn.execute("INSERT INTO session_variables(session_id, name, value_json, updated_at) VALUES(?,?,?,?)", ("chat-two", "elsewhere", '"CHAT_TWO_VAR_CANARY"', FIXED_ISO))
        self.conn.execute("INSERT INTO global_variables(name, value_json, updated_at) VALUES(?,?,?) ON CONFLICT(name) DO UPDATE SET value_json=excluded.value_json", ("shared", '"GLOBAL_ONLY_CANARY"', FIXED_ISO))
        snap = gateway.get_snapshot(self.conn, self._issue()["leaseToken"], now=T0 + 1)
        self.assertEqual(snap["variables"], {"kind": "variables", "chat": {"count": 3}, "availableScopes": ["chat"]})
        dump = json.dumps(snap, ensure_ascii=False)
        self.assertNotIn("GLOBAL_ONLY_CANARY", dump)
        self.assertNotIn("CHAT_TWO_VAR_CANARY", dump)

    def test_17_lorebook_is_character_linked_bounded_and_allowlisted(self):
        self._grant_fp()
        self._add_book("book-cap")
        self.conn.execute("UPDATE books SET linked_char_id='char-one' WHERE id='book-cap'")
        for idx in range(3):
            self._add_entry("book-cap", f"cap-{idx}", title=f"Entry {idx}", content=f"CAP_CONTENT_{idx}", keys=[f"key{idx}"], secondary=[f"second{idx}"], idx=idx, raw_extra={"unknown_field": "RAW_ENTRY_CANARY"})
        self._add_book("book-foreign")
        self.conn.execute("UPDATE books SET linked_char_id='char-other' WHERE id='book-foreign'")
        self._add_entry("book-foreign", "foreign-0", content="FOREIGN_NOT_VISIBLE")
        old = gateway.MAX_LOREBOOK_ENTRIES
        gateway.MAX_LOREBOOK_ENTRIES = 2
        try:
            snap = gateway.get_snapshot(self.conn, self._issue()["leaseToken"], now=T0 + 1)
        finally:
            gateway.MAX_LOREBOOK_ENTRIES = old
        lore = snap["lorebook"]
        self.assertEqual(lore["totalEntries"], 3)
        self.assertEqual(lore["returnedEntries"], 2)
        self.assertEqual(lore["omittedEntries"], 1)
        self.assertTrue(lore["truncated"])
        self.assertEqual(lore["maxEntries"], 2)
        self.assertEqual([b["id"] for b in lore["books"]], ["book-cap"])
        entries = lore["books"][0]["entries"]
        self.assertEqual([e["id"] for e in entries], ["cap-0", "cap-1"])
        self.assertEqual([e["kind"] for e in entries], ["lorebook.entry", "lorebook.entry"])
        self.assertEqual(entries[0]["keys"], ["key0"])
        self.assertEqual(entries[0]["secondaryKeys"], ["second0"])
        self.assertEqual(entries[0]["depth"], 4)
        self.assertEqual(entries[0]["bookId"], "book-cap")
        dump = json.dumps(snap, ensure_ascii=False)
        self.assertNotIn("CAP_CONTENT_2", dump)
        self.assertNotIn("FOREIGN_NOT_VISIBLE", dump)
        self.assertNotIn("RAW_ENTRY_CANARY", dump)
        self.assertNotIn("unknown_field", dump)

    def test_18_snapshot_is_read_only_under_query_only_and_returns_fresh_copies(self):
        self._grant_fp()
        issued = self._issue()
        token = issued["leaseToken"]
        before_row = tuple(self.conn.execute("SELECT * FROM card_stage_leases").fetchone())
        self.conn.execute("PRAGMA query_only = ON")
        try:
            before_changes = self.conn.total_changes
            first = gateway.get_snapshot(self.conn, token, now=T0 + 1)
            second = gateway.get_snapshot(self.conn, token, now=T0 + 1)
            after_changes = self.conn.total_changes
        finally:
            self.conn.execute("PRAGMA query_only = OFF")
        self.assertEqual(before_changes, after_changes)
        self.assertEqual(first, second)
        self.assertEqual(tuple(self.conn.execute("SELECT * FROM card_stage_leases").fetchone()), before_row)
        first["character"]["name"] = "MUTATED"
        first["variables"]["chat"]["mood"] = "mutated"
        first["chat"]["messages"][0]["content"] = "mutated"
        if first["chat"]["messages"][0]["attachments"]:
            first["chat"]["messages"][0]["attachments"].append({"id": "injected"})
        third = gateway.get_snapshot(self.conn, token, now=T0 + 1)
        self.assertEqual(third, second)
        self.assertEqual(third["character"]["name"], "Synthetic Card")
        self.assertEqual(third["chat"]["messages"][0]["content"], "Hello raw {{user}}")
        self.assertEqual(third["variables"]["chat"], {"mood": "calm"})

    def test_19_purge_removes_expired_and_revoked_but_keeps_active(self):
        self._grant_fp()
        expired = self._issue("chat-one", ttl=10, now=T0)["leaseToken"]
        revoked = self._issue("chat-two", ttl=100, now=T0)["leaseToken"]
        gateway.revoke_lease(self.conn, revoked, now=T0 + 1)
        active = self._issue("chat-one", ttl=100, now=T0 + 2)["leaseToken"]
        self.assertEqual(gateway.purge_expired_leases(self.conn, now=T0 + 20), 2)
        remaining = self.conn.execute("SELECT id FROM card_stage_leases").fetchall()
        self.assertEqual([r["id"] for r in remaining], [hashlib.sha256(active.encode("ascii")).hexdigest()])
        self.assertEqual(gateway.get_snapshot(self.conn, active, now=T0 + 21)["lease"]["id"], hashlib.sha256(active.encode("ascii")).hexdigest())
        self.assertEqual(gateway.purge_expired_leases(self.conn, now=T0 + 200), 1)
        self.assertEqual(self._lease_count(), 0)

    def test_20_schema_is_additive_idempotent_and_matches_contract_columns(self):
        gateway.ensure_schema(self.conn)
        gateway.ensure_schema(self.conn)
        columns = [(r["name"], r["type"], r["notnull"], r["dflt_value"]) for r in self.conn.execute("PRAGMA table_info(card_stage_leases)").fetchall()]
        self.assertEqual(columns, [
            ("id", "TEXT", 0, None),
            ("character_id", "TEXT", 1, None),
            ("session_id", "TEXT", 1, None),
            ("fingerprint", "TEXT", 1, None),
            ("epoch", "INTEGER", 1, None),
            ("created_at", "TEXT", 1, None),
            ("expires_at", "TEXT", 1, None),
            ("revoked_at", "TEXT", 0, None),
            ("max_actions", "INTEGER", 0, "0"),
        ])
        self.assertEqual(self._lease_count(), 0)


class CardStageApiTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix="itavern-card-stage-api-")
        cls.data_dir = pathlib.Path(cls.tmp) / "data"
        site_dir = pathlib.Path(cls.tmp) / "site"
        (site_dir / "assets").mkdir(parents=True)
        (site_dir / "index.html").write_text("<!doctype html><title>card stage api test</title>", encoding="utf-8")
        cls.token = "z" * 32
        cls.server = backend_main.create_server("127.0.0.1", 0, site_dir=str(site_dir), data_dir=str(cls.data_dir), auth_enabled=True)
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        cls.port = cls.server.server_port

    @classmethod
    def tearDownClass(cls):
        backend_main.AUTH.enabled = False
        backend_main.AUTH.sessions.clear()
        cls.server.shutdown()
        cls.server.server_close()
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def setUp(self):
        backend_main.REPO.reset_all()
        with backend_main.REPO.db() as conn:
            if gateway._table_exists(conn, "card_stage_leases"):
                conn.execute("DELETE FROM card_stage_leases")
        backend_main.AUTH.enabled = True
        backend_main.AUTH.sessions[self.token] = time.time() + 3600

    def request(self, method, path, body=_MISSING, headers=None):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=30)
        hdrs = dict(headers or {})
        send = None
        if body is not _MISSING:
            if isinstance(body, (bytes, bytearray)):
                send = bytes(body)
            else:
                send = json.dumps(body, ensure_ascii=False).encode("utf-8")
                hdrs.setdefault("Content-Type", "application/json")
        try:
            conn.request(method, path, body=send, headers=hdrs)
            resp = conn.getresponse()
            data = resp.read()
            return resp.status, data
        finally:
            conn.close()

    def json_request(self, method, path, body=_MISSING, headers=None):
        status, data = self.request(method, path, body, headers)
        obj = json.loads(data.decode("utf-8")) if data else None
        return status, obj

    def auth_headers(self, *, cross_site=False, csrf=None):
        hdrs = {"Cookie": f"lin_session={self.token}"}
        if cross_site:
            hdrs["Origin"] = "http://evil.example"
            hdrs["Sec-Fetch-Site"] = "cross-site"
            if csrf:
                hdrs["X-CSRF-Token"] = csrf
                hdrs["Cookie"] = f"lin_session={self.token}; lin_csrf={csrf}"
        else:
            hdrs["Origin"] = f"http://127.0.0.1:{self.port}"
            hdrs["Sec-Fetch-Site"] = "same-origin"
        return hdrs

    def create_card(self, name="Synthetic API Card"):
        extensions = {"tavern_helper": [["scripts", [{"type": "script", "id": "s1", "name": "probe", "enabled": True, "content": BODY + name}]]]}
        status, obj = self.json_request("POST", "/api/characters", {"name": name, "extensions": extensions}, self.auth_headers())
        self.assertEqual(status, 200, obj)
        return obj["id"]

    def create_session(self, cid, title="Stage API Chat"):
        body = {"title": title}
        if cid is not None:
            body["charId"] = cid
        status, obj = self.json_request("POST", "/api/sessions", body, self.auth_headers())
        self.assertEqual(status, 200, obj)
        return obj["id"]

    def enable_and_grant(self, cid, revoke=False):
        if revoke:
            status, obj = self.json_request("POST", f"/api/card-scripts/{cid}/revoke", {"confirm": True}, self.auth_headers())
            self.assertEqual(status, 200, obj)
            self.assertTrue(obj["item"]["active"] is False)
            return None
        status, obj = self.json_request("GET", "/api/card-scripts", headers=self.auth_headers())
        self.assertEqual(status, 200, obj)
        item = next(i for i in obj["items"] if i["characterId"] == cid)
        if not obj["globalEnabled"]:
            status, obj = self.json_request("PUT", "/api/card-scripts/settings", {"enabled": True, "confirm": True}, self.auth_headers())
            self.assertEqual(status, 200, obj)
            status, obj = self.json_request("GET", "/api/card-scripts", headers=self.auth_headers())
            self.assertEqual(status, 200, obj)
            item = next(i for i in obj["items"] if i["characterId"] == cid)
        status, obj = self.json_request("POST", f"/api/card-scripts/{cid}/grant", {"fingerprint": item["fingerprint"], "confirm": True}, self.auth_headers())
        self.assertEqual(status, 200, obj)
        return item["fingerprint"]

    def issue(self, cid, sid, ttl=60, headers=None):
        body = {"characterId": cid, "sessionId": sid}
        if ttl is not None:
            body["ttlSeconds"] = ttl
        return self.json_request("POST", "/api/card-stage/leases", body, self.auth_headers() if headers is None else headers)

    def snapshot(self, lease, headers=None):
        hdrs = dict(self.auth_headers() if headers is None else headers)
        if lease is not None:
            hdrs[gateway.LEASE_HEADER] = lease
        return self.json_request("GET", "/api/card-stage/snapshot", headers=hdrs)

    # ---------------- API tests ----------------
    def test_api_21_requires_user_auth_and_same_origin_csrf_for_stage_routes(self):
        cid = self.create_card()
        sid = self.create_session(cid)
        self.enable_and_grant(cid)
        status, auth_issue = self.issue(cid, sid)
        self.assertEqual(status, 200, auth_issue)
        token = auth_issue["leaseToken"]
        for headers in ({}, {"Cookie": "lin_session=" + "x" * 32}):
            status, obj = self.issue(cid, sid, headers=headers)
            self.assertEqual(status, 401, obj)
            status, obj = self.snapshot(None, headers)
            self.assertEqual(status, 401, obj)
        status, obj = self.snapshot(token, {gateway.LEASE_HEADER: token})
        self.assertEqual(status, 401, obj)
        status, obj = self.issue(cid, sid, headers=self.auth_headers(cross_site=True))
        self.assertEqual(status, 403, obj)
        self.assertNotIn(token, json.dumps(obj))
        status, obj = self.issue(cid, sid, headers=self.auth_headers(cross_site=True, csrf="forged-token-value-123456"))
        self.assertEqual(status, 403, obj)

    def test_api_22_issue_returns_token_once_and_snapshot_uses_header_not_url(self):
        cid = self.create_card()
        sid = self.create_session(cid)
        self.enable_and_grant(cid)
        status, issued = self.issue(cid, sid, ttl=120)
        self.assertEqual(status, 200, issued)
        self.assertEqual(issued["protocolVersion"], "1")
        self.assertEqual(issued["kind"], gateway.LEASE_KIND)
        self.assertEqual(issued["lease"]["sessionId"], sid)
        self.assertEqual(issued["lease"]["characterId"], cid)
        token = issued["leaseToken"]
        status, snap = self.snapshot(token)
        self.assertEqual(status, 200, snap)
        self.assertEqual(snap["kind"], gateway.SNAPSHOT_KIND)
        self.assertEqual(snap["chat"]["sessionId"], sid)
        self.assertEqual(snap["lease"]["id"], hashlib.sha256(token.encode("ascii")).hexdigest())
        self.assertNotIn(token, json.dumps(snap))
        # Only the dedicated header is accepted; no lease query parameter exists.
        status, obj = self.snapshot(None)
        self.assertEqual(status, 403)
        self.assertEqual(obj["code"], "invalid_lease")
        status, obj = self.json_request("GET", "/api/card-stage/snapshot?lease=invalid-not-a-real-token", headers=self.auth_headers())
        self.assertEqual(status, 403)
        self.assertEqual(obj["code"], "invalid_lease")
        # The token is never in the lease row; only its digest is.
        with backend_main.REPO.db() as conn:
            row = conn.execute("SELECT * FROM card_stage_leases").fetchone()
            self.assertEqual(row["id"], hashlib.sha256(token.encode("ascii")).hexdigest())
            for value in tuple(row):
                if isinstance(value, str):
                    self.assertNotIn(token, value)

    def test_api_23_revoke_regrant_and_global_switch_invalidate_old_leases(self):
        cid = self.create_card()
        sid = self.create_session(cid)
        fp = self.enable_and_grant(cid)
        status, issued = self.issue(cid, sid)
        self.assertEqual(status, 200, issued)
        old = issued["leaseToken"]
        # Revoke consent through the existing host API; the gateway hook kills live leases.
        self.enable_and_grant(cid, revoke=True)
        status, obj = self.snapshot(old)
        self.assertEqual(status, 403, obj)
        self.assertIn(obj["code"], ("revoked", "lease_revoked"))
        self.enable_and_grant(cid)
        status, obj = self.snapshot(old)
        self.assertEqual(status, 403, obj)
        self.assertEqual(obj["code"], "lease_revoked")
        status, fresh = self.issue(cid, sid)
        self.assertEqual(status, 200, fresh)
        new_token = fresh["leaseToken"]
        status, snap = self.snapshot(new_token)
        self.assertEqual(status, 200, snap)
        # Turning the global switch off pauses all grants and leases.
        status, resp = self.json_request("PUT", "/api/card-scripts/settings", {"enabled": False}, self.auth_headers())
        self.assertEqual(status, 200, resp)
        status, obj = self.snapshot(new_token)
        self.assertEqual(status, 403, obj)
        self.assertEqual(obj["code"], "global_disabled")
        # Re-enabling resumes the still-live, unrevoked lease.
        status, resp = self.json_request("PUT", "/api/card-scripts/settings", {"enabled": True, "confirm": True}, self.auth_headers())
        self.assertEqual(status, 200, resp)
        status, snap = self.snapshot(new_token)
        self.assertEqual(status, 200, snap)
        self.assertEqual(snap["lease"]["id"], hashlib.sha256(new_token.encode("ascii")).hexdigest())

    def test_api_24_rejects_unassociated_sessions_and_invalid_ttl(self):
        cid = self.create_card("Bound Card")
        other = self.create_card("Other Card")
        sid = self.create_session(cid)
        other_sid = self.create_session(other)
        blank_sid = self.create_session(None, "Blank")
        self.enable_and_grant(cid)
        status, obj = self.issue(cid, other_sid)
        self.assertEqual(status, 403, obj)
        self.assertEqual(obj["code"], "session_not_associated")
        status, obj = self.issue(cid, blank_sid)
        self.assertEqual(status, 403, obj)
        self.assertEqual(obj["code"], "session_not_associated")
        status, obj = self.issue(cid, "missing-session")
        self.assertEqual(status, 404, obj)
        self.assertEqual(obj["code"], "session_not_found")
        for bad in (0, 301, "60", True, 1.5, -1):
            status, obj = self.issue(cid, sid, ttl=bad)
            self.assertEqual(status, 400, (bad, obj))
            self.assertEqual(obj["code"], "invalid_request")
        # An explicit null ttlSeconds is not silently defaulted.
        status, obj = self.json_request("POST", "/api/card-stage/leases", {"characterId": cid, "sessionId": sid, "ttlSeconds": None}, self.auth_headers())
        self.assertEqual(status, 400, obj)
        self.assertEqual(obj["code"], "invalid_request")
        status, issued = self.issue(cid, sid, ttl=None)
        self.assertEqual(status, 200, issued)


    def test_api_23_explicit_revoke_requires_auth_and_revokes_only_its_lease(self):
        cid = self.create_card()
        sid = self.create_session(cid)
        self.enable_and_grant(cid)
        status, issued = self.issue(cid, sid)
        self.assertEqual(status, 200, issued)
        token = issued["leaseToken"]
        hdrs = {gateway.LEASE_HEADER: token, "Content-Type": "application/json"}
        # Possession of a lease header is never enough without the signed-in host.
        status, obj = self.json_request("POST", "/api/card-stage/leases/revoke", {}, hdrs)
        self.assertEqual(status, 401, obj)
        self.assertNotIn(token, json.dumps(obj))
        # Authenticated close revokes only the presented token and is idempotent.
        status, obj = self.json_request("POST", "/api/card-stage/leases/revoke", {}, {**self.auth_headers(), **hdrs})
        self.assertEqual(status, 200, obj)
        self.assertIs(obj["revoked"], True)
        self.assertNotIn(token, json.dumps(obj))
        status, obj = self.snapshot(token)
        self.assertEqual(status, 403, obj)
        self.assertEqual(obj["code"], "lease_revoked")
        status, obj = self.json_request("POST", "/api/card-stage/leases/revoke", {}, {**self.auth_headers(), **hdrs})
        self.assertEqual(status, 200, obj)
        self.assertIs(obj["revoked"], False)
        # Unknown or absent tokens do not become an oracle for other leases.
        for value in (None, "not-a-real-token"):
            rh = self.auth_headers()
            if value is not None:
                rh[gateway.LEASE_HEADER] = value
            status, obj = self.json_request("POST", "/api/card-stage/leases/revoke", {}, rh)
            self.assertEqual(status, 200, obj)
            self.assertIs(obj["revoked"], False)


if __name__ == "__main__":
    unittest.main()
