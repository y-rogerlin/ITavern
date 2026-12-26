#!/usr/bin/env node
/** Browser E2E for the world-engine Stage workbench (phase 2.5/3/4 UI). Real backend + SQLite + mock multi-model upstream + Edge headless. */
import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import http from 'node:http'; import net from 'node:net';
import { fileURLToPath } from 'node:url'; import { spawn } from 'node:child_process'; import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EDGE = [process.env.BROWSER_PATH, 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].filter(Boolean).find((p) => fs.existsSync(p));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = []; const failures = []; let backend = null; let upstream = null; let browser = null; let base = ''; let port = 0;
const pageErrors = []; const consoleErrors = []; const reqs = [];
const CHUNKS = ['雨声敲着窗棂。', '「雨声里有暗号。」', '乙拨亮了铜灯。'];
const DEC = { wa: { intent: 'speak', action: '靠近门边', dialogue: '「雨声里有暗号。」', emotion: 'guarded', duration: 1 }, wb: { intent: 'act', action: '拨亮铜灯', emotion: 'calm', duration: 1 } };
const mode = { delay: 0, chunks: [...CHUNKS], failImage: false, mediaDelay: 0 };
const mediaReqs = [];
const TINY_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
function wavBuffer(ms = 180, freq = 440) { const rate = 8000, n = Math.floor(rate * ms / 1000), b = Buffer.alloc(44 + n * 2); b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 2, 40); for (let i = 0; i < n; i += 1) b.writeInt16LE(Math.floor(Math.sin(2 * Math.PI * freq * i / rate) * 5000), 44 + i * 2); return b; }
const TTS_WAV = wavBuffer(); const DIRECT_MIC = Buffer.concat([wavBuffer(90, 880), Buffer.from('DIRECTMIC')]);
async function step(name, fn) { const t0 = Date.now(); try { await fn(); results.push({ name, ok: true }); console.log(`  ✓ ${name} (${Date.now() - t0}ms)`); } catch (err) { results.push({ name, ok: false }); failures.push(name + ': ' + (err?.message || err)); console.log(`  ✗ ${name} (${Date.now() - t0}ms)\n    ${String(err?.stack || err).split('\n').slice(0, 8).join('\n    ')}`); } }
async function waitUntil(fn, timeout = 12000, interval = 50, label = 'condition') { const end = Date.now() + timeout; let last; while (Date.now() < end) { try { last = await fn(); if (last) return last; } catch (e) { last = e; } await sleep(interval); } throw new Error(`Timeout waiting for ${label} (last=${last?.message || JSON.stringify(last)})`); }
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); s.on('error', rej); });
async function api(pathname, opts = {}) { const res = await fetch(base.replace(/\/$/, '') + pathname, { ...opts, headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) } }); const text = await res.text(); let data; try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; } if (!res.ok) throw new Error(`API ${pathname} → HTTP ${res.status}: ${text.slice(0, 240)}`); return data; }
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lin-tavern-vue-world-')); const dataDir = path.join(tempDir, 'data'); const shots = path.join(ROOT, 'screenshots'); fs.mkdirSync(shots, { recursive: true });

function actorOf(payload) { const m = /^角色：.*（([A-Za-z0-9_.\-]+)）$/m.exec(payload?.messages?.[0]?.content || ''); return m ? m[1] : ''; }
function roleOf(payload) { const c = payload?.messages?.[0]?.content || ''; for (const r of ['character', 'narrator', 'director', 'world']) if (c.includes(`[ITAVERN_STAGE_ROLE=${r}]`)) return r; return 'unknown'; }

