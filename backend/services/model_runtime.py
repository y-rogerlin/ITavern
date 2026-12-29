"""Typed model runtime: six model kinds, advanced defaults, preset-over-model merge, invocation logic.

Provider records hold connection + type-specific advanced defaults + custom params/headers.
Presets hold optional overrides for the same typed params plus their own custom params/headers.
A saved Configuration is only a named reference (modelId + presetId); every request resolves live.
"""
from __future__ import annotations

import base64
import copy
import json
import math
import mimetypes
import re
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any

from server import upstream

MODEL_KINDS = ("chat", "embedding", "image", "rerank", "stt", "tts")
KIND_LABELS = {"chat": "对话", "embedding": "嵌入", "image": "图像生成", "rerank": "重排序", "stt": "语音转文字", "tts": "文字转语音"}
MAX_RESPONSE_BYTES = 32 * 1024 * 1024
MAX_INPUT_BYTES = 24 * 1024 * 1024


class ModelRuntimeError(Exception):
    def __init__(self, message: str, status: int = 0, detail: str = ""):
        super().__init__(message)
        self.message = message
        self.status = status
        self.detail = detail


def _num(value, default=None):
    if value is None or value == "":
        return default
    try:
        n = float(value)
    except (TypeError, ValueError):
        return default
    return n if math.isfinite(n) else default


def _int(value, default=None):
    n = _num(value)
    return int(round(n)) if n is not None else default


def _bounded(n, low, high, default=None):
    if n is None:
        return default
    return max(low, min(high, n))


DEFAULT_TYPED_PARAMS: dict[str, dict[str, Any]] = {
    "chat": {"temperature": 0.85, "top_p": 0.95, "max_tokens": 1024, "context": 8192, "frequency_penalty": 0, "presence_penalty": 0, "stream": True},
    "embedding": {"encoding_format": "float", "dimensions": None, "user": ""},
    "image": {"n": 1, "size": "1024x1024", "quality": "", "style": "", "response_format": "b64_json", "output_format": "png", "background": "", "moderation": "", "seed": None, "negative_prompt": ""},
    "rerank": {"top_n": 4, "return_documents": False},
    "stt": {"language": "", "prompt": "", "response_format": "json", "temperature": None},
    "tts": {"voice": "alloy", "response_format": "mp3", "speed": 1.0, "instructions": ""},
}


def _clean_typed_params(kind: str, raw: Any) -> dict[str, Any]:
    src = raw if isinstance(raw, dict) else {}
    out: dict[str, Any] = {}
    if kind == "chat":
        for key in ("temperature", "top_p", "frequency_penalty", "presence_penalty"):
            if key in src and src[key] is not None and src[key] != "":
                v = _num(src[key])
                if v is not None:
                    if key == "temperature": v = _bounded(v, 0.0, 2.0)
                    elif key == "top_p": v = _bounded(v, 0.0, 1.0)
                    else: v = _bounded(v, -2.0, 2.0)
                    out[key] = v
        if "max_tokens" in src and src["max_tokens"] not in (None, ""):
            v = _int(src["max_tokens"])
            if v is not None: out["max_tokens"] = _bounded(v, 1, 131072)
        if "context" in src and src["context"] not in (None, ""):
            v = _int(src["context"])
            if v is not None: out["context"] = _bounded(v, 1, 4000000)
        if "stream" in src and src["stream"] is not None:
            out["stream"] = bool(src["stream"])
        if "stop" in src:
            stop = src["stop"]
            if isinstance(stop, str): stop = [stop] if stop.strip() else []
            if isinstance(stop, list):
                cleaned = [str(x) for x in stop if str(x) != ""][:8]
                if cleaned: out["stop"] = cleaned
    elif kind == "embedding":
        if "encoding_format" in src and src["encoding_format"] in ("float", "base64"):
            out["encoding_format"] = src["encoding_format"]
        if "dimensions" in src:
            v = _int(src["dimensions"]) if src["dimensions"] not in (None, "") else None
            out["dimensions"] = _bounded(v, 1, 65536)
        if "user" in src and src["user"] is not None:
            out["user"] = str(src["user"])[:200]
    elif kind == "image":
        if "n" in src and src["n"] not in (None, ""):
            v = _int(src["n"]); out["n"] = _bounded(v, 1, 10)
        for key, limit in (("size", 40), ("quality", 24), ("style", 24), ("background", 24), ("moderation", 24), ("negative_prompt", 2000)):
            if key in src and src[key] is not None:
                out[key] = str(src[key]).strip()[:limit]
        if "response_format" in src and src["response_format"] in ("url", "b64_json"):
            out["response_format"] = src["response_format"]
        if "output_format" in src and src["output_format"] in ("png", "jpeg", "webp", ""):
            out["output_format"] = src["output_format"]
        if "seed" in src:
            out["seed"] = _int(src["seed"]) if src["seed"] not in (None, "") else None
    elif kind == "rerank":
        if "top_n" in src and src["top_n"] not in (None, ""):
            v = _int(src["top_n"]); out["top_n"] = _bounded(v, 1, 100)
        if "return_documents" in src and src["return_documents"] is not None:
            out["return_documents"] = bool(src["return_documents"])
    elif kind == "stt":
        if "language" in src and src["language"] is not None:
            out["language"] = str(src["language"]).strip()[:24]
        if "prompt" in src and src["prompt"] is not None:
            out["prompt"] = str(src["prompt"])[:2000]
        if "response_format" in src and src["response_format"] in ("json", "text", "srt", "verbose_json", "vtt"):
            out["response_format"] = src["response_format"]
        if "temperature" in src:
            v = _num(src["temperature"]); out["temperature"] = _bounded(v, 0.0, 1.0)
    elif kind == "tts":
        if "voice" in src and src["voice"] is not None:
            out["voice"] = str(src["voice"]).strip()[:80]
        if "response_format" in src and src["response_format"] in ("mp3", "opus", "aac", "flac", "wav", "pcm"):
            out["response_format"] = src["response_format"]
        if "speed" in src and src["speed"] not in (None, ""):
            v = _num(src["speed"]); out["speed"] = _bounded(v, 0.25, 4.0)
        if "instructions" in src and src["instructions"] is not None:
            out["instructions"] = str(src["instructions"])[:2000]
    return out


