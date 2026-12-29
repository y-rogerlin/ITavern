#!/usr/bin/env node
/** Synthetic-only Edge proof for the snapshot-derived read-only chat facade. No backend or real card. */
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
  buildCardStageChatReadModel, buildCardStageFacadePacket, buildCardStageFacadeSrcdoc,
} = await import('../src/utils/cardStageFacadeDocument.ts');

const EDGE = [process.env.BROWSER_PATH, 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].filter((p) => fs.existsSync(p))[0];
const HOST_FN = '__cardStageChatReadMount';
const HOST_KEY = '__cardStageChatReadState';
const HOST_EVIDENCE = '__cardStageChatReadHostEvidence';
const results = [];
const failures = [];
async function step(name, fn) {
  try { await fn(); results.push({ name, ok: true }); console.log('  PASS ' + name); }
  catch (error) { results.push({ name, ok: false }); failures.push(name + ': ' + (error?.message || error)); console.log('  FAIL ' + name + '\n    ' + String(error?.stack || error).split('\n').slice(0, 6).join('\n    ')); }
}

const ROWS = [
  { index: 10, role: 'system', content: 'SYNTHETIC_CHAT_READ_SYSTEM_10' },
  { index: 11, role: 'user', content: 'SYNTHETIC_CHAT_READ_USER_11' },
  { index: 12, role: 'assistant', content: 'SYNTHETIC_CHAT_READ_ASSIST_12' },
  { index: 13, role: 'user', content: 'SYNTHETIC_CHAT_READ_USER_13' },
  { index: 14, role: 'assistant', content: 'SYNTHETIC_CHAT_READ_ASSIST_14' },
  { index: 15, role: 'system', content: 'SYNTHETIC_CHAT_READ_SYSTEM_15' },
];
const EXPECTED = ROWS.map((row) => ({ message_id: row.index, name: '', role: row.role, message: row.content }));
const pick = (ids) => ids.map((id) => EXPECTED[id - 10]);
const ALL = EXPECTED;
const SNAPSHOT_SECRETS = ['SENTINEL_LEASE_TOKEN', 'SENTINEL_CHARACTER_NAME', 'SENTINEL_PERSONA_DESC', 'SENTINEL_TITLE', 'SENTINEL_VARIABLE', 'SENTINEL_LORE', 'SENTINEL_SCRIPT_BODY', 'SENTINEL_ATTACHMENT', 'SENTINEL_USAGE', 'SENTINEL_RAW_EXT', 'SENTINEL_GLOBAL', 'SENTINEL_MESSAGE_ID', 'SENTINEL_TIMESTAMP', 'SENTINEL_SWIPE_ALT', 'SENTINEL_INCLUDED', 'SENTINEL_STOPPED'];
const ARG_SECRETS = ['INVALID_RANGE_SENTINEL', 'INVALID_OPTION_SENTINEL', 'SYNTHETIC_ARG_SECRET_GENERATE', 'SYNTHETIC_ARG_SECRET_RAW', 'SYNTHETIC_ARG_SECRET_VARS', 'SYNTHETIC_ARG_SECRET_FUTURE'];
const FORBIDDEN = [...SNAPSHOT_SECRETS, ...ARG_SECRETS, 'MUTATED_MESSAGE_SENTINEL', 'MUTATED_NAME_SENTINEL', 'SECOND_MUTATION_SENTINEL'];
const RANGE_LABEL_RE = /^(?:number:(?:-?\d{1,16}|invalid)|string:(?:-?\d{1,16}|latest)|string-range:(?:-?\d{1,16}|latest)-(?:-?\d{1,16}|latest|open)|invalid-string:length=\d{1,10}(?::hex=[0-9a-f.]{1,191})?|invalid:[a-z]+|unreadable)$/;

