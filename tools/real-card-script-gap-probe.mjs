#!/usr/bin/env node
/**
 * Local-only diagnostic probe for the real card's TavernHelper bundle.
 *
 * The card is read in place only. Its script source is fetched from a fresh temp backend over the
 * authenticated, lease-gated runtime-bundle route, then sent in memory to the existing isolated
 * Card Stage srcdoc transport. Nothing here is mounted by the product, and no production backend
 * or ordinary host page executes the card script.
 *
 * The only persisted output is .tmp-card-gap/report.json: aggregate API-shaped identifiers, counts,
 * and redacted error names/tokens. Script source, script names, arguments, return values, snapshot
 * text and raw error messages are never written or printed.
 *
 * Run: node tools/real-card-script-gap-probe.mjs
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { buildCardStageExecutionPacket, buildCardStageExecutionSrcdoc } from '../src/utils/cardStageExecutionDocument.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, '.tmp-card-gap');
const CARD = process.env.REAL_CARD_PATH || ''; if (!CARD) throw new Error('Set REAL_CARD_PATH to an unmodified local validation card');
const EDGE = [
  process.env.BROWSER_PATH,
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
].filter(Boolean).find((candidate) => fs.existsSync(candidate));
const TIMEOUT_MS = Math.max(1000, Number(process.env.PROBE_TIMEOUT_MS) || 5000);
const MAX_ROUNDS = Math.max(1, Math.min(24, Number(process.env.PROBE_MAX_ROUNDS) || 12));
const SETTLE_MS = 220;
const MAX_RECORDED_UNIQUE = 360;
const MAX_RECORD_DEPTH = 3;
const HOST_FN = '__cardGapMountProbe';
const HOST_STATE = '__cardGapMountState';
const AUTH_USER = 'gap-probe-temp';
const AUTH_PASSWORD = 'Gap-Probe-' + crypto.randomBytes(18).toString('base64url');
const ALLOWED_KINDS = new Set(['get', 'call', 'set', 'construct', 'callResult', 'deepGet', 'opaqueGet', 'deepSet', 'installError']);
const LABEL_RE = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}(?:(?:\(\))|(?:\.[A-Za-z_$][A-Za-z0-9_$]{0,63})|(?:\.\*))*$/;
const IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

let backend = null;
let browser = null;
let base = '';
let tempDir = '';
let nodeCookies = '';
let nodeCsrf = '';
const backendLogTail = [];

/**
 * Runs only inside the sandboxed srcdoc frame, after the fixed transport bootstrap is installed and
 * before the execution packet arrives. It installs callable proxies for the requested globals and
 * reports only property-shaped labels and call/set counts. Arguments and return values never leave
 * the proxy closure; returns are opaque callable proxies so deeper code does not run for real.
 */
