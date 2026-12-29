"""Macro side-effect persistence through real build_context turns."""
from __future__ import annotations

import shutil
import tempfile
import unittest
from pathlib import Path

from backend import card_macro_state as state
from backend.database.repo import Repo


class MacroRuntimeVariablesTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="itavern-macro-runtime-")
        self.repo = Repo(Path(self.tmp) / "data")
        self.repo.init()
        self.repo.save_settings({"persona": {"name": "Mira", "description": "Cartographer"}})
        self.char = self.repo.create_character({
            "name": "Aster", "description": "SCORE={{getvar::score}} WHO={{personaName}}",
            "firstMes": "Hello", "personality": "", "scenario": "", "mesExample": "",
        })
        self.preset = self.repo.create_preset({
            "name": "Macro Runtime", "mode": "Chat Completion",
            "params": {"context": 4096, "max_tokens": 128},
            "prompts": [
                {"name": "Main", "role": "system", "enabled": True, "content": "MAIN {{char}} SCORE={{getvar::score}}"},
                {"name": "Character", "role": "—", "enabled": True, "marker": True, "special": True, "identifier": "charDescription", "content": ""},
                {"name": "Chat", "role": "—", "enabled": True, "marker": True, "special": True, "identifier": "chatHistory", "position": "历史", "content": ""},
            ],
            "isDefault": True,
        })
        self.book = self.repo.create_book({"name": "Macro triggers", "linkedCharId": self.char["id"], "entries": [
            {"title": "Set score", "keys": ["TRIGGER_SET"], "content": "{{setvar::score::7}}", "enabled": True},
        ]})
        self.sid = self.repo.create_session({"charId": self.char["id"], "presetId": self.preset["id"]})["id"]
        self.trigger = self.repo.create_message(self.sid, {"role": "user", "content": "TRIGGER_SET"})["id"]

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_first_turn_executes_worldbook_set_and_persists_typed_value(self):
        ctx = self.repo.build_context(self.sid)
        report = ctx["compat"]["macro"]
        self.assertTrue(report["persisted"])
        self.assertGreaterEqual(report["operations"], 1)
        self.assertIsNone(report["error"])
        with self.repo.db() as conn:
            maps = state.load_variables(conn, self.sid)
        self.assertEqual(maps["chat"]["score"], "7")
        self.assertEqual(maps["globals"], {})

    def test_second_turn_reads_persisted_value_after_setter_trigger_excluded(self):
        self.repo.build_context(self.sid)
        self.repo.create_message(self.sid, {"role": "user", "content": "NEXT {{getvar::score}}"})
        ctx = self.repo.build_context(self.sid, exclude_message_id=self.trigger)
        sent = "\n".join(m["content"] for m in ctx["messages"])
        self.assertIn("SCORE=7", sent)
        self.assertIn("WHO=Mira", sent)
        # History is not macro-rendered on the way to the model; only the setter is omitted here.
        self.assertIn("NEXT {{getvar::score}}", sent)

    def test_operations_apply_in_order_and_delete(self):
        entry = self.repo.create_entry(self.book["id"], {"title": "Order", "keys": ["TRIGGER_ORDER"], "content": "{{setvar::score::8}}{{incvar::score}}{{setvar::note::hello}}", "enabled": True})
        self.assertIsNotNone(entry)
        self.repo.create_message(self.sid, {"role": "user", "content": "TRIGGER_ORDER"})
        self.repo.build_context(self.sid)
        with self.repo.db() as conn:
            self.assertEqual(state.load_variables(conn, self.sid)["chat"], {"score": 9, "note": "hello"})
        other = self.repo.create_session({"charId": self.char["id"], "presetId": self.preset["id"]})["id"]
        with self.repo.db() as conn:
            state.apply_operations(conn, other, [{"op": "set", "scope": "chat", "name": "score", "value": 9}, {"op": "set", "scope": "chat", "name": "note", "value": "hello"}])
        self.repo.create_entry(self.book["id"], {"title": "Delete", "keys": ["TRIGGER_DEL"], "content": "{{deletevar::note}}", "enabled": True})
        self.repo.create_message(other, {"role": "user", "content": "TRIGGER_DEL"})
        ctx = self.repo.build_context(other)
        self.assertTrue(ctx["compat"]["macro"]["persisted"])
        with self.repo.db() as conn:
            self.assertEqual(state.load_variables(conn, other)["chat"], {"score": 9})

    def test_sessions_are_isolated_and_raw_messages_not_mutated(self):
        self.repo.build_context(self.sid)
        other = self.repo.create_session({"charId": None})["id"]
        self.repo.create_message(other, {"role": "user", "content": "HELLO"})
        other_ctx = self.repo.build_context(other)
        self.assertNotIn("SCORE=7", "\n".join(m["content"] for m in other_ctx["messages"]))
        with self.repo.db() as conn:
            self.assertEqual(state.load_variables(conn, other)["chat"], {})
            raw = conn.execute("SELECT candidates_json FROM messages WHERE session_id=? ORDER BY sequence LIMIT 1", (self.sid,)).fetchone()[0]
        self.assertIn("TRIGGER_SET", raw)

    def test_no_operations_does_not_claim_persistence(self):
        sid = self.repo.create_session({"charId": None})["id"]
        self.repo.create_message(sid, {"role": "user", "content": "plain"})
        report = self.repo.build_context(sid)["compat"]["macro"]
        self.assertEqual(report["operations"], 0)
        self.assertFalse(report["persisted"])
        self.assertIsNone(report["error"])


if __name__ == "__main__":
    unittest.main()
