#!/usr/bin/env node
/**
 * Synthetic-only Edge proof for bounded post-ack facade telemetry.
 * A throwaway localhost page mounts an opaque frame; no backend, real card or production UI is used.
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
  CARD_STAGE_FACADE_ACK_TYPE, CARD_STAGE_FACADE_MARKER, CARD_STAGE_FACADE_TELEMETRY_TYPE,
  CARD_STAGE_FACADE_TELEMETRY_DELAYS_MS, buildCardStageFacadePacket, buildCardStageFacadeSrcdoc,
} = await import('../src/utils/cardStageFacadeDocument.ts');

const EDGE = [process.env.BROWSER_PATH, 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].filter(Boolean).find((p) => fs.existsSync(p));
const SOURCE_MARKER = 'SYNTHETIC_ASYNC_TELEMETRY_PROBE_SOURCE_NOT_A_CARD_SCRIPT';
const HOST_FN = '__cardStageAsyncTelemetryMount';
const HOST_KEY = '__cardStageAsyncTelemetryState';
const SECRETS = ['SYNTHETIC_SECRET_TIMER_MESSAGE', 'SYNTHETIC_SECRET_PROMISE_MESSAGE', 'SYNTHETIC_SECRET_SECURITY_MESSAGE', 'SYNTHETIC_SECRET_TYPE_MESSAGE', 'SYNTHETIC_SECRET_STRING_REJECTION', 'SYNTHETIC_SECRET_READY_MESSAGE'];
const results = [];
const failures = [];
async function step(name, fn) {
  try { await fn(); results.push({ name, ok: true }); console.log('  PASS ' + name); }
  catch (error) { results.push({ name, ok: false }); failures.push(name + ': ' + (error?.message || error)); console.log('  FAIL ' + name + '\n    ' + String(error?.stack || error).split('\n').slice(0, 6).join('\n    ')); }
}

const ASYNC_PROBE = [
  `/* ${SOURCE_MARKER}: harmless synthetic async telemetry probe. */`,
  `(function () {`,
  `  var probe = window.__asyncProbe = { timerRan: false, readyRan: false, ticks: 0, cancelledRan: false, longRan: false };`,
  `  var host = document.createElement('div');`,
  `  host.id = 'synthetic-async-host';`,
  `  document.getElementById('stage').appendChild(host);`,
  `  window.setTimeout(function () {`,
  `    probe.timerRan = true;`,
  `    var node = document.createElement('section');`,
  `    node.id = 'synthetic-async-timer-node';`,
  `    node.textContent = 'Synthetic async timer DOM';`,
  `    host.appendChild(node);`,
  `    throw new TypeError('SYNTHETIC_SECRET_TIMER_MESSAGE');`,
  `  }, 30);`,
  `  var interval = window.setInterval(function () {`,
  `    probe.ticks += 1;`,
  `    if (probe.ticks >= 2) window.clearInterval(interval);`,
  `  }, 60);`,
  `  var cancelled = window.setTimeout(function () { probe.cancelledRan = true; }, 15000);`,
  `  window.clearTimeout(cancelled);`,
  `  window.setTimeout(function () { probe.longRan = true; }, 60000);`,
  `  Promise.reject(new ReferenceError('ProbeMissingAsyncApi is not defined'));`,
  `  Promise.reject(new Error('SYNTHETIC_SECRET_PROMISE_MESSAGE'));`,
  `  Promise.reject(new DOMException('SYNTHETIC_SECRET_SECURITY_MESSAGE', 'SecurityError'));`,
  `  Promise.reject(new TypeError('SYNTHETIC_SECRET_TYPE_MESSAGE'));`,
  `  Promise.reject('SYNTHETIC_SECRET_STRING_REJECTION');`,
  `  $(function () {`,
  `    probe.readyRan = true;`,
  `    var node = document.createElement('p');`,
  `    node.id = 'synthetic-async-ready-node';`,
  `    node.textContent = 'Synthetic async ready DOM';`,
  `    host.appendChild(node);`,
  `    throw new RangeError('SYNTHETIC_SECRET_READY_MESSAGE');`,
  `  });`,
  `})();`,
].join('\n');

function installHost({ fnKey, stateKey }) {
  window[fnKey] = function mount(config) {
    try { if (window[stateKey] && typeof window[stateKey].destroy === 'function') window[stateKey].destroy(); } catch (ignored) {}
    return new Promise(function (resolve) {
      var iframe = document.createElement('iframe');
      iframe.setAttribute('data-testid', 'card-stage-async-telemetry-probe');
      iframe.setAttribute('data-stage-facade', 'experiment');
      iframe.setAttribute('sandbox', 'allow-scripts');
      iframe.setAttribute('title', 'Synthetic async facade telemetry probe');
      iframe.style.cssText = 'position:fixed;right:16px;bottom:16px;width:520px;height:360px;border:2px solid #e7a56b;z-index:2147483647;';
      var events = [];
      var sent = [];
      var telemetry = [];
      var telemetryMessages = 0;
      var state = 'mounting';
      var ack = null;
      var settled = false;
      var snapshotSent = false;
      var executionSent = false;
      var timer = null;
      var mountedAt = performance.now();
      function result() { return { state: state, ack: ack, telemetry: telemetry.slice(), telemetryMessages: telemetryMessages, events: events.slice(), sent: sent.slice(), elapsedMs: Math.round(performance.now() - mountedAt) }; }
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
        var nonceMatches = data.nonce === config.nonce;
        var type = typeof data.type === 'string' ? data.type.slice(0, 80) : '';
        events.push({ type: type, nonceMatches: nonceMatches });
        if (!nonceMatches) return;
        if (type === 'itavern-stage-ready' && !snapshotSent) {
          snapshotSent = true; sent.push('snapshot');
          post({ type: 'itavern-stage-snapshot', nonce: config.nonce, snapshot: config.snapshot });
        } else if (type === 'itavern-stage-rendered' && !executionSent) {
          executionSent = true; sent.push('facade-execution');
          post(config.packet);
        } else if (type === 'itavern-stage-facade-result' && ack === null && !settled) {
          ack = data; state = 'observing';
          if (timer !== null) { clearTimeout(timer); timer = null; }
          timer = setTimeout(function () { if (settled) return; timer = null; state = 'complete'; finish(); }, config.observeMs || 4000);
        } else if (type === 'itavern-stage-telemetry') {
          if (telemetryMessages < 100) telemetryMessages += 1;
          if (telemetry.length < 8) telemetry.push(data);
        }
      }
      window.addEventListener('message', onMessage);
      window[stateKey] = { destroy: destroy };
      timer = setTimeout(function () { if (settled) return; settled = true; timer = null; state = 'timeout'; var output = result(); destroy(); resolve(output); }, config.timeoutMs || 8000);
      iframe.setAttribute('srcdoc', config.srcdoc);
      document.body.appendChild(iframe);
    });
  };
}

async function main() {
  if (!EDGE) throw new Error('No Edge executable; set BROWSER_PATH');
  const nonce = randomBytes(32).toString('hex');
  const snapshot = { kind: 'card-stage.snapshot', readOnly: true, protocolVersion: '1', character: { name: 'Synthetic async telemetry character' }, persona: {}, chat: { title: 'Synthetic', messages: [{ role: 'user', content: 'Synthetic inert async telemetry message.' }] }, variables: { chat: {} }, lorebook: { books: [], totalEntries: 0, returnedEntries: 0 } };
  const scripts = [{ id: 'facade-async', name: 'SyntheticAsyncTelemetry', source: ASYNC_PROBE }];
  let srcdoc; let packet;
  await step('static: telemetry stays a fixed bootstrap capability, never embeds probe source or secrets, and keeps strict CSP', async () => {
    srcdoc = buildCardStageFacadeSrcdoc(nonce, snapshot, scripts);
    packet = buildCardStageFacadePacket(nonce, scripts);
    assert.equal(CARD_STAGE_FACADE_TELEMETRY_TYPE, 'itavern-stage-telemetry');
    assert.deepEqual([...CARD_STAGE_FACADE_TELEMETRY_DELAYS_MS], [100, 500, 1500, 3000]);
    assert.ok(srcdoc.includes("type: 'itavern-stage-telemetry'"), 'bootstrap posts fixed telemetry type');
    for (const directive of ["default-src 'none'", "script-src 'unsafe-inline'", "connect-src 'none'", "object-src 'none'"]) assert.ok(srcdoc.includes(directive), 'missing CSP ' + directive);
    for (const forbidden of [SOURCE_MARKER, '__asyncProbe', 'synthetic-async-host', 'ProbeMissingAsyncApi', ...SECRETS]) assert.ok(!srcdoc.includes(forbidden), 'srcdoc leaked ' + forbidden.slice(0, 48));
    assert.deepEqual(packet.scripts, scripts);
  });

  const server = http.createServer((request, response) => {
    if (request.method === 'GET' && request.url === '/') {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      response.end('<!doctype html><html><head><meta charset="utf-8"><title>Synthetic async telemetry host</title></head><body><main id="host-root">Synthetic telemetry host only.</main></body></html>');
    } else { response.writeHead(404); response.end(); }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const base = 'http://127.0.0.1:' + server.address().port;
  let browser = null;
  try {
    browser = await chromium.launch({ headless: true, executablePath: EDGE, args: ['--disable-gpu', '--disable-background-networking'] });
    const context = await browser.newContext({ viewport: { width: 1200, height: 800 }, deviceScaleFactor: 1 });
    const requests = [];
    context.on('request', (request) => { try { const url = new URL(request.url()); requests.push({ host: url.hostname, url: request.url() }); } catch { /* ignore */ } });
    const page = await context.newPage(); page.setDefaultTimeout(15000);
    await page.goto(base + '/', { waitUntil: 'domcontentloaded' });
    await page.evaluate(() => {
      localStorage.setItem('__asyncHostLocal', 'host-original');
      sessionStorage.setItem('__asyncHostSession', 'host-session-original');
      window.__asyncHostCanary = 'host-canary-original';
    });
    await page.evaluate(installHost, { fnKey: HOST_FN, stateKey: HOST_KEY });
    const result = await page.evaluate(({ fnKey, cfg }) => window[fnKey](cfg), { fnKey: HOST_FN, cfg: { nonce, srcdoc, snapshot, packet, timeoutMs: 8000, observeMs: 3800 } });
    const last = result.telemetry.at(-1);

    await step('handshake: immediate ACK precedes four nonce-bound telemetry summaries; observation stops at the final fixed sample', async () => {
      assert.equal(result.state, 'complete');
      assert.ok(result.ack, 'ack received');
      assert.equal(result.ack.type, CARD_STAGE_FACADE_ACK_TYPE); assert.equal(result.ack.nonce, nonce); assert.equal(result.ack.marker, CARD_STAGE_FACADE_MARKER);
      assert.deepEqual(result.ack.counts, { received: 1, executed: 1, failed: 0 }); assert.deepEqual(result.ack.errors, []);
      assert.ok(Number.isFinite(result.ack.elapsedMs) && result.ack.elapsedMs >= 0 && result.ack.elapsedMs < 3000);
      assert.equal(result.telemetryMessages, 4); assert.equal(result.telemetry.length, 4);
      assert.deepEqual(result.telemetry.map((entry) => entry.sequence), [1, 2, 3, 4]);
      assert.deepEqual(result.telemetry.map((entry) => entry.final), [false, false, false, true]);
      for (const entry of result.telemetry) {
        assert.equal(entry.type, CARD_STAGE_FACADE_TELEMETRY_TYPE); assert.equal(entry.nonce, nonce); assert.equal(entry.protocolVersion, '1'); assert.equal(entry.marker, CARD_STAGE_FACADE_MARKER);
      }
      for (let i = 1; i < result.telemetry.length; i += 1) { assert.ok(result.telemetry[i].elapsedMs > result.telemetry[i - 1].elapsedMs); assert.ok(result.telemetry[i].sinceFinishMs > result.telemetry[i - 1].sinceFinishMs); }
      const types = result.events.map((entry) => entry.type);
      const readyAt = types.indexOf('itavern-stage-ready'); const renderedAt = types.indexOf('itavern-stage-rendered'); const ackAt = types.indexOf('itavern-stage-facade-result'); const telemetryAt = types.indexOf('itavern-stage-telemetry');
      assert.ok(readyAt >= 0 && renderedAt > readyAt && ackAt > renderedAt && telemetryAt > ackAt, 'ack stays immediate: ' + types.join(','));
      assert.ok(result.events.every((entry) => entry.nonceMatches), 'all frame messages match nonce');
    });

    await step('errors: async timer, unhandled rejections and jQuery-ready failures are classified without raw messages, stacks or card text', async () => {
      assert.ok(last, 'final telemetry present');
      assert.ok(last.errors.windowErrors >= 2, 'timer and jQuery-ready errors observed: ' + last.errors.windowErrors);
      assert.ok(last.errors.unhandledRejections >= 5, 'all explicit rejections observed: ' + last.errors.unhandledRejections);
      assert.ok(last.errors.entries.length <= 24); assert.equal(last.errors.unrecorded, 0);
      const find = (kind, code) => last.errors.entries.find((entry) => entry.kind === kind && entry.code === code);
      assert.equal(find('error', 'type-error')?.name, 'TypeError'); assert.equal(find('error', 'range-error')?.name, 'RangeError');
      const missing = find('unhandledrejection', 'reference-missing'); assert.equal(missing?.name, 'ReferenceError'); assert.equal(missing?.symbol, 'ProbeMissingAsyncApi');
      assert.equal(find('unhandledrejection', 'error')?.name, 'Error'); assert.equal(find('unhandledrejection', 'security-error')?.name, 'SecurityError');
      assert.equal(find('unhandledrejection', 'type-error')?.name, 'TypeError'); assert.equal(find('unhandledrejection', 'non-error-rejection')?.name, 'NonError');
      const serialized = JSON.stringify(result.telemetry);
      for (const secret of [...SECRETS, SOURCE_MARKER, 'throw new TypeError', 'Synthetic async timer DOM', 'Synthetic async ready DOM']) assert.ok(!serialized.includes(secret), 'telemetry leaked ' + secret.slice(0, 48));
      for (const entry of last.errors.entries) { assert.equal('message' in entry, false); assert.equal('stack' in entry, false); assert.equal('source' in entry, false); }
    });

    await step('timers and DOM: timers scheduled/fired/cleared/pending and long delays are counted; async DOM growth stays inside the frame', async () => {
      assert.ok(last.timers.scheduled >= 5, 'scheduled ' + last.timers.scheduled); assert.ok(last.timers.fired >= 4, 'fired ' + last.timers.fired);
      assert.ok(last.timers.cleared >= 2, 'cleared ' + last.timers.cleared); assert.ok(last.timers.pending >= 1, 'pending ' + last.timers.pending);
      assert.ok(last.timers.intervalsScheduled >= 1); assert.ok(last.timers.intervalTicks >= 2);
      assert.ok(last.timers.maxDelayMs >= 60000, 'max delay ' + last.timers.maxDelayMs); assert.ok(last.timers.delaysAtLeast1s >= 2); assert.ok(last.timers.delaysAtLeast5s >= 2);
      assert.equal(last.timers.trackingCapped, false);
      assert.equal(last.dom.observed, true); assert.ok(last.dom.baselineElementCount > 0); assert.ok(last.dom.baselineTextLength > 0);
      assert.equal(last.dom.elementDelta, 3, 'one top-level host plus two async nodes'); assert.equal(last.dom.sinceCompleteElementDelta, 2, 'timer and jQuery-ready nodes');
      assert.equal(last.dom.sinceCompleteTextDelta, 50, 'only the two async text payload lengths'); assert.ok(last.dom.mutations > 0); assert.ok(last.dom.addedElements >= 3);
      assert.equal(last.dom.addedTextNodes, 0, 'bootstrap removes its own script nodes without counting them');
      assert.equal(last.globals.TavernHelper, false);
      const observer = await page.locator('[data-testid="card-stage-async-telemetry-probe"]').elementHandle();
      const frame = await observer.contentFrame(); assert.ok(frame);
      const inFrame = await frame.evaluate(() => ({
        probe: window.__asyncProbe, phase: document.documentElement.getAttribute('data-stage-facade-phase'),
        elementCount: document.getElementsByTagName('*').length, textLength: document.documentElement.textContent.length,
        timerNode: document.getElementById('synthetic-async-timer-node')?.textContent || '', readyNode: document.getElementById('synthetic-async-ready-node')?.textContent || '',
      }));
      assert.equal(inFrame.phase, 'complete'); assert.equal(inFrame.probe.timerRan, true); assert.equal(inFrame.probe.readyRan, true); assert.equal(inFrame.probe.ticks, 2);
      assert.equal(inFrame.probe.cancelledRan, false); assert.equal(inFrame.probe.longRan, false, 'long timer remains pending inside the bounded window');
      assert.equal(last.dom.elementCount, inFrame.elementCount); assert.equal(last.dom.textLength, inFrame.textLength);
      assert.equal(inFrame.timerNode, 'Synthetic async timer DOM'); assert.equal(inFrame.readyNode, 'Synthetic async ready DOM');
      assert.equal(last.globals.TavernHelper, false); assert.equal(last.globals.eventOn, false); assert.equal(last.globals.getVariables, false);
      assert.equal(last.jquery.active, true); assert.equal(last.jquery.version, '3.7.1'); assert.equal(last.jquery.ready, true);
    });

    await step('host isolation: parent DOM, storage, globals and network are untouched by async callbacks and telemetry', async () => {
      const host = await page.evaluate(() => ({
        canary: window.__asyncHostCanary, probe: window.__asyncProbe, local: localStorage.getItem('__asyncHostLocal'), localKeys: localStorage.length,
        session: sessionStorage.getItem('__asyncHostSession'), sessionKeys: sessionStorage.length,
        injectedNodes: document.querySelectorAll('[id^="synthetic-async"], [id^="synthetic-facade"]').length,
        children: document.body.children.length, html: document.documentElement.outerHTML,
      }));
      assert.equal(host.canary, 'host-canary-original'); assert.equal(host.probe, undefined);
      assert.equal(host.local, 'host-original'); assert.equal(host.localKeys, 1); assert.equal(host.session, 'host-session-original'); assert.equal(host.sessionKeys, 1);
      assert.equal(host.injectedNodes, 0); assert.equal(host.children, 2, 'main plus one opaque iframe');
      for (const forbidden of [SOURCE_MARKER, '__asyncProbe', 'synthetic-async-host', 'synthetic-async-timer-node', 'synthetic-async-ready-node', ...SECRETS]) assert.ok(!host.html.includes(forbidden), 'host DOM leaked ' + forbidden.slice(0, 48));
      assert.deepEqual(requests.filter((entry) => entry.host !== '127.0.0.1'), [], 'no external browser request escaped');
      assert.equal(await page.locator('[data-testid="card-stage-async-telemetry-probe"]').getAttribute('sandbox'), 'allow-scripts');
    });
    if (last) console.log('  Evidence: telemetry last=' + JSON.stringify({ sequence: last.sequence, elapsedMs: last.elapsedMs, sinceFinishMs: last.sinceFinishMs, errors: last.errors, timers: last.timers, dom: last.dom, globalsPresent: Object.keys(last.globals).filter((name) => last.globals[name]), jquery: last.jquery }));
  } finally {
    try { await browser?.close(); } catch { /* ignore */ }
    await new Promise((resolve) => server.close(resolve));
  }
}

try { await main(); }
catch (error) { failures.push('harness: ' + (error?.stack || error)); console.error(error); }
const passed = results.filter((result) => result.ok).length;
console.log(`\nCard Stage async telemetry synthetic E2E: ${passed}/${results.length} steps passed.`);
if (failures.length) { console.error('Failures:\n' + failures.join('\n')); process.exitCode = 1; }
