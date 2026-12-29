import { markRaw, reactive } from 'vue';
import { normalizeRegexRules, type StRegexRule } from '../utils/stRegex';
import type { CardActionSpec } from '../utils/safeCardHtml';
import { CARD_STAGE_LEASE_HEADER, type CardStageLeaseGrant, type CardStageSnapshot } from '../utils/cardStageDocument';

export class ApiError extends Error {
  status: number;
  body: unknown;
  code: string;
  constructor(message: string, status = 0, body: unknown = null, code = '') {
    super(message);
    this.status = status;
    this.body = body;
    this.code = code;
  }
}
/** Endpoints absent on older servers let startup fall back to the full bootstrap. */
export function isUnsupportedStatus(status: number): boolean {
  return status === 404 || status === 405 || status === 410 || status === 501;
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

export async function api<T = any>(method: string, path: string, body?: unknown, extraHeaders?: Record<string, string>): Promise<T> {
  const opts: RequestInit = { method, headers: { ...csrfHeaders(method), ...extraHeaders } };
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

/** GET JSON for startup only: aborts the whole request (headers + body) after timeoutMs. */
export async function getWithTimeout<T = any>(path: string, timeoutMs: number): Promise<T> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, Math.max(1, timeoutMs));
  try {
    let res: Response;
    try {
      res = await fetch(path, { method: 'GET', headers: { Accept: 'application/json' }, credentials: 'same-origin', cache: 'no-store', signal: controller.signal });
    } catch (err) {
      if (timedOut) throw new ApiError('连接本地服务超时，请检查后端是否正在启动', 0, null, 'timeout');
      if (err instanceof DOMException && err.name === 'AbortError') throw new ApiError('启动请求已取消', 0, null, 'aborted');
      throw new ApiError('无法连接后端：' + (err instanceof Error ? err.message : String(err)), 0, null, 'network');
    }
    try {
      return await parseJson(res) as T;
    } catch (err) {
      if (timedOut) throw new ApiError('读取启动数据超时，请稍后重试', 0, null, 'timeout');
      throw err;
    }
  } finally { clearTimeout(timer); }
}
export interface NdjsonOptions {
  /** Maximum total time for the request (headers, stream and body) before it is aborted. */
  timeoutMs?: number;
  onOpen?: (res: Response) => void;
}
/**
 * Reads a newline-delimited JSON response, invoking onEvent for each parsed object (a single JSON document is accepted too).
 * Returning false from onEvent stops reading early. HTTP/auth errors surface as ApiError, never as cached data.
 */
