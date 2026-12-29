#!/usr/bin/env node
/** Synthetic-only proof of synchronous read-only lorebook name APIs in the opaque facade. */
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
const { buildCardStageLorebookReadModel, buildCardStageFacadePacket, buildCardStageFacadeSrcdoc } = await import('../src/utils/cardStageFacadeDocument.ts');

const EDGE = [process.env.BROWSER_PATH, 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].filter(Boolean).find((candidate) => fs.existsSync(candidate));
const HOST_FN = '__cardStageLorebookNamesMount';
const HOST_STATE = '__cardStageLorebookNamesState';
const FRAME_SELECTOR = '[data-testid="card-stage-lorebook-names-probe"]';

function entry(overrides) {
  return { title: 'Entry', keys: [], secondaryKeys: [], enabled: true, strategy: '关键词', content: 'content', position: '角色定义后', probability: 100, order: 10, depth: null, ...overrides };
}
const snapshot = {
  kind: 'card-stage.snapshot', readOnly: true, protocolVersion: '1',
  lease: { id: 'lease-synthetic-names', sessionId: 'session-synthetic-names' },
  character: { name: 'Synthetic Character' }, persona: {}, variables: { chat: {} },
  chat: { title: 'Synthetic names chat', messages: [{ index: 0, role: 'user', name: 'SyntheticUser', content: 'Synthetic names message.' }] },
  lorebook: {
    kind: 'lorebook', totalBooks: 2, returnedBooks: 2, totalEntries: 3, returnedEntries: 3, omittedEntries: 0, truncated: false,
    books: [
      { kind: 'lorebook.book', id: 'internal-alpha', name: 'Synthetic Alpha', entries: [
        { kind: 'lorebook.entry', id: 'internal-alpha-1', bookId: 'internal-alpha', title: 'Alpha One', keys: ['tide'], secondaryKeys: ['night'], enabled: true, strategy: '常驻', content: 'ALPHA_ONE_CONTENT', position: '角色定义后', probability: 100, order: 10, entityKind: 'auto', depth: null },
        { kind: 'lorebook.entry', id: 'internal-alpha-2', bookId: 'internal-alpha', title: 'Alpha Two', keys: ['harbor'], secondaryKeys: [], enabled: false, strategy: '关键词', content: 'ALPHA_TWO_CONTENT', position: '角色定义前', probability: 55, order: 20, entityKind: 'auto', depth: 4 },
      ] },
      { kind: 'lorebook.book', id: 'internal-beta', name: 'Synthetic Beta', entries: [
        { kind: 'lorebook.entry', id: 'internal-beta-1', bookId: 'internal-beta', title: 'Beta Only', keys: ['bell'], secondaryKeys: ['echo'], enabled: true, strategy: '关键词', content: 'BETA_ONLY_CONTENT', position: '@深度 2', probability: 80, order: 5, entityKind: 'auto', depth: 2 },
      ] },
    ],
  },
};

