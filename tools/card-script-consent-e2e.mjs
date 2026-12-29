#!/usr/bin/env node
/** Real Edge + fresh backend: privileged card-script consent only (synthetic inert scripts, never executed). */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EDGE = [process.env.BROWSER_PATH, 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].filter(Boolean).find((p) => fs.existsSync(p));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const norm = (text) => String(text || '').replace(/\s+/g, ' ').trim();
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'itavern-card-script-consent-'));
const shots = path.join(ROOT, 'screenshots');
const CARD_ID = 'char-script-consent';
const CARD_NAME = '合成脚本测试卡';
const results = [];
const failures = [];
const pageErrors = [];
const consoleErrors = [];
let backend = null;
let browser = null;
let base = '';
let log = '';

async function step(name, fn) {
  try { await fn(); results.push({ name, ok: true }); console.log('  ✓ ' + name); }
  catch (err) { results.push({ name, ok: false }); failures.push(name + ': ' + (err?.message || err)); console.log('  ✗ ' + name + '\n    ' + String(err?.stack || err).split('\n').slice(0, 7).join('\n    ')); }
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
  if (!res.ok) throw new Error(`${pathname} -> HTTP ${res.status}: ${text.slice(0, 220)}`);
  return data;
}
const textOf = async (locator) => norm(await locator.innerText());
const assertIncludes = (text, phrases, label) => { for (const phrase of phrases) assert.ok(text.includes(phrase), `${label}: expected copy missing: ${phrase} | got: ${text}`); };

function inertBundle(marker) {
  const scripts = [
    { type: 'script', id: 's1', name: 'DemoDB', enabled: true, content: `/* synthetic inert consent fixture ${marker}; never execute */\n` + 'A'.repeat(4000) },
    { type: 'script', id: 's2', name: 'StatusPanel', enabled: true, content: `/* synthetic inert consent fixture ${marker}; never execute */\n` + 'B'.repeat(160) },
    { type: 'script', id: 's3', name: 'DisabledHelper', enabled: false, content: `/* synthetic inert consent fixture ${marker}; never execute */\n` + 'C'.repeat(32) },
  ];
  const extensions = {
    tavern_helper: [['scripts', scripts], ['variables', {}]],
    regex_scripts: [
      { scriptName: 'Ordinary display rule', findRegex: '/SYNTHETIC_DISPLAY/g', replaceString: '合成显示文本' },
      { scriptName: 'Synthetic inline fixture', findRegex: '/SYNTHETIC_INLINE/g', replaceString: '<script>/* synthetic inert inline fixture */</script>' },
    ],
  };
  const raw = { spec: 'chara_card_v3', spec_version: '3.0', name: CARD_NAME, data: { name: CARD_NAME, description: 'Synthetic consent-only fixture.', first_mes: 'Synthetic greeting.', extensions } };
  return { raw, extensions, scripts };
}
function rewriteRawCard(raw) {
  const db = new DatabaseSync(path.join(tempDir, 'data', 'lin-tavern.db'));
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    const result = db.prepare('UPDATE characters SET raw_json=?, updated_at=? WHERE id=?').run(JSON.stringify(raw), new Date().toISOString(), CARD_ID);
    assert.equal(Number(result.changes), 1, 'synthetic character raw_json updated');
  } finally { db.close(); }
}
function formatBytes(bytes) {
  const value = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  if (value < 1024) return `${value} B`;
  const kb = value / 1024;
  if (kb < 1024) return `${kb >= 100 ? Math.round(kb) : Number(kb.toFixed(1))} KB`;
  return `${Number((kb / 1024).toFixed(1))} MB`;
}

