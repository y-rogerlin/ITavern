#!/usr/bin/env node
/** Synthetic-only Edge proof that the facade srcdoc exposes fixed, unique, frame-local ST-shaped roots and that a card can mount visible UI in them. No backend or real card. */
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
  CARD_STAGE_FACADE_STRUCTURE_SELECTORS,
  buildCardStageFacadePacket, buildCardStageFacadeSrcdoc,
} = await import('../src/utils/cardStageFacadeDocument.ts');
const { buildCardStageExecutionSrcdoc } = await import('../src/utils/cardStageExecutionDocument.ts');
const { sanitizeTelemetry, sanitizeDomStructure } = await import('./real-card-facade-gap-probe.mjs');

const EDGE = [process.env.BROWSER_PATH, 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].find((p) => p && fs.existsSync(p));
const HOST_FN = '__cardStageSkeletonMount';
const HOST_KEY = '__cardStageSkeletonState';
const results = [];
const failures = [];
async function step(name, fn) {
  try { await fn(); results.push({ name, ok: true }); console.log('  PASS ' + name); }
  catch (error) { results.push({ name, ok: false }); failures.push(name + ': ' + (error?.message || error)); console.log('  FAIL ' + name + '\n    ' + String(error?.stack || error).split('\n').slice(0, 6).join('\n    ')); }
}

