#!/usr/bin/env node
/**
 * Real Edge checks for declarative rich-card actions (synthetic fixtures only).
 * Part A always runs: bundled sanitizer/runtime module protocol tests (closed shadow roots, bindings, actions, locking).
 * Part B runs when dist/index.html exists and the backend exposes GET card-state + POST card-action:
 * real app + temp SQLite backend, trusted synthetic display regex producing an action card.
 * Run: node tools/card-actions-e2e.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const results = [];
const failures = [];
const moduleResultsStart = results.length;
const modulePageErrors = [];
const moduleConsoleErrors = [];
let appSkipped = '';
let skippedAppTests = 0;
let browser = null;
let moduleServer = null;
let modulePage = null;
let backend = null;
let tempDir = '';
let backendLog = '';

function transpile(source, filename) {
  const result = ts.transpileModule(source, {
    fileName: filename,
    reportDiagnostics: true,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022, useDefineForClassFields: true },
  });
  const errors = (result.diagnostics ?? []).filter((diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error);
  if (errors.length) throw new Error(`${filename}: ${errors.map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')).join('; ')}`);
  return result.outputText;
}

async function step(name, fn) {
  const started = Date.now();
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  ok - ${name} (${Date.now() - started}ms)`);
  } catch (error) {
    results.push({ name, ok: false });
    failures.push(name);
    console.log(`  not ok - ${name} (${Date.now() - started}ms)`);
    console.log(String(error?.stack || error).split('\n').slice(0, 14).map((line) => `    ${line}`).join('\n'));
  }
}

async function waitUntil(fn, timeout = 12000, interval = 60, label = 'condition') {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try { last = await fn(); if (last) return last; } catch (err) { last = err; }
    await sleep(interval);
  }
  throw new Error(`Timeout waiting for ${label}: ${last?.message || JSON.stringify(last)}`);
}

function send(res, status, type, body) {
  res.writeHead(status, { 'Content-Type': type, 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store' });
  res.end(body);
}

async function listen(instance) {
  await new Promise((resolve, reject) => {
    instance.once('error', reject);
    instance.listen(0, '127.0.0.1', resolve);
  });
  return instance.address().port;
}

const freePort = () => new Promise((resolve, reject) => {
  const instance = net.createServer();
  instance.once('error', reject);
  instance.listen(0, '127.0.0.1', () => { const port = instance.address().port; instance.close(() => resolve(port)); });
});

const CAPTURE_SHADOW = () => {
  const original = Element.prototype.attachShadow;
  Element.prototype.attachShadow = function attachShadow(init) {
    const root = original.call(this, init);
    if (!window.__capturedShadowRoots) window.__capturedShadowRoots = new WeakMap();
    window.__capturedShadowRoots.set(this, root);
    return root;
  };
};

// ---------------------------------------------------------------------------
// Part A: bundled module protocol tests
// ---------------------------------------------------------------------------
const MODULE_ACTIONS_HTML = `<style>.act-card { display: block; padding: 8px; background-color: rgb(240, 244, 248); }</style>
<section class="act-card" data-synthetic-action="1">
  <p>HP <span id="hp" data-itavern-text="hp">authored-fallback</span></p>
  <p>Name <span id="name" data-itavern-text="player.name" data-itavern-empty="(empty)">authored</span></p>
  <p>Missing <span id="missing" data-itavern-text="nope">authored-missing</span></p>
  <p>Label <span id="label" data-itavern-text="label">authored-label</span></p>
  <button id="btn-set" type="button" data-itavern-action="set" data-itavern-var="hp" data-itavern-value="10">Set</button>
  <button id="btn-inc" type="button" data-itavern-action="inc" data-itavern-var="hp" data-itavern-by="2"><span id="inc-label">+2</span></button>
  <button id="btn-inc-default" type="button" data-itavern-action="inc" data-itavern-var="hp">+1</button>
  <button id="btn-delete" type="button" data-itavern-action="delete" data-itavern-var="player.name">Delete</button>
  <button id="btn-roll" type="button" data-itavern-action="roll" data-itavern-var="rollTotal" data-itavern-formula="2d6+1">Roll</button>
  <button id="btn-roll-ephemeral" type="button" data-itavern-action="roll" data-itavern-formula="1d20">Quick Roll</button>
  <button id="btn-set-json" type="button" data-itavern-action="set" data-itavern-var="flags" data-itavern-value='{"ready":true,"list":[1,2]}'>Set JSON</button>
  <button id="btn-set-bool" type="button" data-itavern-action="set" data-itavern-var="flag" data-itavern-value="true">Set bool</button>
  <button id="btn-set-null" type="button" data-itavern-action="set" data-itavern-var="emptyValue" data-itavern-value="null">Set null</button>
  <button id="btn-set-text" type="button" data-itavern-action="set" data-itavern-var="label" data-itavern-value="Plain text">Set text</button>
  <button id="btn-evil" type="button" data-itavern-action="roll" data-itavern-formula="alert(window.__pwned='formula')" onclick="window.__pwned='onclick'">Evil attrs</button>
  <button id="btn-disabled" type="button" disabled data-itavern-action="inc" data-itavern-var="hp">Disabled</button>
  <div id="btn-aria-disabled" role="button" tabindex="0" aria-disabled="true" data-itavern-action="inc" data-itavern-var="hp">Aria disabled</div>
  <a id="link-action" href="https://example.test/" data-itavern-action="inc" data-itavern-var="hp">External link</a>
  <div id="div-action" data-itavern-action="inc" data-itavern-var="hp"><span id="div-action-child">Not a button</span></div>
  <div id="role-action" role="button" tabindex="0" data-itavern-action="inc" data-itavern-var="hp" data-itavern-by="5">Role button</div>
  <input id="input-button" type="button" value="Input inc" data-itavern-action="inc" data-itavern-var="hp" data-itavern-by="-1">
  <input id="text-input-action" type="text" value="typed" data-itavern-action="inc" data-itavern-var="hp">
  <button id="btn-unknown-action" type="button" data-itavern-action="eval" data-itavern-var="hp">Unknown action</button>
  <button id="btn-missing-name" type="button" data-itavern-action="delete">Missing name</button>
  <button id="btn-missing-formula" type="button" data-itavern-action="roll" data-itavern-var="rollTotal">Missing formula</button>
  <button id="btn-bad-by" type="button" data-itavern-action="inc" data-itavern-var="hp" data-itavern-by="abc">Bad by</button>
  <script>window.__pwned = 'script';</script>
</section>`;
const MODULE_ACTIONABLE_IDS = ['btn-set', 'btn-inc', 'btn-inc-default', 'btn-delete', 'btn-roll', 'btn-roll-ephemeral', 'btn-set-json', 'btn-set-bool', 'btn-set-null', 'btn-set-text', 'btn-evil', 'role-action', 'input-button'];

async function runModuleTests(moduleBase, requests) {
  const context = await browser.newContext({ viewport: { width: 1000, height: 900 }, deviceScaleFactor: 1 });
  await context.addInitScript(CAPTURE_SHADOW);
  modulePage = await context.newPage();
  modulePage.setDefaultTimeout(10000);
  modulePage.on('pageerror', (error) => modulePageErrors.push(String(error?.stack || error)));
  modulePage.on('console', (message) => { if (message.type() === 'error') moduleConsoleErrors.push(message.text()); });
  modulePage.on('request', (request) => {
    const url = request.url();
    if (url.startsWith(moduleBase) || url.startsWith('data:')) return;
    requests.push(url);
  });
  await modulePage.goto(moduleBase, { waitUntil: 'load' });
  await modulePage.waitForFunction(() => window.__safeCardReady === true);

  const clickInner = async (frameId, selector) => {
    await modulePage.evaluate(({ frameId, selector }) => {
      const root = window.__capturedShadowRoots.get(document.getElementById(frameId));
      const element = root?.querySelector(selector);
      if (!element) throw new Error('Missing element ' + selector);
      element.click();
    }, { frameId, selector });
    await modulePage.waitForTimeout(15);
  };
  const lastAction = () => modulePage.evaluate(() => window.__actions.length ? JSON.parse(JSON.stringify(window.__actions.at(-1))) : null);
  const lastKeys = () => modulePage.evaluate(() => window.__actions.length ? Object.keys(window.__actions.at(-1)).sort() : []);
  const actionCount = () => modulePage.evaluate(() => window.__actions.length);

  await step('module 1: closed frame replaces bindings on mount from initialVariables; missing values are empty with data-itavern-empty; features counted', async () => {
    const facts = await modulePage.evaluate((html) => {
      window.__actions = [];
      window.__actionWarnings = [];
      window.__pwned = undefined;
      const host = window.SafeCard.createCardFrame(html, {
        mode: 'closed',
        initialVariables: { hp: 7, 'player.name': 'Synthetic', label: '<b>bold-authored</b>' },
        onWarning: (warning) => window.__actionWarnings.push(warning),
        onAction: (spec) => { window.__actions.push(spec); },
      });
      host.id = 'frame-actions';
      document.querySelector('#stage').appendChild(host);
      const root = window.__capturedShadowRoots.get(host);
      const read = (id) => root.querySelector('#' + id);
      return {
        closed: host.shadowRoot === null,
        hp: read('hp').textContent, hpEmpty: read('hp').hasAttribute('data-itavern-empty'),
        name: read('name').textContent, nameEmpty: read('name').hasAttribute('data-itavern-empty'),
        missing: read('missing').textContent, missingEmpty: read('missing').hasAttribute('data-itavern-empty'),
        label: read('label').textContent, labelHasBold: read('label').querySelector('b') !== null,
        features: window.SafeCard.cardFrameFeatures(host),
        pending: window.__pwned ?? null,
        scripts: root.querySelectorAll('script').length,
        evilOnclick: read('btn-evil').getAttribute('onclick'),
        warnings: window.__actionWarnings.join('\n'),
        bg: getComputedStyle(root.querySelector('.act-card')).backgroundColor,
      };
    }, MODULE_ACTIONS_HTML);
    assert.equal(facts.closed, true, 'closed shadow root is not exposed through host.shadowRoot');
    assert.equal(facts.hp, '7');
    assert.equal(facts.hpEmpty, false);
    assert.equal(facts.name, 'Synthetic');
    assert.equal(facts.nameEmpty, false);
    assert.equal(facts.missing, '', 'missing variable clears authored placeholder text');
    assert.equal(facts.missingEmpty, true, 'missing variable marks data-itavern-empty');
    assert.equal(facts.label, '<b>bold-authored</b>', 'variable text is never parsed as HTML');
    assert.equal(facts.labelHasBold, false);
    assert.deepEqual(facts.features, { actions: MODULE_ACTIONABLE_IDS.length, bindings: 4 });
    assert.equal(facts.pending, null);
    assert.equal(facts.scripts, 0);
    assert.equal(facts.evilOnclick, null);
    assert.match(facts.warnings, /Stripped event-handler attributes/);
    assert.match(facts.warnings, /Removed <script>/);
    assert.equal(facts.bg, 'rgb(240, 244, 248)');
  });

  await step('module 2: set dispatches typed spec; binding changes only after updateCardVariables; delete removes the value', async () => {
    await clickInner('frame-actions', '#btn-set');
    assert.deepEqual(await lastAction(), { action: 'set', name: 'hp', value: 10 });
    assert.deepEqual(await lastKeys(), ['action', 'name', 'value']);
    const before = await modulePage.evaluate(() => {
      const root = window.__capturedShadowRoots.get(document.getElementById('frame-actions'));
      return root.querySelector('#hp').textContent;
    });
    assert.equal(before, '7', 'clicking a control never pretends variables changed before the host updates them');
    await modulePage.evaluate(() => {
      const host = document.getElementById('frame-actions');
      window.SafeCard.updateCardVariables(host, { hp: 10, 'player.name': 'Synthetic', label: '<b>bold-authored</b>' });
    });
    assert.equal(await modulePage.evaluate(() => window.__capturedShadowRoots.get(document.getElementById('frame-actions')).querySelector('#hp').textContent), '10');
    await clickInner('frame-actions', '#btn-inc-default');
    assert.deepEqual(await lastAction(), { action: 'inc', name: 'hp' });
    assert.deepEqual(await lastKeys(), ['action', 'name'], 'omitted data-itavern-by is omitted from the wire spec');
    await clickInner('frame-actions', '#btn-inc');
    assert.deepEqual(await lastAction(), { action: 'inc', name: 'hp', by: 2 });
    assert.equal(typeof (await lastAction()).by, 'number', 'by is a JSON number, never a string');
    await clickInner('frame-actions', '#btn-delete');
    assert.deepEqual(await lastAction(), { action: 'delete', name: 'player.name' });
    await modulePage.evaluate(() => {
      window.SafeCard.updateCardVariables(document.getElementById('frame-actions'), { hp: 12, label: 'kept' });
    });
    const afterDelete = await modulePage.evaluate(() => {
      const root = window.__capturedShadowRoots.get(document.getElementById('frame-actions'));
      const name = root.querySelector('#name');
      const hp = root.querySelector('#hp');
      return { name: name.textContent, nameEmpty: name.hasAttribute('data-itavern-empty'), emptyValue: name.getAttribute('data-itavern-empty'), hp: hp.textContent, missingEmpty: root.querySelector('#missing').hasAttribute('data-itavern-empty'), labelEmpty: root.querySelector('#label').hasAttribute('data-itavern-empty') };
    });
    assert.deepEqual(afterDelete, { name: '', nameEmpty: true, emptyValue: '(empty)', hp: '12', missingEmpty: true, labelEmpty: false });
  });

  await step('module 3: a real pointer click reaches a button inside the closed shadow root; nested markup targets its owning control', async () => {
    const rect = await modulePage.evaluate(() => {
      const root = window.__capturedShadowRoots.get(document.getElementById('frame-actions'));
      const button = root.querySelector('#inc-label');
      button.scrollIntoView({ block: 'center' });
      const box = button.getBoundingClientRect();
      return { x: box.left + box.width / 2, y: box.top + box.height / 2, width: box.width, height: box.height };
    });
    assert.ok(rect.width > 0 && rect.height > 0, 'button has layout');
    const before = await actionCount();
    await modulePage.mouse.click(rect.x, rect.y);
    await waitUntil(async () => (await actionCount()) === before + 1, 3000, 25, 'pointer click action');
    assert.deepEqual(await lastAction(), { action: 'inc', name: 'hp', by: 2 });
  });

  await step('module 4: roll specs keep optional variable and literal formula; set converts JSON literals to native values', async () => {
    await clickInner('frame-actions', '#btn-roll');
    assert.deepEqual(await lastAction(), { action: 'roll', name: 'rollTotal', formula: '2d6+1' });
    await clickInner('frame-actions', '#btn-roll-ephemeral');
    assert.deepEqual(await lastAction(), { action: 'roll', formula: '1d20' });
    assert.deepEqual(await lastKeys(), ['action', 'formula'], 'ephemeral roll omits name');
    await clickInner('frame-actions', '#btn-set-json');
    assert.deepEqual(await lastAction(), { action: 'set', name: 'flags', value: { ready: true, list: [1, 2] } });
    await clickInner('frame-actions', '#btn-set-bool');
    assert.deepEqual(await lastAction(), { action: 'set', name: 'flag', value: true });
    await clickInner('frame-actions', '#btn-set-null');
    assert.deepEqual(await lastAction(), { action: 'set', name: 'emptyValue', value: null });
    assert.deepEqual(await lastKeys(), ['action', 'name', 'value'], 'null set value is still present');
    await clickInner('frame-actions', '#btn-set-text');
    assert.deepEqual(await lastAction(), { action: 'set', name: 'label', value: 'Plain text' });
  });

  await step('module 5: native input buttons and role=button controls work; Enter/Space activate once each; disabled and non-button controls stay inert', async () => {
    await clickInner('frame-actions', '#input-button');
    assert.deepEqual(await lastAction(), { action: 'inc', name: 'hp', by: -1 });

    let before = await actionCount();
    await clickInner('frame-actions', '#role-action');
    assert.deepEqual(await lastAction(), { action: 'inc', name: 'hp', by: 5 });
    assert.equal(await actionCount(), before + 1);

    await modulePage.evaluate(() => window.__capturedShadowRoots.get(document.getElementById('frame-actions')).querySelector('#role-action').focus());
    before = await actionCount();
    await modulePage.keyboard.press('Enter');
    await waitUntil(async () => (await actionCount()) === before + 1, 2000, 20, 'role=button Enter');
    await waitUntil(async () => (await actionCount()) === before + 1, 80, 20, 'no duplicate after Enter');
    await modulePage.keyboard.press(' ');
    await waitUntil(async () => (await actionCount()) === before + 2, 2000, 20, 'role=button Space');
    await waitUntil(async () => (await actionCount()) === before + 2, 80, 20, 'no duplicate after Space');
    assert.deepEqual(await lastAction(), { action: 'inc', name: 'hp', by: 5 });

    await modulePage.evaluate(() => window.__capturedShadowRoots.get(document.getElementById('frame-actions')).querySelector('#btn-inc-default').focus());
    before = await actionCount();
    await modulePage.keyboard.press('Enter');
    await modulePage.keyboard.press(' ');
    await waitUntil(async () => (await actionCount()) === before + 2, 2000, 20, 'native button Enter + Space');
    await modulePage.waitForTimeout(120);
    assert.equal(await actionCount(), before + 2, 'native keyboard activation must not double-fire through the delegated keydown handler');
    assert.deepEqual(await lastAction(), { action: 'inc', name: 'hp' });

    before = await actionCount();
    await clickInner('frame-actions', '#btn-disabled');
    await clickInner('frame-actions', '#btn-aria-disabled');
    await clickInner('frame-actions', '#div-action');
    await clickInner('frame-actions', '#div-action-child');
    await clickInner('frame-actions', '#text-input-action');
    await clickInner('frame-actions', '#btn-unknown-action');
    await clickInner('frame-actions', '#btn-missing-name');
    await clickInner('frame-actions', '#btn-missing-formula');
    await clickInner('frame-actions', '#btn-bad-by');
    const link = await modulePage.evaluate(() => {
      const root = window.__capturedShadowRoots.get(document.getElementById('frame-actions'));
      const anchor = root.querySelector('#link-action');
      const event = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
      anchor.dispatchEvent(event);
      return { prevented: event.defaultPrevented, target: anchor.getAttribute('target'), rel: anchor.getAttribute('rel') };
    });
    await modulePage.waitForTimeout(80);
    assert.equal(await actionCount(), before, 'disabled, aria-disabled, non-button, unknown and malformed controls never dispatch');
    assert.equal(link.prevented, false, 'external links are never intercepted as card actions');
    assert.equal(link.target, '_blank');
  });

  await step('module 6: hostile payloads stay literal data; no script, inline handler or formula is ever evaluated', async () => {
    await clickInner('frame-actions', '#btn-evil');
    assert.deepEqual(await lastAction(), { action: 'roll', formula: "alert(window.__pwned='formula')" });
    const facts = await modulePage.evaluate(() => {
      const host = document.getElementById('frame-actions');
      const root = window.__capturedShadowRoots.get(host);
      return { pwned: window.__pwned ?? null, scripts: root.querySelectorAll('script').length, handlers: Array.from(root.querySelectorAll('*')).flatMap((el) => Array.from(el.attributes).filter((attr) => attr.name.startsWith('on')).map((attr) => attr.name)), externalUrls: root.querySelectorAll('[src^="http"]').length };
    });
    assert.equal(facts.pwned, null);
    assert.equal(facts.scripts, 0);
    assert.deepEqual(facts.handlers, []);
    assert.equal(facts.externalUrls, 0);
  });

  await step('module 7: per-frame lock blocks concurrent clicks, disables the triggering control in flight, restores it after resolve or rejection', async () => {
    await modulePage.evaluate(() => {
      window.__lockCalls = [];
      window.__lockReleases = [];
      const host = window.SafeCard.createCardFrame(`<span id="lock-value" data-itavern-text="locked">0</span>
        <button id="lock-btn" type="button" data-itavern-action="inc" data-itavern-var="locked">Lock</button>
        <button id="lock-other" type="button" data-itavern-action="delete" data-itavern-var="locked">Other</button>
        <div id="lock-role" role="button" tabindex="0" data-itavern-action="inc" data-itavern-var="locked" data-itavern-by="3">Role lock</div>`, {
        mode: 'closed',
        initialVariables: { locked: 0 },
        onAction: (spec) => { window.__lockCalls.push(spec); return new Promise((resolve) => { window.__lockReleases.push(resolve); }); },
      });
      host.id = 'frame-lock';
      document.querySelector('#stage').appendChild(host);
    });
    const lockState = () => modulePage.evaluate(() => {
      const host = document.getElementById('frame-lock');
      const root = window.__capturedShadowRoots.get(host);
      const role = root.querySelector('#lock-role');
      return {
        calls: window.__lockCalls.length,
        btnDisabled: root.querySelector('#lock-btn').hasAttribute('disabled'),
        otherDisabled: root.querySelector('#lock-other').hasAttribute('disabled'),
        roleAriaDisabled: role.getAttribute('aria-disabled'), roleBusy: role.hasAttribute('data-itavern-busy'),
        busy: root.querySelector('.lts-card-root').getAttribute('aria-busy'),
      };
    });
    await modulePage.evaluate(() => {
      const root = window.__capturedShadowRoots.get(document.getElementById('frame-lock'));
      const button = root.querySelector('#lock-btn');
      button.click();
      button.click();
      window.__doubleClickSawDisabled = button.hasAttribute('disabled');
      root.querySelector('#lock-other').click();
      root.querySelector('#lock-role').click();
    });
    await modulePage.waitForTimeout(60);
    let state = await lockState();
    assert.equal(await modulePage.evaluate(() => window.__doubleClickSawDisabled), true, 'control is disabled synchronously for the in-flight request');
    assert.equal(state.calls, 1, 'double click and other controls are ignored while one action is pending');
    assert.equal(state.btnDisabled, true);
    assert.equal(state.otherDisabled, false, 'only the triggering control is disabled');
    assert.equal(state.roleAriaDisabled, null);
    assert.equal(state.busy, 'true');

    await modulePage.evaluate(() => { window.__lockReleases.shift()(); });
    await modulePage.waitForTimeout(40);
    state = await lockState();
    assert.equal(state.btnDisabled, false, 'native control restored after action settles');
    assert.equal(state.busy, null);

    await modulePage.evaluate(() => { window.__capturedShadowRoots.get(document.getElementById('frame-lock')).querySelector('#lock-role').click(); });
    await modulePage.waitForTimeout(40);
    state = await lockState();
    assert.equal(state.calls, 2);
    assert.equal(state.btnDisabled, false);
    assert.equal(state.roleAriaDisabled, 'true', 'role=button gets aria-disabled while in flight');
    assert.equal(state.roleBusy, true);
    assert.deepEqual(await modulePage.evaluate(() => JSON.parse(JSON.stringify(window.__lockCalls.at(-1)))), { action: 'inc', name: 'locked', by: 3 });
    await modulePage.evaluate(() => { window.__lockReleases.shift()(); });
    await modulePage.waitForTimeout(40);
    state = await lockState();
    assert.equal(state.roleAriaDisabled, null, 'authored aria-disabled absence restored');
    assert.equal(state.roleBusy, false);
    assert.equal(state.busy, null);
    assert.equal(await modulePage.evaluate(() => window.__capturedShadowRoots.get(document.getElementById('frame-lock')).querySelector('#lock-value').textContent), '0', 'frame alone never mutates bound values');

    await modulePage.evaluate(() => {
      window.__rejectCalls = 0;
      const host = window.SafeCard.createCardFrame('<button id="reject-btn" type="button" data-itavern-action="delete" data-itavern-var="x">Reject</button>', {
        mode: 'closed',
        onAction: () => { window.__rejectCalls += 1; return Promise.reject(new Error('synthetic rejection')); },
      });
      host.id = 'frame-reject';
      document.querySelector('#stage').appendChild(host);
      const root = window.__capturedShadowRoots.get(host);
      root.querySelector('#reject-btn').click();
      root.querySelector('#reject-btn').click();
    });
    await modulePage.waitForTimeout(80);
    const rejection = await modulePage.evaluate(() => {
      const root = window.__capturedShadowRoots.get(document.getElementById('frame-reject'));
      const button = root.querySelector('#reject-btn');
      const before = { calls: window.__rejectCalls, disabled: button.hasAttribute('disabled'), busy: root.querySelector('.lts-card-root').getAttribute('aria-busy') };
      button.click();
      return before;
    });
    assert.deepEqual(rejection, { calls: 1, disabled: false, busy: null }, 'rejected onAction restores control and lock; next click works');
    await modulePage.waitForTimeout(60);
    assert.equal(await modulePage.evaluate(() => window.__rejectCalls), 2);
  });

  await step('module 8: updateCardVariables is textContent-only, handles primitives/missing values, and ignores non-frame hosts', async () => {
    await modulePage.evaluate(() => {
      window.__pwned = undefined;
      const host = window.SafeCard.createCardFrame(`<span id="b-label" data-itavern-text="label">x</span><span id="b-count" data-itavern-text="count">x</span><span id="b-flag" data-itavern-text="flag">x</span><span id="b-nil" data-itavern-text="nil">x</span><span id="b-obj" data-itavern-text="obj">x</span><span id="b-arr" data-itavern-text="arr">x</span>`, {
        mode: 'closed',
        initialVariables: { label: '<b>bold</b>', count: 0, flag: false, nil: null, obj: { x: 1 }, arr: [1, 2] },
      });
      host.id = 'frame-bindings';
      document.querySelector('#stage').appendChild(host);
    });
    const readBindings = () => modulePage.evaluate(() => {
      const host = document.getElementById('frame-bindings');
      const root = window.__capturedShadowRoots.get(host);
      const out = {};
      for (const name of ['label', 'count', 'flag', 'nil', 'obj', 'arr']) {
        const el = root.querySelector('#b-' + name);
        out[name] = { text: el.textContent, empty: el.hasAttribute('data-itavern-empty') };
      }
      out.htmlChildren = root.querySelector('#b-label').querySelectorAll('*').length;
      out.anyImg = root.querySelectorAll('img').length;
      out.pwned = window.__pwned ?? null;
      out.features = window.SafeCard.cardFrameFeatures(host);
      return out;
    });
    let facts = await readBindings();
    assert.deepEqual(facts.label, { text: '<b>bold</b>', empty: false });
    assert.deepEqual(facts.count, { text: '0', empty: false });
    assert.deepEqual(facts.flag, { text: 'false', empty: false });
    assert.deepEqual(facts.nil, { text: '', empty: true }, 'null is treated as missing');
    assert.deepEqual(facts.obj, { text: '', empty: true }, 'objects are not stringified into the card');
    assert.deepEqual(facts.arr, { text: '', empty: true }, 'arrays are not stringified into the card');
    assert.equal(facts.htmlChildren, 0);
    assert.deepEqual(facts.features, { actions: 0, bindings: 6 });

    await modulePage.evaluate(() => {
      window.SafeCard.updateCardVariables(document.getElementById('frame-bindings'), { label: '<img src=x onerror="window.__pwned=1">', count: 42, flag: true, nil: 'now-present' });
    });
    facts = await readBindings();
    assert.deepEqual(facts.label, { text: '<img src=x onerror="window.__pwned=1">', empty: false }, 'markup-looking values stay literal text');
    assert.equal(facts.htmlChildren, 0);
    assert.equal(facts.anyImg, 0);
    assert.equal(facts.pwned, null);
    assert.deepEqual(facts.count, { text: '42', empty: false });
    assert.deepEqual(facts.flag, { text: 'true', empty: false });
    assert.deepEqual(facts.nil, { text: 'now-present', empty: false }, 'data-itavern-empty is removed when a value appears');
    assert.deepEqual(facts.obj, { text: '', empty: true }, 'variables missing from the new map are cleared');
    assert.deepEqual(facts.arr, { text: '', empty: true });

    const guards = await modulePage.evaluate(() => {
      const host = document.getElementById('frame-bindings');
      window.SafeCard.updateCardVariables(host, null);
      let threw = false;
      try {
        window.SafeCard.updateCardVariables(document.createElement('div'), { label: 'not-a-frame' });
        window.SafeCard.updateCardVariables(null, { label: 'null-host' });
      } catch { threw = true; }
      const root = window.__capturedShadowRoots.get(host);
      return { threw, label: root.querySelector('#b-label').textContent, empty: root.querySelector('#b-label').hasAttribute('data-itavern-empty') };
    });
    assert.deepEqual(guards, { threw: false, label: '', empty: true });
  });

  await step('module 9: frames without onAction stay inert, static frames do nothing, and each frame keeps its own variables', async () => {
    await modulePage.evaluate(() => {
      const host = window.SafeCard.createCardFrame('<button id="noop-btn" type="button" data-itavern-action="delete" data-itavern-var="hp">Noop</button><span id="noop-value" data-itavern-text="hp">fallback</span>', { mode: 'closed', initialVariables: { hp: 'noop-frame' } });
      host.id = 'frame-noop';
      document.querySelector('#stage').appendChild(host);
      const staticHost = window.SafeCard.createCardFrame('<p id="static-text">Static card</p>', { mode: 'closed' });
      staticHost.id = 'frame-static';
      document.querySelector('#stage').appendChild(staticHost);
    });
    const before = await actionCount();
    await clickInner('frame-noop', '#noop-btn');
    await modulePage.waitForTimeout(50);
    assert.equal(await actionCount(), before, 'frame without onAction never calls another frame callback');
    const facts = await modulePage.evaluate(() => {
      const noopHost = document.getElementById('frame-noop');
      const noopRoot = window.__capturedShadowRoots.get(noopHost);
      window.SafeCard.updateCardVariables(noopHost, { hp: 'updated-noop' });
      const staticHost = document.getElementById('frame-static');
      window.SafeCard.updateCardVariables(staticHost, { anything: 1 });
      const actionsRoot = window.__capturedShadowRoots.get(document.getElementById('frame-actions'));
      const bindingsRoot = window.__capturedShadowRoots.get(document.getElementById('frame-bindings'));
      return {
        noopValue: noopRoot.querySelector('#noop-value').textContent,
        noopFeatures: window.SafeCard.cardFrameFeatures(noopHost),
        staticText: window.__capturedShadowRoots.get(staticHost).querySelector('#static-text').textContent,
        staticFeatures: window.SafeCard.cardFrameFeatures(staticHost),
        otherFrameHp: actionsRoot.querySelector('#hp').textContent,
        otherBindingsLabel: bindingsRoot.querySelector('#b-label').textContent,
        missingHostFeatures: window.SafeCard.cardFrameFeatures(document.createElement('div')),
      };
    });
    assert.equal(facts.noopValue, 'updated-noop');
    assert.deepEqual(facts.noopFeatures, { actions: 1, bindings: 1 });
    assert.equal(facts.staticText, 'Static card');
    assert.deepEqual(facts.staticFeatures, { actions: 0, bindings: 0 });
    assert.equal(facts.otherFrameHp, '12', 'other frames keep their own variables');
    assert.equal(facts.otherBindingsLabel, '', 'other frames were not mutated');
    assert.deepEqual(facts.missingHostFeatures, { actions: 0, bindings: 0 });
  });

  await step('module 10: module page reported no uncaught errors, console errors, or outbound requests', async () => {
    assert.deepEqual(modulePageErrors, []);
    assert.deepEqual(moduleConsoleErrors, []);
    assert.deepEqual(requests, []);
  });
}

// ---------------------------------------------------------------------------
// Part B: real app + backend E2E
// ---------------------------------------------------------------------------
const CARD_ID = 'e2e-action-card';
const APP_CARD_HTML = `<style>.syn-action-card{display:block;box-sizing:border-box;width:340px;padding:12px;background-color:rgb(24, 34, 46);color:rgb(236, 240, 244);font:14px/1.6 system-ui,sans-serif;} .syn-action-card button{display:inline-block;margin:4px 4px 0 0;padding:4px 9px;border:1px solid rgb(120, 150, 180);border-radius:4px;background-color:rgb(44, 62, 84);color:rgb(255, 255, 255);cursor:pointer;} .syn-action-card button[disabled]{opacity:0.45;}</style>
<div class="syn-action-card" data-synthetic-action-card="1">
<p>SYNTHETIC ACTION CARD</p>
<p>HP <span id="syn-hp" data-itavern-text="hp">loading</span></p>
<p>NAME <span id="syn-name" data-itavern-text="hero.name" data-itavern-empty="(empty)">loading</span></p>
<p>LAST ROLL <span id="syn-last-roll" data-itavern-text="lastRoll">loading</span></p>
<button id="syn-set" type="button" data-itavern-action="set" data-itavern-var="hp" data-itavern-value="5">Set HP 5</button>
<button id="syn-inc" type="button" data-itavern-action="inc" data-itavern-var="hp" data-itavern-by="1">Inc HP</button>
<button id="syn-name-set" type="button" data-itavern-action="set" data-itavern-var="hero.name" data-itavern-value="Synthetic Hero">Name Hero</button>
<button id="syn-roll" type="button" data-itavern-action="roll" data-itavern-var="lastRoll" data-itavern-formula="1d6">Roll d6</button>
<button id="syn-roll-ephemeral" type="button" data-itavern-action="roll" data-itavern-formula="2d6+1">Quick roll</button>
<button id="syn-delete" type="button" data-itavern-action="delete" data-itavern-var="hero.name">Delete Name</button>
<button id="syn-evil" type="button" data-itavern-action="inc" data-itavern-var="hp" data-itavern-by="1" onclick="window.__cardActionPwned='onclick'">Evil attrs</button>
<script>window.__cardActionPwned='script';</script>
</div>`;
const APP_RULES = [{
  id: 'e2e-action-card', name: 'Synthetic action card', findRegex: '/\\[\\[actioncard\\]\\]/g', replaceString: APP_CARD_HTML,
  placement: [2], markdownOnly: true, promptOnly: false, runOnEdit: false, trimStrings: [], minDepth: null, maxDepth: null, disabled: false,
}];
const APP_MESSAGES = [
  { id: 'e2e-act-u1', sequence: 1, role: 'user', text: '开始合成卡牌测试' },
  { id: 'e2e-act-a1', sequence: 2, role: 'assistant', text: '[[actioncard]]' },
];
const APP_HOST = 'article[data-message-id="e2e-act-a1"] [data-card-html-host]';

function appApi(base, pathname, options = {}) {
  return fetch(base + pathname, { ...options, headers: { 'Content-Type': 'application/json', ...(options.headers || {}) } }).then(async (res) => {
    const text = await res.text();
    let data; try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
    if (!res.ok) throw new Error(`API ${pathname} -> HTTP ${res.status}: ${text.slice(0, 400)}`);
    return data;
  });
}

async function runAppTests() {
  if (!EDGE) throw new Error('No Edge/Chromium executable found');
  if (!fs.existsSync(path.join(ROOT, 'dist', 'index.html'))) {
    appSkipped = 'dist/index.html missing (run npm run build first)';
    return;
  }
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lin-tavern-card-actions-'));
  const dataDir = path.join(tempDir, 'data');
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  backend = spawn(process.env.PYTHON || 'python', ['-m', 'backend.main', '--host', '127.0.0.1', '--port', String(port), '--data-dir', dataDir, '--site-dir', path.join(ROOT, 'dist')], {
    cwd: ROOT,
    env: { ...process.env, LIN_TAVERN_DATA_DIR: dataDir, LIN_TAVERN_AUTH_REQUIRED: '0', LIN_TAVERN_STAGE_MAINTENANCE: '0', LIN_TAVERN_CHAT_MEDIA_WORKER: '0', PYTHONIOENCODING: 'utf-8' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  backend.stdout.on('data', (chunk) => { backendLog = (backendLog + chunk).slice(-12000); });
  backend.stderr.on('data', (chunk) => { backendLog = (backendLog + chunk).slice(-12000); });
  await waitUntil(async () => { const res = await fetch(base + '/api/health'); return res.ok && (await res.json()).ok; }, 20000, 120, 'backend health');

  await appApi(base, '/api/characters', {
    method: 'POST',
    body: JSON.stringify({ id: CARD_ID, name: 'Synthetic Action Card', glyph: 'A', tone: 'paper', description: 'Synthetic fixture card with declarative actions.', extensions: { regex_scripts: APP_RULES } }),
  });
  const session = await appApi(base, '/api/sessions', { method: 'POST', body: JSON.stringify({ charId: CARD_ID, title: 'Synthetic Action Session' }) });
  for (const message of APP_MESSAGES) {
    await appApi(base, `/api/sessions/${session.id}/messages`, { method: 'POST', body: JSON.stringify({ id: message.id, sequence: message.sequence, role: message.role, candidates: [message.text], activeSwipe: 0 }) });
  }
  const actionPath = `/api/sessions/${encodeURIComponent(session.id)}/card-action`;
  const statePath = `/api/sessions/${encodeURIComponent(session.id)}/card-state`;
  const probe = await fetch(base + statePath);
  const probeBody = await probe.text();
  if ([404, 405, 501].includes(probe.status) || probe.status === 200 && /not found|unknown api|unknown endpoint/i.test(probeBody)) {
    appSkipped = `card endpoints not wired (GET ${statePath} -> HTTP ${probe.status})`;
    return;
  }
  assert.equal(probe.status, 200, `GET card-state expected 200, got ${probe.status}: ${probeBody.slice(0, 200)}`);
  const initialState = JSON.parse(probeBody);
  assert.ok(initialState && typeof initialState.chat === 'object' && initialState.chat !== null && !Array.isArray(initialState.chat), 'GET card-state returns {chat:{...}}');
  assert.deepEqual(initialState.chat, {});
  const trusted = await appApi(base, `/api/characters/${CARD_ID}/regex/trust`, { method: 'POST', body: JSON.stringify({ trusted: true, confirm: true }) });
  assert.equal(trusted.trusted, true);
  assert.equal(trusted.effective, true);

  const context = await browser.newContext({ viewport: { width: 1440, height: 1100 }, deviceScaleFactor: 1 });
  await context.addInitScript(CAPTURE_SHADOW);
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  const appPageErrors = [];
  const appConsoleErrors = [];
  const actionPosts = [];
  const stateGets = [];
  page.on('pageerror', (error) => appPageErrors.push(String(error.stack || error)));
  page.on('console', (message) => { if (message.type() === 'error') appConsoleErrors.push(message.text()); });
  page.on('request', (request) => {
    try {
      const pathname = new URL(request.url()).pathname;
      if (pathname === actionPath && request.method() === 'POST') actionPosts.push({ body: JSON.parse(request.postData() || '{}'), headers: request.headers() });
      if (pathname === statePath && request.method() === 'GET') stateGets.push(Date.now());
    } catch { /* unrelated request */ }
  });

  const gotoApp = async () => {
    await page.waitForFunction(() => window.__itavern?.app?.loaded === true && window.__itavern.session.messages.length === 2, null, { timeout: 20000 });
  };
  const cardFacts = () => page.evaluate((hostSelector) => {
    const host = document.querySelector(hostSelector);
    if (!host) return null;
    const root = window.__capturedShadowRoots.get(host);
    if (!root) return null;
    const binding = (id) => {
      const el = root.querySelector('#' + id);
      return { text: el.textContent, empty: el.hasAttribute('data-itavern-empty'), emptyValue: el.getAttribute('data-itavern-empty') };
    };
    const notice = document.querySelector('article[data-message-id="e2e-act-a1"] [data-card-action-notice]');
    const result = document.querySelector('article[data-message-id="e2e-act-a1"] [data-card-action-result]');
    return {
      closed: host.shadowRoot === null, inertAttr: host.hasAttribute('inert'), inertProp: host.inert === true,
      interactive: host.getAttribute('data-card-html-interactive'), declarative: host.getAttribute('data-card-html-declarative'),
      ariaLabel: host.getAttribute('aria-label'), role: host.getAttribute('role'),
      mountHeight: host.parentElement?.style?.height || '', hostHeight: host.getBoundingClientRect().height,
      hp: binding('syn-hp'), name: binding('syn-name'), lastRoll: binding('syn-last-roll'),
      notice: notice ? { text: notice.textContent, kind: notice.getAttribute('data-card-action-notice-kind'), title: notice.getAttribute('title') || '' } : null,
      result: result ? result.textContent : null,
      failed: Boolean(document.querySelector('article[data-message-id="e2e-act-a1"] [data-card-html-failed]')),
      rootText: root.textContent, scripts: root.querySelectorAll('script').length,
      handlers: Array.from(root.querySelectorAll('*')).flatMap((el) => Array.from(el.attributes).filter((attr) => attr.name.startsWith('on')).map((attr) => attr.name)),
      bg: getComputedStyle(root.querySelector('.syn-action-card')).backgroundColor,
      pwned: window.__cardActionPwned ?? null,
      buttons: Object.fromEntries(['syn-set', 'syn-inc', 'syn-roll', 'syn-evil'].map((id) => { const b = root.querySelector('#' + id); return [id, { disabledAttr: b.hasAttribute('disabled'), disabledProp: b.disabled === true }]; })),
    };
  }, APP_HOST);
  const waitCard = async (predicate, label, timeout = 12000) => {
    let last = null;
    await waitUntil(async () => { last = await cardFacts(); return !!last && predicate(last); }, timeout, 80, label);
    return last;
  };
  const clickCard = async (id) => {
    await page.evaluate(({ hostSelector, id }) => {
      const host = document.querySelector(hostSelector);
      const root = window.__capturedShadowRoots.get(host);
      const button = root?.querySelector('#' + id);
      if (!button) throw new Error('Missing card button ' + id);
      button.click();
    }, { hostSelector: APP_HOST, id });
  };
  const serverChat = async () => (await appApi(base, statePath)).chat;
  const lastPost = () => actionPosts.at(-1)?.body ?? null;
  const keysOfLast = () => Object.keys(lastPost() || {}).sort();

  await page.goto(base + '/', { waitUntil: 'domcontentloaded' });
  await gotoApp();
  await page.evaluate(async () => {
    const store = window.__itavern.settings;
    store.updatePref('htmlRender', true);
    await store.saveNow();
  });
  await page.waitForFunction(() => window.__itavern.settings.prefs.htmlRender === true);
  await waitUntil(() => page.evaluate((selector) => !!document.querySelector(selector), APP_HOST), 15000, 100, 'card host mounted');
  await waitCard((facts) => facts.interactive === '1', 'card state loaded and interactive');

  await step('app 1: trusted synthetic card mounts in a closed shadow root; chat state loads, bindings populate, inert removed, scripts/handlers stripped', async () => {
    const facts = await cardFacts();
    assert.equal(facts.closed, true, 'host.shadowRoot stays null');
    assert.equal(facts.inertAttr, false, 'inert attribute removed only after state loaded');
    assert.equal(facts.inertProp, false);
    assert.equal(facts.interactive, '1');
    assert.equal(facts.declarative, 'actions');
    assert.equal(facts.ariaLabel, '角色卡交互内容');
    assert.equal(facts.role, 'group');
    assert.equal(facts.failed, false);
    assert.equal(facts.notice, null);
    assert.deepEqual(facts.hp, { text: '', empty: true, emptyValue: '' }, 'missing value marks data-itavern-empty');
    assert.deepEqual(facts.name, { text: '', empty: true, emptyValue: '(empty)' }, 'authored empty hint is kept');
    assert.deepEqual(facts.lastRoll, { text: '', empty: true, emptyValue: '' });
    assert.ok(facts.rootText.includes('SYNTHETIC ACTION CARD'));
    assert.equal(facts.scripts, 0);
    assert.deepEqual(facts.handlers, []);
    assert.equal(facts.pwned, null);
    assert.equal(facts.bg, 'rgb(24, 34, 46)');
    assert.ok(facts.hostHeight > 150 && facts.mountHeight.endsWith('px'), `card auto-sized (${facts.hostHeight}/${facts.mountHeight})`);
    assert.ok(stateGets.length >= 1, 'GET card-state issued on mount');
    assert.equal(actionPosts.length, 0, 'mount never POSTs actions');
  });

  await step('app 2: set POSTs {action:"set",name,value:5} as a number; binding changes only from server variables', async () => {
    await clickCard('syn-set');
    await waitCard((facts) => facts.hp.text === '5' && facts.hp.empty === false, 'hp binding becomes 5');
    assert.deepEqual(actionPosts[0].body, { action: 'set', name: 'hp', value: 5 });
    assert.deepEqual(keysOfLast(), ['action', 'name', 'value']);
    assert.equal(typeof lastPost().value, 'number');
    assert.deepEqual(await serverChat(), { hp: 5 });
    const facts = await cardFacts();
    assert.equal(facts.notice, null);
    assert.equal(facts.result, null);
    const cookie = await page.evaluate(() => document.cookie.split('; ').find((part) => part.startsWith('lin_csrf=')) || '');
    assert.equal(actionPosts[0].headers['content-type'], 'application/json');
    if (cookie) assert.equal(actionPosts[0].headers['x-csrf-token'], decodeURIComponent(cookie.slice('lin_csrf='.length)), 'POST carries the existing CSRF header');
  });

  await step('app 3: inc sends numeric by:1; server increments and returns the full map', async () => {
    const before = actionPosts.length;
    await clickCard('syn-inc');
    await waitCard((facts) => facts.hp.text === '6', 'hp binding becomes 6');
    assert.equal(actionPosts.length, before + 1);
    assert.deepEqual(lastPost(), { action: 'inc', name: 'hp', by: 1 });
    assert.deepEqual(keysOfLast(), ['action', 'by', 'name']);
    assert.equal(typeof lastPost().by, 'number');
    assert.deepEqual(await serverChat(), { hp: 6 });
  });

  await step('app 4: set text value then delete clears the binding and shows data-itavern-empty', async () => {
    await clickCard('syn-name-set');
    await waitCard((facts) => facts.name.text === 'Synthetic Hero' && facts.name.empty === false, 'name binding set');
    assert.deepEqual(lastPost(), { action: 'set', name: 'hero.name', value: 'Synthetic Hero' });
    assert.deepEqual(await serverChat(), { hp: 6, 'hero.name': 'Synthetic Hero' });
    await clickCard('syn-delete');
    await waitCard((facts) => facts.name.text === '' && facts.name.empty === true, 'name binding cleared');
    assert.deepEqual(lastPost(), { action: 'delete', name: 'hero.name' });
    assert.deepEqual(await serverChat(), { hp: 6 });
    assert.equal((await cardFacts()).name.emptyValue, '(empty)');
  });

  await step('app 5: named roll stores its total and displays result plus binding; ephemeral roll only shows a transient result', async () => {
    await clickCard('syn-roll');
    const rolled = await waitCard((facts) => /^[1-6]$/.test(facts.lastRoll.text) && facts.result === `掷骰结果：${facts.lastRoll.text}`, 'named roll result');
    const namedTotal = Number(rolled.lastRoll.text);
    assert.deepEqual(lastPost(), { action: 'roll', name: 'lastRoll', formula: '1d6' });
    assert.deepEqual(keysOfLast(), ['action', 'formula', 'name']);
    assert.deepEqual(await serverChat(), { hp: 6, lastRoll: namedTotal });

    const before = actionPosts.length;
    const [quickResponse] = await Promise.all([
      page.waitForResponse((response) => response.url().includes(actionPath) && response.request().method() === 'POST'),
      clickCard('syn-roll-ephemeral'),
    ]);
    assert.equal(quickResponse.status(), 200);
    const quickBody = await quickResponse.json();
    assert.ok(Number.isInteger(quickBody.result) && quickBody.result >= 3 && quickBody.result <= 13, `2d6+1 in range, got ${quickBody.result}`);
    const quick = await waitCard((facts) => facts.result === `掷骰结果：${quickBody.result}`, 'ephemeral roll result notice');
    assert.equal(quick.lastRoll.text, String(namedTotal), 'ephemeral roll does not overwrite a variable binding');
    assert.equal(actionPosts.length, before + 1);
    assert.deepEqual(lastPost(), { action: 'roll', formula: '2d6+1' });
    assert.deepEqual(keysOfLast(), ['action', 'formula'], 'ephemeral roll omits name');
    assert.deepEqual(await serverChat(), { hp: 6, lastRoll: namedTotal }, 'ephemeral result is not persisted in chat variables');
  });

  await step('app 6: inline onclick never runs; declarative action on the same button still works', async () => {
    const before = actionPosts.length;
    await clickCard('syn-evil');
    await waitCard((facts) => facts.hp.text === '7', 'hp binding becomes 7');
    assert.equal(actionPosts.length, before + 1);
    assert.deepEqual(lastPost(), { action: 'inc', name: 'hp', by: 1 });
    const facts = await cardFacts();
    assert.equal(facts.pwned, null);
    assert.equal(facts.scripts, 0);
    assert.deepEqual(facts.handlers, []);
    assert.deepEqual(await serverChat(), { hp: 7, lastRoll: Number(facts.lastRoll.text) });
  });

  let persistedRoll = 0;
  await step('app 7: reload restores persisted chat variables from GET card-state without replaying actions', async () => {
    const postsBeforeReload = actionPosts.length;
    const getsBeforeReload = stateGets.length;
    await page.reload({ waitUntil: 'domcontentloaded' });
    await gotoApp();
    const facts = await waitCard((loaded) => loaded.interactive === '1' && loaded.hp.text === '7', 'persisted variables after reload');
    persistedRoll = Number(facts.lastRoll.text);
    assert.ok(persistedRoll >= 1 && persistedRoll <= 6);
    assert.deepEqual(facts.name, { text: '', empty: true, emptyValue: '(empty)' }, 'authored empty hint survives value -> missing transition');
    assert.equal(facts.notice, null);
    assert.equal(facts.pwned, null);
    assert.equal(actionPosts.length, postsBeforeReload, 'reload performs no action POST');
    assert.ok(stateGets.length > getsBeforeReload, 'reload fetches fresh state via GET');
  });

  await step('app 8: per-card lock disables triggering control in flight, ignores concurrent clicks, sends exactly one POST and restores control', async () => {
    let delayed = 0;
    await page.route('**/api/sessions/*/card-action', async (route) => {
      delayed += 1;
      await sleep(450);
      try { await route.continue(); } catch { /* page may have moved on during teardown */ }
    });
    const before = actionPosts.length;
    const immediate = await page.evaluate(({ hostSelector }) => {
      const root = window.__capturedShadowRoots.get(document.querySelector(hostSelector));
      const inc = root.querySelector('#syn-inc');
      const evil = root.querySelector('#syn-evil');
      inc.click();
      inc.click();
      evil.click();
      return { incDisabled: inc.hasAttribute('disabled'), incDisabledProp: inc.disabled === true, evilDisabled: evil.hasAttribute('disabled'), ariaBusy: root.querySelector('.lts-card-root').getAttribute('aria-busy') };
    }, { hostSelector: APP_HOST });
    assert.deepEqual(immediate, { incDisabled: true, incDisabledProp: true, evilDisabled: false, ariaBusy: 'true' }, 'triggering control is disabled synchronously; other controls stay visually enabled but locked');
    await waitCard((facts) => facts.hp.text === '8', 'single increment applied');
    await sleep(700);
    assert.equal(delayed, 1, 'only one delayed POST reached the route');
    assert.equal(actionPosts.length, before + 1, 'double click and concurrent control clicks were ignored');
    assert.deepEqual(lastPost(), { action: 'inc', name: 'hp', by: 1 });
    assert.deepEqual(await serverChat(), { hp: 8, lastRoll: persistedRoll });
    const facts = await cardFacts();
    assert.deepEqual(facts.buttons['syn-inc'], { disabledAttr: false, disabledProp: false }, 'control restored after response');
    await page.unroute('**/api/sessions/*/card-action');
  });

  await step('app 9: failed POST (HTTP 500) shows compact error, never changes bindings, restores control; retry succeeds', async () => {
    let failNext = true;
    await page.route('**/api/sessions/*/card-action', async (route) => {
      if (failNext) {
        failNext = false;
        await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'synthetic failure' }) });
        return;
      }
      try { await route.continue(); } catch { /* ignore */ }
    });
    const before = actionPosts.length;
    await clickCard('syn-inc');
    const failed = await waitCard((facts) => facts.notice !== null && facts.notice.kind === 'error' && facts.notice.text === '卡片操作未生效', 'POST failure notice');
    assert.equal(actionPosts.length, before + 1);
    assert.ok(failed.notice.title.includes('synthetic failure') && failed.notice.title.includes('500'), 'notice title carries safe error detail: ' + failed.notice.title);
    assert.equal(failed.hp.text, '8', 'binding unchanged on failed action');
    assert.equal(failed.interactive, '1', 'card remains interactive after recoverable failure');
    assert.equal(failed.inertAttr, false);
    assert.deepEqual(failed.buttons['syn-inc'], { disabledAttr: false, disabledProp: false });
    assert.deepEqual(await serverChat(), { hp: 8, lastRoll: persistedRoll }, 'backend state unchanged');

    await clickCard('syn-inc');
    const recovered = await waitCard((facts) => facts.hp.text === '9' && facts.notice === null, 'retry succeeds and clears notice');
    assert.equal(recovered.interactive, '1');
    assert.deepEqual(lastPost(), { action: 'inc', name: 'hp', by: 1 });
    assert.deepEqual(await serverChat(), { hp: 9, lastRoll: persistedRoll });
    await page.unroute('**/api/sessions/*/card-action');
  });

  await step('app 10: GET card-state 404 keeps the static card rendered, shows compact notice, host stays inert, no action POST is possible', async () => {
    await page.route('**/api/sessions/*/card-state', async (route) => {
      await route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'synthetic unavailable' }) });
    });
    const actionsBefore = actionPosts.length;
    await page.reload({ waitUntil: 'domcontentloaded' });
    await gotoApp();
    await waitUntil(() => page.evaluate((selector) => !!document.querySelector(selector), APP_HOST), 15000, 100, 'card host mounted on 404');
    const facts = await waitCard((loaded) => loaded.notice !== null && loaded.notice.kind === 'unavailable', 'GET 404 notice');
    assert.equal(facts.closed, true);
    assert.equal(facts.inertAttr, true, 'host remains inert when state is unavailable');
    assert.equal(facts.inertProp, true);
    assert.equal(facts.interactive, null, 'never marked interactive after failed state load');
    assert.equal(facts.declarative, 'actions');
    assert.equal(facts.notice.text, '卡片交互暂不可用');
    assert.ok(facts.notice.title.includes('404') && facts.notice.title.includes('synthetic unavailable'), 'notice title exposes error: ' + facts.notice.title);
    assert.equal(facts.failed, false, 'static sanitized content still renders');
    assert.ok(facts.rootText.includes('SYNTHETIC ACTION CARD'));
    assert.equal(facts.bg, 'rgb(24, 34, 46)');
    assert.deepEqual(facts.hp, { text: '', empty: true, emptyValue: '' }, 'bindings stay empty on failed state load');
    assert.ok(facts.hostHeight > 150);
    await page.evaluate(({ hostSelector }) => {
      const root = window.__capturedShadowRoots.get(document.querySelector(hostSelector));
      root.querySelector('#syn-set').click();
      root.querySelector('#syn-inc').click();
    }, { hostSelector: APP_HOST });
    await sleep(350);
    assert.equal(actionPosts.length, actionsBefore, 'no POST issued while state is unavailable');
    assert.deepEqual(await serverChat(), { hp: 9, lastRoll: persistedRoll }, 'stored state untouched by inert card');

    await page.unroute('**/api/sessions/*/card-state');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await gotoApp();
    const recovered = await waitCard((loaded) => loaded.interactive === '1' && loaded.hp.text === '9', 'recovered after route restored', 15000);
    assert.equal(recovered.notice, null);
    assert.equal(recovered.inertAttr, false);
  });

  await step('app 11: real app reported no uncaught page errors and no unexpected console errors', async () => {
    assert.deepEqual(appPageErrors, []);
    const relevant = appConsoleErrors.filter((line) => !/Failed to load resource: the server responded with a status of (404|500)/i.test(line));
    assert.deepEqual(relevant, []);
  });
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------
const MODULE_HARNESS = [
  '<!doctype html><html><head><meta charset="utf-8"><title>Declarative card actions synthetic fixture</title>',
  '<link rel="icon" href="data:,">',
  '<style>body { margin: 24px; font-family: Georgia, serif; color: rgb(17, 24, 39); background: rgb(248, 250, 252); }</style>',
  '</head><body><h1>Declarative card actions synthetic fixture</h1><p id="outside-probe">Host content</p><div id="stage"></div>',
  '<script type="module">',
  "import { sanitizeCardDocument, createCardFrame, updateCardVariables, cardFrameFeatures } from './safeCardHtml.mjs';",
  'window.SafeCard = Object.freeze({ sanitizeCardDocument, createCardFrame, updateCardVariables, cardFrameFeatures });',
  'window.__safeCardReady = true;',
  '</script></body></html>',
].join('\n');

