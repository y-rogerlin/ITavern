#!/usr/bin/env node
/**
 * Synthetic-only Edge proof for the frame-local SillyTavern popup facade.
 * Throwaway localhost page, opaque sandboxed frame, no backend or real card.
 * Fixture text is deliberately fake; only pass/fail names and aggregate assertions are printed.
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
const { buildCardStageFacadePacket, buildCardStageFacadeSrcdoc } = await import('../src/utils/cardStageFacadeDocument.ts');

const EDGE = [process.env.BROWSER_PATH, 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].filter((p) => fs.existsSync(p))[0];
const HOST_FN = '__cardStagePopupFacadeMount';
const HOST_KEY = '__cardStagePopupFacadeState';
const FRAME_TESTID = 'card-stage-popup-facade-probe';
const SOURCE_MARKER = 'SYNTHETIC_POPUP_FACADE_PROBE_NOT_A_CARD_SCRIPT';
const SECRET_TITLE = 'SYNTHETIC_POPUP_SECRET_TITLE_7f3a';
const SECRET_INPUT = 'SYNTHETIC_POPUP_INPUT_VALUE_4d2e';
const SECRET_TYPED = 'SYNTHETIC_POPUP_TYPED_REPLACEMENT_5c81';
const DELEGATED_INPUT_VALUE = 'Synthetic delegated input value';
const SECRET_MARKUP = '<b>' + SECRET_TITLE + '</b><img src="x" onerror="window.__popupProbe.xss=1"><script>window.__popupProbe.xss=2<\/script>';
const FORBIDDEN = [SOURCE_MARKER, SECRET_TITLE, SECRET_INPUT, SECRET_TYPED, '__popupProbe', 'Synthetic initialization confirmation.', 'Synthetic editable input.'];
const PIXEL_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lK3m5wAAAABJRU5ErkJggg==';
const HTML_FIXTURE = [
  '<!doctype html><html><head><style>',
  'body{background:#0f172a;color:#e2e8f0;font-family:sans-serif;}',
  '@import url("https://example.invalid/x.css");',
  '.panel{position:relative;padding:12px;border:1px solid #334155;border-radius:8px;background:linear-gradient(180deg,#1e293b,#0f172a);}',
  '.fixed{position:fixed;top:0;left:0;}',
  '.evil{background-image:url("https://example.invalid/bg.png");behavior:url(x.axd);width:expression(alert(1));}',
  '.tall{height:900px;}',
  '#chat{min-height:987px !important;background-color:#ff00ff !important;color:#ff00ff !important;}',
  '#send_textarea{display:block !important;width:987px !important;height:987px !important;opacity:1 !important;}',
  '#extensionsMenu{display:flex !important;background-color:#00ff00 !important;}',
  '#sheld{display:none !important;}',
  '#stage{display:none !important;}',
  '.popup-button-close{display:none !important;background-color:#ff00ff !important;}',
  'dialog{background-color:#ff00ff !important;}',
  '@media (max-width: 700px){.panel{padding:8px;}}',
  '@keyframes glow{from{opacity:.5}to{opacity:1}}',
  '</style></head><body><div class="panel fixed" id="card-panel" onclick="window.__popupProbe.pwned=1">',
  '<h2 class="title">Synthetic static card heading</h2>',
  '<p id="card-copy">Synthetic readable static content with <strong>emphasis</strong>.</p>',
  '<img id="remote-img" src="https://example.invalid/tracker.png" onerror="window.__popupProbe.pwned=2" alt="remote">',
  '<img id="data-img" src="' + PIXEL_PNG + '" onload="window.__popupProbe.pwned=7" onerror="window.__popupProbe.pwned=8" alt="pixel">',
  '<script>window.__popupProbe.pwned=3<\/script>',
  '<button id="card-button" class="card-action" type="button" onclick="window.__popupProbe.pwned=4" style="color:#f97316;position:fixed;">Synthetic Button</button>',
  '<button id="card-native-button" class="card-secondary" type="button">Synthetic Native Button</button>',
  '<label for="card-input">Synthetic Field</label>',
  '<input id="card-input" class="card-field" name="note" type="text" value="Synthetic initial input" placeholder="Synthetic placeholder">',
  '<div id="card-status" class="status">Synthetic idle status</div>',
  '<span id="native-status">Synthetic native idle</span>',
  '<div id="card-tall" class="tall" aria-hidden="true"></div>',
  '<a id="card-link" href="https://example.invalid/escape">Synthetic Link</a>',
  '<svg><script>window.__popupProbe.pwned=5<\/script></svg>',
  '<iframe srcdoc="<script>parent.__popupProbe.pwned=6<\/script>"></iframe>',
  '<form id="card-form" action="https://example.invalid/post"><input type="text" name="x" value="y"><input type="file" name="f"></form>',
  '<style>@import "https://example.invalid/late.css"; .late{background-image:url(https://example.invalid/late.png);position:sticky;}</style>',
  '</div></body></html>',
].join('\n');
const HTML_FIXTURE_MARKERS = ['Synthetic static card heading', 'Synthetic readable static content', 'card-panel', 'https://example.invalid/tracker.png', 'https://example.invalid/x.css', 'window.__popupProbe.pwned=3'];
const EXPECTED_TYPES = { TEXT: 1, CONFIRM: 2, INPUT: 3, DISPLAY: 4, CROP: 5 };
const EXPECTED_RESULTS = { AFFIRMATIVE: 1, NEGATIVE: 0, CANCELLED: null, CUSTOM1: 1001, CUSTOM2: 1002, CUSTOM3: 1003, CUSTOM4: 1004, CUSTOM5: 1005, CUSTOM6: 1006, CUSTOM7: 1007, CUSTOM8: 1008, CUSTOM9: 1009 };
const results = [];
const failures = [];
async function step(name, fn) {
  try { await fn(); results.push({ name, ok: true }); console.log('  PASS ' + name); }
  catch (error) { results.push({ name, ok: false }); failures.push(name); console.log('  FAIL ' + name + '\n    ' + String(error?.message || error).split('\n')[0].slice(0, 240)); }
}

const POPUP_PROBE = [
  `/* ${SOURCE_MARKER}: harmless synthetic popup facade probe. */`,
  `(function () {`,
  `  'use strict';`,
  `  var p = window.__popupProbe = { results: {}, xss: 0 };`,
  `  function normalize(value) {`,
  `    if (value === null) return { kind: 'null' };`,
  `    if (typeof value === 'string') return { kind: 'string', valueLength: value.length, value: value };`,
  `    if (typeof value === 'number' || typeof value === 'boolean') return { kind: typeof value, value: value };`,
  `    return { kind: typeof value };`,
  `  }`,
  `  function record(name, promise) {`,
  `    Promise.resolve(promise).then(function (value) { p.results[name] = normalize(value); }, function (error) { p.results[name] = { rejected: true, name: error && typeof error.name === 'string' ? error.name : 'Error' }; });`,
  `  }`,
  `  var ST = SillyTavern;`,
  `  var T = ST.POPUP_TYPE;`,
  `  p.text = function () { record('text', ST.callGenericPopup('${SECRET_MARKUP}', T.TEXT)); };`,
  `  p.textCancel = function () { record('textCancel', ST.callGenericPopup('Synthetic text with optional cancel.', T.TEXT, '', { okButton: 'Acknowledge', cancelButton: 'Decline' })); };`,
  `  p.displayClose = function () { record('displayClose', ST.callGenericPopup('Synthetic display only.', T.DISPLAY)); };`,
  `  p.displayEscape = function () { record('displayEscape', ST.callGenericPopup('Synthetic display escape.', T.DISPLAY)); };`,
  `  var HTML_FIXTURE = ${JSON.stringify(HTML_FIXTURE)};`,
  `  p.captureShadows = function () {`,
  `    if (p.shadowCapture) return;`,
  `    p.shadowCapture = true; p.shadows = [];`,
  `    var original = Element.prototype.attachShadow;`,
  `    Element.prototype.attachShadow = function (init) {`,
  `      var root = original.call(this, init);`,
  `      p.lastShadowRequest = { mode: init && init.mode, hostClass: typeof this.className === 'string' ? this.className : '' };`,
  `      p.shadows.push(root);`,
  `      return root;`,
  `    };`,
  `  };`,
  `  var jqRuntime = typeof jQuery === 'function' ? jQuery : (window.jQuery || window.$);`,
  `  p.installDelegation = function () {`,
  `    if (p.delegation) return;`,
  `    p.delegation = { jqueryAvailable: typeof jqRuntime === 'function', jqueryDelegated: false, nativeDelegated: false, jqueryClicks: 0, nativeClicks: 0 };`,
  `    if (typeof jqRuntime === 'function') {`,
  `      jqRuntime(document).on('click', '#card-button', function () {`,
  `        p.delegation.jqueryClicks += 1;`,
  `        var root = document.querySelector('.popup.popup-html .lts-card-root');`,
  `        if (!root) return;`,
  `        var status = root.querySelector('#card-status');`,
  `        var input = root.querySelector('#card-input');`,
  `        var panel = root.querySelector('#card-panel');`,
  `        if (status) { status.textContent = 'Synthetic delegated status updated'; status.setAttribute('data-delegated', 'yes'); }`,
  `        if (input) input.value = '${DELEGATED_INPUT_VALUE}';`,
  `        if (panel) panel.classList.add('delegated-click');`,
  `        var added = root.ownerDocument.createElement('span');`,
  `        added.id = 'card-delegated-node'; added.className = 'card-delegated-node';`,
  `        added.textContent = 'Synthetic node added by delegated handler';`,
  `        root.appendChild(added);`,
  `      });`,
  `      p.delegation.jqueryDelegated = true;`,
  `    }`,
  `    document.addEventListener('click', function (event) {`,
  `      var target = event.target && typeof event.target.closest === 'function' ? event.target.closest('#card-native-button') : null;`,
  `      if (!target) return;`,
  `      p.delegation.nativeClicks += 1;`,
  `      var root = document.querySelector('.popup.popup-html .lts-card-root');`,
  `      var status = root ? root.querySelector('#native-status') : null;`,
  `      if (status) status.textContent = 'Synthetic native delegated status';`,
  `    });`,
  `    p.delegation.nativeDelegated = true;`,
  `  };`,
  `  p.displayHtml = function () { record('displayHtml', ST.callGenericPopup(HTML_FIXTURE, T.DISPLAY)); };`,
  `  p.displayHtmlEscape = function () { record('displayHtmlEscape', ST.callGenericPopup(HTML_FIXTURE, T.DISPLAY)); };`,
  `  p.confirmOk = function () { record('confirmOk', ST.callGenericPopup('Synthetic initialization confirmation.', T.CONFIRM, '', { okButton: 'Proceed now', cancelButton: 'Stay here' })); };`,
  `  p.confirmCancel = function () { record('confirmCancel', ST.callGenericPopup('Synthetic default confirmation.', T.CONFIRM)); };`,
  `  p.confirmEscape = function () { record('confirmEscape', ST.callGenericPopup('Synthetic escape confirmation.', T.CONFIRM)); };`,
  `  p.inputDefault = function () { record('inputDefault', ST.callGenericPopup('Synthetic input prompt.', T.INPUT, '${SECRET_INPUT}', { rows: 3, placeholder: 'Synthetic placeholder' })); };`,
  `  p.inputEdit = function () { record('inputEdit', ST.callGenericPopup('Synthetic editable input.', T.INPUT, 'Synthetic original default')); };`,
  `  p.inputEmpty = function () { record('inputEmpty', ST.callGenericPopup('Synthetic empty input.', T.INPUT)); };`,
  `  p.inputCancel = function () { record('inputCancel', ST.callGenericPopup('Synthetic input cancel.', T.INPUT, 'Synthetic default not submitted')); };`,
  `  p.inputEscape = function () { record('inputEscape', ST.callGenericPopup('Synthetic input escape.', T.INPUT, 'Synthetic default not submitted')); };`,
  `  p.crop = function () { record('crop', ST.callGenericPopup('Synthetic crop request.', T.CROP)); };`,
  `  p.badType = function () { record('badType', ST.callGenericPopup('Synthetic invalid type.', 99)); };`,
  `  p.shape = (function () {`,
  `    var ctx = ST.getContext();`,
  `    var held = true;`,
  `    try { ST.POPUP_TYPE.TEXT = 99; } catch (ignored) {}`,
  `    try { ST.POPUP_RESULT.AFFIRMATIVE = 99; } catch (ignored) {}`,
  `    if (ST.POPUP_TYPE.TEXT !== 1 || ST.POPUP_RESULT.AFFIRMATIVE !== 1) held = false;`,
  `    return {`,
  `      types: Object.assign({}, ST.POPUP_TYPE), typeKeys: Object.keys(ST.POPUP_TYPE).join(','), resultKeys: Object.keys(ST.POPUP_RESULT).join(','),`,
  `      results: Object.assign({}, ST.POPUP_RESULT), frozen: Object.isFrozen(ST.POPUP_TYPE) && Object.isFrozen(ST.POPUP_RESULT), mutationHeld: held,`,
  `      functionType: typeof ST.callGenericPopup, contextSame: ctx.callGenericPopup === ST.callGenericPopup && ctx.POPUP_TYPE === ST.POPUP_TYPE && ctx.POPUP_RESULT === ST.POPUP_RESULT,`,
  `      contextFrozen: Object.isFrozen(ctx.POPUP_TYPE) && Object.isFrozen(ctx.POPUP_RESULT), thisChid: ST.this_chid, thisChidType: typeof ST.this_chid, characterId: ctx.characterId,`,
  `      sameCharacter: ST.characters[ST.this_chid].name === 'Synthetic Popup Facade Character',`,
  `      windowSillySame: window.SillyTavern === ST && window.POPUP_TYPE === undefined && window.callGenericPopup === undefined && window.POPUP_RESULT === undefined,`,
  `      keysInclude: ['callGenericPopup','POPUP_TYPE','POPUP_RESULT','this_chid'].every(function (key) { return Object.keys(ST).includes(key); }),`,
  `      thisDescriptor: (function () { var d = Object.getOwnPropertyDescriptor(ST, 'this_chid'); return !!d && d.enumerable === true && typeof d.get === 'function'; })(),`,
  `      unknownAbsent: ST.futurePopupMember === undefined && Object.getOwnPropertyDescriptor(ST, 'futurePopupMember') === undefined && !Object.keys(ST).includes('futurePopupMember'),`,
  `      noThen: ST.then === undefined && ST.callGenericPopup.then === undefined,`,
  `      localWindowMarker: typeof __popupProbe === 'object'`,
  `    };`,
  `  })();`,
  `})();`,
].join('\n');

function installHost({ fnKey, stateKey }) {
  window[fnKey] = function mount(config) {
    try { if (window[stateKey] && typeof window[stateKey].destroy === 'function') window[stateKey].destroy(); } catch (ignored) {}
    return new Promise(function (resolve) {
      var iframe = document.createElement('iframe');
      iframe.setAttribute('data-testid', config.testId);
      iframe.setAttribute('sandbox', 'allow-scripts');
      iframe.setAttribute('title', 'Synthetic frame-local popup diagnostic');
      iframe.style.cssText = 'position:fixed;left:16px;top:16px;width:520px;height:360px;border:2px solid #e7a56b;z-index:2147483647;';
      var telemetry = [];
      var state = 'mounting';
      var ack = null;
      var settled = false;
      var snapshotSent = false;
      var executionSent = false;
      var timer = null;
      var mountedAt = performance.now();
      function result() { return { state: state, ack: ack, telemetry: telemetry.slice(), elapsedMs: Math.round(performance.now() - mountedAt) }; }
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
        if (!data || typeof data !== 'object' || data.nonce !== config.nonce) return;
        var type = typeof data.type === 'string' ? data.type.slice(0, 80) : '';
        if (type === 'itavern-stage-ready' && !snapshotSent) {
          snapshotSent = true;
          post({ type: 'itavern-stage-snapshot', nonce: config.nonce, snapshot: config.snapshot });
        } else if (type === 'itavern-stage-rendered' && !executionSent) {
          executionSent = true;
          post(config.packet);
        } else if (type === 'itavern-stage-facade-result' && ack === null && !settled) {
          ack = data; state = 'observing';
          if (timer !== null) { clearTimeout(timer); timer = null; }
          timer = setTimeout(function () { if (settled) return; timer = null; state = 'complete'; finish(); }, config.observeMs || 4200);
        } else if (type === 'itavern-stage-telemetry' && telemetry.length < 8) {
          telemetry.push(data);
        }
      }
      window.addEventListener('message', onMessage);
      window[stateKey] = { destroy: destroy, get ackReceived() { return ack !== null; }, get phase() { return state; } };
      timer = setTimeout(function () { if (settled) return; settled = true; timer = null; state = 'timeout'; var output = result(); destroy(); resolve(output); }, config.timeoutMs || 10000);
      iframe.setAttribute('srcdoc', config.srcdoc);
      document.body.appendChild(iframe);
    });
  };
}

async function waitUntil(fn, timeout = 5000, interval = 15) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try { last = await fn(); if (last) return last; } catch { /* keep polling */ }
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
  throw new Error('Timed out waiting for ' + timeout + 'ms condition');
}
async function describePopup(frame) {
  return await frame.evaluate(() => {
    const nodes = document.querySelectorAll('.popup');
    const dialog = nodes[0];
    if (!dialog) return { count: nodes.length };
    const content = dialog.querySelector('.popup-content');
    const input = dialog.querySelector('.popup-input');
    const active = document.activeElement;
    const rect = dialog.getBoundingClientRect();
    const style = window.getComputedStyle(dialog);
    const contentStyle = content ? window.getComputedStyle(content) : null;
    const facadeButtons = Array.from(dialog.querySelectorAll('button')).filter((button) => !content || !content.contains(button));
    return {
      count: nodes.length, tag: dialog.tagName, className: dialog.className, role: dialog.getAttribute('role'), ariaModal: dialog.getAttribute('aria-modal'),
      facadeType: dialog.getAttribute('data-stage-facade-popup'), open: dialog.open === true, connected: dialog.isConnected === true,
      parentIsFrameBody: dialog.parentNode === document.body, display: style.display, rectWidth: Math.round(rect.width), rectHeight: Math.round(rect.height),
      content: content ? { id: content.id, childElementCount: content.children.length, rootCount: content.querySelectorAll(':scope > .lts-card-root').length, textLength: content.textContent.length, activeMediaCount: content.querySelectorAll('img,script,iframe,object,embed,svg').length, shadowRootFromOutside: content.shadowRoot === null ? 'none' : 'open', renderWidth: Math.round(content.getBoundingClientRect().width), renderHeight: Math.round(content.getBoundingClientRect().height), clientHeight: content.clientHeight, scrollHeight: content.scrollHeight, overflowY: contentStyle ? contentStyle.overflowY : null, maxHeight: contentStyle ? contentStyle.maxHeight : null } : null,
      renderMode: dialog.getAttribute('data-stage-popup-render'), htmlRendered: dialog.getAttribute('data-stage-popup-html-rendered'), htmlTelemetry: { elements: dialog.getAttribute('data-stage-popup-elements'), styles: dialog.getAttribute('data-stage-popup-styles'), styleTags: dialog.getAttribute('data-stage-popup-style-tags'), removed: dialog.getAttribute('data-stage-popup-removed'), attrsRemoved: dialog.getAttribute('data-stage-popup-attrs-removed'), cssRules: dialog.getAttribute('data-stage-popup-css-rules'), textChars: dialog.getAttribute('data-stage-popup-text-chars'), truncated: dialog.getAttribute('data-stage-popup-truncated') },
      buttons: facadeButtons.map((button) => ({ className: button.className, label: button.textContent, result: button.getAttribute('data-result'), type: button.type })),
      contentButtons: content ? Array.from(content.querySelectorAll('button')).map((button) => ({ id: button.id, className: button.className, label: button.textContent, type: button.type, disabled: button.disabled })) : [],
      controlsCount: dialog.querySelectorAll('.popup-controls').length,
      input: input ? { tag: input.tagName, className: input.className, value: input.value, rows: input.rows, placeholder: input.placeholder, result: input.getAttribute('data-result') } : null,
      active: active ? { tag: active.tagName, id: active.id, className: typeof active.className === 'string' ? active.className : '' } : null,
      framePopupCount: document.querySelectorAll('.popup, dialog, [role="dialog"]').length,
      frameStyleCount: document.querySelectorAll('style[data-stage-facade-popup-style]').length,
    };
  });
}
async function parentState(page) {
  return await page.evaluate(() => ({
    bodyChildren: document.body.children.length,
    popupNodes: document.querySelectorAll('.popup, .popup-content, .popup-input, dialog, [role="dialog"]').length,
    frameCount: document.querySelectorAll('iframe').length,
    probeType: typeof window.__popupProbe,
    canary: window.__popupHostCanary, local: localStorage.getItem('__popupHostLocal'), hostRootText: document.getElementById('host-root').textContent,
    htmlLength: document.documentElement.outerHTML.length, html: document.documentElement.outerHTML,
  }));
}
async function invoke(frame, name) { await frame.evaluate((method) => { window.__popupProbe[method](); }, name); }
async function popupResult(frame, name) {
  return await waitUntil(async () => {
    const value = await frame.evaluate((key) => window.__popupProbe.results[key], name);
    return value === undefined ? false : value;
  }, 3000);
}
const numberResult = (value, expected) => assert.deepEqual(value, { kind: 'number', value: expected });
const stringResult = (value, expected) => {
  assert.equal(value.kind, 'string'); assert.equal(typeof value.valueLength, 'number'); assert.equal(value.valueLength, expected.length);
  assert.equal(value.value, expected);
};

async function main() {
  assert.ok(EDGE, 'No Edge executable; set BROWSER_PATH');
  const nonce = randomBytes(32).toString('hex');
  const snapshot = {
    kind: 'card-stage.snapshot', readOnly: true, protocolVersion: '1',
    character: { name: 'Synthetic Popup Facade Character' }, persona: {}, chat: { title: 'Synthetic popup chat', messages: [] }, variables: { chat: {} },
    lorebook: { books: [], totalEntries: 0, returnedEntries: 0 },
  };
  const scripts = [{ id: 'popup-facade', name: 'SyntheticPopupFacade', source: POPUP_PROBE }];
  let srcdoc; let packet;
  await step('static: popup implementation is fixed bootstrap; synthetic content/source stays out of srcdoc; strict CSP remains', async () => {
    srcdoc = buildCardStageFacadeSrcdoc(nonce, snapshot, scripts);
    packet = buildCardStageFacadePacket(nonce, scripts);
    assert.ok(srcdoc.includes('data-stage-facade-popup-style'));
    assert.ok(srcdoc.includes('popupHtmlRuntime.renderDisplay(contentNode, content, doc)'));
    assert.ok(srcdoc.includes('data-stage-popup-render'));
    assert.equal(srcdoc.includes('attachShadow'), false, 'no shadow-root rendering path remains');
    assert.ok(srcdoc.includes("root.setAttribute('data-stage-popup-root', rootId)"));
    assert.ok(srcdoc.includes("html.mode = 'light-dom'"));
    for (const directive of ["default-src 'none'", "script-src 'unsafe-inline'", "connect-src 'none'", "object-src 'none'"]) assert.ok(srcdoc.includes(directive), 'missing CSP ' + directive);
    for (const forbidden of FORBIDDEN) assert.ok(!srcdoc.includes(forbidden), 'srcdoc leaked fixture');
    for (const marker of HTML_FIXTURE_MARKERS) assert.equal(srcdoc.includes(marker), false, 'srcdoc leaked HTML fixture marker');
    assert.deepEqual(packet.scripts, scripts);
    assert.equal(srcdoc, buildCardStageFacadeSrcdoc(nonce, snapshot, scripts), 'srcdoc deterministic');
  });

  const server = http.createServer((request, response) => {
    if (request.method === 'GET' && request.url === '/') {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      response.end('<!doctype html><html><head><meta charset="utf-8"><title>Synthetic popup host</title></head><body><main id="host-root">Synthetic host only.</main></body></html>');
    } else { response.writeHead(404); response.end(); }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const base = 'http://127.0.0.1:' + server.address().port;
  let browser = null;
  try {
    browser = await chromium.launch({ headless: true, executablePath: EDGE, args: ['--disable-gpu', '--disable-background-networking'] });
    const context = await browser.newContext({ viewport: { width: 1200, height: 800 }, deviceScaleFactor: 1 });
    const requests = [];
    let armed = false;
    context.on('request', (request) => { try { const url = new URL(request.url()); if (armed && (url.protocol === 'http:' || url.protocol === 'https:')) requests.push(url.href); } catch { /* non-HTTP or opaque */ } });
    const page = await context.newPage(); page.setDefaultTimeout(15000);
    const dialogs = [];
    page.on('dialog', (dialog) => { dialogs.push(dialog.type()); dialog.dismiss().catch(() => {}); });
    await page.goto(base + '/', { waitUntil: 'domcontentloaded' });
    await page.evaluate(() => { localStorage.setItem('__popupHostLocal', 'host-original'); sessionStorage.setItem('__popupHostSession', 'host-session-original'); window.__popupHostCanary = 'host-popup-canary-original'; });
    await page.evaluate(installHost, { fnKey: HOST_FN, stateKey: HOST_KEY });
    armed = true;
    const hostRun = page.evaluate(({ fnKey, cfg }) => window[fnKey](cfg), { fnKey: HOST_FN, cfg: { testId: FRAME_TESTID, nonce, srcdoc, snapshot, packet, timeoutMs: 10000, observeMs: 4200 } });
    let frame = null;
    await waitUntil(async () => {
      const handle = await page.locator('[data-testid="' + FRAME_TESTID + '"]').elementHandle();
      const candidate = handle ? await handle.contentFrame() : null;
      if (candidate && candidate !== page.mainFrame()) {
        const ready = await candidate.evaluate(() => typeof window.__popupProbe === 'object' && !!window.__popupProbe.shape && document.readyState === 'complete');
        if (ready) { frame = candidate; return true; }
      }
      return false;
    }, 5000);
    await waitUntil(() => page.evaluate((key) => window[key] && window[key].ackReceived === true, HOST_KEY), 5000);
    const frameLocator = page.frameLocator('[data-testid="' + FRAME_TESTID + '"]');
    const openPopup = async (method, type) => { await invoke(frame, method); const locator = frameLocator.locator('.popup[data-stage-facade-popup="' + type + '"]'); await locator.waitFor({ state: 'visible', timeout: 3000 }); return locator; };
    let firstHtmlScopeId = '';

    await step('API shape: frozen upstream enum values, string this_chid, frame-local functions and context aliases; unknowns remain undefined', async () => {
      const shape = await frame.evaluate(() => window.__popupProbe.shape);
      assert.deepEqual(shape.types, EXPECTED_TYPES);
      assert.equal(shape.typeKeys, 'TEXT,CONFIRM,INPUT,DISPLAY,CROP');
      assert.deepEqual(shape.results, EXPECTED_RESULTS);
      assert.equal(shape.resultKeys, 'AFFIRMATIVE,NEGATIVE,CANCELLED,CUSTOM1,CUSTOM2,CUSTOM3,CUSTOM4,CUSTOM5,CUSTOM6,CUSTOM7,CUSTOM8,CUSTOM9');
      assert.equal(shape.frozen, true); assert.equal(shape.mutationHeld, true); assert.equal(shape.contextFrozen, true);
      assert.equal(shape.functionType, 'function'); assert.equal(shape.contextSame, true);
      assert.equal(shape.thisChid, '0'); assert.equal(shape.thisChidType, 'string'); assert.equal(shape.characterId, '0'); assert.equal(shape.sameCharacter, true);
      assert.equal(shape.windowSillySame, true); assert.equal(shape.keysInclude, true); assert.equal(shape.thisDescriptor, true);
      assert.equal(shape.unknownAbsent, true); assert.equal(shape.noThen, true); assert.equal(shape.localWindowMarker, true);
    });

    await step('TEXT: literal text only, recognizable frame-local dialog, autofocus OK; trusted OK click resolves AFFIRMATIVE (1)', async () => {
      const popup = await openPopup('text', 'text');
      const before = await describePopup(frame);
      assert.equal(before.tag, 'DIALOG'); assert.equal(before.className, 'popup'); assert.equal(before.role, 'dialog'); assert.equal(before.ariaModal, 'true');
      assert.equal(before.open, true); assert.equal(before.connected, true); assert.equal(before.parentIsFrameBody, true); assert.ok(before.rectWidth > 0 && before.rectHeight > 0);
      assert.equal(before.framePopupCount, 1); assert.equal(before.frameStyleCount, 1);
      assert.equal(before.content.activeMediaCount, 0); assert.equal(before.content.childElementCount, 0);
      assert.equal(await frame.evaluate((expected) => document.querySelector('.popup-content').textContent === expected, SECRET_MARKUP), true, 'markup shown as literal text');
      assert.deepEqual(before.buttons.map((b) => [b.className, b.label, b.result]), [['popup-button-ok menu_button result-control menu_button_default', 'OK', '1']]);
      assert.equal(before.active.className.includes('popup-button-ok'), true); assert.equal(await frame.evaluate(() => window.__popupProbe.xss), 0);
      const parent = await parentState(page);
      assert.equal(parent.bodyChildren, 2); assert.equal(parent.popupNodes, 0); assert.equal(parent.frameCount, 1); assert.equal(parent.probeType, 'undefined');
      for (const forbidden of [SECRET_TITLE, SECRET_MARKUP]) { assert.equal(parent.html.includes(forbidden), false); assert.equal(parent.hostRootText.includes(forbidden), false); }
      await popup.locator('.popup-button-ok').click();
      numberResult(await popupResult(frame, 'text'), 1);
      assert.equal(await frame.evaluate(() => document.querySelectorAll('.popup').length), 0);
    });

    await step('TEXT optional custom cancel: captions honored; trusted cancel click resolves NEGATIVE (0)', async () => {
      const popup = await openPopup('textCancel', 'text');
      const info = await describePopup(frame);
      assert.deepEqual(info.buttons.map((b) => [b.className.split(' ')[0], b.label, b.result]), [['popup-button-ok', 'Acknowledge', '1'], ['popup-button-cancel', 'Decline', '0']]);
      await popup.locator('.popup-button-cancel').click();
      numberResult(await popupResult(frame, 'textCancel'), 0);
      assert.equal(await frame.evaluate(() => document.querySelectorAll('.popup').length), 0);
    });

    await step('DISPLAY: only close control; trusted close resolves NEGATIVE (0), Escape resolves null', async () => {
      const popup = await openPopup('displayClose', 'display');
      const info = await describePopup(frame);
      assert.equal(info.controlsCount, 0); assert.equal(info.input, null);
      assert.equal(info.renderMode, 'text'); assert.equal(info.htmlRendered, 'false'); assert.equal(info.content.shadowRootFromOutside, 'none');
      assert.equal(await frame.evaluate(() => document.querySelector('.popup-content').textContent === 'Synthetic display only.'), true);
      assert.deepEqual(info.buttons.map((b) => [b.className.split(' ')[0], b.label, b.result]), [['popup-button-close', '×', '0']]);
      assert.equal(info.active.className.includes('popup-button-close'), true);
      await popup.locator('.popup-button-close').click();
      numberResult(await popupResult(frame, 'displayClose'), 0);
      await openPopup('displayEscape', 'display');
      await page.keyboard.press('Escape');
      assert.deepEqual(await popupResult(frame, 'displayEscape'), { kind: 'null' });
      assert.equal(await frame.evaluate(() => document.querySelectorAll('.popup').length), 0);
    });

    await step('DISPLAY HTML: sanitized live light-DOM markup keeps scoped CSS, native controls and delegated card handlers; active content stays inert', async () => {
      const readSkeleton = () => frame.evaluate(() => {
        const pick = (id) => {
          const element = document.getElementById(id);
          if (!element) return null;
          const style = window.getComputedStyle(element);
          return { display: style.display, visibility: style.visibility, opacity: style.opacity, minHeight: style.minHeight, width: style.width, height: style.height, backgroundColor: style.backgroundColor, color: style.color, overflow: style.overflow };
        };
        return { chat: pick('chat'), send: pick('send_textarea'), menu: pick('extensionsMenu'), sheld: pick('sheld') };
      });
      const skeletonBefore = await readSkeleton();
      await invoke(frame, 'captureShadows');
      await frame.evaluate(() => window.__popupProbe.installDelegation());
      const delegation = await frame.evaluate(() => Object.assign({}, window.__popupProbe.delegation));
      assert.equal(delegation.jqueryDelegated, true, 'frame jQuery can bind delegated card handlers');
      assert.equal(delegation.nativeDelegated, true, 'native document delegation is bound');
      const popup = await openPopup('displayHtml', 'display');
      const info = await describePopup(frame);
      assert.equal(info.tag, 'DIALOG'); assert.equal(info.open, true); assert.equal(info.role, 'dialog'); assert.equal(info.ariaModal, 'true');
      assert.equal(info.className, 'popup popup-html'); assert.equal(info.renderMode, 'light-dom'); assert.equal(info.htmlRendered, 'true');
      assert.ok(info.rectWidth > 440, 'HTML dialog widens beyond the 440px text dialog: ' + info.rectWidth);
      assert.ok(info.rectHeight > 0 && info.rectHeight <= 400, 'HTML dialog fits the 360px frame height: ' + info.rectHeight);
      assert.equal(info.content.shadowRootFromOutside, 'none');
      assert.match(info.content.id, /^itavern-stage-popup-content-[0-9]+$/);
      firstHtmlScopeId = info.content.id;
      assert.equal(info.content.rootCount, 1);
      assert.equal(info.content.childElementCount, 4, 'scoped baseline + author + guard styles and one live root');
      assert.equal(info.content.overflowY, 'auto'); assert.ok(info.content.maxHeight !== 'none' && info.content.maxHeight !== '');
      assert.ok(info.content.scrollHeight > info.content.clientHeight, 'content container is the scrollable region: ' + info.content.clientHeight + '/' + info.content.scrollHeight);
      assert.ok(info.content.renderWidth > 0 && info.content.renderHeight > 40, 'light-DOM content host has rendered size: ' + info.content.renderWidth + 'x' + info.content.renderHeight);
      assert.deepEqual(info.buttons.map((b) => [b.className.split(' ')[0], b.label, b.result]), [['popup-button-close', '×', '0']]);
      assert.deepEqual(info.contentButtons.map((b) => [b.id, b.className, b.type, b.disabled]), [['card-button', 'card-action', 'button', false], ['card-native-button', 'card-secondary', 'button', false]]);
      assert.equal(info.active.className.includes('popup-button-close'), true);
      const lightInfo = await frame.evaluate(() => {
        const p = window.__popupProbe;
        const content = document.querySelector('.popup-html .popup-content');
        const root = content.querySelector(':scope > .lts-card-root');
        const styleNodes = Array.from(content.querySelectorAll(':scope > style'));
        const styles = styleNodes.map((node) => node.textContent);
        const authorNode = styleNodes.find((node) => node.getAttribute('data-stage-popup-style') === 'author');
        const selectors = [];
        if (authorNode && authorNode.sheet) {
          const collect = (rules) => { for (const rule of Array.from(rules)) { if (typeof rule.selectorText === 'string') selectors.push(rule.selectorText); if (rule.cssRules) collect(rule.cssRules); } };
          collect(authorNode.sheet.cssRules);
        }
        const panel = root.querySelector('#card-panel');
        const button = root.querySelector('#card-button');
        const link = root.querySelector('#card-link');
        const form = root.querySelector('#card-form');
        const dataImg = root.querySelector('#data-img');
        const input = root.querySelector('#card-input');
        const dialog = document.querySelector('.popup.popup-html');
        const closeButton = dialog.querySelector('.popup-button-close');
        return {
          rootTag: root.tagName, rootClass: root.className, rootInert: root.inert === true, rootScopeAttr: root.getAttribute('data-stage-popup-root'), rootIdMatches: root.getAttribute('data-stage-popup-root') === content.id,
          shadowMode: p.lastShadowRequest ? p.lastShadowRequest.mode : 'never', shadowCount: p.shadows ? p.shadows.length : 0, contentShadowRootPresent: content.shadowRoot !== null,
          boundaryCount: root.querySelectorAll('[data-stage-popup-boundary]').length,
          styleCount: styleNodes.length, styleKinds: styleNodes.map((node) => node.getAttribute('data-stage-popup-style')),
          elements: root.querySelectorAll('*').length, cssText: styles.join('\n'), authorSelectors: selectors,
          rootColor: getComputedStyle(root).color, rootBackground: getComputedStyle(root).backgroundColor,
          panelPosition: getComputedStyle(panel).position, panelPadding: getComputedStyle(panel).padding, panelBackground: getComputedStyle(panel).backgroundImage,
          panelDelegatedClass: panel.classList.contains('delegated-click'),
          tallHeight: getComputedStyle(root.querySelector('#card-tall')).height,
          buttonPosition: getComputedStyle(button).position, buttonColor: getComputedStyle(button).color,
          buttonDisabled: button.disabled, buttonOnclick: button.getAttribute('onclick'), buttonType: button.type,
          nativeButtonDisabled: root.querySelector('#card-native-button').disabled,
          scriptElements: root.querySelectorAll('script,iframe,svg,object,embed,link,meta,base,style').length,
          eventAttributes: Array.from(root.querySelectorAll('*')).filter((el) => Array.from(el.attributes).some((a) => a.name.toLowerCase().startsWith('on'))).length,
          remoteImg: root.querySelector('#remote-img') !== null, dataImgSrc: dataImg ? dataImg.getAttribute('src') : null,
          dataImgOnload: dataImg ? dataImg.getAttribute('onload') : 'missing', dataImgOnerror: dataImg ? dataImg.getAttribute('onerror') : 'missing',
          linkElement: link !== null, linkHref: link ? link.getAttribute('href') : null,
          formTag: form ? form.tagName : null, formAction: form ? form.getAttribute('action') : null,
          fileInputs: root.querySelectorAll('input[type=file]').length,
          input: { tag: input.tagName, id: input.id, name: input.name, type: input.type, value: input.value, disabled: input.disabled, readOnly: input.readOnly, placeholder: input.placeholder },
          dialogBackground: getComputedStyle(dialog).backgroundColor,
          closeDisplay: getComputedStyle(closeButton).display, closeBackground: getComputedStyle(closeButton).backgroundColor,
          text: root.textContent, textChars: root.textContent.length,
        };
      });
      assert.equal(lightInfo.rootTag, 'DIV'); assert.equal(lightInfo.rootClass, 'lts-card-root'); assert.equal(lightInfo.rootInert, false);
      assert.equal(lightInfo.rootScopeAttr, firstHtmlScopeId); assert.equal(lightInfo.rootIdMatches, true);
      assert.equal(lightInfo.shadowMode, 'never'); assert.equal(lightInfo.shadowCount, 0, 'attachShadow was never called'); assert.equal(lightInfo.contentShadowRootPresent, false);
      assert.equal(lightInfo.boundaryCount, 0); assert.equal(lightInfo.styleCount, 3, 'scoped baseline + sanitized author CSS + hidden guard');
      assert.deepEqual(lightInfo.styleKinds, ['baseline', 'author', 'guard']);
      assert.ok(lightInfo.elements >= 10, 'static card content rendered in light DOM: ' + lightInfo.elements + ' elements');
      assert.equal(lightInfo.rootColor, 'rgb(226, 232, 240)', 'body color is mapped to the scoped root');
      assert.equal(lightInfo.rootBackground, 'rgb(15, 23, 42)', 'body background is mapped to the scoped root');
      assert.equal(lightInfo.panelPosition, 'relative'); assert.ok(lightInfo.panelPadding === '8px' || lightInfo.panelPadding === '12px');
      assert.match(lightInfo.panelBackground, /linear-gradient/);
      assert.equal(lightInfo.panelDelegatedClass, false);
      assert.equal(lightInfo.tallHeight, '900px', 'allowed author CSS sizes real content');
      assert.equal(lightInfo.buttonPosition, 'static', 'inline position:fixed is dropped'); assert.equal(lightInfo.buttonColor, 'rgb(249, 115, 22)', 'safe inline color is kept');
      assert.equal(lightInfo.buttonDisabled, false); assert.equal(lightInfo.buttonOnclick, null); assert.equal(lightInfo.buttonType, 'button'); assert.equal(lightInfo.nativeButtonDisabled, false);
      assert.equal(lightInfo.scriptElements, 0); assert.equal(lightInfo.eventAttributes, 0);
      assert.equal(lightInfo.remoteImg, false); assert.equal(lightInfo.dataImgSrc, PIXEL_PNG); assert.equal(lightInfo.dataImgOnload, null); assert.equal(lightInfo.dataImgOnerror, null);
      assert.equal(lightInfo.linkElement, false, 'external links are unwrapped'); assert.equal(lightInfo.linkHref, null);
      assert.equal(lightInfo.formTag, 'DIV'); assert.equal(lightInfo.formAction, null); assert.equal(lightInfo.fileInputs, 0);
      assert.deepEqual(lightInfo.input, { tag: 'INPUT', id: 'card-input', name: 'note', type: 'text', value: 'Synthetic initial input', disabled: false, readOnly: false, placeholder: 'Synthetic placeholder' });
      assert.notEqual(lightInfo.dialogBackground, 'rgb(255, 0, 255)', 'author dialog rule cannot reach facade dialog'); assert.notEqual(lightInfo.closeDisplay, 'none'); assert.notEqual(lightInfo.closeBackground, 'rgb(255, 0, 255)', 'author close-button rule cannot reach facade control');
      assert.equal(lightInfo.text.includes('Synthetic static card heading'), true);
      assert.equal(lightInfo.text.includes('Synthetic readable static content'), true);
      assert.equal(lightInfo.text.includes('Synthetic Link'), true, 'link label survives as inert text');
      assert.equal(lightInfo.text.includes('__popupProbe'), false, 'script source was dropped with its element');
      for (const pattern of [/@import/i, /url\s*\(/i, /expression\s*\(/i, /\bbehavior\s*:/i, /position\s*:\s*(?:fixed|sticky)\b/i, /example\.invalid/i, /<\/?script/i, /<\/?iframe/i, /@keyframes/i]) {
        assert.equal(pattern.test(lightInfo.cssText), false, 'sanitized CSS must not contain ' + pattern);
      }
      assert.ok(lightInfo.cssText.includes('linear-gradient'), 'allowed CSS function retained');
      assert.ok(/@media \(max-width: 700px\)/.test(lightInfo.cssText), 'allowed media query retained');
      assert.ok(lightInfo.authorSelectors.length >= 8, 'accepted author rules are present');
      for (const ruleSelector of lightInfo.authorSelectors) {
        for (const part of ruleSelector.split(',')) assert.ok(part.trim().startsWith('#' + firstHtmlScopeId + ' .lts-card-root'), 'author selector is scoped: ' + part.trim().slice(0, 120));
      }
      assert.equal(lightInfo.authorSelectors.some((ruleSelector) => /(^|,\s*)(?:body|html|:root|#chat|#stage|dialog)(?![A-Za-z0-9_-])/.test(ruleSelector)), false, 'raw unscoped roots/skeleton selectors are absent');
      const skeletonAfter = await readSkeleton();
      assert.deepEqual(skeletonAfter, skeletonBefore, 'scoped card CSS must not alter frame skeleton outside the popup');
      // Trusted keyboard input and native delegated events on live light-DOM controls.
      await popup.locator('#card-input').press('End');
      await page.keyboard.type('z');
      assert.deepEqual(await frame.evaluate(() => { const active = document.activeElement; const input = document.querySelector('.popup-html #card-input'); return { activeId: active ? active.id : '', value: input.value }; }), { activeId: 'card-input', value: 'Synthetic initial inputz' });
      await popup.locator('#card-native-button').click();
      const nativeAfter = await frame.evaluate(() => ({ clicks: window.__popupProbe.delegation.nativeClicks, status: document.querySelector('.popup-html #native-status').textContent, open: document.querySelector('.popup').open === true }));
      assert.equal(nativeAfter.clicks, 1); assert.equal(nativeAfter.status, 'Synthetic native delegated status'); assert.equal(nativeAfter.open, true);
      const beforeDelegatedClick = await frame.evaluate(() => {
        const root = document.querySelector('.popup-html .lts-card-root');
        return { elements: root.querySelectorAll('*').length, textLength: root.textContent.length, added: root.querySelector('#card-delegated-node') !== null };
      });
      assert.equal(beforeDelegatedClick.added, false);
      const hostBeforeDelegatedClick = await parentState(page);
      await popup.locator('#card-button').click();
      const delegated = await frame.evaluate(() => {
        const p = window.__popupProbe;
        const root = document.querySelector('.popup-html .lts-card-root');
        const added = root.querySelector('#card-delegated-node');
        const status = root.querySelector('#card-status');
        const input = root.querySelector('#card-input');
        const panel = root.querySelector('#card-panel');
        const rect = added ? added.getBoundingClientRect() : null;
        return {
          clicks: p.delegation.jqueryClicks, statusTextUpdated: status.textContent === 'Synthetic delegated status updated', statusAttr: status.getAttribute('data-delegated'),
          inputValue: input.value, addedPresent: added !== null, addedTag: added ? added.tagName : '', addedClass: added ? added.className : '', addedTextLength: added ? added.textContent.length : 0,
          addedVisible: !!rect && rect.width > 0 && rect.height > 0, panelDelegated: panel.classList.contains('delegated-click'),
          elements: root.querySelectorAll('*').length, textLength: root.textContent.length, popupOpen: document.querySelector('.popup').open === true, popupCount: document.querySelectorAll('.popup').length,
          pwned: p.pwned === undefined ? 'absent' : 'present', xss: p.xss === 0 ? 0 : 1,
        };
      });
      assert.equal(delegated.clicks, 1, 'frame script jQuery delegation handled the live button click');
      assert.equal(delegated.statusTextUpdated, true); assert.equal(delegated.statusAttr, 'yes');
      assert.equal(delegated.inputValue, DELEGATED_INPUT_VALUE, 'delegated handler updated the live input value');
      assert.equal(delegated.addedPresent, true); assert.equal(delegated.addedTag, 'SPAN'); assert.equal(delegated.addedClass, 'card-delegated-node'); assert.equal(delegated.addedTextLength, 'Synthetic node added by delegated handler'.length); assert.equal(delegated.addedVisible, true);
      assert.equal(delegated.panelDelegated, true);
      assert.ok(delegated.elements > beforeDelegatedClick.elements); assert.notEqual(delegated.textLength, beforeDelegatedClick.textLength);
      assert.equal(delegated.popupOpen, true); assert.equal(delegated.popupCount, 1);
      assert.equal(delegated.pwned, 'absent'); assert.equal(delegated.xss, 0, 'markup scripts/onerror/onload stayed inert');
      const hostAfterDelegatedClick = await parentState(page);
      assert.equal(hostAfterDelegatedClick.html, hostBeforeDelegatedClick.html, 'host document unchanged by delegated card click');
      // Dialog telemetry attributes carry only aggregate counts matching the sanitizer result.
      assert.equal(info.htmlTelemetry.elements, String(lightInfo.elements));
      assert.equal(info.htmlTelemetry.styles, '1'); assert.equal(info.htmlTelemetry.styleTags, '2');
      assert.ok(Number(info.htmlTelemetry.removed) >= 6, 'removed script/iframe/svg/remote img/link/file input counted: ' + info.htmlTelemetry.removed);
      assert.ok(Number(info.htmlTelemetry.attrsRemoved) >= 3, 'stripped handler/URL/style attributes counted: ' + info.htmlTelemetry.attrsRemoved);
      assert.ok(Number(info.htmlTelemetry.cssRules) >= 4); assert.equal(info.htmlTelemetry.truncated, 'false');
      assert.ok(Number(info.htmlTelemetry.textChars) > 0);
      await popup.locator('.popup-button-close').click();
      numberResult(await popupResult(frame, 'displayHtml'), 0);
      const cleanup = await frame.evaluate(() => ({ popups: document.querySelectorAll('.popup').length, roots: document.querySelectorAll('.lts-card-root').length, scopedStyles: document.querySelectorAll('style[data-stage-popup-style]').length }));
      assert.deepEqual(cleanup, { popups: 0, roots: 0, scopedStyles: 0 });
    });

    await step('DISPLAY HTML: trusted Escape still closes the rendered card dialog and a fresh popup gets a fresh scoped root', async () => {
      const popup = await openPopup('displayHtmlEscape', 'display');
      const info = await describePopup(frame);
      assert.equal(info.renderMode, 'light-dom'); assert.equal(info.open, true); assert.equal(info.className, 'popup popup-html');
      assert.match(info.content.id, /^itavern-stage-popup-content-[0-9]+$/); assert.notEqual(info.content.id, firstHtmlScopeId, 'fresh popup uses a fresh unique scope id');
      assert.equal(info.content.rootCount, 1);
      assert.equal(await frame.evaluate(() => ({ shadows: window.__popupProbe.shadows.length, roots: document.querySelectorAll('.lts-card-root').length })).then((value) => value.shadows + value.roots), 1);
      await page.keyboard.press('Escape');
      assert.deepEqual(await popupResult(frame, 'displayHtmlEscape'), { kind: 'null' });
      const cleanup = await frame.evaluate(() => ({ popups: document.querySelectorAll('.popup').length, roots: document.querySelectorAll('.lts-card-root').length, scopedStyles: document.querySelectorAll('style[data-stage-popup-style]').length }));
      assert.deepEqual(cleanup, { popups: 0, roots: 0, scopedStyles: 0 });
    });

    await step('CONFIRM: custom and default captions, trusted Yes resolves 1, No resolves 0, Escape resolves null', async () => {
      let popup = await openPopup('confirmOk', 'confirm');
      let info = await describePopup(frame);
      assert.deepEqual(info.buttons.map((b) => [b.className.split(' ')[0], b.label, b.result]), [['popup-button-ok', 'Proceed now', '1'], ['popup-button-cancel', 'Stay here', '0']]);
      assert.equal(info.buttons[0].className.includes('menu_button_default'), true); assert.equal(info.active.className.includes('popup-button-ok'), true);
      await popup.locator('.popup-button-ok').click();
      numberResult(await popupResult(frame, 'confirmOk'), 1);
      popup = await openPopup('confirmCancel', 'confirm');
      info = await describePopup(frame);
      assert.deepEqual(info.buttons.map((b) => [b.className.split(' ')[0], b.label, b.result]), [['popup-button-ok', 'Yes', '1'], ['popup-button-cancel', 'No', '0']]);
      await popup.locator('.popup-button-cancel').click();
      numberResult(await popupResult(frame, 'confirmCancel'), 0);
      await openPopup('confirmEscape', 'confirm');
      await page.keyboard.press('Escape');
      assert.deepEqual(await popupResult(frame, 'confirmEscape'), { kind: 'null' });
      assert.equal(await frame.evaluate(() => document.querySelectorAll('.popup').length), 0);
    });

    await step('INPUT default: preserved default value/rows/placeholder, input autofocus, Save returns the exact default string', async () => {
      const popup = await openPopup('inputDefault', 'input');
      const info = await describePopup(frame);
      assert.deepEqual(info.buttons.map((b) => [b.className.split(' ')[0], b.label, b.result]), [['popup-button-ok', 'Save', '1'], ['popup-button-cancel', 'Cancel', '0']]);
      assert.equal(info.input.tag, 'TEXTAREA'); assert.equal(info.input.className, 'popup-input text_pole result-control'); assert.equal(info.input.result, '1');
      assert.equal(info.input.value, SECRET_INPUT); assert.equal(info.input.rows, 3); assert.equal(info.input.placeholder, 'Synthetic placeholder');
      assert.equal(info.active.className.includes('popup-input'), true);
      await popup.locator('.popup-button-ok').click();
      stringResult(await popupResult(frame, 'inputDefault'), SECRET_INPUT);
      assert.equal(await frame.evaluate(() => document.querySelectorAll('.popup').length), 0);
    });

    await step('INPUT editing/empty/cancel/Escape: edited string returned; empty string is success; cancel false; Escape null', async () => {
      let popup = await openPopup('inputEdit', 'input');
      let info = await describePopup(frame);
      assert.equal(info.input.value, 'Synthetic original default'); assert.equal(info.input.rows, 1);
      await popup.locator('.popup-input').fill(SECRET_TYPED);
      await popup.locator('.popup-button-ok').click();
      stringResult(await popupResult(frame, 'inputEdit'), SECRET_TYPED);
      popup = await openPopup('inputEmpty', 'input');
      info = await describePopup(frame);
      assert.equal(info.input.value, ''); assert.equal(info.input.rows, 1);
      await popup.locator('.popup-button-ok').click();
      stringResult(await popupResult(frame, 'inputEmpty'), '');
      popup = await openPopup('inputCancel', 'input');
      await popup.locator('.popup-button-cancel').click();
      assert.deepEqual(await popupResult(frame, 'inputCancel'), { kind: 'boolean', value: false });
      await openPopup('inputEscape', 'input');
      await page.keyboard.press('Escape');
      assert.deepEqual(await popupResult(frame, 'inputEscape'), { kind: 'null' });
      assert.equal(await frame.evaluate(() => document.querySelectorAll('.popup').length), 0);
    });

    await step('unsupported CROP and invalid type reject explicitly without creating a dialog', async () => {
      await invoke(frame, 'crop');
      assert.deepEqual(await popupResult(frame, 'crop'), { rejected: true, name: 'Error' });
      await invoke(frame, 'badType');
      assert.deepEqual(await popupResult(frame, 'badType'), { rejected: true, name: 'TypeError' });
      assert.equal(await frame.evaluate(() => document.querySelectorAll('.popup').length), 0);
    });

    const rawResult = await hostRun;
    armed = false;

    await step('telemetry: 14 popup completions succeeded + 2 rejected; only types/counts recorded; popupHtml aggregates only, no fixture content or raw errors leaked', async () => {
      assert.equal(rawResult.state, 'complete'); assert.ok(rawResult.ack, 'ACK observed');
      assert.deepEqual(rawResult.ack.counts, { received: 1, executed: 1, failed: 0 }); assert.deepEqual(rawResult.ack.errors, []);
      assert.ok(rawResult.telemetry.length >= 2, 'async telemetry received'); assert.equal(rawResult.telemetry.at(-1).final, true);
      const diagnosticProjection = { ack: rawResult.ack, telemetry: rawResult.telemetry.map(({ windowGlobals, ...rest }) => rest), events: rawResult.events };
      const serialized = JSON.stringify(diagnosticProjection);
      for (const forbidden of FORBIDDEN) assert.equal(serialized.includes(forbidden), false, 'diagnostics leaked fixture');
      for (const marker of HTML_FIXTURE_MARKERS) assert.equal(serialized.includes(marker), false, 'diagnostics leaked HTML fixture marker');
      assert.equal(serialized.includes('window.__popupProbe'), false, 'source/global details not leaked');
      for (const sample of rawResult.telemetry) {
        assert.equal(sample.errors.windowErrors, 0); assert.equal(sample.errors.unhandledRejections, 0); assert.equal(sample.errors.entries.length, 0);
      }
      const final = rawResult.telemetry.at(-1);
      assert.equal(final.hostFacade.apiCalls.total, 16); assert.equal(final.hostFacade.apiCalls.succeeded, 14); assert.equal(final.hostFacade.apiCalls.rejected, 2); assert.equal(final.hostFacade.apiCalls.threw, 0);
      const popupCall = final.hostFacade.apiCalls.calls.find((entry) => entry.name === 'SillyTavern.callGenericPopup');
      assert.ok(popupCall, 'popup helper call recorded'); assert.equal(popupCall.count, 16); assert.equal(popupCall.succeeded, 14); assert.equal(popupCall.rejected, 2);
      assert.ok(popupCall.signatures.length >= 1); assert.ok(popupCall.signatures.every((sig) => sig.types.every((type) => ['string', 'number', 'object', 'undefined'].includes(type))));
      assert.ok(final.dom.structure !== null); assert.ok(final.dom.mutations > 0 && final.dom.removedElements > 0, 'frame-local popup DOM activity observed');
      assert.equal(final.final, true); assert.equal(final.sequence, 4);
      assert.deepEqual(rawResult.ack.popupHtml, { attempts: 0, htmlRendered: 0, textFallbacks: 0, renderErrors: 0, mode: 'none', last: null, rawStats: null }, 'ACK precedes all post-ACK popup calls');
      const expectedPopupHtml = { attempts: 4, htmlRendered: 2, textFallbacks: 2, renderErrors: 0, mode: 'light-dom' };
      const laterPopupHtml = final.popupHtml;
      assert.ok(laterPopupHtml && typeof laterPopupHtml === 'object', 'telemetry popupHtml aggregate present');
      for (const [key, expected] of Object.entries(expectedPopupHtml)) assert.equal(laterPopupHtml[key], expected, 'telemetry popupHtml.' + key);
      assert.equal(laterPopupHtml.last.styles, 1); assert.equal(laterPopupHtml.last.styleTags, 2);
      assert.ok(laterPopupHtml.last.elements >= 7); assert.ok(laterPopupHtml.last.removedElements >= 6); assert.ok(laterPopupHtml.last.removedAttributes >= 3);
      assert.ok(laterPopupHtml.last.cssRules >= 4); assert.ok(laterPopupHtml.last.cssRulesDropped >= 2); assert.ok(laterPopupHtml.last.declarationsDropped >= 4);
      assert.ok(laterPopupHtml.last.textChars > 0); assert.equal(laterPopupHtml.last.truncated, false);
      assert.deepEqual(Object.keys(laterPopupHtml.last).sort(), ['cssRules', 'cssRulesDropped', 'declarationsDropped', 'elements', 'inlineStyles', 'removedAttributes', 'removedElements', 'styles', 'styleTags', 'textChars', 'truncated'].sort());
    });

    await step('isolation: host DOM/storage/canary untouched, no parent popup or probe global, no network requests, no native dialogs', async () => {
      const host = await parentState(page);
      assert.equal(host.bodyChildren, 2); assert.equal(host.popupNodes, 0); assert.equal(host.frameCount, 1); assert.equal(host.probeType, 'undefined');
      assert.equal(host.canary, 'host-popup-canary-original'); assert.equal(host.local, 'host-original'); assert.equal(host.hostRootText, 'Synthetic host only.');
      for (const forbidden of FORBIDDEN) assert.equal(host.html.includes(forbidden), false, 'host DOM leaked fixture');
      for (const marker of HTML_FIXTURE_MARKERS) assert.equal(host.html.includes(marker), false, 'host DOM leaked HTML fixture marker');
      assert.equal(await page.evaluate(() => sessionStorage.getItem('__popupHostSession')), 'host-session-original');
      assert.equal(await page.evaluate(() => localStorage.length), 1); assert.equal(await page.evaluate(() => sessionStorage.length), 1);
      assert.deepEqual(requests, []); assert.deepEqual(dialogs, []);
      assert.equal(await page.locator('[data-testid="' + FRAME_TESTID + '"]').getAttribute('sandbox'), 'allow-scripts');
      assert.equal(snapshot.character.name, 'Synthetic Popup Facade Character');
    });
  } finally {
    if (browser) { try { await browser.close(); } catch { /* ignore */ } }
    await new Promise((resolve) => server.close(resolve));
  }
  if (failures.length) { console.log('\n' + (results.length - failures.length) + '/' + results.length + ' checks passed; failed: ' + failures.join(', ')); process.exitCode = 1; }
  else console.log('\n' + results.length + '/' + results.length + ' checks passed.');
}

await main();