const ROOTS = [
  ['sheld', 'div', 'block'], ['chat', 'div', 'block'], ['form_sheld', 'div', 'block'], ['send_form', 'div', 'block'],
  ['leftSendForm', 'div', 'block'], ['send_textarea', 'textarea', 'block'], ['rightSendForm', 'div', 'block'],
  ['movingDivs', 'div', 'block'], ['movingDivsInner', 'div', 'block'], ['top-settings-holder', 'div', 'block'],
  ['top-bar', 'div', 'block'], ['extensionsMenu', 'div', 'block'],
];
const ROOT_IDS = ROOTS.map(([id]) => id);
const ROOT_SELECTORS = ['#sheld', '#chat', '#form_sheld', '#send_form', '#leftSendForm', '#send_textarea', '#rightSendForm', '#movingDivs', '#movingDivsInner', '#top-settings-holder', '#top-bar', '#extensionsMenu'];
const ABSENT_SELECTORS = ['#chat_history', '.mes', '.mes_block', '.mes_text'];
const PROBE_UI_TEXT = 'Synthetic card UI';
const PROBE_SOURCE_MARKER = 'SYNTHETIC_SKELETON_SOURCE_MARKER_DO_NOT_LEAK';
const PROBE = [
  '/* ' + PROBE_SOURCE_MARKER + ': synthetic visible-UI mount probe only. */',
  '(function () {',
  '  var expected = ' + JSON.stringify(ROOT_IDS) + ';',
  '  var roots = expected.map(function (id) { return document.getElementById(id); });',
  '  var badRoots = expected.filter(function (id, index) { return roots[index] === null || document.querySelectorAll("#" + id).length !== 1; });',
  '  var allIds = Array.from(document.querySelectorAll("[id]")).map(function (node) { return node.id; });',
  '  var duplicateIds = allIds.filter(function (id, index) { return allIds.indexOf(id) !== index; });',
  '  var emptyTextLength = roots.reduce(function (sum, node) { return sum + (node ? node.textContent.length : 0); }, 0);',
  '  var chat = document.getElementById("chat");',
  '  var textarea = document.getElementById("send_textarea");',
  '  var textareaStyle = getComputedStyle(textarea);',
  '  var textareaRect = textarea.getBoundingClientRect();',
  '  var chatRect = chat.getBoundingClientRect();',
  '  var nativeView = document.body.ownerDocument.defaultView;',
  '  var nativeParent = nativeView.parent;',
  '  var parentDocumentBlocked = false;',
  '  var parentGlobalBlocked = false;',
  '  var hostWriteBlocked = false;',
  '  try { void nativeParent.document; } catch (error) { parentDocumentBlocked = error.name === "SecurityError"; }',
  '  try { parentGlobalBlocked = typeof nativeParent.__skeletonHostCanary === "undefined"; } catch (error) { parentGlobalBlocked = error.name === "SecurityError"; }',
  '  var escapeNode = document.createElement("div");',
  '  escapeNode.id = "synthetic-skeleton-escape";',
  '  try { nativeParent.document.body.appendChild(escapeNode); } catch (error) { hostWriteBlocked = error.name === "SecurityError"; }',
  '  var panel = document.createElement("section");',
  '  panel.id = "synthetic-skeleton-panel";',
  '  panel.className = "synthetic-card-panel";',
  '  panel.setAttribute("data-probe-role", "synthetic-card-ui-value");',
  '  panel.style.cssText = "display:block;width:220px;height:44px;padding:8px;background:#e7a56b;color:#14161a;";',
  '  panel.textContent = ' + JSON.stringify(PROBE_UI_TEXT) + ';',
  '  chat.appendChild(panel);',
  '  var panelRect = panel.getBoundingClientRect();',
  '  var panelStyle = getComputedStyle(panel);',
  '  window.__skeletonProbeResult = {',
  '    badRoots: badRoots, duplicateIds: duplicateIds, emptyTextLength: emptyTextLength,',
  '    textarea: { display: textareaStyle.display, width: textareaRect.width, height: textareaRect.height, opacity: textareaStyle.opacity },',
  '    chatBefore: { width: chatRect.width, height: chatRect.height },',
  '    parentDocumentBlocked: parentDocumentBlocked, parentGlobalBlocked: parentGlobalBlocked, hostWriteBlocked: hostWriteBlocked,',
  '    panel: { id: panel.id, text: panel.textContent, display: panelStyle.display, visibility: panelStyle.visibility, width: panelRect.width, height: panelRect.height, parentId: panel.parentElement.id }',
  '  };',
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
      iframe.setAttribute('data-testid', 'card-stage-skeleton-probe');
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
  const scripts = [{ id: 'synthetic-skeleton-card', name: 'SyntheticSkeletonCard', source: PROBE }];
  const srcdoc = buildCardStageFacadeSrcdoc(nonce, snapshot, scripts);
  const packet = buildCardStageFacadePacket(nonce, scripts, { snapshot });

  await step('static: facade body has one unique empty ST skeleton before main#stage, in the frame only, and raw execution stays untouched', async () => {
    assert.equal(srcdoc, buildCardStageFacadeSrcdoc(nonce, snapshot, []), 'script source never influences srcdoc');
    assert.equal(srcdoc.includes(PROBE_SOURCE_MARKER), false, 'probe source never embedded');
    assert.equal(srcdoc.includes(PROBE_UI_TEXT), false, 'probe UI text never embedded');
    assert.equal(srcdoc.includes('synthetic-skeleton-panel'), false, 'probe element id never embedded');
    const bodyAt = srcdoc.indexOf('<body data-stage-execution="facade-experiment" data-stage-facade="memory-shadow">');
    const mainAt = srcdoc.indexOf('<main class="stage" id="stage"');
    assert.ok(bodyAt > 0 && mainAt > bodyAt, 'facade body and baseline main#stage both exist');
    const skeletonMarkup = srcdoc.slice(bodyAt, mainAt);
    for (const [id] of ROOTS) {
      const count = skeletonMarkup.split('id="' + id + '"').length - 1;
      assert.equal(count, 1, 'skeleton root appears once before main#stage: #' + id);
      assert.equal(srcdoc.split('id="' + id + '"').length - 1, 1, 'id is unique in the whole static srcdoc: #' + id);
    }
    assert.ok(srcdoc.includes('id="stage"') && srcdoc.includes('id="stage-status"'), 'baseline stage IDs remain present');
    assert.ok(skeletonMarkup.includes('<div id="sheld"><div id="chat"></div><div id="form_sheld" inert><div id="send_form"><div id="leftSendForm"></div><textarea id="send_textarea"></textarea><div id="rightSendForm"></div></div></div></div>'), 'sheld/chat/form hierarchy matches ST shape');
    assert.ok(skeletonMarkup.includes('<div id="movingDivs"><div id="movingDivsInner"></div></div><div id="top-settings-holder"><div id="top-bar"></div></div><div id="extensionsMenu"></div>'), 'moving/top/extension roots match ST shape');
    assert.equal(skeletonMarkup.includes('<script'), false, 'skeleton adds no executable nodes');
    assert.equal(/\son[a-z]+\s*=/.test(skeletonMarkup), false, 'skeleton adds no inline handlers');
    assert.equal(/<(?:img|iframe|object|embed|link|form|input|button)\b/i.test(skeletonMarkup), false, 'skeleton adds no active or fake chat widgets');
    assert.equal(skeletonMarkup.replace(/<[^>]*>/g, '').trim(), '', 'skeleton has no text content or fake messages');
    assert.ok(srcdoc.includes('<style data-stage-facade-skeleton="empty-st-roots">'), 'neutral skeleton style is present');
    const stylesBeforeBody = srcdoc.slice(0, bodyAt);
    assert.ok(stylesBeforeBody.includes('<style data-stage-facade-skeleton="empty-st-roots">'), 'style lives in the document head');
    const raw = buildCardStageExecutionSrcdoc(nonce, snapshot, []);
    assert.equal(raw.includes('id="sheld"'), false, 'raw probe-only execution document does not get the skeleton');
    assert.equal(packet.scripts.length, 1);
  });

  const server = http.createServer((request, response) => {
    if (request.method === 'GET' && request.url === '/') { response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); response.end('<!doctype html><html><head><meta charset="utf-8"><title>Synthetic skeleton host</title></head><body><main id="host-root">Synthetic host only.</main></body></html>'); }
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
    await page.evaluate(() => { window.__skeletonHostCanary = 'host-canary-original'; });
    await page.evaluate(installHost, { fnKey: HOST_FN, stateKey: HOST_KEY });
    const result = await page.evaluate(({ fnKey, cfg }) => window[fnKey](cfg), { fnKey: HOST_FN, cfg: { nonce, srcdoc, snapshot, packet, timeoutMs: 9000, observeMs: 3600 } });
    const last = result.telemetry.at(-1);

    await step('frame: Edge runs the synthetic card, all ST roots exist uniquely with no artifacts, and UI mounted in #chat is visible', async () => {
      assert.equal(result.state, 'complete');
      assert.equal(result.ack.type, CARD_STAGE_FACADE_ACK_TYPE); assert.equal(result.ack.marker, CARD_STAGE_FACADE_MARKER);
      assert.deepEqual(result.ack.counts, { received: 1, executed: 1, failed: 0 }); assert.deepEqual(result.ack.errors, []);
      assert.ok(result.ack.probes.parentDocumentBlocked === true && result.ack.probes.parentGlobalReadBlocked === true, 'ack parent isolation probes stay true');
      const iframe = page.locator('[data-testid="card-stage-skeleton-probe"]');
      assert.equal(await iframe.getAttribute('sandbox'), 'allow-scripts');
      const firstFrame = await (await iframe.elementHandle()).contentFrame(); assert.ok(firstFrame);
      const dom = await firstFrame.evaluate((rootIds) => {
        var roots = rootIds.map(function (id) {
          var matches = document.querySelectorAll('#' + id);
          var node = matches[0] || null;
          if (node === null) return { id: id, count: matches.length };
          var style = getComputedStyle(node);
          var rect = node.getBoundingClientRect();
          return { id: id, count: matches.length, tag: node.tagName.toLowerCase(), display: style.display, visibility: style.visibility, width: rect.width, height: rect.height, textLength: node.textContent.length, childElementCount: node.childElementCount, inert: node.inert === true };
        });
        var allIds = Array.from(document.querySelectorAll('[id]')).map(function (node) { return node.id; });
        var panel = document.getElementById('synthetic-skeleton-panel');
        var panelStyle = panel ? getComputedStyle(panel) : null;
        var panelRect = panel ? panel.getBoundingClientRect() : null;
        var stage = document.getElementById('stage');
        var chat = document.getElementById('chat');
        return {
          origin: window.origin,
          probe: window.__skeletonProbeResult,
          roots: roots,
          duplicateIds: allIds.filter(function (id, index) { return allIds.indexOf(id) !== index; }),
          bodyChildren: Array.from(document.body.children).map(function (node) { return { tag: node.tagName.toLowerCase(), id: node.id || null }; }),
          stage: stage ? { present: true, display: getComputedStyle(stage).display, phase: stage.getAttribute('data-stage-phase'), textLength: stage.textContent.length } : { present: false },
          chatAfter: chat ? { height: chat.getBoundingClientRect().height, childElementCount: chat.childElementCount, firstChildId: chat.firstElementChild ? chat.firstElementChild.id : null } : null,
          panel: panel ? { id: panel.id, tag: panel.tagName.toLowerCase(), text: panel.textContent, display: panelStyle.display, visibility: panelStyle.visibility, background: panelStyle.backgroundColor, color: panelStyle.color, width: panelRect.width, height: panelRect.height, parentId: panel.parentElement.id } : null,
          escapeNodeInFrame: document.getElementById('synthetic-skeleton-escape') !== null,
        };
      }, ROOT_IDS);
      assert.equal(dom.origin, 'null', 'frame stays opaque-origin');
      const probe = dom.probe;
      assert.ok(probe && typeof probe === 'object', 'synthetic probe reported');
      assert.deepEqual(probe.badRoots, [], 'every expected root exists exactly once before UI mount');
      assert.deepEqual(probe.duplicateIds, [], 'no duplicate IDs anywhere in the frame');
      assert.equal(probe.emptyTextLength, 0, 'skeleton is empty before the card mounts its own UI');
      assert.deepEqual(dom.duplicateIds, [], 'no duplicate IDs after UI mount');
      assert.equal(dom.roots.length, ROOT_IDS.length);
      for (let i = 0; i < ROOTS.length; i += 1) {
        const [id, tag, display] = ROOTS[i];
        const actual = dom.roots[i];
        assert.equal(actual.count, 1, 'post-mount unique #' + id);
        assert.equal(actual.tag, tag, 'tag for #' + id);
        assert.equal(actual.display, display, 'neutral display for #' + id);
        assert.ok(['visible', 'hidden', 'collapse'].includes(actual.visibility), 'safe visibility for #' + id);
      }
      const byId = Object.fromEntries(dom.roots.map((entry) => [entry.id, entry]));
      assert.equal(byId.form_sheld.inert, true, 'only the inactive form shim is inert');
      for (const id of ['sheld', 'chat', 'movingDivs', 'top-settings-holder', 'extensionsMenu']) assert.equal(byId[id].inert, false, id + ' remains available to card UI');
      assert.deepEqual([byId.extensionsMenu.childElementCount, byId.movingDivsInner.childElementCount, byId['top-bar'].childElementCount], [0, 0, 0]);
      assert.deepEqual(probe.textarea, { display: 'block', width: 0, height: 0, opacity: '0' }, 'empty placeholder textarea creates no visible box');
      assert.ok(probe.chatBefore.height >= 24 && probe.chatBefore.width > 0, '#chat reserves only a small transparent mount area');
      assert.equal(probe.parentDocumentBlocked, true, 'native parent.document is security-blocked');
      assert.equal(probe.parentGlobalBlocked, true, 'native parent global cannot be read');
      assert.equal(probe.hostWriteBlocked, true, 'native parent DOM append is security-blocked');
      assert.equal(dom.escapeNodeInFrame, false, 'blocked escape node did not appear in frame either');
      assert.equal(dom.bodyChildren.length, 7, 'four skeleton roots + baseline main + inert script + facade bootstrap');
      assert.deepEqual(dom.bodyChildren.slice(0, 5), [{ tag: 'div', id: 'sheld' }, { tag: 'div', id: 'movingDivs' }, { tag: 'div', id: 'top-settings-holder' }, { tag: 'div', id: 'extensionsMenu' }, { tag: 'main', id: 'stage' }], 'skeleton precedes baseline main#stage');
      assert.equal(dom.stage.present, true); assert.equal(dom.stage.display, 'flex'); assert.equal(dom.stage.phase, 'rendered');
      assert.deepEqual(probe.panel, { id: 'synthetic-skeleton-panel', text: PROBE_UI_TEXT, display: 'block', visibility: 'visible', width: 220, height: 44, parentId: 'chat' }, 'card UI mounted in #chat has a visible box');
      assert.equal(dom.panel.background, 'rgb(231, 165, 107)'); assert.equal(dom.panel.color, 'rgb(20, 22, 26)');
      assert.equal(dom.chatAfter.childElementCount, 1); assert.equal(dom.chatAfter.firstChildId, 'synthetic-skeleton-panel');
      assert.ok(dom.chatAfter.height >= 44, '#chat expands to fit card UI');
    });

    await step('telemetry: final structure reports skeleton roots baseline as body children with neutral display/inert flags, and only the card panel as added', async () => {
      assert.ok(last && last.type === CARD_STAGE_FACADE_TELEMETRY_TYPE && last.final === true && last.dom.structure !== null);
      const structure = last.dom.structure;
      assert.equal(structure.addedTotal, 1); assert.equal(structure.addedOmitted, 0); assert.equal(structure.added.length, 1);
      const added = structure.added[0];
      assert.equal(added.tag, 'section'); assert.equal(added.id, 'synthetic-skeleton-panel'); assert.deepEqual(added.classes, ['synthetic-card-panel']);
      assert.equal(added.display, 'block'); assert.equal(added.visibility, 'visible'); assert.equal(added.inert, false); assert.equal(added.openShadowRoot, false);
      assert.equal(added.textLength, PROBE_UI_TEXT.length);
      assert.equal(added.childElementCount, 0);
      assert.deepEqual(added.attributeKeys, ['data-probe-role']); assert.equal(added.omittedAttributeKeys, 1, 'the inline style key is counted but its value is never retained');
      assert.equal(added.parents[0].tag, 'div'); assert.equal(added.parents[0].id, 'chat'); assert.equal(added.parents[1].id, 'sheld'); assert.equal(added.parents[2].tag, 'body');
      assert.equal(structure.bodyChildrenOmitted, 0); assert.equal(structure.bodyChildrenTotal, 7);
      const bodyById = Object.fromEntries(structure.bodyChildren.map((entry) => [entry.id, entry]));
      for (const [id, tag, display] of [['sheld', 'div', 'block'], ['movingDivs', 'div', 'block'], ['top-settings-holder', 'div', 'block'], ['extensionsMenu', 'div', 'block']]) {
        assert.ok(bodyById[id], 'telemetry names baseline ST body root #' + id);
        assert.equal(bodyById[id].tag, tag); assert.equal(bodyById[id].display, display); assert.equal(bodyById[id].visibility, 'visible');
      }
      assert.equal(bodyById.sheld.inert, false); assert.equal(bodyById.sheld.openShadowRoot, false); assert.equal(bodyById.sheld.childElementCount, 2);
      assert.equal(bodyById.stage.tag, 'main'); assert.equal(bodyById.stage.classes.includes('stage'), true); assert.equal(bodyById.stage.display, 'flex');
      assert.deepEqual(Object.keys(structure.selectors).sort(), [...CARD_STAGE_FACADE_STRUCTURE_SELECTORS].sort());
      for (const selector of ROOT_SELECTORS) assert.equal(structure.selectors[selector], true, 'root selector present: ' + selector);
      for (const selector of ABSENT_SELECTORS) assert.equal(structure.selectors[selector], false, 'no fake chat content selector: ' + selector);
      const clean = sanitizeTelemetry(last, nonce);
      assert.ok(clean !== null && clean.final === true && clean.dom.structure !== null, 'gap-probe telemetry allowlist accepts the skeleton report');
      const cleanStructure = sanitizeDomStructure(structure);
      assert.ok(cleanStructure !== null);
      assert.deepEqual(cleanStructure.bodyChildren.map((entry) => entry.id).filter(Boolean), ['sheld', 'movingDivs', 'top-settings-holder', 'extensionsMenu', 'stage']);
      assert.equal(cleanStructure.added[0].id, 'synthetic-skeleton-panel'); assert.equal(cleanStructure.added[0].display, 'block');
      for (const selector of ROOT_SELECTORS) assert.equal(clean.dom.structure.selectors[selector], true, 'sanitized selector present: ' + selector);
      const rawTelemetryText = JSON.stringify(result.telemetry);
      for (const forbidden of [PROBE_UI_TEXT, 'synthetic-card-ui-value', '#e7a56b', 'SYNTHETIC_CHAT_TEXT', PROBE_SOURCE_MARKER]) assert.equal(rawTelemetryText.includes(forbidden), false, 'raw telemetry carried no text/style/source value: ' + forbidden.slice(0, 32));
      assert.ok(last.windowGlobals.added.includes('__skeletonProbeResult'), 'only the identifier of the synthetic probe global is reported');
    });

    await step('host: skeleton IDs and the blocked escape node exist only inside the opaque frame; the host DOM, canary and storage are unchanged', async () => {
      const host = await page.evaluate((rootIds) => ({
        canary: window.__skeletonHostCanary,
        probeLeaked: typeof window.__skeletonProbeResult !== 'undefined',
        hostSkeletonIds: rootIds.filter((id) => document.getElementById(id) !== null),
        escapeNode: document.getElementById('synthetic-skeleton-escape') !== null,
        panelNode: document.getElementById('synthetic-skeleton-panel') !== null,
        bodyChildren: document.body.children.length,
        bodyIds: Array.from(document.body.children).map((node) => node.id || node.tagName.toLowerCase()),
        iframeCount: document.querySelectorAll('iframe[data-testid="card-stage-skeleton-probe"]').length,
        sandbox: document.querySelector('iframe[data-testid="card-stage-skeleton-probe"]').getAttribute('sandbox'),
        hostRootText: document.getElementById('host-root').textContent,
      }), ROOT_IDS);
      assert.equal(host.canary, 'host-canary-original');
      assert.equal(host.probeLeaked, false);
      assert.deepEqual(host.hostSkeletonIds, []);
      assert.equal(host.escapeNode, false); assert.equal(host.panelNode, false);
      assert.equal(host.bodyChildren, 2); assert.deepEqual(host.bodyIds, ['host-root', 'iframe']);
      assert.equal(host.iframeCount, 1); assert.equal(host.sandbox, 'allow-scripts');
      assert.equal(host.hostRootText, 'Synthetic host only.');
    });

    await step('privacy: static documents and ack carry no synthetic UI text, source, lease or snapshot payload', async () => {
      for (const forbidden of [PROBE_UI_TEXT, PROBE_SOURCE_MARKER, 'SYNTHETIC_LEASE', 'SYNTHETIC_PERSONA_DESCRIPTION', 'SYNTHETIC_CHAT_TEXT']) assert.equal(srcdoc.includes(forbidden), false, 'srcdoc excludes ' + forbidden);
      const ackText = JSON.stringify(result.ack);
      for (const forbidden of [PROBE_UI_TEXT, PROBE_SOURCE_MARKER, 'SYNTHETIC_LEASE', 'SYNTHETIC_PERSONA_DESCRIPTION', 'SYNTHETIC_CHAT_TEXT']) assert.equal(ackText.includes(forbidden), false, 'ack excludes ' + forbidden);
    });
  } finally {
    if (browser) { try { await browser.close(); } catch { /* ignore */ } }
    try { await new Promise((resolve) => server.close(resolve)); } catch { /* ignore */ }
  }
  console.log('\nCard Stage ST-shaped DOM skeleton synthetic E2E: ' + results.filter((entry) => entry.ok).length + '/' + results.length + ' steps passed.');
  if (failures.length) { console.log('Failures: ' + failures.join(' | ')); process.exitCode = 1; }
}
try { await main(); } catch (error) { console.error('FATAL ' + String(error?.message || error)); process.exitCode = 1; }
