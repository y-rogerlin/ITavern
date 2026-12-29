#!/usr/bin/env node
/** Synthetic-only Edge proof for nonce-authenticated immutable chat read-model updates. No backend or real card. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire, registerHooks } from 'node:module';
import { randomBytes } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright-core';

const require = createRequire(import.meta.url);
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.endsWith('?raw')) {
      const raw = specifier.slice(0, -4);
      const resolved = raw.startsWith('.') ? nextResolve(raw, context) : { url: pathToFileURL(require.resolve(raw)).href };
      return { url: resolved.url + '?raw', format: 'module', shortCircuit: true };
    }
    if ((specifier.startsWith('./') || specifier.startsWith('../')) && !/\.[a-z]+$/.test(specifier)) {
      try { return nextResolve(specifier + '.ts', context); } catch { /* fall through */ }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.endsWith('?raw')) {
      const source = fs.readFileSync(fileURLToPath(url.slice(0, -4)), 'utf8');
      return { format: 'module', source: 'export default ' + JSON.stringify(source) + ';', shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});
const {
  CARD_STAGE_FACADE_ACK_TYPE, CARD_STAGE_FACADE_MARKER, CARD_STAGE_FACADE_TELEMETRY_TYPE,
  CARD_STAGE_FACADE_LIFECYCLE_EVENT_TYPE, CARD_STAGE_FACADE_CHAT_UPDATE_TYPE,
  buildCardStageChatReadModel, buildCardStageFacadePacket, buildCardStageFacadeSrcdoc,
} = await import('../src/utils/cardStageFacadeDocument.ts');

const EDGE = [process.env.BROWSER_PATH, 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].filter((p) => p && fs.existsSync(p))[0];
const HOST_FN = '__cardStageUpdateMount';
const HOST_KEY = '__cardStageUpdateState';
const HOST_EVIDENCE = '__chatUpdateHostEvidence';
const results = [];
const failures = [];
async function step(name, fn) {
  try { await fn(); results.push({ name, ok: true }); console.log('  PASS ' + name); }
  catch (error) { results.push({ name, ok: false }); failures.push(name + ': ' + (error?.message || error)); console.log('  FAIL ' + name + '\n    ' + String(error?.stack || error).split('\n').slice(0, 6).join('\n    ')); }
}

const INITIAL = [
  { message_id: 7, name: 'SyntheticUser', role: 'user', message: 'SYNTHETIC_UPDATE_USER_7' },
  { message_id: 8, name: 'SyntheticAssistant', role: 'assistant', message: 'SYNTHETIC_UPDATE_ASSIST_8' },
];
const ADDED = { message_id: 9, name: 'SyntheticAssistant', role: 'assistant', message: 'SYNTHETIC_UPDATE_ADDED_9' };
const UPDATED = [...INITIAL, ADDED];
const INVALID_SENTINEL = 'INVALID_UPDATE_SENTINEL';
const MARKED = [...INITIAL, { ...ADDED, message: INVALID_SENTINEL }];
const OVERSIZED_TEXT = 'x'.repeat(4 * 1024 * 1024);
const FORBIDDEN = [...INITIAL.map((row) => row.message), ADDED.message, INVALID_SENTINEL, 'MUTATED_INITIAL_MESSAGE', 'MUTATED_AFTER_UPDATE', 'MUTATED_PUSHED', 'MUTATED_NAME'];

