#!/usr/bin/env node
/** Phase A browser acceptance: default full-viewport classic chat, compact header, conversations drawer, read-only backstage with real ledger. */
import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import http from 'node:http'; import net from 'node:net';
import { fileURLToPath } from 'node:url'; import { spawn } from 'node:child_process'; import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EDGE = [process.env.BROWSER_PATH, 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].filter(Boolean).find((p) => fs.existsSync(p));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = []; const failures = []; let backend = null; let upstream = null; let browser = null; let base = ''; let port = 0; let backendLog = [];
const pageErrors = []; const consoleErrors = []; const upstreamRequests = [];
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lin-tavern-chat3a-')); const dataDir = path.join(tempDir, 'data'); const shots = path.join(ROOT, 'screenshots'); fs.mkdirSync(shots, { recursive: true });
async function step(name, fn) { const t0 = Date.now(); try { await fn(); results.push({ name, ok: true }); console.log(`  ✓ ${name} (${Date.now() - t0}ms)`); } catch (err) { results.push({ name, ok: false }); failures.push(name + ': ' + (err?.message || err)); console.log(`  ✗ ${name} (${Date.now() - t0}ms)\n    ${String(err?.stack || err).split('\n').slice(0, 7).join('\n    ')}`); } }
async function waitUntil(fn, timeout = 12000, interval = 50, label = 'condition') { const end = Date.now() + timeout; let last; while (Date.now() < end) { try { last = await fn(); if (last) return last; } catch (e) { last = e; } await sleep(interval); } throw new Error(`Timeout waiting for ${label} (last=${last?.message || JSON.stringify(last)})`); }
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); s.on('error', rej); });
async function api(pathname, opts = {}) { const res = await fetch(base.replace(/\/$/, '') + pathname, { ...opts, headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) } }); const text = await res.text(); let data; try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; } if (!res.ok) throw new Error(`API ${pathname} → HTTP ${res.status}: ${text.slice(0, 300)}`); return data; }

