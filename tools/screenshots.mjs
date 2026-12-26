#!/usr/bin/env node
/** Regenerate the key project screenshots from the restored static demo. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.SCREENSHOT_PORT || 4188);
const BASE = `http://127.0.0.1:${PORT}/`;
const EDGE = process.env.BROWSER_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const OUT = path.join(ROOT, 'screenshots');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
fs.mkdirSync(OUT, { recursive: true });

const server = spawn(process.execPath, [path.join(ROOT, 'tools', 'serve.mjs')], {
  cwd: ROOT, env: { ...process.env, PORT: String(PORT) }, stdio: 'ignore'
});

let browser = null;
try {
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(BASE + 'assets/runtime.js')).ok) break; } catch { /* wait */ }
    await sleep(100);
  }
  browser = await chromium.launch({ executablePath: EDGE, headless: true });
  const desktop = await browser.newContext({ viewport: { width: 1600, height: 1000 }, locale: 'zh-CN', colorScheme: 'dark' });
  const page = await desktop.newPage();
  await page.goto(BASE, { waitUntil: 'load' });
  await page.waitForFunction(() => window.__linApp && document.querySelector('.topbar'));
  await page.evaluate(() => document.fonts.ready.then(() => true));
  await sleep(220);

  async function shot(name) { await page.screenshot({ path: path.join(OUT, name) }); console.log('saved ' + name); }
  async function tab(id) { await page.locator(`.ws-tab[data-id="${id}"]`).click(); await sleep(160); }

  await shot('01-chat-1600.png');

  await tab('import');
  await shot('02-import-1600.png');

  await tab('library');
  await page.locator('#library-table tbody tr').first().click();
  await sleep(160);
  await shot('03-library-1600.png');
  await page.locator('.character-drawer [data-action="request-delete"][data-kind="character"]').click();
  await sleep(100);
  await shot('04-character-delete-confirm-1600.png');
  await page.locator('[data-action="cancel-delete"]').click();

  await tab('worldbook');
  await shot('05-worldbook-1600.png');

  await tab('appearance');
  await shot('06-appearance-1600.png');

  await tab('presets');
  await shot('07-presets-1600.png');

  await tab('memory');
  await shot('08-memory-1600.png');

  await tab('chat');
  await page.locator('.topbar [data-action="open-settings"]').click();
  await page.locator('.settings-tab', { hasText: '模型连接' }).click();
  await sleep(100);
  await page.locator('[data-action="open-provider-picker"]').click();
  await sleep(150);
  await shot('09-provider-picker-1600.png');
  await page.locator('[data-action="pick-provider"][data-id="openai-compatible"]').click();
  await sleep(150);
  await shot('10-provider-advanced-1600.png');
  await page.keyboard.press('Escape');

  const narrow = await browser.newContext({ viewport: { width: 1366, height: 768 }, locale: 'zh-CN', colorScheme: 'dark' });
  const p2 = await narrow.newPage();
  await p2.goto(BASE, { waitUntil: 'load' });
  await p2.waitForFunction(() => window.__linApp && document.querySelector('.topbar'));
  await p2.evaluate(() => document.fonts.ready.then(() => true));
  await sleep(220);
  await p2.screenshot({ path: path.join(OUT, '11-chat-1366.png') });
  console.log('saved 11-chat-1366.png');

  const mobile = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2, locale: 'zh-CN', colorScheme: 'dark' });
  const m = await mobile.newPage();
  await m.goto(BASE, { waitUntil: 'load' });
  await m.waitForFunction(() => window.__linApp && document.querySelector('.topbar'));
  await m.evaluate(() => document.fonts.ready.then(() => true));
  await sleep(220);
  await m.screenshot({ path: path.join(OUT, '12-mobile-chat-390.png') });
  console.log('saved 12-mobile-chat-390.png');
} finally {
  if (browser) await browser.close().catch(() => {});
  server.kill();
}
