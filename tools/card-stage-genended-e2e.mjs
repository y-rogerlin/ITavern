#!/usr/bin/env node
/** Synthetic-only Edge proof for generation lifecycle delivery into the facade event bus. No backend, model or real card. */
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
  CARD_STAGE_FACADE_LIFECYCLE_EVENT_TYPE, CARD_STAGE_FACADE_LIFECYCLE_EVENTS,
  buildCardStageFacadePacket, buildCardStageFacadeSrcdoc,
} = await import('../src/utils/cardStageFacadeDocument.ts');

const EDGE = [process.env.BROWSER_PATH, 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].find((p) => p && fs.existsSync(p));
const HOST_FN = '__cardStageGenEndedMount';
const HOST_KEY = '__cardStageGenEndedState';
const HOST_EVIDENCE = '__genEndedHostEvidence';
const results = [];
const failures = [];
async function step(name, fn) {
  try { await fn(); results.push({ name, ok: true }); console.log('  PASS ' + name); }
  catch (error) { results.push({ name, ok: false }); failures.push(name + ': ' + (error?.message || error)); console.log('  FAIL ' + name + '\n    ' + String(error?.stack || error).split('\n').slice(0, 6).join('\n    ')); }
}

// Every payload below is a synthetic token invented for this test, never card or model output.
const PROBE = [
  "(function () {",
  "  var p = window.__genEndedProbe = { ready: false, calls: [] };",
  "  function record(via, args) { p.calls.push({ via: via, argCount: args.length, args: Array.prototype.slice.call(args) }); }",
  "  eventOn('generation_ended', function () {",
  "    record('eventOn generation_ended', arguments);",
  "    if (arguments[0] === 'SYNTHETIC_THROW') throw new TypeError('synthetic generation_ended callback failure');",
  "    if (arguments[0] === 'SYNTHETIC_REJECT') { Promise.reject(new Error('synthetic generation_ended async failure')); }",
  "  });",
  "  TavernHelper.eventSource.on(TavernHelper.eventTypes.GENERATION_END, function () { record('TavernHelper.eventSource.on generation_ended', arguments); });",
  "  TavernHelper.eventSource.on(TavernHelper.eventTypes.GENERATION_AFTER_COMMANDS, function () { record('TavernHelper.eventSource.on generation_after_commands', arguments); });",
  "  p.ready = true;",
  "})();",
].join('\n');

