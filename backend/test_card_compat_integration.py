"""Integration tests for card compatibility P0: regex trust, prompt pass, import/backfill, APIs.

Run: python -m unittest backend.test_card_compat_integration -v
"""
from __future__ import annotations

import http.client
import json
import os
import shutil
import tempfile
import threading
import unittest

from backend import card_regex_engine as engine
from backend import card_regex_store as store
from backend import main as backend_main
from backend.database.repo import Repo, render_card_macros, render_st_macros
from backend.services import importer


def _rule(name, find, replace, placement, *, markdown_only=False, prompt_only=False, disabled=False, min_depth=None, max_depth=None, trim=None):
    return {
        "id": f"rx-{name}", "scriptName": name, "findRegex": find, "replaceString": replace,
        "placement": placement, "markdownOnly": markdown_only, "promptOnly": prompt_only,
        "runOnEdit": False, "trimStrings": trim or [], "minDepth": min_depth, "maxDepth": max_depth,
        "disabled": disabled,
    }


CARD_RULES = [
    _rule("prompt-user", "/USER_SECRET/g", "PROMPT_USER_OK", [1], prompt_only=True),
    _rule("ordinary", "/ORDINARY/g", "ORDINARY_PROMPT_OK", [1, 2]),
    _rule("display-only", "/DISPLAY_ONLY/g", "DISPLAY_LEAK_NEVER", [1, 2], markdown_only=True),
    _rule("prompt-depth", "/DEEP/g", "NEWEST_ASSISTANT_ONLY", [2], prompt_only=True, min_depth=0, max_depth=0),
    _rule("both-flags", "/BOTHFLAG/g", "BOTH_PROMPT_OK", [2], markdown_only=True, prompt_only=True),
    _rule("disabled", "/USER_SECRET/g", "DISABLED_LEAK", [1, 2], prompt_only=True, disabled=True),
    _rule("bad-flag", "/USER_SECRET/x", "BADFLAG_LEAK", [1, 2], prompt_only=True),
]


def synthetic_card(rules=None):
    return {
        "spec": "chara_card_v2", "spec_version": "2.0", "name": "Compat Card",
        "data": {
            "name": "Compat Card", "description": "A synthetic compatibility card.",
            "personality": "precise", "scenario": "test lab", "first_mes": "Hello there.",
            "mes_example": "<START>", "system_prompt": "", "post_history_instructions": "",
            "alternate_greetings": [], "tags": ["compat"], "creator": "tests",
            "character_version": "1.0", "extensions": {"regex_scripts": CARD_RULES if rules is None else rules},
        },
    }


def import_card(repo: Repo, rules=None):
    card = synthetic_card(rules)
    row = importer.preview_files(repo, [("compat-card.json", json.dumps(card, ensure_ascii=False).encode("utf-8"), "application/json")])[0]
    result = importer.commit_payloads(repo, [row["id"]])[0]
    assert result.get("ok"), result
    return result["entityId"], card


