#!/usr/bin/env node
/** Group-chat observation test: real backend + temporary SQLite + official stage plugin installed into that temp backend + local mock models + actual dist in Edge (host 剧情 tab → plugin iframe), then a standalone offline replay deck. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EDGE = [process.env.BROWSER_PATH, 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].filter(Boolean).find((p) => fs.existsSync(p));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const results = [];
const failures = [];
const reqs = [];
const upstreamErrors = [];
const harness = { round: 0 };
const trace = {};
const backendLog = [];
let backend = null;
let backendExit = null;
let browser = null;
let upstream = null;
let base = '';
let upstreamBase = '';
let tempDir = '';
let reportPath = '';
let pngPath = '';

const ROUTES = {
  A: { key: 'cfgA', name: 'cfgA · 默认叙事', model: 'mock-lin', providerName: '验收路由 A · mock-lin', apiKey: 'sk-fixture-observation-a-not-real' },
  B: { key: 'cfgB', name: 'cfgB · 周屿独享', model: 'mock-zhou', providerName: '验收路由 B · mock-zhou', apiKey: 'sk-fixture-observation-b-not-real' },
  C: { key: 'cfgC', name: 'cfgC · 沈澄独享', model: 'mock-shen', providerName: '验收路由 C · mock-shen', apiKey: 'sk-fixture-observation-c-not-real' },
};
const DIRECTOR_USAGE = { prompt_tokens: 64, completion_tokens: 18, total_tokens: 82 };
const NARRATOR_USAGE = { prompt_tokens: 228, completion_tokens: 76, total_tokens: 304 };

const CAST_FIXTURE = [
  {
    id: 'actor-lin', name: '林雾', glyph: '雾', tone: 'teal', colorKey: 'lin', handle: '@linwu', roleLabel: '夜班记录员', configKey: 'A',
    tags: ['夜航档案馆', '记录员', '外柔内定'],
    bioHtml: '<p><strong>林雾</strong>是夜航档案馆的夜班记录员，总把每一句承诺写进值班簿的边栏。</p><blockquote>“先记下来，再慢慢相信。”</blockquote>',
    description: '<p><strong>林雾</strong>是夜航档案馆的夜班记录员，细致、温和，凡事落笔为证。</p><ul><li>习惯：说话时会把小灯推向对方。</li><li>暗号：值班簿页边的一座小钟楼。</li></ul>',
    personality: '冷静、体贴、凡事落笔为证', scenario: '夜班群聊刚开始，正在前厅整理值班簿。',
    firstMes: '<p>晚上好，欢迎来到夜航档案馆。</p>', mesExample: '<p><strong>林雾：</strong>「先记下来，再慢慢相信。」</p>', creatorNotes: '群聊验收角色卡 · 记录员',
    usage: { prompt_tokens: 142, completion_tokens: 36, total_tokens: 178 },
  },
  {
    id: 'actor-zhou', name: '周屿', glyph: '屿', tone: 'paper', colorKey: 'zhou', handle: '@zhouyu', roleLabel: '电台调音师', configKey: 'B',
    tags: ['夜航电台', '调音师', '外冷内热'],
    bioHtml: '<p><strong>周屿</strong>是夜航电台的深夜调音师，外冷内热，能从噪声里听出节拍。</p><blockquote>“别急着下结论，先把频率调准。”</blockquote>',
    description: '<p><strong>周屿</strong>是夜航电台的深夜调音师，寡言但可靠，对声音里的异常格外敏感。</p><ul><li>习惯：思考前先拧低电台音量。</li><li>随身物：一台总挂在肩上的便携录音机。</li></ul>',
    personality: '冷静、敏锐、外冷内热', scenario: '夜班群聊里守着调音台，耳机还挂在颈间。',
    firstMes: '<p>这里是夜航电台，有事说事。</p>', mesExample: '<p><strong>周屿：</strong>「先把频率调准，再谈结论。」</p>', creatorNotes: '群聊验收角色卡 · 调音师',
    usage: { prompt_tokens: 136, completion_tokens: 33, total_tokens: 169 },
  },
  {
    id: 'actor-shen', name: '沈澄', glyph: '澄', tone: 'paper', colorKey: 'shen', handle: '@shencheng', roleLabel: '星图观测员', configKey: 'C',
    tags: ['天文台', '观测员', '好奇细腻'],
    bioHtml: '<p><strong>沈澄</strong>是天文台的志愿观测员，好奇心旺盛，爱把传闻画成一页星图。</p><blockquote>“每颗星都有自己的轨道，人也是。”</blockquote>',
    description: '<p><strong>沈澄</strong>是天文台的志愿观测员，总能记住别人忽略的光点与时刻。</p><ul><li>习惯：把所见所闻折进一张观测单。</li><li>随身物：星图袋与一支小手电。</li></ul>',
    personality: '好奇、细腻、观察入微', scenario: '带着昨夜刚画好的星图来到夜航档案馆。',
    firstMes: '<p>今晚的星星很亮，适合认路。</p>', mesExample: '<p><strong>沈澄：</strong>「每一颗星都有自己的轨道。」</p>', creatorNotes: '群聊验收角色卡 · 观测员',
    usage: { prompt_tokens: 150, completion_tokens: 38, total_tokens: 188 },
  },
].map((actor) => ({ ...actor, config: ROUTES[actor.configKey] }));
const CAST_BY_ID = new Map(CAST_FIXTURE.map((actor) => [actor.id, actor]));

const MAIN_CARD = {
  id: 'main-night-archive', name: '夜航档案馆', glyph: '夜', tone: 'paper', stageActor: false, tags: ['群聊验收', '主卡', '夜航档案馆'],
  description: '夜航档案馆的夜班群聊：雨夜、旧信、电台与钟楼。主卡提供开场、世界设定与叙事基调。',
  personality: '安静、温暖、略带悬疑的夜谈氛围', scenario: '二十三点，夜航档案馆的夜班频道准时亮起。',
  firstMes: '<div class="archive-opening"><strong>夜航档案馆</strong>的群聊在二十三点准时亮起。<br>{{user}}推门进来，三位夜班伙伴的头像依次亮起。</div>',
};

function streamPieces(text, widths = [23, 29, 37, 31, 41]) {
  const pieces = [];
  let cursor = 0;
  let i = 0;
  while (cursor < text.length) {
    const width = widths[i % widths.length];
    pieces.push(text.slice(cursor, cursor + width));
    cursor += width;
    i += 1;
  }
  return pieces;
}

const ROUNDS = [
  {
    index: 1, id: 'r1', label: '开场问候', cast: ['actor-lin', 'actor-zhou'],
    player: '晚上好，我是今晚来夜航档案馆报到的新人。想先认识一下大家。',
    replies: {
      'actor-lin': { intent: 'speak', action: '合上手里的值班簿，把一盏小灯往门口推了推', dialogue: '晚上好，我是林雾。今晚的线索由我先记下，你来得正是时候。', emotion: 'warm', duration: 1 },
      'actor-zhou': { intent: 'speak', action: '拧低电台的音量，从调音台后抬起眼', dialogue: '周屿。电台归我管，夜里要是听见杂音，记得先叫我。', emotion: 'calm', duration: 1 },
      'actor-shen': { intent: 'speak', action: '扶了扶胸前的星图袋，朝门口露出一个笑', dialogue: '沈澄。今晚的星星很亮，适合认路。', emotion: 'amused', duration: 1 },
    },
    narration: '夜航档案馆的灯次第亮起，你站在门口说：「晚上好，我是今晚来夜航档案馆报到的新人。想先认识一下大家。」林雾合上值班簿，把一盏小灯往你手边推了推；周屿拧低电台的音量，调音台上的指针慢慢停稳。',
  },
  {
    index: 2, id: 'r2', label: '定向提问', cast: ['actor-zhou', 'actor-shen'],
    player: '我想查一封没有署名的旧信。周屿，电台里录到了什么？沈澄，你又看见了什么？',
    replies: {
      'actor-lin': { intent: 'speak', action: '把旧信的边角压平，仔细辨认邮戳上的墨迹', dialogue: '让我也看看邮戳，也许能认出它从哪座码头寄来。', emotion: 'calm', duration: 1 },
      'actor-zhou': { intent: 'speak', action: '戴上耳机，把一段沙沙作响的录音倒回开头', dialogue: '磁带里只有三声汽笛，随后有人轻声念出了今晚的日期。', emotion: 'tense', duration: 1 },
      'actor-shen': { intent: 'speak', action: '从星图袋里抽出一张折了四角的观测单，平铺在桌上', dialogue: '我昨晚看见档案馆的钟楼顶有一束光，它停了三下，像是在等谁回应。', emotion: 'surprised', duration: 1 },
    },
    narration: '你把旧信放在台灯下，问起电台里的录音与昨夜的星光：「我想查一封没有署名的旧信。周屿，电台里录到了什么？沈澄，你又看见了什么？」周屿戴上耳机，把磁带倒回开头；沈澄从星图袋里抽出观测单，平铺在众人面前。台灯下，几道原本毫不相干的线索慢慢靠拢。',
  },
  {
    index: 3, id: 'r3', label: '群聊决策', cast: ['actor-lin', 'actor-zhou', 'actor-shen'],
    player: '那我们就一起找出答案：今晚先去钟楼顶层，大家同意吗？',
    replies: {
      'actor-lin': { intent: 'speak', action: '把三人的名字写进值班簿的新一页，在页边画下一座小钟楼', dialogue: '我同意。先把今晚的每一步记下来，钟楼的线索就不会走丢。', emotion: 'warm', duration: 1 },
      'actor-zhou': { intent: 'speak', action: '切到备用频道，将一只便携录音机挂到肩上', dialogue: '同意，我把电台调到了备用频道，到了钟楼也不会失联。', emotion: 'calm', duration: 1 },
      'actor-shen': { intent: 'speak', action: '收起星图，把一支小手电别在外套口袋里', dialogue: '我也同意。夜里的钟楼很暗，我带上手电，也带上了昨晚的星图。', emotion: 'warm', duration: 1 },
    },
    narration: '你看着围拢过来的三个人说：「那我们就一起找出答案：今晚先去钟楼顶层，大家同意吗？」林雾把三人的名字写进值班簿的新一页，在页边画下一座小钟楼；周屿把便携录音机挂到肩上，调好了备用频道；沈澄收好星图，把手电别在外套口袋里。三个人都点了头，决定等夜深一点就出发。',
  },
];
for (const round of ROUNDS) {
  round.chunks = streamPieces(round.narration);
  assert.equal(round.chunks.join(''), round.narration, `fixture round ${round.index} stream pieces must be lossless`);
}

async function step(name, fn) {
  const startedAt = Date.now();
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  ✓ ${name} (${Date.now() - startedAt}ms)`);
  } catch (err) {
    results.push({ name, ok: false });
    failures.push(`${name}: ${err?.message || err}`);
    console.log(`  ✗ ${name} (${Date.now() - startedAt}ms)\n    ${String(err?.stack || err).split('\n').slice(0, 9).join('\n    ')}`);
  }
}

async function waitUntil(fn, timeout = 12000, interval = 50, label = 'condition') {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try {
      last = await fn();
      if (last) return last;
    } catch (err) {
      last = err;
      if (err?.fatal) break;
    }
    await sleep(interval);
  }
  throw new Error(`Timeout waiting for ${label} (last=${last?.message || JSON.stringify(last)})`);
}

const freePort = () => new Promise((resolve, reject) => {
  const server = net.createServer();
  server.listen(0, '127.0.0.1', () => {
    const port = server.address().port;
    server.close(() => resolve(port));
  });
  server.on('error', reject);
});

async function api(pathname, opts = {}) {
  const res = await fetch(base.replace(/\/$/, '') + pathname, { ...opts, headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) } });
  const text = await res.text();
  let data;
  try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
  if (!res.ok) throw new Error(`API ${pathname} → HTTP ${res.status}: ${text.slice(0, 500)}`);
  return data;
}

function roleOf(payload) {
  for (const message of payload?.messages || []) {
    const content = typeof message?.content === 'string' ? message.content : '';
    const match = /\[ITAVERN_STAGE_ROLE=(character|narrator|director|world)\]/.exec(content);
    if (match) return match[1];
  }
  return 'unknown';
}

function actorOf(payload) {
  for (const message of payload?.messages || []) {
    const content = typeof message?.content === 'string' ? message.content : '';
    const match = /^角色：.*（([A-Za-z0-9_.\-]+)）\s*$/m.exec(content);
    if (match) return match[1];
  }
  return '';
}

function mockUsage(role, actorId) {
  if (role === 'director') return { ...DIRECTOR_USAGE };
  if (role === 'narrator') return { ...NARRATOR_USAGE };
  return { ...(CAST_BY_ID.get(actorId)?.usage || { prompt_tokens: 90, completion_tokens: 24, total_tokens: 114 }) };
}

function handleUpstream(req, res) {
  const chunks = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', async () => {
    try {
      if (req.method !== 'POST' || !req.url.endsWith('/chat/completions')) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end('{"error":"not found"}');
        return;
      }
      let payload = {};
      try { payload = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { payload = {}; }
      const role = roleOf(payload);
      const parsedActor = actorOf(payload);
      const entry = {
        seq: reqs.length + 1,
        round: harness.round,
        role,
        actorId: role === 'character' ? parsedActor : role,
        requestedModel: payload.model,
        stream: payload.stream === true,
        startedAt: new Date().toISOString(),
        ok: false,
      };
      reqs.push(entry);
      if (!['character', 'director', 'narrator'].includes(role)) {
        upstreamErrors.push(`unknown role in request #${entry.seq}: ${role}`);
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end('{"error":"unknown or missing stage role marker"}');
        return;
      }
      const round = ROUNDS.find((item) => item.index === harness.round) || ROUNDS[0];
      const usage = mockUsage(role, parsedActor);
      if (role === 'character') {
        const reply = round.replies[parsedActor] || { intent: 'observe', action: '安静地看着门口', emotion: 'calm', duration: 1 };
        const content = JSON.stringify(reply);
        const body = JSON.stringify({ choices: [{ message: { role: 'assistant', content } }], usage });
        entry.ok = true;
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
        res.end(body);
        return;
      }
      if (role === 'director') {
        const content = JSON.stringify({ actors: [...round.cast], intervene: false });
        const body = JSON.stringify({ choices: [{ message: { role: 'assistant', content } }], usage });
        entry.ok = true;
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
        res.end(body);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'close' });
      for (const piece of round.chunks) {
        if (res.destroyed || res.writableEnded) return;
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: piece } }] })}\n\n`);
        await sleep(24);
      }
      if (res.destroyed || res.writableEnded) return;
      res.write(`data: ${JSON.stringify({ choices: [], usage })}\n\n`);
      res.write('data: [DONE]\n\n');
      entry.ok = true;
      res.end();
    } catch (err) {
      upstreamErrors.push(String(err?.stack || err));
      try { if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' }); res.end('{"error":"mock failure"}'); } catch { /* socket already closed */ }
    }
  });
}

function eventLabel(type) {
  return ({
    'scene.open': '场景开启', 'player.action': '玩家行动', 'character.acted': '角色行动', 'character.moved': '角色移动',
    'character.action_failed': '行动受阻', 'character.emotion_changed': '神情变化', 'relationship.changed': '关系变化',
    'plot.changed': '剧情线程', 'world.environment_changed': '环境变化', 'director.intervention': '导演干预',
    'narrative.committed': '旁白提交', 'time.advanced': '时间推进', 'runtime.notice': '运行时提示',
    'runtime.error': '运行时错误', 'runtime.paused': '推进暂停', 'runtime.resumed': '推进恢复', 'runtime.interrupted': '推进中断',
  })[type] || type;
}

function describeEvent(ev) {
  const p = ev.payload || {};
  switch (ev.type) {
    case 'scene.open': return p.openingText || p.description || p.title || '';
    case 'player.action': return `玩家${p.playerName ? ` ${p.playerName}` : ''}：「${p.content || ''}」`;
    case 'character.acted': {
      const action = String(p.action || '');
      const dialogue = String(p.dialogue || '');
      if (action && dialogue && action !== dialogue) return `${action} · 「${dialogue}」`;
      return action || (dialogue ? `「${dialogue}」` : `意图：${p.intent || ''}`);
    }
    case 'narrative.committed': return p.text || '';
    case 'time.advanced': return `世界时间推进到第 ${p.tick ?? p.toTick ?? p.tickAfter ?? '—'} 刻`;
    case 'character.emotion_changed': return [p.expression, p.emotion ? `（${p.emotion}）` : ''].join('');
    case 'relationship.changed': return `${p.from || '—'} → ${p.to || '—'} ${p.dimensions ? JSON.stringify(p.dimensions) : ''}${p.reason ? `（${p.reason}）` : ''}`.trim();
    case 'plot.changed': return `${p.title || p.plotId || ''} · 状态 ${p.status || '—'}${p.note ? ` · ${p.note}` : ''}`;
    case 'world.environment_changed': return p.reason || (p.changes ? JSON.stringify(p.changes) : '环境发生变化');
    case 'director.intervention': return p.summary || '导演进行了克制干预';
    default: return String(p.message || p.reason || p.summary || p.title || eventLabel(ev.type));
  }
}

function eventActorName(ev) {
  const p = ev.payload || {};
  return String(p.characterName || p.actorName || (ev.actorId === 'director' ? '导演模型' : ev.actorId === 'narrator' ? '旁白模型' : ev.actorId === 'system' ? '系统' : ev.actorId === 'player' ? '玩家' : ev.actorId || ''));
}

function slimCall(call, configBy) {
  const cfg = configBy.get(call.configId) || {};
  return {
    id: call.id, beatId: call.beatId, role: call.role, actorId: call.actorId, model: call.model,
    configId: call.configId, configKey: cfg.key || null, configName: cfg.name || null, configVersion: call.configVersion || '',
    providerId: call.providerId || null, providerName: cfg.providerName || null, status: call.status, attempt: call.attempt || 1,
    promptTokens: Number(call.promptTokens || 0), completionTokens: Number(call.completionTokens || 0), totalTokens: Number(call.totalTokens || 0),
    latencyMs: Number(call.latencyMs || 0), createdAt: call.createdAt,
  };
}

function countBy(items, pick) {
  const out = {};
  for (const item of items) {
    const key = pick(item);
    out[key] = (out[key] || 0) + 1;
  }
  return out;
}

async function cleanup() {
  const errors = [];
  if (browser) {
    try { await browser.close(); } catch (err) { errors.push(`browser: ${err?.message || err}`); }
    browser = null;
  }
  if (backend && backend.exitCode === null) {
    try {
      const exited = once(backend, 'exit');
      backend.kill();
      await Promise.race([exited, sleep(4000)]);
      if (backend.exitCode === null) {
        backend.kill('SIGKILL');
        await Promise.race([once(backend, 'exit'), sleep(1500)]);
      }
    } catch (err) { errors.push(`backend: ${err?.message || err}`); }
  }
  backend = null;
  if (upstream) {
    try {
      upstream.closeAllConnections?.();
      await Promise.race([new Promise((resolve) => upstream.close(() => resolve())), sleep(2000)]);
    } catch (err) { errors.push(`mock: ${err?.message || err}`); }
    upstream = null;
  }
  if (tempDir && fs.existsSync(tempDir)) {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 14, retryDelay: 120 });
      if (fs.existsSync(tempDir)) throw new Error('temporary directory still exists');
    } catch (err) { errors.push(`temp: ${err?.message || err}`); }
  }
  if (errors.length) {
    failures.push(`cleanup: ${errors.join('; ')}`);
    console.error(`  ✗ 清理失败：${errors.join('; ')}`);
  } else {
    console.log('  ✓ 清理：Edge、mock 上游、后端已关闭，临时目录已删除');
  }
}

