"""Unit tests for the standalone SillyTavern-style macro engine."""

import copy
import unittest
from datetime import datetime, timedelta, timezone
from unittest import mock

from backend.st_macro_engine import MacroLimitError, MacroLimits, render_macros


CHAR = {
    "name": "阿岚",
    "description": "DE {{user}}",
    "personality": "PE",
    "scenario": "SC",
    "mesExample": "EX",
    "systemPrompt": "SP",
    "postHistoryInstructions": "PH",
}
PERSONA = {"name": "小满", "description": "旅者设定"}
EMPTY_OPS = {
    "ops": [],
    "sets": {"chat": {}, "globals": {}},
    "deletes": {"chat": [], "globals": []},
}


def render(text, **overrides):
    overrides.setdefault("char", CHAR)
    overrides.setdefault("persona", PERSONA)
    return render_macros(text, **overrides)


def out(text, **overrides):
    return render(text, **overrides)[0]


def sequence(*values):
    iterator = iter(values)
    return lambda: next(iterator)


class MacroEngineTests(unittest.TestCase):
    def test_identity_fields_use_supplied_persona(self):
        template = (
            "{{char}}|{{user}}|{{lastMessage}}|{{charPrompt}}|{{postHistoryInstructions}}|"
            "{{description}}|{{personality}}|{{scenario}}|{{mesExamples}}|{{persona}}|"
            "{{personaName}}|{{charIfNotGroup}}"
        )
        result, ops = render(template, context={"lastMessage": "LAST"})
        self.assertEqual(
            result,
            "阿岚|小满|LAST|SP|PH|DE 小满|PE|SC|EX|旅者设定|小满|阿岚",
        )
        self.assertEqual(ops, EMPTY_OPS)

    def test_persona_defaults_to_empty_not_hardcoded(self):
        result = render_macros("{{user}}|{{personaName}}|{{persona}}", char=CHAR)[0]
        self.assertEqual(result, "||")
        self.assertNotIn("旅人", result)

    def test_persona_and_runtime_context_aliases(self):
        template = "{{user}}|{{personaName}}|{{persona}}|{{model}}|{{lastMessage}}|{{lastUserMessage}}"
        context = {
            "persona": "上下文人设",
            "personaName": "上下文姓名",
            "model": "model-x",
            "lastMessage": "最后一条",
            "lastUserMessage": "用户的话",
        }
        self.assertEqual(
            render(template, persona=None, context=context)[0],
            "上下文姓名|上下文姓名|上下文人设|model-x|最后一条|用户的话",
        )
        self.assertEqual(
            render(template, persona={"name": "显式", "description": "显式设定"},
                   context=context)[0].split("|")[:3],
            ["显式", "显式", "显式设定"],
        )
        self.assertEqual(
            render("{{user}}|{{persona}}", persona=None, context={"persona": "仅设定", "user": "旅者甲"})[0],
            "旅者甲|仅设定",
        )

    def test_repo_and_native_card_keys_and_extra_identity_fields(self):
        repo = {
            "name": "R", "description": "rd", "personality": "rp", "scenario": "rs",
            "mesExample": "rex", "systemPrompt": "rsp", "postHistoryInstructions": "rph",
            "creatorNotes": "rnotes", "version": "2.0",
        }
        template = "{{char}}|{{description}}|{{personality}}|{{scenario}}|{{mesExamples}}|{{charPrompt}}|{{postHistoryInstructions}}|{{charCreatorNotes}}|{{charVersion}}"
        self.assertEqual(out(template, char=repo), "R|rd|rp|rs|rex|rsp|rph|rnotes|2.0")
        native = {
            "name": "N", "description": "nd", "personality": "np", "scenario": "ns",
            "mes_example": "nex", "system_prompt": "nsp", "post_history_instructions": "nph",
            "creator_notes": "nnotes", "version": "3.1",
        }
        self.assertEqual(
            out(template.replace("charCreatorNotes", "charCreatorNotes"), char=native),
            "N|nd|np|ns|nex|nsp|nph|nnotes|3.1",
        )
        extended = {
            "name": "E", "description": "d", "personality": "p", "scenario": "s",
            "mesExamples": "formatted", "mesExamplesRaw": "raw", "charInstruction": "ci",
            "extensions": {"depth_prompt": {"prompt": "depth note", "depth": 4}},
        }
        self.assertEqual(
            out("{{mesExamplesRaw}}|{{mesExamples}}|{{charInstruction}}|{{charDepthPrompt}}|{{charDescription}}", char=extended),
            "raw|formatted|ci|depth note|d",
        )

    def test_unknown_and_unverified_macros_stay_literal(self):
        template = (
            "{{unknown}}|{{ Mystery :: Arg }}|{{unknown {{char}} }}|{{datetime}}|{{groupOnly}}|"
            "{{unclosed|{{if char}}unterminated"
        )
        result, ops = render(template)
        self.assertEqual(
            result,
            "{{unknown}}|{{ Mystery :: Arg }}|{{unknown {{char}} }}|{{datetime}}|{{groupOnly}}|"
            "{{unclosed|{{if char}}unterminated",
        )
        self.assertEqual(ops, EMPTY_OPS)
        self.assertEqual(out("{{char}}|{{unknown}}", char={"name": "阿岚"}), "阿岚|{{unknown}}")

    def test_case_whitespace_comments_and_legacy_final_strip(self):
        self.assertEqual(out("{{ char }}|{{CHAR}}|{{Scenario}}|{{  personality  }}"), "阿岚|阿岚|SC|PE")
        self.assertEqual(out("A{{// hidden comment }}B"), "AB")
        self.assertEqual(out("A{{//}}hidden {{char}} text{{///}}B"), "AB")
        self.assertEqual(out("  {{char}}  "), "阿岚")
        self.assertEqual(render(None)[0], "")
        self.assertEqual(out("{{noop}}x{{noop}}"), "x")

    def test_conditionals_legacy_parity(self):
        self.assertEqual(out("{{if mesExamples}}HAS{{else}}NONE{{/if}}", char=dict(CHAR, mesExample="")), "NONE")
        self.assertEqual(out("{{ if {{scenario}} }}有场景：{{scenario}}{{ else }}无场景{{/if}}"), "有场景：SC")
        self.assertEqual(out("{{ if {{scenario}} }}有场景：{{scenario}}{{ else }}无场景{{/if}}", char=dict(CHAR, scenario="")), "无场景")
        self.assertEqual(out("{{if personality}}{{personality}}{{/if}}"), "PE")
        self.assertEqual(out("{{if unknownKey}}X{{else}}Y{{/if}}"), "X")
        self.assertEqual(out("{{if char}}{{if scenario}}BOTH{{/if}}{{/if}}"), "BOTH")
        self.assertEqual(out("{{if scenario}}A{{else}}{{if personality}}B{{/if}}{{/if}}"), "A")

    def test_condition_falsy_values_and_negation(self):
        for value in ("false", "FALSE", "0", "off", "OFF", "no", "No", " false "):
            with self.subTest(value=value):
                self.assertEqual(out("{{if " + value + "}}T{{else}}F{{/if}}"), "F")
                self.assertEqual(out("{{if !" + value + "}}T{{else}}F{{/if}}"), "T")
        self.assertEqual(out("{{if }}T{{else}}F{{/if}}"), "F")
        for value in ("yes", "1", "on", "true", "null", "anything"):
            with self.subTest(value=value):
                self.assertEqual(out("{{if " + value + "}}T{{else}}F{{/if}}"), "T")
        self.assertEqual(out("{{if no}}T{{else}}F{{/if}}", char={"name": "n", "personality": "no"}), "F")
        self.assertEqual(out("{{if personality}}T{{else}}F{{/if}}|{{if !personality}}T{{else}}F{{/if}}",
                             char={"name": "n", "personality": "no"}), "F|T")
        self.assertEqual(out("{{if description}}T{{else}}F{{/if}}|{{if !description}}T{{else}}F{{/if}}",
                             char={"name": "n", "description": ""}), "F|T")
        self.assertEqual(out("{{if {{getvar::flag}}}}T{{else}}F{{/if}}|{{if !{{getvar::flag}}}}T{{else}}F{{/if}}",
                             variables={"chat": {"flag": "false"}}), "F|T")
        self.assertEqual(out("{{if .local}}L{{/if}}{{if $global}}G{{/if}}",
                             variables={"chat": {"local": "0"}, "globals": {"global": "1"}}), "G")

    def test_only_selected_conditional_branch_evaluates(self):
        template = "{{if {{getvar::flag}}}}{{setvar::taken::yes}}{{else}}{{setvar::wrong::bad}}{{/if}}{{getvar::taken}}|{{hasvar::wrong}}"
        self.assertEqual(out(template, variables={"chat": {"flag": "1"}}), "yes|false")
        template = "{{if {{getvar::flag}}}}{{setvar::wrong::bad}}{{else}}{{setvar::taken::else-path}}{{/if}}{{getvar::taken}}|{{hasvar::wrong}}"
        self.assertEqual(out(template, variables={"chat": {"flag": "no"}}), "else-path|false")
        nested = "{{if .a}}A{{if .b}}B{{else}}b{{/if}}{{else}}{{if .c}}C{{/if}}tail{{/if}}"
        self.assertEqual(out(nested, variables={"chat": {"a": "1", "b": "no", "c": "1"}}), "Ab")
        self.assertEqual(out(nested, variables={"chat": {"a": "no", "b": "1", "c": "1"}}), "Ctail")

    def test_escaped_braces_stay_literal_through_recursion(self):
        self.assertEqual(out(r"\{\{char\}\} {{char}}"), "{{char}} 阿岚")
        self.assertEqual(out(r"{{setvar::x::\{\{user\}\}}}{{getvar::x}}"), "{{user}}")
        variables = {"chat": {"escaped": r"\{\{user\}\}", "outer": "{{getvar::escaped}}"}}
        self.assertEqual(out("{{getvar::outer}}|{{getvar::escaped}}", variables=variables), "{{user}}|{{user}}")
        self.assertEqual(out("{{getvar::raw}}", variables={"chat": {"raw": r"\{\{getvar::raw\}\}"}}), "{{getvar::raw}}")

    def test_text_control_macros(self):
        self.assertEqual(out("a{{newline}}b"), "a\nb")
        self.assertEqual(out("a{{newline::3}}b"), "a\n\n\nb")
        self.assertEqual(out("a{{space}}b|a{{space::4}}b"), "a b|a    b")
        self.assertEqual(out("a{{newline::0}}b|a{{space::0}}b"), "ab|ab")
        self.assertEqual(out("{{reverse::Hello World}}"), "dlroW olleH")
        self.assertEqual(out("{{reverse::abc}}|{{reverse}}  ab c {{/reverse}}"), "cba|c ba")
        self.assertEqual(render("  a  ", strip_output=False)[0], "  a  ")
        self.assertEqual(render("{{reverse::\\{\\{x\\}\\}}}")[0], "}}x{{")

    def test_trim_markers_and_legacy_newline_rules(self):
        self.assertEqual(out("A\n{{trim}}\nB"), "AB")
        self.assertEqual(out("A\r\n{{trim}}\r\nB"), "AB")
        self.assertEqual(out("x{{trim}}y"), "xy")
        keep = {"strip_output": False}
        self.assertEqual(render("A \n{{trim}}\n B", **keep)[0], "A  B")
        self.assertEqual(render("A  {{trimStart}}     B", **keep)[0], "A  B")
        self.assertEqual(render("A     {{trimEnd}}  B", **keep)[0], "A  B")
        self.assertEqual(render("  A\n{{trimStart}}   \n B  ", **keep)[0], "  A\nB  ")
        self.assertEqual(render("  A   \n{{trimEnd}}\n B  ", **keep)[0], "  A\n B  ")
        self.assertEqual(render("  a  {{newline}}  b  ", **keep)[0], "  a  \n  b  ")
        self.assertEqual(render("  a  {{newline}}  b  ")[0], "a  \n  b")

    def test_random_accepts_injectable_rng_and_legacy_lists(self):
        template = "{{random::a::b::c}}|{{random::a::b::c}}|{{random::a::b::c}}"
        self.assertEqual(out(template, rng=sequence(0.0, 0.5, 0.999)), "a|b|c")
        self.assertEqual(out(template, rng=sequence(0.0, 0.5, 0.999)), "a|b|c")
        self.assertEqual(out("{{random a,b}}", rng=lambda: 0.99), "b")
        self.assertEqual(out(r"{{random a\,b,c}}", rng=lambda: 0.0), "a,b")
        self.assertEqual(out("{{random:a::b::c}}", rng=lambda: 0.0), "a")
        self.assertEqual(out("{{random::a,b::c}}", rng=lambda: 0.0), "a,b")
        self.assertEqual(out("{{random::solo}}", rng=lambda: 0.9), "solo")
        self.assertEqual(out("{{random::}}", rng=lambda: 0.9), "")

    def test_default_random_and_roll_use_secrets(self):
        with mock.patch("backend.st_macro_engine.secrets.randbelow", return_value=1) as randbelow:
            self.assertEqual(out("{{random::a::b::c}}"), "b")
            randbelow.assert_called_once_with(3)
        with mock.patch("backend.st_macro_engine.secrets.randbelow", return_value=3) as randbelow:
            self.assertEqual(out("{{roll::1d6}}"), "4")
            randbelow.assert_called_once_with(6)
        self.assertIn(out("{{random::a::b::c}}"), {"a", "b", "c"})
        self.assertIn(out("{{roll::1d6}}"), {"1", "2", "3", "4", "5", "6"})

    def test_pick_is_stable_by_chat_source_position_and_seed(self):
        template = "{{pick::a::b::c::d::e::f::g::h}}|{{pick::a::b::c::d::e::f::g::h}}"
        first = out(template, context={"chatId": "room-1"})
        self.assertEqual(first, "b|b")
        self.assertEqual(out(template, context={"chatId": "room-1"}), first)
        self.assertEqual(out(template, context={"chatId": "room-2"}), "f|h")
        seeded = {out("{{pick::a::b::c::d::e::f::g::h}}", context={"chatId": "room-1", "pickSeed": seed})
                  for seed in ("one", "two", "three", "four")}
        self.assertGreater(len(seeded), 1)
        self.assertEqual(out("{{pick::a::b::c::d::e::f::g::h}}", context={"chatId": "room-1", "pickSeed": "two"}),
                         out("{{pick::a::b::c::d::e::f::g::h}}", context={"chatId": "room-1", "pickSeed": "two"}))

    def test_pick_does_not_consume_rng(self):
        def forbidden():
            raise AssertionError("pick must not call the runtime rng")
        result, _ = render("{{pick::a::b::c}}", rng=forbidden)
        self.assertIn(result, {"a", "b", "c"})
        self.assertEqual(out("{{pick::x::x::x}}", rng=forbidden), "x")

    def test_roll_dice_modifiers_and_bounds(self):
        self.assertEqual(out("{{roll::3d6+4}}", rng=sequence(0.0, 0.5, 0.99)), "15")
        self.assertEqual(out("{{roll::3d6+4}}", rng=lambda: 0.0), "7")
        self.assertEqual(out("{{roll::3d6+4}}", rng=lambda: 0.999999), "22")
        self.assertEqual(out("{{roll 1d6}}", rng=lambda: 0.0), "1")
        self.assertEqual(out("{{roll:1d6}}", rng=lambda: 0.99), "6")
        self.assertEqual(out("{{roll::6}}", rng=lambda: 0.0), "1")
        self.assertEqual(out("{{roll::d20-2}}", rng=lambda: 0.0), "-1")
        self.assertEqual(out("{{roll::2D4+1}}", rng=lambda: 0.5), "7")
        self.assertEqual(out("{{roll::1d6+100}}", rng=lambda: 0.0), "101")
        self.assertEqual(out("{{roll::1d6-100}}", rng=lambda: 0.0), "-99")
        calls = []

        def counted():
            calls.append(1)
            return 0.0

        self.assertEqual(out("{{roll::3d6}}", rng=counted), "3")
        self.assertEqual(len(calls), 3)

    def test_roll_invalid_formulas_and_safety_bounds(self):
        for formula in ("0d6", "1d0", "3d6 + 4", "1d6+2+3", "abc", "2*3d6", "0", "01", "1d", "d", "1d6+", "-1d6"):
            with self.subTest(formula=formula):
                self.assertEqual(out("{{roll::" + formula + "}}", rng=lambda: 0.5), "")
        self.assertEqual(out("{{roll}}"), "")
        self.assertEqual(out("{{roll::101d6}}", rng=lambda: 0.5), "")
        self.assertEqual(out("{{roll::1d1000001}}", rng=lambda: 0.5), "")
        self.assertEqual(out("{{roll::100d6}}", rng=lambda: 0.0), "100")
        self.assertEqual(out("{{roll::1d1000000}}", rng=lambda: 0.0), "1")
        self.assertEqual(out("{{roll::4d6+2}}", rng=lambda: 0.5, limits=MacroLimits(max_dice=3)), "")
        with self.assertRaises(ValueError):
            out("{{random::a::b}}", rng=lambda: 1.0)
        with self.assertRaises(TypeError):
            out("{{random::a::b}}", rng=lambda: "0.5")

    def test_time_macros_with_fixed_injectable_clock(self):
        calls = []

        def clock():
            calls.append(1)
            return datetime(2026, 1, 2, 15, 4, 5)

        template = (
            "{{time}}|{{time::UTC+2}}|{{time::UTC-7}}|{{date}}|{{weekday}}|{{isotime}}|{{isodate}}|"
            "{{time_UTC+2}}|{{datetimeformat::YYYY-MM-DD HH:mm:ss}}|{{datetimeformat::LLLL}}|{{datetime}}"
        )
        result, _ = render(template, clock=clock)
        self.assertEqual(
            result,
            "3:04 PM|5:04 PM|8:04 AM|January 2, 2026|Friday|15:04|2026-01-02|5:04 PM|"
            "2026-01-02 15:04:05|Friday, January 2, 2026 3:04 PM|{{datetime}}",
        )
        self.assertEqual(len(calls), 1)

    def test_datetimeformat_tokens_midnight_noon_and_offsets(self):
        naive = {"clock": lambda: datetime(2026, 1, 2, 15, 4, 5)}
        self.assertEqual(
            out("{{datetimeformat::MMMM Do, YYYY [at] h:mm:ss A (dddd)}}|{{datetimeformat::YYYY-MM-DDTHH:mm:ssZ}}", **naive),
            "January 2nd, 2026 at 3:04:05 PM (Friday)|2026-01-02T15:04:05+00:00",
        )
        aware = {"clock": lambda: datetime(2026, 1, 2, 15, 4, 5, tzinfo=timezone(timedelta(hours=8)))}
        self.assertEqual(out("{{time}}|{{time::UTC+2}}|{{datetimeformat::Z ZZ X x}}", **aware),
                         "3:04 PM|9:04 AM|+08:00 +0800 1767337445 1767337445000")
        midnight = {"clock": lambda: datetime(2026, 1, 2, 0, 4, 5)}
        self.assertEqual(out("{{time}}|{{datetimeformat::hh:mm:ss A a k kk}}", **midnight),
                         "12:04 AM|12:04:05 AM am 24 24")
        noon = {"clock": lambda: datetime(2026, 1, 2, 12, 4, 5)}
        self.assertEqual(out("{{time}}|{{datetimeformat::YYYY/MM/DD H:m:s}}", **noon),
                         "12:04 PM|2026/01/02 12:4:5")
        self.assertEqual(out("{{time::not-a-zone}}", **naive), "3:04 PM")
        with self.assertRaises(TypeError):
            out("{{time}}", clock=lambda: "not a datetime")

    def test_variable_get_set_add_inc_dec_has_delete_both_scopes(self):
        variables = {"chat": {"score": "4", "name": "Lin", "padded": "007"}, "globals": {"theme": "dark"}}
        template = (
            "{{setvar::mood::calm}}[{{getvar::mood}}]|{{addvar::score::3}}[{{getvar::score}}]|"
            "{{incvar::score}}/{{decvar::score}}/{{getvar::score}}|{{incvar::fresh}}|"
            "{{addvar::name::!}}[{{getvar::name}}]|[{{getvar::padded}}]|[{{getvar::missing}}]|"
            "{{getglobalvar::theme}}|{{setglobalvar::theme::light}}[{{getglobalvar::theme}}]|"
            "{{incglobalvar::visits}}/{{decglobalvar::visits}}/{{getglobalvar::visits}}|"
            "{{hasvar::mood}}/{{hasglobalvar::theme}}/{{hasvar::nope}}/{{hasglobalvar::nope}}|"
            "{{deletevar::mood}}{{hasvar::mood}}{{getvar::mood}}|{{deleteglobalvar::theme}}{{hasglobalvar::theme}}"
        )
        self.assertEqual(
            out(template, variables=variables),
            "[calm]|[7]|8/7/7|1|[Lin!]|[7]|[]|dark|[light]|1/0/0|true/true/false/false|false|false",
        )

    def test_variable_add_numeric_strings_and_lists(self):
        variables = {"chat": {"num": 5, "text": "T", "arr": ["zero"]}, "globals": {"g": "5"}}
        template = (
            "{{addvar::num::2.5}}{{addvar::text::x}}{{addvar::arr::one}}{{addvar::arr::two}}"
            "{{addvar::fresh::hello}}{{addvar::neg::x}}{{addglobalvar::g::x}}"
            "[{{getvar::num}}]|[{{getvar::text}}]|[{{getvar::arr}}]|[{{getvar::fresh}}]|[{{getvar::neg}}]|[{{getglobalvar::g}}]"
        )
        result, ops = render(template, variables=variables)
        self.assertEqual(result, '[7.5]|[Tx]|[["zero","one","two"]]|[hello]|[x]|[5x]')
        self.assertEqual(out("{{decvar::x}}|{{incvar::s}}|{{incvar::missing}}",
                             variables={"chat": {"s": "foo"}}), "-1|foo1|1")
        self.assertEqual(out("{{addvar::obj::x}}[{{getvar::obj}}]", variables={"chat": {"obj": {"a": 1}}}), '[{"a":1}x]')
        self.assertEqual(out("{{addvar::z::x}}{{addvar::p::x}}{{getvar::z}}|{{getvar::p}}",
                             variables={"chat": {"z": "0", "p": "007"}}), "x|7x")

    def test_varkey_arrays_objects_globals_and_json_strings(self):
        variables = {
            "chat": {"items": ["zero"], "data": {"name": "x", "0": "zero-key"}, "json": '["a",1]'},
            "globals": {"gitems": [10, 20]},
        }
        template = (
            "{{getvarkey::items::0}}|{{getvarkey::data::name}}|{{getvarkey::data::0}}|{{getvarkey::json::1}}|"
            "{{getvarkey::items::9}}|{{getvarkey::items::-1}}|{{getvarkey::items::bad}}|{{getglobalvarkey::gitems::1}}|"
            "{{setvarkey::items::2::two}}{{getvar::items}}|{{setvarkey::items::1::one}}{{getvar::items}}|"
            "{{setglobalvarkey::gitems::0::5}}{{getglobalvar::gitems}}|{{setvarkey::json::1::b}}{{getvar::json}}|"
            "{{setvarkey::data::k::v}}{{getvarkey::data::k}}|{{setvarkey::items::bad::nope}}{{getvar::items}}"
        )
        self.assertEqual(
            out(template, variables=variables),
            'zero|x|zero-key|1||||20|["zero",null,"two"]|["zero","one","two"]|["5",20]|'
            '["a","b"]|v|["zero","one","two"]',
        )

    def test_collection_bounds_and_failed_key_writes_are_noops(self):
        variables = {"chat": {"items": ["a", "b"], "scalar": 7}}
        template = "{{setvarkey::items::4::x}}{{setvarkey::scalar::0::x}}{{setvarkey::fresh::5::x}}{{setvarkey::fresh::1::y}}{{getvar::items}}|{{getvar::scalar}}|{{getvar::fresh}}"
        result, ops = render(template, variables=variables,
                             limits=MacroLimits(max_collection_items=4))
        self.assertEqual(result, '["a","b"]|7|[null,"y"]')
        self.assertEqual([op["value"] for op in ops["ops"]], [[None, "y"]])
        self.assertEqual(variables, {"chat": {"items": ["a", "b"], "scalar": 7}})
        with self.assertRaises(MacroLimitError):
            out("{{addvar::items::c}}", variables={"chat": {"items": ["a", "b", "c"]}},
                limits=MacroLimits(max_collection_items=3))

    def test_operations_are_ordered_and_summary_is_net(self):
        variables = {"chat": {"hp": 1, "tmp": "keep"}, "globals": {"visits": 4, "theme": "dark"}}
        snapshot = copy.deepcopy(variables)
        template = (
            "{{incvar::hp}}{{setvar::tmp::gone}}{{deletevar::tmp}}{{setglobalvar::theme::light}}"
            "{{incglobalvar::visits}}{{incvar::hp}}"
        )
        result, ops = render(template, variables=variables)
        self.assertEqual(result, "253")
        self.assertEqual(ops["ops"], [
            {"op": "set", "scope": "chat", "name": "hp", "value": 2},
            {"op": "set", "scope": "chat", "name": "tmp", "value": "gone"},
            {"op": "delete", "scope": "chat", "name": "tmp"},
            {"op": "set", "scope": "globals", "name": "theme", "value": "light"},
            {"op": "set", "scope": "globals", "name": "visits", "value": 5},
            {"op": "set", "scope": "chat", "name": "hp", "value": 3},
        ])
        self.assertEqual(ops["sets"], {"chat": {"hp": 3}, "globals": {"theme": "light", "visits": 5}})
        self.assertEqual(ops["deletes"], {"chat": ["tmp"], "globals": []})
        self.assertEqual(variables, snapshot)

        replayed = copy.deepcopy(variables)
        for op in ops["ops"]:
            scope = replayed[op["scope"]]
            if op["op"] == "set":
                scope[op["name"]] = copy.deepcopy(op["value"])
            else:
                scope.pop(op["name"], None)
        self.assertEqual(replayed, {"chat": {"hp": 3}, "globals": {"theme": "light", "visits": 5}})

    def test_caller_inputs_are_not_mutated(self):
        char = {"name": "阿岚", "description": "D", "tags": ["a"]}
        persona = {"name": "小满", "description": "P", "meta": {"x": 1}}
        context = {"group": ["阿岚", "青禾"], "model": "m"}
        variables = {"chat": {"arr": [{"n": 1}], "obj": {"k": "v"}, "x": 1}, "globals": {"g": ["a"]}}
        snapshot = copy.deepcopy((char, persona, context, variables))
        render(
            "{{user}}{{persona}}{{description}}{{addvar::arr::z}}{{addvar::g::b}}{{setvarkey::obj::n::2}}"
            "{{setvarkey::new::0::a}}{{setglobalvar::fresh::v}}{{incvar::x}}{{deletevar::nope}}",
            char=char, persona=persona, context=context, variables=variables,
        )
        self.assertEqual((char, persona, context, variables), snapshot)

    def test_shorthand_get_set_add_sub_inc_dec(self):
        template = (
            "{{.s = start}}[{{.s}}]{{.s += 5}}[{{.s}}]{{.s -= 2}}[{{.s}}]{{.s += tail}}[{{.s}}]"
            "{{.s -= bad}}[{{.s}}]{{$g++}}/{{$g--}}/{{$g--}}/{{$g}}"
        )
        result, ops = render(template)
        self.assertEqual(result, "[start][start5][start5-2][start5-2tail][start5-2tail]1/0/-1/-1")
        self.assertEqual(ops["sets"], {"chat": {"s": "start5-2tail"}, "globals": {"g": -1}})
        self.assertEqual(out("{{.n = 5}}{{.n++}}/{{.n--}}/{{.n}}/{{.n += 2}}/{{.n}}"), "6/5/5//7")
        self.assertEqual([op["value"] for op in ops["ops"] if op["scope"] == "chat" and op["name"] == "s"],
                         ["start", "start5", "start5-2", "start5-2tail"])
        self.assertEqual(out("{{.cast = {{user}}!}}{{.cast}}"), "小满!")
        self.assertEqual(out("{{.flag = no}}{{if .flag}}T{{else}}F{{/if}}"), "F")

    def test_shorthand_fallbacks_are_lazy_and_assign(self):
        variables = {"chat": {"empty": "", "zero": "0", "no": "no", "existing": "kept", "z": "zen"}}
        template = (
            "{{.missing ?? fallback}}|{{.missing || orfallback}}|{{.empty ?? fallback}}|"
            "{{.empty || orfallback}}|{{.zero || zero-or}}|{{.no || no-or}}|"
            "{{.existing || nope}}|{{.existing ?? nope}}|{{.z ?? nope}}"
        )
        self.assertEqual(out(template, variables=variables),
                         "fallback|orfallback||orfallback|zero-or|no-or|kept|kept|zen")
        assign = (
            "{{.x ??= first}}{{.x ??= second}}{{.x}}|{{.y ||= why}}{{.y ||= again}}{{.y}}|"
            "{{.empty ??= fill}}{{.empty}}|{{.e ||= filled}}{{.e}}"
        )
        result, ops = render(assign, variables=variables)
        self.assertEqual(result, "firstfirstfirst|whywhywhy||filledfilled")
        self.assertEqual([(op["name"], op["value"]) for op in ops["ops"]],
                         [("x", "first"), ("y", "why"), ("e", "filled")])
        lazy = "{{.ok || {{setvar::bad::yes}}}}{{.ok}}{{hasvar::bad}}|{{.ok ?? {{setvar::bad::yes}}}}{{hasvar::bad}}"
        self.assertEqual(out(lazy, variables={"chat": {"ok": "fine"}}), "finefinefalse|finefalse")
        self.assertEqual(out("{{.missing || {{incvar::calls}}}}{{.missing || {{incvar::calls}}}}{{getvar::calls}}"), "122")
        dollar = "{{.missing |= local-fallback}}{{.missing}}|{{$absent ??= global-fallback}}{{$absent}}"
        self.assertEqual(out(dollar), "local-fallbacklocal-fallback|global-fallbackglobal-fallback")

    def test_shorthand_comparisons_and_numeric_coercion(self):
        template = (
            "{{.n > 4}}|{{.n >= 5}}|{{.n < 5}}|{{.n <= 5}}|{{.n == 5}}|{{.n != 5}}|"
            "{{.n > x}}|{{.e ==}}|{{.e !=}}|{{.s == 5}}|{{.e ?? null}}|{{if {{.n >= 5}}}}ok{{else}}bad{{/if}}"
        )
        variables = {"chat": {"n": "5", "e": "", "s": "5.0"}}
        self.assertEqual(out(template, variables=variables),
                         "true|true|false|true|true|false|false|true|false|true||ok")
        self.assertEqual(out("{{.n >= 5.0}}|{{.n <= 4.999}}|{{.n < 5.1}}", variables=variables), "true|false|true")
        self.assertEqual(out("{{getvar::x}}|{{.x}}|{{getvarkey::arr::0}}",
                             variables={"chat": {"x": "0010", "arr": ["007", "8.50"]}}), "10|10|7")
        self.assertEqual(out("{{getvar::x}}", variables={"chat": {"x": "1e3"}}), "1000")

    def test_scoped_setvar_trims_and_dedents_and_hashes_preserve(self):
        variables = {"chat": {"items": []}}
        result, ops = render("A{{setvar::x}}  hello\n    world  {{/setvar}}B[{{getvar::x}}]", variables=variables)
        self.assertEqual(result, "AB[hello\n  world]")
        self.assertEqual(ops["ops"], [{"op": "set", "scope": "chat", "name": "x", "value": "hello\n  world"}])
        exact, ops = render("A{{#setvar::code}}\n    line1\n      line2\n{{/setvar}}B", strip_output=False)
        self.assertEqual(exact, "AB")
        self.assertEqual(ops["ops"][0]["value"], "\n    line1\n      line2\n")
        self.assertEqual(out("{{setglobalvar::g}}  hi  {{/setglobalvar}}{{getglobalvar::g}}"), "hi")
        self.assertEqual(out("{{addvar::log}} line {{/addvar}}{{addvar::log}}two{{/addvar}}[{{getvar::log}}]"), "[linetwo]")
        self.assertEqual(out("{{setvar::outer}}A{{setvar::inner}}B{{/setvar}}C{{/setvar}}[{{getvar::outer}}]|[{{getvar::inner}}]"),
                         "[AC]|[B]")
        self.assertEqual(out("{{setvar name}}  value  {{/setvar}}[{{getvar::name}}]"), "[value]")
        self.assertEqual(render("{{setvar::x::a{{trim}}b}}{{getvar::x}}"), ("ab", {
            "ops": [{"op": "set", "scope": "chat", "name": "x", "value": "ab"}],
            "sets": {"chat": {"x": "ab"}, "globals": {}}, "deletes": {"chat": [], "globals": []},
        }))

    def test_scoped_reverse_trim_and_inline_fallback(self):
        self.assertEqual(out("{{reverse}}  ab c {{/reverse}}"), "c ba")
        self.assertEqual(out("{{#reverse}} ab {{/reverse}}"), "ba")
        self.assertEqual(render("{{#reverse}} ab {{/reverse}}", strip_output=False)[0], " ba ")
        self.assertEqual(out("{{trim}}  x  {{/trim}}"), "x")
        self.assertEqual(out("a{{trim}}b"), "ab")
        self.assertEqual(out("x{{trim}}  y  {{/trim}}z"), "xyz")
        self.assertEqual(out("{{#trim}}\n x \n{{/trim}}", strip_output=False), "\n x \n")
        self.assertEqual(out("{{setvar::unfinished}}text"), "{{setvar::unfinished}}text")

    def test_recursive_values_are_bounded_by_max_depth(self):
        variables = {"chat": {"a": "{{getvar::b}}", "b": "{{getvar::c}}", "c": "ok {{char}}"}}
        expected = {0: "{{getvar::b}}", 1: "{{getvar::c}}", 2: "ok {{char}}", 3: "ok 阿岚", 4: "ok 阿岚"}
        for depth, value in expected.items():
            with self.subTest(depth=depth):
                self.assertEqual(out("{{getvar::a}}", variables=variables, limits=MacroLimits(max_depth=depth)), value)
        loop = "{{getvar::loop}}"
        for depth in (0, 1, 8, 16):
            result = out(loop, variables={"chat": {"loop": loop}}, limits=MacroLimits(max_depth=depth))
            self.assertEqual(result, loop)
            self.assertLessEqual(len(result), 4096)
        doubled = "{{getvar::x}}{{getvar::x}}"
        for depth in (0, 1, 2, 3):
            result = out("{{getvar::x}}", variables={"chat": {"x": doubled}}, limits=MacroLimits(max_depth=depth))
            self.assertEqual(result.count("{{getvar::x}}"), 2 ** (depth + 1))
            self.assertEqual(result, "{{getvar::x}}" * (2 ** (depth + 1)))
        self.assertEqual(out("{{char}}", char={"name": "{{char}}"}), "{{char}}")
        self.assertEqual(out("{{user}}", persona={"name": "{{user}}"}), "{{user}}")

    def test_resource_limits_raise_macro_limit_error(self):
        with self.assertRaises(MacroLimitError):
            out("x" * 21, limits=MacroLimits(max_input_chars=20))
        with self.assertRaises(MacroLimitError):
            out("{{char}}" * 11, limits=MacroLimits(max_macro_calls=10))
        with self.assertRaises(MacroLimitError):
            out("{{newline::20}}", limits=MacroLimits(max_output_chars=10))
        with self.assertRaises(MacroLimitError):
            out("x" * 10 + "{{char}}", limits=MacroLimits(max_output_chars=100, max_work_chars=10))
        nested = "{{if char}}" * 40 + "X" + "{{/if}}" * 40
        with self.assertRaises(MacroLimitError):
            out(nested)
        self.assertEqual(out(nested, limits=MacroLimits(max_nesting=64)), "X")
        with self.assertRaises(ValueError):
            MacroLimits(max_depth=-1)
        with self.assertRaises(ValueError):
            MacroLimits(max_output_chars=0)
        with self.assertRaises(TypeError):
            out("{{char}}", limits={"max_depth": 2})
        self.assertEqual(out("{{char}}", limits=MacroLimits(max_depth=0)), "阿岚")
        with self.assertRaises(MacroLimitError):
            out("{{getvar::x}}", variables={"chat": {"x": "{{getvar::x}}{{getvar::x}}"}},
                limits=MacroLimits(max_depth=20, max_output_chars=5000, max_work_chars=5000))

    def test_no_eval_or_code_execution(self):
        probes = (
            "{{7*7}}", "{{__import__('os').system('echo hacked')}}", "{{eval::1+1}}",
            "{{roll::__import__('os').popen('id')}}", "{{exec::print(1)}}",
        )
        for probe in probes:
            with self.subTest(probe=probe):
                result = out(probe, rng=lambda: 0.5)
                self.assertNotIn("49", result)
                if "roll" in probe:
                    self.assertEqual(result, "")
                else:
                    self.assertEqual(result, probe)
        self.assertEqual(out("{{__import__('os').system('echo should-not-run')}}"),
                         "{{__import__('os').system('echo should-not-run')}}")
        result, ops = render("{{.x = __import__('os').getcwd()}}{{.x}}")
        self.assertEqual(result, "__import__('os').getcwd()")
        self.assertEqual(ops["sets"]["chat"]["x"], "__import__('os').getcwd()")

    def test_legacy_angle_markers(self):
        result = out("<USER> / <bot> / <CHAR> / <GROUP> / <CHARIFNOTGROUP> / <user>")
        self.assertEqual(result, "小满 / 阿岚 / 阿岚 / 阿岚 / 阿岚 / 小满")

    def test_group_participant_and_solo_behavior(self):
        template = "{{group}}|{{groupNotMuted}}|{{notChar}}|{{charIfNotGroup}}"
        members = [{"name": "阿岚"}, {"name": "白榆", "muted": True}, {"name": "青禾"}, {"name": "阿岚"}]
        self.assertEqual(out(template, context={"group": members}), "阿岚, 白榆, 青禾, 阿岚|阿岚, 青禾, 阿岚|白榆, 青禾, 小满|")
        self.assertEqual(out(template), "阿岚|阿岚|小满|阿岚")
        self.assertEqual(out(template, persona=None), "阿岚|阿岚||阿岚")
        self.assertEqual(out(template, context={"group": ["阿岚", "青禾"]}), "阿岚, 青禾|阿岚, 青禾|青禾, 小满|")
        self.assertEqual(out("{{group}}|{{groupNotMuted}}|{{notChar}}|{{charIfNotGroup}}",
                             context={"group": "甲, 乙", "groupNotMuted": "甲", "notChar": "乙", "charIfNotGroup": ""}),
                         "甲, 乙|甲|乙|")

    def test_original_is_one_shot_and_missing_context_is_empty(self):
        self.assertEqual(out("{{original}}|{{original}}|{{if original}}Y{{else}}N{{/if}}",
                             context={"original": "ORIG"}), "ORIG||N")
        self.assertEqual(out("[{{original}}]"), "[]")
        self.assertEqual(out("{{lastMessage}}|{{lastUserMessage}}|{{model}}|{{persona}}"), "|||旅者设定")
        self.assertEqual(out("{{original}}", context={"original": "{{char}}"}).strip(), "阿岚")


if __name__ == "__main__":
    unittest.main()