const POPULATED_PROBE = [
  `(async function () {`,
  `  var p = window.__loreNamesProbe = { rejections: {}, options: {} };`,
  `  function copyChar(value) { return { primary: value.primary, additional: value.additional.slice() }; }`,
  `  try {`,
  `    p.functions = typeof TavernHelper.getLorebooks === 'function' && typeof TavernHelper.getCharLorebooks === 'function' && typeof getLorebooks === 'function' && typeof getCharLorebooks === 'function';`,
  `    var names = TavernHelper.getLorebooks();`,
  `    var bareNames = getLorebooks();`,
  `    p.tavernNames = names.slice(); p.bareNames = bareNames.slice();`,
  `    p.namesShape = Array.isArray(names) && Object.getPrototypeOf(names) === Array.prototype && Array.isArray(bareNames) && Object.getPrototypeOf(bareNames) === Array.prototype && typeof names.then === 'undefined' && typeof bareNames.then === 'undefined';`,
  `    var namesNext = TavernHelper.getLorebooks();`,
  `    var bareNext = getLorebooks();`,
  `    p.namesFresh = namesNext !== names && namesNext !== bareNames && bareNext !== names && bareNext !== namesNext && namesNext.join('|') === 'Synthetic Alpha|Synthetic Beta' && bareNext.join('|') === 'Synthetic Alpha|Synthetic Beta';`,
  `    names.push('Foreign Book'); names[0] = 'MUTATED'; names.reverse(); bareNames.push('Foreign Book');`,
  `    var namesAfterEdit = TavernHelper.getLorebooks(); var bareAfterEdit = getLorebooks();`,
  `    p.namesEditIsolated = namesAfterEdit.join('|') === 'Synthetic Alpha|Synthetic Beta' && bareAfterEdit.join('|') === 'Synthetic Alpha|Synthetic Beta' && namesAfterEdit !== names && bareAfterEdit !== bareNames;`,
  `    p.extraNamesIgnored = TavernHelper.getLorebooks(1, 'ignored').join('|') === 'Synthetic Alpha|Synthetic Beta';`,
  `    var char = TavernHelper.getCharLorebooks();`,
  `    p.charKeys = Object.keys(char).join(',');`,
  `    p.charPlain = Object.getPrototypeOf(char) === Object.prototype && Array.isArray(char.additional) && Object.getPrototypeOf(char.additional) === Array.prototype && typeof char.then === 'undefined';`,
  `    p.tavernChar = copyChar(char);`,
  `    var bareChar = getCharLorebooks(); p.bareChar = copyChar(bareChar);`,
  `    var charAgain = TavernHelper.getCharLorebooks();`,
  `    p.charFresh = charAgain !== char && charAgain !== bareChar && charAgain.additional !== char.additional && charAgain.additional !== bareChar.additional && bareChar.additional !== char.additional;`,
  `    p.namesNotCharAdditional = namesAfterEdit !== char.additional && bareAfterEdit !== char.additional && namesAfterEdit !== bareChar.additional;`,
  `    char.primary = 'MUTATED'; char.additional.push('Injected'); char.additional[0] = 'MUTATED'; char.injected = 'x';`,
  `    var charAfterEdit = TavernHelper.getCharLorebooks(); var bareCharAfterEdit = getCharLorebooks();`,
  `    p.charEditIsolated = charAfterEdit.primary === 'Synthetic Alpha' && charAfterEdit.additional.join('|') === 'Synthetic Beta' && bareCharAfterEdit.primary === 'Synthetic Alpha' && bareCharAfterEdit.additional.join('|') === 'Synthetic Beta';`,
  `    p.primaryAfterEdits = TavernHelper.getCurrentCharPrimaryLorebook() === 'Synthetic Alpha' && getCurrentCharPrimaryLorebook() === 'Synthetic Alpha';`,
  `    var entriesAfter = await getLorebookEntries('Synthetic Alpha');`,
  `    p.entriesIntact = entriesAfter.length === 2 && entriesAfter[0].comment === 'Alpha One' && entriesAfter[0].content === 'ALPHA_ONE_CONTENT' && entriesAfter[1].content === 'ALPHA_TWO_CONTENT';`,
  `    p.options = {`,
  `      empty: copyChar(TavernHelper.getCharLorebooks({})),`,
  `      current: copyChar(TavernHelper.getCharLorebooks({ name: 'current' })),`,
  `      currentName: copyChar(TavernHelper.getCharLorebooks({ name: 'Synthetic Character' })),`,
  `      all: copyChar(TavernHelper.getCharLorebooks({ type: 'all' })),`,
  `      primary: copyChar(TavernHelper.getCharLorebooks({ type: 'primary' })),`,
  `      additional: copyChar(TavernHelper.getCharLorebooks({ type: 'additional' })),`,
  `      namedAdditional: copyChar(TavernHelper.getCharLorebooks({ name: 'current', type: 'additional' })),`,
  `      bareAdditional: copyChar(getCharLorebooks({ type: 'additional' })),`,
  `      undefinedArg: copyChar(getCharLorebooks(undefined))`,
  `    };`,
  `    var afterInvalid = TavernHelper.getCharLorebooks(); var bareAfterInvalid = getCharLorebooks();`,
  `    p.stateAfterInvalid = afterInvalid !== charAfterEdit && afterInvalid.additional !== charAfterEdit.additional && afterInvalid.primary === 'Synthetic Alpha' && afterInvalid.additional.join('|') === 'Synthetic Beta' && bareAfterInvalid.primary === 'Synthetic Alpha' && bareAfterInvalid.additional.join('|') === 'Synthetic Beta';`,
  `  } catch (error) { p.unexpected = error && error.name ? error.name + ':' + (error.code || '') : 'unknown'; }`,
  `  async function rejectCase(key, invoke) {`,
  `    try { await invoke(); p.rejections[key] = 'resolved'; } catch (error) { p.rejections[key] = { name: error.name, code: error.code, api: error.api, isError: error instanceof Error }; }`,
  `  }`,
  `  await rejectCase('tOtherName', function () { return TavernHelper.getCharLorebooks({ name: 'Synthetic Other' }); });`,
  `  await rejectCase('tBookAsCharacter', function () { return TavernHelper.getCharLorebooks({ name: 'Synthetic Beta' }); });`,
  `  await rejectCase('tNameNumber', function () { return TavernHelper.getCharLorebooks({ name: 7 }); });`,
  `  await rejectCase('tNameNull', function () { return TavernHelper.getCharLorebooks({ name: null }); });`,
  `  await rejectCase('tCaseMismatch', function () { return TavernHelper.getCharLorebooks({ name: 'synthetic character' }); });`,
  `  await rejectCase('tTypeUnknown', function () { return TavernHelper.getCharLorebooks({ type: 'foreign' }); });`,
  `  await rejectCase('tTypeNull', function () { return TavernHelper.getCharLorebooks({ type: null }); });`,
  `  await rejectCase('tUnknownOption', function () { return TavernHelper.getCharLorebooks({ other: 'x' }); });`,
  `  await rejectCase('tNullOptions', function () { return TavernHelper.getCharLorebooks(null); });`,
  `  await rejectCase('bOtherName', function () { return getCharLorebooks({ name: 'Synthetic Other' }); });`,
  `  await rejectCase('bBookAsCharacter', function () { return getCharLorebooks({ name: 'Synthetic Beta' }); });`,
  `  await rejectCase('bNameNumber', function () { return getCharLorebooks({ name: 7 }); });`,
  `  await rejectCase('bTypeUnknown', function () { return getCharLorebooks({ type: 'foreign' }); });`,
  `  await rejectCase('bUnknownOption', function () { return getCharLorebooks({ other: 'x' }); });`,
  `  await rejectCase('bNullOptions', function () { return getCharLorebooks(null); });`,
  `  await rejectCase('bStringOptions', function () { return getCharLorebooks('current'); });`,
  `  await rejectCase('bArrayOptions', function () { return getCharLorebooks([]); });`,
  `  await rejectCase('bNumberOptions', function () { return getCharLorebooks(7); });`,
  `  await rejectCase('bFunctionOptions', function () { return getCharLorebooks(function () {}); });`,
  `  p.afterRejections = copyChar(TavernHelper.getCharLorebooks());`,
  `  p.bareAfterRejections = copyChar(getCharLorebooks());`,
  `  p.done = true;`,
  `})();`,
].join('\n');

