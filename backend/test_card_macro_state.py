"""Persistence tests for backend.card_macro_state (real temp SQLite, no network)."""
from __future__ import annotations

import copy
import json
import math
import os
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

from backend import card_macro_state as macro_state
from backend.card_macro_state import (
    MAX_KEYS_PER_SCOPE,
    MAX_NAME_CHARS,
    MAX_TOTAL_JSON_CHARS,
    MAX_VALUE_DEPTH,
    MAX_VALUE_JSON_CHARS,
    apply_operations,
    ensure_schema,
    load_variables,
    reset_variables,
)
from backend.st_macro_engine import render_macros

NOW = "2026-01-02T03:04:05+00:00"


def _set(scope: str, name: str, value) -> dict:
    return {"op": "set", "scope": scope, "name": name, "value": value}


def _delete(scope: str, name: str) -> dict:
    return {"op": "delete", "scope": scope, "name": name}


class MacroStateTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="lin-tavern-macro-state-")
        self.addCleanup(self.tmp.cleanup)
        self.path = os.path.join(self.tmp.name, "state.db")
        self.conn = self.connect()
        self.conn.execute("PRAGMA journal_mode=WAL")
        self.conn.executescript("CREATE TABLE sessions (id TEXT PRIMARY KEY);")
        self.conn.executemany("INSERT INTO sessions(id) VALUES (?)", [("s1",), ("s2",), ("s3",)])

    def connect(self, *, autocommit: bool = True) -> sqlite3.Connection:
        conn = sqlite3.connect(self.path, isolation_level=None if autocommit else "", timeout=5)
        self.addCleanup(self.close, conn)
        conn.execute("PRAGMA foreign_keys = ON")
        return conn

    @staticmethod
    def close(conn: sqlite3.Connection) -> None:
        try:
            conn.close()
        except sqlite3.ProgrammingError:
            pass

    def _apply(self, *ops, session_id: str = "s1", conn: sqlite3.Connection | None = None, **kwargs):
        target = self.conn if conn is None else conn
        with patch.object(macro_state, "now_iso", return_value=NOW):
            return apply_operations(target, session_id, list(ops), **kwargs)

    def _load(self, session_id: str = "s1", **kwargs):
        return load_variables(self.conn, session_id, **kwargs)

    def _raw(self, sql: str, params=()):
        return [tuple(row) for row in self.conn.execute(sql, params).fetchall()]

    def _snapshot(self):
        return (
            self._raw("SELECT session_id, name, value_json, updated_at FROM session_variables ORDER BY session_id, name"),
            self._raw("SELECT name, value_json, updated_at FROM global_variables ORDER BY name"),
        )

    # --- schema, empty state, typing -------------------------------------------------

    def test_schema_is_additive_idempotent_and_matches_cascade_contract(self):
        self._apply(_set("chat", "kept", "yes"))
        for _ in range(3):
            ensure_schema(self.conn)
        self.assertEqual(self._raw("SELECT id FROM sessions ORDER BY id"), [("s1",), ("s2",), ("s3",)])
        self.assertEqual(self._load(), {"chat": {"kept": "yes"}, "globals": {}})
        tables = {row[0] for row in self._raw("SELECT name FROM sqlite_master WHERE type='table'")}
        self.assertTrue({"sessions", "session_variables", "global_variables"} <= tables)
        columns = [(r[1], r[2], int(r[3]), int(r[5])) for r in self._raw("PRAGMA table_info(session_variables)")]
        self.assertEqual(columns, [
            ("session_id", "TEXT", 1, 1), ("name", "TEXT", 1, 2),
            ("value_json", "TEXT", 1, 0), ("updated_at", "TEXT", 1, 0),
        ])
        global_columns = [(r[1], int(r[5])) for r in self._raw("PRAGMA table_info(global_variables)")]
        self.assertEqual(global_columns, [("name", 1), ("value_json", 0), ("updated_at", 0)])
        foreign_keys = self._raw("PRAGMA foreign_key_list(session_variables)")
        self.assertEqual(len(foreign_keys), 1)
        self.assertEqual(tuple(foreign_keys[0][2:7]), ("sessions", "session_id", "id", "NO ACTION", "CASCADE"))

    def test_empty_and_unknown_sessions_load_as_empty_maps(self):
        self.assertEqual(load_variables(self.conn, "s1"), {"chat": {}, "globals": {}})
        self.assertEqual(load_variables(self.conn, "no-such-session"), {"chat": {}, "globals": {}})
        updated, changed = self._apply()
        self.assertEqual((updated, changed), ({"chat": {}, "globals": {}}, 0))
        for bad in ("", None, 7, "bad\x00id", "\ud800"):
            with self.assertRaises(ValueError):
                load_variables(self.conn, bad)

    def test_set_get_roundtrips_json_types_and_preserves_python_types(self):
        values = {
            "null": None, "true": True, "false": False, "zero": 0, "negative": -17,
            "big": 10 ** 40, "float": 1.25, "negzero": -0.0, "text": '你好\n"quoted" \\ 😀',
            "empty_list": [], "list": [1, "two", None, True, [3.5], {"k": "v"}], "empty_obj": {},
            "obj": {"z": 1, "a": [False, {"深": "值"}]},
        }
        updated, changed = self._apply(*[_set("chat", name, value) for name, value in values.items()])
        self.assertEqual(changed, len(values))
        for label, snapshot in (("updated", updated), ("reloaded", self._load())):
            self.assertEqual(set(snapshot["chat"]), set(values), label)
            self.assertEqual(snapshot["globals"], {}, label)
            for name, expected in values.items():
                got = snapshot["chat"][name]
                self.assertIs(type(got), type(expected), f"{label}:{name}")
                self.assertEqual(got, expected, f"{label}:{name}")
        self.assertEqual(math.copysign(1.0, updated["chat"]["negzero"]), -1.0)
        raw = dict(self._raw("SELECT name, value_json FROM session_variables WHERE session_id='s1'"))
        self.assertEqual(raw["obj"], '{"a":[false,{"深":"值"}],"z":1}')
        self.assertEqual(raw["big"], str(10 ** 40))
        self.assertEqual(raw["null"], "null")
        self.assertEqual(len(raw), len(values))

    def test_scopes_are_namespaced_per_session_and_globals_are_shared(self):
        self._apply(_set("chat", "mood", "开心"), _set("globals", "mood", "平静"), session_id="s1")
        updated, changed = self._apply(
            _set("chat", "mood", "s2私有"), _set("globals", "mood", "平静"),
            _set("globals", "visits", 2), session_id="s2",
        )
        self.assertEqual(changed, 2, "rewriting an identical global is not a change")
        self.assertEqual(updated["chat"], {"mood": "s2私有"})
        self.assertEqual(self._load("s1"), {"chat": {"mood": "开心"}, "globals": {"mood": "平静", "visits": 2}})
        self.assertEqual(self._load("s2"), {"chat": {"mood": "s2私有"}, "globals": {"mood": "平静", "visits": 2}})
        self.assertEqual(self._load("s3"), {"chat": {}, "globals": {"mood": "平静", "visits": 2}})

    # --- ordered replay semantics -----------------------------------------------------

    def test_ordered_operations_last_write_wins_and_changed_counts_net_keys(self):
        updated, changed = self._apply(
            _set("chat", "score", 1), _set("chat", "score", 2),
            _set("chat", "gone", "temporary"),
            _set("globals", "theme", "light"),
            _set("chat", "final", {"b": 2, "a": 1}), _delete("chat", "gone"), _delete("chat", "never"),
            _set("chat", "final", {"b": 2, "a": [1, 2]}),
            _delete("globals", "theme"), _set("globals", "theme", "dark"), _set("globals", "theme", "system"),
        )
        expected = {"chat": {"score": 2, "final": {"b": 2, "a": [1, 2]}}, "globals": {"theme": "system"}}
        self.assertEqual(updated, expected)
        self.assertEqual(changed, 3, "set-then-delete of an absent name and deletes of absent names are not changes")
        self.assertEqual(self._load(), expected)
        again, changed_again = self._apply(_set("chat", "score", 2), _set("globals", "theme", "system"))
        self.assertEqual((again, changed_again), (expected, 0))

    def test_delete_existing_counts_and_noop_sets_keep_original_timestamps(self):
        self._apply(_set("chat", "a", 1), _set("chat", "b", None), _set("globals", "g", [1]))
        later = "2026-05-06T07:08:09+00:00"
        with patch.object(macro_state, "now_iso", return_value=later):
            updated, changed = apply_operations(self.conn, "s1", [
                _set("chat", "a", 1), _delete("chat", "missing"), _set("globals", "g", [1]),
                _set("globals", "g", [1]),
            ])
        self.assertEqual(changed, 0)
        self.assertEqual(updated, {"chat": {"a": 1, "b": None}, "globals": {"g": [1]}})
        self.assertEqual(self._snapshot(), (
            [("s1", "a", "1", NOW), ("s1", "b", "null", NOW)], [("g", "[1]", NOW)],
        ))
        updated, changed = self._apply(_delete("chat", "b"), _delete("globals", "g"), _delete("chat", "b"))
        self.assertEqual(changed, 2, "two existing keys are removed; the repeated delete is free")
        self.assertEqual(updated, {"chat": {"a": 1}, "globals": {}})
        self.assertEqual(self._raw("SELECT name FROM session_variables"), [("a",)])
        self.assertEqual(self._raw("SELECT name FROM global_variables"), [])
        updated, changed = self._apply(_delete("chat", "a"))
        self.assertEqual((updated, changed), ({"chat": {}, "globals": {}}, 1))

    def test_engine_render_operations_roundtrip_through_storage(self):
        seeded = {"chat": {"hp": 1, "tmp": "keep"}, "globals": {"visits": 4, "theme": "dark"}}
        self._apply(*[_set("chat", name, value) for name, value in seeded["chat"].items()])
        self._apply(*[_set("globals", name, value) for name, value in seeded["globals"].items()])
        loaded = self._load()
        self.assertEqual(loaded, seeded)
        template = (
            "{{incvar::hp}}{{setvar::tmp::gone}}{{deletevar::tmp}}{{setglobalvar::theme::light}}"
            "{{incglobalvar::visits}}{{incvar::hp}}"
        )
        rendered, operations = render_macros(template, char={"name": "阿岚"}, variables=loaded)
        self.assertEqual(rendered, "253")
        updated, changed = self._apply(*operations["ops"])
        expected = {"chat": {"hp": 3}, "globals": {"theme": "light", "visits": 5}}
        self.assertEqual(updated, expected)
        self.assertEqual(changed, 4, "hp, theme and visits changed; the pre-existing tmp key was deleted")
        self.assertEqual(self._load(), expected)
        self.assertEqual(loaded, seeded, "the engine snapshot is not mutated by persistence")
        again, _ = render_macros("{{getvar::hp}}/{{getglobalvar::visits}}/{{getvar::tmp}}", char={}, variables=self._load())
        self.assertEqual(again, "3/5/")

    # --- durability, isolation, transactions ------------------------------------------

    def test_state_persists_to_a_new_connection(self):
        self._apply(_set("chat", "hp", 9), _set("chat", "bag", ["剑", {"数量": 2}]), _set("globals", "weather", "rain"))
        expected = {"chat": {"hp": 9, "bag": ["剑", {"数量": 2}]}, "globals": {"weather": "rain"}}
        for autocommit in (True, False):
            reader = self.connect(autocommit=autocommit)
            self.assertEqual(load_variables(reader, "s1"), expected)
            self.assertEqual(load_variables(reader, "s2"), {"chat": {}, "globals": {"weather": "rain"}})

    def test_plain_connection_with_default_isolation_level_commits_batch(self):
        writer = self.connect(autocommit=False)
        self.assertEqual(writer.isolation_level, "")
        updated, changed = apply_operations(writer, "s1", [_set("chat", "a", 1), _set("globals", "g", True)])
        self.assertEqual((updated, changed), ({"chat": {"a": 1}, "globals": {"g": True}}, 2))
        self.assertFalse(writer.in_transaction, "a top-level apply must finish its own transaction")
        reader = self.connect(autocommit=False)
        self.assertEqual(load_variables(reader, "s1"), updated)

    def test_nested_apply_uses_savepoint_and_leaves_caller_transaction_open(self):
        self._apply(_set("chat", "base", 1))
        tx = self.connect()
        tx.execute("BEGIN IMMEDIATE")
        try:
            updated, changed = apply_operations(tx, "s1", [_set("chat", "base", 2), _set("chat", "inner", "ok")])
            self.assertEqual((updated["chat"], changed), ({"base": 2, "inner": "ok"}, 2))
            self.assertTrue(tx.in_transaction, "apply must not commit the caller's transaction")
            reader = self.connect(autocommit=False)
            self.assertEqual(load_variables(reader, "s1")["chat"], {"base": 1}, "uncommitted writes stay invisible")
            with self.assertRaises(ValueError):
                apply_operations(tx, "s1", [_set("chat", "inner", "bad"), _set("chat", "nan", float("nan"))])
            self.assertEqual(load_variables(tx, "s1")["chat"], {"base": 2, "inner": "ok"})
            tx.execute("ROLLBACK")
        except BaseException:
            if tx.in_transaction:
                tx.execute("ROLLBACK")
            raise
        self.assertEqual(self._load()["chat"], {"base": 1}, "caller rollback discards nested applies")
        tx.execute("BEGIN IMMEDIATE")
        try:
            apply_operations(tx, "s1", [_set("chat", "saved", "yes")])
            self.assertTrue(tx.in_transaction)
            tx.execute("COMMIT")
        except BaseException:
            if tx.in_transaction:
                tx.execute("ROLLBACK")
            raise
        self.assertEqual(self._load()["chat"], {"base": 1, "saved": "yes"})

    def test_sql_failure_mid_batch_rolls_back_earlier_writes(self):
        ensure_schema(self.conn)
        self.conn.execute(
            "CREATE TRIGGER reject_global BEFORE INSERT ON global_variables WHEN NEW.name='boom'"
            " BEGIN SELECT RAISE(ABORT, 'rejected by test trigger'); END"
        )
        self._apply(_set("chat", "base", 1), _set("globals", "stable", "keep"))
        before = self._snapshot()
        with self.assertRaises(sqlite3.IntegrityError):
            self._apply(
                _set("chat", "base", 2), _set("chat", "added", "new"), _delete("globals", "stable"),
                _set("globals", "boom", "bad"),
            )
        self.assertEqual(self._snapshot(), before, "chat writes made before the failing global write are rolled back")
        self.assertEqual(self._load(), {"chat": {"base": 1}, "globals": {"stable": "keep"}})

    def test_foreign_keys_reject_orphan_chat_writes_but_allow_globals(self):
        ensure_schema(self.conn)
        updated, changed = self._apply(_set("globals", "shared", 1), session_id="ghost")
        self.assertEqual((updated, changed), ({"chat": {}, "globals": {"shared": 1}}, 1))
        before = self._snapshot()
        with self.assertRaises(sqlite3.IntegrityError):
            self._apply(_set("chat", "orphan", "x"), session_id="ghost")
        self.assertEqual(self._snapshot(), before)
        with self.assertRaises(sqlite3.IntegrityError):
            self._apply(_set("globals", "shared", 2), _set("chat", "orphan", "x"), session_id="ghost")
        self.assertEqual(self._snapshot(), before, "globals in a batch with a failing chat write are rolled back")

    def test_delete_session_cascades_chat_variables_but_keeps_globals_and_other_sessions(self):
        self._apply(_set("chat", "hp", 10), _set("chat", "items", [1, 2]), _set("globals", "theme", "dark"), session_id="s1")
        self._apply(_set("chat", "hp", 20), session_id="s2")
        self.conn.execute("DELETE FROM sessions WHERE id=?", ("s1",))
        self.assertEqual(self._raw("SELECT session_id, name FROM session_variables ORDER BY session_id, name"), [("s2", "hp")])
        self.assertEqual(self._raw("SELECT name FROM global_variables"), [("theme",)])
        self.assertEqual(self._load("s1"), {"chat": {}, "globals": {"theme": "dark"}})
        self.assertEqual(self._load("s2"), {"chat": {"hp": 20}, "globals": {"theme": "dark"}})

    # --- validation and limits --------------------------------------------------------

    def test_invalid_values_reject_the_whole_batch_without_touching_state(self):
        self._apply(_set("chat", "stable", "original"), _set("globals", "keep", [1, 2]))
        before = self._snapshot()
        too_deep = 0
        for _ in range(MAX_VALUE_DEPTH + 1):
            too_deep = [too_deep]
        bad_values = [
            ("nan", float("nan")), ("positive_inf", float("inf")), ("negative_inf", float("-inf")),
            ("tuple", (1, 2)), ("set", {1, 2}), ("bytes", b"x"), ("object", object()),
            ("non_string_key", {1: "x"}), ("nested_non_string_key", {"ok": [{1: "x"}]}),
            ("too_deep", too_deep), ("lone_surrogate_value", "\ud800"), ("lone_surrogate_key", {"\udfff": 1}),
            ("surrogate_inside_list", [1, {"deep": "\udc00"}]),
        ]
        for label, value in bad_values:
            with self.subTest(label=label):
                with self.assertRaises(ValueError) as caught:
                    self._apply(_set("chat", "stable", "mutated"), _set("chat", "fresh", value), _set("globals", "tail", 1))
                self.assertEqual(self._snapshot(), before, label)
                self.assertNotIn("mutated", str(caught.exception))
        # JSON-native containers at the depth limit are accepted.
        allowed = 0
        for _ in range(MAX_VALUE_DEPTH):
            allowed = [allowed]
        updated, changed = self._apply(_set("chat", "nested", allowed))
        self.assertEqual(changed, 1)
        self.assertEqual(updated["chat"]["nested"], allowed)

    def test_invalid_operation_shapes_reject_the_whole_batch(self):
        self._apply(_set("chat", "stable", "original"))
        before = self._snapshot()
        bad_ops = [
            ("string_op", "set"), ("none_op", None), ("list_op", ["set"]),
            ("unknown_op", {"op": "add", "scope": "chat", "name": "x", "value": 1}),
            ("append_op", {"op": "append", "scope": "chat", "name": "x", "value": 1}),
            ("delete_all", {"op": "delete", "scope": "chat"}),
            ("missing_op", {"scope": "chat", "name": "x", "value": 1}),
            ("missing_scope", {"op": "set", "name": "x", "value": 1}),
            ("local_alias", _set("local", "x", 1)), ("global_alias", _set("global", "x", 1)),
            ("scope_not_str", {"op": "set", "scope": ["chat"], "name": "x", "value": 1}),
            ("scope_case", _set("Chat", "x", 1)),
            ("missing_name", {"op": "set", "scope": "chat", "value": 1}),
            ("empty_name", _set("chat", "", 1)), ("non_string_name", _set("chat", 7, 1)),
            ("long_name", _set("chat", "n" * (MAX_NAME_CHARS + 1), 1)),
            ("newline_name", _set("chat", "a\nb", 1)), ("nul_name", _delete("chat", "a\x00b")),
            ("del_name", _delete("chat", "a\x7fb")), ("surrogate_name", _delete("chat", "\ud800")),
            ("missing_value", {"op": "set", "scope": "chat", "name": "x"}),
            ("delete_non_string_name", {"op": "delete", "scope": "chat", "name": None}),
        ]
        for label, bad in bad_ops:
            with self.subTest(label=label):
                with self.assertRaises(ValueError):
                    self._apply(_set("chat", "stable", "mutated"), bad, _set("chat", "tail", 1))
                self.assertEqual(self._snapshot(), before, label)
        bad_batches = [
            ("mapping_instead_of_iterable", {"op": "set", "scope": "chat", "name": "x", "value": 1}),
            ("string_instead_of_iterable", "not-a-list"), ("bytes_instead_of_iterable", b"ops"),
            ("none_instead_of_iterable", None), ("int_instead_of_iterable", 5),
            ("iterator_yielding_bad", iter([_set("chat", "stable", "mutated"), None])),
        ]
        for label, batch in bad_batches:
            with self.subTest(label=label):
                with patch.object(macro_state, "now_iso", return_value=NOW):
                    with self.assertRaises(ValueError):
                        apply_operations(self.conn, "s1", batch)
                self.assertEqual(self._snapshot(), before, label)

    def test_value_and_name_size_boundaries(self):
        largest_ok = "x" * (MAX_VALUE_JSON_CHARS - 2)
        self.assertEqual(len(json.dumps(largest_ok, ensure_ascii=False, separators=(",", ":"))), MAX_VALUE_JSON_CHARS)
        updated, changed = self._apply(_set("chat", "largest", largest_ok))
        self.assertEqual((changed, len(updated["chat"]["largest"])), (1, MAX_VALUE_JSON_CHARS - 2))
        raw = self._raw("SELECT value_json FROM session_variables WHERE name='largest'")
        self.assertEqual(len(raw[0][0]), MAX_VALUE_JSON_CHARS)
        too_large = "x" * (MAX_VALUE_JSON_CHARS - 1)
        before = self._snapshot()
        with self.assertRaises(ValueError) as caught:
            self._apply(_set("chat", "other", 1), _set("chat", "largest", too_large), _set("chat", "tail", 1))
        self.assertNotIn("xxxx", str(caught.exception), "error messages must not echo values")
        self.assertEqual(self._snapshot(), before)
        longest_name = "名" * MAX_NAME_CHARS
        updated, changed = self._apply(_set("chat", longest_name, 1))
        self.assertEqual((changed, updated["chat"][longest_name]), (1, 1))
        before = self._snapshot()
        with self.assertRaises(ValueError):
            self._apply(_set("chat", "first", 1), _set("chat", "名" * (MAX_NAME_CHARS + 1), 1))
        self.assertEqual(self._snapshot(), before)
        self.assertNotIn("first", self._load()["chat"])

    def test_key_limit_is_per_scope_and_checked_on_final_state(self):
        ops = [_set("chat", f"k{i:03d}", i) for i in range(MAX_KEYS_PER_SCOPE)]
        updated, changed = self._apply(*ops)
        self.assertEqual((changed, len(updated["chat"])), (MAX_KEYS_PER_SCOPE, MAX_KEYS_PER_SCOPE))
        updated, changed = self._apply(_set("chat", "temporary", 1), _delete("chat", "temporary"))
        self.assertEqual((changed, len(updated["chat"])), (0, MAX_KEYS_PER_SCOPE))
        updated, changed = self._apply(_set("chat", "fresh", 1), _delete("chat", "k000"))
        self.assertEqual((changed, len(updated["chat"])), (2, MAX_KEYS_PER_SCOPE))
        self.assertNotIn("k000", updated["chat"])
        self.assertIn("fresh", updated["chat"])
        updated, changed = self._apply(_set("globals", "g", 1))
        self.assertEqual((updated["globals"], changed), ({"g": 1}, 1), "globals have their own key budget")
        before = self._snapshot()
        with self.assertRaises(ValueError):
            self._apply(_set("chat", "survivor", "not-saved"), _set("chat", "overflow", 1), _set("chat", "k001", "mutated"))
        self.assertEqual(self._snapshot(), before)
        self.assertEqual(len(self._load()["chat"]), MAX_KEYS_PER_SCOPE)

    def test_total_scope_size_limit_uses_canonical_json_characters(self):
        chunk = "a" * (MAX_VALUE_JSON_CHARS - 2)
        count = MAX_TOTAL_JSON_CHARS // MAX_VALUE_JSON_CHARS
        self.assertEqual(count * MAX_VALUE_JSON_CHARS, MAX_TOTAL_JSON_CHARS)
        updated, changed = self._apply(*[_set("globals", f"g{i}", chunk) for i in range(count)])
        self.assertEqual((changed, len(updated["globals"])), (count, count))
        raw = self._raw("SELECT value_json FROM global_variables")
        self.assertEqual(sum(len(row[0]) for row in raw), MAX_TOTAL_JSON_CHARS)
        before = self._snapshot()
        with self.assertRaises(ValueError):
            self._apply(_set("chat", "newchat", 1), _set("globals", "extra", ""))
        self.assertEqual(self._snapshot(), before, "chat write is rolled back when the global budget is exceeded")
        self.assertEqual(self._load()["chat"], {})
        updated, changed = self._apply(_set("chat", "tiny", 1))
        self.assertEqual((updated["chat"], changed), ({"tiny": 1}, 1), "a full global scope does not block chat")
        updated, changed = self._apply(_set("globals", "g0", ""))
        self.assertEqual(changed, 1)
        updated, changed = self._apply(_set("globals", "extra", ""))
        self.assertEqual((changed, updated["globals"]["extra"]), (1, ""))
        raw = self._raw("SELECT value_json FROM global_variables")
        self.assertLessEqual(sum(len(row[0]) for row in raw), MAX_TOTAL_JSON_CHARS)
        self.assertEqual(sum(len(row[0]) for row in raw), (count - 1) * MAX_VALUE_JSON_CHARS + 2 + 2)

    def test_allowed_scopes_restrict_which_scopes_a_batch_may_touch(self):
        self._apply(_set("chat", "seed", 1), _set("globals", "seed", 2))
        before = self._load()
        with self.assertRaises(ValueError):
            self._apply(_set("chat", "a", 1), _set("globals", "a", 2), allowed_scopes=("chat",))
        self.assertEqual(self._load(), before, "a disallowed globals op rejects the whole batch")
        with self.assertRaises(ValueError):
            self._apply(_delete("chat", "seed"), allowed_scopes=("globals",))
        self.assertEqual(self._load(), before)
        updated, changed = self._apply(_set("globals", "theme", "dusk"), _delete("globals", "seed"), allowed_scopes=("globals",))
        self.assertEqual((updated, changed), ({"chat": {"seed": 1}, "globals": {"theme": "dusk"}}, 2))
        updated, changed = self._apply(_set("chat", "seed", 5), allowed_scopes=["chat"])
        self.assertEqual((updated, changed), ({"chat": {"seed": 5}, "globals": {"theme": "dusk"}}, 1))
        before = self._load()
        self.assertEqual(self._apply(allowed_scopes=()), (before, 0))
        for bad in ((), None, 5, "globals", ("local",), ("chat", "unknown"), ("Chat",), (1,)):
            with self.subTest(allowed_scopes=bad):
                with self.assertRaises(ValueError):
                    self._apply(_set("chat", "z", 1), allowed_scopes=bad)
                if bad != ():
                    self.assertEqual(self._load(), before)
        self.assertEqual(self._load(), before)
        with self.assertRaises(ValueError):
            self._apply(_set("chat", "z", 1), allowed_scopes="")

    # --- corrupt stored state, Unicode, repair, copies --------------------------------

    def test_corrupt_stored_rows_are_skipped_on_load_and_rejected_on_strict_or_apply(self):
        ensure_schema(self.conn)
        secret = "sk-stored-secret-token"
        rows = [
            ("good", ' { "b" : 2, "a" : [1, true] } '),
            ("broken", '{"token": "' + secret), ("nan_token", "NaN"), ("inf_token", "Infinity"),
            ("neg_inf_token", "-Infinity"), ("overflow_float", "1e400"),
            ("oversize", '"' + "x" * (MAX_VALUE_JSON_CHARS + 10) + '"'),
            ("", "1"), ("control\nname", "1"), ("n" * (MAX_NAME_CHARS + 1), "1"),
            ("lone_surrogate", '"\\ud800"'), ("trailing_garbage", "1 2"),
            ("not_text", sqlite3.Binary(b"5")),
        ]
        self.conn.executemany(
            "INSERT INTO session_variables(session_id, name, value_json, updated_at) VALUES ('s1', ?, ?, ?)",
            [(name, raw, NOW) for name, raw in rows],
        )
        self.conn.executemany(
            "INSERT INTO global_variables(name, value_json, updated_at) VALUES (?, ?, ?)",
            [("bad_global", "Infinity", NOW), ("theme", '"dark"', NOW), ("noncanonical", " [ 1 , 2 ] ", NOW)],
        )
        self.assertEqual(self._load(), {
            "chat": {"good": {"a": [1, True], "b": 2}},
            "globals": {"theme": "dark", "noncanonical": [1, 2]},
        })
        with self.assertRaises(ValueError) as caught:
            load_variables(self.conn, "s1", strict=True)
        self.assertNotIn(secret, str(caught.exception))
        before = self._snapshot()
        with self.assertRaises(ValueError):
            self._apply(_set("chat", "good", "replacement"), _set("globals", "theme", '"light"'))
        self.assertEqual(self._snapshot(), before, "apply never writes on top of unreadable state")
        chat_rows = len(self._raw("SELECT 1 FROM session_variables WHERE session_id='s1'"))
        global_rows = len(self._raw("SELECT 1 FROM global_variables"))
        self.assertEqual(reset_variables(self.conn, "s1", scopes=("chat",)), chat_rows)
        self.assertEqual(self._raw("SELECT 1 FROM session_variables"), [])
        self.assertEqual(len(self._raw("SELECT 1 FROM global_variables")), global_rows)
        self.assertEqual(self._load("s1"), {"chat": {}, "globals": {"theme": "dark", "noncanonical": [1, 2]}})
        with self.assertRaises(ValueError):
            self._apply(_set("chat", "ok", 1))
        self.assertEqual(reset_variables(self.conn, "s1", scopes=("globals",)), global_rows)
        self.assertEqual(self._load("s1", strict=True), {"chat": {}, "globals": {}})
        updated, changed = self._apply(_set("chat", "ok", 1))
        self.assertEqual((updated, changed), ({"chat": {"ok": 1}, "globals": {}}, 1))

    def test_over_limit_stored_state_strict_raises_while_lenient_load_stays_bounded(self):
        ensure_schema(self.conn)
        rows = [("s1", f"k{i:03d}", "1", NOW) for i in range(MAX_KEYS_PER_SCOPE + 5)]
        self.conn.executemany(
            "INSERT INTO session_variables(session_id, name, value_json, updated_at) VALUES (?, ?, ?, ?)", rows,
        )
        lenient = self._load()
        self.assertEqual(len(lenient["chat"]), MAX_KEYS_PER_SCOPE)
        self.assertEqual(list(lenient["chat"]), [f"k{i:03d}" for i in range(MAX_KEYS_PER_SCOPE)])
        with self.assertRaises(ValueError):
            load_variables(self.conn, "s1", strict=True)
        with self.assertRaises(ValueError):
            self._apply(_set("globals", "x", 1))
        self.assertEqual(self._raw("SELECT 1 FROM global_variables"), [])
        self.assertEqual(reset_variables(self.conn, "s1", scopes=("chat",)), MAX_KEYS_PER_SCOPE + 5)

    def test_unicode_names_and_values_roundtrip_deterministically(self):
        names = ["好感度", "e\u0301", "\u00e9", "名字 with space", "变量-😀", "A", "a"]
        self.assertTrue(len({name: None for name in names}) == len(names))
        ops = [_set("chat", name, f"值-{index}-✨") for index, name in enumerate(names)]
        ops.append(_set("globals", "主题", "夜"))
        updated, changed = self._apply(*ops)
        self.assertEqual(changed, len(names) + 1)
        self.assertEqual(list(updated["chat"]), sorted(names))
        self.assertNotEqual(updated["chat"]["e\u0301"], updated["chat"]["\u00e9"])
        expected = {"chat": {name: f"值-{index}-✨" for index, name in enumerate(names)}, "globals": {"主题": "夜"}}
        self.assertEqual(updated, expected)
        self.assertEqual(self._load(), expected)
        self.assertEqual(list(self._load()["chat"]), sorted(names))
        reader = self.connect(autocommit=False)
        self.assertEqual(load_variables(reader, "s1"), expected)
        raw_chat = dict(self._raw("SELECT name, value_json FROM session_variables WHERE session_id='s1'"))
        self.assertEqual(raw_chat["变量-😀"], json.dumps("值-4-✨", ensure_ascii=False))
        self.assertIn("✨", raw_chat["变量-😀"])
        raw_globals = dict(self._raw("SELECT name, value_json FROM global_variables"))
        self.assertEqual(raw_globals["主题"], '"夜"')
        # Deletion by a Unicode name is exact: composed and decomposed forms are distinct keys.
        updated, changed = self._apply(_delete("chat", "\u00e9"))
        self.assertEqual(changed, 1)
        self.assertNotIn("\u00e9", updated["chat"])
        self.assertIn("e\u0301", updated["chat"])

    def test_errors_never_echo_values_or_names(self):
        self._apply(_set("chat", "keep", "safe"))
        secret = "sk-super-secret-token-123"
        cases = [
            [_set("chat", "keep", (secret,))],
            [_set("chat", "keep", {secret: float("nan")})],
            [_set("chat", "keep", secret * 3000)],
            [_set("chat", secret + "\n", 1)],
            [_set("chat", "keep", secret), {"op": "set", "scope": "chat", "name": secret * 10, "value": 1, "extra": "ignored"}],
        ]
        for ops in cases:
            with self.subTest(last=ops[-1]["name"][:12]):
                with self.assertRaises(ValueError) as caught:
                    self._apply(*ops)
                self.assertNotIn(secret, str(caught.exception))
                self.assertNotIn("secret", str(caught.exception))
        self.assertEqual(self._snapshot()[0][0][1:3], ("keep", '"safe"'))

    def test_returned_maps_are_fresh_copies_and_inputs_are_not_mutated(self):
        ops = [_set("chat", "items", [1, {"a": 2}]), _set("globals", "flags", {"on": True})]
        snapshot = copy.deepcopy(ops)
        updated, changed = self._apply(*ops)
        self.assertEqual(changed, 2)
        self.assertEqual(ops, snapshot, "apply must not mutate the caller's operations")
        updated["chat"]["items"].append(3)
        updated["chat"]["items"][1]["a"] = 99
        updated["chat"]["injected"] = True
        updated["globals"]["flags"]["on"] = False
        updated["globals"]["other"] = 1
        expected = {"chat": {"items": [1, {"a": 2}]}, "globals": {"flags": {"on": True}}}
        self.assertEqual(self._load(), expected)
        first = self._load()
        first["chat"]["items"].clear()
        self.assertEqual(self._load(), expected)

    def test_reset_variables_removes_selected_scopes_only(self):
        self._apply(_set("chat", "a", 1), _set("chat", "b", 2), _set("globals", "g", 3), _set("globals", "h", 4), session_id="s1")
        self._apply(_set("chat", "c", 5), session_id="s2")
        self.assertEqual(reset_variables(self.conn, "s1", scopes=("chat",)), 2)
        self.assertEqual(self._load("s1"), {"chat": {}, "globals": {"g": 3, "h": 4}})
        self.assertEqual(self._load("s2"), {"chat": {"c": 5}, "globals": {"g": 3, "h": 4}})
        for bad in ("chat", ("local",), None, 5):
            with self.subTest(scopes=bad):
                with self.assertRaises(ValueError):
                    reset_variables(self.conn, "s1", scopes=bad)
        self.assertEqual(reset_variables(self.conn, "s1", scopes=("chat", "globals")), 2)
        self.assertEqual(self._load("s1"), {"chat": {}, "globals": {}})
        self.assertEqual(self._load("s2"), {"chat": {"c": 5}, "globals": {}})
        self.assertEqual(reset_variables(self.conn, "s1"), 0)
        self.assertEqual(reset_variables(self.conn, "unknown"), 0)
        self.assertEqual(self._load("s2")["chat"], {"c": 5})


if __name__ == "__main__":
    unittest.main()
