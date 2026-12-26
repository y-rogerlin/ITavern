export class ApiError extends Error {
  status: number;
  body: unknown;
  constructor(message: string, status = 0, body: unknown = null) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

let authRedirecting = false;
/** Authentication expiry must never fall back to IndexedDB/offline content. */
export function redirectIfUnauthorized(res: Response): boolean {
  if (res.status !== 401 || typeof window === 'undefined') return false;
  if (window.location.pathname === '/login') return false;
  if (!authRedirecting) {
    authRedirecting = true;
    const next = window.location.pathname + window.location.search + window.location.hash;
    window.location.replace('/login?next=' + encodeURIComponent(next || '/'));
  }
  return true;
}
async function parseJson(res: Response): Promise<any> {
  if (redirectIfUnauthorized(res)) throw new ApiError('登录已失效，正在前往登录页', 401);
  const text = await res.text();
  let data: any = {};
  try { data = text ? JSON.parse(text) : {}; } catch { throw new ApiError('服务器返回了无法解析的内容（HTTP ' + res.status + '）', res.status); }
  if (!res.ok) {
    const message = data && (data.error || data.detail) ? [data.error, data.detail].filter(Boolean).join(' · ') : `HTTP ${res.status}`;
    throw new ApiError(message, res.status, data);
  }
  return data;
}

export function csrfHeaders(method = 'GET'): Record<string, string> {
  if (['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase()) || typeof document === 'undefined') return {};
  const match = document.cookie.split('; ').find((part) => part.startsWith('lin_csrf='));
  return match ? { 'X-CSRF-Token': decodeURIComponent(match.slice('lin_csrf='.length)) } : {};
}

export async function api<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  const opts: RequestInit = { method, headers: csrfHeaders(method) };
  if (body !== undefined) {
    (opts.headers as Record<string, string>)['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  let res: Response;
  try { res = await fetch(path, opts); } catch (err) {
    throw new ApiError('无法连接后端：' + (err instanceof Error ? err.message : String(err)), 0);
  }
  return parseJson(res) as Promise<T>;
}

export const get = <T = any>(path: string) => api<T>('GET', path);
export const post = <T = any>(path: string, body: unknown = {}) => api<T>('POST', path, body);
export const patch = <T = any>(path: string, body: unknown) => api<T>('PATCH', path, body);
export const del = <T = any>(path: string) => api<T>('DELETE', path);

export async function uploadFiles(files: File[]): Promise<{ ok: boolean; rows: any[] }> {
  const form = new FormData();
  files.forEach((f) => form.append('files', f, f.name));
  let res: Response;
  try { res = await fetch('/api/import/preview', { method: 'POST', headers: csrfHeaders('POST'), body: form }); } catch (err) {
    throw new ApiError('上传失败：' + (err instanceof Error ? err.message : String(err)), 0);
  }
  return parseJson(res);
}

export interface SSEHandlers {
  onDelta?: (delta: string, event: any) => void;
  onReasoning?: (reasoning: string, event: any) => void;
  onUsage?: (usage: any, event: any) => void;
  onDone?: (event: any) => void;
}

export async function streamChat(payload: unknown, handlers: SSEHandlers, signal?: AbortSignal): Promise<void> {
  let res: Response;
  try {
    res = await fetch('/api/chat/completions', {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...csrfHeaders('POST') }, body: JSON.stringify(payload), signal,
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    throw new ApiError('无法连接模型代理：' + (err instanceof Error ? err.message : String(err)), 0);
  }
  if (!res.ok) {
    if (redirectIfUnauthorized(res)) throw new ApiError('登录已失效，正在前往登录页', 401);
    let data: any = {};
    try { data = await res.json(); } catch { /* ignore */ }
    const message = data && (data.error || data.detail) ? [data.error, data.detail].filter(Boolean).join(' · ') : `HTTP ${res.status}`;
    throw new ApiError(message, res.status, data);
  }
  if (!res.body) throw new ApiError('当前浏览器不支持流式读取');
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let finished = false;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      buffer += decoder.decode(part.value, { stream: true });
      let sep: number;
      while ((sep = buffer.indexOf('\n\n')) >= 0) {
        const block = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        for (const line of block.split('\n')) {
          if (!line.startsWith('data:')) continue;
          const raw = line.slice(5).trim();
          if (!raw) continue;
          let ev: any;
          try { ev = JSON.parse(raw); } catch { continue; }
          if (ev.error) throw new ApiError(ev.error, 502, ev);
          if (ev.delta) handlers.onDelta?.(ev.delta, ev);
          if (ev.reasoning) handlers.onReasoning?.(ev.reasoning, ev);
          if (ev.usage) handlers.onUsage?.(ev.usage, ev);
          if (ev.done) { finished = true; handlers.onDone?.(ev); return; }
        }
      }
    }
  } finally {
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
  if (!finished) handlers.onDone?.({});
}