const EMPTY_PROBE = [
  `(async function () {`,
  `  var p = window.__emptyLoreNamesProbe = { rejections: {} };`,
  `  function copyChar(value) { return { primary: value.primary, additional: value.additional.slice() }; }`,
  `  try {`,
  `    var names = TavernHelper.getLorebooks(); var bare = getLorebooks(); var char = TavernHelper.getCharLorebooks(); var bareChar = getCharLorebooks();`,
  `    p.names = names; p.bareNames = bare; p.char = copyChar(char); p.bareChar = copyChar(bareChar);`,
  `    p.shapes = Array.isArray(names) && Array.isArray(bare) && Object.getPrototypeOf(char) === Object.prototype && Array.isArray(char.additional) && typeof char.then === 'undefined';`,
  `    p.primary = TavernHelper.getCurrentCharPrimaryLorebook();`,
  `    p.clones = names !== bare && names !== TavernHelper.getLorebooks() && char !== bareChar && char !== TavernHelper.getCharLorebooks() && char.additional !== bareChar.additional;`,
  `    p.options = { primary: copyChar(TavernHelper.getCharLorebooks({ type: 'primary' })), additional: copyChar(getCharLorebooks({ type: 'additional' })), named: copyChar(TavernHelper.getCharLorebooks({ name: 'Synthetic Character', type: 'all' })) };`,
  `  } catch (error) { p.unexpected = error && error.name ? error.name + ':' + (error.code || '') : 'unknown'; }`,
  `  try { await getLorebookEntries('Synthetic Alpha'); p.rejections.missingBook = 'resolved'; } catch (error) { p.rejections.missingBook = { name: error.name, code: error.code, api: error.api, isError: error instanceof Error }; }`,
  `  p.done = true;`,
  `})();`,
].join('\n');

