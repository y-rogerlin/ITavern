#!/usr/bin/env node
/** Real Edge auth regression: anonymous/cached pages and revoked sessions must land on /login, never cached workspace UI. */
import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import net from 'node:net';
import { pbkdf2Sync, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process'; import { fileURLToPath } from 'node:url'; import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EDGE = [process.env.BROWSER_PATH, 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].filter(Boolean).find((p) => fs.existsSync(p));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'itavern-auth-redirect-'));
let backend, browser, base = '', log = '';
const failures = [];
async function waitUntil(fn, timeout = 12000, interval = 60, label = 'condition') { const end = Date.now() + timeout; let last; while (Date.now() < end) { try { last = await fn(); if (last) return last; } catch (e) { last = e; } await sleep(interval); } throw new Error(`Timeout waiting for ${label}: ${last?.message || last}`); }
async function step(name, fn) { try { await fn(); console.log('  ✓ ' + name); } catch (err) { failures.push(name + ': ' + err.message); console.log('  ✗ ' + name + '\n    ' + String(err.stack || err).split('\n').slice(0, 5).join('\n    ')); } }
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); s.on('error', rej); });

async function main() {
  if (!EDGE) throw new Error('No Edge executable');
  const salt = randomBytes(16); const username = 'temp-auth-' + randomBytes(4).toString('hex'); const password = randomBytes(20).toString('base64url');
  const authFile = path.join(tempDir, 'auth.json'); fs.writeFileSync(authFile, JSON.stringify({ username, salt: salt.toString('hex'), iterations: 120000, password_hash: pbkdf2Sync(password, salt, 120000, 32, 'sha256').toString('hex') }), { mode: 0o600 });
  const port = await freePort(); base = `http://127.0.0.1:${port}`;
  backend = spawn(process.env.PYTHON || 'python', ['-m', 'backend.main', '--host', '127.0.0.1', '--port', String(port), '--data-dir', path.join(tempDir, 'data'), '--site-dir', path.join(ROOT, 'dist')], { cwd: ROOT, env: { ...process.env, LIN_TAVERN_AUTH_REQUIRED: '1', LIN_TAVERN_AUTH_FILE: authFile, LIN_TAVERN_LOGIN_PAGE: path.join(ROOT, 'deploy', 'login.html'), LIN_TAVERN_CHAT_MEDIA_WORKER: '0', LIN_TAVERN_STAGE_MAINTENANCE: '0', PYTHONIOENCODING: 'utf-8' }, stdio: ['ignore', 'pipe', 'pipe'] });
  backend.stderr.on('data', (d) => { log += d; }); backend.stdout.on('data', (d) => { log += d; });
  await waitUntil(async () => (await fetch(base + '/api/health')).ok, 16000, 100, 'auth-enabled backend');

  await step('匿名 HTTP：根路径、index.html、深层路径与静态入口全部 302 到登录页，并显式 no-store', async () => {
    for (const [pathname, expected] of [['/', '/login?next=%2F'], ['/index.html', '/login?next=%2Findex.html'], ['/some/deep/link', '/login?next=%2Fsome%2Fdeep%2Flink']]) {
      const res = await fetch(base + pathname, { redirect: 'manual' }); assert.equal(res.status, 302, pathname); assert.equal(res.headers.get('location'), expected); assert.match(res.headers.get('cache-control') || '', /no-store/); const body = await res.text(); assert.equal(body, '', 'no protected HTML body on redirect');
    }
    for (const pathname of ['/api/bootstrap', '/api/plugins', '/api/chat/media?sessionId=x', '/api/chat/blocks?sessionId=x']) { const res = await fetch(base + pathname); assert.equal(res.status, 401); assert.match(res.headers.get('cache-control') || '', /no-store/); }
    const asset = path.join(ROOT, 'dist', 'assets'); const first = fs.readdirSync(asset).find((f) => f.endsWith('.js')); if (first) { const r = await fetch(base + '/assets/' + first); assert.equal(r.status, 401, 'anonymous JS assets are not served'); }
  });

  browser = await chromium.launch({ headless: true, executablePath: EDGE, args: ['--disable-background-networking'] });
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } }); const page = await context.newPage(); page.setDefaultTimeout(12000);
  const pageErrors = []; page.on('pageerror', (e) => pageErrors.push(String(e)));
  const login = async () => { await page.locator('#login-username').fill(username); await page.locator('#login-password').fill(password); await page.locator('button[type=submit]').click(); await page.waitForSelector('.v-chat-layout'); await page.waitForFunction(() => window.__itavern?.app?.loaded === true, null, { timeout: 16000 }); assert.equal(new URL(page.url()).pathname, '/'); };

  await step('匿名直开真实 Edge：根域与 index.html 都停在登录表单，DOM 中没有工作台/旧缓存界面', async () => {
    for (const p of ['/', '/index.html']) { await page.goto(base + p, { waitUntil: 'domcontentloaded' }); await page.waitForSelector('#login-form'); assert.equal(new URL(page.url()).pathname, '/login'); assert.equal(await page.locator('.topbar, #app, .v-chat-layout').count(), 0); assert.ok(!(await page.locator('body').innerText()).includes('对话后台')); }
    assert.equal(await page.locator('#login-username').isVisible(), true); assert.equal(await page.locator('#login-password').isVisible(), true); await page.screenshot({ path: path.join(ROOT, 'screenshots', 'v3.1.1-login-gate.png') });
  });

  await step('伪造过期 Cookie 直开：服务器重定向登录，不返回应用壳或缓存数据', async () => {
    await context.addCookies([{ name: 'lin_session', value: 'expired-or-invalid-session', domain: '127.0.0.1', path: '/' }]); await page.goto(base + '/', { waitUntil: 'domcontentloaded' }); await page.waitForSelector('#login-form'); assert.equal(new URL(page.url()).pathname, '/login'); assert.equal(await page.locator('.topbar, #app').count(), 0); await context.clearCookies();
  });

  await step('已登录加载真实工作台，退出后回到根路径被登录门拦截', async () => {
    await page.goto(base + '/login'); await page.waitForSelector('#login-form'); await login(); assert.equal(await page.locator('.v-chat-layout').isVisible(), true); assert.ok((await page.evaluate(() => !!window.__itavern?.app?.loaded)));
    const res = await page.evaluate(async () => { const r = await fetch('/api/bootstrap', { cache: 'no-store' }); return r.status; }); assert.equal(res, 200, 'authenticated bootstrap works'); assert.equal(await page.evaluate(() => indexedDB.databases ? indexedDB.databases() : []).then((dbs) => Array.isArray(dbs)), true);
    await page.goto(base + '/logout', { waitUntil: 'domcontentloaded' }); await page.waitForSelector('#login-form'); assert.equal(new URL(page.url()).pathname, '/login'); await page.goto(base + '/', { waitUntil: 'domcontentloaded' }); await page.waitForSelector('#login-form'); assert.equal(await page.locator('.topbar, #app').count(), 0);
  });

  await step('运行中会话失效：清除 Cookie 后调用 API 收到 401，前端立即 replace 到登录页而不是渲染离线缓存', async () => {
    await page.goto(base + '/login'); await page.waitForSelector('#login-form'); await login(); await page.waitForSelector('.v-chat-layout'); await context.clearCookies();
    await page.evaluate(() => { window.__itavern.app.refresh().catch(() => {}); }); await page.waitForSelector('#login-form'); assert.equal(new URL(page.url()).pathname, '/login'); assert.equal(await page.locator('.topbar, #app, .v-chat-layout').count(), 0); assert.equal(pageErrors.length, 0, pageErrors.join('\n'));
  });

  await step('浏览器历史恢复重新校验会话：失效后前进/后退不能把已缓存的界面重新显示', async () => {
    await login(); await page.waitForSelector('.v-chat-layout'); await page.goto('about:blank'); await context.clearCookies(); await page.goBack({ waitUntil: 'domcontentloaded' }); await waitUntil(async () => new URL(page.url()).pathname === '/login', 8000, 80, 'history return redirected to login'); await page.waitForSelector('#login-form'); assert.equal(await page.locator('.topbar, #app').count(), 0);
  });
}

try { await main(); } catch (err) { failures.push('fatal: ' + (err?.stack || err)); console.error(err); } finally { try { await browser?.close(); } catch {} try { backend?.kill(); } catch {} await sleep(250); try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {} }
console.log(`\n--- ITavern auth redirect Edge E2E: ${failures.length ? 'FAILED' : '6/6 passed'} ---`);
if (failures.length) { console.log(failures.join('\n')); console.log(log.slice(-1600)); process.exit(1); }
