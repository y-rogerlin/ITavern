"""Pure synthetic tests for backend.st_worldbook_engine (no DB, card, or network).

Run: python -m unittest backend.test_st_worldbook_engine -v
"""
from __future__ import annotations

import copy
import json
import random
import unittest

from backend.st_worldbook_engine import (
    MAX_REGEX_KEYS_PER_ENTRY,
    MAX_REGEX_PATTERN_CHARS,
    MAX_SCAN_SWEEPS,
    activate_world_entries,
)


def entry(uid: int, **overrides):
    """Small native-ST-shaped entry; callers add only the fields under test."""
    value = {
        "uid": uid,
        "key": [],
        "keysecondary": [],
        "comment": f"Entry {uid}",
        "content": f"Lore {uid}.",
        "constant": False,
        "selective": True,
        "selectiveLogic": 0,
        "order": 100,
        "position": 0,
        "disable": False,
        "probability": 100,
        "useProbability": True,
    }
    value.update(overrides)
    return value


def user(text: str):
    return {"role": "user", "content": text}


class FixedRng:
    """Replays exact [0,1) values and fails if code draws more than expected."""

    def __init__(self, *values: float):
        self.values = list(values)
        self.calls: list[float] = []

    def random(self) -> float:
        if not self.values:
            raise AssertionError("unexpected rng draw")
        value = self.values.pop(0)
        self.calls.append(value)
        return value


def titles(result):
    return [item.title for item in result.selected]


