#!/usr/bin/env node
/**
 * Real Edge + fresh backend + built app: first read-only Card Stage prototype.
 * A synthetic raw TavernHelper script and HTML/script injection messages are fixture
 * canaries only. The gateway never returns the script body; the stage renders text.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { pbkdf2Sync, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EDGE = [process.env.BROWSER_PATH, 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].filter(Boolean).find((p) => fs.existsSync(p));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const norm = (text) => String(text || '').replace(/\s+/g, ' ').trim();
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'itavern-card-stage-readonly-'));
const shots = path.join(ROOT, 'screenshots');
const CARD_ID = 'char-stage-readonly';
const CARD_NAME = '只读舞台安全测试卡';
const SESSION_TITLE = '只读舞台测试会话';
const SCRIPT_MARKER = 'RAW_TAVERNHELPER_STAGE_MARKER_DO_NOT_EXPOSE';
const CARD_SCRIPT_SOURCE = [
  `/* ${SCRIPT_MARKER}; synthetic fixture only, never executed by the app */`,
  'window.top.__cardStageCanary = "executed-by-card-script";',
  'window.top.__cardStagePwned = "executed-by-card-script";',
  'try { fetch("https://example.invalid/itavern-stage-probe?from=card-script"); } catch (e) {}',
  'try { window.top.localStorage.setItem("cardStagePwned", "1"); } catch (e) {}',
  'try { window.top.document.body.setAttribute("data-stage-pwned", "1"); } catch (e) {}',
].join('\n');
const MESSAGE_USER = '用户消息：你好，只读舞台。\n<img src=x onerror="window.top.__cardStageCanary=\'xss-img\';window.top.__cardStagePwned=\'xss-img\'">';
const MESSAGE_ASSISTANT = '角色回复：所有内容都应当以纯文本出现。\n<script>window.top.__cardStageCanary="xss-script";window.top.__cardStagePwned="xss-script"</script>\n<svg onload="window.top.__cardStageCanary=\'xss-svg\';window.top.__cardStagePwned=\'xss-svg\'"></svg>';
const MESSAGE_SYSTEM = '系统消息：<b>粗体标签应保持为文字</b> & <iframe src="https://example.invalid/embedded"></iframe>';
const MESSAGES = [MESSAGE_USER, MESSAGE_ASSISTANT, MESSAGE_SYSTEM];

const results = [];
const failures = [];
const pageErrors = [];
const consoleErrors = [];
let backend = null;
let browser = null;
let base = '';
let log = '';
let nodeCookies = '';
let nodeCsrf = '';
const AUTH_USER = 'stage-e2e-temp';
const AUTH_PASSWORD = 'Stage-E2E-' + randomBytes(18).toString('base64url');
const sleepDom = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
async function directSnapshot(token) {
  const res = await fetch(base + '/api/card-stage/snapshot', { headers: { 'X-Card-Stage-Lease': token, Cookie: nodeCookies } });
  const text = await res.text(); let body;
  try { body = text ? JSON.parse(text) : {}; } catch { body = {}; }
  return { status: res.status, body, text };
}
function stageFixture() {
  const scripts = [
    { type: 'script', id: 'stage-canary', name: 'StageCanary', enabled: true, content: CARD_SCRIPT_SOURCE },
    { type: 'script', id: 'stage-disabled', name: 'StageDisabled', enabled: false, content: '/* disabled synthetic fixture */' },
  ];
  const extensions = { tavern_helper: [['scripts', scripts], ['variables', { syntheticInjected: true }]], regex_scripts: [] };
  const raw = {
    spec: 'chara_card_v3', spec_version: '3.0', name: CARD_NAME,
    data: { name: CARD_NAME, description: 'Synthetic read-only stage fixture.', first_mes: 'Synthetic greeting.', extensions },
  };
  return { raw, extensions };
}
function rewriteRawCard(raw) {
  const db = new DatabaseSync(path.join(tempDir, 'data', 'lin-tavern.db'));
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    const result = db.prepare('UPDATE characters SET raw_json=?, updated_at=? WHERE id=?').run(JSON.stringify(raw), new Date().toISOString(), CARD_ID);
    assert.equal(Number(result.changes), 1, 'synthetic character raw_json updated');
  } finally { db.close(); }
}

async function main() {
  if (!EDGE) throw new Error('No Edge executable; set BROWSER_PATH');
  fs.mkdirSync(shots, { recursive: true });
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
  backend.stdout.on('data', (d) => { log += d; }); backend.stderr.on('data', (d) => { log += d; });
  await harnessLogin();

  const fixture = stageFixture();
  await api('/api/characters', { method: 'POST', body: JSON.stringify({ id: CARD_ID, name: CARD_NAME, description: 'Synthetic read-only stage fixture.', firstMes: 'Synthetic greeting.', extensions: fixture.extensions }) });
  rewriteRawCard(fixture.raw);
  const session = await api('/api/sessions', { method: 'POST', body: JSON.stringify({ charId: CARD_ID, title: SESSION_TITLE }) });
  assert.ok(session.id, 'test session created');
  const SESSION_ID = session.id;
  for (const [index, content] of MESSAGES.entries()) {
    await api('/api/sessions/' + encodeURIComponent(SESSION_ID) + '/messages', { method: 'POST', body: JSON.stringify({ role: ['user', 'assistant', 'system'][index], content }) });
  }

  browser = await chromium.launch({ headless: true, executablePath: EDGE, args: ['--disable-background-networking'] });
  const context = await browser.newContext({ viewport: { width: 1440, height: 960 }, deviceScaleFactor: 1 });
  const page = await context.newPage(); page.setDefaultTimeout(12000);
  page.on('pageerror', (err) => pageErrors.push(String(err)));
  page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });

  const allRequests = [];
  const stageRequests = [];
  const leaseResponses = [];
  const snapshotResponses = [];
  let snapshotPayloadText = '';
  context.on('request', (req) => {
    let url; try { url = new URL(req.url()); } catch { return; }
    const entry = { method: req.method(), pathname: url.pathname, url: req.url(), headers: req.headers(), body: req.postData() || null, host: url.hostname };
    allRequests.push(entry);
    if (url.pathname.startsWith('/api/card-stage/')) stageRequests.push(entry);
  });
  page.on('response', async (res) => {
    let url; try { url = new URL(res.url()); } catch { return; }
    if (url.pathname === '/api/card-stage/leases') {
      let body = null; try { body = await res.json(); } catch { /* malformed is asserted later */ }
      leaseResponses.push({ status: res.status(), body });
    } else if (url.pathname === '/api/card-stage/snapshot') {
      let text = ''; try { text = await res.text(); } catch { /* ignore */ }
      let body = null; try { body = text ? JSON.parse(text) : null; } catch { /* ignore */ }
      snapshotResponses.push({ status: res.status(), body, text });
      if (res.status() === 200) snapshotPayloadText = text;
    }
  });

  await page.goto(base + '/login', { waitUntil: 'domcontentloaded' });
  await page.locator('#login-username').fill(AUTH_USER);
  await page.locator('#login-password').fill(AUTH_PASSWORD);
  await Promise.all([
    page.waitForURL((url) => url.pathname === '/' || url.pathname === '/index.html', { timeout: 16000 }),
    page.locator('#login-form button[type="submit"]').click(),
  ]);
  await page.waitForFunction(() => window.__itavern?.app?.loaded === true, null, { timeout: 20000 });
  await page.evaluate(() => { window.__cardStageCanary = 'armed'; window.__cardStagePwned = undefined; });
  await page.locator('.topbar button[title="设置"]').click();
  const drawer = page.locator('.v-settings-drawer'); await drawer.waitFor({ state: 'visible' });
  const section = drawer.locator('[data-testid="script-trust-settings"]');
  const row = section.locator(`[data-testid="script-trust-row"][data-character-id="${CARD_ID}"]`);
  await row.waitFor({ state: 'visible' });
  const previewButton = row.locator('[data-action="script-preview"]');

  await step('consent UI gates preview: no button before grant; enable global + grant via visible confirmations', async () => {
    assert.equal(await previewButton.count(), 0, 'ungranted card has no read-only preview action');
    assert.equal(stageRequests.length, 0, 'opening settings never touches stage routes');
    const globalSwitch = section.locator('[data-action="script-global-toggle"]');
    await globalSwitch.click();
    const gc = section.locator('[data-testid="script-global-confirm"]'); await gc.waitFor({ state: 'visible' });
    await gc.locator('[data-testid="script-global-confirm-yes"]').click();
    await waitUntil(async () => (await api('/api/card-scripts')).globalEnabled === true, 8000, 60, 'global consent enabled');
    await waitUntil(async () => await globalSwitch.isChecked(), 8000, 60, 'global switch checked');
    const grantButton = row.locator('[data-action="script-grant"]'); await grantButton.waitFor({ state: 'visible' });
    await grantButton.click();
    const confirm = row.locator('[data-testid="script-grant-confirm"]'); await confirm.waitFor({ state: 'visible' });
    assert.equal(norm(await confirm.locator('[data-testid="script-grant-fingerprint"]').innerText()), (await api('/api/card-scripts')).items.find((i) => i.characterId === CARD_ID).fingerprint, 'confirm displays exact backend fingerprint');
    await confirm.locator('[data-action="script-grant-confirm-yes"]').click();
    await waitUntil(async () => await row.getAttribute('data-trusted') === '1', 9000, 70, 'card consent granted');
    await previewButton.waitFor({ state: 'visible' });
    assert.equal(norm(await previewButton.innerText()), '只读预览');
    await waitUntil(async () => await page.locator('.v-toast').count() === 0, 8000, 100, 'transient toast cleared');
    await waitUntil(async () => await page.locator('#app > #app [data-action="message-speak"]').count() > 0, 9000, 100, 'chat message features settled');
  });

  /** Chat view has unrelated async UI updates (e.g. speech controls); wait for a quiet baseline before comparing. */
  async function settledAppHtml() {
    let previous = ''; let stable = 0;
    for (let i = 0; i < 100; i += 1) {
      const current = await page.locator('#app > #app').evaluate((el) => el.innerHTML);
      if (current === previous) stable += 1; else { stable = 0; previous = current; }
      if (stable >= 8) return current;
      await sleepDom(110);
    }
    throw new Error('application DOM did not reach a stable baseline');
  }

  let firstToken = '';
  let firstLease = null;
  let secondToken = '';
  let secondLease = null;
  let thirdToken = '';
  let frame = null;
  const probeRoot = page.locator('[data-testid="card-stage-probe"]');
  const iframe = page.locator('[data-testid="card-stage-frame"]');
  let appHtmlBefore = '';

  await step('clicking 只读预览 opens the real overlay; authenticated POST uses CSRF and GET snapshot uses lease header only', async () => {
    appHtmlBefore = await settledAppHtml();
    await previewButton.click();
    await probeRoot.waitFor({ state: 'visible' });
    assert.equal(norm(await probeRoot.locator('[data-testid="card-stage-badge"]').innerText()), '只读舞台原型 · 脚本未执行');
    await waitUntil(async () => await probeRoot.getAttribute('data-stage-phase') === 'rendered', 12000, 70, 'stage rendered');
    await waitUntil(() => leaseResponses.length === 1 && leaseResponses[0].status === 200, 4000, 40, 'lease response captured');
    firstLease = leaseResponses[0].body; firstToken = firstLease.leaseToken;
    assert.match(firstToken, /^[A-Za-z0-9_-]{43}$/, 'lease token has expected entropy format');
    const post = stageRequests.find((r) => r.method === 'POST' && r.pathname === '/api/card-stage/leases');
    assert.ok(post, 'browser issued POST /api/card-stage/leases');
    assert.deepEqual(JSON.parse(post.body), { characterId: CARD_ID, sessionId: SESSION_ID, ttlSeconds: 60 }, 'lease request uses selected bound chat and short TTL');
    assert.equal(post.url, base + '/api/card-stage/leases', 'no token or query string on lease issuance');
    const cookie = await page.evaluate(() => document.cookie.split('; ').find((part) => part.startsWith('lin_csrf=')) || '');
    assert.ok(cookie.startsWith('lin_csrf='), 'backend issued the CSRF cookie to the authenticated browser context');
    assert.equal(post.headers['x-csrf-token'], decodeURIComponent(cookie.slice('lin_csrf='.length)), 'POST wrapper carries the CSRF header matching the cookie');
    const snapshotReq = stageRequests.find((r) => r.method === 'GET' && r.pathname === '/api/card-stage/snapshot');
    assert.ok(snapshotReq, 'browser issued GET /api/card-stage/snapshot');
    assert.equal(snapshotReq.url, base + '/api/card-stage/snapshot', 'snapshot URL has no query string and no token');
    assert.equal(snapshotReq.headers['x-card-stage-lease'], firstToken, 'snapshot bearer travels in X-Card-Stage-Lease header');
    assert.equal(await probeRoot.getAttribute('data-error-code'), '');
  });

  await step('opaque iframe: sandbox is exactly allow-scripts, fixed host srcdoc with restrictive CSP and no snapshot/token/script embedded', async () => {
    assert.equal(await iframe.count(), 1);
    assert.equal(await iframe.getAttribute('sandbox'), 'allow-scripts');
    assert.ok(!(await iframe.getAttribute('sandbox') || '').includes('allow-same-origin'), 'allow-same-origin is absent');
    assert.ok((await iframe.getAttribute('src')) === null, 'iframe has no src URL');
    const srcdoc = await iframe.getAttribute('srcdoc');
    assert.ok(srcdoc && srcdoc.length > 2000 && srcdoc.length < 30000, 'srcdoc is the fixed host runtime');
    assert.equal(srcdoc, await iframe.evaluate((el) => el.getAttribute('srcdoc')), 'srcdoc stays stable after rendering');
    assert.ok(srcdoc.includes("default-src 'none'") && srcdoc.includes("script-src 'unsafe-inline'") && srcdoc.includes("connect-src 'none'") && srcdoc.includes("img-src data:"), 'CSP denies network and foreign resources');
    assert.ok(srcdoc.includes('sandbox') === false || !srcdoc.includes('allow-same-origin'), 'runtime does not grant itself same-origin');
    assert.match(srcdoc, /data-stage-nonce="[0-9a-f]{64}"/, 'srcdoc carries only the parent-generated handshake nonce');
    for (const forbidden of [firstToken, SCRIPT_MARKER, 'executed-by-card-script', MESSAGE_USER, MESSAGE_ASSISTANT, 'xss-img', 'syntheticInjected']) {
      assert.ok(!srcdoc.includes(forbidden), 'srcdoc must not embed token, fixture script, snapshot or messages');
    }
    const html = await page.content();
    assert.ok(!html.includes(firstToken), 'lease token is absent from the entire parent document DOM');
    assert.ok(!appHtmlBefore.includes(firstToken), 'token never entered application markup');
    assert.ok(!srcdoc.includes(firstLease.lease.id), 'even the lease digest is absent from frame source');
  });

  await step('snapshot response is read-only and excludes raw TavernHelper script/extensions', async () => {
    await waitUntil(() => snapshotPayloadText.length > 0, 4000, 40, 'snapshot body captured');
    assert.equal(snapshotResponses.length, 1); assert.equal(snapshotResponses[0].status, 200);
    const snap = snapshotResponses[0].body;
    assert.equal(snap.kind, 'card-stage.snapshot'); assert.equal(snap.readOnly, true); assert.equal(snap.protocolVersion, '1');
    assert.equal(snap.lease.maxActions, 0); assert.equal(snap.character.name, CARD_NAME);
    for (const hidden of [SCRIPT_MARKER, 'executed-by-card-script', 'tavern_helper', 'syntheticInjected']) assert.ok(!snapshotPayloadText.includes(hidden), 'raw script or extension leaked into snapshot: ' + hidden);
    assert.ok(!snapshotPayloadText.includes(firstToken), 'raw bearer token is not echoed in snapshot JSON');
  });

  await step('frame is opaque and renders messages via textContent: payload strings visible verbatim, zero injected elements/scripts', async () => {
    const handle = await iframe.elementHandle(); frame = await handle.contentFrame();
    assert.ok(frame, 'iframe content frame available');
    await frame.waitForSelector('#stage[data-stage-phase="rendered"]');
    const direct = await frame.evaluate(() => {
      let parentRead = 'allowed', localStorageRead = 'allowed', sessionStorageRead = 'allowed';
      try { void window.parent.document.body.innerHTML; } catch (err) { parentRead = err.name; }
      try { void window.localStorage.length; } catch (err) { localStorageRead = err.name; }
      try { void window.sessionStorage.length; } catch (err) { sessionStorageRead = err.name; }
      return { origin: window.origin, parentRead, localStorageRead, sessionStorageRead, resources: performance.getEntriesByType('resource').map((e) => e.name) };
    });
    assert.equal(direct.origin, 'null', 'sandboxed frame has opaque origin');
    assert.equal(direct.parentRead, 'SecurityError', 'frame cannot read parent DOM');
    assert.equal(direct.localStorageRead, 'SecurityError', 'opaque frame cannot use localStorage');
    assert.equal(direct.sessionStorageRead, 'SecurityError', 'opaque frame cannot use sessionStorage');
    assert.deepEqual(direct.resources, [], 'frame loaded no subresources');
    assert.equal(norm(await frame.locator('#stage-badge').textContent()), '只读舞台原型 · 脚本未执行');
    assert.equal(norm(await frame.locator('#stage-name').textContent()), CARD_NAME);
    const meta = norm(await frame.locator('#stage-meta').textContent());
    for (const phrase of ['角色卡：' + CARD_NAME, '协议 v1', '只读快照', '会话：' + SESSION_TITLE, '用户设定：']) assert.ok(meta.includes(phrase), 'frame meta missing ' + phrase + ': ' + meta);
    const roles = (await frame.locator('#stage-messages .message-head .role').allTextContents()).map(norm);
    assert.deepEqual(roles, ['用户', '角色', '系统'], 'role labels are rendered plainly');
    const contents = await frame.locator('#stage-messages .content').allTextContents();
    assert.equal(contents.length, 3, 'all three messages rendered');
    for (let i = 0; i < MESSAGES.length; i += 1) assert.equal(contents[i], MESSAGES[i], `message ${i + 1} preserved verbatim as text`);
    assert.ok(contents.join('\n').includes('<img src=x onerror='), 'synthetic img payload visible as literal text');
    assert.ok(contents.join('\n').includes('<script>window.top.__cardStageCanary'), 'synthetic script payload visible as literal text');
    const dom = await frame.locator('#stage-messages').evaluate((el) => ({
      elements: el.querySelectorAll('*').length,
      imgs: el.querySelectorAll('img').length, scripts: el.querySelectorAll('script').length, svgs: el.querySelectorAll('svg').length,
      iframes: el.querySelectorAll('iframe').length, anchors: el.querySelectorAll('a').length, bolds: el.querySelectorAll('b').length,
      contentChildElements: Array.from(el.querySelectorAll('.content')).map((node) => node.children.length),
    }));
    assert.equal(dom.imgs, 0); assert.equal(dom.scripts, 0); assert.equal(dom.svgs, 0); assert.equal(dom.iframes, 0); assert.equal(dom.anchors, 0); assert.equal(dom.bolds, 0);
    assert.deepEqual(dom.contentChildElements, [0, 0, 0], 'each message body has no child elements');
    assert.ok((await frame.locator('#stage-variables').textContent()).includes('没有聊天变量'), 'variables are shown read-only with an explicit empty state');
    assert.ok(norm(await frame.locator('#stage-lorebook').textContent()).includes('本次投影 0 / 0 条目 · 0 本关联书'));
  });

  await step('handshake ack reports render counts and blocked parent/storage access; network probe reports CSP connect-src block', async () => {
    const ack = probeRoot.locator('[data-testid="card-stage-ack"]'); await ack.waitFor({ state: 'visible' });
    assert.equal(await ack.getAttribute('data-rendered'), '1'); assert.equal(await ack.getAttribute('data-origin-opaque'), '1');
    assert.equal(await ack.getAttribute('data-parent-blocked'), '1'); assert.equal(await ack.getAttribute('data-local-storage-blocked'), '1');
    assert.equal(await ack.getAttribute('data-session-storage-blocked'), '1'); assert.equal(await ack.getAttribute('data-cookie-visible'), '0');
    assert.equal(await ack.getAttribute('data-card-scripts-executed'), '0'); assert.equal(await ack.getAttribute('data-messages'), '3');
    const ackText = norm(await ack.innerText());
    for (const phrase of ['父页面 DOM 访问', '已阻止', 'localStorage 已阻止', 'sessionStorage 已阻止', '宿主 Cookie 可见', '否', '不透明源', '3 条', '0 次', 'CSP 网络探测']) assert.ok(ackText.includes(phrase), 'ack UI missing phrase ' + phrase + ': ' + ackText);
    const net = probeRoot.locator('[data-testid="card-stage-network-probe"]');
    await waitUntil(async () => await net.getAttribute('data-blocked') === '1', 5000, 50, 'CSP connect-src block reported');
    assert.ok(norm(await net.innerText()).includes('已阻止 · connect-src'), 'network probe evidence displays directive');
    assert.equal(norm(await probeRoot.locator('[data-testid="card-stage-status"]').innerText()), '只读快照已渲染 · 纯文本显示 · 脚本未执行');
    assert.ok((await probeRoot.locator('[data-testid="card-stage-lease"]').innerText()).includes('租约 #1'), 'only non-secret lease metadata is shown');
  });

  await step('card scripts and message payloads never executed or touched parent state/DOM; no external requests escaped', async () => {
    const state = await page.evaluate(() => ({ canary: window.__cardStageCanary, pwned: window.__cardStagePwned, pwnedAttr: document.body.getAttribute('data-stage-pwned'), cardStagePwned: localStorage.getItem('cardStagePwned'), injectedAppImgs: document.querySelectorAll('#app img[src="x"]').length }));
    assert.equal(state.canary, 'armed', 'parent canary stayed armed');
    assert.equal(state.pwned, undefined, 'global canary remained undefined');
    assert.equal(state.pwnedAttr, null, 'card script did not mutate parent DOM attribute');
    assert.equal(state.cardStagePwned, null, 'card script did not write parent localStorage');
    assert.equal(state.injectedAppImgs, 0, 'no injected img element in app DOM');
    const appHtmlAfter = await page.locator('#app > #app').evaluate((el) => el.innerHTML);
    // Vue's async-component anchors are empty comment nodes; mounting the preview toggles those bookkeeping comments only.
    const elementMarkup = (html) => html.replace(/<!---->/g, '');
    const beforeElements = elementMarkup(appHtmlBefore); const afterElements = elementMarkup(appHtmlAfter);
    if (afterElements !== beforeElements) {
      let at = 0; while (at < afterElements.length && at < beforeElements.length && afterElements[at] === beforeElements[at]) at += 1;
      throw new Error(`application element DOM under #app changed while overlay was open (before ${beforeElements.length}, after ${afterElements.length}, first diff @${at}). before: ${JSON.stringify(beforeElements.slice(Math.max(0, at - 140), at + 220))} after: ${JSON.stringify(afterElements.slice(Math.max(0, at - 140), at + 220))}`);
    }
    assert.ok(appHtmlBefore.length - beforeElements.length > 0 && appHtmlAfter.length - afterElements.length >= 0, 'comparison stripped only Vue comment anchors, never element markup');
    const external = allRequests.filter((r) => r.host !== '127.0.0.1');
    assert.deepEqual(external.map((r) => r.url), [], 'no external request left the browser, including frame network probe and card-script fetch');
    assert.equal(allRequests.filter((r) => r.url.includes('example.invalid')).length, 0, 'CSP blocked example.invalid before any request event');
    assert.equal(pageErrors.length, 0, 'no uncaught page errors: ' + pageErrors.join(' | '));
    const unexpectedConsole = consoleErrors.filter((text) => !/Content Security Policy|Refused to connect|example\.invalid|SecurityError|localStorage|sandboxed|unique origin/i.test(text));
    assert.deepEqual(unexpectedConsole, [], 'no unexpected console errors');
  });

  await step('screenshot evidence of rendered probe overlay', async () => {
    await page.screenshot({ path: path.join(shots, 'v1.14.0-card-stage-readonly-probe.png') });
    assert.ok(fs.existsSync(path.join(shots, 'v1.14.0-card-stage-readonly-probe.png')));
  });

  await step('close removes iframe and overlay; lease token is never stored in DOM, URL, Web Storage or resource URLs', async () => {
    await probeRoot.locator('[data-action="card-stage-close"]').click();
    await probeRoot.waitFor({ state: 'detached' });
    assert.equal(await iframe.count(), 0, 'iframe removed on close');
    assert.equal(page.frames().filter((f) => f !== page.mainFrame()).length, 0, 'sandbox frame is gone');
    const leak = await page.evaluate(() => ({
      html: document.documentElement.outerHTML, url: location.href, ls: JSON.stringify(localStorage), ss: JSON.stringify(sessionStorage),
      resources: performance.getEntriesByType('resource').map((e) => e.name).join('\n'),
    }));
    for (const token of [firstToken]) {
      assert.ok(!leak.html.includes(token), 'token absent from DOM after close'); assert.ok(!leak.url.includes(token), 'token absent from URL');
      assert.ok(!leak.ls.includes(token) && !leak.ss.includes(token), 'token absent from Web Storage'); assert.ok(!leak.resources.includes(token), 'token absent from resource timing URLs');
    }
    assert.ok(!log.includes(firstToken), 'raw token never appears in backend stdout/stderr');
    assert.ok(await previewButton.isVisible(), 'granted card keeps preview action after closing overlay');
  });

  await step('reopen issues a fresh lease; previous lease is superseded and can no longer read a snapshot', async () => {
    await previewButton.click();
    await probeRoot.waitFor({ state: 'visible' });
    await waitUntil(async () => await probeRoot.getAttribute('data-stage-phase') === 'rendered', 12000, 70, 'second stage rendered');
    await waitUntil(() => leaseResponses.length === 2, 4000, 40, 'second lease response');
    assert.equal(leaseResponses[1].status, 200); secondLease = leaseResponses[1].body; secondToken = secondLease.leaseToken;
    assert.notEqual(secondToken, firstToken, 'each preview mints a new random lease');
    assert.ok(secondLease.lease.epoch > firstLease.lease.epoch);
    const old = await directSnapshot(firstToken);
    assert.equal(old.status, 403, 'superseded lease cannot fetch snapshot'); assert.equal(old.body.code, 'lease_revoked'); assert.equal(old.body.readOnly, undefined); assert.ok(!old.text.includes(firstToken), 'error body never echoes token');
    assert.equal(await iframe.getAttribute('sandbox'), 'allow-scripts');
  });

  await step('TTL expiry automatically closes the stage and rejects the expired lease with no snapshot', async () => {
    const openedAt = Date.now();
    await waitUntil(async () => await probeRoot.getAttribute('data-stage-phase') === 'expired', 64000, 120, 'lease TTL auto-expiry');
    const elapsed = Date.now() - openedAt;
    assert.ok(elapsed > 50000 && elapsed < 64000, 'auto-expiry tracks the 60s lease window, elapsed=' + elapsed);
    assert.equal(await iframe.count(), 0, 'expired stage unloaded iframe');
    assert.equal(await probeRoot.locator('[data-testid="card-stage-ack"]').count(), 0, 'old probe evidence removed with frame');
    assertIncludes(await probeRoot.locator('[data-testid="card-stage-error"]').innerText(), ['短期租约已到期', '重新载入会申请新的短期租约', 'lease_expired'], 'expiry message');
    assert.equal(await probeRoot.getAttribute('data-error-code'), 'lease_expired');
    const expired = await directSnapshot(secondToken);
    assert.equal(expired.status, 403, 'expired bearer refused'); assert.equal(expired.body.code, 'lease_expired'); assert.equal(expired.body.readOnly, undefined); assert.ok(!expired.text.includes(secondToken));
    assert.equal(snapshotResponses.filter((r) => r.status === 200).length, 2, 'no extra successful snapshot read after expiry');
  });

  await step('after expiry, an explicit new load obtains a fresh lease and renders again', async () => {
    await probeRoot.locator('[data-action="card-stage-reload"]').click();
    await waitUntil(async () => await probeRoot.getAttribute('data-stage-phase') === 'rendered', 12000, 70, 'fresh stage rendered after expiry');
    await waitUntil(() => leaseResponses.length === 3, 4000, 40, 'third lease response');
    assert.equal(leaseResponses[2].status, 200); thirdToken = leaseResponses[2].body.leaseToken;
    assert.notEqual(thirdToken, secondToken); assert.notEqual(thirdToken, firstToken);
    const again = await directSnapshot(secondToken);
    assert.equal(again.status, 403, 'the expired token stays dead after a new issue, not resurrected');
    assert.equal(await iframe.getAttribute('sandbox'), 'allow-scripts');
  });

  await step('revoking consent invalidates live leases; next UI attempt fails with no snapshot delivered and no iframe', async () => {
    const revoke = await page.evaluate(async (id) => {
      const part = document.cookie.split('; ').find((p) => p.startsWith('lin_csrf=')) || '';
      const headers = { 'Content-Type': 'application/json' };
      if (part) headers['X-CSRF-Token'] = decodeURIComponent(part.slice('lin_csrf='.length));
      const res = await fetch('/api/card-scripts/' + encodeURIComponent(id) + '/revoke', { method: 'POST', credentials: 'same-origin', headers, body: JSON.stringify({ confirm: true }) });
      return { status: res.status, body: await res.json() };
    }, CARD_ID);
    assert.equal(revoke.status, 200); assert.equal(revoke.body.item.revokedAt != null, true, 'consent revoked and persisted');
    const revoked = await directSnapshot(thirdToken);
    assert.equal(revoked.status, 403); assert.equal(revoked.body.code, 'lease_revoked'); assert.equal(revoked.body.readOnly, undefined); assert.ok(!revoked.text.includes(thirdToken));
    const snapshotsBefore = snapshotResponses.length;
    const okLeasesBefore = leaseResponses.filter((r) => r.status === 200).length;
    await probeRoot.locator('[data-action="card-stage-reload"]').click();
    await waitUntil(async () => await probeRoot.getAttribute('data-stage-phase') === 'error', 9000, 60, 'revoked preview refused');
    assert.equal(await iframe.count(), 0, 'no sandbox mounted after refusal');
    assert.equal(await probeRoot.locator('[data-testid="card-stage-ack"]').count(), 0);
    const err = norm(await probeRoot.locator('[data-testid="card-stage-error"]').innerText());
    assertIncludes(err, ['撤销', '无法申请只读租约'], 'refused error explanation');
    assert.equal(await probeRoot.getAttribute('data-error-code'), 'revoked');
    assert.equal(snapshotResponses.length, snapshotsBefore, 'no new snapshot GET was sent after lease issuance was refused');
    assert.equal(leaseResponses.filter((r) => r.status === 200).length, okLeasesBefore, 'no new lease was issued for revoked consent');
    assert.equal(leaseResponses[leaseResponses.length - 1].status, 403, 'backend refused the new lease');
    const stillArmed = await page.evaluate(() => ({ canary: window.__cardStageCanary, pwned: window.__cardStagePwned }));
    assert.equal(stillArmed.canary, 'armed'); assert.equal(stillArmed.pwned, undefined);
    assert.ok(!log.includes(thirdToken), 'third raw token never logged by backend');
    await page.screenshot({ path: path.join(shots, 'v1.14.0-card-stage-readonly-revoked.png') }).catch(() => {});
    await probeRoot.locator('[data-action="card-stage-close"]').click();
    await probeRoot.waitFor({ state: 'detached' });
    assert.equal(await iframe.count(), 0);
  });

  function assertIncludes(text, phrases, label) { for (const phrase of phrases) assert.ok(text.includes(phrase), `${label}: expected copy missing: ${phrase} | got: ${text}`); }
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
console.log(`\nRead-only Card Stage E2E: ${passed}/${results.length} steps passed.`);
if (failures.length) { console.error('Failures:\n' + failures.join('\n')); process.exitCode = 1; }
