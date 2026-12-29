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

  // -----------------------------------------------------------------------
  // Declarative model controls and safe conditions (synthetic fixtures).
  // -----------------------------------------------------------------------
  const MODULE_CONDITIONS_HTML = `<style>.cond-force { display: block !important; }</style>
<section id="cond-root">
  <p id="c-show" data-itavern-show-if="hp > 0">show-positive</p>
  <p id="c-hide" data-itavern-hide-if="state === 'dead'">hide-dead</p>
  <p id="c-not" data-itavern-show-if="!flag">not-flag</p>
  <p id="c-bare" data-itavern-show-if="hp">bare-hp</p>
  <p id="c-missing" data-itavern-show-if="missingVar">missing</p>
  <p id="c-hide-missing" data-itavern-hide-if="missingVar">hide-missing</p>
  <p id="c-numstr" data-itavern-show-if="hpText >= 10">numstr</p>
  <p id="c-loose" data-itavern-show-if="hpText == 10">loose</p>
  <p id="c-strict" data-itavern-show-if="hpText === 10">strict</p>
  <p id="c-nonnum" data-itavern-show-if="word > 0">nonnum</p>
  <p id="c-null" data-itavern-show-if="nothing === null">strict-null</p>
  <p id="c-null-ge" data-itavern-show-if="nothing >= 0">null-ge</p>
  <p id="c-bool" data-itavern-hide-if="flag === true">hide-flag</p>
  <p id="c-false" data-itavern-show-if="flag === false">is-false</p>
  <p id="c-not-cmp" data-itavern-show-if="!hp > 0">not-cmp</p>
  <p id="c-authored" hidden data-itavern-show-if="hp > 0">authored-hidden</p>
  <p id="c-both" data-itavern-show-if="hp > 0" data-itavern-hide-if="flag === true">both</p>
  <p id="c-force" class="cond-force" data-itavern-show-if="hp < 0">force-visible</p>
</section>`;
  const MODULE_MODELS_HTML = `<style>.fm-root { display: block; }</style>
<section id="fm-root" class="fm-root">
  <p>Title <span id="fm-title-text" data-itavern-text="title">fallback</span></p>
  <input id="fm-text" type="text" data-itavern-model="title" value="authored title">
  <textarea id="fm-note" data-itavern-model="note">authored note</textarea>
  <input id="fm-num" type="number" data-itavern-model="level" value="1">
  <input id="fm-range" type="range" min="0" max="100" step="5" data-itavern-model="volume" value="20">
  <input id="fm-check" type="checkbox" data-itavern-model="ready" checked>
  <input id="fm-radio-a" type="radio" name="stance" value="open" data-itavern-model="stance">
  <input id="fm-radio-b" type="radio" name="stance" value="guard" data-itavern-model="stance">
  <select id="fm-select" data-itavern-model="stanceSelect"><option value="a">Alpha</option><option value="b">Beta</option></select>
  <button id="fm-action" type="button" data-itavern-action="inc" data-itavern-var="level" data-itavern-by="1">Inc</button>
  <input id="fm-disabled" type="text" disabled data-itavern-model="locked" value="locked-authored">
  <input id="fm-readonly" type="text" readonly data-itavern-model="readonlyVar" value="readonly-authored">
  <input id="fm-unsupported" type="color" data-itavern-model="colorVar" value="#112233">
  <select id="fm-multi" multiple data-itavern-model="multiVar"><option value="x" selected>X</option><option value="y">Y</option></select>
</section>`;

  await step('module 11: safe conditions evaluate show-if/hide-if, negation, coercion, missing vars, authored hidden and CSS guard', async () => {
    await modulePage.evaluate((html) => {
      const host = window.SafeCard.createCardFrame(html, {
        mode: 'closed',
        initialVariables: { hp: 5, hpText: '10', state: 'alive', flag: false, word: 'abc', nothing: null },
      });
      host.id = 'frame-conditions';
      document.querySelector('#stage').appendChild(host);
    }, MODULE_CONDITIONS_HTML);
    const readConditions = () => modulePage.evaluate(() => {
      const host = document.getElementById('frame-conditions');
      const root = window.__capturedShadowRoots.get(host);
      const out = {};
      for (const element of root.querySelectorAll('#cond-root [id]')) {
        out[element.id] = {
          hidden: element.hasAttribute('hidden'),
          marker: element.getAttribute('data-itavern-condition-hidden'),
          display: getComputedStyle(element).display,
        };
      }
      out.features = window.SafeCard.cardFrameFeatures(host);
      return out;
    });
    const expectShown = (facts, ids) => {
      for (const id of ids) {
        assert.equal(facts[id].hidden, false, `${id} should be visible`);
        assert.equal(facts[id].marker, null, `${id} should not carry the condition marker`);
        assert.notEqual(facts[id].display, 'none', `${id} computed display must not be none`);
      }
    };
    const expectHidden = (facts, ids) => {
      for (const id of ids) {
        assert.equal(facts[id].hidden, true, `${id} should be hidden`);
        assert.equal(facts[id].marker, '1', `${id} should carry the condition marker`);
        assert.equal(facts[id].display, 'none', `${id} computed display must be none`);
      }
    };
    let facts = await readConditions();
    expectShown(facts, ['c-show', 'c-hide', 'c-not', 'c-bare', 'c-hide-missing', 'c-numstr', 'c-loose', 'c-null', 'c-bool', 'c-false', 'c-both']);
    expectHidden(facts, ['c-missing', 'c-strict', 'c-nonnum', 'c-null-ge', 'c-not-cmp', 'c-force']);
    assert.deepEqual(facts['c-authored'], { hidden: true, marker: null, display: 'none' }, 'authored hidden is preserved when show-if is true');
    assert.deepEqual(facts.features, { actions: 0, bindings: 0 }, 'conditions alone do not claim model/action features');

    await modulePage.evaluate(() => {
      window.SafeCard.updateCardVariables(document.getElementById('frame-conditions'), { hp: 0, hpText: '9', state: 'dead', flag: true, word: 'abc', nothing: null });
    });
    facts = await readConditions();
    expectShown(facts, ['c-hide-missing', 'c-null', 'c-not-cmp']);
    expectHidden(facts, ['c-show', 'c-hide', 'c-not', 'c-bare', 'c-missing', 'c-numstr', 'c-loose', 'c-strict', 'c-nonnum', 'c-null-ge', 'c-bool', 'c-false', 'c-both', 'c-force', 'c-authored']);

    await modulePage.evaluate(() => {
      window.SafeCard.updateCardVariables(document.getElementById('frame-conditions'), { hp: 3, hpText: '3', state: 'alive', flag: false, word: 'abc', nothing: null });
    });
    facts = await readConditions();
    expectShown(facts, ['c-show', 'c-hide', 'c-not', 'c-bare', 'c-hide-missing', 'c-null', 'c-bool', 'c-false', 'c-both']);
    expectHidden(facts, ['c-not-cmp', 'c-force']);
    assert.deepEqual(facts['c-authored'], { hidden: true, marker: null, display: 'none' }, 'original hidden state is restored, not cleared, after conditions flip');
    assert.equal(facts['c-force'].display, 'none', 'shadow guard beats an authored !important display rule');
  });

  await step('module 12: invalid or injected conditions stay visible, never execute, and emit one bounded warning', async () => {
    const invalidExpressions = [
      '1;alert(1)', 'alert(1)', 'hp > 0 && hp < 10', '(hp > 0)', 'hp + 1 > 0',
      "state === 'dead' || true", 'hp = 1', 'state === dead', '!!flag', `state === '${'x'.repeat(129)}'`,
      'hp > 1e999', '', 'window.__pwned = 1', "eval('window.__pwned=1')", "Function('window.__pwned=1')()",
    ];
    const invalidMarkup = Array.from({ length: 30 }, (_, index) => {
      const attr = index % 2 === 0 ? 'data-itavern-show-if' : 'data-itavern-hide-if';
      return `<p id="bad-${index}" ${attr}="${invalidExpressions[index % invalidExpressions.length]}">bad-${index}</p>`;
    }).join('\n');
    const html = `<section id="bad-root">${invalidMarkup}
      <p id="bad-valid" data-itavern-show-if="hp > 0">valid-neighbor</p>
      <p id="bad-global" data-itavern-show-if="window.__pwned">global-is-just-a-variable-name</p>
    </section>`;
    const facts = await modulePage.evaluate(({ html }) => {
      window.__pwned = undefined;
      window.__invalidActionCalls = 0;
      const warnings = [];
      const result = window.SafeCard.sanitizeCardDocument(html);
      const host = window.SafeCard.createCardFrame(html, {
        mode: 'closed',
        initialVariables: { hp: 5 },
        onWarning: (warning) => warnings.push(warning),
        onAction: () => { window.__invalidActionCalls += 1; },
      });
      host.id = 'frame-invalid-conditions';
      document.querySelector('#stage').appendChild(host);
      const root = window.__capturedShadowRoots.get(host);
      const readBad = () => Array.from({ length: 30 }, (_, index) => {
        const element = root.querySelector('#bad-' + index);
        return { hidden: element.hasAttribute('hidden'), display: getComputedStyle(element).display };
      });
      const first = readBad();
      window.SafeCard.updateCardVariables(host, { hp: 7, state: 'dead' });
      const second = readBad();
      const validAfter = { hidden: root.querySelector('#bad-valid').hasAttribute('hidden'), display: getComputedStyle(root.querySelector('#bad-valid')).display };
      window.SafeCard.updateCardVariables(host, { hp: 0 });
      return {
        warnings, resultWarnings: result.warnings, first, second, validAfter,
        validFinalHidden: root.querySelector('#bad-valid').hasAttribute('hidden'),
        globalHidden: root.querySelector('#bad-global').hasAttribute('hidden'),
        pwned: window.__pwned ?? null,
        actionCalls: window.__invalidActionCalls,
        scripts: root.querySelectorAll('script').length,
      };
    }, { html });
    assert.equal(facts.first.some((item) => item.hidden || item.display === 'none'), false, 'every invalid condition keeps its element visible on mount');
    assert.equal(facts.second.some((item) => item.hidden || item.display === 'none'), false, 'invalid conditions never hide elements on later updates either');
    assert.deepEqual(facts.validAfter, { hidden: false, display: 'block' }, 'a valid neighboring condition still works');
    assert.equal(facts.validFinalHidden, true);
    assert.equal(facts.globalHidden, true, 'bare window.__pwned is a variable lookup, not global window access');
    assert.equal(facts.pwned, null, 'no injected expression ran');
    assert.equal(facts.actionCalls, 0, 'conditions never dispatch actions');
    assert.equal(facts.scripts, 0);
    assert.equal(facts.resultWarnings.length, 1, 'all invalid conditions are summarized into one warning line');
    assert.deepEqual(facts.warnings, facts.resultWarnings);
    assert.match(facts.resultWarnings[0], /Ignored invalid declarative card condition/);
    assert.match(facts.resultWarnings[0], /\(x30\)/);
  });

  await step('module 13: model controls sync from initial/updated variables, count as features, ignore unsupported controls, and never self-submit', async () => {
    await modulePage.evaluate((html) => {
      window.__syncCalls = [];
      window.__syncErrors = [];
      window.__pwned = undefined;
      const host = window.SafeCard.createCardFrame(html, {
        mode: 'closed',
        initialVariables: {
          title: 'Synthetic <b>title</b>', note: 'Line <b>not html</b>', level: 5, volume: 35,
          ready: true, stance: 'guard', stanceSelect: 'b', locked: 'changed-by-server', readonlyVar: 'changed', colorVar: 'changed', multiVar: 'changed',
        },
        onModelError: (message) => window.__syncErrors.push(message),
        onAction: (spec) => { window.__syncCalls.push(spec); },
      });
      host.id = 'frame-models';
      document.querySelector('#stage').appendChild(host);
    }, MODULE_MODELS_HTML);
    const readModels = () => modulePage.evaluate(() => {
      const host = document.getElementById('frame-models');
      const root = window.__capturedShadowRoots.get(host);
      const el = (id) => root.querySelector('#' + id);
      return {
        features: window.SafeCard.cardFrameFeatures(host),
        calls: window.__syncCalls.length, errors: window.__syncErrors.length,
        titleText: el('fm-title-text').textContent, text: el('fm-text').value,
        note: el('fm-note').value, noteChildren: el('fm-note').children.length,
        number: el('fm-num').value, range: el('fm-range').value, checkbox: el('fm-check').checked,
        radioA: el('fm-radio-a').checked, radioB: el('fm-radio-b').checked, select: el('fm-select').value,
        disabled: el('fm-disabled').value, readonly: el('fm-readonly').value,
        unsupported: el('fm-unsupported').value, multi: Array.from(el('fm-multi').selectedOptions).map((option) => option.value),
        images: root.querySelectorAll('img').length, pwned: window.__pwned ?? null,
      };
    });
    let facts = await readModels();
    assert.deepEqual(facts.features, { actions: 1, bindings: 1, models: 8 }, '8 editable model controls are counted; disabled/readonly/unsupported/multiple controls are ignored');
    assert.equal(facts.calls, 0);
    assert.equal(facts.errors, 0);
    assert.equal(facts.titleText, 'Synthetic <b>title</b>');
    assert.equal(facts.text, 'Synthetic <b>title</b>');
    assert.equal(facts.note, 'Line <b>not html</b>');
    assert.equal(facts.noteChildren, 0, 'textarea values are never parsed as HTML');
    assert.equal(facts.number, '5');
    assert.equal(facts.range, '35');
    assert.equal(facts.checkbox, true);
    assert.deepEqual([facts.radioA, facts.radioB], [false, true], 'only the radio matching the server value is checked');
    assert.equal(facts.select, 'b');
    assert.equal(facts.disabled, 'locked-authored', 'authored disabled controls are not modeled');
    assert.equal(facts.readonly, 'readonly-authored', 'authored readonly controls are not modeled');
    assert.equal(facts.unsupported, '#112233');
    assert.deepEqual(facts.multi, ['x'], 'multiple select stays authored and is not modeled');

    await modulePage.evaluate(() => {
      window.SafeCard.updateCardVariables(document.getElementById('frame-models'), {
        title: 'Updated <img src=x onerror="window.__pwned=1">', note: 'N2', level: 9, volume: 60,
        ready: false, stance: 'open', stanceSelect: 'a',
      });
    });
    facts = await readModels();
    assert.equal(facts.titleText, 'Updated <img src=x onerror="window.__pwned=1">');
    assert.equal(facts.text, 'Updated <img src=x onerror="window.__pwned=1">');
    assert.equal(facts.note, 'N2');
    assert.equal(facts.number, '9');
    assert.equal(facts.range, '60');
    assert.equal(facts.checkbox, false);
    assert.deepEqual([facts.radioA, facts.radioB], [true, false]);
    assert.equal(facts.select, 'a');
    assert.equal(facts.images, 0);
    assert.equal(facts.pwned, null);
    assert.equal(facts.calls, 0, 'programmatic updates do not submit actions');
    assert.equal(facts.errors, 0);

    await modulePage.evaluate(() => { window.SafeCard.updateCardVariables(document.getElementById('frame-models'), {}); });
    facts = await readModels();
    assert.equal(facts.titleText, '');
    assert.equal(facts.text, '');
    assert.equal(facts.note, '');
    assert.equal(facts.number, '');
    assert.equal(facts.checkbox, false);
    assert.deepEqual([facts.radioA, facts.radioB], [false, false]);
    assert.equal(facts.select, '');
    assert.notEqual(facts.range, '60');
    assert.ok(Number.isFinite(Number(facts.range)), 'range always holds a native numeric value');
    assert.equal(facts.disabled, 'locked-authored');
    assert.equal(facts.readonly, 'readonly-authored');
    assert.deepEqual(facts.multi, ['x']);
    assert.equal(facts.calls, 0, 'clearing variables never submits actions');
  });

  await step('module 14: native change events submit typed set specs for text/textarea/number/range/checkbox/select/radio; input events stay local', async () => {
    await modulePage.evaluate((html) => {
      window.__modelCalls = [];
      window.__modelErrors = [];
      window.__modelReleases = [];
      let serverVars = { title: 'Initial', note: 'initial note', level: 1, volume: 20, ready: false, stance: 'open', stanceSelect: 'a' };
      const host = window.SafeCard.createCardFrame(html, {
        mode: 'closed',
        initialVariables: serverVars,
        onModelError: (message) => window.__modelErrors.push(message),
        onAction: (spec) => {
          window.__modelCalls.push(spec);
          serverVars = { ...serverVars, [spec.name]: spec.value };
          window.SafeCard.updateCardVariables(host, serverVars);
        },
      });
      host.id = 'frame-model-changes';
      document.querySelector('#stage').appendChild(host);
    }, MODULE_MODELS_HTML);
    const calls = () => modulePage.evaluate(() => JSON.parse(JSON.stringify(window.__modelCalls)));
    const modelField = (selector, value, mode) => modulePage.evaluate(({ selector, value, mode }) => {
      const root = window.__capturedShadowRoots.get(document.getElementById('frame-model-changes'));
      const element = root.querySelector(selector);
      if (!element) throw new Error('Missing model control ' + selector);
      if (element.type === 'checkbox' || element.type === 'radio') element.checked = value;
      else element.value = String(value);
      element.dispatchEvent(new Event(mode, { bubbles: true }));
    }, { selector, value, mode });
    const settle = () => modulePage.waitForTimeout(20);

    await modelField('#fm-text', 'Draft <b>text</b>', 'input');
    await settle();
    assert.equal((await calls()).length, 0, 'typing/input events never submit');
    await modelField('#fm-text', 'Draft <b>text</b>', 'change');
    await settle();
    let recorded = await calls();
    assert.equal(recorded.length, 1);
    assert.deepEqual(recorded[0], { action: 'set', name: 'title', value: 'Draft <b>text</b>' });
    assert.deepEqual(Object.keys(recorded[0]).sort(), ['action', 'name', 'value']);
    assert.equal(await modulePage.evaluate(() => window.__capturedShadowRoots.get(document.getElementById('frame-model-changes')).querySelector('#fm-text').value), 'Draft <b>text</b>');

    await modelField('#fm-note', 'Line1\n<b>bold?</b>', 'change');
    await settle();
    recorded = await calls();
    assert.deepEqual(recorded.at(-1), { action: 'set', name: 'note', value: 'Line1\n<b>bold?</b>' });

    await modelField('#fm-num', '42.5', 'change');
    await settle();
    recorded = await calls();
    assert.deepEqual(recorded.at(-1), { action: 'set', name: 'level', value: 42.5 });
    assert.equal(typeof recorded.at(-1).value, 'number');

    await modelField('#fm-range', '65', 'input');
    await settle();
    assert.equal((await calls()).length, 3, 'dragging a range without change sends nothing');
    await modelField('#fm-range', '65', 'change');
    await settle();
    recorded = await calls();
    assert.deepEqual(recorded.at(-1), { action: 'set', name: 'volume', value: 65 });
    assert.equal(typeof recorded.at(-1).value, 'number');

    await modelField('#fm-check', true, 'change');
    await settle();
    recorded = await calls();
    assert.deepEqual(recorded.at(-1), { action: 'set', name: 'ready', value: true });
    await modelField('#fm-check', false, 'change');
    await settle();
    recorded = await calls();
    assert.deepEqual(recorded.at(-1), { action: 'set', name: 'ready', value: false });
    assert.equal(typeof recorded.at(-1).value, 'boolean');

    await modelField('#fm-select', 'b', 'change');
    await settle();
    recorded = await calls();
    assert.deepEqual(recorded.at(-1), { action: 'set', name: 'stanceSelect', value: 'b' });
    assert.equal(typeof recorded.at(-1).value, 'string');

    const radioBefore = (await calls()).length;
    await modulePage.evaluate(() => window.__capturedShadowRoots.get(document.getElementById('frame-model-changes')).querySelector('#fm-radio-b').click());
    await settle();
    recorded = await calls();
    assert.equal(recorded.length, radioBefore + 1);
    assert.deepEqual(recorded.at(-1), { action: 'set', name: 'stance', value: 'guard' });
    let radios = await modulePage.evaluate(() => {
      const root = window.__capturedShadowRoots.get(document.getElementById('frame-model-changes'));
      return [root.querySelector('#fm-radio-a').checked, root.querySelector('#fm-radio-b').checked];
    });
    assert.deepEqual(radios, [false, true]);
    await modelField('#fm-radio-a', false, 'change');
    await settle();
    assert.equal((await calls()).length, radioBefore + 1, 'an unchecked radio never submits');
    await modulePage.evaluate(() => window.__capturedShadowRoots.get(document.getElementById('frame-model-changes')).querySelector('#fm-radio-a').click());
    await settle();
    recorded = await calls();
    assert.equal(recorded.length, radioBefore + 2);
    assert.deepEqual(recorded.at(-1), { action: 'set', name: 'stance', value: 'open' });
    radios = await modulePage.evaluate(() => {
      const root = window.__capturedShadowRoots.get(document.getElementById('frame-model-changes'));
      return [root.querySelector('#fm-radio-a').checked, root.querySelector('#fm-radio-b').checked];
    });
    assert.deepEqual(radios, [true, false]);

    const longText = 'x'.repeat(5000);
    await modelField('#fm-text', longText, 'change');
    await settle();
    recorded = await calls();
    assert.equal(recorded.at(-1).value.length, 4096, 'text values are bounded to 4096 characters');
    assert.equal(await modulePage.evaluate(() => window.__capturedShadowRoots.get(document.getElementById('frame-model-changes')).querySelector('#fm-text').value.length), 4096, 'server echo replaces the control with the bounded value');
    assert.ok(recorded.every((spec) => spec.action === 'set' && !('by' in spec) && !('formula' in spec)));
    assert.equal(await modulePage.evaluate(() => window.__modelErrors.length), 0);
  });

  await step('module 15: per-card pending lock disables the triggering model control, ignores other changes, protects a different active edit, and rolls back without a server echo', async () => {
    await modulePage.evaluate((html) => {
      window.__lockModelCalls = [];
      window.__lockModelReleases = [];
      const host = window.SafeCard.createCardFrame(html, {
        mode: 'closed',
        initialVariables: { title: 'Server', note: 'n', level: 5, volume: 20, ready: false, stance: 'open', stanceSelect: 'a' },
        onAction: (spec) => {
          window.__lockModelCalls.push(spec);
          return new Promise((resolve) => { window.__lockModelReleases.push(resolve); });
        },
      });
      host.id = 'frame-model-lock';
      document.querySelector('#stage').appendChild(host);
    }, MODULE_MODELS_HTML);
    const lockFacts = () => modulePage.evaluate(() => {
      const root = window.__capturedShadowRoots.get(document.getElementById('frame-model-lock'));
      const text = root.querySelector('#fm-text');
      const check = root.querySelector('#fm-check');
      return {
        calls: window.__lockModelCalls.length, releases: window.__lockModelReleases.length,
        busy: root.querySelector('.lts-card-root').getAttribute('aria-busy'),
        textDisabled: text.hasAttribute('disabled'), textDisabledProp: text.disabled === true, textValue: text.value,
        checkDisabled: check.hasAttribute('disabled'), checkChecked: check.checked,
        titleText: root.querySelector('#fm-title-text').textContent,
      };
    });
    const dispatchModel = (selector, value) => modulePage.evaluate(({ selector, value }) => {
      const root = window.__capturedShadowRoots.get(document.getElementById('frame-model-lock'));
      const element = root.querySelector(selector);
      if (element.type === 'checkbox') element.checked = value; else element.value = String(value);
      element.dispatchEvent(new Event('change', { bubbles: true }));
    }, { selector, value });
    const release = async (variables) => {
      await modulePage.evaluate(({ variables }) => {
        const host = document.getElementById('frame-model-lock');
        if (variables !== undefined) window.SafeCard.updateCardVariables(host, variables);
        const resolve = window.__lockModelReleases.shift();
        if (!resolve) throw new Error('No pending model release');
        resolve();
      }, { variables });
      await modulePage.waitForTimeout(25);
    };

    await dispatchModel('#fm-text', 'Pending');
    await modulePage.waitForTimeout(15);
    let facts = await lockFacts();
    assert.equal(facts.calls, 1);
    assert.equal(facts.busy, 'true');
    assert.equal(facts.textDisabled, true, 'triggering model control disabled synchronously');
    assert.equal(facts.textDisabledProp, true);
    assert.equal(facts.checkDisabled, false, 'other model controls stay visually enabled but logically locked');
    assert.equal(facts.titleText, 'Server', 'bound text never changes optimistically');

    await dispatchModel('#fm-check', true);
    await modulePage.evaluate(() => window.__capturedShadowRoots.get(document.getElementById('frame-model-lock')).querySelector('#fm-action').click());
    await modulePage.waitForTimeout(20);
    facts = await lockFacts();
    assert.equal(facts.calls, 1, 'concurrent model change and action button click are ignored while pending');
    assert.equal(facts.checkChecked, true, 'the ignored checkbox still shows the local edit, not a fake server update');

    const serverMap = { title: 'Server-normalized', note: 'n', level: 5, volume: 20, ready: false, stance: 'open', stanceSelect: 'a' };
    await release(serverMap);
    facts = await lockFacts();
    assert.equal(facts.calls, 1);
    assert.equal(facts.busy, null);
    assert.equal(facts.textDisabled, false, 'control restored after the request settles');
    assert.equal(facts.textValue, 'Server-normalized', 'triggering control takes the authoritative server value');
    assert.equal(facts.titleText, 'Server-normalized');
    assert.equal(facts.checkChecked, true, 'a different actively edited model control is not overwritten by another control\'s server update');

    await dispatchModel('#fm-check', true);
    await modulePage.waitForTimeout(15);
    facts = await lockFacts();
    assert.equal(facts.calls, 2, 'retrying the user change submits after the card unlocks');
    assert.equal(facts.checkDisabled, true, 'checkbox is disabled while its own request is pending');
    await release(undefined);
    facts = await lockFacts();
    assert.equal(facts.checkDisabled, false);
    assert.equal(facts.checkChecked, false, 'without a server echo the control rolls back to the last server-bound state');
    assert.equal(facts.busy, null);

    await dispatchModel('#fm-check', true);
    await modulePage.waitForTimeout(15);
    assert.equal((await lockFacts()).calls, 3);
    await release({ ...serverMap, ready: true });
    facts = await lockFacts();
    assert.equal(facts.checkChecked, true);
    assert.equal(facts.checkDisabled, false);
    await modulePage.evaluate((vars) => window.SafeCard.updateCardVariables(document.getElementById('frame-model-lock'), vars), { ...serverMap, ready: false });
    await modulePage.waitForTimeout(15);
    facts = await lockFacts();
    assert.equal(facts.checkChecked, false);
    assert.equal(facts.calls, 3, 'programmatic model updates never dispatch change or submit actions');
  });

  await step('module 16: invalid numbers reject locally; rejected requests restore text, number, checkbox, select and radio groups; retries submit typed values', async () => {
    const initialVars = { title: 'Saved', note: 'note', level: 5, volume: 20, ready: true, stance: 'guard', stanceSelect: 'b' };
    await modulePage.evaluate(({ html, initialVars }) => {
      window.__failCalls = [];
      window.__failErrors = [];
      window.__failReleases = [];
      const host = window.SafeCard.createCardFrame(html, {
        mode: 'closed',
        initialVariables: initialVars,
        onModelError: (message) => window.__failErrors.push(message),
        onAction: (spec) => {
          window.__failCalls.push(spec);
          return new Promise((resolve, reject) => { window.__failReleases.push({ resolve, reject }); });
        },
      });
      host.id = 'frame-model-fail';
      document.querySelector('#stage').appendChild(host);
    }, { html: MODULE_MODELS_HTML, initialVars });
    const failFacts = () => modulePage.evaluate(() => {
      const root = window.__capturedShadowRoots.get(document.getElementById('frame-model-fail'));
      const el = (id) => root.querySelector('#' + id);
      return {
        calls: window.__failCalls.length, errors: JSON.parse(JSON.stringify(window.__failErrors)),
        busy: root.querySelector('.lts-card-root').getAttribute('aria-busy'),
        titleText: el('fm-title-text').textContent, text: el('fm-text').value, textDisabled: el('fm-text').hasAttribute('disabled'),
        number: el('fm-num').value, numberDisabled: el('fm-num').hasAttribute('disabled'),
        checkbox: el('fm-check').checked, checkboxDisabled: el('fm-check').hasAttribute('disabled'),
        radioA: el('fm-radio-a').checked, radioB: el('fm-radio-b').checked,
        select: el('fm-select').value, selectDisabled: el('fm-select').hasAttribute('disabled'),
      };
    });
    const edit = (selector, value) => modulePage.evaluate(({ selector, value }) => {
      const root = window.__capturedShadowRoots.get(document.getElementById('frame-model-fail'));
      const element = root.querySelector(selector);
      if (element.type === 'checkbox' || element.type === 'radio') element.checked = value; else element.value = String(value);
      element.dispatchEvent(new Event('change', { bubbles: true }));
    }, { selector, value });
    const settle = () => modulePage.waitForTimeout(20);
    const releaseFail = async (outcome, variables) => {
      await modulePage.evaluate(({ outcome, variables }) => {
        const host = document.getElementById('frame-model-fail');
        if (variables !== undefined) window.SafeCard.updateCardVariables(host, variables);
        const pending = window.__failReleases.shift();
        if (!pending) throw new Error('No pending fail release');
        if (outcome === 'reject') pending.reject(new Error('synthetic model rejection')); else pending.resolve();
      }, { outcome, variables });
      await settle();
    };

    await edit('#fm-num', 'not-a-number');
    await settle();
    let facts = await failFacts();
    assert.equal(facts.calls, 0, 'non-finite number is rejected before any action is sent');
    assert.equal(facts.number, '5', 'invalid number restores the last server-bound value');
    assert.equal(facts.errors.length, 1);
    assert.equal(facts.errors[0], '请输入有效数字');
    assert.equal(facts.busy, null);
    await edit('#fm-num', '7');
    await settle();
    assert.equal((await failFacts()).calls, 1);
    assert.equal((await modulePage.evaluate(() => window.__failCalls.at(-1).value)), 7);
    await releaseFail('reject', undefined);
    facts = await failFacts();
    assert.equal(facts.number, '5', 'rejected number update rolls back');
    assert.equal(facts.numberDisabled, false);
    assert.equal(facts.busy, null);
    assert.equal(facts.errors.length, 2);
    assert.equal(facts.errors[1], '卡片操作未生效');
    await edit('#fm-num', '8');
    await settle();
    assert.equal((await failFacts()).calls, 2);
    await releaseFail('resolve', { ...initialVars, level: 8 });
    facts = await failFacts();
    assert.equal(facts.number, '8');
    assert.equal(facts.errors.length, 2, 'successful retry adds no error notice');
    let vars = { ...initialVars, level: 8 };

    await edit('#fm-check', false);
    await settle();
    facts = await failFacts();
    assert.equal(facts.calls, 3);
    assert.equal(facts.checkbox, false, 'checkbox shows the pending local value while in flight');
    assert.equal(facts.checkboxDisabled, true);
    await releaseFail('reject', undefined);
    facts = await failFacts();
    assert.equal(facts.checkbox, true, 'failed checkbox request restores server-bound checked=true');
    assert.equal(facts.checkboxDisabled, false);
    assert.equal(facts.errors.at(-1), '卡片操作未生效');

    await edit('#fm-select', 'a');
    await settle();
    assert.equal((await failFacts()).calls, 4);
    await releaseFail('reject', undefined);
    facts = await failFacts();
    assert.equal(facts.select, 'b', 'failed select change restores server-bound option');
    assert.equal(facts.selectDisabled, false);

    await modulePage.evaluate(() => window.__capturedShadowRoots.get(document.getElementById('frame-model-fail')).querySelector('#fm-radio-a').click());
    await settle();
    facts = await failFacts();
    assert.equal(facts.calls, 5);
    assert.deepEqual([facts.radioA, facts.radioB], [true, false], 'native radio click moves the selection while pending');
    await releaseFail('reject', undefined);
    facts = await failFacts();
    assert.deepEqual([facts.radioA, facts.radioB], [false, true], 'failed radio request restores the whole group to the server selection');

    await edit('#fm-text', 'Edited');
    await settle();
    assert.equal((await failFacts()).calls, 6);
    await releaseFail('reject', undefined);
    facts = await failFacts();
    assert.equal(facts.text, 'Saved', 'failed text request restores the server-bound value');
    assert.equal(facts.titleText, 'Saved', 'bound text never showed the unconfirmed value');
    assert.equal(facts.textDisabled, false);
    assert.equal(facts.errors.length, 6, 'each rejected request produces one compact model error');

    await modulePage.evaluate(() => window.__capturedShadowRoots.get(document.getElementById('frame-model-fail')).querySelector('#fm-radio-a').click());
    await settle();
    assert.equal((await failFacts()).calls, 7, 'user changes retry after failures');
    vars = { ...vars, stance: 'open' };
    await releaseFail('resolve', vars);
    facts = await failFacts();
    assert.deepEqual([facts.radioA, facts.radioB], [true, false], 'successful retry applies the server echo');
    assert.equal(facts.errors.length, 6);
    assert.equal(facts.busy, null);
  });

  await step('module 17: inc and text model updates recompute bound text and conditions without clobbering another actively edited control', async () => {
    const html = `<span id="ord-hp" data-itavern-text="hp">0</span>
      <span id="ord-title" data-itavern-text="title">none</span>
      <p id="ord-high" data-itavern-show-if="hp >= 10">high</p>
      <p id="ord-hero" data-itavern-show-if="title === 'hero'">hero-title</p>
      <input id="ord-input" type="text" data-itavern-model="title" value="">
      <button id="ord-inc" type="button" data-itavern-action="inc" data-itavern-var="hp" data-itavern-by="1">Inc</button>`;
    await modulePage.evaluate((html) => {
      window.__ordCalls = [];
      let serverVars = { hp: 9, title: 'nobody' };
      const host = window.SafeCard.createCardFrame(html, {
        mode: 'closed',
        initialVariables: serverVars,
        onAction: (spec) => {
          window.__ordCalls.push(spec);
          if (spec.action === 'inc') serverVars = { ...serverVars, [spec.name]: Number(serverVars[spec.name] ?? 0) + (spec.by ?? 1) };
          else if (spec.action === 'set') serverVars = { ...serverVars, [spec.name]: spec.value };
          window.SafeCard.updateCardVariables(host, serverVars);
        },
      });
      host.id = 'frame-model-order';
      document.querySelector('#stage').appendChild(host);
    }, html);
    const orderFacts = () => modulePage.evaluate(() => {
      const host = document.getElementById('frame-model-order');
      const root = window.__capturedShadowRoots.get(host);
      const el = (id) => root.querySelector('#' + id);
      return {
        features: window.SafeCard.cardFrameFeatures(host), calls: window.__ordCalls.length,
        hp: el('ord-hp').textContent, title: el('ord-title').textContent, input: el('ord-input').value,
        highHidden: el('ord-high').hasAttribute('hidden'), highMarker: el('ord-high').getAttribute('data-itavern-condition-hidden'),
        highDisplay: getComputedStyle(el('ord-high')).display,
        heroHidden: el('ord-hero').hasAttribute('hidden'), heroDisplay: getComputedStyle(el('ord-hero')).display,
      };
    });
    const editInput = (value, mode) => modulePage.evaluate(({ value, mode }) => {
      const root = window.__capturedShadowRoots.get(document.getElementById('frame-model-order'));
      const input = root.querySelector('#ord-input');
      input.value = value;
      input.dispatchEvent(new Event(mode, { bubbles: true }));
    }, { value, mode });
    const settle = () => modulePage.waitForTimeout(20);

    let facts = await orderFacts();
    assert.deepEqual(facts.features, { actions: 1, bindings: 2, models: 1 });
    assert.equal(facts.hp, '9');
    assert.equal(facts.input, 'nobody');
    assert.equal(facts.highHidden, true);
    assert.equal(facts.highDisplay, 'none');
    assert.equal(facts.heroHidden, true);

    await modulePage.evaluate(() => window.__capturedShadowRoots.get(document.getElementById('frame-model-order')).querySelector('#ord-inc').click());
    await settle();
    facts = await orderFacts();
    assert.equal(facts.calls, 1);
    assert.equal(facts.hp, '10', 'inc updates bound text from server variables');
    assert.equal(facts.highHidden, false, 'hide/show conditions recomputed after inc');
    assert.equal(facts.highMarker, null);
    assert.notEqual(facts.highDisplay, 'none');

    await editInput('draft', 'input');
    await settle();
    facts = await orderFacts();
    assert.equal(facts.calls, 1, 'input without change submits nothing');
    assert.equal(facts.title, 'nobody', 'bound text does not follow uncommitted typing');
    assert.equal(facts.heroHidden, true);

    await modulePage.evaluate(() => window.__capturedShadowRoots.get(document.getElementById('frame-model-order')).querySelector('#ord-inc').click());
    await settle();
    facts = await orderFacts();
    assert.equal(facts.calls, 2);
    assert.equal(facts.hp, '11');
    assert.equal(facts.input, 'draft', 'inc server update must not overwrite a different actively edited text control');
    assert.equal(facts.title, 'nobody');

    await editInput('hero', 'change');
    await settle();
    facts = await orderFacts();
    assert.equal(facts.calls, 3);
    assert.equal(facts.title, 'hero', 'text model change updates bound text only from the server echo');
    assert.equal(facts.input, 'hero');
    assert.equal(facts.heroHidden, false, 'conditions recomputed after text model update');
    assert.notEqual(facts.heroDisplay, 'none');

    await editInput('villain', 'change');
    await settle();
    facts = await orderFacts();
    assert.equal(facts.calls, 4);
    assert.equal(facts.title, 'villain');
    assert.equal(facts.heroHidden, true, 'conditions hide again when the server value changes');
    assert.equal(facts.heroDisplay, 'none');
    assert.equal(facts.heroMarker ?? null, null);
  });

  await step('module 18: module page reported no uncaught errors, console errors, or outbound requests after model and condition tests', async () => {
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
<p>FORM TITLE <span id="syn-form-title-text" data-itavern-text="hero.title">loading-form</span></p>
<input id="syn-title-input" type="text" data-itavern-model="hero.title" value="authored title">
<input id="syn-ready" type="checkbox" data-itavern-model="ready">
<input id="syn-level" type="number" data-itavern-model="level" value="1">
<select id="syn-stance" data-itavern-model="stance"><option value="open">Open</option><option value="guard">Guard</option></select>
<p id="syn-cond-high" data-itavern-show-if="hp >= 10">HIGH</p>
<p id="syn-cond-hero" data-itavern-show-if="hero.title === 'hero'">HERO</p>
<p id="syn-cond-ready" data-itavern-show-if="ready">READY</p>
<p id="syn-cond-guard" data-itavern-hide-if="stance !== 'guard'">GUARD</p>
<p id="syn-cond-invalid" data-itavern-show-if="1;alert(1)">INVALID STAYS</p>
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

  const widgetFacts = () => page.evaluate((hostSelector) => {
    const host = document.querySelector(hostSelector);
    const root = window.__capturedShadowRoots.get(host);
    if (!root) return null;
    const el = (id) => root.querySelector('#' + id);
    const condition = (id) => {
      const node = el(id);
      return { hidden: node.hasAttribute('hidden'), marker: node.getAttribute('data-itavern-condition-hidden'), display: getComputedStyle(node).display };
    };
    const notice = document.querySelector('article[data-message-id="e2e-act-a1"] [data-card-action-notice]');
    return {
      titleText: el('syn-form-title-text').textContent,
      titleInput: el('syn-title-input').value, titleDisabled: el('syn-title-input').hasAttribute('disabled'),
      incDisabled: el('syn-inc').hasAttribute('disabled'),
      ready: el('syn-ready').checked, readyDisabled: el('syn-ready').hasAttribute('disabled'),
      level: el('syn-level').value, levelDisabled: el('syn-level').hasAttribute('disabled'),
      stance: el('syn-stance').value, stanceDisabled: el('syn-stance').hasAttribute('disabled'),
      hpText: el('syn-hp').textContent,
      high: condition('syn-cond-high'), hero: condition('syn-cond-hero'), readyCond: condition('syn-cond-ready'),
      guard: condition('syn-cond-guard'), invalid: condition('syn-cond-invalid'),
      notice: notice ? { text: notice.textContent, kind: notice.getAttribute('data-card-action-notice-kind'), title: notice.getAttribute('title') || '' } : null,
      pwned: window.__cardActionPwned ?? null, scripts: root.querySelectorAll('script').length,
    };
  }, APP_HOST);
  const waitWidget = async (predicate, label, timeout = 12000) => {
    let last = null;
    await waitUntil(async () => { last = await widgetFacts(); return !!last && predicate(last); }, timeout, 80, label);
    return last;
  };
  const editWidget = async (id, value, mode = 'change') => {
    await page.evaluate(({ hostSelector, id, value, mode }) => {
      const root = window.__capturedShadowRoots.get(document.querySelector(hostSelector));
      const element = root?.querySelector('#' + id);
      if (!element) throw new Error('Missing card model control ' + id);
      if (element.type === 'checkbox' || element.type === 'radio') element.checked = value;
      else element.value = String(value);
      element.dispatchEvent(new Event(mode, { bubbles: true }));
    }, { hostSelector: APP_HOST, id, value, mode });
  };

  await step('app 12: text model waits for change, POSTs the native string via the existing set action, and drives conditions only from server variables', async () => {
    let facts = await waitWidget((w) => w.titleText === '' && w.invalid.hidden === false, 'model widgets mounted and synced after recovery');
    assert.equal(facts.titleInput, '', 'server missing title clears the model control at GET');
    assert.equal(facts.ready, false);
    assert.equal(facts.level, '');
    assert.equal(facts.stance, '');
    assert.deepEqual([facts.high.hidden, facts.hero.hidden, facts.readyCond.hidden, facts.guard.hidden], [true, true, true, true]);
    assert.equal(facts.invalid.hidden, false, 'invalid condition leaves its element visible in the real app');
    assert.notEqual(facts.invalid.display, 'none');
    assert.equal(facts.pwned, null);
    assert.equal(facts.scripts, 0);
    const postsBefore = actionPosts.length;
    await editWidget('syn-title-input', 'hero', 'input');
    await sleep(180);
    assert.equal(actionPosts.length, postsBefore, 'input events alone never POST');
    facts = await widgetFacts();
    assert.equal(facts.hero.hidden, true, 'uncommitted typing does not recompute conditions');
    await editWidget('syn-title-input', 'hero', 'change');
    facts = await waitWidget((w) => w.titleText === 'hero' && w.titleInput === 'hero' && w.hero.hidden === false && w.titleDisabled === false, 'text model server echo updates condition');
    assert.equal(actionPosts.length, postsBefore + 1);
    assert.deepEqual(lastPost(), { action: 'set', name: 'hero.title', value: 'hero' });
    assert.equal(typeof lastPost().value, 'string');
    assert.equal(facts.notice, null);
    assert.notEqual(facts.hero.display, 'none');
    assert.equal(facts.hero.marker, null);
    assert.deepEqual(await serverChat(), { hp: 9, lastRoll: persistedRoll, 'hero.title': 'hero' });
  });

  await step('app 13: checkbox/number/select POST native boolean/number/string values, update conditions, reject an invalid number locally, and accept a retry', async () => {
    const postsBefore = actionPosts.length;
    await editWidget('syn-ready', true, 'change');
    let facts = await waitWidget((w) => w.ready === true && w.readyCond.hidden === false && w.readyDisabled === false, 'checkbox sets true and shows condition');
    assert.deepEqual(lastPost(), { action: 'set', name: 'ready', value: true });
    assert.equal(typeof lastPost().value, 'boolean');
    assert.equal(facts.notice, null);

    await editWidget('syn-level', '7', 'change');
    facts = await waitWidget((w) => w.level === '7' && w.levelDisabled === false, 'number updates from server');
    assert.deepEqual(lastPost(), { action: 'set', name: 'level', value: 7 });
    assert.equal(typeof lastPost().value, 'number');
    assert.equal(facts.notice, null);

    await editWidget('syn-stance', 'guard', 'change');
    facts = await waitWidget((w) => w.stance === 'guard' && w.guard.hidden === false && w.stanceDisabled === false, 'select updates and hide-if condition lifts');
    assert.deepEqual(lastPost(), { action: 'set', name: 'stance', value: 'guard' });
    assert.equal(typeof lastPost().value, 'string');
    assert.equal(actionPosts.length, postsBefore + 3);
    assert.deepEqual(await serverChat(), { hp: 9, lastRoll: persistedRoll, 'hero.title': 'hero', ready: true, level: 7, stance: 'guard' });

    await editWidget('syn-level', 'not-a-number', 'change');
    facts = await waitWidget((w) => w.notice?.text === '请输入有效数字' && w.level === '7' && w.levelDisabled === false, 'invalid number restores value and shows compact notice');
    assert.equal(actionPosts.length, postsBefore + 3, 'non-finite number never reaches the network');
    assert.equal(facts.notice.kind, 'error');
    assert.equal(facts.notice.title, '请输入有效数字');
    assert.equal((await serverChat()).level, 7);

    await editWidget('syn-level', '8', 'change');
    facts = await waitWidget((w) => w.level === '8' && w.notice === null && w.levelDisabled === false, 'valid retry succeeds and clears the notice');
    assert.equal(actionPosts.length, postsBefore + 4);
    assert.deepEqual(lastPost(), { action: 'set', name: 'level', value: 8 });
    assert.equal((await serverChat()).level, 8);
    assert.equal(facts.levelDisabled, false);
  });

  await step('app 14: failed model POST shows a compact error, restores the checkbox to server-bound state, and a user retry succeeds', async () => {
    let failNext = true;
    await page.route('**/api/sessions/*/card-action', async (route) => {
      if (failNext) {
        failNext = false;
        await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'synthetic model failure' }) });
        return;
      }
      try { await route.continue(); } catch { /* ignore */ }
    });
    const postsBefore = actionPosts.length;
    await editWidget('syn-ready', false, 'change');
    let facts = await waitWidget((w) => w.notice?.text === '卡片操作未生效' && w.ready === true && w.readyDisabled === false, 'failed checkbox rolls back and shows notice');
    assert.equal(actionPosts.length, postsBefore + 1);
    assert.equal(facts.notice.kind, 'error');
    assert.ok(facts.notice.title.includes('500') && facts.notice.title.includes('synthetic model failure'), 'failure notice keeps safe detail: ' + facts.notice.title);
    assert.deepEqual(lastPost(), { action: 'set', name: 'ready', value: false });
    assert.equal((await serverChat()).ready, true, 'failed request did not change backend state');
    assert.equal(facts.readyCond.hidden, false, 'condition remains based on server state after failure');

    await editWidget('syn-ready', false, 'change');
    facts = await waitWidget((w) => w.ready === false && w.readyCond.hidden === true && w.notice === null && w.readyDisabled === false, 'retry succeeds and hides condition');
    assert.equal(actionPosts.length, postsBefore + 2);
    assert.deepEqual(lastPost(), { action: 'set', name: 'ready', value: false });
    assert.equal(facts.readyDisabled, false);
    assert.equal((await serverChat()).ready, false);
    await page.unroute('**/api/sessions/*/card-action');
  });

  await step('app 15: inc and a text model change recompute conditions in the real app; the invalid condition stays visible and inert', async () => {
    let facts = await widgetFacts();
    assert.equal(facts.hpText, '9');
    assert.equal(facts.high.hidden, true, 'hp 9 is below the show-if threshold');
    const postsBefore = actionPosts.length;
    await clickCard('syn-inc');
    facts = await waitWidget((w) => w.hpText === '10' && w.high.hidden === false && w.incDisabled === false, 'inc updates hp text and reveals show-if element');
    assert.equal(actionPosts.length, postsBefore + 1);
    assert.deepEqual(lastPost(), { action: 'inc', name: 'hp', by: 1 });
    assert.notEqual(facts.high.display, 'none');

    await editWidget('syn-title-input', 'villain', 'change');
    facts = await waitWidget((w) => w.titleText === 'villain' && w.titleInput === 'villain' && w.hero.hidden === true && w.titleDisabled === false, 'text model update hides show-if element');
    assert.equal(actionPosts.length, postsBefore + 2);
    assert.deepEqual(lastPost(), { action: 'set', name: 'hero.title', value: 'villain' });
    assert.equal(facts.hero.display, 'none');
    assert.equal(facts.hero.marker, '1');
    assert.equal(facts.invalid.hidden, false, 'invalid condition remains visible after updates');
    assert.notEqual(facts.invalid.display, 'none');
    assert.equal(facts.pwned, null);
    assert.equal(facts.scripts, 0);
    assert.deepEqual(await serverChat(), { hp: 10, lastRoll: persistedRoll, 'hero.title': 'villain', ready: false, level: 8, stance: 'guard' });
  });

  await step('app 16: real app reported no uncaught page errors and no unexpected console errors after model and condition interactions', async () => {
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