const rangeCases = [
  { name: 'openEnded', range: '12-' }, { name: 'clampHigh', range: '0-999' }, { name: 'beforeStart', range: '0-9' },
  { name: 'afterEnd', range: '16-99' }, { name: 'partialBeforeStart', range: '0-11' }, { name: 'lowOverlap', range: '7-12' },
  { name: 'reversed', range: '14-12' }, { name: 'singleNumber', range: 12 }, { name: 'singleString', range: '12' },
  { name: 'stringRange', range: '12-13' }, { name: 'whitespaceRange', range: ' 11 - 13 ' }, { name: 'negativeNumber', range: -1 },
  { name: 'negativeSecondNumber', range: -2 }, { name: 'negativeString', range: '-1' }, { name: 'negativeRange', range: '-2--1' },
  { name: 'negativeLongRange', range: '-4--2' }, { name: 'negativeWideRange', range: '-999--1' }, { name: 'negativeOutOfView', range: '-999' },
  { name: 'outOfViewNumber', range: 99 }, { name: 'outOfViewString', range: '5' }, { name: 'latestWord', range: 'latest' },
  { name: 'lastWord', range: 'last' }, { name: 'macroSingle', range: '{{lastMessageId}}' }, { name: 'macroRange', range: '0-{{lastMessageId}}' }, { name: 'templateRange', range: '0-${lastMessageId}' },
  { name: 'latestOpenRange', range: 'latest-' }, { name: 'allOpenRange', range: '0-' }, { name: 'toLatestWord', range: '11-latest' },
  { name: 'latestToLatest', range: 'latest-latest' }, { name: 'singleNegativeToItself', range: '-3--3' },
];
const filterCases = [
  { name: 'roleAll', range: '10-15', options: { role: 'all' } }, { name: 'assistant', range: '10-15', options: { role: 'assistant' } },
  { name: 'user', range: '10-15', options: { role: 'user' } }, { name: 'system', range: '10-15', options: { role: 'system' } },
  { name: 'compatDefaults', range: '10-15', options: { role: 'assistant', hide_state: 'all', include_swipes: false } },
  { name: 'arrayUserAssistant', range: '10-15', options: { role: ['user', 'assistant'] } }, { name: 'arrayAll', range: '10-15', options: { role: ['all'] } },
  { name: 'arraySystemAll', range: '10-15', options: { role: ['system', 'all'] } }, { name: 'arrayEmpty', range: '10-15', options: { role: [] } },
  { name: 'arraySingleAssistant', range: '10-15', options: { role: ['assistant'] } }, { name: 'negativeRangeSystem', range: '-3--1', options: { role: 'system' } },
  { name: 'negativeRangeAssistants', range: '-4--1', options: { role: ['assistant'] } },
];
const invalidRanges = [
  ['missing', () => TavernHelper.getChatMessages()], ['undefined', () => TavernHelper.getChatMessages(undefined)], ['null', () => TavernHelper.getChatMessages(null)],
  ['object', () => TavernHelper.getChatMessages({ start: 0, end: 2 })], ['array', () => TavernHelper.getChatMessages([])], ['boolean', () => TavernHelper.getChatMessages(true)],
  ['NaN', () => TavernHelper.getChatMessages(NaN)], ['Infinity', () => TavernHelper.getChatMessages(Infinity)], ['float', () => TavernHelper.getChatMessages(1.5)],
  ['empty', () => TavernHelper.getChatMessages('')], ['whitespace', () => TavernHelper.getChatMessages('   ')], ['nonnumeric', () => TavernHelper.getChatMessages('alpha')],
  ['role-as-range', () => TavernHelper.getChatMessages('assistant')], ['trailing', () => TavernHelper.getChatMessages('0--')], ['double-leading', () => TavernHelper.getChatMessages('--1')],
  ['extra-hyphen', () => TavernHelper.getChatMessages('0-1-2')], ['decimal-string', () => TavernHelper.getChatMessages('1.0')], ['other-macro', () => TavernHelper.getChatMessages('0-{{other}}')],
  ['lone-hyphen', () => TavernHelper.getChatMessages('-')], ['sentinel', () => TavernHelper.getChatMessages('INVALID_RANGE_SENTINEL')],
  ['unsafe-number', () => TavernHelper.getChatMessages(9007199254740992)], ['unsafe-string', () => TavernHelper.getChatMessages('9007199254740992')], ['plus-sign', () => TavernHelper.getChatMessages('+1')],
];
const invalidOptions = [
  ['null', null], ['string', 'role:all'], ['array', []], ['boolean', true], ['number', 7], ['role-invalid', { role: 'tool' }], ['role-number', { role: 1 }],
  ['role-null', { role: null }], ['role-object', { role: {} }], ['role-array-invalid', { role: ['user', 'tool'] }], ['role-array-nonstring', { role: [1] }],
  ['unknown-key', { role: 'all', synthetic_filter: 'INVALID_OPTION_SENTINEL' }], ['unknown-only', { synthetic_filter: true }], ['hide-hidden', { hide_state: 'hidden' }],
  ['hide-unhidden', { hide_state: 'unhidden' }], ['hide-null', { hide_state: null }], ['swipes-true', { include_swipes: true }], ['swipes-zero', { include_swipes: 0 }],
  ['swipes-string', { include_swipes: 'false' }],
];

