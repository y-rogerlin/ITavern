"""Durable character regex trust and raw/derived message text tests on temporary SQLite databases."""
from __future__ import annotations

import copy
import hashlib
import json
import logging
import tempfile
import unittest
from pathlib import Path

from backend.card_regex_store import (
    canonical_rules,
    delete_derived_messages,
    ensure_schema,
    get_message_version,
    get_message_versions,
    get_raw_message,
    get_trust,
    import_character_regexes,
    is_trusted,
    list_rules,
    mask_rule,
    mask_rules,
    rules_fingerprint,
    save_derived_message,
    save_raw_message,
    set_trust,
    trusted_rules,
)
from backend.database.connection import connect


class CardRegexStoreTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.conn = connect(Path(self.tmp.name) / "regex-store.db")
        self.conn.executescript(
            """
            CREATE TABLE characters(id TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '');
            CREATE TABLE messages(
              session_id TEXT NOT NULL,
              sequence INTEGER NOT NULL,
              id TEXT NOT NULL,
              candidates_json TEXT NOT NULL DEFAULT '[""]',
              PRIMARY KEY(session_id, sequence),
              UNIQUE(session_id, id)
            );
            """
        )
        ensure_schema(self.conn)

    def tearDown(self):
        self.conn.close()
        self.tmp.cleanup()

    def _char(self, cid):
        self.conn.execute("INSERT INTO characters(id,name) VALUES(?,?)", (cid, cid))
        return cid

    def _message(self, sid, seq, mid, content="原始文本"):
        self.conn.execute(
            "INSERT INTO messages(session_id,sequence,id,candidates_json) VALUES(?,?,?,?)",
            (sid, seq, mid, json.dumps([content], ensure_ascii=False)),
        )
        return sid, mid

    def _rule(self, i=0, **overrides):
        rule = {
            "id": f"rule-{i}",
            "scriptName": f"规则{i}",
            "findRegex": f"图案{i}",
            "replaceString": f"替换内容{i}",
            "placement": [2],
            "trimStrings": [],
            "disabled": False,
            "markdownOnly": False,
            "promptOnly": False,
            "runOnEdit": False,
            "minDepth": None,
            "maxDepth": None,
        }
        rule.update(overrides)
        return rule

    def _five_rules(self):
        return [
            self._rule(0, disabled=True),
            self._rule(
                1,
                placement=[2, 6],
                trimStrings=["甲", "乙"],
                markdownOnly=True,
                promptOnly=True,
                runOnEdit=True,
                minDepth=0,
                maxDepth=4,
            ),
            self._rule(2),
            self._rule(3, placement=[1]),
            self._rule(4, findRegex=r"雨\s*(夜)", replaceString=r"\1声"),
        ]

    def _insert_manual(self, cid, script_id, position, name="手工规则"):
        self.conn.execute(
            """INSERT INTO character_regex_scripts(
              id,character_id,name,find_regex,replace_string,placement_json,markdown_only,prompt_only,
              run_on_edit,trim_strings_json,min_depth,max_depth,disabled,position,source,
              source_fingerprint,created_at,updated_at
            ) VALUES(?,?,?,?,?,'[1]',0,0,0,'[]',NULL,NULL,0,?,'manual',NULL,'2026-01-01T00:00:00+08:00','2026-01-01T00:00:00+08:00')""",
            (script_id, cid, name, "手工查找", "手工替换", position),
        )

    def test_schema_migration_is_idempotent_additive_and_keeps_data(self):
        diag = self.conn.execute("PRAGMA foreign_keys").fetchone()[0]
        self.assertEqual(diag, 1)
        self.assertEqual(
            [row[1] for row in self.conn.execute("PRAGMA table_info(messages)").fetchall()],
            ["session_id", "sequence", "id", "candidates_json"],
        )
        cid = self._char("c-schema")
        result = import_character_regexes(self.conn, cid, self._five_rules(), source_fingerprint="card-fp")
        set_trust(self.conn, cid, True)
        sid, mid = self._message("s-schema", 1, "m-schema", "保留原文")
        save_derived_message(self.conn, sid, mid, "display", "展示文本", raw_content="保留原文", revision="r1")

        ensure_schema(self.conn)
        ensure_schema(self.conn)

        tables = {row[0] for row in self.conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()}
        self.assertTrue({"characters", "messages", "character_regex_scripts", "character_regex_trust", "message_text_versions"} <= tables)
        self.assertEqual(
            [row[1] for row in self.conn.execute("PRAGMA table_info(character_regex_scripts)").fetchall()],
            [
                "id", "character_id", "name", "find_regex", "replace_string", "placement_json",
                "markdown_only", "prompt_only", "run_on_edit", "trim_strings_json", "min_depth",
                "max_depth", "disabled", "position", "source", "source_fingerprint", "created_at", "updated_at",
                "substitute_regex",
            ],
        )
        self.assertEqual(
            [row[1] for row in self.conn.execute("PRAGMA table_info(character_regex_trust)").fetchall()],
            ["character_id", "trusted", "scope", "fingerprint", "trusted_at", "revoked_at"],
        )
        self.assertEqual(
            [row[1] for row in self.conn.execute("PRAGMA table_info(message_text_versions)").fetchall()],
            ["session_id", "message_id", "variant", "content", "revision", "updated_at"],
        )
        triggers = self.conn.execute("SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'trg_character_regex_scripts_%'").fetchall()
        self.assertEqual(len(triggers), 3)
        self.assertEqual(len(list_rules(self.conn, cid)), 5)
        self.assertEqual(result["count"], 5)
        self.assertTrue(is_trusted(self.conn, cid))
        self.assertEqual(get_raw_message(self.conn, sid, mid), "保留原文")
        self.assertEqual(get_message_version(self.conn, sid, mid, "display")["content"], "展示文本")
        self.assertEqual(self.conn.execute("PRAGMA foreign_key_check").fetchall(), [])

    def test_import_five_rules_untrusted_and_flags_preserved(self):
        cid = self._char("c-five")
        rules = self._five_rules()
        result = import_character_regexes(self.conn, cid, rules, source_fingerprint="card-rev-1")

        self.assertEqual(result["count"], 5)
        self.assertEqual(result["total"], 5)
        self.assertFalse(result["trusted"])
        self.assertFalse(result["revoked"])
        self.assertRegex(result["fingerprint"], r"^[0-9a-f]{64}$")
        stored = list_rules(self.conn, cid)
        self.assertEqual(len(stored), 5)
        self.assertEqual([rule["position"] for rule in stored], [0, 1, 2, 3, 4])
        self.assertEqual([rule["disabled"] for rule in stored], [True, False, False, False, False])
        self.assertEqual([rule["name"] for rule in stored], [rule["scriptName"] for rule in rules])
        rich = stored[1]
        self.assertEqual(rich["placement"], [2, 6])
        self.assertEqual(rich["trim_strings"], ["甲", "乙"])
        self.assertTrue(rich["markdown_only"])
        self.assertTrue(rich["prompt_only"])
        self.assertTrue(rich["run_on_edit"])
        self.assertEqual((rich["min_depth"], rich["max_depth"]), (0, 4))
        self.assertTrue(all(rule["source"] == "card" for rule in stored))
        self.assertTrue(all(rule["source_fingerprint"] == "card-rev-1" for rule in stored))
        self.assertEqual(stored[4]["find_regex"], r"雨\s*(夜)")
        self.assertEqual(stored[4]["replace_string"], r"\1声")
        self.assertTrue(all(rule["id"] and rule["created_at"] and rule["updated_at"] for rule in stored))
        self.assertEqual(len(list_rules(self.conn, cid, include_disabled=False)), 4)

        trust = get_trust(self.conn, cid)
        self.assertFalse(trust["trusted"])
        self.assertFalse(trust["effective"])
        self.assertIsNone(trust["fingerprint"])
        self.assertEqual(trust["current_fingerprint"], result["fingerprint"])
        self.assertEqual(trust["rules_count"], 5)
        self.assertEqual(trust["reason"], "not_trusted")
        self.assertIsNone(trust["revoked_at"])
        self.assertFalse(is_trusted(self.conn, cid))
        decision = trusted_rules(self.conn, cid)
        self.assertFalse(decision["trusted"])
        self.assertEqual(decision["rules"], [])

    def test_enabling_requires_rules_and_matching_reviewed_snapshot(self):
        cid = self._char("c-snapshot")
        with self.assertRaises(ValueError):
            set_trust(self.conn, cid, True)
        self.assertEqual(get_trust(self.conn, cid)["reason"], "no_rules")
        self.assertFalse(is_trusted(self.conn, cid))

        rules = self._five_rules()
        result = import_character_regexes(self.conn, cid, rules)
        reviewed = copy.deepcopy(rules)
        reviewed[0]["disabled"] = False
        with self.assertRaises(ValueError):
            set_trust(self.conn, cid, True, reviewed)
        self.assertFalse(get_trust(self.conn, cid)["trusted"])
        with self.assertRaises(ValueError):
            set_trust(self.conn, cid, True, reviewed + [self._rule(9)])
        self.assertFalse(is_trusted(self.conn, cid))

        trust = set_trust(self.conn, cid, True, rules_snapshot=rules)
        expected = rules_fingerprint(rules)
        self.assertTrue(trust["trusted"])
        self.assertEqual(trust["fingerprint"], expected)
        self.assertEqual(trust["fingerprint"], result["fingerprint"])
        self.assertEqual(trust["current_fingerprint"], expected)
        self.assertEqual(rules_fingerprint(canonical_rules(rules)), expected)
        decision = trusted_rules(self.conn, cid)
        self.assertTrue(decision["trusted"])
        self.assertTrue(decision["effective"])
        self.assertIsNone(decision["reason"])
        self.assertEqual(decision["rules"], list_rules(self.conn, cid))

    def test_explicit_false_clears_grant_and_retrust_is_required(self):
        cid = self._char("c-clear")
        import_character_regexes(self.conn, cid, self._five_rules())
        enabled = set_trust(self.conn, cid, True)
        fingerprint = enabled["fingerprint"]
        self.assertEqual(enabled["scope"], "full")
        self.assertRegex(fingerprint, r"^[0-9a-f]{64}$")
        self.assertIsNotNone(enabled["trusted_at"])
        self.assertIsNone(enabled["revoked_at"])
        row = self.conn.execute("SELECT * FROM character_regex_trust WHERE character_id=?", (cid,)).fetchone()
        self.assertEqual((row["trusted"], row["scope"], row["fingerprint"]), (1, "full", fingerprint))

        cleared = set_trust(self.conn, cid, False)
        self.assertFalse(cleared["trusted"])
        self.assertIsNone(cleared["fingerprint"])
        self.assertIsNone(cleared["trusted_at"])
        self.assertIsNotNone(cleared["revoked_at"])
        self.assertEqual(cleared["current_fingerprint"], fingerprint)
        row = self.conn.execute("SELECT * FROM character_regex_trust WHERE character_id=?", (cid,)).fetchone()
        self.assertEqual(row["trusted"], 0)
        self.assertIsNone(row["fingerprint"])
        self.assertIsNone(row["trusted_at"])
        self.assertFalse(is_trusted(self.conn, cid))
        self.assertEqual(trusted_rules(self.conn, cid)["rules"], [])

        reenabled = set_trust(self.conn, cid, True, rules_snapshot=fingerprint)
        self.assertTrue(reenabled["trusted"])
        self.assertEqual(reenabled["fingerprint"], fingerprint)
        self.assertIsNone(reenabled["revoked_at"])
        self.assertIsNotNone(reenabled["trusted_at"])
        self.assertTrue(is_trusted(self.conn, cid))

    def test_reimport_changed_rules_revokes_and_updates_fingerprint(self):
        cid = self._char("c-change")
        rules = self._five_rules()
        first = import_character_regexes(self.conn, cid, rules)
        set_trust(self.conn, cid, True)

        changed = copy.deepcopy(rules)
        changed[2]["replaceString"] = "修改后的替换"
        second = import_character_regexes(self.conn, cid, changed)
        self.assertEqual(second["count"], 5)
        self.assertTrue(second["revoked"])
        self.assertFalse(second["trusted"])
        self.assertNotEqual(second["fingerprint"], first["fingerprint"])
        self.assertEqual(second["fingerprint"], rules_fingerprint(changed))
        trust = get_trust(self.conn, cid)
        self.assertFalse(trust["trusted"])
        self.assertFalse(trust["effective"])
        self.assertIsNone(trust["fingerprint"])
        self.assertEqual(trust["current_fingerprint"], second["fingerprint"])
        self.assertIsNotNone(trust["revoked_at"])
        self.assertFalse(is_trusted(self.conn, cid))
        self.assertEqual(trusted_rules(self.conn, cid)["rules"], [])
        self.assertEqual(list_rules(self.conn, cid)[2]["replace_string"], "修改后的替换")

        third = import_character_regexes(self.conn, cid, changed[:3])
        self.assertFalse(third["revoked"])
        self.assertFalse(third["trusted"])
        self.assertEqual(third["count"], 3)
        self.assertEqual(len(list_rules(self.conn, cid)), 3)
        self.assertFalse(is_trusted(self.conn, cid))
        self.assertIsNone(get_trust(self.conn, cid)["fingerprint"])

    def test_reimport_identical_rules_preserves_existing_grant(self):
        cid = self._char("c-same")
        rules = self._five_rules()
        first = import_character_regexes(self.conn, cid, rules)
        enabled = set_trust(self.conn, cid, True)
        trusted_at = enabled["trusted_at"]

        again = import_character_regexes(self.conn, cid, copy.deepcopy(rules), source_fingerprint="same-card")
        self.assertEqual(again["count"], 5)
        self.assertFalse(again["revoked"])
        self.assertTrue(again["trusted"])
        self.assertEqual(again["fingerprint"], first["fingerprint"])
        trust = get_trust(self.conn, cid)
        self.assertTrue(trust["trusted"])
        self.assertEqual(trust["fingerprint"], first["fingerprint"])
        self.assertEqual(trust["trusted_at"], trusted_at)
        self.assertIsNone(trust["revoked_at"])
        self.assertEqual(len(trusted_rules(self.conn, cid)["rules"]), 5)

    def test_reverting_rules_does_not_silently_restore_trust(self):
        cid = self._char("c-revert")
        original = self._five_rules()
        import_character_regexes(self.conn, cid, original)
        set_trust(self.conn, cid, True)
        toggled = copy.deepcopy(original)
        toggled[0]["disabled"] = False
        revoked = import_character_regexes(self.conn, cid, toggled)
        self.assertTrue(revoked["revoked"])
        self.assertFalse(revoked["trusted"])

        restored = import_character_regexes(self.conn, cid, original)
        self.assertFalse(restored["revoked"])
        self.assertFalse(restored["trusted"])
        self.assertEqual(restored["fingerprint"], rules_fingerprint(original))
        trust = get_trust(self.conn, cid)
        self.assertFalse(trust["trusted"])
        self.assertIsNone(trust["fingerprint"])
        self.assertFalse(is_trusted(self.conn, cid))
        self.assertEqual(trusted_rules(self.conn, cid)["rules"], [])

        manual = set_trust(self.conn, cid, True, rules_snapshot=original)
        self.assertTrue(manual["trusted"])
        self.assertTrue(is_trusted(self.conn, cid))
        self.assertEqual(len(trusted_rules(self.conn, cid)["rules"]), 5)

    def test_direct_script_edit_revokes_through_trigger_and_stays_revoked(self):
        cid = self._char("c-trigger")
        rules = self._five_rules()
        import_character_regexes(self.conn, cid, rules)
        set_trust(self.conn, cid, True)
        original = list_rules(self.conn, cid)[2]["replace_string"]

        self.conn.execute(
            "UPDATE character_regex_scripts SET replace_string=? WHERE character_id=? AND position=2",
            ("直接改库", cid),
        )
        trust = get_trust(self.conn, cid)
        self.assertFalse(trust["trusted"])
        self.assertIsNotNone(trust["revoked_at"])
        self.assertFalse(is_trusted(self.conn, cid))
        self.assertEqual(trusted_rules(self.conn, cid)["rules"], [])
        row = self.conn.execute("SELECT * FROM character_regex_trust WHERE character_id=?", (cid,)).fetchone()
        self.assertEqual(row["trusted"], 0)
        self.assertIsNone(row["fingerprint"])

        self.conn.execute(
            "UPDATE character_regex_scripts SET replace_string=? WHERE character_id=? AND position=2",
            (original, cid),
        )
        self.assertFalse(is_trusted(self.conn, cid))
        self.assertEqual(get_trust(self.conn, cid)["current_fingerprint"], rules_fingerprint(rules))
        self.assertTrue(set_trust(self.conn, cid, True)["trusted"])

        self.conn.execute("DELETE FROM character_regex_scripts WHERE character_id=? AND position=4", (cid,))
        self.assertFalse(is_trusted(self.conn, cid))
        self.assertEqual(get_trust(self.conn, cid)["rules_count"], 4)

    def test_tampered_fingerprint_is_untrusted_and_revocation_persists(self):
        cid = self._char("c-tamper")
        rules = self._five_rules()
        import_character_regexes(self.conn, cid, rules)
        enabled = set_trust(self.conn, cid, True)
        self.conn.execute("UPDATE character_regex_trust SET fingerprint=? WHERE character_id=?", ("0" * 64, cid))
        trust = get_trust(self.conn, cid)
        self.assertFalse(trust["trusted"])
        self.assertEqual(trust["reason"], "fingerprint_mismatch")
        self.assertIsNone(trust["fingerprint"])
        self.assertEqual(trust["current_fingerprint"], enabled["fingerprint"])
        self.assertIsNotNone(trust["revoked_at"])
        row = self.conn.execute("SELECT * FROM character_regex_trust WHERE character_id=?", (cid,)).fetchone()
        self.assertEqual(row["trusted"], 0)
        self.assertIsNone(row["fingerprint"])
        self.assertFalse(is_trusted(self.conn, cid))
        self.assertFalse(import_character_regexes(self.conn, cid, rules)["trusted"])
        self.assertFalse(is_trusted(self.conn, cid))

    def test_cards_are_isolated_even_with_colliding_external_ids(self):
        first, second = self._char("c-a"), self._char("c-b")
        a_rules = [self._rule(0, replaceString="甲卡替换"), self._rule(1, replaceString="甲卡其他")]
        b_rules = [self._rule(0, replaceString="乙卡替换")]
        a_result = import_character_regexes(self.conn, first, a_rules)
        b_result = import_character_regexes(self.conn, second, b_rules)
        set_trust(self.conn, first, True)
        set_trust(self.conn, second, True)
        self.assertTrue(is_trusted(self.conn, first))
        self.assertTrue(is_trusted(self.conn, second))
        self.assertNotEqual(a_result["fingerprint"], b_result["fingerprint"])

        ids = [row[0] for row in self.conn.execute("SELECT id FROM character_regex_scripts").fetchall()]
        self.assertEqual(len(ids), len(set(ids)))
        self.assertEqual([rule["replace_string"] for rule in list_rules(self.conn, first)], ["甲卡替换", "甲卡其他"])
        self.assertEqual([rule["replace_string"] for rule in list_rules(self.conn, second)], ["乙卡替换"])
        self.assertEqual([rule["character_id"] for rule in list_rules(self.conn, first)], [first, first])

        changed = copy.deepcopy(a_rules)
        changed[0]["replaceString"] = "甲卡改"
        result = import_character_regexes(self.conn, first, changed)
        self.assertTrue(result["revoked"])
        self.assertFalse(is_trusted(self.conn, first))
        self.assertTrue(is_trusted(self.conn, second))
        self.assertEqual(get_trust(self.conn, second)["fingerprint"], rules_fingerprint(b_rules))
        self.assertEqual(len(list_rules(self.conn, second)), 1)

    def test_deleting_character_cascades_scripts_and_trust_only_for_that_card(self):
        first, second = self._char("c-del-a"), self._char("c-del-b")
        import_character_regexes(self.conn, first, self._five_rules())
        import_character_regexes(self.conn, second, self._five_rules()[:2])
        set_trust(self.conn, first, True)
        set_trust(self.conn, second, True)

        self.conn.execute("DELETE FROM characters WHERE id=?", (first,))
        self.assertEqual(self.conn.execute("SELECT COUNT(*) FROM character_regex_scripts WHERE character_id=?", (first,)).fetchone()[0], 0)
        self.assertEqual(self.conn.execute("SELECT COUNT(*) FROM character_regex_trust WHERE character_id=?", (first,)).fetchone()[0], 0)
        self.assertEqual(list_rules(self.conn, first), [])
        self.assertFalse(is_trusted(self.conn, first))
        self.assertEqual(get_trust(self.conn, first)["reason"], "no_rules")
        self.assertEqual(len(list_rules(self.conn, second)), 2)
        self.assertTrue(is_trusted(self.conn, second))
        self.assertEqual(self.conn.execute("PRAGMA foreign_key_check").fetchall(), [])

    def test_canonical_hash_key_order_stable_list_order_significant(self):
        base = self._five_rules()
        fingerprint = rules_fingerprint(base)
        self.assertRegex(fingerprint, r"^[0-9a-f]{64}$")
        canonical = canonical_rules(base)
        expected = hashlib.sha256(
            json.dumps(canonical, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
        ).hexdigest()
        self.assertEqual(fingerprint, expected)
        self.assertEqual(fingerprint, rules_fingerprint(copy.deepcopy(base)))
        reordered_keys = [{key: rule[key] for key in reversed(list(rule.keys()))} for rule in base]
        self.assertEqual(fingerprint, rules_fingerprint(reordered_keys))

        snake = [
            {
                "id": rule["id"],
                "name": rule["scriptName"],
                "find_regex": rule["findRegex"],
                "replace_string": rule["replaceString"],
                "placement": rule["placement"],
                "markdown_only": rule["markdownOnly"],
                "prompt_only": rule["promptOnly"],
                "run_on_edit": rule["runOnEdit"],
                "trim_strings": rule["trimStrings"],
                "min_depth": rule["minDepth"],
                "max_depth": rule["maxDepth"],
                "disabled": rule["disabled"],
            }
            for rule in base
        ]
        self.assertEqual(fingerprint, rules_fingerprint(snake))
        self.assertEqual([entry["placement"] for entry in canonical], [[2], [2, 6], [2], [1], [2]])
        self.assertTrue(all(isinstance(entry["disabled"], bool) for entry in canonical))

        self.assertNotEqual(fingerprint, rules_fingerprint(list(reversed(base))))
        swapped = copy.deepcopy(base)
        swapped[0], swapped[4] = swapped[4], swapped[0]
        self.assertNotEqual(fingerprint, rules_fingerprint(swapped))
        placement = copy.deepcopy(base)
        placement[1]["placement"] = [6, 2]
        self.assertNotEqual(fingerprint, rules_fingerprint(placement))
        trim = copy.deepcopy(base)
        trim[1]["trimStrings"] = ["乙", "甲"]
        self.assertNotEqual(fingerprint, rules_fingerprint(trim))
        disabled = copy.deepcopy(base)
        disabled[0]["disabled"] = False
        self.assertNotEqual(fingerprint, rules_fingerprint(disabled))
        replacement = copy.deepcopy(base)
        replacement[0]["replaceString"] = "另一个替换"
        self.assertNotEqual(fingerprint, rules_fingerprint(replacement))

        cid = self._char("c-hash")
        result = import_character_regexes(self.conn, cid, snake)
        self.assertEqual(result["fingerprint"], fingerprint)
        self.assertEqual(rules_fingerprint(list_rules(self.conn, cid)), fingerprint)

    def test_manual_rules_survive_card_reimport_and_follow_card_positions(self):
        cid = self._char("c-manual")
        self._insert_manual(cid, "manual-1", 0)
        rules = self._five_rules()
        first = import_character_regexes(self.conn, cid, rules[:2])
        self.assertEqual((first["count"], first["total"]), (2, 3))
        stored = list_rules(self.conn, cid)
        self.assertEqual([rule["position"] for rule in stored], [0, 1, 2])
        self.assertEqual([rule["source"] for rule in stored], ["card", "card", "manual"])
        self.assertEqual(stored[2]["id"], "manual-1")
        self.assertEqual(stored[2]["name"], "手工规则")
        self.assertEqual(stored[2]["created_at"], "2026-01-01T00:00:00+08:00")

        enabled = set_trust(self.conn, cid, True)
        self.assertEqual(get_trust(self.conn, cid)["rules_count"], 3)
        self.assertEqual(enabled["fingerprint"], rules_fingerprint(stored))
        second = import_character_regexes(self.conn, cid, rules[:1])
        self.assertEqual((second["count"], second["total"]), (1, 2))
        stored = list_rules(self.conn, cid)
        self.assertEqual([rule["position"] for rule in stored], [0, 1])
        self.assertEqual([rule["source"] for rule in stored], ["card", "manual"])
        self.assertEqual(stored[1]["id"], "manual-1")
        self.assertTrue(second["revoked"])
        self.assertFalse(is_trusted(self.conn, cid))

    def test_invalid_import_rolls_back_rules_and_trust(self):
        cid = self._char("c-rollback")
        rules = self._five_rules()
        result = import_character_regexes(self.conn, cid, rules)
        set_trust(self.conn, cid, True)
        before = list_rules(self.conn, cid)

        bad = copy.deepcopy(rules)
        bad[0]["replaceString"] = "不应出现的秘密替换"
        bad[1]["placement"] = {"not": "a list"}
        with self.assertRaises(ValueError) as caught:
            import_character_regexes(self.conn, cid, bad)
        self.assertNotIn("不应出现的秘密替换", str(caught.exception))
        self.assertEqual(list_rules(self.conn, cid), before)
        trust = get_trust(self.conn, cid)
        self.assertTrue(trust["trusted"])
        self.assertEqual(trust["fingerprint"], result["fingerprint"])
        self.assertTrue(is_trusted(self.conn, cid))

        with self.assertRaises(KeyError):
            import_character_regexes(self.conn, "missing-char", rules)
        with self.assertRaises(KeyError):
            set_trust(self.conn, "missing-char", True)

    def test_raw_is_preserved_across_derived_updates_and_can_be_restored(self):
        sid, mid = self._message("s-raw", 1, "m-raw", "【原始】雨夜原文")
        original_json = self.conn.execute("SELECT candidates_json FROM messages WHERE session_id=? AND id=?", (sid, mid)).fetchone()[0]
        raw = save_raw_message(self.conn, sid, mid, "【原始】雨夜原文", revision="raw-v1")
        self.assertEqual((raw["variant"], raw["content"], raw["revision"]), ("raw", "【原始】雨夜原文", "raw-v1"))
        display = save_derived_message(
            self.conn, sid, mid, "display", "【展示】雨声原文", revision="display-v1", raw_content="不得覆盖原文"
        )
        self.assertEqual((display["variant"], display["content"]), ("display", "【展示】雨声原文"))
        stored = save_derived_message(self.conn, sid, mid, "stored", "【提示】雨夜原文", revision="stored-v1")
        self.assertEqual(stored["variant"], "stored")
        self.assertEqual(get_raw_message(self.conn, sid, mid), "【原始】雨夜原文")

        updated = save_derived_message(self.conn, sid, mid, "display", "【展示二】雨声原文", revision="display-v2")
        self.assertEqual(updated["revision"], "display-v2")
        versions = get_message_versions(self.conn, sid, mid)
        self.assertEqual(set(versions), {"raw", "display", "stored"})
        self.assertEqual(versions["raw"]["content"], "【原始】雨夜原文")
        self.assertEqual(versions["stored"]["content"], "【提示】雨夜原文")
        self.assertEqual(versions["stored"]["revision"], "stored-v1")
        self.assertEqual(versions["display"]["content"], "【展示二】雨声原文")

        unchanged = save_raw_message(self.conn, sid, mid, "试图覆盖原文", revision="raw-v2")
        self.assertEqual(unchanged["content"], "【原始】雨夜原文")
        self.assertEqual(unchanged["revision"], "raw-v1")
        self.assertEqual(get_raw_message(self.conn, sid, mid), "【原始】雨夜原文")

        self.assertEqual(delete_derived_messages(self.conn, sid, mid, "display"), 1)
        versions = get_message_versions(self.conn, sid, mid)
        self.assertEqual(set(versions), {"raw", "stored"})
        self.assertEqual(delete_derived_messages(self.conn, sid, mid), 1)
        self.assertEqual(set(get_message_versions(self.conn, sid, mid)), {"raw"})
        self.assertEqual(get_raw_message(self.conn, sid, mid), "【原始】雨夜原文")
        current_json = self.conn.execute("SELECT candidates_json FROM messages WHERE session_id=? AND id=?", (sid, mid)).fetchone()[0]
        self.assertEqual(current_json, original_json)
        with self.assertRaises(ValueError):
            save_derived_message(self.conn, sid, mid, "raw", "不能当派生写")
        with self.assertRaises(ValueError):
            delete_derived_messages(self.conn, sid, mid, "raw")
        self.assertEqual(get_raw_message(self.conn, sid, mid), "【原始】雨夜原文")

    def test_derived_write_can_capture_raw_once_but_never_replace_it(self):
        sid, mid = self._message("s-capture", 1, "m-capture", "消息原文")
        self.assertIsNone(get_raw_message(self.conn, sid, mid))
        with self.assertRaises(ValueError):
            save_derived_message(self.conn, sid, mid, "display", "展示文本")
        self.assertEqual(get_message_versions(self.conn, sid, mid), {})

        first = save_derived_message(self.conn, sid, mid, "display", "展示文本", revision="d1", raw_content="消息原文")
        self.assertEqual(first["content"], "展示文本")
        self.assertEqual(get_raw_message(self.conn, sid, mid), "消息原文")
        second = save_derived_message(self.conn, sid, mid, "stored", "提示文本", revision="p1", raw_content="冒充原文")
        self.assertEqual(second["content"], "提示文本")
        self.assertEqual(get_raw_message(self.conn, sid, mid), "消息原文")
        save_derived_message(self.conn, sid, mid, "display", "展示二", revision="d2", raw_content="又一个冒充")
        self.assertEqual(get_raw_message(self.conn, sid, mid), "消息原文")
        self.assertEqual(get_message_version(self.conn, sid, mid, "display")["revision"], "d2")
        with self.assertRaises(ValueError):
            save_derived_message(self.conn, sid, mid, "raw", "显式写 raw", raw_content="x")
        with self.assertRaises(KeyError):
            save_raw_message(self.conn, sid, "missing-message", "原文")
        with self.assertRaises(KeyError):
            save_derived_message(self.conn, sid, "missing-message", "display", "派生", raw_content="原文")

    def test_raw_replace_is_explicit_and_message_versions_are_session_scoped_and_cascaded(self):
        s1, s2 = "s-one", "s-two"
        self._message(s1, 1, "same-message", "一会话原文")
        self._message(s2, 1, "same-message", "二会话原文")
        save_derived_message(self.conn, s1, "same-message", "display", "一会话展示", raw_content="一会话原文", revision="one")
        save_derived_message(self.conn, s2, "same-message", "display", "二会话展示", raw_content="二会话原文", revision="two")
        self.assertEqual(get_raw_message(self.conn, s1, "same-message"), "一会话原文")
        self.assertEqual(get_raw_message(self.conn, s2, "same-message"), "二会话原文")
        self.assertEqual(get_message_version(self.conn, s1, "same-message", "display")["content"], "一会话展示")
        self.assertEqual(get_message_version(self.conn, s2, "same-message", "display")["content"], "二会话展示")

        replaced = save_raw_message(self.conn, s1, "same-message", "一会话修订原文", revision="raw-v2", replace=True)
        self.assertEqual(replaced["content"], "一会话修订原文")
        self.assertEqual(get_raw_message(self.conn, s2, "same-message"), "二会话原文")
        self.assertEqual(get_message_version(self.conn, s1, "same-message", "display")["content"], "一会话展示")

        self.conn.execute("DELETE FROM messages WHERE session_id=? AND id=?", (s1, "same-message"))
        self.assertEqual(get_message_versions(self.conn, s1, "same-message"), {})
        self.assertIsNone(get_raw_message(self.conn, s1, "same-message"))
        self.assertEqual(get_raw_message(self.conn, s2, "same-message"), "二会话原文")
        self.assertEqual(set(get_message_versions(self.conn, s2, "same-message")), {"raw", "display"})

        self.conn.execute("DELETE FROM messages WHERE session_id=? AND id=?", (s2, "same-message"))
        self.assertEqual(self.conn.execute("SELECT COUNT(*) FROM message_text_versions").fetchone()[0], 0)
        self.assertEqual(self.conn.execute("PRAGMA foreign_key_check").fetchall(), [])

    def test_masking_and_failures_never_log_replacement_content(self):
        find_secret = "秘密查找模式-9f3a"
        replace_secret = "绝密替换内容-7c2e"
        second_secret = "第二段绝密替换-4b81"
        cid = self._char("c-log")
        rules = [self._rule(0, findRegex=find_secret, replaceString=replace_secret, placement=[2, 6], trimStrings=["裁一", "裁二"])]
        captured: list[str] = []

        class Capture(logging.Handler):
            def emit(self, record):
                captured.append(self.format(record))

        handler = Capture()
        root = logging.getLogger()
        old_level = root.level
        root.addHandler(handler)
        root.setLevel(logging.DEBUG)
        try:
            imported = import_character_regexes(self.conn, cid, rules, source_fingerprint="source-not-secret")
            enabled = set_trust(self.conn, cid, True)
            masked = list_rules(self.conn, cid, mask=True)
            masked_direct = mask_rules(rules)
            masked_one = mask_rule({"scriptName": "规则", "findRegex": find_secret, "replaceString": replace_secret})
            with self.assertRaises(ValueError) as snapshot_error:
                set_trust(self.conn, cid, True, rules_snapshot=[self._rule(0, replaceString=second_secret)])
            with self.assertRaises(ValueError) as invalid_error:
                import_character_regexes(self.conn, cid, [self._rule(0, replaceString=second_secret, placement="bad")])
            changed = [self._rule(0, findRegex=find_secret, replaceString=second_secret)]
            changed_result = import_character_regexes(self.conn, cid, changed)
            masked_after = list_rules(self.conn, cid, mask=True)
        finally:
            root.removeHandler(handler)
            root.setLevel(old_level)

        self.assertTrue(enabled["trusted"])
        self.assertTrue(changed_result["revoked"])
        self.assertFalse(changed_result["trusted"])
        for payload in (masked, masked_direct, masked_one, masked_after):
            rendered = repr(payload)
            for secret in (find_secret, replace_secret, second_secret):
                self.assertNotIn(secret, rendered)
        summary = masked[0]
        self.assertEqual(summary["find_regex_chars"], len(find_secret))
        self.assertEqual(summary["replace_string_chars"], len(replace_secret))
        self.assertEqual(summary["placement"], [2, 6])
        self.assertEqual(summary["trim_strings_count"], 2)
        self.assertEqual((summary["markdown_only"], summary["prompt_only"], summary["run_on_edit"]), (False, False, False))
        self.assertEqual(summary["source"], "card")
        self.assertEqual(masked_direct[0]["replace_string_chars"], len(replace_secret))
        self.assertEqual(masked_one["find_regex_chars"], len(find_secret))
        self.assertEqual(masked_after[0]["replace_string_chars"], len(second_secret))
        self.assertNotIn(second_secret, str(snapshot_error.exception))
        self.assertNotIn(second_secret, str(invalid_error.exception))
        joined = "\n".join(captured)
        for secret in (find_secret, replace_secret, second_secret):
            self.assertNotIn(secret, joined)
        self.assertNotIn(replace_secret, repr(imported))
        self.assertNotIn(replace_secret, repr(enabled))
        self.assertNotIn(replace_secret, repr(changed_result))


if __name__ == "__main__":
    unittest.main()
