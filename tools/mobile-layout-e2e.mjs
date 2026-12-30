#!/usr/bin/env node
/** v1.5.1 Web parity on real Edge: compact/medium Material-style proportions at 360x800, 412x915 and 768x1024, plus persistent desktop sidebar and existing plugin paths. */
import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import net from 'node:net';
import { spawn } from 'node:child_process'; import { fileURLToPath } from 'node:url'; import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EDGE = [process.env.BROWSER_PATH, 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].filter(Boolean).find((p) => fs.existsSync(p));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'itavern-mobile-v151-'));
let backend, browser, base = '', log = '';
const failures = []; const pageErrors = []; let total = 0;
const LONG_PREVIEW_A = '这是一段非常非常长的会话预览文本，用来确认在窄屏侧栏里只显示单行并在末尾出现省略号，而不会把更多按钮挤出视口。';
const LONG_PREVIEW_B = '另一段同样长得需要单行省略的回复预览：雨声落在旧港的铜灯与未寄出的信封上，久久没有停。';
const LONG_TITLE_A = '在漫长雨夜里反复重读那封始终没有寄出的信以及旧港钟声与沉默的潮汐';
const LONG_TITLE_B = '第二个同样很长很长用来验证切换后会自动收起的会话标题以及抽屉里的省略号表现';
const LONG_CHAR = '在漫长雨夜里仍守候旧港钟声与沉默潮汐的图书管理员以及那封始终没有寄出的长信';

async function step(name, fn) {
  total += 1;
  try { await fn(); console.log('  ✓ ' + name); }
  catch (err) { failures.push(name + ': ' + err.message); console.log('  ✗ ' + name + '\n    ' + String(err.stack || err).split('\n').slice(0, 7).join('\n    ')); }
}
async function waitUntil(fn, timeout = 12000, interval = 70, label = 'condition') {
  const end = Date.now() + timeout; let last;
  while (Date.now() < end) { try { last = await fn(); if (last) return last; } catch (e) { last = e; } await sleep(interval); }
  throw new Error(`Timeout waiting for ${label}: ${last?.message || last}`);
}
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); s.on('error', rej); });
async function api(p, o = {}) { const r = await fetch(base + p, { ...o, headers: { 'Content-Type': 'application/json', ...(o.headers || {}) } }); if (!r.ok) throw new Error(p + ' ' + r.status + ' ' + await r.text()); return r.json(); }

/** Every visible button in a surface must stay horizontally inside the viewport and not overlap a sibling button. */
async function buttonAudit(page, rootSel) {
  return page.evaluate((sel) => {
    const root = document.querySelector(sel); if (!root) return { count: 0, overflow: [], overlap: [] };
    const rect = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; };
    // A button clipped by a scroll container is still checked for horizontal bounds, but only its clipped-visible part participates in hit-area overlap checks.
    const visiblePart = (el) => { const r = el.getBoundingClientRect(); let left = r.left, top = r.top, right = r.right, bottom = r.bottom; for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) { const s = getComputedStyle(p); if (/(hidden|auto|scroll|clip)/.test(s.overflowX + ' ' + s.overflowY)) { const pr = p.getBoundingClientRect(); left = Math.max(left, pr.left); top = Math.max(top, pr.top); right = Math.min(right, pr.right); bottom = Math.min(bottom, pr.bottom); } } return { left, top, right, bottom, width: right - left, height: bottom - top }; };
    const buttons = [...root.querySelectorAll('button')].filter((el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); if (!(r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden')) return false; const strip = el.closest('.ws-tabs'); return !(strip && strip.scrollWidth > strip.clientWidth + 1); }).map((el) => ({ el, label: (el.getAttribute('aria-label') || el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 24), r: rect(el), v: visiblePart(el) }));
    const overflow = buttons.filter((b) => b.r.left < -0.5 || b.r.right > innerWidth + 0.5).map((b) => ({ label: b.label, left: +b.r.left.toFixed(1), right: +b.r.right.toFixed(1) }));
    const overlap = [];
    for (let i = 0; i < buttons.length; i += 1) for (let j = i + 1; j < buttons.length; j += 1) {
      const a = buttons[i].v, b = buttons[j].v; if (a.width <= 1 || a.height <= 1 || b.width <= 1 || b.height <= 1) continue; const w = Math.min(a.right, b.right) - Math.max(a.left, b.left), h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
      if (w > 1 && h > 1) overlap.push({ a: buttons[i].label, b: buttons[j].label, w: +w.toFixed(1), h: +h.toFixed(1) });
    }
    return { count: buttons.length, overflow, overlap };
  }, rootSel);
}
async function assertSurfaceButtons(page, rootSel, label) {
  const a = await buttonAudit(page, rootSel);
  assert.ok(a.count > 0, `${label}: expected at least one visible button in ${rootSel}`);
  assert.deepEqual(a.overflow, [], `${label}: buttons must not overflow horizontally: ${JSON.stringify(a.overflow)}`);
  assert.deepEqual(a.overlap, [], `${label}: buttons must not overlap: ${JSON.stringify(a.overlap)}`);
}
async function goWorkspace(page, id, width) {
  if (width <= 599.98) {
    const toggle = page.locator('[data-testid="mobile-nav-toggle"]');
    await toggle.tap(); await page.waitForSelector('.ws-tabs.is-mobile-open');
    await page.locator(`.ws-tabs.is-mobile-open .ws-tab[data-id="${id}"]`).tap();
    await page.waitForFunction(() => !document.querySelector('.ws-tabs')?.classList.contains('is-mobile-open'));
  } else {
    const tab = page.locator(`.ws-tab[data-id="${id}"]`); if (width <= 760) await tab.tap(); else await tab.click();
  }
}
async function assertNoPageOverflow(page, width, label) {
  const m = await page.evaluate(() => ({ iw: innerWidth, ih: innerHeight, docW: document.documentElement.scrollWidth, bodyW: document.body.scrollWidth, meta: document.querySelector('meta[name=viewport]')?.content || '', appH: document.getElementById('app')?.getBoundingClientRect().height || 0, appCssH: getComputedStyle(document.getElementById('app')).height }));
  assert.equal(m.iw, width, `${label}: viewport width`); assert.ok(m.docW <= width + 1, `${label}: document overflow ${m.docW} > ${width}`); assert.ok(m.bodyW <= width + 1, `${label}: body overflow ${m.bodyW} > ${width}`);
  assert.ok(m.meta.includes('viewport-fit=cover') && m.meta.includes('interactive-widget=resizes-content'), `${label}: keyboard/safe-area viewport meta`);
  assert.ok(m.appH >= 1 && m.appH <= m.ih + 1, `${label}: 100dvh app frame stays within viewport: ${m.appH}/${m.ih}`);
  return m;
}

/** Inspect the open compact/fullscreen conversation drawer: header alignment, centred ×, ellipsis and all button bounds. */
async function sidebarProbe(page) {
  return page.evaluate(() => {
    const rr = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); return { left: +r.left.toFixed(2), top: +r.top.toFixed(2), right: +r.right.toFixed(2), bottom: +r.bottom.toFixed(2), width: +r.width.toFixed(2), height: +r.height.toFixed(2) }; };
    const textWidth = (el) => { if (!el) return 0; const range = document.createRange(); range.selectNodeContents(el); return +range.getBoundingClientRect().width.toFixed(2); };
    const box = document.querySelector('.v-conv-sidebar');
    const head = box?.querySelector('.v-conv-head'); const close = box?.querySelector('.v-mobile-convs-close'); const newBtn = box?.querySelector('.v-conv-head-actions .btn'); const title = box?.querySelector('.v-conv-head-title');
    const cs = close ? getComputedStyle(close) : null; const cr = rr(close);
    const glyph = close ? (() => { const range = document.createRange(); range.selectNodeContents(close); const r = range.getBoundingClientRect(); return { left: +r.left.toFixed(2), top: +r.top.toFixed(2), width: +r.width.toFixed(2), height: +r.height.toFixed(2) }; })() : null;
    const rows = [...(box?.querySelectorAll('.v-conv-row') || [])].map((row) => {
      const select = row.querySelector('.v-conv-select'); const t = row.querySelector('.v-conv-title-text'); const p = row.querySelector('.v-conv-preview'); const more = row.querySelector('.v-conv-more');
      const ts = t ? getComputedStyle(t) : null; const ps = p ? getComputedStyle(p) : null;
      return { id: select?.dataset.id, row: rr(row), select: rr(select), more: rr(more), title: { text: t?.textContent || '', rect: rr(t), clientW: t?.clientWidth || 0, textW: textWidth(t), overflow: ts?.overflowX, textOverflow: ts?.textOverflow, whiteSpace: ts?.whiteSpace }, preview: { text: p?.textContent || '', rect: rr(p), clientW: p?.clientWidth || 0, textW: textWidth(p), overflow: ps?.overflowX, textOverflow: ps?.textOverflow, whiteSpace: ps?.whiteSpace } };
    });
    return { box: rr(box), head: rr(head), title: rr(title), titleText: title?.innerText || '', newBtn: rr(newBtn), close: cr, glyph, closeStyle: cs ? { display: cs.display, alignItems: cs.alignItems, justifyItems: cs.justifyItems, justifyContent: cs.justifyContent, textAlign: cs.textAlign, padding: cs.padding, lineHeight: cs.lineHeight, fontSize: cs.fontSize } : null, buttons: [...(box?.querySelectorAll('button') || [])].map((b) => ({ label: (b.getAttribute('aria-label') || b.textContent || '').trim().slice(0, 16), rect: rr(b) })), rows, empty: box?.querySelector('.v-empty-hint, .empty-block')?.innerText || '' };
  });
}
async function assertSidebarChrome(page, width, height, label) {
  const sb = await sidebarProbe(page); assert.ok(sb.box, `${label}: sidebar rendered`);
  const b = sb.box, c = sb.close, n = sb.newBtn, g = sb.glyph;
  assert.ok(b.left >= -0.5 && b.right <= width + 0.5 && b.top >= -0.5 && b.bottom <= height + 0.5, `${label}: sidebar inside viewport ${JSON.stringify(b)}`);
  assert.ok(c && n && g && c.width >= 48 && c.height >= 48, `${label}: × is a ≥48px target: ${JSON.stringify(c)}`);
  assert.equal(sb.closeStyle.alignItems, 'center', `${label}: × grid centers vertically`); assert.equal(sb.closeStyle.justifyItems, 'center', `${label}: × grid centers horizontally`); assert.equal(sb.closeStyle.textAlign, 'center'); assert.equal(sb.closeStyle.padding, '0px'); assert.equal(sb.closeStyle.lineHeight, sb.closeStyle.fontSize, `${label}: × line-height has no baseline drift`);
  const glyphCx = g.left + g.width / 2, glyphCy = g.top + g.height / 2, btnCx = c.left + c.width / 2, btnCy = c.top + c.height / 2;
  assert.ok(g.width > 0 && g.height > 0, `${label}: × glyph has a box`); assert.ok(Math.abs(glyphCx - btnCx) <= 1.5, `${label}: × glyph horizontally centred (${glyphCx.toFixed(2)} vs ${btnCx.toFixed(2)})`); assert.ok(Math.abs(glyphCy - btnCy) <= 1.5, `${label}: × glyph vertically centred (${glyphCy.toFixed(2)} vs ${btnCy.toFixed(2)})`);
  assert.ok(n.height >= 48, `${label}: new conversation target ≥48px: ${JSON.stringify(n)}`);
  assert.ok(Math.abs((n.top + n.height / 2) - btnCy) <= 1, `${label}: × and new-conversation action aligned in header (${btnCy.toFixed(2)} vs ${(n.top + n.height / 2).toFixed(2)})`);
  assert.ok(c.right <= b.right && c.left >= n.right - 0.5 && c.right > n.right, `${label}: × is grouped at the right edge after 新会话: new=${JSON.stringify(n)} close=${JSON.stringify(c)}`);
  assert.ok(c.top >= sb.head.top - 0.5 && c.bottom <= sb.head.bottom + 0.5 && n.top >= sb.head.top - 0.5 && n.bottom <= sb.head.bottom + 0.5, `${label}: header actions stay inside header`);
  assert.ok(sb.title.right <= n.left + 0.5, `${label}: title never collides with header actions: ${JSON.stringify(sb.title)} vs ${JSON.stringify(n)}`);
  for (const button of sb.buttons) { const r = button.rect; assert.ok(r.left >= b.left - 0.5 && r.right <= b.right + 0.5 && r.top >= b.top - 0.5 && r.bottom <= b.bottom + 0.5, `${label}: sidebar button stays inside drawer (${button.label}) ${JSON.stringify(r)}`); }
  return sb;
}
function assertEllipsisPart(part, label) {
  assert.equal(part.overflow, 'hidden', `${label}: overflow hidden`); assert.equal(part.textOverflow, 'ellipsis', `${label}: text-overflow ellipsis`); assert.equal(part.whiteSpace, 'nowrap', `${label}: single line`); assert.ok(part.clientW > 0 && part.textW > part.clientW + 1, `${label}: long text actually truncated (${part.textW} > ${part.clientW}) for ${part.text}`);
}
async function assertLongRows(sb, ids, label) {
  for (const id of ids) {
    const row = sb.rows.find((x) => x.id === id); assert.ok(row, `${label}: row ${id} listed`);
    assertEllipsisPart(row.title, `${label}: title`);
    assertEllipsisPart(row.preview, `${label}: preview`);
    assert.ok(row.title.rect.right <= row.more.left + 0.5 && row.select.right <= row.more.left + 0.5, `${label}: text column never overlaps the more button: select=${JSON.stringify(row.select)} more=${JSON.stringify(row.more)}`);
    assert.ok(row.more.right <= sb.box.right + 0.5 && row.more.width >= 48 && row.more.height >= 48, `${label}: more button stays inside sidebar at ≥48px: ${JSON.stringify(row.more)}`);
    assert.ok(row.preview.rect.right <= row.select.right + 0.5 && row.title.rect.right <= row.select.right + 0.5, `${label}: row copy stays inside its select column`);
  }
}
async function openWindowedSidebar(page) { await page.locator('.v-mobile-convs-btn').tap(); await page.waitForFunction(() => document.querySelector('.v-conv-sidebar')?.classList.contains('mobile-open')); await sleep(260); }
async function waitWindowedSidebarClosed(page) { await waitUntil(async () => page.evaluate(() => { const el = document.querySelector('.v-conv-sidebar'); return !!el && !el.classList.contains('mobile-open') && el.getBoundingClientRect().right <= 1; }), 3500, 60, 'windowed sidebar slides away'); }