def normalize_kind(value: Any) -> str:
    kind = str(value or "chat").strip().lower()
    if kind not in MODEL_KINDS:
        raise ValueError(f"不支持的模型类型：{value}")
    return kind


def normalize_headers(raw: Any, *, field: str = "extraHeaders") -> dict[str, str]:
    if raw is None or raw == "":
        return {}
    if not isinstance(raw, dict):
        raise ValueError(f"{field} 必须是 JSON 对象（请求头名 → 值）")
    out: dict[str, str] = {}
    if len(raw) > 64:
        raise ValueError(f"{field} 最多 64 个请求头")
    for key, val in raw.items():
        k = str(key).strip()
        if not re.fullmatch(r"[A-Za-z0-9!#$%&'*+.^_`|~-]{1,100}", k):
            raise ValueError(f"{field} 中的请求头名称无效：{k[:40]}")
        if k.lower() in ("host", "content-length", "transfer-encoding", "connection", "upgrade"):
            raise ValueError(f"{field} 不允许设置协议控制请求头：{k}")
        if isinstance(val, (dict, list)):
            raise ValueError(f"{field}.{k} 必须是字符串或数字")
        s = str(val if val is not None else "").strip()
        if len(s) > 8192 or any(ch in s for ch in "\r\n\x00"):
            raise ValueError(f"{field}.{k} 的值无效或过长")
        out[k] = s
    return out


def normalize_custom_params(raw: Any, kind: str, *, field: str = "extraParams") -> dict[str, Any]:
    if raw is None or raw == "":
        return {}
    if not isinstance(raw, dict):
        raise ValueError(f"{field} 必须是 JSON 对象（参数名 → 值）")
    if len(raw) > 120:
        raise ValueError(f"{field} 最多 120 个自定义参数")
    reserved = {
        "chat": {"model", "messages", "stream", "stream_options"},
        "embedding": {"model", "input"},
        "image": {"model", "prompt"},
        "rerank": {"model", "query", "documents"},
        "stt": {"model", "file"},
        "tts": {"model", "input", "response_format"},
    }[kind]
    out: dict[str, Any] = {}
    for key, val in raw.items():
        k = str(key)
        if not re.fullmatch(r"[A-Za-z0-9_.\-]{1,80}", k):
            raise ValueError(f"{field} 的参数名无效：{k[:40]}（仅字母、数字、_、.、-）")
        if k in reserved:
            raise ValueError(f"{field} 不能覆盖协议保留字段「{k}」；请修改模型/请求内容或对应的类型化参数")
        if isinstance(val, float) and not math.isfinite(val):
            raise ValueError(f"{field}.{k} 不能是 NaN/Infinity")
        try:
            encoded = json.dumps(val, ensure_ascii=False, allow_nan=False)
        except Exception as exc:
            raise ValueError(f"{field}.{k} 不是合法 JSON 值") from exc
        if len(encoded.encode("utf-8")) > 16384:
            raise ValueError(f"{field}.{k} 过长（单个自定义参数最大 16 KB）")
        out[k] = copy.deepcopy(val)
    return out


def normalize_provider_defaults(kind: str, raw: Any) -> dict[str, Any]:
    base = copy.deepcopy(DEFAULT_TYPED_PARAMS[kind])
    cleaned = _clean_typed_params(kind, raw or {})
    for k, v in cleaned.items():
        if not (v is None and k not in ("dimensions", "seed", "temperature")):
            base[k] = v
    return base


def normalize_preset_params(kind: str, raw: Any) -> dict[str, Any]:
    """Only keys explicitly supplied by the preset are stored (omitted keys inherit the model)."""
    return _clean_typed_params(kind, raw or {})


def merge_headers(*layers: dict[str, str] | None) -> dict[str, str]:
    """Later layers win on header names compared case-insensitively (preset is always last)."""
    out: dict[str, tuple[str, str]] = {}
    for layer in layers:
        for k, v in (layer or {}).items():
            out[k.lower()] = (k, str(v))
    return {orig: value for orig, value in out.values()}


def _is_empty(v: Any) -> bool:
    return v is None or v == "" or v == []


def merge_effective_params(kind: str, model_defaults: dict[str, Any], preset_params: dict[str, Any], model_extra: dict[str, Any], preset_extra: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any]]:
    """Return (typed params, final custom params). Preset wins on every same-named key, typed and custom."""
    typed = normalize_provider_defaults(kind, model_defaults)
    # Unknown keys stored in older typed blobs act as custom params so nothing is silently dropped.
    known = set(DEFAULT_TYPED_PARAMS[kind].keys())
    legacy_model_extra = {k: v for k, v in (model_defaults or {}).items() if k not in known}
    legacy_preset_extra = {k: v for k, v in (preset_params or {}).items() if k not in known}
    preset_clean = _clean_typed_params(kind, {k: v for k, v in (preset_params or {}).items() if k in known})
    for k, v in preset_clean.items():
        typed[k] = v
    typed_lower = {k.lower() for k in typed}
    custom = {**normalize_custom_params(legacy_model_extra, kind, field="model.defaults"), **normalize_custom_params(model_extra, kind), **normalize_custom_params(legacy_preset_extra, kind, field="preset.params"), **normalize_custom_params(preset_extra, kind, field="preset.extraParams")}
    # A preset custom key should also beat the model's typed value of the same name (case-insensitive), except protected keys.
    for k, v in custom.items():
        for tk in list(typed.keys()):
            if tk.lower() == k.lower() and tk != k:
                typed.pop(tk, None)
    return typed, custom


