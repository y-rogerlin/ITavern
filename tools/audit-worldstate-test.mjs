import assert from 'node:assert/strict';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createPinia, setActivePinia } from 'pinia';
import { createServer } from 'vite';
import { beginPacingRollback, canRollbackPacing, reconnectDelay } from '../plugins/stage/frontend-src/utils/connectionState.ts';

// Store behavior is exercised against mocked HTTP/SSE: no app server, build, or browser needed.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const vite = await createServer({ root, configFile: false, logLevel: 'silent', appType: 'custom', server: { middlewareMode: true, hmr: false, watch: null } });
const { useWorldStageStore } = await vite.ssrLoadModule('/plugins/stage/frontend-src/stores/worldStage.ts');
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
function pacing(overrides = {}) {
  return { auto: false, tickIntervalSeconds: 30, tickMinutes: 10, nextTickAt: null, phase: 'idle', lastTickAt: null, lastSelection: null, ...overrides };
}
function fixture(sid, { status = 'paused', pacingValue = {}, sim = {} } = {}) {
  return { id: sid, status, error: '', headSeq: 0, worldTick: 0, state: { sim: { id: `sim-${sid}`, marker: sid, ...sim }, pacing: pacing(pacingValue), autoBeats: 0, beatCount: 0, usage: {} }, config: {} };
}
function createSseStream(signal) {
  const encoder = new TextEncoder();
  let ctrl;
  const stream = new ReadableStream({ start(controller) { ctrl = controller; } });
  const record = {
    aborted: false, closed: false,
    send(msg) { if (!record.closed) ctrl.enqueue(encoder.encode(`data: ${JSON.stringify(msg)}\n\n`)); },
    close() { if (record.closed) return; record.closed = true; try { ctrl.close(); } catch { /* already closed */ } },
  };
  signal?.addEventListener('abort', () => {
    record.aborted = true; record.closed = true;
    try { ctrl.error(new DOMException('Aborted', 'AbortError')); } catch { /* stream already finished */ }
  });
  return { response: new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }), record };
}

