#!/usr/bin/env node
/**
 * ST compatibility real-extension-shaped Edge E2E.
 *
 * Real temp backend (backend.main.create_server) + real dist + real headless Edge. The only
 * "GitHub" is tools/st-compat-real-fixture-server.py in-process; only loopback traffic exists.
 * The fixture (tools/st_compat_fixtures/emoji-dock) is authored first-party code modeled on
 * official SillyTavern/Extension-EmojiPicker DOM usage; it is not the official bundle.
 *
 * Covers: install of a dist/-shaped bundled extension -> static ready -> sandboxed frame with
 * minimal ST-shaped DOM subset -> real <textarea id="send_textarea"> + #rightSendForm button ->
 * click opens shadow-DOM picker -> emoji inserted at cursor with bubbling input event ->
 * settings persisted through bridge -> host chat_id_changed event reaches extension -> reload
 * restores settings -> host DOM untouched / opaque origin intact / no console or page errors.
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

const SOURCE_URL = 'https://github.com/itavern-demo/emoji-dock';
const EXT_ID = 'st-itavern-demo-emoji-dock';
const EXT_COMMIT = '7e3a9c1' + 'b'.repeat(33);
const REF = 'main';
const DISPLAY_NAME = 'Emoji Dock（ST 形状夹具）';
const FRAME_PATH = `/st-extensions/${EXT_ID}/__compat__/frame.html`;
const SCREENSHOT_NAME = 'v2.2.3-st-emoji-dock.png';
const OFFICIAL_PIN = 'eee15e1598520747bd1ab382036f76910e043d1c';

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
    const ids = ['sheld', 'chat', 'send_form', 'send_textarea', 'rightSendForm', 'leftSendForm', 'extensionsMenu', 'extensions_settings', 'extensions_settings2'];
    const elements = {};
    for (const id of ids) {
      const el = document.getElementById(id);
      const rect = el ? el.getBoundingClientRect() : null;
      elements[id] = el ? {
        tag: el.tagName,
        display: getComputedStyle(el).display,
        width: rect.width,
        height: rect.height,
        empty: el.matches(':empty'),
        children: el.childElementCount,
      } : null;
    }
    const textarea = document.getElementById('send_textarea');
    const button = document.querySelector('#rightSendForm > #addEmojiButton');
    const picker = document.querySelector('emoji-dock-picker');
    const status = document.getElementById('emoji-dock-status-text');
    let storageError = '';
    let parentError = '';
    try { void window.localStorage; } catch (error) { storageError = error.name; }
    try { void window.parent.document; } catch (error) { parentError = error.name; }
    const pickerStyle = picker ? getComputedStyle(picker) : null;
    const buttonRect = button ? button.getBoundingClientRect() : null;
    return {
      title: document.title,
      origin: window.origin,
      meta: window.__ITA_ST_COMPAT__ ? {
        apiLevel: window.__ITA_ST_COMPAT__.apiLevel,
        extensionId: window.__ITA_ST_COMPAT__.extensionId,
        domScaffold: window.__ITA_ST_COMPAT__.domScaffold,
        domScaffoldNote: window.__ITA_ST_COMPAT__.domScaffoldNote,
        domScaffoldIds: Array.from(window.__ITA_ST_COMPAT__.domScaffoldIds || []),
        storage: window.__ITA_ST_COMPAT__.storage || null,
      } : null,
      storageError,
      parentError,
      elements,
      textarea: textarea instanceof HTMLTextAreaElement ? {
        isTextarea: true,
        readOnly: textarea.readOnly,
        disabled: textarea.disabled,
        value: textarea.value,
        placeholder: textarea.placeholder,
      } : null,
      scaffold: (() => {
        const root = document.getElementById('st-compat-st-dom');
        const note = document.getElementById('st-compat-st-dom-note');
        return root ? { marker: root.getAttribute('data-st-compat-dom'), note: note ? note.textContent : '', ariaLabel: root.getAttribute('aria-label') } : null;
      })(),
      button: button ? {
        visible: !!(buttonRect && buttonRect.width > 0 && buttonRect.height > 0),
        width: buttonRect.width,
        height: buttonRect.height,
        title: button.title,
        className: button.className,
        role: button.getAttribute('role'),
        fallbackGlyph: getComputedStyle(button, '::before').content,
        parentId: button.parentElement ? button.parentElement.id : '',
      } : null,
      picker: picker ? {
        open: !picker.classList.contains('displayNone'),
        display: pickerStyle.display,
        cssVar: pickerStyle.getPropertyValue('--emoji-dock-css').trim(),
        hasShadow: !!picker.shadowRoot,
        width: picker.getBoundingClientRect().width,
        height: picker.getBoundingClientRect().height,
      } : null,
      status: status ? status.textContent : null,
      events: Array.from(window.__emojiDockEvents || []),
      lastEvent: document.body.dataset.lastEvent || null,
      context: {
        chatId: SillyTavern.getContext().chatId,
        chatLength: Array.isArray(SillyTavern.getContext().chat) ? SillyTavern.getContext().chat.length : null,
        name2: SillyTavern.getContext().name2,
      },
      settings: SillyTavern.getContext().extensionSettings['emoji-dock'] || null,
    };
  });
}

async function run() {
  console.log('\nITavern ST compatibility - real-shaped emoji dock extension, real Edge E2E');
  if (!EDGE) throw new Error('No Edge/Chromium executable found. Set BROWSER_PATH to a Chromium-based browser.');
  const shots = path.join(ROOT, 'screenshots');
  fs.mkdirSync(shots, { recursive: true });
  screenshotPath = path.join(shots, SCREENSHOT_NAME);
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lin-tavern-st-emoji-dock-'));
  const dataDir = path.join(tempDir, 'data');
  const packageDir = path.join(tempDir, 'plugin-packages');
  fs.mkdirSync(packageDir, { recursive: true });
  callLog = path.join(tempDir, 'github-calls.jsonl');
  trace.tempDir = tempDir;

  const port = await freePort();
  base = `http://127.0.0.1:${port}/`;
  backend = spawn(PYTHON, ['-u', path.join(ROOT, 'tools', 'st-compat-real-fixture-server.py'), '--port', String(port), '--data-dir', dataDir, '--site-dir', path.join(ROOT, 'dist'), '--package-dir', packageDir, '--call-log', callLog], {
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
  let frame = null;
  let character = null;
  let firstNonce = '';
  let newSessionId = '';
  const settingsSaves = [];
  const pageErrors = [];
  const consoleErrors = [];

  await step('1. 临时后端健康、真实数据库/角色可用；夹具 GitHub client 为进程内确定性实现', async () => {
    await waitUntil(async () => {
      if (backendExit) throw new Error(`fixture backend exited early: ${JSON.stringify(backendExit)} | ${backendLog.slice(-8).join(' | ')}`);
      const res = await fetch(`${base}api/health`).catch(() => null);
      if (!res || !res.ok) return false;
      const health = await res.json();
      if (health.ok) trace.health = health;
      return health.ok === true;
    }, 20000, 120, 'fixture backend health');
    assert.equal(trace.health.auth, 'disabled', 'temp backend runs with auth disabled');
    assert.ok(trace.health.db.toLowerCase().startsWith(dataDir.toLowerCase()), `database lives under temp data dir, got ${trace.health.db}`);
    assert.ok(backendLog.some((line) => line.includes('"fixture": "st-compat-real"') && line.includes('"client": "RealFixtureGitHubClient"')), 'create_server instantiated STCompatManager with the deterministic in-process fixture client');
    character = await api('/api/characters', { method: 'POST', body: JSON.stringify({ name: '表情测试角色' }) });
    assert.ok(typeof character.id === 'string' && character.id.length > 0, 'character seeded through real API');
    const state = await api('/api/st-compat/extensions');
    assert.deepEqual(state.items, [], 'no ST compat extensions before install');
    assert.equal(state.runtime.mode, 'sandboxed-compat', 'backend reports sandboxed compat runtime');
    assert.match(state.runtime.note, /minimal, inert SillyTavern-shaped DOM scaffold/i, 'runtime note labels the DOM subset as minimal');
    assert.match(state.runtime.note, /not the full SillyTavern DOM/i, 'runtime note says it is not the full ST DOM');
    assert.match(state.runtime.note, /does not reproduce SillyTavern CSS/i, 'runtime note disclaims ST CSS/theme/icon fidelity');
    trace.runtimeNote = state.runtime.note;
    trace.officialPin = OFFICIAL_PIN;
  });
  if (failures.length) return;

  await step('2. 真实 Edge 打开实际 dist：进入「插件」页，ST 兼容区为空，没有兼容 iframe', async () => {
    browser = await chromium.launch({ executablePath: EDGE, headless: true, args: ['--disable-gpu'] });
    const context = await browser.newContext({ viewport: { width: 1600, height: 1040 }, deviceScaleFactor: 1 });
    page = await context.newPage();
    page.setDefaultTimeout(15000);
    page.on('console', (message) => { if (message.type() === 'error') consoleErrors.push(message.text()); });
    page.on('pageerror', (error) => pageErrors.push(String(error.stack || error)));
    page.on('response', (response) => {
      try {
        const url = new URL(response.url());
        if (url.pathname === `/api/st-compat/extensions/${EXT_ID}/settings` && response.request().method() === 'PUT') settingsSaves.push({ status: response.status(), at: Date.now() });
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

  await step('3. 粘贴夹具仓库链接安装：自动启用、静态 ready、dist 入口与真实 manifest 元数据正确', async () => {
    await page.locator('[data-st-url]').fill(SOURCE_URL);
    await page.locator('[data-st-ref]').fill(REF);
    await page.locator('[data-action="st-install-link"]').click();
    const card = page.locator(`.v-st-card[data-st-id="${EXT_ID}"]`);
    await card.waitFor({ state: 'visible', timeout: 15000 });
    assert.equal(await card.getAttribute('data-st-status'), 'enabled', 'fixture auto-enabled after install');
    assert.equal(await card.getAttribute('data-st-level'), 'ready', 'card reports static level ready');
    assert.ok((await card.locator('h3').innerText()).includes(DISPLAY_NAME), 'manifest display name on card');
    assert.ok((await card.locator('.v-st-byline').innerText()).includes('版本 v1.0.0'), 'manifest version shown');
    assert.ok((await card.locator('.v-st-byline').innerText()).includes('作者 ITavern Test'), 'manifest author shown');
    const entriesText = await card.locator('.v-st-entries').innerText();
    assert.ok(entriesText.includes('dist/index.js') && entriesText.includes('dist/style.css'), 'dist-shaped JS/CSS entries listed');
    assert.equal((await card.locator('[data-st-commit]').innerText()).trim(), EXT_COMMIT.slice(0, 10), 'fixture commit pinned');
    const state = await api('/api/st-compat/extensions');
    const record = state.items.find((item) => item.id === EXT_ID);
    assert.ok(record, 'backend lists fixture record');
    assert.equal(record.enabled, true, 'backend enabled');
    assert.equal(record.compatibility.level, 'ready', 'static scan ready');
    assert.deepEqual(record.compatibility.issues, [], 'no blocking static issues');
    assert.deepEqual(record.compatibility.warnings, [], 'clean first-party fixture has no heuristic warnings (no localStorage / no hard-coded ST asset path / no npm deps)');
    assert.equal(record.manifest.js, 'dist/index.js', 'normalized JS entry is dist/index.js');
    assert.equal(record.manifest.css, 'dist/style.css', 'normalized CSS entry is dist/style.css');
    assert.equal(record.source.commit, EXT_COMMIT, 'pinned fixture commit recorded');
    trace.card = { id: record.id, name: record.name, version: record.version, js: record.manifest.js, css: record.manifest.css, warnings: record.compatibility.warnings.length, files: record.fileCount };
    await waitUntil(async () => (await page.locator('.ws-tab[data-id="compat"]').count()) === 1, 6000, 60, 'ST 扩展 topbar tab present');
  });
  if (failures.length) return;

  let firstState = null;
  await step('4. 进入「ST 扩展」：iframe sandbox=allow-scripts；最小 ST DOM 脚手架存在且类型/可见性正确；隔离仍然成立', async () => {
    const closePluginsDrawer = page.locator('[data-action="plugin-drawer-close"]');
    if (await closePluginsDrawer.isVisible().catch(() => false)) { await closePluginsDrawer.click(); await sleep(220); }
    await page.locator('.ws-tab[data-id="compat"]').click();
    await page.waitForFunction(() => window.__itavern.app.view === 'compat', undefined, { timeout: 8000 });
    await page.locator('[data-st-workspace]').waitFor({ state: 'visible' });
    const iframe = page.locator(`iframe[data-st-frame="${EXT_ID}"]`);
    await iframe.waitFor({ state: 'visible', timeout: 10000 });
    assert.equal(await iframe.getAttribute('sandbox'), 'allow-scripts', 'sandbox attribute exactly allow-scripts');
    assert.equal((await iframe.getAttribute('sandbox')).includes('allow-same-origin'), false, 'no allow-same-origin');
    const src = await iframe.getAttribute('src');
    const frameUrl = new URL(src, base);
    assert.equal(frameUrl.origin, new URL(base).origin, 'frame served by local temp host');
    assert.equal(frameUrl.pathname, FRAME_PATH, 'frame uses compat frame.html document');
    firstNonce = frameUrl.searchParams.get('nonce') || '';
    assert.match(firstNonce, /^[0-9a-f]{48}$/, 'per-mount nonce present');

    frame = await waitUntil(() => page.frames().find((candidate) => {
      try { return candidate !== page.mainFrame() && new URL(candidate.url()).pathname === FRAME_PATH; } catch { return false; }
    }), 10000, 60, 'compat iframe execution context');
    await frame.locator('#rightSendForm > #addEmojiButton').waitFor({ state: 'visible', timeout: 12000 });
    await frame.waitForFunction(() => window.__emojiDockReady === true, undefined, { timeout: 10000 });
    await frame.waitForFunction(() => document.body.dataset.lastEvent === 'app_ready', undefined, { timeout: 8000 });
    await frame.waitForFunction(() => {
      const picker = document.querySelector('emoji-dock-picker');
      return !!picker && getComputedStyle(picker).getPropertyValue('--emoji-dock-css').trim() === 'loaded';
    }, undefined, { timeout: 10000 });

    assert.equal(await page.locator('.v-st-runtime-error').count(), 0, 'no runtime error banner');
    firstState = await readFrameState(frame);
    trace.firstRun = firstState;
    assert.equal(firstState.origin, 'null', 'frame has opaque origin');
    assert.equal(firstState.storageError, '', 'opaque-origin localStorage is usable through the bounded in-memory fallback');
    assert.equal(firstState.meta.storage.mode, 'ephemeral-memory', 'bridge reports ephemeral-memory storage mode');
    assert.deepEqual(firstState.meta.storage.fallbackFor, ['localStorage', 'sessionStorage'], 'both Storage APIs fall back in opaque origin');
    assert.equal(firstState.meta.storage.persistent, false, 'storage fallback is explicitly non-persistent');
    assert.equal(firstState.parentError, 'SecurityError', 'parent.document still throws SecurityError');
    assert.equal(firstState.title, DISPLAY_NAME, 'frame title from manifest display name');
    assert.ok(firstState.meta, '__ITA_ST_COMPAT__ exposed');
    assert.equal(firstState.meta.domScaffold, 'minimal-subset', 'bridge labels DOM as minimal-subset');
    assert.match(firstState.meta.domScaffoldNote, /not the full SillyTavern DOM/i, 'bridge metadata disclaims full ST DOM');
    assert.match(firstState.meta.domScaffoldNote, /no SillyTavern stylesheet/i, 'bridge metadata disclaims ST CSS');
    assert.deepEqual(firstState.meta.domScaffoldIds, ['sheld', 'chat', 'send_form', 'send_textarea', 'rightSendForm', 'leftSendForm', 'extensionsMenu', 'extensions_settings', 'extensions_settings2'], 'bridge lists scaffold IDs');

    assert.equal(firstState.scaffold.marker, 'minimal-subset', 'scaffold section marks itself minimal-subset');
    assert.match(firstState.scaffold.note, /最小子集/, 'visible frame note calls scaffold a minimal subset');
    assert.match(firstState.scaffold.note, /不等同于完整 SillyTavern DOM/, 'visible frame note disclaims full ST DOM');
    assert.match(firstState.scaffold.note, /不保证 SillyTavern CSS/, 'visible frame note disclaims ST CSS');
    assert.match(firstState.scaffold.ariaLabel, /Minimal SillyTavern-compatible DOM scaffold/i, 'scaffold has accessible description');

    for (const [id, expectedTag] of Object.entries({ sheld: 'DIV', chat: 'DIV', send_form: 'DIV', send_textarea: 'TEXTAREA', rightSendForm: 'DIV', leftSendForm: 'DIV', extensionsMenu: 'DIV', extensions_settings: 'DIV', extensions_settings2: 'DIV' })) {
      assert.ok(firstState.elements[id], `#${id} exists in frame`);
      assert.equal(firstState.elements[id].tag, expectedTag, `#${id} is <${expectedTag.toLowerCase()}>`);
    }
    for (const id of ['sheld', 'send_form', 'send_textarea', 'rightSendForm', 'leftSendForm', 'extensionsMenu']) {
      assert.notEqual(firstState.elements[id].display, 'none', `#${id} is rendered, not display:none (${JSON.stringify(firstState.elements[id])})`);
    }
    assert.equal(firstState.elements.rightSendForm.display, 'flex', '#rightSendForm is a flex attachment container');
    assert.equal(firstState.elements.leftSendForm.display, 'flex', '#leftSendForm is a flex attachment container');
    assert.equal(firstState.elements.chat.display, 'none', 'empty inert #chat stays hidden until an extension fills it');
    assert.equal(firstState.elements.extensions_settings.display, 'none', 'empty #extensions_settings legacy slot stays hidden until an extension fills it');
    assert.equal(firstState.elements.extensions_settings2.display, 'none', 'empty #extensions_settings2 legacy slot stays hidden until an extension fills it');
    assert.ok(firstState.elements.send_textarea.width > 200 && firstState.elements.send_textarea.height >= 32, 'textarea has usable rendered size');
    assert.equal(firstState.textarea.isTextarea, true, '#send_textarea instanceof HTMLTextAreaElement');
    assert.equal(firstState.textarea.readOnly, false, 'textarea is editable');
    assert.equal(firstState.textarea.disabled, false, 'textarea is enabled');
    assert.equal(firstState.textarea.value, '', 'textarea starts empty');
    assert.ok(firstState.textarea.placeholder.length > 0, 'textarea has placeholder hint');

    assert.ok(firstState.button, 'fixture created #addEmojiButton inside #rightSendForm');
    assert.equal(firstState.button.visible, true, 'button has non-zero rendered box and is visible');
    assert.ok(firstState.button.width >= 32 && firstState.button.height >= 32, `button rendered ${firstState.button.width}x${firstState.button.height}`);
    assert.equal(firstState.button.parentId, 'rightSendForm', 'button attached to #rightSendForm');
    assert.equal(firstState.button.title, 'Insert emoji', 'button title preserved');
    assert.ok(firstState.button.className.includes('interactable'), 'button carries ST interactable class');
    assert.notEqual(firstState.button.fallbackGlyph, 'none', 'empty ST icon button gets scaffold fallback glyph');
    assert.ok(firstState.button.fallbackGlyph.includes('☺'), 'fallback glyph is the expected smiley');

    assert.ok(firstState.status, 'fixture attached status chip to #extensionsMenu');
    assert.ok(firstState.status.includes('inserted 0'), 'status starts at inserted 0');
    assert.ok(firstState.status.includes('event app_ready'), 'bridge APP_READY reached fixture listener');
    assert.deepEqual(firstState.events, ['app_ready'], 'APP_READY recorded once');
    assert.ok(firstState.picker && firstState.picker.hasShadow, 'shadow-DOM picker appended to body');
    assert.equal(firstState.picker.open, false, 'picker hidden through global .displayNone class initially');
    assert.equal(firstState.picker.display, 'none', 'global .displayNone computes to display:none');
    assert.equal(firstState.picker.cssVar, 'loaded', 'manifest dist/style.css applied to picker');
    assert.deepEqual(firstState.settings, { lastEmoji: '', inserted: 0, lastChatId: '' }, 'defaults initialized in bridged extensionSettings');

    const hostLeak = await page.evaluate(() => ['st-compat-st-dom', 'addEmojiButton', 'emoji-dock-picker', 'send_textarea', 'rightSendForm', 'send_form', 'sheld', 'extensionsMenu'].filter((id) => document.getElementById(id) !== null));
    assert.deepEqual(hostLeak, [], 'no scaffold or extension node exists in host document');
    assert.ok(firstState.context.name2 === '表情测试角色', 'bridged context has seeded character as name2');
    console.log(`    frame sandbox="allow-scripts" · origin=${firstState.origin} · scaffold=${firstState.meta.domScaffold} · button=${firstState.button.width}x${firstState.button.height} · app_ready=${firstState.events.join(',')}`);
  });
  if (failures.length) return;

  await step('5. 点击 #rightSendForm 内的按钮打开选择器 → 点击 🎉 在光标处插入文本域并派发 input 事件 → 设置经桥保存', async () => {
    await frame.evaluate(() => {
      const textarea = document.getElementById('send_textarea');
      textarea.value = 'Hi ';
      textarea.focus();
      textarea.setSelectionRange(3, 3);
      window.__emojiDockInputEvents = 0;
      textarea.addEventListener('input', () => { window.__emojiDockInputEvents += 1; });
    });
    await frame.locator('#rightSendForm > #addEmojiButton').click();
    await frame.waitForFunction(() => {
      const picker = document.querySelector('emoji-dock-picker');
      return !!picker && !picker.classList.contains('displayNone') && getComputedStyle(picker).display !== 'none';
    }, undefined, { timeout: 5000 });
    const opened = await frame.evaluate(() => {
      const picker = document.querySelector('emoji-dock-picker');
      return {
        display: getComputedStyle(picker).display,
        width: picker.getBoundingClientRect().width,
        height: picker.getBoundingClientRect().height,
        searchFocused: picker.shadowRoot.activeElement === picker.search,
        searchValue: picker.search.value,
        options: picker.shadowRoot.querySelectorAll('button[data-emoji]').length,
      };
    });
    trace.open = opened;
    assert.notEqual(opened.display, 'none', 'picker visible after button click');
    assert.ok(opened.width >= 200 && opened.height >= 100, `picker rendered ${opened.width}x${opened.height}`);
    assert.equal(opened.searchFocused, true, 'picker search input focused on open');
    assert.equal(opened.searchValue, '', 'search input cleared on open');
    assert.equal(opened.options, 4, 'four local fixture emoji options rendered in shadow root');

    await frame.locator('emoji-dock-picker button[data-emoji="🎉"]').click();
    await waitUntil(async () => (await frame.locator('#send_textarea').inputValue()) === 'Hi 🎉', 5000, 50, 'emoji inserted at cursor');
    const after = await frame.evaluate(() => {
      const textarea = document.getElementById('send_textarea');
      const picker = document.querySelector('emoji-dock-picker');
      return {
        value: textarea.value,
        selectionStart: textarea.selectionStart,
        selectionEnd: textarea.selectionEnd,
        inputEvents: window.__emojiDockInputEvents,
        activeIsTextarea: document.activeElement === textarea,
        pickerOpen: !picker.classList.contains('displayNone'),
        pickerDisplay: getComputedStyle(picker).display,
        status: document.getElementById('emoji-dock-status-text').textContent,
        settings: SillyTavern.getContext().extensionSettings['emoji-dock'],
      };
    });
    trace.afterInsert = after;
    assert.equal(after.value, 'Hi 🎉', 'emoji inserted at the caret, preserving surrounding text');
    assert.equal(after.selectionStart, 5, 'caret moved after the inserted emoji');
    assert.equal(after.inputEvents, 1, 'exactly one bubbling input event dispatched');
    assert.equal(after.activeIsTextarea, true, 'focus returned to the sandbox textarea');
    assert.equal(after.pickerOpen, false, 'picker closes after selection');
    assert.equal(after.pickerDisplay, 'none', 'closed picker is display:none via global .displayNone');
    assert.ok(after.status.includes('inserted 1') && after.status.includes('last 🎉'), 'menu status chip reflects insertion');
    assert.deepEqual(after.settings, { lastEmoji: '🎉', inserted: 1, lastChatId: '' }, 'fixture mutated bridged extensionSettings');
    assert.equal(await page.locator('#addEmojiButton').count(), 0, 'extension UI stayed inside sandbox');
    assert.equal(await page.locator('emoji-dock-picker').count(), 0, 'shadow-DOM picker stayed inside sandbox');

    let persisted = null;
    await waitUntil(async () => {
      const res = await api(`/api/st-compat/extensions/${EXT_ID}/settings`);
      if (res.settings?.['emoji-dock']?.lastEmoji === '🎉' && res.settings?.['emoji-dock']?.inserted === 1) { persisted = res; return true; }
      return false;
    }, 8000, 100, 'backend persisted emoji-dock settings');
    await waitUntil(() => settingsSaves.some((item) => item.status === 200), 4000, 50, 'browser PUT settings 200 response');
    trace.saveAfterInsert = { status: settingsSaves.find((item) => item.status === 200)?.status, settings: persisted.settings };
    assert.deepEqual(persisted.settings, { 'emoji-dock': { lastEmoji: '🎉', inserted: 1, lastChatId: '' } }, 'backend stored fixture settings under emoji-dock');
    const state = await api('/api/st-compat/extensions');
    assert.ok(state.items.find((item) => item.id === EXT_ID).settingsBytes > 0, 'state reports non-zero settingsBytes');
    console.log(`    #send_textarea "Hi " -> "Hi 🎉" · input events=1 · picker hidden · backend settings=${JSON.stringify(persisted.settings)}`);
  });
  if (failures.length) return;

  await step('6. 宿主切换会话：桥把真实 chat_id_changed 事件与快照送达扩展，扩展经桥保存 lastChatId', async () => {
    const before = await frame.evaluate(() => ({ chatId: SillyTavern.getContext().chatId }));
    assert.ok(typeof before.chatId === 'string', 'initial bridged chatId is a string');
    newSessionId = await page.evaluate(async (charId) => {
      const created = await window.__itavern.session.createSession({ charId, title: 'ST 桥事件探针' });
      await window.__itavern.session.selectSession(created.id);
      return created.id;
    }, character.id);
    assert.ok(typeof newSessionId === 'string' && newSessionId.length > 0, 'new host session created through real store/API');
    assert.notEqual(newSessionId, before.chatId, 'host active session changed');
    await frame.waitForFunction(() => Array.isArray(window.__emojiDockEvents) && window.__emojiDockEvents.includes('chat_id_changed'), undefined, { timeout: 10000 });
    await waitUntil(async () => {
      const state = await frame.evaluate(() => ({ lastChatId: SillyTavern.getContext().extensionSettings['emoji-dock'].lastChatId, chatId: SillyTavern.getContext().chatId }));
      return state.lastChatId === newSessionId && state.chatId === newSessionId;
    }, 6000, 80, 'bridged context and extension settings updated to new chat id');
    const afterEvent = await readFrameState(frame);
    trace.afterChatEvent = { events: afterEvent.events, lastChatId: afterEvent.settings.lastChatId, chatId: afterEvent.context.chatId, status: afterEvent.status };
    assert.deepEqual(afterEvent.events, ['app_ready', 'chat_id_changed'], 'bridge delivered chat_id_changed after app_ready');
    assert.equal(afterEvent.context.chatId, newSessionId, 'snapshot updated SillyTavern.getContext().chatId');
    assert.equal(afterEvent.settings.lastChatId, newSessionId, 'extension listener received new chat id as event argument');
    assert.ok(afterEvent.status.includes(`chat ${newSessionId.slice(0, 8)}`), 'status chip shows chat id from bridge event');
    assert.equal(afterEvent.settings.inserted, 1, 'earlier setting retained after event');
    let persisted = null;
    await waitUntil(async () => {
      const res = await api(`/api/st-compat/extensions/${EXT_ID}/settings`);
      if (res.settings?.['emoji-dock']?.lastChatId === newSessionId) { persisted = res; return true; }
      return false;
    }, 8000, 100, 'backend persisted lastChatId from event handler');
    trace.saveAfterEvent = persisted.settings;
    assert.deepEqual(persisted.settings, { 'emoji-dock': { lastEmoji: '🎉', inserted: 1, lastChatId: newSessionId } }, 'event-driven settings save reached backend');
    console.log(`    host chatId ${before.chatId || '(empty)'} -> ${newSessionId.slice(0, 8)}… · events=${afterEvent.events.join(' -> ')} · settings persisted`);
  });
  if (failures.length) return;

  await step('7. 刷新宿主并重进「ST 扩展」：设置从后端恢复，脚手架/按钮重新挂载可用；截图', async () => {
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__itavern?.app?.loaded === true, undefined, { timeout: 18000 });
    await waitUntil(() => page.evaluate((id) => window.__itavern.plugins?.stLoaded === true && window.__itavern.plugins?.stItems?.some((item) => item.id === id && item.enabled), EXT_ID), 12000, 70, 'host store rehydrates enabled fixture after reload');
    assert.equal(await page.locator('#addEmojiButton').count(), 0, 'after reload extension UI still absent from host');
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
    assert.notEqual(secondNonce, firstNonce, 'nonce rotates across host reload');

    frame = await waitUntil(() => page.frames().find((candidate) => {
      try { return candidate !== page.mainFrame() && new URL(candidate.url()).pathname === FRAME_PATH; } catch { return false; }
    }), 10000, 60, 'reloaded compat iframe context');
    await frame.locator('#rightSendForm > #addEmojiButton').waitFor({ state: 'visible', timeout: 12000 });
    await frame.waitForFunction(() => window.__emojiDockReady === true && document.body.dataset.lastEvent === 'app_ready', undefined, { timeout: 10000 });
    await waitUntil(async () => {
      const state = await frame.evaluate(() => ({ saved: SillyTavern.getContext().extensionSettings['emoji-dock'], status: document.getElementById('emoji-dock-status-text')?.textContent || '' }));
      return state.saved?.lastEmoji === '🎉' && state.saved?.inserted === 1 && state.saved?.lastChatId === newSessionId && state.status.includes('inserted 1') && state.status.includes('last 🎉') && state.status.includes(`chat ${newSessionId.slice(0, 8)}`);
    }, 8000, 80, 'reloaded extension renders persisted settings');
    const reloaded = await readFrameState(frame);
    trace.reloaded = { ...reloaded, nonce: secondNonce };
    assert.equal(reloaded.storageError, '', 'reloaded frame still has an opaque-origin memory storage fallback');
    assert.equal(reloaded.meta.storage.mode, 'ephemeral-memory', 'reloaded bridge still reports ephemeral-memory storage');
    assert.equal(reloaded.parentError, 'SecurityError', 'reloaded frame still cannot read parent document');
    assert.equal(reloaded.meta.domScaffold, 'minimal-subset', 'reloaded bridge still reports minimal scaffold');
    assert.equal(reloaded.textarea.value, '', 'fresh frame textarea starts empty');
    assert.equal(reloaded.button.visible, true, 'fresh frame button is visible after reload');
    assert.deepEqual(reloaded.settings, { lastEmoji: '🎉', inserted: 1, lastChatId: newSessionId }, 'bridge init delivered backend-persisted settings');
    assert.ok(reloaded.status.includes('inserted 1') && reloaded.status.includes('last 🎉'), 'status chip rebuilt from persisted settings');
    assert.deepEqual(reloaded.events, ['app_ready'], 'reloaded frame receives APP_READY once');
    assert.equal(await page.locator('.v-st-runtime-error').count(), 0, 'no runtime error after reload');
    assert.equal(await page.locator('#addEmojiButton').count(), 0, 'reloaded extension UI still only in sandbox');

    await frame.locator('#rightSendForm > #addEmojiButton').click();
    await frame.waitForFunction(() => {
      const picker = document.querySelector('emoji-dock-picker');
      return !!picker && !picker.classList.contains('displayNone') && getComputedStyle(picker).display !== 'none';
    }, undefined, { timeout: 5000 });
    await sleep(300);
    await page.screenshot({ path: screenshotPath, fullPage: false });
    const stat = fs.statSync(screenshotPath);
    trace.screenshot = { path: screenshotPath, bytes: stat.size };
    assert.ok(stat.size > 20000, `screenshot exists and is non-trivial (${stat.size} bytes)`);
    console.log(`    reloaded: settings restored · scaffold/button remounted · nonce rotated ${firstNonce.slice(0, 8)}… -> ${secondNonce.slice(0, 8)}… · screenshot ${SCREENSHOT_NAME} (${stat.size} bytes)`);
  });
  if (failures.length) return;

  await step('8. 收尾：无页面/控制台错误；仅 1 次 resolve + 1 次 download 的本地夹具 GitHub 调用；未执行官方 bundle', async () => {
    const calls = readGitHubCalls();
    trace.githubCalls = calls;
    assert.equal(calls.length, 2, 'exactly two deterministic fixture GitHub calls: resolve + download');
    assert.deepEqual(calls.map((call) => call.op), ['resolve', 'download'], 'fixture client call order');
    assert.equal(calls[0].url, SOURCE_URL, 'fixture URL canonical');
    assert.equal(calls[1].commit, EXT_COMMIT, 'fixture download pinned to commit');
    assert.deepEqual(pageErrors, [], 'no uncaught page errors');
    assert.deepEqual(consoleErrors, [], 'no console errors');
    assert.equal(fs.existsSync(screenshotPath), true, 'screenshot artifact exists');
    assert.ok(fs.statSync(screenshotPath).size > 20000, 'screenshot has content');
    const probe = await request(`/st-extensions/${EXT_ID}/__compat__/frame.html?nonce=probe`);
    assert.equal(probe.status, 200, 'frame asset served for enabled extension');
    assert.ok(probe.text.includes('id="st-compat-st-dom"') && probe.text.includes('id="send_textarea"') && probe.text.includes('id="rightSendForm"'), 'served frame carries scaffold markup');
    const bridgeMarker = '/__compat__/bridge.js';
    assert.ok(probe.text.indexOf('id="st-compat-st-dom"') > 0 && probe.text.indexOf(bridgeMarker) > probe.text.indexOf('id="st-compat-st-dom"'), 'scaffold markup precedes the bridge module script in served HTML');
    trace.console = { pageErrors: pageErrors.length, consoleErrors: consoleErrors.length };
    console.log(`    browser=${trace.browserVersion} · app=${trace.appVersion} · fixture GitHub calls=${calls.length} · pageErrors=${pageErrors.length} · consoleErrors=${consoleErrors.length}`);
    console.log(`    official SillyTavern/Extension-EmojiPicker pin ${OFFICIAL_PIN}: inspected only, NOT executed by this test; this test ran the authored local fixture.`);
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
console.log(`\nST compat real-shaped Edge E2E: ${passed}/${results.length} steps passed, ${failures.length} failure(s)`);
if (failures.length) {
  for (const failure of failures) console.error(`  failure: ${failure.split('\n')[0]}`);
  process.exitCode = 1;
} else if (passed > 0) {
  console.log(`  screenshot: ${screenshotPath}`);
  console.log('  backend: in-process deterministic fixture GitHub client only; no real network or production data used');
  console.log('  fixture: authored local Emoji Dock shaped like ST Extension-EmojiPicker; official bundle not executed');
}
