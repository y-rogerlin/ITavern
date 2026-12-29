#!/usr/bin/env node
/** Synthetic-only proof of typed read-only lorebook projections in the opaque facade. */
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
const HOST_FN = '__cardStageLorebookMount';
const HOST_STATE = '__cardStageLorebookState';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function entry(overrides) {
  return { title: 'Entry', keys: [], secondaryKeys: [], enabled: true, strategy: '关键词', content: 'content', position: '角色定义后', probability: 100, order: 10, depth: null, ...overrides };
}
const snapshot = {
  kind: 'card-stage.snapshot', readOnly: true, protocolVersion: '1',
  lease: { id: 'lease-synthetic-lore', sessionId: 'session-synthetic-lore' },
  character: { name: 'Synthetic lore character' }, persona: {}, variables: { chat: {} },
  chat: { title: 'Synthetic lore chat', messages: [{ index: 0, role: 'user', name: 'SyntheticUser', content: 'Synthetic lore message.' }] },
  lorebook: {
    kind: 'lorebook', totalBooks: 2, returnedBooks: 2, totalEntries: 3, returnedEntries: 3, omittedEntries: 0, truncated: false,
    books: [
      { kind: 'lorebook.book', id: 'internal-book-alpha-not-for-scripts', name: 'Synthetic Alpha', entries: [
        { kind: 'lorebook.entry', id: 'internal-entry-alpha-1', bookId: 'internal-book-alpha-not-for-scripts', title: 'Alpha One', keys: ['tide', 'moon'], secondaryKeys: ['night'], enabled: true, strategy: '常驻', content: 'ALPHA_ONE_CONTENT', position: '角色定义后', probability: 100, order: 10, entityKind: 'auto', depth: null },
        { kind: 'lorebook.entry', id: 'internal-entry-alpha-2', bookId: 'internal-book-alpha-not-for-scripts', title: 'Alpha Two', keys: ['harbor'], secondaryKeys: [], enabled: false, strategy: '关键词', content: 'ALPHA_TWO_CONTENT', position: '角色定义前', probability: 55, order: 20, entityKind: 'auto', depth: 4 },
      ] },
      { kind: 'lorebook.book', id: 'internal-book-beta-not-for-scripts', name: 'Synthetic Beta', entries: [
        { kind: 'lorebook.entry', id: 'internal-entry-beta-1', bookId: 'internal-book-beta-not-for-scripts', title: 'Beta Only', keys: ['bell'], secondaryKeys: ['echo'], enabled: true, strategy: '关键词', content: 'BETA_ONLY_CONTENT', position: '@深度 2', probability: 80, order: 5, entityKind: 'auto', depth: 2 },
      ] },
    ],
  },
};

