"""OpenAI-compatible upstream adapter used by the local backend.

The browser never talks directly to third-party model providers: the Python
server sends OpenAI-compatible Chat Completions requests and normalizes SSE
chunks for the frontend. No third-party packages are required.
"""
from __future__ import annotations

import json
import socket
import urllib.error
import urllib.parse
import urllib.request

DEFAULT_TIMEOUT = 120
MAX_TIMEOUT = 3600

class UpstreamError(Exception):
    def __init__(self, message: str, status: int | None = None, detail: str = ""):
        super().__init__(message)
        self.message = message
        self.status = status
        self.detail = detail


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Never follow upstream redirects: a second hop could leak credentials to another origin."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _clean_base(base_url: str) -> str:
    base = str(base_url or "").strip()
    if not base:
        raise UpstreamError("尚未填写 Base URL。请到设置 → 模型连接中配置。", 400)
    parsed = urllib.parse.urlsplit(base)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise UpstreamError("Base URL 必须是 http:// 或 https:// 地址。", 400)
    return base.rstrip("/")


def chat_url(base_url: str) -> str:
    base = _clean_base(base_url)
    if base.endswith("/chat/completions"):
        return base
    return base + "/chat/completions"


def models_url(base_url: str) -> str:
    base = _clean_base(base_url)
    if base.endswith("/chat/completions"):
        base = base[: -len("/chat/completions")]
    if base.endswith("/models"):
        return base
    return base + "/models"


def normalize_timeout(value) -> int:
    """Validate a provider-level request timeout in seconds."""
    if value is None or str(value).strip() == "":
        return DEFAULT_TIMEOUT
    try:
        number = float(str(value).strip())
    except (TypeError, ValueError):
        raise UpstreamError("超时时间需要是 1–3600 秒之间的整数。", 400)
    if not (number == number) or number in (float("inf"), float("-inf")) or not number.is_integer() or number < 1 or number > MAX_TIMEOUT:
        raise UpstreamError("超时时间需要是 1–3600 秒之间的整数。", 400)
    return int(number)


def normalize_proxy(value) -> str:
    """Validate a provider-level HTTP/HTTPS proxy URL; blank means direct."""
    proxy = str(value or "").strip()
    if not proxy:
        return ""
    if any(ch.isspace() for ch in proxy):
        raise UpstreamError("代理地址格式无效，请使用 http://127.0.0.1:7890 这样的地址。", 400)
    try:
        parsed = urllib.parse.urlsplit(proxy)
        _ = parsed.port
    except ValueError:
        raise UpstreamError("代理地址格式无效，请使用 http://127.0.0.1:7890 这样的地址。", 400)
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        raise UpstreamError("代理地址必须以 http:// 或 https:// 开头，并包含主机名。", 400)
    return proxy


def _headers(api_key: str, extra: dict | None = None) -> dict:
    headers = {
        "Accept": "text/event-stream, application/json",
        "Content-Type": "application/json",
        "User-Agent": "LinTavern/0.8 (+local)",
    }
    key = str(api_key or "").strip()
    if key:
        headers["Authorization"] = "Bearer " + key
    # Custom headers are applied last with case-insensitive replacement so presets can override the model's headers.
    for name, value in (extra or {}).items():
        for old in list(headers.keys()):
            if old.lower() == str(name).lower():
                headers.pop(old)
        headers[str(name)] = str(value)
    return headers


def _error_detail(body: bytes, limit: int = 1800) -> str:
    text = body.decode("utf-8", "replace") if isinstance(body, (bytes, bytearray)) else str(body or "")
    return text[:limit]


def _friendly_http_error(status: int, body: bytes) -> UpstreamError:
    detail = _error_detail(body)
    lowered = detail.lower()
    if status == 401:
        msg = "上游拒绝鉴权（401）：API Key 无效、过期，或该端点不接受这个 Key。"
    elif status == 403:
        msg = "上游拒绝访问（403）：Key 权限不足，或模型/地区不可用。"
    elif status == 404:
        msg = "上游返回 404：Base URL 或模型 ID 可能写错了。请检查是否漏了 /v1。"
    elif status == 429:
        msg = "上游限流或余额不足（429）。请稍后重试或检查配额。"
    elif 500 <= status < 600:
        msg = f"上游服务错误（{status}）。请稍后重试。"
    elif 300 <= status < 400:
        msg = f"上游返回重定向（HTTP {status}），已拒绝跟随。"
    elif "context" in lowered:
        msg = f"请求不满足上游限制（{status}），可能是上下文长度超限。"
    else:
        msg = f"上游请求失败（HTTP {status}）。"
    return UpstreamError(msg, status, detail)