function gapFrameInstrumentation(cfg) {
  'use strict';
  var expectedNonce = document.documentElement.getAttribute('data-stage-nonce') || '';
  if (!/^[0-9a-f]{64}$/.test(expectedNonce)) return;
  var nativePost = window.parent && typeof window.parent.postMessage === 'function' ? window.parent.postMessage.bind(window.parent) : null;
  if (!nativePost) return;
  var order = [];
  var counts = Object.create(null);
  var totalEvents = 0;
  var dropped = 0;
  var truncated = false;
  var dirty = false;
  var flushScheduled = false;

  function postGap(message) {
    message.type = 'itavern-stage-gap-telemetry';
    message.protocolVersion = '1';
    message.nonce = expectedNonce;
    try { nativePost(message, '*'); } catch (ignored) {}
  }
  function flush() {
    flushScheduled = false;
    if (!dirty) return;
    dirty = false;
    var pairs = [];
    for (var key in counts) if (Object.prototype.hasOwnProperty.call(counts, key)) pairs.push([key, counts[key]]);
    postGap({ channel: 'gap-proxy', telemetry: { order: order.slice(0), counts: pairs, totalEvents: totalEvents, dropped: dropped, truncated: truncated } });
  }
  function scheduleFlush() {
    if (flushScheduled) return;
    flushScheduled = true;
    Promise.resolve().then(flush);
  }
  function record(kind, label) {
    totalEvents += 1;
    var key = kind + ':' + label;
    if (typeof counts[key] === 'number') {
      counts[key] += 1;
      dirty = true;
      scheduleFlush();
      return;
    }
    if (order.length >= cfg.maxUnique) {
      dropped += 1;
      truncated = true;
      dirty = true;
      scheduleFlush();
      return;
    }
    counts[key] = 1;
    order.push({ kind: kind, label: label });
    dirty = true;
    flush();
  }

  function safeIdentifier(value) {
    return typeof value === 'string' && /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/.test(value) ? value : '<identifier>';
  }
  function fnv(text) {
    var h = 2166136261;
    for (var i = 0; i < text.length; i += 1) { h ^= text.charCodeAt(i); h = Math.imul(h, 16777619); }
    return ('00000000' + (h >>> 0).toString(16)).slice(-8);
  }
  function sanitizeError(rawName, rawMessage) {
    var name = typeof rawName === 'string' && /^[A-Za-z_$][A-Za-z0-9_$]{0,40}$/.test(rawName) ? rawName : 'Error';
    var message = typeof rawMessage === 'string' ? rawMessage.slice(0, 2000) : '';
    var m;
    if ((m = /^([A-Za-z_$][A-Za-z0-9_$]*) is not defined$/.exec(message))) return { name: name, message: m[1] + ' is not defined' };
    if ((m = /^Cannot read properties of (undefined|null) \(reading '([^']+)'\)$/.exec(message))) return { name: name, message: 'Cannot read properties of ' + m[1] + " (reading '" + safeIdentifier(m[2]) + "')" };
    if ((m = /^Cannot read property '([^']+)' of (undefined|null)$/.exec(message))) return { name: name, message: "Cannot read property '" + safeIdentifier(m[1]) + "' of " + m[2] };
    if ((m = /^Cannot set properties of (undefined|null) \(setting '([^']+)'\)$/.exec(message))) return { name: name, message: 'Cannot set properties of ' + m[1] + " (setting '" + safeIdentifier(m[2]) + "')" };
    if ((m = /^Cannot destructure property '([^']+)' of '?[^']*'? as it is (undefined|null)/.exec(message))) return { name: name, message: "Cannot destructure property '" + safeIdentifier(m[1]) + "' as it is " + m[2] };
    if ((m = /^([A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*){0,5}) is not a (function|constructor)$/.exec(message))) return { name: name, message: m[1] + ' is not a ' + m[2] };
    if ((m = /^([A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*){0,5}) is not iterable$/.exec(message))) return { name: name, message: m[1] + ' is not iterable' };
    if (message === 'Cannot convert undefined or null to object' || message === 'Assignment to constant variable.') return { name: name, message: message };
    if (name === 'SecurityError' || name === 'DOMException') {
      var terms = [];
      function addTerm(value) { if (typeof value === 'string' && /^[A-Za-z_$][A-Za-z0-9_$-]{0,39}$/.test(value) && terms.indexOf(value) < 0 && terms.length < 10) terms.push(value); }
      var t1 = /the '([^']+)' property from '([^']+)'/.exec(message);
      if (t1) { addTerm(t1[1]); addTerm(t1[2]); }
      var t2 = /execute '([^']+)' on '([^']+)'/.exec(message);
      if (t2) { addTerm(t2[1]); addTerm(t2[2]); }
      var words = ['localStorage', 'sessionStorage', 'indexedDB', 'cookie', 'sandboxed', 'allow-same-origin', 'cross-origin', 'Access is denied', 'denied'];
      var hits = [];
      for (var w = 0; w < words.length; w += 1) if (message.indexOf(words[w]) >= 0) hits.push(words[w]);
      return { name: name, message: '<redacted:security:quoted=' + (terms.join('|') || 'none') + ';keywords=' + (hits.join('+') || 'none') + '>' };
    }
    var kind = 'other';
    if (/is not a function$/.test(message)) kind = 'not-a-function';
    else if (/is not iterable$/.test(message)) kind = 'not-iterable';
    else if (/^Cannot access .* before initialization$/.test(message)) kind = 'tdz-access';
    else if (/^Cannot read propert/.test(message)) kind = 'property-read';
    else if (/^Cannot destructure/.test(message)) kind = 'destructure';
    else if (/^SyntaxError/.test(name)) kind = 'syntax';
    return { name: name, message: '<redacted:' + kind + ':' + message.length + ':' + fnv(message) + '>' };
  }
  function captureError(rawName, rawMessage, line, column) {
    var info = sanitizeError(rawName, rawMessage);
    info.line = typeof line === 'number' && isFinite(line) && line >= 0 ? Math.floor(line) : null;
    info.column = typeof column === 'number' && isFinite(column) && column >= 0 ? Math.floor(column) : null;
    postGap({ channel: 'gap-error', error: info });
  }
  window.addEventListener('error', function (event) {
    try {
      var error = event && event.error;
      var rawName = error && typeof error.name === 'string' ? error.name : 'Error';
      var rawMessage = error && typeof error.message === 'string' ? error.message : (event && typeof event.message === 'string' ? event.message : '');
      captureError(rawName, rawMessage, event && event.lineno, event && event.colno);
    } catch (ignored) {}
  }, true);
  window.addEventListener('unhandledrejection', function (event) {
    try {
      var reason = event && event.reason;
      if (reason && typeof reason === 'object') captureError(typeof reason.name === 'string' ? reason.name : 'Error', typeof reason.message === 'string' ? reason.message : '', null, null);
      else captureError('UnhandledRejection', typeof reason === 'string' ? reason : '', null, null);
    } catch (ignored) {}
  });

  function isIdentifier(value) {
    return typeof value === 'string' && /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/.test(value);
  }
  function createStub(label, depth, opaque) {
    var target = function gapProbeStub() {};
    var proxy = new Proxy(target, {
      get: function (t, prop) {
        if (prop === Symbol.toPrimitive) return function (hint) { return hint === 'number' ? 0 : ''; };
        if (prop === Symbol.iterator || prop === Symbol.asyncIterator) return function () { return [][Symbol.iterator](); };
        if (prop === Symbol.toStringTag) return 'GapProbeStub';
        if (prop === 'then' || prop === 'toJSON' || prop === 'asymmetricMatch' || prop === '$$typeof' || prop === 'prototype' || prop === 'constructor') return undefined;
        if (prop === 'toString' || prop === 'valueOf' || prop === 'toLocaleString') return function () { return ''; };
        if (prop === 'call' || prop === 'apply' || prop === 'bind') return function () { return proxy; };
        if (prop === 'length') return 0;
        if (prop === 'name') return label;
        if (typeof prop !== 'string') return undefined;
        if (/^(?:0|[1-9][0-9]{0,5})$/.test(prop)) return createStub(label + '.*', depth, true);
        if (opaque || depth >= cfg.maxDepth) { record('deepGet', label); return createStub(label, depth, true); }
        if (!isIdentifier(prop)) { record('opaqueGet', label); return createStub(label, depth, true); }
        var next = label + '.' + prop;
        record('get', next);
        return createStub(next, depth + 1, false);
      },
      set: function (t, prop) {
        if (typeof prop === 'string') {
          if (!opaque && depth < cfg.maxDepth && isIdentifier(prop)) record('set', label + '.' + prop);
          else record('deepSet', label);
        }
        return true;
      },
      has: function (t, prop) { return typeof prop === 'string'; },
      apply: function (t, thisArg, args) {
        if (opaque) record('callResult', label);
        else record('call', label + '()');
        return createStub(label + '()', depth, true);
      },
      construct: function (t, args) {
        record('construct', label);
        return createStub(label + '()', depth, true);
      },
      deleteProperty: function () { return true; },
      defineProperty: function () { return true; },
    });
    return proxy;
  }
  for (var i = 0; i < cfg.stubNames.length; i += 1) {
    var name = cfg.stubNames[i];
    if (!isIdentifier(name)) continue;
    try {
      Object.defineProperty(window, name, { value: createStub(name, 0, false), configurable: true, writable: true, enumerable: false });
    } catch (error) {
      record('installError', name);
    }
  }
}

function buildInstrumentedSrcdoc(nonce, snapshot, scripts, stubNames) {
  const baseDocument = buildCardStageExecutionSrcdoc(nonce, snapshot, scripts);
  const closing = baseDocument.lastIndexOf('</body>');
  assert.ok(closing > 0, 'execution document has a closing body');
  const config = { stubNames, maxUnique: MAX_RECORDED_UNIQUE, maxDepth: MAX_RECORD_DEPTH };
  const instrumentation = '(' + gapFrameInstrumentation.toString() + ')(' + JSON.stringify(config).replace(/</g, '\\u003c') + ');';
  assert.ok(!/<\/script/i.test(instrumentation), 'instrumentation cannot terminate its own script element');
  return baseDocument.slice(0, closing) + '<script data-card-gap-instrumentation="local-only">\n' + instrumentation + '\n</script>\n' + baseDocument.slice(closing);
}

/** Installed on the temp-backend host page. The card script still runs only in the opaque iframe. */
function installGapHost({ fnKey, stateKey }) {
  window[fnKey] = function mountGapProbe(config) {
    try { if (window[stateKey] && typeof window[stateKey].destroy === 'function') window[stateKey].destroy(); } catch (ignored) {}
    return new Promise(function (resolve) {
      var iframe = document.createElement('iframe');
      iframe.setAttribute('data-testid', 'card-stage-gap-probe');
      iframe.setAttribute('data-stage-execution', 'probe-only');
      iframe.setAttribute('sandbox', 'allow-scripts');
      iframe.setAttribute('title', 'Local-only isolated dependency gap probe');
      iframe.style.cssText = 'position:fixed;left:-10000px;top:0;width:520px;height:360px;border:0;';
      var events = [];
      var sent = [];
      var telemetry = null;
      var frameErrors = [];
      var state = 'mounting';
      var ack = null;
      var settled = false;
      var snapshotSent = false;
      var executionSent = false;
      var timer = null;
      var settleTimer = null;
      var mountedAt = performance.now();
      function result() {
        return { state: state, ack: ack, telemetry: telemetry, frameErrors: frameErrors.slice(0), events: events.slice(0), sent: sent.slice(0), elapsedMs: Math.round(performance.now() - mountedAt) };
      }
      function detach() {
        window.removeEventListener('message', onMessage);
        if (timer !== null) { clearTimeout(timer); timer = null; }
        if (settleTimer !== null) { clearTimeout(settleTimer); settleTimer = null; }
        if (iframe.parentNode) iframe.remove();
        if (window[stateKey] && window[stateKey].destroy === destroy) window[stateKey] = null;
      }
      function destroy() { detach(); }
      function finish() {
        if (settled) return;
        settled = true;
        var output = result();
        detach();
        resolve(output);
      }
      function onMessage(event) {
        if (!iframe.contentWindow || event.source !== iframe.contentWindow) return;
        var data = event.data;
        if (!data || typeof data !== 'object') return;
        if (data.nonce !== config.nonce) return;
        var type = typeof data.type === 'string' ? data.type.slice(0, 80) : '';
        if (/^itavern-stage-[a-z-]+$/.test(type) && events.length < 64) events.push(type);
        if (type === 'itavern-stage-ready' && !snapshotSent) {
          snapshotSent = true;
          sent.push('snapshot');
          iframe.contentWindow.postMessage({ type: 'itavern-stage-snapshot', nonce: config.nonce, snapshot: config.snapshot }, '*');
        } else if (type === 'itavern-stage-rendered' && !executionSent) {
          executionSent = true;
          sent.push('execution');
          iframe.contentWindow.postMessage(config.packet, '*');
        } else if (type === 'itavern-stage-execution-result' && !settled) {
          ack = data;
          state = 'complete';
          if (timer !== null) { clearTimeout(timer); timer = null; }
          settleTimer = setTimeout(finish, config.settleMs || 200);
        } else if (type === 'itavern-stage-gap-telemetry') {
          if (data.channel === 'gap-proxy' && data.telemetry && typeof data.telemetry === 'object') {
            var raw = data.telemetry;
            telemetry = {
              order: Array.isArray(raw.order) ? raw.order.slice(0, 500) : [],
              counts: Array.isArray(raw.counts) ? raw.counts.slice(0, 500) : [],
              totalEvents: Number(raw.totalEvents) || 0,
              dropped: Number(raw.dropped) || 0,
              truncated: raw.truncated === true,
            };
          } else if (data.channel === 'gap-error' && data.error && typeof data.error === 'object') {
            if (frameErrors.length < 12) {
              frameErrors.push({
                name: typeof data.error.name === 'string' ? data.error.name.slice(0, 80) : 'Error',
                message: typeof data.error.message === 'string' ? data.error.message.slice(0, 500) : '',
                line: typeof data.error.line === 'number' ? data.error.line : null,
                column: typeof data.error.column === 'number' ? data.error.column : null,
              });
            }
          }
        }
      }
      window.addEventListener('message', onMessage);
      window[stateKey] = { destroy: destroy };
      timer = setTimeout(function () {
        if (settled) return;
        settled = true;
        state = 'timeout';
        var output = result();
        detach();
        resolve(output);
      }, config.timeoutMs || 5000);
      iframe.setAttribute('srcdoc', config.srcdoc);
      (document.body || document.documentElement).appendChild(iframe);
    });
  };
}

function sanitizeMessage(rawName, rawMessage) {
  const name = typeof rawName === 'string' && /^[A-Za-z_$][A-Za-z0-9_$]{0,40}$/.test(rawName) ? rawName : 'Error';
  let message = typeof rawMessage === 'string' ? rawMessage.slice(0, 2000) : '';
  let m;
  if ((m = /^([A-Za-z_$][A-Za-z0-9_$]*) is not defined$/.exec(message))) return { name, message: m[1] + ' is not defined' };
  if ((m = /^Cannot read properties of (undefined|null) \(reading '([^']+)'\)$/.exec(message))) return { name, message: 'Cannot read properties of ' + m[1] + " (reading '" + (IDENT_RE.test(m[2]) ? m[2] : '<identifier>') + "')" };
  if ((m = /^Cannot read property '([^']+)' of (undefined|null)$/.exec(message))) return { name, message: "Cannot read property '" + (IDENT_RE.test(m[1]) ? m[1] : '<identifier>') + "' of " + m[2] };
  if ((m = /^Cannot set properties of (undefined|null) \(setting '([^']+)'\)$/.exec(message))) return { name, message: 'Cannot set properties of ' + m[1] + " (setting '" + (IDENT_RE.test(m[2]) ? m[2] : '<identifier>') + "')" };
  if ((m = /^Cannot destructure property '([^']+)' of '?[^']*'? as it is (undefined|null)/.exec(message))) return { name, message: "Cannot destructure property '" + (IDENT_RE.test(m[1]) ? m[1] : '<identifier>') + "' as it is " + m[2] };
  if ((m = /^([A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*){0,5}) is not a (function|constructor)$/.exec(message))) return { name, message: m[1] + ' is not a ' + m[2] };
  if ((m = /^([A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*){0,5}) is not iterable$/.exec(message))) return { name, message: m[1] + ' is not iterable' };
  if (message === 'Cannot convert undefined or null to object' || message === 'Assignment to constant variable.') return { name, message };
  if (name === 'SecurityError' || name === 'DOMException') {
    const terms = [];
    const addTerm = (value) => { if (typeof value === 'string' && /^[A-Za-z_$][A-Za-z0-9_$-]{0,39}$/.test(value) && !terms.includes(value) && terms.length < 10) terms.push(value); };
    const t1 = /the '([^']+)' property from '([^']+)'/.exec(message);
    if (t1) { addTerm(t1[1]); addTerm(t1[2]); }
    const t2 = /execute '([^']+)' on '([^']+)'/.exec(message);
    if (t2) { addTerm(t2[1]); addTerm(t2[2]); }
    const hits = ['localStorage', 'sessionStorage', 'indexedDB', 'cookie', 'sandboxed', 'allow-same-origin', 'cross-origin', 'Access is denied', 'denied'].filter((word) => message.includes(word));
    return { name, message: '<redacted:security:quoted=' + (terms.join('|') || 'none') + ';keywords=' + (hits.join('+') || 'none') + '>' };
  }
  const digest = sha256(message).slice(0, 8);
  let kind = 'other';
  if (/is not a function$/.test(message)) kind = 'not-a-function';
  else if (/is not iterable$/.test(message)) kind = 'not-iterable';
  else if (/^Cannot access .* before initialization$/.test(message)) kind = 'tdz-access';
  else if (/^Cannot read propert/.test(message)) kind = 'property-read';
  else if (/^Cannot destructure/.test(message)) kind = 'destructure';
  else if (/^SyntaxError/.test(name)) kind = 'syntax';
  return { name, message: '<redacted:' + kind + ':' + message.length + ':' + digest + '>' };
}

function sanitizeObserved(rawName, rawMessage, line, column) {
  let name = typeof rawName === 'string' ? rawName : 'Error';
  let message = typeof rawMessage === 'string' ? rawMessage : '';
  const prefix = /^([A-Za-z_$][A-Za-z0-9_$]{0,40}):\s+([\s\S]*)$/.exec(message);
  if (prefix) { name = prefix[1]; message = prefix[2]; }
  const safe = sanitizeMessage(name, message);
  const safeLine = typeof line === 'number' && Number.isFinite(line) && line >= 0 ? Math.floor(line) : null;
  const safeColumn = typeof column === 'number' && Number.isFinite(column) && column >= 0 ? Math.floor(column) : null;
  return { name: safe.name, message: safe.message, line: safeLine, column: safeColumn };
}

function normalizeTelemetry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const validOrder = [];
  const seen = new Set();
  for (const entry of Array.isArray(raw.order) ? raw.order : []) {
    if (validOrder.length >= 500) break;
    if (!entry || typeof entry !== 'object') continue;
    const kind = typeof entry.kind === 'string' ? entry.kind : '';
    const label = typeof entry.label === 'string' ? entry.label.slice(0, 240) : '';
    if (!ALLOWED_KINDS.has(kind) || !LABEL_RE.test(label)) continue;
    const key = kind + ':' + label;
    if (seen.has(key)) continue;
    seen.add(key);
    validOrder.push({ kind, label });
  }
  const counts = {};
  let computedTotal = 0;
  for (const pair of Array.isArray(raw.counts) ? raw.counts : []) {
    if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string') continue;
    const key = pair[0].slice(0, 320);
    const value = Number(pair[1]);
    if (!Number.isInteger(value) || value < 1 || value > 1e9) continue;
    const split = key.indexOf(':');
    if (split <= 0) continue;
    const kind = key.slice(0, split);
    const label = key.slice(split + 1);
    if (!ALLOWED_KINDS.has(kind) || !LABEL_RE.test(label) || !seen.has(kind + ':' + label)) continue;
    counts[key] = value;
    computedTotal += value;
  }
  return {
    scope: 'proxy property identifiers and call/set counts only; no arguments, returns, snapshot text or script names',
    maxRecordDepth: MAX_RECORD_DEPTH,
    firstSeen: validOrder,
    counts,
    totalEvents: Math.min(computedTotal, 1e9),
    uniqueEvents: validOrder.length,
    droppedByCap: Math.max(0, Math.min(1e9, Math.floor(Number(raw.dropped) || 0))),
    truncated: raw.truncated === true,
  };
}

async function freePort() {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(() => resolve(port)); });
    server.on('error', reject);
  });
}