def resolve_model_config(provider: dict[str, Any], preset: dict[str, Any], config: dict[str, Any] | None = None) -> dict[str, Any]:
    kind = provider.get("kind") or "chat"
    if preset.get("kind") and preset.get("kind") != kind:
        raise ModelRuntimeError(f"配置不匹配：模型「{provider.get('name')}」是 {KIND_LABELS.get(kind, kind)} 类型，而预设「{preset.get('name')}」属于 {KIND_LABELS.get(preset.get('kind'), preset.get('kind'))} 类型。", 400)
    typed, custom = merge_effective_params(kind, provider.get("defaults") or {}, preset.get("params") or {}, provider.get("extraParams") or {}, preset.get("extraParams") or {})
    headers = merge_headers(provider.get("extraHeaders") or {}, preset.get("extraHeaders") or {})
    out = {
        "configId": (config or {}).get("id"), "configName": (config or {}).get("name") or f"{provider.get('name')} · {preset.get('name')}",
        "kind": kind, "providerId": provider["id"], "presetId": preset["id"], "presetName": preset.get("name") or "", "providerName": provider.get("name") or provider["id"],
        "model": str(provider.get("model") or "").strip(), "baseUrl": provider.get("baseUrl") or "", "apiKey": provider.get("apiKey") or "",
        "timeout": int(provider.get("timeout") or 120), "proxy": provider.get("proxy") or "",
        "params": typed, "extraParams": custom, "extraHeaders": headers, "presetParams": normalize_preset_params(kind, {k: v for k, v in (preset.get("params") or {}).items() if k in DEFAULT_TYPED_PARAMS[kind]}),
        "modelDefaults": normalize_provider_defaults(kind, provider.get("defaults") or {}),
    }
    return out


def public_resolved(resolved: dict[str, Any]) -> dict[str, Any]:
    return {k: copy.deepcopy(v) for k, v in resolved.items() if k not in ("apiKey",)}


def resolve_direct_model(repo, provider_id: str, preset_id: str | None = None) -> dict[str, Any]:
    """Resolve a saved chat model directly, optionally layering a chat preset; no saved config is required."""
    provider = next((p for p in repo.list_providers() if p.get("id") == provider_id), None)
    if not provider:
        raise ModelRuntimeError("所选对话模型不存在或已被删除。", 404)
    if (provider.get("kind") or "chat") != "chat":
        raise ModelRuntimeError("直接使用模式只能选择对话类型的模型。", 400)
    if not str(provider.get("baseUrl") or "").strip():
        raise ModelRuntimeError(f"模型「{provider.get('name')}」缺少 Base URL。", 400)
    if not str(provider.get("model") or "").strip():
        raise ModelRuntimeError(f"模型「{provider.get('name')}」缺少模型 ID。", 400)
    preset = None
    if preset_id:
        preset = repo.get_preset(preset_id)
        if not preset:
            raise ModelRuntimeError("所选预设不存在或已被删除。", 400)
        if (preset.get("kind") or "chat") != "chat":
            raise ModelRuntimeError("直接模型只能叠加对话类型的预设。", 400)
    synthetic_preset = preset or {"id": None, "name": "模型默认参数", "kind": "chat", "params": {}, "extraParams": {}, "extraHeaders": {}}
    return resolve_model_config(provider, synthetic_preset, None)


def resolve_config_by_id(repo, config_id: str) -> dict[str, Any]:
    cfg = repo.get_config(config_id)
    if not cfg:
        raise ModelRuntimeError("所选配置不存在或已被删除。", 404)
    provider = next((p for p in repo.list_providers() if p.get("id") == cfg.get("modelId")), None)
    if not provider:
        raise ModelRuntimeError(f"配置「{cfg.get('name')}」引用的模型不存在。", 400)
    preset = repo.get_preset(cfg.get("presetId") or "")
    if not preset:
        raise ModelRuntimeError(f"配置「{cfg.get('name')}」引用的预设不存在。", 400)
    if not str(provider.get("baseUrl") or "").strip():
        raise ModelRuntimeError(f"模型「{provider.get('name')}」缺少 Base URL。", 400)
    if not str(provider.get("model") or "").strip():
        raise ModelRuntimeError(f"模型「{provider.get('name')}」缺少模型 ID。", 400)
    return resolve_model_config(provider, preset, cfg)


def _endpoint(base_url: str, suffix: str, strip: tuple[str, ...] = ("/chat/completions", "/models", "/embeddings", "/images/generations", "/rerank", "/audio/transcriptions", "/audio/speech")) -> str:
    base = upstream._clean_base(base_url)
    for tail in strip:
        if base.lower().endswith(tail):
            base = base[: -len(tail)]
            break
    if base.lower().endswith("/v1") and suffix.startswith("/v1/"):
        suffix = suffix[3:]
    return base + suffix


