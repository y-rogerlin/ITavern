#!/usr/bin/env node
/** Synthetic browser tests for src/utils/safeCardHtml.ts. Run: node tools/safe-card-html-test.mjs */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EDGE = [
  process.env.BROWSER_PATH,
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
].filter(Boolean).find((candidate) => fs.existsSync(candidate));

const TINY_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

function transpile(source, filename) {
  const result = ts.transpileModule(source, {
    fileName: filename,
    reportDiagnostics: true,
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ES2022,
      useDefineForClassFields: true,
    },
  });
  const errors = (result.diagnostics ?? []).filter((diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error);
  if (errors.length) throw new Error(`${filename}: ${errors.map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')).join('; ')}`);
  return result.outputText;
}

const cssModule = transpile(fs.readFileSync(path.join(ROOT, 'src/utils/safeCardCss.ts'), 'utf8'), 'safeCardCss.ts');
let htmlModule = transpile(fs.readFileSync(path.join(ROOT, 'src/utils/safeCardHtml.ts'), 'utf8'), 'safeCardHtml.ts');
htmlModule = htmlModule.replace(/(from\s+['"])\.\/safeCardCss(['"])/, '$1./safeCardCss.mjs$2');
assert.equal(htmlModule.includes('./safeCardCss.mjs'), true, 'transpiled HTML module must point at the served CSS module');

const harness = [
  '<!doctype html><html><head><meta charset="utf-8"><title>Safe card HTML synthetic fixture</title>',
  '<link rel="icon" href="data:,">',
  '<style>',
  'body { margin: 24px; font-family: Georgia, serif; color: rgb(17, 24, 39); background: rgb(248, 250, 252); }',
  '#outside-probe { color: rgb(11, 22, 33); background-color: rgb(240, 241, 242); border: 1px solid rgb(9, 80, 90); padding: 8px; }',
  'body .shared-name { color: rgb(100, 50, 25); font-weight: 700; }',
  '</style></head><body>',
  '<h1>Safe card HTML synthetic fixture</h1>',
  '<p id="outside-probe">Host content</p>',
  '<p id="host-shared" class="shared-name">Host shared class</p>',
  '<div id="stage"></div>',
  '<script type="module">',
  "import { sanitizeCardDocument, createCardFrame } from './safeCardHtml.mjs';",
  'window.SafeCard = Object.freeze({ sanitizeCardDocument, createCardFrame });',
  'window.__safeCardReady = true;',
  '</script></body></html>',
].join('\n');

if (!EDGE) {
  console.error('No Edge/Chromium executable found. Set BROWSER_PATH.');
  process.exit(2);
}

const results = [];
const pageErrors = [];
const consoleErrors = [];
const outboundRequests = [];
const trackerRequests = [];
let browser = null;
let baseUrl = '';
let server = null;
let trackerServer = null;

function send(res, status, type, body) {
  res.writeHead(status, {
    'Content-Type': type,
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function listen(instance) {
  await new Promise((resolve, reject) => {
    instance.once('error', reject);
    instance.listen(0, '127.0.0.1', resolve);
  });
  return instance.address().port;
}

async function step(name, fn) {
  const started = Date.now();
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  ok - ${name} (${Date.now() - started}ms)`);
  } catch (error) {
    results.push({ name, ok: false });
    console.log(`  not ok - ${name} (${Date.now() - started}ms)`);
    console.log(String(error?.stack || error).split('\n').slice(0, 12).map((line) => `    ${line}`).join('\n'));
  }
}

async function mountFrame(html, id, options = {}) {
  return page.evaluate(({ html, id, options }) => {
    const host = window.SafeCard.createCardFrame(html, options);
    host.id = id;
    document.querySelector('#stage').appendChild(host);
    return { id: host.id, open: host.shadowRoot !== null };
  }, { html, id, options });
}

let page;
try {
  trackerServer = http.createServer((req, res) => {
    trackerRequests.push(`${req.method} ${req.url}`);
    send(res, 200, 'image/png', Buffer.from(TINY_PNG.split(',')[1], 'base64'));
  });
  const trackerUrl = `http://127.0.0.1:${await listen(trackerServer)}`;
  trackerServer.unref?.();

  server = http.createServer((req, res) => {
    let pathname = '/';
    try { pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname; } catch { pathname = ''; }
    if (pathname === '/' || pathname === '/harness.html') send(res, 200, 'text/html; charset=utf-8', harness);
    else if (pathname === '/safeCardHtml.mjs') send(res, 200, 'text/javascript; charset=utf-8', htmlModule);
    else if (pathname === '/safeCardCss.mjs') send(res, 200, 'text/javascript; charset=utf-8', cssModule);
    else send(res, 404, 'text/plain; charset=utf-8', 'not found');
  });
  await listen(server);
  server.unref?.();
  baseUrl = `http://127.0.0.1:${server.address().port}/`;

  browser = await chromium.launch({
    executablePath: EDGE,
    headless: true,
    args: ['--disable-gpu', '--disable-background-networking'],
  });
  const context = await browser.newContext({ viewport: { width: 1000, height: 800 }, deviceScaleFactor: 1 });
  page = await context.newPage();
  page.setDefaultTimeout(10000);
  page.on('pageerror', (error) => pageErrors.push(String(error?.stack || error)));
  page.on('console', (message) => { if (message.type() === 'error') consoleErrors.push(message.text()); });
  page.on('request', (request) => {
    const url = request.url();
    if (url.startsWith(baseUrl) || url.startsWith('data:') || url.startsWith(trackerUrl)) return;
    outboundRequests.push(url);
  });
  await page.goto(baseUrl, { waitUntil: 'load' });
  await page.waitForFunction(() => window.__safeCardReady === true);

  console.log('\nSafe card HTML/CSS sanitizer - real Edge, synthetic fixtures only');

  await step('1. API returns separated HTML/CSS and open Shadow DOM applies layout, variables, gradients, and pseudo content', async () => {
    const html = `<style>
:root { --ink: rgb(12, 89, 177); --gap: clamp(4px, 2vw, 12px); }
body { background: linear-gradient(135deg, rgb(250, 250, 240), rgb(230, 240, 250)); }
.cv-board { display: flex; gap: var(--gap); width: calc(100% - 8px); color: var(--ink); }
.cv-board > .cv-tile { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); }
.cv-tile[data-slot="alpha"] { border: 1px solid rgb(12, 89, 177); }
.cv-board::before { content: "SYNTHETIC"; display: inline-block; width: 12px; }
</style>
<section class="cv-board" data-kind="synthetic"><div class="cv-tile shared-name" data-slot="alpha"><span id="cv-value">42</span><span>units</span></div></section>`;
    const facts = await page.evaluate((html) => {
      const result = window.SafeCard.sanitizeCardDocument(html);
      const host = window.SafeCard.createCardFrame(html);
      host.id = 'frame-basic';
      document.querySelector('#stage').appendChild(host);
      const shadow = host.shadowRoot;
      const board = shadow.querySelector('.cv-board');
      const tile = shadow.querySelector('.cv-tile');
      const root = shadow.querySelector('.lts-card-root');
      const boundary = shadow.querySelector('[data-lts-card-boundary]');
      const outside = document.querySelector('#outside-probe');
      return {
        html: result.html, css: result.css, warnings: result.warnings,
        open: Boolean(shadow), shadowStyleCount: shadow.querySelectorAll('style').length,
        boardDisplay: getComputedStyle(board).display, boardColor: getComputedStyle(board).color,
        tileDisplay: getComputedStyle(tile).display, tileCols: getComputedStyle(tile).gridTemplateColumns,
        boardWidth: board.getBoundingClientRect().width, hostWidth: host.getBoundingClientRect().width,
        wrapperBg: getComputedStyle(root).backgroundImage, beforeContent: getComputedStyle(board, '::before').content,
        insideSharedColor: getComputedStyle(shadow.querySelector('.shared-name')).color,
        outsideColor: getComputedStyle(outside).color, outsideBg: getComputedStyle(outside).backgroundColor,
        hostSharedColor: getComputedStyle(document.querySelector('#host-shared')).color,
        docBg: getComputedStyle(document.body).backgroundColor,
        boundaryPosition: getComputedStyle(boundary).position, boundaryContain: getComputedStyle(boundary).contain,
        boundaryOverflow: getComputedStyle(boundary).overflow, boundaryTransform: getComputedStyle(boundary).transform,
      };
    }, html);
    assert.deepEqual(facts.warnings, []);
    assert.match(facts.html, /^<section class="cv-board"/);
    assert.equal(/<style/i.test(facts.html), false);
    assert.match(facts.css, /\.cv-board \{/);
    assert.match(facts.css, /:where\(\.lts-card-root\)/);
    assert.equal(facts.open, true);
    assert.ok(facts.shadowStyleCount >= 2);
    assert.equal(facts.boardDisplay, 'flex');
    assert.equal(facts.boardColor, 'rgb(12, 89, 177)');
    assert.equal(facts.tileDisplay, 'grid');
    assert.equal(facts.tileCols.split(' ').length, 2);
    assert.ok(Math.abs((facts.hostWidth - facts.boardWidth) - 8) < 1.5, `calc width expected hostWidth-8, got board=${facts.boardWidth} host=${facts.hostWidth}`);
    assert.match(facts.wrapperBg, /linear-gradient/);
    assert.match(facts.beforeContent, /SYNTHETIC/);
    assert.equal(facts.insideSharedColor, 'rgb(12, 89, 177)');
    assert.equal(facts.outsideColor, 'rgb(11, 22, 33)');
    assert.equal(facts.outsideBg, 'rgb(240, 241, 242)');
    assert.equal(facts.hostSharedColor, 'rgb(100, 50, 25)');
    assert.equal(facts.docBg, 'rgb(248, 250, 252)');
    assert.equal(facts.boundaryPosition, 'relative');
    assert.match(facts.boundaryContain, /layout/);
    assert.match(facts.boundaryContain, /paint/);
    assert.equal(facts.boundaryOverflow, 'clip');
    assert.equal(facts.boundaryTransform, 'none');
  });

  await step('2. Keyframes, :hover, pseudo-elements, and @media work without leaking animations to the host', async () => {
    await page.evaluate(() => {
      const hostStyle = document.createElement('style');
      hostStyle.textContent = '@keyframes cv-pulse { from { opacity: 0.9; } to { opacity: 0.9; } } #host-animated { width: 12px; height: 12px; background: rgb(100, 100, 100); animation: cv-pulse 3s linear infinite; }';
      document.head.appendChild(hostStyle);
      const animated = document.createElement('div');
      animated.id = 'host-animated';
      document.body.appendChild(animated);
    });
    const html = `<style>
@keyframes cv-pulse { from { opacity: 0.35; } to { opacity: 1; } }
.cv-pulse { animation: cv-pulse 2s ease-in-out infinite alternate; display: inline-block; width: 30px; height: 10px; background-color: rgb(200, 80, 20); }
.cv-button { display: inline-block; background-color: rgb(30, 100, 200); color: white; width: 40px; height: 20px; }
.cv-button:hover { background-color: rgb(220, 40, 70); }
.cv-button::after { content: "ok"; }
@media (min-width: 1px) { .cv-hide-at-tiny { color: rgb(8, 90, 80); } }
</style>
<div class="cv-panel"><span class="cv-pulse"></span><span class="cv-button"></span><span class="cv-hide-at-tiny">responsive</span></div>`;
    await mountFrame(html, 'frame-effects');
    const before = await page.evaluate(() => {
      const shadow = document.querySelector('#frame-effects').shadowRoot;
      const pulse = shadow.querySelector('.cv-pulse');
      const cardKeyframes = pulse.getAnimations().flatMap((animation) => animation.effect?.getKeyframes?.() ?? []).map((frame) => frame.opacity);
      const hostKeyframes = document.querySelector('#host-animated').getAnimations().flatMap((animation) => animation.effect?.getKeyframes?.() ?? []).map((frame) => frame.opacity);
      return {
        cardName: getComputedStyle(pulse).animationName, hostName: getComputedStyle(document.querySelector('#host-animated')).animationName,
        cardKeyframes, hostKeyframes,
        buttonBefore: getComputedStyle(shadow.querySelector('.cv-button')).backgroundColor,
        afterContent: getComputedStyle(shadow.querySelector('.cv-button'), '::after').content,
        tinyColor: getComputedStyle(shadow.querySelector('.cv-hide-at-tiny')).color,
      };
    });
    assert.equal(before.cardName, 'cv-pulse');
    assert.equal(before.hostName, 'cv-pulse');
    assert.ok(before.cardKeyframes.includes('0.35'), `card keyframes should be scoped into shadow, got ${JSON.stringify(before.cardKeyframes)}`);
    assert.ok(before.hostKeyframes.includes('0.9'), `host keyframes should remain 0.9, got ${JSON.stringify(before.hostKeyframes)}`);
    assert.equal(before.hostKeyframes.includes('0.35'), false);
    assert.equal(before.buttonBefore, 'rgb(30, 100, 200)');
    assert.match(before.afterContent, /ok/);
    assert.equal(before.tinyColor, 'rgb(8, 90, 80)');
    await page.locator('#frame-effects .cv-button').hover();
    const hovered = await page.evaluate(() => getComputedStyle(document.querySelector('#frame-effects').shadowRoot.querySelector('.cv-button')).backgroundColor);
    assert.equal(hovered, 'rgb(220, 40, 70)');
  });

  await step('3. Scripts, handlers, SVG/MathML, frames, plugins, templates, noscript, and slots never survive or execute', async () => {
    const html = `<p>Synthetic hostile markup starts here.</p>
<script>window.__safeCardPwned = "script";</script>
<div id="cv-hostile" onclick="window.__safeCardPwned='click'" onmouseover="window.__safeCardPwned='hover'"><span>Safe label</span></div>
<img id="cv-hostile-img" src="https://tracker.test/bad.png" onerror="window.__safeCardPwned='img'">
<svg onload="window.__safeCardPwned='svg'"><circle cx="2" cy="2" r="2"></circle></svg>
<math><mtext><img src="x" onerror="window.__safeCardPwned='math'"></mtext></math>
<iframe srcdoc="<script>parent.__safeCardPwned='iframe'</script>"></iframe>
<object data="javascript:window.__safeCardPwned='object'"></object>
<embed src="https://tracker.test/embed.swf">
<template><img src="https://tracker.test/template.png" onerror="window.__safeCardPwned='template'"></template>
<noscript><img src="https://tracker.test/noscript.png" onerror="window.__safeCardPwned='noscript'"></noscript>
<slot><script>window.__safeCardPwned='slot'</script></slot>
<details open ontoggle="window.__safeCardPwned='toggle'"><summary>Native disclosure</summary><p>Revealed</p></details>
<a id="cv-bad-link" href="javascript:window.__safeCardPwned='link'">Inert link</a>`;
    const initial = await page.evaluate((html) => {
      window.__safeCardPwned = undefined;
      const result = window.SafeCard.sanitizeCardDocument(html);
      const host = window.SafeCard.createCardFrame(html);
      host.id = 'frame-hostile';
      document.querySelector('#stage').appendChild(host);
      const shadow = host.shadowRoot;
      const found = [];
      for (const tag of ['script', 'svg', 'math', 'iframe', 'object', 'embed', 'template', 'noscript', 'slot']) {
        if (shadow.querySelector(tag)) found.push(tag);
      }
      const handlers = [];
      for (const element of shadow.querySelectorAll('*')) {
        for (const attr of element.attributes) if (attr.name.startsWith('on')) handlers.push(`${element.localName}:${attr.name}`);
      }
      return {
        html: result.html, warnings: result.warnings, found, handlers,
        marker: window.__safeCardPwned ?? null,
        label: shadow.querySelector('#cv-hostile')?.textContent ?? null,
        hasBadImage: Boolean(shadow.querySelector('#cv-hostile-img')),
        detailsOpen: shadow.querySelector('details')?.open ?? null,
        badLinkHref: shadow.querySelector('#cv-bad-link')?.hasAttribute('href') ?? null,
      };
    }, html);
    assert.deepEqual(initial.found, []);
    assert.deepEqual(initial.handlers, []);
    assert.equal(initial.marker, null);
    assert.equal(initial.label, 'Safe label');
    assert.equal(initial.hasBadImage, false);
    assert.equal(initial.badLinkHref, false);
    assert.equal(initial.detailsOpen, true);
    assert.equal(/<script|<svg|<math|<iframe|<object|<embed|<template|<noscript|<slot|\son[a-z]+=/i.test(initial.html), false);
    const warningText = initial.warnings.join('\n');
    for (const needle of ['<script>', '<svg>', '<math>', '<iframe>', '<object>', '<embed>', '<template>', '<noscript>', '<slot>', 'event-handler attributes']) assert.ok(warningText.includes(needle), `warning should mention ${needle}`);
    await page.locator('#frame-hostile #cv-hostile').hover();
    await page.locator('#frame-hostile #cv-hostile').click();
    await page.locator('#frame-hostile #cv-bad-link').click();
    await page.locator('#frame-hostile summary').click();
    const after = await page.evaluate(() => ({
      marker: window.__safeCardPwned ?? null,
      detailsOpen: document.querySelector('#frame-hostile').shadowRoot.querySelector('details').open,
    }));
    assert.equal(after.marker, null);
    assert.equal(after.detailsOpen, false);
    await page.waitForTimeout(100);
  });

  await step('4. Only absolute HTTP(S) links survive with forced safe new-tab attributes; obfuscated schemes are rejected', async () => {
    const html = `
<a id="ok-https" href="https://example.test/path?q=alpha" target="_self" rel="opener" ping="https://tracker.test/ping" download="file.txt">HTTPS</a>
<a id="ok-http" href=" http://example.test/base ">HTTP</a>
<a id="bad-js" href="javascript:window.__safeCardPwned='js'">bad</a>
<a id="bad-vbs" href="vbscript:msgbox(1)">bad</a>
<a id="bad-data" href="data:text/html,hello">bad</a>
<a id="bad-obf" href="java&#x09;script:alert(1)">bad</a>
<a id="bad-relative" href="//evil.test/x">bad</a>
<a id="bad-creds" href="https://user:pass@example.test/">bad</a>`;
    const facts = await page.evaluate((html) => {
      const result = window.SafeCard.sanitizeCardDocument(html);
      const host = window.SafeCard.createCardFrame(html);
      host.id = 'frame-links';
      document.querySelector('#stage').appendChild(host);
      const shadow = host.shadowRoot;
      const read = (id) => {
        const el = shadow.querySelector(`#${id}`);
        return { href: el.getAttribute('href'), target: el.getAttribute('target'), rel: el.getAttribute('rel'), referrerpolicy: el.getAttribute('referrerpolicy'), ping: el.getAttribute('ping'), download: el.getAttribute('download') };
      };
      return {
        warnings: result.warnings, okHttps: read('ok-https'), okHttp: read('ok-http'),
        badIds: ['bad-js', 'bad-vbs', 'bad-data', 'bad-obf', 'bad-relative', 'bad-creds'].map((id) => ({ id, href: read(id).href })),
        html: result.html,
      };
    }, html);
    assert.equal(facts.okHttps.href, 'https://example.test/path?q=alpha');
    assert.equal(facts.okHttps.target, '_blank');
    assert.equal(facts.okHttps.rel, 'noopener noreferrer nofollow');
    assert.equal(facts.okHttps.referrerpolicy, 'no-referrer');
    assert.equal(facts.okHttps.ping, null);
    assert.equal(facts.okHttps.download, null);
    assert.equal(facts.okHttp.href, 'http://example.test/base');
    assert.equal(facts.okHttp.target, '_blank');
    for (const bad of facts.badIds) assert.equal(bad.href, null, `${bad.id} must not keep href`);
    assert.match(facts.warnings.join('\n'), /Blocked unsafe or non-HTTP\(S\) link URLs/);
    assert.equal(/javascript:|vbscript:|data:text\/html/i.test(facts.html), false);
  });

  await step('5. Remote CSS loads, legacy script CSS, @font-face, and unsafe functions are removed while safe neighbors survive', async () => {
    const html = `<style>
@import url("https://tracker.test/import.css");
@font-face { font-family: "CvRemote"; src: url("https://tracker.test/font.woff2"); }
.cv-safe-card {
  color: rgb(18, 52, 86);
  display: grid;
  gap: 4px;
  background-image: url("https://tracker.test/background.png");
  background-color: rgb(250, 240, 220);
  border-image-source: linear-gradient(rgb(1, 2, 3), rgb(4, 5, 6));
  list-style-image: image-set("https://tracker.test/list.png" 1x);
  width: expression(alert(1));
  behavior: url("https://tracker.test/behavior.htc");
  -moz-binding: url("https://tracker.test/bind.xml#xss");
  filter: url("https://tracker.test/filter.svg#f");
  cursor: url("https://tracker.test/cursor.cur"), auto;
  background: -webkit-image-set(url("https://tracker.test/set.png") 1x);
  background-image: attr(data-bg url);
  color: rgb(18, 52, 86);
}
.cv-safe-card { background-image: radial-gradient(circle, rgb(255, 255, 255), rgb(200, 220, 240)); background-attachment: fixed; --remote: url("https://tracker.test/var.png"); --safe-var: rgb(9, 80, 70); --constructed: image-set; image-rendering: url("https://tracker.test/x"); }
.cv-safe-card::after { content: "safe quoted ) ; text"; }
</style>
<div id="cv-safe-card" class="cv-safe-card" data-bg="https://tracker.test/attr.png"><span>CSS resource fixture</span></div>`;
    const facts = await page.evaluate((html) => {
      const result = window.SafeCard.sanitizeCardDocument(html);
      const host = window.SafeCard.createCardFrame(html);
      host.id = 'frame-css-resources';
      document.querySelector('#stage').appendChild(host);
      const shadow = host.shadowRoot;
      const card = shadow.querySelector('#cv-safe-card');
      return {
        css: result.css, warnings: result.warnings, display: getComputedStyle(card).display, color: getComputedStyle(card).color,
        backgroundColor: getComputedStyle(card).backgroundColor, backgroundImage: getComputedStyle(card).backgroundImage,
        backgroundAttachment: getComputedStyle(card).backgroundAttachment, cursor: getComputedStyle(card).cursor,
        content: getComputedStyle(card, '::after').content, customSafe: getComputedStyle(card).getPropertyValue('--safe-var').trim(),
        customRemote: getComputedStyle(card).getPropertyValue('--remote').trim(),
      };
    }, html);
    await page.waitForTimeout(250);
    assert.equal(facts.css.includes('tracker'), false, 'no blocked resource URL should survive in returned CSS');
    assert.equal(/@import\b/i.test(facts.css), false);
    assert.equal(/@font-face\b/i.test(facts.css), false);
    assert.equal(/\burl\s*\(/i.test(facts.css), false);
    assert.equal(/\bexpression\s*\(/i.test(facts.css), false);
    assert.match(facts.css, /radial-gradient/);
    assert.match(facts.css, /--safe-var:\s*rgb\(9, 80, 70\)/);
    for (const needle of ['@import', '@font-face', 'url()', 'expression()', 'image-set()', 'attr()', 'viewport-fixed background', 'Dropped CSS property: behavior', 'Dropped CSS property: -moz-binding']) {
      assert.ok(facts.warnings.join('\n').includes(needle), `CSS warnings should mention ${needle}; got: ${facts.warnings.join(' | ')}`);
    }
    assert.equal(facts.display, 'grid');
    assert.equal(facts.color, 'rgb(18, 52, 86)');
    assert.equal(facts.backgroundColor, 'rgb(250, 240, 220)');
    assert.match(facts.backgroundImage, /radial-gradient/);
    assert.equal(facts.backgroundAttachment, 'scroll');
    assert.equal(facts.cursor, 'auto');
    assert.match(facts.content, /safe quoted \) ; text/);
    assert.equal(facts.customSafe, 'rgb(9, 80, 70)');
    assert.equal(facts.customRemote, '');
  });

  await step('6. Escaped/comment-split CSS attacks are blocked and nested @media is hoisted without breaking safe rules', async () => {
    const html = String.raw`<style>
@im\70 ort url("https://tracker.test/escaped-import.css");
@/**/import url("https://tracker.test/comment-import.css");
.cv-evasion {
  color: rgb(44, 55, 66);
  width: calc(50% - 8px);
  height: clamp(12px, 4vw, 30px);
  --theme: rgb(5, 99, 88);
  background-color: var(--theme);
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
}
.cv-evasion { background: u\72 l("https://tracker.test/escaped.png"); }
.cv-evasion { background-image: url/**/("https://tracker.test/split.png"); }
.cv-evasion { background-image: \75rl("https://tracker.test/hex.png"); }
.cv-evasion { width: e\78 pression(alert(1)); border-image: cross-fade(url("https://tracker.test/cross.png"), red, 50%); mask-image: -webkit-image-set("https://tracker.test/mask.png" 1x); }
.cv-evasion { background: var(--remote-bg); --remote-bg: url("https://tracker.test/custom.png"); --url: var(--remote-bg); inset: 0; }
.cv-evasion { color: rgb(77, 88, 99); @media (min-width: 1px) { color: rgb(88, 99, 110); } background-color: rgb(231, 240, 228); }
.cv-evasion[data-label="a,b;{}"] { --label: "comma, semicolon; braces {}"; outline: 1px solid rgb(88, 99, 110); }
.cv-evasion::after { content: "url(not-a-function) and ; semicolons"; }
.cv-order { color: rgb(1, 2, 3); @media (min-width: 1px) { color: rgb(4, 5, 6); } color: rgb(7, 8, 9); }
</style>
<div id="cv-evasion" class="cv-evasion" data-label="a,b;{}"><span>Tokenizer fixture</span></div>
<div id="cv-order" class="cv-order">Ordered cascade fixture</div>`;
    const facts = await page.evaluate((html) => {
      const result = window.SafeCard.sanitizeCardDocument(html);
      const host = window.SafeCard.createCardFrame(html);
      host.id = 'frame-evasion';
      document.querySelector('#stage').appendChild(host);
      const shadow = host.shadowRoot;
      const card = shadow.querySelector('#cv-evasion');
      return {
        css: result.css, warnings: result.warnings, display: getComputedStyle(card).display, color: getComputedStyle(card).color,
        backgroundColor: getComputedStyle(card).backgroundColor, width: card.getBoundingClientRect().width,
        height: getComputedStyle(card).height, outlineStyle: getComputedStyle(card).outlineStyle, outlineWidth: getComputedStyle(card).outlineWidth,
        label: getComputedStyle(card).getPropertyValue('--label').trim(), afterContent: getComputedStyle(card, '::after').content,
        customRemote: getComputedStyle(card).getPropertyValue('--remote-bg').trim(), dataLabel: card.getAttribute('data-label'),
        orderColor: getComputedStyle(shadow.querySelector('#cv-order')).color,
      };
    }, html);
    await page.waitForTimeout(200);
    assert.equal(facts.css.includes('tracker'), false, 'no obfuscated resource URL should survive');
    assert.equal(/@import\b/i.test(facts.css), false);
    assert.equal(facts.warnings.join('\n').includes('Blocked CSS @import'), true);
    assert.equal(facts.warnings.join('\n').includes('url()'), true);
    assert.equal(facts.warnings.join('\n').includes('expression()'), true);
    assert.match(facts.css, /@media \(min-width: 1px\) \{\s*\.cv-evasion \{ color: rgb\(88, 99, 110\);/);
    assert.equal(facts.display, 'grid');
    assert.equal(facts.color, 'rgb(88, 99, 110)');
    assert.equal(facts.backgroundColor, 'rgb(231, 240, 228)');
    assert.ok(facts.width > 50 && facts.width < 1000);
    assert.equal(facts.height, '30px');
    assert.equal(facts.outlineStyle, 'solid');
    assert.equal(facts.outlineWidth, '1px');
    assert.equal(facts.label, '"comma, semicolon; braces {}"');
    assert.match(facts.afterContent, /url\(not-a-function\) and ; semicolons/);
    assert.equal(facts.dataLabel, 'a,b;{}');
    assert.equal(facts.customRemote, '');
    assert.equal(facts.orderColor, 'rgb(7, 8, 9)', 'a declaration after nested @media must keep its later cascade position');
  });

  await step('7. :host in any case is rejected and root/body CSS cannot hide the host or break the locked paint containment boundary', async () => {
    const html = `<style>
:root { --cv-accent: rgb(99, 44, 22); }
html body .cv-inside { color: var(--cv-accent); }
body { position: fixed !important; contain: none !important; overflow: visible !important; display: flex !important; transform: translateX(5000px) !important; background: rgb(245, 240, 230); padding: 6px; margin: 0; }
#outside-probe { color: rgb(1, 2, 130) !important; background-color: rgb(250, 240, 200) !important; }
.shared-name { color: rgb(150, 20, 20) !important; }
:host { display: none !important; color: rgb(255, 0, 0) !important; position: fixed !important; }
:host(.anything) .cv-inside { display: none !important; }
:HOST { display: none !important; transform: translateX(5000px) !important; opacity: 0.1 !important; }
:HoSt(.anything) .cv-inside { display: none !important; }
[data-lts-card-boundary] { all: unset !important; display: none !important; transform: translateX(5000px) !important; opacity: 0.1 !important; overflow: visible !important; contain: none !important; position: fixed !important; }
div { outline: 3px solid rgb(255, 0, 0); }
</style>
<div id="outside-probe" class="shared-name">Card-local id copy</div>
<p class="cv-inside">Card accent text</p>`;
    const facts = await page.evaluate((html) => {
      const result = window.SafeCard.sanitizeCardDocument(html);
      const host = window.SafeCard.createCardFrame(html);
      host.id = 'frame-containment';
      document.querySelector('#stage').appendChild(host);
      const shadow = host.shadowRoot;
      const boundary = shadow.querySelector('[data-lts-card-boundary]');
      const root = shadow.querySelector('.lts-card-root');
      const insideProbe = shadow.querySelector('#outside-probe');
      const hostProbe = document.querySelector('#outside-probe');
      const boundaryStyle = getComputedStyle(boundary);
      const rootStyle = getComputedStyle(root);
      return {
        css: result.css, warnings: result.warnings, hostDisplay: getComputedStyle(host).display, hostHeight: host.getBoundingClientRect().height,
        hostOpacity: getComputedStyle(host).opacity, hostTransform: getComputedStyle(host).transform,
        boundaryPosition: boundaryStyle.position, boundaryContain: boundaryStyle.contain, boundaryOverflow: boundaryStyle.overflow,
        boundaryTransform: boundaryStyle.transform, boundaryDisplay: boundaryStyle.display, boundaryPaddingTop: boundaryStyle.paddingTop,
        boundaryOpacity: boundaryStyle.opacity, boundaryPositionFixed: boundaryStyle.position,
        rootDisplay: rootStyle.display, rootTransform: rootStyle.transform, rootOverflow: rootStyle.overflow, rootPaddingTop: rootStyle.paddingTop,
        insideProbeColor: getComputedStyle(insideProbe).color, insideProbeBg: getComputedStyle(insideProbe).backgroundColor,
        insideAccentColor: getComputedStyle(shadow.querySelector('.cv-inside')).color,
        outsideProbeColor: getComputedStyle(hostProbe).color, outsideProbeBg: getComputedStyle(hostProbe).backgroundColor,
        outsideProbeDisplay: getComputedStyle(hostProbe).display,
        hostSharedColor: getComputedStyle(document.querySelector('#host-shared')).color,
        insideBounds: root.getBoundingClientRect().toJSON(), hostBounds: host.getBoundingClientRect().toJSON(),
      };
    }, html);
    assert.equal(/:host/i.test(facts.css), false);
    assert.match(facts.warnings.join('\n'), /Dropped CSS rule with a disallowed or malformed selector/);
    assert.equal(facts.hostDisplay, 'block');
    assert.equal(facts.hostOpacity, '1');
    assert.equal(facts.hostTransform, 'none');
    assert.ok(facts.hostHeight > 20, `host must remain visible, got height ${facts.hostHeight}`);
    assert.equal(facts.boundaryPosition, 'relative');
    assert.match(facts.boundaryContain, /layout/);
    assert.match(facts.boundaryContain, /paint/);
    assert.equal(facts.boundaryOverflow, 'clip');
    assert.equal(facts.boundaryTransform, 'none');
    assert.equal(facts.boundaryDisplay, 'block');
    assert.equal(facts.boundaryPaddingTop, '0px');
    assert.equal(facts.boundaryOpacity, '1');
    assert.equal(facts.boundaryPositionFixed, 'relative');
    assert.equal(facts.rootDisplay, 'flex');
    assert.notEqual(facts.rootTransform, 'none');
    assert.equal(facts.rootOverflow, 'visible');
    assert.equal(facts.rootPaddingTop, '6px');
    assert.equal(facts.insideProbeColor, 'rgb(1, 2, 130)');
    assert.equal(facts.insideProbeBg, 'rgb(250, 240, 200)');
    assert.equal(facts.insideAccentColor, 'rgb(99, 44, 22)');
    assert.equal(facts.outsideProbeColor, 'rgb(11, 22, 33)');
    assert.equal(facts.outsideProbeBg, 'rgb(240, 241, 242)');
    assert.equal(facts.outsideProbeDisplay, 'block');
    assert.equal(facts.hostSharedColor, 'rgb(100, 50, 25)');
  });

  await step('8. Forms are neutralized, dangerous input types are removed, and submit/Enter/autofocus cannot act or navigate', async () => {
    const html = `<form id="cv-form" class="cv-form" action="https://tracker.test/submit" method="post" target="_blank" autocomplete="on" onsubmit="window.__safeCardPwned='submit'">
<label for="cv-name">Handle</label>
<input id="cv-name" name="handle" type="text" value="Synthetic" placeholder="Type here" autofocus formaction="https://tracker.test/override" onfocus="window.__safeCardPwned='focus'">
<input id="cv-file" type="file" name="upload">
<input id="cv-pass" type="password" name="secret" value="not-real">
<input id="cv-check" type="checkbox" checked>
<select id="cv-select" name="mode"><option value="a">Alpha</option><option value="b" selected>Beta</option></select>
<textarea id="cv-note" name="note" placeholder="Note">Draft</textarea>
<button id="cv-submit" type="submit" formaction="https://tracker.test/button" name="apply" value="yes" popovertarget="cv-pop">Apply</button>
<progress value="3" max="10">30%</progress>
<meter value="4" min="0" max="8">4</meter>
<fieldset disabled><legend>Locked group</legend><output for="cv-name">Synthetic</output></fieldset>
</form>`;
    const initial = await page.evaluate((html) => {
      window.__safeCardPwned = undefined;
      const result = window.SafeCard.sanitizeCardDocument(html);
      const host = window.SafeCard.createCardFrame(html);
      host.id = 'frame-forms';
      document.querySelector('#stage').appendChild(host);
      const shadow = host.shadowRoot;
      const formDiv = shadow.querySelector('#cv-form');
      const button = shadow.querySelector('#cv-submit');
      return {
        html: result.html, warnings: result.warnings, url: location.href,
        formElementCount: shadow.querySelectorAll('form').length, formDivTag: formDiv?.tagName ?? null, formDivRole: formDiv?.getAttribute('role') ?? null,
        formDivAction: formDiv?.getAttribute('action') ?? null,
        actionLikeAttrs: shadow.querySelectorAll('[action],[formaction],[autofocus],[popovertarget]').length,
        nameValue: shadow.querySelector('#cv-name')?.value ?? null, nameType: shadow.querySelector('#cv-name')?.getAttribute('type') ?? null,
        hasFile: Boolean(shadow.querySelector('#cv-file')), hasPassword: Boolean(shadow.querySelector('#cv-pass')),
        checked: shadow.querySelector('#cv-check')?.checked ?? null, selected: shadow.querySelector('#cv-select')?.value ?? null,
        textareaValue: shadow.querySelector('#cv-note')?.value ?? null, buttonType: button?.getAttribute('type') ?? null,
        progressValue: shadow.querySelector('progress')?.value ?? null, meterValue: shadow.querySelector('meter')?.value ?? null,
        fieldsetDisabled: shadow.querySelector('fieldset')?.disabled ?? null, labelFor: shadow.querySelector('label')?.getAttribute('for') ?? null,
        shadowActiveId: shadow.activeElement?.id ?? null, documentActiveId: document.activeElement?.id ?? null, marker: window.__safeCardPwned ?? null,
      };
    }, html);
    assert.equal(initial.formElementCount, 0);
    assert.equal(initial.formDivTag, 'DIV');
    assert.equal(initial.formDivRole, 'group');
    assert.equal(initial.formDivAction, null);
    assert.equal(initial.actionLikeAttrs, 0);
    assert.equal(/<form|\saction=|\sformaction=|\sautofocus=|\spopover/i.test(initial.html), false);
    assert.equal(initial.nameValue, 'Synthetic');
    assert.equal(initial.nameType, 'text');
    assert.equal(initial.hasFile, false);
    assert.equal(initial.hasPassword, false);
    assert.equal(initial.checked, true);
    assert.equal(initial.selected, 'b');
    assert.equal(initial.textareaValue, 'Draft');
    assert.equal(initial.buttonType, 'submit');
    assert.equal(initial.progressValue, 3);
    assert.equal(initial.meterValue, 4);
    assert.equal(initial.fieldsetDisabled, true);
    assert.equal(initial.labelFor, 'cv-name');
    assert.notEqual(initial.documentActiveId, 'cv-name', 'autofocus must not leave focus on the card input at mount');
    assert.notEqual(initial.shadowActiveId, 'cv-name');
    assert.equal(initial.marker, null);
    const warningText = initial.warnings.join('\n');
    assert.ok(warningText.includes('Neutralized <form>'));
    assert.ok(warningText.includes('Removed <input> elements with a disallowed type'));
    await page.locator('#frame-forms #cv-name').fill('Typed synthetic');
    await page.locator('#frame-forms #cv-submit').click();
    await page.locator('#frame-forms #cv-name').press('Enter');
    await page.waitForTimeout(150);
    const final = await page.evaluate(() => ({ url: location.href, marker: window.__safeCardPwned ?? null }));
    assert.equal(final.url, initial.url);
    assert.equal(final.marker, null);
  });

  await step('9. Images accept only embedded raster data URLs and retain a single sanitized node with defensive attributes', async () => {
    const html = `<img id="cv-good-png" src="${TINY_PNG}" alt="Synthetic transparent pixel" width="24" height="16" srcset="https://tracker.test/srcset.png 2x" loading="eager" decoding="sync" referrerpolicy="unsafe-url" draggable="true" onerror="window.__safeCardPwned='png'">
<img id="cv-remote-img" src="https://tracker.test/image.png" alt="remote">
<img id="cv-svg-data" src="data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciLz4=" alt="svg">
<img id="cv-svg-inline" src="data:image/svg+xml,<svg></svg>" alt="inline svg">
<img id="cv-text-data" src="data:text/html,hello" alt="html">
<img id="cv-no-src" alt="no source">`;
    const facts = await page.evaluate(async (html) => {
      const result = window.SafeCard.sanitizeCardDocument(html);
      const host = window.SafeCard.createCardFrame(html);
      host.id = 'frame-images';
      document.querySelector('#stage').appendChild(host);
      const shadow = host.shadowRoot;
      const images = Array.from(shadow.querySelectorAll('img'));
      const img = images[0];
      let decoded = false;
      let naturalWidth = 0;
      if (img) {
        try { await img.decode(); decoded = img.complete; naturalWidth = img.naturalWidth; } catch { decoded = false; }
      }
      return {
        html: result.html, warnings: result.warnings, imageCount: images.length,
        imgHtml: img?.outerHTML ?? '', decoded, naturalWidth,
        otherImages: images.filter((image) => image.id !== 'cv-good-png').map((image) => image.id),
        markers: images.map((image) => ({ loading: image.getAttribute('loading'), decoding: image.getAttribute('decoding'), draggable: image.getAttribute('draggable'), referrerpolicy: image.getAttribute('referrerpolicy'), srcset: image.getAttribute('srcset'), onerror: image.getAttribute('onerror') })),
      };
    }, html);
    await page.waitForTimeout(150);
    assert.equal(facts.imageCount, 1);
    assert.equal(facts.otherImages.length, 0);
    assert.equal(facts.decoded, true);
    assert.equal(facts.naturalWidth, 1);
    assert.match(facts.imgHtml, /loading="lazy"/);
    assert.match(facts.imgHtml, /decoding="async"/);
    assert.match(facts.imgHtml, /draggable="false"/);
    assert.match(facts.imgHtml, /referrerpolicy="no-referrer"/);
    assert.equal(facts.markers[0].srcset, null);
    assert.equal(facts.markers[0].onerror, null);
    assert.match(facts.warnings.join('\n'), /Blocked non-embedded or non-raster image URLs/);
    assert.equal(/tracker\.test|image\/svg|text\/html/i.test(facts.html), false);
  });

  await step('10. Oversized HTML/CSS, deep nesting, and excessive element counts are bounded safely', async () => {
    const facts = await page.evaluate(() => {
      const safe = window.SafeCard.sanitizeCardDocument;
      const oversizedHtml = '<div>' + 'x'.repeat(524300) + '</div>';
      const oversizedCss = '<style>' + '.cv-oversized { color: rgb(1, 2, 3); }\n'.repeat(6000) + '</style><p class="cv-keep">Kept</p>';
      const deep = '<div>'.repeat(70) + '<span id="cv-deep">deep</span>' + '</div>'.repeat(70) + '<p id="cv-after">after</p>';
      const many = '<span>x</span>'.repeat(3050) + '<p id="cv-last">last</p>';
      const oversizedHtmlResult = safe(oversizedHtml);
      const oversizedCssResult = safe(oversizedCss);
      const deepResult = safe(deep);
      const manyResult = safe(many);
      const emptyResult = safe(null);
      return {
        oversizedHtml: { html: oversizedHtmlResult.html, css: oversizedHtmlResult.css, warnings: oversizedHtmlResult.warnings },
        oversizedCss: { css: oversizedCssResult.css, hasKeep: oversizedCssResult.html.includes('cv-keep'), warnings: oversizedCssResult.warnings },
        deep: { hasDeep: deepResult.html.includes('cv-deep'), hasAfter: deepResult.html.includes('cv-after'), warnings: deepResult.warnings },
        many: { spanCount: (manyResult.html.match(/<span/g) ?? []).length, hasLast: manyResult.html.includes('cv-last'), warnings: manyResult.warnings, length: manyResult.html.length },
        empty: { html: emptyResult.html, css: emptyResult.css, warnings: emptyResult.warnings },
      };
    });
    assert.equal(facts.oversizedHtml.html, '');
    assert.equal(facts.oversizedHtml.css, '');
    assert.ok(facts.oversizedHtml.warnings.join('\n').includes('exceeds'));
    assert.equal(facts.oversizedCss.css, '');
    assert.equal(facts.oversizedCss.hasKeep, true);
    assert.ok(facts.oversizedCss.warnings.join('\n').includes('CSS omitted'));
    assert.equal(facts.deep.hasDeep, false);
    assert.equal(facts.deep.hasAfter, true);
    assert.ok(facts.deep.warnings.join('\n').includes('nested deeper than'));
    assert.ok(facts.many.spanCount <= 3000);
    assert.equal(facts.many.hasLast, false);
    assert.ok(facts.many.warnings.join('\n').includes('Stopped HTML sanitization after 3000 elements'));
    assert.deepEqual(facts.empty, { html: '', css: '', warnings: [] });
  });

  await step('11. Closed roots hide internals but still render; open frames keep identical ids, styles, and heights isolated', async () => {
    const facts = await page.evaluate(() => {
      const make = (color, height) => `<style>.cv-box { display: block; height: ${height}px; background-color: ${color}; } #same-id { color: ${color}; }</style><div id="same-id" class="cv-box">Frame content</div>`;
      const closed = window.SafeCard.createCardFrame(make('rgb(33, 66, 99)', 73), { mode: 'closed' });
      closed.id = 'frame-closed';
      document.querySelector('#stage').appendChild(closed);
      const first = window.SafeCard.createCardFrame(make('rgb(11, 22, 33)', 51));
      first.id = 'frame-one';
      document.querySelector('#stage').appendChild(first);
      const second = window.SafeCard.createCardFrame(make('rgb(200, 10, 20)', 39), { mode: 'open' });
      second.id = 'frame-two';
      document.querySelector('#stage').appendChild(second);
      const read = (host) => host.shadowRoot.querySelector('#same-id');
      return {
        closedHasShadow: closed.shadowRoot !== null, closedHeight: closed.getBoundingClientRect().height, closedWidth: closed.getBoundingClientRect().width,
        firstHeight: first.getBoundingClientRect().height, secondHeight: second.getBoundingClientRect().height,
        firstColor: getComputedStyle(read(first)).color, secondColor: getComputedStyle(read(second)).color,
        firstBg: getComputedStyle(read(first)).backgroundColor, secondBg: getComputedStyle(read(second)).backgroundColor,
        firstText: read(first).textContent, secondText: read(second).textContent,
      };
    });
    assert.equal(facts.closedHasShadow, false, 'closed root must not be exposed through host.shadowRoot');
    assert.ok(facts.closedWidth > 100);
    assert.ok(Math.abs(facts.closedHeight - 73) < 1.5, `closed frame should render at 73px, got ${facts.closedHeight}`);
    assert.ok(Math.abs(facts.firstHeight - 51) < 1.5, `first frame should render at 51px, got ${facts.firstHeight}`);
    assert.ok(Math.abs(facts.secondHeight - 39) < 1.5, `second frame should render at 39px, got ${facts.secondHeight}`);
    assert.equal(facts.firstColor, 'rgb(11, 22, 33)');
    assert.equal(facts.secondColor, 'rgb(200, 10, 20)');
    assert.equal(facts.firstBg, 'rgb(11, 22, 33)');
    assert.equal(facts.secondBg, 'rgb(200, 10, 20)');
    assert.equal(facts.firstText, 'Frame content');
    assert.equal(facts.secondText, 'Frame content');
  });

  await step('12. Native controls and disclosures remain usable and composed clicks reach host event delegation', async () => {
    const html = `<button id="cv-native-btn" type="button">Native button</button>
<label for="cv-native-check">Toggle</label><input id="cv-native-check" type="checkbox">
<select id="cv-native-select" aria-label="Native select"><option value="one">One</option><option value="two">Two</option></select>
<details id="cv-native-details"><summary id="cv-native-summary">Reveal</summary><p id="cv-native-body">Body visible after opening</p></details>`;
    await page.evaluate((html) => {
      const host = window.SafeCard.createCardFrame(html);
      host.id = 'frame-native';
      window.__nativeHostClicks = [];
      host.addEventListener('click', (event) => {
        window.__nativeHostClicks.push({ targetId: event.target.id, composed: event.composed, innerId: event.composedPath()[0]?.id ?? null });
      });
      document.querySelector('#stage').appendChild(host);
    }, html);
    await page.locator('#frame-native label[for="cv-native-check"]').click();
    await page.locator('#frame-native #cv-native-btn').click();
    await page.locator('#frame-native #cv-native-summary').click();
    await page.locator('#frame-native #cv-native-select').selectOption('two');
    await page.waitForTimeout(50);
    const facts = await page.evaluate(() => {
      const shadow = document.querySelector('#frame-native').shadowRoot;
      return {
        checked: shadow.querySelector('#cv-native-check').checked,
        detailsOpen: shadow.querySelector('#cv-native-details').open,
        selected: shadow.querySelector('#cv-native-select').value,
        bodyDisplay: getComputedStyle(shadow.querySelector('#cv-native-body')).display,
        hostClicks: window.__nativeHostClicks,
      };
    });
    assert.equal(facts.checked, true);
    assert.equal(facts.detailsOpen, true);
    assert.equal(facts.selected, 'two');
    assert.notEqual(facts.bodyDisplay, 'none');
    assert.ok(facts.hostClicks.some((entry) => entry.innerId === 'cv-native-btn' && entry.targetId === 'frame-native' && entry.composed === true));
    assert.ok(facts.hostClicks.some((entry) => entry.innerId === 'cv-native-summary' && entry.targetId === 'frame-native' && entry.composed === true));
  });

  await step('13. Inline style, custom properties, data-*, ARIA, and handlers follow the same CSS/HTML policy', async () => {
    const html = `<div id="cv-inline" class="cv-inline" style="color: rgb(12, 34, 56); background-image: url(https://tracker.test/inline.png); display: flex; --cv-local: rgb(90, 20, 140); position: fixed; font-size: calc(12px + 0.2vw);" data-role="panel" aria-label="Synthetic panel" aria-hidden="false" onclick="window.__safeCardPwned='inline'">
<span id="cv-inner-inline" style="color: var(--cv-local); padding: expression(alert(1));">Inline themed</span>
</div>`;
    const facts = await page.evaluate((html) => {
      window.__safeCardPwned = undefined;
      const result = window.SafeCard.sanitizeCardDocument(html);
      const host = window.SafeCard.createCardFrame(html);
      host.id = 'frame-inline';
      document.querySelector('#stage').appendChild(host);
      const shadow = host.shadowRoot;
      const outer = shadow.querySelector('#cv-inline');
      const inner = shadow.querySelector('#cv-inner-inline');
      return {
        html: result.html, warnings: result.warnings, styleAttr: outer.getAttribute('style'), color: getComputedStyle(outer).color,
        display: getComputedStyle(outer).display, position: getComputedStyle(outer).position, backgroundImage: getComputedStyle(outer).backgroundImage,
        fontSize: getComputedStyle(outer).fontSize, innerColor: getComputedStyle(inner).color, innerPaddingTop: getComputedStyle(inner).paddingTop,
        dataRole: outer.getAttribute('data-role'), ariaLabel: outer.getAttribute('aria-label'), ariaHidden: outer.getAttribute('aria-hidden'),
        outerOnclick: outer.getAttribute('onclick'), marker: window.__safeCardPwned ?? null,
      };
    }, html);
    await page.waitForTimeout(150);
    assert.equal(facts.color, 'rgb(12, 34, 56)');
    assert.equal(facts.display, 'flex');
    assert.equal(facts.position, 'static');
    assert.equal(facts.backgroundImage, 'none');
    assert.equal(facts.fontSize, '14px');
    assert.equal(facts.innerColor, 'rgb(90, 20, 140)');
    assert.equal(facts.innerPaddingTop, '0px');
    assert.equal(facts.dataRole, 'panel');
    assert.equal(facts.ariaLabel, 'Synthetic panel');
    assert.equal(facts.ariaHidden, 'false');
    assert.equal(facts.outerOnclick, null);
    assert.equal(facts.marker, null);
    assert.equal(/url\(|expression\(|position:\s*fixed/i.test(facts.styleAttr), false);
    assert.match(facts.styleAttr, /color: rgb\(12, 34, 56\)/);
    assert.match(facts.styleAttr, /--cv-local: rgb\(90, 20, 140\)/);
    assert.match(facts.styleAttr, /font-size: calc\(12px \+ 0\.2vw\)/);
    const warningText = facts.warnings.join('\n');
    for (const needle of ['url()', 'expression()', 'Blocked CSS position value']) assert.ok(warningText.includes(needle), `inline CSS warnings should mention ${needle}`);
  });

  await step('14. Warnings stay bounded, the onWarning callback receives them, and sanitized HTML is idempotent', async () => {
    const facts = await page.evaluate(() => {
      const badges = Array.from({ length: 30 }, (_, index) => `<x-badge-${index}>${index}</x-badge-${index}>`).join('');
      const html = `<div id="cv-warnings">Safe text</div>${badges}<p id="cv-warnings-last">Last text</p>`;
      const collected = [];
      const host = window.SafeCard.createCardFrame(html, { onWarning: (warning) => collected.push(warning) });
      host.id = 'frame-warnings';
      document.querySelector('#stage').appendChild(host);
      const result = window.SafeCard.sanitizeCardDocument(html);
      const again = window.SafeCard.sanitizeCardDocument(result.html);
      const shadow = host.shadowRoot;
      return {
        warnings: result.warnings, collected, idempotent: again.html === result.html,
        lastPresent: Boolean(shadow.querySelector('#cv-warnings-last')), badgeElements: shadow.querySelectorAll('x-badge-0, x-badge-29').length,
        text: shadow.querySelector('#cv-warnings')?.textContent ?? null, html: result.html,
      };
    });
    assert.equal(facts.warnings.length, 25);
    assert.ok(facts.warnings.at(-1).includes('more warning(s) omitted'));
    assert.deepEqual(facts.collected, facts.warnings);
    assert.equal(facts.idempotent, true);
    assert.equal(facts.lastPresent, true);
    assert.equal(facts.badgeElements, 0);
    assert.equal(facts.text, 'Safe text');
    assert.match(facts.html, /<p id="cv-warnings-last">Last text<\/p>/);
  });

  await step('15. Browser reported no uncaught page errors or console errors', async () => {
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  await step('16. No request reached the tracking endpoint or any host outside the synthetic fixture', async () => {
    assert.deepEqual(trackerRequests, []);
    assert.deepEqual(outboundRequests, []);
  });
} catch (error) {
  results.push({ name: 'test harness', ok: false });
  console.error(error?.stack || error);
} finally {
  if (browser) await browser.close().catch(() => {});
  if (server) await new Promise((resolve) => server.close(resolve));
  if (trackerServer) await new Promise((resolve) => trackerServer.close(resolve));
}

const failures = results.filter((result) => !result.ok);
console.log(`\n${results.length - failures.length}/${results.length} checks passed.`);
if (failures.length) {
  console.log('Failed: ' + failures.map((failure) => failure.name).join('; '));
  process.exitCode = 1;
}
