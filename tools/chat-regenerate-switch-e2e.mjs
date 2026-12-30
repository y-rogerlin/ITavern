#!/usr/bin/env node
/** Real-browser regression for regenerating in one session while viewing/switching to another (real temp backend, SQLite, slow mock upstream). */
import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import http from 'node:http'; import net from 'node:net';
import { fileURLToPath } from 'node:url'; import { spawn } from 'node:child_process'; import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EDGE = [process.env.BROWSER_PATH, 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].filter(Boolean).find((p) => fs.existsSync(p));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = []; const failures = []; let backend = null; let upstream = null; let browser = null; let base = ''; let port = 0; let backendLog = [];
const pageErrors = []; const consoleErrors = []; const upstreamRequests = [];
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lin-tavern-regen-switch-')); const dataDir = path.join(tempDir, 'data');
async function step(name, fn) { const t0 = Date.now(); try { await fn(); results.push({ name, ok: true }); console.log(`  ✓ ${name} (${Date.now() - t0}ms)`); } catch (err) { results.push({ name, ok: false }); failures.push(name + ': ' + (err?.message || err)); console.log(`  ✗ ${name} (${Date.now() - t0}ms)\n    ${String(err?.stack || err).split('\n').slice(0, 10).join('\n    ')}`); } }
async function waitUntil(fn, timeout = 12000, interval = 50, label = 'condition') { const end = Date.now() + timeout; let last; while (Date.now() < end) { try { last = await fn(); if (last) return last; } catch (e) { last = e; } await sleep(interval); } throw new Error(`Timeout waiting for ${label} (last=${last?.message || JSON.stringify(last)})`); }
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); s.on('error', rej); });
async function api(pathname, opts = {}) { const res = await fetch(base.replace(/\/$/, '') + pathname, { ...opts, headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) } }); const text = await res.text(); let data; try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; } if (!res.ok) throw new Error(`API ${pathname} → HTTP ${res.status}: ${text.slice(0, 300)}`); return data; }
const messagesOf = async (sid) => { const r = await api(`/api/sessions/${sid}/messages`); return Array.isArray(r) ? r : r.items || r.messages; };
const texts = (list) => list.map((m) => [m.role, m.candidates?.[m.activeSwipe ?? 0] ?? m.content ?? '']);
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const candidateView = (list) => list.map((m) => [m.id, m.role, m.candidates, m.activeSwipe, m.stopped, m.used == null ? null : m.used]);

