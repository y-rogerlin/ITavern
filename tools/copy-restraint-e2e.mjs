#!/usr/bin/env node
/** v1.4 real Edge: dense workspaces keep short visible copy, move detail into inline HelpTip `?`, and keep open tooltips inside the viewport (desktop + 360px touch). */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EDGE = [process.env.BROWSER_PATH, 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].filter(Boolean).find((p) => fs.existsSync(p));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'itavern-copy-restraint-'));
const shots = path.join(ROOT, 'screenshots');
const results = []; const failures = []; const pageErrors = []; const consoleErrors = [];
let backend = null; let browser = null; let base = ''; let log = '';
let desktopContext = null; let mobileContext = null;

async function waitUntil(fn, timeout = 12000, interval = 60, label = 'condition') {
  const end = Date.now() + timeout; let last;
  while (Date.now() < end) {
    try { last = await fn(); if (last) return last; } catch (err) { last = err; }
    await sleep(interval);
  }
  throw new Error(`Timeout waiting for ${label}: ${last?.message || last}`);
}

async function step(name, fn) {
  const started = Date.now();
  try { await fn(); results.push({ name, ok: true }); console.log(`  ✓ ${name} (${Date.now() - started}ms)`); }
  catch (err) { results.push({ name, ok: false }); failures.push(name + ': ' + (err?.message || err)); console.log(`  ✗ ${name}\n    ${String(err?.stack || err).split('\n').slice(0, 6).join('\n    ')}`); }
}

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  s.on('error', reject);
});

async function api(pathname, opts = {}) {
  const res = await fetch(base + pathname, { ...opts, headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) } });
  const text = await res.text(); let data;
  try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
  if (!res.ok) throw new Error(`${pathname} → HTTP ${res.status}: ${text.slice(0, 220)}`);
  return data;
}

const norm = (text) => String(text || '').replace(/\s+/g, ' ').trim();
const textOf = async (locator) => norm(await locator.innerText());

/** Open tooltips are teleported to <body> as fixed-position layers, so locate the single visible popup at page level. */
function tipParts(btn) { return { page: btn.page(), pop: btn.page().locator('.help-tip-pop') }; }

async function openTip(btn, { tap = false } = {}) {
  assert.equal(await btn.count(), 1, 'expected exactly one HelpTip trigger in the current scope');
  await btn.scrollIntoViewIfNeeded();
  if (tap) await btn.tap(); else await btn.click();
  const { page, pop } = tipParts(btn);
  await pop.waitFor({ state: 'visible' });
  await page.waitForFunction(() => { const el = document.querySelector('.help-tip-pop'); return !!el && el.style.left !== '' && el.style.top !== '' && el.style.width !== ''; });
  assert.equal(await btn.getAttribute('aria-label'), '查看说明', 'trigger is the labelled inline help control');
  assert.equal(await btn.getAttribute('aria-expanded'), 'true', 'trigger reports expanded while tooltip is open');
  assert.equal(await pop.getAttribute('role'), 'tooltip', 'open help uses role=tooltip');
  const text = await textOf(pop);
  assert.ok(text.length >= 6, 'tooltip carries the detailed explanation: ' + text);
  assert.equal(await pop.count(), 1, 'only the clicked HelpTip opens');
  return { btn, pop, text };
}

async function expectTipClosed(opened, how) {
  await opened.pop.waitFor({ state: 'detached' });
  assert.equal(await opened.btn.getAttribute('aria-expanded'), 'false', `trigger resets aria-expanded after ${how}`);
}

function assertTipRect(rect, vw, vh, label) {
  assert.ok(rect, `${label}: tooltip has a layout box`);
  const problems = [];
  if (!(rect.width > 0 && rect.height > 0)) problems.push(`non-positive size ${rect.width.toFixed(1)}x${rect.height.toFixed(1)}`);
  if (rect.left < -0.5) problems.push(`left ${rect.left.toFixed(1)} < 0`);
  if (rect.right > vw + 0.5) problems.push(`right ${rect.right.toFixed(1)} > viewport ${vw}`);
  if (rect.top < -0.5) problems.push(`top ${rect.top.toFixed(1)} < 0`);
  if (rect.bottom > vh + 0.5) problems.push(`bottom ${rect.bottom.toFixed(1)} > viewport height ${vh}`);
  assert.ok(problems.length === 0, `${label}: tooltip rect ${JSON.stringify({ left: +rect.left.toFixed(1), right: +rect.right.toFixed(1), top: +rect.top.toFixed(1), bottom: +rect.bottom.toFixed(1), width: +rect.width.toFixed(1), height: +rect.height.toFixed(1) })} must stay inside ${vw}x${vh}: ${problems.join('; ')}`);
}

