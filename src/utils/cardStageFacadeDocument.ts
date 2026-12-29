/**
 * Experimental window-facade document for opaque Card Stage frames.
 * Not mounted by product UI and not a TavernHelper runtime. The browser sandbox remains the
 * isolation boundary; this file only shadows common window globals for script compatibility.
 */
import {
  buildCardStageExecutionSrcdoc,
  type CardStageExecutionFrameProbes,
  type CardStageExecutionPacketScript,
  type CardStageRuntimeScript,
} from './cardStageExecutionDocument';
import type { CardStageSnapshot } from './cardStageDocument';
import {
  CARD_STAGE_VENDOR_JQUERY_VERSION,
  getVendorJquerySource,
} from './vendorJquery';

export const CARD_STAGE_FACADE_PROTOCOL_VERSION = '1';
export const CARD_STAGE_FACADE_MARKER = 'facade-experiment';
export const CARD_STAGE_FACADE_PACKET_TYPE = 'itavern-stage-facade-execution';
export const CARD_STAGE_FACADE_ACK_TYPE = 'itavern-stage-facade-result';
export const CARD_STAGE_FACADE_TELEMETRY_TYPE = 'itavern-stage-telemetry';
export const CARD_STAGE_FACADE_TELEMETRY_DELAYS_MS = [100, 500, 1500, 3000] as const;

export interface CardStageFacadeExecutionPacket {
  type: typeof CARD_STAGE_FACADE_PACKET_TYPE;
  protocolVersion: typeof CARD_STAGE_FACADE_PROTOCOL_VERSION;
  nonce: string;
  scripts: CardStageExecutionPacketScript[];
}

export interface CardStageFacadeScriptError {
  index: number;
  id: string;
  name: string;
  message: string;
  line: number | null;
  column: number | null;
}

export interface CardStageFacadeMemoryStats {
  localStorageEntries: number;
  localStorageBytes: number;
  sessionStorageEntries: number;
  sessionStorageBytes: number;
  blockedIndexedDB: true;
}

export interface CardStageFacadeVendorStats {
  jquery: {
    requestedVersion: string;
    loadedVersion: string | null;
    loaded: boolean;
  };
}

/** Fixed-shape, bounded diagnostic counters. Argument values, listener payloads and script text are never kept. */
export interface CardStageFacadeHostApiSignature {
  argCount: number;
  types: string[];
  count: number;
}

export interface CardStageFacadeHostApiCall {
  name: string;
  count: number;
  rejected: number;
  threw: number;
  signatures: CardStageFacadeHostApiSignature[];
  omittedSignatures: number;
}

export interface CardStageFacadeHostEventName {
  name: string;
  on: number;
  once: number;
  emit: number;
  removed: number;
  active: number;
}

export interface CardStageFacadeHostDiagnostics {
  apiCalls: {
    total: number;
    rejected: number;
    threw: number;
    calls: CardStageFacadeHostApiCall[];
    droppedNames: number;
    droppedCalls: number;
  };
  events: {
    registrations: number;
    emits: number;
    removals: number;
    activeListeners: number;
    names: CardStageFacadeHostEventName[];
    droppedNames: number;
    droppedCalls: number;
    unknownConstants: { name: string; count: number }[];
    droppedUnknownConstants: number;
  };
}

export interface CardStageFacadeResultAck {
  type: typeof CARD_STAGE_FACADE_ACK_TYPE;
  protocolVersion: typeof CARD_STAGE_FACADE_PROTOCOL_VERSION;
  nonce: string;
  marker: typeof CARD_STAGE_FACADE_MARKER;
  counts: { received: number; executed: number; failed: number };
  errors: CardStageFacadeScriptError[];
  elapsedMs: number;
  probes: CardStageExecutionFrameProbes;
  facade: CardStageFacadeMemoryStats;
  vendor: CardStageFacadeVendorStats;
  hostFacade: CardStageFacadeHostDiagnostics;
}

export type CardStageFacadeTelemetryErrorCode =
  | 'error' | 'type-error' | 'reference-error' | 'reference-missing' | 'not-callable' | 'not-iterable'
  | 'null-property-read' | 'null-property-write' | 'null-destructure' | 'syntax-error' | 'security-error'
  | 'dom-exception' | 'range-error' | 'uri-error' | 'eval-error' | 'aggregate-error' | 'quota-exceeded'
  | 'host-api-unavailable' | 'non-error' | 'non-error-rejection' | 'resource-error';

export interface CardStageFacadeTelemetryErrorEntry {
  kind: 'error' | 'unhandledrejection';
  code: CardStageFacadeTelemetryErrorCode;
  name: string;
  symbol?: string;
  api?: string;
  value?: 'undefined' | 'null';
  line: number | null;
  column: number | null;
  count: number;
}

export interface CardStageFacadeTelemetryTimers {
  scheduled: number;
  fired: number;
  cleared: number;
  pending: number;
  intervalsScheduled: number;
  intervalTicks: number;
  maxDelayMs: number;
  delaysAtLeast1s: number;
  delaysAtLeast5s: number;
  trackingCapped: boolean;
}

export interface CardStageFacadeTelemetryDom {
  observed: boolean;
  elementCount: number;
  baselineElementCount: number;
  elementDelta: number;
  textLength: number;
  baselineTextLength: number;
  textDelta: number;
  sinceCompleteElementDelta: number;
  sinceCompleteTextDelta: number;
  mutations: number;
  addedElements: number;
  removedElements: number;
  addedTextNodes: number;
  removedTextNodes: number;
  attributeChanges: number;
  characterDataChanges: number;
}

/** Post-ack observation only: aggregates and redacted error classes, never source, stacks or raw messages. */
export interface CardStageFacadeTelemetry {
  type: typeof CARD_STAGE_FACADE_TELEMETRY_TYPE;
  protocolVersion: typeof CARD_STAGE_FACADE_PROTOCOL_VERSION;
  nonce: string;
  marker: typeof CARD_STAGE_FACADE_MARKER;
  sequence: number;
  final: boolean;
  elapsedMs: number;
  sinceFinishMs: number;
  errors: {
    windowErrors: number;
    unhandledRejections: number;
    unrecorded: number;
    entries: CardStageFacadeTelemetryErrorEntry[];
  };
  timers: CardStageFacadeTelemetryTimers;
  dom: CardStageFacadeTelemetryDom;
  globals: Record<string, boolean>;
  jquery: { active: boolean; version: string | null; ready: boolean };
  hostFacade: CardStageFacadeHostDiagnostics;
}

function assertNonce(nonce: string): void {
  if (typeof nonce !== 'string' || !/^[0-9a-f]{64}$/.test(nonce)) throw new Error('invalid card stage facade nonce');
}

function assertScripts(scripts: readonly CardStageRuntimeScript[]): void {
  if (!Array.isArray(scripts)) throw new Error('card stage facade scripts must be an array');
  for (const script of scripts) {
    if (script === null || typeof script !== 'object' || Array.isArray(script)
      || typeof script.id !== 'string' || typeof script.name !== 'string' || typeof script.source !== 'string') {
      throw new Error('invalid card stage facade script');
    }
  }
}

/**
 * Extends the fixed inert transport document with a facade executor. The raw executor is removed,
 * so only the facade wrapper receives script text. Sources and snapshot never enter this markup.
 */
export function buildCardStageFacadeSrcdoc(
  nonce: string,
  snapshot: CardStageSnapshot,
  scripts: readonly CardStageRuntimeScript[],
): string {
  assertNonce(nonce);
  assertScripts(scripts);
  const base = buildCardStageExecutionSrcdoc(nonce, snapshot, []);
  const rawStart = base.indexOf(RAW_BOOTSTRAP_OPEN);
  const bodyEnd = base.lastIndexOf('</body>');
  if (rawStart < 0 || bodyEnd <= rawStart) throw new Error('card stage facade could not replace the raw executor');
  const oldBody = '<body data-stage-execution="probe-only">';
  const newBody = '<body data-stage-execution="facade-experiment" data-stage-facade="memory-shadow">';
  let document = base.slice(0, rawStart) + FACADE_BOOTSTRAP + '\n' + base.slice(bodyEnd);
  if (!document.includes(oldBody)) throw new Error('card stage facade could not mark the execution document');
  document = document.replace(oldBody, newBody);
  return document;
}

