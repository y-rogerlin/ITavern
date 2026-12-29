#!/usr/bin/env node
/**
 * Synthetic-only proof for bounded, value-free property-read tracing on the Card Stage facade.
 * Throwaway localhost page and opaque frames only: no backend, real card or product UI.
 * The fake probe reads known, missing and sensitive-named properties, then exercises both caps.
 */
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
  CARD_STAGE_FACADE_ACK_TYPE, buildCardStageFacadePacket, buildCardStageFacadeSrcdoc,
} = await import('../src/utils/cardStageFacadeDocument.ts');
const {
  sanitizePropertyReadStats, sanitizePropertyReads, sanitizeTelemetry,
} = await import('./real-card-facade-gap-probe.mjs');

const EDGE = [process.env.BROWSER_PATH, 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].filter(Boolean).find((p) => fs.existsSync(p));
const VALUE_SECRET = 'SYNTHETIC_TRACE_VALUE_DO_NOT_PERSIST';
const SOURCE_MARKER = 'SYNTHETIC_READTRACE_PROBE_NOT_A_CARD_SCRIPT';
const HOST_FN = '__cardStageReadTraceMount';
const HOST_KEY = '__cardStageReadTraceState';
const results = [];
const failures = [];
async function step(name, fn) {
  try { await fn(); results.push({ name, ok: true }); console.log('  PASS ' + name); }
  catch (error) { results.push({ name, ok: false }); failures.push(name + ': ' + (error?.message || error)); console.log('  FAIL ' + name + '\n    ' + String(error?.stack || error).split('\n').slice(0, 7).join('\n    ')); }
}

const TRACE_PROBE = [
  `/* ${SOURCE_MARKER}: harmless synthetic property-read probe. */`,
  `(function () {`,
  `  var secretValue = '${VALUE_SECRET}';`,
  `  var p = window.__traceAssignedOnly = { ran: true, echoLength: 0 };`,
  `  var helperObject = window.TavernHelper;`,
  `  var helperObjectAgain = window.TavernHelper;`,
  `  var missingWindow = window.__traceMissingWindow;`,
  `  if (window.__traceMissingWindow) window.__traceNeverTaken = true;`,
  `  var helperFunction = TavernHelper.getChatMessages;`,
  `  var helperFutureFunction = TavernHelper.futureUnknownTrace;`,
  `  var helperThen = TavernHelper.then;`,
  `  var sillyThen = SillyTavern.then;`,
  `  var sillyExtension = SillyTavern.extensionSettings;`,
  `  var constants = TavernHelper.eventTypes;`,
  `  var knownConstant = constants.CHAT_CHANGED;`,
  `  var unknownConstant = constants.FUTURE_TRACE_EVENT;`,
  `  var windowFunction = window.setTimeout;`,
  `  var windowBoolean = window.closed;`,
  `  var windowNumber = window.innerWidth;`,
  `  var windowString = window.name;`,
  `  var windowObject = window.document;`,
  `  var documentFunction = document.createElement;`,
  `  var missingDocument = document.__traceMissingDocument;`,
  `  window.traceCanaryValue = secretValue;`,
  `  var echoedCanary = window.traceCanaryValue;`,
  `  var sillyObject = window.SillyTavern;`,
  `  void window['not-an-identifier'];`,
  `  void window[Symbol.toStringTag];`,
  `  void window.authToken; void window.secretSauce; void window.password; void window.cookie; void window.headerName; void window.apiKey;`,
  `  void TavernHelper.getRequestHeaders; void TavernHelper.userToken;`,
  `  void SillyTavern.getRequestHeaders; void SillyTavern.authCookie;`,
  `  p.echoLength = echoedCanary.length;`,
  `})();`,
].join('\n');

const CAP_PROBE = [
  '/* synthetic property-read caps probe */',
  '(function () {',
  '  for (var i = 0; i < 230; i += 1) window["__traceCapName" + i] = i;',
  '  for (var j = 0; j < 230; j += 1) { void window["__traceCapName" + j]; }',
  '  for (var k = 0; k < 6000; k += 1) { void window.__traceCapName0; }',
  '})();',
].join('\n');

