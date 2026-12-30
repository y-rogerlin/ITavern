"""Regression: regex GET/schema checks must not race DDL or block on readers."""
from __future__ import annotations

import sqlite3
import tempfile
import threading
import unittest
from pathlib import Path

from backend import card_regex_store as store
from backend.database.connection import connect, init_db


class RegexSchemaConcurrencyTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db = Path(self.tmp.name) / "x.db"
        init_db(self.db)
        c = connect(self.db)
        c.execute("INSERT INTO characters(id,name,created_at,updated_at) VALUES('ch1','甲','now','now')")
        c.close()

    def tearDown(self):
        self.tmp.cleanup()

    def _run_threads(self, count, fn):
        barrier = threading.Barrier(count)
        errors = []
        lock = threading.Lock()

        def worker(i):
            try:
                barrier.wait(3)
                fn(i)
            except BaseException as exc:
                with lock:
                    errors.append(repr(exc))

        threads = [threading.Thread(target=worker, args=(i,)) for i in range(count)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(20)
            self.assertFalse(t.is_alive(), "worker deadlocked")
        self.assertEqual(errors, [])

    def test_parallel_first_reads_do_not_race_trigger_migration(self):
        def read(i):
            c = connect(self.db)
            try:
                self.assertEqual(store.list_rules(c, "ch1"), [])
                self.assertFalse(store.get_trust(c, "ch1")["trusted"])
            finally:
                c.close()

        for _ in range(8):
            self._run_threads(20, read)

    def test_current_schema_read_does_not_write_or_take_writer_lock(self):
        c = connect(self.db)
        store.ensure_schema(c)
        c.close()
        reader = connect(self.db)
        reader.execute("BEGIN")
        reader.execute("SELECT COUNT(*) FROM characters").fetchone()
        writer = connect(self.db)
        writer.execute("BEGIN IMMEDIATE")
        # A current GET must not attempt DROP/CREATE while another connection writes.
        self.assertEqual(store.list_rules(reader, "ch1"), [])
        writer.execute("ROLLBACK")
        reader.execute("ROLLBACK")
        reader.close()
        writer.close()

    def test_parallel_trust_writes_and_reads_keep_triggers(self):
        c = connect(self.db)
        store.import_character_regexes(c, "ch1", [{"name": "r", "find_regex": "a", "replace_string": "b", "placement": [2]}])
        c.close()

        def work(i):
            c = connect(self.db)
            try:
                if i % 4 == 0:
                    store.set_trust(c, "ch1", True)
                elif i % 4 == 1:
                    store.set_trust(c, "ch1", False)
                else:
                    store.list_rules(c, "ch1", mask=True)
            finally:
                c.close()

        self._run_threads(16, work)
        c = connect(self.db)
        names = {r[0] for r in c.execute("SELECT name FROM sqlite_master WHERE type='trigger'")}
        self.assertTrue(set(store._TRIGGER_NAMES) <= names)
        self.assertTrue(store._schema_is_current(c))
        c.close()

    def test_old_update_trigger_is_upgraded_once(self):
        c = connect(self.db)
        store.ensure_schema(c)
        old = store._AU_TRIGGER.replace("source, substitute_regex", "source")
        c.execute("DROP TRIGGER trg_character_regex_scripts_au_revoke_trust")
        c.execute(old)
        self.assertFalse(store._schema_is_current(c))
        c.close()

        def check(i):
            r = connect(self.db)
            try:
                store.ensure_schema(r)
                self.assertTrue(store._schema_is_current(r))
            finally:
                r.close()

        self._run_threads(12, check)


if __name__ == "__main__":
    unittest.main()