class RegexEngineTests(unittest.TestCase):
    def test_global_vs_first_and_flags(self):
        self.assertEqual(engine.apply_rule("ab ab", {"find_regex": "/ab/", "replace_string": "X"})[0], "X ab")
        self.assertEqual(engine.apply_rule("ab ab", {"find_regex": "/ab/g", "replace_string": "X"})[0], "X X")
        self.assertEqual(engine.apply_rule("Ab aB", {"find_regex": "/ab/gi", "replace_string": "X"})[0], "X X")
        self.assertEqual(engine.apply_rule("a\nb", {"find_regex": "/a.b/s", "replace_string": "X"})[0], "X")
        self.assertEqual(engine.apply_rule("a\nb", {"find_regex": "/^b/m", "replace_string": "X"})[0], "a\nX")

    def test_invalid_trailing_flag_falls_back_to_whole_raw_pattern(self):
        text, count, error = engine.apply_rule("/x/z /x/z", {"find_regex": "/x/z", "replace_string": "Y"})
        self.assertIsNone(error)
        self.assertEqual(count, 1)
        self.assertEqual(text, "Y /x/z")

    def test_unsupported_flags_and_bad_patterns_are_skips_without_leaking(self):
        for find in ("/a/x", "/a/X", "/a/A", "/a/J", "/(/", ""):
            text, count, error = engine.apply_rule("abc", {"find_regex": find, "replace_string": "SECRET_REPLACEMENT"})
            self.assertEqual(text, "abc", find)
            self.assertEqual(count, 0)
            self.assertTrue(error, find)
            self.assertNotIn("SECRET_REPLACEMENT", error)
        self.assertEqual(engine.apply_rule("a", {"find_regex": "/a/iu", "replace_string": "b"})[0], "b")

    def test_captures_match_alias_named_groups_and_literals(self):
        rule = {"find_regex": "/a(?<mid>b)(c)/g", "replace_string": "{{MaTcH}}|$0|$1|$2|$<mid>|$<missing>|$&|$$"}
        out, count, error = engine.apply_rule("abc abc", rule)
        self.assertIsNone(error)
        self.assertEqual(count, 2)
        self.assertEqual(out, "abc|abc|b|c|b||$&|$$ abc|abc|b|c|b||$&|$$")
        # JS-style named backreference translation.
        self.assertEqual(engine.apply_rule("abab", {"find_regex": "/(?<x>ab)\\k<x>/", "replace_string": "$<x>"})[0], "ab")

    def test_trim_applies_only_to_captures_and_is_not_macro_expanded(self):
        rule = {"find_regex": "/x(y)z/", "replace_string": "{{match}}/$1", "trim_strings": ["x"]}
        self.assertEqual(engine.apply_rule("xyz", rule)[0], "yz/y")
        rule = {"find_regex": "/([a-z_-]+)/g", "replace_string": "[$1]", "trim_strings": ["-", "_"]}
        self.assertEqual(engine.apply_rule("a-b_c", rule)[0], "[abc]")
        macro_trim = {"find_regex": "/[A-Za-z]+/", "replace_string": "[$0]", "trim_strings": ["{{char}}"]}
        self.assertEqual(engine.apply_rule("Aria", macro_trim)[0], "[Aria]")

    def test_replacement_and_find_macros_are_not_expanded(self):
        self.assertEqual(engine.apply_rule("a", {"find_regex": "/a/", "replace_string": "{{user}} {{char}}"})[0], "{{user}} {{char}}")
        self.assertEqual(engine.apply_rule("{{char}}", {"find_regex": "/{{char}}/", "replace_string": "X"})[0], "X")
        self.assertEqual(engine.apply_rule("Aria", {"find_regex": "/{{char}}/", "replace_string": "X"})[0], "Aria")

    def test_limits_abort_rule_without_partial_output(self):
        lim = engine.RegexLimits(max_matches_per_rule=2)
        out, count, error = engine.apply_rule("a a a", {"find_regex": "/a/g", "replace_string": "b"}, lim)
        self.assertEqual((out, count, error), ("a a a", 0, "match_limit"))
        lim = engine.RegexLimits(max_output_length=5)
        out, count, error = engine.apply_rule("a a a", {"find_regex": "/a/g", "replace_string": "bbbb"}, lim)
        self.assertEqual((out, count, error), ("a a a", 0, "output_limit"))

    def test_prompt_selection_depth_and_roles(self):
        history = [
            {"role": "user", "content": "USER_SECRET ORDINARY DISPLAY_ONLY DEEP BOTHFLAG"},
            {"role": "assistant", "content": "USER_SECRET ORDINARY DISPLAY_ONLY DEEP BOTHFLAG"},
            {"role": "assistant", "content": "USER_SECRET ORDINARY DISPLAY_ONLY DEEP BOTHFLAG"},
        ]
        out, report = engine.apply_prompt_rules(history, store.canonical_rules(CARD_RULES))
        self.assertEqual(out[0]["content"], "PROMPT_USER_OK ORDINARY_PROMPT_OK DISPLAY_ONLY DEEP BOTHFLAG")
        self.assertEqual(out[1]["content"], "USER_SECRET ORDINARY_PROMPT_OK DISPLAY_ONLY DEEP BOTH_PROMPT_OK")
        self.assertEqual(out[2]["content"], "USER_SECRET ORDINARY_PROMPT_OK DISPLAY_ONLY NEWEST_ASSISTANT_ONLY BOTH_PROMPT_OK")
        self.assertEqual([a["name"] for a in report["applied"]], ["prompt-user", "ordinary", "both-flags", "prompt-depth"])
        self.assertGreaterEqual(report["skipped"].get("display_only", 0), 3)
        self.assertGreaterEqual(report["skipped"].get("depth_too_deep", 0), 1)
        self.assertGreaterEqual(report["skipped"].get("disabled", 0), 3)
        self.assertEqual({e["name"] for e in report["errors"]}, {"bad-flag"})
        dumped = json.dumps(report, ensure_ascii=False)
        for secret in ("PROMPT_USER_OK", "ORDINARY_PROMPT_OK", "NEWEST_ASSISTANT_ONLY", "DISPLAY_LEAK_NEVER"):
            self.assertNotIn(secret, dumped)
        # Input history is not mutated by the engine.
        self.assertIn("USER_SECRET", history[0]["content"])
        self.assertIn("ORDINARY", history[0]["content"])

    def test_ordinary_rules_ignore_depth_bounds_as_ingestion_time_scripts(self):
        rule = {"name": "ord", "find_regex": "/x/", "replace_string": "y", "placement": [1], "min_depth": 0, "max_depth": 0}
        out, _ = engine.apply_prompt_rules([{"role": "user", "content": "x"}, {"role": "assistant", "content": "ok"}], [rule])
        self.assertEqual(out[0]["content"], "y")


class RepoIntegrationTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="itavern-card-compat-")
        self.repo = Repo(os.path.join(self.tmp, "data"))
        self.repo.init()

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _session_with_messages(self, cid):
        sid = self.repo.create_session({"charId": cid})["id"]
        originals = [
            "old USER_SECRET ORDINARY DISPLAY_ONLY DEEP",
            "mid USER_SECRET ORDINARY DISPLAY_ONLY DEEP",
            "newest USER_SECRET ORDINARY DISPLAY_ONLY DEEP BOTHFLAG USER_SECRET ORDINARY",
        ]
        ids = []
        ids.append(self.repo.create_message(sid, {"role": "user", "content": originals[0]})["id"])
        ids.append(self.repo.create_message(sid, {"role": "assistant", "content": originals[1]})["id"])
        ids.append(self.repo.create_message(sid, {"role": "assistant", "content": originals[2]})["id"])
        return sid, ids, originals

    def _raw_rows(self, sid, ids):
        with self.repo.db() as conn:
            return [conn.execute("SELECT candidates_json, active_swipe FROM messages WHERE session_id=? AND id=?", (sid, mid)).fetchone()[:] for mid in ids]

    def test_import_stores_untrusted_rules_and_raw_archive(self):
        cid, card = import_card(self.repo)
        with self.repo.db() as conn:
            rules = store.list_rules(conn, cid, mask=False)
            trust = store.get_trust(conn, cid)
            raw_char = conn.execute("SELECT raw_json FROM characters WHERE id=?", (cid,)).fetchone()["raw_json"]
            archive = conn.execute("SELECT COUNT(*) FROM archive_items WHERE kind='regex'").fetchone()[0]
        self.assertEqual(len(rules), len(CARD_RULES))
        self.assertEqual([r["position"] for r in rules], list(range(len(CARD_RULES))))
        self.assertEqual(rules[0]["find_regex"], "/USER_SECRET/g")
        self.assertEqual(rules[0]["replace_string"], "PROMPT_USER_OK")
        self.assertFalse(trust["trusted"])
        self.assertEqual(trust["reason"], "not_trusted")
        self.assertEqual(archive, len(CARD_RULES))
        # Raw preserved archive still carries the original scripts untouched.
        self.assertEqual(json.loads(raw_char)["data"]["extensions"]["regex_scripts"], card["data"]["extensions"]["regex_scripts"])

    def test_untrusted_card_never_transforms_prompt(self):
        cid, _ = import_card(self.repo)
        sid, ids, originals = self._session_with_messages(cid)
        before = self._raw_rows(sid, ids)
        ctx = self.repo.build_context(sid)
        history = [m["content"] for m in ctx["messages"] if m["role"] in ("user", "assistant")]
        joined = "\n\n".join(history)
        self.assertEqual(joined, originals[0] + "\n\n" + originals[1] + "\n\n" + originals[2])
        for secret in ("PROMPT_USER_OK", "ORDINARY_PROMPT_OK", "DISPLAY_LEAK_NEVER", "NEWEST_ASSISTANT_ONLY", "BOTH_PROMPT_OK"):
            self.assertNotIn(secret, joined)
        report = ctx["compat"]["regex"]
        self.assertFalse(report["trusted"])
        self.assertEqual(report["reason"], "not_trusted")
        self.assertEqual(report["appliedRules"], 0)
        self.assertEqual(report["replacements"], 0)
        self.assertEqual(report["skipped"], {"untrusted": len(CARD_RULES)})
        self.assertEqual(self._raw_rows(sid, ids), before)

    def test_trusted_prompt_pass_hides_injects_and_leaves_raw_untouched(self):
        cid, _ = import_card(self.repo)
        sid, ids, originals = self._session_with_messages(cid)
        before = self._raw_rows(sid, ids)
        with self.repo.db() as conn:
            state = store.set_trust(conn, cid, True)
        self.assertTrue(state["trusted"])
        ctx = self.repo.build_context(sid)
        history = [m["content"] for m in ctx["messages"] if m["role"] in ("user", "assistant")]
        self.assertEqual(len(history), 2)
        user_msg, assistant_msg = history
        self.assertEqual(user_msg, "old PROMPT_USER_OK ORDINARY_PROMPT_OK DISPLAY_ONLY DEEP")
        # Assistant messages are merged by the fallback route; both keep display-only text untouched.
        self.assertEqual(
            assistant_msg,
            "mid USER_SECRET ORDINARY_PROMPT_OK DISPLAY_ONLY DEEP\n\n"
            "newest USER_SECRET ORDINARY_PROMPT_OK DISPLAY_ONLY NEWEST_ASSISTANT_ONLY BOTH_PROMPT_OK USER_SECRET ORDINARY_PROMPT_OK",
        )
        dumped_messages = json.dumps(ctx["messages"], ensure_ascii=False)
        for leak in ("DISPLAY_LEAK_NEVER", "DISABLED_LEAK", "BADFLAG_LEAK"):
            self.assertNotIn(leak, dumped_messages)
        report = ctx["compat"]["regex"]
        self.assertTrue(report["trusted"])
        self.assertTrue(report["effective"])
        self.assertIsNone(report["reason"])
        self.assertEqual(report["rulesTotal"], len(CARD_RULES))
        self.assertEqual(report["appliedRules"], 4)
        self.assertEqual([a["name"] for a in report["applied"]], ["prompt-user", "ordinary", "prompt-depth", "both-flags"])
        self.assertEqual(report["replacements"], 7)
        self.assertEqual(report["messagesChanged"], 3)
        self.assertGreaterEqual(report["skipped"].get("display_only", 0), 3)
        self.assertGreaterEqual(report["skipped"].get("depth_too_deep", 0), 1)
        self.assertEqual([e["reason"] for e in report["errors"]], ["unsupported_flag"])
        report_text = json.dumps(report, ensure_ascii=False)
        for secret in ("PROMPT_USER_OK", "ORDINARY_PROMPT_OK", "DISPLAY_LEAK_NEVER", "NEWEST_ASSISTANT_ONLY", "BOTH_PROMPT_OK", "USER_SECRET"):
            self.assertNotIn(secret, report_text)
        # Stored raw messages/DB candidates are exactly as before.
        self.assertEqual(self._raw_rows(sid, ids), before)
        with self.repo.db() as conn:
            rows = [self.repo._message_text_from_row(r) for r in conn.execute("SELECT candidates_json, active_swipe FROM messages WHERE session_id=? ORDER BY sequence", (sid,)).fetchall()]
        self.assertEqual(rows, originals)
        # A second build is stable: no rules mutate stored state or raw text.
        ctx2 = self.repo.build_context(sid)
        self.assertEqual(ctx2["messages"], ctx["messages"])
        self.assertEqual(self._raw_rows(sid, ids), before)

    def test_wrong_fingerprint_and_rule_change_revoke_trust(self):
        cid, _ = import_card(self.repo)
        with self.repo.db() as conn:
            store.set_trust(conn, cid, True)
            conn.execute("UPDATE character_regex_trust SET fingerprint=? WHERE character_id=?", ("0" * 64, cid))
        sid = self.repo.create_session({"charId": cid})["id"]
        self.repo.create_message(sid, {"role": "user", "content": "secret USER_SECRET ORDINARY"})
        ctx = self.repo.build_context(sid)
        self.assertFalse(ctx["compat"]["regex"]["trusted"])
        self.assertEqual(ctx["compat"]["regex"]["reason"], "fingerprint_mismatch")
        self.assertIn("USER_SECRET ORDINARY", ctx["messages"][-1]["content"])
        with self.repo.db() as conn:
            trust = store.get_trust(conn, cid)
        self.assertFalse(trust["trusted"])
        self.assertIsNotNone(trust["revoked_at"])
        # Regrant, then change a stored rule: triggers revoke and the prompt is untransformed again.
        with self.repo.db() as conn:
            store.set_trust(conn, cid, True)
            conn.execute("UPDATE character_regex_scripts SET replace_string=? WHERE character_id=? AND position=1", ("TAMPERED", cid))
            trust = store.get_trust(conn, cid)
        self.assertFalse(trust["trusted"])
        ctx2 = self.repo.build_context(sid)
        self.assertFalse(ctx2["compat"]["regex"]["trusted"])
        self.assertIn("USER_SECRET ORDINARY", ctx2["messages"][-1]["content"])

    def test_lazy_backfill_from_raw_archive_is_untrusted_and_does_not_overwrite(self):
        cid, _ = import_card(self.repo)
        with self.repo.db() as conn:
            conn.execute("DELETE FROM character_regex_scripts WHERE character_id=?", (cid,))
            self.assertEqual(store.list_rules(conn, cid), [])
        result = self.repo.backfill_character_regexes(cid)
        self.assertEqual(result, {"checked": 1, "imported": 1, "skipped": 0, "rules": len(CARD_RULES)})
        with self.repo.db() as conn:
            rules = store.list_rules(conn, cid, mask=False)
            trust = store.get_trust(conn, cid)
        self.assertEqual(len(rules), len(CARD_RULES))
        self.assertEqual(rules[0]["find_regex"], "/USER_SECRET/g")
        self.assertEqual(rules[0]["replace_string"], "PROMPT_USER_OK")
        self.assertFalse(trust["trusted"])
        # Idempotent: existing rows are skipped, never re-imported over manual edits.
        with self.repo.db() as conn:
            conn.execute("UPDATE character_regex_scripts SET replace_string='MANUAL_EDIT' WHERE character_id=? AND position=0", (cid,))
        again = self.repo.backfill_character_regexes(cid)
        self.assertEqual(again["imported"], 0)
        with self.repo.db() as conn:
            self.assertEqual(store.list_rules(conn, cid, mask=False)[0]["replace_string"], "MANUAL_EDIT")
        with self.assertRaises(KeyError):
            self.repo.backfill_character_regexes("missing-character")

    def test_prompt_macros_use_engine_persona_and_card_fields(self):
        self.repo.save_settings({"settings": {"personaName": "Aster", "personaDescription": "Wandering archivist"}})
        cid, _ = import_card(self.repo)
        self.repo.update_character(cid, {"systemPrompt": "PERSONA={{user}}/{{persona}}/{{char}}/{{charVersion}}/{{if scenario}}HAS_SC{{else}}NO_SC{{/if}}"})
        sid = self.repo.create_session({"charId": cid})["id"]
        self.repo.create_message(sid, {"role": "user", "content": "hello"})
        ctx = self.repo.build_context(sid)
        system_text = ctx["messages"][0]["content"]
        self.assertIn("PERSONA=Aster/Wandering archivist/Compat Card/1.0/HAS_SC", system_text)
        self.assertNotIn("{{user}}", system_text)
        # Unknown macros stay literal on the engine path (old direct helper keeps its legacy stripping).
        self.assertEqual(render_st_macros("{{unknown}}/{{CHAR}}", {"name": "X"}), "/")
        self.assertEqual(render_card_macros("{{unknown}}/{{CHAR}}", {"name": "X"}, persona={"name": "P"})[0], "{{unknown}}/X")
        # Variable operations are exposed for a future persistence layer; inputs are not mutated.
        variables = {"chat": {"count": 1}, "globals": {}}
        rendered, operations = render_card_macros(
            "{{.count++}}|{{setvar::mood::calm}}{{getvar::mood}}", {"name": "X"}, persona={"name": "P"}, variables=variables,
        )
        self.assertEqual(rendered, "2|calm")
        self.assertEqual(operations["sets"]["chat"], {"count": 2, "mood": "calm"})
        self.assertEqual(variables["chat"], {"count": 1})

    def test_all_characters_backfill_enumerates_raw(self):
        cid, _ = import_card(self.repo)
        self.repo.create_character({"id": "plain-char", "name": "Plain"})
        with self.repo.db() as conn:
            conn.execute("DELETE FROM character_regex_scripts WHERE character_id=?", (cid,))
        result = self.repo.backfill_character_regexes()
        self.assertEqual(result["checked"], 2)
        self.assertEqual(result["imported"], 1)
        self.assertEqual(result["rules"], len(CARD_RULES))


class RegexApiTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix="itavern-card-compat-api-")
        cls.data_dir = os.path.join(cls.tmp, "data")
        cls.saved_auth = backend_main.AUTH.enabled
        cls.server = backend_main.create_server("127.0.0.1", 0, data_dir=cls.data_dir, auth_enabled=False)
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        cls.port = cls.server.server_port

    @classmethod
    def tearDownClass(cls):
        backend_main.AUTH.enabled = cls.saved_auth
        cls.server.shutdown()
        cls.server.server_close()
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def setUp(self):
        backend_main.REPO.reset_all()
        backend_main.AUTH.enabled = False
        self.repo = backend_main.REPO

    def _request(self, method, path, body=None):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=30)
        headers = {}
        payload = None
        if body is not None:
            payload = json.dumps(body, ensure_ascii=False).encode("utf-8")
            headers["Content-Type"] = "application/json"
        conn.request(method, path, body=payload, headers=headers)
        resp = conn.getresponse()
        data = resp.read()
        status = resp.status
        conn.close()
        return status, json.loads(data.decode("utf-8")) if data else None

    def test_regex_list_and_trust_endpoints(self):
        cid, _ = import_card(self.repo)
        status, payload = self._request("GET", f"/api/characters/{cid}/regex")
        self.assertEqual(status, 200)
        self.assertFalse(payload["trusted"])
        self.assertFalse(payload["effective"])
        self.assertEqual(payload["reason"], "not_trusted")
        self.assertEqual(payload["count"], len(CARD_RULES))
        self.assertEqual(payload["effectiveRules"], [])
        self.assertEqual(len(payload["rules"]), len(CARD_RULES))
        for rule in payload["rules"]:
            self.assertNotIn("findRegex", rule)
            self.assertNotIn("replaceString", rule)
            self.assertNotIn("find_regex", rule)
            self.assertNotIn("replace_string", rule)
            self.assertIn("find_regex_chars", rule)
            self.assertIn("replace_string_chars", rule)
        self.assertEqual(payload["counts"]["total"], len(CARD_RULES))
        self.assertEqual(payload["counts"]["displayOnly"], 1)
        self.assertEqual(payload["counts"]["displayAndPrompt"], 1)
        self.assertEqual(payload["counts"]["promptOnly"], 4)  # enabled promptOnly rules incl. both-flags and bad-flag; disabled excluded
        self.assertEqual(payload["counts"]["ordinary"], 1)
        self.assertTrue(payload["fingerprint"])
        self.assertEqual(payload["fingerprint"], payload["currentFingerprint"])

        # Enabling always needs explicit confirm=true and a boolean trusted.
        for bad in ({"trusted": True}, {"trusted": True, "confirm": False}, {"trusted": True, "confirm": "true"},
                    {"trusted": "true", "confirm": True}, {}, {"confirm": True}):
            status, error = self._request("POST", f"/api/characters/{cid}/regex/trust", bad)
            self.assertEqual(status, 400, bad)
            self.assertIn("error", error)
        status, payload = self._request("GET", f"/api/characters/{cid}/regex")
        self.assertFalse(payload["trusted"])

        status, payload = self._request("POST", f"/api/characters/{cid}/regex/trust", {"trusted": True, "confirm": True})
        self.assertEqual(status, 200)
        self.assertTrue(payload["trusted"])
        self.assertTrue(payload["effective"])
        self.assertIsNone(payload["reason"])
        self.assertIsNotNone(payload["trustedAt"])
        self.assertEqual(payload["trustedFingerprint"], payload["fingerprint"])
        self.assertEqual(len(payload["rules"]), len(CARD_RULES))
        self.assertEqual(payload["effectiveRules"], payload["rules"])
        by_name = {r["name"]: r for r in payload["rules"]}
        self.assertEqual(by_name["prompt-user"]["findRegex"], "/USER_SECRET/g")
        self.assertEqual(by_name["prompt-user"]["replaceString"], "PROMPT_USER_OK")
        self.assertTrue(by_name["prompt-user"]["promptOnly"])
        self.assertFalse(by_name["prompt-user"]["markdownOnly"])
        self.assertEqual(by_name["display-only"]["placement"], [1, 2])
        self.assertTrue(by_name["display-only"]["markdownOnly"])
        self.assertEqual(by_name["ordinary"]["trimStrings"], [])
        self.assertIn("disabled", by_name["bad-flag"])
        for rule in payload["rules"]:
            for key in ("id", "name", "findRegex", "replaceString", "trimStrings", "placement", "markdownOnly", "promptOnly", "runOnEdit", "minDepth", "maxDepth", "disabled"):
                self.assertIn(key, rule)

        # Snapshot mismatch is rejected without revoking the existing grant.
        status, error = self._request("POST", f"/api/characters/{cid}/regex/trust", {"trusted": True, "confirm": True, "fingerprint": "0" * 64})
        self.assertEqual(status, 400)
        status, payload = self._request("GET", f"/api/characters/{cid}/regex")
        self.assertTrue(payload["trusted"])

        status, payload = self._request("POST", f"/api/characters/{cid}/regex/trust", {"trusted": False})
        self.assertEqual(status, 200)
        self.assertFalse(payload["trusted"])
        self.assertEqual(payload["effectiveRules"], [])
        for rule in payload["rules"]:
            self.assertNotIn("findRegex", rule)
            self.assertIn("find_regex_chars", rule)

        status, error = self._request("GET", "/api/characters/no-such-char/regex")
        self.assertEqual(status, 404)
        status, error = self._request("POST", "/api/characters/no-such-char/regex/trust", {"trusted": True, "confirm": True})
        self.assertEqual(status, 404)

    def test_regex_endpoints_require_auth_and_lazy_backfill_on_get(self):
        cid, _ = import_card(self.repo)
        with self.repo.db() as conn:
            conn.execute("DELETE FROM character_regex_scripts WHERE character_id=?", (cid,))
        backend_main.AUTH.enabled = True
        try:
            status, _ = self._request("GET", f"/api/characters/{cid}/regex")
            self.assertEqual(status, 401)
            status, _ = self._request("POST", f"/api/characters/{cid}/regex/trust", {"trusted": True, "confirm": True})
            self.assertEqual(status, 401)
            with self.repo.db() as conn:
                self.assertEqual(store.list_rules(conn, cid), [])
        finally:
            backend_main.AUTH.enabled = False
        # Authorized GET lazily backfills from the preserved raw archive without trust.
        status, payload = self._request("GET", f"/api/characters/{cid}/regex")
        self.assertEqual(status, 200)
        self.assertEqual(payload["count"], len(CARD_RULES))
        self.assertFalse(payload["trusted"])
        self.assertEqual(payload["effectiveRules"], [])
        self.assertTrue(payload["rules"][0]["find_regex_chars"] > 0)

    def test_trusted_api_payload_drives_real_prompt_and_display_scripts(self):
        cid, _ = import_card(self.repo)
        sid = self.repo.create_session({"charId": cid})["id"]
        self.repo.create_message(sid, {"role": "user", "content": "USER_SECRET ORDINARY DISPLAY_ONLY"})
        self.repo.create_message(sid, {"role": "assistant", "content": "reply USER_SECRET ORDINARY DISPLAY_ONLY"})
        # Before trust the prompt and the API rules cannot execute.
        ctx = self.repo.build_context(sid)
        self.assertIn("USER_SECRET ORDINARY DISPLAY_ONLY", ctx["messages"][-1]["content"])
        status, before = self._request("GET", f"/api/characters/{cid}/regex")
        self.assertEqual(status, 200)
        self.assertFalse(before["trusted"])
        status, trusted = self._request("POST", f"/api/characters/{cid}/regex/trust", {"trusted": True, "confirm": True})
        self.assertEqual(status, 200)
        self.assertTrue(trusted["trusted"])
        ctx2 = self.repo.build_context(sid)
        assistant_text = ctx2["messages"][-1]["content"]
        self.assertIn("reply USER_SECRET ORDINARY_PROMPT_OK DISPLAY_ONLY", assistant_text)
        report = ctx2["compat"]["regex"]
        self.assertTrue(report["trusted"])
        self.assertEqual(report["appliedRules"], 2)
        self.assertNotIn("DISPLAY_LEAK_NEVER", json.dumps(ctx2["messages"], ensure_ascii=False))
        # Display-only script remains available to the browser as an executable rule under trust.
        display = next(r for r in trusted["rules"] if r["name"] == "display-only")
        self.assertTrue(display["markdownOnly"])
        self.assertEqual(display["replaceString"], "DISPLAY_LEAK_NEVER")
        # Revoking through the API stops prompt transformations immediately.
        status, revoked = self._request("POST", f"/api/characters/{cid}/regex/trust", {"trusted": False})
        self.assertEqual(status, 200)
        self.assertEqual(revoked["effectiveRules"], [])
        ctx3 = self.repo.build_context(sid)
        self.assertIn("reply USER_SECRET ORDINARY DISPLAY_ONLY", ctx3["messages"][-1]["content"])
        self.assertFalse(ctx3["compat"]["regex"]["trusted"])


if __name__ == "__main__":
    unittest.main()