async function waitUntil(fn, timeout = 15000, interval = 80, label = 'condition') {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try { last = await fn(); if (last) return last; } catch (err) { last = err; }
    await sleep(interval);
  }
  throw new Error('Timeout waiting for ' + label + ': ' + String(last?.message || 'not ready').slice(0, 160));
}

async function api(pathname, opts = {}) {
  const method = String(opts.method || 'GET').toUpperCase();
  const headers = { ...(opts.headers || {}) };
  if (nodeCookies) headers.Cookie = nodeCookies;
  if (nodeCsrf && !['GET', 'HEAD', 'OPTIONS'].includes(method)) headers['X-CSRF-Token'] = nodeCsrf;
  if (typeof opts.body === 'string' && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
  const res = await fetch(base + pathname, { ...opts, headers });
  const text = await res.text();
  let data; try { data = text ? JSON.parse(text) : {}; } catch { data = null; }
  if (!res.ok) throw new Error('API ' + pathname.split('?')[0] + ' -> HTTP ' + res.status + (data && typeof data.code === 'string' ? ' ' + data.code.slice(0, 60) : ''));
  if (data === null) throw new Error('API ' + pathname.split('?')[0] + ' returned non-JSON');
  return data;
}

async function harnessLogin() {
  await waitUntil(async () => { try { return (await fetch(base + '/api/health')).ok; } catch { return false; } }, 20000, 120, 'temp backend health');
  const res = await fetch(base + '/login', {
    method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: base },
    body: new URLSearchParams({ username: AUTH_USER, password: AUTH_PASSWORD, next: '/' }).toString(),
  });
  assert.equal(res.status, 303, 'harness login accepted');
  const setCookies = res.headers.getSetCookie();
  nodeCookies = setCookies.map((value) => value.split(';')[0]).join('; ');
  const csrfPair = setCookies.map((value) => value.split(';')[0]).find((value) => value.startsWith('lin_csrf='));
  assert.ok(csrfPair && nodeCookies.includes('lin_session='), 'authenticated temp session issued');
  nodeCsrf = decodeURIComponent(csrfPair.slice('lin_csrf='.length));
}