async function probeTip(page, btn, label, { tap = false, close } = {}) {
  const opened = await openTip(btn, { tap });
  try {
    const geo = await opened.pop.evaluate((el) => {
      const r = el.getBoundingClientRect();
      return {
        left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height,
        vw: window.innerWidth, vh: window.innerHeight,
        docW: document.documentElement.scrollWidth, bodyW: document.body.scrollWidth,
        whiteSpace: getComputedStyle(el).whiteSpace, overflowWrap: getComputedStyle(el).overflowWrap,
      };
    });
    assertTipRect(geo, geo.vw, geo.vh, label);
    assert.ok(geo.docW <= geo.vw + 1 && geo.bodyW <= geo.vw + 1, `${label}: open tooltip must not create horizontal page overflow (doc ${geo.docW}, body ${geo.bodyW}, viewport ${geo.vw})`);
    if (close) await close(opened);
    return { opened, geo };
  } catch (err) {
    if (await opened.pop.isVisible().catch(() => false)) await opened.btn.click({ force: true }).catch(() => {});
    throw err;
  }
}

async function goView(page, id, { tap = false } = {}) {
  const tab = page.locator(`.ws-tab[data-id="${id}"]`);
  if (tap && (page.viewportSize()?.width || 1440) <= 599.98) {
    await page.locator('[data-testid="mobile-nav-toggle"]').tap(); await page.waitForSelector('.ws-tabs.is-mobile-open'); await tab.tap();
  } else if (tap) await tab.tap(); else await tab.click();
  await page.waitForFunction((view) => window.__itavern?.app?.view === view, id, { timeout: 8000 });
  await sleep(120);
}

async function assertAbsent(text, phrases, label) {
  for (const phrase of phrases) assert.equal(text.includes(phrase), false, `${label}: old always-visible copy should be gone: ${phrase}`);
}

