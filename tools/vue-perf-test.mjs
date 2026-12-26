#!/usr/bin/env node
/**
 * Vue/normalized-stack acceptance & long-conversation benchmark.
 * Temp SQLite (50,000 seeded messages) → built dist → real Python normalized backend → mock OpenAI upstream → Edge.
 * Run: node tools/vue-perf-test.mjs   (KEEP=1 keeps temp data + prints path)
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EDGE_CANDIDATES = [process.env.BROWSER_PATH, 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'].filter(Boolean);
const EDGE = EDGE_CANDIDATES.find((p) => fs.existsSync(p));
const N = Number(process.env.BENCH_MESSAGES || 50000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const metrics = [];
let passed = 0;
const failures = [];
let browser = null; let backend = null; let upstream = null;
let backendOut = ''; let backendErr = '';
const consoleErrors = []; const pageErrors = []; const failedRequests = [];

function freePort() { return new Promise((resolve, reject) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); s.on('error', reject); }); }
async function step(name, fn) {
  const t0 = Date.now();
  try { await fn(); passed += 1; results.push({ name, ok: true, ms: Date.now() - t0 }); console.log(`  ✓ ${name} (${Date.now() - t0}ms)`); }
  catch (err) { failures.push(name + ': ' + (err && err.message || err)); results.push({ name, ok: false, ms: Date.now() - t0 }); console.log(`  ✗ ${name} (${Date.now() - t0}ms)\n    ${String(err && err.stack || err).split('\n').slice(0, 7).join('\n    ')}`); }
}
async function waitUntil(fn, timeout = 12000, interval = 60, label = 'condition') {
  const end = Date.now() + timeout; let last;
  while (Date.now() < end) { try { last = await fn(); if (last) return last; } catch (e) { last = e; } await sleep(interval); }
  throw new Error(`Timeout waiting for ${label} (last=${last && last.message || JSON.stringify(last)})`);
}

const NORMAL_CHUNKS = ['## 值更簿核对\n\n', '钟楼', '在十一点整', '停过三分钟，', '雾灯同时', '熄灭。\n\n', '- 潮汐', '在午夜退去\n', '- 第三根缆桩', '多了一道', '半个钟面的刻痕。\n\n', '> 雨停之前，', '别打开那封信。\n\n', '```json\n', '{\n', '  "bell": "23:00",\n', '  "fog": "off",\n', '  "tide": "midnight"\n', '}\n', '```\n\n', '以上是', '我能在值更簿里', '确认的全部。', '剩下的，', '要等你', '自己', '把信', '翻到', '背面。'];
const NORMAL_FINAL = NORMAL_CHUNKS.join('');
const CONT_CHUNKS = ['\n\n续写：', '铜灯', '暗了一下，', '她把信', '翻到背面。'];
const CONT_FINAL = CONT_CHUNKS.join('');
const COMBINED_FINAL = NORMAL_FINAL + CONT_FINAL;
const REGEN_CHUNKS = ['重新核对后：', '钟声停在', '十一点整，', '雾灯也', '一起灭了。'];
const REGEN_FINAL = REGEN_CHUNKS.join('');
const SLOW_CHUNKS = Array.from({ length: 60 }, (_, i) => `慢速片段${String(i + 1).padStart(2, '0')}，`);
const SLOW_FINAL = SLOW_CHUNKS.join('');
const NORMAL_USAGE = { prompt_tokens: 1234, completion_tokens: 56, total_tokens: 1290, prompt_tokens_details: { cached_tokens: 200 } };
const CONT_USAGE = { prompt_tokens: 1301, completion_tokens: 42, total_tokens: 1343, prompt_tokens_details: { cached_tokens: 300 } };
const REGEN_USAGE = { prompt_tokens: 1200, completion_tokens: 33, total_tokens: 1233, prompt_tokens_details: { cached_tokens: 128 } };
const SLOW_USAGE = { prompt_tokens: 1500, completion_tokens: 500, total_tokens: 2000, prompt_tokens_details: { cached_tokens: 0 } };

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lin-tavern-vue-perf-'));
const dataDir = path.join(tempDir, 'data');
const chatLog = [];
let chatIndex = 0;
let base = '';
let port = 0;

async function api(pathname, opts = {}) {
  const res = await fetch(base + pathname, { ...opts, headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) } });
  const text = await res.text();
  let data; try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
  if (!res.ok) throw new Error(`API ${pathname} → HTTP ${res.status}: ${text.slice(0, 300)}`);
  return data;
}
const latestMessages = async (limit = 4) => (await api(`/api/sessions/conv-bench/messages?limit=${limit}`)).messages;

function startUpstream() {
  return new Promise((resolve) => {
    upstream = http.createServer((req, res) => {
      const chunks = []; req.on('data', (c) => chunks.push(c));
      req.on('end', async () => {
        const url = req.url || '/';
        if (req.method === 'GET' && url.endsWith('/models')) {
          const body = JSON.stringify({ data: [{ id: 'mock-model' }] });
          res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }); res.end(body); return;
        }
        if (req.method === 'POST' && url.endsWith('/chat/completions')) {
          let payload = {}; try { payload = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { /* ignore */ }
          chatLog.push(payload); chatIndex += 1;
          const lastUser = [...(payload.messages || [])].reverse().find((m) => m.role === 'user')?.content || '';
          let replyChunks, delay, usage;
          if (lastUser.includes('自然续写下一段')) { replyChunks = CONT_CHUNKS; delay = 24; usage = CONT_USAGE; }
          else if (lastUser.includes('SLOW')) { replyChunks = SLOW_CHUNKS; delay = 55; usage = SLOW_USAGE; }
          else if (chatIndex >= 3) { replyChunks = REGEN_CHUNKS; delay = 18; usage = REGEN_USAGE; }
          else { replyChunks = NORMAL_CHUNKS; delay = 28; usage = NORMAL_USAGE; }
          if (!payload.stream) {
            const body = JSON.stringify({ choices: [{ message: { role: 'assistant', content: replyChunks.join('') } }], usage });
            res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }); res.end(body); return;
          }
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
          res.flushHeaders?.();
          try {
            for (const piece of replyChunks) {
              // Only the *response* socket matters here; IncomingMessage is auto-destroyed after its body ended.
              if (res.destroyed || res.writableEnded) return;
              res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: piece } }] }) + '\n\n');
              await sleep(delay);
            }
            if (res.destroyed || res.writableEnded) return;
            res.write('data: ' + JSON.stringify({ choices: [], usage }) + '\n\n');
            res.write('data: [DONE]\n\n');
          } catch { /* client stopped reading (abort test) */ }
          try { res.end(); } catch { /* ignore */ }
          return;
        }
        res.writeHead(404, { 'Content-Type': 'application/json' }); res.end('{"error":"not found"}');
      });
    });
    upstream.on('clientError', (err, socket) => { try { socket.destroy(); } catch { /* ignore */ } });
    upstream.listen(0, '127.0.0.1', () => resolve(upstream.address().port));
  });
}

