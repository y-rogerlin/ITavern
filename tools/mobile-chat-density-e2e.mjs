#!/usr/bin/env node
/** Phone chat density (<600px) on real Edge: one-row compact header with overflow menu, single scrollable reply-chip row, composer-safe toast, and unchanged desktop controls. */
import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import net from 'node:net'; import http from 'node:http';
import { spawn } from 'node:child_process'; import { fileURLToPath } from 'node:url'; import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EDGE = [process.env.BROWSER_PATH, 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].filter(Boolean).find((p) => fs.existsSync(p));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'itavern-mobile-density-'));
const shots = path.join(ROOT, 'screenshots'); fs.mkdirSync(shots, { recursive: true });
const LONG_NAME = '在漫长雨夜里仍守候旧港钟声与沉默潮汐的图书管理员以及那封始终没有寄出的长信';
const LONG_TITLE = '长标题会话：在漫长雨夜里反复重读那封始终没有寄出的信以及旧港钟声与沉默的潮汐';
const LONG_OPTIONS = ['先听听窗外这场似乎永远不会停的雨声再决定要不要开口', '问她铜灯上刻着的那个早已模糊的名字', '把门掩好再靠近些别让夜风灌进来', '笑着递过手中的伞'];
const failures = []; const pageErrors = []; let total = 0; let backend; let upstream; let browser; let base = ''; let log = ''; let optionsCalls = 0;

async function step(name, fn) {
  total += 1;
  try { await fn(); console.log('  ✓ ' + name); }
  catch (err) { failures.push(name + ': ' + err.message); console.log('  ✗ ' + name + '\n    ' + String(err.stack || err).split('\n').slice(0, 8).join('\n    ')); }
}
async function waitUntil(fn, timeout = 12000, interval = 70, label = 'condition') {
  const end = Date.now() + timeout; let last;
  while (Date.now() < end) { try { last = await fn(); if (last) return last; } catch (e) { last = e; } await sleep(interval); }
  throw new Error(`Timeout waiting for ${label}: ${last?.message || last}`);
}
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); s.on('error', rej); });
async function api(p, o = {}) { const r = await fetch(base + p, { ...o, headers: { 'Content-Type': 'application/json', ...(o.headers || {}) } }); const text = await r.text(); if (!r.ok) throw new Error(p + ' ' + r.status + ' ' + text.slice(0, 300)); return JSON.parse(text || '{}'); }

const rectOf = (r) => ({ left: +r.left.toFixed(2), top: +r.top.toFixed(2), right: +r.right.toFixed(2), bottom: +r.bottom.toFixed(2), width: +r.width.toFixed(2), height: +r.height.toFixed(2) });

async function headerProbe(page) {
  return page.evaluate(() => {
    const rr = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); return { left: +r.left.toFixed(2), top: +r.top.toFixed(2), right: +r.right.toFixed(2), bottom: +r.bottom.toFixed(2), width: +r.width.toFixed(2), height: +r.height.toFixed(2) }; };
    const head = document.querySelector('.v-thread-head'); const actions = document.querySelector('.v-thread-actions'); const title = document.querySelector('.thread-title-text'); const ts = getComputedStyle(title); const range = document.createRange(); range.selectNodeContents(title);
    const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
    return {
      viewport: { width: innerWidth, height: innerHeight }, docW: document.documentElement.scrollWidth, bodyW: document.body.scrollWidth,
      head: rr(head), headWrap: getComputedStyle(head).flexWrap, actions: rr(actions), actionsWrap: getComputedStyle(actions).flexWrap,
      titleGroup: rr(document.querySelector('.v-thread-title-group')), title: { rect: rr(title), clientW: title.clientWidth, textW: +range.getBoundingClientRect().width.toFixed(2), fontSize: ts.fontSize, overflow: ts.overflowX, textOverflow: ts.textOverflow, whiteSpace: ts.whiteSpace, text: title.textContent },
      buttons: [...head.querySelectorAll('button')].filter(visible).map((el) => ({ label: (el.getAttribute('aria-label') || el.textContent || '').trim(), rect: rr(el), fontSize: getComputedStyle(el).fontSize })),
      controls: [...head.querySelectorAll('button, select')].filter(visible).map((el) => ({ tag: el.tagName, label: (el.getAttribute('aria-label') || el.textContent || '').trim(), rect: rr(el) })),
      more: rr(document.querySelector('[data-testid="chat-more-actions"]')), moreDisplay: getComputedStyle(document.querySelector('[data-testid="chat-more-actions"]')).display,
      preset: { rect: rr(document.querySelector('[data-chat-config-select]')), value: document.querySelector('[data-chat-config-select]')?.value || '', disabled: !!document.querySelector('[data-chat-config-select]')?.disabled, text: document.querySelector('[data-chat-config-select]')?.selectedOptions?.[0]?.textContent || '' },
      actionItemsDisplay: getComputedStyle(document.querySelector('.v-thread-action-items')).display,
      messages: rr(document.querySelector('.v-messages-scroller')), composer: rr(document.querySelector('.v-composer')),
    };
  });
}
async function replyProbe(page) {
  return page.evaluate(() => {
    const rr = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); return { left: +r.left.toFixed(2), top: +r.top.toFixed(2), right: +r.right.toFixed(2), bottom: +r.bottom.toFixed(2), width: +r.width.toFixed(2), height: +r.height.toFixed(2) }; };
    const box = document.querySelector('[data-testid="reply-options"]'); if (!box) return null;
    const list = box.querySelector('.v-reply-options-list'); const bs = getComputedStyle(box); const ls = list ? getComputedStyle(list) : null;
    const label = box.querySelector('.v-reply-options-label');
    return {
      box: rr(box), display: bs.display, flexWrap: bs.flexWrap, minHeight: bs.minHeight, height: bs.height,
      list: list ? { ...rr(list), display: ls.display, gridTemplateColumns: ls.gridTemplateColumns, flexWrap: ls.flexWrap, overflowX: ls.overflowX, overflowY: ls.overflowY, scrollW: list.scrollWidth, clientW: list.clientWidth, scrollLeft: list.scrollLeft, gap: ls.gap } : null,
      pills: [...box.querySelectorAll('.v-reply-option')].map((el) => { const s = getComputedStyle(el); return { text: el.textContent, title: el.title, rect: rr(el), display: s.display, height: s.height, minHeight: s.minHeight, maxWidth: s.maxWidth, overflow: s.overflowX, textOverflow: s.textOverflow, whiteSpace: s.whiteSpace, fontSize: s.fontSize, padding: s.padding, scrollW: el.scrollWidth, clientW: el.clientWidth }; }),
      icons: [...box.querySelectorAll('.v-reply-options-icon')].map((el) => ({ testid: el.dataset.testid, rect: rr(el), width: getComputedStyle(el).width, height: getComputedStyle(el).height })),
      label: label ? { rect: rr(label), display: getComputedStyle(label).display } : null,
      inner: rr(document.querySelector('.v-composer-inner')), composer: rr(document.querySelector('.v-composer')), input: rr(document.querySelector('#composer-input')), messages: rr(document.querySelector('.v-messages-scroller')),
      docW: document.documentElement.scrollWidth, bodyW: document.body.scrollWidth, iw: innerWidth, ih: innerHeight,
    };
  });
}
async function openMenu(page) {
  const trigger = page.locator('[data-testid="chat-more-actions"]');
  if ((await trigger.getAttribute('aria-expanded')) !== 'true') await trigger.tap();
  await page.waitForFunction(() => document.querySelector('[data-testid="chat-more-actions"]')?.getAttribute('aria-expanded') === 'true');
  await sleep(120);
  return page.evaluate(() => {
    const rr = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); return { left: +r.left.toFixed(2), top: +r.top.toFixed(2), right: +r.right.toFixed(2), bottom: +r.bottom.toFixed(2), width: +r.width.toFixed(2), height: +r.height.toFixed(2) }; };
    const panel = document.querySelector('#thread-actions-panel'); const ps = getComputedStyle(panel);
    return { head: rr(document.querySelector('.v-thread-head')), panel: { ...rr(panel), display: ps.display, flexDirection: ps.flexDirection, position: ps.position }, items: [...panel.children].filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; }).map((el) => ({ tag: el.tagName, label: (el.getAttribute('aria-label') || el.textContent || '').trim().replace(/\s+/g, ' '), rect: rr(el), display: getComputedStyle(el).display, fontSize: getComputedStyle(el).fontSize })), docW: document.documentElement.scrollWidth, iw: innerWidth, ih: innerHeight };
  });
}