function installHost({ fnKey, stateKey }) {
  window[fnKey] = function mount(config) {
    try { if (window[stateKey] && typeof window[stateKey].destroy === 'function') window[stateKey].destroy(); } catch (ignored) {}
    return new Promise(function (resolve) {
      var iframe = document.createElement('iframe');
      iframe.setAttribute('data-testid', 'card-stage-readtrace-probe');
      iframe.setAttribute('data-stage-facade', 'experiment');
      iframe.setAttribute('sandbox', 'allow-scripts');
      iframe.setAttribute('title', 'Synthetic property-read trace diagnostic');
      iframe.style.cssText = 'position:fixed;right:16px;bottom:16px;width:520px;height:360px;border:2px solid #e7a56b;z-index:2147483647;';
      var events = [];
      var telemetry = [];
      var telemetryMessages = 0;
      var state = 'mounting';
      var ack = null;
      var settled = false;
      var snapshotSent = false;
      var executionSent = false;
      var timer = null;
      var mountedAt = performance.now();
      function result() { return { state: state, ack: ack, telemetry: telemetry.slice(), telemetryMessages: telemetryMessages, events: events.slice(), elapsedMs: Math.round(performance.now() - mountedAt) }; }
      function destroy() {
        window.removeEventListener('message', onMessage);
        if (timer !== null) { clearTimeout(timer); timer = null; }
        if (iframe.parentNode) iframe.remove();
        if (window[stateKey] && window[stateKey].destroy === destroy) window[stateKey] = null;
      }
      function finish() { if (settled) return; settled = true; if (timer !== null) { clearTimeout(timer); timer = null; } resolve(result()); }
      function post(message) { if (iframe.contentWindow) iframe.contentWindow.postMessage(message, '*'); }
      function onMessage(event) {
        if (!iframe.contentWindow || event.source !== iframe.contentWindow) return;
        var data = event.data;
        if (!data || typeof data !== 'object') return;
        if (data.nonce !== config.nonce) return;
        var type = typeof data.type === 'string' ? data.type.slice(0, 80) : '';
        events.push(type);
        if (type === 'itavern-stage-ready' && !snapshotSent) {
          snapshotSent = true;
          post({ type: 'itavern-stage-snapshot', nonce: config.nonce, snapshot: config.snapshot });
        } else if (type === 'itavern-stage-rendered' && !executionSent) {
          executionSent = true;
          post(config.packet);
        } else if (type === 'itavern-stage-facade-result' && ack === null && !settled) {
          ack = data; state = 'observing';
          if (timer !== null) { clearTimeout(timer); timer = null; }
          timer = setTimeout(function () { if (settled) return; timer = null; state = 'complete'; finish(); }, config.observeMs || 3800);
        } else if (type === 'itavern-stage-telemetry') {
          if (telemetryMessages < 100) telemetryMessages += 1;
          if (telemetry.length < 8) telemetry.push(data);
        }
      }
      window.addEventListener('message', onMessage);
      window[stateKey] = { destroy: destroy };
      timer = setTimeout(function () { if (settled) return; settled = true; timer = null; state = 'timeout'; var output = result(); destroy(); resolve(output); }, config.timeoutMs || 9000);
      iframe.setAttribute('srcdoc', config.srcdoc);
      document.body.appendChild(iframe);
    });
  };
}

function mountConfig(nonce, snapshot, scripts) {
  return { nonce, snapshot, srcdoc: buildCardStageFacadeSrcdoc(nonce, snapshot, scripts), packet: buildCardStageFacadePacket(nonce, scripts), timeoutMs: 9000, observeMs: 3800 };
}
const readOf = (reads, label, name) => reads.find((entry) => entry.label === label && entry.name === name);