async function main() {
  console.log(`\nITavern Vue perf acceptance · messages=${N}`);
  if (!EDGE) throw new Error('No Edge/Chromium executable found; set BROWSER_PATH');
  if (!fs.existsSync(path.join(ROOT, 'dist', 'index.html'))) throw new Error('dist/index.html missing — run npm run build first');
  const seed = spawnSync(process.env.PYTHON || 'python', ['tools/bench_seed.py', '--data-dir', dataDir, '--messages', String(N), '--with-memory'], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, PYTHONIOENCODING: 'utf-8' } });
  if (seed.status !== 0) throw new Error('seed failed: ' + (seed.stderr || seed.stdout).slice(0, 1200));
  const seedInfo = JSON.parse(seed.stdout.trim().split('\n').pop());
  console.log(`  seeded ${seedInfo.stats.messages.toLocaleString()} messages · db ${(fs.statSync(path.join(dataDir, 'lin-tavern.db')).size / 1048576).toFixed(1)} MB`);
  const uport = await startUpstream();
  port = await freePort(); base = `http://127.0.0.1:${port}/`;
  backend = spawn(process.env.PYTHON || 'python', ['-m', 'backend.main', '--host', '127.0.0.1', '--port', String(port), '--data-dir', dataDir, '--site-dir', path.join(ROOT, 'dist')], { cwd: ROOT, env: { ...process.env, LIN_TAVERN_DATA_DIR: dataDir, LIN_TAVERN_AUTH_REQUIRED: '0', PYTHONIOENCODING: 'utf-8' }, stdio: ['ignore', 'pipe', 'pipe'] });
  backend.stdout.on('data', (d) => { backendOut += d.toString(); }); backend.stderr.on('data', (d) => { backendErr += d.toString(); });
  const health = await waitUntil(async () => { const r = await fetch(base + 'api/health'); return r.ok && await r.json(); }, 15000, 100, 'backend health');
  assert.equal(health.ok, true); assert.equal(health.storage.messages, N);

  const provider = await api('/api/providers', { method: 'POST', body: JSON.stringify({ name: '本地模拟上游', template: 'openai-compatible', baseUrl: `http://127.0.0.1:${uport}/v1`, apiKey: 'sk-local-bench', model: 'mock-model', timeout: 20, proxy: '', defaults: { temperature: 0.85, top_p: 0.95, max_tokens: 1024, context: 8192, frequency_penalty: 0, presence_penalty: 0, stream: true } }) });
  const tested = await api('/api/providers/test', { method: 'POST', body: JSON.stringify({ connection: { baseUrl: provider.baseUrl, apiKey: provider.apiKey, model: provider.model, timeout: provider.timeout, proxy: '' } }) });
  assert.equal(tested.ok, true, JSON.stringify(tested));
  await api(`/api/providers/${provider.id}/activate`, { method: 'POST', body: JSON.stringify({ connected: true }) });
  const presetList = await api('/api/presets');
  const benchPreset = presetList.items.find((p) => p.isDefault) || presetList.items[0];
  const benchConfig = await api('/api/configs', { method: 'POST', body: JSON.stringify({ name: '长对话基准配置', modelId: provider.id, presetId: benchPreset.id }) });
  await api(`/api/configs/${benchConfig.id}/activate`, { method: 'POST', body: JSON.stringify({ connected: true }) });

  browser = await chromium.launch({ executablePath: EDGE, headless: true, args: ['--disable-gpu'] });
  const context = await browser.newContext({ viewport: { width: 1600, height: 900 }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  page.on('pageerror', (e) => pageErrors.push(String(e.stack || e)));
  page.on('requestfailed', (r) => failedRequests.push(`${r.method()} ${r.url()} ${r.failure()?.errorText || ''}`));
  const messageRequests = [];
  page.on('request', (r) => { const u = r.url(); if (u.includes('/api/sessions/') && u.includes('/messages?')) messageRequests.push(u.replace(base, '/')); });

  let targetId = ''; let normalMid = '';
  await step('首屏：只加载最新 120 条，虚拟列表 DOM 远小于消息数', async () => {
    await page.goto(base, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction((n) => window.__itavern && window.__itavern.app.loaded && window.__itavern.session.messages.length === 120, N, { timeout: 15000 });
    await page.waitForSelector('.v-message .v-markdown', { timeout: 8000 });
    const s = await page.evaluate(() => ({ msgs: window.__itavern.session.messages.map((m) => m.sequence), hasMore: window.__itavern.session.hasMore, total: window.__itavern.session.total, dom: document.querySelectorAll('.v-message').length, rows: document.querySelectorAll('.v-vrow').length, canvas: parseFloat(document.querySelector('.v-virtual-canvas')?.style.height || '0'), connected: window.__itavern.settings.connected, banner: document.querySelector('.v-offline-banner')?.textContent || '' }));
    assert.equal(s.msgs.length, 120); assert.equal(s.msgs[0], N - 119); assert.equal(s.msgs[119], N); assert.equal(s.hasMore, true); assert.equal(s.total, N);
    assert.equal(s.connected, true, 'model connection should be enabled from bootstrap');
    assert.ok(s.dom > 0 && s.dom <= 36, `expected virtualized DOM, got ${s.dom} message articles`);
    assert.ok(s.rows <= 40, `expected overscan window, got ${s.rows} rows`);
    assert.ok(s.canvas > 5000, `virtual canvas should reserve height, got ${s.canvas}`);
    assert.equal(s.banner, '');
    assert.ok(messageRequests.some((u) => u.includes('limit=120') && !u.includes('before=')), 'first load must request limit=120 without before');
    metrics.push({ metric: 'initial-dom-messages', value: s.dom }); metrics.push({ metric: 'initial-loaded-messages', value: s.msgs.length });
    await page.waitForFunction((id) => !!document.querySelector(`article[data-message-id="${id}"]`), 'm-050000', { timeout: 8000 });
  });

  await step('首屏位于底部：最后一条消息在视口内', async () => {
    const s = await page.evaluate(() => { const el = document.querySelector('.v-messages-scroller'); const last = document.querySelector('article[data-message-id="m-050000"]'); const box = el.getBoundingClientRect(); const r = last?.getBoundingClientRect(); return { gap: el.scrollHeight - el.scrollTop - el.clientHeight, visible: !!r && r.bottom <= box.bottom + 4 && r.bottom > box.top, top: r?.top, bottom: r?.bottom, boxBottom: box.bottom }; });
    assert.ok(s.gap <= 160, `should be near bottom, gap=${s.gap}`); assert.equal(s.visible, true, JSON.stringify(s));
  });

  await step('游标分页：滚到顶部触发 before=oldest，保持锚点位置，不重不丢', async () => {
    for (let round = 1; round <= 3; round += 1) {
      const beforeLen = 120 * round;
      const anchorId = await page.evaluate(() => window.__itavern.session.messages[0].id);
      // Scrolling to the top keeps the oldest loaded message anchored at the scroller's top padding.
      await page.evaluate(() => { const el = document.querySelector('.v-messages-scroller'); el.scrollTop = 0; el.dispatchEvent(new Event('scroll')); });
      await page.waitForFunction((len) => window.__itavern.session.messages.length >= len, beforeLen + 120, { timeout: 12000 });
      await sleep(350);
      const s = await page.evaluate((id) => { const st = window.__itavern.session; const seqs = st.messages.map((m) => m.sequence); const uniq = new Set(st.messages.map((m) => m.id)); const canvas = document.querySelector('.v-messages-scroller'); const el = document.querySelector(`article[data-message-id="${id}"]`); const box = el?.getBoundingClientRect(); const sc = canvas.getBoundingClientRect(); const pad = parseFloat(getComputedStyle(canvas).paddingTop) || 0; return { len: seqs.length, first: seqs[0], last: seqs[seqs.length - 1], contiguous: seqs.every((v, i) => i === 0 || v === seqs[i - 1] + 1), unique: uniq.size, dom: document.querySelectorAll('.v-message').length, rows: document.querySelectorAll('.v-vrow').length, anchorOffset: box ? box.top - sc.top : null, expectedOffset: pad, scrollTop: canvas.scrollTop, hasMore: st.hasMore, total: st.total }; }, anchorId);
      assert.equal(s.len, beforeLen + 120, `round ${round}: loaded count`); assert.equal(s.first, N - s.len + 1); assert.equal(s.last, N); assert.equal(s.contiguous, true, `round ${round}: sequences must stay contiguous`); assert.equal(s.unique, s.len, `round ${round}: no duplicate rows`); assert.equal(s.total, N); assert.ok(s.dom > 0 && s.dom <= 36, `round ${round}: DOM stays virtualized (${s.dom})`); assert.ok(s.anchorOffset !== null, `round ${round}: anchor ${anchorId} should still be mounted near the viewport`); assert.ok(Math.abs(s.anchorOffset - s.expectedOffset) <= 2, `round ${round}: anchor viewport offset drifted ${s.anchorOffset} vs expected ${s.expectedOffset}`); assert.ok(s.scrollTop > 0, `round ${round}: scrollTop should be adjusted after prepend`);
      metrics.push({ metric: `loadOlder-round-${round}`, loaded: s.len, dom: s.dom, anchorDriftPx: Math.round(s.anchorOffset - s.expectedOffset) });
    }
    const befores = messageRequests.filter((u) => u.includes('before=')).map((u) => Number(new URL('http://x' + u).searchParams.get('before')));
    const expected = [N - 119, N - 119 - 120, N - 119 - 240];
    assert.deepEqual(befores.slice(0, 3), expected, 'before cursor must be oldest loaded sequence each page');
  });

  await step('滚回底部：旧消息保留，最新消息仍可见', async () => {
    await page.evaluate(() => { const el = document.querySelector('.v-messages-scroller'); el.scrollTop = el.scrollHeight; el.dispatchEvent(new Event('scroll')); });
    await sleep(300);
    const s = await page.evaluate(() => { const el = document.querySelector('.v-messages-scroller'); return { len: window.__itavern.session.messages.length, dom: document.querySelectorAll('.v-message').length, lastMounted: !!document.querySelector('article[data-message-id="m-050000"]'), gap: el.scrollHeight - el.scrollTop - el.clientHeight }; });
    assert.equal(s.len, 480); assert.ok(s.lastMounted, 'm-050000 should be mounted after scrolling to bottom'); assert.ok(s.gap <= 180, `gap at bottom ${s.gap}`); assert.ok(s.dom <= 36);
  });

  let streamStartStats = null; let firstUserSeq = N + 1;
  await step('SSE 发送：仅当前生成消息增量更新，历史已完成消息不重渲染', async () => {
    await page.fill('#composer-input', '请核对值更簿。');
    await page.waitForFunction(() => !document.querySelector('#send-btn')?.disabled, null, { timeout: 5000 });
    await page.click('#send-btn');
    await page.waitForSelector('.v-message.is-streaming', { timeout: 8000 });
    const info = await page.evaluate(() => { const st = window.__itavern.session; const m = st.messages.at(-1); const el = document.querySelector('.v-message.is-streaming'); return { id: m.id, seq: m.sequence, role: m.role, candidates: m.candidates.length, active: m.activeSwipe, domId: el?.getAttribute('data-message-id'), text: el?.querySelector('.v-streaming-text')?.textContent || '', hasMarkdown: !!el?.querySelector('.v-markdown') }; });
    assert.equal(info.domId, info.id); assert.equal(info.role, 'assistant'); assert.equal(info.active, 0); assert.equal(info.candidates, 1); assert.equal(info.hasMarkdown, false, 'streaming target must use plain-text incremental DOM, not Markdown');
    targetId = info.id; normalMid = info.id;
    const userId = await page.evaluate(() => window.__itavern.session.messages.at(-2).id);
    streamStartStats = await page.evaluate((uid) => { window.__mut = { active: true, logs: [], streamId: document.querySelector('.v-message.is-streaming')?.dataset.messageId, userId: uid }; const scroller = document.querySelector('.v-messages-scroller'); const obs = new MutationObserver((records) => { if (!window.__mut.active) return; for (const r of records) { const node = r.target.nodeType === 1 ? r.target : r.target.parentElement; const art = node?.closest?.('.v-message'); if (art && art.dataset.messageId === window.__mut.streamId) window.__mut.logs.push({ type: r.type, attr: r.attributeName || '' }); else if (art && art.dataset.messageId !== window.__mut.userId) window.__mut.logs.push({ type: r.type, attr: r.attributeName || '', outside: art.dataset.messageId }); } }); window.__mut.obs = obs; obs.observe(scroller, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['class', 'style'] }); const m = window.__itavern.session.messages.find((x) => x.id === window.__mut.streamId); return { ...window.__itavernRenderStats, baselineLen: m ? m.candidates[m.activeSwipe].length : 0 }; }, userId);
    await waitUntil(async () => (await page.evaluate((id) => { const m = window.__itavern.session.messages.find((x) => x.id === id); return m ? m.candidates[m.activeSwipe].length : 0; }, targetId)) >= streamStartStats.baselineLen + 14, 5000, 25, 'SSE deltas after observer install');
    const mid = await page.evaluate(() => { window.__mut.active = false; const st = window.__itavern.session; const m = st.messages.find((x) => x.id === window.__mut.streamId); const el = document.querySelector('.v-message.is-streaming'); return { logs: window.__mut.logs.slice(), stats: { ...window.__itavernRenderStats }, len: m.candidates[m.activeSwipe].length, domText: el?.querySelector('.v-streaming-text')?.textContent?.replace('▌', '') || '', stillStreaming: !!window.__itavern.chat.streamingId, hasMarkdown: !!el?.querySelector('.v-markdown'), othersMarkdown: [...document.querySelectorAll('.v-message:not(.is-streaming) .v-markdown')].length }; });
    assert.ok(mid.len > 14 && mid.len < NORMAL_FINAL.length, `should be mid-stream when sampled, len=${mid.len}/${NORMAL_FINAL.length}`); assert.equal(mid.stillStreaming, true); assert.equal(mid.hasMarkdown, false);
    assert.ok(mid.logs.length > 0, 'streaming should mutate the target DOM incrementally'); assert.equal(mid.logs.some((l) => l.outside), false, `only target message may mutate; got ${JSON.stringify(mid.logs.filter((l) => l.outside).slice(0, 3))}`); assert.ok(mid.logs.some((l) => l.type === 'characterData' || l.type === 'childList'), 'deltas should append text nodes');
    assert.equal(mid.stats.parses, streamStartStats.parses, 'no completed Markdown parse may run during streaming deltas'); assert.ok(mid.domText.length > 0 && NORMAL_FINAL.startsWith(mid.domText) && mid.domText.length <= mid.len, 'streaming DOM text must be an incremental prefix of the final reply');
    assert.ok(mid.othersMarkdown >= 1, 'completed history stays in Markdown mode');
    metrics.push({ metric: 'streaming-mutations', targetMutations: mid.logs.length });
    await waitUntil(async () => { const msgs = await latestMessages(2); const last = msgs.at(-1); return last?.role === 'assistant' && last.candidates?.[0] === NORMAL_FINAL && last.stopped === false && last.usage?.prompt_tokens === 1234 ? last : null; }, 15000, 120, 'normal reply persisted');
    await page.waitForFunction(() => window.__itavern.chat.streamingId === null, null, { timeout: 8000 });
    await page.waitForFunction((id) => { const m = window.__itavern.session.messages.find((x) => x.id === id); return m && !m.streaming && m.candidates[0] === m.candidates[0] && window.__itavern.chat.streamingId === null; }, targetId, { timeout: 8000 });
    await page.waitForFunction((id) => !!document.querySelector(`article[data-message-id="${id}"] .v-markdown`), targetId, { timeout: 8000 });
    const done = await page.evaluate(async (id) => { const st = window.__itavern.session; const m = st.messages.find((x) => x.id === id); const el = document.querySelector(`article[data-message-id="${id}"]`); await new Promise((r) => setTimeout(r, 250)); return { cancelObserver: (() => { try { window.__mut.obs.disconnect(); } catch { /* ignore */ } return true; })(), text: m.candidates[m.activeSwipe], stopped: m.stopped, streaming: !!m.streaming, usage: m.usage, total: st.total, lastSeq: st.messages.at(-1).sequence, uiText: el?.querySelector('.v-markdown')?.textContent || '', hasCode: !!el?.querySelector('.md-code pre'), stats: { ...window.__itavernRenderStats }, usageText: document.querySelector('.v-inspector .usage-grid')?.innerText || '', inspectorText: document.querySelector('.v-inspector')?.innerText || '' }; }, targetId);
    assert.equal(done.text, NORMAL_FINAL); assert.equal(done.stopped, false); assert.equal(done.streaming, false); assert.equal(done.usage.prompt_tokens, 1234); assert.equal(done.usage.completion_tokens, 56); assert.equal(done.total, N + 2); assert.equal(done.lastSeq, N + 2);
    assert.ok(done.uiText.includes('值更簿核对') && done.uiText.includes('雨停之前'), 'completed target should render Markdown'); assert.equal(done.hasCode, true, 'json fence should be highlighted into code block'); assert.ok(done.stats.richHtml === 0);
    assert.ok(done.usageText.includes('1,234') && done.usageText.includes('56') && done.usageText.includes('200'), `inspector usage should show real usage: ${done.usageText}`);
    assert.ok(done.stats.parses > streamStartStats.parses, 'completion should parse target once');
    const user = (await latestMessages(3)).find((m) => m.sequence === N + 1);
    assert.equal(user.role, 'user'); assert.equal(user.candidates[0], '请核对值更簿。');
  });

  await step('继续生成：发送 continuation 提示，同一消息原子递增并持久化 usage', async () => {
    const beforeCount = chatLog.length;
    const btn = page.locator(`article[data-message-id="${targetId}"] button`, { hasText: /^继续$/ });
    await btn.click();
    await waitUntil(async () => { const msgs = await latestMessages(1); const last = msgs.at(-1); return last?.id === targetId && last.candidates?.[0] === COMBINED_FINAL && last.stopped === false && last.usage?.completion_tokens === 42 ? last : null; }, 15000, 100, 'continue persisted');
    await page.waitForFunction(() => window.__itavern.chat.streamingId === null, null, { timeout: 8000 });
    await sleep(250);
    assert.equal(chatLog.length, beforeCount + 1);
    const contMsgs = chatLog.at(-1).messages; const contLast = contMsgs.at(-1);
    assert.equal(contLast.role, 'user'); assert.ok(contLast.content.includes('自然续写下一段'), 'continue must send legacy continuation nudge');
    const state = await page.evaluate((id) => { const m = window.__itavern.session.messages.find((x) => x.id === id); return { text: m.candidates[m.activeSwipe], candidates: m.candidates.length, total: window.__itavern.session.total, usage: m.usage, ui: document.querySelector(`article[data-message-id="${id}"] .v-markdown`)?.textContent || '' }; }, targetId);
    assert.equal(state.text, COMBINED_FINAL); assert.equal(state.candidates, 1); assert.equal(state.total, N + 2); assert.equal(state.usage.prompt_tokens, 1301); assert.ok(state.ui.includes('续写'));
        const all = await latestMessages(2); assert.equal(all.length, 2);
  });

  await step('重新生成 / Swipe：新候选不覆盖旧候选，消息数不变，切回旧候选持久化', async () => {
    const before = chatLog.length;
    await page.locator(`article[data-message-id="${targetId}"] button`, { hasText: /^重新生成$/ }).click();
    await waitUntil(async () => { const last = (await latestMessages(1)).at(-1); return last?.id === targetId && last.candidates?.length === 2 && last.candidates[1] === REGEN_FINAL && last.activeSwipe === 1 && last.usage?.completion_tokens === 33 ? last : null; }, 15000, 100, 'regenerate persisted');
    await page.waitForFunction(() => window.__itavern.chat.streamingId === null, null, { timeout: 8000 });
    await sleep(250);
    assert.equal(chatLog.length, before + 1);
    const regenCtx = chatLog.at(-1).messages;
    assert.equal(regenCtx.some((m) => m.role === 'assistant' && (m.content === COMBINED_FINAL || m.content === NORMAL_FINAL)), false, 'regenerate must exclude the target assistant message from context');
    assert.equal([...regenCtx].reverse().find((m) => m.role === 'user')?.content, '请核对值更簿。', 'regenerate history should end at the last user message (target assistant excluded)');
    assert.ok(regenCtx.at(-1).content.includes('不要替旅人行动') || regenCtx.at(-1).content.includes('每次回复结尾'), 'post-history instructions stay last before any nudge');
    const s1 = await page.evaluate((id) => { const m = window.__itavern.session.messages.find((x) => x.id === id); const el = document.querySelector(`article[data-message-id="${id}"]`); return { active: m.activeSwipe, candidates: m.candidates.slice(), total: window.__itavern.session.total, swapText: el?.querySelector('.v-swipe .mono')?.textContent || '', ui: el?.querySelector('.v-markdown')?.textContent || '' }; }, targetId);
    assert.equal(s1.active, 1); assert.deepEqual(s1.candidates, [COMBINED_FINAL, REGEN_FINAL]); assert.equal(s1.total, N + 2); assert.ok(s1.swapText.includes('2 / 2')); assert.ok(s1.ui.includes('重新核对后'));
    await page.locator(`article[data-message-id="${targetId}"] button[title="上一个候选"]`).click();
    await waitUntil(async () => { const m = (await latestMessages(1)).at(-1); return m?.activeSwipe === 0 && m.candidates?.length === 2 ? m : null; }, 10000, 80, 'swipe persisted');
    await page.waitForFunction((id) => { const m = window.__itavern.session.messages.find((x) => x.id === id); return m && m.activeSwipe === 0; }, targetId, { timeout: 5000 });
    await sleep(300);
    const s0 = await page.evaluate((id) => { const m = window.__itavern.session.messages.find((x) => x.id === id); const el = document.querySelector(`article[data-message-id="${id}"]`); return { active: m.activeSwipe, text: m.candidates[m.activeSwipe], ui: el?.querySelector('.v-markdown')?.textContent || '', swap: el?.querySelector('.v-swipe .mono')?.textContent || '' }; }, targetId);
    assert.equal(s0.active, 0); assert.equal(s0.text, COMBINED_FINAL); assert.ok(s0.swap.includes('1 / 2')); assert.ok(s0.ui.includes('续写'), 'swipe back should render the original candidate again');
  });

  let stoppedId = '';
  await step('停止生成：保留已收到的部分文本并标记 stopped，不写入伪 usage', async () => {
    await page.fill('#composer-input', 'SLOW 请慢慢讲，我想中途停下。');
    await page.click('#send-btn');
    await page.waitForSelector('.v-message.is-streaming', { timeout: 8000 });
    stoppedId = await page.evaluate(() => document.querySelector('.v-message.is-streaming')?.dataset.messageId || '');
    assert.ok(stoppedId && stoppedId !== targetId);
    await waitUntil(async () => (await page.evaluate((id) => { const m = window.__itavern.session.messages.find((x) => x.id === id); return m ? m.candidates[m.activeSwipe].length : 0; }, stoppedId)) >= 24, 6000, 30, 'slow partial');
    await page.click('#stop-btn');
    await page.waitForFunction(() => window.__itavern.chat.streamingId === null, null, { timeout: 8000 });
    const last = await waitUntil(async () => { const m = (await latestMessages(1)).at(-1); return m && m.id === stoppedId && m.stopped === true ? m : null; }, 10000, 80, 'stopped message persisted');
    await page.waitForFunction((n) => window.__itavern.session.total === n && !window.__itavern.session.messages.at(-1)?.streaming, N + 4, { timeout: 8000 });
    const partial = last.candidates[0];
    assert.ok(partial.length >= 16, `partial text should be kept, got ${partial.length}`); assert.ok(partial.length < SLOW_FINAL.length, 'partial must be shorter than full reply'); assert.ok(SLOW_FINAL.startsWith(partial), 'partial must be a prefix of the upstream stream'); assert.equal(last.usage, null, 'aborted stream has no final usage event'); assert.equal(last.stopped, true);
    const state = await page.evaluate((id) => { const m = window.__itavern.session.messages.find((x) => x.id === id); const el = document.querySelector(`article[data-message-id="${id}"]`); return { text: m.candidates[m.activeSwipe], stopped: m.stopped, total: window.__itavern.session.total, tag: el?.querySelector('.v-msg-head')?.innerText || '', lastSeq: window.__itavern.session.messages.at(-1).sequence }; }, stoppedId);
    assert.equal(state.text, partial); assert.equal(state.stopped, true); assert.equal(state.total, N + 4); assert.equal(state.lastSeq, N + 4); assert.ok(state.tag.includes('已停止'));
    const stopCtx = chatLog.at(-1).messages; const stopLastUser = [...stopCtx].reverse().find((m) => m.role === 'user');
    assert.ok(stopLastUser && stopLastUser.content.includes('SLOW'), 'slow request context should carry the new user message'); assert.ok(stopCtx.at(-1).content.includes('不要替旅人行动') || stopCtx.at(-1).content.includes('每次回复结尾'), 'post-history instructions stay last');
  });

  await step('Markdown 缓存：完成消息切走再切回不重复解析，命中 LRU', async () => {
    const before = await page.evaluate(() => ({ ...window.__itavernRenderStats }));
    await page.evaluate(async () => { const app = window.__itavern.app; app.setView('library'); await new Promise((r) => setTimeout(r, 180)); app.setView('chat'); });
    await page.waitForSelector('.v-message .v-markdown', { timeout: 8000 });
    await page.waitForFunction(() => window.__itavern.app.view === 'chat' && document.querySelectorAll('.v-message .v-markdown').length >= 3, null, { timeout: 8000 });
    await sleep(500);
    const after = await page.evaluate(() => ({ ...window.__itavernRenderStats, dom: document.querySelectorAll('.v-message .v-markdown').length }));
    assert.ok(after.cacheHits > before.cacheHits + 0, `cacheHits should increase after remount: ${before.cacheHits} → ${after.cacheHits}`); assert.equal(after.parses, before.parses, `completed messages must not be reparsed on remount: ${before.parses} → ${after.parses}`); assert.ok(after.richHtml === 0); metrics.push({ metric: 'renderStats', value: after });
  });

  let cachedSnapshot = null;
  await step('IndexedDB：写入会话列表与最近消息快照（≤600）', async () => {
    cachedSnapshot = await Promise.race([page.evaluate(async (sid) => {
      const open = () => new Promise((resolve, reject) => { const r = indexedDB.open('itavern-cache'); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
      const db = await open();
      const get = (store, key) => new Promise((resolve, reject) => { const tx = db.transaction(store, 'readonly'); const g = tx.objectStore(store).get(key); g.onsuccess = () => resolve(g.result); g.onerror = () => reject(g.error); });
      const msg = await get('messages', 'conv-bench'); const ses = await get('sessions', 'list');
      return { len: msg?.messages?.length || 0, total: msg?.total || 0, hasStopped: !!msg?.messages?.some((m) => m.id === sid && m.stopped === true && (m.candidates?.[0]?.length || 0) > 0), hasMore: msg?.hasMore, sessionCount: ses?.sessions?.length || 0, hasSession: !!ses?.sessions?.some((s) => s.id === 'conv-bench') };
    }, stoppedId), sleep(6000).then(() => ({ timeout: true }))]);
    assert.ok(cachedSnapshot && !cachedSnapshot.timeout, 'IndexedDB read timed out'); assert.ok(cachedSnapshot.len > 0, 'messages snapshot must exist'); assert.ok(cachedSnapshot.len <= 600, 'cache bounded to last 600 loaded messages'); assert.equal(cachedSnapshot.total, N + 4); assert.equal(cachedSnapshot.hasStopped, true, 'latest partial reply should be cached'); assert.equal(cachedSnapshot.hasSession, true);
    metrics.push({ metric: 'idb-snapshot-messages', value: cachedSnapshot.len });
  });

  await step('IndexedDB 离线回退：后端 API 失败时展示缓存会话与消息，不白屏', async () => {
    await page.route('**/api/**', (route) => route.abort());
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.v-offline-banner', { timeout: 8000 });
    await page.waitForFunction(() => window.__itavern && window.__itavern.session.messages.length > 0, null, { timeout: 8000 });
    const s = await page.evaluate((sid) => ({ banner: document.querySelector('.v-offline-banner')?.textContent || '', len: window.__itavern.session.messages.length, title: document.querySelector('.v-conv-title')?.textContent || '', active: window.__itavern.session.activeSession?.title || '', partialMounted: !!document.querySelector(`article[data-message-id="${sid}"]`), hasStoppedTag: (document.querySelector(`article[data-message-id="${sid}"]`)?.textContent || '').includes('已停止'), bodyText: document.querySelector('.v-thread')?.innerText || '' }), stoppedId);
    assert.ok(s.banner.includes('无法连接后端')); assert.equal(s.len, cachedSnapshot.len); assert.ok(s.title.includes('旧港雨夜') || s.active.includes('旧港雨夜')); assert.equal(s.active, '旧港雨夜 · 五万条长对话'); assert.equal(s.partialMounted, true, 'cached latest partial reply should be visible offline'); assert.equal(s.hasStoppedTag, true); assert.ok(s.bodyText.includes('慢速片段'));
    await page.unroute('**/api/**');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__itavern && window.__itavern.app.loaded && window.__itavern.session.messages.length === 120 && !document.querySelector('.v-offline-banner'), null, { timeout: 15000 });
    await sleep(300);
    const online = await page.evaluate(() => ({ len: window.__itavern.session.messages.length, total: window.__itavern.session.total, last: window.__itavern.session.messages.at(-1), connected: window.__itavern.settings.connected }));
    assert.equal(online.len, 120); assert.equal(online.total, N + 4); assert.equal(online.last.id, stoppedId); assert.ok(online.last.stopped); assert.equal(online.connected, true);
  });

  await step('响应式：1600 / 1366 / 390 无横向溢出，移动端会话侧栏可开合', async () => {
    const shots = path.join(ROOT, 'screenshots'); fs.mkdirSync(shots, { recursive: true });
    for (const size of [{ w: 1600, h: 900 }, { w: 1366, h: 768 }, { w: 390, h: 844 }]) {
      await page.setViewportSize({ width: size.w, height: size.h });
      await sleep(450);
      const m = await page.evaluate(() => { const de = document.documentElement; const thread = document.querySelector('.v-thread')?.getBoundingClientRect(); const comp = document.querySelector('.v-composer')?.getBoundingClientRect(); const insp = document.querySelector('.v-inspector')?.getBoundingClientRect(); const top = document.querySelector('.topbar')?.getBoundingClientRect(); const btn = document.querySelector('#send-btn')?.getBoundingClientRect(); const overflowEls = [...document.querySelectorAll('body *')].filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && (r.right > window.innerWidth + 1 || r.left < -1) && getComputedStyle(el).visibility !== 'hidden' && el.offsetParent !== null && !el.closest('.v-conv-sidebar') && !el.closest('.v-inspector'); }).slice(0, 6).map((el) => ({ cls: el.className?.toString?.().slice(0, 60), right: Math.round(el.getBoundingClientRect().right) })); return { iw: window.innerWidth, docW: de.scrollWidth, bodyW: document.body.scrollWidth, thread, comp, insp: insp ? { left: insp.left, right: insp.right, width: insp.width } : null, top: top ? { width: top.width, right: top.right } : null, btn: btn ? { right: btn.right } : null, overflowEls, mobileBtn: getComputedStyle(document.querySelector('.v-mobile-convs-btn')).display }; });
      assert.equal(m.docW <= size.w, true, `${size.w}: document scrollWidth ${m.docW} overflows (${JSON.stringify(m.overflowEls)})`); assert.ok(m.thread && m.thread.right <= size.w + 1 && m.thread.left >= -1, `${size.w}: thread bounds ${JSON.stringify(m.thread)}`); assert.ok(m.comp && m.comp.right <= size.w + 1, `${size.w}: composer bounds`); assert.ok(m.btn && m.btn.right <= size.w + 1, `${size.w}: send button clipped ${JSON.stringify(m.btn)}`);
      if (size.w === 1600) { assert.ok(m.insp && m.insp.right <= size.w + 1, 'desktop inspector should be visible inside viewport'); assert.equal(m.mobileBtn, 'none'); }
      if (size.w === 390) { assert.notEqual(m.mobileBtn, 'none', 'mobile conversations button should be visible'); await page.evaluate(() => { window.__itavern.chat.inspectorOpen = false; }); const btn = await page.locator('.v-mobile-convs-btn'); await btn.click(); await sleep(300); const open = await page.evaluate(() => { const r = document.querySelector('.v-conv-sidebar')?.getBoundingClientRect(); return { left: r?.left, right: r?.right, mobileOpen: document.querySelector('.v-conv-sidebar')?.classList.contains('mobile-open'), docW: document.documentElement.scrollWidth }; }); assert.equal(open.mobileOpen, true); assert.ok(open.left >= 0 && open.right <= size.w + 1, `mobile sidebar should slide in: ${JSON.stringify(open)}`); assert.equal(open.docW <= size.w, true); const closeDisplay = await page.evaluate(() => getComputedStyle(document.querySelector('.v-mobile-convs-close')).display); assert.notEqual(closeDisplay, 'none', 'mobile sidebar should expose a close control'); await page.locator('.v-mobile-convs-close').click(); await sleep(280); const closed = await page.evaluate(() => { const r = document.querySelector('.v-conv-sidebar')?.getBoundingClientRect(); return { mobileOpen: document.querySelector('.v-conv-sidebar')?.classList.contains('mobile-open'), right: r?.right || 0, docW: document.documentElement.scrollWidth }; }); assert.equal(closed.mobileOpen, false); assert.ok(closed.right <= 1, `closed mobile sidebar should slide out of view: right=${closed.right}`); }
      await page.screenshot({ path: path.join(shots, `vue-perf-${size.w}.png`) });
      metrics.push({ metric: `viewport-${size.w}`, docWidth: m.docW, threadWidth: Math.round(m.thread.width), inspector: m.insp ? Math.round(m.insp.width) : 0 });
    }
  });

  await step('运行时健康：无未捕获页面异常', async () => {
    assert.deepEqual(pageErrors, [], 'page errors: ' + pageErrors.join(' | '));
    const relevantConsole = consoleErrors.filter((t) => !/Failed to load resource|net::ERR|ERR_FAILED|ERR_ABORTED/i.test(t));
    assert.deepEqual(relevantConsole, [], 'console errors: ' + relevantConsole.slice(0, 4).join(' | '));
  });
}