export async function streamNdjson(path: string, onEvent: (event: any) => void | boolean | Promise<void | boolean>, options: NdjsonOptions = {}): Promise<void> {
  const controller = new AbortController();
  let timedOut = false;
  const timeoutMs = Math.max(1, options.timeoutMs ?? 30000);
  let timer: ReturnType<typeof setTimeout> | null = null;
  const arm = () => { if (timer) clearTimeout(timer); timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs); };
  arm();
  let res: Response;
  try {
    res = await fetch(path, { method: 'GET', headers: { Accept: 'application/x-ndjson, application/json' }, credentials: 'same-origin', cache: 'no-store', signal: controller.signal });
  } catch (err) {
    if (timer) clearTimeout(timer);
    if (timedOut) throw new ApiError('连接本地服务超时，请检查后端是否正在启动', 0, null, 'timeout');
    if (err instanceof DOMException && err.name === 'AbortError') throw new ApiError('启动请求已取消', 0, null, 'aborted');
    throw new ApiError('无法连接后端：' + (err instanceof Error ? err.message : String(err)), 0, null, 'network');
  }
  try {
    if (redirectIfUnauthorized(res)) throw new ApiError('登录已失效，正在前往登录页', 401, null, 'unauthorized');
    if (!res.ok) {
      let data: any = {};
      try { const text = await res.text(); data = text ? JSON.parse(text) : {}; } catch { /* non-JSON error body */ }
      const message = data && (data.error || data.detail) ? [data.error, data.detail].filter(Boolean).join(' · ') : `HTTP ${res.status}`;
      throw new ApiError(message, res.status, data);
    }
    options.onOpen?.(res);
    if (!res.body) throw new ApiError('当前浏览器不支持流式读取', 502, null, 'stream');
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let sawEvent = false;
    let stopped = false;
    const consume = async (rawLine: string) => {
      let line = rawLine.trim();
      if (!line || line === '[DONE]' || line.startsWith(':')) return;
      if (line.startsWith('data:')) line = line.slice(5).trim();
      if (!line) return;
      let event: unknown;
      try { event = JSON.parse(line); } catch { return; /* tolerate an incomplete/malformed line; require at least one valid event */ }
      sawEvent = true;
      if ((await onEvent(event)) === false) stopped = true;
    };
    try {
      while (!stopped) {
        const part = await reader.read();
        if (part.done) break;
        buffer += decoder.decode(part.value, { stream: true });
        let sep = buffer.indexOf('\n');
        while (sep >= 0 && !stopped) {
          const line = buffer.slice(0, sep);
          buffer = buffer.slice(sep + 1);
          await consume(line);
          sep = buffer.indexOf('\n');
        }
      }
      buffer += decoder.decode();
      if (!stopped && buffer.trim()) await consume(buffer);
    } finally {
      if (stopped) { try { await reader.cancel(); } catch { /* already closed */ } }
      try { reader.releaseLock(); } catch { /* already released */ }
    }
    if (!stopped && !sawEvent) throw new ApiError('启动进度流没有返回可识别的数据', 502, null, 'malformed');
  } catch (err) {
    if (err instanceof ApiError) throw err;
    if (timedOut) throw new ApiError('读取启动进度超时，请稍后重试', 0, null, 'timeout');
    if (err instanceof DOMException && err.name === 'AbortError') throw new ApiError('启动请求已取消', 0, null, 'aborted');
    throw new ApiError('启动进度流中断：' + (err instanceof Error ? err.message : String(err)), 0, null, 'stream');
  } finally { if (timer) clearTimeout(timer); }
}

export const get = <T = any>(path: string) => api<T>('GET', path);
export const post = <T = any>(path: string, body: unknown = {}) => api<T>('POST', path, body);
export const put = <T = any>(path: string, body: unknown = {}) => api<T>('PUT', path, body);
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
  if (!finished) throw new ApiError('模型连接提前中断，本次回复未完成', 502, null, 'incomplete_stream');
}

