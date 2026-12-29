#!/usr/bin/env node
/**
 * Real Edge + real backend progressive-bootstrap acceptance.
 * Seeds a synthetic character whose extensions exceed 2MB, then verifies chat paints before full catalogs,
 * real measured stages are shown, background catalogs hydrate, failures stay non-fatal, and older/flaky servers fall back.
 * Run: node tools/progressive-loading-e2e.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EDGE = [process.env.BROWSER_PATH, 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].filter(Boolean).find((p) => fs.existsSync(p));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const results = []; const failures = [];
let backend = null; let browser = null; let base = ''; let backendLog = '';
const HEAVY_BYTES = 2_300_000;

function freePort() { return new Promise((resolve, reject) => { const server = net.createServer(); server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); }); server.on('error', reject); }); }
async function step(name, fn) {
  const started = Date.now();
  try { await fn(); results.push({ name, ok: true }); console.log(`  ✓ ${name} (${Date.now() - started}ms)`); }
  catch (err) { results.push({ name, ok: false }); failures.push(name + ': ' + (err && err.message || err)); console.log(`  ✗ ${name} (${Date.now() - started}ms)\n    ${String(err && err.stack || err).split('\n').slice(0, 8).join('\n    ')}`); }
}
async function waitUntil(fn, timeout = 12000, interval = 40, label = 'condition') {
  const end = Date.now() + timeout; let last;
  while (Date.now() < end) { try { last = await fn(); if (last) return last; } catch (err) { last = err; } await sleep(interval); }
  throw new Error(`Timeout waiting for ${label} (last=${last && last.message || JSON.stringify(last)})`);
}
async function api(pathname, options = {}) {
  const res = await fetch(base + pathname, { ...options, headers: { 'Content-Type': 'application/json', ...(options.headers || {}) } });
  const text = await res.text(); let data;
  try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
  if (!res.ok) throw new Error(`API ${pathname} → HTTP ${res.status}: ${text.slice(0, 300)}`);
  return data;
}

const probeScript = () => {
  const probe = { startedAt: performance.now(), loadingFrames: [], loadingPercents: [], loadingPhases: [], firstCardAt: null, firstSessionAt: null, loadedAt: null, longTasks: [], lagMaxMs: 0, lagSamples: 0 };
  window.__probe = probe;
  let lastLoadingSig = '';
  let lastTick = performance.now();
  const tick = () => {
    try {
      const loading = document.querySelector('[data-testid="app-loading"]');
      if (loading) {
        const bar = loading.querySelector('[role="progressbar"]');
        const rawValue = bar?.getAttribute('aria-valuenow');
        const phase = loading.querySelector('.v-app-loading-copy span')?.textContent || '';
        const sig = (rawValue == null ? 'indeterminate' : rawValue) + '|' + phase;
        if (sig !== lastLoadingSig) {
          lastLoadingSig = sig;
          const value = rawValue == null ? null : Number(rawValue);
          probe.loadingFrames.push({ value, phase, at: Math.round(performance.now() * 10) / 10 });
          if (value != null && !probe.loadingPercents.includes(value)) probe.loadingPercents.push(value);
          if (phase && !probe.loadingPhases.includes(phase)) probe.loadingPhases.push(phase);
        }
      }
      if (probe.loadedAt == null && window.__itavern?.app?.loaded === true) probe.loadedAt = Math.round(performance.now() * 10) / 10;
      if (probe.firstSessionAt == null && document.querySelector('.v-conv-select')) probe.firstSessionAt = Math.round(performance.now() * 10) / 10;
      if (probe.firstCardAt == null && document.querySelector('.v-thread article[data-message-id]')) probe.firstCardAt = Math.round(performance.now() * 10) / 10;
    } catch { /* probe is diagnostic only */ }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  try { new PerformanceObserver((list) => { for (const entry of list.getEntries()) probe.longTasks.push({ start: Math.round(entry.startTime), duration: Math.round(entry.duration) }); }).observe({ entryTypes: ['longtask'] }); } catch { /* longtask unsupported */ }
  setInterval(() => {
    const now = performance.now();
    const lag = Math.max(0, now - lastTick - 40);
    lastTick = now; probe.lagSamples += 1;
    if (lag > probe.lagMaxMs) probe.lagMaxMs = Math.round(lag);
  }, 40);
};
const readProbe = (page) => page.evaluate(() => {
  const p = window.__probe;
  const maxLongTask = p.longTasks.reduce((max, item) => Math.max(max, item.duration), 0);
  return { ...p, maxLongTask, resources: performance.getEntriesByType('resource').map((r) => ({ path: new URL(r.name).pathname, duration: Math.round(r.duration), transfer: r.transferSize || 0 })) };
});
const requestPaths = (page) => { const paths = []; page.on('request', (req) => { try { const u = new URL(req.url()); if (u.pathname.startsWith('/api/')) paths.push(u.pathname); } catch { /* ignore */ } }); return paths; };
const frameHealth = (page) => page.evaluate(() => new Promise((resolve) => {
  const frames = []; let last = performance.now();
  const tick = () => { const now = performance.now(); frames.push(now - last); last = now; if (frames.length >= 12) resolve({ avgFrameMs: Math.round((frames.reduce((a, b) => a + b, 0) / frames.length) * 10) / 10, maxFrameMs: Math.round(Math.max(...frames) * 10) / 10 }); else requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}));

async function main() {
  console.log('\nITavern progressive bootstrap E2E (real Edge, real backend, >2MB character)');
  if (!EDGE) throw new Error('No Edge/Chromium executable; set BROWSER_PATH');
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lin-tavern-progressive-e2e-'));
  const dataDir = path.join(tempDir, 'data'); const port = await freePort(); base = `http://127.0.0.1:${port}/`;
  backend = spawn(process.env.PYTHON || 'python', ['-m', 'backend.main', '--host', '127.0.0.1', '--port', String(port), '--data-dir', dataDir, '--site-dir', path.join(ROOT, 'dist')], { cwd: ROOT, env: { ...process.env, LIN_TAVERN_DATA_DIR: dataDir, LIN_TAVERN_AUTH_REQUIRED: '0', PYTHONIOENCODING: 'utf-8' }, stdio: ['ignore', 'pipe', 'pipe'] });
  backend.stdout.on('data', (d) => { backendLog += d.toString(); }); backend.stderr.on('data', (d) => { backendLog += d.toString(); });
  const health = await waitUntil(async () => { const res = await fetch(base + 'api/health'); return res.ok && await res.json(); }, 15000, 100, 'backend health');
  assert.equal(health.ok, true);

  const heavyBlob = 'H'.repeat(HEAVY_BYTES);
  await api('/api/characters', { method: 'POST', body: JSON.stringify({ id: 'char-heavy', name: '重装角色·渐进验收', author: '真实后端验收', version: 'v1.11', description: '用于渐进加载验收的重型角色，扩展区包含超过 2MB 的真实数据。', firstMes: '第一句开场白。', systemPrompt: '你是重装角色。', extensions: { hugeBlob: heavyBlob, nested: { keep: 'true' } } }) });
  await api('/api/presets', { method: 'POST', body: JSON.stringify({ id: 'preset-progressive', name: '渐进验收预设', mode: 'Chat Completion', isDefault: true, params: { temperature: 0.7, max_tokens: 256 }, prompts: [{ name: '主提示词', role: 'system', content: '你是 {{char}}。' }, { name: '角色描述', role: 'system', content: '{{char_description}}', marker: true }] }) });
  await api('/api/books', { method: 'POST', body: JSON.stringify({ id: 'book-heavy', name: '重装世界书', scopeKey: 'global', entries: [{ id: 'entry-1', title: '雨夜规则', enabled: true, strategy: '常驻', keywords: ['雨夜'], content: '雨夜钟声在十一点停下。', position: '角色定义后', probability: 100, order: 0 }] }) });
  await api('/api/memory', { method: 'POST', body: JSON.stringify({ id: 'mem-heavy', name: '验收记忆资料', type: '笔记', scopeKey: 'global', content: '旧港的雨夜，钟楼的钟声每晚在十一点整停过三分钟。' }) });
  await api('/api/sessions', { method: 'POST', body: JSON.stringify({ id: 'sess-progressive', charId: 'char-heavy', title: '旧港渐进对话' }) });
  await api('/api/sessions/sess-progressive/messages', { method: 'POST', body: JSON.stringify({ id: 'msg-u1', role: 'user', content: '雨夜的第一问是什么？' }) });
  await api('/api/sessions/sess-progressive/messages', { method: 'POST', body: JSON.stringify({ id: 'msg-a1', role: 'assistant', content: '这是真实消息卡：雨还在下，钟声停在十一点。' }) });

  const liteSizes = await Promise.all(['/api/bootstrap/lite', '/api/bootstrap'].map(async (pathname) => { const res = await fetch(base.replace(/\/$/, '') + pathname); const text = await res.text(); return { pathname, status: res.status, bytes: Buffer.byteLength(text, 'utf8'), text }; }));
  const lite = liteSizes.find((item) => item.pathname === '/api/bootstrap/lite'); const full = liteSizes.find((item) => item.pathname === '/api/bootstrap');
  assert.equal(lite.status, 200); assert.equal(full.status, 200);
  assert.ok(full.bytes > 2_000_000, `full bootstrap should carry heavy extensions (got ${full.bytes})`);
  assert.ok(lite.bytes < full.bytes / 5, `lite payload should be far smaller than full (${lite.bytes} vs ${full.bytes})`);
  assert.ok(!lite.text.includes('hugeBlob'), 'lite payload must not contain heavy extension data');
  console.log(`  · seeded: full bootstrap ${full.bytes} bytes, lite ${lite.bytes} bytes`);

  browser = await chromium.launch({ executablePath: EDGE, headless: true, args: ['--disable-gpu', '--disable-background-networking'] });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  await context.addInitScript(probeScript);

  // ---------- 1. Streaming startup, heavy catalog held behind a real browser gate ----------
  const page = await context.newPage(); page.setDefaultTimeout(12000);
  const pageErrors = []; page.on('pageerror', (err) => pageErrors.push(String(err.stack || err)));
  const paths = requestPaths(page);
  let releaseHeavy; const heavyGate = new Promise((resolve) => { releaseHeavy = resolve; });
  let heavyRequested = false; let heavyFulfilled = false; let heavyReleasedAt = 0;
  await page.route('**/api/characters', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    heavyRequested = true;
    await heavyGate;
    const response = await route.fetch();
    heavyFulfilled = true;
    await route.fulfill({ response });
  });
  await page.goto(base, { waitUntil: 'domcontentloaded' });
  await waitUntil(() => page.evaluate(() => window.__probe?.firstCardAt !== null && window.__itavern?.session?.messages?.length > 0), 10000, 30, 'first conversation card');
  await waitUntil(() => page.evaluate(() => (document.querySelector('.v-thread')?.textContent || '').includes('这是真实消息卡')), 4000, 30, 'rendered message card text');
  const before = await readProbe(page);
  await waitUntil(() => heavyRequested, 4000, 20, 'background full characters request');
  assert.equal(heavyFulfilled, false, 'full character catalog must still be blocked when chat first paints');
  const liteState = await page.evaluate(() => ({ loaded: window.__itavern.app.loaded, loading: window.__itavern.app.loading, progress: window.__itavern.app.loadProgress, indeterminate: window.__itavern.app.loadIndeterminate, stages: window.__itavern.app.loadStages.map((stage) => ({ percent: stage.percent, phase: stage.phase })), catalogHydrated: window.__itavern.catalog.hydrated, catalogHydrating: window.__itavern.catalog.hydrating, catalogPartial: window.__itavern.catalog.partial, charCount: window.__itavern.catalog.characters.length, charExtHasBlob: !!window.__itavern.catalog.characters[0]?.extensions?.hugeBlob, sessions: window.__itavern.session.sessions.length, messages: window.__itavern.session.messages.length, cardTitle: window.__itavern.catalog.characters.find((c) => c.id === 'char-heavy')?.name, hasComposer: !!document.querySelector('#composer-input'), hasSettings: !!window.__itavern.settings.activeConfig || window.__itavern.settings.providers.length > 0, presetsPartial: window.__itavern.catalog.domainState.presets }));

  await step('首屏聊天在完整角色目录返回前可见（真实 2.3MB 扩展尚未解析）', async () => {
    assert.equal(liteState.loaded, true); assert.equal(liteState.loading, false);
    assert.ok(before.firstCardAt !== null, 'first message card must be recorded by rAF probe');
    assert.ok(before.firstSessionAt !== null && before.firstSessionAt <= before.firstCardAt, `session list should paint before/at card (${before.firstSessionAt} vs ${before.firstCardAt})`);
    assert.ok(before.firstCardAt >= before.loadedAt, `message card paints after lite shell is loaded (${before.firstCardAt} vs ${before.loadedAt})`);
    assert.equal(heavyFulfilled, false); assert.equal(heavyRequested, true);
    assert.equal(liteState.catalogHydrated, false, 'full catalog is still deferred while chat is usable');
    assert.equal(liteState.charExtHasBlob, false, 'chat first paint uses the lite character summary only');
    assert.equal(liteState.sessions, 1); assert.equal(liteState.messages, 2); assert.equal(liteState.cardTitle, '重装角色·渐进验收');
    assert.equal(liteState.hasComposer, true);
    const body = await page.locator('.v-thread').innerText();
    assert.ok(body.includes('这是真实消息卡'), 'existing conversation message is rendered');
    assert.ok(body.includes('旧港渐进对话') || body.includes('重装角色'), 'session/character title is rendered');
    assert.ok(pageErrors.length === 0, 'no page errors: ' + pageErrors.join(' | '));
    console.log(`    firstSessionAt=${before.firstSessionAt}ms loadedAt=${before.loadedAt}ms firstCardAt=${before.firstCardAt}ms (heavy catalog still held)`);
  });

  await step('等待首响应期间显示不确定轨道；随后显示真实服务端阶段（>0/18/100），不是假百分比', async () => {
    const measured = before.loadingPercents.filter((value) => ![0, 18, 100].includes(value));
    assert.ok(before.loadingFrames.some((frame) => frame.value === null), 'an indeterminate waiting frame should be observed before real progress');
    assert.ok(measured.length >= 4, `expected multiple real intermediate percentages, observed ${JSON.stringify(before.loadingPercents)}`);
    for (const expected of [14, 29, 43, 57, 71, 86]) assert.ok(before.loadingPercents.includes(expected), `DOM should paint real server stage ${expected}%, observed ${JSON.stringify(before.loadingPercents)}`);
    assert.ok(before.loadingPercents.every((value, index, list) => index === 0 || value >= list[index - 1]), 'progress percentages must be monotonic');
    const phases = before.loadingPhases.join(' | ');
    assert.ok(phases.includes('读取已保存设置') && phases.includes('恢复会话列表'), 'real stage labels are shown: ' + phases);
    assert.ok(liteState.stages.some((stage) => stage.percent === 43 && stage.phase.includes('模型提供商')), 'stage labels map to measured server stages');
    assert.equal(liteState.progress, 100); assert.equal(liteState.indeterminate, false);
    console.log(`    observed DOM percents=${before.loadingPercents.join(',')} phases=${before.loadingPhases.length}`);
  });

  await step('首屏期间主线程与交互可用；打开重型目录显示占位不白屏；命令板可用轻量角色', async () => {
    const frames = await frameHealth(page);
    assert.ok(frames.avgFrameMs < 60 && frames.maxFrameMs < 220, `main thread frame health while heavy catalog is pending: ${JSON.stringify(frames)}`);
    assert.ok(before.maxLongTask < 300, `no startup blocking long task (max ${before.maxLongTask}ms)`);
    assert.ok(before.lagMaxMs < 250, `event loop lag while waiting (${before.lagMaxMs}ms)`);
    await page.locator('.ws-tab[data-id="library"]').click();
    const placeholder = page.locator('[data-testid="catalog-loading"]');
    await placeholder.waitFor({ state: 'visible', timeout: 3000 });
    const placeholderText = await placeholder.innerText();
    assert.ok(placeholderText.includes('正在载入完整目录') && placeholderText.includes('对话无需等待目录'), 'catalog placeholder is explanatory, not blank: ' + placeholderText);
    assert.equal(await page.locator('.v-library-view').count(), 0, 'heavy library view must not render with incomplete characters');
    assert.equal(await page.locator('.topbar').isVisible(), true, 'top navigation stays usable while catalog loads');
    await page.locator('.ws-tab[data-id="chat"]').click();
    await page.locator('.v-thread article[data-message-id]').first().waitFor({ state: 'visible', timeout: 3000 });
    await page.keyboard.press('Control+k');
    await page.locator('.command-palette').waitFor({ state: 'visible', timeout: 3000 });
    const paletteText = await page.locator('.command-palette').innerText();
    assert.ok(paletteText.includes('重装角色·渐进验收') || paletteText.includes('打开 导入'), 'command palette works during background hydration');
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('.command-palette'));
    assert.equal(heavyFulfilled, false, 'heavy catalog remains blocked throughout interaction checks');
    console.log(`    frameHealth=${JSON.stringify(frames)} maxLongTask=${before.maxLongTask}ms lagMax=${before.lagMaxMs}ms`);
  });

  await step('释放后台目录后最终水合完整角色/书/预设/记忆，且响应式更新保持可交互', async () => {
    heavyReleasedAt = Date.now(); releaseHeavy();
    await waitUntil(() => page.evaluate(() => window.__itavern.catalog.hydrated === true && window.__itavern.catalog.characters.some((c) => c.extensions?.hugeBlob?.length >= 2300000)), 15000, 50, 'background catalog hydration');
    const after = await readProbe(page);
    const fullState = await page.evaluate(() => ({ hydrated: window.__itavern.catalog.hydrated, hydrating: window.__itavern.catalog.hydrating, partial: window.__itavern.catalog.partial, error: window.__itavern.catalog.error, characterName: window.__itavern.catalog.characters[0]?.name, blobLength: window.__itavern.catalog.characters[0]?.extensions?.hugeBlob?.length, firstMes: window.__itavern.catalog.characters[0]?.firstMes, bookCount: window.__itavern.catalog.books.length, bookEntries: window.__itavern.catalog.books[0]?.entries?.length, presetCount: window.__itavern.catalog.presets.length, presetPrompts: window.__itavern.catalog.presets[0]?.prompts?.length, memoryCount: window.__itavern.catalog.memorySources.length, stages: window.__itavern.catalog.phase, progress: window.__itavern.catalog.progress, stillCard: !!document.querySelector('.v-thread article[data-message-id]'), stillMessages: window.__itavern.session.messages.length, requests: [] }));
    assert.equal(heavyFulfilled, true);
    assert.equal(fullState.hydrated, true); assert.equal(fullState.hydrating, false); assert.equal(fullState.partial, false); assert.equal(fullState.error, '');
    assert.equal(fullState.characterName, '重装角色·渐进验收'); assert.equal(fullState.blobLength, HEAVY_BYTES);
    assert.equal(fullState.firstMes, '第一句开场白。');
    assert.equal(fullState.bookCount, 1); assert.equal(fullState.bookEntries, 1);
    assert.ok(fullState.presetCount >= 1 && fullState.presetPrompts >= 2, 'full presets include prompts after hydration');
    assert.equal(fullState.memoryCount, 1);
    assert.equal(fullState.stillCard, true); assert.equal(fullState.stillMessages, 2);
    assert.ok(after.maxLongTask < 600, `full catalog update should not freeze the UI (max long task ${after.maxLongTask}ms)`);
    await page.locator('.ws-tab[data-id="library"]').click();
    await page.locator('.v-library-view').waitFor({ state: 'visible', timeout: 5000 });
    const libraryText = await page.locator('.v-library-view').innerText();
    assert.ok(libraryText.includes('重装角色·渐进验收') && libraryText.includes('真实后端验收'), 'full library view renders after hydration');
    assert.equal(await page.locator('[data-testid="catalog-loading"]').count(), 0);
    await page.locator('.ws-tab[data-id="chat"]').click();
    await page.locator('.v-thread article[data-message-id]').first().waitFor({ state: 'visible', timeout: 3000 });
    assert.equal(paths.includes('/api/bootstrap'), false, 'progressive startup must not fetch the heavy aggregate bootstrap');
    assert.equal(paths.includes('/api/characters'), true, 'full characters are fetched lazily after paint');
    assert.equal(paths.includes('/api/preset'), false);
    const slowest = after.resources.filter((item) => item.path.startsWith('/api/')).sort((a, b) => b.duration - a.duration).slice(0, 5);
    console.log(`    hydrated: blob=${fullState.blobLength} books=${fullState.bookCount} presets=${fullState.presetCount}/${fullState.presetPrompts} memory=${fullState.memoryCount} maxLongTask=${after.maxLongTask}ms`);
    console.log(`    slowest API resources: ${slowest.map((item) => `${item.path}(${item.duration}ms)`).join(', ')}`);
  });

  await step('IndexedDB 缓存（会话列表与最近消息）已写入，供离线/超时回退使用', async () => {
    await waitUntil(() => page.evaluate(() => new Promise((resolve) => {
      const request = indexedDB.open('itavern-cache');
      request.onerror = () => resolve(false);
      request.onsuccess = () => {
        const db = request.result; const tx = db.transaction(['sessions', 'messages'], 'readonly');
        const sessions = tx.objectStore('sessions').get('list'); const messages = tx.objectStore('messages').get('sess-progressive');
        tx.oncomplete = () => resolve(!!sessions.result?.sessions?.some((s) => s.id === 'sess-progressive') && !!messages.result?.messages?.length);
        tx.onerror = () => resolve(false);
      };
    })), 4000, 50, 'IndexedDB cache snapshot');
  });

  // ---------- 2. Heavy catalog failure stays non-fatal and is retryable ----------
  const page2 = await context.newPage(); page2.setDefaultTimeout(12000);
  const page2Errors = []; page2.on('pageerror', (err) => page2Errors.push(String(err.stack || err)));
  let failHeavy = true;
  await page2.route('**/api/characters', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    if (failHeavy) return route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: '角色详情目录暂不可用' }) });
    return route.continue();
  });
  await page2.goto(base, { waitUntil: 'domcontentloaded' });
  await waitUntil(() => page2.evaluate(() => window.__itavern?.app?.loaded === true && window.__itavern?.session?.messages?.length === 2), 10000, 40, 'chat usable with heavy catalog failing');
  await waitUntil(() => page2.evaluate(() => window.__itavern?.catalog?.error?.length > 0 && window.__itavern.catalog.hydrating === false), 10000, 40, 'background catalog error surfaced');
  await step('重型目录 503 不阻塞对话：聊天卡片可见、显示非致命错误指示器，可重试恢复', async () => {
    const state = await page2.evaluate(() => ({ loaded: window.__itavern.app.loaded, error: window.__itavern.app.error, catalogError: window.__itavern.catalog.error, hydrated: window.__itavern.catalog.hydrated, domain: window.__itavern.catalog.domainState, messages: window.__itavern.session.messages.length, card: !!document.querySelector('.v-thread article[data-message-id]'), banner: document.querySelector('[data-testid="catalog-error-banner"]')?.textContent || '' }));
    assert.equal(state.loaded, true); assert.equal(state.error, ''); assert.equal(state.hydrated, false);
    assert.ok(state.catalogError.includes('角色详情') && state.catalogError.includes('暂不可用'), 'catalog error explains the failed heavy domain: ' + state.catalogError);
    assert.equal(state.domain.characters, 'partial', 'lite character summaries remain available after failure');
    assert.equal(state.domain.books, 'full'); assert.equal(state.domain.memory, 'full');
    assert.equal(state.messages, 2); assert.equal(state.card, true);
    assert.ok(state.banner.includes('完整目录尚未载入') && state.banner.includes('对话仍可继续使用'), 'non-fatal catalog banner shown: ' + state.banner);
    await page2.locator('.ws-tab[data-id="library"]').click();
    const placeholder = page2.locator('[data-testid="catalog-loading"]');
    await placeholder.waitFor({ state: 'visible', timeout: 3000 });
    await waitUntil(() => page2.evaluate(() => window.__itavern.catalog.error.length > 0 && !window.__itavern.catalog.hydrating), 4000, 40, 'library error placeholder');
    const text = await placeholder.innerText();
    assert.ok(text.includes('完整目录暂时无法载入') && text.includes('角色详情目录暂不可用'), 'library shows an actionable error placeholder: ' + text);
    assert.equal(await page2.locator('[data-testid="catalog-retry"]').isVisible(), true);
    failHeavy = false;
    await page2.locator('[data-testid="catalog-retry"]').click();
    await page2.locator('.v-library-view').waitFor({ state: 'visible', timeout: 10000 });
    await waitUntil(() => page2.evaluate(() => window.__itavern.catalog.hydrated === true && window.__itavern.catalog.error === ''), 8000, 40, 'catalog retry recovery');
    assert.ok((await page2.locator('.v-library-view').innerText()).includes('重装角色·渐进验收'));
    assert.equal(await page2.locator('[data-testid="catalog-error-banner"]').count(), 0);
    assert.equal(page2Errors.length, 0, 'no page errors: ' + page2Errors.join(' | '));
    console.log(`    failure state: domain=${JSON.stringify(state.domain)} banner shown, retry recovered`);
  });

  // ---------- 3. Old server: progress/lite absent -> full /api/bootstrap once ----------
  const page3 = await context.newPage(); page3.setDefaultTimeout(12000);
  const paths3 = requestPaths(page3);
  await page3.route('**/api/bootstrap/progress', (route) => route.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"not found"}' }));
  await page3.route('**/api/bootstrap/lite', (route) => route.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"not found"}' }));
  await page3.goto(base, { waitUntil: 'domcontentloaded' });
  await step('旧服务端兼容：progress/lite 均 404 时退回完整 /api/bootstrap，目录直接完整且不重复拉取', async () => {
    await waitUntil(() => page3.evaluate(() => window.__itavern?.app?.loaded === true && window.__itavern?.session?.messages?.length === 2), 12000, 40, 'legacy full bootstrap load');
    const state = await page3.evaluate(() => ({ hydrated: window.__itavern.catalog.hydrated, partial: window.__itavern.catalog.partial, blob: window.__itavern.catalog.characters[0]?.extensions?.hugeBlob?.length, books: window.__itavern.catalog.books.length, presetPrompts: window.__itavern.catalog.presets[0]?.prompts?.length, stages: window.__itavern.app.loadStages.map((s) => s.percent), card: !!document.querySelector('.v-thread article[data-message-id]'), error: window.__itavern.app.error }));
    assert.equal(state.hydrated, true); assert.equal(state.partial, false); assert.equal(state.blob, HEAVY_BYTES); assert.equal(state.books, 1); assert.ok(state.presetPrompts >= 2); assert.equal(state.card, true); assert.equal(state.error, '');
    assert.equal(paths3.includes('/api/bootstrap/progress'), true); assert.equal(paths3.includes('/api/bootstrap/lite'), true); assert.equal(paths3.includes('/api/bootstrap'), true);
    assert.equal(paths3.includes('/api/characters'), false, 'legacy full bootstrap already has catalogs; no duplicate background fetch');
    console.log(`    legacy requests=${paths3.filter((p) => p.startsWith('/api/bootstrap') || p === '/api/characters').join(',')}`);
  });

  // ---------- 4. Malformed progress stream -> lite fallback ----------
  const page4 = await context.newPage(); page4.setDefaultTimeout(12000);
  const paths4 = requestPaths(page4);
  await page4.route('**/api/bootstrap/progress', (route) => route.fulfill({ status: 200, contentType: 'application/x-ndjson', body: '{"type":"stage", broken\nnot-json\n' }));
  await page4.goto(base, { waitUntil: 'domcontentloaded' });
  await step('进度流损坏时退回 /api/bootstrap/lite，按真实客户端阶段继续启动并后台补齐目录', async () => {
    await waitUntil(() => page4.evaluate(() => window.__itavern?.app?.loaded === true && window.__itavern?.session?.messages?.length === 2), 10000, 40, 'lite fallback load');
    const state = await page4.evaluate(() => ({ stages: window.__itavern.app.loadStages.map((s) => ({ percent: s.percent, phase: s.phase })), card: !!document.querySelector('.v-thread article[data-message-id]'), error: window.__itavern.app.error }));
    assert.equal(paths4.includes('/api/bootstrap/lite'), true, 'malformed stream falls back to lite JSON');
    assert.ok(state.stages.some((s) => s.percent === 30 && s.phase.includes('应用设置')), 'lite fallback reports actual client phases: ' + JSON.stringify(state.stages));
    assert.ok(state.stages.some((s) => s.percent === 94), 'lite fallback paints final preparation phase');
    assert.equal(state.card, true); assert.equal(state.error, '');
    await waitUntil(() => page4.evaluate(() => window.__itavern.catalog.hydrated === true && window.__itavern.catalog.characters[0]?.extensions?.hugeBlob?.length >= 2300000), 12000, 50, 'catalogs after lite fallback');
    assert.equal(paths4.includes('/api/characters'), true);
    console.log(`    malformed-stream fallback stages=${state.stages.map((s) => s.percent).join(',')}`);
  });

  // ---------- 5. Startup timeout -> bounded failure, cached chat fallback, retry recovers ----------
  const page5 = await context.newPage(); page5.setDefaultTimeout(12000);
  await page5.addInitScript(() => { window.__ITAVERN_BOOTSTRAP_TIMEOUT_MS__ = 400; });
  const delayedRoute = async (route) => { await sleep(1600); try { await route.abort(); } catch { /* client already aborted */ } };
  await page5.route('**/api/bootstrap/progress', delayedRoute);
  await page5.route('**/api/sessions/**', (route) => route.abort());
  const started5 = Date.now();
  await page5.goto(base, { waitUntil: 'domcontentloaded' });
  await step('启动超时（400ms 覆盖）不挂死：展示缓存会话/消息与离线重试，重试可恢复在线', async () => {
    await page5.locator('.v-offline-banner').waitFor({ state: 'visible', timeout: 4000 });
    const timeoutElapsed = Date.now() - started5;
    assert.ok(timeoutElapsed < 1400, `timeout fallback must be bounded and not wait for stalled backend (${timeoutElapsed}ms)`);
    await waitUntil(() => page5.evaluate(() => window.__itavern?.session?.messages?.length === 2 && !!document.querySelector('.v-thread article[data-message-id]')), 4000, 30, 'cached chat during timeout fallback');
    const offline = await page5.evaluate(() => ({ loaded: window.__itavern.app.loaded, loading: window.__itavern.app.loading, error: window.__itavern.app.error, banner: document.querySelector('.v-offline-banner')?.textContent || '', retry: !!document.querySelector('[data-testid="offline-retry"]'), stages: window.__itavern.app.loadStages, catalogRequests: window.__itavern.catalog.hydrating }));
    assert.equal(offline.loaded, true); assert.equal(offline.loading, false);
    assert.ok(offline.error.includes('超时'), 'timeout error is surfaced: ' + offline.error);
    assert.ok(offline.banner.includes('无法连接后端') && offline.banner.includes('本地缓存'), 'cached offline banner shown');
    assert.equal(offline.retry, true); assert.equal(offline.catalogRequests, false, 'no heavy catalog hydration from offline cache');
    await page5.unroute('**/api/bootstrap/progress'); await page5.unroute('**/api/sessions/**');
    await page5.locator('[data-testid="offline-retry"]').click();
    await waitUntil(() => page5.evaluate(() => window.__itavern.app.loaded === true && window.__itavern.app.loading === false && window.__itavern.app.error === '' && window.__itavern.session.messages.length === 2), 8000, 40, 'retry after timeout');
    await page5.waitForFunction(() => !document.querySelector('.v-offline-banner'));
    await waitUntil(() => page5.evaluate(() => window.__itavern.catalog.hydrated === true), 10000, 50, 'catalogs after retry');
    assert.equal(await page5.locator('.v-thread article[data-message-id]').count() > 0, true);
    console.log(`    timeout fallback loaded cached chat in ${timeoutElapsed}ms; retry restored online + hydrated catalogs`);
  });

  await context.close();
}

main().catch((err) => { failures.push('fatal: ' + (err && err.stack || err)); console.error(err && err.stack || err); }).finally(async () => {
  try { if (browser) await browser.close(); } catch { /* ignore */ }
  try { if (backend) backend.kill(); } catch { /* ignore */ }
  console.log(`\nProgressive loading E2E: ${results.filter((r) => r.ok).length}/${results.length} steps passed`);
  if (failures.length) { console.error('Failures:\n - ' + failures.join('\n - ')); if (backendLog) console.error('Backend tail:\n' + backendLog.split('\n').slice(-25).join('\n')); process.exitCode = 1; }
});