let exitCode = 0;
try {
  await main();
} catch (err) {
  exitCode = 1; failures.push('fatal: ' + (err && err.stack || err)); console.error('\nFATAL', err);
} finally {
  try { if (browser) await browser.close(); } catch { /* ignore */ }
  try { if (backend) backend.kill(); } catch { /* ignore */ }
  try { if (upstream) { upstream.closeAllConnections?.(); upstream.close(); } } catch { /* ignore */ }
  if (failures.length) { console.error('\n--- backend stderr tail ---\n' + backendErr.slice(-2500)); console.error('--- backend stdout tail ---\n' + backendOut.slice(-1200)); console.error('--- page errors ---\n' + pageErrors.slice(0, 3).join('\n')); console.error('--- console errors ---\n' + consoleErrors.slice(0, 6).join('\n')); }
  else if (process.env.KEEP) console.log('kept temp dir: ' + tempDir);
  if (!process.env.KEEP) { await sleep(200); try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ } }
}
const totalMs = results.reduce((n, r) => n + r.ms, 0);
const stepsOk = results.filter((r) => r.ok).length;
console.log(`\nVue perf acceptance: ${stepsOk}/${results.length} steps ok · ${totalMs}ms`);
console.log('METRICS ' + JSON.stringify(metrics));
if (failures.length) { console.error('FAILURES:\n' + failures.map((f) => ' - ' + f).join('\n')); exitCode = 1; }
process.exit(exitCode);
