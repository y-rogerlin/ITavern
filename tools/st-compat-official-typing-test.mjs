#!/usr/bin/env node
/**
 * Real SillyTavern/Extension-TypingIndicator Edge E2E at a pinned upstream commit.
 *
 * No official code is stored in this repository. The test downloads the pinned codeload tarball
 * into a temporary directory, verifies its SHA-256, extracts it there and serves it through the
 * temp fixture backend. Nothing is mocked in the browser: the real backend, bridge, opaque
 * sandbox, virtual-module shim routes and host generation-event tracker are exercised.
 *
 * The app has no configured LLM here, so "generation" is driven by inserting the same streaming
 * message state the chat store uses into window.__itavern.session and calling chat.setBusy. The
 * real StCompatWorkspace watcher/tracker then emits generation_started/ended/stopped to the frame.
 *
 * Set ST_TYPING_OFFICIAL_TARBALL to reuse a previously downloaded pinned tarball.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EDGE = [process.env.BROWSER_PATH, 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].filter(Boolean).find((p) => fs.existsSync(p));
const PYTHON = process.env.PYTHON || 'python';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const compact = (value) => JSON.parse(JSON.stringify(value));

const OWNER = 'SillyTavern';
const REPO = 'Extension-TypingIndicator';
const COMMIT = '3c5ef68e2c4bc4b152078965a153f12aa5aad513';
const SOURCE_URL = `https://github.com/${OWNER}/${REPO}`;
const TARBALL_URL = `https://codeload.github.com/${OWNER}/${REPO}/tar.gz/${COMMIT}`;
const TARBALL_SHA256 = '985f92468405d82006b616ec5c44b63a9183c18847ebb08630e3d28da6afd6c1';
const OFFICIAL_FILE_SHA256 = {
  'manifest.json': '7258c17264d88be57e0f3acba7d609eb837628ab6c6f2c203fe395741bcd6442',
  'index.js': 'a18a01c2202c831b53a769a440a8d71b76babfb44dcefec5e87b188d0f3376d7',
  'style.css': '6cbfe187f2f380eaaf92306ae78f98f9a48c0d2ca0b0669e0198d8cfe97b2d17',
  'i18n/zh-cn.json': 'b6360e4c610bbabf5263ac72c9c2736d0b2268db1018e90392dc51f339fef80c',
  'i18n/zh-tw.json': 'e6144870278fcb1574800c8a81959b8fadcbfc95c5caeb436aaa7044455505b6',
};
const DISPLAY_NAME = 'Typing Indicator';
const EXT_ID = 'st-sillytavern-extension-typingindicator';
const FRAME_PATH = `/st-extensions/${EXT_ID}/__compat__/frame.html`;
const CHARACTER_NAME = '输入提示角色';
const VIRTUAL_MODULES = {
  '/script.js': ['name2', 'eventSource', 'event_types', 'isStreamingEnabled', 'saveSettingsDebounced'],
  '/extensions.js': ['extension_settings'],
  '/group-chats.js': ['selected_group'],
  '/i18n.js': ['t'],
};
const EXPECTED_WARNINGS = ['st-virtual-module-shim', 'st-virtual-module-shim', 'st-virtual-module-shim', 'st-virtual-module-shim'];
const SCREENSHOT_NAME = 'v2.3.2-st-official-typing-indicator.png';

const results = [];
const failures = [];
const trace = {};
const backendLog = [];
let backend = null;
let backendExit = null;
let browser = null;
let tempDir = '';
let base = '';
let callLog = '';
let screenshotPath = '';

async function step(name, fn) {
  const startedAt = Date.now();
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  [PASS] ${name} (${Date.now() - startedAt}ms)`);
  } catch (err) {
    results.push({ name, ok: false });
    failures.push(`${name}: ${err?.message || err}`);
    console.log(`  [FAIL] ${name} (${Date.now() - startedAt}ms)\n    ${String(err?.stack || err).split('\n').slice(0, 14).join('\n    ')}`);
  }
}

async function waitUntil(fn, timeout = 12000, interval = 50, label = 'condition') {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try {
      last = await fn();
      if (last) return last;
    } catch (err) {
      last = err;
    }
    await sleep(interval);
  }
  throw new Error(`Timeout waiting for ${label} (last=${last?.message || JSON.stringify(last)})`);
}

const freePort = () => new Promise((resolve, reject) => {
  const server = net.createServer();
  server.listen(0, '127.0.0.1', () => {
    const { port } = server.address();
    server.close(() => resolve(port));
  });
  server.on('error', reject);
});

async function api(pathname, opts = {}) {
  const res = await fetch(base.replace(/\/$/, '') + pathname, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`API ${pathname} -> HTTP ${res.status}: ${text.slice(0, 500)}`);
  return text ? JSON.parse(text) : {};
}

async function request(pathname, opts = {}) {
  const res = await fetch(base.replace(/\/$/, '') + pathname, opts);
  const raw = Buffer.from(await res.arrayBuffer());
  return { status: res.status, ok: res.ok, raw, headers: res.headers };
}

function readGitHubCalls() {
  if (!callLog || !fs.existsSync(callLog)) return [];
  return fs.readFileSync(callLog, 'utf8').split(/\r?\n/).filter((line) => line.trim()).map((line) => JSON.parse(line));
}

function listFiles(root, current = root, found = []) {
  for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
    const full = path.join(current, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) listFiles(root, full, found);
    else if (entry.isFile()) found.push(path.relative(root, full).split(path.sep).join('/'));
  }
  return found;
}

async function prepareOfficialRoot() {
  const pinnedTarball = process.env.ST_TYPING_OFFICIAL_TARBALL || '';
  const tarballPath = pinnedTarball || path.join(tempDir, `Extension-TypingIndicator-${COMMIT}.tar.gz`);
  let bytes = null;
  let source = 'cached-env';
  if (pinnedTarball) {
    bytes = fs.readFileSync(pinnedTarball);
  } else {
    source = 'download';
    let lastError = null;
    for (let attempt = 1; attempt <= 3 && !bytes; attempt += 1) {
      try {
        const res = await fetch(TARBALL_URL, { redirect: 'follow', headers: { 'User-Agent': 'ITavern-STCompat-OfficialTypingE2E' } });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        bytes = Buffer.from(await res.arrayBuffer());
      } catch (error) {
        lastError = error;
        if (attempt < 3) await sleep(500 * attempt);
      }
    }
    if (!bytes) throw new Error(`could not download pinned official tarball: ${lastError?.message || lastError}`);
    fs.writeFileSync(tarballPath, bytes);
  }
  const tarballHash = sha256(bytes);
  if (tarballHash !== TARBALL_SHA256) throw new Error(`pinned tarball hash mismatch: got ${tarballHash}, expected ${TARBALL_SHA256}`);
  const extractDir = path.join(tempDir, 'official-extracted');
  fs.mkdirSync(extractDir, { recursive: true });
  const extraction = spawnSync(PYTHON, ['-c', 'import sys,tarfile; t=tarfile.open(sys.argv[1]); t.extractall(sys.argv[2]); t.close()', tarballPath, extractDir], { encoding: 'utf8', windowsHide: true });
  if (extraction.status !== 0) throw new Error(`official tarball extraction failed: ${extraction.stderr || extraction.error}`);
  const top = fs.readdirSync(extractDir, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  if (top.length !== 1) throw new Error(`official tarball must contain one top directory, got ${top.length}`);
  const root = path.join(extractDir, top[0].name);
  for (const [rel, expected] of Object.entries(OFFICIAL_FILE_SHA256)) {
    const actual = sha256(fs.readFileSync(path.join(root, ...rel.split('/'))));
    if (actual !== expected) throw new Error(`official ${rel} hash mismatch after extraction: ${actual}`);
  }
  const files = listFiles(root);
  return { root, source, tarballBytes: bytes.length, tarballHash, fileCount: files.length, top: top[0].name };
}

async function cleanup() {
  const errors = [];
  if (browser) {
    try { await browser.close(); } catch (err) { errors.push(`browser: ${err?.message || err}`); }
    browser = null;
  }
  if (backend && backend.exitCode === null) {
    try {
      const exited = once(backend, 'exit');
      backend.kill();
      await Promise.race([exited, sleep(5000)]);
      if (backend.exitCode === null) {
        backend.kill('SIGKILL');
        await Promise.race([once(backend, 'exit'), sleep(2000)]);
      }
    } catch (err) { errors.push(`backend: ${err?.message || err}`); }
  }
  backend = null;
  if (tempDir && fs.existsSync(tempDir)) {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 });
      if (fs.existsSync(tempDir)) throw new Error('temporary directory still exists');
      console.log(`  [cleanup] temp dir removed (including extracted official files): ${tempDir}`);
    } catch (err) { errors.push(`temp: ${err?.message || err}`); }
  }
  if (errors.length) {
    failures.push(`cleanup: ${errors.join('; ')}`);
    console.log(`  [FAIL] cleanup: ${errors.join('; ')}`);
  } else {
    console.log('  [cleanup] Edge closed, fixture backend stopped, temp dir removed');
  }
}

async function readTypingSettings() {
  const res = await api(`/api/st-compat/extensions/${EXT_ID}/settings`);
  return res.settings && res.settings.typing_indicator ? res.settings.typing_indicator : null;
}

async function waitBackendSettings(expected) {
  let last = null;
  await waitUntil(async () => {
    last = await readTypingSettings();
    return last && last.enabled === expected.enabled && last.streaming === expected.streaming;
  }, 8000, 100, `backend typing_indicator settings ${JSON.stringify(expected)} (last=${JSON.stringify(last)})`);
  return last;
}

async function beginStreaming(page, id) {
  return page.evaluate((messageId) => {
    const app = window.__itavern;
    const sid = app.session.activeId;
    if (!sid) throw new Error('no active host session');
    const sequence = app.session.messages.reduce((highest, message) => Math.max(highest, Number(message.sequence) || 0), 0) + 1;
    const message = { id: messageId, sessionId: sid, sequence, role: 'assistant', candidates: [''], activeSwipe: 0, included: true, usage: null, streaming: true, stopped: false, createdAt: new Date().toISOString() };
    app.session.messages.push(message);
    app.chat.setBusy(messageId);
    return { sessionId: sid, messageCount: app.session.messages.length, streaming: message.streaming };
  }, id);
}

async function finishStreaming(page, id, stopped = false) {
  return page.evaluate(({ messageId, isStopped }) => {
    const app = window.__itavern;
    const message = app.session.messages.find((item) => item.id === messageId);
    if (!message) throw new Error('missing host probe message ' + messageId);
    message.candidates[0] = isStopped ? '' : '离线生成探针回复';
    message.stopped = isStopped === true;
    message.streaming = false;
    app.chat.setBusy(null);
    return { id: message.id, streaming: message.streaming, stopped: message.stopped };
  }, { messageId: id, isStopped: stopped });
}

async function installEventProbe(frame) {
  await frame.evaluate(() => {
    window.__typingIndicatorProbe = [];
    const source = window.SillyTavern.getContext().eventSource;
    for (const type of ['generation_started', 'generation_after_commands', 'generation_ended', 'generation_stopped', 'chat_id_changed']) {
      source.on(type, (...args) => { window.__typingIndicatorProbe.push({ type, args }); });
    }
  });
}

async function probeEvents(frame) {
  return frame.evaluate(() => window.__typingIndicatorProbe || []);
}

async function waitProbeEvent(frame, type, minimum = 1, timeout = 7000) {
  await frame.waitForFunction(({ wanted, count }) => Array.isArray(window.__typingIndicatorProbe) && window.__typingIndicatorProbe.filter((entry) => entry.type === wanted).length >= count, { wanted: type, count: minimum }, { timeout });
  return probeEvents(frame);
}

async function run() {
  console.log('\nITavern ST compatibility - REAL official SillyTavern/Extension-TypingIndicator E2E (pinned, unmocked)');
  if (!EDGE) throw new Error('No Edge/Chromium executable found. Set BROWSER_PATH to a Chromium-based browser.');
  const shots = path.join(ROOT, 'screenshots');
  fs.mkdirSync(shots, { recursive: true });
  screenshotPath = path.join(shots, SCREENSHOT_NAME);
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lin-tavern-st-official-typing-'));
  const dataDir = path.join(tempDir, 'data');
  const packageDir = path.join(tempDir, 'plugin-packages');
  fs.mkdirSync(packageDir, { recursive: true });
  callLog = path.join(tempDir, 'github-calls.jsonl');

  let official = null;
  let page = null;
  let frame = null;
  let character = null;
  let firstNonce = '';
  const virtualResponses = [];
  const virtualRequests = [];
  const pageErrors = [];
  const consoleErrors = [];

  await step('1. 下载并校验固定提交的官方 TypingIndicator tarball 到临时目录；临时后端就绪', async () => {
    official = await prepareOfficialRoot();
    trace.official = { owner: OWNER, repo: REPO, commit: COMMIT, tarballSource: official.source, tarballBytes: official.tarballBytes, tarballSha256: official.tarballHash, fileCount: official.fileCount };
    console.log(`    pinned ${OWNER}/${REPO}@${COMMIT.slice(0, 10)} · tarball ${official.tarballBytes} bytes sha256=${official.tarballHash.slice(0, 16)}… · ${official.fileCount} files extracted in temp only`);
    const port = await freePort();
    base = `http://127.0.0.1:${port}/`;
    backend = spawn(PYTHON, ['-u', path.join(ROOT, 'tools', 'st-compat-real-fixture-server.py'), '--port', String(port), '--data-dir', dataDir, '--site-dir', path.join(ROOT, 'dist'), '--package-dir', packageDir, '--fixture-root', official.root, '--owner', OWNER, '--repo', REPO, '--commit', COMMIT, '--call-log', callLog], {
      cwd: ROOT,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
      stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    const capture = (chunk) => {
      for (const line of String(chunk).split(/\r?\n/)) {
        if (line.trim()) backendLog.push(line);
        if (backendLog.length > 260) backendLog.shift();
      }
    };
    backend.stdout?.on('data', capture);
    backend.stderr?.on('data', capture);
    backend.on('exit', (code, signal) => { backendExit = { code, signal }; });
    await waitUntil(async () => {
      if (backendExit) throw new Error(`fixture backend exited early: ${JSON.stringify(backendExit)} | ${backendLog.slice(-8).join(' | ')}`);
      const res = await fetch(`${base}api/health`).catch(() => null);
      if (!res || !res.ok) return false;
      const health = await res.json();
      if (health.ok) trace.health = health;
      return health.ok === true;
    }, 20000, 120, 'fixture backend health');
    assert.equal(trace.health.auth, 'disabled', 'temp backend auth disabled');
    assert.ok(trace.health.db.toLowerCase().startsWith(dataDir.toLowerCase()), 'database lives in temp dir');
    assert.ok(backendLog.some((line) => line.includes('"fixture": "st-compat-real"') && line.includes('"client": "RealFixtureGitHubClient"')), 'fixture backend uses in-process deterministic GitHub client');
    character = await api('/api/characters', { method: 'POST', body: JSON.stringify({ name: CHARACTER_NAME }) });
    assert.ok(character.id, 'character seeded');
    const state = await api('/api/st-compat/extensions');
    assert.deepEqual(state.items, [], 'no extensions before install');
    assert.match(state.runtime.note, /allowlist of SillyTavern internal module imports/i, 'runtime note documents virtual-module allowlist');
    assert.match(state.runtime.note, /not general module emulation/i, 'runtime note disclaims general module emulation');
    assert.match(state.runtime.note, /not jQuery/i, 'runtime note disclaims jQuery');
  });
  if (failures.length) return;

  await step('2. 真实 Edge 打开实际 dist：插件页初始为空，无兼容 iframe', async () => {
    browser = await chromium.launch({ executablePath: EDGE, headless: true, args: ['--disable-gpu'] });
    const context = await browser.newContext({ viewport: { width: 1600, height: 1040 }, deviceScaleFactor: 1 });
    page = await context.newPage();
    page.setDefaultTimeout(20000);
    page.on('console', (message) => { if (message.type() === 'error') consoleErrors.push(message.text()); });
    page.on('pageerror', (error) => pageErrors.push(String(error.stack || error)));
    page.on('request', (req) => {
      try {
        const url = new URL(req.url());
        if (Object.prototype.hasOwnProperty.call(VIRTUAL_MODULES, url.pathname)) virtualRequests.push({ path: url.pathname, headers: req.headers(), resourceType: req.resourceType() });
      } catch { /* ignore */ }
    });
    page.on('response', (response) => {
      try {
        const url = new URL(response.url());
        if (Object.prototype.hasOwnProperty.call(VIRTUAL_MODULES, url.pathname)) virtualResponses.push({ url: response.url(), path: url.pathname, status: response.status(), headers: response.headers() });
      } catch { /* ignore */ }
    });
    trace.browserVersion = await browser.version();
    await page.goto(base, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__itavern?.app?.loaded === true, undefined, { timeout: 18000 });
    trace.appVersion = await page.evaluate(() => window.__itavern.app.version);
    await page.evaluate(() => { if (window.__itavern?.chat) window.__itavern.chat.fullscreen = false; }); await page.waitForFunction(() => { const el=document.querySelector('.ws-tab[data-id="plugins"]'); return el && getComputedStyle(el).display !== 'none'; }); await page.locator('.ws-tab[data-id="plugins"]').click();
    await page.waitForFunction(() => window.__itavern.app.view === 'plugins', undefined, { timeout: 8000 });
    await page.waitForFunction(() => window.__itavern?.plugins?.stLoaded === true, undefined, { timeout: 10000 });
    await page.locator('[data-plugin-panel="installed"]').click();
    assert.equal(await page.locator('[data-testid="st-installed-empty"]').isVisible(), true, 'ST compat installed panel initially empty');
    await page.locator('[data-plugin-panel="install"]').click(); await page.locator('[data-st-url]').waitFor({ state: 'visible' });
    assert.equal(await page.locator('iframe[data-st-frame]').count(), 0, 'no compat iframe before install');
  });
  if (failures.length) return;

  await step('3. 安装官方仓库（ref=固定提交）：静态 ready 可启用；四个虚拟模块仅产生不阻断的 shim 警告', async () => {
    await page.locator('[data-st-url]').fill(SOURCE_URL);
    await page.locator('[data-st-ref]').fill(COMMIT);
    await page.locator('[data-action="st-install-link"]').click();
    const card = page.locator(`.v-st-card[data-st-id="${EXT_ID}"]`);
    await card.waitFor({ state: 'visible', timeout: 15000 });
    assert.equal(await card.getAttribute('data-st-status'), 'enabled', 'official TypingIndicator enabled after install');
    assert.equal(await card.getAttribute('data-st-level'), 'ready', 'static compatibility level ready');
    assert.ok((await card.locator('h3').innerText()).includes(DISPLAY_NAME), 'official display name on card');
    assert.ok((await card.locator('.v-st-byline').innerText()).includes('版本 v1.0.0'), 'official version shown');
    assert.ok((await card.locator('.v-st-byline').innerText()).includes('作者 Cohee1207'), 'official author shown');
    assert.equal((await card.locator('[data-st-commit]').innerText()).trim(), COMMIT.slice(0, 10), 'pinned commit shown');
    const state = await api('/api/st-compat/extensions');
    const record = state.items.find((item) => item.id === EXT_ID);
    assert.ok(record, 'backend lists official TypingIndicator');
    assert.equal(record.enabled, true, 'official extension enabled');
    assert.equal(record.name, DISPLAY_NAME, 'name from official manifest');
    assert.equal(record.version, '1.0.0', 'version from official manifest');
    assert.equal(record.author, 'Cohee1207', 'author from official manifest');
    assert.equal(record.source.owner, OWNER, 'source owner recorded');
    assert.equal(record.source.repo, REPO, 'source repo recorded');
    assert.equal(record.source.commit, COMMIT, 'official commit recorded');
    assert.equal(record.manifest.js, 'index.js', 'official JS entry');
    assert.equal(record.manifest.css, 'style.css', 'official CSS entry');
    assert.equal(record.fileCount, official.fileCount, 'all official files installed');
    assert.equal(record.compatibility.level, 'ready', 'backend ready');
    assert.deepEqual(record.compatibility.issues, [], 'no blocking issues for allowlisted named imports');
    assert.deepEqual(record.compatibility.warnings.map((warning) => warning.code).sort(), EXPECTED_WARNINGS, 'four scoped virtual-module shim warnings, all non-blocking');
    assert.ok(record.compatibility.warnings.every((warning) => warning.file === 'index.js' && warning.message.includes('ITavern-authored') && warning.message.includes('not general SillyTavern module emulation')), 'warnings explicitly label first-party shims');
    for (const modulePath of Object.keys(VIRTUAL_MODULES)) assert.ok(record.compatibility.warnings.some((warning) => warning.message.includes(`for ${modulePath} `)), `warning names ${modulePath}`);
    trace.installed = { id: record.id, name: record.name, version: record.version, author: record.author, files: record.fileCount, level: record.compatibility.level, warnings: record.compatibility.warnings.map((warning) => warning.message) };
    await waitUntil(async () => (await page.locator('.ws-tab[data-id="compat"]').count()) === 1, 6000, 60, 'ST 扩展 topbar tab present');
  });
  if (failures.length) return;

  let firstState = null;
  await step('4. 进入「ST 扩展」：官方模块经四个静态虚拟模块加载；设置抽屉/复选框/模板脚手架就绪；响应 CORS/no-store 且无 Cookie', async () => {
    const closePluginsDrawer = page.locator('[data-action="plugin-drawer-close"]');
    if (await closePluginsDrawer.isVisible().catch(() => false)) { await closePluginsDrawer.click(); await sleep(220); }
    await page.locator('.ws-tab[data-id="compat"]').click();
    await page.waitForFunction(() => window.__itavern.app.view === 'compat', undefined, { timeout: 8000 });
    await page.locator('[data-st-workspace]').waitFor({ state: 'visible' });
    const iframe = page.locator(`iframe[data-st-frame="${EXT_ID}"]`);
    await iframe.waitFor({ state: 'visible', timeout: 10000 });
    assert.equal(await iframe.getAttribute('sandbox'), 'allow-scripts', 'iframe sandbox is exactly allow-scripts');
    const src = await iframe.getAttribute('src');
    const frameUrl = new URL(src, base);
    assert.equal(frameUrl.origin, new URL(base).origin, 'frame served by local temp host');
    assert.equal(frameUrl.pathname, FRAME_PATH, 'frame path is compat frame.html');
    firstNonce = frameUrl.searchParams.get('nonce') || '';
    assert.match(firstNonce, /^[0-9a-f]{48}$/, 'per-mount nonce present');

    frame = await waitUntil(() => page.frames().find((candidate) => {
      try { return candidate !== page.mainFrame() && new URL(candidate.url()).pathname === FRAME_PATH; } catch { return false; }
    }), 10000, 60, 'compat iframe execution context');
    await frame.locator('#typingIndicatorEnabled').waitFor({ state: 'visible', timeout: 20000 });
    await frame.locator('#typingIndicatorShowIfStreaming').waitFor({ state: 'visible', timeout: 8000 });
    await frame.waitForFunction(() => {
      const settings = window.SillyTavern.getContext().extensionSettings.typing_indicator;
      return !!settings && settings.enabled === false && settings.streaming === false;
    }, undefined, { timeout: 8000 });
    assert.equal(await page.locator('.v-st-runtime-error').count(), 0, 'no runtime error banner for official TypingIndicator');
    assert.equal(await page.locator('#typingIndicatorEnabled').count(), 0, 'extension settings exist only inside sandbox');
    assert.equal(await page.locator('#typing_indicator_template').count(), 0, 'scaffold template exists only inside sandbox');

    for (const modulePath of Object.keys(VIRTUAL_MODULES)) {
      const response = await waitUntil(() => virtualResponses.find((entry) => entry.path === modulePath && entry.status === 200), 8000, 60, `virtual module response ${modulePath}`);
      assert.equal(response.url, new URL(modulePath, base).href, `${modulePath} fetched from exact root URL`);
      assert.ok(response.headers['content-type'].startsWith('text/javascript'), `${modulePath} served as JavaScript`);
      assert.equal(response.headers['access-control-allow-origin'], '*', `${modulePath} carries compat CORS`);
      assert.equal(response.headers['content-security-policy'], "sandbox allow-scripts; frame-ancestors 'self'", `${modulePath} carries compat CSP`);
      assert.ok(String(response.headers['cache-control'] || '').includes('no-store'), `${modulePath} is no-store`);
      assert.equal(response.headers['x-content-type-options'], 'nosniff', `${modulePath} is nosniff`);
      assert.equal(response.headers['set-cookie'], undefined, `${modulePath} response sets no cookie`);
      await waitUntil(() => backendLog.some((line) => line.includes(`"GET ${modulePath} HTTP/1.1" 200`)), 5000, 60, `backend access log ${modulePath} 200`);
    }
    assert.ok(virtualRequests.length >= 4, 'browser requested all four virtual modules');
    assert.ok(virtualRequests.every((entry) => entry.resourceType === 'script'), 'virtual modules requested as module scripts');
    assert.ok(virtualRequests.every((entry) => !Object.prototype.hasOwnProperty.call(entry.headers, 'cookie')), 'opaque frame virtual-module requests carried no Cookie header');
    trace.virtualResponses = virtualResponses.map((entry) => ({ path: entry.path, status: entry.status, headers: entry.headers }));
    trace.virtualRequestHeaders = virtualRequests.map((entry) => ({ path: entry.path, resourceType: entry.resourceType, cookie: entry.headers.cookie || null }));

    firstState = await frame.evaluate(() => {
      const settingsContainer = document.getElementById('extensions_settings');
      const drawer = settingsContainer.querySelector('.inline-drawer');
      const toggle = drawer.querySelector('.inline-drawer-toggle');
      const content = drawer.querySelector('.inline-drawer-content');
      const enabled = document.getElementById('typingIndicatorEnabled');
      const streaming = document.getElementById('typingIndicatorShowIfStreaming');
      const template = document.getElementById('typing_indicator_template');
      let parentError = '';
      try { void window.parent.document; } catch (error) { parentError = error.name; }
      const meta = window.__ITA_ST_COMPAT__;
      return {
        origin: window.origin,
        parentError,
        storageMode: meta.storage.mode,
        virtualModules: meta.virtualModules,
        jqueryMeta: meta.jquery,
        contextEvent: meta.contextEvent,
        jqueryFunction: typeof window.$,
        jqueryAlias: window.$ === window.jQuery,
        settingsDisplay: getComputedStyle(settingsContainer).display,
        drawerDisplay: getComputedStyle(drawer).display,
        drawerClasses: { toggle: toggle.className, content: content.className, icon: toggle.querySelector('.inline-drawer-icon') ? toggle.querySelector('.inline-drawer-icon').className : '' },
        settingsText: settingsContainer.innerText,
        checkboxes: { enabled: { type: enabled.type, checked: enabled.checked, label: enabled.closest('label').innerText.trim() }, streaming: { type: streaming.type, checked: streaming.checked, label: streaming.closest('label').innerText.trim() } },
        template: template ? template.tagName : null,
        extensionSettings: JSON.parse(JSON.stringify(window.SillyTavern.getContext().extensionSettings.typing_indicator)),
        name2: window.SillyTavern.getContext().name2,
        chatChildren: document.getElementById('chat').childElementCount,
        hasIndicator: document.getElementById('typing_indicator') !== null,
      };
    });
    trace.firstState = firstState;
    assert.equal(firstState.origin, 'null', 'official TypingIndicator runs in opaque-origin frame');
    assert.equal(firstState.parentError, 'SecurityError', 'official TypingIndicator cannot read parent.document');
    assert.equal(firstState.storageMode, 'ephemeral-memory', 'opaque storage remains ephemeral memory');
    assert.deepEqual(firstState.virtualModules, VIRTUAL_MODULES, 'bridge metadata lists only allowlisted virtual shims');
    assert.equal(firstState.jqueryMeta, 'minimal-show-hide-only', 'bridge labels $ shim as minimal show/hide only');
    assert.equal(firstState.contextEvent, 'itavern-st-context-updated', 'bridge exposes context update event name');
    assert.equal(firstState.jqueryFunction, 'function', 'global $ compatibility function installed');
    assert.equal(firstState.jqueryAlias, true, 'jQuery points to the same minimal shim');
    assert.notEqual(firstState.settingsDisplay, 'none', '#extensions_settings becomes visible when extension appends settings');
    assert.equal(firstState.drawerDisplay, 'block', '.inline-drawer renders');
    assert.ok(firstState.drawerClasses.toggle.includes('inline-drawer-toggle') && firstState.drawerClasses.toggle.includes('inline-drawer-header'), 'official drawer toggle classes preserved');
    assert.ok(firstState.drawerClasses.content.includes('inline-drawer-content'), 'official drawer content class rendered');
    assert.ok(firstState.drawerClasses.icon.includes('fa-circle-chevron-down') && firstState.drawerClasses.icon.includes('down'), 'official drawer icon classes present');
    for (const text of ['Typing Indicator', 'Enabled', 'Show if streaming']) assert.ok(firstState.settingsText.includes(text), `settings text includes ${text}`);
    assert.deepEqual(firstState.checkboxes, { enabled: { type: 'checkbox', checked: false, label: 'Enabled' }, streaming: { type: 'checkbox', checked: false, label: 'Show if streaming' } }, 'official checkboxes rendered unchecked from defaults');
    assert.equal(firstState.template, 'TEMPLATE', '#typing_indicator_template scaffold present');
    assert.deepEqual(firstState.extensionSettings, { enabled: false, streaming: false }, 'official getSettings initialized extension_settings.typing_indicator defaults');
    assert.equal(firstState.name2, CHARACTER_NAME, 'virtual name2 binding sourced from host context');
    assert.equal(firstState.chatChildren, 0, 'chat scaffold starts empty');
    assert.equal(firstState.hasIndicator, false, 'no typing indicator before generation');
    console.log(`    official module loaded via 4 virtual shims · settings drawer + 2 unchecked checkboxes · virtualModules=${Object.keys(firstState.virtualModules).join(', ')} · cookie=absent`);
  });
  if (failures.length) return;

  await step('5. 默认 disabled：真实宿主流式生成事件到达 frame，但官方逻辑不显示指示器；自然结束后事件完整', async () => {
    const initialSession = await page.evaluate(async ({ charId }) => {
      if (window.__itavern.session.activeId) return window.__itavern.session.activeId;
      const created = await window.__itavern.session.createSession({ charId, title: 'TypingIndicator 离线探针会话' });
      await window.__itavern.session.selectSession(created.id);
      return created.id;
    }, { charId: character.id });
    assert.ok(typeof initialSession === 'string' && initialSession.length > 0, 'host active session ready for streaming-state probe');
    await waitUntil(async () => (await frame.evaluate(() => window.SillyTavern.getContext().chatId)) === initialSession, 6000, 80, 'bridged context chatId matches host active session');
    await page.waitForFunction(() => window.__itavern.session.loading === false, undefined, { timeout: 6000 });
    await sleep(150);
    trace.initialSessionId = initialSession;
    await installEventProbe(frame);
    await beginStreaming(page, 'typing-probe-disabled');
    let events = await waitProbeEvent(frame, 'generation_after_commands');
    const startEvent = events.find((entry) => entry.type === 'generation_after_commands');
    assert.equal(startEvent.args[0], 'normal', 'generation_after_commands carries ST-style type');
    assert.equal(startEvent.args[2], false, 'generation_after_commands dryRun is false');
    await sleep(350);
    assert.equal(await frame.locator('#typing_indicator').count(), 0, 'disabled extension shows no indicator despite generation_after_commands');
    await finishStreaming(page, 'typing-probe-disabled');
    events = await waitProbeEvent(frame, 'generation_ended');
    assert.ok(events.some((entry) => entry.type === 'generation_started'), 'host generation_started also delivered');
    assert.ok(events.some((entry) => entry.type === 'generation_ended'), 'host generation_ended delivered');
    assert.deepEqual(compact(await frame.evaluate(() => window.SillyTavern.getContext().extensionSettings.typing_indicator)), { enabled: false, streaming: false }, 'defaults stay disabled without saving');
    assert.equal(await page.locator('#typing_indicator').count(), 0, 'no indicator node leaked to host DOM');
    trace.disabledProbe = { events: events.map((entry) => entry.type), indicatorShown: false };
    console.log(`    defaults disabled · host events=${events.map((entry) => entry.type).join(' -> ')} · indicator absent`);
  });
  if (failures.length) return;

  await step('6. 勾选 Enabled（streaming 仍关闭）：设置经桥持久化；宿主 isStreamingEnabled()=true 时官方逻辑仍不显示', async () => {
    await frame.locator('#typingIndicatorEnabled').check();
    assert.equal(await frame.locator('#typingIndicatorEnabled').isChecked(), true, 'Enabled checkbox checked by real click');
    await waitBackendSettings({ enabled: true, streaming: false });
    const saved = await readTypingSettings();
    assert.deepEqual(saved, { enabled: true, streaming: false }, 'backend persisted typing_indicator enabled=true streaming=false');
    assert.equal(await frame.locator('#typingIndicatorShowIfStreaming').isChecked(), false, 'Show if streaming remains unchecked');
    await beginStreaming(page, 'typing-probe-muted');
    await waitProbeEvent(frame, 'generation_after_commands');
    await sleep(350);
    assert.equal(await frame.locator('#typing_indicator').count(), 0, 'official rule (!settings.streaming && isStreamingEnabled()) suppresses indicator while streaming setting is off');
    await finishStreaming(page, 'typing-probe-muted');
    await waitProbeEvent(frame, 'generation_ended');
    assert.deepEqual(await readTypingSettings(), { enabled: true, streaming: false }, 'backend settings unchanged by generation');
    trace.enabledOnly = { backend: saved, indicatorShown: false };
    console.log('    Enabled checked · backend persisted {enabled:true,streaming:false} · host streaming=true · indicator suppressed by official condition');
  });
  if (failures.length) return;

  await step('7. 勾选 Show if streaming：真实生成开始后官方 .typing_indicator 在 #chat 内可见（SVG+文案），generation_ended 后移除；截图', async () => {
    await frame.locator('#typingIndicatorShowIfStreaming').check();
    assert.equal(await frame.locator('#typingIndicatorShowIfStreaming').isChecked(), true, 'Show if streaming checkbox checked by real click');
    await waitBackendSettings({ enabled: true, streaming: true });
    assert.deepEqual(await readTypingSettings(), { enabled: true, streaming: true }, 'backend persisted both toggles true');

    await beginStreaming(page, 'typing-probe-visible');
    await waitProbeEvent(frame, 'generation_after_commands');
    await frame.locator('#chat #typing_indicator.typing_indicator').waitFor({ state: 'visible', timeout: 6000 });
    await sleep(260);
    const shown = await frame.evaluate(() => {
      const indicator = document.getElementById('typing_indicator');
      const chat = document.getElementById('chat');
      const rect = indicator.getBoundingClientRect();
      const style = getComputedStyle(indicator);
      const dots = Array.from(indicator.querySelectorAll('svg circle'));
      return {
        parentId: indicator.parentElement.id,
        chatDisplay: getComputedStyle(chat).display,
        className: indicator.className,
        innerText: indicator.innerText.trim(),
        textIncludesTyping: indicator.textContent.includes(' is typing...'),
        svgDots: indicator.querySelectorAll('.svg_dots svg circle').length,
        dotClasses: dots.map((dot) => dot.getAttribute('class')),
        dotFill: dots.length ? getComputedStyle(dots[0]).fill : null,
        dotAnimation: dots.length ? getComputedStyle(dots[0]).animationName : null,
        style: { display: style.display, position: style.position, bottom: style.bottom, opacity: style.opacity, textShadow: style.textShadow, order: style.order },
        inlineDisplay: indicator.style.display,
        width: rect.width,
        height: rect.height,
        chatScrollTop: chat.scrollTop,
      };
    });
    trace.indicatorShown = shown;
    assert.equal(shown.parentId, 'chat', 'indicator appended into #chat scaffold');
    assert.equal(shown.chatDisplay, 'flex', '#chat becomes visible when it contains the indicator');
    assert.equal(shown.className, 'typing_indicator', 'official class applied');
    assert.ok(shown.textIncludesTyping, 'official translated text template rendered');
    assert.ok(shown.innerText.includes(`${CHARACTER_NAME} is typing...`), `indicator text uses live name2: ${JSON.stringify(shown.innerText)}`);
    assert.equal(shown.svgDots, 3, 'official three-dot SVG rendered');
    assert.deepEqual(shown.dotClasses, ['dot-fade-1', 'dot-fade-2', 'dot-fade-3'], 'official dot animation classes rendered');
    assert.notEqual(shown.dotFill, 'none', 'SVG dots inherit a visible theme fill');
    assert.equal(shown.dotAnimation, 'smoothFade', 'official dot fade animation active');
    assert.equal(shown.style.display, 'block', 'official indicator visible after minimal $().show');
    assert.equal(shown.style.position, 'sticky', 'official manifest CSS applied (position sticky)');
    assert.equal(shown.style.bottom, '10px', 'official manifest CSS bottom');
    assert.equal(shown.style.opacity, '0.85', 'official manifest CSS opacity');
    assert.equal(shown.style.textShadow, 'rgba(0, 0, 0, 0.65) 0px 0px 1px', 'minimal theme variables make official text-shadow valid');
    assert.equal(shown.style.order, '9999', 'official manifest CSS order');
    assert.ok(shown.width > 100 && shown.height > 10, `indicator has rendered box ${shown.width}x${shown.height}`);
    assert.ok(Number.isFinite(shown.chatScrollTop), 'official show callback ran without error (chat scroll position is numeric)');

    await page.screenshot({ path: screenshotPath, fullPage: false });
    const stat = fs.statSync(screenshotPath);
    trace.screenshot = { path: screenshotPath, bytes: stat.size };
    assert.ok(stat.size > 20000, `typing indicator screenshot exists and has content (${stat.size} bytes)`);

    await finishStreaming(page, 'typing-probe-visible');
    const events = await waitProbeEvent(frame, 'generation_ended');
    await frame.locator('#typing_indicator').waitFor({ state: 'detached', timeout: 6000 });
    assert.equal(await frame.locator('#typing_indicator').count(), 0, 'generation_ended hid and removed indicator through minimal $().hide callback');
    assert.ok(events.some((entry) => entry.type === 'generation_ended'), 'probe recorded real generation_ended');
    assert.deepEqual(compact(await frame.evaluate(() => window.SillyTavern.getContext().extensionSettings.typing_indicator)), { enabled: true, streaming: true }, 'extension settings remain both true');
    assert.equal(await page.locator('#typing_indicator').count(), 0, 'indicator never enters host DOM');
    console.log(`    indicator "${shown.innerText}" · 3 animated SVG dots · sticky/bottom=${shown.style.bottom}/opacity=${shown.style.opacity} · ${shown.width.toFixed(0)}x${shown.height.toFixed(0)} · generation_ended removed it · screenshot ${SCREENSHOT_NAME} (${stat.size} bytes)`);
  });
  if (failures.length) return;

  await step('8. generation_stopped 与 chat_id_changed 也隐藏指示器；关闭 streaming、关闭 enabled 后生成不再显示', async () => {
    // stopped path
    await beginStreaming(page, 'typing-probe-stopped');
    await waitProbeEvent(frame, 'generation_after_commands', 4);
    await frame.locator('#typing_indicator').waitFor({ state: 'visible', timeout: 6000 });
    await finishStreaming(page, 'typing-probe-stopped', true);
    let events = await waitProbeEvent(frame, 'generation_stopped');
    await frame.locator('#typing_indicator').waitFor({ state: 'detached', timeout: 6000 });
    assert.ok(events.some((entry) => entry.type === 'generation_stopped'), 'generation_stopped delivered');

    // chat changed path while still streaming
    await beginStreaming(page, 'typing-probe-chat-switch');
    await waitProbeEvent(frame, 'generation_after_commands', 5);
    await frame.locator('#typing_indicator').waitFor({ state: 'visible', timeout: 6000 });
    const switched = await page.evaluate(async (charId) => {
      const created = await window.__itavern.session.createSession({ charId, title: 'TypingIndicator 事件探针' });
      await window.__itavern.session.selectSession(created.id);
      return created.id;
    }, character.id);
    assert.ok(typeof switched === 'string' && switched.length > 0, 'new host session created and selected');
    events = await waitProbeEvent(frame, 'chat_id_changed');
    await frame.locator('#typing_indicator').waitFor({ state: 'detached', timeout: 6000 });
    assert.ok(events.some((entry) => entry.type === 'chat_id_changed' && entry.args[0] === switched), 'chat_id_changed delivered with new host session id');
    await waitUntil(async () => (await frame.evaluate(() => window.SillyTavern.getContext().chatId)) === switched, 5000, 80, 'bridged context switched chat id');

    // streaming off blocks even though enabled
    await frame.locator('#typingIndicatorShowIfStreaming').uncheck();
    await waitBackendSettings({ enabled: true, streaming: false });
    await beginStreaming(page, 'typing-probe-stream-off');
    await waitProbeEvent(frame, 'generation_after_commands', 6);
    await sleep(350);
    assert.equal(await frame.locator('#typing_indicator').count(), 0, 'streaming unchecked suppresses indicator while host streams');
    await finishStreaming(page, 'typing-probe-stream-off');
    await waitProbeEvent(frame, 'generation_ended', 3);

    // enabled off blocks even with streaming option on
    await frame.locator('#typingIndicatorShowIfStreaming').check();
    await waitBackendSettings({ enabled: true, streaming: true });
    await frame.locator('#typingIndicatorEnabled').uncheck();
    await waitBackendSettings({ enabled: false, streaming: true });
    await beginStreaming(page, 'typing-probe-disabled-again');
    await waitProbeEvent(frame, 'generation_after_commands', 7);
    await sleep(350);
    assert.equal(await frame.locator('#typing_indicator').count(), 0, 'Enabled unchecked suppresses indicator even with streaming option on');
    await finishStreaming(page, 'typing-probe-disabled-again');
    await waitProbeEvent(frame, 'generation_ended', 4);
    assert.deepEqual(await readTypingSettings(), { enabled: false, streaming: true }, 'backend reflects enabled=false streaming=true');

    // restore both true for persistence check after reload
    await frame.locator('#typingIndicatorEnabled').check();
    await waitBackendSettings({ enabled: true, streaming: true });
    trace.toggleMatrix = { stoppedHides: true, chatChangedHides: true, streamingOffSuppresses: true, enabledOffSuppresses: true, restored: await readTypingSettings() };
    console.log('    generation_stopped removed indicator · chat_id_changed removed indicator · streaming off suppressed · enabled off suppressed · restored {enabled:true,streaming:true}');
  });
  if (failures.length) return;

  await step('9. 刷新宿主并重进：官方扩展重新加载，两个设置复选框从后端恢复为选中；再次生成可见可隐藏', async () => {
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__itavern?.app?.loaded === true, undefined, { timeout: 18000 });
    await waitUntil(() => page.evaluate((id) => window.__itavern.plugins?.stLoaded === true && window.__itavern.plugins?.stItems?.some((item) => item.id === id && item.enabled), EXT_ID), 12000, 70, 'host store rehydrates official extension after reload');
    assert.equal(await page.locator('#typingIndicatorEnabled').count(), 0, 'after reload extension settings absent from host DOM');
    const compatTab = page.locator('.ws-tab[data-id="compat"]');
    await page.evaluate(() => { if (window.__itavern?.chat) window.__itavern.chat.fullscreen = false; });
    if (await page.locator('[data-action="plugin-drawer-close"]').isVisible().catch(() => false)) await page.locator('[data-action="plugin-drawer-close"]').click();
    await compatTab.waitFor({ state: 'visible', timeout: 8000 });
    await compatTab.click();
    await page.waitForFunction(() => window.__itavern.app.view === 'compat', undefined, { timeout: 8000 });
    const iframe = page.locator(`iframe[data-st-frame="${EXT_ID}"]`);
    await iframe.waitFor({ state: 'visible', timeout: 10000 });
    assert.equal(await iframe.getAttribute('sandbox'), 'allow-scripts', 'reloaded frame keeps only allow-scripts');
    const secondSrc = new URL(await iframe.getAttribute('src'), base);
    const secondNonce = secondSrc.searchParams.get('nonce') || '';
    assert.match(secondNonce, /^[0-9a-f]{48}$/, 'reloaded frame gets fresh nonce');
    assert.notEqual(secondNonce, firstNonce, 'nonce rotates across reload');
    frame = await waitUntil(() => page.frames().find((candidate) => {
      try { return candidate !== page.mainFrame() && new URL(candidate.url()).pathname === FRAME_PATH; } catch { return false; }
    }), 10000, 60, 'reloaded compat iframe context');
    await frame.locator('#typingIndicatorEnabled').waitFor({ state: 'visible', timeout: 20000 });
    await frame.locator('#typingIndicatorShowIfStreaming').waitFor({ state: 'visible', timeout: 8000 });
    await frame.waitForFunction(() => {
      const settings = window.SillyTavern.getContext().extensionSettings.typing_indicator;
      return !!settings && settings.enabled === true && settings.streaming === true;
    }, undefined, { timeout: 8000 });
    assert.equal(await frame.locator('#typingIndicatorEnabled').isChecked(), true, 'Enabled restored checked from backend settings');
    assert.equal(await frame.locator('#typingIndicatorShowIfStreaming').isChecked(), true, 'Show if streaming restored checked from backend settings');
    assert.equal(await page.locator('.v-st-runtime-error').count(), 0, 'no runtime error after reload');
    assert.equal(await page.locator('#typingIndicatorEnabled').count(), 0, 'reloaded settings still only inside sandbox');
    await installEventProbe(frame);
    await beginStreaming(page, 'typing-probe-after-reload');
    await waitProbeEvent(frame, 'generation_after_commands');
    await frame.locator('#chat #typing_indicator.typing_indicator').waitFor({ state: 'visible', timeout: 6000 });
    const text = (await frame.locator('#typing_indicator').innerText()).trim();
    assert.ok(text.includes(`${CHARACTER_NAME} is typing...`) || text.includes(' is typing...'), `indicator rendered after reload: ${JSON.stringify(text)}`);
    await finishStreaming(page, 'typing-probe-after-reload');
    await waitProbeEvent(frame, 'generation_ended');
    await frame.locator('#typing_indicator').waitFor({ state: 'detached', timeout: 6000 });
    const requestedPaths = new Set(virtualResponses.filter((entry) => entry.status === 200).map((entry) => entry.path));
    for (const modulePath of Object.keys(VIRTUAL_MODULES)) assert.ok(requestedPaths.has(modulePath), `virtual module ${modulePath} served after reload too`);
    assert.ok(virtualResponses.filter((entry) => entry.path === '/script.js' && entry.status === 200).length >= 2, 'reloaded frame re-imported virtual modules from backend');
    assert.equal(await page.locator('#typing_indicator').count(), 0, 'reloaded indicator stayed inside sandbox');
    trace.afterReload = { nonce: secondNonce, settings: await readTypingSettings(), indicatorText: text, virtualResponses: virtualResponses.length };
    console.log(`    reloaded official settings restored both checked · generation indicator visible then removed · nonce rotated ${firstNonce.slice(0, 8)}… -> ${secondNonce.slice(0, 8)}… · virtual responses=${virtualResponses.length}`);
  });
  if (failures.length) return;

  await step('10. 收尾：四个 shim 的真实响应内容/哈希/头可复核；无页面或控制台错误；临时官方文件已清理', async () => {
    for (const [modulePath, symbols] of Object.entries(VIRTUAL_MODULES)) {
      const served = await request(modulePath);
      assert.equal(served.status, 200, `backend serves ${modulePath}`);
      const source = served.raw.toString('utf-8');
      for (const symbol of symbols) assert.match(source, new RegExp(`export (?:let|const|function) ${symbol}\\b`), `${modulePath} exports ${symbol}`);
      for (const forbidden of ['fetch(', 'XMLHttpRequest', 'document.cookie', 'localStorage', 'postMessage(']) assert.equal(source.includes(forbidden), false, `${modulePath} shim contains no ${forbidden}`);
      assert.equal(served.headers.get('access-control-allow-origin'), '*', `${modulePath} direct response CORS`);
      assert.equal(served.headers.get('cache-control'), 'no-store', `${modulePath} direct response no-store`);
      assert.equal(served.headers.get('set-cookie'), null, `${modulePath} direct response sets no cookie`);
      trace[`shim${modulePath}`] = { bytes: served.raw.length, sha256: sha256(served.raw) };
    }
    const calls = readGitHubCalls();
    trace.githubCalls = calls;
    assert.equal(calls.length, 2, 'exactly two in-process fixture GitHub calls: resolve + download');
    assert.deepEqual(calls.map((call) => call.op), ['resolve', 'download'], 'fixture client call order');
    assert.equal(calls[1].commit, COMMIT, 'fixture download pinned to official commit');
    for (const modulePath of Object.keys(VIRTUAL_MODULES)) assert.ok(backendLog.some((line) => line.includes(`"GET ${modulePath} HTTP/1.1" 200`)), `backend access log has ${modulePath} 200`);
    trace.console = { pageErrors: pageErrors.length, consoleErrors: consoleErrors.length };
    assert.deepEqual(pageErrors, [], 'no uncaught page errors');
    assert.deepEqual(consoleErrors, [], 'no console errors');
    assert.equal(fs.existsSync(screenshotPath), true, 'screenshot artifact exists');
    assert.ok(fs.statSync(screenshotPath).size > 20000, 'screenshot has content');
    console.log(`    browser=${trace.browserVersion} · app=${trace.appVersion} · official=${OWNER}/${REPO}@${COMMIT.slice(0, 10)} · pageErrors=0 · consoleErrors=0 · virtual modules served statically`);
    console.log('    official code lived only in the temp directory; workspace repo contains no upstream bundle bytes.');
  });
}

let setupError = null;
try {
  await run();
} catch (err) {
  setupError = err;
  failures.push(`harness: ${err?.stack || err}`);
  console.error(`[FAIL] harness setup: ${err?.stack || err}`);
} finally {
  await cleanup();
}

if (failures.length && backendLog.length) {
  console.error('\n--- last fixture backend log lines ---');
  for (const line of backendLog.slice(-25)) console.error(`  ${line}`);
  console.error('--- end backend log ---');
}
const passed = results.filter((item) => item.ok).length;
console.log(`\nST compat OFFICIAL TypingIndicator Edge E2E: ${passed}/${results.length} steps passed, ${failures.length} failure(s)`);
if (failures.length) {
  for (const failure of failures) console.error(`  failure: ${failure.split('\n')[0]}`);
  process.exitCode = 1;
} else if (passed > 0) {
  console.log(`  screenshot: ${screenshotPath}`);
  console.log(`  official upstream pinned at ${OWNER}/${REPO}@${COMMIT}; downloaded to temp only, no browser mocks, no official bytes committed`);
}
