#!/usr/bin/env node
/** Synthetic-only Edge proof that structural telemetry names nodes without carrying text, values or source. No backend or real card. */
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
  CARD_STAGE_FACADE_STRUCTURE_SELECTORS, CARD_STAGE_FACADE_STRUCTURE_LIMITS,
  buildCardStageFacadePacket, buildCardStageFacadeSrcdoc,
} = await import('../src/utils/cardStageFacadeDocument.ts');
const { sanitizeTelemetry, sanitizeDomStructure, sanitizeWindowGlobals, sanitizeDelayBuckets } = await import('./real-card-facade-gap-probe.mjs');

const EDGE = [process.env.BROWSER_PATH, 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].find((p) => p && fs.existsSync(p));
const HOST_FN = '__cardStageStructureMount';
const HOST_KEY = '__cardStageStructureState';
const results = [];
const failures = [];
async function step(name, fn) {
  try { await fn(); results.push({ name, ok: true }); console.log('  PASS ' + name); }
  catch (error) { results.push({ name, ok: false }); failures.push(name + ': ' + (error?.message || error)); console.log('  FAIL ' + name + '\n    ' + String(error?.stack || error).split('\n').slice(0, 6).join('\n    ')); }
}

const DOM_TEXT = 'SYNTHETIC_DOM_TEXT_DO_NOT_LEAK';
const CUSTOM_TEXT = 'SYNTHETIC_CUSTOM_TEXT_DO_NOT_LEAK';
const SECRETS = [
  DOM_TEXT, CUSTOM_TEXT, 'SYNTHETIC_CLASS_TOKEN_DO_NOT_LEAK', 'SYNTHETIC_ATTR_VALUE_DO_NOT_LEAK',
  'SYNTHETIC_TITLE_VALUE_DO_NOT_LEAK', 'SYNTHETIC_STYLE_VALUE_DO_NOT_LEAK', 'SYNTHETIC_GLOBAL_VALUE_DO_NOT_LEAK',
  'SYNTHETIC_SHADOW_TEXT_DO_NOT_LEAK', 'SYNTHETIC_STRUCTURE_SOURCE_MARKER_DO_NOT_LEAK',
];
const PROBE = [
  '/* SYNTHETIC_STRUCTURE_SOURCE_MARKER_DO_NOT_LEAK: synthetic structural telemetry probe only. */',
  '(function () {',
  "  window.__syntheticStructureGlobal = { privateValue: 'SYNTHETIC_GLOBAL_VALUE_DO_NOT_LEAK' };",
  "  var host = document.createElement('div');",
  "  host.id = 'synthetic-structure-host';",
  "  host.className = 'safe-token leak:SYNTHETIC_CLASS_TOKEN_DO_NOT_LEAK';",
  "  host.setAttribute('role', 'button');",
  "  host.setAttribute('aria-hidden', 'true');",
  "  host.setAttribute('data-synthetic-flag', 'SYNTHETIC_ATTR_VALUE_DO_NOT_LEAK');",
  "  host.setAttribute('title', 'SYNTHETIC_TITLE_VALUE_DO_NOT_LEAK');",
  "  host.setAttribute('style', '--synthetic:SYNTHETIC_STYLE_VALUE_DO_NOT_LEAK');",
  '  host.inert = true;',
  "  host.textContent = 'SYNTHETIC_DOM_TEXT_DO_NOT_LEAK';",
  "  document.getElementById('stage').appendChild(host);",
  "  var shadowHost = document.createElement('div');",
  "  shadowHost.id = 'synthetic-shadow-host';",
  "  var shadow = shadowHost.attachShadow({ mode: 'open' });",
  "  var hiddenShadowText = document.createElement('b');",
  "  hiddenShadowText.textContent = 'SYNTHETIC_SHADOW_TEXT_DO_NOT_LEAK';",
  '  shadow.appendChild(hiddenShadowText);',
  "  document.getElementById('stage').appendChild(shadowHost);",
  "  var custom = document.createElement('x-synthetic-widget');",
  "  custom.id = 'synthetic-custom-widget';",
  "  custom.hidden = true;",
  "  custom.textContent = 'SYNTHETIC_CUSTOM_TEXT_DO_NOT_LEAK';",
  "  document.getElementById('stage').appendChild(custom);",
  '  var ticks = 0;',
  '  window.setTimeout(function () {}, 0);',
  '  window.setTimeout(function () {}, 250);',
  '  var interval = window.setInterval(function () { ticks += 1; if (ticks >= 2) window.clearInterval(interval); }, 50);',
  '  var cancelled = window.setTimeout(function () {}, 3000);',
  '  window.clearTimeout(cancelled);',
  '  window.setTimeout(function () {}, 10000);',
  '})();',
].join('\n');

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
      var iframe = document.createElement('iframe');
      iframe.setAttribute('data-testid', 'card-stage-structure-probe');
      iframe.setAttribute('sandbox', 'allow-scripts');
      iframe.style.cssText = 'position:fixed;right:16px;bottom:16px;width:520px;height:360px;border:2px solid #e7a56b;z-index:2147483647;';
      var events = []; var telemetry = []; var telemetryMessages = 0; var state = 'mounting'; var ack = null; var settled = false; var snapshotSent = false; var executionSent = false; var timer = null; var mountedAt = performance.now();
      function result() { return { state: state, ack: ack, telemetry: telemetry.slice(), telemetryMessages: telemetryMessages, events: events.slice(), elapsedMs: Math.round(performance.now() - mountedAt) }; }
      function destroy() { window.removeEventListener('message', onMessage); if (timer !== null) { clearTimeout(timer); timer = null; } if (iframe.parentNode) iframe.remove(); if (window[stateKey] && window[stateKey].destroy === destroy) window[stateKey] = null; }
      function finish() { if (settled) return; settled = true; if (timer !== null) { clearTimeout(timer); timer = null; } resolve(result()); }
      function post(message) { if (iframe.contentWindow) iframe.contentWindow.postMessage(message, '*'); }
      function onMessage(event) {
        if (!iframe.contentWindow || event.source !== iframe.contentWindow) return;
        var data = event.data; if (!data || typeof data !== 'object') return;
        var type = typeof data.type === 'string' ? data.type.slice(0, 80) : '';
        if (!/^itavern-stage-[a-z-]+$/.test(type)) return;
        events.push({ type: type, nonceMatches: data.nonce === config.nonce });
        if (data.nonce !== config.nonce) return;
        if (type === 'itavern-stage-ready' && !snapshotSent) { snapshotSent = true; post({ type: 'itavern-stage-snapshot', nonce: config.nonce, snapshot: config.snapshot }); }
        else if (type === 'itavern-stage-rendered' && !executionSent) { executionSent = true; post(config.packet); }
        else if (type === 'itavern-stage-facade-result' && ack === null && !settled) { ack = data; state = 'observing'; timer = setTimeout(function () { if (settled) return; timer = null; state = 'complete'; finish(); }, config.observeMs || 3600); }
        else if (type === 'itavern-stage-telemetry') { if (telemetryMessages < 100) telemetryMessages += 1; if (telemetry.length < 8) telemetry.push(data); }
      }
      window.addEventListener('message', onMessage);
      window[stateKey] = { destroy: destroy };
      timer = setTimeout(function () { if (settled) return; settled = true; timer = null; state = 'timeout'; var output = result(); destroy(); resolve(output); }, config.timeoutMs || 9000);
      iframe.setAttribute('srcdoc', config.srcdoc); document.body.appendChild(iframe);
    });
  };
}