async function main() {
  console.log('\nITavern 群聊观察台 — 真实后端 + Edge 自动验收 + 离线回放报告');
  if (!EDGE) throw new Error('No Edge/Chromium executable found. Set BROWSER_PATH to a Chromium-based browser.');
  const shots = path.join(ROOT, 'screenshots');
  fs.mkdirSync(shots, { recursive: true });
  reportPath = path.join(shots, 'group-chat-observation.html');
  pngPath = path.join(shots, 'group-chat-observation.png');
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lin-tavern-group-chat-'));
  const dataDir = path.join(tempDir, 'data');

  upstream = http.createServer(handleUpstream);
  const mockPort = await new Promise((resolve, reject) => { upstream.once('error', reject); upstream.listen(0, '127.0.0.1', () => resolve(upstream.address().port)); });
  upstreamBase = `http://127.0.0.1:${mockPort}/v1`;
  const port = await freePort();
  base = `http://127.0.0.1:${port}/`;
  backend = spawn(process.env.PYTHON || 'python', ['-m', 'backend.main', '--host', '127.0.0.1', '--port', String(port), '--data-dir', dataDir, '--site-dir', path.join(ROOT, 'dist')], {
    cwd: ROOT,
    env: { ...process.env, LIN_TAVERN_DATA_DIR: dataDir, LIN_TAVERN_AUTH_REQUIRED: '0', LIN_TAVERN_STAGE_MAINTENANCE: '0', LIN_TAVERN_PLUGIN_PACKAGE_DIR: path.join(ROOT, 'plugin-packages'), PYTHONIOENCODING: 'utf-8' },
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  const capture = (chunk) => { for (const line of String(chunk).split(/\r?\n/)) { if (line.trim()) backendLog.push(line); if (backendLog.length > 100) backendLog.shift(); } };
  backend.stdout?.on('data', capture);
  backend.stderr?.on('data', capture);
  backend.on('exit', (code, signal) => { backendExit = { code, signal }; });
  await waitUntil(async () => {
    if (backendExit) { const err = new Error(`backend exited early: ${JSON.stringify(backendExit)}`); err.fatal = true; throw err; }
    const res = await fetch(`${base}api/health`);
    if (!res.ok) return false;
    const health = await res.json();
    if (health.ok) trace.health = health;
    return health.ok === true;
  }, 18000, 120, 'backend health');

  const appPageErrors = [];
  const appConsoleErrors = [];

  await step('临时后端安装官方 stage 插件包：/api/plugins/install → GET /api/plugins 已启用，前端入口可访问', async () => {
    const before = await api('/api/plugins');
    assert.equal(before.items.some((item) => item.id === 'stage'), false, 'fresh temp backend must not have stage preinstalled');
    const installed = await api('/api/plugins/install', { method: 'POST', body: JSON.stringify({ id: 'stage' }) });
    assert.equal(installed.ok, true, 'official stage package installed via catalog id');
    assert.equal(installed.plugin?.id, 'stage', 'installed package is the official stage plugin');
    assert.equal(installed.plugin?.enabled, true, 'install response enables stage plugin');
    assert.equal(installed.plugin?.runtime, 'active', 'stage runtime active after install');
    const listed = await api('/api/plugins');
    const stage = listed.items.find((item) => item.id === 'stage');
    assert.ok(stage, 'GET /api/plugins lists the installed stage plugin');
    assert.equal(stage.enabled, true, 'GET /api/plugins reports stage enabled');
    assert.equal(stage.installed, true, 'GET /api/plugins reports stage installed');
    assert.equal(stage.runtime, 'active', 'GET /api/plugins reports active runtime');
    assert.equal(stage.frontendUrl, '/plugin-assets/stage/index.html', 'installed plugin exposes its iframe entry');
    assert.equal(stage.version, installed.plugin?.version, 'listed version matches installed package version');
    assert.equal(stage.packageSha256, installed.plugin?.packageSha256, 'listed package checksum matches installed package');
    const assetResponse = await fetch(new URL(stage.frontendUrl, base));
    const assetHtml = await assetResponse.text();
    assert.equal(assetResponse.status, 200, 'installed plugin frontend entry is served');
    assert.ok(/<div id="app"><\/div>/.test(assetHtml), 'served plugin entry is the stage SPA document');
    trace.plugin = { id: stage.id, name: stage.name, version: stage.version, enabled: stage.enabled, runtime: stage.runtime, frontendUrl: stage.frontendUrl, packageSha256: stage.packageSha256, installedVia: 'POST /api/plugins/install {"id":"stage"}' };
    trace.stageService = await api('/api/stage/cast').catch((err) => { throw new Error(`stage API unavailable immediately after plugin install: ${err.message}`); });
    assert.ok(Array.isArray(trace.stageService.items), 'official stage backend API responds after plugin activation');
    console.log(`    plugin ${stage.id}@${stage.version} · enabled=${stage.enabled} · runtime=${stage.runtime} · frontend=${stage.frontendUrl}`);
  });
  if (failures.length) return;

  await step('创建三套隔离模型配置、主卡与三张 HTML 角色卡，并逐角色绑定', async () => {
    assert.ok(trace.health, 'backend health captured');
    assert.equal(trace.health.auth, 'disabled', 'fixture backend must run with auth disabled');
    assert.ok(trace.health.db.toLowerCase().startsWith(path.join(tempDir, 'data').toLowerCase()), 'backend database must live in the temp data dir');
    trace.providers = {};
    trace.configs = {};
    for (const routeKey of ['A', 'B', 'C']) {
      const route = ROUTES[routeKey];
      const provider = await api('/api/providers', { method: 'POST', body: JSON.stringify({ name: route.providerName, template: 'openai-compatible', kind: 'chat', baseUrl: upstreamBase, apiKey: route.apiKey, model: route.model, timeout: 20, proxy: '' }) });
      trace.providers[routeKey] = provider;
    }
    const preset = await api('/api/presets', { method: 'POST', body: JSON.stringify({ name: '群聊验收 · 对话预设', mode: 'Chat Completion', params: { temperature: 0.65, max_tokens: 360, stream: true }, prompts: [] }) });
    trace.preset = preset;
    for (const routeKey of ['A', 'B', 'C']) {
      const route = ROUTES[routeKey];
      const provider = trace.providers[routeKey];
      const created = await api('/api/configs', { method: 'POST', body: JSON.stringify({ name: route.name, modelId: provider.id, presetId: preset.id }) });
      trace.configs[routeKey] = { ...route, id: created.id, created, providerId: provider.id };
    }
    await api(`/api/configs/${trace.configs.A.id}/activate`, { method: 'POST', body: '{"connected":true}' });

    const settings = await api('/api/settings');
    const stage = settings.stage;
    stage.enabled = true;
    for (const role of ['director', 'world', 'character', 'narrator']) stage.roleRoutes[role].configId = trace.configs.A.id;
    Object.assign(stage.runtime, {
      engine: 'card', autoPlay: false, tickIntervalSeconds: 30, tickMinutes: 10, maxAutoBeats: 2, maxCallsPerBeat: 64,
      decisionRetries: 1, maxCharactersPerTick: 4, pauseOnLeave: false, characterCooldownSeconds: 0, narratorFallback: true, globalMaxConcurrentCalls: 4,
    });
    const saved = await api('/api/settings', { method: 'PATCH', body: JSON.stringify({ stage }) });
    trace.settings = saved;
    assert.equal(saved.stage.enabled, true, 'stage enabled in saved settings');
    assert.equal(saved.stage.runtime.engine, 'card', 'global stage runtime engine is card');
    assert.equal(saved.stage.runtime.autoPlay, false, 'autoPlay disabled so each player message drives exactly one tick');
    assert.equal(Number(saved.stage.runtime.tickIntervalSeconds), 30, 'default tick interval preserved');
    assert.equal(Number(saved.stage.runtime.tickMinutes), 10, 'default story minutes preserved');
    for (const role of ['director', 'narrator', 'character']) assert.equal(saved.stage.roleRoutes[role].configId, trace.configs.A.id, `${role} route uses cfgA`);

    await api('/api/characters', { method: 'POST', body: JSON.stringify(MAIN_CARD) });
    trace.actors = [];
    for (const fixture of CAST_FIXTURE) {
      const payload = {
        id: fixture.id, name: fixture.name, glyph: fixture.glyph, tone: fixture.tone, description: fixture.description,
        personality: fixture.personality, scenario: fixture.scenario, firstMes: fixture.firstMes, mesExample: fixture.mesExample,
        creatorNotes: fixture.creatorNotes, tags: fixture.tags, stageActor: true, avatar: '',
      };
      await api('/api/characters', { method: 'POST', body: JSON.stringify(payload) });
      const config = trace.configs[fixture.configKey];
      const bound = await api('/api/stage/cast/cards', { method: 'POST', body: JSON.stringify({ characterId: fixture.id, stageActor: true, configId: config.id }) });
      assert.equal(bound.enabled, true, `${fixture.id} explicitly enabled as stage actor`);
      assert.equal(bound.configId, config.id, `${fixture.id} explicitly bound to ${config.key}`);
      trace.actors.push({ ...fixture, model: config.model, config, actualProfile: bound });
    }
    const castSnapshot = await api('/api/stage/cast');
    trace.castSnapshot = castSnapshot;
    assert.deepEqual(castSnapshot.items.map((item) => item.id).sort(), CAST_FIXTURE.map((item) => item.id).sort(), 'exactly three active card actors');
    for (const actor of trace.actors) {
      const item = castSnapshot.items.find((candidate) => candidate.id === actor.id);
      assert.ok(item, `cast lists ${actor.id}`);
      assert.equal(item.kind, 'card', `${actor.id} is a card actor`);
      assert.equal(item.name, actor.name, `${actor.id} keeps its card name`);
      assert.equal(item.enabled, true, `${actor.id} enabled`);
      assert.equal(item.configId, actor.config.id, `${actor.id} keeps independent config binding`);
      const card = await api(`/api/characters/${actor.id}`);
      assert.equal(card.stageActor, true, `${actor.id} stageActor flag persisted`);
      assert.ok(card.description.includes('<strong>'), `${actor.id} fixture keeps rich HTML card description`);
      assert.ok(card.firstMes.includes('<p>'), `${actor.id} fixture keeps rich HTML greeting`);
    }
    const mainCard = await api(`/api/characters/${MAIN_CARD.id}`);
    assert.equal(mainCard.stageActor, false, 'main card is not silently opted in as an actor');
    trace.mainCard = mainCard;

    const created = await api('/api/stage/sessions', { method: 'POST', body: JSON.stringify({
      engine: 'world', title: '夜航档案馆 · 群聊验收', primaryCardId: MAIN_CARD.id, actorIds: trace.actors.map((actor) => actor.id),
      player: { name: '你', description: '今晚来夜航档案馆报到的新人，带着一封没有署名的旧信。' },
      scene: { title: '夜班群聊', location: '夜航档案馆 · 前厅', timeLabel: '二十三点', description: '雨声落在窗外，夜班群聊刚刚亮起。' },
    }) });
    trace.session = created;
    trace.sid = created.id;
    assert.equal(created.config.engine, 'world', 'real backend materializes the card-formed show as a world-show session');
    assert.equal(created.status, 'waiting_player', 'new show idles for player input');
    assert.equal(Number(created.worldTick), 0, 'new show starts at tick 0');
    for (const role of ['director', 'narrator', 'character', 'world']) {
      assert.equal(created.config.roleRoutes[role].configId, trace.configs.A.id, `session ${role} route snapshots cfgA`);
      assert.equal(created.config.resolvedRoutes[role].model, 'mock-lin', `session ${role} resolved model is mock-lin`);
    }
    for (const actor of trace.actors) {
      assert.equal(created.config.actorRoutes[actor.id].configId, actor.config.id, `session actorRoutes[${actor.id}] uses ${actor.config.key}`);
      assert.equal(created.config.actorRoutes[actor.id].model, actor.config.model, `session actorRoutes[${actor.id}] resolves ${actor.config.model}`);
      assert.equal(created.config.actorProvenance[actor.id].configId, actor.config.id, `session provenance for ${actor.id}`);
    }
    assert.equal((await api(`/api/stage/cast`)).items.filter((item) => item.configId).length, 3, 'all three cast actors carry explicit per-actor configs');
    const pacing = await api(`/api/stage/sessions/${encodeURIComponent(trace.sid)}/pacing`);
    assert.equal(pacing.pacing.auto, false, 'pacing starts manual');
    assert.equal(pacing.pacing.phase, 'idle');
    assert.equal(pacing.pacing.nextTickAt, null);
    assert.equal(Number(pacing.pacing.tickIntervalSeconds), 30);
    assert.equal(Number(pacing.pacing.tickMinutes), 10);
    const initialCalls = (await api(`/api/stage/sessions/${encodeURIComponent(trace.sid)}/calls`)).items;
    assert.equal(initialCalls.length, 0, 'creating a show calls no models');
    assert.equal(reqs.length, 0, 'upstream has received no requests before the first player message');
    assert.equal(upstreamErrors.length, 0, 'mock upstream has no errors');
    const initialEvents = (await api(`/api/stage/sessions/${encodeURIComponent(trace.sid)}/events?after_seq=0&limit=1000`)).events;
    const openingEvent = initialEvents.find((event) => event.type === 'scene.open');
    assert.ok(openingEvent, 'canonical opening event exists');
    trace.openingEvent = openingEvent;
    trace.openingText = openingEvent.payload.openingText;
    assert.ok(trace.openingText.includes('夜航档案馆的群聊在二十三点准时亮起') && trace.openingText.includes('你推门进来'), 'rich HTML firstMes is sanitized to readable canonical opening');
    for (const raw of ['<div', '<strong', '<br', '{{user}}', 'style=']) assert.equal(trace.openingText.includes(raw), false, `canonical opening must not expose raw markup "${raw}"`);
    trace.baselineSeq = Math.max(...initialEvents.map((event) => event.seq));
    trace.baselineTick = Number(created.worldTick);
    trace.seenCallIds = new Set();
    trace.rounds = [];
    trace.ledgerSnapshots = [];
    trace.app = { errors: appPageErrors, consoleErrors: appConsoleErrors, roundSnapshots: [] };
    console.log(`    session ${trace.sid} · auth=${trace.health.auth} · data=${path.relative(ROOT, tempDir) ? 'OS temp dir' : 'OS temp dir'} · models=mock-lin/mock-zhou/mock-shen`);
  });
  if (failures.length) return;

  const context = await (async () => {
    browser = await chromium.launch({ executablePath: EDGE, headless: true, args: ['--disable-gpu'] });
    return browser.newContext({ viewport: { width: 1600, height: 1040 }, deviceScaleFactor: 1 });
  })();
  let appPage = null;
  let stageFrame = null;

  await step('在真实 Edge 打开实际 dist：主界面显示「剧情」页签并加载 stage 插件 iframe，开场进入单张故事卡，自动推进关闭', async () => {
    appPage = await context.newPage();
    appPage.setDefaultTimeout(14000);
    appPage.on('console', (message) => { if (message.type() === 'error') appConsoleErrors.push(message.text()); });
    appPage.on('pageerror', (error) => appPageErrors.push(String(error.stack || error)));
    trace.app.page = appPage;
    await appPage.goto(base, { waitUntil: 'domcontentloaded' });
    await appPage.waitForFunction(() => window.__itavern?.app?.loaded === true, null, { timeout: 16000 });
    await waitUntil(() => appPage.evaluate(() => window.__itavern.plugins?.loaded === true && window.__itavern.plugins?.stageEnabled === true), 10000, 70, 'host plugin store sees the installed stage plugin enabled');
    const hostPlugin = await appPage.evaluate(() => {
      const plugins = window.__itavern.plugins;
      const plugin = plugins.stagePlugin;
      return { id: plugin?.id, version: plugin?.version, enabled: plugin?.enabled, frontendUrl: plugin?.frontendUrl, stageFrontendUrl: plugins.stageFrontendUrl, hostExposesWorldStage: Object.prototype.hasOwnProperty.call(window.__itavern, 'worldStage') };
    });
    assert.equal(hostPlugin.id, 'stage', 'host root store loaded stage plugin metadata');
    assert.equal(hostPlugin.version, trace.plugin.version, 'host root store version matches installed official package');
    assert.equal(hostPlugin.enabled, true, 'host root store marks stage plugin enabled');
    assert.equal(hostPlugin.frontendUrl, trace.plugin.frontendUrl, 'host root store keeps official plugin frontend URL');
    assert.equal(hostPlugin.hostExposesWorldStage, false, 'stage store is no longer mounted on the host root document');
    const stageTab = appPage.locator('.ws-tab[data-id="stage"]');
    await stageTab.waitFor({ state: 'visible' });
    assert.ok((await stageTab.innerText()).includes('剧情'), 'host navigation renders the 剧情 tab only when the plugin is enabled');
    assert.equal(await appPage.locator('iframe[data-plugin-frame="stage"]').count(), 0, 'stage iframe is not mounted before entering the 剧情 tab');
    await stageTab.click();
    await appPage.waitForFunction(() => window.__itavern.app.view === 'stage');
    const stageFrameElement = appPage.locator('iframe[data-plugin-frame="stage"]');
    await stageFrameElement.waitFor({ state: 'visible' });
    const frameSrc = await stageFrameElement.getAttribute('src');
    const frameUrl = new URL(frameSrc, base);
    assert.equal(frameUrl.origin, new URL(base).origin, 'stage iframe is same-origin with the actual app');
    assert.equal(frameUrl.pathname, '/plugin-assets/stage/index.html', 'host mounts the official stage plugin iframe entry');
    assert.equal(frameUrl.searchParams.get('v'), trace.plugin.version, 'iframe asset URL carries the installed plugin version');
    stageFrame = await waitUntil(() => appPage.frames().find((frame) => {
      try { return frame !== appPage.mainFrame() && new URL(frame.url()).pathname === '/plugin-assets/stage/index.html'; } catch { return false; }
    }), 10000, 70, 'stage plugin iframe document');
    trace.app.stageFrameUrl = stageFrame.url();
    await stageFrame.waitForFunction(() => window.__itavern?.app?.loaded === true && window.__itavern?.worldStage, null, { timeout: 16000 });
    await stageFrame.locator('.v-card-stage .v-story-card').waitFor({ state: 'visible', timeout: 14000 });
    assert.equal(await stageFrame.locator('.v-plugin-shell .v-card-stage .v-story-card').count(), 1, 'plugin iframe renders the stage card view');
    assert.equal(await stageFrame.locator('.v-story-card').isVisible(), true, 'story card is visible inside the plugin iframe');
    await waitUntil(() => stageFrame.evaluate((sid) => {
      const store = window.__itavern.worldStage;
      return store.activeId === sid && store.runtime?.status === 'waiting_player' && store.connection === 'open';
    }, trace.sid), 10000, 70, 'plugin iframe selects the seeded show and opens its SSE stream');
    const openingCardText = await stageFrame.locator('.v-story-card').innerText();
    assert.ok(openingCardText.includes('夜航档案馆的群聊在二十三点准时亮起'), 'actual app story card renders canonical opening');
    assert.ok(openingCardText.includes('你推门进来') && openingCardText.includes('三位夜班伙伴的头像依次亮起'), 'actual app renders macro-resolved opening as plain readable text');
    for (const raw of ['<div', '<strong', '<br', '{{user}}', 'style=']) assert.equal(openingCardText.includes(raw), false, `actual app story card hides raw source "${raw}"`);
    assert.equal(await stageFrame.locator('.v-story-card').count(), 1, 'single story card');
    assert.equal(await stageFrame.locator('.v-story-card.is-streaming').count(), 0, 'opening is not streaming');
    await waitUntil(async () => (await stageFrame.locator('.v-card-head .v-card-status').innerText()).includes('等待你的行动'), 5000, 50, 'app reports waiting for player before first message');
    const uiState = await stageFrame.evaluate(() => {
      const store = window.__itavern.worldStage;
      return { activeId: store.activeId, status: store.runtime.status, auto: store.runtime.pacing?.auto, phase: store.runtime.pacing?.phase, events: store.events.map((event) => event.type), cast: store.detail?.config?.cast?.map((member) => member.id) || [] };
    });
    assert.equal(uiState.activeId, trace.sid, 'plugin iframe active session matches backend session');
    assert.equal(uiState.status, 'waiting_player', 'plugin iframe runtime status waiting');
    assert.equal(uiState.auto, false, 'app shows manual pacing, not auto tick');
    assert.equal(uiState.phase, 'idle', 'app pacing idle before player input');
    assert.deepEqual(uiState.events, ['scene.open'], 'no hidden automatic tick ran before first player message');
    assert.deepEqual([...uiState.cast].sort(), trace.actors.map((actor) => actor.id).sort(), 'plugin iframe loaded the three card actors');
  });
  if (failures.length) return;

  for (const round of ROUNDS) {
    await step(`第 ${round.index} 轮「${round.label}」：真实 Edge 在 stage 插件 iframe 内发送玩家消息，仅导演选中的角色分别经自己的模型发言`, async () => {
      const sid = trace.sid;
      const beforeReqIndex = reqs.length;
      const beforeTick = Number((await api(`/api/stage/sessions/${encodeURIComponent(sid)}`)).worldTick);
      const beforeSeq = trace.baselineSeq;
      const expectedSelected = round.cast.map((id) => CAST_BY_ID.get(id));
      harness.round = round.index;

      const input = stageFrame.locator('#card-story-input');
      await input.waitFor({ state: 'visible' });
      await input.fill(round.player);
      assert.equal(await input.inputValue(), round.player, 'player message typed into actual app composer inside plugin iframe');
      const send = stageFrame.locator('[data-action="card-act"]');
      assert.equal(await send.isDisabled(), false, 'send button enabled for non-empty player input');
      const narrationBefore = await stageFrame.evaluate((text) => window.__itavern.worldStage.events.filter((event) => event.type === 'narrative.committed' && event.payload?.text === text).length, round.narration);
      assert.equal(narrationBefore, 0, 'new narration not present before sending');
      await send.click();

      let settled;
      await waitUntil(async () => {
        const session = await api(`/api/stage/sessions/${encodeURIComponent(sid)}`);
        if (['error', 'exhausted'].includes(session.status)) { const err = new Error(`show failed in backend: status=${session.status} error=${session.error}`); err.fatal = true; throw err; }
        const events = (await api(`/api/stage/sessions/${encodeURIComponent(sid)}/events?after_seq=${beforeSeq}&limit=1000`)).events;
        const narratives = events.filter((event) => event.type === 'narrative.committed');
        const playerEvents = events.filter((event) => event.type === 'player.action');
        if (session.status === 'waiting_player' && Number(session.worldTick) === beforeTick + 1 && narratives.length >= 1 && playerEvents.length >= 1) {
          settled = { session, events, narratives, playerEvents };
          return true;
        }
        return false;
      }, 16000, 60, `round ${round.index} canonical commit (waiting_player, tick advanced, narrative committed)`);
      assert.equal(settled.narratives.length, 1, 'player message produces exactly one committed narrative beat');
      assert.equal(settled.playerEvents.length, 1, 'exactly one player.action event for this message');
      assert.equal(settled.playerEvents[0].payload.content, round.player, 'canonical player.action preserves the exact UI message');
      const narrativeEvent = settled.narratives[0];
      assert.equal(narrativeEvent.payload.text, round.narration, 'canonical narrator text equals streamed mock narration');
      assert.equal(narrativeEvent.payload.fallback, false, 'narrator succeeded without deterministic fallback');
      assert.equal(settled.session.status, 'waiting_player', 'show returns to waiting_player after the immediate player tick');
      assert.equal(settled.session.state?.pacing?.auto, false, 'auto pacing stays false');
      assert.equal(settled.session.state?.pacing?.phase, 'idle', 'pacing returns idle');

      const castIds = new Set(trace.actors.map((actor) => actor.id));
      const actedEvents = settled.events.filter((event) => event.type === 'character.acted' && castIds.has(event.actorId));
      assert.deepEqual(actedEvents.map((event) => event.payload.characterId).sort(), [...round.cast].sort(), 'canonical role character.acted events include exactly the director-selected actors');
      const playerActs = settled.events.filter((event) => event.type === 'character.acted' && event.actorId === 'player');
      assert.ok(playerActs.length <= 1, 'player may have one separate canonical transcript record, never counted as a role model message');
      for (const actor of trace.actors) {
        const eventsForActor = actedEvents.filter((event) => event.payload.characterId === actor.id);
        if (round.cast.includes(actor.id)) {
          assert.equal(eventsForActor.length, 1, `${actor.name} has one canonical message this round`);
          const expected = round.replies[actor.id];
          const event = eventsForActor[0];
          assert.equal(event.actorId, actor.id, `${actor.name} acted event actorId`);
          assert.equal(event.payload.characterName, actor.name, `${actor.name} canonical display name`);
          assert.equal(event.payload.intent, expected.intent, `${actor.name} intent settled`);
          assert.equal(event.payload.action, expected.action, `${actor.name} action canonical`);
          assert.equal(event.payload.dialogue, expected.dialogue, `${actor.name} dialogue canonical`);
          assert.equal(event.payload.emotion, expected.emotion, `${actor.name} emotion canonical`);
        } else {
          assert.equal(eventsForActor.length, 0, `unselected ${actor.name} has no character.acted event this round`);
        }
      }

      const pacingResponse = await api(`/api/stage/sessions/${encodeURIComponent(sid)}/pacing`);
      const pacing = pacingResponse.pacing;
      assert.equal(pacing.auto, false, 'pacing API auto=false after player tick');
      assert.equal(pacing.phase, 'idle', 'pacing API idle after player tick');
      assert.equal(pacing.nextTickAt, null, 'no automatic next tick scheduled');
      assert.equal(Number(pacing.tickIntervalSeconds), 30, 'session pacing tickIntervalSeconds stays default 30');
      assert.equal(Number(pacing.tickMinutes), 10, 'session pacing tickMinutes stays default 10');
      assert.equal(pacing.lastSelection?.source, 'director', 'casting source is director model, not fallback');
      assert.deepEqual([...pacing.lastSelection.actorIds].sort(), [...round.cast].sort(), 'pacing lastSelection lists exactly the selected actor IDs');
      const selection = narrativeEvent.payload.directorSelection;
      assert.equal(selection?.source, 'director', 'canonical narrative records director casting source');
      assert.deepEqual([...selection.actorIds].sort(), [...round.cast].sort(), 'canonical directorSelection matches expected partial cast');
      assert.equal(selection.fallback || false, false, 'director plan did not fall back');
      for (const name of expectedSelected.map((actor) => actor.name)) assert.ok(selection.summary.includes(name), `director selection summary names ${name}`);

      const allCalls = (await api(`/api/stage/sessions/${encodeURIComponent(sid)}/calls`)).items;
      const newCalls = allCalls.filter((call) => !trace.seenCallIds.has(call.id));
      for (const call of newCalls) trace.seenCallIds.add(call.id);
      const expectedCallCount = 2 + round.cast.length;
      assert.equal(newCalls.length, expectedCallCount, `ledger gained exactly ${expectedCallCount} calls this round`);
      assert.deepEqual(countBy(newCalls, (call) => call.role), { character: round.cast.length, director: 1, narrator: 1 }, 'ledger role counts match partial cast + director + narrator');
      assert.ok(newCalls.every((call) => call.status === 'ok'), 'every new ledger call has status ok');
      assert.ok(newCalls.every((call) => call.beatId === narrativeEvent.payload.tickId), 'every new ledger call belongs to this canonical tick');
      const charCalls = newCalls.filter((call) => call.role === 'character');
      assert.deepEqual(charCalls.map((call) => call.actorId).sort(), [...round.cast].sort(), 'only selected actors own character calls in the ledger');
      for (const actor of trace.actors) {
        const callsForActor = charCalls.filter((call) => call.actorId === actor.id);
        if (round.cast.includes(actor.id)) {
          assert.equal(callsForActor.length, 1, `${actor.name} has exactly one character model call this round`);
          const call = callsForActor[0];
          assert.equal(call.configId, actor.config.id, `${actor.name} call used bound ${actor.config.key}`);
          assert.equal(call.model, actor.config.model, `${actor.name} ledger call used assigned ${actor.config.model}`);
          assert.equal(call.model, settled.session.config.actorRoutes[actor.id].model, `${actor.name} ledger model equals session route snapshot`);
          assert.equal(call.configVersion, settled.session.config.actorProvenance[actor.id].configVersion, `${actor.name} config provenance version matches session snapshot`);
          assert.equal(Number(call.totalTokens), actor.usage.total_tokens, `${actor.name} ledger tokens come from real mock usage`);
          assert.ok(Number(call.latencyMs) >= 0, `${actor.name} ledger latency is recorded`);
          assert.ok(Number(call.promptTokens) > 0 && Number(call.completionTokens) > 0, `${actor.name} ledger has positive prompt/completion tokens`);
        } else {
          assert.equal(callsForActor.length, 0, `unselected ${actor.name} has zero character calls in the ledger`);
        }
      }
      const directorCall = newCalls.find((call) => call.role === 'director');
      assert.ok(directorCall, 'director call recorded');
      assert.equal(directorCall.configId, trace.configs.A.id, 'director used cfgA');
      assert.equal(directorCall.model, 'mock-lin', 'director used mock-lin');
      assert.equal(Number(directorCall.totalTokens), DIRECTOR_USAGE.total_tokens, 'director ledger tokens from mock usage');
      const narratorCall = newCalls.find((call) => call.role === 'narrator');
      assert.ok(narratorCall, 'narrator call recorded');
      assert.equal(narratorCall.configId, trace.configs.A.id, 'narrator used cfgA');
      assert.equal(narratorCall.model, 'mock-lin', 'narrator used mock-lin');
      assert.equal(Number(narratorCall.totalTokens), NARRATOR_USAGE.total_tokens, 'narrator ledger tokens from final stream usage');
      assert.equal(narratorCall.attempt, 1, 'narrator succeeded first attempt');
      assert.equal(directorCall.attempt, 1, 'director succeeded first attempt');
      assert.ok(newCalls.every((call) => call.attempt === 1), 'no silent retries inflated this tick ledger');

      const deltaReqs = reqs.slice(beforeReqIndex);
      assert.equal(deltaReqs.length, expectedCallCount, `upstream received exactly ${expectedCallCount} requests this round`);
      assert.ok(deltaReqs.every((entry) => entry.ok), 'all mock upstream requests completed');
      assert.ok(deltaReqs.every((entry) => entry.round === round.index), 'all upstream requests happened inside this scripted round');
      assert.deepEqual(countBy(deltaReqs, (entry) => entry.role), { character: round.cast.length, director: 1, narrator: 1 }, 'upstream role counts match ledger');
      const dirReq = deltaReqs.find((entry) => entry.role === 'director');
      const narrReq = deltaReqs.find((entry) => entry.role === 'narrator');
      assert.equal(dirReq.requestedModel, 'mock-lin', 'upstream director request payload.model is mock-lin');
      assert.equal(narrReq.requestedModel, 'mock-lin', 'upstream narrator request payload.model is mock-lin');
      assert.equal(dirReq.stream, false, 'director uses non-streaming request');
      assert.equal(narrReq.stream, true, 'narrator uses streaming request');
      const upstreamChars = deltaReqs.filter((entry) => entry.role === 'character');
      assert.deepEqual(upstreamChars.map((entry) => entry.actorId).sort(), [...round.cast].sort(), 'upstream character requests match director cast, no unselected actor called');
      for (const actor of trace.actors) {
        const entries = upstreamChars.filter((entry) => entry.actorId === actor.id);
        if (round.cast.includes(actor.id)) {
          assert.equal(entries.length, 1, `${actor.name} was requested once upstream`);
          assert.equal(entries[0].requestedModel, actor.config.model, `${actor.name} upstream request payload.model is assigned ${actor.config.model}`);
          assert.equal(entries[0].requestedModel, actor.model, `${actor.name} upstream model equals character-card badge`);
        } else {
          assert.equal(entries.length, 0, `unselected ${actor.name} was never sent to any model upstream`);
        }
      }

      await waitUntil(async () => (await stageFrame.locator('.v-story-card').innerText()).includes(round.narration), 8000, 60, `round ${round.index} final narrative visible in actual plugin iframe story card`);
      await waitUntil(async () => (await stageFrame.locator('.v-card-head .v-card-status').innerText()).includes('等待你的行动'), 8000, 60, `actual plugin iframe returns to waiting after round ${round.index}`);
      assert.equal(await appPage.locator('iframe[data-plugin-frame="stage"]').count(), 1, 'host keeps the single stage plugin iframe mounted through the round');
      assert.equal(await appPage.evaluate(() => window.__itavern.app.view), 'stage', 'host stays on the 剧情 workspace while the plugin handles the round');
      assert.equal(await stageFrame.locator('.v-story-card').count(), 1, 'all rounds keep writing into one story card');
      assert.equal(await stageFrame.locator('.v-story-card.is-streaming').count(), 0, 'story card is settled after round');
      const storyText = await stageFrame.locator('.v-story-card').innerText();
      assert.ok(storyText.includes(round.narration), `actual rendered story shows round ${round.index} committed narrative`);
      assert.ok(storyText.includes(round.player), `actual rendered story shows player message from round ${round.index}`);
      const uiEvents = await stageFrame.evaluate(() => window.__itavern.worldStage.events.map((event) => ({ seq: event.seq, type: event.type, actorId: event.actorId })));
      assert.equal(uiEvents.filter((event) => event.type === 'narrative.committed').length, round.index, 'actual plugin iframe received each committed narrative over SSE');
      assert.equal(uiEvents.filter((event) => event.type === 'character.acted' && castIds.has(event.actorId)).length, ROUNDS.slice(0, round.index).reduce((sum, item) => sum + item.cast.length, 0), 'actual plugin iframe received only selected role character.acted events');
      assert.deepEqual(uiEvents.filter((event) => event.seq > beforeSeq && event.type === 'character.acted').map((event) => event.actorId).sort(), settled.events.filter((event) => event.type === 'character.acted').map((event) => event.actorId).sort(), 'plugin iframe SSE stream contains the same new canonical acted events as backend for this round');
      trace.app.roundSnapshots.push({ round: round.index, storyText, status: await stageFrame.locator('.v-card-head .v-card-status').innerText() });
      trace.baselineSeq = Math.max(...settled.events.map((event) => event.seq), beforeSeq);

      const configBy = new Map(Object.values(trace.configs).map((config) => [config.id, config]));
      const replies = round.cast.map((actorId) => {
        const actor = CAST_BY_ID.get(actorId);
        const call = charCalls.find((item) => item.actorId === actorId);
        const event = actedEvents.find((item) => item.payload.characterId === actorId);
        return {
          actorId, name: actor.name, glyph: actor.glyph, colorKey: actor.colorKey, handle: actor.handle, roleLabel: actor.roleLabel,
          configKey: actor.config.key, configName: actor.config.name, configId: actor.config.id, model: call.model,
          action: event.payload.action, dialogue: event.payload.dialogue, intent: event.payload.intent, emotion: event.payload.emotion,
          timestamp: event.createdAt, seq: event.seq, eventId: event.eventId, callId: call.id,
          latencyMs: Number(call.latencyMs), promptTokens: Number(call.promptTokens), completionTokens: Number(call.completionTokens), totalTokens: Number(call.totalTokens),
        };
      });
      const actualSelected = selection.actorIds.map((id) => CAST_BY_ID.get(id));
      const appendCallInfo = (call) => ({ ...slimCall(call, configBy), actorName: call.role === 'character' ? CAST_BY_ID.get(call.actorId)?.name || call.actorId : call.role === 'director' ? '导演模型' : '旁白模型' });
      trace.rounds.push({
        index: round.index, id: round.id, label: round.label, tick: narrativeEvent.worldTick, ordinal: round.index,
        player: { content: settled.playerEvents[0].payload.content, timestamp: settled.playerEvents[0].createdAt, seq: settled.playerEvents[0].seq, name: settled.playerEvents[0].payload.playerName || '你' },
        director: { source: selection.source, summary: selection.summary, selected: [...selection.actorIds], selectedNames: actualSelected.map((actor) => actor.name), selectedGlyphs: actualSelected.map((actor) => actor.glyph), unselectedNames: trace.actors.filter((actor) => !round.cast.includes(actor.id)).map((actor) => actor.name), call: appendCallInfo(directorCall) },
        replies,
        narrative: { text: narrativeEvent.payload.text, timestamp: narrativeEvent.createdAt, seq: narrativeEvent.seq, tickId: narrativeEvent.payload.tickId, beatId: narrativeEvent.payload.beatId, actorName: narrativeEvent.payload.actorName, fallback: narrativeEvent.payload.fallback, chunkCount: round.chunks.length, ...appendCallInfo(narratorCall) },
        calls: [appendCallInfo(directorCall), ...round.cast.map((actorId) => appendCallInfo(charCalls.find((call) => call.actorId === actorId))), appendCallInfo(narratorCall)],
        upstream: deltaReqs.map((entry) => ({ seq: entry.seq, role: entry.role, actorId: entry.actorId, requestedModel: entry.requestedModel, stream: entry.stream, startedAt: entry.startedAt })),
      });
      trace.ledgerSnapshots.push(allCalls);
      trace.currentSession = settled.session;
      console.log(`    → 玩家：${round.player}\n      ${selection.summary} · 上游模型请求：${deltaReqs.map((entry) => `${entry.role === 'character' ? CAST_BY_ID.get(entry.actorId)?.name || entry.actorId : entry.role}:${entry.requestedModel}`).join(' / ')}`);
    });
    if (failures.length) return;
  }

  let report = null;
  await step('整场核对：3 位角色各至少发言一次、7 条角色消息逐条命中绑定模型、3 轮均为部分选角', async () => {
    const sid = trace.sid;
    const session = await api(`/api/stage/sessions/${encodeURIComponent(sid)}`);
    assert.equal(session.status, 'waiting_player');
    assert.equal(Number(session.worldTick), 3, 'three player messages committed three world ticks');
    assert.equal(session.worldTick - trace.baselineTick, 3);
    const eventsResponse = await api(`/api/stage/sessions/${encodeURIComponent(sid)}/events?after_seq=0&limit=1000`);
    const events = eventsResponse.events;
    const finalCalls = (await api(`/api/stage/sessions/${encodeURIComponent(sid)}/calls`)).items;
    const ledger = trace.rounds.flatMap((round) => round.calls);
    assert.equal(finalCalls.length, ledger.length, 'final backend ledger count equals captured rounds count');
    assert.deepEqual(new Set(finalCalls.map((call) => call.id)), new Set(ledger.map((call) => call.id)), 'captured calls are the same real ledger rows');
    assert.equal(ledger.length, 13, '3 directors + 7 characters + 3 narrators = 13 real model calls');
    assert.deepEqual(countBy(ledger, (call) => call.role), { director: 3, character: 7, narrator: 3 }, 'ledger roles across all rounds');
    assert.ok(ledger.every((call) => call.status === 'ok' && call.attempt === 1), 'every ledger call succeeded first attempt');
    const characterCalls = ledger.filter((call) => call.role === 'character');
    const perActor = Object.fromEntries(trace.actors.map((actor) => [actor.id, characterCalls.filter((call) => call.actorId === actor.id)]));
    assert.deepEqual(Object.fromEntries(Object.entries(perActor).map(([id, calls]) => [id, calls.length])), { 'actor-lin': 2, 'actor-zhou': 3, 'actor-shen': 2 }, 'each actor called only in its selected rounds');
    for (const actor of trace.actors) {
      const calls = perActor[actor.id];
      assert.ok(calls.length >= 1, `${actor.name} got at least one character model message`);
      assert.ok(calls.every((call) => call.model === actor.config.model && call.configId === actor.config.id), `every ${actor.name} call uses assigned ${actor.config.model} via ${actor.config.key}`);
      assert.equal(trace.rounds.flatMap((round) => round.replies).filter((reply) => reply.actorId === actor.id).every((reply) => reply.model === actor.config.model), true, `no ${actor.name} message attributed to another model`);
    }
    for (const round of trace.rounds) {
      const chars = round.calls.filter((call) => call.role === 'character');
      assert.equal(chars.length, round.director.selected.length, `round ${round.index} call count equals cast size`);
      assert.deepEqual(new Set(chars.map((call) => call.actorId)), new Set(round.director.selected), `round ${round.index} character call actors equal selected cast`);
      for (const actor of trace.actors) {
        if (!round.director.selected.includes(actor.id)) assert.equal(chars.some((call) => call.actorId === actor.id), false, `round ${round.index}: unselected ${actor.name} zero calls`);
      }
    }
    assert.deepEqual(trace.rounds.map((round) => round.director.selected.length), [2, 2, 3], 'director cast sizes vary 2, 2, 3');
    assert.deepEqual(trace.rounds.map((round) => round.director.selected), [['actor-lin', 'actor-zhou'], ['actor-zhou', 'actor-shen'], ['actor-lin', 'actor-zhou', 'actor-shen']], 'director casts the expected different subsets each round');
    assert.equal(reqs.length, 13, 'upstream received exactly 13 requests');
    assert.equal(upstreamErrors.length, 0, 'mock upstream recorded no errors');
    assert.ok(reqs.every((entry) => entry.ok), 'all upstream requests completed successfully');
    assert.deepEqual(countBy(reqs, (entry) => entry.role), { director: 3, character: 7, narrator: 3 }, 'upstream role counts across all rounds');
    for (const actor of trace.actors) {
      const observed = reqs.filter((entry) => entry.role === 'character' && entry.actorId === actor.id);
      assert.equal(observed.length, perActor[actor.id].length, `${actor.name} upstream requests equal ledger calls`);
      assert.ok(observed.every((entry) => entry.requestedModel === actor.config.model), `upstream saw only payload.model=${actor.config.model} for ${actor.name}`);
      assert.deepEqual(observed.map((entry) => entry.requestedModel), perActor[actor.id].map((call) => call.model), `${actor.name} upstream models equal attributed ledger models`);
    }
    assert.ok(reqs.filter((entry) => entry.role !== 'character').every((entry) => entry.requestedModel === 'mock-lin'), 'director and narrator requests both went to cfgA model mock-lin');
    assert.ok(finalCalls.every((call) => call.configId && call.model), 'every ledger row records configId and model');
    assert.equal(JSON.stringify(finalCalls).includes('sk-fixture-observation'), false, 'ledger never exposes mock API keys');

    const timelines = trace.rounds.map((round) => events.filter((event) => event.type === 'character.acted' && round.replies.some((reply) => reply.seq === event.seq)));
    assert.deepEqual(timelines.map((items) => items.length), [2, 2, 3], 'canonical role character.acted events exist for all seven role messages');
    const playerTranscript = events.filter((event) => event.type === 'character.acted' && event.actorId === 'player');
    assert.ok(playerTranscript.every((event) => event.payload.characterId === 'player'), 'any player transcript character.acted stays scoped to player and is never treated as a role reply');
    for (const round of trace.rounds) {
      for (const reply of round.replies) {
        const event = events.find((item) => item.seq === reply.seq);
        assert.equal(event?.type, 'character.acted');
        assert.equal(event.payload.dialogue, reply.dialogue);
        assert.equal(event.payload.action, reply.action);
      }
      const narr = events.find((item) => item.seq === round.narrative.seq);
      assert.equal(narr?.type, 'narrative.committed');
      assert.ok(narr.payload.text.includes(round.player.content), `round ${round.index} committed narrative quotes the player's exact message`);
    }
    for (const round of ROUNDS) {
      for (const actorId of round.cast) {
        const reply = round.replies[actorId];
        assert.ok(reply.dialogue.length <= 120, `fixture dialogue for ${actorId} stays within normal chat size`);
      }
    }
    const totalTokens = ledger.reduce((sum, call) => sum + Number(call.totalTokens), 0);
    const promptTokens = ledger.reduce((sum, call) => sum + Number(call.promptTokens), 0);
    const completionTokens = ledger.reduce((sum, call) => sum + Number(call.completionTokens), 0);
    assert.equal(totalTokens, promptTokens + completionTokens, 'ledger total tokens equals prompt + completion');
    const configBy = new Map(Object.values(trace.configs).map((config) => [config.id, config]));
    const routeFor = (pickCalls, expectedActor) => {
      const callsForRoute = pickCalls;
      const observedUpstream = reqs.filter((entry) => (expectedActor.role ? entry.role === expectedActor.role : entry.role === 'character' && entry.actorId === expectedActor.actorId));
      const ledgerModels = [...new Set(callsForRoute.map((call) => call.model))];
      const upstreamModels = [...new Set(observedUpstream.map((entry) => entry.requestedModel))];
      const matched = callsForRoute.length === observedUpstream.length && callsForRoute.length > 0
        && callsForRoute.every((call) => call.model === expectedActor.model && call.configId === expectedActor.configId)
        && observedUpstream.every((entry) => entry.requestedModel === expectedActor.model);
      return { ledgerModels, upstreamModels, ledgerCalls: callsForRoute.length, upstreamRequests: observedUpstream.length, matched };
    };
    const actorRoutes = trace.actors.map((actor) => ({
      actorId: actor.id, name: actor.name, glyph: actor.glyph, colorKey: actor.colorKey, roleLabel: actor.roleLabel, handle: actor.handle,
      configKey: actor.config.key, configName: actor.config.name, model: actor.config.model, ...routeFor(perActor[actor.id], { actorId: actor.id, model: actor.config.model, configId: actor.config.id }),
      spokenRounds: trace.rounds.filter((round) => round.director.selected.includes(actor.id)).map((round) => round.index),
    }));
    const sharedRoutes = ['director', 'narrator'].map((role) => ({ role, name: role === 'director' ? '导演模型' : '旁白模型', glyph: role === 'director' ? '导' : '述', roleLabel: role === 'director' ? '逐轮选角' : '叙事续写', colorKey: role, configKey: trace.configs.A.key, configName: trace.configs.A.name, model: 'mock-lin', ...routeFor(ledger.filter((call) => call.role === role), { role, model: 'mock-lin', configId: trace.configs.A.id }) }));
    assert.ok(actorRoutes.every((route) => route.matched), 'every actor route matched ledger and upstream');
    assert.ok(sharedRoutes.every((route) => route.matched), 'director and narrator routes matched ledger and upstream');
    const matchedCalls = [...actorRoutes, ...sharedRoutes].reduce((sum, route) => sum + route.ledgerCalls, 0);
    assert.equal(matchedCalls, 13, 'all 13 real calls verified against their assigned route');
    const timeline = events.map((event) => ({ seq: event.seq, type: event.type, label: eventLabel(event.type), actorId: event.actorId, actorName: eventActorName(event), worldTick: event.worldTick, timestamp: event.createdAt, summary: describeEvent(event) }));
    const totalCharacterMessages = trace.rounds.reduce((sum, round) => sum + round.replies.length, 0);
    assert.equal(totalCharacterMessages, 7);
    assert.equal(reqs.length, finalCalls.length, 'upstream request count equals backend ledger row count');
    report = {
      schema: 'itavern.group-chat-observation.v1',
      generatedAt: new Date().toISOString(),
      provenance: {
        headline: '离线回放 · 来自真实后端临时库自动验收',
        backendVersion: trace.health.version || '', backendArchitecture: trace.health.architecture || '',
        transport: '真实 FastAPI/HTTP 后端 + SSE + 官方 stage 插件包（POST /api/plugins/install）→ 实际 dist 主界面的「剧情」页签 → /plugin-assets/stage/index.html iframe 内的 Edge 无头浏览器发送与渲染',
        isolation: '仅回环临时端口、临时 SQLite、本地 mock 上游；验收后清理，无真实供应商或生产数据',
        frontend: `dist + official ${trace.plugin.id}@${trace.plugin.version} plugin iframe / Edge headless / Chromium ` + (browser?.version?.() || ''), secretsEmbedded: false,
      },
      plugin: { ...trace.plugin, hostTab: '剧情', iframeUrl: trace.app.stageFrameUrl, uiContext: 'stage plugin iframe (host root document exposes no worldStage store)' },
      stage: {
        id: trace.sid, title: session.title || '夜航档案馆 · 群聊验收', status: session.status, worldTick: session.worldTick,
        engineSetting: savedRuntime(trace.settings), engineSession: session.config.engine, autoPlay: false, tickIntervalSeconds: 30, tickMinutes: 10,
        defaultCharacterConfigKey: trace.configs.A.key, playerName: '你', mainCardId: MAIN_CARD.id, mainCardName: trace.mainCard.name,
      },
      mainCard: { id: trace.mainCard.id, name: trace.mainCard.name, glyph: trace.mainCard.glyph, description: trace.mainCard.description, tags: trace.mainCard.tags || [] },
      opening: { text: trace.openingText, seq: trace.openingEvent.seq, timestamp: trace.openingEvent.createdAt, source: 'canonical scene.open.openingText' },
      actors: actorRoutes.map((route) => {
        const actor = trace.actors.find((item) => item.id === route.actorId);
        return { ...route, id: route.actorId, handle: actor.handle, bioHtml: actor.bioHtml, tags: actor.tags, roleLabel: actor.roleLabel, configId: actor.config.id, callCount: route.ledgerCalls };
      }),
      configurations: Object.values(trace.configs).map((config) => ({ id: config.id, key: config.key, name: config.name, model: config.model, providerId: config.providerId, providerName: config.providerName })),
      rounds: trace.rounds,
      timeline,
      routing: { ok: true, actorRoutes, sharedRoutes, matchedCalls, checkedCalls: finalCalls.length, characterMessages: totalCharacterMessages },
      totals: { rounds: trace.rounds.length, playerMessages: trace.rounds.length, actorMessages: totalCharacterMessages, narratorMessages: trace.rounds.length, calls: finalCalls.length, upstreamRequests: reqs.length, promptTokens, completionTokens, totalTokens, failedCalls: 0, retries: 0 },
      verification: {
        roundsWithPartialCast: trace.rounds.map((round) => ({ round: round.index, selected: round.director.selected, selectedNames: round.director.selectedNames, unselectedNames: round.director.unselectedNames, characterCalls: round.replies.length })),
        allBindingsMatched: true, allStatusesOk: true, autoAdvanceDisabled: true, canonicalNarratorFallback: false, actualAppRenderedStory: true, officialPluginInstalled: true, hostStageTabVisible: true, stageUiRenderedInPluginIframe: true, pageErrors: 0,
      },
    };
    const serialized = JSON.stringify(report);
    for (const secret of [...Object.values(ROUTES).map((route) => route.apiKey), 'sk-fixture-observation']) assert.equal(serialized.includes(secret), false, 'report data contains no mock API keys');
    assert.equal(/<\/script/i.test(serialized), false, 'captured data contains no script-closing sequence before escaping');
    trace.report = report;
  });
  if (failures.length) return;

  const deckErrors = [];
  const deckConsoleErrors = [];
  const deckNetwork = [];
  let deckPage = null;

  await step('生成自包含的离线群聊观察台 HTML（实际消息、模型路由、账本与事件全部内嵌）', async () => {
    const html = renderObservationHtml(report);
    fs.writeFileSync(reportPath, html, 'utf8');
    const stat = fs.statSync(reportPath);
    assert.ok(stat.size > 20000, 'generated observation deck is a substantial self-contained document');
    assert.ok(html.startsWith('<!doctype html>'), 'deck starts with HTML doctype');
    assert.ok(html.includes('<h1>群聊测试观察台</h1>'), 'deck has the requested chat header');
    assert.ok(html.includes('离线回放 · 来自真实后端临时库自动验收'), 'deck labels itself as offline replay from real backend temporary storage');
    assert.equal(/<script[^>]+\bsrc\s*=/i.test(html), false, 'no external script assets');
    assert.equal(/<link[^>]+\bhref\s*=/i.test(html), false, 'no external stylesheet/font assets');
    assert.equal(/url\(\s*['"]?https?:/i.test(html), false, 'no remote CSS url assets');
    assert.equal(/@import\s+/i.test(html), false, 'no CSS imports');
    assert.equal(html.includes('sk-fixture-observation'), false, 'written HTML never contains fixture API keys');
    trace.deck = { errors: deckErrors, consoleErrors: deckConsoleErrors, network: deckNetwork };
  });
  if (failures.length) return;

  await step('离线验收独立 HTML：Edge file:// 打开，零外部请求，消息/角色筛选/离线发送回放/三页签可用', async () => {
    deckPage = await context.newPage();
    trace.deck.page = deckPage;
    deckPage.setDefaultTimeout(9000);
    deckPage.on('console', (message) => { if (message.type() === 'error') deckConsoleErrors.push(message.text()); });
    deckPage.on('pageerror', (error) => deckErrors.push(String(error.stack || error)));
    deckPage.on('request', (request) => { const url = request.url(); if (!/^(file:|data:|blob:|about:)/.test(url)) deckNetwork.push(url); });
    const fileUrl = pathToFileURL(reportPath).href;
    await deckPage.goto(fileUrl, { waitUntil: 'load' });
    await deckPage.waitForFunction(() => document.documentElement.dataset.deckReady === 'true');
    assert.equal(new URL(deckPage.url()).protocol, 'file:', 'deck is opened directly as a local file');
    assert.equal(await deckPage.title(), '群聊测试观察台 · 离线回放', 'document title');
    assert.equal((await deckPage.locator('.chat-head h1').innerText()).trim(), '群聊测试观察台', 'central group-chat header');
    const visibleCounts = async () => deckPage.evaluate(() => {
      const visible = (el) => !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
      return {
        actors: [...document.querySelectorAll('.bubble.actor')].filter(visible).length,
        players: [...document.querySelectorAll('.bubble.player')].filter(visible).length,
        narrators: [...document.querySelectorAll('.narrator-card')].filter(visible).length,
        systems: [...document.querySelectorAll('.system-line')].filter(visible).length,
        rounds: [...document.querySelectorAll('.round-block')].filter(visible).length,
        actorNames: [...new Set([...document.querySelectorAll('.msg-row.actor-row')].filter(visible).map((el) => el.querySelector('.actor-name')?.textContent))],
        actorRoles: [...document.querySelectorAll('.msg-row.actor-row')].filter(visible).map((el) => el.dataset.role),
        dialogues: [...document.querySelectorAll('.bubble.actor .dialogue')].filter(visible).map((el) => el.textContent),
        models: [...document.querySelectorAll('.msg-row.actor-row .model-pill')].filter(visible).map((el) => el.textContent),
        playerTexts: [...document.querySelectorAll('.bubble.player')].filter(visible).map((el) => el.textContent),
      };
    });
    const initial = await visibleCounts();
    assert.equal(initial.rounds, 3, 'all three captured rounds visible by default');
    assert.equal(initial.players, 3, 'all three player messages visible');
    assert.equal(initial.actors, 7, 'all seven canonical role messages visible');
    assert.equal(initial.narrators, 3, 'all three canonical narrator cards visible');
    assert.equal(initial.systems, 3, 'director selection line shown per round');
    assert.deepEqual([...new Set(initial.actorRoles)].sort(), ['actor-lin', 'actor-shen', 'actor-zhou'], 'all three actors appear in chat');
    assert.deepEqual([...new Set(initial.actorNames)].sort(), ['周屿', '林雾', '沈澄'].sort(), 'all three actor names visible');
    assert.deepEqual(initial.dialogues, report.rounds.flatMap((round) => round.replies.map((reply) => reply.dialogue)), 'rendered dialogue bubbles equal canonical dialogue in order');
    assert.deepEqual(initial.playerTexts, report.rounds.map((round) => round.player.content), 'rendered player bubbles equal actual messages');
    assert.deepEqual(initial.models, report.rounds.flatMap((round) => round.replies.map((reply) => reply.model)), 'each visible role message carries its actual model badge');
    assert.equal(await deckPage.locator('.character-card').count(), 3, 'three HTML character cards in the rail');
    for (const actor of report.actors) {
      const card = deckPage.locator(`.character-card[data-actor-id="${actor.id}"]`);
      assert.equal(await card.count(), 1);
      const text = await card.innerText();
      for (const part of [actor.name, actor.model, actor.configKey, actor.roleLabel, '发言 ' + actor.callCount]) assert.ok(text.includes(part), `character card ${actor.name} shows ${part}`);
      assert.ok(await card.locator('.card-bio strong').count() >= 1, `character card ${actor.name} renders rich HTML bio markup`);
      assert.ok(await card.locator('.card-bio blockquote').count() === 1, `character card ${actor.name} includes its HTML quote`);
    }
    const bodies = await deckPage.locator('.narrator-text').allInnerTexts();
    assert.deepEqual(bodies.map((text) => text.trim()), report.rounds.map((round) => round.narrative.text), 'narrator cards show the actual canonical narration');
    const systemLines = await deckPage.locator('.system-line').allInnerTexts();
    for (const [index, round] of report.rounds.entries()) {
      assert.ok(systemLines[index].includes(`本轮由导演选中：${round.director.selectedNames.join('、')}`), `round ${index + 1} director casting line names only selected roles`);
      for (const name of round.director.unselectedNames) assert.ok(systemLines[index].includes(`未选中：${name}`), `round ${index + 1} line names unselected ${name}`);
    }
    assert.ok((await deckPage.locator('.offline-banner').innerText()).includes('离线回放 · 来自真实后端临时库自动验收'), 'offline provenance label visible');

    const routesText = await deckPage.locator('#inspector-panel').innerText();
    assert.ok(routesText.includes('路由核对通过') || (await deckPage.locator('.verified-pill').innerText()).includes('路由核对通过'), 'route verification banner visible');
    assert.equal(await deckPage.locator('.route-row.actor-route').count(), 3, 'one route row per actor');
    for (const actor of report.actors) {
      const row = deckPage.locator(`.route-row[data-actor-id="${actor.id}"]`);
      const text = await row.innerText();
      for (const part of [actor.name, actor.configKey, actor.model, `${actor.ledgerCalls}/${actor.ledgerCalls}`]) assert.ok(text.includes(part), `route row ${actor.name} shows ${part}`);
      assert.equal(await row.getAttribute('data-matched'), 'true', `${actor.name} route marked matched`);
    }
    for (const route of report.routing.sharedRoutes) {
      const row = deckPage.locator(`.route-row[data-route-role="${route.role}"]`);
      const text = await row.innerText();
      for (const part of [route.name, route.configKey, route.model, `${route.ledgerCalls}/${route.ledgerCalls}`]) assert.ok(text.includes(part), `shared route ${route.role} shows ${part}`);
    }
    const castingText = await deckPage.locator('#inspector-panel').innerText();
    for (const round of report.rounds) {
      for (const name of round.director.selectedNames) assert.ok(castingText.includes(`${name} · 调用`), `casting matrix marks selected ${name} in round ${round.index}`);
      for (const name of round.director.unselectedNames) assert.ok(castingText.includes(`${name} · 未调用`), `casting matrix marks unselected ${name} in round ${round.index}`);
    }

    const filterButtons = deckPage.locator('.filter-btn');
    assert.deepEqual((await filterButtons.allInnerTexts()).map((text) => text.trim()), ['全部', '林雾', '周屿', '沈澄'], 'role filter buttons');
    for (const actor of report.actors) {
      await deckPage.locator(`.filter-btn[data-filter="${actor.id}"]`).click();
      await deckPage.waitForFunction((id) => document.querySelector(`.filter-btn[data-filter="${id}"]`)?.getAttribute('aria-pressed') === 'true', actor.id);
      const filtered = await visibleCounts();
      assert.deepEqual(filtered.actorRoles, Array(actor.ledgerCalls).fill(actor.id), `filter ${actor.name} shows only their own role messages`);
      assert.equal(filtered.players, 0, `filter ${actor.name} hides player context bubbles`);
      assert.equal(filtered.narrators, 0, `filter ${actor.name} hides narrator cards`);
      assert.equal(filtered.actors, actor.ledgerCalls, `filter ${actor.name} shows ${actor.ledgerCalls} actual messages`);
      assert.ok(filtered.dialogues.every((text) => actor.spokenRounds.some((roundIndex) => report.rounds.find((round) => round.index === roundIndex).replies.some((reply) => reply.actorId === actor.id && reply.dialogue === text))), `filter ${actor.name} keeps actual dialogue only`);
    }
    await deckPage.locator('.filter-btn[data-filter="all"]').click();
    assert.equal((await visibleCounts()).actors, 7, 'clicking 全部 restores every role message');

    const nextButton = deckPage.locator('#replay-next');
    assert.equal((await deckPage.locator('#replay-label').innerText()).trim(), '从头重播', 'full transcript offers offline replay from start');
    await nextButton.click();
    let staged = await visibleCounts();
    assert.equal(staged.rounds, 1, 'replay step first shows round 1 only');
    assert.equal(staged.players, 1, 'replay shows first player message');
    assert.equal(staged.actors, 2, 'replay shows only the two round-1 roles');
    assert.ok((await deckPage.locator('#canned-text').innerText()).includes(report.rounds[1].player.content), 'composer previews the next pre-recorded player message');
    assert.equal((await deckPage.locator('#replay-label').innerText()).trim(), '发送下一条测试消息', 'offline send button invites the next recorded round');
    await nextButton.click();
    staged = await visibleCounts();
    assert.equal(staged.rounds, 2, 'second offline send reveals round 2');
    assert.equal(staged.players, 2, 'two player messages after second send');
    assert.equal(staged.actors, 4, 'four role messages after second send');
    assert.deepEqual(staged.actorNames, ['林雾', '周屿', '沈澄'], 'second replay step displays round-1 + round-2 speakers');
    assert.deepEqual(staged.actorRoles, ['actor-lin', 'actor-zhou', 'actor-zhou', 'actor-shen'], 'second replay step keeps each speaker attributed to their own role across rounds');
    await nextButton.click();
    const replayed = await visibleCounts();
    assert.equal(replayed.rounds, 3, 'third offline send reveals round 3');
    assert.equal(replayed.actors, 7, 'replayed transcript restores all seven role messages');
    assert.equal(replayed.narrators, 3, 'replayed transcript restores all narrator cards');
    assert.equal((await deckPage.locator('#replay-label').innerText()).trim(), '从头重播', 'at transcript end button returns to replay-from-start');
    assert.ok((await deckPage.locator('#replay-status').innerText()).includes('已离线回放全部 3 轮'), 'offline replay status clearly not live');

    await deckPage.locator('.inspector-tab[data-tab="calls"]').click();
    await deckPage.waitForFunction(() => document.querySelector('.inspector-tab[data-tab="calls"]')?.getAttribute('aria-selected') === 'true');
    const callRows = deckPage.locator('.call-row');
    assert.equal(await callRows.count(), 13, 'call ledger tab lists all 13 real ledger calls');
    const ledgerData = await callRows.evaluateAll((els) => els.map((el) => ({ role: el.dataset.role, actorId: el.dataset.actorId, model: el.dataset.model, text: el.innerText })));
    const flatCalls = report.rounds.flatMap((round) => round.calls);
    assert.deepEqual(ledgerData.map((row) => `${row.role}:${row.actorId}:${row.model}`), flatCalls.map((call) => `${call.role}:${call.actorId}:${call.model}`), 'ledger rows match actual call roles, actors and models');
    for (const [index, row] of ledgerData.entries()) {
      const call = flatCalls[index];
      for (const part of [call.model, `${call.totalTokens} tokens`, `${call.latencyMs} ms`]) assert.ok(row.text.includes(part), `ledger row ${index + 1} shows ${part}`);
      if (call.role === 'character') assert.ok(row.text.includes(CAST_BY_ID.get(call.actorId).name), `ledger row shows character name for ${call.actorId}`);
      if (call.role === 'director') assert.ok(row.text.includes('导演模型'), 'ledger row names director role');
      if (call.role === 'narrator') assert.ok(row.text.includes('旁白模型'), 'ledger row names narrator role');
      assert.ok(row.text.includes(call.configKey), `ledger row shows config ${call.configKey}`);
    }
    await deckPage.locator('.inspector-tab[data-tab="events"]').click();
    await deckPage.waitForFunction(() => document.querySelector('.inspector-tab[data-tab="events"]')?.getAttribute('aria-selected') === 'true');
    const eventRows = deckPage.locator('.event-row');
    assert.equal(await eventRows.count(), report.timeline.length, 'event tab lists every actual canonical event');
    const eventData = await eventRows.evaluateAll((els) => els.map((el) => ({ type: el.dataset.type, seq: Number(el.dataset.seq), text: el.innerText })));
    assert.deepEqual(eventData.map((event) => event.seq), report.timeline.map((event) => event.seq), 'event rows follow actual canonical seq order');
    for (const event of report.timeline) {
      const row = eventData.find((item) => item.seq === event.seq);
      assert.ok(row.text.includes(event.label), `event #${event.seq} shows label ${event.label}`);
      if (event.type === 'character.acted' || event.type === 'narrative.committed' || event.type === 'player.action') assert.ok(row.text.includes(event.summary), `event #${event.seq} shows actual summary`);
    }
    await deckPage.locator('.inspector-tab[data-tab="routes"]').click();
    assert.equal(deckErrors.length, 0, `offline deck page errors: ${deckErrors.join(' | ')}`);
    assert.equal(deckConsoleErrors.length, 0, `offline deck console errors: ${deckConsoleErrors.join(' | ')}`);
    assert.deepEqual(deckNetwork, [], 'offline deck made zero external network requests');
  });
  if (failures.length) return;

  await step('保存观察台快照 PNG，核对真实应用全程无 pageerror / console error', async () => {
    const deckPage = trace.deck.page;
    // Chromium's full-page capture scrolls sticky sidebars into the middle of a very tall page; pin them for a clean report snapshot only.
    await deckPage.addStyleTag({ content: '.rail,.inspector{position:static !important} .page{padding-bottom:18px}' });
    await deckPage.waitForTimeout(250);
    const layout = await deckPage.evaluate(() => ({ width: document.documentElement.scrollWidth, viewport: window.innerWidth, height: document.documentElement.scrollHeight }));
    assert.ok(layout.width <= layout.viewport + 1, `desktop observation deck has no horizontal overflow (scrollWidth=${layout.width}, viewport=${layout.viewport})`);
    await deckPage.screenshot({ path: pngPath, fullPage: true });
    const png = fs.readFileSync(pngPath);
    assert.equal(png.subarray(1, 4).toString('ascii'), 'PNG', 'snapshot is a PNG');
    assert.ok(png.length > 30000, 'snapshot is a non-trivial rendered image');
    assert.equal(trace.app.errors.length, 0, `actual app page errors: ${trace.app.errors.join(' | ')}`);
    assert.equal(trace.app.consoleErrors.length, 0, `actual app console errors: ${trace.app.consoleErrors.join(' | ')}`);
    trace.pngSize = png.length;
    trace.htmlSize = fs.statSync(reportPath).size;
  });
}

function savedRuntime(settings) {
  return settings?.stage?.runtime?.engine || '';
}

async function run() {
  let unexpected = null;
  try {
    await main();
  } catch (err) {
    unexpected = err;
    failures.push(`unexpected: ${err?.stack || err}`);
    console.log(`  ✗ unexpected failure\n    ${String(err?.stack || err).split('\n').slice(0, 12).join('\n    ')}`);
  } finally {
    await cleanup();
  }
  if (unexpected || failures.length || !trace.report) {
    if (backendLog.length) console.error('\n--- backend log tail (temporary fixture only) ---\n' + backendLog.slice(-22).join('\n'));
    console.error(`\n失败：${failures.length} 项检查未通过（${failures.map((item) => item.split(':')[0]).join('；')}）`);
    process.exitCode = 1;
    return;
  }
  const totals = trace.report.totals;
  console.log('\n群聊观察台验收通过');
  console.log(`  轮次 ${totals.rounds} · 玩家消息 ${totals.playerMessages} · 角色消息 ${totals.actorMessages} · 旁白 ${totals.narratorMessages} · 真实模型调用 ${totals.calls}（上游请求 ${totals.upstreamRequests}）`);
  console.log(`  逐轮选角：${trace.report.verification.roundsWithPartialCast.map((item) => `第${item.round}轮 ${item.selectedNames.join('、')}（${item.characterCalls} 位）`).join('；')}`);
  console.log(`  逐角色路由：${trace.report.routing.actorRoutes.map((route) => `${route.name}→${route.configKey}/${route.model}（${route.ledgerCalls}/${route.ledgerCalls}）`).join('；')}；导演/旁白→cfgA/mock-lin`);
  console.log(`  插件运行时：官方 ${trace.plugin.id}@${trace.plugin.version} · enabled=${trace.plugin.enabled} · 主界面「剧情」页签 → iframe ${trace.plugin.frontendUrl} · 主文档不暴露 worldStage`);
  console.log(`  tokens ${totals.totalTokens} · HTML ${(trace.htmlSize / 1024).toFixed(1)} KB · PNG ${(trace.pngSize / 1024).toFixed(1)} KB · 总耗时 ${((Date.now() - trace.startedAt) / 1000).toFixed(1)}s`);
  console.log(`  离线观察台：${reportPath}`);
  console.log(`  快照 PNG：${pngPath}`);
  console.log(`  建议 npm script：\"test:group-chat\": \"node tools/group-chat-observation.mjs\"`);
}

const DECK_CSS = `
:root{--paper:#f4f0e7;--surface:#fffdf8;--ink:#1e2b29;--ink2:#43534f;--muted:#7b8580;--line:rgba(30,43,41,.1);--teal:#137e77;--sans:"Segoe UI","Microsoft YaHei UI","Microsoft YaHei","PingFang SC","Noto Sans SC",sans-serif;--serif:"Palatino Linotype","Iowan Old Style","Noto Serif SC","Songti SC","STSong","SimSun",serif;--mono:"Cascadia Code","SFMono-Regular",Consolas,"Liberation Mono",monospace}
*{box-sizing:border-box}html{scroll-behavior:smooth}body{margin:0;color:var(--ink);font-family:var(--sans);font-size:14px;line-height:1.6;-webkit-font-smoothing:antialiased;background:radial-gradient(1100px 620px at 94% -8%,rgba(246,175,116,.3),transparent 62%),radial-gradient(900px 700px at -8% 8%,rgba(66,158,147,.2),transparent 64%),linear-gradient(180deg,#f8f3ea 0%,#f0ede5 100%);min-height:100vh}
body:before{content:"";position:fixed;inset:0;z-index:0;pointer-events:none;opacity:.34;background-image:radial-gradient(rgba(51,64,57,.28) .6px,transparent .75px);background-size:19px 19px}
button{font:inherit;cursor:pointer}button:focus-visible{outline:3px solid rgba(19,126,119,.42);outline-offset:2px}time{font-variant-numeric:tabular-nums}
.page{max-width:1720px;margin:0 auto;padding:24px 24px 30px;position:relative;z-index:1}
.masthead{display:flex;align-items:center;justify-content:space-between;gap:18px;padding:0 4px;margin-bottom:18px}.brand-lockup{display:flex;align-items:center;gap:12px}.brand-symbol{width:43px;height:43px;border-radius:14px;display:grid;place-items:center;color:#ffeed8;background:radial-gradient(circle at 28% 22%,#3b827b,transparent 55%),linear-gradient(140deg,#152e2e,#275954);box-shadow:0 10px 22px -12px rgba(20,52,49,.65),inset 0 0 0 1px rgba(255,238,216,.17)}.brand-symbol svg{width:24px;height:24px;display:block}.brand-kicker{margin:0 0 2px;font:600 9.5px/1.5 var(--mono);letter-spacing:.17em;color:var(--teal)}.brand-name{margin:0;font-size:14px;font-weight:650;letter-spacing:.035em;color:#263d3a}.brand-name i{font-style:normal;color:#b9a68f;margin:0 5px}.masthead-meta{display:flex;align-items:center;gap:12px;flex-wrap:wrap;justify-content:flex-end;color:#68736e;font-size:11.5px}.capture-tag{font:600 9.5px/1.5 var(--mono);letter-spacing:.12em;color:#8b6e4f;border:1px solid rgba(139,110,79,.23);border-radius:999px;padding:4px 10px;background:rgba(255,250,239,.58)}.masthead-meta time{color:#354743;font-family:var(--mono);font-size:11px;margin-left:3px}
.deck{display:grid;grid-template-columns:286px minmax(0,1fr) 384px;gap:20px;align-items:start}.rail,.inspector{min-width:0;position:sticky;top:16px;align-self:start}.rail{padding-top:3px}.section-head{display:flex;align-items:flex-end;justify-content:space-between;gap:10px;padding:0 5px;margin-bottom:13px}.kicker{margin:0 0 2px;font:600 9px/1.5 var(--mono);letter-spacing:.18em;color:var(--teal);text-transform:uppercase}.section-head h2,.inspector-head h2{margin:0;font-size:19px;line-height:1.35;letter-spacing:.035em;font-weight:700;color:#213532}.count-chip{display:inline-flex;align-items:center;white-space:nowrap;padding:4px 9px;border:1px solid rgba(30,55,50,.1);border-radius:999px;background:rgba(255,253,247,.72);font-size:10.5px;color:#63716a;font-weight:550}
#character-cards{display:flex;flex-direction:column;gap:12px}
.role-lin{--role:#0f8179;--role-deep:#0a635e;--role-soft:#def3ef;--role-tint:#effaf7;--role-line:rgba(15,129,121,.19);--role-gradient:linear-gradient(140deg,#0e756e,#27b1a2)}
.role-zhou{--role:#c1652d;--role-deep:#994515;--role-soft:#ffeddc;--role-tint:#fff8ef;--role-line:rgba(193,101,45,.19);--role-gradient:linear-gradient(140deg,#bd5b28,#f0a253)}
.role-shen{--role:#7052b5;--role-deep:#54368f;--role-soft:#eee8fb;--role-tint:#f8f5ff;--role-line:rgba(112,82,181,.18);--role-gradient:linear-gradient(140deg,#684ab3,#ad8bea)}
.role-director{--role:#36536a;--role-deep:#22394b;--role-soft:#e5edf3;--role-tint:#f3f7fa;--role-gradient:linear-gradient(140deg,#2d4358,#55778d)}
.role-narrator{--role:#96622c;--role-deep:#744617;--role-soft:#f7e8d2;--role-tint:#fff9ef;--role-gradient:linear-gradient(140deg,#95602a,#d4a35d)}
.role-player{--role:#23413e;--role-deep:#162e2c;--role-soft:#e3efeb;--role-tint:#eff6f3;--role-gradient:linear-gradient(140deg,#1d3534,#365d57)}
.character-card{position:relative;overflow:hidden;isolation:isolate;padding:16px 15px 12px;border:1px solid rgba(37,54,48,.09);border-radius:20px;background:linear-gradient(152deg,var(--role-tint) 0%,rgba(255,253,248,.98) 54%,#fffdf8 100%);box-shadow:0 16px 32px -25px rgba(31,49,44,.4),0 1px 2px rgba(31,49,44,.04);transition:transform .2s ease,box-shadow .2s ease}.character-card:hover{transform:translateY(-2px);box-shadow:0 22px 36px -25px rgba(31,49,44,.46),0 1px 2px rgba(31,49,44,.04)}.character-card:before{content:"";position:absolute;inset:0 0 auto;height:3px;background:var(--role-gradient);opacity:.9;z-index:-1}.card-watermark{position:absolute;right:-5px;bottom:-23px;z-index:-1;font:700 108px/1 var(--serif);color:var(--role);opacity:.055;pointer-events:none;user-select:none}.card-top{display:flex;align-items:center;gap:11px}.card-avatar{flex:none;width:47px;height:47px;display:grid;place-items:center;border-radius:16px;color:#fffdf5;font:700 20px/1 var(--serif);letter-spacing:.02em;background:var(--role-gradient);box-shadow:0 8px 16px -9px var(--role),inset 0 1px 0 rgba(255,255,255,.32)}.card-identity{min-width:0;flex:1}.card-identity h3{margin:0;font-size:17px;font-weight:700;letter-spacing:.045em;line-height:1.35;color:#20342f}.handle{margin:2px 0 0;font:500 10px/1.55 var(--mono);color:#83908a;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.card-status{flex:none;align-self:flex-start;margin-top:2px;display:inline-flex;align-items:center;gap:4px;padding:2px 7px;border-radius:999px;background:rgba(255,255,255,.68);border:1px solid var(--role-line);font-size:9.5px;font-weight:600;color:var(--role-deep);letter-spacing:.03em}.card-status:before{content:"";width:4px;height:4px;border-radius:50%;background:var(--role)}.card-badges{display:flex;flex-wrap:wrap;gap:5px;margin:12px 0 10px}.badge{display:inline-flex;align-items:center;padding:2px 8px;border-radius:7px;font-size:10px;line-height:1.65;font-weight:600;letter-spacing:.02em}.badge.config{background:var(--role-soft);color:var(--role-deep);font-family:var(--mono);font-size:9.5px}.badge.model{background:#203b37;color:#f9eddb;font-family:var(--mono);font-size:9.5px;font-weight:500}.badge.tag{background:rgba(255,255,255,.58);border:1px solid rgba(36,54,48,.09);color:#52635d;font-weight:500}.card-bio{padding:10px 0 0;border-top:1px dashed rgba(42,61,54,.13);color:#465953;font-size:11.8px;line-height:1.82}.card-bio p{margin:0}.card-bio strong{color:#263b36;font-weight:650}.card-bio blockquote{margin:8px 0 0;padding:0 0 0 9px;border-left:2px solid var(--role);color:var(--role-deep);font-family:var(--serif);font-size:12.3px;line-height:1.7;letter-spacing:.01em}.card-foot{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:11px;padding-top:9px;border-top:1px solid rgba(42,61,54,.07);font-size:10px;color:#7b8881}.card-foot b{color:var(--role-deep);font-weight:700}.card-bound{display:inline-flex;align-items:center;gap:4px;color:var(--role-deep);font-weight:550}.card-bound:before{content:"✓";display:inline-grid;place-items:center;width:13px;height:13px;border-radius:50%;background:var(--role-soft);font-size:8px;font-weight:800}
.session-note{margin-top:15px;padding:13px 15px 12px;border:1px solid rgba(39,59,51,.08);border-radius:17px;background:rgba(255,252,244,.68);box-shadow:0 12px 28px -25px rgba(31,49,44,.35)}.note-kicker{margin:0 0 4px;font:600 8.5px/1.5 var(--mono);letter-spacing:.16em;color:#9b795c}.session-note strong{display:block;font-size:12.5px;font-weight:650;color:#2a403b;letter-spacing:.025em}.note-chips{display:flex;flex-wrap:wrap;gap:5px;margin-top:8px}.note-chip{font-size:9.5px;padding:2px 7px;border-radius:6px;background:rgba(32,59,55,.06);color:#5d7069;white-space:nowrap}.note-chip.good{color:#176c61;background:#e5f3ef}
.chat-panel{min-width:0;overflow:hidden;border:1px solid rgba(31,49,44,.09);border-radius:26px;background:#fffdf9;box-shadow:0 28px 60px -38px rgba(27,43,39,.5),0 2px 5px rgba(27,43,39,.04)}
.chat-head{position:relative;overflow:hidden;display:flex;align-items:center;gap:16px;padding:23px 25px 22px;color:#fff7e8;background:radial-gradient(360px 210px at 92% 4%,rgba(243,168,106,.33),transparent 67%),radial-gradient(300px 260px at 8% 125%,rgba(63,169,156,.35),transparent 67%),linear-gradient(135deg,#132a2c 0%,#193b3b 58%,#21514c 100%)}.chat-head:before{content:"";position:absolute;right:-44px;top:-80px;width:190px;height:190px;border:1px solid rgba(255,239,211,.11);border-radius:50%;box-shadow:0 0 0 23px rgba(255,239,211,.035),0 0 0 48px rgba(255,239,211,.022);pointer-events:none}.chat-head:after{content:"";position:absolute;left:27px;right:27px;bottom:0;height:1px;background:linear-gradient(90deg,transparent,rgba(255,238,208,.22),transparent)}.group-avatars{display:flex;align-items:center;flex:none;padding-left:8px}.mini-avatar{position:relative;width:37px;height:37px;margin-left:-9px;display:grid;place-items:center;border-radius:50%;border:2px solid #1a3a39;color:#fffdf5;font:700 14px/1 var(--serif);background:var(--role-gradient);box-shadow:0 3px 8px rgba(8,19,18,.22)}.mini-avatar:nth-child(2){margin-top:-11px}.mini-avatar:nth-child(3){margin-top:8px}.chat-title{min-width:0;flex:1;position:relative;z-index:1}.chat-eyebrow{margin:0 0 3px;font:600 8.5px/1.5 var(--mono);letter-spacing:.2em;color:rgba(244,214,178,.68)}.chat-title h1{margin:0;font-size:clamp(22px,2.05vw,28px);line-height:1.3;letter-spacing:.06em;font-weight:700;color:#fff8e9;text-shadow:0 1px 0 rgba(0,0,0,.16)}.group-subtitle{margin:5px 0 0;font-size:11.5px;line-height:1.6;letter-spacing:.025em;color:rgba(247,228,205,.72)}.offline-banner{position:relative;z-index:1;align-self:center;flex:none;display:inline-flex;align-items:center;gap:7px;padding:7px 11px 7px 10px;border:1px solid rgba(255,228,194,.25);border-radius:999px;background:rgba(255,246,228,.1);color:#ffe4c1;font-size:10.5px;line-height:1.45;letter-spacing:.015em;white-space:nowrap;box-shadow:inset 0 1px 0 rgba(255,255,255,.06)}.offline-banner:before{content:"";flex:none;width:6px;height:6px;border-radius:50%;background:#f2b574;box-shadow:0 0 0 3px rgba(242,181,116,.14)}
.filter-bar{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:12px 24px;border-bottom:1px solid rgba(43,63,55,.075);background:#fbf7ef}.filter-label{font-size:10.5px;letter-spacing:.06em;color:#859089;white-space:nowrap}.filter-group{display:flex;align-items:center;gap:5px;flex-wrap:wrap}.filter-btn{display:inline-flex;align-items:center;gap:5px;padding:5px 11px;border:1px solid transparent;border-radius:999px;background:transparent;color:#586963;font-size:11px;font-weight:550;line-height:1.45;letter-spacing:.025em;transition:background .16s ease,color .16s ease,border-color .16s ease,transform .16s ease}.filter-btn:hover{background:rgba(29,57,52,.055)}.filter-btn.active{color:#fff8e9;background:#1e3a37;border-color:#1e3a37;box-shadow:0 6px 14px -10px rgba(25,58,52,.65)}.filter-btn[data-filter^="actor-"]:not(.active):before{content:"";width:6px;height:6px;border-radius:50%;background:var(--role)}.filter-btn[data-filter="actor-lin"]{--role:#0f8179}.filter-btn[data-filter="actor-zhou"]{--role:#d57a3d}.filter-btn[data-filter="actor-shen"]{--role:#8664ce}.filter-count{margin-left:auto;font:500 9.5px/1.5 var(--mono);color:#8c958e;white-space:nowrap}
.chat-feed{padding:20px 24px 9px;background:linear-gradient(180deg,#fffdf9 0%,#fbf8f0 100%)}
.opening-note{display:flex;align-items:flex-start;gap:11px;margin:0 0 3px;padding:12px 14px;border:1px solid rgba(154,119,72,.15);border-radius:14px;background:linear-gradient(120deg,#fff9ed,#fdf7ed)}.opening-mark{flex:none;width:32px;height:32px;display:grid;place-items:center;border-radius:10px;background:#f4e7d2;color:#825f36;font:700 15px/1 var(--serif)}.opening-copy{min-width:0}.opening-label{display:block;margin-bottom:2px;font:600 9px/1.5 var(--mono);letter-spacing:.1em;color:#9b7850}.opening-copy p{margin:0;color:#5e563f;font-size:11.8px;line-height:1.8;white-space:pre-line}
.filter-note{display:flex;align-items:center;gap:6px;margin:0 0 2px;padding:10px 13px;border-radius:12px;border:1px dashed rgba(37,67,59,.16);background:rgba(255,253,246,.7);color:#66756f;font-size:11.5px}.filter-note b{color:#263d38}
.round-block{margin-top:17px}.round-divider{display:flex;align-items:center;gap:10px;margin:0 0 13px;color:#8c958e}.round-divider:before,.round-divider:after{content:"";height:1px;flex:1;background:linear-gradient(90deg,transparent,rgba(50,68,60,.12))}.round-divider:after{background:linear-gradient(90deg,rgba(50,68,60,.12),transparent)}.round-chip{display:inline-flex;align-items:center;gap:6px;white-space:nowrap;padding:3px 10px;border:1px solid rgba(43,64,57,.1);border-radius:999px;background:#f9f5ec;font-size:10px}.round-chip b{font-weight:700;color:#364d47;letter-spacing:.025em}.round-chip i{width:3px;height:3px;border-radius:50%;background:#bca98c;font-style:normal}.round-chip em{font-style:normal;color:#7a857e}.round-tick{font:500 8.5px/1.5 var(--mono);letter-spacing:.035em;color:#9b9486;white-space:nowrap}
.msg-row{display:flex;align-items:flex-start;gap:10px;margin-bottom:12px}.msg-row.player-row{flex-direction:row-reverse}.bubble-avatar{flex:none;width:36px;height:36px;display:grid;place-items:center;border-radius:50%;color:#fffdf6;font:700 14px/1 var(--serif);background:var(--role-gradient);box-shadow:0 6px 12px -8px var(--role);margin-top:1px}.msg-content{min-width:0;max-width:87%}.player-row .msg-content{display:flex;flex-direction:column;align-items:flex-end}.msg-meta{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin:0 2px 4px;min-height:18px}.player-row .msg-meta{justify-content:flex-end}.actor-name{font-size:12px;font-weight:700;letter-spacing:.03em;color:#263c37}.model-pill{display:inline-flex;align-items:center;padding:2px 6px;border-radius:6px;background:#203a37;color:#f8ebd6;font:500 9px/1.55 var(--mono);letter-spacing:.005em}.config-inline{padding:1px 5px;border-radius:5px;background:var(--role-soft);color:var(--role-deep);font:600 8.5px/1.55 var(--mono)}.msg-time{font:500 9px/1.5 var(--mono);color:#98a09a;letter-spacing:.01em}
.bubble{padding:10px 13px 11px;font-size:13px;line-height:1.78;color:#243530;overflow-wrap:anywhere}.actor-bubble{border:1px solid var(--role-line);border-top:2px solid var(--role);border-radius:5px 17px 17px 17px;background:linear-gradient(150deg,#fffefb 28%,var(--role-tint) 140%);box-shadow:0 10px 20px -19px rgba(30,48,42,.45)}.stage-action{display:flex;align-items:flex-start;gap:5px;margin:0 0 4px;font-size:10.8px;line-height:1.72;color:var(--role-deep);opacity:.82;letter-spacing:.015em}.stage-action:before{content:"";flex:none;width:4px;height:4px;margin-top:7px;border-radius:50%;background:var(--role);opacity:.8}.dialogue{margin:0;color:#20332f;font-size:13.2px;line-height:1.78;letter-spacing:.01em}.player-bubble{color:#fff4e4;background:linear-gradient(140deg,#1d3736 0%,#294d48 100%);border:1px solid rgba(255,255,255,.06);border-radius:17px 5px 17px 17px;box-shadow:0 12px 22px -17px rgba(22,49,45,.64);padding:11px 14px;font-size:13.2px;line-height:1.78;letter-spacing:.012em}.player-row .msg-meta .msg-time{margin-right:0}.player-row .bubble-avatar{box-shadow:0 6px 12px -8px rgba(25,53,48,.7)}
.director-line{display:flex;align-items:center;justify-content:center;gap:6px;flex-wrap:wrap;margin:0 0 12px;color:#6d8078;font-size:10px;line-height:1.7;text-align:center}.director-seal{display:inline-grid;place-items:center;width:18px;height:18px;border-radius:6px;background:#edf0eb;color:#4b6860;border:1px solid rgba(50,82,72,.1);font-size:9px;font-weight:700}.director-line b{color:#344f47;font-weight:650}.director-rest{color:#9b9589;margin-left:3px}.director-rest:before{content:"·";margin-right:6px;color:#b9af9f}
.narrator-card{position:relative;margin:2px 0 4px 46px;padding:12px 15px 10px;border:1px solid rgba(154,112,61,.16);border-left:3px solid #d29a5d;border-radius:5px 15px 15px 5px;background:linear-gradient(145deg,#fffcf4 0%,#fbf3e4 100%);box-shadow:0 10px 22px -21px rgba(102,76,41,.42);overflow:hidden}.narrator-card:before{content:"“";position:absolute;right:12px;top:-8px;font:700 64px/1 Georgia,"Times New Roman",serif;color:rgba(170,122,66,.095);pointer-events:none}.narrator-head{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-bottom:5px;position:relative}.narrator-badge{display:inline-flex;align-items:center;gap:4px;padding:2px 7px;border-radius:6px;background:#f0dfc3;color:#7d5525;font-size:9.5px;font-weight:700;letter-spacing:.06em}.narrator-badge:before{content:"";width:4px;height:4px;border-radius:50%;background:#b37a3c}.narrator-card .model-pill{background:#f5e7d0;color:#805a2d}.narrator-card .config-inline{background:#f6ecd9;color:#84643e}.narrator-label{font-size:9px;letter-spacing:.06em;color:#a08a6e}.narrator-text{position:relative;margin:0;color:#3f3e35;font-family:var(--serif);font-size:13.5px;line-height:1.98;letter-spacing:.02em;overflow-wrap:anywhere}.narrator-foot{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-top:8px;padding-top:7px;border-top:1px dashed rgba(145,108,63,.17);color:#98856b;font:500 8.8px/1.55 var(--mono);letter-spacing:.005em}.narrator-foot .ok{color:#8a754f}
.composer{padding:11px 20px 15px;border-top:1px solid rgba(43,63,55,.075);background:#fbf7ef}.composer-box{display:flex;align-items:center;gap:9px;padding:6px 6px 6px 14px;border:1px solid rgba(36,58,51,.13);border-radius:16px;background:#fffdf8;box-shadow:inset 0 1px 2px rgba(31,49,44,.035),0 8px 16px -15px rgba(31,49,44,.3);min-height:48px}.composer-label{flex:none;font-size:10px;font-weight:650;letter-spacing:.025em;color:#566b62;padding-right:9px;border-right:1px solid rgba(37,59,51,.1);white-space:nowrap}.composer-input{flex:1;min-width:0;font-size:11.8px;line-height:1.65;color:#2f423c;overflow-wrap:anywhere}.composer-input.is-placeholder{color:#969b93;font-style:italic}.replay-btn{flex:none;display:inline-flex;align-items:center;gap:6px;border:0;border-radius:11px;padding:9px 13px;background:linear-gradient(140deg,#1b514b,#24786f);color:#fff6e6;font-size:10.5px;font-weight:600;letter-spacing:.035em;box-shadow:0 8px 16px -11px rgba(21,82,74,.8);white-space:nowrap;transition:transform .16s ease,filter .16s ease}.replay-btn:hover{filter:brightness(1.07);transform:translateY(-1px)}.replay-btn span.arrow{font-family:var(--mono);font-size:12px;line-height:1}.composer-hint{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin:7px 3px 0;font-size:9px;line-height:1.55;color:#929a93;letter-spacing:.015em}.composer-hint .offline-mark{display:inline-flex;align-items:center;gap:4px;color:#8e826f;white-space:nowrap}.composer-hint .offline-mark:before{content:"";width:4px;height:4px;border-radius:50%;background:#cfa062}
.inspector{padding:18px 17px 15px;border:1px solid rgba(31,49,44,.09);border-radius:24px;background:rgba(255,253,248,.95);box-shadow:0 24px 50px -36px rgba(27,43,39,.48),0 1px 2px rgba(27,43,39,.04);backdrop-filter:blur(10px)}.inspector-head{display:flex;align-items:flex-start;justify-content:space-between;gap:10px;padding:0 2px;margin-bottom:13px}.verified-pill{display:inline-flex;align-items:center;gap:4px;padding:4px 8px 4px 6px;border:1px solid rgba(25,135,112,.17);border-radius:999px;background:#eaf6f0;color:#16705e;font-size:9.5px;font-weight:650;line-height:1.5;white-space:nowrap;margin-top:4px}.verified-pill:before{content:"✓";display:inline-grid;place-items:center;width:13px;height:13px;border-radius:50%;background:#16816f;color:#fff;font-size:8px;font-weight:800}
.stat-strip{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:6px;margin-bottom:13px}.stat{min-width:0;padding:9px 6px 8px;border:1px solid rgba(39,59,51,.075);border-radius:12px;background:linear-gradient(160deg,#fffdf9,#f9f6ee);text-align:center}.stat b{display:block;font:700 19px/1.2 var(--serif);color:#1e3c37;letter-spacing:-.01em}.stat span{display:block;margin-top:2px;font-size:9px;line-height:1.5;color:#7e8a83;white-space:nowrap;letter-spacing:.015em}.stat.hit b{color:#117c6b}
.inspector-tabs{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:3px;padding:4px;margin-bottom:12px;border-radius:14px;background:#f1ede3;border:1px solid rgba(45,65,56,.055)}.inspector-tab{display:inline-flex;align-items:center;justify-content:center;gap:5px;min-width:0;padding:7px 4px;border:0;border-radius:10px;background:transparent;color:#6e7c75;font-size:10.5px;font-weight:600;line-height:1.45;letter-spacing:.025em;white-space:nowrap;transition:background .16s ease,color .16s ease,box-shadow .16s ease}.inspector-tab:hover{color:#2e4941}.inspector-tab[aria-selected="true"]{color:#fff7e9;background:linear-gradient(145deg,#1d3f3b,#2a5750);box-shadow:0 7px 14px -10px rgba(21,57,51,.7)}.tab-count{font:500 8.5px/1.5 var(--mono);opacity:.64}
.tab-panel{min-width:0}.tab-intro{display:flex;align-items:flex-start;gap:8px;padding:10px 10px;margin-bottom:11px;border-radius:12px;background:linear-gradient(130deg,#edf7f1,#f6faf4);border:1px solid rgba(28,129,106,.12)}.tab-intro .seal{flex:none;display:grid;place-items:center;width:24px;height:24px;border-radius:8px;background:#16816f;color:#fff9e9;font-size:11px;font-weight:700}.tab-intro strong{display:block;font-size:10.8px;font-weight:650;line-height:1.6;color:#1c5d4e;letter-spacing:.015em}.tab-intro small{display:block;margin-top:1px;font-size:9.5px;line-height:1.68;color:#628377}.panel-caption{display:flex;align-items:center;justify-content:space-between;gap:8px;margin:13px 2px 6px;color:#687a72;font-size:10px;font-weight:650;letter-spacing:.035em}.panel-caption small{font:500 8.8px/1.5 var(--mono);color:#929b94;letter-spacing:.005em;white-space:nowrap}.route-list{display:flex;flex-direction:column;gap:6px}.route-row{display:flex;align-items:center;gap:7px;min-width:0;padding:7px 8px;border:1px solid rgba(37,58,49,.075);border-radius:12px;background:#fffefa;box-shadow:0 4px 10px -9px rgba(31,49,44,.3)}.route-avatar{flex:none;width:29px;height:29px;display:grid;place-items:center;border-radius:10px;background:var(--role-gradient);color:#fffdf5;font:700 12px/1 var(--serif);box-shadow:0 5px 10px -8px var(--role)}.route-info{min-width:0;flex:0 1 83px}.route-info strong{display:block;white-space:nowrap;font-size:10.8px;font-weight:650;line-height:1.55;color:#283f39;letter-spacing:.02em}.route-info small{display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-size:8.4px;line-height:1.55;color:#88938c}.route-target{display:flex;align-items:center;gap:3px;min-width:0;flex:1;justify-content:flex-start}.route-config{display:inline-flex;padding:1px 5px;border-radius:5px;background:var(--role-soft);color:var(--role-deep);font:600 8.6px/1.65 var(--mono);white-space:nowrap}.route-arrow{font:500 9px/1 var(--mono);color:#b0a89b;margin:0 1px}.route-model{display:inline-flex;padding:2px 6px;border-radius:6px;background:#203a37;color:#f9ebd7;font:500 8.8px/1.6 var(--mono);white-space:nowrap}.route-score{flex:none;margin-left:auto;display:inline-flex;align-items:center;gap:2px;color:#147b69;font:600 9px/1.5 var(--mono);white-space:nowrap;padding:2px 5px;border-radius:6px;background:#edf7f1}.route-score:before{content:"✓";font-size:8px;font-weight:800}.route-note{padding:0 3px;margin:6px 0 0;font-size:8.8px;line-height:1.7;color:#8a948d}
.cast-list{display:flex;flex-direction:column;gap:6px}.cast-round{padding:8px 9px;border:1px solid rgba(37,58,49,.075);border-radius:12px;background:#fffefa}.cast-round-head{display:flex;align-items:center;gap:5px;font-size:9.6px;line-height:1.5;color:#314b43}.cast-index{font:600 8px/1.5 var(--mono);color:#9b8e7a;margin-right:1px}.cast-round-head strong{font-weight:650;letter-spacing:.02em}.cast-howmany{margin-left:auto;font-size:8.6px;color:#8c9890}.cast-chips{display:flex;flex-wrap:wrap;gap:4px;margin-top:6px}.cast-chip{display:inline-flex;align-items:center;gap:4px;padding:2px 6px;border-radius:6px;font-size:9px;font-weight:600;line-height:1.65;white-space:nowrap}.cast-chip.selected{background:var(--role-soft);color:var(--role-deep);border:1px solid var(--role-line)}.cast-chip.selected:before{content:"";width:4px;height:4px;border-radius:50%;background:var(--role)}.cast-chip.skipped{color:#959c95;background:#f8f5ee;border:1px dashed rgba(51,68,58,.13);font-weight:500}
.ledger-total{display:flex;flex-wrap:wrap;align-items:center;gap:4px 6px;margin-bottom:10px;padding:9px 11px;border-radius:12px;border:1px solid rgba(44,74,67,.09);background:linear-gradient(135deg,#f8f4ea,#fdfaf3);color:#52665d;font-size:9.5px;line-height:1.7}.ledger-total b{color:#244b41;font-weight:650}.ledger-total .dot{width:3px;height:3px;border-radius:50%;background:#b7ab93}.calls-round + .calls-round{margin-top:12px}.calls-round-head{display:flex;align-items:baseline;gap:6px;margin:0 2px 6px;color:#3c554d;font-size:10px}.calls-round-head strong{font-weight:650;letter-spacing:.025em}.calls-round-head .round-no{font:600 8.5px/1.5 var(--mono);color:#9a8569}.calls-round-head small{margin-left:auto;font:500 8.5px/1.5 var(--mono);color:#929b94;white-space:nowrap}.call-list{display:flex;flex-direction:column;gap:5px}.call-row{display:flex;align-items:center;gap:7px;min-width:0;padding:7px 8px;border:1px solid rgba(37,58,49,.075);border-radius:11px;background:#fffefa}.call-kind{flex:none;display:inline-flex;align-items:center;justify-content:center;min-width:31px;padding:2px 5px;border:1px solid var(--role-line,rgba(55,79,70,.14));border-radius:6px;background:var(--role-soft,#eef1ed);color:var(--role-deep,#36544c);font-size:8.8px;font-weight:650;line-height:1.65;white-space:nowrap}.call-who{min-width:0;flex:0 1 81px}.call-who strong{display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-size:10px;line-height:1.5;font-weight:650;color:#283f39}.call-who small{display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font:500 7.8px/1.55 var(--mono);color:#8d9891}.call-model{display:inline-flex;flex:none;padding:2px 6px;border-radius:6px;background:#203a37;color:#f8ebd7;font:500 8.4px/1.6 var(--mono);white-space:nowrap}.call-metrics{margin-left:auto;flex:none;text-align:right;white-space:nowrap}.call-metrics strong{display:block;font:600 8.7px/1.55 var(--mono);color:#405951;letter-spacing:-.015em}.call-metrics small{display:block;font:500 8px/1.5 var(--mono);color:#929b94}
.events-scroll{max-height:592px;overflow:auto;padding-right:3px;scrollbar-width:thin;scrollbar-color:#d9d0bf transparent}.event-list{display:flex;flex-direction:column;gap:5px}.event-row{display:flex;align-items:flex-start;gap:7px;padding:7px 8px;border:1px solid rgba(37,58,49,.07);border-radius:10px;background:#fffefa}.event-dot{flex:none;width:6px;height:6px;margin-top:5px;border-radius:50%;background:#b9b4a6}.event-row[data-type="character.acted"] .event-dot{background:var(--role,#b9b4a6)}.event-row[data-type="narrative.committed"]{background:linear-gradient(120deg,#fffbf2,#fffdf8);border-color:rgba(169,125,70,.13)}.event-row[data-type="narrative.committed"] .event-dot{background:#c89556}.event-row[data-type="player.action"] .event-dot{background:#315c54}.event-row[data-type="character.action_failed"] .event-dot,.event-row[data-type="runtime.error"] .event-dot{background:#c15e57}.event-body{min-width:0;flex:1}.event-head{display:flex;align-items:center;flex-wrap:wrap;gap:4px 5px;line-height:1.5}.event-label{font-size:8.8px;font-weight:650;letter-spacing:.03em;color:#405f56}.event-seq{font:500 8px/1.5 var(--mono);color:#a39b8e}.event-actor{font-size:8.8px;color:#5b7068;margin-left:auto}.event-row[data-type="character.acted"] .event-actor{color:var(--role-deep,#5b7068);font-weight:600}.event-time{font:500 7.8px/1.5 var(--mono);color:#a1a8a1}.event-text{margin:2px 0 0;font-size:9.5px;line-height:1.75;color:#57645e;overflow-wrap:anywhere;white-space:pre-line}.event-row[data-type="narrative.committed"] .event-text{font-family:var(--serif);font-size:10.3px;color:#4f4a3d;line-height:1.85}.event-row[data-type="character.acted"] .event-text{color:#3c4d46}.event-row[data-type="time.advanced"] .event-text{color:#8e9288}
.inspector-foot{margin-top:13px;padding:11px 11px 9px;border-top:1px dashed rgba(43,62,54,.13);display:flex;flex-direction:column;gap:6px}.foot-row{display:flex;align-items:flex-start;gap:7px;font-size:8.8px;line-height:1.7;color:#7b8982}.foot-key{flex:none;width:50px;color:#9b856f;font-weight:600;letter-spacing:.04em}.foot-row code{font:500 8.2px/1.7 var(--mono);color:#556c63;overflow-wrap:anywhere}
.page-foot{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;padding:17px 6px 0;color:#8e948b;font-size:9.5px;line-height:1.7;letter-spacing:.02em}.page-foot .foot-brand{font-family:var(--mono);letter-spacing:.1em;font-size:8.5px;color:#8b9b92}.page-foot .foot-privacy{display:inline-flex;align-items:center;gap:5px}.page-foot .foot-privacy:before{content:"";width:4px;height:4px;border-radius:50%;background:#7ca293}
@keyframes riseIn{from{opacity:0;transform:translateY(7px)}to{opacity:1;transform:translateY(0)}}.round-block.just-added{animation:riseIn .32s cubic-bezier(.2,.7,.3,1) both}.round-block.just-added .actor-bubble,.round-block.just-added .player-bubble{box-shadow:0 10px 21px -17px var(--role,rgba(24,66,59,.5))}
@media (max-width:1340px){.deck{grid-template-columns:minmax(0,1fr) 360px;gap:18px}.rail{grid-column:1/-1;position:static;display:flex;flex-direction:column;padding-top:0}.rail .section-head{margin-bottom:10px}#character-cards{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px}.character-card{padding:14px 14px 11px}.session-note{display:none}.chat-head{padding:21px 21px}.chat-feed{padding-left:21px;padding-right:21px}}
@media (max-width:980px){.deck{grid-template-columns:minmax(0,1fr)}.rail,.inspector{position:static;grid-column:auto}.inspector{order:3}.chat-panel{order:2}.rail{order:1}#character-cards{grid-template-columns:repeat(3,minmax(0,1fr))}.offline-banner{white-space:normal}.inspector-foot{margin-top:13px}}
@media (max-width:720px){.page{padding:16px 12px 22px}.masthead{align-items:flex-start;gap:8px;margin-bottom:13px}.brand-symbol{width:37px;height:37px;border-radius:12px}.brand-name{font-size:12px}.brand-kicker{font-size:8px}.masthead-meta{font-size:10px;gap:5px}.capture-tag{display:none}#character-cards{display:flex;flex-direction:column}.chat-panel{border-radius:22px}.chat-head{padding:19px 17px;gap:11px;flex-wrap:wrap}.mini-avatar{width:31px;height:31px;font-size:12px}.offline-banner{margin-left:46px;font-size:9.5px;padding:5px 9px}.group-subtitle{font-size:10.5px}.filter-bar{padding:10px 15px;gap:7px}.filter-count{margin-left:0;width:100%}.chat-feed{padding:16px 14px 8px}.msg-content{max-width:89%}.bubble-avatar{width:32px;height:32px;font-size:12.5px}.msg-row{gap:8px}.narrator-card{margin-left:40px;padding:10px 11px 9px}.narrator-text{font-size:13px;line-height:1.9}.composer{padding:9px 12px 12px}.composer-box{flex-wrap:wrap;padding:9px 9px 9px 11px;gap:7px}.composer-label{border:0;padding-right:0}.composer-input{flex-basis:calc(100% - 70px);padding-left:0}.replay-btn{width:100%;justify-content:center}.player-bubble,.actor-bubble{font-size:12.8px}.inspector{padding:16px 12px 13px;border-radius:20px}.stat b{font-size:18px}.route-info{flex-basis:74px}.events-scroll{max-height:none}.page-foot{padding-top:13px}}
@media (prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important;scroll-behavior:auto!important}}
`;

function renderObservationHtml(data) {
  const safeJson = JSON.stringify(data).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  const client = `(${deckClient.toString()})();`;
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light">
<title>群聊测试观察台 · 离线回放</title>
<style>${DECK_CSS}</style>
</head>
<body>
<div class="page">
  <header class="masthead">
    <div class="brand-lockup">
      <span class="brand-symbol" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none"><path d="M12 2.7l2.15 6.55L20.8 12l-6.65 2.75L12 21.3l-2.15-6.55L3.2 12l6.65-2.75L12 2.7Z" stroke="currentColor" stroke-width="1.25" stroke-linejoin="round"/><circle cx="12" cy="12" r="2.05" fill="currentColor"/></svg></span>
      <div><p class="brand-kicker">LIN TAVERN · OBSERVATION ARCHIVE</p><p class="brand-name">夜航档案馆<i>/</i>群聊验收实录</p></div>
    </div>
    <div class="masthead-meta"><span class="capture-tag">OBSERVATION LOG</span><span>采集于 <time id="captured-at"></time></span></div>
  </header>
  <div class="deck">
    <aside class="rail" aria-label="角色卡册">
      <div class="section-head"><div><p class="kicker">CAST CARDS</p><h2>角色卡册</h2></div><span class="count-chip" id="cast-count"></span></div>
      <div id="character-cards"></div>
      <div class="session-note" id="session-note"></div>
    </aside>
    <main class="chat-panel" aria-label="群聊实录">
      <header class="chat-head">
        <div class="group-avatars" id="group-avatars" aria-hidden="true"></div>
        <div class="chat-title"><p class="chat-eyebrow">GROUP CHAT · 真实群聊回放</p><h1>群聊测试观察台</h1><p class="group-subtitle" id="group-subtitle"></p></div>
        <div class="offline-banner">离线回放 · 来自真实后端临时库自动验收</div>
      </header>
      <div class="filter-bar"><span class="filter-label">查看发言</span><div class="filter-group" id="role-filters" role="group" aria-label="按角色筛选消息"></div><span class="filter-count" id="filter-count"></span></div>
      <section class="chat-feed" id="chat-feed" aria-label="群聊消息与旁白" aria-live="polite"></section>
      <footer class="composer" aria-label="离线回放输入区">
        <div class="composer-box"><span class="composer-label">玩家 · 你</span><div class="composer-input" id="canned-text"></div><button type="button" class="replay-btn" id="replay-next"><span class="arrow" aria-hidden="true">▷</span><span id="replay-label"></span></button></div>
        <div class="composer-hint"><span id="replay-status"></span><span class="offline-mark">本地预录 · 不连接后端 · 不调用模型</span></div>
      </footer>
    </main>
    <aside class="inspector" aria-label="验收观测">
      <div class="inspector-head"><div><p class="kicker">INSPECTOR</p><h2>验收观测</h2></div><span class="verified-pill" role="status">路由核对通过</span></div>
      <div class="stat-strip" id="stat-strip"></div>
      <div class="inspector-tabs" role="tablist" aria-label="验收证据视图">
        <button type="button" class="inspector-tab" role="tab" data-tab="routes" aria-selected="true">模型路由</button>
        <button type="button" class="inspector-tab" role="tab" data-tab="calls" aria-selected="false">调用账本</button>
        <button type="button" class="inspector-tab" role="tab" data-tab="events" aria-selected="false">事件流水</button>
      </div>
      <section class="tab-panel" id="inspector-panel" role="tabpanel" aria-label="验收证据"></section>
      <div class="inspector-foot">
        <div class="foot-row"><span class="foot-key">证据来源</span><span>真实后端账本 <code>stage_model_calls</code> · 规范事件 <code>stage_events</code> · 本地上游实收请求</span></div>
        <div class="foot-row"><span class="foot-key">运行隔离</span><span>回环临时端口 · 临时 SQLite · 本地 mock 模型 · 无真实供应商、无生产数据、无密钥</span></div>
      </div>
    </aside>
  </div>
  <footer class="page-foot"><span class="foot-brand">ITAVERN · GROUP CHAT OBSERVATION DECK</span><span class="foot-privacy">完全离线的自包含报告 · 所有消息、路由、账本与事件均来自本次自动验收实录</span></footer>
</div>
<script type="application/json" id="observation-data">${safeJson}</script>
<script>${client}</script>
</body>
</html>
`;
}

function deckClient() {
  'use strict';
  const data = JSON.parse(document.getElementById('observation-data').textContent);
  const byId = (id) => document.getElementById(id);
  const actorMap = new Map(data.actors.map((actor) => [actor.id, actor]));
  const rounds = data.rounds;
  const configs = new Map((data.configurations || []).map((cfg) => [cfg.id, cfg]));
  const state = { cursor: rounds.length, filter: 'all', tab: 'routes', justAdded: null };

  function make(tag, props, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props || {})) {
      if (value === null || value === undefined || value === false) continue;
      if (key === 'class') node.className = value;
      else if (key === 'text') node.textContent = value;
      else if (key === 'dataset') Object.assign(node.dataset, value);
      else if (key === 'htmlStatic') node.innerHTML = value;
      else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2), value);
      else node.setAttribute(key, value === true ? '' : String(value));
    }
    for (const child of children.flat(Infinity)) {
      if (child === null || child === undefined || child === false) continue;
      node.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
    return node;
  }

  function clock(iso) {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return '';
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  }

  function dateTime(iso) {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return '';
    const pad = (n) => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  }

  function actorName(actorId) {
    return actorMap.get(actorId)?.name || actorId;
  }

  function renderActors() {
    byId('captured-at').textContent = dateTime(data.generatedAt);
    byId('captured-at').setAttribute('datetime', data.generatedAt);
    byId('cast-count').textContent = `${data.actors.length} 张角色卡`;
    const stack = byId('group-avatars');
    for (const actor of data.actors) stack.append(make('span', { class: `mini-avatar role-${actor.colorKey}`, text: actor.glyph }));
    byId('group-subtitle').textContent = `${data.mainCard.name}的夜班群聊 · ${data.actors.length} 位角色与你的 ${rounds.length} 轮实录`;
    const cards = byId('character-cards');
    for (const actor of data.actors) {
      cards.append(make('article', { class: `character-card role-${actor.colorKey}`, dataset: { actorId: actor.id }, 'aria-label': `${actor.name}的 HTML 角色卡` },
        make('span', { class: 'card-watermark', 'aria-hidden': 'true', text: actor.glyph }),
        make('div', { class: 'card-top' },
          make('div', { class: 'card-avatar', 'aria-hidden': 'true', text: actor.glyph }),
          make('div', { class: 'card-identity' }, make('h3', { text: actor.name }), make('p', { class: 'handle', text: `${actor.handle} · ${actor.id}` })),
          make('span', { class: 'card-status', text: '已入群' })),
        make('div', { class: 'card-badges' },
          make('span', { class: 'badge config', title: actor.configName, text: actor.configKey }),
          make('span', { class: 'badge model', title: '实际账本与上游请求中观察到的模型', text: actor.model }),
          make('span', { class: 'badge tag', text: actor.roleLabel })),
        // bioHtml is authored in this fixture's static CAST_FIXTURE; live captures never pass through this path.
        make('div', { class: 'card-bio', htmlStatic: actor.bioHtml }),
        make('div', { class: 'card-foot' }, make('span', null, '发言 ', make('b', { text: String(actor.callCount) }), ' 次'), make('span', { class: 'card-bound', text: `绑定命中 ${actor.ledgerCalls}/${actor.ledgerCalls}` }))));
    }
    const note = byId('session-note');
    note.append(
      make('p', { class: 'note-kicker', text: 'SESSION · 验收样本' }),
      make('strong', { text: data.stage.title }),
      make('div', { class: 'note-chips' },
        make('span', { class: 'note-chip', text: `主卡 · ${data.mainCard.name}` }),
        make('span', { class: 'note-chip', text: `${rounds.length} 轮 · ${data.actors.length} 位角色` }),
        make('span', { class: 'note-chip good', text: `自动推进 ${data.stage.autoPlay ? '开' : '关'} · 每刻 ${data.stage.tickMinutes} 分钟` }),
        make('span', { class: 'note-chip', text: `默认路由 ${data.stage.defaultCharacterConfigKey}` })));
  }

  function renderFilters() {
    const group = byId('role-filters');
    group.replaceChildren();
    const options = [{ id: 'all', name: '全部' }, ...data.actors.map((actor) => ({ id: actor.id, name: actor.name }))];
    for (const option of options) {
      const button = make('button', { type: 'button', class: `filter-btn${state.filter === option.id ? ' active' : ''}`, dataset: { filter: option.id }, 'aria-pressed': state.filter === option.id ? 'true' : 'false', text: option.name });
      button.addEventListener('click', () => { state.filter = option.id; state.justAdded = null; renderFilters(); renderChat(); });
      group.append(button);
    }
    const count = state.filter === 'all' ? data.totals.actorMessages : (actorMap.get(state.filter)?.ledgerCalls || 0);
    byId('filter-count').textContent = `显示 ${count} 条角色消息`;
  }

  function renderRoundDivider(round, visibleCount) {
    return make('div', { class: 'round-divider' },
      make('span', { class: 'round-chip' }, make('b', { text: `第 ${round.index} 轮` }), make('i', { 'aria-hidden': 'true' }), make('em', { text: round.label })),
      make('span', { class: 'round-tick', text: `世界刻 ${round.tick} · ${visibleCount} 条角色消息` }));
  }

  function renderReply(reply, round) {
    const actor = actorMap.get(reply.actorId);
    const bubble = make('div', { class: 'bubble actor actor-bubble' },
      reply.action ? make('p', { class: 'stage-action', text: reply.action }) : null,
      reply.dialogue ? make('p', { class: 'dialogue', text: reply.dialogue }) : null);
    return make('div', { class: `msg-row actor-row role-${actor.colorKey}`, dataset: { role: actor.id, actorId: actor.id, round: String(round.index), seq: String(reply.seq) } },
      make('div', { class: 'bubble-avatar', 'aria-hidden': 'true', text: actor.glyph }),
      make('div', { class: 'msg-content' },
        make('div', { class: 'msg-meta' },
          make('span', { class: 'actor-name', text: actor.name }),
          make('span', { class: 'model-pill', title: '该角色本次真实调用的模型', text: reply.model }),
          make('span', { class: 'config-inline', title: reply.configName, text: actor.configKey }),
          make('time', { class: 'msg-time', datetime: reply.timestamp, text: clock(reply.timestamp) })),
        bubble));
  }

  function renderPlayer(round) {
    return make('div', { class: 'msg-row player-row role-player', dataset: { role: 'player', round: String(round.index), seq: String(round.player.seq) } },
      make('div', { class: 'bubble-avatar', 'aria-hidden': 'true', text: '你' }),
      make('div', { class: 'msg-content' },
        make('div', { class: 'msg-meta' }, make('span', { class: 'actor-name', text: '玩家 · 你' }), make('time', { class: 'msg-time', datetime: round.player.timestamp, text: clock(round.player.timestamp) })),
        make('div', { class: 'bubble player player-bubble', text: round.player.content })));
  }

  function renderDirectorLine(round) {
    return make('div', { class: 'director-line system-line', dataset: { role: 'system', source: round.director.source } },
      make('span', { class: 'director-seal', 'aria-hidden': 'true', text: '导' }),
      make('span', null, '本轮由导演选中：', make('b', { text: round.director.selectedNames.join('、') })),
      round.director.unselectedNames.length ? make('span', { class: 'director-rest', text: `未选中：${round.director.unselectedNames.join('、')}` }) : null);
  }

  function renderNarrator(round) {
    const narrative = round.narrative;
    return make('div', { class: 'narrator-card', dataset: { role: 'narrator', round: String(round.index), seq: String(narrative.seq) } },
      make('div', { class: 'narrator-head' },
        make('span', { class: 'narrator-badge', text: '旁白' }),
        make('span', { class: 'narrator-label', text: `续写第 ${round.index} 拍` }),
        make('span', { class: 'model-pill', title: '旁白路由实际调用的模型', text: narrative.model }),
        make('span', { class: 'config-inline', title: narrative.configName, text: narrative.configKey }),
        make('time', { class: 'msg-time', datetime: narrative.timestamp, text: clock(narrative.timestamp) })),
      make('p', { class: 'narrator-text', text: narrative.text }),
      make('div', { class: 'narrator-foot' },
        make('span', { class: 'ok', text: `已提交正典 · 记录 #${narrative.seq}` }),
        make('span', { text: `upstream chunks ${narrative.chunkCount} · ${narrative.totalTokens} tokens · ${narrative.latencyMs} ms` })));
  }

  function renderChat() {
    const feed = byId('chat-feed');
    feed.replaceChildren();
    if (state.filter === 'all') {
      feed.append(make('div', { class: 'opening-note' },
        make('span', { class: 'opening-mark', 'aria-hidden': 'true', text: '夜' }),
        make('div', { class: 'opening-copy' }, make('span', { class: 'opening-label', text: `主卡开场 · ${data.mainCard.name} · 记录 #${data.opening.seq}` }), make('p', { text: data.opening.text }))));
    } else {
      const actor = actorMap.get(state.filter);
      feed.append(make('div', { class: 'filter-note' }, '仅查看 ', make('b', { text: actor.name }), ' 的角色消息 · ', `共 ${actor.ledgerCalls} 条，来自第 ${actor.spokenRounds.join('、')} 轮`));
    }
    rounds.forEach((round, index) => {
      if (index >= state.cursor) return;
      if (state.filter !== 'all') {
        const replies = round.replies.filter((reply) => reply.actorId === state.filter);
        if (!replies.length) return;
        const block = make('section', { class: `round-block${state.justAdded === round.index ? ' just-added' : ''}`, dataset: { round: String(round.index) }, 'aria-label': `第 ${round.index} 轮 ${round.label}` }, renderRoundDivider(round, replies.length), replies.map((reply) => renderReply(reply, round)));
        feed.append(block);
        return;
      }
      const block = make('section', { class: `round-block${state.justAdded === round.index ? ' just-added' : ''}`, dataset: { round: String(round.index) }, 'aria-label': `第 ${round.index} 轮 ${round.label}` },
        renderRoundDivider(round, round.replies.length), renderPlayer(round), renderDirectorLine(round), round.replies.map((reply) => renderReply(reply, round)), renderNarrator(round));
      feed.append(block);
    });
  }

  function renderComposer() {
    const atEnd = state.cursor >= rounds.length;
    const canned = byId('canned-text');
    const label = byId('replay-label');
    const status = byId('replay-status');
    if (atEnd) {
      canned.textContent = '回放已到末尾。点击「从头重播」，可以逐轮重看这场真实群聊。';
      canned.classList.add('is-placeholder');
      label.textContent = '从头重播';
      byId('replay-next').setAttribute('aria-label', '从头重播已采集的群聊');
      status.textContent = `已离线回放全部 ${rounds.length} 轮 · ${data.totals.actorMessages} 条角色发言 · 不调用模型`;
    } else {
      const next = rounds[state.cursor];
      canned.textContent = next.player.content;
      canned.classList.remove('is-placeholder');
      label.textContent = '发送下一条测试消息';
      byId('replay-next').setAttribute('aria-label', `发送预录的第 ${next.index} 轮玩家消息`);
      status.textContent = `已回放 ${state.cursor}/${rounds.length} 轮 · 下一条是第 ${next.index} 轮「${next.label}」的预录测试消息`;
    }
    byId('replay-next').onclick = () => {
      if (state.cursor >= rounds.length) state.cursor = 1;
      else state.cursor += 1;
      state.justAdded = state.cursor;
      renderChat();
      renderComposer();
    };
  }

  function renderStats() {
    const strip = byId('stat-strip');
    strip.replaceChildren();
    const stats = [
      { value: String(data.totals.rounds), label: '测试轮次' },
      { value: String(data.totals.actorMessages), label: '角色发言' },
      { value: String(data.totals.calls), label: '模型调用' },
      { value: '100%', label: '路由命中', hit: true },
    ];
    for (const item of stats) strip.append(make('div', { class: `stat${item.hit ? ' hit' : ''}` }, make('b', { text: item.value }), make('span', { text: item.label })));
  }

  function caption(title, detail) {
    return make('div', { class: 'panel-caption' }, make('span', { text: title }), detail ? make('small', { text: detail }) : null);
  }

  function renderRoutes(panel) {
    const routing = data.routing;
    panel.append(make('div', { class: 'tab-intro' },
      make('span', { class: 'seal', 'aria-hidden': 'true', text: '✓' }),
      make('div', null, make('strong', { text: `${routing.matchedCalls}/${routing.checkedCalls} 次真实调用命中各自绑定` }), make('small', { text: `${routing.characterMessages} 条角色消息逐条核对：后端账本的 configId/model 与 mock 上游实收的 payload.model 一致。` }))));
    panel.append(caption('角色决策 · 独立模型路由', `${routing.actorRoutes.reduce((sum, route) => sum + route.ledgerCalls, 0)} 次真实调用`));
    const actorList = make('div', { class: 'route-list' });
    for (const route of routing.actorRoutes) {
      actorList.append(make('div', { class: `route-row actor-route role-${route.colorKey}`, dataset: { actorId: route.actorId, matched: String(route.matched) } },
        make('span', { class: 'route-avatar', 'aria-hidden': 'true', text: route.glyph }),
        make('div', { class: 'route-info' }, make('strong', { text: route.name }), make('small', { text: route.roleLabel })),
        make('div', { class: 'route-target' }, make('span', { class: 'route-config', title: route.configName, text: route.configKey }), make('span', { class: 'route-arrow', 'aria-hidden': 'true', text: '→' }), make('span', { class: 'route-model', title: '上游实际收到的 payload.model', text: route.model })),
        make('span', { class: 'route-score', title: `账本 ${route.ledgerCalls} 次，上游实收 ${route.upstreamRequests} 次`, text: `${route.ledgerCalls}/${route.ledgerCalls}` })));
    }
    panel.append(actorList, make('p', { class: 'route-note', text: '命中标准：该角色的每次账本调用都是绑定模型，且上游请求中 payload.model 从未出现其它模型。' }));
    panel.append(caption('导演与旁白 · 共用默认路由', `${routing.sharedRoutes.reduce((sum, route) => sum + route.ledgerCalls, 0)} 次真实调用`));
    const sharedList = make('div', { class: 'route-list' });
    for (const route of routing.sharedRoutes) {
      sharedList.append(make('div', { class: `route-row role-${route.role}`, dataset: { routeRole: route.role, matched: String(route.matched) } },
        make('span', { class: 'route-avatar', 'aria-hidden': 'true', text: route.glyph }),
        make('div', { class: 'route-info' }, make('strong', { text: route.name }), make('small', { text: route.roleLabel })),
        make('div', { class: 'route-target' }, make('span', { class: 'route-config', title: route.configName, text: route.configKey }), make('span', { class: 'route-arrow', 'aria-hidden': 'true', text: '→' }), make('span', { class: 'route-model', title: '上游实际收到的 payload.model', text: route.model })),
        make('span', { class: 'route-score', title: `账本 ${route.ledgerCalls} 次，上游实收 ${route.upstreamRequests} 次`, text: `${route.ledgerCalls}/${route.ledgerCalls}` })));
    }
    panel.append(sharedList, make('p', { class: 'route-note', text: '导演模型每轮选角一次；旁白模型只把已结算事实写成故事卡正文。两者都由 cfgA 提供 mock-lin。' }));
    panel.append(caption('逐轮选角 · 只调用被选中者', '导演模型决定 · 非轮值兜底'));
    const castList = make('div', { class: 'cast-list' });
    for (const round of rounds) {
      const chips = make('div', { class: 'cast-chips' });
      for (const actor of data.actors) {
        const selected = round.director.selected.includes(actor.id);
        chips.append(make('span', { class: `cast-chip ${selected ? 'selected' : 'skipped'} role-${actor.colorKey}`, dataset: { castActor: actor.id, castState: selected ? 'selected' : 'skipped' }, text: `${actor.name} · ${selected ? '调用' : '未调用'}` }));
      }
      castList.append(make('div', { class: 'cast-round', dataset: { round: String(round.index) } },
        make('div', { class: 'cast-round-head' }, make('span', { class: 'cast-index', text: String(round.index).padStart(2, '0') }), make('strong', { text: `第 ${round.index} 轮 · ${round.label}` }), make('span', { class: 'cast-howmany', text: `${round.director.selected.length} 人入选 / ${round.replies.length} 次角色调用` })), chips));
    }
    panel.append(castList);
  }

  function callDisplay(call) {
    if (call.role === 'character') {
      const actor = actorMap.get(call.actorId);
      return { kind: '角色', who: actor?.name || call.actorId, meta: `${call.configKey || '配置'} · actor ${call.actorId}`, color: actor?.colorKey || 'lin' };
    }
    if (call.role === 'director') return { kind: '导演', who: '导演模型', meta: `${call.configKey || '配置'} · 本轮选角`, color: 'director' };
    if (call.role === 'narrator') return { kind: '旁白', who: '旁白模型', meta: `${call.configKey || '配置'} · 故事卡续写`, color: 'narrator' };
    return { kind: call.role, who: call.actorId, meta: call.configKey || '配置', color: 'director' };
  }

  function renderCalls(panel) {
    const totals = data.totals;
    panel.append(make('div', { class: 'ledger-total' },
      make('span', null, '真实账本 ', make('b', { text: `${totals.calls} 次` }), '调用全部 ', make('b', { text: 'status=ok' }), ' · attempt=1'), make('span', { class: 'dot', 'aria-hidden': 'true' }), make('span', null, '合计 ', make('b', { text: `${totals.totalTokens} tokens` }), `（${totals.promptTokens} prompt + ${totals.completionTokens} completion）`)));
    for (const round of rounds) {
      const group = make('div', { class: 'calls-round', dataset: { round: String(round.index) } });
      const roundTokens = round.calls.reduce((sum, call) => sum + call.totalTokens, 0);
      group.append(make('div', { class: 'calls-round-head' }, make('span', { class: 'round-no', text: String(round.index).padStart(2, '0') }), make('strong', { text: `第 ${round.index} 轮 · ${round.label}` }), make('small', { text: `${round.calls.length} 次 · ${roundTokens} tokens` })));
      const list = make('div', { class: 'call-list' });
      for (const call of round.calls) {
        const display = callDisplay(call);
        list.append(make('div', { class: `call-row role-${display.color}`, dataset: { role: call.role, actorId: call.actorId, model: call.model, status: call.status, callId: call.id } },
          make('span', { class: 'call-kind', text: display.kind }),
          make('div', { class: 'call-who' }, make('strong', { text: display.who }), make('small', { title: display.meta, text: display.meta })),
          make('span', { class: 'call-model', title: '后端账本记录的 model', text: call.model }),
          make('div', { class: 'call-metrics' }, make('strong', { text: `${call.totalTokens} tokens` }), make('small', { text: `${call.latencyMs} ms` }))));
      }
      group.append(list);
      panel.append(group);
    }
  }

  function renderEvents(panel) {
    panel.append(make('div', { class: 'tab-intro' },
      make('span', { class: 'seal', 'aria-hidden': 'true', text: '≡' }),
      make('div', null, make('strong', { text: `规范事件共 ${data.timeline.length} 条 · 按 seq 顺序展示` }), make('small', { text: '来自真实后端 stage_events。角色行动保留原动作与对白；旁白正文来自 narrative.committed。' }))));
    const scroll = make('div', { class: 'events-scroll' });
    const list = make('div', { class: 'event-list' });
    for (const event of data.timeline) {
      const color = event.type === 'character.acted' ? actorMap.get(event.actorId)?.colorKey || 'lin' : '';
      list.append(make('div', { class: `event-row${color ? ` role-${color}` : ''}`, dataset: { type: event.type, seq: String(event.seq), actorId: event.actorId } },
        make('span', { class: 'event-dot', 'aria-hidden': 'true' }),
        make('div', { class: 'event-body' },
          make('div', { class: 'event-head' }, make('span', { class: 'event-label', text: event.label }), make('span', { class: 'event-seq', text: `#${event.seq}` }), make('span', { class: 'event-actor', text: event.actorName }), make('time', { class: 'event-time', datetime: event.timestamp, text: clock(event.timestamp) })),
          make('p', { class: 'event-text', text: event.summary }))));
    }
    scroll.append(list);
    panel.append(scroll);
  }

  function renderInspector() {
    document.querySelectorAll('.inspector-tab').forEach((button) => {
      const active = button.dataset.tab === state.tab;
      button.setAttribute('aria-selected', active ? 'true' : 'false');
      button.tabIndex = active ? 0 : -1;
      const count = state.tab === button.dataset.tab ? null : null;
      const old = button.querySelector('.tab-count');
      if (!old) {
        const n = button.dataset.tab === 'calls' ? data.totals.calls : button.dataset.tab === 'events' ? data.timeline.length : null;
        if (n !== null) button.append(make('span', { class: 'tab-count', text: String(n) }));
      }
    });
    const panel = byId('inspector-panel');
    panel.replaceChildren();
    panel.dataset.tab = state.tab;
    panel.setAttribute('aria-label', state.tab === 'routes' ? '模型路由核对' : state.tab === 'calls' ? '真实模型调用账本' : '规范事件流水');
    if (state.tab === 'routes') renderRoutes(panel);
    else if (state.tab === 'calls') renderCalls(panel);
    else renderEvents(panel);
  }

  renderActors();
  renderStats();
  renderFilters();
  renderChat();
  renderInspector();
  renderComposer();
  document.querySelectorAll('.inspector-tab').forEach((button) => {
    button.addEventListener('click', () => { state.tab = button.dataset.tab; renderInspector(); });
    button.addEventListener('keydown', (event) => {
      if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
      event.preventDefault();
      const tabs = [...document.querySelectorAll('.inspector-tab')];
      const next = tabs[(tabs.indexOf(button) + (event.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
      state.tab = next.dataset.tab;
      renderInspector();
      next.focus();
    });
  });
  document.documentElement.dataset.deckReady = 'true';
}

trace.startedAt = Date.now();
await run();