async function main() {
  console.log('\nITavern v3.1 — inline media blocks, composer STT, message TTS, restricted placement (real backend, SQLite, mock upstream, Edge)');
  if (!EDGE) throw new Error('No Edge/Chromium executable');
  const mediaRequests = []; const generatedImage = fs.readFileSync(path.join(ROOT, 'public', 'brand-yln.png'));
  const pcm = Buffer.alloc(1600); const generatedAudio = Buffer.alloc(44 + pcm.length); generatedAudio.write('RIFF', 0); generatedAudio.writeUInt32LE(36 + pcm.length, 4); generatedAudio.write('WAVEfmt ', 8); generatedAudio.writeUInt32LE(16, 16); generatedAudio.writeUInt16LE(1, 20); generatedAudio.writeUInt16LE(1, 22); generatedAudio.writeUInt32LE(8000, 24); generatedAudio.writeUInt32LE(16000, 28); generatedAudio.writeUInt16LE(2, 32); generatedAudio.writeUInt16LE(16, 34); generatedAudio.write('data', 36); generatedAudio.writeUInt32LE(pcm.length, 40); pcm.copy(generatedAudio, 44);
  upstream = http.createServer((req, res) => { const chunks = []; req.on('data', (c) => chunks.push(c)); req.on('end', async () => {
    if (req.method === 'POST' && req.url.endsWith('/chat/completions')) {
      let payload = {}; try { payload = JSON.parse(Buffer.concat(chunks).toString() || '{}'); } catch {} upstreamRequests.push({ at: Date.now(), payload });
      const promptBlob = JSON.stringify(payload.messages || []);
      if (promptBlob.includes('测试提前断开')) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'close' });
        res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: '未完成的半句' }, finish_reason: null }] }) + '\n\n'); await sleep(70); res.end(); return;
      }
      if (promptBlob.includes('测试自动媒体切会话')) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'close' });
        res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: '这是发往原会话的慢回复。' } }] }) + '\n\n'); await sleep(1300); res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: '' }, finish_reason: 'stop' }] }) + '\n\n'); res.write('data: [DONE]\n\n'); res.end(); return;
      }
      if (payload.stream === false && Array.isArray(payload.messages) && String(payload.messages[0]?.content || '').includes('restricted media planner')) {
        const body = JSON.stringify({ choices: [{ message: { content: JSON.stringify({ actions: [{ tool: 'image.generate', arguments: { prompt: '一只白猫坐在窗边看雨，柔和暖光', size: '512x512' } }] }) } }], usage: { prompt_tokens: 25, completion_tokens: 18, total_tokens: 43 } });
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }); res.end(body); return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'close' });
      for (const piece of ['暮色里，', '铜灯亮了一下。']) { res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: piece } }] }) + '\n\n'); await sleep(90); }
      res.write('data: ' + JSON.stringify({ choices: [], usage: { prompt_tokens: 40, completion_tokens: 15, total_tokens: 55 } }) + '\n\n'); res.write('data: [DONE]\n\n'); res.end(); return;
    }
    const raw = Buffer.concat(chunks);
    if (req.method === 'POST' && req.url.endsWith('/images/generations')) {
      let payload = {}; try { payload = JSON.parse(raw.toString() || '{}'); } catch {} mediaRequests.push({ kind: 'image', payload }); await sleep(450);
      const body = JSON.stringify({ data: [{ b64_json: generatedImage.toString('base64') }], usage: { total_tokens: 10 } }); res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }); res.end(body); return;
    }
    if (req.method === 'POST' && req.url.endsWith('/audio/speech')) {
      let payload = {}; try { payload = JSON.parse(raw.toString() || '{}'); } catch {} mediaRequests.push({ kind: 'tts', payload }); await sleep(180);
      res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': generatedAudio.length }); res.end(generatedAudio); return;
    }
    if (req.method === 'POST' && req.url.endsWith('/audio/transcriptions')) {
      mediaRequests.push({ kind: 'stt', bytes: raw.length }); await sleep(180);
      const body = JSON.stringify({ text: '这是语音转写的测试文本。', segments: [{ start: 0, end: 1.2, text: '这是语音转写的测试文本。' }] }); res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }); res.end(body); return;
    }
    res.writeHead(404); res.end('{}');
  }); });
  const uport = await new Promise((r) => upstream.listen(0, '127.0.0.1', () => r(upstream.address().port)));
  port = await freePort(); base = `http://127.0.0.1:${port}/`;
  backend = spawn(process.env.PYTHON || 'python', ['-m', 'backend.main', '--host', '127.0.0.1', '--port', String(port), '--data-dir', dataDir, '--site-dir', path.join(ROOT, 'dist')], { cwd: ROOT, env: { ...process.env, LIN_TAVERN_DATA_DIR: dataDir, LIN_TAVERN_AUTH_REQUIRED: '0', LIN_TAVERN_STAGE_MAINTENANCE: '0', PYTHONIOENCODING: 'utf-8' }, stdio: ['ignore', 'pipe', 'pipe'] });
  backendLog = []; backend.stderr.on('data', (d) => backendLog.push(String(d))); backend.stdout.on('data', (d) => backendLog.push(String(d)));
  await waitUntil(async () => { const r = await fetch(base + 'api/health'); return r.ok && (await r.json()).ok; }, 15000, 100, 'backend health');

  // Real normalized tables, only test fixtures in a temporary data directory.
  const provider = await api('/api/providers', { method: 'POST', body: JSON.stringify({ name: '沉浸测试模型', template: 'openai-compatible', kind: 'chat', baseUrl: `http://127.0.0.1:${uport}/v1`, apiKey: 'sk-phase-a-secret', model: 'mock-immersive-3', timeout: 20, proxy: '', defaults: { stream: true }, extraParams: {}, extraHeaders: {} }) });
  const preset = await api('/api/presets', { method: 'POST', body: JSON.stringify({ name: '沉浸预设', kind: 'chat', params: { temperature: 0.65, max_tokens: 300 }, extraParams: {}, extraHeaders: {}, prompts: [] }) });
  const config = await api('/api/configs', { method: 'POST', body: JSON.stringify({ name: '沉浸对话配置', modelId: provider.id, presetId: preset.id }) });
  await api(`/api/configs/${config.id}/activate`, { method: 'POST', body: JSON.stringify({ connected: true }) });
  const mediaConfigs = {};
  for (const kind of ['image', 'tts', 'stt']) {
    const m = await api('/api/providers', { method: 'POST', body: JSON.stringify({ name: '测试' + kind + '模型', template: 'openai-compatible', kind, baseUrl: `http://127.0.0.1:${uport}/v1`, apiKey: 'sk-media-secret', model: 'mock-' + kind, timeout: 20, proxy: '', defaults: {}, extraParams: {}, extraHeaders: {} }) });
    const p = await api('/api/presets', { method: 'POST', body: JSON.stringify({ name: kind + '预设', kind, params: kind === 'tts' ? { voice: 'nova', response_format: 'mp3' } : {}, extraParams: {}, extraHeaders: {}, prompts: [] }) });
    mediaConfigs[kind] = await api('/api/configs', { method: 'POST', body: JSON.stringify({ name: '对话' + kind + '配置', modelId: m.id, presetId: p.id }) });
  }
  const char = await api('/api/characters', { method: 'POST', body: JSON.stringify({ id: 'phase-a-char', name: '暮色旅人', description: '站在旧港屋檐下的旅人。', firstMes: '雨还没停。', bookIds: [], tags: [] }) });
  const harborBg = { kind: 'harbor', background: 'harbor', dim: 0.62 };
  const s1 = await api('/api/sessions', { method: 'POST', body: JSON.stringify({ charId: char.id, title: '第一篇沉浸对话', configId: config.id, appearance: harborBg }) });
  const s2 = await api('/api/sessions', { method: 'POST', body: JSON.stringify({ charId: char.id, title: '另一篇待切换对话', configId: config.id, appearance: { kind: 'none', background: 'none' } }) });

  browser = await chromium.launch({ headless: true, executablePath: EDGE, args: ['--disable-background-networking'] });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage(); page.setDefaultTimeout(12000);
  page.on('pageerror', (e) => pageErrors.push(String(e))); page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });

  await step('首次进入经典聊天默认保持正常工作台；显式点击全屏后才占满视口并隐藏宿主顶栏/侧栏', async () => {
    await page.goto(base, { waitUntil: 'domcontentloaded' }); await page.waitForFunction(() => window.__itavern?.app?.loaded === true, null, { timeout: 16000 });
    await page.waitForSelector('.v-chat-layout:not(.is-fullscreen) .v-conv-sidebar'); await page.waitForSelector('.v-thread-bg.has-bg');
    assert.equal(await page.locator('#app.is-chat-immersive').count(), 0, 'classic chat must not default to immersive mode');
    assert.notEqual(await page.locator('.topbar').evaluate((el) => getComputedStyle(el).display), 'none', 'host navigation remains visible on entry');
    assert.equal(await page.locator('.v-conv-sidebar').isVisible(), true, 'normal conversation sidebar remains available by default');
    assert.equal((await page.locator('[data-testid="chat-fullscreen-toggle"]').innerText()).trim(), '全屏', 'entry exposes an explicit enter-fullscreen action');
    await sleep(220); assert.equal(await page.locator('.v-chat-layout.is-fullscreen').count(), 0, 'mode stays windowed without user action');
    await page.locator('[data-testid="chat-fullscreen-toggle"]').click();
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
    assert.equal(await page.locator('.v-chat-bs-eyebrow').innerText(), 'CHAT BACKSTAGE · 设置与观测'); assert.equal(await page.locator('[data-testid="backstage-config-name"]').innerText(), '沉浸对话配置');
    const overview = await waitUntil(async () => { const t = await drawer.innerText(); return /累计调用\s*1/.test(t) && t.includes('mock-immersive-3') ? t : null; }, 5000, 70, 'backstage overview populated from live API'); assert.ok(overview.includes('mock-immersive-3')); assert.ok(!overview.includes('请用一句话') && !overview.includes('铜灯亮了一下'), 'backstage does not leak message content'); assert.ok(/累计调用\s*1/.test(overview)); assert.ok(/累计 Tokens\s*55/.test(overview)); assert.ok(/上下文预算占用/.test(overview));
    assert.equal(await drawer.locator('input, textarea, select, [contenteditable="true"]').count(), 0, 'backstage exposes no editing controls');
    await page.screenshot({ path: path.join(shots, 'v3.0-chat-backstage.png') });
    await drawer.locator('[data-tab="calls"]').click(); await page.waitForSelector('.v-chat-bs-call'); assert.equal(await drawer.locator('.v-chat-bs-call').count(), 1);
    const callText = await drawer.locator('.v-chat-bs-call').innerText(); assert.ok(callText.includes('成功') && callText.includes('发送')); assert.ok(callText.includes('mock-immersive-3') && callText.includes('沉浸对话配置') && callText.includes('沉浸预设')); assert.ok(/tokens\s*55/.test(callText), 'call shows real total tokens: ' + callText); assert.ok(/输入\s*40/.test(callText), 'call shows prompt tokens'); assert.ok(/输出\s*15/.test(callText), 'call shows completion tokens'); assert.ok(/延迟\s*\d+(\.\d+)?(ms|s)/.test(callText)); assert.ok(/首 token\s*\d+(\.\d+)?(ms|s)/.test(callText)); assert.equal(await drawer.locator('.v-chat-bs-call-error').count(), 0);
    await drawer.locator('[data-tab="media"]').click(); assert.ok((await drawer.locator('[data-testid="backstage-media-empty"]').innerText()).includes('还没有媒体任务')); await drawer.locator('[data-tab="automation"]').click(); assert.ok((await drawer.locator('[data-testid="backstage-automation-placeholder"]').innerText()).includes('纯手动'));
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
  });

  const openMediaSettings = async () => {
    if (!(await page.locator('[data-testid="chat-backstage"]').count())) await page.locator('[data-testid="chat-backstage-toggle"]').click();
    const drawer = page.locator('[data-testid="chat-backstage"]'); await drawer.waitFor({ state: 'visible' }); await drawer.locator('[data-tab="media"]').click(); const panel = drawer.locator('[data-testid="chat-media-bindings"]'); await panel.waitFor({ state: 'visible' }); return { drawer, panel };
  };
  const closeBackstage = async () => { const drawer = page.locator('[data-testid="chat-backstage"]'); if (await drawer.count()) { await drawer.locator('[data-action="chat-backstage-close"]').click(); await drawer.waitFor({ state: 'hidden' }); } };
  const saveMediaSettings = async () => { const button = page.locator('[data-testid="chat-backstage"] [data-action="media-bindings-save"]'); await button.click(); await sleep(280); await waitUntil(async () => (await button.count()) === 1 && !(await button.isDisabled()), 5000, 50, 'media settings save completed'); await sleep(100); await closeBackstage(); };

  await step('B 模型设置迁入对话后台：分别绑定图像/TTS/STT具名配置并保存，输入框上方不再有常驻媒体工具栏', async () => {
    const { panel } = await openMediaSettings();
    for (const kind of ['image', 'tts', 'stt']) {
      const opts = await panel.locator(`select[data-binding="${kind}"] option`).allInnerTexts(); assert.ok(opts.some((t) => t.includes('对话' + kind + '配置'))); await panel.locator(`select[data-binding="${kind}"]`).selectOption(mediaConfigs[kind].id);
    }
    await saveMediaSettings();
    const saved = await api('/api/settings'); assert.deepEqual(saved.chatMedia, { imageConfigId: mediaConfigs.image.id, ttsConfigId: mediaConfigs.tts.id, sttConfigId: mediaConfigs.stt.id });
    assert.equal((await api('/api/chat/media/settings')).options.image[0].valid, true);
    assert.equal(await page.locator('[data-testid="chat-media-bindings"], [data-action="media-image-toggle"], [data-testid="chat-image-prompt"], .v-media-dock').count(), 0, 'no media settings or image panel sits above the message composer');
  });

  await step('B /画 在输入框直接触发：回复生成期间出现内嵌占位，完成后图片位于同一助手消息内；正文/输入框不受污染，刷新保留', async () => {
    await page.locator('[data-testid="chat-conv-toggle"]').click(); const drawer = page.locator('.v-conv-sidebar.is-fullscreen-drawer'); await drawer.waitFor({ state: 'visible' }); await drawer.locator('.v-conv-row', { hasText: '第一篇沉浸对话' }).locator('.v-conv-select').click();
    await waitUntil(async () => (await page.locator('.v-thread-sub').textContent()) === '第一篇沉浸对话', 5000, 60, 'switched back to chat with assistant'); await waitUntil(async () => (await page.locator('.v-message.role-assistant').count()) > 0, 5000, 60, 'assistant messages visible');
    const chatBefore = upstreamRequests.length, imageBefore = mediaRequests.filter((r) => r.kind === 'image').length, assistantBefore = await page.locator('.v-message.role-assistant').count();
    await page.locator('#composer-input').fill('/画 暮色港口的铜灯，安静的氛围'); await page.locator('#send-btn').click();
    await waitUntil(async () => (await page.locator('.v-message.role-user').allInnerTexts()).some((t) => t.includes('暮色港口的铜灯') && !t.includes('/画')), 5000, 70, 'normal user turn persisted without slash command');
    await waitUntil(async () => (await page.locator('.v-message.role-assistant').count()) > assistantBefore, 9000, 70, 'new assistant target for inline image'); const assistant = page.locator('.v-message.role-assistant').last(); const assistantId = await assistant.getAttribute('data-message-id');
    const block = assistant.locator('[data-testid="message-media-block"][data-media-kind="image"]'); await block.waitFor({ state: 'visible' }); assert.ok(['pending','generating'].includes(await block.getAttribute('data-media-status')), 'inline placeholder appears while image is generated'); assert.equal(await page.locator('#composer-input').isDisabled(), false);
    await waitUntil(async () => (await block.getAttribute('data-media-status')) === 'ready', 10000, 80, 'inline image ready'); assert.equal(upstreamRequests.length, chatBefore + 1, 'explicit draw command runs one normal chat turn'); assert.equal(mediaRequests.filter((r) => r.kind === 'image').length, imageBefore + 1);
    const img = block.locator('img'); await img.waitFor({ state: 'visible' }); await waitUntil(async () => img.evaluate((el) => el.complete && el.naturalWidth > 0), 6000, 60, 'inline image decoded'); const src = await img.getAttribute('src'); assert.ok(src?.startsWith('/api/chat/media/') && src.endsWith('/content')); const fetched = await fetch(new URL(src, base)); assert.equal(fetched.status, 200); assert.equal(fetched.headers.get('content-type'), 'image/png'); assert.ok(Buffer.from(await fetched.arrayBuffer()).equals(generatedImage), 'inline image bytes equal upstream output');
    const jobId = await block.getAttribute('data-media-job-id'); const job = (await api(`/api/chat/media?sessionId=${s1.id}`)).items.find((j) => j.id === jobId); assert.equal(job.status, 'ready'); assert.equal(job.kind, 'image'); assert.equal(job.configId, mediaConfigs.image.id); assert.equal(job.model, 'mock-image'); assert.equal(job.prompt, '暮色港口的铜灯，安静的氛围'); assert.equal(job.blockId, await block.getAttribute('data-media-block-id'));
    const storedBlock = (await api(`/api/chat/blocks?sessionId=${s1.id}`)).blocks.find((b) => b.id === job.blockId); assert.equal(storedBlock.targetMessageId, assistantId); assert.equal(storedBlock.slot, 'inline'); assert.equal(storedBlock.anchor, 'end'); assert.equal(storedBlock.ownerType, 'message'); assert.equal((await assistant.innerText()).includes('暮色里，铜灯亮了一下。'), true, 'media block never alters canonical assistant text');
    await page.reload({ waitUntil: 'domcontentloaded' }); await page.waitForFunction(() => window.__itavern?.app?.loaded === true, null, { timeout: 16000 }); await page.waitForSelector('.v-chat-layout:not(.is-fullscreen) .v-thread'); assert.equal(await page.locator('#app.is-chat-immersive').count(), 0, 'reload returns to normal windowed mode, never automatic fullscreen'); await page.locator('[data-testid="chat-fullscreen-toggle"]').click(); await page.waitForSelector('.v-chat-layout.is-fullscreen'); await waitUntil(async () => (await page.locator(`.v-message[data-message-id="${assistantId}"] [data-testid="message-media-block"][data-media-kind="image"][data-media-status="ready"]`).count()) === 1, 10000, 90, 'inline image restored inside same saved message'); assert.equal(await page.locator('.v-conv-sidebar').count(), 0); assert.equal(await page.locator('#composer-input').inputValue(), ''); assert.equal(await page.locator('[data-testid="chat-media-bindings"]').count(), 0);
  });

  await step('B 朗读成为助手消息功能：同一消息内先出现语音占位，再原位变为音频播放器；正文、上下文与输入框不变', async () => {
    const assistant = page.locator('.v-message.role-assistant').last(); const msgId = await assistant.getAttribute('data-message-id'); const canonical = await assistant.locator('.v-msg-body').innerText(); const ttsBefore = mediaRequests.filter((r) => r.kind === 'tts').length;
    await assistant.locator('[data-action="message-speak"]').click(); const block = assistant.locator('[data-testid="message-media-block"][data-media-kind="tts"]'); await block.waitFor({ state: 'visible' }); await waitUntil(async () => (await block.getAttribute('data-media-status')) === 'ready', 10000, 80, 'inline TTS ready');
    const audio = block.locator('audio'); await audio.waitFor({ state: 'visible' }); const src = await audio.getAttribute('src'); const fetched = await fetch(new URL(src, base)); assert.equal(fetched.status, 200); assert.equal(fetched.headers.get('content-type'), 'audio/wav'); assert.ok(Buffer.from(await fetched.arrayBuffer()).equals(generatedAudio)); assert.equal(mediaRequests.filter((r) => r.kind === 'tts').length, ttsBefore + 1);
    const jobId = await block.getAttribute('data-media-job-id'); const job = (await api(`/api/chat/media/${jobId}`)); assert.equal(job.configId, mediaConfigs.tts.id); assert.equal(job.messageId, msgId); assert.equal(job.model, 'mock-tts'); assert.equal(mediaRequests.filter((r) => r.kind === 'tts').at(-1).payload.input, '暮色里，铜灯亮了一下。'); const storedBlock = (await api(`/api/chat/blocks?sessionId=${s1.id}`)).blocks.find((b) => b.jobId === jobId); assert.equal(storedBlock.targetMessageId, msgId); assert.equal(storedBlock.slot, 'inline'); assert.ok((await assistant.locator('.v-msg-body').innerText()).includes(canonical.trim().split('\n')[0]), 'message text remains untouched'); assert.equal(await page.locator('#composer-input').inputValue(), '');
  });

  await step('B 语音转文字嵌入输入框：回形针上传音频后文字直接进入可编辑 textarea，不发送、不在消息流增加音频块，原录音仍留存', async () => {
    const chatBefore = upstreamRequests.length, blockBefore = await page.locator('[data-testid="message-media-block"]').count(); const composerBefore = await page.locator('#composer-input').inputValue(); const audioInput = page.locator('[data-testid="chat-media-audio-file"]'); const voice = Buffer.from('FAKE-WEBM-VOICE-ATTACHMENT'); await audioInput.setInputFiles({ name: '我的语音.webm', mimeType: 'audio/webm', buffer: voice });
    await waitUntil(async () => (await page.locator('#composer-input').inputValue()) === '这是语音转写的测试文本。', 8000, 70, 'transcript inserted into editable composer'); assert.equal(upstreamRequests.length, chatBefore, 'transcription alone never sends a chat message'); assert.equal(await page.locator('[data-testid="message-media-block"]').count(), blockBefore, 'STT is input, not a message block'); assert.equal(await page.locator('[data-testid="composer-mic-btn"]').isVisible(), true); assert.equal(await page.locator('[data-testid="composer-audio-upload-btn"]').isVisible(), true); assert.equal(await page.locator('.v-composer-media-tools').count() > 0, true);
    const job = await waitUntil(async () => { const r = await api(`/api/chat/media?sessionId=${s1.id}`); return r.items.find((j) => j.kind === 'stt' && j.status === 'ready'); }, 8000, 80, 'STT job ready'); assert.equal(job.transcript, '这是语音转写的测试文本。'); assert.equal(job.configId, mediaConfigs.stt.id); assert.equal(job.messageId, null); assert.equal(mediaRequests.filter((r) => r.kind === 'stt').length, 1);
    const response = await fetch(new URL(job.contentUrl, base)); assert.equal(response.status, 200); assert.equal(response.headers.get('content-type'), 'audio/webm'); assert.ok(Buffer.from(await response.arrayBuffer()).equals(voice), 'original recording bytes retained'); assert.equal((await api(`/api/chat/blocks?sessionId=${s1.id}`)).blocks.some((b) => b.jobId === job.id), false, 'STT job has no message block');
    await page.locator('#composer-input').fill((await page.locator('#composer-input').inputValue()) + '（已人工修改）'); assert.equal(await page.locator('#composer-input').inputValue(), '这是语音转写的测试文本。（已人工修改）'); await page.locator('#composer-input').fill('');
  });

  await step('B 对话后台媒体任务与内嵌块同源：三项真实任务、已完成只读、刷新不触发生成，页面无上方媒体托盘', async () => {
    const before = mediaRequests.length; const { drawer } = await openMediaSettings(); await waitUntil(async () => (await drawer.locator('[data-media-job-id]').count()) === 3, 5000, 70, 'three media jobs in backstage'); const kinds = await drawer.locator('[data-media-job-id]').evaluateAll((els) => els.map((e) => e.getAttribute('data-media-kind'))); assert.ok(kinds.includes('image') && kinds.includes('tts') && kinds.includes('stt')); assert.equal(await drawer.locator('[data-media-status="ready"]').count(), 3); assert.equal(await drawer.locator('[data-action="media-retry"], [data-action="media-cancel"]').count(), 0);
    await page.screenshot({ path: path.join(shots, 'v3.1-chat-media-inline-backstage.png') }); await drawer.locator('button[title="刷新"]').click(); await sleep(160); assert.equal(mediaRequests.length, before); await closeBackstage();
  });

  await step('C 受限规划选择内嵌位置：模型提议 image.generate 由宿主校验创建真实任务，图像占位进入当前回复且与来源绑定；纯文本照常流式', async () => {
    const { panel } = await openMediaSettings(); const toggle = panel.locator('[data-testid="chat-tool-assist-toggle"]'); assert.equal(await toggle.isChecked(), false); await toggle.check(); await panel.locator('[data-testid="chat-planner-select"]').selectOption(config.id); await saveMediaSettings(); const toolsSaved = await api('/api/settings'); assert.equal(toolsSaved.chatTools.enabled, true); assert.equal(toolsSaved.chatTools.plannerConfigId, config.id);
    const chatBefore = upstreamRequests.length, imageBefore = mediaRequests.filter((r) => r.kind === 'image').length, assistantBefore = await page.locator('.v-message.role-assistant').count(); await page.locator('#composer-input').fill('请把窗边那只白猫画下来。'); await page.locator('#send-btn').click();
    await waitUntil(async () => (await page.locator('.v-message.role-user').allInnerTexts()).some((t) => t.includes('请把窗边那只白猫画下来')), 5000, 70, 'planned user turn persisted'); await waitUntil(async () => (await page.locator('.v-message.role-assistant').count()) > assistantBefore, 10000, 80, 'main assistant reply added'); const assistant = page.locator('.v-message.role-assistant').last(); const assistantId = await assistant.getAttribute('data-message-id');
    await waitUntil(async () => upstreamRequests.length >= chatBefore + 2, 10000, 70, 'planner and main upstream requests observed'); await sleep(180); const newReqs = upstreamRequests.slice(chatBefore); assert.equal(newReqs.length, 2); assert.equal(newReqs[0].payload.stream, false); assert.ok(newReqs[0].payload.messages[0].content.includes('restricted media planner')); assert.ok(newReqs[0].payload.messages[0].content.includes('placement')); assert.equal(newReqs[1].payload.stream, true); assert.ok(newReqs[1].payload.messages.some((m) => m.role === 'system' && String(m.content).includes('Host-executed media tool result')));
    await waitUntil(async () => mediaRequests.filter((r) => r.kind === 'image').length === imageBefore + 1, 10000, 80, 'planner image runtime executed'); const plannedImage = mediaRequests.filter((r) => r.kind === 'image').at(-1); assert.equal(plannedImage.payload.prompt, '一只白猫坐在窗边看雨，柔和暖光'); assert.equal(plannedImage.payload.size, '512x512');
    const block = assistant.locator('[data-testid="message-media-block"][data-media-kind="image"]'); await waitUntil(async () => (await block.count()) === 1 && (await block.getAttribute('data-media-status')) === 'ready', 10000, 80, 'planner image ready inline in current reply'); const jobId = await block.getAttribute('data-media-job-id'); const stored = await waitUntil(async () => { const r = await api(`/api/chat/media?sessionId=${s1.id}`); const j = r.items.find((x) => x.id === jobId); const b = r.blocks.find((x) => x.jobId === jobId); return j && b && j.status === 'ready' && b.targetMessageId === assistantId ? { j, b } : null; }, 8000, 80, 'planner image bound to persisted current reply'); assert.equal(stored.b.slot, 'inline'); assert.equal(stored.b.anchor, 'end'); assert.equal(stored.b.ownerType, 'message'); assert.equal(stored.b.triggerMessageId, null, 'planned image has no persisted trigger message before its turn; binding uses pending turn id'); assert.ok(!JSON.stringify(newReqs[1].payload.messages).includes('雨夜港口，铜灯微亮'), 'prior explicit prompt not leaked');
    const { drawer: bs } = await openMediaSettings(); await bs.locator('[data-tab="calls"]').click(); await waitUntil(async () => (await bs.innerText()).includes('辅助规划'), 5000, 70, 'planner call in ledger'); const ledgerText = await bs.innerText(); assert.ok(ledgerText.includes('辅助规划') && ledgerText.includes('43')); await bs.locator('[data-tab="automation"]').click(); assert.ok((await bs.locator('[data-testid="backstage-automation-assisted"]').innerText()).includes('辅助规划')); await bs.locator('[data-tab="media"]').click(); await waitUntil(async () => (await bs.locator('[data-media-kind="image"][data-media-status="ready"]').count()) === 2, 5000, 70, 'both images listed in backstage'); await closeBackstage();
  });

  await step('D 自动配图与朗读直接嵌入对应新回复：显式开启后真实异步生成；同一消息重新生成不重复计费或创建块', async () => {
    const { panel } = await openMediaSettings(); assert.equal(await panel.locator('[data-testid="chat-auto-illustrate"]').isChecked(), false); assert.equal(await panel.locator('[data-testid="chat-auto-narrate"]').isChecked(), false); assert.equal(await panel.locator('[data-testid="chat-voice-auto-send"]').isChecked(), false, 'all automation defaults off'); await panel.locator('[data-testid="chat-tool-assist-toggle"]').uncheck(); await panel.locator('[data-testid="chat-auto-illustrate"]').check(); await panel.locator('[data-testid="chat-auto-narrate"]').check(); await saveMediaSettings(); const saved = await api('/api/settings'); assert.deepEqual({ i: saved.chatAutomation.autoIllustrate, n: saved.chatAutomation.autoNarrate, v: saved.chatAutomation.voiceAutoSend, p: saved.chatTools.enabled }, { i: true, n: true, v: false, p: false });
    const chatBefore = upstreamRequests.length, imageBefore = mediaRequests.filter((r) => r.kind === 'image').length, ttsBefore = mediaRequests.filter((r) => r.kind === 'tts').length, assistantBefore = await page.locator('.v-message.role-assistant').count(); await page.locator('#composer-input').fill('再讲一句适合配图的话。'); await page.locator('#send-btn').click(); await waitUntil(async () => (await page.locator('.v-message.role-assistant').count()) > assistantBefore, 10000, 80, 'new assistant for automation'); await waitUntil(async () => upstreamRequests.length === chatBefore + 1, 8000, 70, 'automation adds no chat calls'); const assistant = page.locator('.v-message.role-assistant').last(); const assistantId = await assistant.getAttribute('data-message-id');
    await waitUntil(async () => mediaRequests.filter((r) => r.kind === 'image').length === imageBefore + 1 && mediaRequests.filter((r) => r.kind === 'tts').length === ttsBefore + 1, 12000, 100, 'auto image/TTS executed'); assert.ok(mediaRequests.filter((r) => r.kind === 'image').at(-1).payload.prompt.includes('为这段故事配一张插画')); assert.equal(mediaRequests.filter((r) => r.kind === 'tts').at(-1).payload.input, '暮色里，铜灯亮了一下。');
    const autoResult = await waitUntil(async () => { const r = await api(`/api/chat/media?sessionId=${s1.id}`); const auto = r.items.filter((j) => j.automation && j.messageId === assistantId); const blocks = r.blocks.filter((b) => b.targetMessageId === assistantId && b.automation); return auto.length === 2 && auto.every((j) => j.status === 'ready') && blocks.length === 2 ? { auto, blocks } : null; }, 12000, 100, 'auto jobs+blocks ready and attributed'); const autoImage = autoResult.auto.find((j) => j.automation === 'illustrate'), autoTts = autoResult.auto.find((j) => j.automation === 'narrate'); assert.equal(autoImage.kind, 'image'); assert.equal(autoTts.kind, 'tts'); for (const b of autoResult.blocks) { assert.equal(b.slot, 'inline'); assert.equal(b.ownerType, 'message'); assert.equal(b.ownerId, assistantId); }
    const inline = assistant.locator('[data-testid="message-media-block"]'); await waitUntil(async () => (await assistant.locator('[data-testid="message-media-block"][data-media-kind="image"][data-media-status="ready"]').count()) === 1 && (await assistant.locator('[data-testid="message-media-block"][data-media-kind="tts"][data-media-status="ready"]').count()) === 1, 6000, 80, 'auto image and audio render inline inside new reply'); assert.equal(await inline.count(), 2); assert.equal(upstreamRequests.length, chatBefore + 1);
    await assistant.scrollIntoViewIfNeeded(); await page.screenshot({ path: path.join(shots, 'v3.1-chat-inline-media.png') });
    await assistant.locator('button', { hasText: '重新生成' }).click(); await waitUntil(async () => upstreamRequests.length === chatBefore + 2, 10000, 80, 'regenerated main call'); await waitUntil(async () => (await page.locator('.v-message.role-assistant').last().innerText()).includes('铜灯亮了一下'), 10000, 80, 'regenerated reply completed'); await sleep(1000);
    const afterRegen = await api(`/api/chat/media?sessionId=${s1.id}`); assert.equal(afterRegen.items.filter((j) => j.automation && j.messageId === assistantId).length, 2, 'no duplicate automatic jobs'); assert.equal(afterRegen.blocks.filter((b) => b.targetMessageId === assistantId && b.automation).length, 2, 'no duplicate automatic blocks'); assert.equal(mediaRequests.filter((r) => r.kind === 'image').length, imageBefore + 1); assert.equal(mediaRequests.filter((r) => r.kind === 'tts').length, ttsBefore + 1);
    const { drawer: bs } = await openMediaSettings(); await bs.locator('[data-tab="automation"]').click(); const autoText = await bs.locator('[data-testid="backstage-automation-assisted"]').innerText(); assert.ok(autoText.includes('自动配图：开启') && autoText.includes('自动朗读：开启') && autoText.includes('语音自动发送：关闭')); await bs.locator('[data-tab="media"]').click(); const modes = await bs.locator('.v-chat-bs-call-mode').allInnerTexts(); assert.ok(modes.some((t) => t.includes('生图 · 自动')) && modes.some((t) => t.includes('朗读 · 自动'))); await closeBackstage();
  });

  await step('D 语音自动发送显式开启：转写内嵌输入框后3秒倒计时可取消，编辑取消不发送；不改动时只发送一次且无自动媒体', async () => {
    const { panel } = await openMediaSettings(); await panel.locator('[data-testid="chat-auto-illustrate"]').uncheck(); await panel.locator('[data-testid="chat-auto-narrate"]').uncheck(); await panel.locator('[data-testid="chat-voice-auto-send"]').check(); await saveMediaSettings(); const saved = await api('/api/settings'); assert.equal(saved.chatAutomation.voiceAutoSend, true); assert.equal(saved.chatAutomation.autoIllustrate, false); assert.equal(saved.chatAutomation.autoNarrate, false);
    const input = page.locator('[data-testid="chat-media-audio-file"]'); const chatBefore = upstreamRequests.length, userBefore = await page.locator('.v-message.role-user').count(), mediaBefore = mediaRequests.length; await input.setInputFiles({ name: '取消发送.webm', mimeType: 'audio/webm', buffer: Buffer.from('VOICE-AUTOSEND-CANCEL') }); await waitUntil(async () => (await page.locator('#composer-input').inputValue()) === '这是语音转写的测试文本。', 8000, 70, 'first transcript in composer'); await waitUntil(async () => (await page.locator('[data-testid="voice-autosend-countdown"]').count()) === 1, 1500, 50, 'inline countdown visible'); assert.ok((await page.locator('[data-testid="voice-autosend-countdown"]').innerText()).includes('3'));
    await page.locator('#composer-input').fill('这是语音转写的测试文本。不要自动发送'); await waitUntil(async () => (await page.locator('[data-testid="voice-autosend-countdown"]').count()) === 0, 1500, 50, 'editing cancels countdown'); await sleep(3400); assert.equal(upstreamRequests.length, chatBefore, 'editing cancels auto send'); assert.equal(await page.locator('.v-message.role-user').count(), userBefore); assert.equal(await page.locator('#composer-input').inputValue(), '这是语音转写的测试文本。不要自动发送');
    await input.setInputFiles({ name: '确认发送.webm', mimeType: 'audio/webm', buffer: Buffer.from('VOICE-AUTOSEND-CONFIRM') }); await waitUntil(async () => (await page.locator('#composer-input').inputValue()) === '这是语音转写的测试文本。', 8000, 70, 'second transcript replaces draft'); await waitUntil(async () => (await page.locator('[data-testid="voice-autosend-countdown"]').count()) === 1, 1500, 50, 'second countdown visible'); assert.equal(upstreamRequests.length, chatBefore); await waitUntil(async () => upstreamRequests.length === chatBefore + 1, 7000, 80, 'auto-send fired exactly once'); await waitUntil(async () => (await page.locator('.v-message.role-user').allInnerTexts()).some((t) => t.includes('这是语音转写的测试文本。')), 6000, 70, 'sent transcript persisted'); await waitUntil(async () => (await page.locator('.v-message.role-assistant').last().innerText()).includes('铜灯亮了一下'), 8000, 80, 'text reply after auto-send'); await sleep(600);
    assert.equal(upstreamRequests.length, chatBefore + 1); assert.equal(await page.locator('#composer-input').inputValue(), ''); assert.equal(await page.locator('[data-testid="voice-autosend-countdown"]').count(), 0); assert.equal(mediaRequests.length, mediaBefore + 2, 'two uploads each made one STT request only'); assert.ok(mediaRequests.slice(mediaBefore).every((r) => r.kind === 'stt')); assert.equal(await page.locator('.v-message.role-user').count(), userBefore + 1); assert.equal(await page.locator('.v-message.role-assistant').last().locator('[data-testid="message-media-block"]').count(), 0, 'no auto media when both switches are off');
    assert.deepEqual(pageErrors, []);
  });

  await step('P3-C 同一事件循环双击发送只创建一个回合与一条助手回复', async () => {
    const uBefore = await page.locator('.v-message.role-user').count(), aBefore = await page.locator('.v-message.role-assistant').count(), rBefore = upstreamRequests.length;
    await page.locator('#composer-input').fill('只应发送一次的幂等测试');
    await page.evaluate(() => { const btn = document.querySelector('#send-btn'); btn.click(); btn.click(); });
    await waitUntil(async () => upstreamRequests.length === rBefore + 1, 5000, 40, 'one upstream request'); await waitUntil(async () => (await page.locator('.v-message.role-assistant').count()) === aBefore + 1 && (await page.locator('#send-btn').count()) === 1, 8000, 50, 'one completed turn'); await sleep(450);
    assert.equal(upstreamRequests.length, rBefore + 1, 'double click must not issue two upstream calls'); assert.equal(await page.locator('.v-message.role-user').count(), uBefore + 1); assert.equal(await page.locator('.v-message.role-assistant').count(), aBefore + 1); const saved = await api(`/api/sessions/${s1.id}/messages`); const arr = Array.isArray(saved) ? saved : saved.items || saved.messages; assert.equal(arr.filter((m) => m.role === 'user' && String(m.candidates?.[0] ?? m.content ?? '').includes('只应发送一次的幂等测试')).length, 1);
  });

  await step('P3-C 慢回复期间切会话：自动媒体仍只归发起会话，不写入新会话', async () => {
    await api('/api/settings', { method: 'PATCH', body: JSON.stringify({ chatAutomation: { autoIllustrate: true, autoNarrate: false, voiceAutoSend: false } }) });
    await page.reload({ waitUntil: 'domcontentloaded' }); await page.waitForFunction(() => window.__itavern?.app?.loaded === true, null, { timeout: 16000 }); await page.waitForSelector('.v-thread');
    await page.evaluate((id) => window.__itavern.chat.switchConversation(id), s2.id); await waitUntil(async () => (await page.locator('.v-thread-sub').textContent()) === '另一篇待切换对话', 5000, 50, 'fresh origin session selected');
    const savedAuto = await api('/api/settings'); assert.equal(savedAuto.chatAutomation.autoIllustrate, true, 'auto illustrate persisted before send'); assert.equal(savedAuto.chatAutomation.voiceAutoSend, false); assert.equal(savedAuto.chatAutomation.voiceAutoSend, false); const imgBefore = mediaRequests.filter((r) => r.kind === 'image').length, rBefore = upstreamRequests.length, s2Before = (await api(`/api/chat/media?sessionId=${s2.id}`)).items.length, s1Before = (await api(`/api/chat/media?sessionId=${s1.id}`)).items.length; assert.equal(s2Before, 0, 'fresh origin has no prior jobs or cooldown');
    await page.locator('#composer-input').fill('测试自动媒体切会话'); await page.locator('#send-btn').click(); await waitUntil(() => upstreamRequests.length === rBefore + 1, 5000, 40, 'slow origin generation started');
    await page.evaluate((id) => window.__itavern.session.selectSession(id), s1.id); await waitUntil(async () => (await page.locator('.v-thread-sub').textContent()) === '第一篇沉浸对话', 4000, 50, 'view switched while origin still streaming');
    await waitUntil(() => mediaRequests.filter((r) => r.kind === 'image').length === imgBefore + 1, 10000, 80, 'automatic image generated for origin');
    const s2Media = await waitUntil(async () => { const r = await api(`/api/chat/media?sessionId=${s2.id}`); return r.items.find((j) => j.automation === 'illustrate' && j.prompt?.includes('这是发往原会话的慢回复')) ? r : null; }, 5000, 80, 'origin auto image persisted');
    const job = s2Media.items.find((j) => j.automation === 'illustrate' && j.prompt?.includes('这是发往原会话的慢回复')); assert.equal(job.sessionId, s2.id); assert.equal(job.kind, 'image'); await waitUntil(async () => { const r = await api(`/api/chat/media?sessionId=${s2.id}`); return r.items.some((j) => j.id === job.id && j.status === 'ready'); }, 8000, 80, 'origin automatic media ready'); await waitUntil(async () => { const r = await api(`/api/chat/media?sessionId=${s2.id}`); return !r.items.some((j) => ['pending','generating','queued'].includes(String(j.status).toLowerCase())) && !r.blocks.some((b) => ['pending','generating','queued'].includes(String(b.status).toLowerCase())); }, 5000, 80, 'origin media blocks settled'); await sleep(850);
    const s1After = await api(`/api/chat/media?sessionId=${s1.id}`); assert.equal(s1After.items.length, s1Before, 'new active session has no cross-session job'); assert.equal(s1After.items.filter((j) => j.automation && j.prompt?.includes('这是发往原会话的慢回复')).length, 0);
    await api('/api/settings', { method: 'PATCH', body: JSON.stringify({ chatAutomation: { autoIllustrate: false, autoNarrate: false, voiceAutoSend: false } }) });
    await page.reload({ waitUntil: 'domcontentloaded' }); await page.waitForFunction(() => window.__itavern?.app?.loaded === true, null, { timeout: 16000 }); await page.waitForSelector('.v-thread'); await page.evaluate((id) => window.__itavern.chat.switchConversation(id), s2.id); await waitUntil(async () => (await page.locator('.v-thread-sub').textContent()) === '另一篇待切换对话', 5000, 50, 'return origin view with automation disabled');
  });

  await step('P3-C 上游缺少完成标记只发半句：不标为完整成功，保留部分并显示已停止', async () => {
    const aBefore = await page.locator('.v-message.role-assistant').count(), rBefore = upstreamRequests.length;
    await page.locator('#composer-input').fill('测试提前断开'); await page.locator('#send-btn').click(); await waitUntil(() => upstreamRequests.length === rBefore + 1, 5000, 40, 'EOF upstream called');
    await waitUntil(async () => (await page.locator('.v-message.role-assistant').count()) === aBefore + 1 && (await page.locator('#send-btn').count()) === 1, 8000, 60, 'incomplete turn finalized');
    const canonical = await waitUntil(async () => { const saved = await api(`/api/sessions/${s2.id}/messages`); const arr = Array.isArray(saved) ? saved : saved.items || saved.messages; const row = arr.filter((m) => m.role === 'assistant').at(-1); return row && row.stopped === true && JSON.stringify(row).includes('未完成的半句') ? saved : null; }, 5000, 80, 'canonical partial saved with stopped flag');
    const last = page.locator('.v-message.role-assistant').last(); await waitUntil(async () => { const tx = await last.innerText(); return tx.includes('未完成的半句') && tx.includes('已停止'); }, 4000, 60, 'partial reply rendered as stopped'); const text = await last.innerText(); assert.ok(text.includes('未完成的半句'), 'received partial visible: '+JSON.stringify(text)); assert.ok(text.includes('已停止'), 'partial flagged incomplete');
  });

  await step('P3-C 麦克风权限迟到：切会话撤销等待，轨道立即停止且不创建转写；手动停止只提交一次', async () => {
    const before = (await api(`/api/chat/media?sessionId=${s2.id}`)).items.length;
    await page.evaluate(() => { const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices); window.__p3cRestoreMic = () => { navigator.mediaDevices.getUserMedia = original; }; window.__p3cMic = { stopped: 0, starts: 0, release: null }; navigator.mediaDevices.getUserMedia = () => new Promise((resolve) => { window.__p3cMic.release = () => resolve({ getTracks: () => [{ stop: () => { window.__p3cMic.stopped += 1; } }] }); });
      class FakeRec { constructor(stream) { this.stream = stream; this.state = 'inactive'; this.mimeType = 'audio/webm;codecs=opus'; } static isTypeSupported() { return true; } start() { this.state = 'recording'; window.__p3cMic.starts += 1; } stop() { this.state = 'inactive'; this.ondataavailable?.({ data: new Blob(['late-greeting'], { type: 'audio/webm' }) }); this.onstop?.(); } } window.MediaRecorder = FakeRec; });
    const mic = page.locator('[data-testid="composer-mic-btn"]'); await mic.click(); await waitUntil(() => page.evaluate(() => !!window.__p3cMic.release), 2000, 30, 'permission pending'); await page.evaluate((id) => window.__itavern.session.selectSession(id), s1.id); await page.evaluate(() => window.__p3cMic.release()); await sleep(300); assert.deepEqual(await page.evaluate(() => ({ stopped: window.__p3cMic.stopped, starts: window.__p3cMic.starts })), { stopped: 1, starts: 0 }, 'late permission must stop track without recording/uploading'); await page.evaluate((id) => window.__itavern.session.selectSession(id), s2.id); await sleep(100);
    assert.equal(await mic.count(), 1); assert.equal((await api(`/api/chat/media?sessionId=${s2.id}`)).items.length, before, 'no STT job from discarded permission');
    await page.evaluate(() => { navigator.mediaDevices.getUserMedia = async () => ({ getTracks: () => [{ stop: () => { window.__p3cMic.stopped += 1; } }] }); }); await mic.click(); await waitUntil(async () => (await page.locator('[data-testid="voice-recording-state"]').count()) === 1, 2000, 40, 'fake recorder started'); await mic.click(); await waitUntil(async () => (await api(`/api/chat/media?sessionId=${s2.id}`)).items.length === before + 1, 5000, 80, 'single STT job after manual stop'); await sleep(200); const after = (await api(`/api/chat/media?sessionId=${s2.id}`)).items; assert.equal(after.length, before + 1); assert.equal(after[0].kind, 'stt'); assert.equal(after[0].sessionId, s2.id); assert.equal(await page.locator('[data-testid="voice-recording-state"]').count(), 0); await page.evaluate(() => { window.__p3cRestoreMic?.(); location.reload(); }); await page.waitForFunction(() => window.__itavern?.app?.loaded === true, null, { timeout: 16000 }); await page.waitForSelector('.v-thread'); assert.equal((await api(`/api/chat/media?sessionId=${s2.id}`)).items.length, before + 1, 'manual stop uploads exactly once');
  });

  await step('空会话不吞界面：进入全屏后删除最后一个会话，自动退出沉浸并恢复宿主导航、会话栏与引导入口', async () => {
    if (!(await page.locator('.v-chat-layout.is-fullscreen').count())) { await page.locator('[data-testid="chat-fullscreen-toggle"]').click(); await page.waitForSelector('.v-chat-layout.is-fullscreen'); }
    const all = (await api('/api/sessions')).items; assert.ok(all.length >= 1); for (const row of all) await api(`/api/sessions/${row.id}`, { method: 'DELETE' });
    await page.evaluate(() => window.__itavern.app.refresh());
    await page.waitForSelector('.v-chat-layout:not(.is-fullscreen) .v-thread'); await page.waitForFunction(() => getComputedStyle(document.querySelector('.topbar')).display !== 'none');
    assert.equal(await page.locator('#app.is-chat-immersive').count(), 0, 'empty workspace must never remain immersive'); assert.equal(await page.locator('.v-conv-sidebar').isVisible(), true, 'normal session sidebar remains visible without sessions'); assert.equal(await page.locator('[data-testid="chat-fullscreen-toggle"]').count(), 0, 'no fullscreen toggle without an active conversation');
    const bodyText = await page.locator('body').innerText(); for (const label of ['ITavern', '角色库', '导入', '插件']) assert.ok(bodyText.includes(label), `host navigation remains available: ${label}`); assert.ok(bodyText.includes('还没有会话') && bodyText.includes('去角色库'), 'empty guidance remains visible in the windowed workspace');
    await page.screenshot({ path: path.join(shots, 'v1.2.1-empty-chat-windowed.png') });
    assert.equal(consoleErrors.filter((e) => !e.includes('favicon')).length, 0, consoleErrors.join('\n')); assert.deepEqual(pageErrors, []);
  });
}

try { await main(); } catch (err) { failures.push('fatal: ' + (err?.stack || err)); console.error(err); } finally {
  try { await browser?.close(); } catch {}
  try { backend?.kill(); } catch {}
  try { upstream?.close(); } catch {}
  if (fs.existsSync(tempDir)) { try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {} }
}
const passed = results.filter((r) => r.ok).length;
console.log(`\n--- ITavern chat workspace A+B+C+D+v3.1 browser E2E: ${passed}/${results.length} steps passed ---`);
if (failures.length) { console.log('FAILURES:\n' + failures.join('\n')); console.log('PAGE ERRORS:', pageErrors); console.log('CONSOLE ERRORS:', consoleErrors); console.log('BACKEND LOG TAIL:\n' + backendLog.join('').slice(-2500)); process.exit(1); }
console.log('ALL CHAT WORKSPACE PHASE A STEPS PASSED');
