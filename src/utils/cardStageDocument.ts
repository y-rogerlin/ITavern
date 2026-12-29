/** Protocol 1 read-only Card Stage documents. The frame runtime is fixed host code; snapshots travel only over postMessage. */

export interface CardStageLease {
  id: string;
  kind: string;
  characterId: string;
  sessionId: string;
  epoch: number;
  issuedAt: string;
  expiresAt: string;
  maxActions: number;
}

export interface CardStageLeaseGrant {
  protocolVersion: string;
  kind: string;
  lease: CardStageLease;
  leaseToken: string;
}

export interface CardStageSnapshot {
  protocolVersion: string;
  kind: string;
  readOnly: true;
  lease: CardStageLease;
  character: Record<string, unknown>;
  persona: Record<string, unknown>;
  chat: Record<string, unknown>;
  variables: Record<string, unknown>;
  lorebook: Record<string, unknown>;
}

export interface CardStageMetrics {
  rendered: boolean;
  runtime: string;
  originOpaque: boolean;
  parentDocumentBlocked: boolean;
  localStorageBlocked: boolean;
  sessionStorageBlocked: boolean;
  cookieVisible: boolean;
  cardScriptsExecuted: number;
  messageCount: number;
  variableCount: number;
  lorebookBooks: number;
  lorebookEntries: number;
}

export interface CardStageRenderedAck {
  type: 'itavern-stage-rendered';
  nonce: string;
  readOnly: boolean;
  metrics: CardStageMetrics;
}

export interface CardStageNetworkProbe {
  probe: 'fetch';
  blocked: boolean;
  directive: string;
}

export const CARD_STAGE_LEASE_HEADER = 'X-Card-Stage-Lease';
export const CARD_STAGE_PROTOCOL_VERSION = '1';
export const CARD_STAGE_NONCE_PATTERN = /^[0-9a-f]{64}$/;
export const CARD_STAGE_PROBE_URL = 'https://example.invalid/itavern-stage-probe';

/** 256 bits of parent entropy for the ready/snapshot/rendered handshake. Not a credential. */
export function generateCardStageNonce(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let hex = '';
  for (const byte of bytes) hex += byte.toString(16).padStart(2, '0');
  return hex;
}

/**
 * The srcdoc is a single fixed host document; only the nonce is interpolated.
 * Snapshot data never enters this string. CSP denies every network/destructive sink,
 * and the runtime writes untrusted values exclusively through textContent.
 */
export function buildCardStageSrcdoc(nonce: string): string {
  if (!CARD_STAGE_NONCE_PATTERN.test(nonce)) throw new Error('invalid card stage nonce');
  return STAGE_DOCUMENT_TEMPLATE.replace('__ITAVERN_STAGE_NONCE__', nonce);
}