async function main() {
  assert.ok(EDGE, 'No Edge executable; set BROWSER_PATH');
  const snapshot = makeSnapshot();
  const nonce = randomBytes(32).toString('hex');
  const scripts = [{ id: 'structure-probe', name: 'SyntheticStructureProbe', source: PROBE }];
  const srcdoc = buildCardStageFacadeSrcdoc(nonce, snapshot, scripts);
  const packet = buildCardStageFacadePacket(nonce, scripts, { snapshot });
  for (const secret of SECRETS) assert.equal(srcdoc.includes(secret), false, 'probe source never embedded in srcdoc');
  for (const secret of ['SYNTHETIC_LEASE', 'SYNTHETIC_PERSONA_DESCRIPTION', 'SYNTHETIC_CHAT_TEXT']) assert.equal(srcdoc.includes(secret), false, 'snapshot payload never embedded in srcdoc');

  const server = http.createServer((request, response) => {
    if (request.method === 'GET' && request.url === '/') { response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); response.end('<!doctype html><html><head><meta charset="utf-8"><title>Synthetic structure host</title></head><body><main id="host-root">Synthetic host only.</main></body></html>'); }
    else { response.writeHead(404); response.end(); }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const base = 'http://127.0.0.1:' + server.address().port;
  let browser = null;
  try {
    browser = await chromium.launch({ headless: true, executablePath: EDGE, args: ['--disable-gpu', '--disable-background-networking'] });
    const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
    page.setDefaultTimeout(15000);
    await page.goto(base + '/', { waitUntil: 'domcontentloaded' });
    await page.evaluate(installHost, { fnKey: HOST_FN, stateKey: HOST_KEY });
    const result = await page.evaluate(({ fnKey, cfg }) => window[fnKey](cfg), { fnKey: HOST_FN, cfg: { nonce, srcdoc, snapshot, packet, timeoutMs: 9000, observeMs: 3600 } });
    const last = result.telemetry.at(-1);
    let clean = null;

    await step('frame: four samples, structure only in the final sample, timers classified by delay and pending kind', async () => {
      assert.equal(result.state, 'complete'); assert.equal(result.ack.type, CARD_STAGE_FACADE_ACK_TYPE); assert.equal(result.ack.marker, CARD_STAGE_FACADE_MARKER); assert.deepEqual(result.ack.errors, []);
      assert.equal(result.telemetryMessages, 4); assert.equal(result.telemetry.length, 4);
      for (const sample of result.telemetry) { assert.equal(sample.type, CARD_STAGE_FACADE_TELEMETRY_TYPE); assert.equal(sample.nonce, nonce); }
      for (const sample of result.telemetry.slice(0, 3)) assert.equal(sample.dom.structure, null, 'structure is collected only at the final sample');
      assert.ok(last && last.final === true && last.dom.structure !== null);
      assert.equal(last.timers.scheduled, 5); assert.equal(last.timers.cleared, 2); assert.equal(last.timers.pending, 1);
      assert.equal(last.timers.pendingTimeouts, 1); assert.equal(last.timers.pendingIntervals, 0); assert.equal(last.timers.intervalTicks, 2);
      assert.deepEqual(last.timers.delayBuckets, { zero: 1, le16: 0, le100: 1, le500: 1, le2000: 0, gt2000: 2 });
      assert.deepEqual(last.timers.pendingDelayBuckets, { zero: 0, le16: 0, le100: 0, le500: 0, le2000: 0, gt2000: 1 });
      assert.deepEqual(last.timers.lastScheduledDelaysMs, [0, 250, 50, 3000, 10000]);
      assert.equal(last.timers.trackingCapped, false);
    });

    await step('dom: added nodes, computed style, shadow/custom counts, selectors and runtime-added global names are structural only', async () => {
      const structure = last.dom.structure;
      assert.equal(structure.addedTotal, 3); assert.equal(structure.addedOmitted, 0); assert.equal(structure.openShadowRoots, 1); assert.ok(structure.customElementCount >= 1);
      const host = structure.added.find((entry) => entry.id === 'synthetic-structure-host');
      const shadowHost = structure.added.find((entry) => entry.id === 'synthetic-shadow-host');
      const custom = structure.added.find((entry) => entry.id === 'synthetic-custom-widget');
      assert.ok(host && shadowHost && custom, 'all three added elements named');
      assert.equal(host.tag, 'div'); assert.deepEqual(host.classes, ['safe-token']); assert.equal(host.omittedClasses, 1);
      assert.deepEqual([...host.attributeKeys].sort(), ['aria-hidden', 'data-synthetic-flag', 'inert', 'role']); assert.equal(host.omittedAttributeKeys, 2);
      assert.equal(host.display, 'block'); assert.equal(host.visibility, 'visible'); assert.equal(host.inert, true); assert.equal(host.openShadowRoot, false);
      assert.equal(host.textLength, DOM_TEXT.length); assert.equal(host.childElementCount, 0); assert.equal(host.parentChainTruncated, false);
      assert.deepEqual(host.parents.slice(0, 3).map((parent) => [parent.tag, parent.id, parent.classes]), [['main', 'stage', ['stage']], ['body', null, []], ['html', null, []]]);
      assert.equal(shadowHost.openShadowRoot, true); assert.equal(shadowHost.textLength, 0);
      assert.equal(custom.tag, 'x-synthetic-widget'); assert.equal(custom.display, 'none'); assert.ok(custom.attributeKeys.includes('hidden')); assert.equal(custom.textLength, CUSTOM_TEXT.length);
      assert.ok(structure.bodyChildren.some((entry) => entry.tag === 'main' && entry.id === 'stage' && entry.display === 'flex'));
      assert.deepEqual(Object.keys(structure.selectors).sort(), [...CARD_STAGE_FACADE_STRUCTURE_SELECTORS].sort());
      const skeletonSelectors = new Set(['#chat', '#send_form', '#send_textarea', '#sheld', '#rightSendForm', '#leftSendForm', '#form_sheld', '#movingDivs', '#movingDivsInner', '#top-settings-holder', '#top-bar', '#extensionsMenu']);
      for (const selector of CARD_STAGE_FACADE_STRUCTURE_SELECTORS) assert.equal(structure.selectors[selector], skeletonSelectors.has(selector), 'only fixed empty ST roots are present: ' + selector);
      assert.equal(last.windowGlobals.observed, true); assert.ok(last.windowGlobals.baselineCount > 0); assert.ok(last.windowGlobals.added.includes('__syntheticStructureGlobal')); assert.equal(last.windowGlobals.omitted, 0);
    });

    await step('privacy: raw frame telemetry and host sanitizer carry no DOM text, attribute values, style values, global values, shadow text or source', async () => {
      const rawText = JSON.stringify(result.telemetry);
      for (const secret of SECRETS) assert.equal(rawText.includes(secret), false, 'raw telemetry leaked ' + secret);
      clean = sanitizeTelemetry(last, nonce);
      assert.ok(clean !== null && clean.final === true && clean.dom.structure !== null);
      assert.equal(clean.timers.scheduled, 5); assert.equal(clean.timers.pendingTimeouts, 1); assert.deepEqual(clean.timers.pendingDelayBuckets, { zero: 0, le16: 0, le100: 0, le500: 0, le2000: 0, gt2000: 1 });
      assert.equal(clean.dom.structure.added.length, 3); assert.equal(clean.dom.structure.added[0].textLength, DOM_TEXT.length);
      assert.ok(clean.windowGlobals.added.includes('__syntheticStructureGlobal'));
      const cleanText = JSON.stringify(clean);
      for (const secret of SECRETS) assert.equal(cleanText.includes(secret), false, 'sanitized telemetry leaked ' + secret);
    });

    await step('hostile input: sanitizer allowlists tags, tokens, attribute keys, display/visibility and global names', async () => {
      const badTokens = Array.from({ length: 40 }, (_, index) => 'SECRET_CLASS_' + index + ':invalid');
      const hostile = {
        addedTotal: 1000000000, addedOmitted: 0,
        added: [
          { tag: 'div:SECRET_TAG_INVALID', id: 'safe', classes: ['ok'], textLength: 1, childElementCount: 0, display: 'block', visibility: 'visible' },
          {
            tag: 'div', id: 'SECRET_ID:invalid', classes: ['ok', 'SECRET_CLASS:invalid', ...badTokens], omittedClasses: 0,
            attributeKeys: ['role', 'aria-hidden', 'hidden', 'inert', 'data-ok', 'data-SECRET:bad', 'onclick', 'SECRET_ATTRIBUTE', 'title', 'style'], omittedAttributeKeys: 0,
            text: 'SECRET_TEXT_VALUE', attributes: { title: 'SECRET_ATTRIBUTE_VALUE' }, display: 'block;SECRET_DISPLAY', visibility: 'SECRET_VISIBILITY', inert: 'true', openShadowRoot: 1,
            textLength: 0, childElementCount: 0, parents: [{ tag: 'main', id: 'stage', classes: ['stage'], omittedClasses: 0 }, { tag: 'SECRET_PARENT', id: null, classes: [] }], parentChainTruncated: false, secret: 'SECRET_UNKNOWN_FIELD',
          },
          { tag: 'script', id: null, classes: [], textLength: 99999999999, childElementCount: 0, display: 'none', visibility: 'visible' },
        ],
        bodyChildrenTotal: 1, bodyChildrenOmitted: 0, bodyChildren: [], openShadowRoots: 1, customElementCount: 1,
        selectors: { '#chat': true, '#send_form': 'SECRET_SELECTOR_VALUE', '#unknown': true },
      };
      const cleanStructure = sanitizeDomStructure(hostile);
      assert.ok(cleanStructure !== null);
      assert.equal(cleanStructure.addedTotal, 1000000000); assert.equal(cleanStructure.added.length, 1);
      const entry = cleanStructure.added[0];
      assert.equal(entry.id, null); assert.deepEqual(entry.classes, ['ok']); assert.ok(entry.omittedClasses >= 41);
      assert.deepEqual(entry.attributeKeys, ['role', 'aria-hidden', 'hidden', 'inert', 'data-ok']); assert.ok(entry.omittedAttributeKeys >= 4);
      assert.equal(entry.display, 'unknown'); assert.equal(entry.visibility, 'unknown'); assert.equal(entry.inert, false); assert.equal(entry.openShadowRoot, false);
      assert.equal(entry.parents.length, 1); assert.equal(entry.parentChainTruncated, false);
      assert.deepEqual(cleanStructure.selectors, Object.fromEntries(CARD_STAGE_FACADE_STRUCTURE_SELECTORS.map((selector) => [selector, selector === '#chat'])));
      assert.equal(JSON.stringify(cleanStructure).includes('SECRET'), false, 'unknown or non-allowlisted structural values dropped');
      assert.equal(JSON.stringify(sanitizeDelayBuckets({ zero: 2, le16: 'SECRET_BUCKET', le100: -1, le2000: 5, gt2000: 3, secret: 99 })), '{"zero":2,"le16":0,"le100":0,"le500":0,"le2000":5,"gt2000":3}');
      const manyNames = ['__safeGlobal', '$ok', 'bad name SECRET_GLOBAL', '1bad', 'x'.repeat(65), ...Array.from({ length: 70 }, (_, index) => 'safeGlobal' + index)];
      const cleanGlobals = sanitizeWindowGlobals({ observed: true, baselineCount: 123, added: manyNames, omitted: 0, values: { __safeGlobal: 'SECRET_GLOBAL_VALUE' } });
      assert.ok(cleanGlobals !== null); assert.equal(cleanGlobals.added.length, CARD_STAGE_FACADE_STRUCTURE_LIMITS.windowGlobals);
      assert.ok(cleanGlobals.added.every((name) => /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/.test(name))); assert.ok(cleanGlobals.omitted >= 8);
      assert.equal(JSON.stringify(cleanGlobals).includes('SECRET'), false, 'global values and non-identifier names dropped');
    });
  } finally {
    if (browser) { try { await browser.close(); } catch { /* ignore */ } }
    try { await new Promise((resolve) => server.close(resolve)); } catch { /* ignore */ }
  }
  console.log('\nCard Stage structure telemetry synthetic E2E: ' + results.filter((entry) => entry.ok).length + '/' + results.length + ' steps passed.');
  if (failures.length) { console.log('Failures: ' + failures.join(' | ')); process.exitCode = 1; }
}
try { await main(); } catch (error) { console.error('FATAL ' + String(error?.message || error)); process.exitCode = 1; }
