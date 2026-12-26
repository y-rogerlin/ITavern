#!/usr/bin/env node
/**
 * Real Lodactio/Extension-Summaryception 6.7.0 Edge E2E for the explicit experimental-ui-only adapter.
 *
 * Official bytes are never stored in this repository: the pinned codeload tarball is downloaded into a
 * temporary directory, its SHA-256 and audited files are verified, and cleanup removes everything.
 * The real app backend, sandboxed opaque-origin frame, bridge, scoped adapter, official settings template
 * and real official index.js/connectionutil.js all run without browser mocks or network interception.
 *
 * No LLM exists in this offline test. "Generation" is simulated by inserting the same streaming message
 * state the chat store uses into window.__itavern.session and calling chat.setBusy; the real host watcher
 * emits bridge events, which the UI-only adapter must suppress so no summarization or prompt injection runs.
 *
 * Set ST_SUMMARY_OFFICIAL_TARBALL to reuse a previously downloaded pinned tarball.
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

const OWNER = 'Lodactio';
const REPO = 'Extension-Summaryception';
const COMMIT = 'db24fd70847cde07e1feb11317a14eacd7d697d3';
const VERSION = '6.7.0';
const SOURCE_URL = `https://github.com/${OWNER}/${REPO}`;
const TARBALL_URL = `https://codeload.github.com/${OWNER}/${REPO}/tar.gz/${COMMIT}`;
const TARBALL_SHA256 = 'f20bb510da465a6d1aa326043b105d0b64c92483dba05a10bbd12441caeff819';
const OFFICIAL_FILE_SHA256 = {
  'manifest.json': '485a8e30085127a5c0dbf0c75cc2d944a5655d239680caf35947a55519f7ec5c',
  'index.js': '68c25255a7a8d8279c513f926c2ad5ccf43ad152b52482b4ff00697001153490',
  'connectionutil.js': '2a033894d1f7ed978cae29cbcc89d3350516621f4b9e03cc4417b465a1fe7a13',
  'settings.html': 'd16aa09882fb49e03ebe8f8618364ad3d0c17e8d836a0aefc36cf3811b005330',
  'style.css': '7acf4261e4ad36cdc85bcf3235f74a25a1ceccb0c227ee153db175806127dd8a',
};
const EXT_ID = 'st-lodactio-extension-summaryception';
const FRAME_PATH = `/st-extensions/${EXT_ID}/__compat__/frame.html`;
const ADAPTER_PATH = `/st-extensions/${EXT_ID}/__compat__/adapter/summaryception-ui-only.js`;
const REGEX_STUB_PATH = `/st-extensions/${EXT_ID}/__compat__/adapter/summaryception-regex-stub.js`;
const TEMPLATE_PATH = `/st-extensions/${EXT_ID}/settings.html`;
const EXPECTED_WARNINGS = ['adapter-experimental-ui-only', 'generate-interceptor-not-bridged', 'st-absolute-asset-path'];
const SCREENSHOT_NAME = 'st-compat-official-summaryception-ui-only.png';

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

async function request(pathname) {
  const res = await fetch(base.replace(/\/$/, '') + pathname);
  return { status: res.status, raw: Buffer.from(await res.arrayBuffer()), headers: res.headers };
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
  const pinnedTarball = process.env.ST_SUMMARY_OFFICIAL_TARBALL || '';
  const tarballPath = pinnedTarball || path.join(tempDir, `Extension-Summaryception-${COMMIT}.tar.gz`);
  let bytes = null;
  let source = 'cached-env';
  if (pinnedTarball) {
    bytes = fs.readFileSync(pinnedTarball);
  } else {
    source = 'download';
    let lastError = null;
    for (let attempt = 1; attempt <= 3 && !bytes; attempt += 1) {
      try {
        const res = await fetch(TARBALL_URL, { redirect: 'follow', headers: { 'User-Agent': 'ITavern-STCompat-OfficialSummaryceptionE2E' } });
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
  return { root, source, tarballBytes: bytes.length, tarballHash, fileCount: files.length };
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

async function beginStreaming(page, id) {
  return page.evaluate((messageId) => {
    const app = window.__itavern;
    const sid = app.session.activeId;
    if (!sid) throw new Error('no active host session');
    const sequence = app.session.messages.reduce((highest, message) => Math.max(highest, Number(message.sequence) || 0), 0) + 1;
    const message = { id: messageId, sessionId: sid, sequence, role: 'assistant', candidates: [''], activeSwipe: 0, included: true, usage: null, streaming: true, stopped: false, createdAt: new Date().toISOString() };
    app.session.messages.push(message);
    app.chat.setBusy(messageId);
    return { sessionId: sid, streaming: message.streaming };
  }, id);
}

async function finishStreaming(page, id) {
  return page.evaluate((messageId) => {
    const app = window.__itavern;
    const message = app.session.messages.find((item) => item.id === messageId);
    if (!message) throw new Error('missing host probe message ' + messageId);
    message.candidates[0] = '离线宿主事件探针';
    message.streaming = false;
    app.chat.setBusy(null);
    return { id: message.id, streaming: message.streaming };
  }, id);
}

async function inspectFrame(frame) {
  return frame.evaluate(() => {
    const root = document.querySelector('#extensions_settings2 .sc-settings');
    const mainDrawer = root ? root.querySelector(':scope > .inline-drawer') : null;
    const mainHeader = mainDrawer ? mainDrawer.querySelector(':scope > .inline-drawer-header') : null;
    const mainContent = mainDrawer ? mainDrawer.querySelector(':scope > .inline-drawer-content') : null;
    const controls = root ? Array.from(root.querySelectorAll('button, input, select, textarea')) : [];
    const disabled = controls.filter((control) => control.disabled === true);
    const keyInput = document.getElementById('summaryception_openai_key');
    const enabledInput = document.getElementById('sc_enabled');
    const forceButton = document.getElementById('sc_force_summarize');
    const stopButton = document.getElementById('sc_stop_summarize');
    const profile = document.getElementById('summaryception_connection_profile');
    const preview = document.getElementById('sc_preview');
    const settings = window.SillyTavern.getContext().extensionSettings.summaryception;
    let parentError = '';
    try { void window.parent.document; } catch (error) { parentError = error.name; }
    const meta = window.__ITA_ST_COMPAT__;
    return {
      origin: window.origin,
      parentError,
      adapterProfile: meta.adapterProfile,
      jqueryMeta: meta.jquery,
      contextFunctions: {
        renderExtensionTemplateAsync: typeof window.SillyTavern.getContext().renderExtensionTemplateAsync,
        handleDropdown: typeof window.SillyTavern.getContext().ConnectionManagerRequestService.handleDropdown,
        sendRequest: typeof window.SillyTavern.getContext().ConnectionManagerRequestService.sendRequest,
        generateRaw: typeof window.SillyTavern.getContext().generateRaw,
        setExtensionPrompt: typeof window.SillyTavern.getContext().setExtensionPrompt,
        saveSettingsDebounced: typeof window.SillyTavern.getContext().saveSettingsDebounced,
      },
      diagnostics: JSON.parse(JSON.stringify(window.__ITA_ST_COMPAT_ADAPTER__ || null)),
      rootPresent: !!root,
      rootText: root ? root.innerText : '',
      mainHeaderPresent: !!mainHeader,
      mainContentDisplay: mainContent ? getComputedStyle(mainContent).display : null,
      banner: root ? root.querySelector('[data-st-adapter-banner]')?.textContent || '' : '',
      bannerVisible: (() => { const b = root ? root.querySelector('[data-st-adapter-banner]') : null; if (!b) return false; const r = b.getBoundingClientRect(); return r.width > 0 && r.height > 0; })(),
      settingsDrawerTitle: mainHeader ? mainHeader.innerText.trim() : '',
      controls: { total: controls.length, disabled: disabled.length },
      enabled: enabledInput ? { checked: enabledInput.checked, disabled: enabledInput.disabled, ariaDisabled: enabledInput.getAttribute('aria-disabled') } : null,
      force: forceButton ? { disabled: forceButton.disabled, title: forceButton.title, text: forceButton.innerText.trim() } : null,
      stop: stopButton ? { disabled: stopButton.disabled, title: stopButton.title } : null,
      keyInput: keyInput ? { disabled: keyInput.disabled, value: keyInput.value, type: keyInput.type, ariaDisabled: keyInput.getAttribute('aria-disabled') } : null,
      sourceValue: document.getElementById('summaryception_connection_source')?.value || null,
      sourceDisabled: document.getElementById('summaryception_connection_source')?.disabled ?? null,
      profileText: profile ? profile.innerText : '',
      profileDisabled: profile ? profile.disabled : null,
      previewValue: preview ? preview.value : null,
      notices: root ? root.querySelectorAll('[data-st-adapter-notice]').length : 0,
      settings: settings ? JSON.parse(JSON.stringify({ enabled: settings.enabled, openaiKey: settings.openaiKey, verbatimTurns: settings.verbatimTurns, triggerMode: settings.triggerMode, injectionPosition: settings.injectionPosition, summarizerUserPromptLength: String(settings.summarizerUserPrompt || '').length })) : null,
    };
  });
}

async function run() {
  console.log('\nITavern ST compatibility - REAL official Lodactio/Extension-Summaryception 6.7.0 (experimental-ui-only adapter, unmocked)');
  if (!EDGE) throw new Error('No Edge/Chromium executable found. Set BROWSER_PATH to a Chromium-based browser.');
  const shots = path.join(ROOT, 'screenshots');
  fs.mkdirSync(shots, { recursive: true });
  screenshotPath = path.join(shots, SCREENSHOT_NAME);
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lin-tavern-st-official-summary-'));
  const dataDir = path.join(tempDir, 'data');
  const packageDir = path.join(tempDir, 'plugin-packages');
  fs.mkdirSync(packageDir, { recursive: true });
  callLog = path.join(tempDir, 'github-calls.jsonl');

  let official = null;
  let page = null;
  let frame = null;
  let character = null;
  let session = null;
  let firstNonce = '';
  const scopedRequests = [];
  const scopedResponses = [];
  const pageErrors = [];
  const consoleErrors = [];
  const consoleWarnings = [];

  await step('1. 下载并校验固定提交的官方 Summaryception tarball 到临时目录；临时后端就绪并种入角色/会话', async () => {
    official = await prepareOfficialRoot();
    trace.official = { owner: OWNER, repo: REPO, version: VERSION, commit: COMMIT, tarballSource: official.source, tarballBytes: official.tarballBytes, tarballSha256: official.tarballHash, fileCount: official.fileCount };
    console.log(`    pinned ${OWNER}/${REPO}@${COMMIT.slice(0, 10)} v${VERSION} · tarball ${official.tarballBytes} bytes sha256=${official.tarballHash.slice(0, 16)}… · ${official.fileCount} files extracted in temp only`);
    assert.equal(official.fileCount, 7, 'official tree has seven regular files');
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
        if (backendLog.length > 320) backendLog.shift();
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
    const state = await api('/api/st-compat/extensions');
    assert.deepEqual(state.items, [], 'no extensions before install');
    assert.match(state.runtime.note, /experimental-ui-only adapter profile exists solely for the audited Summaryception 6\.7\.0 commit/i, 'runtime note names the scoped experimental adapter');
    assert.match(state.runtime.note, /does not generate summaries, inject prompts, connect models/i, 'runtime note states unsupported functionality');
    character = await api('/api/characters', { method: 'POST', body: JSON.stringify({ name: '摘要测试角色' }) });
    session = await api('/api/sessions', { method: 'POST', body: JSON.stringify({ charId: character.id, title: '摘要适配器测试会话' }) });
    assert.ok(character.id && session.id, 'character and active session seeded in temp DB');
  });
  if (failures.length) return;

  await step('2. 真实 Edge 打开实际 dist：关闭全屏后进入插件抽屉；ST 兼容列表初始为空', async () => {
    browser = await chromium.launch({ executablePath: EDGE, headless: true, args: ['--disable-gpu'] });
    const context = await browser.newContext({ viewport: { width: 1600, height: 1100 }, deviceScaleFactor: 1 });
    page = await context.newPage();
    page.setDefaultTimeout(20000);
    page.on('console', (message) => {
      if (message.type() === 'error') consoleErrors.push(message.text());
      if (message.type() === 'warning') consoleWarnings.push(message.text());
    });
    page.on('pageerror', (error) => pageErrors.push(String(error.stack || error)));
    page.on('request', (req) => {
      try {
        const url = new URL(req.url());
        if (url.pathname.startsWith(`/st-extensions/${EXT_ID}/`) || url.pathname.includes('regex/engine.js')) scopedRequests.push({ path: url.pathname, search: url.search, headers: req.headers(), resourceType: req.resourceType() });
      } catch { /* ignore */ }
    });
    page.on('response', (response) => {
      try {
        const url = new URL(response.url());
        if (url.pathname.startsWith(`/st-extensions/${EXT_ID}/`) || url.pathname.includes('regex/engine.js')) scopedResponses.push({ url: response.url(), path: url.pathname, search: url.search, status: response.status(), headers: response.headers() });
      } catch { /* ignore */ }
    });
    trace.browserVersion = await browser.version();
    await page.goto(base, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__itavern?.app?.loaded === true, undefined, { timeout: 18000 });
    trace.appVersion = await page.evaluate(() => window.__itavern.app.version);
    await page.waitForFunction((sid) => window.__itavern?.session?.activeId === sid && window.__itavern.session.loading === false, session.id, { timeout: 10000 });
    await page.evaluate(() => { if (window.__itavern?.chat) window.__itavern.chat.fullscreen = false; });
    await page.waitForFunction(() => { const el = document.querySelector('.ws-tab[data-id="plugins"]'); return el && getComputedStyle(el).display !== 'none'; });
    await page.locator('.ws-tab[data-id="plugins"]').click();
    await page.waitForFunction(() => window.__itavern.app.view === 'plugins', undefined, { timeout: 8000 });
    await waitUntil(() => page.evaluate(() => window.__itavern.plugins?.stLoaded === true), 10000, 70, 'ST compat store loaded');
    assert.equal(await page.locator('iframe[data-st-frame]').count(), 0, 'no compat iframe before install');
    if (await page.locator('[data-plugin-panel="installed"]').isVisible().catch(() => false)) {
      await page.locator('[data-plugin-panel="installed"]').click();
      await page.waitForFunction(() => window.__itavern?.plugins?.stLoaded === true, undefined, { timeout: 8000 });
      assert.equal(await page.locator('[data-testid="st-installed-empty"]').isVisible(), true, 'ST compat installed panel initially empty');
    }
    if (await page.locator('[data-plugin-panel="install"]').isVisible().catch(() => false)) await page.locator('[data-plugin-panel="install"]').click();
    await page.locator('[data-st-url]').waitFor({ state: 'visible' });
  });
  if (failures.length) return;

  await step('3. 安装官方仓库（ref=固定提交）：仅精确提交/版本获得 experimental-ui-only 适配；静态级别仅用于启用，不宣称完整兼容', async () => {
    await page.locator('[data-st-url]').fill(SOURCE_URL);
    await page.locator('[data-st-ref]').fill(COMMIT);
    await page.locator('[data-action="st-install-link"]').click();
    const card = page.locator(`.v-st-card[data-st-id="${EXT_ID}"]`);
    await card.waitFor({ state: 'visible', timeout: 15000 });
    assert.equal(await card.getAttribute('data-st-status'), 'enabled', 'audited adapter extension auto-enabled for UI sandbox');
    assert.equal(await card.getAttribute('data-st-level'), 'ready', 'install eligibility level is ready');
    assert.ok((await card.locator('h3').innerText()).includes('Summaryception'), 'official display name on card');
    assert.ok((await card.locator('.v-st-byline').innerText()).includes('版本 v6.7.0'), 'official manifest version shown');
    assert.ok((await card.locator('.v-st-byline').innerText()).includes('作者 Lodactio'), 'official author shown');
    assert.equal((await card.locator('[data-st-commit]').innerText()).trim(), COMMIT.slice(0, 10), 'official commit pinned on card');
    const state = await api('/api/st-compat/extensions');
    const record = state.items.find((item) => item.id === EXT_ID);
    assert.ok(record, 'backend lists official Summaryception');
    assert.equal(record.enabled, true, 'audited adapter record enabled');
    assert.equal(record.name, 'Summaryception', 'official name');
    assert.equal(record.version, VERSION, 'official manifest version');
    assert.equal(record.author, 'Lodactio', 'official author');
    assert.equal(record.source.owner, OWNER, 'source owner recorded');
    assert.equal(record.source.repo, REPO, 'source repo recorded');
    assert.equal(record.source.commit, COMMIT, 'official commit recorded');
    assert.equal(record.manifest.js, 'index.js', 'official JS entry');
    assert.equal(record.manifest.css, 'style.css', 'official CSS entry');
    assert.equal(record.fileCount, 7, 'all seven official files installed');
    assert.equal(record.compatibility.level, 'ready', 'static enable level ready');
    assert.deepEqual(record.compatibility.issues, [], 'no blocking issues for audited adapter');
    assert.deepEqual(record.compatibility.warnings.map((warning) => warning.code).sort(), EXPECTED_WARNINGS, 'explicit UI-only adapter plus accurate legacy warnings');
    const adapter = record.compatibility.adapter;
    assert.equal(adapter.profile, 'summaryception-ui-only', 'adapter profile recorded');
    assert.equal(adapter.mode, 'experimental-ui-only', 'adapter mode is explicitly experimental-ui-only');
    assert.equal(adapter.upstreamVersion, VERSION, 'adapter pinned to upstream manifest version');
    assert.equal(adapter.upstreamCommit, COMMIT, 'adapter pinned to audited commit');
    assert.deepEqual(adapter.capabilities, { settingsPanel: true, summarization: false, promptInjection: false, modelConnections: false, regexRewrite: false, memoryPersistence: false }, 'only settings panel capability is true');
    assert.match(adapter.label, /实验性 UI 适配/);
    assert.match(adapter.note, /not supported or enabled/i);
    const adapterWarning = record.compatibility.warnings.find((warning) => warning.code === 'adapter-experimental-ui-only');
    assert.match(adapterWarning.message, /Experimental UI-only adapter \(summaryception-ui-only\)/);
    assert.match(adapterWarning.message, /do not enter API keys/);
    const genWarning = record.compatibility.warnings.find((warning) => warning.code === 'generate-interceptor-not-bridged');
    assert.ok(genWarning, 'generate interceptor remains explicitly unbridged');
    trace.installed = { id: record.id, level: record.compatibility.level, adapter, warnings: record.compatibility.warnings.map((warning) => ({ code: warning.code, message: warning.message })) };
    await waitUntil(async () => (await page.locator('.ws-tab[data-id="compat"]').count()) === 1, 6000, 60, 'ST 扩展 topbar tab present');
    const closeDrawer = page.locator('[data-action="plugin-drawer-close"]');
    if (await closeDrawer.isVisible().catch(() => false)) await closeDrawer.click();
    await sleep(220);
  });
  if (failures.length) return;

  let firstState = null;
  await step('4. 进入「ST 扩展」：官方模块与设置面板在真实不透明沙箱加载；模板/适配器/正则桩均由只读 scoped 路由返回且无 Cookie', async () => {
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
    await frame.locator('#extensions_settings2 .sc-settings').waitFor({ state: 'visible', timeout: 20000 });
    await frame.locator('[data-st-adapter-banner="summaryception-ui-only"]').waitFor({ state: 'visible', timeout: 10000 });
    await frame.waitForFunction(() => {
      const adapter = window.__ITA_ST_COMPAT_ADAPTER__;
      const preview = document.getElementById('sc_preview');
      const settings = window.SillyTavern.getContext().extensionSettings.summaryception;
      return !!adapter && adapter.mode === 'experimental-ui-only' && adapter.templateFetched === true && adapter.templateRenders >= 1
        && adapter.bannerMounted === true && adapter.controlsLocked === true
        && !!preview && typeof preview.value === 'string' && preview.value.length > 0 && preview.value.includes('empty')
        && !!settings && settings.enabled === false;
    }, undefined, { timeout: 12000 });
    assert.equal(await page.locator('.v-st-runtime-error').count(), 0, 'no runtime error banner for official Summaryception');
    assert.equal(await page.locator('#sc_enabled').count(), 0, 'official settings exist only inside sandbox');
    assert.equal(await page.locator('#typing_indicator').count(), 0, 'no injected page contents in host');

    for (const [pathname, contentType] of [[TEMPLATE_PATH, 'text/html'], [ADAPTER_PATH, 'text/javascript'], [REGEX_STUB_PATH, 'text/javascript']]) {
      const response = await waitUntil(() => scopedResponses.find((entry) => entry.path === pathname && entry.status === 200), 8000, 60, `scoped response ${pathname}`);
      assert.ok(response.headers['content-type'].startsWith(contentType), `${pathname} content type ${contentType}`);
      assert.equal(response.headers['access-control-allow-origin'], '*', `${pathname} carries compat CORS`);
      assert.equal(response.headers['content-security-policy'], "sandbox allow-scripts; frame-ancestors 'self'", `${pathname} carries compat CSP`);
      assert.ok(String(response.headers['cache-control'] || '').includes('no-store'), `${pathname} is no-store`);
      assert.equal(response.headers['set-cookie'], undefined, `${pathname} sets no cookie`);
      assert.ok(scopedRequests.some((entry) => entry.path === pathname && !Object.prototype.hasOwnProperty.call(entry.headers, 'cookie')), `${pathname} requested without Cookie header`);
      await waitUntil(() => backendLog.some((line) => line.includes(`"GET ${pathname}`) && line.includes(' HTTP/1.1" 200')), 5000, 60, `backend access log ${pathname} 200`);
    }
    assert.equal(scopedResponses.filter((entry) => entry.path === ADAPTER_PATH).length, 1, 'scoped adapter loaded exactly once');
    assert.ok(scopedResponses.filter((entry) => entry.path === REGEX_STUB_PATH).length >= 1, 'regex engine probe resolved to scoped first-party stub');
    assert.equal(scopedRequests.some((entry) => entry.path === '/regex/engine.js' || entry.path === '/scripts/extensions/regex/engine.js'), false, 'official absolute regex probes never hit host paths');
    assert.equal(scopedResponses.some((entry) => entry.path === '/regex/engine.js' || entry.path === '/scripts/extensions/regex/engine.js'), false, 'no failed host regex requests');
    assert.equal(scopedRequests.some((entry) => entry.path.includes('connection-manager/profiles')), false, 'adapter prevented host profile API fallback fetch');
    trace.scopedResponses = scopedResponses.map((entry) => ({ path: entry.path, status: entry.status }));
    const templateResponse = await request(TEMPLATE_PATH);
    assert.equal(templateResponse.status, 200, 'official settings template served read-only');
    const templateHash = sha256(templateResponse.raw);
    assert.equal(templateHash, OFFICIAL_FILE_SHA256['settings.html'], 'served settings.html bytes match pinned official file');
    trace.template = { path: TEMPLATE_PATH, bytes: templateResponse.raw.length, sha256: templateHash };

    firstState = await inspectFrame(frame);
    trace.firstState = firstState;
    assert.equal(firstState.origin, 'null', 'official extension runs in opaque-origin frame');
    assert.equal(firstState.parentError, 'SecurityError', 'official extension cannot read parent.document');
    assert.equal(firstState.adapterProfile, 'summaryception-ui-only', 'bridge metadata carries scoped adapter profile');
    assert.equal(firstState.rootPresent, true, 'official .sc-settings panel mounted');
    assert.ok(firstState.rootText.length > 2000, 'official settings content rendered (not an empty placeholder)');
    assert.equal(firstState.mainHeaderPresent, true, 'official main settings drawer header present');
    assert.ok(firstState.settingsDrawerTitle.includes('Summaryception'), 'drawer title from official settings.html');
    assert.equal(firstState.bannerVisible, true, 'in-frame UI-only warning banner visible');
    for (const phrase of ['experimental-ui-only', '仅加载官方设置面板', '摘要生成', '提示词注入', '模型连接', '记忆持久化', '请勿输入 API 密钥']) assert.ok(firstState.banner.includes(phrase), `banner names limitation: ${phrase}`);
    assert.ok(firstState.controls.total >= 50, `official settings rendered many controls (${firstState.controls.total})`);
    assert.equal(firstState.controls.disabled, firstState.controls.total, 'every control inside official settings is disabled');
    assert.deepEqual(firstState.enabled, { checked: false, disabled: true, ariaDisabled: 'true' }, 'Enable Summaryception forced off, unchecked and disabled');
    assert.equal(firstState.force.disabled, true, 'Force Summarize disabled');
    assert.match(firstState.force.text, /Force Summarize Now/);
    assert.equal(firstState.stop.disabled, true, 'Stop disabled');
    assert.deepEqual(firstState.keyInput, { disabled: true, value: '', type: 'password', ariaDisabled: 'true' }, 'API key input cleared, empty and disabled');
    assert.equal(firstState.sourceDisabled, true, 'connection source disabled');
    assert.equal(firstState.sourceValue, 'default', 'official connection source initialized to default but locked');
    assert.equal(firstState.profileDisabled, true, 'connection profile dropdown disabled');
    assert.match(firstState.profileText, /Unavailable in UI-only adapter/, 'adapter provides non-network profile placeholder');
    assert.ok(typeof firstState.previewValue === 'string' && firstState.previewValue.includes('empty'), 'official updateUI populated preview and interpolation works');
    assert.equal(firstState.notices, 0, 'no toast notices during load');
    assert.equal(firstState.diagnostics.mode, 'experimental-ui-only', 'adapter diagnostics mode');
    assert.equal(firstState.diagnostics.templateFetches, 1, 'adapter prefetched official template once');
    assert.equal(firstState.diagnostics.templateRenders, 1, 'official init rendered template once');
    assert.equal(firstState.diagnostics.bannerMounted, true, 'adapter reports banner mounted');
    assert.equal(firstState.diagnostics.disabledControls, firstState.controls.total, 'adapter reports all controls locked');
    assert.deepEqual(firstState.diagnostics.unsupportedCalls, [], 'normal load triggered no unsupported host API calls');
    assert.ok(firstState.diagnostics.suppressedEvents.includes('generation_started'), 'generation handlers were suppressed at registration');
    for (const eventName of ['message_received', 'chat_id_changed', 'message_deleted', 'generation_started']) assert.ok(firstState.diagnostics.suppressedEvents.includes(eventName), `side-effect event suppressed: ${eventName}`);
    assert.deepEqual(firstState.diagnostics.supportedEvents, ['app_ready'], 'only APP_READY reaches extension listeners');
    assert.deepEqual(firstState.contextFunctions, { renderExtensionTemplateAsync: 'function', handleDropdown: 'function', sendRequest: 'undefined', generateRaw: 'undefined', setExtensionPrompt: 'function', saveSettingsDebounced: 'function' }, 'scoped context: template/profile stub only; no raw model gateway or connection send');
    assert.ok(firstState.settings && firstState.settings.enabled === false, 'official extension settings runtime disabled');
    assert.equal(firstState.settings.openaiKey || '', '', 'no API key retained in runtime settings');
    assert.ok(firstState.settings.verbatimTurns === 10 && firstState.settings.triggerMode === 'contextFull' && firstState.settings.injectionPosition === 'chat_top' && firstState.settings.summarizerUserPromptLength > 100, 'official defaults initialized from extension_settings bridge');
    console.log(`    official Summaryception v6.7.0 loaded · panel ${firstState.rootText.length} chars · controls disabled ${firstState.controls.disabled}/${firstState.controls.total} · key cleared+disabled · banner visible · template sha256=${templateHash.slice(0, 16)}…`);
  });
  if (failures.length) return;

  await step('5. 用户可以打开/收起官方设置抽屉；展开时截图。禁用控件无法触发模型/摘要调用', async () => {
    const header = frame.locator('#extensions_settings2 .sc-settings > .inline-drawer > .inline-drawer-header').first();
    const content = frame.locator('#extensions_settings2 .sc-settings > .inline-drawer > .inline-drawer-content').first();
    assert.equal(await content.isVisible(), true, 'official settings drawer is open by default');
    await header.click();
    await waitUntil(async () => (await frame.evaluate(() => getComputedStyle(document.querySelector('#extensions_settings2 .sc-settings > .inline-drawer > .inline-drawer-content')).display)) === 'none', 4000, 50, 'drawer collapsed by header click');
    let state = await inspectFrame(frame);
    assert.equal(state.mainContentDisplay, 'none', 'settings content hidden after click');
    assert.equal(state.diagnostics.drawerToggles, 1, 'adapter recorded collapse');
    assert.equal(await frame.locator('#sc_enabled').isVisible(), false, 'controls hidden while collapsed');
    await header.click();
    await frame.waitForFunction(() => {
      const drawer = document.querySelector('#extensions_settings2 .sc-settings > .inline-drawer');
      const content = drawer ? drawer.querySelector(':scope > .inline-drawer-content') : null;
      return !!content && getComputedStyle(content).display !== 'none';
    }, undefined, { timeout: 4000 });
    state = await inspectFrame(frame);
    assert.equal(state.diagnostics.drawerToggles, 2, 'adapter recorded reopen');
    assert.equal(await frame.locator('#sc_enabled').isVisible(), true, 'settings controls visible again after open');
    assert.equal(await frame.locator('[data-st-adapter-banner="summaryception-ui-only"]').isVisible(), true, 'warning banner stays visible with open panel');

    // Disabled controls ignore programmatic click(); no official generation code should run.
    await frame.evaluate(() => {
      document.getElementById('sc_force_summarize').click();
      document.getElementById('sc_stop_summarize').click();
      document.getElementById('sc_clear_memory').click();
      document.getElementById('sc_enabled').click();
      document.getElementById('summaryception_openai_key').click();
    });
    await sleep(450);
    const afterClicks = await inspectFrame(frame);
    assert.deepEqual(afterClicks.diagnostics.unsupportedCalls, [], 'clicking disabled functional controls invoked no unsupported API');
    assert.equal(afterClicks.notices, 0, 'clicking disabled controls produced no notices');
    assert.equal(afterClicks.keyInput.value, '', 'key field remains empty');
    assert.equal(afterClicks.enabled.checked, false, 'enabled remains unchecked');
    assert.equal(afterClicks.enabled.disabled, true, 'enabled remains disabled');

    await sleep(260);
    await page.screenshot({ path: screenshotPath, fullPage: false });
    const stat = fs.statSync(screenshotPath);
    trace.screenshot = { path: screenshotPath, bytes: stat.size };
    assert.ok(stat.size > 20000, `official Summaryception panel screenshot exists (${stat.size} bytes)`);
    trace.drawer = { toggledClosed: true, reopened: true, toggles: afterClicks.diagnostics.drawerToggles };
    console.log(`    drawer closed then reopened by real header clicks · disabled Force/Stop/Clear/Enable/key clicks were inert · screenshot ${SCREENSHOT_NAME} (${stat.size} bytes)`);
  });
  if (failures.length) return;

  await step('6. 真实宿主流式/消息事件到达桥，但自动摘要、提示词注入与模型调用均被 UI-only 适配阻断', async () => {
    const profileRequestsBefore = backendLog.filter((line) => line.includes('/api/connection-manager/profiles')).length;
    const proxyRequestsBefore = backendLog.filter((line) => line.includes('/proxy/') || line.includes('/cors/')).length;
    const before = await inspectFrame(frame);
    await beginStreaming(page, 'summaryception-suppressed-probe');
    await sleep(900);
    await finishStreaming(page, 'summaryception-suppressed-probe');
    await sleep(1400);
    const after = await inspectFrame(frame);
    assert.deepEqual(after.diagnostics.unsupportedCalls, before.diagnostics.unsupportedCalls, 'host events caused no setExtensionPrompt/generateRaw attempt');
    assert.equal(after.notices, 0, 'no automatic summarization/error toast appeared');
    assert.equal(after.previewValue, before.previewValue, 'memory/injection preview unchanged');
    assert.equal(after.settings.enabled, false, 'master processing remains forced off');
    assert.equal(after.controls.disabled, after.controls.total, 'all controls remain locked after host events');
    assert.equal(after.diagnostics.suppressedEvents.filter((name) => name === 'message_received').length, 1, 'official MESSAGE_RECEIVED registration was suppressed');
    assert.equal(after.diagnostics.suppressedEvents.filter((name) => name === 'generation_started').length >= 2, true, 'official GENERATION_STARTED registrations were suppressed');
    assert.equal(backendLog.filter((line) => line.includes('/api/connection-manager/profiles')).length, profileRequestsBefore, 'no host profile API request');
    assert.equal(backendLog.filter((line) => line.includes('/proxy/') || line.includes('/cors/')).length, proxyRequestsBefore, 'no raw proxy request');
    assert.equal(scopedRequests.some((entry) => entry.headers && Object.prototype.hasOwnProperty.call(entry.headers, 'cookie')), false, 'no scoped template/adapter/stub request carried a Cookie header');
    const saved = await api(`/api/st-compat/extensions/${EXT_ID}/settings`);
    assert.equal(Object.prototype.hasOwnProperty.call(saved.settings.summaryception || {}, 'openaiKey') && !!saved.settings.summaryception.openaiKey, false, 'no API key persisted to backend settings');
    trace.hostEvents = { suppressedRegistrations: after.diagnostics.suppressedEvents, unsupportedCalls: after.diagnostics.unsupportedCalls, notices: after.notices };
    console.log(`    synthetic host streaming/message events delivered while compat mounted · suppressed registrations=${after.diagnostics.suppressedEvents.length} · unsupportedCalls=[] · notices=0 · no profile/proxy/model traffic`);
  });
  if (failures.length) return;

  await step('7. 直接调用缺失能力时清晰失败：setExtensionPrompt 明确报 UI-only 不支持；无 generateRaw / ConnectionManager.sendRequest', async () => {
    const failClear = await frame.evaluate(() => {
      const ctx = window.SillyTavern.getContext();
      const result = {};
      try { ctx.setExtensionPrompt('summaryception', 'should not enter any prompt'); result.prompt = 'no-error'; } catch (error) { result.prompt = error.message; }
      result.generateRaw = typeof ctx.generateRaw;
      result.sendRequest = typeof ctx.ConnectionManagerRequestService.sendRequest;
      result.hasGetRequestHeaders = typeof ctx.getRequestHeaders;
      result.headers = ctx.getRequestHeaders ? ctx.getRequestHeaders() : null;
      return result;
    });
    assert.match(failClear.prompt, /^Summaryception UI-only adapter: .*not supported\.$/, 'prompt injection fails with explicit UI-only message');
    assert.equal(failClear.generateRaw, 'undefined', 'no host generateRaw model gateway exposed');
    assert.equal(failClear.sendRequest, 'undefined', 'no connection manager sendRequest exposed');
    assert.equal(failClear.headers && Object.keys(failClear.headers).length, 1, 'bridge request headers contain only Content-Type, no credentials or CSRF tokens');
    assert.equal(failClear.headers['Content-Type'], 'application/json', 'only Content-Type header exists');
    const diag = await frame.evaluate(() => JSON.parse(JSON.stringify(window.__ITA_ST_COMPAT_ADAPTER__)));
    assert.ok(diag.unsupportedCalls.includes('setExtensionPrompt'), 'adapter recorded explicit unsupported call');
    assert.equal(await page.locator('.v-st-runtime-error').count(), 0, 'caught fail-clear probe did not surface as uncaught runtime error');
    trace.failClear = { prompt: failClear.prompt, generateRaw: failClear.generateRaw, sendRequest: failClear.sendRequest, headers: failClear.headers };
    console.log(`    setExtensionPrompt -> "${failClear.prompt.slice(0, 78)}…" · generateRaw=${failClear.generateRaw} · ConnectionManager.sendRequest=${failClear.sendRequest} · headers=${JSON.stringify(failClear.headers)}`);
  });
  if (failures.length) return;

  await step('8. 刷新宿主并重进：适配器仍只加载 UI，控件全部锁定、密钥为空、无自动处理；官方代码未写入仓库', async () => {
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__itavern?.app?.loaded === true, undefined, { timeout: 18000 });
    await waitUntil(() => page.evaluate((id) => window.__itavern.plugins?.stLoaded === true && window.__itavern.plugins?.stItems?.some((item) => item.id === id && item.enabled), EXT_ID), 12000, 70, 'host store rehydrates official Summaryception');
    await page.evaluate(() => { if (window.__itavern?.chat) window.__itavern.chat.fullscreen = false; });
    await page.waitForFunction(() => { const el = document.querySelector('.ws-tab[data-id="compat"]'); return el && getComputedStyle(el).display !== 'none'; });
    assert.equal(await page.locator('#sc_enabled').count(), 0, 'after reload official settings absent from host DOM');
    await page.locator('.ws-tab[data-id="compat"]').click();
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
    await frame.locator('#extensions_settings2 .sc-settings').waitFor({ state: 'visible', timeout: 20000 });
    await frame.waitForFunction(() => {
      const adapter = window.__ITA_ST_COMPAT_ADAPTER__;
      const preview = document.getElementById('sc_preview');
      return !!adapter && adapter.bannerMounted === true && adapter.controlsLocked === true
        && !!preview && typeof preview.value === 'string' && preview.value.includes('empty');
    }, undefined, { timeout: 12000 });
    const reloaded = await inspectFrame(frame);
    trace.reloaded = { nonce: secondNonce, origin: reloaded.origin, controls: reloaded.controls, enabled: reloaded.enabled, keyInput: reloaded.keyInput, previewValue: reloaded.previewValue, bannerVisible: reloaded.bannerVisible, diagnostics: reloaded.diagnostics };
    assert.equal(reloaded.origin, 'null', 'reloaded official extension remains opaque-origin');
    assert.equal(reloaded.parentError, 'SecurityError', 'reloaded official extension cannot read parent');
    assert.equal(reloaded.adapterProfile, 'summaryception-ui-only', 'reloaded bridge still reports adapter profile');
    assert.equal(reloaded.bannerVisible, true, 'reloaded warning banner visible');
    assert.equal(reloaded.controls.disabled, reloaded.controls.total, 'reloaded controls all disabled');
    assert.equal(reloaded.enabled.checked, false, 'reloaded Enabled checkbox forced false');
    assert.deepEqual(reloaded.keyInput, { disabled: true, value: '', type: 'password', ariaDisabled: 'true' }, 'reloaded API key field still empty and disabled');
    assert.ok(typeof reloaded.previewValue === 'string' && reloaded.previewValue.includes('empty'), 'reloaded official updateUI populated preview');
    assert.deepEqual(reloaded.diagnostics.unsupportedCalls, [], 'reloaded normal load used no unsupported APIs');
    assert.equal(await page.locator('.v-st-runtime-error').count(), 0, 'no runtime error after reload');
    console.log(`    reloaded adapter active · controls disabled ${reloaded.controls.disabled}/${reloaded.controls.total} · key empty/disabled · banner visible · nonce rotated ${firstNonce.slice(0, 8)}… -> ${secondNonce.slice(0, 8)}…`);
  });
  if (failures.length) return;

  await step('9. 收尾：仅本地夹具 GitHub 调用 2 次；零页面错误、零控制台错误（正则引擎缺失仅为 warning）；截图存在；官方文件已清理', async () => {
    const calls = readGitHubCalls();
    trace.githubCalls = calls;
    assert.equal(calls.length, 2, 'exactly two in-process fixture GitHub calls: resolve + download');
    assert.deepEqual(calls.map((call) => call.op), ['resolve', 'download'], 'fixture GitHub call order');
    assert.equal(calls[1].commit, COMMIT, 'fixture download pinned to official commit');
    assert.ok(backendLog.some((line) => line.includes(`"GET ${ADAPTER_PATH}`) && line.includes(' HTTP/1.1" 200')), 'backend access log has scoped adapter 200');
    assert.equal(backendLog.some((line) => line.includes('"GET /regex/engine.js ')), false, 'host regex path never requested');
    assert.equal(backendLog.some((line) => line.includes('"GET /scripts/extensions/regex/engine.js ')), false, 'host ST regex path never requested');
    trace.console = { pageErrors: pageErrors.length, consoleErrors: consoleErrors.length, consoleWarnings: consoleWarnings.filter((text) => text.includes('Summaryception') || text.includes('Regex engine')) };
    assert.ok(trace.console.consoleWarnings.some((text) => text.includes('Regex engine not found')), 'regex absence is handled by the official warning path, not a console error');
    assert.deepEqual(pageErrors, [], 'no uncaught page errors');
    assert.deepEqual(consoleErrors, [], 'no console errors');
    assert.equal(fs.existsSync(screenshotPath), true, 'screenshot artifact exists');
    assert.ok(fs.statSync(screenshotPath).size > 20000, 'screenshot has content');
    trace.scopedResponseSummary = { template: sha256((await request(TEMPLATE_PATH)).raw), adapterResponses: scopedResponses.filter((entry) => entry.path === ADAPTER_PATH).map((entry) => entry.status), regexStubResponses: scopedResponses.filter((entry) => entry.path === REGEX_STUB_PATH).map((entry) => entry.status) };
    console.log(`    browser=${trace.browserVersion} · app=${trace.appVersion} · official=${OWNER}/${REPO}@${COMMIT.slice(0, 10)} v${VERSION} · pageErrors=0 · consoleErrors=0 · warnings=${JSON.stringify(trace.console.consoleWarnings)}`);
    console.log(`    official code lived only in the temp directory; workspace repo contains no upstream Summaryception bytes. Screenshot: ${SCREENSHOT_NAME}`);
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
  for (const line of backendLog.slice(-30)) console.error(`  ${line}`);
  console.error('--- end backend log ---');
}
const passed = results.filter((item) => item.ok).length;
console.log(`\nST compat OFFICIAL Summaryception UI-only Edge E2E: ${passed}/${results.length} steps passed, ${failures.length} failure(s)`);
if (failures.length) {
  for (const failure of failures) console.error(`  failure: ${failure.split('\n')[0]}`);
  process.exitCode = 1;
} else if (passed > 0) {
  console.log(`  screenshot: ${screenshotPath}`);
  console.log(`  official upstream pinned at ${OWNER}/${REPO}@${COMMIT} v${VERSION}; downloaded to temp only, no browser mocks, no official bytes committed`);
  console.log('  support tier: experimental-ui-only (settings panel only; summarization/injection/model/regex/memory disabled)');
}