const PROBE = [
  `(function () {`,
  `  'use strict';`,
  `  var p = window.__chatUpdateProbe = { ready: false, initial: null, phases: {}, errors: [], phaseCount: 0 };`,
  `  var initialPromise = (async function () {`,
  `    try {`,
  `      var last = TavernHelper.getLastMessageId();`,
  `      var all = await TavernHelper.getChatMessages('0-{{lastMessageId}}');`,
  `      var initial = { last: last, all: JSON.parse(JSON.stringify(all)), count: all.length, singlePromise: TavernHelper.getChatMessages(String(last)) };`,
  `      initial.chatReturnsPromise = !!(initial.singlePromise && typeof initial.singlePromise.then === 'function');`,
  `      initial.single = await initial.singlePromise; delete initial.singlePromise;`,
  `      p.initial = initial;`,
  `      all[0].message = 'MUTATED_INITIAL_MESSAGE'; all[1].role = 'system'; all[0].message_id = 12345; delete all[1].name; all.push({ message_id: 9, name: 'MUTATED', role: 'user', message: 'MUTATED_PUSHED' });`,
  `      p.initialMutated = all[0].message === 'MUTATED_INITIAL_MESSAGE' && all.length === 3 && all[2].message === 'MUTATED_PUSHED';`,
  `    } catch (error) { p.errors.push({ where: 'initial', name: error && error.name, code: error && error.code }); }`,
  `    p.ready = true;`,
  `  })();`,
  `  async function capture(phase) {`,
  `    var out = { phase: phase };`,
  `    out.last = TavernHelper.getLastMessageId();`,
  `    out.lastReturnsPromise = !!(out.last && typeof out.last.then === 'function');`,
  `    var allPromise = TavernHelper.getChatMessages('0-{{lastMessageId}}');`,
  `    out.chatReturnsPromise = !!(allPromise && typeof allPromise.then === 'function');`,
  `    var all = await allPromise;`,
  `    out.all = JSON.parse(JSON.stringify(all));`,
  `    out.count = all.length;`,
  `    out.latestSingle = await TavernHelper.getChatMessages(String(out.last));`,
  `    out.openFrom8 = await TavernHelper.getChatMessages('8-');`,
  `    out.range7to9 = await TavernHelper.getChatMessages('7-9');`,
  `    out.range7to8 = await TavernHelper.getChatMessages('7-8');`,
  `    out.exact9 = await TavernHelper.getChatMessages(9);`,
  `    out.assistants = await TavernHelper.getChatMessages('0-{{lastMessageId}}', { role: 'assistant' });`,
  `    out.users = await TavernHelper.getChatMessages('0-{{lastMessageId}}', { role: 'user' });`,
  `    out.negativeLast = await TavernHelper.getChatMessages('-1');`,
  `    out.sillyLast = SillyTavern.getLastMessageId();`,
  `    out.sillyLatest = await SillyTavern.getChatMessages('latest-latest');`,
  `    out.bareLast = getLastMessageId();`,
  `    out.bareOpen = await getChatMessages('latest-');`,
  `    out.lastIdMacro = TavernHelper.getLastMessageId();`,
  `    var baseLength = all.length;`,
  `    all[0].message = 'MUTATED_AFTER_UPDATE'; all[0].message_id = -777; all[1].name = 'MUTATED_NAME'; all.push({ message_id: 999, name: 'MUTATED_PUSHED', role: 'assistant', message: 'MUTATED_PUSHED' });`,
  `    out.mutationApplied = all[0].message === 'MUTATED_AFTER_UPDATE' && all[0].message_id === -777 && all[1].name === 'MUTATED_NAME' && all.length === baseLength + 1 && all[baseLength].message === 'MUTATED_PUSHED';`,
  `    var fresh = await TavernHelper.getChatMessages('0-{{lastMessageId}}');`,
  `    out.fresh = JSON.parse(JSON.stringify(fresh));`,
  `    out.freshDistinct = fresh !== all && fresh[0] !== all[0] && fresh[1] !== all[1];`,
  `    out.freshLast = TavernHelper.getLastMessageId();`,
  `    return out;`,
  `  }`,
  `  eventOn('generation_ended', function () {`,
  `    p.phaseCount += 1;`,
  `    var phase = p.phaseCount;`,
  `    void (async function () {`,
  `      await initialPromise;`,
  `      try { p.phases['p' + phase] = await capture(phase); }`,
  `      catch (error) { p.errors.push({ where: 'phase-' + phase, name: error && error.name, code: error && error.code }); }`,
  `    })();`,
  `  });`,
  `})();`,
].join('\n');

function makeSnapshot() {
  return {
    protocolVersion: '1', kind: 'card-stage.snapshot', readOnly: true,
    lease: { id: 'SENTINEL_LEASE', characterId: 'SENTINEL_CHARACTER_ID', sessionId: 'SENTINEL_SESSION_ID' },
    character: { name: 'SENTINEL_CHARACTER_NAME', extensions: { secret: 'SENTINEL_EXTENSIONS' } },
    persona: { name: 'SENTINEL_PERSONA', description: 'SENTINEL_PERSONA_DESC' },
    chat: {
      title: 'SENTINEL_TITLE', sessionId: 'SENTINEL_CHAT_SESSION', truncated: false,
      messages: [
        { id: 'SENTINEL_MESSAGE_7', index: 7, sequence: 1, role: 'user', content: INITIAL[0].message, name: INITIAL[0].name, swipeIndex: 0, swipeCount: 1, attachments: [{ id: 'SENTINEL_ATTACHMENT' }], scripts: ['SENTINEL_SCRIPT'], variables: { secret: 'SENTINEL_VARIABLE' } },
        { id: 'SENTINEL_MESSAGE_8', index: 8, sequence: 2, role: 'assistant', content: INITIAL[1].message, name: INITIAL[1].name, swipeIndex: 0, swipeCount: 2, swipes: [INITIAL[1].message, 'SENTINEL_SWIPE_ALT'], usage: { total: 'SENTINEL_USAGE' } },
      ],
    },
    variables: { chat: { secret: 'SENTINEL_VARIABLE' }, global: { secret: 'SENTINEL_GLOBAL' } }, lorebook: { books: [{ name: 'SENTINEL_LORE' }] }, scripts: [{ source: 'SENTINEL_SCRIPT' }], globals: { secret: 'SENTINEL_GLOBAL' }, extensions: { secret: 'SENTINEL_EXTENSIONS' },
  };
}

