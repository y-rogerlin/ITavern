"""Regression for audit F1: stage receives an explicit narrow host facade, not core Repo."""
from __future__ import annotations

import ast
import pathlib
import unittest
from types import SimpleNamespace

from backend.stage_host import StageHost

ROOT = pathlib.Path(__file__).resolve().parent.parent
ALLOWED = {
    "get_config", "ensure_config_for", "list_providers", "get_character", "update_character",
    "list_books", "get_book", "get_preset", "get_settings", "save_settings", "reset_all",
}


class StageHostBoundaryTests(unittest.TestCase):
    def test_stage_source_uses_only_declared_host_operations(self):
        found: set[str] = set()
        for path in (ROOT / "plugins" / "stage" / "backend" / "stage").glob("*.py"):
            tree = ast.parse(path.read_text(encoding="utf-8"))
            for node in ast.walk(tree):
                if isinstance(node, ast.Attribute) and isinstance(node.value, ast.Attribute):
                    owner = node.value
                    if isinstance(owner.value, ast.Name) and owner.value.id == "self" and owner.attr == "repo":
                        found.add(node.attr)
        self.assertTrue(found, "stage runtime must consume the host facade")
        self.assertEqual(found - ALLOWED, set(), "stage reached outside its declared host boundary")

    def test_facade_exposes_only_its_declared_operations(self):
        calls: list[tuple] = []

        def method(name):
            def call(*args):
                calls.append((name, *args))
                return {"ok": name}
            return call

        backing = SimpleNamespace(db_path="/tmp/core.db", **{name: method(name) for name in ALLOWED})
        facade = StageHost(backing)
        self.assertEqual(facade.db_path, "/tmp/core.db")
        self.assertEqual(facade.get_character("c1"), {"ok": "get_character"})
        self.assertEqual(facade.ensure_config_for("p", "s"), {"ok": "ensure_config_for"})
        self.assertEqual(calls[0], ("get_character", "c1"))
        for hidden in ("_records", "export_state", "reset_password", "drop_all"):
            self.assertFalse(hasattr(facade, hidden), hidden)
        self.assertEqual(set(ALLOWED), {name for name in dir(StageHost) if not name.startswith("_")} - {"db_path"})


if __name__ == "__main__":
    unittest.main()
