"""Stage card theater: actor registry, primary-card world tree, per-actor routes and proactive character decisions."""
from __future__ import annotations

import json
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from backend.database.repo import Repo
from backend.stage.cast import classify_world_entry, _worldbook_name, plain_story_text
from backend.stage.contracts import normalize_stage_config
from backend.stage.show import _is_idle_question, _render_opening
from backend.stage.service import StageService
from plugins.stage.tests.test_stage_show import ShowMockHandler, wait_until


class StageCastTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.upstream = ThreadingHTTPServer(("127.0.0.1", 0), ShowMockHandler)
        cls.upstream.daemon_threads = True
        cls.uport = cls.upstream.server_address[1]
        cls.thread = threading.Thread(target=cls.upstream.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.upstream.shutdown(); cls.upstream.server_close(); cls.thread.join(timeout=2)

    def setUp(self):
        ShowMockHandler.reset(defaults={
            "actor-a": {"intent": "act", "action": "点亮柜台上的铜灯", "emotion": "calm"},
            "actor-b": {"intent": "speak", "dialogue": "先把门关上。", "action": "转身扣紧门闩", "emotion": "guarded"},
        })
        self.td = tempfile.TemporaryDirectory(); self.tempdir = self.td.name
        self.repo = Repo(self.tempdir); self.repo.init()
        self.p1 = self.repo.create_provider({"name": "默认旁白", "kind": "chat", "baseUrl": f"http://127.0.0.1:{self.uport}/v1", "apiKey": "sk-cast-default", "model": "mock-a", "timeout": 15})
        self.p2 = self.repo.create_provider({"name": "独立角色模型", "kind": "chat", "baseUrl": f"http://127.0.0.1:{self.uport}/v1", "apiKey": "sk-cast-alt", "model": "mock-b", "timeout": 15})
        self.preset = self.repo.create_preset({"name": "卡片演出预设", "mode": "Chat Completion", "params": {"temperature": 0.6, "max_tokens": 300}, "prompts": []})
        self.cfg_a = self.repo.create_config({"name": "默认全卡", "modelId": self.p1["id"], "presetId": self.preset["id"]})
        self.cfg_b = self.repo.create_config({"name": "角色独享", "modelId": self.p2["id"], "presetId": self.preset["id"]})
        self.main = self.repo.create_character({"id": "main-card", "name": "旧港主卡", "firstMes": "雨落在钟楼，{{user}}推门。", "description": "古典悬疑世界树"})
        self.a = self.repo.create_character({"id": "actor-a", "name": "沈知微", "description": "夜班管理员，细致冷静。", "personality": "谨慎而主动", "firstMes": "A自己的开场不该出现在世界树", "stageActor": True})
        self.b = self.repo.create_character({"id": "actor-b", "name": "陆闻舟", "description": "守夜人，寡言但行动果断。", "personality": "冷静", "firstMes": "B不该出现的开场", "scenario": "B独占场景", "systemPrompt": "B独占系统提示", "mesExample": "B独占示例", "stageActor": True})
        self.main_book = self.repo.create_book({"id": "book-main", "name": "旧港主卡 · 内嵌世界书", "scopeKey": "character", "linkedCharId": "main-card", "entries": [
            {"id": "e-person", "title": "人物｜顾临", "enabled": True, "strategy": "常驻", "content": "<gu>\n姓名：顾临\n角色：钟楼守夜人，掌管旧港钟楼。", "keywords": ["顾临"]},
            {"id": "e-rule", "title": "旧港规则", "enabled": True, "strategy": "常驻", "content": "潮声三响之前不要回头。"},
            {"id": "e-not-actor", "title": "人物｜传闻", "enabled": True, "strategy": "常驻", "content": "一则被标记为其他设定的传闻。"},
        ]})
        self.repo.update_entry("e-not-actor", {"entityKind": "other"})
        # Linked only through character_books (not linkedCharId) and holds no eligible character.
        self.repo.create_book({"id": "book-main-notes", "name": "旧港主卡 · 附录", "scopeKey": "character", "entries": []})
        self.repo.update_character("main-card", {"bookIds": ["book-main", "book-main-notes"]})
        self.b_book = self.repo.create_book({"id": "book-b", "name": "陆闻舟 · 内嵌世界书", "scopeKey": "character", "linkedCharId": "actor-b", "entries": [
            {"id": "e-b", "title": "人物｜副卡人物", "enabled": True, "strategy": "常驻", "content": "副卡私密设定不应注入主卡世界树。"},
        ]})
        self.repo.create_book({"id": "book-g", "name": "全局潮汐", "scopeKey": "global", "entries": [{"id": "e-g", "title": "潮汐", "enabled": True, "strategy": "常驻", "content": "子夜时潮水会短暂退去。"}]})
        self.service = StageService(self.repo)

    def tearDown(self):
        try: self.service.shutdown()
        except Exception: pass
        self.td.cleanup()

    def configure(self, director=False, **runtime):
        stage = normalize_stage_config({"enabled": True, "roleRoutes": {"character": {"configId": self.cfg_a["id"]}, "narrator": {"configId": self.cfg_a["id"]}, "director": {"configId": self.cfg_a["id"] if director else None}, "world": {"configId": None}}})
        stage["runtime"].update({"autoPlay": True, "maxAutoBeats": 1, "maxCallsPerBeat": 8, "decisionRetries": 1, "maxCharactersPerTick": 4, "maxBeatsPerSession": 20, "globalMaxConcurrentCalls": 4})
        stage["runtime"].update(runtime)
        self.repo.save_settings({"stage": stage})

    def test_01_detection_card_opt_in_and_manual_lifecycle(self):
        self.assertTrue(classify_world_entry("人物｜四宫宁月", "任意内容"))
        self.assertTrue(classify_world_entry("日常角色设定", "角色：晴汐\n关系：同行者"))
        self.assertTrue(classify_world_entry("薇欧拉", "<viola>\n姓名: 薇欧拉"))
        self.assertFalse(classify_world_entry("旧港规则", "夜里不要回头。"))
        self.assertFalse(classify_world_entry("人物｜传闻", "只是传闻", "other"))
        self.assertTrue(classify_world_entry("普通标题", "正文", "character"))
        self.assertEqual(_worldbook_name("人物｜四宫宁月", "x"), "四宫宁月")
        self.assertEqual(_worldbook_name("角色档案", "角色：晴汐\n关系：搭子"), "晴汐")

        # Lazy opt-in: importing books/cards must not eagerly enroll 30 worldbook people or preload card payloads.
        snap = self.service.cast.snapshot()
        self.assertEqual([a["id"] for a in snap["items"]], ["actor-a", "actor-b"], "only explicitly checked cards are active; worldbook discovery is lazy")
        self.assertEqual(snap["counts"], {"total": 2, "enabled": 2, "card": 2, "worldbook": 0, "manual": 0, "independentModels": 0})
        self.assertNotIn("cards", snap, "active roster never ships the entire card library")
        sources = self.service.cast.sources()
        self.assertEqual(sources["cards"], {"total": 3, "active": 2, "requiresQuery": True})
        books = {b["id"]: b for b in sources["worldbooks"]}
        self.assertEqual((books["book-main"]["characterCount"], books["book-main"]["activeCount"]), (1, 0))
        self.assertEqual((books["book-b"]["characterCount"], books["book-b"]["activeCount"]), (1, 0))
        self.assertEqual(sources["worldbookCharacterTotal"], 2, "顾临 + 副卡人物 are detected; explicit other and ordinary rules are not")
        self.assertEqual(sources["worldbookActiveTotal"], 0, "discovery never auto-enrolls actors")

        # Worldbook drawers are isolated: fetching one book returns only that book's compact candidates.
        main_drawer = self.service.cast.list_worldbook_characters("book-main")
        self.assertEqual([x["name"] for x in main_drawer["items"]], ["顾临"])
        self.assertEqual((main_drawer["total"], main_drawer["hasMore"]), (1, False))
        candidate = main_drawer["items"][0]
        self.assertFalse(candidate["enabled"]); self.assertNotIn("content", candidate); self.assertNotIn("summary", candidate); self.assertLessEqual(len(candidate["teaser"]), 56)
        other_drawer = self.service.cast.list_worldbook_characters("book-b")
        self.assertEqual([x["name"] for x in other_drawer["items"]], ["副卡人物"]); self.assertEqual(main_drawer["bookId"], "book-main")
        self.assertEqual(self.service.cast.list_worldbook_characters("book-main", query="不存在")["items"], [])
        with self.assertRaises(KeyError):
            self.service.cast.list_worldbook_characters("book-missing")

        # Card search requires a manual query and returns only compact matches; one-card detail is plain text, no raw HTML.
        self.assertEqual(self.service.cast.search_cards("")["items"], []); self.assertTrue(self.service.cast.search_cards("")["requiresQuery"])
        found = self.service.cast.search_cards("主卡")
        self.assertEqual([x["id"] for x in found["items"]], ["main-card"]); self.assertFalse(found["items"][0]["stageActor"])
        self.assertNotIn("firstMesText", found["items"][0]); self.assertNotIn("summary", found["items"][0])
        self.assertEqual(self.service.cast.search_cards("完全不存在")["items"], [])
        self.assertEqual(self.service.cast.search_cards("%_")["items"], [], "LIKE wildcards are treated literally")
        detail = self.service.cast.card_detail("main-card")
        self.assertIn("雨落在钟楼", detail["firstMesText"]); self.assertNotIn("<", detail["firstMesText"] + detail["previewText"])
        # Card detail only lists compact linked-book summaries: linked via linkedCharId, via bookIds, or both.
        self.assertEqual(detail["linkedBooks"], [
            {"id": "book-main", "name": "旧港主卡 · 内嵌世界书", "scopeKey": "character", "linkedCharId": "main-card", "characterCount": 1, "activeCount": 0},
            {"id": "book-main-notes", "name": "旧港主卡 · 附录", "scopeKey": "character", "linkedCharId": None, "characterCount": 0, "activeCount": 0},
        ], "linked books stay compact, include zero-character links and never include the global book")
        self.assertEqual(detail["bookCount"], len(detail["linkedBooks"]))
        detail_dump = json.dumps(detail, ensure_ascii=False)
        for forbidden in ("顾临", "钟楼守夜人", "潮声三响", "<gu>", "副卡人物", "副卡私密设定", "<div", "style=", "<script", '"entries"', '"items"'):
            self.assertNotIn(forbidden, detail_dump, f"card detail leaks candidate/list data {forbidden!r}")
        other_detail = self.service.cast.card_detail("actor-b")
        self.assertEqual(other_detail["linkedBooks"], [
            {"id": "book-b", "name": "陆闻舟 · 内嵌世界书", "scopeKey": "character", "linkedCharId": "actor-b", "characterCount": 1, "activeCount": 0},
        ], "a secondary card resolves its own linked book, not the primary card's books")
        self.assertEqual(other_detail["bookCount"], 1)
        other_dump = json.dumps(other_detail, ensure_ascii=False)
        for forbidden in ("副卡人物", "副卡私密设定", "book-main", "book-g", "<div", "style="):
            self.assertNotIn(forbidden, other_dump)
        unlinked = self.service.cast.card_detail("actor-a")
        self.assertEqual((unlinked["linkedBooks"], unlinked["bookCount"]), ([], 0), "a card with no linked books lists none; global book-g is never attached implicitly")
        rich = self.repo.create_character({"id": "rich-preview", "name": "富文本长卡", "firstMes": '<div style="margin:12px"><b>第一段</b><br>正文</div><script>alert(1)</script>', "description": "<span style='color:red'>简介</span> &amp; 备注", "stageActor": False})
        rich_detail = self.service.cast.card_detail(rich["id"])
        self.assertEqual(rich_detail["firstMesText"], "第一段 正文"); self.assertIn("简介 & 备注", rich_detail["previewText"]); self.assertNotIn("<", rich_detail["firstMesText"] + rich_detail["previewText"])
        self.assertEqual((rich_detail["linkedBooks"], rich_detail["bookCount"]), ([], 0), "an unlinked card has no linked books")
        self.assertTrue(self.service.cast.search_cards("长卡")["items"][0]["id"] == "rich-preview")
        self.repo.delete_character("rich-preview")

        with self.assertRaises(ValueError):
            self.service.cast.resolve_actors(["main-card"], primary_card_id="main-card")
        with self.assertRaises(ValueError):
            self.service.cast.resolve_actors(["wb-e-person"], primary_card_id="main-card")

        manual = self.service.cast.add_manual({"name": "登记簿抄写员", "description": "悄悄记录每件怪事。", "personality": "好奇、克制"})
        self.assertEqual(manual["kind"], "manual"); self.assertEqual(manual["configId"], None)
        updated = self.service.cast.update_actor(manual["id"], {"name": "夜班抄写员", "description": "偷偷记录所有异常。"})
        self.assertEqual(updated["name"], "夜班抄写员")
        self.assertIn("异常", updated["summary"])
        self.assertTrue(self.service.cast.delete_manual(manual["id"]))
        self.assertFalse(self.service.cast.delete_manual("actor-a"), "card source cannot be deleted as manual actor")
        with self.assertRaises(ValueError):
            self.service.cast.add_manual({"name": "   "})

        # Explicit single-actor opt-in from an isolated drawer, then removal leaves the card/book source intact.
        added = self.service.cast.update_actor("wb-e-person", {"enabled": True})
        self.assertTrue(added["enabled"]); self.assertEqual([a["id"] for a in self.service.cast.snapshot()["items"]], ["actor-a", "actor-b", "wb-e-person"])
        book_counts = {b["id"]: b["activeCount"] for b in self.service.cast.sources()["worldbooks"]}
        self.assertEqual((book_counts["book-main"], book_counts["book-b"]), (1, 0))
        active_detail = self.service.cast.card_detail("main-card")
        self.assertEqual(active_detail["linkedBooks"][0]["activeCount"], 1, "linkedBooks activeCount follows explicit profiles")
        self.assertEqual((active_detail["linkedBooks"][0]["characterCount"], active_detail["linkedBooks"][0]["activeCount"]), (1, 1))
        self.assertEqual((len(active_detail["linkedBooks"]), active_detail["bookCount"]), (2, 2), "activeCount never changes the linked-book roster")
        other_active = self.service.cast.card_detail("actor-b")
        self.assertEqual((other_active["linkedBooks"][0]["characterCount"], other_active["linkedBooks"][0]["activeCount"]), (1, 0))
        self.service.cast.update_actor("wb-e-person", {"enabled": False})
        self.assertEqual([a["id"] for a in self.service.cast.snapshot()["items"]], ["actor-a", "actor-b"])
        self.assertEqual(self.service.cast.card_detail("main-card")["linkedBooks"][0]["activeCount"], 0, "removing the actor clears the linked book active count")
        with self.assertRaises(ValueError):
            self.service.cast.resolve_actors(["wb-e-person"], primary_card_id="main-card")
        self.assertEqual(self.service.cast.list_worldbook_characters("book-main")["items"][0]["name"], "顾临")

    def test_02_bulk_and_single_actor_model_bindings(self):
        self.configure()
        manual = self.service.cast.add_manual({"name": "手工人", "description": "备用角色"})
        prepared = self.service.cast.snapshot()
        self.assertEqual(prepared["defaultConfigId"], self.cfg_a["id"])
        self.assertEqual(prepared["counts"]["independentModels"], 0)

        bound = self.service.cast.bind_many(["actor-a", manual["id"]], self.cfg_b["id"])
        self.assertEqual(bound["updated"], 2)
        snap = self.service.cast.snapshot()
        by_id = {a["id"]: a for a in snap["items"]}
        self.assertEqual(by_id["actor-a"]["configId"], self.cfg_b["id"])
        self.assertEqual(by_id[manual["id"]]["configId"], self.cfg_b["id"])
        self.assertIsNone(by_id["actor-b"]["configId"])
        self.assertEqual(snap["counts"]["independentModels"], 2)

        self.service.cast.update_actor("actor-b", {"configId": self.cfg_b["id"]})
        self.assertEqual(next(a for a in self.service.cast.snapshot()["items"] if a["id"] == "actor-b")["configId"], self.cfg_b["id"])
        self.service.cast.update_actor("actor-b", {"configId": None})
        self.assertIsNone(next(a for a in self.service.cast.snapshot()["items"] if a["id"] == "actor-b")["configId"])

        cleared = self.service.cast.bind_many(["actor-a", manual["id"]], None)
        self.assertEqual(cleared["updated"], 2)
        self.assertEqual(self.service.cast.snapshot()["counts"]["independentModels"], 0)

        with self.assertRaises(ValueError):
            self.service.cast.update_actor("actor-a", {"configId": "cfg-missing"})
        with self.assertRaises(ValueError):
            self.service.cast.bind_many(["actor-a"], self.cfg_a["id"] + "-bad")
        # A card can be unchecked and rechecked without losing its existence as a library card.
        self.service.cast.set_card_actor("actor-a", False)
        self.assertNotIn("actor-a", [a["id"] for a in self.service.cast.snapshot()["items"]])
        self.service.cast.set_card_actor("actor-a", True)
        self.assertIn("actor-a", [a["id"] for a in self.service.cast.snapshot()["items"]])

    def test_03_primary_card_world_tree_secondary_extension_and_per_actor_ledger(self):
        self.configure(director=True)
        manual = self.service.cast.add_manual({"name": "手工人", "description": "整理登记簿的夜班员。"})
        self.service.cast.update_actor("wb-e-person", {"enabled": True})
        self.service.cast.update_actor("actor-b", {"configId": self.cfg_b["id"]})
        cast_ids = ["actor-a", "actor-b", "wb-e-person", manual["id"]]
        ShowMockHandler.reset(defaults={
            "actor-a": {"intent": "act", "action": "点亮柜台上的铜灯", "emotion": "calm"},
            "actor-b": {"intent": "speak", "dialogue": "先把门关上。", "action": "转身扣紧门闩", "emotion": "guarded"},
            "wb-e-person": {"intent": "act", "action": "从钟楼楼梯走下", "emotion": "guarded"},
            manual["id"]: {"intent": "act", "action": "翻开潮湿的登记簿", "emotion": "calm"},
        }, director=[{"actors": cast_ids}], chunks=["铜灯亮起，门闩落定。", "顾临的脚步声从钟楼传下来。"])
        s = self.service.create_session({"engine": "world", "title": "主卡世界树首演", "primaryCardId": "main-card", "actorIds": ["actor-a", "actor-b", "wb-e-person", manual["id"]], "player": {"name": "旅人", "description": "带着雨气的访客。"}, "scene": {"title": "第一幕 · 雨夜", "location": "旧港档案馆", "timeLabel": "夜 · 二十三点", "description": "铜灯照着柜台一角。"}})
        sid = s["id"]; cfg = s["config"]; cast = {c["id"]: c for c in cfg["cast"]}
        self.assertEqual(list(cast), ["actor-a", "actor-b", "wb-e-person", manual["id"]])
        self.assertNotIn("main-card", cast, "main card is world tree, not automatically an actor")
        self.assertEqual(cfg["worldTree"]["cardId"], "main-card"); self.assertEqual(cfg["worldTree"]["name"], "旧港主卡")
        self.assertIn("旅人推门", cfg["worldTree"]["openingText"]); self.assertNotIn("{{user}}", cfg["worldTree"]["openingText"])
        self.assertNotIn("不该出现", cfg["worldTree"]["openingText"])
        # Secondary cards only keep simple extension fields; their opening / scenario / system prompt never compete.
        for key, value in {"firstMes": "", "mesExample": "", "postHistoryInstructions": "", "systemPrompt": "", "scenario": "", "creatorNotes": "", "alternateGreetings": [], "linkedBookIds": []}.items():
            self.assertEqual(cast["actor-b"][key], value, f"secondary card field {key} must be stripped")
        self.assertTrue(cast["actor-b"]["extensionOnly"]); self.assertEqual(cast["actor-b"]["description"], "守夜人，寡言但行动果断。")
        self.assertEqual(cast["wb-e-person"]["name"], "顾临"); self.assertEqual(cast["wb-e-person"]["sourceKind"], "worldbook"); self.assertEqual(cast["wb-e-person"]["sourceEntryId"], "e-person")
        self.assertEqual(cast[manual["id"]]["sourceKind"], "manual"); self.assertIn("夜班员", cast[manual["id"]]["description"])
        titles = [e["title"] for e in cfg["lore"]]
        self.assertIn("人物｜顾临", titles); self.assertIn("旧港规则", titles); self.assertIn("潮汐", titles)
        self.assertNotIn("人物｜副卡人物", titles, "secondary card's worldbook must not enter primary world tree")
        self.assertIn("人物｜传闻", titles, "marked other is still ordinary lore, just never an actor")
        self.assertNotIn("传闻", {c["name"] for c in cfg["cast"]})
        self.assertNotIn("副卡私密设定", json.dumps(cfg, ensure_ascii=False))
        self.assertNotIn("sk-cast-default", json.dumps(cfg, ensure_ascii=False)); self.assertNotIn("sk-cast-alt", json.dumps(cfg, ensure_ascii=False))
        self.assertEqual(cfg["resolvedRoutes"]["character"]["configId"], self.cfg_a["id"])
        self.assertEqual(cfg["actorRoutes"]["actor-a"]["configId"], self.cfg_a["id"]); self.assertEqual(cfg["actorRoutes"]["actor-a"]["model"], "mock-a")
        self.assertEqual(cfg["actorRoutes"]["actor-b"]["configId"], self.cfg_b["id"]); self.assertEqual(cfg["actorRoutes"]["actor-b"]["model"], "mock-b")
        self.assertEqual(cfg["actorRoutes"]["wb-e-person"]["configId"], self.cfg_a["id"]); self.assertEqual(cfg["actorRoutes"][manual["id"]]["model"], "mock-a")
        self.assertEqual(cfg["actorProvenance"]["actor-b"]["configId"], self.cfg_b["id"])
        events = self.service.get_events(sid, 0, 50)["events"]
        self.assertEqual(events[0]["type"], "scene.open"); self.assertIn("旅人推门", events[0]["payload"]["openingText"]); self.assertEqual(events[0]["payload"]["worldTree"]["cardId"], "main-card")
        world = self.service.get_world(sid)["world"]
        self.assertEqual(set(world["characters"]) - {"player"}, set(cast))
        self.service.submit_command(sid, "player.act", {"content": "我把湿透的伞靠在门边。"}, "cast-cmd-1")
        done = wait_until(lambda: (lambda x: x if x["status"] in ("waiting_player", "error", "exhausted") else None)(self.service.get_session(sid)), timeout=12, message="card show did not settle")
        self.assertEqual(done["status"], "waiting_player", done.get("error"))
        self.assertEqual(done["worldTick"], 1)
        calls = list(reversed(self.service.get_calls(sid, 500)))
        char_calls = [c for c in calls if c["role"] == "character" and c["status"] == "ok"]
        self.assertEqual({c["actorId"] for c in char_calls}, set(cast))
        cmap = {c["actorId"]: c for c in char_calls}
        self.assertEqual((cmap["actor-b"]["configId"], cmap["actor-b"]["model"]), (self.cfg_b["id"], "mock-b"))
        self.assertEqual((cmap["actor-a"]["configId"], cmap["actor-a"]["model"]), (self.cfg_a["id"], "mock-a"))
        self.assertEqual(cmap["actor-b"]["configVersion"], cfg["actorProvenance"]["actor-b"]["configVersion"])
        self.assertEqual(cmap["wb-e-person"]["configId"], self.cfg_a["id"]); self.assertEqual(cmap[manual["id"]]["configId"], self.cfg_a["id"])
        narr_calls = [c for c in calls if c["role"] == "narrator" and c["status"] == "ok"]
        self.assertEqual(len(narr_calls), 1); self.assertEqual(narr_calls[0]["configId"], self.cfg_a["id"])
        reqs = ShowMockHandler.requests
        req_b = next(r for r in reqs if r["role"] == "character" and r["actor"] == "actor-b")
        req_a = next(r for r in reqs if r["role"] == "character" and r["actor"] == "actor-a")
        req_n = next(r for r in reqs if r["role"] == "narrator")
        self.assertEqual(req_b["payload"]["model"], "mock-b"); self.assertEqual(req_a["payload"]["model"], "mock-a")
        sys_b = req_b["payload"]["messages"][0]["content"]; sys_a = req_a["payload"]["messages"][0]["content"]
        self.assertIn("守夜人", sys_b); self.assertNotIn("B独占系统提示", sys_b); self.assertNotIn("B不该出现的开场", sys_b); self.assertNotIn("B独占场景", sys_b)
        self.assertNotIn("B独占系统提示", sys_a)
        self.assertIn("问答助手", sys_a)
        sys_n = req_n["payload"]["messages"][0]["content"]
        self.assertIn("主卡「旧港主卡」是开场、世界设定与叙述气质的唯一主来源", sys_n); self.assertNotIn("副卡私密设定", sys_n); self.assertNotIn("B不该出现的开场", sys_n)
        self.assertIn("不要把推动剧情的责任用提问丢回给玩家", sys_n)
        narr = next(e for e in self.service.get_events(sid, 0, 200)["events"] if e["type"] == "narrative.committed")
        self.assertIn("铜灯亮起", narr["payload"]["text"]); self.assertEqual(narr["payload"]["provenance"]["configId"], self.cfg_a["id"])
        actions = {cid: ch.get("lastAction") for cid, ch in self.service.get_world(sid)["world"]["characters"].items()}
        self.assertEqual(actions["actor-b"], "转身扣紧门闩"); self.assertEqual(actions["actor-a"], "点亮柜台上的铜灯")
        self.assertEqual(actions["wb-e-person"], "从钟楼楼梯走下"); self.assertEqual(actions[manual["id"]], "翻开潮湿的登记簿")

    def test_04_deferential_question_retries_into_proactive_action(self):
        self.configure(maxAutoBeats=1, decisionRetries=1)
        actor = "actor-a"
        ShowMockHandler.reset(outputs={actor: [
            {"intent": "speak", "emotion": "calm", "dialogue": "你想让我怎么做？", "action": ""},
            {"intent": "act", "emotion": "guarded", "action": "主动推开北侧的木窗，让雨声灌进来", "dialogue": ""},
        ]}, defaults={actor: {"intent": "act", "action": "主动整理灯芯", "emotion": "calm"}}, chunks=["她没有等你吩咐，径直推开了木窗。"])
        s = self.service.create_session({"engine": "world", "primaryCardId": "main-card", "actorIds": [actor], "title": "自主推进测试", "player": {"name": "旅人"}, "scene": {"title": "第一幕", "location": "旧港档案馆", "timeLabel": "夜", "description": "灯影摇曳。"}})
        self.assertTrue(_is_idle_question({"intent": "speak", "dialogue": "你想让我怎么做？", "action": ""}))
        self.assertFalse(_is_idle_question({"intent": "speak", "dialogue": "你想让我怎么做？", "action": "已经伸手去拿钥匙"}))
        self.service.submit_command(sid := s["id"], "player.act", {"content": "我沉默地看着她。"}, "idle-question-retry")
        done = wait_until(lambda: (lambda x: x if x["status"] in ("waiting_player", "error", "exhausted") else None)(self.service.get_session(sid)), timeout=12, message="retry did not settle")
        self.assertEqual(done["status"], "waiting_player", done.get("error"))
        actor_reqs = [r for r in ShowMockHandler.requests if r["role"] == "character" and r["actor"] == actor]
        self.assertEqual(len(actor_reqs), 2, "deferential question should consume a validation retry, then settle the concrete action")
        self.assertIn("不要用问题把剧情推进责任交还玩家", actor_reqs[1]["payload"]["messages"][1]["content"])
        self.assertIn("问答助手", actor_reqs[0]["payload"]["messages"][0]["content"])
        self.assertNotIn("（自由发挥）", actor_reqs[0]["payload"]["messages"][0]["content"])
        self.assertEqual(self.service.get_world(sid)["world"]["characters"][actor]["lastAction"], "主动推开北侧的木窗，让雨声灌进来")
        calls = [c for c in reversed(self.service.get_calls(sid, 100)) if c["role"] == "character" and c["actorId"] == actor]
        self.assertEqual([c["status"] for c in calls], ["ok", "ok"])

    def test_05_plain_story_text_sanitizes_html_and_render_opening_replaces_macros(self):
        # Ordinary plain text keeps markdown punctuation; only CRLF, trailing spaces and excess blank lines normalize.
        plain = "第一段。\r\n\r\n\r\n**第二段**  \r\n> 引用 & 符号\r\n"
        self.assertEqual(plain_story_text(plain), "第一段。\n\n**第二段**\n> 引用 & 符号")
        self.assertEqual(plain_story_text(""), ""); self.assertEqual(plain_story_text(None), "")
        self.assertEqual(plain_story_text("abcdef", 3), "abc")
        self.assertEqual(len(plain_story_text("<p>" + "字" * 9000 + "</p>")), 6000, "default story text is bounded to 6000 chars")
        self.assertEqual(len(plain_story_text("<p>" + "字" * 9000 + "</p>", 120)), 120)

        rich = (
            '<!DOCTYPE html><html><head><title>不该出现的标题</title><style>.leak{color:red}</style>'
            '<script>var leak="不该出现的脚本";</script></head><body>'
            '<div class="wrap" style="margin:12px;color:red" data-x="a > b">'
            '<h1>雨夜 &amp; 来客</h1>'
            '<!-- 不该出现的注释 -->'
            '<p>第一段：{{user}}推门，&nbsp;“你来了？” &lt;b&gt;不是标签&lt;/b&gt;，5 &lt; 10。</p>'
            '<p>第二段：<b>{{char}}</b>抬头，<span style="color:blue">灯影</span>摇晃。</p>'
            '<ul><li>线索一</li><li>线索二</li></ul>'
            '<blockquote><p>引用 &quot;旧约&quot; &#39;第一行&#39;</p></blockquote>'
            '<pre>第一行  两个空格\n第二行</pre>'
            '<hr><p>最后一行<br>换行之后</p></div></body></html>'
        )
        expected = (
            "雨夜 & 来客\n\n"
            "第一段：旅人推门， “你来了？” <b>不是标签</b>，5 < 10。\n\n"
            "第二段：守夜人抬头，灯影摇晃。\n\n"
            "线索一\n\n线索二\n\n"
            "引用 \"旧约\" '第一行'\n\n"
            "第一行  两个空格\n第二行\n\n"
            "最后一行\n换行之后"
        )
        rendered = _render_opening(rich, "旅人", "守夜人")
        self.assertEqual(rendered, expected, "HTML becomes readable paragraphs; entities decode (including escaped <b> as literal text); macros are replaced")
        for forbidden in ("<div", "<h1", "<p>", "<li", "</li", "<ul", "<blockquote", "<pre", "<span", "<script", "<style", "<title", "style=", "color:red", "margin:12px", "color:blue", ".leak", "var leak", "不该出现", "<!--", "{{", "}}"):
            self.assertNotIn(forbidden, rendered, f"rich opening leaked markup/CSS/script/comment/macro {forbidden!r}")

        # Quoted '>' inside an attribute, raw script/style, comments, stray/unclosed tags and a missing </head>.
        malformed = '<div title="a > b" style="color:red;content:\'</div>\'">前文<script>var leak = "<p>脚本不该出现</p>";</script><p>中段 &amp; 继续<em>强调'
        self.assertEqual(plain_story_text(malformed), "前文\n中段 & 继续强调")
        self.assertEqual(plain_story_text('<p>开头</p><script>alert("x");'), "开头", "an unclosed script never leaks as story text")
        self.assertEqual(plain_story_text('<head><title>隐藏</title><body><p>可见 &amp; 正常</p>'), "可见 & 正常", "missing </head> does not swallow the body")
        self.assertEqual(plain_story_text("前文<style>.x{color:red}</style>后文"), "前文后文")

        self.assertEqual(_render_opening("雨落在钟楼，{{user}}推门。", "旅人", "旧港主卡"), "雨落在钟楼，旅人推门。")
        self.assertEqual(_render_opening("**{{ char }}** 看向 <user>，<BOT>点头。", "旅人", "守夜人"), "**守夜人** 看向 旅人，守夜人点头。")
        self.assertEqual(_render_opening("仍是原文\r\n\r\n\r\n第二段  ", "旅人", "守夜人"), "仍是原文\n\n第二段")
        self.assertEqual(len(_render_opening("<div>" + "字" * 9000 + "</div>", "旅人", "守夜人")), 6000)
        self.assertEqual(_render_opening("", "旅人", "守夜人"), "")

    def test_06_new_session_from_rich_html_first_mes_stores_plain_opening(self):
        self.configure()
        rich_first = (
            '<div class="opening" style="color:#333;line-height:1.8">'
            '<script>window.__leak = "脚本密文";</script><style>.opening{background:red}</style>'
            '<!-- 注释密文 -->'
            '<h2>雨夜 &amp; 铜灯</h2>'
            '<p>{{user}}推门，<b>{{char}}</b>抬起头，&nbsp;“你来了。”</p>'
            '<p>第二段&nbsp;继续&amp;收束。</p>'
            '</div>'
        )
        self.repo.create_character({"id": "rich-opening", "name": "旧港守夜人", "description": "掌管铜灯的人。", "firstMes": rich_first, "stageActor": False})
        session = self.service.create_session({"engine": "world", "title": "富文本开场", "primaryCardId": "rich-opening", "actorIds": ["actor-a"], "player": {"name": "旅人", "description": "带着雨气的访客。"}, "scene": {"title": "第一幕 · 雨夜", "location": "旧港档案馆", "timeLabel": "夜", "description": "铜灯照着柜台一角。"}})
        sid = session["id"]
        expected = "雨夜 & 铜灯\n\n旅人推门，旧港守夜人抬起头， “你来了。”\n\n第二段 继续&收束。"
        opening = session["config"]["worldTree"]["openingText"]
        self.assertEqual(opening, expected)
        for forbidden in ("<div", "<h2", "<p>", "<b>", "<script", "<style", "style=", "color:", "background:", "window.__leak", "脚本密文", "注释密文", "<!--", "{{", "}}", "<"):
            self.assertNotIn(forbidden, opening, f"stored opening leaks {forbidden!r}")
        events = self.service.get_events(sid, 0, 50)["events"]
        scene_open = next(e for e in events if e["type"] == "scene.open")
        self.assertEqual(scene_open["payload"]["openingText"], opening, "streamed opening is the same plain text as the stored worldTree opening")


if __name__ == "__main__":
    unittest.main()
