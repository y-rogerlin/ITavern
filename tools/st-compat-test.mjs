#!/usr/bin/env node
/**
 * ST compatibility Edge E2E.
 *
 * Real temp backend (backend.main.create_server) + real dist + real headless Edge. GitHub is
 * replaced in-process by tools/st-compat-fixture-server.py Fakes: only loopback traffic exists.
 * Covers: link install with ref -> pinned commit -> auto-enabled ready card -> ST 扩展 tab ->
 * sandboxed opaque-origin iframe -> bridged context/settings persistence across host reload ->
 * blocked static import stays disabled/409 -> two-step uninstall removes card and tab.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EDGE = [process.env.BROWSER_PATH, 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].filter(Boolean).find((p) => fs.existsSync(p));
const PYTHON = process.env.PYTHON || 'python';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const READY_URL = 'https://github.com/itavern-demo/ready-extension';
const BLOCKED_URL = 'https://github.com/itavern-demo/blocked-extension';
const READY_ID = 'st-itavern-demo-ready-extension';
const BLOCKED_ID = 'st-itavern-demo-blocked-extension';
const READY_COMMIT = '1a2b3c4' + 'd'.repeat(33);
const BLOCKED_COMMIT = '9f8e7d6' + 'c'.repeat(33);
const REF = 'main';
const SCREENSHOT_NAME = 'v2.1-st-compat.png';
const FRAME_PATH = `/st-extensions/${READY_ID}/__compat__/frame.html`;

const results = [];
const failures = [];
const observations = [];
const trace = {};
const backendLog = [];
let backend = null;
let backendExit = null;
let browser = null;
let tempDir = '';
let base = '';
let callLog = '';
let screenshotPath = '';

function note(text) {
  observations.push(text);
  console.log(`  [note] ${text}`);
}

async function step(name, fn) {
  const startedAt = Date.now();
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  [PASS] ${name} (${Date.now() - startedAt}ms)`);
  } catch (err) {
    results.push({ name, ok: false });
    failures.push(`${name}: ${err?.message || err}`);
    console.log(`  [FAIL] ${name} (${Date.now() - startedAt}ms)\n    ${String(err?.stack || err).split('\n').slice(0, 10).join('\n    ')}`);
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
  return { status: res.status, ok: res.ok, data, text };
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
      console.log(`  [cleanup] temp dir removed: ${tempDir}`);
    } catch (err) { errors.push(`temp: ${err?.message || err}`); }
  }
  if (errors.length) {
    failures.push(`cleanup: ${errors.join('; ')}`);
    console.log(`  [FAIL] cleanup: ${errors.join('; ')}`);
  } else {
    console.log('  [cleanup] Edge closed, fixture backend stopped, temp dir removed');
  }
}

async function readFrameState(frame) {
  return frame.evaluate(() => {
    const panel = document.querySelector('#demo-panel');
    const hostContext = window.SillyTavern.getContext();
    const panelStyle = getComputedStyle(panel);
    const scaffold = document.querySelector('#st-compat-header .st-compat-title');
    return {
      framePath: location.pathname,
      frameSearch: location.search,
      origin: window.origin,
      locationOrigin: location.origin,
      title: document.title,
      scaffoldTitle: scaffold ? scaffold.textContent : null,
      name1: hostContext.name1,
      name2: hostContext.name2,
      chatLength: Array.isArray(hostContext.chat) ? hostContext.chat.length : null,
      characters: (hostContext.characters || []).map((character) => ({ id: character.id, name: character.name })),
      hasEventSource: !!(hostContext.eventSource && typeof hostContext.eventSource.on === 'function'),
      hasEventTypes: !!(hostContext.event_types && typeof hostContext.event_types === 'object'),
      appReadyType: hostContext.event_types ? hostContext.event_types.APP_READY : null,
      chatChangedType: hostContext.event_types ? hostContext.event_types.CHAT_CHANGED : null,
      settings: hostContext.extensionSettings ? hostContext.extensionSettings['compat-demo'] : null,
      demoEvent: window.__demoEvent || null,
      text: {
        title: panel.querySelector('#demo-title').textContent,
        count: panel.querySelector('#demo-count').textContent,
        nick: panel.querySelector('#demo-nick').textContent,
        context: panel.querySelector('#demo-context').textContent,
        event: panel.querySelector('#demo-event').textContent,
        storage: panel.querySelector('#demo-storage').textContent,
        parent: panel.querySelector('#demo-parent').textContent,
        origin: panel.querySelector('#demo-origin').textContent,
        footer: panel.querySelector('#demo-footer').textContent,
      },
      attrs: {
        parentBlocked: panel.getAttribute('data-parent-blocked'),
        storageProbe: panel.dataset.storageProbe || null,
        parentProbe: panel.dataset.parentProbe || null,
        originProbe: panel.dataset.originProbe || null,
        cssHostLinked: panel.dataset.cssHostLinked || null,
        cssHostApplied: panel.dataset.cssHostApplied || null,
        cssSelfLoaded: panel.dataset.cssSelfLoaded || null,
      },
      css: {
        probe: panelStyle.getPropertyValue('--demo-css').trim(),
        display: panelStyle.display,
        backgroundColor: panelStyle.backgroundColor,
        borderRadius: panelStyle.borderRadius,
        gridDisplay: getComputedStyle(panel.querySelector('.demo-grid')).display,
        buttonShadow: getComputedStyle(panel.querySelector('#demo-inc')).boxShadow,
      },
    };
  });
}

function assertIsolation(state, label) {
  assert.equal(state.text.storage, 'localStorage-accessible', `${label}: extension accepts set/remove on the bounded in-memory Storage fallback`);
  assert.equal(state.attrs.storageProbe, 'localStorage-accessible', `${label}: storage probe marker`);
  assert.equal(state.text.parent, 'parent-blocked', `${label}: extension reports parent.document blocked`);
  assert.equal(state.attrs.parentProbe, 'parent-blocked', `${label}: parent probe marker`);
  assert.equal(state.attrs.parentBlocked, 'SecurityError', `${label}: [data-parent-blocked] records the SecurityError`);
  assert.equal(state.text.origin, 'null', `${label}: rendered origin is opaque`);
  assert.equal(state.attrs.originProbe, 'null', `${label}: origin probe marker`);
}

function assertSandboxedCss(state, label) {
  assert.equal(state.css.probe, 'loaded', `${label}: declared style.css rules applied inside frame`);
  assert.equal(state.css.display, 'flex', `${label}: #demo-panel styled as flex column`);
  assert.equal(state.css.backgroundColor, 'rgb(17, 24, 39)', `${label}: panel background from style.css`);
  assert.equal(state.css.borderRadius, '20px', `${label}: panel radius from style.css`);
  assert.equal(state.css.gridDisplay, 'grid', `${label}: tile grid from style.css`);
  assert.notEqual(state.css.buttonShadow, 'none', `${label}: button shadow from style.css`);
}

function reportCssDelivery(state) {
  const hostApplied = state.attrs.cssHostApplied === 'yes';
  const hostLinked = state.attrs.cssHostLinked === 'yes';
  const cssSource = (hostApplied || hostLinked) ? 'host-manifest-auto' : 'extension-self-loaded';
  trace.css = { source: cssSource, hostLinked, hostApplied, selfLoaded: state.attrs.cssSelfLoaded };
  if (cssSource !== 'host-manifest-auto') {
    note(`product gap: manifest.css (style.css) is not applied by the compat host; the fixture extension had to append its own <link> inside the frame (hostLinked=${state.attrs.cssHostLinked}, hostApplied=${state.attrs.cssHostApplied}, selfLoaded=${state.attrs.cssSelfLoaded}).`);
  }
}

async function run() {
  console.log('\nITavern ST compatibility - real Edge E2E (temp backend, fake GitHub client, actual dist)');
  if (!EDGE) throw new Error('No Edge/Chromium executable found. Set BROWSER_PATH to a Chromium-based browser.');
  const shots = path.join(ROOT, 'screenshots');
  fs.mkdirSync(shots, { recursive: true });
  screenshotPath = path.join(shots, SCREENSHOT_NAME);
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lin-tavern-st-compat-'));
  const dataDir = path.join(tempDir, 'data');
  const packageDir = path.join(tempDir, 'plugin-packages');
  fs.mkdirSync(packageDir, { recursive: true });
  callLog = path.join(tempDir, 'github-calls.jsonl');
  trace.tempDir = tempDir;

  const port = await freePort();
  base = `http://127.0.0.1:${port}/`;
  backend = spawn(PYTHON, ['-u', path.join(ROOT, 'tools', 'st-compat-fixture-server.py'), '--port', String(port), '--data-dir', dataDir, '--site-dir', path.join(ROOT, 'dist'), '--package-dir', packageDir, '--call-log', callLog], {
    cwd: ROOT,
    env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  const capture = (chunk) => {
    for (const line of String(chunk).split(/\r?\n/)) {
      if (line.trim()) backendLog.push(line);
      if (backendLog.length > 160) backendLog.shift();
    }
  };
  backend.stdout?.on('data', capture);
  backend.stderr?.on('data', capture);
  backend.on('exit', (code, signal) => { backendExit = { code, signal }; });

  let page = null;
  let context = null;
  let character = null;
  const settingsSaves = [];
  const pageErrors = [];
  const consoleErrors = [];

  await step('1. 临时后端健康、鉴权关闭、数据库位于临时目录；经 API 种入真实角色；ST 区初始为空', async () => {
    await waitUntil(async () => {
      if (backendExit) throw new Error(`fixture backend exited early: ${JSON.stringify(backendExit)} | ${backendLog.slice(-8).join(' | ')}`);
      const res = await fetch(`${base}api/health`).catch(() => null);
      if (!res || !res.ok) return false;
      const health = await res.json();
      if (health.ok) trace.health = health;
      return health.ok === true;
    }, 20000, 120, 'fixture backend health');
    assert.equal(trace.health.auth, 'disabled', 'temp backend runs with auth disabled');
    assert.ok(trace.health.db.toLowerCase().startsWith(dataDir.toLowerCase()), `database must live under temp data dir, got ${trace.health.db}`);
    assert.ok(backendLog.some((line) => line.includes('"fixture": "st-compat"') && line.includes('"client": "FixtureGitHubClient"')), 'create_server instantiated STCompatManager with the in-process fake GitHub client');

    character = await api('/api/characters', { method: 'POST', body: JSON.stringify({ name: '测试角色' }) });
    assert.equal(character.name, '测试角色', 'character created via real normalized API');
    assert.ok(typeof character.id === 'string' && character.id.length > 0, 'character has a backend id');
    trace.character = { id: character.id, name: character.name };
    const boot = await api('/api/bootstrap');
    assert.ok(boot.characters.some((item) => item.id === character.id && item.name === '测试角色'), 'bootstrap exposes the seeded character to the host store');
    trace.bootCharacterNames = boot.characters.map((item) => item.name);
    assert.ok(trace.bootCharacterNames.length >= 1 && trace.bootCharacterNames.includes('测试角色'), 'at least the seeded character exists before any compat code runs');

    const state = await api('/api/st-compat/extensions');
    assert.deepEqual(state.items, [], 'fresh temp backend has no ST compat extensions');
    assert.equal(state.runtime.mode, 'sandboxed-compat', 'backend reports sandboxed compat runtime');
    trace.initial = { characters: trace.bootCharacterNames.length, stItems: state.items.length };
    assert.deepEqual(readGitHubCalls(), [], 'no GitHub client calls before any install');
  });
  if (failures.length) return;

  await step('2. 真实 Edge 打开实际 dist：进入「插件」，ST 兼容区为空且没有「ST 扩展」顶栏页签', async () => {
    browser = await chromium.launch({ executablePath: EDGE, headless: true, args: ['--disable-gpu'] });
    context = await browser.newContext({ viewport: { width: 1600, height: 1040 }, deviceScaleFactor: 1 });
    page = await context.newPage();
    page.setDefaultTimeout(14000);
    page.on('console', (message) => { if (message.type() === 'error') consoleErrors.push(message.text()); });
    page.on('pageerror', (error) => pageErrors.push(String(error.stack || error)));
    page.on('response', (response) => {
      try {
        const url = new URL(response.url());
        if (url.pathname === `/api/st-compat/extensions/${READY_ID}/settings` && response.request().method() === 'PUT') settingsSaves.push({ status: response.status(), at: Date.now() });
      } catch { /* ignore non-URL responses */ }
    });
    trace.browserVersion = await browser.version();
    await page.goto(base, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__itavern?.app?.loaded === true, undefined, { timeout: 18000 });
    trace.appVersion = await page.evaluate(() => window.__itavern.app.version);
    await page.evaluate(() => { if (window.__itavern?.chat) window.__itavern.chat.fullscreen = false; });
    const pluginsTab = page.locator('.ws-tab[data-id="plugins"]');
    await pluginsTab.waitFor({ state: 'visible' });
    assert.ok((await pluginsTab.innerText()).includes('插件'), 'topbar has the 插件 tab');
    await pluginsTab.click();
    await page.waitForFunction(() => window.__itavern.app.view === 'plugins', undefined, { timeout: 8000 });
    await page.waitForFunction(() => window.__itavern?.plugins?.stLoaded === true, undefined, { timeout: 10000 });
    await page.locator('[data-plugin-panel="installed"]').click();
    assert.equal(await page.locator('[data-testid="st-installed-empty"]').isVisible(), true, 'ST compatibility installed panel shows its empty state');
    await page.locator('[data-plugin-panel="install"]').click(); await page.locator('[data-st-url]').waitFor({ state: 'visible' });
    assert.equal(await page.locator('.v-st-card').count(), 0, 'no ST cards initially');
    assert.equal(await page.locator('.ws-tab[data-id="compat"]').count(), 0, 'no ST 扩展 topbar tab without an enabled extension');
    assert.equal(await page.locator('iframe[data-st-frame]').count(), 0, 'no compat iframe on the plugins view');
    const hostStore = await page.evaluate(() => ({ chars: window.__itavern.catalog.characters.map((item) => item.name), selected: window.__itavern.catalog.selectedCharacter?.name || '', st: window.__itavern.plugins.stItems.length }));
    assert.ok(hostStore.chars.includes('测试角色'), 'host catalog hydrated the seeded character');
    assert.equal(hostStore.st, 0, 'host ST store empty');
    trace.initial.hostSelectedCharacter = hostStore.selected;
  });
  if (failures.length) return;

  await step('3. 从插件页粘贴仓库链接 + ref=main 安装：卡片自动启用、前置检查通过、版本/作者/固定提交正确，顶栏出现「ST 扩展」', async () => {
    const urlInput = page.locator('[data-st-url]');
    const refInput = page.locator('[data-st-ref]');
    await urlInput.fill(READY_URL);
    await refInput.fill(REF);
    assert.equal(await urlInput.inputValue(), READY_URL, 'link typed into real install form');
    assert.equal(await refInput.inputValue(), REF, 'ref typed into real install form');
    await page.locator('[data-action="st-install-link"]').click();
    const card = page.locator(`.v-st-card[data-st-id="${READY_ID}"]`);
    await card.waitFor({ state: 'visible', timeout: 15000 });
    assert.equal(await card.getAttribute('data-st-status'), 'enabled', 'ready extension card is enabled automatically after install');
    assert.equal(await card.getAttribute('data-st-level'), 'ready', 'ready extension card reports level ready');
    assert.ok((await card.getAttribute('class')).includes('is-enabled'), 'card has is-enabled styling');
    assert.ok((await card.locator('h3').innerText()).includes('灯塔便签'), 'display_name from manifest shown');
    const headerText = await card.locator('.v-pl-title-row').innerText();
    assert.ok(headerText.includes('灯塔便签') && headerText.includes(READY_ID), 'card header has display name and derived id');
    assert.ok(headerText.includes('已启用'), 'state chip says 已启用');
    const compatBadge = card.locator('.v-st-compat');
    assert.equal(await compatBadge.getAttribute('data-st-compat'), 'ready', 'compat badge reports ready');
    assert.ok((await compatBadge.innerText()).includes('前置检查通过'), 'compat badge says 前置检查通过');
    const byline = await card.locator('.v-st-byline').innerText();
    assert.ok(byline.includes('版本 v1.2.0'), 'manifest version shown');
    assert.ok(byline.includes('作者 ITavern Test'), 'manifest author shown');
    assert.ok(byline.includes('3 个文件'), 'three manifest fixture files installed');
    assert.equal((await card.locator('[data-st-source]').innerText()).trim(), READY_URL, 'card shows the canonical source repository');
    assert.equal((await card.locator('[data-st-commit]').innerText()).trim(), READY_COMMIT.slice(0, 10), 'card shows pinned short commit');
    assert.ok((await card.locator('.v-pl-meta').innerText()).includes(REF), 'card records requested ref main');
    const entriesText = await card.locator('.v-st-entries').innerText();
    assert.ok(entriesText.includes('index.js') && entriesText.includes('style.css') && entriesText.includes('JS 入口') && entriesText.includes('CSS 入口'), 'card lists JS and CSS entries');
    assert.equal(await card.locator('[data-action="st-disable"]').count(), 1, 'enabled card offers 停用');
    assert.equal(await card.locator('[data-action="st-enable"]').count(), 0, 'enabled card has no 启用 button');
    // A successful install switches to the installed panel; returning verifies the separate install form reset itself.
    await page.locator('[data-plugin-panel="install"]').click();
    assert.equal(await page.locator('[data-st-url]').inputValue(), '', 'install form clears the URL after success');
    assert.equal(await page.locator('[data-st-ref]').inputValue(), '', 'install form clears the ref after success');
    await page.locator('[data-plugin-panel="installed"]').click();
    await card.waitFor({ state: 'visible' });
    assert.equal(await page.locator('[data-testid="st-installed-empty"]').count(), 0, 'empty state replaced by installed list');

    await finishInstallAssertions(card);
  });
  if (failures.length) return;

  async function finishInstallAssertions(card) {
    const compatTab = page.locator('.ws-tab[data-id="compat"]');
    await compatTab.waitFor({ state: 'visible', timeout: 8000 });
    assert.ok((await compatTab.innerText()).includes('ST 扩展'), 'topbar now offers the ST 扩展 workspace');
    assert.equal(await page.locator('.ws-tab[data-id="compat"]').count(), 1, 'exactly one ST 扩展 tab');
    const state = await api('/api/st-compat/extensions');
    const record = state.items.find((item) => item.id === READY_ID);
    assert.ok(record, 'backend state lists the installed ready extension');
    assert.equal(record.enabled, true, 'backend says enabled');
    assert.equal(record.name, '灯塔便签', 'backend record carries display_name');
    assert.equal(record.version, '1.2.0', 'backend record carries version');
    assert.equal(record.author, 'ITavern Test', 'backend record carries author');
    assert.equal(record.source.url, READY_URL, 'backend canonical source URL');
    assert.equal(record.source.commit, READY_COMMIT, 'backend pins the resolved full commit');
    assert.equal(record.source.requestedRef, REF, 'backend records the requested ref');
    assert.equal(record.source.owner, 'itavern-demo', 'source owner');
    assert.equal(record.source.repo, 'ready-extension', 'source repo');
    assert.equal(record.compatibility.level, 'ready', 'backend compatibility ready');
    assert.deepEqual(record.compatibility.issues, [], 'no blocking issues');
    assert.deepEqual(record.manifest.js, 'index.js', 'normalized JS entry');
    assert.equal(record.manifest.css, 'style.css', 'normalized CSS entry');
    assert.equal(record.fileCount, 3, 'three files recorded');
    assert.equal(record.enabled, true, 'backend persists auto-enable');
    assert.ok(!(await card.innerText()).includes('需要适配'), 'ready card does not show blocked wording');
    trace.ready = { id: record.id, name: record.name, version: record.version, commit: record.source.commit, requestedRef: record.source.requestedRef, enabled: record.enabled, level: record.compatibility.level, files: record.fileCount };
    console.log(`    card ${READY_ID} · 灯塔便签 v${record.version} · commit ${record.source.commit.slice(0, 10)} · requestedRef=${record.source.requestedRef} · enabled=${record.enabled}`);
  }

  let compatFrame = null;
  let firstState = null;
  let firstNonce = '';
  let expectedContext = '';
  await step('4. 进入「ST 扩展」：iframe sandbox 严格为 allow-scripts（无 allow-same-origin），扩展渲染真实上下文与隔离探针', async () => {
    const compatTab = page.locator('.ws-tab[data-id="compat"]');
    await page.evaluate(() => { if (window.__itavern?.chat) window.__itavern.chat.fullscreen = false; });
    if (await page.locator('[data-action="plugin-drawer-close"]').isVisible().catch(() => false)) await page.locator('[data-action="plugin-drawer-close"]').click();
    await compatTab.click();
    await page.waitForFunction(() => window.__itavern.app.view === 'compat', undefined, { timeout: 8000 });
    await page.locator('[data-st-workspace]').waitFor({ state: 'visible' });
    const iframe = page.locator(`iframe[data-st-frame="${READY_ID}"]`);
    await iframe.waitFor({ state: 'visible', timeout: 10000 });
    const sandbox = await iframe.getAttribute('sandbox');
    assert.equal(sandbox, 'allow-scripts', 'frame sandbox attribute is exactly allow-scripts');
    assert.deepEqual(sandbox.split(/\s+/).filter(Boolean), ['allow-scripts'], 'sandbox token list contains only allow-scripts');
    assert.equal(sandbox.includes('allow-same-origin'), false, 'frame lacks allow-same-origin');
    assert.ok((await iframe.getAttribute('title')).includes('灯塔便签'), 'frame title uses manifest display name');
    const src = await iframe.getAttribute('src');
    const frameUrl = new URL(src, base);
    assert.equal(frameUrl.origin, new URL(base).origin, 'compat frame is served by the local temp host');
    assert.equal(frameUrl.pathname, FRAME_PATH, 'iframe loads the compat frame.html document');
    assert.equal(frameUrl.searchParams.get('v'), READY_COMMIT.slice(0, 10), 'frame asset URL is versioned by pinned short commit');
    firstNonce = frameUrl.searchParams.get('nonce') || '';
    assert.match(firstNonce, /^[0-9a-f]{48}$/, 'frame URL carries a 48-hex per-mount nonce');
    assert.equal((await page.locator('.v-st-tab[data-st-tab]').count()), 1, 'workspace lists exactly one enabled ST extension tab');
    assert.ok((await page.locator(`.v-st-tab[data-st-tab="${READY_ID}"]`).innerText()).includes('灯塔便签'), 'workspace tab uses display name');

    compatFrame = await waitUntil(() => page.frames().find((frame) => {
      try { return frame !== page.mainFrame() && new URL(frame.url()).pathname === FRAME_PATH; } catch { return false; }
    }), 10000, 60, 'compat iframe execution context');
    await compatFrame.locator('#demo-panel').waitFor({ state: 'visible', timeout: 12000 });
    await compatFrame.waitForFunction(() => window.__demoReady === true, undefined, { timeout: 10000 });
    await compatFrame.waitForFunction(() => {
      const panel = document.querySelector('#demo-panel');
      return !!panel && getComputedStyle(panel).getPropertyValue('--demo-css').trim() === 'loaded';
    }, undefined, { timeout: 10000 });

    assert.equal(await page.locator('.v-st-runtime-error').count(), 0, 'workspace shows no runtime error banner');
    assert.equal(await page.locator('.v-st-empty').count(), 0, 'workspace is not empty');
    assert.equal(await page.locator('#demo-panel').count(), 0, 'extension DOM exists only inside the sandbox frame, never in the host document');
    assert.equal(await page.evaluate(() => document.querySelector('#demo-panel') === null), true, 'host document has no extension panel');
    assert.match(compatFrame.url(), /^http:\/\/127\.0\.0\.1:\d+\/st-extensions\//, 'frame is loaded from local temp server');

    firstState = await readFrameState(compatFrame);
    trace.firstRun = firstState;
    assert.equal(firstState.framePath, FRAME_PATH, 'frame location path');
    assert.equal(firstState.frameSearch, frameUrl.search, 'frame query nonce/version matches iframe src');
    assert.equal(firstState.title, '灯塔便签', 'frame document title comes from manifest display_name');
    assert.equal(firstState.scaffoldTitle, '灯塔便签', 'compat scaffold header shows display name');
    assert.equal(firstState.origin, 'null', 'browser reports opaque origin for the sandboxed frame');
    assert.ok(firstState.locationOrigin === 'null' || firstState.locationOrigin === new URL(base).origin, 'location.origin is either opaque null or the serving URL (Edge reports the URL; it grants no authority)');
    assert.equal(firstState.hasEventSource, true, 'SillyTavern.getContext().eventSource exposes on()');
    assert.equal(firstState.hasEventTypes, true, 'SillyTavern.getContext().event_types present');
    assert.equal(firstState.appReadyType, 'app_ready', 'event_types.APP_READY is bridged');
    assert.equal(firstState.chatChangedType, 'chat_id_changed', 'event_types.CHAT_CHANGED is bridged');

    const names = firstState.characters.map((item) => item.name);
    assert.ok(firstState.characters.length >= 1, 'bridged context.characters contains at least the seeded character');
    assert.deepEqual(names, trace.bootCharacterNames, 'bridged character names equal the seeded host catalog snapshot');
    assert.ok(names.includes('测试角色'), 'seeded character 测试角色 reaches the extension through the bridge');
    assert.equal(firstState.name1, '你', 'bridged context.name1 is the host user name');
    assert.equal(firstState.name2, '测试角色', 'bridged context.name2 resolves to the seeded character');
    assert.equal(typeof firstState.chatLength, 'number', 'bridged context.chat is an array');
    expectedContext = `${firstState.name1} / ${firstState.chatLength} 条 / ${firstState.characters.length} 个角色`;
    assert.equal(firstState.text.context, expectedContext, 'extension rendered the normalized context snapshot');
    assert.ok(firstState.text.context.includes('你 /') && firstState.text.context.endsWith(`/ ${firstState.characters.length} 个角色`), 'rendered context shows the user and real character count');
    assert.equal(firstState.text.title, '灯塔便签', 'extension UI title rendered');
    assert.equal(firstState.text.count, '0', 'initial count is 0 from default settings');
    assert.equal(firstState.text.nick, '记录人：旅人', 'default nick rendered');
    assert.deepEqual(firstState.settings, { count: 0, nick: '旅人' }, 'bridge initialized extensionSettings[compat-demo] defaults');
    assertIsolation(firstState, 'first run');
    assertSandboxedCss(firstState, 'first run');
    reportCssDelivery(firstState);

    const actualEvent = await compatFrame.evaluate(() => window.__demoEvent || 'waited');
    assert.equal(firstState.text.event, actualEvent === 'app_ready' ? 'app_ready' : 'waited', 'extension event listener ran without throwing and rendered event state');
    if (actualEvent !== 'app_ready') note("compat limitation: event_types.APP_READY is exposed but the host never dispatches it, so the fixture's APP_READY listener stays at 'waited' (rendering does not depend on it).");

    const browserProbe = await compatFrame.evaluate(() => {
      let storageError = '';
      let parentError = '';
      let roundtrip = null;
      let sessionRoundtrip = null;
      try {
        window.localStorage.setItem('__itavern_frame_probe__', 'frame-only');
        window.localStorage.__itavern_named_probe__ = 'named';
        window.sessionStorage.setItem('__itavern_session_probe__', 'session-only');
        roundtrip = { item: window.localStorage.getItem('__itavern_frame_probe__'), named: window.localStorage.__itavern_named_probe__, length: window.localStorage.length, session: window.sessionStorage.getItem('__itavern_session_probe__') };
      } catch (error) { storageError = error.name + ': ' + error.message; }
      try { void window.parent.document; } catch (error) { parentError = error.name; }
      return { storageError, parentError, roundtrip, origin: window.origin, parentIsSelf: window.parent === window, storage: window.__ITA_ST_COMPAT__ ? window.__ITA_ST_COMPAT__.storage : null };
    });
    trace.independentProbe = browserProbe;
    assert.equal(browserProbe.storageError, '', 'independent probe: localStorage/sessionStorage are usable through the in-memory fallback');
    assert.deepEqual(browserProbe.roundtrip, { item: 'frame-only', named: 'named', length: 2, session: 'session-only' }, 'independent probe: get/set, named-property access and length round-trip');
    assert.equal(browserProbe.parentError, 'SecurityError', 'independent probe: parent.document throws SecurityError in the frame');
    assert.equal(browserProbe.origin, 'null', 'independent probe: frame origin is opaque');
    assert.equal(browserProbe.parentIsSelf, false, 'frame really is embedded in a host parent, yet cannot read it');
    assert.equal(browserProbe.storage.mode, 'ephemeral-memory', 'bridge reports ephemeral-memory storage mode');
    assert.deepEqual(browserProbe.storage.fallbackFor, ['localStorage', 'sessionStorage'], 'both opaque-origin Storage APIs use the fallback');
    assert.equal(browserProbe.storage.persistent, false, 'fallback is explicitly non-persistent');
    for (const field of ['maxKeys', 'maxKeyChars', 'maxValueChars', 'maxTotalChars']) {
      assert.equal(typeof browserProbe.storage.limits[field], 'number', `storage limit ${field} is declared`);
      assert.ok(browserProbe.storage.limits[field] > 0, `storage limit ${field} is positive`);
    }
    const hostStorageLeak = await page.evaluate(() => {
      try { return { frameKey: window.localStorage.getItem('__itavern_frame_probe__'), named: window.localStorage.getItem('__itavern_named_probe__') }; } catch (error) { return { error: error.name }; }
    });
    assert.deepEqual(hostStorageLeak, { frameKey: null, named: null }, 'frame memory storage never reaches the host origin\'s real localStorage');
    console.log(`    frame sandbox="${sandbox}" · origin=${firstState.origin} · context="${firstState.text.context}" · storage=${browserProbe.storage.mode} (ephemeral) · parent=${firstState.text.parent} · event=${firstState.text.event}`);
  });
  if (failures.length) return;

  await step('5. 在扩展内点击「+1」：计数 0→1，saveSettingsDebounced 经桥发出 PUT，后端持久化 count=1', async () => {
    const button = compatFrame.locator('#demo-inc');
    await button.waitFor({ state: 'visible' });
    assert.equal(await button.isEnabled(), true, 'extension button is interactive inside sandbox');
    assert.ok((await button.innerText()).includes('贴一张便签 +1'), 'extension button label rendered');
    await button.click();
    await waitUntil(async () => (await compatFrame.locator('#demo-count').innerText()).trim() === '1', 5000, 50, 'extension count 1 after click');
    const localState = await compatFrame.evaluate(() => ({
      count: document.querySelector('#demo-count').textContent,
      settings: window.SillyTavern.getContext().extensionSettings['compat-demo'],
      event: document.querySelector('#demo-event').textContent,
    }));
    assert.equal(localState.count, '1', 'DOM count updated to 1');
    assert.deepEqual(localState.settings, { count: 1, nick: '旅人' }, 'extension mutated bridged settings object');
    assert.equal(await page.locator('#demo-count').count(), 0, 'extension click did not render into the host DOM');

    let persisted = null;
    await waitUntil(async () => {
      const res = await api(`/api/st-compat/extensions/${READY_ID}/settings`);
      if (res.id === READY_ID && res.settings?.['compat-demo']?.count === 1) { persisted = res; return true; }
      return false;
    }, 8000, 100, 'backend persisted compat-demo count=1');
    assert.deepEqual(persisted.settings, { 'compat-demo': { count: 1, nick: '旅人' } }, 'backend stores per-extension settings under compat-demo');
    await waitUntil(() => settingsSaves.some((item) => item.status === 200), 4000, 50, 'browser PUT settings 200 response');
    trace.save = { responseStatus: settingsSaves.find((item) => item.status === 200)?.status, settings: persisted.settings };
    const state = await api('/api/st-compat/extensions');
    const record = state.items.find((item) => item.id === READY_ID);
    assert.ok(record.settingsBytes > 0, 'state reports non-zero settingsBytes after save');
    assert.equal(record.enabled, true, 'extension stays enabled after saving');
    console.log(`    #demo-count 0 -> 1 · PUT /api/st-compat/extensions/${READY_ID}/settings -> ${trace.save.responseStatus} · backend settings=${JSON.stringify(persisted.settings)}`);
  });
  if (failures.length) return;

  let reloadedState = null;
  await step('6. 刷新宿主页面并重新进入「ST 扩展」：计数仍为 1，设置来自后端；探针仍隔离；保存截图', async () => {
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__itavern?.app?.loaded === true, undefined, { timeout: 18000 });
    await waitUntil(() => page.evaluate((id) => window.__itavern.plugins?.stLoaded === true && window.__itavern.plugins?.stItems?.some((item) => item.id === id && item.enabled), READY_ID), 12000, 70, 'host store rehydrates enabled ST extension after reload');
    assert.equal(await page.locator('#demo-panel').count(), 0, 'after reload extension DOM is still absent from the host document');
    const compatTab = page.locator('.ws-tab[data-id="compat"]');
    await page.evaluate(() => { if (window.__itavern?.chat) window.__itavern.chat.fullscreen = false; });
    if (await page.locator('[data-action="plugin-drawer-close"]').isVisible().catch(() => false)) await page.locator('[data-action="plugin-drawer-close"]').click();
    await compatTab.waitFor({ state: 'visible', timeout: 8000 });
    assert.ok((await compatTab.innerText()).includes('ST 扩展'), 'ST 扩展 tab persists across reload because extension is enabled server-side');
    await compatTab.click();
    await page.waitForFunction(() => window.__itavern.app.view === 'compat', undefined, { timeout: 8000 });
    const iframe = page.locator(`iframe[data-st-frame="${READY_ID}"]`);
    await iframe.waitFor({ state: 'visible', timeout: 10000 });
    assert.equal(await iframe.getAttribute('sandbox'), 'allow-scripts', 'reloaded frame keeps sandbox="allow-scripts" only');
    const secondSrc = new URL(await iframe.getAttribute('src'), base);
    const secondNonce = secondSrc.searchParams.get('nonce') || '';
    assert.match(secondNonce, /^[0-9a-f]{48}$/, 'reloaded frame gets a fresh 48-hex nonce');
    assert.notEqual(secondNonce, firstNonce, 'nonce rotates across host reload');

    compatFrame = await waitUntil(() => page.frames().find((frame) => {
      try { return frame !== page.mainFrame() && new URL(frame.url()).pathname === FRAME_PATH; } catch { return false; }
    }), 10000, 60, 'reloaded compat iframe execution context');
    await compatFrame.locator('#demo-panel').waitFor({ state: 'visible', timeout: 12000 });
    await compatFrame.waitForFunction(() => window.__demoReady === true, undefined, { timeout: 10000 });
    await compatFrame.waitForFunction(() => {
      const panel = document.querySelector('#demo-panel');
      return !!panel && getComputedStyle(panel).getPropertyValue('--demo-css').trim() === 'loaded';
    }, undefined, { timeout: 10000 });
    await waitUntil(async () => (await compatFrame.locator('#demo-count').innerText()).trim() === '1', 5000, 60, 'persisted count 1 after reload');
    reloadedState = await readFrameState(compatFrame);
    trace.reloaded = { ...reloadedState, nonce: secondNonce };
    assert.equal(reloadedState.text.count, '1', 'count is still 1 after host reload');
    assert.deepEqual(reloadedState.settings, { count: 1, nick: '旅人' }, 'bridge init delivered backend-persisted settings after reload');
    assert.equal(reloadedState.text.nick, '记录人：旅人', 'persisted nick rendered');
    assert.equal(reloadedState.text.context, expectedContext, 'context snapshot identical after reload');
    assert.equal(reloadedState.frameSearch, secondSrc.search, 'new frame URL carries rotated nonce');
    assertIsolation(reloadedState, 'after reload');
    assertSandboxedCss(reloadedState, 'after reload');
    const storageAfterReload = await compatFrame.evaluate(() => {
      try { return { local: window.localStorage.getItem('__itavern_frame_probe__'), named: window.localStorage.getItem('__itavern_named_probe__'), session: window.sessionStorage.getItem('__itavern_session_probe__'), length: window.localStorage.length }; } catch (error) { return { error: error.name + ': ' + error.message }; }
    });
    assert.deepEqual(storageAfterReload, { local: null, named: null, session: null, length: 0 }, 'frame-local memory storage is discarded on reload (non-persistent)');
    assert.equal(await page.locator('.v-st-runtime-error').count(), 0, 'no runtime error after reload');
    assert.equal(await page.locator('#demo-panel').count(), 0, 'still no extension DOM leaked into host after reload');
    const persisted = await api(`/api/st-compat/extensions/${READY_ID}/settings`);
    assert.deepEqual(persisted.settings, { 'compat-demo': { count: 1, nick: '旅人' } }, 'backend settings unchanged by reload');

    await sleep(350);
    await page.screenshot({ path: screenshotPath, fullPage: false });
    const stat = fs.statSync(screenshotPath);
    trace.screenshot = { path: screenshotPath, bytes: stat.size };
    assert.ok(stat.size > 20000, `screenshot exists and is non-trivial (${stat.size} bytes)`);
    console.log(`    after reload: #demo-count=1 · backend settings still ${JSON.stringify(persisted.settings)} · nonce rotated ${firstNonce.slice(0, 8)}… -> ${secondNonce.slice(0, 8)}… · screenshot ${SCREENSHOT_NAME} (${stat.size} bytes)`);
  });
  if (failures.length) return;

  await step('7. 返回插件页安装 blocked 仓库：卡片已安装但停用/需要适配，启用按钮禁用，问题列出 ST 内部导入；API enable 返回 409', async () => {
    await page.locator('.ws-tab[data-id="plugins"]').click();
    await page.waitForFunction(() => window.__itavern.app.view === 'plugins', undefined, { timeout: 8000 });
    await page.locator('[data-plugin-panel="install"]').click();
    const urlInput = page.locator('[data-st-url]');
    await urlInput.waitFor({ state: 'visible' });
    await urlInput.fill(BLOCKED_URL);
    await page.locator('[data-st-ref]').fill(REF);
    await page.locator('[data-action="st-install-link"]').click();
    const blockedCard = page.locator(`.v-st-card[data-st-id="${BLOCKED_ID}"]`);
    await blockedCard.waitFor({ state: 'visible', timeout: 15000 });
    assert.equal(await blockedCard.getAttribute('data-st-status'), 'disabled', 'blocked card is installed but disabled');
    assert.equal(await blockedCard.getAttribute('data-st-level'), 'blocked', 'blocked card reports level blocked');
    const cardClass = await blockedCard.getAttribute('class');
    assert.ok(cardClass.includes('is-st-blocked'), 'card carries is-st-blocked styling');
    assert.equal(cardClass.includes('is-enabled'), false, 'blocked card is not enabled');
    const titleRow = await blockedCard.locator('.v-pl-title-row').innerText();
    assert.ok(titleRow.includes('阻断示例') && titleRow.includes(BLOCKED_ID), 'blocked card shows manifest display name and id');
    assert.ok(titleRow.includes('已停用') && titleRow.includes('需要适配'), 'blocked card shows 已停用 and 需要适配 chips');
    const badge = blockedCard.locator('.v-st-compat');
    assert.equal(await badge.getAttribute('data-st-compat'), 'blocked', 'compat badge reports blocked');
    assert.ok((await badge.innerText()).includes('需要适配'), 'compat badge text 需要适配');
    const enableButton = blockedCard.locator('[data-action="st-enable"]');
    assert.equal(await enableButton.count(), 1, 'card renders the enable control');
    assert.equal(await enableButton.isDisabled(), true, 'enable button is disabled for a blocked extension');
    assert.equal(await enableButton.getAttribute('title'), '先解决兼容问题', 'disabled enable button explains why');
    assert.equal(await blockedCard.locator('[data-action="st-disable"]').count(), 0, 'no 停用 button for a disabled blocked extension');
    assert.equal(await blockedCard.locator('[data-action="st-uninstall"]').count(), 1, 'blocked card can still be uninstalled');
    assert.equal(await blockedCard.locator('.v-st-issues-box').isVisible(), true, 'compatibility issues box visible');
    const issuesTitle = await blockedCard.locator('.v-st-issues-title').innerText();
    assert.ok(issuesTitle.includes('需要适配的问题（1）'), 'exactly one blocking issue reported in UI');
    const issueText = await blockedCard.locator('.v-st-issues').innerText();
    assert.ok(issueText.includes('Import resolves outside the extension directory'), 'issue explains import escapes extension directory');
    assert.ok(issueText.includes('../../../../utils.js'), 'issue names the unsupported ST internal utils.js import');
    assert.ok(issueText.includes('index.js'), 'issue names index.js');
    assert.equal((await blockedCard.locator('.v-st-issues li code').innerText()).trim(), 'index.js', 'issue file code is index.js');
    assert.ok((await blockedCard.locator('.v-pl-card-foot').innerText()).includes('修复兼容问题后重新安装并启用'), 'foot note explains blocked extension cannot be enabled yet');
    assert.equal((await blockedCard.locator('[data-st-commit]').innerText()).trim(), BLOCKED_COMMIT.slice(0, 10), 'blocked card still pins its commit');

    const state = await api('/api/st-compat/extensions');
    const record = state.items.find((item) => item.id === BLOCKED_ID);
    assert.ok(record, 'backend lists the blocked extension');
    assert.equal(record.enabled, false, 'backend keeps blocked extension disabled');
    assert.equal(record.compatibility.level, 'blocked', 'backend compatibility level blocked');
    assert.equal(record.compatibility.issues.length, 1, 'backend reports one blocking issue');
    assert.equal(record.compatibility.issues[0].code, 'host-internal-import', 'issue code is host-internal-import');
    assert.ok(record.compatibility.issues[0].message.includes('../../../../utils.js'), 'backend issue message names unsupported ST utils.js import');
    assert.equal(record.compatibility.issues[0].file, 'index.js', 'backend issue points at index.js');
    assert.equal(record.source.commit, BLOCKED_COMMIT, 'blocked repo resolved to its pinned commit');
    assert.equal(record.source.requestedRef, REF, 'blocked repo request ref recorded');
    assert.equal(record.name, '阻断示例', 'blocked manifest display name stored');
    assert.equal(record.version, '0.1.0', 'blocked manifest version stored');

    const denied = await request(`/api/st-compat/extensions/${BLOCKED_ID}/enable`, { method: 'POST', body: '{}' });
    assert.equal(denied.status, 409, 'POST enable on blocked extension returns HTTP 409');
    assert.equal(denied.data.code, 'compat_blocked', '409 payload code is compat_blocked');
    assert.ok(String(denied.data.error || '').includes('cannot be enabled'), '409 payload explains enable refusal');
    assert.ok(Array.isArray(denied.data.issues) && denied.data.issues.some((issue) => issue.code === 'host-internal-import'), '409 payload includes the blocking issue');
    const afterDenied = await api('/api/st-compat/extensions');
    assert.equal(afterDenied.items.find((item) => item.id === BLOCKED_ID).enabled, false, 'blocked extension remains disabled after refused enable');

    const enabledIds = await page.evaluate(() => window.__itavern.plugins.stEnabled.map((item) => item.id));
    assert.deepEqual(enabledIds, [READY_ID], 'only the ready extension is eligible for the ST workspace; blocked one is excluded');
    assert.equal(await page.locator('.ws-tab[data-id="compat"]').count(), 1, 'ST 扩展 tab still present because the ready extension is enabled');
    trace.blocked = { id: BLOCKED_ID, enabled: record.enabled, level: record.compatibility.level, code: record.compatibility.issues[0].code, issue: record.compatibility.issues[0].message, enableStatus: denied.status, enableCode: denied.data.code, commit: record.source.commit };
    console.log(`    blocked card 阻断示例 · enabled=${record.enabled} · level=${record.compatibility.level} · issue=${record.compatibility.issues[0].code} · POST enable -> ${denied.status} ${denied.data.code}`);
  });
  if (failures.length) return;

  await step('8. 两步卸载 ready 扩展：第一次只进入确认态，第二次才删除；卡片与顶栏「ST 扩展」入口消失，后端仅剩 blocked', async () => {
    const readyCard = page.locator(`.v-st-card[data-st-id="${READY_ID}"]`);
    await readyCard.waitFor({ state: 'visible' });
    const uninstall = readyCard.locator('[data-action="st-uninstall"]');
    assert.equal((await uninstall.innerText()).trim(), '卸载', 'uninstall starts in idle state');
    await uninstall.click();
    await waitUntil(async () => (await uninstall.innerText()).trim() === '确认卸载', 5000, 40, 'first click enters confirmation state');
    const confirmBox = readyCard.locator('.v-pl-confirm');
    await confirmBox.waitFor({ state: 'visible', timeout: 3000 });
    const confirmText = await confirmBox.innerText();
    assert.ok(confirmText.includes('确认卸载兼容扩展「灯塔便签」？'), 'confirmation names the extension');
    assert.ok(confirmText.includes('再次点击「确认卸载」继续'), 'confirmation explains the second click');
    assert.equal(await readyCard.count(), 1, 'card stays mounted after first click (not uninstalled yet)');
    let state = await api('/api/st-compat/extensions');
    assert.ok(state.items.some((item) => item.id === READY_ID && item.enabled === true), 'backend still has ready extension enabled after first click');
    assert.deepEqual((await api(`/api/st-compat/extensions/${READY_ID}/settings`)).settings, { 'compat-demo': { count: 1, nick: '旅人' } }, 'settings still present after first click');

    await uninstall.click();
    await readyCard.waitFor({ state: 'detached', timeout: 12000 });
    await waitUntil(async () => (await page.locator('.ws-tab[data-id="compat"]').count()) === 0, 6000, 60, 'ST 扩展 topbar tab removed after uninstall');
    state = await api('/api/st-compat/extensions');
    assert.deepEqual(state.items.map((item) => item.id), [BLOCKED_ID], 'backend now lists only the blocked extension');
    assert.equal(state.items[0].enabled, false, 'remaining blocked extension is disabled');
    assert.equal(await page.locator('.ws-tab[data-id="compat"]').count(), 0, 'no ST 扩展 entry remains once no extension is enabled');
    assert.equal(await page.locator(`.v-st-card[data-st-id="${READY_ID}"]`).count(), 0, 'ready card removed from DOM');
    assert.equal(await page.locator(`.v-st-card[data-st-id="${BLOCKED_ID}"]`).count(), 1, 'blocked card remains installed');
    const gone = await request(`/st-extensions/${READY_ID}/__compat__/frame.html?nonce=x`);
    assert.equal(gone.status, 404, 'uninstalled extension runtime asset is no longer served');
    const settingsGone = await request(`/api/st-compat/extensions/${READY_ID}/settings`);
    assert.equal(settingsGone.status, 404, 'uninstalled extension settings are gone');
    assert.deepEqual(await page.evaluate(() => window.__itavern.plugins.stEnabled.map((item) => item.id)), [], 'host store has no enabled ST extension after uninstall');
    trace.uninstall = { firstClickKept: true, secondClickRemoved: true, remaining: state.items.map((item) => ({ id: item.id, enabled: item.enabled, level: item.compatibility.level })), assetStatus: gone.status, settingsStatus: settingsGone.status, compatTabCount: await page.locator('.ws-tab[data-id="compat"]').count() };
    console.log(`    two-step uninstall: ready card removed · ST tab count=0 · backend remaining=${JSON.stringify(state.items.map((item) => item.id))} · asset -> ${gone.status}`);
  });
  if (failures.length) return;

  await step('9. 全程收尾校验：无页面/控制台错误；仅 4 次假 GitHub 调用（2 resolve + 2 download）；产物存在', async () => {
    const calls = readGitHubCalls();
    trace.githubCalls = calls;
    assert.equal(calls.length, 4, 'exactly four in-process fake GitHub calls: resolve+download for each repo');
    assert.deepEqual(calls.map((call) => `${call.op}:${call.repo || (call.meta && call.meta.repo)}`), ['resolve:ready-extension', 'download:ready-extension', 'resolve:blocked-extension', 'download:blocked-extension'], 'fake client call order');
    for (const call of calls.filter((item) => item.op === 'resolve')) {
      assert.equal(call.meta.requestedRef, REF, `${call.meta.repo} resolved the requested ref main`);
      assert.equal(call.ref, REF, `${call.meta.repo} fake received ref main from the backend`);
      assert.equal(call.url, `https://github.com/itavern-demo/${call.meta.repo}`, 'backend resolves the canonical repo URL');
      assert.match(call.meta.commit, /^[0-9a-f]{40}$/, 'resolved commit is a full 40-hex SHA');
    }
    const downloads = calls.filter((item) => item.op === 'download');
    assert.deepEqual(downloads.map((item) => item.commit), [READY_COMMIT, BLOCKED_COMMIT], 'downloads are pinned to the resolved commits');
    assert.ok(downloads.every((item) => item.bytes > 0), 'fake archives generated in memory');
    assert.deepEqual(pageErrors, [], 'no uncaught page errors');
    assert.deepEqual(consoleErrors, [], 'no console errors');
    assert.equal(fs.existsSync(screenshotPath), true, 'screenshot artifact exists');
    assert.ok(fs.statSync(screenshotPath).size > 20000, 'screenshot has content');
    trace.console = { pageErrors: pageErrors.length, consoleErrors: consoleErrors.length };
    trace.dist = { entryPresent: fs.readdirSync(path.join(ROOT, 'dist', 'assets')).some((name) => /^index-.*\.js$/.test(name)) };
    console.log(`    browser=${trace.browserVersion} · app=${trace.appVersion} · fake GitHub calls=${calls.length} · pageErrors=${pageErrors.length} · consoleErrors=${consoleErrors.length}`);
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
  for (const line of backendLog.slice(-18)) console.error(`  ${line}`);
  console.error('--- end backend log ---');
}
const passed = results.filter((item) => item.ok).length;
console.log(`\nST compat Edge E2E: ${passed}/${results.length} steps passed, ${failures.length} failure(s), ${observations.length} observation(s)`);
if (observations.length) for (const text of observations) console.log(`  observation: ${text}`);
if (failures.length) {
  for (const failure of failures) console.error(`  failure: ${failure.split('\n')[0]}`);
  process.exitCode = 1;
} else if (passed > 0) {
  console.log(`  screenshot: ${screenshotPath}`);
  console.log('  backend: in-process fake GitHub client only; no real network or production data used');
}