async function main() {
  if (!EDGE) throw new Error('No Edge executable');
  upstream = http.createServer((req, res) => {
    const chunks = []; req.on('data', (c) => chunks.push(c)); req.on('end', () => {
      if (req.method === 'POST' && req.url.endsWith('/chat/completions')) {
        optionsCalls += 1;
        const body = JSON.stringify({ choices: [{ message: { content: JSON.stringify({ options: LONG_OPTIONS }) } }], usage: { prompt_tokens: 40, completion_tokens: 25, total_tokens: 65 } });
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }); res.end(body); return;
      }
      res.writeHead(404); res.end('{}');
    });
  });
  const uport = await new Promise((r) => upstream.listen(0, '127.0.0.1', () => r(upstream.address().port)));
  const port = await freePort(); base = `http://127.0.0.1:${port}`;
  backend = spawn(process.env.PYTHON || 'python', ['-m', 'backend.main', '--host', '127.0.0.1', '--port', String(port), '--data-dir', path.join(tempDir, 'data'), '--site-dir', path.join(ROOT, 'dist')], { cwd: ROOT, env: { ...process.env, LIN_TAVERN_AUTH_REQUIRED: '0', LIN_TAVERN_CHAT_MEDIA_WORKER: '0', LIN_TAVERN_STAGE_MAINTENANCE: '0', PYTHONIOENCODING: 'utf-8' }, stdio: ['ignore', 'pipe', 'pipe'] });
  backend.stdout.on('data', (d) => { log += d; }); backend.stderr.on('data', (d) => { log += d; });
  await waitUntil(async () => { try { return (await fetch(base + '/api/health')).ok; } catch { return false; } }, 18000, 100, 'backend health');
  await api('/api/settings', { method: 'PATCH', body: JSON.stringify({ settings: { jsonRender: true, htmlRender: true, replyOptions: true, msgSize: 17 } }) });
  const provider = await api('/api/providers', { method: 'POST', body: JSON.stringify({ name: '移动密度测试模型', template: 'openai-compatible', kind: 'chat', baseUrl: `http://127.0.0.1:${uport}/v1`, apiKey: 'sk-density-secret', model: 'mock-density', timeout: 20, proxy: '', defaults: { stream: true }, extraParams: {}, extraHeaders: {} }) });
  const preset = await api('/api/presets', { method: 'POST', body: JSON.stringify({ name: '密度预设', kind: 'chat', params: { temperature: 0.65, max_tokens: 300 }, extraParams: {}, extraHeaders: {}, prompts: [] }) });
  const config = await api('/api/configs', { method: 'POST', body: JSON.stringify({ name: '密度对话配置', modelId: provider.id, presetId: preset.id }) });
  await api(`/api/configs/${config.id}/activate`, { method: 'POST', body: JSON.stringify({ connected: true }) });
  const char = await api('/api/characters', { method: 'POST', body: JSON.stringify({ id: 'density-role', name: LONG_NAME, description: '雨夜的旧友。', firstMes: '来啦。', bookIds: [], tags: [] }) });
  const s = await api('/api/sessions', { method: 'POST', body: JSON.stringify({ charId: char.id, title: LONG_TITLE, configId: config.id }) });
  await api(`/api/sessions/${s.id}/messages`, { method: 'POST', body: JSON.stringify({ id: 'density-a1', sequence: 1, role: 'assistant', candidates: ['雨声落在旧港的铜灯与未寄出的信封上，久久没有停。她转过身来，看着你，没有说话。'], activeSwipe: 0 }) });
  browser = await chromium.launch({ headless: true, executablePath: EDGE, args: ['--disable-background-networking'] });
  const mobile = { isMobile: true, hasTouch: true, deviceScaleFactor: 2, userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36' };
  const phoneCtx = await browser.newContext({ viewport: { width: 360, height: 800 }, screen: { width: 360, height: 800 }, ...mobile });
  const page = await phoneCtx.newPage(); page.setDefaultTimeout(15000); page.on('pageerror', (e) => pageErrors.push('phone: ' + String(e)));
  const boot = async () => { await page.waitForFunction(() => window.__itavern?.app?.loaded === true, null, { timeout: 18000 }); await page.waitForSelector('.v-chat-layout:not(.is-fullscreen) #composer-input'); await page.waitForSelector('[data-testid="reply-option-3"]', { timeout: 10000 }); await sleep(280); };
  await page.goto(base, { waitUntil: 'domcontentloaded' }); await boot();

  await step('360×800 header: single 53px-class row, truncated primary title, only 会话/全屏/更多 visible at ≥44px, no page overflow', async () => {
    const h = await headerProbe(page);
    assert.deepEqual(h.viewport, { width: 360, height: 800 }); assert.ok(h.docW <= 360 && h.bodyW <= 360, `no horizontal page overflow: doc=${h.docW} body=${h.bodyW}`);
    assert.ok(h.head.height <= 64 && h.head.height >= 44, `header bounded to one compact row: ${JSON.stringify(h.head)}`); assert.equal(h.headWrap, 'nowrap'); assert.equal(h.actionsWrap, 'nowrap');
    assert.deepEqual(h.buttons.map((b) => b.label), ['会话', '更多操作'], 'only drawer and folded left overflow trigger render inline on phone');
    assert.equal(h.controls.length, 2, 'only drawer and left fold trigger remain inline; secondary controls are folded away'); assert.equal(h.moreDisplay, 'flex');
    const center = h.head.top + h.head.height / 2;
    for (const b of h.buttons) { const r = b.rect; assert.ok(r.left >= -0.5 && r.right <= 360.5 && r.top >= h.head.top - 0.5 && r.bottom <= h.head.bottom + 0.5, `header button inside header/viewport: ${b.label} ${JSON.stringify(r)}`); assert.ok(r.width >= 44 && r.height >= 44, `header button target ≥44px: ${b.label} ${JSON.stringify(r)}`); assert.ok(Math.abs((r.top + r.height / 2) - center) <= 1.5, `header button shares one visual row: ${b.label}`); }
    assert.ok(h.title.rect.width >= 150, `primary title keeps meaningful width: ${JSON.stringify(h.title.rect)}`); assert.equal(h.title.overflow, 'hidden'); assert.equal(h.title.textOverflow, 'ellipsis'); assert.equal(h.title.whiteSpace, 'nowrap'); assert.ok(h.title.textW > h.title.clientW + 1, `long primary title really ellipsized: ${h.title.textW} > ${h.title.clientW}`); assert.ok(parseFloat(h.title.fontSize) >= 13, `title font readable: ${h.title.fontSize}`);
    assert.ok(h.actions.right <= h.title.rect.left + 0.5 && h.title.rect.right <= h.head.right + 0.5, 'left folded menu never collides with title'); assert.ok(h.actions.left <= h.head.left + 56 && h.actions.left < h.title.rect.left, 'overflow menu sits with drawer control at the top-left');
    assert.equal(h.preset.rect.width, 0, 'inline model select hidden from the compact row'); assert.equal(h.preset.rect.height, 0);
    assert.ok(h.messages.height >= 300, `visible message area preserved with suggestions open: ${h.messages.height}`); assert.ok(h.composer.top >= h.messages.bottom - 0.5 && h.composer.bottom <= 800.5, 'composer stays inside viewport');
    const overflow = await page.evaluate(() => [...document.querySelectorAll('.v-thread-head button, .v-thread-head select, .v-composer button, .v-composer select')].filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && !el.closest('.v-reply-options-list') && (r.left < -0.5 || r.right > innerWidth + 0.5); }).map((el) => ({ cls: el.className?.toString?.().slice(0, 48), r: el.getBoundingClientRect().right })));
    assert.deepEqual(overflow, [], 'header/composer controls stay inside the viewport; reply pills may overflow only inside their scroller');
    await page.screenshot({ path: path.join(shots, 'mobile-chat-density-360x800.png') });
    console.log(`      header=${h.head.height}px title=${h.title.rect.width}px (${h.title.textW}px text) messages=${h.messages.height}px docW=${h.docW}`);
  });

  await step('360×800 overflow menu: all secondary controls reachable at 44px, Escape/outside close, context/backstage/session settings/fullscreen really work', async () => {
    const trigger = page.locator('[data-testid="chat-more-actions"]');
    assert.equal(await trigger.getAttribute('aria-expanded'), 'false'); assert.equal(await trigger.getAttribute('aria-controls'), 'thread-actions-panel');
    const menu = await openMenu(page);
    assert.ok(menu.panel.position === 'absolute' && menu.panel.flexDirection === 'column' && menu.panel.display === 'flex', 'menu is a vertical popover');
    assert.ok(menu.panel.left >= -0.5 && menu.panel.right <= 360.5 && menu.panel.top >= menu.head.bottom - 0.5 && menu.panel.bottom <= 800.5, `menu fully inside viewport below header: ${JSON.stringify(menu.panel)}`);
    assert.deepEqual(menu.items.map((x) => x.label), ['本会话模型来源', '上下文', '后台', '全屏', '会话设置'], 'model source + every secondary action present in the menu');
    for (const item of menu.items) { assert.ok(item.rect.height >= 44 && item.rect.width >= 190, `menu row is a comfortable target: ${item.label} ${JSON.stringify(item.rect)}`); assert.ok(item.rect.left >= menu.panel.left - 0.5 && item.rect.right <= menu.panel.right + 0.5 && item.rect.top >= menu.panel.top - 0.5 && item.rect.bottom <= menu.panel.bottom + 0.5, `menu row stays inside panel: ${item.label}`); }
    for (let i = 1; i < menu.items.length; i += 1) assert.ok(menu.items[i].rect.top >= menu.items[i - 1].rect.bottom + 2, `menu rows never overlap: ${menu.items[i].label}`);
    const select = page.locator('[data-chat-config-select]'); assert.equal(await select.isVisible(), true); assert.equal(await select.isEnabled(), true); assert.equal(await select.inputValue(), 'config:' + config.id); assert.ok((await select.locator('option:checked').innerText()).includes('密度对话配置'), 'model source selector is visible, enabled and shows active config');
    assert.equal(menu.docW, 360, 'open menu adds no horizontal page overflow');
    await page.screenshot({ path: path.join(shots, 'mobile-chat-density-360x800-menu.png') });
    // Escape closes the menu and restores trigger focus without leaving fullscreen or opening anything else.
    await page.keyboard.press('Escape'); await waitUntil(async () => (await trigger.getAttribute('aria-expanded')) === 'false', 2500, 50, 'Escape closes menu'); assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-testid')), 'chat-more-actions', 'focus returns to overflow trigger'); assert.equal(await page.evaluate(() => window.__itavern.chat.fullscreen), false);
    // Outside tap closes the menu.
    await openMenu(page); await page.locator('.v-messages-scroller').tap({ position: { x: 14, y: 14 } }); await waitUntil(async () => (await trigger.getAttribute('aria-expanded')) === 'false', 2500, 50, 'outside tap closes menu');
    // 上下文 toggles the real inspector, and choosing it closes the menu.
    await openMenu(page); await page.locator('#thread-actions-panel > button', { hasText: '上下文' }).tap(); await page.waitForFunction(() => window.__itavern.chat.inspectorOpen === true); await page.waitForSelector('.v-inspector'); assert.equal(await trigger.getAttribute('aria-expanded'), 'false', 'choosing 上下文 closes menu'); assert.equal(await page.locator('.v-inspector').isVisible(), true); await page.evaluate(() => { window.__itavern.chat.inspectorOpen = false; }); await page.waitForSelector('.v-inspector', { state: 'detached' });
    // 后台 toggles the real backstage, and choosing it closes the menu.
    await openMenu(page); await page.locator('#thread-actions-panel [data-testid="chat-backstage-toggle"]').tap(); await page.waitForFunction(() => window.__itavern.chat.backstageOpen === true); await page.waitForSelector('[data-testid="chat-backstage"]', { state: 'visible' }); assert.equal(await trigger.getAttribute('aria-expanded'), 'false', 'choosing 后台 closes menu'); await page.locator('[data-action="chat-backstage-close"]').tap(); await page.waitForFunction(() => window.__itavern.chat.backstageOpen === false); await page.waitForSelector('[data-testid="chat-backstage"]', { state: 'detached' });
    // 会话设置 opens the real session-settings drawer, and choosing it closes the menu.
    await openMenu(page); await page.locator('#conv-settings-btn').tap(); await page.waitForSelector('.v-session-drawer', { state: 'visible' }); assert.equal(await trigger.getAttribute('aria-expanded'), 'false', 'choosing 会话设置 closes menu'); assert.equal(await page.evaluate(() => window.__itavern.chat.mobileConvsOpen), false); await page.locator('.v-session-drawer button[aria-label="关闭会话设置"]').tap(); await page.waitForSelector('.v-session-drawer', { state: 'detached' });
    // Fullscreen remains one direct tap; the compact header stays one row in immersive mode and the fullscreen menu still reaches its own actions.
    if ((await trigger.getAttribute('aria-expanded')) !== 'false') { await page.keyboard.press('Escape'); await waitUntil(async () => (await trigger.getAttribute('aria-expanded')) === 'false'); }
    await openMenu(page); await page.locator('[data-testid="chat-fullscreen-toggle"]').tap(); await page.waitForFunction(() => window.__itavern.chat.fullscreen === true); await page.waitForSelector('.v-chat-layout.is-fullscreen #composer-input'); await sleep(220);
    const fsHead = await headerProbe(page); assert.ok(fsHead.head.height <= 64 && fsHead.headWrap === 'nowrap', `fullscreen phone header stays one compact row: ${JSON.stringify(fsHead.head)}`); assert.deepEqual(fsHead.buttons.map((b) => b.label), ['会话', '更多操作']); for (const b of fsHead.buttons) { assert.ok(b.rect.width >= 44 && b.rect.height >= 44, `fullscreen header target ≥44: ${b.label} ${JSON.stringify(b.rect)}`); assert.ok(Math.abs((b.rect.top + b.rect.height / 2) - (fsHead.head.top + fsHead.head.height / 2)) <= 1.5, `fullscreen header button on one row: ${b.label}`); }
    const fsMenu = await openMenu(page); assert.deepEqual(fsMenu.items.map((x) => x.label), ['本会话模型来源', '后台', '退出全屏'], 'immersive menu keeps model/backstage/exit and hides secondary-only controls as before'); assert.ok(fsMenu.panel.bottom <= 800.5 && fsMenu.panel.left >= -0.5 && fsMenu.panel.right <= 360.5, 'fullscreen menu inside viewport'); await page.keyboard.press('Escape'); await waitUntil(async () => (await trigger.getAttribute('aria-expanded')) === 'false');
    await openMenu(page); await page.locator('.v-chat-layout.is-fullscreen [data-testid="chat-fullscreen-toggle"]').tap(); await page.waitForFunction(() => window.__itavern.chat.fullscreen === false); await page.waitForSelector('.v-chat-layout:not(.is-fullscreen) #composer-input'); await waitUntil(async () => page.evaluate(() => getComputedStyle(document.querySelector('.topbar')).display !== 'none'), 3000, 70, 'topbar restored'); await sleep(160); assert.ok((await headerProbe(page)).head.height <= 64, 'windowed header compact again after exiting fullscreen');
  });

  let phoneReplyMetrics;
  await step('360×800 reply options: one 45px horizontal chip row, no grid/wrap, long labels ellipsize, last chip reachable and only fills composer', async () => {
    const r = await replyProbe(page); phoneReplyMetrics = r; assert.ok(r, 'reply options rendered'); assert.ok(r.box.height <= 70 && r.box.height >= 40, `reply region bounded to a compact row: ${r.box.height}px`); assert.equal(r.display, 'flex'); assert.equal(r.flexWrap, 'nowrap'); assert.ok(parseFloat(r.minHeight) <= 28, `no late min-height inflation: ${r.minHeight}`);
    assert.equal(r.list.display, 'flex', 'list is flex, never a two-column grid'); assert.equal(r.list.flexWrap, 'nowrap'); assert.ok(['auto', 'scroll'].includes(r.list.overflowX)); assert.equal(r.list.overflowY, 'hidden'); assert.ok(r.list.scrollW > r.list.clientW + 1, `suggestions overflow only inside their horizontal scroller: ${r.list.scrollW} > ${r.list.clientW}`); assert.ok(r.list.height <= 70, `list height bounded: ${r.list.height}px`); assert.ok(r.list.right <= r.icons[0].rect.left + 0.5, 'scrolling chips end before the always-visible refresh/dismiss controls');
    assert.equal(r.pills.length, 4); assert.deepEqual(r.pills.map((p) => p.text), LONG_OPTIONS); const firstTop = r.pills[0].rect.top;
    for (const p of r.pills) { assert.ok(p.rect.top >= firstTop - 0.5 && p.rect.top <= firstTop + 0.5, `all suggestions share one row: ${p.text} top=${p.rect.top}`); assert.ok(p.rect.height >= 40 && p.rect.height <= 44, `chip height compact 40–44px: ${p.rect.height}`); assert.ok(p.rect.width <= 217, `chip width capped so neighbours peek in: ${p.rect.width}`); assert.equal(p.display, 'block'); assert.equal(p.overflow, 'hidden'); assert.equal(p.textOverflow, 'ellipsis'); assert.equal(p.whiteSpace, 'nowrap'); assert.ok(p.title === p.text); }
    assert.ok(r.pills[0].scrollW > r.pills[0].clientW + 1, `longest suggestion actually truncates inside its chip: ${r.pills[0].scrollW} > ${r.pills[0].clientW}`); assert.ok(r.pills[0].rect.width >= 214 && r.pills[0].rect.width <= 217 && r.pills[0].clientW <= 216, `longest chip is capped at ~216px including border: rect=${r.pills[0].rect.width} client=${r.pills[0].clientW}`); assert.equal(r.pills[0].fontSize, '12px');
    assert.deepEqual(r.icons.map((i) => i.testid), ['reply-options-refresh', 'reply-options-dismiss']); for (const icon of r.icons) { assert.ok(icon.rect.width >= 44 && icon.rect.height >= 44, `reply control target ≥44px: ${JSON.stringify(icon.rect)}`); assert.ok(icon.rect.right <= 360.5 && icon.rect.left >= 0, `reply control inside viewport: ${JSON.stringify(icon.rect)}`); assert.ok(Math.abs(icon.rect.top + icon.rect.height / 2 - (r.pills[0].rect.top + r.pills[0].rect.height / 2)) <= 1.5, 'reply controls align with the chip row'); }
    assert.ok(r.box.bottom <= r.inner.top + 0.5, 'reply row sits directly above the input box'); assert.ok(r.composer.bottom <= 800.5 && r.inner.bottom <= r.composer.bottom + 0.5, 'composer remains fully inside viewport'); assert.ok(r.messages.height >= 300, `message area still has room: ${r.messages.height}px`); assert.ok(r.docW <= 360 && r.bodyW <= 360, `reply scroller creates no page overflow: doc=${r.docW} body=${r.bodyW}`);
    // The last suggestion is out of view initially and reachable by horizontal scrolling; tapping it fills the draft without sending or changing history.
    const beforeScroll = await page.evaluate(() => { const list = document.querySelector('.v-reply-options-list'); const last = document.querySelector('[data-testid="reply-option-3"]').getBoundingClientRect(); return { scrollLeft: list.scrollLeft, lastRight: last.right, listRight: list.getBoundingClientRect().right }; }); assert.equal(beforeScroll.scrollLeft, 0); assert.ok(beforeScroll.lastRight > beforeScroll.listRight + 20, 'last suggestion starts beyond the visible scroller edge');
    await page.locator('.v-reply-options-list').evaluate((el) => { el.scrollLeft = el.scrollWidth; }); await sleep(160);
    const afterScroll = await page.evaluate(() => { const list = document.querySelector('.v-reply-options-list'); const lr = list.getBoundingClientRect(); const last = document.querySelector('[data-testid="reply-option-3"]').getBoundingClientRect(); return { scrollLeft: list.scrollLeft, max: list.scrollWidth - list.clientWidth, last: { left: last.left, right: last.right, top: last.top, bottom: last.bottom }, list: { left: lr.left, right: lr.right, top: lr.top, bottom: lr.bottom } }; }); assert.ok(afterScroll.scrollLeft > 0 && Math.abs(afterScroll.scrollLeft - afterScroll.max) <= 1, 'chip strip scrolls to the end'); assert.ok(afterScroll.last.left >= afterScroll.list.left - 0.5 && afterScroll.last.right <= afterScroll.list.right + 0.5, `last suggestion fully visible after horizontal scroll: ${JSON.stringify(afterScroll)}`); assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 360, 'scrolled strip never widens the page');
    const messagesBefore = await page.locator('.v-messages-scroller .v-message').count(); assert.equal(messagesBefore, 1);
    await page.locator('[data-testid="reply-option-3"]').tap(); await page.waitForFunction((expected) => window.__itavern.chat.composer === expected && document.activeElement?.id === 'composer-input', LONG_OPTIONS[3]); assert.equal(await page.locator('#composer-input').inputValue(), LONG_OPTIONS[3], 'choosing fills the exact suggestion text'); await page.waitForSelector('[data-testid="reply-options"]', { state: 'detached' }); assert.equal(await page.locator('.v-messages-scroller .v-message').count(), messagesBefore, 'choosing never sends or changes history'); assert.equal(await page.evaluate(() => window.__itavern.chat.isStreaming), false);
    console.log(`      replyBar=${r.box.height}px list=${r.list.clientW}px/${r.list.scrollW}px chips=${r.pills.map((p) => Math.round(p.rect.width)).join(',')}px icons=${r.icons.map((i) => Math.round(i.rect.width)).join(',')}px messages=${r.messages.height}px`);
  });

  await step('360×800 toast: action toast stays inside viewport, sits above measured composer/reply area and never covers it', async () => {
    await page.fill('#composer-input', ''); await page.reload({ waitUntil: 'domcontentloaded' }); await boot(); await sleep(200);
    const toast = await page.evaluate(() => { const app = document.querySelector('#app').__vue_app__; app.config.globalProperties.$pinia._s.get('toast').notify('这是一条带操作按钮的测试提示文本，用来确认不会遮挡输入区。', { actionLabel: '撤销', action: () => {}, ms: 60000 }); return true; });
    assert.equal(toast, true); await page.waitForSelector('.v-toast', { state: 'visible' }); await sleep(180);
    const t = await page.evaluate(() => { const rr = (el) => { const r = el.getBoundingClientRect(); return { left: +r.left.toFixed(2), top: +r.top.toFixed(2), right: +r.right.toFixed(2), bottom: +r.bottom.toFixed(2), width: +r.width.toFixed(2), height: +r.height.toFixed(2) }; }; return { toast: rr(document.querySelector('.v-toast')), composer: rr(document.querySelector('.v-composer')), reply: rr(document.querySelector('[data-testid="reply-options"]')), inner: rr(document.querySelector('.v-composer-inner')), input: rr(document.querySelector('#composer-input')), docW: document.documentElement.scrollWidth, iw: innerWidth, ih: innerHeight, composerVar: getComputedStyle(document.documentElement).getPropertyValue('--v-composer-height').trim(), toastText: document.querySelector('.v-toast-text')?.textContent || '' }; });
    assert.ok(t.toastText.includes('不会遮挡输入区')); assert.equal(t.docW, 360); assert.ok(t.toast.left >= -0.5 && t.toast.right <= 360.5 && t.toast.top >= -0.5 && t.toast.bottom <= 800.5, `toast inside viewport: ${JSON.stringify(t.toast)}`); assert.ok(t.toast.width >= 300, `toast uses readable line length instead of 180px column: ${t.toast.width}`); assert.ok(t.toast.height <= 84, `toast stays compact: ${t.toast.height}`); assert.ok(t.toast.bottom <= t.composer.top + 0.5, `toast bottom ${t.toast.bottom} sits above composer top ${t.composer.top}`); assert.ok(t.toast.bottom <= t.reply.top + 0.5 && t.toast.bottom <= t.inner.top + 0.5 && t.toast.bottom <= t.input.top + 0.5, 'toast clears reply options, inner box and textarea'); assert.ok(Math.abs(parseFloat(t.composerVar) - t.composer.height) <= 1, `measured composer height variable ${t.composerVar} tracks real composer ${t.composer.height}`);
    await page.screenshot({ path: path.join(shots, 'mobile-chat-density-360x800-toast.png') });
    await page.evaluate(() => { document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('toast').clear(); }); await page.waitForSelector('.v-toast', { state: 'detached' });
    console.log(`      toast=${t.toast.width}x${t.toast.height} bottom=${t.toast.bottom} composerTop=${t.composer.top} gap=${+(t.composer.top - t.toast.bottom).toFixed(1)} composer=${t.composer.height} var=${t.composerVar}`);
  });

  await step('360×800 reply controls: 换一批 regenerates one upstream call and keeps the bounded row; 收起 removes it; composer still fits', async () => {
    await page.waitForSelector('[data-testid="reply-option-3"]'); await sleep(220); const before = optionsCalls; const beforeShape = await replyProbe(page); assert.ok(beforeShape.box.height <= 70, 'reloaded suggestions stay a compact row');
    await page.locator('[data-testid="reply-options-refresh"]').tap(); await waitUntil(() => optionsCalls > before, 8000, 80, 'refresh forces a new options generation'); await page.waitForFunction(() => document.querySelectorAll('.v-reply-option').length === 4 && !document.querySelector('.v-reply-options-status')); await sleep(220); assert.equal(optionsCalls, before + 1, 'one refresh -> one options call'); const refreshed = await replyProbe(page); assert.ok(refreshed.box.height <= 70, `refreshed row still bounded: ${refreshed.box.height}px`); assert.deepEqual(refreshed.pills.map((p) => p.text), LONG_OPTIONS); assert.equal(refreshed.list.flexWrap, 'nowrap'); assert.ok(refreshed.list.scrollW > refreshed.list.clientW + 1);
    await page.locator('[data-testid="reply-options-dismiss"]').tap(); await page.waitForSelector('[data-testid="reply-options"]', { state: 'detached' }); const after = await page.evaluate(() => { const rr = (s) => { const r = document.querySelector(s)?.getBoundingClientRect(); return r ? { left: r.left, right: r.right, top: r.top, bottom: r.bottom, height: r.height } : null; }; return { composer: rr('.v-composer'), input: rr('#composer-input'), docW: document.documentElement.scrollWidth, iw: innerWidth, count: document.querySelectorAll('[data-testid="reply-options"]').length }; }); assert.equal(after.count, 0); assert.equal(after.docW, 360); assert.ok(after.composer && after.composer.left >= -0.5 && after.composer.right <= 360.5 && after.composer.bottom <= 800.5, `composer remains fully inside viewport after dismiss: ${JSON.stringify(after.composer)}`); const messagesClosed = await headerProbe(page); assert.ok(messagesClosed.messages.height > 300, `message area grows back after dismiss: ${messagesClosed.messages.height}px`);
  });

  await step('360×800 composer: author/context are folded icons; tray opens above toolbar and toggles real state', async () => {
    await page.evaluate(()=>{ window.__itavern.chat.authorNoteOn=false; window.__itavern.chat.inspectorOpen=false; }); await page.waitForSelector('.v-inspector',{state:'detached'});
    const folded = await page.evaluate(() => { const q=(s)=>document.querySelector(s); const rr=(el)=>el?el.getBoundingClientRect().toJSON():null; return { details:q('.v-composer-fold').open, summary:rr(q('.v-composer-fold-toggle')), textTools:[...document.querySelectorAll('.v-composer-desktop-tool')].map(e=>rr(e).width), tokenDisplay:getComputedStyle(q('.v-context-count')).display, mic:rr(q('[data-testid="composer-mic-btn"]')), attach:rr(q('[data-testid="composer-audio-upload-btn"]')) }; });
    assert.equal(folded.details,false,'tools start folded'); assert.equal(await page.locator('.v-composer-fold-tray').isVisible(),false,'closed tray buttons do not overlay toolbar'); assert.ok(folded.summary.width>=44&&folded.summary.height>=44,'fold trigger has 44px target'); assert.ok(folded.textTools.every(w=>w===0),'作者注/上下文 text buttons do not occupy phone toolbar'); assert.equal(folded.tokenDisplay,'none'); assert.ok(folded.mic.width>=44&&folded.attach.width>=44,'voice/audio icons remain compact 44px controls');
    await page.locator('.v-composer-fold-toggle').tap(); await page.waitForSelector('.v-composer-fold[open] .v-composer-fold-tray'); const tray=await page.evaluate(()=>{ const t=document.querySelector('.v-composer-fold-tray').getBoundingClientRect(), b=document.querySelector('.v-composer-fold-tray button').getBoundingClientRect(); return {tray:t.toJSON(),button:b.toJSON(),bottom:innerHeight}; }); assert.ok(tray.tray.left>=0&&tray.tray.right<=360&&tray.tray.top>=0&&tray.tray.bottom<=tray.bottom); assert.ok(tray.button.width>=44&&tray.button.height>=44); await page.screenshot({path:path.join(shots,'mobile-composer-tools-fold-360x800.png')});
    const beforeNote=await page.evaluate(()=>window.__itavern.chat.authorNoteOn); await page.locator('[data-testid="composer-author-tool"]').tap(); await page.waitForFunction((prev)=>window.__itavern.chat.authorNoteOn!==prev,beforeNote); assert.equal(await page.locator('#author-note-input').isVisible(),true,'author note input opens from pencil icon'); await page.locator('.v-composer-fold-toggle').tap(); await page.waitForSelector('.v-composer-fold:not([open])');
    await page.locator('.v-composer-fold-toggle').tap(); const beforeCtx=await page.evaluate(()=>window.__itavern.chat.inspectorOpen); await page.locator('[data-testid="composer-context-tool"]').tap(); await page.waitForFunction((prev)=>window.__itavern.chat.inspectorOpen!==prev,beforeCtx); assert.equal(await page.evaluate(()=>window.__itavern.chat.inspectorOpen),!beforeCtx,'context icon toggles real inspector'); await page.evaluate(()=>{ window.__itavern.chat.inspectorOpen=false; }); await page.waitForSelector('.v-inspector',{state:'detached'}); await page.locator('.v-composer-fold-toggle').tap(); await page.evaluate((note)=>{ window.__itavern.chat.authorNoteOn=note; },beforeNote);
  });

  await step('1440×900 desktop unchanged: inline header order/sizes, desktop 26px reply pills with label and 24px icons, toast keeps bottom offset', async () => {
    const desktopCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } }); const dp = await desktopCtx.newPage(); dp.setDefaultTimeout(15000); dp.on('pageerror', (e) => pageErrors.push('desktop: ' + String(e)));
    await dp.goto(base, { waitUntil: 'domcontentloaded' }); await dp.waitForFunction(() => window.__itavern?.app?.loaded === true, null, { timeout: 18000 }); await dp.waitForSelector('.v-chat-layout:not(.is-fullscreen) .v-conv-sidebar'); await dp.waitForSelector('[data-testid="reply-option-3"]', { timeout: 10000 }); await sleep(300);
    const h = await headerProbe(dp); assert.ok(h.head.height >= 51 && h.head.height <= 53, `desktop header keeps original 52px height: ${h.head.height}`); assert.equal(h.headWrap, 'nowrap'); assert.deepEqual(h.controls.map((c) => c.label), ['本会话模型来源', '上下文', '后台', '全屏', '会话设置'], 'desktop keeps inline control order unchanged'); assert.equal(h.actionItemsDisplay, 'contents', 'desktop action wrapper is layout-transparent'); assert.equal(h.moreDisplay, 'none', 'phone overflow trigger hidden on desktop'); assert.equal(await dp.locator('.v-composer-fold').isVisible(),false,'fold trigger hidden on desktop'); assert.equal(await dp.locator('.v-composer-desktop-tool').count(),2,'desktop keeps 作者注 and 上下文 text buttons'); assert.equal(h.more.width, 0); assert.equal(h.preset.rect.width, 150); assert.ok(Math.abs(h.preset.rect.height - 26) <= 0.5, `desktop model select 150×26, actual ${JSON.stringify(h.preset.rect)}`); assert.ok(h.preset.rect.left >= 1000 && h.preset.rect.right <= 1240, `desktop model select at original right-aligned header position: ${JSON.stringify(h.preset.rect)}`);
    const inlineButtons = h.controls.filter((c) => c.tag === 'BUTTON'); assert.deepEqual(inlineButtons.map((b) => b.label), ['上下文', '后台', '全屏', '会话设置']); for (const b of inlineButtons) { assert.ok(Math.abs(b.rect.height - 26) <= 0.5 && b.rect.width >= 39 && b.rect.top >= h.head.top && b.rect.bottom <= h.head.bottom, `desktop header button keeps original 26px inline size: ${b.label} ${JSON.stringify(b.rect)}`); } assert.ok(inlineButtons.every((b) => Math.abs(b.rect.top - inlineButtons[0].rect.top) <= 0.5), 'all desktop header buttons share one row'); assert.ok(h.docW <= 1440 && h.bodyW <= 1440); assert.ok(h.titleGroup.width >= 700 && h.title.textOverflow === 'ellipsis' && h.title.whiteSpace === 'nowrap', `desktop primary title area/truncation unchanged: group=${JSON.stringify(h.titleGroup)} title=${JSON.stringify(h.title.rect)}`);
    const r = await replyProbe(dp); assert.ok(r, 'desktop reply options rendered'); assert.ok(r.box.height >= 26 && r.box.height <= 30, `desktop reply bar stays compact original ~28px: ${r.box.height + 'px'}`); assert.equal(r.display, 'flex'); assert.equal(r.flexWrap, 'wrap'); assert.equal(r.list.display, 'flex'); assert.equal(r.list.flexWrap, 'wrap'); assert.ok(r.label && r.label.display !== 'none' && r.label.rect.width > 30, `desktop keeps 回复选项 label: ${JSON.stringify(r.label)}`); assert.equal(r.pills.length, 4); for (const p of r.pills) { assert.ok(Math.abs(p.rect.height - 26) <= 0.5, `desktop chip keeps original 26px height: ${p.text} ${p.rect.height}`); assert.ok(p.rect.width <= 260, `desktop chip width unchanged: ${p.rect.width}`); assert.ok(p.maxWidth.includes('240px'), `desktop chip max-width unchanged: ${p.maxWidth}`); } const tops = new Set(r.pills.map((p) => Math.round(p.rect.top))); assert.equal(tops.size, 1, 'desktop four chips share one row inside original 980px bar'); assert.ok(r.pills.every((p) => p.rect.left >= r.box.left && p.rect.right <= r.box.right + 0.5)); assert.equal(r.icons.length, 2); for (const icon of r.icons) { assert.ok(Math.abs(icon.rect.width - 24) <= 0.5 && Math.abs(icon.rect.height - 24) <= 0.5, `desktop reply icon keeps original 24px size: ${JSON.stringify(icon.rect)}`); assert.ok(icon.rect.right <= r.box.right + 0.5); }
    assert.ok(Math.abs(r.box.width - 980) <= 1, `desktop reply bar keeps 980px max width: ${r.box.width}`); assert.ok(r.box.bottom <= r.inner.top + 0.5); assert.ok(r.docW <= 1440 && r.bodyW <= 1440);
    const toastVars = await dp.evaluate(() => { const app = document.querySelector('#app').__vue_app__; app.config.globalProperties.$pinia._s.get('toast').notify('桌面提示位置保持不变', { actionLabel: '撤销', action: () => {}, ms: 60000 }); return true; }); assert.equal(toastVars, true); await dp.waitForSelector('.v-toast', { state: 'visible' }); await sleep(160); const tt = await dp.evaluate(() => { const r = document.querySelector('.v-toast').getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height, gap: innerHeight - r.bottom }; }); assert.ok(Math.abs(tt.gap - 42) <= 1, `desktop toast keeps original bottom 42px offset: gap=${tt.gap}`); assert.ok(tt.left >= 0 && tt.right <= 1440 && tt.width > 100);
    await dp.screenshot({ path: path.join(shots, 'mobile-chat-density-desktop-1440x900.png') }); await dp.evaluate(() => { document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('toast').clear(); }); await dp.close(); await desktopCtx.close();
    assert.deepEqual(pageErrors, [], 'no page errors during mobile/desktop density run');
    console.log(`      desktop header=${h.head.height}px select=${h.preset.rect.width}x${h.preset.rect.height} replyBar=${r.box.height}px chips=${r.pills.map((p) => p.rect.width + 'x' + p.rect.height).join(', ')} label=${r.label.rect.width}px icons=${r.icons[0].rect.width}px toastBottomGap=${tt.gap}px`);
  });

  await phoneCtx.close();
}

try { await main(); } catch (e) { failures.push('fatal: ' + (e?.stack || e)); console.error(e); }
finally { try { await browser?.close(); } catch {} try { backend?.kill(); } catch {} try { upstream?.close(); } catch {} await sleep(300); try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {} }
const passed = total - failures.filter((f) => !f.startsWith('fatal:')).length;
console.log(`\n--- ITavern mobile chat density Edge E2E: ${failures.length ? 'FAILED' : 'PASSED'} — ${passed}/${total} steps passed, ${failures.length} failure(s) ---`);
if (failures.length) { console.log(failures.join('\n')); console.log('PAGE', pageErrors); console.log(log.slice(-2400)); process.exit(1); }