async function main() {
  console.log('\nITavern World Show browser E2E'); if (!EDGE) throw new Error('No Edge/Chromium executable');
  upstream = http.createServer((req, res) => { const chunks = []; req.on('data', (c) => chunks.push(c)); req.on('end', async () => {
    if (req.method === 'GET' && req.url.endsWith('/models')) { const b = JSON.stringify({ data: [{ id: 'world-char' }] }); res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(b) }); res.end(b); return; }
    if (req.method === 'POST' && req.url.endsWith('/images/generations')) { mediaReqs.push({ path: req.url }); if (mode.mediaDelay) await sleep(mode.mediaDelay); if (mode.failImage) { res.writeHead(503, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'mock browser image unavailable' } })); return; } let p = {}; try { p = JSON.parse(Buffer.concat(chunks).toString() || '{}'); } catch {} const out = JSON.stringify({ model: 'mock-image-browser', data: [{ b64_json: TINY_PNG_B64, revised_prompt: '浏览器测试插画：' + String(p.prompt || '').slice(0, 28) }], usage: { prompt_tokens: 14, completion_tokens: 2, total_tokens: 16 } }); res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(out) }); res.end(out); return; }
    if (req.method === 'POST' && req.url.endsWith('/audio/speech')) { mediaReqs.push({ path: req.url }); if (mode.mediaDelay) await sleep(mode.mediaDelay); res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': TTS_WAV.length }); res.end(TTS_WAV); return; }
    if (req.method === 'POST' && req.url.endsWith('/audio/transcriptions')) { mediaReqs.push({ path: req.url }); if (mode.mediaDelay) await sleep(mode.mediaDelay); const raw = Buffer.concat(chunks); const direct = raw.includes(Buffer.from('DIRECTMIC')); const text = direct ? '浏览器直接上传的玩家语音：我推门走进档案馆。' : '浏览器端到端转写：雨声里有暗号。'; const out = JSON.stringify({ model: 'mock-stt-browser', text, segments: [{ start: 0, end: 0.42, text }], usage: { prompt_tokens: 9, completion_tokens: 5, total_tokens: 14 } }); res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(out) }); res.end(out); return; }
    if (req.method === 'POST' && req.url.endsWith('/chat/completions')) {
      let payload = {}; try { payload = JSON.parse(Buffer.concat(chunks).toString() || '{}'); } catch {} const role = roleOf(payload); const actor = actorOf(payload); reqs.push({ role, actor, at: Date.now(), payload });
      if (role === 'character') { const content = JSON.stringify(DEC[actor] || { intent: 'observe', action: '安静观察', emotion: 'calm' }); const b = JSON.stringify({ choices: [{ message: { role: 'assistant', content } }], usage: { prompt_tokens: 30, completion_tokens: 10, total_tokens: 40 } }); res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(b) }); res.end(b); return; }
      if (role === 'narrator') { res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'close' }); try { for (const piece of mode.chunks) { if (res.destroyed || res.writableEnded) return; res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: piece } }] }) + '\n\n'); if (mode.delay) await sleep(mode.delay); } res.write('data: ' + JSON.stringify({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 } }) + '\n\n'); res.write('data: [DONE]\n\n'); } catch {} try { res.end(); } catch {} return; }
      res.writeHead(400); res.end('{"error":"unknown role"}'); return;
    }
    res.writeHead(404); res.end('{}');
  }); });
  const uport = await new Promise((r) => upstream.listen(0, '127.0.0.1', () => r(upstream.address().port)));
  port = await freePort(); base = `http://127.0.0.1:${port}/`;
  backend = spawn(process.env.PYTHON || 'python', ['-m', 'backend.main', '--host', '127.0.0.1', '--port', String(port), '--data-dir', dataDir, '--site-dir', path.join(ROOT, 'dist')], { cwd: ROOT, env: { ...process.env, LIN_TAVERN_DATA_DIR: dataDir, LIN_TAVERN_AUTH_REQUIRED: '0', PYTHONIOENCODING: 'utf-8' }, stdio: ['ignore', 'pipe', 'pipe'] });
  await waitUntil(async () => { const r = await fetch(base + 'api/health'); return r.ok && (await r.json()).ok; }, 15000, 100, 'backend health');
  const provider = await api('/api/providers', { method: 'POST', body: JSON.stringify({ name: '世界演出模拟', template: 'openai-compatible', kind: 'chat', baseUrl: `http://127.0.0.1:${uport}/v1`, apiKey: 'sk-world-e2e-secret', model: 'world-char', timeout: 20, proxy: '' }) });
  const preset = await api('/api/presets', { method: 'POST', body: JSON.stringify({ name: '世界演出预设', mode: 'Chat Completion', params: { temperature: 0.6, max_tokens: 300, stream: true }, prompts: [] }) });
  const cfg = await api('/api/configs', { method: 'POST', body: JSON.stringify({ name: '世界演出配置', modelId: provider.id, presetId: preset.id }) });
  await api(`/api/configs/${cfg.id}/activate`, { method: 'POST', body: '{"connected":true}' });
  // Phase 4 media providers/presets/configs (same-install local mock upstream; no real keys here beyond placeholder mock bearer values).
  const imgProv = await api('/api/providers', { method: 'POST', body: JSON.stringify({ name: '浏览器插画模拟', template: 'openai-compatible', kind: 'image', baseUrl: `http://127.0.0.1:${uport}/v1`, apiKey: 'sk-browser-image-placeholder', model: 'mock-image-browser', timeout: 20, proxy: '' }) });
  const imgPreset = await api('/api/presets', { method: 'POST', body: JSON.stringify({ name: '浏览器插画预设', kind: 'image', mode: 'Image', params: { size: '1024x1024', response_format: 'b64_json' }, prompts: [] }) }); const imgCfg = await api('/api/configs', { method: 'POST', body: JSON.stringify({ name: '浏览器插画配置', modelId: imgProv.id, presetId: imgPreset.id }) });
  const ttsProv = await api('/api/providers', { method: 'POST', body: JSON.stringify({ name: '浏览器语音模拟', template: 'openai-compatible', kind: 'tts', baseUrl: `http://127.0.0.1:${uport}/v1`, apiKey: 'sk-browser-tts-placeholder', model: 'mock-tts-browser', timeout: 20, proxy: '' }) });
  const ttsPreset = await api('/api/presets', { method: 'POST', body: JSON.stringify({ name: '浏览器语音预设', kind: 'tts', mode: 'Speech', params: { voice: 'alloy', response_format: 'wav' }, prompts: [] }) }); const ttsCfg = await api('/api/configs', { method: 'POST', body: JSON.stringify({ name: '浏览器语音配置', modelId: ttsProv.id, presetId: ttsPreset.id }) });
  const sttProv = await api('/api/providers', { method: 'POST', body: JSON.stringify({ name: '浏览器转写模拟', template: 'openai-compatible', kind: 'stt', baseUrl: `http://127.0.0.1:${uport}/v1`, apiKey: 'sk-browser-stt-placeholder', model: 'mock-stt-browser', timeout: 20, proxy: '' }) });
  const sttPreset = await api('/api/presets', { method: 'POST', body: JSON.stringify({ name: '浏览器转写预设', kind: 'stt', mode: 'Transcription', params: { language: 'zh', response_format: 'verbose_json' }, prompts: [] }) }); const sttCfg = await api('/api/configs', { method: 'POST', body: JSON.stringify({ name: '浏览器转写配置', modelId: sttProv.id, presetId: sttPreset.id }) });
  await api('/api/characters', { method: 'POST', body: JSON.stringify({ id: 'wa', name: '沈知微', description: '旧港档案馆的夜班管理员。', glyph: '微', tone: 'paper' }) });
  await api('/api/characters', { method: 'POST', body: JSON.stringify({ id: 'wb', name: '陆闻舟', description: '码头上的守夜人。', glyph: '舟', tone: 'teal' }) });

  browser = await chromium.launch({ executablePath: EDGE, headless: true, args: ['--disable-gpu'] });
  const context = await browser.newContext({ viewport: { width: 1600, height: 920 }, deviceScaleFactor: 1, acceptDownloads: true }); const page = await context.newPage(); page.setDefaultTimeout(12000);
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); }); page.on('pageerror', (e) => pageErrors.push(String(e.stack || e)));
  const goTab = async (id) => { await page.click(`.ws-tab[data-id="${id}"]`); await page.waitForFunction((v) => window.__itavern.app.view === v, id, { timeout: 5000 }); };
  const ws = () => page.evaluate(() => { const s = window.__itavern.worldStage; return { activeId: s.activeId, status: s.runtime.status, tick: s.runtime.tick, beatCount: s.runtime.beatCount, clock: s.runtime.clockLabel, engine: s.runtime.engine, events: s.events.map((e) => ({ seq: e.seq, type: e.type, actorId: e.actorId, text: e.payload?.text || '', facts: e.payload?.facts || [], fallback: !!e.payload?.fallback })), draft: s.draft ? { text: s.draft.text } : null, calls: s.calls.map((c) => ({ role: c.role, actorId: c.actorId, status: c.status, configVersion: c.configVersion })), memory: s.memory, costs: s.costs, replay: { ...s.replay }, sessions: s.sessions.map((x) => ({ id: x.id, title: x.title, engine: x.engine })), connection: s.connection, world: s.world, detail: s.detail ? { id: s.detail.id, config: s.detail.config } : null }; });
  const waitStore = (fn, label, timeout = 15000, arg = null) => page.waitForFunction(fn, arg, { timeout, polling: 60 });
  await page.goto(base, { waitUntil: 'domcontentloaded' }); await page.waitForFunction(() => window.__itavern?.app.loaded, null, { timeout: 15000 });

  await step('设置切换：启用演出并选择世界模拟引擎，原角色/旁白配置自动绑定，新资源字段保存', async () => {
    await page.locator('.topbar .icon-btn[aria-label="设置"]').click(); await page.waitForSelector('.v-settings-drawer');
    await page.locator('.settings-tab', { hasText: '剧情推进' }).click(); await page.waitForSelector('.v-stage-settings');
    await page.locator('#stage-enabled-toggle').check(); await page.waitForFunction(() => window.__itavern.settings.stage.enabled === true);
    await waitUntil(async () => (await api('/api/settings')).stage.enabled === true, 5000, 80, 'backend enabled');
    await page.locator('[data-setting="runtime-engine"]').selectOption('world');
    await page.fill('[data-setting="runtime-maxAutoBeats"]', '1'); await page.locator('[data-setting="runtime-maxAutoBeats"]').blur();
    await page.fill('[data-setting="runtime-maxCallsPerBeat"]', '4'); await page.locator('[data-setting="runtime-maxCallsPerBeat"]').blur();
    await page.fill('[data-setting="runtime-maxCharactersPerTick"]', '4'); await page.locator('[data-setting="runtime-maxCharactersPerTick"]').blur();
    assert.equal(await page.locator('[data-setting="runtime-narratorFallback"]').isChecked(), true);
    assert.ok(await page.locator('[data-setting="memory-embeddingConfigId"]').count()); assert.ok(await page.locator('[data-setting="memory-rerankConfigId"]').count());
    await page.locator('[data-setting="media-imageConfigId"]').selectOption(imgCfg.id); await page.locator('[data-setting="media-ttsConfigId"]').selectOption(ttsCfg.id); await page.locator('[data-setting="media-sttConfigId"]').selectOption(sttCfg.id);
    assert.equal(await page.locator('[data-setting="media-autoIllustrate"]').isChecked(), false); assert.equal(await page.locator('[data-setting="media-autoNarrate"]').isChecked(), false);
    await page.locator('.v-stage-settings .settings-actions .btn', { hasText: '立即保存演出设置' }).click();
    await sleep(500); const savedSettings = await api('/api/settings');
    assert.equal(savedSettings.stage.enabled, true); assert.equal(savedSettings.stage.runtime.engine, 'world'); assert.equal(savedSettings.stage.runtime.maxAutoBeats, 1); assert.equal(savedSettings.stage.runtime.maxCharactersPerTick, 4); assert.equal(savedSettings.stage.roleRoutes.character.configId, cfg.id); assert.equal(savedSettings.stage.roleRoutes.narrator.configId, cfg.id); assert.equal(savedSettings.stage.media.imageConfigId, imgCfg.id); assert.equal(savedSettings.stage.media.ttsConfigId, ttsCfg.id); assert.equal(savedSettings.stage.media.sttConfigId, sttCfg.id); assert.equal(savedSettings.stage.media.autoIllustrate, false);
    await page.locator('.v-settings-drawer .overlay-foot .btn', { hasText: '关闭' }).click(); await page.waitForFunction(() => !window.__itavern.app.settingsOpen);
    await page.screenshot({ path: path.join(shots, 'vue-world-settings.png') });
  });

  await step('世界工作台与新建向导：选择两角色创建 engine=world 场次并连上 SSE', async () => {
    await goTab('stage'); await page.waitForSelector('.v-world-stage .v-world-wizard');
    assert.ok((await page.locator('.v-world-stage').innerText()).includes('世界模拟引擎'));
    await page.fill('.v-world-wizard input[placeholder="留空自动生成"]', '旧港雨夜 · 世界首演');
    await page.locator('.v-world-chip', { hasText: '沈知微' }).click(); await page.locator('.v-world-chip', { hasText: '陆闻舟' }).click();
    await page.click('[data-world-create]'); await page.waitForSelector('.v-world-timeline-wrap'); await page.waitForSelector('.v-world-side .v-world-session.active');
    await waitStore(() => { const s = window.__itavern.worldStage; return s.activeId && s.connection === 'open' && s.events.some((e) => e.type === 'scene.open'); }, 'world session open');
    const s = await ws(); assert.equal(s.sessions[0].engine, 'world'); assert.equal(s.status, 'waiting_player'); assert.equal(s.beatCount, 0); assert.equal(s.tick, 0); assert.equal(s.clock, '第1日 20:00');
    assert.equal((await api('/api/stage/sessions')).items[0].engine, 'world'); assert.deepEqual((await api('/api/sessions')).items, []);
    assert.ok((await page.locator('.v-world-status').innerText()).includes('沈知微')); assert.ok((await page.locator('.v-world-status').innerText()).includes('陆闻舟')); assert.ok((await page.locator('.v-world-composer textarea').getAttribute('placeholder')).includes('同一刻并行生成并统一裁定'));
  });

  let firstWorld = null;
  await step('并行提议 + 流式草稿 + 正典原子拍：两角色同刻、narrative.draft 不污染正典，完成后事实/来源/用量入账', async () => {
    mode.delay = 350; mode.chunks = [...CHUNKS]; reqs.length = 0;
    await page.fill('.v-world-composer textarea', '我推门走进档案馆。'); await page.click('[data-world-send]');
    await page.waitForSelector('.v-world-draft'); await waitStore(() => { const s = window.__itavern.worldStage; return s.draft && s.draft.text.length > 0; }, 'draft streaming');
    const mid = await ws(); assert.equal(mid.draft !== null, true); assert.equal(mid.events.some((e) => e.type === 'narrative.committed'), false, 'no canonical narration while draft streams'); assert.ok((await page.locator('.v-world-draft').innerText()).includes('临时草稿'));
    await page.waitForFunction(() => document.querySelectorAll('.v-world-beat:not(.v-world-draft)').length === 1, null, { timeout: 15000 });
    await waitStore(() => window.__itavern.worldStage.runtime.status === 'waiting_player' && !window.__itavern.worldStage.draft && window.__itavern.worldStage.runtime.beatCount === 1, 'first beat settled');
    await waitStore(() => window.__itavern.worldStage.calls.length >= 3, 'first beat ledger refreshed');
    const s = await ws(); firstWorld = s.world;
    assert.equal(s.clock, mode && s.tick === 1 ? '第1日 20:10' : s.clock); assert.equal(s.tick, 1); assert.equal(s.status, 'waiting_player');
    const tickEvents = s.events.filter((e) => e.seq > 1); assert.ok(tickEvents.some((e) => e.type === 'player.action')); assert.ok(tickEvents.some((e) => e.type === 'character.acted' && e.actorId === 'player')); assert.ok(tickEvents.some((e) => e.type === 'character.acted' && e.actorId === 'wa')); assert.ok(tickEvents.some((e) => e.type === 'character.acted' && e.actorId === 'wb'));
    const narr = s.events.find((e) => e.type === 'narrative.committed'); assert.ok(narr); assert.equal(narr.text, CHUNKS.join('')); assert.ok(narr.facts.some((f) => f.includes('雨声里有暗号'))); assert.ok(narr.facts.some((f) => f.includes('拨亮铜灯'))); assert.equal(narr.fallback, false);
    const chars = reqs.filter((r) => r.role === 'character').map((r) => r.actor).sort(); assert.deepEqual(chars, ['wa', 'wb'], 'both characters reasoned in parallel'); assert.equal(reqs.filter((r) => r.role === 'narrator').length, 1);
    const reqA = reqs.find((r) => r.role === 'character' && r.actor === 'wa').payload; const reqB = reqs.find((r) => r.role === 'character' && r.actor === 'wb').payload; assert.ok(!JSON.stringify(reqA.messages).includes('拨亮铜灯'), 'A prompt must not contain B private proposal'); assert.ok(!JSON.stringify(reqB.messages).includes('雨声里有暗号'), 'B prompt must not contain A private proposal'); const reqN = reqs.find((r) => r.role === 'narrator').payload; assert.ok(reqN.messages[1].content.includes('本刻已裁定事实（唯一依据）')); assert.ok(reqN.messages[1].content.includes('拨亮铜灯'));
    const beatText = await page.locator('.v-world-beat:not(.v-world-draft) .v-world-beat-text').last().innerText(); assert.equal(beatText, CHUNKS.join('')); assert.ok((await page.locator('.v-world-beat .v-world-facts').innerText()).includes('已裁定事实'));
    assert.ok(s.calls.length >= 3, `expected >=3 calls, got ${s.calls.length}`); assert.equal(s.calls.filter((c) => c.role === 'character').length, 2); assert.equal(s.calls.filter((c) => c.role === 'narrator' && c.status === 'ok').length, 1); assert.ok(s.calls.filter((c) => c.role !== 'director').every((c) => c.configVersion && c.configVersion.length >= 16)); assert.equal(s.world.version, 2); assert.equal((await api('/api/stage/sessions')).items.find((x) => x.id === s.activeId).engine, 'world');
    await page.screenshot({ path: path.join(shots, 'vue-world-live.png') });
  });

  await step('推进一拍 / 回放：只读时间线与世界投影，不追加模型调用', async () => {
    mode.delay = 0; const before = await ws(); const callsBefore = reqs.length;
    await page.locator('.v-world-actions .btn', { hasText: '推进一拍' }).click();
    await waitStore((n) => { const s = window.__itavern.worldStage; return s.runtime.status === 'waiting_player' && s.runtime.beatCount === n + 1; }, 'advance one beat', 15000, before.beatCount);
    const after = await ws(); assert.equal(after.beatCount, before.beatCount + 1); assert.ok(after.tick > before.tick); assert.equal(after.events.filter((e) => e.type === 'narrative.committed').length, 2);
    await page.locator('.v-world-replay-toggle').click(); await waitStore(() => window.__itavern.worldStage.replay.active, 'replay active'); await sleep(150);
    const rep = await ws(); assert.equal(rep.replay.active, true); assert.equal(rep.replay.maxSeq, after.events.at(-1).seq);
    await page.locator('.v-world-replay .btn', { hasText: '上一步' }).click(); await sleep(120); const rep2 = await ws(); assert.ok(rep2.replay.cursor <= rep.replay.cursor);
    assert.equal(await page.locator('.v-world-composer [data-world-send]').isDisabled(), true, 'composer locked during replay');
    const callsDuring = reqs.length; await page.locator('.v-world-replay .btn', { hasText: '下一步' }).click(); await sleep(200); assert.equal(reqs.length, callsDuring, 'replay never calls models');
    await page.locator('.v-world-replay-toggle').click(); await waitStore(() => !window.__itavern.worldStage.replay.active, 'replay stopped'); await sleep(180);
    assert.equal((await ws()).events.filter((e) => e.type === 'narrative.committed').length, 2);
  });

  await step('记忆写入 / 确认 / 召回调试 / 撤回：UI 反映生命周期与可见检索', async () => {
    await page.locator('.v-world-tabs button', { hasText: '长期记忆与召回' }).click(); await page.waitForSelector('.v-world-memory-grid');
    const card = page.locator('.v-world-memory-grid .v-world-card').first(); await card.locator('select').first().selectOption('speculation'); await card.locator('textarea').fill('E2E_SPECULATION 钟楼地下或许藏着第二把钥匙'); await card.locator('button', { hasText: '写入并排队 Embedding' }).click();
    await waitStore(() => window.__itavern.worldStage.memory.items.some((m) => m.content.includes('E2E_SPECULATION')), 'memory added');
    let s = await ws(); let mem = s.memory.items.find((m) => m.content.includes('E2E_SPECULATION')); assert.equal(mem.memoryType, 'speculation'); assert.equal(mem.confirmed, false); assert.equal(mem.status, 'active'); assert.ok(['pending', 'skipped', 'retry', 'done'].includes(mem.embeddingStatus));
    await page.locator('.v-world-memory-item.active', { hasText: 'E2E_SPECULATION' }).locator('button', { hasText: '确认' }).click();
    await waitStore(() => { const m = window.__itavern.worldStage.memory.items.find((x) => x.content.includes('E2E_SPECULATION')); return m && m.confirmed === true && m.confidence === 1; }, 'memory confirmed');
    const qcard = page.locator('.v-world-memory-grid .v-world-card').nth(1); await qcard.locator('input').first().fill('director'); await qcard.locator('input[placeholder^="如：钟楼"]').fill('E2E_SPECULATION 钟楼 第二把钥匙'); await qcard.locator('button', { hasText: '执行召回并记录 Trace' }).click();
    await page.waitForSelector('.v-world-hit'); const q1 = await ws(); assert.ok(q1.memory.traces.length >= 1); assert.ok(q1.memory.traces[0].trace.scoring.length >= 1); assert.ok((await page.locator('.v-world-retrieve').innerText()).includes('E2E_SPECULATION'));
    await page.locator('.v-world-memory-item.active', { hasText: 'E2E_SPECULATION' }).locator('button', { hasText: '撤回' }).click();
    await waitStore(() => window.__itavern.worldStage.memory.items.find((x) => x.content.includes('E2E_SPECULATION'))?.status === 'retracted', 'memory retracted');
    await qcard.locator('button', { hasText: '执行召回并记录 Trace' }).click(); await sleep(300); const q2 = await ws(); assert.equal(q2.memory.items.find((x) => x.content.includes('E2E_SPECULATION')).status, 'retracted'); assert.ok(!q2.memory.traces[0].trace.scoring.some((x) => q2.memory.items.some((m) => m.id === x.memoryId && m.content.includes('E2E_SPECULATION'))), 'retracted memory never appears in scoring');
    await page.screenshot({ path: path.join(shots, 'vue-world-memory.png') });
  });

  await step('调用账本与用量成本面板：角色/模型/tokens/延迟/配置版本指纹可见', async () => {
    await page.locator('.v-world-tabs button', { hasText: '调用账本与用量成本' }).click(); await page.waitForSelector('.v-world-cost-grid');
    const s = await ws(); assert.ok(s.costs.totals.calls >= 6, `expected >=6 calls, got ${s.costs.totals.calls}`); assert.ok(s.costs.totals.totalTokens > 0); assert.equal(s.costs.pricing.included, false); assert.ok(Object.keys(s.costs.byRole).includes('character') && Object.keys(s.costs.byRole).includes('narrator'));
    const ledger = await page.locator('.v-world-table').innerText(); assert.ok(ledger.includes('narrator')); assert.ok(ledger.includes('world-char')); assert.ok((await page.locator('.v-world-table .v-world-tr').count()) >= 7);
    await page.screenshot({ path: path.join(shots, 'vue-world-ledger.png') });
  });

  await step('媒体工作台真实操作：图像缓存命中、TTS 播放元数据、TTS→STT 转写、直接音频转写、失败重试恢复与账本', async () => {
    await page.locator('.v-world-tabs button', { hasText: '媒体生成' }).click(); await page.waitForSelector('.v-world-media-panel');
    const panelText = await page.locator('.v-world-media-panel').innerText(); assert.ok(panelText.includes('图像生成') && panelText.includes('语音合成') && panelText.includes('玩家录音转写')); assert.equal((await page.evaluate(() => window.__itavern.worldStage.media.items.length)), 0); assert.ok((await page.locator('.v-world-media-panel').innerText()).includes('暂无媒体资产'));
    // 1) Image via UI → async SSE update → real decoded <img>, metadata/provenance visible.
    const imgPrompt = '浏览器E2E：雨夜旧港档案馆，铜灯暖光，窗棂雨痕'; await page.fill('[data-media="image-prompt"]', imgPrompt); const calls0 = mediaReqs.length; await page.click('[data-media="image-submit"]');
    await waitStore((p) => window.__itavern.worldStage.media.items.some((x) => x.kind === 'image' && x.prompt === p && x.status === 'ready'), 'image asset ready', 15000, imgPrompt); await page.waitForSelector('.v-world-media-item[data-media-kind="image"][data-media-status="ready"] img');
    await page.waitForFunction(() => { const s = window.__itavern.worldStage; const a = s.media.items.find((x) => x.kind === 'image' && x.status === 'ready'); const el = a && document.querySelector(`.v-world-media-item[data-media-id="${a.id}"] img`); return !!el && el.complete && el.naturalWidth >= 1 && el.naturalHeight >= 1; }, null, { timeout: 8000 });
    const imgInfo = await page.evaluate(() => { const s = window.__itavern.worldStage; const a = s.media.items.find((x) => x.kind === 'image' && x.status === 'ready'); const el = document.querySelector(`.v-world-media-item[data-media-id="${a.id}"] img`); return { id: a.id, mime: a.mime, format: a.format, bytes: a.bytes, model: a.model, configId: a.configId, configVersion: a.configVersion, hasData: a.hasData, cached: a.cached, src: el?.getAttribute('src'), complete: el?.complete, naturalWidth: el?.naturalWidth, naturalHeight: el?.naturalHeight, text: document.querySelector(`.v-world-media-item[data-media-id="${a.id}"]`)?.innerText }; }); assert.ok(imgInfo.hasData && imgInfo.bytes > 20); assert.equal(imgInfo.mime, 'image/png'); assert.equal(imgInfo.model, 'mock-image-browser'); assert.equal(imgInfo.configId, imgCfg.id); assert.ok(imgInfo.configVersion.length >= 16); assert.ok(imgInfo.complete && imgInfo.naturalWidth >= 1 && imgInfo.naturalHeight >= 1, 'browser decoded cached PNG: ' + JSON.stringify(imgInfo)); assert.equal(imgInfo.src, `/api/stage/sessions/${await page.evaluate(() => window.__itavern.worldStage.activeId)}/media/${imgInfo.id}/content`); assert.ok(imgInfo.text.includes('mock-image-browser') && imgInfo.text.includes('png'), 'media card metadata missing: ' + JSON.stringify(imgInfo));
    // 2) Cache hit through UI: identical prompt returns existing asset, no new upstream request / no new row.
    const countImg = (await ws()).media ? 0 : 0; const mediaBefore = await page.evaluate(() => window.__itavern.worldStage.media.items.length); await page.click('[data-media="image-submit"]'); await sleep(350); const afterCache = await page.evaluate(() => ({ n: window.__itavern.worldStage.media.items.length, reqs: 0 })); assert.equal(afterCache.n, mediaBefore, 'cached image reuses existing asset'); assert.equal(mediaReqs.length, calls0 + 1, 'cache hit makes no new upstream image call');
    // 3) TTS via UI → WAV asset with <audio> decodable metadata.
    await page.locator('.v-world-media-panel select').selectOption('wa'); await page.fill('[data-media="tts-text"]', '浏览器E2E旁白：雨停之前不要打开那封信。'); await page.click('[data-media="tts-submit"]');
    const ttsId = await page.waitForFunction(() => window.__itavern.worldStage.media.items.find((x) => x.kind === 'tts' && x.status === 'ready' && x.mime === 'audio/wav')?.id || false, null, { timeout: 15000 }).then((h) => h.jsonValue());
    const audioState = await page.waitForSelector(`.v-world-media-item[data-media-id="${ttsId}"] audio`).then((el) => el.evaluate((a) => new Promise((resolve) => { const done = () => resolve({ readyState: a.readyState, duration: a.duration, error: a.error?.code || null, src: a.getAttribute('src'), controls: a.controls }); if (a.readyState >= 1) return done(); a.addEventListener('loadedmetadata', done, { once: true }); a.addEventListener('error', done, { once: true }); setTimeout(done, 4000); })));
    assert.ok(audioState.readyState >= 1 && audioState.error === null, 'browser decoded WAV metadata: ' + JSON.stringify(audioState)); assert.ok(Number.isFinite(audioState.duration) && audioState.duration > 0.1, 'audio duration: ' + audioState.duration); assert.equal(audioState.controls, true); assert.ok(audioState.src.endsWith(`/media/${ttsId}/content`)); const ttsMeta = await page.evaluate((id) => { const a = window.__itavern.worldStage.media.items.find((x) => x.id === id); return { format: a.format, bytes: a.bytes, model: a.model, voice: a.params.voice, inputText: a.inputText, actorId: a.actorId }; }, ttsId); assert.deepEqual({ format: ttsMeta.format, model: ttsMeta.model, bytes: ttsMeta.bytes }, { format: 'wav', model: 'mock-tts-browser', bytes: TTS_WAV.length }, 'preset-level voice is resolved by backend runtime; asset records model/format/bytes and actor mapping'); assert.ok(ttsMeta.inputText.includes('浏览器E2E旁白')); assert.equal(ttsMeta.actorId, 'wa');
    // 4) TTS asset → one-click STT via UI, transcription + segments/source shown.
    await page.locator(`.v-world-media-item[data-media-id="${ttsId}"] button`, { hasText: '转写为文字' }).click();
    const sttId = await page.waitForFunction((tid) => window.__itavern.worldStage.media.items.find((x) => x.kind === 'stt' && x.status === 'ready' && x.inputAssetId === tid)?.id || false, ttsId, { timeout: 15000 }).then((h) => h.jsonValue());
    const sttCard = await page.locator(`.v-world-media-item[data-media-id="${sttId}"]`).innerText(); assert.ok(sttCard.includes('浏览器端到端转写：雨声里有暗号。')); assert.ok(sttCard.includes(`来源音频资产 ${ttsId}`)); assert.ok(sttCard.includes('1 个时间段')); assert.ok(sttCard.includes('text/plain')); const sttMeta = await page.evaluate((id) => { const a = window.__itavern.worldStage.media.items.find((x) => x.id === id); return { model: a.model, format: a.format, segments: a.segments }; }, sttId); assert.equal(sttMeta.model, 'mock-stt-browser'); assert.equal(sttMeta.segments[0].end, 0.42);
    // 5) Direct uploaded audio Base64 → STT through UI (no inputAssetId).
    const directB64 = 'data:audio/wav;base64,' + DIRECT_MIC.toString('base64'); await page.locator('.v-world-media-grid .v-world-card, .v-world-memory-grid .v-world-card').nth(2).locator('textarea').fill(directB64); await page.locator('.v-world-memory-grid .v-world-card').nth(2).locator('button', { hasText: '异步转写为文字' }).click();
    await waitStore(() => window.__itavern.worldStage.media.items.some((x) => x.kind === 'stt' && x.status === 'ready' && !x.inputAssetId && x.transcription.includes('玩家语音')), 'direct STT ready'); const direct = await page.evaluate(() => { const a = window.__itavern.worldStage.media.items.find((x) => x.kind === 'stt' && !x.inputAssetId && x.status === 'ready'); return { id: a.id, mime: a.inputMime, trans: a.transcription, text: document.querySelector(`.v-world-media-item[data-media-id="${a.id}"]`)?.innerText }; }); assert.equal(direct.mime, 'audio/wav'); assert.ok(direct.trans.includes('浏览器直接上传的玩家语音')); assert.ok(direct.text.includes('直接上传'));
    // 6) Failure via real UI → automatic retries exhausted → failed card/error, then manual retry clears error and decodes image.
    mode.failImage = true; const failPrompt = '浏览器E2E：失败后手动重试的插画'; await page.fill('[data-media="image-prompt"]', failPrompt); await page.click('[data-media="image-submit"]');
    const failedId = await page.waitForFunction((p) => window.__itavern.worldStage.media.items.find((x) => x.kind === 'image' && x.prompt === p && x.status === 'failed')?.id || false, failPrompt, { timeout: 15000 }).then((h) => h.jsonValue());
    const failed = await page.evaluate((id) => { const a = window.__itavern.worldStage.media.items.find((x) => x.id === id); return { status: a.status, attempts: a.attempts, maxAttempts: a.maxAttempts, error: a.error, hasData: a.hasData, text: document.querySelector(`.v-world-media-item[data-media-id="${id}"]`)?.innerText }; }, failedId); assert.equal(failed.attempts, 2); assert.ok(failed.error.includes('503')); assert.equal(failed.hasData, false); assert.ok(failed.text.includes('failed') && failed.text.includes('重试') && failed.text.includes('2/2'));
    mode.failImage = false; await page.locator(`.v-world-media-item[data-media-id="${failedId}"] button`, { hasText: '重试' }).click(); await waitStore((id) => { const a = window.__itavern.worldStage.media.items.find((x) => x.id === id); return a && a.status === 'ready' && a.hasData && a.error === ''; }, 'manual retry succeeded', 15000, failedId); await page.waitForSelector(`.v-world-media-item[data-media-id="${failedId}"] img`); await page.waitForFunction((id) => { const img = document.querySelector(`.v-world-media-item[data-media-id="${id}"] img`); return img && img.complete && img.naturalWidth >= 1; }, failedId, { timeout: 8000 }); const recovered = await page.evaluate((id) => { const a = window.__itavern.worldStage.media.items.find((x) => x.id === id); const img = document.querySelector(`.v-world-media-item[data-media-id="${id}"] img`); return { attempts: a.attempts, naturalWidth: img?.naturalWidth, error: a.error }; }, failedId); assert.equal(recovered.attempts, 1); assert.ok(recovered.naturalWidth >= 1); assert.equal(recovered.error, '');
    // 7) Cost ledger reflects media calls (image ok/error, tts, stt) with provenance, and panel shows them.
    const costs = await page.evaluate(async () => { await window.__itavern.worldStage.refreshCosts(); return window.__itavern.worldStage.costs; }); assert.equal(costs.byRole.image.calls, 4, 'success(1) + cached(no call) + failed attempts(2) + retry success(1) = 4 actual image calls'); assert.equal(costs.byRole.tts.calls, 1); assert.equal(costs.byRole.stt.calls, 2); assert.equal(costs.byRole.image.error, 2); assert.ok(costs.totals.totalTokens >= 16 * 3); await page.locator('.v-world-tabs button', { hasText: '调用账本与用量成本' }).click(); await page.waitForSelector('.v-world-cost-grid'); await page.waitForFunction(() => ['image', 'tts', 'stt'].every((r) => window.__itavern.worldStage.calls.some((c) => c.role === r)), null, { timeout: 8000 }); const ledger = await page.locator('.v-world-table').innerText(); assert.ok(ledger.includes('image') && ledger.includes('tts') && ledger.includes('stt')); await page.locator('.v-world-tabs button', { hasText: '媒体生成' }).click(); await page.waitForSelector('.v-world-media-panel'); await page.screenshot({ path: path.join(shots, 'vue-world-media.png') });
  });

  let forkedId = '';
  await step('从此处分支 + 归档导出/导入：独立新场次、源不变、归档不含密钥', async () => {
    await page.locator('.v-world-tabs button', { hasText: '演出时间线' }).click(); const before = await ws(); const srcId = before.activeId; const srcHead = before.events.at(-1).seq;
    await page.locator('.v-world-actions .btn', { hasText: '从此处分支' }).click();
    await waitUntil(async () => (await ws()).activeId !== srcId, 8000, 80, 'fork session selected'); await sleep(200); await page.waitForSelector('.v-world-timeline-wrap');
    const fork = await ws(); forkedId = fork.activeId; assert.notEqual(forkedId, srcId); assert.equal(fork.events.length, srcHead); assert.equal(fork.beatCount, 0); assert.equal(fork.status, 'waiting_player'); const srcNow = await api(`/api/stage/sessions/${srcId}`); assert.equal(srcNow.headSeq, srcHead); assert.ok(fork.sessions.length >= 2);
    const bundle = await page.evaluate(() => window.__itavern.worldStage.exportArchive()); const raw = JSON.stringify(bundle); assert.equal(bundle.schema, 'itavern.stage.archive.v1'); assert.ok(bundle.checksum && bundle.checksum.length === 64); assert.ok(!raw.includes('sk-world-e2e-secret')); assert.ok(bundle.events.length === srcHead); assert.ok(bundle.memories.length > 0 && bundle.memories.every((m) => m.status !== 'retracted')); assert.ok(!raw.includes('apiKey'));
    const imported = await page.evaluate(async (b) => await window.__itavern.worldStage.importArchive(b, '浏览器导入副本'), bundle); await sleep(200); await page.waitForSelector('.v-world-timeline-wrap'); const imp = await ws(); assert.notEqual(imp.activeId, srcId); assert.notEqual(imp.activeId, forkedId); assert.equal(imp.sessions.length, fork.sessions.length + 1); assert.ok(imp.detail.config.importedFrom); assert.equal(imp.events.length, srcHead); assert.ok((await page.locator('.v-world-side').innerText()).includes('浏览器导入副本'));
  });

  await step('响应式：1600 / 1366 / 390 无横向溢出，世界工作台与输入区可用', async () => {
    for (const [w, h, name] of [[1600, 920, '1600'], [1366, 768, '1366'], [390, 844, '390']]) {
      await page.setViewportSize({ width: w, height: h }); await sleep(150);
      const overflow = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth })); assert.ok(overflow.sw <= overflow.iw + 2, `horizontal overflow at ${w}: ${JSON.stringify(overflow)}`);
      assert.ok(await page.locator('.v-world-stage').isVisible()); assert.ok(await page.locator('.v-world-composer textarea').count());
      await page.screenshot({ path: path.join(shots, `vue-world-${name}.png`) });
    }
  });

  await step('运行时健康：无未捕获页面异常，世界会话与经典会话仍隔离', async () => {
    assert.deepEqual(pageErrors, []); assert.ok(consoleErrors.filter((e) => !e.includes('favicon')).length === 0, consoleErrors.join('\n'));
    assert.deepEqual((await api('/api/sessions')).items, []); const items = (await api('/api/stage/sessions')).items; assert.ok(items.length >= 3 && items.every((x) => x.engine === 'world'));
  });
}

try { await main(); } catch (err) { failures.push('fatal: ' + (err?.stack || err)); console.error(err); } finally {
  try { await browser?.close(); } catch {}
  try { backend?.kill(); } catch {}
  try { upstream?.close(); } catch {}
  if (fs.existsSync(tempDir)) { try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {} }
}
const passed = results.filter((r) => r.ok).length;
console.log(`\n--- World Show browser E2E: ${passed}/${results.length} steps passed ---`);
if (failures.length) { console.log('FAILURES:\n' + failures.join('\n')); process.exit(1); }
console.log('ALL WORLD BROWSER STEPS PASSED');