function createBackend(options = {}) {
  const streams = []; const commands = []; const requests = [];
  const sessions = options.sessions || { A: fixture('A'), B: fixture('B') };
  const events = options.events || { A: [], B: [] };
  const worlds = { A: { id: 'world-A', marker: 'A' }, B: { id: 'world-B', marker: 'B' }, ...options.worlds };
  const calls = { A: [{ id: 'call-A' }], B: [{ id: 'call-B' }], ...options.calls };
  const costs = { A: { marker: 'cost-A' }, B: { marker: 'cost-B' }, ...options.costs };
  const memories = { A: { items: [{ id: 'mem-A' }] }, B: { items: [{ id: 'mem-B' }] }, ...options.memories };
  const media = { A: { items: [{ id: 'media-A' }] }, B: { items: [{ id: 'media-B' }] }, ...options.media };
  const pacingState = { A: sessions.A.state.pacing, B: sessions.B.state.pacing, ...options.pacing };
  const backend = { streams, commands, requests, events, worlds, calls, costs, memories, media, sessions, pacingState };
  backend.handler = async (url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    const u = new URL(url, 'http://mock.local');
    const p = u.pathname;
    requests.push({ method, url, path: p, at: Date.now() });
    if (options.intercept) {
      const hit = await options.intercept({ method, url, u, p, init, backend });
      if (hit !== undefined) return hit;
    }
    let m;
    if (method === 'GET' && (m = p.match(/^\/api\/stage\/sessions\/([^/]+)\/stream$/))) {
      if (init.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      const { response, record } = createSseStream(init.signal);
      record.sid = decodeURIComponent(m[1]); record.afterSeq = Number(u.searchParams.get('after_seq')); record.at = Date.now();
      streams.push(record);
      return response;
    }
    if (method === 'GET' && (m = p.match(/^\/api\/stage\/sessions\/([^/]+)\/events$/))) {
      const sid = decodeURIComponent(m[1]); const after = Number(u.searchParams.get('after_seq') || 0);
      return json({ events: (events[sid] || []).filter((ev) => ev.seq > after), hasMore: false });
    }
    if (method === 'POST' && (m = p.match(/^\/api\/stage\/sessions\/([^/]+)\/commands$/))) {
      const payload = init.body ? JSON.parse(init.body) : {};
      const pending = deferred();
      commands.push({ sid: decodeURIComponent(m[1]), type: payload.type, payload: payload.payload, resolve: pending.resolve, reject: pending.reject });
      return pending.promise;
    }
    if (method === 'GET' && (m = p.match(/^\/api\/stage\/sessions\/([^/]+)(?:\/([^/]+))?$/))) {
      const sid = decodeURIComponent(m[1]); const leaf = m[2];
      if (!leaf) return json(sessions[sid]);
      if (leaf === 'world') return json({ world: worlds[sid] });
      if (leaf === 'calls') return json({ items: calls[sid] || [] });
      if (leaf === 'costs') return json(costs[sid] || null);
      if (leaf === 'memories') return json(memories[sid] || { items: [] });
      if (leaf === 'media') return json(media[sid] || { items: [] });
      if (leaf === 'pacing') return json({ pacing: pacingState[sid] });
    }
    throw new Error(`Unhandled mock request: ${method} ${url}`);
  };
  activeBackend = backend;
  return backend;
}
function freshStore() {
  const pinia = createPinia(); setActivePinia(pinia);
  return useWorldStageStore(pinia);
}

test('pure: rollback is decided by command token, session, and optimistic fields', () => {
  const before = pacing();
  const optimistic = { ...before, auto: true, phase: 'waiting', nextTickAt: null };
  const pending = beginPacingRollback(7, 'A', before, 'paused', optimistic, 'running');
  before.auto = true; // the rollback snapshot must be a copy
  assert.equal(pending.pacing.auto, false);
  assert.equal(canRollbackPacing(pending, 7, 'A', 'A', { ...optimistic }, 'running'), true);
  assert.equal(canRollbackPacing(pending, 7, 'A', 'A', optimistic, 'running'), true);
  assert.equal(canRollbackPacing(pending, 8, 'A', 'A', { ...optimistic }, 'running'), false, 'older command');
  assert.equal(canRollbackPacing(pending, 7, 'A', 'B', { ...optimistic }, 'running'), false, 'other active session');
  assert.equal(canRollbackPacing(pending, 7, 'A', 'A', { ...optimistic, auto: false }, 'running'), false, 'pacing superseded');
  assert.equal(canRollbackPacing(pending, 7, 'A', 'A', { ...optimistic }, 'paused'), false, 'status superseded');
  assert.equal(canRollbackPacing(null, 7, 'A', 'A', { ...optimistic }, 'running'), false);
});

test('pure: reconnect delay starts at 350ms and caps at 2500ms', () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 100].map(reconnectDelay), [350, 700, 1050, 1400, 1750, 2100, 2450, 2500, 2500, 2500]);
});

test('store: failed optimistic command rolls back despite Vue reactive proxies', async (t) => {
  const backend = createBackend();
  const store = freshStore(); t.after(() => store.resetLocal());
  await store.selectSession('A');
  assert.equal(store.runtime.status, 'paused'); assert.equal(store.runtime.pacing.auto, false);
  const pending = store.autoStart();
  assert.equal(store.runtime.status, 'running'); assert.equal(store.runtime.pacing.auto, true); assert.equal(store.runtime.pacing.phase, 'waiting');
  backend.commands[0].resolve(json({ error: 'planner unavailable' }, 500));
  await assert.rejects(pending, /planner unavailable/);
  assert.equal(store.runtime.status, 'paused', 'status restored');
  assert.equal(store.runtime.pacing.auto, false, 'pacing restored');
  assert.equal(store.runtime.pacing.phase, 'idle');
  assert.equal(store.runtime.pacing.nextTickAt, null);
});

test('store: old failures cannot overwrite a newer optimistic or server pacing', async (t) => {
  const backend = createBackend();
  const store = freshStore(); t.after(() => store.resetLocal());
  await store.selectSession('A');
  const first = store.autoStart();
  assert.equal(store.runtime.pacing.auto, true); assert.equal(store.runtime.status, 'running');
  const second = store.autoStop();
  assert.equal(store.runtime.pacing.auto, false); assert.equal(store.runtime.status, 'paused');
  backend.commands[0].resolve(json({ error: 'old start failed' }, 500));
  await assert.rejects(first, /old start failed/);
  assert.equal(store.runtime.pacing.auto, false, 'newer optimistic pacing kept');
  assert.equal(store.runtime.pacing.phase, 'idle');
  assert.equal(store.runtime.status, 'paused', 'newer optimistic status kept');
  backend.commands[1].resolve(json({ pacing: pacing({ auto: false, phase: 'idle' }) }));
  await second;
  assert.equal(store.runtime.pacing.auto, false); assert.equal(store.runtime.status, 'paused');

  store.runtime.status = 'running'; store.runtime.pacing = pacing({ auto: true, phase: 'waiting' });
  const stopping = store.autoStop();
  assert.equal(store.runtime.pacing.auto, false); assert.equal(store.runtime.status, 'paused');
  backend.pacingState.A = pacing({ auto: false, phase: 'idle' });
  await store.refreshPacing();
  backend.commands[2].resolve(json({ error: 'late stop failure' }, 500));
  await assert.rejects(stopping, /late stop failure/);
  assert.equal(store.runtime.pacing.auto, false, 'server pacing kept');
  assert.equal(store.runtime.pacing.phase, 'idle');
  assert.equal(store.runtime.status, 'paused', 'server-refreshed status kept');
});

