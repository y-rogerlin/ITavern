#!/usr/bin/env node
/** v3.1.2 real Edge: non-image brand, centered backstage icons, character-named sessions/preserved previews, password lifecycle. */
import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import net from 'node:net';
import { pbkdf2Sync, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process'; import { fileURLToPath } from 'node:url'; import { chromium } from 'playwright-core';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EDGE = [process.env.BROWSER_PATH, 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].filter(Boolean).find((p) => fs.existsSync(p));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'itavern-ui-polish-')); let backend, browser, base = '', log = '';
const failures = []; const pageErrors = []; const consoleErrors = [];
async function waitUntil(fn, timeout = 12000, interval = 60, label = 'condition') { const end = Date.now() + timeout; let last; while (Date.now() < end) { try { last = await fn(); if (last) return last; } catch (e) { last = e; } await sleep(interval); } throw new Error(`Timeout waiting for ${label}: ${last?.message || last}`); }
async function step(name, fn) { try { await fn(); console.log('  ✓ ' + name); } catch (err) { failures.push(name + ': ' + err.message); console.log('  ✗ ' + name + '\n    ' + String(err.stack || err).split('\n').slice(0, 6).join('\n    ')); } }
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); s.on('error', rej); });

async function main() {
  if (!EDGE) throw new Error('No Edge executable');
  const salt = randomBytes(16); const username = 'polish-admin-' + randomBytes(3).toString('hex'); const oldPassword = randomBytes(18).toString('base64url'); const newPassword = 'NewTemp!Pass2026';
  const authFile = path.join(tempDir, 'auth.json');
  fs.writeFileSync(authFile, JSON.stringify({ username, salt: salt.toString('hex'), iterations: 120000, password_hash: pbkdf2Sync(oldPassword, salt, 120000, 32, 'sha256').toString('hex'), keep: 'metadata' }), { mode: 0o600 });
  const port = await freePort(); base = `http://127.0.0.1:${port}`;
  backend = spawn(process.env.PYTHON || 'python', ['-m', 'backend.main', '--host', '127.0.0.1', '--port', String(port), '--data-dir', path.join(tempDir, 'data'), '--site-dir', path.join(ROOT, 'dist')], { cwd: ROOT, env: { ...process.env, LIN_TAVERN_AUTH_REQUIRED: '1', LIN_TAVERN_AUTH_FILE: authFile, LIN_TAVERN_LOGIN_PAGE: path.join(ROOT, 'deploy', 'login.html'), LIN_TAVERN_CHAT_MEDIA_WORKER: '0', LIN_TAVERN_STAGE_MAINTENANCE: '0', PYTHONIOENCODING: 'utf-8' }, stdio: ['ignore', 'pipe', 'pipe'] });
  backend.stderr.on('data', (d) => { log += d; }); backend.stdout.on('data', (d) => { log += d; });
  await waitUntil(async () => (await fetch(base + '/api/health')).ok, 16000, 100, 'auth-enabled backend');
  browser = await chromium.launch({ headless: true, executablePath: EDGE, args: ['--disable-background-networking'] });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } }); const page = await context.newPage(); page.setDefaultTimeout(12000);
  page.on('pageerror', (e) => pageErrors.push(String(e))); page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  const login = async (password) => { await page.locator('#login-username').fill(username); await page.locator('#login-password').fill(password); await page.locator('#login-form button[type=submit]').click(); };
  await page.goto(base + '/login'); await page.waitForSelector('#login-form'); await login(oldPassword);
  await waitUntil(async () => await page.locator('.v-chat-layout').count() === 1, 16000, 80, 'logged-in workspace');
  await page.evaluate(async () => {
    const call = async (url, method, body) => { const r = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); if (!r.ok) throw new Error(url + ' ' + r.status + ' ' + await r.text()); return r.json(); };
    const c = await call('/api/characters', 'POST', { id: 'polish-qingxi', name: '晴汐', description: '雨夜里的旧友。', firstMes: '来啦。', bookIds: [], tags: [] });
    const s = await call('/api/sessions', 'POST', { charId: c.id, title: '新会话' });
    await call('/api/sessions/' + s.id + '/messages', 'POST', { id: 'polish-u1', sequence: 1, role: 'user', candidates: ['没有'], activeSwipe: 0 });
    await call('/api/sessions/' + s.id + '/messages', 'POST', { id: 'polish-a1', sequence: 2, role: 'assistant', candidates: ['行，那就不聊聊烦心事了。我这边刚泡了杯茶。'], activeSwipe: 0 });
    await window.__itavern.app.refresh();
  });

  await step('会话标题使用角色卡名「晴汐」，最新消息仍作为小字预览，消息内不贴新会话占位', async () => {
    await page.waitForSelector('.v-chat-layout:not(.is-fullscreen) .v-conv-sidebar');
    assert.equal(await page.locator('#app.is-chat-immersive').count(), 0, 'desktop workspace opens windowed by default');
    await page.waitForSelector('.v-conv-row .v-conv-title'); await waitUntil(async () => (await page.locator('.v-conv-title').innerText()).includes('晴汐'), 7000, 70, 'character-named session');
    assert.equal((await page.locator('.v-conv-title').allInnerTexts()).join('|'), '晴汐'); assert.equal(await page.locator('.v-conv-preview').innerText(), '行，那就不聊聊烦心事了。我这边刚泡了杯茶。');
    const stored = await page.evaluate(async () => (await (await fetch('/api/sessions')).json()).items[0]); assert.equal(stored.title, '晴汐'); assert.match(stored.preview, /泡了杯茶/);
    assert.equal(await page.locator('.v-conv-sidebar').isVisible(), true, 'normal conversation sidebar stays docked instead of behaving like a fullscreen drawer');
  });

  await step('左上角只保留 ITavern 文字，无方形图标/位图；会话侧栏与聊天主框为直角矩形外框', async () => {
    await page.waitForSelector('.v-chat-layout:not(.is-fullscreen)'); await page.waitForFunction(() => getComputedStyle(document.querySelector('.topbar')).display !== 'none');
    assert.equal(await page.locator('.brand img, .brand svg, .brand-mark, .brand-glyph').count(), 0, 'brand has no square icon or image'); assert.equal((await page.locator('.brand').innerText()).trim(), 'ITavern'); assert.equal(await page.locator('.brand-name').innerText(), 'ITavern');
    const frames = await page.evaluate(() => Object.fromEntries(['.v-conv-sidebar', '.v-thread', '.v-composer-inner', '.v-message'].map((sel) => { const el = document.querySelector(sel), s = getComputedStyle(el); return [sel, { top: s.borderTopLeftRadius, bottom: s.borderBottomLeftRadius, right: s.borderTopRightRadius, width: el.getBoundingClientRect().width }]; })));
    assert.equal(frames['.v-conv-sidebar'].top, '0px', 'conversation sidebar outer frame is square'); assert.equal(frames['.v-conv-sidebar'].bottom, '0px'); assert.equal(frames['.v-thread'].top, '0px', 'chat main frame is square'); assert.equal(frames['.v-thread'].right, '0px'); assert.notEqual(frames['.v-composer-inner'].top, '0px', 'inner composer styling is preserved'); assert.notEqual(frames['.v-message'].top, '0px', 'message bubbles keep their own styling');
    await page.screenshot({ path: path.join(ROOT, 'screenshots', 'v1.3.5-square-chat-brand.png') });
  });

  await step('对话后台头部刷新与关闭按钮同高、等圆、 flex 居中且无 padding/line-height 偏移', async () => {
    await page.locator('[data-testid="chat-backstage-toggle"]').click(); const drawer = page.locator('[data-testid="chat-backstage"]'); await drawer.waitFor({ state: 'visible' });
    const icons = await drawer.locator('.v-chat-bs-head-actions .v-chat-bs-icon').evaluateAll((els) => els.map((el) => { const r = el.getBoundingClientRect(), s = getComputedStyle(el); return { text: el.textContent.trim(), x: r.x, y: r.y, w: r.width, h: r.height, display: s.display, align: s.alignItems, justify: s.justifyContent, padding: s.padding, lineHeight: s.lineHeight }; }));
    assert.equal(icons.length, 2); assert.equal(icons[0].text, '↻'); assert.equal(icons[1].text, '×'); for (const i of icons) { assert.deepEqual([i.w, i.h], [31, 31]); assert.ok(['flex', 'inline-flex'].includes(i.display)); assert.equal(i.align, 'center'); assert.equal(i.justify, 'center'); assert.equal(i.padding, '0px'); } assert.equal(icons[0].y, icons[1].y); assert.equal(icons[1].x - icons[0].x, 39);
    await page.screenshot({ path: path.join(ROOT, 'screenshots', 'v3.1.2-backstage-aligned.png') }); await page.keyboard.press('Escape'); await drawer.waitFor({ state: 'hidden' });
  });

  await step('设置新增账号安全：客户端与服务端均拒绝错误/弱密码，原认证文件与现有会话未受影响', async () => {
    await page.locator('.topbar button[title="设置"]').click(); const drawer = page.locator('.v-settings-drawer'); await drawer.waitFor({ state: 'visible' }); const tabs = await drawer.locator('.settings-tab').allInnerTexts(); assert.deepEqual(tabs, ['功能开关', '数据备份', '账号安全']); assert.equal(await drawer.locator('[data-testid="feature-switches"] input[role="switch"]').count(), 3); await drawer.locator('.settings-tab', { hasText: '账号安全' }).click();
    const form = drawer.locator('[data-testid="change-password-form"]'); await form.waitFor({ state: 'visible' }); const formText = await form.innerText(); assert.ok(formText.includes('改密后所有设备需重新登录'), 'visible copy warns that password change signs out devices: ' + formText); const safetyTip = form.locator('.help-tip-btn').first(); await safetyTip.click(); const safetyPop = page.locator('.help-tip-pop'); await safetyPop.waitFor({ state: 'visible' }); const safetyText = await safetyPop.innerText(); assert.ok(safetyText.includes('所有登录会话立即失效') && safetyText.includes('包括当前页面'), 'inline help keeps the session-invalidation scope: ' + safetyText); await safetyTip.click(); await safetyPop.waitFor({ state: 'detached' });
    const before = fs.readFileSync(authFile, 'utf8'); await page.locator('[data-testid="current-password"]').fill(oldPassword); await page.locator('[data-testid="new-password"]').fill('short'); await page.locator('[data-testid="confirm-new-password"]').fill('short'); await page.locator('[data-testid="change-password-submit"]').click(); assert.ok((await drawer.locator('[data-testid="password-change-error"]').innerText()).includes('至少需要 8 个字符'));
    await page.locator('[data-testid="new-password"]').fill(newPassword); await page.locator('[data-testid="confirm-new-password"]').fill(newPassword + 'x'); await page.locator('[data-testid="change-password-submit"]').click(); assert.ok((await drawer.locator('[data-testid="password-change-error"]').innerText()).includes('不一致'));
    await page.locator('[data-testid="current-password"]').fill('wrong-current-pass'); await page.locator('[data-testid="confirm-new-password"]').fill(newPassword); await page.locator('[data-testid="change-password-submit"]').click(); await waitUntil(async () => (await drawer.locator('[data-testid="password-change-error"]').innerText()).includes('当前密码不正确'), 5000, 60, 'backend rejected wrong current password');
    assert.equal(fs.readFileSync(authFile, 'utf8'), before); assert.equal((await page.evaluate(async () => (await fetch('/api/bootstrap')).status)), 200, 'current session still valid after rejected change');
    await page.screenshot({ path: path.join(ROOT, 'screenshots', 'v3.1.2-account-security.png') });
  });

  await step('正确修改密码：哈希升级为随机盐 600k PBKDF2、字段保留、当前 Cookie 与其他会话全部失效并跳回登录页', async () => {
    // Create a second live session directly, to prove the change revokes cookies other than the active one.
    const second = await browser.newContext(); const p2 = await second.newPage(); await p2.goto(base + '/login'); await p2.locator('#login-username').fill(username); await p2.locator('#login-password').fill(oldPassword); await p2.locator('#login-form button[type=submit]').click(); await p2.waitForSelector('.v-chat-layout');
    await page.locator('[data-testid="current-password"]').fill(oldPassword); await page.locator('[data-testid="new-password"]').fill(newPassword); await page.locator('[data-testid="confirm-new-password"]').fill(newPassword); await page.locator('[data-testid="change-password-submit"]').click();
    await page.waitForSelector('#login-form'); assert.equal(new URL(page.url()).pathname, '/login'); assert.equal(await page.locator('.v-chat-layout').count(), 0, 'current browser logged out');
    await p2.reload(); await p2.waitForSelector('#login-form'); assert.equal(await p2.locator('.v-chat-layout').count(), 0, 'other live browser session revoked'); await second.close();
    const cfg = JSON.parse(fs.readFileSync(authFile, 'utf8')); assert.equal(cfg.keep, 'metadata'); assert.equal(cfg.username, username); assert.ok(cfg.iterations >= 600000); const oldSalt = salt.toString('hex'); assert.notEqual(cfg.salt, oldSalt); assert.equal(cfg.password_hash, pbkdf2Sync(newPassword, Buffer.from(cfg.salt, 'hex'), cfg.iterations, 32, 'sha256').toString('hex')); assert.ok(!JSON.stringify(cfg).includes(newPassword)); assert.ok(!JSON.stringify(cfg).includes(oldPassword));
  });

  await step('重新登录：旧密码被拒绝、新密码成功，原会话标题/预览仍保留', async () => {
    await login(oldPassword); await page.waitForSelector('.login-error'); assert.ok((await page.locator('.login-error').innerText()).includes('不正确')); assert.equal(new URL(page.url()).pathname, '/login');
    await page.locator('#login-username').fill(username); await page.locator('#login-password').fill(newPassword); await page.locator('#login-form button[type=submit]').click(); await page.waitForSelector('.v-chat-layout'); if (!(await page.locator('.v-conv-title').count())) await page.locator('[data-testid="chat-conv-toggle"]').click(); await waitUntil(async () => (await page.locator('.v-conv-title').allInnerTexts()).includes('晴汐'), 9000, 80, 'title after relogin'); assert.equal(await page.locator('.v-conv-preview').innerText(), '行，那就不聊聊烦心事了。我这边刚泡了杯茶。');
    assert.equal(pageErrors.length, 0, pageErrors.join('\n')); assert.equal(consoleErrors.filter((e) => !e.includes('401') && !e.includes('403') && !e.includes('Failed to load resource')).length, 0, consoleErrors.join('\n')); assert.ok(!log.includes(oldPassword) && !log.includes(newPassword), 'credentials never logged');
  });
}
try { await main(); } catch (err) { failures.push('fatal: ' + (err?.stack || err)); console.error(err); } finally { try { await browser?.close(); } catch {} try { backend?.kill(); } catch {} await sleep(250); try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {} }
console.log(`\n--- ITavern UI polish + password Edge E2E: ${failures.length ? 'FAILED' : '6/6 passed'} ---`);
if (failures.length) { console.log(failures.join('\n')); console.log('PAGE', pageErrors, 'CONSOLE', consoleErrors); console.log(log.slice(-2000)); process.exit(1); }
