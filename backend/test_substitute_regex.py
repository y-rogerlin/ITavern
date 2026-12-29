"""Synthetic tests for ST ``substituteRegex`` and static secondary macro expansion.

Run: python -m unittest backend.test_substitute_regex -v
"""
from __future__ import annotations

import copy
import json
import os
import shutil
import tempfile
import unittest
from pathlib import Path

from backend import card_regex_engine as engine
from backend import card_regex_store as store
from backend.database.connection import connect
from backend.database.repo import Repo

CHAR = {
    "name": "Aria",
    "description": "A wandering mage.",
    "personality": "calm and curious",
    "scenario": "The glass tower",
    "systemPrompt": "CARD SYSTEM",
    "postHistoryInstructions": "CARD PHI",
    "mesExample": "<START>\n{{user}}: hi",
    "version": "1.4",
    "creatorNotes": "Synthetic notes",
    "extensions": {"depth_prompt": {"prompt": "DEEP NOTE", "depth": 4, "role": "system"}},
}
PERSONA = {"name": "Aster", "description": "Wandering archivist"}


def rule(find: str, replace: str = "X", **overrides):
    base = {"findRegex": find, "replaceString": replace, "placement": [2], "trimStrings": []}
    base.update(overrides)
    return base


def ctx(**extra):
    values = engine.build_static_macro_values(CHAR, PERSONA)
    values.update(extra)
    return values


def legacy_rule():
    return {
        "id": "legacy-1",
        "scriptName": "Legacy rule",
        "findRegex": "/OLD/g",
        "replaceString": "NEW",
        "placement": [2],
        "markdownOnly": False,
        "promptOnly": True,
        "runOnEdit": False,
        "trimStrings": [],
        "minDepth": None,
        "maxDepth": None,
        "disabled": False,
    }


class SubstituteRegexStoreTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db_path = Path(self.tmp.name) / "subregex.db"

    def tearDown(self):
        self.tmp.cleanup()

    def _legacy_conn(self, cid="char-legacy"):
        conn = connect(self.db_path)
        conn.executescript(
            """
            CREATE TABLE characters(id TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '');
            CREATE TABLE character_regex_scripts (
              id TEXT PRIMARY KEY,
              character_id TEXT NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
              name TEXT NOT NULL DEFAULT '',
              find_regex TEXT NOT NULL DEFAULT '',
              replace_string TEXT NOT NULL DEFAULT '',
              placement_json TEXT NOT NULL DEFAULT '[]',
              markdown_only INTEGER NOT NULL DEFAULT 0 CHECK (markdown_only IN (0, 1)),
              prompt_only INTEGER NOT NULL DEFAULT 0 CHECK (prompt_only IN (0, 1)),
              run_on_edit INTEGER NOT NULL DEFAULT 0 CHECK (run_on_edit IN (0, 1)),
              trim_strings_json TEXT NOT NULL DEFAULT '[]',
              min_depth INTEGER,
              max_depth INTEGER,
              disabled INTEGER NOT NULL DEFAULT 0 CHECK (disabled IN (0, 1)),
              position INTEGER NOT NULL,
              source TEXT NOT NULL DEFAULT 'card' CHECK (source IN ('card', 'manual')),
              source_fingerprint TEXT,
              created_at TEXT NOT NULL,
              updated_at TEXT NOT NULL,
              UNIQUE (character_id, position)
            );
            CREATE TABLE character_regex_trust (
              character_id TEXT PRIMARY KEY REFERENCES characters(id) ON DELETE CASCADE,
              trusted INTEGER NOT NULL DEFAULT 0 CHECK (trusted IN (0, 1)),
              scope TEXT NOT NULL DEFAULT 'full',
              fingerprint TEXT,
              trusted_at TEXT,
              revoked_at TEXT
            );
            """
        )
        conn.execute("INSERT INTO characters(id,name) VALUES(?,?)", (cid, cid))
        legacy = legacy_rule()
        fingerprint = store.rules_fingerprint([legacy])
        conn.execute(
            """INSERT INTO character_regex_scripts(
              id,character_id,name,find_regex,replace_string,placement_json,markdown_only,prompt_only,
              run_on_edit,trim_strings_json,min_depth,max_depth,disabled,position,source,source_fingerprint,
              created_at,updated_at
            ) VALUES(?,?,?,?,?,'[2]',0,1,0,'[]',NULL,NULL,0,0,'card','legacy-source','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')""",
            (legacy["id"], cid, legacy["scriptName"], legacy["findRegex"], legacy["replaceString"]),
        )
        conn.execute(
            "INSERT INTO character_regex_trust(character_id,trusted,scope,fingerprint,trusted_at,revoked_at) VALUES(?,1,'full',?, '2026-01-01T00:00:00Z',NULL)",
            (cid, fingerprint),
        )
        conn.commit()
        return conn, fingerprint

    def test_legacy_migration_adds_default_zero_and_keeps_existing_trust(self):
        conn, fingerprint = self._legacy_conn()
        try:
            before = [row[1] for row in conn.execute("PRAGMA table_info(character_regex_scripts)").fetchall()]
            self.assertNotIn("substitute_regex", before)
            store.ensure_schema(conn)
            store.ensure_schema(conn)  # idempotent
            columns = [row[1] for row in conn.execute("PRAGMA table_info(character_regex_scripts)").fetchall()]
            self.assertEqual(columns[-1], "substitute_regex")
            self.assertEqual(columns.count("substitute_regex"), 1)
            info = {row[1]: row for row in conn.execute("PRAGMA table_info(character_regex_scripts)").fetchall()}
            self.assertEqual(info["substitute_regex"][4], "0")  # dflt_value
            rows = store.list_rules(conn, "char-legacy")
            self.assertEqual(len(rows), 1)
            self.assertEqual(rows[0]["substitute_regex"], 0)
            self.assertEqual(rows[0]["substituteRegex"], 0)
            self.assertEqual(rows[0]["replace_string"], "NEW")
            trust = store.get_trust(conn, "char-legacy")
            self.assertTrue(trust["trusted"], trust)
            self.assertIsNone(trust["reason"])
            self.assertEqual(trust["fingerprint"], fingerprint)
            self.assertEqual(trust["current_fingerprint"], fingerprint)
            self.assertTrue(store.is_trusted(conn, "char-legacy"))
            self.assertEqual(len(store.trusted_rules(conn, "char-legacy")["rules"]), 1)
        finally:
            conn.close()

    def test_direct_update_of_substitute_regex_revokes_migrated_trust(self):
        conn, fingerprint = self._legacy_conn()
        try:
            store.ensure_schema(conn)
            conn.execute("UPDATE character_regex_scripts SET substitute_regex=2 WHERE id='legacy-1'")
            trust = store.get_trust(conn, "char-legacy")
            self.assertFalse(trust["trusted"])
            self.assertEqual(trust["reason"], "not_trusted")
            self.assertIsNotNone(trust["revoked_at"])
            self.assertNotEqual(trust["current_fingerprint"], fingerprint)
            with self.assertRaises(ValueError):
                store.set_trust(conn, "char-legacy", True, rules_snapshot=fingerprint)
        finally:
            conn.close()

    def test_reimport_unchanged_legacy_rules_keeps_trust_but_nonzero_change_revokes(self):
        conn, fingerprint = self._legacy_conn()
        try:
            store.ensure_schema(conn)
            again = store.import_character_regexes(conn, "char-legacy", [legacy_rule()], source_fingerprint="same-card")
            self.assertFalse(again["revoked"])
            self.assertTrue(again["trusted"])
            self.assertEqual(again["fingerprint"], fingerprint)
            self.assertTrue(store.is_trusted(conn, "char-legacy"))
            with_zero = [dict(legacy_rule(), substituteRegex=0)]
            zero = store.import_character_regexes(conn, "char-legacy", with_zero)
            self.assertFalse(zero["revoked"])
            self.assertTrue(zero["trusted"])
            self.assertEqual(zero["fingerprint"], fingerprint)
            changed = [dict(legacy_rule(), substituteRegex=1)]
            result = store.import_character_regexes(conn, "char-legacy", changed)
            self.assertTrue(result["revoked"])
            self.assertFalse(result["trusted"])
            self.assertNotEqual(result["fingerprint"], fingerprint)
            self.assertFalse(store.is_trusted(conn, "char-legacy"))
            self.assertEqual(store.get_trust(conn, "char-legacy")["reason"], "not_trusted")
        finally:
            conn.close()

    def test_import_normalizes_and_exposes_substitute_regex_in_full_and_masked_rules(self):
        conn = connect(self.db_path)
        try:
            conn.execute("CREATE TABLE characters(id TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '')")
            conn.execute("INSERT INTO characters(id,name) VALUES('c','c')")
            store.ensure_schema(conn)
            rules = [
                rule("/a/", "A", substituteRegex="2"),
                rule("/b/", "B", substitute_regex=1),
                rule("/c/", "C", substituteRegex=99),
                rule("/d/", "D", substituteRegex=True),
                rule("/e/", "E"),
                rule("/f/", "F", substituteRegex=0),
                rule("/g/", "G", substituteRegex=1.0),
            ]
            result = store.import_character_regexes(conn, "c", rules)
            self.assertEqual(result["count"], 7)
            stored = store.list_rules(conn, "c")
            self.assertEqual([item["substitute_regex"] for item in stored], [2, 1, 0, 0, 0, 0, 1])
            self.assertEqual([item["substituteRegex"] for item in stored], [2, 1, 0, 0, 0, 0, 1])
            self.assertEqual(stored[0]["find_regex"], "/a/")
            masked = store.list_rules(conn, "c", mask=True)
            self.assertEqual([item["substitute_regex"] for item in masked], [2, 1, 0, 0, 0, 0, 1])
            self.assertTrue(all("replace_string" not in item for item in masked))
            self.assertEqual(store.canonical_rules(stored), store.canonical_rules(rules))
        finally:
            conn.close()