def _request(url: str, headers: dict, data: bytes | None = None, method: str = "GET", timeout: int = DEFAULT_TIMEOUT, proxy: str = ""):
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    # Use only the provider-level proxy (never a process-wide environment proxy)
    # so connection settings cannot leak into unrelated internal requests.
    proxies = {"http": proxy, "https": proxy} if proxy else {}
    opener = urllib.request.build_opener(urllib.request.ProxyHandler(proxies), _NoRedirectHandler())
    try:
        return opener.open(req, timeout=timeout)
    except urllib.error.HTTPError as exc:
        body = b""
        try:
            body = exc.read()
        except Exception:
            pass
        raise _friendly_http_error(exc.code, body)
    except urllib.error.URLError as exc:
        reason = getattr(exc, "reason", exc)
        if isinstance(reason, socket.timeout):
            raise UpstreamError("连接上游超时，请检查 Base URL、网络或模型服务。", 504)
        raise UpstreamError(f"无法连接上游：{reason}", 502)
    except (TimeoutError, socket.timeout):
        raise UpstreamError("连接上游超时，请检查 Base URL、网络或模型服务。", 504)


def test_connection(base_url: str, api_key: str, model: str = "", timeout=120, proxy: str = "") -> dict:
    timeout = normalize_timeout(timeout)
    proxy = normalize_proxy(proxy)
    url = models_url(base_url)
    headers = _headers(api_key)
    headers["Accept"] = "application/json"
    try:
        resp = _request(url, headers, timeout=timeout, proxy=proxy)
    except UpstreamError as exc:
        # Some minimal local servers only implement /chat/completions. Fall back to
        # a tiny non-streaming chat request in that case if a model is configured.
        if exc.status == 404 and str(model or "").strip():
            payload = {"model": model, "messages": [{"role": "user", "content": "ping"}], "max_tokens": 1, "stream": False}
            try:
                resp = _request(chat_url(base_url), _headers(api_key), json.dumps(payload).encode("utf-8"), "POST", timeout=timeout, proxy=proxy)
            except UpstreamError as fallback_exc:
                return {"ok": False, "error": fallback_exc.message, "status": fallback_exc.status, "detail": fallback_exc.detail}
        else:
            return {"ok": False, "error": exc.message, "status": exc.status, "detail": exc.detail}
    body = resp.read(2 * 1024 * 1024)
    models = []
    try:
        data = json.loads(body.decode("utf-8", "replace"))
        items = data.get("data") if isinstance(data, dict) else None
        if isinstance(items, list):
            models = [str(x.get("id")) for x in items if isinstance(x, dict) and x.get("id")][:200]
    except Exception:
        pass
    return {"ok": True, "models": models, "detail": "连接成功" if models or body else "已收到响应"}