try {
  if (!EDGE) throw new Error('No Edge/Chromium executable found. Set BROWSER_PATH.');
  const cssModule = transpile(fs.readFileSync(path.join(ROOT, 'src/utils/safeCardCss.ts'), 'utf8'), 'safeCardCss.ts');
  let htmlModule = transpile(fs.readFileSync(path.join(ROOT, 'src/utils/safeCardHtml.ts'), 'utf8'), 'safeCardHtml.ts');
  htmlModule = htmlModule.replace(/(from\s+['"])\.\/safeCardCss(['"])/, '$1./safeCardCss.mjs$2');
  assert.equal(htmlModule.includes('./safeCardCss.mjs'), true, 'transpiled HTML module points at served CSS module');

  moduleServer = http.createServer((req, res) => {
    let pathname = '/';
    try { pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname; } catch { pathname = ''; }
    if (pathname === '/' || pathname === '/harness.html') send(res, 200, 'text/html; charset=utf-8', MODULE_HARNESS);
    else if (pathname === '/safeCardHtml.mjs') send(res, 200, 'text/javascript; charset=utf-8', htmlModule);
    else if (pathname === '/safeCardCss.mjs') send(res, 200, 'text/javascript; charset=utf-8', cssModule);
    else send(res, 404, 'text/plain; charset=utf-8', 'not found');
  });
  await listen(moduleServer);
  moduleServer.unref?.();
  const moduleBase = `http://127.0.0.1:${moduleServer.address().port}/`;
  const outbound = [];

  browser = await chromium.launch({ executablePath: EDGE, headless: true, args: ['--disable-gpu', '--disable-background-networking'] });
  console.log('\nDeclarative card actions - Part A: bundled module, real Edge, synthetic fixtures');
  await runModuleTests(moduleBase, outbound);

  console.log('\nDeclarative card actions - Part B: real app + backend, synthetic fixture');
  await runAppTests();
  if (appSkipped) {
    skippedAppTests = 11;
    console.log(`  SKIP app E2E: ${appSkipped}`);
  }
} catch (error) {
  results.push({ name: 'test harness', ok: false });
  failures.push('test harness: ' + (error?.stack || error));
  console.error(error?.stack || error);
} finally {
  if (browser) await browser.close().catch(() => {});
  if (moduleServer) await new Promise((resolve) => moduleServer.close(resolve));
  if (backend) { try { backend.kill(); } catch { /* ignore */ } }
  if (backend) await sleep(250);
  if (tempDir) { try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* best-effort temp cleanup on Windows */ } }
}

const moduleTotal = results.length - moduleResultsStart;
const moduleFailed = results.slice(moduleResultsStart).filter((item) => !item.ok);
console.log(`\ncard-actions E2E: ${results.length - failures.length}/${results.length} executed checks passed, ${failures.length} failure(s)` + (skippedAppTests ? `, app E2E skipped (${skippedAppTests} checks): ${appSkipped}` : ''));
if (failures.length) {
  console.error('Failed: ' + failures.join('; '));
  if (backendLog) console.error('--- backend log tail ---\n' + backendLog.slice(-3500));
  process.exitCode = 1;
} else if (moduleTotal === 0 || moduleFailed.length) {
  process.exitCode = 1;
}