class SubstituteRegexCanonicalTests(unittest.TestCase):
    def test_canonical_hash_treats_absent_and_zero_as_equivalent_but_nonzero_as_new(self):
        base = [legacy_rule()]
        baseline = store.rules_fingerprint(base)
        self.assertEqual(store.rules_fingerprint([dict(base[0], substituteRegex=0)]), baseline)
        self.assertEqual(store.rules_fingerprint([dict(base[0], substitute_regex="0")]), baseline)
        self.assertEqual(store.rules_fingerprint([dict(base[0], substituteRegex="unknown")]), baseline)
        self.assertNotIn("substitute_regex", store.canonical_rules(base)[0])
        for value in (1, 2, "1", "2"):
            changed = [dict(base[0], substituteRegex=value)]
            self.assertNotEqual(store.rules_fingerprint(changed), baseline, value)
            self.assertEqual(store.canonical_rules(changed)[0]["substitute_regex"], int(value))
        self.assertNotEqual(
            store.rules_fingerprint([dict(base[0], substituteRegex=1)]),
            store.rules_fingerprint([dict(base[0], substituteRegex=2)]),
        )


class SubstituteRegexEngineTests(unittest.TestCase):
    def test_mode0_keeps_pattern_raw_and_only_expands_replacement_with_context(self):
        rule_zero = rule("/{{char}}/", "{{user}}-{{char}}")
        self.assertEqual(engine.apply_rule("{{char}} Aria", rule_zero, macro_context=ctx())[0], "Aster-Aria Aria")
        # Without a macro context the legacy literal behaviour is preserved.
        self.assertEqual(engine.apply_rule("{{char}} Aria", rule_zero)[0], "{{user}}-{{char}} Aria")
        self.assertEqual(engine.apply_rule("{{user}}", rule("/{{user}}/", "X"))[0], "X")
        # Mode 0 never expands macros in the pattern, even when a context is supplied.
        self.assertEqual(engine.apply_rule("Aria", rule("/{{char}}/", "X"), macro_context=ctx())[0], "Aria")
        self.assertEqual(engine.apply_rule("{{char}}", rule("/{{char}}/", "X"), macro_context=ctx())[:2], ("X", 1))

    def test_mode1_expands_find_regex_raw(self):
        result = engine.apply_rule("Aria aria Aria", rule("/{{char}}/g", "X", substituteRegex=1), macro_context=ctx())
        self.assertEqual(result, ("X aria X", 2, None))
        # Raw expansion does not escape regex metacharacters: "A.c" behaves like a wildcard dot.
        raw_meta = {"char": "A.c"}
        matched = engine.apply_rule("Abc", rule("/^{{char}}$/", "X", substituteRegex="1"), macro_context=raw_meta)
        self.assertEqual(matched, ("X", 1, None))
        self.assertEqual(engine.apply_rule("Abc", rule("/^{{char}}$/", "X"), macro_context=raw_meta)[0], "Abc")

    def test_mode2_escapes_expanded_values_and_leaves_literal_pattern_untouched(self):
        meta = {"char": "A.c+[x]"}
        escaped = rule("/^{{char}}$/", "X", substituteRegex=2)
        self.assertEqual(engine.apply_rule("A.c+[x]", escaped, macro_context=meta), ("X", 1, None))
        self.assertEqual(engine.apply_rule("Abcx", escaped, macro_context=meta)[0], "Abcx")
        # Only the substituted value is escaped: the literal "+" after the macro stays a quantifier.
        quantifier = rule("/^{{char}}+/", "X", substituteRegex=2)
        self.assertEqual(engine.apply_rule("aaa", quantifier, macro_context={"char": "a"}), ("X", 1, None))
        # A slash in the value cannot change regexFromString's delimiter parsing.
        slash = engine.apply_rule("a/b", rule("/^{{char}}$/", "X", substituteRegex=2), macro_context={"char": "a/b"})
        self.assertEqual(slash, ("X", 1, None))
        # Flags/literal suffix survive expansion.
        self.assertEqual(
            engine.apply_rule("A.C+[x]!.tail", rule("/^{{char}}!\\.tail$/i", "Y", substituteRegex=2), macro_context=meta),
            ("Y", 1, None),
        )

    def test_escape_function_matches_upstream_sanitize_regex_macro(self):
        cases = {
            ".": r"\.", "^": r"\^", "$": r"\$", "*": r"\*", "+": r"\+", "?": r"\?",
            "{": r"\{", "}": r"\}", "[": r"\[", "]": r"\]", "\\": r"\\", "/": r"\/",
            "|": r"\|", "(": r"\(", ")": r"\)", "\n": r"\n", "\r": r"\r", "\t": r"\t",
            "\v": r"\v", "\f": r"\f", "\0": r"\0",
        }
        for raw, expected in cases.items():
            self.assertEqual(engine.escape_regex_macro_value(raw), expected, repr(raw))
        self.assertEqual(engine.escape_regex_macro_value("a-b_c 文字!"), "a-b_c 文字!")
        self.assertEqual(engine.escape_regex_macro_value("a.b\nc"), "a\\.b\\nc")

    def test_mode2_escaped_control_characters_match_literally(self):
        value = "line1\nline2\tend\0"
        escaped = rule("/^{{char}}$/", "OK", substituteRegex=2)
        self.assertEqual(engine.apply_rule(value, escaped, macro_context={"char": value}), ("OK", 1, None))
        self.assertEqual(engine.apply_rule("line1 line2 end", escaped, macro_context={"char": value})[0], "line1 line2 end")

    def test_replacement_and_captures_are_macro_expanded_per_match_even_in_mode0(self):
        rule_zero = rule(r"/(\w+) (\w+)/g", "$2 $1 {{char}}")
        out, count, error = engine.apply_rule("one two three four", rule_zero, macro_context=ctx())
        self.assertEqual((out, count, error), ("two one Aria four three Aria", 2, None))
        # Captured text containing a macro is expanded in the final per-match template.
        capture = rule("/(a)(b)/", "$1-{{user}}-$2-{{char}}")
        self.assertEqual(engine.apply_rule("ab", capture, macro_context=ctx())[0], "a-Aster-b-Aria")
        # The matched text itself can contain macros; {{match}}/$0 alias it and the final pass expands it.
        alias = engine.apply_rule("{{char}}", rule("/({{char}})/", "{{match}}|$0|$1|$<n>|$2"), macro_context=ctx())
        self.assertEqual(alias[0], "Aria|Aria|Aria||")
        named = engine.apply_rule("{{user}}", rule("/(?<who>{{user}})/", "<$<who>>"), macro_context=ctx())
        self.assertEqual(named, ("<Aster>", 1, None))

    def test_match_alias_in_capture_stays_literal_and_missing_macros_are_not_cleared(self):
        # {{match}} is aliased before capture substitution; a capture that literally yields {{match}} is not re-aliased.
        captured = rule(r"/x(\{\{match\}\})/", "$1")
        self.assertEqual(engine.apply_rule("x{{match}}", captured, macro_context=ctx())[0], "{{match}}")
        # Undefined captures still become empty, as before.
        self.assertEqual(engine.apply_rule("ab", rule("/(a)/", "[$2]"), macro_context=ctx())[0], "[]b")
        self.assertEqual(engine.apply_rule("{{unknown}}", rule("/^{{unknown}}$/", "X"), macro_context=ctx())[0], "X")

    def test_trim_strings_are_macro_expanded_before_literal_removal(self):
        trimmed = rule(r"/<([^>]*)>/g", "[$1]", trimStrings=["{{user}}", "{{char}}"])
        out, count, error = engine.apply_rule("<AsterAriaTail> <AriaOnly>", trimmed, macro_context=ctx())
        self.assertEqual((out, count, error), ("[Tail] [Only]", 2, None))
        # Without context trims stay literal, preserving legacy semantics.
        self.assertEqual(engine.apply_rule("<AsterTail>", trimmed)[0], "[AsterTail]")
        # Trims never alter literal replacement text outside capture values.
        literal = rule("/<([^>]*)>/", "{{user}}[$1]{{user}}", trimStrings=["{{user}}"])
        self.assertEqual(engine.apply_rule("<AsterX>", literal, macro_context=ctx())[0], "Aster[X]Aster")

    def test_unknown_dynamic_and_setter_macros_stay_literal_without_side_effects(self):
        template = (
            "{{random::a::b}}|{{roll::1d20}}|{{time}}|{{date}}|{{pick::x::y}}|"
            "{{getvar::x}}|{{setvar::x::1}}|{{getglobalvar::g}}|{{setglobalvar::g::2}}|"
            "{{incvar::n}}|{{7*7}}|{{if scenario}}yes{{else}}no{{/if}}|{{unknown}}|"
            "{{constructor}}|{{__proto__}}|{{toString}}|{{hasOwnProperty}}"
        )
        out, _, error = engine.apply_rule("a", rule("/^a$/", template), macro_context=ctx())
        self.assertIsNone(error)
        self.assertEqual(out, template)
        # A pattern macro that names a setter is just unknown literal text; nothing runs, and repeated calls are stable.
        setter = rule("/{{setvar::x::1}}/", "X", substituteRegex=1)
        self.assertEqual(engine.apply_rule("{{setvar::x::1}}", setter, macro_context=ctx())[:2], ("X", 1))
        self.assertEqual(engine.apply_rule("{{getvar::x}}", rule("/^{{getvar::x}}$/", "Y", substituteRegex=1), macro_context=ctx())[:2], ("Y", 1))
        # Macro values are single-pass: a value containing macro syntax is not expanded again.
        nested = engine.apply_rule("x", rule("/x/", "{{char}}", substituteRegex=1), macro_context={"char": "{{user}}", "user": "Aster"})
        self.assertEqual(nested, ("{{user}}", 1, None))

    def test_static_macro_resolver_exposes_deterministic_identity_fields_only(self):
        values = engine.build_static_macro_values(CHAR, PERSONA)
        self.assertEqual(values["char"], "Aria")
        self.assertEqual(values["user"], "Aster")
        self.assertEqual(values["personaname"], "Aster")
        self.assertEqual(values["persona"], "Wandering archivist")
        self.assertEqual(values["description"], "A wandering mage.")
        self.assertEqual(values["chardescription"], "A wandering mage.")
        self.assertEqual(values["personality"], "calm and curious")
        self.assertEqual(values["scenario"], "The glass tower")
        self.assertEqual(values["charprompt"], "CARD SYSTEM")
        self.assertEqual(values["charinstruction"], "CARD PHI")
        self.assertEqual(values["posthistoryinstructions"], "CARD PHI")
        self.assertEqual(values["mesexamples"], "<START>\n{{user}}: hi")
        self.assertEqual(values["mesexamplesraw"], "<START>\n{{user}}: hi")
        self.assertEqual(values["charversion"], "1.4")
        self.assertEqual(values["creatornotes"], "Synthetic notes")
        self.assertEqual(values["charcreatornotes"], "Synthetic notes")
        self.assertEqual(values["chardepthprompt"], "DEEP NOTE")
        self.assertEqual((values["group"], values["groupnotmuted"], values["charifnotgroup"]), ("Aria", "Aria", "Aria"))
        self.assertEqual(values["notchar"], "Aster")
        for dynamic in ("random", "pick", "roll", "time", "date", "getvar", "setvar", "getglobalvar", "setglobalvar", "lastmessage", "model"):
            self.assertNotIn(dynamic, values)
        fallback = engine.build_static_macro_values({"name": "Solo"}, None)
        self.assertEqual((fallback["user"], fallback["personaname"], fallback["persona"]), ("旅人", "旅人", ""))
        self.assertEqual((fallback["charprompt"], fallback["description"], fallback["charversion"]), ("", "", ""))
        same_name = engine.build_static_macro_values({"name": "Aria"}, {"name": "Aria"})
        self.assertEqual(same_name["notchar"], "")
        self.assertEqual(engine.build_static_macro_values(None, "plain persona")["persona"], "plain persona")
        # Original mappings are not mutated by the resolver.
        source = copy.deepcopy(CHAR)
        engine.build_static_macro_values(source, PERSONA)
        self.assertEqual(source, CHAR)

    def test_macro_names_are_case_insensitive_with_whitespace_and_pure_builtins(self):
        template = "{{ CHAR }}|{{User}}|{{ persona }}|a{{newline}}b{{space}}c{{noop}}d|{{ match }}"
        out, _, error = engine.apply_rule("x", rule("/x/", template), macro_context=ctx())
        self.assertIsNone(error)
        self.assertEqual(out, "Aria|Aster|Wandering archivist|a\nb cd|{{ match }}")
        # Keys in a caller-provided mapping are normalized to lowercase too.
        self.assertEqual(engine.apply_rule("x", rule("/x/", "{{Char}}"), macro_context={"Char": "K"})[0], "K")

    def test_substitute_mode_coercion_and_unknown_values_use_raw_pattern(self):
        raw_meta = {"char": "A.c"}
        for value, matches in [(0, False), (1, True), (2, False), ("0", False), ("1", True), ("2", False),
                               (1.0, True), (99, False), (-1, False), (None, False), (True, False),
                               ("abc", False), ("", False)]:
            overrides = {} if value is None else {"substituteRegex": value}
            out, count, error = engine.apply_rule("Abc", rule("/^{{char}}$/", "X", **overrides), macro_context=raw_meta)
            self.assertIsNone(error, value)
            self.assertEqual(count, 1 if matches else 0, value)
            self.assertEqual(out, "X" if matches else "Abc", value)
        # Snake_case keys are accepted as well as camelCase.
        self.assertEqual(engine.apply_rule("Abc", rule("/^{{char}}$/", "X", substitute_regex=1), macro_context=raw_meta)[0], "X")

    def test_pattern_expansion_caps_and_empty_expansion_are_noops(self):
        limits = engine.RegexLimits(max_pattern_length=12)
        too_long = rule("/{{char}}/", "X", substituteRegex=1)
        out, count, error = engine.apply_rule("x", too_long, limits, macro_context={"char": "12345678901234"})
        self.assertEqual((out, count, error), ("x", 0, "pattern_too_long"))
        within = engine.apply_rule("x", too_long, engine.RegexLimits(max_pattern_length=32), macro_context={"char": "12345678901234"})
        self.assertEqual(within, ("x", 0, None))  # fits, just does not match "x"
        empty = rule("{{char}}", "X", substituteRegex=1)
        self.assertEqual(engine.apply_rule("abc", empty, macro_context={"char": ""}), ("abc", 0, "empty_pattern"))
        # Mode 2 expands escaped values, so a value with regex syntax still respects the expanded length cap.
        meta = rule("/{{char}}/", "X", substituteRegex=2)
        capped = engine.apply_rule("x", meta, engine.RegexLimits(max_pattern_length=10), macro_context={"char": "abc.def.ghi"})
        self.assertEqual(capped, ("x", 0, "pattern_too_long"))

    def test_replacement_and_trim_expansion_respect_caps_atomically(self):
        grow = rule("/a/g", "{{char}}")
        out, count, error = engine.apply_rule("aaa", grow, engine.RegexLimits(max_output_length=6), macro_context={"char": "longname"})
        self.assertEqual((out, count, error), ("aaa", 0, "output_limit"))
        exact = engine.apply_rule("a", rule("/a/", "{{char}}"), engine.RegexLimits(max_output_length=4), macro_context={"char": "Aria"})
        self.assertEqual(exact, ("Aria", 1, None))
        trimmed = rule(r"/x(\w+)/", "[$1]", trimStrings=["{{char}}"])
        capped_trim = engine.apply_rule("xAAA", trimmed, engine.RegexLimits(max_trim_string_length=4), macro_context={"char": "LongerThanFour"})
        self.assertEqual(capped_trim, ("xAAA", 0, "trim_limit"))
        # Trim expansion within the cap still removes the expanded literal.
        self.assertEqual(engine.apply_rule("xAriaX", trimmed, macro_context={"char": "Aria"})[0], "[X]")

    def test_prompt_path_supports_all_modes_and_callable_macro_context(self):
        macros = engine.build_static_macro_values(CHAR, PERSONA)
        rules = [
            rule("/^{{char}}/", "{{char}}!", substituteRegex=2, promptOnly=True, placement=[1, 2], id="m2", scriptName="mode2"),
            rule("/{{char}}/g", "[{{user}}/{{persona}}]", substituteRegex=1, promptOnly=True, placement=[1, 2], id="m1", scriptName="mode1"),
            rule("/never/", "{{description}}", promptOnly=True, placement=[2], id="none", scriptName="never"),
        ]
        history = [
            {"role": "user", "content": "Hi Aria"},
            {"role": "assistant", "content": "Aria here"},
            {"role": "assistant", "content": "No name"},
        ]
        out, report = engine.apply_prompt_rules(history, rules, macro_context=lambda: macros)
        self.assertEqual([item["content"] for item in out], ["Hi [Aster/Wandering archivist]", "[Aster/Wandering archivist]! here", "No name"])
        # First-seen order: mode1 applies on the user message; mode2 then mode1 apply on the assistant message.
        self.assertEqual([entry["name"] for entry in report["applied"]], ["mode1", "mode2"])
        self.assertEqual(report["appliedRules"], 2)
        self.assertEqual(report["replacements"], 3)
        self.assertEqual(report["messagesChanged"], 2)
        dumped = json.dumps(report, ensure_ascii=False)
        for secret in ("Aster", "Wandering archivist", "Aria"):
            self.assertNotIn(secret, dumped)
        # Direct transform_text accepts the same macro context; input history is untouched.
        direct = engine.transform_text("Aria", [rules[1]], placement=2, macro_context=macros)
        self.assertEqual(direct["text"], "[Aster/Wandering archivist]")
        self.assertEqual(history[1]["content"], "Aria here")


class SubstituteRegexRepoIntegrationTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="itavern-subregex-")
        self.repo = Repo(os.path.join(self.tmp, "data"))
        self.repo.init()

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_trusted_prompt_pass_expands_pattern_replacement_captures_and_trims_from_card_and_persona(self):
        self.repo.save_settings({"settings": {"personaName": "Aster", "personaDescription": "Wandering archivist"}})
        char = self.repo.create_character({
            "name": "Aria", "description": "A wandering mage.", "personality": "calm", "scenario": "The glass tower",
            "systemPrompt": "CARD SYSTEM", "postHistoryInstructions": "CARD PHI", "mesExample": "EX",
            "creatorNotes": "Synthetic notes", "version": "1.4",
        })
        cid = char["id"]
        rules = [
            {
                "id": "rx-capture", "scriptName": "trimmed-capture", "findRegex": "/(NAME)([^ ]+)/g",
                "replaceString": "$1:$2!", "trimStrings": ["{{char}}"], "placement": [2], "promptOnly": True,
            },
            {
                "id": "rx-meta", "scriptName": "literal-meta", "findRegex": "/META-{{char}}/",
                "replaceString": "{{char}}", "placement": [1, 2], "promptOnly": True, "substituteRegex": 2,
            },
            {
                "id": "rx-pattern", "scriptName": "pattern-mode1", "findRegex": "/{{char}}/g",
                "replaceString": "[{{user}}]", "placement": [1, 2], "promptOnly": True, "substituteRegex": 1,
            },
            {
                "id": "rx-fields", "scriptName": "replacement-fields", "findRegex": "/FIELDS/",
                "replaceString": "{{description}}|{{personality}}|{{scenario}}|{{charPrompt}}|{{charInstruction}}|{{mesExamples}}|{{charVersion}}|{{charCreatorNotes}}",
                "placement": [1, 2], "substituteRegex": 0,
            },
        ]
        with self.repo.db() as conn:
            store.import_character_regexes(conn, cid, rules, source_fingerprint="synthetic")
            store.set_trust(conn, cid, True)
        sid = self.repo.create_session({"charId": cid})["id"]
        user = self.repo.create_message(sid, {"role": "user", "content": "Hello Aria, FIELDS"})["id"]
        assistant_1 = self.repo.create_message(sid, {"role": "assistant", "content": "Aria here, NAMEAria"})["id"]
        assistant_2 = self.repo.create_message(sid, {"role": "assistant", "content": "META-Aria literal"})["id"]
        with self.repo.db() as conn:
            before = [conn.execute("SELECT candidates_json FROM messages WHERE session_id=? AND id=?", (sid, mid)).fetchone()[0]
                      for mid in (user, assistant_1, assistant_2)]
        context = self.repo.build_context(sid)
        joined = "\n\n".join(item["content"] for item in context["messages"] if item["role"] in ("user", "assistant"))
        self.assertIn("Hello [Aster], A wandering mage.|calm|The glass tower|CARD SYSTEM|CARD PHI|EX|1.4|Synthetic notes", joined)
        # Trim capture: $2 is "Aria", removed via the macro-expanded trim, leaving "NAME:!".
        self.assertIn("[Aster] here, NAME:!", joined)
        # Mode 2 pattern META-{{char}} matched literally, then the replacement macro and the mode 1 rule expanded the name.
        self.assertIn("[Aster] literal", joined)
        self.assertNotIn("META-Aria", joined)
        report = context["compat"]["regex"]
        self.assertTrue(report["trusted"])
        self.assertEqual(report["appliedRules"], 4)
        self.assertEqual(report["replacements"], 6)
        self.assertEqual(report["messagesChanged"], 3)
        dumped = json.dumps(report, ensure_ascii=False)
        for secret in ("Aster", "A wandering mage.", "CARD SYSTEM", "CARD PHI", "Synthetic notes"):
            self.assertNotIn(secret, dumped)
        with self.repo.db() as conn:
            after = [conn.execute("SELECT candidates_json FROM messages WHERE session_id=? AND id=?", (sid, mid)).fetchone()[0]
                     for mid in (user, assistant_1, assistant_2)]
        self.assertEqual(after, before)
        # A second prompt build is deterministic and stored raw messages remain untouched.
        again = self.repo.build_context(sid)
        self.assertEqual([item["content"] for item in again["messages"]], [item["content"] for item in context["messages"]])


if __name__ == "__main__":
    unittest.main()