function installHost({ fnKey, stateKey, evidenceKey }) {
  window[fnKey] = function mount(config) {
    try { if (window[stateKey] && typeof window[stateKey].destroy === 'function') window[stateKey].destroy(); } catch (ignored) {}
    return new Promise(function (resolve) {
      window[evidenceKey] = { snapshotBefore: JSON.stringify(config.snapshot), packetBefore: JSON.stringify(config.packet) };
      var iframe = document.createElement('iframe');
      iframe.setAttribute('data-testid', 'card-stage-update-probe');
      iframe.setAttribute('sandbox', 'allow-scripts');
      iframe.style.cssText = 'position:fixed;right:16px;bottom:16px;width:520px;height:360px;border:2px solid #e7a56b;z-index:2147483647;';
      var events = []; var telemetry = []; var telemetryMessages = 0; var state = 'mounting'; var ack = null; var settled = false; var snapshotSent = false; var executionSent = false; var timer = null; var deliveryTimers = []; var messagesDelivered = 0; var mountedAt = performance.now();
      function result() { return { state: state, ack: ack, telemetry: telemetry.slice(), telemetryMessages: telemetryMessages, events: events.slice(), messagesDelivered: messagesDelivered, elapsedMs: Math.round(performance.now() - mountedAt) }; }
      function clearDeliveryTimers() { for (var i = 0; i < deliveryTimers.length; i += 1) clearTimeout(deliveryTimers[i]); deliveryTimers = []; }
      function destroy() { window.removeEventListener('message', onMessage); if (timer !== null) { clearTimeout(timer); timer = null; } clearDeliveryTimers(); if (iframe.parentNode) iframe.remove(); if (window[stateKey] && window[stateKey].destroy === destroy) window[stateKey] = null; }
      function finish() { if (settled) return; settled = true; if (timer !== null) { clearTimeout(timer); timer = null; } clearDeliveryTimers(); resolve(result()); }
      function post(message) { if (iframe.contentWindow) iframe.contentWindow.postMessage(message, '*'); }
      function onMessage(event) {
        if (!iframe.contentWindow || event.source !== iframe.contentWindow) return;
        var data = event.data; if (!data || typeof data !== 'object') return;
        var type = typeof data.type === 'string' ? data.type.slice(0, 80) : '';
        if (/^itavern-stage-[a-z-]+$/.test(type) && events.length < 64) events.push(type);
        if (data.nonce !== config.nonce) return;
        if (type === 'itavern-stage-ready' && !snapshotSent) { snapshotSent = true; post({ type: 'itavern-stage-snapshot', nonce: config.nonce, snapshot: config.snapshot }); }
        else if (type === 'itavern-stage-rendered' && !executionSent) { executionSent = true; post(config.packet); }
        else if (type === 'itavern-stage-facade-result' && ack === null && !settled) {
          ack = data; state = 'observing'; if (timer !== null) { clearTimeout(timer); timer = null; }
          var deliveries = Array.isArray(config.deliveries) ? config.deliveries : [];
          for (var d = 0; d < deliveries.length; d += 1) {
            (function (entry) {
              if (!entry || typeof entry !== 'object' || typeof entry.delayMs !== 'number' || !isFinite(entry.delayMs) || entry.delayMs < 0 || !entry.message || typeof entry.message !== 'object') return;
              deliveryTimers.push(setTimeout(function () { if (settled) return; messagesDelivered += 1; post(entry.message); }, entry.delayMs));
            })(deliveries[d]);
          }
          timer = setTimeout(function () { if (settled) return; timer = null; state = 'complete'; finish(); }, config.observeMs || 3600);
        } else if (type === 'itavern-stage-telemetry') { if (telemetryMessages < 100) telemetryMessages += 1; if (telemetry.length < 8) telemetry.push(data); }
      }
      window.addEventListener('message', onMessage);
      window[stateKey] = { destroy: destroy };
      timer = setTimeout(function () { if (settled) return; settled = true; timer = null; state = 'timeout'; var output = result(); destroy(); resolve(output); }, config.timeoutMs || 9000);
      iframe.setAttribute('srcdoc', config.srcdoc); document.body.appendChild(iframe);
    });
  };
}