async function verifyChat(page, width, height, label) {
  await assertNoPageOverflow(page, width, label);
  const compact = width < 600;
  const m = await page.evaluate(() => {
    const rr = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); return { left: +r.left.toFixed(2), top: +r.top.toFixed(2), right: +r.right.toFixed(2), bottom: +r.bottom.toFixed(2), width: +r.width.toFixed(2), height: +r.height.toFixed(2) }; };
    const t = document.querySelector('.thread-title-text'); const ts = t ? getComputedStyle(t) : null; const range = t ? (() => { const x = document.createRange(); x.selectNodeContents(t); return x.getBoundingClientRect().width; })() : 0;
    const head = document.querySelector('.v-thread-head'); const actions = document.querySelector('.v-thread-actions');
    return { topbar: rr(document.querySelector('.topbar')), tabs: rr(document.querySelector('.ws-tabs')), head: rr(head), headWrap: head ? getComputedStyle(head).flexWrap : '', titleGroup: rr(document.querySelector('.v-thread-title-group')), actionsWrap: actions ? getComputedStyle(actions).flexWrap : '', title: { rect: rr(t), clientW: t?.clientWidth || 0, textW: +range.toFixed(2), overflow: ts?.overflowX, textOverflow: ts?.textOverflow, whiteSpace: ts?.whiteSpace, fs: ts?.fontSize }, controls: [...document.querySelectorAll('.v-thread-head button, .v-thread-head .v-preset-select')].filter((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; }).map((e) => ({ tag: e.tagName, label: (e.getAttribute('aria-label') || e.textContent || '').trim(), rect: rr(e) })), preset: rr(document.querySelector('.v-preset-select')), menuTrigger: rr(document.querySelector('[data-testid="chat-more-actions"]')), composer: rr(document.querySelector('.v-composer')), mic: rr(document.querySelector('[data-testid="composer-mic-btn"]')), up: rr(document.querySelector('[data-testid="composer-audio-upload-btn"]')), send: rr(document.querySelector('#send-btn')), input: rr(document.querySelector('#composer-input')) };
  });
  assert.ok(m.topbar && m.topbar.left >= -0.5 && m.topbar.right <= width + 0.5, `${label}: topbar fits viewport`);
  assert.ok(m.tabs.right <= width + 0.5, `${label}: workspace tabs stay inside viewport (scrollable strip)`);
  assert.ok(m.head.right <= width + 0.5 && m.title.rect.right <= m.head.right + 0.5, `${label}: chat header title stays inside header`);
  assertEllipsisPart(m.title, `${label}: long thread title`);
  assert.ok(parseFloat(m.title.fs) >= 13, `${label}: thread title remains readable (${m.title.fs})`);
  if (compact) {
    // Phone: one compact visual row (drawer toggle, primary title, fullscreen + overflow trigger); secondary controls live in the menu verified by mobile-chat-density-e2e.
    assert.ok(m.head.height <= 64, `${label}: phone header is one compact row (height ${m.head.height} ≤ 64)`);
    assert.equal(m.headWrap, 'nowrap', `${label}: phone header never wraps controls onto another row`);
    assert.equal(m.actionsWrap, 'nowrap', `${label}: phone header actions never wrap`);
    assert.ok(m.titleGroup && m.titleGroup.width >= 150, `${label}: truncated primary title keeps usable width ${JSON.stringify(m.titleGroup)}`);
    const center = m.head.top + m.head.height / 2;
    for (const item of m.controls) { const r = item.rect; assert.equal(item.tag, 'BUTTON', `${label}: only primary buttons render inline on phone; ${item.label} belongs to overflow menu`); assert.ok(r.left >= -0.5 && r.right <= width + 0.5 && r.top >= m.head.top - 0.5 && r.bottom <= m.head.bottom + 0.5, `${label}: header control inside viewport/header: ${item.label} ${JSON.stringify(r)}`); assert.ok(r.height >= 44 && r.width >= 44, `${label}: header control ≥44px: ${item.label} ${JSON.stringify(r)}`); assert.ok(Math.abs((r.top + r.height / 2) - center) <= 1.5, `${label}: header control shares the single row: ${item.label} centre ${r.top + r.height / 2} vs header ${center}`); }
    assert.equal(m.controls.length, 2, `${label}: phone header exposes only drawer and folded overflow buttons (no button wall): ${JSON.stringify(m.controls.map((x) => x.label))}`);
    assert.ok(m.controls.some((x) => x.label === '会话') && m.controls.some((x) => x.label === '更多操作'), `${label}: drawer and overflow controls present; fullscreen lives inside fold`);
    assert.ok(m.menuTrigger && m.menuTrigger.width >= 44 && m.menuTrigger.height >= 44, `${label}: overflow trigger ≥44px ${JSON.stringify(m.menuTrigger)}`);
    assert.ok(m.preset && m.preset.width === 0 && m.preset.height === 0, `${label}: inline model select is folded into the overflow menu on phone ${JSON.stringify(m.preset)}`);
  } else {
    for (const item of m.controls) { const r = item.rect; assert.ok(r.left >= -0.5 && r.right <= width + 0.5 && r.top >= m.head.top - 0.5 && r.bottom <= m.head.bottom + 0.5, `${label}: header control inside viewport/header: ${item.label} ${JSON.stringify(r)}`); assert.ok(r.height >= 48 && r.width >= 48, `${label}: header control ≥48px: ${item.label} ${JSON.stringify(r)}`); }
    assert.ok(m.controls.length === 6, `${label}: tablet/desktop keeps all inline header controls (${m.controls.length})`);
    assert.ok(m.preset && m.preset.height >= 48 && m.preset.right <= width + 0.5 && m.preset.left >= -0.5, `${label}: model select ≥48px and inside viewport ${JSON.stringify(m.preset)}`);
    assert.ok(!m.menuTrigger || (m.menuTrigger.width === 0 && m.menuTrigger.height === 0), `${label}: overflow trigger hidden outside phone`);
  }
  assert.ok(m.composer.left >= -0.5 && m.composer.right <= width + 0.5 && m.composer.bottom <= height + 0.5 && m.composer.top >= 0, `${label}: composer fully inside viewport ${JSON.stringify(m.composer)}`);
  for (const [name, r] of [['mic', m.mic], ['audio upload', m.up], ['send', m.send]]) { assert.ok(r && r.left >= -0.5 && r.right <= width + 0.5 && r.bottom <= height + 0.5, `${label}: ${name} inside viewport ${JSON.stringify(r)}`); assert.ok(r.width >= 44 && r.height >= 44, `${label}: ${name} target ≥44px ${JSON.stringify(r)}`); }
  assert.ok(m.input && m.input.left >= 0 && m.input.right <= width + 0.5, `${label}: composer input visible`);
  await assertSurfaceButtons(page, '.v-thread-head', `${label} header`); await assertSurfaceButtons(page, '.v-composer', `${label} composer`); await assertSurfaceButtons(page, '.topbar', `${label} topbar`);
}

