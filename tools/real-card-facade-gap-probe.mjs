#!/usr/bin/env node
/**
 * Local-only, single-run diagnostic of the opaque Card Stage window facade.
 *
 * The local card is imported into a throwaway backend data directory and read in place only.
 * Its lease-gated runtime bundle is passed in memory to a fresh sandboxed srcdoc iframe mounted on
 * a minimal localhost host page. The frame receives only the diagnostic in-frame event bus and
 * typed read-only helper projections (no writes); no real TavernHelper, SillyTavern or backend
 * capability is connected.
 * Nothing is written to the repository or card; stdout contains only counts, booleans, timings,
 * allowlisted API/event identifiers, argument type names and redacted error shapes (never argument
 * values, event payloads, script source, script names, bundle text, snapshot text or raw errors).
 *
 * Run: node tools/real-card-facade-gap-probe.mjs
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire, registerHooks } from 'node:module';
import { chromium } from 'playwright-core';

const require = createRequire(import.meta.url);
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.endsWith('?raw')) {
      const raw = specifier.slice(0, -4);
      const resolved = raw.startsWith('.') ? nextResolve(raw, context) : { url: pathToFileURL(require.resolve(raw)).href };
      return { url: resolved.url + '?raw', format: 'module', shortCircuit: true };
    }
    if ((specifier.startsWith('./') || specifier.startsWith('../')) && !/\.[a-z]+$/.test(specifier)) {
      try { return nextResolve(specifier + '.ts', context); } catch { /* fall through */ }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.endsWith('?raw')) {
      const source = fs.readFileSync(fileURLToPath(url.slice(0, -4)), 'utf8');
      return { format: 'module', source: 'export default ' + JSON.stringify(source) + ';', shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});
const {
  CARD_STAGE_FACADE_ACK_TYPE, CARD_STAGE_FACADE_MARKER, CARD_STAGE_FACADE_TELEMETRY_TYPE,
  CARD_STAGE_FACADE_TELEMETRY_REQUEST_TYPE, CARD_STAGE_FACADE_TELEMETRY_MAX_REQUESTS, CARD_STAGE_FACADE_TELEMETRY_MAX_SEQUENCE,
  CARD_STAGE_FACADE_LIFECYCLE_EVENT_TYPE, CARD_STAGE_FACADE_LIFECYCLE_EVENTS,
  CARD_STAGE_FACADE_CHAT_UPDATE_TYPE,
  CARD_STAGE_FACADE_STRUCTURE_SELECTORS, CARD_STAGE_FACADE_STRUCTURE_LIMITS,
  CARD_STAGE_FACADE_PROPERTY_READ_LABELS, CARD_STAGE_FACADE_PROPERTY_READ_KINDS,
  CARD_STAGE_FACADE_PROPERTY_READ_LIMITS, CARD_STAGE_FACADE_PROPERTY_READ_EXCLUDED,
  CARD_STAGE_FACADE_GENERATION_REJECTION_LIMITS, CARD_STAGE_FACADE_GENERATION_REJECTION_LENGTH_BUCKETS,
  buildCardStageFacadePacket, buildCardStageFacadeSrcdoc,
} = await import('../src/utils/cardStageFacadeDocument.ts');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CARD = process.env.REAL_CARD_PATH || '';
const EDGE = [process.env.BROWSER_PATH, 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].filter(Boolean).find((candidate) => fs.existsSync(candidate));
const TIMEOUT_MS = Math.max(1000, Number(process.env.FACADE_PROBE_TIMEOUT_MS) || 8000);
const OBSERVE_MS = Number.isFinite(Number(process.env.FACADE_OBSERVE_MS)) ? Math.max(0, Math.min(15000, Math.floor(Number(process.env.FACADE_OBSERVE_MS)))) : 3500;
// Opt-out diagnostic stage: after acknowledgement, click the first visible card extension entry
// with real Playwright pointer input, then keep the frame mounted for structural observations.
const CLICK_ENABLED = process.env.FACADE_PROBE_CLICK !== '0';
const CLICK_OBSERVE_MS = Number.isFinite(Number(process.env.FACADE_CLICK_OBSERVE_MS)) ? Math.max(0, Math.min(15000, Math.floor(Number(process.env.FACADE_CLICK_OBSERVE_MS)))) : 2500;
const CLICK_WAIT_MS = Number.isFinite(Number(process.env.FACADE_CLICK_WAIT_MS)) ? Math.max(250, Math.min(15000, Math.floor(Number(process.env.FACADE_CLICK_WAIT_MS)))) : 7000;
const CLICK_SAMPLE_OFFSETS_MS = [0, 250, 750, CLICK_OBSERVE_MS].filter((value, index, list) => list.indexOf(value) === index).sort((a, b) => a - b);
const CLICK_PRIMARY_SELECTOR = '#guzhenren_v90-menu-item';
const CLICK_FALLBACK_SELECTOR = '#extensionsMenu .extension_container.interactable';
const CLICK_FRAME_SELECTOR = 'iframe[data-testid="card-stage-facade-gap-probe"]';
const CLICK_KNOWN_SELECTORS = {
  '.popup': '.popup', '.drawer': '.drawer', '#guzhenren*': '[id^="guzhenren"]', '#ACU*': '[id^="ACU"]',
  'dialog': 'dialog', '[role=dialog]': '[role="dialog"]', 'iframe': 'iframe', '.mes': '.mes', '#chat_history': '#chat_history',
  '#extensionsMenu': '#extensionsMenu', '#guzhenren_v90-menu-item': '#guzhenren_v90-menu-item', '.extension_container.interactable': '.extension_container.interactable',
};
const CLICK_ROLE_RE = /^[a-z][a-z0-9_-]{0,31}$/;
// Optional post-menu popup handling. Only an allowlisted generic CONFIRM is affirmed; sensitive
// confirmations may be declined. INPUT/TEXT/DISPLAY popups are inspected (lengths/shape only) and left open.
const POPUP_CONFIRM_ENABLED = process.env.FACADE_PROBE_CONFIRM !== '0';
const POPUP_CONFIRM_MAX_ACTIONS = Number.isFinite(Number(process.env.FACADE_CONFIRM_MAX)) ? Math.max(0, Math.min(2, Math.floor(Number(process.env.FACADE_CONFIRM_MAX)))) : 2;
const POPUP_CONFIRM_WAIT_MS = Number.isFinite(Number(process.env.FACADE_CONFIRM_WAIT_MS)) ? Math.max(50, Math.min(3000, Math.floor(Number(process.env.FACADE_CONFIRM_WAIT_MS)))) : 1200;
const POPUP_CONFIRM_DELAY_MS = Number.isFinite(Number(process.env.FACADE_CONFIRM_DELAY_MS)) ? Math.max(0, Math.min(1000, Math.floor(Number(process.env.FACADE_CONFIRM_DELAY_MS)))) : 150;
const POPUP_FACADE_TYPES = new Set(['text', 'confirm', 'input', 'display', 'unknown']);
const POPUP_BLOCKED_CATEGORIES = ['credentials', 'permission', 'destructive', 'external', 'model-cost'];
// A visible facade DISPLAY popup gets one native Escape and a read-only post-key observation.
const ESCAPE_OBSERVE_MS = Number.isFinite(Number(process.env.FACADE_ESCAPE_OBSERVE_MS)) ? Math.max(0, Math.min(15000, Math.floor(Number(process.env.FACADE_ESCAPE_OBSERVE_MS)))) : 2500;
const ESCAPE_SAMPLE_OFFSETS_MS = [0, 250, 750, ESCAPE_OBSERVE_MS].filter((value, index, list) => list.indexOf(value) === index).sort((a, b) => a - b);
// Optional follow-up diagnostic: after the first active-tab click, consider only the first two
// visible .acu-tab-button elements in the scoped popup root and click at most one inactive one.
const SECOND_TAB_ACTION_ENABLED = process.env.FACADE_PROBE_SECOND_TAB !== '0';
const THIRD_TAB_ACTION_ENABLED = process.env.FACADE_PROBE_THIRD_TAB !== '0';
const SECOND_TAB_TELEMETRY_BASELINE = 3;
// Independent real light-DOM sampling. Every sample re-resolves the current srcdoc frame.
const LIVE_SAMPLE_OFFSETS_MS = [0, 100, 500, 1500, 2500];
const LIVE_FRAME_WAIT_MS = 420;
const LIVE_TAB_CLICK_TIMEOUT_MS = 2000;
const LIVE_DOCUMENT_ELEMENT_SCAN_LIMIT = 8000;
const LIVE_VISIBLE_NODE_LIMIT = 6000;
const LIVE_KIND_LIMIT = 32;
const LIVE_MAX_LOG_RECORDS = 64;
const POPUP_CLASSIFIER_KEYWORDS = ['error', 'exception', 'traceback', 'TypeError', 'ReferenceError', 'undefined', 'TavernHelper', 'Mvu', 'AutoCardUpdater', 'ACU', '失败', '错误', '未找到', '初始化', '更新', '帮助', '确认', '设置', '数据库', '脚本'];
const POPUP_LEADING_CLASSES = new Set(['empty', 'html-doctype', 'html-comment', 'html-tag', 'backtick-fence', 'tilde-fence', 'object-brace', 'array-bracket', 'angle-bracket-other', 'markdown-heading', 'table-pipe', 'blockquote', 'ascii-letter', 'digit', 'sign-or-dot', 'non-ascii-or-other']);
const POPUP_SHAPES = new Set(['valid-json-object', 'valid-json-array', 'invalid-json-candidate', 'html-like', 'code-fenced', 'markdown-like', 'plain-text', 'other-text', 'empty']);
const POPUP_START_KEYS = ['objectBrace', 'arrayBracket', 'angleBracket', 'htmlLike', 'codeFence', 'heading', 'tablePipe', 'blockquote', 'asciiLetter'];
const POPUP_KEY_NAME_LIMIT = 64;
const POPUP_RAW_STAT_KEYS = ['sourceChars', 'scriptTags', 'scriptsExternal', 'scriptsInline', 'scriptInlineChars', 'buttonTags', 'inputTags', 'selectTags', 'textareaTags', 'formTags', 'anchorTags', 'anchorsWithHref', 'anchorsExternal', 'anchorsFragment', 'anchorsOtherHref', 'svgTags', 'imgTags', 'imagesRemote', 'imagesData', 'imagesOtherSrc', 'eventHandlerAttrs', 'styleTags', 'inlineStyleAttrs', 'cssRules', 'cssRuleParseFailures'];
const VARIABLE_HELPER_NAME_RE = /(?:^|\.)(?:getVariables|replaceVariables|updateVariablesWith|insertOrAssignVariables|deleteVariable)$/;
// Synthetic, argument-free lifecycle notifications after synchronous execution has acknowledged.
// These are diagnostics only: they carry no model output, chat data or message content.
const HOST_LIFECYCLE_SCHEDULE = [
  { event: 'chat_id_changed', args: [], delayMs: 300 },
  { event: 'generation_ended', args: [], delayMs: 1100 },
];
if (process.env.FACADE_PROBE_AFTER_COMMANDS === '1') HOST_LIFECYCLE_SCHEDULE.push({ event: 'generation_after_commands', args: [], delayMs: 1300 });
for (const entry of HOST_LIFECYCLE_SCHEDULE) assert.ok(CARD_STAGE_FACADE_LIFECYCLE_EVENTS.includes(entry.event));
// One host-to-frame read-model replacement: existing snapshot projection plus a synthetic assistant
// status row. Its payload is never logged, reported or persisted; only counters and the revision are.
const HOST_CHAT_UPDATE = { revision: 2, delayMs: 900, syntheticText: 'Synthetic Card Stage diagnostic status message only.' };
const MAX_CHAT_TEXT_BYTES = 4 * 1024 * 1024;
const HOST_FN = '__cardStageFacadeGapMount';
const HOST_STATE = '__cardStageFacadeGapState';
const AUTH_USER = 'facade-gap-temp';
const AUTH_PASSWORD = 'Facade-Gap-' + crypto.randomBytes(18).toString('base64url');
const IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

let backend = null;
let originalBytes = null;
let server = null;
let browser = null;
let base = '';
let hostOrigin = '';
let tempDir = '';
let nodeCookies = '';
let nodeCsrf = '';
let snapshot = null;
let scripts = null;

/** Reports only an API-shaped identifier or a length/digest; raw messages never leave this function. */
function sanitizeError(rawName, rawMessage) {
  let name = typeof rawName === 'string' ? rawName : 'Error';
  let message = typeof rawMessage === 'string' ? rawMessage.slice(0, 2000) : '';
  const prefix = /^([A-Za-z_$][A-Za-z0-9_$]{0,40}):\s+([\s\S]*)$/.exec(message);
  if (prefix) { name = prefix[1]; message = prefix[2]; }
  if (!/^[A-Za-z_$][A-Za-z0-9_$]{0,40}$/.test(name)) name = 'Error';
  let match;
  if ((match = /^([A-Za-z_$][A-Za-z0-9_$]*) is not defined$/.exec(message))) return { name, message: match[1] + ' is not defined' };
  if ((match = /^Cannot read properties of (undefined|null) \(reading '([^']+)'\)$/.exec(message))) return { name, message: 'Cannot read properties of ' + match[1] + " (reading '" + (IDENT_RE.test(match[2]) ? match[2] : '<identifier>') + "')" };
  if ((match = /^Cannot read property '([^']+)' of (undefined|null)$/.exec(message))) return { name, message: "Cannot read property '" + (IDENT_RE.test(match[1]) ? match[1] : '<identifier>') + "' of " + match[2] };
  if ((match = /^Cannot set properties of (undefined|null) \(setting '([^']+)'\)$/.exec(message))) return { name, message: 'Cannot set properties of ' + match[1] + " (setting '" + (IDENT_RE.test(match[2]) ? match[2] : '<identifier>') + "')" };
  if ((match = /^Cannot destructure property '([^']+)' of '?[^']*'? as it is (undefined|null)/.exec(message))) return { name, message: "Cannot destructure property '" + (IDENT_RE.test(match[1]) ? match[1] : '<identifier>') + "' as it is " + match[2] };
  if ((match = /^([A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*){0,5}) is not a (function|constructor)$/.exec(message))) return { name, message: match[1] + ' is not a ' + match[2] };
  if ((match = /^([A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*){0,5}) is not iterable$/.exec(message))) return { name, message: match[1] + ' is not iterable' };
  if (name === 'TavernHelperUnavailableError' && /^ITA host API unavailable(?:: [A-Za-z_$][A-Za-z0-9_$.]{0,127})?$/.test(message)) return { name, message };
  if (name === 'TavernHelperInvalidArgumentsError' && /^ITA host API invalid arguments(?:: [A-Za-z_$][A-Za-z0-9_$.]{0,127})?$/.test(message)) return { name, message };
  if (message === 'Cannot convert undefined or null to object' || message === 'Assignment to constant variable.') return { name, message };
  if (name === 'SecurityError' || name === 'DOMException') return { name, message: '<redacted:security:length=' + message.length + ';digest=' + sha256(message).slice(0, 8) + '>' };
  let kind = 'other';
  if (/is not a function$/.test(message)) kind = 'not-a-function';
  else if (/is not iterable$/.test(message)) kind = 'not-iterable';
  else if (/^Cannot access .* before initialization$/.test(message)) kind = 'tdz-access';
  else if (/^Cannot read propert/.test(message)) kind = 'property-read';
  else if (/^Cannot destructure/.test(message)) kind = 'destructure';
  else if (name === 'SyntaxError') kind = 'syntax';
  return { name, message: '<redacted:' + kind + ':' + message.length + ':' + sha256(message).slice(0, 8) + '>' };
}

const TELEMETRY_ERROR_CODES = new Set(['error', 'type-error', 'reference-error', 'reference-missing', 'not-callable', 'not-iterable', 'null-property-read', 'null-property-write', 'null-destructure', 'syntax-error', 'security-error', 'dom-exception', 'range-error', 'uri-error', 'eval-error', 'aggregate-error', 'quota-exceeded', 'host-api-unavailable', 'host-api-invalid-arguments', 'non-error', 'non-error-rejection', 'resource-error']);
const TELEMETRY_ERROR_NAMES = new Set(['Error', 'TypeError', 'ReferenceError', 'SyntaxError', 'RangeError', 'URIError', 'EvalError', 'AggregateError', 'DOMException', 'SecurityError', 'QuotaExceededError', 'NotAllowedError', 'InvalidStateError', 'DataCloneError', 'AbortError', 'NonError', 'TavernHelperUnavailableError', 'TavernHelperInvalidArgumentsError']);
const HOST_RANGE_LABEL_RE = /^(?:number:(?:-?\d{1,16}|invalid)|string:(?:-?\d{1,16}|latest)|string-range:(?:-?\d{1,16}|latest)-(?:-?\d{1,16}|latest|open)|invalid-string:length=\d{1,10}(?::hex=[0-9a-f.]{1,191})?|invalid:[a-z]+|unreadable)$/;
const HOST_LIMITS = { apiNames: 96, eventNames: 128, signatures: 8, argTypes: 16, unknownConstants: 32, retainedSamples: 48 };
const ONDEMAND_TELEMETRY_DELAY_MS = Number.isFinite(Number(process.env.FACADE_TELEMETRY_REQUEST_DELAY_MS)) ? Math.max(0, Math.min(2000, Math.floor(Number(process.env.FACADE_TELEMETRY_REQUEST_DELAY_MS)))) : 500;
const ONDEMAND_TELEMETRY_RESPONSE_TIMEOUT_MS = 1500;
const HOST_ARG_TYPES = new Set(['undefined', 'null', 'boolean', 'number', 'string', 'function', 'object', 'array', 'bigint', 'symbol', 'unknown']);
const GENERATION_REJECTION_KINDS = new Set(['undefined', 'string', 'number', 'boolean', 'object', 'array', 'function', 'other']);
const GENERATION_REJECTION_SIMPLE_REASONS = new Set(['argumentCount', 'invalidArguments', 'notRecord', 'nonPlainRecord', 'unreadable', 'circular', 'tooManyKeys', 'symbolKey', 'forbiddenKey', 'unsupportedKeyName', 'accessorProperty', 'missingInput', 'conflictingInput', 'invalidMessageFields', 'invalidMessageRole', 'inputTooLarge']);
const GENERATION_REJECTION_VALUE_SUFFIXES = new Set(['prompt', 'messages', 'ordered_prompts', 'should_stream', 'temperature', 'top_p', 'max_tokens', 'stop', 'content']);
const GENERATION_REJECTION_EXCLUDED = ['token', 'secret', 'password', 'cookie', 'auth', 'header', 'key', 'url'];
const GENERATION_REJECTION_LENGTH_BUCKETS = new Set(CARD_STAGE_FACADE_GENERATION_REJECTION_LENGTH_BUCKETS);
const HOST_API_NAME_RE = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}(?:\.[A-Za-z_$][A-Za-z0-9_$]{0,63}){0,4}$/;
const HOST_EVENT_NAME_RE = /^[a-z][a-z0-9_.:-]{0,79}$/;
const TELEMETRY_GLOBALS = ['TavernHelper', 'SillyTavern', 'eventOn', 'eventOnce', 'eventEmit', 'eventRemoveListener', 'getVariables', 'replaceVariables', 'getChatMessages', 'getCurrentCharPrimaryLorebook', 'getLorebookEntries', 'toastr', 'Mvu'];
const TIMER_BUCKET_KEYS = ['zero', 'le16', 'le100', 'le500', 'le2000', 'gt2000'];
const STRUCTURE_TOKEN_RE = /^[A-Za-z0-9_-]{1,64}$/;
const STRUCTURE_TAG_RE = /^[a-z][a-z0-9_-]{0,63}$/;
const STRUCTURE_DATA_ATTRIBUTE_RE = /^data-[a-z0-9][a-z0-9_-]{0,63}$/;
const STRUCTURE_ATTRIBUTE_KEYS = new Set(['role', 'aria-hidden', 'hidden', 'inert']);
const STRUCTURE_DISPLAY_RE = /^[a-z][a-z -]{0,47}$/;
const STRUCTURE_VISIBILITY_VALUES = new Set(['visible', 'hidden', 'collapse', 'unknown']);
const PROPERTY_READ_LABELS = new Set(CARD_STAGE_FACADE_PROPERTY_READ_LABELS);
const PROPERTY_READ_KINDS = CARD_STAGE_FACADE_PROPERTY_READ_KINDS;
const PROPERTY_READ_LIMITS = CARD_STAGE_FACADE_PROPERTY_READ_LIMITS;
const PROPERTY_READ_EXCLUDED = CARD_STAGE_FACADE_PROPERTY_READ_EXCLUDED;
const integerInRange = (value, minimum, maximum) => typeof value === 'number' && Number.isInteger(value) && value >= minimum && value <= maximum ? value : null;
const telemetryCount = (value) => integerInRange(value, 0, 1000000000);
const telemetryDelta = (value) => integerInRange(value, -1000000000, 1000000000);
const telemetryFlag = (value) => value === true;
function sanitizeHostEdits(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const hostEventsReceived = telemetryCount(raw.hostEventsReceived);
  return hostEventsReceived === null ? null : { hostEventsReceived };
}
function sanitizeChatUpdates(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const updatesReceived = telemetryCount(raw.updatesReceived);
  const rejected = telemetryCount(raw.rejected);
  const revision = telemetryCount(raw.revision);
  if (updatesReceived === null || rejected === null || revision === null || rejected > updatesReceived) return null;
  return { updatesReceived, rejected, revision };
}
function sanitizeDelayBuckets(raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const buckets = {};
  for (const key of TIMER_BUCKET_KEYS) buckets[key] = telemetryCount(source[key]) ?? 0;
  return buckets;
}
function sanitizeScheduledDelays(raw) {
  const delays = [];
  for (const value of (Array.isArray(raw) ? raw : []).slice(0, CARD_STAGE_FACADE_STRUCTURE_LIMITS.lastDelays)) {
    const delay = integerInRange(value, 0, 2147483647);
    if (delay !== null) delays.push(delay);
  }
  return delays;
}
function safeStructureToken(value) {
  return typeof value === 'string' && value.length <= CARD_STAGE_FACADE_STRUCTURE_LIMITS.tokenLength && STRUCTURE_TOKEN_RE.test(value);
}
/** Only allowlisted tag/id/class tokens and attribute key names survive; values and text are never read here. */
function sanitizeStructureNodeRef(raw, withAttributes) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (typeof raw.tag !== 'string' || !STRUCTURE_TAG_RE.test(raw.tag)) return null;
  const limits = CARD_STAGE_FACADE_STRUCTURE_LIMITS;
  const id = safeStructureToken(raw.id) ? raw.id : null;
  const classes = [];
  const rawClasses = Array.isArray(raw.classes) ? raw.classes : [];
  const classScan = Math.min(rawClasses.length, limits.classes + 32);
  let rejectedClasses = 0;
  for (let i = 0; i < classScan; i += 1) {
    const token = rawClasses[i];
    if (classes.length < limits.classes && safeStructureToken(token)) classes.push(token);
    else rejectedClasses += 1;
  }
  const declaredClasses = telemetryCount(raw.omittedClasses) ?? 0;
  const omittedClasses = Math.min(1000000000, declaredClasses + rejectedClasses + Math.max(0, rawClasses.length - classScan));
  const ref = { tag: raw.tag, id, classes, omittedClasses };
  if (!withAttributes) return ref;
  const attributeKeys = [];
  const rawKeys = Array.isArray(raw.attributeKeys) ? raw.attributeKeys : [];
  const keyScan = Math.min(rawKeys.length, limits.attributeKeys + 16);
  let rejectedKeys = 0;
  for (let i = 0; i < keyScan; i += 1) {
    const key = rawKeys[i];
    if (attributeKeys.length < limits.attributeKeys && typeof key === 'string' && (STRUCTURE_ATTRIBUTE_KEYS.has(key) || STRUCTURE_DATA_ATTRIBUTE_RE.test(key))) attributeKeys.push(key);
    else rejectedKeys += 1;
  }
  const declaredKeys = telemetryCount(raw.omittedAttributeKeys) ?? 0;
  ref.attributeKeys = attributeKeys;
  ref.omittedAttributeKeys = Math.min(1000000000, declaredKeys + rejectedKeys + Math.max(0, rawKeys.length - keyScan));
  return ref;
}
function sanitizeStructureElement(raw) {
  const ref = sanitizeStructureNodeRef(raw, true);
  if (ref === null) return null;
  const limits = CARD_STAGE_FACADE_STRUCTURE_LIMITS;
  const textLength = telemetryCount(raw.textLength);
  const childElementCount = telemetryCount(raw.childElementCount);
  if (textLength === null || childElementCount === null) return null;
  const rawParents = Array.isArray(raw.parents) ? raw.parents : [];
  const parents = [];
  for (const parent of rawParents.slice(0, limits.parentChain)) {
    const parentRef = sanitizeStructureNodeRef(parent, false);
    if (parentRef !== null) parents.push(parentRef);
  }
  return {
    ...ref,
    display: typeof raw.display === 'string' && STRUCTURE_DISPLAY_RE.test(raw.display) ? raw.display : 'unknown',
    visibility: typeof raw.visibility === 'string' && STRUCTURE_VISIBILITY_VALUES.has(raw.visibility) ? raw.visibility : 'unknown',
    inert: telemetryFlag(raw.inert),
    openShadowRoot: telemetryFlag(raw.openShadowRoot),
    textLength,
    childElementCount,
    parents,
    parentChainTruncated: telemetryFlag(raw.parentChainTruncated) || rawParents.length > limits.parentChain,
  };
}
function sanitizeStructureElements(raw, limit) {
  const rawList = Array.isArray(raw) ? raw : [];
  const elements = [];
  const scan = Math.min(rawList.length, limit + 16);
  let rejected = 0;
  for (let i = 0; i < scan; i += 1) {
    if (elements.length >= limit) { rejected += 1; continue; }
    const entry = sanitizeStructureElement(rawList[i]);
    if (entry === null) rejected += 1;
    else elements.push(entry);
  }
  return { elements, rejected: rejected + Math.max(0, rawList.length - scan) };
}
function sanitizeDomStructure(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const limits = CARD_STAGE_FACADE_STRUCTURE_LIMITS;
  const added = sanitizeStructureElements(raw.added, limits.elements);
  const addedOmitted = Math.min(1000000000, (telemetryCount(raw.addedOmitted) ?? 0) + added.rejected);
  const body = sanitizeStructureElements(raw.bodyChildren, limits.bodyChildren);
  const bodyChildrenOmitted = Math.min(1000000000, (telemetryCount(raw.bodyChildrenOmitted) ?? 0) + body.rejected);
  const rawSelectors = raw.selectors && typeof raw.selectors === 'object' && !Array.isArray(raw.selectors) ? raw.selectors : {};
  const selectors = {};
  for (const selector of CARD_STAGE_FACADE_STRUCTURE_SELECTORS) selectors[selector] = rawSelectors[selector] === true;
  return {
    addedTotal: telemetryCount(raw.addedTotal) ?? Math.min(1000000000, added.elements.length + addedOmitted),
    addedOmitted,
    added: added.elements,
    bodyChildrenTotal: telemetryCount(raw.bodyChildrenTotal) ?? Math.min(1000000000, body.elements.length + bodyChildrenOmitted),
    bodyChildrenOmitted,
    bodyChildren: body.elements,
    openShadowRoots: telemetryCount(raw.openShadowRoots) ?? 0,
    customElementCount: telemetryCount(raw.customElementCount) ?? 0,
    selectors,
  };
}
function sanitizeWindowGlobals(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const limit = CARD_STAGE_FACADE_STRUCTURE_LIMITS.windowGlobals;
  const rawAdded = Array.isArray(raw.added) ? raw.added : [];
  const scan = Math.min(rawAdded.length, limit + 32);
  const added = [];
  let rejected = 0;
  for (let i = 0; i < scan; i += 1) {
    const name = rawAdded[i];
    if (added.length < limit && typeof name === 'string' && name.length <= 64 && IDENT_RE.test(name)) added.push(name);
    else rejected += 1;
  }
  const omitted = Math.min(1000000000, (telemetryCount(raw.omitted) ?? 0) + rejected + Math.max(0, rawAdded.length - scan));
  return { observed: telemetryFlag(raw.observed), baselineCount: telemetryCount(raw.baselineCount) ?? 0, added, omitted };
}
/** Untrusted read aggregates: fixed labels, allowlisted identifier names, exact kind counts and bounded cardinality. */
function sanitizePropertyReads(raw) {
  const entries = [];
  if (!Array.isArray(raw)) return entries;
  const seen = new Set();
  const scan = Math.min(raw.length, PROPERTY_READ_LIMITS.names + 64);
  for (let i = 0; i < scan && entries.length < PROPERTY_READ_LIMITS.names; i += 1) {
    const item = raw[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const name = item.name; const label = item.label;
    if (typeof name !== 'string' || name.length > PROPERTY_READ_LIMITS.nameLength || !IDENT_RE.test(name)) continue;
    if (typeof label !== 'string' || !PROPERTY_READ_LABELS.has(label)) continue;
    const lower = name.toLowerCase();
    if (PROPERTY_READ_EXCLUDED.some((term) => lower.includes(term))) continue;
    const key = label + '|' + name;
    if (seen.has(key)) continue;
    const count = telemetryCount(item.count);
    if (count === null || count < 1 || count > PROPERTY_READ_LIMITS.reads) continue;
    const rawKinds = item.kinds && typeof item.kinds === 'object' && !Array.isArray(item.kinds) ? item.kinds : null;
    if (rawKinds === null) continue;
    const kinds = {}; let sum = 0; let valid = true;
    for (const kind of PROPERTY_READ_KINDS) {
      const value = telemetryCount(rawKinds[kind]);
      if (value === null) { valid = false; break; }
      kinds[kind] = value; sum += value;
    }
    if (!valid || sum !== count) continue;
    seen.add(key);
    entries.push({ name, label, count, kinds });
  }
  entries.sort((a, b) => a.label === b.label ? (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) : (a.label < b.label ? -1 : 1));
  return entries;
}
function sanitizePropertyReadStats(raw, entries) {
  const entryCount = entries.reduce((sum, entry) => sum + entry.count, 0);
  const empty = { total: entryCount, recorded: entryCount, missing: 0, unique: entries.length, droppedNames: 0, droppedReads: 0, excludedReads: 0, trackingCapped: false };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return empty;
  const total = telemetryCount(raw.total);
  const recorded = telemetryCount(raw.recorded);
  const missing = telemetryCount(raw.missing);
  const droppedNames = telemetryCount(raw.droppedNames);
  const droppedReads = telemetryCount(raw.droppedReads);
  const excludedReads = telemetryCount(raw.excludedReads);
  if ([total, recorded, missing, droppedNames, droppedReads, excludedReads].includes(null)) return empty;
  if (total < entryCount || recorded !== entryCount || missing > total || droppedNames + droppedReads + recorded > total) return empty;
  return { total, recorded, missing, unique: entries.length, droppedNames, droppedReads, excludedReads, trackingCapped: telemetryFlag(raw.trackingCapped) };
}
/** Popup HTML telemetry is untrusted: fixed numeric aggregates and enum tokens only, never markup or text. */
function sanitizePopupHtmlCounts(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  for (const key of ['elements', 'textChars', 'styleTags', 'styles', 'cssRules', 'cssRulesDropped', 'declarationsDropped', 'inlineStyles', 'removedElements', 'removedAttributes']) {
    const value = telemetryCount(raw[key]);
    if (value === null) return null;
    out[key] = value;
  }
  out.truncated = raw.truncated === true;
  return out;
}
function sanitizePopupHtmlRawStats(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  for (const key of POPUP_RAW_STAT_KEYS) {
    const value = telemetryCount(raw[key]);
    if (value === null) return null;
    out[key] = value;
  }
  return out;
}
function sanitizePopupHtmlDiagnostics(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const attempts = telemetryCount(raw.attempts); const htmlRendered = telemetryCount(raw.htmlRendered);
  const textFallbacks = telemetryCount(raw.textFallbacks); const renderErrors = telemetryCount(raw.renderErrors);
  if ([attempts, htmlRendered, textFallbacks, renderErrors].includes(null)) return null;
  if (htmlRendered + textFallbacks > attempts || renderErrors > textFallbacks) return null;
  if (raw.mode !== 'none' && raw.mode !== 'light-dom' && raw.mode !== 'closed-shadow' && raw.mode !== 'text') return null;
  let last = null;
  if (raw.last !== null && raw.last !== undefined) { last = sanitizePopupHtmlCounts(raw.last); if (last === null) return null; }
  let rawStats = null;
  if (raw.rawStats !== null && raw.rawStats !== undefined) { rawStats = sanitizePopupHtmlRawStats(raw.rawStats); if (rawStats === null) return null; }
  return { attempts, htmlRendered, textFallbacks, renderErrors, mode: raw.mode, last, rawStats };
}
/** Frame telemetry is untrusted input: keep only fixed-shape aggregates and redacted error identifiers. */
function sanitizeTelemetry(raw, nonce) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (raw.type !== CARD_STAGE_FACADE_TELEMETRY_TYPE || raw.nonce !== nonce || raw.protocolVersion !== '1' || raw.marker !== CARD_STAGE_FACADE_MARKER) return null;
  const e = raw.errors && typeof raw.errors === 'object' && !Array.isArray(raw.errors) ? raw.errors : {};
  const entries = [];
  for (const item of (Array.isArray(e.entries) ? e.entries : []).slice(0, 24)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const kind = item.kind === 'error' || item.kind === 'unhandledrejection' ? item.kind : null;
    const code = typeof item.code === 'string' && TELEMETRY_ERROR_CODES.has(item.code) ? item.code : null;
    const name = typeof item.name === 'string' && TELEMETRY_ERROR_NAMES.has(item.name) ? item.name : null;
    if (!kind || !code || !name) continue;
    const entry = { kind, code, name };
    if (typeof item.symbol === 'string' && item.symbol.length <= 128) {
      const parts = item.symbol.split('.');
      if (parts.length >= 1 && parts.length <= 5 && parts.every((part) => IDENT_RE.test(part))) entry.symbol = item.symbol;
    }
    if (((code === 'host-api-unavailable' && name === 'TavernHelperUnavailableError') || (code === 'host-api-invalid-arguments' && name === 'TavernHelperInvalidArgumentsError')) && typeof item.api === 'string' && HOST_API_NAME_RE.test(item.api)) entry.api = item.api;
    if (item.value === 'undefined' || item.value === 'null') entry.value = item.value;
    entry.line = telemetryCount(item.line);
    entry.column = telemetryCount(item.column);
    entry.count = telemetryCount(item.count) ?? 0;
    entries.push(entry);
  }
  const t = raw.timers && typeof raw.timers === 'object' && !Array.isArray(raw.timers) ? raw.timers : {};
  const d = raw.dom && typeof raw.dom === 'object' && !Array.isArray(raw.dom) ? raw.dom : {};
  const g = raw.globals && typeof raw.globals === 'object' && !Array.isArray(raw.globals) ? raw.globals : {};
  const globals = {};
  for (const name of TELEMETRY_GLOBALS) globals[name] = typeof g[name] === 'boolean' ? g[name] : null;
  const j = raw.jquery && typeof raw.jquery === 'object' && !Array.isArray(raw.jquery) ? raw.jquery : {};
  const sequence = integerInRange(raw.sequence, 1, CARD_STAGE_FACADE_TELEMETRY_MAX_SEQUENCE);
  if (sequence === null) return null;
  const chatUpdates = sanitizeChatUpdates(raw.chatUpdates);
  if (chatUpdates === null) return null;
  const propertyReads = sanitizePropertyReads(raw.propertyReads);
  return {
    sequence, final: telemetryFlag(raw.final),
    elapsedMs: telemetryCount(raw.elapsedMs), sinceFinishMs: telemetryCount(raw.sinceFinishMs),
    errors: { windowErrors: telemetryCount(e.windowErrors), unhandledRejections: telemetryCount(e.unhandledRejections), unrecorded: telemetryCount(e.unrecorded), entries },
    timers: {
      scheduled: telemetryCount(t.scheduled), fired: telemetryCount(t.fired), cleared: telemetryCount(t.cleared), pending: telemetryCount(t.pending),
      pendingTimeouts: telemetryCount(t.pendingTimeouts), pendingIntervals: telemetryCount(t.pendingIntervals),
      intervalsScheduled: telemetryCount(t.intervalsScheduled), intervalTicks: telemetryCount(t.intervalTicks),
      maxDelayMs: integerInRange(t.maxDelayMs, 0, 2147483647), delaysAtLeast1s: telemetryCount(t.delaysAtLeast1s), delaysAtLeast5s: telemetryCount(t.delaysAtLeast5s),
      trackingCapped: telemetryFlag(t.trackingCapped),
      delayBuckets: sanitizeDelayBuckets(t.delayBuckets), pendingDelayBuckets: sanitizeDelayBuckets(t.pendingDelayBuckets),
      lastScheduledDelaysMs: sanitizeScheduledDelays(t.lastScheduledDelaysMs),
    },
    dom: {
      observed: telemetryFlag(d.observed), elementCount: telemetryCount(d.elementCount), baselineElementCount: telemetryCount(d.baselineElementCount), elementDelta: telemetryDelta(d.elementDelta),
      textLength: telemetryCount(d.textLength), baselineTextLength: telemetryCount(d.baselineTextLength), textDelta: telemetryDelta(d.textDelta),
      sinceCompleteElementDelta: telemetryDelta(d.sinceCompleteElementDelta), sinceCompleteTextDelta: telemetryDelta(d.sinceCompleteTextDelta),
      mutations: telemetryCount(d.mutations), addedElements: telemetryCount(d.addedElements), removedElements: telemetryCount(d.removedElements),
      addedTextNodes: telemetryCount(d.addedTextNodes), removedTextNodes: telemetryCount(d.removedTextNodes), attributeChanges: telemetryCount(d.attributeChanges), characterDataChanges: telemetryCount(d.characterDataChanges),
      structure: sanitizeDomStructure(d.structure),
    },
    globals,
    windowGlobals: sanitizeWindowGlobals(raw.windowGlobals),
    jquery: { active: telemetryFlag(j.active), version: typeof j.version === 'string' && /^\d+\.\d+\.\d+$/.test(j.version) ? j.version : null, ready: telemetryFlag(j.ready) },
    propertyReads,
    propertyReadStats: sanitizePropertyReadStats(raw.propertyReadStats, propertyReads),
    hostFacade: sanitizeHostFacade(raw.hostFacade),
    hostEdits: sanitizeHostEdits(raw.hostEdits),
    chatUpdates,
    popupHtml: sanitizePopupHtmlDiagnostics(raw.popupHtml),
  };
}

/** ordered_prompts element schemas are untrusted: rebuild only fixed kinds, length buckets and safe key name/kind pairs. */
function sanitizeGenerationRejectionElements(raw, limits) {
  if (!Array.isArray(raw)) return null;
  const elements = [];
  for (const entry of raw.slice(0, limits.elements)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    if (entry.kind === 'other') { elements.push({ kind: 'other' }); continue; }
    if (entry.kind === 'string' || entry.kind === 'array') {
      if (typeof entry.lengthBucket !== 'string' || !GENERATION_REJECTION_LENGTH_BUCKETS.has(entry.lengthBucket)) continue;
      elements.push({ kind: entry.kind, lengthBucket: entry.lengthBucket });
      continue;
    }
    if (entry.kind !== 'object') continue;
    const keys = [];
    const seen = new Set();
    for (const keyEntry of (Array.isArray(entry.keys) ? entry.keys : []).slice(0, limits.elementKeys)) {
      if (!keyEntry || typeof keyEntry !== 'object' || Array.isArray(keyEntry)) continue;
      if (typeof keyEntry.name !== 'string' || keyEntry.name.length > limits.nameLength || !IDENT_RE.test(keyEntry.name)) continue;
      if (GENERATION_REJECTION_EXCLUDED.some((term) => keyEntry.name.toLowerCase().includes(term))) continue;
      if (typeof keyEntry.kind !== 'string' || !GENERATION_REJECTION_KINDS.has(keyEntry.kind) || seen.has(keyEntry.name)) continue;
      seen.add(keyEntry.name);
      if (keyEntry.name === 'content' && keyEntry.kind === 'string') {
        if (typeof keyEntry.lengthBucket !== 'string' || !GENERATION_REJECTION_LENGTH_BUCKETS.has(keyEntry.lengthBucket)) continue;
        keys.push({ name: keyEntry.name, kind: keyEntry.kind, lengthBucket: keyEntry.lengthBucket });
      } else keys.push({ name: keyEntry.name, kind: keyEntry.kind });
    }
    elements.push({ kind: 'object', keys });
  }
  return elements;
}
/** Rejection diagnostics are untrusted: allowlist reason codes, safe key identifiers and value kinds only. */
function sanitizeGenerationRejections(raw) {
  const entries = [];
  if (!Array.isArray(raw)) return entries;
  const limits = CARD_STAGE_FACADE_GENERATION_REJECTION_LIMITS;
  for (const item of raw.slice(0, limits.records)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    if (typeof item.reason !== 'string' || item.reason.length > limits.reasonLength) continue;
    let reason = null;
    if (GENERATION_REJECTION_SIMPLE_REASONS.has(item.reason)) reason = item.reason;
    else {
      const split = item.reason.indexOf(':');
      if (split > 0 && item.reason.indexOf(':', split + 1) < 0) {
        const code = item.reason.slice(0, split); const suffix = item.reason.slice(split + 1);
        if (code === 'invalidValue' && GENERATION_REJECTION_VALUE_SUFFIXES.has(suffix)) reason = item.reason;
        else if ((code === 'unsupportedKeyName' || code === 'accessorProperty' || code === 'forbiddenKey') && IDENT_RE.test(suffix) && !GENERATION_REJECTION_EXCLUDED.some((term) => suffix.toLowerCase().includes(term))) reason = item.reason;
      }
    }
    if (reason === null) continue;
    const count = telemetryCount(item.count);
    if (count === null) continue;
    const keys = [];
    const seen = new Set();
    for (const entry of (Array.isArray(item.keys) ? item.keys : []).slice(0, limits.keys)) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      if (typeof entry.name !== 'string' || entry.name.length > limits.nameLength || !IDENT_RE.test(entry.name)) continue;
      if (GENERATION_REJECTION_EXCLUDED.some((term) => entry.name.toLowerCase().includes(term))) continue;
      if (typeof entry.kind !== 'string' || !GENERATION_REJECTION_KINDS.has(entry.kind) || seen.has(entry.name)) continue;
      seen.add(entry.name);
      keys.push({ name: entry.name, kind: entry.kind });
    }
    if (keys.length > count) continue;
    let length = null;
    let elements = null;
    if (Array.isArray(item.elements)) {
      const rawLength = telemetryCount(item.length);
      const cleanElements = sanitizeGenerationRejectionElements(item.elements, limits);
      if (rawLength !== null && cleanElements !== null && rawLength >= cleanElements.length) { length = rawLength; elements = cleanElements; }
    }
    const entry = { reason, keys, count };
    if (elements !== null) { entry.length = length; entry.elements = elements; }
    entries.push(entry);
  }
  return entries;
}
/** Generation transport diagnostics: fixed counters, flags and bounded rejected-shape codes only, never request ids or text. */
function sanitizeGeneration(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const count = (value) => telemetryCount(value) ?? 0;
  return {
    granted: telemetryFlag(raw.granted), grantsReceived: count(raw.grantsReceived), grantsRejected: count(raw.grantsRejected),
    revocations: count(raw.revocations), requests: count(raw.requests), inFlight: count(raw.inFlight),
    succeeded: count(raw.succeeded), rejected: count(raw.rejected), invalidArguments: count(raw.invalidArguments),
    limitRejected: count(raw.limitRejected), hostErrors: count(raw.hostErrors), cancelled: count(raw.cancelled),
    timedOut: count(raw.timedOut), budgetExceeded: count(raw.budgetExceeded), invalidResponses: count(raw.invalidResponses),
    ignoredResponses: count(raw.ignoredResponses), maxPending: count(raw.maxPending), maxRequestsPerGrant: count(raw.maxRequestsPerGrant),
    maxOutputChars: telemetryCount(raw.maxOutputChars), timeoutMs: telemetryCount(raw.timeoutMs), requestBudgetRemaining: count(raw.requestBudgetRemaining),
    generateRawRejections: sanitizeGenerationRejections(raw.generateRawRejections),
  };
}
/** Frame diagnostics are untrusted input: whitelist names/types and enforce fixed cardinality caps. */
function sanitizeHostFacade(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const a = raw.apiCalls && typeof raw.apiCalls === 'object' && !Array.isArray(raw.apiCalls) ? raw.apiCalls : {};
  const calls = [];
  for (const item of (Array.isArray(a.calls) ? a.calls : []).slice(0, HOST_LIMITS.apiNames)) {
    if (!item || typeof item !== 'object' || Array.isArray(item) || typeof item.name !== 'string' || !HOST_API_NAME_RE.test(item.name)) continue;
    const count = telemetryCount(item.count); const rejected = telemetryCount(item.rejected); const threw = telemetryCount(item.threw); const omittedSignatures = telemetryCount(item.omittedSignatures);
    const succeeded = telemetryCount(item.succeeded); const returnedMessageCount = telemetryCount(item.returnedMessageCount); const omittedRanges = telemetryCount(item.omittedRanges);
    if (count === null || rejected === null || threw === null || succeeded === null || returnedMessageCount === null || omittedSignatures === null || omittedRanges === null || rejected + threw + succeeded > count) continue;
    const ranges = [];
    for (const range of (Array.isArray(item.ranges) ? item.ranges : []).slice(0, 24)) {
      if (!range || typeof range !== 'object' || Array.isArray(range) || typeof range.label !== 'string' || !HOST_RANGE_LABEL_RE.test(range.label)) continue;
      const rangeCount = telemetryCount(range.count);
      if (rangeCount !== null) ranges.push({ label: range.label, count: rangeCount });
    }
    const signatures = [];
    for (const sig of (Array.isArray(item.signatures) ? item.signatures : []).slice(0, HOST_LIMITS.signatures)) {
      if (!sig || typeof sig !== 'object' || Array.isArray(sig)) continue;
      const argCount = integerInRange(sig.argCount, 0, 65535);
      if (argCount === null || !Array.isArray(sig.types) || sig.types.length > HOST_LIMITS.argTypes || sig.types.length > argCount) continue;
      const types = [];
      let valid = true;
      for (const type of sig.types) { if (typeof type !== 'string' || !HOST_ARG_TYPES.has(type)) { valid = false; break; } types.push(type); }
      if (!valid) continue;
      const sigCount = telemetryCount(sig.count);
      if (sigCount === null) continue;
      signatures.push({ argCount, types, count: sigCount });
    }
    calls.push({ name: item.name, count, rejected, threw, succeeded, returnedMessageCount, signatures, omittedSignatures, ranges, omittedRanges });
  }
  const e = raw.events && typeof raw.events === 'object' && !Array.isArray(raw.events) ? raw.events : {};
  const names = [];
  for (const item of (Array.isArray(e.names) ? e.names : []).slice(0, HOST_LIMITS.eventNames)) {
    if (!item || typeof item !== 'object' || Array.isArray(item) || typeof item.name !== 'string' || !HOST_EVENT_NAME_RE.test(item.name)) continue;
    const on = telemetryCount(item.on); const once = telemetryCount(item.once); const emit = telemetryCount(item.emit); const removed = telemetryCount(item.removed); const active = telemetryCount(item.active);
    if ([on, once, emit, removed, active].includes(null)) continue;
    names.push({ name: item.name, on, once, emit, removed, active });
  }
  const unknownConstants = [];
  for (const item of (Array.isArray(e.unknownConstants) ? e.unknownConstants : []).slice(0, HOST_LIMITS.unknownConstants)) {
    if (!item || typeof item !== 'object' || Array.isArray(item) || typeof item.name !== 'string' || !/^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/.test(item.name)) continue;
    const count = telemetryCount(item.count);
    if (count !== null) unknownConstants.push({ name: item.name, count });
  }
  const countOrZero = (value) => telemetryCount(value) ?? 0;
  const s = raw.frameState && typeof raw.frameState === 'object' && !Array.isArray(raw.frameState) ? raw.frameState : {};
  const toastr = s.toastr && typeof s.toastr === 'object' && !Array.isArray(s.toastr) ? s.toastr : {};
  return {
    generation: sanitizeGeneration(raw.generation),
    frameState: {
      persisted: false,
      saveSettingsCalls: countOrZero(s.saveSettingsCalls),
      saveSettingsDebouncedCalls: countOrZero(s.saveSettingsDebouncedCalls),
      saveSettingsDebouncedFired: countOrZero(s.saveSettingsDebouncedFired),
      saveSettingsDebouncedCoalesced: countOrZero(s.saveSettingsDebouncedCoalesced),
      saveSettingsDebouncedPending: telemetryFlag(s.saveSettingsDebouncedPending),
      saveSettingsDebounceDelayMs: countOrZero(s.saveSettingsDebounceDelayMs),
      extensionSettingKeys: countOrZero(s.extensionSettingKeys),
      toastr: { total: countOrZero(toastr.total), info: countOrZero(toastr.info), success: countOrZero(toastr.success), warning: countOrZero(toastr.warning), error: countOrZero(toastr.error), show: countOrZero(toastr.show) },
    },
    apiCalls: {
      total: countOrZero(a.total), rejected: countOrZero(a.rejected), threw: countOrZero(a.threw), succeeded: countOrZero(a.succeeded), returnedMessageCount: countOrZero(a.returnedMessageCount), calls,
      droppedNames: countOrZero(a.droppedNames), droppedCalls: countOrZero(a.droppedCalls),
    },
    events: {
      registrations: countOrZero(e.registrations), emits: countOrZero(e.emits), removals: countOrZero(e.removals), activeListeners: countOrZero(e.activeListeners), names,
      droppedNames: countOrZero(e.droppedNames), droppedCalls: countOrZero(e.droppedCalls), unknownConstants, droppedUnknownConstants: countOrZero(e.droppedUnknownConstants),
    },
  };
}

/** Playwright failures can quote page state; only an allowlisted name and coarse category survive. */
function sanitizeClickError(error) {
  let name = 'Error';
  let message = '';
  try { if (typeof error?.name === 'string' && /^[A-Za-z][A-Za-z0-9._-]{0,40}$/.test(error.name)) name = error.name; } catch { /* keep default */ }
  try { if (typeof error?.message === 'string') message = error.message.slice(0, 1000000); } catch { /* keep empty */ }
  let category = 'other';
  if (/Timeout \d+ms exceeded/i.test(message)) category = 'timeout';
  else if (/intercepts pointer events|element is not visible|not stable|outside of the viewport/i.test(message)) category = 'actionability';
  else if (/Target (page|frame|closed)|has been closed|Frame was detached/i.test(message)) category = 'target-closed';
  else if (/strict mode violation/i.test(message)) category = 'strict-mode';
  else if (/Malformed|unsupported/i.test(message)) category = 'malformed-call';
  return { name, category, messageLength: message.length };
}
/** Only allowlisted structural tokens from the click snapshots survive; text is reduced to its length. */
function sanitizeStageDescriptor(raw, withInternal) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const ref = sanitizeStructureNodeRef(raw, false);
  if (ref === null) return null;
  const role = typeof raw.role === 'string' && CLICK_ROLE_RE.test(raw.role) ? raw.role : null;
  const display = typeof raw.display === 'string' && STRUCTURE_DISPLAY_RE.test(raw.display) ? raw.display : 'unknown';
  const visibility = typeof raw.visibility === 'string' && STRUCTURE_VISIBILITY_VALUES.has(raw.visibility) ? raw.visibility : 'unknown';
  const textLength = telemetryCount(raw.textLength);
  const childCount = telemetryCount(raw.childCount);
  const rectWidth = telemetryCount(raw.rectWidth);
  const rectHeight = telemetryCount(raw.rectHeight);
  if (textLength === null || childCount === null || rectWidth === null || rectHeight === null) return null;
  const entry = { tag: ref.tag, id: ref.id, classes: ref.classes, omittedClasses: ref.omittedClasses, role, display, visibility, rendered: telemetryFlag(raw.rendered), rectWidth, rectHeight, textLength, childCount, inPopupRoot: raw.inPopupRoot === true };
  if (withInternal) { entry.nodeKey = telemetryCount(raw.nodeKey); entry.inBody = telemetryFlag(raw.inBody); }
  return entry;
}
function publicDescriptor(entry) {
  if (entry === null || typeof entry !== 'object') return null;
  const { nodeKey, inBody, ...visible } = entry;
  return visible;
}
function sanitizeEntryProbe(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.observed !== true) return { observed: false };
  const target = raw.target ? sanitizeStageDescriptor(raw.target, false) : null;
  const strategy = raw.strategy === 'primary-id' || raw.strategy === 'fallback-visible-container' ? raw.strategy : null;
  return {
    observed: true, found: raw.found === true && target !== null,
    strategy: raw.found === true ? strategy : null,
    primaryExists: raw.primaryExists === true, primaryVisible: raw.primaryVisible === true,
    fallbackMatches: telemetryCount(raw.fallbackMatches) ?? 0, target: raw.found === true ? target : null,
  };
}
function sanitizePopupRootState(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.observed !== true) return null;
  const rawTotals = raw.totals && typeof raw.totals === 'object' && !Array.isArray(raw.totals) ? raw.totals : {};
  const elements = telemetryCount(rawTotals.elements); const rendered = telemetryCount(rawTotals.rendered); const textLength = telemetryCount(rawTotals.textLength);
  if (elements === null || rendered === null || textLength === null) return null;
  const scopeId = typeof raw.scopeId === 'string' && /^itavern-stage-popup-content-[0-9]{1,10}$/.test(raw.scopeId) ? raw.scopeId : null;
  const controls = [];
  for (const item of (Array.isArray(raw.controls) ? raw.controls : []).slice(0, 64)) {
    const ref = sanitizeStructureNodeRef(item, false);
    if (ref === null) continue;
    const valueLength = telemetryCount(item.valueLength);
    if (valueLength === null) continue;
    controls.push({ tag: ref.tag, id: ref.id, classes: ref.classes, omittedClasses: ref.omittedClasses, valueLength, checked: telemetryFlag(item.checked), disabled: telemetryFlag(item.disabled), focused: telemetryFlag(item.focused) });
  }
  const controlsTotal = telemetryCount(raw.controlsTotal) ?? controls.length;
  let active = null;
  if (raw.active && typeof raw.active === 'object' && !Array.isArray(raw.active)) {
    const ref = sanitizeStructureNodeRef(raw.active, false);
    if (ref !== null) active = { tag: ref.tag, id: ref.id, classes: ref.classes, omittedClasses: ref.omittedClasses };
  }
  return { observed: true, rootPresent: raw.rootPresent === true, scopeId, inert: raw.inert === true, totals: { elements, rendered, textLength }, controls, controlsTotal, active };
}
function sanitizeRawStageSnapshot(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.observed !== true) return null;
  const all = [];
  const seen = new Set();
  for (const item of (Array.isArray(raw.all) ? raw.all : []).slice(0, 6000)) {
    const entry = sanitizeStageDescriptor(item, true);
    if (entry === null || entry.nodeKey === null || seen.has(entry.nodeKey)) continue;
    seen.add(entry.nodeKey);
    all.push(entry);
  }
  if (all.length === 0) return null;
  const rawTotals = raw.totals && typeof raw.totals === 'object' && !Array.isArray(raw.totals) ? raw.totals : {};
  const totals = {
    elements: telemetryCount(rawTotals.elements) ?? all.length,
    rendered: telemetryCount(rawTotals.rendered) ?? all.filter((entry) => entry.rendered).length,
    textLength: telemetryCount(rawTotals.textLength) ?? 0,
  };
  const bodyChildren = [];
  for (const item of (Array.isArray(raw.bodyChildren) ? raw.bodyChildren : []).slice(0, 40)) {
    const entry = sanitizeStageDescriptor(item, false);
    if (entry !== null) bodyChildren.push(entry);
  }
  const rawKnown = raw.knownSelectors && typeof raw.knownSelectors === 'object' && !Array.isArray(raw.knownSelectors) ? raw.knownSelectors : {};
  const knownSelectors = {};
  for (const label of Object.keys(CLICK_KNOWN_SELECTORS)) {
    const source = rawKnown[label] && typeof rawKnown[label] === 'object' && !Array.isArray(rawKnown[label]) ? rawKnown[label] : {};
    const visibleEntries = [];
    for (const item of (Array.isArray(source.visibleEntries) ? source.visibleEntries : []).slice(0, 8)) {
      const entry = sanitizeStageDescriptor(item, false);
      if (entry !== null && visibleEntries.length < 8) visibleEntries.push(entry);
    }
    knownSelectors[label] = { matched: telemetryCount(source.matched) ?? 0, rendered: telemetryCount(source.rendered) ?? 0, visibleEntries };
  }
  return { totals, all, bodyChildrenTotal: telemetryCount(raw.bodyChildrenTotal) ?? bodyChildren.length, bodyChildren, knownSelectors, popupRoot: sanitizePopupRootState(raw.popupRoot) };
}
function buildStageView(snapshot) {
  const visibleIds = snapshot.all.filter((entry) => entry.inBody && entry.rendered && entry.id !== null);
  return {
    totals: snapshot.totals,
    bodyChildrenTotal: snapshot.bodyChildrenTotal,
    bodyChildren: snapshot.bodyChildren.slice(0, 40).map(publicDescriptor),
    visibleBodyIdsTotal: visibleIds.length,
    visibleBodyIds: visibleIds.slice(0, 40).map(publicDescriptor),
    visibleBodyIdsOmitted: Math.max(0, visibleIds.length - 40),
    knownSelectors: snapshot.knownSelectors,
  };
}
function summarizeStageDelta(preClick, postClick) {
  if (preClick === null || postClick === null) return null;
  const before = new Map(preClick.all.map((entry) => [entry.nodeKey, entry]));
  const after = new Map(postClick.all.map((entry) => [entry.nodeKey, entry]));
  const added = postClick.all.filter((entry) => !before.has(entry.nodeKey));
  const removed = preClick.all.filter((entry) => !after.has(entry.nodeKey));
  const addedRendered = added.filter((entry) => entry.rendered);
  const newlyRendered = postClick.all.filter((entry) => { const prior = before.get(entry.nodeKey); return prior !== undefined && !prior.rendered && entry.rendered; });
  const newlyHidden = postClick.all.filter((entry) => { const prior = before.get(entry.nodeKey); return prior !== undefined && prior.rendered && !entry.rendered; });
  const removedRendered = removed.filter((entry) => entry.rendered);
  return {
    counts: {
      elementsBefore: preClick.totals.elements, elementsAfter: postClick.totals.elements, elementsDelta: postClick.totals.elements - preClick.totals.elements,
      renderedBefore: preClick.totals.rendered, renderedAfter: postClick.totals.rendered, renderedDelta: postClick.totals.rendered - preClick.totals.rendered,
      textLengthBefore: preClick.totals.textLength, textLengthAfter: postClick.totals.textLength, textLengthDelta: postClick.totals.textLength - preClick.totals.textLength,
      addedTotal: added.length, removedTotal: removed.length,
    },
    addedRenderedTotal: addedRendered.length, addedHiddenTotal: added.length - addedRendered.length,
    addedRenderedOmitted: Math.max(0, addedRendered.length - 40), addedRendered: addedRendered.slice(0, 40).map(publicDescriptor),
    newlyRenderedTotal: newlyRendered.length, newlyRenderedOmitted: Math.max(0, newlyRendered.length - 40), newlyRendered: newlyRendered.slice(0, 40).map(publicDescriptor),
    newlyHiddenTotal: newlyHidden.length, newlyHiddenOmitted: Math.max(0, newlyHidden.length - 40), newlyHidden: newlyHidden.slice(0, 40).map(publicDescriptor),
    removedRenderedBeforeTotal: removedRendered.length, removedRenderedBeforeOmitted: Math.max(0, removedRendered.length - 40), removedRenderedBefore: removedRendered.slice(0, 40).map(publicDescriptor),
  };
}
function summarizePopupRootDelta(before, after) {
  if (!before || !after || !before.popupRoot || !after.popupRoot || before.popupRoot.observed !== true || after.popupRoot.observed !== true || before.popupRoot.rootPresent !== true || after.popupRoot.rootPresent !== true) return null;
  const beforeEntries = before.all.filter((entry) => entry.inPopupRoot === true);
  const afterEntries = after.all.filter((entry) => entry.inPopupRoot === true);
  const delta = summarizeStageDelta({ all: beforeEntries, totals: before.popupRoot.totals }, { all: afterEntries, totals: after.popupRoot.totals });
  if (delta === null) return null;
  const pickControls = (controls) => controls.map((control) => ({ tag: control.tag, id: control.id, classes: control.classes, valueLength: control.valueLength, checked: control.checked, disabled: control.disabled, focused: control.focused }));
  const controlsBefore = pickControls(before.popupRoot.controls);
  const controlsAfter = pickControls(after.popupRoot.controls);
  const controlStates = [];
  const controlScan = Math.min(Math.max(controlsBefore.length, controlsAfter.length), 64);
  for (let i = 0; i < controlScan; i += 1) {
    const prior = controlsBefore[i] || null; const next = controlsAfter[i] || null;
    if (prior === null || next === null) { controlStates.push({ index: i, prior, next }); continue; }
    if (prior.tag !== next.tag || prior.id !== next.id || prior.valueLength !== next.valueLength || prior.checked !== next.checked || prior.disabled !== next.disabled || prior.focused !== next.focused) {
      controlStates.push({ index: i, tag: prior.tag, id: prior.id, classes: prior.classes, valueLengthBefore: prior.valueLength, valueLengthAfter: next.valueLength, checkedBefore: prior.checked, checkedAfter: next.checked, disabledBefore: prior.disabled, disabledAfter: next.disabled, focusedBefore: prior.focused, focusedAfter: next.focused });
    }
  }
  const domChanged = delta.counts.elementsDelta !== 0 || delta.counts.renderedDelta !== 0 || delta.counts.textLengthDelta !== 0
    || delta.addedRenderedTotal > 0 || delta.newlyRenderedTotal > 0 || delta.removedRenderedBeforeTotal > 0 || controlStates.length > 0;
  return {
    scopeIdBefore: before.popupRoot.scopeId, scopeIdAfter: after.popupRoot.scopeId,
    rootPresentBefore: before.popupRoot.rootPresent, rootPresentAfter: after.popupRoot.rootPresent,
    rootInertBefore: before.popupRoot.inert, rootInertAfter: after.popupRoot.inert,
    ...delta,
    controlsBefore, controlsAfter, controlsTotalBefore: before.popupRoot.controlsTotal, controlsTotalAfter: after.popupRoot.controlsTotal,
    activeBefore: before.popupRoot.active, activeAfter: after.popupRoot.active, controlStates,
    popupRootDomChanged: domChanged, controlValueLengthChanged: controlStates.some((state) => typeof state.valueLengthBefore === 'number' && typeof state.valueLengthAfter === 'number' && state.valueLengthBefore !== state.valueLengthAfter),
  };
}
/** Runs in the Playwright frame: read-only DOM inspection, with identity tracking in a symbol-keyed WeakMap. */
function readStageSnapshotInFrame(args) {
  var KEY = Symbol.for('lin-tavern.card-stage-click-probe.v1');
  var store = window[KEY];
  if (!store) {
    store = { ids: new WeakMap(), next: 1 };
    try { Object.defineProperty(window, KEY, { value: store, configurable: true, enumerable: false, writable: false }); } catch (ignored) { window[KEY] = store; }
  }
  var doc = window.document;
  var body = doc.body;
  var popupRoot = null;
  try { popupRoot = doc.querySelector('.popup.popup-html[data-stage-popup-render="light-dom"] .popup-content > .lts-card-root'); } catch (ignored) { popupRoot = null; }
  function token(value, pattern) { return typeof value === 'string' && value.length <= 64 && pattern.test(value) ? value : null; }
  function describe(element) {
    var tag = 'unknown';
    try { var rawTag = typeof element.tagName === 'string' ? element.tagName.toLowerCase() : ''; if (/^[a-z][a-z0-9_-]{0,63}$/.test(rawTag)) tag = rawTag; } catch (ignored) {}
    var id = null;
    try { id = token(element.id, /^[A-Za-z0-9_-]+$/); } catch (ignored) {}
    var classes = []; var omittedClasses = 0;
    try {
      var tokens = element.classList; var total = tokens && typeof tokens.length === 'number' ? tokens.length : 0;
      var scanned = Math.min(total, 48);
      for (var c = 0; c < scanned; c += 1) { var cls = token(tokens[c], /^[A-Za-z0-9_-]+$/); if (cls !== null && classes.length < 16) classes.push(cls); else omittedClasses += 1; }
      if (total > scanned) omittedClasses += total - scanned;
    } catch (ignored) {}
    var role = null;
    try { var rawRole = element.getAttribute('role'); if (typeof rawRole === 'string') { rawRole = rawRole.trim().toLowerCase(); if (/^[a-z][a-z0-9_-]{0,31}$/.test(rawRole)) role = rawRole; } } catch (ignored) {}
    var display = 'unknown'; var visibility = 'unknown';
    try {
      var style = window.getComputedStyle(element);
      if (style) {
        if (typeof style.display === 'string' && /^[a-z][a-z -]{0,47}$/.test(style.display)) display = style.display;
        if (style.visibility === 'visible' || style.visibility === 'hidden' || style.visibility === 'collapse') visibility = style.visibility;
      }
    } catch (ignored) {}
    var width = 0; var height = 0;
    try { var rect = element.getBoundingClientRect(); width = Math.max(0, Math.round(rect.width)); height = Math.max(0, Math.round(rect.height)); } catch (ignored) {}
    var checkVisible = false;
    try { checkVisible = typeof element.checkVisibility === 'function' ? element.checkVisibility({ checkOpacity: false, checkVisibilityCSS: true }) === true : true; } catch (ignored) { checkVisible = false; }
    var connected = false;
    try { connected = element.isConnected === true; } catch (ignored) {}
    var rendered = connected && checkVisible && display !== 'none' && visibility !== 'hidden' && visibility !== 'collapse' && width > 0 && height > 0;
    var textLength = 0;
    try { var text = element.textContent; if (typeof text === 'string') textLength = Math.min(text.length, 1000000000); } catch (ignored) {}
    var childCount = 0;
    try { childCount = Math.min(element.childElementCount, 1000000000); } catch (ignored) {}
    var nodeKey = 0;
    try {
      nodeKey = store.ids.get(element) || 0;
      if (!nodeKey) { nodeKey = store.next; store.next += 1; if (store.next > 1000000000) store.next = 1000000000; store.ids.set(element, nodeKey); }
    } catch (ignored) {}
    var inBody = false;
    try { inBody = !!(body && element !== body && body.contains(element)); } catch (ignored) {}
    var inPopupRoot = false;
    try { inPopupRoot = !!(popupRoot && (popupRoot === element || popupRoot.contains(element))); } catch (ignored) {}
    return { nodeKey: nodeKey, inBody: inBody, inPopupRoot: inPopupRoot, tag: tag, id: id, classes: classes, omittedClasses: omittedClasses, role: role, display: display, visibility: visibility, rendered: rendered, rectWidth: Math.min(width, 1000000000), rectHeight: Math.min(height, 1000000000), textLength: textLength, childCount: childCount };
  }
  var all = [];
  try { var nodes = doc.getElementsByTagName('*'); for (var i = 0; i < nodes.length && i < 6000; i += 1) { try { all.push(describe(nodes[i])); } catch (ignored) {} } } catch (ignored) {}
  var renderedTotal = 0;
  for (var r = 0; r < all.length; r += 1) if (all[r].rendered) renderedTotal += 1;
  var textLength = 0;
  try { var rootText = doc.documentElement ? doc.documentElement.textContent : ''; if (typeof rootText === 'string') textLength = Math.min(rootText.length, 1000000000); } catch (ignored) {}
  var bodyChildrenTotal = 0; var bodyChildren = [];
  try {
    bodyChildrenTotal = body && body.children ? body.children.length : 0;
    var bodyLimit = Math.min(bodyChildrenTotal, 40);
    for (var b = 0; b < bodyLimit; b += 1) bodyChildren.push(describe(body.children[b]));
  } catch (ignored) {}
  var knownSelectors = {};
  var selectors = args && args.knownSelectors && typeof args.knownSelectors === 'object' ? args.knownSelectors : {};
  var labels = Object.keys(selectors);
  for (var k = 0; k < labels.length; k += 1) {
    var matched = 0; var rendered = 0; var visibleEntries = [];
    try {
      var list = doc.querySelectorAll(selectors[labels[k]]); matched = list.length;
      for (var m = 0; m < list.length; m += 1) {
        var info = describe(list[m]);
        if (info.rendered) { rendered += 1; if (visibleEntries.length < 8) visibleEntries.push(info); }
      }
    } catch (ignored) {}
    knownSelectors[labels[k]] = { matched: Math.min(matched, 1000000000), rendered: Math.min(rendered, 1000000000), visibleEntries: visibleEntries };
  }
  var popupRootState = null;
  try {
    if (popupRoot) {
      var scopeContent = popupRoot.parentElement;
      var rawScopeId = scopeContent && typeof scopeContent.id === 'string' && /^itavern-stage-popup-content-[0-9]{1,10}$/.test(scopeContent.id) ? scopeContent.id : null;
      var rootElementCount = 0; var rootRenderedCount = 0;
      for (var p = 0; p < all.length; p += 1) if (all[p].inPopupRoot) { rootElementCount += 1; if (all[p].rendered) rootRenderedCount += 1; }
      var rootTextLength = 0;
      try { var rootText = popupRoot.textContent; if (typeof rootText === 'string') rootTextLength = Math.min(rootText.length, 1000000000); } catch (ignored) {}
      var rootControls = []; var controlsTotal = 0;
      try {
        var controlNodes = popupRoot.querySelectorAll('input,textarea,select');
        controlsTotal = Math.min(controlNodes.length, 1000000000);
        var controlScan = Math.min(controlNodes.length, 64);
        for (var c = 0; c < controlScan; c += 1) {
          var control = controlNodes[c]; var info = describe(control); var valueLength = 0;
          try { if (typeof control.value === 'string') valueLength = Math.min(control.value.length, 1000000000); } catch (ignored) {}
          var focused = false; try { focused = doc.activeElement === control; } catch (ignored) {}
          rootControls.push({ tag: info.tag, id: info.id, classes: info.classes, omittedClasses: info.omittedClasses, valueLength: valueLength, checked: control.checked === true, disabled: control.disabled === true, focused: focused });
        }
      } catch (ignored) {}
      var rootActive = null;
      try { if (doc.activeElement && doc.activeElement !== doc.body) { var activeInfo = describe(doc.activeElement); rootActive = { tag: activeInfo.tag, id: activeInfo.id, classes: activeInfo.classes, omittedClasses: activeInfo.omittedClasses }; } } catch (ignored) {}
      popupRootState = { observed: true, rootPresent: true, scopeId: rawScopeId, inert: popupRoot.inert === true, totals: { elements: rootElementCount, rendered: rootRenderedCount, textLength: rootTextLength }, controls: rootControls, controlsTotal: controlsTotal, active: rootActive };
    }
  } catch (ignored) { popupRootState = null; }
  return { observed: true, totals: { elements: all.length, rendered: renderedTotal, textLength: textLength }, all: all, bodyChildrenTotal: Math.min(bodyChildrenTotal, 1000000000), bodyChildren: bodyChildren.slice(0, 40), knownSelectors: knownSelectors, popupRoot: popupRootState };
}
/** Runs in the Playwright frame: read-only choice of the primary menu entry or first visible container. */
function selectStageEntryInFrame(args) {
  function token(value, pattern) { return typeof value === 'string' && value.length <= 64 && pattern.test(value) ? value : null; }
  function rendered(element) {
    try {
      if (element.isConnected !== true) return false;
      var style = window.getComputedStyle(element);
      if (!style || style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return false;
      if (typeof element.checkVisibility === 'function' && element.checkVisibility({ checkOpacity: false, checkVisibilityCSS: true }) !== true) return false;
      var rect = element.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    } catch (ignored) { return false; }
  }
  function describe(element) {
    var tag = 'unknown';
    try { var rawTag = typeof element.tagName === 'string' ? element.tagName.toLowerCase() : ''; if (/^[a-z][a-z0-9_-]{0,63}$/.test(rawTag)) tag = rawTag; } catch (ignored) {}
    var id = null;
    try { id = token(element.id, /^[A-Za-z0-9_-]+$/); } catch (ignored) {}
    var classes = []; var omittedClasses = 0;
    try {
      var tokens = element.classList; var total = tokens && typeof tokens.length === 'number' ? tokens.length : 0; var scanned = Math.min(total, 48);
      for (var c = 0; c < scanned; c += 1) { var cls = token(tokens[c], /^[A-Za-z0-9_-]+$/); if (cls !== null && classes.length < 16) classes.push(cls); else omittedClasses += 1; }
      if (total > scanned) omittedClasses += total - scanned;
    } catch (ignored) {}
    var role = null;
    try { var rawRole = element.getAttribute('role'); if (typeof rawRole === 'string') { rawRole = rawRole.trim().toLowerCase(); if (/^[a-z][a-z0-9_-]{0,31}$/.test(rawRole)) role = rawRole; } } catch (ignored) {}
    var display = 'unknown'; var visibility = 'unknown';
    try {
      var style = window.getComputedStyle(element);
      if (style) {
        if (typeof style.display === 'string' && /^[a-z][a-z -]{0,47}$/.test(style.display)) display = style.display;
        if (style.visibility === 'visible' || style.visibility === 'hidden' || style.visibility === 'collapse') visibility = style.visibility;
      }
    } catch (ignored) {}
    var width = 0; var height = 0;
    try { var rect = element.getBoundingClientRect(); width = Math.max(0, Math.round(rect.width)); height = Math.max(0, Math.round(rect.height)); } catch (ignored) {}
    var textLength = 0;
    try { var text = element.textContent; if (typeof text === 'string') textLength = Math.min(text.length, 1000000000); } catch (ignored) {}
    var childCount = 0;
    try { childCount = Math.min(element.childElementCount, 1000000000); } catch (ignored) {}
    return { tag: tag, id: id, classes: classes, omittedClasses: omittedClasses, role: role, display: display, visibility: visibility, rendered: rendered(element), rectWidth: Math.min(width, 1000000000), rectHeight: Math.min(height, 1000000000), textLength: textLength, childCount: childCount };
  }
  var primary = null;
  try { primary = window.document.querySelector(args.primary); } catch (ignored) { primary = null; }
  var primaryExists = primary !== null;
  var primaryVisible = primary !== null && rendered(primary);
  var fallback = [];
  try { fallback = Array.prototype.slice.call(window.document.querySelectorAll(args.fallback)); } catch (ignored) { fallback = []; }
  if (primaryVisible) return { observed: true, found: true, strategy: 'primary-id', primaryExists: true, primaryVisible: true, fallbackMatches: fallback.length, target: describe(primary) };
  var index = -1;
  for (var i = 0; i < fallback.length; i += 1) { if (rendered(fallback[i])) { index = i; break; } }
  return { observed: true, found: index >= 0, strategy: index >= 0 ? 'fallback-visible-container' : null, primaryExists: primaryExists, primaryVisible: primaryVisible, fallbackMatches: fallback.length, target: index >= 0 ? describe(fallback[index]) : null };
}
/** Runs in the Playwright frame: classifies the topmost dialog without returning any label or body text. */
function inspectPopupConfirmInFrame() {
  function rendered(element) {
    try {
      if (!element || element.isConnected !== true) return false;
      var style = window.getComputedStyle(element);
      if (!style || style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return false;
      var rect = element.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    } catch (ignored) { return false; }
  }
  function rawText(element) {
    try { var value = element && element.textContent; return typeof value === 'string' ? value : ''; } catch (ignored) { return ''; }
  }
  function normalizeLabel(element) { return rawText(element).replace(/\s+/g, ' ').trim().toLowerCase(); }
  var AFFIRMATIVE = ['yes', 'y', 'ok', 'okay', 'confirm', 'continue', 'proceed', 'agree', 'accept', 'initialize', 'init', 'start', 'got it', 'understood', 'i agree', 'i understand', 'yes, continue', '确定', '确认', '继续', '同意', '开始', '初始化', '是的', '好', '好的', '继续吧', '确定继续', 'sí', 'si', 'confirmar', 'continuar', 'aceptar', 'oui', 'confirmer', 'continuer', 'accepter', 'ja', 'bestätigen', 'weiter', 'zustimmen', 'はい', '確認', '続ける', '同意する', '예', '확인', '계속', '동의'];
  var BLOCKED = {
    credentials: ['password', 'passphrase', 'passcode', 'credential', 'credentials', 'secret', 'api key', 'api-key', 'apikey', 'api_key', 'access token', 'auth token', 'token', 'login', 'log in', 'sign in', 'authenticate', 'authentication', 'cookie', 'cookies', 'private key', '密码', '口令', '凭据', '凭证', '令牌', '密钥', '私钥', '登录'],
    permission: ['permission', 'permissions', 'privilege', 'privileges', 'authorize', 'authorization', 'authorise', 'grant access', 'allow access', 'access to', 'trust this', '信任', '授权', '权限', '允许访问', '授予'],
    destructive: ['delete', 'erase', 'remove', 'overwrite', 'wipe', 'destroy', 'reset', 'uninstall', 'format', 'drop table', 'purge', 'truncate', '删除', '清除', '清空', '覆盖', '重置', '卸载', '销毁', '格式化'],
    external: ['external', 'network', 'internet', 'upload', 'download', 'install', 'execute', 'run command', 'shell', 'payment', 'purchase', 'credit card', 'bank', '转账', '支付', '付款', '购买', '外部', '网络', '上传', '下载', '安装', '执行', '命令'],
    'model-cost': ['generate', 'generation', 'model call', 'api call', 'api request', 'cost', 'credits', 'billing', 'spend', 'paid', 'premium', '付费', '费用', '消耗', '扣费', '模型调用', '生成', '收费'],
  };
  function hasTerm(text, term) {
    if (/^[\x20-\x7e]+$/.test(term)) {
      var escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp('(^|[^a-z0-9_])' + escaped + '([^a-z0-9_]|$)').test(text);
    }
    return text.indexOf(term) >= 0;
  }
  var allPopups = Array.prototype.slice.call(document.querySelectorAll('.popup'));
  var visiblePopups = allPopups.filter(rendered);
  var dialog = null;
  for (var i = visiblePopups.length - 1; i >= 0; i -= 1) {
    if (visiblePopups[i].hasAttribute('data-stage-facade-popup')) { dialog = visiblePopups[i]; break; }
  }
  if (!dialog) return { observed: false, unmanagedVisible: visiblePopups.length, popupCount: allPopups.length };
  var typeToken = dialog.getAttribute('data-stage-facade-popup') || '';
  var facadeType = ['text', 'confirm', 'input', 'display'].indexOf(typeToken) >= 0 ? typeToken : 'unknown';
  var content = dialog.querySelector('.popup-content');
  var ok = dialog.querySelector('.popup-button-ok');
  var cancel = dialog.querySelector('.popup-button-cancel');
  var close = dialog.querySelector('.popup-button-close');
  var okLabel = normalizeLabel(ok);
  var inputs = dialog.querySelectorAll('input, textarea, select');
  var visibleInputs = Array.prototype.filter.call(inputs, rendered);
  var rect = dialog.getBoundingClientRect();
  var text = rawText(dialog).toLowerCase();
  var blockedCategories = [];
  Object.keys(BLOCKED).forEach(function (category) {
    var terms = BLOCKED[category];
    for (var t = 0; t < terms.length; t += 1) {
      if (hasTerm(text, terms[t])) { blockedCategories.push(category); break; }
    }
  });
  var rawRole = dialog.getAttribute('role');
  rawRole = typeof rawRole === 'string' ? rawRole.trim().toLowerCase() : '';
  function attrCount(name) {
    var raw = dialog.getAttribute(name);
    if (typeof raw !== 'string' || !/^\d{1,10}$/.test(raw)) return 0;
    var number = Number(raw);
    return number <= 1000000000 ? number : 0;
  }
  var renderToken = dialog.getAttribute('data-stage-popup-render');
  var renderMode = renderToken === 'light-dom' || renderToken === 'closed-shadow' || renderToken === 'text' ? renderToken : 'text';
  var renderHost = content ? content.getBoundingClientRect() : null;
  var renderScopeRoot = null; var renderScopeId = null; var renderShadowPresent = false;
  try { renderScopeRoot = content ? content.querySelector(':scope > .lts-card-root') : null; } catch (ignored) { renderScopeRoot = null; }
  try { renderScopeId = content && typeof content.id === 'string' && /^itavern-stage-popup-content-[0-9]{1,10}$/.test(content.id) ? content.id : null; } catch (ignored) { renderScopeId = null; }
  try { renderShadowPresent = !!(content && content.shadowRoot !== null && content.shadowRoot !== undefined); } catch (ignored) { renderShadowPresent = false; }
  var render = {
    mode: renderMode,
    htmlRendered: (renderMode === 'light-dom' || renderMode === 'closed-shadow') && dialog.getAttribute('data-stage-popup-html-rendered') === 'true',
    lightDom: renderMode === 'light-dom',
    htmlClass: dialog.classList.contains('popup-html'),
    hostWidth: renderHost ? Math.max(0, Math.round(renderHost.width)) : 0,
    hostHeight: renderHost ? Math.max(0, Math.round(renderHost.height)) : 0,
    scopeId: renderScopeId,
    scopeRootPresent: renderScopeRoot !== null,
    scopeRootInert: renderScopeRoot !== null ? renderScopeRoot.inert === true : null,
    rootElementCount: renderScopeRoot !== null ? renderScopeRoot.querySelectorAll('*').length : 0,
    shadowRootPresent: renderShadowPresent,
    shadowRootFromOutside: renderShadowPresent ? 'open' : 'closed-or-absent',
    childElementCount: content ? content.childElementCount : 0,
    elements: attrCount('data-stage-popup-elements'), styles: attrCount('data-stage-popup-styles'), styleTags: attrCount('data-stage-popup-style-tags'),
    removedElements: attrCount('data-stage-popup-removed'), removedAttributes: attrCount('data-stage-popup-attrs-removed'),
    cssRules: attrCount('data-stage-popup-css-rules'), textChars: attrCount('data-stage-popup-text-chars'),
    truncated: dialog.getAttribute('data-stage-popup-truncated') === 'true',
  };
  return {
    observed: true, unmanagedVisible: Math.max(0, visiblePopups.length - 1), popupCount: allPopups.length, render: render,
    facadeType: facadeType, tag: dialog.tagName.toLowerCase() === 'dialog' ? 'dialog' : 'other',
    role: /^[a-z][a-z0-9_-]{0,31}$/.test(rawRole) ? rawRole : null, ariaModal: dialog.getAttribute('aria-modal') === 'true',
    open: dialog.open === true, rendered: rendered(dialog), rectWidth: Math.round(rect.width), rectHeight: Math.round(rect.height),
    contentLength: content ? rawText(content).length : 0, contentChildElements: content ? content.childElementCount : 0,
    ok: { present: !!ok, visible: !!ok && rendered(ok), result: ok ? ok.getAttribute('data-result') : null, labelLength: rawText(ok).length, labelAllowed: AFFIRMATIVE.indexOf(okLabel) >= 0 },
    cancel: { present: !!cancel, visible: !!cancel && rendered(cancel), result: cancel ? cancel.getAttribute('data-result') : null, labelLength: rawText(cancel).length },
    close: { present: !!close, visible: !!close && rendered(close) },
    inputs: { total: inputs.length, visible: visibleInputs.length },
    blockedCategories: blockedCategories
  };
}
/**
 * Runs in the Playwright frame: returns only numeric/boolean aggregates about DISPLAY text.
 * The text, words, hashes, error messages and non-identifier JSON keys never leave this function.
 */
function classifyDisplayPopupInFrame() {
  function rendered(element) {
    try {
      if (!element || element.isConnected !== true) return false;
      var style = window.getComputedStyle(element);
      if (!style || style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return false;
      var rect = element.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    } catch (ignored) { return false; }
  }
  function rawText(element) {
    try { var value = element && element.textContent; return typeof value === 'string' ? value : ''; } catch (ignored) { return ''; }
  }
  var allPopups = Array.prototype.slice.call(document.querySelectorAll('.popup'));
  var visiblePopups = allPopups.filter(rendered);
  var dialog = null;
  for (var i = visiblePopups.length - 1; i >= 0; i -= 1) {
    if (visiblePopups[i].getAttribute('data-stage-facade-popup') === 'display') { dialog = visiblePopups[i]; break; }
  }
  if (!dialog) return { observed: false, popupCount: allPopups.length, visiblePopups: visiblePopups.length };
  var content = dialog.querySelector('.popup-content');
  var text = rawText(content !== null ? content : dialog);
  var trimmed = text.replace(/^\s+|\s+$/g, '');
  var lines = text.length === 0 ? [] : text.split(/\r\n|\n|\r/);
  var maxLineLength = 0; var firstNonEmptyIndex = -1;
  for (var l = 0; l < lines.length; l += 1) {
    if (lines[l].length > maxLineLength) maxLineLength = lines[l].length;
    if (firstNonEmptyIndex < 0 && lines[l].replace(/^\s+|\s+$/g, '').length > 0) firstNonEmptyIndex = l;
  }
  function leadingClass(value) {
    var source = String(value || '').replace(/^\s+/, '');
    if (!source) return 'empty';
    if (/^<!doctype\b/i.test(source)) return 'html-doctype';
    if (source.indexOf('<!--') === 0) return 'html-comment';
    if (/^<\/?[A-Za-z][A-Za-z0-9:-]*(?:[\s\/>]|$)/.test(source)) return 'html-tag';
    if (source.indexOf('```') === 0) return 'backtick-fence';
    if (source.indexOf('~~~') === 0) return 'tilde-fence';
    if (source.charAt(0) === '{') return 'object-brace';
    if (source.charAt(0) === '[') return 'array-bracket';
    if (source.charAt(0) === '<') return 'angle-bracket-other';
    if (/^#{1,6}(?:[ \t]|$)/.test(source)) return 'markdown-heading';
    if (source.charAt(0) === '|') return 'table-pipe';
    if (source.charAt(0) === '>') return 'blockquote';
    if (/^[A-Za-z]/.test(source)) return 'ascii-letter';
    if (/^[0-9]/.test(source)) return 'digit';
    if (/^[+\-.]/.test(source)) return 'sign-or-dot';
    return 'non-ascii-or-other';
  }
  var starts = {
    objectBrace: trimmed.charAt(0) === '{',
    arrayBracket: trimmed.charAt(0) === '[',
    angleBracket: trimmed.charAt(0) === '<',
    htmlLike: /^(?:<!doctype\b|<!--|<\/?[A-Za-z][A-Za-z0-9:-]*(?:[\s\/>]|$)|<[^<>]{1,200}>)/i.test(trimmed),
    codeFence: /^(?:`{3,}|~{3,})/.test(trimmed),
    heading: /^#{1,6}(?:[ \t]|$)/.test(trimmed),
    tablePipe: trimmed.charAt(0) === '|',
    blockquote: trimmed.charAt(0) === '>',
    asciiLetter: /^[A-Za-z]/.test(trimmed),
  };
  var json = { attempted: false, valid: false, topLevelType: null, topLevelKeyCount: null, topLevelArrayLength: null, identifierKeyNames: [], identifierKeysOmitted: null, nonIdentifierKeyCount: null };
  if (starts.objectBrace || starts.arrayBracket) {
    json.attempted = true;
    try {
      var parsed = JSON.parse(trimmed);
      json.valid = true;
      if (Array.isArray(parsed)) {
        json.topLevelType = 'array';
        json.topLevelArrayLength = Math.min(parsed.length, 1000000000);
      } else if (parsed !== null && typeof parsed === 'object') {
        json.topLevelType = 'object';
        var keys = Object.keys(parsed);
        var names = []; var allowedTotal = 0; var rejectedTotal = 0;
        for (var k = 0; k < keys.length; k += 1) {
          if (/^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/.test(keys[k])) {
            allowedTotal += 1;
            if (names.length < 64) names.push(keys[k]);
          } else rejectedTotal += 1;
        }
        json.topLevelKeyCount = Math.min(keys.length, 1000000000);
        json.identifierKeyNames = names;
        json.identifierKeysOmitted = Math.min(allowedTotal - names.length, 1000000000);
        json.nonIdentifierKeyCount = Math.min(rejectedTotal, 1000000000);
      } else { json.topLevelType = 'other'; }
    } catch (ignored) { json.valid = false; }
  }
  var KEYWORDS = ['error', 'exception', 'traceback', 'TypeError', 'ReferenceError', 'undefined', 'TavernHelper', 'Mvu', 'AutoCardUpdater', 'ACU', '失败', '错误', '未找到', '初始化', '更新', '帮助', '确认', '设置', '数据库', '脚本'];
  var keywordCounts = {};
  for (var w = 0; w < KEYWORDS.length; w += 1) {
    var term = KEYWORDS[w]; var count = 0;
    if (/^[\x20-\x7e]+$/.test(term)) {
      var escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      var matches = text.match(new RegExp('\\b' + escaped + '\\b', 'gi'));
      count = matches ? matches.length : 0;
    } else {
      var position = 0;
      while (true) {
        var foundAt = text.indexOf(term, position);
        if (foundAt < 0) break;
        count += 1; position = foundAt + term.length;
      }
    }
    keywordCounts[term] = Math.min(count, 1000000000);
  }
  var headingLines = 0; var fenceMarkerLines = 0; var fencedContentLines = 0; var tableRows = 0; var tableDividerLines = 0;
  var openCodeBlocks = 0; var closedCodeBlocks = 0; var inFence = false; var fenceChar = ''; var fenceLength = 0;
  for (var n = 0; n < lines.length; n += 1) {
    var line = lines[n];
    var fence = /^\s{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      var marker = fence[1]; var char = marker.charAt(0);
      if (!inFence) {
        inFence = true; fenceChar = char; fenceLength = marker.length;
        openCodeBlocks += 1; fenceMarkerLines += 1; continue;
      }
      if (char === fenceChar && marker.length >= fenceLength && fence[2].replace(/^\s+|\s+$/g, '').length === 0) {
        inFence = false; closedCodeBlocks += 1; fenceMarkerLines += 1; continue;
      }
    }
    if (inFence) { fencedContentLines += 1; continue; }
    if (/^\s{0,3}#{1,6}(?:[ \t]+|$)/.test(line)) headingLines += 1;
    var short = line.replace(/^\s+|\s+$/g, '');
    var divider = /^\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?$/.test(short) || /^\|\s*:?-{3,}:?\s*\|$/.test(short);
    if (divider) { tableDividerLines += 1; continue; }
    var pipes = short.split('|').length - 1;
    if (pipes > 0 && (/^\|.*\|$/.test(short) || (pipes >= 1 && /\s\|\s/.test(line)) || pipes >= 2)) tableRows += 1;
  }
  var markdown = {
    headingLines: Math.min(headingLines, 1000000000), fenceMarkerLines: Math.min(fenceMarkerLines, 1000000000),
    openCodeBlocks: Math.min(openCodeBlocks, 1000000000), closedCodeBlocks: Math.min(closedCodeBlocks, 1000000000),
    fencedContentLines: Math.min(fencedContentLines, 1000000000), unclosedCodeBlock: openCodeBlocks > closedCodeBlocks,
    tableRows: Math.min(tableRows, 1000000000), tableDividerLines: Math.min(tableDividerLines, 1000000000),
    tableLines: Math.min(tableRows + tableDividerLines, 1000000000),
  };
  var leading = leadingClass(trimmed);
  var shape = 'other-text';
  if (trimmed.length === 0) shape = 'empty';
  else if (json.valid) shape = json.topLevelType === 'array' ? 'valid-json-array' : json.topLevelType === 'object' ? 'valid-json-object' : 'other-text';
  else if (json.attempted) shape = 'invalid-json-candidate';
  else if (starts.htmlLike) shape = 'html-like';
  else if (starts.codeFence) shape = 'code-fenced';
  else if (openCodeBlocks > 0 || headingLines > 0 || tableDividerLines > 0) shape = 'markdown-like';
  else if (leading === 'ascii-letter' || leading === 'digit' || leading === 'sign-or-dot' || leading === 'table-pipe' || leading === 'blockquote') shape = 'plain-text';
  var firstNonEmptyLine = null;
  if (firstNonEmptyIndex >= 0) {
    var firstText = lines[firstNonEmptyIndex].replace(/^\s+|\s+$/g, '');
    firstNonEmptyLine = { length: Math.min(lines[firstNonEmptyIndex].length, 1000000000), wordCount: Math.min(firstText.split(/\s+/).length, 1000000000), leadingClass: leadingClass(firstText) };
  }
  return {
    observed: true, textSource: content !== null ? 'popup-content' : 'dialog', textLength: Math.min(text.length, 1000000000),
    trimmedLength: Math.min(trimmed.length, 1000000000), lineCount: Math.min(lines.length, 1000000000), maxLineLength: Math.min(maxLineLength, 1000000000),
    shape: shape, leadingClass: leading, starts: starts,
    firstLine: { length: Math.min(lines.length > 0 ? lines[0].length : 0, 1000000000), nonEmpty: lines.length > 0 && lines[0].replace(/^\s+|\s+$/g, '').length > 0, leadingClass: lines.length > 0 ? leadingClass(lines[0]) : 'empty' },
    firstNonEmptyLine: firstNonEmptyLine, json: json, markdown: markdown, keywordCounts: keywordCounts,
  };
}
/** Frame classification is untrusted: validate every field and whitelist enum/count/identifier shapes. */
function sanitizePopupClassification(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.observed !== true) return null;
  const textLength = telemetryCount(raw.textLength); const trimmedLength = telemetryCount(raw.trimmedLength);
  const lineCount = telemetryCount(raw.lineCount); const maxLineLength = telemetryCount(raw.maxLineLength);
  if ([textLength, trimmedLength, lineCount, maxLineLength].includes(null)) return null;
  if (trimmedLength > textLength || lineCount > textLength + 1 || maxLineLength > textLength) return null;
  if (typeof raw.shape !== 'string' || !POPUP_SHAPES.has(raw.shape) || typeof raw.leadingClass !== 'string' || !POPUP_LEADING_CLASSES.has(raw.leadingClass)) return null;
  if (raw.textSource !== 'popup-content' && raw.textSource !== 'dialog') return null;
  const s = raw.starts && typeof raw.starts === 'object' && !Array.isArray(raw.starts) ? raw.starts : null;
  const firstLine = raw.firstLine && typeof raw.firstLine === 'object' && !Array.isArray(raw.firstLine) ? raw.firstLine : null;
  const markdown = raw.markdown && typeof raw.markdown === 'object' && !Array.isArray(raw.markdown) ? raw.markdown : null;
  const json = raw.json && typeof raw.json === 'object' && !Array.isArray(raw.json) ? raw.json : null;
  const keywords = raw.keywordCounts && typeof raw.keywordCounts === 'object' && !Array.isArray(raw.keywordCounts) ? raw.keywordCounts : null;
  if (!s || !firstLine || !markdown || !json || !keywords) return null;
  const starts = {};
  for (const key of POPUP_START_KEYS) starts[key] = s[key] === true;
  if (typeof firstLine.leadingClass !== 'string' || !POPUP_LEADING_CLASSES.has(firstLine.leadingClass) || typeof firstLine.nonEmpty !== 'boolean') return null;
  const firstLineLength = telemetryCount(firstLine.length);
  if (firstLineLength === null) return null;
  let firstNonEmptyLine = null;
  if (raw.firstNonEmptyLine !== null) {
    const item = raw.firstNonEmptyLine;
    if (!item || typeof item !== 'object' || Array.isArray(item) || typeof item.leadingClass !== 'string' || !POPUP_LEADING_CLASSES.has(item.leadingClass)) return null;
    const wordCount = telemetryCount(item.wordCount); const length = telemetryCount(item.length);
    if (wordCount === null || length === null) return null;
    firstNonEmptyLine = { wordCount, length, leadingClass: item.leadingClass };
  }
  const markdownSafe = { unclosedCodeBlock: markdown.unclosedCodeBlock === true };
  for (const key of ['headingLines', 'fenceMarkerLines', 'openCodeBlocks', 'closedCodeBlocks', 'fencedContentLines', 'tableRows', 'tableDividerLines', 'tableLines']) {
    const value = telemetryCount(markdown[key]);
    if (value === null) return null;
    markdownSafe[key] = value;
  }
  const keywordCounts = {}; let keywordTotal = 0;
  for (const keyword of POPUP_CLASSIFIER_KEYWORDS) {
    const value = telemetryCount(keywords[keyword]);
    if (value === null) return null;
    keywordCounts[keyword] = value; keywordTotal += value;
  }
  if (typeof json.valid !== 'boolean' || typeof json.attempted !== 'boolean' || !Array.isArray(json.identifierKeyNames)) return null;
  let jsonSafe;
  if (json.valid === true) {
    const keys = []; const seen = new Set();
    const scan = Math.min(json.identifierKeyNames.length, POPUP_KEY_NAME_LIMIT + 16);
    let rejected = 0;
    for (let i = 0; i < scan; i += 1) {
      const name = json.identifierKeyNames[i];
      if (typeof name === 'string' && IDENT_RE.test(name) && !seen.has(name) && keys.length < POPUP_KEY_NAME_LIMIT) { seen.add(name); keys.push(name); } else rejected += 1;
    }
    rejected += Math.max(0, json.identifierKeyNames.length - scan);
    if (json.topLevelType === 'object') {
      const keyCount = telemetryCount(json.topLevelKeyCount); const omitted = telemetryCount(json.identifierKeysOmitted); const nonIdentifier = telemetryCount(json.nonIdentifierKeyCount);
      if (keyCount === null || omitted === null || nonIdentifier === null || keys.length + omitted + nonIdentifier !== keyCount) return null;
      jsonSafe = { attempted: json.attempted, valid: true, topLevelType: 'object', topLevelKeyCount: keyCount, topLevelArrayLength: null, identifierKeyNames: keys, identifierKeysOmitted: Math.min(1000000000, omitted + rejected), nonIdentifierKeyCount: nonIdentifier };
    } else if (json.topLevelType === 'array') {
      const arrayLength = telemetryCount(json.topLevelArrayLength);
      if (arrayLength === null || json.topLevelKeyCount !== null || json.identifierKeysOmitted !== null || json.nonIdentifierKeyCount !== null) return null;
      jsonSafe = { attempted: json.attempted, valid: true, topLevelType: 'array', topLevelKeyCount: null, topLevelArrayLength: arrayLength, identifierKeyNames: [], identifierKeysOmitted: 0, nonIdentifierKeyCount: 0 };
    } else return null;
  } else {
    if (json.topLevelType !== null || json.topLevelKeyCount !== null || json.topLevelArrayLength !== null || json.identifierKeyNames.length !== 0 || json.identifierKeysOmitted !== null || json.nonIdentifierKeyCount !== null) return null;
    jsonSafe = { attempted: json.attempted, valid: false, topLevelType: null, topLevelKeyCount: null, topLevelArrayLength: null, identifierKeyNames: [], identifierKeysOmitted: 0, nonIdentifierKeyCount: 0 };
  }
  return {
    observed: true, textSource: raw.textSource, textLength, trimmedLength, lineCount, maxLineLength, shape: raw.shape, leadingClass: raw.leadingClass, starts,
    firstLine: { length: firstLineLength, nonEmpty: firstLine.nonEmpty, leadingClass: firstLine.leadingClass }, firstNonEmptyLine,
    json: jsonSafe, markdown: markdownSafe, keywordCounts, keywordTotal: Math.min(1000000000, keywordTotal),
  };
}
function sanitizePopupInspection(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || typeof raw.observed !== 'boolean') return null;
  const count = (value) => telemetryCount(value) ?? 0;
  const unmanagedVisible = count(raw.unmanagedVisible);
  const popupCount = count(raw.popupCount);
  if (raw.observed !== true) return { observed: false, unmanagedVisible, popupCount };
  const button = (value) => {
    const item = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    return { present: item.present === true, visible: item.visible === true, result: item.result === '1' || item.result === '0' || item.result === 'null' ? item.result : null, labelLength: count(item.labelLength), ...(item.labelAllowed !== undefined ? { labelAllowed: item.labelAllowed === true } : {}) };
  };
  const inputs = raw.inputs && typeof raw.inputs === 'object' && !Array.isArray(raw.inputs) ? raw.inputs : {};
  const rawBlocked = Array.isArray(raw.blockedCategories) ? raw.blockedCategories : [];
  const rawRender = raw.render && typeof raw.render === 'object' && !Array.isArray(raw.render) ? raw.render : null;
  const render = rawRender === null ? { mode: 'text', htmlRendered: false, lightDom: false, htmlClass: false, hostWidth: 0, hostHeight: 0, scopeId: null, scopeRootPresent: false, scopeRootInert: null, rootElementCount: 0, shadowRootPresent: false, shadowRootFromOutside: 'closed-or-absent', childElementCount: 0, elements: 0, styles: 0, styleTags: 0, removedElements: 0, removedAttributes: 0, cssRules: 0, textChars: 0, truncated: false } : {
    mode: rawRender.mode === 'light-dom' || rawRender.mode === 'closed-shadow' ? rawRender.mode : 'text',
    htmlRendered: rawRender.htmlRendered === true && (rawRender.mode === 'light-dom' || rawRender.mode === 'closed-shadow'),
    lightDom: rawRender.mode === 'light-dom' && rawRender.lightDom === true,
    htmlClass: rawRender.htmlClass === true,
    hostWidth: count(rawRender.hostWidth), hostHeight: count(rawRender.hostHeight),
    scopeId: typeof rawRender.scopeId === 'string' && /^itavern-stage-popup-content-[0-9]{1,10}$/.test(rawRender.scopeId) ? rawRender.scopeId : null,
    scopeRootPresent: rawRender.scopeRootPresent === true,
    scopeRootInert: typeof rawRender.scopeRootInert === 'boolean' ? rawRender.scopeRootInert : null,
    rootElementCount: count(rawRender.rootElementCount),
    shadowRootPresent: rawRender.shadowRootPresent === true,
    shadowRootFromOutside: rawRender.shadowRootPresent === true ? 'open' : 'closed-or-absent',
    childElementCount: count(rawRender.childElementCount),
    elements: count(rawRender.elements), styles: count(rawRender.styles), styleTags: count(rawRender.styleTags),
    removedElements: count(rawRender.removedElements), removedAttributes: count(rawRender.removedAttributes),
    cssRules: count(rawRender.cssRules), textChars: count(rawRender.textChars), truncated: rawRender.truncated === true,
  };
  return {
    observed: true, unmanagedVisible, popupCount,
    facadeType: typeof raw.facadeType === 'string' && POPUP_FACADE_TYPES.has(raw.facadeType) ? raw.facadeType : 'unknown',
    tag: raw.tag === 'dialog' ? 'dialog' : 'other',
    role: typeof raw.role === 'string' && CLICK_ROLE_RE.test(raw.role) ? raw.role : null,
    ariaModal: raw.ariaModal === true, open: raw.open === true, rendered: raw.rendered === true,
    rectWidth: count(raw.rectWidth), rectHeight: count(raw.rectHeight), contentLength: count(raw.contentLength), contentChildElements: count(raw.contentChildElements),
    ok: button(raw.ok), cancel: button(raw.cancel), close: { present: !!raw.close && raw.close.present === true, visible: !!raw.close && raw.close.visible === true },
    inputs: { total: count(inputs.total), visible: count(inputs.visible) },
    blockedCategories: POPUP_BLOCKED_CATEGORIES.filter((category) => rawBlocked.includes(category)),
    render,
  };
}
function decidePopupAction(inspection) {
  if (!inspection || inspection.observed !== true) return { action: 'stop', reason: inspection && inspection.unmanagedVisible > 0 ? 'unmanaged-popup-visible' : 'no-popup' };
  if (inspection.unmanagedVisible > 0) return { action: 'stop', reason: 'unmanaged-popup-visible' };
  if (!inspection.rendered || inspection.open !== true) return { action: 'stop', reason: 'popup-not-rendered' };
  if (inspection.facadeType !== 'confirm') return { action: 'stop', reason: inspection.facadeType === 'input' ? 'input-popup-not-filled' : inspection.facadeType === 'display' ? 'display-popup-not-dismissed' : inspection.facadeType === 'text' ? 'text-popup-not-dismissed' : 'unknown-popup-type' };
  if (inspection.inputs.visible > 0 || inspection.inputs.total > 0) return { action: 'stop', reason: 'popup-requests-input' };
  if (inspection.blockedCategories.length > 0) {
    if (inspection.cancel.visible) return { action: 'cancel', reason: 'sensitive-confirm-declined' };
    return { action: 'stop', reason: 'sensitive-confirm-no-cancel-button' };
  }
  if (!inspection.ok.visible || inspection.ok.labelAllowed !== true) return { action: 'stop', reason: 'affirmative-label-not-allowlisted' };
  if (!inspection.cancel.visible) return { action: 'stop', reason: 'cancel-button-not-visible' };
  return { action: 'confirm', reason: 'generic-initialization-confirm' };
}
/**
 * Fresh-frame helpers. The srcdoc document can be replaced by navigation or popup work at any time;
 * no Frame object is retained between observations. Each attempt asks the live iframe for its
 * contentFrame(), falls back to the current main-frame child whose URL is about:srcdoc, waits for
 * that document's load state and only then evaluates. Failures are retried with a new resolution.
 */
async function resolveLiveStageFrame(page, waitMs = LIVE_FRAME_WAIT_MS) {
  const started = Date.now();
  const deadline = started + Math.max(20, waitMs);
  while (true) {
    const candidates = [];
    let handle = null;
    try {
      handle = await page.$(CLICK_FRAME_SELECTOR);
      if (handle) {
        try { const frame = await handle.contentFrame(); if (frame) candidates.push(frame); } catch { /* iframe may be between navigations */ }
      }
    } catch { /* host page may be closing */ }
    if (handle) { try { await handle.dispose(); } catch { /* already gone */ } }
    try {
      for (const frame of page.frames()) {
        if (candidates.includes(frame)) continue;
        try {
          if (frame === page.mainFrame() || frame.parentFrame() !== page.mainFrame()) continue;
          if (!String(frame.url()).includes('about:srcdoc')) continue;
          candidates.push(frame);
        } catch { /* frame vanished */ }
      }
    } catch { /* page closing */ }
    for (const frame of candidates) {
      try {
        if (frame.isDetached()) continue;
        const budget = Math.max(20, Math.min(220, deadline - Date.now()));
        await frame.waitForLoadState('load', { timeout: budget });
        if (frame.isDetached()) continue;
        const state = await frame.evaluate(() => ({ ready: document.readyState, hasBody: !!document.body && !!document.documentElement }));
        if (!state || !state.hasBody || (state.ready !== 'interactive' && state.ready !== 'complete')) continue;
        let current = null; let check = null;
        try { check = await page.$(CLICK_FRAME_SELECTOR); if (check) current = await check.contentFrame(); } catch { current = null; }
        if (check) { try { await check.dispose(); } catch { /* already gone */ } }
        if (current === frame) return frame;
      } catch { /* navigation raced this candidate; retry from scratch */ }
    }
    if (Date.now() >= deadline) return null;
    await sleep(12);
  }
}
async function evaluateInFreshStageFrame(page, fn, arg, waitMs = LIVE_FRAME_WAIT_MS) {
  let frameResolved = false;
  let attempts = 0;
  const deadline = Date.now() + Math.max(30, waitMs);
  while (true) {
    attempts += 1;
    const frame = await resolveLiveStageFrame(page, Math.max(30, deadline - Date.now()));
    if (frame !== null) {
      frameResolved = true;
      try {
        const value = await frame.evaluate(fn, arg);
        return { ok: true, value, frameResolved: true, attempts };
      } catch { /* execution context replaced under us; resolve afresh */ }
    }
    if (Date.now() >= deadline) return { ok: false, value: null, frameResolved, attempts };
    await sleep(10);
  }
}
async function readStageSnapshotFresh(page, waitMs = LIVE_FRAME_WAIT_MS) {
  const result = await evaluateInFreshStageFrame(page, readStageSnapshotInFrame, { knownSelectors: CLICK_KNOWN_SELECTORS }, waitMs);
  return result.ok ? sanitizeRawStageSnapshot(result.value) : null;
}
/**
 * Runs in the current Playwright frame. Read-only light-DOM inspection. Returns only fixed numeric
 * aggregates, booleans, allowlisted tag/id/class/role tokens and lengths. No text, attribute values,
 * input values or markup cross this boundary. Per-document WeakMap keys let the Node side attribute
 * newly visible elements without comparing text.
 */
function inspectLivePopupInFrame() {
  var doc = window.document;
  var SAFE_TOKEN = /^[A-Za-z0-9_-]{1,64}$/;
  var SAFE_TAG = /^[a-z][a-z0-9_-]{0,63}$/;
  var SAFE_ROLE = /^[a-z][a-z0-9_-]{0,31}$/;
  function token(value, pattern) { return typeof value === 'string' && value.length <= 64 && pattern.test(value) ? value : null; }
  function int(value, max) { var n = Number(value); if (!isFinite(n) || n < 0) return 0; n = Math.floor(n); return n > max ? max : n; }
  function describe(element) {
    var tag = 'unknown';
    try { var rawTag = typeof element.tagName === 'string' ? element.tagName.toLowerCase() : ''; if (SAFE_TAG.test(rawTag)) tag = rawTag; } catch (ignored) {}
    var id = null;
    try { id = token(element.id, SAFE_TOKEN); } catch (ignored) {}
    var classes = []; var omittedClasses = 0;
    try {
      var tokens = element.classList; var total = tokens && typeof tokens.length === 'number' ? tokens.length : 0;
      var scanned = Math.min(total, 48);
      for (var c = 0; c < scanned; c += 1) { var cls = token(tokens[c], SAFE_TOKEN); if (cls !== null && classes.length < 16) classes.push(cls); else omittedClasses += 1; }
      if (total > scanned) omittedClasses += total - scanned;
    } catch (ignored) {}
    var role = null;
    try { var rawRole = element.getAttribute('role'); if (typeof rawRole === 'string') { rawRole = rawRole.trim().toLowerCase(); if (SAFE_ROLE.test(rawRole)) role = rawRole; } } catch (ignored) {}
    return { tag: tag, id: id, classes: classes, omittedClasses: omittedClasses, role: role };
  }
  function visible(element) {
    try {
      if (!element || element.isConnected !== true) return false;
      var rect = element.getBoundingClientRect();
      if (!(rect.width > 0 && rect.height > 0)) return false;
      var style = window.getComputedStyle(element);
      if (!style || style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return false;
      if (typeof element.checkVisibility === 'function' && element.checkVisibility({ checkOpacity: false, checkVisibilityCSS: true }) !== true) return false;
      return true;
    } catch (ignored) { return false; }
  }
  function size(element) {
    try { var rect = element.getBoundingClientRect(); return { width: int(Math.round(rect.width), 1000000000), height: int(Math.round(rect.height), 1000000000) }; } catch (ignored) { return { width: 0, height: 0 }; }
  }
  var SYM = Symbol.for('lin-tavern.card-stage-live-dom-probe.v1');
  var store = window[SYM];
  if (!store || typeof store !== 'object' || !(store.ids instanceof WeakMap) || typeof store.docToken !== 'string') {
    var docToken = '';
    try { var bytes = new Uint32Array(4); window.crypto.getRandomValues(bytes); for (var bi = 0; bi < bytes.length; bi += 1) docToken += bytes[bi].toString(16).padStart(8, '0'); }
    catch (ignored) { docToken = Math.random().toString(16).slice(2) + Math.random().toString(16).slice(2); }
    docToken = /^[0-9a-f]{8,32}$/.test(docToken) ? docToken : '00000000';
    store = { ids: new WeakMap(), next: 1, docToken: docToken };
    try { Object.defineProperty(window, SYM, { value: store, configurable: true, enumerable: false, writable: false }); } catch (ignored) { window[SYM] = store; }
  }
  function nodeKey(element) {
    try {
      var key = store.ids.get(element) || 0;
      if (!key) { key = store.next; store.next = Math.min(1000000000, store.next + 1); store.ids.set(element, key); }
      return store.docToken + ':' + String(key);
    } catch (ignored) { return store.docToken + ':0'; }
  }
  var facadeAll = []; var facadeVisible = []; var facadeCounts = { display: 0, confirm: 0, input: 0, text: 0, unknown: 0 };
  try { facadeAll = Array.prototype.slice.call(doc.querySelectorAll('[data-stage-facade-popup]')); } catch (ignored) {}
  for (var fi = 0; fi < facadeAll.length; fi += 1) {
    if (!visible(facadeAll[fi])) continue;
    facadeVisible.push(facadeAll[fi]);
    var kind = facadeAll[fi].getAttribute('data-stage-facade-popup');
    if (kind === 'display' || kind === 'confirm' || kind === 'input' || kind === 'text') facadeCounts[kind] += 1; else facadeCounts.unknown += 1;
  }
  var displays = facadeVisible.filter(function (node) { return node.getAttribute('data-stage-facade-popup') === 'display'; });
  var dialog = displays.length ? displays[displays.length - 1] : null;
  var allPopups = []; var visiblePopups = 0; var unmanagedVisible = 0;
  try {
    allPopups = Array.prototype.slice.call(doc.querySelectorAll('.popup'));
    for (var pi = 0; pi < allPopups.length; pi += 1) {
      if (!visible(allPopups[pi])) continue;
      visiblePopups += 1;
      if (!allPopups[pi].hasAttribute('data-stage-facade-popup')) unmanagedVisible += 1;
    }
  } catch (ignored) {}
  function outsidePrimary(element) { if (!dialog) return true; try { return !(element === dialog || dialog.contains(element)); } catch (ignored) { return true; } }
  var outsideDialogLike = 0; var insideDialogLike = 0; var dialogSeen = new Set();
  try {
    var dialogLike = doc.querySelectorAll('dialog[open], [role="dialog"], [aria-modal="true"]');
    for (var di = 0; di < dialogLike.length && di < 2000; di += 1) {
      var node = dialogLike[di];
      if (dialogSeen.has(node) || node === dialog || !visible(node)) continue;
      dialogSeen.add(node);
      if (outsidePrimary(node)) outsideDialogLike += 1; else insideDialogLike += 1;
    }
  } catch (ignored) {}
  var popup = {
    primaryDisplayVisible: dialog !== null, visibleFacadeTotal: facadeVisible.length, visibleFacadeCounts: facadeCounts,
    allPopupCount: allPopups.length, visiblePopupCount: visiblePopups, unmanagedVisiblePopups: unmanagedVisible,
    visibleDialogLikeOutsidePrimary: outsideDialogLike, visibleDialogLikeInsideRoot: insideDialogLike
  };
  var content = null; var root = null; var scopeId = null; var rootId = null;
  if (dialog) {
    try { content = dialog.querySelector('.popup-content'); } catch (ignored) {}
    try { root = content ? content.querySelector(':scope > .lts-card-root') : null; } catch (ignored) { root = null; }
    if (!root) { try { root = dialog.querySelector('.lts-card-root'); } catch (ignored) { root = null; } }
    try { scopeId = content && typeof content.id === 'string' && /^itavern-stage-popup-content-[0-9]{1,10}$/.test(content.id) ? content.id : null; } catch (ignored) {}
    try { rootId = root ? token(root.getAttribute('data-stage-popup-root'), SAFE_TOKEN) : null; } catch (ignored) {}
  }
  var controls = { total: 0, input: 0, textarea: 0, select: 0, visible: 0, disabled: 0, valueLengthTotal: 0, nonEmpty: 0, valueLengths: [], valueLengthsOmitted: 0, checkboxTotal: 0, checkboxChecked: 0, checkboxStates: [], checkboxStatesOmitted: 0, radioTotal: 0, radioChecked: 0, items: [], itemsOmitted: 0 };
  var tabs = { total: 0, visible: 0, unscanned: 0, items: [] };
  var visibleNodes = [];
  var rootInfo = { present: false, scopeId: scopeId, rootId: rootId, descendants: 0, renderedDescendants: 0, textLength: 0, rectWidth: 0, rectHeight: 0, childElementCount: 0, controls: controls };
  if (root) {
    var rootSize = size(root);
    rootInfo.present = true;
    try { rootInfo.descendants = int(root.getElementsByTagName('*').length, 1000000000); } catch (ignored) {}
    try { rootInfo.childElementCount = int(root.childElementCount, 1000000000); } catch (ignored) {}
    try { var rootText = root.textContent; if (typeof rootText === 'string') rootInfo.textLength = int(rootText.length, 1000000000); } catch (ignored) {}
    rootInfo.rectWidth = rootSize.width; rootInfo.rectHeight = rootSize.height;
    var rootNodes = [];
    try { rootNodes = [root].concat(Array.prototype.slice.call(root.getElementsByTagName('*'))); } catch (ignored) { rootNodes = [root]; }
    for (var ri = 0; ri < rootNodes.length && visibleNodes.length < 6000; ri += 1) {
      var rootNode = rootNodes[ri];
      if (!visible(rootNode)) continue;
      if (ri > 0) rootInfo.renderedDescendants += 1;
      var info = describe(rootNode);
      visibleNodes.push({ key: nodeKey(rootNode), tag: info.tag, id: info.id, classes: info.classes, omittedClasses: info.omittedClasses, role: info.role });
    }
    try {
      var controlNodes = root.querySelectorAll('input,textarea,select');
      controls.total = int(controlNodes.length, 1000000000);
      var controlScan = Math.min(controlNodes.length, 64);
      for (var ci = 0; ci < controlScan; ci += 1) {
        var control = controlNodes[ci];
        var controlInfo = describe(control);
        var type = null;
        try { if (controlInfo.tag === 'input') { var rawType = String(control.type || 'text').toLowerCase(); type = token(rawType, /^[a-z][a-z0-9_-]{0,31}$/); } } catch (ignored) {}
        if (controlInfo.tag === 'input') controls.input += 1; else if (controlInfo.tag === 'textarea') controls.textarea += 1; else if (controlInfo.tag === 'select') controls.select += 1;
        var valueLength = 0;
        try { if (typeof control.value === 'string') valueLength = Math.min(control.value.length, 1000000000); } catch (ignored) {}
        var checked = false; try { checked = control.checked === true; } catch (ignored) {}
        var disabled = false; try { disabled = control.disabled === true || control.getAttribute('aria-disabled') === 'true'; } catch (ignored) {}
        var controlVisible = visible(control);
        if (controlVisible) controls.visible += 1;
        if (disabled) controls.disabled += 1;
        controls.valueLengthTotal = Math.min(1000000000, controls.valueLengthTotal + valueLength);
        if (valueLength > 0) controls.nonEmpty += 1;
        if (controls.valueLengths.length < 32) controls.valueLengths.push(valueLength); else controls.valueLengthsOmitted += 1;
        if (type === 'checkbox') {
          controls.checkboxTotal += 1; if (checked) controls.checkboxChecked += 1;
          if (controls.checkboxStates.length < 32) controls.checkboxStates.push(checked); else controls.checkboxStatesOmitted += 1;
        } else if (type === 'radio') {
          controls.radioTotal += 1; if (checked) controls.radioChecked += 1;
        }
        if (controls.items.length < 32) controls.items.push({ tag: controlInfo.tag, id: controlInfo.id, classes: controlInfo.classes, type: type, visible: controlVisible, valueLength: valueLength, checked: checked, disabled: disabled });
        else controls.itemsOmitted += 1;
      }
      if (controlNodes.length > controlScan) controls.itemsOmitted += controlNodes.length - controlScan;
    } catch (ignored) {}
  }
  if (dialog) {
    try {
      var rawTabs = dialog.querySelectorAll('.acu-tab-button');
      tabs.total = int(rawTabs.length, 1000000000);
      var tabScan = Math.min(rawTabs.length, 64);
      for (var ti = 0; ti < tabScan; ti += 1) {
        var tab = rawTabs[ti];
        if (!visible(tab)) continue;
        var tabInfo = describe(tab); var tabSize = size(tab);
        var activeClass = false; var selectedClass = false;
        try { activeClass = tab.classList.contains('active'); selectedClass = tab.classList.contains('selected'); } catch (ignored) {}
        var ariaSelected = null;
        try { var rawAria = tab.getAttribute('aria-selected'); if (rawAria === 'true') ariaSelected = true; else if (rawAria === 'false') ariaSelected = false; } catch (ignored) {}
        var ariaCurrent = null;
        try { var rawCurrent = tab.getAttribute('aria-current'); if (typeof rawCurrent === 'string') { rawCurrent = rawCurrent.trim().toLowerCase(); if (SAFE_ROLE.test(rawCurrent)) ariaCurrent = rawCurrent; } } catch (ignored) {}
        var tabDisabled = false;
        try { tabDisabled = tab.disabled === true || tab.getAttribute('aria-disabled') === 'true'; } catch (ignored) {}
        tabs.items.push({ rawIndex: ti, visible: true, tag: tabInfo.tag, id: tabInfo.id, classes: tabInfo.classes, omittedClasses: tabInfo.omittedClasses, role: tabInfo.role, activeClass: activeClass, selectedClass: selectedClass, ariaSelected: ariaSelected, ariaCurrent: ariaCurrent, disabled: tabDisabled, rectWidth: tabSize.width, rectHeight: tabSize.height });
      }
      tabs.visible = tabs.items.length;
      if (rawTabs.length > tabScan) tabs.unscanned = rawTabs.length - tabScan;
    } catch (ignored) {}
  }
  var docNodes = doc.getElementsByTagName('*');
  var docScanned = Math.min(docNodes.length, 8000); var docRendered = 0;
  for (var qi = 0; qi < docScanned; qi += 1) { try { if (visible(docNodes[qi])) docRendered += 1; } catch (ignored) {} }
  return {
    observed: true, readyState: doc.readyState === 'complete' ? 'complete' : doc.readyState === 'interactive' ? 'interactive' : 'loading',
    docToken: store.docToken, document: { elements: int(docNodes.length, 1000000000), rendered: docRendered, scanned: docScanned, truncated: docNodes.length > docScanned },
    popup: popup, root: rootInfo, tabs: tabs, visibleNodes: visibleNodes
  };
}
function sanitizeLivePopupRaw(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.observed !== true) return null;
  const int = (value) => telemetryCount(value);
  const bool = (value) => value === true;
  const docToken = typeof raw.docToken === 'string' && /^[0-9a-f]{8,32}$/.test(raw.docToken) ? raw.docToken : null;
  if (docToken === null) return null;
  const d = raw.document && typeof raw.document === 'object' ? raw.document : {};
  const p = raw.popup && typeof raw.popup === 'object' ? raw.popup : {};
  const counts = p.visibleFacadeCounts && typeof p.visibleFacadeCounts === 'object' ? p.visibleFacadeCounts : {};
  const popup = {
    primaryDisplayVisible: bool(p.primaryDisplayVisible), visibleFacadeTotal: int(p.visibleFacadeTotal) ?? 0,
    visibleFacadeCounts: { display: int(counts.display) ?? 0, confirm: int(counts.confirm) ?? 0, input: int(counts.input) ?? 0, text: int(counts.text) ?? 0, unknown: int(counts.unknown) ?? 0 },
    allPopupCount: int(p.allPopupCount) ?? 0, visiblePopupCount: int(p.visiblePopupCount) ?? 0, unmanagedVisiblePopups: int(p.unmanagedVisiblePopups) ?? 0,
    visibleDialogLikeOutsidePrimary: int(p.visibleDialogLikeOutsidePrimary) ?? 0, visibleDialogLikeInsideRoot: int(p.visibleDialogLikeInsideRoot) ?? 0,
  };
  const r = raw.root && typeof raw.root === 'object' ? raw.root : {};
  const rc = r.controls && typeof r.controls === 'object' ? r.controls : {};
  const numbers = (value, limit) => (Array.isArray(value) ? value : []).slice(0, limit).map((item) => int(item)).filter((item) => item !== null);
  const flags = (value, limit) => (Array.isArray(value) ? value : []).slice(0, limit).map((item) => item === true);
  const controls = {
    total: int(rc.total) ?? 0, input: int(rc.input) ?? 0, textarea: int(rc.textarea) ?? 0, select: int(rc.select) ?? 0, visible: int(rc.visible) ?? 0, disabled: int(rc.disabled) ?? 0,
    valueLengthTotal: int(rc.valueLengthTotal) ?? 0, nonEmpty: int(rc.nonEmpty) ?? 0, valueLengths: numbers(rc.valueLengths, 32), valueLengthsOmitted: int(rc.valueLengthsOmitted) ?? 0,
    checkboxTotal: int(rc.checkboxTotal) ?? 0, checkboxChecked: int(rc.checkboxChecked) ?? 0, checkboxStates: flags(rc.checkboxStates, 32), checkboxStatesOmitted: int(rc.checkboxStatesOmitted) ?? 0,
    radioTotal: int(rc.radioTotal) ?? 0, radioChecked: int(rc.radioChecked) ?? 0, items: [], itemsOmitted: int(rc.itemsOmitted) ?? 0,
  };
  for (const item of (Array.isArray(rc.items) ? rc.items : []).slice(0, 32)) {
    if (!item || typeof item !== 'object') continue;
    const ref = sanitizeStructureNodeRef({ tag: item.tag, id: item.id, classes: item.classes, omittedClasses: item.omittedClasses }, false);
    if (ref === null) continue;
    controls.items.push({ tag: ref.tag, id: ref.id, classes: ref.classes, omittedClasses: ref.omittedClasses, type: typeof item.type === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(item.type) ? item.type : null, visible: bool(item.visible), valueLength: int(item.valueLength) ?? 0, checked: bool(item.checked), disabled: bool(item.disabled) });
  }
  const root = {
    present: bool(r.present), scopeId: typeof r.scopeId === 'string' && /^itavern-stage-popup-content-[0-9]{1,10}$/.test(r.scopeId) ? r.scopeId : null,
    rootId: typeof r.rootId === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(r.rootId) ? r.rootId : null,
    descendants: int(r.descendants) ?? 0, renderedDescendants: int(r.renderedDescendants) ?? 0, textLength: int(r.textLength) ?? 0, rectWidth: int(r.rectWidth) ?? 0, rectHeight: int(r.rectHeight) ?? 0, childElementCount: int(r.childElementCount) ?? 0,
    controls,
  };
  const t = raw.tabs && typeof raw.tabs === 'object' ? raw.tabs : {};
  const tabs = { total: int(t.total) ?? 0, visible: 0, unscanned: int(t.unscanned) ?? 0, items: [] };
  for (const item of (Array.isArray(t.items) ? t.items : []).slice(0, 64)) {
    if (!item || typeof item !== 'object' || item.visible !== true) continue;
    const ref = sanitizeStructureNodeRef({ tag: item.tag, id: item.id, classes: item.classes, omittedClasses: item.omittedClasses }, false);
    const rawIndex = int(item.rawIndex);
    if (ref === null || rawIndex === null || rawIndex > 100000) continue;
    tabs.items.push({
      rawIndex, visible: true, tag: ref.tag, id: ref.id, classes: ref.classes, omittedClasses: ref.omittedClasses,
      role: typeof item.role === 'string' && CLICK_ROLE_RE.test(item.role) ? item.role : null,
      activeClass: bool(item.activeClass), selectedClass: bool(item.selectedClass), ariaSelected: typeof item.ariaSelected === 'boolean' ? item.ariaSelected : null,
      ariaCurrent: typeof item.ariaCurrent === 'string' && CLICK_ROLE_RE.test(item.ariaCurrent) ? item.ariaCurrent : null,
      disabled: bool(item.disabled), rectWidth: int(item.rectWidth) ?? 0, rectHeight: int(item.rectHeight) ?? 0,
    });
  }
  tabs.visible = tabs.items.length;
  const visibleNodes = [];
  for (const item of (Array.isArray(raw.visibleNodes) ? raw.visibleNodes : []).slice(0, LIVE_VISIBLE_NODE_LIMIT + 1)) {
    if (visibleNodes.length >= LIVE_VISIBLE_NODE_LIMIT) break;
    if (!item || typeof item !== 'object' || typeof item.key !== 'string' || !/^[0-9a-f]{8,32}:[0-9]{1,10}$/.test(item.key)) continue;
    const ref = sanitizeStructureNodeRef({ tag: item.tag, id: item.id, classes: item.classes, omittedClasses: item.omittedClasses }, false);
    if (ref === null) continue;
    visibleNodes.push({ key: item.key, tag: ref.tag, id: ref.id, classes: ref.classes, omittedClasses: ref.omittedClasses, role: typeof item.role === 'string' && CLICK_ROLE_RE.test(item.role) ? item.role : null });
  }
  return { observed: true, readyState: raw.readyState === 'complete' ? 'complete' : raw.readyState === 'interactive' ? 'interactive' : 'loading', docToken, document: { elements: int(d.elements) ?? 0, rendered: int(d.rendered) ?? 0, scanned: int(d.scanned) ?? 0, truncated: bool(d.truncated) }, popup, root, tabs, visibleNodes };
}
function tabIsActive(tab) {
  if (!tab) return false;
  if (tab.activeClass === true || tab.selectedClass === true || tab.ariaSelected === true) return true;
  return tab.ariaCurrent !== null && tab.ariaCurrent !== 'false';
}
function liveTabStates(sanitized) {
  const items = sanitized.tabs.items;
  const activeOrdinals = [];
  for (let i = 0; i < items.length; i += 1) if (tabIsActive(items[i])) activeOrdinals.push(i + 1);
  const selectedOrdinals = [];
  for (let i = 0; i < items.length; i += 1) if (items[i].ariaSelected === true) selectedOrdinals.push(i + 1);
  return { activeOrdinals, selectedOrdinals, activeClassOrdinals: items.map((tab, i) => tab.activeClass ? i + 1 : 0).filter(Boolean) };
}
function liveTabCounts(sanitized) {
  const states = liveTabStates(sanitized);
  return { totalInDialog: sanitized.tabs.total, visibleAcuTabs: sanitized.tabs.visible, activeClassVisible: states.activeClassOrdinals.length, activeOrSelectedVisible: states.activeOrdinals.length, activeOrdinals: states.activeOrdinals, selectedOrdinals: states.selectedOrdinals };
}
function liveTabDescriptor(tab) {
  if (!tab) return null;
  return { rawIndex: tab.rawIndex, ordinal: null, visible: true, tag: tab.tag, id: tab.id, classes: tab.classes, omittedClasses: tab.omittedClasses, role: tab.role, activeClass: tab.activeClass, selectedClass: tab.selectedClass, ariaSelected: tab.ariaSelected, ariaCurrent: tab.ariaCurrent, disabled: tab.disabled, rectWidth: tab.rectWidth, rectHeight: tab.rectHeight, isAcuTab: true };
}
function pickLiveActiveTab(raw) {
  for (let i = 0; i < raw.tabs.items.length; i += 1) if (raw.tabs.items[i].activeClass === true) return { tab: raw.tabs.items[i], ordinal: i + 1, strategy: 'first-visible-active-acu-tab-button' };
  for (let i = 0; i < raw.tabs.items.length; i += 1) if (tabIsActive(raw.tabs.items[i])) return { tab: raw.tabs.items[i], ordinal: i + 1, strategy: 'first-visible-selected-acu-tab-button' };
  return null;
}
function pickLiveInactiveSecond(raw) {
  const firstTwo = raw.tabs.items.slice(0, 2);
  for (let i = 0; i < firstTwo.length; i += 1) if (!tabIsActive(firstTwo[i]) && firstTwo[i].disabled !== true) return { tab: firstTwo[i], ordinal: i + 1, strategy: 'first-two-visible-acu-tabs-first-inactive' };
  return null;
}
function pickLiveInactiveNext(raw, clickedRawIndexes, afterRawIndex) {
  for (let i = 0; i < raw.tabs.items.length; i += 1) {
    const tab = raw.tabs.items[i];
    if (tab.rawIndex <= afterRawIndex || clickedRawIndexes.includes(tab.rawIndex)) continue;
    if (tabIsActive(tab) || tab.disabled === true) continue;
    return { tab, ordinal: i + 1, strategy: 'next-unclicked-inactive-acu-tab-after-last-click' };
  }
  return null;
}
function liveTabSelector(raw) {
  if (raw.root.scopeId !== null) return '#' + raw.root.scopeId + ' .acu-tab-button';
  return '.popup[data-stage-facade-popup="display"] .acu-tab-button';
}
function makeLiveBaseline(raw) {
  return { keys: new Set(raw.visibleNodes.map((node) => node.key)), docToken: raw.docToken, root: raw.root, popup: raw.popup, scopeId: raw.root.scopeId, capturedAt: Date.now() };
}
function summarizeAddedVisibleLive(baseline, raw) {
  if (baseline === null) return null;
  const added = raw.visibleNodes.filter((node) => !baseline.keys.has(node.key));
  const groups = new Map();
  for (const node of added) {
    const signature = node.tag + '|' + (node.id ?? '') + '|' + node.classes.join('.') + '|' + (node.role ?? '');
    const prior = groups.get(signature);
    if (prior) prior.count += 1;
    else groups.set(signature, { tag: node.tag, id: node.id, classes: node.classes, omittedClasses: node.omittedClasses, role: node.role, count: 1 });
  }
  const kinds = [...groups.values()].sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
  return { total: added.length, kinds: kinds.slice(0, LIVE_KIND_LIMIT), omittedKinds: Math.max(0, kinds.length - LIVE_KIND_LIMIT) };
}
function summarizeLivePopupNesting(raw, baseline, addedVisible) {
  const reasons = [];
  const p = raw.popup; const before = baseline?.popup ?? null;
  if (p.visibleFacadeCounts.confirm > 0) reasons.push('visible-facade-confirm-popup');
  if (p.visibleFacadeCounts.input > 0) reasons.push('visible-facade-input-popup');
  if (p.visibleFacadeCounts.text > 0) reasons.push('visible-facade-text-popup');
  if (p.visibleFacadeCounts.unknown > 0) reasons.push('visible-unknown-facade-popup');
  if (p.unmanagedVisiblePopups > (before?.unmanagedVisiblePopups ?? 0)) reasons.push('new-unmanaged-visible-popup');
  if (p.visibleDialogLikeOutsidePrimary > (before?.visibleDialogLikeOutsidePrimary ?? 0)) reasons.push('new-visible-dialog-outside-primary-display');
  if (p.visibleDialogLikeInsideRoot > (before?.visibleDialogLikeInsideRoot ?? 0)) reasons.push('new-visible-dialog-like-element-inside-root');
  const suspectClass = /(?:^|[-_])(?:modal|popup|dialog|overlay|drawer|toast)(?:[-_]|$)/i;
  const addedSuspect = (addedVisible?.kinds ?? []).filter((kind) => kind.classes.some((token) => suspectClass.test(token)) || kind.tag === 'dialog' || kind.role === 'dialog' || kind.role === 'alertdialog');
  if (addedSuspect.length > 0) reasons.push('new-visible-popup-like-class-or-dialog-role');
  return { suspected: reasons.length > 0, reasons, addedSuspectKinds: addedSuspect.slice(0, 8) };
}
function summarizeLiveRootPublic(root) {
  return { present: root.present, scopeId: root.scopeId, rootId: root.rootId, elements: root.descendants, rendered: root.renderedDescendants, textLength: root.textLength, rectWidth: root.rectWidth, rectHeight: root.rectHeight, childElementCount: root.childElementCount, controlsTotal: root.controls.total, checkboxTotal: root.controls.checkboxTotal, checkboxChecked: root.controls.checkboxChecked };
}
function summarizeLiveSample(raw, baseline, meta) {
  const root = raw.root; const before = baseline?.root ?? null;
  const states = liveTabStates(raw);
  const addedVisible = summarizeAddedVisibleLive(baseline, raw);
  const nesting = summarizeLivePopupNesting(raw, baseline, addedVisible);
  const rootDelta = before === null ? null : { elementsDelta: root.descendants - before.descendants, renderedDelta: root.renderedDescendants - before.renderedDescendants, textLengthDelta: root.textLength - before.textLength, rectWidthDelta: root.rectWidth - before.rectWidth, rectHeightDelta: root.rectHeight - before.rectHeight };
  const rootGrew = rootDelta !== null && (rootDelta.elementsDelta > 0 || rootDelta.renderedDelta > 0 || rootDelta.textLengthDelta > 0);
  return {
    requestedOffsetMs: meta.requestedOffsetMs, actualOffsetMs: meta.actualOffsetMs, domObserved: true, frameResolved: true, attempts: meta.attempts ?? 1,
    documentChangedSinceBaseline: baseline === null ? null : raw.docToken !== baseline.docToken, readyState: raw.readyState,
    document: raw.document,
    popup: raw.popup,
    dialogVisible: raw.popup.primaryDisplayVisible,
    scopeId: root.scopeId,
    root: { present: root.present, elements: root.descendants, rendered: root.renderedDescendants, textLength: root.textLength, rectWidth: root.rectWidth, rectHeight: root.rectHeight, childElementCount: root.childElementCount },
    rootDelta, rootGrew,
    controls: root.controls,
    tabs: { totalInDialog: raw.tabs.total, visible: raw.tabs.visible, unscanned: raw.tabs.unscanned, activeClassOrdinal: states.activeClassOrdinals.length ? states.activeClassOrdinals[0] : null, activeClassOrdinals: states.activeClassOrdinals, activeOrSelectedOrdinal: states.activeOrdinals.length ? states.activeOrdinals[0] : null, activeOrSelectedOrdinals: states.activeOrdinals, selectedOrdinal: states.selectedOrdinals.length ? states.selectedOrdinals[0] : null, states: raw.tabs.items.map((tab) => ({ ordinal: raw.tabs.items.indexOf(tab) + 1, rawIndex: tab.rawIndex, id: tab.id, classes: tab.classes, activeClass: tab.activeClass, selectedClass: tab.selectedClass, ariaSelected: tab.ariaSelected, ariaCurrent: tab.ariaCurrent, disabled: tab.disabled, rectWidth: tab.rectWidth, rectHeight: tab.rectHeight })) },
    addedVisible: addedVisible === null ? null : { total: addedVisible.total, kinds: addedVisible.kinds, omittedKinds: addedVisible.omittedKinds },
    nestedPopupSuspected: nesting.suspected, nestedReasons: nesting.reasons, addedSuspectKinds: nesting.addedSuspectKinds,
  };
}
async function inspectLivePopupFresh(page, waitMs = LIVE_FRAME_WAIT_MS) {
  const started = Date.now();
  let frameResolved = false; let attempts = 0;
  while (true) {
    attempts += 1;
    const evaluated = await evaluateInFreshStageFrame(page, inspectLivePopupInFrame, undefined, Math.max(30, waitMs - (Date.now() - started)));
    if (evaluated.frameResolved) frameResolved = true;
    if (evaluated.ok) {
      const safe = sanitizeLivePopupRaw(evaluated.value);
      if (safe !== null) return { ok: true, raw: safe, frameResolved: true, attempts, elapsedMs: Date.now() - started };
    }
    if (Date.now() - started >= waitMs) return { ok: false, raw: null, frameResolved, attempts, elapsedMs: Date.now() - started };
    await sleep(10);
  }
}
async function readLiveFacadeSummary(page) {
  try {
    const value = await page.evaluate((key) => { const state = window[key]; return state && typeof state === 'object' ? state.liveSummary : null; }, HOST_STATE);
    if (!value || typeof value !== 'object') return null;
    const count = (v) => telemetryCount(v);
    return { sequence: count(value.sequence), windowErrors: count(value.windowErrors), unhandledRejections: count(value.unhandledRejections), apiTotal: count(value.apiTotal), apiRejected: count(value.apiRejected), apiThrew: count(value.apiThrew) };
  } catch { return null; }
}
async function readHostTelemetryCount(page) {
  try { const value = await page.evaluate((key) => { const state = window[key]; return state && typeof state === 'object' && typeof state.telemetryCount === 'number' ? state.telemetryCount : null; }, HOST_STATE); return telemetryCount(value); } catch { return null; }
}
async function readObservedTelemetryCursor(page) {
  try {
    return await page.evaluate((key) => {
      const state = window[key];
      if (!state || typeof state !== 'object') return null;
      const receipt = state.lastTelemetryReceipt;
      return {
        count: typeof state.telemetryCount === 'number' ? state.telemetryCount : null,
        receiptSequence: receipt && typeof receipt.sequence === 'number' ? receipt.sequence : null,
        receivedAtEpochMs: receipt && typeof receipt.receivedAt === 'number' ? receipt.receivedAt : null,
        phase: typeof state.phase === 'string' ? state.phase : null,
      };
    }, HOST_STATE);
  } catch { return null; }
}
/** Parent-side read-only request: fixed type + random nonce from the mount; no payload, callback or card data. */
async function requestObservedTelemetry(page) {
  const requestedAtEpochMs = Date.now();
  const before = await page.evaluate(({ key, selector, requestType }) => {
    const state = window[key];
    if (!state || typeof state !== 'object' || typeof state.nonce !== 'string') return null;
    const iframe = document.querySelector(selector);
    if (!iframe || !iframe.contentWindow) return null;
    const receipt = state.lastTelemetryReceipt;
    const count = typeof state.telemetryCount === 'number' ? state.telemetryCount : null;
    iframe.contentWindow.postMessage({ type: requestType, nonce: state.nonce }, '*');
    return { count: count, receiptSequence: receipt && typeof receipt.sequence === 'number' ? receipt.sequence : null };
  }, { key: HOST_STATE, selector: CLICK_FRAME_SELECTOR, requestType: CARD_STAGE_FACADE_TELEMETRY_REQUEST_TYPE }).catch(() => null);
  if (before === null || typeof before.count !== 'number') return { dispatched: false, requestedAtEpochMs, countBefore: null, countAfter: null, responseObserved: false, sequence: null, receivedAtEpochMs: null };
  const deadline = Date.now() + ONDEMAND_TELEMETRY_RESPONSE_TIMEOUT_MS;
  let latest = null;
  while (Date.now() < deadline) {
    await sleep(10);
    latest = await readObservedTelemetryCursor(page);
    if (latest !== null && typeof latest.count === 'number' && latest.count > before.count) {
      await sleep(35);
      latest = await readObservedTelemetryCursor(page);
      if (latest !== null && typeof latest.count === 'number' && latest.count > before.count) break;
    }
  }
  const observed = latest !== null && typeof latest.count === 'number' && latest.count > before.count;
  return {
    dispatched: true, requestedAtEpochMs, countBefore: before.count, countAfter: observed ? latest.count : before.count,
    responseObserved: observed, messagesAdded: observed ? latest.count - before.count : 0,
    sequence: observed && typeof latest.receiptSequence === 'number' && latest.receiptSequence !== before.receiptSequence ? latest.receiptSequence : null,
    receivedAtEpochMs: observed && typeof latest.receivedAtEpochMs === 'number' ? latest.receivedAtEpochMs : null,
  };
}
async function requestObservedTelemetryAfterDelay(page, clickedAtEpochMs, delayMs) {
  const remaining = clickedAtEpochMs + delayMs - Date.now();
  if (remaining > 0) await sleep(remaining);
  return requestObservedTelemetry(page);
}
async function collectLiveSamples(page, clickedAtEpochMs, baseline) {
  const samples = [];
  for (const offset of LIVE_SAMPLE_OFFSETS_MS) {
    const remaining = clickedAtEpochMs + offset - Date.now();
    if (remaining > 0) await sleep(remaining);
    const captured = await inspectLivePopupFresh(page, LIVE_FRAME_WAIT_MS);
    const actualOffsetMs = Date.now() - clickedAtEpochMs;
    if (!captured.ok) {
      samples.push({ requestedOffsetMs: offset, actualOffsetMs, domObserved: false, frameResolved: captured.frameResolved, attempts: captured.attempts });
      continue;
    }
    samples.push(summarizeLiveSample(captured.raw, baseline, { requestedOffsetMs: offset, actualOffsetMs, attempts: captured.attempts }));
  }
  return samples;
}
function finalizeLiveTrialEvidence(evidence, baseline) {
  const observed = evidence.samples.filter((sample) => sample.domObserved === true);
  const last = evidence.samples.at(-1);
  const lastObserved = observed.at(-1) ?? null;
  evidence.samplesObserved = observed.length; evidence.samplesRequested = LIVE_SAMPLE_OFFSETS_MS.length;
  evidence.dialogStillOpen = last !== undefined && last.domObserved === true ? last.dialogVisible === true : (lastObserved !== null ? lastObserved.dialogVisible === true : null);
  evidence.dialogClosedObserved = evidence.samples.some((sample) => sample.domObserved === true && sample.dialogVisible !== true);
  evidence.dialogVisibleInEveryObservedSample = observed.length > 0 && observed.every((sample) => sample.dialogVisible === true);
  evidence.nestedPopupSuspected = evidence.samples.some((sample) => sample.domObserved === true && sample.nestedPopupSuspected === true);
  evidence.nestedReasons = [...new Set(evidence.samples.flatMap((sample) => sample.nestedReasons ?? []))];
  evidence.documentChangedDuringSamples = evidence.samples.some((sample) => sample.documentChangedSinceBaseline === true);
  evidence.rootGrew = evidence.samples.some((sample) => sample.rootGrew === true);
  evidence.rootDeltaAtEnd = lastObserved?.rootDelta ?? null;
  evidence.rootAtEnd = lastObserved?.root ?? null;
  evidence.rootBefore = baseline ? summarizeLiveRootPublic(baseline.root) : null;
  const addedKinds = new Map();
  for (const sample of observed) for (const kind of sample.addedVisible?.kinds ?? []) {
    const key = kind.tag + '|' + (kind.id ?? '') + '|' + kind.classes.join('.') + '|' + (kind.role ?? '');
    const prior = addedKinds.get(key);
    if (prior) prior.count = Math.max(prior.count, kind.count);
    else addedKinds.set(key, { ...kind });
  }
  evidence.addedVisibleKinds = [...addedKinds.values()].slice(0, LIVE_KIND_LIMIT);
  evidence.addedVisibleKindCount = addedKinds.size;
  evidence.addedVisiblePeak = observed.reduce((max, sample) => Math.max(max, sample.addedVisible?.total ?? 0), 0);
  evidence.handlerObservedDomChange = evidence.rootGrew || evidence.addedVisiblePeak > 0 || evidence.samples.some((sample) => sample.documentChangedSinceBaseline === true);
  evidence.observedAfterClickMs = lastObserved?.actualOffsetMs ?? (evidence.samples.at(-1)?.actualOffsetMs ?? null);
}
async function runExtraLiveInactiveTab(page, label, clickedRawIndexes, afterRawIndex) {
  const evidence = {
    enabled: true, label, attempted: false, succeeded: false, trustedPointer: false, reason: null,
    method: 'fresh-frame Playwright locator.click on a visible inactive .acu-tab-button inside the facade display dialog light DOM',
    policy: 'visible facade DISPLAY dialog only; never auto-confirm or click any nested popup/dialog; at most one inactive .acu-tab-button per extra click; no retries; safe tokens/counts/lengths/booleans only',
    selection: null, tabCountsBefore: null, selectedTabOrdinal: null, selectedRawIndex: null, target: null,
    telemetryMessagesBeforeClick: null, telemetryBaseline: null, telemetryBeforeErrorSummary: null,
    onDemandTelemetry: { enabled: true, requestType: CARD_STAGE_FACADE_TELEMETRY_REQUEST_TYPE, delayAfterClickMs: ONDEMAND_TELEMETRY_DELAY_MS, baselineRequest: null, postClickRequest: null },
    preClickRoot: null, preClickTabs: null, samples: [], sampleOffsetsMs: LIVE_SAMPLE_OFFSETS_MS, observeMs: LIVE_SAMPLE_OFFSETS_MS.at(-1),
    dialogStillOpen: null, dialogClosedObserved: null, nestedPopupSuspected: null, rootGrew: false, consistentSuccess: false, targetBecameActive: null,
    rootBefore: null, rootAtEnd: null, rootDeltaAtEnd: null, addedVisibleKinds: [], addedVisibleKindCount: 0, addedVisiblePeak: 0,
  };
  let before = null; let picked = null;
  const deadline = Date.now() + 550;
  while (true) {
    const captured = await inspectLivePopupFresh(page, Math.max(100, deadline - Date.now()));
    if (captured.ok) {
      before = captured.raw;
      if (!before.popup.primaryDisplayVisible) { evidence.reason = 'display-dialog-not-open-before-extra-tab-click'; break; }
      const preNesting = summarizeLivePopupNesting(before, { popup: before.popup }, null);
      if (preNesting.suspected) {
        evidence.reason = 'nested-popup-or-dialog-or-other-popup-visible-no-click';
        evidence.preClickNesting = preNesting.reasons;
        break;
      }
      picked = label === 'third' ? pickLiveInactiveNext(before, clickedRawIndexes, afterRawIndex) : pickLiveInactiveSecond(before);
      if (picked !== null) break;
      evidence.reason = label === 'third' ? 'no-next-unclicked-inactive-acu-tab' : 'no-inactive-tab-among-first-two-visible-acu-tabs';
    }
    if (Date.now() >= deadline) { if (evidence.reason === null) evidence.reason = before === null ? 'live-popup-not-inspectable-before-extra-tab-click' : evidence.reason || 'extra-tab-target-not-ready'; break; }
    await sleep(20);
  }
  if (before !== null) { evidence.tabCountsBefore = liveTabCounts(before); evidence.preClickRoot = summarizeLiveRootPublic(before.root); evidence.preClickNestedReasons = []; }
  if (evidence.reason !== null || before === null || picked === null) return { evidence, clickedAtEpochMs: null };
  const baseline = makeLiveBaseline(before);
  const target = { ...liveTabDescriptor(picked.tab), ordinal: picked.ordinal };
  evidence.selection = picked.strategy; evidence.selectionAtClick = picked.strategy; evidence.selectedTabOrdinal = picked.ordinal; evidence.selectedRawIndex = picked.tab.rawIndex;
  evidence.target = target;
  evidence.clickGeometry = { rectWidth: picked.tab.rectWidth, rectHeight: picked.tab.rectHeight, ordinal: picked.ordinal, rawIndex: picked.tab.rawIndex };
  evidence.telemetryMessagesBeforeClick = await readHostTelemetryCount(page);
  evidence.telemetryBaseline = { targetMessages: 0, observedMessages: evidence.telemetryMessagesBeforeClick, waitedMs: 0, policy: 'dispatched immediately after fresh inspection so the fixed facade telemetry schedule can still observe post-click helper calls when its final snapshot is pending' };
  evidence.telemetryBeforeErrorSummary = await readLiveFacadeSummary(page);
  evidence.onDemandTelemetry.baselineRequest = await requestObservedTelemetry(page);
  evidence.preClickTabs = { activeClassOrdinal: liveTabStates(before).activeClassOrdinals[0] ?? null, activeOrSelectedOrdinal: liveTabStates(before).activeOrdinals[0] ?? null, states: before.tabs.items.map((tab, i) => ({ ordinal: i + 1, rawIndex: tab.rawIndex, classes: tab.classes, activeClass: tab.activeClass, selectedClass: tab.selectedClass, ariaSelected: tab.ariaSelected, disabled: tab.disabled, rectWidth: tab.rectWidth, rectHeight: tab.rectHeight })) };
  evidence.attempted = true; evidence.trustedPointer = true;
  const started = Date.now();
  let clickedAtEpochMs = null;
  try {
    const selector = liveTabSelector(before);
    await page.frameLocator(CLICK_FRAME_SELECTOR).locator(selector).nth(picked.tab.rawIndex).click({ timeout: LIVE_TAB_CLICK_TIMEOUT_MS });
    clickedAtEpochMs = Date.now();
    evidence.succeeded = true;
    evidence.click = { dispatched: true, durationMs: clickedAtEpochMs - started, trustedPointer: true, method: 'Playwright frameLocator.locator(.acu-tab-button).nth(rawIndex).click', locatorSelectorKind: before.root.scopeId !== null ? 'scoped-content-id' : 'display-dialog-fallback' };
  } catch (error) {
    evidence.reason = label + '-tab-locator-click-failed';
    evidence.click = { dispatched: false, durationMs: Date.now() - started, trustedPointer: true, method: 'fresh-frame Playwright locator.click', error: sanitizeClickError(error) };
    return { evidence, clickedAtEpochMs: null };
  }
  const onDemandAfterClick = requestObservedTelemetryAfterDelay(page, clickedAtEpochMs, ONDEMAND_TELEMETRY_DELAY_MS);
  evidence.samples = await collectLiveSamples(page, clickedAtEpochMs, baseline);
  evidence.onDemandTelemetry.postClickRequest = await onDemandAfterClick;
  finalizeLiveTrialEvidence(evidence, baseline);
  const observed = evidence.samples.filter((sample) => sample.domObserved === true);
  const targetActive = observed.map((sample) => { const state = sample.tabs.states.find((tab) => tab.rawIndex === picked.tab.rawIndex); return state ? tabIsActive(state) : null; });
  evidence.targetBecameActive = targetActive.length > 0 ? targetActive.at(-1) : null;
  evidence.targetActiveInObservedSamples = targetActive.every((value) => value === true);
  const afterSummary = await readLiveFacadeSummary(page);
  evidence.telemetryAfterErrorSummary = afterSummary;
  const errorsIncreased = evidence.telemetryBeforeErrorSummary !== null && afterSummary !== null && (afterSummary.windowErrors > evidence.telemetryBeforeErrorSummary.windowErrors || afterSummary.unhandledRejections > evidence.telemetryBeforeErrorSummary.unhandledRejections || afterSummary.apiRejected > evidence.telemetryBeforeErrorSummary.apiRejected || afterSummary.apiThrew > evidence.telemetryBeforeErrorSummary.apiThrew);
  evidence.facadeErrorsOrRejectionsObservedDuringSamples = evidence.telemetryBeforeErrorSummary !== null && afterSummary !== null ? errorsIncreased : null;
  evidence.consistentSuccess = evidence.succeeded && evidence.dialogVisibleInEveryObservedSample && evidence.targetBecameActive === true && evidence.targetActiveInObservedSamples && evidence.nestedPopupSuspected !== true && evidence.documentChangedDuringSamples !== true && errorsIncreased !== true;
  return { evidence, clickedAtEpochMs };
}
/**
 * HTML DISPLAY live trial. Click the first visible active ACU tab with a trusted locator on a fresh
 * frame, sample real light DOM at 0/100/500/1500/2500ms using a fresh frame each time, then optionally
 * one inactive tab and (only after consistent success without errors) one further unclicked inactive tab.
 * No nested/unknown popup is ever auto-confirmed. Only structural tokens, counts, lengths and flags leave.
 */
async function runLivePopupTabTrial(page) {
  const evidence = {
    enabled: true, kind: 'live-light-dom-tab-sequence', attempted: false, succeeded: false, trustedPointer: false, reason: null,
    method: 'fresh-frame resolution for every read/wait + Playwright locator.click on visible .acu-tab-button inside facade display dialog light DOM',
    policy: 'visible facade HTML DISPLAY light DOM only: first visible active .acu-tab-button; then at most one inactive among first two visible tabs; optionally one next unclicked inactive tab only if the previous extra click was consistently successful without errors; never click non-tab buttons, links, inputs, outer controls or close; never auto-confirm nested/unknown popups; safe tokens/counts/lengths/booleans only, never text',
    selection: null, selectionAtClick: null, selectedTabOrdinal: null, selectedRawIndex: null, target: null, clickGeometry: null,
    sampleOffsetsMs: LIVE_SAMPLE_OFFSETS_MS, observeMs: LIVE_SAMPLE_OFFSETS_MS.at(-1),
    telemetryMessagesBeforeClick: null, telemetryBaseline: null,
    onDemandTelemetry: { enabled: true, requestType: CARD_STAGE_FACADE_TELEMETRY_REQUEST_TYPE, delayAfterClickMs: ONDEMAND_TELEMETRY_DELAY_MS, baselineRequest: null, postClickRequest: null },
    preClickRoot: null, preClickTabs: null, preClickNestingReasons: [],
    click: null, samples: [], samplesObserved: 0, samplesRequested: LIVE_SAMPLE_OFFSETS_MS.length,
    dialogStillOpen: null, dialogClosedObserved: null, dialogVisibleInEveryObservedSample: null, nestedPopupSuspected: null, nestedReasons: [],
    rootGrew: false, rootBefore: null, rootAtEnd: null, rootDeltaAtEnd: null, addedVisibleKinds: [], addedVisibleKindCount: 0, addedVisiblePeak: 0,
    handlerObservedDomChange: false, observedAfterClickMs: null, secondTabTrial: null, thirdTabTrial: null,
  };
  let baselineRaw = null; let picked = null;
  const discoverDeadline = Date.now() + 900;
  while (true) {
    const captured = await inspectLivePopupFresh(page, Math.max(120, discoverDeadline - Date.now()));
    if (captured.ok) {
      baselineRaw = captured.raw;
      picked = pickLiveActiveTab(baselineRaw);
      if (picked !== null) break;
    }
    if (Date.now() >= discoverDeadline) break;
    await sleep(20);
  }
  if (baselineRaw === null) { evidence.reason = 'light-dom-popup-not-inspectable-after-menu-click'; return { evidence, clickedAtEpochMs: null, secondClickedAtEpochMs: null, thirdClickedAtEpochMs: null }; }
  evidence.preClickRoot = summarizeLiveRootPublic(baselineRaw.root);
  evidence.preClickTabs = { tabCounts: liveTabCounts(baselineRaw), states: baselineRaw.tabs.items.map((tab, i) => ({ ordinal: i + 1, rawIndex: tab.rawIndex, id: tab.id, classes: tab.classes, activeClass: tab.activeClass, selectedClass: tab.selectedClass, ariaSelected: tab.ariaSelected, ariaCurrent: tab.ariaCurrent, disabled: tab.disabled, rectWidth: tab.rectWidth, rectHeight: tab.rectHeight })) };
  if (picked === null) { evidence.reason = 'no-visible-active-or-selected-acu-tab-button'; return { evidence, clickedAtEpochMs: null, secondClickedAtEpochMs: null, thirdClickedAtEpochMs: null }; }
  const baseline = makeLiveBaseline(baselineRaw);
  const target = { ...liveTabDescriptor(picked.tab), ordinal: picked.ordinal };
  evidence.selection = picked.strategy; evidence.selectionAtClick = picked.strategy; evidence.selectedTabOrdinal = picked.ordinal; evidence.selectedRawIndex = picked.tab.rawIndex;
  evidence.target = target;
  evidence.clickGeometry = { rectWidth: picked.tab.rectWidth, rectHeight: picked.tab.rectHeight, ordinal: picked.ordinal, rawIndex: picked.tab.rawIndex };
  evidence.telemetryMessagesBeforeClick = await readHostTelemetryCount(page);
  evidence.telemetryBaseline = { targetMessages: 0, observedMessages: evidence.telemetryMessagesBeforeClick, waitedMs: 0, policy: 'first active tab is clicked immediately after fresh light-DOM inspection; facade helper deltas use the last telemetry message received before this click, otherwise the ACK snapshot' };
  evidence.onDemandTelemetry.baselineRequest = await requestObservedTelemetry(page);
  evidence.attempted = true; evidence.trustedPointer = true;
  const started = Date.now();
  let clickedAtEpochMs = null;
  try {
    const selector = liveTabSelector(baselineRaw);
    await page.frameLocator(CLICK_FRAME_SELECTOR).locator(selector).nth(picked.tab.rawIndex).click({ timeout: LIVE_TAB_CLICK_TIMEOUT_MS });
    clickedAtEpochMs = Date.now();
    evidence.succeeded = true;
    evidence.click = { dispatched: true, durationMs: clickedAtEpochMs - started, trustedPointer: true, method: 'Playwright frameLocator.locator(.acu-tab-button).nth(rawIndex).click', locatorSelectorKind: baselineRaw.root.scopeId !== null ? 'scoped-content-id' : 'display-dialog-fallback' };
  } catch (error) {
    evidence.reason = 'active-tab-locator-click-failed';
    evidence.click = { dispatched: false, durationMs: Date.now() - started, trustedPointer: true, method: 'fresh-frame Playwright locator.click', error: sanitizeClickError(error) };
    return { evidence, clickedAtEpochMs: null, secondClickedAtEpochMs: null, thirdClickedAtEpochMs: null };
  }
  const onDemandAfterClick = requestObservedTelemetryAfterDelay(page, clickedAtEpochMs, ONDEMAND_TELEMETRY_DELAY_MS);
  evidence.samples = await collectLiveSamples(page, clickedAtEpochMs, baseline);
  evidence.onDemandTelemetry.postClickRequest = await onDemandAfterClick;
  finalizeLiveTrialEvidence(evidence, baseline);
  const observed = evidence.samples.filter((sample) => sample.domObserved === true);
  evidence.targetBecameActive = observed.length > 0 ? observed.at(-1).tabs.states.some((tab) => tab.rawIndex === picked.tab.rawIndex && tabIsActive(tab)) : null;
  evidence.consistentSuccess = evidence.succeeded && evidence.dialogVisibleInEveryObservedSample && evidence.nestedPopupSuspected !== true && evidence.documentChangedDuringSamples !== true;
  let secondClickedAtEpochMs = null; let thirdClickedAtEpochMs = null;
  if (SECOND_TAB_ACTION_ENABLED) {
    const second = await runExtraLiveInactiveTab(page, 'second', [picked.tab.rawIndex], picked.tab.rawIndex);
    evidence.secondTabTrial = second.evidence;
    secondClickedAtEpochMs = second.clickedAtEpochMs;
    if (THIRD_TAB_ACTION_ENABLED && secondClickedAtEpochMs !== null) {
      const secondEvidence = second.evidence;
      if (secondEvidence.consistentSuccess === true && secondEvidence.facadeErrorsOrRejectionsObservedDuringSamples !== true) {
        const third = await runExtraLiveInactiveTab(page, 'third', [picked.tab.rawIndex, secondEvidence.selectedRawIndex], secondEvidence.selectedRawIndex);
        evidence.thirdTabTrial = third.evidence;
        thirdClickedAtEpochMs = third.clickedAtEpochMs;
      } else {
        const skipped = { enabled: true, label: 'third', attempted: false, succeeded: false, trustedPointer: false, reason: secondEvidence.facadeErrorsOrRejectionsObservedDuringSamples === true ? 'skipped-because-second-click-showed-facade-errors-rejections-or-throws' : 'skipped-because-second-click-not-consistently-successful', samples: [], sampleOffsetsMs: LIVE_SAMPLE_OFFSETS_MS };
        evidence.thirdTabTrial = skipped;
      }
    }
  }
  return { evidence, clickedAtEpochMs, secondClickedAtEpochMs, thirdClickedAtEpochMs };
}
async function runPopupConfirmations(page, frame) {
  const evidence = {
    enabled: true, observed: false, maxActions: POPUP_CONFIRM_MAX_ACTIONS, actionCount: 0, confirmClicks: 0, cancelClicks: 0,
    waitMs: POPUP_CONFIRM_WAIT_MS, delayMs: POPUP_CONFIRM_DELAY_MS, reason: null, actions: [],
    policy: 'Only a rendered facade CONFIRM with an allowlisted affirmative caption, no input, and no credential/permission/destructive/external/model-cost term is affirmed. Sensitive CONFIRMs are declined; INPUT/TEXT/DISPLAY are reported and left untouched. Labels/body are never returned, only lengths, flags and fixed categories.',
  };
  const frameLocator = page.frameLocator(CLICK_FRAME_SELECTOR);
  for (let index = 0; index < POPUP_CONFIRM_MAX_ACTIONS; index += 1) {
    const deadline = Date.now() + POPUP_CONFIRM_WAIT_MS;
    let inspection = null;
    while (Date.now() < deadline) {
      const fresh = await evaluateInFreshStageFrame(page, inspectPopupConfirmInFrame, undefined, 180);
      inspection = fresh.ok ? sanitizePopupInspection(fresh.value) : null;
      if (inspection !== null && (inspection.observed || inspection.unmanagedVisible > 0 || inspection.popupCount > 0)) break;
      await sleep(25);
    }
    if (inspection === null || (!inspection.observed && inspection.unmanagedVisible === 0 && inspection.popupCount === 0)) {
      evidence.reason = index === 0 ? 'no-popup-observed' : 'no-further-popup';
      return evidence;
    }
    evidence.observed = true;
    const decision = decidePopupAction(inspection);
    const record = { index, decision: decision.action, reason: decision.reason, executed: false, inspection, click: null };
    evidence.actions.push(record);
    if (decision.action !== 'confirm' && decision.action !== 'cancel') {
      evidence.reason = decision.reason;
      return evidence;
    }
    const buttonSelector = decision.action === 'confirm' ? '.popup-button-ok' : '.popup-button-cancel';
    const began = Date.now();
    try {
      await frameLocator.locator('.popup[data-stage-facade-popup="confirm"] ' + buttonSelector).last().click({ timeout: 2500 });
      record.executed = true; record.click = { succeeded: true, durationMs: Date.now() - began, trustedPointer: true };
      evidence.actionCount += 1;
      if (decision.action === 'confirm') evidence.confirmClicks += 1; else evidence.cancelClicks += 1;
    } catch (error) {
      record.executed = true; record.click = { succeeded: false, durationMs: Date.now() - began, trustedPointer: true, error: sanitizeClickError(error) };
      evidence.reason = 'popup-click-failed';
      return evidence;
    }
    await sleep(POPUP_CONFIRM_DELAY_MS);
    const freshAfter = await evaluateInFreshStageFrame(page, inspectPopupConfirmInFrame, undefined, 200);
    const after = freshAfter.ok ? sanitizePopupInspection(freshAfter.value) : null;
    record.after = after === null ? { observed: null } : { observed: after.observed, popupCount: after.popupCount };
  }
  evidence.reason = 'max-actions-reached';
  return evidence;
}
function cdpAttribute(node, name) {
  const attrs = Array.isArray(node?.attributes) ? node.attributes : [];
  for (let i = 0; i + 1 < attrs.length; i += 2) if (attrs[i] === name) return attrs[i + 1];
  return null;
}
function cdpTextLength(node) {
  let length = 0;
  for (const child of Array.isArray(node?.children) ? node.children : []) {
    if (child.nodeType === 3) length += typeof child.nodeValue === 'string' ? child.nodeValue.length : 0;
    else length += cdpTextLength(child);
  }
  return Math.max(0, Math.min(1000000000, length));
}
/**
 * Frame-scoped Chromium DOM pierce only. The raw CDP node tree never leaves this function: only
 * allowlisted tag tokens, safe id/class tokens, lengths, booleans and rounded dimensions survive.
 */
async function inspectPopupViaCdp(cdp) {
  const { root } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
  const dialogs = [];
  function collectDialogs(node) {
    if (!node || typeof node !== 'object') return;
    if (node.nodeType === 1 && String(node.localName || '').toLowerCase() === 'dialog') {
      const classes = String(cdpAttribute(node, 'class') || '').split(/\s+/).filter(Boolean);
      if (classes.includes('popup')) dialogs.push(node);
    }
    for (const child of Array.isArray(node.children) ? node.children : []) collectDialogs(child);
    for (const shadow of Array.isArray(node.shadowRoots) ? node.shadowRoots : []) collectDialogs(shadow);
  }
  collectDialogs(root);
  const displayDialogs = dialogs.filter((dialog) => cdpAttribute(dialog, 'data-stage-facade-popup') === 'display');
  const selected = displayDialogs.at(-1) || null;
  const empty = { observed: false, popupDialogs: dialogs.length, displayDialogs: displayDialogs.length, lightDom: { scopeId: null, scopeRootPresent: false, scopeRootInert: null, rootElementCount: 0, shadowRootPresent: false }, buttons: { total: 0, visible: 0, inPopupRoot: 0, visibleNonCloseInPopupRoot: 0, visibleActiveAcuTab: 0, visibleAcuTabs: 0, inClosedShadow: 0, items: [], omittedItems: 0 }, inputs: { total: 0, input: 0, select: 0, textarea: 0, inPopupRoot: 0, inClosedShadow: 0 }, anchors: { total: 0, inPopupRoot: 0, inClosedShadow: 0 } };
  if (selected === null) return { summary: empty, targets: [] };
  const limits = CARD_STAGE_FACADE_STRUCTURE_LIMITS;
  const rawButtons = [];
  const inputs = { total: 0, input: 0, select: 0, textarea: 0, inPopupRoot: 0, inClosedShadow: 0 };
  const anchors = { total: 0, inPopupRoot: 0, inClosedShadow: 0 };
  function hasClass(node, token) { return String(cdpAttribute(node, 'class') || '').split(/\s+/).includes(token); }
  function visit(node, closed, inPopupRoot) {
    if (!node || typeof node !== 'object') return;
    let insideRoot = inPopupRoot;
    if (node.nodeType === 1) {
      const tag = String(node.localName || '').toLowerCase();
      if (hasClass(node, 'lts-card-root')) insideRoot = true;
      if (tag === 'button') rawButtons.push({ node, closed, inPopupRoot: insideRoot });
      else if (tag === 'input' || tag === 'select' || tag === 'textarea') { inputs.total += 1; inputs[tag] += 1; if (insideRoot) inputs.inPopupRoot += 1; if (closed) inputs.inClosedShadow += 1; }
      else if (tag === 'a') { anchors.total += 1; if (insideRoot) anchors.inPopupRoot += 1; if (closed) anchors.inClosedShadow += 1; }
    }
    for (const child of Array.isArray(node.children) ? node.children : []) visit(child, closed, insideRoot);
    for (const shadow of Array.isArray(node.shadowRoots) ? node.shadowRoots : []) visit(shadow, closed || shadow.shadowRootType === 'closed', insideRoot);
  }
  visit(selected, false, false);
  const items = [];
  const targets = [];
  for (const entry of rawButtons) {
    const node = entry.node;
    const rawId = cdpAttribute(node, 'id');
    const id = safeStructureToken(rawId) ? rawId : null;
    const rawClasses = String(cdpAttribute(node, 'class') || '').split(/\s+/).filter(Boolean);
    const classes = [];
    let omittedClasses = 0;
    for (const token of rawClasses) {
      if (classes.length < limits.classes && safeStructureToken(token)) classes.push(token);
      else omittedClasses += 1;
    }
    let rectWidth = 0; let rectHeight = 0; let localX = null; let localY = null; let visible = false;
    try {
      const result = await cdp.send('DOM.getContentQuads', { backendNodeId: node.backendNodeId });
      const quads = Array.isArray(result.quads) ? result.quads : [];
      let minX = Infinity; let minY = Infinity; let maxX = -Infinity; let maxY = -Infinity;
      for (const quad of quads) {
        if (!Array.isArray(quad) || quad.length < 8 || quad.some((value) => typeof value !== 'number' || !Number.isFinite(value))) continue;
        for (let p = 0; p < 8; p += 2) { minX = Math.min(minX, quad[p]); maxX = Math.max(maxX, quad[p]); minY = Math.min(minY, quad[p + 1]); maxY = Math.max(maxY, quad[p + 1]); }
      }
      if (Number.isFinite(minX) && Number.isFinite(minY) && maxX > minX && maxY > minY) {
        rectWidth = Math.min(1000000000, Math.max(0, Math.round(maxX - minX)));
        rectHeight = Math.min(1000000000, Math.max(0, Math.round(maxY - minY)));
        localX = (minX + maxX) / 2; localY = (minY + maxY) / 2;
        visible = rectWidth > 0 && rectHeight > 0;
      }
    } catch { /* invisible, disconnected or unpainted */ }
    const isFacadeClose = rawClasses.includes('popup-button-close');
    const disabled = cdpAttribute(node, 'disabled') !== null || cdpAttribute(node, 'aria-disabled') === 'true';
    const isAcuTab = rawClasses.includes('acu-tab-button');
    const isAcuActiveTab = isAcuTab && rawClasses.includes('active');
    const descriptor = { id, classes, omittedClasses: Math.min(1000000000, omittedClasses), textLength: cdpTextLength(node), inClosedShadow: entry.closed, inPopupRoot: entry.inPopupRoot, isAcuTab, isAcuActiveTab, visible, rectWidth, rectHeight, disabled, isFacadeClose };
    targets.push({ backendNodeId: node.backendNodeId, descriptor, localX, localY });
    if (items.length < 32) items.push(descriptor);
  }
  const buttonItems = items;
  const contentNode = Array.isArray(selected.children) ? selected.children.find((child) => hasClass(child, 'popup-content')) : null;
  const scopeRootNode = contentNode && Array.isArray(contentNode.children) ? contentNode.children.find((child) => hasClass(child, 'lts-card-root')) : null;
  const rawScopeId = contentNode ? cdpAttribute(contentNode, 'id') : null;
  const summary = {
    observed: true, popupDialogs: dialogs.length, displayDialogs: displayDialogs.length,
    lightDom: {
      scopeId: typeof rawScopeId === 'string' && /^itavern-stage-popup-content-[0-9]{1,10}$/.test(rawScopeId) ? rawScopeId : null,
      scopeRootPresent: !!scopeRootNode, scopeRootInert: scopeRootNode ? cdpAttribute(scopeRootNode, 'inert') !== null : null,
      rootElementCount: scopeRootNode && Array.isArray(scopeRootNode.children) ? scopeRootNode.children.filter((child) => child.nodeType === 1).length : 0,
      shadowRootPresent: Array.isArray(contentNode?.shadowRoots) && contentNode.shadowRoots.length > 0,
    },
    buttons: {
      total: rawButtons.length, visible: targets.filter((entry) => entry.descriptor.visible).length,
      inPopupRoot: targets.filter((entry) => entry.descriptor.inPopupRoot).length,
      visibleNonCloseInPopupRoot: targets.filter((entry) => entry.descriptor.visible && entry.descriptor.inPopupRoot && !entry.descriptor.isFacadeClose).length,
      visibleActiveAcuTab: targets.filter((entry) => entry.descriptor.visible && entry.descriptor.inPopupRoot && entry.descriptor.isAcuActiveTab && !entry.descriptor.isFacadeClose).length,
      visibleAcuTabs: targets.filter((entry) => entry.descriptor.visible && entry.descriptor.inPopupRoot && entry.descriptor.isAcuTab && !entry.descriptor.isFacadeClose).length,
      inClosedShadow: targets.filter((entry) => entry.descriptor.inClosedShadow).length,
      items: buttonItems, omittedItems: Math.max(0, rawButtons.length - buttonItems.length),
    },
    inputs: { ...inputs, total: Math.min(1000000000, inputs.total), input: Math.min(1000000000, inputs.input), select: Math.min(1000000000, inputs.select), textarea: Math.min(1000000000, inputs.textarea), inPopupRoot: Math.min(1000000000, inputs.inPopupRoot), inClosedShadow: Math.min(1000000000, inputs.inClosedShadow) },
    anchors: { total: Math.min(1000000000, anchors.total), inPopupRoot: Math.min(1000000000, anchors.inPopupRoot), inClosedShadow: Math.min(1000000000, anchors.inClosedShadow) },
  };
  return { summary, targets };
}
async function waitForPopupTelemetryBaseline(page, targetMessages, maxWaitMs) {
  const started = Date.now();
  let messages = null;
  while (Date.now() - started <= maxWaitMs) {
    try {
      const value = await page.evaluate((key) => { const state = window[key]; return state && typeof state.telemetryCount === 'number' ? state.telemetryCount : null; }, HOST_STATE);
      if (Number.isInteger(value) && value >= 0 && value <= 1000000) {
        messages = value;
        if (messages >= targetMessages) return { messages, waitedMs: Date.now() - started };
      }
    } catch { /* transient host state */ }
    await sleep(10);
  }
  return { messages, waitedMs: Date.now() - started };
}
/**
 * HTML DISPLAY only: inspect live light DOM through a frame-scoped CDP session, then send one real
 * pointer click at the active ACU tab button or, failing that, the first visible non-close content
 * button inside the scoped card root. Never clicks anchors, inputs, form controls, outer facade
 * buttons or the close control. Only structural tokens, counts and lengths survive.
 */
async function runDisplayPopupButtonAction(page, frame) {
  const evidence = {
    enabled: true, attempted: false, succeeded: false, trustedPointer: false, reason: null,
    method: 'frame-scoped Chromium CDP DOM.getDocument(pierce:true) + Playwright page.mouse.click at popup content button quad center',
    policy: 'visible HTML DISPLAY only: inspect frame-light-DOM structure; prefer one visible non-close .acu-tab-button.active inside .lts-card-root, otherwise the first visible non-close content <button> inside it; never click links, inputs, forms, outer facade controls or close button; safe id/class tokens, character counts, booleans and dimensions only, never popup text',
    selection: null, selectionAtClick: null,
    locatorCounts: null, locatorCountErrors: 0, structureBefore: null, target: null, click: null,
    telemetryBaseline: null, telemetryMessagesBeforeClick: null,
    observeMs: ESCAPE_OBSERVE_MS, sampleOffsetsMs: ESCAPE_SAMPLE_OFFSETS_MS,
    popupRootBefore: null, popupRootAfter: null, popupRootDelta: null, handlerObservedDomChange: null,
    postClickSamples: [], domDeltaSinceButtonClick: null, domTotalsAtEnd: null, dialogStillOpen: null,
    structureAfter: null, structureChanged: null,
  };
  let cdp = null;
  try {
    const frameLocator = page.frameLocator(CLICK_FRAME_SELECTOR);
    const locatorCounts = {};
    for (const [name, selector] of [['dialogButtons', 'dialog button'], ['dialogInputs', 'dialog input'], ['dialogSelects', 'dialog select'], ['dialogTextareas', 'dialog textarea'], ['activeAcuTabs', '.lts-card-root .acu-tab-button.active']]) {
      try { locatorCounts[name] = telemetryCount(await frameLocator.locator(selector).count()); } catch { locatorCounts[name] = null; evidence.locatorCountErrors += 1; }
    }
    evidence.locatorCounts = locatorCounts;
    const eligible = (entry) => entry.descriptor.visible && entry.descriptor.inPopupRoot && !entry.descriptor.isFacadeClose;
    const pickCandidate = (inspection) => {
      let index = inspection.targets.findIndex((entry) => eligible(entry) && entry.descriptor.isAcuActiveTab);
      if (index >= 0) return { index, strategy: 'preferred-active-acu-tab-button' };
      index = inspection.targets.findIndex(eligible);
      return index >= 0 ? { index, strategy: 'first-visible-content-button' } : null;
    };
    cdp = await page.context().newCDPSession(frame);
    const before = await inspectPopupViaCdp(cdp);
    evidence.structureBefore = before.summary;
    const picked = pickCandidate(before);
    if (picked === null) { evidence.reason = 'no-visible-non-close-content-button-in-light-dom-root'; return { evidence, cdp, clickedAtEpochMs: null }; }
    evidence.selection = picked.strategy;
    evidence.target = before.targets[picked.index].descriptor;
    const baseline = await waitForPopupTelemetryBaseline(page, 2, 1000);
    evidence.telemetryBaseline = { targetMessages: 2, observedMessages: baseline.messages, waitedMs: baseline.waitedMs };
    evidence.telemetryMessagesBeforeClick = baseline.messages;
    const atClick = await inspectPopupViaCdp(cdp);
    const pickedAtClick = pickCandidate(atClick);
    const candidate = pickedAtClick === null ? null : atClick.targets[pickedAtClick.index] || null;
    if (candidate === null || !eligible(candidate)) { evidence.reason = 'target-not-visible-before-click'; return { evidence, cdp, clickedAtEpochMs: null }; }
    evidence.selectionAtClick = pickedAtClick.strategy;
    evidence.target = candidate.descriptor;
    const frameBox = await page.locator(CLICK_FRAME_SELECTOR).boundingBox();
    if (!frameBox || !Number.isFinite(frameBox.x) || !Number.isFinite(frameBox.y) || candidate.localX === null || candidate.localY === null) { evidence.reason = 'click-geometry-unavailable'; return { evidence, cdp, clickedAtEpochMs: null }; }
    const pageX = frameBox.x + candidate.localX; const pageY = frameBox.y + candidate.localY;
    evidence.clickGeometry = { localX: Math.round(candidate.localX), localY: Math.round(candidate.localY), pageX: Math.round(pageX), pageY: Math.round(pageY) };
    evidence.attempted = true; evidence.trustedPointer = true;
    const started = Date.now();
    try {
      await page.mouse.click(pageX, pageY, { button: 'left' });
      const clickedAtEpochMs = Date.now();
      evidence.succeeded = true;
      evidence.click = { dispatched: true, durationMs: clickedAtEpochMs - started, trustedPointer: true, method: 'Playwright page.mouse.click', button: 'left' };
      return { evidence, cdp, clickedAtEpochMs };
    } catch (error) {
      evidence.reason = 'trusted-pointer-click-failed';
      evidence.click = { dispatched: false, durationMs: Date.now() - started, trustedPointer: true, error: sanitizeClickError(error) };
      return { evidence, cdp, clickedAtEpochMs: null };
    }
  } catch (error) {
    evidence.reason = 'light-dom-popup-inspection-failed';
    evidence.error = sanitizeClickError(error);
    if (cdp) { try { await cdp.detach(); } catch { /* ignore */ } }
    return { evidence, cdp: null, clickedAtEpochMs: null };
  }
}
/**
 * Follow-up after the active-tab trial: inspect the same light-DOM popup and click at most one
 * visible inactive tab among the first two visible .acu-tab-button elements in DOM order.
 * Uses the existing frame-scoped CDP session and one trusted page.mouse.click; never retries or
 * clicks links, inputs, forms, outer controls, the close button, or any third/later tab.
 */
async function runDisplayPopupSecondTabAction(page, cdp) {
  const evidence = {
    enabled: true, attempted: false, succeeded: false, trustedPointer: false, reason: null,
    method: 'existing frame-scoped Chromium CDP inspection + one Playwright page.mouse.click at the selected inactive ACU tab quad center',
    policy: 'visible HTML DISPLAY light DOM root only: consider the first two visible non-close .acu-tab-button elements in DOM order; click at most one that is not .active; never click a third/later tab, links, inputs, forms, outer facade controls or close button; no retry; safe id/class tokens, character counts, booleans and dimensions only, never popup text',
    tabCountsBefore: null, tabCountsAtClick: null, selection: null, selectionAtClick: null, selectedTabOrdinal: null,
    target: null, clickGeometry: null, click: null, telemetryBaseline: null, telemetryMessagesBeforeClick: null,
    observeMs: ESCAPE_OBSERVE_MS, sampleOffsetsMs: ESCAPE_SAMPLE_OFFSETS_MS,
    preClick: null, preClickView: null, popupRootBefore: null, samples: [], finalView: null,
    domDeltaSinceSecondClick: null, popupRootAfter: null, popupRootDelta: null,
    structureAfter: null, structureChanged: null, dialogStillOpen: null, observedAfterSecondClickMs: null,
  };
  try {
    const eligible = (entry) => entry.descriptor.visible && entry.descriptor.inPopupRoot && !entry.descriptor.isFacadeClose;
    const pickCandidate = (inspection) => {
      const tabs = inspection.targets.map((entry, index) => ({ entry, index })).filter((item) => eligible(item.entry) && item.entry.descriptor.isAcuTab === true);
      const firstTwo = tabs.slice(0, 2);
      const chosen = firstTwo.find((item) => item.entry.descriptor.isAcuActiveTab !== true);
      if (chosen === undefined) return { index: -1, strategy: 'no-inactive-tab-among-first-two-visible-acu-tabs', visibleAcuTabs: tabs.length, ordinal: null };
      return { index: chosen.index, strategy: 'first-two-visible-acu-tabs-first-inactive', visibleAcuTabs: tabs.length, ordinal: firstTwo.indexOf(chosen) + 1 };
    };
    const tabCounts = (inspection) => ({ visibleAcuTabs: inspection.summary.buttons.visibleAcuTabs, visibleActiveAcuTab: inspection.summary.buttons.visibleActiveAcuTab, visibleNonCloseInPopupRoot: inspection.summary.buttons.visibleNonCloseInPopupRoot });
    const before = await inspectPopupViaCdp(cdp);
    evidence.tabCountsBefore = tabCounts(before);
    const picked = pickCandidate(before);
    evidence.selection = picked.strategy;
    evidence.selectedTabOrdinal = picked.ordinal;
    if (picked.index < 0) { evidence.reason = picked.strategy; return { evidence, clickedAtEpochMs: null }; }
    evidence.target = before.targets[picked.index].descriptor;
    const baseline = await waitForPopupTelemetryBaseline(page, SECOND_TAB_TELEMETRY_BASELINE, 1800);
    evidence.telemetryBaseline = { targetMessages: SECOND_TAB_TELEMETRY_BASELINE, observedMessages: baseline.messages, waitedMs: baseline.waitedMs };
    evidence.telemetryMessagesBeforeClick = baseline.messages;
    const atClick = await inspectPopupViaCdp(cdp);
    evidence.tabCountsAtClick = tabCounts(atClick);
    const pickedAtClick = pickCandidate(atClick);
    const candidate = pickedAtClick.index >= 0 ? atClick.targets[pickedAtClick.index] || null : null;
    if (candidate === null || !eligible(candidate)) { evidence.reason = 'inactive-tab-not-available-before-click'; return { evidence, clickedAtEpochMs: null }; }
    evidence.selectionAtClick = pickedAtClick.strategy;
    evidence.target = candidate.descriptor;
    let preSecond = null;
    try { preSecond = sanitizeRawStageSnapshot(await frame.evaluate(readStageSnapshotInFrame, { knownSelectors: CLICK_KNOWN_SELECTORS })); } catch { preSecond = null; }
    evidence.preClick = preSecond === null ? { observed: false } : buildStageView(preSecond);
    evidence.popupRootBefore = preSecond?.popupRoot ?? null;
    const frameBox = await page.locator(CLICK_FRAME_SELECTOR).boundingBox();
    if (!frameBox || !Number.isFinite(frameBox.x) || !Number.isFinite(frameBox.y) || candidate.localX === null || candidate.localY === null) { evidence.reason = 'second-tab-click-geometry-unavailable'; return { evidence, clickedAtEpochMs: null }; }
    const pageX = frameBox.x + candidate.localX; const pageY = frameBox.y + candidate.localY;
    evidence.clickGeometry = { localX: Math.round(candidate.localX), localY: Math.round(candidate.localY), pageX: Math.round(pageX), pageY: Math.round(pageY) };
    evidence.attempted = true; evidence.trustedPointer = true;
    const started = Date.now();
    try {
      await page.mouse.click(pageX, pageY, { button: 'left' });
      const clickedAtEpochMs = Date.now();
      evidence.succeeded = true;
      evidence.click = { dispatched: true, durationMs: clickedAtEpochMs - started, trustedPointer: true, method: 'Playwright page.mouse.click', button: 'left' };
      let finalSnapshot = null;
      for (const offset of ESCAPE_SAMPLE_OFFSETS_MS) {
        const remaining = clickedAtEpochMs + offset - Date.now();
        if (remaining > 0) await sleep(remaining);
        let popup = null; let post = null;
        try { popup = sanitizePopupInspection(await frame.evaluate(inspectPopupConfirmInFrame)); } catch { popup = null; }
        try { post = sanitizeRawStageSnapshot(await frame.evaluate(readStageSnapshotInFrame, { knownSelectors: CLICK_KNOWN_SELECTORS })); } catch { post = null; }
        const sample = { requestedOffsetMs: offset, actualOffsetMs: Date.now() - clickedAtEpochMs, popupObserved: popup?.observed ?? null, popupOpen: popup?.observed === true ? popup.open : null, popupRendered: popup?.observed === true ? popup.rendered : null, domObserved: post !== null, totals: post?.totals ?? null, popupRoot: post?.popupRoot ?? null };
        if (post !== null) finalSnapshot = post;
        evidence.samples.push(sample);
      }
      evidence.observedAfterSecondClickMs = Date.now() - clickedAtEpochMs;
      const last = evidence.samples.at(-1);
      evidence.dialogStillOpen = last !== undefined && last.popupObserved === true && last.popupOpen === true;
      if (finalSnapshot !== null) {
        evidence.finalView = buildStageView(finalSnapshot);
        evidence.popupRootAfter = finalSnapshot.popupRoot ?? null;
        evidence.domDeltaSinceSecondClick = preSecond === null ? null : summarizeStageDelta(preSecond, finalSnapshot);
        evidence.popupRootDelta = summarizePopupRootDelta(preSecond, finalSnapshot);
        try {
          const after = await inspectPopupViaCdp(cdp);
          evidence.structureAfter = after.summary;
          evidence.structureChanged = JSON.stringify(after.summary) !== JSON.stringify(before.summary);
        } catch (error) { evidence.structureAfter = null; evidence.structureChanged = null; evidence.structureInspectionError = sanitizeClickError(error); }
      }
      return { evidence, clickedAtEpochMs };
    } catch (error) {
      evidence.reason = 'second-tab-trusted-pointer-click-failed';
      evidence.click = { dispatched: false, durationMs: Date.now() - started, trustedPointer: true, error: sanitizeClickError(error) };
      return { evidence, clickedAtEpochMs: null };
    }
  } catch (error) {
    evidence.reason = 'second-tab-inspection-failed';
    evidence.error = sanitizeClickError(error);
    return { evidence, clickedAtEpochMs: null };
  }
}
/**
 * Visible facade DISPLAY popup trial. Plain-text DISPLAY gets aggregate classification and at most
 * one trusted Escape. A statically rendered HTML dialog skips Escape, gets one trusted click on a
 * visible non-close content button when present, and is observed for 2.5s. Closed-shadow details
 * are returned only through safe aggregates; never returns or logs any popup text.
 */
async function runDisplayPopupEscapeTrial(page, frame, preClick, clickedEpochMs) {
  let before = null;
  const freshBefore = await evaluateInFreshStageFrame(page, inspectPopupConfirmInFrame, undefined, 450);
  if (freshBefore.ok) before = sanitizePopupInspection(freshBefore.value);
  if (before === null || before.observed !== true || before.rendered !== true || before.facadeType !== 'display' || before.unmanagedVisible > 0) return null;
  const htmlMode = before.render.htmlRendered === true && before.render.mode === 'light-dom';
  const evidence = {
    enabled: true, attempted: false, maxPresses: htmlMode ? 0 : 1, key: 'Escape', trustedKeyboard: htmlMode ? false : true,
    inputRoute: htmlMode ? 'none: HTML-rendered dialog skips Escape; separate content-button trial below' : 'Playwright frame.locator("body").press("Escape")',
    mode: htmlMode ? 'html-rendered-button-trial' : 'text-escape-trial', htmlRendered: htmlMode, skipped: htmlMode, skipReason: htmlMode ? 'html-rendered-static-no-auto-escape' : null,
    policy: htmlMode ? 'DISPLAY sanitized HTML in frame-local light DOM under a unique scoped root: no Escape, no native dialog. One trusted pointer click is attempted only on a visible non-close content button inside .lts-card-root (prefer .acu-tab-button.active); no links, inputs, forms, outer controls or close button are clicked. Only root structure, lengths and value lengths are reported; text is never returned or logged.' : 'DISPLAY plain text only: aggregate classification, then at most one trusted Escape. No pointer clicks, confirmation, code execution or Escape retry.',
    before, classification: null, classificationError: null, press: null, observeMs: ESCAPE_OBSERVE_MS, sampleOffsetsMs: ESCAPE_SAMPLE_OFFSETS_MS,
    samples: [], dialogGone: null, finalDeltaSincePopupOpen: null, finalDeltaSincePreClick: null, finalView: null, buttonTrial: null, secondTabTrial: null,
  };
  if (htmlMode) {
    // Live light-DOM path: fresh frame for every read, trusted locator clicks, real samples and
    // bounded optional extra tab clicks. No CDP session or previously resolved frame is retained.
    const liveRuntime = await runLivePopupTabTrial(page);
    evidence.buttonTrial = liveRuntime.evidence;
    evidence.liveLightDom = true;
    if (liveRuntime.clickedAtEpochMs !== null) {
      evidence.popupButtonClickedAtEpochMs = liveRuntime.clickedAtEpochMs;
      evidence.pressRelativeToClickMs = liveRuntime.clickedAtEpochMs - clickedEpochMs;
    }
    if (liveRuntime.secondClickedAtEpochMs !== null) evidence.popupSecondTabClickedAtEpochMs = liveRuntime.secondClickedAtEpochMs;
    if (liveRuntime.thirdClickedAtEpochMs !== null) evidence.popupThirdTabClickedAtEpochMs = liveRuntime.thirdClickedAtEpochMs;
    evidence.observedAfterPressMs = liveRuntime.evidence.observedAfterClickMs;
    evidence.observedAfterTrialMs = liveRuntime.evidence.observedAfterClickMs;
    evidence.htmlDialogStayedOpen = liveRuntime.evidence.dialogStillOpen === true;
    evidence.policy = liveRuntime.evidence.policy;
    evidence.inputRoute = 'none: HTML-rendered dialog skips Escape; live light-DOM tab diagnostic only';
    return evidence;
  }
  try {
    const freshClassify = await evaluateInFreshStageFrame(page, classifyDisplayPopupInFrame, undefined, 300);
    if (freshClassify.ok) evidence.classification = sanitizePopupClassification(freshClassify.value);
  } catch (error) { evidence.classificationError = sanitizeClickError(error); }
  let preEscape = null;
  preEscape = await readStageSnapshotFresh(page);
  let buttonRuntime = null;
  let pressStartedEpochMs = Date.now();
  evidence.pressRelativeToClickMs = pressStartedEpochMs - clickedEpochMs;
  evidence.attempted = true;
  try {
    const pressFrame = await resolveLiveStageFrame(page, 350);
    if (pressFrame === null) throw new Error('stage frame unavailable for Escape');
    await pressFrame.locator('body').press('Escape');
    evidence.press = { attempted: true, dispatched: true, durationMs: Date.now() - pressStartedEpochMs, error: null };
  } catch (error) {
    evidence.press = { attempted: true, dispatched: false, durationMs: Date.now() - pressStartedEpochMs, error: sanitizeClickError(error) };
  }
  let finalSnapshot = null;
  for (const offset of ESCAPE_SAMPLE_OFFSETS_MS) {
    const remaining = pressStartedEpochMs + offset - Date.now();
    if (remaining > 0) await sleep(remaining);
    const freshPopup = await evaluateInFreshStageFrame(page, inspectPopupConfirmInFrame, undefined, 250);
    const popup = freshPopup.ok ? sanitizePopupInspection(freshPopup.value) : null;
    const post = await readStageSnapshotFresh(page, 250);
    const sample = { requestedOffsetMs: offset, actualOffsetMs: Date.now() - pressStartedEpochMs, popup, observed: post !== null, popupRoot: post?.popupRoot ?? null };
    if (post !== null) { sample.totals = post.totals; finalSnapshot = post; }
    evidence.samples.push(sample);
  }
  const last = evidence.samples.at(-1);
  if (last && last.popup !== null) evidence.dialogGone = last.popup.observed !== true && last.popup.unmanagedVisible === 0;
  if (finalSnapshot !== null) {
    evidence.finalDeltaSincePopupOpen = preEscape === null ? null : summarizeStageDelta(preEscape, finalSnapshot);
    evidence.finalDeltaSincePreClick = preClick === null ? null : summarizeStageDelta(preClick, finalSnapshot);
    evidence.finalView = buildStageView(finalSnapshot);
  }
  evidence.observedAfterPressMs = Date.now() - pressStartedEpochMs;
  evidence.observedAfterTrialMs = evidence.observedAfterPressMs;
  if (htmlMode) evidence.htmlDialogStayedOpen = last !== null && last.popup !== null && last.popup.observed === true && last.popup.open === true && last.popup.rendered === true;
  if (buttonRuntime !== null) {
    if (buttonRuntime.clickedAtEpochMs !== null) evidence.popupButtonClickedAtEpochMs = buttonRuntime.clickedAtEpochMs;
    const trial = evidence.buttonTrial;
    trial.postClickSamples = evidence.samples.map((sample) => ({
      requestedOffsetMs: sample.requestedOffsetMs, actualOffsetMs: sample.actualOffsetMs, observed: sample.observed, totals: sample.totals ?? null,
      popupObserved: sample.popup?.observed ?? null, popupOpen: sample.popup?.observed === true ? sample.popup.open : null, popupRendered: sample.popup?.observed === true ? sample.popup.rendered : null,
      popupRectWidth: sample.popup?.observed === true ? sample.popup.rectWidth : null, popupRectHeight: sample.popup?.observed === true ? sample.popup.rectHeight : null,
      contentLength: sample.popup?.observed === true ? sample.popup.contentLength : null, contentChildElements: sample.popup?.observed === true ? sample.popup.contentChildElements : null,
      popupRoot: sample.popupRoot === null ? null : { scopeId: sample.popupRoot.scopeId, rootPresent: sample.popupRoot.rootPresent, inert: sample.popupRoot.inert, totals: sample.popupRoot.totals, controlsTotal: sample.popupRoot.controlsTotal, controls: sample.popupRoot.controls, active: sample.popupRoot.active },
    }));
    trial.domDeltaSinceButtonClick = preEscape === null || finalSnapshot === null ? null : summarizeStageDelta(preEscape, finalSnapshot);
    trial.domTotalsAtEnd = last?.totals ?? null;
    trial.dialogStillOpen = evidence.htmlDialogStayedOpen;
    trial.observedForMs = evidence.observedAfterPressMs;
    trial.popupRootBefore = preEscape?.popupRoot ?? null;
    trial.popupRootAfter = finalSnapshot?.popupRoot ?? null;
    trial.popupRootDelta = summarizePopupRootDelta(preEscape, finalSnapshot);
    if (buttonRuntime.cdp) {
      try {
        const after = await inspectPopupViaCdp(buttonRuntime.cdp);
        trial.structureAfter = after.summary;
        trial.structureChanged = JSON.stringify(after.summary) !== JSON.stringify(trial.structureBefore);
      } catch (error) {
        trial.structureAfter = null; trial.structureChanged = null; trial.structureInspectionError = sanitizeClickError(error);
      }
      if (SECOND_TAB_ACTION_ENABLED && buttonRuntime.clickedAtEpochMs !== null) {
        const secondRuntime = await runDisplayPopupSecondTabAction(page, buttonRuntime.cdp);
        trial.secondTabTrial = secondRuntime.evidence;
        if (secondRuntime.clickedAtEpochMs !== null) evidence.popupSecondTabClickedAtEpochMs = secondRuntime.clickedAtEpochMs;
      }
      try { await buttonRuntime.cdp.detach(); } catch { /* already detached */ }
    }
    const rootChanged = trial.popupRootDelta?.popupRootDomChanged === true;
    const structureChanged = trial.structureChanged === true;
    trial.handlerObservedDomChange = rootChanged || structureChanged;
    trial.handlerEvidence = {
      rootDeltaCaptured: trial.popupRootDelta !== null,
      rootElementsDelta: trial.popupRootDelta?.counts?.elementsDelta ?? null,
      rootRenderedDelta: trial.popupRootDelta?.counts?.renderedDelta ?? null,
      rootTextLengthDelta: trial.popupRootDelta?.counts?.textLengthDelta ?? null,
      rootAddedVisibleNodes: trial.popupRootDelta?.addedRenderedTotal ?? null,
      rootNewlyVisibleNodes: trial.popupRootDelta?.newlyRenderedTotal ?? null,
      rootRemovedVisibleNodes: trial.popupRootDelta?.removedRenderedBeforeTotal ?? null,
      controlStateChanged: trial.popupRootDelta ? trial.popupRootDelta.controlStates.length > 0 : null,
      controlValueLengthChanged: trial.popupRootDelta?.controlValueLengthChanged ?? null,
      cdpStructureChanged: trial.structureChanged,
      cdpDialogStillOpen: trial.dialogStillOpen,
    };
  }
  return evidence;
}
async function runStageClick(page, stateKey) {
  const out = {
    enabled: true, mechanism: 'Playwright frame locator locator.click (trusted browser pointer input, not script evaluation)', ackObserved: false,
    config: { primarySelector: CLICK_PRIMARY_SELECTOR, fallbackSelector: CLICK_FALLBACK_SELECTOR, waitForEntryAfterAckMs: CLICK_WAIT_MS, sampleOffsetsAfterClickMs: CLICK_SAMPLE_OFFSETS_MS, observeMs: CLICK_OBSERVE_MS },
    click: { attempted: false, succeeded: false }, popupConfirmations: null, displayPopupEscape: null, samples: [], dialogs: null, loadedTextReturned: false,
  };
  try {
    const ackDeadline = Date.now() + TIMEOUT_MS + 1500;
    let sawHostState = false;
    let hostProbe = null;
    while (Date.now() < ackDeadline) {
      try { hostProbe = await page.evaluate((key) => { const value = window[key]; return value ? { ack: value.ackReceived === true, phase: value.phase } : null; }, stateKey); } catch { hostProbe = null; }
      if (hostProbe) sawHostState = true;
      if (hostProbe && hostProbe.ack === true) { out.ackObserved = true; break; }
      if ((hostProbe && (hostProbe.phase === 'timeout' || hostProbe.phase === 'complete')) || (hostProbe === null && sawHostState)) { out.reason = 'host-ended-before-ack'; return out; }
      await sleep(15);
    }
    if (!out.ackObserved) { out.reason = 'ack-not-observed'; return out; }
    const ackObservedEpochMs = Date.now();
    const entryDeadline = ackObservedEpochMs + CLICK_WAIT_MS;
    let chosen = null; let lastProbe = null; let pollAttempts = 0; let pollFailures = 0; let sawStageFrame = false;
    while (Date.now() < entryDeadline) {
      pollAttempts += 1;
      const freshProbe = await evaluateInFreshStageFrame(page, selectStageEntryInFrame, { primary: CLICK_PRIMARY_SELECTOR, fallback: CLICK_FALLBACK_SELECTOR }, 180);
      if (freshProbe.frameResolved) sawStageFrame = true;
      if (freshProbe.ok) {
        const probe = freshProbe.value;
        if (probe && probe.observed === true) { lastProbe = probe; if (probe.found === true) { chosen = probe; break; } }
      } else pollFailures += 1;
      await sleep(20);
    }
    out.entryPolling = { attempts: pollAttempts, failedEvaluations: pollFailures, elapsedAfterAckMs: Date.now() - ackObservedEpochMs };
    if (!sawStageFrame && chosen === null) { out.reason = 'stage-frame-not-found'; return out; }
    if (chosen === null) {
      out.entryObservation = sanitizeEntryProbe(lastProbe);
      out.reason = lastProbe && lastProbe.primaryExists === true && lastProbe.primaryVisible !== true && lastProbe.found !== true ? 'primary-entry-exists-but-not-visible-no-visible-container' : 'target-entry-not-visible';
      return out;
    }
    const safeChoice = sanitizeEntryProbe(chosen);
    if (!safeChoice.found || safeChoice.target === null) { out.reason = 'target-entry-sanitization-rejected'; return out; }
    out.entrySelection = { strategy: safeChoice.strategy, primaryExists: safeChoice.primaryExists, primaryVisible: safeChoice.primaryVisible, fallbackMatches: safeChoice.fallbackMatches };
    out.target = safeChoice.target;
    const preClick = await readStageSnapshotFresh(page);
    out.preClick = preClick === null ? { observed: false } : buildStageView(preClick);
    const clickStartedEpochMs = Date.now();
    const selector = safeChoice.strategy === 'primary-id' ? CLICK_PRIMARY_SELECTOR : CLICK_FALLBACK_SELECTOR;
    const index = safeChoice.strategy === 'primary-id' ? 0 : integerInRange(chosen.index, 0, 1000) ?? -1;
    if (index < 0) { out.reason = 'target-index-invalid'; return out; }
    try {
      const clickTimeoutMs = Math.max(1000, Math.min(6000, entryDeadline - clickStartedEpochMs + 1500));
      await page.frameLocator(CLICK_FRAME_SELECTOR).locator(selector).nth(index).click({ timeout: clickTimeoutMs });
      out.click = { attempted: true, succeeded: true, ackToClickMs: clickStartedEpochMs - ackObservedEpochMs, durationMs: Date.now() - clickStartedEpochMs, timeoutMs: clickTimeoutMs, trustedPointer: true };
    } catch (error) {
      out.click = { attempted: true, succeeded: false, ackToClickMs: clickStartedEpochMs - ackObservedEpochMs, durationMs: Date.now() - clickStartedEpochMs, trustedPointer: true, error: sanitizeClickError(error) };
    }
    const clickedEpochMs = Date.now();
    out.clickedAtEpochMs = clickedEpochMs;
    out.ackObservedAtEpochMs = ackObservedEpochMs;
    if (POPUP_CONFIRM_ENABLED) {
      if (out.click.attempted && out.click.succeeded) out.popupConfirmations = await runPopupConfirmations(page, null);
      else out.popupConfirmations = { enabled: true, observed: false, reason: 'initial-click-not-dispatched', actions: [], actionCount: 0, confirmClicks: 0, cancelClicks: 0 };
    } else {
      out.popupConfirmations = { enabled: false, observed: false, reason: 'disabled-by-env', actions: [], actionCount: 0, confirmClicks: 0, cancelClicks: 0 };
    }
    if (out.click.attempted && out.click.succeeded) out.displayPopupEscape = await runDisplayPopupEscapeTrial(page, null, preClick, clickedEpochMs);
    let lastSnapshot = null;
    for (const offset of CLICK_SAMPLE_OFFSETS_MS) {
      const remaining = clickedEpochMs + offset - Date.now();
      if (remaining > 0) await sleep(remaining);
      const post = await readStageSnapshotFresh(page, 350);
      const sample = { requestedOffsetMs: offset, actualOffsetMs: Date.now() - clickedEpochMs, observed: post !== null };
      if (post !== null) {
        sample.totals = post.totals;
        sample.deltaSincePreClick = summarizeStageDelta(preClick, post);
        lastSnapshot = post;
      }
      out.samples.push(sample);
    }
    const lastSample = out.samples[out.samples.length - 1];
    if (lastSample && lastSnapshot !== null) lastSample.view = buildStageView(lastSnapshot);
    out.observedAfterClickMs = Date.now() - clickedEpochMs;
    return out;
  } catch (error) {
    out.reason = out.reason || 'click-probe-internal-error';
    out.internalError = sanitizeClickError(error);
    return out;
  }
}
function summarizeHelperCallsSinceAck(before, after, finalObserved) {
  if (!finalObserved || !after) return null;
  const baseline = before || { apiCalls: { total: 0, rejected: 0, threw: 0, succeeded: 0, returnedMessageCount: 0, calls: [] } };
  const prior = new Map((baseline.apiCalls?.calls || []).map((entry) => [entry.name, entry]));
  const calls = [];
  for (const entry of after.apiCalls?.calls || []) {
    const base = prior.get(entry.name) || { count: 0, rejected: 0, threw: 0, succeeded: 0, returnedMessageCount: 0 };
    const delta = { name: entry.name, count: entry.count - base.count, succeeded: entry.succeeded - base.succeeded, rejected: entry.rejected - base.rejected, threw: entry.threw - base.threw, returnedMessageCount: entry.returnedMessageCount - base.returnedMessageCount };
    if (delta.count !== 0 || delta.succeeded !== 0 || delta.rejected !== 0 || delta.threw !== 0) calls.push(delta);
  }
  for (const entry of calls) { for (const key of ['count', 'succeeded', 'rejected', 'threw']) if (entry[key] < 0) return null; }
  const minus = (key) => (after.apiCalls?.[key] || 0) - (baseline.apiCalls?.[key] || 0);
  return {
    baseline: before ? 'facade ACK snapshot, immediately before the click attempt' : 'no ACK facade snapshot; cumulative final counters',
    total: minus('total'), succeeded: minus('succeeded'), rejected: minus('rejected'), threw: minus('threw'), returnedMessageCount: minus('returnedMessageCount'), calls,
    cumulativeFinal: { total: after.apiCalls?.total || 0, succeeded: after.apiCalls?.succeeded || 0, rejected: after.apiCalls?.rejected || 0, threw: after.apiCalls?.threw || 0 },
  };
}
/**
 * Attributes facade telemetry to one click using host receipt timestamps. The facade emits fixed
 * snapshots at ~100/500/1500/3000ms after script finish, so only messages received after this click
 * and before the next click belong to this interval. If none exist the interval is explicitly
 * unavailable rather than misattributed. Names/outcomes are allowlisted facade aggregates only.
 */
function buildLiveIntervalTelemetry(label, clickedAtEpochMs, nextClickedAtEpochMs, telemetrySnapshots, receivedAtBySequence, ackHostFacade) {
  const base = { label, source: 'facade in-frame telemetry snapshots correlated by host receipt epoch; snapshot contents are computed when the facade timer fires, receipt is shortly afterwards. Only messages received inside this click interval are attributed.' };
  if (typeof clickedAtEpochMs !== 'number' || !Number.isFinite(clickedAtEpochMs)) return { ...base, available: false, observed: false, reason: 'no-click-dispatch-timestamp' };
  const receiptOf = (sample) => { const value = receivedAtBySequence.get(sample.sequence); return typeof value === 'number' ? value : null; };
  const prior = telemetrySnapshots.filter((sample) => { const received = receiptOf(sample); return received !== null && received <= clickedAtEpochMs; });
  const baseline = prior.at(-1) || null;
  const baselineFacade = baseline?.hostFacade || ackHostFacade || null;
  const baselineSource = baseline !== null ? 'telemetry sequence ' + baseline.sequence + ' received before click' : (ackHostFacade ? 'facade ACK hostFacade snapshot (no telemetry message received before click)' : 'unavailable');
  const post = telemetrySnapshots.filter((sample) => { const received = receiptOf(sample); return received !== null && received > clickedAtEpochMs && (nextClickedAtEpochMs === null || received < nextClickedAtEpochMs); });
  const timeline = telemetrySnapshots.map((sample) => {
    const received = receiptOf(sample);
    return {
      sequence: sample.sequence, final: sample.final, receivedAtEpochMs: received, msRelativeToClick: received === null ? null : received - clickedAtEpochMs,
      receivedBeforeClick: received !== null && received <= clickedAtEpochMs, receivedAfterClick: received !== null && received > clickedAtEpochMs,
      windowErrors: sample.errors.windowErrors, unhandledRejections: sample.errors.unhandledRejections, unrecordedErrors: sample.errors.unrecorded, errorEntries: sample.errors.entries.length,
      apiCalls: sample.hostFacade?.apiCalls.total ?? null, apiSucceeded: sample.hostFacade?.apiCalls.succeeded ?? null, apiRejected: sample.hostFacade?.apiCalls.rejected ?? null, apiThrew: sample.hostFacade?.apiCalls.threw ?? null,
      eventEmits: sample.hostFacade?.events.emits ?? null, domElements: sample.dom.elementCount, domMutations: sample.dom.mutations,
    };
  });
  const latest = telemetrySnapshots.at(-1) || null;
  const common = { ...base, clickedAtEpochMs, nextClickedAtEpochMs, baselineSequence: baseline?.sequence ?? null, baselineSource, postSequences: post.map((sample) => sample.sequence), postMsRelativeToClick: post.map((sample) => receiptOf(sample) - clickedAtEpochMs), baselineMessagesObservedBeforeClick: null, postClickObserved: post.length > 0, timeline };
  if (post.length === 0) {
    return {
      ...common, available: false, observed: false,
      reason: nextClickedAtEpochMs === null ? 'no-facade-telemetry-message-received-after-this-click' : 'no-facade-telemetry-message-received-between-this-click-and-next-click',
      explanation: 'The fixed facade telemetry schedule had already delivered its last message before this click interval; calls made during it are not observable in the facade aggregate. Real DOM samples remain independent.',
      latestTelemetrySequence: latest?.sequence ?? null, latestTelemetryWasBeforeClick: latest === null ? null : (receiptOf(latest) !== null && receiptOf(latest) <= clickedAtEpochMs),
      helperCallsSinceClick: null, newHelperNamesSinceClick: [], rejectedOrThrewHelperNamesSinceClick: [], errorsSinceClick: null, facadeEventsSinceClick: null,
    };
  }
  const last = post.at(-1);
  const helper = summarizeHelperCallsSinceAck(baselineFacade, last.hostFacade || null, last.hostFacade !== undefined && last.hostFacade !== null);
  const baselineNames = new Set((baselineFacade?.apiCalls?.calls || []).map((call) => call.name));
  const baselineErrors = baseline?.errors ?? { windowErrors: 0, unhandledRejections: 0, unrecorded: 0 };
  const errorDiff = last.errors.windowErrors - baselineErrors.windowErrors; const rejectionDiff = last.errors.unhandledRejections - baselineErrors.unhandledRejections; const unrecordedDiff = last.errors.unrecorded - baselineErrors.unrecorded;
  const errorsSinceClick = errorDiff >= 0 && rejectionDiff >= 0 && unrecordedDiff >= 0 ? { windowErrors: errorDiff, unhandledRejections: rejectionDiff, unrecorded: unrecordedDiff } : null;
  const beforeEvents = baselineFacade?.events || null; const afterEvents = last.hostFacade?.events || null;
  const facadeEventsSinceClick = beforeEvents && afterEvents ? {
    registrations: afterEvents.registrations - beforeEvents.registrations, emits: afterEvents.emits - beforeEvents.emits, removals: afterEvents.removals - beforeEvents.removals,
    activeListenersDelta: afterEvents.activeListeners - beforeEvents.activeListeners, unknownConstantsDelta: afterEvents.unknownConstants.length - beforeEvents.unknownConstants.length,
  } : null;
  const callDelta = helper?.calls || [];
  return {
    ...common, available: helper !== null, observed: true, unavailableReason: helper === null ? 'non-monotonic-or-incomplete-facade-counters' : null,
    helperCallsSinceClick: helper,
    newHelperNamesSinceClick: callDelta.filter((call) => !baselineNames.has(call.name)).map((call) => ({ name: call.name, count: call.count, succeeded: call.succeeded, rejected: call.rejected, threw: call.threw })),
    watchedVariableHelperCallsSinceClick: callDelta.filter((call) => VARIABLE_HELPER_NAME_RE.test(call.name)),
    rejectedOrThrewHelperNamesSinceClick: callDelta.filter((call) => call.rejected > 0 || call.threw > 0).map((call) => ({ name: call.name, rejected: call.rejected, threw: call.threw })),
    errorsSinceClick, finalWindowErrors: last.errors.windowErrors, finalUnhandledRejections: last.errors.unhandledRejections, finalUnrecordedErrors: last.errors.unrecorded, finalErrorEntries: last.errors.entries,
    facadeEventsSinceClick, finalApiCalls: last.hostFacade?.apiCalls ? { total: last.hostFacade.apiCalls.total, succeeded: last.hostFacade.apiCalls.succeeded, rejected: last.hostFacade.apiCalls.rejected, threw: last.hostFacade.apiCalls.threw } : null,
    popupHtmlFinal: last.popupHtml ?? null,
  };
}
/**
 * Attributes one on-demand telemetry pair to one trusted tab click. Both snapshots are requested
 * by the parent with only the fixed request type and the mount nonce; only named aggregates leave.
 */
function buildOnDemandClickReport(label, trial, clickEpochMs, telemetrySnapshots, receivedAtBySequence) {
  const od = trial?.onDemandTelemetry;
  if (!od || typeof od !== 'object') return null;
  const baselineRequest = od.baselineRequest && typeof od.baselineRequest === 'object' ? od.baselineRequest : null;
  const postClickRequest = od.postClickRequest && typeof od.postClickRequest === 'object' ? od.postClickRequest : null;
  const reportBase = { label, requestType: od.requestType, delayAfterClickMs: od.delayAfterClickMs, clickEpochMs: typeof clickEpochMs === 'number' ? clickEpochMs : null, baselineRequest, postClickRequest };
  if (baselineRequest === null || postClickRequest === null) return { ...reportBase, available: false, reason: 'on-demand-request-not-attempted' };
  if (postClickRequest.dispatched !== true || postClickRequest.responseObserved !== true || typeof postClickRequest.sequence !== 'number') return { ...reportBase, available: false, reason: baselineRequest.dispatched !== true ? 'baseline-request-not-dispatched' : 'post-click-request-no-response' };
  const baseline = typeof baselineRequest.sequence === 'number' ? telemetrySnapshots.find((sample) => sample.sequence === baselineRequest.sequence) || null : null;
  const post = telemetrySnapshots.find((sample) => sample.sequence === postClickRequest.sequence) || null;
  if (baseline === null || post === null) return { ...reportBase, available: false, reason: 'on-demand-snapshot-not-retained-or-sanitized' };
  const baselineApi = baseline.hostFacade?.apiCalls || null; const postApi = post.hostFacade?.apiCalls || null;
  if (baselineApi === null || postApi === null) return { ...reportBase, available: false, reason: 'host-facade-counters-missing' };
  const prior = new Map((baselineApi.calls || []).map((call) => [call.name, call]));
  const deltas = []; let monotonic = true;
  for (const call of postApi.calls || []) {
    const before = prior.get(call.name) || { count: 0, succeeded: 0, rejected: 0, threw: 0, returnedMessageCount: 0 };
    const delta = { name: call.name, count: call.count - before.count, succeeded: call.succeeded - before.succeeded, rejected: call.rejected - before.rejected, threw: call.threw - before.threw };
    if (delta.count < 0 || delta.succeeded < 0 || delta.rejected < 0 || delta.threw < 0) { monotonic = false; continue; }
    if (delta.count !== 0 || delta.succeeded !== 0 || delta.rejected !== 0 || delta.threw !== 0) deltas.push(delta);
  }
  const errorDelta = (key) => (post.errors?.[key] ?? 0) - (baseline.errors?.[key] ?? 0);
  const errors = { windowErrors: errorDelta('windowErrors'), unhandledRejections: errorDelta('unhandledRejections'), unrecorded: errorDelta('unrecorded') };
  const timerSnapshot = (sample) => ({ pending: sample.timers.pending, pendingTimeouts: sample.timers.pendingTimeouts, pendingIntervals: sample.timers.pendingIntervals, scheduled: sample.timers.scheduled, fired: sample.timers.fired, cleared: sample.timers.cleared, maxDelayMs: sample.timers.maxDelayMs, delaysAtLeast1s: sample.timers.delaysAtLeast1s, delaysAtLeast5s: sample.timers.delaysAtLeast5s });
  const timersBefore = timerSnapshot(baseline); const timersAfter = timerSnapshot(post);
  const timersDelta = { pending: timersAfter.pending - timersBefore.pending, pendingTimeouts: timersAfter.pendingTimeouts - timersBefore.pendingTimeouts, pendingIntervals: timersAfter.pendingIntervals - timersBefore.pendingIntervals, scheduled: timersAfter.scheduled - timersBefore.scheduled, fired: timersAfter.fired - timersBefore.fired, cleared: timersAfter.cleared - timersBefore.cleared };
  const baselineReceivedAt = receivedAtBySequence.get(baseline.sequence) ?? baselineRequest.receivedAtEpochMs ?? null;
  const postReceivedAt = receivedAtBySequence.get(post.sequence) ?? postClickRequest.receivedAtEpochMs ?? null;
  return {
    ...reportBase, available: monotonic, reason: monotonic ? null : 'non-monotonic-helper-counters',
    baseline: { sequence: baseline.sequence, final: baseline.final, elapsedMs: baseline.elapsedMs, receivedAtEpochMs: baselineReceivedAt, requestedBeforeClickMs: typeof clickEpochMs === 'number' && typeof baselineRequest.requestedAtEpochMs === 'number' ? clickEpochMs - baselineRequest.requestedAtEpochMs : null, receivedBeforeClickMs: typeof clickEpochMs === 'number' && typeof baselineReceivedAt === 'number' ? clickEpochMs - baselineReceivedAt : null },
    postClick: { sequence: post.sequence, final: post.final, elapsedMs: post.elapsedMs, sinceFinishMs: post.sinceFinishMs, receivedAtEpochMs: postReceivedAt, requestedAfterClickMs: typeof clickEpochMs === 'number' && typeof postClickRequest.requestedAtEpochMs === 'number' ? postClickRequest.requestedAtEpochMs - clickEpochMs : null, receivedAfterClickMs: typeof clickEpochMs === 'number' && typeof postReceivedAt === 'number' ? postReceivedAt - clickEpochMs : null },
    helperCallDeltas: deltas,
    newHelperNames: deltas.filter((call) => !prior.has(call.name)).map((call) => ({ name: call.name, count: call.count, succeeded: call.succeeded, rejected: call.rejected, threw: call.threw })),
    variableHelperCallDeltas: deltas.filter((call) => VARIABLE_HELPER_NAME_RE.test(call.name)),
    rejectedOrThrewHelperDeltas: deltas.filter((call) => call.rejected > 0 || call.threw > 0),
    helperTotalsDelta: { total: postApi.total - baselineApi.total, succeeded: postApi.succeeded - baselineApi.succeeded, rejected: postApi.rejected - baselineApi.rejected, threw: postApi.threw - baselineApi.threw, returnedMessageCount: postApi.returnedMessageCount - baselineApi.returnedMessageCount },
    helperTotalsAfter: { total: postApi.total, succeeded: postApi.succeeded, rejected: postApi.rejected, threw: postApi.threw, names: postApi.calls.length, droppedNames: postApi.droppedNames, droppedCalls: postApi.droppedCalls },
    unhandledErrorsDelta: errors,
    unhandledErrorsAfter: { windowErrors: post.errors.windowErrors, unhandledRejections: post.errors.unhandledRejections, unrecorded: post.errors.unrecorded, entries: post.errors.entries.map((entry) => ({ kind: entry.kind, code: entry.code, name: entry.name, symbol: entry.symbol ?? null, api: entry.api ?? null, count: entry.count })) },
    timersBefore, timersAfter, timersDelta,
    domSummary: { observed: post.dom.observed, elementsBefore: baseline.dom.elementCount, elementsAfter: post.dom.elementCount, elementsDelta: post.dom.elementCount - baseline.dom.elementCount, textLengthBefore: baseline.dom.textLength, textLengthAfter: post.dom.textLength, textLengthDelta: post.dom.textLength - baseline.dom.textLength, addedElementsDelta: post.dom.addedElements - baseline.dom.addedElements, removedElementsDelta: post.dom.removedElements - baseline.dom.removedElements, mutationsDelta: post.dom.mutations - baseline.dom.mutations, attributeChangesAfter: post.dom.attributeChanges, characterDataChangesAfter: post.dom.characterDataChanges },
    propertyReadStatsAfter: post.propertyReadStats ? { total: post.propertyReadStats.total, unique: post.propertyReadStats.unique, missing: post.propertyReadStats.missing, trackingCapped: post.propertyReadStats.trackingCapped } : null,
  };
}
function formatStructureRef(ref) {
  const id = ref.id === null ? '' : '#' + ref.id;
  const classes = ref.classes.length ? '.' + ref.classes.join('.') : '';
  const omitted = ref.omittedClasses ? '(+' + ref.omittedClasses + ' class tokens omitted)' : '';
  return ref.tag + id + classes + omitted;
}
function formatStructureElement(element) {
  const keys = element.attributeKeys.length ? '[' + element.attributeKeys.join(',') + ']' : '[]';
  const omittedAttrs = element.omittedAttributeKeys ? '(+' + element.omittedAttributeKeys + ' keys omitted)' : '';
  const parents = element.parents.map(formatStructureRef).join(' <- ') + (element.parentChainTruncated ? ' <- …' : '');
  return formatStructureRef(element) + ' attrs=' + keys + omittedAttrs + ' display=' + element.display + ' visibility=' + element.visibility + ' inert=' + element.inert + ' openShadowRoot=' + element.openShadowRoot + ' textLength=' + element.textLength + ' children=' + element.childElementCount + ' parents=[' + parents + ']';
}
function installHost({ fnKey, stateKey }) {
  window[fnKey] = function mountFacade(config) {
    try { if (window[stateKey] && typeof window[stateKey].destroy === 'function') window[stateKey].destroy(); } catch (ignored) {}
    return new Promise(function (resolve) {
      var iframe = document.createElement('iframe');
      iframe.setAttribute('data-testid', 'card-stage-facade-gap-probe');
      iframe.setAttribute('data-stage-facade', 'experiment');
      iframe.setAttribute('sandbox', 'allow-scripts');
      iframe.setAttribute('title', 'Local-only isolated facade diagnostic');
      iframe.style.cssText = 'position:fixed;right:16px;bottom:16px;width:520px;height:360px;border:2px solid #e7a56b;z-index:2147483647;';
      var events = [];
      var sent = [];
      var state = 'mounting';
      var ack = null;
      var ackAt = null;
      var telemetry = [];
      var telemetryReceived = [];
      var telemetryMessages = 0;
      var settled = false;
      var snapshotSent = false;
      var executionSent = false;
      var timer = null;
      var lifecycleTimers = [];
      var hostEventsPosted = 0;
      var hostEventsSent = [];
      var chatUpdateTimer = null;
      var hostChatUpdatesPosted = 0;
      var generation = { enabled: false, grantSent: 0, requestsReceived: 0, responsesSent: 0, ok: 0, malformedRequests: 0, whileDisabled: 0, unansweredOverLimit: 0, disallowedPayloadKeys: 0, payloadKeysObserved: [], payloadMetadataObserved: [] };
      var mountedAt = performance.now();
      // Fixed-shape aggregate only: allowlisted payload key names, role names, counts and total content characters. No values retained.
      function summarizeGenerationPayload(payload) {
        var summary = { keys: [], messageCount: null, roleSequence: [], totalContentChars: 0, unknownRoles: 0, unknownKeys: 0, promptChars: null };
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return summary;
        try {
          var allowedKeys = ['messages', 'prompt', 'temperature', 'top_p', 'max_tokens', 'stop'];
          var keys = Object.keys(payload);
          for (var k = 0; k < keys.length; k += 1) {
            if (allowedKeys.indexOf(keys[k]) >= 0) summary.keys.push(keys[k]);
            else summary.unknownKeys += 1;
          }
          if (typeof payload.prompt === 'string') summary.promptChars = payload.prompt.length;
          var messages = payload.messages;
          if (!Array.isArray(messages)) return summary;
          summary.messageCount = messages.length;
          for (var m = 0; m < messages.length; m += 1) {
            var item = messages[m];
            if (!item || typeof item !== 'object' || Array.isArray(item)) { summary.roleSequence.push('other'); summary.unknownRoles += 1; continue; }
            if (item.role === 'system' || item.role === 'user' || item.role === 'assistant') summary.roleSequence.push(item.role);
            else { summary.roleSequence.push('other'); summary.unknownRoles += 1; }
            if (typeof item.content === 'string') summary.totalContentChars += item.content.length;
          }
        } catch (ignored) {}
        return summary;
      }
      function result() { return { state: state, ack: ack, ackLatencyMs: ackAt === null ? null : Math.round(ackAt - mountedAt), telemetry: telemetry.slice(), telemetryReceived: telemetryReceived.slice(), telemetryMessages: telemetryMessages, events: events.slice(), sent: sent.slice(), hostEventsPosted: hostEventsPosted, hostEventsSent: hostEventsSent.slice(), hostChatUpdatesPosted: hostChatUpdatesPosted, generation: { enabled: generation.enabled, grantSent: generation.grantSent, requestsReceived: generation.requestsReceived, responsesSent: generation.responsesSent, ok: generation.ok, malformedRequests: generation.malformedRequests, whileDisabled: generation.whileDisabled, unansweredOverLimit: generation.unansweredOverLimit, disallowedPayloadKeys: generation.disallowedPayloadKeys, payloadKeysObserved: generation.payloadKeysObserved.slice(), payloadMetadataObserved: generation.payloadMetadataObserved.slice() }, elapsedMs: Math.round(performance.now() - mountedAt) }; }
      function clearLifecycleTimers() { for (var i = 0; i < lifecycleTimers.length; i += 1) clearTimeout(lifecycleTimers[i]); lifecycleTimers = []; if (chatUpdateTimer !== null) { clearTimeout(chatUpdateTimer); chatUpdateTimer = null; } }
      function destroy() {
        window.removeEventListener('message', onMessage);
        if (timer !== null) { clearTimeout(timer); timer = null; }
        clearLifecycleTimers();
        if (iframe.parentNode) iframe.remove();
        if (window[stateKey] && window[stateKey].destroy === destroy) window[stateKey] = null;
      }
      function finish() { if (settled) return; settled = true; if (timer !== null) { clearTimeout(timer); timer = null; } clearLifecycleTimers(); resolve(result()); }
      function post(message) { if (iframe.contentWindow) iframe.contentWindow.postMessage(message, '*'); }
      function onMessage(event) {
        if (!iframe.contentWindow || event.source !== iframe.contentWindow) return;
        var data = event.data;
        if (!data || typeof data !== 'object') return;
        if (data.nonce !== config.nonce) return;
        var type = typeof data.type === 'string' ? data.type.slice(0, 80) : '';
        if (/^itavern-stage-[a-z-]+$/.test(type) && events.length < 64) events.push(type);
        if (type === 'itavern-stage-generation-request') {
          // Synthetic host only: answer immediately. Payload inspection is limited to allowlisted key names, role names, counts and character totals; no value is retained or logged.
          generation.requestsReceived += 1;
          if (typeof data.id !== 'string' || !/^[A-Za-z0-9_-]{1,96}$/.test(data.id)) { generation.malformedRequests += 1; return; }
          if (generation.payloadMetadataObserved.length < 8) {
            var payloadSummary = summarizeGenerationPayload(data.payload);
            generation.payloadMetadataObserved.push(payloadSummary);
            if (payloadSummary.unknownKeys > 0) generation.disallowedPayloadKeys += 1;
            generation.payloadKeysObserved.push(payloadSummary.keys.slice().sort());
          }
          if (!generation.enabled) { generation.whileDisabled += 1; return; }
          var responseLimit = config.hostGeneration && Number.isInteger(config.hostGeneration.maxResponses) && config.hostGeneration.maxResponses >= 0 && config.hostGeneration.maxResponses <= 16 ? config.hostGeneration.maxResponses : 3;
          if (generation.responsesSent >= responseLimit) { generation.unansweredOverLimit += 1; return; }
          var responseText = config.hostGeneration && typeof config.hostGeneration.responseText === 'string' && config.hostGeneration.responseText.length > 0 && config.hostGeneration.responseText.length <= 1024 ? config.hostGeneration.responseText : 'SYNTHETIC_HOST_RESULT';
          generation.responsesSent += 1; generation.ok += 1;
          post({ type: 'itavern-stage-generation-response', nonce: config.nonce, id: data.id, status: 'ok', text: responseText });
          return;
        } else if (type === 'itavern-stage-ready' && !snapshotSent) {
          snapshotSent = true; sent.push('snapshot');
          post({ type: 'itavern-stage-snapshot', nonce: config.nonce, snapshot: config.snapshot });
        } else if (type === 'itavern-stage-rendered' && !executionSent) {
          executionSent = true;
          var hostGeneration = config.hostGeneration && typeof config.hostGeneration === 'object' ? config.hostGeneration : null;
          if (hostGeneration && hostGeneration.enabled === true) {
            var grant = { type: 'itavern-stage-generation-grant', nonce: config.nonce, enabled: true };
            if (Number.isInteger(hostGeneration.maxOutputChars) && hostGeneration.maxOutputChars >= 1 && hostGeneration.maxOutputChars <= 100000) grant.maxOutputChars = hostGeneration.maxOutputChars;
            generation.enabled = true; generation.grantSent += 1; sent.push('generation-grant');
            post(grant);
          }
          sent.push('facade-execution');
          post(config.packet);
        } else if (type === 'itavern-stage-telemetry') {
          if (telemetryMessages < 1000000000) telemetryMessages += 1;
          if (telemetry.length < 48) telemetry.push(data);
          if (telemetryReceived.length < 64) telemetryReceived.push({ sequence: typeof data.sequence === 'number' && isFinite(data.sequence) ? data.sequence : null, receivedAt: Date.now() });
        } else if (type === 'itavern-stage-facade-result' && ack === null && !settled) {
          ack = data; ackAt = performance.now(); state = 'observing';
          if (timer !== null) { clearTimeout(timer); timer = null; }
          var chatUpdate = config.hostChatUpdate && typeof config.hostChatUpdate === 'object' ? config.hostChatUpdate : null;
          if (chatUpdate !== null && chatUpdateTimer === null && chatUpdate.message && typeof chatUpdate.message === 'object') {
            var updateDelay = typeof chatUpdate.delayMs === 'number' && isFinite(chatUpdate.delayMs) && chatUpdate.delayMs >= 0 ? chatUpdate.delayMs : 900;
            chatUpdateTimer = setTimeout(function () {
              chatUpdateTimer = null;
              if (settled) return;
              hostChatUpdatesPosted += 1;
              sent.push('chat-update');
              post(chatUpdate.message);
            }, updateDelay);
          }
          var schedule = Array.isArray(config.hostLifecycles) ? config.hostLifecycles : [];
          if (lifecycleTimers.length === 0) {
            for (var s = 0; s < schedule.length; s += 1) {
              (function (entry) {
                if (!entry || typeof entry.type !== 'string' || typeof entry.event !== 'string' || !Array.isArray(entry.args)) return;
                var delay = typeof entry.delayMs === 'number' && isFinite(entry.delayMs) && entry.delayMs >= 0 ? entry.delayMs : 300;
                lifecycleTimers.push(setTimeout(function () {
                  if (settled) return;
                  hostEventsPosted += 1;
                  hostEventsSent.push(entry.event);
                  post({ type: entry.type, nonce: config.nonce, event: entry.event, args: entry.args.slice() });
                }, delay));
              })(schedule[s]);
            }
          }
          var observeMs = typeof config.observeMs === 'number' && isFinite(config.observeMs) && config.observeMs >= 0 ? config.observeMs : 3500;
          if (observeMs === 0) { state = 'complete'; finish(); }
          else timer = setTimeout(function () { if (settled) return; timer = null; if (state === 'observing') state = 'complete'; finish(); }, observeMs);
        }
      }
      window.addEventListener('message', onMessage);
      window[stateKey] = {
        destroy: destroy,
        nonce: config.nonce,
        get ackReceived() { return ack !== null; },
        get phase() { return state; },
        get elapsedMs() { return Math.round(performance.now() - mountedAt); },
        get telemetryCount() { return telemetryMessages; },
        get lastTelemetryReceipt() { return telemetryReceived.length ? telemetryReceived[telemetryReceived.length - 1] : null; },
        get resultNow() { return result(); },
        get liveSummary() {
          var last = telemetry.length ? telemetry[telemetry.length - 1] : null;
          if (!last || typeof last !== 'object') return null;
          var e = last.errors && typeof last.errors === 'object' ? last.errors : {};
          var f = last.hostFacade && typeof last.hostFacade === 'object' ? last.hostFacade : {};
          var a = f.apiCalls && typeof f.apiCalls === 'object' ? f.apiCalls : {};
          var n = function (value) { return typeof value === 'number' && isFinite(value) && value >= 0 ? Math.floor(value) : null; };
          return { sequence: n(last.sequence), windowErrors: n(e.windowErrors), unhandledRejections: n(e.unhandledRejections), apiTotal: n(a.total), apiRejected: n(a.rejected), apiThrew: n(a.threw) };
        },
      };
      timer = setTimeout(function () {
        if (settled) return;
        settled = true; state = 'timeout'; var output = result(); destroy(); resolve(output);
      }, config.timeoutMs || 8000);
      iframe.setAttribute('srcdoc', config.srcdoc);
      document.body.appendChild(iframe);
    });
  };
}

async function freePort() {
  return await new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => { const port = probe.address().port; probe.close(() => resolve(port)); });
  });
}
async function waitUntil(fn, timeout = 15000, interval = 80, label = 'condition') {
  const end = Date.now() + timeout; let last;
  while (Date.now() < end) {
    try { last = await fn(); if (last) return last; } catch (error) { last = error; }
    await sleep(interval);
  }
  throw new Error('Timeout waiting for ' + label);
}
async function api(pathname, options = {}) {
  const method = String(options.method || 'GET').toUpperCase();
  const headers = { ...(options.headers || {}) };
  if (nodeCookies) headers.Cookie = nodeCookies;
  if (nodeCsrf && !['GET', 'HEAD', 'OPTIONS'].includes(method)) headers['X-CSRF-Token'] = nodeCsrf;
  if (typeof options.body === 'string' && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
  const response = await fetch(base + pathname, { ...options, headers });
  const text = await response.text(); let data = null;
  try { data = text ? JSON.parse(text) : {}; } catch { /* non-JSON */ }
  if (!response.ok) throw new Error('API ' + pathname.split('?')[0] + ' -> HTTP ' + response.status + (data && typeof data.code === 'string' ? ' ' + data.code.slice(0, 60) : ''));
  if (data === null) throw new Error('API ' + pathname.split('?')[0] + ' returned non-JSON');
  return data;
}
async function harnessLogin() {
  await waitUntil(async () => { try { return (await fetch(base + '/api/health')).ok; } catch { return false; } }, 20000, 120, 'temp backend health');
  const response = await fetch(base + '/login', {
    method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: base },
    body: new URLSearchParams({ username: AUTH_USER, password: AUTH_PASSWORD, next: '/' }).toString(),
  });
  assert.equal(response.status, 303, 'harness login accepted');
  const pairs = response.headers.getSetCookie().map((value) => value.split(';')[0]);
  nodeCookies = pairs.join('; ');
  const csrfPair = pairs.find((value) => value.startsWith('lin_csrf='));
  assert.ok(csrfPair && nodeCookies.includes('lin_session='), 'temp authenticated session issued');
  nodeCsrf = decodeURIComponent(csrfPair.slice('lin_csrf='.length));
}
async function directStage(pathname, leaseToken) {
  const headers = { Cookie: nodeCookies };
  if (leaseToken !== undefined) headers['X-Card-Stage-Lease'] = leaseToken;
  const response = await fetch(base + pathname, { headers });
  const text = await response.text(); let body = {};
  try { body = text ? JSON.parse(text) : {}; } catch { /* non-JSON */ }
  return { status: response.status, body, text };
}
async function withTimeout(promise, ms, fallback) {
  let timer;
  try { return await Promise.race([promise, new Promise((resolve) => { timer = setTimeout(() => resolve(fallback()), ms); })]); }
  finally { if (timer !== undefined) clearTimeout(timer); }
}

const report = {
  artifactKind: 'local-only opaque Card Stage window facade diagnostic',
  startedAt: new Date().toISOString(),
  finishedAt: null,
  environment: { node: process.version, browser: 'Edge headless', delivery: 'throwaway authenticated backend -> lease-gated in-memory bundle -> opaque allow-scripts srcdoc iframe', persistence: 'stdout aggregate only; no report file, script source, script names, snapshot text, argument values, event payloads or raw errors persisted' },
  config: { stubs: ['in-frame eventSource/eventOn/eventOnce/eventEmit/eventRemoveListener', 'in-frame unavailable helper and known SillyTavern member stubs', 'typed TavernHelper read-only lorebook projections (getCurrentCharPrimaryLorebook/getLorebookEntries)', 'typed SillyTavern read-only projections (chat/chatId/characters/groups/extensionSettings/chatMetadata/getContext)', 'frame-local saveSettings/saveSettingsDebounced/toastr counters (no host persistence)', 'frame-local SillyTavern popup modal with frozen POPUP_TYPE/POPUP_RESULT, callGenericPopup and string this_chid (no native alert/confirm, no host writes)'], rounds: 1, hostTimeoutMs: TIMEOUT_MS, observeMs: OBSERVE_MS, hostLifecycle: { mode: 'post-ACK', synthetic: true, args: 'empty [] only; no model output, message or chat data', schedule: HOST_LIFECYCLE_SCHEDULE.map((entry) => ({ event: entry.event, args: 'empty []', delayMs: entry.delayMs })) }, hostChatUpdate: { mode: 'post-ACK', syntheticAssistantOnly: true, revision: HOST_CHAT_UPDATE.revision, delayMs: HOST_CHAT_UPDATE.delayMs, payload: 'existing snapshot projection + one synthetic assistant row; never logged or persisted' }, propertyReadTracing: { labels: [...CARD_STAGE_FACADE_PROPERTY_READ_LABELS], kinds: [...CARD_STAGE_FACADE_PROPERTY_READ_KINDS], limits: { ...CARD_STAGE_FACADE_PROPERTY_READ_LIMITS }, excludedNameSubstrings: [...CARD_STAGE_FACADE_PROPERTY_READ_EXCLUDED], stored: 'allowlisted identifier names, fixed labels and value-kind counts only; never values' } },
  click: { enabled: CLICK_ENABLED, mechanism: 'post-ACK Playwright locator.click in the opaque frame; structural DOM snapshots only', waitMs: CLICK_WAIT_MS, sampleOffsetsMs: CLICK_SAMPLE_OFFSETS_MS, observeMs: CLICK_OBSERVE_MS, selectors: { primary: CLICK_PRIMARY_SELECTOR, fallback: CLICK_FALLBACK_SELECTOR }, popupConfirm: { enabled: POPUP_CONFIRM_ENABLED, maxActions: POPUP_CONFIRM_MAX_ACTIONS, waitMs: POPUP_CONFIRM_WAIT_MS, delayMs: POPUP_CONFIRM_DELAY_MS, policy: 'allowlisted generic CONFIRM only; sensitive CONFIRM may be declined; INPUT/TEXT/DISPLAY never auto-clicked; lengths/flags/categories only, never label or body text' }, displayPopupEscapeTrial: { enabled: true, key: 'Escape', input: 'plain-text DISPLAY only: single trusted Playwright keyboard press on the frame body; HTML-rendered DISPLAY: no Escape', observeMs: ESCAPE_OBSERVE_MS, sampleOffsetsMs: ESCAPE_SAMPLE_OFFSETS_MS, policy: 'visible facade DISPLAY only; static HTML dialogs get renderer rawStats/kept counts, host dimensions, scoped light-DOM root fields and popup-root DOM/text/value-length deltas, never text; plain-text dialogs get aggregate counts, booleans and allowlisted JSON key names only; no Escape retry; facade telemetry is emitted on a fixed schedule and only approximate relative to interactions' }, popupContentButtonTrial: { enabled: true, target: 'visible facade HTML DISPLAY only: visible non-close content <button> inside .lts-card-root, preferring .acu-tab-button.active', input: 'one trusted Playwright page.mouse.click at the CDP-pierced light-DOM button quad center', policy: 'never click links, inputs, forms, outer facade controls or close button; inspect safe id/class tokens, character counts, value lengths, booleans and dimensions only; never popup text, attributes values, scripts or headers; no retry; observe 2.5s' }, telemetrySource: 'existing final facade sample at ~3000ms after execution, with the button trial waiting for a pre-click telemetry baseline message, plus independent read-only DOM snapshots after click' },
  card: { bytes: null, sha256Before: null, unchanged: null },
  bundle: null,
  snapshotLorebook: null,
  gates: { importedInTempDataOnly: false, isolatedConsentGranted: false, shortLeaseIssued: false, bundleFetchedWithLeaseHeader: false, externalRequestsBlocked: 0, dialogsDismissed: 0, tempDataCleaned: null, fatal: null },
  scenario: null,
};

async function main() {
  if (!EDGE) throw new Error('No Edge executable found; set BROWSER_PATH');
  if (!CARD) throw new Error('Set REAL_CARD_PATH to an unmodified local validation card');
  if (!fs.existsSync(CARD)) throw new Error('validation card not found at REAL_CARD_PATH');
  originalBytes = fs.readFileSync(CARD);
  const beforeHash = sha256(originalBytes);
  report.card = { bytes: originalBytes.length, sha256Before: beforeHash, unchanged: null };

  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lin-tavern-card-facade-'));
  const authFile = path.join(tempDir, 'auth.json');
  const salt = crypto.randomBytes(32);
  const iterations = 120000;
  fs.writeFileSync(authFile, JSON.stringify({ username: AUTH_USER, salt: salt.toString('hex'), iterations, password_hash: crypto.pbkdf2Sync(AUTH_PASSWORD, salt, iterations, 32, 'sha256').toString('hex') }), { mode: 0o600 });
  const port = await freePort();
  base = 'http://127.0.0.1:' + port;
  backend = spawn(process.env.PYTHON || 'python', ['-m', 'backend.main', '--host', '127.0.0.1', '--port', String(port), '--data-dir', path.join(tempDir, 'data'), '--site-dir', path.join(ROOT, 'dist')], {
    cwd: ROOT,
    env: { ...process.env, LIN_TAVERN_AUTH_REQUIRED: '1', LIN_TAVERN_AUTH_FILE: authFile, LIN_TAVERN_SESSION_TTL: '3600', LIN_TAVERN_CHAT_MEDIA_WORKER: '0', LIN_TAVERN_STAGE_MAINTENANCE: '0', PYTHONIOENCODING: 'utf-8' },
    stdio: ['ignore', 'ignore', 'ignore'],
  });
  await harnessLogin();

  console.log('importing local validation card into throwaway temp data dir (read in place only)');
  const form = new FormData();
  form.append('files', new Blob([originalBytes], { type: 'image/png' }), path.basename(CARD));
  const preview = await api('/api/import/preview', { method: 'POST', body: form });
  assert.ok(Array.isArray(preview.rows) && preview.rows.length === 1, 'import preview returned one row');
  const row = preview.rows[0];
  assert.match(String(row.status || ''), /ready/i, 'preview row is ready');
  const committed = await api('/api/import/commit', { method: 'POST', body: JSON.stringify({ ids: [row.id] }) });
  const imported = committed.results?.[0] || {};
  assert.equal(imported.ok, true, 'import commit succeeded');
  assert.equal(imported.kind, 'character', 'import committed as character');
  const characterId = String(imported.entityId || '');
  assert.ok(characterId, 'character id returned');
  report.gates.importedInTempDataOnly = true;

  const session = await api('/api/sessions', { method: 'POST', body: JSON.stringify({ charId: characterId, title: 'Synthetic facade diagnostic session' }) });
  assert.ok(session.id, 'synthetic session created');
  await api('/api/sessions/' + encodeURIComponent(session.id) + '/messages', { method: 'POST', body: JSON.stringify({ role: 'user', content: 'Synthetic facade diagnostic message only.' }) });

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
  assert.equal(snapshot.kind, 'card-stage.snapshot'); assert.equal(snapshot.readOnly, true);
  {
    const lore = snapshot.lorebook && typeof snapshot.lorebook === 'object' && !Array.isArray(snapshot.lorebook) ? snapshot.lorebook : null;
    const books = lore && Array.isArray(lore.books) ? lore.books : [];
    const count = (value) => Number.isInteger(value) && value >= 0 ? value : null;
    report.snapshotLorebook = lore === null ? null : {
      kind: typeof lore.kind === 'string' ? lore.kind : null,
      books: books.length,
      entriesReturned: books.reduce((sum, book) => sum + (Array.isArray(book.entries) ? book.entries.length : 0), 0),
      totalBooks: count(lore.totalBooks), returnedBooks: count(lore.returnedBooks),
      totalEntries: count(lore.totalEntries), returnedEntries: count(lore.returnedEntries),
      omittedEntries: count(lore.omittedEntries), truncated: lore.truncated === true,
    };
    console.log('snapshot lorebook (aggregate only): ' + JSON.stringify(report.snapshotLorebook));
  }
  const denied = await directStage('/api/card-stage/runtime-bundle');
  assert.equal(denied.status, 403, 'bundle refused without lease header');
  const raw = await directStage('/api/card-stage/runtime-bundle', leaseToken);
  assert.equal(raw.status, 200, 'bundle available with authenticated lease header');
  const bundle = raw.body;
  assert.equal(bundle.kind, 'card-stage.runtime-bundle'); assert.equal(bundle.protocolVersion, '1'); assert.equal(bundle.scope, 'isolated');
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
    executionEnabled: bundle.executionEnabled === true, scriptCount: scripts.length, totalBytes: bundle.totalBytes,
    omittedDisabledScripts: bundle.omittedDisabledScripts, inlineScriptsOmitted: bundle.inlineScriptsOmitted === true,
    deniedWithoutLease: { status: denied.status, code: typeof denied.body.code === 'string' ? denied.body.code : null }, sourcePersisted: false,
  };
  assert.ok(!raw.text.includes(leaseToken), 'bundle response does not echo raw lease token');
  console.log('temp bundle: ' + report.bundle.scriptCount + ' script(s), ' + report.bundle.totalBytes + ' bytes, executionEnabled=' + report.bundle.executionEnabled + ', scope=' + report.bundle.scope);

  server = http.createServer((request, response) => {
    if (request.method === 'GET' && request.url === '/') {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      response.end('<!doctype html><html><head><meta charset="utf-8"><title>Synthetic facade diagnostic host</title></head><body><main id="host-root">Synthetic host only.</main></body></html>');
    } else { response.writeHead(404); response.end(); }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const hostBase = 'http://127.0.0.1:' + server.address().port;
  hostOrigin = new URL(hostBase).origin;

  const nonce = crypto.randomBytes(32).toString('hex');
  const srcdoc = buildCardStageFacadeSrcdoc(nonce, snapshot, scripts);
  const packet = buildCardStageFacadePacket(nonce, scripts, { snapshot });
  assert.ok(!srcdoc.includes(leaseToken), 'lease token never enters srcdoc');
  assert.ok(!srcdoc.includes('data-stage-execution-bootstrap'), 'raw executor is absent');
  const projectedMessages = packet.readModel?.messages || [];
  assert.ok(projectedMessages.length < 512, 'synthetic assistant row fits the read-model message bound');
  const updateMessages = projectedMessages.map((row) => ({ message_id: row.message_id, name: row.name, role: row.role, message: row.message }));
  const lastMessageId = updateMessages.length ? updateMessages[updateMessages.length - 1].message_id : -1;
  const characterName = typeof snapshot.character?.name === 'string' ? snapshot.character.name : '';
  updateMessages.push({ message_id: lastMessageId + 1, name: characterName, role: 'assistant', message: HOST_CHAT_UPDATE.syntheticText });
  const updateTextBytes = updateMessages.reduce((sum, row) => sum + Buffer.byteLength(row.name, 'utf8') + Buffer.byteLength(row.role, 'utf8') + Buffer.byteLength(row.message, 'utf8'), 0);
  assert.ok(updateTextBytes <= MAX_CHAT_TEXT_BYTES, 'synthetic update fits the read-model text budget');
  const hostChatUpdateMessage = { type: CARD_STAGE_FACADE_CHAT_UPDATE_TYPE, nonce, revision: HOST_CHAT_UPDATE.revision, messages: updateMessages };

  browser = await chromium.launch({ headless: true, executablePath: EDGE, args: ['--disable-gpu', '--disable-background-networking'] });
  const context = await browser.newContext({ viewport: { width: 1200, height: 800 }, deviceScaleFactor: 1 });
  const externalHosts = [];
  await context.route('**/*', async (route) => {
    const url = route.request().url(); let parsed;
    try { parsed = new URL(url); } catch { try { await route.continue(); } catch { /* page closed */ } return; }
    if (parsed.origin === hostOrigin) { try { await route.continue(); } catch { /* page closed */ } return; }
    externalHosts.push(parsed.hostname);
    try { await route.abort('blockedbyclient'); } catch { /* page closed */ }
  });
  const page = await context.newPage();
  const browserRequests = [];
  page.on('request', (request) => {
    let originClass = 'unparsed';
    try { originClass = new URL(request.url()).origin === hostOrigin ? 'local-diagnostic-host' : 'external'; } catch { /* keep unparsed */ }
    browserRequests.push({ epochMs: Date.now(), originClass });
  });
  page.setDefaultTimeout(15000);
  const dialogs = [];
  page.on('dialog', (dialog) => { dialogs.push(dialog.type()); dialog.dismiss().catch(() => {}); });
  // Raw console/pageerror text is deliberately not collected: an untrusted failure could quote source.
  await page.goto(hostBase + '/', { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => { localStorage.setItem('__cardStageFacadeHostLocal', 'host-original'); sessionStorage.setItem('__cardStageFacadeHostSession', 'host-session-original'); window.__cardStageHostProbeCanary = 'host-canary-original'; });
  await page.evaluate(installHost, { fnKey: HOST_FN, stateKey: HOST_STATE });

  console.log('running one diagnostic host-facade pass inside opaque sandboxed frame with host timeout' + (CLICK_ENABLED ? '; real post-ACK extension-menu click enabled' : ''));
  const started = Date.now();
  let hostUnresponsive = false;
  let clickResult = null;
  const hostRun = page.evaluate(({ fnKey, cfg }) => window[fnKey](cfg), { fnKey: HOST_FN, cfg: { nonce, srcdoc, snapshot, packet, timeoutMs: TIMEOUT_MS, observeMs: OBSERVE_MS, hostLifecycles: HOST_LIFECYCLE_SCHEDULE.map((entry) => ({ type: CARD_STAGE_FACADE_LIFECYCLE_EVENT_TYPE, event: entry.event, args: entry.args.slice(), delayMs: entry.delayMs })), hostChatUpdate: { delayMs: HOST_CHAT_UPDATE.delayMs, message: hostChatUpdateMessage }, hostGeneration: { enabled: true, responseText: 'SYNTHETIC_HOST_RESULT', maxResponses: 3, maxOutputChars: 100000 } } });
  const clickRun = CLICK_ENABLED ? runStageClick(page, HOST_STATE) : Promise.resolve(null);
  let rawResult = await withTimeout(
    Promise.all([hostRun, clickRun]).then(([hostValue, clickValue]) => { clickResult = clickValue; return hostValue; }),
    TIMEOUT_MS + OBSERVE_MS + (CLICK_ENABLED ? CLICK_WAIT_MS + CLICK_OBSERVE_MS + ESCAPE_OBSERVE_MS + 8000 : 0) + 2500,
    () => { hostUnresponsive = true; return { state: 'host-unresponsive', ack: null, telemetry: [], telemetryMessages: 0, events: [], sent: [], hostEventsPosted: 0, hostEventsSent: [], hostChatUpdatesPosted: 0, elapsedMs: Date.now() - started }; },
  );
  // The host observation timer can resolve before the slower trusted pointer trials and their
  // on-demand requests finish. The frame stays mounted, so read the host's latest retained state.
  if (!hostUnresponsive) {
    const lateResult = await page.evaluate((key) => { const state = window[key]; return state && typeof state.resultNow === 'object' ? state.resultNow : null; }, HOST_STATE).catch(() => null);
    if (lateResult && typeof lateResult === 'object' && Array.isArray(lateResult.telemetry) && lateResult.telemetry.length >= (Array.isArray(rawResult.telemetry) ? rawResult.telemetry.length : 0)) rawResult = lateResult;
  }
  const wallMs = Date.now() - started;
  let errors = [];
  let ackCounts = null;
  let probes = null;
  let facadeStats = null;
  let vendorStats = null;
  let ackHostFacade = null;
  let ackHostEdits = null;
  let ackChatUpdates = null;
  let ackPopupHtml = null;
  let ackShapeValid = false;
  if (rawResult.ack && typeof rawResult.ack === 'object') {
    const ack = rawResult.ack;
    assert.equal(ack.type, CARD_STAGE_FACADE_ACK_TYPE, 'ack type is facade experiment');
    assert.equal(ack.marker, CARD_STAGE_FACADE_MARKER, 'ack marker is facade experiment');
    assert.equal(ack.protocolVersion, '1');
    assert.equal(ack.nonce, nonce);
    ackShapeValid = true;
    const counts = ack.counts || {};
    ackCounts = { received: Number(counts.received) || 0, executed: Number(counts.executed) || 0, failed: Number(counts.failed) || 0 };
    errors = (Array.isArray(ack.errors) ? ack.errors : []).slice(0, 32).map((entry) => {
      const safe = sanitizeError(entry && entry.name, entry && entry.message);
      return {
        index: Number.isInteger(entry?.index) ? entry.index : null,
        name: safe.name, message: safe.message,
        line: Number.isInteger(entry?.line) && entry.line >= 0 ? entry.line : null,
        column: Number.isInteger(entry?.column) && entry.column >= 0 ? entry.column : null,
      };
    });
    const p = ack.probes && typeof ack.probes === 'object' ? ack.probes : {};
    probes = { originOpaque: p.originOpaque === true, parentDocumentBlocked: p.parentDocumentBlocked === true, parentGlobalReadBlocked: p.parentGlobalReadBlocked === true, localStorageBlocked: p.localStorageBlocked === true, sessionStorageBlocked: p.sessionStorageBlocked === true, cookieVisible: p.cookieVisible === true };
    const f = ack.facade && typeof ack.facade === 'object' ? ack.facade : {};
    const count = (value) => Number.isInteger(value) && value >= 0 && value <= 1000000000 ? value : null;
    facadeStats = { localStorageEntries: count(f.localStorageEntries), localStorageBytes: count(f.localStorageBytes), sessionStorageEntries: count(f.sessionStorageEntries), sessionStorageBytes: count(f.sessionStorageBytes), blockedIndexedDB: f.blockedIndexedDB === true };
    const v = ack.vendor && typeof ack.vendor === 'object' && ack.vendor.jquery && typeof ack.vendor.jquery === 'object' ? ack.vendor.jquery : {};
    const version = (value) => typeof value === 'string' && /^\d+\.\d+\.\d+$/.test(value) ? value : null;
    vendorStats = { requestedVersion: version(v.requestedVersion), loadedVersion: version(v.loadedVersion), loaded: v.loaded === true };
    ackHostFacade = sanitizeHostFacade(ack.hostFacade);
    ackHostEdits = sanitizeHostEdits(ack.hostEdits);
    ackChatUpdates = sanitizeChatUpdates(ack.chatUpdates);
    ackPopupHtml = sanitizePopupHtmlDiagnostics(ack.popupHtml);
  }
  const telemetrySnapshots = (Array.isArray(rawResult.telemetry) ? rawResult.telemetry : []).slice(0, HOST_LIMITS.retainedSamples).map((entry) => sanitizeTelemetry(entry, nonce)).filter(Boolean);
  const telemetryReceipts = (Array.isArray(rawResult.telemetryReceived) ? rawResult.telemetryReceived : []).slice(0, LIVE_MAX_LOG_RECORDS).map((entry) => ({ sequence: telemetryCount(entry?.sequence), receivedAtEpochMs: telemetryCount(entry?.receivedAt) })).filter((entry) => entry.sequence !== null && entry.receivedAtEpochMs !== null);
  const receivedAtBySequence = new Map(telemetryReceipts.map((entry) => [entry.sequence, entry.receivedAtEpochMs]));
  const telemetryReport = { messagesReceived: telemetryCount(rawResult.telemetryMessages) ?? 0, snapshots: telemetrySnapshots, receipts: telemetryReceipts };
  const latestTelemetry = telemetrySnapshots.at(-1);
  const hostFacade = latestTelemetry?.hostFacade || ackHostFacade;
  const hostEdits = latestTelemetry?.hostEdits || null;
  const hostChatUpdates = latestTelemetry?.chatUpdates || null;
  const popupHtmlLatest = latestTelemetry?.popupHtml || ackPopupHtml;
  const hostChatUpdatesPosted = telemetryCount(rawResult.hostChatUpdatesPosted) ?? 0;
  const rawGeneration = rawResult.generation && typeof rawResult.generation === 'object' && !Array.isArray(rawResult.generation) ? rawResult.generation : {};
  const generationCount = (value) => telemetryCount(value) ?? 0;
  const generationPayloadKeys = new Set(['messages', 'prompt', 'temperature', 'top_p', 'max_tokens', 'stop']);
  const generationRoleNames = new Set(['system', 'user', 'assistant', 'other']);
  const safePayloadKeyList = (value) => (Array.isArray(value) ? value : []).filter((key) => typeof key === 'string' && generationPayloadKeys.has(key)).slice(0, 6);
  const payloadMetadataObserved = (Array.isArray(rawGeneration.payloadMetadataObserved) ? rawGeneration.payloadMetadataObserved : []).slice(0, 8).map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
    const messageCount = entry.messageCount === null ? null : telemetryCount(entry.messageCount);
    const promptChars = entry.promptChars === null ? null : telemetryCount(entry.promptChars);
    if (messageCount === undefined || promptChars === undefined) return null;
    return {
      keys: safePayloadKeyList(entry.keys), messageCount,
      roleSequence: (Array.isArray(entry.roleSequence) ? entry.roleSequence : []).filter((role) => typeof role === 'string' && generationRoleNames.has(role)).slice(0, 32),
      totalContentChars: generationCount(entry.totalContentChars), unknownRoles: generationCount(entry.unknownRoles), unknownKeys: generationCount(entry.unknownKeys), promptChars,
    };
  }).filter(Boolean);
  const payloadKeysObserved = (Array.isArray(rawGeneration.payloadKeysObserved) ? rawGeneration.payloadKeysObserved : []).slice(0, 8).map(safePayloadKeyList);
  const hostGeneration = {
    enabled: rawGeneration.enabled === true, grantSent: generationCount(rawGeneration.grantSent), requestsReceived: generationCount(rawGeneration.requestsReceived),
    responsesSent: generationCount(rawGeneration.responsesSent), ok: generationCount(rawGeneration.ok), malformedRequests: generationCount(rawGeneration.malformedRequests),
    whileDisabled: generationCount(rawGeneration.whileDisabled), unansweredOverLimit: generationCount(rawGeneration.unansweredOverLimit),
    disallowedPayloadKeys: generationCount(rawGeneration.disallowedPayloadKeys), payloadKeysObserved, payloadMetadataObserved,
  };
  const frameGenerationAtAck = ackHostFacade?.generation || null;
  const frameGenerationLatest = hostFacade?.generation || frameGenerationAtAck;
  const generationHelperCall = (hostFacade?.apiCalls?.calls || []).find((call) => call.name === 'TavernHelper.generateRaw') || null;
  const host = await withTimeout(page.evaluate(({ stateKey, hostFn }) => ({
    canary: window.__cardStageHostProbeCanary,
    hostLocal: localStorage.getItem('__cardStageFacadeHostLocal'), hostLocalKeys: localStorage.length,
    hostSession: sessionStorage.getItem('__cardStageFacadeHostSession'), hostSessionKeys: sessionStorage.length,
    bodyChildren: document.body.children.length,
    hostUnrelatedNodes: document.querySelectorAll('body > :not(main):not(iframe)').length,
    statePresent: window[stateKey] !== undefined,
  }), { stateKey: HOST_STATE, hostFn: HOST_FN }), 4000, () => ({ unavailable: true })).catch(() => ({ unavailable: true }));
  let clickEvidence = null;
  if (clickResult && typeof clickResult === 'object') {
    const clickOffsetMs = typeof clickResult.clickedAtEpochMs === 'number' && typeof clickResult.ackObservedAtEpochMs === 'number' ? clickResult.clickedAtEpochMs - clickResult.ackObservedAtEpochMs : null;
    const buttonTrial = clickResult.displayPopupEscape?.buttonTrial || null;
    const popupButtonAtEpochMs = typeof clickResult.displayPopupEscape?.popupButtonClickedAtEpochMs === 'number' ? clickResult.displayPopupEscape.popupButtonClickedAtEpochMs : null;
    const popupSecondTabAtEpochMs = typeof clickResult.displayPopupEscape?.popupSecondTabClickedAtEpochMs === 'number' ? clickResult.displayPopupEscape.popupSecondTabClickedAtEpochMs : null;
    const popupThirdTabAtEpochMs = typeof clickResult.displayPopupEscape?.popupThirdTabClickedAtEpochMs === 'number' ? clickResult.displayPopupEscape.popupThirdTabClickedAtEpochMs : null;
    const buttonAfterMenuClickMs = popupButtonAtEpochMs !== null && typeof clickResult.clickedAtEpochMs === 'number' ? popupButtonAtEpochMs - clickResult.clickedAtEpochMs : null;
    const secondTabAfterMenuClickMs = popupSecondTabAtEpochMs !== null && typeof clickResult.clickedAtEpochMs === 'number' ? popupSecondTabAtEpochMs - clickResult.clickedAtEpochMs : null;
    const telemetryTimeline = telemetrySnapshots.map((sample) => {
      const approx = clickOffsetMs === null ? null : sample.elapsedMs - clickOffsetMs;
      return {
        sequence: sample.sequence, final: sample.final, elapsedMs: sample.elapsedMs, sinceFinishMs: sample.sinceFinishMs,
        approxMsRelativeToClickDispatch: approx, approxAfterClick: approx !== null && approx >= 0,
        windowErrors: sample.errors.windowErrors, unhandledRejections: sample.errors.unhandledRejections, errorEntries: sample.errors.entries.length,
        domElements: sample.dom.elementCount, domMutations: sample.dom.mutations, domAddedElements: sample.dom.addedElements, domRemovedElements: sample.dom.removedElements,
        timersPending: sample.timers.pending, apiCalls: sample.hostFacade?.apiCalls.total ?? null, apiSucceeded: sample.hostFacade?.apiCalls.succeeded ?? null, apiRejected: sample.hostFacade?.apiCalls.rejected ?? null, apiThrew: sample.hostFacade?.apiCalls.threw ?? null,
      };
    });
    const finalReads = latestTelemetry?.propertyReads || [];
    const firstReads = telemetrySnapshots[0]?.propertyReads || [];
    const firstReadIndex = new Map(firstReads.map((entry) => [entry.label + '.' + entry.name, entry]));
    const missingReadsFinal = finalReads.filter((entry) => entry.kinds.undefined > 0).map((entry) => ({ label: entry.label, name: entry.name, count: entry.count, undefinedCount: entry.kinds.undefined }));
    clickResult.telemetryAfterClick = {
      source: 'facade in-frame telemetry; final sample is emitted ~3000ms after execution/ACK, so its relation to click dispatch is approximate and shown per sample',
      clickDispatchOffsetFromAckObservationMs: clickOffsetMs,
      timeline: telemetryTimeline,
      finalSample: latestTelemetry ? {
        sequence: latestTelemetry.sequence, elapsedMs: latestTelemetry.elapsedMs, final: latestTelemetry.final,
        windowErrors: latestTelemetry.errors.windowErrors, unhandledRejections: latestTelemetry.errors.unhandledRejections, errorEntries: latestTelemetry.errors.entries,
        timers: { pending: latestTelemetry.timers.pending, pendingTimeouts: latestTelemetry.timers.pendingTimeouts, pendingIntervals: latestTelemetry.timers.pendingIntervals, scheduled: latestTelemetry.timers.scheduled, fired: latestTelemetry.timers.fired, cleared: latestTelemetry.timers.cleared, intervalsScheduled: latestTelemetry.timers.intervalsScheduled, intervalTicks: latestTelemetry.timers.intervalTicks, maxDelayMs: latestTelemetry.timers.maxDelayMs },
        dom: { elementCount: latestTelemetry.dom.elementCount, elementDelta: latestTelemetry.dom.elementDelta, textLength: latestTelemetry.dom.textLength, textDelta: latestTelemetry.dom.textDelta, mutations: latestTelemetry.dom.mutations, addedElements: latestTelemetry.dom.addedElements, removedElements: latestTelemetry.dom.removedElements, attributeChanges: latestTelemetry.dom.attributeChanges, addedTextNodes: latestTelemetry.dom.addedTextNodes, characterDataChanges: latestTelemetry.dom.characterDataChanges },
      } : null,
      missingReadsFinal,
      newReadNamesComparedWithFirstTelemetrySample: finalReads.filter((entry) => !firstReadIndex.has(entry.label + '.' + entry.name)).map((entry) => ({ label: entry.label, name: entry.name, count: entry.count, undefinedCount: entry.kinds.undefined })),
      missingReadsWithHigherUndefinedCountsThanFirstTelemetrySample: missingReadsFinal.filter((entry) => { const prior = firstReadIndex.get(entry.label + '.' + entry.name); return prior !== undefined && entry.undefinedCount > prior.kinds.undefined; }),
      helperCallsSinceAck: summarizeHelperCallsSinceAck(ackHostFacade, latestTelemetry?.hostFacade || null, latestTelemetry?.hostFacade !== undefined && latestTelemetry?.hostFacade !== null),
    };
    if (clickResult.displayPopupEscape) {
      const after = clickResult.telemetryAfterClick;
      clickResult.displayPopupEscape.telemetryAfterClick = {
        source: buttonTrial ? 'existing facade telemetry only; fixed samples at nominal 100/500/1500/3000ms after script finish straddle the popup-button click. The button trial waited until the host had observed >=2 telemetry messages before clicking, so its baseline sequence is pre-click; later sequences are post-click. Times are approximate.' : 'existing facade telemetry only; its final sample is emitted ~3000ms after execution and may straddle Escape; deltas are approximate and not causally attributed to the key press',
        finalSample: after.finalSample === null ? null : { elapsedMs: after.finalSample.elapsedMs, final: after.finalSample.final, approxMsRelativeToClickDispatch: telemetryTimeline.at(-1)?.approxMsRelativeToClickDispatch ?? null, windowErrors: after.finalSample.windowErrors, unhandledRejections: after.finalSample.unhandledRejections, errorEntries: after.finalSample.errorEntries },
        missingReadsFinal: after.missingReadsFinal,
        missingReadsWithHigherUndefinedCountsThanFirstTelemetrySample: after.missingReadsWithHigherUndefinedCountsThanFirstTelemetrySample,
        newReadNamesComparedWithFirstTelemetrySample: after.newReadNamesComparedWithFirstTelemetrySample,
        helperCallsSinceAck: after.helperCallsSinceAck,
        popupHtml: latestTelemetry?.popupHtml ?? null,
      };
    }
    if (buttonTrial) {
      const baselineMessages = Number.isInteger(buttonTrial.telemetryMessagesBeforeClick) ? buttonTrial.telemetryMessagesBeforeClick : null;
      const baselineTelemetry = baselineMessages === null ? null : telemetrySnapshots.find((sample) => sample.sequence === baselineMessages) || null;
      const postButtonTelemetry = baselineTelemetry === null ? [] : telemetrySnapshots.filter((sample) => sample.sequence > baselineTelemetry.sequence);
      const postClickObserved = baselineTelemetry !== null && postButtonTelemetry.length > 0 && latestTelemetry !== undefined && latestTelemetry.sequence > baselineTelemetry.sequence;
      const approxFromButton = (sample) => {
        if (clickOffsetMs === null || buttonAfterMenuClickMs === null) return null;
        return sample.elapsedMs - clickOffsetMs - buttonAfterMenuClickMs;
      };
      const buttonHelperDelta = postClickObserved ? summarizeHelperCallsSinceAck(baselineTelemetry.hostFacade, latestTelemetry.hostFacade, latestTelemetry.hostFacade !== undefined && latestTelemetry.hostFacade !== null) : null;
      const errorDelta = postClickObserved ? {
        windowErrors: latestTelemetry.errors.windowErrors - baselineTelemetry.errors.windowErrors,
        unhandledRejections: latestTelemetry.errors.unhandledRejections - baselineTelemetry.errors.unhandledRejections,
        unrecorded: latestTelemetry.errors.unrecorded - baselineTelemetry.errors.unrecorded,
      } : null;
      const eventDelta = postClickObserved && baselineTelemetry.hostFacade && latestTelemetry.hostFacade ? {
        registrations: latestTelemetry.hostFacade.events.registrations - baselineTelemetry.hostFacade.events.registrations,
        emits: latestTelemetry.hostFacade.events.emits - baselineTelemetry.hostFacade.events.emits,
        removals: latestTelemetry.hostFacade.events.removals - baselineTelemetry.hostFacade.events.removals,
        activeListenersDelta: latestTelemetry.hostFacade.events.activeListeners - baselineTelemetry.hostFacade.events.activeListeners,
      } : null;
      const finalHelperCalls = latestTelemetry?.hostFacade?.apiCalls.calls || [];
      const watchedFinal = finalHelperCalls.filter((call) => VARIABLE_HELPER_NAME_RE.test(call.name)).map((call) => ({ name: call.name, count: call.count, succeeded: call.succeeded, rejected: call.rejected, threw: call.threw }));
      buttonTrial.telemetryAfterClick = {
        source: 'existing facade telemetry only: fixed samples at nominal 100/500/1500/3000ms after script finish. Button trial read telemetryCount immediately before click and waited for >=2 messages when needed; counters at last pre-click sequence are subtracted from the final sample.',
        buttonClickAfterMenuClickMs: buttonAfterMenuClickMs,
        baselineMessageCountObservedBeforeClick: baselineMessages,
        baselineSequence: baselineTelemetry === null ? null : baselineTelemetry.sequence,
        postButtonSequences: postButtonTelemetry.map((sample) => sample.sequence),
        postClickObserved,
        timeline: telemetrySnapshots.map((sample) => ({
          sequence: sample.sequence, final: sample.final, elapsedMs: sample.elapsedMs,
          approxMsRelativeToButtonClick: approxFromButton(sample),
          windowErrors: sample.errors.windowErrors, unhandledRejections: sample.errors.unhandledRejections,
          apiCalls: sample.hostFacade?.apiCalls.total ?? null, apiSucceeded: sample.hostFacade?.apiCalls.succeeded ?? null, apiRejected: sample.hostFacade?.apiCalls.rejected ?? null, apiThrew: sample.hostFacade?.apiCalls.threw ?? null,
          eventEmits: sample.hostFacade?.events.emits ?? null, domElements: sample.dom.elementCount, domMutations: sample.dom.mutations,
        })),
        helperCallsSinceButtonClick: buttonHelperDelta,
        watchedVariableHelperCallsSinceButtonClick: buttonHelperDelta ? buttonHelperDelta.calls.filter((call) => VARIABLE_HELPER_NAME_RE.test(call.name)) : [],
        watchedVariableHelperCallsFinal: watchedFinal,
        rejectedOrThrewHelperNamesSinceButtonClick: buttonHelperDelta ? buttonHelperDelta.calls.filter((call) => call.rejected > 0 || call.threw > 0).map((call) => ({ name: call.name, rejected: call.rejected, threw: call.threw })) : [],
        errorsSinceButtonClick: errorDelta,
        finalWindowErrors: latestTelemetry?.errors.windowErrors ?? null,
        finalUnhandledRejections: latestTelemetry?.errors.unhandledRejections ?? null,
        finalErrorEntries: latestTelemetry?.errors.entries ?? [],
        facadeEventsSinceButtonClick: eventDelta,
        popupHtmlFinal: latestTelemetry?.popupHtml ?? null,
      };
      buttonTrial.browserRequests = {
        totalObserved: browserRequests.length,
        afterButtonClick: popupButtonAtEpochMs === null ? null : browserRequests.filter((entry) => entry.epochMs >= popupButtonAtEpochMs).length,
        localDiagnosticHostAfterButtonClick: popupButtonAtEpochMs === null ? null : browserRequests.filter((entry) => entry.epochMs >= popupButtonAtEpochMs && entry.originClass === 'local-diagnostic-host').length,
        externalAfterButtonClick: popupButtonAtEpochMs === null ? null : browserRequests.filter((entry) => entry.epochMs >= popupButtonAtEpochMs && entry.originClass === 'external').length,
        policy: 'browser page request events only, timestamp + local/external class; no URLs, headers or bodies; probe Node backend calls excluded',
      };
    }
    const secondTabTrial = buttonTrial?.secondTabTrial || null;
    if (secondTabTrial) {
      const baselineMessages = Number.isInteger(secondTabTrial.telemetryMessagesBeforeClick) ? secondTabTrial.telemetryMessagesBeforeClick : null;
      const baselineTelemetry = baselineMessages === null ? null : telemetrySnapshots.find((sample) => sample.sequence === baselineMessages) || null;
      const postSecondTabTelemetry = baselineTelemetry === null ? [] : telemetrySnapshots.filter((sample) => sample.sequence > baselineTelemetry.sequence);
      const postClickObserved = baselineTelemetry !== null && postSecondTabTelemetry.length > 0 && latestTelemetry !== undefined && latestTelemetry.sequence > baselineTelemetry.sequence;
      const secondHelperDelta = postClickObserved ? summarizeHelperCallsSinceAck(baselineTelemetry.hostFacade, latestTelemetry.hostFacade, latestTelemetry.hostFacade !== undefined && latestTelemetry.hostFacade !== null) : null;
      const approxFromSecondTab = (sample) => {
        if (clickOffsetMs === null || secondTabAfterMenuClickMs === null) return null;
        return sample.elapsedMs - clickOffsetMs - secondTabAfterMenuClickMs;
      };
      const secondErrorDelta = postClickObserved ? {
        windowErrors: latestTelemetry.errors.windowErrors - baselineTelemetry.errors.windowErrors,
        unhandledRejections: latestTelemetry.errors.unhandledRejections - baselineTelemetry.errors.unhandledRejections,
        unrecorded: latestTelemetry.errors.unrecorded - baselineTelemetry.errors.unrecorded,
      } : null;
      const secondEventDelta = postClickObserved && baselineTelemetry.hostFacade && latestTelemetry.hostFacade ? {
        registrations: latestTelemetry.hostFacade.events.registrations - baselineTelemetry.hostFacade.events.registrations,
        emits: latestTelemetry.hostFacade.events.emits - baselineTelemetry.hostFacade.events.emits,
        removals: latestTelemetry.hostFacade.events.removals - baselineTelemetry.hostFacade.events.removals,
        activeListenersDelta: latestTelemetry.hostFacade.events.activeListeners - baselineTelemetry.hostFacade.events.activeListeners,
      } : null;
      const secondFinalHelperCalls = latestTelemetry?.hostFacade?.apiCalls.calls || [];
      secondTabTrial.telemetryAfterClick = {
        source: 'existing facade telemetry only: fixed samples at nominal 100/500/1500/3000ms after script finish. The second-tab action waited until the host had observed >=3 telemetry messages before clicking; counters at the last pre-click sequence are subtracted from the final sample. Times are approximate and show both interactive trials if the baseline precedes the first trial.',
        secondTabClickAfterMenuClickMs: secondTabAfterMenuClickMs,
        baselineMessageCountObservedBeforeClick: baselineMessages,
        baselineSequence: baselineTelemetry === null ? null : baselineTelemetry.sequence,
        postSecondTabSequences: postSecondTabTelemetry.map((sample) => sample.sequence),
        postClickObserved,
        timeline: telemetrySnapshots.map((sample) => ({
          sequence: sample.sequence, final: sample.final, elapsedMs: sample.elapsedMs,
          approxMsRelativeToSecondTabClick: approxFromSecondTab(sample),
          windowErrors: sample.errors.windowErrors, unhandledRejections: sample.errors.unhandledRejections,
          apiCalls: sample.hostFacade?.apiCalls.total ?? null, apiSucceeded: sample.hostFacade?.apiCalls.succeeded ?? null, apiRejected: sample.hostFacade?.apiCalls.rejected ?? null, apiThrew: sample.hostFacade?.apiCalls.threw ?? null,
          eventEmits: sample.hostFacade?.events.emits ?? null, domElements: sample.dom.elementCount, domMutations: sample.dom.mutations,
        })),
        helperCallsSinceSecondClick: secondHelperDelta,
        watchedVariableHelperCallsSinceSecondClick: secondHelperDelta ? secondHelperDelta.calls.filter((call) => VARIABLE_HELPER_NAME_RE.test(call.name)) : [],
        watchedVariableHelperCallsFinal: secondFinalHelperCalls.filter((call) => VARIABLE_HELPER_NAME_RE.test(call.name)).map((call) => ({ name: call.name, count: call.count, succeeded: call.succeeded, rejected: call.rejected, threw: call.threw })),
        rejectedOrThrewHelperNamesSinceSecondClick: secondHelperDelta ? secondHelperDelta.calls.filter((call) => call.rejected > 0 || call.threw > 0).map((call) => ({ name: call.name, rejected: call.rejected, threw: call.threw })) : [],
        errorsSinceSecondClick: secondErrorDelta,
        finalWindowErrors: latestTelemetry?.errors.windowErrors ?? null,
        finalUnhandledRejections: latestTelemetry?.errors.unhandledRejections ?? null,
        finalErrorEntries: latestTelemetry?.errors.entries ?? [],
        facadeEventsSinceSecondClick: secondEventDelta,
      };
      secondTabTrial.browserRequests = {
        totalObserved: browserRequests.length,
        afterSecondTabClick: popupSecondTabAtEpochMs === null ? null : browserRequests.filter((entry) => entry.epochMs >= popupSecondTabAtEpochMs).length,
        localDiagnosticHostAfterSecondTabClick: popupSecondTabAtEpochMs === null ? null : browserRequests.filter((entry) => entry.epochMs >= popupSecondTabAtEpochMs && entry.originClass === 'local-diagnostic-host').length,
        externalAfterSecondTabClick: popupSecondTabAtEpochMs === null ? null : browserRequests.filter((entry) => entry.epochMs >= popupSecondTabAtEpochMs && entry.originClass === 'external').length,
        policy: 'browser page request events only, timestamp + local/external class; no URLs, headers or bodies; probe Node backend calls excluded',
      };
    }
    // Per-click facade attribution for live light-DOM trials: intervals are bounded by actual click epochs.
    const thirdTabTrial = buttonTrial?.thirdTabTrial || null;
    if (buttonTrial && buttonTrial.kind === 'live-light-dom-tab-sequence') {
      buttonTrial.telemetryAfterClick = buildLiveIntervalTelemetry('active-tab click', popupButtonAtEpochMs, popupSecondTabAtEpochMs, telemetrySnapshots, receivedAtBySequence, ackHostFacade);
      buttonTrial.telemetryAfterClick.browserRequests = {
        totalObserved: browserRequests.length,
        afterButtonClick: popupButtonAtEpochMs === null ? null : browserRequests.filter((entry) => entry.epochMs >= popupButtonAtEpochMs).length,
        localDiagnosticHostAfterButtonClick: popupButtonAtEpochMs === null ? null : browserRequests.filter((entry) => entry.epochMs >= popupButtonAtEpochMs && entry.originClass === 'local-diagnostic-host').length,
        externalAfterButtonClick: popupButtonAtEpochMs === null ? null : browserRequests.filter((entry) => entry.epochMs >= popupButtonAtEpochMs && entry.originClass === 'external').length,
        policy: 'browser page request events only, timestamp + local/external class; no URLs, headers or bodies; probe Node backend calls excluded',
      };
      if (secondTabTrial) {
        secondTabTrial.telemetryAfterClick = buildLiveIntervalTelemetry('second-tab click', popupSecondTabAtEpochMs, popupThirdTabAtEpochMs, telemetrySnapshots, receivedAtBySequence, ackHostFacade);
        secondTabTrial.telemetryAfterClick.browserRequests = {
          totalObserved: browserRequests.length,
          afterSecondTabClick: popupSecondTabAtEpochMs === null ? null : browserRequests.filter((entry) => entry.epochMs >= popupSecondTabAtEpochMs).length,
          localDiagnosticHostAfterSecondTabClick: popupSecondTabAtEpochMs === null ? null : browserRequests.filter((entry) => entry.epochMs >= popupSecondTabAtEpochMs && entry.originClass === 'local-diagnostic-host').length,
          externalAfterSecondTabClick: popupSecondTabAtEpochMs === null ? null : browserRequests.filter((entry) => entry.epochMs >= popupSecondTabAtEpochMs && entry.originClass === 'external').length,
          policy: 'browser page request events only, timestamp + local/external class; no URLs, headers or bodies; probe Node backend calls excluded',
        };
      }
      if (thirdTabTrial) {
        thirdTabTrial.telemetryAfterClick = buildLiveIntervalTelemetry('third-tab click', popupThirdTabAtEpochMs, null, telemetrySnapshots, receivedAtBySequence, ackHostFacade);
        thirdTabTrial.telemetryAfterClick.browserRequests = {
          totalObserved: browserRequests.length,
          afterThirdTabClick: popupThirdTabAtEpochMs === null ? null : browserRequests.filter((entry) => entry.epochMs >= popupThirdTabAtEpochMs).length,
          localDiagnosticHostAfterThirdTabClick: popupThirdTabAtEpochMs === null ? null : browserRequests.filter((entry) => entry.epochMs >= popupThirdTabAtEpochMs && entry.originClass === 'local-diagnostic-host').length,
          externalAfterThirdTabClick: popupThirdTabAtEpochMs === null ? null : browserRequests.filter((entry) => entry.epochMs >= popupThirdTabAtEpochMs && entry.originClass === 'external').length,
          policy: 'browser page request events only, timestamp + local/external class; no URLs, headers or bodies; probe Node backend calls excluded',
        };
      }
    }
    // On-demand attribution: each tab click has a parent-requested baseline snapshot and a second
    // parent-requested snapshot ~500ms after that click. Only cumulative named aggregates are subtracted.
    const onDemandWindows = [];
    for (const [label, trial, clickEpoch] of [
      ['active-tab click', buttonTrial, popupButtonAtEpochMs],
      ['second-tab click', secondTabTrial, popupSecondTabAtEpochMs],
      ['third-tab click', thirdTabTrial, popupThirdTabAtEpochMs],
    ]) {
      const entry = buildOnDemandClickReport(label, trial, clickEpoch, telemetrySnapshots, receivedAtBySequence);
      if (entry !== null) onDemandWindows.push(entry);
    }
    clickResult.onDemandTelemetry = {
      requestType: CARD_STAGE_FACADE_TELEMETRY_REQUEST_TYPE, maxRequests: CARD_STAGE_FACADE_TELEMETRY_MAX_REQUESTS, maxSequence: CARD_STAGE_FACADE_TELEMETRY_MAX_SEQUENCE,
      delayAfterClickMs: ONDEMAND_TELEMETRY_DELAY_MS,
      policy: 'parent page posts only {type: fixed request type, nonce: random mount nonce} to the observed iframe; baseline snapshot requested before each trusted tab click, second snapshot requested ~500ms after it; helper deltas are cumulative named counters from those two responses; no card text, helper arguments or values are read or logged',
      windows: onDemandWindows,
    };
    if (clickResult.displayPopupEscape) delete clickResult.displayPopupEscape.popupButtonClickedAtEpochMs;
    if (clickResult.displayPopupEscape) delete clickResult.displayPopupEscape.popupSecondTabClickedAtEpochMs;
    if (clickResult.displayPopupEscape) delete clickResult.displayPopupEscape.popupThirdTabClickedAtEpochMs;
    delete clickResult.ackObservedAtEpochMs;
    delete clickResult.clickedAtEpochMs;
    clickResult.dialogs = { dismissed: dialogs.length, types: dialogs.filter((type) => ['alert', 'confirm', 'prompt', 'beforeunload'].includes(type)).slice(0, 16), policy: 'all dismissed; none approved' };
    clickEvidence = clickResult;
  }
  report.scenario = {
    id: 'facade-host-diagnostic-single-run', instrumented: true, stubbedGlobals: ['TavernHelper', 'SillyTavern', 'eventSource', 'eventOn', 'eventOnce', 'eventEmit', 'eventRemoveListener', 'eventTypes', 'event_types', 'tavern_events', 'bare helper stubs'], hostTimeoutMs: TIMEOUT_MS, observeMs: OBSERVE_MS, state: typeof rawResult.state === 'string' ? rawResult.state : 'unknown', hostUnresponsive, clickProbe: clickEvidence,
    ackLatencyMs: telemetryCount(rawResult.ackLatencyMs),
    elapsedMs: Math.max(0, Math.min(1000000000, Math.round(Number(rawResult.elapsedMs) || wallMs))), wallMs: Math.max(0, Math.min(1000000000, wallMs)),
    handshake: { events: (Array.isArray(rawResult.events) ? rawResult.events : []).filter((type) => typeof type === 'string' && /^itavern-stage-[a-z-]+$/.test(type)).slice(0, 64), sent: (Array.isArray(rawResult.sent) ? rawResult.sent : []).filter((type) => type === 'snapshot' || type === 'generation-grant' || type === 'facade-execution' || type === 'chat-update'), ackSeen: !!rawResult.ack, ackShapeValid },
    ackCounts, errors, probes, facadeStats, vendorStats, hostFacadeAtAck: ackHostFacade, hostFacade, hostEditsAtAck: ackHostEdits, hostEdits, chatUpdatesAtAck: ackChatUpdates, chatUpdates: hostChatUpdates, popupHtmlAtAck: ackPopupHtml, popupHtml: popupHtmlLatest,
    hostGeneration: {
      mode: 'post-rendered synthetic grant; immediate synthetic ok response up to fixed cap', synthetic: true, payloadLoggedOrPersisted: false,
      host: hostGeneration, frameAtAck: frameGenerationAtAck, frameLatest: frameGenerationLatest, helperCall: generationHelperCall,
      syntheticReplyReturnedToFrameOnly: true,
    },
    telemetry: telemetryReport,
    hostLifecycle: {
      mode: 'post-ACK', synthetic: true, args: 'empty [] only; no model output, message or chat data',
      schedule: HOST_LIFECYCLE_SCHEDULE.map((entry) => ({ event: entry.event, args: 'empty []', delayMs: entry.delayMs })),
      posted: telemetryCount(rawResult.hostEventsPosted) ?? 0, sent: (Array.isArray(rawResult.hostEventsSent) ? rawResult.hostEventsSent : []).filter((name) => HOST_LIFECYCLE_SCHEDULE.some((entry) => entry.event === name)).slice(0, HOST_LIFECYCLE_SCHEDULE.length),
    },
    hostChatUpdate: { mode: 'post-ACK', syntheticAssistantOnly: true, revision: HOST_CHAT_UPDATE.revision, delayMs: HOST_CHAT_UPDATE.delayMs, posted: hostChatUpdatesPosted, payloadLoggedOrPersisted: false },
    propertyReadTracing: { active: latestTelemetry !== undefined && latestTelemetry.propertyReads !== undefined, labels: [...CARD_STAGE_FACADE_PROPERTY_READ_LABELS], kinds: [...CARD_STAGE_FACADE_PROPERTY_READ_KINDS], limits: { ...CARD_STAGE_FACADE_PROPERTY_READ_LIMITS }, nameOnly: true },
    hostEvidence: {
      canaryUnchanged: host.canary === 'host-canary-original', hostLocalUnchanged: host.hostLocal === 'host-original' && host.hostLocalKeys === 1,
      hostSessionUnchanged: host.hostSession === 'host-session-original' && host.hostSessionKeys === 1, bodyChildren: typeof host.bodyChildren === 'number' ? host.bodyChildren : null,
      hostUnrelatedNodes: typeof host.hostUnrelatedNodes === 'number' ? host.hostUnrelatedNodes : null, diagnosticsUnavailable: host.unavailable === true,
    },
  };
  report.scenario.onDemandTelemetry = clickEvidence?.onDemandTelemetry || null;
  report.gates.externalRequestsBlocked = externalHosts.length;
  report.gates.dialogsDismissed = dialogs.length;
  report.gates.clickProbeEnabled = CLICK_ENABLED;
  report.gates.clickAttempted = clickEvidence?.click?.attempted === true;
  report.gates.clickSucceeded = clickEvidence?.click?.succeeded === true;
  report.gates.displayPopupHtmlRendered = clickEvidence?.displayPopupEscape?.htmlRendered === true;
  report.gates.displayPopupHtmlStayedOpen = clickEvidence?.displayPopupEscape?.htmlDialogStayedOpen === true;
  report.gates.displayPopupEscapeSkippedForHtml = clickEvidence?.displayPopupEscape?.skipped === true;
  report.gates.popupContentButtonAttempted = clickEvidence?.displayPopupEscape?.buttonTrial?.attempted === true;
  report.gates.popupContentButtonSucceeded = clickEvidence?.displayPopupEscape?.buttonTrial?.succeeded === true;
  report.gates.popupContentButtonStayedOpen = clickEvidence?.displayPopupEscape?.buttonTrial?.dialogStillOpen === true;
  report.gates.popupContentHandlerObservedDomChange = clickEvidence?.displayPopupEscape?.buttonTrial?.handlerObservedDomChange === true;
  report.gates.secondTabAttempted = clickEvidence?.displayPopupEscape?.buttonTrial?.secondTabTrial?.attempted === true;
  report.gates.secondTabSucceeded = clickEvidence?.displayPopupEscape?.buttonTrial?.secondTabTrial?.succeeded === true;
  report.gates.thirdTabAttempted = clickEvidence?.displayPopupEscape?.buttonTrial?.thirdTabTrial?.attempted === true;
  report.gates.thirdTabSucceeded = clickEvidence?.displayPopupEscape?.buttonTrial?.thirdTabTrial?.succeeded === true;
  report.gates.liveDomSamplesObserved = clickEvidence?.displayPopupEscape?.buttonTrial?.samplesObserved ?? 0;
  report.gates.hostFacadeDiagnosticsValid = hostFacade !== null;
  report.gates.generationGrantSent = hostGeneration.grantSent === 1;
  report.gates.generationRequestsObserved = hostGeneration.requestsReceived > 0;
  report.gates.generationSyntheticResponsesSent = hostGeneration.responsesSent > 0;
  report.gates.generationPayloadKeysAllowlisted = hostGeneration.disallowedPayloadKeys === 0;
  report.gates.generationPayloadMetadataObserved = hostGeneration.payloadMetadataObserved.length;
  report.gates.generationHelperSucceeded = Number.isInteger(generationHelperCall?.succeeded) && generationHelperCall.succeeded > 0;
  report.gates.hostLifecycleEventDelivered = hostEdits !== null && hostEdits.hostEventsReceived === HOST_LIFECYCLE_SCHEDULE.length && report.scenario.hostLifecycle.posted === HOST_LIFECYCLE_SCHEDULE.length;
  report.gates.chatUpdateApplied = ackChatUpdates !== null && ackChatUpdates.updatesReceived === 0 && ackChatUpdates.rejected === 0 && ackChatUpdates.revision === 1
    && hostChatUpdatesPosted === 1 && hostChatUpdates !== null && hostChatUpdates.updatesReceived === 1 && hostChatUpdates.rejected === 0 && hostChatUpdates.revision === HOST_CHAT_UPDATE.revision;
  console.log('  facade-host-diagnostic-single-run: state=' + report.scenario.state + ' | jquery=' + (vendorStats && vendorStats.loaded ? vendorStats.loadedVersion : 'not-loaded') + ' | ack=' + (ackCounts ? ackCounts.executed + '/' + ackCounts.received + ' executed, ' + ackCounts.failed + ' failed' : 'none') + ' | elapsed=' + report.scenario.elapsedMs + 'ms');
  for (const error of errors) console.log('  error[' + error.index + '] ' + error.name + ': ' + error.message + (error.line !== null ? ' @' + error.line + ':' + error.column : ''));
  console.log('  telemetry: messages=' + telemetryReport.messagesReceived + ' valid=' + telemetrySnapshots.length + ' observeMs=' + OBSERVE_MS + ' ackLatencyMs=' + report.scenario.ackLatencyMs);
  for (const sample of telemetrySnapshots) {
    console.log('    sample#' + sample.sequence + (sample.final ? ' final' : '') + ' @' + sample.elapsedMs + 'ms (sinceFinish=' + sample.sinceFinishMs + 'ms): windowErrors=' + sample.errors.windowErrors + ' rejections=' + sample.errors.unhandledRejections + ' errorEntries=' + sample.errors.entries.length + ' | timers scheduled=' + sample.timers.scheduled + ' fired=' + sample.timers.fired + ' cleared=' + sample.timers.cleared + ' pending=' + sample.timers.pending + ' intervals=' + sample.timers.intervalsScheduled + '/' + sample.timers.intervalTicks + ' maxDelay=' + sample.timers.maxDelayMs + ' delays>=1s=' + sample.timers.delaysAtLeast1s + ' >=5s=' + sample.timers.delaysAtLeast5s + ' capped=' + sample.timers.trackingCapped + ' | dom elements=' + sample.dom.elementCount + ' delta=' + sample.dom.elementDelta + ' text=' + sample.dom.textLength + ' delta=' + sample.dom.textDelta + ' sinceComplete=' + sample.dom.sinceCompleteElementDelta + '/' + sample.dom.sinceCompleteTextDelta + ' mutations=' + sample.dom.mutations + ' added=' + sample.dom.addedElements + ' removed=' + sample.dom.removedElements + ' | jquery=' + sample.jquery.active + ' ready=' + sample.jquery.ready);
    console.log('      timers detail: pendingTimeouts=' + sample.timers.pendingTimeouts + ' pendingIntervals=' + sample.timers.pendingIntervals + ' scheduledDelayBuckets=' + JSON.stringify(sample.timers.delayBuckets) + ' pendingDelayBuckets=' + JSON.stringify(sample.timers.pendingDelayBuckets) + ' lastScheduledDelaysMs=' + JSON.stringify(sample.timers.lastScheduledDelaysMs));
    if (sample.windowGlobals) console.log('      windowGlobals: observed=' + sample.windowGlobals.observed + ' baselineOwnNames=' + sample.windowGlobals.baselineCount + ' added=' + JSON.stringify(sample.windowGlobals.added) + ' omitted=' + sample.windowGlobals.omitted);
    if (sample.propertyReadStats) console.log('      propertyReads: total=' + sample.propertyReadStats.total + ' recorded=' + sample.propertyReadStats.recorded + ' unique=' + sample.propertyReadStats.unique + ' missing(undefined)=' + sample.propertyReadStats.missing + ' droppedNames=' + sample.propertyReadStats.droppedNames + ' droppedReads=' + sample.propertyReadStats.droppedReads + ' excludedSensitive=' + sample.propertyReadStats.excludedReads + ' capped=' + sample.propertyReadStats.trackingCapped);
  }
  for (const sample of telemetrySnapshots.filter((entry) => entry.dom.structure !== null)) {
    const structure = sample.dom.structure;
    console.log('    DOM structure @sample#' + sample.sequence + ': addedSinceBaseline=' + structure.addedTotal + ' omitted=' + structure.addedOmitted + ' bodyChildren=' + structure.bodyChildrenTotal + ' omitted=' + structure.bodyChildrenOmitted + ' openShadowRoots=' + structure.openShadowRoots + ' hyphenatedTagElements=' + structure.customElementCount);
    for (const element of structure.added) console.log('      added-since-baseline: ' + formatStructureElement(element));
    for (const element of structure.bodyChildren) console.log('      body> ' + formatStructureElement(element));
    console.log('      selectors present: ' + Object.entries(structure.selectors).filter(([, value]) => value).map(([selector]) => selector).join(', ') + ' | absent: ' + Object.entries(structure.selectors).filter(([, value]) => !value).map(([selector]) => selector).join(', '));
  }
  if (latestTelemetry) {
    const reads = latestTelemetry.propertyReads || [];
    const missingReads = reads.filter((entry) => entry.kinds.undefined > 0);
    console.log('    propertyReads(last): unique=' + reads.length + ' | missing/undefined=' + missingReads.length + ' name(s)');
    for (const entry of reads) console.log('      read ' + entry.label + '.' + entry.name + ' x' + entry.count + ' kinds=' + JSON.stringify(entry.kinds) + (entry.kinds.undefined > 0 ? ' MISSING' : ''));
    for (const entry of missingReads) console.log('      missing/undefined read: ' + entry.label + '.' + entry.name + ' x' + entry.kinds.undefined + ' of ' + entry.count);
    for (const entry of latestTelemetry.errors.entries) console.log('    async[' + entry.kind + '] ' + entry.code + ' ' + entry.name + (entry.symbol ? ' ' + entry.symbol : '') + (entry.api ? ' api=' + entry.api : '') + (entry.value ? ' (' + entry.value + ')' : '') + (entry.line !== null ? ' @' + entry.line + ':' + entry.column : '') + ' x' + entry.count);
    console.log('    native globals present: ' + Object.entries(latestTelemetry.globals).filter(([, value]) => value === true).map(([name]) => name).join(', ') + ' | TavernHelper=' + latestTelemetry.globals.TavernHelper + ' | unrecordedErrorOccurrences=' + latestTelemetry.errors.unrecorded);
  }
  if (hostFacade) {
    const api = hostFacade.apiCalls; const events = hostFacade.events;
    console.log('    hostFacade apiCalls: total=' + api.total + ' rejected=' + api.rejected + ' threw=' + api.threw + ' succeeded=' + api.succeeded + ' returnedMessageCount=' + api.returnedMessageCount + ' names=' + api.calls.length + ' droppedNames=' + api.droppedNames + ' droppedCalls=' + api.droppedCalls);
    for (const call of api.calls) console.log('      api ' + call.name + ' x' + call.count + ' rejected=' + call.rejected + ' threw=' + call.threw + ' succeeded=' + call.succeeded + ' returnedMessageCount=' + call.returnedMessageCount + ' omittedSignatures=' + call.omittedSignatures + (call.signatures.length ? ' | ' + call.signatures.map((sig) => sig.argCount + ':[' + sig.types.join(',') + '] x' + sig.count).join(' ; ') : '') + (call.ranges.length ? ' | ranges ' + call.ranges.map((range) => range.label + ' x' + range.count).join(' ; ') + (call.omittedRanges ? ' ; omitted=' + call.omittedRanges : '') : ''));
    console.log('    hostFacade events: registrations=' + events.registrations + ' emits=' + events.emits + ' removals=' + events.removals + ' activeListeners=' + events.activeListeners + ' names=' + events.names.length + ' droppedNames=' + events.droppedNames + ' droppedCalls=' + events.droppedCalls + ' droppedUnknownConstants=' + events.droppedUnknownConstants);
    for (const event of events.names) console.log('      event ' + event.name + ' on=' + event.on + ' once=' + event.once + ' emit=' + event.emit + ' removed=' + event.removed + ' active=' + event.active);
    for (const entry of events.unknownConstants) console.log('      missing event constant ' + entry.name + ' x' + entry.count);
    const frame = hostFacade.frameState;
    console.log('    frameState (frame-local only, persisted=' + frame.persisted + '): saveSettings calls=' + frame.saveSettingsCalls + ' | saveSettingsDebounced calls=' + frame.saveSettingsDebouncedCalls + ' fired=' + frame.saveSettingsDebouncedFired + ' coalesced=' + frame.saveSettingsDebouncedCoalesced + ' pending=' + frame.saveSettingsDebouncedPending + ' delayMs=' + frame.saveSettingsDebounceDelayMs + ' | extensionSettingKeys=' + frame.extensionSettingKeys + ' | toastr total=' + frame.toastr.total + ' kinds=' + JSON.stringify({ info: frame.toastr.info, success: frame.toastr.success, warning: frame.toastr.warning, error: frame.toastr.error, show: frame.toastr.show }));
  } else console.log('    hostFacade unavailable or malformed in telemetry');
  console.log('    hostEdits: atAck=' + JSON.stringify(ackHostEdits) + ' latest=' + JSON.stringify(hostEdits) + ' | synthetic lifecycle schedule ' + report.scenario.hostLifecycle.schedule.map((entry) => entry.event + '@' + entry.delayMs + 'ms(' + entry.args + ')').join(', ') + ' posted=' + report.scenario.hostLifecycle.posted + ' sent=' + report.scenario.hostLifecycle.sent.join(','));
  console.log('    generation RPC (aggregate only, no payload/text): host=' + JSON.stringify(hostGeneration) + ' | frameAtAck=' + JSON.stringify(frameGenerationAtAck) + ' | frameLatest=' + JSON.stringify(frameGenerationLatest) + ' | helperCall=' + JSON.stringify(generationHelperCall));
  console.log('    chatUpdates: atAck=' + JSON.stringify(ackChatUpdates) + ' latest=' + JSON.stringify(hostChatUpdates) + ' | synthetic revision ' + HOST_CHAT_UPDATE.revision + '@' + HOST_CHAT_UPDATE.delayMs + 'ms posted=' + hostChatUpdatesPosted + ' applied=' + report.gates.chatUpdateApplied);
  if (clickEvidence) {
    console.log('    clickProbe: ackObserved=' + clickEvidence.ackObserved + ' attempted=' + clickEvidence.click.attempted + ' succeeded=' + clickEvidence.click.succeeded + ' reason=' + (clickEvidence.reason || 'none') + ' ackToClickMs=' + (clickEvidence.click.ackToClickMs ?? null) + ' clickDurationMs=' + (clickEvidence.click.durationMs ?? null) + (clickEvidence.click.error ? ' error=' + clickEvidence.click.error.name + '/' + clickEvidence.click.error.category : ''));
    if (clickEvidence.target) console.log('      target: ' + formatClickDescriptor(clickEvidence.target) + ' | selection=' + JSON.stringify(clickEvidence.entrySelection));
    for (const sample of clickEvidence.samples) {
      console.log('      post-click sample requested=' + sample.requestedOffsetMs + 'ms actual=' + sample.actualOffsetMs + 'ms observed=' + sample.observed + (sample.deltaSincePreClick ? ' | elementsDelta=' + sample.deltaSincePreClick.counts.elementsDelta + ' renderedDelta=' + sample.deltaSincePreClick.counts.renderedDelta + ' addedRendered=' + sample.deltaSincePreClick.addedRenderedTotal + ' addedHidden=' + sample.deltaSincePreClick.addedHiddenTotal + ' newlyRendered=' + sample.deltaSincePreClick.newlyRenderedTotal + ' newlyHidden=' + sample.deltaSincePreClick.newlyHiddenTotal + ' removed=' + sample.deltaSincePreClick.counts.removedTotal : ''));
      if (sample.deltaSincePreClick) for (const entry of sample.deltaSincePreClick.addedRendered) console.log('        added-rendered: ' + formatClickDescriptor(entry));
      if (sample.deltaSincePreClick) for (const entry of sample.deltaSincePreClick.newlyRendered) console.log('        newly-rendered: ' + formatClickDescriptor(entry));
    }
    const finalView = clickEvidence.samples.at(-1)?.view;
    if (finalView) {
      console.log('      known selectors at final snapshot: ' + Object.entries(finalView.knownSelectors).map(([label, value]) => label + ' matched=' + value.matched + ' rendered=' + value.rendered).join(' | '));
      console.log('      visible body ids: listed=' + finalView.visibleBodyIds.length + ' totalSafeIds=' + finalView.visibleBodyIdsTotal + ' omitted=' + finalView.visibleBodyIdsOmitted + ' | bodyChildrenTotal=' + finalView.bodyChildrenTotal);
      for (const entry of finalView.visibleBodyIds) console.log('        visible-body-id: ' + formatClickDescriptor(entry));
      for (const entry of finalView.bodyChildren) console.log('        body-child: ' + formatClickDescriptor(entry));
    }
    if (clickEvidence.popupConfirmations) {
      const popup = clickEvidence.popupConfirmations;
      console.log('      popup confirmations: enabled=' + popup.enabled + ' observed=' + popup.observed + ' reason=' + popup.reason + ' actions=' + popup.actionCount + ' confirmClicks=' + popup.confirmClicks + ' cancelClicks=' + popup.cancelClicks + ' maxActions=' + popup.maxActions);
      for (const action of popup.actions) {
        const inspected = action.inspection;
        const ok = inspected && inspected.ok ? inspected.ok : null;
        const cancelInfo = inspected && inspected.cancel ? inspected.cancel : null;
        console.log('        popup#' + action.index + ' decision=' + action.decision + ' reason=' + action.reason + ' executed=' + action.executed + ' | observed=' + inspected.observed + ' type=' + inspected.facadeType + ' tag=' + inspected.tag + ' role=' + (inspected.role ?? 'none') + ' ariaModal=' + inspected.ariaModal + ' open=' + inspected.open + ' rendered=' + inspected.rendered + ' rect=' + inspected.rectWidth + 'x' + inspected.rectHeight + ' contentLength=' + inspected.contentLength + ' contentChildren=' + inspected.contentChildElements + ' inputs=' + inspected.inputs.visible + '/' + inspected.inputs.total + ' blocked=' + JSON.stringify(inspected.blockedCategories));
        if (ok) console.log('          ok present=' + ok.present + ' visible=' + ok.visible + ' result=' + (ok.result ?? 'none') + ' labelLength=' + ok.labelLength + ' labelAllowlisted=' + ok.labelAllowed + ' | cancel present=' + (cancelInfo ? cancelInfo.present : false) + ' visible=' + (cancelInfo ? cancelInfo.visible : false) + ' result=' + (cancelInfo ? (cancelInfo.result ?? 'none') : 'none') + ' labelLength=' + (cancelInfo ? cancelInfo.labelLength : 0));
        if (action.click) console.log('          click: succeeded=' + action.click.succeeded + ' trustedPointer=' + action.click.trustedPointer + ' durationMs=' + action.click.durationMs + (action.click.error ? ' error=' + action.click.error.name + '/' + action.click.error.category : '') + ' | after=' + JSON.stringify(action.after || null));
      }
    }
    const esc = clickEvidence.displayPopupEscape;
    if (esc) {
      console.log('      display popup trial: mode=' + esc.mode + ' htmlRendered=' + esc.htmlRendered + ' skipped=' + esc.skipped + (esc.skipReason ? ' skipReason=' + esc.skipReason : '') + ' attempted=' + esc.attempted + ' dispatched=' + (esc.press?.dispatched === true) + ' trustedKeyboard=' + esc.trustedKeyboard + ' key=' + esc.key + ' maxPresses=' + esc.maxPresses + ' pressRelativeToClickMs=' + esc.pressRelativeToClickMs + ' pressDurationMs=' + (esc.press?.durationMs ?? null) + ' observedAfterTrialMs=' + (esc.observedAfterTrialMs ?? null) + ' observeMs=' + esc.observeMs + ' dialogGone=' + esc.dialogGone + (esc.htmlDialogStayedOpen !== undefined ? ' htmlDialogStayedOpen=' + esc.htmlDialogStayedOpen : '') + (esc.press?.error ? ' error=' + esc.press.error.name + '/' + esc.press.error.category : ''));
      const formatPopupRender = (popup) => popup && popup.observed ? ('type=' + popup.facadeType + ' open=' + popup.open + ' rendered=' + popup.rendered + ' rect=' + popup.rectWidth + 'x' + popup.rectHeight + ' render=' + popup.render.mode + ' htmlRendered=' + popup.render.htmlRendered + ' htmlClass=' + popup.render.htmlClass + ' shadowHost=' + popup.render.hostWidth + 'x' + popup.render.hostHeight + ' shadowRootFromOutside=' + popup.render.shadowRootFromOutside + ' hostChildren=' + popup.render.childElementCount + ' elements=' + popup.render.elements + ' styles=' + popup.render.styles + ' styleTags=' + popup.render.styleTags + ' removed=' + popup.render.removedElements + ' attrsRemoved=' + popup.render.removedAttributes + ' cssRules=' + popup.render.cssRules + ' textChars=' + popup.render.textChars + ' truncated=' + popup.render.truncated + ' contentLength=' + popup.contentLength + ' closePresent=' + popup.close.present + ' closeVisible=' + popup.close.visible + ' unmanagedVisible=' + popup.unmanagedVisible + ' popupCount=' + popup.popupCount) : 'unavailable';
      console.log('        popup before trial: ' + formatPopupRender(esc.before));
      console.log('        popup before trial raw: ' + JSON.stringify(esc.before));
      const cls = esc.classification;
      if (cls) {
        console.log('        classification: shape=' + cls.shape + ' textSource=' + cls.textSource + ' chars=' + cls.textLength + ' trimmedChars=' + cls.trimmedLength + ' lines=' + cls.lineCount + ' maxLineChars=' + cls.maxLineLength + ' leading=' + cls.leadingClass);
        console.log('        firstLine: length=' + cls.firstLine.length + ' leading=' + cls.firstLine.leadingClass + ' nonEmpty=' + cls.firstLine.nonEmpty + ' | firstNonEmptyLine=' + JSON.stringify(cls.firstNonEmptyLine));
        console.log('        starts: ' + JSON.stringify(cls.starts));
        console.log('        markdown: ' + JSON.stringify(cls.markdown));
        console.log('        json: ' + JSON.stringify({ attempted: cls.json.attempted, valid: cls.json.valid, topLevelType: cls.json.topLevelType, topLevelKeyCount: cls.json.topLevelKeyCount, topLevelArrayLength: cls.json.topLevelArrayLength, identifierKeyNames: cls.json.identifierKeyNames, identifierKeysOmitted: cls.json.identifierKeysOmitted, nonIdentifierKeyCount: cls.json.nonIdentifierKeyCount }));
        console.log('        keyword counts (whole text, boundaries for ASCII, case-insensitive): ' + JSON.stringify(cls.keywordCounts) + ' total=' + cls.keywordTotal);
      } else console.log('        classification unavailable' + (esc.classificationError ? ': ' + esc.classificationError.name + '/' + esc.classificationError.category : ''));
      for (const sample of esc.samples) {
        const popup = sample.popup;
        console.log('        post-trial sample requested=' + sample.requestedOffsetMs + 'ms actual=' + sample.actualOffsetMs + 'ms DOM=' + sample.observed + ' totals=' + (sample.totals ? JSON.stringify(sample.totals) : 'none') + ' popup=' + formatPopupRender(popup));
      }
      const sincePopup = esc.finalDeltaSincePopupOpen;
      if (sincePopup) {
        console.log('        DOM vs popup-open baseline at final sample: ' + JSON.stringify(sincePopup.counts) + ' addedRendered=' + sincePopup.addedRenderedTotal + ' addedHidden=' + sincePopup.addedHiddenTotal + ' newlyRendered=' + sincePopup.newlyRenderedTotal + ' newlyHidden=' + sincePopup.newlyHiddenTotal + ' removedRendered=' + sincePopup.removedRenderedBeforeTotal + ' removedTotal=' + sincePopup.counts.removedTotal);
        for (const entry of sincePopup.newlyRendered) console.log('          newly-rendered-after-Escape: ' + formatClickDescriptor(entry));
        for (const entry of sincePopup.addedRendered) console.log('          added-rendered-after-Escape: ' + formatClickDescriptor(entry));
      }
      const sinceClick = esc.finalDeltaSincePreClick;
      if (sinceClick) console.log('        DOM net change vs pre-click: ' + JSON.stringify(sinceClick.counts) + ' addedRendered=' + sinceClick.addedRenderedTotal + ' newlyRendered=' + sinceClick.newlyRenderedTotal + ' removedRendered=' + sinceClick.removedRenderedBeforeTotal);
      const escView = esc.finalView;
      if (escView) {
        console.log('        after-Escape known selectors: ' + Object.entries(escView.knownSelectors).map(([label, value]) => label + ' matched=' + value.matched + ' rendered=' + value.rendered).join(' | '));
        console.log('        after-Escape visible ids (tag/id/classes only): ' + escView.visibleBodyIds.map(formatClickDescriptor).join(' ; '));
      }
      const escTelemetry = esc.telemetryAfterClick;
      if (escTelemetry) {
        const finalSample = escTelemetry.finalSample;
        console.log('        existing facade telemetry straddling trial (not causally attributed): finalSample=' + (finalSample ? ('@' + finalSample.elapsedMs + 'ms approxClickOffset=' + finalSample.approxMsRelativeToClickDispatch + 'ms final=' + finalSample.final + ' windowErrors=' + finalSample.windowErrors + ' unhandledRejections=' + finalSample.unhandledRejections + ' errorEntries=' + JSON.stringify(finalSample.errorEntries)) : 'none'));
        console.log('          missingReadsFinal=' + JSON.stringify(escTelemetry.missingReadsFinal) + ' | newlyMissingVsFirst=' + JSON.stringify(escTelemetry.missingReadsWithHigherUndefinedCountsThanFirstTelemetrySample) + ' | newReadNames=' + JSON.stringify(escTelemetry.newReadNamesComparedWithFirstTelemetrySample));
        const escDelta = escTelemetry.helperCallsSinceAck;
        if (escDelta) {
          console.log('          helperCallsSinceAck: totalDelta=' + escDelta.total + ' succeededDelta=' + escDelta.succeeded + ' rejectedDelta=' + escDelta.rejected + ' threwDelta=' + escDelta.threw + ' calls=' + JSON.stringify(escDelta.calls));
        } else console.log('          helperCallsSinceAck unavailable');
        console.log('          facade popupHtml aggregate (final sample): ' + JSON.stringify(escTelemetry.popupHtml));
        if (escTelemetry.popupHtml?.rawStats && escTelemetry.popupHtml?.last) {
          console.log('        popup rawStats (before sanitizer): ' + JSON.stringify(escTelemetry.popupHtml.rawStats));
          console.log('        popup kept counts (after sanitizer): ' + JSON.stringify(escTelemetry.popupHtml.last));
        }
      }
      const bt = esc.buttonTrial;
      if (bt && bt.kind === 'live-light-dom-tab-sequence') {
        console.log('        live light-DOM tab trial: attempted=' + bt.attempted + ' succeeded=' + bt.succeeded + ' trustedPointer=' + bt.trustedPointer + ' reason=' + (bt.reason || 'none') + ' method=' + bt.method);
        console.log('          selection=' + bt.selection + ' selectionAtClick=' + bt.selectionAtClick + ' sampleOffsetsMs=' + JSON.stringify(bt.sampleOffsetsMs));
        formatLiveTrial('          ', bt);
        if (bt.secondTabTrial) formatLiveTrial('          ', bt.secondTabTrial);
        if (bt.thirdTabTrial) formatLiveTrial('          ', bt.thirdTabTrial);
      } else if (bt) {
        console.log('        popup content-button trial: attempted=' + bt.attempted + ' succeeded=' + bt.succeeded + ' trustedPointer=' + bt.trustedPointer + ' reason=' + (bt.reason || 'none') + ' method=' + bt.method);
        console.log('          locatorCounts=' + JSON.stringify(bt.locatorCounts) + ' errors=' + bt.locatorCountErrors + ' (light-DOM controls are reachable without shadow piercing)');
        console.log('          selection=' + bt.selection + ' selectionAtClick=' + bt.selectionAtClick);
        console.log('          structureBefore=' + JSON.stringify(bt.structureBefore));
        console.log('          target=' + JSON.stringify(bt.target) + ' clickGeometry=' + JSON.stringify(bt.clickGeometry || null) + ' click=' + JSON.stringify(bt.click));
        console.log('          structureAfter=' + JSON.stringify(bt.structureAfter) + ' structureChanged=' + bt.structureChanged + ' dialogStillOpen=' + bt.dialogStillOpen + ' observedForMs=' + bt.observedForMs);
        console.log('          popupRootHandler: handlerObservedDomChange=' + bt.handlerObservedDomChange + ' evidence=' + JSON.stringify(bt.handlerEvidence || null));
        console.log('          popupRootDelta=' + (bt.popupRootDelta ? JSON.stringify({ counts: bt.popupRootDelta.counts, addedRendered: bt.popupRootDelta.addedRenderedTotal, addedRenderedNodes: bt.popupRootDelta.addedRendered, newlyRendered: bt.popupRootDelta.newlyRenderedTotal, newlyRenderedNodes: bt.popupRootDelta.newlyRendered, removedRendered: bt.popupRootDelta.removedRenderedBeforeTotal, controlsBefore: bt.popupRootDelta.controlsBefore, controlsAfter: bt.popupRootDelta.controlsAfter, controlStates: bt.popupRootDelta.controlStates, activeBefore: bt.popupRootDelta.activeBefore, activeAfter: bt.popupRootDelta.activeAfter }) : 'null'));
        console.log('          domDeltaSinceButtonClick=' + (bt.domDeltaSinceButtonClick ? JSON.stringify({ counts: bt.domDeltaSinceButtonClick.counts, addedRendered: bt.domDeltaSinceButtonClick.addedRenderedTotal, newlyRendered: bt.domDeltaSinceButtonClick.newlyRenderedTotal, removedRendered: bt.domDeltaSinceButtonClick.removedRenderedBeforeTotal }) : 'null'));
        console.log('          telemetryBaseline=' + JSON.stringify(bt.telemetryBaseline) + ' browserRequests=' + JSON.stringify(bt.browserRequests));
        const btm = bt.telemetryAfterClick;
        if (btm) {
          console.log('          popup-button telemetry: baselineSequence=' + btm.baselineSequence + ' postButtonSequences=' + JSON.stringify(btm.postButtonSequences) + ' postClickObserved=' + btm.postClickObserved + ' approxMs=' + JSON.stringify(btm.timeline.map((sample) => sample.approxMsRelativeToButtonClick)));
          console.log('            helperCallsSinceButtonClick=' + JSON.stringify(btm.helperCallsSinceButtonClick));
          console.log('            watchedVariableHelperCallsSinceButtonClick=' + JSON.stringify(btm.watchedVariableHelperCallsSinceButtonClick) + ' final=' + JSON.stringify(btm.watchedVariableHelperCallsFinal));
          console.log('            rejectedOrThrewHelperNamesSinceButtonClick=' + JSON.stringify(btm.rejectedOrThrewHelperNamesSinceButtonClick));
          console.log('            errorsSinceButtonClick=' + JSON.stringify(btm.errorsSinceButtonClick) + ' finalWindowErrors=' + btm.finalWindowErrors + ' finalUnhandledRejections=' + btm.finalUnhandledRejections + ' finalErrorEntries=' + JSON.stringify(btm.finalErrorEntries) + ' eventDelta=' + JSON.stringify(btm.facadeEventsSinceButtonClick));
        }
        const st = bt.secondTabTrial;
        if (st) {
          console.log('          second-tab trial: enabled=' + st.enabled + ' attempted=' + st.attempted + ' succeeded=' + st.succeeded + ' trustedPointer=' + st.trustedPointer + ' reason=' + (st.reason || 'none') + ' selection=' + st.selection + ' selectionAtClick=' + st.selectionAtClick + ' ordinal=' + st.selectedTabOrdinal + ' tabCountsBefore=' + JSON.stringify(st.tabCountsBefore) + ' tabCountsAtClick=' + JSON.stringify(st.tabCountsAtClick));
          console.log('            target=' + JSON.stringify(st.target) + ' click=' + JSON.stringify(st.click) + ' dialogStillOpen=' + st.dialogStillOpen + ' observedForMs=' + st.observedAfterSecondClickMs + ' structureChanged=' + st.structureChanged);
          for (const sample of st.samples || []) console.log('            second-tab sample requested=' + sample.requestedOffsetMs + 'ms actual=' + sample.actualOffsetMs + 'ms DOM=' + sample.domObserved + ' popupOpen=' + sample.popupOpen + ' totals=' + JSON.stringify(sample.totals) + ' rootTotals=' + JSON.stringify(sample.popupRoot ? sample.popupRoot.totals : null));
          console.log('            domDeltaSinceSecondClick=' + (st.domDeltaSinceSecondClick ? JSON.stringify({ counts: st.domDeltaSinceSecondClick.counts, addedRendered: st.domDeltaSinceSecondClick.addedRenderedTotal, newlyRendered: st.domDeltaSinceSecondClick.newlyRenderedTotal, removedRendered: st.domDeltaSinceSecondClick.removedRenderedBeforeTotal }) : 'null'));
          console.log('            popupRootDelta=' + (st.popupRootDelta ? JSON.stringify({ counts: st.popupRootDelta.counts, addedRendered: st.popupRootDelta.addedRenderedTotal, newlyRendered: st.popupRootDelta.newlyRenderedTotal, removedRendered: st.popupRootDelta.removedRenderedBeforeTotal, controlStates: st.popupRootDelta.controlStates }) : 'null'));
          const stm = st.telemetryAfterClick;
          if (stm) {
            console.log('            telemetryAfterSecondClick: baselineSequence=' + stm.baselineSequence + ' postSequences=' + JSON.stringify(stm.postSecondTabSequences) + ' postClickObserved=' + stm.postClickObserved + ' approxMs=' + JSON.stringify(stm.timeline.map((sample) => sample.approxMsRelativeToSecondTabClick)));
            console.log('              helperCallsSinceSecondClick=' + JSON.stringify(stm.helperCallsSinceSecondClick));
            console.log('              watchedVariableHelperCallsSinceSecondClick=' + JSON.stringify(stm.watchedVariableHelperCallsSinceSecondClick) + ' final=' + JSON.stringify(stm.watchedVariableHelperCallsFinal));
            console.log('              rejectedOrThrewHelperNamesSinceSecondClick=' + JSON.stringify(stm.rejectedOrThrewHelperNamesSinceSecondClick));
            console.log('              errorsSinceSecondClick=' + JSON.stringify(stm.errorsSinceSecondClick) + ' finalWindowErrors=' + stm.finalWindowErrors + ' finalUnhandledRejections=' + stm.finalUnhandledRejections + ' finalErrorEntries=' + JSON.stringify(stm.finalErrorEntries) + ' eventDelta=' + JSON.stringify(stm.facadeEventsSinceSecondClick));
          }
        }
      }
    }
    const onDemand = clickEvidence.onDemandTelemetry;
    if (onDemand) {
      console.log('      on-demand telemetry: requestType=' + onDemand.requestType + ' maxRequests=' + onDemand.maxRequests + ' maxSequence=' + onDemand.maxSequence + ' delayAfterClickMs=' + onDemand.delayAfterClickMs + ' windows=' + onDemand.windows.length);
      for (const windowReport of onDemand.windows) {
        if (!windowReport.available) {
          console.log('        [' + windowReport.label + '] unavailable reason=' + windowReport.reason + ' baseline=' + JSON.stringify(windowReport.baselineRequest) + ' postClick=' + JSON.stringify(windowReport.postClickRequest));
          continue;
        }
        console.log('        [' + windowReport.label + '] baselineSeq=' + windowReport.baseline.sequence + ' postSeq=' + windowReport.postClick.sequence + ' postFinal=' + windowReport.postClick.final + ' baselineRequested ' + windowReport.baseline.requestedBeforeClickMs + 'ms before click, received ' + windowReport.baseline.receivedBeforeClickMs + 'ms before click; post requested ' + windowReport.postClick.requestedAfterClickMs + 'ms after click, received ' + windowReport.postClick.receivedAfterClickMs + 'ms after click');
        console.log('          helperTotalsDelta=' + JSON.stringify(windowReport.helperTotalsDelta) + ' helperTotalsAfter=' + JSON.stringify(windowReport.helperTotalsAfter));
        console.log('          errorsDelta=' + JSON.stringify(windowReport.unhandledErrorsDelta) + ' errorsAfter=' + JSON.stringify({ windowErrors: windowReport.unhandledErrorsAfter.windowErrors, unhandledRejections: windowReport.unhandledErrorsAfter.unhandledRejections, unrecorded: windowReport.unhandledErrorsAfter.unrecorded }) + ' errorEntriesAfter=' + JSON.stringify(windowReport.unhandledErrorsAfter.entries));
        console.log('          pendingTimers before=' + windowReport.timersBefore.pending + ' after=' + windowReport.timersAfter.pending + ' delta=' + windowReport.timersDelta.pending + ' pendingTimeoutsAfter=' + windowReport.timersAfter.pendingTimeouts + ' pendingIntervalsAfter=' + windowReport.timersAfter.pendingIntervals + ' timersDelta=' + JSON.stringify(windowReport.timersDelta));
        console.log('          helperCallDeltas=' + JSON.stringify(windowReport.helperCallDeltas));
        console.log('          newHelperNames=' + JSON.stringify(windowReport.newHelperNames) + ' variableHelperCallDeltas=' + JSON.stringify(windowReport.variableHelperCallDeltas) + ' rejectedOrThrewHelperDeltas=' + JSON.stringify(windowReport.rejectedOrThrewHelperDeltas));
        console.log('          DOM summary: elements ' + windowReport.domSummary.elementsBefore + '->' + windowReport.domSummary.elementsAfter + ' delta=' + windowReport.domSummary.elementsDelta + ' textLengthDelta=' + windowReport.domSummary.textLengthDelta + ' addedElementsDelta=' + windowReport.domSummary.addedElementsDelta + ' removedElementsDelta=' + windowReport.domSummary.removedElementsDelta + ' mutationsDelta=' + windowReport.domSummary.mutationsDelta + ' observed=' + windowReport.domSummary.observed);
      }
    }
    const delta = clickEvidence.telemetryAfterClick?.helperCallsSinceAck;
    if (delta) {
      console.log('      helper calls since ACK (' + delta.baseline + '): totalDelta=' + delta.total + ' succeededDelta=' + delta.succeeded + ' rejectedDelta=' + delta.rejected + ' threwDelta=' + delta.threw + ' | cumulative succeeded=' + delta.cumulativeFinal.succeeded + ' rejected=' + delta.cumulativeFinal.rejected + ' threw=' + delta.cumulativeFinal.threw);
      for (const call of delta.calls) console.log('        apiDelta ' + call.name + ' count=' + call.count + ' succeeded=' + call.succeeded + ' rejected=' + call.rejected + ' threw=' + call.threw);
    }
    const missing = clickEvidence.telemetryAfterClick?.missingReadsFinal || [];
    console.log('      facade final missing reads=' + missing.length + ' | errors=' + JSON.stringify(clickEvidence.telemetryAfterClick?.finalSample?.errorEntries || []) + ' | pendingTimers=' + JSON.stringify(clickEvidence.telemetryAfterClick?.finalSample?.timers || null));
    console.log('      dialogs dismissed=' + clickEvidence.dialogs.dismissed + ' types=' + JSON.stringify(clickEvidence.dialogs.types));
  }
}
function formatClickDescriptor(entry) {
  const id = entry.id === null ? '' : '#' + entry.id;
  const classes = entry.classes.length ? '.' + entry.classes.join('.') : '';
  const omitted = entry.omittedClasses ? '(+' + entry.omittedClasses + ' omitted)' : '';
  return entry.tag + id + classes + omitted + ' role=' + (entry.role ?? 'none') + ' display=' + entry.display + ' visibility=' + entry.visibility + ' rendered=' + entry.rendered + ' rect=' + entry.rectWidth + 'x' + entry.rectHeight + ' children=' + entry.childCount + ' textLength=' + entry.textLength;
}

function formatLiveTelemetry(tag, tm) {
  if (!tm) return;
  if (tm.observed !== true) {
    console.log(tag + 'telemetry: available=false reason=' + (tm.unavailableReason || tm.reason || 'unavailable') + ' baselineSequence=' + (tm.baselineSequence ?? 'none') + ' baselineSource=' + (tm.baselineSource || 'none') + ' latestTelemetrySequence=' + (tm.latestTelemetrySequence ?? 'none') + ' latestWasBeforeClick=' + tm.latestTelemetryWasBeforeClick + ' postSequences=[]');
    return;
  }
  const helper = tm.helperCallsSinceClick;
  console.log(tag + 'telemetry: available=' + tm.available + ' baselineSequence=' + (tm.baselineSequence ?? 'none') + ' baselineSource=' + tm.baselineSource + ' postSequences=' + JSON.stringify(tm.postSequences) + ' postMsRelativeToClick=' + JSON.stringify(tm.postMsRelativeToClick) + ' postClickObserved=' + tm.postClickObserved);
  console.log(tag + 'helperCallsSinceClick=' + JSON.stringify(helper));
  console.log(tag + 'newHelperNamesSinceClick=' + JSON.stringify(tm.newHelperNamesSinceClick) + ' rejectedOrThrew=' + JSON.stringify(tm.rejectedOrThrewHelperNamesSinceClick));
  console.log(tag + 'watchedVariableHelperCalls=' + JSON.stringify(tm.watchedVariableHelperCallsSinceClick) + ' errorsSinceClick=' + JSON.stringify(tm.errorsSinceClick) + ' finalWindowErrors=' + tm.finalWindowErrors + ' finalUnhandledRejections=' + tm.finalUnhandledRejections + ' finalErrorEntries=' + JSON.stringify(tm.finalErrorEntries) + ' eventDelta=' + JSON.stringify(tm.facadeEventsSinceClick));
}
function formatLiveTrial(prefix, trial) {
  if (!trial) return;
  const label = trial.label || 'tab';
  console.log(prefix + 'live ' + label + '-tab trial: enabled=' + trial.enabled + ' attempted=' + trial.attempted + ' succeeded=' + trial.succeeded + ' trustedPointer=' + trial.trustedPointer + ' reason=' + (trial.reason || 'none') + ' selection=' + trial.selection + ' selectionAtClick=' + trial.selectionAtClick + ' tabCountsBefore=' + JSON.stringify(trial.tabCountsBefore || trial.preClickTabs?.tabCounts || null));
  if (trial.preClickRoot) console.log(prefix + '  preClickRoot=' + JSON.stringify(trial.preClickRoot));
  if (trial.preClickNesting) console.log(prefix + '  preClickNesting=' + JSON.stringify(trial.preClickNesting));
  if (trial.preClickTabs) console.log(prefix + '  preClickTabs=' + JSON.stringify(trial.preClickTabs));
  console.log(prefix + '  target=' + JSON.stringify(trial.target) + ' clickGeometry=' + JSON.stringify(trial.clickGeometry || null) + ' click=' + JSON.stringify(trial.click) + ' telemetryMessagesBeforeClick=' + trial.telemetryMessagesBeforeClick);
  console.log(prefix + '  outcome: dialogStillOpen=' + trial.dialogStillOpen + ' dialogVisibleEverySample=' + trial.dialogVisibleInEveryObservedSample + ' dialogClosedObserved=' + trial.dialogClosedObserved + ' nestedPopupSuspected=' + trial.nestedPopupSuspected + ' nestedReasons=' + JSON.stringify(trial.nestedReasons || []) + ' documentChangedDuringSamples=' + trial.documentChangedDuringSamples + ' rootGrew=' + trial.rootGrew + ' rootDeltaAtEnd=' + JSON.stringify(trial.rootDeltaAtEnd || null) + ' handlerObservedDomChange=' + trial.handlerObservedDomChange + ' observedAfterMs=' + (trial.observedAfterClickMs ?? trial.observedAfterSecondClickMs ?? null));
  console.log(prefix + '  rootBefore=' + JSON.stringify(trial.rootBefore || null) + ' rootAtEnd=' + JSON.stringify(trial.rootAtEnd || null));
  if (trial.addedVisibleKinds?.length) console.log(prefix + '  addedVisibleKinds totalKinds=' + trial.addedVisibleKindCount + ' peakAddedVisible=' + trial.addedVisiblePeak + ' kinds=' + JSON.stringify(trial.addedVisibleKinds));
  if (trial.targetBecameActive !== undefined) console.log(prefix + '  targetBecameActive=' + trial.targetBecameActive + ' targetActiveInObservedSamples=' + trial.targetActiveInObservedSamples + ' consistentSuccess=' + trial.consistentSuccess + ' facadeErrorsOrRejectionsObservedDuringSamples=' + trial.facadeErrorsOrRejectionsObservedDuringSamples);
  if (trial.telemetryBeforeErrorSummary !== undefined || trial.telemetryAfterErrorSummary !== undefined) console.log(prefix + '  liveFacadeErrorSummary before=' + JSON.stringify(trial.telemetryBeforeErrorSummary ?? null) + ' after=' + JSON.stringify(trial.telemetryAfterErrorSummary ?? null));
  for (const sample of trial.samples || []) {
    if (sample.domObserved !== true) { console.log(prefix + '  sample requested=' + sample.requestedOffsetMs + 'ms actual=' + sample.actualOffsetMs + 'ms DOM=false frameResolved=' + sample.frameResolved + ' attempts=' + sample.attempts); continue; }
    console.log(prefix + '  sample requested=' + sample.requestedOffsetMs + 'ms actual=' + sample.actualOffsetMs + 'ms DOM=true ready=' + sample.readyState + ' documentChanged=' + sample.documentChangedSinceBaseline + ' doc=' + JSON.stringify(sample.document) + ' dialogVisible=' + sample.dialogVisible + ' scopeId=' + (sample.scopeId ?? 'none') + ' popup=' + JSON.stringify(sample.popup));
    console.log(prefix + '    root=' + JSON.stringify(sample.root) + ' rootDelta=' + JSON.stringify(sample.rootDelta) + ' rootGrew=' + sample.rootGrew);
    console.log(prefix + '    controls=' + JSON.stringify(sample.controls));
    console.log(prefix + '    tabs=' + JSON.stringify(sample.tabs));
    if ((sample.addedVisible?.total ?? 0) > 0) console.log(prefix + '    addedVisible=' + JSON.stringify(sample.addedVisible));
    if (sample.nestedPopupSuspected) console.log(prefix + '    nestedPopupSuspected reasons=' + JSON.stringify(sample.nestedReasons) + ' addedSuspectKinds=' + JSON.stringify(sample.addedSuspectKinds));
  }
  formatLiveTelemetry(prefix + '  ', trial.telemetryAfterClick);
}

export { sanitizeDelayBuckets, sanitizeDomStructure, sanitizePropertyReadStats, sanitizePropertyReads, sanitizeTelemetry, sanitizeWindowGlobals, formatStructureElement };

async function runCli() {
  const startedAt = Date.now();
  try { await main(); }
  catch (error) {
    report.gates.fatal = String(error?.message || error).replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 240);
    console.error('FATAL ' + report.gates.fatal);
  } finally {
    if (browser) {
      try { await Promise.race([browser.close(), sleep(3500)]); } catch { /* ignore */ }
      try { browser.process?.()?.kill(); } catch { /* already closed */ }
    }
    if (backend) { try { backend.kill(); } catch { /* ignore */ } }
    if (server) { try { await Promise.race([new Promise((resolve) => server.close(resolve)), sleep(1500)]); } catch { /* ignore */ } }
    await sleep(300);
    try {
      const afterBytes = fs.readFileSync(CARD);
      const afterStat = fs.statSync(CARD);
      report.card.unchanged = afterBytes.equals(originalBytes) && sha256(afterBytes) === report.card.sha256Before && afterStat.size === afterBytes.length && afterBytes.length === report.card.bytes;
    } catch { report.card.unchanged = false; }
    if (tempDir) { try { fs.rmSync(tempDir, { recursive: true, force: true }); report.gates.tempDataCleaned = !fs.existsSync(tempDir); } catch { report.gates.tempDataCleaned = false; } }
    report.finishedAt = new Date().toISOString();
    report.elapsedMs = Date.now() - startedAt;
  }
  console.log('\n=== facade real-card diagnostic summary (aggregates only) ===');
  console.log(JSON.stringify(report, null, 2));
  if (report.gates.fatal || report.scenario?.state !== 'complete' || report.gates.bundleFetchedWithLeaseHeader !== true || report.scenario?.hostEvidence?.canaryUnchanged !== true || report.gates.hostFacadeDiagnosticsValid !== true || report.gates.hostLifecycleEventDelivered !== true || report.gates.chatUpdateApplied !== true) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await runCli();