function assertCaptured(capture, expectedAll, expectedLast, label) {
  assert.ok(capture, label + ' captured');
  const byId = new Map(expectedAll.map((row) => [row.message_id, row]));
  const fromId = (start) => expectedAll.filter((row) => row.message_id >= start);
  const between = (start, end) => expectedAll.filter((row) => row.message_id >= start && row.message_id <= end);
  assert.equal(capture.last, expectedLast, label + ' getLastMessageId reads latest');
  assert.equal(capture.freshLast, expectedLast, label + ' fresh getLastMessageId reads latest');
  assert.equal(capture.lastReturnsPromise, false, label + ' getLastMessageId stays synchronous');
  assert.equal(capture.chatReturnsPromise, true, label + ' getChatMessages stays async');
  assert.equal(capture.count, expectedAll.length, label + ' count');
  assert.deepEqual(capture.all, expectedAll, label + ' full snapshot');
  assert.deepEqual(capture.fresh, expectedAll, label + ' reread after mutating returned rows');
  assert.equal(capture.mutationApplied, true, label + ' returned array and rows were actually mutated');
  assert.equal(capture.freshDistinct, true, label + ' reread returns fresh array and row identities');
  assert.deepEqual(capture.latestSingle, [byId.get(expectedLast)], label + ' single latest id');
  assert.deepEqual(capture.openFrom8, fromId(8), label + ' open range 8-');
  assert.deepEqual(capture.range7to9, between(7, 9), label + ' range 7-9');
  assert.deepEqual(capture.range7to8, between(7, 8), label + ' range 7-8');
  assert.deepEqual(capture.exact9, byId.has(9) ? [byId.get(9)] : [], label + ' exact id 9');
  assert.deepEqual(capture.assistants, expectedAll.filter((row) => row.role === 'assistant'), label + ' assistant role filter');
  assert.deepEqual(capture.users, expectedAll.filter((row) => row.role === 'user'), label + ' user role filter');
  assert.deepEqual(capture.negativeLast, [byId.get(expectedLast)], label + ' negative latest');
  assert.equal(capture.sillyLast, expectedLast, label + ' SillyTavern last id');
  assert.deepEqual(capture.sillyLatest, [byId.get(expectedLast)], label + ' SillyTavern latest');
  assert.equal(capture.bareLast, expectedLast, label + ' bare last id');
  assert.deepEqual(capture.bareOpen, [byId.get(expectedLast)], label + ' bare latest range');
  assert.equal(capture.lastIdMacro, expectedLast, label + ' final last id');
}

