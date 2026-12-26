#!/usr/bin/env node
/** Phase A browser acceptance: default full-viewport classic chat, compact header, conversations drawer, read-only backstage with real ledger. */
import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import http from 'node:http'; import net from 'node:net';
import { fileURLToPath } from 'node:url'; import { spawn } from 'node:child_process'; import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EDGE = [process.env.BROWSER_PATH, 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].filter(Boolean).find((p) => fs.existsSync(p));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = []; const failures = []; let backend = null; let upstream = null; let browser = null; let base = ''; let port = 0;
const pageErrors = []; const consoleErrors = []; const upstreamRequests = [];
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lin-tavern-chat3a-')); const dataDir = path.join(tempDir, 'data'); const shots = path.join(ROOT, 'screenshots'); fs.mkdirSync(shots, { recursive: true });
async function step(name, fn) { const t0 = Date.now(); try { await fn(); results.push({ name, ok: true }); console.log(`  ✓ ${name} (${Date.now() - t0}ms)`); } catch (err) { results.push({ name, ok: false }); failures.push(name + ': ' + (err?.message || err)); console.log(`  ✗ ${name} (${Date.now() - t0}ms)\n    ${String(err?.stack || err).split('\n').slice(0, 7).join('\n    ')}`); } }
async function waitUntil(fn, timeout = 12000, interval = 50, label = 'condition') { const end = Date.now() + timeout; let last; while (Date.now() < end) { try { last = await fn(); if (last) return last; } catch (e) { last = e; } await sleep(interval); } throw new Error(`Timeout waiting for ${label} (last=${last?.message || JSON.stringify(last)})`); }
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); s.on('error', rej); });
async function api(pathname, opts = {}) { const res = await fetch(base.replace(/\/$/, '') + pathname, { ...opts, headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) } }); const text = await res.text(); let data; try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; } if (!res.ok) throw new Error(`API ${pathname} → HTTP ${res.status}: ${text.slice(0, 300)}`); return data; }

