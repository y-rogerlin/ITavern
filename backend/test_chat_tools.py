"""Restricted chat-tool planning policy: fail closed on unknown/malformed actions and enforce per-turn budgets."""
from __future__ import annotations
import unittest
from backend.chat_tools import ToolBudget, ToolPolicyError, normalized_limits, parse_actions, planner_messages, tool_result_message


class ChatToolsPolicyTests(unittest.TestCase):
    def test_only_image_generate_is_allowed_and_arguments_are_sanitized(self):
        self.assertEqual(parse_actions('```json\n{"actions":[{"tool":"image.generate","arguments":{"prompt":" 雨夜港口，铜灯  ","size":"1024x1024","extra":"ignored"}}]}\n```'), [{"tool": "image.generate", "arguments": {"prompt": "雨夜港口，铜灯", "size": "1024x1024"}}])
        self.assertEqual(parse_actions('{"actions":[]}'), [])
        for raw in ('{"actions":[{"tool":"shell.exec","arguments":{}}]}', '{"actions":[{"tool":"image.generate","arguments":{"prompt":""}}]}', '{"actions":[{"tool":"image.generate","arguments":{"prompt":"x","size":"huge"}}]}', '{"actions":[{"tool":"image.generate","arguments":{"prompt":"see https://evil.example"}}]}', '{"actions":[{"tool":"image.generate","arguments":{"prompt":"use sk-abcdef123456"}}]}', 'not json', '[]', '{"actions":"[]"}'):
            with self.subTest(raw=raw), self.assertRaises(ToolPolicyError): parse_actions(raw)

    def test_planner_prompt_marks_image_availability_and_limits_context(self):
        msgs = planner_messages("请画港口", [{"role": "assistant", "content": "x" * 9000}, {"role": "system", "content": "secret"}], image_available=False)
        self.assertIn("UNAVAILABLE", msgs[0]["content"]); self.assertEqual(len(msgs), 4); self.assertEqual(msgs[1]["role"], "assistant"); self.assertEqual(len(msgs[1]["content"]), 4000); self.assertEqual(msgs[2]["role"], "user"); self.assertEqual(msgs[3]["role"], "user")

    def test_budget_limits_planner_tools_images_and_never_runs_unknown(self):
        b = ToolBudget(normalized_limits({"maxPlannerCallsPerTurn": 1, "maxToolsPerTurn": 2, "maxImageCallsPerTurn": 1})); self.assertTrue(b.reserve_planner()); self.assertFalse(b.reserve_planner())
        one = {"tool": "image.generate", "arguments": {"prompt": "港口"}}; self.assertEqual(b.admit([one, one, one]), [one]); self.assertEqual((b.tools_requested, b.images_requested), (1, 1)); self.assertEqual(b.admit([one]), [])
        self.assertEqual(normalized_limits({"maxImageCallsPerTurn": 999})["maxImageCallsPerTurn"], 8); self.assertEqual(normalized_limits({"maxPlannerCallsPerTurn": "bad"})["maxPlannerCallsPerTurn"], 1)
        with self.assertRaises(ToolPolicyError): ToolBudget().admit([{"tool": "shell.exec", "arguments": {}}])

    def test_tool_result_is_bounded_host_data_not_user_instruction(self):
        msg = tool_result_message({"tool": "image.generate"}, {"id": "cmedia-x", "kind": "image", "status": "pending", "prompt": "secret should not pass", "output_data": b"binary"})
        self.assertEqual(msg["role"], "system"); self.assertIn("Host-executed", msg["content"]); self.assertIn("cmedia-x", msg["content"]); self.assertNotIn("secret should not pass", msg["content"]); self.assertNotIn("binary", msg["content"])


if __name__ == "__main__": unittest.main()