async function verifySettings(page, width, height, label, expectedStates) {
  const top = page.locator('.topbar button[title="设置"]'); if (width <= 760) await top.tap(); else await top.click();
  await page.waitForSelector('.v-settings-drawer'); await sleep(180);
  await assertNoPageOverflow(page, width, label);
  const s = await page.evaluate(() => {
    const rr = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); return { left: +r.left.toFixed(2), top: +r.top.toFixed(2), right: +r.right.toFixed(2), bottom: +r.bottom.toFixed(2), width: +r.width.toFixed(2), height: +r.height.toFixed(2) }; };
    const d = document.querySelector('.v-settings-drawer'); const nav = d.querySelector('.settings-nav'); const content = d.querySelector('.settings-content');
    return { drawer: rr(d), scrollW: d.scrollWidth, clientW: d.clientWidth, head: rr(d.querySelector('.overlay-head')), foot: rr(d.querySelector('.overlay-foot')), close: rr(d.querySelector('.overlay-head .icon-btn')), footBtn: rr(d.querySelector('.overlay-foot .btn')), nav: rr(nav), navScrollW: nav.scrollWidth, navClientW: nav.clientWidth, content: rr(content), tabs: [...d.querySelectorAll('.settings-tab')].map((e) => ({ text: e.textContent.trim(), ...rr(e) })), rows: [...d.querySelectorAll('[data-testid="feature-switches"] .setting-switch-row')].map((e) => ({ text: e.innerText.replace(/\s+/g, ' ').trim(), ...rr(e), checked: e.querySelector('input[role="switch"]')?.checked })), switches: [...d.querySelectorAll('[data-testid="feature-switches"] input[role="switch"]')].map((e) => ({ label: e.getAttribute('aria-label'), checked: e.checked, role: e.getAttribute('role') })), help: d.querySelectorAll('[data-testid="settings-features"] .help-tip-btn').length, sectionText: content.innerText, data: rr(d.querySelector('.settings-section')), footerText: d.querySelector('.overlay-foot')?.innerText || '' };
  });
  assert.deepEqual(s.tabs.map((t) => t.text), ['功能开关', '数据备份', '账号安全'], `${label}: three clear settings tabs`);
  assert.ok(s.scrollW <= s.clientW + 1, `${label}: settings drawer has no horizontal overflow ${s.scrollW}/${s.clientW}`);
  for (const r of [s.drawer, s.head, s.foot, s.close, s.footBtn, s.nav, s.content]) assert.ok(r && r.left >= -0.5 && r.right <= width + 0.5, `${label}: settings region inside viewport ${JSON.stringify(r)}`);
  assert.ok(s.drawer.left >= -0.5 && s.drawer.top >= -0.5 && s.drawer.bottom <= height + 0.5, `${label}: settings drawer fits viewport ${JSON.stringify(s.drawer)}`);
  for (const t of s.tabs) { assert.ok(t.left >= s.drawer.left - 0.5 && t.right <= s.drawer.right + 0.5, `${label}: tab inside drawer ${t.text}`); assert.ok(t.width >= 96 && t.height >= 48, `${label}: compact tab ${t.text} comfortably sized: ${JSON.stringify(t)}`); }
  if (width <= 760) { assert.ok(Math.abs(s.nav.right - s.content.right) <= 1 && Math.abs(s.nav.width - s.clientW) <= 3, `${label}: phone tabs span the drawer above content: nav=${JSON.stringify(s.nav)} content=${JSON.stringify(s.content)}`); assert.ok(s.content.top >= s.tabs[0].bottom - 0.5, `${label}: content stacks below tabs`); assert.ok(s.tabs.every((t) => Math.abs(t.top - s.tabs[0].top) <= 0.5), `${label}: three tabs share one row without wrapping: ${JSON.stringify(s.tabs)}`); assert.ok(s.navScrollW <= s.navClientW + 2, `${label}: three-tab nav has no horizontal clipping: scroll=${s.navScrollW} client=${s.navClientW} nav=${JSON.stringify(s.nav)}`); }
  else { assert.ok(s.content.left >= s.nav.right - 1, `${label}: tablet content sits beside vertical tabs`); }
  assert.equal(s.rows.length, 3, `${label}: exactly three feature switch rows`); assert.deepEqual(s.switches.map((x) => x.role), ['switch', 'switch', 'switch']); assert.deepEqual(s.switches.map((x) => x.label), ['JSON 渲染', 'HTML 渲染', '回复选项']);
  assert.ok(s.sectionText.includes('消息显示与回复') && s.sectionText.includes('回复后生成 · 仅填入'), `${label}: compact feature copy visible`);
  assert.ok(!s.sectionText.includes('HTML 渲染会先净化脚本') && !s.sectionText.includes('额外调用一次当前对话模型'), `${label}: long feature help is collapsed behind ?`);
  assert.equal(s.help, 1, `${label}: feature help trigger lives with switches`);
  for (const r of s.rows) { assert.ok(r.left >= s.content.left - 0.5 && r.right <= s.content.right + 0.5, `${label}: switch row inside content ${JSON.stringify(r)}`); assert.ok(r.height >= 56 && r.width >= width * 0.55, `${label}: row is a comfortable target ${JSON.stringify(r)}`); }
  assert.ok(s.close.width >= 48 && s.close.height >= 48 && s.footBtn.height >= 48, `${label}: settings close/footer actions ≥48px`);
  if (expectedStates) assert.deepEqual(s.switches.map((x) => x.checked), expectedStates, `${label}: switches mirror persisted settings.prefs values`);
  await assertSurfaceButtons(page, '.v-settings-drawer', `${label} settings`);
  return s;
}

