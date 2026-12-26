"""Scale and isolation checks for lazy stage-cast discovery.

Everything is generated in a TemporaryDirectory and served from an in-process
Repo/StageService; nothing here talks to a model provider or touches data/.
"""
from __future__ import annotations

import json
import tempfile
import time
import unittest

from backend.database.repo import Repo
from backend.stage.service import StageService

CARD_COUNT = 160
ACTIVE_CARD_INDICES = (0, 37, 123, 159)
BIG_BOOK_ID = "book-big"
BIG_BOOK_NAME = "大世界书 · 人物库"
BIG_ROLE_COUNT = 180
SECOND_BOOK_ID = "book-second"
SECOND_BOOK_NAME = "次世界书 · 群像"
SECOND_ROLE_COUNT = 80
SMALL_BOOKS = (
    ("book-small-12", "雾港群像 · 十二人", 12, "群像"),
    ("book-small-08", "灯塔值守 · 八人", 8, "灯塔"),
    ("book-small-05", "夜行列车 · 五人", 5, "夜行"),
    ("book-small-03", "雪原牧歌 · 三人", 3, "雪原"),
    ("book-small-01", "孤岛来客 · 一人", 1, "孤岛"),
)
LINKED_BOOK_ID = "book-linked-087"
LINKED_BOOK_NAME = "典藏角色087 · 随身世界书"
LINKED_BOOK_COUNT = 2
LINKED_CARD_ID = "card-087"
EXPECTED_BOOK_COUNTS = {
    BIG_BOOK_ID: BIG_ROLE_COUNT,
    SECOND_BOOK_ID: SECOND_ROLE_COUNT,
    **{bid: count for bid, _name, count, _prefix in SMALL_BOOKS},
    LINKED_BOOK_ID: LINKED_BOOK_COUNT,
}
EXPECTED_WORLDBOOK_TOTAL = BIG_ROLE_COUNT + SECOND_ROLE_COUNT + sum(count for _bid, _name, count, _prefix in SMALL_BOOKS) + LINKED_BOOK_COUNT

# Raw-only sentinels sit in HTML comments so plain-text previews never include them,
# while any compact response that leaks a raw body is caught immediately.
HEAVY_CARD_MARKER = "PERF-CARD-HEAVY-RAW-BODY-SENTINEL"
HEAVY_LORE_MARKER = "PERF-LORE-HEAVY-RAW-BODY-SENTINEL"


def _card_id(index: int) -> str:
    return f"card-{index:03d}"


def _active_card_ids() -> set[str]:
    return {_card_id(i) for i in ACTIVE_CARD_INDICES}


def _json_size(payload) -> int:
    return len(json.dumps(payload, ensure_ascii=False).encode("utf-8"))


def _utf8_size(text: str) -> int:
    return len(text.encode("utf-8"))


def _pack_html(head: str, paragraph: str, tail: str, target_bytes: int) -> str:
    parts = [head]
    size = _utf8_size(head)
    paragraph_size = _utf8_size(tail)
    n = 0
    while size + paragraph_size < target_bytes:
        chunk = paragraph.format(n=n)
        parts.append(chunk)
        size += _utf8_size(chunk)
        n += 1
    parts.append(tail)
    return "".join(parts)


def _make_card_opening(index: int, target_bytes: int) -> str:
    label = f"典藏角色{index:03d}"
    head = (
        '<div class="perf-opening" style="line-height:1.8">'
        '<script>window.__castPerf = "raw-opening";</script>'
        '<style>.perf-opening{color:#203040}</style>'
        f"<!-- {HEAVY_CARD_MARKER} -->"
        f"<h1>雨夜来客 · {label}</h1>"
        "<p>开场白：雨声在档案馆的石阶上回荡，&nbsp;她把铜灯放在柜台边缘，翻开了今晚第一页登记簿。</p>"
    )
    paragraph = (
        '<p style="margin:6px 0">'
        f"第{index:03d}号来客的第{{n:02d}}段手记：雨敲在旧港档案馆的窗棂上，她把潮湿的档案摊开，"
        "逐页核对姓名与旧日约定，灯火在纸页边轻轻摇晃，远处钟楼的回声穿过长廊，落在她尚未写完的批注旁。"
        "</p>"
    )
    return _pack_html(head, paragraph, "</div>", target_bytes)


def _make_card_description(index: int, target_bytes: int) -> str:
    label = f"典藏角色{index:03d}"
    head = (
        '<div class="perf-description" style="line-height:1.7">'
        f"<!-- {HEAVY_CARD_MARKER} -->"
        f"<h2>人物档案 · {label}</h2>"
        "<p>简介：她负责整理旧港档案馆的夜班登记簿，&amp;记得每一盏灯的编号与每一位来客留下的暗语。</p>"
    )
    paragraph = (
        '<p style="margin:6px 0">'
        f"第{index:03d}号人物档案的第{{n:02d}}节：她习惯把钥匙系在袖口，在潮声最高的时候检查阅览室的窗闩，"
        "把无人认领的信件按日期排好，再用铅笔在页脚写下只有自己看得懂的记号，等待下一位夜行者推门。"
        "</p>"
    )
    return _pack_html(head, paragraph, "</div>", target_bytes)


