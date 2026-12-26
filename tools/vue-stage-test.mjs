#!/usr/bin/env node
/**
 * Browser E2E for Stage mode (phase 1): settings toggle → role routing → create performance → live streaming draft →
 * canonical beats → pause/resume/interject/skip/replay → settings-off pause → reload persistence → mobile layout.
 * Fresh temp SQLite, built dist, real Python backend + mock OpenAI-compatible upstream.
 * Run: node tools/vue-stage-test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EDGE = [process.env.BROWSER_PATH, 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].filter(Boolean).find((p) => fs.existsSync(p));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = []; const failures = [];
let backend = null; let upstream = null; let browser = null; let base = ''; let port = 0; let backendOut = ''; let backendErr = '';
const pageErrors = []; const consoleErrors = [];

const FREE_TEXT = '我把湿透的雨伞收在门边。';
const NORMAL_CHUNKS = ['她把铜灯拨亮了一格，', '昏黄的光落在信封上，', '雨声在窗外一阵紧过一阵，', '「雨停之前，」她低声说，', '「你最好别打开那封信。」'];
const SLOW_CHUNKS = ['她把铜灯拨亮了一格，', '昏黄的光落在信封上，', '雨声在窗外一阵紧过一阵，', '像有人翻着旧账。', '「雨停之前，」她低声说，', '「你最好别打开那封信。」', '铜灯的火苗轻轻晃了一下，', '楼上的木地板响了一声。'];
const DEFAULT_DECISIONS = [
  { intent: 'speak', action: '把铜灯拨亮了一格', dialogue: '雨停之前，你最好别打开那封信。', emotion: 'guarded', target: '旅人', reason: '试探来意' },
  { intent: 'act', action: '从柜台下抽出值更簿，翻到今晚那一页', dialogue: '', emotion: 'tense', target: '值更簿', reason: '核对潮汐' },
  { intent: 'observe', action: '垂眼看着信封上的邮戳', dialogue: '', emotion: 'calm', target: '', reason: '等待旅人决定' },
];
const mode = { decisions: [], defaultIndex: 0, chunks: [...NORMAL_CHUNKS], delay: 40, narratorError: false };
const upstreamRequests = [];
function resetUpstream() { mode.decisions = []; mode.defaultIndex = 0; mode.chunks = [...NORMAL_CHUNKS]; mode.delay = 40; mode.narratorError = false; upstreamRequests.length = 0; }
function roleOf(payload) { const c = payload?.messages?.[0]?.content || ''; for (const role of ['character', 'narrator', 'director', 'world']) if (c.includes(`[ITAVERN_STAGE_ROLE=${role}]`)) return role; return 'unknown'; }

async function step(name, fn) {
  const t0 = Date.now();
  try { await fn(); results.push({ name, ok: true }); console.log(`  ✓ ${name} (${Date.now() - t0}ms)`); }
  catch (err) { results.push({ name, ok: false }); failures.push(name + ': ' + (err && err.message || err)); console.log(`  ✗ ${name} (${Date.now() - t0}ms)\n    ${String(err && err.stack || err).split('\n').slice(0, 7).join('\n    ')}`); }
}
async function waitUntil(fn, timeout = 10000, interval = 50, label = 'condition') {
  const end = Date.now() + timeout; let last;
  while (Date.now() < end) { try { last = await fn(); if (last) return last; } catch (e) { last = e; } await sleep(interval); }
  throw new Error(`Timeout waiting for ${label} (last=${last && last.message || JSON.stringify(last)})`);
}
function freePort() { return new Promise((resolve, reject) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port: p } = s.address(); s.close(() => resolve(p)); }); s.on('error', reject); }); }
async function api(pathname, opts = {}) {
  const res = await fetch(base.replace(/\/$/, '') + pathname, { ...opts, headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) } });
  const text = await res.text(); let data; try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
  if (!res.ok) throw new Error(`API ${pathname} → HTTP ${res.status}: ${text.slice(0, 240)}`); return data;
}

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lin-tavern-vue-stage-'));
const dataDir = path.join(tempDir, 'data');
const shots = path.join(ROOT, 'screenshots'); fs.mkdirSync(shots, { recursive: true });

async function main() {
  console.log('\nITavern Stage mode browser E2E (phase 1)');
  if (!EDGE) throw new Error('No Edge/Chromium executable; set BROWSER_PATH');
  upstream = http.createServer((req, res) => {
    const chunks = []; req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      if (req.method === 'GET' && (req.url || '').endsWith('/models')) { const body = JSON.stringify({ data: [{ id: 'stage-char' }, { id: 'stage-narr' }] }); res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }); res.end(body); return; }
      if (req.method === 'POST' && (req.url || '').endsWith('/chat/completions')) {
        let payload = {}; try { payload = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { /* ignore */ }
        const role = roleOf(payload); upstreamRequests.push({ role, payload, at: Date.now() });
        if (role === 'character') {
          const content = mode.decisions.length ? mode.decisions.shift() : JSON.stringify(DEFAULT_DECISIONS[mode.defaultIndex++ % DEFAULT_DECISIONS.length]);
          const body = JSON.stringify({ choices: [{ message: { role: 'assistant', content } }], usage: { prompt_tokens: 30, completion_tokens: 10, total_tokens: 40 } });
          res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }); res.end(body); return;
        }
        if (role === 'narrator') {
          if (mode.narratorError) { res.writeHead(500, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'mock narrator down' } })); return; }
          const delay = mode.delay; const pieces = mode.chunks.slice();
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'close' });
          try {
            for (const piece of pieces) {
              if (res.destroyed || res.writableEnded) return;
              res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: piece } }] }) + '\n\n');
              if (delay) await sleep(delay);
            }
            if (res.destroyed || res.writableEnded) return;
            res.write('data: ' + JSON.stringify({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150, prompt_tokens_details: { cached_tokens: 12 } } }) + '\n\n');
            res.write('data: [DONE]\n\n');
          } catch { /* client aborted */ }
          try { res.end(); } catch { /* ignore */ }
          return;
        }
        res.writeHead(400, { 'Content-Type': 'application/json' }); res.end('{"error":"unknown role"}'); return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' }); res.end('{"error":"not found"}');
    });
  });
  const uport = await new Promise((resolve) => upstream.listen(0, '127.0.0.1', () => resolve(upstream.address().port)));
  port = await freePort(); base = `http://127.0.0.1:${port}/`;
  backend = spawn(process.env.PYTHON || 'python', ['-m', 'backend.main', '--host', '127.0.0.1', '--port', String(port), '--data-dir', dataDir, '--site-dir', path.join(ROOT, 'dist')], { cwd: ROOT, env: { ...process.env, LIN_TAVERN_DATA_DIR: dataDir, LIN_TAVERN_AUTH_REQUIRED: '0', PYTHONIOENCODING: 'utf-8' }, stdio: ['ignore', 'pipe', 'pipe'] });
  backend.stdout.on('data', (d) => { backendOut += d.toString(); }); backend.stderr.on('data', (d) => { backendErr += d.toString(); });
  await waitUntil(async () => { const r = await fetch(base + 'api/health'); return r.ok && await r.json(); }, 15000, 100, 'backend health');

  const provider = await api('/api/providers', { method: 'POST', body: JSON.stringify({ name: '演出模拟上游', template: 'openai-compatible', baseUrl: `http://127.0.0.1:${uport}/v1`, apiKey: 'sk-stage-e2e', model: 'stage-char', timeout: 20, proxy: '' }) });
  const providerNarr = await api('/api/providers', { method: 'POST', body: JSON.stringify({ name: '旁白模拟上游', template: 'openai-compatible', baseUrl: `http://127.0.0.1:${uport}/v1`, apiKey: 'sk-stage-e2e-narr', model: 'stage-narr', timeout: 30, proxy: '' }) });
  await api(`/api/providers/${provider.id}/activate`, { method: 'POST', body: JSON.stringify({ connected: true }) });
  const presetChar = await api('/api/presets', { method: 'POST', body: JSON.stringify({ name: '首演预设', mode: 'Chat Completion', isDefault: true, params: { temperature: 0.65, top_p: 0.9, max_tokens: 600, frequency_penalty: 0.1, presence_penalty: 0.2, stream: true }, prompts: [{ identifier: 'main', name: '主提示词', role: 'system', enabled: true, position: '相对', content: '你是 {{char}}，叙述克制。' }] }) });
  const presetNarr = await api('/api/presets', { method: 'POST', body: JSON.stringify({ name: '旁白预设', mode: 'Chat Completion', params: { temperature: 0.8, top_p: 0.95, max_tokens: 480, presence_penalty: 0.3, stream: true }, prompts: [] }) });
  await api(`/api/presets/${presetChar.id}/default`, { method: 'POST', body: '{}' });
  const configChar = await api('/api/configs', { method: 'POST', body: JSON.stringify({ name: '首演角色配置', modelId: provider.id, presetId: presetChar.id }) });
  const configNarr = await api('/api/configs', { method: 'POST', body: JSON.stringify({ name: '旁白专用配置', modelId: providerNarr.id, presetId: presetNarr.id }) });
  await api(`/api/configs/${configChar.id}/activate`, { method: 'POST', body: JSON.stringify({ connected: true }) });
  const char1 = await api('/api/characters', { method: 'POST', body: JSON.stringify({ id: 'stage-e2e-char1', name: '沈知微', description: '旧港档案馆的夜班管理员。', personality: '冷静克制，习惯先核对值更簿。', scenario: '雨夜，档案馆只亮着柜台的一盏铜灯。', systemPrompt: '你是沈知微，叙述克制。', postHistoryInstructions: '结尾只留一个悬而未决的小问题。', mesExample: '<START>\n{{user}}: 钟声为什么停了？\n{{char}}: 十一点整，三分钟。', firstMes: '雨下大了，你来得正好。', alternateGreetings: ['备选开场白：码头已经封了。'], creatorNotes: '作者备注不应出现在默认抓取中。', glyph: '微', tone: 'plum', tags: ['旧港'] }) });
  const char2 = await api('/api/characters', { method: 'POST', body: JSON.stringify({ id: 'stage-e2e-char2', name: '陆闻舟', description: '码头上的守夜人。', personality: '多疑但守诺。', scenario: '潮汐塔钟楼。', systemPrompt: '你是陆闻舟。', glyph: '舟', tone: 'teal' }) });
  await api('/api/books', { method: 'POST', body: JSON.stringify({ name: '旧港值更簿', scopeKey: 'character', linkedCharId: char1.id, entries: [{ title: '潮汐塔钟楼', enabled: true, strategy: '常驻', keywords: ['钟楼'], content: '潮汐塔钟楼的钟声每晚十一点整会停三分钟。', position: '角色定义前', order: 10 }, { title: '被禁用的秘密', enabled: false, content: '这段设定绝不能进入演出上下文。', order: 20 }] }) });
  await api('/api/books', { method: 'POST', body: JSON.stringify({ name: '沈知微 · 内嵌世界书', scopeKey: 'character', linkedCharId: char1.id, entries: [{ title: '馆规常驻', enabled: true, strategy: '常驻', content: '档案馆的铜灯在午夜前不会熄灭。', position: '角色定义前', order: 10 }, { title: '黄铜钥匙', enabled: true, strategy: '关键词', keywords: ['铜钥匙', '地下室'], content: '黄铜钥匙能打开地下二层阅览室。', position: '角色定义后', order: 20 }, { title: '不会命中的密码', enabled: true, strategy: '关键词', keywords: ['银河飞船'], content: '这段未命中设定不应进入演出提示词。', order: 30 }] }) });

  browser = await chromium.launch({ executablePath: EDGE, headless: true, args: ['--disable-gpu'] });
  const context = await browser.newContext({ viewport: { width: 1600, height: 920 }, deviceScaleFactor: 1 });
  const page = await context.newPage(); page.setDefaultTimeout(12000);
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  page.on('pageerror', (e) => pageErrors.push(String(e.stack || e)));
  const goTab = async (id) => { await page.click(`.ws-tab[data-id="${id}"]`); await page.waitForFunction((v) => window.__itavern.app.view === v, id, { timeout: 5000 }); };
  const stageState = () => page.evaluate(() => { const st = window.__itavern.stage; return { status: st.runtime.status, tick: st.runtime.tick, headSeq: st.runtime.headSeq, beatCount: st.runtime.beatCount, autoBeats: st.runtime.autoBeats, usage: { ...st.usage }, events: st.events.map((e) => ({ seq: e.seq, type: e.type, actorId: e.payload?.actorId || e.actorId, beatId: e.payload?.beatId || null, text: e.payload?.text || e.payload?.content || '', interject: !!e.payload?.interject, reason: e.payload?.reason || '', by: e.payload?.by || '', actorName: e.payload?.actorName || '' })), draft: st.draft ? { beatId: st.draft.beatId, text: st.draft.text, len: st.draft.text.length } : null, calls: st.calls.map((c) => ({ role: c.role, status: c.status, model: c.model, totalTokens: c.totalTokens, promptTokens: c.promptTokens, completionTokens: c.completionTokens })), sessionStatus: st.detail?.status || '', error: st.runtime.error || '', replay: { ...st.replay }, activeId: st.activeId, connection: st.connection }; });
  await page.goto(base, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__itavern && window.__itavern.app.loaded, null, { timeout: 15000 });

  await step('阶段 0：默认关闭演出模式，顶栏无「演出」，经典工作区不受影响', async () => {
    assert.equal(await page.evaluate(() => window.__itavern.settings.stage.enabled), false);
    assert.equal(await page.locator('.ws-tab[data-id="stage"]').count(), 0);
    assert.ok(await page.locator('.ws-tab[data-id="chat"]').count());
    assert.equal(await page.locator('.v-stage-view').count(), 0);
    const rootSettings = await api('/api/settings'); assert.equal(rootSettings.stage.enabled, false); assert.equal(rootSettings.stage.runtime.maxAutoBeats, 2);
    const classic = await api('/api/sessions'); assert.deepEqual(classic.items, []);
  });

  await step('设置切换：开启演出模式、自动绑定当前对话配置；路由卡片折叠、只选择已保存配置、无覆写参数', async () => {
    await page.locator('.topbar .icon-btn[aria-label="设置"]').click();
    await page.waitForSelector('.v-settings-drawer');
    const settingsTabLabels = await page.locator('.settings-nav .settings-tab').allInnerTexts();
    assert.deepEqual(settingsTabLabels, ['剧情推进', '数据备份'], '模型、字体均已移出设置抽屉');
    assert.equal((await page.locator('.v-settings-drawer').innerText()).includes('默认采样参数'), false, '设置抽屉不再包含模型采样参数界面');
    await page.locator('.settings-tab', { hasText: '剧情推进' }).click();
    await page.waitForSelector('.v-stage-settings');
    assert.equal(await page.locator('.v-stage-settings').innerText().then((t) => t.includes('多模型剧情推进')), true);
    assert.equal(await page.locator('#stage-enabled-toggle').isChecked(), false);
    assert.equal(await page.locator('.ws-tab[data-id="stage"]').count(), 0, 'tab should not appear before enabling');
    // all four role cards are collapsed native <details>; no legacy override controls exist anywhere
    const detailsState = await page.locator('.v-stage-role-card').evaluateAll((els) => els.map((el) => ({ role: el.dataset.role, open: el.open })));
    assert.equal(detailsState.length, 4); assert.ok(detailsState.every((d) => d.open === false), 'stage role cards default collapsed');
    for (const gone of ['route-model-character', 'route-temperature-character', 'route-maxTokens-character', 'route-timeout-character', 'route-model-narrator', 'route-temperature-narrator']) {
      assert.equal(await page.locator(`[data-setting="${gone}"]`).count(), 0, `legacy override input ${gone} must be gone`);
    }
    await page.locator('#stage-enabled-toggle').check();
    await page.waitForFunction(() => window.__itavern.settings.stage.enabled === true);
    await page.waitForSelector('.ws-tab[data-id="stage"]');
    await waitUntil(async () => (await api('/api/settings')).stage.enabled === true, 5000, 80, 'backend stage enabled');
    // This suite covers the explicit legacy compatibility engine; the product default is now the card theater.
    await page.locator('[data-setting="runtime-engine"]').selectOption('legacy');
    await page.locator('.v-stage-settings .settings-actions .btn', { hasText: '立即保存演出设置' }).click();
    await waitUntil(async () => (await api('/api/settings')).stage.runtime.engine === 'legacy', 5000, 80, 'legacy compatibility engine selected');
    const bound = await page.evaluate(() => Object.fromEntries(Object.entries(window.__itavern.settings.stage.roleRoutes).map(([k, v]) => [k, { configId: v.configId, keys: Object.keys(v) }])));
    for (const role of ['director', 'world', 'character', 'narrator']) {
      assert.equal(bound[role].configId, configChar.id, 'unbound roles auto-bind to the active chat configuration on first enable');
      assert.deepEqual(bound[role].keys, ['configId'], 'stage routes only carry a config reference');
    }
    assert.ok((await page.locator('.v-stage-role-card[data-role="character"] .v-stage-role-summary').innerText()).includes('首演角色配置'));
    assert.ok((await page.locator('.v-stage-role-card[data-role="character"] .v-stage-role-summary').innerText()).includes('stage-char'));
    // expand only the narrator card and rebind it to the alternate saved configuration
    await page.locator('.v-stage-role-card[data-role="narrator"] summary').click();
    assert.equal(await page.locator('.v-stage-role-card[data-role="narrator"]').evaluate((el) => el.open), true);
    for (const gone of ['route-provider-narrator', 'route-preset-narrator', 'route-model-narrator', 'route-temperature-narrator']) assert.equal(await page.locator(`[data-setting="${gone}"]`).count(), 0, 'old provider+preset route controls removed');
    await page.locator('[data-setting="route-config-narrator"]').selectOption(configNarr.id);
    await page.fill('[data-setting="runtime-maxAutoBeats"]', '2'); await page.locator('[data-setting="runtime-maxAutoBeats"]').blur();
    await page.locator('.v-stage-settings .settings-actions .btn', { hasText: '立即保存演出设置' }).click();
    await waitUntil(async () => { const s = await api('/api/settings'); return s.stage.enabled && s.stage.roleRoutes.character.configId === configChar.id && s.stage.roleRoutes.narrator.configId === configNarr.id && s.stage.runtime.maxAutoBeats === 2; }, 5000, 80, 'stage settings persisted');
    const savedRoutes = (await api('/api/settings')).stage.roleRoutes;
    for (const role of ['director', 'world', 'character', 'narrator']) assert.deepEqual(Object.keys(savedRoutes[role]).sort(), ['configId'], `route ${role} must only reference a saved config`);
    assert.equal(savedRoutes.director.configId, configChar.id); assert.equal(savedRoutes.world.configId, configChar.id); assert.equal(savedRoutes.character.configId, configChar.id); assert.equal(savedRoutes.narrator.configId, configNarr.id);
    // performance extraction defaults are editable and persisted through the same settings page
    assert.equal(await page.locator('[data-setting="field-creatorNotes"]').isChecked(), false);
    assert.equal(await page.locator('[data-setting="field-alternateGreetings"]').isChecked(), false);
    assert.equal(await page.locator('[data-setting="lore-embeddedWorldbook"]').isChecked(), true);
    assert.equal(await page.locator('[data-setting="lore-triggerMode"]').inputValue(), 'triggered');
    await page.screenshot({ path: path.join(shots, 'vue-stage-settings.png') });
    await page.locator('.v-settings-drawer .overlay-foot .btn', { hasText: '关闭' }).click();
    await page.waitForFunction(() => !window.__itavern.app.settingsOpen);
    assert.ok(await page.locator('.ws-tab[data-id="stage"]').count());
    // classic chat remains completely untouched: no classic session was created by enabling stage
    assert.deepEqual((await api('/api/sessions')).items, []);
  });

  await step('演出工作区空态：落地页说明与角色路由就绪，不显示任何经典消息', async () => {
    await goTab('stage');
    await page.waitForSelector('.v-stage-view');
    await page.waitForSelector('.v-stage-landing');
    const landing = await page.locator('.v-stage-landing').innerText();
    assert.ok(landing.includes('单窗口实时演出')); assert.ok(!landing.includes('还差一步'));
    assert.equal(await page.locator('.v-stage-landing-art, .v-stage-landing-glyph, [data-action="stage-first"]').count(), 0, 'landing art and first-show CTA removed from the hero');
    assert.equal(landing.includes('新建第一场演出'), false);
    assert.ok((await page.locator('.v-stage-sidebar').innerText()).includes('还没有演出场次'));
    assert.equal(await page.locator('.v-stage-window').count(), 0);
    assert.equal(await page.locator('.v-chat-layout').count(), 0);
  });

  await step('新建演出：选择两名角色与世界书快照，创建后写入 scene.open 并连上 SSE', async () => {
    await page.click('.v-stage-sidebar [data-action="new-stage"]');
    await page.waitForSelector('.v-stage-create-dialog');
    const options = page.locator('.v-stage-cast-option'); assert.equal(await options.count(), 2);
    assert.ok((await page.locator('.v-stage-create-dialog').innerText()).includes('角色路由快照'));
    await page.locator(`.v-stage-cast-option[data-character-id="${char1.id}"]`).click();
    await page.locator(`.v-stage-cast-option[data-character-id="${char2.id}"]`).click();
    await page.fill('.v-stage-create-dialog input[name="title"]', '旧港雨夜 · 首演');
    await page.fill('.v-stage-create-dialog input[name="location"]', '旧港档案馆 · 柜台前');
    await page.fill('.v-stage-create-dialog input[name="timeLabel"]', '夜 · 十一点');
    await page.fill('.v-stage-create-dialog textarea[name="sceneDescription"]', '雨声漫过石阶，铜灯只照亮柜台一角。');
    // per-session finer performance config: embedded worldbook is detected in the preview, field extraction is overridable
    const extractText = await page.locator('.v-stage-create-extraction').innerText();
    assert.ok(extractText.includes('角色卡字段抓取')); assert.ok(extractText.includes('角色卡内置世界书'));
    assert.ok(extractText.includes('2 本世界书'), 'linked + embedded book preview: ' + extractText.slice(0, 160));
    assert.equal(await page.locator('[data-form-field="alternateGreetings"]').isChecked(), false);
    assert.equal(await page.locator('[data-form-field="postHistoryInstructions"]').isChecked(), true);
    await page.locator('[data-form-field="alternateGreetings"]').check();
    await page.screenshot({ path: path.join(shots, 'vue-stage-create.png') });
    await page.click('[data-action="stage-create-submit"]');
    await page.waitForFunction(() => window.__itavern.stage.detail && window.__itavern.stage.detail.title === '旧港雨夜 · 首演' && window.__itavern.stage.events.length === 1, null, { timeout: 8000 });
    await page.waitForSelector('.v-stage-window');
    await waitUntil(async () => (await page.evaluate(() => window.__itavern.stage.connection)) === 'open', 6000, 80, 'SSE connection open');
    const s = await stageState();
    assert.equal(s.status, 'waiting_player'); assert.equal(s.tick, 0); assert.equal(s.headSeq, 1); assert.equal(s.beatCount, 0);
    assert.equal(s.events[0].type, 'scene.open');
    const openingText = await page.locator('.v-stage-opening').innerText();
    assert.ok(openingText.includes('第一幕')); assert.ok(openingText.includes('旧港档案馆 · 柜台前')); assert.ok(openingText.includes('沈知微')); assert.ok(openingText.includes('陆闻舟'));
    assert.equal(await page.locator('.v-stage-actor').count(), 2);
    assert.equal(await page.locator('.v-stage-beat').count(), 0);
    assert.ok((await page.locator('.v-stage-session.active').innerText()).includes('旧港雨夜 · 首演'));
    const server = await api(`/api/stage/sessions/${s.activeId}`); assert.equal(server.config.cast.length, 2); assert.equal(server.status, 'waiting_player');
    assert.equal(JSON.stringify(server.config).includes('sk-stage-e2e'), false, 'session config snapshot never contains API keys');
    assert.equal(server.config.performance.characterFields.alternateGreetings, true, 'per-session override captured from wizard');
    assert.equal((await api('/api/settings')).stage.performance.characterFields.alternateGreetings, false, 'global default unchanged by per-session override');
    assert.deepEqual(server.config.roleRoutes.character, { configId: configChar.id }); assert.equal(server.config.resolvedRoutes.character.configId, configChar.id); assert.equal(server.config.resolvedRoutes.character.configName, '首演角色配置');
    assert.deepEqual(server.config.roleRoutes.narrator, { configId: configNarr.id }); assert.equal(server.config.resolvedRoutes.narrator.configId, configNarr.id);
    assert.equal(server.config.resolvedRoutes.character.model, 'stage-char'); assert.equal(server.config.resolvedRoutes.character.presetId, presetChar.id); assert.equal(server.config.resolvedRoutes.character.temperature, 0.65); assert.equal(server.config.resolvedRoutes.character.maxTokens, 600);
    assert.equal(server.config.resolvedRoutes.narrator.model, 'stage-narr'); assert.equal(server.config.resolvedRoutes.narrator.presetId, presetNarr.id); assert.equal(server.config.resolvedRoutes.narrator.temperature, 0.8); assert.equal(server.config.resolvedRoutes.narrator.maxTokens, 480); assert.equal(server.config.resolvedRoutes.narrator.timeout, 30);
    const loreByTitle = Object.fromEntries(server.config.lore.map((e) => [e.title, e]));
    assert.equal(loreByTitle['潮汐塔钟楼'].source, 'linked'); assert.equal(loreByTitle['馆规常驻'].source, 'embedded'); assert.equal(loreByTitle['黄铜钥匙'].strategy, '关键词'); assert.ok(loreByTitle['不会命中的密码']); assert.equal(loreByTitle['被禁用的秘密'], undefined);
    assert.equal(JSON.stringify(server.config).includes('sk-stage-e2e'), false);
  });

  let liveId = '';
  await step('自主演出 + 流式草稿：行动后两拍轮换、当前拍明文增量、完成后才转正为结构化事件', async () => {
    liveId = (await stageState()).activeId; resetUpstream(); mode.delay = 95; mode.chunks = [...SLOW_CHUNKS]; mode.defaultIndex = 0;
    await page.evaluate(() => {
      window.__stageMut = [];
      const script = document.querySelector('[data-testid="stage-script"]');
      window.__stageObs = new MutationObserver((muts) => {
        for (const m of muts) {
          const el = (m.target.nodeType === 1 ? m.target : m.target.parentElement)?.closest?.('.v-stage-beat:not(.v-stage-draft), .v-stage-player, .v-stage-opening, .v-stage-expression-line, .v-stage-error');
          if (el) window.__stageMut.push({ seq: el.dataset.seq || '', type: m.type, target: el.className });
        }
      });
      window.__stageObs.observe(script, { subtree: true, childList: true, characterData: true, attributes: true });
    });
    await page.fill('#stage-input', FREE_TEXT);
    assert.equal(await page.locator('[data-action="stage-act"]').isEnabled(), true);
    await page.click('[data-action="stage-act"]');
    await page.waitForSelector('.v-stage-draft', { timeout: 5000 });
    await page.waitForFunction(() => (window.__itavern.stage.draft?.text.length || 0) > 8, null, { timeout: 5000 });
    const g1 = await page.locator('.v-stage-draft .v-stage-beat-text').innerText();
    const len1 = await page.evaluate(() => window.__itavern.stage.draft?.text.length || 0);
    await waitUntil(async () => (await page.evaluate(() => window.__itavern.stage.draft?.text.length || 0)) > len1 + 10, 5000, 25, 'draft text growth');
    const g2 = await page.locator('.v-stage-draft .v-stage-beat-text').innerText();
    assert.ok(g2.length > g1.length, `draft should grow incrementally (${g1.length} → ${g2.length})`);
    assert.equal(await page.locator('.v-stage-beat:not(.v-stage-draft)').count(), 0, 'no canonical beat may appear while first draft is still streaming');
    assert.equal(await page.locator('.v-stage-draft[data-actor-id]').getAttribute('data-actor-id'), char1.id, 'first speaker follows cast order');
    assert.equal(await page.locator('.v-stage-draft').getAttribute('data-intent'), 'speak');
    assert.equal(await page.locator(`.v-stage-actor[data-actor-id="${char1.id}"]`).getAttribute('class').then((c) => c.includes('is-live')), true);
    const mid = await stageState(); assert.equal(mid.status, 'running'); assert.equal(mid.beatCount, 0); assert.equal(mid.tick, 0); assert.ok(mid.draft && mid.draft.text.length > len1);
    await page.waitForFunction(() => window.__itavern.stage.runtime.status === 'waiting_player' && window.__itavern.stage.runtime.beatCount === 2 && !window.__itavern.stage.draft, null, { timeout: 15000 });
    await page.waitForFunction(() => document.querySelectorAll('.v-stage-beat:not(.v-stage-draft)').length === 2, null, { timeout: 6000 });
    assert.equal(await page.locator('.v-stage-draft').count(), 0);
    const mutations = await page.evaluate(() => { window.__stageObs.disconnect(); return window.__stageMut; });
    assert.deepEqual(mutations, [], 'during streaming only the draft node may update; completed canonical events must stay untouched');
    const s = await stageState();
    assert.equal(s.status, 'waiting_player'); assert.equal(s.tick, 2); assert.equal(s.beatCount, 2); assert.equal(s.autoBeats, 2);
    assert.equal(s.headSeq, 8);
    assert.deepEqual(s.events.map((e) => e.type), ['scene.open', 'player.action', 'beat.narration', 'beat.expression', 'time.advanced', 'beat.narration', 'beat.expression', 'time.advanced']);
    assert.deepEqual(s.events.map((e) => e.seq), [1, 2, 3, 4, 5, 6, 7, 8]);
    const narr = s.events.filter((e) => e.type === 'beat.narration');
    assert.equal(narr[0].actorId, char1.id); assert.equal(narr[1].actorId, char2.id);
    assert.equal(narr[0].text, SLOW_CHUNKS.join('')); assert.equal(narr[1].text, SLOW_CHUNKS.join(''));
    assert.equal(s.events[1].text, FREE_TEXT);
    assert.deepEqual(s.usage, { promptTokens: 260, completionTokens: 120, totalTokens: 380, cachedTokens: 24 });
    const beats = page.locator('.v-stage-beat:not(.v-stage-draft)');
    assert.ok((await beats.nth(0).innerText()).includes(SLOW_CHUNKS.join(''))); assert.ok((await beats.nth(0).innerText()).includes('戒备'));
    assert.ok((await beats.nth(1).innerText()).includes(char2.name)); assert.ok((await beats.nth(1).innerText()).includes('紧绷'));
    assert.equal(await beats.nth(0).getAttribute('data-intent'), 'speak'); assert.equal(await beats.nth(1).getAttribute('data-intent'), 'act');
    assert.equal(await page.locator(`.v-stage-actor[data-actor-id="${char1.id}"]`).getAttribute('data-expression'), '戒备');
    assert.equal(await page.locator(`.v-stage-actor[data-actor-id="${char2.id}"]`).getAttribute('data-expression'), '紧绷');
    assert.equal(await page.locator('.v-stage-tick').count(), 2);
    assert.ok((await page.locator('[data-testid="stage-status"]').innerText()).includes('等待玩家'));
    assert.ok((await page.locator('[data-testid="stage-usage"]').innerText()).includes('380 tok'));
    assert.ok((await page.locator('.v-stage-player').innerText()).includes(FREE_TEXT));
    // provider routing + decision/performance separation at the wire
    const posts = upstreamRequests.filter((r) => r.method !== 'GET');
    assert.deepEqual(posts.map((r) => r.role), ['character', 'narrator', 'character', 'narrator']);
    assert.deepEqual(posts.map((r) => r.payload.model), ['stage-char', 'stage-narr', 'stage-char', 'stage-narr']);
    const firstCharPrompt = posts[0].payload.messages[0].content;
    assert.ok(firstCharPrompt.includes('[ITAVERN_STAGE_ROLE=character]')); assert.ok(firstCharPrompt.includes('沈知微')); assert.ok(firstCharPrompt.includes('潮汐塔钟楼')); assert.ok(firstCharPrompt.includes('旧港档案馆 · 柜台前')); assert.equal(firstCharPrompt.includes('绝不能进入演出上下文'), false);
    // character card fields + embedded worldbook actually reach the model; keyword-triggered lore stays out until matched
    assert.ok(firstCharPrompt.includes('角色卡历史后指令（必须遵守）：结尾只留一个悬而未决的小问题。'));
    assert.ok(firstCharPrompt.includes('对话示例（仅作语气与表演参考）：<START>'));
    assert.ok(firstCharPrompt.includes('角色开场白（语气参考）：雨下大了，你来得正好。'));
    assert.ok(firstCharPrompt.includes('备选开场白（语气参考）：备选开场白：码头已经封了。'), 'wizard-enabled alternateGreetings included');
    assert.equal(firstCharPrompt.includes('作者备注不应出现在默认抓取中。'), false);
    assert.ok(firstCharPrompt.includes('【内置世界书 · 沈知微 · 内嵌世界书 · 馆规常驻】档案馆的铜灯在午夜前不会熄灭。'));
    assert.equal(firstCharPrompt.includes('黄铜钥匙能打开地下二层阅览室。'), false, 'keyword-triggered lore not injected without a match');
    assert.equal(firstCharPrompt.includes('这段未命中设定不应进入演出提示词。'), false);
    assert.equal(posts[0].payload.model, 'stage-char'); assert.equal(posts[0].payload.temperature, 0.65); assert.equal(posts[0].payload.top_p, 0.9); assert.equal(posts[0].payload.max_tokens, 600); assert.equal(posts[0].payload.frequency_penalty, 0.1); assert.equal(posts[0].payload.presence_penalty, 0.2);
    assert.equal(posts[1].payload.model, 'stage-narr'); assert.equal(posts[1].payload.temperature, 0.8); assert.equal(posts[1].payload.top_p, 0.95); assert.equal(posts[1].payload.max_tokens, 480); assert.equal(posts[1].payload.presence_penalty, 0.3);
    assert.ok(posts[1].payload.messages[0].content.includes('角色卡历史后指令（必须遵守）：结尾只留一个悬而未决的小问题。'), 'narrator also receives grabbed card fields');
    assert.ok(posts[1].payload.messages[0].content.includes('【内置世界书 · 沈知微 · 内嵌世界书 · 馆规常驻】'));
    assert.ok(posts[1].payload.messages.at(-1).content.includes('已裁定的角色决策')); assert.ok(posts[1].payload.messages.at(-1).content.includes('把铜灯拨亮了一格'));
    assert.ok(posts[2].payload.messages[0].content.includes(SLOW_CHUNKS.join('')), 'second beat context includes first performed beat');
    // no context contamination from classic chat tables
    assert.deepEqual((await api('/api/sessions')).items, []);
    await page.screenshot({ path: path.join(shots, 'vue-stage-live.png') });
  });

  await step('后台观察：模型调用账本按角色/模型/用量记录，命令幂等完成', async () => {
    await page.locator('.v-stage-side-foot .icon-btn').click();
    await page.waitForSelector('[data-testid="stage-backstage"] .v-stage-call');
    assert.equal(await page.locator('.v-stage-call').count(), 4);
    assert.equal(await page.locator('.v-stage-call[data-role="character"][data-model="stage-char"]').count(), 2);
    assert.equal(await page.locator('.v-stage-call[data-role="narrator"][data-model="stage-narr"]').count(), 2);
    assert.equal(await page.locator('.v-stage-call.is-ok').count(), 4);
    const ledger = await page.evaluate(() => window.__itavern.stage.calls.map((c) => ({ role: c.role, model: c.model, total: c.totalTokens, p: c.promptTokens, c: c.completionTokens, status: c.status })));
    assert.equal(ledger.reduce((n, c) => n + c.total, 0), 380);
    assert.equal(ledger.find((c) => c.role === 'narrator').p, 100); assert.equal(ledger.find((c) => c.role === 'narrator').c, 50);
    assert.equal(ledger.find((c) => c.role === 'narrator').model, 'stage-narr');
    const serverCalls = await api(`/api/stage/sessions/${liveId}/calls`); assert.equal(serverCalls.items.length, 4);
    const cmds = await api(`/api/stage/sessions/${liveId}/commands`); assert.equal(cmds.items.length, 1); assert.equal(cmds.items[0].type, 'player.act'); assert.equal(cmds.items[0].status, 'done'); assert.equal(cmds.items[0].acceptedSeq, 2);
    assert.ok((await page.locator('[data-testid="stage-backstage"]').innerText()).includes('380'));
    // duplicate commandId is idempotent at HTTP boundary too
    const dup = await api(`/api/stage/sessions/${liveId}/commands`, { method: 'POST', body: JSON.stringify({ type: 'player.act', payload: { content: '重复提交不应生效' }, commandId: cmds.items[0].commandId }) });
    assert.equal(dup.duplicate, true);
    await sleep(250); const after = await stageState(); assert.equal(after.events.filter((e) => e.type === 'player.action').length, 1); assert.equal(after.status, 'waiting_player');
    await page.locator('.v-stage-side-foot .icon-btn').click(); // close backstage for wider stage
  });

  await step('暂停 / 继续：草稿被打断不写入正典，继续后重新生成并持久化 ticks/usage', async () => {
    resetUpstream(); mode.defaultIndex = 0; // consumed by first two beats
    // advance mock sequence: first action used speak+act, next default observe would yield; force non-yield decisions for a full resume test
    mode.decisions = [JSON.stringify(DEFAULT_DECISIONS[0]), JSON.stringify(DEFAULT_DECISIONS[1]), JSON.stringify(DEFAULT_DECISIONS[1])];
    mode.delay = 130; mode.chunks = [...SLOW_CHUNKS]; // 8 chunks ≈ 1.04s
    const before = await stageState(); assert.equal(before.beatCount, 2);
    await page.fill('#stage-input', '我把手放在信封上。'); await page.click('[data-action="stage-act"]');
    await page.waitForSelector('.v-stage-draft', { timeout: 5000 });
    await page.waitForFunction(() => (window.__itavern.stage.draft?.text.length || 0) > 8, null, { timeout: 5000 });
    const draftBeat = await page.evaluate(() => window.__itavern.stage.draft?.beatId);
    await page.click('[data-action="pause"]');
    await page.waitForFunction(() => window.__itavern.stage.runtime.status === 'paused' && !window.__itavern.stage.draft, null, { timeout: 6000 });
    await page.waitForSelector('.v-stage-banner.is-paused');
    assert.equal(await page.locator('.v-stage-draft').count(), 0);
    assert.equal(await page.locator('.v-stage-beat:not(.v-stage-draft)').count(), 2);
    const paused = await stageState();
    assert.equal(paused.tick, 2); assert.equal(paused.beatCount, 2); assert.equal(paused.status, 'paused');
    assert.equal(paused.events.filter((e) => e.type === 'player.action').length, 2, 'player action was accepted before pause');
    assert.equal(paused.events.filter((e) => e.type === 'beat.narration' && e.beatId === draftBeat).length, 0, 'cancelled draft must never become canonical');
    assert.equal(paused.events.at(-1).type, 'runtime.paused');
    const pausedCalls = await api(`/api/stage/sessions/${liveId}/calls`);
    assert.ok(pausedCalls.items.some((c) => c.role === 'narrator' && c.status === 'cancelled'), 'cancelled narrator call stays in ledger for cost audit');
    await waitUntil(async () => (await api(`/api/stage/sessions/${liveId}`)).status === 'paused', 4000, 60, 'backend status paused');
    assert.ok((await page.locator('.v-stage-banner.is-paused').innerText()).includes('已暂停'));
    await waitUntil(async () => (await api(`/api/stage/sessions/${liveId}/calls`)).items.some((c) => c.status === 'cancelled'), 3000, 60, 'cancelled ledger persisted');
    // resume with fast healthy mock; a fresh beat is generated for the same player action
    mode.decisions = [JSON.stringify(DEFAULT_DECISIONS[1]), JSON.stringify(DEFAULT_DECISIONS[0])];
    mode.delay = 35; mode.chunks = [...NORMAL_CHUNKS];
    await page.click('[data-action="resume"]');
    await page.waitForFunction(() => window.__itavern.stage.runtime.status === 'waiting_player' && window.__itavern.stage.runtime.beatCount >= 4 && !window.__itavern.stage.draft, null, { timeout: 15000 });
    await page.waitForFunction(() => document.querySelectorAll('.v-stage-beat:not(.v-stage-draft)').length >= 4, null, { timeout: 5000 });
    const resumed = await stageState(); assert.equal(resumed.status, 'waiting_player'); assert.equal(resumed.tick, 4); assert.equal(resumed.beatCount, 4);
    assert.ok(resumed.events.some((e) => e.type === 'runtime.resumed')); assert.equal(resumed.events.filter((e) => e.beatId === draftBeat && e.type === 'beat.narration').length, 0);
    assert.ok(resumed.usage.totalTokens > 380);
  });

  await step('插话打断：流式中的当前拍作废，玩家插话作为正典事件排在已提交拍之后，新拍继续演出', async () => {
    resetUpstream(); mode.defaultIndex = 0; // next decision index 0 → speak (non-yield)
    mode.delay = 140; mode.chunks = [...SLOW_CHUNKS];
    const before = await stageState();
    await page.fill('#stage-input', '我先开口。'); await page.click('[data-action="stage-act"]');
    await page.waitForSelector('.v-stage-draft', { timeout: 5000 });
    await page.waitForFunction(() => (window.__itavern.stage.draft?.text.length || 0) > 8, null, { timeout: 5000 });
    const interruptedBeat = await page.evaluate(() => window.__itavern.stage.draft?.beatId);
    assert.equal(await page.locator('[data-action="stage-interject"]').isEnabled(), false, 'interject stays disabled until new draft text is typed');
    await page.fill('#stage-input', '我按住信封：先别说了。');
    assert.equal(await page.locator('[data-action="stage-interject"]').isEnabled(), true);
    mode.delay = 25; mode.chunks = [...NORMAL_CHUNKS]; // in-flight call keeps old delay closure; following beats are fast
    await page.click('[data-action="stage-interject"]');
    await waitUntil(async () => { const s = await stageState(); return s.status === 'waiting_player' && s.beatCount >= before.beatCount + 2 && !s.draft; }, 15000, 80, 'interject followed by beats');
    const after = await stageState();
    assert.equal(after.beatCount, before.beatCount + 2, 'interjected draft is not a beat; two fresh beats commit');
    assert.equal(after.tick, before.tick + 2);
    const players = after.events.filter((e) => e.type === 'player.action');
    assert.equal(players.length, before.events.filter((e) => e.type === 'player.action').length + 2);
    assert.equal(players.at(-1).text, '我按住信封：先别说了。'); assert.equal(players.at(-1).interject, true);
    assert.equal(after.events.filter((e) => e.type === 'beat.narration' && e.beatId === interruptedBeat).length, 0, 'interrupted draft never canonical');
    const narr = after.events.filter((e) => e.type === 'beat.narration'); assert.ok(narr.every((e) => e.beatId !== interruptedBeat));
    assert.equal(await page.locator('.v-stage-draft').count(), 0);
    const interjectEl = page.locator('.v-stage-player[data-interject="1"]'); assert.equal(await interjectEl.count(), 1); assert.ok((await interjectEl.innerText()).includes('插话')); assert.ok((await interjectEl.innerText()).includes('我按住信封：先别说了。'));
    await page.waitForSelector('.v-stage-player[data-interject="1"]');
    const calls = await api(`/api/stage/sessions/${liveId}/calls`);
    assert.ok(calls.items.some((c) => c.role === 'narrator' && c.status === 'cancelled'));
    const okCalls = calls.items.filter((c) => c.status === 'ok').length;
    await waitUntil(async () => (await stageState()).calls.filter((c) => c.status === 'ok').length === okCalls, 4000, 60, 'backstage ledger refreshed after interject beats');
    await page.screenshot({ path: path.join(shots, 'vue-stage-interject.png') });
  });

  await step('跳过本拍：丢弃未提交草稿并回到等待玩家，不推进世界刻、不产生正典拍', async () => {
    resetUpstream(); mode.defaultIndex = 2; // observe would naturally yield too, but should never commit because skip cancels first
    mode.delay = 150; mode.chunks = [...SLOW_CHUNKS];
    const before = await stageState();
    await page.fill('#stage-input', '我看了一眼钟楼。'); await page.click('[data-action="stage-act"]');
    await page.waitForSelector('.v-stage-draft', { timeout: 5000 });
    await page.waitForFunction(() => (window.__itavern.stage.draft?.text.length || 0) > 6, null, { timeout: 5000 });
    const skippedBeat = await page.evaluate(() => window.__itavern.stage.draft?.beatId);
    await page.click('[data-action="skip"]');
    await page.waitForFunction(() => window.__itavern.stage.runtime.status === 'waiting_player' && !window.__itavern.stage.draft, null, { timeout: 6000 });
    const after = await stageState();
    assert.equal(after.tick, before.tick); assert.equal(after.beatCount, before.beatCount);
    assert.equal(after.events.filter((e) => e.type === 'beat.narration' && e.beatId === skippedBeat).length, 0);
    assert.equal(after.events.at(-1).type, 'runtime.interrupted'); assert.equal(after.events.at(-1).reason, 'skip');
    assert.equal(after.events.filter((e) => e.type === 'player.action').length, before.events.filter((e) => e.type === 'player.action').length + 1);
    assert.equal(await page.locator('.v-stage-draft').count(), 0);
    assert.ok((await page.locator('.v-stage-script').innerText()).includes('跳过了当前这一拍'));
    assert.equal(await page.locator('#stage-input').isEnabled(), true);
    const calls = await api(`/api/stage/sessions/${liveId}/calls`); assert.ok(calls.items.some((c) => c.role === 'narrator' && c.status === 'cancelled'));
  });

  await step('回放：仅重演正典事件，可暂停/步进/播放到最新；不调用模型、不改变世界状态', async () => {
    const before = await stageState(); const callsBefore = upstreamRequests.length;
    const canonicalBeats = before.beatCount; const canonicalPlayers = before.events.filter((e) => e.type === 'player.action').length;
    assert.ok(before.events.length >= 20, 'event log should be rich enough for replay assertions');
    await page.click('[data-action="replay"]');
    await page.waitForFunction(() => window.__itavern.stage.replay.active === true, null, { timeout: 3000 });
    await page.waitForSelector('.v-stage-replay-banner'); await page.waitForSelector('[data-action="replay-exit"]');
    assert.equal(await page.locator('.v-stage-banner.is-paused').count(), 0);
    assert.equal(await page.locator('[data-action="stage-act"]').isDisabled(), true, 'composer locked during replay');
    assert.equal(await page.evaluate(() => window.__itavern.stage.replay.maxSeq), before.events.length, 'one canonical event per seq in phase 1');
    const cur1 = await page.evaluate(() => window.__itavern.stage.replay.cursor);
    await sleep(850);
    const cur2 = await page.evaluate(() => window.__itavern.stage.replay.cursor);
    assert.ok(cur2 > cur1, `auto playback should advance cursor (${cur1} → ${cur2})`);
    assert.ok((await page.locator('[data-testid="replay-progress"]').innerText()).includes(`${cur2} / ${before.events.length}`));
    // pause playback; cursor freezes
    await page.click('[data-action="replay-play"]');
    assert.equal(await page.evaluate(() => window.__itavern.stage.replay.playing), false);
    const cur3 = await page.evaluate(() => window.__itavern.stage.replay.cursor); await sleep(800);
    assert.equal(await page.evaluate(() => window.__itavern.stage.replay.cursor), cur3);
    // step forward and back via controls
    await page.click('[data-action="replay-next"]'); assert.equal(await page.evaluate(() => window.__itavern.stage.replay.cursor), cur3 + 1);
    await page.click('[data-action="replay-prev"]'); assert.equal(await page.evaluate(() => window.__itavern.stage.replay.cursor), cur3);
    // early replay must not expose future beats
    assert.ok(await page.locator('.v-stage-beat:not(.v-stage-draft)').count() <= canonicalBeats);
    // jump close to the end and step onto the final event; presentation should equal live canon
    await page.evaluate(() => { const st = window.__itavern.stage; st.seekReplay(st.replay.maxSeq - 1); });
    await page.click('[data-action="replay-next"]');
    await page.waitForFunction(() => { const r = window.__itavern.stage.replay; return r.cursor === r.maxSeq; });
    await page.waitForFunction((n) => document.querySelectorAll('.v-stage-beat:not(.v-stage-draft)').length === n, canonicalBeats, { timeout: 5000 });
    assert.equal(await page.locator('.v-stage-player').count(), canonicalPlayers);
    assert.equal(await page.locator('.v-stage-draft').count(), 0);
    const during = await stageState(); assert.equal(during.tick, before.tick); assert.equal(during.beatCount, canonicalBeats); assert.equal(during.sessionStatus, before.sessionStatus);
    assert.equal(upstreamRequests.length, callsBefore, 'replay must never call a model');
    assert.equal((await page.evaluate(() => window.__itavern.stage.events.length)), before.events.length);
    await page.screenshot({ path: path.join(shots, 'vue-stage-replay.png') });
    await page.click('[data-action="replay-exit"]');
    await page.waitForFunction(() => window.__itavern.stage.replay.active === false);
    assert.equal(await page.locator('#stage-input').isEnabled(), true);
    await sleep(150); const after = await stageState();
    assert.equal(after.tick, before.tick); assert.equal(after.beatCount, canonicalBeats); assert.equal(after.status, 'waiting_player');
  });

  await step('设置关闭演出模式：运行中的会话语义暂停并保留，界面回到经典对话，重开后仍可恢复', async () => {
    resetUpstream(); mode.defaultIndex = 0; mode.delay = 150; mode.chunks = [...SLOW_CHUNKS];
    const before = await stageState();
    await page.fill('#stage-input', '我把信翻到背面。'); await page.click('[data-action="stage-act"]');
    await page.waitForSelector('.v-stage-draft', { timeout: 5000 });
    await page.waitForFunction(() => (window.__itavern.stage.draft?.text.length || 0) > 6, null, { timeout: 5000 });
    const draftBeat = await page.evaluate(() => window.__itavern.stage.draft?.beatId);
    // Open settings while the stage keeps streaming behind the overlay.
    await page.locator('.topbar .icon-btn[aria-label="设置"]').click(); await page.waitForSelector('.v-settings-drawer');
    await page.locator('.settings-tab', { hasText: '剧情推进' }).click(); await page.waitForSelector('.v-stage-settings');
    assert.equal(await page.locator('#stage-enabled-toggle').isChecked(), true);
    await page.locator('#stage-enabled-toggle').uncheck();
    await page.waitForFunction(() => window.__itavern.settings.stage.enabled === false, null, { timeout: 5000 });
    await page.waitForFunction(() => window.__itavern.app.view !== 'stage', null, { timeout: 6000 });
    await page.waitForFunction(() => !document.querySelector('.v-stage-view'), null, { timeout: 5000 });
    assert.equal(await page.locator('.ws-tab[data-id="stage"]').count(), 0);
    await waitUntil(async () => (await api(`/api/stage/sessions/${liveId}`)).status === 'paused', 6000, 80, 'backend paused by settings');
    const server = await api(`/api/stage/sessions/${liveId}`);
    assert.equal(server.state.tick, before.tick); assert.equal(server.state.beatCount, before.beatCount);
    const events = (await api(`/api/stage/sessions/${liveId}/events?after_seq=0&limit=1000`)).events;
    assert.equal(events.filter((e) => e.type === 'beat.narration' && e.payload.beatId === draftBeat).length, 0);
    assert.ok(events.some((e) => e.type === 'runtime.paused' && e.payload.by === 'settings'), 'turning the mode off records a settings-originated pause');
    assert.ok((await api('/api/stage/sessions')).items.some((s) => s.id === liveId && s.status === 'paused'), 'turning off must never delete stage sessions');
    assert.deepEqual((await api('/api/sessions')).items, [], 'classic sessions remain isolated');
    // Re-enable in the same still-open settings drawer; the tab returns, the session stays paused until user resumes.
    await page.locator('#stage-enabled-toggle').check();
    await page.waitForFunction(() => window.__itavern.settings.stage.enabled === true);
    await page.waitForSelector('.ws-tab[data-id="stage"]');
    await waitUntil(async () => (await api('/api/settings')).stage.enabled === true, 5000, 80, 'settings enabled persisted');
    await page.locator('.v-settings-drawer .overlay-foot .btn', { hasText: '关闭' }).click();
    await page.waitForFunction(() => !window.__itavern.app.settingsOpen);
    await goTab('stage');
    await page.waitForSelector('.v-stage-view');
    await waitUntil(async () => { const s = await page.evaluate(() => ({ id: window.__itavern.stage.activeId, detail: window.__itavern.stage.detail?.id, status: window.__itavern.stage.runtime.status, conn: window.__itavern.stage.connection })); return s.id === liveId && s.detail === liveId && s.status === 'paused' && s.conn === 'open'; }, 8000, 80, 'stage view restored paused session');
    assert.ok((await page.locator('.v-stage-banner.is-paused').innerText()).includes('已暂停'));
    mode.defaultIndex = 1; mode.decisions = []; mode.delay = 25; mode.chunks = [...NORMAL_CHUNKS];
    await page.click('[data-action="resume"]');
    await page.waitForFunction((t) => window.__itavern.stage.runtime.status === 'waiting_player' && window.__itavern.stage.runtime.tick > t && window.__itavern.stage.runtime.beatCount > 0 && !window.__itavern.stage.draft, null, before.tick, { timeout: 15000 }).catch(async () => { await waitUntil(async () => { const s = await stageState(); return s.status === 'waiting_player' && s.tick > before.tick && s.beatCount > before.beatCount && !s.draft; }, 15000, 80, 'resume after re-enable'); });
    const after = await stageState(); assert.ok(after.tick > before.tick); assert.ok(after.beatCount > before.beatCount);
    assert.ok(after.events.some((e) => e.type === 'runtime.resumed'));
    assert.equal(after.events.filter((e) => e.type === 'beat.narration' && e.beatId === draftBeat).length, 0);
  });

  await step('刷新持久化：重载后从后端事件日志重建同一场演出，DOM 与正典逐拍一致，不新增模型调用', async () => {
    const before = await stageState(); const callsBefore = upstreamRequests.length;
    const serverBefore = await api(`/api/stage/sessions/${liveId}`);
    const canonicalTypes = before.events.map((e) => e.type);
    const domBeatsBefore = await page.locator('.v-stage-beat:not(.v-stage-draft)').evaluateAll((els) => els.map((el) => ({ seq: el.dataset.seq, beatId: el.dataset.beatId, actorId: el.dataset.actorId })));
    assert.ok(domBeatsBefore.length === before.beatCount);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__itavern && window.__itavern.app.loaded, null, { timeout: 15000 });
    assert.ok(await page.locator('.ws-tab[data-id="stage"]').count(), 'stage tab persists after reload because settings are stored');
    assert.equal(await page.evaluate(() => window.__itavern.settings.stage.roleRoutes.narrator.configId), configNarr.id);
    assert.equal(await page.evaluate(() => window.__itavern.settings.stage.roleRoutes.narrator.presetId), undefined);
    assert.equal(await page.evaluate(() => window.__itavern.settings.stage.roleRoutes.narrator.providerId), undefined);
    assert.equal(await page.evaluate(() => 'model' in window.__itavern.settings.stage.roleRoutes.narrator), false);
    await goTab('stage');
    await page.waitForSelector('.v-stage-window');
    await waitUntil(async () => { const s = await stageState(); return s.activeId === liveId && s.connection === 'open' && s.events.length === before.events.length && !s.draft; }, 10000, 80, 'stage session rebuilt after reload');
    await page.waitForFunction((n) => document.querySelectorAll('.v-stage-beat:not(.v-stage-draft)').length === n, before.beatCount, { timeout: 6000 });
    const after = await stageState();
    assert.deepEqual(after.events.map((e) => e.type), canonicalTypes); assert.equal(after.tick, before.tick); assert.equal(after.beatCount, before.beatCount); assert.equal(after.status, before.status);
    assert.equal(after.headSeq, before.headSeq); assert.equal(after.sessionStatus, 'waiting_player');
    const domBeatsAfter = await page.locator('.v-stage-beat:not(.v-stage-draft)').evaluateAll((els) => els.map((el) => ({ seq: el.dataset.seq, beatId: el.dataset.beatId, actorId: el.dataset.actorId })));
    assert.deepEqual(domBeatsAfter, domBeatsBefore);
    assert.equal(upstreamRequests.length, callsBefore, 'reload/replay reconstructs presentation without calling models');
    const serverAfter = await api(`/api/stage/sessions/${liveId}`); assert.deepEqual(serverAfter.state, serverBefore.state);
    const snapshots = await api(`/api/stage/sessions/${liveId}/state`); assert.equal(snapshots.state.headSeq, before.headSeq);
  });

  await step('响应式：1600 / 1366 / 390 宽无横向溢出，演出舞台与输入区保持可用', async () => {
    for (const [w, h] of [[1600, 920], [1366, 768], [390, 844]]) {
      await page.setViewportSize({ width: w, height: h }); await sleep(300);
      const layout = await page.evaluate(() => {
        const de = document.documentElement; const app = document.querySelector('.v-stage-view'); const input = document.querySelector('#stage-input'); const comp = document.querySelector('.v-stage-composer'); const header = document.querySelector('.v-stage-header');
        const rect = (el) => el ? { left: el.getBoundingClientRect().left, right: el.getBoundingClientRect().right, top: el.getBoundingClientRect().top, bottom: el.getBoundingClientRect().bottom, width: el.getBoundingClientRect().width, height: el.getBoundingClientRect().height } : null;
        return { innerW: window.innerWidth, innerH: window.innerHeight, docScrollW: de.scrollWidth, bodyScrollW: document.body.scrollWidth, appScrollW: app?.scrollWidth, appClientW: app?.clientWidth, input: rect(input), comp: rect(comp), header: rect(header), stage: rect(app), windows: rect(document.querySelector('.v-stage-window')), topbarScrollW: document.querySelector('.topbar')?.scrollWidth, topbarClientW: document.querySelector('.topbar')?.clientWidth };
      });
      assert.ok(layout.docScrollW <= w + 1, `${w}px document overflow ${layout.docScrollW}`); assert.ok(layout.appScrollW <= layout.appClientW + 1, `${w}px stage view overflow ${layout.appScrollW} > ${layout.appClientW}`);
      assert.ok(layout.input && layout.input.width > 80 && layout.input.left >= 0 && layout.input.right <= w, `${w}px input visible in viewport`);
      assert.ok(layout.comp && layout.comp.bottom <= h + 1 && layout.comp.left >= 0 && layout.comp.right <= w + 1, `${w}px composer inside viewport`);
      assert.ok(layout.windows && layout.windows.height > 120, `${w}px stage window keeps playable height ${layout.windows?.height}`);
      assert.ok(layout.topbarScrollW <= layout.topbarClientW + 1, `${w}px topbar overflow ${layout.topbarScrollW} > ${layout.topbarClientW}`);
      if (w === 390) await page.screenshot({ path: path.join(shots, 'vue-stage-mobile.png') });
    }
    await page.setViewportSize({ width: 1600, height: 920 });
  });

  await step('隔离终检：舞台交互全过程未创建经典会话/消息；后端账本与会话事件一致', async () => {
    assert.deepEqual((await api('/api/sessions')).items, []);
    const boot = await api('/api/bootstrap'); assert.equal(boot.stats.sessions, 0); assert.equal(boot.stats.messages, 0);
    const all = await api('/api/stage/sessions'); assert.equal(all.items.length, 1); assert.equal(all.items[0].id, liveId);
    const ev = await api(`/api/stage/sessions/${liveId}/events?after_seq=0&limit=1000`);
    const seqs = ev.events.map((e) => e.seq); assert.deepEqual(seqs, Array.from({ length: seqs.length }, (_, i) => i + 1), 'canonical seq is gapless');
    const calls = await api(`/api/stage/sessions/${liveId}/calls`);
    assert.equal(calls.items.some((c) => c.status === 'error'), false, 'no upstream error in healthy run');
    assert.ok(calls.items.filter((c) => c.status === 'ok').length >= 8);
    const owners = await api('/api/providers'); assert.deepEqual(owners.items.map((p) => p.model).sort(), ['stage-char', 'stage-narr']);
  });

  assert.deepEqual(pageErrors, [], 'no uncaught page errors');
  const seriousConsole = consoleErrors.filter((m) => !/favicon|Failed to load resource.*404/i.test(m));
  assert.deepEqual(seriousConsole, [], 'no console errors');
}

try { await main(); }
catch (err) { failures.push('fatal: ' + (err && err.stack || err)); console.log('FATAL', err && err.stack || err); }
finally {
  if (browser) await browser.close().catch(() => {});
  if (backend) { try { backend.kill(); } catch { /* ignore */ } }
  if (upstream) { try { upstream.closeAllConnections?.(); upstream.close(); } catch { /* ignore */ } }
  await sleep(250);
  try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
}
const ok = results.filter((r) => r.ok).length; const total = results.length + (failures.length - results.filter((r) => !r.ok).length);
console.log(`\n--- Stage browser E2E: ${ok}/${total} steps passed${pageErrors.length ? ` · pageErrors=${pageErrors.length}` : ''} ---`);
if (failures.length) { console.log('FAILURES:\n' + failures.map((f) => '  - ' + f).join('\n')); if (backendErr) console.log('BACKEND STDERR (tail):\n' + backendErr.slice(-1800)); process.exit(1); }
console.log('ALL STAGE BROWSER STEPS PASSED');
process.exit(0);
