"""Worldbook runtime integration tests using a real temporary Repo and importer.

Run: python -m unittest backend.test_worldbook_runtime -v
"""
from __future__ import annotations

import json
import shutil
import sqlite3
import tempfile
import unittest
from pathlib import Path

from backend import card_regex_store as regex_store
from backend.database.repo import Repo, token_estimate
from backend.services import importer
from server.test_backend import make_png_card


class FixedRng:
    def __init__(self, *values):
        self.values = list(values)

    def random(self):
        if not self.values:
            raise AssertionError("unexpected RNG draw")
        return self.values.pop(0)


class WorldbookRuntimeTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="itavern-worldbook-runtime-")
        self.repo = Repo(Path(self.tmp) / "data")
        self.repo.init()

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    # ---------------- helpers ----------------
    def make_char(self, name="Aster", **extra):
        data = {
            "name": name, "description": "DESC_TOKEN", "personality": "Calm.", "scenario": "Harbor.",
            "firstMes": "Hello.", "mesExample": "EX {{char}}", "systemPrompt": "",
            "postHistoryInstructions": "", "creatorNotes": "", "tags": [],
        }
        data.update(extra)
        return self.repo.create_character(data)

    def make_preset(self, *, examples=False, before=True, after=True):
        prompts = [{"id": "p-main", "name": "Main", "role": "system", "rawRole": "system", "enabled": True, "position": "相对", "content": "MAIN {{char}}"}]
        if before:
            prompts.append({"id": "p-wib", "name": "WI Before", "role": "system", "rawRole": "system", "enabled": True, "marker": True, "special": True, "identifier": "worldInfoBefore", "content": ""})
        if examples:
            prompts.append({"id": "p-desc", "name": "Char Description", "role": "—", "rawRole": "system", "enabled": True, "marker": True, "special": True, "identifier": "charDescription", "content": ""})
            prompts.append({"id": "p-ex", "name": "Dialogue Examples", "role": "—", "rawRole": "system", "enabled": True, "marker": True, "special": True, "identifier": "dialogueExamples", "content": ""})
        if after:
            prompts.append({"id": "p-wia", "name": "WI After", "role": "system", "rawRole": "system", "enabled": True, "marker": True, "special": True, "identifier": "worldInfoAfter", "content": ""})
        prompts.append({"id": "p-chat", "name": "History", "role": "—", "rawRole": "system", "enabled": True, "marker": True, "special": True, "identifier": "chatHistory", "position": "历史", "content": ""})
        return self.repo.create_preset({
            "name": "Runtime Preset", "mode": "Chat Completion",
            "params": {"temperature": 0.7, "top_p": 0.9, "max_tokens": 256, "context": 8192, "stream": True},
            "prompts": prompts, "isDefault": True,
        })

    def make_session(self, cid, preset_id):
        return self.repo.create_session({"charId": cid, "presetId": preset_id})["id"]

    def add(self, sid, role, content):
        return self.repo.create_message(sid, {"role": role, "content": content})

    @staticmethod
    def text(ctx):
        return "\n".join(m["content"] for m in ctx["messages"])

    @staticmethod
    def selected(ctx):
        return [item["title"] for item in ctx["worldbook"]["selected"]]

    # ---------------- A: import / migration / CRUD raw metadata ----------------
    def test_import_character_book_keeps_raw_and_lists_normalized(self):
        advanced = {
            "id": 7, "keys": ["alpha", "shared"], "secondary_keys": ["beta", "gamma"], "comment": "Advanced",
            "content": "ADVANCED_LORE {{char}}", "constant": False, "selective": True, "insertion_order": 420,
            "enabled": True, "position": 4, "name": "Advanced", "priority": 9,
            "extensions": {
                "position": 4, "role": 2, "depth": 3, "selectiveLogic": 3, "caseSensitive": True,
                "matchWholeWords": True, "useRegex": True, "use_regex": True, "excludeRecursion": True,
                "preventRecursion": True, "delayUntilRecursion": 2, "group": "faction,weather",
                "groupOverride": True, "groupWeight": 35, "useGroupScoring": True, "sticky": 3,
                "cooldown": 2, "delay": 1, "probability": 65, "useProbability": True, "ignoreBudget": True,
                "scanDepth": 7, "outletName": "AdvancedOutlet",
            },
        }
        simple = {
            "id": 8, "keys": ["harbor"], "secondary_keys": [], "comment": "Harbor", "content": "Harbor lore.",
            "constant": False, "selective": False, "insertion_order": 10, "enabled": True,
            "position": "after_char", "extensions": {"position": 1, "depth": 4, "role": 0},
        }
        card = {
            "spec": "chara_card_v2", "spec_version": "2.0",
            "data": {
                "name": "Lorekeeper", "description": "Keeper.", "personality": "", "scenario": "",
                "first_mes": "Welcome.", "mes_example": "", "creator_notes": "", "system_prompt": "",
                "post_history_instructions": "", "alternate_greetings": [], "tags": [], "creator": "t",
                "character_version": "1.0",
                "extensions": {"depth_prompt": {"prompt": "Keeper {{persona}}", "depth": 2, "role": "system"}},
                "character_book": {"name": "Keeper Lore", "entries": [advanced, simple]},
            },
        }
        content = json.dumps(card, ensure_ascii=False).encode("utf-8")
        rows = importer.preview_files(self.repo, [("keeper.json", content, "application/json")])
        self.assertEqual(rows[0]["status"], "ready", rows[0])
        results = importer.commit_payloads(self.repo, [rows[0]["id"]])
        self.assertTrue(results[0]["ok"], results)
        cid = results[0]["entityId"]
        character = self.repo.get_character(cid)
        self.assertIn("depth_prompt", character["extensions"])
        book = next(b for b in self.repo.list_books() if b["linkedCharId"] == cid)
        with self.repo.db() as conn:
            stored = [json.loads(r["raw_json"]) for r in conn.execute("SELECT raw_json FROM world_entries WHERE book_id=? ORDER BY idx", (book["id"],)).fetchall()]
        self.assertEqual({item["id"]: item for item in stored}, {advanced["id"]: advanced, simple["id"]: simple})
        entry = next(e for e in book["entries"] if e["title"] == "Advanced")
        self.assertEqual(entry["title"], "Advanced")
        self.assertEqual(entry["keywords"], ["alpha", "shared"])
        self.assertEqual(entry["position"], "@深度 3")
        self.assertEqual(entry["order"], 420)
        self.assertNotIn("raw_json", entry)
        self.assertNotIn("raw", entry)

        # Standalone worldbook JSON imports also retain the original native entry.
        native = {"uid": 11, "key": ["tide"], "keysecondary": ["moon"], "comment": "Tide", "content": "Tide lore.",
                  "order": 33, "position": 3, "selective": True, "selectiveLogic": 2, "caseSensitive": True,
                  "probability": 70, "sticky": 2, "excludeRecursion": True, "disable": False}
        raw_book = {"name": "Standalone Lore", "entries": [native]}
        rows2 = importer.preview_files(self.repo, [("standalone.json", json.dumps(raw_book).encode("utf-8"), "application/json")])
        results2 = importer.commit_payloads(self.repo, [rows2[0]["id"]])
        self.assertTrue(results2[0]["ok"], results2)
        standalone = self.repo.get_book(results2[0]["entityId"])
        with self.repo.db() as conn:
            raw = json.loads(conn.execute("SELECT raw_json FROM world_entries WHERE book_id=?", (standalone["id"],)).fetchone()["raw_json"])
        self.assertEqual(raw, native)
        self.assertEqual(standalone["entries"][0]["position"], "作者注后")

    def test_png_character_import_keeps_unmutated_raw_book_entry(self):
        raw_entry = {
            "id": 1, "keys": ["storm"], "secondary_keys": ["harbor"], "comment": "Storm", "content": "Storm lore.",
            "constant": False, "selective": True, "insertion_order": 20, "enabled": True, "position": 4,
            "extensions": {"position": 4, "depth": 1, "role": 1, "selectiveLogic": 3, "caseSensitive": True, "sticky": 2},
        }
        card = {
            "spec": "chara_card_v2", "spec_version": "2.0",
            "data": {
                "name": "Harbor Keeper", "description": "Keeper.", "personality": "", "scenario": "",
                "first_mes": "Welcome.", "mes_example": "", "creator_notes": "", "system_prompt": "",
                "post_history_instructions": "", "alternate_greetings": [], "tags": [], "creator": "t",
                "character_version": "1.0", "extensions": {"depth_prompt": {"prompt": "PNG_DEPTH {{persona}}", "depth": 1, "role": "user"}},
                "character_book": {"name": "Storm Lore", "entries": [raw_entry]},
            },
        }
        rows = importer.preview_files(self.repo, [("harbor.png", make_png_card(card), "image/png")])
        self.assertEqual(rows[0]["status"], "ready", rows[0])
        results = importer.commit_payloads(self.repo, [rows[0]["id"]])
        self.assertTrue(results[0]["ok"], results)
        book = next(b for b in self.repo.list_books() if b["linkedCharId"] == results[0]["entityId"])
        with self.repo.db() as conn:
            stored = json.loads(conn.execute("SELECT raw_json FROM world_entries WHERE book_id=?", (book["id"],)).fetchone()["raw_json"])
        self.assertEqual(stored, raw_entry)
        self.assertNotIn("selective", stored["extensions"])

    def test_external_world_name_links_only_existing_standalone_book(self):
        existing = self.repo.create_book({"id": "external-lore", "name": "Harbor Reference", "scopeKey": "global", "entries": []})
        card = {
            "spec": "chara_card_v2", "spec_version": "2.0",
            "data": {
                "name": "Linked Keeper", "description": "Keeper.", "first_mes": "Hi.",
                "extensions": {"world": "Harbor Reference"}, "character_book": None,
            },
        }
        rows = importer.preview_files(self.repo, [("linked.json", json.dumps(card).encode("utf-8"), "application/json")])
        results = importer.commit_payloads(self.repo, [rows[0]["id"]])
        self.assertTrue(results[0]["ok"], results)
        self.assertEqual(self.repo.get_character(results[0]["entityId"])["bookIds"], [existing["id"]])

        unlinked = json.loads(json.dumps(card))
        unlinked["data"]["name"] = "Missing Keeper"
        unlinked["data"]["extensions"]["world"] = "No Such Lore"
        rows2 = importer.preview_files(self.repo, [("missing.json", json.dumps(unlinked).encode("utf-8"), "application/json")])
        results2 = importer.commit_payloads(self.repo, [rows2[0]["id"]])
        self.assertTrue(results2[0]["ok"], results2)
        self.assertEqual(self.repo.get_character(results2[0]["entityId"])["bookIds"], [])

    def test_crud_raw_metadata_is_created_merged_and_updated(self):
        cid = self.make_char()["id"]
        book = self.repo.create_book({"name": "CRUD Lore", "linkedCharId": cid})
        entry = self.repo.create_entry(book["id"], {
            "title": "CRUD Entry", "enabled": True, "strategy": "关键词", "keywords": ["one"],
            "secondaryKeywords": ["two"], "content": "CRUD_LORE", "position": "@深度 2",
            "probability": 55, "order": 77,
            "meta": {"selectiveLogic": 3, "caseSensitive": True, "role": 2, "depth": 2, "sticky": 2},
        })

        def raw():
            with self.repo.db() as conn:
                return json.loads(conn.execute("SELECT raw_json FROM world_entries WHERE id=?", (entry["id"],)).fetchone()["raw_json"])

        first = raw()
        self.assertEqual(first["key"], ["one"])
        self.assertEqual(first["keysecondary"], ["two"])
        self.assertEqual((first["position"], first["depth"], first["role"]), (4, 2, 2))
        self.assertEqual((first["selectiveLogic"], first["caseSensitive"], first["sticky"]), (3, True, 2))
        updated = self.repo.update_entry(entry["id"], {"title": "Renamed", "content": "CRUD_LORE_2", "probability": 40, "enabled": False})
        self.assertEqual(updated["title"], "Renamed")
        second = raw()
        self.assertEqual((second["comment"], second["content"], second["probability"]), ("Renamed", "CRUD_LORE_2", 40))
        self.assertEqual((second["selectiveLogic"], second["caseSensitive"], second["role"], second["depth"], second["sticky"]), (3, True, 2, 2, 2))
        self.assertIs(second["disable"], True)
        self.assertEqual(second["keysecondary"], ["two"])
        self.repo.update_entry(entry["id"], {"enabled": True, "position": "角色定义前", "keywords": ["fresh"], "order": 5})
        third = raw()
        self.assertEqual((third["position"], third["order"]), (0, 5))
        self.assertEqual(third["key"], ["fresh"])
        self.assertIs(third["disable"], False)
        self.assertEqual(third["selectiveLogic"], 3)
        self.repo.update_entry(entry["id"], {"position": "@深度 1", "depth": 1, "role": 1})
        fourth = raw()
        self.assertEqual((fourth["position"], fourth["depth"], fourth["role"]), (4, 1, 1))
        self.repo.update_entry(entry["id"], {"depth": 3})
        self.assertEqual(raw()["depth"], 3)

    def test_legacy_world_entries_table_is_migrated_backfilled_and_lazily_rebuilt(self):
        legacy_path = Path(self.tmp) / "legacy.db"
        conn = sqlite3.connect(legacy_path)
        conn.executescript("""
            CREATE TABLE world_entries (
              id TEXT PRIMARY KEY, book_id TEXT NOT NULL, title TEXT NOT NULL DEFAULT '',
              enabled INTEGER NOT NULL DEFAULT 1, strategy TEXT NOT NULL DEFAULT '关键词',
              keywords_json TEXT NOT NULL DEFAULT '[]', content TEXT NOT NULL DEFAULT '',
              position TEXT NOT NULL DEFAULT '角色定义后', probability INTEGER NOT NULL DEFAULT 100,
              idx INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
            );
            INSERT INTO world_entries(id,book_id,title,enabled,strategy,keywords_json,content,position,probability,idx,created_at,updated_at)
            VALUES('legacy-entry','legacy-book','Legacy Constant',1,'常驻','["legacykey"]','LEGACY_LORE','@深度 2',55,12,'2020-01-01','2020-01-01');
        """)
        conn.commit()
        conn.close()
        repo = Repo(legacy_path)
        repo.init()
        with repo.db() as conn:
            columns = {r[1] for r in conn.execute("PRAGMA table_info(world_entries)")}
            session_columns = {r[1] for r in conn.execute("PRAGMA table_info(sessions)")}
            raw_text = conn.execute("SELECT raw_json FROM world_entries WHERE id='legacy-entry'").fetchone()["raw_json"]
        self.assertIn("raw_json", columns)
        self.assertIn("world_state_json", session_columns)
        backfilled = json.loads(raw_text)
        self.assertEqual(backfilled["key"], ["legacykey"])
        self.assertEqual((backfilled["constant"], backfilled["position"], backfilled["depth"], backfilled["probability"]), (True, 4, 2, 55))
        repo.init()  # idempotent
        self.repo = repo
        self.assertEqual(repo.create_book({"id": "legacy-book", "name": "Legacy", "scopeKey": "global", "entries": []})["id"], "legacy-book")
        cid = self.make_char()["id"]
        preset_id = self.make_preset(before=False, after=True)["id"]
        sid = self.make_session(cid, preset_id)
        self.add(sid, "user", "hello")
        with repo.db() as conn:
            with conn:
                conn.execute("UPDATE world_entries SET raw_json='' WHERE id='legacy-entry'")
        ctx = repo.build_context(sid, rng=FixedRng(0.1))
        self.assertIn("LEGACY_LORE", self.text(ctx))
        self.assertEqual(self.selected(ctx), ["Legacy Constant"])
        self.assertEqual(ctx["worldbook"]["selected"][0]["roleName"], "system")
        self.assertEqual(ctx["worldbook"]["selected"][0]["reasons"], ["constant"])

    # ---------------- B: real engine selection in build_context ----------------
    def test_build_context_uses_secondary_logic_regex_recursion_and_skips_outlet(self):
        cid = self.make_char()["id"]
        raw_entries = [
            {"id": "raw-and", "uid": 1, "key": ["dragon"], "keysecondary": ["fire", "sky"], "comment": "AND_ALL", "content": "ANDALL_OK", "selective": True, "selectiveLogic": 3, "order": 10, "position": 1, "probability": 100, "disable": False},
            {"id": "raw-and-miss", "uid": 2, "key": ["dragon"], "keysecondary": ["fire", "sky", "missing"], "comment": "AND_ALL_MISS", "content": "ANDALL_MISS", "selective": True, "selectiveLogic": 3, "order": 15, "position": 1, "probability": 100, "disable": False},
            {"id": "raw-regex", "uid": 3, "key": [r"/dr[a-z]+n\s+wakes/i"], "comment": "Regex Key", "content": "REGEX_OK", "selective": False, "order": 20, "position": 1, "probability": 100, "disable": False},
            {"id": "raw-anchor", "uid": 4, "key": ["anchorword"], "comment": "Anchor", "content": "ANCHOR_OK lanternword", "order": 30, "position": 1, "probability": 100, "disable": False},
            {"id": "raw-rec-bad", "uid": 5, "key": ["lanternword"], "comment": "Recursive Bad", "content": "RECURSIVE_BAD", "excludeRecursion": True, "order": 40, "position": 1, "probability": 100, "disable": False},
            {"id": "raw-rec-ok", "uid": 6, "key": ["lanternword"], "comment": "Recursive Good", "content": "RECURSIVE_OK", "order": 50, "position": 1, "probability": 100, "disable": False},
            {"id": "raw-disabled", "uid": 7, "key": [], "comment": "Disabled", "content": "DISABLED_NEVER", "constant": True, "disable": True, "order": 60, "position": 1, "probability": 100},
            {"id": "raw-outlet", "uid": 8, "key": [], "comment": "Outlet", "content": "OUTLET_NEVER", "constant": True, "order": 70, "position": 7, "outletName": "LoreOutlet", "probability": 100, "disable": False},
        ]
        entries = []
        for raw in raw_entries:
            entries.append({
                "id": raw["id"], "title": raw["comment"], "enabled": raw["id"] != "raw-disabled",
                "strategy": "常驻" if raw.get("constant") else "关键词", "keywords": raw["key"],
                "content": raw["content"], "position": 1, "probability": 100, "order": raw["order"], "raw": raw,
            })
        self.repo.create_book({"name": "Advanced Selection", "linkedCharId": cid, "entries": entries})
        preset_id = self.make_preset()["id"]
        sid = self.make_session(cid, preset_id)
        self.add(sid, "user", "A dragon wakes; fire fills the sky; anchorword appears.")
        ctx = self.repo.build_context(sid)
        rendered = self.text(ctx)
        for expected in ("ANDALL_OK", "REGEX_OK", "ANCHOR_OK", "RECURSIVE_OK"):
            self.assertIn(expected, rendered)
        for forbidden in ("ANDALL_MISS", "RECURSIVE_BAD", "DISABLED_NEVER", "OUTLET_NEVER"):
            self.assertNotIn(forbidden, rendered)
        report = {item["title"]: item for item in ctx["worldbook"]["selected"]}
        self.assertEqual(report["AND_ALL"]["reasons"], ["keyword"])
        self.assertEqual(report["Regex Key"]["via"], "initial")
        self.assertEqual(report["Recursive Good"]["via"], "recursion")
        self.assertEqual(ctx["worldbook"]["outlets"][0]["outletName"], "LoreOutlet")
        self.assertEqual(ctx["worldbook"]["outlets"][0]["title"], "Outlet")
        self.assertEqual(ctx["worldbook"]["unsupported"][0], "generation_triggers")

    def test_probability_uses_injected_rng_and_budget_uses_token_estimate(self):
        cid = self.make_char()["id"]
        coin = {"uid": 1, "key": ["coin"], "comment": "Coin", "content": "COIN_OK", "order": 10, "position": 1, "probability": 50, "useProbability": True, "disable": False}
        self.repo.create_book({"name": "Chance", "linkedCharId": cid, "entries": [{
            "id": "raw-coin", "title": "Coin", "enabled": True, "strategy": "关键词", "keywords": ["coin"],
            "content": "COIN_OK", "position": 1, "probability": 50, "order": 10, "raw": coin,
        }]})
        sid = self.make_session(cid, self.make_preset()["id"])
        self.add(sid, "user", "coin")
        lost = self.repo.build_context(sid, rng=FixedRng(0.9))
        self.assertEqual(lost["worldbook"]["skipped"], {"probability": 1})
        self.assertNotIn("COIN_OK", self.text(lost))
        won = self.repo.build_context(sid, rng=FixedRng(0.1))
        self.assertIn("COIN_OK", self.text(won))
        too_small = self.repo.build_context(sid, rng=FixedRng(0.1), token_budget=max(1, token_estimate("COIN_OK")))
        self.assertEqual(too_small["worldbook"]["skipped"], {"budget": 1})
        self.assertNotIn("COIN_OK", self.text(too_small))
        self.assertEqual(too_small["worldbook"]["stats"]["budget_used"], 0)

    def test_plain_and_fallback_assembly_use_the_same_world_selection(self):
        cid = self.make_char()["id"]
        self.repo.create_book({"name": "Shared Selection", "linkedCharId": cid, "entries": [
            {"id": "plain-world", "title": "Plain World", "enabled": True, "strategy": "常驻", "keywords": [],
             "content": "PLAIN_WORLD_OK", "position": 1, "order": 10, "probability": 100,
             "raw": {"uid": 1, "key": [], "comment": "Plain World", "content": "PLAIN_WORLD_OK", "constant": True, "order": 10, "position": 1, "probability": 100, "disable": False}},
            {"id": "plain-depth", "title": "Plain Depth", "enabled": True, "strategy": "常驻", "keywords": [],
             "content": "PLAIN_DEPTH_OK", "position": 4, "order": 20, "probability": 100,
             "raw": {"uid": 2, "key": [], "comment": "Plain Depth", "content": "PLAIN_DEPTH_OK", "constant": True, "order": 20, "position": 4, "depth": 0, "role": 2, "probability": 100, "disable": False}},
        ]})
        plain_prompt = self.repo.create_preset({"name": "Plain", "isDefault": True, "prompts": [
            {"id": "plain-main", "name": "Main", "role": "system", "enabled": True, "position": "相对", "content": "PLAIN_MAIN {{char}}"},
        ]})
        sid = self.make_session(cid, plain_prompt["id"])
        self.add(sid, "user", "hello")
        plain = self.repo.build_context(sid)
        self.assertIn("PLAIN_WORLD_OK", self.text(plain))
        self.assertIn("PLAIN_DEPTH_OK", self.text(plain))
        self.assertEqual(self.selected(plain), ["Plain World", "Plain Depth"])
        self.assertEqual(plain["messages"][-1], {"role": "assistant", "content": "PLAIN_DEPTH_OK"})
        self.repo.delete_preset(plain_prompt["id"])
        fallback = self.repo.build_context(sid)
        self.assertIsNone(fallback["presetId"])
        self.assertIn("PLAIN_WORLD_OK", self.text(fallback))
        self.assertIn("PLAIN_DEPTH_OK", self.text(fallback))
        self.assertEqual(self.selected(fallback), ["Plain World", "Plain Depth"])
        self.assertEqual(fallback["messages"][-1], {"role": "assistant", "content": "PLAIN_DEPTH_OK"})

    # ---------------- D: character depth prompt and every numeric position ----------------
    def test_depth_prompt_and_world_positions_words_macros_and_roles(self):
        self.repo.save_settings({"persona": {"name": "Mira", "description": "ASH_CARTOGRAPHER"}})
        cid = self.make_char(extensions={"depth_prompt": {"prompt": "DP {{persona}} {{user}} {{char}}", "depth": 1, "role": "user"}})["id"]
        specs = [
            (1, 0, "BEFORE_CHAR", 4, 0, 10),
            (2, 1, "AFTER_CHAR", 4, 0, 20),
            (3, 2, "AN_TOP", 4, 0, 30),
            (4, 3, "AN_BOTTOM", 4, 0, 40),
            (5, 4, "DEPTH {{char}} {{persona}} {{user}}", 2, 2, 50),
            (6, 5, "BEFORE_EX", 4, 0, 60),
            (7, 6, "AFTER_EX", 4, 0, 70),
        ]
        entries = []
        for uid, position, content, depth, role, order in specs:
            raw = {"uid": uid, "key": [], "comment": f"P{position}", "content": content, "constant": True,
                   "position": position, "depth": depth, "role": role, "order": order, "probability": 100, "disable": False}
            entries.append({"id": f"pos-{position}", "title": f"P{position}", "enabled": True, "strategy": "常驻", "keywords": [],
                            "content": content, "position": 1, "order": order, "raw": raw})
        self.repo.create_book({"name": "Positions", "linkedCharId": cid, "entries": entries})
        sid = self.make_session(cid, self.make_preset(examples=True)["id"])
        self.add(sid, "user", "turn one")
        self.add(sid, "assistant", "reply one")
        self.add(sid, "user", "turn two")
        ctx = self.repo.build_context(sid, "AN_NOTE")
        msgs = ctx["messages"]
        self.assertEqual(msgs[0]["content"], "\n\n".join([
            "MAIN Aster", "BEFORE_CHAR", "DESC_TOKEN", "BEFORE_EX", "EX Aster", "AFTER_EX", "AFTER_CHAR",
        ]))
        self.assertEqual(msgs[1], {"role": "user", "content": "turn one"})
        self.assertEqual(msgs[2], {"role": "assistant", "content": "DEPTH Aster ASH_CARTOGRAPHER Mira"})
        self.assertEqual(msgs[3], {"role": "assistant", "content": "reply one"})
        self.assertEqual(msgs[4], {"role": "user", "content": "DP ASH_CARTOGRAPHER Mira Aster"})
        self.assertEqual(msgs[5], {"role": "user", "content": "turn two"})
        self.assertEqual(msgs[6], {"role": "system", "content": "AN_TOP"})
        self.assertEqual(msgs[7], {"role": "system", "content": "AN_NOTE"})
        self.assertEqual(msgs[8], {"role": "system", "content": "AN_BOTTOM"})
        self.assertEqual(ctx["usedHistory"], 3)
        self.assertEqual(ctx["includedMessages"], 3)
        self.assertTrue(ctx["worldbook"]["depthPrompt"]["injected"])
        self.assertEqual((ctx["worldbook"]["depthPrompt"]["depth"], ctx["worldbook"]["depthPrompt"]["role"]), (1, "user"))
        self.assertEqual(ctx["total"], sum(b["tokens"] for b in ctx["blocks"]))
        self.assertIn("角色深度提示 · Aster", [b["label"] for b in ctx["blocks"]])

        # Empty depth prompts inject nothing; a nonempty one renders macros at its configured role.
        self.repo.update_character(cid, {"extensions": {"depth_prompt": {"prompt": "   ", "depth": 1, "role": "user"}}})
        empty = self.repo.build_context(sid)
        self.assertFalse(empty["worldbook"]["depthPrompt"]["configured"])
        self.assertFalse(empty["worldbook"]["depthPrompt"]["injected"])
        self.assertNotIn("角色深度提示 · Aster", [b["label"] for b in empty["blocks"]])
        self.assertNotIn("DP ASH_CARTOGRAPHER", self.text(empty))

    # ---------------- C: timed state persistence and safe resets ----------------
    def test_sticky_survives_expires_cooldown_blocks_and_recovers_by_message_counts(self):
        cid = self.make_char()["id"]
        beacon = {"uid": 1, "key": ["signal"], "keysecondary": [], "comment": "Beacon", "content": "STICKY_LORE",
                  "order": 10, "position": 1, "probability": 100, "disable": False, "sticky": 3, "cooldown": 2, "scanDepth": 1}
        self.repo.create_book({"name": "Beacon Book", "linkedCharId": cid, "entries": [{
            "id": "beacon", "title": "Beacon", "enabled": True, "strategy": "关键词", "keywords": ["signal"],
            "content": "STICKY_LORE", "position": 1, "probability": 100, "order": 10, "raw": beacon,
        }]})
        sid = self.make_session(cid, self.make_preset()["id"])
        self.add(sid, "user", "signal")
        first = self.repo.build_context(sid)
        self.assertEqual(self.selected(first), ["Beacon"])
        self.assertEqual(first["worldbook"]["selected"][0]["reasons"], ["keyword"])
        self.assertFalse(first["worldbook"]["stateRestored"])
        self.assertEqual(first["worldbook"]["clock"], 1)
        key = next(iter(first["worldbook"]["state"]["sticky"]))
        self.assertEqual((first["worldbook"]["state"]["sticky"][key]["start"], first["worldbook"]["state"]["sticky"][key]["end"]), (1, 4))
        with self.repo.db() as conn:
            session = conn.execute("SELECT world_state_json FROM sessions WHERE id=?", (sid,)).fetchone()
        self.assertEqual(json.loads(session["world_state_json"])["state"]["sticky"][key]["end"], 4)

        self.add(sid, "assistant", "noted")
        second = self.repo.build_context(sid)
        self.assertEqual(self.selected(second), ["Beacon"])
        self.assertEqual(second["worldbook"]["selected"][0]["reasons"], ["sticky"])
        self.assertTrue(second["worldbook"]["stateRestored"])

        self.add(sid, "user", "filler one")
        third = self.repo.build_context(sid)
        self.assertEqual(self.selected(third), ["Beacon"])
        self.assertEqual(third["worldbook"]["selected"][0]["reasons"], ["sticky"])

        self.add(sid, "assistant", "filler two")
        expired = self.repo.build_context(sid)
        self.assertEqual(expired["worldbook"]["clock"], 4)
        self.assertEqual(self.selected(expired), [])
        self.assertEqual(expired["worldbook"]["skipped"], {"cooldown": 1})
        self.assertEqual(expired["worldbook"]["state"]["sticky"], {})
        self.assertTrue(expired["worldbook"]["state"]["cooldown"][key]["protected"])

        self.add(sid, "user", "signal again")
        blocked = self.repo.build_context(sid)
        self.assertEqual(blocked["worldbook"]["clock"], 5)
        self.assertEqual(self.selected(blocked), [])
        self.assertEqual(blocked["worldbook"]["skipped"], {"cooldown": 1})

        self.add(sid, "assistant", "signal acknowledged")
        recovered = self.repo.build_context(sid)
        self.assertEqual(recovered["worldbook"]["clock"], 6)
        self.assertEqual(self.selected(recovered), ["Beacon"])
        self.assertEqual(recovered["worldbook"]["selected"][0]["reasons"], ["keyword"])
        self.assertEqual(recovered["worldbook"]["state"]["sticky"][key]["start"], 6)
        self.assertEqual(recovered["worldbook"]["state"]["sticky"][key]["end"], 9)
        self.assertEqual(recovered["worldbook"]["state"]["cooldown"][key]["start"], 6)
        self.assertEqual(recovered["worldbook"]["state"]["cooldown"][key]["end"], 8)

    def test_timed_state_resets_on_swipe_edit_and_message_count_decrease(self):
        cid = self.make_char()["id"]
        beacon = {"uid": 1, "key": ["signal"], "comment": "Beacon", "content": "STICKY_LORE", "order": 10,
                  "position": 1, "probability": 100, "disable": False, "sticky": 3, "scanDepth": 1}
        self.repo.create_book({"name": "Reset Book", "linkedCharId": cid, "entries": [{
            "id": "beacon-reset", "title": "Beacon", "enabled": True, "strategy": "关键词", "keywords": ["signal"],
            "content": "STICKY_LORE", "position": 1, "probability": 100, "order": 10, "raw": beacon,
        }]})
        preset_id = self.make_preset()["id"]
        sid = self.make_session(cid, preset_id)
        first_msg = self.add(sid, "user", "signal")
        self.assertEqual(self.selected(self.repo.build_context(sid)), ["Beacon"])
        self.repo.update_message(sid, first_msg["id"], {"candidates": ["signal", "an unrelated swipe"]})
        # Changing the active swipe changes the history anchor; same count must not reuse sticky state.
        self.repo.update_message(sid, first_msg["id"], {"activeSwipe": 1})
        divergent = self.repo.build_context(sid)
        self.assertEqual(self.selected(divergent), [])
        self.assertFalse(divergent["worldbook"]["stateRestored"])

        sid2 = self.make_session(cid, preset_id)
        second = self.add(sid2, "user", "signal")
        self.assertEqual(self.selected(self.repo.build_context(sid2)), ["Beacon"])
        self.repo.delete_message(sid2, second["id"])
        lowered = self.repo.build_context(sid2)
        self.assertEqual(self.selected(lowered), [])
        self.assertFalse(lowered["worldbook"]["stateRestored"])
        # A branch starts with independent timed state (no inherited sticky effects).
        sid3 = self.make_session(cid, preset_id)
        self.add(sid3, "user", "signal")
        self.assertEqual(self.selected(self.repo.build_context(sid3)), ["Beacon"])
        branched = self.repo.branch_session(sid3, {})
        self.assertNotEqual(branched["id"], sid3)
        with self.repo.db() as conn:
            branch_state = conn.execute("SELECT world_state_json FROM sessions WHERE id=?", (branched["id"],)).fetchone()["world_state_json"]
        self.assertEqual(branch_state, "")

    def test_prompt_regex_report_and_execution_follow_rule_array_order(self):
        cid = self.make_char()["id"]
        rules = [
            {"name": "rule0", "find_regex": "nomatch", "replace_string": "x", "placement": [2], "prompt_only": True},
            {"name": "rule1", "find_regex": "nomatch", "replace_string": "x", "placement": [2], "prompt_only": True},
            {"name": "rule2", "find_regex": "alpha", "replace_string": "FIRST", "placement": [2], "prompt_only": True, "max_depth": 0},
            {"name": "rule3", "find_regex": "nomatch", "replace_string": "x", "placement": [2], "prompt_only": True},
            {"name": "rule4", "find_regex": "gamma|FIRST", "replace_string": "SECOND", "placement": [2], "prompt_only": True},
        ]
        with self.repo.db() as conn:
            regex_store.import_character_regexes(conn, cid, rules)
            regex_store.set_trust(conn, cid, True)
        sid = self.make_session(cid, self.make_preset(before=False, after=False)["id"])
        self.add(sid, "assistant", "gamma")
        self.add(sid, "user", "hello")
        self.add(sid, "assistant", "alpha")
        ctx = self.repo.build_context(sid)
        # rule2 (newest-only) runs before rule4; rule4 then rewrites FIRST to SECOND.
        self.assertEqual(ctx["messages"][1], {"role": "assistant", "content": "SECOND"})
        self.assertEqual(ctx["messages"][3], {"role": "assistant", "content": "SECOND"})
        applied = ctx["compat"]["regex"]["applied"]
        self.assertEqual([item["name"] for item in applied], ["rule2", "rule4"])
        self.assertEqual(ctx["compat"]["regex"]["appliedRules"], 2)


if __name__ == "__main__":
    unittest.main()
