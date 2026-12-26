#!/usr/bin/env node
/**
 * Full-stack end-to-end test: Edge UI → Python HTTP server → SQLite → mock OpenAI upstream.
 * Rebuilt after restoring the project from the server.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import http from 'node:http';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EDGE = process.env.BROWSER_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let browser = null;
let app = null;
let upstream = null;
let passed = 0;
const failures = [];
let appOut = '';
let appErr = '';

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
    s.on('error', reject);
  });
}

async function step(name, fn) {
  try { await fn(); passed += 1; console.log('  ✓ ' + name); }
  catch (err) {
    failures.push(name + ': ' + (err && err.message || err));
    console.log('  ✗ ' + name + '\n    ' + String(err && err.stack || err).split('\n').slice(0, 9).join('\n    '));
  }
}

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  return c >>> 0;
});
function crc32(buf) { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
function pngChunk(type, payload) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(payload.length, 0);
  head.write(type, 4, 4, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, 'ascii'), payload])), 0);
  return Buffer.concat([head, payload, crc]);
}
function pngCard(card) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0); ihdr.writeUInt32BE(1, 4); ihdr[8] = 8; ihdr[9] = 2;
  const text = Buffer.concat([Buffer.from('chara\0', 'ascii'), Buffer.from(Buffer.from(JSON.stringify(card), 'utf8').toString('base64'), 'ascii')]);
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('tEXt', text), pngChunk('IDAT', zlib.deflateSync(Buffer.from([0, 16, 15, 15]))), pngChunk('IEND', Buffer.alloc(0))]);
}

const cardFixture = {
  spec: 'chara_card_v2', spec_version: '2.0',
  data: {
    name: '测试角色·临', creator: '真实数据测试', character_version: 'v1.3', tags: ['测试', '导入'],
    description: '一个由完整版导入流程解析的角色。', personality: '冷静、简洁。', scenario: '旧港雨夜。',
    first_mes: '“雨下大了。你来得正好。”', alternate_greetings: ['“码头已经封了。”'],
    system_prompt: '角色系统提示：不要替旅人行动。', post_history_instructions: '每次回复结尾留一个小问题。',
    creator_notes: '用于完整版导入预览的备注。', extensions: {},
    character_book: { name: '内嵌测试书', entries: [
      { comment: '潮声', keys: ['钟楼', '潮声'], content: '潮声在午夜退去，钟楼的钟停在十一点。', enabled: true, constant: false, insertion_order: 10, position: 'before_char' },
    ] },
  },
};
const presetFixture = {
  name: '实测预设', temperature: 0.7, top_p: 0.9, openai_max_tokens: 1024, openai_max_context: 8192,
  prompts: [
    { identifier: 'main', name: '主提示词', role: 'system', content: '你正在扮演 {{char}}。请始终使用中文。' },
    { identifier: 'charDescription', name: 'Char Description', role: 'system', content: '{{char_description}}', marker: true },
  ],
  prompt_order: [{ character_id: 100001, order: [{ identifier: 'main', enabled: true }, { identifier: 'charDescription', enabled: true }] }],
};

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lin-tavern-full-'));
const upstreamRequests = [];

try {
  upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const url = req.url || '/';
      if (req.method === 'GET' && url.endsWith('/models')) {
        upstreamRequests.push({ method: 'GET', url });
        const body = JSON.stringify({ data: [{ id: 'mock-model' }] });
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
        res.end(body);
        return;
      }
      if (req.method === 'POST' && url.endsWith('/chat/completions')) {
        let payload = {};
        try { payload = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { payload = {}; }
        upstreamRequests.push({ method: 'POST', url, payload });
        if (!payload.stream) {
          const body = JSON.stringify({ choices: [{ message: { role: 'assistant', content: '非流式测试回复' } }], usage: { prompt_tokens: 3, completion_tokens: 2 } });
          res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
          res.end(body);
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'close' });
        const send = (obj) => { if (!res.writableEnded) res.write('data: ' + JSON.stringify(obj) + '\n\n'); };
        send({ choices: [{ delta: { content: '你好，' } }] });
        setTimeout(() => {
          send({ choices: [{ delta: { content: '来自测试上游。' } }] });
          send({ choices: [], usage: { prompt_tokens: 42, completion_tokens: 5, total_tokens: 47, prompt_tokens_details: { cached_tokens: 12 } } });
          if (!res.writableEnded) { res.write('data: [DONE]\n\n'); res.end(); }
        }, 80);
        return;
      }
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not found');
    });
  });
  const upstreamPort = await freePort();
  await new Promise((resolve) => upstream.listen(upstreamPort, '127.0.0.1', resolve));
  const upstreamBase = `http://127.0.0.1:${upstreamPort}/v1`;

  const port = await freePort();
  const base = `http://127.0.0.1:${port}/`;
  app = spawn(process.env.PYTHON || 'python', ['-m', 'server.http_server', '--host', '127.0.0.1', '--port', String(port), '--site-dir', ROOT, '--data-dir', tempDir], {
    cwd: ROOT,
    env: { ...process.env, LIN_TAVERN_DATA_DIR: tempDir, LIN_TAVERN_AUTH_REQUIRED: '0' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  app.stdout.on('data', (d) => { appOut += d.toString(); });
  app.stderr.on('data', (d) => { appErr += d.toString(); });

  let health = null;
  for (let i = 0; i < 100; i++) {
    try { const r = await fetch(base + 'api/health'); if (r.ok) { health = await r.json(); break; } } catch { /* starting */ }
    await sleep(100);
  }
  if (!health) throw new Error('server did not start\n' + appErr);

  async function waitPersisted(predicate, timeout = 8000) {
    const until = Date.now() + timeout;
    let last = null;
    while (Date.now() < until) {
      try {
        const res = await fetch(base + 'api/state');
        if (res.ok) {
          last = await res.json();
          if (predicate(last.state, last)) return last;
        }
      } catch { /* retry */ }
      await sleep(120);
    }
    throw new Error('state was not persisted in time');
  }

  browser = await chromium.launch({ executablePath: EDGE, headless: true });
  const context = await browser.newContext({ viewport: { width: 1600, height: 1000 }, locale: 'zh-CN', colorScheme: 'dark', acceptDownloads: true });
  const page = await context.newPage();
  const logs = [];
  page.on('pageerror', (e) => logs.push('pageerror: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error') logs.push('console: ' + m.text()); });
  page.on('response', (r) => { if (r.status() >= 400) logs.push(`HTTP ${r.status()} ${r.url()}`); });

  async function loadApp(p = page) {
    await p.goto(base, { waitUntil: 'load' });
    await p.waitForFunction(() => window.__linApp && window.LIN_SERVER_MODE === true && document.querySelector('.topbar'), null, { timeout: 12000 });
    await sleep(250);
  }
  async function clickTab(p, id) {
    await p.locator(`.ws-tab[data-id="${id}"]`).click();
    await p.waitForFunction((v) => window.__linApp.state.view === v, id);
    await sleep(80);
  }

  await loadApp();

  console.log('\n— 完整版服务与空状态 —');
  await step('服务启动：无登录门、SQLite 已连接、空业务数据', async () => {
    assert.equal(health.ok, true);
    assert.equal(health.auth, 'disabled');
    assert.equal(path.resolve(health.storage.db), path.resolve(tempDir, 'lin-tavern.db'));
    assert.equal(await page.evaluate(() => window.LIN_SERVER_MODE), true);
    assert.equal(await page.evaluate(() => window.__linApp.state.characters.items.length), 0);
    assert.match(await page.locator('main').innerText(), /还没有角色|导入角色|空/);
  });

  console.log('\n— 真实模型连接 —');
  await step('快速添加连接并通过本地后端实际测试上游 /models', async () => {
    await page.locator('.topbar [data-action="open-settings"]').click();
    await page.locator('.settings-tab', { hasText: '模型连接' }).click();
    await page.locator('[data-action="open-provider-picker"]').click();
    await page.locator('[data-action="pick-provider"][data-id="openai-compatible"]').click();
    await page.waitForSelector('.quick-add-form');
    await page.locator('.quick-add-form input[name="name"]').fill('本地模拟上游');
    await page.locator('.quick-add-form input[name="baseUrl"]').fill(upstreamBase);
    await page.locator('.quick-add-form input[name="apiKey"]').fill('sk-local-test');
    await page.locator('.quick-add-form input[name="model"]').fill('mock-model');
    await page.waitForFunction((base) => document.querySelector('.quick-add-form input[name="baseUrl"]')?.value === base && document.querySelector('.quick-add-form input[name="model"]')?.value === 'mock-model', upstreamBase);
    await page.locator('.quick-add-form button[type="submit"]').click();
    await page.waitForFunction(() => window.__linApp.state.connection.profiles.some((p) => p.name === '本地模拟上游'));
    await page.locator('[data-action="test-connection"]').click();
    await page.waitForFunction(() => window.__linApp.state.connection.testing === false && window.__linApp.state.connection.connected === true && window.__linApp.state.connection.testResult === 'ok', null, { timeout: 8000 });
    assert.ok(upstreamRequests.some((r) => r.method === 'GET' && r.url.endsWith('/models')));
    assert.equal(await page.evaluate(() => window.__linApp.state.connection.model), 'mock-model');
    await page.keyboard.press('Escape');
  });

  console.log('\n— 真实文件导入与封面预览 —');
  await step('上传真实 PNG 角色卡与预设、记忆：后端解析，文件链接与选入导入', async () => {
    const png = pngCard(cardFixture);
    const preset = Buffer.from(JSON.stringify(presetFixture), 'utf8');
    const memory = Buffer.from('旧港雨夜记忆：雾灯在十一点亮起，潮汐在午夜退去。', 'utf8');
    const tmpFiles = [
      ['真实角色.png', png], ['实测预设.json', preset], ['实测记忆.md', memory]
    ].map(([name, buf]) => { const p = path.join(tempDir, name); fs.writeFileSync(p, buf); return p; });
    await clickTab(page, 'import');
    await page.locator('#import-file-input').setInputFiles(tmpFiles);
    await page.waitForFunction(() => { const ui = window.__linApp.state.importState; return ui.rows.length === 3 && ui.rows.filter((r) => r.status === 'ready').length === 3 && !ui.importing; }, null, { timeout: 15000 });
    const rows = await page.evaluate(() => window.__linApp.state.importState.rows.map((r) => ({ id: r.id, name: r.name, status: r.status, type: r.type, format: r.format, preview: r.previewText || '', avatar: r.avatar || '', fileId: r.fileId || '' })));
    const cardRow = rows.find((r) => r.name === '真实角色.png');
    assert.equal(cardRow.type, '角色卡');
    assert.equal(cardRow.format, 'ST V2 · PNG');
    assert.match(cardRow.preview, /一个由完整版导入流程解析的角色/);
    assert.match(cardRow.avatar, /\/api\/files\//);
    assert.equal(await page.locator('.import-drawer .import-text-preview').count() > 0 || await page.locator('.import-drawer').innerText().then((t) => t.includes('角色简介')), true);
    await page.locator('#import-table tbody tr').filter({ hasText: '真实角色.png' }).click();
    await page.waitForFunction(() => { const img = document.querySelector('.import-drawer img'); return img && img.complete && img.naturalWidth > 0; }, null, { timeout: 8000 });
    await page.locator('.import-view [data-action="import-submit"]').click();
    await page.waitForFunction(() => window.__linApp.state.characters.items.some((c) => c.name === '测试角色·临') && window.__linApp.state.presets.items.some((p) => p.name === '实测预设'), null, { timeout: 15000 });
    await waitPersisted((s) => s.characters.items.length === 1 && s.presets.items.length === 1 && s.worldbooks.items.length === 1 && s.memory.sources.length === 1);
    const persisted = await waitPersisted((s) => s.characters.items.some((c) => c.name === '测试角色·临'));
    const ch = persisted.state.characters.items.find((c) => c.name === '测试角色·临');
    assert.equal(ch.version, 'v1.3');
    assert.deepEqual(ch.greetings, ['“雨下大了。你来得正好。”', '“码头已经封了。”']);
    assert.equal(ch.systemPrompt, '角色系统提示：不要替旅人行动。');
    assert.equal(persisted.state.worldbooks.items[0].linkedCharId, ch.id);
    assert.equal(persisted.state.presets.items[0].params.temperature, 0.7);
    assert.equal(persisted.state.memory.sources[0].name, '实测记忆');
  });

  console.log('\n— 真实模型流式对话与持久化 —');
  await step('用导入角色发起真实请求：后端组装上下文并流式返回，usage 实际值显示', async () => {
    await clickTab(page, 'library');
    const row = page.locator('#library-table tbody tr').filter({ hasText: '测试角色·临' });
    assert.equal(await row.count(), 1);
    assert.match(await row.locator('.char-preview').innerText(), /一个由完整版导入流程解析的角色/);
    await row.click();
    await page.waitForFunction(() => { const img = document.querySelector('.character-drawer .character-cover-row img.portrait-img'); return img && img.complete && img.naturalWidth > 0; }, null, { timeout: 8000 });
    assert.match(await page.locator('.character-drawer .drawer-sub').innerText(), /v1\.3/);
    await page.locator('.character-drawer [data-action="start-chat-with-character"]').click();
    await page.waitForFunction(() => window.__linApp.state.view === 'chat' && window.__linApp.state.conversations.length === 1);
    assert.match(await page.locator('.thread-title').innerText(), /测试角色·临/);
    assert.equal(await page.locator('.thread-title .version').innerText(), 'v1.3');
    const beforeRequests = upstreamRequests.length;
    await page.locator('#composer-input').fill('你好，请用一句话介绍钟楼和这里的雨夜。');
    await page.locator('#send-btn').click();
    await page.waitForFunction(() => window.__linApp.state.chat.streaming === null && window.__linApp.state.conversations[0].messages.at(-1)?.candidates?.[0]?.includes('来自测试上游'), null, { timeout: 15000 });
    assert.ok(upstreamRequests.length > beforeRequests);
    const sent = upstreamRequests.at(-1).payload;
    const joined = sent.messages.map((m) => m.content).join('\n');
    assert.match(joined, /你正在扮演 测试角色·临/);
    assert.match(joined, /角色系统提示：不要替旅人行动/);
    assert.match(joined, /一个由完整版导入流程解析的角色/);
    assert.match(joined, /你好，请用一句话介绍钟楼和这里的雨夜/);
    assert.equal(sent.stream, true);
    assert.deepEqual(sent.stream_options, { include_usage: true });
    assert.match(await page.locator('.usage-grid').innerText(), /42/);
    assert.match(await page.locator('.usage-grid').innerText(), /缓存命中[\s\S]*12/);
    assert.match(await page.locator('.usage-grid').innerText(), /28\.6%/);
    assert.match(await page.locator('.message.role-assistant').last().innerText(), /你好，来自测试上游。/);
    await waitPersisted((s) => s.conversations.some((c) => c.messages.some((m) => m.candidates?.[0]?.includes('来自测试上游'))));
  });

  await step('刷新页面：导入数据、连接与消息从 SQLite 恢复', async () => {
    await loadApp();
    await page.waitForFunction(() => window.__linApp.state.characters.items.some((c) => c.name === '测试角色·临') && window.__linApp.state.connection.model === 'mock-model');
    const state = await page.evaluate(() => { const s = window.__linApp.state; const c = s.conversations[0]; return { chars: s.characters.items.some((c) => c.name === '测试角色·临'), presets: s.presets.items.some((p) => p.name === '实测预设'), model: s.connection.model, connected: s.connection.connected, last: c.messages.at(-1)?.candidates?.[0], view: s.view }; });
    assert.equal(state.chars, true);
    assert.equal(state.presets, true);
    assert.equal(state.model, 'mock-model');
    assert.equal(state.connected, true);
    assert.equal(state.last, '你好，来自测试上游。');
    assert.ok(await page.locator('.usage-grid').innerText().then((t) => t.includes('42')));
  });

  await step('HTML 渲染开关与消息片段写入 SQLite，并在刷新后恢复渲染', async () => {
    await clickTab(page, 'appearance');
    const htmlSwitch = page.locator('input[data-change="setting-html-render"]');
    assert.equal(await htmlSwitch.isChecked(), false);
    await htmlSwitch.check();
    await clickTab(page, 'chat');
    await page.evaluate(() => {
      const s = window.__linApp.state;
      const conv = s.conversations.find((c) => c.id === s.activeConvId) || s.conversations[0];
      conv.messages.push({ id: 'm-full-html', role: 'assistant', activeSwipe: 0, included: false, time: '00:00', candidates: ['<p>HTML 渲染 <strong>来自后端</strong></p>'] });
      window.__linApp.renderApp();
    });
    await page.waitForSelector('.message[data-message-id="m-full-html"] .rich-html strong');
    assert.equal(await page.locator('.message[data-message-id="m-full-html"] .rich-html strong').innerText(), '来自后端');
    await waitPersisted((s) => s.settings?.htmlRender === true && s.conversations.some((c) => c.messages.some((m) => m.id === 'm-full-html')));
    await loadApp();
    await page.waitForSelector('.message[data-message-id="m-full-html"] .rich-html strong', { timeout: 8000 });
    assert.equal(await page.locator('.message[data-message-id="m-full-html"] .rich-html strong').innerText(), '来自后端');
    assert.equal(await page.evaluate(() => window.__linApp.state.settings.htmlRender), true);
    assert.match(await page.locator('.thread-title').innerText(), /测试角色·临/);
  });

  console.log('\n— 删除级联的真实持久化 —');
  await step('角色卡删除写入 SQLite：级联会话移除、世界书解绑，刷新后不恢复', async () => {
    await clickTab(page, 'library');
    const row = page.locator('#library-table tbody tr').filter({ hasText: '测试角色·临' });
    assert.equal(await row.count(), 1);
    const beforeDelete = await page.evaluate(() => {
      const s = window.__linApp.state;
      const ch = s.characters.items.find((c) => c.name === '测试角色·临');
      return { charId: ch.id, convIds: s.conversations.filter((c) => c.charId === ch.id).map((c) => c.id), bookId: (s.worldbooks.items.find((b) => b.linkedCharId === ch.id) || s.worldbooks.items[0] || {}).id };
    });
    assert.ok(beforeDelete.convIds.length > 0);
    await row.click();
    const drawer = page.locator('.character-drawer');
    await drawer.locator('[data-action="request-delete"][data-kind="character"]').click();
    assert.equal(await drawer.locator('.delete-confirm').count(), 1);
    await page.locator('[data-action="confirm-delete"]').click();
    await waitPersisted((s) => !s.characters.items.some((c) => c.name === '测试角色·临'));
    const after = await page.evaluate((bd) => {
      const s = window.__linApp.state;
      const book = s.worldbooks.items.find((b) => b.id === bd.bookId);
      return { chars: s.characters.items.some((c) => c.name === '测试角色·临'), convsGone: s.conversations.every((c) => !bd.convIds.includes(c.id) && c.charId !== bd.charId), bookExists: !!book, linked: book ? book.linkedCharId : null, scopeKey: book ? book.scopeKey : null };
    }, beforeDelete);
    assert.equal(after.chars, false);
    assert.equal(after.convsGone, true);
    assert.equal(after.bookExists, true);
    assert.equal(after.linked, null);
    assert.equal(after.scopeKey, 'global');
    await loadApp();
    const reloaded = await page.evaluate((bd) => {
      const s = window.__linApp.state;
      const book = s.worldbooks.items.find((b) => b.id === bd.bookId);
      return { chars: s.characters.items.some((c) => c.name === '测试角色·临'), convsGone: s.conversations.every((c) => !bd.convIds.includes(c.id) && c.charId !== bd.charId), linked: book ? book.linkedCharId : null, scopeKey: book ? book.scopeKey : null };
    }, beforeDelete);
    assert.deepEqual(reloaded, { chars: false, convsGone: true, linked: null, scopeKey: 'global' });
    assert.deepEqual(logs, []);
  });

  console.log('\n— 重置空状态 —');
  await step('重置后端为空骨架：七个工作区空态仍可操作', async () => {
    const res = await fetch(base + 'api/state/reset', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirm: true }) });
    assert.equal(res.status, 200);
    await loadApp();
    assert.match(await page.locator('.empty-hero').innerText(), /还没有角色和预设/);
    for (const [id, expected] of [['library', /还没有角色/], ['worldbook', /还没有世界书/], ['presets', /还没有对话预设/], ['memory', /0 份资料|还没有/], ['appearance', /外观/], ['import', /导入/]]) {
      await clickTab(page, id);
      assert.match(await page.locator('main').innerText(), expected, `empty workspace ${id}`);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true, `overflow ${id}`);
    }
    await clickTab(page, 'memory');
    await page.locator('[data-action="open-memory-note"]').click();
    await page.waitForSelector('#memory-note-scope');
    assert.deepEqual(await page.locator('#memory-note-scope option').allInnerTexts(), ['全局']);
    await page.keyboard.press('Escape');
    assert.deepEqual(logs, []);
  });
} finally {
  if (browser) await browser.close().catch(() => {});
  if (app) app.kill();
  if (upstream) upstream.close();
  try { await sleep(200); fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
}

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) {
  console.error('Failed:', failures.join('; '));
  if (appErr) console.error(appErr.slice(-2000));
  process.exit(1);
}