const OVERLONG = 'SYNTHETIC_OVERLONG:' + 'x'.repeat(512);
function lifecycleMessages(nonce) {
  const base = { type: CARD_STAGE_FACADE_LIFECYCLE_EVENT_TYPE, nonce };
  const invalid = [
    ['wrong-nonce', { ...base, nonce: '0'.repeat(64), event: 'generation_ended', args: ['SYNTHETIC_WRONG_NONCE'] }],
    ['missing-nonce', { type: base.type, event: 'generation_ended', args: ['SYNTHETIC_MISSING_NONCE'] }],
    ['unallowed-generation-started', { ...base, event: 'generation_started', args: ['SYNTHETIC_UNAPPROVED_EVENT'] }],
    ['unallowed-generation-stopped', { ...base, event: 'generation_stopped', args: ['SYNTHETIC_UNAPPROVED_EVENT'] }],
    ['unallowed-generation-before-commands', { ...base, event: 'generation_before_commands', args: ['SYNTHETIC_UNAPPROVED_EVENT'] }],
    ['unallowed-message-received', { ...base, event: 'message_received', args: ['SYNTHETIC_UNAPPROVED_EVENT'] }],
    ['unallowed-future-name', { ...base, event: 'future_generation_event', args: ['SYNTHETIC_UNAPPROVED_EVENT'] }],
    ['api-shaped-event', { ...base, event: 'TavernHelper.generate', args: ['SYNTHETIC_API_EVENT'] }],
    ['missing-event-name', { ...base, args: [] }],
    ['object-arg', { ...base, event: 'generation_ended', args: [{ secret: 'SYNTHETIC_OBJECT_ARG' }] }],
    ['nested-array-arg', { ...base, event: 'generation_ended', args: [['SYNTHETIC_NESTED_ARG']] }],
    ['non-array-args', { ...base, event: 'generation_ended', args: 'SYNTHETIC_NOT_ARRAY' }],
    ['too-many-args', { ...base, event: 'generation_ended', args: ['SYNTHETIC_TOO_MANY', 'x', 3, 4, 5, 6, 7, 8, 9] }],
    ['overlong-string', { ...base, event: 'generation_ended', args: [OVERLONG] }],
    ['non-finite-number', { ...base, event: 'generation_ended', args: [NaN] }],
    ['after-commands-object-arg', { ...base, event: 'generation_after_commands', args: [{ secret: 'SYNTHETIC_AFTER_OBJECT' }] }],
    ['after-commands-wrong-nonce', { ...base, nonce: 'f'.repeat(64), event: 'generation_after_commands', args: [] }],
  ];
  const valid = [
    ['ended-omitted-args', { ...base, event: 'generation_ended' }],
    ['ended-empty-args', { ...base, event: 'generation_ended', args: [] }],
    ['ended-primitive-args', { ...base, event: 'generation_ended', args: ['SYNTHETIC_END_TOKEN', 42, true, null] }],
    ['ended-throwing-listener', { ...base, event: 'generation_ended', args: ['SYNTHETIC_THROW'] }],
    ['ended-rejecting-listener', { ...base, event: 'generation_ended', args: ['SYNTHETIC_REJECT'] }],
    ['after-commands-empty-args', { ...base, event: 'generation_after_commands', args: [] }],
    ['after-commands-primitive-args', { ...base, event: 'generation_after_commands', args: ['SYNTHETIC_AFTER_TYPE', 7, false] }],
  ];
  return [...invalid, ...valid].map(([label, message]) => ({ label, message }));
}

function makeSnapshot() {
  return {
    protocolVersion: '1', kind: 'card-stage.snapshot', readOnly: true,
    lease: { id: 'SYNTHETIC_LEASE', characterId: 'SYNTHETIC_CHARACTER_ID', sessionId: 'SYNTHETIC_SESSION_ID' },
    character: { name: 'SYNTHETIC_CHARACTER_NAME', extensions: {} },
    persona: { name: 'SYNTHETIC_PERSONA_NAME', description: 'SYNTHETIC_PERSONA_DESCRIPTION' },
    chat: {
      title: 'SYNTHETIC_TITLE', sessionId: 'SYNTHETIC_CHAT_SESSION', truncated: false,
      messages: [{
        id: 'SYNTHETIC_MESSAGE_ID', index: 0, sequence: 1, role: 'user', content: 'SYNTHETIC_CHAT_TEXT', swipeIndex: 0, swipeCount: 1,
        included: true, stopped: false, createdAt: 'SYNTHETIC_TIMESTAMP', updatedAt: 'SYNTHETIC_TIMESTAMP', attachments: [], usage: {}, meta: {}, extra: {}, data: {}, scripts: [], swipes: ['SYNTHETIC_CHAT_TEXT'], raw_extensions: {},
      }],
    },
    variables: { chat: {}, global: {} }, lorebook: { books: [] }, scripts: [], globals: {}, extensions: {},
  };
}