test('store: normal EOF reconnects from lastSeq and manual disconnect cancels retries', async (t) => {
  const backend = createBackend();
  const store = freshStore(); t.after(() => store.resetLocal());
  await store.selectSession('A');
  await waitFor(() => backend.streams.length === 1, 'first stream');
  const first = backend.streams[0];
  first.send({ kind: 'hello', presence: { status: 'paused', pacing: pacing() } });
  first.send({ kind: 'event', seq: 1, type: 'time.advanced', payload: {} });
  await waitFor(() => store.events.length === 1, 'first event');
  assert.equal(store.connection, 'open');
  first.close();
  await waitFor(() => store.connection === 'reconnecting', 'reconnecting state after EOF');
  await waitFor(() => backend.streams.length === 2, 'second stream after EOF');
  const second = backend.streams[1];
  assert.equal(second.afterSeq, 1, 'resumes after last received seq');
  assert.ok(second.at - first.at >= 330, 'first retry waits about 350ms');
  await waitFor(() => store.connection === 'open', 'second stream open');
  second.send({ kind: 'hello', presence: { status: 'paused', pacing: pacing() } });
  second.send({ kind: 'event', seq: 2, type: 'time.advanced', payload: {} });
  await waitFor(() => store.events.length === 2, 'event after reconnect');
  assert.deepEqual(store.events.map((ev) => ev.seq), [1, 2]);

  second.close();
  await waitFor(() => store.connection === 'reconnecting', 'reconnecting after second EOF');
  store.leaveView({});
  await sleep(800);
  assert.equal(backend.streams.length, 2, 'no stream opened after manual disconnect');
  assert.equal(store.connection, 'idle');
});

test('store: overflow syncs the gap, then reconnects from the updated lastSeq', async (t) => {
  const backend = createBackend();
  const store = freshStore(); t.after(() => store.resetLocal());
  await store.selectSession('A');
  await waitFor(() => backend.streams.length === 1, 'first stream');
  const first = backend.streams[0];
  first.send({ kind: 'hello', presence: { status: 'paused', pacing: pacing() } });
  backend.events.A.push({ seq: 1, type: 'time.advanced', payload: { tick: 3 } });
  backend.worlds.A = { id: 'world-A', marker: 'A', tick: 3 };
  first.send({ kind: 'overflow', sessionId: 'A' });
  await waitFor(() => store.events.length === 1, 'gap events applied');
  assert.equal(store.events[0].seq, 1);
  assert.equal(store.world.marker, 'A'); assert.equal(store.world.tick, 3, 'world refreshed after gap');
  assert.equal(store.connection, 'reconnecting', 'overflow reports reconnecting, not open/idle');
  await waitFor(() => backend.streams.length === 2, 'stream after overflow');
  const second = backend.streams[1];
  assert.equal(second.afterSeq, 1, 'reconnects from the synced cursor');
  assert.ok(second.at - first.at >= 330, 'overflow reconnect is not a busy loop');
  assert.equal(first.aborted, true, 'superseded stream is closed');
  await waitFor(() => store.connection === 'open', 'reconnected stream open');
  second.send({ kind: 'hello', presence: { status: 'paused', pacing: pacing() } });
  second.send({ kind: 'event', seq: 2, type: 'time.advanced', payload: {} });
  await waitFor(() => store.events.length === 2, 'live event after reconnect');
  assert.deepEqual(store.events.map((ev) => ev.seq), [1, 2]);
});