const UNAVAILABLE_PROBE = [
  `(function () {`,
  `  var p = window.__unavailableLoreNamesProbe = { outcomes: {} };`,
  `  function capture(key, invoke) {`,
  `    try {`,
  `      var result = invoke();`,
  `      var record = { thenable: !!result && typeof result.then === 'function' };`,
  `      p.outcomes[key] = record;`,
  `      result.then(function () { record.state = 'resolved'; }, function (error) { record.state = 'rejected'; record.name = error.name; record.code = error.code; record.api = error.api; record.isError = error instanceof Error; });`,
  `    } catch (error) { p.outcomes[key] = { state: 'threw', name: error.name }; }`,
  `  }`,
  `  capture('tavernLorebooks', function () { return TavernHelper.getLorebooks(); });`,
  `  capture('bareLorebooks', function () { return getLorebooks(); });`,
  `  capture('tavernCharLorebooks', function () { return TavernHelper.getCharLorebooks(); });`,
  `  capture('bareCharLorebooks', function () { return getCharLorebooks(); });`,
  `})();`,
].join('\n');

function installHost({ fnKey, stateKey }) {
  window[fnKey] = function mount(config) {
    try { if (window[stateKey] && typeof window[stateKey].destroy === 'function') window[stateKey].destroy(); } catch { /* ignore */ }
    return new Promise((resolve) => {
      const iframe = document.createElement('iframe');
      iframe.setAttribute('data-testid', 'card-stage-lorebook-names-probe');
      iframe.setAttribute('sandbox', 'allow-scripts');
      iframe.style.cssText = 'position:fixed;right:16px;bottom:16px;width:520px;height:360px;';
      let settled = false; let timer = null; let ack = null; let snapshotSent = false; let packetSent = false; let telemetryFinal = null;
      const events = [];
      const finish = () => { if (settled) return; settled = true; if (timer !== null) clearTimeout(timer); resolve({ state: 'complete', ack, telemetry: telemetryFinal, events }); };
      function onMessage(event) {
        if (!iframe.contentWindow || event.source !== iframe.contentWindow || !event.data || typeof event.data !== 'object') return;
        const data = event.data;
        if (data.nonce !== config.nonce) return;
        events.push(data.type);
        if (data.type === 'itavern-stage-ready' && !snapshotSent) { snapshotSent = true; iframe.contentWindow.postMessage({ type: 'itavern-stage-snapshot', nonce: config.nonce, snapshot: config.snapshot }, '*'); }
        else if (data.type === 'itavern-stage-rendered' && !packetSent) { packetSent = true; iframe.contentWindow.postMessage(config.packet, '*'); }
        else if (data.type === 'itavern-stage-facade-result' && ack === null) { ack = data; }
        else if (data.type === 'itavern-stage-telemetry' && data.final === true && telemetryFinal === null) { telemetryFinal = data; finish(); }
      }
      window.addEventListener('message', onMessage);
      window[stateKey] = { destroy() { window.removeEventListener('message', onMessage); if (timer !== null) clearTimeout(timer); if (iframe.parentNode) iframe.remove(); } };
      timer = setTimeout(() => { settled = true; if (iframe.parentNode) iframe.remove(); resolve({ state: 'timeout', ack, events }); }, config.timeoutMs || 8000);
      iframe.setAttribute('srcdoc', config.srcdoc);
      document.body.appendChild(iframe);
    });
  };
}