const STAGE_DOCUMENT_TEMPLATE = `<!doctype html>
<html lang="zh-CN" data-stage-nonce="__ITAVERN_STAGE_NONCE__">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; media-src 'none'; font-src 'none'; object-src 'none'; frame-src 'none'; worker-src 'none'; form-action 'none'; base-uri 'none'">
<meta name="referrer" content="no-referrer">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>只读舞台</title>
<style>
:root { color-scheme: dark; --bg:#14161a; --panel:#1c1f24; --line:#30343c; --text:#e9e4dc; --muted:#9aa1aa; --accent:#e7a56b; --ok:#8bc59a; }
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; background: var(--bg); color: var(--text); font-family: "Segoe UI", "Microsoft YaHei UI", "Microsoft YaHei", sans-serif; font-size: 14px; line-height: 1.6; }
body { padding: 18px; }
.stage { max-width: 980px; margin: 0 auto; display: flex; flex-direction: column; gap: 14px; }
.stage-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; flex-wrap: wrap; padding-bottom: 12px; border-bottom: 1px solid var(--line); }
.eyebrow { margin: 0 0 2px; color: var(--accent); font-size: 11px; letter-spacing: .09em; text-transform: uppercase; }
h1 { margin: 0; font-size: 22px; line-height: 1.3; font-weight: 650; overflow-wrap: anywhere; }
.meta { margin: 4px 0 0; color: var(--muted); font-size: 12px; overflow-wrap: anywhere; }
.badge { flex: none; display: inline-block; padding: 3px 9px; border: 1px solid #5b6e55; border-radius: 999px; color: var(--ok); font-size: 11px; line-height: 1.6; white-space: nowrap; }
.status { margin: 0; color: var(--muted); font-size: 12px; }
.panel { background: var(--panel); border: 1px solid var(--line); border-radius: 9px; padding: 12px 14px; min-width: 0; }
h2 { margin: 0 0 8px; font-size: 12px; font-weight: 600; color: var(--muted); letter-spacing: .03em; }
.count { margin-left: 4px; color: var(--muted); font-weight: 400; }
.messages { display: flex; flex-direction: column; gap: 10px; }
.message { padding: 9px 11px; border: 1px solid var(--line); border-radius: 7px; background: #181a1f; min-width: 0; }
.message-head { display: flex; align-items: center; gap: 7px; margin-bottom: 4px; color: var(--muted); font-size: 11px; }
.role { color: var(--accent); font-weight: 600; }
.index { font-family: Consolas, "Cascadia Mono", ui-monospace, monospace; font-size: 10px; }
.content { white-space: pre-wrap; overflow-wrap: anywhere; word-break: break-word; color: var(--text); }
.attachments { margin: 6px 0 0; padding: 0; list-style: none; color: var(--muted); font-size: 11px; }
.empty { margin: 0; color: var(--muted); font-size: 12px; }
.columns { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 12px; }
.vars { margin: 0; display: flex; flex-direction: column; gap: 6px; }
.var { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
.var dt { color: var(--muted); font-size: 11px; overflow-wrap: anywhere; }
.var dd { margin: 0; font-family: Consolas, "Cascadia Mono", ui-monospace, monospace; font-size: 11px; white-space: pre-wrap; overflow-wrap: anywhere; }
.books { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 4px; font-size: 12px; overflow-wrap: anywhere; }
.books .sub { color: var(--muted); font-size: 11px; }
footer { color: var(--muted); font-size: 11px; line-height: 1.65; overflow-wrap: anywhere; }
[hidden] { display: none !important; }
</style>
</head>
<body>
<main class="stage" id="stage" data-stage-phase="boot">
  <header class="stage-head">
    <div>
      <p class="eyebrow">ITavern · Card Stage</p>
      <h1 id="stage-name">只读舞台</h1>
      <p class="meta" id="stage-meta"></p>
    </div>
    <span class="badge" id="stage-badge">只读舞台原型 · 脚本未执行</span>
  </header>
  <p class="status" id="stage-status" role="status" aria-live="polite">正在等待宿主快照…</p>
  <div id="stage-content" hidden>
    <section class="panel" aria-labelledby="stage-messages-heading">
      <h2 id="stage-messages-heading">对话记录<span class="count" id="stage-message-count"></span></h2>
      <div class="messages" id="stage-messages"></div>
    </section>
    <div class="columns">
      <section class="panel" aria-labelledby="stage-vars-heading">
        <h2 id="stage-vars-heading">只读变量 · 仅聊天作用域</h2>
        <div id="stage-variables"></div>
      </section>
      <section class="panel" aria-labelledby="stage-lore-heading">
        <h2 id="stage-lore-heading">关联世界书 · 只读</h2>
        <div id="stage-lorebook"></div>
      </section>
    </div>
  </div>
  <footer>固定只读渲染器：快照只通过 postMessage 传入并以纯文本显示；不加载或执行任何卡片脚本，不发起网络请求，不读写宿主存储。</footer>
</main>
<script>
(function () {
  'use strict';
  var expectedNonce = document.documentElement.getAttribute('data-stage-nonce') || '';
  if (!/^[0-9a-f]{64}$/.test(expectedNonce)) return;
  var rendered = false;
  var networkReported = false;
  var networkFallback = null;

  function post(message) { window.parent.postMessage(message, '*'); }
  function byId(id) { return document.getElementById(id); }
  function isRecord(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
  function asText(value) { return value === null || value === undefined ? '' : String(value); }
  function el(tag, className, content) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (content !== undefined) node.textContent = asText(content);
    return node;
  }
  function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }
  function count(value) { return typeof value === 'number' && isFinite(value) && value >= 0 ? Math.floor(value) : 0; }
  function roleLabel(role) {
    if (role === 'user') return '用户';
    if (role === 'assistant') return '角色';
    if (role === 'system') return '系统';
    return asText(role) || '消息';
  }
  function tryBlocked(operation) {
    try { operation(); return false; } catch (error) { return true; }
  }

  function render(snapshot) {
    var character = isRecord(snapshot.character) ? snapshot.character : {};
    var persona = isRecord(snapshot.persona) ? snapshot.persona : {};
    var chat = isRecord(snapshot.chat) ? snapshot.chat : {};
    var variablesRoot = isRecord(snapshot.variables) ? snapshot.variables : {};
    var variables = isRecord(variablesRoot.chat) ? variablesRoot.chat : {};
    var lorebook = isRecord(snapshot.lorebook) ? snapshot.lorebook : {};
    var messages = Array.isArray(chat.messages) ? chat.messages : [];
    var books = Array.isArray(lorebook.books) ? lorebook.books : [];
    var variableKeys = Object.keys(variables);
    var lorebookEntries = 0;

    var name = asText(character.name).trim() || '未命名角色';
    var nickname = asText(character.nickname).trim();
    byId('stage-name').textContent = name;
    var metaParts = ['角色卡：' + name + (nickname ? '（' + nickname + '）' : ''), '协议 v' + (asText(snapshot.protocolVersion) || '?'), '只读快照'];
    if (chat.title) metaParts.push('会话：' + asText(chat.title));
    if (persona.name) metaParts.push('用户设定：' + asText(persona.name));
    byId('stage-meta').textContent = metaParts.join(' · ');

    var messagesNode = byId('stage-messages');
    clear(messagesNode);
    for (var i = 0; i < messages.length; i += 1) {
      var message = isRecord(messages[i]) ? messages[i] : {};
      var article = el('article', 'message');
      article.setAttribute('data-role', asText(message.role));
      var head = el('header', 'message-head');
      head.appendChild(el('span', 'role', roleLabel(message.role)));
      if (typeof message.index === 'number' && isFinite(message.index)) head.appendChild(el('span', 'index', '#' + message.index));
      article.appendChild(head);
      article.appendChild(el('div', 'content', asText(message.content)));
      var attachments = Array.isArray(message.attachments) ? message.attachments : [];
      if (attachments.length) {
        var list = el('ul', 'attachments');
        for (var a = 0; a < attachments.length; a += 1) {
          var attachment = isRecord(attachments[a]) ? attachments[a] : {};
          list.appendChild(el('li', '', '附件：' + (asText(attachment.name) || '未命名') + (attachment.kind ? ' · ' + asText(attachment.kind) : '')));
        }
        article.appendChild(list);
      }
      messagesNode.appendChild(article);
    }
    if (!messages.length) messagesNode.appendChild(el('p', 'empty', '此会话暂时没有可显示的消息。'));
    byId('stage-message-count').textContent = ' · ' + messages.length + ' 条';

    var variablesNode = byId('stage-variables');
    clear(variablesNode);
    if (!variableKeys.length) variablesNode.appendChild(el('p', 'empty', '此会话没有聊天变量。'));
    else {
      var dl = el('dl', 'vars');
      for (var k = 0; k < variableKeys.length; k += 1) {
        var key = variableKeys[k];
        var row = el('div', 'var');
        row.appendChild(el('dt', '', key));
        var serialized;
        try { serialized = JSON.stringify(variables[key]); } catch (error) { serialized = '[无法显示]'; }
        if (serialized === undefined) serialized = asText(variables[key]);
        row.appendChild(el('dd', '', serialized));
        dl.appendChild(row);
      }
      variablesNode.appendChild(dl);
    }

    var loreNode = byId('stage-lorebook');
    clear(loreNode);
    var totalReturned = count(lorebook.returnedEntries);
    loreNode.appendChild(el('p', 'empty', '本次投影 ' + totalReturned + ' / ' + count(lorebook.totalEntries) + ' 条目 · ' + books.length + ' 本关联书' + (lorebook.truncated === true ? ' · 已截断' : '')));
    if (books.length) {
      var ul = el('ul', 'books');
      for (var b = 0; b < books.length; b += 1) {
        var book = isRecord(books[b]) ? books[b] : {};
        var entries = Array.isArray(book.entries) ? book.entries : [];
        lorebookEntries += entries.length;
        var li = el('li', '', asText(book.name) || '未命名世界书');
        li.appendChild(el('span', 'sub', ' · ' + entries.length + ' 条目'));
        ul.appendChild(li);
      }
      loreNode.appendChild(ul);
    }

    var openMenu = tryBlocked(function () { void window.parent.document.documentElement; });
    var localStorageBlocked = tryBlocked(function () { void window.localStorage.length; });
    var sessionStorageBlocked = tryBlocked(function () { void window.sessionStorage.length; });
    var cookieVisible = false;
    try { cookieVisible = typeof document.cookie === 'string' && document.cookie.length > 0; } catch (error) { cookieVisible = false; }
    var originOpaque = false;
    try { originOpaque = window.origin === 'null' || window.location.origin === 'null'; } catch (error) { originOpaque = true; }

    byId('stage-status').textContent = '只读快照已渲染 · ' + messages.length + ' 条消息 · 纯文本显示';
    byId('stage-content').hidden = false;
    var stage = byId('stage');
    stage.setAttribute('data-stage-phase', 'rendered');
    stage.setAttribute('data-messages', String(messages.length));

    post({
      type: 'itavern-stage-rendered',
      protocolVersion: '1',
      nonce: expectedNonce,
      readOnly: snapshot.readOnly === true,
      metrics: {
        rendered: true,
        runtime: 'host-inert-renderer',
        originOpaque: originOpaque,
        parentDocumentBlocked: openMenu,
        localStorageBlocked: localStorageBlocked,
        sessionStorageBlocked: sessionStorageBlocked,
        cookieVisible: cookieVisible,
        cardScriptsExecuted: 0,
        messageCount: messages.length,
        variableCount: variableKeys.length,
        lorebookBooks: books.length,
        lorebookEntries: lorebookEntries
      }
    });
    window.setTimeout(runNetworkProbe, 0);
  }

  function reportNetwork(probe) {
    if (networkReported) return;
    networkReported = true;
    if (networkFallback !== null) { window.clearTimeout(networkFallback); networkFallback = null; }
    post({ type: 'itavern-stage-probe', protocolVersion: '1', nonce: expectedNonce, probe: 'fetch', blocked: probe.blocked === true, directive: asText(probe.directive) });
  }
  document.addEventListener('securitypolicyviolation', function (event) {
    var directive = asText(event.effectiveDirective || event.violatedDirective);
    if (directive.indexOf('connect-src') === 0 && !networkReported) reportNetwork({ blocked: true, directive: directive });
  });
  function runNetworkProbe() {
    if (networkReported) return;
    try {
      var request = window.fetch('https://example.invalid/itavern-stage-probe', { mode: 'no-cors', cache: 'no-store' });
      if (request && typeof request.then === 'function') {
        request.then(function () { reportNetwork({ blocked: false, directive: 'none' }); }, function () {
          if (!networkReported && networkFallback === null) {
            networkFallback = window.setTimeout(function () { reportNetwork({ blocked: false, directive: 'no-csp-event' }); }, 400);
          }
        });
      }
    } catch (error) { reportNetwork({ blocked: false, directive: 'fetch-threw-without-csp-event' }); }
  }

  window.addEventListener('message', function (event) {
    if (event.source !== window.parent) return;
    var data = event.data;
    if (!isRecord(data) || data.type !== 'itavern-stage-snapshot' || rendered) return;
    if (data.nonce !== expectedNonce) return;
    var snapshot = data.snapshot;
    if (!isRecord(snapshot) || snapshot.readOnly !== true) return;
    rendered = true;
    try { render(snapshot); } catch (error) {
      rendered = false;
      byId('stage-status').textContent = '快照无法显示：' + (error && error.message ? String(error.message) : '未知错误');
    }
  });

  post({ type: 'itavern-stage-ready', protocolVersion: '1', nonce: expectedNonce });
})();
</script>
</body>
</html>`;