const PROBE = [
  `(async function () {`,
  `  var p = window.__loreProbe = { rejections: {} };`,
  `  try {`,
  `    var primaryPromise = getCurrentCharPrimaryLorebook();`,
  `    p.primaryIsPromise = primaryPromise instanceof Promise && typeof primaryPromise.then === 'function';`,
  `    p.primary = await primaryPromise;`,
  `    p.tavernPrimary = await TavernHelper.getCurrentCharPrimaryLorebook();`,
  `    var first = await TavernHelper.getLorebookEntries('Synthetic Alpha');`,
  `    var again = await getLorebookEntries('Synthetic Alpha');`,
  `    var beta = await TavernHelper.getLorebookEntries('Synthetic Beta');`,
  `    p.alpha = first.map(function (e) { return { uid: e.uid, comment: e.comment, content: e.content, key: e.key.slice(), keysecondary: e.keysecondary.slice(), keys: e.keys.slice(), constant: e.constant, selective: e.selective, enabled: e.enabled, disable: e.disable, type: e.type, order: e.order, position: e.position, probability: e.probability, depth: e.depth }; });`,
  `    p.alphaKeys = first.map(function (e) { return Object.keys(e).sort().join(','); });`,
  `    p.alphaPlain = first.every(function (e) { return Object.getPrototypeOf(e) === Object.prototype && Array.isArray(e.key) && Object.getPrototypeOf(e.key) === Array.prototype && Object.getPrototypeOf(e.keysecondary) === Array.prototype && Object.getPrototypeOf(e.keys) === Array.prototype; });`,
  `    p.beta = beta.map(function (e) { return [e.uid, e.comment, e.key.join('|'), e.keysecondary.join('|'), e.content, e.order, e.probability, e.depth, e.enabled, e.disable, e.type, e.constant, e.selective]; });`,
  `    p.betaKeys = beta.map(function (e) { return Object.keys(e).sort().join(','); });`,
  `    p.fresh = first !== again && first[0] !== again[0] && first[0].key !== again[0].key && first[0].keysecondary !== again[0].keysecondary && first[0].keys !== again[0].keys;`,
  `    first[0].comment = 'MUTATED'; first[0].content = 'MUTATED'; first[0].uid = 999; first[0].enabled = true; first[0].disable = false; first[0].key.push('injected'); first[0].keysecondary.length = 0; first[0].keys.push('injected'); first[0].order = -1; first.push({ uid: 77 }); first[1].content = 'MUTATED';`,
  `    var after = await TavernHelper.getLorebookEntries('Synthetic Alpha');`,
  `    p.isolated = after !== first && after.length === 2 && after[0].comment === 'Alpha One' && after[0].content === 'ALPHA_ONE_CONTENT' && after[0].uid === 0 && after[0].key.join('|') === 'tide|moon' && after[0].keysecondary.join('|') === 'night' && after[0].keys.join('|') === 'tide|moon' && after[0].order === 10 && after[1].content === 'ALPHA_TWO_CONTENT';`,
  `    var betaAgain = await TavernHelper.getLorebookEntries('Synthetic Beta');`,
  `    p.betaIsolated = betaAgain.length === 1 && betaAgain[0].comment === 'Beta Only';`,
  `    p.modelSerialized = JSON.stringify(p.alpha).indexOf('internal-') < 0 && JSON.stringify(p.alpha).indexOf('entityKind') < 0;`,
  `  } catch (error) { p.unexpected = error && error.name ? error.name + ':' + (error.code || '') : 'unknown'; }`,
  `  async function rejectCase(key, invoke) {`,
  `    try { await invoke(); p.rejections[key] = 'resolved'; } catch (error) { p.rejections[key] = { name: error.name, code: error.code, api: error.api, isError: error instanceof Error }; }`,
  `  }`,
  `  await rejectCase('unknown', function () { return getLorebookEntries('Synthetic Gamma'); });`,
  `  await rejectCase('near', function () { return TavernHelper.getLorebookEntries('Synthetic Alpha '); });`,
  `  await rejectCase('case', function () { return TavernHelper.getLorebookEntries('synthetic alpha'); });`,
  `  await rejectCase('number', function () { return TavernHelper.getLorebookEntries(7); });`,
  `  await rejectCase('null', function () { return getLorebookEntries(null); });`,
  `  await rejectCase('missing', function () { return TavernHelper.getLorebookEntries(); });`,
  `  await rejectCase('unavailable', function () { return SillyTavern.getLorebookEntries('Synthetic Alpha'); });`,
  `  p.done = true;`,
  `})();`,
].join('\n');

