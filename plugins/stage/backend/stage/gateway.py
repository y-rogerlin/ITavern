"""Async OpenAI-compatible model gateway for Stage roles (cancellable streaming, per-provider proxy/timeout)."""
from __future__ import annotations

import asyncio
import copy
import inspect
import json
import time
from typing import Any, Callable

from server import upstream


class StageModelError(Exception):
    def __init__(self, message: str, status: int = 0, detail: str = ""):
        super().__init__(message)
        self.message = message
        self.status = status
        self.detail = detail


def normalize_usage(usage: Any) -> dict[str, int]:
    if not isinstance(usage, dict):
        return {"promptTokens": 0, "completionTokens": 0, "totalTokens": 0, "cachedTokens": 0}
    prompt = int(usage.get("prompt_tokens") or usage.get("input_tokens") or 0)
    completion = int(usage.get("completion_tokens") or usage.get("output_tokens") or 0)
    total = int(usage.get("total_tokens") or (prompt + completion) or 0)
    details = usage.get("prompt_tokens_details") if isinstance(usage.get("prompt_tokens_details"), dict) else {}
    cached = int(details.get("cached_tokens") or usage.get("prompt_cache_hit_tokens") or 0)
    return {"promptTokens": prompt, "completionTokens": completion, "totalTokens": total, "cachedTokens": cached}