// ---------- Declarative card widget state/actions (rich card messages only) ----------
function recordValue(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
/** Reads chat-scoped card variables for one session; anything other than a record degrades to an empty map. */
export async function fetchCardState(sessionId: string): Promise<Record<string, unknown>> {
  const raw = await get<unknown>(`/api/sessions/${encodeURIComponent(sessionId)}/card-state`);
  const data = recordValue(raw) ?? {};
  const variables = recordValue(data.chat) ?? recordValue(data.variables);
  return variables ? { ...variables } : {};
}
export interface CardActionResponse {
  variables: Record<string, unknown>;
  result?: unknown;
}
/** Sends one declarative action; the server response is the only source of updated variables. */
export async function submitCardAction(sessionId: string, action: CardActionSpec): Promise<CardActionResponse> {
  const raw = await post<unknown>(`/api/sessions/${encodeURIComponent(sessionId)}/card-action`, action);
  const data = recordValue(raw) ?? {};
  const variables = recordValue(data.variables) ?? recordValue(data.chat);
  if (!variables) throw new ApiError('卡片响应缺少变量状态', 0, data);
  return { variables: { ...variables }, result: data.result };
}

// ---------- Character-card regex compatibility (display-only trust + rules cache) ----------
export type CardRegexPhase = 'idle' | 'loading' | 'ready' | 'error' | 'unavailable';

export interface CardRegexState {
  phase: CardRegexPhase;
  trusted: boolean;
  effective: boolean;
  count: number;
  fingerprint: string | null;
  rules: StRegexRule[];
  rejected: number;
  missingRules: boolean;
  error: string;
}

/** Per-character reactive summary; rule payloads are kept raw to avoid deep proxying large replacements. */
export const cardRegexStates = reactive(new Map<string, CardRegexState>());
const regexRuleCache = new Map<string, { rules: StRegexRule[]; rejected: number }>();
const regexInflight = new Map<string, Promise<CardRegexState>>();
const regexTokens = new Map<string, number>();

function regexDefaultState(phase: CardRegexPhase = 'idle', count = 0): CardRegexState {
  return { phase, trusted: false, effective: false, count, fingerprint: null, rules: markRaw([]), rejected: 0, missingRules: false, error: '' };
}
function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function firstDefined(source: Record<string, unknown>, keys: string[]): unknown {
  for (const key of keys) if (source[key] !== undefined && source[key] !== null) return source[key];
  return undefined;
}
function regexCountOf(source: Record<string, unknown>): number | undefined {
  const raw = firstDefined(source, ['count', 'regexCount', 'regex_count', 'rules_count', 'rulesCount']);
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) return Math.floor(raw);
  const rules = firstDefined(source, ['rules', 'items', 'regexRules', 'regex_rules']);
  if (Array.isArray(rules)) return rules.length;
  const nested = firstDefined(source, ['regex', 'cardRegex', 'card_regex']);
  if (nested && typeof nested === 'object' && !Array.isArray(nested)) return regexCountOf(nested as Record<string, unknown>);
  return undefined;
}
/** Catalog rows may expose the embedded rule count under camelCase or snake_case. */
export function characterRegexCount(character: unknown): number | undefined {
  return regexCountOf(asRecord(character));
}
function adaptRegexRule(raw: unknown): unknown {
  const item = asRecord(raw);
  if (item.findRegex !== undefined || item.find_regex === undefined) return raw;
  const bool = (value: unknown) => value === true || value === 1;
  return {
    id: item.id,
    name: item.name,
    scriptName: item.scriptName,
    findRegex: item.find_regex,
    replaceString: item.replace_string ?? '',
    trimStrings: item.trim_strings ?? [],
    placement: item.placement ?? [],
    markdownOnly: bool(item.markdown_only),
    promptOnly: bool(item.prompt_only),
    runOnEdit: bool(item.run_on_edit),
    minDepth: item.min_depth ?? null,
    maxDepth: item.max_depth ?? null,
    substituteRegex: item.substitute_regex ?? 0,
    disabled: bool(item.disabled),
  };
}
function settleRegexState(characterId: string, raw: unknown, token: number): CardRegexState {
  const data = asRecord(raw);
  const trusted = firstDefined(data, ['trusted', 'effective']) === true;
  const effectiveRaw = firstDefined(data, ['effective', 'trusted']);
  const effective = trusted && effectiveRaw === true;
  // `rules` may be log-safe summaries; executable data is served separately as `effectiveRules`.
  const summaryOrRules = firstDefined(data, ['rules', 'items', 'regexRules', 'regex_rules']);
  const effectiveRules = firstDefined(data, ['effectiveRules', 'effective_rules']);
  const count = regexCountOf(data) ?? (Array.isArray(summaryOrRules) ? summaryOrRules.length : 0);
  const fingerprintRaw = firstDefined(data, ['fingerprint', 'current_fingerprint', 'currentFingerprint']);
  const fingerprint = typeof fingerprintRaw === 'string' && fingerprintRaw ? fingerprintRaw : null;
  let rules: StRegexRule[] = [];
  let rejected = 0;
  let missingRules = false;
  if (effective) {
    const looksExecutable = (list: unknown[]) => list.length === 0 || list.some((entry) => {
      const item = asRecord(entry);
      return typeof item.findRegex === 'string' || typeof item.find_regex === 'string';
    });
    // Prefer backend-approved effectiveRules; accept full `rules` only from older/simple API variants.
    const executable = Array.isArray(effectiveRules) ? effectiveRules : (Array.isArray(summaryOrRules) && looksExecutable(summaryOrRules) ? summaryOrRules : null);
    if (executable && (executable.length > 0 || count === 0)) {
      const cacheKey = `${characterId}\u0000${fingerprint ?? 'rules'}\u0000${executable.length}`;
      const cached = regexRuleCache.get(cacheKey);
      if (cached) { rules = cached.rules; rejected = cached.rejected; }
      else {
        const normalized = normalizeRegexRules(executable.map(adaptRegexRule));
        rules = normalized.rules;
        rejected = normalized.rejected.length;
        regexRuleCache.set(cacheKey, { rules, rejected });
      }
    } else if (count > 0) {
      missingRules = true;
    }
  }
  const state: CardRegexState = {
    phase: 'ready', trusted, effective, count, fingerprint,
    rules: markRaw(rules), rejected, missingRules, error: '',
  };
  if (regexTokens.get(characterId) === token) cardRegexStates.set(characterId, state);
  return state;
}
/** Lazily fetch one character's trust/rules. Results stay in memory per character/fingerprint. */
export function ensureCharacterRegex(characterId: string | null | undefined, options: { force?: boolean } = {}): Promise<CardRegexState> {
  const id = String(characterId || '');
  if (!id) return Promise.resolve(regexDefaultState('ready'));
  const existing = cardRegexStates.get(id) as CardRegexState | undefined;
  if (!options.force) {
    if (existing && (existing.phase === 'ready' || existing.phase === 'unavailable')) return Promise.resolve(existing);
    const pending = regexInflight.get(id);
    if (pending) return pending;
  }
  const token = (regexTokens.get(id) || 0) + 1;
  regexTokens.set(id, token);
  cardRegexStates.set(id, regexDefaultState('loading', existing?.count ?? 0));
  const request = get<unknown>(`/api/characters/${encodeURIComponent(id)}/regex`).then((raw) => settleRegexState(id, raw, token)).catch((err: unknown) => {
    const status = err instanceof ApiError ? err.status : 0;
    const state = regexDefaultState(status === 404 || status === 405 || status === 501 ? 'unavailable' : 'error', existing?.count ?? 0);
    state.error = err instanceof Error ? err.message : String(err);
    // A pending/older request must not overwrite a newer trust transition.
    if (regexTokens.get(id) !== token) return (cardRegexStates.get(id) as CardRegexState) || state;
    cardRegexStates.set(id, state);
    return state;
  });
  regexInflight.set(id, request);
  void request.finally(() => { if (regexInflight.get(id) === request) regexInflight.delete(id); });
  return request;
}
/**
 * Explicit per-card trust decision. Granting requires confirm=true; the backend re-evaluates the fingerprint.
 * After success the effective state is reloaded so messages only ever render backend-approved rules.
 */