async function main() {
  assert.ok(EDGE, 'No Edge executable; set BROWSER_PATH');
  const nonce = randomBytes(32).toString('hex');
  const snapshot = { kind: 'card-stage.snapshot', readOnly: true, protocolVersion: '1', character: { name: 'Synthetic readtrace character' }, persona: {}, chat: { title: 'Synthetic', messages: [{ role: 'user', content: 'Synthetic inert readtrace message.' }] }, variables: { chat: {} }, lorebook: { books: [], totalEntries: 0, returnedEntries: 0 } };
  const mainScripts = [{ id: 'readtrace', name: 'SyntheticReadTrace', source: TRACE_PROBE }];
  const capScripts = [{ id: 'readtrace-caps', name: 'SyntheticReadTraceCaps', source: CAP_PROBE }];
  let mainSrcdoc = '';
  await step('static: bootstrap is deterministic and embeds no probe source, marker or canary value', async () => {
    mainSrcdoc = buildCardStageFacadeSrcdoc(nonce, snapshot, mainScripts);
    assert.equal(mainSrcdoc, buildCardStageFacadeSrcdoc(nonce, snapshot, mainScripts));
    for (const forbidden of [SOURCE_MARKER, VALUE_SECRET, '__traceAssignedOnly', '__traceMissingWindow']) assert.ok(!mainSrcdoc.includes(forbidden), 'srcdoc leaked ' + forbidden);
  });

  await step('sanitizer: allowlists labels, names and kinds; rejects sensitive names, bad sums and excess cardinality', async () => {
    const kinds = { undefined: 0, function: 2, object: 1, string: 0, number: 0, boolean: 0, other: 0 };
    const valid = { name: 'getVariables', label: 'TavernHelper', count: 3, kinds };
    assert.deepEqual(sanitizePropertyReads([valid]), [valid]);
    for (const bad of [
      { ...valid, name: 'bad-name' }, { ...valid, name: 'a'.repeat(65) }, { ...valid, label: 'other' },
      { ...valid, name: 'authToken' }, { ...valid, name: 'apiKey' }, { ...valid, name: 'getRequestHeaders' }, { ...valid, name: 'secretSauce' },
      { ...valid, count: 2 }, { ...valid, count: 5001 }, { ...valid, kinds: { ...kinds, function: 1, extra: 1 } }, { ...valid, kinds: null },
    ]) assert.deepEqual(sanitizePropertyReads([bad]), [], 'accepted ' + JSON.stringify(bad.name || bad.kinds));
    assert.deepEqual(sanitizePropertyReads([valid, valid]), [valid], 'duplicate label/name collapsed');
    const many = Array.from({ length: 230 }, (_, index) => ({ ...valid, name: 'name' + index }));
    const capped = sanitizePropertyReads(many);
    assert.equal(capped.length, 200);
    assert.deepEqual(capped.map((entry) => entry.name), Array.from({ length: 200 }, (_, index) => 'name' + index).sort());
    const unsorted = sanitizePropertyReads([{ ...valid, label: 'window', name: 'zeta' }, { ...valid, label: 'TavernHelper', name: 'beta' }, { ...valid, label: 'TavernHelper', name: 'alpha' }]);
    assert.deepEqual(unsorted.map((entry) => entry.label + '.' + entry.name), ['TavernHelper.alpha', 'TavernHelper.beta', 'window.zeta']);
    const stats = sanitizePropertyReadStats({ total: 9, recorded: 3, missing: 1, droppedNames: 2, droppedReads: 4, excludedReads: 5, trackingCapped: true }, [valid]);
    assert.deepEqual(stats, { total: 9, recorded: 3, missing: 1, unique: 1, droppedNames: 2, droppedReads: 4, excludedReads: 5, trackingCapped: true });
    assert.deepEqual(sanitizePropertyReadStats({ total: 1, recorded: 8, missing: 99, droppedNames: 0, droppedReads: 0, excludedReads: 0 }, [valid]), { total: 3, recorded: 3, missing: 0, unique: 1, droppedNames: 0, droppedReads: 0, excludedReads: 0, trackingCapped: false });
  });

  const server = http.createServer((request, response) => {
    if (request.method === 'GET' && request.url === '/') {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      response.end('<!doctype html><html><head><meta charset="utf-8"><title>Synthetic readtrace host</title></head><body><main id="host-root">Synthetic host only.</main></body></html>');
    } else { response.writeHead(404); response.end(); }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const base = 'http://127.0.0.1:' + server.address().port;
  let browser = null;
  try {
    browser = await chromium.launch({ headless: true, executablePath: EDGE, args: ['--disable-gpu', '--disable-background-networking'] });
    const context = await browser.newContext({ viewport: { width: 1200, height: 800 }, deviceScaleFactor: 1 });
    const external = [];
    await context.route('**/*', async (route) => {
      const url = route.request().url(); let parsed;
      try { parsed = new URL(url); } catch { try { await route.abort(); } catch { /* closed */ } return; }
      if (parsed.origin === new URL(base).origin) { try { await route.continue(); } catch { /* closed */ } return; }
      external.push(parsed.hostname);
      try { await route.abort('blockedbyclient'); } catch { /* closed */ }
    });
    const page = await context.newPage(); page.setDefaultTimeout(15000);
    page.on('dialog', (dialog) => { dialog.dismiss().catch(() => {}); });
    await page.goto(base + '/', { waitUntil: 'domcontentloaded' });
    await page.evaluate(installHost, { fnKey: HOST_FN, stateKey: HOST_KEY });
    const mount = (config) => page.evaluate(({ fnKey, cfg }) => window[fnKey](cfg), { fnKey: HOST_FN, cfg: config });
    const first = await mount(mountConfig(nonce, snapshot, mainScripts));
    const firstLast = first.telemetry.at(-1);

    await step('window and document: allowlisted names count value kinds; missing reads and truthy checks share the get trap', async () => {
      assert.equal(first.state, 'complete'); assert.ok(first.ack);
      assert.equal(first.ack.type, CARD_STAGE_FACADE_ACK_TYPE); assert.deepEqual(first.ack.errors, []);
      assert.equal(first.telemetryMessages, 4);
      const reads = firstLast.propertyReads;
      const expected = [
        ['window', 'TavernHelper', 2, { object: 2 }], ['window', '__traceMissingWindow', 2, { undefined: 2 }],
        ['window', 'setTimeout', 1, { function: 1 }], ['window', 'closed', 1, { boolean: 1 }],
        ['window', 'innerWidth', 1, { number: 1 }], ['window', 'name', 1, { string: 1 }],
        ['window', 'document', 1, { object: 1 }], ['window', 'traceCanaryValue', 1, { string: 1 }],
        ['window', 'SillyTavern', 1, { object: 1 }],
        ['document', 'createElement', 1, { function: 1 }], ['document', '__traceMissingDocument', 1, { undefined: 1 }],
      ];
      for (const [label, name, count, kinds] of expected) {
        const entry = readOf(reads, label, name);
        assert.ok(entry, label + '.' + name + ' tracked');
        assert.equal(entry.count, count, label + '.' + name + ' count');
        for (const [kind, value] of Object.entries(kinds)) assert.equal(entry.kinds[kind], value, label + '.' + name + ' kind ' + kind);
      }
      assert.equal(readOf(reads, 'window', '__traceAssignedOnly'), undefined, 'assignment-only property is not logged as a read');
      assert.equal(readOf(reads, 'window', 'not-an-identifier'), undefined);
      assert.equal(readOf(reads, 'eventTypes', 'toString'), undefined, 'symbol property not logged');
      for (let i = 1; i < reads.length; i += 1) {
        const previous = reads[i - 1]; const current = reads[i];
        assert.ok(previous.label < current.label || (previous.label === current.label && previous.name < current.name), 'sorted label/name');
      }
      assert.equal(reads.filter((entry) => entry.name === '__traceNeverTaken').length, 0, 'untaken branch not recorded');
    });

    await step('helpers: TavernHelper/SillyTavern and nested eventTypes objects report function/object/string/undefined kinds', async () => {
      const reads = firstLast.propertyReads;
      for (const [label, name, count, kind] of [
        ['TavernHelper', 'getChatMessages', 1, 'function'], ['TavernHelper', 'futureUnknownTrace', 1, 'function'],
        ['TavernHelper', 'then', 1, 'undefined'], ['TavernHelper', 'eventTypes', 1, 'object'],
        ['SillyTavern', 'then', 1, 'undefined'], ['SillyTavern', 'extensionSettings', 1, 'undefined'],
        ['eventTypes', 'CHAT_CHANGED', 1, 'string'], ['eventTypes', 'FUTURE_TRACE_EVENT', 1, 'string'],
      ]) {
        const entry = readOf(reads, label, name);
        assert.ok(entry, label + '.' + name + ' tracked');
        assert.equal(entry.count, count, label + '.' + name); assert.equal(entry.kinds[kind], count, label + '.' + name + ' kind ' + kind);
      }
      assert.deepEqual(firstLast.hostFacade.events.unknownConstants, [{ name: 'FUTURE_TRACE_EVENT', count: 1 }]);
      assert.equal(firstLast.hostFacade.apiCalls.total, 0, 'property reads are not API calls');
    });

    await step('privacy: sensitive-named reads are excluded, values are never retained, and totals reconcile', async () => {
      const reads = firstLast.propertyReads;
      for (const name of ['authToken', 'secretSauce', 'password', 'cookie', 'headerName', 'apiKey', 'getRequestHeaders', 'userToken', 'authCookie']) {
        assert.equal(reads.some((entry) => entry.name.toLowerCase() === name.toLowerCase()), false, 'sensitive name recorded: ' + name);
      }
      const serialized = JSON.stringify(first.telemetry);
      assert.equal(serialized.includes(VALUE_SECRET), false, 'canary value leaked into telemetry');
      assert.equal(serialized.includes(SOURCE_MARKER), false, 'probe source text leaked into telemetry');
      const stats = firstLast.propertyReadStats;
      const entryCount = reads.reduce((sum, entry) => sum + entry.count, 0);
      const missing = reads.reduce((sum, entry) => sum + entry.kinds.undefined, 0);
      assert.equal(stats.total, 21); assert.equal(stats.recorded, 21); assert.equal(stats.unique, reads.length); assert.equal(entryCount, stats.recorded);
      assert.equal(stats.missing, missing); assert.equal(missing, 6);
      assert.equal(stats.droppedNames, 0); assert.equal(stats.droppedReads, 0); assert.equal(stats.trackingCapped, false);
      assert.equal(stats.excludedReads, 10); assert.equal(reads.some((entry) => entry.name === 'toStringTag'), false);
      for (const entry of reads) assert.equal(Object.values(entry.kinds).reduce((sum, value) => sum + value, 0), entry.count, entry.label + '.' + entry.name + ' kinds sum');
      const clean = sanitizeTelemetry(firstLast, nonce);
      assert.ok(clean, 'sanitized telemetry accepted');
      assert.deepEqual(clean.propertyReads, reads);
      assert.deepEqual(clean.propertyReadStats, stats);
      const rawAck = JSON.stringify(first.ack); assert.equal(rawAck.includes(VALUE_SECRET), false); assert.equal(rawAck.includes('__traceAssignedOnly'), false, 'ack never carries read names');
    });

    await step('caps: 200 unique names and 5000 recorded reads bound telemetry while totals keep counting dropped reads', async () => {
      const nonceTwo = randomBytes(32).toString('hex');
      const second = await mount(mountConfig(nonceTwo, snapshot, capScripts));
      assert.equal(second.state, 'complete'); assert.ok(second.ack); assert.deepEqual(second.ack.errors, []);
      const last = second.telemetry.at(-1);
      const stats = last.propertyReadStats;
      assert.equal(last.propertyReads.length, 200); assert.equal(stats.unique, 200);
      assert.equal(stats.recorded, 5000); assert.equal(stats.total, 6230); assert.equal(stats.droppedNames, 30); assert.equal(stats.droppedReads, 1200);
      assert.equal(stats.missing, 0); assert.equal(stats.excludedReads, 0); assert.equal(stats.trackingCapped, true);
      assert.equal(last.propertyReads.reduce((sum, entry) => sum + entry.count, 0), 5000);
      assert.equal(readOf(last.propertyReads, 'window', '__traceCapName0').count, 4801);
      assert.equal(readOf(last.propertyReads, 'window', '__traceCapName199').count, 1);
      assert.equal(readOf(last.propertyReads, 'window', '__traceCapName200'), undefined);
      const clean = sanitizeTelemetry(last, nonceTwo);
      assert.ok(clean); assert.equal(clean.propertyReads.length, 200); assert.deepEqual(clean.propertyReadStats, stats);
    });

    await step('host isolation: frames stay sandboxed, host DOM/canaries are untouched and no external request escapes', async () => {
      const host = await page.evaluate(() => ({
        canary: window.__traceAssignedOnly, bodyChildren: document.body.children.length,
        nodes: document.querySelectorAll('[data-testid="card-stage-readtrace-probe"]').length,
        sandbox: document.querySelector('[data-testid="card-stage-readtrace-probe"]').getAttribute('sandbox'),
      }));
      assert.equal(host.canary, undefined); assert.equal(host.bodyChildren, 2); assert.equal(host.nodes, 1); assert.equal(host.sandbox, 'allow-scripts');
      assert.deepEqual(external, []);
      if (firstLast) console.log('  Evidence: propertyReadStats=' + JSON.stringify(firstLast.propertyReadStats) + ' missing=' + JSON.stringify(firstLast.propertyReads.filter((entry) => entry.kinds.undefined > 0).map((entry) => entry.label + '.' + entry.name + ' x' + entry.kinds.undefined)));
    });
  } finally {
    try { await browser?.close(); } catch { /* ignore */ }
    await new Promise((resolve) => server.close(resolve));
  }
}

try { await main(); }
catch (error) { failures.push('harness: ' + (error?.stack || error)); console.error(error); }
const passed = results.filter((result) => result.ok).length;
console.log(`\nCard Stage facade property-read tracing synthetic E2E: ${passed}/${results.length} steps passed.`);
if (failures.length) { console.error('Failures:\n' + failures.join('\n')); process.exitCode = 1; }