def _merge_headers(base: dict[str, str], extra: dict[str, str]) -> dict[str, str]:
    out = dict(base)
    for k, v in (extra or {}).items():
        for old in list(out.keys()):
            if old.lower() == k.lower():
                out.pop(old)
        out[k] = v
    return out


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _request(url: str, headers: dict[str, str], data: bytes | None, method: str, timeout: int, proxy: str) -> tuple[int, dict[str, str], bytes]:
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({"http": proxy, "https": proxy} if proxy else {}), _NoRedirect())
    try:
        resp = opener.open(req, timeout=timeout)
        raw = resp.read(MAX_RESPONSE_BYTES + 1)
        if len(raw) > MAX_RESPONSE_BYTES:
            raise ModelRuntimeError("上游响应超过 32 MB 上限。", 502)
        return resp.status, {k.lower(): v for k, v in resp.headers.items()}, raw
    except urllib.error.HTTPError as exc:
        body = b""
        try:
            body = exc.read(8192)
        except Exception:
            pass
        friendly = upstream._friendly_http_error(exc.code, body)
        raise ModelRuntimeError(friendly.message, friendly.status, friendly.detail or friendly.message) from exc
    except ModelRuntimeError:
        raise
    except urllib.error.URLError as exc:
        reason = getattr(exc, "reason", exc)
        if isinstance(reason, TimeoutError) or "timed out" in str(reason).lower():
            raise ModelRuntimeError("连接上游超时，请检查网络或模型服务。", 504) from exc
        raise ModelRuntimeError(f"无法连接上游：{reason}", 502) from exc
    except (TimeoutError, OSError) as exc:
        raise ModelRuntimeError(f"上游请求失败：{exc}", 502) from exc


def _json_call(method: str, url: str, headers: dict[str, str], body: dict[str, Any] | None, timeout: int, proxy: str) -> tuple[int, dict[str, str], bytes]:
    h = {"Accept": "application/json", "User-Agent": "ITavern/0.8"}
    h = _merge_headers(h, headers)
    data = None
    if body is not None:
        if not any(k.lower() == "content-type" for k in h):
            h["Content-Type"] = "application/json"
        data = json.dumps(body, ensure_ascii=False, allow_nan=False).encode("utf-8")
    return _request(url, h, data, method, timeout, proxy)


def _auth_headers(resolved: dict[str, Any]) -> dict[str, str]:
    headers = {"Authorization": "Bearer " + resolved["apiKey"]} if resolved.get("apiKey") else {}
    return _merge_headers(headers, resolved.get("extraHeaders") or {})


def _parse_json(raw: bytes, what: str) -> Any:
    try:
        return json.loads(raw.decode("utf-8", "replace"))
    except Exception as exc:
        raise ModelRuntimeError(f"上游返回了无法解析的 JSON（{what}）。", 502, raw.decode("utf-8", "replace")[:1200]) from exc


def _check_error(obj: Any) -> None:
    if isinstance(obj, dict) and obj.get("error"):
        err = obj["error"]
        msg = err.get("message") if isinstance(err, dict) else str(err)
        raise ModelRuntimeError(f"上游错误：{msg}", 502, json.dumps(obj, ensure_ascii=False)[:1200])


def _base_call(resolved: dict[str, Any]) -> tuple[dict[str, str], int, str]:
    return _auth_headers(resolved), max(1, int(resolved.get("timeout") or 120)), resolved.get("proxy") or ""


def test_model_config(resolved: dict[str, Any]) -> dict[str, Any]:
    if resolved.get("kind") != "chat":
        # For non-chat models /models is the least surprising connectivity probe; many compatible providers expose it.
        # A 404 falls back to a real minimal invocation only for embedding (cheap); others report the endpoint issue.
        headers, timeout, proxy = _base_call(resolved)
        url = upstream.models_url(resolved["baseUrl"])
        try:
            _, _, raw = _json_call("GET", url, headers, None, timeout, proxy)
            obj = _parse_json(raw, "models")
            models = [str(x.get("id")) for x in (obj.get("data") or []) if isinstance(x, dict) and x.get("id")][:200] if isinstance(obj, dict) else []
            return {"ok": True, "models": models, "detail": "连接成功（GET /models）"}
        except ModelRuntimeError as exc:
            if exc.status != 404:
                return {"ok": False, "error": exc.message, "status": exc.status, "detail": exc.detail}
        if resolved.get("kind") == "embedding":
            try:
                out = invoke_embedding(resolved, {"input": ["ping"]})
                return {"ok": True, "models": [resolved["model"]], "detail": f"连接成功（嵌入试调用，{out.get('dimensions')} 维）"}
            except ModelRuntimeError as exc:
                return {"ok": False, "error": exc.message, "status": exc.status, "detail": exc.detail}
        return {"ok": False, "error": "/models 端点不可用（404）。请确认 Base URL，或在配置工作区使用对应类型的试调用验证真实接口。", "status": 404}
    headers, timeout, proxy = _base_call(resolved)
    try:
        _, _, raw = _json_call("GET", upstream.models_url(resolved["baseUrl"]), headers, None, timeout, proxy)
    except ModelRuntimeError as exc:
        if exc.status == 404 and resolved.get("model"):
            try:
                probe = {"model": resolved["model"], "messages": [{"role": "user", "content": "ping"}], "max_tokens": 1, "stream": False}
                probe.update({k: v for k, v in resolved.get("params", {}).items() if k in ("temperature", "top_p", "max_tokens")})
                probe.update(resolved.get("extraParams") or {})
                probe["stream"] = False
                _, _, raw2 = _json_call("POST", upstream.chat_url(resolved["baseUrl"]), headers, probe, timeout, proxy)
                return {"ok": True, "models": [resolved["model"]], "detail": "连接成功（已通过最小对话请求验证）"}
            except ModelRuntimeError as exc2:
                return {"ok": False, "error": exc2.message, "status": exc2.status, "detail": exc2.detail}
        return {"ok": False, "error": exc.message, "status": exc.status, "detail": exc.detail}
    try:
        obj = json.loads(raw.decode("utf-8", "replace"))
    except Exception:
        obj = {}
    models = [str(x.get("id")) for x in (obj.get("data") or []) if isinstance(x, dict) and x.get("id")][:200] if isinstance(obj, dict) else []
    return {"ok": True, "models": models, "detail": "连接成功" if models or raw else "已收到响应"}