async function main() {
  assert.ok(EDGE, 'No Edge executable; set BROWSER_PATH');
  const snapshot = makeSnapshot();
  const originalSnapshot = structuredClone(snapshot);
  const nonce = randomBytes(32).toString('hex');
  const scripts = [{ id: 'chat-update-probe', name: 'SyntheticChatUpdateProbe', source: PROBE }];
  let srcdoc; let packet;
  await step('static: update type/initial revision model builders stay compatible and bounded; srcdoc stays payload-free', async () => {
    assert.equal(CARD_STAGE_FACADE_CHAT_UPDATE_TYPE, 'itavern-stage-chat-update');
    srcdoc = buildCardStageFacadeSrcdoc(nonce, snapshot, scripts);
    packet = buildCardStageFacadePacket(nonce, scripts, { snapshot });
    assert.deepEqual(snapshot, originalSnapshot, 'snapshot parent untouched by builders');
    assert.deepEqual(Object.keys(packet).sort(), ['nonce', 'protocolVersion', 'readModel', 'scripts', 'type']);
    assert.deepEqual(packet.readModel, { messages: INITIAL });
    assert.deepEqual(Object.keys(packet.readModel), ['messages']);
    assert.deepEqual(buildCardStageChatReadModel(snapshot), packet.readModel);
    assert.equal(srcdoc, buildCardStageFacadeSrcdoc(nonce, snapshot, scripts), 'srcdoc deterministic');
    for (const forbidden of [...FORBIDDEN, ...INITIAL.map((row) => row.name), 'SENTINEL_LEASE', 'SENTINEL_VARIABLE', 'SENTINEL_SCRIPT']) assert.equal(srcdoc.includes(forbidden), false, 'srcdoc leaked ' + forbidden);
    for (const forbidden of ['SENTINEL_LEASE', 'SENTINEL_VARIABLE', 'SENTINEL_SCRIPT', 'SENTINEL_USAGE', 'SENTINEL_ATTACHMENT', 'SENTINEL_SWIPE_ALT']) assert.equal(JSON.stringify(packet.readModel).includes(forbidden), false, 'read model leaked ' + forbidden);
    const exactLimit = 'x'.repeat(4 * 1024 * 1024 - 'user'.length - 'SyntheticUser'.length);
    assert.equal(buildCardStageChatReadModel({ ...makeSnapshot(), chat: { messages: [{ index: 0, role: 'user', content: exactLimit, name: 'SyntheticUser' }] } }).messages[0].message.length, exactLimit.length, 'text budget boundary accepted');
    assert.throws(() => buildCardStageChatReadModel({ ...makeSnapshot(), chat: { messages: [{ index: 0, role: 'user', content: exactLimit + 'x', name: 'SyntheticUser' }] } }), /too large/i, 'over-budget initial text rejected');
  });

  const valid = (revision, messages) => ({ type: CARD_STAGE_FACADE_CHAT_UPDATE_TYPE, nonce, revision, messages: messages.map((row) => ({ ...row })) });
  const invalidBefore = [
    ['wrong-nonce', { ...valid(2, MARKED), nonce: 'f'.repeat(64) }],
    ['missing-nonce', { type: CARD_STAGE_FACADE_CHAT_UPDATE_TYPE, revision: 2, messages: MARKED }],
    ['revision-0', valid(0, MARKED)],
    ['equal-initial-revision-1', valid(1, MARKED)],
    ['negative-revision', valid(-1, MARKED)],
    ['unsafe-huge-revision', valid(9007199254740992, MARKED)],
    ['over-counter-revision', valid(1000000001, MARKED)],
    ['string-revision', { ...valid(2, MARKED), revision: '2' }],
    ['missing-revision', { type: CARD_STAGE_FACADE_CHAT_UPDATE_TYPE, nonce, messages: MARKED }],
    ['extra-top-level-field', { ...valid(2, MARKED), extra: INVALID_SENTINEL }],
    ['messages-not-array', { ...valid(2, MARKED), messages: INVALID_SENTINEL }],
    ['too-many-messages', valid(2, Array.from({ length: 513 }, (_, index) => ({ message_id: index, name: '', role: 'user', message: '' })))],
    ['extra-message-field', valid(2, [INITIAL[0], INITIAL[1], { ...ADDED, extra: INVALID_SENTINEL }])],
    ['missing-message-name', valid(2, [INITIAL[0], INITIAL[1], { message_id: 9, role: 'assistant', message: INVALID_SENTINEL }])],
    ['invalid-message-role', valid(2, [INITIAL[0], INITIAL[1], { ...ADDED, role: 'tool' }])],
    ['negative-message-id', valid(2, [INITIAL[0], INITIAL[1], { ...ADDED, message_id: -1 }])],
    ['noncontiguous-message-ids', valid(2, [INITIAL[0], { ...ADDED, message_id: 10 }])],
    ['nonstring-message-text', valid(2, [INITIAL[0], INITIAL[1], { ...ADDED, message: 42 }])],
    ['over-4mb-total-text', valid(2, [INITIAL[0], INITIAL[1], { ...ADDED, message: OVERSIZED_TEXT }])],
  ];
  const invalidAfter = [
    ['duplicate-revision-2', valid(2, INITIAL)],
    ['older-revision-1', valid(1, MARKED)],
    ['wrong-nonce-revision-3', { ...valid(3, MARKED), nonce: '0'.repeat(64) }],
    ['malformed-revision-3', { ...valid(3, MARKED), extra: INVALID_SENTINEL }],
    ['revision-0-after-update', valid(0, MARKED)],
  ];
  const wake = () => ({ type: CARD_STAGE_FACADE_LIFECYCLE_EVENT_TYPE, nonce, event: 'generation_ended', args: [] });
  const deliveries = [
    ...invalidBefore.map(([, message]) => ({ delayMs: 120, message })),
    { delayMs: 160, message: wake() },
    { delayMs: 420, message: valid(2, UPDATED) },
    { delayMs: 460, message: wake() },
    ...invalidAfter.map(([, message]) => ({ delayMs: 720, message })),
    { delayMs: 760, message: wake() },
  ];
  const expectedUpdatesReceived = invalidBefore.length + 1 + invalidAfter.length;
  const expectedRejected = invalidBefore.length + invalidAfter.length;

  const server = http.createServer((request, response) => {
    if (request.method === 'GET' && request.url === '/') { response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); response.end('<!doctype html><html><head><meta charset="utf-8"><title>Synthetic chat update host</title></head><body><main id="host-root">Synthetic host only.</main></body></html>'); }
    else { response.writeHead(404); response.end(); }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const base = 'http://127.0.0.1:' + server.address().port;
  let browser = null;
  try {
    browser = await chromium.launch({ headless: true, executablePath: EDGE, args: ['--disable-gpu', '--disable-background-networking'] });
    const context = await browser.newContext({ viewport: { width: 1200, height: 800 }, deviceScaleFactor: 1 });
    const requests = []; let armed = false;
    context.on('request', (request) => { try { const url = new URL(request.url()); if (armed && (url.protocol === 'http:' || url.protocol === 'https:')) requests.push({ host: url.hostname, path: url.pathname }); } catch { /* non-http */ } });
    const page = await context.newPage(); page.setDefaultTimeout(15000);
    const dialogs = []; page.on('dialog', (dialog) => { dialogs.push(dialog.type()); dialog.dismiss().catch(() => {}); });
    await page.goto(base + '/', { waitUntil: 'domcontentloaded' });
    await page.evaluate(() => {
      localStorage.setItem('__updateHostLocal', 'host-original'); sessionStorage.setItem('__updateHostSession', 'host-session-original'); window.__updateHostCanary = 'host-update-canary-original';
      window.__updateHostCalls = { tavernLast: 0, tavernChat: 0, tavernGenerate: 0, tavernVariables: 0, sillyLast: 0, sillyChat: 0, sillyGenerate: 0, bareLast: 0, bareChat: 0, bareGenerate: 0, fetch: 0 };
      var calls = window.__updateHostCalls;
      window.TavernHelper = {
        getLastMessageId: function () { calls.tavernLast += 1; return 777; }, getChatMessages: function () { calls.tavernChat += 1; return ['host-chat']; },
        generate: function () { calls.tavernGenerate += 1; return 'HOST_GENERATE_SENTINEL'; }, getVariables: function () { calls.tavernVariables += 1; return 'HOST_VARIABLES_SENTINEL'; },
      };
      window.SillyTavern = { getLastMessageId: function () { calls.sillyLast += 1; return 778; }, getChatMessages: function () { calls.sillyChat += 1; return ['host-silly']; }, generate: function () { calls.sillyGenerate += 1; return 'HOST_SILLY_GENERATE_SENTINEL'; } };
      window.getLastMessageId = function () { calls.bareLast += 1; return 779; }; window.getChatMessages = function () { calls.bareChat += 1; return ['host-bare']; };
      window.generate = function () { calls.bareGenerate += 1; return 'HOST_BARE_GENERATE_SENTINEL'; };
      window.fetch = function () { calls.fetch += 1; return 'HOST_FETCH_SENTINEL'; };
      window.__updateHostRefs = { tavern: window.TavernHelper, silly: window.SillyTavern, getLastMessageId: window.getLastMessageId, getChatMessages: window.getChatMessages, generate: window.generate, fetch: window.fetch };
    });
    await page.evaluate(installHost, { fnKey: HOST_FN, stateKey: HOST_KEY, evidenceKey: HOST_EVIDENCE });
    armed = true;
    const result = await page.evaluate(({ fnKey, cfg }) => window[fnKey](cfg), { fnKey: HOST_FN, cfg: { nonce, srcdoc, snapshot, packet, deliveries, timeoutMs: 9000, observeMs: 3600 } });
    armed = false;
    const evidence = await page.evaluate((key) => window[key], HOST_EVIDENCE);
    const frame = await (await page.locator('[data-testid="card-stage-update-probe"]').elementHandle()).contentFrame();
    const p = await frame.evaluate(() => window.__chatUpdateProbe);
    const last = result.telemetry.at(-1);
    const hostAfterMain = await page.evaluate(() => ({
      canary: window.__updateHostCanary, calls: window.__updateHostCalls,
      tavernSame: window.TavernHelper === window.__updateHostRefs.tavern, sillySame: window.SillyTavern === window.__updateHostRefs.silly,
      getLastSame: window.getLastMessageId === window.__updateHostRefs.getLastMessageId, getChatSame: window.getChatMessages === window.__updateHostRefs.getChatMessages,
      generateSame: window.generate === window.__updateHostRefs.generate, fetchSame: window.fetch === window.__updateHostRefs.fetch,
      local: localStorage.getItem('__updateHostLocal'), localKeys: localStorage.length, session: sessionStorage.getItem('__updateHostSession'), sessionKeys: sessionStorage.length,
      children: document.body.children.length,
    }));

    await step('frame: initial two messages resolve to revision 1; mutating the first returned array does not stick', async () => {
      assert.ok(p, 'probe results present'); assert.equal(p.ready, true); assert.equal(p.fatal, undefined); assert.deepEqual(p.errors, []);
      assert.equal(result.state, 'complete'); assert.equal(result.messagesDelivered, deliveries.length); assert.equal(deliveries.length, 28);
      assert.equal(p.initial.last, 8); assert.equal(p.initial.count, 2); assert.equal(p.initial.chatReturnsPromise, true); assert.deepEqual(p.initial.all, INITIAL); assert.deepEqual(p.initial.single, [INITIAL[1]]);
      assert.equal(p.initialMutated, true);
      assert.deepEqual(result.ack.chatUpdates, { updatesReceived: 0, rejected: 0, revision: 1 }, 'ACK precedes all deliveries and reports initial revision 1');
    });

    await step('frame: all pre-update invalid/equal/zero/negative/huge/malformed deliveries are rejected without changing reads', async () => {
      assert.equal(p.phaseCount, 3, 'only the three authenticated host wake events reached the listener');
      assert.deepEqual(Object.keys(p.phases).sort(), ['p1', 'p2', 'p3']);
      assertCaptured(p.phases.p1, INITIAL, 8, 'phase 1 after rejected batch');
    });

    await step('frame: revision 2 atomically replaces the read model; count/id/ranges/filters/surfaces read latest despite prior mutation', async () => {
      assertCaptured(p.phases.p2, UPDATED, 9, 'phase 2 after revision 2');
      assert.equal(p.phases.p2.count, 3);
    });

    await step('frame: duplicate/older/wrong-nonce/malformed post-update deliveries leave revision 2 content untouched', async () => {
      assertCaptured(p.phases.p3, UPDATED, 9, 'phase 3 after rejected stale batch');
      assert.deepEqual(p.phases.p3.fresh, UPDATED);
    });

    await step('telemetry: received/rejected/revision reconcile; only read APIs were invoked; diagnostics carry no payloads', async () => {
      assert.equal(result.telemetryMessages, 4); assert.equal(result.telemetry.length, 4); assert.ok(last); assert.equal(last.type, CARD_STAGE_FACADE_TELEMETRY_TYPE); assert.equal(last.final, true); assert.equal(last.nonce, nonce);
      assert.equal(result.ack.type, CARD_STAGE_FACADE_ACK_TYPE); assert.equal(result.ack.marker, CARD_STAGE_FACADE_MARKER); assert.deepEqual(result.ack.counts, { received: 1, executed: 1, failed: 0 }); assert.deepEqual(result.ack.errors, []);
      assert.deepEqual(last.chatUpdates, { updatesReceived: expectedUpdatesReceived, rejected: expectedRejected, revision: 2 }, 'one accepted revision 2; every other update-typed delivery rejected');
      assert.equal(expectedUpdatesReceived, 25); assert.equal(expectedRejected, 24);
      assert.equal(last.chatUpdates.updatesReceived - last.chatUpdates.rejected, 1);
      for (const sample of result.telemetry) {
        assert.ok(sample.chatUpdates.revision === 1 || sample.chatUpdates.revision === 2);
        assert.ok(sample.chatUpdates.rejected <= sample.chatUpdates.updatesReceived);
        assert.ok(sample.chatUpdates.updatesReceived - sample.chatUpdates.rejected <= 1, 'at most one valid update ever applied');
      }
      assert.equal(result.telemetry[0].chatUpdates.revision, 1, 'first sample predates deliveries');
      assert.deepEqual(last.errors, { windowErrors: 0, unhandledRejections: 0, unrecorded: 0, entries: [] });
      assert.equal(last.globals.TavernHelper, false);
      const api = last.hostFacade.apiCalls;
      assert.equal(api.rejected, 0); assert.equal(api.threw, 0); assert.equal(api.returnedMessageCount, 60);
      const expectedCalls = {
        'TavernHelper.getLastMessageId': { count: 10, returnedMessageCount: 0 },
        'TavernHelper.getChatMessages': { count: 32, returnedMessageCount: 54 },
        'SillyTavern.getLastMessageId': { count: 3, returnedMessageCount: 0 },
        'SillyTavern.getChatMessages': { count: 3, returnedMessageCount: 3 },
        'getLastMessageId': { count: 3, returnedMessageCount: 0 },
        'getChatMessages': { count: 3, returnedMessageCount: 3 },
      };
      assert.deepEqual(api.calls.map((entry) => entry.name).sort(), Object.keys(expectedCalls).sort());
      for (const entry of api.calls) {
        const expected = expectedCalls[entry.name];
        assert.deepEqual({ count: entry.count, succeeded: entry.succeeded, rejected: entry.rejected, threw: entry.threw, returnedMessageCount: entry.returnedMessageCount }, { ...expected, succeeded: expected.count, rejected: 0, threw: 0 }, entry.name);
      }
      assert.deepEqual({ total: api.total, succeeded: api.succeeded, rejected: api.rejected, threw: api.threw }, { total: 54, succeeded: 54, rejected: 0, threw: 0 });
      const events = last.hostFacade.events;
      assert.equal(events.registrations, 1); assert.equal(events.emits, 3); assert.equal(events.removals, 0); assert.equal(events.activeListeners, 1);
      assert.deepEqual(events.names, [{ name: 'generation_ended', on: 1, once: 0, emit: 3, removed: 0, active: 1 }], 'chat updates emit no event; only host wakes reached the bus');
      assert.deepEqual(events.unknownConstants, []); assert.equal(events.droppedNames, 0); assert.equal(events.droppedCalls, 0); assert.equal(events.droppedUnknownConstants, 0);
      const diagnostics = JSON.stringify({ ack: result.ack, telemetry: result.telemetry, events: result.events, messagesDelivered: result.messagesDelivered });
      for (const forbidden of [...FORBIDDEN, 'SENTINEL_LEASE', 'SENTINEL_VARIABLE', 'SENTINEL_SCRIPT', 'SENTINEL_USAGE', 'SENTINEL_ATTACHMENT', 'SENTINEL_SWIPE_ALT', 'HOST_GENERATE_SENTINEL', 'HOST_VARIABLES_SENTINEL']) assert.equal(diagnostics.includes(forbidden), false, 'diagnostics leaked ' + forbidden);
      for (const secret of FORBIDDEN.filter((text) => text.length > 8)) assert.equal(JSON.stringify(result).includes(secret), false, 'host result leaked ' + secret);
    });

    await step('host isolation: parent helpers/snapshot/packet/storage untouched, no dialogs or network, sandbox remains allow-scripts', async () => {
      assert.deepEqual(JSON.parse(evidence.snapshotBefore), originalSnapshot, 'parent snapshot unchanged'); assert.deepEqual(JSON.parse(evidence.packetBefore), packet, 'parent packet unchanged');
      assert.equal(hostAfterMain.canary, 'host-update-canary-original'); assert.ok(Object.values(hostAfterMain.calls).every((value) => value === 0), 'parent helper/fetch canary was invoked');
      assert.equal(hostAfterMain.tavernSame, true); assert.equal(hostAfterMain.sillySame, true); assert.equal(hostAfterMain.getLastSame, true); assert.equal(hostAfterMain.getChatSame, true); assert.equal(hostAfterMain.generateSame, true); assert.equal(hostAfterMain.fetchSame, true);
      assert.equal(hostAfterMain.local, 'host-original'); assert.equal(hostAfterMain.localKeys, 1); assert.equal(hostAfterMain.session, 'host-session-original'); assert.equal(hostAfterMain.sessionKeys, 1); assert.equal(hostAfterMain.children, 2);
      assert.deepEqual(requests, [], 'no HTTP request during delivery or in-frame reads'); assert.deepEqual(dialogs, [], 'no dialogs'); assert.equal(await page.locator('[data-testid="card-stage-update-probe"]').getAttribute('sandbox'), 'allow-scripts');
    });
  } finally {
    try { await browser?.close(); } catch { /* ignore */ }
    await new Promise((resolve) => server.close(resolve));
  }
}

try { await main(); }
catch (error) { failures.push('harness: ' + (error?.stack || error)); console.error(error); }
const passed = results.filter((result) => result.ok).length;
console.log(`\nCard Stage chat update facade synthetic E2E: ${passed}/${results.length} steps passed.`);
if (failures.length) { console.error('Failures:\n' + failures.join('\n')); process.exitCode = 1; }
