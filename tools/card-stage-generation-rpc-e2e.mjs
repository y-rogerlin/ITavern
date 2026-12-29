#!/usr/bin/env node
/**
 * Synthetic-only Edge proof for the grant-gated TavernHelper.generateRaw RPC prototype.
 * No backend, model, real card or product UI is used. Prompts/replies below are sentinels;
 * host and frame diagnostics retain only fixed counters, flags and allowlisted field names.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire, registerHooks } from 'node:module';
import { randomBytes } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright-core';
import { sanitizeTelemetry } from './real-card-facade-gap-probe.mjs';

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
  CARD_STAGE_FACADE_GENERATION_GRANT_TYPE, CARD_STAGE_FACADE_GENERATION_REQUEST_TYPE, CARD_STAGE_FACADE_GENERATION_RESPONSE_TYPE,
  CARD_STAGE_FACADE_GENERATION_LIMITS, CARD_STAGE_FACADE_GENERATION_REJECTION_LIMITS, buildCardStageFacadePacket, buildCardStageFacadeSrcdoc,
} = await import('../src/utils/cardStageFacadeDocument.ts');

const EDGE = [process.env.BROWSER_PATH, 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].filter((p) => fs.existsSync(p))[0];
const HOST_FN = '__cardStageGenerationHostMount';
const HOST_STATE = '__cardStageGenerationHostState';
const FRAME_SELECTOR = '[data-testid="card-stage-generation-rpc-probe"]';
const PROMPT_A = 'SYNTHETIC_GEN_PROMPT_SECRET_A';
const PROMPT_B = 'SYNTHETIC_GEN_PROMPT_SECRET_B';
const USER_A = 'SYNTHETIC_GEN_USER_MESSAGE_A';
const ASSISTANT_A = 'SYNTHETIC_GEN_ASSISTANT_MESSAGE_A';
const REPLY_A = 'SYNTHETIC_GEN_REPLY_SECRET_A';
const REPLY_B = 'SYNTHETIC_GEN_REPLY_SECRET_B';
const API_KEY_SECRET = 'SYNTHETIC_GEN_API_KEY_MUST_NOT_LEAVE';
const BASE_URL_SECRET = 'https://synthetic-base-url.invalid/v1';
const ERROR_SECRET = 'SYNTHETIC_GEN_HOST_ERROR_SECRET';
const BUDGET_SECRET = 'SYNTHETIC_GEN_HOST_BUDGET_SECRET';
const WRONG_NONCE_REPLY = 'SYNTHETIC_GEN_WRONG_NONCE_REPLY';
const WRONG_ID_REPLY = 'SYNTHETIC_GEN_WRONG_ID_REPLY';
const SHAPE_VALUE_SECRET = 'SYNTHETIC_GEN_REJECTED_SHAPE_VALUE_MUST_NOT_LEAVE';
const SHAPE_NESTED_SECRET = 'SYNTHETIC_GEN_NESTED_SHAPE_VALUE_MUST_NOT_LEAVE';
const SHAPE_LIST_SECRET = 'SYNTHETIC_GEN_LIST_SHAPE_VALUE_MUST_NOT_LEAVE';
const FORBIDDEN = [PROMPT_A, PROMPT_B, USER_A, ASSISTANT_A, REPLY_A, REPLY_B, API_KEY_SECRET, BASE_URL_SECRET, ERROR_SECRET, BUDGET_SECRET, WRONG_NONCE_REPLY, WRONG_ID_REPLY, SHAPE_VALUE_SECRET, SHAPE_NESTED_SECRET, SHAPE_LIST_SECRET, 'STOP_SYNTHETIC_A', 'STOP_SYNTHETIC_B'];
const results = [];
const failures = [];
async function step(name, fn) {
  try { await fn(); results.push({ name, ok: true }); console.log('  PASS ' + name); }
  catch (error) { results.push({ name, ok: false }); failures.push(name + ': ' + (error?.message || error)); console.log('  FAIL ' + name + '\n    ' + String(error?.stack || error).split('\n').slice(0, 6).join('\n    ')); }
}

/** Browser-side host: listener is installed before the iframe exists. It never stores or prints payload values. */
function installGenerationHost({ fnKey, stateKey }) {
  var GRANT = 'itavern-stage-generation-grant';
  var REQUEST = 'itavern-stage-generation-request';
  var RESPONSE = 'itavern-stage-generation-response';
  var ALLOWED_KEYS = ['prompt', 'messages', 'temperature', 'top_p', 'max_tokens', 'stop'];
  window[fnKey] = function mount(config) {
    try { if (window[stateKey] && typeof window[stateKey].destroy === 'function') window[stateKey].destroy(); } catch (ignored) {}
    return new Promise(function (resolve) {
      var iframe = document.createElement('iframe');
      iframe.setAttribute('data-testid', 'card-stage-generation-rpc-probe');
      iframe.setAttribute('sandbox', 'allow-scripts');
      iframe.setAttribute('title', 'Synthetic generation RPC diagnostic');
      iframe.style.cssText = 'position:fixed;right:16px;bottom:16px;width:480px;height:300px;border:2px solid #7dd3fc;z-index:2147483647;';
      var events = [];
      var telemetry = [];
      var ack = null;
      var state = 'mounting';
      var settled = false;
      var snapshotSent = false;
      var executionSent = false;
      var timer = null;
      var lateTimers = [];
      var held = [];
      var seenIds = Object.create(null);
      var generation = { enabled: false, grantSent: 0, requestsReceived: 0, responsesSent: 0, okStatusResponses: 0, malformedRequests: 0, whileDisabled: 0, distinctRequestIds: 0, disallowedPayloadKeys: 0, payloadKeysObserved: [], outOfOrderSecondFirst: false };
      var mountedAt = performance.now();
      function copyGeneration() { return { enabled: generation.enabled, grantSent: generation.grantSent, requestsReceived: generation.requestsReceived, responsesSent: generation.responsesSent, okStatusResponses: generation.okStatusResponses, malformedRequests: generation.malformedRequests, whileDisabled: generation.whileDisabled, distinctRequestIds: generation.distinctRequestIds, disallowedPayloadKeys: generation.disallowedPayloadKeys, payloadKeysObserved: generation.payloadKeysObserved.slice(), outOfOrderSecondFirst: generation.outOfOrderSecondFirst }; }
      function result() { return { state: state, ack: ack, telemetry: telemetry.slice(), events: events.slice(), generation: copyGeneration(), elapsedMs: Math.round(performance.now() - mountedAt) }; }
      function destroy() {
        window.removeEventListener('message', onMessage);
        if (timer !== null) { clearTimeout(timer); timer = null; }
        for (var i = 0; i < lateTimers.length; i += 1) clearTimeout(lateTimers[i]);
        lateTimers = [];
        if (iframe.parentNode) iframe.remove();
        if (window[stateKey] && window[stateKey].destroy === destroy) window[stateKey] = null;
      }
      function finish() { if (settled) return; settled = true; if (timer !== null) { clearTimeout(timer); timer = null; } resolve(result()); }
      function post(message) { if (iframe.contentWindow) iframe.contentWindow.postMessage(message, '*'); }
      function sendRaw(message) { generation.responsesSent += 1; if (message.status === 'ok') generation.okStatusResponses += 1; post(message); }
      function respondOk(id, text) { sendRaw({ type: RESPONSE, nonce: config.nonce, id: id, status: 'ok', text: text }); }
      function respondFailure(id, status, message) {
        var frame = { type: RESPONSE, nonce: config.nonce, id: id, status: status };
        if (typeof message === 'string') frame.message = message;
        sendRaw(frame);
      }
      function respond(data) {
        var behavior = config.behavior || 'none';
        var id = data.id;
        if (behavior === 'ok') { respondOk(id, typeof config.text === 'string' ? config.text : 'SYNTHETIC_GEN_DEFAULT_REPLY'); return; }
        if (behavior === 'fixed-response') {
          var fixed = config.response && typeof config.response === 'object' ? config.response : { status: 'ok', text: 'SYNTHETIC_GEN_DEFAULT_REPLY' };
          if (fixed.status === 'ok') respondOk(id, fixed.text); else respondFailure(id, fixed.status, fixed.message);
          return;
        }
        if (behavior === 'failure') { respondFailure(id, config.status, config.message); return; }
        if (behavior === 'out-of-order') {
          held.push(data);
          if (held.length === 2) {
            var texts = Array.isArray(config.texts) ? config.texts : [];
            respondOk(held[1].id, typeof texts[1] === 'string' ? texts[1] : 'SYNTHETIC_GEN_DEFAULT_REPLY');
            respondOk(held[0].id, typeof texts[0] === 'string' ? texts[0] : 'SYNTHETIC_GEN_DEFAULT_REPLY');
            generation.outOfOrderSecondFirst = true;
          }
          return;
        }
        if (behavior === 'invalid-sequence') {
          sendRaw({ type: RESPONSE, nonce: '0'.repeat(64), id: id, status: 'ok', text: 'SYNTHETIC_GEN_WRONG_NONCE_REPLY' });
          sendRaw({ type: RESPONSE, nonce: config.nonce, id: 'g-wrong-id', status: 'ok', text: 'SYNTHETIC_GEN_WRONG_ID_REPLY' });
          respondOk(id, typeof config.text === 'string' ? config.text : 'SYNTHETIC_GEN_DEFAULT_REPLY');
          return;
        }
        if (behavior === 'late-timeout') {
          var late = setTimeout(function () { respondOk(id, typeof config.text === 'string' ? config.text : 'SYNTHETIC_GEN_DEFAULT_REPLY'); }, typeof config.lateMs === 'number' ? config.lateMs : 350);
          lateTimers.push(late);
          return;
        }
        if (behavior === 'revoke') {
          post({ type: GRANT, nonce: config.nonce, enabled: false });
          respondOk(id, typeof config.text === 'string' ? config.text : 'SYNTHETIC_GEN_DEFAULT_REPLY');
          return;
        }
        if (behavior === 'none') return;
        throw new Error('unknown synthetic generation behavior');
      }
      function onMessage(event) {
        if (!iframe.contentWindow || event.source !== iframe.contentWindow) return;
        var data = event.data;
        if (!data || typeof data !== 'object') return;
        if (data.nonce !== config.nonce) return;
        var type = typeof data.type === 'string' ? data.type.slice(0, 80) : '';
        if (/^itavern-stage-[a-z-]+$/.test(type) && events.length < 64) events.push({ type: type, nonceMatches: true });
        if (type === REQUEST) {
          generation.requestsReceived += 1;
          var validId = typeof data.id === 'string' && /^[A-Za-z0-9_-]{1,96}$/.test(data.id);
          var payload = data.payload;
          if (!validId || !payload || typeof payload !== 'object' || Array.isArray(payload)) { generation.malformedRequests += 1; return; }
          if (seenIds[data.id] !== true) { seenIds[data.id] = true; generation.distinctRequestIds += 1; }
          var keys = Object.keys(payload);
          if (keys.some(function (key) { return ALLOWED_KEYS.indexOf(key) < 0; })) generation.disallowedPayloadKeys += 1;
          if (generation.payloadKeysObserved.length < 12) generation.payloadKeysObserved.push(keys.filter(function (key) { return ALLOWED_KEYS.indexOf(key) >= 0; }).sort());
          // The payload is deliberately not inspected beyond allowlisted key names; only the synthetic host fixture answers.
          if (!generation.enabled) { generation.whileDisabled += 1; return; }
          respond(data);
          return;
        }
        if (type === 'itavern-stage-ready' && !snapshotSent) {
          snapshotSent = true;
          post({ type: 'itavern-stage-snapshot', nonce: config.nonce, snapshot: config.snapshot });
        } else if (type === 'itavern-stage-rendered' && !executionSent) {
          executionSent = true;
          if (config.grant && config.grant.enabled === true) {
            generation.enabled = true; generation.grantSent += 1;
            var grant = { type: GRANT, nonce: config.nonce, enabled: true };
            if (Number.isInteger(config.grant.maxOutputChars)) grant.maxOutputChars = config.grant.maxOutputChars;
            if (Number.isInteger(config.grant.timeoutMs)) grant.timeoutMs = config.grant.timeoutMs;
            post(grant);
          }
          post(config.packet);
        } else if (type === 'itavern-stage-telemetry') {
          if (telemetry.length < 8) telemetry.push(data);
        } else if (type === 'itavern-stage-facade-result' && ack === null && !settled) {
          ack = data; state = 'observing';
          if (timer !== null) { clearTimeout(timer); timer = null; }
          timer = setTimeout(function () { if (settled) return; timer = null; if (state === 'observing') state = 'complete'; finish(); }, typeof config.observeMs === 'number' ? config.observeMs : 800);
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

function probeScript(body) {
  return [
    '(function () {',
    "  var p = window.__genProbe = { outcomes: {}, done: false, getterCalled: false, pollutedPrototype: false };",
    "  var PROMPT_A = '" + PROMPT_A + "';",
    "  var PROMPT_B = '" + PROMPT_B + "';",
    "  var USER_A = '" + USER_A + "';",
    "  var ASSISTANT_A = '" + ASSISTANT_A + "';",
    "  var REPLY_A = '" + REPLY_A + "';",
    "  var REPLY_B = '" + REPLY_B + "';",
    '  function capture(key, promise, expected) {',
    "    p.outcomes[key] = 'pending';",
    "    Promise.resolve(promise).then(function (value) {",
    "      if (typeof value === 'string') p.outcomes[key] = { ok: true, kind: 'string', length: value.length, matched: value === expected };",
    "      else p.outcomes[key] = { ok: true, kind: typeof value };",
    '    }, function (error) {',
    "      p.outcomes[key] = { ok: false, isError: error instanceof Error, name: error instanceof Error ? error.name : typeof error, code: error && error.code, status: error && error.status, api: error && error.api, message: error instanceof Error ? error.message : 'non-error' };",
    '    });',
    '  }',
    '  function attempt(key, thunk, expected) {',
    '    try { capture(key, thunk(), expected || ""); }',
    '    catch (error) { p.outcomes[key] = { ok: false, syncThrow: true, name: error && error.name, code: error && error.code, status: error && error.status }; }',
    '  }',
    body,
    '})();',
  ].join('\n');
}

const SCRIPT_NO_GRANT = probeScript([
  "  attempt('tavernRaw', function () { return TavernHelper.generateRaw({ prompt: PROMPT_A, temperature: 0.2 }); });",
  "  attempt('bareRaw', function () { return generateRaw({ prompt: PROMPT_A }); });",
  "  attempt('sillyRaw', function () { return SillyTavern.generateRaw({ prompt: PROMPT_A }); });",
  "  attempt('tavernGenerate', function () { return TavernHelper.generate(PROMPT_A); });",
  '  p.done = true;',
].join('\n'));

const INVALID_KEYS = ['missing', 'twoArgs', 'functionValue', 'getter', 'cyclic', 'inheritedPrototype', 'pollutedProtoKey', 'apiKey', 'baseUrl', 'systemRole', 'extraMessageKey', 'bothPromptAndMessages', 'oversizePrompt', 'badTopP', 'badMaxTokens', 'symbolKey', 'stopNumber'];
const SCRIPT_INVALID_OPTIONS = probeScript([
  "  attempt('missing', function () { return TavernHelper.generateRaw(); });",
  "  attempt('twoArgs', function () { return TavernHelper.generateRaw({ prompt: PROMPT_A }, {}); });",
  "  attempt('functionValue', function () { return TavernHelper.generateRaw({ prompt: PROMPT_A, temperature: function () {} }); });",
  '  var withGetter = {};',
  "  Object.defineProperty(withGetter, 'prompt', { enumerable: true, get: function () { p.getterCalled = true; return PROMPT_A; } });",
  "  attempt('getter', function () { return TavernHelper.generateRaw(withGetter); });",
  "  var cyclic = { prompt: PROMPT_A }; cyclic.self = cyclic;",
  "  attempt('cyclic', function () { return TavernHelper.generateRaw(cyclic); });",
  "  var inherited = Object.create({ prompt: PROMPT_A });",
  "  attempt('inheritedPrototype', function () { return TavernHelper.generateRaw(inherited); });",
  "  var polluted = JSON.parse('{\"prompt\":\"SYNTHETIC_PROMPT_VALID_FOR_REJECTION\",\"__proto__\":{\"polluted\":true}}');",
  "  attempt('pollutedProtoKey', function () { return TavernHelper.generateRaw(polluted); });",
  "  p.pollutedPrototype = ({}).polluted === true || Object.prototype.polluted === true;",
  "  attempt('apiKey', function () { return TavernHelper.generateRaw({ prompt: PROMPT_A, api_key: '" + API_KEY_SECRET + "' }); });",
  "  attempt('baseUrl', function () { return TavernHelper.generateRaw({ prompt: PROMPT_A, base_url: '" + BASE_URL_SECRET + "' }); });",
  "  attempt('systemRole', function () { return TavernHelper.generateRaw({ messages: [{ role: 'system', content: PROMPT_A }] }); });",
  "  attempt('extraMessageKey', function () { return TavernHelper.generateRaw({ messages: [{ role: 'user', content: USER_A, name: 'synthetic' }] }); });",
  "  attempt('bothPromptAndMessages', function () { return TavernHelper.generateRaw({ prompt: PROMPT_A, messages: [{ role: 'user', content: USER_A }] }); });",
  "  attempt('oversizePrompt', function () { return TavernHelper.generateRaw({ prompt: 'S'.repeat(262145) }); });",
  "  attempt('badTopP', function () { return TavernHelper.generateRaw({ prompt: PROMPT_A, top_p: 1.5 }); });",
  "  attempt('badMaxTokens', function () { return TavernHelper.generateRaw({ prompt: PROMPT_A, max_tokens: 1.5 }); });",
  '  var withSymbol = { prompt: PROMPT_A }; withSymbol[Symbol("synthetic")] = 1;',
  "  attempt('symbolKey', function () { return TavernHelper.generateRaw(withSymbol); });",
  "  attempt('stopNumber', function () { return TavernHelper.generateRaw({ prompt: PROMPT_A, stop: 7 }); });",
  '  p.done = true;',
].join('\n'));

const SCRIPT_REJECTION_SHAPES = probeScript([
  "  var sensitiveKeys = { prompt: PROMPT_A, api_key: '" + API_KEY_SECRET + "', access_token: '" + SHAPE_VALUE_SECRET + "', password: '" + SHAPE_VALUE_SECRET + "', cookie: '" + SHAPE_VALUE_SECRET + "', authorization: '" + SHAPE_VALUE_SECRET + "', request_headers: {}, base_url: '" + BASE_URL_SECRET + "' };",
  "  attempt('sensitiveKeys', function () { return TavernHelper.generateRaw(sensitiveKeys); });",
  "  attempt('nonIdentifierKey', function () { return TavernHelper.generateRaw({ prompt: PROMPT_A, 'not a name': '" + SHAPE_VALUE_SECRET + "' }); });",
  "  var manyKeys = { prompt: PROMPT_A };",
  "  for (var i = 0; i < 45; i += 1) manyKeys['option_' + i] = '" + SHAPE_VALUE_SECRET + "';",
  "  attempt('manyKeys', function () { return TavernHelper.generateRaw(manyKeys); });",
  "  var kinds = { prompt: PROMPT_A, flag: true, count: 7, missing: undefined, nested: { hidden: '" + SHAPE_NESTED_SECRET + "' }, list: ['" + SHAPE_LIST_SECRET + "'], callback: function () { return '" + SHAPE_VALUE_SECRET + "'; }, nil: null };",
  "  attempt('kinds', function () { return TavernHelper.generateRaw(kinds); });",
  '  p.done = true;',
].join('\n'));

const SCRIPT_SUCCESS_CONCURRENT = probeScript([
  "  attempt('firstPrompt', function () { return TavernHelper.generateRaw({ prompt: PROMPT_A, temperature: 0.3, top_p: 0.9, max_tokens: 64, stop: ['STOP_SYNTHETIC_A', 'STOP_SYNTHETIC_B'] }); }, REPLY_A);",
  "  attempt('secondMessages', function () { return TavernHelper.generateRaw({ messages: [{ role: 'user', content: USER_A }, { role: 'assistant', content: ASSISTANT_A }], stop: 'STOP_SYNTHETIC_A' }); }, REPLY_B);",
  "  attempt('bareRaw', function () { return generateRaw({ prompt: PROMPT_A }); });",
  "  attempt('tavernGenerate', function () { return TavernHelper.generate(PROMPT_A); });",
  "  attempt('sillyRaw', function () { return SillyTavern.generateRaw({ prompt: PROMPT_A }); });",
  '  p.done = true;',
].join('\n'));

const SCRIPT_SINGLE = probeScript([
  "  attempt('single', function () { return TavernHelper.generateRaw({ prompt: PROMPT_A }); }, REPLY_A);",
  '  p.done = true;',
].join('\n'));

const SCRIPT_LIMIT_CONCURRENT = probeScript([
  '  for (var i = 0; i < 5; i += 1) {',
  '    (function (index) {',
  "      attempt('call' + index, function () { return TavernHelper.generateRaw({ prompt: PROMPT_A }); }, REPLY_A);",
  '    })(i);',
  '  }',
  '  p.done = true;',
].join('\n'));

const SCRIPT_LIMIT_TOTAL = probeScript([
  '  (async function () {',
  '    for (var i = 0; i < 9; i += 1) {',
  "      var promise = TavernHelper.generateRaw({ prompt: PROMPT_A });",
  "      capture('seq' + i, promise, REPLY_A);",
  '      try { await promise; } catch (error) { /* outcome captured above */ }',
  '    }',
  '    p.done = true;',
  '  })();',
].join('\n'));

function newSnapshot() {
  return { kind: 'card-stage.snapshot', readOnly: true, protocolVersion: '1', character: { name: 'Synthetic generation RPC character' }, persona: {}, chat: { title: 'Synthetic generation RPC chat', messages: [] }, variables: { chat: {} }, lorebook: { books: [], totalEntries: 0, returnedEntries: 0 } };
}

async function main() {
  assert.ok(EDGE, 'No Edge executable; set BROWSER_PATH');
  await step('static: protocol names and fixed frame limits are exported; bootstrap carries no probe or prompt text', async () => {
    assert.equal(CARD_STAGE_FACADE_GENERATION_GRANT_TYPE, 'itavern-stage-generation-grant');
    assert.equal(CARD_STAGE_FACADE_GENERATION_REQUEST_TYPE, 'itavern-stage-generation-request');
    assert.equal(CARD_STAGE_FACADE_GENERATION_RESPONSE_TYPE, 'itavern-stage-generation-response');
    assert.deepEqual({ ...CARD_STAGE_FACADE_GENERATION_LIMITS }, { maxPending: 4, maxRequestsPerGrant: 8, defaultMaxOutputChars: 100000, maxOutputChars: 100000, defaultTimeoutMs: 60000, minTimeoutMs: 50, maxTimeoutMs: 60000, maxInputBytes: 262144, maxMessages: 64, maxStopSequences: 4 });
    assert.deepEqual({ ...CARD_STAGE_FACADE_GENERATION_REJECTION_LIMITS }, { records: 16, keys: 40, nameLength: 64, reasonLength: 96 });
    const nonce = randomBytes(32).toString('hex');
    const snapshot = newSnapshot();
    const srcdoc = buildCardStageFacadeSrcdoc(nonce, snapshot, [{ id: 'synthetic-gen', name: 'SyntheticGeneration', source: SCRIPT_NO_GRANT }]);
    for (const forbidden of FORBIDDEN) assert.ok(!srcdoc.includes(forbidden), 'bootstrap leaked a synthetic probe value');
    assert.ok(srcdoc.includes('itavern-stage-generation-grant') && srcdoc.includes('itavern-stage-generation-request') && srcdoc.includes('itavern-stage-generation-response'));
    assert.ok(srcdoc.includes("default-src 'none'") && srcdoc.includes("connect-src 'none'"));
  });

  const server = http.createServer((request, response) => {
    if (request.method === 'GET' && request.url === '/') {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      response.end('<!doctype html><html><head><meta charset="utf-8"><title>Synthetic generation RPC host</title></head><body><main>Synthetic generation RPC host only.</main></body></html>');
    } else { response.writeHead(404); response.end(); }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const base = 'http://127.0.0.1:' + server.address().port;
  let browser = null;
  try {
    browser = await chromium.launch({ headless: true, executablePath: EDGE, args: ['--disable-gpu', '--disable-background-networking'] });
    const context = await browser.newContext({ viewport: { width: 1200, height: 800 }, deviceScaleFactor: 1 });
    const network = [];
    context.on('request', (request) => { try { const url = new URL(request.url()); if (url.protocol === 'http:' || url.protocol === 'https:') network.push(url.origin + url.pathname); } catch { /* ignore opaque */ } });
    const page = await context.newPage(); page.setDefaultTimeout(15000);
    page.on('dialog', (dialog) => { dialog.dismiss().catch(() => {}); });
    await page.goto(base + '/', { waitUntil: 'domcontentloaded' });
    await page.evaluate(installGenerationHost, { fnKey: HOST_FN, stateKey: HOST_STATE });

    async function runCase(caseConfig) {
      const nonce = randomBytes(32).toString('hex');
      const snapshot = newSnapshot();
      const scripts = [{ id: 'synthetic-generation-probe', name: 'SyntheticGenerationRpcProbe', source: caseConfig.script }];
      const srcdoc = buildCardStageFacadeSrcdoc(nonce, snapshot, scripts);
      const packet = buildCardStageFacadePacket(nonce, scripts);
      const result = await page.evaluate(({ fnKey, cfg }) => window[fnKey](cfg), { fnKey: HOST_FN, cfg: { nonce, srcdoc, snapshot, packet, timeoutMs: 8000, observeMs: caseConfig.observeMs || 800, grant: caseConfig.grant, behavior: caseConfig.behavior, text: caseConfig.text, texts: caseConfig.texts, response: caseConfig.response, status: caseConfig.status, message: caseConfig.message, lateMs: caseConfig.lateMs } });
      assert.equal(result.state, 'complete', 'host mount completed');
      assert.ok(result.ack, 'facade ACK received');
      assert.deepEqual(result.ack.counts, { received: 1, executed: 1, failed: 0 }, 'synthetic probe script executed without syntax/runtime error');
      let frameProbe = null;
      const observer = await page.locator(FRAME_SELECTOR).elementHandle();
      const frame = await observer.contentFrame();
      if (frame) frameProbe = await frame.evaluate(() => ({ probe: window.__genProbe, phase: document.documentElement.getAttribute('data-stage-facade-phase') }));
      assert.ok(frameProbe && frameProbe.probe, 'frame probe observable');
      assert.equal(frameProbe.probe.done, true, 'probe reached done');
      assert.equal(frameProbe.phase, 'complete', 'frame phase complete');
      const latestTelemetry = result.telemetry.at(-1) || null;
      const latestFacade = latestTelemetry?.hostFacade || result.ack.hostFacade || null;
      assert.ok(latestFacade, 'host facade diagnostics present');
      const diagnostics = latestFacade.generation;
      assert.ok(diagnostics && typeof diagnostics === 'object', 'generation diagnostics present');
      const helper = (latestFacade.apiCalls?.calls || []).find((call) => call.name === 'TavernHelper.generateRaw') || null;
      const serialized = JSON.stringify({ ack: result.ack, telemetry: result.telemetry, events: result.events, frameProbe: frameProbe.probe, hostGeneration: result.generation });
      for (const forbidden of FORBIDDEN) assert.equal(serialized.includes(forbidden), false, 'diagnostics leaked a synthetic prompt/reply/host error value');
      const sanitizedTelemetry = latestTelemetry ? sanitizeTelemetry(latestTelemetry, nonce) : null;
      assert.ok(sanitizedTelemetry && sanitizedTelemetry.hostFacade && sanitizedTelemetry.hostFacade.generation, 'host sanitizer accepts frame generation diagnostics');
      return { result, frameProbe: frameProbe.probe, diagnostics, helper, generation: result.generation, serialized, nonce, latestTelemetry, sanitizedGeneration: sanitizedTelemetry.hostFacade.generation };
    }

    await step('no grant: TavernHelper.generateRaw, bare generateRaw, SillyTavern.generateRaw and generate keep the structured unavailable rejection; nothing is posted', async () => {
      const run = await runCase({ script: SCRIPT_NO_GRANT, behavior: 'ok', text: REPLY_A });
      for (const key of ['tavernRaw', 'bareRaw', 'sillyRaw', 'tavernGenerate']) {
        const outcome = run.frameProbe.outcomes[key];
        assert.equal(outcome.ok, false, key + ' rejected'); assert.equal(outcome.name, 'TavernHelperUnavailableError', key); assert.equal(outcome.code, 'ITA_HOST_API_UNAVAILABLE', key); assert.equal(outcome.isError, true, key);
      }
      assert.equal(run.frameProbe.outcomes.tavernRaw.api, 'TavernHelper.generateRaw');
      assert.equal(run.frameProbe.outcomes.bareRaw.api, 'generateRaw');
      assert.equal(run.frameProbe.outcomes.sillyRaw.api, 'SillyTavern.generateRaw');
      assert.equal(run.frameProbe.outcomes.tavernGenerate.api, 'TavernHelper.generate');
      assert.equal(run.generation.enabled, false); assert.equal(run.generation.grantSent, 0); assert.equal(run.generation.requestsReceived, 0);
      assert.equal(run.diagnostics.granted, false); assert.equal(run.diagnostics.requests, 0); assert.equal(run.diagnostics.succeeded, 0);
      assert.equal(run.helper.count, 1); assert.equal(run.helper.rejected, 1); assert.equal(run.helper.succeeded, 0);
      assert.deepEqual(run.result.telemetry.map((entry) => entry.type), ['itavern-stage-telemetry', 'itavern-stage-telemetry']);
    });

    await step('granted validation: functions, getters, cycles, wrong prototypes, prototype-pollution keys, API keys/base URLs, roles, oversize input and bad numeric options reject before postMessage', async () => {
      const run = await runCase({ script: SCRIPT_INVALID_OPTIONS, grant: { enabled: true }, behavior: 'ok', text: REPLY_A });
      for (const key of INVALID_KEYS) {
        const outcome = run.frameProbe.outcomes[key];
        assert.deepEqual({ ok: outcome.ok, isError: outcome.isError, name: outcome.name, code: outcome.code, status: outcome.status }, { ok: false, isError: true, name: 'TavernHelperGenerationError', code: 'ITA_GENERATION_INVALID_ARGUMENTS', status: 'error' }, key + ' normalized invalid arguments');
      }
      for (const key of ['oversizePrompt', 'badTopP', 'badMaxTokens']) assert.equal(run.frameProbe.outcomes[key].code, 'ITA_GENERATION_INVALID_ARGUMENTS', key);
      assert.equal(run.frameProbe.getterCalled, false, 'getter was never invoked'); assert.equal(run.frameProbe.pollutedPrototype, false, 'prototype was not polluted');
      assert.equal(run.generation.requestsReceived, 0, 'no rejected option reached the host'); assert.equal(run.generation.responsesSent, 0);
      assert.equal(run.diagnostics.granted, true); assert.equal(run.diagnostics.requests, 0); assert.equal(run.diagnostics.inFlight, 0); assert.equal(run.diagnostics.invalidArguments, INVALID_KEYS.length); assert.equal(run.diagnostics.succeeded, 0); assert.equal(run.diagnostics.rejected, 0);
      assert.equal(run.helper.count, INVALID_KEYS.length); assert.equal(run.helper.rejected, INVALID_KEYS.length); assert.equal(run.helper.succeeded, 0);
      assert.deepEqual(run.diagnostics.generateRawRejections, [
        { reason: 'argumentCount', keys: [], count: 0 },
        { reason: 'argumentCount', keys: [{ name: 'prompt', kind: 'string' }], count: 1 },
        { reason: 'invalidValue:temperature', keys: [{ name: 'prompt', kind: 'string' }, { name: 'temperature', kind: 'function' }], count: 2 },
        { reason: 'accessorProperty:prompt', keys: [{ name: 'prompt', kind: 'other' }], count: 1 },
        { reason: 'circular', keys: [{ name: 'prompt', kind: 'string' }, { name: 'self', kind: 'object' }], count: 2 },
        { reason: 'nonPlainRecord', keys: [], count: 0 },
        { reason: 'unsupportedKeyName:__proto__', keys: [{ name: 'prompt', kind: 'string' }, { name: '__proto__', kind: 'object' }], count: 2 },
        { reason: 'forbiddenKey', keys: [{ name: 'prompt', kind: 'string' }], count: 2 },
        { reason: 'forbiddenKey', keys: [{ name: 'prompt', kind: 'string' }], count: 2 },
        { reason: 'invalidMessageRole', keys: [{ name: 'messages', kind: 'array' }], count: 1 },
        { reason: 'unsupportedKeyName:name', keys: [{ name: 'messages', kind: 'array' }], count: 1 },
        { reason: 'conflictingInput', keys: [{ name: 'prompt', kind: 'string' }, { name: 'messages', kind: 'array' }], count: 2 },
        { reason: 'inputTooLarge', keys: [{ name: 'prompt', kind: 'string' }], count: 1 },
        { reason: 'invalidValue:top_p', keys: [{ name: 'prompt', kind: 'string' }, { name: 'top_p', kind: 'number' }], count: 2 },
        { reason: 'invalidValue:max_tokens', keys: [{ name: 'prompt', kind: 'string' }], count: 2 },
        { reason: 'symbolKey', keys: [{ name: 'prompt', kind: 'string' }], count: 1 },
      ], 'bounded rejection shapes carry only sanitized reasons, safe key names and value kinds');
      assert.deepEqual(run.sanitizedGeneration.generateRawRejections, run.diagnostics.generateRawRejections, 'host sanitizer preserves only the sanitized rejection shapes');
    });

    await step('rejection shapes: sensitive/non-identifier names are omitted, kinds are coarse, counts stay exact and host telemetry drops injected fields and secrets', async () => {
      const run = await runCase({ script: SCRIPT_REJECTION_SHAPES, grant: { enabled: true }, behavior: 'ok', text: REPLY_A });
      const entries = run.diagnostics.generateRawRejections;
      assert.equal(entries.length, 4);
      assert.deepEqual(entries[0], { reason: 'forbiddenKey', keys: [{ name: 'prompt', kind: 'string' }], count: 8 });
      assert.deepEqual(entries[1], { reason: 'unsupportedKeyName', keys: [{ name: 'prompt', kind: 'string' }], count: 2 });
      assert.equal(entries[2].reason, 'tooManyKeys'); assert.equal(entries[2].count, 46); assert.equal(entries[2].keys.length, 40);
      assert.deepEqual(entries[2].keys[0], { name: 'prompt', kind: 'string' });
      assert.equal(entries[2].keys.some((key) => !/^option_\d+$/.test(key.name) && key.name !== 'prompt'), false);
      assert.deepEqual(entries[3], {
        reason: 'unsupportedKeyName:flag', count: 8,
        keys: [{ name: 'prompt', kind: 'string' }, { name: 'flag', kind: 'boolean' }, { name: 'count', kind: 'number' }, { name: 'missing', kind: 'undefined' }, { name: 'nested', kind: 'object' }, { name: 'list', kind: 'array' }, { name: 'callback', kind: 'function' }, { name: 'nil', kind: 'object' }],
      });
      assert.deepEqual(run.sanitizedGeneration.generateRawRejections, entries);
      const malicious = structuredClone(run.latestTelemetry);
      malicious.hostFacade.generation.generateRawRejections = [
        { reason: 'unsupportedKeyName:ordered_prompts', count: 8, note: SHAPE_VALUE_SECRET, keys: [{ name: 'ordered_prompts', kind: 'array', value: SHAPE_VALUE_SECRET }, { name: 'api_key', kind: 'string' }, { name: 'access_token', kind: 'string' }, { name: 'bad name', kind: 'string' }, { name: 'kind_checked', kind: 'secret-kind' }, { name: 'prompt', kind: 'string', raw: SHAPE_VALUE_SECRET }] },
        { reason: 'invalidValue:prompt', count: 0, keys: [{ name: 'prompt', kind: 'string' }], value: SHAPE_VALUE_SECRET },
        { reason: 'unsupportedKeyName:api_key', count: 1, keys: [], value: SHAPE_VALUE_SECRET },
        { reason: SHAPE_VALUE_SECRET, count: 0, keys: [] },
        { reason: 'circular', count: 1, keys: [{ name: 'prompt', kind: 'string' }] },
      ];
      const clean = sanitizeTelemetry(malicious, run.nonce);
      assert.ok(clean && clean.hostFacade && clean.hostFacade.generation);
      assert.deepEqual(clean.hostFacade.generation.generateRawRejections, [
        { reason: 'unsupportedKeyName:ordered_prompts', keys: [{ name: 'ordered_prompts', kind: 'array' }, { name: 'prompt', kind: 'string' }], count: 8 },
        { reason: 'circular', keys: [{ name: 'prompt', kind: 'string' }], count: 1 },
      ]);
      const cleanText = JSON.stringify(clean);
      for (const forbidden of FORBIDDEN) assert.equal(cleanText.includes(forbidden), false, 'sanitized generation diagnostics leaked a synthetic value');
      for (const field of ['"value":', '"raw":', '"note":', '"api_key":', '"access_token":', '"secret-kind"']) assert.equal(cleanText.includes(field), false, 'sanitized generation diagnostics retained an unexpected field: ' + field);
    });

    await step('granted success + concurrency: two out-of-order responses resolve the matching strings; only TavernHelper.generateRaw is enabled and the forwarded payload uses whitelisted keys', async () => {
      const run = await runCase({ script: SCRIPT_SUCCESS_CONCURRENT, grant: { enabled: true }, behavior: 'out-of-order', texts: [REPLY_A, REPLY_B] });
      assert.deepEqual(run.frameProbe.outcomes.firstPrompt, { ok: true, kind: 'string', length: REPLY_A.length, matched: true });
      assert.deepEqual(run.frameProbe.outcomes.secondMessages, { ok: true, kind: 'string', length: REPLY_B.length, matched: true });
      for (const key of ['bareRaw', 'tavernGenerate', 'sillyRaw']) { const outcome = run.frameProbe.outcomes[key]; assert.equal(outcome.ok, false, key); assert.equal(outcome.code, 'ITA_HOST_API_UNAVAILABLE', key); }
      assert.equal(run.generation.requestsReceived, 2); assert.equal(run.generation.distinctRequestIds, 2); assert.equal(run.generation.responsesSent, 2); assert.equal(run.generation.outOfOrderSecondFirst, true); assert.equal(run.generation.disallowedPayloadKeys, 0); assert.equal(run.generation.malformedRequests, 0);
      assert.deepEqual(run.generation.payloadKeysObserved, [['max_tokens', 'prompt', 'stop', 'temperature', 'top_p'], ['messages', 'stop']]);
      assert.equal(run.diagnostics.granted, true); assert.equal(run.diagnostics.grantsReceived, 1); assert.equal(run.diagnostics.requests, 2); assert.equal(run.diagnostics.succeeded, 2); assert.equal(run.diagnostics.rejected, 0); assert.equal(run.diagnostics.inFlight, 0); assert.equal(run.diagnostics.invalidResponses, 0); assert.equal(run.diagnostics.ignoredResponses, 0);
      assert.equal(run.helper.count, 2); assert.equal(run.helper.succeeded, 2); assert.equal(run.helper.rejected, 0); assert.equal(run.helper.returnedMessageCount, 0);
      assert.deepEqual(run.helper.signatures.map((signature) => ({ argCount: signature.argCount, types: signature.types, count: signature.count })), [{ argCount: 1, types: ['object'], count: 2 }]);
    });

    await step('response filtering: wrong nonce and wrong id are ignored while the matching pending id still resolves with the bounded string', async () => {
      const run = await runCase({ script: SCRIPT_SINGLE, grant: { enabled: true }, behavior: 'invalid-sequence', text: REPLY_A });
      assert.deepEqual(run.frameProbe.outcomes.single, { ok: true, kind: 'string', length: REPLY_A.length, matched: true });
      assert.equal(run.generation.requestsReceived, 1); assert.equal(run.generation.responsesSent, 3);
      assert.equal(run.diagnostics.requests, 1); assert.equal(run.diagnostics.succeeded, 1); assert.equal(run.diagnostics.rejected, 0); assert.equal(run.diagnostics.ignoredResponses, 2); assert.equal(run.diagnostics.invalidResponses, 0); assert.equal(run.diagnostics.inFlight, 0);
    });

    await step('response validation: oversize string and non-string text for a live id reject with a fixed invalid-response error and clear the pending entry', async () => {
      const oversize = await runCase({ script: SCRIPT_SINGLE, grant: { enabled: true, maxOutputChars: 16 }, behavior: 'fixed-response', response: { status: 'ok', text: 'X'.repeat(17) } });
      const oversizeOutcome = oversize.frameProbe.outcomes.single;
      assert.deepEqual({ ok: oversizeOutcome.ok, isError: oversizeOutcome.isError, name: oversizeOutcome.name, code: oversizeOutcome.code, status: oversizeOutcome.status, message: oversizeOutcome.message }, { ok: false, isError: true, name: 'TavernHelperGenerationError', code: 'ITA_GENERATION_INVALID_RESPONSE', status: 'error', message: 'ITA generation invalid response' });
      assert.equal(oversize.diagnostics.maxOutputChars, 16); assert.equal(oversize.diagnostics.requests, 1); assert.equal(oversize.diagnostics.succeeded, 0); assert.equal(oversize.diagnostics.rejected, 1); assert.equal(oversize.diagnostics.invalidResponses, 1); assert.equal(oversize.diagnostics.inFlight, 0);
      assert.equal(oversize.generation.requestsReceived, 1); assert.equal(oversize.generation.responsesSent, 1);
      const nonString = await runCase({ script: SCRIPT_SINGLE, grant: { enabled: true }, behavior: 'fixed-response', response: { status: 'ok', text: 12345 } });
      const nonStringOutcome = nonString.frameProbe.outcomes.single;
      assert.equal(nonStringOutcome.ok, false); assert.equal(nonStringOutcome.code, 'ITA_GENERATION_INVALID_RESPONSE'); assert.equal(nonStringOutcome.status, 'error');
      assert.equal(nonString.diagnostics.rejected, 1); assert.equal(nonString.diagnostics.invalidResponses, 1); assert.equal(nonString.diagnostics.succeeded, 0); assert.equal(nonString.diagnostics.inFlight, 0);
    });

    await step('host failure statuses normalize to fixed structured errors: error, budget_exceeded and host-reported timeout never echo host message text', async () => {
      const expectations = [
        { status: 'error', message: ERROR_SECRET, code: 'ITA_GENERATION_FAILED', fixed: 'ITA generation failed', counter: 'hostErrors' },
        { status: 'budget_exceeded', message: BUDGET_SECRET, code: 'ITA_GENERATION_BUDGET_EXCEEDED', fixed: 'ITA generation budget exceeded', counter: 'budgetExceeded' },
        { status: 'timeout', message: 'SYNTHETIC_GEN_HOST_TIMEOUT_TEXT', code: 'ITA_GENERATION_TIMEOUT', fixed: 'ITA generation timed out', counter: 'timedOut' },
      ];
      for (const expected of expectations) {
        const run = await runCase({ script: SCRIPT_SINGLE, grant: { enabled: true }, behavior: 'failure', status: expected.status, message: expected.message });
        const outcome = run.frameProbe.outcomes.single;
        assert.deepEqual({ ok: outcome.ok, isError: outcome.isError, name: outcome.name, code: outcome.code, status: outcome.status, message: outcome.message }, { ok: false, isError: true, name: 'TavernHelperGenerationError', code: expected.code, status: expected.status, message: expected.fixed }, expected.status + ' normalized');
        assert.equal(run.diagnostics[expected.counter], 1, expected.counter); assert.equal(run.diagnostics.rejected, 1); assert.equal(run.diagnostics.requests, 1); assert.equal(run.diagnostics.inFlight, 0); assert.equal(run.diagnostics.ignoredResponses, 0);
        assert.equal(run.generation.responsesSent, 1);
      }
    });

    await step('local timeout and revocation: an unanswered request times out, a late response is ignored, and revoke cancels pending work then disables the capability', async () => {
      const timedOut = await runCase({ script: SCRIPT_SINGLE, grant: { enabled: true, timeoutMs: 120 }, behavior: 'late-timeout', lateMs: 350, text: REPLY_A });
      const late = timedOut.frameProbe.outcomes.single;
      assert.deepEqual({ ok: late.ok, code: late.code, status: late.status, message: late.message }, { ok: false, code: 'ITA_GENERATION_TIMEOUT', status: 'timeout', message: 'ITA generation timed out' });
      assert.equal(timedOut.diagnostics.timeoutMs, 120); assert.equal(timedOut.diagnostics.timedOut, 1); assert.equal(timedOut.diagnostics.rejected, 1); assert.equal(timedOut.diagnostics.succeeded, 0); assert.equal(timedOut.diagnostics.ignoredResponses, 1); assert.equal(timedOut.diagnostics.inFlight, 0);
      assert.equal(timedOut.generation.requestsReceived, 1); assert.equal(timedOut.generation.responsesSent, 1);
      const revoked = await runCase({ script: SCRIPT_SINGLE, grant: { enabled: true }, behavior: 'revoke', text: REPLY_A });
      const cancelled = revoked.frameProbe.outcomes.single;
      assert.deepEqual({ ok: cancelled.ok, code: cancelled.code, status: cancelled.status, message: cancelled.message }, { ok: false, code: 'ITA_GENERATION_CANCELLED', status: 'cancelled', message: 'ITA generation cancelled' });
      assert.equal(revoked.diagnostics.granted, false); assert.equal(revoked.diagnostics.revocations, 1); assert.equal(revoked.diagnostics.cancelled, 1); assert.equal(revoked.diagnostics.rejected, 1); assert.equal(revoked.diagnostics.succeeded, 0); assert.equal(revoked.diagnostics.inFlight, 0); assert.equal(revoked.diagnostics.ignoredResponses, 1);
      assert.equal(revoked.generation.requestsReceived, 1); assert.equal(revoked.generation.responsesSent, 1);
    });

    await step('limits: a fifth concurrent call and a ninth call in one grant reject locally without reaching the host', async () => {
      const concurrent = await runCase({ script: SCRIPT_LIMIT_CONCURRENT, grant: { enabled: true, timeoutMs: 5000 }, behavior: 'none' });
      for (let i = 0; i < 4; i += 1) assert.equal(concurrent.frameProbe.outcomes['call' + i], 'pending', 'first four remain pending awaiting host');
      const fifth = concurrent.frameProbe.outcomes.call4;
      assert.deepEqual({ ok: fifth.ok, name: fifth.name, code: fifth.code, status: fifth.status }, { ok: false, name: 'TavernHelperGenerationError', code: 'ITA_GENERATION_LIMIT_EXCEEDED', status: 'error' });
      assert.equal(concurrent.generation.requestsReceived, 4); assert.equal(concurrent.generation.distinctRequestIds, 4); assert.equal(concurrent.generation.responsesSent, 0);
      assert.equal(concurrent.diagnostics.maxPending, 4); assert.equal(concurrent.diagnostics.maxRequestsPerGrant, 8); assert.equal(concurrent.diagnostics.requests, 4); assert.equal(concurrent.diagnostics.inFlight, 4); assert.equal(concurrent.diagnostics.limitRejected, 1); assert.equal(concurrent.diagnostics.succeeded, 0);
      assert.equal(concurrent.helper.count, 5); assert.equal(concurrent.helper.rejected, 1); assert.equal(concurrent.helper.succeeded, 0);

      const total = await runCase({ script: SCRIPT_LIMIT_TOTAL, grant: { enabled: true }, behavior: 'ok', text: REPLY_A });
      for (let i = 0; i < 8; i += 1) assert.deepEqual(total.frameProbe.outcomes['seq' + i], { ok: true, kind: 'string', length: REPLY_A.length, matched: true }, 'sequential success ' + i);
      const ninth = total.frameProbe.outcomes.seq8;
      assert.deepEqual({ ok: ninth.ok, name: ninth.name, code: ninth.code, status: ninth.status }, { ok: false, name: 'TavernHelperGenerationError', code: 'ITA_GENERATION_LIMIT_EXCEEDED', status: 'error' });
      assert.equal(total.generation.requestsReceived, 8); assert.equal(total.generation.responsesSent, 8);
      assert.equal(total.diagnostics.requests, 8); assert.equal(total.diagnostics.succeeded, 8); assert.equal(total.diagnostics.rejected, 0); assert.equal(total.diagnostics.limitRejected, 1); assert.equal(total.diagnostics.inFlight, 0); assert.equal(total.diagnostics.requestBudgetRemaining, 0);
      assert.equal(total.helper.count, 9); assert.equal(total.helper.succeeded, 8); assert.equal(total.helper.rejected, 1);
    });

    await step('isolation: no backend or external HTTP request occurs and the iframe stays allow-scripts only', async () => {
      assert.ok(network.length > 0 && network.every((url) => url === base + '/'), 'only the throwaway synthetic host page was requested');
      assert.equal(await page.locator(FRAME_SELECTOR).getAttribute('sandbox'), 'allow-scripts');
    });
    console.log('  Evidence: host generation boundaries=' + JSON.stringify(CARD_STAGE_FACADE_GENERATION_LIMITS));
  } finally {
    try { await browser?.close(); } catch { /* ignore */ }
    await new Promise((resolve) => server.close(resolve));
  }
}

try { await main(); }
catch (error) { failures.push('harness: ' + (error?.stack || error)); console.error(error); }
const passed = results.filter((result) => result.ok).length;
console.log(`\nCard Stage generation RPC synthetic E2E: ${passed}/${results.length} steps passed.`);
if (failures.length) { console.error('Failures:\n' + failures.join('\n')); process.exitCode = 1; }