class WorldbookEngineTests(unittest.TestCase):
    def test_constant_disabled_no_keys_blank_and_skip_stats(self):
        entries = [
            entry(1, comment="Always", constant=True, key=["unused"], content="Constant lore."),
            entry(2, comment="Turned off", constant=True, disable=True),
            {"id": "v2-off", "keys": ["dragon"], "constant": True, "enabled": False, "content": "No."},
            entry(4, comment="Unicorn", key=["unicorn"], content="Unicorn lore."),
            entry(5, comment="Keyless", key=[], content="Never matched."),
            entry(6, comment="Blank", key=["dragon"], content="  \n "),
        ]
        snapshot = copy.deepcopy(entries)
        result = activate_world_entries(entries, [user("A dragon appears.")], recursive=False)
        self.assertEqual(titles(result), ["Always"])
        self.assertEqual(result.selected[0].reasons, ("constant",))
        self.assertEqual(result.selected[0].via, "initial")
        self.assertEqual(result.skipped, {
            "disabled": 2, "not_triggered": 1, "no_keys": 1, "empty_content": 1,
        })
        self.assertEqual(result.stats["total_entries"], 6)
        self.assertEqual(result.stats["selected_entries"], 1)
        self.assertEqual(result.stats["skipped_entries"], 5)
        self.assertEqual(entries, snapshot, "input entries must not be mutated")
        self.assertEqual(result.selected[0].raw, entries[0])
        self.assertEqual(result.skip_stats, result.skipped)
        json.dumps(result.to_dict(include_raw=True))

    def test_secondary_logic_all_four_modes_and_primary_requirement(self):
        cases = [
            ("hero", {0: False, 1: True, 2: True, 3: False}),
            ("hero sword", {0: True, 1: True, 2: False, 3: False}),
            ("hero shield", {0: True, 1: True, 2: False, 3: False}),
            ("hero sword shield", {0: True, 1: False, 2: False, 3: True}),
        ]
        for logic in range(4):
            only = entry(1, comment=f"Logic {logic}", key=["hero"], keysecondary=["sword", "shield"],
                         selectiveLogic=logic, content="Neutral lore only.")
            for text, expected in cases:
                with self.subTest(logic=logic, text=text):
                    result = activate_world_entries([only], [user(text)], recursive=False)
                    self.assertEqual(bool(result.selected), expected[logic])
                    if not expected[logic]:
                        self.assertEqual(result.skipped, {"secondary_not_matched": 1})
            with self.subTest(logic=logic, primary_missing=True):
                for text in ("sword shield", "sword", "shield", "nothing"):
                    result = activate_world_entries([only], [user(text)], recursive=False)
                    self.assertEqual(result.selected, [])
                    self.assertEqual(result.skipped, {"not_triggered": 1})
        # selective=false disables the gate entirely.
        unselective = entry(9, comment="Unselective", key=["hero"], keysecondary=["shield"], selective=False,
                            selectiveLogic=3, content="Neutral lore only.")
        result = activate_world_entries([unselective], [user("hero")], recursive=False)
        self.assertEqual(titles(result), ["Unselective"])
        # Missing selectiveLogic behaves as AND_ANY; modern native selective defaults true.
        default_any = entry(10, comment="Default logic", key=["hero"], keysecondary=["sword"])
        default_any.pop("selectiveLogic")
        self.assertTrue(activate_world_entries([default_any], [user("hero sword")], recursive=False).selected)
        self.assertFalse(activate_world_entries([default_any], [user("hero shield")], recursive=False).selected)
        missing_selective = entry(11, comment="Default selective", key=["hero"], keysecondary=["sword"])
        missing_selective.pop("selective")
        self.assertFalse(activate_world_entries([missing_selective], [user("hero shield")], recursive=False).selected)
        # A raw V2 character-book entry omitting selective follows ST's conversion (false).
        v2_missing = {"id": 22, "keys": ["hero"], "secondary_keys": ["sword"], "enabled": True,
                      "content": "Neutral V2 lore."}
        result = activate_world_entries([v2_missing], [user("hero shield")], recursive=False)
        self.assertEqual(titles(result), [""])
        self.assertEqual(result.selected[0].reasons, ("keyword",))

    def test_case_sensitive_raw_and_extensions_with_global_override(self):
        entries = [
            entry(1, comment="raw true", key=["Rose"], caseSensitive=True),
            entry(2, comment="ext true", key=["Rose"], extensions={"case_sensitive": True}),
            entry(3, comment="entry false", key=["Rose"], caseSensitive=False, extensions={"case_sensitive": True}),
        ]
        lower = activate_world_entries(entries, [user("A rose blooms.")], recursive=False)
        self.assertEqual(titles(lower), ["entry false"])
        upper = activate_world_entries(entries, [user("A Rose blooms.")], recursive=False)
        self.assertEqual(set(titles(upper)), {"raw true", "ext true", "entry false"})
        # Global sensitivity is overridden by a raw entry's explicit false.
        global_upper = activate_world_entries(entries, [user("A rose blooms.")], recursive=False, case_sensitive=True)
        self.assertEqual(titles(global_upper), ["entry false"])
        # normalized meta also carries these fields from normalize_worldbook.
        normalized = entry(4, comment="meta true", key=["Rose"], meta={"caseSensitive": True, "matchWholeWords": True})
        self.assertFalse(activate_world_entries([normalized], [user("A rose blooms.")], recursive=False).selected)
        self.assertTrue(activate_world_entries([normalized], [user("A Rose blooms.")], recursive=False).selected)

    def test_match_whole_words_raw_extensions_and_multiword(self):
        entries = [
            entry(1, comment="substring", key=["king"]),
            entry(2, comment="raw whole", key=["king"], matchWholeWords=True),
            entry(3, comment="ext whole", key=["cat"], extensions={"match_whole_words": True}),
            entry(4, comment="multiword", key=["red dragon"], matchWholeWords=True),
            entry(5, comment="entry false", key=["king"], matchWholeWords=False),
        ]
        text = "The king rules."
        result = activate_world_entries(entries, [user(text)], recursive=False)
        self.assertEqual(set(titles(result)), {"substring", "raw whole", "entry false"})
        result = activate_world_entries([entries[2]], [user("Many cats nap.")], recursive=False)
        self.assertFalse(result.selected)
        result = activate_world_entries([entries[2]], [user("One cat, two dogs.")], recursive=False)
        self.assertEqual(titles(result), ["ext whole"])
        # Multiword keys remain substring matches even when whole-word mode is on.
        result = activate_world_entries([entries[3]], [user("A red dragonflies swarm.")], recursive=False)
        self.assertEqual(titles(result), ["multiword"])
        # A global true is overridden by the raw entry's false, so substring applies.
        entries[0]["matchWholeWords"] = True
        result = activate_world_entries(entries[:2] + [entries[4]], [user("It is to my liking.")], recursive=False)
        self.assertEqual(titles(result), ["entry false"])
        # Whole-word mode still applies explicitly to entries that inherit it.
        result = activate_world_entries(entries[:1] + [entries[4]], [user("It is to my liking.")],
                                        recursive=False, match_whole_words=True)
        self.assertEqual(titles(result), ["entry false"])
        # JS \\W is ASCII-style: a Chinese character is a non-word boundary.
        result = activate_world_entries([entries[1]], [user("国王king加冕")], recursive=False)
        self.assertEqual(titles(result), ["raw whole"])

    def test_regex_keys_slash_flags_escapes_and_use_regex_inert(self):
        entries = [
            entry(1, comment="regex i+g", key=[r"/\b(?:storm|tempest)\b/gi"], caseSensitive=True),
            entry(2, comment="escaped slash", key=[r"/a\/b/i"]),
            entry(3, comment="literal C++", key=["C++"], use_regex=True),
            entry(4, comment="slash with false flag", key=[r"/\bwizard\b/i"], use_regex=False, extensions={"useRegex": False}),
            entry(5, comment="case regex", key=[r"/Alpha/"]),
        ]
        message = "A STORM meets an a/b traveller: C++ wizard."
        result = activate_world_entries(entries, [user(message)], recursive=False)
        self.assertEqual(set(titles(result)), {"regex i+g", "escaped slash", "literal C++", "slash with false flag"})
        # Regex is case-sensitive unless the pattern asks for /i; plain flags do not affect it.
        self.assertFalse(activate_world_entries([entries[4]], [user("alpha")], recursive=False).selected)
        self.assertTrue(activate_world_entries([entries[4]], [user("Alpha")], recursive=False).selected)
        # Explicit use_regex=true does not turn a literal key into a regex ("C++" would be an invalid pattern).
        self.assertFalse(activate_world_entries([entries[2]], [user("CCC")], recursive=False).selected)
        # Slash matching overrides caseSensitive and matchWholeWords with the regex's own rules.
        sensitive = entry(6, comment="regex overrides flags", key=[r"/\bMAGIC\b/"], caseSensitive=False,
                          matchWholeWords=True)
        self.assertFalse(activate_world_entries([sensitive], [user("magic")], recursive=False).selected,
                         "no /i flag means the regex stays case-sensitive")
        self.assertTrue(activate_world_entries([sensitive], [user("MAGIC")], recursive=False).selected)
        substring_regex = entry(7, comment="regex substring", key=[r"/MAG/"], matchWholeWords=True)
        self.assertTrue(activate_world_entries([substring_regex], [user("MAGIC")], recursive=False).selected,
                        "matchWholeWords does not restrict a regex key")

    def test_regex_pattern_and_count_caps_invalid_keys_never_crash(self):
        overlong = "/" + ("a" * (MAX_REGEX_PATTERN_CHARS + 1)) + "/"
        entries = [
            entry(1, comment="bad", key=["/[/", overlong]),
            entry(2, comment="mixed", key=["/[unclosed/", "ok"]),
            entry(3, comment="overflow primary", key=[rf"/\bmiss{i}\b/" for i in range(MAX_REGEX_KEYS_PER_ENTRY)] + [r"/\bneedle\b/"]),
            entry(4, comment="overflow secondary", key=["gate"],
                  keysecondary=[rf"/\bmiss{i}\b/" for i in range(MAX_REGEX_KEYS_PER_ENTRY)] + [r"/\bopen\b/"],
                  selectiveLogic=0),
        ]
        result = activate_world_entries(entries, [user("ok gate open needle")], recursive=False)
        self.assertEqual(titles(result), ["mixed"])
        self.assertEqual(result.skipped, {
            "invalid_regex": 1, "not_triggered": 1, "secondary_not_matched": 1,
        })
        self.assertEqual(result.stats["invalid_regex_keys"], 3)
        self.assertEqual(result.stats["regex_keys_over_limit"], 2)
        # A single overlong or malformed key never raises and never matches as a literal.
        self.assertFalse(activate_world_entries([entries[0]], [user(overlong + " /[/")], recursive=False).selected)
        # Regex-count ceiling applies across primary and secondary lists together.
        shared = entry(5, comment="shared", key=[r"/\bmiss\b/"] * MAX_REGEX_KEYS_PER_ENTRY, keysecondary=[r"/\bopen\b/"],
                       selectiveLogic=0)
        result = activate_world_entries([shared], [user("open")], recursive=False)
        self.assertFalse(result.selected)
        self.assertEqual(result.stats["regex_keys_over_limit"], 1)

    def test_recursion_chain_exclude_and_prevent(self):
        entries = [
            entry(1, comment="Cow", key=["bessie"], order=100, content="Bessie is a cow and is friends with Rufus."),
            entry(2, comment="Rufus", key=["rufus"], order=90, content="Rufus is a dog."),
            entry(3, comment="Dog", key=["dog"], order=80, content="Dogs chase Shadow."),
            entry(4, comment="Shadow", key=["shadow"], order=70, content="Shadow is hidden.", excludeRecursion=True),
            entry(5, comment="Cow detail", key=["cow"], order=60, content="Cow lore mentions Phoenix.", preventRecursion=True),
            entry(6, comment="Phoenix", key=["phoenix"], order=50, content="Phoenix rises."),
        ]
        result = activate_world_entries(entries, [user("Tell me about Bessie.")])
        by_title = {item.title: item for item in result.selected}
        self.assertEqual(set(by_title), {"Cow", "Rufus", "Dog", "Cow detail"})
        self.assertEqual(by_title["Cow"].via, "initial")
        self.assertEqual(by_title["Cow"].reasons, ("keyword",))
        for name in ("Rufus", "Dog", "Cow detail"):
            self.assertEqual(by_title[name].via, "recursion")
        self.assertEqual(result.skipped, {"exclude_recursion": 1, "not_triggered": 1})
        # excludeRecursion blocks only recursion; a direct initial mention still works.
        direct = activate_world_entries(entries, [user("Bessie and Shadow appear.")])
        direct_titles = {item.title: item for item in direct.selected}
        self.assertIn("Shadow", direct_titles)
        self.assertEqual(direct_titles["Shadow"].via, "initial")
        self.assertNotIn("Phoenix", direct_titles)

    def test_delay_until_recursion_levels_and_disable_switch(self):
        entries = [
            entry(1, comment="Starter", key=["rumor"], order=500, content="The vault is sealed."),
            entry(2, comment="Level 1", key=["vault"], order=400, delayUntilRecursion=True, content="Vault holds Ember."),
            entry(3, comment="Level 2", key=["ember"], order=300, delayUntilRecursion=2, content="Ember wakes Titan."),
            entry(4, comment="Ordinary", key=["titan"], order=200, content="Titan sleeps."),
        ]
        result = activate_world_entries(entries, [user("A rumor spreads.")])
        by_title = {item.title: item for item in result.selected}
        self.assertEqual(set(by_title), {"Starter", "Level 1", "Level 2", "Ordinary"})
        self.assertEqual(by_title["Starter"].via, "initial")
        for name in ("Level 1", "Level 2", "Ordinary"):
            self.assertEqual(by_title[name].via, "recursion")
        # Without an initial trigger to start recursion, a delayed entry stays suppressed in the initial sweep.
        lone = [entry(10, comment="Lone delayed", key=["vault"], delayUntilRecursion=True)]
        result = activate_world_entries(lone, [user("vault")])
        self.assertFalse(result.selected)
        self.assertEqual(result.skipped, {"delay_until_recursion": 1})
        # recursive=False disables recursive sweeps, so the delayed member is never reached.
        disabled = activate_world_entries(entries, [user("A rumor spreads.")], recursive=False)
        self.assertEqual(titles(disabled), ["Starter"])
        self.assertEqual(disabled.skipped, {"delay_until_recursion": 2, "not_triggered": 1})

    def test_scan_depth_per_entry_global_and_included_messages(self):
        entries = [
            entry(1, comment="Old", key=["oldword"]),
            entry(2, comment="Recent", key=["recentword"]),
            entry(3, comment="Filler override", key=["filler"], scanDepth=2),
            entry(4, comment="Zero depth", key=["recentword"], scanDepth=0),
            entry(5, comment="Always zero", key=["never"], constant=True, scanDepth=0),
        ]
        messages = [
            user("oldword"),
            user("filler"),
            {"role": "assistant", "content": "recentword"},
            {"role": "user", "content": "oldword", "included": False},
        ]
        result = activate_world_entries(entries, messages, scan_depth=1, recursive=False)
        self.assertEqual(set(titles(result)), {"Recent", "Filler override", "Always zero"})
        self.assertEqual(result.skipped, {"not_triggered": 2})
        deep = activate_world_entries(entries[:2], messages, scan_depth=3, recursive=False)
        self.assertEqual(set(titles(deep)), {"Old", "Recent"})
        # Empty included content is skipped and does not consume scan depth.
        with_blank = [user("oldword"), {"role": "assistant", "content": "   "}, user("recentword")]
        result = activate_world_entries(entries[:2], with_blank, scan_depth=2, recursive=False)
        self.assertEqual(set(titles(result)), {"Old", "Recent"})

    def test_names_markers_macros_and_optional_global_scan_fields(self):
        char = {
            "name": "Alice", "description": "Alice commands the storm.", "personality": "brave",
            "scenario": "old harbor", "creatorNotes": "secret notes",
        }
        persona = {"name": "Bob", "description": "Bob remembers thunder."}
        entries = [
            entry(1, comment="Speaker", key=["{{char}}"], content="Alice lore."),
            entry(2, comment="Marker", key=[r"/^\x01Alice: hello/i"], content="Marker lore."),
            entry(3, comment="User marker", key=[r"/\x01Bob: [^\x01]*knight/"], content="Bob knight lore."),
            entry(4, comment="Char desc", key=["storm"], matchCharacterDescription=True, content="Storm lore."),
            entry(5, comment="No opt-in", key=["harbor"], content="Harbor should not be scanned."),
            entry(6, comment="Persona desc", key=["thunder"], extensions={"match_persona_description": True}, content="Thunder lore."),
            entry(7, comment="Notes", key=["secret notes"], matchCreatorNotes=True, content="Notes lore."),
            entry(8, comment="Personality", key=["brave"], extensions={"match_character_personality": True}, content="Brave lore."),
        ]
        messages = [user("I am a knight."), {"role": "assistant", "content": "Hello."}]
        result = activate_world_entries(entries, messages, char=char, persona=persona, recursive=False)
        self.assertEqual(set(titles(result)), {
            "Speaker", "Marker", "User marker", "Char desc", "Persona desc", "Notes", "Personality",
        })
        self.assertEqual(result.skipped, {"not_triggered": 1})
        # Names can be switched off; markers then no longer include speaker prefixes.
        result = activate_world_entries(entries[:3], messages, char=char, persona=persona,
                                        recursive=False, include_names=False)
        self.assertFalse(result.selected)
        self.assertEqual(result.skipped, {"not_triggered": 3})
        # Only char/user identity macros are expanded in returned content; unknown macros stay literal.
        macro = entry(20, comment="Macros", constant=True, content="Greetings {{user}}, I am {{char}}. {{unknown}} stays {{char}}.")
        macro.pop("key")
        result = activate_world_entries([macro], [], char=char, persona=persona, recursive=False)
        self.assertEqual(result.selected[0].content, "Greetings Bob, I am Alice. {{unknown}} stays Alice.")
        self.assertEqual(result.selected[0].raw["content"], "Greetings {{user}}, I am {{char}}. {{unknown}} stays {{char}}.")

    def test_positions_roles_outlet_and_prompt_order(self):
        specs = [
            (1, "After defs", 250, 1, 4, 0),
            (2, "Before defs", 100, 0, 4, 0),
            (3, "Depth assistant", 200, 4, 2, 2),
            (4, "Depth user", 300, 4, 0, 1),
            (5, "AN top", 150, 2, 4, 0),
            (6, "AN bottom", 125, 3, 4, 0),
            (7, "Before examples", 175, 5, 4, 0),
            (8, "After examples", 180, 6, 4, 0),
            (9, "Outlet item", 190, 7, 4, 0),
        ]
        entries = []
        for uid, name, order, position, depth, role in specs:
            fields = {"comment": name, "order": order, "position": position, "constant": True, "depth": depth, "role": role}
            if position == 7:
                fields["outletName"] = "LoreOutlet"
            entries.append(entry(uid, **fields))
        result = activate_world_entries(entries, [user("unrelated")], recursive=False)
        expected_order = [
            "Before defs", "AN bottom", "AN top", "Before examples", "After examples",
            "Outlet item", "Depth assistant", "After defs", "Depth user",
        ]
        self.assertEqual(titles(result), expected_order)
        self.assertEqual([item.order for item in result.selected], [100, 125, 150, 175, 180, 190, 200, 250, 300])
        names = {item.title: item for item in result.selected}
        expected_positions = {
            "Before defs": (0, "before_char"), "After defs": (1, "after_char"), "AN top": (2, "before_an"),
            "AN bottom": (3, "after_an"), "Before examples": (5, "before_examples"), "After examples": (6, "after_examples"),
            "Outlet item": (7, "outlet"), "Depth assistant": (4, "at_depth"), "Depth user": (4, "at_depth"),
        }
        for name, (number, label) in expected_positions.items():
            self.assertEqual(names[name].position, number)
            self.assertEqual(names[name].position_name, label)
        self.assertEqual((names["Depth assistant"].depth, names["Depth assistant"].role, names["Depth assistant"].role_name),
                         (2, 2, "assistant"))
        # Depth 0 is the bottom of the prompt, distinct from the default depth 4.
        self.assertEqual((names["Depth user"].depth, names["Depth user"].role, names["Depth user"].role_name),
                         (0, 1, "user"))
        self.assertEqual(names["After defs"].role, 0)
        self.assertEqual(names["After defs"].role_name, "system")
        self.assertEqual(names["Outlet item"].outlet_name, "LoreOutlet")
        self.assertEqual(names["Depth assistant"].number, 200)
        for item in result.selected:
            self.assertEqual(item.number, item.order)

    def test_v2_character_book_and_normalized_aliases(self):
        v2 = {
            "id": 7, "keys": ["tide", "moon"], "secondary_keys": ["moon"], "insertion_order": 420,
            "comment": "V2 Tide", "content": "Tide lore.", "constant": False, "selective": True,
            "enabled": True, "position": "after_char",
            "extensions": {
                "position": 4, "depth": 2, "role": 1, "selectiveLogic": 3, "case_sensitive": True,
                "match_whole_words": True, "scan_depth": 3, "probability": 100, "useProbability": True,
                "group": "sea", "group_override": True, "group_weight": 50,
                "exclude_recursion": True, "prevent_recursion": False, "delay_until_recursion": False,
                "sticky": 0, "cooldown": 0, "delay": 0, "ignore_budget": False, "role": 1,
            },
        }
        before = {"id": 8, "keys": ["x"], "comment": "Before lore.", "content": "Before lore.", "constant": True, "enabled": True, "position": "before_char"}
        after = {"id": 9, "keys": ["x"], "comment": "After lore.", "content": "After lore.", "constant": True, "enabled": True, "position": "after_char"}
        normalized_clock = {
            "id": "e-clock", "title": "Clock", "enabled": True, "strategy": "常驻", "keywords": [],
            "secondaryKeywords": [], "order": 123, "position": "@深度 3", "probability": 100,
            "content": "Clock lore.", "meta": {"role": 2, "depth": 3},
        }
        normalized_harbor = {
            "id": "e-harbor", "title": "Harbor", "enabled": True, "strategy": "关键词", "keywords": ["harbor"],
            "secondaryKeywords": ["night"], "order": 321, "position": "角色定义前", "probability": 100,
            "content": "Harbor lore.",
            "meta": {"caseSensitive": True, "matchWholeWords": True, "selective": True, "selectiveLogic": 3,
                     "useProbability": True},
        }
        book = {"entries": {str(item.get("uid", index)): item for index, item in enumerate([v2, before, after, normalized_clock, normalized_harbor])}}
        result = activate_world_entries(book, [user("tide moon at night the harbor glows")], recursive=False)
        names = {item.title: item for item in result.selected}
        self.assertEqual(set(names), {"V2 Tide", "Before lore.", "After lore.", "Clock", "Harbor"})
        tide = names["V2 Tide"]
        self.assertEqual((tide.position, tide.position_name, tide.depth, tide.role, tide.role_name, tide.order),
                         (4, "at_depth", 2, 1, "user", 420))
        self.assertEqual(names["Before lore."].position, 0)
        self.assertEqual(names["After lore."].position, 1)
        clock = names["Clock"]
        self.assertEqual((clock.position, clock.position_name, clock.depth, clock.role, clock.role_name, clock.order),
                         (4, "at_depth", 3, 2, "assistant", 123))
        harbor = names["Harbor"]
        self.assertEqual((harbor.position, harbor.position_name, harbor.order), (0, "before_char", 321))
        self.assertEqual(harbor.reasons, ("keyword",))
        # Secondary AND_ALL is honored through V2 extensions and normalized meta.
        self.assertFalse(activate_world_entries([v2], [user("tide at night")], recursive=False).selected)
        self.assertFalse(activate_world_entries([normalized_harbor], [user("at the harbor")], recursive=False).selected)

    def test_probability_thresholds_order_and_deterministic_rng(self):
        entries = [
            entry(1, comment="High", key=["trigger"], order=200, probability=50, content="High lore."),
            entry(2, comment="Low", key=["trigger"], order=100, probability=75, content="Low lore."),
        ]
        rng = FixedRng(0.4, 0.8)
        result = activate_world_entries(entries, [user("trigger")], rng=rng, recursive=False)
        self.assertEqual(titles(result), ["High"])
        self.assertEqual(result.skipped, {"probability": 1})
        self.assertEqual(len(rng.calls), 2, "descending order consumes the high-order roll first")
        # No roll is made for probability=100.
        certain = activate_world_entries([entry(3, comment="Certain", key=["trigger"], probability=100)],
                                         [user("trigger")], rng=FixedRng(), recursive=False)
        self.assertEqual(titles(certain), ["Certain"])
        # A seeded generator makes rolls deterministic across calls.
        three = [
            entry(1, comment="A", key=["trigger"], order=300, probability=45, content="A lore."),
            entry(2, comment="B", key=["trigger"], order=200, probability=45, content="B lore."),
            entry(3, comment="C", key=["trigger"], order=100, probability=45, content="C lore."),
        ]
        first = activate_world_entries(three, [user("trigger")], rng=random.Random(2026))
        second = activate_world_entries(three, [user("trigger")], rng=random.Random(2026))
        self.assertEqual(first.to_dict(), second.to_dict())
        self.assertGreaterEqual(len(first.selected), 1)
        self.assertEqual(first.stats["probabilistic_skips"], 3 - len(first.selected))

    def test_probability_zero_disabled_use_probability_false_and_no_draws(self):
        entries = [
            entry(1, comment="Zero", key=["trigger"], order=300, probability=0, content="Zero lore."),
            entry(2, comment="Ignored chance", key=["trigger"], order=200, probability=0, useProbability=False, content="Off lore."),
            entry(3, comment="Hundred", key=["trigger"], order=100, probability=100, content="Hundred lore."),
        ]
        rng = FixedRng()
        result = activate_world_entries(entries, [user("trigger")], rng=rng, recursive=False)
        self.assertEqual(titles(result), ["Hundred", "Ignored chance"])
        self.assertEqual(result.skipped, {"probability": 1})
        self.assertEqual(rng.calls, [])
        self.assertEqual(result.stats["probabilistic_skips"], 1)

    def test_group_override_beats_weight_and_weighted_roll_is_deterministic(self):
        members = [
            entry(1, comment="Override", key=["weather"], order=300, group="weather", groupOverride=True,
                  groupWeight=1, content="Sunny."),
            entry(2, comment="Heavy", key=["weather"], order=100, group="weather", groupWeight=999, content="Rain."),
        ]
        rng = FixedRng()
        result = activate_world_entries(members, [user("weather")], rng=rng, recursive=False)
        self.assertEqual(titles(result), ["Override"])
        self.assertEqual(result.skipped, {"group_loser": 1})
        self.assertEqual(rng.calls, [])
        weighted = [
            entry(10, comment="Rain", key=["weather"], order=200, group="weather", groupWeight=100, content="Rain."),
            entry(11, comment="Snow", key=["weather"], order=100, group="weather", groupWeight=300, content="Snow."),
        ]
        low = FixedRng(0.2)
        result = activate_world_entries(weighted, [user("weather")], rng=low, recursive=False)
        self.assertEqual(titles(result), ["Rain"])
        self.assertEqual(result.skipped, {"group_loser": 1})
        self.assertEqual(low.values, [])
        high = FixedRng(0.8)
        result = activate_world_entries(weighted, [user("weather")], rng=high, recursive=False)
        self.assertEqual(titles(result), ["Snow"])
        self.assertEqual(result.skipped, {"group_loser": 1})
        self.assertEqual(high.calls, [0.8])

    def test_group_scoring_uses_key_match_counts_before_weight(self):
        members = [
            entry(1, comment="Black cat", key=["song", "sing", "black cat"], order=200, group="songs",
                  useGroupScoring=True, content="Black cat song."),
            entry(2, comment="Ghosts", key=["song", "sing", "ghost"], order=100, group="songs",
                  useGroupScoring=True, content="Ghost song."),
        ]
        result = activate_world_entries(members, [user("Sing me a song about ghosts.")], recursive=False,
                                        use_group_scoring=True)
        self.assertEqual(titles(result), ["Ghosts"])
        self.assertEqual(result.skipped, {"group_loser": 1})
        # Equal scores fall through to the weighted roll; equal defaults mean the first candidate wins on 0.0.
        tie_rng = FixedRng(0.0)
        result = activate_world_entries(members, [user("Sing me a song.")], rng=tie_rng, recursive=False,
                                        use_group_scoring=True)
        self.assertEqual(titles(result), ["Black cat"])
        self.assertEqual(result.skipped, {"group_loser": 1})
        self.assertEqual(len(tie_rng.calls), 1)
        # A per-entry flag alone enables scoring for that entry only.
        mixed = [
            entry(3, comment="Unscored", key=["song", "sing"], order=200, group="songs", content="Unscored song."),
            entry(4, comment="Scored", key=["song", "sing", "ghost"], order=100, group="songs",
                  useGroupScoring=True, content="Scored song."),
        ]
        result = activate_world_entries(mixed, [user("sing me a song about ghosts")], rng=FixedRng(0.0), recursive=False)
        self.assertEqual(titles(result), ["Unscored"])
        self.assertEqual(result.skipped, {"group_loser": 1})

    def test_groups_run_before_probability_and_rejected_winner_is_not_replaced(self):
        members = [
            entry(2, comment="Winner", key=["omen"], order=200, group="signs", groupOverride=True,
                  probability=10, content="Winner lore."),
            entry(1, comment="Loser", key=["omen"], order=100, group="signs", probability=100, content="Loser lore."),
        ]
        rng = FixedRng(0.5)
        result = activate_world_entries(members, [user("omen")], rng=rng, recursive=False)
        self.assertFalse(result.selected)
        self.assertEqual(result.skipped, {"probability": 1, "group_loser": 1})
        self.assertEqual(len(rng.calls), 1, "only the group winner reaches its probability roll")
        self.assertEqual(rng.values, [])

    def test_sticky_bypasses_keys_and_probability_and_state_is_json_safe(self):
        item = entry(1, comment="Beacon", key=["signal"], probability=10, sticky=3, content="Beacon lore.")
        rng = FixedRng(0.05)
        first = activate_world_entries([item], [user("signal")], now=2, rng=rng)
        self.assertEqual(titles(first), ["Beacon"])
        self.assertEqual(first.selected[0].reasons, ("keyword",))
        self.assertEqual(rng.calls, [0.05])
        self.assertEqual(first.next_state["sticky"][".1"]["start"], 2)
        self.assertEqual(first.next_state["sticky"][".1"]["end"], 5)
        json.dumps(first.to_dict(include_raw=True))
        original_state = copy.deepcopy(first.next_state)
        state = first.next_state
        for clock in (3, 4):
            with self.subTest(clock=clock):
                follow = activate_world_entries([item], [], now=clock, state=state, rng=FixedRng())
                self.assertEqual(titles(follow), ["Beacon"])
                self.assertEqual(follow.selected[0].reasons, ("sticky",))
                self.assertEqual(follow.selected[0].via, "initial")
                self.assertEqual(follow.next_state["sticky"][".1"]["start"], 2, "repeat trigger must not refresh")
                self.assertEqual(follow.next_state["sticky"][".1"]["end"], 5)
                state = follow.next_state
        self.assertEqual(first.next_state, original_state, "the previous state object must not be mutated")
        expired = activate_world_entries([item], [], now=5, state=state, rng=FixedRng())
        self.assertFalse(expired.selected)
        self.assertEqual(expired.skipped, {"not_triggered": 1})
        self.assertEqual(expired.next_state["sticky"], {})
        self.assertEqual(expired.next_state["cooldown"], {})

    def test_delay_then_sticky_then_cooldown_full_timeline(self):
        item = entry(1, comment="Beacon", key=["signal"], probability=100, sticky=3, cooldown=2,
                     delay=2, content="Beacon lore.")
        delayed = activate_world_entries([item], [user("signal")], now=1, rng=FixedRng())
        self.assertFalse(delayed.selected)
        self.assertEqual(delayed.skipped, {"delay": 1})
        self.assertEqual(delayed.next_state["sticky"], {})
        active = activate_world_entries([item], [user("signal")], now=2, rng=FixedRng())
        self.assertEqual(titles(active), ["Beacon"])
        self.assertEqual(active.selected[0].reasons, ("keyword",))
        state = active.next_state
        self.assertEqual((state["sticky"][".1"]["start"], state["sticky"][".1"]["end"]), (2, 5))
        self.assertEqual((state["cooldown"][".1"]["start"], state["cooldown"][".1"]["end"]), (2, 4))
        expected = {
            3: ("Beacon", "sticky", {}),
            4: ("Beacon", "sticky", {}),
            5: (None, None, {"cooldown": 1}),
            6: (None, None, {"cooldown": 1}),
            7: ("Beacon", "keyword", {}),
        }
        for clock, (title, reason, skipped) in expected.items():
            with self.subTest(clock=clock):
                result = activate_world_entries([item], [user("signal")], now=clock, state=state, rng=FixedRng())
                if title is None:
                    self.assertFalse(result.selected)
                else:
                    self.assertEqual(titles(result), [title])
                    self.assertEqual(result.selected[0].reasons, (reason,))
                self.assertEqual(result.skipped, skipped)
                if clock in (3, 4):
                    self.assertEqual(result.next_state["sticky"][".1"]["end"], 5, "sticky not refreshed by retrigger")
                if clock == 5:
                    # The cooldown created when sticky ends starts at the observation clock and is protected.
                    self.assertNotIn(".1", result.next_state["sticky"])
                    self.assertEqual(result.next_state["cooldown"][".1"], {
                        "hash": result.next_state["cooldown"][".1"]["hash"],
                        "start": 5, "end": 7, "protected": True,
                    })
                if clock == 7:
                    self.assertEqual((result.next_state["sticky"][".1"]["start"], result.next_state["sticky"][".1"]["end"]), (7, 10))
                    self.assertEqual((result.next_state["cooldown"][".1"]["start"], result.next_state["cooldown"][".1"]["end"]), (7, 9))
                state = result.next_state

    def test_cooldown_without_sticky_stall_cleanup_and_fingerprint_invalidation(self):
        item = entry(1, comment="Beacon", key=["signal"], cooldown=2, content="Beacon lore.")
        first = activate_world_entries([item], [user("signal")], now=10, rng=FixedRng())
        self.assertEqual(titles(first), ["Beacon"])
        self.assertEqual((first.next_state["cooldown"][".1"]["start"], first.next_state["cooldown"][".1"]["end"]), (10, 12))
        blocked = activate_world_entries([item], [user("signal")], now=11, state=first.next_state, rng=FixedRng())
        self.assertFalse(blocked.selected)
        self.assertEqual(blocked.skipped, {"cooldown": 1})
        again = activate_world_entries([item], [user("signal")], now=12, state=blocked.next_state, rng=FixedRng())
        self.assertEqual(titles(again), ["Beacon"])
        self.assertEqual((again.next_state["cooldown"][".1"]["start"], again.next_state["cooldown"][".1"]["end"]), (12, 14))
        # Same clock with no advance clears the unprotected effect; an absent key then fails normally.
        stalled = activate_world_entries([item], [], now=10, state=first.next_state, rng=FixedRng())
        self.assertFalse(stalled.selected)
        self.assertEqual(stalled.skipped, {"not_triggered": 1})
        self.assertEqual(stalled.next_state["cooldown"], {})
        # Editing the active entry changes its fingerprint and discards the old cooldown immediately.
        changed = copy.deepcopy(item)
        changed["content"] = "Changed beacon lore."
        edited = activate_world_entries([changed], [user("signal")], now=11, state=first.next_state, rng=FixedRng())
        self.assertEqual(titles(edited), ["Beacon"])
        self.assertEqual(edited.selected[0].content, "Changed beacon lore.")
        self.assertEqual((edited.next_state["cooldown"][".1"]["start"], edited.next_state["cooldown"][".1"]["end"]), (11, 13))

    def test_sticky_group_member_evicts_nonsticky_before_probability(self):
        members = [
            entry(1, comment="Stable form", key=["shapeshifter"], sticky=2, group="form", groupOverride=True,
                  order=200, probability=100, content="Stable form lore."),
            entry(2, comment="Unstable form", key=["shapeshifter"], group="form", order=100,
                  probability=100, content="Unstable form lore."),
        ]
        first_rng = FixedRng()
        first = activate_world_entries(members, [user("shapeshifter")], now=1, rng=first_rng)
        self.assertEqual(titles(first), ["Stable form"])
        self.assertEqual(first_rng.calls, [])
        second_rng = FixedRng()
        second = activate_world_entries(members, [user("shapeshifter")], now=2, state=first.next_state, rng=second_rng)
        self.assertEqual(titles(second), ["Stable form"])
        self.assertEqual(second.selected[0].reasons, ("sticky",))
        self.assertEqual(second.skipped, {"group_loser": 1})
        self.assertEqual(second_rng.calls, [])
        self.assertEqual(second.next_state["sticky"][".1"]["end"], 3)

    def test_budget_is_cumulative_order_sensitive_and_ignore_budget_bypasses(self):
        entries = [
            entry(1, comment="Constant", key=["alpha"], constant=True, order=400, content="C" * 6),
            entry(2, comment="NormalHigh", key=["alpha"], order=300, content="A" * 4),
            entry(3, comment="Bypass", key=["alpha"], order=200, content="B" * 6, ignoreBudget=True),
            entry(4, comment="NormalLow", key=["alpha"], order=100, content="D" * 4),
        ]
        calls = []

        def counter(text):
            calls.append(text)
            return len(text)

        result = activate_world_entries(entries, [user("alpha")], budget=10, token_counter=counter, recursive=False)
        self.assertEqual(titles(result), ["Bypass", "Constant"])
        self.assertEqual([item.tokens for item in result.selected], [6, 6])
        self.assertEqual(result.stats["budget_used"], 12, "only selected entries consume the cumulative budget")
        self.assertTrue(result.stats["budget_overflowed"])
        self.assertEqual(result.skipped, {"budget": 2})
        self.assertEqual(calls, ["C" * 6, "A" * 4, "B" * 6], "overflowing normal entries do not count tokens; bypass still does")
        self.assertEqual(result.stats["sweeps"], 1, "overflow stops recursion")
        # Current upstream priority: larger order is funded first; constants are not exempt from budget.
        starving = [
            entry(10, comment="KeywordFirst", key=["alpha"], order=500, content="K" * 6),
            entry(11, comment="ConstantLow", constant=True, order=100, content="C" * 6),
        ]
        result = activate_world_entries(starving, [user("alpha")], budget=10, token_counter=len, recursive=False)
        self.assertEqual(titles(result), ["KeywordFirst"])
        self.assertEqual(result.skipped, {"budget": 1})
        self.assertEqual(result.stats["budget_used"], 6)
        # ignoreBudget makes a lower-order constant immune to overflow.
        guaranteed = starving + [entry(12, comment="ConstantGuaranteed", constant=True, ignoreBudget=True,
                                       order=50, content="G" * 8)]
        result = activate_world_entries(guaranteed, [user("alpha")], budget=10, token_counter=len, recursive=False)
        self.assertEqual(titles(result), ["ConstantGuaranteed", "KeywordFirst"])
        self.assertEqual(result.stats["budget_used"], 14)
        self.assertTrue(result.stats["budget_overflowed"])
        # Budget zero rejects all ordinary entries; only ignoreBudget may pass.
        zero = activate_world_entries(guaranteed, [user("alpha")], budget=0, token_counter=len, recursive=False)
        self.assertEqual(titles(zero), ["ConstantGuaranteed"])

    def test_recursion_is_bounded_by_hard_cap_and_user_step_limit(self):
        count = MAX_SCAN_SWEEPS + 6
        chain = [entry(i + 1, comment=f"K{i}", key=[f"k{i}"], order=100,
                       content=f"k{i + 1}" if i + 1 < count else "the end") for i in range(count)]
        result = activate_world_entries(chain, [user("k0")])
        self.assertEqual(len(result.selected), MAX_SCAN_SWEEPS)
        self.assertEqual(result.stats["sweeps"], MAX_SCAN_SWEEPS)
        self.assertTrue(result.stats["limit_hit"])
        self.assertTrue(result.stats["hard_cap_hit"])
        self.assertFalse(result.stats["user_limit_hit"])
        self.assertEqual(result.stats["selected_entries"] + result.stats["skipped_entries"], count)
        self.assertEqual(result.stats["selected_entries"], len(result.selected))
        limited = activate_world_entries(chain, [user("k0")], max_recursion_steps=3)
        self.assertEqual(titles(limited), ["K0", "K1", "K2"])
        self.assertEqual(limited.stats["sweeps"], 3)
        self.assertTrue(limited.stats["limit_hit"])
        self.assertTrue(limited.stats["user_limit_hit"])
        self.assertFalse(limited.stats["hard_cap_hit"])

    def test_invalid_arguments_and_duplicate_identity(self):
        item = entry(1, key=["x"])
        for bad_now in (-1, True, 1.5, float("nan"), "soon"):
            with self.subTest(now=bad_now):
                with self.assertRaises(ValueError):
                    activate_world_entries([item], [user("x")], now=bad_now)
        for bad_budget in (-1, True, float("nan"), "lots"):
            with self.subTest(budget=bad_budget):
                with self.assertRaises(ValueError):
                    activate_world_entries([item], [user("x")], budget=bad_budget)
        with self.assertRaises(ValueError):
            activate_world_entries([item, entry(1, key=["y"])], [user("x")])
        with self.assertRaises(ValueError):
            activate_world_entries([item], [user("x")], token_counter=lambda _text: -1)
        with self.assertRaises(ValueError):
            activate_world_entries([item], [user("x")], token_counter=lambda _text: True)
        self.assertEqual(activate_world_entries([], []).selected, [])
        self.assertEqual(activate_world_entries([], []).stats["total_entries"], 0)


if __name__ == "__main__":
    unittest.main()