async function directStage(pathname, token) {
  const headers = { Cookie: nodeCookies };
  if (token !== undefined) headers['X-Card-Stage-Lease'] = token;
  const res = await fetch(base + pathname, { headers });
  const text = await res.text();
  let body; try { body = text ? JSON.parse(text) : {}; } catch { body = {}; }
  return { status: res.status, body, text };
}

async function withTimeout(promise, ms, fallback) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((resolve) => { timer = setTimeout(() => resolve(fallback()), ms); })]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

const report = {
  artifactKind: 'local-only real-card runtime dependency gap probe',
  startedAt: new Date().toISOString(),
  finishedAt: null,
  commit: null,
  appVersion: null,
  environment: { node: process.version, browser: 'Edge headless', host: 'fresh authenticated temp backend + built app host page', cardExecutionLocation: 'opaque sandbox allow-scripts srcdoc iframe only' },
  card: { bytes: null, sha256Before: null, unchanged: null },
  bundle: null,
  gates: { importedInTempDataOnly: false, isolatedConsentGranted: false, shortLeaseIssued: false, bundleFetchedWithLeaseHeader: false, externalRequestsBlocked: 0, fatal: null },
  config: { scenarioTimeoutMs: TIMEOUT_MS, maxRounds: MAX_ROUNDS, settleMs: SETTLE_MS, maxRecordedUnique: MAX_RECORDED_UNIQUE, maxRecordDepth: MAX_RECORD_DEPTH },
  scenarios: [],
  persistence: { reportPath: '.tmp-card-gap/report.json', sourcePersisted: false, scriptNamesPersisted: false, snapshotOrMessageTextPersisted: false, rawErrorMessagesPersisted: false, fieldsPersisted: ['API-shaped proxy labels', 'call/get/set counts', 'redacted error names/tokens', 'numeric timings/counts/booleans'] },
};

