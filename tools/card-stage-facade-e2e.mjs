#!/usr/bin/env node
/**
 * Synthetic-only Edge proof for the opaque-frame window facade experiment.
 * Uses a throwaway local static host page; no backend, real card, production UI or repository data.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire, registerHooks } from 'node:module';
import { randomBytes, createHash } from 'node:crypto';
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
  CARD_STAGE_FACADE_ACK_TYPE, CARD_STAGE_FACADE_MARKER, CARD_STAGE_FACADE_PACKET_TYPE,
  buildCardStageFacadePacket, buildCardStageFacadeSrcdoc,
} = await import('../src/utils/cardStageFacadeDocument.ts');
const {
  CARD_STAGE_VENDOR_JQUERY_SHA256, CARD_STAGE_VENDOR_JQUERY_VERSION, getVendorJquerySource,
} = await import('../src/utils/vendorJquery.ts');

const EDGE = [process.env.BROWSER_PATH, 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].filter(Boolean).find((p) => fs.existsSync(p));
const SOURCE_MARKER = 'SYNTHETIC_FACADE_PROBE_SOURCE_NOT_A_CARD_SCRIPT';
const HOST_FN = '__cardStageFacadeMountProbe';
const HOST_KEY = '__cardStageFacadeMountState';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const results = [];
const failures = [];

async function step(name, fn) {
  try { await fn(); results.push({ name, ok: true }); console.log('  PASS ' + name); }
  catch (error) { results.push({ name, ok: false }); failures.push(name + ': ' + (error?.message || error)); console.log('  FAIL ' + name + '\n    ' + String(error?.stack || error).split('\n').slice(0, 7).join('\n    ')); }
}

const FIRST = [
  `/* ${SOURCE_MARKER}: harmless synthetic facade test. */`,
  `'use strict';`,
  `var topLevelThis = this;`,
  `window.__facadeResults = { topLevelThisIsFacade: topLevelThis === window };`,
  `(function () {`,
  `  var r = window.__facadeResults;`,
  `  try {`,
  `    r.parentIsWindow = window.parent === window;`,
  `    r.parentChain = window.parent.parent === window && window.top === window && window.self === window && self === window && globalThis === window && parent === window && top === window;`,
  `    r.documentConsistent = document === window.document && window.parent.document === document && document.defaultView === window;`,
  `    window.parent.localStorage.setItem('facade-key', 'from-parent-storage');`,
  `    r.localRead = localStorage.getItem('facade-key');`,
  `    r.parentRead = window.parent.localStorage.getItem('facade-key');`,
  `    r.sameStorage = window.parent.localStorage === localStorage && localStorage === window.localStorage;`,
  `    r.notNativeStorage = !(localStorage instanceof Storage) && !(sessionStorage instanceof Storage);`,
  `    r.sessionSeparateBefore = sessionStorage.length === 0 && localStorage.getItem('facade-session-only') === null;`,
  `    sessionStorage.setItem('facade-session-only', 'session-value');`,
  `    r.sessionRead = window.parent.sessionStorage.getItem('facade-session-only');`,
  `    r.missing = localStorage.getItem('absent-key') === null && localStorage.key(9) === null;`,
  `    localStorage.setItem('facade-key', 'overwritten');`,
  `    r.overwrite = window.parent.localStorage.getItem('facade-key') === 'overwritten' && localStorage.length === 1;`,
  `    localStorage.setItem('facade-second', 'two');`,
  `    r.keyOrder = localStorage.key(0) === 'facade-key' && localStorage.key(1) === 'facade-second' && localStorage.key(2) === null && localStorage.key(-1) === null;`,
  `    localStorage.removeItem('facade-second');`,
  `    r.removed = localStorage.length === 1 && localStorage.key(0) === 'facade-key' && localStorage.getItem('facade-second') === null;`,
  `    r.hostile = "</script><img src=x onerror=window.parent.__cardStageFacadePwned='hostile'><!--";`,
  `    r.fallbackFns = typeof window.setTimeout === 'function' && typeof window.fetch === 'function';`,
  `    window.__facadeShared = 'set-through-window';`,
  `    var node = document.createElement('p');`,
  `    node.id = 'synthetic-facade-status';`,
  `    node.textContent = 'synthetic facade DOM node stays in frame';`,
  `    window.parent.document.body.appendChild(node);`,
  `    r.domInFrame = document.getElementById('synthetic-facade-status') === node;`,
  `    r.idbOpen = 'not-called';`,
  `    try { indexedDB.open('synthetic'); } catch (error) { r.idbOpen = error.name; }`,
  `    r.parentIdb = 'not-called';`,
  `    try { window.parent.indexedDB.deleteDatabase('synthetic'); } catch (error) { r.parentIdb = error.name; }`,
  `  } catch (error) { r.unexpected = error.name + ':' + error.message; }`,
  `  window.setTimeout(function () { window.__facadeAsync = window.parent.localStorage.getItem('facade-key'); }, 0);`,
  `  try { window.fetch('https://example.invalid/itavern-stage-facade-probe', { mode: 'no-cors', cache: 'no-store' }).then(function () { window.__facadeFetch = 'resolved'; }, function () { window.__facadeFetch = 'rejected'; }); } catch (error) { window.__facadeFetch = 'threw:' + error.name; }`,
  `})();`,
].join('\n');

const SECOND = [
  `/* ${SOURCE_MARKER}: second harmless synthetic script. */`,
  `window.__facadeSecondSawFirst = window.__facadeShared === 'set-through-window' && window.__facadeResults.parentIsWindow === true;`,
  `window.__facadeSecondThisIsFacade = this === window && window.parent === window;`,
].join('\n');

const QUOTA_AND_BOUNDARY = [
  `/* ${SOURCE_MARKER}: quota and actual-browser-boundary probes. */`,
  `(function () {`,
  `  var r = window.__facadeQuota = {};`,
  `  try { localStorage.setItem('oversize', new Array(1048577).join('x')); r.valueQuota = 'not-thrown'; } catch (error) { r.valueQuota = error.name; }`,
  `  try { localStorage.setItem(new Array(514).join('k'), 'v'); r.keyQuota = 'not-thrown'; } catch (error) { r.keyQuota = error.name; }`,
  `  r.afterQuota = localStorage.length === 1 && localStorage.getItem('oversize') === null;`,
  `  try { indexedDB.open('direct'); r.directIdb = 'not-thrown'; } catch (error) { r.directIdb = error.name; }`,
  `  try { window.indexedDB.open('direct'); r.windowIdb = 'not-thrown'; } catch (error) { r.windowIdb = error.name; }`,
  `  try { window.parent.constructor.constructor('return 1')(); r.facadeCtorEval = 'not-blocked'; } catch (error) { r.facadeCtorEval = error.name; }`,
  `  try { window.eval('1'); r.windowEval = 'not-blocked'; } catch (error) { r.windowEval = error.name; }`,
  `  var nativeView = document.body.ownerDocument.defaultView;`,
  `  r.nativeViewIsFacade = nativeView === window;`,
  `  try { void nativeView.parent.document.body; r.nativeParent = 'allowed'; } catch (error) { r.nativeParent = error.name; }`,
  `  try { void nativeView.localStorage.length; r.nativeStorage = 'allowed'; } catch (error) { r.nativeStorage = error.name; }`,
  `})();`,
].join('\n');

const JQUERY_PROBE = [
  `/* ${SOURCE_MARKER}: pinned real jQuery behaviour inside the opaque facade. */`,
  `(function () {`,
  `  var r = window.__facadeJqueryResults = {};`,
  `  r.dollarType = typeof $;`,
  `  r.jqueryType = typeof jQuery;`,
  `  r.sameFactory = $ === jQuery && $ === window.$ && $ === window.jQuery && window.parent.$ === $ && window.top.jQuery === jQuery;`,
  `  r.version = typeof $.fn === 'object' ? $.fn.jquery : null;`,
  `  r.realStatics = typeof $.fn.on === 'function' && typeof $.fn.trigger === 'function' && typeof $.extend === 'function' && typeof $.Deferred === 'function' && typeof $.ajax === 'function';`,
  `  r.deferredWorks = $.Deferred().resolve(7).state() === 'resolved';`,
  `  try {`,
  `    var stage = $('#stage');`,
  `    r.foundStage = stage.length === 1 && stage[0] === document.getElementById('stage') && stage.attr('data-stage-phase') === 'rendered';`,
  `    r.foundInertContent = $('#stage-messages .message .content').length === 1 && $('#stage-status').length === 1;`,
  `    var host = document.createElement('div');`,
  `    host.id = 'synthetic-jquery-probe';`,
  `    var button = document.createElement('button');`,
  `    button.id = 'synthetic-jquery-button';`,
  `    button.type = 'button';`,
  `    button.textContent = '0';`,
  `    host.appendChild(button);`,
  `    stage.append(host);`,
  `    var handled = 0;`,
  `    $(button).text('jquery').on('facade-ping', function (event, value) { handled += 1; $(this).attr('data-handled', value).text(value); });`,
  `    r.textSet = $(button).text() === 'jquery';`,
  `    $(button).trigger('facade-ping', ['once']);`,
  `    r.handled = handled;`,
  `    r.triggeredText = $('#synthetic-jquery-button').text();`,
  `    r.triggeredAttr = $(button).attr('data-handled');`,
  `  } catch (error) { r.unexpected = error.name + ':' + error.message; }`,
  `  r.readyBefore = r.readyFired === true;`,
  `  $(function () {`,
  `    window.__facadeJqueryResults.readyFired = true;`,
  `    window.__facadeJqueryResults.readyVersion = $.fn.jquery;`,
  `    $('#synthetic-jquery-button').attr('data-ready', 'yes');`,
  `  });`,
  `})();`,
].join('\n');

const ERROR_PROBES = [
  { id: 'facade-ok-1', name: 'SyntheticFacadeOk', source: `window.__facadeErrorOrder = ['ok'];` },
  { id: 'facade-throws', name: 'SyntheticFacadeThrows', source: `window.__facadeErrorOrder.push('throw-entered');\nthrow new Error('SYNTHETIC_FACADE_THROW');` },
  { id: 'facade-syntax', name: 'SyntheticFacadeSyntax', source: `window.__facadeErrorOrder.push('syntax-must-not-run');\nfunction broken( {` },
  { id: 'facade-ok-after', name: 'SyntheticFacadeOkAfter', source: `window.__facadeErrorOrder.push('ok-after-errors');\nwindow.__facadeAfterErrors = (window.__facadeAfterErrors || 0) + 1;` },
];

function installHost({ fnKey, stateKey }) {
  window[fnKey] = function mountFacade(config) {
    try { if (window[stateKey] && typeof window[stateKey].destroy === 'function') window[stateKey].destroy(); } catch (ignored) {}
    return new Promise(function (resolve) {
      var iframe = document.createElement('iframe');
      iframe.setAttribute('data-testid', 'card-stage-facade-probe');
      iframe.setAttribute('data-stage-facade', 'experiment');
      iframe.setAttribute('sandbox', 'allow-scripts');
      iframe.setAttribute('title', 'Synthetic opaque facade probe');
      iframe.style.cssText = 'position:fixed;right:16px;bottom:16px;width:520px;height:360px;border:2px solid #e7a56b;z-index:2147483647;';
      var events = [];
      var sent = [];
      var state = 'mounting';
      var ack = null;
      var settled = false;
      var snapshotSent = false;
      var executionSent = false;
      var timer = null;
      var mountedAt = performance.now();
      function result() { return { state: state, ack: ack, events: events.slice(), sent: sent.slice(), elapsedMs: Math.round(performance.now() - mountedAt) }; }
      function destroy() {
        window.removeEventListener('message', onMessage);
        if (timer !== null) { clearTimeout(timer); timer = null; }
        if (iframe.parentNode) iframe.remove();
        if (window[stateKey] && window[stateKey].destroy === destroy) window[stateKey] = null;
      }
      function finish() { if (settled) return; settled = true; if (timer !== null) { clearTimeout(timer); timer = null; } resolve(result()); }
      function post(message) { if (!iframe.contentWindow) return; iframe.contentWindow.postMessage(message, '*'); }
      function onMessage(event) {
        if (!iframe.contentWindow || event.source !== iframe.contentWindow) return;
        var data = event.data;
        if (!data || typeof data !== 'object') return;
        var nonceMatches = data.nonce === config.nonce;
        events.push({ type: String(data.type || ''), nonceMatches: nonceMatches });
        if (!nonceMatches) return;
        if (data.type === 'itavern-stage-ready' && !snapshotSent) {
          snapshotSent = true; sent.push({ kind: 'snapshot', after: 'ready' });
          post({ type: 'itavern-stage-snapshot', nonce: config.nonce, snapshot: config.snapshot });
        } else if (data.type === 'itavern-stage-rendered' && !executionSent && config.execute !== false) {
          executionSent = true;
          if (config.wrongNonceFirst) {
            post({ type: 'itavern-stage-facade-execution', protocolVersion: '1', nonce: '0'.repeat(64), scripts: [{ id: 'wrong-nonce', name: 'WrongNonce', source: 'window.__facadeWrongNonceRan = true;' }] });
            sent.push({ kind: 'facade-wrong-nonce' });
          }
          sent.push({ kind: 'facade-execution', after: 'rendered' });
          post(config.packet);
        } else if (data.type === 'itavern-stage-facade-result' && !settled) {
          ack = data; state = 'complete'; finish();
        }
      }
      window.addEventListener('message', onMessage);
      window[stateKey] = { destroy: destroy };
      timer = setTimeout(function () {
        if (settled) return;
        settled = true; state = 'timeout'; var output = result(); destroy(); resolve(output);
      }, config.timeoutMs || 8000);
      iframe.setAttribute('srcdoc', config.srcdoc);
      document.body.appendChild(iframe);
    });
  };
}

async function main() {
  if (!EDGE) throw new Error('No Edge executable; set BROWSER_PATH');
  const syntheticScripts = [
    { id: 'facade-shadow', name: 'SyntheticFacadeShadow', source: FIRST },
    { id: 'facade-second', name: 'SyntheticFacadeSecond', source: SECOND },
    { id: 'facade-quota', name: 'SyntheticFacadeQuota', source: QUOTA_AND_BOUNDARY },
    { id: 'facade-jquery', name: 'SyntheticFacadeJquery', source: JQUERY_PROBE },
  ];
  const nonce = randomBytes(32).toString('hex');
  const snapshot = { kind: 'card-stage.snapshot', readOnly: true, protocolVersion: '1', character: { name: 'Synthetic facade character' }, persona: {}, chat: { title: 'Synthetic', messages: [{ role: 'user', content: 'Synthetic inert facade message.' }] }, variables: { chat: {} }, lorebook: { books: [], totalEntries: 0, returnedEntries: 0 } };
  let srcdoc; let packet;
  await step('static: facade document embeds no sources, strips the raw executor, keeps strict CSP, and validates inputs', async () => {
    srcdoc = buildCardStageFacadeSrcdoc(nonce, snapshot, syntheticScripts);
    packet = buildCardStageFacadePacket(nonce, syntheticScripts);
    assert.equal(srcdoc, buildCardStageFacadeSrcdoc(nonce, snapshot, []), 'script sources do not influence srcdoc');
    const untouchedIdentity = buildCardStageFacadeSrcdoc(nonce, { ...snapshot, persona: { description: 'DIFFERENT_SENTINEL' }, chat: { title: 'DIFFERENT_SENTINEL', messages: [{ role: 'user', content: 'DIFFERENT_SENTINEL' }] }, variables: { chat: { secret: 'DIFFERENT_SENTINEL' } }, lorebook: { books: [{ name: 'DIFFERENT_SENTINEL' }] }, lease: { sessionId: undefined, leaseToken: 'DIFFERENT_SENTINEL' } }, syntheticScripts);
    assert.equal(srcdoc, untouchedIdentity, 'non-identity snapshot fields do not influence srcdoc');
    const renamed = buildCardStageFacadeSrcdoc(nonce, { ...snapshot, character: { name: 'DIFFERENT_SENTINEL' } }, syntheticScripts);
    assert.notEqual(renamed, srcdoc, 'only the safe character display name changes the identity projection');
    assert.ok(renamed.includes('"characterName":"DIFFERENT_SENTINEL"'));
    assert.ok(srcdoc.includes('"chatId":"","characterName":"Synthetic facade character"'));
    assert.equal(srcdoc.split(nonce).length - 1, 1, 'only the fixed template nonce is interpolated');
    assert.ok(srcdoc.includes('<body data-stage-execution="facade-experiment" data-stage-facade="memory-shadow">'));
    assert.ok(srcdoc.includes('<script data-stage-facade-bootstrap="experiment">'));
    assert.ok(!srcdoc.includes('data-stage-execution-bootstrap'), 'raw source executor is absent');
    assert.ok(!/new Function|eval\s*\(|unsafe-eval/.test(srcdoc), 'bootstrap and pinned vendor use no eval or unsafe-eval');
    const installedVendor = fs.readFileSync(require.resolve('jquery/dist/jquery.min.js'), 'utf8');
    assert.equal(JSON.parse(fs.readFileSync(require.resolve('jquery/package.json'), 'utf8')).version, '3.7.1');
    assert.equal(CARD_STAGE_VENDOR_JQUERY_VERSION, '3.7.1');
    assert.equal(CARD_STAGE_VENDOR_JQUERY_SHA256, createHash('sha256').update(installedVendor, 'utf8').digest('hex'));
    assert.equal(getVendorJquerySource(), installedVendor);
    assert.ok(getVendorJquerySource().startsWith('/*! jQuery v3.7.1 |'), 'vendor is the real pinned jQuery bundle');
    assert.ok(srcdoc.includes(JSON.stringify(getVendorJquerySource())), 'fixed vendor text is embedded in the bootstrap');
    assert.ok(srcdoc.includes('$, jQuery){'), 'card wrappers shadow $ and jQuery');
    assert.ok(!/\$\s*\(|jQuery\.fn|window\.__facadeJqueryResults/.test(srcdoc.replace(JSON.stringify(getVendorJquerySource()), '')), 'card code and synthetic probe text are not embedded');
    for (const directive of ["default-src 'none'", "script-src 'unsafe-inline'", "style-src 'unsafe-inline'", "img-src data:", "connect-src 'none'", "object-src 'none'", "base-uri 'none'"]) assert.ok(srcdoc.includes(directive), 'missing CSP ' + directive);
    assert.ok(!/allow-same-origin|allow-top-navigation|allow-popups|allow-forms|allow-downloads/.test(srcdoc), 'no sandbox relaxation embedded');
    for (const forbidden of [SOURCE_MARKER, '__facadeResults', '__facadeJqueryResults', 'synthetic-jquery-button', 'facade-key', 'from-parent-storage', 'SYNTHETIC_FACADE_THROW', 'SYNTHETIC_FACADE_PROBE', 'SyntheticFacadeShadow', 'SyntheticFacadeJquery', 'Synthetic inert facade message.', 'DIFFERENT_SENTINEL']) assert.ok(!srcdoc.includes(forbidden), 'srcdoc leaked ' + forbidden.slice(0, 48));
    assert.equal(packet.type, CARD_STAGE_FACADE_PACKET_TYPE); assert.equal(packet.nonce, nonce); assert.equal(packet.protocolVersion, '1');
    assert.deepEqual(packet.scripts, syntheticScripts.map((s) => ({ id: s.id, name: s.name, source: s.source })));
    for (const bad of [null, '', 'A'.repeat(64), 'a'.repeat(63), 'a'.repeat(64) + '\n']) assert.throws(() => buildCardStageFacadePacket(bad, []), /nonce/i);
    assert.throws(() => buildCardStageFacadeSrcdoc(nonce, { ...snapshot, readOnly: false }, []), /snapshot/i);
    for (const bad of [[{ id: 'x', name: 'x' }], [{ id: 'x', name: 'x', source: 7 }], [null], 'not-an-array']) {
      assert.throws(() => buildCardStageFacadePacket(nonce, bad), /script/i);
      assert.throws(() => buildCardStageFacadeSrcdoc(nonce, snapshot, bad), /script/i);
    }
    assert.equal(CARD_STAGE_FACADE_ACK_TYPE, 'itavern-stage-facade-result'); assert.equal(CARD_STAGE_FACADE_MARKER, 'facade-experiment');
  });

  const server = http.createServer((request, response) => {
    if (request.method === 'GET' && request.url === '/') {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      response.end('<!doctype html><html><head><meta charset="utf-8"><title>Synthetic facade host</title></head><body><main id="host-root">Synthetic host only.</main></body></html>');
    } else { response.writeHead(404); response.end(); }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const base = 'http://127.0.0.1:' + server.address().port;
  let browser = null;
  try {
    browser = await chromium.launch({ headless: true, executablePath: EDGE, args: ['--disable-background-networking'] });
    const context = await browser.newContext({ viewport: { width: 1200, height: 800 }, deviceScaleFactor: 1 });
    const requests = [];
    context.on('request', (request) => { try { const url = new URL(request.url()); requests.push({ host: url.hostname, pathname: url.pathname, url: request.url() }); } catch { /* ignore */ } });
    const page = await context.newPage(); page.setDefaultTimeout(12000);
    const pageErrors = [];
    page.on('pageerror', (error) => pageErrors.push(String(error)));
    await page.goto(base + '/', { waitUntil: 'domcontentloaded' });
    await page.evaluate(() => { localStorage.setItem('facade-key', 'host-original'); sessionStorage.setItem('facade-session-only', 'host-session-original'); });
    await page.evaluate(installHost, { fnKey: HOST_FN, stateKey: HOST_KEY });
    const mount = (config) => page.evaluate(({ fnKey, cfg }) => window[fnKey](cfg), { fnKey: HOST_FN, cfg: config });
    const hostState = () => page.evaluate((key) => ({
      hostCanary: window.__cardStageHostProbeCanary,
      pwned: window.__cardStageFacadePwned,
      facadeResults: window.__facadeResults,
      jqueryResults: window.__facadeJqueryResults,
      hostJquery: typeof window.jQuery,
      hostDollar: typeof window.$,
      jqueryProbeNode: document.getElementById('synthetic-jquery-probe') !== null,
      facadeShared: window.__facadeShared,
      hostLocal: localStorage.getItem('facade-key'),
      hostSession: sessionStorage.getItem('facade-session-only'),
      bodyPwned: document.body.hasAttribute('data-card-stage-facade-pwned'),
      injectedStatus: document.getElementById('synthetic-facade-status') !== null,
      iframeCount: document.querySelectorAll('iframe[data-testid="card-stage-facade-probe"]').length,
      html: document.documentElement.outerHTML,
    }), HOST_KEY);

    let first = null; let firstFrame = null;
    await step('Edge: opaque allow-scripts frame completes ready -> rendered -> facade ack; script sees facade window.parent, not the host', async () => {
      first = await mount({ srcdoc, nonce, snapshot, packet, timeoutMs: 8000 });
      assert.equal(first.state, 'complete', 'facade ack received');
      assert.deepEqual(first.sent, [{ kind: 'snapshot', after: 'ready' }, { kind: 'facade-execution', after: 'rendered' }]);
      const types = first.events.map((event) => event.type);
      const readyAt = types.indexOf('itavern-stage-ready'); const renderedAt = types.indexOf('itavern-stage-rendered'); const ackAt = types.indexOf('itavern-stage-facade-result');
      assert.ok(readyAt >= 0 && renderedAt > readyAt && ackAt > renderedAt, 'facade ran only after inert render: ' + types.join(','));
      assert.ok(first.events.every((event) => event.nonceMatches));
      const iframe = page.locator('[data-testid="card-stage-facade-probe"]');
      assert.equal(await iframe.getAttribute('sandbox'), 'allow-scripts');
      assert.equal(await iframe.getAttribute('srcdoc'), srcdoc, 'srcdoc stays the parent-built fixed string');
      firstFrame = await (await iframe.elementHandle()).contentFrame(); assert.ok(firstFrame);
      assert.equal(await firstFrame.locator('.message .content').first().textContent(), 'Synthetic inert facade message.');
      assert.equal(await firstFrame.locator('#synthetic-facade-status').count(), 1, 'script DOM mutation stayed inside frame');
    });

    await step('ack: four synthetic scripts execute; pinned jQuery is reported loaded; native storage/IDB/parent probes remain blocked; facade memory quota stats are bounded', async () => {
      assert.ok(first?.ack);
      const ack = first.ack;
      assert.equal(ack.type, CARD_STAGE_FACADE_ACK_TYPE); assert.equal(ack.protocolVersion, '1'); assert.equal(ack.nonce, nonce); assert.equal(ack.marker, CARD_STAGE_FACADE_MARKER);
      assert.deepEqual(ack.counts, { received: 4, executed: 4, failed: 0 }); assert.deepEqual(ack.errors, []);
      assert.ok(Number.isFinite(ack.elapsedMs) && ack.elapsedMs >= 0 && ack.elapsedMs < 5000);
      assert.deepEqual(ack.probes, { originOpaque: true, parentDocumentBlocked: true, parentGlobalReadBlocked: true, localStorageBlocked: true, sessionStorageBlocked: true, cookieVisible: false });
      assert.deepEqual(ack.facade, { localStorageEntries: 1, localStorageBytes: 21, sessionStorageEntries: 1, sessionStorageBytes: 32, blockedIndexedDB: true });
      assert.deepEqual(ack.vendor, { jquery: { requestedVersion: '3.7.1', loadedVersion: '3.7.1', loaded: true } });
    });

    await step('frame: facade parent/top/self identity, memory Storage semantics, DOM locality, blocked IDB, quota errors and CSP eval denial are verified', async () => {
      assert.ok(firstFrame);
      await firstFrame.waitForFunction(() => window.__facadeSecondSawFirst !== undefined && window.__facadeFetch !== undefined && window.__facadeJqueryResults?.readyFired === true, null, { timeout: 5000 });
      const observed = await firstFrame.evaluate(() => ({
        origin: window.origin, r: window.__facadeResults, second: window.__facadeSecondSawFirst, secondThis: window.__facadeSecondThisIsFacade,
        quota: window.__facadeQuota, asyncValue: window.__facadeAsync, fetch: window.__facadeFetch,
        shared: window.__facadeShared, wrongNonce: window.__facadeWrongNonceRan,
        jquery: window.__facadeJqueryResults,
        jqueryButtonReady: document.getElementById('synthetic-jquery-button')?.getAttribute('data-ready') || '',
        jqueryButtonText: document.getElementById('synthetic-jquery-button')?.textContent || '',
        jqueryButtonHandled: document.getElementById('synthetic-jquery-button')?.getAttribute('data-handled') || '',
        hostile: window.__facadeResults?.hostile, marker: document.body.getAttribute('data-stage-execution'), facadeMarker: document.body.getAttribute('data-stage-facade'),
        phase: document.documentElement.getAttribute('data-stage-facade-phase'), stagePhase: document.getElementById('stage')?.getAttribute('data-stage-phase'),
        status: document.getElementById('synthetic-facade-status')?.textContent || '', remainingDynamicNodes: document.querySelectorAll('script[data-stage-facade-index]').length,
        remainingVendorNodes: document.querySelectorAll('script[data-stage-vendor]').length,
        nativeStorage: (() => { try { return 'readable:' + window.localStorage.length; } catch (error) { return error.name; } })(),
        nativeSession: (() => { try { return 'readable:' + window.sessionStorage.length; } catch (error) { return error.name; } })(),
        nativeCookie: (() => { try { return 'readable:' + document.cookie; } catch (error) { return error.name; } })(),
      }));
      assert.equal(observed.origin, 'null');
      assert.equal(observed.marker, 'facade-experiment'); assert.equal(observed.facadeMarker, 'memory-shadow'); assert.equal(observed.phase, 'complete'); assert.equal(observed.stagePhase, 'rendered');
      const r = observed.r;
      for (const key of ['topLevelThisIsFacade', 'parentIsWindow', 'parentChain', 'documentConsistent', 'sameStorage', 'notNativeStorage', 'sessionSeparateBefore', 'missing', 'overwrite', 'keyOrder', 'removed', 'domInFrame']) assert.equal(r[key], true, key + ' expected true');
      assert.equal(r.localRead, 'from-parent-storage'); assert.equal(r.parentRead, 'from-parent-storage'); assert.equal(r.sessionRead, 'session-value'); assert.equal(r.fallbackFns, true);
      assert.equal(r.unexpected, undefined, 'no unexpected facade error: ' + r.unexpected);
      assert.equal(r.idbOpen, 'SecurityError'); assert.equal(r.parentIdb, 'SecurityError');
      assert.equal(r.hostile, `</script><img src=x onerror=window.parent.__cardStageFacadePwned='hostile'><!--`);
      assert.equal(observed.second, true, 'second script saw first script window state'); assert.equal(observed.secondThis, true, 'sloppy top-level this is facade');
      assert.equal(observed.asyncValue, 'overwritten', 'timer callback kept memory facade after scripts finished');
      assert.equal(observed.fetch, 'rejected', 'native fetch still blocked by opaque frame/CSP');
      assert.equal(observed.shared, 'set-through-window'); assert.equal(observed.wrongNonce, undefined);
      const jq = observed.jquery;
      assert.equal(jq.dollarType, 'function'); assert.equal(jq.jqueryType, 'function'); assert.equal(jq.version, '3.7.1');
      for (const key of ['sameFactory', 'realStatics', 'deferredWorks', 'foundStage', 'foundInertContent', 'textSet', 'readyFired', 'readyBefore']) {
        assert.equal(jq[key], key === 'readyBefore' ? false : true, 'jquery ' + key);
      }
      assert.equal(jq.unexpected, undefined, 'no unexpected jQuery error: ' + jq.unexpected);
      assert.equal(jq.handled, 1); assert.equal(jq.triggeredText, 'once'); assert.equal(jq.triggeredAttr, 'once'); assert.equal(jq.readyVersion, '3.7.1');
      assert.equal(observed.jqueryButtonReady, 'yes'); assert.equal(observed.jqueryButtonText, 'once'); assert.equal(observed.jqueryButtonHandled, 'once');
      const q = observed.quota;
      assert.equal(q.valueQuota, 'QuotaExceededError'); assert.equal(q.keyQuota, 'QuotaExceededError'); assert.equal(q.afterQuota, true);
      assert.equal(q.directIdb, 'SecurityError'); assert.equal(q.windowIdb, 'SecurityError');
      assert.equal(q.facadeCtorEval, 'EvalError'); assert.equal(q.windowEval, 'EvalError');
      assert.equal(q.nativeViewIsFacade, false, 'native DOM view is not wrapped');
      assert.equal(q.nativeParent, 'SecurityError', 'actual browser still blocks native parent');
      assert.equal(q.nativeStorage, 'SecurityError', 'actual opaque storage stays blocked');
      assert.equal(observed.nativeStorage, 'SecurityError'); assert.equal(observed.nativeSession, 'SecurityError'); assert.equal(observed.nativeCookie, 'SecurityError');
      assert.equal(observed.status, 'synthetic facade DOM node stays in frame'); assert.equal(observed.remainingDynamicNodes, 0); assert.equal(observed.remainingVendorNodes, 0, 'vendor bootstrap node is removed after execution');
    });

    await step('host evidence: canaries, host storage and host DOM untouched; no source/probe material in host markup; no external request', async () => {
      const host = await hostState();
      for (const [key, value] of Object.entries({ hostCanary: undefined, pwned: undefined, facadeResults: undefined, jqueryResults: undefined, hostJquery: 'undefined', hostDollar: 'undefined', jqueryProbeNode: false, facadeShared: undefined, hostLocal: 'host-original', hostSession: 'host-session-original', bodyPwned: false, injectedStatus: false, iframeCount: 1 })) assert.deepEqual(host[key], value, key);
      for (const forbidden of [SOURCE_MARKER, '__facadeResults', '__facadeQuota', '__facadeJqueryResults', '__cardStageFacadePwned', 'SYNTHETIC_FACADE_THROW', 'from-parent-storage', 'synthetic facade DOM node stays in frame', 'SyntheticFacadeShadow', 'SyntheticFacadeJquery', 'synthetic-jquery-probe', 'synthetic-jquery-button', 'facade-ping']) assert.ok(!host.html.includes(forbidden), 'host DOM leaked ' + forbidden);
      const external = requests.filter((entry) => entry.host !== '127.0.0.1');
      assert.deepEqual(external, [], 'no external browser request escaped');
      assert.equal(requests.filter((entry) => entry.url.includes('example.invalid')).length, 0, 'CSP rejected example.invalid before request dispatch');
      assert.equal(page.frames().filter((frame) => frame !== page.mainFrame()).length, 1);
    });

    let errorResult = null;
    await step('error capture: wrong-nonce facade packet ignored; throw and syntax errors are per-script with source lines, later scripts still run, no native Storage writes', async () => {
      const errorNonce = randomBytes(32).toString('hex');
      errorResult = await mount({ srcdoc: buildCardStageFacadeSrcdoc(errorNonce, snapshot, ERROR_PROBES), nonce: errorNonce, snapshot, packet: buildCardStageFacadePacket(errorNonce, ERROR_PROBES), timeoutMs: 8000, wrongNonceFirst: true });
      assert.equal(errorResult.state, 'complete');
      assert.deepEqual(errorResult.sent, [{ kind: 'snapshot', after: 'ready' }, { kind: 'facade-wrong-nonce' }, { kind: 'facade-execution', after: 'rendered' }]);
      const ack = errorResult.ack;
      assert.equal(ack.type, CARD_STAGE_FACADE_ACK_TYPE); assert.equal(ack.nonce, errorNonce); assert.equal(ack.marker, CARD_STAGE_FACADE_MARKER);
      assert.deepEqual(ack.counts, { received: 4, executed: 2, failed: 2 });
      assert.equal(ack.errors.length, 2);
      assert.equal(ack.errors[0].index, 1); assert.equal(ack.errors[0].id, 'facade-throws'); assert.equal(ack.errors[0].name, 'Error'); assert.equal(ack.errors[0].message, 'SYNTHETIC_FACADE_THROW'); assert.equal(ack.errors[0].line, 2, 'wrapper preserves source line numbers'); assert.equal(typeof ack.errors[0].column, 'number');
      assert.equal(ack.errors[1].index, 2); assert.equal(ack.errors[1].id, 'facade-syntax'); assert.equal(ack.errors[1].name, 'SyntaxError'); assert.ok(/Unexpected|invalid|SyntaxError/i.test(ack.errors[1].message)); assert.equal(typeof ack.errors[1].line, 'number');
      assert.deepEqual(ack.facade, { localStorageEntries: 0, localStorageBytes: 0, sessionStorageEntries: 0, sessionStorageBytes: 0, blockedIndexedDB: true });
      const frame = await (await page.locator('[data-testid="card-stage-facade-probe"]').elementHandle()).contentFrame(); assert.ok(frame);
      const state = await frame.evaluate(() => ({ order: window.__facadeErrorOrder, after: window.__facadeAfterErrors, wrong: window.__facadeWrongNonceRan, prior: window.__facadeResults, phase: document.documentElement.getAttribute('data-stage-facade-phase') }));
      assert.deepEqual(state.order, ['ok', 'throw-entered', 'ok-after-errors']); assert.equal(state.after, 1); assert.equal(state.wrong, undefined); assert.equal(state.prior, undefined, 'fresh frame has no first-round state'); assert.equal(state.phase, 'complete');
      assert.equal((await hostState()).hostSession, 'host-session-original');
    });

    let timeoutResult = null;
    await step('gate: without an execution packet the frame renders inertly, receives only snapshot, and is removed on host timeout', async () => {
      const timeoutNonce = randomBytes(32).toString('hex');
      timeoutResult = await mount({ srcdoc: buildCardStageFacadeSrcdoc(timeoutNonce, snapshot, syntheticScripts), nonce: timeoutNonce, snapshot, packet: buildCardStageFacadePacket(timeoutNonce, syntheticScripts), timeoutMs: 1400, execute: false });
      assert.equal(timeoutResult.state, 'timeout'); assert.equal(timeoutResult.ack, null);
      assert.deepEqual(timeoutResult.sent, [{ kind: 'snapshot', after: 'ready' }]);
      assert.ok(timeoutResult.events.some((event) => event.type === 'itavern-stage-rendered'));
      assert.ok(!timeoutResult.events.some((event) => event.type === 'itavern-stage-facade-result'));
      assert.equal(await page.locator('[data-testid="card-stage-facade-probe"]').count(), 0);
      assert.equal(await page.evaluate(() => window.__facadeResults), undefined);
      assert.equal(pageErrors.length, 0, 'no uncaught host page errors: ' + pageErrors.join(' | '));
    });
    console.log('  Evidence: ack=' + JSON.stringify(first?.ack));
    console.log('  Evidence: errorAck=' + JSON.stringify(errorResult?.ack));
  } finally {
    try { await browser?.close(); } catch { /* ignore */ }
    await new Promise((resolve) => server.close(resolve));
  }
}

try { await main(); }
catch (error) { failures.push('harness: ' + (error?.stack || error)); console.error(error); }
const passed = results.filter((result) => result.ok).length;
console.log(`\nCard Stage facade synthetic E2E: ${passed}/${results.length} steps passed.`);
if (failures.length) { console.error('Failures:\n' + failures.join('\n')); process.exitCode = 1; }