def _body_common(resolved: dict[str, Any], typed: dict[str, Any], include_keys: tuple[str, ...]) -> dict[str, Any]:
    body: dict[str, Any] = {}
    for k in include_keys:
        v = typed.get(k)
        if not _is_empty(v) or isinstance(v, bool) or isinstance(v, (int, float)) and k in ("temperature",):
            if v is not None:
                body[k] = v
    body.update(resolved.get("extraParams") or {})
    return body


def invoke_embedding(resolved: dict[str, Any], payload: dict[str, Any]) -> dict[str, Any]:
    text = payload.get("input")
    if isinstance(text, str):
        inputs = [text]
    elif isinstance(text, list) and text and all(isinstance(x, str) and x.strip() for x in text):
        inputs = text
    else:
        raise ModelRuntimeError("embedding 输入必须是非空字符串或字符串数组。", 400)
    if sum(len(x) for x in inputs) > 200000 or len(inputs) > 512:
        raise ModelRuntimeError("embedding 单次输入过长（最多 512 条 / 20 万字符）。", 400)
    typed = resolved["params"]
    body = {"model": resolved["model"], "input": inputs}
    for k in ("encoding_format", "dimensions", "user"):
        if typed.get(k) not in (None, ""):
            body[k] = typed[k]
    body.update(resolved.get("extraParams") or {})
    headers, timeout, proxy = _base_call(resolved)
    started = time.perf_counter()
    _, _, raw = _json_call("POST", _endpoint(resolved["baseUrl"], "/v1/embeddings"), headers, body, timeout, proxy)
    obj = _parse_json(raw, "embeddings")
    _check_error(obj)
    items = obj.get("data") if isinstance(obj, dict) else None
    if not isinstance(items, list) or not items:
        raise ModelRuntimeError("上游 embedding 响应缺少 data。", 502)
    vectors: list[dict[str, Any]] = []
    for item in sorted(items, key=lambda x: x.get("index", 0) if isinstance(x, dict) else 0):
        emb = item.get("embedding") if isinstance(item, dict) else None
        if isinstance(emb, str):
            try:
                emb = list(struct_unpack_floats(base64.b64decode(emb)))
            except Exception:
                # OpenAI base64 embedding is encoded float array; keep raw base64 if platform cannot decode.
                vectors.append({"index": item.get("index", len(vectors)), "embeddingBase64": emb})
                continue
        if not isinstance(emb, list) or not emb or not all(isinstance(v, (int, float)) and math.isfinite(v) for v in emb):
            raise ModelRuntimeError("上游 embedding 返回的向量格式无效。", 502)
        vectors.append({"index": item.get("index", len(vectors)), "embedding": [float(v) for v in emb]})
    usage = obj.get("usage") if isinstance(obj, dict) and isinstance(obj.get("usage"), dict) else {}
    return {"ok": True, "kind": "embedding", "configId": resolved.get("configId"), "model": obj.get("model") or resolved["model"], "vectors": vectors, "dimensions": len(vectors[0].get("embedding") or []) if vectors else None, "usage": usage, "latencyMs": int((time.perf_counter() - started) * 1000)}