const PROBE = [
  `(async function () {`,
  `  const p = window.__chatReadProbe = { ready: false, errors: [], successes: [], rejections: [], captures: {}, ranges: {}, filters: {}, surfaces: {}, isolation: {} };`,
  `  const isThenable = (value) => value !== null && (typeof value === 'object' || typeof value === 'function') && typeof value.then === 'function';`,
  `  const expectSuccess = (api, name, invoke, capture) => {`,
  `    let pending;`,
  `    try { pending = invoke(); } catch (error) { p.errors.push({ api, name, kind: 'sync-throw', errorName: error && error.name }); return Promise.resolve(); }`,
  `    if (!isThenable(pending)) { p.successes.push({ api, name, length: Array.isArray(pending) ? pending.length : 0 }); capture(pending); return Promise.resolve(); }`,
  `    return pending.then((value) => { p.successes.push({ api, name, length: Array.isArray(value) ? value.length : 0 }); capture(value); }, (error) => {`,
  `      p.errors.push({ api, name, kind: 'unexpected-rejection', errorName: error && error.name, code: error && error.code });`,
  `    });`,
  `  };`,
  `  const expectReject = (api, name, invoke) => {`,
  `    let pending;`,
  `    try { pending = invoke(); } catch (error) { p.errors.push({ api, name, kind: 'sync-throw', errorName: error && error.name }); return Promise.resolve(); }`,
  `    if (!isThenable(pending)) { p.errors.push({ api, name, kind: 'not-thenable' }); return Promise.resolve(); }`,
  `    return pending.then(() => { p.errors.push({ api, name, kind: 'unexpected-resolution' }); }, (error) => {`,
  `      p.rejections.push({ api, name, errorName: error && error.name, code: error && error.code, errorApi: error && error.api, isError: error instanceof Error });`,
  `    });`,
  `  };`,
  `  try {`,
  `    const lastPromise = TavernHelper.getLastMessageId();`,
  `    p.lastReturnsPromise = isThenable(lastPromise);`,
  `    await expectSuccess('TavernHelper.getLastMessageId', 'last', () => lastPromise, (value) => { p.lastId = value; });`,
  `    const firstPromise = TavernHelper.getChatMessages('10-15');`,
  `    p.chatReturnsPromise = isThenable(firstPromise);`,
  `    await expectSuccess('TavernHelper.getChatMessages', 'first', () => firstPromise, (value) => { p.captures.first = value; });`,
  `    const rangeCases = ${JSON.stringify(rangeCases)};`,
  `    for (const item of rangeCases) await expectSuccess('TavernHelper.getChatMessages', 'range:' + item.name, () => TavernHelper.getChatMessages(item.range), (value) => { p.ranges[item.name] = value; });`,
  `    const filterCases = ${JSON.stringify(filterCases)};`,
  `    for (const item of filterCases) await expectSuccess('TavernHelper.getChatMessages', 'filter:' + item.name, () => TavernHelper.getChatMessages(item.range, item.options), (value) => { p.filters[item.name] = value; });`,
  `    const invalidRangeCases = [${invalidRanges.map(([name, fn]) => `[${JSON.stringify(name)}, ${fn.toString()}]`).join(', ')}];`,
  `    for (const item of invalidRangeCases) await expectReject('TavernHelper.getChatMessages', 'invalid-range:' + item[0], item[1]);`,
  `    const invalidOptionCases = ${JSON.stringify(invalidOptions)};`,
  `    for (const item of invalidOptionCases) await expectReject('TavernHelper.getChatMessages', 'invalid-options:' + item[0], () => TavernHelper.getChatMessages('10-15', item[1]));`,
  `    await expectReject('SillyTavern.getChatMessages', 'invalid-options:swipes-true', () => SillyTavern.getChatMessages('10-15', { include_swipes: true }));`,
  `    await expectReject('getChatMessages', 'invalid-range:bad', () => getChatMessages('bad'));`,
  `    await expectSuccess('SillyTavern.getLastMessageId', 'silly-last', () => SillyTavern.getLastMessageId(), (value) => { p.surfaces.sillyLast = value; });`,
  `    await expectSuccess('SillyTavern.getChatMessages', 'silly-single', () => SillyTavern.getChatMessages('11'), (value) => { p.surfaces.sillyChat = value; });`,
  `    await expectSuccess('getLastMessageId', 'bare-last', () => getLastMessageId(), (value) => { p.surfaces.bareLast = value; });`,
  `    await expectSuccess('getChatMessages', 'bare-range', () => getChatMessages('13-14'), (value) => { p.surfaces.bareRange = value; });`,
  `    let original;`,
  `    await expectSuccess('TavernHelper.getChatMessages', 'clone-original', () => TavernHelper.getChatMessages('10-15'), (value) => { original = value; p.isolation.before = JSON.stringify(value); });`,
  `    p.isolation.arrayPlain = Array.isArray(original) && Object.getPrototypeOf(original) === Array.prototype;`,
  `    p.isolation.rowPlain = Object.getPrototypeOf(original[0]) === Object.prototype;`,
  `    p.isolation.rowKeys = Object.keys(original[0]).sort();`,
  `    original[0].message = 'MUTATED_MESSAGE_SENTINEL'; original[0].role = 'user'; original[0].message_id = 999; delete original[0].name; original[1].name = 'MUTATED_NAME_SENTINEL';`,
  `    let fresh;`,
  `    await expectSuccess('TavernHelper.getChatMessages', 'clone-fresh', () => TavernHelper.getChatMessages('10-15'), (value) => { fresh = value; p.isolation.freshDistinct = value !== original && value[0] !== original[0]; p.isolation.fresh = JSON.stringify(value); });`,
  `    p.isolation.originalMutated = JSON.stringify(original); original.length = 0; p.isolation.originalEmptied = original.length === 0;`,
  `    fresh[0].message = 'SECOND_MUTATION_SENTINEL'; fresh.push({ message_id: 99 });`,
  `    let third;`,
  `    await expectSuccess('TavernHelper.getChatMessages', 'clone-third', () => TavernHelper.getChatMessages('10-15'), (value) => { third = value; p.isolation.third = JSON.stringify(value); });`,
  `    p.isolation.thirdDistinct = third !== fresh && third !== original && p.captures.first !== third;`,
  `    const unavailable = [['TavernHelper.generate', () => TavernHelper.generate('SYNTHETIC_ARG_SECRET_GENERATE')], ['generateRaw', () => generateRaw({ user_input: 'SYNTHETIC_ARG_SECRET_RAW' })], ['SillyTavern.getRequestHeaders', () => SillyTavern.getRequestHeaders()], ['TavernHelper.getVariables', () => TavernHelper.getVariables('SYNTHETIC_ARG_SECRET_VARS')], ['TavernHelper.futureReadOnlyProbe', () => TavernHelper.futureReadOnlyProbe('SYNTHETIC_ARG_SECRET_FUTURE')]];`,
  `    for (const item of unavailable) await expectReject(item[0], 'still-unavailable:' + item[0], item[1]);`,
  `  } catch (error) { p.fatal = { name: error && error.name, code: error && error.code }; }`,
  `  p.ready = true;`,
  `})();`,
].join('\n');

