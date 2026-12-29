"""Consent/grant storage and API tests for card-embedded scripts.

Uses only synthetic script bodies on temporary SQLite databases and a temporary
HTTP server. No test executes or prints a script body.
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

from backend import card_script_grants as grants
from backend import main as backend_main
from backend.database.connection import connect
from backend.database.repo import Repo

BODY = "/* synthetic-card-script-body-7f3a */ globalThis.__itMark = 1;"
BODY_TWO = "/* synthetic-card-script-body-second-91bc */"
NOW = "2026-01-01T00:00:00+08:00"
_DEFAULT = object()
_NO_SCRIPTS = object()
_MISSING = object()


def _script(**overrides):
    record = {"type": "script", "id": "s1", "name": "合成脚本甲", "enabled": True, "content": BODY}
    record.update(overrides)
    return record


def _regex(name, replacement):
    return {"scriptName": name, "findRegex": "/x/g", "replaceString": replacement}


class GrantStoreTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.conn = connect(pathlib.Path(self.tmp.name) / "grants.db")
        self.conn.executescript(
            """
            CREATE TABLE characters(
              id TEXT PRIMARY KEY,
              name TEXT NOT NULL DEFAULT '',
              raw_json TEXT NOT NULL DEFAULT '{}',
              extensions_json TEXT NOT NULL DEFAULT '{}',
              created_at TEXT NOT NULL,
              updated_at TEXT NOT NULL
            );
            """
        )
        grants.ensure_schema(self.conn)

    def tearDown(self):
        self.conn.close()
        self.tmp.cleanup()

    # ---------------- helpers ----------------
    def _card_json(self, scripts=_DEFAULT, regex=None, name="合成卡甲", where="raw", helper=_DEFAULT):
        ext = {}
        if helper is not _DEFAULT:
            ext["tavern_helper"] = helper
        elif scripts is not _NO_SCRIPTS:
            ext["tavern_helper"] = [["scripts", [_script()] if scripts is _DEFAULT else scripts], ["variables", {"note": "变量不是脚本"}]]
        if regex is not None:
            ext["regex_scripts"] = regex
        raw_obj = {"spec": "chara_card_v3", "spec_version": "3.0", "data": {"name": name, "extensions": ext}}
        raw_json = json.dumps(raw_obj, ensure_ascii=False) if where in ("raw", "both") else "{}"
        ext_json = json.dumps(ext, ensure_ascii=False) if where in ("ext", "both") else "{}"
        return raw_json, ext_json

    def _insert_card(self, cid="char-one", scripts=_DEFAULT, regex=None, name="合成卡甲", where="raw", helper=_DEFAULT, raw_value=_DEFAULT):
        raw_json, ext_json = self._card_json(scripts, regex, name, where, helper)
        if raw_value is not _DEFAULT:
            raw_json = raw_value
        self.conn.execute(
            "INSERT INTO characters(id,name,raw_json,extensions_json,created_at,updated_at) VALUES(?,?,?,?,?,?)",
            (cid, name, raw_json, ext_json, NOW, NOW),
        )
        return cid

    def _rewrite(self, cid, scripts=_DEFAULT, regex=None, name="合成卡甲", where="raw", helper=_DEFAULT, raw_value=_DEFAULT):
        raw_json, ext_json = self._card_json(scripts, regex, name, where, helper)
        if raw_value is not _DEFAULT:
            raw_json = raw_value
        self.conn.execute("UPDATE characters SET raw_json=?, extensions_json=? WHERE id=?", (raw_json, ext_json, cid))

    def _item(self, cid="char-one"):
        return next(item for item in grants.list_cards(self.conn) if item["characterId"] == cid)

    def _grant_count(self, cid=None):
        if cid is None:
            return self.conn.execute("SELECT COUNT(*) FROM card_script_grants").fetchone()[0]
        return self.conn.execute("SELECT COUNT(*) FROM card_script_grants WHERE character_id=?", (cid,)).fetchone()[0]

    def _enable_and_grant(self, cid="char-one"):
        if not grants.get_policy(self.conn)["globalEnabled"]:
            grants.set_global(self.conn, True, confirm=True)
        item = self._item(cid)
        result = grants.grant_script(self.conn, cid, item["fingerprint"], confirm=True)
        self.assertTrue(result["active"])
        return item["fingerprint"]

    def _assert_error(self, status, code, fn, *args, **kwargs):
        with self.assertRaises(grants.GrantError) as caught:
            fn(*args, **kwargs)
        self.assertEqual((caught.exception.status, caught.exception.code), (status, code))
        return caught.exception

    # ---------------- schema / defaults ----------------
    def test_schema_is_additive_idempotent_and_defaults_off(self):
        self._insert_card("char-keep")
        grants.ensure_schema(self.conn)
        grants.ensure_schema(self.conn)
        tables = {row[0] for row in self.conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()}
        self.assertTrue({"characters", "card_script_global", "card_script_grants"} <= tables)
        self.assertEqual([row[1] for row in self.conn.execute("PRAGMA table_info(card_script_global)").fetchall()], ["id", "enabled", "updated_at"])
        self.assertEqual(
            [row[1] for row in self.conn.execute("PRAGMA table_info(card_script_grants)").fetchall()],
            ["character_id", "fingerprint", "scope", "network_policy", "granted_at", "revoked_at"],
        )
        fks = self.conn.execute("PRAGMA foreign_key_list(card_script_grants)").fetchall()
        self.assertEqual([(row["table"], row["from"], row["on_delete"]) for row in fks], [("characters", "character_id", "CASCADE")])
        self.assertEqual(self.conn.execute("PRAGMA foreign_keys").fetchone()[0], 1)
        self.assertEqual(grants.get_policy(self.conn), {"globalEnabled": False})
        self.assertEqual(self.conn.execute("SELECT id, enabled, updated_at FROM card_script_global").fetchall()[0][:], (1, 0, None))
        self.assertEqual(self.conn.execute("SELECT COUNT(*) FROM characters").fetchone()[0], 1)
        self.assertEqual(self.conn.execute("SELECT COUNT(*) FROM card_script_grants").fetchone()[0], 0)
        self.assertEqual(grants.api_state(self.conn), {"globalEnabled": False, "globalUpdatedAt": None, "items": [self._item("char-keep")]})

    def test_unknown_or_empty_inventory_is_safe(self):
        self.assertEqual(grants.list_cards(self.conn), [])
        self.assertEqual(grants.effective_for_character(self.conn, "missing"), {"active": False, "scope": None, "reason": "unknown_character", "fingerprint": None})
        self._insert_card("char-plain", scripts=_NO_SCRIPTS)
        item = self._item("char-plain")
        self.assertFalse(item["eligible"])
        self.assertEqual((item["status"], item["reason"], item["active"]), ("ineligible", "no_scripts", False))
        self.assertIsNone(item["fingerprint"])
        self.assertEqual((item["scriptCount"], item["enabledScriptCount"], item["inlineScriptCount"], item["scripts"]), (0, 0, 0, []))
        self.assertEqual((item["scope"], item["networkPolicy"], item["grantedAt"], item["revokedAt"]), (None, None, None, None))
        self._assert_error(400, "confirm_required", grants.grant_script, self.conn, "char-plain", "f" * 64, confirm=False)
        grants.set_global(self.conn, True, confirm=True)
        self._assert_error(409, "no_scripts", grants.grant_script, self.conn, "char-plain", "f" * 64, confirm=True)
        self.assertEqual(self._grant_count(), 0)

    # ---------------- inventory / fingerprint ----------------
    def test_inventory_exposes_only_metadata_and_never_script_content(self):
        scripts = [_script(), _script(id="s2", name="合成脚本乙", enabled=False, content=BODY_TWO)]
        self._insert_card("char-meta", scripts=scripts)
        item = self._item("char-meta")
        self.assertTrue(item["eligible"])
        self.assertEqual((item["status"], item["reason"], item["active"]), ("grant_required", "not_granted", False))
        self.assertEqual(item["scriptCount"], 2)
        self.assertEqual(item["enabledScriptCount"], 1)
        self.assertEqual(item["inlineScriptCount"], 0)
        self.assertEqual(
            item["scripts"],
            [
                {"id": "s1", "name": "合成脚本甲", "enabled": True, "size": len(BODY.encode("utf-8"))},
                {"id": "s2", "name": "合成脚本乙", "enabled": False, "size": len(BODY_TWO.encode("utf-8"))},
            ],
        )
        for entry in item["scripts"]:
            self.assertEqual(set(entry), {"id", "name", "enabled", "size"})
        self.assertEqual(len(item["fingerprint"]), 64)
        int(item["fingerprint"], 16)
        serialized = json.dumps(item, ensure_ascii=False)
        for secret in (BODY, BODY_TWO, "synthetic-card-script-body", "globalThis"):
            self.assertNotIn(secret, serialized)
        self.assertEqual(set(item), {
            "characterId", "name", "eligible", "status", "active", "reason", "fingerprint", "scope", "networkPolicy",
            "grantedFingerprint", "grantedAt", "revokedAt", "scriptCount", "enabledScriptCount", "inlineScriptCount", "scripts",
        })

    def test_inventory_reads_raw_v2_v3_and_extension_json_string_dict_list_forms(self):
        script = _script()
        self._insert_card("c-raw-pairs")
        self._insert_card("c-double-encoded", where="raw", raw_value=json.dumps(json.dumps({"spec": "chara_card_v3", "data": {"extensions": {"tavern_helper": [["scripts", [script]]]}}})))
        self._insert_card("c-ext-fallback", where="ext")
        self._insert_card("c-helper-dict-json-string", helper=json.dumps({"scripts": [script], "variables": {"x": 1}}))
        self._insert_card("c-helper-dict", helper={"scripts": [script]})
        self._insert_card("c-helper-direct-list", helper=[script])
        self._insert_card("c-helper-json-list", helper=json.dumps([["scripts", [script]], ["variables", {}]]))
        v2 = {"name": "V2 卡", "extensions": {"tavern_helper": {"scripts": [script]}}}
        self._insert_card("c-v2-flat", raw_value=json.dumps(v2))
        for cid in ("c-raw-pairs", "c-double-encoded", "c-ext-fallback", "c-helper-dict-json-string", "c-helper-dict", "c-helper-direct-list", "c-helper-json-list", "c-v2-flat"):
            item = self._item(cid)
            self.assertTrue(item["eligible"], cid)
            self.assertEqual(item["scriptCount"], 1, cid)
            self.assertEqual(item["scripts"][0]["id"], "s1", cid)
            self.assertEqual(item["scripts"][0]["name"], "合成脚本甲", cid)
            self.assertTrue(item["scripts"][0]["enabled"], cid)
            self.assertNotIn(BODY, json.dumps(item, ensure_ascii=False), cid)

    def test_fingerprint_is_canonical_and_bound_to_character_and_protocol(self):
        self._insert_card("char-a")
        fp_a = self._item("char-a")["fingerprint"]
        expected = hashlib.sha256(json.dumps({
            "protocol": grants.RUNTIME_PROTOCOL,
            "characterId": "char-a",
            "scripts": [_script()],
            "inlineScripts": [],
        }, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=True).encode("utf-8", "surrogatepass")).hexdigest()
        self.assertEqual(fp_a, expected)
        # Key order and helper variables are not script identity.
        reordered = dict(reversed(list(_script().items())))
        self._rewrite("char-a", helper={"scripts": [reordered], "variables": {"note": "changed"}})
        self.assertEqual(self._item("char-a")["fingerprint"], fp_a)
        # Same scripts on a different character never share consent.
        self._insert_card("char-b")
        self.assertNotEqual(self._item("char-b")["fingerprint"], fp_a)
        # The runtime protocol version is domain-separated into the hash.
        original = grants.RUNTIME_PROTOCOL
        try:
            grants.RUNTIME_PROTOCOL = original + "-next"
            self.assertNotEqual(self._item("char-a")["fingerprint"], fp_a)
        finally:
            grants.RUNTIME_PROTOCOL = original
        self.assertEqual(self._item("char-a")["fingerprint"], fp_a)

    # ---------------- grant validation ----------------
    def test_grant_requires_global_enable_confirm_fingerprint_scope_and_known_card(self):
        self._insert_card("char-one")
        fp = self._item("char-one")["fingerprint"]
        self._assert_error(409, "global_disabled", grants.grant_script, self.conn, "char-one", fp, confirm=True)
        self.assertEqual(self._grant_count(), 0)
        self._assert_error(400, "confirm_required", grants.set_global, self.conn, True, confirm=False)
        self._assert_error(400, "confirm_required", grants.set_global, self.conn, True, confirm=1)
        self._assert_error(400, "invalid_request", grants.set_global, self.conn, "yes", confirm=True)
        self._assert_error(400, "invalid_request", grants.set_global, self.conn, 1, confirm=True)
        self.assertEqual(grants.get_policy(self.conn), {"globalEnabled": False})
        self.assertTrue(grants.set_global(self.conn, True, confirm=True)["globalEnabled"])
        self._assert_error(400, "confirm_required", grants.grant_script, self.conn, "char-one", fp, confirm=False)
        self._assert_error(400, "invalid_fingerprint", grants.grant_script, self.conn, "char-one", "", confirm=True)
        self._assert_error(400, "invalid_fingerprint", grants.grant_script, self.conn, "char-one", None, confirm=True)
        self._assert_error(409, "fingerprint_mismatch", grants.grant_script, self.conn, "char-one", "a" * 64, confirm=True)
        self._assert_error(400, "invalid_scope", grants.grant_script, self.conn, "char-one", fp, scope="global", confirm=True)
        self._assert_error(409, "not_available", grants.grant_script, self.conn, "char-one", fp, scope="connected", confirm=True)
        self._assert_error(404, "character_not_found", grants.grant_script, self.conn, "char-missing", fp, confirm=True)
        self.assertEqual(self._grant_count(), 0)
        granted = grants.grant_script(self.conn, "char-one", fp, confirm=True)
        self.assertEqual((granted["status"], granted["active"], granted["reason"]), ("active", True, "active"))
        self.assertEqual(self._grant_count("char-one"), 1)

    def test_grant_isolated_active_and_effective_state(self):
        self._insert_card("char-one")
        fp = self._enable_and_grant("char-one")
        row = self.conn.execute("SELECT * FROM card_script_grants WHERE character_id='char-one'").fetchone()
        self.assertEqual((row["fingerprint"], row["scope"], row["network_policy"], row["revoked_at"]), (fp, "isolated", "none", None))
        self.assertIsNotNone(row["granted_at"])
        item = self._item("char-one")
        self.assertEqual((item["status"], item["active"], item["reason"], item["scope"], item["networkPolicy"]), ("active", True, "active", "isolated", "none"))
        self.assertEqual((item["fingerprint"], item["grantedFingerprint"]), (fp, fp))
        self.assertIsNotNone(item["grantedAt"])
        self.assertIsNone(item["revokedAt"])
        self.assertEqual(grants.get_policy(self.conn), {"globalEnabled": True})
        self.assertEqual(grants.effective_for_character(self.conn, "char-one"), {"active": True, "scope": "isolated", "reason": "active", "fingerprint": fp})
        state = grants.api_state(self.conn)
        self.assertTrue(state["globalEnabled"])
        self.assertIsNotNone(state["globalUpdatedAt"])
        self.assertEqual(state["items"][0]["status"], "active")
        lease = grants.assert_runtime_lease(self.conn, "char-one", fingerprint=fp, scope="isolated")
        self.assertTrue(lease["active"])
        self.assertEqual(lease["fingerprint"], fp)

    def test_global_off_pauses_without_forgetting_and_reenable_resumes(self):
        self._insert_card("char-one")
        self._insert_card("char-two")
        fp = self._enable_and_grant("char-one")
        before = self.conn.execute("SELECT granted_at, revoked_at, fingerprint FROM card_script_grants WHERE character_id='char-one'").fetchone()
        policy = grants.set_global(self.conn, False)
        self.assertFalse(policy["globalEnabled"])
        self.assertIsNotNone(policy["updatedAt"])
        item = self._item("char-one")
        self.assertEqual((item["status"], item["active"], item["reason"]), ("paused", False, "global_disabled"))
        self.assertEqual((item["fingerprint"], item["grantedFingerprint"], item["revokedAt"]), (fp, fp, None))
        self.assertEqual(grants.effective_for_character(self.conn, "char-one"), {"active": False, "scope": None, "reason": "global_disabled", "fingerprint": fp})
        after = self.conn.execute("SELECT granted_at, revoked_at, fingerprint FROM card_script_grants WHERE character_id='char-one'").fetchone()
        self.assertEqual(tuple(before), tuple(after), "pausing must not forget or rewrite the grant")
        for call in (
            lambda: grants.assert_runtime_lease(self.conn, "char-one"),
            lambda: grants.assert_runtime_lease(self.conn, "char-one", fingerprint=fp, scope="isolated"),
        ):
            with self.assertRaises(grants.ScriptLeaseError) as caught:
                call()
            self.assertEqual(caught.exception.reason, "global_disabled")
        self._assert_error(409, "global_disabled", grants.grant_script, self.conn, "char-two", self._item("char-two")["fingerprint"], confirm=True)
        self._assert_error(400, "confirm_required", grants.set_global, self.conn, True)
        self.assertEqual(grants.get_policy(self.conn), {"globalEnabled": False})
        self.assertTrue(grants.set_global(self.conn, True, confirm=True)["globalEnabled"])
        self.assertEqual(grants.effective_for_character(self.conn, "char-one")["active"], True)
        self.assertEqual(self._item("char-one")["status"], "active")
        again = self.conn.execute("SELECT granted_at, revoked_at FROM card_script_grants WHERE character_id='char-one'").fetchone()
        self.assertEqual((again["granted_at"], again["revoked_at"]), (before["granted_at"], before["revoked_at"]))

    def test_revoke_requires_confirm_is_idempotent_and_works_while_paused(self):
        self._insert_card("char-one")
        self._insert_card("char-two")
        fp = self._enable_and_grant("char-one")
        self._assert_error(400, "confirm_required", grants.revoke_script, self.conn, "char-one", confirm=False)
        self.assertTrue(self._item("char-one")["active"])
        revoked = grants.revoke_script(self.conn, "char-one", confirm=True)
        self.assertEqual((revoked["status"], revoked["active"], revoked["reason"]), ("revoked", False, "revoked"))
        self.assertEqual((revoked["fingerprint"], revoked["grantedFingerprint"]), (fp, fp))
        self.assertIsNotNone(revoked["revokedAt"])
        self.assertEqual(grants.effective_for_character(self.conn, "char-one")["reason"], "revoked")
        self.assertEqual(self._grant_count("char-one"), 1, "revocation is recorded on the grant row")
        first_stamp = revoked["revokedAt"]
        again = grants.revoke_script(self.conn, "char-one", confirm=True)
        self.assertEqual((again["status"], again["revokedAt"]), ("revoked", first_stamp))
        self._assert_error(404, "character_not_found", grants.revoke_script, self.conn, "char-missing", confirm=True)
        # Revoking another card while globally paused still works and survives re-enable.
        self._enable_and_grant("char-two")
        grants.set_global(self.conn, False)
        self.assertEqual(self._item("char-two")["status"], "paused")
        paused_revoke = grants.revoke_script(self.conn, "char-two", confirm=True)
        self.assertEqual((paused_revoke["status"], paused_revoke["active"], paused_revoke["revokedAt"] is not None), ("revoked", False, True))
        grants.set_global(self.conn, True, confirm=True)
        self.assertEqual(self._item("char-two")["status"], "revoked")
        self.assertFalse(self._item("char-two")["active"])
        # A fresh explicit grant clears the revocation.
        regranted = grants.grant_script(self.conn, "char-one", fp, confirm=True)
        self.assertEqual((regranted["status"], regranted["active"], regranted["revokedAt"]), ("active", True, None))

    # ---------------- invalidation ----------------
    def test_content_name_and_enabled_changes_invalidate_grant_and_require_regrant(self):
        mutations = {
            "content": _script(content=BODY + " // changed"),
            "name": _script(name="改名后的脚本"),
            "enabled": _script(enabled=False),
            "id": _script(id="s1-renamed"),
        }
        for label, mutated in mutations.items():
            cid = f"char-{label}"
            with self.subTest(field=label):
                self._insert_card(cid)
                old_fp = self._enable_and_grant(cid)
                self._rewrite(cid, scripts=[mutated])
                item = self._item(cid)
                new_fp = item["fingerprint"]
                self.assertNotEqual(new_fp, old_fp)
                self.assertEqual((item["status"], item["active"], item["reason"]), ("stale", False, "fingerprint_mismatch"))
                self.assertEqual((item["fingerprint"], item["grantedFingerprint"]), (new_fp, old_fp))
                self.assertIsNotNone(item["revokedAt"], "stale grants are best-effort marked revoked")
                effective = grants.effective_for_character(self.conn, cid)
                self.assertEqual((effective["active"], effective["scope"], effective["reason"]), (False, None, "fingerprint_mismatch"))
                with self.assertRaises(grants.ScriptLeaseError) as caught:
                    grants.assert_runtime_lease(self.conn, cid, fingerprint=old_fp, scope="isolated")
                self.assertEqual(caught.exception.reason, "fingerprint_mismatch")
                row = self.conn.execute("SELECT fingerprint, revoked_at FROM card_script_grants WHERE character_id=?", (cid,)).fetchone()
                self.assertEqual(row["fingerprint"], old_fp)
                self.assertIsNotNone(row["revoked_at"])
                self._assert_error(409, "fingerprint_mismatch", grants.grant_script, self.conn, cid, old_fp, confirm=True)
                self._assert_error(409, "fingerprint_mismatch", grants.grant_script, self.conn, cid, new_fp[:-1] + ("0" if new_fp[-1] != "0" else "1"), confirm=True)
                regranted = grants.grant_script(self.conn, cid, new_fp, confirm=True)
                self.assertEqual((regranted["status"], regranted["grantedFingerprint"], regranted["revokedAt"]), ("active", new_fp, None))
                self.assertEqual(grants.effective_for_character(self.conn, cid)["active"], True)

    def test_removing_all_scripts_invalidates_and_old_grant_is_not_revived_by_restore(self):
        self._insert_card("char-one")
        old_fp = self._enable_and_grant("char-one")
        self._rewrite("char-one", scripts=_NO_SCRIPTS)
        item = self._item("char-one")
        self.assertEqual((item["eligible"], item["status"], item["active"], item["reason"]), (False, "ineligible", False, "no_scripts"))
        self.assertIsNone(item["fingerprint"])
        self.assertIsNotNone(item["revokedAt"])
        self.assertEqual((item["grantedFingerprint"], item["scriptCount"]), (old_fp, 0))
        self.assertEqual(grants.effective_for_character(self.conn, "char-one"), {"active": False, "scope": None, "reason": "no_scripts", "fingerprint": None})
        self._assert_error(409, "no_scripts", grants.grant_script, self.conn, "char-one", old_fp, confirm=True)
        # Restoring byte-identical scripts yields the old fingerprint, but the revocation persists until explicit regrant.
        self._rewrite("char-one")
        restored = self._item("char-one")
        self.assertEqual(restored["fingerprint"], old_fp)
        self.assertEqual((restored["status"], restored["active"], restored["reason"]), ("revoked", False, "revoked"))
        self.assertIsNotNone(restored["revokedAt"])
        self.assertFalse(grants.effective_for_character(self.conn, "char-one")["active"])
        regranted = grants.grant_script(self.conn, "char-one", old_fp, confirm=True)
        self.assertTrue(regranted["active"])
        self.assertIsNone(regranted["revokedAt"])

    def test_deleting_character_cascades_grant(self):
        self._insert_card("char-one")
        self._insert_card("char-keep")
        self._enable_and_grant("char-one")
        self._enable_and_grant("char-keep")
        self.assertEqual(self._grant_count(), 2)
        self.conn.execute("DELETE FROM characters WHERE id='char-one'")
        self.assertEqual(self._grant_count("char-one"), 0)
        self.assertEqual(self._grant_count("char-keep"), 1)
        self.assertEqual(grants.effective_for_character(self.conn, "char-one")["reason"], "unknown_character")
        self._assert_error(404, "character_not_found", grants.revoke_script, self.conn, "char-one", confirm=True)

    def test_inline_regex_scripts_are_counted_hashed_and_never_exposed(self):
        rules = [
            _regex("R1", "前缀 <script>inlineOne()</script> 后缀"),
            _regex("R2", "<SCRIPT>inlineTwo()</SCRIPT><script type=\"module\">inlineThree()</script>"),
            _regex("R3", "just plain replacement text"),
        ]
        self._insert_card("char-inline", scripts=_NO_SCRIPTS, regex=rules)
        item = self._item("char-inline")
        self.assertTrue(item["eligible"], "inline regex scripts are executable content too")
        self.assertEqual((item["scriptCount"], item["enabledScriptCount"], item["inlineScriptCount"], item["scripts"]), (0, 0, 3, []))
        self.assertEqual((item["status"], item["reason"]), ("grant_required", "not_granted"))
        self.assertEqual(len(item["fingerprint"]), 64)
        serialized = json.dumps(item, ensure_ascii=False)
        for marker in ("inlineOne", "inlineTwo", "inlineThree", "<script", "<SCRIPT"):
            self.assertNotIn(marker, serialized)
        fp = self._enable_and_grant("char-inline")
        # Editing only non-script regex replacement text does not affect script consent.
        plain_changed = [rules[0], rules[1], _regex("R3", "another plain replacement")]
        self._rewrite("char-inline", scripts=_NO_SCRIPTS, regex=plain_changed)
        self.assertEqual(self._item("char-inline")["fingerprint"], fp)
        self.assertTrue(self._item("char-inline")["active"])
        # Editing the code inside an inline script invalidates the grant.
        inline_changed = [rules[0], _regex("R2", "<SCRIPT>inlineTwo()</SCRIPT><script type=\"module\">inlineThreeEvil()</script>"), rules[2]]
        self._rewrite("char-inline", scripts=_NO_SCRIPTS, regex=inline_changed)
        stale = self._item("char-inline")
        self.assertNotEqual(stale["fingerprint"], fp)
        self.assertEqual((stale["status"], stale["active"], stale["reason"], stale["inlineScriptCount"]), ("stale", False, "fingerprint_mismatch", 3))
        self.assertFalse(grants.effective_for_character(self.conn, "char-inline")["active"])
        self.assertNotIn("inlineThreeEvil", json.dumps(stale, ensure_ascii=False))

    def test_mixed_tavern_and_inline_scripts_change_together_in_one_fingerprint(self):
        rules = [_regex("R1", "<script>mixedInline()</script>")]
        self._insert_card("char-mixed", regex=rules)
        fp = self._enable_and_grant("char-mixed")
        item = self._item("char-mixed")
        self.assertEqual((item["scriptCount"], item["inlineScriptCount"], item["eligible"]), (1, 1, True))
        # Removing the TavernHelper scripts leaves only inline scripts: content still eligible, fingerprint changes.
        self._rewrite("char-mixed", scripts=_NO_SCRIPTS, regex=rules)
        only_inline = self._item("char-mixed")
        self.assertTrue(only_inline["eligible"])
        self.assertEqual((only_inline["scriptCount"], only_inline["inlineScriptCount"]), (0, 1))
        self.assertNotEqual(only_inline["fingerprint"], fp)
        self.assertEqual(only_inline["status"], "stale")
        # Adding an inline script to a TavernHelper-only grant also invalidates it.
        self._insert_card("char-tavern-only")
        self._enable_and_grant("char-tavern-only")
        self._rewrite("char-tavern-only", regex=rules)
        changed = self._item("char-tavern-only")
        self.assertEqual((changed["scriptCount"], changed["inlineScriptCount"], changed["status"], changed["active"]), (1, 1, "stale", False))

    def test_regex_store_rules_join_inventory_without_double_counting_imported_card_rules(self):
        inline = "<script>storedStoreScript()</script>"
        self._insert_card("char-one", regex=[_regex("卡内规则", inline)])
        self.conn.execute("CREATE TABLE character_regex_scripts(id TEXT PRIMARY KEY, character_id TEXT NOT NULL, replace_string TEXT NOT NULL DEFAULT '', position INTEGER NOT NULL)")
        fp_before = self._item("char-one")["fingerprint"]
        self.assertEqual(self._item("char-one")["inlineScriptCount"], 1)
        # The imported copy of the same replacement must not count twice or change the fingerprint.
        self.conn.execute("INSERT INTO character_regex_scripts(id,character_id,replace_string,position) VALUES('r1','char-one',?,0)", (inline,))
        self.assertEqual(self._item("char-one")["fingerprint"], fp_before)
        self.assertEqual(self._item("char-one")["inlineScriptCount"], 1)
        # A manual regex rule carrying inline script is covered by consent as well.
        fp = self._enable_and_grant("char-one")
        self.conn.execute("INSERT INTO character_regex_scripts(id,character_id,replace_string,position) VALUES('r2','char-one',?,1)", ("<script>manualStoreScript()</script>",))
        changed = self._item("char-one")
        self.assertEqual(changed["inlineScriptCount"], 2)
        self.assertNotEqual(changed["fingerprint"], fp)
        self.assertEqual((changed["status"], changed["active"]), ("stale", False))
        self.assertNotIn("manualStoreScript", json.dumps(changed, ensure_ascii=False))

    def test_unsupported_stored_scope_or_network_policy_fails_closed(self):
        self._insert_card("char-one")
        fp = self._enable_and_grant("char-one")
        self.conn.execute("UPDATE card_script_grants SET scope='connected' WHERE character_id='char-one'")
        item = self._item("char-one")
        self.assertEqual((item["status"], item["active"], item["reason"], item["scope"]), ("unavailable", False, "not_available", "connected"))
        self.assertEqual(grants.effective_for_character(self.conn, "char-one"), {"active": False, "scope": None, "reason": "not_available", "fingerprint": fp})
        with self.assertRaises(grants.ScriptLeaseError) as caught:
            grants.assert_runtime_lease(self.conn, "char-one")
        self.assertEqual(caught.exception.reason, "not_available")
        self.conn.execute("UPDATE card_script_grants SET scope='isolated', network_policy='egress' WHERE character_id='char-one'")
        self.assertEqual(self._item("char-one")["reason"], "not_available")
        self.assertFalse(grants.effective_for_character(self.conn, "char-one")["active"])
        self.conn.execute("UPDATE card_script_grants SET network_policy='none' WHERE character_id='char-one'")
        self.assertTrue(grants.effective_for_character(self.conn, "char-one")["active"])

    def test_runtime_lease_assertions_fail_closed_with_specific_reasons(self):
        self.assertTrue(issubclass(grants.ScriptLeaseError, PermissionError))
        self._insert_card("char-one")
        fp = self._item("char-one")["fingerprint"]

        def denied(expected_reason, *args, **kwargs):
            with self.assertRaises(grants.ScriptLeaseError) as caught:
                grants.assert_runtime_lease(self.conn, *args, **kwargs)
            self.assertEqual(caught.exception.reason, expected_reason)
            self.assertEqual(caught.exception.code, expected_reason)

        denied("not_granted", "char-one")
        denied("unknown_character", "char-missing")
        self._enable_and_grant("char-one")
        accepted = grants.assert_runtime_lease(self.conn, "char-one", fingerprint=fp, scope="isolated")
        self.assertEqual(accepted, {"active": True, "scope": "isolated", "reason": "active", "fingerprint": fp})
        denied("fingerprint_mismatch", "char-one", fingerprint="0" * 64)
        denied("scope_mismatch", "char-one", fingerprint=fp, scope="connected")
        grants.set_global(self.conn, False)
        denied("global_disabled", "char-one", fingerprint=fp, scope="isolated")
        grants.set_global(self.conn, True, confirm=True)
        grants.revoke_script(self.conn, "char-one", confirm=True)
        denied("revoked", "char-one", fingerprint=fp)
        self._rewrite("char-one", scripts=[_script(content=BODY + " // changed")])
        denied("fingerprint_mismatch", "char-one", fingerprint=fp)

    def test_repo_reset_all_disables_global_and_grants_cascade(self):
        repo = Repo(pathlib.Path(self.tmp.name) / "repo-reset")
        repo.init()
        ext = {"tavern_helper": [["scripts", [_script()]], ["variables", {}]]}
        created = repo.create_character({"name": "重置测试卡", "extensions": ext})
        cid = created["id"]
        with repo.db() as conn:
            self.assertEqual(grants.get_policy(conn), {"globalEnabled": False})
            self.assertFalse(grants.effective_for_character(conn, cid)["active"])
            grants.set_global(conn, True, confirm=True)
            fp = next(item for item in grants.list_cards(conn) if item["characterId"] == cid)["fingerprint"]
            self.assertTrue(grants.grant_script(conn, cid, fp, confirm=True)["active"])
        repo.reset_all()
        with repo.db() as conn:
            self.assertEqual(grants.get_policy(conn), {"globalEnabled": False})
            self.assertEqual(grants.list_cards(conn), [])
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM card_script_grants").fetchone()[0], 0)
            self.assertEqual(conn.execute("SELECT enabled FROM card_script_global WHERE id=1").fetchone()[0], 0)
            with self.assertRaises(grants.ScriptLeaseError):
                grants.assert_runtime_lease(conn, cid, fingerprint=fp, scope="isolated")
        repo.reset_all()
        with repo.db() as conn:
            self.assertEqual(grants.get_policy(conn), {"globalEnabled": False})
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM card_script_grants").fetchone()[0], 0)


class CardScriptsApiTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix="itavern-card-scripts-api-")
        cls.data_dir = pathlib.Path(cls.tmp) / "data"
        site_dir = pathlib.Path(cls.tmp) / "site"
        (site_dir / "assets").mkdir(parents=True)
        (site_dir / "index.html").write_text("<!doctype html><title>card scripts api test</title>", encoding="utf-8")
        cls.token = "s" * 32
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
        backend_main.AUTH.enabled = True
        backend_main.AUTH.sessions[self.token] = time.time() + 3600

    # ---------------- helpers ----------------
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

    def auth_headers(self, origin=None, cross_site=False, csrf=None):
        hdrs = {"Cookie": f"lin_session={self.token}"}
        if cross_site:
            hdrs["Origin"] = origin or "http://evil.example"
            hdrs["Sec-Fetch-Site"] = "cross-site"
            if csrf:
                hdrs["X-CSRF-Token"] = csrf
                hdrs["Cookie"] = f"lin_session={self.token}; lin_csrf={csrf}"
        else:
            origin = origin or f"http://127.0.0.1:{self.port}"
            hdrs["Origin"] = origin
            hdrs["Sec-Fetch-Site"] = "same-origin"
        return hdrs

    def create_card(self, name="合成 API 卡", ext=None):
        payload = {"name": name}
        if ext is not None:
            payload["extensions"] = ext
        status, obj = self.json_request("POST", "/api/characters", payload, self.auth_headers())
        self.assertEqual(status, 200, obj)
        return obj["id"]

    def script_extensions(self):
        return {
            "tavern_helper": [["scripts", [_script()]], ["variables", {"note": "test"}]],
            "regex_scripts": [_regex("R1", "plain replacement")],
        }

    # ---------------- tests ----------------
    def test_api_auth_gate_blocks_unauthenticated_reads_and_writes(self):
        cid = self.create_card(ext=self.script_extensions())
        for method, path, body in (
            ("GET", "/api/card-scripts", _MISSING),
            ("PUT", "/api/card-scripts/settings", {"enabled": True, "confirm": True}),
            ("POST", f"/api/card-scripts/{cid}/grant", {"fingerprint": "a" * 64, "confirm": True}),
            ("POST", f"/api/card-scripts/{cid}/revoke", {"confirm": True}),
        ):
            for hdrs in (None, {"Cookie": "lin_session=" + "x" * 32}):
                status, obj = self.json_request(method, path, body, hdrs)
                self.assertEqual(status, 401, (method, path))
                self.assertIn("error", obj)
        # Nothing changed while unauthenticated.
        status, state = self.json_request("GET", "/api/card-scripts", headers=self.auth_headers())
        self.assertEqual(status, 200)
        self.assertFalse(state["globalEnabled"])
        self.assertEqual(state["items"][0]["status"], "grant_required")
        self.assertEqual(self._grant_count(), 0)

    def _grant_count(self):
        with backend_main.REPO.db() as conn:
            return conn.execute("SELECT COUNT(*) FROM card_script_grants").fetchone()[0]

    def test_api_rejects_cross_site_writes_even_with_valid_session(self):
        cid = self.create_card(ext=self.script_extensions())
        cross = self.auth_headers(cross_site=True)
        status, obj = self.json_request("PUT", "/api/card-scripts/settings", {"enabled": True, "confirm": True}, cross)
        self.assertEqual(status, 403, obj)
        status, obj = self.json_request("POST", f"/api/card-scripts/{cid}/grant", {"fingerprint": "a" * 64, "confirm": True}, cross)
        self.assertEqual(status, 403, obj)
        status, obj = self.json_request("POST", f"/api/card-scripts/{cid}/revoke", {"confirm": True}, cross)
        self.assertEqual(status, 403, obj)
        # Even a self-supplied matching CSRF cookie/header pair is rejected when the request is cross-site.
        status, obj = self.json_request("PUT", "/api/card-scripts/settings", {"enabled": True, "confirm": True}, self.auth_headers(cross_site=True, csrf="forged-token-value-123456"))
        self.assertEqual(status, 403, obj)
        status, state = self.json_request("GET", "/api/card-scripts", headers=self.auth_headers())
        self.assertEqual(status, 200)
        self.assertFalse(state["globalEnabled"])
        self.assertEqual(state["items"][0]["status"], "grant_required")
        self.assertEqual(self._grant_count(), 0)

    def test_api_full_consent_flow_shapes_errors_and_no_script_content(self):
        cid = self.create_card(ext=self.script_extensions())
        plain_id = self.create_card(name="纯文本卡")
        hdrs = self.auth_headers()

        # Default state: master off, inventory metadata only, no content anywhere in the response.
        status, data = self.request("GET", "/api/card-scripts", headers=hdrs)
        self.assertEqual(status, 200)
        text = data.decode("utf-8")
        for marker in (BODY, "synthetic-card-script-body", "globalThis", "__itMark"):
            self.assertNotIn(marker, text)
        state = json.loads(text)
        self.assertEqual(set(state), {"globalEnabled", "globalUpdatedAt", "items"})
        self.assertFalse(state["globalEnabled"])
        items = {item["characterId"]: item for item in state["items"]}
        self.assertEqual(set(items), {cid, plain_id})
        card = items[cid]
        self.assertEqual((card["name"], card["eligible"], card["status"], card["active"], card["reason"]), ("合成 API 卡", True, "grant_required", False, "not_granted"))
        self.assertEqual((card["scriptCount"], card["enabledScriptCount"], card["inlineScriptCount"]), (1, 1, 0))
        self.assertEqual(card["scripts"], [{"id": "s1", "name": "合成脚本甲", "enabled": True, "size": len(BODY.encode("utf-8"))}])
        self.assertEqual(set(card["scripts"][0]), {"id", "name", "enabled", "size"})
        fp = card["fingerprint"]
        self.assertEqual(len(fp), 64)
        plain = items[plain_id]
        self.assertEqual((plain["eligible"], plain["status"], plain["reason"], plain["scriptCount"], plain["scripts"], plain["fingerprint"]), (False, "ineligible", "no_scripts", 0, [], None))

        # Enabling requires confirm:true.
        for body in ({"enabled": True}, {"enabled": True, "confirm": False}, {"enabled": True, "confirm": "true"}, {"enabled": True, "confirm": 1}):
            status, obj = self.json_request("PUT", "/api/card-scripts/settings", body, hdrs)
            self.assertEqual((status, obj.get("code")), (400, "confirm_required"), body)
        for body in ({"enabled": "yes", "confirm": True}, {}, {"enabled": 1, "confirm": True}):
            status, obj = self.json_request("PUT", "/api/card-scripts/settings", body, hdrs)
            self.assertEqual(status, 400)
        status, obj = self.json_request("PUT", "/api/card-scripts/settings", [True], hdrs)
        self.assertEqual(status, 400)
        status, _ = self.json_request("PUT", "/api/card-scripts/settings", b"not-json", dict(hdrs, **{"Content-Type": "application/json"}))
        self.assertEqual(status, 400)
        status, state = self.json_request("GET", "/api/card-scripts", headers=hdrs)
        self.assertFalse(state["globalEnabled"])

        # Grant before enabling is refused even with the right fingerprint.
        status, obj = self.json_request("POST", f"/api/card-scripts/{cid}/grant", {"fingerprint": fp, "confirm": True}, hdrs)
        self.assertEqual((status, obj.get("code")), (409, "global_disabled"))

        status, obj = self.json_request("PUT", "/api/card-scripts/settings", {"enabled": True, "confirm": True}, hdrs)
        self.assertEqual(status, 200, obj)
        self.assertEqual(obj, {"ok": True, "globalEnabled": True, "updatedAt": obj["updatedAt"]})
        self.assertIsInstance(obj["updatedAt"], str)
        status, state = self.json_request("GET", "/api/card-scripts", headers=hdrs)
        self.assertTrue(state["globalEnabled"])
        self.assertEqual({item["characterId"]: item["status"] for item in state["items"]}, {cid: "grant_required", plain_id: "ineligible"})

        # Grant error matrix: nothing is written on any refusal.
        grant_path = f"/api/card-scripts/{cid}/grant"
        status, obj = self.json_request("POST", grant_path, {"fingerprint": fp, "confirm": False}, hdrs)
        self.assertEqual((status, obj.get("code")), (400, "confirm_required"))
        status, obj = self.json_request("POST", grant_path, {"confirm": True}, hdrs)
        self.assertEqual((status, obj.get("code")), (400, "invalid_fingerprint"))
        status, obj = self.json_request("POST", grant_path, {"fingerprint": "", "confirm": True}, hdrs)
        self.assertEqual((status, obj.get("code")), (400, "invalid_fingerprint"))
        status, obj = self.json_request("POST", grant_path, {"fingerprint": fp, "scope": "global", "confirm": True}, hdrs)
        self.assertEqual((status, obj.get("code")), (400, "invalid_scope"))
        status, obj = self.json_request("POST", grant_path, {"fingerprint": fp, "scope": "connected", "confirm": True}, hdrs)
        self.assertEqual((status, obj.get("code")), (409, "not_available"))
        status, obj = self.json_request("POST", grant_path, {"fingerprint": "b" * 64, "confirm": True}, hdrs)
        self.assertEqual((status, obj.get("code")), (409, "fingerprint_mismatch"))
        status, obj = self.json_request("POST", "/api/card-scripts/char-does-not-exist/grant", {"fingerprint": fp, "confirm": True}, hdrs)
        self.assertEqual((status, obj.get("code")), (404, "character_not_found"))
        status, obj = self.json_request("POST", f"/api/card-scripts/{plain_id}/grant", {"fingerprint": fp, "confirm": True}, hdrs)
        self.assertEqual((status, obj.get("code")), (409, "no_scripts"))
        status, obj = self.json_request("POST", grant_path, [1], hdrs)
        self.assertEqual(status, 400)
        self.assertEqual(self._grant_count(), 0)

        # Successful isolated grant returns the refreshed safe item.
        status, data = self.request("POST", grant_path, {"fingerprint": fp, "scope": "isolated", "confirm": True}, hdrs)
        self.assertEqual(status, 200)
        self.assertNotIn(BODY, data.decode("utf-8"))
        obj = json.loads(data.decode("utf-8"))
        self.assertEqual(set(obj), {"ok", "item"})
        self.assertTrue(obj["ok"])
        granted = obj["item"]
        self.assertEqual((granted["characterId"], granted["status"], granted["active"], granted["reason"]), (cid, "active", True, "active"))
        self.assertEqual((granted["scope"], granted["networkPolicy"], granted["fingerprint"], granted["grantedFingerprint"]), ("isolated", "none", fp, fp))
        self.assertIsInstance(granted["grantedAt"], str)
        self.assertIsNone(granted["revokedAt"])
        status, state = self.json_request("GET", "/api/card-scripts", headers=hdrs)
        self.assertEqual({item["characterId"]: item["status"] for item in state["items"]}, {cid: "active", plain_id: "ineligible"})

        # Revoke requires confirm and transitions to revoked.
        revoke_path = f"/api/card-scripts/{cid}/revoke"
        status, obj = self.json_request("POST", revoke_path, {"confirm": False}, hdrs)
        self.assertEqual((status, obj.get("code")), (400, "confirm_required"))
        status, obj = self.json_request("POST", revoke_path, {}, hdrs)
        self.assertEqual((status, obj.get("code")), (400, "confirm_required"))
        status, state = self.json_request("GET", "/api/card-scripts", headers=hdrs)
        self.assertEqual(next(item for item in state["items"] if item["characterId"] == cid)["active"], True)
        status, data = self.request("POST", revoke_path, {"confirm": True}, hdrs)
        self.assertEqual(status, 200)
        self.assertNotIn(BODY, data.decode("utf-8"))
        revoked = json.loads(data.decode("utf-8"))["item"]
        self.assertEqual((revoked["status"], revoked["active"], revoked["reason"]), ("revoked", False, "revoked"))
        self.assertIsNotNone(revoked["revokedAt"])
        self.assertEqual(revoked["grantedFingerprint"], fp)
        status, obj = self.json_request("POST", "/api/card-scripts/char-does-not-exist/revoke", {"confirm": True}, hdrs)
        self.assertEqual((status, obj.get("code")), (404, "character_not_found"))

        # Regrant, then pause globally: grant survives, card is paused, runtime disabled.
        status, obj = self.json_request("POST", grant_path, {"fingerprint": fp, "confirm": True}, hdrs)
        self.assertEqual((status, obj["item"]["status"], obj["item"]["revokedAt"]), (200, "active", None))
        status, obj = self.json_request("PUT", "/api/card-scripts/settings", {"enabled": False}, hdrs)
        self.assertEqual(status, 200, obj)
        self.assertEqual((obj["ok"], obj["globalEnabled"]), (True, False))
        self.assertIsInstance(obj["updatedAt"], str)
        status, state = self.json_request("GET", "/api/card-scripts", headers=hdrs)
        self.assertFalse(state["globalEnabled"])
        paused = next(item for item in state["items"] if item["characterId"] == cid)
        self.assertEqual((paused["status"], paused["active"], paused["reason"]), ("paused", False, "global_disabled"))
        self.assertEqual((paused["fingerprint"], paused["grantedFingerprint"]), (fp, fp))
        self.assertIsNone(paused["revokedAt"])
        with backend_main.REPO.db() as conn:
            self.assertEqual(grants.effective_for_character(conn, cid)["reason"], "global_disabled")
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM card_script_grants WHERE character_id=?", (cid,)).fetchone()[0], 1)

        # Re-enable without re-granting: the original consent is active again.
        status, obj = self.json_request("PUT", "/api/card-scripts/settings", {"enabled": True, "confirm": True}, hdrs)
        self.assertEqual((status, obj["globalEnabled"]), (200, True))
        with backend_main.REPO.db() as conn:
            self.assertTrue(grants.effective_for_character(conn, cid)["active"])
            self.assertTrue(grants.assert_runtime_lease(conn, cid, fingerprint=fp, scope="isolated")["active"])


if __name__ == "__main__":
    unittest.main()