export async function setCharacterRegexTrust(characterId: string, trusted: boolean): Promise<CardRegexState> {
  const id = String(characterId || '');
  if (!id) throw new ApiError('缺少角色 ID', 400);
  const raw = await post<unknown>(`/api/characters/${encodeURIComponent(id)}/regex/trust`, trusted ? { trusted: true, confirm: true } : { trusted: false });
  const data = asRecord(raw);
  const completeState = typeof data.trusted === 'boolean' || typeof data.effective === 'boolean';
  if (completeState) {
    // Prefer the POST response (same shape as GET); bump the token so an older in-flight GET cannot overwrite it.
    const token = (regexTokens.get(id) || 0) + 1;
    regexTokens.set(id, token);
    regexInflight.delete(id);
    return settleRegexState(id, raw, token);
  }
  if (!trusted) {
    const previous = cardRegexStates.get(id);
    regexTokens.set(id, (regexTokens.get(id) || 0) + 1);
    regexInflight.delete(id);
    const revoked: CardRegexState = {
      phase: 'ready', trusted: false, effective: false, count: previous?.count ?? 0, fingerprint: null,
      rules: markRaw([]), rejected: 0, missingRules: false, error: '',
    };
    cardRegexStates.set(id, revoked);
    return revoked;
  }
  return ensureCharacterRegex(id, { force: true });
}
/** Forget cached rule payloads (e.g. after a card re-import changed the fingerprint). */
export function invalidateCharacterRegex(characterId?: string | null): void {
  if (!characterId) { regexRuleCache.clear(); return; }
  for (const key of Array.from(regexRuleCache.keys())) if (key.startsWith(characterId + '\u0000')) regexRuleCache.delete(key);
}