async function assertPresent(text, phrases, label) {
  for (const phrase of phrases) assert.ok(text.includes(phrase), `${label}: short visible copy should remain: ${phrase}`);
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
  await waitUntil(async () => (await fetch(base + '/api/health')).ok, 16000, 100, 'fresh backend health');

  const character = await api('/api/characters', { method: 'POST', body: JSON.stringify({ id: 'copy-restraint-role', name: '沈知微', description: '档案馆的夜班管理员。', firstMes: '雨还没停。', bookIds: [], tags: [] }) });
  const session = await api('/api/sessions', { method: 'POST', body: JSON.stringify({ charId: character.id, title: '新会话' }) });
  await api(`/api/sessions/${session.id}/messages`, { method: 'POST', body: JSON.stringify({ id: 'copy-restraint-u1', sequence: 1, role: 'user', candidates: ['今晚的钟会停吗？'], activeSwipe: 0 }) });
  await api(`/api/sessions/${session.id}/messages`, { method: 'POST', body: JSON.stringify({ id: 'copy-restraint-a1', sequence: 2, role: 'assistant', candidates: ['钟声停在十一点，雨还没停。'], activeSwipe: 0 }) });

  browser = await chromium.launch({ headless: true, executablePath: EDGE, args: ['--disable-background-networking'] });
  desktopContext = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  const page = await desktopContext.newPage(); page.setDefaultTimeout(12000);
  page.on('pageerror', (e) => pageErrors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  await page.goto(base + '/', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__itavern?.app?.loaded === true, null, { timeout: 18000 });

  await step('桌面外观只保留视觉外观：主题/背景短句保留，渲染与回复开关及其帮助全部移出', async () => {
    await goView(page, 'appearance');
    const view = page.locator('.v-appearance-view'); await view.locator('.theme-card').first().waitFor();
    const text = await textOf(view);
    await assertPresent(text, ['字体 · 配色 · 背景', '全局配色', '自动配色并设为背景 · ≤12MB', '背景与面板层次'], 'appearance');
    await assertAbsent(text, ['消息显示与回复', 'JSON 渲染', 'HTML 渲染', '回复选项', '回复后生成 · 仅填入', 'HTML 渲染会先净化脚本', '只影响显示', '提取图片主色与明暗', '助手回复后自动给 4 个快捷回复', '更换背景图片会自动重新取色并同步全局配色', '色盘即时生效并自动写入本机 SQLite', '回复后生成 · 仅填入输入框'], 'appearance');
    assert.equal(await view.locator('.appearance-inline-row, .setting-switch-row, input[role="switch"]').count(), 0, 'appearance renders no feature switches or their help row');
    const titleTrigger = view.locator('.appearance-section-title .help-tip-btn').first();
    const titleTip = await openTip(titleTrigger); assert.ok(titleTip.text.includes('图片背景会压缩为 JPEG 保存'), 'visual appearance help remains in appearance: ' + titleTip.text);
    await page.keyboard.press('Escape'); await expectTipClosed(titleTip, 'Escape');
    assert.equal(await view.isVisible(), true, 'Escape on a HelpTip leaves the workspace rendered');
    assert.equal(await page.evaluate(() => window.__itavern.app.view), 'appearance', 'Escape closes only the tooltip, not the current work view');
    await page.screenshot({ path: path.join(shots, 'v1.5.1-appearance-visual-only.png') });
  });

  await step('桌面记忆：检索标题、空态说明简短，HelpTip 给出范围与排除条件', async () => {
    await goView(page, 'memory');
    const view = page.locator('.v-memory-view'); await view.locator('.retrieval-head').waitFor();
    const head = view.locator('.retrieval-head');
    const headText = await textOf(head);
    assert.ok(headText.includes('检索测试'), 'short retrieval heading stays: ' + headText);
    assert.equal(headText.includes('会话级检索需要先在左侧对话中打开一个会话'), false, 'long retrieval explanation is no longer always visible: ' + headText);
    const opened = await openTip(head.locator('.help-tip-btn'));
    assert.ok(opened.text.includes('会话级检索需要先打开一个会话') && opened.text.includes('角色与全局资料按当前会话归属判断'), 'scope detail lives in HelpTip: ' + opened.text);
    await view.locator('.view-title').first().click();
    await expectTipClosed(opened, 'outside pointerdown');
    await view.locator('.view-actions button', { hasText: '新建笔记' }).click();
    const drawer = page.locator('.v-memory-note-drawer'); await drawer.waitFor({ state: 'visible' });
    const drawerText = await textOf(drawer);
    await assertPresent(drawerText, ['注入记忆会占用上下文预算。'], 'memory note drawer');
    await assertAbsent(drawerText, ['每个空行/标记标题分段', '每个空行或标记标题会作为一个分段。', '写入希望角色在相关对话中回忆起的设定、事实或资料…', '全局资料需要勾选检索范围「全局」才会命中', '注入记忆会占用上下文窗口预算。'], 'memory note drawer');
    assert.equal(await drawer.locator('textarea').getAttribute('placeholder'), '输入希望角色记住的资料…', 'note textarea keeps its short placeholder');
    let noteTip = await openTip(drawer.locator('.form-row .help-tip-btn'));
    assert.ok(noteTip.text.includes('每个空行或标记标题会作为一个分段。'), 'note segmentation detail lives in HelpTip: ' + noteTip.text);
    await drawer.locator('.overlay-title').click(); await expectTipClosed(noteTip, 'outside pointerdown');
    assert.equal(await drawer.isVisible(), true, 'dismissing segmentation help keeps the note drawer open');
    noteTip = await openTip(drawer.locator('.read-note .help-tip-btn'));
    assert.ok(noteTip.text.includes('全局资料需勾选检索范围「全局」才会命中') && noteTip.text.includes('角色 / 会话资料按归属自动限定'), 'memory scope detail lives in HelpTip: ' + noteTip.text);
    await drawer.locator('.overlay-title').click(); await expectTipClosed(noteTip, 'outside pointerdown');
    assert.equal(await drawer.isVisible(), true, 'dismissing scope help keeps the note drawer open');
    await drawer.locator('.icon-btn[aria-label="关闭新建笔记"]').click();
    await drawer.waitFor({ state: 'detached' });
  });

  await step('桌面配置：模型/预设/配置三个密集页签只显示短说明，参数优先级等细节保留在 HelpTip', async () => {
    await goView(page, 'config');
    const view = page.locator('.v-config-view'); await view.waitFor();

    await view.locator('[data-config-tab="models"]').click();
    const models = view.locator('.v-models-panel'); await models.waitFor();
    let text = await textOf(models.locator('.v-config-panel-head'));
    await assertPresent(text, ['按类型管理连接与默认参数。'], 'models header');
    await assertAbsent(text, ['「测试连接」直接验证当前表单（含未保存修改）', '无需为每个会话重复创建配置'], 'models header');
    let opened = await openTip(models.locator('.v-config-panel-head .help-tip-btn'));
    assert.ok(opened.text.includes('测试连接会验证当前表单，包括未保存修改') && opened.text.includes('使用保存的完整配置'), 'models detail stays in HelpTip: ' + opened.text);
    await view.locator('.view-title').click(); await expectTipClosed(opened, 'outside pointerdown');

    await view.locator('[data-config-tab="presets"]').click();
    const presets = view.locator('.v-presets-panel'); await presets.waitFor();
    text = await textOf(presets.locator('.v-config-panel-head'));
    await assertPresent(text, ['参数与提示词预设。'], 'presets header');
    await assertAbsent(text, ['对话预设有提示词栈；所有类型预设都可定义类型化参数覆盖', '同名字段永远优先于模型高级设置'], 'presets header');
    opened = await openTip(presets.locator('.v-config-panel-head .help-tip-btn'));
    assert.ok(opened.text.includes('对话预设包含提示词栈') && opened.text.includes('未填写的字段继承模型'), 'preset inheritance detail stays in HelpTip: ' + opened.text);
    await view.locator('.view-title').click(); await expectTipClosed(opened, 'outside pointerdown');

    await view.locator('[data-config-tab="configs"]').click();
    const configs = view.locator('.v-configs-panel'); await configs.waitFor();
    text = await textOf(configs.locator('.v-config-panel-head'));
    await assertPresent(text, ['一个同类型模型 + 一个预设。'], 'configs header');
    await assertAbsent(text, ['一个配置 = 一个模型 + 一个同类型预设', '配置本身不保存参数；经典对话每次请求实时解析'], 'configs header');
    opened = await openTip(configs.locator('.v-config-panel-head .help-tip-btn'));
    assert.ok(opened.text.includes('配置不保存参数') && opened.text.includes('优先于模型高级设置'), 'config resolution detail stays in HelpTip: ' + opened.text);
    await opened.btn.click(); await expectTipClosed(opened, 'trigger toggle');
  });

  await step('桌面设置：功能开关独立页签保留安全/计费帮助，Esc 与外部点击只关说明；数据页仍为短句', async () => {
    await page.locator('.topbar button[title="设置"]').click();
    const drawer = page.locator('.v-settings-drawer'); await drawer.waitFor({ state: 'visible' });
    const content = drawer.locator('.settings-content');
    assert.deepEqual(await drawer.locator('.settings-tab').allInnerTexts(), ['功能开关', '数据备份', '账号安全']);
    let featureText = await textOf(content);
    await assertPresent(featureText, ['消息显示与回复', 'JSON 渲染', 'HTML 渲染', '回复选项', '回复后生成 · 仅填入'], 'settings features');
    await assertAbsent(featureText, ['HTML 渲染会先净化脚本', '额外调用一次当前对话模型', '4 条短建议', '仅填入输入框'], 'settings features compact copy');
    assert.equal(await drawer.locator('[data-testid="feature-switches"] input[role="switch"]').count(), 3, 'all three switches live in the feature tab');
    const featureTrigger = content.locator('.v-settings-features .help-tip-btn');
    let featureTip = await openTip(featureTrigger);
    assert.ok(featureTip.text.includes('HTML 渲染会先净化脚本') && featureTip.text.includes('事件属性和危险 URL'), 'HTML safety detail preserved in settings tooltip: ' + featureTip.text);
    assert.ok(featureTip.text.includes('额外调用一次当前对话模型') && featureTip.text.includes('4 条短建议'), 'reply-option cost/limit detail preserved in settings tooltip: ' + featureTip.text);
    await page.keyboard.press('Escape'); await expectTipClosed(featureTip, 'Escape');
    assert.equal(await drawer.isVisible(), true, 'Escape on the features help leaves settings open');
    await page.screenshot({ path: path.join(shots, 'v1.5.1-settings-features.png') });
    featureTip = await openTip(featureTrigger);
    assert.ok(featureTip.text.includes('仅填入输入框'), 'reopened help shows the same detailed copy');
    await drawer.locator('.settings-section-title').first().click(); await expectTipClosed(featureTip, 'outside pointerdown');
    assert.equal(await drawer.isVisible(), true, 'outside dismissal inside the drawer keeps settings open');
    await drawer.locator('.settings-tab', { hasText: '数据备份' }).click(); await sleep(120);
    const text = await textOf(content);
    await assertPresent(text, ['登录保护已关闭', '请勿在公网使用', '仅导出配置，不是整库备份。', '脱敏导入保留本机凭据'], 'settings data');
    await assertAbsent(text, ['当前访问者无需登录即可打开页面并调用 API；请勿在公网填写重要 Key', '导出仅覆盖可移植配置（模型、预设、配置），不是整库备份。', '会话、消息、上传、插件数据及主密钥不在此 JSON 中', '导入脱敏备份时，同 ID 的本机凭据会保留'], 'settings data');

    const exportHint = content.locator('.settings-hint', { hasText: '仅导出配置' }).first();
    let opened = await openTip(exportHint.locator('.help-tip-btn'));
    assert.ok(opened.text.includes('会话、消息、上传、插件数据和主密钥不包含') && opened.text.includes('主密钥须单独保管'), 'export exclusions/secret custody detail stays in HelpTip: ' + opened.text);
    await drawer.locator('.settings-section-title').first().click();
    await expectTipClosed(opened, 'outside pointerdown');
    assert.equal(await drawer.isVisible(), true, 'outside dismissal inside the drawer keeps settings open');

    const alertBtn = content.locator('.inline-alert .help-tip-btn');
    opened = await openTip(alertBtn);
    assert.ok(opened.text.includes('访问者无需登录即可打开页面并调用 API') && opened.text.includes('请勿在公网填写重要凭据'), 'no-auth warning detail stays in tooltip: ' + opened.text);
    await content.locator('.settings-section-title').first().click();
    await expectTipClosed(opened, 'outside pointerdown');
    assert.equal(await drawer.isVisible(), true, 'settings stays visible after dismissing help');
    await page.screenshot({ path: path.join(shots, 'v1.4-copy-restraint-settings.png') });
  });

  await step('HelpTip 键盘边界：设置抽屉内按 Esc 只收起说明，不应连带关闭整个抽屉', async () => {
    const drawer = page.locator('.v-settings-drawer');
    if (!(await drawer.isVisible().catch(() => false))) await page.locator('.topbar button[title="设置"]').click();
    await drawer.waitFor({ state: 'visible' });
    const trigger = drawer.locator('.settings-content .settings-hint', { hasText: '仅导出配置' }).first().locator('.help-tip-btn');
    const opened = await openTip(trigger);
    try {
      await page.keyboard.press('Escape');
      await expectTipClosed(opened, 'Escape');
      assert.equal(await drawer.isVisible(), true, 'Escape that dismissed the HelpTip must not also dismiss the containing settings drawer');
    } finally {
      if (await drawer.isVisible().catch(() => false)) {
        await drawer.locator('.overlay-foot button', { hasText: '关闭' }).click();
        await drawer.waitFor({ state: 'detached' });
      }
    }
  });

  await step('桌面插件：原生插件权限/数据保留提示改为短句，完整风险说明在 HelpTip 中', async () => {
    await goView(page, 'plugins');
    const view = page.locator('[data-testid="plugin-center"]'); await view.waitFor({ state: 'visible' });
    await page.waitForFunction(() => window.__itavern.plugins?.loaded === true && window.__itavern.plugins?.stLoaded === true, null, { timeout: 14000 });
    const notice = view.locator('.v-pl-inner > .v-pl-notice').first(); await notice.waitFor({ state: 'visible' });
    const text = await textOf(notice);
    await assertPresent(text, ['原生插件以应用权限运行，请仅安装可信包。', '停用或卸载保留业务数据。'], 'plugin notice');
    await assertAbsent(text, ['插件后端代码会以与本应用相同的权限运行', '停用或卸载插件不会删除其业务数据'], 'plugin notice');
    const opened = await openTip(notice.locator('.help-tip-btn'));
    assert.ok(opened.text.includes('核心应用不包含插件界面') && opened.text.includes('重新安装并启用后，剧情记录等业务数据可继续使用'), 'plugin data-retention detail stays in HelpTip: ' + opened.text);
    await view.locator('.v-pl-inline-head .view-title').click();
    await expectTipClosed(opened, 'outside pointerdown');
    assert.equal(await notice.isVisible(), true, 'plugin workspace stays visible after dismissing help');
  });

  await step('精简删除项：输入区 placeholder 为空；插件页头副标题、安装引导、ST 上方警告与本地包 Base64 长说明均不再渲染，标签页与导入控件仍可用', async () => {
    await goView(page, 'chat');
    const composer = page.locator('#composer-input'); await composer.waitFor({ state: 'visible' });
    const placeholder = await composer.getAttribute('placeholder');
    assert.ok(placeholder === null || placeholder === '', 'composer has no visible placeholder copy: ' + JSON.stringify(placeholder));
    assert.equal(await composer.getAttribute('aria-description'), '输入 /画 加画面描述可在回复内嵌生图', 'non-visual drawing hint stays available to assistive tech');
    await composer.fill('无占位文案仍可直接输入'); assert.equal(await composer.inputValue(), '无占位文案仍可直接输入', 'composer remains editable without a placeholder');
    await composer.fill(''); assert.equal(await composer.inputValue(), '', 'composer can be cleared again');

    await goView(page, 'plugins');
    const view = page.locator('[data-testid="plugin-center"]'); await view.waitFor({ state: 'visible' });
    await page.waitForFunction(() => window.__itavern.plugins?.loaded === true && window.__itavern.plugins?.stLoaded === true, null, { timeout: 14000 });
    const header = view.locator('.v-pl-inline-head');
    assert.equal(await header.locator('.view-sub').count(), 0, 'plugin header subtitle element is gone');
    const headerText = await textOf(header);
    assert.ok(headerText.includes('插件'), 'plugin title still renders: ' + headerText);
    await assertAbsent(await textOf(view), ['管理已安装与发现安装分开', '启停即时生效'], 'plugin header');

    await view.locator('[data-testid="plugin-panel-installed"]').click();
    assert.equal(await view.locator('[data-plugin-panel="installed"]').getAttribute('aria-selected'), 'true', 'installed tab can still be selected');
    assert.equal(await view.locator('[data-st-url]').count(), 0, 'installed tab still hides install forms');
    await view.locator('[data-testid="plugin-panel-install"]').click();
    const installPanel = view.locator('[data-testid="plugin-install-panel"]'); await installPanel.waitFor({ state: 'visible' });
    assert.equal((await installPanel.evaluate((el) => el.tagName)).toUpperCase(), 'SECTION', 'plugin-install-panel hook stays on the real ST install section');
    assert.ok((await installPanel.getAttribute('class') || '').includes('v-st-section-install'), 'test hook is attached to the ST install section itself');
    assert.equal(await installPanel.locator('[data-st-url]').count(), 1, 'real GitHub repo form remains operable inside the section');
    assert.equal(await view.locator('.v-pl-install-intro').count(), 0, 'install intro block is gone');
    assert.equal(await view.locator('.v-st-notice').count(), 0, 'ST top warning banner is gone');
    assert.equal(await view.locator('.v-pl-inner > .v-pl-notice').count(), 1, 'native plugin risk notice remains the only top notice');
    const viewText = await textOf(view);
    await assertAbsent(viewText, ['安装新插件', 'SillyTavern 兼容扩展 · 原生插件 · 本地安装包', '实验性兼容，仅支持部分第三方扩展。', '仅从可信 GitHub 仓库安装。'], 'plugin removed regions');

    const upload = view.locator('.v-pl-upload'); await upload.waitFor({ state: 'visible' });
    assert.equal(await upload.locator('.v-pl-upload-copy p').count(), 0, 'local package paragraph removed from the upload copy');
    const uploadText = await textOf(upload);
    assert.ok(uploadText.includes('选择官方插件安装包'), 'local package label remains: ' + uploadText);
    await assertAbsent(viewText, ['仅支持 ZIP 格式的 ITavern 插件包', 'Base64 编码提交到本机后端校验', '官方源不可用时仍可在此离线导入'], 'local package Base64 paragraph');

    const fileInput = upload.locator('[data-plugin-file]');
    await fileInput.setInputFiles({ name: 'not-a-plugin.txt', mimeType: 'text/plain', buffer: Buffer.from('plain text') });
    const alert = view.locator('.v-pl-alert[role="alert"]'); await alert.waitFor({ state: 'visible' });
    let alertText = await textOf(alert);
    assert.ok(alertText.includes('仅支持 .zip 插件安装包。'), 'non-zip selection shows only the short validation message: ' + alertText);
    await assertAbsent(alertText, ['官方安装包通常命名为', 'Base64', '仅支持 .zip 格式的插件安装包'], 'non-zip validation');
    const importButton = upload.locator('[data-action="plugin-import"]');
    assert.equal(await importButton.isEnabled(), true, 'import button remains operable after choosing a local file');
    await importButton.click(); await sleep(120);
    alertText = await textOf(alert);
    assert.ok(alertText.includes('仅支持 .zip 插件安装包。'), 'pressing import revalidates with the same short message: ' + alertText);
    await assertAbsent(alertText, ['官方安装包通常命名为', 'Base64', '仅支持 .zip 格式的插件安装包'], 'non-zip import validation');
    await fileInput.setInputFiles([]);
    await alert.waitFor({ state: 'detached' });
    assert.equal(await importButton.isDisabled(), true, 'clearing the selection disables local import again');
  });

  await step('桌面对话后台：概览/媒体/自动化短句取代长段落，HelpTip 保留计费、媒体预算与降级说明', async () => {
    await page.evaluate(async (id) => { if (window.__itavern.session.activeId !== id) await window.__itavern.chat.switchConversation(id); }, session.id);
    await goView(page, 'chat');
    await page.waitForFunction((id) => window.__itavern.session.activeId === id && window.__itavern.chat.contextData, session.id, { timeout: 9000 });
    await page.locator('[data-testid="chat-backstage-toggle"]').click();
    const bs = page.locator('[data-testid="chat-backstage"]'); await bs.waitFor({ state: 'visible' });
    await bs.locator('.v-chat-bs-budget').waitFor({ state: 'visible' });
    const head = await textOf(bs.locator('.v-chat-bs-head'));
    assert.ok(head.includes('用量与自动化'), 'backstage subtitle is short: ' + head);
    assert.equal(head.includes('模型调用、上下文观测与媒体自动化设置'), false, 'long backstage subtitle is gone: ' + head);
    let text = await textOf(bs);
    await assertPresent(text, ['按实际下发上下文估算', '仅显示结构与计数。'], 'backstage overview');
    await assertAbsent(text, ['窗口来源为当前模型预设', '聊天暂无独立费用上限', '不展示系统提示、角色秘密或完整记忆正文'], 'backstage overview');
    let opened = await openTip(bs.locator('.v-chat-bs-budget .help-tip-btn'));
    assert.ok(opened.text.includes('窗口来源为当前模型预设') && opened.text.includes('媒体自动化的次数预算与冷却由后端强制生效'), 'budget semantics stay available in tooltip: ' + opened.text);
    await bs.locator('.v-chat-bs-head h2').click();
    await expectTipClosed(opened, 'outside pointerdown');
    assert.equal(await bs.isVisible(), true, 'dismissing help keeps backstage open');

    await bs.locator('[data-tab="media"]').click();
    const assist = bs.locator('[data-testid="chat-tool-assist-settings"]'); await assist.waitFor({ state: 'visible' });
    text = await textOf(bs);
    await assertPresent(text, ['每轮最多 1 次规划，只可提议生图。', '仅由新回复异步触发，去重并执行预算。'], 'backstage media');
    await assertAbsent(text, ['开启后每轮仅在主回复前最多调用 1 次规划模型', '自动媒体仅由已保存的助手消息异步触发', '不会自动生成文本或修改正文。自动生成的图片与语音会直接嵌入对应回复'], 'backstage media');
    opened = await openTip(assist.locator('p .help-tip-btn'));
    assert.ok(opened.text.includes('仅允许 image.generate') && opened.text.includes('失败自动降级为纯文本'), 'planner scope/fallback detail stays in tooltip: ' + opened.text);
    await bs.locator('.v-bs-media-head h3').click();
    await expectTipClosed(opened, 'outside pointerdown');
    assert.equal(await bs.isVisible(), true, 'media tab remains visible after dismissing help');

    await bs.locator('[data-tab="automation"]').click();
    const placeholder = bs.locator('[data-testid="backstage-automation-placeholder"]'); await placeholder.waitFor({ state: 'visible' });
    text = await textOf(placeholder);
    await assertPresent(text, ['自动化未启用', '到「媒体与自动化」绑定模型并按需开启。'], 'backstage automation');
    await assertAbsent(text, ['自动化策略尚未启用', '当前只有显式发送一条消息才调用主对话模型', '自动化默认全部关闭'], 'backstage automation');
    await page.screenshot({ path: path.join(shots, 'v1.4-copy-restraint-backstage.png') });
    await bs.locator('[data-action="chat-backstage-close"]').click();
    await bs.waitFor({ state: 'detached' });
  });

  await step('HelpTip 键盘边界：对话后台内按 Esc 只收起说明，不应连带关闭后台', async () => {
    const bs = page.locator('[data-testid="chat-backstage"]');
    if (!(await bs.isVisible().catch(() => false))) await page.locator('[data-testid="chat-backstage-toggle"]').click();
    await bs.waitFor({ state: 'visible' });
    await bs.locator('[data-tab="overview"]').click();
    const opened = await openTip(bs.locator('.v-chat-bs-budget .help-tip-btn'));
    try {
      await page.keyboard.press('Escape');
      await expectTipClosed(opened, 'Escape');
      assert.equal(await bs.isVisible(), true, 'Escape that dismissed the HelpTip must not also dismiss the containing backstage');
    } finally {
      if (await bs.isVisible().catch(() => false)) {
        await bs.locator('[data-action="chat-backstage-close"]').click();
        await bs.waitFor({ state: 'detached' });
      }
    }
  });

  await step('手机 360px：外观、配置、记忆、设置、插件与后台的 HelpTip 点击可达，气泡与页面均不超出视口', async () => {
    mobileContext = await browser.newContext({ viewport: { width: 360, height: 800 }, screen: { width: 360, height: 800 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2, userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36' });
    const mp = await mobileContext.newPage(); mp.setDefaultTimeout(15000);
    mp.on('pageerror', (e) => pageErrors.push('mobile: ' + String(e)));
    mp.on('console', (m) => { if (m.type() === 'error') consoleErrors.push('mobile: ' + m.text()); });
    await mp.goto(base + '/', { waitUntil: 'domcontentloaded' });
    await mp.waitForFunction(() => window.__itavern?.app?.loaded === true, null, { timeout: 18000 });
    const findings = [];
    const visit = async (label, trigger, closeTarget) => {
      try {
        await probeTip(mp, trigger, label, { tap: true, close: async (opened) => { await closeTarget.tap(); await expectTipClosed(opened, 'touch outside'); } });
      } catch (err) { findings.push(String(err?.message || err)); }
    };

    await goView(mp, 'appearance', { tap: true });
    const appearance = mp.locator('.v-appearance-view'); await appearance.locator('.theme-card').first().waitFor();
    assert.equal(await appearance.locator('input[role="switch"], .setting-switch-row, .appearance-inline-row').count(), 0, 'mobile appearance has no feature switches');
    await visit('mobile appearance title', appearance.locator('.appearance-section-title .help-tip-btn').first(), appearance.locator('.view-title'));

    await goView(mp, 'memory', { tap: true });
    const memory = mp.locator('.v-memory-view'); await memory.locator('.retrieval-head').waitFor();
    await visit('mobile memory retrieval heading', memory.locator('.retrieval-head .help-tip-btn'), memory.locator('.view-title').first());

    await goView(mp, 'config', { tap: true });
    const config = mp.locator('.v-config-view');
    for (const [tab, panel] of [['models', '.v-models-panel'], ['presets', '.v-presets-panel'], ['configs', '.v-configs-panel']]) {
      await config.locator(`[data-config-tab="${tab}"]`).tap();
      const root = config.locator(panel); await root.waitFor({ state: 'visible' });
      await visit(`mobile config ${tab} header`, root.locator('.v-config-panel-head .help-tip-btn'), config.locator('.view-title'));
    }

    await goView(mp, 'plugins', { tap: true });
    const plugins = mp.locator('[data-testid="plugin-center"]'); await plugins.waitFor({ state: 'visible' });
    await mp.waitForFunction(() => window.__itavern.plugins?.loaded === true && window.__itavern.plugins?.stLoaded === true, null, { timeout: 14000 });
    await visit('mobile plugins notice', plugins.locator('.v-pl-inner > .v-pl-notice .help-tip-btn').first(), plugins.locator('.v-pl-inline-head .view-title'));

    await goView(mp, 'chat', { tap: true });
    await mp.waitForFunction((id) => window.__itavern.session.activeId === id, session.id, { timeout: 9000 }).catch(async () => { await mp.evaluate(async (id) => { await window.__itavern.chat.switchConversation(id); }, session.id); await mp.waitForFunction((id) => window.__itavern.session.activeId === id, session.id, { timeout: 9000 }); });
    await mp.locator('[data-testid="chat-more-actions"]').tap(); await mp.waitForSelector('#thread-actions-panel [data-testid="chat-backstage-toggle"]'); await mp.locator('[data-testid="chat-backstage-toggle"]').tap();
    const mbs = mp.locator('[data-testid="chat-backstage"]'); await mbs.waitFor({ state: 'visible' });
    await visit('mobile backstage budget', mbs.locator('.v-chat-bs-budget .help-tip-btn'), mbs.locator('.v-chat-bs-head h2'));
    await mbs.locator('[data-tab="media"]').tap();
    await mbs.locator('[data-testid="chat-tool-assist-settings"]').waitFor({ state: 'visible' });
    await visit('mobile backstage planner', mbs.locator('[data-testid="chat-tool-assist-settings"] p .help-tip-btn'), mbs.locator('.v-bs-media-head h3'));
    await mbs.locator('[data-action="chat-backstage-close"]').tap(); await mbs.waitFor({ state: 'detached' });

    await mp.locator('.topbar button[title="设置"]').tap();
    const mdrawer = mp.locator('.v-settings-drawer'); await mdrawer.waitFor({ state: 'visible' });
    await visit('mobile settings feature hint', mdrawer.locator('[data-testid="settings-features"] .help-tip-btn'), mdrawer.locator('.settings-section-title').first());
    await mdrawer.locator('.settings-tab', { hasText: '数据备份' }).tap(); await sleep(120);
    await visit('mobile settings export hint', mdrawer.locator('.settings-content .settings-hint', { hasText: '仅导出配置' }).first().locator('.help-tip-btn'), mdrawer.locator('.settings-section-title').first());
    await visit('mobile settings auth hint', mdrawer.locator('.settings-content .inline-alert .help-tip-btn'), mdrawer.locator('.settings-section-title').first());
    await mp.screenshot({ path: path.join(shots, 'v1.4-copy-restraint-mobile.png') });
    if (await mdrawer.isVisible().catch(() => false)) { await mdrawer.locator('.overlay-foot button', { hasText: '关闭' }).tap(); await mdrawer.waitFor({ state: 'detached' }); }

    const viewport = await mp.evaluate(() => ({ iw: innerWidth, docW: document.documentElement.scrollWidth }));
    assert.equal(viewport.iw, 360, 'mobile context stays at 360 CSS pixels');
    assert.ok(viewport.docW <= viewport.iw + 1, `host shell has no horizontal overflow: ${viewport.docW}`);
    assert.ok(findings.length === 0, 'all mobile HelpTips fit inside the viewport without horizontal page overflow:\n' + findings.join('\n'));
  });

  await step('运行时健康：无未捕获页面异常', async () => {
    assert.deepEqual(pageErrors, [], 'page errors: ' + pageErrors.join('\n'));
    const realConsoleErrors = consoleErrors.filter((e) => !e.includes('favicon') && !e.includes('401') && !e.includes('403') && !e.includes('Failed to load resource'));
    assert.deepEqual(realConsoleErrors, [], 'console errors: ' + realConsoleErrors.join('\n'));
  });
}

try { await main(); } catch (err) { failures.push('fatal: ' + (err?.stack || err)); console.error(err); }
finally {
  try { await desktopContext?.close(); } catch {}
  try { await mobileContext?.close(); } catch {}
  try { await browser?.close(); } catch {}
  try { backend?.kill(); } catch {}
  await sleep(300);
  try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
}
const passed = results.filter((r) => r.ok).length;
console.log(`\n--- ITavern copy restraint + inline HelpTip Edge E2E: ${passed}/${results.length} steps passed, ${failures.length} failure(s) ---`);
if (failures.length) { console.log('FAILURES:\n' + failures.join('\n')); console.log('PAGE', pageErrors, 'CONSOLE', consoleErrors); console.log(log.slice(-1800)); process.exit(1); }