def _make_lore_content(label: str, index: int, target_bytes: int) -> str:
    head = (
        '<div class="perf-lore" style="padding:4px">'
        f"<!-- {HEAVY_LORE_MARKER} -->"
        f"<h2>{label}</h2>"
        f"<p>人物小传：{label}，旧港档案馆登记在册的夜行者，习惯把钥匙系在袖口，记得每一盏灯的编号。</p>"
    )
    paragraph = (
        '<p style="color:#334455">'
        f"第{index:03d}号人物设定第{{n:02d}}段：黄昏之后，{label}会沿着潮湿的石廊巡视旧港档案馆，"
        "核对每一扇窗闩与每一页登记簿，把潮声写进当夜的值守记录，并在钟声响起前替同伴留一盏铜灯。"
        "</p>"
    )
    return _pack_html(head, paragraph, "</div>", target_bytes)


class StageCastLazyScaleTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls._tmp = tempfile.TemporaryDirectory(prefix="lin-tavern-cast-lazy-")
        cls.metrics: dict[str, float | int | str | bool] = {
            "cards": CARD_COUNT,
            "active_cards": len(ACTIVE_CARD_INDICES),
            "worldbooks": len(EXPECTED_BOOK_COUNTS),
            "worldbook_candidates": EXPECTED_WORLDBOOK_TOTAL,
        }
        cls.service = None
        cls.repo = Repo(cls._tmp.name)
        cls.repo.init()
        cls.card_raw_sizes: dict[int, tuple[int, int]] = {}
        cls.entry_raw_sizes: dict[str, int] = {}

        seed_start = time.perf_counter()
        cls.provider = cls.repo.create_provider({
            "id": "cast-perf-provider", "name": "本地性能测试模型", "kind": "chat",
            "baseUrl": "http://127.0.0.1:9/v1", "apiKey": "sk-local-perf-not-real",
            "model": "perf-local", "timeout": 5,
        })
        cls.preset = cls.repo.create_preset({
            "id": "cast-perf-preset", "name": "性能测试预设", "mode": "Chat Completion",
            "params": {"temperature": 0.6, "max_tokens": 64}, "prompts": [],
        })
        cls.config = cls.repo.create_config({
            "id": "cast-perf-config", "name": "性能测试配置",
            "modelId": cls.provider["id"], "presetId": cls.preset["id"],
        })

        for i in range(CARD_COUNT):
            opening = _make_card_opening(i, 20_000 + (i % 5) * 4_000)
            description = _make_card_description(i, 22_000 + (i % 4) * 4_000)
            cls.card_raw_sizes[i] = (_utf8_size(opening), _utf8_size(description))
            cls.repo.create_character({
                "id": _card_id(i), "name": f"典藏角色{i:03d}", "author": "旧港档案馆",
                "description": description, "firstMes": opening,
                "personality": "沉静、细致", "scenario": "旧港档案馆的雨夜值班",
                "tags": ["群像", "档案"], "source": {"format": "性能测试卡"},
                "stageActor": i in ACTIVE_CARD_INDICES,
            })

        big_entries: list[dict] = []
        for i in range(BIG_ROLE_COUNT):
            label = f"角色{i:03d}"
            content = _make_lore_content(label, i, 2048 + (i % 4) * 512)
            cls.entry_raw_sizes[f"big:{label}"] = _utf8_size(content)
            big_entries.append({
                "id": f"big-role-{i:03d}", "title": f"人物｜{label}", "enabled": True,
                "strategy": "常驻", "content": content, "keywords": [label],
            })
        for i in range(10):
            big_entries.append({
                "id": f"big-rule-{i:02d}", "title": f"旧港规则{i:02d}", "enabled": True,
                "strategy": "常驻", "content": f"旧港潮汐守则第{i:02d}条：子夜钟声响起之前，阅览室的门必须保持关闭，潮湿的登记簿不得带出石廊。",
            })
        for i in range(6):
            label = f"停用角色{i:02d}"
            content = _make_lore_content(label, i, 2048)
            big_entries.append({
                "id": f"big-disabled-{i:02d}", "title": f"人物｜{label}", "enabled": False,
                "strategy": "常驻", "content": content, "keywords": [label],
            })
        for i in range(5):
            big_entries.append({
                "id": f"big-other-{i:02d}", "title": f"人物｜传闻{i:02d}", "enabled": True,
                "strategy": "常驻", "entityKind": "other",
                "content": f"这只是一则被明确标记为其他设定的旧港传闻第{i:02d}则，不属于可登记的演出人物。",
            })
        for i in range(2):
            label = f"静默角色{i:02d}"
            content = _make_lore_content(label, i, 2048)
            big_entries.append({
                "id": f"big-muted-{i:02d}", "title": f"人物｜{label}", "enabled": True,
                "strategy": "禁用", "content": content, "keywords": [label],
            })
        cls.repo.create_book({"id": BIG_BOOK_ID, "name": BIG_BOOK_NAME, "scopeKey": "global", "entries": big_entries})

        second_entries: list[dict] = []
        for i in range(SECOND_ROLE_COUNT):
            label = f"配角{i:03d}"
            content = _make_lore_content(label, i, 2048 + (i % 4) * 512)
            cls.entry_raw_sizes[f"second:{label}"] = _utf8_size(content)
            second_entries.append({
                "id": f"second-role-{i:03d}", "title": f"人物｜{label}", "enabled": True,
                "strategy": "常驻", "content": content, "keywords": [label],
            })
        cls.repo.create_book({"id": SECOND_BOOK_ID, "name": SECOND_BOOK_NAME, "scopeKey": "global", "entries": second_entries})

        for book_id, book_name, count, prefix in SMALL_BOOKS:
            entries: list[dict] = []
            for i in range(count):
                label = f"{prefix}人物{i:02d}"
                content = _make_lore_content(label, i, 2048 + (i % 4) * 512)
                cls.entry_raw_sizes[f"{book_id}:{label}"] = _utf8_size(content)
                entries.append({
                    "id": f"{book_id}-role-{i:02d}", "title": f"人物｜{label}", "enabled": True,
                    "strategy": "常驻", "content": content, "keywords": [label],
                })
            cls.repo.create_book({"id": book_id, "name": book_name, "scopeKey": "global", "entries": entries})

        # One library card owns a character-scoped worldbook; its candidates stay lazily discoverable, never auto-enrolled.
        linked_entries: list[dict] = []
        for i in range(LINKED_BOOK_COUNT):
            label = f"随行密友{i:02d}"
            content = _make_lore_content(label, i, 2048 + i * 512)
            cls.entry_raw_sizes[f"{LINKED_BOOK_ID}:{label}"] = _utf8_size(content)
            linked_entries.append({"id": f"{LINKED_BOOK_ID}-role-{i:02d}", "title": f"人物｜{label}", "enabled": True, "strategy": "常驻", "content": content, "keywords": [label]})
        linked_entries.append({"id": f"{LINKED_BOOK_ID}-rule-00", "title": "随身守则", "enabled": True, "strategy": "常驻", "content": "铜灯熄灭之前，不要替陌生人登记姓名。"})
        linked_entries.append({"id": f"{LINKED_BOOK_ID}-disabled-00", "title": "人物｜停用随从", "enabled": False, "strategy": "常驻", "content": _make_lore_content("停用随从", 0, 2048)})
        cls.repo.create_book({"id": LINKED_BOOK_ID, "name": LINKED_BOOK_NAME, "scopeKey": "character", "linkedCharId": LINKED_CARD_ID, "entries": linked_entries})

        cls.service = StageService(cls.repo)
        cls.metrics["seed_s"] = round(time.perf_counter() - seed_start, 3)
        cls.metrics["raw_card_bytes"] = sum(first + desc for first, desc in cls.card_raw_sizes.values())
        cls.metrics["raw_worldbook_bytes"] = sum(cls.entry_raw_sizes.values())

    @classmethod
    def tearDownClass(cls):
        try:
            if cls.service is not None:
                cls.service.shutdown()
        finally:
            if getattr(cls, "_tmp", None) is not None:
                cls._tmp.cleanup()
            if getattr(cls, "metrics", None) is not None:
                print("\n[cast-lazy metrics] " + json.dumps(cls.metrics, ensure_ascii=False, sort_keys=True), flush=True)

    def _record(self, name: str, began: float, payload=None) -> float:
        elapsed = time.perf_counter() - began
        self.__class__.metrics[f"{name}_s"] = round(elapsed, 4)
        if payload is not None:
            self.__class__.metrics[f"{name}_bytes"] = _json_size(payload)
        return elapsed

    def test_00_fixture_is_realistically_large(self):
        self.assertEqual(len(self.card_raw_sizes), CARD_COUNT)
        for i, (opening_bytes, description_bytes) in self.card_raw_sizes.items():
            self.assertGreaterEqual(opening_bytes, 20_000, f"card {i} opening too small: {opening_bytes}")
            self.assertLessEqual(opening_bytes, 40_000, f"card {i} opening too large: {opening_bytes}")
            self.assertGreaterEqual(description_bytes, 20_000, f"card {i} description too small: {description_bytes}")
            self.assertLessEqual(description_bytes, 40_000, f"card {i} description too large: {description_bytes}")
        self.assertGreater(sum(a + b for a, b in self.card_raw_sizes.values()), 8 * 1024 * 1024, "card library should span multiple MB of raw HTML")
        self.assertEqual(len(self.entry_raw_sizes), EXPECTED_WORLDBOOK_TOTAL)
        for key, size in self.entry_raw_sizes.items():
            self.assertGreaterEqual(size, 2048, f"worldbook content too small: {key}={size}")
            self.assertLessEqual(size, 4096, f"worldbook content too large: {key}={size}")
        self.assertEqual(len(EXPECTED_BOOK_COUNTS), 8)

    def test_01_snapshot_returns_only_explicit_active_cards_with_small_payload(self):
        started = time.perf_counter()
        snap = self.service.cast.snapshot()
        elapsed = self._record("snapshot", started, snap)
        size = _json_size(snap)
        dump = json.dumps(snap, ensure_ascii=False)
        expected_ids = _active_card_ids()

        self.assertFalse("cards" in snap, f"active roster must not embed the whole card library; payload={size} bytes")
        item_ids = [a["id"] for a in snap["items"]]
        self.assertEqual(len(item_ids), len(set(item_ids)), f"duplicate active items: {item_ids}")
        self.assertEqual(set(item_ids), expected_ids, f"snapshot active ids mismatch; payload={size} bytes, elapsed={elapsed:.3f}s")
        self.assertFalse(any(i.startswith("wb-") for i in item_ids), "worldbook candidates must not be auto-enrolled")
        self.assertTrue(all(a["kind"] == "card" for a in snap["items"]), f"unexpected actor kinds: {[a['kind'] for a in snap['items']]}")
        self.assertEqual(snap["counts"], {"total": len(expected_ids), "enabled": len(expected_ids), "card": len(expected_ids), "worldbook": 0, "manual": 0, "independentModels": 0})
        self.assertFalse(HEAVY_CARD_MARKER in dump, f"snapshot leaks raw card HTML; payload={size} bytes, elapsed={elapsed:.3f}s")
        self.assertFalse("<div" in dump.lower(), f"snapshot leaks raw card markup; payload={size} bytes, elapsed={elapsed:.3f}s")
        self.assertFalse("style=" in dump.lower(), f"snapshot leaks raw card styles; payload={size} bytes, elapsed={elapsed:.3f}s")
        self.assertLess(size, 20 * 1024, f"snapshot too large: {size} bytes for {len(item_ids)} active actors; elapsed={elapsed:.3f}s")
        self.assertLess(elapsed, 2.0, f"snapshot took {elapsed:.3f}s (budget 2s); payload={size} bytes")

    def test_02_sources_is_compact_and_counts_are_exact(self):
        started = time.perf_counter()
        sources = self.service.cast.sources()
        elapsed = self._record("sources", started, sources)
        size = _json_size(sources)
        dump = json.dumps(sources, ensure_ascii=False)

        self.assertTrue(sources["cards"]["requiresQuery"], "card discovery must require a manual query")
        self.assertEqual(sources["cards"]["total"], CARD_COUNT, f"card total mismatch; payload={size} bytes")
        self.assertEqual(sources["cards"]["active"], len(ACTIVE_CARD_INDICES), "only explicitly active cards count as active")
        books = {book["id"]: book for book in sources["worldbooks"]}
        self.assertEqual(set(books), set(EXPECTED_BOOK_COUNTS), f"books with eligible characters mismatch; payload={size} bytes")
        for book_id, expected in EXPECTED_BOOK_COUNTS.items():
            with self.subTest(book=book_id):
                self.assertEqual(books[book_id]["characterCount"], expected, f"{book_id} detected count; payload={size} bytes")
                self.assertEqual(books[book_id]["activeCount"], 0, f"{book_id} must not auto-enroll candidates")
        self.assertEqual(sources["worldbookCharacterTotal"], EXPECTED_WORLDBOOK_TOTAL, "worldbook character total mismatch")
        self.assertEqual(sources["worldbookActiveTotal"], 0, "worldbook candidates must start inactive")
        self.assertEqual(sources["manual"], {"active": 0})
        for forbidden in (HEAVY_CARD_MARKER, HEAVY_LORE_MARKER, "firstMes", "first_mes", "previewText", '<div', "style="):
            self.assertNotIn(forbidden, dump, f"sources leaks heavy field {forbidden!r}; payload={size} bytes")
        self.assertLess(size, 20 * 1024, f"sources too large: {size} bytes; elapsed={elapsed:.3f}s")
        self.assertLess(elapsed, 3.0, f"sources took {elapsed:.3f}s (budget 3s); payload={size} bytes")

    def test_03_search_cards_query_gated_compact_and_literal(self):
        empty = self.service.cast.search_cards("")
        self.assertEqual(empty["items"], [], "empty query must not list cards")
        self.assertTrue(empty["requiresQuery"])
        self.assertEqual(self.service.cast.search_cards("   ")["items"], [], "whitespace-only query must not list cards")

        started = time.perf_counter()
        unique = self.service.cast.search_cards("角色123", limit=5)
        elapsed = self._record("search_unique", started, unique)
        size = _json_size(unique)
        dump = json.dumps(unique, ensure_ascii=False)
        self.assertEqual([item["id"] for item in unique["items"]], [_card_id(123)], f"unique search should return only card-123; payload={size} bytes")
        self.assertEqual((unique["returned"], unique["limit"], unique["hasMore"], unique["requiresQuery"]), (1, 5, False, False))
        self.assertTrue(unique["items"][0]["stageActor"], "the matched card is one of the explicitly active cards")
        self.assertNotIn("firstMesText", unique["items"][0])
        self.assertNotIn("summary", unique["items"][0])
        for forbidden in (HEAVY_CARD_MARKER, "firstMes", "description", "previewText", "<div", "style="):
            self.assertNotIn(forbidden, dump, f"search result leaks {forbidden!r}")
        self.assertLess(size, 8 * 1024, f"single-card search payload too large: {size} bytes; elapsed={elapsed:.3f}s")
        self.assertLess(elapsed, 2.0, f"unique search took {elapsed:.3f}s (budget 2s); payload={size} bytes")

        started = time.perf_counter()
        generic = self.service.cast.search_cards("角色", limit=5)
        elapsed_generic = self._record("search_generic", started, generic)
        size_generic = _json_size(generic)
        self.assertEqual(generic["limit"], 5)
        self.assertEqual(generic["returned"], 5)
        self.assertEqual(len(generic["items"]), 5, f"generic search must respect limit=5; payload={size_generic} bytes")
        self.assertEqual(len({item["id"] for item in generic["items"]}), 5, "generic search rows must be distinct")
        self.assertTrue(generic["hasMore"], "160 matching cards with limit 5 must report hasMore")
        self.assertTrue(all(item["name"].startswith("典藏角色") for item in generic["items"]), "generic search rows should be compact card matches")
        self.assertLess(size_generic, 8 * 1024, f"generic search payload too large: {size_generic} bytes; elapsed={elapsed_generic:.3f}s")
        self.assertLess(elapsed_generic, 2.0, f"generic search took {elapsed_generic:.3f}s (budget 2s); payload={size_generic} bytes")

        for wildcard in ("%", "_", "%_", "%%"):
            with self.subTest(query=wildcard):
                literal = self.service.cast.search_cards(wildcard, limit=5)
                self.assertEqual(literal["items"], [], f"wildcard {wildcard!r} must be matched literally, not everything")
                self.assertFalse(literal["hasMore"])
        self.assertEqual(self.service.cast.search_cards("不存在的典藏人物")["items"], [])

    def test_04_card_detail_is_bounded_plain_text(self):
        target = _card_id(87)
        started = time.perf_counter()
        detail = self.service.cast.card_detail(target)
        elapsed = self._record("card_detail", started, detail)
        size = _json_size(detail)
        preview = detail["previewText"]
        opening = detail["firstMesText"]
        combined = preview + "\n" + opening

        self.assertEqual(detail["id"], target)
        self.assertEqual(detail["kind"], "card")
        self.assertTrue(detail["firstMesTruncated"], "multi-10KB opening must be reported truncated")
        self.assertTrue(preview, "preview should contain plain text")
        self.assertTrue(opening, "opening should contain plain text")
        self.assertLessEqual(len(preview), 260, f"previewText not bounded: {len(preview)} chars")
        self.assertLessEqual(len(opening), 260, f"firstMesText not bounded: {len(opening)} chars")
        self.assertIn("人物档案 · 典藏角色087", preview, "plain-text preview should come from the card description")
        self.assertIn("雨夜来客 · 典藏角色087", opening, "plain-text opening should come from firstMes")
        self.assertNotIn(HEAVY_CARD_MARKER, combined, "raw-only sentinel leaked into plain text")
        linked = detail["linkedBooks"]
        self.assertEqual(linked, [{
            "id": LINKED_BOOK_ID, "name": LINKED_BOOK_NAME, "scopeKey": "character", "linkedCharId": target,
            "characterCount": LINKED_BOOK_COUNT, "activeCount": 0,
        }], "detail lists only the compact summary of the card's linked worldbook with exact eligible/active counts")
        self.assertEqual(detail["bookCount"], len(linked), "bookCount mirrors linkedBooks, not raw character links")
        self.assertEqual(linked[0]["characterCount"], 2, "two enabled detected people; the rule and disabled entry are not candidates")
        detail_dump = json.dumps(detail, ensure_ascii=False)
        for unrelated in (BIG_BOOK_ID, BIG_BOOK_NAME, SECOND_BOOK_ID, SECOND_BOOK_NAME, "book-small-", "book-second", "book-big"):
            self.assertNotIn(unrelated, detail_dump, f"card detail lists an unrelated book {unrelated!r}")
        for forbidden in (HEAVY_CARD_MARKER, HEAVY_LORE_MARKER, "<div", "style=", "<script", "<style", "window.__castPerf", '"entries"', '"content"', "随行密友", "随身守则", "停用随从", "人物｜"):
            self.assertNotIn(forbidden, detail_dump, f"card_detail leaks raw markup or candidate data {forbidden!r}; payload={size} bytes")
        for forbidden in ("<div", "style=", "<script", "<style", "window.__castPerf"):
            self.assertNotIn(forbidden, combined.lower(), f"card_detail leaks raw markup {forbidden!r}")
        self.assertNotIn("<", combined, "card detail preview/opening should be plain text without tags")
        # Enabling one linked candidate is explicit opt-in: activeCount reflects it, while listing the card never enrolls anyone.
        added = self.service.cast.update_actor(f"wb-{LINKED_BOOK_ID}-role-00", {"enabled": True})
        self.assertTrue(added["enabled"])
        active_detail = self.service.cast.card_detail(target)
        self.assertEqual((active_detail["linkedBooks"][0]["characterCount"], active_detail["linkedBooks"][0]["activeCount"]), (LINKED_BOOK_COUNT, 1))
        self.assertEqual([b["activeCount"] for b in self.service.cast.sources()["worldbooks"] if b["id"] == LINKED_BOOK_ID], [1])
        self.service.cast.update_actor(f"wb-{LINKED_BOOK_ID}-role-00", {"enabled": False})
        self.assertEqual(self.service.cast.card_detail(target)["linkedBooks"][0]["activeCount"], 0)
        self.assertEqual(self.service.cast.sources()["worldbookActiveTotal"], 0, "card detail lookup never auto-enables actors")
        self.assertLess(size, 8 * 1024, f"single card detail payload unexpectedly large: {size} bytes")
        self.assertLess(elapsed, 2.0, f"card_detail took {elapsed:.3f}s (budget 2s); payload={size} bytes")

    def test_05_worldbook_candidates_isolated_paginated_filtered(self):
        started = time.perf_counter()
        page1 = self.service.cast.list_worldbook_characters(BIG_BOOK_ID, limit=12)
        elapsed = self._record("bigbook_page1", started, page1)
        size = _json_size(page1)
        dump = json.dumps(page1, ensure_ascii=False)
        ids1 = [item["id"] for item in page1["items"]]
        expected_first = [f"wb-big-role-{i:03d}" for i in range(12)]

        self.assertEqual(page1["bookId"], BIG_BOOK_ID)
        self.assertEqual(page1["bookName"], BIG_BOOK_NAME)
        self.assertEqual((page1["total"], page1["matched"]), (BIG_ROLE_COUNT, BIG_ROLE_COUNT), "only enabled detected role entries count")
        self.assertEqual((page1["offset"], page1["limit"], page1["hasMore"]), (0, 12, True))
        self.assertEqual(len(page1["items"]), 12, f"page should contain limit=12 candidates; payload={size} bytes")
        self.assertEqual(ids1, expected_first, "candidates should preserve entry order for the detected roles")
        self.assertEqual([item["name"] for item in page1["items"]], [f"角色{i:03d}" for i in range(12)])
        for item in page1["items"]:
            with self.subTest(candidate=item["id"]):
                self.assertEqual(item["kind"], "worldbook")
                self.assertEqual(item["bookId"], BIG_BOOK_ID)
                self.assertEqual(item["bookName"], BIG_BOOK_NAME)
                self.assertFalse(item["enabled"], "discovered candidates must start inactive")
                self.assertIsNone(item["configId"])
                self.assertNotIn("content", item)
                self.assertNotIn("summary", item)
                self.assertNotIn("firstMes", item)
                self.assertNotIn("description", item)
                self.assertTrue(item["teaser"], "candidate should carry a tiny plain teaser")
                self.assertLessEqual(len(item["teaser"]), 56, f"teaser not bounded: {len(item['teaser'])} chars")
                self.assertNotIn("<", item["teaser"])
                self.assertNotIn("style=", item["teaser"].lower())
                self.assertNotIn(HEAVY_LORE_MARKER, item["teaser"])
        for forbidden in (HEAVY_LORE_MARKER, HEAVY_CARD_MARKER, "<div", "style=", '"content"', '"summary"', '"firstMes"'):
            self.assertNotIn(forbidden, dump, f"worldbook candidates leak heavy field {forbidden!r}; payload={size} bytes")
        self.assertLess(size, 12 * 1024, f"worldbook page too large: {size} bytes for 12 candidates; elapsed={elapsed:.3f}s")

        started = time.perf_counter()
        page2 = self.service.cast.list_worldbook_characters(BIG_BOOK_ID, offset=12, limit=12)
        self._record("bigbook_page2", started, page2)
        ids2 = [item["id"] for item in page2["items"]]
        self.assertEqual(len(ids2), 12)
        self.assertEqual((page2["offset"], page2["total"], page2["matched"], page2["hasMore"]), (12, BIG_ROLE_COUNT, BIG_ROLE_COUNT, True))
        self.assertEqual(ids2, [f"wb-big-role-{i:03d}" for i in range(12, 24)])
        self.assertNotEqual(ids1, ids2, "next page must not repeat the first page")
        self.assertTrue(set(ids1).isdisjoint(ids2), f"pages overlap: {set(ids1) & set(ids2)}")
        self.assertEqual([item["name"] for item in page2["items"]], [f"角色{i:03d}" for i in range(12, 24)])

        # A second drawer only returns its own book's actors and never names from the big book.
        started = time.perf_counter()
        second = self.service.cast.list_worldbook_characters(SECOND_BOOK_ID, limit=12)
        elapsed_second = self._record("secondbook_page1", started, second)
        second_dump = json.dumps(second, ensure_ascii=False)
        expected_second_names = {f"配角{i:03d}" for i in range(SECOND_ROLE_COUNT)}
        big_only_names = {f"角色{i:03d}" for i in range(BIG_ROLE_COUNT)}
        self.assertEqual(second["bookId"], SECOND_BOOK_ID)
        self.assertEqual(second["bookName"], SECOND_BOOK_NAME)
        self.assertEqual((second["total"], second["matched"], len(second["items"]), second["hasMore"]), (SECOND_ROLE_COUNT, SECOND_ROLE_COUNT, 12, True))
        for item in second["items"]:
            with self.subTest(isolated=item["id"]):
                self.assertEqual(item["bookId"], SECOND_BOOK_ID)
                self.assertTrue(item["id"].startswith("wb-second-role-"), item["id"])
                self.assertIn(item["name"], expected_second_names)
                self.assertNotIn(item["name"], big_only_names)
                self.assertNotIn("content", item)
                self.assertNotIn("summary", item)
                self.assertLessEqual(len(item["teaser"]), 56)
        self.assertNotIn(BIG_BOOK_NAME, second_dump)
        self.assertNotIn("wb-big-", second_dump)
        self.assertNotIn(HEAVY_LORE_MARKER, second_dump)
        self.assertNotIn("<div", second_dump.lower())
        self.assertLess(_json_size(second), 12 * 1024, f"second book page too large; elapsed={elapsed_second:.3f}s")

        seen_second_ids: list[str] = []
        for offset in (0, 50):
            page = self.service.cast.list_worldbook_characters(SECOND_BOOK_ID, offset=offset, limit=50)
            seen_second_ids.extend(item["id"] for item in page["items"])
            self.assertEqual(page["total"], SECOND_ROLE_COUNT)
            self.assertEqual(page["hasMore"], offset == 0)
            for item in page["items"]:
                self.assertEqual(item["bookId"], SECOND_BOOK_ID)
                self.assertIn(item["name"], expected_second_names)
                self.assertNotIn(item["name"], big_only_names)
        self.assertEqual(len(seen_second_ids), SECOND_ROLE_COUNT)
        self.assertEqual(len(set(seen_second_ids)), SECOND_ROLE_COUNT, "walking second-book pages should yield each actor once")

        # Query filtering is scoped inside the selected book and skips excluded entries.
        filtered = self.service.cast.list_worldbook_characters(BIG_BOOK_ID, query="角色123", limit=12)
        self.assertEqual([item["name"] for item in filtered["items"]], ["角色123"])
        self.assertEqual((filtered["total"], filtered["matched"], filtered["hasMore"]), (1, 1, False))
        paginated = self.service.cast.list_worldbook_characters(BIG_BOOK_ID, query="角色17", offset=0, limit=5)
        self.assertEqual((paginated["total"], paginated["matched"], len(paginated["items"]), paginated["hasMore"]), (10, 10, 5, True), "角色17 should match 170-179 only")
        self.assertEqual([item["name"] for item in paginated["items"]], [f"角色{i}" for i in range(170, 175)])
        paginated_next = self.service.cast.list_worldbook_characters(BIG_BOOK_ID, query="角色17", offset=5, limit=5)
        self.assertEqual([item["name"] for item in paginated_next["items"]], [f"角色{i}" for i in range(175, 180)])
        self.assertFalse(paginated_next["hasMore"])
        self.assertTrue(set(item["id"] for item in paginated["items"]).isdisjoint(item["id"] for item in paginated_next["items"]))
        for query in ("配角001", "停用角色", "传闻", "旧港规则", "静默角色", "不存在"):
            with self.subTest(excluded=query):
                result = self.service.cast.list_worldbook_characters(BIG_BOOK_ID, query=query, limit=12)
                self.assertEqual(result["items"], [], f"query {query!r} should not cross books or return filtered entries")
                self.assertEqual((result["total"], result["matched"], result["hasMore"]), (0, 0, False))
        self.assertEqual(self.service.cast.list_worldbook_characters(SECOND_BOOK_ID, query="角色123")["items"], [], "big-book names must not leak into another book query")
        with self.assertRaises(KeyError):
            self.service.cast.list_worldbook_characters("book-missing")

    def test_06_single_and_bulk_opt_in_and_invalid_bindings(self):
        cfg_id = self.config["id"]
        before = self.service.cast.snapshot()
        before_ids = {item["id"] for item in before["items"]}
        self.assertEqual(before_ids, _active_card_ids())

        with self.assertRaises(ValueError):
            self.service.cast.bind_many(["wb-big-role-000"], cfg_id + "-invalid")
        unchanged = self.service.cast.snapshot()
        self.assertEqual({item["id"] for item in unchanged["items"]}, before_ids, "invalid bind must not enroll candidates")
        self.assertEqual(self.service.cast.sources()["worldbookActiveTotal"], 0)

        target = "wb-big-role-000"
        started = time.perf_counter()
        added = self.service.cast.update_actor(target, {"enabled": True})
        elapsed = self._record("single_opt_in", started, added)
        self.assertEqual(added["id"], target)
        self.assertEqual(added["kind"], "worldbook")
        self.assertEqual(added["name"], "角色000")
        self.assertTrue(added["enabled"], f"single opt-in should enable the candidate; elapsed={elapsed:.3f}s")
        self.assertNotIn("content", added, "mutation response should not ship raw worldbook content")

        snap = self.service.cast.snapshot()
        snap_ids = {item["id"] for item in snap["items"]}
        self.assertEqual(snap_ids, _active_card_ids() | {target}, "only active cards plus the one opted-in worldbook actor should appear")
        self.assertEqual(snap["counts"], {"total": 5, "enabled": 5, "card": 4, "worldbook": 1, "manual": 0, "independentModels": 0})
        self.assertTrue(next(item for item in snap["items"] if item["id"] == target)["enabled"])
        snap_dump = json.dumps(snap, ensure_ascii=False)
        self.assertFalse(HEAVY_LORE_MARKER in snap_dump, f"active worldbook actor must not expose raw lore; payload={_json_size(snap)} bytes")
        self.assertFalse(HEAVY_CARD_MARKER in snap_dump, f"active card still leaks raw firstMes in snapshot; payload={_json_size(snap)} bytes")
        self.assertLess(_json_size(snap), 20 * 1024, f"snapshot with one opted-in worldbook actor too large: {_json_size(snap)} bytes")

        sources = self.service.cast.sources()
        self.assertEqual(sources["cards"], {"total": CARD_COUNT, "active": 4, "requiresQuery": True})
        active_by_book = {book["id"]: book["activeCount"] for book in sources["worldbooks"]}
        self.assertEqual(active_by_book, {bid: (1 if bid == BIG_BOOK_ID else 0) for bid in EXPECTED_BOOK_COUNTS})
        self.assertEqual(sources["worldbookActiveTotal"], 1)
        self.assertEqual(sources["worldbookCharacterTotal"], EXPECTED_WORLDBOOK_TOTAL, "opt-in must not change detected character totals")
        listed = self.service.cast.list_worldbook_characters(BIG_BOOK_ID, offset=0, limit=50)
        self.assertEqual((listed["total"], listed["matched"]), (BIG_ROLE_COUNT, BIG_ROLE_COUNT))
        enabled_ids = [item["id"] for item in listed["items"] if item["enabled"]]
        self.assertEqual(enabled_ids, [target], "drawer should reflect exactly the opted-in actor")
        self.assertEqual([item["id"] for item in listed["items"] if item["enabled"]], [target])
        self.assertFalse(self.service.cast.list_worldbook_characters(SECOND_BOOK_ID, limit=12)["items"][0]["enabled"])

        # Bulk activation of 20 more candidates: all candidates still start disabled, are opted in one by one,
        # and only the activated roster is returned while the compact payload stays bounded.
        bulk_targets = [f"wb-big-role-{i:03d}" for i in range(1, 21)]
        started = time.perf_counter()
        for actor_id in bulk_targets:
            result = self.service.cast.update_actor(actor_id, {"enabled": True})
            self.assertTrue(result["enabled"], actor_id)
        elapsed_bulk_activation = time.perf_counter() - started
        self.__class__.metrics["bulk_activate_20_s"] = round(elapsed_bulk_activation, 4)

        started = time.perf_counter()
        bulk_snap = self.service.cast.snapshot()
        elapsed_bulk_snapshot = self._record("snapshot_with_21_worldbook_actors", started, bulk_snap)
        expected_bulk_ids = _active_card_ids() | {target} | set(bulk_targets)
        self.assertEqual({item["id"] for item in bulk_snap["items"]}, expected_bulk_ids)
        self.assertEqual(bulk_snap["counts"], {"total": 25, "enabled": 25, "card": 4, "worldbook": 21, "manual": 0, "independentModels": 0})
        bulk_dump = json.dumps(bulk_snap, ensure_ascii=False)
        bulk_size = _json_size(bulk_snap)
        self.assertFalse(HEAVY_LORE_MARKER in bulk_dump, f"bulk snapshot leaks raw worldbook lore; payload={bulk_size} bytes")
        self.assertFalse(HEAVY_CARD_MARKER in bulk_dump, f"bulk snapshot leaks raw card firstMes; payload={bulk_size} bytes")
        self.assertFalse("wb-second-role-" in bulk_dump, f"inactive candidates from other books must not appear; payload={bulk_size} bytes")
        self.assertLess(bulk_size, 48 * 1024, f"snapshot with 25 explicit actors should stay bounded: {bulk_size} bytes")
        self.assertLess(elapsed_bulk_snapshot, 2.0, f"bulk snapshot took {elapsed_bulk_snapshot:.3f}s (budget 2s)")
        self.assertLess(bulk_size, self.metrics["raw_worldbook_bytes"] // 20, "bulk snapshot should stay far smaller than the worldbook library")

        sources_bulk = self.service.cast.sources()
        active_by_book = {book["id"]: book["activeCount"] for book in sources_bulk["worldbooks"]}
        self.assertEqual(active_by_book, {bid: (21 if bid == BIG_BOOK_ID else 0) for bid in EXPECTED_BOOK_COUNTS})
        self.assertEqual((sources_bulk["worldbookActiveTotal"], sources_bulk["worldbookCharacterTotal"], sources_bulk["cards"]["active"]), (21, EXPECTED_WORLDBOOK_TOTAL, 4))
        page = self.service.cast.list_worldbook_characters(BIG_BOOK_ID, limit=50)
        self.assertEqual([item["id"] for item in page["items"] if item["enabled"]], [target] + bulk_targets)

        with self.assertRaises(ValueError):
            self.service.cast.bind_many([target], "cfg-does-not-exist")


if __name__ == "__main__":
    unittest.main()