test('store: a slow selectSession(A) cannot overwrite or connect over B', async (t) => {
  const detailA = deferred();
  const backend = createBackend({
    intercept({ method, p, backend }) {
      if (method === 'GET' && p === '/api/stage/sessions/A') return detailA.promise;
      return undefined;
    },
  });
  const store = freshStore(); t.after(() => store.resetLocal());
  const slowA = store.selectSession('A');
  await waitFor(() => backend.requests.some((r) => r.path === '/api/stage/sessions/A'), 'A detail request');
  await store.selectSession('B');
  await waitFor(() => backend.streams.length === 1, 'B stream');
  assert.equal(store.activeId, 'B'); assert.equal(store.detail.id, 'B');
  detailA.resolve(json(fixture('A', { status: 'running', pacingValue: { auto: true, phase: 'waiting' } })));
  const returnedA = await slowA;
  assert.equal(returnedA.id, 'A', 'caller still receives its response');
  await sleep(30);
  assert.equal(store.activeId, 'B');
  assert.equal(store.detail.id, 'B', 'stale detail not assigned');
  assert.equal(store.runtime.status, 'paused', 'B runtime untouched');
  assert.equal(store.runtime.pacing.auto, false);
  assert.equal(store.world.marker, 'B');
  assert.equal(store.events.length, 0);
  assert.equal(backend.streams.length, 1, 'stale selection opened no stream');
  assert.equal(backend.streams[0].sid, 'B');
});

test('store: stale extras responses are discarded and cannot open a stream', async (t) => {
  const held = new Map();
  const holds = new Set(['/api/stage/sessions/A/world', '/api/stage/sessions/A/calls', '/api/stage/sessions/A/costs', '/api/stage/sessions/A/memories', '/api/stage/sessions/A/media']);
  const backend = createBackend({
    intercept({ method, p }) {
      if (method === 'GET' && holds.has(p)) { const gate = deferred(); held.set(p, gate); return gate.promise; }
      return undefined;
    },
  });
  const store = freshStore(); t.after(() => store.resetLocal());
  const slowA = store.selectSession('A');
  await waitFor(() => held.size === holds.size, 'old extras requests');
  await store.selectSession('B');
  await waitFor(() => backend.streams.length === 1 && store.detail?.id === 'B', 'B loaded');
  for (const [p, gate] of held) {
    const leaf = p.split('/').pop();
    if (leaf === 'world') gate.resolve(json({ world: { id: 'world-A', marker: 'OLD_A' } }));
    else if (leaf === 'calls') gate.resolve(json({ items: [{ id: 'call-OLD_A' }] }));
    else if (leaf === 'costs') gate.resolve(json({ marker: 'cost-OLD_A' }));
    else if (leaf === 'memories') gate.resolve(json({ items: [{ id: 'mem-OLD_A' }] }));
    else gate.resolve(json({ items: [{ id: 'media-OLD_A' }] }));
  }
  await slowA;
  await waitFor(() => store.connection === 'open', 'B stream open');
  await sleep(30);
  assert.equal(store.activeId, 'B');
  assert.equal(store.world.marker, 'B');
  assert.equal(store.world.id, 'world-B');
  assert.deepEqual(store.calls, [{ id: 'call-B' }]);
  assert.deepEqual(store.costs, { marker: 'cost-B' });
  assert.deepEqual(store.memory, { items: [{ id: 'mem-B' }] });
  assert.deepEqual(store.media, { items: [{ id: 'media-B' }] });
  assert.deepEqual(backend.streams.map((s) => s.sid), ['B'], 'only B opens a stream');

  const late = new Map();
  const lateHeld = createBackend({
    intercept({ method, p }) {
      if (method === 'GET' && holds.has(p)) { const gate = deferred(); late.set(p, gate); return gate.promise; }
      return undefined;
    },
  });
  const calls = [store.refreshWorld('A'), store.refreshCalls('A'), store.refreshCosts('A'), store.refreshMemory('A'), store.refreshMedia('A')];
  await waitFor(() => late.size === holds.size, 'explicit old-sid refreshes');
  for (const [p, gate] of late) gate.resolve(json({ marker: 'STALE' }));
  await Promise.all(calls);
  assert.equal(lateHeld.streams.length, 0);
  assert.equal(store.world.marker, 'B');
  assert.deepEqual(store.calls, [{ id: 'call-B' }]);
  assert.deepEqual(store.costs, { marker: 'cost-B' });
  assert.deepEqual(store.memory, { items: [{ id: 'mem-B' }] });
  assert.deepEqual(store.media, { items: [{ id: 'media-B' }] });
});
