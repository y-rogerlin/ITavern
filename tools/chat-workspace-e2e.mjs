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
  console.log('\nITavern Phase A — immersive classic chat + read-only backstage (real backend, SQLite, mock upstream, Edge)');
  if (!EDGE) throw new Error('No Edge/Chromium executable');
  const mediaRequests = []; const generatedImage = fs.readFileSync(path.join(ROOT, 'public', 'brand-yln.png'));
  const pcm = Buffer.alloc(1600); const generatedAudio = Buffer.alloc(44 + pcm.length); generatedAudio.write('RIFF', 0); generatedAudio.writeUInt32LE(36 + pcm.length, 4); generatedAudio.write('WAVEfmt ', 8); generatedAudio.writeUInt32LE(16, 16); generatedAudio.writeUInt16LE(1, 20); generatedAudio.writeUInt16LE(1, 22); generatedAudio.writeUInt32LE(8000, 24); generatedAudio.writeUInt32LE(16000, 28); generatedAudio.writeUInt16LE(2, 32); generatedAudio.writeUInt16LE(16, 34); generatedAudio.write('data', 36); generatedAudio.writeUInt32LE(pcm.length, 40); pcm.copy(generatedAudio, 44);
  upstream = http.createServer((req, res) => { const chunks = []; req.on('data', (c) => chunks.push(c)); req.on('end', async () => {
    if (req.method === 'POST' && req.url.endsWith('/chat/completions')) {
      let payload = {}; try { payload = JSON.parse(Buffer.concat(chunks).toString() || '{}'); } catch {} upstreamRequests.push({ at: Date.now(), payload });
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

  await step('B 媒体模型绑定：分别选择图像/TTS/STT具名配置，保存到核心 settings.chatMedia，不借用对话配置', async () => {
    await page.locator('[data-action="media-bindings-toggle"]').click(); const panel = page.locator('[data-testid="chat-media-bindings"]'); await panel.waitFor({ state: 'visible' });
    for (const kind of ['image', 'tts', 'stt']) {
      const opts = await panel.locator(`select[data-binding="${kind}"] option`).allInnerTexts(); assert.ok(opts.some((t) => t.includes('对话' + kind + '配置'))); await panel.locator(`select[data-binding="${kind}"]`).selectOption(mediaConfigs[kind].id);
    }
    await panel.locator('[data-action="media-bindings-save"]').click(); await panel.waitFor({ state: 'hidden' });
    const saved = await api('/api/settings'); assert.deepEqual(saved.chatMedia, { imageConfigId: mediaConfigs.image.id, ttsConfigId: mediaConfigs.tts.id, sttConfigId: mediaConfigs.stt.id });
    assert.equal((await api('/api/chat/media/settings')).options.image[0].valid, true);
  });

  await step('B 显式生图：真实的图像配置异步生成附件，聊天输入不被阻塞，任务关联到当前助手消息，刷新仍在后台列表', async () => {
    // Return to the first story-like chat fixture which already contains assistant replies from the Phase A send.
    await page.locator('[data-testid="chat-conv-toggle"]').click(); const drawer = page.locator('.v-conv-sidebar.is-fullscreen-drawer'); await drawer.waitFor({ state: 'visible' }); await drawer.locator('.v-conv-row', { hasText: '第一篇沉浸对话' }).locator('.v-conv-select').click();
    await waitUntil(async () => (await page.locator('.v-thread-sub').textContent()) === '第一篇沉浸对话', 5000, 60, 'switched back to chat with assistant'); await waitUntil(async () => (await page.locator('.v-message.role-assistant').count()) > 0, 5000, 60, 'assistant messages visible');
    const textBefore = await page.locator('.v-messages-scroller').innerText(); const callsBefore = upstreamRequests.length;
    await page.locator('[data-action="media-image-toggle"]').click(); await page.locator('[data-testid="chat-image-prompt"]').fill('暮色港口的铜灯，安静的氛围'); await page.locator('[data-testid="chat-image-submit"]').click();
    const job = page.locator('.v-media-job[data-kind="image"]').first(); await job.waitFor({ state: 'visible' }); assert.ok(['pending', 'generating'].includes(await job.getAttribute('data-status')), 'image job starts asynchronously'); assert.equal(await page.locator('#composer-input').isDisabled(), false, 'main chat composer is not blocked by image generation');
    await waitUntil(async () => (await job.getAttribute('data-status')) === 'ready', 10000, 80, 'image job ready'); assert.equal(upstreamRequests.length, callsBefore, 'explicit image does not invoke the chat model'); assert.equal(mediaRequests.filter((r) => r.kind === 'image').length, 1);
    const img = job.locator('.v-media-job-preview img'); await img.waitFor({ state: 'visible' }); await waitUntil(async () => img.evaluate((el) => el.complete && el.naturalWidth > 0), 6000, 60, 'generated image decoded'); const src = await img.getAttribute('src'); assert.ok(src?.startsWith('/api/chat/media/') && src.endsWith('/content'));
    const fetched = await fetch(new URL(src, base)); assert.equal(fetched.status, 200); assert.equal(fetched.headers.get('content-type'), 'image/png'); assert.ok(Buffer.from(await fetched.arrayBuffer()).equals(generatedImage), 'stored image bytes equal upstream generated bytes');
    const jobId = await job.getAttribute('data-job-id'); const stored = await api(`/api/chat/media/${jobId}`); assert.equal(stored.status, 'ready'); assert.equal(stored.kind, 'image'); assert.equal(stored.configId, mediaConfigs.image.id); assert.equal(stored.model, 'mock-image'); assert.ok(stored.messageId, 'image job is associated with the latest assistant message'); assert.ok((await page.locator('.v-messages-scroller').innerText()).startsWith(textBefore.slice(0, 15)));
    await page.reload({ waitUntil: 'domcontentloaded' }); await page.waitForFunction(() => window.__itavern?.app?.loaded === true, null, { timeout: 16000 }); await page.waitForSelector('.v-chat-layout.is-fullscreen'); await waitUntil(async () => (await page.locator('.v-media-job[data-kind="image"][data-status="ready"]').count()) === 1, 10000, 90, 'image attachment restored after reload');
    assert.equal(await page.locator('.v-conv-sidebar').count(), 0, 'reload returns to default fullscreen'); assert.equal(await page.locator('#composer-input').inputValue(), '', 'generated media is not injected into chat text or composer');
  });

  await step('B 显式朗读：在助手消息点击朗读，TTS 生成真实音频附件并保留来源消息，正文和模型上下文不变', async () => {
    const assistant = page.locator('.v-message.role-assistant').first(); const msgId = await assistant.getAttribute('data-message-id'); const text = await assistant.innerText(); await assistant.locator('[data-action="message-speak"]').click();
    const job = page.locator('.v-media-job[data-kind="tts"]').first(); await job.waitFor({ state: 'visible' }); await waitUntil(async () => (await job.getAttribute('data-status')) === 'ready', 10000, 80, 'TTS job ready');
    const audio = job.locator('.v-media-job-preview audio'); await audio.waitFor({ state: 'visible' }); const src = await audio.getAttribute('src'); const fetched = await fetch(new URL(src, base)); assert.equal(fetched.status, 200); assert.equal(fetched.headers.get('content-type'), 'audio/wav'); assert.ok(Buffer.from(await fetched.arrayBuffer()).equals(generatedAudio));
    const stored = await api(`/api/chat/media/${await job.getAttribute('data-job-id')}`); assert.equal(stored.status, 'ready'); assert.equal(stored.configId, mediaConfigs.tts.id); assert.equal(stored.messageId, msgId); assert.equal(stored.model, 'mock-tts'); assert.equal(mediaRequests.find((r) => r.kind === 'tts').payload.input, '暮色里，铜灯亮了一下。'); assert.ok((await assistant.innerText()).includes(text.trim().split('\n')[0]), 'message text remains untouched');
  });

  await step('B 语音转文字：上传录音由 STT 后台转写，结果自动进入可编辑输入框但不自动发送，原录音可回放', async () => {
    const audioInput = page.locator('[data-testid="chat-media-audio-file"]'); const voice = Buffer.from('FAKE-WEBM-VOICE-ATTACHMENT'); await audioInput.setInputFiles({ name: '我的语音.webm', mimeType: 'audio/webm', buffer: voice });
    const job = page.locator('.v-media-job[data-kind="stt"]').first(); await job.waitFor({ state: 'visible' }); await waitUntil(async () => (await job.getAttribute('data-status')) === 'ready', 10000, 80, 'STT job ready');
    await waitUntil(async () => (await page.locator('#composer-input').inputValue()).includes('这是语音转写的测试文本。'), 5000, 60, 'transcript inserted into editable composer'); assert.equal(upstreamRequests.length, 1, 'transcription alone never auto-sends or calls chat');
    const stored = await api(`/api/chat/media/${await job.getAttribute('data-job-id')}`); assert.equal(stored.transcript, '这是语音转写的测试文本。'); assert.equal(stored.configId, mediaConfigs.stt.id); assert.equal(stored.messageId, null); assert.equal(mediaRequests.filter((r) => r.kind === 'stt').length, 1);
    const response = await fetch(new URL(stored.contentUrl, base)); assert.equal(response.status, 200); assert.equal(response.headers.get('content-type'), 'audio/webm'); assert.ok(Buffer.from(await response.arrayBuffer()).equals(voice), 'original recording bytes are retained');
    await page.locator('#composer-input').fill((await page.locator('#composer-input').inputValue()) + '（已人工修改）'); assert.equal(await page.locator('#composer-input').inputValue(), '这是语音转写的测试文本。（已人工修改）');
  });

  await step('B 对话后台媒体任务：概览真实任务、仅任务操作按钮，刷新读取不触发任何模型，页面零异常', async () => {
    const before = mediaRequests.length; await page.locator('[data-testid="chat-backstage-toggle"]').click(); const drawer = page.locator('[data-testid="chat-backstage"]'); await drawer.waitFor({ state: 'visible' }); await drawer.locator('[data-tab="media"]').click(); await waitUntil(async () => (await drawer.locator('[data-media-job-id]').count()) === 3, 5000, 70, 'three media jobs in backstage');
    const cards = drawer.locator('[data-media-job-id]'); const kinds = await cards.evaluateAll((els) => els.map((e) => e.getAttribute('data-media-kind'))); assert.ok(kinds.includes('image') && kinds.includes('tts') && kinds.includes('stt')); assert.equal(await drawer.locator('[data-media-status="ready"]').count(), 3); assert.equal(await drawer.locator('[data-action="media-retry"], [data-action="media-cancel"]').count(), 0, 'completed media jobs expose no retry/cancel action');
    await page.screenshot({ path: path.join(shots, 'v3.0-chat-media-backstage.png') }); await drawer.locator('button[title="刷新"]').click(); await sleep(160); assert.equal(mediaRequests.length, before, 'reading backstage media never invokes models');
    await page.keyboard.press('Escape'); await drawer.waitFor({ state: 'hidden' });
  });

  await step('C 可选辅助规划：显式开启并绑定规划模型，模型提出 image.generate 经宿主校验创建真实任务，主文本照常流式提交', async () => {
    await page.locator('[data-action="media-bindings-toggle"]').click(); const settingsPanel = page.locator('[data-testid="chat-media-bindings"]'); await settingsPanel.waitFor({ state: 'visible' }); const toggle = settingsPanel.locator('[data-testid="chat-tool-assist-toggle"]'); assert.equal(await toggle.isChecked(), false, 'assisted planning is off by default'); await toggle.check(); await settingsPanel.locator('[data-testid="chat-planner-select"]').selectOption(config.id);
    await page.locator('[data-action="media-bindings-save"]').click(); await settingsPanel.waitFor({ state: 'hidden' }); const toolsSaved = await api('/api/settings'); assert.equal(toolsSaved.chatTools.enabled, true); assert.equal(toolsSaved.chatTools.plannerConfigId, config.id); assert.equal(toolsSaved.chatTools.maxImageCallsPerTurn, 1);
    const chatBefore = upstreamRequests.length, imageBefore = mediaRequests.filter((r) => r.kind === 'image').length, assistantBefore = await page.locator('.v-message.role-assistant').count();
    await page.locator('#composer-input').fill('请把窗边那只白猫画下来。'); await page.locator('#send-btn').click();
    await waitUntil(async () => (await page.locator('.v-message.role-user').allInnerTexts()).some((t) => t.includes('请把窗边那只白猫画下来')), 5000, 70, 'planned user turn persisted'); await waitUntil(async () => (await page.locator('.v-message.role-assistant').count()) > assistantBefore, 10000, 80, 'main assistant reply added after host tool result');
    await waitUntil(async () => upstreamRequests.length >= chatBefore + 2, 10000, 70, 'planner and main upstream requests observed'); await sleep(250); const newReqs = upstreamRequests.slice(chatBefore); assert.equal(newReqs.length, 2, 'exactly one planner call plus one main reply for the turn: ' + JSON.stringify(newReqs.map((r) => ({ stream: r.payload.stream, first: String(r.payload.messages?.[0]?.content || '').slice(0, 55), model: r.payload.model })))); assert.equal(newReqs[0].payload.stream, false); assert.ok(newReqs[0].payload.messages[0].content.includes('restricted media planner')); assert.equal(newReqs[0].payload.messages[0].role, 'system'); assert.equal(newReqs[1].payload.stream, true); assert.ok(newReqs[1].payload.messages.some((m) => m.role === 'system' && String(m.content).includes('Host-executed media tool result')), 'main model receives only bounded host tool result'); assert.ok(!JSON.stringify(newReqs[1].payload.messages).includes('雨夜港口，铜灯微亮'), 'earlier manual prompt is not leaked into chat context');
    await waitUntil(async () => mediaRequests.filter((r) => r.kind === 'image').length === imageBefore + 1, 10000, 80, 'planner image executed through real image runtime'); const plannedImage = mediaRequests.filter((r) => r.kind === 'image').at(-1); assert.equal(plannedImage.payload.prompt, '一只白猫坐在窗边看雨，柔和暖光'); assert.equal(plannedImage.payload.size, '512x512');
    await waitUntil(async () => (await api(`/api/chat/media?sessionId=${s1.id}`)).items.some((j) => j.kind === 'image' && j.prompt === '一只白猫坐在窗边看雨，柔和暖光' && j.status === 'ready'), 10000, 80, 'planned image result ready and visible to session'); assert.equal(upstreamRequests.length, chatBefore + 2, 'no hidden extra model calls');
    await page.locator('[data-testid="chat-backstage-toggle"]').click(); const bs = page.locator('[data-testid="chat-backstage"]'); await bs.waitFor({ state: 'visible' }); await bs.locator('[data-tab="calls"]').click(); await waitUntil(async () => (await bs.innerText()).includes('辅助规划'), 5000, 70, 'planner call visible in ledger'); const ledgerText = await bs.innerText(); assert.ok(ledgerText.includes('辅助规划') && ledgerText.includes('43'), 'planner mode and tokens 43 displayed'); await bs.locator('[data-tab="automation"]').click(); assert.ok((await bs.locator('[data-testid="backstage-automation-assisted"]').innerText()).includes('辅助规划 · 已开启')); await bs.locator('[data-tab="media"]').click(); await waitUntil(async () => (await bs.locator('[data-media-kind="image"][data-media-status="ready"]').count()) === 2, 5000, 70, 'manual and assisted images both listed'); await page.keyboard.press('Escape'); await bs.waitFor({ state: 'hidden' });
  });

  await step('D 可选自动化：默认关闭、显式开启自动配图/朗读，新回复后真实异步生成；重新生成同一消息不重复计费', async () => {
    const panel = page.locator('[data-testid="chat-media-bindings"]'); await page.locator('[data-action="media-bindings-toggle"]').click(); await panel.waitFor({ state: 'visible' });
    assert.equal(await panel.locator('[data-testid="chat-auto-illustrate"]').isChecked(), false); assert.equal(await panel.locator('[data-testid="chat-auto-narrate"]').isChecked(), false); assert.equal(await panel.locator('[data-testid="chat-voice-auto-send"]').isChecked(), false, 'all automation defaults off');
    await panel.locator('[data-testid="chat-tool-assist-toggle"]').uncheck(); await panel.locator('[data-testid="chat-auto-illustrate"]').check(); await panel.locator('[data-testid="chat-auto-narrate"]').check(); await page.locator('[data-action="media-bindings-save"]').click(); await panel.waitFor({ state: 'hidden' });
    const saved = await api('/api/settings'); assert.deepEqual({ i: saved.chatAutomation.autoIllustrate, n: saved.chatAutomation.autoNarrate, v: saved.chatAutomation.voiceAutoSend, p: saved.chatTools.enabled }, { i: true, n: true, v: false, p: false });
    const chatBefore = upstreamRequests.length, imageBefore = mediaRequests.filter((r) => r.kind === 'image').length, ttsBefore = mediaRequests.filter((r) => r.kind === 'tts').length, assistantBefore = await page.locator('.v-message.role-assistant').count();
    await page.locator('#composer-input').fill('再讲一句适合配图的话。'); await page.locator('#send-btn').click(); await waitUntil(async () => (await page.locator('.v-message.role-assistant').count()) > assistantBefore, 10000, 80, 'new assistant message for automation'); await waitUntil(async () => upstreamRequests.length === chatBefore + 1, 8000, 70, 'only main chat call for automation turn');
    const assistant = page.locator('.v-message.role-assistant').last(); const assistantId = await assistant.getAttribute('data-message-id'); assert.ok(assistantId);
    await waitUntil(async () => mediaRequests.filter((r) => r.kind === 'image').length === imageBefore + 1 && mediaRequests.filter((r) => r.kind === 'tts').length === ttsBefore + 1, 12000, 100, 'automatic image and TTS tasks executed'); assert.ok(mediaRequests.filter((r) => r.kind === 'image').at(-1).payload.prompt.includes('为这段故事配一张插画')); assert.equal(mediaRequests.filter((r) => r.kind === 'tts').at(-1).payload.input, '暮色里，铜灯亮了一下。');
    const jobs1 = await waitUntil(async () => { const r = await api(`/api/chat/media?sessionId=${s1.id}`); const auto = r.items.filter((j) => j.automation && j.messageId === assistantId); return auto.length === 2 && auto.every((j) => j.status === 'ready') ? auto : null; }, 12000, 100, 'automatic jobs ready and attributed'); const autoImage = jobs1.find((j) => j.automation === 'illustrate'), autoTts = jobs1.find((j) => j.automation === 'narrate'); assert.equal(autoImage.kind, 'image'); assert.equal(autoTts.kind, 'tts'); assert.equal(upstreamRequests.length, chatBefore + 1, 'automation uses only background media models, never extra chat calls');
    await assistant.locator('[data-action="regenerate"]').count().catch(() => 0); const regen = assistant.locator('button', { hasText: '重新生成' }); await regen.click(); await waitUntil(async () => upstreamRequests.length === chatBefore + 2, 10000, 80, 'regenerated reply main call'); await waitUntil(async () => upstreamRequests.length === chatBefore + 2 && (await page.locator('.v-message.role-assistant').last().innerText()).includes('铜灯亮了一下'), 10000, 80, 'regenerated reply completed'); await sleep(900);
    const afterRegen = await api(`/api/chat/media?sessionId=${s1.id}`); assert.equal(afterRegen.items.filter((j) => j.automation && j.messageId === assistantId).length, 2, 'same source message is not queued for automatic media twice'); assert.equal(mediaRequests.filter((r) => r.kind === 'image').length, imageBefore + 1); assert.equal(mediaRequests.filter((r) => r.kind === 'tts').length, ttsBefore + 1);
    await page.locator('[data-testid="chat-backstage-toggle"]').click(); const bs = page.locator('[data-testid="chat-backstage"]'); await bs.waitFor({ state: 'visible' }); await bs.locator('[data-tab="automation"]').click(); const autoText = await bs.locator('[data-testid="backstage-automation-assisted"]').innerText(); assert.ok(autoText.includes('自动配图：开启') && autoText.includes('自动朗读：开启') && autoText.includes('语音自动发送：关闭')); await bs.locator('[data-tab="media"]').click(); assert.ok((await bs.locator('.v-chat-bs-call-mode').allInnerTexts()).some((t) => t.includes('生图 · 自动')) && (await bs.locator('.v-chat-bs-call-mode').allInnerTexts()).some((t) => t.includes('朗读 · 自动'))); await page.keyboard.press('Escape'); await bs.waitFor({ state: 'hidden' });
  });

  await step('D 语音自动发送必须显式开启：转写后3秒倒计时，编辑即取消；不改动时倒计时结束发送一次且不重复媒体调用', async () => {
    const panel = page.locator('[data-testid="chat-media-bindings"]'); await page.locator('[data-action="media-bindings-toggle"]').click(); await panel.waitFor({ state: 'visible' }); await panel.locator('[data-testid="chat-auto-illustrate"]').uncheck(); await panel.locator('[data-testid="chat-auto-narrate"]').uncheck(); await panel.locator('[data-testid="chat-voice-auto-send"]').check(); await page.locator('[data-action="media-bindings-save"]').click(); await panel.waitFor({ state: 'hidden' }); const saved = await api('/api/settings'); assert.equal(saved.chatAutomation.voiceAutoSend, true); assert.equal(saved.chatAutomation.autoIllustrate, false); assert.equal(saved.chatAutomation.autoNarrate, false);
    const input = page.locator('[data-testid="chat-media-audio-file"]'); const chatBefore = upstreamRequests.length, userBefore = await page.locator('.v-message.role-user').count(), mediaBefore = mediaRequests.length;
    await input.setInputFiles({ name: '取消发送.webm', mimeType: 'audio/webm', buffer: Buffer.from('VOICE-AUTOSEND-CANCEL') }); await waitUntil(async () => (await page.locator('#composer-input').inputValue()) === '这是语音转写的测试文本。', 8000, 70, 'first transcript placed for countdown'); assert.ok((await page.locator('.v-toast').innerText()).includes('3 秒后自动发送')); await page.locator('#composer-input').fill('这是语音转写的测试文本。不要自动发送'); await sleep(3400);
    assert.equal(upstreamRequests.length, chatBefore, 'editing transcript during countdown cancels automatic send'); assert.equal(await page.locator('.v-message.role-user').count(), userBefore); assert.equal(await page.locator('#composer-input').inputValue(), '这是语音转写的测试文本。不要自动发送');
    await input.setInputFiles({ name: '确认发送.webm', mimeType: 'audio/webm', buffer: Buffer.from('VOICE-AUTOSEND-CONFIRM') }); await waitUntil(async () => (await page.locator('#composer-input').inputValue()) === '这是语音转写的测试文本。', 8000, 70, 'second transcript replaces edited draft'); assert.equal(upstreamRequests.length, chatBefore); await waitUntil(async () => upstreamRequests.length === chatBefore + 1, 7000, 80, 'auto-send fired exactly once after countdown'); await waitUntil(async () => (await page.locator('.v-message.role-user').allInnerTexts()).some((t) => t.includes('这是语音转写的测试文本。')), 6000, 70, 'auto-sent transcript persisted as user message'); await waitUntil(async () => (await page.locator('.v-message.role-assistant').last().innerText()).includes('铜灯亮了一下'), 8000, 80, 'text reply after auto-send'); await sleep(500);
    assert.equal(upstreamRequests.length, chatBefore + 1, 'auto-send produces only one chat call'); assert.equal(await page.locator('#composer-input').inputValue(), '', 'composer cleared after auto-send'); assert.equal(mediaRequests.length, mediaBefore + 2, 'two explicit uploads each made one STT request; auto illustration/TTS stayed off'); assert.ok(mediaRequests.slice(mediaBefore).every((r) => r.kind === 'stt'), 'no automatic image or TTS media job was requested'); assert.equal(await page.locator('.v-message.role-user').count(), userBefore + 1);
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
if (failures.length) { console.log('FAILURES:\n' + failures.join('\n')); console.log('PAGE ERRORS:', pageErrors); console.log('CONSOLE ERRORS:', consoleErrors); console.log('BACKEND LOG TAIL:\n' + backendLog.join('').slice(-2500)); process.exit(1); }
console.log('ALL CHAT WORKSPACE PHASE A STEPS PASSED');
