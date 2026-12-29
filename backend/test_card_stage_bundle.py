"""Lease-gated helper source delivery: no evaluation and conservative redaction."""
import json
import pathlib
import shutil
import tempfile
import time
import unittest
from unittest import mock

from backend import card_script_grants as grants
from backend import card_stage_bundle as bundles
from backend import card_stage_gateway as gateway
from backend.database.repo import Repo
from backend.database.connection import init_db

class BundleTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="itavern-stage-bundle-")
        self.repo = Repo(pathlib.Path(self.tmp.name) / "data")
        init_db(self.repo.db_path)
        scripts = [
            {"id":"on","name":"Enabled Source","enabled":True,"content":"// SAFE_CANARY enabled <tag>\nconst answer = 42;"},
            {"id":"off","name":"Disabled Source","enabled":False,"content":"// NEVER_INCLUDE disabled payload"},
        ]
        doc = {"spec":"chara_card_v3","data":{"name":"Bundle Card","extensions":{"tavern_helper":{"scripts":scripts},"regex_scripts":[]}}}
        self.card = self.repo.create_character({"name":"Bundle Card"})["id"]
        with self.repo.db() as conn:
            grants.ensure_schema(conn); gateway.ensure_schema(conn)
            conn.execute("UPDATE characters SET raw_json=?, extensions_json=? WHERE id=?", (json.dumps(doc), json.dumps(doc["data"]["extensions"]), self.card))
            conn.commit()
        self.session = self.repo.create_session({"charId": self.card, "title":"Bundle Chat"})["id"]
        with self.repo.db() as conn:
            grants.set_global(conn, True, confirm=True)
            item = next(x for x in grants.list_cards(conn) if x["characterId"] == self.card)
            self.assertIsNotNone(item["fingerprint"])
            self.assertEqual(item["enabledScriptCount"], 1)
            grants.grant_script(conn, self.card, item["fingerprint"], confirm=True)

    def tearDown(self):
        self.tmp.cleanup()

    def _issue(self, ttl=60):
        with self.repo.db() as conn:
            return gateway.issue_snapshot(conn, self.card, self.session, ttl)["leaseToken"]

    def _get(self, token):
        with self.repo.db() as conn:
            return bundles.get_runtime_bundle(conn, token)

    def test_returns_exact_enabled_source_and_metadata(self):
        raw = self._issue(); result = self._get(raw)
        self.assertEqual(result["kind"], bundles.BUNDLE_KIND)
        self.assertEqual(result["protocolVersion"], "1")
        self.assertEqual(result["executionEnabled"], False)
        self.assertEqual(len(result["scripts"]), 1)
        s = result["scripts"][0]
        self.assertEqual(s["id"], "on"); self.assertEqual(s["name"], "Enabled Source")
        self.assertEqual(s["source"], "// SAFE_CANARY enabled <tag>\nconst answer = 42;")
        self.assertEqual(result["totalBytes"], len(s["source"].encode()))
        self.assertEqual(len(s["sha256"]), 64)
        self.assertEqual(result["omittedDisabledScripts"], 1)

    def test_disabled_source_never_returned(self):
        result = self._get(self._issue())
        rendered = json.dumps(result)
        self.assertNotIn("NEVER_INCLUDE", rendered)
        self.assertNotIn("Disabled Source", rendered)
        self.assertEqual(result["inlineScriptsOmitted"], True)
        self.assertEqual(result["inlineScriptReason"], "separate_permission_required")

    def test_token_never_echoed(self):
        raw = self._issue(); self.assertNotIn(raw, json.dumps(self._get(raw)))

    def test_invalid_and_missing_tokens_refused(self):
        for token in ("", "not-a-token", "a" * 100):
            with self.assertRaises(gateway.StageLeaseError) as ctx:
                self._get(token)
            self.assertEqual(ctx.exception.code, "invalid_lease")

    def test_revoked_lease_refused(self):
        raw = self._issue()
        with self.repo.db() as conn:
            self.assertTrue(gateway.revoke_lease(conn, raw))
        with self.assertRaises(gateway.StageLeaseError) as ctx:
            self._get(raw)
        self.assertEqual(ctx.exception.code, "lease_revoked")

    def test_expired_lease_refused(self):
        raw = self._issue(ttl=5)
        with self.assertRaises(gateway.StageLeaseError) as ctx:
            with self.repo.db() as conn:
                bundles.get_runtime_bundle(conn, raw, now=time.time() + 120)
        self.assertEqual(ctx.exception.code, "lease_expired")

    def test_global_disable_revokes_delivery(self):
        raw = self._issue()
        with self.repo.db() as conn:
            grants.set_global(conn, False)
        with self.assertRaises(gateway.StageLeaseError) as ctx:
            self._get(raw)
        self.assertEqual(ctx.exception.status, 403)

    def test_per_card_revoke_refuses(self):
        raw = self._issue()
        with self.repo.db() as conn:
            grants.revoke_script(conn, self.card, confirm=True)
        with self.assertRaises(gateway.StageLeaseError) as ctx:
            self._get(raw)
        self.assertEqual(ctx.exception.status, 403)

    def test_mutated_script_fingerprint_invalidates(self):
        raw = self._issue()
        with self.repo.db() as conn:
            row = conn.execute("SELECT raw_json FROM characters WHERE id=?", (self.card,)).fetchone()
            doc = json.loads(row["raw_json"]); ext = doc["data"]["extensions"]; ext["tavern_helper"]["scripts"][0]["content"] += "\n// changed"
            conn.execute("UPDATE characters SET raw_json=? WHERE id=?", (json.dumps(doc), self.card))
        with self.assertRaises(gateway.StageLeaseError) as ctx:
            self._get(raw)
        self.assertEqual(ctx.exception.code, "fingerprint_mismatch")

    def test_other_character_lease_cannot_read_this_bundle(self):
        other = self.repo.create_character({"name":"Other", "raw_json": json.dumps({"data":{"extensions":{"tavern_helper":{"scripts":[{"id":"x","name":"Other","enabled":True,"content":"OTHER_SECRET_SOURCE"}]}}}})})["id"]
        raw = self._issue(); result = self._get(raw)
        self.assertEqual(result["characterId"], self.card); self.assertNotIn("OTHER_SECRET_SOURCE", json.dumps(result))

    def _replace_scripts(self, scripts):
        with self.repo.db() as conn:
            row = conn.execute("SELECT raw_json FROM characters WHERE id=?", (self.card,)).fetchone(); doc = json.loads(row["raw_json"]); ext = doc["data"]["extensions"]; ext["tavern_helper"]["scripts"] = scripts
            conn.execute("UPDATE characters SET raw_json=?, extensions_json=? WHERE id=?", (json.dumps(doc), json.dumps(ext), self.card))
            item = next(x for x in grants.list_cards(conn) if x["characterId"] == self.card)
            if item["fingerprint"]:
                grants.grant_script(conn, self.card, item["fingerprint"], confirm=True)

    def test_too_many_enabled_scripts_refused(self):
        scripts = [{"id":f"s{i}","name":f"S{i}","enabled":True,"content":"x"} for i in range(bundles.MAX_ENABLED_SCRIPTS + 1)]
        self._replace_scripts(scripts)
        raw = self._issue()
        with self.assertRaises(bundles.BundleError) as ctx:
            self._get(raw)
        self.assertEqual(ctx.exception.status, 413)
        self.assertEqual(ctx.exception.code, "bundle_too_large")

    def test_total_source_limit_refused_even_one_script(self):
        huge = "x" * (bundles.MAX_TOTAL_SOURCE_BYTES + 1)
        self._replace_scripts([{"id":"big","name":"Big","enabled":True,"content":huge}])
        raw = self._issue()
        with self.assertRaises(bundles.BundleError) as ctx:
            self._get(raw)
        self.assertEqual(ctx.exception.status, 413)

    def test_empty_enabled_source_is_not_a_script(self):
        self._replace_scripts([{"id":"empty","name":"Empty","enabled":True,"content":"   "}])
        result = self._get(self._issue())
        self.assertEqual(result["scripts"], []); self.assertEqual(result["totalBytes"], 0)

    def test_result_snapshot_copies_do_not_corrupt_db(self):
        result = self._get(self._issue()); result["scripts"][0]["source"] = "tampered"
        self.assertIn("SAFE_CANARY", self._get(self._issue())["scripts"][0]["source"])

if __name__ == "__main__": unittest.main()
