#!/usr/bin/env node
/**
 * Real SillyTavern/Extension-EmojiPicker Edge E2E at a pinned upstream commit.
 *
 * No official code is stored in this repository. The test downloads the pinned codeload tarball
 * into a temporary directory, verifies its SHA-256, extracts it there and serves it through the
 * temp fixture backend. No official bundle bytes are written into the workspace and nothing is
 * mocked in the browser: the real backend, bridge, opaque sandbox and absolute chunk route are
 * exercised end to end. Set ST_EMOJI_OFFICIAL_TARBALL to reuse a previously downloaded tarball.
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

const OWNER = 'SillyTavern';
const REPO = 'Extension-EmojiPicker';
const COMMIT = 'eee15e1598520747bd1ab382036f76910e043d1c';
const SOURCE_URL = `https://github.com/${OWNER}/${REPO}`;
const TARBALL_URL = `https://codeload.github.com/${OWNER}/${REPO}/tar.gz/${COMMIT}`;
const TARBALL_SHA256 = 'e09aef701f3b4cb52d3687886e17eb014c2b4a3c856326fca5216a07d16a1d6e';
const OFFICIAL_FILE_SHA256 = {
  'manifest.json': '4216f408ea1d6baddf28e6bf902fa6b50e3869e52068cb03656dba9a6c0161ae',
  'dist/index.js': '361e534e3478d4ab15a741072868950bcc49f8e9c6eb786546256e5110359bf4',
  'dist/714.index.js': 'cd82ee9d13ad3e1b98507e4cceea604a41b56adb98beff40e782005bbda79bbb',
};
const DISPLAY_NAME = 'Emoji Picker';
const EXT_ID = 'st-sillytavern-extension-emojipicker';
const FRAME_PATH = `/st-extensions/${EXT_ID}/__compat__/frame.html`;
const CHUNK_PATH = '/scripts/extensions/third-party/Extension-EmojiPicker/dist/714.index.js';
const EXPECTED_WARNINGS = ['npm-deps-not-installed', 'opaque-origin-localstorage', 'st-absolute-asset-path'];
const SCREENSHOT_NAME = 'v2.2.3-st-official-emoji-picker.png';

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
    console.log(`  [FAIL] ${name} (${Date.now() - startedAt}ms)\n    ${String(err?.stack || err).split('\n').slice(0, 12).join('\n    ')}`);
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

async function request(pathname, opts = {}) {
  const res = await fetch(base.replace(/\/$/, '') + pathname, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  const text = await res.text();
  let data;
  try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
  return { status: res.status, ok: res.ok, data, text, headers: res.headers };
}

async function api(pathname, opts = {}) {
  const res = await request(pathname, opts);
  if (!res.ok) throw new Error(`API ${pathname} -> HTTP ${res.status}: ${res.text.slice(0, 500)}`);
  return res.data;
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
  const pinnedTarball = process.env.ST_EMOJI_OFFICIAL_TARBALL || '';
  const tarballPath = pinnedTarball || path.join(tempDir, `Extension-EmojiPicker-${COMMIT}.tar.gz`);
  let bytes = null;
  let source = 'cached-env';
  if (pinnedTarball) {
    bytes = fs.readFileSync(pinnedTarball);
  } else {
    source = 'download';
    let lastError = null;
    for (let attempt = 1; attempt <= 3 && !bytes; attempt += 1) {
      try {
        const res = await fetch(TARBALL_URL, { redirect: 'follow', headers: { 'User-Agent': 'ITavern-STCompat-OfficialE2E' } });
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

async function run() {
  console.log('\nITavern ST compatibility - REAL official SillyTavern/Extension-EmojiPicker E2E (pinned, unmocked)');
  if (!EDGE) throw new Error('No Edge/Chromium executable found. Set BROWSER_PATH to a Chromium-based browser.');
  const shots = path.join(ROOT, 'screenshots');
  fs.mkdirSync(shots, { recursive: true });
  screenshotPath = path.join(shots, SCREENSHOT_NAME);
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lin-tavern-st-official-emoji-'));
  const dataDir = path.join(tempDir, 'data');
  const packageDir = path.join(tempDir, 'plugin-packages');
  fs.mkdirSync(packageDir, { recursive: true });
  callLog = path.join(tempDir, 'github-calls.jsonl');

  let official = null;
  let page = null;
  let frame = null;
  let character = null;
  let firstNonce = '';
  const thirdPartyResponses = [];
  const pageErrors = [];
  const consoleErrors = [];

  await step('1. 下载并校验固定提交的官方 tarball 到临时目录；临时后端与会话内夹具 GitHub client 就绪', async () => {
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
        if (backendLog.length > 200) backendLog.shift();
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
    character = await api('/api/characters', { method: 'POST', body: JSON.stringify({ name: '官方插件测试' }) });
    assert.ok(character.id, 'character seeded');
    const state = await api('/api/st-compat/extensions');
    assert.deepEqual(state.items, [], 'no extensions before install');
    assert.match(state.runtime.note, /bounded, frame-local in-memory Storage fallbacks/i, 'runtime note documents ephemeral Storage fallback');
    assert.match(state.runtime.note, /Hardcoded \/scripts\/extensions\/third-party\/<repo>\/ paths are resolved only to that same installed extension/i, 'runtime note documents same-extension chunk alias');
  });
  if (failures.length) return;

  await step('2. 真实 Edge 打开实际 dist：插件页初始为空，无兼容 iframe', async () => {
    browser = await chromium.launch({ executablePath: EDGE, headless: true, args: ['--disable-gpu'] });
    const context = await browser.newContext({ viewport: { width: 1600, height: 1040 }, deviceScaleFactor: 1 });
    page = await context.newPage();
    page.setDefaultTimeout(20000);
    page.on('console', (message) => { if (message.type() === 'error') consoleErrors.push(message.text()); });
    page.on('pageerror', (error) => pageErrors.push(String(error.stack || error)));
    page.on('response', (response) => {
      try {
        const url = new URL(response.url());
        if (url.pathname.startsWith('/scripts/extensions/third-party/')) {
          thirdPartyResponses.push({ url: response.url(), path: url.pathname, status: response.status(), headers: response.headers() });
        }
      } catch { /* ignore non-URL responses */ }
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

  await step('3. 安装官方仓库（ref=固定提交）：静态 ready，官方元数据与 dist/index.js 入口正确，危险项只报警告不阻断', async () => {
    await page.locator('[data-st-url]').fill(SOURCE_URL);
    await page.locator('[data-st-ref]').fill(COMMIT);
    await page.locator('[data-action="st-install-link"]').click();
    const card = page.locator(`.v-st-card[data-st-id="${EXT_ID}"]`);
    await card.waitFor({ state: 'visible', timeout: 15000 });
    assert.equal(await card.getAttribute('data-st-status'), 'enabled', 'official extension auto-enabled because static level ready');
    assert.equal(await card.getAttribute('data-st-level'), 'ready', 'static scan ready');
    assert.ok((await card.locator('h3').innerText()).includes(DISPLAY_NAME), 'official manifest display name on card');
    assert.ok((await card.locator('.v-st-byline').innerText()).includes('版本 v1.0.0'), 'official manifest version shown');
    assert.ok((await card.locator('.v-st-byline').innerText()).includes('作者 Cohee1207'), 'official manifest author shown');
    const entriesText = await card.locator('.v-st-entries').innerText();
    assert.ok(entriesText.includes('dist/index.js'), 'official dist/index.js entry listed');
    assert.equal((await card.locator('[data-st-commit]').innerText()).trim(), COMMIT.slice(0, 10), 'official commit pinned on card');
    const state = await api('/api/st-compat/extensions');
    const record = state.items.find((item) => item.id === EXT_ID);
    assert.ok(record, 'backend lists official extension');
    assert.equal(record.enabled, true, 'official extension enabled');
    assert.equal(record.name, DISPLAY_NAME, 'official name normalized from manifest');
    assert.equal(record.version, '1.0.0', 'official version normalized');
    assert.equal(record.author, 'Cohee1207', 'official author normalized');
    assert.equal(record.source.owner, OWNER, 'source owner recorded');
    assert.equal(record.source.repo, REPO, 'source repo recorded for absolute chunk mapping');
    assert.equal(record.source.commit, COMMIT, 'official commit recorded');
    assert.equal(record.source.requestedRef, COMMIT, 'requested ref recorded');
    assert.equal(record.manifest.js, 'dist/index.js', 'official JS entry normalized');
    assert.equal(record.fileCount, official.fileCount, 'all extracted official files installed');
    assert.equal(record.compatibility.level, 'ready', 'backend compatibility ready');
    assert.deepEqual(record.compatibility.issues, [], 'no blocking static issues');
    assert.deepEqual(record.compatibility.warnings.map((warning) => warning.code).sort(), EXPECTED_WARNINGS, 'hazard warnings label storage, absolute asset path and npm deps without blocking');
    for (const warning of record.compatibility.warnings) assert.equal(warning.file, warning.code === 'npm-deps-not-installed' ? 'package.json' : 'dist/index.js', `warning ${warning.code} points at the right file`);
    trace.installed = { id: record.id, name: record.name, version: record.version, author: record.author, files: record.fileCount, commit: record.source.commit, warnings: record.compatibility.warnings.map((warning) => ({ code: warning.code, file: warning.file })) };
    await waitUntil(async () => (await page.locator('.ws-tab[data-id="compat"]').count()) === 1, 6000, 60, 'ST 扩展 topbar tab present');
  });
  if (failures.length) return;

  let firstState = null;
  let chunkResponse = null;
  await step('4. 进入「ST 扩展」：官方模块在真实沙箱加载，按钮出现在 #rightSendForm，em-emoji-picker 就绪；绝对 chunk URL 由真实后端 200 返回', async () => {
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

    await frame.locator('#rightSendForm > #addEmojiButton').waitFor({ state: 'visible', timeout: 20000 });
    await frame.waitForFunction(() => {
      const picker = document.querySelector('em-emoji-picker');
      return !!picker && !!picker.shadowRoot && picker.shadowRoot.querySelectorAll('button[aria-label]').length > 0;
    }, undefined, { timeout: 15000 });
    assert.equal(await page.locator('.v-st-runtime-error').count(), 0, 'no runtime error banner for official extension');
    assert.equal(await page.locator('#addEmojiButton').count(), 0, 'official button exists only inside the sandbox frame');
    assert.equal(await page.locator('em-emoji-picker').count(), 0, 'official picker exists only inside the sandbox frame');

    chunkResponse = await waitUntil(() => thirdPartyResponses.find((entry) => entry.path === CHUNK_PATH && entry.status === 200), 10000, 80, 'official lazy chunk response');
    assert.equal(chunkResponse.url, new URL(CHUNK_PATH, base).href, 'exact absolute SillyTavern chunk URL was requested from the local backend');
    assert.ok(chunkResponse.headers['content-type'].startsWith('text/javascript'), 'chunk served as JavaScript');
    assert.equal(chunkResponse.headers['access-control-allow-origin'], '*', 'chunk carries compat CORS header');
    assert.equal(chunkResponse.headers['content-security-policy'], "sandbox allow-scripts; frame-ancestors 'self'", 'chunk carries compat CSP header');
    assert.ok(String(chunkResponse.headers['cache-control'] || '').includes('no-store'), 'chunk is not cached');
    assert.equal(chunkResponse.headers['x-content-type-options'], 'nosniff', 'chunk is nosniff');
    assert.ok(thirdPartyResponses.every((entry) => entry.path.startsWith(`/scripts/extensions/third-party/${REPO}/`)), 'only this repo-prefixed third-party path was requested');
    await waitUntil(() => backendLog.some((line) => line.includes(`"GET ${CHUNK_PATH} HTTP/1.1" 200`) || line.includes(`"GET ${CHUNK_PATH} HTTP/1.1" 304`)), 5000, 60, 'backend log records official chunk GET 200');
    trace.chunk = { path: chunkResponse.path, status: chunkResponse.status, headers: chunkResponse.headers };

    firstState = await frame.evaluate(() => {
      const button = document.querySelector('#rightSendForm > #addEmojiButton');
      const picker = document.querySelector('em-emoji-picker');
      const textarea = document.getElementById('send_textarea');
      const rect = button.getBoundingClientRect();
      let parentError = '';
      try { void window.parent.document; } catch (error) { parentError = error.name; }
      const storage = window.__ITA_ST_COMPAT__.storage;
      return {
        origin: window.origin,
        parentError,
        storage: { mode: storage.mode, fallbackFor: Array.from(storage.fallbackFor), persistent: storage.persistent, limits: { maxKeys: storage.limits.maxKeys, maxKeyChars: storage.limits.maxKeyChars, maxValueChars: storage.limits.maxValueChars, maxTotalChars: storage.limits.maxTotalChars } },
        domScaffold: window.__ITA_ST_COMPAT__.domScaffold,
        button: { title: button.title, className: button.className, parentId: button.parentElement.id, width: rect.width, height: rect.height },
        picker: { tag: picker.tagName, shadow: !!picker.shadowRoot, hidden: picker.classList.contains('displayNone'), display: getComputedStyle(picker).display },
        textarea: { isTextarea: textarea instanceof HTMLTextAreaElement, value: textarea.value },
      };
    });
    trace.firstState = firstState;
    assert.equal(firstState.origin, 'null', 'official extension still runs in opaque-origin frame');
    assert.equal(firstState.parentError, 'SecurityError', 'official extension still cannot read parent.document');
    assert.equal(firstState.domScaffold, 'minimal-subset', 'bridge still labels minimal DOM scaffold');
    assert.equal(firstState.storage.mode, 'ephemeral-memory', 'opaque-origin storage mode is ephemeral-memory');
    assert.deepEqual(firstState.storage.fallbackFor, ['localStorage', 'sessionStorage'], 'both Storage APIs use the fallback');
    assert.equal(firstState.storage.persistent, false, 'storage fallback explicitly non-persistent');
    assert.deepEqual(firstState.storage.limits, { maxKeys: 256, maxKeyChars: 512, maxValueChars: 524288, maxTotalChars: 2097152 }, 'bounded storage limits exposed');
    assert.equal(firstState.button.title, 'Insert emoji', 'official button title preserved');
    assert.ok(firstState.button.className.includes('fa-icons') && firstState.button.className.includes('interactable'), 'official button classes preserved');
    assert.equal(firstState.button.parentId, 'rightSendForm', 'official button attached inside #rightSendForm');
    assert.ok(firstState.button.width >= 32 && firstState.button.height >= 32, `official button rendered ${firstState.button.width}x${firstState.button.height}`);
    assert.equal(firstState.picker.tag, 'EM-EMOJI-PICKER', 'official picker is em-emoji-picker custom element');
    assert.equal(firstState.picker.shadow, true, 'official picker has open shadow root');
    assert.equal(firstState.picker.hidden, true, 'official picker initially hidden via .displayNone');
    assert.equal(firstState.picker.display, 'none', 'official picker computed display:none initially');
    assert.equal(firstState.textarea.isTextarea, true, 'official code accepted real sandbox textarea');
    assert.equal(firstState.textarea.value, '', 'sandbox textarea starts empty');
    console.log(`    official bundle loaded unmocked · button ${firstState.button.width}x${firstState.button.height} in #rightSendForm · picker shadowRoot ready · storage=${firstState.storage.mode} · chunk=${chunkResponse.status} ${CHUNK_PATH}`);
  });
  if (failures.length) return;

  await step('5. 存储回退契约：localStorage/sessionStorage 读写、命名属性、配额上限；数据不进入宿主真实存储，刷新即丢弃', async () => {
    const storageResult = await frame.evaluate(() => {
      const limits = window.__ITA_ST_COMPAT__.storage.limits;
      const errorName = (fn) => { try { fn(); return 'no-error'; } catch (error) { return error && error.name || String(error); } };
      const result = {};
      try {
        localStorage.clear();
        sessionStorage.clear();
        localStorage.setItem('__probe_text__', '值🎉');
        localStorage.__probe_named__ = 'named-value';
        sessionStorage.setItem('__probe_session__', 'session-value');
        result.roundtrip = { text: localStorage.getItem('__probe_text__'), named: localStorage.__probe_named__, bracket: localStorage['__probe_named__'], length: localStorage.length, key0: localStorage.key(0), session: sessionStorage.getItem('__probe_session__'), sessionLength: sessionStorage.length };
        delete localStorage.__probe_named__;
        result.afterDelete = { namedMissing: localStorage.getItem('__probe_named__') === null, length: localStorage.length };
        localStorage.removeItem('__probe_text__');
        sessionStorage.removeItem('__probe_session__');
        result.afterRemove = { length: localStorage.length, sessionLength: sessionStorage.length };
        result.quota = {};
        result.quota.longKey = errorName(() => localStorage.setItem('k'.repeat(limits.maxKeyChars + 1), 'v'));
        result.quota.largeValue = errorName(() => localStorage.setItem('__too_large__', 'v'.repeat(limits.maxValueChars + 1)));
        localStorage.clear();
        const blocks = Math.ceil(limits.maxTotalChars / limits.maxValueChars) + 1;
        const blockSize = Math.min(limits.maxValueChars, Math.floor(limits.maxTotalChars / 2));
        const block = 'x'.repeat(blockSize);
        let totalError = 'no-error';
        let writes = 0;
        try { for (let i = 0; i < blocks; i += 1) { localStorage.setItem('__fill_' + i, block); writes += 1; } } catch (error) { totalError = error && error.name; }
        result.quota.total = { error: totalError, writes };
        localStorage.clear();
        for (let i = 0; i < limits.maxKeys; i += 1) localStorage.setItem('__key_' + i, 'v');
        result.quota.keyCount = { before: localStorage.length, error: errorName(() => localStorage.setItem('__overflow_key__', 'v')), after: localStorage.length };
        localStorage.clear();
        result.quota.oversizedSessionValue = errorName(() => sessionStorage.setItem('__too_large_session__', 'v'.repeat(limits.maxValueChars + 1)));
        localStorage.setItem('__itavern_official_probe__', 'frame-only');
        result.markerBeforeReload = localStorage.getItem('__itavern_official_probe__');
      } catch (error) {
        result.unexpected = (error && error.name || 'Error') + ': ' + (error && error.message || String(error));
      }
      return result;
    });
    trace.storage = storageResult;
    assert.equal(storageResult.unexpected, undefined, `storage fallback operations did not throw unexpectedly: ${storageResult.unexpected || ''}`);
    assert.deepEqual(storageResult.roundtrip, { text: '值🎉', named: 'named-value', bracket: 'named-value', length: 2, key0: '__probe_text__', session: 'session-value', sessionLength: 1 }, 'get/set/key/length and named-property access round-trip');
    assert.deepEqual(storageResult.afterDelete, { namedMissing: true, length: 1 }, 'delete removes a named property');
    assert.deepEqual(storageResult.afterRemove, { length: 0, sessionLength: 0 }, 'removeItem removes entries independently per Storage object');
    assert.equal(storageResult.quota.longKey, 'QuotaExceededError', 'oversized key is rejected');
    assert.equal(storageResult.quota.largeValue, 'QuotaExceededError', 'oversized value is rejected');
    assert.deepEqual(storageResult.quota.total, { writes: 4, error: 'QuotaExceededError' }, 'total character quota stops further writes');
    assert.deepEqual(storageResult.quota.keyCount, { before: 256, error: 'QuotaExceededError', after: 256 }, 'key-count limit stops new keys without corrupting existing entries');
    assert.equal(storageResult.quota.oversizedSessionValue, 'QuotaExceededError', 'sessionStorage shares the same bounds');
    assert.equal(storageResult.markerBeforeReload, 'frame-only', 'marker stored in frame memory before reload');

    const hostStorageLeak = await page.evaluate(() => {
      try { return { marker: window.localStorage.getItem('__itavern_official_probe__'), probe: window.localStorage.getItem('__probe_text__'), named: window.localStorage.getItem('__probe_named__'), hostOrigin: window.origin, hostStorageKeysWithProbe: Object.keys(window.localStorage).filter((key) => key.startsWith('__probe') || key.startsWith('__itavern_official_probe__')) }; } catch (error) { return { error: error.name }; }
    });
    assert.deepEqual(hostStorageLeak.hostStorageKeysWithProbe, [], 'frame storage keys never appear in host real localStorage');
    assert.equal(hostStorageLeak.marker, null, 'host localStorage does not contain frame marker');
    assert.notEqual(hostStorageLeak.hostOrigin, 'null', 'host page keeps its normal origin');
    console.log(`    localStorage/sessionStorage ephemeral memory · named props + key/length ok · quota errors at ${storageResult.quota.total.writes} blocks / ${storageResult.quota.keyCount.before} keys · host storage unpolluted`);
  });
  if (failures.length) return;

  await step('6. 真实交互：点击官方 #addEmojiButton 打开 emoji-mart；点击 Grinning Face 在光标处插入 😀 并派发 input 事件', async () => {
    await frame.evaluate(() => {
      const textarea = document.getElementById('send_textarea');
      textarea.value = 'Hi ';
      textarea.focus();
      textarea.setSelectionRange(3, 3);
      window.__officialInputEvents = 0;
      textarea.addEventListener('input', () => { window.__officialInputEvents += 1; });
    });
    await frame.locator('#rightSendForm > #addEmojiButton').click();
    await frame.waitForFunction(() => {
      const picker = document.querySelector('em-emoji-picker');
      return !!picker && !picker.classList.contains('displayNone') && getComputedStyle(picker).display !== 'none';
    }, undefined, { timeout: 8000 });
    const opened = await frame.evaluate(() => {
      const picker = document.querySelector('em-emoji-picker');
      const shadow = picker.shadowRoot;
      const search = shadow.querySelector('input[type="search"]');
      const rect = picker.getBoundingClientRect();
      return {
        display: getComputedStyle(picker).display,
        width: rect.width,
        height: rect.height,
        searchPresent: !!search,
        searchFocused: !!search && shadow.activeElement === search,
        searchValue: search ? search.value : null,
        emojiButtons: shadow.querySelectorAll('button[title][aria-label]').length,
        grinningButtons: shadow.querySelectorAll('button[title="Grinning Face"]').length,
      };
    });
    trace.opened = opened;
    assert.notEqual(opened.display, 'none', 'emoji-mart picker visible after clicking official button');
    assert.ok(opened.width >= 250 && opened.height >= 300, `official picker rendered ${opened.width}x${opened.height}`);
    assert.equal(opened.searchPresent, true, 'emoji-mart search input exists in shadow root');
    assert.equal(opened.searchFocused, true, 'official open handler focused and cleared search input');
    assert.equal(opened.searchValue, '', 'search input is empty');
    assert.ok(opened.emojiButtons >= 20, `emoji-mart rendered ${opened.emojiButtons} emoji buttons from locale chunk`);
    assert.ok(opened.grinningButtons >= 1, 'Grinning Face emoji button rendered');

    await sleep(250);
    await page.screenshot({ path: screenshotPath, fullPage: false });
    const stat = fs.statSync(screenshotPath);
    trace.screenshot = { path: screenshotPath, bytes: stat.size };
    assert.ok(stat.size > 20000, `official picker screenshot exists and has content (${stat.size} bytes)`);

    await frame.locator('em-emoji-picker button[title="Grinning Face"]').first().click();
    await waitUntil(async () => (await frame.locator('#send_textarea').inputValue()) === 'Hi 😀', 5000, 50, 'official picker inserts grinning emoji into sandbox textarea');
    const after = await frame.evaluate(() => {
      const textarea = document.getElementById('send_textarea');
      const picker = document.querySelector('em-emoji-picker');
      return {
        value: textarea.value,
        insertedCodePoints: Array.from(textarea.value.slice(3)).map((character) => 'U+' + character.codePointAt(0).toString(16).toUpperCase()),
        inputEvents: window.__officialInputEvents,
        selectionStart: textarea.selectionStart,
        activeIsTextarea: document.activeElement === textarea,
        pickerHidden: picker.classList.contains('displayNone'),
        pickerDisplay: getComputedStyle(picker).display,
      };
    });
    trace.afterInsert = after;
    assert.equal(after.value, 'Hi 😀', 'official insertEmoji inserted the selected emoji at the caret');
    assert.deepEqual(after.insertedCodePoints, ['U+1F600'], 'inserted code point is U+1F600 (Grinning Face)');
    assert.equal(after.inputEvents, 1, 'official extension dispatched exactly one bubbling input event');
    assert.equal(after.selectionStart, 5, 'caret advanced past the inserted emoji');
    assert.equal(after.activeIsTextarea, true, 'official handler returned focus to the sandbox textarea');
    assert.equal(after.pickerHidden, true, 'official handler hid picker using ST .displayNone class');
    assert.equal(after.pickerDisplay, 'none', 'hidden official picker computes to display:none');
    assert.equal(await page.locator('#send_textarea').count(), 0, 'inserted text stayed in sandbox textarea, not host DOM');
    assert.equal(await page.locator('em-emoji-picker').count(), 0, 'official picker stayed inside sandbox');
    console.log(`    clicked official #addEmojiButton -> em-emoji-picker ${opened.width}x${opened.height} (${opened.emojiButtons} buttons, search focused) -> clicked Grinning Face -> "Hi " became "Hi 😀" · input events=1 · picker hidden`);
  });
  if (failures.length) return;

  await step('7. 刷新宿主并重进：官方插件在新沙箱重新加载；内存存储标记随旧 frame 丢弃，不持久化', async () => {
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__itavern?.app?.loaded === true, undefined, { timeout: 18000 });
    await waitUntil(() => page.evaluate((id) => window.__itavern.plugins?.stLoaded === true && window.__itavern.plugins?.stItems?.some((item) => item.id === id && item.enabled), EXT_ID), 12000, 70, 'host store rehydrates official extension after reload');
    assert.equal(await page.locator('#addEmojiButton').count(), 0, 'after reload official button still absent from host DOM');
    const compatTab = page.locator('.ws-tab[data-id="compat"]');
    await page.evaluate(() => { if (window.__itavern?.chat) window.__itavern.chat.fullscreen = false; });
    if (await page.locator('[data-action="plugin-drawer-close"]').isVisible().catch(() => false)) await page.locator('[data-action="plugin-drawer-close"]').click();
    await compatTab.waitFor({ state: 'visible', timeout: 8000 });
    await compatTab.click();
    await page.waitForFunction(() => window.__itavern.app.view === 'compat', undefined, { timeout: 8000 });
    const iframe = page.locator(`iframe[data-st-frame="${EXT_ID}"]`);
    await iframe.waitFor({ state: 'visible', timeout: 10000 });
    assert.equal(await iframe.getAttribute('sandbox'), 'allow-scripts', 'reloaded official frame keeps only allow-scripts');
    const secondSrc = new URL(await iframe.getAttribute('src'), base);
    const secondNonce = secondSrc.searchParams.get('nonce') || '';
    assert.match(secondNonce, /^[0-9a-f]{48}$/, 'reloaded frame gets fresh nonce');
    assert.notEqual(secondNonce, firstNonce, 'nonce rotates across reload');
    frame = await waitUntil(() => page.frames().find((candidate) => {
      try { return candidate !== page.mainFrame() && new URL(candidate.url()).pathname === FRAME_PATH; } catch { return false; }
    }), 10000, 60, 'reloaded compat iframe context');
    await frame.locator('#rightSendForm > #addEmojiButton').waitFor({ state: 'visible', timeout: 20000 });
    await frame.waitForFunction(() => {
      const picker = document.querySelector('em-emoji-picker');
      return !!picker && !!picker.shadowRoot && picker.shadowRoot.querySelectorAll('button[aria-label]').length > 0;
    }, undefined, { timeout: 15000 });
    assert.equal(await page.locator('.v-st-runtime-error').count(), 0, 'no runtime error after reload');
    const afterReload = await frame.evaluate(() => {
      const picker = document.querySelector('em-emoji-picker');
      let parentError = '';
      try { void window.parent.document; } catch (error) { parentError = error.name; }
      return {
        origin: window.origin,
        parentError,
        storageMode: window.__ITA_ST_COMPAT__.storage.mode,
        marker: localStorage.getItem('__itavern_official_probe__'),
        probeText: localStorage.getItem('__probe_text__'),
        pickerReady: !!picker && !!picker.shadowRoot,
        textareaValue: document.getElementById('send_textarea').value,
      };
    });
    trace.afterReload = { ...afterReload, nonce: secondNonce };
    assert.equal(afterReload.origin, 'null', 'reloaded frame still opaque-origin');
    assert.equal(afterReload.parentError, 'SecurityError', 'reloaded frame still cannot read parent document');
    assert.equal(afterReload.storageMode, 'ephemeral-memory', 'reloaded frame still uses ephemeral memory storage');
    assert.equal(afterReload.marker, null, 'frame-local marker did not survive host reload (non-persistent)');
    assert.equal(afterReload.probeText, null, 'cleared/removed values are absent in fresh frame storage');
    assert.equal(afterReload.pickerReady, true, 'official emoji-mart picker reinitialized after reload');
    assert.equal(afterReload.textareaValue, '', 'fresh sandbox textarea starts empty');
    assert.equal(await page.locator('#addEmojiButton').count(), 0, 'reloaded official UI exists only in sandbox');
    const chunkResponses = thirdPartyResponses.filter((entry) => entry.path === CHUNK_PATH && entry.status === 200);
    assert.ok(chunkResponses.length >= 2, `official chunk fetched again by reloaded frame (${chunkResponses.length} successful responses)`);
    console.log(`    reloaded official extension ready · storage marker null after reload · nonce rotated ${firstNonce.slice(0, 8)}… -> ${secondNonce.slice(0, 8)}… · chunk 200 responses=${chunkResponses.length}`);
  });
  if (failures.length) return;

  await step('8. 收尾：真实后端按原 URL 返回的 chunk 字节哈希等于官方文件；无页面/控制台错误；临时官方文件已清理', async () => {
    const servedResponse = await fetch(base.replace(/\/$/, '') + CHUNK_PATH);
    const servedBytes = Buffer.from(await servedResponse.arrayBuffer());
    assert.equal(servedResponse.status, 200, 'backend serves official absolute chunk URL');
    const servedHash = sha256(servedBytes);
    assert.equal(servedHash, OFFICIAL_FILE_SHA256['dist/714.index.js'], 'served chunk bytes match pinned official file hash');
    assert.equal(servedResponse.headers.get('access-control-allow-origin'), '*', 'direct chunk response advertises compat CORS');
    assert.equal(servedResponse.headers.get('content-security-policy'), "sandbox allow-scripts; frame-ancestors 'self'", 'direct chunk response carries compat CSP');
    const calls = readGitHubCalls();
    trace.githubCalls = calls;
    assert.equal(calls.length, 2, 'exactly two in-process fixture GitHub calls: resolve + download');
    assert.deepEqual(calls.map((call) => call.op), ['resolve', 'download'], 'fixture client call order');
    assert.equal(calls[1].commit, COMMIT, 'fixture download pinned to official commit');
    assert.ok(backendLog.some((line) => line.includes(`"GET ${CHUNK_PATH} HTTP/1.1" 200`)), 'backend access log has chunk 200');
    trace.console = { pageErrors: pageErrors.length, consoleErrors: consoleErrors.length };
    assert.deepEqual(pageErrors, [], 'no uncaught page errors');
    assert.deepEqual(consoleErrors, [], 'no console errors');
    assert.equal(fs.existsSync(screenshotPath), true, 'screenshot artifact exists');
    assert.ok(fs.statSync(screenshotPath).size > 20000, 'screenshot has content');
    console.log(`    browser=${trace.browserVersion} · app=${trace.appVersion} · official=${OWNER}/${REPO}@${COMMIT.slice(0, 10)} · served chunk sha256=${servedHash.slice(0, 16)}… · pageErrors=0 · consoleErrors=0`);
    console.log(`    official code lived only in the temp directory; workspace repo contains no upstream bundle bytes. Screenshot: ${SCREENSHOT_NAME}`);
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
  for (const line of backendLog.slice(-22)) console.error(`  ${line}`);
  console.error('--- end backend log ---');
}
const passed = results.filter((item) => item.ok).length;
console.log(`\nST compat OFFICIAL EmojiPicker Edge E2E: ${passed}/${results.length} steps passed, ${failures.length} failure(s)`);
if (failures.length) {
  for (const failure of failures) console.error(`  failure: ${failure.split('\n')[0]}`);
  process.exitCode = 1;
} else if (passed > 0) {
  console.log(`  screenshot: ${screenshotPath}`);
  console.log(`  official upstream pinned at ${OWNER}/${REPO}@${COMMIT}; downloaded to temp only, no mocks in browser, no official bytes committed`);
}
