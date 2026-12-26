import assert from 'node:assert/strict';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createPinia, setActivePinia } from 'pinia';
import { createServer } from 'vite';

// P1-3 regression: real chat/session stores against mocked HTTP/SSE and an in-memory IndexedDB. No app server, build or browser needed.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const memoryIdb = [
  'const stores = new Map();',
  'function bucket(name) { if (!stores.has(name)) stores.set(name, new Map()); return stores.get(name); }',
  'globalThis.__auditChatIdbStores = stores;',
  'export async function openDB(name, version, options = {}) {',
  '  if (typeof options.upgrade === "function") options.upgrade({ objectStoreNames: { contains: (n) => stores.has(n) }, createObjectStore: (n) => { bucket(n); } });',
  '  return {',
  '    async put(storeName, value, key) { bucket(storeName).set(String(key), JSON.parse(JSON.stringify(value))); },',
  '    async get(storeName, key) { const value = bucket(storeName).get(String(key)); return value === undefined ? undefined : JSON.parse(JSON.stringify(value)); },',
  '    async clear(storeName) { bucket(storeName).clear(); },',
  '  };',
  '}',
  'export async function deleteDB() {}',
].join('\n');

const vite = await createServer({
  root, configFile: false, logLevel: 'silent', appType: 'custom',
  plugins: [{
    name: 'audit-chat-switch-memory-idb', enforce: 'pre',
    resolveId(id) { if (id === 'idb') return '\0audit-chat-switch-idb'; },
    load(id) { if (id === '\0audit-chat-switch-idb') return memoryIdb; },
  }],
  ssr: { noExternal: ['idb'] },
  server: { middlewareMode: true, hmr: false, watch: null },
});
const { useChatStore } = await vite.ssrLoadModule('/src/stores/chat.ts');
const { useSessionStore } = await vite.ssrLoadModule('/src/stores/session.ts');
const { useSettingsStore } = await vite.ssrLoadModule('/src/stores/settings.ts');
const { useToastStore } = await vite.ssrLoadModule('/src/stores/toast.ts');

const realFetch = globalThis.fetch;
let activeBackend = null;
globalThis.fetch = (input, init = {}) => {
  if (!activeBackend) throw new Error(`Unexpected fetch without a backend: ${String(input)}`);
  return activeBackend.handler(String(input), init);
};
after(async () => { globalThis.fetch = realFetch; await vite.close(); });

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(predicate, label, timeout = 3000) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeout) throw new Error(`Timed out waiting for ${label}`);
    await sleep(5);
  }
}
function deferred() {
  let resolve; let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
function json(data, status = 200) { return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } }); }
function clone(value) { return JSON.parse(JSON.stringify(value)); }

function createSseStream(signal) {
  const encoder = new TextEncoder();
  let ctrl;
  const stream = new ReadableStream({ start(controller) { ctrl = controller; } });
  const record = {
    aborted: false, closed: false,
    send(msg) { if (!record.closed) ctrl.enqueue(encoder.encode(`data: ${JSON.stringify(msg)}\n\n`)); },
    fail(message) { record.send({ error: message }); record.close(); },
    close() { if (record.closed) return; record.closed = true; try { ctrl.close(); } catch { /* already closed */ } },
  };
  signal?.addEventListener('abort', () => {
    record.aborted = true; record.closed = true;
    try { ctrl.error(new DOMException('Aborted', 'AbortError')); } catch { /* stream already finished */ }
  });
  return { response: new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }), record };
}

function seed(id, sequence, role, text) {
  return { id, sequence, role, candidates: [text], activeSwipe: 0, included: true, usage: null, stopped: false, meta: {}, createdAt: `2026-01-01T00:00:0${sequence}.000Z`, updatedAt: `2026-01-01T00:00:0${sequence}.000Z` };
}
const defaultInitial = () => ({
  A: [seed('a-u1', 1, 'user', 'hello A'), seed('a-a1', 2, 'assistant', 'reply A')],
  B: [seed('b-u1', 1, 'user', 'hello B'), seed('b-a1', 2, 'assistant', 'reply B')],
});