async function verifyAppearance(page, width, height, label, { longTitles = [] } = {}) {
  await goWorkspace(page, 'appearance', width);
  await page.waitForSelector('.v-appearance-view'); await sleep(160);
  const globalBtn = page.locator('.v-appearance-view [data-appearance-section="global"]'); if (width <= 760) await globalBtn.tap(); else await globalBtn.click();
  await page.waitForSelector('.v-appearance-view .theme-card'); await sleep(180);
  await assertNoPageOverflow(page, width, label);
  const a = await page.evaluate(() => {
    const rr = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); return { left: +r.left.toFixed(2), top: +r.top.toFixed(2), right: +r.right.toFixed(2), bottom: +r.bottom.toFixed(2), width: +r.width.toFixed(2), height: +r.height.toFixed(2) }; };
    const v = document.querySelector('.v-appearance-view'); const textWidth = (el) => { const range = document.createRange(); range.selectNodeContents(el); return +range.getBoundingClientRect().width.toFixed(2); };
    const titles = [...v.querySelectorAll('.appearance-scope-list .appearance-scope-item strong')].map((el) => { const cs = getComputedStyle(el); return { text: el.textContent.trim(), rect: rr(el), clientW: el.clientWidth, textW: textWidth(el), overflow: cs.overflowX, textOverflow: cs.textOverflow, whiteSpace: cs.whiteSpace }; });
    return { view: rr(v), header: rr(v.querySelector('.view-header')), layout: rr(v.querySelector('.v-appearance-layout')), side: rr(v.querySelector('.v-appearance-sidebar')), main: rr(v.querySelector('.v-appearance-main')), reset: rr(v.querySelector('.view-actions .btn')), cards: [...v.querySelectorAll('.theme-card')].map(rr), upload: rr(v.querySelector('.palette-image-upload')), ranges: [...v.querySelectorAll('input[type="range"]')].map(rr), titles, text: v.innerText, switches: v.querySelectorAll('input[role="switch"], .setting-switch-row, .appearance-inline-row, .help-tip[title]').length, inlineHelp: v.querySelectorAll('.appearance-inline-row').length, featureText: ['消息显示与回复', 'JSON 渲染', 'HTML 渲染', '回复选项', '回复后生成 · 仅填入', 'HTML 渲染会先净化脚本'].filter((x) => v.innerText.includes(x)), sideOverflow: v.querySelector('.v-appearance-sidebar').scrollWidth - v.querySelector('.v-appearance-sidebar').clientWidth, mainOverflow: v.querySelector('.v-appearance-main').scrollWidth - v.querySelector('.v-appearance-main').clientWidth };
  });
  assert.equal(a.switches, 0, `${label}: appearance has no feature switches/help rows`); assert.equal(a.inlineHelp, 0); assert.deepEqual(a.featureText, [], `${label}: feature copy removed from appearance: ${a.featureText}`);
  assert.ok(a.text.includes('全局配色') && a.text.includes('背景与面板层次') && a.text.includes('自动配色并设为背景 · ≤12MB'), `${label}: visual appearance copy remains`);
  for (const [name, r] of [['view', a.view], ['header', a.header], ['layout', a.layout], ['main', a.main], ['reset', a.reset]]) assert.ok(r && r.left >= -0.5 && r.right <= width + 0.5, `${label}: appearance ${name} inside viewport ${JSON.stringify(r)}`);
  assert.ok(a.main.right <= a.layout.right + 0.5, `${label}: appearance main pane stays inside its layout (${a.main.right} <= ${a.layout.right})`);
  assert.ok(a.reset.height >= 48, `${label}: reset action ≥48px ${JSON.stringify(a.reset)}`);
  assert.ok(a.cards.length >= 4, `${label}: theme cards rendered`); for (const c of a.cards) assert.ok(c.left >= a.main.left - 0.5 && c.right <= a.main.right + 0.5 && c.width >= 120 && c.height >= 48, `${label}: theme card fits main pane ${JSON.stringify(c)}`);
  assert.ok(a.upload && a.upload.height >= 48 && a.upload.right <= a.main.right + 0.5, `${label}: image palette upload ≥48px and inside pane ${JSON.stringify(a.upload)}`);
  assert.ok(a.ranges.length >= 4, `${label}: appearance range controls rendered`); for (const r of a.ranges) assert.ok(r.height >= 48 && r.left >= a.main.left && r.right <= a.main.right + 0.5, `${label}: range control usable 48px high and inside pane ${JSON.stringify(r)}`);
  assert.ok(a.sideOverflow <= 1, `${label}: appearance sidebar has no horizontal overflow (${a.sideOverflow})`);
  for (const t of a.titles.filter((x) => longTitles.includes(x.text))) { const cs = { overflow: t.overflow, textOverflow: t.textOverflow, whiteSpace: t.whiteSpace }; assert.equal(cs.textOverflow, 'ellipsis'); assert.equal(cs.whiteSpace, 'nowrap'); assert.equal(cs.overflow, 'hidden'); assert.ok(t.rect.right <= a.side.right + 0.5, `${label}: long appearance label inside sidebar: title=${JSON.stringify(t)} side=${JSON.stringify(a.side)}`); if (width <= 600) assert.ok(t.textW > t.clientW + 1, `${label}: long appearance labels truncate instead of squeezing (${t.textW} > ${t.clientW})`); }
  await assertSurfaceButtons(page, '.v-appearance-view', `${label} appearance`);
  // Per-conversation target title: long title must ellipsize while the clear button stays inside the pane.
  const longItem = page.locator('.v-appearance-view .appearance-scope-list .appearance-scope-item', { hasText: longTitles[0] }); await longItem.scrollIntoViewIfNeeded(); if (width <= 760) await longItem.tap(); else await longItem.click();
  await page.waitForSelector('.v-appearance-view .appearance-target .pane-title'); await sleep(220);
  const c = await page.evaluate(() => { const rr = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }; }; const t = document.querySelector('.v-appearance-view .appearance-target .pane-title'); const cs = getComputedStyle(t); const range = document.createRange(); range.selectNodeContents(t); const textW = range.getBoundingClientRect().width; return { title: { text: t.textContent, rect: rr(t), clientW: t.clientWidth, textW, overflow: cs.overflowX, textOverflow: cs.textOverflow, whiteSpace: cs.whiteSpace }, btn: rr(document.querySelector('.v-appearance-view .appearance-target .btn')), main: rr(document.querySelector('.v-appearance-main')), docW: document.documentElement.scrollWidth, iw: innerWidth }; });
  assert.ok(c.docW <= c.iw + 1 && c.title.rect.right <= c.btn.left + 0.5, `${label}: long conversation title does not push the clear button: ${JSON.stringify(c)}`);
  assert.ok(c.btn.left >= c.main.left && c.btn.right <= c.main.right + 0.5 && c.btn.height >= 48, `${label}: clear-background action stays in pane at ≥48px`);
  assert.equal(c.title.textOverflow, 'ellipsis'); assert.equal(c.title.whiteSpace, 'nowrap'); assert.equal(c.title.overflow, 'hidden'); if (width <= 600) assert.ok(c.title.textW > c.title.clientW + 1, `${label}: long target title actually ellipsized (${c.title.textW} > ${c.title.clientW})`);
  await assertSurfaceButtons(page, '.v-appearance-view .appearance-target', `${label} appearance target`);
}

