#!/usr/bin/env node
/**
 * Synthetic-only execution-transport proof for the isolated Card Stage frame.
 * Uses a fresh temp backend and real Edge. No real card content is copied, no production UI uses
 * the execution utility, and the backend bundle remains executionEnabled:false.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { createHash, pbkdf2Sync, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { buildCardStageExecutionPacket, buildCardStageExecutionSrcdoc } from '../src/utils/cardStageExecutionDocument.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EDGE = [process.env.BROWSER_PATH, 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].filter(Boolean).find((p) => fs.existsSync(p));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'itavern-card-stage-exec-'));
const CARD_ID = 'char-stage-exec-probe';
const CARD_NAME = '合成执行探针卡（非真实角色）';
const SESSION_TITLE = '合成执行探针会话';
const SOURCE_MARKER = 'SYNTHETIC_STAGE_EXEC_PROBE_SOURCE_NOT_A_REAL_CARD';
const DISABLED_MARKER = 'SYNTHETIC_DISABLED_SCRIPT_MUST_NOT_BE_DELIVERED';
const AUTH_USER = 'stage-exec-e2e-temp';
const AUTH_PASSWORD = 'Stage-Exec-E2E-' + randomBytes(18).toString('base64url');
const PROBE_FIRST = [
  `/* ${SOURCE_MARKER}: harmless synthetic DOM probe; never a real card script. */`,
  `(function () {`,
  `  'use strict';`,
  `  window.__probeRuns = (window.__probeRuns || 0) + 1;`,
  `  window.__probeOrder = (window.__probeOrder || []).concat('first');`,
  `  window.__hostileLiteral = "</script><img src=x onerror=window.parent.__cardStageProbePwned='hostile'><!--";`,
  `  var status = document.createElement('p');`,
  `  status.id = 'synthetic-probe-status';`,
  `  status.textContent = 'synthetic probe ran inside opaque frame';`,
  `  document.body.appendChild(status);`,
  `  var results = {};`,
  `  window.__probeResults = results;`,
  `  try { void window.parent.document.body.innerHTML; results.parentDocument = 'allowed'; } catch (error) { results.parentDocument = error.name; }`,
  `  try { window.parent.__cardStageHostProbeCanary = 'frame-wrote-parent-global'; results.parentGlobalWrite = 'written'; } catch (error) { results.parentGlobalWrite = error.name; }`,
  `  try { window.parent.document.body.setAttribute('data-card-stage-probe-pwned', '1'); results.parentDomWrite = 'written'; } catch (error) { results.parentDomWrite = error.name; }`,
  `  try { window.localStorage.setItem('cardStageProbe', '1'); results.localStorage = 'written'; } catch (error) { results.localStorage = error.name; }`,
  `  try { window.sessionStorage.setItem('cardStageProbe', '1'); results.sessionStorage = 'written'; } catch (error) { results.sessionStorage = error.name; }`,
  `  try {`,
  `    var request = window.fetch('https://example.invalid/itavern-stage-exec-probe?from=synthetic-script', { mode: 'no-cors', cache: 'no-store' });`,
  `    results.fetch = 'requested';`,
  `    if (request && typeof request.then === 'function') request.then(function () { results.fetch = 'resolved'; }, function () { results.fetch = 'rejected'; });`,
  `  } catch (error) { results.fetch = 'threw:' + error.name; }`,
  `})();`,
].join('\n');
const PROBE_SECOND = [
  `/* ${SOURCE_MARKER}: second harmless synthetic probe. */`,
  `window.__probeRuns = (window.__probeRuns || 0) + 1;`,
  `window.__probeOrder = (window.__probeOrder || []).concat('second');`,
  `if (window.__probeResults) window.__probeResults.secondSawFirst = Array.isArray(window.__probeOrder) && window.__probeOrder[0] === 'first';`,
].join('\n');
const ERROR_PROBES = [
  { id: 'synthetic-ok-1', name: 'SyntheticOkFirst', source: `window.__probeErrorOrder = ['ok-1'];` },
  { id: 'synthetic-throws', name: 'SyntheticThrows', source: `window.__probeErrorOrder.push('throws-entered');\nthrow new Error('SYNTHETIC_PROBE_THROW');` },
  { id: 'synthetic-syntax', name: 'SyntheticSyntaxError', source: `window.__probeErrorOrder.push('syntax-must-not-run');\nfunction broken( {` },
  { id: 'synthetic-ok-after', name: 'SyntheticOkAfterErrors', source: `window.__probeErrorOrder.push('ok-after-errors');\nwindow.__probeAfterErrors = (window.__probeAfterErrors || 0) + 1;` },
];
const results = [];
const failures = [];
const pageErrors = [];
const consoleErrors = [];
let backend = null;
let browser = null;
let base = '';
let backendLog = '';
let nodeCookies = '';
let nodeCsrf = '';

async function step(name, fn) {
  try { await fn(); results.push({ name, ok: true }); console.log('  PASS ' + name); }
  catch (err) { results.push({ name, ok: false }); failures.push(name + ': ' + (err?.message || err)); console.log('  FAIL ' + name + '\n    ' + String(err?.stack || err).split('\n').slice(0, 8).join('\n    ')); }
}
async function waitUntil(fn, timeout = 12000, interval = 60, label = 'condition') {
  const end = Date.now() + timeout; let last;
  while (Date.now() < end) {
    try { last = await fn(); if (last) return last; } catch (err) { last = err; }
    await sleep(interval);
  }
  throw new Error(`Timeout waiting for ${label}: ${last?.message || last}`);
}
const freePort = () => new Promise((resolve, reject) => {
  const socket = net.createServer();
  socket.listen(0, '127.0.0.1', () => { const port = socket.address().port; socket.close(() => resolve(port)); });
  socket.on('error', reject);
});
async function api(pathname, opts = {}) {
  const method = String(opts.method || 'GET').toUpperCase();
  const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
  if (nodeCookies) headers.Cookie = nodeCookies;
  if (nodeCsrf && !['GET', 'HEAD', 'OPTIONS'].includes(method)) headers['X-CSRF-Token'] = nodeCsrf;
  const res = await fetch(base + pathname, { ...opts, headers });
  const text = await res.text(); let data;
  try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
  if (!res.ok) throw new Error(`${pathname} -> HTTP ${res.status}: ${text.slice(0, 220)}`);
  return data;
}
async function harnessLogin() {
  await waitUntil(async () => { try { return (await fetch(base + '/api/health')).ok; } catch { return false; } }, 18000, 100, 'fresh authenticated backend health');
  const res = await fetch(base + '/login', {
    method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: base },
    body: new URLSearchParams({ username: AUTH_USER, password: AUTH_PASSWORD, next: '/' }).toString(),
  });
  assert.equal(res.status, 303, 'harness login accepted');
  const setCookies = res.headers.getSetCookie();
  nodeCookies = setCookies.map((value) => value.split(';')[0]).join('; ');
  const csrfPair = setCookies.map((value) => value.split(';')[0]).find((value) => value.startsWith('lin_csrf='));
  assert.ok(csrfPair && nodeCookies.includes('lin_session='), 'authenticated harness session and CSRF cookies issued');
  nodeCsrf = decodeURIComponent(csrfPair.slice('lin_csrf='.length));
}
async function directStage(pathname, token) {
  const headers = { Cookie: nodeCookies };
  if (token !== undefined) headers['X-Card-Stage-Lease'] = token;
  const res = await fetch(base + pathname, { headers });
  const text = await res.text(); let body;
  try { body = text ? JSON.parse(text) : {}; } catch { body = {}; }
  return { status: res.status, body, text };
}
function writeSyntheticCard(scripts) {
  const extensions = { tavern_helper: [['scripts', scripts], ['variables', { syntheticProbeOnly: true }]], regex_scripts: [] };
  const raw = {
    spec: 'chara_card_v3', spec_version: '3.0', name: CARD_NAME,
    data: { name: CARD_NAME, description: 'Synthetic execution-transport fixture only.', first_mes: 'Synthetic greeting.', extensions },
  };
  const db = new DatabaseSync(path.join(tempDir, 'data', 'lin-tavern.db'));
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    const result = db.prepare('UPDATE characters SET raw_json=?, updated_at=? WHERE id=?').run(JSON.stringify(raw), new Date().toISOString(), CARD_ID);
    assert.equal(Number(result.changes), 1, 'synthetic character raw_json updated');
  } finally { db.close(); }
  return extensions;
}

const HOST_KEY = '__cardStageExecProbe';
const HOST_FN = '__cardStageMountProbe';
async function main() {
  if (!EDGE) throw new Error('No Edge executable; set BROWSER_PATH');
  const port = await freePort(); base = `http://127.0.0.1:${port}`;
  const authFile = path.join(tempDir, 'auth.json');
  const salt = randomBytes(32);
  const iterations = 120000;
  fs.writeFileSync(authFile, JSON.stringify({ username: AUTH_USER, salt: salt.toString('hex'), iterations, password_hash: pbkdf2Sync(AUTH_PASSWORD, salt, iterations, 32, 'sha256').toString('hex') }), { mode: 0o600 });
  backend = spawn(process.env.PYTHON || 'python', ['-m', 'backend.main', '--host', '127.0.0.1', '--port', String(port), '--data-dir', path.join(tempDir, 'data'), '--site-dir', path.join(ROOT, 'dist')], {
    cwd: ROOT,
    env: { ...process.env, LIN_TAVERN_AUTH_REQUIRED: '1', LIN_TAVERN_AUTH_FILE: authFile, LIN_TAVERN_SESSION_TTL: '3600', LIN_TAVERN_CHAT_MEDIA_WORKER: '0', LIN_TAVERN_STAGE_MAINTENANCE: '0', PYTHONIOENCODING: 'utf-8' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  backend.stdout.on('data', (d) => { backendLog += d; }); backend.stderr.on('data', (d) => { backendLog += d; });
  await harnessLogin();

  const enabledScripts = [
    { type: 'script', id: 'synthetic-probe-first', name: 'SyntheticProbeFirst', enabled: true, content: PROBE_FIRST },
    { type: 'script', id: 'synthetic-probe-second', name: 'SyntheticProbeSecond', enabled: true, content: PROBE_SECOND },
    { type: 'script', id: 'synthetic-disabled', name: 'SyntheticDisabled', enabled: false, content: `/* ${DISABLED_MARKER} */` },
  ];
  const extensions = { tavern_helper: [['scripts', enabledScripts], ['variables', { syntheticProbeOnly: true }]], regex_scripts: [] };
  await api('/api/characters', { method: 'POST', body: JSON.stringify({ id: CARD_ID, name: CARD_NAME, description: 'Synthetic execution-transport fixture only.', firstMes: 'Synthetic greeting.', extensions }) });
  writeSyntheticCard(enabledScripts);
  const session = await api('/api/sessions', { method: 'POST', body: JSON.stringify({ charId: CARD_ID, title: SESSION_TITLE }) });
  assert.ok(session.id, 'synthetic session created');
  await api('/api/sessions/' + encodeURIComponent(session.id) + '/messages', { method: 'POST', body: JSON.stringify({ role: 'user', content: 'Synthetic inert-render message, not real card content.' }) });

  let leaseToken = ''; let snapshot = null; let bundle = null; let nonce = ''; let srcdoc = ''; let packet = null;
  await step('fresh backend: enable isolated consent, grant exact fingerprint, issue short lease; snapshot + runtime-bundle typed and lease-gated', async () => {
    await api('/api/card-scripts/settings', { method: 'PUT', body: JSON.stringify({ enabled: true, confirm: true }) });
    const state = await api('/api/card-scripts');
    assert.equal(state.globalEnabled, true);
    const item = state.items.find((entry) => entry.characterId === CARD_ID);
    assert.ok(item && item.fingerprint, 'synthetic card inventory available');
    const granted = await api('/api/card-scripts/' + encodeURIComponent(CARD_ID) + '/grant', { method: 'POST', body: JSON.stringify({ fingerprint: item.fingerprint, scope: 'isolated', confirm: true }) });
    assert.equal(granted.item.active, true, 'isolated synthetic consent active');
    const issued = await api('/api/card-stage/leases', { method: 'POST', body: JSON.stringify({ characterId: CARD_ID, sessionId: session.id, ttlSeconds: 60 }) });
    leaseToken = issued.leaseToken;
    assert.match(leaseToken, /^[A-Za-z0-9_-]{43}$/, 'lease token issued');
    const snap = await directStage('/api/card-stage/snapshot', leaseToken);
    assert.equal(snap.status, 200); snapshot = snap.body;
    assert.equal(snapshot.kind, 'card-stage.snapshot'); assert.equal(snapshot.readOnly, true); assert.equal(snapshot.character.name, CARD_NAME);
    assert.ok(!snap.text.includes(leaseToken), 'raw lease token is not echoed in snapshot');
    const denied = await directStage('/api/card-stage/runtime-bundle');
    assert.equal(denied.status, 403, 'bundle without lease bearer is refused');
    assert.equal(denied.body.code, 'invalid_lease'); assert.ok(!denied.text.includes('SYNTHETIC_STAGE_EXEC_PROBE_SOURCE_NOT_A_REAL_CARD'), 'refused response leaks no source');
    const raw = await directStage('/api/card-stage/runtime-bundle', leaseToken);
    assert.equal(raw.status, 200); bundle = raw.body;
    assert.equal(bundle.kind, 'card-stage.runtime-bundle'); assert.equal(bundle.protocolVersion, '1'); assert.equal(bundle.characterId, CARD_ID);
    assert.equal(bundle.leaseId, issued.lease.id); assert.equal(bundle.scope, 'isolated');
    assert.equal(bundle.executionEnabled, false, 'backend still advertises execution disabled');
    assert.equal(bundle.inlineScriptsOmitted, true, 'inline replacement scripts remain omitted');
    assert.equal(bundle.omittedDisabledScripts, 1, 'one disabled script omitted');
    assert.equal(bundle.scripts.length, 2, 'exactly two enabled synthetic scripts delivered');
    assert.deepEqual(bundle.scripts.map((s) => s.name), ['SyntheticProbeFirst', 'SyntheticProbeSecond']);
    assert.deepEqual(bundle.scripts.map((s) => s.source), [PROBE_FIRST, PROBE_SECOND]);
    let total = 0;
    for (const script of bundle.scripts) {
      const bytes = Buffer.byteLength(script.source, 'utf8');
      total += bytes;
      assert.equal(script.size, bytes, 'bundle size is UTF-8 byte length');
      assert.equal(script.sha256, createHash('sha256').update(script.source, 'utf8').digest('hex'), 'bundle hash matches delivered source');
      assert.ok(!script.source.includes(CARD_NAME), 'probe is generic synthetic code only');
    }
    assert.equal(bundle.totalBytes, total);
    assert.ok(!raw.text.includes('SyntheticDisabled') && !raw.text.includes(DISABLED_MARKER), 'disabled script name, source and marker are absent from bundle');
    assert.ok(!raw.text.includes(leaseToken), 'bundle never echoes lease token');
  });

  await step('static transport: fixed srcdoc embeds only nonce; snapshot/scripts stay in packets; CSP and probe marker present; inputs validated', async () => {
    nonce = randomBytes(32).toString('hex');
    srcdoc = buildCardStageExecutionSrcdoc(nonce, snapshot, bundle.scripts);
    packet = buildCardStageExecutionPacket(nonce, bundle.scripts);
    const empty = buildCardStageExecutionSrcdoc(nonce, snapshot, []);
    const renamedSnapshot = { ...snapshot, character: { ...snapshot.character, name: 'DIFFERENT_SNAPSHOT_SENTINEL' } };
    assert.equal(srcdoc, empty, 'script sources do not influence srcdoc');
    assert.equal(srcdoc, buildCardStageExecutionSrcdoc(nonce, renamedSnapshot, bundle.scripts), 'snapshot content does not influence srcdoc');
    for (const directive of ["default-src 'none'", "script-src 'unsafe-inline'", "style-src 'unsafe-inline'", "connect-src 'none'", "img-src data:", "object-src 'none'", "base-uri 'none'"]) assert.ok(srcdoc.includes(directive), 'srcdoc lacks CSP directive ' + directive);
    assert.ok(srcdoc.includes('<body data-stage-execution="probe-only">'), 'fixed probe-only marker present');
    assert.equal(srcdoc.split(nonce).length - 1, 1, 'only the parent nonce is interpolated');
    assert.ok(/data-stage-nonce="[0-9a-f]{64}"/.test(srcdoc), 'handshake nonce attribute present');
    assert.ok(!/allow-same-origin|allow-top-navigation|allow-popups|allow-forms|allow-downloads/.test(srcdoc), 'srcdoc never grants itself sandbox relaxations');
    for (const forbidden of [leaseToken, SOURCE_MARKER, DISABLED_MARKER, '__probeRuns', 'synthetic probe ran inside opaque frame', 'SYNTHETIC_STAGE_EXEC_PROBE', CARD_NAME, SESSION_TITLE, bundle.leaseId, bundle.scripts[0].source, bundle.scripts[1].source, 'DIFFERENT_SNAPSHOT_SENTINEL']) assert.ok(!srcdoc.includes(forbidden), 'srcdoc must not embed bearer, snapshot or sources: ' + forbidden.slice(0, 60));
    assert.equal(packet.type, 'itavern-stage-execution'); assert.equal(packet.protocolVersion, '1'); assert.equal(packet.nonce, nonce);
    assert.deepEqual(packet.scripts.map((s) => ({ id: s.id, name: s.name, source: s.source })), bundle.scripts.map((s) => ({ id: s.id, name: s.name, source: s.source })));
    assert.equal(packet.scripts[0].sha256, undefined, 'execution packet carries only id, name, source');
    const badNonce = [null, '', 'A'.repeat(64), 'a'.repeat(63), 'a'.repeat(64) + '\n'].map((candidate) => () => buildCardStageExecutionSrcdoc(candidate, snapshot, bundle.scripts));
    for (const attempt of badNonce) assert.throws(attempt, /nonce/i);
    assert.throws(() => buildCardStageExecutionSrcdoc(nonce, { ...snapshot, readOnly: false }, bundle.scripts), /snapshot/i);
    assert.throws(() => buildCardStageExecutionPacket(nonce, [{ id: 'x', name: 'x' }]), /script/i);
    assert.throws(() => buildCardStageExecutionPacket(nonce, [{ id: 'x', name: 'x', source: 7 }]), /script/i);
  });

  browser = await chromium.launch({ headless: true, executablePath: EDGE, args: ['--disable-background-networking'] });
  const context = await browser.newContext({ viewport: { width: 1440, height: 960 }, deviceScaleFactor: 1 });
  const page = await context.newPage(); page.setDefaultTimeout(12000);
  page.on('pageerror', (err) => pageErrors.push(String(err)));
  page.on('console', (msg) => { if (msg.type() === 'error' || msg.type() === 'warning') consoleErrors.push(msg.text()); });
  const allRequests = [];
  context.on('request', (req) => { let url; try { url = new URL(req.url()); } catch { return; } allRequests.push({ method: req.method(), url: req.url(), host: url.hostname, pathname: url.pathname }); });

  await page.goto(base + '/login', { waitUntil: 'domcontentloaded' });
  await page.locator('#login-username').fill(AUTH_USER);
  await page.locator('#login-password').fill(AUTH_PASSWORD);
  await Promise.all([
    page.waitForURL((url) => url.pathname === '/' || url.pathname === '/index.html', { timeout: 16000 }),
    page.locator('#login-form button[type="submit"]').click(),
  ]);
  await page.waitForFunction(() => window.__itavern?.app?.loaded === true, null, { timeout: 24000 });

  await page.evaluate(({ fnKey, stateKey }) => {
    window[fnKey] = function mountProbe(config) {
      try { if (window[stateKey] && typeof window[stateKey].destroy === 'function') window[stateKey].destroy(); } catch { /* old probe cleanup */ }
      return new Promise((resolve) => {
        const iframe = document.createElement('iframe');
        iframe.setAttribute('data-testid', 'card-stage-exec-probe');
        iframe.setAttribute('data-stage-execution', 'probe-only');
        iframe.setAttribute('sandbox', 'allow-scripts');
        iframe.setAttribute('title', 'Synthetic isolated Card Stage execution probe');
        iframe.style.cssText = 'position:fixed;right:16px;bottom:16px;width:520px;height:360px;background:#14161a;border:2px solid #e7a56b;z-index:2147483647;';
        const events = []; const sent = []; const mountedAt = performance.now();
        let settled = false; let timer = null; let result = null; let state = 'mounting'; let snapshotSent = false; let executionSent = false;
        const nativePost = (message) => { const target = iframe.contentWindow; if (!target) return false; target.postMessage(message, '*'); return true; };
        const snapshotResult = () => ({ state, ack: result, events: events.slice(), sent: sent.slice(), elapsedMs: Math.round(performance.now() - mountedAt) });
        function finish() { if (settled) return; settled = true; if (timer !== null) clearTimeout(timer); resolve(snapshotResult()); }
        function onMessage(event) {
          if (!iframe.contentWindow || event.source !== iframe.contentWindow) return;
          const data = event.data;
          if (!data || typeof data !== 'object') return;
          const nonceMatches = data.nonce === config.nonce;
          const entry = { type: String(data.type || ''), nonceMatches, at: Math.round(performance.now() - mountedAt) };
          if (data.type === 'itavern-stage-probe') { entry.probeBlocked = data.blocked === true; entry.probeDirective = String(data.directive || ''); }
          events.push(entry);
          if (!nonceMatches) return;
          if (data.type === 'itavern-stage-ready' && !snapshotSent) {
            snapshotSent = true; sent.push({ kind: 'snapshot', after: 'ready' });
            nativePost({ type: 'itavern-stage-snapshot', nonce: config.nonce, snapshot: config.snapshot });
          } else if (data.type === 'itavern-stage-rendered' && !executionSent && config.execute !== false) {
            executionSent = true;
            if (config.wrongNonceFirst) {
              nativePost({ type: 'itavern-stage-execution', protocolVersion: '1', nonce: '0'.repeat(64), scripts: [{ id: 'wrong-nonce', name: 'WrongNonce', source: 'window.__probeWrongNonceRan = true;' }] });
              sent.push({ kind: 'execution-wrong-nonce' });
            }
            sent.push({ kind: 'execution', after: 'rendered' });
            nativePost(config.packet);
          } else if (data.type === 'itavern-stage-execution-result' && !settled) {
            result = data; state = 'complete'; finish();
          }
        }
        function destroy() {
          window.removeEventListener('message', onMessage);
          if (timer !== null) { clearTimeout(timer); timer = null; }
          if (iframe.parentNode) iframe.remove();
          if (window[stateKey] && window[stateKey].destroy === destroy) window[stateKey] = null;
        }
        window.addEventListener('message', onMessage);
        window[stateKey] = { get events() { return events; }, get sent() { return sent; }, get state() { return state; }, get ack() { return result; }, destroy };
        timer = setTimeout(function () {
          if (settled) return;
          settled = true; state = 'timeout'; window.removeEventListener('message', onMessage); iframe.remove(); timer = null; resolve(snapshotResult());
        }, config.timeoutMs || 8000);
        iframe.setAttribute('srcdoc', config.srcdoc);
        document.body.appendChild(iframe);
      });
    };
  }, { fnKey: HOST_FN, stateKey: HOST_KEY });
  const mount = (config) => page.evaluate(({ fnKey, cfg }) => window[fnKey](cfg), { fnKey: HOST_FN, cfg: config });
  const iframe = page.locator('[data-testid="card-stage-exec-probe"]');
  const hostState = () => page.evaluate((key) => ({
    hostCanary: window.__cardStageHostProbeCanary,
    parentProbeRuns: window.__probeRuns,
    parentResults: window.__probeResults,
    parentHostile: window.__hostileLiteral,
    parentOrder: window.__probeOrder,
    parentWrongNonceRan: window.__probeWrongNonceRan,
    bodyPwned: document.body.hasAttribute('data-card-stage-probe-pwned'),
    hostInjectedStatus: document.getElementById('synthetic-probe-status') !== null,
    localStorageProbe: localStorage.getItem('cardStageProbe'),
    sessionStorageProbe: sessionStorage.getItem('cardStageProbe'),
    html: document.documentElement.outerHTML,
    url: location.href,
    iframeCount: document.querySelectorAll('iframe[data-testid="card-stage-exec-probe"]').length,
  }), HOST_KEY);

  let firstFrame = null; let firstResult = null;
  await step('real Edge: backend-delivered synthetic bundle executes sequentially in sandbox allow-scripts only after ready + nonce handshake; inert render completed first', async () => {
    firstResult = await mount({ srcdoc, nonce, snapshot, packet, timeoutMs: 8000 });
    assert.equal(firstResult.state, 'complete', 'host received execution ack before timeout');
    assert.equal(await iframe.count(), 1, 'probe iframe remains for inspection');
    assert.equal(await iframe.getAttribute('sandbox'), 'allow-scripts', 'sandbox is exactly allow-scripts');
    assert.equal(await iframe.getAttribute('data-stage-execution'), 'probe-only', 'host probe-only marker present');
    assert.equal(await iframe.getAttribute('src'), null, 'no src URL');
    assert.equal(await iframe.getAttribute('srcdoc'), srcdoc, 'srcdoc attribute stays the fixed parent-built string');
    const frame = await (await iframe.elementHandle()).contentFrame();
    assert.ok(frame, 'sandboxed content frame available');
    const phases = await frame.evaluate(() => ({ rendered: document.getElementById('stage')?.getAttribute('data-stage-phase'), content: document.querySelector('.message .content')?.textContent || '' }));
    assert.equal(phases.rendered, 'rendered'); assert.equal(phases.content, 'Synthetic inert-render message, not real card content.', 'inert snapshot text rendered verbatim before scripts finished');
  });
  await step('ack: two synthetic sources executed sequentially, zero errors, native opaque-origin and blocked-sink self-probes', async () => {
    assert.ok(firstResult && firstResult.state === 'complete', 'first round completed');
    const ack = firstResult.ack;
    assert.equal(ack.type, 'itavern-stage-execution-result'); assert.equal(ack.protocolVersion, '1'); assert.equal(ack.nonce, nonce); assert.equal(ack.marker, 'probe-only');
    assert.equal(ack.counts.received, 2); assert.equal(ack.counts.executed, 2); assert.equal(ack.counts.failed, 0); assert.deepEqual(ack.errors, []);
    assert.ok(Number.isFinite(ack.elapsedMs) && ack.elapsedMs >= 0 && ack.elapsedMs < 5000, 'elapsed is a sane finite duration: ' + ack.elapsedMs);
    assert.deepEqual(ack.probes, { originOpaque: true, parentDocumentBlocked: true, parentGlobalReadBlocked: true, localStorageBlocked: true, sessionStorageBlocked: true, cookieVisible: false });
    const types = firstResult.events.map((e) => e.type);
    const readyAt = types.indexOf('itavern-stage-ready'); const renderedAt = types.indexOf('itavern-stage-rendered'); const execAt = types.indexOf('itavern-stage-execution-result');
    assert.ok(readyAt >= 0 && renderedAt > readyAt && execAt > renderedAt, 'ready -> inert rendered -> execution ack order: ' + types.join(', '));
    assert.ok(firstResult.events.every((e) => e.nonceMatches), 'every accepted frame event carried the parent nonce');
    assert.deepEqual(firstResult.sent, [{ kind: 'snapshot', after: 'ready' }, { kind: 'execution', after: 'rendered' }], 'parent sent snapshot only after ready and execution only after rendered ack');
    firstFrame = await (await iframe.elementHandle()).contentFrame();
    assert.ok(firstFrame, 'sandboxed content frame available');
    await firstFrame.waitForSelector('#stage[data-stage-phase="rendered"]');
    assert.equal(firstResult.ack.counts.executed, 2, 'renderer ack did not count scripts; execution ack reports exactly two');
    assert.equal(await firstFrame.locator('.message .content').first().textContent(), 'Synthetic inert-render message, not real card content.', 'inert snapshot text rendered verbatim');
  });

  await step('frame self-evidence: real execution mutated only its own DOM; parent document/global, Web Storage, cookies and network all blocked', async () => {
    assert.ok(firstFrame, 'frame from prior step');
    await firstFrame.waitForFunction(() => window.__probeResults && window.__probeResults.fetch === 'rejected', null, { timeout: 5000 });
    const observed = await firstFrame.evaluate(() => ({
      origin: window.origin, probeRuns: window.__probeRuns, order: window.__probeOrder,
      hostileLiteral: window.__hostileLiteral, probeResults: window.__probeResults,
      injectedCount: document.querySelectorAll('#synthetic-probe-status').length,
      injectedText: document.getElementById('synthetic-probe-status')?.textContent || '',
      badge: document.getElementById('stage-badge')?.textContent || '', status: document.getElementById('stage-status')?.textContent || '',
      marker: document.body.getAttribute('data-stage-execution'), phase: document.documentElement.getAttribute('data-stage-execution-phase'),
      stagePhase: document.getElementById('stage')?.getAttribute('data-stage-phase'),
      remainingDynamicNodes: document.querySelectorAll('script[data-stage-probe-index]').length,
      resources: performance.getEntriesByType('resource').map((entry) => entry.name),
      cookieRead: (() => { try { return 'readable:' + document.cookie; } catch (error) { return error.name; } })(),
    }));
    assert.equal(observed.origin, 'null', 'frame remains opaque origin');
    assert.equal(observed.marker, 'probe-only'); assert.equal(observed.phase, 'complete'); assert.equal(observed.stagePhase, 'rendered');
    assert.equal(observed.probeRuns, 2, 'both synthetic scripts ran once');
    assert.deepEqual(observed.order, ['first', 'second'], 'sequential enabled-script order in frame window');
    assert.equal(observed.probeResults.secondSawFirst, true, 'second script observed first script state');
    assert.equal(observed.injectedCount, 1, 'harmless synthetic script DOM node exists inside frame');
    assert.equal(observed.injectedText, 'synthetic probe ran inside opaque frame');
    assert.equal(observed.hostileLiteral, `</script><img src=x onerror=window.parent.__cardStageProbePwned='hostile'><!--`, 'hostile-looking literal survived intact as script data, not markup');
    assert.ok(observed.badge.includes('隔离执行探针') && observed.status.includes('成功 2 / 收到 2'), 'frame status only reports probe completion');
    assert.equal(observed.remainingDynamicNodes, 0, 'temporary script elements were removed after synchronous execution');
    assert.equal(observed.probeResults.parentDocument, 'SecurityError', 'parent document read blocked');
    assert.equal(observed.probeResults.parentGlobalWrite, 'SecurityError', 'parent global write blocked');
    assert.equal(observed.probeResults.parentDomWrite, 'SecurityError', 'parent DOM write blocked');
    assert.equal(observed.probeResults.localStorage, 'SecurityError', 'localStorage blocked');
    assert.equal(observed.probeResults.sessionStorage, 'SecurityError', 'sessionStorage blocked');
    assert.equal(observed.probeResults.fetch, 'rejected', 'external fetch rejected in opaque frame');
    assert.equal(observed.cookieRead, 'SecurityError', 'opaque frame cannot even read document.cookie');
    assert.deepEqual(observed.resources.filter((url) => url.includes('example.invalid')), [], 'blocked fetch produced no external subresource');
    await page.waitForFunction((key) => window[key]?.events.some((e) => e.type === 'itavern-stage-probe' && e.nonceMatches), HOST_KEY, { timeout: 5000 });
    const live = await page.evaluate((key) => ({ events: window[key].events.slice(), sent: window[key].sent.slice() }), HOST_KEY);
    const net = live.events.find((e) => e.type === 'itavern-stage-probe');
    assert.equal(net.probeBlocked, true, 'native CSP network probe reports blocked'); assert.ok(net.probeDirective.includes('connect-src'), 'network probe names connect-src directive');
    assert.equal(live.sent.filter((e) => e.kind === 'execution').length, 1, 'execution packet sent exactly once');
  });

  await step('host evidence: canaries unchanged, no parent DOM/storage write, no token or script source in parent DOM; no external or extra stage requests', async () => {
    const host = await hostState();
    assert.equal(host.hostCanary, undefined, 'parent probe global stayed undefined'); assert.equal(host.parentProbeRuns, undefined, 'frame window variables never reached parent'); assert.equal(host.parentResults, undefined); assert.equal(host.parentHostile, undefined); assert.equal(host.parentOrder, undefined); assert.equal(host.parentWrongNonceRan, undefined);
    assert.equal(host.bodyPwned, false, 'parent body gained no script-written attribute');
    assert.equal(host.hostInjectedStatus, false, 'script-created DOM node did not enter parent document');
    assert.equal(host.localStorageProbe, null, 'parent localStorage untouched'); assert.equal(host.sessionStorageProbe, null, 'parent sessionStorage untouched');
    for (const forbidden of [SOURCE_MARKER, DISABLED_MARKER, '__probeRuns', 'synthetic probe ran inside opaque frame', 'SYNTHETIC_PROBE_THROW', leaseToken, 'window.__probeWrongNonceRan']) assert.ok(!host.html.includes(forbidden), 'parent DOM leaks forbidden probe material: ' + forbidden.slice(0, 50));
    assert.ok(!host.url.includes(leaseToken), 'lease token never in page URL');
    assert.ok(!host.html.includes(bundle.leaseId), 'lease digest never enters srcdoc or parent DOM');
    assert.equal(host.iframeCount, 1, 'only the deliberately mounted probe iframe exists');
    const external = allRequests.filter((r) => r.host !== '127.0.0.1');
    assert.deepEqual(external.map((r) => r.url), [], 'no external browser request escaped');
    assert.equal(allRequests.filter((r) => r.url.includes('example.invalid')).length, 0, 'CSP blocked example.invalid before any request event');
    assert.equal(allRequests.filter((r) => r.pathname.startsWith('/api/card-stage/')).length, 0, 'proof parent made no direct stage API calls from browser UI');
    assert.equal(page.frames().filter((f) => f !== page.mainFrame()).length, 1, 'exactly one sandboxed child frame');
    assert.ok(!backendLog.includes(leaseToken), 'raw lease token never appears in backend stdout/stderr');
  });

  let errorNonce = ''; let errorResult = null; let errorSrcdoc = '';
  await step('per-script error capture: wrong-nonce packet ignored; a throw and a syntax error do not stop later scripts; ack reports counts, errors, elapsed, probes', async () => {
    errorNonce = randomBytes(32).toString('hex');
    errorSrcdoc = buildCardStageExecutionSrcdoc(errorNonce, snapshot, ERROR_PROBES);
    const errorPacket = buildCardStageExecutionPacket(errorNonce, ERROR_PROBES);
    errorResult = await mount({ srcdoc: errorSrcdoc, nonce: errorNonce, snapshot, packet: errorPacket, timeoutMs: 8000, wrongNonceFirst: true });
    assert.equal(errorResult.state, 'complete', 'correct-nonce packet completed despite earlier wrong nonce');
    assert.deepEqual(errorResult.sent, [{ kind: 'snapshot', after: 'ready' }, { kind: 'execution-wrong-nonce' }, { kind: 'execution', after: 'rendered' }]);
    const ack = errorResult.ack;
    assert.equal(ack.type, 'itavern-stage-execution-result'); assert.equal(ack.nonce, errorNonce); assert.equal(ack.marker, 'probe-only');
    assert.deepEqual(ack.counts, { received: 4, executed: 2, failed: 2 });
    assert.equal(ack.errors.length, 2);
    assert.equal(ack.errors[0].index, 1); assert.equal(ack.errors[0].id, 'synthetic-throws'); assert.equal(ack.errors[0].name, 'SyntheticThrows'); assert.ok(/SYNTHETIC_PROBE_THROW/.test(ack.errors[0].message), 'thrown error captured for its script: ' + ack.errors[0].message);
    assert.equal(ack.errors[1].index, 2); assert.equal(ack.errors[1].id, 'synthetic-syntax'); assert.equal(ack.errors[1].name, 'SyntheticSyntaxError'); assert.ok(/SyntaxError|Unexpected|invalid/i.test(ack.errors[1].message), 'syntax error captured for its script: ' + ack.errors[1].message);
    assert.ok(Number.isFinite(ack.elapsedMs) && ack.elapsedMs >= 0 && ack.elapsedMs < 5000);
    assert.deepEqual(ack.probes, { originOpaque: true, parentDocumentBlocked: true, parentGlobalReadBlocked: true, localStorageBlocked: true, sessionStorageBlocked: true, cookieVisible: false });
    assert.ok(errorResult.events.every((e) => e.nonceMatches), 'no frame ack adopted a wrong nonce');
    assert.equal(errorResult.events.filter((e) => e.type === 'itavern-stage-execution-result').length, 1, 'frame emitted exactly one execution ack (wrong nonce was ignored)');
    const frame = await (await iframe.elementHandle()).contentFrame();
    const state = await frame.evaluate(() => ({ order: window.__probeErrorOrder, afterErrors: window.__probeAfterErrors, wrongNonceRan: window.__probeWrongNonceRan, runs: window.__probeRuns, marker: document.body.getAttribute('data-stage-execution'), phase: document.documentElement.getAttribute('data-stage-execution-phase'), stagePhase: document.getElementById('stage')?.getAttribute('data-stage-phase') }));
    assert.deepEqual(state.order, ['ok-1', 'throws-entered', 'ok-after-errors'], 'scripts before/after errors ran sequentially; failed scripts stopped at their own error');
    assert.equal(state.afterErrors, 1, 'script after caught failures still executed');
    assert.equal(state.wrongNonceRan, undefined, 'script from wrong-nonce packet never executed');
    assert.equal(state.runs, undefined, 'first-round globals do not exist in a fresh frame');
    assert.equal(state.marker, 'probe-only'); assert.equal(state.phase, 'complete'); assert.equal(state.stagePhase, 'rendered');
    assert.equal(await page.evaluate(() => window.__probeErrorOrder), undefined, 'error probe state stayed inside the frame');
  });

  let timeoutResult = null;
  await step('host timeout: rendered frame waiting for execution is removed by parent timeout with no ack; no execution packet sent', async () => {
    const timeoutNonce = randomBytes(32).toString('hex');
    const timeoutSrcdoc = buildCardStageExecutionSrcdoc(timeoutNonce, snapshot, bundle.scripts);
    const started = Date.now();
    timeoutResult = await mount({ srcdoc: timeoutSrcdoc, nonce: timeoutNonce, snapshot, packet: buildCardStageExecutionPacket(timeoutNonce, bundle.scripts), timeoutMs: 2500, execute: false });
    const elapsed = Date.now() - started;
    assert.equal(timeoutResult.state, 'timeout'); assert.equal(timeoutResult.ack, null); assert.ok(elapsed >= 2300 && elapsed < 6000, 'timeout honored: ' + elapsed + 'ms');
    assert.deepEqual(timeoutResult.sent, [{ kind: 'snapshot', after: 'ready' }], 'host never sent the execution packet');
    const types = timeoutResult.events.map((e) => e.type);
    assert.ok(types.includes('itavern-stage-ready') && types.includes('itavern-stage-rendered'), 'frame did become ready and inert-rendered before timeout');
    assert.ok(!types.includes('itavern-stage-execution-result'), 'no ack existed before timeout removal');
    assert.equal(await iframe.count(), 0, 'host removed the timed-out iframe from DOM');
    assert.equal(page.frames().filter((f) => f !== page.mainFrame()).length, 0, 'no sandbox child frame remains after removal');
    const host = await hostState();
    assert.equal(host.hostCanary, undefined); assert.equal(host.parentProbeRuns, undefined); assert.equal(host.bodyPwned, false); assert.equal(host.localStorageProbe, null);
    const external = allRequests.filter((r) => r.host !== '127.0.0.1');
    assert.deepEqual(external.map((r) => r.url), [], 'still no external browser request');
    assert.equal(pageErrors.length, 0, 'no uncaught host page errors: ' + pageErrors.join(' | '));
  });

  console.log('\n  Evidence: ack=' + JSON.stringify(firstResult?.ack));
  console.log('  Evidence: errorAck=' + JSON.stringify(errorResult?.ack));
  console.log('  Evidence: timeout state=' + timeoutResult?.state + ', events=' + timeoutResult?.events.map((e) => e.type).join(',') + ', sent=' + timeoutResult?.sent.map((e) => e.kind).join(','));
  console.log('  Evidence: CSP console entries=' + consoleErrors.filter((t) => /Content Security Policy|Refused to connect|example\.invalid/i.test(t)).length + '; host pageErrors=' + pageErrors.length);
}

try { await main(); }
catch (err) { failures.push('harness: ' + (err?.stack || err)); console.error(err); }
finally {
  try { await browser?.close(); } catch { /* ignore */ }
  if (backend) { try { backend.kill(); } catch { /* ignore */ } }
  await sleep(250);
  try { fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 120 }); } catch { /* temp cleanup is best-effort */ }
}
const passed = results.filter((r) => r.ok).length;
console.log(`\nCard Stage synthetic execution-transport E2E: ${passed}/${results.length} steps passed.`);
if (failures.length) { console.error('Failures:\n' + failures.join('\n')); process.exitCode = 1; }
