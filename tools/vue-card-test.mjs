#!/usr/bin/env node
/** Browser E2E for the default card UI: practical single-window multi-model plot advancement — real backend + SQLite + mock upstream + Edge headless. */
import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import http from 'node:http'; import net from 'node:net';
import { fileURLToPath } from 'node:url'; import { spawn } from 'node:child_process'; import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EDGE = [process.env.BROWSER_PATH, 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].filter(Boolean).find((p) => fs.existsSync(p));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = []; const failures = []; let backend = null; let upstream = null; let browser = null; let base = ''; let port = 0;
const pageErrors = []; const consoleErrors = []; const reqs = [];
let directorCasting = [];
const trace = {};
const CHUNKS = ['铜灯亮了一瞬，', '雨声里，', '顾临走下钟楼的木阶。'];
const narrativeText = CHUNKS.join('');
const RICH_OPENING = '<div style="color:red"><b>雨落在钟楼的铜瓦上，</b><br>{{user}}推门而入，柜台后的铜灯轻轻晃了一下。</div><script>window.__bad=1</script>';
const mode = { delay: 200, chunks: [...CHUNKS] };
const actorOutputs = {
  'actor-a': { intent: 'act', action: '点亮柜台上的铜灯', emotion: 'calm', duration: 1, target: 'actor-b', tags: ['help', 'praise'] },
  'actor-b': { intent: 'speak', action: '转身扣紧门闩', dialogue: '先把门关上。', emotion: 'guarded', duration: 1, target: 'actor-a', tags: ['threaten'] },
  'wb-entry-person': { intent: 'act', action: '从钟楼走下木阶', emotion: 'guarded', duration: 1 },
};
async function step(name, fn) { const t0 = Date.now(); try { await fn(); results.push({ name, ok: true }); console.log(`  ✓ ${name} (${Date.now() - t0}ms)`); } catch (err) { results.push({ name, ok: false }); failures.push(name + ': ' + (err?.message || err)); console.log(`  ✗ ${name} (${Date.now() - t0}ms)\n    ${String(err?.stack || err).split('\n').slice(0, 9).join('\n    ')}`); } }
async function waitUntil(fn, timeout = 12000, interval = 50, label = 'condition') { const end = Date.now() + timeout; let last; while (Date.now() < end) { try { last = await fn(); if (last) return last; } catch (e) { last = e; } await sleep(interval); } throw new Error(`Timeout waiting for ${label} (last=${last?.message || JSON.stringify(last)})`); }
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); s.on('error', rej); });
async function api(pathname, opts = {}) { const res = await fetch(base.replace(/\/$/, '') + pathname, { ...opts, headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) } }); const text = await res.text(); let data; try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; } if (!res.ok) throw new Error(`API ${pathname} → HTTP ${res.status}: ${text.slice(0, 300)}`); return data; }
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lin-tavern-vue-card-')); const dataDir = path.join(tempDir, 'data'); const shots = path.join(ROOT, 'screenshots'); fs.mkdirSync(shots, { recursive: true });
function roleOf(payload) { const c = payload?.messages?.[0]?.content || ''; for (const r of ['character', 'narrator', 'director', 'world']) if (c.includes(`[ITAVERN_STAGE_ROLE=${r}]`)) return r; return 'unknown'; }
function actorOf(payload) { const m = /^角色：.*（([A-Za-z0-9_.\-]+)）$/m.exec(payload?.messages?.[0]?.content || ''); return m ? m[1] : ''; }