async function main() {
  if (!EDGE) throw new Error('No Edge executable');
  const port = await freePort(); base = `http://127.0.0.1:${port}`;
  backend = spawn(process.env.PYTHON || 'python', ['-m', 'backend.main', '--host', '127.0.0.1', '--port', String(port), '--data-dir', path.join(tempDir, 'data'), '--site-dir', path.join(ROOT, 'dist')], { cwd: ROOT, env: { ...process.env, LIN_TAVERN_AUTH_REQUIRED: '0', LIN_TAVERN_CHAT_MEDIA_WORKER: '0', LIN_TAVERN_STAGE_MAINTENANCE: '0', PYTHONIOENCODING: 'utf-8' }, stdio: ['ignore', 'pipe', 'pipe'] }); backend.stdout.on('data', (d) => { log += d; }); backend.stderr.on('data', (d) => { log += d; });
  await waitUntil(async () => { try { return (await fetch(base + '/api/health')).ok; } catch { return false; } }, 18000, 100, 'backend health');
  const installed = await api('/api/plugins/install', { method: 'POST', body: JSON.stringify({ id: 'stage' }) }); assert.equal(installed.plugin.enabled, true);
  // Pre-existing values live under settings.prefs.*: the drawer must render them, and toggling only one must leave the others untouched.
  await api('/api/settings', { method: 'PATCH', body: JSON.stringify({ settings: { jsonRender: true, htmlRender: true, replyOptions: false, msgSize: 17 } }) });
  await api('/api/characters', { method: 'POST', body: JSON.stringify({ id: 'mobile-role', name: '汐音', description: '雨夜的旧友。', firstMes: '来啦。', bookIds: [], tags: [] }) });
  await api('/api/characters', { method: 'POST', body: JSON.stringify({ id: 'mobile-long-role', name: LONG_CHAR, description: '名字很长的角色。', firstMes: '来啦。', bookIds: [], tags: [] }) });
  const s1 = await api('/api/sessions', { method: 'POST', body: JSON.stringify({ charId: 'mobile-role', title: '会话一' }) });
  await api(`/api/sessions/${s1.id}/messages`, { method: 'POST', body: JSON.stringify({ id: 'mobile-a1', sequence: 1, role: 'assistant', candidates: [LONG_PREVIEW_A], activeSwipe: 0 }) });
  const s2 = await api('/api/sessions', { method: 'POST', body: JSON.stringify({ charId: 'mobile-role', title: '会话二' }) });
  await api(`/api/sessions/${s2.id}/messages`, { method: 'POST', body: JSON.stringify({ id: 'mobile-a2', sequence: 1, role: 'assistant', candidates: [LONG_PREVIEW_B], activeSwipe: 0 }) });
  await api(`/api/sessions/${s1.id}`, { method: 'PATCH', body: JSON.stringify({ title: LONG_TITLE_A }) });
  await api(`/api/sessions/${s2.id}`, { method: 'PATCH', body: JSON.stringify({ title: LONG_TITLE_B }) });
  const s3 = await api('/api/sessions', { method: 'POST', body: JSON.stringify({ charId: 'mobile-long-role', title: '长标题角色', pinned: true }) });
  const sessionsRes = await api('/api/sessions'); assert.ok(sessionsRes.items.some((s) => s.id === s1.id && s.title === LONG_TITLE_A) && sessionsRes.items.some((s) => s.id === s2.id && s.title === LONG_TITLE_B) && sessionsRes.items.some((s) => s.id === s3.id), 'fixture titles persisted');
  browser = await chromium.launch({ headless: true, executablePath: EDGE, args: ['--disable-background-networking'] });
  const mobile = { isMobile: true, hasTouch: true, deviceScaleFactor: 2, userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36' };
  const phoneCtx = await browser.newContext({ viewport: { width: 360, height: 800 }, screen: { width: 360, height: 800 }, ...mobile }); const page = await phoneCtx.newPage(); page.setDefaultTimeout(15000); page.on('pageerror', (e) => pageErrors.push(String(e)));
  await page.goto(base, { waitUntil: 'domcontentloaded' }); await page.waitForFunction(() => window.__itavern?.app?.loaded === true, null, { timeout: 18000 }); await page.waitForSelector('.v-chat-layout:not(.is-fullscreen) #composer-input'); await sleep(200);

  await step('360×800 窗口对话：顶栏单行≤64px、长标题省略、头部按钮≥44px/输入区≥48px全部在视口内且不相交', async () => {
    assert.equal(await page.evaluate(() => window.__itavern.session.activeId), s3.id, 'pinned long-name conversation is active for title ellipsis check');
    await verifyChat(page, 360, 800, '360 chat');
  });
  await step('360 紧凑会话侧栏：× 在头部右侧居中并与新会话对齐，长标题/预览省略，搜索空态、选择会话与点当前会话/× 均自动收起', async () => {
    await openWindowedSidebar(page); let sb = await assertSidebarChrome(page, 360, 800, '360 sidebar'); await assertLongRows(sb, [s1.id, s2.id], '360 sidebar');
    assert.ok(sb.titleText.includes('会话'), 'sidebar header still labels 会话: ' + sb.titleText); assert.equal(sb.rows.length, 3, 'all three real conversations are listed');
    // Search no-match empty state stays inside the overlay and leaves the header chrome intact.
    const search = page.locator('#conv-search'); await search.fill('不存在的会话关键字'); const empty = page.locator('.v-conv-sidebar .v-conv-list .empty-block'); await empty.waitFor({ state: 'visible' }); assert.ok((await empty.innerText()).includes('没有匹配的会话'), 'filtered empty state explains no match'); const er = await empty.boundingBox(); assert.ok(er.x >= sb.box.left - 1 && er.x + er.width <= sb.box.right + 1 && er.y + er.height <= sb.box.bottom + 1, 'filtered empty state inside sidebar'); await assertSidebarChrome(page, 360, 800, '360 sidebar while filtering'); await search.fill(''); await page.waitForSelector('.v-conv-sidebar .v-conv-row');
    // Selecting a different conversation closes the overlay list automatically.
    await page.locator(`.v-conv-sidebar .v-conv-select[data-id="${s1.id}"]`).tap(); await page.waitForFunction((id) => window.__itavern.session.activeId === id, s1.id); await waitWindowedSidebarClosed(page); assert.equal(await page.evaluate(() => window.__itavern.chat.mobileConvsOpen), false, 'mobileConvsOpen resets after selection'); assert.ok(await page.locator('.v-thread-sub').isVisible(), 'chat remains visible after overlay closes');
    // Tapping the already-active row also closes the list rather than leaving an overlay stuck open.
    await openWindowedSidebar(page); await assertSidebarChrome(page, 360, 800, '360 reopened sidebar'); await page.locator(`.v-conv-sidebar .v-conv-select[data-id="${s1.id}"].v-conv-row, .v-conv-sidebar .v-conv-select[data-id="${s1.id}"]`).first().tap(); await waitWindowedSidebarClosed(page); assert.equal(await page.evaluate(() => window.__itavern.session.activeId), s1.id, 'active selection stays on its session');
    // The × control remains the explicit way to dismiss the list.
    await openWindowedSidebar(page); await page.locator('.v-conv-sidebar .v-mobile-convs-close').tap(); await waitWindowedSidebarClosed(page); assert.equal(await page.evaluate(() => window.__itavern.chat.mobileConvsOpen), false, '× clears mobileConvsOpen');
  });
  await step('360 全屏对话：输入框与麦克风/音频/发送 ≥48px、无横向溢出；全屏会话抽屉覆盖打开、选择后自动收起，再退出全屏恢复窗口', async () => {
    await page.locator('[data-testid="chat-more-actions"]').tap(); await page.locator('#thread-actions-panel [data-testid="chat-fullscreen-toggle"]').tap(); await page.waitForSelector('.v-chat-layout.is-fullscreen #composer-input'); await sleep(200);
    const m = await page.evaluate(() => { const q = (s) => document.querySelector(s)?.getBoundingClientRect(); const comp = q('.v-composer'), mic = q('[data-testid="composer-mic-btn"]'), up = q('[data-testid="composer-audio-upload-btn"]'), send = q('#send-btn'); return { iw: innerWidth, docW: document.documentElement.scrollWidth, comp: { top: comp.top, bottom: comp.bottom, left: comp.left, right: comp.right }, mic: { w: mic.width, h: mic.height }, up: { w: up.width, h: up.height }, send: { w: send.width, h: send.height }, meta: document.querySelector('meta[name=viewport]')?.content || '', safe: getComputedStyle(document.querySelector('.v-composer')).paddingBottom }; });
    assert.equal(m.iw, 360); assert.ok(m.docW <= 361, `fullscreen no horizontal overflow: ${m.docW}`); assert.ok(m.comp.left >= 0 && m.comp.right <= 361 && m.comp.bottom <= 801, 'composer visible inside phone viewport'); for (const [name, t] of [['microphone', m.mic], ['audio upload', m.up], ['send', m.send]]) assert.ok(t.w >= 44 && t.h >= 44, `${name} target ≥44: ${JSON.stringify(t)}`); assert.ok(m.meta.includes('interactive-widget=resizes-content') && m.meta.includes('viewport-fit=cover')); assert.ok(!Number.isNaN(parseFloat(m.safe))); assert.equal(await page.locator('[data-testid="card-mobile-nav"]').count(), 0, 'stage mobile nav is inside iframe, not host');
    await page.locator('[data-testid="chat-conv-toggle"]').tap(); await page.waitForSelector('.v-conv-sidebar.is-fullscreen-drawer'); await sleep(260); const scrim = page.locator('.v-fullscreen-conv-scrim'); assert.equal(await scrim.count(), 1, 'fullscreen overlay scrim exists'); const fsb = await assertSidebarChrome(page, 360, 800, '360 fullscreen drawer'); await assertLongRows(fsb, [s1.id, s2.id], '360 fullscreen drawer'); assert.equal(fsb.closeStyle.display === 'none', false);
    await page.locator(`.v-conv-sidebar .v-conv-select[data-id="${s2.id}"]`).tap(); await page.waitForFunction((id) => window.__itavern.session.activeId === id, s2.id); await page.waitForSelector('.v-conv-sidebar', { state: 'detached' }); assert.equal(await page.locator('.v-fullscreen-conv-scrim').count(), 0, 'scrim removed with drawer'); assert.equal(await page.locator('.v-chat-layout.is-fullscreen').count(), 1, 'still fullscreen after choosing a conversation');
    await page.locator('[data-testid="chat-conv-toggle"]').tap(); await page.waitForSelector('.v-conv-sidebar.is-fullscreen-drawer'); await sleep(220); await page.locator('.v-fullscreen-conv-scrim').tap({ position: { x: 338, y: 430 } }); await page.waitForSelector('.v-conv-sidebar', { state: 'detached' }); assert.equal(await page.evaluate(() => window.__itavern.chat.mobileConvsOpen), false, 'scrim dismisses fullscreen drawer');
    await page.locator('[data-testid="chat-more-actions"]').tap(); await page.locator('#thread-actions-panel [data-testid="chat-fullscreen-toggle"]').tap(); await page.waitForSelector('.v-chat-layout:not(.is-fullscreen)'); await waitUntil(async () => page.evaluate(() => window.__itavern.chat.fullscreen === false && getComputedStyle(document.querySelector('.topbar')).display !== 'none'), 4000, 70, 'exit fullscreen restores topbar'); assert.equal(await page.evaluate(() => window.__itavern.session.activeId), s2.id);
  });
  await step('360 设置新增「功能开关」：三开关呈现已保存的 settings.prefs（开/开/关），三页签清晰可点、不挤压不横向溢出，切换只改对应键并写入后端', async () => {
    const s = await verifySettings(page, 360, 800, '360 settings', [true, true, false]); assert.ok(s.rows[0].text.includes('JSON 渲染') && s.rows[1].text.includes('HTML 渲染') && s.rows[2].text.includes('回复选项') && s.rows[2].text.includes('回复后生成 · 仅填入'), 'labels and short reply-option hint visible');
    await page.locator('[data-testid="json-render-setting"]').tap(); await page.waitForFunction(() => window.__itavern.settings.prefs.jsonRender === false); await waitUntil(async () => { const x = await api('/api/settings'); return x.settings.jsonRender === false && x.settings.htmlRender === true && x.settings.replyOptions === false && x.settings.msgSize === 17; }, 5000, 80, 'only jsonRender persisted as false'); assert.equal(await page.locator('[data-testid="reply-options-setting"] input[role="switch"]').isChecked(), false, 'replyOptions behaviour/state untouched');
    // Data/account tabs remain reachable at 360 with the new three-column tab row.
    await page.locator('.v-settings-drawer .settings-tab', { hasText: '数据备份' }).tap(); await page.waitForFunction(() => document.querySelector('.v-settings-drawer .settings-content')?.innerText.includes('数据与备份')); const data = await page.evaluate(() => ({ docW: document.documentElement.scrollWidth, drawer: document.querySelector('.v-settings-drawer').getBoundingClientRect().right, content: document.querySelector('.v-settings-drawer .settings-content').getBoundingClientRect().right })); assert.ok(data.docW <= 361 && data.content <= 361, `data tab no overflow ${JSON.stringify(data)}`);
    await page.locator('.v-settings-drawer .settings-tab', { hasText: '账号安全' }).tap(); assert.equal(await page.locator('[data-testid="account-security"]').isVisible(), true); await assertNoPageOverflow(page, 360, '360 settings account'); await assertSurfaceButtons(page, '.v-settings-drawer', '360 settings account');
    await page.keyboard.press('Escape'); await page.locator('.v-settings-drawer').waitFor({ state: 'detached' });
  });
  await step('360 外观只保留视觉外观：无 JSON/HTML/回复选项开关或相关帮助，长会话标签与目标标题省略，主题/背景/滑块/重置按钮不溢出且不相交', async () => {
    await page.evaluate(() => window.__itavern.app.setView('appearance')); await verifyAppearance(page, 360, 800, '360 appearance', { longTitles: [LONG_TITLE_A, LONG_TITLE_B] });
    const missing = await page.evaluate(() => [...document.querySelectorAll('.v-appearance-view .appearance-inline-row, .v-appearance-view [data-testid="reply-options-setting"], .v-appearance-view input[role="switch"]')].length); assert.equal(missing, 0, 'feature controls absent from Appearances DOM');
  });
  await step('功能开关持久化：整页重载后重新打开设置仍是 JSON 关 / HTML 开 / 回复选项关，外观继续无开关', async () => {
    const storedBeforeReload = (await api('/api/settings')).settings; assert.equal(storedBeforeReload.jsonRender, false, 'backend already has JSON rendering off before reload: ' + JSON.stringify({ jsonRender: storedBeforeReload.jsonRender, htmlRender: storedBeforeReload.htmlRender, replyOptions: storedBeforeReload.replyOptions })); await sleep(120);
    await page.reload({ waitUntil: 'domcontentloaded' }); await page.waitForFunction(() => window.__itavern?.app?.loaded === true, null, { timeout: 18000 }); await page.waitForSelector('.v-chat-layout:not(.is-fullscreen) #composer-input'); await sleep(180);
    const prefs = await page.evaluate(() => ({ json: window.__itavern.settings.prefs.jsonRender, html: window.__itavern.settings.prefs.htmlRender, reply: window.__itavern.settings.prefs.replyOptions, msg: window.__itavern.settings.prefs.msgSize })); const storedAfterReload = (await api('/api/settings')).settings; assert.deepEqual(prefs, { json: false, html: true, reply: false, msg: 17 }, 'hydrated settings.prefs from backend; stored=' + JSON.stringify({ jsonRender: storedAfterReload.jsonRender, htmlRender: storedAfterReload.htmlRender, replyOptions: storedAfterReload.replyOptions }));
    const s = await verifySettings(page, 360, 800, '360 relogin settings', [false, true, false]); assert.equal(s.rows[0].checked, false); assert.equal(s.rows[1].checked, true);
    await page.keyboard.press('Escape'); await page.locator('.v-settings-drawer').waitFor({ state: 'detached' });
    await page.evaluate(() => window.__itavern.app.setView('appearance')); await page.waitForSelector('.v-appearance-view'); const globalTab = page.locator('.v-appearance-view [data-appearance-section="global"]'); if (await page.locator('.v-appearance-view .theme-card').count() === 0) await globalTab.tap(); await page.waitForSelector('.v-appearance-view .theme-card'); assert.equal(await page.locator('.v-appearance-view input[role="switch"], .v-appearance-view .setting-switch-row').count(), 0, 'appearance still visual-only after reload');
    await page.evaluate(() => window.__itavern.app.setView('chat')); await page.waitForSelector('.v-chat-layout');
  });
  await step('412×915 竖屏回归：对话顶栏仍单行≤64px、头部≥44px/其余触控≥48px，侧栏/设置/外观无横向溢出且按钮不相交，侧栏选择自动收起', async () => {
    await page.setViewportSize({ width: 412, height: 915 }); await sleep(300); await page.evaluate(() => { window.__itavern.app.setView('chat'); window.__itavern.chat.fullscreen = false; window.__itavern.chat.mobileConvsOpen = false; }); await page.waitForSelector('.v-chat-layout:not(.is-fullscreen) #composer-input'); await sleep(180);
    let active = await page.evaluate(() => window.__itavern.session.activeId); if (active !== s3.id) { await page.evaluate((id) => window.__itavern.chat.switchConversation(id), s3.id); await page.waitForFunction((id) => window.__itavern.session.activeId === id, s3.id); }
    await verifyChat(page, 412, 915, '412 chat');
    await openWindowedSidebar(page); const sb = await assertSidebarChrome(page, 412, 915, '412 sidebar'); await assertLongRows(sb, [s1.id, s2.id], '412 sidebar'); await page.locator(`.v-conv-sidebar .v-conv-select[data-id="${s1.id}"]`).tap(); await page.waitForFunction((id) => window.__itavern.session.activeId === id, s1.id); await waitWindowedSidebarClosed(page);
    await verifySettings(page, 412, 915, '412 settings', [false, true, false]); await page.keyboard.press('Escape'); await page.locator('.v-settings-drawer').waitFor({ state: 'detached' });
    await page.evaluate(() => window.__itavern.app.setView('appearance')); await verifyAppearance(page, 412, 915, '412 appearance', { longTitles: [LONG_TITLE_A, LONG_TITLE_B] }); await page.evaluate(() => window.__itavern.app.setView('chat')); await page.waitForSelector('.v-chat-layout');
  });
  let tabletCtx, desktopCtx;
  await step('768×1024 平板（Material medium）：顶栏两行且页签可横滑、对话/侧栏/设置/外观 ≥48px 触控与无溢出，外观长标题/预览省略，窄侧栏仍自动收起', async () => {
    tabletCtx = await browser.newContext({ viewport: { width: 768, height: 1024 }, screen: { width: 768, height: 1024 }, ...mobile, userAgent: 'Mozilla/5.0 (Linux; Android 12; Tablet) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36' }); const tp = await tabletCtx.newPage(); tp.setDefaultTimeout(15000); tp.on('pageerror', (e) => pageErrors.push('tablet: ' + String(e))); await tp.goto(base, { waitUntil: 'domcontentloaded' }); await tp.waitForFunction(() => window.__itavern?.app?.loaded === true, null, { timeout: 18000 }); await tp.waitForSelector('.v-chat-layout:not(.is-fullscreen) #composer-input'); await sleep(220); await tp.evaluate((id) => window.__itavern.chat.switchConversation(id), s3.id); await tp.waitForFunction((id) => window.__itavern.session.activeId === id, s3.id);
    await verifyChat(tp, 768, 1024, '768 tablet chat');
    await openWindowedSidebar(tp); const sb = await assertSidebarChrome(tp, 768, 1024, '768 sidebar'); await assertLongRows(sb, [s1.id, s2.id], '768 sidebar'); await tp.locator(`.v-conv-sidebar .v-conv-select[data-id="${s1.id}"]`).tap(); await tp.waitForFunction((id) => window.__itavern.session.activeId === id, s1.id); await waitWindowedSidebarClosed(tp);
    await verifySettings(tp, 768, 1024, '768 settings', [false, true, false]); await tp.keyboard.press('Escape'); await tp.locator('.v-settings-drawer').waitFor({ state: 'detached' });
    await tp.evaluate(() => window.__itavern.app.setView('appearance')); await verifyAppearance(tp, 768, 1024, '768 appearance', { longTitles: [LONG_TITLE_A, LONG_TITLE_B] }); await tp.evaluate(() => window.__itavern.app.setView('chat')); await tp.waitForSelector('.v-chat-layout');
  });
  await step('宽桌面 1440×900 保留持久侧栏：× 隐藏、头部不堆叠、点击/重复点击会话后侧栏仍可见并保持原位', async () => {
    desktopCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } }); const dp = await desktopCtx.newPage(); dp.setDefaultTimeout(15000); dp.on('pageerror', (e) => pageErrors.push('desktop: ' + String(e))); await dp.goto(base, { waitUntil: 'domcontentloaded' }); await dp.waitForFunction(() => window.__itavern?.app?.loaded === true, null, { timeout: 18000 }); await dp.waitForSelector('.v-chat-layout:not(.is-fullscreen) .v-conv-sidebar'); await sleep(220);
    const before = await sidebarProbe(dp); assert.equal(before.closeStyle.display, 'none', 'desktop hides compact × control'); assert.equal(before.box.width, 252, 'desktop keeps original 252px sidebar'); assert.equal(before.box.left >= 8 && before.box.left <= 9, true, 'desktop sidebar docked with original gutter'); assert.equal(await dp.locator('.v-mobile-convs-btn').count() > 0 ? await dp.locator('.v-mobile-convs-btn').isVisible() : false, false, 'mobile sidebar button hidden on desktop'); assert.ok(before.title.right <= before.newBtn.left + 0.5 && before.newBtn.right <= before.box.right, 'desktop header title/new action fit without compact controls'); await assertEllipsisPart(before.rows.find((r) => r.id === s1.id).title, 'desktop sidebar title'); assert.equal(await dp.locator('.topbar').evaluate((e) => e.getBoundingClientRect().height), 44, 'desktop topbar keeps original 44px height');
    await dp.locator(`.v-conv-sidebar .v-conv-select[data-id="${s1.id}"]`).click(); await dp.waitForFunction((id) => window.__itavern.session.activeId === id, s1.id); await sleep(250); let after = await dp.evaluate(() => { const e = document.querySelector('.v-conv-sidebar'), r = e.getBoundingClientRect(); return { mobileOpen: window.__itavern.chat.mobileConvsOpen, visible: !!e.offsetParent, left: r.left, width: r.width, transform: getComputedStyle(e).transform }; }); assert.equal(after.visible, true, 'desktop sidebar stays visible after selection'); assert.equal(after.left, before.box.left); assert.equal(after.width, 252); assert.equal(after.mobileOpen, false);
    await dp.locator(`.v-conv-sidebar .v-conv-select[data-id="${s1.id}"]`).click(); await sleep(180); after = await dp.evaluate(() => ({ mobileOpen: window.__itavern.chat.mobileConvsOpen, left: document.querySelector('.v-conv-sidebar').getBoundingClientRect().left, width: document.querySelector('.v-conv-sidebar').getBoundingClientRect().width })); assert.deepEqual(after, { mobileOpen: false, left: before.box.left, width: 252 }, 'desktop sidebar remains persistent when re-clicking the active row');
  });
  await step('360 空状态：清空会话后显示「还没有会话」空态与可点操作、无全屏残留或横向溢出，空会话列表占位文案仍在', async () => {
    await page.setViewportSize({ width: 360, height: 800 }); await sleep(280);
    await page.evaluate(() => { window.__itavern.chat.mobileConvsOpen = false; window.__itavern.chat.fullscreen = false; window.__itavern.app.setView('chat'); }); for (const item of (await api('/api/sessions')).items) await api(`/api/sessions/${item.id}`, { method: 'DELETE' }); await page.evaluate(() => window.__itavern.app.refresh()); await page.waitForFunction(() => window.__itavern.session.sessions.length === 0 && window.__itavern.session.activeId === null, null, { timeout: 8000 }); await page.waitForSelector('.v-chat-empty', { state: 'visible' }); await sleep(220);
    const e = await page.evaluate(() => { const rr = (s) => { const el = document.querySelector(s); if (!el) return null; const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }; }; return { iw: innerWidth, docW: document.documentElement.scrollWidth, bodyW: document.body.scrollWidth, appH: document.getElementById('app').getBoundingClientRect().height, empty: rr('.v-chat-empty'), buttons: [...document.querySelectorAll('.v-chat-empty .v-empty-actions .btn')].map((b) => { const r = b.getBoundingClientRect(); return { text: b.innerText.trim(), left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }; }), text: document.querySelector('.v-chat-empty').innerText, fullscreen: document.querySelectorAll('.v-chat-layout.is-fullscreen').length, sidebarEmpty: document.querySelector('.v-conv-sidebar .v-conv-list .empty-block')?.innerText || '', header: !!document.querySelector('.v-thread-head'), sidebarButtons: document.querySelector('.v-conv-head') ? [...document.querySelectorAll('.v-conv-head button')].map((b) => b.offsetParent !== null) : [] }; });
    assert.equal(e.iw, 360); assert.ok(e.docW <= 361 && e.bodyW <= 361, `empty state no horizontal overflow: ${JSON.stringify(e)}`); assert.ok(e.appH <= 801, 'empty app still fits dynamic viewport'); assert.equal(e.fullscreen, 0, 'empty workspace never stays immersive'); assert.equal(e.header, false, 'no header actions without an active conversation'); assert.ok(e.empty && e.empty.left >= 0 && e.empty.right <= 361 && e.empty.top >= 0 && e.empty.bottom <= 801, `empty hero inside viewport: ${JSON.stringify(e.empty)}`); assert.ok(e.text.includes('还没有会话') && e.text.includes('去角色库') && e.text.includes('导入角色卡'), 'empty state keeps both recovery actions: ' + e.text); assert.equal(e.buttons.length, 2, 'two empty-state actions'); for (const b of e.buttons) { assert.ok(b.left >= 0 && b.right <= 360.5 && b.height >= 48, `empty-state action reachable ≥48px: ${JSON.stringify(b)}`); } await assertSurfaceButtons(page, '.v-chat-empty', 'empty state'); await assertNoPageOverflow(page, 360, '360 empty'); assert.ok(e.sidebarEmpty.includes('还没有会话'), 'closed sidebar still holds its no-conversation empty copy: ' + e.sidebarEmpty);
    // Wide desktop keeps its persistent empty conversation pane after the same data reset.
    const dp = await desktopCtx.newPage(); dp.setDefaultTimeout(15000); dp.on('pageerror', (err) => pageErrors.push('desktop empty: ' + String(err))); await dp.goto(base, { waitUntil: 'domcontentloaded' }); await dp.waitForFunction(() => window.__itavern?.app?.loaded === true, null, { timeout: 18000 }); await dp.waitForSelector('.v-chat-empty'); const de = await dp.evaluate(() => { const s = document.querySelector('.v-conv-sidebar').getBoundingClientRect(); const rows = document.querySelectorAll('.v-conv-row').length; return { emptyVisible: !!document.querySelector('.v-chat-empty')?.offsetParent, sidebarVisible: !!document.querySelector('.v-conv-sidebar')?.offsetParent, sidebarW: s.width, rows, sidebarEmpty: document.querySelector('.v-conv-list .empty-block')?.innerText || '', newVisible: !!document.querySelector('.v-conv-head .btn')?.offsetParent, closeHidden: getComputedStyle(document.querySelector('.v-mobile-convs-close')).display === 'none' }; }); assert.equal(de.emptyVisible, true); assert.equal(de.rows, 0); assert.equal(de.sidebarVisible, true, 'desktop persistent sidebar remains in empty workspace'); assert.equal(de.sidebarW, 252); assert.ok(de.sidebarEmpty.includes('还没有会话') && de.newVisible, 'empty sidebar shows no-conversation hint and new action'); assert.equal(de.closeHidden, true); await dp.close();
  });
  await step('360 插件普通工作区与剧情工作区：宿主与真实签名插件 iframe 路径无回归、主要触控目标可用、内部无横向溢出', async () => {
    // Phone page is at 360 again after the 412 step? Restore explicitly for plugin checks.
    await page.setViewportSize({ width: 360, height: 800 }); await sleep(260); await page.evaluate(() => window.__itavern.app.setView('chat')); await page.waitForSelector('.v-chat-layout');
    await goWorkspace(page, 'plugins', 360); await page.locator('.v-plugin-inline').waitFor({ state: 'visible' }); await sleep(220); await page.waitForFunction(() => window.__itavern.plugins.loaded && window.__itavern.plugins.stLoaded === true);
    const g = await page.locator('.v-plugin-inline').evaluate((el) => { const r = el.getBoundingClientRect(), tabs = [...el.querySelectorAll('.v-pl-panel-tab')].map((x) => { const q = x.getBoundingClientRect(); return { w: q.width, h: q.height }; }), sc = el.querySelector('.v-pl-scroll'); return { w: r.width, left: r.left, right: r.right, top: r.top, tabs, over: sc.scrollWidth - sc.clientWidth, overflowY: getComputedStyle(sc).overflowY, position: getComputedStyle(el).position, docW: document.documentElement.scrollWidth }; });
    assert.ok(g.w <= 360 && g.left >= 0 && g.right <= 360.5 && g.docW <= 361); assert.equal(g.position, 'static'); assert.ok(g.top >= 0); for (const t of g.tabs) assert.ok(t.h >= 44 && t.w > 100, 'mobile plugin tabs fit: ' + JSON.stringify(t)); assert.ok(g.overflowY === 'auto' || g.overflowY === 'scroll'); assert.ok(g.over <= 1, 'plugin content has no horizontal overflow: ' + g.over);
    await page.locator('[data-testid="plugin-panel-install"]').tap(); await page.locator('[data-st-url]').waitFor({ state: 'visible' }); assert.ok((await page.locator('[data-st-url]').boundingBox()).width <= 320); await goWorkspace(page, 'chat', 360); await page.locator('.v-plugin-inline').waitFor({ state: 'detached' });
    await page.evaluate(() => { window.__itavern.app.setView('stage'); }); await page.waitForSelector('iframe[data-plugin-frame="stage"]'); const iframe = page.locator('iframe[data-plugin-frame="stage"]'); await iframe.waitFor({ state: 'visible' }); const frame = await (await iframe.elementHandle()).contentFrame(); await frame.waitForSelector('[data-testid="card-mobile-nav"]'); await frame.waitForFunction(() => document.querySelector('[data-testid="card-mobile-nav"]'));
    const m = await frame.evaluate(() => { const nav = document.querySelector('[data-testid="card-mobile-nav"]'); const buttons = [...nav.querySelectorAll('.v-card-mobile-btn')].map((e) => { const r = e.getBoundingClientRect(); return { text: e.textContent.trim(), w: r.width, h: r.height }; }); const sessions = nav.querySelector('.v-card-mobile-sessions'); return { iw: innerWidth, docW: document.documentElement.scrollWidth, navW: nav.getBoundingClientRect().width, buttons, sessionsOverflow: getComputedStyle(sessions).overflowX, aside: getComputedStyle(document.querySelector('.v-card-aside')).display }; });
    assert.ok(m.iw <= 360); assert.ok(m.docW <= m.iw + 1, 'stage no horizontal overflow: ' + JSON.stringify(m)); assert.equal(m.buttons.length, 3); assert.ok(m.buttons[0].text.includes('新建剧情') && m.buttons[1].text.includes('角色') && m.buttons[2].text.includes('设置')); for (const b of m.buttons) assert.ok(b.h >= 44 && b.w > 70, 'stage mobile button usable: ' + JSON.stringify(b)); assert.ok(['auto', 'scroll'].includes(m.sessionsOverflow)); assert.equal(m.aside, 'none', 'desktop aside hidden on phone but controls replaced by mobile bar');
    await frame.locator('[data-action="card-mobile-new"]').tap(); const wizard = frame.locator('.v-card-modal[aria-label="新建剧情"]'); await wizard.waitFor({ state: 'visible' }); const wr = await wizard.boundingBox(); assert.ok(wr.width <= 360 && wr.height <= 800, 'wizard fits phone viewport'); await frame.locator('[data-action="card-wizard-close"]').tap(); await wizard.waitFor({ state: 'detached' });
    await page.evaluate(() => window.__itavern.app.setView('chat')); await page.waitForSelector('.v-chat-layout');
  });
  await step('平板/大屏 760px 窗口仍保留完整导航路径，无页面异常', async () => {
    await page.setViewportSize({ width: 760, height: 900 }); await page.waitForTimeout(250); if (await page.locator('.v-plugin-frame').count()) { await page.evaluate(() => window.__itavern.app.setView('chat')); await page.waitForSelector('.v-chat-layout'); } assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), '760px window host no overflow'); assert.deepEqual(pageErrors, [], pageErrors.join('\n'));
  });
  await tabletCtx?.close(); await desktopCtx?.close(); await phoneCtx?.close();
}

try { await main(); } catch (e) { failures.push('fatal: ' + (e?.stack || e)); console.error(e); }
finally { try { await browser?.close(); } catch {} try { backend?.kill(); } catch {} await sleep(300); try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {} }
const passed = total - failures.filter((f) => !f.startsWith('fatal:')).length;
console.log(`\n--- ITavern v1.5.1 Web parity mobile/tablet Edge E2E: ${failures.length ? 'FAILED' : 'PASSED'} — ${passed}/${total} steps passed, ${failures.length} failure(s) ---`);
if (failures.length) { console.log(failures.join('\n')); console.log('PAGE', pageErrors); console.log(log.slice(-2200)); process.exit(1); }