class ModelGateway:
    def __init__(self, repo):
        self.repo = repo

    def _preset_effective(self, preset: dict[str, Any]) -> dict[str, Any]:
        params = preset.get("params") if isinstance(preset.get("params"), dict) else {}
        stop = params.get("stop") if isinstance(params.get("stop"), list) else None
        return {
            "presetId": preset.get("id"), "presetName": preset.get("name") or "",
            "temperature": max(0.0, min(2.0, float(params.get("temperature", 0.7)))),
            "topP": max(0.0, min(1.0, float(params.get("top_p", 1.0)))),
            "maxTokens": max(16, min(8192, int(params.get("max_tokens") or 400))),
            "frequencyPenalty": float(params.get("frequency_penalty") or 0.0),
            "presencePenalty": float(params.get("presence_penalty") or 0.0),
            "stop": [str(x) for x in stop][:8] if stop else [],
        }

    def resolve_route(self, config: dict[str, Any], role: str, actor_id: str | None = None) -> dict[str, Any]:
        resolved = None
        actor_routes = config.get("actorRoutes") if isinstance(config.get("actorRoutes"), dict) else {}
        if role == "character" and actor_id and isinstance(actor_routes.get(actor_id), dict):
            resolved = actor_routes.get(actor_id)
        if not (isinstance(resolved, dict) and resolved.get("configId")):
            resolved = (config.get("resolvedRoutes") or {}).get(role) if isinstance(config.get("resolvedRoutes"), dict) else None
        if isinstance(resolved, dict) and resolved.get("configId"):
            pid = resolved.get("providerId")
            provider = next((p for p in self.repo.list_providers() if p.get("id") == pid), None)
            if not provider:
                raise StageModelError(f"演出配置「{resolved.get('configName') or resolved.get('configId')}」引用的模型已被删除。", 400)
            if not str(provider.get("baseUrl") or "").strip():
                raise StageModelError(f"模型「{provider.get('name') or pid}」缺少 Base URL。", 400)
            model = str(resolved.get("model") or provider.get("model") or "").strip()
            if not model:
                raise StageModelError(f"模型「{provider.get('name') or pid}」缺少模型 ID。", 400)
            params = copy.deepcopy(resolved.get("params") or {})
            return {
                "configId": resolved["configId"], "configName": resolved.get("configName") or "",
                "providerId": provider["id"], "providerName": provider.get("name") or provider["id"], "model": model,
                "baseUrl": provider.get("baseUrl") or "", "apiKey": provider.get("apiKey") or "",
                "proxy": provider.get("proxy") or "", "timeout": max(1, min(3600, int(resolved.get("timeout") or provider.get("timeout") or 120))),
                "params": params, "extraParams": copy.deepcopy(resolved.get("extraParams") or {}), "extraHeaders": copy.deepcopy(resolved.get("extraHeaders") or {}),
                "temperature": float(params.get("temperature", 0.7) if params.get("temperature") is not None else 0.7),
                "topP": float(params.get("top_p", 1.0) if params.get("top_p") is not None else 1.0),
                "maxTokens": int(params.get("max_tokens") or 400),
                "frequencyPenalty": float(params.get("frequency_penalty") or 0.0), "presencePenalty": float(params.get("presence_penalty") or 0.0),
                "stop": params.get("stop") or [], "presetId": resolved.get("presetId"), "presetName": resolved.get("presetName") or "",
            }
        if isinstance(resolved, dict) and resolved.get("providerId") and resolved.get("presetId"):
            # v0.7.1 sessions pinned {providerId, model, temperature, ... presetId} without a configId: keep that immutable snapshot playable.
            pid = resolved.get("providerId")
            provider = next((p for p in self.repo.list_providers() if p.get("id") == pid), None)
            if not provider:
                raise StageModelError("旧版演出会话快照引用的模型已被删除，无法继续。", 400)
            model = str(resolved.get("model") or provider.get("model") or "").strip()
            params = {"temperature": resolved.get("temperature", 0.7), "top_p": resolved.get("topP", 1.0), "max_tokens": resolved.get("maxTokens") or 400, "frequency_penalty": resolved.get("frequencyPenalty", 0.0), "presence_penalty": resolved.get("presencePenalty", 0.0), "stop": resolved.get("stop") or []}
            if not model:
                raise StageModelError("旧版演出会话缺少模型 ID。", 400)
            return {
                "configId": None, "configName": "v0.7.1 演出会话快照（旧版）", "providerId": provider["id"], "providerName": provider.get("name") or provider["id"], "model": model,
                "baseUrl": provider.get("baseUrl") or "", "apiKey": provider.get("apiKey") or "", "proxy": provider.get("proxy") or "",
                "timeout": max(1, min(3600, int(resolved.get("timeout") or provider.get("timeout") or 120))), "params": params, "extraParams": {}, "extraHeaders": {},
                "temperature": float(params["temperature"] if params["temperature"] is not None else 0.7), "topP": float(params["top_p"] if params["top_p"] is not None else 1.0), "maxTokens": int(params["max_tokens"] or 400),
                "frequencyPenalty": float(params["frequency_penalty"] or 0.0), "presencePenalty": float(params["presence_penalty"] or 0.0), "stop": params["stop"], "presetId": resolved.get("presetId"), "presetName": resolved.get("presetName") or "",
            }
        raise StageModelError(f"演出角色「{role}」尚未绑定可用的对话配置（模型+预设），请在 设置 → 演出模式 中为该角色选择配置。", 400)

    async def chat(self, route: dict[str, Any], messages: list[dict[str, str]], *, stream: bool, on_delta: Callable | None = None) -> dict[str, Any]:
        try:
            import aiohttp
        except Exception as exc:  # pragma: no cover - dependency guard
            raise StageModelError("演出运行时缺少 aiohttp 依赖，请运行 pip install aiohttp。", 500) from exc
        params = copy.deepcopy(route.get("params") or {})
        params.pop("context", None)
        params.pop("stream_options", None)
        params["stream"] = bool(stream)
        params["extraParams"] = copy.deepcopy(route.get("extraParams") or {})
        payload = {
            "connection": {"baseUrl": route["baseUrl"], "apiKey": route["apiKey"], "model": route["model"], "extraHeaders": copy.deepcopy(route.get("extraHeaders") or {})},
            "params": params,
            "messages": messages,
        }
        try:
            url, headers, body = upstream.build_upstream_payload(payload)
        except upstream.UpstreamError as exc:
            raise StageModelError(exc.message, exc.status, exc.detail or "") from exc
        timeout = aiohttp.ClientTimeout(total=max(1, int(route["timeout"])))
        started = time.perf_counter()
        content = ""
        reasoning = ""
        usage: dict[str, int] = {"promptTokens": 0, "completionTokens": 0, "totalTokens": 0, "cachedTokens": 0}
        proxy = route.get("proxy") or None
        try:
            async with aiohttp.ClientSession(timeout=timeout) as session:
                async with session.post(url, data=json.dumps(body, ensure_ascii=False).encode("utf-8"), headers=headers, proxy=proxy, allow_redirects=False) as resp:
                    if resp.status >= 400:
                        raw = await resp.read()
                        friendly = upstream._friendly_http_error(resp.status, raw)
                        raise StageModelError(friendly.message, friendly.status, friendly.detail or "")
                    if 300 <= resp.status < 400:
                        raw = await resp.read()
                        friendly = upstream._friendly_http_error(resp.status, raw)
                        raise StageModelError(friendly.message, friendly.status, friendly.detail or "")
                    ctype = (resp.headers.get("Content-Type") or "").lower()
                    if not stream or "text/event-stream" not in ctype:
                        raw = await resp.read()
                        try:
                            obj = json.loads(raw.decode("utf-8", "replace"))
                        except Exception as exc:
                            raise StageModelError("上游返回了无法解析的 JSON。", resp.status, raw.decode("utf-8", "replace")[:1200]) from exc
                        if isinstance(obj, dict) and obj.get("error"):
                            err = obj["error"]
                            msg = err.get("message") if isinstance(err, dict) else str(err)
                            raise StageModelError(f"上游错误：{msg}", resp.status, json.dumps(obj, ensure_ascii=False)[:1200])
                        c, r, u = upstream.extract_delta(obj)
                        content = c or ""
                        reasoning = r or ""
                        if u:
                            usage = normalize_usage(u)
                        if content and on_delta:
                            maybe = on_delta(content, content, usage)
                            if inspect.isawaitable(maybe):
                                await maybe
                    else:
                        data_lines: list[str] = []
                        async for raw_line in resp.content:
                            line = raw_line.decode("utf-8", "replace").rstrip("\r\n")
                            if line == "":
                                if not data_lines:
                                    continue
                                blob = "\n".join(data_lines).strip()
                                data_lines = []
                                if blob == "[DONE]":
                                    break
                                try:
                                    ev = json.loads(blob)
                                except Exception:
                                    continue
                                c, r, u = upstream.extract_delta(ev)
                                if r:
                                    reasoning += r
                                if u:
                                    usage = normalize_usage(u)
                                if c:
                                    content += c
                                    if on_delta:
                                        maybe = on_delta(c, content, usage)
                                        if inspect.isawaitable(maybe):
                                            await maybe
                                continue
                            if line.startswith(":"):
                                continue
                            if line.startswith("data:"):
                                data_lines.append(line[5:].lstrip())
                        if data_lines:
                            blob = "\n".join(data_lines).strip()
                            if blob and blob != "[DONE]":
                                try:
                                    c, r, u = upstream.extract_delta(json.loads(blob))
                                    if c:
                                        content += c
                                        if on_delta:
                                            maybe = on_delta(c, content, usage)
                                            if inspect.isawaitable(maybe):
                                                await maybe
                                    if u:
                                        usage = normalize_usage(u)
                                except Exception:
                                    pass
        except StageModelError:
            raise
        except asyncio.CancelledError:
            raise
        except (aiohttp.ClientError, asyncio.TimeoutError, OSError) as exc:
            msg = "连接上游超时，请检查网络或模型服务。" if isinstance(exc, (asyncio.TimeoutError, TimeoutError)) else f"无法连接上游：{exc}"
            raise StageModelError(msg, 504 if isinstance(exc, (asyncio.TimeoutError, TimeoutError)) else 502) from exc
        if not content.strip():
            raise StageModelError("上游返回了空内容。", 502)
        latency = int((time.perf_counter() - started) * 1000)
        if not usage.get("promptTokens") and not usage.get("totalTokens"):
            # Upstream omitted usage: keep the ledger honest with a clearly-marked zero rather than inventing tokens.
            usage = {"promptTokens": 0, "completionTokens": 0, "totalTokens": 0, "cachedTokens": 0}
        return {"content": content, "reasoning": reasoning, "usage": usage, "latencyMs": latency, "model": route["model"], "providerId": route["providerId"]}
