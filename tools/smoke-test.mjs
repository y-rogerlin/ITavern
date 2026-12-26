#!/usr/bin/env node
/**
 * ITavern static-demo browser regression suite (Edge/Chromium via playwright-core).
 * Rebuilt from the recovered frontend and the current state model.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.SMOKE_PORT || 4187);
const BASE = (process.env.BASE_URL || `http://127.0.0.1:${PORT}/`).replace(/\/?$/, '/');
const EDGE = process.env.BROWSER_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let staticServer = null;
let browser = null;
let passed = 0;
const failures = [];

async function waitForServer() {
  for (let i = 0; i < 80; i++) {
    try {
      const res = await fetch(new URL('assets/runtime.js', BASE));
      if (res.ok) return;
    } catch { /* starting */ }
    await sleep(100);
  }
  throw new Error('static server did not start: ' + BASE);
}

async function attachErrors(page, logs) {
  page.on('pageerror', (err) => logs.push('pageerror: ' + err.message));
  page.on('console', (msg) => { if (msg.type() === 'error') logs.push('console: ' + msg.text()); });
  page.on('response', (res) => { if (res.status() >= 400) logs.push(`HTTP ${res.status()} ${res.url()}`); });
}

async function openDemo(page) {
  await page.goto(BASE, { waitUntil: 'load' });
  await page.waitForFunction(() => window.__linApp && window.__linApp.state && document.querySelector('.topbar'));
  await page.evaluate(() => document.fonts.ready.then(() => true));
  await sleep(120);
}

async function clickTab(page, id) {
  await page.locator(`.ws-tab[data-id="${id}"]`).click();
  await page.waitForFunction((v) => window.__linApp.state.view === v, id);
  await sleep(60);
}

async function step(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log('  ✓ ' + name);
  } catch (err) {
    failures.push(name + ': ' + (err && err.message || err));
    console.log('  ✗ ' + name + '\n    ' + String(err && err.stack || err).split('\n').slice(0, 8).join('\n    '));
  }
}

async function runRange(page, selector, value) {
  await page.locator(selector).evaluate((el, v) => {
    el.value = String(v);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }, value);
  await sleep(50);
}

if (!process.env.BASE_URL) {
  staticServer = spawn(process.execPath, [path.join(ROOT, 'tools', 'serve.mjs')], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT) },
    stdio: 'ignore'
  });
  staticServer.on('error', () => {});
}

