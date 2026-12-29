"""Security and behavior tests for backend.card_widget_runtime (real SQLite)."""
from __future__ import annotations

import os
import random
import sqlite3
import tempfile
import threading
import unittest
from types import MappingProxyType

from backend.card_macro_state import (
    MAX_KEYS_PER_SCOPE,
    MAX_NAME_CHARS,
    MAX_VALUE_JSON_CHARS,
    apply_operations,
    ensure_schema,
)
from backend.card_widget_runtime import apply_card_action, load_card_state

_MISSING = object()
_BAD_INCREMENT = "increment must be a finite number within +/-1000000"
_BAD_FORMULA = "invalid dice formula"
_NOT_NUMERIC = "cannot increment a non-numeric variable"


def _set(scope: str, name: str, value) -> dict:
    return {"op": "set", "scope": scope, "name": name, "value": value}


def _delete(scope: str, name: str) -> dict:
    return {"op": "delete", "scope": scope, "name": name}


class CardWidgetRuntimeTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="lin-tavern-card-action-")
        self.addCleanup(self.tmp.cleanup)
        self.path = os.path.join(self.tmp.name, "widget.db")
        self.conn = self.connect()
        self.conn.execute("PRAGMA journal_mode=WAL")
        self.conn.executescript("CREATE TABLE sessions (id TEXT PRIMARY KEY);")
        self.conn.executemany("INSERT INTO sessions(id) VALUES (?)", [("s1",), ("s2",)])
        ensure_schema(self.conn)

    def connect(self, *, autocommit: bool = True, foreign_keys: bool = True, timeout: float = 5.0):
        conn = sqlite3.connect(
            self.path, isolation_level=None if autocommit else "", timeout=timeout,
        )
        self.addCleanup(self.close, conn)
        if foreign_keys:
            conn.execute("PRAGMA foreign_keys = ON")
        return conn

    @staticmethod
    def close(conn: sqlite3.Connection) -> None:
        try:
            conn.close()
        except sqlite3.ProgrammingError:
            pass

    def act(self, payload, *, sid: str = "s1", conn: sqlite3.Connection | None = None, **kwargs):
        target = self.conn if conn is None else conn
        return apply_card_action(target, sid, payload, **kwargs)

    def state(self, sid: str = "s1", *, conn: sqlite3.Connection | None = None):
        return load_card_state(self.conn if conn is None else conn, sid)

    def seed(self, *ops, sid: str = "s1") -> None:
        apply_operations(self.conn, sid, list(ops))

    def raw(self, sql: str, params=(), *, conn: sqlite3.Connection | None = None):
        return [tuple(row) for row in (self.conn if conn is None else conn).execute(sql, params).fetchall()]

    def snapshot(self):
        return (
            self.raw("SELECT session_id, name, value_json, updated_at FROM session_variables ORDER BY session_id, name"),
            self.raw("SELECT name, value_json, updated_at FROM global_variables ORDER BY name"),
        )

    # --- safe read path ---------------------------------------------------------------

    def test_load_card_state_returns_fresh_isolated_chat_and_global_maps(self):
        self.assertEqual(self.state(), {"chat": {}, "globals": {}})
        self.seed(
            _set("chat", "hp", 7), _set("chat", "bag", ["剑", {"数量": 2}]),
            _set("globals", "weather", "rain"), _set("globals", "visits", 5),
        )
        loaded = self.state()
        self.assertEqual(loaded, {
            "chat": {"hp": 7, "bag": ["剑", {"数量": 2}]},
            "globals": {"weather": "rain", "visits": 5},
        })
        loaded["chat"]["hp"] = 999
        loaded["chat"]["injected"] = True
        loaded["chat"]["bag"].append("mutated")
        loaded["globals"]["weather"] = "sun"
        self.assertEqual(self.state(), {
            "chat": {"hp": 7, "bag": ["剑", {"数量": 2}]},
            "globals": {"weather": "rain", "visits": 5},
        })
        self.assertEqual(self.state("s2"), {"chat": {}, "globals": {"weather": "rain", "visits": 5}})
        for bad in ("", None, 7, "bad\x00id", "\ud800", ["s1"]):
            with self.assertRaises(ValueError):
                load_card_state(self.conn, bad)

    def test_load_card_state_skips_corrupt_rows_but_actions_refuse_to_write_over_them(self):
        self.seed(_set("chat", "good", 1), _set("globals", "g", 2))
        self.conn.execute(
            "INSERT INTO session_variables(session_id, name, value_json, updated_at) VALUES (?, ?, ?, ?)",
            ("s1", "broken", "{not json", "t"),
        )
        self.conn.execute(
            "INSERT INTO global_variables(name, value_json, updated_at) VALUES (?, ?, ?)",
            ("bad global", "NaN", "t"),
        )
        self.assertEqual(self.state(), {"chat": {"good": 1}, "globals": {"g": 2}})
        before = self.snapshot()
        for payload in (
            {"action": "set", "name": "new", "value": 1},
            {"action": "inc", "name": "good"},
            {"action": "delete", "name": "good"},
            {"action": "roll", "name": "new", "formula": "1d6"},
            {"action": "roll", "formula": "1d6"},
        ):
            with self.assertRaises(ValueError) as caught:
                self.act(payload, rng=random.Random(1))
            self.assertEqual(str(caught.exception), "stored variable state is invalid or exceeds persistence limits")
        self.assertEqual(self.snapshot(), before)

    # --- set / choose -----------------------------------------------------------------

    def test_set_and_choose_roundtrip_json_values_with_full_response_shape(self):
        values = {
            "null": None, "true": True, "false": False, "zero": 0, "negative": -17,
            "big": 10 ** 40, "float": 1.25, "text": '你好\n"quoted" \\ 😀',
            "empty_list": [], "list": [1, "two", None, True, [3.5], {"k": "v"}],
            "empty_obj": {}, "obj": {"z": 1, "a": [False, {"深": "值"}]},
        }
        seen = set()
        for index, (name, value) in enumerate(values.items()):
            action = "choose" if index % 2 else "set"
            result = self.act({"action": action, "name": name, "value": value})
            seen.add(name)
            self.assertEqual(set(result), {"ok", "sessionId", "scope", "variables", "changed"})
            self.assertIs(result["ok"], True)
            self.assertEqual(result["sessionId"], "s1")
            self.assertEqual(result["scope"], "chat")
            self.assertEqual(result["changed"], 1)
            self.assertEqual(result["variables"][name], value)
            self.assertIs(type(result["variables"][name]), type(value))
            self.assertEqual(set(result["variables"]), seen, "response carries the full updated chat map")
        self.assertEqual(self.state()["globals"], {})
        self.assertEqual(self.state()["chat"], values)
        for autocommit in (True, False):
            reader = self.connect(autocommit=autocommit)
            self.assertEqual(self.state(conn=reader)["chat"], values)
        again = self.act({"action": "choose", "name": "zero", "value": 0})
        self.assertEqual(again["changed"], 0)
        self.assertIs(type(again["variables"]["zero"]), int)
        self.assertEqual(self.raw("SELECT COUNT(*) FROM session_variables"), [(len(values),)])
        self.assertEqual(self.raw("SELECT COUNT(*) FROM global_variables"), [(0,)])

    def test_set_requires_value_key_but_accepts_json_null(self):
        with self.assertRaises(ValueError) as caught:
            self.act({"action": "set", "name": "x"})
        self.assertEqual(str(caught.exception), "set action requires a value")
        self.assertEqual(self.state(), {"chat": {}, "globals": {}})
        result = self.act({"action": "set", "name": "x", "value": None})
        self.assertEqual(result["changed"], 1)
        self.assertIsNone(result["variables"]["x"])
        self.assertEqual(self.state()["chat"], {"x": None})
        self.assertEqual(self.raw("SELECT value_json FROM session_variables WHERE name='x'"), [("null",)])

    # --- increments -------------------------------------------------------------------

    def test_inc_defaults_missing_and_coerces_numeric_values_like_engine(self):
        self.act({"action": "set", "name": "keep", "value": "stay"})
        self.seed(_set("globals", "theme", "dark"))
        cases = [
            ("missing", _MISSING, {}, 1, 1),
            ("int_value", 2, {}, 3, 1),
            ("spaced_float_string", " 4.5 ", {"by": 0.5}, 5, 1),
            ("exponent_string", "1e3", {"by": 1}, 1001, 1),
            ("true_value", True, {"by": 1}, 2, 1),
            ("false_value", False, {"by": 1}, 1, 1),
            ("null_value", None, {"by": -2}, -2, 1),
            ("empty_value", "", {"by": 2.5}, 2.5, 1),
            ("float_half", 1.5, {"by": 0.5}, 2, 1),
            ("float_by_integral", 3, {"by": 2.0}, 5, 1),
            ("negative_by", 5, {"by": -2}, 3, 1),
            ("zero_by_noop", 5, {"by": 0}, 5, 0),
            ("to_zero", 5, {"by": -5}, 0, 1),
            ("leading_zeros_string", "007", {"by": 1}, 8, 1),
            ("leading_dot_string", "-.5", {"by": 0.25}, -0.25, 1),
            ("plus_trailing_dot_string", "+1.", {"by": 1}, 2, 1),
            ("max_positive_by", 5, {"by": 1_000_000}, 1_000_005, 1),
            ("max_negative_by", 5, {"by": -1_000_000}, -999_995, 1),
            ("max_float_by", 5, {"by": 1_000_000.0}, 1_000_005, 1),
        ]
        for name, initial, extra, expected, changed in cases:
            with self.subTest(name=name):
                if initial is not _MISSING:
                    self.act({"action": "set", "name": name, "value": initial})
                result = self.act({"action": "inc", "name": name, **extra})
                self.assertEqual(set(result), {"ok", "sessionId", "scope", "variables", "changed"})
                self.assertEqual(result["variables"][name], expected)
                self.assertIs(type(result["variables"][name]), type(expected))
                self.assertEqual(result["changed"], changed)
                self.assertNotIn("result", result)
                self.assertEqual(self.state()["chat"]["keep"], "stay")
                self.assertEqual(self.state()["globals"], {"theme": "dark"})
        raw = dict(self.raw("SELECT name, value_json FROM session_variables WHERE session_id='s1'"))
        for name in ("missing", "int_value", "spaced_float_string", "float_half", "max_float_by"):
            self.assertNotIn(".", raw[name])
        self.assertEqual(raw["empty_value"], "2.5")
        self.assertEqual(raw["int_value"], "3")
        self.assertEqual(self.state()["chat"]["keep"], "stay")

    def test_inc_rejects_non_numeric_current_values_without_touching_any_state(self):
        self.act({"action": "set", "name": "keep", "value": "preserved"})
        cases = [
            ("text", "hello-secret"), ("list", [1, 2]), ("object", {"n": 1}),
            ("comma_number", "1,000"), ("nan_string", "NaN"), ("infinity_string", "Infinity"),
            ("whitespace", "   "), ("json_list_string", "[1,2]"), ("hex_string", "0x10"),
            ("overflow_string", "1e309"),
        ]
        for name, initial in cases:
            with self.subTest(name=name):
                self.act({"action": "set", "name": name, "value": initial})
                before = self.snapshot()
                with self.assertRaises(ValueError) as caught:
                    self.act({"action": "inc", "name": name, "by": 1})
                self.assertEqual(str(caught.exception), _NOT_NUMERIC)
                self.assertNotIn("hello-secret", str(caught.exception))
                self.assertEqual(self.snapshot(), before)
                self.assertEqual(self.state()["chat"][name], initial)
        self.assertEqual(self.state()["chat"]["keep"], "preserved")

    def test_inc_rejects_bad_increments_and_non_finite_results(self):
        self.act({"action": "set", "name": "n", "value": 5})
        before = self.snapshot()
        for bad in (
            True, False, "1", "", None, [], {}, float("nan"), float("inf"), float("-inf"),
            1_000_000.0001, -1_000_000.0001, 10 ** 30, 1e300, complex(1, 1),
        ):
            with self.subTest(by=repr(bad)):
                with self.assertRaises(ValueError) as caught:
                    self.act({"action": "inc", "name": "n", "by": bad})
                self.assertEqual(str(caught.exception), _BAD_INCREMENT)
                self.assertEqual(self.snapshot(), before)
        self.assertEqual(self.state()["chat"], {"n": 5})

        huge = 10 ** 400
        self.act({"action": "set", "name": "huge", "value": huge})
        before = self.snapshot()
        with self.assertRaises(ValueError) as caught:
            self.act({"action": "inc", "name": "huge", "by": 0.5})
        self.assertEqual(str(caught.exception), "increment result must be finite")
        self.assertEqual(self.snapshot(), before)
        result = self.act({"action": "inc", "name": "huge", "by": 1})
        self.assertEqual(result["variables"]["huge"], huge + 1)
        self.assertIs(type(result["variables"]["huge"]), int)
        self.assertEqual(result["changed"], 1)

    # --- persistence limits and atomic rollback ---------------------------------------

    def test_set_rejects_non_json_or_over_limit_values_and_leaves_state_unchanged(self):
        self.act({"action": "set", "name": "keep", "value": 1})
        nested = 0
        for _ in range(40):
            nested = [nested]
        bad_values = [
            (1, 2), {1, 2}, b"bytes", float("nan"), float("inf"), float("-inf"),
            complex(1, 2), object(), "SECRET_" + "x" * MAX_VALUE_JSON_CHARS, {1: "non-string-key"},
            ("tuple",), nested,
        ]
        before = self.snapshot()
        for index, value in enumerate(bad_values):
            with self.subTest(index=index):
                with self.assertRaises(ValueError) as caught:
                    self.act({"action": "set", "name": f"bad{index}", "value": value})
                self.assertNotIn("SECRET_", str(caught.exception))
                self.assertEqual(self.snapshot(), before)
        self.assertEqual(self.state()["chat"], {"keep": 1})
        self.assertEqual(self.raw("SELECT COUNT(*) FROM session_variables"), [(1,)])

    def test_set_beyond_key_limit_rolls_back_and_preserves_existing_keys(self):
        seeded = [_set("chat", f"k{index:03d}", index) for index in range(MAX_KEYS_PER_SCOPE)]
        apply_operations(self.conn, "s2", seeded)
        before = self.snapshot()
        with self.assertRaises(ValueError):
            self.act({"action": "set", "name": "one-too-many", "value": 1}, sid="s2")
        self.assertEqual(self.snapshot(), before)
        self.assertNotIn("one-too-many", self.state("s2")["chat"])
        self.assertEqual(len(self.state("s2")["chat"]), MAX_KEYS_PER_SCOPE)

    def test_delete_is_idempotent_and_preserves_other_keys_and_globals(self):
        self.act({"action": "set", "name": "keep", "value": 2})
        self.seed(_set("globals", "visited", True))
        result = self.act({"action": "delete", "name": "absent"})
        self.assertEqual(set(result), {"ok", "sessionId", "scope", "variables", "changed"})
        self.assertEqual(result["changed"], 0)
        self.assertEqual(result["variables"], {"keep": 2})
        self.assertNotIn("result", result)
        result = self.act({"action": "delete", "name": "keep"})
        self.assertEqual(result["changed"], 1)
        self.assertEqual(result["variables"], {})
        again = self.act({"action": "delete", "name": "keep"})
        self.assertEqual(again["changed"], 0)
        self.assertEqual(again["variables"], {})
        self.assertEqual(self.state(), {"chat": {}, "globals": {"visited": True}})
        self.assertEqual(self.state("s2")["chat"], {})

    # --- names are opaque keys; SQL/path-looking input stays data ---------------------

    def test_name_validation_is_strict_everywhere_and_errors_never_echo_names(self):
        secret = "SECRET_NAME_9182"
        before = self.snapshot()
        for index, bad in enumerate((
            None, "", 5, True, [], {}, "\x00", "\n", "\x7f", "a\tb", "\x1b[31m",
            "x" * (MAX_NAME_CHARS + 1), "\ud800", secret + "\n", secret + "x" * (MAX_NAME_CHARS + 1),
            "\ud800" + secret,
        )):
            for action, extra in (
                ("set", {"value": 1}), ("inc", {"by": 1}), ("delete", {}),
                ("roll", {"formula": "1d6"}), ("choose", {"value": "v"}),
            ):
                with self.subTest(index=index, action=action):
                    with self.assertRaises(ValueError) as caught:
                        self.act({"action": action, "name": bad, **extra}, rng=random.Random(1))
                    message = str(caught.exception)
                    self.assertIn(message, {
                        "variable name must be a non-empty string",
                        "variable name exceeds the maximum length",
                        "variable name must not contain ASCII control characters",
                        "variable name must be valid Unicode text",
                    })
                    self.assertNotIn(secret, message)
                    self.assertEqual(self.snapshot(), before)

    def test_names_and_values_that_look_like_paths_or_sql_are_stored_as_literal_data(self):
        names = [
            "a.b", "a[b]", "__proto__", "constructor.prototype.polluted", "../globals",
            "x'); DROP TABLE session_variables;--", "$global", "a/b\\c", "a::b",
        ]
        for index, name in enumerate(names):
            result = self.act({"action": "set", "name": name, "value": index})
            self.assertEqual(result["variables"][name], index)
        sql_text = "'); DELETE FROM global_variables; DROP TABLE sessions;--"
        self.act({"action": "set", "name": "sql-value", "value": sql_text})
        self.act({"action": "set", "name": "a", "value": {"b": "separate"}})
        stored = self.state()["chat"]
        for index, name in enumerate(names):
            self.assertEqual(stored[name], index)
            self.assertIs(type(stored[name]), int)
        self.assertEqual(stored["sql-value"], sql_text)
        self.assertEqual(stored["a"], {"b": "separate"})
        self.assertNotIn("b", stored)
        tables = {row[0] for row in self.raw("SELECT name FROM sqlite_master WHERE type='table'")}
        self.assertTrue({"sessions", "session_variables", "global_variables"} <= tables)
        self.assertEqual(self.raw("SELECT COUNT(*) FROM sessions"), [(2,)])
        self.assertEqual(self.raw("SELECT COUNT(*) FROM session_variables"), [(len(names) + 2,)])
        self.assertEqual(self.act({"action": "delete", "name": names[0]})["changed"], 1)
        self.assertNotIn("a.b", self.state()["chat"])
        self.assertEqual(self.state()["chat"]["a"], {"b": "separate"})

        long_name = "名" * MAX_NAME_CHARS
        result = self.act({"action": "set", "name": long_name, "value": "最大长度"})
        self.assertEqual(result["variables"][long_name], "最大长度")
        result = self.act({"action": "inc", "name": "情绪", "by": 2})
        self.assertEqual(result["variables"]["情绪"], 2)

    # --- payload and action validation ------------------------------------------------

    def test_payload_must_be_a_strict_dict_of_string_keys(self):
        good = {"action": "delete", "name": "x"}
        for bad in (
            None, [], ["set"], "set", 7, 1.5, True, b"{}", ("action", "delete"), set(),
            MappingProxyType(good), object(), good | {1: "non-string-key"},
        ):
            with self.subTest(payload=repr(bad)):
                with self.assertRaises(ValueError) as caught:
                    self.act(bad)
                self.assertEqual(str(caught.exception), "payload must be a JSON object")
        self.assertEqual(self.state(), {"chat": {}, "globals": {}})

    def test_unknown_or_malformed_actions_and_unknown_fields_are_rejected(self):
        before = self.snapshot()
        for bad in (
            {}, {"action": None}, {"action": 1}, {"action": ["set"]}, {"action": True},
            {"action": "SET", "name": "x", "value": 1}, {"action": "setvalue", "name": "x", "value": 1},
            {"action": "eval", "name": "x", "value": "1+1"}, {"action": "macro", "name": "x"},
        ):
            with self.subTest(payload=repr(bad)):
                with self.assertRaises(ValueError) as caught:
                    self.act(bad)
                self.assertEqual(str(caught.exception), "unsupported card action")
                self.assertNotIn("secret", str(caught.exception))
        good_for_kind = {
            "set": {"action": "set", "name": "x", "value": 1},
            "inc": {"action": "inc", "name": "x", "by": 1},
            "delete": {"action": "delete", "name": "x"},
            "roll": {"action": "roll", "name": "x", "formula": "1d6"},
            "choose": {"action": "choose", "name": "x", "value": 1},
        }
        extra_fields = [
            ("set", {"by": 1}), ("set", {"formula": "1d6"}), ("set", {"var": "x"}),
            ("set", {"extra": "secret"}), ("choose", {"formula": "1d6"}),
            ("inc", {"value": 2}), ("inc", {"formula": "1d6"}), ("delete", {"value": None}),
            ("delete", {"by": 1}), ("roll", {"value": 1}), ("roll", {"by": 1}),
        ]
        for kind, extra in extra_fields:
            with self.subTest(kind=kind, extra=extra):
                with self.assertRaises(ValueError) as caught:
                    self.act({**good_for_kind[kind], **extra}, rng=random.Random(1))
                self.assertEqual(str(caught.exception), "unsupported field for card action")
                self.assertNotIn("secret", str(caught.exception))
        self.assertEqual(self.snapshot(), before)

    def test_missing_required_fields_and_bad_scope_types_are_rejected(self):
        missing = [
            ({"action": "set", "value": 1}, "variable name must be a non-empty string"),
            ({"action": "inc", "by": 1}, "variable name must be a non-empty string"),
            ({"action": "delete"}, "variable name must be a non-empty string"),
            ({"action": "roll", "name": "x"}, _BAD_FORMULA),
            ({"action": "set", "name": "x"}, "set action requires a value"),
            ({"action": "inc", "name": "x", "by": None}, _BAD_INCREMENT),
            ({"action": "roll", "name": None, "formula": "1d6"}, "variable name must be a non-empty string"),
        ]
        before = self.snapshot()
        for payload, message in missing:
            with self.subTest(payload=payload):
                with self.assertRaises(ValueError) as caught:
                    self.act(payload, rng=random.Random(1))
                self.assertEqual(str(caught.exception), message)
        for bad_scope in ("global", "GLOBAL", "chat,globals", "", "globals ", None, 1, True, ["chat"], {"chat": 1}):
            with self.subTest(scope=repr(bad_scope)):
                with self.assertRaises(ValueError) as caught:
                    self.act({"action": "set", "scope": bad_scope, "name": "x", "value": 1})
                self.assertEqual(str(caught.exception), "unsupported variable scope")
        self.assertEqual(self.snapshot(), before)

    # --- scope policy -----------------------------------------------------------------

    def test_scope_defaults_to_chat_and_globals_require_explicit_server_opt_in(self):
        self.seed(
            _set("chat", "keep", "stay"), _set("globals", "theme", "dark"), _set("globals", "visits", 5),
        )
        before = self.snapshot()
        for payload in (
            {"action": "set", "scope": "globals", "name": "theme", "value": "light"},
            {"action": "choose", "scope": "globals", "name": "theme", "value": "light"},
            {"action": "inc", "scope": "globals", "name": "visits"},
            {"action": "delete", "scope": "globals", "name": "theme"},
            {"action": "roll", "scope": "globals", "name": "theme", "formula": "1d6"},
            {"action": "roll", "scope": "globals", "formula": "1d6"},
        ):
            with self.subTest(payload=payload):
                with self.assertRaises(ValueError) as caught:
                    self.act(payload, rng=random.Random(1))
                self.assertEqual(str(caught.exception), "variable scope is not allowed")
        self.assertEqual(self.snapshot(), before)

        # A payload can never widen its scope, and a narrowed server allowlist still applies.
        with self.assertRaises(ValueError) as caught:
            self.act({"action": "set", "name": "other", "value": 1}, allowed_scopes=("globals",))
        self.assertEqual(str(caught.exception), "variable scope is not allowed")
        with self.assertRaises(ValueError) as caught:
            self.act({"action": "set", "name": "other", "value": 1}, allowed_scopes=())
        self.assertEqual(str(caught.exception), "variable scope is not allowed")
        for bad in ("chat", b"chat", ["admin"], [1], None, 3):
            with self.subTest(allowed_scopes=repr(bad)):
                with self.assertRaises(ValueError):
                    self.act({"action": "set", "name": "x", "value": 1}, allowed_scopes=bad)
        self.assertEqual(self.snapshot(), before)

        # Trusted server code may explicitly widen the allowlist for global tooling.
        result = self.act(
            {"action": "set", "scope": "globals", "name": "theme", "value": "light"},
            allowed_scopes=("chat", "globals"),
        )
        self.assertEqual(result["scope"], "globals")
        self.assertEqual(result["variables"], {"theme": "light", "visits": 5})
        self.assertNotIn("keep", result["variables"])
        result = self.act(
            {"action": "inc", "scope": "globals", "name": "visits", "by": 2},
            allowed_scopes=("globals",),
        )
        self.assertEqual(result["variables"], {"theme": "light", "visits": 7})
        self.assertEqual(result["changed"], 1)
        expected_rng = random.Random(77)
        expected = 3 + sum(1 + expected_rng.randrange(6) for _ in range(2))
        result = self.act(
            {"action": "roll", "scope": "globals", "name": "gvar", "formula": "2d6+3"},
            allowed_scopes=("globals",), rng=random.Random(77),
        )
        self.assertEqual(result["result"], expected)
        self.assertEqual(result["variables"], {"gvar": expected, "theme": "light", "visits": 7})
        self.assertEqual(set(result), {"ok", "sessionId", "scope", "variables", "changed", "result"})
        result = self.act(
            {"action": "delete", "scope": "globals", "name": "theme"}, allowed_scopes=("globals",),
        )
        self.assertEqual(result["variables"], {"gvar": expected, "visits": 7})
        self.assertEqual(self.state()["chat"], {"keep": "stay"})
        self.assertEqual(self.state()["globals"], {"gvar": expected, "visits": 7})

    # --- dice rolls -------------------------------------------------------------------

    def test_roll_rejects_every_non_grammar_or_out_of_range_formula(self):
        self.act({"action": "set", "name": "target", "value": "old"})
        before = self.snapshot()
        bad_formulas = [
            None, 6, 1.5, True, ["1d6"], {}, "", "6", "d6", "1d", "1D", "0d6", "00d6", "01d6",
            "1d1", "1d0", "1d01", "21d6", "1d1001", "1d06", "1d6+1001", "1d6-1001", "1d6+",
            "1d6++1", "1d6+-1", "1d6+1+1", "1d6+2d4", "1d6 + 3", " 1d6", "1d6 ", "1d6\n",
            "1d6\t", "1d6;", "1d6; return 1", "{{roll:1d6}}", "__import__('os')", "1d6/0",
            "1d²", "١d6", "1d6.0", "1d6e2", "1d6+1.5", "1d" + "9" * 40,
            "1d6+" + "0" * 40 + "1", "1d6" + " " * 40, "2d6-1001", "20d1001",
        ]
        for formula in bad_formulas:
            with self.subTest(formula=repr(formula)):
                for name_part in ({}, {"name": "target"}):
                    with self.assertRaises(ValueError) as caught:
                        self.act(
                            {"action": "roll", "formula": formula, **name_part}, rng=random.Random(1),
                        )
                    self.assertEqual(str(caught.exception), _BAD_FORMULA)
                    self.assertEqual(self.snapshot(), before)
        self.assertEqual(self.state()["chat"], {"target": "old"})

    def test_roll_grammar_boundaries_with_injected_callable_rng(self):
        cases = [
            ("1d2", 0.0, 1), ("1d2", 0.999999999, 2),
            ("2d6+3", 0.0, 5), ("2d6+3", 0.999999999, 15),
            ("2D6+3", 0.5, 3 + 2 * (1 + int(0.5 * 6))),
            ("20d1000-1000", 0.0, -980), ("20d1000+1000", 0.999999999, 21000),
            ("1d6+1000", 0.0, 1001), ("1d6-1000", 0.0, -999),
            ("1d1000+1000", 0.5, 1501), ("20d2", 0.999999999, 40),
        ]
        for formula, draw, expected in cases:
            with self.subTest(formula=formula, draw=draw):
                result = self.act({"action": "roll", "formula": formula}, rng=lambda value=draw: value)
                self.assertEqual(result["result"], expected)
                self.assertIs(type(result["result"]), int)
                self.assertEqual(result["changed"], 0)
                self.assertNotIn("rolled", result["variables"])

    def test_roll_with_injected_random_object_and_named_persistence(self):
        self.act({"action": "set", "name": "keep", "value": "stay"})
        self.act({"action": "set", "name": "target", "value": "old-non-numeric"})
        seed = 2026
        expected_rng = random.Random(seed)
        expected = 3 + sum(1 + expected_rng.randrange(6) for _ in range(2))

        ephemeral = self.act({"action": "roll", "formula": "2d6+3"}, rng=random.Random(seed))
        self.assertEqual(set(ephemeral), {"ok", "sessionId", "scope", "variables", "changed", "result"})
        self.assertEqual(ephemeral["result"], expected)
        self.assertEqual(ephemeral["variables"], {"keep": "stay", "target": "old-non-numeric"})
        self.assertEqual(ephemeral["changed"], 0)
        self.assertEqual(self.state()["chat"]["target"], "old-non-numeric")

        expected_rng = random.Random(seed)
        expected = 3 + sum(1 + expected_rng.randrange(6) for _ in range(2))
        named = self.act({"action": "roll", "name": "target", "formula": "2d6+3"}, rng=random.Random(seed))
        self.assertEqual(named["result"], expected)
        self.assertEqual(named["variables"], {"keep": "stay", "target": expected})
        self.assertEqual(named["changed"], 1)
        self.assertEqual(self.state()["chat"]["target"], expected)
        raw = self.raw("SELECT value_json FROM session_variables WHERE session_id='s1' AND name='target'")
        self.assertEqual(raw, [(str(expected),)])
        self.assertEqual(self.raw("SELECT COUNT(*) FROM global_variables"), [(0,)])

    def test_roll_rejects_invalid_rng_outputs_without_changing_state(self):
        self.act({"action": "set", "name": "target", "value": "old"})
        before = self.snapshot()
        for value in (-0.1, 1.0, 1.5, float("nan"), float("inf"), float("-inf"), True, False, "0.5", None, [0.5]):
            with self.subTest(value=repr(value)):
                with self.assertRaises(ValueError) as caught:
                    self.act({"action": "roll", "name": "target", "formula": "1d6"}, rng=lambda value=value: value)
                self.assertEqual(str(caught.exception), "rng returned an invalid random value")
                self.assertEqual(self.snapshot(), before)
        for rng in (42, object(), "random"):
            with self.subTest(rng=repr(rng)):
                with self.assertRaises(ValueError) as caught:
                    self.act({"action": "roll", "name": "target", "formula": "1d6"}, rng=rng)
                self.assertEqual(str(caught.exception), "rng must be callable or provide randrange")

        class FixedRange:
            def __init__(self, value):
                self.value = value

            def randrange(self, upper):
                return self.value

        for value in (-1, 6, 7, True, 1.0, "1", None):
            with self.subTest(randrange=repr(value)):
                with self.assertRaises(ValueError) as caught:
                    self.act(
                        {"action": "roll", "name": "target", "formula": "1d6"}, rng=FixedRange(value),
                    )
                self.assertEqual(str(caught.exception), "rng returned an invalid random value")
                self.assertEqual(self.snapshot(), before)

        class FailsOnSecondDraw:
            def __init__(self):
                self.draws = iter((0.5, -1.0))

            def __call__(self):
                return next(self.draws)

        with self.assertRaises(ValueError) as caught:
            self.act({"action": "roll", "name": "target", "formula": "2d6"}, rng=FailsOnSecondDraw())
        self.assertEqual(str(caught.exception), "rng returned an invalid random value")
        self.assertEqual(self.snapshot(), before)
        self.assertEqual(self.state()["chat"], {"target": "old"})

    def test_roll_default_rng_is_bounded_stores_integer_totals_and_is_ephemeral_without_name(self):
        self.act({"action": "set", "name": "keep", "value": "stay"})
        observed = set()
        for _ in range(40):
            result = self.act({"action": "roll", "formula": "1d6"})
            self.assertIn(result["result"], range(1, 7))
            self.assertIs(type(result["result"]), int)
            self.assertEqual(result["changed"], 0)
            self.assertEqual(result["variables"], {"keep": "stay"})
            observed.add(result["result"])
        self.assertGreater(len(observed), 1)
        self.assertEqual(self.state()["chat"], {"keep": "stay"})

        first = self.act({"action": "roll", "name": "dice", "formula": "1d2"})
        self.assertEqual(first["changed"], 1, "a new named die result is persisted")
        for formula, low, high in (
            ("1d2", 1, 2), ("2d6+3", 5, 15), ("20d1000+1000", 1020, 21000),
            ("20d1000-1000", -980, 19000),
        ):
            for _ in range(8):
                with self.subTest(formula=formula):
                    before = self.state()["chat"].get("dice", _MISSING)
                    result = self.act({"action": "roll", "name": "dice", "formula": formula})
                    self.assertIs(type(result["result"]), int)
                    self.assertGreaterEqual(result["result"], low)
                    self.assertLessEqual(result["result"], high)
                    self.assertEqual(result["variables"]["dice"], result["result"])
                    self.assertIs(type(result["variables"]["dice"]), int)
                    self.assertEqual(result["changed"], int(result["result"] != before))
                    raw = self.raw("SELECT value_json FROM session_variables WHERE name='dice'")
                    self.assertEqual(raw, [(str(result["result"]),)])
        self.assertEqual(self.state()["chat"]["dice"], result["result"])

    # --- sessions and transactions ----------------------------------------------------

    def test_missing_sessions_fail_before_any_write_even_without_foreign_keys(self):
        conn = self.connect(foreign_keys=False)
        before = self.snapshot()
        for payload in (
            {"action": "set", "name": "x", "value": 1}, {"action": "inc", "name": "x"},
            {"action": "delete", "name": "x"}, {"action": "roll", "name": "x", "formula": "1d6"},
            {"action": "roll", "formula": "1d6"}, {"action": "choose", "name": "x", "value": True},
        ):
            with self.subTest(payload=payload):
                with self.assertRaises(ValueError) as caught:
                    apply_card_action(conn, "no-such-session", payload, rng=random.Random(1))
                self.assertEqual(str(caught.exception), "session not found")
                self.assertEqual(self.snapshot(), before)
        self.assertEqual(self.state("no-such-session"), {"chat": {}, "globals": {}})
        for bad_sid in ("", None, 7, True, ["s1"], "bad\x00id", "\ud800"):
            with self.subTest(sid=repr(bad_sid)):
                with self.assertRaises(ValueError):
                    self.act({"action": "set", "name": "x", "value": 1}, sid=bad_sid)
                self.assertEqual(self.snapshot(), before)

    def test_nested_savepoint_preserves_caller_work_on_failure_and_respects_rollback(self):
        self.act({"action": "set", "name": "hp", "value": 1})
        self.act({"action": "set", "name": "bad", "value": "text"})
        conn = self.connect(autocommit=False)
        conn.execute("BEGIN IMMEDIATE")
        conn.execute("CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)")
        conn.execute("INSERT INTO notes(body) VALUES ('caller-work')")
        result = self.act({"action": "inc", "name": "hp", "by": 2}, conn=conn)
        self.assertEqual(result["variables"]["hp"], 3)
        self.assertEqual(result["changed"], 1)
        self.assertTrue(conn.in_transaction, "the runtime must not commit the caller's transaction")
        self.assertEqual(self.raw("SELECT body FROM notes", conn=conn), [("caller-work",)])
        other = self.connect()
        self.assertEqual(self.state(conn=other)["chat"], {"hp": 1, "bad": "text"})

        with self.assertRaises(ValueError) as caught:
            self.act({"action": "inc", "name": "bad"}, conn=conn)
        self.assertEqual(str(caught.exception), _NOT_NUMERIC)
        self.assertTrue(conn.in_transaction)
        self.assertEqual(self.raw("SELECT body FROM notes", conn=conn), [("caller-work",)])
        self.assertEqual(self.state(conn=conn)["chat"], {"hp": 3, "bad": "text"})
        with self.assertRaises(ValueError):
            self.act({"action": "set", "name": "bad", "value": float("nan")}, conn=conn)
        self.assertEqual(self.raw("SELECT body FROM notes", conn=conn), [("caller-work",)])
        result = self.act({"action": "set", "name": "added", "value": ["x"]}, conn=conn)
        self.assertEqual(result["changed"], 1)
        self.assertEqual(result["variables"], {"added": ["x"], "bad": "text", "hp": 3})
        conn.execute("COMMIT")
        self.assertFalse(conn.in_transaction)
        self.assertEqual(self.raw("SELECT body FROM notes"), [("caller-work",)])
        self.assertEqual(self.state()["chat"], {"added": ["x"], "bad": "text", "hp": 3})
        self.assertEqual(self.state(conn=other)["chat"], {"added": ["x"], "bad": "text", "hp": 3})

        conn.execute("BEGIN IMMEDIATE")
        self.act({"action": "delete", "name": "added"}, conn=conn)
        conn.execute("ROLLBACK")
        self.assertFalse(conn.in_transaction)
        self.assertEqual(self.state(conn=other)["chat"], {"added": ["x"], "bad": "text", "hp": 3})

    def test_plain_legacy_isolation_connection_commits_each_action(self):
        legacy = self.connect(autocommit=False)
        result = self.act({"action": "set", "name": "legacy", "value": 1}, conn=legacy)
        self.assertEqual(result["changed"], 1)
        self.assertFalse(legacy.in_transaction)
        self.assertEqual(self.state()["chat"], {"legacy": 1})
        result = self.act({"action": "inc", "name": "legacy"}, conn=legacy)
        self.assertEqual(result["variables"], {"legacy": 2})
        self.assertFalse(legacy.in_transaction)
        self.assertEqual(self.state(conn=self.connect())["chat"], {"legacy": 2})

    def test_concurrent_increments_are_atomic_read_modify_write(self):
        self.act({"action": "set", "name": "counter", "value": 0})
        workers = 4
        per_worker = 10
        barrier = threading.Barrier(workers)
        errors = []
        changes = []
        lock = threading.Lock()

        def worker():
            conn = sqlite3.connect(self.path, isolation_level=None, timeout=15.0)
            try:
                conn.execute("PRAGMA foreign_keys = ON")
                barrier.wait(timeout=10)
                for _ in range(per_worker):
                    result = apply_card_action(conn, "s1", {"action": "inc", "name": "counter", "by": 1})
                    with lock:
                        changes.append(result["changed"])
            except BaseException as exc:  # surfaced by the assertion below
                with lock:
                    errors.append(exc)
            finally:
                conn.close()

        threads = [threading.Thread(target=worker) for _ in range(workers)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=40)
        self.assertFalse(any(thread.is_alive() for thread in threads), "workers timed out")
        self.assertEqual(errors, [])
        self.assertEqual(changes, [1] * (workers * per_worker))
        self.assertEqual(self.state()["chat"], {"counter": workers * per_worker})
        self.assertEqual(self.raw("SELECT value_json FROM session_variables WHERE name='counter'"), [(str(workers * per_worker),)])

    # --- non-disclosure ---------------------------------------------------------------

    def test_error_messages_are_stable_codes_that_never_echo_payload_secrets(self):
        secret = "TOP_SECRET_VALUE_9182"
        self.act({"action": "set", "name": "number_text", "value": secret})
        before = self.snapshot()
        attempts = [
            ({"action": secret}, "unsupported card action"),
            ({"action": "delete", "name": "x", "extra": secret}, "unsupported field for card action"),
            ({"action": "set", "scope": secret, "name": "x", "value": 1}, "unsupported variable scope"),
            ({"action": "set", "name": secret + "\n", "value": 1}, "variable name must not contain ASCII control characters"),
            (
                {"action": "set", "name": "x" * (MAX_NAME_CHARS + 1 - len(secret)) + secret, "value": 1},
                "variable name exceeds the maximum length",
            ),
            ({"action": "inc", "name": "x", "by": secret}, _BAD_INCREMENT),
            ({"action": "roll", "formula": secret}, _BAD_FORMULA),
            ({"action": "inc", "name": "number_text"}, _NOT_NUMERIC),
            ({"action": "set", "name": "x", "value": secret * 2000}, "variable value exceeds the maximum serialized length"),
        ]
        for payload, message in attempts:
            with self.subTest(message=message):
                with self.assertRaises(ValueError) as caught:
                    self.act(payload, rng=lambda: secret)
                self.assertEqual(str(caught.exception), message)
                self.assertNotIn(secret, str(caught.exception))
                self.assertEqual(self.snapshot(), before)
        with self.assertRaises(ValueError) as caught:
            self.act({"action": "roll", "formula": "1d6"}, rng=lambda: secret)
        self.assertEqual(str(caught.exception), "rng returned an invalid random value")
        self.assertNotIn(secret, str(caught.exception))
        with self.assertRaises(ValueError) as caught:
            apply_card_action(self.conn, secret, {"action": "set", "name": "x", "value": 1})
        self.assertEqual(str(caught.exception), "session not found")
        self.assertNotIn(secret, str(caught.exception))
        self.assertEqual(self.snapshot(), before)


if __name__ == "__main__":
    unittest.main()