async function main() {
  assert.ok(EDGE, 'No Edge executable; set BROWSER_PATH');
  const packetFor = (nonce, modelSnapshot, probeName, source) => buildCardStageFacadePacket(nonce, [{ id: probeName, name: 'SyntheticLorebookNames', source }], { snapshot: modelSnapshot });
  const nonce = randomBytes(32).toString('hex');
  const packet = packetFor(nonce, snapshot, 'lorebook-names', POPULATED_PROBE);
  assert.deepEqual(packet.lorebookReadModel, buildCardStageLorebookReadModel(snapshot));
  const packetJson = JSON.stringify(packet.lorebookReadModel);
  for (const forbidden of ['internal-', 'entityKind', 'bookId', 'primary', 'characterId']) assert.equal(packetJson.includes(forbidden), false, 'read model leaked ' + forbidden);
  const srcdoc = buildCardStageFacadeSrcdoc(nonce, snapshot, packet.scripts);
  for (const forbidden of ['Synthetic Alpha', 'Synthetic Beta', 'ALPHA_ONE_CONTENT', 'internal-alpha']) assert.equal(srcdoc.includes(forbidden), false, 'srcdoc leaked ' + forbidden);

  const server = http.createServer((request, response) => { response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); response.end('<!doctype html><html><body><main>Synthetic lorebook names host</main></body></html>'); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  let browser = null;
  try {
    browser = await chromium.launch({ headless: true, executablePath: EDGE, args: ['--disable-gpu', '--disable-background-networking'] });
    const page = await browser.newPage();
    const pageErrors = [];
    page.on('pageerror', (error) => { pageErrors.push(String(error && error.message || error)); });
    await page.goto(base + '/', { waitUntil: 'domcontentloaded' });
    await page.evaluate(installHost, { fnKey: HOST_FN, stateKey: HOST_STATE });

    const run = async (cfg) => page.evaluate(({ fnKey, value }) => window[fnKey](value), { fnKey: HOST_FN, value: cfg });
    const frameProbe = async (name) => {
      const handle = await page.locator(FRAME_SELECTOR).elementHandle();
      const frame = await handle.contentFrame();
      await frame.waitForFunction((key) => window[key] && window[key].done === true, name, { timeout: 5000 });
      return frame.evaluate((key) => window[key], name);
    };

    const result = await run({ nonce, srcdoc, snapshot, packet, timeoutMs: 8000 });
    assert.equal(result.state, 'complete');
    assert.deepEqual(result.ack.counts, { received: 1, executed: 1, failed: 0 });
    assert.deepEqual(result.ack.errors, []);
    const p = await frameProbe('__loreNamesProbe');
    assert.equal(p.unexpected, undefined, 'script failed: ' + p.unexpected);
    assert.equal(p.functions, true);
    assert.deepEqual(p.tavernNames, ['Synthetic Alpha', 'Synthetic Beta']);
    assert.deepEqual(p.bareNames, ['Synthetic Alpha', 'Synthetic Beta']);
    assert.equal(p.namesShape, true, 'names are synchronous plain arrays without then');
    assert.equal(p.namesFresh, true, 'every names call returns a fresh array');
    assert.equal(p.namesEditIsolated, true, 'mutating returned names cannot alter later calls');
    assert.equal(p.extraNamesIgnored, true, 'getLorebooks ignores extra arguments like upstream');
    assert.equal(p.charKeys, 'primary,additional');
    assert.equal(p.charPlain, true, 'char lorebooks are a synchronous plain object with fresh array');
    const full = { primary: 'Synthetic Alpha', additional: ['Synthetic Beta'] };
    const primaryOnly = { primary: 'Synthetic Alpha', additional: [] };
    const additionalOnly = { primary: null, additional: ['Synthetic Beta'] };
    assert.deepEqual(p.tavernChar, full); assert.deepEqual(p.bareChar, full);
    assert.equal(p.charFresh, true, 'object and additional array are fresh every call');
    assert.equal(p.namesNotCharAdditional, true, 'names and additional never share arrays');
    assert.equal(p.charEditIsolated, true, 'mutating returned char lorebooks cannot alter later calls');
    assert.equal(p.primaryAfterEdits, true, 'primary lorebook accessor is unaffected by names mutations');
    assert.equal(p.entriesIntact, true, 'entry read model is unaffected by names mutations');
    assert.deepEqual(p.options, {
      empty: full, current: full, currentName: full, all: full,
      primary: primaryOnly, additional: additionalOnly, namedAdditional: additionalOnly,
      bareAdditional: additionalOnly, undefinedArg: full,
    });
    assert.equal(p.stateAfterInvalid, true);
    assert.deepEqual(p.afterRejections, full); assert.deepEqual(p.bareAfterRejections, full);
    const invalid = { name: 'TavernHelperInvalidArgumentsError', code: 'ITA_HOST_API_INVALID_ARGUMENTS', isError: true };
    for (const key of ['tOtherName', 'tBookAsCharacter', 'tNameNumber', 'tNameNull', 'tCaseMismatch', 'tTypeUnknown', 'tTypeNull', 'tUnknownOption', 'tNullOptions']) {
      assert.deepEqual(p.rejections[key], { ...invalid, api: 'TavernHelper.getCharLorebooks' }, 'rejection ' + key);
    }
    for (const key of ['bOtherName', 'bBookAsCharacter', 'bNameNumber', 'bTypeUnknown', 'bUnknownOption', 'bNullOptions', 'bStringOptions', 'bArrayOptions', 'bNumberOptions', 'bFunctionOptions']) {
      assert.deepEqual(p.rejections[key], { ...invalid, api: 'getCharLorebooks' }, 'rejection ' + key);
    }
    const host = result.telemetry.hostFacade;
    const calls = Object.fromEntries(host.apiCalls.calls.map((call) => [call.name, call]));
    assert.deepEqual(Object.keys(calls).sort(), ['TavernHelper.getCharLorebooks', 'TavernHelper.getCurrentCharPrimaryLorebook', 'TavernHelper.getLorebooks', 'getCharLorebooks', 'getCurrentCharPrimaryLorebook', 'getLorebookEntries', 'getLorebooks']);
    const totals = (name) => ({ count: calls[name].count, succeeded: calls[name].succeeded, rejected: calls[name].rejected, threw: calls[name].threw, returnedMessageCount: calls[name].returnedMessageCount });
    assert.deepEqual(totals('TavernHelper.getLorebooks'), { count: 4, succeeded: 4, rejected: 0, threw: 0, returnedMessageCount: 0 });
    assert.deepEqual(totals('getLorebooks'), { count: 3, succeeded: 3, rejected: 0, threw: 0, returnedMessageCount: 0 });
    assert.deepEqual(totals('TavernHelper.getCharLorebooks'), { count: 21, succeeded: 12, rejected: 9, threw: 0, returnedMessageCount: 0 });
    assert.deepEqual(totals('getCharLorebooks'), { count: 16, succeeded: 6, rejected: 10, threw: 0, returnedMessageCount: 0 });
    assert.deepEqual(calls['TavernHelper.getCharLorebooks'].signatures.map((sig) => sig.argCount + ':' + sig.types.join(',')).sort(), ['0:', '1:null', '1:object'].sort());
    assert.deepEqual(calls.getCharLorebooks.signatures.map((sig) => sig.argCount + ':' + sig.types.join(',')).sort(), ['0:', '1:array', '1:function', '1:null', '1:number', '1:object', '1:string', '1:undefined'].sort());
    assert.deepEqual(host.apiCalls.returnedMessageCount, 0);
    assert.equal(result.telemetry.errors.windowErrors, 0); assert.equal(result.telemetry.errors.unhandledRejections, 0); assert.deepEqual(result.telemetry.errors.entries, []);
    const serialized = JSON.stringify({ ack: result.ack, telemetry: result.telemetry });
    for (const secret of ['Synthetic Alpha', 'Synthetic Beta', 'ALPHA_ONE_CONTENT', 'BETA_ONLY_CONTENT', 'Foreign Book', 'Injected', 'Synthetic Character']) assert.equal(serialized.includes(secret), false, 'diagnostics retained ' + secret);

    const emptyNonce = randomBytes(32).toString('hex');
    const emptySnapshot = { ...snapshot, lorebook: { kind: 'lorebook', books: [], totalBooks: 0, returnedBooks: 0, totalEntries: 0, returnedEntries: 0, omittedEntries: 0, truncated: false } };
    const emptyPacket = packetFor(emptyNonce, emptySnapshot, 'empty-lorebook-names', EMPTY_PROBE);
    const emptyResult = await run({ nonce: emptyNonce, srcdoc: buildCardStageFacadeSrcdoc(emptyNonce, emptySnapshot, emptyPacket.scripts), snapshot: emptySnapshot, packet: emptyPacket, timeoutMs: 8000 });
    assert.equal(emptyResult.state, 'complete'); assert.deepEqual(emptyResult.ack.errors, []);
    const e = await frameProbe('__emptyLoreNamesProbe');
    assert.equal(e.unexpected, undefined, 'empty script failed: ' + e.unexpected);
    assert.deepEqual(e.names, []); assert.deepEqual(e.bareNames, []);
    assert.deepEqual(e.char, { primary: null, additional: [] }); assert.deepEqual(e.bareChar, { primary: null, additional: [] });
    assert.equal(e.shapes, true); assert.equal(e.primary, null); assert.equal(e.clones, true);
    assert.deepEqual(e.options, { primary: { primary: null, additional: [] }, additional: { primary: null, additional: [] }, named: { primary: null, additional: [] } });
    assert.deepEqual(e.rejections.missingBook, { name: 'TavernHelperInvalidArgumentsError', code: 'ITA_HOST_API_INVALID_ARGUMENTS', api: 'getLorebookEntries', isError: true });
    assert.deepEqual(emptyResult.telemetry.errors, { windowErrors: 0, unhandledRejections: 0, unrecorded: 0, entries: [] });
    const emptyCalls = Object.fromEntries(emptyResult.telemetry.hostFacade.apiCalls.calls.map((call) => [call.name, call]));
    assert.deepEqual([emptyCalls['TavernHelper.getLorebooks'].succeeded, emptyCalls['TavernHelper.getLorebooks'].rejected], [2, 0]);
    assert.deepEqual([emptyCalls.getLorebooks.succeeded, emptyCalls.getLorebooks.rejected], [1, 0]);
    assert.deepEqual([emptyCalls['TavernHelper.getCharLorebooks'].succeeded, emptyCalls['TavernHelper.getCharLorebooks'].rejected], [4, 0]);
    assert.deepEqual([emptyCalls.getCharLorebooks.succeeded, emptyCalls.getCharLorebooks.rejected], [2, 0]);
    assert.deepEqual([emptyCalls.getLorebookEntries.succeeded, emptyCalls.getLorebookEntries.rejected], [0, 1]);

    const unavailableNonce = randomBytes(32).toString('hex');
    const unavailableSnapshot = { ...snapshot, lorebook: { books: [], totalEntries: 0, returnedEntries: 0 } };
    const unavailablePacket = packetFor(unavailableNonce, unavailableSnapshot, 'unavailable-lorebook-names', UNAVAILABLE_PROBE);
    assert.equal('lorebookReadModel' in unavailablePacket, false);
    const unavailableResult = await run({ nonce: unavailableNonce, srcdoc: buildCardStageFacadeSrcdoc(unavailableNonce, unavailableSnapshot, unavailablePacket.scripts), snapshot: unavailableSnapshot, packet: unavailablePacket, timeoutMs: 8000 });
    assert.equal(unavailableResult.state, 'complete'); assert.deepEqual(unavailableResult.ack.errors, []);
    const frameHandle = await page.locator(FRAME_SELECTOR).elementHandle();
    const unavailableFrame = await frameHandle.contentFrame();
    const u = await unavailableFrame.evaluate(() => window.__unavailableLoreNamesProbe.outcomes);
    const expectedUnavailable = {
      tavernLorebooks: ['TavernHelper.getLorebooks', 'TavernHelperUnavailableError', 'ITA_HOST_API_UNAVAILABLE'],
      bareLorebooks: ['getLorebooks', 'TavernHelperUnavailableError', 'ITA_HOST_API_UNAVAILABLE'],
      tavernCharLorebooks: ['TavernHelper.getCharLorebooks', 'TavernHelperUnavailableError', 'ITA_HOST_API_UNAVAILABLE'],
      bareCharLorebooks: ['getCharLorebooks', 'TavernHelperUnavailableError', 'ITA_HOST_API_UNAVAILABLE'],
    };
    for (const [key, [api, name, code]] of Object.entries(expectedUnavailable)) assert.deepEqual(u[key], { thenable: true, state: 'rejected', name, code, api, isError: true }, 'unavailable ' + key);
    assert.deepEqual(unavailableResult.telemetry.errors, { windowErrors: 0, unhandledRejections: 0, unrecorded: 0, entries: [] });
    const unavailableCalls = Object.fromEntries(unavailableResult.telemetry.hostFacade.apiCalls.calls.map((call) => [call.name, call]));
    for (const api of Object.values(expectedUnavailable).map((entry) => entry[0])) assert.deepEqual([unavailableCalls[api].succeeded, unavailableCalls[api].rejected, unavailableCalls[api].threw], [0, 1, 0], 'unavailable call ' + api);
    assert.equal(pageErrors.length, 0, 'uncaught host errors: ' + pageErrors.join(' | '));
    console.log('Card Stage lorebook names synthetic E2E: all steps passed.');
  } finally {
    try { await browser?.close(); } catch { /* ignore */ }
    await new Promise((resolve) => server.close(resolve));
  }
}
await main().catch((error) => { console.error(error); process.exitCode = 1; });