const EMPTY_PROBE = [
  `(function () {`,
  `  var p = window.__emptyReadProbe = { ready: false, errors: [] };`,
  `  (async function () {`,
  `    try {`,
  `      var lp = TavernHelper.getLastMessageId(); p.lastPromise = !!lp && typeof lp.then === 'function'; p.last = await lp;`,
  `      var cp = TavernHelper.getChatMessages('0-{{lastMessageId}}'); p.chatPromise = !!cp && typeof cp.then === 'function'; p.macro = await cp;`,
  `      p.negative = await TavernHelper.getChatMessages('-1'); p.open = await TavernHelper.getChatMessages('0-'); p.latest = await TavernHelper.getChatMessages('latest');`,
  `    } catch (error) { p.errors.push({ name: error && error.name, code: error && error.code }); }`,
  `    p.ready = true;`,
  `  })();`,
  `})();`,
].join('\n');

function makeSnapshot() {
  return {
    protocolVersion: '1', kind: 'card-stage.snapshot', readOnly: true,
    lease: { id: 'SENTINEL_LEASE_TOKEN', characterId: 'SENTINEL_CHARACTER_ID', sessionId: 'SENTINEL_SESSION_ID' },
    character: { name: 'SENTINEL_CHARACTER_NAME', extensions: { raw: 'SENTINEL_RAW_EXT' } },
    persona: { name: 'SENTINEL_PERSONA_NAME', description: 'SENTINEL_PERSONA_DESC' },
    chat: {
      title: 'SENTINEL_TITLE', sessionId: 'SENTINEL_CHAT_SESSION', truncated: false,
      messages: ROWS.map((row, position) => ({
        id: 'SENTINEL_MESSAGE_ID_' + row.index, index: row.index, sequence: position + 1, role: row.role, content: row.content,
        swipeIndex: 0, swipeCount: 2, included: 'SENTINEL_INCLUDED', stopped: 'SENTINEL_STOPPED', createdAt: 'SENTINEL_TIMESTAMP', updatedAt: 'SENTINEL_TIMESTAMP',
        attachments: [{ id: 'SENTINEL_ATTACHMENT', kind: 'image', name: 'SENTINEL_ATTACHMENT.png', mime: 'image/png' }],
        usage: { total: 'SENTINEL_USAGE' }, meta: { secret: 'SENTINEL_USAGE' }, extra: { secret: 'SENTINEL_RAW_EXT' }, data: { secret: 'SENTINEL_RAW_EXT' },
        scripts: ['SENTINEL_SCRIPT_BODY'], swipes: [row.content, 'SENTINEL_SWIPE_ALT'], raw_extensions: { secret: 'SENTINEL_RAW_EXT' },
      })),
    },
    variables: { chat: { secret: 'SENTINEL_VARIABLE' }, global: { secret: 'SENTINEL_GLOBAL' } },
    lorebook: { books: [{ name: 'SENTINEL_LORE', entries: [{ content: 'SENTINEL_LORE' }] }] },
    scripts: [{ source: 'SENTINEL_SCRIPT_BODY' }], globals: { secret: 'SENTINEL_GLOBAL' }, extensions: { secret: 'SENTINEL_RAW_EXT' },
  };
}