function installHost({ fnKey, stateKey }) {
  window[fnKey] = function mount(config) {
    try { if (window[stateKey] && typeof window[stateKey].destroy === 'function') window[stateKey].destroy(); } catch { /* ignore */ }
    return new Promise((resolve) => {
      const iframe = document.createElement('iframe');
      iframe.setAttribute('data-testid', 'card-stage-lorebook-probe');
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
  const nonce = randomBytes(32).toString('hex');
  const scripts = [{ id: 'lorebook-read', name: 'SyntheticLorebookRead', source: PROBE }];
  const packet = buildCardStageFacadePacket(nonce, scripts, { snapshot });
  assert.deepEqual(packet.lorebookReadModel, buildCardStageLorebookReadModel(snapshot));
  assert.deepEqual(Object.keys(packet).sort(), ['lorebookReadModel', 'nonce', 'protocolVersion', 'readModel', 'scripts', 'type']);
  assert.equal(JSON.stringify(packet.lorebookReadModel).includes('internal-'), false);
  assert.equal(JSON.stringify(packet.lorebookReadModel).includes('entityKind'), false);
  for (const forbidden of ['internal-', 'Synthetic Alpha', 'Synthetic Beta', 'ALPHA_ONE_CONTENT', 'BETA_ONLY_CONTENT']) assert.equal(buildCardStageFacadeSrcdoc(nonce, snapshot, scripts).includes(forbidden), false, 'srcdoc leaked ' + forbidden);
  const clone = buildCardStageLorebookReadModel(snapshot);
  clone.books[0].entries[0].comment = 'MUTATED'; clone.books[0].entries[0].key.push('injected'); clone.books[0].entries[1].content = 'MUTATED';
  const fresh = buildCardStageLorebookReadModel(snapshot);
  assert.equal(fresh.books[0].entries[0].comment, 'Alpha One');
  assert.deepEqual(fresh.books[0].entries[0].key, ['tide', 'moon']);
  assert.equal(fresh.books[0].entries[1].content, 'ALPHA_TWO_CONTENT');
  assert.deepEqual(buildCardStageLorebookReadModel({ ...snapshot, lorebook: { kind: 'lorebook', books: [] } }).books, []);
  assert.equal('lorebookReadModel' in buildCardStageFacadePacket(nonce, scripts, { snapshot: { ...snapshot, lorebook: { books: [] } } }), false);
  const badLore = (change) => ({ ...snapshot, lorebook: change(snapshot.lorebook) });
  const badEntry = (change) => badLore((lore) => ({ ...lore, books: [{ ...lore.books[0], entries: [{ ...lore.books[0].entries[0], ...change }] }] }));
  for (const bad of [
    badLore(() => null), badLore(() => ({ kind: 'other', books: [] })), badLore(() => ({ kind: 'lorebook', books: 'no' })),
    badLore((lore) => ({ ...lore, books: [{ name: 7, entries: [] }] })), badLore((lore) => ({ ...lore, books: [{ name: 'x', entries: [null] }] })),
    badEntry({ keys: 'not-array' }), badEntry({ keys: [7] }), badEntry({ secondaryKeys: null }), badEntry({ title: 7 }), badEntry({ enabled: 'yes' }),
    badEntry({ order: 1.5 }), badEntry({ probability: 101 }), badEntry({ probability: '100' }), badEntry({ depth: -1 }), badEntry({ content: 7 }),
  ]) assert.throws(() => buildCardStageLorebookReadModel(bad));
  assert.throws(() => buildCardStageLorebookReadModel({ ...snapshot, readOnly: false }));

  const srcdoc = buildCardStageFacadeSrcdoc(nonce, snapshot, scripts);
  const server = http.createServer((request, response) => { response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); response.end('<!doctype html><html><body><main>Synthetic lorebook host</main></body></html>'); });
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
    const result = await page.evaluate(({ fnKey, cfg }) => window[fnKey](cfg), { fnKey: HOST_FN, cfg: { nonce, srcdoc, snapshot, packet, timeoutMs: 8000 } });
    assert.equal(result.state, 'complete');
    assert.ok(result.telemetry, 'final telemetry received');
    assert.deepEqual(result.ack.counts, { received: 1, executed: 1, failed: 0 });
    assert.deepEqual(result.ack.errors, []);
    const frame = await (await page.locator('[data-testid="card-stage-lorebook-probe"]').elementHandle()).contentFrame();
    await frame.waitForFunction(() => window.__loreProbe && window.__loreProbe.done === true, null, { timeout: 5000 });
    const p = await frame.evaluate(() => window.__loreProbe);
    assert.equal(p.unexpected, undefined, 'script failed: ' + p.unexpected);
    assert.equal(p.primaryIsPromise, false);
    assert.equal(p.primary, 'Synthetic Alpha'); assert.equal(p.tavernPrimary, 'Synthetic Alpha');
    const expectedKeys = 'comment,constant,content,depth,disable,enabled,key,keys,keysecondary,order,position,probability,selective,type,uid';
    assert.deepEqual(p.alphaKeys, [expectedKeys, expectedKeys]);
    assert.deepEqual(p.betaKeys, [expectedKeys]);
    assert.equal(p.alphaPlain, true);
    assert.deepEqual(p.alpha.map((e) => [e.uid, e.comment, e.content, e.key.join('|'), e.keysecondary.join('|'), e.keys.join('|'), e.constant, e.selective, e.enabled, e.disable, e.type, e.order, e.position, e.probability, e.depth]), [
      [0, 'Alpha One', 'ALPHA_ONE_CONTENT', 'tide|moon', 'night', 'tide|moon', true, true, true, false, 'constant', 10, '角色定义后', 100, null],
      [1, 'Alpha Two', 'ALPHA_TWO_CONTENT', 'harbor', '', 'harbor', false, false, false, true, 'selective', 20, '角色定义前', 55, 4],
    ]);
    assert.deepEqual(p.beta, [[0, 'Beta Only', 'bell', 'echo', 'BETA_ONLY_CONTENT', 5, 80, 2, true, false, 'selective', false, true]]);
    assert.equal(p.fresh, true); assert.equal(p.isolated, true); assert.equal(p.betaIsolated, true); assert.equal(p.modelSerialized, true);
    const invalid = { name: 'TavernHelperInvalidArgumentsError', code: 'ITA_HOST_API_INVALID_ARGUMENTS', isError: true };
    for (const [key, api] of [['unknown', 'getLorebookEntries'], ['near', 'TavernHelper.getLorebookEntries'], ['case', 'TavernHelper.getLorebookEntries'], ['number', 'TavernHelper.getLorebookEntries'], ['null', 'getLorebookEntries'], ['missing', 'TavernHelper.getLorebookEntries']]) {
      assert.deepEqual(p.rejections[key], { ...invalid, api }, 'rejection ' + key);
    }
    assert.deepEqual(p.rejections.unavailable, { name: 'TavernHelperUnavailableError', code: 'ITA_HOST_API_UNAVAILABLE', api: 'SillyTavern.getLorebookEntries', isError: true });
    const calls = Object.fromEntries(result.telemetry.hostFacade.apiCalls.calls.map((call) => [call.name, call]));
    assert.deepEqual(Object.keys(calls).sort(), ['SillyTavern.getLorebookEntries', 'TavernHelper.getCurrentCharPrimaryLorebook', 'TavernHelper.getLorebookEntries', 'getCurrentCharPrimaryLorebook', 'getLorebookEntries']);
    assert.deepEqual(result.telemetry.errors, { windowErrors: 0, unhandledRejections: 0, unrecorded: 0, entries: [] });
    for (const name of ['TavernHelper.getCurrentCharPrimaryLorebook', 'getCurrentCharPrimaryLorebook']) assert.deepEqual([calls[name].count, calls[name].succeeded, calls[name].rejected, calls[name].returnedMessageCount], [1, 1, 0, 0]);
    assert.deepEqual([calls['TavernHelper.getLorebookEntries'].count, calls['TavernHelper.getLorebookEntries'].succeeded, calls['TavernHelper.getLorebookEntries'].rejected, calls['TavernHelper.getLorebookEntries'].returnedMessageCount], [8, 4, 4, 0]);
    assert.deepEqual([calls.getLorebookEntries.count, calls.getLorebookEntries.succeeded, calls.getLorebookEntries.rejected], [3, 1, 2]);
    assert.deepEqual(calls['TavernHelper.getLorebookEntries'].signatures.map((sig) => [String(sig.argCount), sig.types.join(','), sig.count]).sort(), [['0', '', 1], ['1', 'number', 1], ['1', 'string', 6]]);
    assert.equal(JSON.stringify(result.ack).includes('ALPHA_ONE_CONTENT'), false, 'ack must not retain lorebook content');
    assert.equal(JSON.stringify(result.telemetry).includes('ALPHA_ONE_CONTENT'), false, 'telemetry must not retain lorebook content');
    assert.equal(pageErrors.length, 0, 'uncaught host errors: ' + pageErrors.join(' | '));
    console.log('Card Stage lorebook read synthetic E2E: all steps passed.');
  } finally {
    try { await browser?.close(); } catch { /* ignore */ }
    await new Promise((resolve) => server.close(resolve));
  }
}
await main().catch((error) => { console.error(error); process.exitCode = 1; });