async function main() {
  console.log('\nRegenerate isolation — real temp backend + slow mock upstream + Edge');
  if (!EDGE) throw new Error('No Edge/Chromium executable');
  upstream = http.createServer((req, res) => { const chunks = []; req.on('data', (c) => chunks.push(c)); req.on('end', async () => {
    if (req.method === 'POST' && req.url.endsWith('/chat/completions')) {
      let payload = {}; try { payload = JSON.parse(Buffer.concat(chunks).toString() || '{}'); } catch {}
      upstreamRequests.push({ at: Date.now(), payload });
      const promptBlob = JSON.stringify(payload.messages || []);
      if (payload.stream === false) { const body = JSON.stringify({ choices: [{ message: { content: '' } }] }); res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }); res.end(body); return; }
      const sse = () => { res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'close' }); };
      const delta = (text) => { if (!res.destroyed) res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: text } }] }) + '\n\n'); };
      const done = () => { if (res.destroyed) return; res.write('data: ' + JSON.stringify({ choices: [], usage: { prompt_tokens: 30, completion_tokens: 12, total_tokens: 42 } }) + '\n\n'); res.write('data: [DONE]\n\n'); res.end(); };
      if (promptBlob.includes('REGEN-A-SLOW')) {
        sse(); delta('A新回复·第一段，'); await delay(2500); if (!res.destroyed) { delta('第二段完成。'); done(); } return;
      }
      sse(); delta('普通回复。'); done(); return;
    }
    res.writeHead(404); res.end('{}');
  }); });
  const uport = await new Promise((r) => upstream.listen(0, '127.0.0.1', () => r(upstream.address().port)));
  port = await freePort(); base = `http://127.0.0.1:${port}/`;
  backend = spawn(process.env.PYTHON || 'python', ['-m', 'backend.main', '--host', '127.0.0.1', '--port', String(port), '--data-dir', dataDir, '--site-dir', path.join(ROOT, 'dist')], { cwd: ROOT, env: { ...process.env, LIN_TAVERN_DATA_DIR: dataDir, LIN_TAVERN_AUTH_REQUIRED: '0', LIN_TAVERN_STAGE_MAINTENANCE: '0', PYTHONIOENCODING: 'utf-8' }, stdio: ['ignore', 'pipe', 'pipe'] });
  backendLog = []; backend.stderr.on('data', (d) => backendLog.push(String(d))); backend.stdout.on('data', (d) => backendLog.push(String(d)));
  await waitUntil(async () => { const r = await fetch(base + 'api/health'); return r.ok && (await r.json()).ok; }, 15000, 100, 'backend health');

  const provider = await api('/api/providers', { method: 'POST', body: JSON.stringify({ name: '回归测试模型', template: 'openai-compatible', kind: 'chat', baseUrl: `http://127.0.0.1:${uport}/v1`, apiKey: 'sk-regression-secret', model: 'mock-regen', timeout: 20, proxy: '', defaults: { stream: true }, extraParams: {}, extraHeaders: {} }) });
  const preset = await api('/api/presets', { method: 'POST', body: JSON.stringify({ name: '回归预设', kind: 'chat', params: {}, extraParams: {}, extraHeaders: {}, prompts: [] }) });
  const config = await api('/api/configs', { method: 'POST', body: JSON.stringify({ name: '回归对话配置', modelId: provider.id, presetId: preset.id }) });
  await api(`/api/configs/${config.id}/activate`, { method: 'POST', body: JSON.stringify({ connected: true }) });
  const sA = await api('/api/sessions', { method: 'POST', body: JSON.stringify({ title: '会话A-再生目标', configId: config.id }) });
  const sB = await api('/api/sessions', { method: 'POST', body: JSON.stringify({ title: '会话B-切换目标', configId: config.id }) });
  const sC = await api('/api/sessions', { method: 'POST', body: JSON.stringify({ title: '会话C-预检目标', configId: config.id }) });
  const seed = async (sid, list) => { for (const m of list) await api(`/api/sessions/${sid}/messages`, { method: 'POST', body: JSON.stringify(m) }); };
  await seed(sA.id, [
    { role: 'user', candidates: ['A的提问 REGEN-A-SLOW'], activeSwipe: 0, included: true },
    { role: 'assistant', candidates: ['A的旧回复'], activeSwipe: 0, included: true },
  ]);
  await seed(sB.id, [
    { role: 'user', candidates: ['B的提问'], activeSwipe: 0, included: true },
    { role: 'assistant', candidates: ['B的旧回复'], activeSwipe: 0, included: true },
  ]);
  await seed(sC.id, [
    { role: 'user', candidates: ['C的提问 REGEN-A-SLOW'], activeSwipe: 0, included: true },
    { role: 'assistant', candidates: ['C的旧回复'], activeSwipe: 0, included: true },
  ]);
  const original = { A: await messagesOf(sA.id), B: await messagesOf(sB.id), C: await messagesOf(sC.id) };

  browser = await chromium.launch({ headless: true, executablePath: EDGE, args: ['--disable-background-networking'] });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage(); page.setDefaultTimeout(12000);
  page.on('pageerror', (e) => pageErrors.push(String(e))); page.on('console', (m) => { if (m.type() === 'error' && !m.text().includes('favicon')) consoleErrors.push(m.text()); });
  const state = (p = page) => p.evaluate(() => { const s = window.__itavern.session, c = window.__itavern.chat; return { activeId: s.activeId, messagesSessionId: s.messagesSessionId, messages: s.messages.map((m) => ({ id: m.id, seq: m.sequence, role: m.role, candidates: [...m.candidates], activeSwipe: m.activeSwipe, streaming: !!m.streaming, stopped: !!m.stopped })), streamingId: c.streamingId, isBusy: c.isBusy, error: c.error, total: s.total }; });
  const switchViaSidebar = async (title, p = page) => { const row = p.locator('.v-conv-row', { hasText: title }); await row.locator('.v-conv-select').click(); await waitUntil(async () => p.evaluate((t) => { const s = window.__itavern.session; return s.messagesSessionId === s.activeId && !window.__itavern.chat.isBusy && s.sessions.find((x) => x.id === s.activeId)?.title === t; }, title), 5000, 30, `switched to ${title}`); };
  const openRegenerate = async (mid, p = page) => { const msg = p.locator(`.v-message[data-message-id="${mid}"]`); await msg.scrollIntoViewIfNeeded(); await msg.locator('button', { hasText: '重新生成' }).click(); };
  const threadText = (p = page) => p.locator('.v-messages-scroller').innerText();
  const sessionId = async (title) => (await api('/api/sessions')).items.find((s) => s.title === title).id;
  /** Hold only the regenerate preflight (context request carrying excludeMessageId) of one session; the backend still computes the real response after release. */
  async function holdPreflight(sid, excludeId) {
    let release; const gate = new Promise((r) => { release = r; });
    let held = false; let finished = false; const pattern = `**/api/sessions/${sid}/context`;
    const handler = async (route) => {
      const req = route.request(); let body = {}; try { body = JSON.parse(req.postData() || '{}'); } catch {}
      if (!held && req.method() === 'POST' && body.excludeMessageId === excludeId) { held = true; await gate; }
      try { await route.continue(); } catch { /* page closed */ } finally { if (body.excludeMessageId === excludeId) finished = true; }
    };
    await page.route(pattern, handler);
    return {
      wasHeld: () => held,
      release: async () => { release(); await waitUntil(() => finished, 4000, 20, 'held preflight released'); await page.unroute(pattern, handler); },
    };
  }

  await page.goto(base, { waitUntil: 'domcontentloaded' }); await page.waitForFunction(() => window.__itavern?.app?.loaded === true, null, { timeout: 16000 });
  await waitUntil(async () => (await page.locator('.v-conv-row').count()) === 3, 6000, 50, 'conversation list');
  await page.waitForSelector('.v-thread');
  for (const title of ['会话B-切换目标', '会话C-预检目标', '会话A-再生目标']) await switchViaSidebar(title);

  await step('A regenerate streaming -> switch to B: B UI/server untouched; A keeps the regenerated partial as stopped with no duplicate; returning to A shows stopped 2/2 candidate', async () => {
    const beforeA = await messagesOf(sA.id); const countBefore = upstreamRequests.length;
    await openRegenerate(beforeA[1].id);
    await waitUntil(() => upstreamRequests.length === countBefore + 1, 6000, 25, 'A regenerate upstream started');
    await waitUntil(async () => { const ui = await threadText(); const s = await state(); const m = s.messages.find((x) => x.id === beforeA[1].id); return ui.includes('A新回复·第一段') && ui.includes('生成中') && m?.streaming && m.candidates[1]?.includes('A新回复·第一段'); }, 4000, 25, 'A visible streaming candidate');
    assert.equal((await state()).streamingId, beforeA[1].id);
    await page.locator('.v-conv-row', { hasText: '会话B-切换目标' }).locator('.v-conv-select').click();
    await waitUntil(async () => { const s = await state(); return s.activeId === sB.id && s.messagesSessionId === sB.id && !s.streamingId && !s.isBusy; }, 8000, 25, 'B selected and settled');
    const aPartial = await waitUntil(async () => { const list = await messagesOf(sA.id); const m = list.find((x) => x.id === beforeA[1].id); return m?.stopped === true && m.activeSwipe === 1 && m.candidates.length === 2 && m.candidates[1].startsWith('A新回复·第一段') ? m : null; }, 8000, 30, 'A origin persisted stopped regenerated partial');
    assert.ok(['A新回复·第一段，', 'A新回复·第一段，第二段完成。'].includes(aPartial.candidates[1]), 'A kept only text that actually streamed before abort: ' + JSON.stringify(aPartial.candidates));
    assert.equal(aPartial.candidates[0], 'A的旧回复', 'old candidate retained');
    const listA = await messagesOf(sA.id); assert.equal(listA.length, 2, 'A has no duplicate messages'); assert.deepEqual(listA.map((m) => m.role), ['user', 'assistant']);
    const bState = await state(); const bIds = new Set(original.B.map((m) => m.id));
    assert.equal(bState.messages.length, original.B.length, 'B view length unchanged'); assert.ok(bState.messages.every((m) => bIds.has(m.id)), 'B view contains only B messages');
    assert.deepEqual(bState.messages.map((m) => m.candidates), original.B.map((m) => m.candidates), 'B visible candidates unchanged');
    assert.deepEqual(await messagesOf(sB.id), original.B, 'B server untouched'); assert.equal(bState.total, original.B.length, 'B total untouched');
    const uiB = await threadText(); assert.ok(uiB.includes('B的旧回复') && !uiB.includes('A新回复') && !uiB.includes('A提问'), 'B UI shows only B content');
    assert.equal(bState.error, '');
    await switchViaSidebar('会话A-再生目标');
    await waitUntil(async () => { const s = await state(); const m = s.messages.find((x) => x.id === beforeA[1].id); return s.activeId === sA.id && s.messagesSessionId === sA.id && s.messages.length === 2 && m?.candidates.length === 2 && m.candidates[0] === 'A的旧回复' && m.candidates[1] === aPartial.candidates[1] && m.activeSwipe === 1 && m.stopped && !m.streaming && !s.isBusy; }, 8000, 30, 'A reopened with completed regenerated candidate visible');
    const uiA = await threadText(); assert.ok(uiA.includes(aPartial.candidates[1]) && uiA.includes('已停止') && uiA.includes('2 / 2') && !uiA.includes('A的旧回复'), 'A UI renders active regenerated candidate and stopped state: ' + JSON.stringify(uiA));
  });

  await step('regenerate and switch to B in the same event turn before context returns: no stream, blank reservation rolled back, C and B unchanged', async () => {
    await switchViaSidebar('会话C-预检目标');
    const beforeC = await messagesOf(sC.id); const countBefore = upstreamRequests.length;
    await page.evaluate(({ mid, title }) => {
      const btn = [...document.querySelectorAll(`.v-message[data-message-id="${mid}"] button`)].find((b) => b.textContent.includes('重新生成'));
      btn.click();
      const row = [...document.querySelectorAll('.v-conv-row')].find((r) => r.textContent.includes(title));
      row.querySelector('.v-conv-select').click();
    }, { mid: beforeC[1].id, title: '会话B-切换目标' });
    await waitUntil(async () => { const s = await state(); return s.activeId === sB.id && s.messagesSessionId === sB.id && !s.streamingId && !s.isBusy; }, 6000, 25, 'B settled after immediate preflight switch');
    await sleep(250);
    assert.equal(upstreamRequests.length, countBefore, 'no upstream request for cancelled preflight');
    assert.deepEqual(await messagesOf(sC.id), beforeC, 'C server unchanged');
    assert.deepEqual(await messagesOf(sB.id), original.B, 'B server unchanged');
    await switchViaSidebar('会话C-预检目标');
    const reopened = await state(); const m = reopened.messages.find((x) => x.id === beforeC[1].id);
    assert.deepEqual(m.candidates, ['C的旧回复'], 'C reopened without blank reserved candidate'); assert.equal(m.activeSwipe, 0);
    assert.equal(reopened.error, ''); assert.equal(await upstreamRequests.length, countBefore);
  });

  await step('leaving a pending C regenerate cancels it permanently: returning before the held context resolves does not revive a stale turn or write C', async () => {
    const beforeC = await messagesOf(sC.id); const countBefore = upstreamRequests.length;
    const hold = await holdPreflight(sC.id, beforeC[1].id);
    await openRegenerate(beforeC[1].id);
    await waitUntil(() => hold.wasHeld(), 3000, 20, 'C preflight held');
    await waitUntil(async () => { const s = await state(); const m = s.messages.find((x) => x.id === beforeC[1].id); return s.isBusy && !s.streamingId && m?.candidates.length === 2; }, 2000, 20, 'C preflight reserved candidate');
    await page.locator('.v-conv-row', { hasText: '会话B-切换目标' }).locator('.v-conv-select').click();
    await waitUntil(async () => { const s = await state(); return s.activeId === sB.id && s.messagesSessionId === sB.id && !s.isBusy; }, 4000, 20, 'B usable immediately after cancelling C preflight');
    await switchViaSidebar('会话C-预检目标');
    const returned = await state(); assert.ok(!returned.isBusy && !returned.streamingId); assert.deepEqual(returned.messages.find((x) => x.id === beforeC[1].id).candidates, ['C的旧回复']);
    await hold.release(); await sleep(350);
    assert.equal(upstreamRequests.length, countBefore, 'cancelled C preflight never opened an upstream stream after returning');
    assert.deepEqual(await messagesOf(sC.id), beforeC, 'cancelled C preflight wrote nothing');
    const settled = await state(); const m = settled.messages.find((x) => x.id === beforeC[1].id);
    assert.ok(m.candidates.length === 1 && m.candidates[0] === 'C的旧回复' && m.activeSwipe === 0 && !m.streaming && !settled.isBusy, 'C UI stays original and idle');
    assert.equal(settled.error, '');
  });

  await step('regenerate preflight held in C -> switch to B and send there: B is not blocked by the abandoned C turn and completes its own reply; C stays unchanged', async () => {
    const beforeC = await messagesOf(sC.id); const beforeB = await messagesOf(sB.id); const countBefore = upstreamRequests.length;
    const hold = await holdPreflight(sC.id, beforeC[1].id);
    await openRegenerate(beforeC[1].id);
    await waitUntil(() => hold.wasHeld(), 3000, 20, 'C preflight held');
    await page.locator('.v-conv-row', { hasText: '会话B-切换目标' }).locator('.v-conv-select').click();
    await waitUntil(async () => { const s = await state(); return s.activeId === sB.id && s.messagesSessionId === sB.id; }, 4000, 20, 'B visible while C preflight still held');
    const pendingB = await state(); assert.equal(pendingB.isBusy, false, 'B is not marked busy by C preflight'); assert.equal(pendingB.streamingId, null);
    await page.locator('#composer-input').fill('B在旧预检未决时的发送');
    assert.equal(await page.locator('#send-btn').isDisabled(), false, 'B send button enabled while C preflight still pending');
    await page.locator('#send-btn').click();
    await waitUntil(async () => upstreamRequests.length === countBefore + 1, 5000, 25, 'B send reached upstream while C preflight held');
    await waitUntil(async () => { const s = await state(); return s.activeId === sB.id && s.messagesSessionId === sB.id && !s.isBusy && !s.streamingId && s.messages.some((m) => m.role === 'assistant' && m.candidates[m.activeSwipe] === '普通回复。'); }, 8000, 25, 'B reply completed while old C preflight still held');
    assert.equal((await messagesOf(sB.id)).length, beforeB.length + 2, 'B persisted one user and one assistant message');
    assert.equal(upstreamRequests.length, countBefore + 1, 'only B called upstream, never C');
    await hold.release(); await sleep(350);
    assert.equal(upstreamRequests.length, countBefore + 1, 'releasing old C preflight still opens no stream');
    const afterB = await messagesOf(sB.id);
    assert.deepEqual(afterB.slice(0, beforeB.length), beforeB, 'existing B messages unchanged');
    assert.deepEqual(texts(afterB.slice(beforeB.length)), [['user', 'B在旧预检未决时的发送'], ['assistant', '普通回复。']]);
    const afterC = await messagesOf(sC.id); assert.equal(afterC.length, beforeC.length, 'C no duplicate or blank message'); assert.deepEqual(candidateView(afterC), candidateView(beforeC), 'C untouched by abandoned preflight');
    assert.equal(await page.locator('#composer-input').inputValue(), '', 'B composer consumed by its own send');
    assert.equal((await state()).error, '');
  });

  await step('background view switch without cancelling (low-level selectSession) and back while A preflight is pending: stream binds to the reloaded visible A message and completes correctly', async () => {
    const beforeA = await messagesOf(sA.id); const countBefore = upstreamRequests.length; const targetId = beforeA[1].id;
    await switchViaSidebar('会话A-再生目标');
    const hold = await holdPreflight(sA.id, targetId);
    await openRegenerate(targetId);
    await waitUntil(() => hold.wasHeld(), 3000, 20, 'A preflight held');
    await waitUntil(async () => { const s = await state(); const m = s.messages.find((x) => x.id === targetId); return s.isBusy && !s.streamingId && m?.candidates.length === 3; }, 2000, 20, 'A preflight reserved third candidate');
    await page.evaluate((id) => window.__itavern.session.selectSession(id), sB.id);
    await waitUntil(async () => { const s = await state(); return s.activeId === sB.id && s.messagesSessionId === sB.id; }, 4000, 20, 'B viewed via low-level selectSession');
    await page.evaluate((id) => window.__itavern.session.selectSession(id), sA.id);
    await waitUntil(async () => { const s = await state(); return s.activeId === sA.id && s.messagesSessionId === sA.id && s.messages.find((x) => x.id === targetId)?.candidates.length === 2; }, 4000, 20, 'A reloaded while preflight still pending');
    await hold.release();
    await waitUntil(() => upstreamRequests.length === countBefore + 1, 5000, 20, 'A regeneration started after returning');
    await waitUntil(async () => { const s = await state(); const m = s.messages.find((x) => x.id === targetId); return s.streamingId === targetId && m?.streaming && m.candidates.length === 3 && m.activeSwipe === 2 && m.candidates[2].includes('A新回复·第一段'); }, 4000, 20, 'reloaded visible A message receives streaming deltas');
    const streamingUi = await threadText(); assert.ok(streamingUi.includes('生成中') && streamingUi.includes('A新回复·第一段') && streamingUi.includes('3 / 3'), 'A UI shows streaming third candidate: ' + JSON.stringify(streamingUi));
    await waitUntil(async () => { const s = await state(); const m = s.messages.find((x) => x.id === targetId); return !s.isBusy && s.streamingId === null && s.messages.length === 2 && m?.candidates.length === 3 && m.candidates[1] === beforeA[1].candidates[1] && m.candidates[2] === 'A新回复·第一段，第二段完成。' && m.activeSwipe === 2 && !m.streaming && !m.stopped; }, 9000, 30, 'A regenerated candidate completed in visible message');
    const finalA = await messagesOf(sA.id); const saved = finalA.find((m) => m.id === targetId);
    assert.equal(finalA.length, 2, 'A server still has exactly two messages'); assert.deepEqual(saved.candidates, [beforeA[1].candidates[0], beforeA[1].candidates[1], 'A新回复·第一段，第二段完成。'], 'old candidates kept plus one completed candidate'); assert.equal(saved.activeSwipe, 2); assert.equal(saved.stopped, false);
    const uiA = await threadText(); assert.ok(uiA.includes('A新回复·第一段，第二段完成。') && uiA.includes('3 / 3') && !uiA.includes('生成中') && !uiA.includes('已停止'), 'A UI shows completed third candidate: ' + JSON.stringify(uiA));
    assert.equal((await state()).error, '');
  });

  await step('switching to a not-yet-loaded session keeps old messages visible briefly: stale regenerate on the old DOM is disabled/ignored, never targets the new session, then the new session regenerates itself', async () => {
    const sG = await api('/api/sessions', { method: 'POST', body: JSON.stringify({ title: '会话G-未缓存目标', configId: config.id }) });
    const sF = await api('/api/sessions', { method: 'POST', body: JSON.stringify({ title: '会话F-旧画面来源', configId: config.id }) });
    await seed(sG.id, [
      { role: 'user', candidates: ['G的提问'], activeSwipe: 0, included: true },
      { role: 'assistant', candidates: ['G的旧回复'], activeSwipe: 0, included: true },
    ]);
    await seed(sF.id, [
      { role: 'user', candidates: ['F的提问'], activeSwipe: 0, included: true },
      { role: 'assistant', candidates: ['F的旧回复'], activeSwipe: 0, included: true },
    ]);
    await api(`/api/sessions/${sF.id}`, { method: 'PATCH', body: JSON.stringify({ pinned: true }) });
    const originalG = await messagesOf(sG.id); const originalF = await messagesOf(sF.id);
    const context2 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page2 = await context2.newPage(); page2.setDefaultTimeout(12000);
    page2.on('pageerror', (e) => pageErrors.push(String(e))); page2.on('console', (m) => { if (m.type() === 'error' && !m.text().includes('favicon')) consoleErrors.push(m.text()); });
    try {
      await page2.goto(base, { waitUntil: 'domcontentloaded' }); await page2.waitForFunction(() => window.__itavern?.app?.loaded === true, null, { timeout: 16000 });
      await page2.waitForSelector('.v-thread');
      if ((await state(page2)).activeId !== sF.id) await switchViaSidebar('会话F-旧画面来源', page2);
      await waitUntil(async () => { const s = await state(page2); return s.activeId === sF.id && s.messagesSessionId === sF.id && s.messages.length === 2 && !s.isBusy; }, 6000, 30, 'unvisited-cache source F ready');
      const fA = originalF[1].id; const countBefore = upstreamRequests.length;
      let release; const gate = new Promise((r) => { release = r; }); let held = false; let continued = false;
      const gMessages = `**/api/sessions/${sG.id}/messages*`;
      const handler = async (route) => { if (route.request().method() === 'GET' && !held) { held = true; await gate; } try { await route.continue(); } finally { continued = true; } };
      await page2.route(gMessages, handler);
      await page2.locator('.v-conv-row', { hasText: '会话G-未缓存目标' }).locator('.v-conv-select').click();
      await waitUntil(() => held, 4000, 20, 'G messages fetch held');
      await waitUntil(async () => { const s = await state(page2); return s.activeId === sG.id && s.messagesSessionId === sF.id; }, 3000, 20, 'G selected while old F messages still visible');
      const staleBtn = page2.locator(`.v-message[data-message-id="${fA}"] button`, { hasText: '重新生成' });
      assert.equal(await staleBtn.count(), 1, 'old F message is still rendered during loading');
      assert.equal(await staleBtn.isDisabled(), true, 'stale regenerate button is disabled while visible messages belong to another session');
      await page2.evaluate((id) => window.__itavern.chat.regenerateMessage(id), fA);
      await sleep(180);
      assert.equal(upstreamRequests.length, countBefore, 'stale regenerate never started a model call');
      assert.ok(!(await state(page2)).error, 'no cross-session save error');
      assert.equal((await page2.evaluate(() => window.__itavern.chat.streamingId)), null);
      assert.deepEqual(await messagesOf(sF.id), originalF, 'F server untouched'); assert.deepEqual(await messagesOf(sG.id), originalG, 'G server untouched');
      release(); await waitUntil(() => continued, 4000, 20, 'G messages released'); await page2.unroute(gMessages, handler);
      await waitUntil(async () => { const s = await state(page2); return s.activeId === sG.id && s.messagesSessionId === sG.id && s.messages.length === 2 && !s.isBusy; }, 6000, 25, 'G loaded');
      await waitUntil(async () => { const ui = await threadText(page2); return ui.includes('G的旧回复') && !ui.includes('F的旧回复'); }, 3000, 25, 'G UI shows only G messages');
      assert.deepEqual((await state(page2)).messages.map((m) => m.id), originalG.map((m) => m.id));
      await page2.evaluate((id) => window.__itavern.chat.regenerateMessage(id), originalG[1].id);
      await waitUntil(async () => { const s = await state(page2); const m = s.messages.find((x) => x.id === originalG[1].id); return !s.isBusy && m?.candidates.length === 2 && m.candidates[1] === '普通回复。' && m.activeSwipe === 1 && !m.streaming; }, 8000, 25, 'G regenerate completed');
      const finalG = await messagesOf(sG.id); assert.equal(finalG.length, 2); assert.deepEqual(finalG.find((m) => m.id === originalG[1].id).candidates, ['G的旧回复', '普通回复。']);
      assert.deepEqual(await messagesOf(sF.id), originalF, 'F still untouched after G regenerate'); assert.equal((await state(page2)).error, '');
    } finally { await context2.close().catch(() => {}); }
  });

  await step('no uncaught page errors or console errors during regenerate isolation flows', async () => {
    assert.deepEqual(pageErrors, []); assert.deepEqual(consoleErrors, []);
  });
}

try { await main(); } catch (err) { failures.push('fatal: ' + (err?.stack || err)); console.error(err); } finally {
  try { await browser?.close(); } catch {}
  try { backend?.kill(); } catch {}
  try { upstream?.close(); } catch {}
  if (fs.existsSync(tempDir)) { try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {} }
}
const passed = results.filter((r) => r.ok).length;
console.log(`\n--- regenerate isolation browser E2E: ${passed}/${results.length} steps passed ---`);
if (failures.length) { console.log('FAILURES:\n' + failures.join('\n')); console.log('BACKEND LOG TAIL:\n' + backendLog.join('').slice(-2500)); process.exit(1); }
console.log('ALL REGENERATE ISOLATION STEPS PASSED');