function createBackend(options = {}) {
  const initial = options.initial || defaultInitial();
  const messages = new Map(Object.entries(initial).map(([sid, list]) => [sid, clone(list)]));
  const requests = []; const streams = [];
  let stamp = 0; let generated = 0;
  const backend = { messages, requests, streams };
  const now = () => new Date(Date.UTC(2026, 0, 1, 0, stamp++)).toISOString();

  backend.summary = (sid) => {
    const list = messages.get(sid) || [];
    const latest = list[list.length - 1];
    const idx = latest ? Math.max(0, Math.min(latest.activeSwipe, latest.candidates.length - 1)) : 0;
    return { id: sid, charId: `char-${sid}`, title: `Session ${sid}`, preview: latest ? String(latest.candidates[idx] || '').replace(/\n/g, ' ').slice(0, 48) : '', pinned: false, presetId: null, configId: 'cfg', appearance: null, memorySourceId: null, messageCount: list.length, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: now() };
  };
  backend.context = (sid) => {
    const list = messages.get(sid) || [];
    return { sessionId: sid, messages: list.map((m) => ({ role: m.role, content: m.candidates[m.activeSwipe] || '' })), blocks: [], total: list.length, window: 8192, usedHistory: 0, includedMessages: list.length, omittedMessages: 0, memoryHits: [], presetId: null, presetParams: {}, configId: 'cfg', configName: 'Test config', resolvedConfig: null, effectiveParams: {} };
  };
  // Mirrors repo.create_message: same id updates in place; otherwise append at explicit sequence or the next one.
  backend.persistMessage = (sid, data) => {
    const list = messages.get(sid);
    if (!list) return null;
    const existing = data.id ? list.find((m) => m.id === data.id) : null;
    const candidates = Array.isArray(data.candidates) ? [...data.candidates] : [String(data.content || '')];
    if (existing) {
      const old = candidates.length ? candidates : existing.candidates;
      existing.candidates = old;
      existing.activeSwipe = Math.max(0, Math.min(Number(data.activeSwipe ?? existing.activeSwipe), old.length - 1));
      if ('included' in data) existing.included = !!data.included;
      if ('usage' in data) existing.usage = data.usage || null;
      if ('stopped' in data) existing.stopped = !!data.stopped;
      existing.updatedAt = now();
      return existing;
    }
    const sequence = data.sequence ?? (list.reduce((max, m) => Math.max(max, m.sequence), 0) + 1);
    if (list.some((m) => m.sequence === sequence)) return null;
    const id = data.id || `srv-${sid}-${++generated}`;
    const created = { id, sequence, role: data.role || 'assistant', candidates, activeSwipe: Math.max(0, Math.min(Number(data.activeSwipe ?? 0) || 0, candidates.length - 1)), included: data.included !== false, usage: data.usage || null, stopped: !!data.stopped, meta: {}, createdAt: data.createdAt || now(), updatedAt: now() };
    list.push(created); list.sort((a, b) => a.sequence - b.sequence);
    return created;
  };

  backend.handler = async (url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    const u = new URL(url, 'http://mock.local');
    const p = u.pathname;
    const data = typeof init.body === 'string' && init.body ? JSON.parse(init.body) : undefined;
    requests.push({ method, path: p, url, data, at: Date.now() });
    if (options.intercept) {
      const hit = await options.intercept({ method, url, u, p, init, data, backend });
      if (hit !== undefined) return hit;
    }
    let m;
    if (method === 'POST' && p === '/api/chat/completions') {
      if (init.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      const { response, record } = createSseStream(init.signal);
      record.payload = data; record.at = Date.now();
      streams.push(record);
      return response;
    }
    if (method === 'GET' && p === '/api/sessions') return json({ items: [...messages.keys()].map((sid) => backend.summary(sid)) });
    if (method === 'GET' && (m = p.match(/^\/api\/sessions\/([^/]+)\/messages$/))) {
      const sid = decodeURIComponent(m[1]);
      if (!messages.has(sid)) return json({ messages: [], hasMore: false, total: 0 });
      return json({ messages: clone(messages.get(sid)), hasMore: false, total: messages.get(sid).length });
    }
    if (method === 'POST' && (m = p.match(/^\/api\/sessions\/([^/]+)\/messages$/))) {
      const saved = backend.persistMessage(decodeURIComponent(m[1]), data || {});
      return saved ? json(clone(saved)) : json({ error: 'session or sequence not found' }, 404);
    }
    if (method === 'PATCH' && (m = p.match(/^\/api\/sessions\/([^/]+)\/messages\/([^/]+)$/))) {
      const sid = decodeURIComponent(m[1]); const mid = decodeURIComponent(m[2]);
      const list = messages.get(sid) || [];
      const idx = list.findIndex((x) => x.id === mid);
      if (idx < 0) return json({ error: 'message not found' }, 404);
      const old = list[idx];
      const candidates = Array.isArray(data.candidates) ? [...data.candidates] : old.candidates;
      const updated = { ...old, candidates, activeSwipe: Math.max(0, Math.min(Number(data.activeSwipe ?? old.activeSwipe), candidates.length - 1)), included: 'included' in data ? !!data.included : old.included, usage: 'usage' in data ? (data.usage || null) : old.usage, stopped: 'stopped' in data ? !!data.stopped : old.stopped, updatedAt: now() };
      list[idx] = updated;
      return json(clone(updated));
    }
    if (method === 'POST' && (m = p.match(/^\/api\/sessions\/([^/]+)\/context$/))) {
      const sid = decodeURIComponent(m[1]);
      if (!messages.has(sid)) return json({ error: 'session not found' }, 404);
      return json(backend.context(sid));
    }
    if (method === 'GET' && (m = p.match(/^\/api\/sessions\/([^/]+)$/))) {
      const sid = decodeURIComponent(m[1]);
      return messages.has(sid) ? json(backend.summary(sid)) : json({ error: 'session not found' }, 404);
    }
    throw new Error(`Unhandled mock request: ${method} ${url}`);
  };
  activeBackend = backend;
  return backend;
}

function resetIdb() {
  const stores = globalThis.__auditChatIdbStores;
  if (stores) for (const bucket of stores.values()) bucket.clear();
}

function freshApp(options = {}) {
  resetIdb();
  const backend = createBackend(options);
  const pinia = createPinia(); setActivePinia(pinia);
  const session = useSessionStore(pinia);
  const settings = useSettingsStore(pinia);
  const toast = useToastStore(pinia);
  const chat = useChatStore(pinia);
  settings.configs = [{ id: 'cfg', kind: 'chat', valid: true, isDefault: true }];
  settings.activeConfigId = 'cfg';
  return { backend, pinia, session, settings, toast, chat };
}

async function boot(ctx, active = 'A') {
  const { backend, session } = ctx;
  session.sessions = ['A', 'B'].map((sid) => backend.summary(sid));
  session.activeId = active;
  await session.loadLatest();
}

function cachedSnapshot(sid) {
  const stores = globalThis.__auditChatIdbStores;
  return stores?.get('messages')?.get(sid);
}

test('send: switching away mid-stream persists the partial reply on the origin session only', async (t) => {
  const ctx = freshApp();
  t.after(() => ctx.toast.clear());
  const { backend, session, chat } = ctx;
  await boot(ctx);
  chat.composer = 'ask A';
  const sending = chat.sendMessage();
  await waitFor(() => backend.streams.length === 1 && session.messages.some((m) => m.role === 'assistant' && m.streaming), 'A stream and local assistant draft');
  const stream = backend.streams[0];
  const assistantId = session.messages.find((m) => m.role === 'assistant' && m.streaming).id;
  stream.send({ delta: 'partial A ' });
  await waitFor(() => session.messages.find((m) => m.id === assistantId)?.candidates[0] === 'partial A ', 'first delta visible');
  stream.send({ delta: 'draft' });
  await waitFor(() => session.messages.find((m) => m.id === assistantId)?.candidates[0] === 'partial A draft', 'second delta visible');

  await chat.switchConversation('B');
  assert.equal(session.activeId, 'B');
  assert.equal(session.messagesSessionId, 'B');
  assert.ok(session.messages.every((m) => m.id.startsWith('b-')), 'B messages are on screen after the switch');

  await sending;
  const listA = backend.messages.get('A');
  const persisted = listA.find((m) => m.id === assistantId);
  assert.ok(persisted, 'assistant draft was written back to origin A, not dropped or written to B');
  assert.deepEqual(persisted.candidates, ['partial A draft'], 'already generated partial text is preserved');
  assert.equal(persisted.stopped, true, 'cancelled reply is marked stopped');
  assert.deepEqual(listA.map((m) => [m.role, m.candidates[0]]), [['user', 'hello A'], ['assistant', 'reply A'], ['user', 'ask A'], ['assistant', 'partial A draft']]);
  assert.deepEqual(backend.messages.get('B').map((m) => m.candidates[0]), ['hello B', 'reply B'], 'B was never written to');

  assert.equal(chat.isStreaming, false);
  assert.equal(session.total, 2, 'B total is not overwritten with A summary count');
  assert.ok(session.messages.every((m) => m.id.startsWith('b-')), 'background finalization did not inject A messages into B view');
  assert.ok(!session.messages.some((m) => m.candidates.some((c) => String(c).includes('partial A'))));
  assert.equal(chat.error, '');

  const cachedA = cachedSnapshot('A');
  assert.ok(cachedA, 'origin A cache snapshot exists under its own key');
  assert.deepEqual(cachedA.messages.map((m) => m.candidates[0]), ['hello A', 'reply A', 'ask A', 'partial A draft']);
  assert.equal(cachedA.messages.at(-1).stopped, true);
  assert.equal(cachedA.total, 4);
  const cachedB = cachedSnapshot('B');
  assert.ok(cachedB);
  assert.ok(cachedB.messages.every((m) => m.id.startsWith('b-')), 'B cache key holds only B messages');
  assert.equal(cachedB.total, 2);
  assert.equal(backend.requests.filter((r) => r.path === '/api/chat/completions').length, 1);
});

test('stop: cancelling in place still persists the partial and refreshes the visible message and cache', async (t) => {
  const ctx = freshApp();
  t.after(() => ctx.toast.clear());
  const { backend, session, chat } = ctx;
  await boot(ctx);
  chat.composer = 'ask again';
  const sending = chat.sendMessage();
  await waitFor(() => backend.streams.length === 1 && session.messages.some((m) => m.streaming), 'stream and draft');
  const stream = backend.streams[0];
  const assistantId = session.messages.find((m) => m.streaming).id;
  stream.send({ delta: 'half ' });
  stream.send({ delta: 'answer' });
  await waitFor(() => session.messages.find((m) => m.id === assistantId)?.candidates[0] === 'half answer', 'deltas visible');
  chat.stopGeneration();
  await sending;

  const persisted = backend.messages.get('A').find((m) => m.id === assistantId);
  assert.ok(persisted);
  assert.deepEqual(persisted.candidates, ['half answer']);
  assert.equal(persisted.stopped, true);
  const visible = session.messages.find((m) => m.id === assistantId);
  assert.ok(visible);
  assert.ok(!visible.streaming, 'visible message is no longer streaming');
  assert.equal(visible.stopped, true);
  assert.deepEqual(visible.candidates, ['half answer']);
  assert.equal(session.activeId, 'A');
  assert.equal(session.total, 4);
  const cachedA = cachedSnapshot('A');
  assert.ok(cachedA);
  assert.equal(cachedA.messages.find((m) => m.id === assistantId)?.candidates[0], 'half answer');
  assert.equal(cachedA.total, 4);
  assert.equal(chat.error, '');
});

test('regenerate: switching away mid-stream writes the new swipe candidate back to origin A only', async (t) => {
  const ctx = freshApp();
  t.after(() => ctx.toast.clear());
  const { backend, session, chat } = ctx;
  await boot(ctx);
  const pending = chat.regenerateMessage('a-a1');
  await waitFor(() => backend.streams.length === 1 && session.messages.find((m) => m.id === 'a-a1')?.candidates.length === 2, 'regenerate stream and blank candidate');
  const stream = backend.streams[0];
  stream.send({ delta: 'fresh ' });
  await waitFor(() => session.messages.find((m) => m.id === 'a-a1')?.candidates[1] === 'fresh ', 'first regenerated delta visible');
  stream.send({ delta: 'reply' });
  await waitFor(() => session.messages.find((m) => m.id === 'a-a1')?.candidates[1] === 'fresh reply', 'second regenerated delta visible');

  await chat.switchConversation('B');
  await pending;
  const persisted = backend.messages.get('A').find((m) => m.id === 'a-a1');
  assert.deepEqual(persisted.candidates, ['reply A', 'fresh reply'], 'new candidate persisted with the old one kept');
  assert.equal(persisted.activeSwipe, 1);
  assert.equal(persisted.stopped, true);
  assert.deepEqual(backend.messages.get('B').map((m) => m.candidates[0]), ['hello B', 'reply B']);
  assert.ok(backend.requests.some((r) => r.method === 'PATCH' && r.path === '/api/sessions/A/messages/a-a1'), 'PATCH targeted origin A');
  assert.ok(!backend.requests.some((r) => r.method === 'PATCH' && r.path.startsWith('/api/sessions/B')), 'no PATCH hit B');
  assert.equal(session.activeId, 'B');
  assert.ok(session.messages.every((m) => m.id.startsWith('b-')), 'B view untouched by A regenerate');
  assert.equal(session.total, 2);
  const cachedA = cachedSnapshot('A');
  assert.deepEqual(cachedA.messages.find((m) => m.id === 'a-a1').candidates, ['reply A', 'fresh reply']);
  assert.equal(cachedA.messages.find((m) => m.id === 'a-a1').stopped, true);
  assert.ok(cachedSnapshot('B').messages.every((m) => m.id.startsWith('b-')));
  assert.equal(chat.error, '');
});

test('continue: switching away mid-stream patches the appended text into origin A only', async (t) => {
  const ctx = freshApp();
  t.after(() => ctx.toast.clear());
  const { backend, session, chat } = ctx;
  await boot(ctx);
  const pending = chat.continueMessage('a-a1');
  await waitFor(() => backend.streams.length === 1, 'continue stream');
  const stream = backend.streams[0];
  stream.send({ delta: ' continued' });
  await waitFor(() => session.messages.find((m) => m.id === 'a-a1')?.candidates[0] === 'reply A continued', 'continued delta visible');

  await chat.switchConversation('B');
  await pending;
  const persisted = backend.messages.get('A').find((m) => m.id === 'a-a1');
  assert.deepEqual(persisted.candidates, ['reply A continued']);
  assert.equal(persisted.activeSwipe, 0);
  assert.equal(persisted.stopped, true);
  assert.deepEqual(backend.messages.get('B').map((m) => m.candidates[0]), ['hello B', 'reply B']);
  assert.ok(backend.requests.some((r) => r.method === 'PATCH' && r.path === '/api/sessions/A/messages/a-a1'));
  assert.ok(session.messages.every((m) => m.id.startsWith('b-')));
  assert.equal(session.total, 2);
  const cachedA = cachedSnapshot('A');
  assert.deepEqual(cachedA.messages.find((m) => m.id === 'a-a1').candidates, ['reply A continued']);
  assert.ok(cachedSnapshot('B').messages.every((m) => m.id.startsWith('b-')));
  assert.equal(chat.error, '');
});

test('send race: switching while the user message is still being saved never starts or attaches a reply to B', async (t) => {
  const gate = deferred();
  const ctx = freshApp({
    intercept({ method, p, data }) {
      if (method === 'POST' && p === '/api/sessions/A/messages' && data?.role === 'user') return gate.promise;
      return undefined;
    },
  });
  t.after(() => ctx.toast.clear());
  const { backend, session, chat } = ctx;
  await boot(ctx);
  chat.composer = 'slow question';
  const sending = chat.sendMessage();
  await waitFor(() => backend.requests.some((r) => r.method === 'POST' && r.path === '/api/sessions/A/messages'), 'user save in flight');
  await chat.switchConversation('B');
  assert.equal(session.activeId, 'B');
  const request = backend.requests.find((r) => r.method === 'POST' && r.path === '/api/sessions/A/messages');
  const savedUser = backend.persistMessage('A', request.data);
  gate.resolve(json(clone(savedUser)));
  await sending;

  assert.equal(backend.streams.length, 0, 'no stream started for the stale send');
  assert.ok(!backend.requests.some((r) => r.path === '/api/chat/completions'));
  assert.deepEqual(backend.messages.get('A').map((m) => [m.role, m.candidates[0]]), [['user', 'hello A'], ['assistant', 'reply A'], ['user', 'slow question']], 'user message stays saved on origin A');
  assert.deepEqual(backend.messages.get('B').map((m) => m.candidates[0]), ['hello B', 'reply B']);
  assert.ok(session.messages.every((m) => m.id.startsWith('b-')), 'origin user message never appears in B view');
  assert.equal(chat.composer, '', 'stale draft is cleared once its message was saved to A');
  assert.equal(chat.isStreaming, false);
  assert.equal(chat.error, '');
});

test('background finalization never overwrites a newer cache snapshot of the origin', async (t) => {
  const ctx = freshApp();
  t.after(() => ctx.toast.clear());
  const { backend, session, chat } = ctx;
  await boot(ctx);
  chat.composer = 'ask with newer cache';
  const sending = chat.sendMessage();
  await waitFor(() => backend.streams.length === 1 && session.messages.some((m) => m.streaming), 'stream and draft');
  const stream = backend.streams[0];
  const assistantId = session.messages.find((m) => m.streaming).id;
  stream.send({ delta: 'persisted anyway' });
  await waitFor(() => session.messages.find((m) => m.id === assistantId)?.candidates[0] === 'persisted anyway', 'delta visible');
  const newer = { messages: [seed('newer-a', 1, 'assistant', 'newer cached truth')], hasMore: false, total: 1, ts: Date.now() + 60000 };
  globalThis.__auditChatIdbStores.get('messages').set('A', clone(newer));

  await chat.switchConversation('B');
  await sending;
  assert.deepEqual(cachedSnapshot('A'), newer, 'newer origin cache snapshot is kept');
  assert.deepEqual(backend.messages.get('A').find((m) => m.id === assistantId).candidates, ['persisted anyway'], 'server still receives the finished partial');
  assert.equal(backend.messages.get('B').length, 2);
  assert.ok(cachedSnapshot('B').messages.every((m) => m.id.startsWith('b-')));
});

test('regenerate race: switching while context is loading rolls back the blank candidate and starts nothing', async (t) => {
  const gate = deferred();
  const ctx = freshApp({
    intercept({ method, p, data }) {
      if (method === 'POST' && p === '/api/sessions/A/context' && data?.excludeMessageId === 'a-a1') return gate.promise;
      return undefined;
    },
  });
  t.after(() => ctx.toast.clear());
  const { backend, session, chat } = ctx;
  await boot(ctx);
  const targetRef = session.messages.find((m) => m.id === 'a-a1');
  const pending = chat.regenerateMessage('a-a1');
  await waitFor(() => targetRef.candidates.length === 2, 'blank candidate reserved before context returns');
  await waitFor(() => backend.requests.some((r) => r.method === 'POST' && r.path === '/api/sessions/A/context' && r.data?.excludeMessageId === 'a-a1'), 'A context request in flight');
  await chat.switchConversation('B');
  assert.equal(session.activeId, 'B');
  gate.resolve(json(backend.context('A')));
  await pending;

  assert.equal(backend.streams.length, 0, 'stale regenerate never opens a stream');
  assert.deepEqual(targetRef.candidates, ['reply A'], 'reserved blank candidate rolled back');
  assert.equal(targetRef.activeSwipe, 0);
  assert.deepEqual(backend.messages.get('A').find((m) => m.id === 'a-a1').candidates, ['reply A'], 'server copy untouched');
  assert.ok(session.messages.every((m) => m.id.startsWith('b-')), 'B view untouched');
  assert.equal(chat.error, '');
  assert.equal(ctx.toast.text, '');
});
