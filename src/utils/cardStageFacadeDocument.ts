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
  var MAX_SCRIPTS = 32;
  var MAX_ERROR_TEXT = 2000;
  var STORAGE_QUOTA_BYTES = 1024 * 1024;
  var STORAGE_KEY_MAX_BYTES = 512;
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

  function createFacadeWindow(realWindow, realDocument, local, session, idb) {
    var target = {};
    var bound = new Map();
    var selfProps = Object.create(null);
    selfProps.window = true;
    selfProps.self = true;
    selfProps.globalThis = true;
    selfProps.parent = true;
    selfProps.top = true;
    selfProps.frames = true;
    function shadowed(property) {
      return typeof property === 'string' && (selfProps[property] === true || property === 'document'
        || property === 'localStorage' || property === 'sessionStorage' || property === 'indexedDB');
    }
    var proxy = new Proxy(target, {
      get: function (ignored, property) {
        if (typeof property === 'string') {
          if (selfProps[property] === true) return proxy;
          if (property === 'document') return realDocument;
          if (property === 'localStorage') return local;
          if (property === 'sessionStorage') return session;
          if (property === 'indexedDB') return idb;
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

  var facadeWindow = null;
  var facadeDocument = createFacadeDocument(document, function () { return facadeWindow; });
  facadeWindow = createFacadeWindow(nativeWindow, facadeDocument, memoryStorage, memorySessionStorage, blockedIDB);
  var jqueryRuntime = null;
  var jqueryLoadedVersion = null;
  // Dynamic classic scripts cannot close over this bootstrap scope, so the wrapper suffix reaches
  // the frame-local facade through one non-enumerable slot on its own native window.
  var FACADE_SLOT = '__itavernCardStageFacadeRuntime';
  Object.defineProperty(nativeWindow, FACADE_SLOT, {
    value: Object.freeze({
      window: facadeWindow, document: facadeDocument, localStorage: memoryStorage, sessionStorage: memorySessionStorage, indexedDB: blockedIDB,
      get jquery() { return jqueryRuntime; }
    }),
    enumerable: false,
    configurable: false,
    writable: false
  });
  var r = "globalThis['" + FACADE_SLOT + "']";
  var FACADE_PREFIX = "(function(window, parent, top, self, globalThis, document, localStorage, sessionStorage, indexedDB, $, jQuery){";
  var FACADE_SUFFIX = "\\n}).call(" + r + ".window, " + r + ".window, " + r + ".window, " + r + ".window, " + r + ".window, " + r + ".window, " + r + ".document, " + r + ".localStorage, " + r + ".sessionStorage, " + r + ".indexedDB, " + r + ".jquery, " + r + ".jquery);";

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
    try { nativeWindow.document.documentElement.setAttribute('data-stage-facade-phase', 'running'); } catch (ignored) {}
    loadVendorJquery();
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
        }
      });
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