async function main() {
  if (!EDGE) throw new Error('No Edge executable; set BROWSER_PATH');
  fs.mkdirSync(shots, { recursive: true });
  const port = await freePort(); base = `http://127.0.0.1:${port}`;
  backend = spawn(process.env.PYTHON || 'python', ['-m', 'backend.main', '--host', '127.0.0.1', '--port', String(port), '--data-dir', path.join(tempDir, 'data'), '--site-dir', path.join(ROOT, 'dist')], {
    cwd: ROOT,
    env: { ...process.env, LIN_TAVERN_AUTH_REQUIRED: '0', LIN_TAVERN_CHAT_MEDIA_WORKER: '0', LIN_TAVERN_STAGE_MAINTENANCE: '0', PYTHONIOENCODING: 'utf-8' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  backend.stdout.on('data', (d) => { log += d; }); backend.stderr.on('data', (d) => { log += d; });
  await waitUntil(async () => { try { return (await fetch(base + '/api/health')).ok; } catch { return false; } }, 16000, 100, 'fresh backend health');

  const initial = inertBundle('alpha');
  await api('/api/characters', { method: 'POST', body: JSON.stringify({ id: CARD_ID, name: CARD_NAME, description: 'Synthetic consent-only fixture.', firstMes: 'Synthetic greeting.', extensions: initial.extensions }) });
  await api('/api/characters', { method: 'POST', body: JSON.stringify({ id: 'char-script-plain', name: '无脚本角色', description: 'Plain synthetic character with no scripts.', firstMes: 'Hi.', extensions: {} }) });
  await api('/api/characters', { method: 'POST', body: JSON.stringify({ id: 'char-script-regex-only', name: '仅普通正则角色', description: 'Regex-only without inline scripts.', firstMes: 'Hi.', extensions: { regex_scripts: [{ scriptName: 'Plain', findRegex: '/plain/g', replaceString: 'plain' }] } }) });
  rewriteRawCard(initial.raw);

  const firstState = await api('/api/card-scripts');
  const firstCard = firstState.items.find((item) => item.characterId === CARD_ID);
  const plainCard = firstState.items.find((item) => item.characterId === 'char-script-plain');
  const regexOnly = firstState.items.find((item) => item.characterId === 'char-script-regex-only');
  assert.equal(firstState.globalEnabled, false, 'fresh backend global switch defaults off');
  assert.equal(firstCard.eligible, true); assert.equal(firstCard.status, 'grant_required'); assert.equal(firstCard.active, false);
  assert.equal(firstCard.scriptCount, 3); assert.equal(firstCard.enabledScriptCount, 2); assert.equal(firstCard.inlineScriptCount, 1);
  assert.equal(firstCard.scriptCount, initial.scripts.length); assert.ok(firstCard.grantedFingerprint === null && firstCard.grantedAt === null);
  assert.match(firstCard.fingerprint, /^[0-9a-f]{64}$/, 'backend reports a SHA-256 script fingerprint');
  assert.equal(plainCard.eligible, false); assert.equal(plainCard.status, 'ineligible');
  assert.equal(regexOnly.eligible, false, 'ordinary regex without inline scripts is not a card-script consent target');
  assert.equal(firstCard.scripts.length, 3, 'GET exposes metadata only');
  assert.ok(firstCard.scripts.every((script) => !('content' in script)), 'no script bodies in inventory response');

  browser = await chromium.launch({ headless: true, executablePath: EDGE, args: ['--disable-background-networking'] });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  const page = await context.newPage(); page.setDefaultTimeout(12000);
  page.on('pageerror', (err) => pageErrors.push(String(err)));
  page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
  const scriptRequests = [];
  const failedResponses = [];
  page.on('response', (res) => { if (res.status() >= 400) failedResponses.push(`${res.status()} ${res.request().method()} ${new URL(res.url()).pathname}`); });
  page.on('request', (req) => {
    try {
      const url = new URL(req.url());
      if (!url.pathname.startsWith('/api/card-scripts')) return;
      const postData = req.postData();
      scriptRequests.push({ method: req.method(), path: url.pathname, body: postData ? JSON.parse(postData) : null });
    } catch { /* non-JSON body would already fail the assertions below */ }
  });
  const writes = () => scriptRequests.filter((req) => req.method !== 'GET');
  let allowInventory = false;
  await page.route('**/api/card-scripts', async (route) => {
    if (!allowInventory && route.request().method() === 'GET') {
      await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'synthetic inventory outage' }) });
      return;
    }
    await route.continue();
  });

  await page.goto(base + '/', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__itavern?.app?.loaded === true, null, { timeout: 20000 });
  await page.evaluate(() => { window.__cardScriptCanary = 'armed'; });
  await page.locator('.topbar button[title="设置"]').click();
  const drawer = page.locator('.v-settings-drawer'); await drawer.waitFor({ state: 'visible' });
  const section = drawer.locator('[data-testid="script-trust-settings"]');
  const row = section.locator(`[data-testid="script-trust-row"][data-character-id="${CARD_ID}"]`);
  const globalSwitch = section.locator('[data-action="script-global-toggle"]');
  const status = row.locator('[data-testid="script-trust-state"]');
  const grantButton = row.locator('[data-action="script-grant"]');
  const revokeButton = row.locator('[data-action="script-revoke"]');
  const stateExact = async (expected, label) => waitUntil(async () => norm(await status.innerText()) === expected, 10000, 70, `${label} (${expected})`);

  await step('settings features: separate high-privilege card-script section; load failure is shown and retry recovers', async () => {
    await section.waitFor({ state: 'visible' });
    const errorBox = section.locator('[data-testid="script-trust-error"]');
    await errorBox.waitFor({ state: 'visible' });
    assertIncludes(await textOf(errorBox), ['读取失败：synthetic inventory outage', '重试'], 'inventory load error');
    assert.equal(await drawer.locator('[data-testid="regex-trust-settings"]').count(), 1, 'regex trust remains its own section');
    assert.equal(await section.evaluate((el) => el.closest('[data-testid="settings-features"]') === null), true, 'card-script consent is outside the regex/feature block');
    allowInventory = true;
    await section.locator('[data-action="script-trust-retry"]').click();
    await row.waitFor({ state: 'visible' });
    assert.equal(await errorBox.count(), 0, 'successful retry clears the load error');
    assert.equal(await drawer.locator('[data-testid="feature-switches"] input[role="switch"]').count(), 3, 'existing three display switches stay in place');
    const heading = norm(await section.locator('#script-trust-heading').innerText());
    assert.equal(heading, '卡片脚本 · 高权限');
    assert.equal(norm(await section.locator('[data-testid="script-runtime-badge"]').innerText()), '运行引擎尚未启用');
    assert.ok(norm(await section.locator('.script-trust-intro').innerText()).includes('脚本可读取当前聊天并改写变量/世界书，仅授权可信卡。'));
    const tip = section.locator('.help-tip-btn'); assert.equal(await tip.count(), 1, 'exactly one card-script HelpTip');
    await tip.click(); const pop = page.locator('.help-tip-pop'); await pop.waitFor({ state: 'visible' });
    assertIncludes(await textOf(pop), ['TavernHelper', '总开关默认关闭', '不会信任任何卡片', '逐卡核对脚本指纹', 'persona', '模型调用', '可能产生费用', '并非不可攻破的沙箱', '不会执行任何脚本'], 'card-script HelpTip');
    await page.keyboard.press('Escape'); await pop.waitFor({ state: 'detached' });
    assert.equal(await drawer.isVisible(), true, 'Escape on HelpTip closes only the tooltip');
  });

  await step('default off: only script-bearing cards listed with counts/size/inline count; truncated fingerprint has full title; grant disabled', async () => {
    assert.equal(await globalSwitch.isChecked(), false, 'global switch defaults off');
    const globalText = await textOf(section.locator('[data-testid="script-global-settings"]'));
    assertIncludes(globalText, ['允许卡片脚本', '总开关 · 默认关闭', '关'], 'global switch copy');
    assert.equal(await section.locator('[data-testid="script-trust-row"]').count(), 1, 'only the script-bearing fixture is listed');
    assert.equal(await section.locator('[data-testid="script-trust-row"][data-character-id="char-script-plain"]').count(), 0, 'plain character excluded');
    assert.equal(await section.locator('[data-testid="script-trust-row"][data-character-id="char-script-regex-only"]').count(), 0, 'ordinary regex-only character excluded');
    assert.ok((await textOf(row)).includes(CARD_NAME), 'row shows character name');
    const total = firstCard.scripts.reduce((sum, script) => sum + script.size, 0);
    const meta = await textOf(row.locator('[data-testid="script-card-meta"]'));
    assertIncludes(meta, ['3 个脚本', '启用 2', formatBytes(total)], 'script counts and total byte size');
    assert.equal(norm(await row.locator('[data-testid="script-inline-count"]').innerText()), '内联脚本 1 个');
    const fpLocator = row.locator('[data-testid="script-fingerprint"]');
    const shortFp = await fpLocator.innerText(); const titleFp = await fpLocator.getAttribute('title');
    assert.equal(titleFp, firstCard.fingerprint, 'fingerprint title carries the full value');
    assert.ok(shortFp.includes('…') && shortFp.length < titleFp.length, 'visible fingerprint is truncated');
    const fpStyle = await fpLocator.evaluate((el) => getComputedStyle(el).fontFamily.toLowerCase());
    assert.ok(/mono|consolas|courier|ui-monospace/.test(fpStyle), 'fingerprint uses a monospace face: ' + fpStyle);
    await stateExact('总开关关闭', 'status while global is off');
    assert.equal(await row.getAttribute('data-trusted'), '0');
    assert.equal(await grantButton.isEnabled(), false, 'grant is disabled until the global switch is on');
    assert.equal(await grantButton.getAttribute('title'), '请先开启总开关');
    assert.equal(await revokeButton.count(), 0);
    assert.equal(writes().length, 0, 'viewing settings never grants or enables anything');
    const live = await api('/api/card-scripts');
    assert.equal(live.globalEnabled, false); assert.equal(live.items.find((x) => x.characterId === CARD_ID).grantedFingerprint, null);
  });

  await step('global switch on: explicit risk confirmation, cancel sends no request, switch stays off', async () => {
    await globalSwitch.click();
    const confirm = section.locator('[data-testid="script-global-confirm"]'); await confirm.waitFor({ state: 'visible' });
    assertIncludes(await textOf(confirm), ['开启卡片脚本总开关', '不会自动信任或授权任何卡片', '当前聊天与用户设定（persona）', '变量、消息与关联世界书', '模型调用', '费用', '不是不可攻破的沙箱', '当前仅保存授权，运行引擎尚未启用', '开启总开关不会执行任何脚本', '关闭总开关可立即暂停全部卡片脚本'], 'global enable confirmation');
    assert.equal(await globalSwitch.isChecked(), false, 'switch does not flip before confirmation');
    assert.equal(writes().length, 0, 'no PUT/POST before confirmation');
    await stateExact('总开关关闭', 'still paused before confirmation');
    await confirm.locator('[data-testid="script-global-confirm-no"]').click();
    await confirm.waitFor({ state: 'detached' });
    assert.equal(await globalSwitch.isChecked(), false); assert.equal(writes().length, 0, 'cancel never enables or grants');
    assert.equal((await api('/api/card-scripts')).globalEnabled, false, 'backend global stays off after cancel');
  });

  await step('global switch on confirmed: PUT {enabled:true,confirm:true}; card remains untrusted and no grant is posted', async () => {
    await globalSwitch.click();
    const confirm = section.locator('[data-testid="script-global-confirm"]'); await confirm.waitFor({ state: 'visible' });
    await confirm.locator('[data-testid="script-global-confirm-yes"]').click();
    await waitUntil(() => writes().length === 1, 8000, 60, 'global settings PUT');
    assert.equal(writes()[0].method, 'PUT'); assert.equal(writes()[0].path, '/api/card-scripts/settings'); assert.deepEqual(writes()[0].body, { enabled: true, confirm: true });
    await waitUntil(async () => await globalSwitch.isChecked() === true, 8000, 60, 'global switch checked');
    await waitUntil(async () => norm(await page.locator('.v-toast').innerText().catch(() => '')).includes('已开启卡片脚本总开关；未自动授权任何卡片'), 6000, 60, 'global enabled toast');
    await stateExact('未授权', 'untrusted after enabling global');
    assert.equal(await row.getAttribute('data-trusted'), '0'); assert.equal(await grantButton.count(), 1); assert.equal(await grantButton.isEnabled(), true, 'per-card grant becomes actionable');
    assert.equal(await revokeButton.count(), 0, 'global on alone never offers revoke because nothing is granted');
    assert.equal(writes().filter((req) => req.path.includes('/grant') || req.path.includes('/revoke')).length, 0, 'enabling global never grants any card');
    const live = await api('/api/card-scripts');
    const item = live.items.find((x) => x.characterId === CARD_ID);
    assert.equal(live.globalEnabled, true); assert.equal(item.grantedFingerprint, null); assert.equal(item.active, false); assert.equal(item.status, 'grant_required');
  });

  await step('grant confirmation lists exact capabilities/sandbox warning; keyboard cancel sends no request and keeps card untrusted', async () => {
    await grantButton.click();
    const confirm = row.locator('[data-testid="script-grant-confirm"]'); await confirm.waitFor({ state: 'visible' });
    const text = await textOf(confirm);
    assertIncludes(text, ['授权「' + CARD_NAME + '」的内嵌脚本', '读取当前聊天与用户设定（persona）', '修改变量与消息', '改写关联世界书', '可能触发模型调用（可能产生费用）', '隔离并非不可攻破的沙箱', '当前仅保存授权，脚本运行引擎尚未启用，不会执行任何脚本', '授权时原样提交'], 'grant confirmation copy');
    const capabilities = await confirm.locator('[data-testid="script-grant-capabilities"] li').allInnerTexts();
    assert.deepEqual(capabilities.map(norm), ['读取当前聊天与用户设定（persona）', '修改变量与消息', '改写关联世界书', '可能触发模型调用（可能产生费用）'], 'permission list is exactly the granted capabilities');
    const displayed = await confirm.locator('[data-testid="script-grant-fingerprint"]').innerText();
    assert.equal(displayed, firstCard.fingerprint, 'confirmation displays the exact full fingerprint');
    const fpFace = await confirm.locator('[data-testid="script-grant-fingerprint"]').evaluate((el) => getComputedStyle(el).fontFamily.toLowerCase());
    assert.ok(/mono|consolas|courier|ui-monospace/.test(fpFace), 'confirmation fingerprint is monospace');
    assert.equal(writes().length, 1, 'opening or reading the confirmation sends no API write');
    await confirm.locator('[data-action="script-grant-confirm-no"]').focus();
    await page.keyboard.press('Enter');
    await confirm.waitFor({ state: 'detached' });
    assert.equal(writes().length, 1, 'keyboard cancel never grants');
    await stateExact('未授权', 'still untrusted after cancel');
    assert.equal(await row.getAttribute('data-trusted'), '0');
    assert.equal((await api('/api/card-scripts')).items.find((x) => x.characterId === CARD_ID).grantedFingerprint, null);
  });

  let grantedFp = '';
  await step('grant confirmed: POST sends exactly the displayed fingerprint with isolated+confirm; grant saved while runtime stays explicitly unenabled', async () => {
    await grantButton.click();
    const confirm = row.locator('[data-testid="script-grant-confirm"]'); await confirm.waitFor({ state: 'visible' });
    const displayed = await confirm.locator('[data-testid="script-grant-fingerprint"]').innerText();
    assert.equal(displayed, firstCard.fingerprint);
    await confirm.locator('[data-action="script-grant-confirm-yes"]').click();
    await waitUntil(() => writes().length === 2, 8000, 60, 'grant POST');
    const grantReq = writes()[1];
    assert.equal(grantReq.method, 'POST'); assert.equal(grantReq.path, `/api/card-scripts/${CARD_ID}/grant`);
    assert.deepEqual(grantReq.body, { fingerprint: displayed, scope: 'isolated', confirm: true }, 'grant body carries the exact displayed fingerprint');
    assert.equal(grantReq.body.fingerprint, displayed);
    await waitUntil(async () => norm(await page.locator('.v-toast').innerText().catch(() => '')).includes('已保存授权；脚本运行引擎尚未启用'), 6000, 60, 'grant saved toast');
    await stateExact('已授权隔离 · 运行尚未启用', 'active consent with runtime disabled');
    assert.equal(await row.getAttribute('data-trusted'), '1');
    assert.equal(norm(await section.locator('[data-testid="script-runtime-badge"]').innerText()), '运行引擎尚未启用', 'runtime badge remains explicit after grant');
    assert.equal(await grantButton.count(), 0); assert.equal(await revokeButton.count(), 1);
    const live = await api('/api/card-scripts');
    const item = live.items.find((x) => x.characterId === CARD_ID);
    assert.equal(item.grantedFingerprint, displayed); assert.equal(item.fingerprint, displayed); assert.equal(item.scope, 'isolated'); assert.equal(item.networkPolicy, 'none');
    assert.ok(item.grantedAt && !item.revokedAt, 'backend persisted the grant for this fingerprint');
    assert.equal(item.status, 'active', 'backend records consent as active; this is not execution');
    assert.equal(await page.evaluate(() => window.__cardScriptCanary), 'armed', 'no synthetic script executed in the page');
    assert.equal(pageErrors.length, 0, 'no runtime errors from inert scripts');
    grantedFp = displayed;
    await page.screenshot({ path: path.join(shots, 'v1.12.0-card-script-consent.png') });
  });

  await step('revoke is explicit and cancellable; changing raw_json refreshes the card to stale and drops the old grant UI', async () => {
    await revokeButton.click();
    const revokeConfirm = row.locator('[data-testid="script-revoke-confirm"]'); await revokeConfirm.waitFor({ state: 'visible' });
    assertIncludes(await textOf(revokeConfirm), ['撤销「' + CARD_NAME + '」的脚本授权', '不再被允许运行', '重新核对当前指纹', '当前运行引擎尚未启用'], 'revoke confirmation');
    assert.equal(writes().length, 2, 'opening revoke confirmation sends nothing');
    await revokeConfirm.locator('[data-action="script-revoke-confirm-no"]').click();
    await revokeConfirm.waitFor({ state: 'detached' });
    assert.equal(writes().length, 2, 'cancel revoke sends nothing'); await stateExact('已授权隔离 · 运行尚未启用', 'still granted after revoke cancel');
    assert.equal((await api('/api/card-scripts')).items.find((x) => x.characterId === CARD_ID).revokedAt, null);

    const beta = inertBundle('beta');
    rewriteRawCard(beta.raw);
    const changed = await api('/api/card-scripts');
    const changedItem = changed.items.find((x) => x.characterId === CARD_ID);
    assert.notEqual(changedItem.fingerprint, grantedFp, 'editing script raw_json changes the fingerprinted payload');
    assert.equal(changedItem.status, 'stale'); assert.equal(changedItem.reason, 'fingerprint_mismatch'); assert.equal(changedItem.active, false);
    assert.equal(changedItem.grantedFingerprint, grantedFp, 'old grant stays bound to the old fingerprint');
    await page.evaluate(async () => { await window.__itavern.catalog.reloadCharacters(); });
    await stateExact('指纹变化需重新授权', 'stale grant after card update');
    assert.equal(await row.getAttribute('data-trusted'), '0'); assert.equal(await revokeButton.count(), 0, 'stale grant can no longer be treated as active');
    assert.equal(await grantButton.count(), 1); assert.equal(await grantButton.isEnabled(), true, 'stale card may be regranted for the new fingerprint');
    const titleFp = await row.locator('[data-testid="script-fingerprint"]').getAttribute('title');
    assert.equal(titleFp, changedItem.fingerprint, 'row now shows the new fingerprint');
    assert.equal(writes().length, 2, 'invalidating a grant never posts a replacement silently');
  });

  await step('stale confirmation submits the old displayed fingerprint, backend rejects it, API error is shown and UI resets', async () => {
    const before = await api('/api/card-scripts');
    const betaFp = before.items.find((x) => x.characterId === CARD_ID).fingerprint;
    await grantButton.click();
    const confirm = row.locator('[data-testid="script-grant-confirm"]'); await confirm.waitFor({ state: 'visible' });
    const displayedOld = await confirm.locator('[data-testid="script-grant-fingerprint"]').innerText();
    assert.equal(displayedOld, betaFp);
    const gamma = inertBundle('gamma');
    rewriteRawCard(gamma.raw);
    const now = await api('/api/card-scripts');
    const gammaItem = now.items.find((x) => x.characterId === CARD_ID);
    assert.notEqual(gammaItem.fingerprint, betaFp, 'second raw edit produces a third fingerprint');
    await confirm.locator('[data-action="script-grant-confirm-yes"]').click();
    await waitUntil(() => writes().length === 3, 8000, 60, 'stale grant POST attempt');
    assert.deepEqual(writes()[2].body, { fingerprint: betaFp, scope: 'isolated', confirm: true }, 'UI submits the fingerprint it displayed, never a freshly invented one');
    const errorBox = row.locator('[data-testid="script-trust-error"]'); await errorBox.waitFor({ state: 'visible' });
    assertIncludes(await textOf(errorBox), ['授权失败：', 'fingerprint does not match the current card scripts'], 'backend API error surfaced inline');
    assert.equal(await confirm.count(), 0, 'stale confirmation closes instead of being resubmittable');
    await waitUntil(async () => await row.locator('[data-testid="script-fingerprint"]').getAttribute('title') === gammaItem.fingerprint, 8000, 70, 'row refreshed to the third fingerprint after rejected grant');
    await stateExact('指纹变化需重新授权', 'reset to stale after rejected grant');
    const afterReject = (await api('/api/card-scripts')).items.find((x) => x.characterId === CARD_ID);
    assert.equal(afterReject.grantedFingerprint, grantedFp, 'rejected grant does not overwrite the previously stored grant');
    assert.notEqual(afterReject.grantedFingerprint, gammaItem.fingerprint);
  });

  let gammaFp = '';
  await step('regrant for the current fingerprint succeeds; revoking it requires confirm and persists revocation', async () => {
    const live = await api('/api/card-scripts'); const itemNow = live.items.find((x) => x.characterId === CARD_ID); gammaFp = itemNow.fingerprint;
    await grantButton.click();
    const confirm = row.locator('[data-testid="script-grant-confirm"]'); await confirm.waitFor({ state: 'visible' });
    assert.equal(await confirm.locator('[data-testid="script-grant-fingerprint"]').innerText(), gammaFp);
    assert.equal(await row.locator('[data-testid="script-trust-error"]').count(), 0, 'opening a fresh confirmation clears the old row error');
    await confirm.locator('[data-action="script-grant-confirm-yes"]').click();
    await waitUntil(() => writes().length === 4, 8000, 60, 'current-fingerprint regrant');
    assert.deepEqual(writes()[3].body, { fingerprint: gammaFp, scope: 'isolated', confirm: true });
    await waitUntil(async () => await row.getAttribute('data-trusted') === '1', 8000, 70, 'regrant reflected');
    await stateExact('已授权隔离 · 运行尚未启用', 'regranted consent');
    assert.equal((await api('/api/card-scripts')).items.find((x) => x.characterId === CARD_ID).grantedFingerprint, gammaFp);

    await revokeButton.click();
    const revokeConfirm = row.locator('[data-testid="script-revoke-confirm"]'); await revokeConfirm.waitFor({ state: 'visible' });
    await revokeConfirm.locator('[data-action="script-revoke-confirm-yes"]').click();
    await waitUntil(() => writes().length === 5, 8000, 60, 'revoke POST');
    assert.equal(writes()[4].method, 'POST'); assert.equal(writes()[4].path, `/api/card-scripts/${CARD_ID}/revoke`); assert.deepEqual(writes()[4].body, { confirm: true });
    await waitUntil(async () => norm(await page.locator('.v-toast').innerText().catch(() => '')).includes(`已撤销「${CARD_NAME}」的脚本授权`), 6000, 60, 'revoked toast');
    await stateExact('未授权', 'untrusted after revoke');
    assert.equal(await row.getAttribute('data-trusted'), '0'); assert.equal(await revokeButton.count(), 0); assert.equal(await grantButton.count(), 1);
    assert.equal((await api('/api/card-scripts')).items.find((x) => x.characterId === CARD_ID).active, false);
  });

  await step('global off is one click with no confirm/revoke; paused grant is retained, re-enabling resumes consent without new grant, final off pauses all', async () => {
    // Grant once more so a stored grant exists when the master switch goes off.
    await grantButton.click();
    let confirm = row.locator('[data-testid="script-grant-confirm"]'); await confirm.waitFor({ state: 'visible' });
    await confirm.locator('[data-action="script-grant-confirm-yes"]').click();
    await waitUntil(() => writes().length === 6, 8000, 60, 'grant before pause');
    await waitUntil(async () => await row.getAttribute('data-trusted') === '1', 8000, 70, 'grant before pause reflected');
    const writesBeforeOff = writes().length;
    const grantsBeforeResume = writes().filter((req) => req.path.includes('/grant')).length;
    await globalSwitch.click();
    await waitUntil(() => writes().length === writesBeforeOff + 1, 8000, 60, 'global disable PUT');
    const offReq = writes()[writesBeforeOff];
    assert.equal(offReq.method, 'PUT'); assert.equal(offReq.path, '/api/card-scripts/settings'); assert.deepEqual(offReq.body, { enabled: false }, 'disabling needs no confirmation and sends no grant/revoke');
    await waitUntil(async () => norm(await page.locator('.v-toast').innerText().catch(() => '')).includes('已关闭卡片脚本总开关；全部卡片脚本已暂停'), 6000, 60, 'paused toast');
    await waitUntil(async () => (await globalSwitch.isChecked()) === false, 6000, 60, 'global switch off');
    await stateExact('总开关关闭', 'paused grant shows master off');
    assert.equal(await row.getAttribute('data-trusted'), '1', 'UI still knows a stored grant exists while paused');
    assert.equal(await revokeButton.count(), 1, 'stored grant can still be revoked while paused');
    const paused = await api('/api/card-scripts'); const pausedItem = paused.items.find((x) => x.characterId === CARD_ID);
    assert.equal(paused.globalEnabled, false); assert.equal(pausedItem.status, 'paused'); assert.equal(pausedItem.active, false); assert.equal(pausedItem.grantedFingerprint, gammaFp, 'turning off pauses without forgetting the grant');
    assert.equal(writes().filter((req) => req.method === 'POST' && req.path.includes('/revoke')).length, 1, 'pausing is not a revoke');

    await globalSwitch.click();
    confirm = section.locator('[data-testid="script-global-confirm"]'); await confirm.waitFor({ state: 'visible' });
    await confirm.locator('[data-testid="script-global-confirm-yes"]').click();
    await waitUntil(() => writes().length === writesBeforeOff + 2, 8000, 60, 'global re-enable PUT');
    assert.deepEqual(writes()[writesBeforeOff + 1].body, { enabled: true, confirm: true });
    await waitUntil(async () => await globalSwitch.isChecked() === true, 8000, 60, 'global switch on again');
    await stateExact('已授权隔离 · 运行尚未启用', 'paused grant resumes after master re-enable');
    assert.equal(writes().filter((req) => req.path.includes('/grant')).length, grantsBeforeResume, 're-enabling never posts a new grant');
    const resumed = await api('/api/card-scripts'); const resumedItem = resumed.items.find((x) => x.characterId === CARD_ID);
    assert.equal(resumedItem.status, 'active'); assert.equal(resumedItem.grantedFingerprint, gammaFp);

    const writesBeforeFinalOff = writes().length;
    await globalSwitch.click();
    await waitUntil(() => writes().length === writesBeforeFinalOff + 1, 8000, 60, 'final global disable PUT');
    assert.deepEqual(writes()[writesBeforeFinalOff].body, { enabled: false });
    await waitUntil(async () => (await globalSwitch.isChecked()) === false, 6000, 60, 'final global off');
    await stateExact('总开关关闭', 'final off status');
    const finalState = await api('/api/card-scripts');
    assert.equal(finalState.globalEnabled, false); assert.equal(finalState.items.find((x) => x.characterId === CARD_ID).status, 'paused');
    assert.equal(await section.locator('[data-testid="script-global-confirm"]').count(), 0, 'turning off never opens a confirmation dialog');
    assert.equal(await page.evaluate(() => window.__cardScriptCanary), 'armed', 'no synthetic script ran through the whole consent flow');
    assert.equal(pageErrors.length, 0, pageErrors.join('\n'));
    const expectedNetworkNoise = (error) => error.includes('synthetic inventory outage') || /Failed to load resource: the server responded with a status of (503|409)/.test(error);
    assert.equal(consoleErrors.filter((error) => !expectedNetworkNoise(error)).length, 0, consoleErrors.join('\n'));
  });

  await step('360px touch layout: card-script section and confirmation fit, targets are usable, switch stays off after cancel', async () => {
    const mobileContext = await browser.newContext({ viewport: { width: 360, height: 800 }, deviceScaleFactor: 1, hasTouch: true });
    const mobile = await mobileContext.newPage(); mobile.setDefaultTimeout(12000);
    const mobileErrors = []; mobile.on('pageerror', (err) => mobileErrors.push(String(err)));
    await mobile.goto(base + '/', { waitUntil: 'domcontentloaded' });
    await mobile.waitForFunction(() => window.__itavern?.app?.loaded === true, null, { timeout: 20000 });
    await mobile.locator('.topbar button[title="设置"]').tap();
    const mSection = mobile.locator('[data-testid="script-trust-settings"]'); await mSection.waitFor({ state: 'visible' });
    const mRow = mSection.locator(`[data-testid="script-trust-row"][data-character-id="${CARD_ID}"]`); await mRow.waitFor({ state: 'visible' });
    const mSwitch = mSection.locator('[data-action="script-global-toggle"]');
    assert.equal(await mSwitch.isChecked(), false);
    const geo = await mSection.evaluate((el) => {
      const content = document.querySelector('.v-settings-drawer .settings-content');
      const rect = (node) => { const r = node.getBoundingClientRect(); return { left: +r.left.toFixed(1), right: +r.right.toFixed(1), top: +r.top.toFixed(1), bottom: +r.bottom.toFixed(1), width: +r.width.toFixed(1), height: +r.height.toFixed(1) }; };
      const row = el.querySelector('[data-testid="script-trust-row"]');
      return {
        iw: window.innerWidth, docW: document.documentElement.scrollWidth, contentSW: content.scrollWidth, contentCW: content.clientWidth,
        section: rect(el), row: rect(row), sw: rect(el.querySelector('[data-action="script-global-toggle"]')),
        label: rect(el.querySelector('.script-trust-global-main')), action: rect(el.querySelector('.script-trust-row-foot .btn')),
      };
    });
    const mobileState = norm(await mRow.locator('[data-testid="script-trust-state"]').innerText());
    assert.equal(mobileState, '总开关关闭', 'resident paused grant is visibly paused on mobile too');
    assert.ok(geo.docW <= geo.iw + 1, `no page overflow at 360: ${JSON.stringify(geo)}`);
    assert.ok(geo.contentSW <= geo.contentCW + 1, `settings content does not scroll horizontally: ${geo.contentSW}/${geo.contentCW}`);
    for (const key of ['section', 'row', 'sw', 'action']) assert.ok(geo[key].left >= -0.5 && geo[key].right <= geo.iw + 0.5, `${key} fits within 360px: ${JSON.stringify(geo[key])}`);
    assert.ok(geo.action.right <= geo.row.right + 0.5 && geo.action.bottom <= geo.row.bottom + 0.5, 'card action button stays inside its row');
    assert.ok(geo.sw.width >= 48 && geo.sw.height >= 28, `global toggle is comfortably sized: ${JSON.stringify(geo.sw)}`);
    assert.ok(geo.label.height >= 48 && geo.action.height >= 48, `touch targets >=48px high: label=${geo.label.height}, action=${geo.action.height}`);
    await mSwitch.tap();
    const mConfirm = mSection.locator('[data-testid="script-global-confirm"]'); await mConfirm.waitFor({ state: 'visible' });
    const dlg = await mConfirm.evaluate((el) => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, width: r.width, docW: document.documentElement.scrollWidth, iw: window.innerWidth, h: r.height }; });
    assert.ok(dlg.left >= -0.5 && dlg.right <= dlg.iw + 0.5 && dlg.docW <= dlg.iw + 1, `confirmation dialog fits 360px viewport: ${JSON.stringify(dlg)}`);
    const touchButtons = await mConfirm.locator('.btn').evaluateAll((els) => els.map((el) => { const r = el.getBoundingClientRect(); return { w: r.width, h: r.height, right: r.right }; }));
    assert.equal(touchButtons.length, 2); for (const button of touchButtons) { assert.ok(button.h >= 48, `confirmation buttons >=48px: ${JSON.stringify(button)}`); assert.ok(button.right <= dlg.iw + 0.5); }
    await mConfirm.locator('[data-action="script-global-confirm-no"]').tap();
    await mConfirm.waitFor({ state: 'detached' });
    assert.equal(await mSwitch.isChecked(), false, 'mobile cancel keeps global off');
    await mobile.screenshot({ path: path.join(shots, 'v1.12.0-card-script-consent-mobile.png') });
    assert.equal(mobileErrors.length, 0, mobileErrors.join('\n'));
    await mobileContext.close();
  });
}

try { await main(); }
catch (err) { failures.push('fatal: ' + (err?.stack || err)); console.error(err); }
finally {
  try { await browser?.close(); } catch { /* ignore */ }
  try { backend?.kill(); } catch { /* ignore */ }
  await sleep(300);
  try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
}
const passed = results.filter((result) => result.ok).length;
console.log(`\n--- ITavern card-script consent E2E: ${failures.length ? 'FAILED' : `${passed}/${results.length} passed`} ---`);
if (failures.length) { console.log(failures.join('\n')); console.log('PAGE', pageErrors, 'CONSOLE', consoleErrors, 'RESPONSES', failedResponses); console.log(log.slice(-5000)); process.exit(1); }