// ---------- Privileged card scripts: consent records only (no execution) ----------
export interface CardScriptMetadata {
  id: string;
  name: string;
  enabled: boolean;
  size: number;
}
export interface CardScriptItem {
  characterId: string;
  name: string;
  eligible: boolean;
  status: 'ineligible' | 'grant_required' | 'revoked' | 'stale' | 'unavailable' | 'paused' | 'active' | string;
  active: boolean;
  reason: string;
  scope: string | null;
  networkPolicy: string | null;
  fingerprint: string;
  grantedFingerprint: string | null;
  grantedAt: string | null;
  revokedAt?: string | null;
  scriptCount: number;
  enabledScriptCount: number;
  inlineScriptCount: number;
  scripts?: CardScriptMetadata[];
}
export interface CardScriptOverview {
  globalEnabled: boolean;
  globalUpdatedAt?: string | null;
  items: CardScriptItem[];
}
export interface CardScriptSettingsResult {
  ok: boolean;
  globalEnabled: boolean;
  updatedAt?: string | null;
}
function asCardScriptItem(raw: unknown): CardScriptItem {
  const data = asRecord(raw);
  if (typeof data.characterId !== 'string' || typeof data.fingerprint !== 'string') throw new ApiError('卡片脚本接口返回了无法识别的条目', 0, raw);
  return data as unknown as CardScriptItem;
}
function asCardScriptOverview(raw: unknown): CardScriptOverview {
  const data = asRecord(raw);
  if (typeof data.globalEnabled !== 'boolean' || !Array.isArray(data.items)) throw new ApiError('卡片脚本接口返回了无法识别的数据', 0, raw);
  return { globalEnabled: data.globalEnabled, globalUpdatedAt: typeof data.globalUpdatedAt === 'string' ? data.globalUpdatedAt : null, items: data.items as CardScriptItem[] };
}
/** Authoritative global switch and per-card consent inventory; ineligible characters are included by the backend. */
export async function fetchCardScripts(): Promise<CardScriptOverview> {
  return asCardScriptOverview(await get<unknown>('/api/card-scripts'));
}
/** Turning on requires confirm=true; turning off pauses everything without granting anything. */
export async function setCardScriptGlobal(enabled: boolean): Promise<CardScriptSettingsResult> {
  const raw = asRecord(await put<unknown>('/api/card-scripts/settings', enabled ? { enabled: true, confirm: true } : { enabled: false }));
  if (typeof raw.globalEnabled !== 'boolean') throw new ApiError('卡片脚本设置接口返回了无法识别的数据', 0, raw);
  return { ok: raw.ok === true, globalEnabled: raw.globalEnabled, updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null };
}
/** Saves consent for exactly this fingerprint; the backend re-hashes the card and rejects stale fingerprints. */
export async function grantCardScript(characterId: string, fingerprint: string): Promise<CardScriptItem> {
  const id = String(characterId || '');
  if (!id) throw new ApiError('缺少角色 ID', 400);
  const raw = asRecord(await post<unknown>(`/api/card-scripts/${encodeURIComponent(id)}/grant`, { fingerprint, scope: 'isolated', confirm: true }));
  return asCardScriptItem(raw.item);
}
export async function revokeCardScript(characterId: string): Promise<CardScriptItem> {
  const id = String(characterId || '');
  if (!id) throw new ApiError('缺少角色 ID', 400);
  const raw = asRecord(await post<unknown>(`/api/card-scripts/${encodeURIComponent(id)}/revoke`, { confirm: true }));
  return asCardScriptItem(raw.item);
}

