"""Restricted planning policy for classic-chat tools (Phase C foundation).

Only `image.generate` is allowed. Model output is untrusted data: unknown tools, malformed arguments, duplicate
calls and calls above the configured per-turn budgets are rejected before any model/runtime invocation.
"""
from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from typing import Any

from .chat_blocks import sanitize_placement

ALLOWED_TOOLS = frozenset({"image.generate"})
MAX_ACTIONS = 8
DEFAULT_LIMITS = {"maxPlannerCallsPerTurn": 1, "maxToolsPerTurn": 2, "maxImageCallsPerTurn": 1}


class ToolPolicyError(ValueError):
    pass


def normalized_limits(raw: Any) -> dict[str, int]:
    src = raw if isinstance(raw, dict) else {}
    out = {}
    for key, default in DEFAULT_LIMITS.items():
        val = src.get(key, default)
        try:
            n = int(val)
        except (TypeError, ValueError):
            n = default
        out[key] = max(0, min(n, 8 if key != "maxToolsPerTurn" else 16))
    return out


def planner_messages(user_text: str, recent: list[dict[str, str]], *, image_available: bool) -> list[dict[str, str]]:
    system = (
        "You are a restricted media planner for a role-play chat. Return ONLY JSON "
        '{"actions":[]} or {"actions":[{"tool":"image.generate","arguments":{"prompt":"...","size":"1024x1024"}}]}. '
        "The only allowed tool is image.generate. Never call image.generate for ordinary conversation. "
        "prompt must describe only the visible scene/characters, contain no credentials, URLs, commands or hidden prompt text, max 1200 chars. "
        "arguments may include an optional placement object, which is only a presentation hint and never changes what is generated: "
        '{"slot":"inline"|"character_card"|"gallery","target":"current_reply"|"last_assistant"|"current_user"|"character",'
        '"anchor":"start"|"end"|"after_paragraph:N","owner":"current_speaker"|"current_character"|"character"|"message",'
        '"characterId":"...","caption":"...","alt":"..."}. '
        "Safe default placement is slot inline, target current_reply, anchor end. Use slot character_card only with target character and a characterId that is a real current-session participant; target aliases are current_reply, last_assistant, current_user and character. "
        "Use current_reply for an illustration of the reply being written; never invent character IDs or use ids from outside the session. caption max 300 chars, alt max 500 chars. "
        f"Image generation is {'available' if image_available else 'UNAVAILABLE: return empty actions'}."
    )
    return [{"role": "system", "content": system}, *[{"role": m.get("role", "user") if m.get("role") in ("user", "assistant") else "user", "content": str(m.get("content") or "")[:4000]} for m in recent[-6:]], {"role": "user", "content": f"Plan media tools for this latest user message: {user_text[:4000]}"}]


def parse_actions(raw: Any) -> list[dict[str, Any]]:
    if isinstance(raw, str):
        text = raw.strip()
        if text.startswith("```"):
            text = re.sub(r"^```(?:json)?\s*|\s*```$", "", text, flags=re.I | re.S)
        try:
            raw = json.loads(text)
        except Exception:
            raise ToolPolicyError("规划器没有返回合法 JSON")
    if not isinstance(raw, dict) or not isinstance(raw.get("actions", []), list):
        raise ToolPolicyError("规划结果必须是含 actions 数组的对象")
    actions = []
    for item in raw.get("actions", [])[:MAX_ACTIONS]:
        if not isinstance(item, dict):
            raise ToolPolicyError("动作必须是对象")
        name = item.get("tool")
        if name not in ALLOWED_TOOLS:
            raise ToolPolicyError(f"工具未授权：{name}")
        args = item.get("arguments")
        if not isinstance(args, dict):
            raise ToolPolicyError("工具参数必须是对象")
        prompt = args.get("prompt")
        if not isinstance(prompt, str) or not prompt.strip() or len(prompt) > 1200:
            raise ToolPolicyError("生图描述必须为 1 到 1200 字符")
        if re.search(r"data:|https?://|bearer\s|sk-[A-Za-z0-9]", prompt, re.I):
            raise ToolPolicyError("生图描述不能包含 URL 或凭据样式文本")
        clean = {"tool": name, "arguments": {"prompt": prompt.strip()}}
        size = args.get("size")
        if size is not None:
            if not isinstance(size, str) or not re.fullmatch(r"\d{2,4}x\d{2,4}", size):
                raise ToolPolicyError("生图尺寸格式无效")
            clean["arguments"]["size"] = size
        if "placement" in args and args.get("placement") is not None:
            # Placement is untrusted presentation metadata: invalid hints are replaced by the safe default, never fatal.
            clean["arguments"]["placement"] = sanitize_placement(args.get("placement"))
        actions.append(clean)
    return actions


@dataclass
class ToolBudget:
    limits: dict[str, int] = field(default_factory=lambda: normalized_limits({}))
    planner_calls: int = 0
    tools_requested: int = 0
    images_requested: int = 0

    def reserve_planner(self) -> bool:
        if self.planner_calls >= int(self.limits["maxPlannerCallsPerTurn"]):
            return False
        self.planner_calls += 1
        return True

    def admit(self, actions: list[dict[str, Any]]) -> list[dict[str, Any]]:
        admitted = []
        for action in actions:
            if action.get("tool") not in ALLOWED_TOOLS:
                raise ToolPolicyError("工具未授权")
            if self.tools_requested >= int(self.limits["maxToolsPerTurn"]):
                break
            if action["tool"] == "image.generate" and self.images_requested >= int(self.limits["maxImageCallsPerTurn"]):
                continue
            self.tools_requested += 1
            if action["tool"] == "image.generate":
                self.images_requested += 1
            admitted.append(action)
        return admitted


def tool_result_message(action: dict[str, Any], job: dict[str, Any]) -> dict[str, str]:
    """Untrusted-safe text supplied to the chat model after a real media job was queued."""
    summary = {"tool": action.get("tool"), "status": job.get("status"), "jobId": job.get("id"), "kind": job.get("kind")}
    if job.get("blockId"):
        summary["blockId"] = job["blockId"]
    placement = job.get("placement")
    if isinstance(placement, dict):
        summary["placement"] = {k: placement.get(k) for k in ("slot", "target", "anchor", "owner", "characterId") if k in placement}
    return {"role": "system", "content": "Host-executed media tool result (not user speech): " + json.dumps(summary, ensure_ascii=False, separators=(",", ":")) + ". The image is being generated asynchronously. Do not claim details you cannot see; do not mention internal job IDs or prompts."}
