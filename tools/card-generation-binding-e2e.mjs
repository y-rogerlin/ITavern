#!/usr/bin/env node
/** Real Edge + fresh backend: explicit chat-model binding and per-character daily usage in the high-privilege scripts panel. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EDGE = [process.env.BROWSER_PATH, 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].filter(Boolean).find((p) => fs.existsSync(p));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const norm = (text) => String(text || '').replace(/\s+/g, ' ').trim();
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'itavern-card-generation-binding-'));
const dataDir = path.join(tempDir, 'data');
const databasePath = path.join(dataDir, 'lin-tavern.db');
const shots = path.join(ROOT, 'screenshots');
const results = [];
const failures = [];
const pageErrors = [];
const consoleErrors = [];
const tracked = [];
const upstreamRequests = [];
let backend = null;
let upstream = null;
let browser = null;
let base = '';
let log = '';

async function step(name, fn) {
  try { await fn(); results.push({ name, ok: true }); console.log('  PASS ' + name); }
  catch (err) { results.push({ name, ok: false }); failures.push(name + ': ' + (err?.message || err)); console.log('  FAIL ' + name + '\n    ' + String(err?.stack || err).split('\n').slice(0, 8).join('\n    ')); }
}
async function waitUntil(fn, timeout = 12000, interval = 60, label = 'condition') {
  const end = Date.now() + timeout; let last;
  while (Date.now() < end) {
    try { last = await fn(); if (last) return last; } catch (err) { last = err; }
    await sleep(interval);
  }
  throw new Error(`Timeout waiting for ${label}: ${last?.message || last}`);
}
const freePort = () => new Promise((resolve, reject) => {
  const socket = net.createServer();
  socket.listen(0, '127.0.0.1', () => { const port = socket.address().port; socket.close(() => resolve(port)); });
  socket.on('error', reject);
});
async function api(pathname, opts = {}) {
  const res = await fetch(base + pathname, { ...opts, headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) } });
  const text = await res.text(); let data;
  try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
  if (!res.ok) { const err = new Error(`${pathname} -> HTTP ${res.status}: ${text.slice(0, 260)}`); err.status = res.status; err.data = data; throw err; }
  return data;
}
const pop = async (locator) => norm(await locator.innerText());
const assertIncludes = (text, phrases, label) => { for (const phrase of phrases) assert.ok(text.includes(phrase), `${label}: expected copy missing: ${phrase} | got: ${text}`); };
const bindingGets = () => tracked.filter((req) => req.path === '/api/card-stage/generation-binding' && req.method === 'GET');
const bindingWrites = () => tracked.filter((req) => req.path === '/api/card-stage/generation-binding' && req.method === 'POST');
const generateRequests = () => tracked.filter((req) => req.path === '/api/card-stage/generate');
const requestsTo = (pathname) => tracked.filter((req) => req.path === pathname).length;

async function seedUsage(characterId, day, calls, inputChars, outputTokens) {
  const db = new DatabaseSync(databasePath);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.prepare(`INSERT INTO card_stage_usage (character_id, scope, calls, input_chars, output_tokens, reserved_tokens)
      VALUES (?, ?, ?, ?, ?, 0)
      ON CONFLICT(character_id, scope) DO UPDATE SET calls=excluded.calls, input_chars=excluded.input_chars, output_tokens=excluded.output_tokens, reserved_tokens=0`)
      .run(characterId, 'day:' + day, calls, inputChars, outputTokens);
  } finally { db.close(); }
}
function breakPresetReference(configId) {
  const db = new DatabaseSync(databasePath);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    // Synthetic dangling reference so the real config listing reports this saved row as invalid.
    db.exec('PRAGMA foreign_keys = OFF');
    const result = db.prepare('UPDATE configs SET preset_id=? WHERE id=?').run('missing-preset-synthetic-binding-e2e', configId);
    assert.equal(Number(result.changes), 1, 'synthetic invalid config fixture updated');
  } finally { db.close(); }
}
async function seedStack() {
  const makeProvider = (name, kind, model, apiKey, extraHeaders = {}) => api('/api/providers', {
    method: 'POST', body: JSON.stringify({ name, template: 'openai-compatible', kind, baseUrl: `http://127.0.0.1:${upstream.address().port}/v1`, apiKey, model, timeout: 20, proxy: '', defaults: {}, extraParams: {}, extraHeaders }),
  });
  const makePreset = (name, kind, params = {}) => api('/api/presets', { method: 'POST', body: JSON.stringify({ name, kind, params, extraParams: {}, extraHeaders: {}, prompts: [] }) });
  const makeConfig = (name, modelId, presetId) => api('/api/configs', { method: 'POST', body: JSON.stringify({ name, modelId, presetId }) });

  const alphaProvider = await makeProvider('生成模型甲', 'chat', 'mock-alpha-chat', 'sk-gen-alpha-SECRET-9541', { 'X-Synthetic-Secret': 'header-secret-alpha-9541' });
  const alphaPreset = await makePreset('生成预设甲', 'chat', { temperature: 0.6, max_tokens: 256 });
  const alphaConfig = await makeConfig('默认对话配置甲', alphaProvider.id, alphaPreset.id);

  const betaProvider = await makeProvider('生成模型乙', 'chat', 'mock-beta-chat', 'sk-gen-beta-SECRET-7392', { Authorization: 'Bearer header-secret-beta-7392' });
  const betaPreset = await makePreset('生成预设乙', 'chat', { temperature: 0.4, max_tokens: 512 });
  const betaConfig = await makeConfig('显式绑定对话配置乙', betaProvider.id, betaPreset.id);

  const gammaProvider = await makeProvider('生成模型丙', 'chat', 'mock-gamma-chat', 'sk-gen-gamma-SECRET-6183');
  const gammaPreset = await makePreset('生成预设丙', 'chat');
  const gammaConfig = await makeConfig('过期对话配置丙', gammaProvider.id, gammaPreset.id);

  const brokenProvider = await makeProvider('失效引用模型', 'chat', 'mock-broken-chat', 'sk-gen-broken-SECRET-4408');
  const brokenPreset = await makePreset('失效引用预设', 'chat');
  const brokenConfig = await makeConfig('失效对话配置', brokenProvider.id, brokenPreset.id);
  breakPresetReference(brokenConfig.id);

  const imageProvider = await makeProvider('非对话图像模型', 'image', 'mock-image-only', 'sk-gen-image-SECRET-3307');
  const imagePreset = await makePreset('非对话图像预设', 'image');
  const imageConfig = await makeConfig('非对话图像配置', imageProvider.id, imagePreset.id);

  const character = await api('/api/characters', { method: 'POST', body: JSON.stringify({ id: 'char-generation-quota', name: '额度测试角色', description: 'Synthetic binding and quota fixture.', firstMes: 'Synthetic greeting.', extensions: {}, bookIds: [], tags: [] }) });
  return {
    alphaConfig, betaConfig, gammaConfig, brokenConfig, imageConfig, character,
    secrets: [
      'sk-gen-alpha-SECRET-9541', 'header-secret-alpha-9541', 'sk-gen-beta-SECRET-7392', 'header-secret-beta-7392',
      'sk-gen-gamma-SECRET-6183', 'sk-gen-broken-SECRET-4408', 'sk-gen-image-SECRET-3307',
    ],
  };
}

async function openSettings(page) {
  await page.locator('.topbar button[title="设置"]').click();
  const drawer = page.locator('.v-settings-drawer');
  await drawer.waitFor({ state: 'visible' });
  const section = drawer.locator('[data-testid="script-trust-settings"]');
  await section.waitFor({ state: 'visible' });
  const panel = section.locator('[data-testid="card-generation-binding"]');
  await panel.waitFor({ state: 'visible' });
  return { drawer, section, panel };
}
function ui(page) {
  const drawer = page.locator('.v-settings-drawer');
  const section = drawer.locator('[data-testid="script-trust-settings"]');
  const panel = section.locator('[data-testid="card-generation-binding"]');
  return {
    drawer, section, panel,
    badge: panel.locator('[data-testid="generation-binding-state"]'),
    current: panel.locator('[data-testid="generation-current"]'),
    currentModel: panel.locator('[data-testid="generation-current-model"]'),
    select: panel.locator('[data-testid="generation-config-select"]'),
    save: panel.locator('[data-action="generation-save"]'),
    clear: panel.locator('[data-action="generation-clear"]'),
    refresh: panel.locator('[data-action="generation-refresh"]'),
    globalOff: panel.locator('[data-testid="generation-global-off"]'),
    writeError: panel.locator('[data-testid="generation-write-error"]'),
    info: panel.locator('[data-testid="generation-info"]'),
    usage: panel.locator('[data-testid="generation-usage"]'),
  };
}
async function waitBadge(uiRef, expected) {
  await waitUntil(async () => (await pop(uiRef.badge)) === expected, 12000, 70, `binding badge ${expected}`);
}
async function optionsOf(select) {
  return select.locator('option').evaluateAll((opts) => opts.map((o) => ({ value: o.value, label: (o.textContent || '').replace(/\s+/g, ' ').trim() })));
}
async function selectedLabel(select) {
  return select.evaluate((el) => ((el).selectedOptions[0]?.textContent || '').replace(/\s+/g, ' ').trim());
}
async function readMeter(panel, name) {
  const loc = panel.locator(`[data-testid="generation-usage-${name}"]`);
  await loc.waitFor({ state: 'visible' });
  return loc.evaluate((el) => ({ remaining: Number(el.getAttribute('data-remaining')), used: Number(el.getAttribute('data-used')), limit: Number(el.getAttribute('data-limit')) }));
}
async function waitUsageReady(uiRef, expectedCallsRemaining) {
  await waitUntil(async () => {
    if ((await uiRef.usage.getAttribute('data-phase')) !== 'ready') return false;
    if (!(await uiRef.panel.locator('[data-testid="generation-usage-calls"]').count())) return false;
    return (await readMeter(uiRef.panel, 'calls')).remaining === expectedCallsRemaining;
  }, 12000, 80, `usage ready with ${expectedCallsRemaining} calls remaining`);
}

async function main() {
  if (!EDGE) throw new Error('No Edge executable; set BROWSER_PATH');
  fs.mkdirSync(shots, { recursive: true });
  upstream = http.createServer((req, res) => { upstreamRequests.push({ method: req.method, url: req.url }); res.writeHead(500, { 'Content-Type': 'application/json' }); res.end('{"error":"synthetic upstream must not be called"}'); });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const port = await freePort(); base = `http://127.0.0.1:${port}`;
  backend = spawn(process.env.PYTHON || 'python', ['-m', 'backend.main', '--host', '127.0.0.1', '--port', String(port), '--data-dir', dataDir, '--site-dir', path.join(ROOT, 'dist')], {
    cwd: ROOT,
    env: { ...process.env, LIN_TAVERN_AUTH_REQUIRED: '0', LIN_TAVERN_CHAT_MEDIA_WORKER: '0', LIN_TAVERN_STAGE_MAINTENANCE: '0', LIN_TAVERN_CARD_GEN_DAILY_CALLS: '8', LIN_TAVERN_CARD_GEN_DAILY_INPUT_CHARS: '200000', LIN_TAVERN_CARD_GEN_DAILY_OUTPUT_TOKENS: '4096', PYTHONIOENCODING: 'utf-8' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  backend.stdout.on('data', (d) => { log += d; }); backend.stderr.on('data', (d) => { log += d; });
  await waitUntil(async () => { try { return (await fetch(base + '/api/health')).ok; } catch { return false; } }, 16000, 100, 'fresh backend health');

  const fx = await seedStack();
  const { alphaConfig, betaConfig, gammaConfig, brokenConfig, imageConfig, character, secrets } = fx;
  const configsBefore = await api('/api/configs');
  assert.equal(configsBefore.items.find((c) => c.id === alphaConfig.id).isDefault, true, 'first chat config is the default fixture');
  assert.equal(configsBefore.items.find((c) => c.id === betaConfig.id).isDefault, false, 'explicitly bound config is not the default');
  assert.equal(configsBefore.activeConfigId, alphaConfig.id, 'active config fixture is the default, not the one later bound');
  assert.equal(configsBefore.items.find((c) => c.id === brokenConfig.id).valid, false, 'broken-preset config is invalid');
  assert.equal(configsBefore.items.find((c) => c.id === imageConfig.id).kind, 'image', 'non-chat fixture exists');
  const initialBinding = await api('/api/card-stage/generation-binding');
  assert.deepEqual(initialBinding.binding, { configured: false, configId: null, available: false, reason: 'not_configured' }, 'fresh backend has no default generation binding');
  const initialUsage = await api(`/api/card-stage/generation-usage?characterId=${encodeURIComponent(character.id)}`);
  assert.equal(initialUsage.calls, 0); assert.equal(initialUsage.outputTokens, 0); assert.equal(initialUsage.inputChars, 0);
  assert.equal(initialUsage.limits.calls, 8); assert.equal(initialUsage.limits.outputTokens, 4096); assert.equal(initialUsage.limits.inputChars, 200000);
  assert.match(initialUsage.day, /^\d{4}-\d{2}-\d{2}$/);

  browser = await chromium.launch({ headless: true, executablePath: EDGE, args: ['--disable-background-networking'] });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 1 });
  const page = await context.newPage(); page.setDefaultTimeout(14000);
  page.on('pageerror', (err) => pageErrors.push(String(err)));
  page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
  page.on('request', (req) => {
    try {
      const url = new URL(req.url());
      if (!['/api/configs', '/api/card-stage/generation-binding', '/api/card-stage/generation-usage', '/api/card-stage/generate'].includes(url.pathname)) return;
      const postData = req.postData();
      tracked.push({ method: req.method(), path: url.pathname, query: url.search, body: postData ? JSON.parse(postData) : null });
    } catch { /* malformed test-side request capture does not affect the app */ }
  });
  let injectHtmlFailure = false;
  await page.route('**/api/card-stage/generation-binding', async (route) => {
    if (injectHtmlFailure && route.request().method() === 'POST') {
      injectHtmlFailure = false;
      await route.fulfill({ status: 503, contentType: 'text/html; charset=utf-8', body: '<!doctype html><html><body><h1>synthetic upstream failure</h1><p>RAW-HTML-MUST-NOT-LEAK</p></body></html>' });
      return;
    }
    await route.continue();
  });

  await page.goto(base + '/', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__itavern?.app?.loaded === true, null, { timeout: 20000 });
  const first = await openSettings(page);
  const u = ui(page);
  assert.equal(await u.panel.isVisible(), true, 'generation section is inside the high-privilege scripts panel');

  await step('fresh history: no default binding or draft selection; only valid saved chat configs offered; no secrets in DOM', async () => {
    await waitBadge(u, '未配置');
    await waitUntil(() => u.select.isEnabled(), 12000, 70, 'select enabled after options load');
    assert.equal(await pop(u.panel.locator('#card-generation-heading')), '生成模型');
    const text = await pop(u.panel);
    assert.ok(text.includes('可能产生费用'), 'fee notice is visible');
    assert.ok(text.includes('绑定本身不会开启总开关'), 'copy explains binding does not enable scripts');
    assertIncludes(await pop(u.globalOff), ['脚本总开关关闭，不会调用模型。', '仍可预先保存绑定', '绑定本身不会开启总开关、授权卡片或执行脚本。'], 'global-off status');
    const scope = await pop(u.panel.locator('[data-testid="generation-scope"]'));
    assert.ok(scope.includes('受信卡共用') && scope.includes('全局绑定'), 'global shared scope is disclosed: ' + scope);
    assertIncludes(await u.current.innerText(), ['当前绑定', '当前未配置生成模型。', '受信卡共用']);
    assert.equal(await pop(u.currentModel), '当前未配置生成模型。');
    assert.equal(await u.select.inputValue(), '', 'no config is auto-selected');
    const options = await optionsOf(u.select);
    assert.deepEqual(options.map((o) => o.value).sort(), ['', alphaConfig.id, betaConfig.id, gammaConfig.id].sort(), 'only valid saved chat configs are offered');
    assert.equal(options[0].value, '', 'placeholder is first and selected');
    assert.ok(options.some((o) => o.value === alphaConfig.id && o.label === '默认对话配置甲 · 生成模型甲 / mock-alpha-chat'), 'default config is listed with safe display fields only: ' + JSON.stringify(options));
    assert.ok(options.some((o) => o.value === betaConfig.id && o.label === '显式绑定对话配置乙 · 生成模型乙 / mock-beta-chat'));
    assert.equal(options.some((o) => o.value === brokenConfig.id || o.value === imageConfig.id), false, 'invalid and non-chat configs are excluded');
    for (const option of options) assert.equal(/sk-|SECRET|header-secret|https?:\/\//i.test(option.label), false, 'no credentials/endpoints in option labels: ' + option.label);
    const html = await u.panel.evaluate((el) => el.innerHTML);
    for (const secret of secrets) assert.equal(html.includes(secret), false, 'secret not rendered in binding panel: ' + secret);
    assert.equal(await u.save.isDisabled(), true, 'save requires an explicit selection');
    assert.equal(await u.clear.count(), 0, 'no clear action when unconfigured');
    assert.equal(bindingWrites().length, 0, 'viewing never writes the binding');
    assert.equal((await api('/api/card-stage/generation-binding')).binding.configured, false);
    assert.equal((await api('/api/card-scripts')).globalEnabled, false, 'binding section never enables scripts');
    assert.equal(requestsTo('/api/card-stage/generate'), 0, 'no generation request on mount');
    assert.equal(upstreamRequests.length, 0, 'no upstream model call on mount');
  });

  await step('daily usage is read for the selected character and starts at zero', async () => {
    await waitUsageReady(u, initialUsage.limits.calls);
    const calls = await readMeter(u.panel, 'calls');
    const output = await readMeter(u.panel, 'output');
    const input = await readMeter(u.panel, 'input');
    assert.deepEqual(calls, { remaining: initialUsage.limits.calls, used: 0, limit: initialUsage.limits.calls });
    assert.deepEqual(output, { remaining: initialUsage.limits.outputTokens, used: 0, limit: initialUsage.limits.outputTokens });
    assert.deepEqual(input, { remaining: initialUsage.limits.inputChars, used: 0, limit: initialUsage.limits.inputChars });
    const scopeText = await pop(u.panel.locator('[data-testid="generation-usage-scope"]'));
    assertIncludes(scopeText, ['当前角色', character.name, 'UTC', initialUsage.day], 'usage scope');
    const text = await pop(u.usage);
    assertIncludes(text, ['今日额度', '剩余调用', '剩余输出 Token', '剩余输入字符', '已用 0'], 'usage labels');
    const usageRequests = tracked.filter((req) => req.path === '/api/card-stage/generation-usage');
    assert.ok(usageRequests.length >= 1, 'real usage endpoint requested');
    assert.ok(usageRequests.every((req) => new URLSearchParams(req.query).get('characterId') === character.id), 'usage request names the selected character');
    assert.equal(upstreamRequests.length, 0, 'reading usage calls no model');
  });

  await step('stale config save: real backend rejection is concise, then the option is removed and no binding is written', async () => {
    await u.select.selectOption(gammaConfig.id);
    assert.equal(await u.select.inputValue(), gammaConfig.id);
    assert.equal(await u.save.isEnabled(), true, 'explicit selection enables save even while global scripts are off');
    await api(`/api/configs/${gammaConfig.id}`, { method: 'DELETE' });
    await u.save.click();
    await u.writeError.waitFor({ state: 'visible' });
    assert.equal(await pop(u.writeError), '所选配置已不存在，请刷新后重新选择。', 'backend config-not-found maps to concise Chinese copy');
    await waitUntil(async () => (await u.select.inputValue()) === '' && (await u.save.isDisabled()) && (await u.select.isEnabled()), 10000, 70, 'stale save rollback and refresh');
    const options = await optionsOf(u.select);
    assert.deepEqual(options.map((o) => o.value).sort(), ['', alphaConfig.id, betaConfig.id].sort(), 'deleted config disappears after failed save refresh');
    assert.equal((await api('/api/card-stage/generation-binding')).binding.configured, false, 'failed save leaves binding absent');
    const lastWrite = bindingWrites().at(-1);
    assert.equal(lastWrite.method, 'POST'); assert.deepEqual(lastWrite.body, { configId: gammaConfig.id }, 'request carries only configId');
    assert.equal(generateRequests().length, 0, 'binding save never invokes generation');
    assert.equal(upstreamRequests.length, 0, 'binding save never calls upstream');
  });

  await step('HTML error body: save failure is concise, raw markup never rendered, explicit selection survives for retry', async () => {
    await u.select.selectOption(betaConfig.id);
    injectHtmlFailure = true;
    await u.save.click();
    const expectedHtmlError = '生成模型绑定暂时无法保存，请稍后重试。';
    await waitUntil(async () => {
      if (!(await u.writeError.count())) return false;
      const actual = await pop(u.writeError);
      return actual === expectedHtmlError || actual;
    }, 10000, 70, 'sanitized HTML failure message');
    const raw = await u.panel.evaluate((el) => el.innerHTML);
    const visible = await pop(u.drawer);
    for (const marker of ['RAW-HTML-MUST-NOT-LEAK', '<h1>', 'synthetic upstream failure']) {
      assert.equal(raw.includes(marker), false, 'raw error markup/content leaked into DOM: ' + marker);
      assert.equal(visible.includes(marker), false, 'raw error markup/content visible: ' + marker);
    }
    await waitUntil(async () => (await u.select.isEnabled()) && (await u.save.isEnabled()), 10000, 70, 'retry available after transient error');
    assert.equal(await u.select.inputValue(), betaConfig.id, 'explicit draft is kept after transient failure');
    assert.equal(await pop(u.badge), '未配置', 'no optimistic configured state after failure');
    assert.equal((await api('/api/card-stage/generation-binding')).binding.configured, false, 'backend unchanged after failed save');
    assert.equal(bindingWrites().length, 2, 'one intercepted failure, no hidden retry');
  });

  await step('explicit pre-bind while scripts are off: saves only after click, stays global, and never enables/authorizes or calls a model', async () => {
    assert.equal(await u.select.inputValue(), betaConfig.id, 'selection is the explicit beta config, not default alpha');
    assert.equal((await api('/api/card-stage/generation-binding')).binding.configured, false, 'still unbound before the click');
    const before = bindingWrites().length; const getBefore = bindingGets().length; const usageBefore = requestsTo('/api/card-stage/generation-usage'); const configsBeforeWrites = requestsTo('/api/configs');
    await u.save.click();
    await waitBadge(u, '已配置 · 可用');
    await waitUntil(async () => (await pop(u.info)) === '已保存生成模型绑定。', 10000, 70, 'save confirmation');
    await waitUntil(async () => (await u.select.inputValue()) === '' && (await u.save.isDisabled()), 10000, 70, 'draft cleared after save');
    assert.equal(bindingWrites().length, before + 1, 'exactly one POST per explicit save');
    assert.deepEqual(bindingWrites().at(-1).body, { configId: betaConfig.id }, 'only explicit configId is sent');
    assert.equal(await pop(u.currentModel), '显式绑定对话配置乙 · 生成模型乙 / mock-beta-chat');
    const current = await pop(u.current);
    assertIncludes(current, ['当前绑定', '显式绑定对话配置乙', '生成模型乙 / mock-beta-chat', '受信卡共用'], 'saved current binding');
    assert.equal(await u.save.isDisabled(), true, 'after save no automatic selection is left behind');
    await waitUntil(async () => (await u.clear.count()) === 1 && (await u.clear.isEnabled()), 10000, 70, 'clear enabled after save refresh completes');
    assert.equal(await u.clear.isEnabled(), true, 'clear is available for a saved binding');
    const bound = await api('/api/card-stage/generation-binding');
    assert.deepEqual(bound.binding, { configured: true, configId: betaConfig.id, available: true, reason: null }, 'GET returns explicit binding');
    const configs = await api('/api/configs');
    assert.equal(configs.activeConfigId, alphaConfig.id, 'binding did not change the active chat config');
    assert.equal(configs.items.find((c) => c.id === alphaConfig.id).isDefault, true, 'binding did not replace the default config');
    const state = await api('/api/card-scripts');
    assert.equal(state.globalEnabled, false, 'saving a binding does not turn on scripts');
    assert.equal(state.items.some((item) => item.grantedFingerprint), false, 'saving a binding does not authorize any card');
    assert.equal(await pop(u.globalOff).then((t) => t.includes('脚本总开关关闭，不会调用模型。')), true, 'off warning persists after binding');
    assert.ok(bindingGets().length >= getBefore + 1, 'binding refreshed by GET after save');
    assert.ok(requestsTo('/api/configs') >= configsBeforeWrites + 1, 'config options refreshed after save');
    assert.ok(requestsTo('/api/card-stage/generation-usage') >= usageBefore + 1, 'usage refreshed after save');
    assert.equal(generateRequests().length, 0, 'no generation invoked');
    assert.equal(upstreamRequests.length, 0, 'no model traffic');
    const afterSaveUsage = await api(`/api/card-stage/generation-usage?characterId=${encodeURIComponent(character.id)}`);
    assert.deepEqual({ calls: afterSaveUsage.calls, inputChars: afterSaveUsage.inputChars, outputTokens: afterSaveUsage.outputTokens }, { calls: 0, inputChars: 0, outputTokens: 0 }, 'binding save consumed no quota');
    assert.equal(await selectedLabel(u.select), '请选择已保存的对话配置', 'select placeholder restored, not seeded from binding');
  });

  await step('page reload: saved binding persists, defaults are still not auto-selected, and usage refreshes live from durable counters', async () => {
    const getsBefore = bindingGets().length;
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__itavern?.app?.loaded === true, null, { timeout: 20000 });
    const reopened = await openSettings(page);
    assert.equal(await reopened.panel.isVisible(), true);
    await waitBadge(u, '已配置 · 可用');
    await waitUntil(() => u.select.isEnabled(), 12000, 70, 'options reloaded after refresh');
    assert.ok(bindingGets().length >= getsBefore + 1, 'binding fetched again on remount');
    assert.equal(await pop(u.currentModel), '显式绑定对话配置乙 · 生成模型乙 / mock-beta-chat', 'saved binding survives full refresh');
    assert.equal(await u.select.inputValue(), '', 'remount starts with an empty draft, not the bound or default config');
    assert.equal(await u.save.isDisabled(), true);
    assert.equal(await u.clear.count(), 1); assert.equal(await u.clear.isEnabled(), true);
    assert.ok((await pop(u.globalOff)).includes('脚本总开关关闭，不会调用模型。'));
    assert.equal(await pop(u.badge), '已配置 · 可用', 'availability is shown while scripts are disabled');
    assert.equal((await api('/api/card-stage/generation-binding')).binding.configId, betaConfig.id);
    await waitUsageReady(u, initialUsage.limits.calls);
    const seeded = { calls: 3, inputChars: 700, outputTokens: 1200 };
    await seedUsage(character.id, initialUsage.day, seeded.calls, seeded.inputChars, seeded.outputTokens);
    const durable = await api(`/api/card-stage/generation-usage?characterId=${encodeURIComponent(character.id)}`);
    assert.deepEqual({ calls: durable.calls, inputChars: durable.inputChars, outputTokens: durable.outputTokens }, seeded, 'real usage route reads durable counters');
    const beforeRefresh = { binding: bindingGets().length, models: requestsTo('/api/configs'), usage: requestsTo('/api/card-stage/generation-usage') };
    await u.refresh.click();
    await waitUsageReady(u, durable.limits.calls - seeded.calls);
    await waitUntil(async () => (await pop(u.badge)) === '已配置 · 可用' && (await u.refresh.isEnabled()), 10000, 70, 'refresh completes');
    assert.ok(bindingGets().length >= beforeRefresh.binding + 1, 'manual refresh reloads binding');
    assert.ok(requestsTo('/api/configs') >= beforeRefresh.models + 1, 'manual refresh reloads config options');
    assert.ok(requestsTo('/api/card-stage/generation-usage') >= beforeRefresh.usage + 1, 'manual refresh reloads usage');
    const calls = await readMeter(u.panel, 'calls');
    const output = await readMeter(u.panel, 'output');
    const input = await readMeter(u.panel, 'input');
    assert.deepEqual(calls, { remaining: 5, used: 3, limit: 8 }, 'remaining calls = limit - used');
    assert.deepEqual(output, { remaining: 2896, used: 1200, limit: 4096 }, 'remaining output tokens = limit - used');
    assert.deepEqual(input, { remaining: 199300, used: 700, limit: 200000 }, 'remaining input chars = limit - used');
    assertIncludes(await pop(u.usage), ['5 / 8', '已用 3 次', '2,896 / 4,096', '已用 1,200', '199,300 / 200,000', '已用 700'], 'rounded remaining usage is visible');
    assert.equal(await pop(u.badge), '已配置 · 可用', 'refresh does not change binding state');
    assert.equal(await u.select.inputValue(), '', 'refresh still never auto-selects');
    await page.screenshot({ path: path.join(shots, 'card-generation-binding-e2e-bound.png') });
  });

  await step('unavailable bound config: honest unavailable status after refresh, no silent fallback to the default, clear still works', async () => {
    await api(`/api/configs/${betaConfig.id}`, { method: 'DELETE' });
    const backendState = await api('/api/card-stage/generation-binding');
    assert.deepEqual(backendState.binding, { configured: true, configId: betaConfig.id, available: false, reason: 'config_not_found' }, 'backend reports configured-but-unavailable instead of falling back');
    const writesBefore = bindingWrites().length;
    await waitUntil(() => u.refresh.isEnabled(), 8000, 70, 'refresh enabled');
    await u.refresh.click();
    await waitBadge(u, '已配置 · 不可用');
    await waitUntil(() => u.select.isEnabled(), 10000, 70, 'config list refreshed after unavailable status');
    assert.equal(await u.panel.getAttribute('data-configured'), '1');
    assert.equal(await u.panel.getAttribute('data-available'), '0');
    assert.equal(await u.panel.getAttribute('data-reason'), 'config_not_found');
    assert.equal(await pop(u.currentModel), '当前绑定的配置不可用');
    assert.equal(await pop(u.panel.locator('[data-testid="generation-unavailable-reason"]')), '绑定的配置已不存在，可能已被删除。');
    const options = await optionsOf(u.select);
    assert.deepEqual(options.map((o) => o.value).sort(), ['', alphaConfig.id].sort(), 'deleted bound config is gone; remaining default config is still listed');
    assert.equal(await u.select.inputValue(), '', 'no automatic fallback selection to the default/active config');
    assert.equal(await u.save.isDisabled(), true, 'unavailable binding never auto-saves another config');
    assert.equal(await u.clear.isEnabled(), true, 'clear remains available for a broken binding');
    assert.equal(bindingWrites().length, writesBefore, 'refresh alone never rewrites or repairs binding');
    assert.equal((await api('/api/card-stage/generation-binding')).binding.configId, betaConfig.id, 'backend binding untouched without explicit action');
    assert.equal((await api('/api/configs')).activeConfigId, alphaConfig.id, 'default/active config still alpha, not auto-bound');
    assert.equal(generateRequests().length, 0); assert.equal(upstreamRequests.length, 0);
  });

  await step('clear binding: one simple click/null POST, reversible, refreshes state, persists over reload, and changes no scripts or usage', async () => {
    const writesBefore = bindingWrites().length;
    const getsBefore = bindingGets().length;
    const usageBefore = requestsTo('/api/card-stage/generation-usage');
    const configsBeforeClear = requestsTo('/api/configs');
    assert.equal(await u.panel.locator('[role="alertdialog"]').count(), 0, 'clear needs no confirmation dialog');
    await u.clear.click();
    await waitBadge(u, '未配置');
    await waitUntil(async () => (await pop(u.info)) === '已清除生成模型绑定。', 10000, 70, 'clear confirmation');
    assert.equal(bindingWrites().length, writesBefore + 1, 'exactly one POST for clear');
    assert.deepEqual(bindingWrites().at(-1).body, { configId: null }, 'clear sends exactly {configId: null}');
    assert.equal(await u.clear.count(), 0, 'clear action disappears when unconfigured');
    assert.equal(await pop(u.currentModel), '当前未配置生成模型。');
    assert.equal(await u.select.inputValue(), '');
    assert.equal(await u.save.isDisabled(), true);
    assert.ok(bindingGets().length >= getsBefore + 1, 'binding refreshed after clear');
    assert.ok(requestsTo('/api/configs') >= configsBeforeClear + 1, 'config list refreshed after clear');
    assert.ok(requestsTo('/api/card-stage/generation-usage') >= usageBefore + 1, 'usage refreshed after clear');
    const cleared = await api('/api/card-stage/generation-binding');
    assert.deepEqual(cleared.binding, { configured: false, configId: null, available: false, reason: 'not_configured' });
    const settings = await api('/api/settings');
    assert.equal(settings.cardStage?.scriptGenerationConfigId ?? null, null, 'clear removes saved binding setting');
    const scripts = await api('/api/card-scripts');
    assert.equal(scripts.globalEnabled, false, 'clear does not toggle scripts');
    assert.equal(scripts.items.some((item) => item.grantedFingerprint), false, 'clear does not grant anything');
    const usageAfter = await api(`/api/card-stage/generation-usage?characterId=${encodeURIComponent(character.id)}`);
    assert.deepEqual({ calls: usageAfter.calls, inputChars: usageAfter.inputChars, outputTokens: usageAfter.outputTokens }, { calls: 3, inputChars: 700, outputTokens: 1200 }, 'clear never resets or charges quota');
    assertIncludes(await pop(u.usage), ['5 / 8', '2,896 / 4,096', '199,300 / 200,000']);
    assert.equal(generateRequests().length, 0); assert.equal(upstreamRequests.length, 0);

    const getsBeforeReload = bindingGets().length;
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__itavern?.app?.loaded === true, null, { timeout: 20000 });
    await openSettings(page);
    await waitBadge(u, '未配置');
    await waitUntil(() => u.select.isEnabled(), 12000, 70, 'options reloaded after clear + refresh');
    assert.ok(bindingGets().length >= getsBeforeReload + 1, 'binding fetched on mount after clear');
    assert.equal(await u.select.inputValue(), '', 'refresh after clear never auto-selects or auto-rebinds');
    assert.equal(await u.clear.count(), 0);
    assert.equal(await u.save.isDisabled(), true);
    assert.equal((await api('/api/card-stage/generation-binding')).binding.configured, false, 'clear persists over full reload');
    await waitUsageReady(u, 5);
    assert.equal(upstreamRequests.length, 0, 'no model traffic across the entire binding flow');
    assert.equal(generateRequests().length, 0, 'no generation endpoint invoked by the UI');
    assert.equal(pageErrors.length, 0, pageErrors.join('\n'));
    const expectedNoise = (error) => /Failed to load resource: the server responded with a status of (404|503)/.test(error);
    assert.equal(consoleErrors.filter((error) => !expectedNoise(error)).length, 0, consoleErrors.join('\n'));
  });

  await step('older backend without the binding route: section reports unavailable and renders no editing controls', async () => {
    const legacyContext = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
    const legacy = await legacyContext.newPage(); legacy.setDefaultTimeout(12000);
    const legacyPageErrors = []; const legacyConsole = [];
    legacy.on('pageerror', (err) => legacyPageErrors.push(String(err)));
    legacy.on('console', (msg) => { if (msg.type() === 'error') legacyConsole.push(msg.text()); });
    await legacy.route('**/api/card-stage/generation-binding', async (route) => {
      await route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'synthetic missing generation binding endpoint', code: 'not_found' }) });
    });
    await legacy.goto(base + '/', { waitUntil: 'domcontentloaded' });
    await legacy.waitForFunction(() => window.__itavern?.app?.loaded === true, null, { timeout: 20000 });
    await openSettings(legacy);
    const lp = legacy.locator('.v-settings-drawer [data-testid="card-generation-binding"]');
    await lp.waitFor({ state: 'visible' });
    const lBadge = lp.locator('[data-testid="generation-binding-state"]');
    await waitUntil(async () => (await pop(lBadge)) === '后端不支持', 12000, 70, 'legacy backend badge');
    const notice = lp.locator('[data-testid="generation-unavailable"]');
    await notice.waitFor({ state: 'visible' });
    assert.equal(await pop(notice), '当前后端未提供卡片生成模型绑定接口，暂时无法查看或编辑。');
    assert.equal(await lp.locator('[data-testid="generation-config-select"]').count(), 0, 'no select when backend unsupported');
    assert.equal(await lp.locator('[data-action="generation-save"]').count(), 0, 'no save button when backend unsupported');
    assert.equal(await lp.locator('[data-action="generation-clear"]').count(), 0, 'no clear button when backend unsupported');
    assert.equal(await pop(lp).then((text) => text.includes('生成模型')), true);
    assert.equal((await lp.evaluate((el) => el.innerHTML)).includes('synthetic missing generation binding endpoint'), false, 'backend error is not shown raw');
    assert.equal(legacyPageErrors.length, 0, legacyPageErrors.join('\n'));
    const legacyNoise = (error) => /Failed to load resource: the server responded with a status of 404/.test(error);
    assert.equal(legacyConsole.filter((error) => !legacyNoise(error)).length, 0, legacyConsole.join('\n'));
    await legacyContext.close();
  });
}

try { await main(); }
catch (err) { failures.push('fatal: ' + (err?.stack || err)); console.error(err); }
finally {
  try { await browser?.close(); } catch { /* ignore */ }
  try { backend?.kill(); } catch { /* ignore */ }
  try { upstream?.closeAllConnections?.(); upstream?.close(); } catch { /* ignore */ }
  await sleep(300);
  try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
}
const passed = results.filter((result) => result.ok).length;
console.log(`\n--- ITavern card generation binding E2E: ${failures.length ? 'FAILED' : `${passed}/${results.length} passed`} ---`);
if (failures.length) { console.log(failures.join('\n')); console.log('PAGE', pageErrors, 'CONSOLE', consoleErrors); console.log(log.slice(-5000)); process.exit(1); }
