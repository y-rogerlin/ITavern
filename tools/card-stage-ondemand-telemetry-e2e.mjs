#!/usr/bin/env node
/**
 * Synthetic-only Edge proof for bounded on-demand facade telemetry.
 * A throwaway localhost page mounts an opaque frame; no backend, real card or production UI is used.
 * Requests carry only the fixed type and the random nonce; no card content or raw arguments are logged.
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
  CARD_STAGE_FACADE_TELEMETRY_TYPE, CARD_STAGE_FACADE_TELEMETRY_REQUEST_TYPE,
  CARD_STAGE_FACADE_TELEMETRY_MAX_REQUESTS, CARD_STAGE_FACADE_TELEMETRY_MAX_SEQUENCE,
  CARD_STAGE_FACADE_TELEMETRY_DELAYS_MS, buildCardStageFacadePacket, buildCardStageFacadeSrcdoc,
} = await import('../src/utils/cardStageFacadeDocument.ts');

const EDGE = [process.env.BROWSER_PATH, 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].filter(Boolean).find((p) => fs.existsSync(p));
const TEST_ID = 'card-stage-ondemand-telemetry-probe';
const FRAME_SELECTOR = 'iframe[data-testid="' + TEST_ID + '"]';
const HOST_FN = '__cardStageOnDemandTelemetryMount';
const HOST_KEY = '__cardStageOnDemandTelemetryState';
const SOURCE_MARKER = 'SYNTHETIC_ONDEMAND_TELEMETRY_SOURCE_NOT_A_CARD_SCRIPT';
const ARG_SECRET = 'SYNTHETIC_ONDEMAND_ARGUMENT_VALUE_DO_NOT_RETAIN';
const REQUEST_SECRET = 'SYNTHETIC_ONDEMAND_REQUEST_EXTRA_DO_NOT_RETAIN';
const BUTTON_TEXT = 'Synthetic on-demand probe button';
const results = [];
const failures = [];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function step(name, fn) {
  try { await fn(); results.push({ name, ok: true }); console.log('  PASS ' + name); }
  catch (error) { results.push({ name, ok: false }); failures.push(name + ': ' + (error?.message || error)); console.log('  FAIL ' + name + '\n    ' + String(error?.stack || error).split('\n').slice(0, 6).join('\n    ')); }
}

const ONDEMAND_PROBE = [
  `/* ${SOURCE_MARKER}: harmless synthetic on-demand telemetry probe. */`,
  `(function () {`,
  `  var probe = window.__onDemandProbe = { clicks: 0 };`,
  `  var button = document.createElement('button');`,
  `  button.id = 'synthetic-ondemand-button';`,
  `  button.type = 'button';`,
  `  button.textContent = ${JSON.stringify(BUTTON_TEXT)};`,
  `  document.getElementById('stage').appendChild(button);`,
  `  button.addEventListener('click', function () {`,
  `    probe.clicks += 1;`,
  `    try { getLastMessageId(); } catch (ignored) {}`,
  `    try { getVariables({ secret: ${JSON.stringify(ARG_SECRET)}, nested: { note: ${JSON.stringify(ARG_SECRET)} } }).catch(function () {}); } catch (ignored) {}`,
  `    try { TavernHelper.replaceVariables(${JSON.stringify(ARG_SECRET)}).catch(function () {}); } catch (ignored) {}`,
  `  });`,
  `})();`,
].join('\n');

function installHost({ fnKey, stateKey, testId }) {
  window[fnKey] = function mount(config) {
    try { if (window[stateKey] && typeof window[stateKey].destroy === 'function') window[stateKey].destroy(); } catch (ignored) {}
    return new Promise(function (resolve) {
      var iframe = document.createElement('iframe');
      iframe.setAttribute('data-testid', testId);
      iframe.setAttribute('data-stage-facade', 'experiment');
      iframe.setAttribute('sandbox', 'allow-scripts');
      iframe.setAttribute('title', 'Synthetic on-demand facade telemetry probe');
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
      function result() { return { state: state, ack: ack, telemetry: telemetry.slice(), telemetryMessages: telemetryMessages, events: events.slice(), sent: sent.slice(), nonce: config.nonce, elapsedMs: Math.round(performance.now() - mountedAt) }; }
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
          if (telemetryMessages < 1000000000) telemetryMessages += 1;
          if (telemetry.length < 64) telemetry.push(data);
        }
      }
      window.addEventListener('message', onMessage);
      window[stateKey] = {
        destroy: destroy,
        get nonce() { return config.nonce; },
        get phase() { return state; },
        get configuredObserveMs() { return config.observeMs; },
        get ackReceived() { return ack !== null; },
        get telemetryCount() { return telemetryMessages; },
        get lastTelemetry() { return telemetry.length ? telemetry[telemetry.length - 1] : null; },
        get outcome() { return result(); },
        finishEarly: function () { if (settled) return; state = 'complete'; finish(); },
      };
      timer = setTimeout(function () { if (settled) return; settled = true; timer = null; state = 'timeout'; var output = result(); destroy(); resolve(output); }, config.timeoutMs || 20000);
      iframe.setAttribute('srcdoc', config.srcdoc);
      document.body.appendChild(iframe);
    });
  };
}

async function readState(page) {
  return await page.evaluate((key) => {
    var state = window[key];
    if (!state || typeof state !== 'object') return null;
    var last = state.lastTelemetry;
    var calls = [];
    if (last && last.hostFacade && last.hostFacade.apiCalls && Array.isArray(last.hostFacade.apiCalls.calls)) {
      for (var i = 0; i < last.hostFacade.apiCalls.calls.length; i += 1) {
        var call = last.hostFacade.apiCalls.calls[i];
        calls.push({ name: call.name, count: call.count, succeeded: call.succeeded, rejected: call.rejected, threw: call.threw });
      }
    }
    return {
      phase: state.phase, observeMs: state.configuredObserveMs, ack: state.ackReceived === true, messages: state.telemetryCount, nonce: state.nonce,
      last: last ? { type: last.type, sequence: last.sequence, final: last.final === true, structureCollected: last.dom && last.dom.structure !== null, calls: calls } : null,
    };
  }, HOST_KEY);
}

async function waitForState(page, predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  let seen = null;
  while (Date.now() < deadline) {
    seen = await readState(page);
    if (seen !== null && predicate(seen)) return seen;
    await sleep(10);
  }
  throw new Error('timeout waiting for ' + label + '; last=' + JSON.stringify(seen));
}

async function postToObservedFrame(page, payload) {
  return await page.evaluate(({ key, selector, message }) => {
    var state = window[key];
    if (!state || typeof state !== 'object' || typeof state.nonce !== 'string') return false;
    var iframe = document.querySelector(selector);
    if (!iframe || !iframe.contentWindow) return false;
    iframe.contentWindow.postMessage(message, '*');
    return true;
  }, { key: HOST_KEY, selector: FRAME_SELECTOR, message: payload });
}

async function sendValidRequest(page) {
  return await page.evaluate(({ key, selector, type }) => {
    var state = window[key];
    if (!state || typeof state !== 'object' || typeof state.nonce !== 'string') return false;
    var iframe = document.querySelector(selector);
    if (!iframe || !iframe.contentWindow) return false;
    iframe.contentWindow.postMessage({ type: type, nonce: state.nonce }, '*');
    return true;
  }, { key: HOST_KEY, selector: FRAME_SELECTOR, type: CARD_STAGE_FACADE_TELEMETRY_REQUEST_TYPE });
}

async function requestFreshSnapshot(page, label) {
  const before = await waitForState(page, (state) => state.ack && state.phase === 'observing', 5000, label + ' observing state');
  assert.equal(await sendValidRequest(page), true, 'frame postMessage dispatched');
  const after = await waitForState(page, (state) => state.messages === before.messages + 1, 1500, label + ' telemetry response');
  assert.equal(after.last.type, CARD_STAGE_FACADE_TELEMETRY_TYPE);
  assert.equal(after.last.sequence, before.last.sequence + 1, 'on-demand snapshot uses the next sequence');
  return after;
}

function callsByName(snapshot) {
  const map = new Map();
  for (const call of snapshot?.hostFacade?.apiCalls?.calls || []) map.set(call.name, call);
  return map;
}

async function main() {
  if (!EDGE) throw new Error('No Edge executable; set BROWSER_PATH');
  const server = http.createServer((request, response) => {
    if (request.method === 'GET' && request.url === '/') {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      response.end('<!doctype html><html><head><meta charset="utf-8"><title>Synthetic on-demand telemetry host</title></head><body><main id="host-root">Synthetic telemetry host only.</main></body></html>');
    } else { response.writeHead(404); response.end(); }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const base = 'http://127.0.0.1:' + server.address().port;
  let browser = null;
  try {
    const nonceA = randomBytes(32).toString('hex');
    const nonceB = randomBytes(32).toString('hex');
    const snapshot = { kind: 'card-stage.snapshot', readOnly: true, protocolVersion: '1', character: { name: 'Synthetic on-demand telemetry character' }, persona: {}, chat: { title: 'Synthetic', messages: [{ index: 0, role: 'user', content: 'Synthetic inert on-demand telemetry message.' }] }, variables: { chat: {} }, lorebook: { books: [], totalEntries: 0, returnedEntries: 0 } };
    const scripts = [{ id: 'facade-ondemand', name: 'SyntheticOnDemandTelemetry', source: ONDEMAND_PROBE }];
    let srcdocA; let packetA; let srcdocB; let packetB;
    await step('static: request constants are fixed and bounded; bootstrap carries no probe source, argument value or button text', async () => {
      assert.equal(CARD_STAGE_FACADE_TELEMETRY_TYPE, 'itavern-stage-telemetry');
      assert.equal(CARD_STAGE_FACADE_TELEMETRY_REQUEST_TYPE, 'itavern-stage-telemetry-request');
      assert.equal(CARD_STAGE_FACADE_TELEMETRY_MAX_REQUESTS, 32);
      assert.equal(CARD_STAGE_FACADE_TELEMETRY_MAX_SEQUENCE, 36);
      assert.deepEqual([...CARD_STAGE_FACADE_TELEMETRY_DELAYS_MS], [100, 500, 1500, 3000]);
      srcdocA = buildCardStageFacadeSrcdoc(nonceA, snapshot, scripts);
      packetA = buildCardStageFacadePacket(nonceA, scripts, { snapshot });
      srcdocB = buildCardStageFacadeSrcdoc(nonceB, snapshot, scripts);
      packetB = buildCardStageFacadePacket(nonceB, scripts, { snapshot });
      assert.ok(srcdocA.includes("type: 'itavern-stage-telemetry'"), 'bootstrap keeps the fixed telemetry type literal');
      assert.ok(srcdocA.includes("'itavern-stage-telemetry-request'"), 'bootstrap keeps the fixed request type literal');
      for (const forbidden of [SOURCE_MARKER, ARG_SECRET, BUTTON_TEXT, '__onDemandProbe', 'synthetic-ondemand-button']) assert.ok(!srcdocA.includes(forbidden), 'srcdoc leaked ' + forbidden.slice(0, 48));
    });

    browser = await chromium.launch({ headless: true, executablePath: EDGE, args: ['--disable-gpu', '--disable-background-networking'] });
    const context = await browser.newContext({ viewport: { width: 1200, height: 800 }, deviceScaleFactor: 1 });
    const page = await context.newPage(); page.setDefaultTimeout(15000);
    await page.goto(base + '/', { waitUntil: 'domcontentloaded' });
    await page.evaluate(installHost, { fnKey: HOST_FN, stateKey: HOST_KEY, testId: TEST_ID });
    const mount = async (nonce, srcdoc, packet) => {
      await page.evaluate(({ fnKey, cfg }) => { window[fnKey](cfg); }, { fnKey: HOST_FN, cfg: { nonce, srcdoc, snapshot, packet, timeoutMs: 25000, observeMs: 25000 } });
      await waitForState(page, (state) => state.ack && state.phase === 'observing', 6000, 'ack');
    };
    const finish = async () => {
      return await page.evaluate((key) => {
        var state = window[key];
        if (!state || typeof state !== 'object') return null;
        if (typeof state.finishEarly === 'function') state.finishEarly();
        return state.outcome;
      }, HOST_KEY);
    };

    await mount(nonceA, srcdocA, packetA);
    const scheduled = await waitForState(page, (state) => state.messages === 4 && state.last?.type === CARD_STAGE_FACADE_TELEMETRY_TYPE && state.last.final === true, 6000, 'four scheduled telemetry samples');
    assert.equal(scheduled.messages, 4);
    const firstClick = await page.frameLocator(FRAME_SELECTOR).locator('#synthetic-ondemand-button').click();
    assert.equal(firstClick, undefined);
    const firstRequest = await requestFreshSnapshot(page, 'first post-final request');
    const firstCursor = firstRequest.last;
    assert.equal(firstCursor.sequence, 5);
    assert.equal(firstCursor.final, true);
    assert.equal(firstCursor.structureCollected, true);
    assert.equal(firstCursor.calls.find((call) => call.name === 'getVariables')?.count, 1);

    const countAfterFirst = (await readState(page)).messages;
    const wrongNonce = '0'.repeat(64) === nonceA ? 'f'.repeat(64) : '0'.repeat(64);
    await postToObservedFrame(page, { type: CARD_STAGE_FACADE_TELEMETRY_REQUEST_TYPE, nonce: wrongNonce });
    await postToObservedFrame(page, { type: CARD_STAGE_FACADE_TELEMETRY_REQUEST_TYPE, nonce: nonceA.slice(0, 63) });
    await postToObservedFrame(page, { type: CARD_STAGE_FACADE_TELEMETRY_REQUEST_TYPE + '-other', nonce: nonceA });
    await postToObservedFrame(page, { type: CARD_STAGE_FACADE_TELEMETRY_REQUEST_TYPE, nonce: nonceA, extra: REQUEST_SECRET, callback: 'SENTINEL_CALLBACK_NAME' });
    await postToObservedFrame(page, { type: CARD_STAGE_FACADE_TELEMETRY_REQUEST_TYPE, nonce: nonceA, code: 'return 1' });
    await postToObservedFrame(page, { type: CARD_STAGE_FACADE_TELEMETRY_REQUEST_TYPE, nonce: nonceA, args: [ARG_SECRET] });
    const frame = await page.locator(FRAME_SELECTOR).elementHandle().then((handle) => handle.contentFrame());
    assert.ok(frame, 'stage frame handle available');
    await frame.evaluate((payload) => { window.postMessage(payload, '*'); }, { type: CARD_STAGE_FACADE_TELEMETRY_REQUEST_TYPE, nonce: nonceA });
    await sleep(180);
    const afterInvalid = await readState(page);
    assert.equal(afterInvalid.messages, countAfterFirst, 'wrong nonce/type/extra fields/wrong source are ignored without a response');
    assert.equal(afterInvalid.last.sequence, 5);
    assert.ok(!JSON.stringify(afterInvalid.last).includes(REQUEST_SECRET), 'ignored request extras never reach telemetry');

    const secondClick = await page.frameLocator(FRAME_SELECTOR).locator('#synthetic-ondemand-button').click();
    assert.equal(secondClick, undefined);
    const second = await requestFreshSnapshot(page, 'second post-final request');
    assert.equal(second.last.sequence, 6);
    assert.equal(second.last.final, true);
    assert.equal(second.last.calls.find((call) => call.name === 'getVariables')?.count, 2);

    let acceptedAdditional = 0;
    for (let i = 0; i < CARD_STAGE_FACADE_TELEMETRY_MAX_REQUESTS - 2; i += 1) {
      const before = await readState(page);
      assert.equal(await sendValidRequest(page), true);
      const after = await waitForState(page, (state) => state.messages === before.messages + 1, 1500, 'cap request ' + (i + 1));
      assert.equal(after.last.sequence, before.last.sequence + 1);
      acceptedAdditional += 1;
    }
    const beforeExtra = await readState(page);
    for (let i = 0; i < 8; i += 1) assert.equal(await sendValidRequest(page), true);
    await sleep(220);
    const afterCap = await readState(page);
    const rawResultA = await finish();
    const telemetryA = rawResultA.telemetry;

    await step('on-demand: valid requests return fresh sequence and updated helper count after the fixed schedule ended', async () => {
      assert.equal(rawResultA.state, 'complete');
      assert.equal(rawResultA.ack?.counts?.executed, 1);
      assert.equal(rawResultA.ack?.counts?.failed, 0);
      assert.deepEqual(telemetryA.slice(0, 4).map((entry) => entry.sequence), [1, 2, 3, 4]);
      assert.deepEqual(telemetryA.slice(0, 4).map((entry) => entry.final), [false, false, false, true]);
      assert.equal(telemetryA[3].dom.structure !== null, true);
      assert.equal(telemetryA[4].sequence, 5);
      assert.equal(telemetryA[5].sequence, 6);
      assert.equal(telemetryA[4].final, true);
      assert.equal(telemetryA[5].final, true);
      assert.equal(telemetryA[4].nonce, nonceA);
      assert.equal(telemetryA[4].type, CARD_STAGE_FACADE_TELEMETRY_TYPE);
      assert.equal(telemetryA[4].dom.structure !== null, true);
      assert.deepEqual(Object.keys(telemetryA[4]).sort(), Object.keys(telemetryA[3]).sort());
      assert.deepEqual(Object.keys(telemetryA[4].dom).sort(), Object.keys(telemetryA[3].dom).sort());
      assert.ok(telemetryA[4].elapsedMs >= telemetryA[3].elapsedMs);
      assert.ok(telemetryA[5].elapsedMs > telemetryA[4].elapsedMs);
      const scheduledCalls = callsByName(telemetryA[3]);
      assert.equal(scheduledCalls.has('getVariables'), false, 'no helper was called before the clicks');
      const first = callsByName(telemetryA[4]);
      assert.deepEqual(first.get('getVariables'), { name: 'getVariables', count: 1, rejected: 1, threw: 0, succeeded: 0, returnedMessageCount: 0, signatures: [{ argCount: 1, types: ['object'], count: 1 }], omittedSignatures: 0, ranges: [], omittedRanges: 0 });
      assert.equal(first.get('TavernHelper.replaceVariables')?.count, 1);
      assert.equal(first.get('TavernHelper.replaceVariables')?.rejected, 1);
      assert.equal(first.get('getLastMessageId')?.count, 1);
      assert.equal(first.get('getLastMessageId')?.succeeded, 1);
      const secondCalls = callsByName(telemetryA[5]);
      assert.equal(secondCalls.get('getVariables')?.count, 2);
      assert.equal(secondCalls.get('getVariables')?.rejected, 2);
      assert.equal(secondCalls.get('TavernHelper.replaceVariables')?.count, 2);
      assert.equal(secondCalls.get('getLastMessageId')?.count, 2);
      assert.equal(secondCalls.get('getLastMessageId')?.succeeded, 2);
      const inFrame = await frame.evaluate(() => ({ clicks: window.__onDemandProbe?.clicks, phase: document.documentElement.getAttribute('data-stage-facade-phase') }));
      assert.equal(inFrame.clicks, 2);
      assert.equal(frame === null, false);
      assert.equal(rawResultA.nonce, nonceA);
      const serialized = JSON.stringify(rawResultA.telemetry);
      for (const secret of [ARG_SECRET, REQUEST_SECRET, SOURCE_MARKER, BUTTON_TEXT, 'SENTINEL_CALLBACK_NAME', 'return 1', 'throw new TypeError']) assert.ok(!serialized.includes(secret), 'telemetry leaked ' + secret.slice(0, 48));
      for (const entry of telemetryA[4].errors.entries) { assert.equal('message' in entry, false); assert.equal('stack' in entry, false); assert.equal('source' in entry, false); }
      assert.equal(JSON.stringify(telemetryA.slice(4)).includes(REQUEST_SECRET), false);
    });

    await step('cap: request responses stop at the fixed 32-request bound and sequence never exceeds 36', async () => {
      assert.equal(acceptedAdditional, CARD_STAGE_FACADE_TELEMETRY_MAX_REQUESTS - 2);
      assert.equal(beforeExtra.messages, 4 + CARD_STAGE_FACADE_TELEMETRY_MAX_REQUESTS);
      assert.equal(afterCap.messages, 4 + CARD_STAGE_FACADE_TELEMETRY_MAX_REQUESTS, 'over-cap requests are silently ignored');
      assert.equal(rawResultA.telemetryMessages, 4 + CARD_STAGE_FACADE_TELEMETRY_MAX_REQUESTS);
      assert.equal(telemetryA.length, 4 + CARD_STAGE_FACADE_TELEMETRY_MAX_REQUESTS);
      assert.deepEqual(telemetryA.map((entry) => entry.sequence), Array.from({ length: 36 }, (_, index) => index + 1));
      for (const entry of telemetryA.slice(4)) { assert.equal(entry.type, CARD_STAGE_FACADE_TELEMETRY_TYPE); assert.equal(entry.final, true); assert.equal(entry.nonce, nonceA); assert.equal(entry.dom.structure !== null, true); }
      assert.equal(telemetryA.at(-1).sequence, CARD_STAGE_FACADE_TELEMETRY_MAX_SEQUENCE);
      assert.equal(afterCap.last.sequence, CARD_STAGE_FACADE_TELEMETRY_MAX_SEQUENCE);
      // Over-cap requests still cannot inject code or arguments into the frame.
      const inFrame = await frame.evaluate(() => ({ clicks: window.__onDemandProbe?.clicks, hasSentinel: 'SENTINEL_REQUEST_CALLBACK' in window }));
      assert.equal(inFrame.clicks, 2);
      assert.equal(inFrame.hasSentinel, false);
    });

    await mount(nonceB, srcdocB, packetB);
    assert.equal(await sendValidRequest(page), true);
    const interleaved = await waitForState(page, (state) => state.messages === 5 && state.last?.type === CARD_STAGE_FACADE_TELEMETRY_TYPE && state.last.final === true, 6000, 'scheduled final after one early on-demand request');
    const rawResultB = await finish();
    await step('interleaved: an on-demand snapshot before the scheduled final shares the monotonic sequence and does not steal final/structure', async () => {
      const telemetryB = rawResultB.telemetry;
      assert.equal(interleaved.messages, 5);
      assert.equal(rawResultB.telemetryMessages, 5, 'exactly four scheduled samples plus one requested sample');
      assert.equal(telemetryB.length, 5);
      assert.deepEqual(telemetryB.map((entry) => entry.sequence), [1, 2, 3, 4, 5]);
      assert.deepEqual(telemetryB.map((entry) => entry.final), [false, false, false, false, true]);
      assert.deepEqual(telemetryB.map((entry) => entry.dom.structure !== null), [false, false, false, false, true]);
      for (const entry of telemetryB) { assert.equal(entry.type, CARD_STAGE_FACADE_TELEMETRY_TYPE); assert.equal(entry.nonce, nonceB); }
      const serialized = JSON.stringify(telemetryB);
      for (const secret of [ARG_SECRET, REQUEST_SECRET, SOURCE_MARKER, BUTTON_TEXT]) assert.ok(!serialized.includes(secret), 'interleaved telemetry leaked ' + secret.slice(0, 48));
    });
    if (failures.length === 0) console.log('  Evidence: scheduled no-request default verified by card-stage-async-e2e; this suite verifies post-final requests, invalid requests, cap 32 / max sequence 36 and one early interleaved request.');
  } finally {
    try { await browser?.close(); } catch { /* ignore */ }
    await new Promise((resolve) => server.close(resolve));
  }
}

try { await main(); }
catch (error) { failures.push('harness: ' + (error?.stack || error)); console.error(error); }
const passed = results.filter((result) => result.ok).length;
console.log(`\nCard Stage on-demand telemetry synthetic E2E: ${passed}/${results.length} steps passed.`);
if (failures.length) { console.error('Failures:\n' + failures.join('\n')); process.exitCode = 1; }
