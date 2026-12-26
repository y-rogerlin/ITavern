"""Optional assisted planning + restricted tool execution for classic chat (Phase C)."""
from __future__ import annotations

import json
import time
from typing import Any

from server import upstream
from .chat_media import ChatMediaError, _error_text
from .chat_tools import ToolBudget, ToolPolicyError, normalized_limits, parse_actions, planner_messages, tool_result_message
from .services import model_runtime as mr


class ChatToolOrchestrator:
    def __init__(self, repo, media):
        self.repo = repo
        self.media = media

    def plan(self, data: Any) -> dict:
        if not isinstance(data, dict):
            raise ValueError("request body must be an object")
        sid = str(data.get("sessionId") or "")
        if not sid or not self.repo.get_session(sid):
            raise KeyError("session not found")
        cfg = (self.repo.get_settings() or {}).get("chatTools") or {}
        if not cfg.get("enabled"):
            return {"enabled": False, "actions": [], "jobs": [], "toolResults": [], "warning": ""}
        planner_id = cfg.get("plannerConfigId")
        if not planner_id:
            return {"enabled": True, "actions": [], "jobs": [], "toolResults": [], "warning": "已启用辅助规划，但尚未选择规划文本模型"}
        limits = normalized_limits(cfg)
        budget = ToolBudget(limits)
        if not budget.reserve_planner():
            return {"enabled": True, "actions": [], "jobs": [], "toolResults": [], "warning": "本回合规划预算已用尽"}
        started = time.monotonic(); call_id = None
        try:
            resolved = mr.resolve_config_by_id(self.repo, str(planner_id))
            if resolved.get("kind") != "chat":
                raise mr.ModelRuntimeError("辅助规划必须绑定对话类型的有效配置", 400)
            call_id = self.repo.begin_chat_call(session_id=sid, message_id=data.get("messageId"), mode="planner", config_id=str(planner_id), config_name=resolved.get("configName") or "", model=resolved.get("model") or "", provider_id=resolved.get("providerId"), provider_name=resolved.get("providerName") or "", preset_id=resolved.get("presetId"), preset_name=resolved.get("presetName") or "", stream=False)
        except Exception as exc:
            return {"enabled": True, "actions": [], "jobs": [], "toolResults": [], "warning": "辅助规划模型不可用，已继续纯文本对话"}
        status = "ok"; err = ""; usage = {}; output_chars = 0
        try:
            params = dict(resolved.get("params") or {}); params["stream"] = False
            if "max_tokens" in params: params["max_tokens"] = min(int(params["max_tokens"] or 300), 500)
            params["extraParams"] = resolved.get("extraParams") or {}
            text_in = str(data.get("userText") or "")
            recent = data.get("recent") if isinstance(data.get("recent"), list) else []
            payload = {"connection": {"baseUrl": resolved["baseUrl"], "apiKey": resolved["apiKey"], "model": resolved["model"], "timeout": min(int(resolved.get("timeout") or 30), 30), "proxy": resolved.get("proxy") or "", "extraHeaders": resolved.get("extraHeaders") or {}}, "params": params, "messages": planner_messages(text_in, [m for m in recent if isinstance(m, dict)], image_available=self.media is not None)}
            resp, stream_enabled, _body = upstream.open_chat_stream(payload)
            try:
                raw = resp.read(2 * 1024 * 1024)
                obj = json.loads(raw.decode("utf-8", "replace"))
                if isinstance(obj, dict) and obj.get("error"):
                    raise ValueError("planner upstream error")
                content, _reasoning, u = upstream.extract_delta(obj); usage = u or {}; output_chars = len(content)
            finally:
                try: resp.close()
                except Exception: pass
            actions = parse_actions(content)
        except ToolPolicyError as exc:
            status = "ok"; err = ""
            self._finish(call_id, started, status, usage, output_chars, "")
            return {"enabled": True, "actions": [], "jobs": [], "toolResults": [], "warning": str(exc) + "，已拒绝动作并继续纯文本"}
        except Exception as exc:
            status = "error"; err = _error_text(exc)
            self._finish(call_id, started, status, usage, output_chars, err)
            return {"enabled": True, "actions": [], "jobs": [], "toolResults": [], "warning": "辅助规划失败，已继续纯文本对话"}
        self._finish(call_id, started, status, usage, output_chars, "")
        admitted = budget.admit(actions); jobs = []; tool_results = []; warnings = []
        for action in admitted:
            if self.media is None:
                warnings.append("媒体任务服务不可用"); continue
            try:
                args = action["arguments"]
                request = {"sessionId": sid, "kind": "image", "prompt": args["prompt"]}
                if args.get("size"): request["size"] = args["size"]
                if args.get("placement"): request["placement"] = args["placement"]
                turn_id = data.get("turnId")
                if turn_id is not None and turn_id != "": request["turnId"] = turn_id
                job = self.media.create_job(request)
                jobs.append(job); tool_results.append(tool_result_message(action, job))
            except ChatMediaError as exc:
                warnings.append(exc.message)
        if actions and len(admitted) < len(actions): warnings.append("部分动作超出本回合预算，未执行")
        return {"enabled": True, "actions": admitted, "jobs": jobs, "toolResults": tool_results, "warning": "；".join(warnings)}

    def _finish(self, call_id, started, status, usage, output_chars, error):
        if not call_id: return
        try:
            self.repo.finish_chat_call(call_id, status=status, usage=usage, latency_ms=max(0, int((time.monotonic() - started) * 1000)), output_chars=output_chars, error=error)
        except Exception:
            pass