function installHost({ fnKey, stateKey }) {
  window[fnKey] = function mount(config) {
    try { if (window[stateKey] && typeof window[stateKey].destroy === 'function') window[stateKey].destroy(); } catch (ignored) {}
    return new Promise(function (resolve) {
      window[stateKey] = { destroy: destroy };
      var iframe = document.createElement('iframe');
      iframe.setAttribute('data-testid', 'card-stage-genended-probe');
      iframe.setAttribute('sandbox', 'allow-scripts');
      iframe.style.cssText = 'position:fixed;right:16px;bottom:16px;width:520px;height:360px;border:2px solid #e7a56b;z-index:2147483647;';
      var events = []; var telemetry = []; var telemetryMessages = 0; var state = 'mounting'; var ack = null; var settled = false; var snapshotSent = false; var executionSent = false; var timer = null; var lifecycleTimer = null; var hostEventsPosted = 0; var mountedAt = performance.now();
      function result() { return { state: state, ack: ack, telemetry: telemetry.slice(), telemetryMessages: telemetryMessages, events: events.slice(), hostEventsPosted: hostEventsPosted, elapsedMs: Math.round(performance.now() - mountedAt) }; }
      function destroy() { window.removeEventListener('message', onMessage); if (timer !== null) { clearTimeout(timer); timer = null; } if (lifecycleTimer !== null) { clearTimeout(lifecycleTimer); lifecycleTimer = null; } if (iframe.parentNode) iframe.remove(); if (window[stateKey] && window[stateKey].destroy === destroy) window[stateKey] = null; }
      function finish() { if (settled) return; settled = true; if (timer !== null) { clearTimeout(timer); timer = null; } if (lifecycleTimer !== null) { clearTimeout(lifecycleTimer); lifecycleTimer = null; } resolve(result()); }
      function post(message) { if (iframe.contentWindow) iframe.contentWindow.postMessage(message, '*'); }
      function onMessage(event) {
        if (!iframe.contentWindow || event.source !== iframe.contentWindow) return;
        var data = event.data; if (!data || typeof data !== 'object') return;
        var type = typeof data.type === 'string' ? data.type.slice(0, 80) : '';
        events.push({ type: type, nonceMatches: data.nonce === config.nonce });
        if (data.nonce !== config.nonce) return;
        if (type === 'itavern-stage-ready' && !snapshotSent) { snapshotSent = true; post({ type: 'itavern-stage-snapshot', nonce: config.nonce, snapshot: config.snapshot }); }
        else if (type === 'itavern-stage-rendered' && !executionSent) { executionSent = true; post(config.packet); }
        else if (type === 'itavern-stage-facade-result' && ack === null && !settled) {
          ack = data; state = 'observing';
          if (timer !== null) { clearTimeout(timer); timer = null; }
          if (lifecycleTimer === null) {
            lifecycleTimer = setTimeout(function () {
              lifecycleTimer = null;
              if (settled) return;
              for (var i = 0; i < config.lifecycleMessages.length; i += 1) { hostEventsPosted += 1; post(config.lifecycleMessages[i]); }
            }, config.lifecycleDelayMs || 300);
          }
          timer = setTimeout(function () { if (settled) return; timer = null; state = 'complete'; finish(); }, config.observeMs || 3600);
        } else if (type === 'itavern-stage-telemetry') { if (telemetryMessages < 100) telemetryMessages += 1; if (telemetry.length < 8) telemetry.push(data); }
      }
      window.addEventListener('message', onMessage);
      timer = setTimeout(function () { if (settled) return; settled = true; timer = null; state = 'timeout'; var output = result(); destroy(); resolve(output); }, config.timeoutMs || 9000);
      iframe.setAttribute('srcdoc', config.srcdoc); document.body.appendChild(iframe);
    });
  };
}