function writeReport() {
  report.finishedAt = new Date().toISOString();
  fs.mkdirSync(OUT, { recursive: true });
  const localIgnore = path.join(OUT, '.gitignore');
  if (!fs.existsSync(localIgnore)) fs.writeFileSync(localIgnore, '*\n', 'ascii');
  fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2) + '\n');
}

let page = null;
let pageReusable = true;

async function runScenario({ id, instrumented, stubNames }) {
  const nonce = crypto.randomBytes(32).toString('hex');
  const srcdoc = instrumented ? buildInstrumentedSrcdoc(nonce, snapshot, scripts, stubNames) : buildCardStageExecutionSrcdoc(nonce, snapshot, scripts);
  const packet = buildCardStageExecutionPacket(nonce, scripts);
  const started = Date.now();
  const raw = await withTimeout(
    page.evaluate(({ fnKey, cfg }) => window[fnKey](cfg), { fnKey: HOST_FN, cfg: { nonce, srcdoc, snapshot, packet, timeoutMs: TIMEOUT_MS, settleMs: SETTLE_MS } }),
    TIMEOUT_MS + 7000,
    () => ({ state: 'host-unresponsive', ack: null, telemetry: null, frameErrors: [], events: [], sent: [], elapsedMs: Date.now() - started }),
  );
  const wallMs = Date.now() - started;
  if (raw.state === 'host-unresponsive') pageReusable = false;
  const errors = [];
  const seenErrors = new Set();
  function addError(safe, observations) {
    const key = safe.name + '|' + safe.message;
    if (seenErrors.has(key)) {
      const existing = errors.find((item) => item.name === safe.name && item.message === safe.message);
      if (existing) {
        if (existing.line === null && safe.line !== null) { existing.line = safe.line; existing.column = safe.column; }
        existing.observations += observations;
      }
      return;
    }
    seenErrors.add(key);
    errors.push({ ...safe, observations });
  }
  let ackCounts = null;
  if (raw.ack && typeof raw.ack === 'object') {
    const counts = raw.ack.counts || {};
    ackCounts = { received: Number(counts.received) || 0, executed: Number(counts.executed) || 0, failed: Number(counts.failed) || 0 };
    for (const entry of Array.isArray(raw.ack.errors) ? raw.ack.errors.slice(0, 32) : []) {
      if (!entry || typeof entry !== 'object') continue;
      addError(sanitizeObserved('', typeof entry.message === 'string' ? entry.message : '', null, null), 1);
    }
  }
  for (const entry of Array.isArray(raw.frameErrors) ? raw.frameErrors.slice(0, 12) : []) {
    if (!entry || typeof entry !== 'object') continue;
    addError(sanitizeObserved(entry.name, entry.message, entry.line, entry.column), 1);
  }
  classifyErrorContext(errors);
  const scenario = {
    id,
    instrumented,
    stubbedGlobals: instrumented ? [...stubNames] : [],
    timeoutMs: TIMEOUT_MS,
    state: typeof raw.state === 'string' ? raw.state : 'unknown',
    elapsedMs: Math.max(0, Math.min(1e9, Math.round(Number(raw.elapsedMs) || wallMs))),
    handshake: {
      events: (Array.isArray(raw.events) ? raw.events : []).filter((item) => typeof item === 'string' && /^itavern-stage-[a-z-]+$/.test(item)).slice(0, 64),
      sent: (Array.isArray(raw.sent) ? raw.sent : []).filter((item) => item === 'snapshot' || item === 'execution'),
      ackSeen: !!raw.ack,
    },
    ackCounts,
    errors,
    telemetry: normalizeTelemetry(raw.telemetry),
  };
  return scenario;
}

