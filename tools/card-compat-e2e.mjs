#!/usr/bin/env node
/**
 * Real Edge E2E for character-card compatibility in the actual Web UI.
 * Uses a real Python backend + temp SQLite data dir + synthetic display-only regex rules.
 * Run after `npm run build`: node tools/card-compat-e2e.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EDGE = [
  process.env.BROWSER_PATH,
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
].filter(Boolean).find((candidate) => fs.existsSync(candidate));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const results = [];
const failures = [];
let backend = null;
let browser = null;
let log = '';
let base = '';
let tempDir = '';
const pageErrors = [];
const consoleErrors = [];
const trustPosts = [];

async function waitUntil(fn, timeout = 15000, interval = 60, label = 'condition') {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try { last = await fn(); if (last) return last; } catch (err) { last = err; }
    await sleep(interval);
  }
  throw new Error(`Timeout waiting for ${label}: ${last?.message || JSON.stringify(last)}`);
}
async function step(name, fn) {
  try { await fn(); results.push({ name, ok: true }); console.log('  PASS ' + name); }
  catch (err) {
    results.push({ name, ok: false }); failures.push(name + ': ' + err.message);
    console.log('  FAIL ' + name + '\n    ' + String(err.stack || err).split('\n').slice(0, 7).join('\n    '));
  }
}
const freePort = () => new Promise((resolve, reject) => {
  const server = net.createServer();
  server.listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(() => resolve(port)); });
  server.on('error', reject);
});
async function api(pathname, options = {}) {
  const res = await fetch(base + pathname, { ...options, headers: { 'Content-Type': 'application/json', ...(options.headers || {}) } });
  const text = await res.text();
  let data; try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
  if (!res.ok) throw new Error(`API ${pathname} -> HTTP ${res.status}: ${text.slice(0, 400)}`);
  return data;
}

const CARD_ID = 'e2e-compat-card';
const CARD_NAME = 'Synthetic Compat Card';
const WIDGET_HTML = '<style>.syn-widget{display:block;box-sizing:border-box;width:240px;height:72px;padding:12px;background-color:rgb(240, 241, 242);color:rgb(11, 22, 33);}</style><div class="syn-widget" data-synthetic-widget="1"><strong>SYNTHETIC WIDGET</strong><button type="button" onclick="window.__cardPwned=\'widget-onclick\'">Inert control</button><script>window.__cardPwned=\'widget-script\'</script></div>';
const FENCE_HTML = '<style>.syn-fence{display:block;box-sizing:border-box;width:220px;height:64px;padding:10px;background-color:rgb(31, 45, 61);color:rgb(230, 237, 243);}</style><div class="syn-fence" data-synthetic-fence="1">SYNTHETIC FENCED CARD</div><script>window.__cardPwned=\'fence-script\'</script>';
const RULES = [
  { id: 'e2e-mood', name: 'Synthetic mood word', findRegex: '/\\[\\[mood\\]\\]/g', replaceString: '星辉', placement: [2], markdownOnly: true, promptOnly: false, runOnEdit: false, trimStrings: [], minDepth: null, maxDepth: null, disabled: false },
  { id: 'e2e-widget', name: 'Synthetic raw card', findRegex: '/\\[\\[widget\\]\\]/g', replaceString: WIDGET_HTML, placement: [2], markdownOnly: true, promptOnly: false, runOnEdit: false, trimStrings: [], minDepth: null, maxDepth: null, disabled: false },
  { id: 'e2e-fence', name: 'Synthetic fenced card', findRegex: '/\\[\\[fenced\\]\\]/g', replaceString: '```html\n' + FENCE_HTML + '\n```', placement: [2], markdownOnly: true, promptOnly: false, runOnEdit: false, trimStrings: [], minDepth: null, maxDepth: null, disabled: false },
  { id: 'e2e-depth', name: 'Synthetic newest only', findRegex: '/\\[\\[depth\\]\\]/g', replaceString: '仅最新层', placement: [2], markdownOnly: true, promptOnly: false, runOnEdit: false, trimStrings: [], minDepth: 0, maxDepth: 0, disabled: false },
];
const MESSAGES = [
  { id: 'e2e-u-start', sequence: 1, role: 'user', text: '开始 [[mood]]' },
  { id: 'e2e-a-old', sequence: 2, role: 'assistant', text: '旧梦 [[mood]] [[depth]]' },
  { id: 'e2e-u-mid', sequence: 3, role: 'user', text: '继续 [[widget]]' },
  { id: 'e2e-a-widget', sequence: 4, role: 'assistant', text: '[[widget]]' },
  { id: 'e2e-u-more', sequence: 5, role: 'user', text: '再看看' },
  { id: 'e2e-a-fence', sequence: 6, role: 'assistant', text: '[[fenced]]' },
  { id: 'e2e-u-new', sequence: 7, role: 'user', text: '最后' },
  { id: 'e2e-a-new', sequence: 8, role: 'assistant', text: '最新 [[mood]] [[depth]]' },
  { id: 'e2e-sys-tail', sequence: 9, role: 'system', text: '系统 [[mood]]' },
];
const ORIGINALS = Object.fromEntries(MESSAGES.map((message) => [message.id, message.text]));

async function main() {
  if (!EDGE) throw new Error('No Edge/Chromium executable found');
  if (!fs.existsSync(path.join(ROOT, 'dist', 'index.html'))) throw new Error('dist/index.html missing; run npm run build first');
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lin-tavern-card-compat-'));
  const dataDir = path.join(tempDir, 'data');
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  backend = spawn(process.env.PYTHON || 'python', ['-m', 'backend.main', '--host', '127.0.0.1', '--port', String(port), '--data-dir', dataDir, '--site-dir', path.join(ROOT, 'dist')], {
    cwd: ROOT,
    env: { ...process.env, LIN_TAVERN_DATA_DIR: dataDir, LIN_TAVERN_AUTH_REQUIRED: '0', LIN_TAVERN_STAGE_MAINTENANCE: '0', LIN_TAVERN_CHAT_MEDIA_WORKER: '0', PYTHONIOENCODING: 'utf-8' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  backend.stdout.on('data', (chunk) => { log = (log + chunk).slice(-12000); });
  backend.stderr.on('data', (chunk) => { log = (log + chunk).slice(-12000); });
  await waitUntil(async () => { const res = await fetch(base + '/api/health'); return res.ok && (await res.json()).ok; }, 20000, 120, 'backend health');

  await api('/api/characters', {
    method: 'POST',
    body: JSON.stringify({ id: CARD_ID, name: CARD_NAME, glyph: 'S', tone: 'paper', description: 'Synthetic fixture card with display-only regex rules.', extensions: { regex_scripts: RULES } }),
  });
  const session = await api('/api/sessions', { method: 'POST', body: JSON.stringify({ charId: CARD_ID, title: 'Synthetic Compat Session' }) });
  for (const message of MESSAGES) {
    await api(`/api/sessions/${session.id}/messages`, { method: 'POST', body: JSON.stringify({ id: message.id, sequence: message.sequence, role: message.role, candidates: [message.text], activeSwipe: 0 }) });
  }

  browser = await chromium.launch({ executablePath: EDGE, headless: true, args: ['--disable-gpu'] });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1400 }, deviceScaleFactor: 1 });
  await context.addInitScript(() => {
    const original = Element.prototype.attachShadow;
    Element.prototype.attachShadow = function attachShadow(init) {
      const root = original.call(this, init);
      if (!window.__capturedShadowRoots) window.__capturedShadowRoots = new Map();
      window.__capturedShadowRoots.set(this, root);
      return root;
    };
  });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  page.on('pageerror', (error) => pageErrors.push(String(error.stack || error)));
  page.on('console', (message) => { if (message.type() === 'error') consoleErrors.push(message.text()); });
  page.on('request', (request) => {
    try {
      if (request.method() === 'POST' && new URL(request.url()).pathname === `/api/characters/${CARD_ID}/regex/trust`) {
        trustPosts.push({ body: JSON.parse(request.postData() || '{}'), at: Date.now() });
      }
    } catch { /* non-JSON request bodies are irrelevant here */ }
  });

  const article = (id) => page.locator(`article[data-message-id="${id}"]`);
  const plainText = (id) => article(id).locator('.v-markdown').innerText();
  const rawState = () => page.evaluate(() => Object.fromEntries(window.__itavern.session.messages.map((message) => [message.id, message.candidates[message.activeSwipe]])));
  const assertRawUnchanged = async (label) => {
    const state = await rawState();
    for (const message of MESSAGES) assert.equal(state[message.id], ORIGINALS[message.id], `${label}: raw state text must stay unchanged for ${message.id}`);
    const stored = await api(`/api/sessions/${session.id}/messages?limit=50`);
    for (const message of MESSAGES) {
      const row = stored.messages.find((item) => item.id === message.id);
      assert.ok(row, `${label}: stored message ${message.id} exists`);
      assert.equal(row.candidates[row.activeSwipe], ORIGINALS[message.id], `${label}: stored backend text must stay raw for ${message.id}`);
    }
  };

  await step('backend exposes synthetic card rules as untrusted summaries by default', async () => {
    const before = await api(`/api/characters/${CARD_ID}/regex`);
    assert.equal(before.trusted, false); assert.equal(before.effective, false);
    assert.equal(before.count, 4);
    assert.ok(Array.isArray(before.effectiveRules) && before.effectiveRules.length === 0, 'untrusted response carries no executable rules');
    assert.ok(before.rules.every((rule) => typeof rule.findRegex !== 'string' && typeof rule.find_regex !== 'string'), 'untrusted rules are masked summaries');
  });

  await page.goto(base + '/', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__itavern?.app?.loaded === true && window.__itavern.session.messages.length === 9, null, { timeout: 20000 });
  await waitUntil(async () => (await page.locator('article.v-message').count()) >= 7, 8000, 80, 'message rows mounted');
  for (const id of ['e2e-a-old', 'e2e-a-widget', 'e2e-a-fence', 'e2e-a-new']) {
    await page.waitForFunction((messageId) => !!document.querySelector(`article[data-message-id="${messageId}"] .v-markdown`), id, { timeout: 10000 });
  }

  await step('untrusted card: messages show raw tokens, no regex application, no card shadow hosts, raw state pristine', async () => {
    assert.ok((await plainText('e2e-a-old')).includes('旧梦 [[mood]] [[depth]]'));
    assert.ok((await plainText('e2e-a-new')).includes('最新 [[mood]] [[depth]]'));
    assert.ok((await plainText('e2e-a-widget')).includes('[[widget]]'));
    assert.ok((await plainText('e2e-a-fence')).includes('[[fenced]]'));
    assert.ok((await plainText('e2e-sys-tail')).includes('系统 [[mood]]'));
    assert.equal(await page.locator('.v-card-html-host').count(), 0, 'no shadow card hosts while untrusted');
    assert.equal(await page.locator('.v-markdown-compat').count(), 0, 'no compatibility rich renderer while untrusted');
    assert.equal(await page.evaluate(() => window.__cardPwned ?? null), null);
    await assertRawUnchanged('untrusted');
  });

  await page.locator('.topbar button[title="设置"]').click();
  const drawer = page.locator('.v-settings-drawer');
  await drawer.waitFor({ state: 'visible' });
  const row = drawer.locator(`[data-testid="regex-trust-row"][data-character-id="${CARD_ID}"]`);
  await row.waitFor({ state: 'visible', timeout: 12000 });
  const toggle = row.locator('input[data-action="regex-trust-toggle"]');
  const status = row.locator('[data-testid="regex-trust-state"]');

  await step('settings features tab lists only regex-bearing card with count, default off, effective state visible', async () => {
    assert.equal(await drawer.locator('[data-testid="settings-features"]').count(), 1);
    assert.equal(await drawer.locator('[data-testid="regex-trust-settings"]').count(), 1, 'compact card compatibility area mounted in features tab');
    const rowText = await row.innerText();
    assert.ok(rowText.includes(CARD_NAME), 'row shows character name');
    assert.ok(rowText.includes('4 条规则'), 'row shows rule count: ' + rowText);
    await waitUntil(async () => (await status.innerText()).includes('未信任'), 10000, 80, 'default untrusted state');
    assert.equal(await toggle.isChecked(), false, 'switch defaults off');
    assert.equal(await row.getAttribute('data-trusted'), '0');
    assert.equal(await toggle.isDisabled(), false, 'switch is actionable once state loaded');
    assert.equal(trustPosts.length, 0, 'viewing settings never grants trust');
  });

  await step('turning on shows explicit warning and does not POST until confirmed; cancel leaves untrusted', async () => {
    await toggle.click();
    const confirm = row.locator('[data-testid="regex-trust-confirm"]');
    await confirm.waitFor({ state: 'visible' });
    const text = await confirm.innerText();
    assert.ok(text.includes('确认信任') && text.includes('4 条正则'), 'confirmation names card and count: ' + text);
    assert.ok(text.includes('提示词') && text.includes('行为处理') && text.includes('可信'), 'warning explains trusted rules may affect prompts/behavior and only trusted sources should be enabled');
    assert.equal(await toggle.isChecked(), false, 'switch stays off until server confirms');
    assert.equal(trustPosts.length, 0, 'no POST before explicit confirmation');
    await confirm.locator('[data-action="regex-trust-confirm-no"]').click();
    await confirm.waitFor({ state: 'detached' });
    assert.equal(await toggle.isChecked(), false);
    assert.equal(trustPosts.length, 0, 'cancel never grants trust');
    assert.ok((await status.innerText()).includes('未信任'));
  });

  await step('confirming POSTs {trusted:true,confirm:true}; row shows trusted/effective; backend returns executable rules', async () => {
    await toggle.click();
    const confirm = row.locator('[data-testid="regex-trust-confirm"]');
    await confirm.waitFor({ state: 'visible' });
    await confirm.locator('[data-action="regex-trust-confirm-yes"]').click();
    await waitUntil(() => trustPosts.length === 1, 8000, 60, 'trust grant POST');
    assert.deepEqual(trustPosts[0].body, { trusted: true, confirm: true });
    await waitUntil(async () => (await row.getAttribute('data-trusted')) === '1', 10000, 80, 'row trusted');
    await waitUntil(async () => (await toggle.isChecked()) === true, 8000, 80, 'switch reflects grant');
    const label = await status.innerText();
    assert.ok(label.includes('已信任') && label.includes('生效中'), 'effective state displayed: ' + label);
    assert.equal(await row.locator('[data-testid="regex-trust-error"]').count(), 0);
    const after = await api(`/api/characters/${CARD_ID}/regex`);
    assert.equal(after.trusted, true); assert.equal(after.effective, true);
    assert.ok(Array.isArray(after.effectiveRules) && after.effectiveRules.length === 4, 'trusted response exposes four executable rules');
    assert.ok(after.rules.some((rule) => typeof rule.findRegex === 'string'), 'trusted rules include executable findRegex');
  });

  await step('trusted display regex: assistant AI placement transforms plain text, respects newest-only depth, leaves user/system and raw state untouched', async () => {
    await waitUntil(async () => (await plainText('e2e-a-new')).includes('最新 星辉 仅最新层'), 12000, 80, 'newest assistant transformed');
    const older = await plainText('e2e-a-old');
    assert.ok(older.includes('旧梦 星辉 [[depth]]'), 'older assistant gets undepth-limited rule but not maxDepth 0 rule: ' + older);
    assert.equal(older.includes('仅最新层'), false);
    assert.equal(await article('e2e-a-new').locator('.v-card-html-host').count(), 0, 'plain regex output stays ordinary markdown');
    const userText = await plainText('e2e-u-start');
    assert.ok(userText.includes('开始 [[mood]]'), 'user message is never AI_OUTPUT transformed: ' + userText);
    const middleUser = await plainText('e2e-u-mid');
    assert.ok(middleUser.includes('继续 [[widget]]'), 'user token stays literal even when assistant rules exist: ' + middleUser);
    assert.ok((await plainText('e2e-sys-tail')).includes('系统 [[mood]]'), 'system message is never transformed');
    await assertRawUnchanged('trusted display-only');
  });

  await step('with HTML render off, regex-produced raw HTML stays escaped text and never executes', async () => {
    const widgetText = await plainText('e2e-a-widget');
    assert.ok(widgetText.includes('SYNTHETIC WIDGET'), 'transformed widget markup is shown as inert text while HTML render is off');
    assert.equal(widgetText.includes('[[widget]]'), false, 'display replacement still occurred as text');
    assert.equal(await article('e2e-a-widget').locator('.v-card-html-host').count(), 0, 'no shadow card host when htmlRender is false');
    assert.equal(await page.evaluate(() => window.__cardPwned ?? null), null, 'scripts never execute');
    await drawer.locator('[data-testid="html-render-setting"] input').click();
    await waitUntil(() => page.evaluate(() => window.__itavern.settings.prefs.htmlRender === true), 5000, 60, 'HTML render switch enabled');
  });

  await step('htmlRender + trusted regex: raw HTML mounts closed shadow host, CSS is applied inside and confined outside, scripts/handlers stripped, compact warnings', async () => {
    await page.waitForSelector(`article[data-message-id="e2e-a-widget"] [data-card-html-host]`, { timeout: 12000 });
    await page.waitForSelector(`article[data-message-id="e2e-a-fence"] [data-card-html-host]`, { timeout: 12000 });
    await page.waitForSelector(`article[data-message-id="e2e-a-widget"] .v-card-html-warning`, { timeout: 8000 });
    await waitUntil(async () => page.evaluate(() => {
      const host = document.querySelector('article[data-message-id="e2e-a-widget"] [data-card-html-host]');
      return !!host && Number(host.getAttribute('data-card-html-height')) > 40 && !!host.parentElement.style.height;
    }), 8000, 80, 'ResizeObserver measured widget height');
    const facts = await page.evaluate(() => {
      const inspect = (messageId) => {
        const el = document.querySelector(`article[data-message-id="${messageId}"]`);
        const host = el.querySelector('[data-card-html-host]');
        const root = window.__capturedShadowRoots?.get(host);
        const warning = el.querySelector('.v-card-html-warning');
        return {
          hostExists: !!host, closed: host.shadowRoot === null, captured: !!root,
          inertAttr: host.hasAttribute('inert'), inertProp: host.inert === true,
          role: host.getAttribute('role'), ariaLabel: host.getAttribute('aria-label'),
          height: host.getBoundingClientRect().height, measured: Number(host.getAttribute('data-card-html-height') || 0),
          mountHeight: host.parentElement.style.height,
          scripts: root ? root.querySelectorAll('script').length : -1,
          rootText: root ? root.textContent : '', scriptsInLightDom: el.querySelectorAll('script').length,
          warningText: warning?.textContent || '', warningTitle: warning?.getAttribute('title') || '',
          warningLength: (warning?.textContent || '').length,
          compat: !!el.querySelector('.v-markdown-compat[data-render-engine="card-html"]'),
        };
      };
      const widget = inspect('e2e-a-widget');
      const fence = inspect('e2e-a-fence');
      const widgetHost = document.querySelector('article[data-message-id="e2e-a-widget"] [data-card-html-host]');
      const widgetRoot = window.__capturedShadowRoots?.get(widgetHost);
      const inside = widgetRoot?.querySelector('.syn-widget');
      const button = widgetRoot?.querySelector('button');
      const fenceRoot = window.__capturedShadowRoots?.get(document.querySelector('article[data-message-id="e2e-a-fence"] [data-card-html-host]'));
      const fenceInside = fenceRoot?.querySelector('.syn-fence');
      const probe = document.createElement('div'); probe.className = 'syn-widget'; probe.textContent = 'probe'; document.body.appendChild(probe);
      const probeStyle = getComputedStyle(probe);
      const outside = { background: probeStyle.backgroundColor, width: probeStyle.width, height: probeStyle.height };
      probe.remove();
      return {
        widget, fence, outside,
        widgetInside: inside ? { background: getComputedStyle(inside).backgroundColor, color: getComputedStyle(inside).color, width: inside.getBoundingClientRect().width, height: inside.getBoundingClientRect().height, text: inside.textContent } : null,
        widgetOnclick: button?.getAttribute('onclick') ?? null,
        fenceInside: fenceInside ? { background: getComputedStyle(fenceInside).backgroundColor, color: getComputedStyle(fenceInside).color, width: fenceInside.getBoundingClientRect().width, height: fenceInside.getBoundingClientRect().height, text: fenceInside.textContent } : null,
        pwned: window.__cardPwned ?? null,
      };
    });
    for (const [label, info] of [['widget', facts.widget], ['fence', facts.fence]]) {
      assert.equal(info.hostExists, true, `${label}: host mounted`);
      assert.equal(info.compat, true, `${label}: compatibility rich renderer used`);
      assert.equal(info.closed, true, `${label}: shadow root is closed (host.shadowRoot is null)`);
      assert.equal(info.inertAttr, true, `${label}: host carries inert attribute`);
      assert.equal(info.inertProp, true, `${label}: inert DOM property set`);
      assert.equal(info.scripts, 0, `${label}: script nodes stripped from sanitized shadow DOM`);
      assert.equal(info.scriptsInLightDom, 0, `${label}: no script injected into light DOM`);
      assert.ok(info.height > 40 && info.measured > 40, `${label}: host auto-sized from content, got ${info.height}/${info.measured}`);
      assert.ok(info.mountHeight.endsWith('px'), `${label}: ResizeObserver mirrored height onto mount (${info.mountHeight})`);
      assert.ok(info.warningLength > 0 && info.warningLength < 32, `${label}: warning is compact, got "${info.warningText}"`);
      assert.ok(info.warningText.includes('已隔离') && info.warningTitle.length > 0, `${label}: compact sanitization warning exposes detail via title`);
    }
    assert.equal(facts.widget.role, 'group'); assert.ok(facts.widget.ariaLabel.length > 0);
    assert.ok(facts.widgetInside, 'widget content exists inside closed shadow');
    assert.ok(facts.widgetInside.text.includes('SYNTHETIC WIDGET'));
    assert.equal(facts.widgetInside.background, 'rgb(240, 241, 242)', 'widget stylesheet applied inside its shadow root');
    assert.equal(facts.widgetInside.color, 'rgb(11, 22, 33)');
    assert.ok(Math.abs(facts.widgetInside.width - 240) < 1.5 && Math.abs(facts.widgetInside.height - 72) < 1.5, 'widget geometry rendered inside shadow');
    assert.equal(facts.widgetOnclick, null, 'inline event handler stripped');
    assert.notEqual(facts.outside.background, 'rgb(240, 241, 242)', 'card CSS does not leak to identical class in host document');
    assert.notEqual(facts.outside.width, '240px', 'card sizing does not leak outside shadow');
    assert.ok(facts.fenceInside, 'fenced html body exists inside closed shadow');
    assert.ok(facts.fenceInside.text.includes('SYNTHETIC FENCED CARD'));
    assert.equal(facts.fenceInside.background, 'rgb(31, 45, 61)', 'fenced card stylesheet applied inside shadow');
    assert.equal(facts.fenceInside.color, 'rgb(230, 237, 243)');
    assert.ok(Math.abs(facts.fenceInside.width - 220) < 1.5 && Math.abs(facts.fenceInside.height - 64) < 1.5);
    assert.equal(/```|^\s*html\b/i.test(facts.fence.rootText.trim()), false, 'fenced wrapper removed before sanitizer/mount');
    assert.equal(facts.fence.rootText.includes('```'), false, 'no fence markers inside shadow card');
    assert.ok(facts.fence.warningTitle.length > 0);
    assert.equal(facts.pwned, null, 'no inline script executed from either raw or fenced regex output');
    assert.equal(await page.evaluate(() => window.__cardPwned ?? null), null);
  });

  const shots = path.join(ROOT, 'screenshots');
  fs.mkdirSync(shots, { recursive: true });
  await page.screenshot({ path: path.join(shots, 'card-compat-e2e-trust.png') });
  await step('trusted rich rendering view screenshot after closing drawer', async () => {
    await drawer.locator('.overlay-foot button').click();
    await waitUntil(() => page.evaluate(() => window.__itavern.app.settingsOpen === false), 5000, 60, 'drawer closed');
    await article('e2e-a-fence').scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(shots, 'card-compat-e2e-render.png') });
    await page.locator('.topbar button[title="设置"]').click();
    await drawer.waitFor({ state: 'visible' });
    await row.waitFor({ state: 'visible' });
    await waitUntil(async () => (await toggle.isChecked()) === true, 8000, 80, 'trust state still effective after reopening settings');
  });

  await step('turning off revokes trust via POST without executable rules; messages restore raw display; stored raw unchanged', async () => {
    await toggle.click();
    await waitUntil(() => trustPosts.length === 2, 8000, 60, 'trust revoke POST');
    assert.deepEqual(trustPosts[1].body, { trusted: false }, 'revoke sends trusted:false and needs no confirmation flag');
    await waitUntil(async () => (await row.getAttribute('data-trusted')) === '0', 10000, 80, 'row untrusted');
    await waitUntil(async () => (await toggle.isChecked()) === false, 8000, 80, 'switch reflects revoke');
    const label = await status.innerText();
    assert.ok(label.includes('未信任') && label.includes('不生效'), 'revoked state displayed: ' + label);
    assert.equal(await row.locator('[data-testid="regex-trust-error"]').count(), 0);
    await waitUntil(async () => (await plainText('e2e-a-new')).includes('最新 [[mood]] [[depth]]'), 12000, 80, 'raw display restored on newest');
    assert.ok((await plainText('e2e-a-old')).includes('旧梦 [[mood]] [[depth]]'));
    assert.equal((await plainText('e2e-a-new')).includes('星辉'), false, 'no stale transformed text remains');
    await waitUntil(async () => (await article('e2e-a-widget').locator('[data-card-html-host]').count()) === 0 && (await article('e2e-a-fence').locator('[data-card-html-host]').count()) === 0, 12000, 80, 'shadow cards removed on revoke');
    assert.ok((await plainText('e2e-a-widget')).includes('[[widget]]'), 'raw widget token restored');
    assert.ok((await plainText('e2e-a-fence')).includes('[[fenced]]'), 'raw fenced token restored');
    assert.equal(await page.locator('.v-card-html-host').count(), 0);
    await assertRawUnchanged('after revoke');
    const after = await api(`/api/characters/${CARD_ID}/regex`);
    assert.equal(after.trusted, false); assert.equal(after.effective, false);
    assert.ok(after.effectiveRules.length === 0, 'revoked response has no executable rules');
    assert.ok(after.rules.every((rule) => typeof rule.findRegex !== 'string'), 'revoked rules masked again');
  });

  await step('no uncaught page errors or unexpected console errors during compatibility flow', async () => {
    assert.deepEqual(pageErrors, [], 'page errors: ' + pageErrors.join('\n'));
    const relevant = consoleErrors.filter((line) => !/favicon|Failed to load resource: the server responded with a status of 404/i.test(line));
    assert.deepEqual(relevant, [], 'console errors: ' + relevant.join('\n'));
  });
}

try { await main(); }
catch (err) { failures.push('fatal: ' + (err?.stack || err)); console.error(err); }
finally {
  if (browser) { try { await browser.close(); } catch { /* ignore */ } }
  if (backend) { try { backend.kill(); } catch { /* ignore */ } }
  await sleep(250);
  if (tempDir) { try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* temp cleanup is best effort on Windows */ } }
  console.log(`\ncard-compat E2E: ${results.filter((item) => item.ok).length}/${results.length} steps passed, ${failures.length} failure(s)`);
  if (failures.length) {
    console.error(failures.join('\n'));
    if (log) console.error('--- backend log tail ---\n' + log.slice(-3500));
    process.exitCode = 1;
  }
}