function installHost({ fnKey, stateKey, evidenceKey }) {
  window[fnKey] = function mount(config) {
    try { if (window[stateKey] && typeof window[stateKey].destroy === 'function') window[stateKey].destroy(); } catch (ignored) {}
    return new Promise(function (resolve) {
      window[evidenceKey] = { snapshotBefore: JSON.stringify(config.snapshot), packetBefore: JSON.stringify(config.packet) };
      var iframe = document.createElement('iframe');
      iframe.setAttribute('data-testid', 'card-stage-chat-read-probe');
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
        events.push({ type: type, nonceMatches: data.nonce === config.nonce });
        if (data.nonce !== config.nonce) return;
        if (type === 'itavern-stage-ready' && !snapshotSent) { snapshotSent = true; post({ type: 'itavern-stage-snapshot', nonce: config.nonce, snapshot: config.snapshot }); }
        else if (type === 'itavern-stage-rendered' && !executionSent) { executionSent = true; post(config.packet); }
        else if (type === 'itavern-stage-facade-result' && ack === null && !settled) {
          ack = data; state = 'observing'; if (timer !== null) { clearTimeout(timer); timer = null; }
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

async function main() {
  assert.ok(EDGE, 'No Edge executable; set BROWSER_PATH');
  const snapshot = makeSnapshot();
  const originalSnapshot = structuredClone(snapshot);
  const nonce = randomBytes(32).toString('hex');
  const scripts = [{ id: 'chat-read-probe', name: 'SyntheticChatReadProbe', source: PROBE }];
  let srcdoc; let packet;
  await step('static host builder: packet contains only a plain messages projection; srcdoc carries only the safe session-id/character-name identity', async () => {
    srcdoc = buildCardStageFacadeSrcdoc(nonce, snapshot, scripts);
    packet = buildCardStageFacadePacket(nonce, scripts, { snapshot });
    assert.deepEqual(snapshot, originalSnapshot, 'snapshot parent is untouched');
    assert.deepEqual(packet.scripts, scripts);
    assert.deepEqual(packet.readModel, { messages: EXPECTED });
    assert.deepEqual(Object.keys(packet.readModel), ['messages']);
    for (const row of packet.readModel.messages) assert.deepEqual(Object.keys(row).sort(), ['message', 'message_id', 'name', 'role']);
    assert.deepEqual(buildCardStageChatReadModel(snapshot), packet.readModel);
    const serialized = JSON.stringify(packet.readModel);
    for (const secret of SNAPSHOT_SECRETS) assert.equal(serialized.includes(secret), false, 'read model leaked ' + secret);
    for (const field of ['attachments', 'included', 'stopped', 'swipe', 'scripts', 'variables', 'lorebook', 'lease', 'globals', 'extensions']) assert.equal(serialized.includes('"' + field + '"'), false, 'read model has forbidden field ' + field);
    assert.ok(srcdoc.includes('"chatId":"SENTINEL_SESSION_ID"'), 'typed identity carries only the snapshot session id');
    assert.ok(srcdoc.includes('"characterName":"SENTINEL_CHARACTER_NAME"'), 'typed identity carries only the current character display name');
    for (const secret of [...SNAPSHOT_SECRETS.filter((value) => value !== 'SENTINEL_CHARACTER_NAME'), ...ARG_SECRETS, 'SYNTHETIC_CHAT_READ_USER_11', 'SENTINEL_CHARACTER_ID']) assert.equal(srcdoc.includes(secret), false, 'srcdoc leaked ' + secret);
    assert.equal(srcdoc, buildCardStageFacadeSrcdoc(nonce, snapshot, scripts), 'bootstrap stays deterministic for the same safe identity');
    const plain = buildCardStageFacadePacket(nonce, scripts);
    assert.equal('readModel' in plain, false, 'no snapshot means no read model; unavailable path remains');
    assert.equal('readModel' in buildCardStageFacadePacket(nonce, scripts, {}), false);
    const empty = buildCardStageFacadePacket(nonce, [], { snapshot: { ...snapshot, chat: { messages: [] } } });
    assert.deepEqual(empty.readModel, { messages: [] });
    const named = buildCardStageFacadePacket(nonce, [], { snapshot: { ...snapshot, chat: { messages: [{ index: 42, role: 'user', content: 'x', name: 'SyntheticSpeaker' }] } } });
    assert.deepEqual(named.readModel, { messages: [{ message_id: 42, name: 'SyntheticSpeaker', role: 'user', message: 'x' }] });
    const copySource = makeSnapshot();
    const copied = buildCardStageChatReadModel(copySource);
    copySource.chat.messages[0].content = 'changed parent'; copied.messages[0].message = 'changed projection';
    assert.equal(copySource.chat.messages[0].content, 'changed parent');
    assert.notEqual(copied.messages[0].message, 'changed parent');
    for (const badOptions of [null, [], 'x', { snapshot, extra: true }, { readModel: { messages: [] } }]) assert.throws(() => buildCardStageFacadePacket(nonce, scripts, badOptions), /options/i);
    const badSnapshots = [null, {}, { ...snapshot, kind: 'wrong' }, { ...snapshot, readOnly: false }, { ...snapshot, chat: null }, { ...snapshot, chat: { messages: null } }];
    for (const bad of badSnapshots) assert.throws(() => buildCardStageChatReadModel(bad));
    const badMessage = (patch) => ({ ...snapshot, chat: { messages: [{ index: 10, role: 'user', content: 'x', ...patch }] } });
    for (const bad of [badMessage({ index: -1 }), badMessage({ index: 1.5 }), badMessage({ index: '10' }), badMessage({ index: 9007199254740992 }), badMessage({ role: 'tool' }), badMessage({ content: 7 }), badMessage({ index: 10, content: undefined })]) assert.throws(() => buildCardStageChatReadModel(bad));
    assert.throws(() => buildCardStageChatReadModel({ ...snapshot, chat: { messages: [{ index: 10, role: 'user', content: 'a' }, { index: 12, role: 'user', content: 'b' }] } }), /contiguous/);
    assert.throws(() => buildCardStageChatReadModel({ ...snapshot, chat: { messages: Array.from({ length: 513 }, (_, index) => ({ index, role: 'user', content: '' })) } }));
  });

  const server = http.createServer((request, response) => {
    if (request.method === 'GET' && request.url === '/') { response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); response.end('<!doctype html><html><head><meta charset="utf-8"><title>Synthetic chat read host</title></head><body><main id="host-root">Synthetic host only.</main></body></html>'); }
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
      localStorage.setItem('__chatReadHostLocal', 'host-original'); sessionStorage.setItem('__chatReadHostSession', 'host-session-original'); window.__chatReadHostCanary = 'host-chat-canary-original';
      window.__chatReadHostCalls = { tavernLast: 0, tavernChat: 0, tavernGenerate: 0, sillyLast: 0, sillyChat: 0, bareGenerate: 0 };
      window.TavernHelper = { getLastMessageId: function () { window.__chatReadHostCalls.tavernLast += 1; return 777; }, getChatMessages: function () { window.__chatReadHostCalls.tavernChat += 1; return ['host-chat']; }, generate: function () { window.__chatReadHostCalls.tavernGenerate += 1; return 'HOST_GENERATE_SENTINEL'; } };
      window.SillyTavern = { getLastMessageId: function () { window.__chatReadHostCalls.sillyLast += 1; return 778; }, getChatMessages: function () { window.__chatReadHostCalls.sillyChat += 1; return ['host-silly']; } };
      window.generate = function () { window.__chatReadHostCalls.bareGenerate += 1; return 'HOST_BARE_GENERATE_SENTINEL'; };
      window.__chatReadHostRefs = { tavern: window.TavernHelper, silly: window.SillyTavern, generate: window.generate };
    });
    await page.evaluate(installHost, { fnKey: HOST_FN, stateKey: HOST_KEY, evidenceKey: HOST_EVIDENCE });
    armed = true;
    const result = await page.evaluate(({ fnKey, cfg }) => window[fnKey](cfg), { fnKey: HOST_FN, cfg: { nonce, srcdoc, snapshot, packet, timeoutMs: 9000, observeMs: 3600 } });
    armed = false;
    const evidence = await page.evaluate((key) => window[key], HOST_EVIDENCE);
    const frameHandle = await page.locator('[data-testid="card-stage-chat-read-probe"]').elementHandle();
    const frame = await frameHandle.contentFrame();
    const p = await frame.evaluate(() => window.__chatReadProbe);
    const last = result.telemetry.at(-1);
    const hostAfterMain = await page.evaluate(() => ({
      canary: window.__chatReadHostCanary, calls: window.__chatReadHostCalls,
      tavernSame: window.TavernHelper === window.__chatReadHostRefs.tavern, sillySame: window.SillyTavern === window.__chatReadHostRefs.silly, generateSame: window.generate === window.__chatReadHostRefs.generate,
      local: localStorage.getItem('__chatReadHostLocal'), localKeys: localStorage.length, session: sessionStorage.getItem('__chatReadHostSession'), sessionKeys: sessionStorage.length,
      children: document.body.children.length,
    }));
    const expectedTally = new Map();
    const tally = (api, field, amount = 1) => { const value = expectedTally.get(api) || { count: 0, succeeded: 0, rejected: 0, threw: 0, returnedMessageCount: 0 }; if (field !== 'returnedMessageCount') value.count += 1; value[field] += amount; expectedTally.set(api, value); };
    if (Array.isArray(p?.successes)) for (const item of p.successes) { tally(item.api, 'succeeded'); if (item.length) tally(item.api, 'returnedMessageCount', item.length); }
    if (Array.isArray(p?.rejections)) for (const item of p.rejections) tally(item.api, 'rejected');

    await step('frame: populated snapshot resolves Promise reads with exact ordinals, content, ranges, negative indexes and role filters', async () => {
      assert.ok(p, 'probe results present'); assert.equal(p.ready, true); assert.equal(p.fatal, undefined); assert.deepEqual(p.errors, []); assert.equal(p.lastReturnsPromise, false); assert.equal(p.chatReturnsPromise, true); assert.equal(p.lastId, 15);
      assert.deepEqual(p.captures.first, ALL); assert.deepEqual(p.surfaces, { sillyLast: 15, sillyChat: pick([11]), bareLast: 15, bareRange: pick([13, 14]) });
      const expectedRanges = {
        openEnded: [12, 13, 14, 15], clampHigh: [10, 11, 12, 13, 14, 15], beforeStart: [], afterEnd: [], partialBeforeStart: [10, 11], lowOverlap: [10, 11, 12], reversed: [],
        singleNumber: [12], singleString: [12], stringRange: [12, 13], whitespaceRange: [11, 12, 13], negativeNumber: [15], negativeSecondNumber: [14], negativeString: [15],
        negativeRange: [14, 15], negativeLongRange: [12, 13, 14], negativeWideRange: [10, 11, 12, 13, 14, 15], negativeOutOfView: [], outOfViewNumber: [], outOfViewString: [], latestWord: [15],
        lastWord: [15], macroSingle: [15], macroRange: [10, 11, 12, 13, 14, 15], templateRange: [10, 11, 12, 13, 14, 15], latestOpenRange: [15], allOpenRange: [10, 11, 12, 13, 14, 15], toLatestWord: [11, 12, 13, 14, 15], latestToLatest: [15], singleNegativeToItself: [13],
      };
      assert.deepEqual(Object.keys(p.ranges).sort(), Object.keys(expectedRanges).sort());
      for (const [name, ids] of Object.entries(expectedRanges)) assert.deepEqual(p.ranges[name], pick(ids), 'range ' + name);
      const expectedFilters = {
        roleAll: [10, 11, 12, 13, 14, 15], assistant: [12, 14], user: [11, 13], system: [10, 15], compatDefaults: [12, 14],
        arrayUserAssistant: [11, 12, 13, 14], arrayAll: [10, 11, 12, 13, 14, 15], arraySystemAll: [10, 11, 12, 13, 14, 15], arrayEmpty: [], arraySingleAssistant: [12, 14], negativeRangeSystem: [15], negativeRangeAssistants: [12, 14],
      };
      assert.deepEqual(Object.keys(p.filters).sort(), Object.keys(expectedFilters).sort());
      for (const [name, ids] of Object.entries(expectedFilters)) assert.deepEqual(p.filters[name], pick(ids), 'filter ' + name);
    });

    await step('frame: invalid ranges/options reject with structured invalid-arguments; other helpers stay unavailable', async () => {
      assert.equal(p.rejections.length, invalidRanges.length + invalidOptions.length + 2 + 5);
      for (const rejection of p.rejections) {
        if (rejection.name.startsWith('invalid-')) {
          assert.equal(rejection.errorName, 'TavernHelperInvalidArgumentsError', rejection.name); assert.equal(rejection.code, 'ITA_HOST_API_INVALID_ARGUMENTS', rejection.name);
          assert.equal(rejection.errorApi, rejection.api, rejection.name); assert.equal(rejection.isError, true);
        } else {
          assert.equal(rejection.errorName, 'TavernHelperUnavailableError', rejection.name); assert.equal(rejection.code, 'ITA_HOST_API_UNAVAILABLE', rejection.name);
          assert.equal(rejection.errorApi, rejection.api, rejection.name); assert.equal(rejection.isError, true); assert.equal(rejection.name, 'still-unavailable:' + rejection.api);
        }
      }
      const rejectedNames = new Set(p.rejections.filter((entry) => entry.name.startsWith('invalid-range:')).map((entry) => entry.name));
      for (const [name] of invalidRanges) assert.ok(rejectedNames.has('invalid-range:' + name), 'range rejection ' + name);
      const optionNames = new Set(p.rejections.filter((entry) => entry.name.startsWith('invalid-options:')).map((entry) => entry.name));
      for (const [name] of invalidOptions) assert.ok(optionNames.has('invalid-options:' + name), 'option rejection ' + name);
      assert.deepEqual(p.rejections.filter((entry) => !entry.name.startsWith('invalid-')).map((entry) => entry.api).sort(), ['SillyTavern.getRequestHeaders', 'TavernHelper.futureReadOnlyProbe', 'TavernHelper.generate', 'TavernHelper.getVariables', 'generateRaw']);
    });

    await step('frame: results are plain fresh clones; mutating rows or arrays cannot affect later reads', async () => {
      const iso = p.isolation;
      assert.equal(iso.arrayPlain, true); assert.equal(iso.rowPlain, true); assert.deepEqual(iso.rowKeys, ['message', 'message_id', 'name', 'role']);
      assert.deepEqual(JSON.parse(iso.before), ALL); assert.deepEqual(JSON.parse(iso.fresh), ALL); assert.deepEqual(JSON.parse(iso.third), ALL); assert.deepEqual(p.captures.first, ALL);
      assert.equal(iso.freshDistinct, true); assert.equal(iso.thirdDistinct, true); assert.equal(iso.originalEmptied, true);
      assert.ok(iso.originalMutated.includes('MUTATED_MESSAGE_SENTINEL')); assert.ok(iso.originalMutated.includes('MUTATED_NAME_SENTINEL'));
      assert.equal(iso.third.includes('MUTATED_MESSAGE_SENTINEL'), false); assert.equal(iso.third.includes('SECOND_MUTATION_SENTINEL'), false);
    });

    await step('telemetry: async script is clean, counts reconcile per API, ranges are canonical and no content/secret leaks', async () => {
      assert.equal(result.state, 'complete'); assert.ok(result.ack, 'ACK present'); assert.equal(result.ack.type, CARD_STAGE_FACADE_ACK_TYPE); assert.equal(result.ack.marker, CARD_STAGE_FACADE_MARKER); assert.deepEqual(result.ack.counts, { received: 1, executed: 1, failed: 0 }); assert.deepEqual(result.ack.errors, []);
      assert.equal(result.telemetryMessages, 4); assert.equal(result.telemetry.length, 4); assert.ok(last); assert.equal(last.type, CARD_STAGE_FACADE_TELEMETRY_TYPE); assert.equal(last.final, true); assert.equal(last.nonce, nonce);
      assert.deepEqual(last.errors, { windowErrors: 0, unhandledRejections: 0, unrecorded: 0, entries: [] }); assert.equal(last.globals.TavernHelper, false);
      const api = last.hostFacade.apiCalls;
      assert.equal(api.calls.length, expectedTally.size); assert.equal(api.droppedNames, 0); assert.equal(api.droppedCalls, 0);
      let total = 0; let succeeded = 0; let rejected = 0; let returned = 0;
      for (const entry of api.calls) {
        const expected = expectedTally.get(entry.name); assert.ok(expected, 'unexpected API record ' + entry.name);
        assert.deepEqual({ count: entry.count, succeeded: entry.succeeded, rejected: entry.rejected, threw: entry.threw, returnedMessageCount: entry.returnedMessageCount }, expected, entry.name);
        total += entry.count; succeeded += entry.succeeded; rejected += entry.rejected; returned += entry.returnedMessageCount;
        for (const range of entry.ranges) { assert.match(range.label, RANGE_LABEL_RE); assert.ok(Number.isInteger(range.count) && range.count > 0); }
        if (entry.name.endsWith('getChatMessages')) assert.equal(entry.ranges.reduce((sum, range) => sum + range.count, 0) + entry.omittedRanges, entry.count, 'every range call is counted or omitted: ' + entry.name);
        else assert.deepEqual([entry.ranges, entry.omittedRanges], [[], 0]);
      }
      assert.deepEqual({ total: api.total, succeeded: api.succeeded, rejected: api.rejected, threw: api.threw, returnedMessageCount: api.returnedMessageCount }, { total, succeeded, rejected, threw: 0, returnedMessageCount: returned });
      assert.equal(total, p.successes.length + p.rejections.length); assert.equal(returned, p.successes.reduce((sum, item) => sum + item.length, 0));
      const calls = Object.fromEntries(api.calls.map((entry) => [entry.name, entry]));
      assert.deepEqual({ count: calls['TavernHelper.getLastMessageId'].count, succeeded: calls['TavernHelper.getLastMessageId'].succeeded, returnedMessageCount: calls['TavernHelper.getLastMessageId'].returnedMessageCount }, { count: 1, succeeded: 1, returnedMessageCount: 0 });
      assert.ok(calls['TavernHelper.getChatMessages'].succeeded > 20); assert.ok(calls['TavernHelper.getChatMessages'].returnedMessageCount > 100); assert.ok(calls['TavernHelper.getChatMessages'].omittedRanges > 0);
      const labels = calls['TavernHelper.getChatMessages'].ranges.map((entry) => entry.label);
      for (const label of ['string-range:10-15', 'string-range:12-open', 'string-range:0-999', 'number:12', 'string:12']) assert.ok(labels.includes(label), 'missing range category ' + label);
      const diagnostics = JSON.stringify({ ack: result.ack, telemetry: result.telemetry, events: result.events });
      for (const secret of FORBIDDEN) assert.equal(diagnostics.includes(secret), false, 'diagnostics leaked ' + secret);
      for (const text of ROWS.map((row) => row.content)) assert.equal(diagnostics.includes(text), false, 'diagnostics leaked synthetic message text');
      assert.equal(diagnostics.includes('MUTATED'), false);
    });

    await step('host isolation: parent snapshot/packet/canaries/storage untouched, no dialogs or network, sandbox remains allow-scripts', async () => {
      assert.deepEqual(JSON.parse(evidence.snapshotBefore), snapshot, 'parent snapshot serialization unchanged before postMessage'); assert.deepEqual(JSON.parse(evidence.packetBefore), packet, 'parent packet unchanged');
      assert.equal(hostAfterMain.canary, 'host-chat-canary-original'); assert.ok(Object.values(hostAfterMain.calls).every((value) => value === 0), 'parent helper canary was invoked');
      assert.equal(hostAfterMain.tavernSame, true); assert.equal(hostAfterMain.sillySame, true); assert.equal(hostAfterMain.generateSame, true);
      assert.equal(hostAfterMain.local, 'host-original'); assert.equal(hostAfterMain.localKeys, 1); assert.equal(hostAfterMain.session, 'host-session-original'); assert.equal(hostAfterMain.sessionKeys, 1); assert.equal(hostAfterMain.children, 2);
      assert.deepEqual(requests, [], 'no HTTP request during in-frame reads'); assert.deepEqual(dialogs, [], 'no dialogs'); assert.equal(await page.locator('[data-testid="card-stage-chat-read-probe"]').getAttribute('sandbox'), 'allow-scripts');
    });

    const emptySnapshot = { ...makeSnapshot(), chat: { title: 'Synthetic empty', messages: [] } };
    const emptyNonce = randomBytes(32).toString('hex');
    const emptyScripts = [{ id: 'empty-read-probe', name: 'SyntheticEmptyReadProbe', source: EMPTY_PROBE }];
    const emptySrcdoc = buildCardStageFacadeSrcdoc(emptyNonce, emptySnapshot, emptyScripts);
    const emptyPacket = buildCardStageFacadePacket(emptyNonce, emptyScripts, { snapshot: emptySnapshot });
    assert.deepEqual(emptyPacket.readModel, { messages: [] });
    armed = true;
    const emptyResult = await page.evaluate(({ fnKey, cfg }) => window[fnKey](cfg), { fnKey: HOST_FN, cfg: { nonce: emptyNonce, srcdoc: emptySrcdoc, snapshot: emptySnapshot, packet: emptyPacket, timeoutMs: 5000, observeMs: 600 } });
    armed = false;
    const emptyFrame = await (await page.locator('[data-testid="card-stage-chat-read-probe"]').elementHandle()).contentFrame();
    const ep = await emptyFrame.evaluate(() => window.__emptyReadProbe);
    await step('empty snapshot: valid read model resolves getLastMessageId to -1 and all valid range forms to []', async () => {
      assert.equal(emptyResult.state, 'complete'); assert.deepEqual(emptyResult.ack.counts, { received: 1, executed: 1, failed: 0 }); assert.deepEqual(emptyResult.ack.errors, []);
      assert.equal(ep.ready, true); assert.deepEqual(ep.errors, []); assert.equal(ep.lastPromise, false); assert.equal(ep.chatPromise, true); assert.equal(ep.last, -1);
      assert.deepEqual([ep.macro, ep.negative, ep.open, ep.latest], [[], [], [], []]);
      const emptyApi = emptyResult.telemetry.at(-1).hostFacade.apiCalls; const chat = emptyApi.calls.find((entry) => entry.name === 'TavernHelper.getChatMessages'); const lastCall = emptyApi.calls.find((entry) => entry.name === 'TavernHelper.getLastMessageId');
      assert.equal(chat.succeeded, 4); assert.equal(chat.returnedMessageCount, 0); assert.equal(lastCall.succeeded, 1); assert.equal(emptyApi.rejected, 0);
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
console.log(`\nCard Stage chat read facade synthetic E2E: ${passed}/${results.length} steps passed.`);
if (failures.length) { console.error('Failures:\n' + failures.join('\n')); process.exitCode = 1; }