/** Reports only fixed cross-origin access pattern names found at an error location; never the source line. */
function classifyErrorContext(errors) {
  if (!scripts || !scripts.length) return;
  const lines = scripts[0].source.split('\n');
  for (const error of errors) {
    if (!Number.isInteger(error.line) || error.line < 1 || error.line > lines.length) continue;
    const line = lines[error.line - 1];
    if (typeof line !== 'string') continue;
    const patterns = [];
    const add = (label) => { if (!patterns.includes(label) && patterns.length < 12) patterns.push(label); };
    const owners = [
      ['window.parent', /\bwindow\s*\.\s*parent\b/],
      ['window.top', /\bwindow\s*\.\s*top\b/],
      ['window.opener', /\bwindow\s*\.\s*opener\b/],
      ['window.frameElement', /\bwindow\s*\.\s*frameElement\b/],
      ['document.domain', /\bdocument\s*\.\s*domain\b/],
    ];
    for (const [label, re] of owners) if (re.test(line)) add(label);
    for (const owner of ['window.parent', 'window.top', 'window.opener']) {
      const escaped = owner.replace('.', '\\s*\\.\\s*');
      const dot = new RegExp('\\b' + escaped + '\\s*\\.\\s*([A-Za-z_$][A-Za-z0-9_$]{0,47})', 'g');
      let m;
      while ((m = dot.exec(line)) && patterns.length < 12) add(owner + '.' + m[1]);
      const bracket = new RegExp('\\b' + escaped + '\\s*\\[\\s*[\'"]([A-Za-z_$][A-Za-z0-9_$]{0,47})[\'"]\\s*\\]', 'g');
      while ((m = bracket.exec(line)) && patterns.length < 12) add(owner + '[' + m[1] + ']');
    }
    error.locationContext = { lineInSource: true, lineLength: line.length, columnInBounds: error.column !== null && error.column <= line.length + 1, crossOriginPatterns: patterns };
  }
}

function missingIdentifier(scenario) {
  for (const error of scenario.errors) {
    if (error.name !== 'ReferenceError') continue;
    const match = /^([A-Za-z_$][A-Za-z0-9_$]{0,63}) is not defined$/.exec(error.message);
    if (match) return match[1];
  }
  return null;
}

function summarizeScenario(scenario) {
  const bits = [`state=${scenario.state}`, `ack=${scenario.ackCounts ? scenario.ackCounts.executed + '/' + scenario.ackCounts.received + ' executed, ' + scenario.ackCounts.failed + ' failed' : 'none'}`];
  if (scenario.errors.length) bits.push('errors=' + scenario.errors.map((error) => error.name + ': ' + error.message + (error.line !== null ? ' @' + error.line + ':' + error.column : '')).join('; '));
  if (scenario.telemetry) bits.push('apiIdentifiers=' + scenario.telemetry.uniqueEvents + ', events=' + scenario.telemetry.totalEvents + (scenario.telemetry.truncated ? ', truncated' : ''));
  return bits.join(' | ');
}

function printTelemetry(scenario, limit = 20) {
  const telemetry = scenario.telemetry;
  if (!telemetry) return;
  let shown = 0;
  for (const entry of telemetry.firstSeen) {
    if (shown >= limit) break;
    const count = telemetry.counts[entry.kind + ':' + entry.label] ?? 1;
    console.log('      ' + entry.kind + ' ' + entry.label + (count > 1 ? ' x' + count : ''));
    shown += 1;
  }
  if (telemetry.uniqueEvents > shown) console.log('      ... ' + (telemetry.uniqueEvents - shown) + ' more identifiers in .tmp-card-gap/report.json');
}

let snapshot = null;
let scripts = null;