/** Copies only id/name/source into the in-memory packet; sources are never serialized into srcdoc. */
export function buildCardStageFacadePacket(
  nonce: string,
  scripts: readonly CardStageRuntimeScript[],
): CardStageFacadeExecutionPacket {
  assertNonce(nonce);
  assertScripts(scripts);
  return {
    type: CARD_STAGE_FACADE_PACKET_TYPE,
    protocolVersion: CARD_STAGE_FACADE_PROTOCOL_VERSION,
    nonce,
    scripts: scripts.map((script) => ({ id: script.id, name: script.name, source: script.source })),
  };
}

const RAW_BOOTSTRAP_OPEN = '<script data-stage-execution-bootstrap="probe-only">';

const FACADE_BOOTSTRAP = `<script data-stage-facade-bootstrap="experiment">
(function () {
  'use strict';
  var expectedNonce = document.documentElement.getAttribute('data-stage-nonce') || '';
  if (!/^[0-9a-f]{64}$/.test(expectedNonce)) return;
  var nativeWindow = window;
  var nativeParent = nativeWindow.parent;
  var nativePost = nativeParent && typeof nativeParent.postMessage === 'function' ? nativeParent.postMessage.bind(nativeParent) : null;
  var nativeNow = typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now.bind(performance) : null;
  // Saved before instrumentation so telemetry polling never counts itself or depends on card-modified globals.
  var nativeTimers = {
    setTimeout: typeof nativeWindow.setTimeout === 'function' ? nativeWindow.setTimeout.bind(nativeWindow) : null,
    setInterval: typeof nativeWindow.setInterval === 'function' ? nativeWindow.setInterval.bind(nativeWindow) : null,
    clearTimeout: typeof nativeWindow.clearTimeout === 'function' ? nativeWindow.clearTimeout.bind(nativeWindow) : null,
    clearInterval: typeof nativeWindow.clearInterval === 'function' ? nativeWindow.clearInterval.bind(nativeWindow) : null
  };
  var MAX_SCRIPTS = 32;
  var MAX_ERROR_TEXT = 2000;
  var STORAGE_QUOTA_BYTES = 1024 * 1024;
  var STORAGE_KEY_MAX_BYTES = 512;
  var TELEMETRY_DELAYS = [100, 500, 1500, 3000];
  var MAX_TELEMETRY_ERRORS = 24;
  var MAX_TRACKED_TIMERS = 2048;
  var MAX_COUNTER = 1000000000;
  var MAX_TIMER_DELAY = 2147483647;
  var GLOBAL_API_NAMES = ['TavernHelper', 'SillyTavern', 'eventOn', 'eventOnce', 'eventEmit', 'eventRemoveListener', 'getVariables', 'replaceVariables', 'getChatMessages', 'getLorebookEntries', 'toastr', 'Mvu'];
  // Pinned vendor text is fixed at build time, never accepted from a packet or card.
  var JQUERY_VERSION = '${CARD_STAGE_VENDOR_JQUERY_VERSION}';
  var JQUERY_SOURCE = ${JSON.stringify(getVendorJquerySource())};

  function post(message) { if (nativePost) nativePost(message, '*'); }
  function isRecord(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
  function blocked(operation) { try { operation(); return false; } catch (error) { return true; } }

  function quotaError() {
    try { return new DOMException('MemoryStorage quota exceeded', 'QuotaExceededError'); }
    catch (error) { var fallback = new Error('MemoryStorage quota exceeded'); fallback.name = 'QuotaExceededError'; return fallback; }
  }
  function deniedIndexedDbError() {
    try { return new DOMException('indexedDB is blocked by the Card Stage facade', 'SecurityError'); }
    catch (error) { var fallback = new Error('indexedDB is blocked by the Card Stage facade'); fallback.name = 'SecurityError'; return fallback; }
  }
  function utf8ByteLength(text) {
    var bytes = 0;
    for (var i = 0; i < text.length; i += 1) {
      var code = text.charCodeAt(i);
      if (code < 0x80) bytes += 1;
      else if (code < 0x800) bytes += 2;
      else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
        var next = text.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) { bytes += 4; i += 1; } else bytes += 3;
      } else bytes += 3;
    }
    return bytes;
  }
  function toStorageString(value) {
    if (typeof value === 'symbol') throw new TypeError('Cannot convert a Symbol value to a string');
    return String(value);
  }
  function checkedStorageKey(key) {
    var text = toStorageString(key);
    if (utf8ByteLength(text) > STORAGE_KEY_MAX_BYTES) throw quotaError();
    return text;
  }

  // The backing Map and byte counter stay in this closure; scripts only receive the bounded API.
  function createMemoryStorage() {
    var items = new Map();
    var totalBytes = 0;
    var api = {
      get length() { return items.size; },
      key: function (index) {
        var position = Number(index);
        if (position !== position) position = 0;
        position = position < 0 ? Math.ceil(position) : Math.floor(position);
        if (!(position >= 0) || position >= items.size) return null;
        var cursor = items.keys();
        for (var i = 0; i < position; i += 1) cursor.next();
        var entry = cursor.next();
        return entry.done ? null : entry.value;
      },
      getItem: function (key) {
        var text = checkedStorageKey(key);
        return items.has(text) ? items.get(text) : null;
      },
      setItem: function (key, value) {
        var keyText = checkedStorageKey(key);
        var valueText = toStorageString(value);
        var keyBytes = utf8ByteLength(keyText);
        var valueBytes = utf8ByteLength(valueText);
        if (keyBytes + valueBytes > STORAGE_QUOTA_BYTES) throw quotaError();
        var previousBytes = 0;
        if (items.has(keyText)) previousBytes = keyBytes + utf8ByteLength(items.get(keyText));
        var nextTotal = totalBytes - previousBytes + keyBytes + valueBytes;
        if (nextTotal > STORAGE_QUOTA_BYTES) throw quotaError();
        items.set(keyText, valueText);
        totalBytes = nextTotal;
      },
      removeItem: function (key) {
        var text = checkedStorageKey(key);
        if (!items.has(text)) return;
        totalBytes -= utf8ByteLength(text) + utf8ByteLength(items.get(text));
        items.delete(text);
      },
      clear: function () { items.clear(); totalBytes = 0; }
    };
    return { api: Object.freeze(api), entries: function () { return items.size; }, bytes: function () { return totalBytes; } };
  }

  var localBacking = createMemoryStorage();
  var sessionBacking = createMemoryStorage();
  var memoryStorage = localBacking.api;
  var memorySessionStorage = sessionBacking.api;
  function blockedOperation() { throw deniedIndexedDbError(); }
  var blockedIDB = Object.freeze({ open: blockedOperation, deleteDatabase: blockedOperation, cmp: blockedOperation, databases: blockedOperation });

  function createFacadeDocument(realDocument, getFacadeWindow) {
    var target = {};
    var bound = new Map();
    return new Proxy(target, {
      get: function (ignored, property) {
        if (property === 'defaultView') return getFacadeWindow();
        var value = Reflect.get(realDocument, property, realDocument);
        if (typeof value === 'function') {
          if (bound.has(property)) return bound.get(property);
          var wrapped = value.bind(realDocument);
          bound.set(property, wrapped);
          return wrapped;
        }
        return value;
      },
      set: function (ignored, property, value) { return Reflect.set(realDocument, property, value, realDocument); },
      has: function (ignored, property) { return property === 'defaultView' || Reflect.has(realDocument, property); },
      deleteProperty: function (ignored, property) {
        if (property === 'defaultView') return false;
        return Reflect.deleteProperty(realDocument, property);
      },
      defineProperty: function (ignored, property, descriptor) {
        if (property === 'defaultView') return false;
        return Reflect.defineProperty(realDocument, property, descriptor);
      }
    });
  }

  function createFacadeWindow(realWindow, realDocument, local, session, idb, provisions) {
    // Native target keeps descriptor/ownKeys invariants valid for non-configurable window properties.
    var target = realWindow;
    var bound = new Map();
    var selfProps = Object.create(null);
    selfProps.window = true;
    selfProps.self = true;
    selfProps.globalThis = true;
    selfProps.parent = true;
    selfProps.top = true;
    selfProps.frames = true;
    function hasProvision(property) {
      return typeof property === 'string' && Object.prototype.hasOwnProperty.call(provisions, property);
    }
    function shadowed(property) {
      return typeof property === 'string' && (selfProps[property] === true || property === 'document'
        || property === 'localStorage' || property === 'sessionStorage' || property === 'indexedDB' || hasProvision(property));
    }
    var proxy = new Proxy(target, {
      get: function (ignored, property) {
        if (typeof property === 'string') {
          if (selfProps[property] === true) return proxy;
          if (property === 'document') return realDocument;
          if (property === 'localStorage') return local;
          if (property === 'sessionStorage') return session;
          if (property === 'indexedDB') return idb;
          // Diagnostic host API shadows exist only on this facade, never on the native frame globals.
          if (hasProvision(property)) return provisions[property];
        }
        var value = Reflect.get(realWindow, property, realWindow);
        // jQuery is a function object with static APIs; binding it would hide fn/ajax/etc.
        if (typeof property === 'string' && (property === '$' || property === 'jQuery')) return value;
        if (typeof value === 'function') {
          if (bound.has(property)) return bound.get(property);
          var wrapped = value.bind(realWindow);
          bound.set(property, wrapped);
          return wrapped;
        }
        return value;
      },
      set: function (ignored, property, value) {
        if (shadowed(property)) return false;
        return Reflect.set(realWindow, property, value, realWindow);
      },
      has: function (ignored, property) {
        if (shadowed(property)) return true;
        return Reflect.has(realWindow, property);
      },
      getOwnPropertyDescriptor: function (ignored, property) {
        if (hasProvision(property)) return { value: provisions[property], writable: false, enumerable: true, configurable: true };
        return Reflect.getOwnPropertyDescriptor(realWindow, property);
      },
      ownKeys: function () {
        var keys = Reflect.ownKeys(realWindow);
        for (var key in provisions) if (!keys.includes(key)) keys.push(key);
        return keys;
      },
      deleteProperty: function (ignored, property) {
        if (shadowed(property)) return false;
        return Reflect.deleteProperty(realWindow, property);
      },
      defineProperty: function (ignored, property, descriptor) {
        if (shadowed(property)) return false;
        return Reflect.defineProperty(realWindow, property, descriptor);
      }
    });
    return proxy;
  }

  // In-frame diagnostic provisioning only: a real frame-local event bus and explicit unavailable
  // helper stubs. Nothing here reads host storage, calls a model/backend, or emits real ST events.
  var HOST_API_ERROR_CODE = 'ITA_HOST_API_UNAVAILABLE';
  var MAX_HOST_API_NAMES = 96;
  var MAX_HOST_EVENT_NAMES = 128;
  var MAX_HOST_CALL_SIGNATURES = 8;
  var MAX_HOST_CALL_ARGS = 16;
  var MAX_HOST_UNKNOWN_CONSTANTS = 32;
  var API_IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/;
  var HOST_EVENT_REPORT_RE = /^[a-z][a-z0-9_.:-]{0,79}$/;
  var HOST_EVENT_VALUES = [
    'app_ready', 'extras_connected', 'settings_loaded', 'settings_updated', 'settings_saved',
    'message_sent', 'message_received', 'message_edited', 'message_deleted', 'message_updated',
    'message_swiped', 'message_swipe_deleted', 'generation_started', 'generation_stopped',
    'generation_ended', 'generation_after_commands', 'generation_before_commands',
    'chat_id_changed', 'chat_loaded', 'chat_created', 'chat_deleted', 'chat_branch_updated',
    'character_message_rendered', 'user_message_rendered', 'stream_token_received', 'worldinfo_updated'
  ];
  var HOST_EVENT_ALIASES = Object.create(null);
  for (var hostEventIndex = 0; hostEventIndex < HOST_EVENT_VALUES.length; hostEventIndex += 1) {
    var hostEventValue = HOST_EVENT_VALUES[hostEventIndex];
    HOST_EVENT_ALIASES[hostEventValue] = hostEventValue;
    HOST_EVENT_ALIASES[hostEventValue.toUpperCase()] = hostEventValue;
  }
  // ST's CHAT_CHANGED value is chat_id_changed; accept both its actual value and uppercase usage.
  HOST_EVENT_ALIASES.CHAT_CHANGED = 'chat_id_changed';
  HOST_EVENT_ALIASES.chat_changed = 'chat_id_changed';
  HOST_EVENT_ALIASES.GENERATION_END = 'generation_ended';
  HOST_EVENT_ALIASES.generation_end = 'generation_ended';
  var hostApiTotals = { total: 0, rejected: 0, threw: 0, droppedNames: 0, droppedCalls: 0 };
  var hostApiRecords = new Map();
  var hostEventTotals = { registrations: 0, emits: 0, removals: 0, activeListeners: 0, droppedNames: 0, droppedCalls: 0, droppedUnknownConstants: 0 };
  var hostEventRecords = new Map();
  var hostUnknownEventConstants = new Map();

  function TavernHelperUnavailableError(apiName) {
    var safeName = safeSymbol(apiName);
    var error = new Error(safeName ? 'ITA host API unavailable: ' + safeName : 'ITA host API unavailable');
    try { Object.setPrototypeOf(error, TavernHelperUnavailableError.prototype); } catch (ignored) {}
    error.name = 'TavernHelperUnavailableError';
    error.code = HOST_API_ERROR_CODE;
    if (safeName) error.api = safeName;
    return error;
  }
  TavernHelperUnavailableError.prototype = Object.create(Error.prototype);
  TavernHelperUnavailableError.prototype.constructor = TavernHelperUnavailableError;

  function argumentTypeName(value) {
    try {
      if (value === null) return 'null';
      if (Array.isArray(value)) return 'array';
      return typeof value;
    } catch (ignored) { return 'unknown'; }
  }
  function recordHostApiCall(name, outcome, args) {
    bump(hostApiTotals, 'total');
    if (outcome === 'rejected') bump(hostApiTotals, 'rejected'); else bump(hostApiTotals, 'threw');
    var safeName = typeof name === 'string' ? safeSymbol(name) : null;
    if (!safeName) { bump(hostApiTotals, 'droppedCalls'); return; }
    var record = hostApiRecords.get(safeName);
    if (!record) {
      if (hostApiRecords.size >= MAX_HOST_API_NAMES) { bump(hostApiTotals, 'droppedNames'); bump(hostApiTotals, 'droppedCalls'); return; }
      record = { name: safeName, count: 0, rejected: 0, threw: 0, signatures: [], signatureIndex: new Map(), omittedSignatures: 0 };
      hostApiRecords.set(safeName, record);
    }
    bump(record, 'count');
    bump(record, outcome === 'rejected' ? 'rejected' : 'threw');
    var argCount = 0;
    try { argCount = args.length; } catch (ignored) { argCount = 0; }
    if (!(argCount >= 0) || argCount > MAX_COUNTER) argCount = 0;
    var types = [];
    var keep = Math.min(argCount, MAX_HOST_CALL_ARGS);
    for (var i = 0; i < keep; i += 1) types.push(argumentTypeName(args[i]));
    var signatureKey = String(argCount) + ':' + types.join(',');
    var signature = record.signatureIndex.get(signatureKey);
    if (signature) { bump(signature, 'count'); return; }
    if (record.signatures.length < MAX_HOST_CALL_SIGNATURES) {
      signature = { argCount: argCount, types: types, count: 1 };
      record.signatures.push(signature);
      record.signatureIndex.set(signatureKey, signature);
    } else bump(record, 'omittedSignatures');
  }
  function createUnavailableApi(name) {
    return function () {
      var args = arguments;
      recordHostApiCall(name, 'rejected', args);
      return Promise.reject(new TavernHelperUnavailableError(name));
    };
  }

  function eventTelemetryName(key) {
    return typeof key === 'string' && HOST_EVENT_REPORT_RE.test(key) ? key : null;
  }
  function hostEventRecord(key) {
    var name = eventTelemetryName(key);
    if (name === null) { bump(hostEventTotals, 'droppedCalls'); return null; }
    var record = hostEventRecords.get(name);
    if (record) return record;
    if (hostEventRecords.size >= MAX_HOST_EVENT_NAMES) { bump(hostEventTotals, 'droppedNames'); bump(hostEventTotals, 'droppedCalls'); return null; }
    record = { name: name, on: 0, once: 0, emit: 0, removed: 0, active: 0 };
    hostEventRecords.set(name, record);
    return record;
  }
  function normalizeHostEventName(name) {
    if (typeof name !== 'string') return name;
    if (Object.prototype.hasOwnProperty.call(HOST_EVENT_ALIASES, name)) return HOST_EVENT_ALIASES[name];
    if (/^[A-Z][A-Z0-9_]{0,79}$/.test(name)) return name.toLowerCase();
    return name;
  }
  function createHostEventBus() {
    var listeners = new Map();
    var bus = {};
    function removeEntry(key, entry) {
      var list = listeners.get(key);
      if (!list) return false;
      var index = list.indexOf(entry);
      if (index < 0) return false;
      list.splice(index, 1);
      if (list.length === 0) listeners.delete(key);
      bump(hostEventTotals, 'removals');
      if (hostEventTotals.activeListeners > 0) hostEventTotals.activeListeners -= 1;
      var record = hostEventRecords.get(eventTelemetryName(key));
      if (record) { bump(record, 'removed'); if (record.active > 0) record.active -= 1; }
      return true;
    }
    function addListener(event, listener, once) {
      if (typeof listener !== 'function') throw new TypeError('eventSource listener must be a function');
      var key = normalizeHostEventName(event);
      var list = listeners.get(key);
      if (!list) { list = []; listeners.set(key, list); }
      list.push({ listener: listener, once: once });
      bump(hostEventTotals, 'registrations');
      bump(hostEventTotals, 'activeListeners');
      var record = hostEventRecord(key);
      if (record) { bump(record, once ? 'once' : 'on'); bump(record, 'active'); }
      return bus;
    }
    bus.on = function (event, listener) { return addListener(event, listener, false); };
    bus.once = function (event, listener) { return addListener(event, listener, true); };
    bus.emit = function (event) {
      var key = normalizeHostEventName(event);
      bump(hostEventTotals, 'emits');
      var record = hostEventRecord(key);
      if (record) bump(record, 'emit');
      var list = listeners.get(key);
      if (!list || list.length === 0) return false;
      var snapshot = list.slice();
      var args = Array.prototype.slice.call(arguments, 1);
      for (var i = 0; i < snapshot.length; i += 1) {
        var entry = snapshot[i];
        if (list.indexOf(entry) < 0) continue;
        if (entry.once) removeEntry(key, entry);
        entry.listener.apply(bus, args);
      }
      return true;
    };
    bus.removeListener = function (event, listener) {
      if (typeof listener !== 'function') throw new TypeError('eventSource listener must be a function');
      var key = normalizeHostEventName(event);
      var list = listeners.get(key);
      if (list) {
        for (var i = list.length - 1; i >= 0; i -= 1) {
          if (list[i].listener === listener) { removeEntry(key, list[i]); break; }
        }
      }
      return bus;
    };
    return bus;
  }

  function recordUnknownEventConstant(key) {
    if (typeof key !== 'string' || !API_IDENTIFIER_RE.test(key)) { bump(hostEventTotals, 'droppedUnknownConstants'); return; }
    var existing = hostUnknownEventConstants.get(key);
    if (existing) { bump(existing, 'count'); return; }
    if (hostUnknownEventConstants.size >= MAX_HOST_UNKNOWN_CONSTANTS) { bump(hostEventTotals, 'droppedUnknownConstants'); return; }
    hostUnknownEventConstants.set(key, { name: key, count: 1 });
  }
  function createHostEventConstants() {
    var target = Object.create(null);
    for (var i = 0; i < HOST_EVENT_VALUES.length; i += 1) {
      var value = HOST_EVENT_VALUES[i];
      target[value] = value;
      target[value.toUpperCase()] = value;
    }
    target.CHAT_CHANGED = 'chat_id_changed';
    target.chat_changed = 'chat_id_changed';
    target.GENERATION_END = 'generation_ended';
    target.generation_end = 'generation_ended';
    return new Proxy(target, {
      get: function (ignored, property) {
        if (typeof property !== 'string') return undefined;
        if (property === 'then' || property === 'toJSON' || property === 'valueOf' || property === 'toString' || property === 'constructor') return undefined;
        if (Object.prototype.hasOwnProperty.call(target, property)) return target[property];
        recordUnknownEventConstant(property);
        return API_IDENTIFIER_RE.test(property) ? property : undefined;
      }
    });
  }

  function createHostTavernHelper(bus, constants) {
    var target = {};
    target.eventSource = bus;
    target.eventOn = bus.on;
    target.eventOnce = bus.once;
    target.eventEmit = bus.emit;
    target.eventRemoveListener = bus.removeListener;
    target.eventTypes = constants;
    target.event_types = constants;
    target.tavern_events = constants;
    var known = ['generate', 'generateRaw', 'triggerSlash', 'getLorebooks', 'getLorebookEntries', 'getLastMessageId', 'getChatMessages', 'getVariables', 'replaceVariables', 'updateVariablesWith', 'insertOrAssignVariables', 'deleteVariable', 'getWorldbookNames', 'getCharWorldbookNames', 'getCharName', 'getCharAvatarPath', 'getCurrentChatId', 'isGenerating', 'stopAllGeneration'];
    for (var i = 0; i < known.length; i += 1) target[known[i]] = createUnavailableApi('TavernHelper.' + known[i]);
    var cache = new Map();
    return new Proxy(target, {
      get: function (ignored, property) {
        if (typeof property !== 'string') return Reflect.get(target, property);
        if (Reflect.has(target, property)) return Reflect.get(target, property);
        var inherited = Reflect.get(target, property);
        if (inherited !== undefined) return inherited;
        if (property === 'then' || property === 'toJSON') return undefined;
        var cached = cache.get(property);
        if (cached) return cached;
        var apiName = API_IDENTIFIER_RE.test(property) ? 'TavernHelper.' + property : null;
        var stub = createUnavailableApi(apiName);
        if (apiName && cache.size < MAX_HOST_API_NAMES) cache.set(property, stub);
        return stub;
      }
    });
  }
  function createHostSillyTavern(bus, constants) {
    var target = { eventSource: bus, eventTypes: constants, event_types: constants };
    Object.defineProperty(target, 'extensionSettings', { value: undefined, enumerable: true, writable: false, configurable: false });
    var known = ['getRequestHeaders', 'deleteLastMessage', 'stopGeneration', 'stopGenerationById', 'stopAllGeneration', 'generate', 'generateRaw', 'triggerSlash', 'getLastMessageId', 'getChatMessages', 'getLorebookEntries', 'getContext'];
    for (var i = 0; i < known.length; i += 1) target[known[i]] = createUnavailableApi('SillyTavern.' + known[i]);
    var cache = new Map();
    return new Proxy(target, {
      get: function (ignored, property) {
        if (typeof property !== 'string') return Reflect.get(target, property);
        if (Reflect.has(target, property)) return Reflect.get(target, property);
        var inherited = Reflect.get(target, property);
        if (inherited !== undefined) return inherited;
        if (property === 'then' || property === 'toJSON') return undefined;
        var cached = cache.get(property);
        if (cached) return cached;
        var apiName = API_IDENTIFIER_RE.test(property) ? 'SillyTavern.' + property : null;
        var stub = createUnavailableApi(apiName);
        if (apiName && cache.size < MAX_HOST_API_NAMES) cache.set(property, stub);
        return stub;
      }
    });
  }
  function createHostFacadeProvisions() {
    var bus = createHostEventBus();
    var constants = createHostEventConstants();
    var provisions = Object.create(null);
    provisions.eventSource = bus;
    provisions.eventOn = bus.on;
    provisions.eventOnce = bus.once;
    provisions.eventEmit = bus.emit;
    provisions.eventRemoveListener = bus.removeListener;
    provisions.eventTypes = constants;
    provisions.event_types = constants;
    provisions.tavern_events = constants;
    provisions.TavernHelper = createHostTavernHelper(bus, constants);
    provisions.SillyTavern = createHostSillyTavern(bus, constants);
    provisions.TavernHelperUnavailableError = TavernHelperUnavailableError;
    var bare = ['generate', 'generateRaw', 'triggerSlash', 'getLorebooks', 'getLorebookEntries', 'getLastMessageId', 'getChatMessages', 'getVariables', 'replaceVariables', 'updateVariablesWith', 'insertOrAssignVariables', 'deleteVariable', 'getWorldbookNames', 'getCharWorldbookNames', 'getCharName', 'getCharAvatarPath', 'getCurrentChatId', 'isGenerating', 'stopAllGeneration', 'stopGeneration'];
    for (var i = 0; i < bare.length; i += 1) provisions[bare[i]] = createUnavailableApi(bare[i]);
    return provisions;
  }
  function hostFacadeDiagnostics() {
    var calls = [];
    hostApiRecords.forEach(function (record) {
      calls.push({
        name: record.name, count: record.count, rejected: record.rejected, threw: record.threw,
        signatures: record.signatures.map(function (signature) { return { argCount: signature.argCount, types: signature.types.slice(), count: signature.count }; }),
        omittedSignatures: record.omittedSignatures
      });
    });
    var names = [];
    hostEventRecords.forEach(function (record) {
      names.push({ name: record.name, on: record.on, once: record.once, emit: record.emit, removed: record.removed, active: record.active });
    });
    var unknownConstants = [];
    hostUnknownEventConstants.forEach(function (entry) { unknownConstants.push({ name: entry.name, count: entry.count }); });
    return {
      apiCalls: { total: hostApiTotals.total, rejected: hostApiTotals.rejected, threw: hostApiTotals.threw, calls: calls, droppedNames: hostApiTotals.droppedNames, droppedCalls: hostApiTotals.droppedCalls },
      events: { registrations: hostEventTotals.registrations, emits: hostEventTotals.emits, removals: hostEventTotals.removals, activeListeners: hostEventTotals.activeListeners, names: names, droppedNames: hostEventTotals.droppedNames, droppedCalls: hostEventTotals.droppedCalls, unknownConstants: unknownConstants, droppedUnknownConstants: hostEventTotals.droppedUnknownConstants }
    };
  }
  var HOST_FACADE_GLOBAL_NAMES = ['TavernHelper', 'SillyTavern', 'TavernHelperUnavailableError', 'eventSource', 'eventOn', 'eventOnce', 'eventEmit', 'eventRemoveListener', 'eventTypes', 'event_types', 'tavern_events', 'generate', 'generateRaw', 'triggerSlash', 'getLorebooks', 'getLorebookEntries', 'getLastMessageId', 'getChatMessages', 'getVariables', 'replaceVariables', 'updateVariablesWith', 'insertOrAssignVariables', 'deleteVariable', 'getWorldbookNames', 'getCharWorldbookNames', 'getCharName', 'getCharAvatarPath', 'getCurrentChatId', 'isGenerating', 'stopAllGeneration', 'stopGeneration'];
  var hostProvisions = createHostFacadeProvisions();
  for (var hostProvisionIndex = 0; hostProvisionIndex < HOST_FACADE_GLOBAL_NAMES.length; hostProvisionIndex += 1) {
    if (typeof hostProvisions[HOST_FACADE_GLOBAL_NAMES[hostProvisionIndex]] === 'undefined') throw new Error('Card Stage facade provision missing: ' + HOST_FACADE_GLOBAL_NAMES[hostProvisionIndex]);
  }

  var facadeWindow = null;
  var facadeDocument = createFacadeDocument(document, function () { return facadeWindow; });
  facadeWindow = createFacadeWindow(nativeWindow, facadeDocument, memoryStorage, memorySessionStorage, blockedIDB, hostProvisions);
  var jqueryRuntime = null;
  var jqueryLoadedVersion = null;
  // Dynamic classic scripts cannot close over this bootstrap scope, so the wrapper suffix reaches
  // the frame-local facade through one non-enumerable slot on its own native window.
  var FACADE_SLOT = '__itavernCardStageFacadeRuntime';
  Object.defineProperty(nativeWindow, FACADE_SLOT, {
    value: Object.freeze({
      window: facadeWindow, document: facadeDocument, localStorage: memoryStorage, sessionStorage: memorySessionStorage, indexedDB: blockedIDB,
      globals: Object.freeze(hostProvisions),
      get jquery() { return jqueryRuntime; }
    }),
    enumerable: false,
    configurable: false,
    writable: false
  });
  var r = "globalThis['" + FACADE_SLOT + "']";
  // Existing parameter order stays intact; host provisions are inserted before $, jQuery.
  var facadeParameterNames = ['window', 'parent', 'top', 'self', 'globalThis', 'document', 'localStorage', 'sessionStorage', 'indexedDB'];
  var facadeArgumentExpressions = [r + '.window', r + '.window', r + '.window', r + '.window', r + '.window', r + '.document', r + '.localStorage', r + '.sessionStorage', r + '.indexedDB'];
  for (var facadeNameIndex = 0; facadeNameIndex < HOST_FACADE_GLOBAL_NAMES.length; facadeNameIndex += 1) {
    facadeParameterNames.push(HOST_FACADE_GLOBAL_NAMES[facadeNameIndex]);
    facadeArgumentExpressions.push(r + '.globals.' + HOST_FACADE_GLOBAL_NAMES[facadeNameIndex]);
  }
  facadeArgumentExpressions.push(r + '.jquery', r + '.jquery');
  var FACADE_PREFIX = '(function(' + facadeParameterNames.join(', ') + ', $, jQuery){';
  var FACADE_SUFFIX = "\\n}).call(" + r + ".window, " + facadeArgumentExpressions.join(', ') + ');';

  // Runs the pinned bundle once on the frame's native window before any wrapped card script.
  // jQuery only sees frame-local globals; card scripts receive the same real function as $/jQuery.
  function loadVendorJquery() {
    jqueryRuntime = null;
    jqueryLoadedVersion = null;
    var failure = null;
    var active = true;
    function onVendorError(event) {
      if (active && failure === null) failure = errorDetails(event);
      if (event && typeof event.preventDefault === 'function') event.preventDefault();
    }
    nativeWindow.addEventListener('error', onVendorError, true);
    var node = null;
    try {
      node = nativeWindow.document.createElement('script');
      node.setAttribute('data-stage-vendor', 'jquery');
      node.textContent = JQUERY_SOURCE;
      (nativeWindow.document.head || nativeWindow.document.documentElement || nativeWindow.document.body).appendChild(node);
    } catch (error) {
      if (failure === null) failure = errorDetails({ error: error });
    } finally {
      active = false;
      nativeWindow.removeEventListener('error', onVendorError, true);
      if (node && node.parentNode) node.parentNode.removeChild(node);
    }
    var candidate = nativeWindow.jQuery;
    if (failure === null && typeof candidate === 'function' && candidate.fn && candidate.fn.jquery === JQUERY_VERSION) {
      jqueryRuntime = candidate;
      jqueryLoadedVersion = candidate.fn.jquery;
      return true;
    }
    return false;
  }

  function phaseRendered() {
    var stage = nativeWindow.document.getElementById('stage');
    return !!stage && stage.getAttribute('data-stage-phase') === 'rendered';
  }
  function probes() {
    var originOpaque = true;
    try { originOpaque = nativeWindow.origin === 'null' || nativeWindow.location.origin === 'null'; } catch (error) { originOpaque = true; }
    var cookieVisible = false;
    try { cookieVisible = typeof nativeWindow.document.cookie === 'string' && nativeWindow.document.cookie.length > 0; } catch (error) { cookieVisible = false; }
    return {
      originOpaque: originOpaque,
      parentDocumentBlocked: blocked(function () { void nativeWindow.parent.document.documentElement; }),
      parentGlobalReadBlocked: blocked(function () { void nativeWindow.parent.__cardStageHostProbeCanary; }),
      localStorageBlocked: blocked(function () { void nativeWindow.localStorage.length; }),
      sessionStorageBlocked: blocked(function () { void nativeWindow.sessionStorage.length; }),
      cookieVisible: cookieVisible
    };
  }
  function detailNumber(value) {
    return typeof value === 'number' && isFinite(value) && value >= 0 ? Math.floor(value) : null;
  }
  function errorDetails(event) {
    var name = 'Error';
    var message = 'unknown script error';
    try {
      var error = event && event.error;
      if (error && typeof error.message === 'string' && error.message) {
        name = typeof error.name === 'string' && error.name ? error.name : name;
        message = error.message;
      } else if (event && typeof event.message === 'string' && event.message) {
        message = event.message;
      }
    } catch (ignored) {}
    return {
      name: String(name).slice(0, 80),
      message: String(message).slice(0, MAX_ERROR_TEXT),
      line: detailNumber(event && event.lineno),
      column: detailNumber(event && event.colno)
    };
  }
  // Bounded post-ack observation state. Nothing here reads or retains raw script text or raw error messages.
  var telemetryErrors = [];
  var telemetryErrorIndex = new Map();
  var telemetryTotals = { windowErrors: 0, unhandledRejections: 0, unrecorded: 0 };
  var telemetryCaptureInstalled = false;
  var telemetryStartedAt = 0;
  var telemetryFinishedAt = 0;
  var timersInstrumented = false;
  var timerStats = { scheduled: 0, fired: 0, cleared: 0, intervalsScheduled: 0, intervalTicks: 0, maxDelayMs: 0, delaysAtLeast1s: 0, delaysAtLeast5s: 0, trackingCapped: false };
  var trackedTimers = new Map();
  var domBaseline = null;
  var domCompleteBaseline = null;
  var domObserver = null;
  var domMutations = { mutations: 0, addedElements: 0, removedElements: 0, addedTextNodes: 0, removedTextNodes: 0, attributeChanges: 0, characterDataChanges: 0 };
  var IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/;
  var KNOWN_ERROR_NAME_RE = /^(Error|EvalError|RangeError|ReferenceError|SyntaxError|TypeError|URIError|AggregateError|DOMException|SecurityError|QuotaExceededError|NotAllowedError|InvalidStateError|DataCloneError|AbortError)$/;

  function bump(target, key) {
    if (target[key] < MAX_COUNTER) target[key] += 1;
  }
  function boundedInteger(value, minimum, maximum) {
    return typeof value === 'number' && isFinite(value) && Math.floor(value) === value && value >= minimum && value <= maximum ? value : null;
  }
  function telemetryDetail(value) {
    var number = detailNumber(value);
    return number !== null && number <= MAX_COUNTER ? number : null;
  }
  function safeSymbol(text) {
    if (typeof text !== 'string' || text.length > 128) return null;
    var parts = text.split('.');
    if (parts.length < 1 || parts.length > 5) return null;
    for (var i = 0; i < parts.length; i += 1) if (!IDENTIFIER_RE.test(parts[i])) return null;
    return text;
  }
  /** Maps any thrown value to a fixed code plus, only for canonical engine messages, a safe API identifier. */
  function classifyThrown(raw, rejection) {
    if (raw === null || typeof raw !== 'object') return { code: rejection ? 'non-error-rejection' : 'non-error', name: 'NonError' };
    var rawName = null;
    var rawMessage = null;
    var rawCode = null;
    try { if (typeof raw.name === 'string') rawName = raw.name; } catch (ignored) {}
    try { if (typeof raw.message === 'string') rawMessage = raw.message; } catch (ignored) {}
    try { if (typeof raw.code === 'string') rawCode = raw.code; } catch (ignored) {}
    if (rawCode === HOST_API_ERROR_CODE) {
      var unavailableApi = null;
      if (typeof rawMessage === 'string' && rawMessage.indexOf('ITA host API unavailable: ') === 0) unavailableApi = safeSymbol(rawMessage.slice('ITA host API unavailable: '.length));
      return { code: 'host-api-unavailable', name: 'TavernHelperUnavailableError', api: unavailableApi || undefined };
    }
    if (rawName === null && rawMessage === null) return { code: rejection ? 'non-error-rejection' : 'non-error', name: 'NonError' };
    var name = rawName !== null && rawName.length <= 80 && KNOWN_ERROR_NAME_RE.test(rawName) ? rawName : 'Error';
    var message = rawMessage === null ? '' : rawMessage;
    if (message.indexOf('Uncaught ') === 0) message = message.slice(9);
    if (message.length > 400) message = message.slice(0, 400);
    var colon = message.indexOf(': ');
    if (colon > 0) {
      var prefix = message.slice(0, colon);
      if (prefix.length <= 32 && KNOWN_ERROR_NAME_RE.test(prefix)) { name = prefix; message = message.slice(colon + 2); }
    }
    var match;
    if (name === 'ReferenceError') {
      match = /^([A-Za-z_$][A-Za-z0-9_$]{0,63}) is not defined$/.exec(message);
      if (match) return { code: 'reference-missing', name: 'ReferenceError', symbol: match[1] };
      return { code: 'reference-error', name: 'ReferenceError' };
    }
    if (name === 'TypeError') {
      match = /^([A-Za-z_$][A-Za-z0-9_$.]{0,199}) is not a (function|constructor)$/.exec(message);
      if (match) { var callable = safeSymbol(match[1]); if (callable) return { code: 'not-callable', name: 'TypeError', symbol: callable }; }
      match = /^([A-Za-z_$][A-Za-z0-9_$.]{0,199}) is not iterable$/.exec(message);
      if (match) { var iterable = safeSymbol(match[1]); if (iterable) return { code: 'not-iterable', name: 'TypeError', symbol: iterable }; }
      match = /^Cannot read propert(y|ies) of (undefined|null)/.exec(message);
      if (match) return { code: 'null-property-read', name: 'TypeError', value: match[2] };
      match = /^Cannot set propert(y|ies) of (undefined|null)/.exec(message);
      if (match) return { code: 'null-property-write', name: 'TypeError', value: match[2] };
      match = /^Cannot destructure property '[^']*' of '?[^']*'? as it is (undefined|null)/.exec(message);
      if (match) return { code: 'null-destructure', name: 'TypeError', value: match[1] };
      return { code: 'type-error', name: 'TypeError' };
    }
    if (name === 'SyntaxError') return { code: 'syntax-error', name: 'SyntaxError' };
    if (name === 'SecurityError') return { code: 'security-error', name: 'SecurityError' };
    if (name === 'DOMException') return { code: 'dom-exception', name: 'DOMException' };
    var simple = { RangeError: 'range-error', URIError: 'uri-error', EvalError: 'eval-error', AggregateError: 'aggregate-error', QuotaExceededError: 'quota-exceeded' };
    if (typeof simple[name] === 'string') return { code: simple[name], name: name };
    return { code: 'error', name: name };
  }
  function recordTelemetryError(kind, classified, line, column) {
    if (kind === 'error') bump(telemetryTotals, 'windowErrors'); else bump(telemetryTotals, 'unhandledRejections');
    var safeLine = kind === 'error' ? telemetryDetail(line) : null;
    var safeColumn = kind === 'error' ? telemetryDetail(column) : null;
    var key = kind + '|' + classified.code + '|' + classified.name + '|' + (classified.symbol || '') + '|' + (classified.api || '') + '|' + (classified.value || '') + '|' + String(safeLine) + '|' + String(safeColumn);
    var existing = telemetryErrorIndex.get(key);
    if (existing) { if (existing.count < MAX_COUNTER) existing.count += 1; return; }
    if (telemetryErrors.length >= MAX_TELEMETRY_ERRORS) { bump(telemetryTotals, 'unrecorded'); return; }
    var entry = { kind: kind, code: classified.code, name: classified.name, line: safeLine, column: safeColumn, count: 1 };
    if (classified.symbol) entry.symbol = classified.symbol;
    if (classified.api) entry.api = classified.api;
    if (classified.value) entry.value = classified.value;
    telemetryErrors.push(entry);
    telemetryErrorIndex.set(key, entry);
  }
  // Registered only when synchronous top-level execution has finished, so ack.errors and async telemetry do not double count.
  function installAsyncErrorCapture() {
    if (telemetryCaptureInstalled) return;
    telemetryCaptureInstalled = true;
    try {
      nativeWindow.addEventListener('error', function (event) {
        try {
          var raw = undefined;
          var message = '';
          var line = null;
          var column = null;
          try { raw = event ? event.error : undefined; } catch (ignored) {}
          try { message = event && typeof event.message === 'string' ? event.message : ''; } catch (ignored) {}
          try { line = event ? event.lineno : null; } catch (ignored) {}
          try { column = event ? event.colno : null; } catch (ignored) {}
          if (raw !== undefined && raw !== null) recordTelemetryError('error', classifyThrown(raw, false), line, column);
          else if (message) recordTelemetryError('error', classifyThrown({ name: 'Error', message: message }, false), line, column);
          else recordTelemetryError('error', { code: 'resource-error', name: 'Error' }, line, column);
        } catch (ignored) {}
      }, true);
      nativeWindow.addEventListener('unhandledrejection', function (event) {
        try {
          var reason = undefined;
          try { reason = event ? event.reason : undefined; } catch (ignored) {}
          recordTelemetryError('unhandledrejection', classifyThrown(reason, true), null, null);
        } catch (ignored) {}
      });
    } catch (ignored) {}
  }

  function readDocumentSize() {
    var elements = 0;
    var textLength = 0;
    try { elements = nativeWindow.document.getElementsByTagName('*').length; } catch (ignored) {}
    try {
      var root = nativeWindow.document.documentElement;
      var text = root ? root.textContent : '';
      textLength = typeof text === 'string' ? text.length : 0;
    } catch (ignored) {}
    if (!(elements >= 0) || elements > MAX_COUNTER) elements = 0;
    if (!(textLength >= 0) || textLength > MAX_COUNTER) textLength = MAX_COUNTER;
    return { elements: elements, textLength: textLength };
  }
  function isInternalScriptNode(node) {
    try {
      if (!node || node.nodeType !== 1 || node.tagName !== 'SCRIPT') return false;
      return node.hasAttribute('data-stage-facade-index') || node.hasAttribute('data-stage-vendor');
    } catch (ignored) { return false; }
  }
  function isInternalMutation(record) {
    try {
      if (record.type === 'attributes') return record.target === nativeWindow.document.documentElement && record.attributeName === 'data-stage-facade-phase';
      var target = record.target;
      var element = target && target.nodeType === 1 ? target : target && target.parentNode;
      return !!element && (element.id === 'stage-status' || element.id === 'stage-badge');
    } catch (ignored) { return false; }
  }
  function startDomObservation() {
    domBaseline = readDocumentSize();
    domCompleteBaseline = null;
    domMutations = { mutations: 0, addedElements: 0, removedElements: 0, addedTextNodes: 0, removedTextNodes: 0, attributeChanges: 0, characterDataChanges: 0 };
    if (typeof MutationObserver !== 'function') { domObserver = null; return; }
    try {
      domObserver = new MutationObserver(function (records) {
        try {
          for (var i = 0; i < records.length; i += 1) {
            var record = records[i];
            if (isInternalMutation(record)) continue;
            if (record.type === 'childList') {
              var counted = false;
              for (var a = 0; a < record.addedNodes.length; a += 1) {
                var added = record.addedNodes[a];
                if (isInternalScriptNode(added)) continue;
                if (added.nodeType === 1) { bump(domMutations, 'addedElements'); counted = true; }
                else if (added.nodeType === 3) { bump(domMutations, 'addedTextNodes'); counted = true; }
              }
              for (var r = 0; r < record.removedNodes.length; r += 1) {
                var removed = record.removedNodes[r];
                if (isInternalScriptNode(removed)) continue;
                if (removed.nodeType === 1) { bump(domMutations, 'removedElements'); counted = true; }
                else if (removed.nodeType === 3) { bump(domMutations, 'removedTextNodes'); counted = true; }
              }
              if (counted) bump(domMutations, 'mutations');
            } else if (record.type === 'attributes') { bump(domMutations, 'attributeChanges'); bump(domMutations, 'mutations'); }
            else if (record.type === 'characterData') { bump(domMutations, 'characterDataChanges'); bump(domMutations, 'mutations'); }
          }
        } catch (ignored) {}
      });
      domObserver.observe(nativeWindow.document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
    } catch (ignored) { domObserver = null; }
  }

  // Wraps the frame's native timer globals after pinned jQuery loads and before any card script runs.
  function installTimerInstrumentation() {
    if (timersInstrumented) return;
    function noteDelay(rawDelay) {
      try {
        var delay = Number(rawDelay);
        if (!isFinite(delay) || delay < 0) delay = 0;
        if (delay > MAX_TIMER_DELAY) delay = MAX_TIMER_DELAY;
        delay = Math.floor(delay);
        if (delay > timerStats.maxDelayMs) timerStats.maxDelayMs = delay;
        if (delay >= 1000) bump(timerStats, 'delaysAtLeast1s');
        if (delay >= 5000) bump(timerStats, 'delaysAtLeast5s');
      } catch (ignored) {}
    }
    function wrapScheduler(kind, nativeFn) {
      if (typeof nativeFn !== 'function') return null;
      return function (callback, delay) {
        if (trackedTimers.size >= MAX_TRACKED_TIMERS) {
          timerStats.trackingCapped = true;
          return nativeFn.apply(nativeWindow, arguments);
        }
        var args = Array.prototype.slice.call(arguments);
        var repeat = kind === 'interval';
        noteDelay(delay);
        bump(timerStats, 'scheduled');
        if (repeat) bump(timerStats, 'intervalsScheduled');
        var functionCallback = typeof callback === 'function';
        var id;
        if (functionCallback) {
          args[0] = function () {
            if (repeat) { bump(timerStats, 'intervalTicks'); bump(timerStats, 'fired'); }
            else { trackedTimers.delete(id); bump(timerStats, 'fired'); }
            return callback.apply(this, arguments);
          };
        }
        id = nativeFn.apply(nativeWindow, args);
        trackedTimers.set(id, { repeat: repeat });
        return id;
      };
    }
    function wrapClear(nativeFn) {
      if (typeof nativeFn !== 'function') return null;
      return function (id) {
        if (trackedTimers.delete(id)) bump(timerStats, 'cleared');
        return nativeFn.apply(nativeWindow, arguments);
      };
    }
    try {
      var timeout = wrapScheduler('timeout', nativeTimers.setTimeout);
      var interval = wrapScheduler('interval', nativeTimers.setInterval);
      var clearTimeoutFn = wrapClear(nativeTimers.clearTimeout);
      var clearIntervalFn = wrapClear(nativeTimers.clearInterval);
      if (!timeout || !interval || !clearTimeoutFn || !clearIntervalFn) return;
      nativeWindow.setTimeout = timeout;
      nativeWindow.setInterval = interval;
      nativeWindow.clearTimeout = clearTimeoutFn;
      nativeWindow.clearInterval = clearIntervalFn;
      timersInstrumented = true;
    } catch (ignored) { timersInstrumented = false; }
  }
  function presentGlobalApis() {
    var result = {};
    for (var i = 0; i < GLOBAL_API_NAMES.length; i += 1) {
      var name = GLOBAL_API_NAMES[i];
      var present = false;
      try { present = typeof nativeWindow[name] !== 'undefined'; } catch (ignored) { present = false; }
      result[name] = present;
    }
    return result;
  }
  function telemetrySnapshot(sequence) {
    var now = nativeNow ? nativeNow() : Date.now();
    var size = readDocumentSize();
    var baseline = domBaseline || size;
    var complete = domCompleteBaseline || baseline;
    return {
      type: 'itavern-stage-telemetry',
      protocolVersion: '1',
      nonce: expectedNonce,
      marker: 'facade-experiment',
      sequence: sequence,
      final: sequence === TELEMETRY_DELAYS.length,
      elapsedMs: Math.max(0, Math.round(now - telemetryStartedAt)),
      sinceFinishMs: Math.max(0, Math.round(now - telemetryFinishedAt)),
      errors: {
        windowErrors: telemetryTotals.windowErrors,
        unhandledRejections: telemetryTotals.unhandledRejections,
        unrecorded: telemetryTotals.unrecorded,
        entries: telemetryErrors.map(function (entry) {
          var copy = { kind: entry.kind, code: entry.code, name: entry.name, line: entry.line, column: entry.column, count: entry.count };
          if (entry.symbol) copy.symbol = entry.symbol;
          if (entry.api) copy.api = entry.api;
          if (entry.value) copy.value = entry.value;
          return copy;
        })
      },
      timers: {
        scheduled: timerStats.scheduled,
        fired: timerStats.fired,
        cleared: timerStats.cleared,
        pending: trackedTimers.size,
        intervalsScheduled: timerStats.intervalsScheduled,
        intervalTicks: timerStats.intervalTicks,
        maxDelayMs: timerStats.maxDelayMs,
        delaysAtLeast1s: timerStats.delaysAtLeast1s,
        delaysAtLeast5s: timerStats.delaysAtLeast5s,
        trackingCapped: timerStats.trackingCapped === true
      },
      dom: {
        observed: domObserver !== null,
        elementCount: size.elements,
        baselineElementCount: baseline.elements,
        elementDelta: size.elements - baseline.elements,
        textLength: size.textLength,
        baselineTextLength: baseline.textLength,
        textDelta: size.textLength - baseline.textLength,
        sinceCompleteElementDelta: size.elements - complete.elements,
        sinceCompleteTextDelta: size.textLength - complete.textLength,
        mutations: domMutations.mutations,
        addedElements: domMutations.addedElements,
        removedElements: domMutations.removedElements,
        addedTextNodes: domMutations.addedTextNodes,
        removedTextNodes: domMutations.removedTextNodes,
        attributeChanges: domMutations.attributeChanges,
        characterDataChanges: domMutations.characterDataChanges
      },
      globals: presentGlobalApis(),
      jquery: {
        active: jqueryRuntime !== null && jqueryLoadedVersion === JQUERY_VERSION,
        version: jqueryLoadedVersion,
        ready: jqueryRuntime !== null && jqueryRuntime.isReady === true
      },
      hostFacade: hostFacadeDiagnostics()
    };
  }
  function scheduleTelemetry() {
    if (!nativeTimers.setTimeout) return;
    for (var i = 0; i < TELEMETRY_DELAYS.length; i += 1) {
      (function (sequence, delay) {
        nativeTimers.setTimeout(function () {
          try { post(telemetrySnapshot(sequence)); } catch (ignored) {}
        }, delay);
      })(i + 1, TELEMETRY_DELAYS[i]);
    }
  }

  function markComplete(received, executed, failed) {
    try {
      var status = nativeWindow.document.getElementById('stage-status');
      if (status) status.textContent = 'Window facade experiment · memory storage · ok ' + executed + ' / received ' + received + ' · failed ' + failed;
      var badge = nativeWindow.document.getElementById('stage-badge');
      if (badge) badge.textContent = 'Window facade experiment · not product UI';
      nativeWindow.document.documentElement.setAttribute('data-stage-facade-phase', 'complete');
    } catch (ignored) {}
  }

  function run(scripts) {
    var received = scripts.length;
    var executed = 0;
    var errors = [];
    var index = 0;
    var startedAt = nativeNow ? nativeNow() : Date.now();
    telemetryStartedAt = startedAt;
    try { nativeWindow.document.documentElement.setAttribute('data-stage-facade-phase', 'running'); } catch (ignored) {}
    loadVendorJquery();
    installTimerInstrumentation();
    startDomObservation();
    function next() {
      if (index >= received) { finish(); return; }
      var item = scripts[index];
      var active = true;
      var detail = null;
      function onError(event) {
        if (active && detail === null) detail = errorDetails(event);
        if (event && typeof event.preventDefault === 'function') event.preventDefault();
      }
      nativeWindow.addEventListener('error', onError, true);
      var node = null;
      try {
        node = nativeWindow.document.createElement('script');
        node.setAttribute('data-stage-facade-index', String(index));
        node.textContent = FACADE_PREFIX + item.source + FACADE_SUFFIX;
        (nativeWindow.document.body || nativeWindow.document.documentElement).appendChild(node);
      } catch (error) {
        if (detail === null) detail = errorDetails({ error: error });
      } finally {
        active = false;
        nativeWindow.removeEventListener('error', onError, true);
        if (node && node.parentNode) node.parentNode.removeChild(node);
      }
      if (detail === null) executed += 1;
      else errors.push({ index: index, id: item.id, name: detail.name, message: detail.message, line: detail.line, column: detail.column });
      index += 1;
      next();
    }
    function finish() {
      var frameProbes = probes();
      var elapsedMs = Math.max(0, Math.round((nativeNow ? nativeNow() : Date.now()) - startedAt));
      markComplete(received, executed, errors.length);
      domCompleteBaseline = readDocumentSize();
      telemetryFinishedAt = nativeNow ? nativeNow() : Date.now();
      installAsyncErrorCapture();
      post({
        type: 'itavern-stage-facade-result',
        protocolVersion: '1',
        nonce: expectedNonce,
        marker: 'facade-experiment',
        counts: { received: received, executed: executed, failed: errors.length },
        errors: errors,
        elapsedMs: elapsedMs,
        probes: frameProbes,
        facade: {
          localStorageEntries: localBacking.entries(),
          localStorageBytes: localBacking.bytes(),
          sessionStorageEntries: sessionBacking.entries(),
          sessionStorageBytes: sessionBacking.bytes(),
          blockedIndexedDB: true
        },
        vendor: {
          jquery: {
            requestedVersion: JQUERY_VERSION,
            loadedVersion: jqueryLoadedVersion,
            loaded: jqueryRuntime !== null && jqueryLoadedVersion === JQUERY_VERSION
          }
        },
        hostFacade: hostFacadeDiagnostics()
      });
      scheduleTelemetry();
    }
    next();
  }

  var started = false;
  var pending = null;
  function accept(data) {
    if (!isRecord(data) || data.type !== 'itavern-stage-facade-execution') return;
    if (data.nonce !== expectedNonce || data.protocolVersion !== '1' || !Array.isArray(data.scripts)) return;
    if (started || data.scripts.length > MAX_SCRIPTS) return;
    for (var i = 0; i < data.scripts.length; i += 1) {
      var item = data.scripts[i];
      if (!isRecord(item) || typeof item.id !== 'string' || typeof item.name !== 'string' || typeof item.source !== 'string') return;
    }
    if (!phaseRendered()) { if (pending === null) pending = data; return; }
    started = true;
    run(data.scripts);
  }

  nativeWindow.addEventListener('message', function (event) {
    if (event.source !== nativeParent) return;
    accept(event.data);
  });
  var stageNode = nativeWindow.document.getElementById('stage');
  if (typeof MutationObserver === 'function' && stageNode) {
    new MutationObserver(function () {
      if (pending === null || !phaseRendered()) return;
      var queued = pending;
      pending = null;
      accept(queued);
    }).observe(stageNode, { attributes: true, attributeFilter: ['data-stage-phase'] });
  }
})();
</script>`;