// ---------- Read-only Card Stage: short-lived lease + bearer snapshot (never a URL or storage value) ----------
/** Issues a fresh TTL-bound lease through the CSRF-protected POST wrapper. The token stays in caller memory. */
export async function issueCardStageLease(characterId: string, sessionId: string, ttlSeconds = 60): Promise<CardStageLeaseGrant> {
  const raw = asRecord(await post<unknown>('/api/card-stage/leases', { characterId, sessionId, ttlSeconds }));
  const lease = asRecord(raw.lease);
  if (typeof raw.leaseToken !== 'string' || !raw.leaseToken || raw.kind !== 'card-stage.lease' || typeof lease.expiresAt !== 'string') {
    throw new ApiError('只读舞台租约响应无效', 0, null, 'invalid_lease_response');
  }
  return raw as unknown as CardStageLeaseGrant;
}
/** Best-effort explicit release when the host closes the read-only stage. */
export async function revokeCardStageLease(leaseToken: string): Promise<boolean> {
  if (!leaseToken) return false;
  const raw = asRecord(await api<unknown>('POST', '/api/card-stage/leases/revoke', undefined, { [CARD_STAGE_LEASE_HEADER]: leaseToken }));
  return raw.revoked === true;
}

/** Reads one snapshot; the lease travels only in the dedicated header, never in the query string. */
export async function fetchCardStageSnapshot(leaseToken: string): Promise<CardStageSnapshot> {
  if (!leaseToken) throw new ApiError('缺少只读舞台租约', 400, null, 'invalid_lease');
  const raw = asRecord(await api<unknown>('GET', '/api/card-stage/snapshot', undefined, { [CARD_STAGE_LEASE_HEADER]: leaseToken }));
  if (raw.kind !== 'card-stage.snapshot' || raw.readOnly !== true) throw new ApiError('只读舞台快照响应无效', 0, null, 'invalid_snapshot_response');
  return raw as unknown as CardStageSnapshot;
}

// ---------- Card Stage generation: explicit saved-chat binding + per-character daily usage ----------
/** Display-only projection of a saved chat configuration. Never carries credentials, headers, endpoints or params. */
export interface CardGenerationModelOption {
  id: string;
  name: string;
  model: string;
  provider: string;
}
export interface CardGenerationBinding {
  configured: boolean;
  configId: string | null;
  available: boolean;
  reason: string | null;
}
export interface CardGenerationBindingResult {
  ok: boolean;
  changed: boolean;
  binding: CardGenerationBinding;
}
export interface CardGenerationLimits {
  calls: number;
  inputChars: number;
  outputTokens: number;
}
export interface CardGenerationUsage {
  day: string;
  calls: number;
  inputChars: number;
  outputTokens: number;
  limits: CardGenerationLimits;
}

function cardGenerationLabel(raw: unknown, limit = 256): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  return cleaned.length > limit ? `${cleaned.slice(0, limit - 1)}…` : cleaned;
}
function asCardGenerationBinding(raw: unknown): CardGenerationBinding {
  const data = asRecord(raw);
  if (typeof data.configured !== 'boolean' || typeof data.available !== 'boolean') {
    throw new ApiError('生成模型绑定接口返回了无法识别的数据', 0, raw);
  }
  const configId = typeof data.configId === 'string' && data.configId ? data.configId : null;
  const reason = typeof data.reason === 'string' && data.reason ? data.reason : null;
  return { configured: data.configured, configId, available: data.available, reason };
}
function cardGenerationCount(raw: unknown): number | null {
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0 ? raw : null;
}