async function main() {
  if (!EDGE) throw new Error('No Edge executable found; set BROWSER_PATH');
  if (!fs.existsSync(path.join(ROOT, 'dist', 'index.html'))) throw new Error('dist/index.html missing; build the app first');
  if (!fs.existsSync(CARD)) throw new Error('validation-only card not found at REAL_CARD_PATH / Downloads');
  fs.mkdirSync(OUT, { recursive: true });
  const localIgnore = path.join(OUT, '.gitignore');
  if (!fs.existsSync(localIgnore)) fs.writeFileSync(localIgnore, '*\n', 'ascii');

  try { report.commit = (await import('node:child_process')).execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim(); } catch { report.commit = null; }

  const originalBytes = fs.readFileSync(CARD);
  const beforeStat = fs.statSync(CARD);
  const beforeHash = sha256(originalBytes);
  report.card = { bytes: originalBytes.length, sha256Before: beforeHash, unchanged: null };

  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lin-tavern-card-gap-'));
  const dataDir = path.join(tempDir, 'data');
  const authFile = path.join(tempDir, 'auth.json');
  const salt = crypto.randomBytes(32);
  const iterations = 120000;
  fs.writeFileSync(authFile, JSON.stringify({ username: AUTH_USER, salt: salt.toString('hex'), iterations, password_hash: crypto.pbkdf2Sync(AUTH_PASSWORD, salt, iterations, 32, 'sha256').toString('hex') }), { mode: 0o600 });
  const port = await freePort();
  base = 'http://127.0.0.1:' + port;
  backend = spawn(process.env.PYTHON || 'python', ['-m', 'backend.main', '--host', '127.0.0.1', '--port', String(port), '--data-dir', dataDir, '--site-dir', path.join(ROOT, 'dist')], {
    cwd: ROOT,
    env: { ...process.env, LIN_TAVERN_AUTH_REQUIRED: '1', LIN_TAVERN_AUTH_FILE: authFile, LIN_TAVERN_SESSION_TTL: '3600', LIN_TAVERN_CHAT_MEDIA_WORKER: '0', LIN_TAVERN_STAGE_MAINTENANCE: '0', PYTHONIOENCODING: 'utf-8' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  backend.stdout.on('data', (chunk) => { backendLogTail.push(String(chunk)); if (backendLogTail.length > 20) backendLogTail.shift(); });
  backend.stderr.on('data', (chunk) => { backendLogTail.push(String(chunk)); if (backendLogTail.length > 20) backendLogTail.shift(); });
  await harnessLogin();

  console.log('importing validation card into throwaway temp data dir (in-place read only)');
  const form = new FormData();
  form.append('files', new Blob([originalBytes], { type: 'image/png' }), path.basename(CARD));
  const preview = await api('/api/import/preview', { method: 'POST', body: form });
  assert.ok(Array.isArray(preview.rows) && preview.rows.length === 1, 'import preview returned one row');
  const row = preview.rows[0];
  assert.match(String(row.status || ''), /ready/i, 'preview row is ready');
  const committed = await api('/api/import/commit', { method: 'POST', body: JSON.stringify({ ids: [row.id] }) });
  const result = committed.results?.[0] || {};
  assert.equal(result.ok, true, 'import commit succeeded');
  assert.equal(result.kind, 'character', 'import committed as character');
  const characterId = String(result.entityId || '');
  assert.ok(characterId, 'character id returned');
  report.gates.importedInTempDataOnly = true;

  const session = await api('/api/sessions', { method: 'POST', body: JSON.stringify({ charId: characterId, title: 'Synthetic gap-probe session' }) });
  assert.ok(session.id, 'synthetic session created');
  await api('/api/sessions/' + encodeURIComponent(session.id) + '/messages', { method: 'POST', body: JSON.stringify({ role: 'user', content: 'Synthetic gap-probe message only.' }) });

  await api('/api/card-scripts/settings', { method: 'PUT', body: JSON.stringify({ enabled: true, confirm: true }) });
  const state = await api('/api/card-scripts');
  const item = (state.items || []).find((entry) => entry.characterId === characterId);
  assert.ok(item && typeof item.fingerprint === 'string' && item.fingerprint, 'imported card script inventory available');
  const granted = await api('/api/card-scripts/' + encodeURIComponent(characterId) + '/grant', { method: 'POST', body: JSON.stringify({ fingerprint: item.fingerprint, scope: 'isolated', confirm: true }) });
  assert.equal(granted.item?.active, true, 'isolated consent active in temp backend');
  report.gates.isolatedConsentGranted = true;

  const issued = await api('/api/card-stage/leases', { method: 'POST', body: JSON.stringify({ characterId, sessionId: session.id, ttlSeconds: 300 }) });
  const leaseToken = issued.leaseToken;
  assert.match(leaseToken, /^[A-Za-z0-9_-]{43}$/, 'short-lived lease issued');
  report.gates.shortLeaseIssued = true;

  const snap = await directStage('/api/card-stage/snapshot', leaseToken);
  assert.equal(snap.status, 200, 'lease-gated snapshot available');
  snapshot = snap.body;
  assert.equal(snapshot.kind, 'card-stage.snapshot', 'snapshot type');
  assert.equal(snapshot.readOnly, true, 'snapshot read-only');
  const denied = await directStage('/api/card-stage/runtime-bundle');
  assert.equal(denied.status, 403, 'runtime bundle refused without lease header');
  const raw = await directStage('/api/card-stage/runtime-bundle', leaseToken);
  assert.equal(raw.status, 200, 'runtime bundle available with authenticated lease header');
  const bundle = raw.body;
  assert.equal(bundle.kind, 'card-stage.runtime-bundle', 'bundle type');
  assert.equal(bundle.protocolVersion, '1', 'bundle protocol');
  assert.equal(bundle.scope, 'isolated', 'bundle scope isolated');
  assert.ok(Array.isArray(bundle.scripts) && bundle.scripts.length > 0, 'bundle delivered enabled scripts');
  for (const script of bundle.scripts) {
    assert.equal(typeof script.source, 'string');
    assert.equal(script.size, Buffer.byteLength(script.source, 'utf8'), 'bundle byte length matches delivered script');
    assert.equal(script.sha256, sha256(Buffer.from(script.source, 'utf8')), 'bundle hash matches delivered script');
  }
  scripts = bundle.scripts.map((script) => ({ id: script.id, name: script.name, source: script.source }));
  report.gates.bundleFetchedWithLeaseHeader = true;
  report.bundle = {
    kind: bundle.kind, protocolVersion: bundle.protocolVersion, scope: bundle.scope,
    executionEnabled: bundle.executionEnabled === true,
    scriptCount: scripts.length,
    totalBytes: bundle.totalBytes,
    sizesBytes: bundle.scripts.map((script) => script.size),
    omittedDisabledScripts: bundle.omittedDisabledScripts,
    inlineScriptsOmitted: bundle.inlineScriptsOmitted === true,
    deniedWithoutLease: { status: denied.status, code: typeof denied.body.code === 'string' ? denied.body.code : null },
    sourcePersisted: false,
  };
  assert.ok(!raw.text.includes(leaseToken), 'bundle response does not echo raw lease token');
  console.log(`temp bundle: ${report.bundle.scriptCount} script(s), ${report.bundle.totalBytes} bytes, executionEnabled=${report.bundle.executionEnabled}, scope=${report.bundle.scope}`);

  browser = await chromium.launch({ headless: true, executablePath: EDGE, args: ['--disable-gpu', '--disable-background-networking'] });
  const context = await browser.newContext({ viewport: { width: 1200, height: 800 }, deviceScaleFactor: 1 });
  const externalRequests = [];
  const baseOrigin = new URL(base).origin;
  await context.route('**/*', async (route) => {
    const url = route.request().url();
    let parsed; try { parsed = new URL(url); } catch { try { await route.continue(); } catch { /* page closed */ } return; }
    if (parsed.origin === baseOrigin) { try { await route.continue(); } catch { /* page closed */ } return; }
    externalRequests.push(parsed.hostname);
    try { await route.abort('blockedbyclient'); } catch { /* page closed */ }
  });
  page = await context.newPage();
  page.setDefaultTimeout(15000);
  const dialogs = [];
  page.on('dialog', (dialog) => { dialogs.push(dialog.type()); dialog.dismiss().catch(() => {}); });
  // Deliberately do not collect raw console/pageerror text: an untrusted script error could include source fragments.

  await page.goto(base + '/login', { waitUntil: 'domcontentloaded' });
  await page.locator('#login-username').fill(AUTH_USER);
  await page.locator('#login-password').fill(AUTH_PASSWORD);
  await Promise.all([
    page.waitForURL((url) => url.pathname === '/' || url.pathname === '/index.html', { timeout: 18000 }),
    page.locator('#login-form button[type="submit"]').click(),
  ]);
  await page.waitForFunction(() => window.__itavern?.app?.loaded === true, null, { timeout: 26000 });
  const version = await page.evaluate(() => window.__itavern?.app?.version ?? null).catch(() => null);
  report.appVersion = typeof version === 'string' ? version.slice(0, 40) : null;
  await page.evaluate(installGapHost, { fnKey: HOST_FN, stateKey: HOST_STATE });

  console.log('running baseline (no stubs) inside opaque sandboxed frame with host timeout');
  const baseline = await runScenario({ id: 'baseline-no-stubs', instrumented: false, stubNames: [] });
  report.scenarios.push(baseline);
  console.log('  ' + baseline.id + ': ' + summarizeScenario(baseline));

  if (pageReusable) {
    console.log('running instrumented-observer (no proxy stubs) to locate the first baseline error');
    const observer = await runScenario({ id: 'instrumented-observer-no-stubs', instrumented: true, stubNames: [] });
    report.scenarios.push(observer);
    console.log('  ' + observer.id + ': ' + summarizeScenario(observer));
    if (observer.telemetry) printTelemetry(observer);
  }

  const stubbed = [];
  const firstMissing = missingIdentifier(baseline);
  if (firstMissing) stubbed.push(firstMissing);
  let rounds = 0;
  while (pageReusable && stubbed.length > 0 && rounds < MAX_ROUNDS) {
    rounds += 1;
    const id = 'instrumented-round-' + rounds;
    console.log('running ' + id + ' with stub(s): ' + stubbed.join(', '));
    const scenario = await runScenario({ id, instrumented: true, stubNames: stubbed });
    report.scenarios.push(scenario);
    console.log('  ' + id + ': ' + summarizeScenario(scenario));
    if (scenario.telemetry) printTelemetry(scenario);
    const nextMissing = missingIdentifier(scenario);
    if (nextMissing && !stubbed.includes(nextMissing)) { stubbed.push(nextMissing); continue; }
    break;
  }
  if (rounds >= MAX_ROUNDS && pageReusable) console.log('round cap reached (' + MAX_ROUNDS + ')');

  report.gates.externalRequestsBlocked = externalRequests.length;
  report.gates.dialogsDismissed = dialogs.length;
}

const started = Date.now();
try {
  await main();
} catch (err) {
  report.gates.fatal = String(err?.message || err).replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 240);
  console.error('FATAL ' + report.gates.fatal);
} finally {
  if (browser) { try { await browser.close(); } catch { /* ignore */ } }
  if (backend) { try { backend.kill(); } catch { /* ignore */ } }
  await sleep(350);
  try {
    const afterBytes = fs.readFileSync(CARD);
    const afterStat = fs.statSync(CARD);
    report.card.unchanged = afterBytes.equals(fs.readFileSync(CARD)) && sha256(afterBytes) === report.card.sha256Before && afterStat.size === afterBytes.length;
    report.card.unchanged = report.card.unchanged && afterBytes.length === report.card.bytes;
  } catch { report.card.unchanged = false; }
  if (tempDir) { try { fs.rmSync(tempDir, { recursive: true, force: true }); report.gates.tempDataCleaned = !fs.existsSync(tempDir); } catch { report.gates.tempDataCleaned = false; } }
  report.elapsedMs = Date.now() - started;
  try { writeReport(); } catch (err) { console.error('could not persist sanitized report: ' + String(err?.message || err).slice(0, 120)); }
}

console.log('\n=== runtime dependency gap probe summary (aggregates only) ===');
for (const scenario of report.scenarios) {
  console.log(scenario.id + ': ' + summarizeScenario(scenario));
  if (scenario.telemetry) {
    for (const entry of scenario.telemetry.firstSeen) {
      const count = scenario.telemetry.counts[entry.kind + ':' + entry.label] ?? 1;
      if (['get', 'call', 'set', 'construct', 'installError'].includes(entry.kind)) console.log('  ' + entry.kind + ' ' + entry.label + ' x' + count);
      else console.log('  ' + entry.kind + ' ' + entry.label + ' x' + count);
    }
  }
  for (const error of scenario.errors) console.log('  error ' + error.name + ': ' + error.message + (error.line !== null ? ' @' + error.line + ':' + error.column : '') + (error.locationContext?.crossOriginPatterns?.length ? ' patterns=' + error.locationContext.crossOriginPatterns.join(',') : ''));
}
if (report.gates.fatal) console.log('fatal: ' + report.gates.fatal);
console.log('card bytes unchanged=' + report.card.unchanged + '; temp data cleaned=' + report.gates.tempDataCleaned + '; report=.tmp-card-gap/report.json');
if (report.gates.fatal || report.gates.bundleFetchedWithLeaseHeader !== true || report.scenarios.length === 0) process.exitCode = 1;