async function main() {
  console.log('\nITavern Phase A — immersive classic chat + read-only backstage (real backend, SQLite, mock upstream, Edge)');
  if (!EDGE) throw new Error('No Edge/Chromium executable');
  upstream = http.createServer((req, res) => { const chunks = []; req.on('data', (c) => chunks.push(c)); req.on('end', async () => {
    if (req.method === 'POST' && req.url.endsWith('/chat/completions')) {
      let payload = {}; try { payload = JSON.parse(Buffer.concat(chunks).toString() || '{}'); } catch {} upstreamRequests.push({ at: Date.now(), payload });
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'close' });
      for (const piece of ['暮色里，', '铜灯亮了一下。']) { res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: piece } }] }) + '\n\n'); await sleep(90); }
      res.write('data: ' + JSON.stringify({ choices: [], usage: { prompt_tokens: 40, completion_tokens: 15, total_tokens: 55 } }) + '\n\n'); res.write('data: [DONE]\n\n'); res.end(); return;
    }
    res.writeHead(404); res.end('{}');
  }); });
  const uport = await new Promise((r) => upstream.listen(0, '127.0.0.1', () => r(upstream.address().port)));
  port = await freePort(); base = `http://127.0.0.1:${port}/`;
  backend = spawn(process.env.PYTHON || 'python', ['-m', 'backend.main', '--host', '127.0.0.1', '--port', String(port), '--data-dir', dataDir, '--site-dir', path.join(ROOT, 'dist')], { cwd: ROOT, env: { ...process.env, LIN_TAVERN_DATA_DIR: dataDir, LIN_TAVERN_AUTH_REQUIRED: '0', LIN_TAVERN_STAGE_MAINTENANCE: '0', PYTHONIOENCODING: 'utf-8' }, stdio: ['ignore', 'pipe', 'pipe'] });
  await waitUntil(async () => { const r = await fetch(base + 'api/health'); return r.ok && (await r.json()).ok; }, 15000, 100, 'backend health');

  // Real normalized tables, only test fixtures in a temporary data directory.
  const provider = await api('/api/providers', { method: 'POST', body: JSON.stringify({ name: '沉浸测试模型', template: 'openai-compatible', kind: 'chat', baseUrl: `http://127.0.0.1:${uport}/v1`, apiKey: 'sk-phase-a-secret', model: 'mock-immersive-3', timeout: 20, proxy: '', defaults: { stream: true }, extraParams: {}, extraHeaders: {} }) });
  const preset = await api('/api/presets', { method: 'POST', body: JSON.stringify({ name: '沉浸预设', kind: 'chat', params: { temperature: 0.65, max_tokens: 300 }, extraParams: {}, extraHeaders: {}, prompts: [] }) });
  const config = await api('/api/configs', { method: 'POST', body: JSON.stringify({ name: '沉浸对话配置', modelId: provider.id, presetId: preset.id }) });
  await api(`/api/configs/${config.id}/activate`, { method: 'POST', body: JSON.stringify({ connected: true }) });
  const char = await api('/api/characters', { method: 'POST', body: JSON.stringify({ id: 'phase-a-char', name: '暮色旅人', description: '站在旧港屋檐下的旅人。', firstMes: '雨还没停。', bookIds: [], tags: [] }) });
  const harborBg = { kind: 'harbor', background: 'harbor', dim: 0.62 };
  const s1 = await api('/api/sessions', { method: 'POST', body: JSON.stringify({ charId: char.id, title: '第一篇沉浸对话', configId: config.id, appearance: harborBg }) });
  const s2 = await api('/api/sessions', { method: 'POST', body: JSON.stringify({ charId: char.id, title: '另一篇待切换对话', configId: config.id, appearance: { kind: 'none', background: 'none' } }) });

  browser = await chromium.launch({ headless: true, executablePath: EDGE, args: ['--disable-background-networking'] });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage(); page.setDefaultTimeout(12000);
  page.on('pageerror', (e) => pageErrors.push(String(e))); page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });

  await step('首次进入经典聊天默认占满视口：宿主顶栏隐藏、无侧栏/上下文栏阻挡、顶栏精简且对话工作区 100dvh', async () => {
    await page.goto(base, { waitUntil: 'domcontentloaded' }); await page.waitForFunction(() => window.__itavern?.app?.loaded === true, null, { timeout: 16000 });
    await page.waitForSelector('.v-chat-layout.is-fullscreen .v-thread'); await page.waitForSelector('.v-thread-bg.has-bg');
    const geo = await page.evaluate(() => {
      const layout = document.querySelector('.v-chat-layout').getBoundingClientRect(), thread = document.querySelector('.v-thread').getBoundingClientRect();
      const topbar = document.querySelector('.topbar'); const bg = document.querySelector('.v-thread-bg').getBoundingClientRect(); const head = document.querySelector('.v-thread-head').getBoundingClientRect(); const composer = document.querySelector('.v-composer').getBoundingClientRect();
      return { vw: innerWidth, vh: innerHeight, layout: { x: layout.x, y: layout.y, w: layout.width, h: layout.height }, thread: { x: thread.x, y: thread.y, w: thread.width, h: thread.height }, topbar: getComputedStyle(topbar).display, bg: { x: bg.x, y: bg.y, w: bg.width, h: bg.height }, headTop: head.top, composerBottom: composer.bottom, sidebar: !!document.querySelector('.v-conv-sidebar'), inspector: !!document.querySelector('.v-context-inspector, .v-inspector') };
    });
    assert.ok(geo.vw >= 1400 && geo.vh === 900); assert.deepEqual(geo.layout, { x: 0, y: 0, w: geo.vw, h: geo.vh }, 'chat layout fills the viewport edge to edge'); assert.deepEqual(geo.thread, { x: 0, y: 0, w: geo.vw, h: geo.vh }, 'thread has no outer gutters or rounded shell');
    assert.equal(geo.topbar, 'none', 'host navigation hidden in default immersive chat'); assert.equal(geo.bg.w, geo.vw, 'custom/builtin thread background spans full width including header and composer'); assert.equal(geo.bg.h, geo.vh); assert.ok(geo.headTop >= geo.bg.y && geo.composerBottom <= geo.bg.y + geo.bg.h); assert.equal(geo.sidebar, false); assert.equal(geo.inspector, false);
    const headStyle = await page.locator('.v-thread-head').evaluate((el) => { const s = getComputedStyle(el); return { bg: s.backgroundImage, blur: s.backdropFilter !== 'none' ? s.backdropFilter : s.webkitBackdropFilter }; }); assert.ok(headStyle.bg.includes('linear-gradient') && headStyle.blur.includes('blur'), 'fullscreen top glass is translucent over the continuous background');
    assert.equal(await page.locator('[data-testid="chat-backstage-toggle"]').isVisible(), true); assert.equal(await page.locator('[data-testid="chat-fullscreen-toggle"]').innerText(), '退出全屏');
    assert.equal(await page.locator('.v-thread-actions .v-chat-action-secondary').first().isVisible(), false, 'secondary header actions hidden in immersive mode'); assert.equal(await page.locator('.v-chat-live-state').innerText(), '就绪');
    await page.screenshot({ path: path.join(shots, 'v3.0-chat-immersive.png') });
  });

  await step('经典聊天经全屏输入栏真实发送：流式回复与 token 状态可见，模型调用绑定当前会话和助手消息', async () => {
    await page.locator('#composer-input').fill('请用一句话描述此刻的港口。'); await page.locator('#send-btn').click();
    await waitUntil(async () => (await page.locator('.v-messages-scroller').innerText()).includes('暮色里，铜灯亮了一下。'), 10000, 80, 'streamed classic reply');
    await page.waitForFunction(() => document.querySelector('[data-testid="chat-live-state"]')?.textContent?.includes('就绪'));
    assert.equal(upstreamRequests.length, 1); assert.equal(upstreamRequests[0].payload.model, 'mock-immersive-3'); assert.equal(upstreamRequests[0].payload.stream, true);
    const calls = await waitUntil(async () => { const d = await api(`/api/chat/backstage?sessionId=${s1.id}`); return d.calls.length === 1 && d.calls[0].status === 'ok' ? d : null; }, 7000, 80, 'ledger finalized');
    assert.equal(calls.calls[0].model, 'mock-immersive-3'); assert.equal(calls.calls[0].configName, '沉浸对话配置'); assert.equal(calls.stats.totalTokens, 55); assert.equal(upstreamRequests.length, 1);
  });

  await step('对话后台打开：概览展示实际模型/预设/上下文预算，模型调用页展示真实首 token/延迟/tokens，只读且不新增调用', async () => {
    const requestsBefore = upstreamRequests.length;
    await page.locator('[data-testid="chat-backstage-toggle"]').click(); const drawer = page.locator('[data-testid="chat-backstage"]'); await drawer.waitFor({ state: 'visible' });
    assert.equal(await page.locator('.v-chat-bs-eyebrow').innerText(), 'CHAT BACKSTAGE · 只读'); assert.equal(await page.locator('[data-testid="backstage-config-name"]').innerText(), '沉浸对话配置');
    const overview = await waitUntil(async () => { const t = await drawer.innerText(); return /累计调用\s*1/.test(t) && t.includes('mock-immersive-3') ? t : null; }, 5000, 70, 'backstage overview populated from live API'); assert.ok(overview.includes('mock-immersive-3')); assert.ok(!overview.includes('请用一句话') && !overview.includes('铜灯亮了一下'), 'backstage does not leak message content'); assert.ok(/累计调用\s*1/.test(overview)); assert.ok(/累计 Tokens\s*55/.test(overview)); assert.ok(/上下文预算占用/.test(overview));
    assert.equal(await drawer.locator('input, textarea, select, [contenteditable="true"]').count(), 0, 'backstage exposes no editing controls');
    await page.screenshot({ path: path.join(shots, 'v3.0-chat-backstage.png') });
    await drawer.locator('[data-tab="calls"]').click(); await page.waitForSelector('.v-chat-bs-call'); assert.equal(await drawer.locator('.v-chat-bs-call').count(), 1);
    const callText = await drawer.locator('.v-chat-bs-call').innerText(); assert.ok(callText.includes('成功') && callText.includes('发送')); assert.ok(callText.includes('mock-immersive-3') && callText.includes('沉浸对话配置') && callText.includes('沉浸预设')); assert.ok(/tokens\s*55/.test(callText), 'call shows real total tokens: ' + callText); assert.ok(/输入\s*40/.test(callText), 'call shows prompt tokens'); assert.ok(/输出\s*15/.test(callText), 'call shows completion tokens'); assert.ok(/延迟\s*\d+(\.\d+)?(ms|s)/.test(callText)); assert.ok(/首 token\s*\d+(\.\d+)?(ms|s)/.test(callText)); assert.equal(await drawer.locator('.v-chat-bs-call-error').count(), 0);
    await drawer.locator('[data-tab="media"]').click(); assert.ok((await drawer.locator('[data-testid="backstage-media-placeholder"]').innerText()).includes('阶段 B')); await drawer.locator('[data-tab="automation"]').click(); assert.ok((await drawer.locator('[data-testid="backstage-automation-placeholder"]').innerText()).includes('纯手动'));
    await drawer.locator('button[title="刷新"]').click(); await sleep(150); assert.equal(upstreamRequests.length, requestsBefore, 'opening and refreshing backstage never invokes models'); assert.equal((await api(`/api/chat/backstage?sessionId=${s1.id}`)).stats.calls, 1);
    await page.keyboard.press('Escape'); await drawer.waitFor({ state: 'hidden' }); assert.equal(await page.locator('.v-chat-layout.is-fullscreen').count(), 1, 'Escape closes backstage before leaving fullscreen');
  });

  await step('全屏会话抽屉：覆盖打开、列出真实会话并切换，标题与背景更新；关闭后恢复满屏单栏', async () => {
    await page.locator('[data-testid="chat-conv-toggle"]').click(); const sidebar = page.locator('.v-conv-sidebar.is-fullscreen-drawer'); await sidebar.waitFor({ state: 'visible' });
    const sb = await sidebar.boundingBox(); assert.ok(sb.x >= 0 && sb.width >= 280 && sb.width <= 320 && sb.height <= 900, 'conversation drawer overlays from the left without squeezing chat'); assert.equal(await page.locator('.v-fullscreen-conv-scrim').count(), 1);
    assert.equal(await sidebar.locator('.v-conv-row').count(), 2); const titles = await sidebar.locator('.v-conv-title').allInnerTexts(); assert.ok(titles.some((t) => t.includes('第一篇沉浸对话')) && titles.some((t) => t.includes('另一篇待切换对话')));
    await sidebar.locator('.v-conv-row', { hasText: '另一篇待切换对话' }).locator('.v-conv-select').click();
    await waitUntil(async () => (await page.locator('.v-thread-sub').textContent()) === '另一篇待切换对话', 5000, 60, 'switched session'); await waitUntil(async () => (await page.locator('.v-conv-sidebar').count()) === 0, 4000, 60, 'drawer closes after selection');
    assert.equal(await page.locator('.v-chat-layout.is-fullscreen').count(), 1); assert.equal(await page.locator('.v-thread-bg.has-bg').count(), 0, 'second session without background stays themed dark'); assert.ok(upstreamRequests.length >= 1);
    await page.locator('[data-testid="chat-conv-toggle"]').click(); await page.waitForSelector('.v-conv-sidebar.is-fullscreen-drawer'); await page.locator('.v-fullscreen-conv-scrim').click({ position: { x: 600, y: 400 } }); await page.waitForSelector('.v-conv-sidebar', { state: 'detached' });
    await page.locator('[data-testid="chat-backstage-toggle"]').click(); await page.locator('[data-testid="chat-backstage"]').waitFor({ state: 'visible' }); await page.locator('[data-testid="chat-backstage"] [data-tab="calls"]').click(); await sleep(220); assert.equal(await page.locator('.v-chat-bs-call').count(), 0, 'second session has its own empty call ledger'); assert.ok((await page.locator('[data-testid="chat-backstage"]').innerText()).includes('还没有经过配置解析')); await page.keyboard.press('Escape'); await page.locator('[data-testid="chat-backstage"]').waitFor({ state: 'hidden' });
  });

  await step('退出全屏恢复原工作台：宿主顶栏、会话侧栏、上下文检查器回归，再进入全屏仍为完整窗口', async () => {
    await page.locator('[data-testid="chat-fullscreen-toggle"]').click(); await page.waitForSelector('.v-chat-layout:not(.is-fullscreen) .v-conv-sidebar');
    assert.equal(await page.locator('#app.is-chat-immersive').count(), 0); assert.notEqual(await page.locator('.topbar').evaluate((el) => getComputedStyle(el).display), 'none'); assert.equal(await page.locator('.v-conv-sidebar').isVisible(), true); assert.ok(await page.locator('.v-thread-head .v-chat-action-secondary').first().isVisible());
    const geo = await page.locator('.v-chat-layout').evaluate((el) => { const style = getComputedStyle(el), side = el.querySelector('.v-conv-sidebar')?.getBoundingClientRect(), thread = el.querySelector('.v-thread')?.getBoundingClientRect(); return { paddingLeft: parseFloat(style.paddingLeft), sideX: side?.x ?? 0, threadRightGap: innerWidth - (thread?.right ?? innerWidth) }; }); assert.ok(geo.paddingLeft >= 4 && geo.sideX >= 4 && geo.threadRightGap >= 4, 'windowed mode restores gutters and panels: ' + JSON.stringify(geo));
    await page.keyboard.press('F2'); const inspector = page.locator('.v-inspector'); await inspector.waitFor({ state: 'visible' }); assert.ok((await inspector.innerText()).includes('估算总 tokens'), 'context inspector available again with windowed mode (F2)'); assert.equal(await page.locator('[data-testid="chat-backstage-toggle"]').isVisible(), true, 'backstage remains reachable in windowed mode');
    await page.locator('[data-testid="chat-fullscreen-toggle"]').click(); await page.waitForSelector('.v-chat-layout.is-fullscreen'); await page.waitForFunction(() => getComputedStyle(document.querySelector('.topbar')).display === 'none');
    const full = await page.locator('.v-chat-layout').evaluate((el) => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height, vw: innerWidth, vh: innerHeight }; }); assert.deepEqual(full, { x: 0, y: 0, w: full.vw, h: full.vh, vw: 1440, vh: 900 });
    assert.deepEqual(pageErrors, []); assert.equal(consoleErrors.filter((e) => !e.includes('favicon')).length, 0, consoleErrors.join('\n'));
  });
}

try { await main(); } catch (err) { failures.push('fatal: ' + (err?.stack || err)); console.error(err); } finally {
  try { await browser?.close(); } catch {}
  try { backend?.kill(); } catch {}
  try { upstream?.close(); } catch {}
  if (fs.existsSync(tempDir)) { try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {} }
}
const passed = results.filter((r) => r.ok).length;
console.log(`\n--- ITavern chat workspace Phase A browser E2E: ${passed}/${results.length} steps passed ---`);
if (failures.length) { console.log('FAILURES:\n' + failures.join('\n')); process.exit(1); }
console.log('ALL CHAT WORKSPACE PHASE A STEPS PASSED');
