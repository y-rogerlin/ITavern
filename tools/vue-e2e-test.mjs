#!/usr/bin/env node
/**
 * Vue/normalized-stack workspace E2E: real files → import → library/world/presets/memory/appearance/settings → command palette.
 * Fresh temp SQLite, built dist, real Python backend, mock OpenAI-compatible upstream. Run: node tools/vue-e2e-test.mjs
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
const EDGE = [process.env.BROWSER_PATH, 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].filter(Boolean).find((p) => fs.existsSync(p));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = []; const failures = [];
let backend = null; let upstream = null; let browser = null; let base = '';
let backendOut = ''; let backendErr = ''; let port = 0;
const pageErrors = []; const consoleErrors = [];

const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1); return c >>> 0; });
function crc32(buf) { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
function pngChunk(type, payload) { const head = Buffer.alloc(8); head.writeUInt32BE(payload.length, 0); head.write(type, 4, 4, 'ascii'); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, 'ascii'), payload])), 0); return Buffer.concat([head, payload, crc]); }
function pngCard(card) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(1, 0); ihdr.writeUInt32BE(1, 4); ihdr[8] = 8; ihdr[9] = 2;
  const text = Buffer.concat([Buffer.from('chara\0', 'ascii'), Buffer.from(Buffer.from(JSON.stringify(card), 'utf8').toString('base64'), 'ascii')]);
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('tEXt', text), pngChunk('IDAT', zlib.deflateSync(Buffer.from([0, 16, 15, 15]))), pngChunk('IEND', Buffer.alloc(0))]);
}
const cardFixture = {
  spec: 'chara_card_v2', spec_version: '2.0',
  data: {
    name: '测试角色·临', creator: '真实数据测试', character_version: 'v1.3', tags: ['测试', '导入'],
    description: '一个由规范化后端导入流程解析的角色。', personality: '冷静、简洁。', scenario: '旧港雨夜。',
    first_mes: '“雨下大了。你来得正好。”', alternate_greetings: ['“码头已经封了。”'],
    mes_example: '<START>\n{{user}}: 钟声为什么停了？\n{{char}}: 十一点整，三分钟。',
    system_prompt: '角色系统提示：不要替旅人行动。', post_history_instructions: '每次回复结尾留一个小问题。', creator_notes: '用于端到端导入预览的备注。',
    extensions: { regex_scripts: [{ scriptName: '测试正则', findRegex: '钟声', replaceString: '钟鸣' }] },
    character_book: { name: '内嵌测试书', entries: [
      { comment: '潮声', keys: ['钟楼', '潮声'], content: '潮声在午夜退去，钟楼的钟停在十一点。', enabled: true, constant: false, insertion_order: 10, position: 'before_char' },
      { comment: '雾灯', keys: ['雾灯'], content: '雾灯在十一点亮起。', enabled: true, constant: false, insertion_order: 20, position: 'after_char' },
    ] },
  },
};
const presetFixture = {
  name: '实测预设', temperature: 0.7, top_p: 0.9, openai_max_tokens: 1024, openai_max_context: 8192,
  prompts: [
    { identifier: 'main', name: '主提示词', role: 'system', content: '你正在扮演 {{char}}。请始终使用中文。' },
    { identifier: 'charDescription', name: 'Char Description', role: 'system', content: '{{char_description}}', marker: true },
    { identifier: 'scenario', name: 'Scenario', role: 'system', content: '{{scenario}}', marker: true },
  ],
  prompt_order: [{ character_id: 100001, order: [{ identifier: 'main', enabled: true }, { identifier: 'charDescription', enabled: true }, { identifier: 'scenario', enabled: true }] }],
};

function freePort() { return new Promise((resolve, reject) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port: p } = s.address(); s.close(() => resolve(p)); }); s.on('error', reject); }); }
async function step(name, fn) { const t0 = Date.now(); try { await fn(); results.push({ name, ok: true }); console.log(`  ✓ ${name} (${Date.now() - t0}ms)`); } catch (err) { results.push({ name, ok: false }); failures.push(name + ': ' + (err && err.message || err)); console.log(`  ✗ ${name} (${Date.now() - t0}ms)\n    ${String(err && err.stack || err).split('\n').slice(0, 6).join('\n    ')}`); } }
async function waitUntil(fn, timeout = 10000, interval = 60, label = 'condition') { const end = Date.now() + timeout; let last; while (Date.now() < end) { try { last = await fn(); if (last) return last; } catch (e) { last = e; } await sleep(interval); } throw new Error(`Timeout waiting for ${label} (last=${last && last.message || JSON.stringify(last)})`); }
async function api(pathname, opts = {}) { const res = await fetch(base.replace(/\/$/, '') + pathname, { ...opts, headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) } }); const text = await res.text(); let data; try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; } if (!res.ok) throw new Error(`API ${pathname} → HTTP ${res.status}: ${text.slice(0, 200)}`); return data; }

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lin-tavern-vue-e2e-'));
const dataDir = path.join(tempDir, 'data'); const fixtures = path.join(tempDir, 'fixtures'); fs.mkdirSync(fixtures, { recursive: true });
const cardPath = path.join(fixtures, '恢复版角色.png'); fs.writeFileSync(cardPath, pngCard(cardFixture));
const presetPath = path.join(fixtures, '恢复版_preset.json'); fs.writeFileSync(presetPath, JSON.stringify(presetFixture, null, 2), 'utf8');
const memoryPath = path.join(fixtures, '恢复版资料.md'); fs.writeFileSync(memoryPath, '旧港雨夜的值更簿记录：雾灯在十一点亮起，潮汐在午夜退去。\n\n钟楼的钟声每晚在十一点整停过三分钟，值更簿从不记载原因。\n\n' + '夜班管理员把雾灯、潮汐与钟声依次记在同一页，纸面留下的盐渍比字迹更久。'.repeat(40), 'utf8');
const brokenPath = path.join(fixtures, 'broken.json'); fs.writeFileSync(brokenPath, '{broken', 'utf8');

const lastUpstream = [];
async function main() {
  console.log('\nITavern Vue workspace E2E');
  if (!EDGE) throw new Error('No Edge/Chromium executable; set BROWSER_PATH');
  upstream = http.createServer((req, res) => {
    const chunks = []; req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const url = req.url || '';
      const json = (obj, status = 200, ctype = 'application/json') => { const body = ctype === 'application/json' ? Buffer.from(JSON.stringify(obj), 'utf8') : Buffer.from(obj); res.writeHead(status, { 'Content-Type': ctype, 'Content-Length': body.length }); res.end(body); };
      if (req.method === 'GET' && url.endsWith('/models')) { json({ data: [{ id: 'mock-model' }, { id: 'mock-embed' }] }); return; }
      const raw = Buffer.concat(chunks); let body = {}; try { body = JSON.parse(raw.toString('utf8')); } catch { /* multipart/non-json */ }
      lastUpstream.push({ path: url, headers: req.headers, raw, body });
      if (req.method === 'POST' && url.endsWith('/chat/completions')) {
        if (body.stream === false && String(body.messages?.[0]?.content || '').includes('快捷回复建议器')) {
          json({ choices: [{ message: { role: 'assistant', content: '```json\n{"options":["先听听窗外雨声","问她铜灯上的刻字","把门掩好再靠近些","笑着递过手中的伞"]}\n```' } }], usage: { prompt_tokens: 44, completion_tokens: 24, total_tokens: 68 }, model: body.model });
          return;
        }
        const text = `回声：${Array.isArray(body.messages) ? (body.messages.at(-1)?.content || '') : ''}`;
        if (body.stream) { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\ndata: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 4, completion_tokens: 3, total_tokens: 7 } })}\n\ndata: [DONE]\n\n`); res.end(); }
        else json({ choices: [{ message: { role: 'assistant', content: text } }], usage: { prompt_tokens: 4, completion_tokens: 3, total_tokens: 7 }, model: body.model });
        return;
      }
      if (req.method === 'POST' && url.endsWith('/embeddings')) { const inp = Array.isArray(body.input) ? body.input : [body.input]; json({ data: inp.map((_, i) => ({ index: i, embedding: [0.11 * (i + 1), 0.22, 0.33] })).reverse(), model: body.model, usage: { prompt_tokens: 3, total_tokens: 3 } }); return; }
      if (req.method === 'POST' && url.endsWith('/images/generations')) { json({ data: [{ b64_json: Buffer.from('\x89PNG\r\n\x1a\nFAKEIMAGE').toString('base64') }], usage: { total_tokens: 5 } }); return; }
      if (req.method === 'POST' && url.endsWith('/rerank')) { const docs = body.documents || []; json({ results: docs.map((_, i) => ({ index: i, relevance_score: 0.2 * (i + 1) })).reverse(), usage: { total_tokens: 4 } }); return; }
      if (req.method === 'POST' && url.endsWith('/audio/transcriptions')) { json({ text: '雨声里有人轻声说：别打开那封信。', segments: [{ start: 0, end: 2.5, text: '雨声里有人轻声说：别打开那封信。' }] }); return; }
      if (req.method === 'POST' && url.endsWith('/audio/speech')) { json(Buffer.from([0xff, 0xfb, 0x90, 0x00, 70, 65, 75, 69]), 200, 'audio/mpeg'); return; }
      res.writeHead(404, { 'Content-Type': 'application/json' }); res.end('{"error":"not found"}');
    });
  });
  const uport = await new Promise((resolve) => upstream.listen(0, '127.0.0.1', () => resolve(upstream.address().port)));
  port = await freePort(); base = `http://127.0.0.1:${port}/`;
  backend = spawn(process.env.PYTHON || 'python', ['-m', 'backend.main', '--host', '127.0.0.1', '--port', String(port), '--data-dir', dataDir, '--site-dir', path.join(ROOT, 'dist')], { cwd: ROOT, env: { ...process.env, LIN_TAVERN_DATA_DIR: dataDir, LIN_TAVERN_AUTH_REQUIRED: '0', PYTHONIOENCODING: 'utf-8' }, stdio: ['ignore', 'pipe', 'pipe'] });
  backend.stdout.on('data', (d) => { backendOut += d.toString(); }); backend.stderr.on('data', (d) => { backendErr += d.toString(); });
  const health = await waitUntil(async () => { const r = await fetch(base + 'api/health'); return r.ok && await r.json(); }, 15000, 100, 'backend health');
  assert.equal(health.ok, true); assert.equal(health.storage.messages, 0);
  browser = await chromium.launch({ executablePath: EDGE, headless: true, args: ['--disable-gpu'] });
  const context = await browser.newContext({ viewport: { width: 1600, height: 920 }, deviceScaleFactor: 1, acceptDownloads: true });
  const page = await context.newPage(); page.setDefaultTimeout(12000);
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  page.on('pageerror', (e) => pageErrors.push(String(e.stack || e)));
  const shots = path.join(ROOT, 'screenshots'); fs.mkdirSync(shots, { recursive: true });
  const goTab = async (id) => { await page.click(`.ws-tab[data-id="${id}"]`); await page.waitForFunction((v) => window.__itavern.app.view === v, id, { timeout: 5000 }); };
  await page.goto(base, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__itavern && window.__itavern.app.loaded, null, { timeout: 15000 });

  await step('空状态：无角色/会话时各入口可用，命令板可打开关闭', async () => {
    assert.ok((await page.locator('.v-chat-empty').innerText()).includes('还没有会话'));
    await page.keyboard.press('Control+k'); await page.waitForSelector('.command-palette');
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'cmd-input');
    assert.ok((await page.locator('.cmd-item').allInnerTexts()).join(' ').includes('打开 导入'));
    await page.keyboard.press('Escape'); await page.waitForFunction(() => !document.querySelector('.command-palette'));
    await page.keyboard.press('Control+7'); await page.waitForFunction(() => window.__itavern.app.view === 'appearance');
    assert.ok(await page.locator('.v-appearance-view .theme-grid').count());
    await goTab('chat');
  });

  await step('导入预览：真实 PNG 角色卡 / 预设 / Markdown / 损坏文件，筛选与全选', async () => {
    await goTab('import'); await page.waitForSelector('.v-import-view');
    await page.locator('.v-import-view input[type=file]').setInputFiles([cardPath, presetPath, memoryPath, brokenPath]);
    await page.waitForFunction(() => window.__itavern.imports.rows.length === 4 && !window.__itavern.imports.uploading, null, { timeout: 15000 });
    const rows = await page.evaluate(() => window.__itavern.imports.rows.map((r) => ({ name: r.name, type: r.type, status: r.status, format: r.format, avatar: r.avatar, hasAvatar: r.hasAvatar, previewText: r.previewText })));
    const by = Object.fromEntries(rows.map((r) => [r.name, r]));
    assert.equal(by['恢复版角色.png'].status, 'ready'); assert.equal(by['恢复版角色.png'].type, '角色卡'); assert.ok(by['恢复版角色.png'].format.includes('ST V2')); assert.ok(by['恢复版角色.png'].hasAvatar); assert.ok(by['恢复版角色.png'].avatar.startsWith('/api/files/')); assert.ok(by['恢复版角色.png'].previewText.includes('规范化后端'));
    assert.equal(by['恢复版_preset.json'].status, 'ready'); assert.equal(by['恢复版_preset.json'].type, '预设');
    assert.equal(by['恢复版资料.md'].status, 'ready'); assert.equal(by['恢复版资料.md'].type, '记忆资料');
    assert.equal(by['broken.json'].status, 'error');
    assert.ok((await page.locator('.ws-tab[data-id="import"] .nav-count').innerText()).trim().length > 0, 'import badge should show pending count');
    await page.locator('.filter-tab', { hasText: '角色卡' }).click();
    await page.waitForFunction(() => window.__itavern.imports.visibleRows.length === 1);
    assert.ok((await page.locator('.v-import-table').innerText()).includes('恢复版角色.png'));
    await page.locator('.filter-tab', { hasText: '失败' }).click(); await page.waitForFunction(() => window.__itavern.imports.visibleRows.every((r) => r.status === 'error'));
    await page.locator('.filter-tab', { hasText: '全部' }).click();
    await page.fill('#import-search', 'preset'); await page.waitForFunction(() => window.__itavern.imports.visibleRows.length === 1);
    await page.fill('#import-search', '');
    await page.locator('.v-import-table tbody tr', { hasText: '恢复版角色.png' }).click();
    await page.waitForSelector('.v-import-drawer');
    const drawerText = await page.locator('.v-import-drawer').innerText(); assert.ok(drawerText.includes('可导入')); assert.ok(drawerText.includes('目标库') || drawerText.includes('文件大小'));
    await page.locator('.v-import-drawer .drawer-tab', { hasText: '字段映射' }).click(); await sleep(100);
    await page.locator('.v-import-drawer .drawer-tab', { hasText: '报告' }).click(); await sleep(80);
    assert.ok((await page.locator('.v-import-drawer').innerText()).includes('报告') || (await page.locator('.v-import-drawer').innerText()).includes('提示与警告'));
    const alreadySelected = await page.evaluate(() => window.__itavern.imports.selectedReady.length === 3);
    if (!alreadySelected) await page.click('.import-select-all');
    await page.waitForFunction(() => window.__itavern.imports.selectedReady.length === 3);
    await page.screenshot({ path: path.join(shots, 'vue-e2e-import.png') });
  });

  await step('导入提交：预览→commit 写入规范化表，原始 PNG 可访问，角色/预设/世界书/记忆落库', async () => {
    await page.locator('.view-actions .btn-primary', { hasText: /导入所选 3 项/ }).click();
    await page.waitForFunction(() => window.__itavern.imports.rows.filter((r) => r.status === 'imported').length === 3 && !window.__itavern.imports.committing, null, { timeout: 15000 });
    await page.waitForFunction(() => window.__itavern.catalog.characters.some((c) => c.name === '测试角色·临') && window.__itavern.catalog.presets.some((p) => p.name === '实测预设') && window.__itavern.catalog.memorySources.length === 1, null, { timeout: 10000 });
    const c = await page.evaluate(() => window.__itavern.catalog.characters.find((x) => x.name === '测试角色·临'));
    assert.equal(c.version, 'v1.3'); assert.equal(c.firstMes, '“雨下大了。你来得正好。”'); assert.deepEqual(c.alternateGreetings, ['“码头已经封了。”']); assert.equal(c.systemPrompt, '角色系统提示：不要替旅人行动。'); assert.equal(c.postHistoryInstructions, '每次回复结尾留一个小问题。'); assert.equal(c.creatorNotes, '用于端到端导入预览的备注。'); assert.ok(c.mesExample.includes('三分钟')); assert.deepEqual(c.tags, ['测试', '导入']); assert.ok(c.avatar.startsWith('/api/files/')); assert.equal(c.bookIds.length, 1);
    const b = await page.evaluate((cid) => window.__itavern.catalog.books.find((x) => x.linkedCharId === cid && x.name.includes('内嵌世界书')), c.id);
    assert.ok(b, 'embedded character_book should become a character-linked worldbook'); assert.equal(b.linkedCharId, c.id); assert.equal(b.scopeKey, 'character'); assert.equal(b.entries.length, 2); assert.ok(b.entries.some((e) => e.title === '潮声' && e.position === '角色定义前')); assert.ok(b.entries.some((e) => e.title === '雾灯' && e.position === '角色定义后'));
    const p = await page.evaluate(() => window.__itavern.catalog.presets.find((x) => x.name === '实测预设'));
    assert.equal(p.isDefault, true); assert.equal(p.params.temperature, 0.7); assert.equal(p.params.max_tokens, 1024); assert.equal(p.params.context, 8192); assert.ok(p.prompts.length >= 3); assert.ok(p.prompts.some((x) => x.special && x.identifier === 'charDescription')); assert.ok(p.prompts.some((x) => x.identifier === 'main' && !x.special));
    const m = await page.evaluate(() => window.__itavern.catalog.memorySources[0]); assert.equal(m.type, '导入资料'); assert.ok(m.chunkCount >= 2); assert.ok(m.name.includes('恢复版资料'));
    const img = await page.evaluate(async (url) => { const r = await fetch(url); return { status: r.status, type: r.headers.get('content-type'), bytes: (await r.arrayBuffer()).byteLength }; }, c.avatar);
    assert.equal(img.status, 200); assert.ok(img.type.includes('image/png')); assert.ok(img.bytes > 50);
    const recent = await api('/api/import/recent'); assert.ok(recent.imports.length >= 4);
    const stats = await api('/api/health'); assert.equal(stats.storage.messages, 0); assert.equal(stats.storage.characters, 1); assert.equal(stats.storage.presets, 1); assert.equal(stats.storage.books, 1); assert.equal(stats.storage.memory, 1);
    assert.ok((await page.locator('.v-import-table').innerText()).includes('已导入'));
    await page.screenshot({ path: path.join(shots, 'vue-e2e-import-done.png') });
  });

  let sessionId = ''; let charId = ''; let freshSessionId = ''; let importedPresetId = '';
  await step('角色库：搜索、收藏、编辑、开始对话写入开场白，复用已有会话', async () => {
    await goTab('library'); await page.waitForSelector('.v-library-view .v-char-row');
    await page.fill('#library-search', '临'); await sleep(100); assert.equal(await page.locator('.v-library-view .v-char-row').count(), 1);
    await page.locator('.filter-tab', { hasText: '收藏' }).click(); await sleep(80); assert.equal(await page.locator('.v-library-list .v-char-row').count(), 0);
    await page.locator('.filter-tab', { hasText: '全部' }).click();
    await page.locator('.v-detail-actions .btn', { hasText: '收藏' }).click();
    await page.waitForFunction(() => window.__itavern.catalog.characters.find((c) => c.name === '测试角色·临')?.favorite === true);
    await page.locator('.v-detail-tab', { hasText: '编辑' }).click();
    await page.locator('.v-edit-form input[name="author"]').fill('真实数据测试 · 修订');
    await page.locator('.v-edit-form textarea').first().fill('一个由规范化后端导入流程解析并编辑过的角色。');
    await page.locator('.v-edit-form .btn-primary', { hasText: '保存角色' }).click();
    await page.waitForFunction(() => window.__itavern.catalog.characters.find((c) => c.name === '测试角色·临')?.author.includes('修订'));
    const edited = await page.evaluate(() => window.__itavern.catalog.characters.find((c) => c.name === '测试角色·临'));
    assert.ok(edited.description.includes('编辑过')); charId = edited.id;
    await page.locator('.v-detail-actions .btn', { hasText: '开始对话' }).click();
    await page.waitForSelector('.v-chat-layout .v-message .v-markdown');
    await page.waitForFunction(() => window.__itavern.session.activeSession?.charId && window.__itavern.session.messages.length === 1);
    await page.waitForFunction(() => window.__itavern.session.messages.length === 1 && window.__itavern.session.messages[0]?.candidates?.[0]?.includes('雨下大了'), null, { timeout: 5000 }).catch(() => {});
    const s = await page.evaluate(() => ({ sid: window.__itavern.session.activeId, msg: JSON.parse(JSON.stringify(window.__itavern.session.messages[0])), title: window.__itavern.session.activeSession.title, total: window.__itavern.session.total, ui: document.querySelector('.v-message .v-markdown')?.textContent || '', convTitle: document.querySelector('.v-conv-title')?.textContent || '' }));
    assert.equal(s.msg.role, 'assistant'); assert.equal(s.msg.candidates[0], '“雨下大了。你来得正好。”'); assert.equal(s.msg.sequence, 1); assert.equal(s.total, 1); assert.ok(s.ui.includes('你来得正好')); sessionId = s.sid;
    // Legacy startChatForCharacter reuses the latest conversation for that character.
    await goTab('library'); await page.locator('.v-detail-actions .btn', { hasText: '开始对话' }).click();
    await page.waitForFunction(() => window.__itavern.app.view === 'chat' && window.__itavern.session.activeId === window.__itavern.session.sessions[0]?.id);
    const count = await page.evaluate(() => window.__itavern.session.sessions.length);
    assert.equal(count, 1, 'reuse existing conversation for the same character');
    assert.equal((await api('/api/sessions')).items[0].messageCount, 1);
    // New conversations create a genuinely blank session: no character card, no greeting, and the composer is usable.
    await page.locator('.v-conv-head .btn', { hasText: '新会话' }).click();
    await page.waitForFunction((id) => window.__itavern.session.sessions.length === 2 && window.__itavern.session.activeId !== id && window.__itavern.session.messages.length === 0, sessionId);
    const fresh = await page.evaluate(() => ({ id: window.__itavern.session.activeId, first: window.__itavern.session.messages[0]?.candidates?.[0], count: window.__itavern.session.sessions.length, title: window.__itavern.session.activeSession?.title, charId: window.__itavern.session.activeSession?.charId, thread: document.querySelector('.thread-title')?.textContent || '', disabled: document.querySelector('#send-btn')?.disabled }));
    assert.notEqual(fresh.id, sessionId); assert.equal(fresh.first, undefined); assert.equal(fresh.count, 2); assert.equal(fresh.title, '空白对话'); assert.equal(fresh.charId, null); assert.ok(fresh.thread.includes('空白对话')); freshSessionId = fresh.id;
    // Back to the original session for later chat-driven render tests and session title checks.
    await page.locator(`.v-conv-select[data-id="${sessionId}"]`).click(); await page.waitForFunction((id) => window.__itavern.session.activeId === id, sessionId);
    await page.waitForFunction(() => window.__itavern.session.messages.length === 1);
  });

  await step('命令板：搜索并执行跳转、开始角色对话', async () => {
    await page.keyboard.press('Control+k'); await page.waitForSelector('.command-palette');
    await page.fill('#cmd-input', '外观'); await sleep(100);
    const labels = await page.locator('.cmd-item-label').allInnerTexts(); assert.ok(labels.some((x) => x.includes('打开 外观')));
    await page.keyboard.press('Enter'); await page.waitForFunction(() => window.__itavern.app.view === 'appearance' && !window.__itavern.app.commandOpen);
    await page.keyboard.press('Control+k'); await page.waitForSelector('.command-palette'); await page.fill('#cmd-input', '开始与 测试角色'); await sleep(100);
    assert.ok((await page.locator('.cmd-item-label').allInnerTexts()).some((x) => x.includes('开始与 测试角色·临 对话')));
    await page.locator('.cmd-item', { hasText: '开始与 测试角色·临 对话' }).click();
    await page.waitForFunction(() => window.__itavern.app.view === 'chat' && !window.__itavern.app.commandOpen);
    assert.equal(await page.evaluate(() => window.__itavern.session.sessions.length), 2, 'start-chat command reuses existing conversation');
  });

  await step('世界书：改名、新建、添加关键词条目、启停、触发测试、绑定角色与全局切换', async () => {
    await goTab('worldbook'); await page.waitForSelector('.v-world-view .book-item');
    let bookNames = await page.locator('.book-item-title').allInnerTexts(); assert.ok(bookNames.some((x) => x.includes('内嵌世界书')), `embedded worldbook should be listed: ${JSON.stringify(bookNames)}`);
    await page.locator('.book-item', { hasText: '内嵌世界书' }).click(); await sleep(150);
    const nameInput = page.locator('.v-book-name-input'); await nameInput.fill('内嵌测试书·改名'); await nameInput.press('Enter');
    await page.waitForFunction(() => window.__itavern.catalog.books.some((b) => b.name === '内嵌测试书·改名'));
    await page.locator('.view-actions button', { hasText: '新建世界书' }).click();
    await page.waitForFunction(() => window.__itavern.catalog.selectedBook?.entries?.length === 0 && window.__itavern.catalog.selectedBook?.name?.startsWith('新世界书'));
    const newBookId = await page.evaluate(() => window.__itavern.catalog.selectedBook.id);
    await page.locator('.v-book-name-input').fill('端到端测试书'); await page.locator('.v-book-name-input').press('Enter');
    await page.waitForFunction(() => window.__itavern.catalog.selectedBook?.name === '端到端测试书');
    await page.locator('.view-actions button', { hasText: '添加条目' }).click(); await page.waitForSelector('.v-world-drawer');
    await page.locator('.v-world-drawer input[type=text]').first().fill('钟楼规则');
    await page.locator('.v-world-drawer textarea').fill('潮汐塔的钟楼在十一点整停过三分钟，钟声与雾灯同时熄灭。');
    await page.locator('.v-world-drawer select').first().selectOption('关键词');
    await page.locator('.v-world-drawer input[type=text]').nth(1).fill('钟楼, 潮声');
    await page.locator('.v-world-drawer button[type=submit]').click();
    await page.waitForFunction(() => window.__itavern.catalog.selectedBook?.entries?.some((e) => e.title === '钟楼规则'));
    let book = await page.evaluate(() => window.__itavern.catalog.selectedBook); assert.equal(book.entries.length, 1); const entryId = book.entries[0].id; assert.deepEqual(book.entries[0].keywords, ['钟楼', '潮声']); assert.equal(book.entries[0].enabled, true);
    // toggle via table checkbox
    await page.locator('.v-world-table tbody tr').first().locator('input[type=checkbox]').click();
    await page.waitForFunction((id) => window.__itavern.catalog.books.find((b) => b.id === id)?.entries?.[0]?.enabled === false, newBookId);
    await page.locator('.v-world-table tbody tr').first().locator('input[type=checkbox]').click();
    await page.waitForFunction((id) => window.__itavern.catalog.books.find((b) => b.id === id)?.entries?.[0]?.enabled === true, newBookId);
    // trigger test tab
    await page.locator('.v-world-table tbody tr').first().click(); await page.waitForSelector('.v-world-drawer');
    await page.locator('.v-world-drawer .drawer-tab', { hasText: '触发测试' }).click();
    await page.locator('.v-world-drawer textarea').fill('她抬头看了看潮汐塔的钟楼，钟声正好响起。');
    await page.locator('.v-world-drawer .test-run-row button').click(); await page.waitForSelector('.v-world-drawer .test-result');
    const testText = await page.locator('.v-world-drawer .test-result').innerText(); assert.ok(testText.includes('命中 1 条')); assert.ok(testText.includes('钟楼规则'));
    await page.locator('.v-world-drawer .drawer-head .icon-btn').click();
    // scope: bind to character, then switch to global -> character bookIds must sync
    await page.locator('.book-head-actions select').first().selectOption('character');
    await page.waitForFunction((id) => { const b = window.__itavern.catalog.books.find((x) => x.id === id); return b?.scopeKey === 'character' && !!b?.linkedCharId; }, newBookId);
    await page.waitForFunction((cid) => window.__itavern.catalog.characters.find((c) => c.id === cid)?.bookIds?.includes(window.__itavern.catalog.selectedBookId), charId);
    await page.locator('.book-head-actions select').first().selectOption('global');
    await page.waitForFunction((id) => window.__itavern.catalog.books.find((b) => b.id === id)?.scopeKey === 'global' && !window.__itavern.catalog.books.find((b) => b.id === id)?.linkedCharId, newBookId);
    await page.waitForFunction((cid) => !window.__itavern.catalog.characters.find((c) => c.id === cid)?.bookIds?.includes(window.__itavern.catalog.selectedBookId), charId);
    await page.screenshot({ path: path.join(shots, 'vue-e2e-world.png') });
  });

  await step('世界书撤销：删除条目/整本书后从提示撤销恢复', async () => {
    const newBookId = await page.evaluate(() => window.__itavern.catalog.selectedBook.id);
    await page.locator('.v-world-table tbody tr').first().click(); await page.waitForSelector('.v-world-drawer');
    await page.locator('.v-world-drawer .drawer-tab', { hasText: '规则' }).click();
    await page.locator('.v-world-drawer .btn-delete', { hasText: '删除条目' }).click();
    await page.locator('.v-world-drawer .v-inline-confirm .btn-danger').click();
    await page.waitForFunction((id) => window.__itavern.catalog.books.find((b) => b.id === id)?.entries?.length === 0, newBookId);
    await page.locator('.v-toast .btn', { hasText: '撤销' }).click();
    await page.waitForFunction((id) => window.__itavern.catalog.books.find((b) => b.id === id)?.entries?.length === 1, newBookId);
    const restored = await page.evaluate((id) => window.__itavern.catalog.books.find((b) => b.id === id).entries[0], newBookId); assert.equal(restored.title, '钟楼规则'); assert.ok(restored.content.includes('三十分钟') || restored.content.includes('三分钟')); assert.deepEqual(restored.keywords, ['钟楼', '潮声']);
    await page.locator('.book-head-actions .btn-delete', { hasText: '删除世界书' }).click();
    await page.locator('.v-entry-pane .v-inline-confirm .btn-danger').click();
    await page.waitForFunction((id) => !window.__itavern.catalog.books.some((b) => b.id === id), newBookId);
    await page.locator('.v-toast .btn', { hasText: '撤销' }).click();
    await page.waitForFunction((id) => window.__itavern.catalog.books.some((b) => b.id === id && b.entries?.length === 1), newBookId);
  });

  await step('预设：配置工作区内的提示词启停/排序/编辑/新增/删除撤销，类型化参数、自定义参数/头覆盖，复制与删除撤销', async () => {
    await goTab('config'); await page.waitForSelector('.v-config-view');
    await page.locator('[data-config-tab="presets"]').click(); await page.waitForSelector('[data-preset-editor]');
    assert.ok((await page.locator('.v-preset-row').allInnerTexts()).some((x) => x.includes('实测预设')));
    const presetId = await page.evaluate(() => window.__itavern.catalog.selectedPreset.id); importedPresetId = presetId;
    assert.equal(await page.evaluate((id) => window.__itavern.catalog.selectedPresetId === id, presetId), true);
    assert.ok((await page.locator('.v-prompt-row').first().innerText()).includes('主提示词'));
    assert.equal(await page.locator('[data-chat-prompts]').count(), 1, 'chat preset shows prompt stack');
    await page.locator('[data-action="prompt-toggle-0"]').click();
    await page.waitForFunction((id) => window.__itavern.catalog.presets.find((p) => p.id === id)?.prompts?.[0]?.enabled === false, presetId);
    await page.locator('[data-action="prompt-toggle-0"]').click();
    await page.waitForFunction((id) => window.__itavern.catalog.presets.find((p) => p.id === id)?.prompts?.[0]?.enabled === true, presetId);
    // move main down then back up (persisted roundtrip through backend)
    await page.locator('.v-prompt-row[data-prompt-index="0"] .v-text-btn[title="下移"]').click();
    await page.waitForFunction((id) => window.__itavern.catalog.presets.find((p) => p.id === id)?.prompts?.[1]?.name === '主提示词', presetId);
    const movedBack = await page.evaluate((id) => window.__itavern.catalog.presets.find((p) => p.id === id).prompts.map((p) => p.name), presetId); assert.deepEqual(movedBack.slice(0, 2), ['Char Description', '主提示词']);
    await page.locator('.v-prompt-row[data-prompt-index="1"] .v-text-btn[title="上移"]').click();
    await page.waitForFunction((id) => window.__itavern.catalog.presets.find((p) => p.id === id)?.prompts?.[0]?.name === '主提示词', presetId);
    // edit prompt
    await page.locator('.v-prompt-row[data-prompt-index="0"] .v-prompt-main').click(); await page.waitForSelector('[data-prompt-editor]');
    await page.locator('[data-prompt-field="content"]').fill('你正在扮演 {{char}}。请始终使用中文，并保持旧港雨夜的克制叙述。');
    await page.locator('[data-action="prompt-save"]').click();
    await page.waitForFunction((id) => window.__itavern.catalog.presets.find((p) => p.id === id)?.prompts?.[0]?.content?.includes('克制叙述'), presetId);
    await page.waitForFunction(() => !document.querySelector('[data-prompt-editor]'));
    // add prompt
    await page.locator('[data-action="prompt-add"]').click(); await page.waitForSelector('[data-prompt-editor]');
    await page.locator('[data-prompt-field="name"]').fill('端到端追加'); await page.locator('[data-prompt-field="content"]').fill('追加内容：{{char}} 会记住今晚的雨。');
    await page.locator('[data-action="prompt-save"]').click();
    await page.waitForFunction((id) => window.__itavern.catalog.presets.find((p) => p.id === id)?.prompts?.some((p) => p.name === '端到端追加'), presetId);
    // delete the appended prompt and undo
    await page.locator('.v-prompt-row', { hasText: '端到端追加' }).locator('.v-prompt-main').click(); await page.waitForSelector('[data-prompt-editor]');
    await page.locator('[data-action="prompt-delete"]').click();
    await page.waitForFunction((id) => !window.__itavern.catalog.presets.find((p) => p.id === id)?.prompts?.some((p) => p.name === '端到端追加'), presetId);
    await page.locator('.v-toast .btn', { hasText: '撤销' }).click();
    await page.waitForFunction((id) => window.__itavern.catalog.presets.find((p) => p.id === id)?.prompts?.some((p) => p.name === '端到端追加'), presetId);
    const promptCount = await page.evaluate((id) => window.__itavern.catalog.presets.find((p) => p.id === id).prompts.length, presetId);
    // typed override: preset temperature supersedes model advanced default
    await page.locator('[data-param-scope="preset"][data-param-kind="chat"][data-param-key="temperature"]').fill('0.6');
    // blanking a typed override makes that field inherit the model advanced value again
    for (const key of ['frequency_penalty', 'presence_penalty', 'context']) await page.locator(`[data-param-scope="preset"][data-param-kind="chat"][data-param-key="${key}"]`).fill('');
    // custom params & custom headers stored on the preset (highest priority layer)
    await page.locator('[data-preset-extra]').fill(JSON.stringify({ top_k: 20, shared: 'preset', preset_only: true }));
    await page.locator('[data-preset-headers]').fill(JSON.stringify({ 'x-tier': 'preset', 'X-Preset-Only': '2' }));
    await page.locator('[data-action="preset-save-overrides"]').click();
    await page.waitForFunction((id) => { const p = window.__itavern.catalog.presets.find((x) => x.id === id); return p?.params?.temperature === 0.6 && !('context' in (p?.params || {})) && !('frequency_penalty' in (p?.params || {})) && p?.extraParams?.shared === 'preset' && p?.extraHeaders?.['x-tier'] === 'preset'; }, presetId);
    const persisted = (await api('/api/presets')).items.find((p) => p.id === presetId);
    assert.equal(persisted.params.temperature, 0.6); assert.equal(persisted.extraParams.top_k, 20); assert.equal(persisted.extraHeaders['X-Preset-Only'], '2'); assert.notEqual(persisted.params.max_tokens, undefined, 'omitted typed keys are stored only when explicitly sent');
    // duplicate -> set default on copy -> restore original default -> delete copy -> undo
    await page.locator('[data-action="preset-duplicate"]').click();
    await page.waitForFunction(() => window.__itavern.catalog.presets.length === 2);
    const copy = await page.evaluate(() => window.__itavern.catalog.presets.find((p) => p.name.includes('（副本）')));
    assert.ok(copy); assert.equal(copy.isDefault, false); assert.equal(copy.extraParams.top_k, 20); assert.equal(copy.kind, 'chat');
    assert.equal(await page.evaluate((id) => window.__itavern.catalog.selectedPresetId === id, copy.id), true);
    await page.locator('.v-preset-actions .btn', { hasText: '设为默认对话预设' }).click();
    await page.waitForFunction((id) => window.__itavern.catalog.presets.find((p) => p.id === id)?.isDefault === true, copy.id);
    assert.equal(await page.evaluate((id) => window.__itavern.catalog.presets.find((p) => p.id === id).isDefault, presetId), false);
    assert.equal(await page.evaluate(() => window.__itavern.catalog.presets.filter((p) => p.isDefault).length), 1);
    let apiPresets = (await api('/api/presets')).items; assert.equal(apiPresets.find((p) => p.id === copy.id).isDefault, true); assert.equal(apiPresets.find((p) => p.id === presetId).isDefault, false);
    await page.locator(`[data-preset-id="${presetId}"]`).click(); await sleep(150);
    await page.locator('.v-preset-actions .btn', { hasText: '设为默认对话预设' }).click();
    await page.waitForFunction((id) => window.__itavern.catalog.presets.find((p) => p.id === id)?.isDefault === true, presetId);
    assert.equal(await page.evaluate((id) => window.__itavern.catalog.presets.find((p) => p.id === id).isDefault, copy.id), false);
    await page.locator(`[data-preset-id="${copy.id}"]`).click(); await sleep(150);
    await page.locator('[data-action="preset-delete"]').click();
    await page.locator('.v-preset-editor .v-inline-confirm .btn-danger').click();
    await page.waitForFunction(() => window.__itavern.catalog.presets.length === 1);
    await page.locator('.v-toast .btn', { hasText: '撤销' }).click();
    await page.waitForFunction((id) => window.__itavern.catalog.presets.length === 2 && window.__itavern.catalog.presets.some((p) => p.id === id && p.isDefault), presetId);
    assert.equal(await page.evaluate((id) => window.__itavern.catalog.presets.find((p) => p.id === id).isDefault, copy.id), false);
    assert.equal(promptCount >= 4, true);
    await page.screenshot({ path: path.join(shots, 'vue-e2e-presets.png') });
    await goTab('chat');
  });

  await step('记忆：新建笔记分块、范围检索、详情、删除撤销、重建索引', async () => {
    await goTab('memory'); await page.waitForSelector('.v-memory-view .source-item');
    const initialSources = await page.locator('.v-memory-view .source-item').count(); assert.ok(initialSources >= 1);
    await page.locator('.view-actions button', { hasText: '新建笔记' }).click(); await page.waitForSelector('.v-memory-note-drawer');
    await page.locator('.v-memory-note-drawer input[type=text]').first().fill('钟楼值更笔记');
    await page.locator('.v-memory-note-drawer textarea').fill('钟楼的钟为什么停过？值更簿只在十一点整写下停摆三分钟。' + '旧港夜班管理员会把当晚的雾灯、潮汐与钟声依次记在同一页上，从不解释原因。'.repeat(34) + '\n\n潮汐在午夜退去，雾灯在十一点亮起，邮戳来自二十年前的雨夜。');
    await page.locator('.v-memory-note-drawer button[type=submit]').click();
    await page.waitForFunction(() => window.__itavern.catalog.memorySources.some((s) => s.name === '钟楼值更笔记') && window.__itavern.catalog.memoryDetail?.name === '钟楼值更笔记', null, { timeout: 8000 });
    await page.waitForFunction(() => (window.__itavern.catalog.memoryDetail?.chunks?.length || 0) >= 2);
    const note = await page.evaluate(() => ({ id: window.__itavern.catalog.memoryDetail.id, chunks: window.__itavern.catalog.memoryDetail.chunks.length, scope: window.__itavern.catalog.memoryDetail.scopeKey }));
    assert.equal(note.scope, 'global'); assert.ok(note.chunks >= 2);
    // search global scope
    const globalCheck = page.locator('.scope-checks label', { hasText: '全局' }).locator('input'); if (!(await globalCheck.isChecked())) await globalCheck.check();
    await page.fill('#memory-query', '钟楼的钟为什么停过'); await page.locator('.retrieval-search .btn-primary').click();
    await page.waitForFunction(() => window.__itavern.catalog.memoryResults.length > 0);
    const hits = await page.locator('.v-memory-results tbody tr').allInnerTexts(); assert.ok(hits.some((x) => x.includes('钟楼值更笔记'))); assert.ok(hits.some((x) => x.includes('十一点')));
    // backend scope setting persisted
    await waitUntil(async () => (await api('/api/settings')).memory.scope.global === true, 4000, 80, 'memory scope saved');
    // delete & undo via drawer
    await page.locator('.v-memory-drawer .btn-delete', { hasText: '删除资料' }).click();
    await page.locator('.v-memory-drawer .v-inline-confirm .btn-danger').click();
    await page.waitForFunction((id) => !window.__itavern.catalog.memorySources.some((s) => s.id === id), note.id);
    await page.locator('.v-toast .btn', { hasText: '撤销' }).click();
    await page.waitForFunction((id) => window.__itavern.catalog.memorySources.some((s) => s.id === id && s.chunkCount >= 2), note.id);
    // reindex
    await page.locator('.view-actions button', { hasText: '重建索引' }).click();
    await waitUntil(async () => { const t = await page.locator('.v-toast').innerText().catch(() => ''); return t.includes('索引已重建'); }, 5000, 80, 'reindex toast');
    const reindexed = await api('/api/memory'); assert.ok(reindexed.items.length >= 2); assert.ok(reindexed.items.every((s) => s.status === '已索引'));
    await page.screenshot({ path: path.join(shots, 'vue-e2e-memory.png') });
  });

  await step('外观：主题/自定义色盘/界面背景滑块即时生效并持久化，单会话背景独立', async () => {
    await goTab('appearance'); await page.waitForSelector('.v-appearance-view .theme-card');
    // 字体 moved to the appearance workspace, above 全局外观, and persists independently of the settings drawer
    const navLabels = await page.locator('.v-appearance-sidebar .appearance-scope-item').allInnerTexts();
    assert.ok(navLabels[0].includes('字体'), 'font section is first in appearance sidebar: ' + navLabels.slice(0, 3).join(' | ')); assert.ok(navLabels[1].includes('全局外观'));
    await page.locator('[data-appearance-section="typography"]').click();
    await page.waitForSelector('.v-typography-panel');
    assert.ok((await page.locator('.v-typography-panel').innerText()).includes('对话阅读排印'));
    assert.equal(await page.locator('#ui-bg-dim').count(), 0, 'global appearance controls hidden while typography section is active');
    await page.locator('#setting-msg-size').evaluate((el) => { el.value = '19'; el.dispatchEvent(new Event('input', { bubbles: true })); });
    await page.waitForFunction(() => window.__itavern.settings.prefs.msgSize === 19);
    assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--msg-size').trim()), '19px');
    await waitUntil(async () => (await api('/api/settings')).settings.msgSize === 19, 4000, 100, 'msgSize persisted');
    await page.locator('.v-typography-panel .settings-actions .btn', { hasText: '恢复默认' }).click();
    await page.waitForFunction(() => window.__itavern.settings.prefs.msgSize === 17 && Number(window.__itavern.settings.prefs.msgLeading) === 1.75);
    await page.screenshot({ path: path.join(shots, 'vue-e2e-typography.png') });
    await page.locator('[data-appearance-section="global"]').click();
    await page.waitForSelector('.v-appearance-view .theme-card');
    await page.locator('.theme-card', { hasText: '夜蓝琥珀' }).click();
    await page.waitForFunction(() => window.__itavern.settings.prefs.theme === 'indigo-amber');
    assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--canvas').trim().toLowerCase()), '#0e1118');
    await page.locator('.theme-card', { hasText: '自定义' }).click(); await page.waitForSelector('.v-custom-palette .color-field');
    await page.locator('.v-custom-palette .color-field').first().locator('input[type=color]').evaluate((el) => { el.value = '#3366aa'; el.dispatchEvent(new Event('input', { bubbles: true })); });
    await page.waitForFunction(() => window.__itavern.settings.prefs.customTheme.accent === '#3366AA');
    await waitUntil(async () => { const s = await api('/api/settings'); return s.settings.theme === 'custom' && s.settings.customTheme.accent === '#3366AA'; }, 5000, 100, 'custom theme persisted');
    await page.locator('.v-custom-palette .custom-palette-head button').click();
    await page.waitForFunction(() => window.__itavern.settings.prefs.customTheme.accent === '#DA702C');
    // UI background preset + sliders
    await page.locator('.v-appearance-main .bg-option', { hasText: '港雾' }).click();
    await page.waitForFunction(() => window.__itavern.settings.prefs.uiBg.kind === 'harbor');
    await page.waitForFunction(() => { const el = document.getElementById('ui-bg'); return el && el.style.display === 'block' && el.style.backgroundImage.includes('harbor.svg'); });
    await page.locator('#ui-bg-dim').evaluate((el) => { el.value = '0.4'; el.dispatchEvent(new Event('input', { bubbles: true })); });
    await page.waitForFunction(() => Number(window.__itavern.settings.prefs.uiBg.dim) === 0.4);
    const bgLabels = await page.locator('[data-appearance="bg-controls"] .setting-row label').allInnerTexts();
    assert.ok(bgLabels.some((x) => x.includes('压暗')) && bgLabels.some((x) => x.includes('面板不透明度')) && bgLabels.some((x) => x.includes('背景模糊')) && bgLabels.some((x) => x.includes('面板毛玻璃')), 'all four glass/dim controls present: ' + bgLabels.join(' | '));
    await page.locator('#ui-bg-opacity').evaluate((el) => { el.value = '0.72'; el.dispatchEvent(new Event('input', { bubbles: true })); });
    await page.locator('#ui-bg-blur').evaluate((el) => { el.value = '6'; el.dispatchEvent(new Event('input', { bubbles: true })); });
    await page.locator('#ui-bg-glass').evaluate((el) => { el.value = '9'; el.dispatchEvent(new Event('input', { bubbles: true })); });
    await page.waitForFunction(() => Number(window.__itavern.settings.prefs.uiBg.blur) === 6 && Number(window.__itavern.settings.prefs.uiBg.opacity) === 0.72 && Number(window.__itavern.settings.prefs.uiBg.glass) === 9);
    // sliders must actually reach the Vue surfaces, not only legacy class names
    const glassCss = await page.evaluate(() => { const root = getComputedStyle(document.documentElement); const main = document.querySelector('.v-appearance-main'); const cs = main ? getComputedStyle(main) : null; return { blurVar: root.getPropertyValue('--glass-blur').trim(), dimVar: root.getPropertyValue('--ui-dim').trim(), panelVar: root.getPropertyValue('--surface-panel').trim(), assistantVar: root.getPropertyValue('--surface-assistant').trim(), bodyClass: document.body.classList.contains('glass-on'), backdrop: cs ? (cs.backdropFilter || cs.webkitBackdropFilter || '') : '' }; });
    assert.equal(glassCss.blurVar, '9px'); assert.equal(glassCss.dimVar, '0.4'); assert.ok(glassCss.panelVar.startsWith('rgba(') && glassCss.panelVar.includes('0.72'), 'panel opacity driven by slider: ' + glassCss.panelVar); assert.ok(glassCss.assistantVar.startsWith('rgba('), 'dialog surface also translucent: ' + glassCss.assistantVar); assert.equal(glassCss.bodyClass, true); assert.ok(glassCss.backdrop.includes('blur(9px)'), 'backdrop-filter applied to Vue panels: ' + glassCss.backdrop);
    await waitUntil(async () => { const s = await api('/api/settings'); return s.settings.uiBg.kind === 'harbor' && Number(s.settings.uiBg.dim) === 0.4 && Number(s.settings.uiBg.blur) === 6 && Number(s.settings.uiBg.opacity) === 0.72 && Number(s.settings.uiBg.glass) === 9; }, 5000, 100, 'ui background persisted');
    // Changing the general UI background image (not only the dedicated extract button) must recolor the whole theme.
    await page.locator('.theme-card', { hasText: '夜蓝琥珀' }).click(); await page.waitForFunction(() => window.__itavern.settings.prefs.theme === 'indigo-amber');
    assert.equal((await page.locator('.bg-options').first().locator('.bg-option').last().innerText()).includes('上传图片并配色'), true, 'background upload explicitly promises synchronized palette');
    await page.locator('.v-appearance-view input[type=file]').nth(1).setInputFiles(cardPath);
    await waitUntil(async () => { const s = await api('/api/settings'); return s.settings.theme === 'custom' && s.settings.uiBg.kind === 'custom' && s.settings.customTheme?.accent; }, 8000, 80, 'background upload palette persisted');
    const synced = await page.evaluate(() => { const s = window.__itavern.settings.prefs, root = getComputedStyle(document.documentElement), bg = document.getElementById('ui-bg'); return { theme: s.theme, customTheme: s.customTheme, accent: root.getPropertyValue('--accent').trim().toUpperCase(), canvas: root.getPropertyValue('--canvas').trim().toUpperCase(), bgKind: s.uiBg.kind, display: bg?.style.display, image: bg?.style.backgroundImage || '', toast: document.querySelector('.v-toast')?.innerText || '' }; });
    assert.equal(synced.theme, 'custom'); assert.equal(synced.accent, synced.customTheme.accent.toUpperCase(), 'visible accent CSS variable follows extracted palette'); assert.equal(synced.canvas, synced.customTheme.canvas.toUpperCase(), 'visible canvas variable follows extracted palette'); assert.equal(synced.bgKind, 'custom'); assert.equal(synced.display, 'block'); assert.ok(synced.image.startsWith('url("data:image/')); assert.ok(synced.toast.includes('背景与配色已更新'));
    await page.screenshot({ path: path.join(shots, 'v1.3.2-background-palette-sync.png') });
    // Simulate an old saved state (custom background + mismatched preset theme, no sync marker): entering Appearance heals it once from the stored image.
    await page.evaluate(() => { const s = window.__itavern.settings; s.prefs.theme = 'indigo-amber'; delete s.prefs.uiBg.paletteSynced; s.apply(); });
    await goTab('chat'); await goTab('appearance'); await page.waitForFunction(() => window.__itavern.settings.prefs.theme === 'custom' && window.__itavern.settings.prefs.uiBg.paletteSynced === true, null, { timeout: 8000 });
    await waitUntil(async () => { const s = await api('/api/settings'); return s.settings.theme === 'custom' && s.settings.uiBg.paletteSynced === true; }, 8000, 80, 'legacy background palette healed and persisted');
    const healed = await page.evaluate(() => { const p = window.__itavern.settings.prefs, root = getComputedStyle(document.documentElement); return { accent: root.getPropertyValue('--accent').trim().toUpperCase(), expected: p.customTheme.accent.toUpperCase(), toast: document.querySelector('.v-toast')?.innerText || '' }; });
    assert.equal(healed.accent, healed.expected, 'healed existing background palette updates visible CSS'); assert.ok(healed.toast.includes('背景配色已同步'));
    // palette image upload (dedicated entry shares the same pipeline)
    await page.locator('.v-appearance-view input[type=file]').first().setInputFiles(cardPath);
    await page.waitForFunction(() => window.__itavern.settings.prefs.uiBg.kind === 'custom' && window.__itavern.settings.prefs.uiBg.custom.startsWith('data:image/'), null, { timeout: 8000 });
    const pal = await page.evaluate(() => ({ theme: window.__itavern.settings.prefs.theme, ct: window.__itavern.settings.prefs.customTheme, bg: window.__itavern.settings.prefs.uiBg.custom.slice(0, 30) }));
    assert.equal(pal.theme, 'custom'); assert.ok(/^#[0-9A-F]{6}$/.test(pal.ct.accent) && /^#[0-9A-F]{6}$/.test(pal.ct.canvas)); assert.ok(pal.bg.startsWith('data:image/jpeg'));
    // reset global appearance
    await page.locator('.view-actions button', { hasText: '重置全局外观' }).click();
    await page.waitForFunction(() => window.__itavern.settings.prefs.theme === 'ink-copper' && window.__itavern.settings.prefs.uiBg.kind === 'none');
    await page.waitForFunction(() => document.getElementById('ui-bg')?.style.display === 'none');
    // conversation scope
    await page.locator('.v-appearance-sidebar .appearance-scope-item', { hasText: '测试角色·临' }).first().click();
    await page.waitForFunction(() => window.__itavern.settings.appearanceScope.scope === 'conversation' && !!window.__itavern.settings.appearanceScope.convId);
    const convId = await page.evaluate(() => window.__itavern.settings.appearanceScope.convId);
    await page.locator('.v-appearance-main .bg-option', { hasText: '信笺' }).click();
    await page.waitForFunction((id) => window.__itavern.session.sessions.find((s) => s.id === id)?.appearance?.kind === 'letter', convId);
    assert.ok((await page.locator('.v-appearance-sidebar').innerText()).includes('信笺'));
    await waitUntil(async () => { const s = await api(`/api/sessions/${convId}`); return s.appearance?.kind === 'letter'; }, 5000, 100, 'conversation appearance persisted');
    await page.waitForSelector('[data-session-palette] .v-session-palette-swatches i');
    assert.ok((await page.locator('[data-session-palette]').innerText()).includes('内置背景自动配色'));
    // upload a custom conversation background: palette is extracted automatically and persisted with the appearance
    await page.locator('.v-appearance-view input[type=file]').last().setInputFiles(cardPath);
    await page.waitForFunction((id) => { const a = window.__itavern.session.sessions.find((s) => s.id === id)?.appearance; return a?.kind === 'custom' && a.palette?.source === 'custom' && /^#[0-9A-F]{6}$/.test(a.palette?.accent || ''); }, convId, { timeout: 10000 });
    const convAppearance = await page.evaluate((id) => window.__itavern.session.sessions.find((s) => s.id === id).appearance, convId);
    assert.ok(['accent', 'canvas', 'panel', 'text'].every((k) => /^#[0-9A-F]{6}$/.test(convAppearance.palette[k])), 'auto palette has normalized hex colors');
    await waitUntil(async () => { const s = await api(`/api/sessions/${convId}`); return s.appearance?.kind === 'custom' && s.appearance?.palette?.source === 'custom' && s.appearance.palette.accent === convAppearance.palette.accent; }, 5000, 100, 'auto palette persisted in SQLite');
    assert.ok((await page.locator('[data-session-palette]').innerText()).includes('自动取色'));
    await page.screenshot({ path: path.join(shots, 'vue-e2e-appearance-palette.png') });
    // open that conversation in chat: the thread overrides theme variables and its dialog boxes follow the extracted palette
    await goTab('chat');
    await page.evaluate(async (id) => { await window.__itavern.chat.switchConversation(id); }, convId);
    await page.waitForFunction((id) => window.__itavern.session.activeId === id && document.querySelector('.v-thread')?.dataset.sessionPalette === 'custom', convId, { timeout: 8000 });
    const themed = await page.evaluate(() => { const t = document.querySelector('.v-thread'); const ts = getComputedStyle(t); const head = document.querySelector('.v-thread-head'); const hs = head ? getComputedStyle(head) : null; const asst = document.querySelector('.v-message.role-assistant'); const user = document.querySelector('.v-message.role-user'); const text = t.querySelector('.v-message-content'); return { accentVar: ts.getPropertyValue('--accent').trim().toUpperCase(), panelVar: ts.getPropertyValue('--surface-panel').trim(), assistantVar: ts.getPropertyValue('--surface-assistant').trim(), headBg: hs ? hs.backgroundColor : '', asstBg: asst ? getComputedStyle(asst).backgroundColor : '', userBg: user ? getComputedStyle(user).backgroundColor : '', textColor: text ? getComputedStyle(text).color : '' }; });
    assert.equal(themed.accentVar, convAppearance.palette.accent, 'thread accent follows auto-extracted accent');
    assert.ok(themed.panelVar.startsWith('rgba(') && themed.assistantVar.startsWith('rgba('), 'session surfaces are tinted RGBA: ' + JSON.stringify(themed));
    assert.ok(themed.headBg.startsWith('rgba('), 'thread header picks up session palette: ' + themed.headBg);
    if (themed.asstBg) assert.ok(themed.asstBg.startsWith('rgba('), 'assistant dialog background picks up session palette: ' + themed.asstBg);
    if (themed.userBg) assert.ok(themed.userBg.startsWith('rgba('), 'user dialog background picks up session palette: ' + themed.userBg);
    await page.screenshot({ path: path.join(shots, 'vue-e2e-appearance.png') });
    // clear the conversation override: palette goes away and thread falls back to global theme
    await goTab('appearance'); await page.waitForSelector('.v-appearance-main .appearance-target');
    await page.locator('.v-appearance-main .appearance-target .btn', { hasText: '清除背景' }).click();
    await page.waitForFunction((id) => { const a = window.__itavern.session.sessions.find((s) => s.id === id)?.appearance; return a?.kind === 'none' && !a.palette; }, convId);
    await waitUntil(async () => { const s = await api(`/api/sessions/${convId}`); return s.appearance?.kind === 'none' && !s.appearance?.palette; }, 5000, 100, 'conversation palette cleared');
  });

  await step('消息渲染开关：JSON 格式化与安全 HTML 净化，流式保持纯文本', async () => {
    await goTab('chat'); await sleep(200);
    await page.evaluate(async (id) => { await window.__itavern.session.selectSession(id); }, sessionId);
    await page.waitForFunction((id) => window.__itavern.session.activeId === id && window.__itavern.session.messages.length === 1, sessionId, { timeout: 8000 });
    const htmlId = 'm-e2e-html'; const jsonId = 'm-e2e-json';
    const htmlPayload = '<div class="safe"><b>加粗安全内容</b><script>window.__xss=1</script><img src="https://example.invalid/x.png" onerror="window.__xss=2"><a href="javascript:window.__xss=3">bad</a><a href="https://example.com/ok">good</a><span style="color: rgb(255, 0, 0); background-image: url(javascript:alert(1))">styled</span></div>';
    const jsonPayload = '值更簿数据如下：\n\n```json\n{"bell":"23:00","fog":true,"count":3,"empty":null,"note":"旧港"}\n```';
    await api(`/api/sessions/${sessionId}/messages`, { method: 'POST', body: JSON.stringify({ id: htmlId, role: 'assistant', candidates: [htmlPayload] }) });
    await api(`/api/sessions/${sessionId}/messages`, { method: 'POST', body: JSON.stringify({ id: jsonId, role: 'assistant', candidates: [jsonPayload] }) });
    await page.evaluate(async () => { await window.__itavern.session.loadLatest(); await window.__itavern.chat.refreshContext().catch(() => {}); });
    await page.waitForFunction((id) => !!document.querySelector(`article[data-message-id="${id}"] .v-markdown`), jsonId, { timeout: 8000 });
    assert.equal(await page.locator(`article[data-message-id="${htmlId}"] .rich-html`).count(), 0, 'HTML disabled by default');
    assert.equal(await page.locator(`article[data-message-id="${jsonId}"] .json-render`).count(), 0, 'JSON render disabled by default');
    assert.equal(await page.locator(`article[data-message-id="${htmlId}"] script`).count(), 0, 'raw HTML must never be injected when disabled');
    await page.evaluate(() => { window.__itavern.settings.updatePref('htmlRender', true); });
    await page.waitForSelector(`article[data-message-id="${htmlId}"] .rich-html b`, { timeout: 8000 });
    const safe = await page.evaluate((id) => { const el = document.querySelector(`article[data-message-id="${id}"]`); const a = [...el.querySelectorAll('a')]; const img = el.querySelector('img'); const span = el.querySelector('.rich-html > div > span'); return { xss: window.__xss ?? null, scripts: el.querySelectorAll('script').length, text: el.querySelector('.rich-html')?.innerText || '', badHref: a[0]?.getAttribute('href') ?? null, goodHref: a[1]?.getAttribute('href') || '', goodTarget: a[1]?.getAttribute('target') || '', goodRel: a[1]?.getAttribute('rel') || '', imgOnerror: img ? img.getAttribute('onerror') : null, imgLoading: img?.getAttribute('loading') || '', spanStyle: span?.getAttribute('style') || '' }; }, htmlId);
    assert.equal(safe.xss, null, 'inline handlers/scripts must not execute'); assert.equal(safe.scripts, 0, 'script node dropped'); assert.ok(safe.text.includes('加粗安全内容')); assert.equal(safe.badHref, null, 'javascript: URL removed'); assert.equal(safe.goodHref, 'https://example.com/ok'); assert.equal(safe.goodTarget, '_blank'); assert.ok(safe.goodRel.includes('noopener') && safe.goodRel.includes('noreferrer')); assert.equal(safe.imgOnerror, null, 'event handler stripped'); assert.equal(safe.imgLoading, 'lazy'); assert.match(safe.spanStyle, /color:\s*rgb\(255,\s*0,\s*0\)/, 'safe colour kept'); assert.ok(!safe.spanStyle.includes('background-image'), 'unsafe CSS function removed'); assert.equal(await page.locator(`article[data-message-id="${htmlId}"] .rich-html > div`).evaluate((el) => el.hasAttribute('class')), false, 'non-language class attributes are stripped by the allowlist');
    const duringStream = await page.evaluate(async (id) => { const chat = window.__itavern.chat; const m = window.__itavern.session.messages.find((x) => x.id === id); chat.streamingId = id; if (m) m.streaming = true; await new Promise((r) => setTimeout(r, 180)); const el = document.querySelector(`article[data-message-id="${id}"]`); const out = { hasRich: !!el?.querySelector('.rich-html'), streamingPlain: !!el?.querySelector('.v-streaming-text'), text: el?.querySelector('.v-streaming-text')?.textContent || '' }; chat.streamingId = null; m.streaming = false; await new Promise((r) => setTimeout(r, 260)); return out; }, htmlId);
    assert.equal(duringStream.hasRich, false); assert.equal(duringStream.streamingPlain, true); assert.ok(duringStream.text.includes('<b>加粗安全内容</b>'), 'streaming HTML stays raw plain text');
    await page.waitForSelector(`article[data-message-id="${htmlId}"] .rich-html b`, { timeout: 8000 });
    await page.evaluate(() => { window.__itavern.settings.updatePref('jsonRender', true); });
    await page.waitForSelector(`article[data-message-id="${jsonId}"] .json-render .json-key`, { timeout: 8000 });
    const json = await page.evaluate((id) => { const el = document.querySelector(`article[data-message-id="${id}"] .json-render`); return { head: el?.querySelector('.json-render-head')?.innerText || '', text: el?.querySelector('.json-block')?.innerText || '', keys: el?.querySelectorAll('.json-key').length || 0, bool: el?.querySelectorAll('.json-boolean').length || 0, nul: el?.querySelectorAll('.json-null').length || 0 }; }, jsonId);
    assert.ok(json.head.includes('JSON') && json.head.includes('行')); assert.ok(json.text.includes('"bell": "23:00"')); assert.ok(json.text.includes('"旧港"')); assert.ok(json.keys >= 5); assert.equal(json.bool, 1); assert.equal(json.nul, 1);
    await waitUntil(async () => { const s = await api('/api/settings'); return s.settings.htmlRender === true && s.settings.jsonRender === true; }, 5000, 100, 'render prefs persisted');
    assert.equal(await page.evaluate(() => window.__xss ?? null), null);
    await page.evaluate(() => { window.__itavern.settings.updatePref('htmlRender', false); window.__itavern.settings.updatePref('jsonRender', false); });
    await page.waitForFunction((id) => !document.querySelector(`article[data-message-id="${id}"] .rich-html`) && !!document.querySelector(`article[data-message-id="${id}"] .v-markdown`), htmlId, { timeout: 8000 });
    await page.waitForFunction((id) => !document.querySelector(`article[data-message-id="${id}"] .json-render`), jsonId, { timeout: 8000 });
  });

  await step('撤销会话删除：恢复会话及其消息并重新选中', async () => {
    const row = page.locator('.v-conv-row').filter({ has: page.locator(`.v-conv-select[data-id="${freshSessionId}"]`) });
    await row.locator('.v-conv-more').click(); await page.waitForSelector('.v-session-drawer');
    await page.locator('.v-session-drawer .btn', { hasText: /^删除会话$/ }).click();
    await page.locator('.v-session-drawer .v-inline-confirm .btn-danger').click();
    await page.waitForFunction((id) => !window.__itavern.session.sessions.some((s) => s.id === id) && window.__itavern.session.sessions.length === 1, freshSessionId, { timeout: 8000 });
    await page.waitForFunction(() => (document.querySelector('.v-toast')?.innerText || '').includes('已删除会话'), null, { timeout: 4000 });
    await page.locator('.v-toast .btn', { hasText: '撤销' }).click();
    await page.waitForFunction((id) => window.__itavern.session.sessions.length === 2 && window.__itavern.session.activeId === id && window.__itavern.session.messages.length === 0, freshSessionId, { timeout: 10000 });
    const restored = await page.evaluate((id) => ({ count: window.__itavern.session.activeSession?.messageCount, title: window.__itavern.session.activeSession?.title, charId: window.__itavern.session.activeSession?.charId }), freshSessionId);
    assert.equal(restored.count, 0); assert.equal(restored.title, '空白对话'); assert.equal(restored.charId, null);
    const apiSessions = (await api('/api/sessions')).items; assert.ok(apiSessions.some((s) => s.id === freshSessionId && s.messageCount === 0 && s.charId === null));
    // switch back to the original session for later steps
    await page.locator(`.v-conv-select[data-id="${sessionId}"]`).click(); await page.waitForFunction((id) => window.__itavern.session.activeId === id, sessionId);
    await page.waitForFunction(() => window.__itavern.session.messages.length === 3);
  });

  await step('撤销角色删除：恢复角色、世界书绑定、关联会话与开场白；清理临时角色', async () => {
    await goTab('library'); await page.waitForSelector('.v-library-view');
    await page.locator('.view-actions button', { hasText: '新建角色' }).click();
    await page.waitForFunction(() => window.__itavern.catalog.selectedCharacter?.name === '未命名角色');
    await page.waitForSelector('.v-edit-form');
    await page.locator('.v-edit-form input[name="name"]').fill('待删除角色');
    await page.locator('.v-edit-form textarea').nth(3).fill('你好，我是临时角色。');
    await page.locator('.v-edit-form .btn-primary', { hasText: '保存角色' }).click();
    await page.waitForFunction(() => window.__itavern.catalog.characters.some((c) => c.name === '待删除角色' && c.firstMes === '你好，我是临时角色。'));
    const tempId = await page.evaluate(() => window.__itavern.catalog.characters.find((c) => c.name === '待删除角色').id);
    await page.waitForFunction((id) => window.__itavern.catalog.selectedCharacterId === id, tempId);
    await page.locator('.v-detail-actions .btn', { hasText: '开始对话' }).click();
    await page.waitForFunction((id) => window.__itavern.app.view === 'chat' && window.__itavern.session.activeSession?.charId === id && window.__itavern.session.messages.length === 1, tempId, { timeout: 8000 });
    await goTab('library'); await page.waitForFunction((id) => window.__itavern.catalog.selectedCharacterId === id, tempId);
    await page.locator('.v-danger-zone .btn', { hasText: /^删除角色$/ }).click();
    await page.locator('.v-library-detail .v-inline-confirm .btn-danger').click();
    await page.waitForFunction((id) => !window.__itavern.catalog.characters.some((c) => c.id === id) && window.__itavern.session.sessions.length === 2, tempId, { timeout: 8000 });
    await page.waitForFunction(() => (document.querySelector('.v-toast')?.innerText || '').includes('已删除角色'), null, { timeout: 4000 });
    await page.locator('.v-toast .btn', { hasText: '撤销' }).click();
    await page.waitForFunction((id) => window.__itavern.catalog.characters.some((c) => c.id === id && c.name === '待删除角色') && window.__itavern.session.sessions.some((s) => s.charId === id && s.messageCount === 1) && window.__itavern.session.sessions.length === 3, tempId, { timeout: 10000 });
    const restored = await page.evaluate((id) => { const c = window.__itavern.catalog.characters.find((x) => x.id === id); const s = window.__itavern.session.sessions.find((x) => x.charId === id); return { name: c?.name, firstMes: c?.firstMes, sid: s?.id, count: s?.messageCount, selected: window.__itavern.catalog.selectedCharacterId === id }; }, tempId);
    assert.equal(restored.name, '待删除角色'); assert.equal(restored.firstMes, '你好，我是临时角色。'); assert.equal(restored.count, 1); assert.equal(restored.selected, true);
    assert.equal((await api(`/api/sessions/${restored.sid}`)).messageCount, 1);
    // cleanup: delete the temp character again and dismiss the undo toast
    await page.locator('.v-danger-zone .btn', { hasText: /^删除角色$/ }).click();
    await page.locator('.v-library-detail .v-inline-confirm .btn-danger').click();
    await page.waitForFunction((id) => !window.__itavern.catalog.characters.some((c) => c.id === id) && window.__itavern.session.sessions.length === 2, tempId, { timeout: 8000 });
    await page.locator('.v-toast .icon-btn').click();
    await goTab('chat'); await page.waitForFunction((id) => window.__itavern.session.sessions.some((s) => s.id === id) && window.__itavern.session.sessions.length === 2, sessionId);
    await page.locator(`.v-conv-select[data-id="${sessionId}"]`).click(); await page.waitForFunction((id) => window.__itavern.session.activeId === id, sessionId);
  });

  let chatModel, chatCfg;
  const modelByKind = {}; const presetByKind = { kind_chat: null }; const cfgByKind = {};
  await step('配置工作区：设置不再保留模型界面；六类模型添加界面顶部横向切换、各自高级参数、自定义参数与请求头', async () => {
    await page.locator('.topbar .icon-btn[title="设置"]').click(); await page.waitForSelector('.v-settings-drawer');
    assert.equal(await page.evaluate(() => window.__itavern.app.settingsTab), 'data');
    assert.deepEqual(await page.locator('.v-settings-drawer .settings-tab').allInnerTexts(), ['功能开关', '数据备份', '账号安全']);
    const drawerText = await page.locator('.v-settings-drawer').innerText();
    assert.equal(drawerText.includes('默认采样参数') || drawerText.includes('模型提供商 · ') || drawerText.includes('还没有模型提供商'), false, 'settings drawer keeps no model management UI');
    assert.ok(drawerText.includes('消息显示与回复') && drawerText.includes('JSON 渲染') && drawerText.includes('HTML 渲染') && drawerText.includes('回复选项'), 'feature switches are the first settings tab');
    assert.equal(await page.locator('.v-settings-drawer [data-testid="feature-switches"] input[role="switch"]').count(), 3);
    assert.equal(await page.locator('.v-settings-drawer #setting-msg-size').count(), 0);
    await page.locator('.v-settings-drawer .settings-tab', { hasText: '数据备份' }).click(); await sleep(100);
    assert.ok((await page.locator('.v-settings-drawer').innerText()).includes('数据与备份'));
    assert.equal(await page.locator('[data-action="settings-go-models"]').count(), 1);
    await page.locator('.v-settings-drawer .overlay-foot button', { hasText: '关闭' }).click(); await page.waitForFunction(() => !window.__itavern.app.settingsOpen);
    await goTab('config'); await page.waitForSelector('.v-config-view');
    assert.deepEqual(await page.locator('.v-config-tab strong').allInnerTexts(), ['模型', '预设', '配置']);
    assert.equal(await page.locator('.ws-tab[data-id="presets"]').count(), 0);
    assert.ok((await page.locator('.ws-tab[data-id="config"]').innerText()).includes('配置'), '预设 top-level workspace replaced by 配置');
    await page.locator('[data-config-tab="models"]').click(); await page.waitForSelector('.v-models-panel');
    const kindLabels = await page.locator('[data-kind-tab]').evaluateAll((els) => els.map((e) => ({ id: e.dataset.kindTab, text: e.innerText.replace(/\s+/g, ' ').trim() })));
    assert.deepEqual(kindLabels.map((x) => x.id), ['chat', 'embedding', 'image', 'rerank', 'stt', 'tts']);
    assert.ok(kindLabels.every((x) => x.text.includes('0 个')));

    async function addModel(kind, cfg) {
      await page.locator(`[data-kind-tab="${kind}"]`).click(); await sleep(50);
      await page.locator('[data-action="model-add"]').click(); await page.waitForSelector('[data-model-form="add"]');
      assert.deepEqual(await page.locator('[data-model-form="add"] [data-model-tab]').evaluateAll((els) => els.map((e) => e.dataset.modelTab)), ['basic', 'params', 'extra', 'headers'], 'advanced settings horizontally switchable at top of model form');
      assert.ok((await page.locator('[data-model-form="add"] [data-model-tab="params"]').innerText()).includes(cfg.kindLabel));
      await page.fill('[data-model-field="name"]', cfg.name); await page.fill('[data-model-field="baseUrl"]', cfg.baseUrl); await page.fill('[data-model-field="apiKey"]', 'sk-local-' + kind); await page.fill('[data-model-field="model"]', cfg.model); await page.fill('[data-model-field="timeout"]', String(cfg.timeout || 20));
      await page.locator('[data-model-tab="params"]').click(); await sleep(30);
      for (const key of cfg.requiredFields) assert.equal(await page.locator(`[data-param-scope="model-add"][data-param-key="${key}"]`).count(), 1, `${kind} advanced form missing ${key}`);
      for (const [key, value] of Object.entries(cfg.defaults || {})) {
        const loc = page.locator(`[data-param-scope="model-add"][data-param-key="${key}"]`);
        const tag = await loc.evaluate((el) => el.tagName);
        if (tag === 'SELECT') await loc.selectOption(String(value)); else await loc.fill(String(value));
      }
      if (cfg.extra) { await page.locator('[data-model-tab="extra"]').click(); await page.fill('[data-model-field="extraParams"]', JSON.stringify(cfg.extra)); }
      if (cfg.headers) { await page.locator('[data-model-tab="headers"]').click(); await page.fill('[data-model-field="extraHeaders"]', JSON.stringify(cfg.headers)); }
      await page.locator('[data-action="model-save-new"]').click();
      await waitUntil(async () => (await api('/api/providers')).items.some((p) => p.name === cfg.name && p.kind === kind), 6000, 80, `model ${cfg.name} saved`);
      await page.waitForFunction(() => !document.querySelector('[data-model-form="add"]'), null, { timeout: 5000 });
      return (await api('/api/providers')).items.find((p) => p.name === cfg.name && p.kind === kind);
    }

    chatModel = await addModel('chat', { kindLabel: '对话模型', name: '本地模拟上游', model: 'mock-model', baseUrl: `http://127.0.0.1:${uport}/v1`, defaults: { temperature: '0.33', top_p: '0.44', max_tokens: '1500', context: '9000', frequency_penalty: '0.15', presence_penalty: '0.25' }, requiredFields: ['temperature', 'top_p', 'max_tokens', 'context', 'frequency_penalty', 'presence_penalty', 'stream', 'stop'], extra: { top_k: 40, shared: 'model', model_only: 'yes' }, headers: { 'X-Tier': 'model', 'X-Model-Only': '1', 'X-Same': 'model' } });
    assert.equal(chatModel.timeout, 20); assert.equal(chatModel.defaults.temperature, 0.33); assert.equal(chatModel.defaults.max_tokens, 1500); assert.equal(chatModel.defaults.stop, undefined, 'empty stop list is omitted'); assert.deepEqual(chatModel.extraParams, { top_k: 40, shared: 'model', model_only: 'yes' }); assert.equal(chatModel.extraHeaders['X-Model-Only'], '1');
    assert.equal(await page.evaluate(() => window.__itavern.settings.configs.length), 0, 'adding a model alone does not auto-save configurations');
    await page.locator('[data-kind-tab="chat"]').click(); await sleep(40);
    await page.locator('[data-model-edit-tab="params"]').click(); await sleep(30);
    await page.locator('[data-param-scope="model-edit"][data-param-key="temperature"]').fill('0.34');
    await page.locator('[data-action="model-save-edit"]').click();
    await waitUntil(async () => (await api('/api/providers')).items.find((p) => p.id === chatModel.id)?.defaults?.temperature === 0.34, 5000, 80, 'model advanced defaults saved');
    chatModel = (await api('/api/providers')).items.find((p) => p.id === chatModel.id);
    modelByKind.chat = chatModel;

    modelByKind.embedding = await addModel('embedding', { kindLabel: '嵌入模型', name: '本地嵌入', model: 'mock-embed', baseUrl: `http://127.0.0.1:${uport}/v1`, requiredFields: ['encoding_format', 'dimensions', 'user'], extra: { provider_emb: true, shared: 'model' }, headers: { 'X-Tier': 'model', 'X-Embed-Only': 'e' } });
    assert.equal(modelByKind.embedding.defaults.encoding_format, 'float'); assert.equal(modelByKind.embedding.defaults.dimensions, null);
    modelByKind.image = await addModel('image', { kindLabel: '图像生成', name: '本地生图', model: 'gpt-image-mock', baseUrl: `http://127.0.0.1:${uport}/v1`, defaults: { n: '2', size: '512x512', output_format: 'webp', quality: 'high', response_format: 'b64_json' }, requiredFields: ['n', 'size', 'quality', 'style', 'response_format', 'output_format', 'background', 'moderation', 'seed', 'negative_prompt'], extra: { steps: 20, shared: 'model' }, headers: { 'X-Tier': 'model', 'X-Img-Only': 'i' } });
    assert.equal(modelByKind.image.defaults.output_format, 'webp'); assert.equal(modelByKind.image.defaults.size, '512x512'); assert.equal(modelByKind.image.defaults.n, 2);
    modelByKind.rerank = await addModel('rerank', { kindLabel: '重排序模型', name: '本地重排', model: 'rerank-mock', baseUrl: `http://127.0.0.1:${uport}/v1`, defaults: { top_n: '6' }, requiredFields: ['top_n', 'return_documents'], extra: { vendor: 'model' }, headers: { 'X-Tier': 'model' } });
    modelByKind.stt = await addModel('stt', { kindLabel: '语音转文字', name: '本地听写', model: 'whisper-mock', baseUrl: `http://127.0.0.1:${uport}/v1`, defaults: { response_format: 'json' }, requiredFields: ['language', 'response_format', 'temperature', 'prompt'], extra: { vendor_stt: 'm' }, headers: { 'X-Audio': 'model' } });
    modelByKind.tts = await addModel('tts', { kindLabel: '文字转语音', name: '本地朗读', model: 'tts-mock', baseUrl: `http://127.0.0.1:${uport}/v1`, defaults: { voice: 'alloy', response_format: 'mp3', speed: '1.0' }, requiredFields: ['voice', 'response_format', 'speed', 'instructions'], extra: { speed: 1.0, model_extra: 'a' }, headers: { 'X-TTS': 'model' } });
    const providerKinds = (await api('/api/providers')).items.map((p) => p.kind).sort(); assert.deepEqual(providerKinds, ['chat', 'embedding', 'image', 'rerank', 'stt', 'tts']);
    const countTexts = await page.locator('[data-kind-tab]').allInnerTexts(); assert.ok(countTexts.every((x) => x.includes('1 个')), 'each model type tab shows its own model');
    await page.screenshot({ path: path.join(shots, 'vue-e2e-models.png') });
  });

  await step('类型化预设：新建图像预设（无提示词栈、专属参数覆盖、自定义参数/头）；其余类型预设与模型分离', async () => {
    await page.locator('[data-config-tab="presets"]').click(); await page.waitForSelector('.v-presets-panel');
    await page.locator('[data-action="preset-add"]').click(); await page.waitForSelector('[data-preset-create]');
    await page.fill('[data-preset-new-name]', '生图覆盖预设'); await page.locator('[data-preset-new-kind]').selectOption('image'); await page.locator('[data-action="preset-create"]').click();
    await page.waitForFunction(() => window.__itavern.catalog.selectedPreset?.name === '生图覆盖预设' && window.__itavern.catalog.selectedPreset?.kind === 'image');
    assert.equal(await page.locator('[data-chat-prompts]').count(), 0, 'non-chat preset has no dialogue prompt stack');
    assert.ok((await page.locator('[data-preset-editor]').innerText()).includes('图像生成'));
    for (const key of ['n', 'size', 'quality', 'style', 'response_format', 'output_format', 'background', 'moderation', 'seed', 'negative_prompt']) assert.equal(await page.locator(`[data-param-scope="preset"][data-param-kind="image"][data-param-key="${key}"]`).count(), 1);
    await page.locator('[data-param-scope="preset"][data-param-kind="image"][data-param-key="n"]').fill('3');
    await page.locator('[data-param-scope="preset"][data-param-kind="image"][data-param-key="size"]').fill('768x768');
    await page.locator('[data-param-scope="preset"][data-param-kind="image"][data-param-key="output_format"]').selectOption('png');
    await page.locator('[data-preset-extra]').fill(JSON.stringify({ steps: 8, shared: 'preset', preset_only: 'yes' }));
    await page.locator('[data-preset-headers]').fill(JSON.stringify({ 'x-tier': 'preset', 'X-Preset-Only': '2' }));
    await page.locator('[data-action="preset-save-overrides"]').click();
    await page.waitForFunction(() => { const p = window.__itavern.catalog.selectedPreset; return p?.params?.n === 3 && p?.params?.size === '768x768' && p?.params?.output_format === 'png' && p?.extraParams?.steps === 8; });
    const imagePreset = await page.evaluate(() => window.__itavern.catalog.selectedPreset);
    presetByKind.image = imagePreset.id;
    assert.equal(imagePreset.params.quality, undefined, 'blank typed override is omitted and inherits model'); assert.equal(imagePreset.extraHeaders['x-tier'], 'preset');
    const makeTypedPreset = async (kind, name, params, extra, headers) => { const p = await api('/api/presets', { method: 'POST', body: JSON.stringify({ name, kind, params, extraParams: extra, extraHeaders: headers }) }); presetByKind[kind] = p.id; return p; };
    await makeTypedPreset('embedding', '嵌入覆盖预设', { dimensions: 3 }, { preset_emb: 'yes', shared: 'preset' }, { 'x-tier': 'preset', 'X-Preset-Only': '2' });
    await makeTypedPreset('rerank', '重排覆盖预设', { top_n: 2, return_documents: true }, { vendor: 'preset' }, { 'X-Tier': 'preset' });
    await makeTypedPreset('stt', '听写覆盖预设', { language: 'zh', response_format: 'verbose_json' }, { vendor_stt: 'p' }, { 'x-audio': 'preset', 'X-Stt-Only': 's' });
    await makeTypedPreset('tts', '朗读覆盖预设', { voice: 'nova', response_format: 'wav', speed: 1.25 }, { speed: 1.5, preset_extra: 'b' }, { 'X-TTS': 'preset' });
    await page.evaluate(async () => { await window.__itavern.catalog.reloadPresets(); });
    await page.waitForFunction(() => window.__itavern.catalog.presets.length >= 7);
    const filterCounts = await page.locator('[data-preset-filter]').allInnerTexts(); assert.ok(filterCounts.some((x) => x.includes('图像生成 1')) && filterCounts.some((x) => x.includes('嵌入模型 1')) && filterCounts.some((x) => x.includes('语音转文字 1')), 'typed preset counts: ' + JSON.stringify(filterCounts));
    presetByKind.kind_chat = importedPresetId;
  });

  await step('配置：保存（模型＋预设）组合为具名配置；实时解析有效参数、预设同键全覆盖、设为当前与连接测试、试聊', async () => {
    await page.locator('[data-config-tab="configs"]').click(); await page.waitForSelector('[data-config-create]');
    async function saveConfig(kind, name) {
      await page.locator('[data-config-field="kind"]').selectOption(kind); await sleep(80);
      const m = modelByKind[kind]; const p = presetByKind[kind] || presetByKind['kind_chat'];
      await page.locator('[data-config-field="modelId"]').selectOption(m.id); await page.locator('[data-config-field="presetId"]').selectOption(p); await page.fill('[data-config-field="name"]', name);
      await page.locator('[data-action="config-save"]').click();
      await waitUntil(async () => await page.evaluate((n) => window.__itavern.settings.configs.some((c) => c.name === n), name), 6000, 80, `config ${name} saved in UI store`);
      await waitUntil(async () => (await api('/api/configs')).items.some((c) => c.name === name), 6000, 80, `config ${name} saved on backend`);
      return page.evaluate((n) => JSON.parse(JSON.stringify(window.__itavern.settings.configs.find((c) => c.name === n))), name);
    }
    chatCfg = await saveConfig('chat', '端到端对话配置'); cfgByKind.chat = chatCfg.id;
    assert.equal(chatCfg.valid, true); assert.equal(chatCfg.kind, 'chat'); assert.equal(chatCfg.modelId, chatModel.id); assert.equal(chatCfg.presetId, importedPresetId);
    assert.equal(chatCfg.resolved.params.temperature, 0.6, 'preset typed override wins over model advanced default 0.34'); assert.equal(chatCfg.resolved.params.top_p, 0.9, 'preset top_p wins over model 0.44'); assert.equal(chatCfg.resolved.params.max_tokens, 1024, 'typed key comes from preset'); assert.equal(chatCfg.resolved.params.frequency_penalty, 0.15, 'inherits model advanced penalty'); assert.equal(chatCfg.resolved.modelDefaults.temperature, 0.34); assert.equal(chatCfg.resolved.presetParams.temperature, 0.6);
    assert.deepEqual(chatCfg.resolved.extraParams, { top_k: 20, shared: 'preset', model_only: 'yes', preset_only: true }, 'custom params merge per key, preset wins conflicts, model-only kept');
    const mergedHeaders = Object.fromEntries(Object.entries(chatCfg.resolved.extraHeaders).map(([k, v]) => [k.toLowerCase(), v]));
    assert.equal(mergedHeaders['x-tier'], 'preset'); assert.equal(mergedHeaders['x-same'], 'model'); assert.equal(mergedHeaders['x-model-only'], '1'); assert.equal(mergedHeaders['x-preset-only'], '2');
    assert.equal(await page.evaluate((id) => window.__itavern.settings.activeConfigId === id && window.__itavern.settings.activeConfig?.valid === true && window.__itavern.settings.connected === true, chatCfg.id), true, 'first saved config becomes current');
    assert.ok((await page.locator('.topbar .connection').innerText()).includes('端到端对话配置'));
    assert.equal(await page.locator(`[data-config-id="${chatCfg.id}"] [data-active-config]`).count(), 1);
    await page.locator(`[data-config-id="${chatCfg.id}"] [data-action="config-test"]`).click();
    await waitUntil(async () => (await page.locator(`[data-config-id="${chatCfg.id}"] .v-config-test-result`).count()) > 0, 6000, 100, 'config connection test');
    assert.ok((await page.locator(`[data-config-id="${chatCfg.id}"] .v-config-test-result`).innerText()).includes('连接成功'));
    for (const [kind, name] of [['embedding', '嵌入配置'], ['image', '生图配置'], ['rerank', '重排配置'], ['stt', '听写配置'], ['tts', '朗读配置']]) {
      const c = await saveConfig(kind, name); cfgByKind[kind] = c.id; assert.equal(c.valid, true); assert.equal(c.kind, kind);
    }
    const cfgs = await page.evaluate(() => window.__itavern.settings.configs);
    assert.equal(cfgs.length, 6); assert.equal(cfgs.filter((c) => c.isDefault).length, 1); assert.equal(cfgs.find((c) => c.isDefault).id, chatCfg.id);
    const imgCfg = cfgs.find((c) => c.id === cfgByKind.image); assert.equal(imgCfg.resolved.params.n, 3); assert.equal(imgCfg.resolved.params.size, '768x768'); assert.equal(imgCfg.resolved.params.output_format, 'png'); assert.equal(imgCfg.resolved.params.quality, 'high', 'unblanked preset key inherits model quality'); assert.equal(imgCfg.resolved.extraParams.steps, 8); assert.equal(imgCfg.resolved.extraParams.shared, 'preset');
    const rerankCfg = cfgs.find((c) => c.id === cfgByKind.rerank); assert.equal(rerankCfg.resolved.params.top_n, 2); assert.equal(rerankCfg.resolved.params.return_documents, true); assert.equal(rerankCfg.resolved.extraParams.vendor, 'preset');
    const ttsCfg = cfgs.find((c) => c.id === cfgByKind.tts); assert.equal(ttsCfg.resolved.params.voice, 'nova'); assert.equal(ttsCfg.resolved.params.response_format, 'wav'); assert.equal(ttsCfg.resolved.params.speed, 1.25); assert.equal(ttsCfg.resolved.extraParams.speed, 1.5, 'preset custom params overlay final body (incl. same-name custom key)'); assert.equal(ttsCfg.resolved.extraParams.model_extra, 'a');
    await page.locator('[data-config-field="kind"]').selectOption('chat'); await sleep(80); await page.locator('[data-config-field="modelId"]').selectOption(chatModel.id); await page.locator('[data-config-field="presetId"]').selectOption(importedPresetId); await page.fill('[data-config-field="name"]', '重复组合'); await page.locator('[data-action="config-save"]').click(); await sleep(300);
    assert.equal((await api('/api/configs')).items.length, 6, 'duplicate model+preset pair is not saved twice'); assert.ok((await page.locator('.v-toast').innerText()).includes('已经保存为配置'));
    await page.locator(`[data-config-id="${chatCfg.id}"] [data-action="config-invoke"]`).click(); await page.waitForSelector('.v-invoke-panel[data-invoke-kind="chat"]');
    await page.locator('.v-invoke-panel [data-invoke-field="input"]').fill('夜安，旧港。'); await page.locator('.v-invoke-panel [data-action="invoke-run"]').click();
    await page.waitForSelector('.v-invoke-result .v-invoke-chat'); await sleep(80);
    assert.ok((await page.locator('.v-invoke-chat').innerText()).includes('回声：夜安，旧港。'));
    const chatReq = lastUpstream.filter((r) => r.path.endsWith('/chat/completions')).at(-1); assert.ok(chatReq);
    assert.equal(chatReq.body.model, 'mock-model'); assert.equal(chatReq.body.temperature, 0.6); assert.equal(chatReq.body.top_p, 0.9); assert.equal(chatReq.body.max_tokens, 1024); assert.equal(chatReq.body.frequency_penalty, 0.15); assert.equal(chatReq.body.presence_penalty, 0.25); assert.equal(chatReq.body.context, undefined, 'internal context budget is not sent upstream'); assert.equal(chatReq.body.top_k, 20); assert.equal(chatReq.body.shared, 'preset'); assert.equal(chatReq.body.model_only, 'yes'); assert.equal(chatReq.body.preset_only, true);
    assert.equal(chatReq.headers['x-tier'], 'preset'); assert.equal(chatReq.headers['x-same'], 'model'); assert.equal(chatReq.headers['x-model-only'], '1'); assert.equal(chatReq.headers['x-preset-only'], '2'); assert.equal(chatReq.headers['authorization'], 'Bearer sk-local-chat');
    await page.screenshot({ path: path.join(shots, 'vue-e2e-config.png') });
  });

  await step('六类模型真实试调用：嵌入 / 生图格式与尺寸 / 重排序 / 音频转写 / 语音合成 / 对话，覆盖层直达上游', async () => {
    async function invoke(kind, prepare) {
      const id = cfgByKind[kind];
      await page.locator(`[data-config-id="${id}"] [data-action="config-invoke"]`).click();
      await page.waitForSelector(`.v-invoke-panel[data-invoke-kind="${kind}"][data-invoke-config="${id}"]`);
      await prepare();
      await page.locator('.v-invoke-panel [data-action="invoke-run"]').click();
      await page.waitForFunction(() => !!document.querySelector('.v-invoke-result') || !!document.querySelector('[data-invoke-error]'), null, { timeout: 10000 });
      await page.waitForFunction(() => { const btn = document.querySelector('.v-invoke-panel [data-action="invoke-run"]'); return !btn || !(btn).disabled; }, null, { timeout: 10000 });
      if (await page.locator('[data-invoke-error]').count()) throw new Error('invoke error: ' + await page.locator('[data-invoke-error]').innerText());
    }
    await invoke('embedding', async () => { await page.locator('.v-invoke-panel [data-invoke-field="input"]').fill('旧港的雨声\n档案馆的铜灯'); });
    assert.equal(await page.locator('.v-invoke-vector').count(), 2); assert.ok((await page.locator('.v-invoke-result').innerText()).includes('维度 3')); assert.ok((await page.locator('.v-invoke-vector').first().innerText()).includes('[0.1100, 0.2200, 0.3300]'));
    let req = lastUpstream.filter((r) => r.path.endsWith('/embeddings')).at(-1); assert.equal(req.body.model, 'mock-embed'); assert.equal(req.body.dimensions, 3); assert.equal(req.body.encoding_format, 'float'); assert.equal(req.body.provider_emb, true); assert.equal(req.body.shared, 'preset'); assert.equal(req.body.preset_emb, 'yes'); assert.equal(req.headers['x-tier'], 'preset'); assert.equal(req.headers['x-preset-only'], '2'); assert.equal(req.headers['x-embed-only'], 'e');
    await invoke('image', async () => { await page.locator('.v-invoke-panel [data-invoke-field="prompt"]').fill('雨夜旧港档案馆，铜灯，石阶水光'); await page.locator('.v-invoke-panel [data-invoke-field="negativePrompt"]').fill('文字水印'); });
    const imgSrc = await page.locator('.v-invoke-images img').first().getAttribute('src'); assert.ok(imgSrc.startsWith('data:image/png;base64,'), 'output_format from preset override drives returned image MIME: ' + imgSrc.slice(0, 40)); assert.ok((await page.locator('.v-invoke-result').innerText()).includes('768x768'));
    req = lastUpstream.filter((r) => r.path.endsWith('/images/generations')).at(-1); assert.equal(req.body.model, 'gpt-image-mock'); assert.equal(req.body.prompt, '雨夜旧港档案馆，铜灯，石阶水光'); assert.equal(req.body.negative_prompt, '文字水印'); assert.equal(req.body.n, 3); assert.equal(req.body.size, '768x768'); assert.equal(req.body.output_format, 'png'); assert.equal(req.body.response_format, 'b64_json'); assert.equal(req.body.quality, 'high'); assert.equal(req.body.steps, 8); assert.equal(req.body.preset_only, 'yes'); assert.equal(req.body.shared, 'preset'); assert.equal(req.headers['x-tier'], 'preset'); assert.equal(req.headers['x-img-only'], 'i');
    await invoke('rerank', async () => {});
    assert.equal(await page.locator('.v-invoke-rerank li').count(), 2); const rrTexts = await page.locator('.v-invoke-rerank li').allInnerTexts(); assert.ok(rrTexts[0].includes('地下二层的黄铜钥匙') && rrTexts[0].includes('0.8000')); assert.ok(rrTexts[1].includes('档案馆的铜灯永不熄灭'));
    req = lastUpstream.filter((r) => r.path.endsWith('/rerank')).at(-1); assert.equal(req.body.model, 'rerank-mock'); assert.equal(req.body.top_n, 2); assert.equal(req.body.return_documents, true); assert.equal(req.body.vendor, 'preset'); assert.equal(req.headers['x-tier'], 'preset');
    await invoke('stt', async () => { await page.locator('.v-invoke-panel [data-invoke-field="audio"]').setInputFiles({ name: '雨夜.wav', mimeType: 'audio/wav', buffer: Buffer.from('RIFF....WAVEfake-audio-bytes') }); await sleep(120); });
    assert.ok((await page.locator('[data-invoke-transcript]').innerText()).includes('别打开那封信'));
    req = lastUpstream.filter((r) => r.path.endsWith('/audio/transcriptions')).at(-1); const rawText = req.raw.toString('latin1'); for (const needle of ['whisper-mock', 'verbose_json', 'name="language"', 'zh', 'vendor_stt', 'name="file"; filename="', 'fake-audio-bytes']) assert.ok(rawText.includes(needle), 'multipart transcriptions missing ' + needle); assert.ok(req.headers['content-type'].startsWith('multipart/form-data; boundary=')); assert.equal(req.headers['x-audio'], 'preset'); assert.equal(req.headers['x-stt-only'], 's'); assert.equal(req.headers['x-tier'], undefined, 'STT preset does not inherit unrelated chat custom headers');
    await invoke('tts', async () => { await page.locator('.v-invoke-panel [data-invoke-field="input"]').fill('雨停之前，别打开那封信。'); });
    const audioSrc = await page.locator('[data-invoke-audio]').getAttribute('src'); assert.ok(audioSrc.startsWith('data:audio/mpeg;base64,')); assert.ok((await page.locator('.v-invoke-result').innerText()).includes('8 字节'));
    req = lastUpstream.filter((r) => r.path.endsWith('/audio/speech')).at(-1); assert.equal(req.body.model, 'tts-mock'); assert.equal(req.body.input, '雨停之前，别打开那封信。'); assert.equal(req.body.voice, 'nova'); assert.equal(req.body.response_format, 'wav'); assert.equal(req.body.speed, 1.5); assert.equal(req.body.model_extra, 'a'); assert.equal(req.body.preset_extra, 'b'); assert.equal(req.headers['x-tts'], 'preset');
    await page.screenshot({ path: path.join(shots, 'vue-e2e-invoke-tts.png') });
  });

  await step('经典对话：输入框发送消息，经当前对话配置调用 mock 上游，流式显示并持久化', async () => {
    await goTab('chat');
    await page.waitForFunction((id) => window.__itavern.app.view === 'chat' && window.__itavern.session.activeId === id && !window.__itavern.chat.isStreaming, sessionId, { timeout: 8000 });
    const seeded = await page.evaluate(() => JSON.parse(JSON.stringify(window.__itavern.session.messages)));
    assert.equal(seeded.length, 3, 'seed session holds the greeting and two rendering fixtures');
    const promptText = '夜安，旧港。请记住雾灯。'; const upstreamBefore = lastUpstream.length;
    await page.fill('#composer-input', promptText);
    await page.waitForFunction((chatId) => { const btn = document.querySelector('#send-btn'); return !!btn && !btn.disabled && window.__itavern.settings.activeChatConfig?.id === chatId; }, chatCfg.id);
    await page.locator('#send-btn').click();
    await page.waitForFunction(({ sid, count }) => { const s = window.__itavern.session; const c = window.__itavern.chat; return s.activeId === sid && s.messages.length === count && !c.isStreaming && c.composer === ''; }, { sid: sessionId, count: seeded.length + 2 }, { timeout: 15000 });
    await waitUntil(async () => (await api(`/api/sessions/${sessionId}`)).messageCount === seeded.length + 2, 6000, 80, 'classic chat messages persisted');
    const tail = await page.evaluate(() => JSON.parse(JSON.stringify(window.__itavern.session.messages.slice(-2))));
    const sent = lastUpstream.slice(upstreamBefore).filter((r) => r.path.endsWith('/chat/completions')).at(-1); assert.ok(sent, 'classic send must call the mock upstream');
    assert.ok(Array.isArray(sent.body.messages) && sent.body.messages.some((m) => m.role === 'user' && m.content === promptText), 'assembled context carries the typed user message');
    // The mock echoes the final context message verbatim (here the character's trailing post-history instruction).
    const contextLast = sent.body.messages.at(-1)?.content || ''; assert.ok(contextLast); const expectedReply = `回声：${contextLast}`; assert.notEqual(expectedReply, `回声：${promptText}`);
    assert.deepEqual(tail.map((m) => m.role), ['user', 'assistant']);
    assert.equal(tail[0].candidates[0], promptText); assert.equal(tail[1].candidates[0], expectedReply); assert.equal(tail[1].stopped, false); assert.ok(tail[1].id); assert.equal(tail[1].sequence, seeded.at(-1).sequence + 2);
    const persisted = (await api(`/api/sessions/${sessionId}/messages?limit=20`)).messages.slice(-2);
    assert.deepEqual(persisted.map((m) => ({ role: m.role, text: m.candidates[0] })), [{ role: 'user', text: promptText }, { role: 'assistant', text: expectedReply }]);
    assert.equal(sent.body.model, 'mock-model'); assert.equal(sent.body.stream, true); assert.equal(sent.body.temperature, 0.6); assert.equal(sent.body.max_tokens, 1024); assert.equal(sent.body.top_k, 20); assert.equal(sent.headers['x-tier'], 'preset');
    await waitUntil(async () => { const users = await page.locator('.v-messages-scroller .v-message.role-user .v-message-content').allInnerTexts(); const replies = await page.locator('.v-messages-scroller .v-message.role-assistant .v-message-content').allInnerTexts(); return users.at(-1)?.includes(promptText) && replies.at(-1)?.includes(expectedReply); }, 6000, 80, 'sent prompt and streamed reply rendered');
    await page.screenshot({ path: path.join(shots, 'vue-e2e-chat-send.png') });
  });

  await step('设置「功能开关」：三个开关与外观分离且默认关闭；开启回复选项后真实模型自动给四个紧凑选项，点击只填入输入框不发送，可换一批', async () => {
    await goTab('chat'); await page.waitForSelector('#composer-input');
    assert.equal(await page.locator('[data-testid="reply-options"]').count(), 0, 'default off: no suggestions strip or options call');
    await page.locator('.topbar .icon-btn[title="设置"]').click(); const settingsDrawer = page.locator('.v-settings-drawer'); await settingsDrawer.waitFor({ state: 'visible' });
    const optionLabel = page.locator('[data-testid="reply-options-setting"]'); await optionLabel.waitFor(); const toggle = optionLabel.locator('input[role="switch"]'); await toggle.waitFor({ state: 'attached' });
    assert.equal(await toggle.isChecked(), false); const renderGroup = await page.locator('[data-testid="reply-options-setting"]').evaluate((el) => { const box = el.parentElement; return { text: box.innerText, switches: box.querySelectorAll('input[role="switch"]').length }; });
    assert.equal(renderGroup.switches, 3); assert.ok(renderGroup.text.includes('JSON 渲染') && renderGroup.text.includes('HTML 渲染') && renderGroup.text.includes('回复选项'));
    assert.equal(await settingsDrawer.locator('[data-testid="settings-features"] .help-tip-btn').count(), 1, 'render/reply help lives with the moved switches');
    const beforeEnable = lastUpstream.length; await optionLabel.click(); await page.waitForFunction(() => window.__itavern.settings.prefs.replyOptions === true); await waitUntil(async () => (await api('/api/settings')).settings.replyOptions === true, 5000, 80, 'replyOptions preference saved alongside render prefs');
    await page.keyboard.press('Escape'); await settingsDrawer.waitFor({ state: 'detached' });
    await goTab('appearance'); await page.locator('[data-appearance-section="global"]').click(); const appearanceText = await page.locator('.v-appearance-view').innerText();
    assert.equal(await page.locator('.v-appearance-view input[role="switch"]').count(), 0, 'appearance keeps no feature switches');
    assert.ok(!appearanceText.includes('JSON 渲染') && !appearanceText.includes('HTML 渲染') && !appearanceText.includes('回复选项') && !appearanceText.includes('消息显示与回复'), 'appearance keeps only visual settings');
    await goTab('chat'); await page.waitForSelector('[data-testid="reply-option-0"]', { timeout: 8000 });
    const shown = await page.locator('.v-reply-option').allInnerTexts(); assert.deepEqual(shown, ['先听听窗外雨声', '问她铜灯上的刻字', '把门掩好再靠近些', '笑着递过手中的伞']);
    const layout = await page.evaluate(() => { const bar = document.querySelector('[data-testid="reply-options"]'), inner = document.querySelector('.v-composer-inner'), btns = Array.from(document.querySelectorAll('.v-reply-option')); return { barBottom: bar.getBoundingClientRect().bottom, innerTop: inner.getBoundingClientRect().top, barH: inner ? bar.getBoundingClientRect().height : 0, heights: btns.map((b) => b.getBoundingClientRect().height), widths: btns.map((b) => b.getBoundingClientRect().width) }; });
    assert.ok(layout.barBottom <= layout.innerTop + 1, 'options sit directly above the input box'); assert.ok(layout.barH <= 48, 'compact bar height ' + JSON.stringify(layout)); assert.ok(layout.heights.every((h) => h >= 24 && h <= 30), 'compact option pills'); assert.ok(Math.max(...layout.widths) <= 260);
    await page.screenshot({ path: path.join(shots, 'vue-e2e-reply-options.png') });
    const optionCalls = lastUpstream.slice(beforeEnable).filter((r) => r.path.endsWith('/chat/completions')); assert.equal(optionCalls.length, 1, 'one options call, no polluted main-chat call'); assert.equal(optionCalls[0].body.stream, false); assert.equal(optionCalls[0].body.max_tokens, 360); assert.equal(optionCalls[0].body.model, 'mock-model'); assert.ok(String(optionCalls[0].body.messages?.[0]?.content || '').includes('快捷回复建议器')); assert.ok(!JSON.stringify(optionCalls[0].body).includes('sk-'));
    const countBefore = await page.locator('.v-messages-scroller .v-message').count(); await page.locator('[data-testid="reply-options-refresh"]').click(); await page.waitForSelector('[data-testid="reply-option-0"]'); await waitUntil(async () => lastUpstream.slice(beforeEnable).filter((r) => r.path.endsWith('/chat/completions')).length === 2, 5000, 60, 'refresh forces second generation'); assert.equal(await page.locator('.v-message').count(), countBefore);
    assert.equal(await page.locator('#composer-input').inputValue(), ''); await page.locator('[data-testid="reply-option-1"]').click();
    await page.waitForFunction(() => window.__itavern.chat.composer === '问她铜灯上的刻字' && document.activeElement?.id === 'composer-input');
    assert.equal(await page.locator('#composer-input').inputValue(), '问她铜灯上的刻字'); assert.equal(await page.locator('[data-testid="reply-options"]').count(), 0, 'picking folds suggestions'); assert.equal(await page.locator('.v-message').count(), countBefore, 'picking never sends a message'); assert.equal(await page.evaluate(() => window.__itavern.app.view), 'chat');
    await page.locator('.topbar .icon-btn[title="设置"]').click(); await settingsDrawer.waitFor({ state: 'visible' }); const reopenOption = page.locator('[data-testid="reply-options-setting"]'); await reopenOption.waitFor({ state: 'visible' }); assert.equal(await reopenOption.locator('input[role="switch"]').isChecked(), true, 'reopened settings shows the saved enabled state');
    await reopenOption.click(); await page.waitForFunction(() => window.__itavern.settings.prefs.replyOptions === false); await waitUntil(async () => (await api('/api/settings')).settings.replyOptions === false, 5000, 80, 'replyOptions disabled saved');
    await page.keyboard.press('Escape'); await settingsDrawer.waitFor({ state: 'detached' });
    await goTab('chat'); assert.equal(await page.locator('[data-testid="reply-options"]').count(), 0); assert.equal((await page.evaluate(() => window.__itavern.session.messages.length)), countBefore, 'suggestions never alter chat history'); await page.fill('#composer-input', '');
  });

  await step('配置切换/删除撤销/模型删除撤销恢复配置；设置仅数据备份；默认脱敏导出模型/预设/配置；重置清空模型与配置', async () => {
    await goTab('config'); await page.locator('[data-config-tab="configs"]').click(); await page.waitForSelector('[data-config-create]');
    const embId = cfgByKind.embedding;
    await page.locator(`[data-config-id="${embId}"] [data-action="config-activate"]`).click();
    await page.waitForFunction((id) => window.__itavern.settings.activeConfigId === id, embId);
    // Active-config ID may point at any model kind, but the topbar explicitly labels the usable chat configuration.
    assert.equal((await api('/api/configs')).activeConfigId, embId);
    assert.equal(await page.evaluate((chatId) => window.__itavern.settings.activeChatConfig?.id === chatId && window.__itavern.settings.connected === true, chatCfg.id), true, 'embedding activation leaves the valid chat configuration ready');
    assert.ok((await page.locator('.topbar .connection').innerText()).includes('端到端对话配置'), 'topbar keeps showing the active chat configuration, not the embedding configuration');
    assert.equal((await page.locator('.topbar .connection').innerText()).includes('嵌入配置'), false);
    await page.locator(`[data-config-id="${chatCfg.id}"] [data-action="config-activate"]`).click(); await page.waitForFunction((id) => window.__itavern.settings.activeConfigId === id, chatCfg.id);
    assert.equal((await api('/api/configs')).activeConfigId, chatCfg.id);
    assert.ok((await page.locator('.topbar .connection').innerText()).includes('端到端对话配置'));
    await page.locator(`[data-config-id="${chatCfg.id}"] .v-config-card-title .v-text-btn`).click();
    await page.locator('[data-config-rename]').fill('端到端对话配置·改名'); await page.locator('[data-config-id="' + chatCfg.id + '"] .v-config-card-title .btn-primary').click();
    await waitUntil(async () => (await api('/api/configs')).items.find((c) => c.id === chatCfg.id)?.name === '端到端对话配置·改名', 5000, 80, 'config renamed');
    const rrId = cfgByKind.rerank;
    await page.locator(`[data-config-id="${rrId}"] [data-action="config-delete"]`).click(); await page.locator(`[data-config-id="${rrId}"] .v-inline-confirm .btn-danger`).click();
    await page.waitForFunction(() => window.__itavern.settings.configs.length === 5); await page.locator('.v-toast .btn', { hasText: '撤销' }).click();
    await page.waitForFunction((id) => window.__itavern.settings.configs.length === 6 && window.__itavern.settings.configs.some((c) => c.id === id && c.valid), rrId);
    await page.locator('[data-config-tab="models"]').click(); await page.waitForSelector('.v-models-panel'); await page.locator('[data-kind-tab="chat"]').click(); await sleep(100);
    await page.locator(`[data-model-id="${chatModel.id}"]`).click(); await sleep(80);
    await page.locator('[data-action="model-delete"]').click(); await page.locator('.v-model-editor .v-inline-confirm .btn-danger').click();
    await page.waitForFunction(() => window.__itavern.settings.providers.length === 5 && window.__itavern.settings.configs.length === 5, null, { timeout: 8000 });
    assert.equal((await api('/api/configs')).items.some((c) => c.id === chatCfg.id), false);
    await page.locator('.v-toast .btn', { hasText: '撤销' }).click();
    await page.waitForFunction((id) => window.__itavern.settings.providers.length === 6 && window.__itavern.settings.configs.length === 6 && window.__itavern.settings.providers.some((p) => p.id === id), chatModel.id, { timeout: 8000 });
    const restoredCfg = await page.evaluate((id) => window.__itavern.settings.configs.find((c) => c.id === id && c.valid), chatCfg.id); assert.ok(restoredCfg, 'undo restores the exact deleted configuration snapshot'); assert.equal(restoredCfg.name, '端到端对话配置·改名'); assert.equal(restoredCfg.kind, 'chat');
    const restoredProvider = await page.evaluate((id) => window.__itavern.settings.providers.find((p) => p.id === id), chatModel.id); assert.ok(restoredProvider); assert.equal(restoredProvider.model, 'mock-model'); assert.equal(restoredProvider.defaults.temperature, 0.34); assert.deepEqual(restoredProvider.extraParams, { top_k: 40, shared: 'model', model_only: 'yes' });
    await page.locator('.topbar .icon-btn[title="设置"]').click(); await page.waitForSelector('.v-settings-drawer');
    assert.equal(await page.evaluate(() => window.__itavern.app.settingsTab), 'data');
    assert.deepEqual(await page.locator('.v-settings-drawer .settings-tab').allInnerTexts(), ['功能开关', '数据备份', '账号安全']);
    await page.locator('.v-settings-drawer .settings-tab', { hasText: '数据备份' }).click(); await sleep(120);
    assert.ok((await page.locator('.v-settings-drawer .settings-content').innerText()).includes('规范化表'));
    assert.ok((await page.locator('.v-settings-drawer .settings-content').innerText()).includes('6 配置'));
    const [download] = await Promise.all([page.waitForEvent('download', { timeout: 8000 }), page.locator('.v-settings-drawer .settings-actions .btn-primary', { hasText: '导出配置 JSON' }).click()]);
    assert.match(download.suggestedFilename(), /^itavern-export-\d{8}-\d{4}\.json$/);
    const dlPath = await download.path(); const exportedText = fs.readFileSync(dlPath, 'utf8'); const exported = JSON.parse(exportedText);
    // Current backup contract is the portable configuration snapshot, not a full dump of chats or characters.
    assert.equal(exported.schema, 'itavern.state.v1'); assert.equal(exported.version, 1); assert.equal(exported.secretsIncluded, false); assert.ok(!Number.isNaN(Date.parse(exported.exportedAt)));
    assert.deepEqual(Object.keys(exported).sort(), ['configs', 'exportedAt', 'presets', 'providers', 'schema', 'secretsIncluded', 'version']);
    assert.equal(exported.providers.length, 6); assert.equal(exported.configs.length, 6); assert.ok(exported.presets.some((p) => p.name === '实测预设'));
    assert.ok(exported.configs.some((c) => c.name === '端到端对话配置·改名'));
    const exportedChat = exported.providers.find((p) => p.kind === 'chat'); const exportedImage = exported.providers.find((p) => p.kind === 'image'); const exportedPreset = exported.presets.find((p) => p.name === '实测预设');
    assert.equal(exportedChat.apiKey, ''); assert.equal(exportedChat.defaults.temperature, 0.34); assert.deepEqual(exportedChat.extraParams, { top_k: 40, shared: '***', model_only: '***' });
    assert.ok(exported.providers.every((p) => p.apiKey === ''), 'default export never contains plaintext API keys');
    assert.ok(exported.providers.every((p) => Object.values(p.extraHeaders || {}).every((v) => v === '***' || v === '')), 'default export redacts every custom header value');
    assert.equal(exportedImage.defaults.n, 2); assert.equal(exportedImage.defaults.output_format, '***'); assert.deepEqual(exportedImage.extraParams, { steps: '***', shared: '***' }, 'free-form parameters outside the numeric/boolean allowlist are redacted');
    assert.equal(exportedPreset.params.temperature, 0.6); assert.deepEqual(exportedPreset.extraParams, { top_k: 20, shared: '***', preset_only: '***' }); assert.equal(exportedPreset.extraHeaders['x-tier'], '***');
    assert.equal(/\bsk-local-(chat|embedding|image|rerank|stt|tts)\b/.test(exportedText), false, 'default export must not leak local API keys');
    assert.equal(exportedText.includes('Bearer sk-local-'), false);
    await page.locator('.v-settings-drawer .settings-actions .btn', { hasText: '重置为空状态' }).click(); await page.locator('#confirm-reset-btn').click();
    await page.waitForFunction(() => window.__itavern.catalog.characters.length === 0 && window.__itavern.catalog.presets.length === 0 && window.__itavern.catalog.books.length === 0 && window.__itavern.catalog.memorySources.length === 0 && window.__itavern.session.sessions.length === 0 && window.__itavern.settings.providers.length === 0 && window.__itavern.settings.configs.length === 0 && window.__itavern.settings.activeConfigId === null, null, { timeout: 8000 });
    await page.waitForFunction(() => window.__itavern.imports.rows.length === 0 && window.__itavern.session.messages.length === 0, null, { timeout: 6000 });
    const resetState = await page.evaluate(() => ({ connected: window.__itavern.settings.connected, theme: window.__itavern.settings.prefs.theme, html: window.__itavern.settings.prefs.htmlRender, json: window.__itavern.settings.prefs.jsonRender, msg: window.__itavern.settings.prefs.msgSize, stage: window.__itavern.settings.stage.enabled }));
    assert.equal(resetState.connected, false); assert.equal(resetState.theme, 'ink-copper'); assert.equal(resetState.html, false); assert.equal(resetState.json, false); assert.equal(resetState.msg, 17); assert.equal(resetState.stage, false);
    const dbStats = await api('/api/health'); assert.equal(dbStats.storage.messages, 0); assert.equal(dbStats.storage.characters, 0); assert.equal(dbStats.storage.providers, 0); assert.equal(dbStats.storage.presets, 0);
    assert.deepEqual((await api('/api/configs')).items, []); assert.equal((await api('/api/settings')).activeConfigId, null);
    const cache = await page.evaluate(() => new Promise((resolve) => { const req = indexedDB.open('itavern-cache'); req.onsuccess = () => { const db = req.result; const tx = db.transaction(['messages', 'sessions'], 'readonly'); const a = tx.objectStore('messages').count(); const b = tx.objectStore('sessions').count(); tx.oncomplete = () => resolve({ messages: a.result, sessions: b.result }); }; }));
    assert.equal(cache.messages, 0); assert.equal(cache.sessions, 0);
    await page.locator('.v-settings-drawer .overlay-foot button', { hasText: '关闭' }).click();
    await goTab('chat'); await page.waitForSelector('.v-chat-empty');
    assert.ok((await page.locator('.v-chat-empty').innerText()).includes('还没有会话'));
  });

  await step('运行时健康：无未捕获页面异常', async () => {
    assert.deepEqual(pageErrors, [], 'page errors: ' + pageErrors.join(' | '));
    const relevant = consoleErrors.filter((t) => !/Failed to load resource|net::ERR|ERR_FAILED|ERR_ABORTED|example\.invalid/i.test(t));
    assert.deepEqual(relevant, [], 'console errors: ' + relevant.slice(0, 4).join(' | '));
  });
}

let exitCode = 0;
try { await main(); } catch (err) { exitCode = 1; failures.push('fatal: ' + (err && err.stack || err)); console.error('\nFATAL', err); }
finally {
  try { if (browser) await browser.close(); } catch { /* ignore */ }
  try { if (backend) backend.kill(); } catch { /* ignore */ }
  try { if (upstream) { upstream.closeAllConnections?.(); upstream.close(); } } catch { /* ignore */ }
  if (failures.length || process.env.KEEP) { try { fs.writeFileSync(path.join(ROOT, 'e2e-backend.log'), backendOut + '\n--- STDERR ---\n' + backendErr); } catch { /* ignore */ } }
  if (failures.length) { console.error('\n--- backend stderr tail ---\n' + backendErr.slice(-2500)); console.error('--- backend stdout tail ---\n' + backendOut.slice(-800)); console.error('--- page errors ---\n' + pageErrors.slice(0, 3).join('\n')); console.error('--- console errors ---\n' + consoleErrors.slice(0, 8).join('\n')); }
  else if (process.env.KEEP) console.log('kept temp dir: ' + tempDir);
  if (!process.env.KEEP) { await sleep(200); try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ } }
}
const ok = results.filter((r) => r.ok).length;
console.log(`\nVue workspace E2E: ${ok}/${results.length} steps ok`);
if (failures.length) { console.error('FAILURES:\n' + failures.map((f) => ' - ' + f).join('\n')); exitCode = 1; }
process.exit(exitCode);