async function main() {
  console.log('\nITavern default card UI browser E2E — single-window multi-model plot advancement');
  if (!EDGE) throw new Error('No Edge/Chromium executable');
  upstream = http.createServer((req, res) => { const chunks = []; req.on('data', (c) => chunks.push(c)); req.on('end', async () => {
    if (req.method === 'POST' && req.url.endsWith('/chat/completions')) {
      let payload = {}; try { payload = JSON.parse(Buffer.concat(chunks).toString() || '{}'); } catch {}
      const role = roleOf(payload); const actor = actorOf(payload); reqs.push({ role, actor, payload, at: Date.now() });
      if (role === 'character') { const content = JSON.stringify(actorOutputs[actor] || { intent: 'act', action: '把桌上的纸页收好', emotion: 'calm' }); const b = JSON.stringify({ choices: [{ message: { role: 'assistant', content } }], usage: { prompt_tokens: 30, completion_tokens: 12, total_tokens: 42 } }); res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(b) }); res.end(b); return; }
      if (role === 'director') { const content = JSON.stringify({ actors: [...directorCasting], intervene: false }); const b = JSON.stringify({ choices: [{ message: { role: 'assistant', content } }], usage: { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 } }); res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(b) }); res.end(b); return; }
      if (role === 'narrator') { res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'close' }); try { for (const piece of mode.chunks) { if (res.destroyed || res.writableEnded) return; res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: piece } }] }) + '\n\n'); await sleep(mode.delay); } res.write('data: ' + JSON.stringify({ choices: [], usage: { prompt_tokens: 120, completion_tokens: 40, total_tokens: 160 } }) + '\n\n'); res.write('data: [DONE]\n\n'); } catch {} try { res.end(); } catch {} return; }
      res.writeHead(400); res.end('{"error":"unknown role"}'); return;
    }
    res.writeHead(404); res.end('{}');
  }); });
  const uport = await new Promise((r) => upstream.listen(0, '127.0.0.1', () => r(upstream.address().port)));
  port = await freePort(); base = `http://127.0.0.1:${port}/`;
  backend = spawn(process.env.PYTHON || 'python', ['-m', 'backend.main', '--host', '127.0.0.1', '--port', String(port), '--data-dir', dataDir, '--site-dir', path.join(ROOT, 'dist')], { cwd: ROOT, env: { ...process.env, LIN_TAVERN_DATA_DIR: dataDir, LIN_TAVERN_AUTH_REQUIRED: '0', LIN_TAVERN_STAGE_MAINTENANCE: '0', LIN_TAVERN_PLUGIN_PACKAGE_DIR: path.join(ROOT, 'plugin-packages'), PYTHONIOENCODING: 'utf-8' }, stdio: ['ignore', 'pipe', 'pipe'] });
  await waitUntil(async () => { const r = await fetch(base + 'api/health'); return r.ok && (await r.json()).ok; }, 15000, 100, 'backend health');
  await step('v2.0 临时后端安装官方 stage 插件包：/api/plugins/install → GET /api/plugins enabled/active，iframe 入口可访问', async () => {
    const before = await api('/api/plugins'); assert.equal(before.items.some((item) => item.id === 'stage'), false, 'fresh host backend does not preinstall stage');
    const installed = await api('/api/plugins/install', { method: 'POST', body: JSON.stringify({ id: 'stage' }) });
    assert.equal(installed.ok, true, 'official stage package installed from repo plugin-packages catalog'); assert.equal(installed.plugin?.id, 'stage'); assert.equal(installed.plugin?.enabled, true, 'install enables stage plugin'); assert.equal(installed.plugin?.runtime, 'active', 'stage runtime active after install');
    const listed = await api('/api/plugins'); const plugin = listed.items.find((item) => item.id === 'stage'); assert.ok(plugin, 'GET /api/plugins lists stage'); assert.equal(plugin.enabled, true); assert.equal(plugin.installed, true); assert.equal(plugin.runtime, 'active'); assert.equal(plugin.frontendUrl, '/plugin-assets/stage/index.html'); assert.equal(plugin.version, installed.plugin?.version); assert.equal(plugin.version, '2.0.1', 'official deployed stage package is v2.0.1');
    const asset = await fetch(new URL(plugin.frontendUrl, base)); const html = await asset.text(); assert.equal(asset.status, 200, 'stage iframe entry is served after install'); assert.ok(html.includes('<div id="app"></div>'), 'served entry is the stage plugin SPA');
    trace.plugin = { id: plugin.id, version: plugin.version, frontendUrl: plugin.frontendUrl, enabled: plugin.enabled, runtime: plugin.runtime };
    console.log(`    plugin ${plugin.id}@${plugin.version} · enabled=${plugin.enabled} · runtime=${plugin.runtime} · frontend=${plugin.frontendUrl}`);
  });
  if (failures.length) return;
  const p1 = await api('/api/providers', { method: 'POST', body: JSON.stringify({ name: '默认模型供应商', template: 'openai-compatible', kind: 'chat', baseUrl: `http://127.0.0.1:${uport}/v1`, apiKey: 'sk-card-default-mock', model: 'mock-a', timeout: 20, proxy: '' }) });
  const p2 = await api('/api/providers', { method: 'POST', body: JSON.stringify({ name: '独享模型供应商', template: 'openai-compatible', kind: 'chat', baseUrl: `http://127.0.0.1:${uport}/v1`, apiKey: 'sk-card-alt-mock', model: 'mock-b', timeout: 20, proxy: '' }) });
  const preset = await api('/api/presets', { method: 'POST', body: JSON.stringify({ name: '卡片推进预设', mode: 'Chat Completion', params: { temperature: 0.65, max_tokens: 360, stream: true }, prompts: [] }) });
  const cfgDefault = await api('/api/configs', { method: 'POST', body: JSON.stringify({ name: '默认全卡', modelId: p1.id, presetId: preset.id }) });
  const cfgAlt = await api('/api/configs', { method: 'POST', body: JSON.stringify({ name: '角色独享', modelId: p2.id, presetId: preset.id }) });
  await api(`/api/configs/${cfgDefault.id}/activate`, { method: 'POST', body: '{"connected":true}' });
  const stage = (await api('/api/settings')).stage;
  Object.assign(stage, { enabled: true });
  stage.roleRoutes.character.configId = cfgDefault.id; stage.roleRoutes.narrator.configId = cfgDefault.id; stage.roleRoutes.director.configId = cfgDefault.id;
  Object.assign(stage.runtime, { engine: 'card', autoPlay: true, maxAutoBeats: 1, maxCallsPerBeat: 8, maxCharactersPerTick: 4, decisionRetries: 1, pauseOnLeave: false });
  await api('/api/settings', { method: 'PATCH', body: JSON.stringify({ stage }) });
  // Rich source HTML in the library exercises both backend session-opening cleanup and frontend defensive rendering.
  await api('/api/characters', { method: 'POST', body: JSON.stringify({ id: 'main-card', name: '旧港主卡', glyph: '港', tone: 'paper', description: '古典悬疑世界树：雨夜、钟楼与旧港档案馆。', firstMes: RICH_OPENING }) });
  await api('/api/characters', { method: 'POST', body: JSON.stringify({ id: 'actor-a', name: '沈知微', glyph: '微', description: '旧港档案馆的夜班管理员，细致冷静，总会先一步点亮灯。', personality: '谨慎而主动', tags: ['旧港', '管理员'] }) });
  await api('/api/characters', { method: 'POST', body: JSON.stringify({ id: 'actor-b', name: '陆闻舟', glyph: '舟', tone: 'teal', description: '码头上的守夜人，寡言却行动果断。', personality: '冷静、可靠', firstMes: '副卡开场不该出现', scenario: '副卡独占设定', systemPrompt: '副卡独占系统提示，不该影响主卡世界树', mesExample: '副卡独占示例' }) });
  const mainBook = await api('/api/books', { method: 'POST', body: JSON.stringify({ name: '旧港主卡 · 内嵌世界书', scopeKey: 'character', linkedCharId: 'main-card', entries: [
    { id: 'entry-person', title: '人物｜顾临', enabled: true, strategy: '常驻', content: '<gu>\n姓名：顾临\n角色：钟楼守夜人。总在午夜钟声后走下木阶，带回一张被雨浸湿的纸条。', keywords: ['顾临'] },
    { id: 'entry-rule', title: '旧港规则', enabled: true, strategy: '常驻', content: '潮声三响之前不要回头；档案馆的铜灯不能同时熄灭。' },
    { id: 'entry-other', title: '人物｜坊间传闻', enabled: true, strategy: '常驻', content: '一则被标为其他设定的传闻，只作世界氛围，不是演员。', entityKind: 'other' },
  ] }) });
  const secondBook = await api('/api/books', { method: 'POST', body: JSON.stringify({ name: '副卡世界书', scopeKey: 'character', linkedCharId: 'actor-b', entries: [
    { id: 'entry-b-person', title: '人物｜副卡人物', enabled: true, strategy: '常驻', content: '<fu>\n姓名：副卡人物\n角色：只在副卡自己的故事里活动的人物，可以被单独勾选为演员。' },
    { id: 'entry-b-secret', title: '副卡私密世界规则', enabled: true, strategy: '常驻', content: '副卡私密设定不应进入主卡世界树。' },
  ] }) });

  browser = await chromium.launch({ executablePath: EDGE, headless: true, args: ['--disable-gpu'] });
  const context = await browser.newContext({ viewport: { width: 1600, height: 920 }, deviceScaleFactor: 1 });
  const hostPage = await context.newPage(); hostPage.setDefaultTimeout(12000);
  hostPage.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  hostPage.on('pageerror', (e) => pageErrors.push(String(e.stack || e)));
  // v2.0: the stage is an external plugin inside iframe[data-plugin-frame=stage]. This facade routes all existing stage DOM/hook operations
  // through the live plugin Frame, while screenshots/load/error listeners stay on the host page.
  let frame = null;
  const page = {
    locator: (...args) => frame.locator(...args), evaluate: (...args) => frame.evaluate(...args), waitForFunction: (...args) => frame.waitForFunction(...args), waitForSelector: (...args) => frame.waitForSelector(...args),
    fill: (selector, value) => frame.locator(selector).fill(value), click: (selector, options) => frame.locator(selector).click(options), selectOption: (selector, value) => frame.locator(selector).selectOption(value),
    waitForTimeout: (ms) => sleep(ms), keyboard: { press: (key) => frame.locator('body').press(key) }, screenshot: (options) => hostPage.screenshot(options), reload: (options) => hostPage.reload(options), goto: (url, options) => hostPage.goto(url, options),
  };
  const findStageFrame = () => hostPage.frames().find((candidate) => { try { return candidate !== hostPage.mainFrame() && new URL(candidate.url()).pathname === '/plugin-assets/stage/index.html'; } catch { return false; } });
  const openStage = async () => {
    await hostPage.waitForFunction(() => window.__itavern?.app?.loaded === true, null, { timeout: 16000 });
    await waitUntil(() => hostPage.evaluate(() => window.__itavern.plugins?.loaded === true && window.__itavern.plugins?.stageEnabled === true), 10000, 70, 'host plugin store reports stage installed/enabled');
    const hostFacts = await hostPage.evaluate(() => ({ worldStage: Object.prototype.hasOwnProperty.call(window.__itavern, 'worldStage'), stageCast: Object.prototype.hasOwnProperty.call(window.__itavern, 'stageCast'), stage: Object.prototype.hasOwnProperty.call(window.__itavern, 'stage'), version: window.__itavern.plugins.stagePlugin?.version }));
    assert.equal(hostFacts.stage, false, 'host root no longer exposes a stage store'); assert.equal(hostFacts.worldStage, false, 'host root no longer exposes worldStage'); assert.equal(hostFacts.stageCast, false, 'host root no longer exposes stageCast'); assert.equal(hostFacts.version, trace.plugin.version);
    const stageTab = hostPage.locator('.ws-tab[data-id="stage"]'); await stageTab.waitFor({ state: 'visible', timeout: 10000 });
    assert.ok((await stageTab.innerText()).includes('剧情'), 'host top navigation renders the 剧情 tab only when the external stage plugin is enabled');
    if (!(await hostPage.evaluate(() => window.__itavern.app.view === 'stage'))) { await stageTab.click(); await hostPage.waitForFunction(() => window.__itavern.app.view === 'stage', null, { timeout: 5000 }); }
    const iframe = hostPage.locator('iframe[data-plugin-frame="stage"]'); await iframe.waitFor({ state: 'visible', timeout: 10000 }); const src = await iframe.getAttribute('src'); const srcUrl = new URL(src, base);
    assert.equal(srcUrl.origin, new URL(base).origin, 'stage iframe is same-origin'); assert.equal(srcUrl.pathname, '/plugin-assets/stage/index.html', 'host mounts official stage plugin iframe entry'); assert.equal(srcUrl.searchParams.get('v'), trace.plugin.version, 'iframe URL carries installed plugin version');
    const stageFrame = await waitUntil(async () => findStageFrame(), 10000, 60, 'stage plugin iframe document');
    await stageFrame.waitForFunction(() => window.__itavern?.app?.loaded === true && !!window.__itavern?.worldStage && !!window.__itavern?.stageCast && !!window.__itavern?.catalog, null, { timeout: 16000 });
    frame = stageFrame; return stageFrame;
  };
  const goTab = async (id) => { if (id === 'stage') { await openStage(); return; } await hostPage.locator(`.ws-tab[data-id="${id}"]`).click(); await hostPage.waitForFunction((v) => window.__itavern.app.view === v, id, { timeout: 5000 }); };
  const castSnapshot = () => api('/api/stage/cast');
  // The default show shell must read as a practical workbench, not a theatre stage.
  const assertPracticalShell = async (label) => {
    const text = await page.locator('.v-card-stage').innerText();
    for (const word of ['登台', '舞台', '幕布', '演员', 'NOW PLAYING', '实时演出']) assert.equal(text.includes(word), false, `${label}: default card shell must not contain theatrical wording "${word}"`);
  };
  // Pacing controls live only in the composer footer; old resume/advance/pause buttons must be gone.
  const assertNoLegacyRunControls = async (label) => {
    for (const action of ['card-resume', 'card-advance', 'card-pause']) {
      assert.equal(await page.locator(`[data-action="${action}"]`).count(), 0, `${label}: removed legacy control ${action} must not exist`);
    }
  };
  const assertWaitingFooterControls = async (label, { replay = true } = {}) => {
    await assertNoLegacyRunControls(label);
    const expected = [['card-auto-start', '自动推进'], ['card-manual-tick', '手动推进一刻'], ...(replay ? [['card-replay', '回放']] : []), ['card-delete', '删除本篇']];
    for (const [action, text] of expected) {
      assert.equal(await page.locator(`.v-card-head [data-action="${action}"]`).count(), 0, `${label}: ${action} must not sit in the header`);
      const button = page.locator(`.v-card-composer [data-action="${action}"]`).first();
      await button.waitFor({ state: 'visible', timeout: 6000 });
      assert.ok(await button.isVisible(), `${label}: ${action} should be visible in the composer footer while waiting`);
      assert.equal((await button.innerText()).trim(), text, `${label}: ${action} label`);
    }
    assert.equal(await page.locator('.v-card-composer [data-action="card-auto-stop"]').count(), 0, `${label}: stop control belongs only to running ticks`);
    if (!replay) assert.equal(await page.locator('.v-card-composer [data-action="card-replay"]').count(), 0, 'replay appears only after the first committed narrative');
  };
  const assertRunningFooterControls = async (label) => {
    assert.equal(await page.locator('.v-card-head [data-action="card-auto-stop"]').count(), 0, `${label}: stop control must not sit in the header`);
    const stop = page.locator('.v-card-composer [data-action="card-auto-stop"]').first(); await stop.waitFor({ state: 'visible', timeout: 6000 });
    assert.equal((await stop.innerText()).trim(), '停止', `${label}: running control label`);
    for (const action of ['card-auto-start', 'card-manual-tick']) assert.equal(await page.locator(`.v-card-composer [data-action="${action}"]`).count(), 0, `${label}: ${action} is hidden while running`);
    await assertNoLegacyRunControls(label);
  };
  const canonicalSnapshot = async (sid) => {
    const s = await api(`/api/stage/sessions/${encodeURIComponent(sid)}`); const p = await api(`/api/stage/sessions/${encodeURIComponent(sid)}/pacing`);
    return { s, pacing: p.pacing, status: s.status, tick: s.worldTick, headSeq: s.headSeq, narrativeCount: await page.evaluate(() => window.__itavern.worldStage.events.filter((e) => e.type === 'narrative.committed').length) };
  };
  // v1.6 compact story topbar: titleless status + participant count + view controls; pacing readout and run controls live only in the footer.
  const assertCompactTopbar = async (label, expectedStatus, { immersive = false } = {}) => {
    const topbar = page.locator('.v-card-head.v-card-topbar');
    await topbar.waitFor({ state: 'visible', timeout: 6000 });
    assert.equal(await topbar.count(), 1, `${label}: exactly one compact story topbar`);
    await waitUntil(async () => (await topbar.locator('.v-card-status').innerText()).includes(expectedStatus), 5000, 40, `${label}: topbar status "${expectedStatus}"`);
    assert.equal(await topbar.locator('.v-card-topbar-title').count(), 0, `${label}: topbar renders no scene-title element`);
    assert.equal((await topbar.locator('.v-card-status').innerText()).trim(), expectedStatus, `${label}: topbar status text`);
    assert.equal((await topbar.locator('.v-card-topbar-count').innerText()).trim(), '4 名参与角色', `${label}: topbar participant count`);
    const backstageButton = topbar.locator('[data-action="card-open-backstage"]');
    const fullscreenButton = topbar.locator('[data-action="card-toggle-fullscreen"]');
    if (immersive) {
      assert.equal(await backstageButton.count(), 0, `${label}: Backstage entry must not exist in immersive mode`);
    } else {
      assert.equal(await backstageButton.count(), 1); await backstageButton.waitFor({ state: 'visible' });
      assert.equal((await backstageButton.innerText()).trim(), '后台', `${label}: Backstage entry label`);
    }
    assert.equal(await fullscreenButton.count(), 1); await fullscreenButton.waitFor({ state: 'visible' });
    assert.equal((await fullscreenButton.innerText()).trim(), immersive ? '退出全屏' : '全屏', `${label}: fullscreen toggle label`);
    const text = await topbar.innerText();
    for (const leaked of ['第一幕', '当前剧情', '雨声漫过石阶', '铜灯只照亮柜台一角', '旧港档案馆', '夜 · 十一点', '主卡世界树', '旧港主卡', '沈知微', '陆闻舟', '顾临', '周砚', 'LIVE STORY', 'MULTI-MODEL']) assert.equal(text.includes(leaked), false, `${label}: compact topbar must not leak "${leaked}"; got: ${text}`);
    for (const word of ['NOW PLAYING', '登台', '舞台', '幕布', '演员', '实时演出']) assert.equal(text.includes(word), false, `${label}: topbar must be practical, found "${word}"`);
    assert.equal(await topbar.locator('.v-card-castline, .v-card-scene-desc, .v-card-meta').count(), 0, `${label}: no cast line, scene description or location/time pills in the topbar`);
    const layout = await topbar.evaluate((el) => { const s = getComputedStyle(el); const r = el.getBoundingClientRect(); return { display: s.display, direction: s.flexDirection, wrap: s.flexWrap, height: r.height }; });
    assert.equal(layout.display, 'flex', `${label}: compact topbar should be a flex row`); assert.equal(layout.direction, 'row'); assert.notEqual(layout.wrap, 'wrap', `${label}: compact topbar should stay on one row`);
    assert.ok(layout.height > 0 && layout.height < 80, `${label}: compact topbar should be a slim single row (<80px), got ${layout.height}px`);
    return topbar;
  };
  const linkedBookIsSelected = (locator) => waitUntil(async () => locator.evaluate((el) => el.classList.contains('active') && el.getAttribute('aria-selected') === 'true'), 8000, 60, 'linked worldbook auto-selected');
  await page.goto(base, { waitUntil: 'domcontentloaded' }); await hostPage.waitForFunction(() => window.__itavern?.app?.loaded === true, null, { timeout: 15000 });

  await step('宿主顶栏仅启用插件页签；进入剧情 iframe 后仍是单窗口多模型推进落地页（无图片/旧楼层）', async () => {
    assert.equal(await hostPage.evaluate(() => window.__itavern.settings.stage.runtime.engine), 'card');
    assert.equal(await hostPage.locator('iframe[data-plugin-frame="stage"]').count(), 0, 'plugin iframe is not mounted before entering the enabled 剧情 tab');
    await goTab('stage'); await page.waitForSelector('.v-card-stage'); await page.waitForSelector('.v-card-landing');
    assert.equal(await page.locator('.v-plugin-shell .v-card-stage').count(), 1, 'card stage is rendered inside the plugin shell');
    assert.equal(await page.locator('.v-stage-landing').count(), 0);
    assert.equal(await page.locator('.v-stage-view').count(), 0);
    assert.equal(await page.locator('.v-world-stage').count(), 0);
    assert.equal(await page.locator('.v-card-landing-art, .v-stage-landing-art, .v-stage-landing-glyph, [data-action="stage-first"]').count(), 0);
    assert.equal(await hostPage.locator('.ws-tab[data-id="stage"]').count(), 1, 'host top navigation exposes the installed 剧情 plugin tab');
    assert.equal(await hostPage.locator('.ws-tab[data-id="cast"]').count(), 0, 'host navigation has no cast entry; roles stay inside the plugin');
    const landing = await page.locator('.v-card-landing').innerText();
    assert.ok(landing.includes('单窗口') && landing.includes('多模型') && landing.includes('剧情'), `landing copy should describe practical single-window multi-model plot advancement; got: ${landing.slice(0, 500)}`);
    assert.ok(await page.locator('.v-card-aside [data-action="card-new"]').isVisible());
    assert.equal(await page.locator('.v-card-landing img').count(), 0);
    assert.equal(await page.locator('.v-card-stage img').count(), 0);
  });

  await step('角色收进左侧工作区：懒加载空阵容、角色卡只读检索并带入关联世界书人物、显式选角与逐角色模型', async () => {
    assert.equal(await hostPage.locator('.ws-tab[data-id="cast"]').count(), 0, '宿主顶栏不另开角色入口');
    assert.equal(await hostPage.locator('.ws-tab[data-id="stage"]').count(), 1, '宿主顶栏只有启用的剧情插件页签');
    assert.equal(await page.locator('.ws-tab[data-id="stage"]').count(), 0, '插件 iframe 内不再重复宿主顶栏');
    await page.click('.v-card-aside [data-action="card-open-cast"]');
    await page.waitForSelector('.v-card-stage .v-card-main > .v-cast-page'); await page.waitForFunction(() => window.__itavern.stageCast.loaded);
    assert.ok(await page.locator('.v-card-aside [data-action="card-open-cast"].is-active').count(), '角色管理嵌在左侧壳内');
    assert.equal(await page.locator('.v-card-aside').count(), 1, '进入角色后左侧演出栏仍在');
    let snap = await castSnapshot(); let sources = await api('/api/stage/cast/sources');
    assert.deepEqual(snap.items, [], '首次载入不自动选角，也不渲染全部人物或卡片');
    assert.equal('cards' in snap, false, '阵容接口不携带整库卡片');
    assert.deepEqual(sources.cards, { total: 3, active: 0, requiresQuery: true });
    assert.equal(sources.worldbooks.length, 2); assert.ok(sources.worldbooks.every((b) => b.characterCount === 1 && b.activeCount === 0));
    assert.equal(await page.locator('.v-cast-actor').count(), 0); assert.equal(await page.locator('.v-cast-wb-candidate').count(), 0);
    assert.equal(await page.locator('.v-card-result, [data-testid="card-detail"]').count(), 0, '未输入关键词不列出整库卡片');
    assert.equal(await page.locator('.v-cast-page img').count(), 0);
    await page.waitForTimeout(160); await page.screenshot({ path: path.join(shots, 'v1.2-cast-lazy.png') });

    // NEW role-card lookup: reading a main-card detail is read-only and auto-loads only its linked worldbook's character candidates.
    await page.fill('[data-cast="card-query"]', '旧港主卡'); await page.click('[data-action="cast-search-cards"]');
    await page.waitForSelector('[data-card-result-id="main-card"]'); assert.equal(await page.locator('[data-card-result-id]').count(), 1, '只返回匹配短名单');
    await page.click('[data-card-result-id="main-card"]');
    const mainDetail = page.locator('[data-testid="card-detail"]');
    await mainDetail.waitFor({ state: 'visible' });
    await waitUntil(async () => (await mainDetail.innerText()).includes('旧港主卡'), 6000, 60, 'main-card detail text');
    assert.equal(await mainDetail.count(), 1, '同一时刻仅加载一张卡详情');
    const mainDetailText = await mainDetail.innerText();
    assert.equal(mainDetailText.includes('<div'), false, 'card detail is plain text, not raw markup');
    assert.equal(mainDetailText.includes('style='), false, 'card detail is plain text, not raw styles');
    assert.equal(mainDetailText.includes('<script'), false, 'card detail never exposes script source');
    assert.equal(await mainDetail.locator('[style], script').count(), 0, 'rich source must not become styled/executable nodes in card detail');
    assert.equal(await page.evaluate(() => typeof window.__bad), 'undefined', 'script in rich opening must never execute');
    assert.equal(await page.locator('[data-action="cast-toggle-card"]').count(), 0, 'card detail has no direct "set as actor" toggle');
    snap = await castSnapshot();
    assert.equal(snap.items.some((a) => a.id === 'main-card'), false, '主卡不会因浏览详情自动成为演员');
    assert.deepEqual(snap.items, [], 'viewing a card only reads; no actor is enrolled until an explicit candidate checkbox is checked');
    assert.equal((await api('/api/characters/main-card')).stageActor, false, '主卡 stageActor stays false after viewing details');
    // Linked mainBook is selected automatically; only its classified character is mounted.
    const linkedMainBook = mainDetail.locator(`.v-card-linked-book[data-book-id="${mainBook.id}"]`);
    await linkedMainBook.waitFor({ state: 'visible' }); await linkedBookIsSelected(linkedMainBook);
    const linkedMainCharacter = mainDetail.locator('.v-card-linked-character[data-actor-id="wb-entry-person"]');
    await linkedMainCharacter.waitFor({ state: 'visible' });
    assert.equal(await mainDetail.locator('.v-card-linked-book').count(), 1, 'main-card detail exposes its linked worldbook');
    assert.equal(await mainDetail.locator('.v-card-linked-character').count(), 1, 'only the classified person is listed: explicit other and rule entries are excluded');
    assert.equal(await mainDetail.locator('.v-card-linked-character[data-actor-id="wb-entry-person"]').count(), 1);
    assert.equal(await mainDetail.locator('.v-card-linked-character[data-actor-id="wb-entry-other"], .v-card-linked-character[data-actor-id="wb-entry-rule"]').count(), 0);
    let linkedInput = linkedMainCharacter.locator('input');
    assert.equal(await linkedInput.isChecked(), false, 'linked worldbook character starts unchecked');
    await linkedInput.check();
    await waitUntil(async () => (await castSnapshot()).items.some((a) => a.id === 'wb-entry-person'), 6000, 70, 'linked main-book worldbook character explicitly added');
    await page.waitForSelector('.v-cast-actor[data-actor-id="wb-entry-person"]');
    snap = await castSnapshot(); assert.deepEqual(snap.items.map((a) => a.id), ['wb-entry-person'], 'checking the linked candidate adds the worldbook person, never the card'); assert.equal(snap.items[0].kind, 'worldbook');
    assert.equal(await page.locator('.v-cast-actor[data-actor-id="main-card"]').count(), 0);
    assert.equal((await castSnapshot()).items.some((a) => a.id === 'main-card'), false, 'main-card still not active after linked-person opt-in');
    assert.equal((await api('/api/characters/main-card')).stageActor, false, 'searching/reading/adding linked people never opts the card itself in');
    assert.equal((await api('/api/stage/cast/sources')).cards.active, 0, 'no role card is active yet');

    // Second card: its own linked book replaces the previous book/candidates and yields its own worldbook person.
    await page.fill('[data-cast="card-query"]', '陆闻舟'); await page.click('[data-action="cast-search-cards"]');
    await page.waitForSelector('[data-card-result-id="actor-b"]'); assert.equal(await page.locator('[data-card-result-id]').count(), 1);
    await waitUntil(async () => (await page.locator('[data-testid="card-detail"]').count()) === 0, 5000, 60, 'new card search clears the old detail');
    await page.click('[data-card-result-id="actor-b"]');
    const secondDetail = page.locator('[data-testid="card-detail"]'); await secondDetail.waitFor({ state: 'visible' });
    const linkedSecondBook = secondDetail.locator(`.v-card-linked-book[data-book-id="${secondBook.id}"]`);
    await linkedSecondBook.waitFor({ state: 'visible' }); await linkedBookIsSelected(linkedSecondBook);
    const linkedSecondCharacter = secondDetail.locator('.v-card-linked-character[data-actor-id="wb-entry-b-person"]');
    await linkedSecondCharacter.waitFor({ state: 'visible' });
    assert.equal(await secondDetail.count(), 1, 'same single detail slot after switching cards');
    assert.equal(await secondDetail.locator('.v-card-linked-book').count(), 1, 'actor-b detail exposes only its own linked worldbook');
    assert.ok((await secondDetail.innerText()).includes('陆闻舟'));
    assert.equal(await secondDetail.locator('.v-card-linked-character').count(), 1, 'actor-b detail lists only its classified worldbook person');
    assert.equal(await secondDetail.locator('.v-card-linked-character[data-actor-id="wb-entry-person"]').count(), 0, 'previous linked character is unmounted when detail switches');
    assert.equal(await page.locator('.v-card-linked-character[data-actor-id="wb-entry-person"]').count(), 0, 'only one card detail/candidate list exists in the DOM');
    assert.equal(await page.locator('.v-card-linked-character[data-actor-id="wb-entry-b-person"]').count(), 1);
    linkedInput = linkedSecondCharacter.locator('input');
    assert.equal(await linkedInput.isChecked(), false, 'second card linked character starts unchecked');
    await linkedInput.check();
    await waitUntil(async () => (await castSnapshot()).items.some((a) => a.id === 'wb-entry-b-person'), 6000, 70, 'linked second-book worldbook character explicitly added');
    await page.waitForSelector('.v-cast-actor[data-actor-id="wb-entry-b-person"]');
    snap = await castSnapshot();
    assert.deepEqual(snap.items.map((a) => a.id).sort(), ['wb-entry-b-person', 'wb-entry-person'], 'only linked-book people are active after card lookups');
    assert.ok(snap.items.every((a) => a.kind === 'worldbook'), 'no role card is active from card lookups');
    assert.equal(snap.items.some((a) => ['main-card', 'actor-a', 'actor-b'].includes(a.id)), false);
    assert.equal((await castSnapshot()).items.some((a) => a.id === 'actor-b'), false, 'actor-b card itself is not opted in by viewing it');
    sources = await api('/api/stage/cast/sources');
    assert.equal(sources.cards.active, 0, 'card lookups still have not opted in any role card');
    assert.deepEqual(sources.worldbooks.map((b) => [b.characterCount, b.activeCount]).sort(), [[1, 1], [1, 1]]);

    // Separate explicit library-level opt-in (as if the user checked the cards in 角色库), never via card search.
    const optA = await api('/api/characters/actor-a', { method: 'PATCH', body: JSON.stringify({ stageActor: true }) });
    const optB = await api('/api/characters/actor-b', { method: 'PATCH', body: JSON.stringify({ stageActor: true }) });
    assert.equal(optA.stageActor, true); assert.equal(optB.stageActor, true);
    assert.equal((await api('/api/characters/main-card')).stageActor, false, 'main card remains non-actor after explicit opt-ins');
    await page.evaluate(() => window.__itavern.stageCast.load());
    await page.waitForFunction(() => document.querySelectorAll('.v-cast-actor').length === 4, null, { timeout: 8000 });
    snap = await castSnapshot();
    assert.deepEqual(snap.items.map((a) => a.id).sort(), ['actor-a', 'actor-b', 'wb-entry-b-person', 'wb-entry-person'].sort(), 'two explicitly opted-in cards plus two linked worldbook people');
    assert.equal(snap.items.find((a) => a.id === 'actor-a').kind, 'card'); assert.equal(snap.items.find((a) => a.id === 'actor-b').kind, 'card');
    sources = await api('/api/stage/cast/sources'); assert.equal(sources.cards.active, 2, 'only the explicit library PATCHes activated the two cards');
    assert.equal(await page.locator('.v-cast-actor[data-actor-id="actor-a"]').count(), 1); assert.equal(await page.locator('.v-cast-actor[data-actor-id="actor-b"]').count(), 1);

    // Whole-library worldbook tab stays lazy and isolated. The candidates were already activated through card detail above, so never check them again here.
    await page.click('[data-cast-tab="worldbook"]'); await page.waitForSelector('.v-cast-book');
    assert.equal(await page.locator('.v-cast-book').count(), 2); assert.equal(await page.locator('.v-cast-wb-candidate').count(), 0, '不展开世界书就不读取/渲染里面的人物');
    const mainBookRow = page.locator(`.v-cast-book[data-book-id="${mainBook.id}"]`);
    await mainBookRow.locator('[data-action="cast-toggle-book"]').click();
    const mainWbInput = mainBookRow.locator('.v-cast-wb-candidate[data-actor-id="wb-entry-person"] input');
    await mainWbInput.waitFor({ state: 'visible' });
    await waitUntil(async () => mainWbInput.isChecked(), 6000, 60, 'main-book candidate already active and checked');
    assert.equal(await page.locator('.v-cast-book.is-open').count(), 1, '同时只展开一本世界书');
    assert.ok(await mainBookRow.evaluate((el) => el.classList.contains('is-open')), '主卡世界书抽屉已展开');
    assert.equal(await page.locator(`.v-cast-book[data-book-id="${secondBook.id}"]`).evaluate((el) => el.classList.contains('is-open')), false, '另一本世界书保持关闭');
    assert.equal(await page.locator('.v-cast-wb-candidate').count(), 1, '主卡抽屉只含识别到的顾临，不含其他设定/规则/别书人物');
    assert.equal(await mainBookRow.locator('.v-cast-wb-candidate[data-actor-id="wb-entry-person"]').count(), 1);
    assert.equal(await page.locator('.v-cast-wb-candidate[data-actor-id="wb-entry-b-person"]').count(), 0);
    const secondBookRow = page.locator(`.v-cast-book[data-book-id="${secondBook.id}"]`);
    await secondBookRow.locator('[data-action="cast-toggle-book"]').click();
    const secondWbInput = secondBookRow.locator('.v-cast-wb-candidate[data-actor-id="wb-entry-b-person"] input');
    await secondWbInput.waitFor({ state: 'visible' });
    await waitUntil(async () => secondWbInput.isChecked(), 6000, 60, 'second-book candidate already active and checked');
    assert.equal(await page.locator('.v-cast-book.is-open').count(), 1, '同时只展开一本世界书');
    assert.ok(await secondBookRow.evaluate((el) => el.classList.contains('is-open')), '副卡世界书抽屉已展开');
    assert.equal(await mainBookRow.evaluate((el) => el.classList.contains('is-open')), false, '切换后主卡世界书关闭');
    assert.equal(await page.locator('.v-cast-wb-candidate').count(), 1, '另一本世界书的人物网格被卸载，不与当前抽屉混排');
    assert.equal(await secondBookRow.locator('.v-cast-wb-candidate[data-actor-id="wb-entry-b-person"]').count(), 1);
    assert.equal(await page.locator('.v-cast-wb-candidate[data-actor-id="wb-entry-person"]').count(), 0, '主卡候选已随抽屉卸载');
    assert.equal(await mainBookRow.locator('.v-cast-wb-candidate, .v-cast-book-drawer').count(), 0, '关闭的抽屉不保留候选人 DOM');
    sources = await api('/api/stage/cast/sources'); assert.deepEqual(sources.worldbooks.map((b) => [b.characterCount, b.activeCount]).sort(), [[1, 1], [1, 1]]);
    assert.equal((await castSnapshot()).items.length, 4, 'browsing whole-library drawers does not duplicate already active people');
    await page.waitForTimeout(160); await page.screenshot({ path: path.join(shots, 'v1.2-cast-worldbook.png') });

    // Manual actor brings the roster to five; default/bulk/override model bindings stay per-actor.
    await page.click('[data-cast-tab="manual"]');
    await page.fill('[data-cast="manual-name"]', '周砚');
    await page.fill('[data-cast="manual-description"]', '负责登记簿的夜班抄写员，习惯把异常写进只有自己看得懂的暗码。');
    await page.fill('[data-cast="manual-personality"]', '好奇、克制、爱记笔记');
    await page.fill('[data-cast="manual-scenario"]', '独自在档案馆后厅整理旧档。');
    await page.click('[data-action="cast-add-manual"]');
    await waitUntil(async () => (await castSnapshot()).items.length === 5, 6000, 70, 'manual actor appears');
    snap = await castSnapshot(); const manual = snap.items.find((a) => a.kind === 'manual'); assert.equal(manual.name, '周砚'); assert.equal(manual.enabled, true);
    await page.waitForFunction(() => document.querySelectorAll('.v-cast-select:checked').length === 5);
    assert.equal(await page.locator('.v-cast-select:checked').count(), 5, 'all five active actors are checked for bulk binding');
    // Default model is editable here and every actor follows it until an override exists.
    await page.selectOption('[data-cast="default-config"]', cfgAlt.id);
    await waitUntil(async () => (await api('/api/settings')).stage.roleRoutes.character.configId === cfgAlt.id, 5000, 80, 'default config switched');
    await page.selectOption('[data-cast="default-config"]', cfgDefault.id);
    await waitUntil(async () => (await api('/api/settings')).stage.roleRoutes.character.configId === cfgDefault.id, 5000, 80, 'default config restored');
    // Bulk assign one model to all checked actors, then clear all overrides back to the default model.
    await page.selectOption('[data-cast="bulk-config"]', cfgAlt.id); await page.click('[data-action="cast-bind-selected"]');
    await waitUntil(async () => { const x = await castSnapshot(); return x.items.length === 5 && x.items.every((a) => a.configId === cfgAlt.id); }, 6000, 80, 'bulk bind all five');
    await page.selectOption('[data-cast="bulk-config"]', ''); await page.click('[data-action="cast-bind-selected"]');
    await waitUntil(async () => { const x = await castSnapshot(); return x.items.length === 5 && x.items.every((a) => !a.configId); }, 6000, 80, 'bulk follow default');
    // One character gets its own model.
    await page.selectOption('.v-cast-actor[data-actor-id="actor-b"] .v-cast-actor-model', cfgAlt.id);
    snap = await waitUntil(async () => { const x = await castSnapshot(); return x.items.find((a) => a.id === 'actor-b')?.configId === cfgAlt.id ? x : null; }, 6000, 80, 'actor-b own model');
    assert.equal(snap.counts.independentModels, 1);
    assert.deepEqual(snap.items.filter((a) => a.configId).map((a) => a.id), ['actor-b'], 'only actor-b has an independent model');
    assert.equal(snap.items.find((a) => a.id === 'actor-a').configId, null); assert.equal(snap.items.find((a) => a.id === manual.id).configId, null);
    // Return to single-card search for the final overview screenshot; the active roster is unchanged.
    await page.click('[data-cast-tab="cards"]'); await page.fill('[data-cast="card-query"]', '旧港主卡'); await page.click('[data-action="cast-search-cards"]');
    await page.waitForSelector('[data-card-result-id="main-card"]'); await page.click('[data-card-result-id="main-card"]');
    await page.waitForFunction(() => { const el = document.querySelector('[data-testid="card-detail"]'); return !!el && el.innerText.includes('旧港主卡') && !!el.querySelector('.v-card-linked-character[data-actor-id="wb-entry-person"]'); });
    assert.equal(await page.locator('[data-testid="card-detail"]').count(), 1);
    assert.ok(await page.locator('.v-card-linked-book[data-book-id="' + mainBook.id + '"].active').count(), '最终概览展示角色卡与其关联世界书人物，不表示卡本身被启用');
    assert.equal((await castSnapshot()).items.length, 5, 'viewing a card again does not change the five-actor roster');
    const castPage = page.locator('.v-cast-page'); await castPage.evaluate((el) => { el.scrollTop = 0; });
    await page.waitForTimeout(300); await page.screenshot({ path: path.join(shots, 'v1.2-cast.png') });
    actorOutputs[manual.id] = { intent: 'act', action: '翻开潮湿的登记簿', emotion: 'calm', duration: 1 };
  });

  await step('开场向导：紧凑可搜索主卡、净化后的可读开场预览、四位演员默认全勾、保存快照', async () => {
    // Rich HTML is already in the library from creation; update it again via the exposed catalog store action (PATCH + in-memory replace) before the wizard reads it.
    const patchedMain = await page.evaluate((rich) => window.__itavern.catalog.updateCharacter('main-card', { firstMes: rich }), RICH_OPENING);
    assert.equal(patchedMain.firstMes, RICH_OPENING, 'library source keeps rich HTML for defensive rendering');
    await page.waitForFunction(() => window.__itavern.catalog.characters.some((c) => c.id === 'main-card' && c.firstMes.includes('<script>')), null, { timeout: 6000 });
    await goTab('stage'); await page.waitForSelector('.v-card-stage');
    await page.click('.v-card-aside [data-action="card-new"]'); await page.waitForSelector('.v-card-dialog');
    const dialog = page.locator('.v-card-dialog');
    // Wizard header: typography says 主卡 (never 主卡世界树) and the close control is contained/aligned inside the dialog header.
    const closeFacts = await dialog.evaluate((el) => {
      const header = el.querySelector('header'); const close = el.querySelector('[data-action="card-wizard-close"]'); if (!header || !close) return null;
      const d = el.getBoundingClientRect(); const h = header.getBoundingClientRect(); const c = close.getBoundingClientRect(); const s = getComputedStyle(close);
      return { dialog: { left: d.left, top: d.top, right: d.right, bottom: d.bottom }, header: { left: h.left, top: h.top, right: h.right, bottom: h.bottom }, close: { left: c.left, top: c.top, right: c.right, bottom: c.bottom, width: c.width, height: c.height }, position: s.position, visibility: s.visibility, display: s.display };
    });
    assert.ok(closeFacts, 'wizard exposes header close control');
    assert.equal(closeFacts.position, 'static', 'close button participates in header alignment rather than floating/absolute positioning'); assert.notEqual(closeFacts.display, 'none'); assert.equal(closeFacts.visibility, 'visible');
    assert.ok(closeFacts.close.width >= 24 && closeFacts.close.height >= 24, 'close button keeps a usable target'); assert.ok(Math.abs(closeFacts.close.width - closeFacts.close.height) <= 1, 'close target is round/square');
    assert.ok(closeFacts.close.left >= closeFacts.dialog.left && closeFacts.close.right <= closeFacts.dialog.right && closeFacts.close.top >= closeFacts.dialog.top && closeFacts.close.bottom <= closeFacts.dialog.bottom, 'close control stays fully inside dialog bounds');
    assert.ok(closeFacts.close.right <= closeFacts.header.right && closeFacts.close.right >= closeFacts.header.right - 40, 'close control is aligned to the header right padding'); assert.ok(closeFacts.close.top >= closeFacts.header.top && closeFacts.close.bottom <= closeFacts.header.bottom, 'close control is vertically contained in the header');
    assert.equal(await page.locator('.v-card-dialog [data-action="card-wizard-close"]').getAttribute('aria-label'), '关闭');
    // v1.5/1.6: no prefilled act/scene/player defaults and no seed-like placeholders; every story-setting field starts truly empty.
    const blankStoryFields = ['title', 'sceneTitle', 'location', 'timeLabel', 'playerName', 'playerDescription', 'sceneDescription'];
    for (const name of blankStoryFields) {
      const field = page.locator(`.v-card-dialog [name="${name}"]`); assert.equal(await field.count(), 1, `wizard exposes one ${name} field`);
      assert.equal(await field.inputValue(), '', `${name} must start blank, not prefilled with story defaults`);
      const placeholder = await field.getAttribute('placeholder');
      assert.ok(placeholder === null || placeholder === '', `${name} must not carry an old default/placeholder; got ${placeholder}`);
    }
    const wizardText = await dialog.innerText();
    assert.ok(wizardText.includes('全部可选 · 留空即不写入'), `wizard should explain that all story settings are optional; got: ${wizardText.slice(0, 500)}`);
    assert.equal(wizardText.includes('主卡世界树'), false, 'wizard must label the primary card as 主卡, never 主卡世界树');
    assert.ok(wizardText.includes('主卡'), 'wizard still labels the primary-card picker as 主卡');
    const visibleWorldOptions = page.locator('.v-card-world-option:visible');
    await visibleWorldOptions.first().waitFor({ state: 'visible' });
    const initialWorldCount = await visibleWorldOptions.count();
    assert.ok(initialWorldCount >= 1 && initialWorldCount <= 3, `world picker should be compact; visible options=${initialWorldCount}`);
    const initialWorldOrder = await visibleWorldOptions.evaluateAll((els) => els.map((el) => el.getAttribute('data-card-id')));
    const initialCatalogOrder = await page.evaluate(() => window.__itavern.catalog.characters.map((c) => c.id));
    assert.deepEqual(initialWorldOrder, initialCatalogOrder.slice(0, visibleWorldOptions.length), 'wizard initially follows catalog order');
    const allWorldOptions = page.locator('.v-card-world-option');
    for (let i = 0; i < await allWorldOptions.count(); i += 1) assert.equal(await allWorldOptions.nth(i).locator('p').count(), 0, 'compact world options do not render description paragraphs');
    for (let i = 0; i < initialWorldCount; i += 1) {
      const option = visibleWorldOptions.nth(i); const box = await option.boundingBox();
      assert.ok(box && box.height > 0 && box.height < 90, `each world option must be compact (<90px), got ${box?.height}`);
      assert.equal(await option.locator('p').count(), 0);
    }
    const worldSearch = page.locator('[data-wizard="world-search"]'); await worldSearch.waitFor({ state: 'visible' });
    await worldSearch.fill('旧港主卡');
    await waitUntil(async () => (await visibleWorldOptions.count()) === 1, 5000, 50, 'wizard search narrows to main card only');
    assert.equal(await visibleWorldOptions.first().getAttribute('data-card-id'), 'main-card');
    assert.ok((await visibleWorldOptions.first().innerText()).includes('旧港主卡'));
    await worldSearch.fill('');
    await waitUntil(async () => (await visibleWorldOptions.count()) === 3, 5000, 50, 'clearing search restores all three library cards');
    const restoredWorldOrder = await visibleWorldOptions.evaluateAll((els) => els.map((el) => el.getAttribute('data-card-id')));
    assert.deepEqual([...restoredWorldOrder].sort(), ['actor-a', 'actor-b', 'main-card']);
    assert.deepEqual(restoredWorldOrder, initialWorldOrder, 'clearing search restores original catalog order');
    // v1.6: selecting a later card must not promote it to the first slot in the picker or mutate catalog order.
    const actorBIndexBefore = restoredWorldOrder.indexOf('actor-b'); assert.ok(actorBIndexBefore > 0, `actor-b starts as a later card in the picker; order=${restoredWorldOrder}`);
    const catalogBeforeSelection = await page.evaluate(() => window.__itavern.catalog.characters.map((c) => c.id));
    await page.locator('.v-card-world-option[data-card-id="actor-b"] input[type="radio"]').check();
    assert.equal(await page.locator('.v-card-world-option[data-card-id="actor-b"] input[type="radio"]').isChecked(), true, 'later card can be selected');
    const orderAfterActorB = await visibleWorldOptions.evaluateAll((els) => els.map((el) => el.getAttribute('data-card-id')));
    assert.deepEqual(orderAfterActorB, restoredWorldOrder, 'selecting actor-b must not reorder the world-card picker');
    assert.equal(orderAfterActorB.indexOf('actor-b'), actorBIndexBefore, 'actor-b remains in its original picker index after selection');
    assert.deepEqual(await page.evaluate(() => window.__itavern.catalog.characters.map((c) => c.id)), catalogBeforeSelection, 'selecting a later card never mutates catalog order');
    await page.locator('.v-card-world-option[data-card-id="main-card"] input[type="radio"]').check();
    assert.deepEqual(await visibleWorldOptions.evaluateAll((els) => els.map((el) => el.getAttribute('data-card-id'))), restoredWorldOrder, 'reselecting main-card also leaves card order untouched');
    const preview = page.locator('.v-card-primary-preview'); await preview.waitFor({ state: 'visible' });
    await waitUntil(async () => { const t = await preview.innerText(); return t.includes('雨落在钟楼的铜瓦上') && t.includes('你推门而入'); }, 6000, 60, 'sanitized, rendered opening preview with blank player name using 你');
    const previewInfo = await preview.evaluate((el) => ({ text: el.innerText, html: el.innerHTML, styledOrScript: el.querySelectorAll('[style], script').length }));
    for (const raw of ['style=', '<div', '<b>', '<script', 'window.__bad', '{{user}}']) assert.equal(previewInfo.text.includes(raw), false, `preview visible text must not expose raw "${raw}"`);
    assert.equal(previewInfo.text.includes('旅人'), false, 'blank playerName must not fall back to the old 旅人 default in the preview');
    assert.equal(previewInfo.styledOrScript, 0, 'preview must not contain injected styled elements or scripts');
    assert.equal(previewInfo.html.includes('style='), false, 'preview markup must not preserve the injected red style');
    assert.equal(previewInfo.html.includes('<script'), false, 'preview markup must not preserve the injected script');
    assert.equal(await page.evaluate(() => typeof window.__bad), 'undefined', 'script in rich preview must never execute');
    await waitUntil(async () => (await page.locator('.v-card-actor-option').count()) === 5, 6000, 60, 'five active actors offered for the new show');
    await page.waitForTimeout(180); await page.screenshot({ path: path.join(shots, 'v1.2-wizard.png') });
    const opts = page.locator('.v-card-actor-option');
    for (const id of ['actor-a', 'actor-b', 'wb-entry-person', 'wb-entry-b-person']) assert.ok(await page.locator(`.v-card-actor-option[data-actor-id="${id}"]`).count());
    const manual = (await castSnapshot()).items.find((a) => a.kind === 'manual'); assert.ok(await page.locator(`.v-card-actor-option[data-actor-id="${manual.id}"]`).count());
    assert.equal(await page.locator('.v-card-actor-option input:checked').count(), 5, 'all enabled actors checked by default');
    await page.locator('.v-card-actor-option[data-actor-id="wb-entry-b-person"] input').uncheck();
    assert.equal(await page.locator('.v-card-actor-option input:checked').count(), 4, 'secondary worldbook actor can be unchecked independently');
    assert.equal(await page.locator('.v-card-actor-option[data-actor-id="wb-entry-b-person"] input').isChecked(), false);
    const guide = await dialog.innerText();
    assert.ok(guide.includes('主卡') && guide.includes('角色独享') && guide.includes('默认全卡'), 'wizard still explains the primary-card source and model names');
    assert.equal(guide.includes('主卡世界树'), false, 'wizard copy no longer calls the primary card 主卡世界树');
    assert.equal(await page.locator('.v-card-dialog [name="title"]').inputValue(), '', 'title stays blank after selecting actors; the session uses its generated card-name title');
    await page.click('[data-action="card-create-submit"]');
    await page.waitForSelector('.v-story-card'); await page.waitForFunction(() => window.__itavern.worldStage.runtime.status === 'waiting_player' && window.__itavern.worldStage.activeId);
    const sid = await page.evaluate(() => window.__itavern.worldStage.activeId); const s = await api(`/api/stage/sessions/${sid}`);
    assert.equal(s.config.engine, 'world'); assert.equal(s.config.worldTree.cardId, 'main-card'); assert.equal(s.config.worldTree.name, '旧港主卡');
    assert.equal(s.title, '旧港主卡', 'blank title + blank sceneTitle auto-titles the session with the card name only');
    for (const key of ['title', 'location', 'timeLabel', 'description']) assert.equal(s.config.scene[key], '', `blank wizard writes no default scene.${key}`);
    assert.equal(s.config.player.name, '', 'blank wizard writes no default player name'); assert.equal(s.config.player.description, '', 'blank wizard writes no default player description');
    const createdWorld = s.state?.sim || (await api(`/api/stage/sessions/${sid}/world`)).world; assert.ok(createdWorld, 'new session has a structured world snapshot');
    assert.equal(createdWorld.clock.startLabel, '', 'world clock startLabel stays raw-empty when no timeLabel was provided');
    assert.equal(createdWorld.environment.label, '第0刻', 'empty clock startLabel yields the raw tick label, not a seeded calendar/act time');
    assert.equal(createdWorld.scene.title, '', 'world scene title stays empty rather than a generic act name');
    const opening = s.config.worldTree.openingText;
    assert.ok(opening.includes('雨落在钟楼的铜瓦上') && opening.includes('你推门而入'), 'new session snapshots a readable opening with blank-player macro rendered as 你'); assert.equal(opening.includes('{{user}}'), false);
    assert.equal(opening.includes('旅人'), false, 'opening must not use the removed default player name 旅人');
    for (const raw of ['<div', 'style=', '<b>', '<script', 'window.__bad']) assert.equal(opening.includes(raw), false, `new session opening snapshot must be plain text without "${raw}"`);
    assert.equal(s.config.cast.length, 4); assert.equal(s.config.cast.some((c) => c.id === 'main-card'), false);
    const b = s.config.cast.find((c) => c.id === 'actor-b'); assert.equal(b.firstMes, ''); assert.equal(b.systemPrompt, ''); assert.equal(b.scenario, ''); assert.equal(b.extensionOnly, true); assert.ok(b.description.includes('守夜人'));
    const wb = s.config.cast.find((c) => c.id === 'wb-entry-person'); assert.equal(wb.name, '顾临'); assert.equal(wb.sourceKind, 'worldbook');
    assert.ok(s.config.cast.find((c) => c.id === manual.id).description.includes('抄写员'));
    const titles = s.config.lore.map((e) => e.title); assert.ok(titles.includes('人物｜顾临') && titles.includes('旧港规则') && titles.includes('人物｜坊间传闻')); assert.equal(titles.includes('人物｜副卡人物'), false); assert.equal(titles.includes('副卡私密世界规则'), false);
    assert.equal(JSON.stringify(s.config).includes('副卡私密设定'), false); assert.equal(JSON.stringify(s.config).includes('副卡开场不该出现'), false); assert.equal(JSON.stringify(s.config).includes('副卡独占'), false);
    assert.equal(s.config.actorRoutes['actor-b'].model, 'mock-b'); assert.equal(s.config.actorRoutes['actor-a'].model, 'mock-a'); assert.equal(s.config.actorRoutes[manual.id].model, 'mock-a'); assert.equal(s.config.actorRoutes['wb-entry-person'].model, 'mock-a');
    assert.equal(s.config.actorRoutes['actor-b'].configId, cfgAlt.id); assert.equal(s.config.actorRoutes['actor-a'].configId, cfgDefault.id);
  });

  await step('新建后空闲节奏与净化开场；手动推进一刻仅由导演选中的两名角色行动并提交正典', async () => {
    await page.waitForFunction(() => window.__itavern.worldStage.events.some((e) => e.type === 'scene.open'));
    await waitUntil(async () => { const t = await page.locator('.v-story-card').innerText(); return t.includes('雨落在钟楼的铜瓦上') && t.includes('你推门而入'); }, 6000, 70, 'sanitized readable opening rendered with 你');
    const openingCardText = await page.locator('.v-story-card').innerText();
    for (const raw of ['style=', '<div', '<b>', '<script', 'window.__bad', '{{user}}']) assert.equal(openingCardText.includes(raw), false, `story card opening must be readable plain text without raw "${raw}"`);
    for (const removed of ['旅人', '第一幕', '当前剧情', '旧港档案馆', '夜 · 十一点', '雨声漫过石阶']) assert.equal(openingCardText.includes(removed), false, `story card opening must not contain removed default wording "${removed}"`);
    const sidebarItem = page.locator('.v-card-session').first();
    assert.equal((await sidebarItem.locator('strong').innerText()).trim(), '旧港主卡', 'sidebar displays the card-name-only generated title, stripped of any generic act suffix');
    const sidebarMeta = (await sidebarItem.locator('small').innerText()).trim();
    assert.ok(sidebarMeta.startsWith('刻度 0 · '), `sidebar subtitle should show raw clock progress instead of 开场; got: ${sidebarMeta}`);
    assert.equal(/第一幕|第二幕|当前剧情|开场|第1日|大厅/.test(sidebarMeta), false, `sidebar subtitle must not restore generic act/default wording; got: ${sidebarMeta}`);
    assert.equal(/第一幕|第二幕|当前剧情|开场/.test(await page.locator('.v-card-sessions').innerText()), false, 'sidebar story list exposes no generic act/default title');
    assert.equal(await sidebarItem.locator('*').filter({ hasText: '第一幕' }).count(), 0);
    assert.equal(await page.locator('.v-story-body [style], .v-story-body script').count(), 0, 'opening must not inject styled or executable markup into the story card');
    assert.equal(await page.evaluate(() => typeof window.__bad), 'undefined', 'rich source script must never run in the story card');
    assert.equal(await page.locator('.v-card-stage img').count(), 0, 'no portrait/image blocks in the default card shell');
    assert.equal(await page.locator('.v-card-head img').count(), 0, 'header has no images');
    assert.equal(await page.locator('.v-story-card').count(), 1); assert.equal(await page.locator('.v-card-stage .v-stage-actor, .v-card-stage .v-world-beat, .v-card-stage .v-world-timeline, .v-card-stage .v-stage-window').count(), 0);
    await assertPracticalShell('opening show screen');
    await assertCompactTopbar('opening', '等待你的行动');
    await assertWaitingFooterControls('opening', { replay: false });
    const pacingStatus = page.locator('.v-card-composer [data-testid="card-pacing-status"]');
    assert.equal((await pacingStatus.innerText()).trim(), '每刻 10 分钟 · 间隔 30 秒', 'idle footer readout shows default pacing');
    const sid = await page.evaluate(() => window.__itavern.worldStage.activeId);
    const initialPacing = await api(`/api/stage/sessions/${sid}/pacing`);
    assert.equal(initialPacing.defaultsSource, 'stage.runtime'); assert.deepEqual(initialPacing.defaults, { tickIntervalSeconds: 30, tickMinutes: 10 }, 'runtime exposes 30s interval / 10 story-minutes defaults');
    assert.equal(initialPacing.pacing.auto, false); assert.equal(initialPacing.pacing.phase, 'idle'); assert.equal(initialPacing.pacing.tickIntervalSeconds, 30); assert.equal(initialPacing.pacing.tickMinutes, 10); assert.equal(initialPacing.pacing.nextTickAt, null); assert.equal(initialPacing.pacing.lastTickAt, null); assert.equal(initialPacing.pacing.lastSelection, null);
    const initialSession = await api(`/api/stage/sessions/${sid}`); assert.equal(initialSession.status, 'waiting_player'); assert.equal(initialSession.worldTick, 0); assert.equal(initialSession.state?.pacing?.auto, false); assert.equal(initialSession.state?.pacing?.phase, 'idle');
    const initialWorld = (await api(`/api/stage/sessions/${sid}/world`)).world; assert.ok(initialWorld?.characters);
    trace.sid = sid; trace.manualId = (await castSnapshot()).items.find((a) => a.kind === 'manual').id;
    const toastClose = page.locator('.v-toast button[aria-label="关闭提示"]'); if (await toastClose.count()) await toastClose.click();
    await page.waitForTimeout(200); await page.screenshot({ path: path.join(shots, 'v1.3-card-opening.png') });

    // Manual one-tick: the mock director chooses only two of the four actors; the others must never be called.
    const partialNarrative = '灯芯轻响，顾临把钟楼湿冷的木阶扫开一道痕。';
    mode.chunks = [partialNarrative]; mode.delay = 350; directorCasting = ['actor-a', 'wb-entry-person'];
    const manualReqStart = reqs.length;
    await page.locator('.v-card-composer [data-action="card-manual-tick"]').click();
    await waitUntil(async () => (await pacingStatus.innerText()).includes('正在推进一刻'), 3000, 20, 'manual in-flight footer readout');
    await waitUntil(async () => (await page.locator('.v-card-head.v-card-topbar .v-card-status').innerText()).includes('多模型推进中'), 3000, 20, 'manual in-flight topbar status');
    assert.equal(await page.locator('.v-card-composer [data-action="card-manual-tick"]').count(), 0, 'manual control hidden while the tick runs'); assert.equal(await page.locator('.v-card-composer [data-action="card-auto-stop"]').count(), 1, 'stop control is offered while a manual tick is in flight');
    await page.waitForFunction(({ text, tick }) => { const w = window.__itavern.worldStage; return w.runtime.status === 'waiting_player' && Number(w.runtime.tick ?? 0) >= tick && w.events.some((e) => e.type === 'narrative.committed' && e.payload?.text === text); }, { text: partialNarrative, tick: 1 }, { timeout: 15000 });
    await waitUntil(async () => (await page.locator('.v-story-card').innerText()).includes(partialNarrative), 6000, 60, 'partial-cast narrative rendered in the single card');
    const partial = await canonicalSnapshot(sid);
    assert.equal(partial.status, 'waiting_player'); assert.equal(partial.tick, 1); assert.equal(partial.s.state?.pacing?.auto, false); assert.equal(partial.s.state?.pacing?.phase, 'idle'); assert.equal(partial.s.state?.pacing?.nextTickAt, null);
    assert.equal(partial.pacing.auto, false); assert.equal(partial.pacing.phase, 'idle'); assert.equal(partial.pacing.nextTickAt, null);
    assert.equal(partial.pacing.lastSelection?.source, 'director', 'casting came from the director model'); assert.deepEqual([...(partial.pacing.lastSelection?.actorIds || [])].sort(), ['actor-a', 'wb-entry-person'].sort(), 'director model decided the two acting characters');
    const partialCalls = (await api(`/api/stage/sessions/${sid}/calls`)).items;
    trace.partialCallIds = new Set(partialCalls.map((c) => c.id ?? c.callId));
    assert.deepEqual(partialCalls.map((c) => c.role).sort(), ['character', 'character', 'director', 'narrator'], 'ledger contains only two character calls + one director + one narrator');
    const partialChars = partialCalls.filter((c) => c.role === 'character'); assert.deepEqual(partialChars.map((c) => c.actorId).sort(), ['actor-a', 'wb-entry-person'].sort(), 'only director-selected characters called'); assert.ok(partialChars.every((c) => c.status === 'ok'));
    assert.equal(partialCalls.filter((c) => c.role === 'director').length, 1, 'exactly one director call'); assert.equal(partialCalls.filter((c) => c.role === 'narrator').length, 1, 'exactly one narrator call');
    assert.equal(partialCalls.some((c) => ['actor-b', trace.manualId].includes(c.actorId)), false, 'unselected characters have no calls in the ledger');
    const partialReqs = reqs.slice(manualReqStart);
    assert.equal(partialReqs.filter((r) => r.role === 'director').length, 1, 'upstream received one director request'); assert.equal(partialReqs.filter((r) => r.role === 'narrator').length, 1, 'upstream received one narrator request');
    assert.deepEqual(partialReqs.filter((r) => r.role === 'character').map((r) => r.actor).sort(), ['actor-a', 'wb-entry-person'].sort(), 'upstream character calls equal the director cast'); assert.equal(partialReqs.some((r) => r.role === 'character' && [ 'actor-b', trace.manualId ].includes(r.actor)), false, 'actor-b and manual actor were never invoked');
    const actedNow = await page.evaluate(() => window.__itavern.worldStage.events.filter((e) => e.type === 'character.acted').map((e) => e.actorId || e.payload?.actorId));
    assert.deepEqual([...new Set(actedNow)].sort(), ['actor-a', 'wb-entry-person'].sort(), 'only selected actors acted in canonical events');
    const partialWorld = (await api(`/api/stage/sessions/${sid}/world`)).world;
    for (const id of ['actor-b', trace.manualId]) { assert.equal(partialWorld.characters[id].lastAction, initialWorld.characters[id].lastAction, `unselected ${id} lastAction stays unchanged`); assert.equal(partialWorld.characters[id].updatedSeq, initialWorld.characters[id].updatedSeq, `unselected ${id} world state stays unchanged`); }
    const partialCard = await page.locator('.v-story-card').innerText(); assert.ok(partialCard.includes(partialNarrative)); assert.equal(partialCard.includes('雨落在钟楼的铜瓦上'), false, 'opening gives way to latest narrative in same card');
    await assertCompactTopbar('after partial manual tick', '等待你的行动');
    await assertWaitingFooterControls('after partial manual tick');
    assert.equal((await pacingStatus.innerText()).trim(), '每刻 10 分钟 · 间隔 30 秒', 'footer returns to idle readout after manual commit'); assert.equal(await page.locator('.v-card-composer [data-action="card-auto-stop"]').count(), 0);
  });

  await step('玩家行动立即推进：全四位导演选角、同一张卡流式续写、正典/账本/上游请求与逐角色模型溯源', async () => {
    const sid = await page.evaluate(() => window.__itavern.worldStage.activeId);
    directorCasting = ['actor-a', 'actor-b', 'wb-entry-person', trace.manualId]; mode.chunks = [...CHUNKS]; mode.delay = 200;
    const committedBefore = await page.evaluate(() => window.__itavern.worldStage.events.filter((e) => e.type === 'narrative.committed').length); assert.equal(committedBefore, 1, 'one prior partial manual tick is canonical');
    trace.fullReqStart = reqs.length;
    await page.fill('#card-story-input', '我把湿伞靠在门边，看向柜台后的沈知微。'); await page.click('[data-action="card-act"]');
    await page.waitForFunction((before) => { const s = window.__itavern.worldStage; return !!s.draft && s.draft.text.length > 0 && s.events.filter((e) => e.type === 'narrative.committed').length === before && s.runtime.status === 'running'; }, committedBefore, { timeout: 6000 });
    const draft = await page.evaluate(() => ({ text: window.__itavern.worldStage.draft.text, status: window.__itavern.worldStage.runtime.status }));
    assert.equal(draft.status, 'running'); assert.ok(narrativeText.startsWith(draft.text));
    assert.equal(await page.locator('.v-story-card.is-streaming').count(), 1); assert.equal(await page.locator('.v-story-card').count(), 1);
    const during = await page.locator('.v-story-card').innerText(); assert.ok(during.includes(draft.text), 'streamed draft is written into the same story card');
    for (const raw of ['style=', '<div', '<b>', '<script']) assert.equal(during.includes(raw), false, `streaming card remains plain narrative without raw "${raw}"`);
    await waitUntil(async () => (await page.locator('[data-testid="card-pacing-status"]').innerText()).includes('正在推进一刻'), 3000, 20, 'player-driven tick shows manual in-flight readout');
    await assertCompactTopbar('while streaming', '多模型推进中');
    await page.waitForFunction(({ expected, before }) => { const s = window.__itavern.worldStage; return s.runtime.status === 'waiting_player' && s.events.filter((e) => e.type === 'narrative.committed').length > before && s.events.some((e) => e.type === 'narrative.committed' && e.payload.text === expected); }, { expected: narrativeText, before: committedBefore }, { timeout: 15000 });
    await waitUntil(async () => (await page.locator('.v-story-card').innerText()).includes(narrativeText), 5000, 70, 'final narrative rendered');
    assert.equal(await page.locator('.v-story-card').count(), 1); assert.equal(await page.locator('.v-story-card.is-streaming').count(), 0); assert.equal(await page.locator('.v-card-stage img, .v-card-stage .v-world-beat, .v-card-stage .v-world-timeline').count(), 0);
    const finalCard = await page.locator('.v-story-card').innerText(); assert.ok(finalCard.includes(narrativeText)); assert.equal(finalCard.includes('雨落在钟楼的铜瓦上'), false, 'opening gives way to the latest narrative in the same card, not an appended floor');
    assert.equal(finalCard.includes('style='), false); assert.equal(finalCard.includes('<div'), false);
    await assertCompactTopbar('after the committed beat', '等待你的行动');
    await assertPracticalShell('waiting show screen');
    const kicker = await page.locator('.v-story-kicker').innerText();
    assert.ok(kicker.includes('同时决策') || ['沈知微', '陆闻舟', '顾临', '周砚'].some((name) => kicker.includes(name)), `group-beat kicker should describe simultaneous decision or name the actors; got: ${kicker}`);
    await assertWaitingFooterControls('after the committed beat');
    await page.waitForTimeout(250); await page.screenshot({ path: path.join(shots, 'v1.3-card-waiting.png') });
    const s = await api(`/api/stage/sessions/${sid}`); assert.equal(s.status, 'waiting_player'); assert.equal(s.worldTick, 2, 'partial manual tick 1 + full-cast player tick 2');
    assert.equal(s.state?.pacing?.auto, false); assert.equal(s.state?.pacing?.phase, 'idle'); assert.equal(s.state?.pacing?.nextTickAt, null);
    assert.deepEqual([...(s.state?.pacing?.lastSelection?.actorIds || [])].sort(), ['actor-a', 'actor-b', 'wb-entry-person', trace.manualId].sort(), 'director selected all four for the player-driven tick'); assert.equal(s.state?.pacing?.lastSelection?.source, 'director');
    assert.equal((await page.locator('[data-testid="card-pacing-status"]').innerText()).trim(), '每刻 10 分钟 · 间隔 30 秒');
    assert.equal(s.config.provenance.character.promptVersion, 'show.character.v2'); assert.equal(s.config.provenance.narrator.promptVersion, 'show.narrator.v3');
    const manualId = trace.manualId;
    const allCalls = (await api(`/api/stage/sessions/${sid}/calls`)).items; const calls = allCalls.filter((c) => !trace.partialCallIds.has(c.id ?? c.callId));
    assert.equal(allCalls.length, 10, 'ledger has 4 calls from partial tick + 6 from full-cast tick'); assert.equal(calls.length, 6, 'full-cast tick owns exactly four character calls + one director + one narrator');
    assert.deepEqual(calls.map((c) => c.role).sort(), ['character', 'character', 'character', 'character', 'director', 'narrator']);
    const okChars = calls.filter((c) => c.role === 'character' && c.status === 'ok'); assert.equal(okChars.length, 4);
    const cmap = Object.fromEntries(okChars.map((c) => [c.actorId, c]));
    assert.deepEqual(Object.keys(cmap).sort(), ['actor-a', 'actor-b', 'wb-entry-person', manualId].sort());
    assert.deepEqual([cmap['actor-b'].configId, cmap['actor-b'].model], [cfgAlt.id, 'mock-b']); assert.deepEqual([cmap['actor-a'].configId, cmap['actor-a'].model], [cfgDefault.id, 'mock-a']); assert.equal(cmap['wb-entry-person'].configId, cfgDefault.id); assert.equal(cmap[manualId].configId, cfgDefault.id);
    assert.equal(cmap['actor-b'].configVersion, s.config.actorProvenance['actor-b'].configVersion, 'ledger tracks independent actor provenance');
    const narr = calls.filter((c) => c.role === 'narrator' && c.status === 'ok'); assert.equal(narr.length, 1); assert.equal(narr[0].configId, cfgDefault.id);
    const fullDirector = calls.filter((c) => c.role === 'director'); assert.equal(fullDirector.length, 1); assert.equal(fullDirector[0].status, 'ok'); assert.equal(fullDirector[0].configId, cfgDefault.id);
    const tickReqs = reqs.slice(trace.fullReqStart);
    assert.equal(tickReqs.filter((r) => r.role === 'director').length, 1, 'player input tick requests director once'); assert.equal(tickReqs.filter((r) => r.role === 'narrator').length, 1);
    assert.deepEqual(tickReqs.filter((r) => r.role === 'character').map((r) => r.actor).sort(), ['actor-a', 'actor-b', 'wb-entry-person', manualId].sort(), 'all four director-selected actors called for player action');
    const reqB = tickReqs.find((r) => r.role === 'character' && r.actor === 'actor-b'); const reqA = tickReqs.find((r) => r.role === 'character' && r.actor === 'actor-a'); const reqN = tickReqs.find((r) => r.role === 'narrator');
    assert.equal(reqB.payload.model, 'mock-b'); assert.equal(reqA.payload.model, 'mock-a'); assert.equal(reqN.payload.stream, true);
    const sysB = reqB.payload.messages[0].content; const sysN = reqN.payload.messages[0].content; const sysA = reqA.payload.messages[0].content;
    assert.ok(sysB.includes('守夜人')); assert.equal(sysB.includes('副卡开场不该出现'), false); assert.equal(sysB.includes('副卡独占系统提示'), false); assert.equal(sysB.includes('副卡独占设定'), false);
    assert.ok(sysA.includes('问答助手') && sysA.includes('不要把推动剧情的责任交还玩家') || sysA.includes('主动做出具体、可结算的行动')); assert.ok(sysA.includes('遇到信息歧义时') && sysA.includes('先行动'));
    assert.ok(sysN.includes('主卡「旧港主卡」') && sysN.includes('唯一主来源'), 'narrator prompt identifies the primary card as the sole source of setting/tone'); assert.equal(sysN.includes('副卡私密设定'), false); assert.equal(sysN.includes('副卡开场不该出现'), false); assert.ok(sysN.includes('不要把推动剧情的责任用提问丢回给玩家')); assert.equal(sysN.includes('主卡世界树'), false, 'narrator prompt uses current 主卡 wording, not removed 主卡世界树 label');
    assert.equal(allCalls.some((c) => JSON.stringify(c).includes('sk-card-')), false, 'ledger never leaks keys');
    assert.deepEqual(await api('/api/sessions').then((x) => x.items), [], 'classic sessions remain isolated');
  });

  await step('后台：默认推进调度可保存0.3秒/7分钟并回显导演选角；其余状态/时间线/记忆/用量视图只读', async () => {
    const manualId = trace.manualId; const sid = trace.sid;
    const openBackstage = page.locator('.v-card-head.v-card-topbar [data-action="card-open-backstage"]');
    assert.equal(await page.locator('[data-testid="backstage"]').count(), 0, 'Backstage drawer is closed initially');
    await openBackstage.click();
    const drawer = page.locator('[data-testid="backstage"]'); await drawer.waitFor({ state: 'visible' });
    assert.equal(await page.locator('[data-testid="backstage"]').count(), 1);
    assert.equal(await openBackstage.getAttribute('aria-expanded'), 'true');
    assert.ok((await drawer.getAttribute('aria-label')).includes('剧情后台'));
    const headText = await drawer.locator('.v-backstage-head').innerText();
    assert.ok(headText.includes('调度可编辑') && headText.includes('向量重建') && headText.includes('补算可操作') && headText.includes('其余只读'), `Backstage header should distinguish editable pacing/vector maintenance from read-only analytics; got: ${headText}`);
    assert.equal((await drawer.locator('.v-backstage-heading-title').innerText()).trim(), '剧情后台');
    assert.equal((await drawer.locator('.v-backstage-show-title').innerText()).trim(), '旧港主卡', 'Backstage header shows the cleaned card-name-only story title');
    for (const removed of ['第一幕', '第二幕', '当前剧情', '开场']) assert.equal(headText.includes(removed), false, `Backstage header must not show generic title wording "${removed}"; got: ${headText}`);

    // Pacing is now the default first tab and the only editable view (close + 5 tabs + 3 run buttons + save = 10 buttons; 3 form controls).
    const pacingTab = drawer.locator('[data-backstage-tab="pacing"]');
    await waitUntil(async () => (await pacingTab.getAttribute('aria-selected')) === 'true' && ((await pacingTab.getAttribute('class')) || '').includes('is-active'), 5000, 40, 'pacing tab selected by default');
    const pacingPanel = drawer.locator('[data-testid="pacing-panel"]'); await pacingPanel.waitFor({ state: 'visible' }); assert.equal(await pacingPanel.getAttribute('aria-label'), '推进调度');
    assert.equal(await drawer.locator('.v-backstage-pane-states').count(), 0, 'states pane is not mounted while default pacing tab is active');
    const controls = await drawer.locator('button').evaluateAll((els) => els.map((el) => ({ action: el.getAttribute('data-action'), tab: el.getAttribute('data-backstage-tab'), text: (el.innerText || '').trim(), disabled: el.disabled })));
    assert.equal(controls.length, 10, `pacing Backstage exposes close + five tabs + three run buttons + save; got ${JSON.stringify(controls)}`);
    const byAction = Object.fromEntries(controls.filter((c) => c.action).map((c) => [c.action, c]));
    for (const action of ['backstage-close', 'pacing-auto-start', 'pacing-auto-stop', 'pacing-manual-tick', 'pacing-save']) assert.ok(byAction[action], `Backstage exposes [data-action="${action}"]`);
    assert.deepEqual(Object.keys(byAction).sort(), ['backstage-close', 'pacing-auto-start', 'pacing-auto-stop', 'pacing-manual-tick', 'pacing-save'], 'only pacing controls and close carry data-action');
    assert.deepEqual(controls.filter((c) => c.tab).map((c) => c.tab), ['pacing', 'states', 'timeline', 'memory', 'usage'], 'tabs appear in curated order with pacing first');
    assert.equal(controls.filter((c) => !c.action && !c.tab).length, 0, 'no unlabelled/extra buttons in pacing view');
    assert.equal(byAction['pacing-auto-start'].disabled, false, 'auto-start enabled while idle manual'); assert.equal(byAction['pacing-manual-tick'].disabled, false, 'manual tick enabled while idle'); assert.equal(byAction['pacing-auto-stop'].disabled, true, 'stop disabled while idle manual'); assert.equal(byAction['pacing-save'].disabled, false);
    assert.deepEqual(controls.filter((c) => c.action && c.action.startsWith('pacing-auto') || c.action === 'pacing-manual-tick' || c.action === 'pacing-save').map((c) => c.text), ['启动自动推进', '立即停止', '手动推进一刻', '保存并应用']);
    assert.equal(await drawer.locator('input').count(), 2, 'pacing exposes two numeric inputs'); assert.equal(await drawer.locator('select').count(), 1, 'pacing exposes one interval-unit select'); assert.equal(await drawer.locator('textarea, [contenteditable="true"]').count(), 0);

    // Status/countdown/last selection reflect the just-committed full-cast director tick and current pacing defaults.
    const pacingState = pacingPanel.locator('[data-testid="pacing-state"]'); const pacingCountdown = pacingPanel.locator('[data-testid="pacing-countdown"]'); const pacingSelection = pacingPanel.locator('[data-testid="pacing-selection"]');
    assert.equal((await pacingState.innerText()).trim(), '手动模式 · 已停止'); assert.equal((await pacingCountdown.innerText()).trim(), '未开启自动推进');
    assert.equal(await drawer.locator('.v-backstage-pacing-status').getAttribute('data-pacing-phase'), 'idle'); assert.equal(await drawer.locator('.v-backstage-pacing-status').getAttribute('data-pacing-auto'), 'false');
    assert.ok((await drawer.locator('.v-backstage-pacing-summary').innerText()).includes('每 30 秒推进一刻') && (await drawer.locator('.v-backstage-pacing-summary').innerText()).includes('每刻剧情内前进 10 分钟'));
    assert.equal(await pacingSelection.getAttribute('data-source'), 'director'); const selectionText = await pacingSelection.innerText();
    assert.ok(selectionText.includes('导演模型'), `last selection should credit the director model; got: ${selectionText}`);
    for (const name of ['沈知微', '陆闻舟', '顾临', '周砚']) assert.ok(selectionText.includes(name), `last selection lists actor ${name}; got: ${selectionText}`);
    const intervalInput = pacingPanel.locator('[data-pacing="interval-value"]'); const unitSelect = pacingPanel.locator('[data-pacing="interval-unit"]'); const tickInput = pacingPanel.locator('[data-pacing="tick-minutes"]');
    assert.equal(await intervalInput.inputValue(), '30'); assert.equal(await unitSelect.inputValue(), 'seconds'); assert.equal(await tickInput.inputValue(), '10');
    assert.deepEqual(await unitSelect.locator('option').evaluateAll((els) => els.map((el) => el.value)), ['seconds', 'minutes'], 'interval unit offers seconds/minutes');

    // Save 0.3 seconds and 7 story-minutes; per-session PATCH and global runtime defaults must both update.
    await intervalInput.fill('0.3'); await unitSelect.selectOption('seconds'); await tickInput.fill('7');
    assert.equal(await intervalInput.inputValue(), '0.3'); assert.equal(await tickInput.inputValue(), '7');
    await drawer.locator('[data-action="pacing-save"]').click();
    let savedPacing; await waitUntil(async () => { savedPacing = (await api(`/api/stage/sessions/${sid}/pacing`)).pacing; return savedPacing.auto === false && savedPacing.phase === 'idle' && Math.abs(savedPacing.tickIntervalSeconds - 0.3) < 1e-9 && savedPacing.tickMinutes === 7; }, 6000, 80, 'pacing PATCH persisted on session');
    const settingsPacing = (await api('/api/settings')).stage.runtime; assert.ok(Math.abs(Number(settingsPacing.tickIntervalSeconds) - 0.3) < 1e-9, `global runtime tickIntervalSeconds updated; got ${settingsPacing.tickIntervalSeconds}`); assert.equal(Number(settingsPacing.tickMinutes), 7, 'global runtime tickMinutes updated');
    await waitUntil(async () => (await drawer.locator('.v-backstage-pacing-summary').innerText()).includes('每 0.3 秒推进一刻') && (await drawer.locator('.v-backstage-pacing-summary').innerText()).includes('每刻剧情内前进 7 分钟'), 4000, 60, 'pacing summary updates after save');
    assert.equal(await intervalInput.inputValue(), '0.3'); assert.equal(await unitSelect.inputValue(), 'seconds'); assert.equal(await tickInput.inputValue(), '7', 'saved pacing form remains normalized');
    assert.equal((await pacingState.innerText()).trim(), '手动模式 · 已停止'); assert.equal((await pacingCountdown.innerText()).trim(), '未开启自动推进');
    const afterSaveSession = await api(`/api/stage/sessions/${sid}`); assert.ok(Math.abs(Number(afterSaveSession.state?.pacing?.tickIntervalSeconds) - 0.3) < 1e-9); assert.equal(afterSaveSession.state?.pacing?.tickMinutes, 7, 'session state.pacing mirrors saved pacing'); assert.equal(afterSaveSession.status, 'waiting_player');

    // STATES: explicit tab click; only pacing is editable, so the analytics views expose no inputs/buttons of their own.
    const statesTab = drawer.locator('[data-backstage-tab="states"]'); await statesTab.click();
    await waitUntil(async () => (await statesTab.getAttribute('aria-selected')) === 'true' && ((await statesTab.getAttribute('class')) || '').includes('is-active'), 5000, 50, 'states tab explicitly selected');
    assert.equal(await drawer.locator('.v-backstage-pane-pacing').count(), 0, 'pacing panel unmounts when leaving pacing tab');
    const overview = drawer.locator('[data-testid="backstage-scene"]'); await overview.waitFor({ state: 'visible' });
    assert.equal(await statesTab.getAttribute('data-backstage-tab'), 'states');
    assert.equal(await drawer.locator('.v-backstage-pane-states').count(), 1, 'states pane is mounted');
    assert.equal(await overview.getAttribute('aria-label'), '本章概览');
    assert.equal(await overview.locator('.v-backstage-scene-title').count(), 0, 'no act/scene title is rendered in the Backstage overview');
    assert.equal(await overview.locator('.v-backstage-scene-meta').count(), 0, 'overview renders no seeded location/time meta when those settings were left blank');
    assert.equal(await overview.locator('.v-backstage-scene-desc').count(), 0, 'overview renders no seeded scene description when it was left blank');
    assert.equal(await overview.locator('.v-backstage-scene-source').count(), 1, 'overview keeps the main-card source label');
    assert.equal((await overview.locator('.v-backstage-scene-source').innerText()).trim(), '主卡设定来源 · 旧港主卡');
    assert.equal((await overview.locator('.v-backstage-scene-count').innerText()).trim(), '4 名参与角色');
    const overviewText = await overview.innerText();
    for (const expected of ['本章概览', '4 名参与角色', '主卡设定来源 · 旧港主卡']) assert.ok(overviewText.includes(expected), `Backstage scene overview should keep "${expected}"; got: ${overviewText}`);
    for (const removed of ['第一幕', '第二幕', '当前剧情', '旧港档案馆', '夜 · 十一点', '雨声漫过石阶', '铜灯只照亮柜台一角', '第0刻', '地点', '时间']) assert.equal(overviewText.includes(removed), false, `blank-settings Backstage overview must not invent default "${removed}"; got: ${overviewText}`);
    const envChips = drawer.locator('.v-backstage-env-chip[data-env-key]');
    await envChips.first().waitFor({ state: 'visible' });
    assert.ok(await envChips.count() >= 1, 'states tab exposes live world environment');
    const envText = await drawer.locator('.v-backstage-env').innerText(); assert.ok(envText.trim().length > 0);
    const envLabel = drawer.locator('.v-backstage-env-chip[data-env-key="label"]'); await envLabel.waitFor({ state: 'visible' });
    assert.ok(/第\s*\d+\s*刻/.test(await envLabel.innerText()), `Backstage environment should expose the raw tick label (第0刻 / ticks), not a seeded clock; got: ${await envLabel.innerText()}`);
    // v1.7 STATES is an SVG relationship network: four actor nodes + player node, real relationship edges, and a click-to-inspect detail.
    const network = drawer.locator('[data-testid="relationship-network"]'); await network.waitFor({ state: 'visible' });
    const networkSvg = network.locator('svg'); await networkSvg.waitFor({ state: 'visible' }); assert.equal(await networkSvg.count(), 1, 'relationship network renders one SVG canvas');
    const relNodes = network.locator('[data-testid="relation-node"][data-actor-id]');
    await waitUntil(async () => (await relNodes.count()) === 5, 6000, 50, 'four actor nodes plus player node in relation network');
    const relNodeIds = await relNodes.evaluateAll((els) => els.map((el) => el.getAttribute('data-actor-id')));
    for (const id of ['actor-a', 'actor-b', 'wb-entry-person', manualId]) assert.ok(relNodeIds.includes(id), `relation network contains actor node ${id}`); assert.ok(relNodeIds.includes('player'), 'relation network contains the player node');
    const relNodeKinds = Object.fromEntries(await relNodes.evaluateAll((els) => els.map((el) => [el.getAttribute('data-actor-id'), el.getAttribute('data-kind')])));
    for (const id of ['actor-a', 'actor-b', 'wb-entry-person', manualId]) assert.equal(relNodeKinds[id], 'actor'); assert.equal(relNodeKinds.player, 'player');
    // Default state is a hint only: no bulky actor cards and no selected detail until a node is clicked.
    assert.equal(await drawer.locator('.v-backstage-actor[data-actor-id]').count(), 0, 'no legacy actor cards are rendered before node selection');
    assert.equal(await drawer.locator('[data-testid="relationship-detail"]').count(), 0, 'detail panel is absent until a node is clicked');
    const relHint = drawer.locator('[data-testid="relationship-detail-hint"]'); await relHint.waitFor({ state: 'visible' }); assert.ok((await relHint.innerText()).includes('点击角色节点'), 'default hint tells user to click a relation node');

    // Edges reflect real nonzero relationship dimensions produced by the ticks (help/praise + threaten fixtures cover all four dims).
    const relEdges = network.locator('[data-testid="relation-edge"][data-from][data-to][data-dim]');
    await waitUntil(async () => (await relEdges.count()) >= 4, 6000, 50, 'relationship edges drawn from committed relationship changes');
    const edgeFacts = await relEdges.evaluateAll((els) => els.map((el) => ({ from: el.getAttribute('data-from'), to: el.getAttribute('data-to'), dim: el.getAttribute('data-dim'), weight: Number(el.getAttribute('data-weight')) })));
    assert.ok(edgeFacts.every((e) => e.from && e.to && e.from !== e.to && ['affinity', 'trust', 'tension', 'respect'].includes(e.dim) && Number.isFinite(e.weight) && e.weight !== 0), 'every relation edge carries from/to/dimension and a nonzero weight');
    const drawnDims = new Set(edgeFacts.map((e) => e.dim)); for (const dim of ['affinity', 'trust', 'tension', 'respect']) assert.ok(drawnDims.has(dim), `relation network draws ${dim} edges; got dims ${[...drawnDims]}`);
    const relFromA = edgeFacts.filter((e) => e.from === 'actor-a' && e.to === 'actor-b'); assert.ok(relFromA.some((e) => e.dim === 'affinity' && e.weight > 0) && relFromA.some((e) => e.dim === 'trust' && e.weight > 0) && relFromA.some((e) => e.dim === 'respect' && e.weight > 0), 'actor-a -> actor-b help/praise relationship is visible');
    const relFromB = edgeFacts.filter((e) => e.from === 'actor-b' && e.to === 'actor-a'); assert.ok(relFromB.some((e) => e.dim === 'tension' && e.weight > 0) && relFromB.some((e) => e.dim === 'trust' && e.weight < 0), 'actor-b -> actor-a threaten relationship is visible');
    // Dimension checkboxes filter edges without mutating underlying world relationships.
    const initialEdgeCount = edgeFacts.length;
    for (const dim of ['affinity', 'trust', 'tension', 'respect']) { const cb = network.locator(`[data-relation-dim="${dim}"]`); assert.equal(await cb.count(), 1, `dimension filter ${dim} exists`); assert.equal(await cb.isChecked(), true, `dimension ${dim} is enabled by default`); }
    const affinityEdges = edgeFacts.filter((e) => e.dim === 'affinity').length; assert.ok(affinityEdges > 0);
    await network.locator('[data-relation-dim="affinity"]').uncheck({ force: true });
    await waitUntil(async () => (await relEdges.count()) === initialEdgeCount - affinityEdges, 4000, 40, 'unchecking affinity removes exactly its edges');
    assert.equal(await network.locator('[data-relation-dim="affinity"]').isChecked(), false); assert.equal((await relEdges.evaluateAll((els) => els.map((el) => el.getAttribute('data-dim')))).includes('affinity'), false, 'filtered dimension is absent from rendered edges');
    const tensionEdges = edgeFacts.filter((e) => e.dim === 'tension').length; assert.ok(tensionEdges > 0);
    await network.locator('[data-relation-dim="tension"]').uncheck({ force: true });
    await waitUntil(async () => (await relEdges.count()) === initialEdgeCount - affinityEdges - tensionEdges, 4000, 40, 'unchecking tension further narrows edges');
    await network.locator('[data-relation-dim="affinity"]').check({ force: true }); await network.locator('[data-relation-dim="tension"]').check({ force: true });
    await waitUntil(async () => (await relEdges.count()) === initialEdgeCount, 4000, 40, 're-enabling dimensions restores all edges');
    assert.equal((await drawer.locator('.v-backstage-pane-states .v-backstage-relation').count()), 0, 'dimension filter UI is view-only; no actor detail yet');
    // Zoom controls act on SVG transform only.
    const contentGroup = relNodes.first().locator('xpath=..'); const baseTransform = await contentGroup.getAttribute('transform');
    const zoomIn = network.locator('[data-rel-zoom="in"]'); const zoomOut = network.locator('[data-rel-zoom="out"]'); const zoomReset = network.locator('[data-rel-zoom="reset"]');
    for (const btn of [zoomIn, zoomOut, zoomReset]) { assert.equal(await btn.count(), 1); assert.ok(await btn.isVisible()); }
    await zoomIn.click(); await waitUntil(async () => (await contentGroup.getAttribute('transform')) !== baseTransform, 2500, 30, 'zoom in transforms graph'); assert.ok((await contentGroup.getAttribute('transform')).includes('scale(1.2)'));
    await zoomOut.click(); await waitUntil(async () => (await contentGroup.getAttribute('transform')) === baseTransform, 2500, 30, 'zoom out restores prior scale');
    await zoomOut.click(); await waitUntil(async () => (await contentGroup.getAttribute('transform')) !== baseTransform, 2500, 30, 'zoom out transforms graph'); assert.ok((await contentGroup.getAttribute('transform')).includes('scale(0.83)'));
    await zoomReset.click(); await waitUntil(async () => (await contentGroup.getAttribute('transform')) === baseTransform, 2500, 30, 'zoom reset restores original transform');

    // View controls are limited to zoom + dimension toggles; no data mutation, forms or legacy bulky cards.
    assert.equal(await drawer.locator('button').count(), 9, 'states view = close + five tabs + three graph zoom buttons');
    assert.deepEqual(await drawer.locator('.v-backstage-pane-states button').evaluateAll((els) => els.map((el) => el.getAttribute('data-rel-zoom')).sort()), ['in', 'out', 'reset'], 'only graph zoom buttons exist in states pane');
    assert.deepEqual(await drawer.locator('.v-backstage-pane-states input').evaluateAll((els) => els.map((el) => el.getAttribute('data-relation-dim')).sort()), ['affinity', 'respect', 'tension', 'trust'], 'states inputs are only the four relation-dimension filters');
    assert.equal(await drawer.locator('.v-backstage-pane-states select, .v-backstage-pane-states textarea, .v-backstage-pane-states form').count(), 0, 'states pane has no mutation forms');

    // Click an actor node (actor-a): only now does a single compact detail appear with location/state/changes/relations.
    const nodeA = network.locator('[data-testid="relation-node"][data-actor-id="actor-a"]'); await nodeA.click();
    const actorDetail = drawer.locator('[data-testid="relationship-detail"]'); await actorDetail.waitFor({ state: 'visible' });
    assert.equal(await actorDetail.count(), 1, 'one selected actor detail panel'); assert.equal(await actorDetail.getAttribute('data-actor-id'), 'actor-a'); assert.equal(await actorDetail.getAttribute('data-actor-kind'), 'actor'); assert.equal(await nodeA.getAttribute('aria-pressed'), 'true');
    assert.equal(await drawer.locator('[data-testid="relationship-detail-hint"]').count(), 0, 'default hint disappears once a node is selected');
    assert.equal(await drawer.locator('.v-backstage-actor[data-actor-id]').count(), 1, 'no old grid of four bulky actor cards exists; only the selected detail article is mounted');
    assert.equal((await actorDetail.locator('.v-backstage-actor-name').innerText()).trim(), '沈知微');
    const detailLocation = (await actorDetail.locator('.v-backstage-actor-location').innerText()).trim(); assert.ok(detailLocation.length > 0); for (const removed of ['旧港档案馆', '夜 · 十一点', '大厅']) assert.equal(detailLocation.includes(removed), false, `selected actor location must not be an old seeded default; got: ${detailLocation}`);
    const detailChips = await actorDetail.locator('.v-backstage-chip').evaluateAll((els) => els.map((el) => ({ key: (el.querySelector('.v-backstage-chip-key')?.textContent || '').trim(), value: (el.querySelector('.v-backstage-chip-value')?.textContent || '').trim() })));
    const detailMood = detailChips.find((c) => c.key === '神情'); const detailStatus = detailChips.find((c) => c.key === '状态'); assert.ok(detailMood && detailMood.value && detailMood.value !== '—', `selected detail shows mood/expression; got ${JSON.stringify(detailChips)}`); assert.ok(detailStatus && detailStatus.value, `selected detail shows activity state; got ${JSON.stringify(detailChips)}`);
    const detailChanges = actorDetail.locator('.v-backstage-actor-change[data-event-seq]'); await detailChanges.first().waitFor({ state: 'visible' }); assert.ok((await detailChanges.evaluateAll((els) => els.map((el) => el.getAttribute('data-event-type')))).includes('character.acted'), 'selected actor detail includes recent canonical actions');
    assert.ok(await actorDetail.locator('.v-backstage-relation').count() > 0, 'selected actor detail lists relationship state'); assert.equal(await actorDetail.locator('[data-rel-dim]').count() > 0, true, 'detail relations expose named dimensions');
    // Selecting another actor replaces the single detail instead of accumulating cards.
    const nodeB = network.locator('[data-testid="relation-node"][data-actor-id="actor-b"]'); await nodeB.click();
    await waitUntil(async () => (await actorDetail.getAttribute('data-actor-id')) === 'actor-b', 3000, 40, 'clicking actor-b switches the single relation detail');
    assert.equal(await actorDetail.count(), 1); assert.equal((await actorDetail.locator('.v-backstage-actor-name').innerText()).trim(), '陆闻舟'); assert.equal(await nodeA.getAttribute('aria-pressed'), 'false'); assert.equal(await nodeB.getAttribute('aria-pressed'), 'true');
    const statesText = await drawer.innerText();
    for (const removed of ['第一幕', '第二幕', '当前剧情', '旧港档案馆', '夜 · 十一点', '雨声漫过石阶', '第1日', '大厅']) assert.equal(statesText.includes(removed), false, `Backstage states must not surface removed default wording "${removed}"`);

    // TIMELINE: read-only canonical events, newest first, including both character actions and committed narrative.
    const timelineTab = drawer.locator('[data-backstage-tab="timeline"]'); await timelineTab.click();
    await waitUntil(async () => (await timelineTab.getAttribute('aria-selected')) === 'true' && ((await timelineTab.getAttribute('class')) || '').includes('is-active'), 5000, 50, 'timeline tab selected');
    await drawer.locator('.v-backstage-pane-timeline').waitFor({ state: 'visible' });
    assert.equal(await drawer.locator('.v-backstage-pane-states').count(), 0, 'states pane unmounts when switching tabs');
    assert.equal(await drawer.locator('button').count(), 6, 'timeline view exposes only close + five tabs'); assert.equal(await drawer.locator('.v-backstage-pane-timeline button, .v-backstage-pane-timeline input, .v-backstage-pane-timeline select, .v-backstage-pane-timeline textarea').count(), 0, 'timeline view is strictly read-only');
    const events = drawer.locator('.v-backstage-event[data-seq]'); await events.first().waitFor({ state: 'visible' });
    const eventTypes = await events.evaluateAll((els) => els.map((el) => el.getAttribute('data-type')));
    assert.ok(eventTypes.includes('narrative.committed'), `timeline should include committed narrative; got ${eventTypes}`);
    assert.ok(eventTypes.includes('character.acted'), `timeline should include character actions; got ${eventTypes}`);
    const seqs = (await events.evaluateAll((els) => els.map((el) => Number(el.getAttribute('data-seq'))))); assert.ok(seqs.length >= 5 && seqs.every((n) => Number.isFinite(n) && n > 0)); assert.deepEqual(seqs, [...seqs].sort((a, b) => b - a), 'timeline is newest first');
    const timelineText = await drawer.locator('.v-backstage-pane-timeline').innerText(); assert.ok(timelineText.includes(narrativeText), 'timeline includes the committed narrative text');

    // v1.7 MEMORY is a keyword-co-occurrence graph (no embedding config in this fixture): SVG nodes/edges, threshold, selected detail.
    const memoryTab = drawer.locator('[data-backstage-tab="memory"]'); await memoryTab.click();
    await waitUntil(async () => (await memoryTab.getAttribute('aria-selected')) === 'true' && ((await memoryTab.getAttribute('class')) || '').includes('is-active'), 5000, 50, 'memory tab selected');
    const memoryPane = drawer.locator('.v-backstage-pane-memory'); await memoryPane.waitFor({ state: 'visible' });
    const memorySid = trace.sid;
    const graphDefault = await api(`/api/stage/sessions/${memorySid}/memory-graph?threshold=0.55&limit=240`);
    assert.equal(graphDefault.mode, 'keyword', 'no embedding configuration => backend memory graph degrades to keyword mode'); assert.equal(graphDefault.fallbackReason, 'embedding_not_configured'); assert.equal(graphDefault.embedding?.configured, false); assert.ok(graphDefault.nodes.length > 0, 'fixture has active memories to draw'); assert.ok(graphDefault.edges.length > 0, 'keyword co-occurrence yields drawable edges'); assert.ok(graphDefault.nodes.every((n) => !n.hasEmbedding && n.degraded), 'all nodes are keyword-only with no real vectors');
    const memoryModeBadge = memoryPane.locator('[data-testid="memory-graph-mode"]'); await memoryModeBadge.waitFor({ state: 'visible' });
    const modeText = (await memoryModeBadge.innerText()).trim(); assert.ok(modeText.includes('关键词共现') && modeText.includes('非向量图'), `memory graph must be clearly labelled keyword-only/non-vector; got: ${modeText}`); assert.equal(modeText.includes('真实向量图谱'), false);
    const memoryCaption = await memoryPane.locator('.v-backstage-memory-caption').innerText(); assert.ok(memoryCaption.includes('尚未配置嵌入模型') && memoryCaption.includes('关键词共现'), `fallback caption explains why this is not a vector graph; got: ${memoryCaption}`);
    const memNodes = memoryPane.locator('.v-memory-node[data-memory-id][data-mode]'); const memEdges = memoryPane.locator('.v-memory-edge');
    await waitUntil(async () => (await memNodes.count()) === graphDefault.nodes.length, 6000, 50, 'memory graph nodes match backend graph');
    assert.ok(await memoryPane.locator('.v-memory-graph svg').count() === 1, 'memory graph draws on SVG');
    const nodeModes = await memNodes.evaluateAll((els) => els.map((el) => ({ mode: el.getAttribute('data-mode'), embedding: el.getAttribute('data-has-embedding'), degraded: el.getAttribute('data-degraded') })));
    assert.ok(nodeModes.every((n) => n.mode === 'keyword' && n.embedding === 'false' && n.degraded === 'true'), 'every memory node is data-mode=keyword with no embedding');
    await waitUntil(async () => (await memEdges.count()) === graphDefault.edges.length, 6000, 50, 'memory graph keyword edges match backend graph');
    const memEdgeKinds = await memEdges.evaluateAll((els) => els.map((el) => ({ kind: el.getAttribute('data-kind'), source: el.getAttribute('data-source'), target: el.getAttribute('data-target'), weight: Number(el.getAttribute('data-weight')) })));
    assert.ok(memEdgeKinds.every((e) => e.kind === 'keyword' && e.source && e.target && e.source !== e.target && Number.isFinite(e.weight) && e.weight > 0), 'keyword edges connect distinct nodes with positive co-occurrence weights'); assert.equal(memEdgeKinds.some((e) => e.kind === 'vector'), false, 'no vector edges are fabricated in keyword fallback');
    assert.equal(await memoryPane.locator('[data-testid="memory-node-detail"]').count(), 0, 'no memory detail until a node is clicked'); const memHint = memoryPane.locator('[data-testid="memory-node-detail-hint"]'); await memHint.waitFor({ state: 'visible' }); assert.ok((await memHint.innerText()).includes('点击记忆节点'));

    // Threshold + maintenance buttons exist; embedding pause is disabled because no embedding model is configured.
    const threshold = memoryPane.locator('[data-testid="memory-graph-threshold"]'); await threshold.waitFor({ state: 'visible' });
    assert.equal(await threshold.getAttribute('type'), 'range'); assert.equal(await threshold.getAttribute('min'), '0.05'); assert.equal(await threshold.getAttribute('max'), '0.95'); assert.equal(await threshold.inputValue(), '0.55'); assert.equal(await threshold.isDisabled(), false);
    const rebuildBtn = memoryPane.locator('button[data-action="memory-rebuild"]'); const embeddingBtn = memoryPane.locator('button[data-action="memory-toggle-embedding"]');
    assert.equal(await rebuildBtn.count(), 1); assert.equal(await embeddingBtn.count(), 1); assert.ok(await rebuildBtn.isVisible()); assert.ok(await embeddingBtn.isVisible()); assert.equal((await rebuildBtn.innerText()).trim(), '重建向量'); assert.equal(await embeddingBtn.isDisabled(), true, 'embedding pause/resume is disabled when no embedding config is bound'); assert.ok((await embeddingBtn.innerText()).includes('未配置嵌入模型'), `embedding button explains why it is unavailable; got: ${await embeddingBtn.innerText()}`); assert.equal(await rebuildBtn.isDisabled(), false, 'keyword graph can still request vector rebuild for later');
    // Memory view has only threshold + the two graph-maintenance buttons; no content edit/confirm/retract controls.
    assert.equal(await drawer.locator('button').count(), 8, 'memory view = close + five tabs + rebuild + embedding toggle'); assert.deepEqual(await memoryPane.locator('button').evaluateAll((els) => els.map((el) => el.getAttribute('data-action')).sort()), ['memory-rebuild', 'memory-toggle-embedding'], 'memory buttons are limited to graph maintenance'); assert.equal(await memoryPane.locator('input').count(), 1, 'only the threshold range input exists'); assert.equal(await memoryPane.locator('select, textarea, form, [contenteditable="true"]').count(), 0, 'memory graph has no content-editing form');

    // Raising the threshold refreshes the graph through the live backend endpoint and updates SVG edge count consistently.
    const graphHigh = await api(`/api/stage/sessions/${memorySid}/memory-graph?threshold=0.95&limit=240`); assert.equal(graphHigh.mode, 'keyword'); assert.ok(graphHigh.edges.length <= graphDefault.edges.length, 'higher keyword threshold cannot add edges'); assert.equal(graphHigh.nodes.length, graphDefault.nodes.length);
    await threshold.evaluate((el) => { el.value = '0.95'; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); });
    await page.waitForFunction(({ nodes, edges }) => { const g = window.__itavern.worldStage.memoryGraph; return g && Math.abs(Number(g.threshold) - 0.95) < 1e-9 && g.nodes.length === nodes && g.edges.length === edges; }, { nodes: graphHigh.nodes.length, edges: graphHigh.edges.length }, { timeout: 6000 });
    await waitUntil(async () => (await memNodes.count()) === graphHigh.nodes.length && (await memEdges.count()) === graphHigh.edges.length, 5000, 50, 'SVG nodes/edges refresh to threshold 0.95 graph');
    assert.equal((await memoryPane.locator('.v-backstage-memory-threshold-value').innerText()).trim(), '0.95'); assert.equal((await memoryModeBadge.innerText()).trim(), modeText, 'threshold refresh stays in keyword non-vector mode');

    // Click a memory node: exactly one detail shows its real content, type/status, source and no-vector state.
    const firstMemNode = memNodes.first(); const firstMemoryId = await firstMemNode.getAttribute('data-memory-id'); const expectedMemory = graphHigh.nodes.find((n) => n.id === firstMemoryId); assert.ok(expectedMemory, 'clicked memory node exists in backend graph');
    await firstMemNode.click();
    const memoryDetail = memoryPane.locator('[data-testid="memory-node-detail"]'); await memoryDetail.waitFor({ state: 'visible' });
    assert.equal(await memoryDetail.count(), 1, 'one selected memory detail panel'); assert.equal(await memoryDetail.getAttribute('data-memory-id'), firstMemoryId); assert.equal(await firstMemNode.getAttribute('aria-pressed'), 'true'); assert.equal(await memoryPane.locator('[data-testid="memory-node-detail-hint"]').count(), 0, 'memory hint disappears after selecting a node');
    const detailContent = (await memoryDetail.locator('.v-backstage-memory-content').innerText()).trim(); const expectedContent = String(expectedMemory.content || '').trim(); assert.ok(detailContent.length > 0, 'selected memory content is visible plain text'); assert.ok(detailContent === expectedContent || expectedContent.includes(detailContent) || detailContent.includes(expectedContent), 'detail content matches the clicked graph node'); assert.equal(detailContent.includes('<div'), false); assert.equal(detailContent.includes('<script'), false);
    assert.equal(await memoryDetail.locator('.v-backstage-memory-status').count(), 1); assert.ok((await memoryDetail.locator('.v-backstage-memory-status').innerText()).trim().length > 0); const embedStateText = (await memoryDetail.locator('[data-memory-embed-state]').innerText()).trim(); assert.ok(embedStateText.includes('尚无向量') && embedStateText.includes('关键词共现'), `selected keyword-only memory explains it has no vector; got: ${embedStateText}`);
    assert.ok((await memoryDetail.innerText()).includes('归属') && (await memoryDetail.innerText()).includes('置信'), 'detail exposes ownership and confidence metadata');
    // Selection is visual only; no memory item is edited by viewing it.
    assert.equal(await memoryPane.locator('.v-backstage-memory-detail [data-action], .v-backstage-memory-detail button, .v-backstage-memory-detail input').count(), 0, 'memory detail is read-only');

    // USAGE: real mock calls grouped with models and tokens, plus totals from the ledger.
    const usageTab = drawer.locator('[data-backstage-tab="usage"]'); await usageTab.click();
    await waitUntil(async () => (await usageTab.getAttribute('aria-selected')) === 'true' && ((await usageTab.getAttribute('class')) || '').includes('is-active'), 5000, 50, 'usage tab selected');
    await drawer.locator('.v-backstage-pane-usage').waitFor({ state: 'visible' });
    const usageState = await page.evaluate(async () => { await Promise.all([window.__itavern.worldStage.refreshCalls(), window.__itavern.worldStage.refreshCosts()]); return { calls: window.__itavern.worldStage.calls.length }; });
    assert.ok(usageState.calls >= 10, `expected two director ticks (2 directors + 6 character calls + 2 narrators = 10), got ${usageState.calls}`);
    const callCards = drawer.locator('.v-backstage-call[data-call-id]');
    await waitUntil(async () => (await callCards.count()) === usageState.calls, 6000, 60, 'all mock calls listed in usage ledger');
    const models = (await drawer.locator('.v-backstage-call-model').allInnerTexts()).map((t) => t.trim());
    assert.ok(models.includes('mock-a'), `default model mock-a should be visible in usage calls; got ${models}`);
    assert.ok(models.includes('mock-b'), `independent model mock-b should be visible in usage calls; got ${models}`);
    assert.equal(models.filter((m) => m === 'mock-b').length, 1, 'only actor-b used the independent mock-b model');
    const tokenTexts = (await drawer.locator('.v-backstage-call-tokens').allInnerTexts()).map((t) => t.trim()); assert.equal(tokenTexts.length, usageState.calls);
    for (const tokenText of tokenTexts) { const match = /^(\d+) tokens(?: \(\d+ cached\))?$/.exec(tokenText); assert.ok(match && Number(match[1]) > 0, `each call shows positive token usage; got "${tokenText}"`); }
    assert.ok(tokenTexts.some((t) => t.startsWith('42 tokens')), 'character mock token usage (42) shown'); assert.ok(tokenTexts.some((t) => t.startsWith('160 tokens')), 'narrator mock token usage (160) shown');
    const callMetric = (await drawer.locator('.v-backstage-usage[data-usage-metric="calls"] .v-backstage-usage-value').innerText()).replace(/[^\d]/g, '');
    assert.equal(Number(callMetric), usageState.calls, 'usage calls metric matches the listed calls');
    const totalTokensMetric = (await drawer.locator('.v-backstage-usage[data-usage-metric="totalTokens"] .v-backstage-usage-value').innerText()).replace(/[^\d]/g, '');
    assert.ok(Number(totalTokensMetric) > 0, 'total token metric is populated');
    assert.equal(await drawer.locator('button').count(), 6, 'usage view exposes only close + five tabs'); assert.equal(await drawer.locator('.v-backstage-pane-usage button, .v-backstage-pane-usage input, .v-backstage-pane-usage select, .v-backstage-pane-usage textarea').count(), 0, 'usage ledger is strictly read-only');
    await drawer.locator('.v-backstage-body').evaluate((el) => { el.scrollTop = 0; });
    await page.waitForTimeout(250); await page.screenshot({ path: path.join(shots, 'v1.3-backstage.png') });

    // Escape closes the drawer; reopening then using its close button also works and leaves the stage intact.
    await page.keyboard.press('Escape');
    await waitUntil(async () => (await page.locator('[data-testid="backstage"]').count()) === 0, 5000, 50, 'Backstage closed by Escape');
    assert.equal(await openBackstage.getAttribute('aria-expanded'), 'false');
    await openBackstage.click(); await drawer.waitFor({ state: 'visible' });
    await waitUntil(async () => (await drawer.locator('[data-backstage-tab="pacing"]').getAttribute('aria-selected')) === 'true', 5000, 50, 'reopening Backstage resets to pacing tab');
    await drawer.locator('[data-action="backstage-close"]').click();
    await waitUntil(async () => (await page.locator('[data-testid="backstage"]').count()) === 0, 5000, 50, 'Backstage closed by its close button');
    assert.equal(await openBackstage.getAttribute('aria-expanded'), 'false');
    assert.equal(await page.locator('.v-story-card').count(), 1, 'closing Backstage leaves the single story card intact');
    await assertCompactTopbar('after closing Backstage', '等待你的行动');
    assert.equal((await page.locator('[data-testid="card-pacing-status"]').innerText()).trim(), '每刻 7 分钟 · 间隔 0.3 秒', 'footer reflects saved pacing immediately after Backstage save');
  });

  await step('自动推进按间隔等待且只调用导演选中的actor-a；停止立即取消进行中的一刻，不提交正典也不留下草稿', async () => {
    const sid = trace.sid;
    directorCasting = ['actor-a'];
    const autoNarrative = '自动推进写下的第一刻。'; const abortedNarrative = '这一段正在进行但不会写入正典。'; trace.abortedNarrative = abortedNarrative;
    mode.chunks = [autoNarrative]; mode.delay = 1200;
    const before = await canonicalSnapshot(sid); assert.equal(before.status, 'waiting_player'); assert.equal(before.tick, 2); assert.equal(before.pacing.auto, false); assert.equal(before.pacing.phase, 'idle');
    const reqStart = reqs.length; const callsBefore = (await api(`/api/stage/sessions/${sid}/calls`)).items.length;
    const autoStart = page.locator('.v-card-composer [data-action="card-auto-start"]');
    const startedAt = Date.now();
    await autoStart.click();
    const immediately = await page.evaluate(() => ({ tick: Number(window.__itavern.worldStage.runtime.tick ?? 0), status: window.__itavern.worldStage.runtime.status, draft: window.__itavern.worldStage.draft }));
    const elapsedMs = Date.now() - startedAt;
    assert.equal(reqs.length, reqStart, 'auto-start must wait the configured interval before issuing any director/character/narrator call');
    assert.equal(immediately.tick, before.tick, 'no canonical tick advance immediately after auto-start'); assert.equal(immediately.draft, null, 'no draft exists immediately after auto-start');
    assert.ok(elapsedMs < 250, `auto-start must not tick immediately; observed ${elapsedMs}ms after click with a 0.3s interval`);
    const footerPacing = page.locator('[data-testid="card-pacing-status"]');
    await waitUntil(async () => /下次自动推进\s+\d+s/.test(await footerPacing.innerText()), 1500, 20, 'auto waiting footer countdown');
    assert.ok((await page.locator('.v-card-head.v-card-topbar .v-card-status').innerText()).includes('自动推进中'), 'topbar reports auto advancement while waiting for the next tick');
    await assertRunningFooterControls('auto waiting');
    assert.equal(await page.locator('.v-card-composer [data-action="card-auto-stop"]').innerText().then((t) => t.trim()), '停止');

    // First scheduled auto tick commits with only actor-a selected by the director.
    await page.waitForFunction(({ tick, text }) => { const w = window.__itavern.worldStage; return Number(w.runtime.tick ?? 0) >= tick && w.runtime.status === 'running' && w.events.some((e) => e.type === 'narrative.committed' && e.payload?.text === text); }, { tick: before.tick + 1, text: autoNarrative }, { timeout: 8000 });
    // Next tick will use a different visible draft so the aborted work is distinguishable from the first committed narrative.
    mode.chunks = [abortedNarrative]; mode.delay = 1200;
    const firstReqCount = reqs.length; const firstAutoReqs = reqs.slice(reqStart);
    assert.equal(firstAutoReqs.filter((r) => r.role === 'director').length, 1, 'first auto tick asks director once'); assert.equal(firstAutoReqs.filter((r) => r.role === 'narrator').length, 1, 'first auto tick asks narrator once');
    assert.deepEqual(firstAutoReqs.filter((r) => r.role === 'character').map((r) => r.actor), ['actor-a'], 'first auto tick invokes only director-selected actor-a');
    const afterFirst = await canonicalSnapshot(sid); assert.equal(afterFirst.tick, before.tick + 1, 'first auto tick canonically advanced exactly one tick'); assert.equal(afterFirst.pacing.auto, true, 'auto pacing remains enabled after the first auto tick'); assert.equal(afterFirst.pacing.lastSelection?.source, 'director'); assert.deepEqual(afterFirst.pacing.lastSelection?.actorIds, ['actor-a']);
    await waitUntil(async () => (await page.locator('.v-story-card').innerText()).includes(autoNarrative), 4000, 50, 'first auto narrative rendered in the single card');

    // Second scheduled tick: wait until director + actor-a + narrator are in flight and its draft is visibly streaming, then stop immediately.
    await waitUntil(async () => {
      const fresh = reqs.slice(firstReqCount);
      if (!fresh.some((r) => r.role === 'director') || !fresh.some((r) => r.role === 'character') || !fresh.some((r) => r.role === 'narrator')) return false;
      const draftText = await page.evaluate(() => window.__itavern.worldStage.draft?.text || '');
      return draftText.includes(abortedNarrative);
    }, 5000, 30, 'second auto tick has reached the streaming draft stage');
    const inFlightReqs = reqs.slice(firstReqCount);
    assert.deepEqual(inFlightReqs.filter((r) => r.role === 'character').map((r) => r.actor), ['actor-a'], 'in-flight second auto tick again only called actor-a'); assert.equal(inFlightReqs.filter((r) => r.role === 'director').length, 1); assert.equal(inFlightReqs.filter((r) => r.role === 'narrator').length, 1);
    const inFlight = await canonicalSnapshot(sid); assert.equal(inFlight.tick, before.tick + 1, 'in-flight second tick has not committed'); assert.equal(inFlight.narrativeCount, before.narrativeCount + 1);
    assert.ok((await footerPacing.innerText()).includes('正在推进'), `auto running readout should show active tick progress; got: ${await footerPacing.innerText()}`);
    const stopButton = page.locator('.v-card-composer [data-action="card-auto-stop"]'); await stopButton.waitFor({ state: 'visible' }); assert.equal((await stopButton.innerText()).trim(), '停止'); assert.equal(await page.locator('.v-card-composer [data-action="card-auto-start"]').count(), 0, 'auto-start hidden while auto is active'); assert.equal(await page.locator('.v-card-composer [data-action="card-manual-tick"]').count(), 0, 'manual tick hidden while auto is active');
    await stopButton.click();
    let stopped; await waitUntil(async () => { const s = await api(`/api/stage/sessions/${encodeURIComponent(sid)}`); const p = s.state?.pacing; stopped = { s, p }; return s.status === 'paused' && p?.auto === false && p?.phase === 'idle' && p?.nextTickAt === null; }, 5000, 40, 'auto stop reaches paused/idle/nextTickAt=null');
    assert.equal(stopped.p.lastSelection?.source, 'director'); assert.deepEqual(stopped.p.lastSelection?.actorIds, ['actor-a'], 'stopped session retains the last completed selection');
    await page.waitForFunction(() => window.__itavern.worldStage.draft == null && window.__itavern.worldStage.runtime.status === 'paused', null, { timeout: 5000 });
    const stopAt = Date.now();
    const frozen = await canonicalSnapshot(sid); const callsAtStop = (await api(`/api/stage/sessions/${sid}/calls`)).items.length; const reqsAtStop = reqs.length;
    assert.equal(frozen.status, 'paused'); assert.equal(frozen.tick, before.tick + 1, 'in-flight tick was cancelled before canonical commit'); assert.equal(frozen.tick, inFlight.tick, 'stop does not advance the tick that was in flight'); assert.ok(frozen.headSeq >= inFlight.headSeq, 'stopping may append its control event, never roll back the log'); assert.equal(frozen.narrativeCount, before.narrativeCount + 1, 'only the first auto narrative is canonical');
    assert.equal(frozen.pacing.auto, false); assert.equal(frozen.pacing.phase, 'idle'); assert.equal(frozen.pacing.nextTickAt, null);
    await assertCompactTopbar('after immediate auto stop', '已暂停'); await assertWaitingFooterControls('paused after auto stop');
    assert.equal(await page.locator('.v-card-composer [data-action="card-auto-stop"]').count(), 0, 'stop control disappears once stopped');
    const stoppedReadout = (await footerPacing.innerText()).trim(); assert.ok(stoppedReadout.includes('自动推进已停止') && stoppedReadout.includes('手动推进'), `paused footer explains auto stopped/manual available; got: ${stoppedReadout}`);
    const cleared = await page.evaluate(() => ({ draft: window.__itavern.worldStage.draft, live: window.__itavern.worldStage.liveDraft }));
    assert.equal(cleared.draft, null, 'aborted in-flight draft is cleared from the store'); assert.equal(cleared.live, null, 'liveDraft computed is cleared after stop');
    const stoppedCard = page.locator('.v-story-card'); assert.equal(await stoppedCard.count(), 1); assert.equal(await stoppedCard.evaluate((el) => el.classList.contains('is-streaming')), false, 'story card is no longer streaming after stop');
    const stoppedText = await stoppedCard.innerText(); assert.ok(stoppedText.includes(autoNarrative), 'first committed auto narrative remains'); assert.equal(stoppedText.includes(abortedNarrative), false, 'aborted in-flight narrative never appears in the story card');
    // Wait beyond the 0.3s interval plus in-flight window: no further canonical events, model calls, or upstream requests may occur.
    await sleep(1400);
    const afterWait = await canonicalSnapshot(sid); const callsAfterWait = (await api(`/api/stage/sessions/${sid}/calls`)).items.length; const reqsAfterWait = reqs.length;
    assert.equal(afterWait.tick, frozen.tick, 'tick does not advance after stop'); assert.equal(afterWait.headSeq, frozen.headSeq, 'headSeq does not grow after stop'); assert.equal(afterWait.narrativeCount, frozen.narrativeCount, 'canonical narrative count does not grow after stop'); assert.equal(afterWait.status, 'paused'); assert.equal(afterWait.pacing.auto, false); assert.equal(afterWait.pacing.nextTickAt, null); assert.equal(afterWait.pacing.phase, 'idle');
    assert.equal(callsAfterWait, callsAtStop, 'no new model calls are recorded after stop while waiting beyond the interval'); assert.equal(reqsAfterWait, reqsAtStop, 'no further upstream requests are issued after stop');
    assert.equal((await stoppedCard.innerText()).includes(abortedNarrative), false, 'aborted narrative still absent after waiting');
    assert.equal(callsAtStop >= callsBefore, true);
  });

  await step('停止后由后台调度手动推进一刻：仅actor-b响应并提交，自动保持关闭，保存的0.3秒/7分钟参数持续生效', async () => {
    const sid = trace.sid; directorCasting = ['actor-b']; const postNarrative = '停止之后，手动推进的一刻。'; mode.chunks = [postNarrative]; mode.delay = 160;
    const before = await canonicalSnapshot(sid); assert.equal(before.status, 'paused'); assert.equal(before.pacing.auto, false); assert.equal(before.tick, 3);
    const reqStart = reqs.length;
    const openBackstage = page.locator('.v-card-head.v-card-topbar [data-action="card-open-backstage"]'); await openBackstage.click();
    const drawer = page.locator('[data-testid="backstage"]'); await drawer.waitFor({ state: 'visible' });
    const pacingTab = drawer.locator('[data-backstage-tab="pacing"]'); await waitUntil(async () => (await pacingTab.getAttribute('aria-selected')) === 'true', 5000, 40, 'Backstage reopens on pacing');
    const panel = drawer.locator('[data-testid="pacing-panel"]'); await panel.waitFor({ state: 'visible' });
    assert.equal((await panel.locator('[data-testid="pacing-state"]').innerText()).trim(), '手动模式 · 已停止'); assert.equal((await panel.locator('[data-testid="pacing-countdown"]').innerText()).trim(), '未开启自动推进');
    const panelSummary = await panel.locator('.v-backstage-pacing-summary').innerText(); assert.ok(panelSummary.includes('每 0.3 秒推进一刻') && panelSummary.includes('每刻剧情内前进 7 分钟'), `Backstage pacing summary keeps saved 0.3s/7min values; got: ${panelSummary}`);
    assert.equal(await panel.locator('[data-pacing="interval-value"]').inputValue(), '0.3'); assert.equal(await panel.locator('[data-pacing="interval-unit"]').inputValue(), 'seconds'); assert.equal(await panel.locator('[data-pacing="tick-minutes"]').inputValue(), '7');
    const manual = panel.locator('[data-action="pacing-manual-tick"]'); assert.equal(await manual.isDisabled(), false, 'Backstage manual tick enabled while auto-stopped paused'); assert.equal(await panel.locator('[data-action="pacing-auto-stop"]').isDisabled(), true, 'Backstage stop disabled while idle');
    await manual.click();
    await page.waitForFunction(({ tick, text }) => { const w = window.__itavern.worldStage; return Number(w.runtime.tick ?? 0) >= tick && w.runtime.status === 'waiting_player' && w.events.some((e) => e.type === 'narrative.committed' && e.payload?.text === text); }, { tick: before.tick + 1, text: postNarrative }, { timeout: 12000 });
    const after = await canonicalSnapshot(sid); assert.equal(after.status, 'waiting_player'); assert.equal(after.tick, before.tick + 1, 'manual tick after stop advances exactly one tick and returns to waiting'); assert.equal(after.narrativeCount, before.narrativeCount + 1);
    assert.equal(after.pacing.auto, false, 'manual tick never turns auto back on'); assert.equal(after.pacing.phase, 'idle'); assert.equal(after.pacing.nextTickAt, null); assert.equal(after.pacing.tickIntervalSeconds, 0.3); assert.equal(after.pacing.tickMinutes, 7);
    assert.equal(after.pacing.lastSelection?.source, 'director'); assert.deepEqual(after.pacing.lastSelection?.actorIds, ['actor-b'], 'director selected only actor-b for the post-stop manual tick');
    const postReqs = reqs.slice(reqStart); assert.equal(postReqs.filter((r) => r.role === 'director').length, 1); assert.equal(postReqs.filter((r) => r.role === 'narrator').length, 1); assert.deepEqual(postReqs.filter((r) => r.role === 'character').map((r) => r.actor), ['actor-b'], 'only actor-b is invoked after stop manual tick'); assert.equal(postReqs.some((r) => r.role === 'character' && r.actor !== 'actor-b'), false);
    await waitUntil(async () => { const t = await panel.locator('[data-testid="pacing-selection"]').innerText(); return t.includes('导演模型') && t.includes('陆闻舟') && !t.includes('沈知微') && !t.includes('顾临') && !t.includes('周砚'); }, 5000, 60, 'Backstage last selection reflects actor-b only');
    assert.equal((await panel.locator('[data-testid="pacing-state"]').innerText()).trim(), '手动模式 · 已停止'); assert.equal((await panel.locator('[data-testid="pacing-countdown"]').innerText()).trim(), '未开启自动推进');
    await drawer.locator('[data-action="backstage-close"]').click(); await waitUntil(async () => (await page.locator('[data-testid="backstage"]').count()) === 0, 5000, 50, 'Backstage closed after post-stop manual tick');
    const footerPacing = page.locator('[data-testid="card-pacing-status"]'); assert.equal((await footerPacing.innerText()).trim(), '每刻 7 分钟 · 间隔 0.3 秒', 'footer returns to idle readout with saved pacing after post-stop manual tick');
    const storyText = await page.locator('.v-story-card').innerText(); assert.equal(await page.locator('.v-story-card').count(), 1); assert.ok(storyText.includes(postNarrative)); assert.equal(storyText.includes(trace.abortedNarrative), false, 'aborted auto draft text never enters canonical story');
    await assertCompactTopbar('after post-stop manual tick', '等待你的行动'); await assertWaitingFooterControls('after post-stop manual tick'); assert.equal(await page.locator('.v-card-composer [data-action="card-auto-stop"]').count(), 0);
    trace.finalNarrative = postNarrative; trace.finalTick = after.tick;
  });

  await step('沉浸全屏：插件 iframe 内只保留紧凑顶栏、故事卡与底栏控制，隐藏侧栏；退出后恢复', async () => {
    const topbar = page.locator('.v-card-head.v-card-topbar');
    const stage = page.locator('.v-card-stage');
    const hostTopbar = hostPage.locator('.topbar');
    assert.equal(await page.locator('html.v-plot-immersive').count(), 0); assert.equal(await page.locator('.v-card-stage.is-immersive').count(), 0, 'normal layout before entering immersive');
    assert.ok(await page.locator('.v-card-aside').isVisible(), 'plugin sidebar visible before immersive'); assert.ok(await hostTopbar.isVisible(), 'host topbar lives outside the plugin frame and is visible before native fullscreen'); assert.equal(await page.locator('.topbar').count(), 0, 'plugin shell contains no copy of the host main navigation');
    await topbar.locator('[data-action="card-toggle-fullscreen"]').click();
    await page.waitForFunction(() => document.documentElement.classList.contains('v-plot-immersive') && document.querySelector('.v-card-stage')?.classList.contains('is-immersive'), null, { timeout: 6000 });
    assert.equal(await page.locator('html.v-plot-immersive').count(), 1, 'html carries the immersive class');
    assert.equal(await page.locator('.v-card-stage.is-immersive').count(), 1, 'card stage is immersive'); assert.equal(await stage.getAttribute('data-immersive'), 'true');
    assert.equal(await page.locator('.v-card-aside').evaluate((el) => getComputedStyle(el).display), 'none', 'plugin sidebar is display:none in immersive'); assert.equal(await page.locator('.v-card-aside').isVisible(), false);
    assert.equal(await page.locator('.topbar').count(), 0, 'no host navigation is rendered inside the immersive plugin document'); assert.equal(await hostPage.locator('iframe[data-plugin-frame="stage"]').count(), 1, 'the stage remains the single same-origin plugin iframe mounted by the host');
    await assertCompactTopbar('immersive waiting', '等待你的行动', { immersive: true });
    assert.equal(await page.locator('[data-action="card-open-backstage"]').count(), 0, 'no Backstage entry in immersive mode'); assert.equal(await page.locator('[data-testid="backstage"]').count(), 0, 'no Backstage drawer in immersive mode');
    const story = page.locator('.v-story-card'); assert.equal(await story.count(), 1, 'one story card remains in immersive mode'); assert.ok(await story.isVisible(), 'story card visible in immersive mode'); assert.ok((await story.innerText()).includes(trace.finalNarrative), 'immersive story card shows latest post-stop narrative'); assert.equal((await story.innerText()).includes(trace.abortedNarrative), false, 'aborted auto draft never appears in immersive card');
    assert.ok(await page.locator('.v-card-composer').isVisible(), 'composer footer visible in immersive mode'); assert.ok(await page.locator('#card-story-input').isVisible(), 'action input visible in immersive mode'); assert.ok(await page.locator('.v-card-composer [data-action="card-act"]').isVisible(), 'action button visible in immersive mode');
    assert.ok(await page.locator('[data-testid="card-pacing-status"]').isVisible(), 'pacing readout remains visible in immersive mode'); assert.equal((await page.locator('[data-testid="card-pacing-status"]').innerText()).trim(), '每刻 7 分钟 · 间隔 0.3 秒', 'pacing readout shows saved values in immersive mode');
    await assertWaitingFooterControls('immersive waiting');
    await page.waitForTimeout(300); await page.screenshot({ path: path.join(shots, 'v1.3-fullscreen.png') });
    await topbar.locator('[data-action="card-toggle-fullscreen"]').click();
    await waitUntil(async () => page.evaluate(() => !document.documentElement.classList.contains('v-plot-immersive') && !document.querySelector('.v-card-stage')?.classList.contains('is-immersive') && !document.fullscreenElement), 7000, 70, 'immersive and native fullscreen exited');
    assert.equal(await page.locator('html.v-plot-immersive').count(), 0, 'html immersive class removed'); assert.equal(await page.locator('.v-card-stage.is-immersive').count(), 0, 'stage leaves immersive'); assert.equal(await stage.getAttribute('data-immersive'), 'false');
    assert.ok(await page.locator('.v-card-aside').isVisible(), 'plugin sidebar restored after exiting immersive'); assert.notEqual(await page.locator('.v-card-aside').evaluate((el) => getComputedStyle(el).display), 'none');
    assert.ok(await hostTopbar.isVisible(), 'host topbar remains intact outside the plugin after exiting immersive'); assert.equal(await page.locator('.topbar').count(), 0, 'host navigation is never duplicated into the plugin document');
    await assertCompactTopbar('after exiting immersive', '等待你的行动');
    assert.equal(await story.count(), 1); assert.ok(await story.isVisible()); assert.ok((await story.innerText()).includes(trace.finalNarrative)); assert.ok(await page.locator('.v-card-composer').isVisible());
    assert.equal((await page.locator('[data-testid="card-pacing-status"]').innerText()).trim(), '每刻 7 分钟 · 间隔 0.3 秒'); await assertWaitingFooterControls('immersive exited');
  });

  await step('底栏回放与刷新：仍是同一张故事卡，历史不堆叠；刷新后角色/模型持久化且顶部保持紧凑工作栏', async () => {
    const composer = page.locator('.v-card-composer');
    await composer.locator('[data-action="card-replay"]').click(); await page.waitForFunction(() => window.__itavern.worldStage.replay.active);
    for (const action of ['card-replay-prev', 'card-replay-play', 'card-replay-next', 'card-replay-exit']) {
      assert.equal(await page.locator(`.v-card-head [data-action="${action}"]`).count(), 0, `replay control ${action} must not sit in the header`);
      const button = composer.locator(`[data-action="${action}"]`).first(); await button.waitFor({ state: 'visible', timeout: 6000 }); assert.ok(await button.isVisible(), `replay control ${action} should be visible in the composer footer`);
    }
    assert.equal(await page.locator('.v-story-card').count(), 1); assert.ok(await page.locator('.v-card-replay-note').innerText().then((t) => t.includes('不调用模型')));
    const callsBefore = reqs.length;
    const seq = await page.evaluate((expected) => window.__itavern.worldStage.events.find((e) => e.type === 'narrative.committed' && e.payload?.text === expected).seq, narrativeText);
    assert.ok(Number.isFinite(seq), 'full-cast narrative event is available for historical replay');
    await page.evaluate((s) => window.__itavern.worldStage.seekReplay(s), seq);
    await waitUntil(async () => (await page.locator('.v-story-card').innerText()).includes(narrativeText), 5000, 70, 'replay renders history in single card');
    assert.equal(await page.locator('.v-story-card').count(), 1); assert.equal(await page.locator('.v-card-replay-note').count(), 1); assert.equal(reqs.length, callsBefore, 'replay never calls a model');
    await composer.locator('[data-action="card-replay-exit"]').click(); await page.waitForFunction(() => !window.__itavern.worldStage.replay.active);
    await hostPage.reload({ waitUntil: 'domcontentloaded' }); await hostPage.waitForFunction(() => window.__itavern?.app?.loaded === true, null, { timeout: 16000 }); await goTab('stage'); await page.waitForSelector('.v-card-stage .v-story-card');
    const persisted = await castSnapshot(); assert.equal(persisted.items.length, 5, 'all five actors persist'); assert.equal(persisted.items.find((a) => a.id === 'actor-b').configId, cfgAlt.id); assert.equal(persisted.items.find((a) => a.id === 'actor-a').configId, null); assert.equal(persisted.items.find((a) => a.kind === 'manual').configId, null);
    assert.equal(await page.locator('.v-story-card').count(), 1); const reloadedCardText = await page.locator('.v-story-card').innerText(); assert.ok(reloadedCardText.includes(trace.finalNarrative), 'reloaded card shows latest committed post-stop narrative'); assert.equal(reloadedCardText.includes(narrativeText), false, 'reloaded card is single-latest, not stacked history'); assert.equal(reloadedCardText.includes(trace.abortedNarrative), false, 'aborted auto draft never persisted');
    const persistedSidebar = page.locator('.v-card-session').first();
    assert.equal((await persistedSidebar.locator('strong').innerText()).trim(), '旧港主卡', 'reloaded sidebar still shows the cleaned story title');
    const persistedMeta = (await persistedSidebar.locator('small').innerText()).trim();
    assert.ok(persistedMeta.startsWith(`刻度 ${trace.finalTick} · `), `reloaded sidebar subtitle shows raw tick progress; got: ${persistedMeta}`);
    assert.equal(/第一幕|第二幕|当前剧情|开场|第1日|大厅/.test(persistedMeta), false, `reloaded sidebar subtitle contains no generic/default wording; got: ${persistedMeta}`);
    await assertCompactTopbar('after reload', '等待你的行动');
    await assertPracticalShell('after reload');
    await assertWaitingFooterControls('after reload');
    const reloadedPacing = await api(`/api/stage/sessions/${trace.sid}/pacing`); assert.equal(reloadedPacing.pacing.auto, false); assert.equal(reloadedPacing.pacing.phase, 'idle'); assert.equal(reloadedPacing.pacing.nextTickAt, null); assert.ok(Math.abs(reloadedPacing.pacing.tickIntervalSeconds - 0.3) < 1e-9); assert.equal(reloadedPacing.pacing.tickMinutes, 7); assert.equal(reloadedPacing.pacing.lastSelection?.source, 'director'); assert.deepEqual(reloadedPacing.pacing.lastSelection?.actorIds, ['actor-b']);
    assert.deepEqual(reloadedPacing.defaults, { tickIntervalSeconds: 0.3, tickMinutes: 7 }, 'saved pacing becomes the defaults returned for future sessions'); assert.equal(reloadedPacing.defaultsSource, 'stage.runtime');
    assert.equal((await page.locator('[data-testid="card-pacing-status"]').innerText()).trim(), '每刻 7 分钟 · 间隔 0.3 秒', 'reloaded footer restores saved pacing readout'); assert.equal(await page.locator('.v-card-composer [data-action="card-auto-stop"]').count(), 0, 'reloaded session is not auto-running'); assert.equal(await page.locator('.v-card-composer [data-action="card-resume"]').count(), 0);
    assert.equal((await page.locator('.v-card-head.v-card-topbar .v-card-topbar-count').innerText()).trim(), '4 名参与角色');
    assert.equal(await page.locator('.v-card-stage img, .v-card-stage .v-world-beat').count(), 0);
    assert.equal(await page.evaluate(() => typeof window.__bad), 'undefined', 'reloaded show must not execute rich source scripts');
    assert.deepEqual(pageErrors, []); assert.equal(consoleErrors.filter((e) => !e.includes('favicon')).length, 0, consoleErrors.join('\n'));
  });

  await step('自定义背景：每篇剧情独立上传、上下全覆盖与半透明顶底栏、刷新与全屏保持，并可恢复默认', async () => {
    let header = page.locator('.v-card-head.v-card-topbar');
    const openBg = header.locator('[data-action="card-open-background"]'); await openBg.click();
    let dialog = page.locator('[data-testid="story-background-dialog"]'); await dialog.waitFor({ state: 'visible' });
    assert.ok((await dialog.innerText()).includes('当前使用默认背景'), 'new story starts with the default background');
    assert.equal(await page.locator('.v-card-stage.has-custom-bg').count(), 0, 'no custom background class before upload');
    const png = fs.readFileSync(path.join(ROOT, 'public', 'brand-yln.png'));
    await dialog.locator('[data-testid="story-background-file"]').setInputFiles({ name: '雨夜品牌背景.png', mimeType: 'image/png', buffer: png });
    await waitUntil(async () => (await dialog.locator('[data-testid="story-background-name"]').count()) === 1, 7000, 60, 'background metadata saved');
    assert.equal((await dialog.locator('[data-testid="story-background-name"]').innerText()).trim(), '雨夜品牌背景.png');
    await waitUntil(async () => page.locator('[data-testid="story-background-preview"] img').evaluate((img) => img.complete && img.naturalWidth > 0).catch(() => false), 7000, 70, 'background preview decoded');
    assert.equal(await page.locator('.v-card-stage.has-custom-bg').count(), 1, 'entire story workspace switches to custom background');
    const bgUrl = await page.locator('[data-testid="story-background-preview"] img').getAttribute('src'); assert.ok(bgUrl?.startsWith('/api/stage/sessions/') && bgUrl.includes('/background?v='), 'versioned per-story background URL');
    const raw = await fetch(new URL(bgUrl, base)); assert.equal(raw.status, 200); assert.equal(raw.headers.get('content-type'), 'image/png'); assert.equal(raw.headers.get('cache-control'), 'private, max-age=31536000, immutable'); assert.ok(Buffer.from(await raw.arrayBuffer()).equals(png), 'stored bytes match the uploaded image');
    await dialog.locator('[data-action="card-background-close"]').click(); await dialog.waitFor({ state: 'hidden' });
    await waitUntil(async () => (await page.locator('.v-card-stage').evaluate((el) => getComputedStyle(el).backgroundImage)).includes(bgUrl), 5000, 60, 'custom background visible with readability veil');
    const coverage = await page.locator('.v-card-stage').evaluate((el) => {
      const root = el.getBoundingClientRect(), head = el.querySelector('.v-card-head').getBoundingClientRect(), composer = el.querySelector('.v-card-composer').getBoundingClientRect();
      const rootStyle = getComputedStyle(el), headStyle = getComputedStyle(el.querySelector('.v-card-head')), composerStyle = getComputedStyle(el.querySelector('.v-card-composer')), deckStyle = getComputedStyle(el.querySelector('.v-card-deck'));
      const blurOf = (style) => style.backdropFilter !== 'none' ? style.backdropFilter : style.webkitBackdropFilter;
      return { coversTop: root.top <= head.top + 0.5, coversBottom: root.bottom >= composer.bottom - 0.5, rootImage: rootStyle.backgroundImage, rootColor: rootStyle.backgroundColor, headImage: headStyle.backgroundImage, headColor: headStyle.backgroundColor, headBlur: blurOf(headStyle), composerImage: composerStyle.backgroundImage, composerColor: composerStyle.backgroundColor, composerBlur: blurOf(composerStyle), deckImage: deckStyle.backgroundImage, deckColor: deckStyle.backgroundColor };
    });
    assert.equal(coverage.coversTop && coverage.coversBottom, true, 'one background layer spans from top info bar through bottom controls'); assert.ok(coverage.rootImage.includes('linear-gradient') && coverage.rootImage.includes(bgUrl), 'root carries readability veil over custom image');
    assert.equal(coverage.headColor, 'rgba(0, 0, 0, 0)', 'top info bar no longer an opaque block'); assert.ok(coverage.headImage.includes('linear-gradient') && coverage.headBlur.includes('blur'), 'top bar is a translucent blurred gradient: ' + JSON.stringify(coverage)); assert.equal(coverage.composerColor, 'rgba(0, 0, 0, 0)', 'bottom composer no longer an opaque block'); assert.ok(coverage.composerImage.includes('linear-gradient') && coverage.composerBlur.includes('blur'), 'bottom bar is a translucent blurred gradient');
    assert.equal(coverage.deckImage, 'none', 'reading area lets the single workspace background show through'); assert.equal(coverage.deckColor, 'rgba(0, 0, 0, 0)');
    await page.screenshot({ path: path.join(shots, 'v2.6-story-background.png') });
    await header.locator('[data-action="card-toggle-fullscreen"]').click();
    await page.waitForFunction(() => document.documentElement.classList.contains('v-plot-immersive') && !!document.querySelector('.v-card-stage.has-custom-bg'));
    assert.equal(await page.locator('.v-card-stage.has-custom-bg').count(), 1, 'custom background stays visible in immersive mode');
    const immersiveBg = await page.locator('.v-card-stage').evaluate((el) => ({ bg: getComputedStyle(el).backgroundImage, head: getComputedStyle(el.querySelector('.v-card-head')).backgroundColor, composerBlur: (() => { const s = getComputedStyle(el.querySelector('.v-card-composer')); return (s.backdropFilter && s.backdropFilter !== 'none' ? s.backdropFilter : s.webkitBackdropFilter) || 'none'; })(), deck: getComputedStyle(el.querySelector('.v-card-deck')).backgroundImage }));
    assert.ok(immersiveBg.bg.includes(bgUrl), 'immersive keeps the same full-workspace background'); assert.equal(immersiveBg.head, 'rgba(0, 0, 0, 0)'); assert.ok(immersiveBg.composerBlur.includes('blur')); assert.equal(immersiveBg.deck, 'none');
    await header.locator('[data-action="card-toggle-fullscreen"]').click(); await page.waitForFunction(() => !document.documentElement.classList.contains('v-plot-immersive'));
    await hostPage.reload({ waitUntil: 'domcontentloaded' }); await hostPage.waitForFunction(() => window.__itavern?.app?.loaded === true, null, { timeout: 16000 }); await goTab('stage'); await page.waitForSelector('.v-card-deck');
    await waitUntil(async () => (await page.locator('.v-card-stage.has-custom-bg').count()) === 1, 10000, 90, 'custom background persists after reload');
    header = page.locator('.v-card-head.v-card-topbar'); dialog = page.locator('[data-testid="story-background-dialog"]');
    await header.locator('[data-action="card-open-background"]').click(); await dialog.waitFor({ state: 'visible' });
    await dialog.locator('[data-action="card-background-clear"]').click();
    await waitUntil(async () => (await page.locator('.v-card-stage.has-custom-bg').count()) === 0, 6000, 60, 'restore default background');
    const gone = await fetch(new URL(bgUrl, base)); assert.equal(gone.status, 404, 'cleared background bytes are no longer served');
    await dialog.locator('[data-action="card-background-close"]').click();
  });
  assert.ok(mainBook.entries.some((e) => e.id === 'entry-person' && e.isCharacter));
}

try { await main(); } catch (err) { failures.push('fatal: ' + (err?.stack || err)); console.error(err); } finally {
  try { await browser?.close(); } catch {}
  try { backend?.kill(); } catch {}
  try { upstream?.close(); } catch {}
  if (fs.existsSync(tempDir)) { try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {} }
}
const passed = results.filter((r) => r.ok).length;
console.log(`\n--- Default card UI browser E2E: ${passed}/${results.length} steps passed ---`);
if (failures.length) { console.log('FAILURES:\n' + failures.join('\n')); process.exit(1); }
console.log('ALL DEFAULT CARD UI BROWSER STEPS PASSED');