/**
 * Lists only saved, valid chat configurations as a minimal DTO. The default/active config is never consulted here;
 * the caller must obtain an explicit selection, and the backend validates the id again when binding.
 */
export async function fetchCardGenerationModels(): Promise<CardGenerationModelOption[]> {
  const raw = asRecord(await get<unknown>('/api/configs'));
  if (!Array.isArray(raw.items)) throw new ApiError('模型配置接口返回了无法识别的数据', 0, raw);
  const options: CardGenerationModelOption[] = [];
  const seen = new Set<string>();
  for (const entry of raw.items) {
    const item = asRecord(entry);
    if (item.kind !== 'chat' || item.valid !== true) continue;
    const id = item.id;
    if (typeof id !== 'string' || !id.trim() || id.length > 256 || /[\u0000-\u001f\u007f]/.test(id) || seen.has(id)) continue;
    const resolved = asRecord(item.resolved);
    const model = cardGenerationLabel(resolved.model) || cardGenerationLabel(item.modelModel);
    if (!model) continue;
    const provider = cardGenerationLabel(resolved.providerName) || cardGenerationLabel(item.modelName);
    options.push({ id, name: cardGenerationLabel(item.name) || model, model, provider });
    seen.add(id);
  }
  return options;
}
/** Reads the host's single global binding; the backend remains authoritative for availability. */
export async function fetchCardGenerationBinding(): Promise<CardGenerationBinding> {
  const raw = asRecord(await get<unknown>('/api/card-stage/generation-binding'));
  return asCardGenerationBinding(raw.binding);
}
/** Explicitly binds one saved chat config, or clears with null. Sending null never touches script trust. */
export async function saveCardGenerationBinding(configId: string | null): Promise<CardGenerationBindingResult> {
  if (configId !== null && (typeof configId !== 'string' || !configId.trim())) throw new ApiError('缺少要绑定的模型配置', 400);
  const raw = asRecord(await post<unknown>('/api/card-stage/generation-binding', { configId }));
  if (raw.ok !== true) throw new ApiError('生成模型绑定接口未确认保存', 0, raw);
  return { ok: true, changed: raw.changed === true, binding: asCardGenerationBinding(raw.binding) };
}
/** Today's durable per-character quota and usage in UTC, projected to numeric counters only. */
export async function fetchCardGenerationUsage(characterId: string): Promise<CardGenerationUsage> {
  const id = typeof characterId === 'string' ? characterId : '';
  if (!id.trim()) throw new ApiError('缺少角色 ID', 400);
  const raw = asRecord(await get<unknown>(`/api/card-stage/generation-usage?characterId=${encodeURIComponent(id)}`));
  const limits = asRecord(raw.limits);
  const day = typeof raw.day === 'string' ? raw.day : '';
  const calls = cardGenerationCount(raw.calls);
  const inputChars = cardGenerationCount(raw.inputChars);
  const outputTokens = cardGenerationCount(raw.outputTokens);
  const limitCalls = cardGenerationCount(limits.calls);
  const limitInputChars = cardGenerationCount(limits.inputChars);
  const limitOutputTokens = cardGenerationCount(limits.outputTokens);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || calls === null || inputChars === null || outputTokens === null
    || limitCalls === null || limitInputChars === null || limitOutputTokens === null) {
    throw new ApiError('生成额度接口返回了无法识别的数据', 0, raw);
  }
  return {
    day, calls, inputChars, outputTokens,
    limits: { calls: limitCalls, inputChars: limitInputChars, outputTokens: limitOutputTokens },
  };
}