async function main() {
  assert.ok(EDGE, 'No Edge executable; set BROWSER_PATH');
  const snapshot = makeSnapshot();
  const originalSnapshot = structuredClone(snapshot);
  const nonce = randomBytes(32).toString('hex');
  const scripts = [{ id: 'genended-probe', name: 'SyntheticGenEndedProbe', source: PROBE }];
  let srcdoc; let packet;
  await step('static: lifecycle allowlist gains only generation_ended and generation_after_commands', async () => {
    assert.deepEqual(CARD_STAGE_FACADE_LIFECYCLE_EVENTS, ['chat_id_changed', 'generation_ended', 'generation_after_commands']);
    assert.equal(CARD_STAGE_FACADE_LIFECYCLE_EVENT_TYPE, 'itavern-stage-lifecycle-event');
    srcdoc = buildCardStageFacadeSrcdoc(nonce, snapshot, scripts);
    packet = buildCardStageFacadePacket(nonce, scripts, { snapshot });
    assert.deepEqual(snapshot, originalSnapshot, 'snapshot parent untouched');
    assert.deepEqual(packet.scripts, scripts);
    assert.equal(packet.type, 'itavern-stage-facade-execution');
    for (const secret of ['SYNTHETIC_LEASE', 'SYNTHETIC_PERSONA_DESCRIPTION', 'SYNTHETIC_CHAT_TEXT']) assert.equal(srcdoc.includes(secret), false, 'srcdoc includes no snapshot payload');
  });

  const server = http.createServer((request, response) => {
    if (request.method === 'GET' && request.url === '/') { response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); response.end('<!doctype html><html><head><meta charset="utf-8"><title>Synthetic genended host</title></head><body><main id="host-root">Synthetic host only.</main></body></html>'); }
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
    await page.evaluate(({ snapshot, packet }) => {
      localStorage.setItem('__genEndedHostLocal', 'host-original'); sessionStorage.setItem('__genEndedHostSession', 'host-session-original'); window.__genEndedHostCanary = 'host-genended-canary-original';
      window.__genEndedHostCalls = { eventOn: 0, eventEmit: 0, eventRemoveListener: 0, tavernEventOn: 0, tavernEventEmit: 0, tavernGenerate: 0, tavernVariables: 0, sillyGenerate: 0, bareGenerate: 0, fetch: 0 };
      var calls = window.__genEndedHostCalls;
      window.eventOn = function () { calls.eventOn += 1; return 'HOST_EVENT_ON_SENTINEL'; };
      window.eventEmit = function () { calls.eventEmit += 1; return 'HOST_EVENT_EMIT_SENTINEL'; };
      window.eventRemoveListener = function () { calls.eventRemoveListener += 1; return 'HOST_EVENT_REMOVE_SENTINEL'; };
      window.TavernHelper = {
        eventTypes: { CHAT_CHANGED: 'chat_id_changed' },
        eventSource: { on: function () { calls.tavernEventOn += 1; return 'HOST_TAVERN_EVENT_ON_SENTINEL'; }, emit: function () { calls.tavernEventEmit += 1; return 'HOST_TAVERN_EMIT_SENTINEL'; } },
        eventOn: function () { calls.tavernEventOn += 1; return 'HOST_TAVERN_EVENT_ON_SENTINEL'; },
        eventEmit: function () { calls.tavernEventEmit += 1; return 'HOST_TAVERN_EMIT_SENTINEL'; },
        generate: function () { calls.tavernGenerate += 1; return 'HOST_GENERATE_SENTINEL'; },
        getVariables: function () { calls.tavernVariables += 1; return 'HOST_VARIABLES_SENTINEL'; },
      };
      window.SillyTavern = { eventSource: { on: function () { calls.tavernEventOn += 1; return 'HOST_SILLY_ON_SENTINEL'; } }, generate: function () { calls.sillyGenerate += 1; return 'HOST_SILLY_GENERATE_SENTINEL'; } };
      window.generate = function () { calls.bareGenerate += 1; return 'HOST_BARE_GENERATE_SENTINEL'; };
      window.generateRaw = function () { calls.bareGenerate += 1; return 'HOST_BARE_GENERATE_SENTINEL'; };
      window.fetch = function () { calls.fetch += 1; return 'HOST_FETCH_SENTINEL'; };
      window.__genEndedHostRefs = { eventOn: window.eventOn, eventEmit: window.eventEmit, eventRemoveListener: window.eventRemoveListener, tavern: window.TavernHelper, silly: window.SillyTavern, tavernEventSource: window.TavernHelper.eventSource, generate: window.generate, generateRaw: window.generateRaw, fetch: window.fetch };
      window.__genEndedHostEvidence = { snapshotBefore: JSON.stringify(snapshot), packetBefore: JSON.stringify(packet) };
    }, { snapshot, packet });
    await page.evaluate(installHost, { fnKey: HOST_FN, stateKey: HOST_KEY });
    const outgoing = lifecycleMessages(nonce);
    armed = true;
    const result = await page.evaluate(({ fnKey, cfg }) => window[fnKey](cfg), { fnKey: HOST_FN, cfg: { nonce, srcdoc, snapshot, packet, timeoutMs: 9000, observeMs: 3600, lifecycleDelayMs: 300, lifecycleMessages: outgoing.map((entry) => entry.message) } });
    armed = false;
    const evidence = await page.evaluate((key) => window[key], HOST_EVIDENCE);
    const frameHandle = await page.locator('[data-testid="card-stage-genended-probe"]').elementHandle();
    const frame = await frameHandle.contentFrame();
    const p = await frame.evaluate(() => window.__genEndedProbe);
    const hostAfterMain = await page.evaluate(() => ({
      canary: window.__genEndedHostCanary, calls: window.__genEndedHostCalls,
      eventOnSame: window.eventOn === window.__genEndedHostRefs.eventOn, eventEmitSame: window.eventEmit === window.__genEndedHostRefs.eventEmit, eventRemoveSame: window.eventRemoveListener === window.__genEndedHostRefs.eventRemoveListener,
      tavernSame: window.TavernHelper === window.__genEndedHostRefs.tavern, sillySame: window.SillyTavern === window.__genEndedHostRefs.silly, tavernSourceSame: window.TavernHelper.eventSource === window.__genEndedHostRefs.tavernEventSource,
      generateSame: window.generate === window.__genEndedHostRefs.generate, generateRawSame: window.generateRaw === window.__genEndedHostRefs.generateRaw, fetchSame: window.fetch === window.__genEndedHostRefs.fetch,
      local: localStorage.getItem('__genEndedHostLocal'), localKeys: localStorage.length, session: sessionStorage.getItem('__genEndedHostSession'), sessionKeys: sessionStorage.length, children: document.body.children.length,
    }));
    const last = result.telemetry.at(-1);
    const END_ON = 'eventOn generation_ended'; const END_ONCE = 'TavernHelper.eventSource.on generation_ended'; const AFTER = 'TavernHelper.eventSource.on generation_after_commands';
    const expectedCalls = [
      { via: END_ON, argCount: 0, args: [] }, { via: END_ONCE, argCount: 0, args: [] },
      { via: END_ON, argCount: 0, args: [] }, { via: END_ONCE, argCount: 0, args: [] },
      { via: END_ON, argCount: 4, args: ['SYNTHETIC_END_TOKEN', 42, true, null] }, { via: END_ONCE, argCount: 4, args: ['SYNTHETIC_END_TOKEN', 42, true, null] },
      { via: END_ON, argCount: 1, args: ['SYNTHETIC_THROW'] },
      { via: END_ON, argCount: 1, args: ['SYNTHETIC_REJECT'] }, { via: END_ONCE, argCount: 1, args: ['SYNTHETIC_REJECT'] },
      { via: AFTER, argCount: 0, args: [] },
      { via: AFTER, argCount: 3, args: ['SYNTHETIC_AFTER_TYPE', 7, false] },
    ];

    await step('frame: generation_ended and generation_after_commands reach only their listeners with bounded primitive args', async () => {
      assert.ok(p, 'probe result present'); assert.equal(p.ready, true); assert.equal(result.state, 'complete');
      assert.equal(result.hostEventsPosted, outgoing.length, 'every synthetic host message was posted'); assert.equal(outgoing.length, 24);
      assert.deepEqual(p.calls, expectedCalls, 'invalid auth/name/args produced no callbacks; allowed events were delivered unchanged; a throwing listener stopped later ended listeners only');
      assert.equal(p.calls.some((call) => call.args.some((arg) => typeof arg === 'object' && arg !== null)), false, 'no object argument reached a listener');
      assert.deepEqual(result.ack.counts, { received: 1, executed: 1, failed: 0 }); assert.deepEqual(result.ack.errors, []);
      assert.equal(result.ack.type, CARD_STAGE_FACADE_ACK_TYPE); assert.equal(result.ack.marker, CARD_STAGE_FACADE_MARKER);
    });

    await step('telemetry: hostEdits counts seven accepted deliveries; bus reports generation emits only', async () => {
      assert.equal(result.telemetryMessages, 4); assert.equal(result.telemetry.length, 4); assert.ok(last); assert.equal(last.type, CARD_STAGE_FACADE_TELEMETRY_TYPE); assert.equal(last.final, true); assert.equal(last.nonce, nonce);
      assert.deepEqual(result.ack.hostEdits, { hostEventsReceived: 0 }, 'ACK precedes post-ACK lifecycle dispatch');
      assert.deepEqual(last.hostEdits, { hostEventsReceived: 7 }, 'seventeen invalid deliveries were ignored; seven valid ones were counted');
      for (const sample of result.telemetry) assert.ok(sample.hostEdits.hostEventsReceived <= 7);
      assert.deepEqual(last.hostFacade.apiCalls, { total: 0, rejected: 0, threw: 0, succeeded: 0, returnedMessageCount: 0, calls: [], droppedNames: 0, droppedCalls: 0 });
      assert.equal(last.hostFacade.events.registrations, 3); assert.equal(last.hostFacade.events.emits, 7); assert.equal(last.hostFacade.events.removals, 0); assert.equal(last.hostFacade.events.activeListeners, 3);
      assert.deepEqual(last.hostFacade.events.names, [
        { name: 'generation_ended', on: 2, once: 0, emit: 5, removed: 0, active: 2 },
        { name: 'generation_after_commands', on: 1, once: 0, emit: 2, removed: 0, active: 1 },
      ]);
      assert.deepEqual(last.hostFacade.events.unknownConstants, []); assert.equal(last.hostFacade.events.droppedNames, 0); assert.equal(last.hostFacade.events.droppedCalls, 0); assert.equal(last.hostFacade.events.droppedUnknownConstants, 0);
    });

    await step('telemetry: generation_ended listener sync throw and unhandled rejection are captured by category/name only', async () => {
      assert.equal(last.errors.windowErrors, 1, 'exactly one synchronous callback exception'); assert.equal(last.errors.unhandledRejections, 1, 'exactly one unhandled rejection'); assert.equal(last.errors.unrecorded, 0);
      assert.equal(last.errors.entries.length, 2);
      const sync = last.errors.entries.find((entry) => entry.kind === 'error'); const asyncEntry = last.errors.entries.find((entry) => entry.kind === 'unhandledrejection');
      assert.ok(sync, 'sync error entry present'); assert.ok(asyncEntry, 'rejection entry present');
      assert.equal(sync.code, 'type-error'); assert.equal(sync.name, 'TypeError'); assert.equal(sync.count, 1); assert.equal(typeof sync.line, 'number'); assert.equal(typeof sync.column, 'number');
      assert.equal(asyncEntry.code, 'error'); assert.equal(asyncEntry.name, 'Error'); assert.equal(asyncEntry.count, 1); assert.equal(asyncEntry.line, null); assert.equal(asyncEntry.column, null);
      for (const entry of last.errors.entries) for (const forbidden of ['message', 'stack', 'reason']) assert.equal(forbidden in entry, false, 'raw error field leaked: ' + forbidden);
    });

    await step('privacy: diagnostics retain no argument values, event payloads or raw error messages', async () => {
      const diagnostics = JSON.stringify({ ack: result.ack, telemetry: result.telemetry, events: result.events, hostEventsPosted: result.hostEventsPosted });
      const forbidden = ['SYNTHETIC_WRONG_NONCE', 'SYNTHETIC_MISSING_NONCE', 'SYNTHETIC_UNAPPROVED_EVENT', 'SYNTHETIC_API_EVENT', 'SYNTHETIC_OBJECT_ARG', 'SYNTHETIC_NESTED_ARG', 'SYNTHETIC_NOT_ARRAY', 'SYNTHETIC_TOO_MANY', 'SYNTHETIC_OVERLONG', 'SYNTHETIC_AFTER_OBJECT', 'SYNTHETIC_END_TOKEN', 'SYNTHETIC_THROW', 'SYNTHETIC_REJECT', 'SYNTHETIC_AFTER_TYPE', 'synthetic generation_ended callback failure', 'synthetic generation_ended async failure', 'HOST_GENERATE_SENTINEL', 'HOST_VARIABLES_SENTINEL'];
      for (const secret of forbidden) assert.equal(diagnostics.includes(secret), false, 'diagnostics leaked ' + secret);
      for (const entry of outgoing) for (const [key, value] of Object.entries(entry.message)) {
        if (key === 'args' || key === 'event') continue;
        assert.equal(typeof value, 'string', 'message scalar is safe ' + entry.label);
      }
    });

    await step('host isolation: parent globals/storage/snapshot/packet untouched, no parent host API calls, no dialogs or network', async () => {
      assert.deepEqual(JSON.parse(evidence.snapshotBefore), snapshot, 'parent snapshot serialization unchanged before postMessage'); assert.deepEqual(JSON.parse(evidence.packetBefore), packet, 'parent packet unchanged');
      assert.equal(hostAfterMain.canary, 'host-genended-canary-original');
      assert.deepEqual(hostAfterMain.calls, { eventOn: 0, eventEmit: 0, eventRemoveListener: 0, tavernEventOn: 0, tavernEventEmit: 0, tavernGenerate: 0, tavernVariables: 0, sillyGenerate: 0, bareGenerate: 0, fetch: 0 }, 'parent helper canaries were never invoked');
      for (const key of ['eventOnSame', 'eventEmitSame', 'eventRemoveSame', 'tavernSame', 'sillySame', 'tavernSourceSame', 'generateSame', 'generateRawSame', 'fetchSame']) assert.equal(hostAfterMain[key], true, 'parent global replaced: ' + key);
      assert.equal(hostAfterMain.local, 'host-original'); assert.equal(hostAfterMain.localKeys, 1); assert.equal(hostAfterMain.session, 'host-session-original'); assert.equal(hostAfterMain.sessionKeys, 1); assert.equal(hostAfterMain.children, 2);
      assert.deepEqual(requests, [], 'no HTTP request during lifecycle delivery'); assert.deepEqual(dialogs, [], 'no dialogs');
      assert.equal(await page.locator('[data-testid="card-stage-genended-probe"]').getAttribute('sandbox'), 'allow-scripts');
      const frameGlobals = await frame.evaluate(() => ({ ownTavern: typeof window.TavernHelper, hostCanary: typeof window.__genEndedHostCanary, hostCalls: typeof window.__genEndedHostCalls, nativeGenerate: typeof window.generate }));
      assert.deepEqual(frameGlobals, { ownTavern: 'undefined', hostCanary: 'undefined', hostCalls: 'undefined', nativeGenerate: 'undefined' }, 'frame native globals stay unprovisioned and parent canaries remain invisible');
    });
    assert.deepEqual(requests, []);
  } finally {
    try { await browser?.close(); } catch { /* ignore */ }
    await new Promise((resolve) => server.close(resolve));
  }
}

try { await main(); }
catch (error) { failures.push('harness: ' + (error?.stack || error)); console.error(error); }
const passed = results.filter((result) => result.ok).length;
console.log(`\nCard Stage generation-ended facade synthetic E2E: ${passed}/${results.length} steps passed.`);
if (failures.length) { console.error('Failures:\n' + failures.join('\n')); process.exitCode = 1; }