def struct_unpack_floats(raw: bytes):
    import struct
    if len(raw) % 4 != 0:
        raise ValueError("not float32 array")
    return struct.unpack("<" + "f" * (len(raw) // 4), raw)


def invoke_rerank(resolved: dict[str, Any], payload: dict[str, Any]) -> dict[str, Any]:
    query = payload.get("query")
    docs = payload.get("documents")
    if not isinstance(query, str) or not query.strip():
        raise ModelRuntimeError("rerank 需要非空的 query。", 400)
    if not isinstance(docs, list) or not docs or len(docs) > 200 or not all(isinstance(d, str) for d in docs):
        raise ModelRuntimeError("rerank documents 必须是 1–200 条字符串数组。", 400)
    if sum(len(d) for d in docs) + len(query) > 400000:
        raise ModelRuntimeError("rerank 输入过长（最多约 40 万字符）。", 400)
    typed = resolved["params"]
    body: dict[str, Any] = {"model": resolved["model"], "query": query, "documents": docs}
    if typed.get("top_n") is not None:
        body["top_n"] = min(int(typed["top_n"]), len(docs))
    if "return_documents" in typed:
        body["return_documents"] = bool(typed["return_documents"])
    body.update(resolved.get("extraParams") or {})
    headers, timeout, proxy = _base_call(resolved)
    started = time.perf_counter()
    _, _, raw = _json_call("POST", _endpoint(resolved["baseUrl"], "/v1/rerank"), headers, body, timeout, proxy)
    obj = _parse_json(raw, "rerank")
    _check_error(obj)
    raw_items = obj.get("results") if isinstance(obj, dict) else None
    if raw_items is None and isinstance(obj, dict) and isinstance(obj.get("data"), list):
        raw_items = obj.get("data")
    if not isinstance(raw_items, list):
        raise ModelRuntimeError("上游 rerank 响应缺少 results。", 502)
    results = []
    for item in raw_items:
        if not isinstance(item, dict):
            continue
        idx = item.get("index")
        score = item.get("relevance_score", item.get("score"))
        if not isinstance(idx, int) or idx < 0 or idx >= len(docs) or not isinstance(score, (int, float)):
            continue
        row = {"index": idx, "relevanceScore": float(score), "document": docs[idx]}
        if isinstance(item.get("document"), dict) and "text" in item["document"]:
            row["returnedDocument"] = str(item["document"]["text"])
        results.append(row)
    results.sort(key=lambda r: (-r["relevanceScore"], r["index"]))
    if typed.get("top_n") is not None:
        results = results[: min(int(typed["top_n"]), len(docs))]
    usage = obj.get("usage") if isinstance(obj, dict) and isinstance(obj.get("usage"), dict) else {}
    return {"ok": True, "kind": "rerank", "configId": resolved.get("configId"), "model": obj.get("model") or resolved["model"], "results": results, "usage": usage, "latencyMs": int((time.perf_counter() - started) * 1000)}


IMAGE_MIME = {"png": "image/png", "jpeg": "image/jpeg", "jpg": "image/jpeg", "webp": "image/webp"}


def invoke_image(resolved: dict[str, Any], payload: dict[str, Any]) -> dict[str, Any]:
    prompt = payload.get("prompt")
    if not isinstance(prompt, str) or not prompt.strip():
        raise ModelRuntimeError("图像生成需要非空的 prompt。", 400)
    if len(prompt) > 8000:
        raise ModelRuntimeError("图像 prompt 过长（最多 8000 字符）。", 400)
    typed = resolved["params"]
    body: dict[str, Any] = {"model": resolved["model"], "prompt": prompt}
    for k in ("n", "size", "quality", "style", "response_format", "output_format", "background", "moderation", "seed"):
        if typed.get(k) not in (None, ""):
            body[k] = typed[k]
    # Stage media persists request params as snake_case; accept it as an alias without overriding camelCase.
    if "negativePrompt" in payload:
        negative = payload.get("negativePrompt")
    elif "negative_prompt" in payload:
        negative = payload.get("negative_prompt")
    else:
        negative = typed.get("negative_prompt")
    if negative:
        body.setdefault("negative_prompt", str(negative))
    # Explicit request-level optional overrides from UI allow a one-off trial without mutating saved defaults.
    for k in ("size", "quality", "style", "response_format", "output_format", "background", "n", "seed"):
        if k in payload and payload[k] not in (None, ""):
            body[k] = payload[k]
    body.update(resolved.get("extraParams") or {})
    headers, timeout, proxy = _base_call(resolved)
    started = time.perf_counter()
    _, resp_headers, raw = _json_call("POST", _endpoint(resolved["baseUrl"], "/v1/images/generations"), headers, body, timeout, proxy)
    obj = _parse_json(raw, "image")
    _check_error(obj)
    items = obj.get("data") if isinstance(obj, dict) else None
    if not isinstance(items, list) or not items:
        raise ModelRuntimeError("上游图像响应缺少 data。", 502)
    images: list[dict[str, Any]] = []
    fmt = str(body.get("output_format") or "png").lower()
    for item in items[:10]:
        if not isinstance(item, dict):
            continue
        if isinstance(item.get("b64_json"), str) and item["b64_json"]:
            b64 = item["b64_json"]
            mime = IMAGE_MIME.get(fmt, "image/png")
            images.append({"b64_json": b64, "dataUrl": f"data:{mime};base64,{b64}", "format": fmt, "mime": mime, "revisedPrompt": item.get("revised_prompt") or obj.get("revised_prompt") or ""})
        elif isinstance(item.get("url"), str) and item["url"]:
            images.append({"url": item["url"], "revisedPrompt": item.get("revised_prompt") or obj.get("revised_prompt") or ""})
    if not images:
        raise ModelRuntimeError("上游图像响应不包含 b64_json 或 url。", 502)
    usage = obj.get("usage") if isinstance(obj, dict) and isinstance(obj.get("usage"), dict) else {}
    return {"ok": True, "kind": "image", "configId": resolved.get("configId"), "model": resolved["model"], "images": images, "revisedPrompt": obj.get("revised_prompt") or "", "size": body.get("size"), "responseFormat": body.get("response_format") or body.get("output_format") or "", "usage": usage, "latencyMs": int((time.perf_counter() - started) * 1000)}


def _multipart(fields: dict[str, Any], files: list[tuple[str, str, str, bytes]]) -> tuple[bytes, str]:
    boundary = "----itavern" + base64.urlsafe_b64encode(__import__("os").urandom(12)).decode("ascii").rstrip("=")
    out = bytearray()
    for key, value in fields.items():
        if value is None or value == "":
            continue
        out += f"--{boundary}\r\nContent-Disposition: form-data; name=\"{key}\"\r\n\r\n{value}\r\n".encode("utf-8")
    for name, filename, mime, data in files:
        safe_name = re.sub(r"[\r\n\"\\/]", "_", filename)[:120] or "audio.bin"
        out += f"--{boundary}\r\nContent-Disposition: form-data; name=\"{name}\"; filename=\"{safe_name}\"\r\nContent-Type: {mime or 'application/octet-stream'}\r\n\r\n".encode("utf-8")
        out += data + b"\r\n"
    out += f"--{boundary}--\r\n".encode("ascii")
    return bytes(out), f"multipart/form-data; boundary={boundary}"


def invoke_stt(resolved: dict[str, Any], payload: dict[str, Any]) -> dict[str, Any]:
    raw_b64 = payload.get("audioBase64")
    filename = str(payload.get("filename") or "audio.webm")[:120]
    mime = str(payload.get("mimeType") or mimetypes.guess_type(filename)[0] or "application/octet-stream")[:80]
    if not isinstance(raw_b64, str) or not raw_b64:
        raise ModelRuntimeError("STT 需要 audioBase64 音频内容。", 400)
    if "," in raw_b64[:80] and raw_b64.strip().startswith("data:"):
        raw_b64 = raw_b64.split(",", 1)[1]
    try:
        audio = base64.b64decode(raw_b64, validate=True)
    except Exception as exc:
        raise ModelRuntimeError("音频 Base64 无效。", 400) from exc
    if not audio or len(audio) > MAX_INPUT_BYTES:
        raise ModelRuntimeError("音频大小需在 1 字节–24 MB 之间。", 400)
    typed = resolved["params"]
    fields: dict[str, Any] = {"model": resolved["model"]}
    if payload.get("language"):
        fields["language"] = str(payload["language"])[:24]
    elif typed.get("language"):
        fields["language"] = typed["language"]
    if payload.get("prompt"):
        fields["prompt"] = str(payload["prompt"])[:2000]
    elif typed.get("prompt"):
        fields["prompt"] = typed["prompt"]
    if typed.get("response_format"):
        fields["response_format"] = typed["response_format"]
    if typed.get("temperature") is not None:
        fields["temperature"] = typed["temperature"]
    # Custom STT params are sent as multipart text fields (nested values JSON-encoded).
    for k, v in (resolved.get("extraParams") or {}).items():
        if isinstance(v, (dict, list)):
            fields[k] = json.dumps(v, ensure_ascii=False)
        elif isinstance(v, bool):
            fields[k] = "true" if v else "false"
        else:
            fields[k] = v
    body, ctype = _multipart(fields, [("file", filename, mime, audio)])
    headers = _auth_headers(resolved)
    for old in list(headers):
        if old.lower() == "content-type":
            headers.pop(old)
    headers["Content-Type"] = ctype
    headers["Accept"] = "application/json, text/plain"
    timeout = max(1, int(resolved.get("timeout") or 120)); proxy = resolved.get("proxy") or ""
    started = time.perf_counter()
    _, resp_headers, raw = _request(_endpoint(resolved["baseUrl"], "/v1/audio/transcriptions"), headers, body, "POST", timeout, proxy)
    fmt = fields.get("response_format") or "json"
    text = ""
    segments = []
    if fmt in ("json", "verbose_json") or "application/json" in resp_headers.get("content-type", ""):
        obj = _parse_json(raw, "transcription")
        _check_error(obj)
        text = str(obj.get("text") or "") if isinstance(obj, dict) else ""
        segments = obj.get("segments") if isinstance(obj, dict) and isinstance(obj.get("segments"), list) else []
    else:
        text = raw.decode("utf-8", "replace")
    if not text.strip():
        raise ModelRuntimeError("上游 STT 没有返回识别文本。", 502)
    return {"ok": True, "kind": "stt", "configId": resolved.get("configId"), "model": resolved["model"], "text": text, "segments": segments, "responseFormat": fmt, "latencyMs": int((time.perf_counter() - started) * 1000)}


TTS_MIME = {"mp3": "audio/mpeg", "opus": "audio/ogg", "aac": "audio/aac", "flac": "audio/flac", "wav": "audio/wav", "pcm": "audio/pcm"}


def invoke_tts(resolved: dict[str, Any], payload: dict[str, Any]) -> dict[str, Any]:
    text = payload.get("input") or payload.get("text")
    if not isinstance(text, str) or not text.strip():
        raise ModelRuntimeError("TTS 需要非空的 input 文本。", 400)
    if len(text) > 12000:
        raise ModelRuntimeError("TTS 单次文本过长（最多 12000 字符）。", 400)
    typed = resolved["params"]
    body: dict[str, Any] = {"model": resolved["model"], "input": text}
    voice = payload.get("voice") or typed.get("voice") or "alloy"
    fmt = payload.get("response_format") or typed.get("response_format") or "mp3"
    if voice:
        body["voice"] = str(voice)[:80]
    body["response_format"] = str(fmt)
    if typed.get("speed") is not None:
        body["speed"] = typed["speed"]
    if typed.get("instructions"):
        body["instructions"] = typed["instructions"]
    body.update(resolved.get("extraParams") or {})
    headers, timeout, proxy = _base_call(resolved)
    hdrs = {"Accept": "*/*"}
    hdrs = _merge_headers(hdrs, headers)
    if not any(k.lower() == "content-type" for k in hdrs):
        hdrs["Content-Type"] = "application/json"
    data = json.dumps(body, ensure_ascii=False).encode("utf-8")
    started = time.perf_counter()
    _, resp_headers, raw = _request(_endpoint(resolved["baseUrl"], "/v1/audio/speech"), hdrs, data, "POST", timeout, proxy)
    if not raw:
        raise ModelRuntimeError("上游 TTS 返回了空音频。", 502)
    if "application/json" in resp_headers.get("content-type", ""):
        try:
            obj = json.loads(raw.decode("utf-8", "replace"))
            _check_error(obj)
        except ModelRuntimeError:
            raise
        except Exception:
            pass
    upstream_ct = str(resp_headers.get("content-type") or "").split(";")[0].strip().lower()
    mime = upstream_ct if upstream_ct.startswith("audio/") else TTS_MIME.get(str(fmt), "audio/mpeg")
    audio_b64 = base64.b64encode(raw).decode("ascii")
    return {"ok": True, "kind": "tts", "configId": resolved.get("configId"), "model": resolved["model"], "audioBase64": audio_b64, "dataUrl": f"data:{mime};base64,{audio_b64}", "mime": mime, "format": fmt, "bytes": len(raw), "latencyMs": int((time.perf_counter() - started) * 1000)}


def invoke_chat(resolved: dict[str, Any], payload: dict[str, Any], *, timeout: int | None = None) -> dict[str, Any]:
    """Run one non-streaming chat completion against a live resolved configuration."""
    if resolved.get("kind") != "chat":
        raise ModelRuntimeError("只有对话类型的配置可以用于对话调用。", 400)
    if not isinstance(payload, dict):
        raise ModelRuntimeError("请求体必须是 JSON 对象。", 400)
    raw_messages = payload.get("messages")
    if not isinstance(raw_messages, list) or not raw_messages:
        raise ModelRuntimeError("发送给模型的消息为空。", 400)
    messages: list[dict[str, str]] = []
    for item in raw_messages:
        if not isinstance(item, dict):
            continue
        role = item.get("role")
        content = item.get("content")
        if role not in ("system", "user", "assistant", "tool") or not isinstance(content, str) or not content.strip():
            continue
        messages.append({"role": role, "content": content})
    if not messages:
        raise ModelRuntimeError("发送给模型的消息为空。", 400)
    typed = resolved.get("params") or {}
    body: dict[str, Any] = {"model": resolved["model"], "messages": messages, "stream": False}
    for key in ("temperature", "top_p", "frequency_penalty", "presence_penalty", "max_tokens", "stop", "top_k", "seed", "response_format"):
        if key in typed and typed[key] is not None:
            body[key] = typed[key]
    for key, value in (resolved.get("extraParams") or {}).items():
        if str(key) not in ("model", "messages", "stream", "stream_options"):
            body[str(key)] = value
    overrides = payload.get("params") if isinstance(payload.get("params"), dict) else {}
    for key, value in overrides.items():
        if key in ("model", "messages", "stream", "stream_options") or value is None:
            continue
        body[str(key)] = value
    body["model"] = resolved["model"]
    body["messages"] = messages
    body["stream"] = False
    headers, resolved_timeout, proxy = _base_call(resolved)
    effective_timeout = resolved_timeout if timeout is None else max(1, min(int(resolved_timeout), int(timeout)))
    started = time.perf_counter()
    _, _, raw = _json_call("POST", _endpoint(resolved["baseUrl"], "/v1/chat/completions"), headers, body, effective_timeout, proxy)
    obj = _parse_json(raw, "chat")
    _check_error(obj)
    text = ""
    finish_reason: str | None = None
    choices = obj.get("choices") if isinstance(obj, dict) else None
    if isinstance(choices, list) and choices and isinstance(choices[0], dict):
        first = choices[0]
        message = first.get("message") if isinstance(first.get("message"), dict) else {}
        content = message.get("content")
        if isinstance(content, str):
            text = content
        elif isinstance(content, list):
            text = "".join(str(x.get("text", "")) for x in content if isinstance(x, dict))
        else:
            delta_content, _reasoning, _usage = upstream.extract_delta(obj)
            text = delta_content
        finish = first.get("finish_reason")
        if isinstance(finish, str):
            finish_reason = finish
    elif isinstance(obj, dict):
        delta_content, _reasoning, _usage = upstream.extract_delta(obj)
        text = delta_content
    usage = obj.get("usage") if isinstance(obj, dict) and isinstance(obj.get("usage"), dict) else {}
    model = obj.get("model") if isinstance(obj, dict) and obj.get("model") else resolved["model"]
    return {"ok": True, "kind": "chat", "configId": resolved.get("configId"), "model": str(model), "text": text, "finishReason": finish_reason, "usage": usage, "latencyMs": int((time.perf_counter() - started) * 1000)}


def invoke_model(repo, config_id: str, kind: str, payload: dict[str, Any]) -> dict[str, Any]:
    k = normalize_kind(kind)
    if k == "chat":
        raise ModelRuntimeError("对话模型请使用 /api/chat/completions 或配置试聊。", 400)
    if not isinstance(payload, dict):
        raise ModelRuntimeError("请求体必须是 JSON 对象。", 400)
    resolved = resolve_config_by_id(repo, config_id)
    if resolved.get("kind") != k:
        raise ModelRuntimeError(f"配置「{resolved.get('configName')}」是 {resolved.get('kind')} 类型，不能用于 {k} 调用。", 400)
    started = time.perf_counter()
    try:
        if k == "embedding": return invoke_embedding(resolved, payload)
        if k == "rerank": return invoke_rerank(resolved, payload)
        if k == "image": return invoke_image(resolved, payload)
        if k == "stt": return invoke_stt(resolved, payload)
        if k == "tts": return invoke_tts(resolved, payload)
    except ModelRuntimeError as exc:
        return {"ok": False, "kind": k, "configId": config_id, "error": exc.message, "status": exc.status, "detail": exc.detail, "latencyMs": int((time.perf_counter() - started) * 1000)}
    except Exception as exc:  # keep unexpected adapter failures visible without taking down the HTTP server
        return {"ok": False, "kind": k, "configId": config_id, "error": f"模型调用失败：{exc}", "status": 500, "detail": str(exc)[:600], "latencyMs": int((time.perf_counter() - started) * 1000)}
