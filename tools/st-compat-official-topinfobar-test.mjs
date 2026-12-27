#!/usr/bin/env node
/**
 * Real official SillyTavern/Extension-TopInfoBar E2E for the commit-pinned topinfobar-chat-actions adapter.
 * Official bytes are downloaded/hash-checked/extracted only in a temp dir and removed on cleanup.
 * Real backend + rebuilt dist + real headless Edge. Actions are real: official sidebar/new-chat controls drive a
 * strict nonce-authenticated host RPC over existing ITavern sessions; official search highlights a read-only mirror.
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
const REPO = 'Extension-TopInfoBar';
const COMMIT = '5e7a723a46cb0cf9bc8c7cf24e63c6f707821025';
const VERSION = '1.0.0';
const SOURCE_URL = `https://github.com/${OWNER}/${REPO}`;
const TARBALL_URL = `https://codeload.github.com/${OWNER}/${REPO}/tar.gz/${COMMIT}`;
const TARBALL_SHA256 = '8b393916d2354fa5a6e7f1dc3a3b17b10d48301b864d8cee9fcec4611c38c80c';
const FILE_SHA256 = {
  'manifest.json': '6219e7d0b25cb78b1117e37be76e8c75b33631140647fe27eb0c52a3874f9d06',
  'index.js': '863c3190990d5982516bf51c422702da34365d378d093798b2edf7860b1cb1cf',
  'jquery-highlight.js': 'ed7a3024cdd563858125296ad8de5c0065eb2a20c886142dd4ca755dee465071',
  'style.css': '49610fc09e75a69d3bb79fca9df061df1bf6fc4a0299de29c33cbbdf4b9ace2a',
};
const EXT_ID = 'st-sillytavern-extension-topinfobar';
const FRAME_PATH = `/st-extensions/${EXT_ID}/__compat__/frame.html`;
const SCREENSHOT_NAME = 'st-topinfobar-chat-actions.png';

const results = [];
const failures = [];
const trace = {};
const backendLog = [];
let backend = null;
let browser = null;
let tempDir = '';
let base = '';
let screenshotPath = '';

async function step(name, fn) {
  const startedAt = Date.now();
  try { await fn(); results.push({ name, ok: true }); console.log(`  [PASS] ${name} (${Date.now() - startedAt}ms)`); }
  catch (err) { results.push({ name, ok: false }); failures.push(`${name}: ${err?.message || err}`); console.log(`  [FAIL] ${name} (${Date.now() - startedAt}ms)\n    ${String(err?.stack || err).split('\n').slice(0, 12).join('\n    ')}`); }
}
async function waitUntil(fn, timeout = 12000, interval = 60, label = 'condition') {
  const end = Date.now() + timeout; let last;
  while (Date.now() < end) { try { last = await fn(); if (last) return last; } catch (err) { last = err; } await sleep(interval); }
  throw new Error(`Timeout waiting for ${label} (last=${last?.message || JSON.stringify(last)})`);
}
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); s.on('error', reject); });
async function api(pathname, opts = {}) {
  const res = await fetch(base.replace(/\/$/, '') + pathname, { ...opts, headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) } });
  const text = await res.text(); let data; try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
  if (!res.ok) throw new Error(`API ${pathname} -> HTTP ${res.status}: ${text.slice(0, 500)}`); return data;
}
const post = (pathname, body) => api(pathname, { method: 'POST', body: JSON.stringify(body) });

async function cleanup() {
  const errors = [];
  if (browser) { try { await browser.close(); } catch (err) { errors.push(`browser: ${err?.message || err}`); } browser = null; }
  if (backend && backend.exitCode === null) {
    try { const exited = once(backend, 'exit'); backend.kill(); await Promise.race([exited, sleep(5000)]); if (backend.exitCode === null) { backend.kill('SIGKILL'); await Promise.race([once(backend, 'exit'), sleep(2000)]); } } catch (err) { errors.push(`backend: ${err?.message || err}`); }
  }
  backend = null;
  if (tempDir && fs.existsSync(tempDir)) { try { fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 }); if (fs.existsSync(tempDir)) throw new Error('temp dir still exists'); console.log(`  [cleanup] temp dir removed (including extracted official TopInfoBar bytes): ${tempDir}`); } catch (err) { errors.push(`temp: ${err?.message || err}`); } }
  if (errors.length) { failures.push(`cleanup: ${errors.join('; ')}`); console.log(`  [FAIL] cleanup: ${errors.join('; ')}`); } else console.log('  [cleanup] Edge closed, fixture backend stopped, temp dir removed');
}

async function prepareOfficialRoot() {
  const cached = process.env.ST_TOPINFO_OFFICIAL_TARBALL || '';
  const tarballPath = cached || path.join(tempDir, `Extension-TopInfoBar-${COMMIT}.tar.gz`);
  let bytes = null;
  if (cached) bytes = fs.readFileSync(cached);
  else {
    let lastError = null;
    for (let attempt = 1; attempt <= 3 && !bytes; attempt += 1) {
      try { const res = await fetch(TARBALL_URL, { redirect: 'follow', headers: { 'User-Agent': 'ITavern-STCompat-OfficialTopInfoBarE2E' } }); if (!res.ok) throw new Error(`HTTP ${res.status}`); bytes = Buffer.from(await res.arrayBuffer()); }
      catch (error) { lastError = error; if (attempt < 3) await sleep(500 * attempt); }
    }
    if (!bytes) throw new Error(`could not download pinned official tarball: ${lastError?.message || lastError}`);
    fs.writeFileSync(tarballPath, bytes);
  }
  const tarballHash = sha256(bytes);
  if (tarballHash !== TARBALL_SHA256) throw new Error(`pinned tarball hash mismatch: ${tarballHash}`);
  const extractDir = path.join(tempDir, 'official-extracted'); fs.mkdirSync(extractDir, { recursive: true });
  const extraction = spawnSync(PYTHON, ['-c', 'import sys,tarfile; t=tarfile.open(sys.argv[1]); t.extractall(sys.argv[2]); t.close()', tarballPath, extractDir], { encoding: 'utf8', windowsHide: true });
  if (extraction.status !== 0) throw new Error(`official tarball extraction failed: ${extraction.stderr || extraction.error}`);
  const top = fs.readdirSync(extractDir, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  if (top.length !== 1) throw new Error('official tarball must contain one top directory');
  const root = path.join(extractDir, top[0].name);
  for (const [rel, expected] of Object.entries(FILE_SHA256)) { const actual = sha256(fs.readFileSync(path.join(root, ...rel.split('/')))); if (actual !== expected) throw new Error(`official ${rel} hash mismatch: ${actual}`); }
  return { root, tarballBytes: bytes.length, tarballHash };
}

async function readFrameState(frame) {
  return frame.evaluate(() => {
    const ad = window.__ITA_ST_COMPAT_ADAPTER__ || null;
    const iconIds = ['extensionTopBarToggleSidebar','extensionTopBarToggleConnectionProfiles','extensionTopBarChatManager','extensionTopBarNewChat','extensionTopBarRenameChat','extensionTopBarDeleteChat','extensionTopBarCloseChat'];
    const icons = Object.fromEntries(iconIds.map((id) => { const el = document.getElementById(id); if (!el) return [id, null]; const rect = el.getBoundingClientRect(); return [id, { title: el.title, visible: rect.width > 0 && rect.height > 0, width: rect.width, height: rect.height, classes: el.className, ariaDisabled: el.getAttribute('aria-disabled'), unsupported: el.getAttribute('data-st-adapter-unsupported'), supported: el.getAttribute('data-st-adapter-supported'), glyph: getComputedStyle(el, '::before').content }]; }));
    const chatName = document.getElementById('extensionTopBarChatName');
    const search = document.getElementById('extensionTopBarSearchInput');
    const bar = document.getElementById('extensionTopBar');
    const sidebar = document.getElementById('extensionSideBar');
    let parentError = ''; try { void window.parent.document; } catch (e) { parentError = e.name; }
    return {
      origin: window.origin, parentError, profile: window.__ITA_ST_COMPAT__?.adapterProfile, metaJquery: window.__ITA_ST_COMPAT__?.jquery,
      metaVirtualKeys: Object.keys(window.__ITA_ST_COMPAT__?.virtualModules || {}),
      bar: bar ? { exists: true, visible: bar.getBoundingClientRect().height > 0, height: bar.getBoundingClientRect().height, parentId: bar.parentElement?.id, childIds: Array.from(bar.children).map((el) => el.id) } : null,
      icons,
      chatName: chatName ? { disabled: chatName.disabled, value: chatName.value, options: Array.from(chatName.options).map((o) => o.textContent) } : null,
      search: search ? { present: true, type: search.type, placeholder: search.placeholder } : null,
      mirror: Array.from(document.querySelectorAll('#chat .mes')).map((row) => ({ id: row.getAttribute('mesid'), text: row.querySelector('.mes_text')?.textContent || '' })),
      marks: Array.from(document.querySelectorAll('#chat .mes_text mark.highlight')).map((el) => el.textContent),
      sidebar: sidebar ? { exists: true, visible: sidebar.classList.contains('visible'), items: Array.from(sidebar.querySelectorAll('.sideBarItem')).map((item) => ({ name: item.querySelector('.chatName')?.textContent || '', selected: item.classList.contains('selected'), preview: item.querySelector('.chatMessage')?.textContent || '' })) } : null,
      adapter: ad ? JSON.parse(JSON.stringify({ profile: ad.profile, mode: ad.mode, labels: ad.labels, chats: ad.chats, mirrorMessages: ad.mirrorMessages, rpcCalls: ad.rpcCalls, unsupportedIcons: ad.unsupportedIcons, supportedIcons: ad.supportedIcons, newChatClicks: ad.newChatClicks, gateApplied: ad.gateApplied, lastRpcError: ad.lastRpcError, supportedActions: ad.supportedActions })) : null,
    };
  });
}

async function run() {
  console.log('\nITavern ST compatibility - REAL official SillyTavern/Extension-TopInfoBar E2E (commit-pinned chat-actions adapter)');
  if (!EDGE) throw new Error('No Edge/Chromium executable found. Set BROWSER_PATH to a Chromium-based browser.');
  fs.mkdirSync(path.join(ROOT, 'screenshots'), { recursive: true });
  screenshotPath = path.join(ROOT, 'screenshots', SCREENSHOT_NAME);
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lin-tavern-official-topinfobar-'));
  const dataDir = path.join(tempDir, 'data'); const packageDir = path.join(tempDir, 'plugin-packages'); fs.mkdirSync(packageDir, { recursive: true });

  let ids = null;
  await step('1. 下载/校验/临时解压官方 TopInfoBar；真实后端种入两个角色与三个真实会话（当前角色两会话、另一角色一会话）', async () => {
    const official = await prepareOfficialRoot();
    trace.official = { owner: OWNER, repo: REPO, commit: COMMIT, version: VERSION, tarballBytes: official.tarballBytes, tarballSha256: official.tarballHash };
    console.log(`    pinned ${OWNER}/${REPO}@${COMMIT.slice(0, 10)} v${VERSION} · tarball ${official.tarballBytes} bytes sha256=${official.tarballHash.slice(0, 16)}… · temp only`);
    const port = await freePort(); base = `http://127.0.0.1:${port}/`;
    backend = spawn(PYTHON, ['-u', path.join(ROOT, 'tools', 'st-compat-real-fixture-server.py'), '--port', String(port), '--data-dir', dataDir, '--site-dir', path.join(ROOT, 'dist'), '--package-dir', packageDir, '--fixture-root', official.root, '--owner', OWNER, '--repo', REPO, '--commit', COMMIT], { cwd: ROOT, env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const capture = (chunk) => { for (const line of String(chunk).split(/\r?\n/)) { if (line.trim()) backendLog.push(line); if (backendLog.length > 200) backendLog.shift(); } };
    backend.stdout?.on('data', capture); backend.stderr?.on('data', capture);
    await waitUntil(async () => { const res = await fetch(`${base}api/health`).catch(() => null); return res && res.ok && (await res.json()).ok; }, 20000, 120, 'backend health');
    const charA = await post('/api/characters', { id: 'topinfo-char-a', name: '灯塔旅人', description: '旧港的旅人。', firstMes: '雨落在灯塔上。', bookIds: [], tags: [] });
    const charB = await post('/api/characters', { id: 'topinfo-char-b', name: '别角旅人', description: '另一个角色。', firstMes: '别的故事。', bookIds: [], tags: [] });
    const other = await post('/api/sessions', { charId: charB.id, title: '别角会话' });
    await post(`/api/sessions/${other.id}/messages`, { role: 'user', content: '别角秘密：这段不应出现在当前角色列表。' });
    await post(`/api/sessions/${other.id}/messages`, { role: 'assistant', content: '别角回复。' });
    const rain = await post('/api/sessions', { charId: charA.id, title: '雨夜来客' });
    await post(`/api/sessions/${rain.id}/messages`, { role: 'user', content: '风暴将至，米拉关上了窗。' });
    await post(`/api/sessions/${rain.id}/messages`, { role: 'assistant', content: '灯塔的光穿过风暴照到海面。' });
    const lighthouse = await post('/api/sessions', { charId: charA.id, title: '灯塔旧事' });
    await post(`/api/sessions/${lighthouse.id}/messages`, { role: 'user', content: '我抵达旧港，灯塔在雨里亮着。' });
    await post(`/api/sessions/${lighthouse.id}/messages`, { role: 'assistant', content: '守灯人米拉在灯塔门口等你。' });
    ids = { charA: charA.id, charB: charB.id, lighthouse: lighthouse.id, rain: rain.id, other: other.id };

    const record = await post('/api/st-compat/install-link', { url: SOURCE_URL, ref: COMMIT });
    assert.equal(record.id, EXT_ID); assert.equal(record.enabled, true, 'audited TopInfoBar adapter is enabled'); assert.equal(record.compatibility.level, 'ready');
    assert.equal(record.name, 'Chat Top Bar'); assert.equal(record.version, VERSION); assert.equal(record.author, 'Cohee1207');
    assert.deepEqual(record.compatibility.issues, []);
    const codes = record.compatibility.warnings.map((w) => w.code);
    assert.ok(codes.includes('adapter-topinfobar-experimental')); assert.equal(codes.filter((c) => c === 'st-virtual-module-shim').length, 5, 'only the profile-scoped virtual helper modules are imported');
    assert.ok(codes.includes('opaque-origin-localstorage'), 'localStorage use is labelled as ephemeral fallback');
    const adapter = record.compatibility.adapter;
    assert.equal(adapter.profile, 'topinfobar-chat-actions'); assert.equal(adapter.mode, 'experimental-chat-actions'); assert.equal(adapter.upstreamCommit, COMMIT);
    assert.deepEqual(adapter.capabilities, { topBar: true, chatList: true, switchChat: true, newChat: true, searchReadOnlyMirror: true, renameChat: false, deleteChat: false, closeChat: false, chatManager: false, connectionProfiles: false });
    trace.installed = { id: record.id, enabled: record.enabled, adapter, warnings: codes };
    trace.seed = { sessions: 3, currentCharacterSessions: 2, otherCharacterSessions: 1 };
  });
  if (failures.length) return;

  let page = null; let frame = null;
  const pageErrors = []; const consoleErrors = []; const frameRequests = [];
  let firstState = null;

  await step('2. 进入「ST 扩展」：官方 TopInfoBar 原样渲染（7 个官方图标），只读镜像当前会话；5 个未支持控件带禁用标记；无运行/控制台错误', async () => {
    browser = await chromium.launch({ executablePath: EDGE, headless: true, args: ['--disable-gpu'] });
    const context = await browser.newContext({ viewport: { width: 1500, height: 1000 }, deviceScaleFactor: 1 });
    page = await context.newPage(); page.setDefaultTimeout(15000);
    page.on('pageerror', (error) => pageErrors.push(String(error.stack || error)));
    page.on('console', (message) => { if (message.type() === 'error') consoleErrors.push(message.text()); });
    page.on('request', (req) => { try { const url = new URL(req.url()); if (url.pathname.startsWith(`/st-extensions/${EXT_ID}/`) || req.url().includes('__compat__')) frameRequests.push({ path: url.pathname, type: req.resourceType() }); } catch { /* ignore */ } });
    trace.browserVersion = await browser.version();
    await page.goto(base, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__itavern?.app?.loaded === true, undefined, { timeout: 18000 });
    trace.appVersion = await page.evaluate(() => window.__itavern.app.version);
    await page.evaluate(async (sid) => { await window.__itavern.session.selectSession(sid); if (window.__itavern.chat) window.__itavern.chat.fullscreen = false; }, ids.lighthouse);
    await page.waitForFunction((sid) => window.__itavern.session.activeId === sid && window.__itavern.session.loading === false, ids.lighthouse, { timeout: 10000 });
    await page.waitForFunction(() => { const el = document.querySelector('.ws-tab[data-id="compat"]'); return el && getComputedStyle(el).display !== 'none'; }, undefined, { timeout: 8000 });
    await page.locator('.ws-tab[data-id="compat"]').click();
    await page.waitForFunction(() => window.__itavern.app.view === 'compat', undefined, { timeout: 8000 });
    const iframe = page.locator(`iframe[data-st-frame="${EXT_ID}"]`); await iframe.waitFor({ state: 'visible', timeout: 10000 });
    assert.equal(await iframe.getAttribute('sandbox'), 'allow-scripts');
    frame = await waitUntil(() => page.frames().find((candidate) => { try { return candidate !== page.mainFrame() && new URL(candidate.url()).pathname === FRAME_PATH; } catch { return false; } }), 10000, 60, 'official TopInfoBar iframe');
    await frame.locator('#extensionTopBar').waitFor({ state: 'visible', timeout: 15000 });
    await frame.waitForFunction(() => {
      const ad = window.__ITA_ST_COMPAT_ADAPTER__; const chatName = document.getElementById('extensionTopBarChatName');
      return !!ad && ad.gateApplied === true && !!chatName && chatName.disabled === false && chatName.options.length >= 2;
    }, undefined, { timeout: 10000 });
    firstState = await readFrameState(frame); trace.firstRun = firstState;
    assert.equal(firstState.origin, 'null'); assert.equal(firstState.parentError, 'SecurityError');
    assert.equal(firstState.profile, 'topinfobar-chat-actions');
    assert.equal(firstState.metaJquery, 'topinfobar-scoped-find-each-highlight-subset');
    assert.deepEqual(firstState.metaVirtualKeys.sort(), ['/constants.js', '/group-chats.js', '/i18n.js', '/script.js', '/utils.js']);
    assert.equal(firstState.bar.exists, true); assert.equal(firstState.bar.visible, true); assert.equal(firstState.bar.parentId, 'sheld');
    assert.deepEqual(firstState.bar.childIds, ['extensionTopBarToggleSidebar','extensionTopBarToggleConnectionProfiles','extensionTopBarChatName','extensionTopBarSearchInput','extensionTopBarChatManager','extensionTopBarNewChat','extensionTopBarRenameChat','extensionTopBarDeleteChat','extensionTopBarCloseChat']);
    const titles = { extensionTopBarToggleSidebar: 'Toggle sidebar', extensionTopBarNewChat: 'New chat' };
    for (const id of ['extensionTopBarToggleSidebar','extensionTopBarToggleConnectionProfiles','extensionTopBarChatManager','extensionTopBarNewChat','extensionTopBarRenameChat','extensionTopBarDeleteChat','extensionTopBarCloseChat']) {
      assert.ok(firstState.icons[id], `${id} rendered`); assert.equal(firstState.icons[id].visible, true, `${id} visible`); assert.notEqual(firstState.icons[id].glyph, 'none', `${id} fallback glyph visible`);
      if (titles[id]) assert.equal(firstState.icons[id].title, titles[id], `${id} official title preserved for supported action`);
    }
    for (const id of ['extensionTopBarToggleConnectionProfiles','extensionTopBarChatManager','extensionTopBarRenameChat','extensionTopBarDeleteChat','extensionTopBarCloseChat']) {
      assert.ok(firstState.icons[id].classes.includes('not-in-chat') && firstState.icons[id].classes.includes('st-adapter-unsupported'), `${id} disabled`); assert.equal(firstState.icons[id].ariaDisabled, 'true'); assert.ok(firstState.icons[id].title.startsWith('Unsupported in ITavern:')); assert.ok(firstState.icons[id].unsupported);
    }
    for (const id of ['extensionTopBarToggleSidebar','extensionTopBarNewChat']) { assert.equal(firstState.icons[id].supported, 'true'); assert.equal(firstState.icons[id].unsupported, null); }
    assert.deepEqual(firstState.adapter.supportedIcons, ['extensionTopBarToggleSidebar','extensionTopBarNewChat']);
    assert.equal(firstState.adapter.unsupportedIcons.length, 5);
    assert.equal(firstState.adapter.profile, 'topinfobar-chat-actions'); assert.equal(firstState.adapter.mode, 'experimental-chat-actions'); assert.equal(firstState.adapter.gateApplied, true);
    assert.deepEqual(firstState.adapter.supportedActions, ['chats.list','chats.open','chats.create']);
    assert.ok(firstState.adapter.rpcCalls.length >= 2 && firstState.adapter.rpcCalls.every((a) => a === 'chats.list')); assert.equal(firstState.adapter.lastRpcError, '');
    assert.equal(firstState.chatName.disabled, false);
    assert.deepEqual(firstState.chatName.options, ['灯塔旧事','雨夜来客'], 'chat dropdown lists only real sessions for the active character (official localeCompare order)');
    assert.equal(firstState.chatName.value, '灯塔旧事', 'current session title is shown by official getCurrentChatId path');
    assert.equal(firstState.search.present, true); assert.equal(firstState.search.type, 'search');
    assert.deepEqual(firstState.mirror.map((row) => row.text), ['我抵达旧港，灯塔在雨里亮着。','守灯人米拉在灯塔门口等你。'], 'read-only mirror shows real committed messages of active session only');
    assert.equal(firstState.adapter.mirrorMessages, 2);
    assert.equal(JSON.stringify(firstState).includes('别角秘密') || JSON.stringify(firstState).includes('风暴将至'), false, 'other-character and other-session contents are not in frame');
    assert.equal(await page.locator('#extensionTopBar').count(), 0, 'official bar exists only inside sandbox');
    assert.equal(await page.locator('.v-st-runtime-error').count(), 0);
    assert.ok(frameRequests.length >= 5 && frameRequests.every((r) => r.path.startsWith(`/st-extensions/${EXT_ID}/`)), 'iframe loads only its own scoped assets');
    assert.equal(frameRequests.some((r) => r.path.startsWith('/api/')), false, 'iframe makes no direct host API request; actions use nonce RPC');
    console.log('    official TopInfoBar visible · 7 icons (2 supported, 5 visibly disabled) · dropdown [雨夜来客, 灯塔旧事] · mirror=2 active-session messages · no API/console/page errors');
  });
  if (failures.length) return;

  await step('3. 点击官方侧栏按钮：populateSideBar 经宿主 RPC 列出当前角色的真实 ITavern 会话并高亮当前项；截图', async () => {
    await frame.locator('#extensionTopBarToggleSidebar').click();
    await frame.waitForFunction(() => { const sidebar = document.getElementById('extensionSideBar'); const items = sidebar ? sidebar.querySelectorAll('.sideBarItem') : []; return !!sidebar && sidebar.classList.contains('visible') && items.length === 2; }, undefined, { timeout: 10000 });
    const state = await readFrameState(frame);
    assert.deepEqual(state.sidebar.items.map((i) => i.name), ['雨夜来客','灯塔旧事']);
    assert.equal(state.sidebar.items.filter((i) => i.selected).length, 1); assert.equal(state.sidebar.items.find((i) => i.selected).name, '灯塔旧事');
    assert.ok(state.sidebar.items.some((i) => i.preview.includes('风暴将至') || i.preview.includes('灯塔的光穿过风暴')));
    assert.ok(state.adapter.rpcCalls.includes('chats.list')); assert.equal(state.adapter.rpcCalls.includes('chats.open'), false);
    await sleep(200); await page.screenshot({ path: screenshotPath, fullPage: false }); const stat = fs.statSync(screenshotPath); trace.screenshot = { bytes: stat.size };
    assert.ok(stat.size > 20000); trace.sidebar = { items: state.sidebar.items, open: true };
    console.log(`    official sidebar opened with real ITavern sessions [雨夜来客, 灯塔旧事] · selected=灯塔旧事 · only chats.list RPC so far · screenshot ${stat.size} bytes`);
  });
  if (failures.length) return;

  await step('4. 点击官方侧栏中的另一真实会话“雨夜来客”：宿主活动的 ITavern 会话确实切换，frame 镜像与官方下拉同步更新', async () => {
    const target = frame.locator('.sideBarItem').filter({ hasText: '雨夜来客' }).first();
    await target.click();
    await waitUntil(async () => (await page.evaluate(() => window.__itavern.session.activeId)) === ids.rain, 8000, 80, 'host active session switched to rain');
    const hostState = await page.evaluate(() => ({ activeId: window.__itavern.session.activeId, title: window.__itavern.session.activeSession?.title }));
    assert.equal(hostState.activeId, ids.rain); assert.equal(hostState.title, '雨夜来客');
    await frame.waitForFunction((expected) => { const chatName = document.getElementById('extensionTopBarChatName'); const rows = Array.from(document.querySelectorAll('#chat .mes_text')).map((el) => el.textContent); return !!chatName && chatName.value === expected && rows.length === 2 && rows[0].includes('风暴将至'); }, '雨夜来客', { timeout: 10000 });
    const state = await readFrameState(frame);
    assert.ok(state.adapter.rpcCalls.includes('chats.open'));
    assert.deepEqual(state.mirror.map((row) => row.text), ['风暴将至，米拉关上了窗。','灯塔的光穿过风暴照到海面。']);
    assert.equal(state.chatName.value, '雨夜来客'); assert.equal(state.adapter.labels[ids.rain], '雨夜来客');
    assert.equal(state.adapter.lastRpcError, '');
    trace.switchSession = { from: '灯塔旧事', to: '雨夜来客', hostActiveId: hostState.activeId, frameChatName: state.chatName.value, mirror: state.mirror.map((r) => r.text), rpcCalls: state.adapter.rpcCalls };
    console.log('    clicked official sidebar item 雨夜来客 -> host session.activeId=' + hostState.activeId + ' · frame title/mirror synchronized · RPC chats.open recorded');
  });
  if (failures.length) return;

  await step('5. 官方搜索框输入“风暴”：本地 jQuery highlight 插件仅在只读镜像中标记命中，清空后恢复；不写宿主', async () => {
    const hostBefore = await page.evaluate(() => window.__itavern.session.messages.map((m) => m.candidates?.[m.activeSwipe] || '').join('\n'));
    const search = frame.locator('#extensionTopBarSearchInput'); await search.fill('风暴');
    await frame.waitForFunction(() => document.querySelectorAll('#chat .mes_text mark.highlight').length >= 2, undefined, { timeout: 6000 });
    const state = await readFrameState(frame);
    assert.ok(state.marks.length >= 2); assert.ok(state.marks.every((text) => text === '风暴'), 'only exact query terms highlighted');
    assert.equal(state.mirror.length, 2); assert.ok(state.mirror[0].text.includes('风暴将至') && state.mirror[1].text.includes('穿过风暴'));
    await search.fill('');
    await frame.waitForFunction(() => document.querySelectorAll('#chat .mes_text mark.highlight').length === 0, undefined, { timeout: 6000 });
    const cleared = await readFrameState(frame);
    assert.deepEqual(cleared.mirror.map((r) => r.text), ['风暴将至，米拉关上了窗。','灯塔的光穿过风暴照到海面。'], 'unhighlight restores original mirrored text');
    const hostAfter = await page.evaluate(() => window.__itavern.session.messages.map((m) => m.candidates?.[m.activeSwipe] || '').join('\n'));
    assert.equal(hostAfter, hostBefore, 'search never mutates host chat content');
    assert.equal(hostAfter.includes('<mark'), false);
    trace.search = { marked: state.marks.length, cleared: true, readOnly: true };
    console.log(`    official search highlighted ${state.marks.length} × “风暴” via local jquery-highlight · cleared restored text · host messages unchanged`);
  });
  if (failures.length) return;

  await step('6. 点击官方“New chat”图标：经受限 RPC 在 ITavern 真实创建并切换到新会话；官方标题与镜像随宿主快照更新', async () => {
    const before = await api('/api/sessions');
    await frame.locator('#extensionTopBarNewChat').click();
    await waitUntil(async () => { const state = await frame.evaluate(() => JSON.parse(JSON.stringify(window.__ITA_ST_COMPAT_ADAPTER__))); return state.newChatClicks === 1 && state.rpcCalls.includes('chats.create') && state.lastRpcError === ''; }, 8000, 80, 'official new-chat click reached host RPC');
    const activeId = await waitUntil(async () => { const current = await page.evaluate(() => window.__itavern.session.activeId); return current && current !== ids.lighthouse && current !== ids.rain && current !== ids.other ? current : null; }, 8000, 80, 'host switched to newly created session');
    const after = await api('/api/sessions'); assert.equal(after.items.length, before.items.length + 1, 'real new ITavern session persisted');
    const created = after.items.find((s) => s.id === activeId); assert.ok(created); assert.equal(created.charId, ids.charA); assert.equal(created.title, '灯塔旅人', 'adapter-created chats use the standard role-card title policy');
    await frame.waitForFunction((expected) => { const chatName = document.getElementById('extensionTopBarChatName'); return !!chatName && chatName.value === expected && document.querySelectorAll('#chat .mes').length === 0; }, created.title, { timeout: 10000 });
    const state = await readFrameState(frame); assert.equal(state.chatName.value, created.title); assert.equal(state.mirror.length, 0); assert.equal(state.adapter.newChatClicks, 1);
    trace.newChat = { createdId: activeId, createdTitle: created.title, hostActiveId: activeId, frameTitle: state.chatName.value, persistedSessions: after.items.length, rpcCalls: state.adapter.rpcCalls };
    console.log(`    official New chat -> real ITavern session ${activeId} “${created.title}” persisted and selected · frame title updated · mirror reset to 0`);
    ids.created = activeId; ids.createdTitle = created.title;
  });
  if (failures.length) return;

  await step('7. 未支持的官方控件被明确禁用：逐个强制点击 Rename/Delete/Close/ChatManager/ConnectionProfiles 不产生 RPC、不删除/改名会话、不抛错', async () => {
    await sleep(450); // allow the official post-chat-change async chat-name/sidebar refresh to settle
    if (await frame.locator('#extensionSideBar.visible').count()) {
      await frame.locator('#extensionSideBar .dragClose').click();
      await frame.waitForFunction(() => !document.getElementById('extensionSideBar')?.classList.contains('visible'), undefined, { timeout: 5000 });
      await sleep(150);
    }
    const before = await api('/api/sessions'); const beforeState = await readFrameState(frame); const rpcBefore = [...beforeState.adapter.rpcCalls];
    const mutationsBefore = rpcBefore.filter((a) => a === 'chats.open' || a === 'chats.create').length;
    for (const id of ['extensionTopBarToggleConnectionProfiles','extensionTopBarChatManager','extensionTopBarRenameChat','extensionTopBarDeleteChat','extensionTopBarCloseChat']) {
      const el = frame.locator(`#${id}`); assert.equal((await el.getAttribute('aria-disabled')), 'true');
      await el.click({ force: true }); await sleep(120);
    }
    const after = await api('/api/sessions'); const afterState = await readFrameState(frame);
    assert.deepEqual(after.items.map((s) => [s.id, s.title]), before.items.map((s) => [s.id, s.title]), 'unsupported controls cannot delete or rename sessions');
    const afterCalls = afterState.adapter.rpcCalls;
    const mutationsAfter = afterCalls.filter((a) => a === 'chats.open' || a === 'chats.create').length;
    assert.equal(mutationsAfter, mutationsBefore, `unsupported controls issue no session-mutating RPC (before=${JSON.stringify(rpcBefore)} after=${JSON.stringify(afterCalls)})`);
    assert.ok(afterCalls.every((a) => afterState.adapter.supportedActions.includes(a)), 'only whitelisted RPC actions ever occur');
    assert.equal(afterState.adapter.newChatClicks, 1, 'unsupported clicks did not create a chat');
    assert.equal(afterState.adapter.lastRpcError, ''); assert.equal(await page.locator('.v-st-runtime-error').count(), 0);
    trace.unsupported = { clicked: 5, sessionRpcDelta: 0, rpcCallsBefore: rpcBefore, rpcCallsAfter: afterCalls, sessionsUnchanged: true };
    console.log('    force-clicked all 5 unsupported icons -> 0 session-mutating RPC calls, 0 session mutations, no runtime errors');
  });
  if (failures.length) return;

  await step('8. 收尾：真实 Edge 全程 pageErrors=0、consoleErrors=0；iframe 仅请求自身静态资产；官方字节只在临时目录并已清理', async () => {
    trace.console = { pageErrors: pageErrors.length, consoleErrors: consoleErrors.length };
    assert.deepEqual(pageErrors, []); assert.deepEqual(consoleErrors, []);
    assert.ok(frameRequests.length >= 10); assert.ok(frameRequests.every((r) => r.path.startsWith(`/st-extensions/${EXT_ID}/`))); assert.equal(frameRequests.some((r) => r.path.startsWith('/api/')), false);
    assert.equal(fs.existsSync(screenshotPath), true); assert.ok(fs.statSync(screenshotPath).size > 20000);
    assert.equal(JSON.stringify(trace).includes('__itavern'), false, 'diagnostic trace contains no host store references');
    console.log(`    browser=${trace.browserVersion} · app=${trace.appVersion} · official=${OWNER}/${REPO}@${COMMIT.slice(0, 10)} v${VERSION} · iframeRequests=${frameRequests.length} all scoped static · pageErrors=0 · consoleErrors=0`);
    console.log(`    official code lived only in temp dir; no upstream bytes committed. Screenshot: ${SCREENSHOT_NAME}`);
  });
}

let setupError = null;
try { await run(); } catch (err) { setupError = err; failures.push(`harness: ${err?.stack || err}`); console.error(`[FAIL] harness setup: ${err?.stack || err}`); } finally { await cleanup(); }
if (failures.length && backendLog.length) { console.error('\n--- last fixture backend log lines ---'); for (const line of backendLog.slice(-22)) console.error(`  ${line}`); console.error('--- end backend log ---'); }
const passed = results.filter((item) => item.ok).length;
console.log(`\nST compat OFFICIAL TopInfoBar Edge E2E: ${passed}/${results.length} steps passed, ${failures.length} failure(s)`);
if (failures.length) { for (const failure of failures) console.error(`  failure: ${failure.split('\n')[0]}`); process.exitCode = 1; } else if (passed > 0) { console.log(`  screenshot: ${screenshotPath}`); console.log(`  official upstream pinned at ${OWNER}/${REPO}@${COMMIT} v${VERSION}; downloaded to temp only, no official bytes committed`); }
