"""Classic sessions default to character names; only provable legacy auto-titles migrate, manual names and previews stay."""
from __future__ import annotations
import sqlite3
import tempfile
import unittest
from pathlib import Path
from backend.database.repo import Repo


class ChatTitleTests(unittest.TestCase):
    def setUp(self):
        self.td = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.repo = Repo(Path(self.td.name) / "data")
        self.repo.init()
        self.char = self.repo.create_character({"id": "c-qingxi", "name": "晴汐", "description": "雨夜里的旧友。"})

    def tearDown(self):
        self.td.cleanup()

    def raw(self):
        conn = sqlite3.connect(self.repo.db_path); conn.row_factory = sqlite3.Row; return conn

    def test_new_session_uses_character_name_and_first_user_message_never_overwrites_it(self):
        s = self.repo.create_session({"charId": self.char["id"], "title": "新会话"})
        self.assertEqual(s["title"], "晴汐")
        self.repo.create_message(s["id"], {"role": "user", "content": "没有"})
        after = self.repo.get_session(s["id"])
        self.assertEqual(after["title"], "晴汐"); self.assertEqual(after["preview"], "没有")
        self.repo.create_message(s["id"], {"role": "assistant", "content": "今晚先不聊烦心事了。"})
        final = self.repo.get_session(s["id"])
        self.assertEqual(final["title"], "晴汐"); self.assertEqual(final["preview"], "今晚先不聊烦心事了。")

    def test_manual_title_is_explicit_and_survives_messages(self):
        s = self.repo.create_session({"charId": self.char["id"], "title": "我们的特别篇"})
        self.repo.create_message(s["id"], {"role": "user", "content": "开始"})
        self.assertEqual(self.repo.get_session(s["id"])["title"], "我们的特别篇")
        renamed = self.repo.update_session(s["id"], {"title": "归档篇"})
        self.assertEqual(renamed["title"], "归档篇")

    def test_one_time_migration_resets_only_provable_auto_titles_and_is_idempotent(self):
        first = self.repo.create_session({"charId": self.char["id"], "title": "新会话"})
        self.repo.create_message(first["id"], {"role": "user", "content": "没有"})
        empty = self.repo.create_session({"charId": self.char["id"], "title": "新会话"})
        long_s = self.repo.create_session({"charId": self.char["id"], "title": "新会话"})
        long_text = "这是一段非常长的第一条用户消息，用来测试旧的自动截断规则"
        self.repo.create_message(long_s["id"], {"role": "user", "content": long_text})
        manual = self.repo.create_session({"charId": self.char["id"], "title": "旧的手动命名"})
        # Recreate the pre-v3.1 schema shape and old auto-generated titles on disk.
        with self.raw() as conn:
            conn.execute("ALTER TABLE sessions DROP COLUMN title_locked")
            conn.execute("UPDATE sessions SET title=? WHERE id=?", ("没有", first["id"]))
            conn.execute("UPDATE sessions SET title=? WHERE id=?", ("新会话", empty["id"]))
            conn.execute("UPDATE sessions SET title=? WHERE id=?", (long_text[:11] + "…", long_s["id"]))
        self.repo.init()
        self.assertEqual(self.repo.get_session(first["id"])["title"], "晴汐")
        self.assertEqual(self.repo.get_session(empty["id"])["title"], "晴汐")
        self.assertEqual(self.repo.get_session(long_s["id"])["title"], "晴汐")
        self.assertEqual(self.repo.get_session(manual["id"])["title"], "旧的手动命名")
        self.assertEqual(self.repo.get_session(first["id"])["preview"], "没有")
        with self.raw() as conn:
            locked = {r["id"]: r["title_locked"] for r in conn.execute("SELECT id,title_locked FROM sessions")}
        self.assertEqual(locked, {first["id"]: 0, empty["id"]: 0, long_s["id"]: 0, manual["id"]: 1})
        # Manual rename after migration stays locked and a second startup does not alter it.
        self.repo.update_session(empty["id"], {"title": "雨夜重逢"})
        self.repo.init()
        self.assertEqual(self.repo.get_session(empty["id"])["title"], "雨夜重逢")


if __name__ == "__main__":
    unittest.main()