def build_upstream_payload(payload: dict) -> tuple[str, dict, dict]:
    connection = payload.get("connection") or {}
    params = payload.get("params") or {}
    base_url = connection.get("baseUrl") or connection.get("base_url") or ""
    api_key = connection.get("apiKey") or connection.get("api_key") or ""
    model = str(connection.get("model") or params.get("model") or "").strip()
    if not model:
        raise UpstreamError("尚未选择模型 ID。请到设置 → 模型连接中填写模型 ID 并测试连接。", 400)
    messages = payload.get("messages")
    if not isinstance(messages, list) or not messages:
        raise UpstreamError("发送给模型的消息为空。", 400)
    clean_messages = []
    for m in messages:
        if not isinstance(m, dict):
            continue
        role = str(m.get("role") or "user")
        if role not in ("system", "user", "assistant", "tool"):
            role = "user"
        content = m.get("content")
        if isinstance(content, list):
            content = "".join(str(x.get("text", "")) if isinstance(x, dict) else str(x) for x in content)
        content = str(content if content is not None else "")
        if not content.strip():
            continue
        clean_messages.append({"role": role, "content": content})
    if not clean_messages:
        raise UpstreamError("发送给模型的消息为空。", 400)
    out = {"model": model, "messages": clean_messages, "stream": bool(params.get("stream", True))}
    if out["stream"]:
        # OpenAI-compatible streaming omits usage unless asked; ask for the final usage chunk.
        out["stream_options"] = {"include_usage": True}
    for key in ("temperature", "top_p", "frequency_penalty", "presence_penalty", "max_tokens"):
        if key in params and params[key] is not None:
            try:
                out[key] = float(params[key]) if key in ("temperature", "top_p", "frequency_penalty", "presence_penalty") else int(params[key])
            except (TypeError, ValueError):
                pass
    stop = params.get("stop")
    if isinstance(stop, list) and stop:
        out["stop"] = [str(s) for s in stop]
    elif isinstance(stop, str) and stop.strip():
        out["stop"] = [stop]
    # Final overlay: already merged provider→preset custom params (preset always wins upstream of this builder).
    extra_params = params.get("extraParams")
    if isinstance(extra_params, dict):
        for k, v in extra_params.items():
            if str(k) not in ("model", "messages", "stream", "stream_options"):
                out[str(k)] = v
    extra_headers = connection.get("extraHeaders") if isinstance(connection.get("extraHeaders"), dict) else {}
    return chat_url(base_url), _headers(api_key, extra_headers), out


def open_chat_stream(payload: dict, timeout: int = 120):
    """Open the upstream request and return (response, stream_enabled)."""
    url, headers, body = build_upstream_payload(payload)
    connection = payload.get("connection") or {}
    timeout = normalize_timeout(connection.get("timeout", timeout))
    proxy = normalize_proxy(connection.get("proxy"))
    data = json.dumps(body, ensure_ascii=False).encode("utf-8")
    resp = _request(url, headers, data, "POST", timeout=timeout, proxy=proxy)
    content_type = (resp.headers.get("Content-Type") or "").lower()
    stream_enabled = bool(body.get("stream", True)) and "text/event-stream" in content_type
    return resp, stream_enabled, body


def iter_sse_data(resp):
    """Yield parsed JSON objects for each `data:` event in an OpenAI-style SSE stream."""
    data_lines: list[str] = []
    # read line-by-line from the HTTPResponse; binary iterator yields bytes.
    for raw in resp:
        line = raw.decode("utf-8", "replace").rstrip("\r\n") if isinstance(raw, (bytes, bytearray)) else str(raw).rstrip("\r\n")
        if line == "":
            if data_lines:
                blob = "\n".join(data_lines).strip()
                data_lines = []
                if blob == "[DONE]":
                    yield {"__done__": True}
                    continue
                try:
                    yield json.loads(blob)
                except Exception:
                    continue
            continue
        if line.startswith(":"):
            continue
        if line.startswith("data:"):
            data_lines.append(line[5:].lstrip())
    if data_lines:
        blob = "\n".join(data_lines).strip()
        if blob == "[DONE]":
            yield {"__done__": True}
        elif blob:
            try:
                yield json.loads(blob)
            except Exception:
                pass


def extract_delta(event: dict) -> tuple[str, str, dict | None]:
    """Return (content_delta, reasoning_delta, usage_or_none) from an upstream JSON event."""
    if not isinstance(event, dict):
        return "", "", None
    choices = event.get("choices")
    content = ""
    reasoning = ""
    if isinstance(choices, list) and choices:
        ch = choices[0] if isinstance(choices[0], dict) else {}
        delta = ch.get("delta")
        if isinstance(delta, dict):
            c = delta.get("content")
            if isinstance(c, str):
                content += c
            elif isinstance(c, list):
                content += "".join(str(x.get("text", "")) for x in c if isinstance(x, dict))
            r = delta.get("reasoning_content", delta.get("reasoning"))
            if isinstance(r, str):
                reasoning += r
        msg = ch.get("message")
        if isinstance(msg, dict):
            c = msg.get("content")
            if isinstance(c, str):
                content += c
            r = msg.get("reasoning_content", msg.get("reasoning"))
            if isinstance(r, str):
                reasoning += r
    usage = event.get("usage") if isinstance(event.get("usage"), dict) else None
    return content, reasoning, usage