try {
  await waitForServer();
  browser = await chromium.launch({ executablePath: EDGE, headless: true });
  const context = await browser.newContext({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 1, locale: 'zh-CN', colorScheme: 'dark' });
  const page = await context.newPage();
  const logs = [];
  await attachErrors(page, logs);
  await openDemo(page);

  console.log('\n— 应用壳与视觉约定 —');
  await step('默认进入 ITavern 对话：七个工作区、无底栏、字体加载', async () => {
    assert.equal(await page.title(), 'ITavern — AI 角色对话与写作工作台');
    assert.equal(await page.locator('.brand-name').innerText(), 'ITavern');
    assert.deepEqual(await page.locator('.ws-tab').evaluateAll((els) => els.map((el) => el.dataset.id)), ['chat', 'library', 'import', 'worldbook', 'presets', 'memory', 'appearance']);
    assert.equal(await page.evaluate(() => window.__linApp.state.view), 'chat');
    assert.equal(await page.locator('.statusbar').count(), 0);
    assert.equal(await page.evaluate(() => document.fonts.check('12px "IBM Plex Sans"') && document.fonts.check('12px "IBM Plex Mono"')), true);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  });
  await step('视觉约定：消息与输入面板圆角，操作控件直角，无玻璃残留', async () => {
    const visual = await page.evaluate(() => {
      const css = (sel) => { const el = document.querySelector(sel); if (!el) return null; const c = getComputedStyle(el); return { radius: c.borderRadius, backdrop: c.backdropFilter }; };
      return { msg: css('.message'), composer: css('.composer-inner'), btn: css('.btn'), tab: css('.ws-tab'), theme: document.documentElement.dataset.theme };
    });
    assert.equal(visual.msg.radius, '14px');
    assert.equal(visual.composer.radius, '14px');
    assert.equal(visual.btn.radius, '0px');
    assert.equal(visual.tab.radius, '0px');
    assert.equal(visual.msg.backdrop, 'none');
    assert.equal(visual.theme, 'ink-copper');
  });
  await step('默认打开检查器：真实预算与 usage 估算兜底', async () => {
    assert.equal(await page.locator('.inspector').count(), 1);
    const info = await page.evaluate(() => ({ total: window.__linApp.buildContext().total, usage: document.querySelector('.usage-grid')?.innerText || '' }));
    assert.ok(info.total > 500 && info.total < 8192);
    for (const text of ['输入', '估算', '输出', '缓存命中']) assert.ok(info.usage.includes(text), `usage missing ${text}`);
  });

  console.log('\n— 对话：候选、上下文、编辑、模拟流式、分支 —');
  await step('开场白候选左右切换', async () => {
    assert.equal(await page.locator('[data-message-id="m1"] .swipe-switch').count(), 1);
    const before = await page.evaluate(() => window.__linApp.state.conversations[0].messages[0].activeSwipe);
    await page.locator('[data-message-id="m1"] [data-action="swipe-message"][data-dir="1"]').click();
    assert.equal(await page.evaluate(() => window.__linApp.state.conversations[0].messages[0].activeSwipe), (before + 1) % 3);
    await page.locator('[data-message-id="m1"] [data-action="swipe-message"][data-dir="-1"]').click();
    assert.equal(await page.evaluate(() => window.__linApp.state.conversations[0].messages[0].activeSwipe), before);
  });
  await step('排除一条消息使预算下降，重新包含后恢复', async () => {
    const before = await page.evaluate(() => window.__linApp.buildContext().total);
    await page.locator('[data-message-id="m3"] [data-action="toggle-message-include"]').click();
    const excluded = await page.evaluate(() => ({ total: window.__linApp.buildContext().total, included: window.__linApp.state.conversations[0].messages.find((m) => m.id === 'm3').included }));
    assert.equal(excluded.included, false);
    assert.ok(excluded.total < before);
    await page.locator('[data-message-id="m3"] [data-action="toggle-message-include"]').click();
    assert.equal(await page.evaluate(() => window.__linApp.buildContext().total), before);
  });
  await step('行内编辑消息并保存', async () => {
    await page.locator('[data-message-id="m2"] [data-action="edit-message"]').click();
    await page.locator('#message-edit-input').fill('雨停之前，我不会拆开这封信。');
    await page.locator('[data-action="save-edit-message"]').click();
    assert.equal(await page.evaluate(() => window.__linApp.state.conversations[0].messages.find((m) => m.id === 'm2').candidates[0]), '雨停之前，我不会拆开这封信。');
    assert.equal(await page.evaluate(() => window.__linApp.state.chat.editingMessageId), null);
  });
  await step('输入并发送：模拟流式回复完成并更新上下文', async () => {
    const before = await page.evaluate(() => ({ n: window.__linApp.state.conversations[0].messages.length, total: window.__linApp.buildContext().total }));
    await page.locator('#composer-input').fill('这封信是谁寄来的？');
    assert.equal(await page.locator('#send-btn').isDisabled(), false);
    await page.locator('#send-btn').click();
    await page.waitForFunction(() => window.__linApp.state.chat.streaming === null, null, { timeout: 8000 });
    const after = await page.evaluate(() => { const c = window.__linApp.state.conversations[0]; return { n: c.messages.length, role: c.messages.at(-1).role, text: c.messages.at(-1).candidates[0], total: window.__linApp.buildContext().total }; });
    assert.equal(after.n, before.n + 2);
    assert.equal(after.role, 'assistant');
    assert.ok(after.text.length > 3 && after.text !== '……');
    assert.ok(after.total > before.total);
  });
  await step('重新生成生成第 2 个候选并可切换', async () => {
    const lastId = await page.evaluate(() => window.__linApp.state.conversations[0].messages.at(-1).id);
    const before = await page.evaluate((id) => { const m = window.__linApp.state.conversations[0].messages.find((x) => x.id === id); return m.candidates.length; }, lastId);
    await page.locator(`[data-message-id="${lastId}"] [data-action="regenerate-message"]`).click();
    const after = await page.evaluate((id) => { const m = window.__linApp.state.conversations[0].messages.find((x) => x.id === id); return { n: m.candidates.length, active: m.activeSwipe }; }, lastId);
    assert.equal(after.n, before + 1);
    assert.equal(after.active, after.n - 1);
  });
  await step('继续生成：最后一条助手回复追加一段，预算增加', async () => {
    const lastId = await page.evaluate(() => window.__linApp.state.conversations[0].messages.at(-1).id);
    const before = await page.evaluate((id) => ({ len: window.__linApp.state.conversations[0].messages.find((x) => x.id === id).candidates.at(-1).length, total: window.__linApp.buildContext().total }), lastId);
    await page.locator(`[data-message-id="${lastId}"] [data-action="continue-message"]`).click();
    const after = await page.evaluate((id) => ({ len: window.__linApp.state.conversations[0].messages.find((x) => x.id === id).candidates.at(-1).length, total: window.__linApp.buildContext().total }), lastId);
    assert.ok(after.len > before.len);
    assert.ok(after.total > before.total);
  });
  await step('从当前消息另开分支，再切回原会话', async () => {
    const before = await page.evaluate(() => window.__linApp.state.conversations.length);
    await page.locator('[data-message-id="m3"] [data-action="branch-message"]').click();
    const created = await page.evaluate(() => { const s = window.__linApp.state; const c = s.conversations.find((x) => x.id === s.activeConvId); return { n: s.conversations.length, title: c.title, msgs: c.messages.length }; });
    assert.equal(created.n, before + 1);
    assert.match(created.title, /分支/);
    assert.equal(created.msgs, 3);
    await page.locator('.conv-item[data-id="conv-letter"]').click();
    await page.waitForFunction(() => window.__linApp.state.activeConvId === 'conv-letter');
  });
  await step('作者注开关与内容进入上下文', async () => {
    const before = await page.evaluate(() => window.__linApp.buildContext().total);
    await page.locator('[data-action="toggle-author-note"]').click();
    await page.locator('#author-note-input').fill('保持冷峻克制的叙述。');
    const mid = await page.evaluate(() => ({ total: window.__linApp.buildContext().total, note: window.__linApp.state.chat.authorNote, on: window.__linApp.state.chat.authorNoteOn }));
    assert.equal(mid.on, true);
    assert.ok(mid.total > before);
    await page.locator('[data-action="toggle-author-note"]').click();
    assert.equal(await page.evaluate(() => window.__linApp.state.chat.authorNoteOn), false);
  });
  await step('检查器 F2 收起/打开，上下文与世界书/记忆分页切换', async () => {
    await page.keyboard.press('F2');
    assert.equal(await page.evaluate(() => window.__linApp.state.chat.inspectorOpen), false);
    await page.keyboard.press('F2');
    assert.equal(await page.evaluate(() => window.__linApp.state.chat.inspectorOpen), true);
    for (const tab of ['worldbook', 'memory', 'params', 'blocks']) {
      await page.locator(`.inspector-tab[data-tab="${tab}"]`).click();
      assert.equal(await page.evaluate(() => window.__linApp.state.chat.inspectorTab), tab);
    }
  });
  await step('对话全屏按钮：铺满视口、隐藏侧栏与检查器，Esc 退出', async () => {
    await page.locator('.thread-head [data-action="toggle-chat-fullscreen"]').click();
    assert.equal(await page.evaluate(() => window.__linApp.state.chat.fullscreen), true);
    assert.equal(await page.locator('.chat-layout.chat-fullscreen').count(), 1);
    assert.equal(await page.locator('.conv-sidebar').isVisible(), false);
    assert.equal(await page.locator('.inspector').isVisible(), false);
    await page.keyboard.press('Escape');
    assert.equal(await page.evaluate(() => window.__linApp.state.chat.fullscreen), false);
    assert.equal(await page.evaluate(() => window.__linApp.state.chat.inspectorOpen), true);
  });

  console.log('\n— 角色库：搜索、详情抽屉、编辑、开始对话与绑定世界书 —');
  await step('角色库搜索、收藏筛选与清除', async () => {
    await clickTab(page, 'library');
    assert.equal(await page.locator('.view-title').innerText(), '角色库');
    const total = await page.locator('#library-table tbody tr').count();
    assert.ok(total >= 5);
    await page.locator('#library-search').fill('白榆');
    await page.waitForFunction(() => document.querySelectorAll('#library-table tbody tr').length === 1);
    await page.locator('#library-search').fill('不存在');
    await page.waitForFunction(() => !!document.querySelector('#library-table .empty-block'));
    await page.locator('#library-search').fill('');
    await page.waitForFunction((n) => document.querySelectorAll('#library-table tbody tr').length === n, total);
    await page.locator('[data-action="library-filter"][data-id="收藏"]').click();
    assert.ok(await page.locator('#library-table tbody tr').count() < total);
    await page.locator('[data-action="library-filter"][data-id="全部"]').click();
    assert.equal(await page.locator('#library-table tbody tr').count(), total);
  });
  await step('角色详情抽屉、编辑保存、开始对话', async () => {
    await page.locator('#library-table tbody tr').filter({ hasText: '沈知微' }).first().click();
    const drawer = page.locator('.character-drawer');
    assert.equal(await drawer.count(), 1);
    assert.deepEqual(await drawer.locator('.drawer-tab').allInnerTexts(), ['概览', '编辑', '世界书', '来源']);
    await drawer.locator('.drawer-tab', { hasText: '编辑' }).click();
    await page.locator('form[data-form="character-edit"] [name="name"]').fill('沈知微·夜班');
    await page.locator('form[data-form="character-edit"] button[type="submit"]').click();
    assert.equal(await page.evaluate(() => window.__linApp.state.characters.items[0].name), '沈知微·夜班');
    assert.match(await page.locator('#library-table tbody tr').filter({ hasText: '沈知微·夜班' }).innerText(), /沈知微·夜班/);
    await page.locator('.character-drawer [data-action="start-chat-with-character"]').click();
    assert.deepEqual(await page.evaluate(() => ({ view: window.__linApp.state.view, char: window.__linApp.state.conversations.find((c) => c.id === window.__linApp.state.activeConvId).charId })), { view: 'chat', char: 'shen' });
  });
  await step('角色详情跳转到绑定的世界书与新建空白角色', async () => {
    await clickTab(page, 'library');
    await page.locator('#library-table tbody tr').filter({ hasText: '沈知微·夜班' }).click();
    await page.locator('.character-drawer .drawer-tab', { hasText: '世界书' }).click();
    await page.locator('.character-drawer [data-action="open-book"]').first().click();
    assert.equal(await page.locator('.view-title').innerText(), '世界书');
    assert.equal(await page.evaluate(() => window.__linApp.state.worldbooks.selectedBookId), 'tide');
    await clickTab(page, 'library');
    const before = await page.evaluate(() => window.__linApp.state.characters.items.length);
    await page.locator('[data-action="new-character"]').click();
    assert.equal(await page.locator('.character-drawer').count(), 1);
    await page.locator('form[data-form="character-edit"] input[name="name"]').fill('守灯人');
    await page.locator('form[data-form="character-edit"] button[type="submit"]').click();
    const after = await page.evaluate(() => ({ n: window.__linApp.state.characters.items.length, name: window.__linApp.state.characters.items[0].name, tab: window.__linApp.state.characters.tab }));
    assert.equal(after.n, before + 1);
    assert.equal(after.name, '守灯人');
    assert.equal(after.tab, 'overview');
  });

  console.log('\n— 导入：队列、映射、权限、提交与批量添加入队 —');
  await step('导入队列、抽屉与字段映射/权限分页', async () => {
    await clickTab(page, 'import');
    assert.equal(await page.locator('.view-title').innerText(), '导入');
    assert.equal(await page.locator('#import-table tbody tr').count(), 5);
    assert.equal(await page.locator('.import-drawer').count(), 1);
    const label = (await page.locator('.import-view [data-action="import-submit"]').innerText()).replace(/\s+/g, ' ').trim();
    assert.equal(label, '导入所选 3 项');
    await page.locator('.import-drawer .drawer-tab', { hasText: '字段映射' }).click();
    assert.equal(await page.locator('.map-row').count(), 8);
    await page.locator('.import-drawer .drawer-tab', { hasText: '权限' }).click();
    assert.equal(await page.locator('.perm-row').count(), 5);
    await page.locator('.import-drawer .drawer-tab', { hasText: '报告' }).click();
    assert.match(await page.locator('.import-drawer').innerText(), /提示与警告/);
  });
  await step('提交可导入文件：就绪项变为已导入并新增历史', async () => {
    const before = await page.evaluate(() => window.__linApp.state.importState.history.length);
    await page.locator('.import-view [data-action="import-submit"]').click();
    await page.waitForFunction(() => !window.__linApp.state.importState.importing && window.__linApp.state.importState.rows.filter((r) => r.status === 'imported').length >= 3, null, { timeout: 4000 });
    assert.ok(await page.evaluate(() => window.__linApp.state.importState.history.length) > before);
    assert.match(await page.locator('.import-view').innerText(), /已导入/);
  });
  await step('批量添加多个文件进入队列，全选可切换', async () => {
    await page.locator('#import-file-input').setInputFiles([
      { name: 'batch-note.json', mimeType: 'application/json', buffer: Buffer.from('{}') },
      { name: 'batch-memory.md', mimeType: 'text/markdown', buffer: Buffer.from('雨夜的灯塔与钟楼。') }
    ]);
    await page.waitForFunction(() => window.__linApp.state.importState.rows.length === 7, null, { timeout: 2000 });
    await page.waitForFunction(() => window.__linApp.state.importState.rows.filter((r) => r.name.startsWith('batch-') && r.status === 'ready').length === 2, null, { timeout: 3000 });
    const selectable = await page.evaluate(() => { const s = window.__linApp.state.importState; return s.rows.filter((r) => ['ready', 'review', 'pending'].includes(r.status)).map((r) => r.selected); });
    assert.ok(selectable.length >= 2);
    const allSelected = selectable.every(Boolean);
    await page.locator('[data-action="toggle-import-select-all"]').click();
    const after = await page.evaluate(() => { const s = window.__linApp.state.importState; return s.rows.filter((r) => ['ready', 'review', 'pending'].includes(r.status)).every((r) => r.selected); });
    assert.equal(after, !allSelected);
    if (after) await page.locator('[data-action="toggle-import-select-all"]').click();
  });

  console.log('\n— 世界书：筛选、编辑、触发测试与添加条目 —');
  await step('世界书筛选、搜索、编辑保存与启用切换', async () => {
    await clickTab(page, 'worldbook');
    assert.equal(await page.locator('.view-title').innerText(), '世界书');
    assert.equal(await page.locator('#world-table tbody tr').count(), 14);
    await page.locator('select[data-change="world-filter"]').selectOption('已停用');
    assert.equal(await page.locator('#world-table tbody tr').count(), 5);
    await page.locator('select[data-change="world-filter"]').selectOption('全部');
    await page.locator('#world-search').fill('木柜');
    await page.waitForFunction(() => document.querySelectorAll('#world-table tbody tr').length === 2);
    await page.locator('#world-search').fill('');
    await page.locator('select[data-change="world-filter"]').selectOption('全部');
    const first = page.locator('#world-table tbody tr').first();
    const entryId = await first.getAttribute('data-id');
    await first.click();
    assert.equal(await page.locator('.world-drawer').count(), 1);
    const oldTitle = await page.locator('.world-drawer input[name="title"]').inputValue();
    await page.locator('.world-drawer input[name="title"]').fill(oldTitle + '·改');
    await page.locator('.world-drawer button[type="submit"]').click();
    assert.equal(await page.evaluate((id) => window.__linApp.state.worldbooks.items.flatMap((b) => b.entries).find((e) => e.id === id).title, entryId), oldTitle + '·改');
    const wasEnabled = await page.evaluate((id) => window.__linApp.state.worldbooks.items.flatMap((b) => b.entries).find((e) => e.id === id).enabled, entryId);
    await page.locator(`#world-table tbody tr[data-id="${entryId}"] [data-action="toggle-world-entry"]`).click();
    assert.equal(await page.evaluate((id) => window.__linApp.state.worldbooks.items.flatMap((b) => b.entries).find((e) => e.id === id).enabled, entryId), !wasEnabled);
  });
  await step('世界书触发测试与添加新条目', async () => {
    await page.locator('#world-table tbody tr').first().click();
    await page.locator('.world-drawer .drawer-tab', { hasText: '触发测试' }).click();
    await page.locator('.world-drawer [data-input="world-test-text"]').fill('潮汐塔的钟楼在雨里响起钟声。');
    await page.locator('[data-action="run-world-test"]').click();
    assert.equal(await page.locator('.test-result').count(), 1);
    assert.match(await page.locator('.test-result').innerText(), /命中 \d+ 条/);
    await page.locator('.world-drawer [data-action="close-world-entry"]').first().click();
    const before = await page.evaluate(() => window.__linApp.state.worldbooks.items.find((b) => b.id === window.__linApp.state.worldbooks.selectedBookId).entries.length);
    await page.locator('[data-action="add-world-entry"]').click();
    assert.equal(await page.evaluate(() => window.__linApp.state.worldbooks.items.find((b) => b.id === window.__linApp.state.worldbooks.selectedBookId).entries.length), before + 1);
    await page.locator('.world-drawer input[name="title"]').fill('新加的测试条目');
    await page.locator('.world-drawer button[type="submit"]').click();
    assert.ok(await page.evaluate(() => window.__linApp.state.worldbooks.items.some((b) => b.entries.some((e) => e.title === '新加的测试条目'))));
  });

  console.log('\n— 预设：提示词栈、采样参数、默认预设与复制 —');
  await step('预设工作区：切换预设、停用/启用提示词并调整顺序', async () => {
    await clickTab(page, 'presets');
    assert.equal(await page.locator('.view-title').innerText(), '预设');
    assert.equal(await page.locator('.prompt-row').count(), 8);
    await page.locator('[data-action="select-preset"][data-id="preset-concise"]').click();
    assert.equal(await page.locator('.prompt-row').count(), 5);
    const promptId = await page.evaluate(() => window.__linApp.state.presets.items.find((p) => p.id === window.__linApp.state.presets.selectedId).prompts.find((p) => !p.special).id);
    await page.locator(`.prompt-row[data-id="${promptId}"] [data-action="toggle-prompt"]`).click();
    assert.equal(await page.evaluate((id) => window.__linApp.state.presets.items.find((p) => p.id === window.__linApp.state.presets.selectedId).prompts.find((x) => x.id === id).enabled, promptId), false);
    await page.locator(`.prompt-row[data-id="${promptId}"] [data-action="toggle-prompt"]`).click();
    const idxBefore = await page.evaluate((id) => window.__linApp.state.presets.items.find((p) => p.id === window.__linApp.state.presets.selectedId).prompts.findIndex((x) => x.id === id), promptId);
    await page.locator(`.prompt-row[data-id="${promptId}"] [data-action="move-prompt-down"]`).click();
    assert.equal(await page.evaluate((id) => window.__linApp.state.presets.items.find((p) => p.id === window.__linApp.state.presets.selectedId).prompts.findIndex((x) => x.id === id), promptId), idxBefore + 1);
    await page.locator(`.prompt-row[data-id="${promptId}"] [data-action="move-prompt-up"]`).click();
    assert.equal(await page.evaluate((id) => window.__linApp.state.presets.items.find((p) => p.id === window.__linApp.state.presets.selectedId).prompts.findIndex((x) => x.id === id), promptId), idxBefore);
  });
  await step('Prompt 编辑抽屉保存与采样参数、设为当前、复制预设', async () => {
    const promptId = await page.evaluate(() => window.__linApp.state.presets.items.find((p) => p.id === window.__linApp.state.presets.selectedId).prompts.find((p) => !p.special).id);
    await page.locator(`.prompt-row[data-id="${promptId}"]`).click();
    assert.equal(await page.locator('.prompt-drawer').count(), 1);
    const oldContent = await page.locator('.prompt-drawer textarea[name="content"]').inputValue();
    await page.locator('.prompt-drawer textarea[name="content"]').fill(oldContent + '\n补充说明：克制。');
    await page.locator('.prompt-drawer button[type="submit"]').click();
    assert.match(await page.evaluate((id) => window.__linApp.state.presets.items.find((p) => p.id === window.__linApp.state.presets.selectedId).prompts.find((x) => x.id === id).content, promptId), /补充说明：克制。/);
    const tempInput = page.locator('.params-pane input[data-param="temperature"]');
    await tempInput.fill('0.66');
    await tempInput.dispatchEvent('change');
    assert.equal(await page.evaluate(() => window.__linApp.state.presets.items.find((p) => p.id === window.__linApp.state.presets.selectedId).dirty), true);
    await page.locator('[data-action="reset-preset-params"]').click();
    await page.locator('[data-action="set-current-preset"]').click();
    const current = await page.evaluate(() => { const s = window.__linApp.state; const p = s.presets.items.find((x) => x.id === s.presets.defaultId); return { id: s.presets.defaultId, dirty: p.dirty, isDefault: p.isDefault }; });
    assert.deepEqual(current, { id: 'preset-concise', dirty: false, isDefault: true });
    const before = await page.evaluate(() => window.__linApp.state.presets.items.length);
    await page.locator('[data-action="duplicate-preset"]').click();
    assert.equal(await page.evaluate(() => window.__linApp.state.presets.items.length), before + 1);
    assert.match(await page.evaluate(() => { const s = window.__linApp.state; return s.presets.items.find((p) => p.id === s.presets.selectedId).name; }), /副本/);
  });

  console.log('\n— 记忆：默认隔离、检索、新建笔记与索引 —');
  await step('记忆默认会话隔离：其他会话无命中，切回所属会话恢复', async () => {
    await clickTab(page, 'chat');
    await page.locator('.conv-item[data-id="conv-records"]').click();
    await page.waitForFunction(() => window.__linApp.state.activeConvId === 'conv-records' && window.__linApp.state.memory.results.length === 0);
    await page.locator('.inspector-tab[data-tab="memory"]').click();
    assert.match(await page.locator('.insp-memory').innerText(), /没有命中可注入/);
    await page.locator('.conv-item[data-id="conv-letter"]').click();
    await page.waitForFunction(() => window.__linApp.state.activeConvId === 'conv-letter' && window.__linApp.state.memory.results.length > 0);
    const scope = await page.evaluate(() => window.__linApp.state.memory.scope);
    assert.deepEqual(scope, { character: false, chat: true, global: false });
    await clickTab(page, 'memory');
    assert.equal(await page.locator('.view-title').innerText(), '记忆');
  });
  await step('记忆检索测试与作用域开关联动', async () => {
    await page.locator('#memory-query').fill('旧港邮局');
    await page.locator('[data-action="run-memory-search"]').click();
    await page.waitForFunction(() => window.__linApp.state.memory.query === '旧港邮局' && window.__linApp.state.memory.results.length > 0);
    assert.ok(await page.evaluate(() => window.__linApp.state.memory.results.length > 0 && window.__linApp.state.memory.results.every((r) => r.scopeKey === 'chat')));
    const globalBox = page.locator('input[data-change="memory-scope"][data-scope="global"]');
    await globalBox.check();
    assert.equal(await page.evaluate(() => window.__linApp.state.memory.scope.global), true);
    await globalBox.uncheck();
    assert.equal(await page.evaluate(() => window.__linApp.state.memory.scope.global), false);
    await runRange(page, 'input[data-change="memory-threshold"]', 0.46);
    assert.equal(await page.evaluate(() => Number(window.__linApp.state.memory.threshold)), 0.46);
  });
  await step('新建记忆笔记：默认当前会话，模拟索引后可检索', async () => {
    const before = await page.evaluate(() => window.__linApp.state.memory.sources.length);
    await page.locator('[data-action="open-memory-note"]').click();
    await page.waitForSelector('#memory-note-scope');
    assert.equal(await page.locator('#memory-note-scope').inputValue(), 'chat');
    await page.locator('#memory-note-title').fill('测试记忆笔记');
    await page.locator('#memory-note-content').fill('雾灯站的值更簿记录了潮汐时刻。');
    await page.locator('form[data-form="memory-note"] button[type="submit"]').click();
    await page.waitForFunction((n) => window.__linApp.state.memory.sources.length === n + 1 && window.__linApp.state.memory.sources.some((s) => s.name === '测试记忆笔记' && s.status === '已索引'), before, { timeout: 4000 });
    assert.equal(await page.evaluate(() => window.__linApp.state.memory.chunks.some((c) => c.sourceId === window.__linApp.state.memory.sources.find((s) => s.name === '测试记忆笔记').id && c.indexed === true)), true);
    await page.locator('#memory-query').fill('值更簿');
    await page.locator('[data-action="run-memory-search"]').click();
    await page.waitForFunction(() => window.__linApp.state.memory.results.some((r) => r.sourceName === '测试记忆笔记'), null, { timeout: 2500 });
    await page.locator('[data-action="rebuild-memory-index"]').click();
    assert.equal(await page.evaluate(() => window.__linApp.state.memory.chunks.every((c) => c.indexed)), true);
  });

  console.log('\n— 外观：主题、背景模糊/毛玻璃、自定义色盘、图片取色与消息渲染 —');
  await step('全局配色主题、软件界面背景、面板不透明度与毛玻璃', async () => {
    await clickTab(page, 'appearance');
    assert.equal(await page.locator('.view-title').innerText(), '外观');
    await page.locator('[data-action="set-global-theme"][data-id="indigo-amber"]').click();
    assert.equal(await page.evaluate(() => window.__linApp.state.settings.theme), 'indigo-amber');
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'indigo-amber');
    await page.locator('[data-action="set-ui-bg"][data-id="harbor"]').click();
    const bg = await page.evaluate(() => ({
      display: getComputedStyle(document.querySelector('#ui-bg')).display,
      image: document.querySelector('#ui-bg').style.backgroundImage,
      surface: getComputedStyle(document.documentElement).getPropertyValue('--surface-panel').trim()
    }));
    assert.equal(bg.display, 'block');
    assert.match(bg.image, /harbor\.svg/);
    assert.match(bg.surface, /^rgba\(/);
    await runRange(page, '#ui-bg-opacity', 0.65);
    assert.equal(await page.evaluate(() => Number(window.__linApp.state.settings.uiBg.opacity)), 0.65);
    await runRange(page, '#ui-bg-blur', 8);
    await runRange(page, '#ui-bg-glass', 12);
    const effects = await page.evaluate(() => ({
      blur: window.__linApp.state.settings.uiBg.blur,
      glass: window.__linApp.state.settings.uiBg.glass,
      filter: document.querySelector('#ui-bg').style.filter,
      glassOn: document.body.classList.contains('glass-on'),
      rootGlass: getComputedStyle(document.documentElement).getPropertyValue('--glass-blur').trim(),
      backdrop: getComputedStyle(document.querySelector('.topbar')).backdropFilter || getComputedStyle(document.querySelector('.topbar')).webkitBackdropFilter
    }));
    assert.equal(effects.blur, 8);
    assert.equal(effects.glass, 12);
    assert.match(effects.filter, /blur\(8px\)/);
    assert.equal(effects.glassOn, true);
    assert.equal(effects.rootGlass, '12px');
    assert.match(effects.backdrop, /blur\(12px\)/);
  });
  await step('自定义色盘实时预览，上传图片自动取色并设为全局背景', async () => {
    await page.locator('[data-action="set-global-theme"][data-id="custom"]').click();
    assert.equal(await page.locator('.custom-palette-grid input[type="color"]').count(), 4);
    const accent = page.locator('input[data-key="accent"]');
    await accent.evaluate((el) => { el.value = '#3aa6a0'; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); });
    await sleep(60);
    const custom = await page.evaluate(() => ({ accent: window.__linApp.state.settings.customTheme.accent, css: getComputedStyle(document.documentElement).getPropertyValue('--accent').trim(), theme: document.documentElement.dataset.theme }));
    assert.deepEqual(custom, { accent: '#3aa6a0', css: '#3aa6a0', theme: 'custom' });
    assert.match(await page.locator('[data-action="choose-palette-image"]').innerText(), /从图片自动取色/);
    await page.evaluate(async () => {
      const c = document.createElement('canvas'); c.width = 48; c.height = 48;
      const ctx = c.getContext('2d');
      const g = ctx.createLinearGradient(0, 0, 48, 48);
      g.addColorStop(0, '#16263d'); g.addColorStop(0.5, '#3d6c8c'); g.addColorStop(1, '#e36b3d');
      ctx.fillStyle = g; ctx.fillRect(0, 0, 48, 48);
      const blob = await new Promise((resolve) => c.toBlob(resolve, 'image/png'));
      const f = new File([blob], 'palette-test.png', { type: 'image/png' });
      const dt = new DataTransfer(); dt.items.add(f);
      const inp = document.querySelector('#palette-image-file');
      inp.files = dt.files;
      inp.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await page.waitForFunction(() => window.__linApp.state.settings.theme === 'custom' && window.__linApp.state.settings.uiBg.kind === 'custom' && /^data:image\/jpeg/.test(window.__linApp.state.settings.uiBg.custom), null, { timeout: 8000 });
    const result = await page.evaluate(() => {
      const s = window.__linApp.state.settings;
      return { theme: s.theme, uiBg: s.uiBg.kind, colors: Object.values(s.customTheme), shown: getComputedStyle(document.querySelector('#ui-bg')).display, image: document.querySelector('#ui-bg').style.backgroundImage, accentVar: getComputedStyle(document.documentElement).getPropertyValue('--accent').trim(), accent: s.customTheme.accent };
    });
    assert.equal(result.theme, 'custom');
    assert.equal(result.uiBg, 'custom');
    assert.equal(result.colors.length, 4);
    for (const value of result.colors) assert.match(value, /^#[0-9a-f]{6}$/i);
    assert.equal(result.shown, 'block');
    assert.match(result.image, /^url\("data:image\/jpeg/);
    assert.equal(result.accentVar, result.accent);
    await page.locator('[data-action="reset-global-appearance"]').click();
    assert.deepEqual(await page.evaluate(() => ({ theme: window.__linApp.state.settings.theme, blur: window.__linApp.state.settings.uiBg.blur, glass: window.__linApp.state.settings.uiBg.glass, uiBg: window.__linApp.state.settings.uiBg.kind })), { theme: 'ink-copper', blur: 0, glass: 0, uiBg: 'none' });
  });
  await step('单对话只可覆盖对话背景，不改变全局主题', async () => {
    await page.locator('.appearance-scope-item[data-action="set-appearance-scope"][data-id="conv-letter"]').click();
    assert.equal(await page.locator('.appearance-main .theme-card').count(), 0);
    await page.locator('[data-action="set-conv-bg"][data-id="letter"]').click();
    const data = await page.evaluate(() => { const s = window.__linApp.state; return { letter: s.conversations.find((c) => c.id === 'conv-letter').appearance, records: s.conversations.find((c) => c.id === 'conv-records').appearance, theme: s.settings.theme }; });
    assert.equal(data.letter.background, 'letter');
    assert.equal(data.records.background, 'none');
    assert.equal('theme' in data.letter, false);
    assert.equal(data.theme, 'ink-copper');
    await clickTab(page, 'chat');
    await page.locator('.conv-item[data-id="conv-letter"]').click();
    await page.waitForFunction(() => window.__linApp.state.activeConvId === 'conv-letter');
    assert.equal(await page.locator('.chat-layout.has-bg.bg-letter').count(), 1);
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'ink-copper');
  });
  await step('JSON 渲染：开关开启后 JSON 块高亮，命令板可切回原始文本', async () => {
    assert.equal(await page.evaluate(() => window.__linApp.state.settings.jsonRender), false);
    await page.locator('.conv-item[data-id="conv-records"]').click();
    await page.waitForFunction(() => window.__linApp.state.activeConvId === 'conv-records');
    assert.equal(await page.locator('.json-render').count(), 0);
    assert.match(await page.locator('.message.role-assistant .message-text').last().innerText(), /```json/);
    await clickTab(page, 'appearance');
    await page.locator('.appearance-scope-item[data-scope="global"]').click();
    await page.locator('input[data-change="setting-json-render"]').check();
    assert.equal(await page.evaluate(() => window.__linApp.state.settings.jsonRender), true);
    await clickTab(page, 'chat');
    assert.equal(await page.locator('.json-render').count(), 1);
    assert.ok(await page.locator('.json-block .json-key').count() >= 6);
    assert.ok(await page.locator('.json-block .json-boolean').count() >= 1);
    assert.match(await page.locator('.json-block').innerText(), /"site": "潮汐塔钟楼"/);
    await page.keyboard.press('Control+k');
    await page.locator('#cmd-input').fill('JSON 渲染');
    await page.waitForFunction(() => document.querySelectorAll('.cmd-item').length > 0);
    await page.keyboard.press('Enter');
    assert.equal(await page.evaluate(() => window.__linApp.state.settings.jsonRender), false);
    assert.equal(await page.locator('.json-render').count(), 0);
  });
  await step('HTML 渲染：净化后展示、脚本不执行、原始文本保持不变', async () => {
    assert.equal(await page.evaluate(() => window.__linApp.state.settings.htmlRender), false);
    const raw = '<h3>潮汐塔钟楼</h3><p>来自模型的段落 <strong>加粗内容</strong></p><script>window.__xss = 1;</script><a href="javascript:alert(1)" class="topbar">坏链接</a>';
    await page.evaluate((text) => {
      const s = window.__linApp.state;
      const conv = s.conversations.find((c) => c.id === s.activeConvId);
      conv.messages.push({ id: 'm-html-test', role: 'assistant', candidates: [text], activeSwipe: 0, included: false, time: '00:00' });
      window.__linApp.renderApp();
    }, raw);
    await clickTab(page, 'appearance');
    await page.locator('.appearance-scope-item[data-scope="global"]').click();
    await page.locator('input[data-change="setting-html-render"]').check();
    assert.equal(await page.evaluate(() => window.__linApp.state.settings.htmlRender), true);
    await clickTab(page, 'chat');
    const msg = page.locator('.message[data-message-id="m-html-test"]');
    await msg.scrollIntoViewIfNeeded();
    assert.equal(await msg.locator('.rich-html strong').innerText(), '加粗内容');
    assert.equal(await msg.locator('script').count(), 0);
    const badLink = msg.locator('a').first();
    assert.equal(await badLink.getAttribute('href'), null);
    assert.equal(await badLink.getAttribute('class'), null);
    assert.equal(await page.evaluate(() => window.__xss), undefined);
    assert.equal(await page.evaluate(() => window.__linApp.state.conversations.find((c) => c.id === window.__linApp.state.activeConvId).messages.find((m) => m.id === 'm-html-test').candidates[0]), raw);
    await clickTab(page, 'appearance');
    await page.locator('.appearance-scope-item[data-scope="global"]').click();
    await page.locator('input[data-change="setting-html-render"]').uncheck();
    await clickTab(page, 'chat');
    assert.equal(await msg.locator('.rich-html').count(), 0);
    assert.match(await msg.locator('.message-text').innerText(), /<h3>潮汐塔钟楼<\/h3>/);
  });

  console.log('\n— 设置、模型提供商与连接状态 —');
  await step('连接测试、断开后对话发送禁用，再恢复', async () => {
    await clickTab(page, 'chat');
    await page.locator('.topbar [data-action="open-settings"]').click();
    assert.equal(await page.locator('.settings-drawer').count(), 1);
    await page.locator('.settings-tab', { hasText: '模型连接' }).click();
    await page.locator('[data-action="test-connection"]').click();
    assert.equal(await page.evaluate(() => window.__linApp.state.connection.testing), true);
    await page.waitForFunction(() => window.__linApp.state.connection.testing === false && window.__linApp.state.connection.testResult === 'ok', null, { timeout: 2500 });
    await page.locator('[data-action="toggle-connection"]').click();
    assert.equal(await page.evaluate(() => window.__linApp.state.connection.connected), false);
    await page.keyboard.press('Escape');
    await page.locator('#composer-input').fill('测试断开连接时的禁用状态');
    assert.equal(await page.locator('#send-btn').isDisabled(), true);
    assert.match(await page.locator('.composer-warning').innerText(), /未连接模型/);
    await page.locator('.composer-warning').click();
    await page.locator('[data-action="toggle-connection"]').click();
    await page.keyboard.press('Escape');
    assert.equal(await page.evaluate(() => window.__linApp.state.connection.connected), true);
    await page.locator('#composer-input').fill('');
  });
  await step('加号添加模型提供商：搜索列表、默认参数、高级配置、保存、删除与撤销', async () => {
    await page.locator('.topbar [data-action="open-settings"]').click();
    await page.locator('.settings-tab', { hasText: '模型连接' }).click();
    const beforeProfiles = await page.evaluate(() => window.__linApp.state.connection.profiles.length);
    await page.locator('[data-action="open-provider-picker"]').click();
    assert.equal(await page.locator('.provider-picker').count(), 1);
    assert.equal(await page.locator('.provider-item').count(), 16);
    assert.equal(await page.locator('.provider-item:not(.pending)').count(), 5);
    await page.locator('#provider-search-input').fill('openrouter');
    await page.waitForFunction(() => document.querySelectorAll('.provider-item').length === 1);
    await page.locator('[data-action="pick-provider"][data-id="openrouter"]').click();
    assert.equal(await page.locator('.quick-add-form input[name="name"]').inputValue(), 'OpenRouter');
    assert.equal(await page.locator('.quick-add-form input[name="baseUrl"]').inputValue(), 'https://openrouter.ai/api/v1');
    assert.equal(await page.locator('.quick-add-form input[name="model"]').inputValue(), 'deepseek/deepseek-chat');
    const defaults = await page.locator('.quick-defaults').innerText();
    for (const token of ['0.85', '0.95', '1024', '8192', 'stream', '开']) assert.ok(defaults.includes(token));
    assert.equal(await page.locator('.quick-add-form input[name="timeout"]').inputValue(), '120');
    assert.equal(await page.locator('.quick-add-form input[name="proxy"]').inputValue(), '');
    const advanced = await page.locator('.quick-add-form .advanced-config').innerText();
    for (const token of ['高级配置', '超时时间', '代理地址', 'Docker']) assert.ok(advanced.includes(token));
    await page.locator('.quick-add-form input[name="timeout"]').fill('45');
    await page.locator('.quick-add-form input[name="proxy"]').fill('http://127.0.0.1:7890');
    await page.locator('.quick-add-form input[name="name"]').fill('OpenRouter 快连');
    await page.locator('.quick-add-form button[type="submit"]').click();
    const added = await page.evaluate(() => { const c = window.__linApp.state.connection; const p = c.profiles.find((x) => x.name === 'OpenRouter 快连'); return { n: c.profiles.length, active: p && p.id === c.activeProfileId, url: c.baseUrl, model: c.model, connected: c.connected, timeout: p.timeout, proxy: p.proxy, activeTimeout: c.timeout, activeProxy: c.proxy }; });
    assert.equal(added.n, beforeProfiles + 1);
    assert.equal(added.active, true);
    assert.equal(added.url, 'https://openrouter.ai/api/v1');
    assert.equal(added.model, 'deepseek/deepseek-chat');
    assert.equal(added.connected, false);
    assert.equal(added.timeout, 45);
    assert.equal(added.proxy, 'http://127.0.0.1:7890');
    assert.equal(added.activeTimeout, 45);
    assert.equal(added.activeProxy, 'http://127.0.0.1:7890');
    assert.match(await page.locator('.conn-profiles').innerText(), /OpenRouter 快连/);
    await page.locator('[data-action="test-connection"]').click();
    await page.waitForFunction(() => window.__linApp.state.connection.testing === false && window.__linApp.state.connection.connected === true, null, { timeout: 2500 });
    const addedId = await page.evaluate(() => window.__linApp.state.connection.profiles.find((p) => p.name === 'OpenRouter 快连').id);
    assert.equal(await page.locator(`.conn-profile [data-action="delete-connection-profile"][data-id="${addedId}"]`).count(), 1);
    await page.locator(`[data-action="delete-connection-profile"][data-id="${addedId}"]`).click();
    const afterDelete = await page.evaluate(() => { const c = window.__linApp.state.connection; return { n: c.profiles.length, active: c.activeProfileId, connected: c.connected, feedback: document.querySelector('.feedback-item')?.innerText || '' }; });
    assert.equal(afterDelete.n, beforeProfiles);
    assert.notEqual(afterDelete.active, addedId);
    assert.equal(afterDelete.connected, false);
    assert.match(afterDelete.feedback, /已删除模型提供商「OpenRouter 快连」/);
    await page.locator('.feedback-action').click();
    const restored = await page.evaluate(() => { const c = window.__linApp.state.connection; return { n: c.profiles.length, active: c.activeProfileId, connected: c.connected }; });
    assert.deepEqual(restored, { n: beforeProfiles + 1, active: addedId, connected: true });
    await page.keyboard.press('Escape');
  });

  console.log('\n— 删除覆盖：确认/取消、级联处理与撤销 —');
  await step('角色卡删除：详情/编辑入口、级联会话与记忆、保留并解绑世界书、撤销恢复', async () => {
    await page.evaluate(() => {
      const s = window.__linApp.state;
      s.characters.items.push({ id: 'del-char', name: '待删角色', author: '删除测试', version: '', glyph: '删', tone: 'paper', tags: ['测试'], favorite: false, bookIds: ['del-char-book'], hasExtension: false, recent: '刚刚', description: '', personality: '', scenario: '', greetings: ['你好'], replies: ['……'], source: { file: '待删.png', format: '测试', size: '1 KB', hash: 'x', imported: '刚刚', unknown: 0 } });
      s.worldbooks.items.push({ id: 'del-char-book', name: '待删角色绑定书', scope: '角色 · 待删角色', scopeKey: 'character', linkedCharId: 'del-char', updated: '刚刚', entries: [{ id: 'del-char-e1', title: '绑定条目', enabled: false, strategy: '常驻', keywords: [], content: '内容', order: 1, position: '角色定义后', probability: 100 }] });
      s.conversations.push({ id: 'del-char-conv', charId: 'del-char', title: '待删角色会话', preview: '你好', time: '刚刚', pinned: false, messages: [{ id: 'del-char-m1', role: 'assistant', candidates: ['你好'], activeSwipe: 0, included: true, time: '刚刚' }] });
      s.memory.sources.push({ id: 'del-char-mem', name: '待删角色记忆', type: '笔记', scope: '角色 · 待删角色', scopeKey: 'character', charId: 'del-char', status: '已索引', progress: 100, updated: '刚刚' }, { id: 'del-char-chat-src', name: '待删会话记忆', type: '笔记', scope: '会话 · 待删角色会话', scopeKey: 'chat', chatId: 'del-char-conv', status: '已索引', progress: 100, updated: '刚刚' });
      s.memory.chunks.push({ id: 'del-char-mem-c', sourceId: 'del-char-mem', no: 1, indexed: true, content: '角色记忆内容' }, { id: 'del-char-chat-c', sourceId: 'del-char-chat-src', no: 1, indexed: true, content: '会话记忆内容' });
      window.__linApp.runMemorySearch(true);
      window.__linApp.renderApp();
    });
    await clickTab(page, 'library');
    await page.locator('#library-table tbody tr').filter({ hasText: '待删角色' }).click();
    const drawer = page.locator('.character-drawer');
    await drawer.locator('.drawer-tab', { hasText: '编辑' }).click();
    assert.equal(await drawer.locator('[data-action="request-delete"][data-kind="character"]').count(), 1);
    await drawer.locator('.drawer-tab', { hasText: '概览' }).click();
    const del = drawer.locator('[data-action="request-delete"][data-kind="character"]');
    await del.click();
    assert.equal(await page.locator('.character-drawer .delete-confirm').count(), 1);
    assert.match(await page.locator('.character-drawer .delete-confirm').innerText(), /关联的 1 个会话/);
    await page.locator('[data-action="cancel-delete"]').click();
    assert.equal(await page.locator('.character-drawer .delete-confirm').count(), 0);
    assert.equal(await page.evaluate(() => !!window.__linApp.state.characters.items.find((c) => c.id === 'del-char')), true);
    await del.click();
    await page.locator('.character-drawer .delete-confirm p').click(); // clicking copy must not clear pendingDelete
    await page.locator('[data-action="confirm-delete"]').click();
    const removed = await page.evaluate(() => { const s = window.__linApp.state; const b = s.worldbooks.items.find((x) => x.id === 'del-char-book'); return { char: !!s.characters.items.find((c) => c.id === 'del-char'), conv: s.conversations.filter((c) => c.id === 'del-char-conv').length, sources: s.memory.sources.filter((x) => ['del-char-mem', 'del-char-chat-src'].includes(x.id)).length, chunks: s.memory.chunks.filter((x) => ['del-char-mem-c', 'del-char-chat-c'].includes(x.id)).length, book: { linked: b.linkedCharId, scope: b.scope, key: b.scopeKey }, feedback: document.querySelector('.feedback-item')?.innerText || '' }; });
    assert.deepEqual(removed, { char: false, conv: 0, sources: 0, chunks: 0, book: { linked: null, scope: '全局', key: 'global' }, feedback: removed.feedback });
    assert.match(removed.feedback, /已删除角色「待删角色」/);
    await page.locator('.feedback-action').click();
    const restored = await page.evaluate(() => { const s = window.__linApp.state; const b = s.worldbooks.items.find((x) => x.id === 'del-char-book'); return { char: !!s.characters.items.find((c) => c.id === 'del-char'), conv: !!s.conversations.find((c) => c.id === 'del-char-conv'), sources: s.memory.sources.filter((x) => ['del-char-mem', 'del-char-chat-src'].includes(x.id)).length, chunks: s.memory.chunks.filter((x) => ['del-char-mem-c', 'del-char-chat-c'].includes(x.id)).length, book: { linked: b.linkedCharId, scope: b.scope, key: b.scopeKey }, drawer: s.characters.drawerId }; });
    assert.deepEqual(restored, { char: true, conv: true, sources: 2, chunks: 2, book: { linked: 'del-char', scope: '角色 · 待删角色', key: 'character' }, drawer: 'del-char' });
    await page.evaluate(() => {
      const s = window.__linApp.state;
      s.characters.items = s.characters.items.filter((c) => c.id !== 'del-char');
      s.conversations = s.conversations.filter((c) => c.id !== 'del-char-conv');
      s.worldbooks.items = s.worldbooks.items.filter((b) => b.id !== 'del-char-book');
      s.memory.sources = s.memory.sources.filter((x) => !['del-char-mem', 'del-char-chat-src'].includes(x.id));
      s.memory.chunks = s.memory.chunks.filter((x) => !['del-char-mem-c', 'del-char-chat-c'].includes(x.id));
      s.memory.injected = s.memory.injected.filter((id) => s.memory.chunks.some((c) => c.id === id));
      s.characters.drawerId = null;
      window.__linApp.runMemorySearch(true);
      window.__linApp.renderApp();
    });
  });
  await step('世界书与条目删除：确认/取消、解绑角色、撤销恢复', async () => {
    await page.evaluate(() => {
      const s = window.__linApp.state;
      s.characters.items.push({ id: 'del-book-char', name: '书主', author: '测试', version: '', glyph: '书', tone: 'paper', tags: [], favorite: false, bookIds: ['del-book'], hasExtension: false, recent: '刚刚', description: '', personality: '', scenario: '', greetings: ['你好'], replies: ['……'], source: { file: 'x', format: '测试', size: '1 KB', hash: 'x', imported: '刚刚', unknown: 0 } });
      s.worldbooks.items.push({ id: 'del-book', name: '待删世界书', scope: '角色 · 书主', scopeKey: 'character', linkedCharId: 'del-book-char', updated: '刚刚', entries: [{ id: 'del-book-e1', title: '保留条目', enabled: true, strategy: '常驻', keywords: [], content: '保留内容', order: 10, position: '角色定义后', probability: 100 }, { id: 'del-book-e2', title: '待删条目', enabled: true, strategy: '关键词', keywords: ['待删'], content: '待删内容', order: 20, position: '角色定义后', probability: 100 }] });
      s.worldbooks.selectedBookId = 'del-book';
      s.worldbooks.selectedEntryId = null;
      s.worldbooks.query = '';
      s.worldbooks.filter = '全部';
      window.__linApp.renderApp();
    });
    await clickTab(page, 'worldbook');
    await page.locator('#world-table tbody tr').filter({ hasText: '待删条目' }).click();
    const entryDel = page.locator('.world-drawer [data-action="request-delete"][data-kind="world-entry"]');
    await entryDel.click();
    await page.locator('[data-action="cancel-delete"]').click();
    assert.equal(await page.locator('.world-drawer').count(), 1);
    await entryDel.click();
    await page.locator('[data-action="confirm-delete"]').click();
    let entries = await page.evaluate(() => ({ ids: window.__linApp.state.worldbooks.items.find((b) => b.id === 'del-book').entries.map((e) => e.id), drawer: !!document.querySelector('.world-drawer') }));
    assert.deepEqual(entries, { ids: ['del-book-e1'], drawer: false });
    await page.locator('.feedback-action').click();
    entries = await page.evaluate(() => ({ ids: window.__linApp.state.worldbooks.items.find((b) => b.id === 'del-book').entries.map((e) => e.id), drawer: !!document.querySelector('.world-drawer') }));
    assert.deepEqual(entries, { ids: ['del-book-e1', 'del-book-e2'], drawer: true });
    await page.locator('.book-head-actions [data-action="request-delete"][data-kind="book"]').click();
    assert.equal(await page.locator('.entry-pane .delete-confirm').count(), 1);
    await page.locator('[data-action="cancel-delete"]').click();
    await page.locator('.book-head-actions [data-action="request-delete"][data-kind="book"]').click();
    await page.locator('[data-action="confirm-delete"]').click();
    let gone = await page.evaluate(() => { const s = window.__linApp.state; return { book: s.worldbooks.items.some((b) => b.id === 'del-book'), linked: s.characters.items.find((c) => c.id === 'del-book-char') ? s.characters.items.find((c) => c.id === 'del-book-char').bookIds.includes('del-book') : null, feedback: document.querySelector('.feedback-item')?.innerText || '' }; });
    assert.deepEqual(gone, { book: false, linked: false, feedback: gone.feedback });
    assert.match(gone.feedback, /已删除世界书「待删世界书」/);
    await page.locator('.feedback-action').click();
    gone = await page.evaluate(() => { const s = window.__linApp.state; return { book: s.worldbooks.items.some((b) => b.id === 'del-book'), linked: s.characters.items.find((c) => c.id === 'del-book-char').bookIds.includes('del-book') }; });
    assert.deepEqual(gone, { book: true, linked: true });
    await page.evaluate(() => {
      const s = window.__linApp.state;
      s.worldbooks.items = s.worldbooks.items.filter((b) => b.id !== 'del-book');
      s.characters.items = s.characters.items.filter((c) => c.id !== 'del-book-char');
      s.worldbooks.selectedBookId = 'tide';
      s.worldbooks.selectedEntryId = null;
      window.__linApp.renderApp();
    });
  });
  await step('预设与提示词删除：确认/取消、会话回退与撤销', async () => {
    await page.evaluate(() => {
      const s = window.__linApp.state;
      const base = s.presets.items.find((p) => p.id === s.presets.defaultId) || s.presets.items[0];
      const conv = s.conversations.find((c) => c.id === s.activeConvId) || s.conversations[0];
      window.__delPresetBefore = { selected: s.presets.selectedId, defaultId: s.presets.defaultId, convId: conv.id, override: conv.presetId || null };
      s.presets.items.push({ id: 'del-preset', name: '待删预设', mode: base.mode || 'Chat Completion', isDefault: false, saved: '刚刚', dirty: false, params: JSON.parse(JSON.stringify(base.params)), prompts: [{ id: 'del-prompt', name: '待删提示词', role: 'user', enabled: true, position: '相对', triggers: ['正常'], content: '待删提示词内容', depth: null }] });
      conv.presetId = 'del-preset';
      s.presets.selectedId = 'del-preset';
      s.overlay = null;
      window.__linApp.renderApp();
    });
    const presetBefore = await page.evaluate(() => ({ defaultId: window.__delPresetBefore.defaultId }));
    await clickTab(page, 'presets');
    await page.locator('.prompt-row[data-id="del-prompt"]').click();
    await page.locator('.prompt-drawer [data-action="request-delete"][data-kind="prompt"]').click();
    assert.equal(await page.locator('.prompt-drawer .delete-confirm').count(), 1);
    await page.locator('[data-action="confirm-delete"]').click();
    let state = await page.evaluate(() => { const p = window.__linApp.state.presets.items.find((x) => x.id === 'del-preset'); return { prompts: p.prompts.length, dirty: p.dirty, overlay: !!window.__linApp.state.overlay, feedback: document.querySelector('.feedback-item')?.innerText || '' }; });
    assert.deepEqual(state, { prompts: 0, dirty: true, overlay: false, feedback: state.feedback });
    assert.match(state.feedback, /已删除提示词/);
    await page.locator('.feedback-action').click();
    state = await page.evaluate(() => { const p = window.__linApp.state.presets.items.find((x) => x.id === 'del-preset'); return { prompts: p.prompts.map((x) => x.id), dirty: p.dirty }; });
    assert.deepEqual(state, { prompts: ['del-prompt'], dirty: false });
    await page.locator('.presets-view [data-action="request-delete"][data-kind="preset"]').click();
    assert.equal(await page.locator('.prompt-pane .delete-confirm').count(), 1);
    await page.locator('[data-action="cancel-delete"]').click();
    await page.locator('.presets-view [data-action="request-delete"][data-kind="preset"]').click();
    await page.locator('[data-action="confirm-delete"]').click();
    state = await page.evaluate(() => { const s = window.__linApp.state; const conv = s.conversations.find((c) => c.id === window.__delPresetBefore.convId); return { preset: s.presets.items.some((p) => p.id === 'del-preset'), selected: s.presets.selectedId, defaultId: s.presets.defaultId, override: conv.presetId, feedback: document.querySelector('.feedback-item')?.innerText || '' }; });
    assert.equal(state.preset, false);
    assert.notEqual(state.selected, 'del-preset');
    assert.equal(state.defaultId, presetBefore.defaultId);
    assert.equal(state.override, undefined);
    assert.match(state.feedback, /已删除预设「待删预设」/);
    await page.locator('.feedback-action').click();
    state = await page.evaluate(() => { const s = window.__linApp.state; const conv = s.conversations.find((c) => c.id === window.__delPresetBefore.convId); return { preset: s.presets.items.some((p) => p.id === 'del-preset'), selected: s.presets.selectedId, override: conv.presetId }; });
    assert.deepEqual(state, { preset: true, selected: 'del-preset', override: 'del-preset' });
    await page.evaluate(() => {
      const s = window.__linApp.state; const before = window.__delPresetBefore;
      s.presets.items = s.presets.items.filter((p) => p.id !== 'del-preset');
      s.presets.defaultId = before.defaultId;
      s.presets.selectedId = before.selected;
      s.presets.items.forEach((p) => { p.isDefault = p.id === s.presets.defaultId; });
      const conv = s.conversations.find((c) => c.id === before.convId);
      if (conv) { if (before.override) conv.presetId = before.override; else delete conv.presetId; }
      s.overlay = null;
      delete window.__delPresetBefore;
      window.__linApp.renderApp();
    });
  });
  await step('记忆资料删除与导入队列移出：确认、撤销、不误删其他内容', async () => {
    await page.evaluate(() => {
      const s = window.__linApp.state;
      s.memory.sources.push({ id: 'del-src', name: '待删记忆资料', type: '笔记', scope: '全局', scopeKey: 'global', status: '已索引', progress: 100, updated: '刚刚' });
      s.memory.chunks.push({ id: 'del-src-c1', sourceId: 'del-src', no: 1, indexed: true, content: '待删资料正文' });
      s.memory.scope.global = true;
      s.importState.rows.unshift({ id: 'imp-del-row', name: '待移出队列.json', type: '未识别', format: '测试记录', size: '1 KB', status: 'imported', target: '—', selected: false, glyph: '文', tone: 'paper', fields: '—', mapped: 0, unknown: 0, summary: '测试记录' });
      s.importState.query = '';
      s.importState.filter = '全部';
      window.__linApp.runMemorySearch(true);
      window.__linApp.renderApp();
    });
    await clickTab(page, 'memory');
    await page.locator('.source-item').filter({ hasText: '待删记忆资料' }).click();
    const memDel = page.locator('.memory-drawer [data-action="request-delete"][data-kind="memory-source"]');
    await memDel.click();
    await page.locator('[data-action="cancel-delete"]').click();
    await memDel.click();
    await page.locator('[data-action="confirm-delete"]').click();
    let state = await page.evaluate(() => { const s = window.__linApp.state; return { source: !!s.memory.sources.find((x) => x.id === 'del-src'), chunks: s.memory.chunks.filter((c) => c.id === 'del-src-c1').length, drawer: !!s.memory.drawer, feedback: document.querySelector('.feedback-item')?.innerText || '' }; });
    assert.deepEqual(state, { source: false, chunks: 0, drawer: false, feedback: state.feedback });
    assert.match(state.feedback, /已删除记忆资料/);
    await page.locator('.feedback-action').click();
    state = await page.evaluate(() => { const s = window.__linApp.state; return { source: !!s.memory.sources.find((x) => x.id === 'del-src'), chunk: !!s.memory.chunks.find((c) => c.id === 'del-src-c1'), drawer: s.memory.drawer && s.memory.drawer.id }; });
    assert.deepEqual(state, { source: true, chunk: true, drawer: 'del-src' });
    await page.evaluate(() => {
      const s = window.__linApp.state;
      s.memory.sources = s.memory.sources.filter((x) => x.id !== 'del-src');
      s.memory.chunks = s.memory.chunks.filter((x) => x.sourceId !== 'del-src');
      s.memory.drawer = null;
      s.importState.activeId = 'imp-del-row';
      s.importState.drawerOpen = true;
      s.importState.drawerTab = 'overview';
      window.__linApp.runMemorySearch(true);
      window.__linApp.renderApp();
    });
    await clickTab(page, 'import');
    const rowDel = page.locator('.import-drawer [data-action="request-delete"][data-kind="import-row"]');
    await rowDel.click();
    assert.equal(await page.locator('.import-drawer .delete-confirm').count(), 1);
    await page.locator('[data-action="cancel-delete"]').click();
    await rowDel.click();
    await page.locator('[data-action="confirm-delete"]').click();
    state = await page.evaluate(() => { const ui = window.__linApp.state.importState; return { row: ui.rows.some((r) => r.id === 'imp-del-row'), open: ui.drawerOpen, drawer: !!document.querySelector('.import-drawer'), feedback: document.querySelector('.feedback-item')?.innerText || '' }; });
    assert.deepEqual(state, { row: false, open: false, drawer: false, feedback: state.feedback });
    assert.match(state.feedback, /已从导入队列移除/);
    await page.locator('.feedback-action').click();
    assert.deepEqual(await page.evaluate(() => { const ui = window.__linApp.state.importState; return { row: ui.rows.some((r) => r.id === 'imp-del-row'), open: ui.drawerOpen }; }), { row: true, open: true });
    await page.evaluate(() => { const ui = window.__linApp.state.importState; ui.rows = ui.rows.filter((r) => r.id !== 'imp-del-row'); ui.drawerOpen = false; ui.activeId = ui.rows[0]?.id || null; window.__linApp.renderApp(); });
  });
  await step('消息删除与撤销；删除会话同步清理其会话级记忆并可撤销', async () => {
    await clickTab(page, 'chat');
    await page.evaluate(() => {
      const s = window.__linApp.state;
      const conv = s.conversations.find((c) => c.id === s.activeConvId);
      conv.messages.push({ id: 'm-del-test', role: 'assistant', candidates: ['这是一条等待删除的测试消息，用于验证预算变化。'], activeSwipe: 0, included: true, time: '00:01' });
      window.__linApp.renderApp();
    });
    const before = await page.evaluate(() => window.__linApp.buildContext().total);
    const msg = page.locator('.message[data-message-id="m-del-test"]');
    await msg.scrollIntoViewIfNeeded();
    await msg.locator('[data-action="request-delete"][data-kind="message"]').click();
    assert.equal(await msg.locator('.delete-confirm').count(), 1);
    await page.locator('[data-action="cancel-delete"]').click();
    assert.equal(await page.locator('.message[data-message-id="m-del-test"]').count(), 1);
    await msg.locator('[data-action="request-delete"][data-kind="message"]').click();
    await page.locator('[data-action="confirm-delete"]').click();
    let state = await page.evaluate(() => ({ has: window.__linApp.state.conversations.some((c) => c.messages.some((m) => m.id === 'm-del-test')), total: window.__linApp.buildContext().total }));
    assert.equal(state.has, false);
    assert.ok(state.total < before);
    await page.locator('.feedback-action').click();
    state = await page.evaluate(() => ({ has: window.__linApp.state.conversations.some((c) => c.messages.some((m) => m.id === 'm-del-test')), total: window.__linApp.buildContext().total }));
    assert.deepEqual(state, { has: true, total: before });
    await page.evaluate(() => {
      const s = window.__linApp.state;
      s.conversations.push({ id: 'del-conv', charId: 'shen', title: '待删会话记录', preview: '记录', time: '刚刚', pinned: false, messages: [{ id: 'del-conv-m1', role: 'assistant', candidates: ['记录内容'], activeSwipe: 0, included: true, time: '刚刚' }] });
      s.memory.sources.push({ id: 'del-conv-src', name: '待删会话记忆', type: '笔记', scope: '会话 · 待删会话记录', scopeKey: 'chat', chatId: 'del-conv', status: '已索引', progress: 100, updated: '刚刚' });
      s.memory.chunks.push({ id: 'del-conv-c1', sourceId: 'del-conv-src', no: 1, indexed: true, content: '待删会话记忆内容' });
      s.activeConvId = 'del-conv';
      s.view = 'chat';
      window.__linApp.runMemorySearch(true);
      window.__linApp.renderApp();
    });
    await page.locator('.conv-more-btn').click();
    await page.locator('[data-action="request-delete-conversation"]').click();
    assert.match(await page.locator('.conversation-drawer .inline-alert.danger').innerText(), /会话级记忆/);
    await page.locator('[data-action="confirm-delete-conversation"]').click();
    state = await page.evaluate(() => { const s = window.__linApp.state; return { conv: s.conversations.some((c) => c.id === 'del-conv'), source: s.memory.sources.some((x) => x.id === 'del-conv-src'), chunk: s.memory.chunks.some((c) => c.id === 'del-conv-c1') }; });
    assert.deepEqual(state, { conv: false, source: false, chunk: false });
    await page.locator('.feedback-action').click();
    state = await page.evaluate(() => { const s = window.__linApp.state; return { conv: !!s.conversations.find((c) => c.id === 'del-conv'), source: !!s.memory.sources.find((x) => x.id === 'del-conv-src'), chunk: !!s.memory.chunks.find((c) => c.id === 'del-conv-c1'), active: s.activeConvId }; });
    assert.deepEqual(state, { conv: true, source: true, chunk: true, active: 'del-conv' });
    await page.evaluate(() => {
      const s = window.__linApp.state;
      s.conversations = s.conversations.filter((c) => c.id !== 'del-conv');
      s.memory.sources = s.memory.sources.filter((x) => x.id !== 'del-conv-src');
      s.memory.chunks = s.memory.chunks.filter((c) => c.id !== 'del-conv-c1');
      s.activeConvId = s.conversations.find((c) => c.id === 'conv-letter') ? 'conv-letter' : (s.conversations[0]?.id || null);
      s.memory.drawer = null;
      window.__linApp.runMemorySearch(true);
      window.__linApp.renderApp();
    });
  });

  await step('全流程无 console/page 错误或 4xx 资源', async () => {
    assert.deepEqual(logs, []);
  });

  console.log('\n— 1366×768 适配 —');
  const narrow = await browser.newContext({ viewport: { width: 1366, height: 768 }, deviceScaleFactor: 1, locale: 'zh-CN', colorScheme: 'dark' });
  const p1366 = await narrow.newPage();
  const logs1366 = [];
  await attachErrors(p1366, logs1366);
  await openDemo(p1366);
  await step('1366 默认收起检查器，无横向滚动', async () => {
    assert.equal(await p1366.evaluate(() => window.__linApp.state.chat.inspectorOpen), false);
    assert.equal(await p1366.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  });
  await step('1366 七个工作区均无横向溢出', async () => {
    for (const id of ['chat', 'library', 'import', 'worldbook', 'presets', 'memory', 'appearance']) {
      await p1366.locator(`.ws-tab[data-id="${id}"]`).click();
      await p1366.waitForFunction((v) => window.__linApp.state.view === v, id);
      await p1366.waitForTimeout(80);
      assert.equal(await p1366.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `1366 overflow in ${id}`);
    }
    assert.deepEqual(logs1366, []);
  });

  console.log('\n— 手机 390×844（触摸视口）适配 —');
  const mobile = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2, locale: 'zh-CN', colorScheme: 'dark' });
  const m = await mobile.newPage();
  const logsMobile = [];
  await attachErrors(m, logsMobile);
  await openDemo(m);
  await step('手机外壳：顶栏七工作区可见，无横向溢出', async () => {
    assert.equal(await m.locator('.ws-tab').count(), 7);
    assert.equal(await m.locator('.ws-tab[data-id="chat"]').isVisible(), true);
    assert.equal(await m.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    const layout = await m.evaluate(() => { const t = document.querySelector('.topbar').getBoundingClientRect(); const r = document.querySelector('.chat-layout').getBoundingClientRect(); return { topbar: t.height, layout: r.width }; });
    assert.ok(layout.topbar > 60, 'two-row mobile topbar');
    assert.ok(layout.layout <= 390);
  });
  await step('手机会话抽屉：打开、切换会话后自动关闭，可返回原会话', async () => {
    const original = await m.evaluate(() => window.__linApp.state.activeConvId);
    await m.locator('.mobile-conv-toggle').click();
    await m.waitForFunction(() => window.__linApp.state.chat.mobileConvsOpen);
    assert.equal(await m.locator('.conv-sidebar').isVisible(), true);
    await m.locator('.conv-item[data-id="conv-records"]').click();
    await m.waitForFunction(() => window.__linApp.state.activeConvId === 'conv-records' && !window.__linApp.state.chat.mobileConvsOpen);
    await m.locator('.mobile-conv-toggle').click();
    await m.locator(`.conv-item[data-id="${original}"]`).click();
    await m.waitForFunction((id) => window.__linApp.state.activeConvId === id && !window.__linApp.state.chat.mobileConvsOpen, original);
  });
  await step('手机上下文检查器与全屏阅读', async () => {
    assert.equal(await m.evaluate(() => window.__linApp.state.chat.inspectorOpen), false);
    await m.locator('.ctx-button').click();
    await m.waitForFunction(() => window.__linApp.state.chat.inspectorOpen);
    assert.equal(await m.locator('.inspector').isVisible(), true);
    await m.locator('.inspector [data-action="toggle-inspector"]').click();
    await m.waitForFunction(() => !window.__linApp.state.chat.inspectorOpen);
    await m.locator('.thread-head [data-action="toggle-chat-fullscreen"]').click();
    await m.waitForFunction(() => window.__linApp.state.chat.fullscreen);
    assert.equal(await m.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await m.keyboard.press('Escape');
    await m.waitForFunction(() => !window.__linApp.state.chat.fullscreen);
  });
  await step('手机七个工作区与设置抽屉无横向溢出', async () => {
    for (const id of ['library', 'import', 'worldbook', 'presets', 'memory', 'appearance', 'chat']) {
      await m.locator(`.ws-tab[data-id="${id}"]`).click();
      await m.waitForFunction((v) => window.__linApp.state.view === v, id);
      await m.waitForTimeout(100);
      assert.equal(await m.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `mobile overflow in ${id}`);
    }
    await m.locator('.topbar [data-action="open-settings"]').click();
    assert.equal(await m.locator('.settings-drawer').isVisible(), true);
    await m.keyboard.press('Escape');
    assert.deepEqual(logsMobile, []);
  });
} finally {
  if (browser) await browser.close().catch(() => {});
  if (staticServer) staticServer.kill();
}

console.log(`\n${passed} 项通过，${failures.length} 项失败`);
if (failures.length) {
  console.error('失败：\n' + failures.join('\n'));
  process.exit(1);
}
