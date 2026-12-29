"""V3 group-only metadata is surfaced read-only without becoming solo swipes."""
import shutil
import tempfile
import unittest
from pathlib import Path

from backend.database.repo import Repo, jdumps


class CardV3FieldTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="itavern-v3-fields-")
        self.repo = Repo(Path(self.tmp) / "data")
        self.repo.init()
        self.char = self.repo.create_character({"name": "Vee", "firstMes": "Hello", "alternateGreetings": ["Solo alt"]})
        raw = {"spec": "chara_card_v3", "spec_version": "3.0", "data": {
            "name": "Vee", "nickname": "V", "group_only_greetings": ["Group only one", "Group only two", 7],
            "extensions": {"talkativeness": "0.75"},
        }}
        with self.repo.db() as conn:
            conn.execute("UPDATE characters SET raw_json=?, extensions_json=? WHERE id=?", (jdumps(raw), jdumps({"talkativeness": "0.75"}), self.char["id"]))
            conn.commit()

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_v3_fields_exposed_and_group_greetings_not_solo(self):
        char = self.repo.get_character(self.char["id"])
        self.assertEqual(char["nickname"], "V")
        self.assertEqual(char["talkativeness"], 0.75)
        self.assertEqual(char["groupOnlyGreetings"], ["Group only one", "Group only two"])
        self.assertEqual(char["alternateGreetings"], ["Solo alt"])

    def test_group_greetings_not_written_into_first_message_or_alternates(self):
        sid = self.repo.create_session({"charId": self.char["id"]})["id"]
        with self.repo.db() as conn:
            row = conn.execute("SELECT first_mes, alternate_greetings FROM characters WHERE id=?", (self.char["id"],)).fetchone()
        self.assertEqual(row["first_mes"], "Hello")
        self.assertNotIn("Group only", row["alternate_greetings"])
        self.assertTrue(sid)

    def test_talkativeness_is_bounded_and_malformed_defaults(self):
        for value, expected in [(5, 1.0), (-2, 0.0), ("nan", 0.5), ("oops", 0.5), (None, 0.5)]:
            raw = {"data": {"extensions": {"talkativeness": value}}}
            with self.repo.db() as conn:
                conn.execute("UPDATE characters SET raw_json=?, extensions_json='{}' WHERE id=?", (jdumps(raw), self.char["id"]))
                conn.commit()
            self.assertEqual(self.repo.get_character(self.char["id"])["talkativeness"], expected)


if __name__ == "__main__":
    unittest.main()
