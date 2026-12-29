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
  CARD_STAGE_POPUP_HTML_RUNTIME_SOURCE,
  type CardStagePopupHtmlDiagnostics,
} from './cardStagePopupHtml';
import {
  CARD_STAGE_VENDOR_JQUERY_VERSION,
  getVendorJquerySource,
} from './vendorJquery';

export const CARD_STAGE_FACADE_PROTOCOL_VERSION = '1';
export const CARD_STAGE_FACADE_MARKER = 'facade-experiment';
export const CARD_STAGE_FACADE_PACKET_TYPE = 'itavern-stage-facade-execution';
export const CARD_STAGE_FACADE_ACK_TYPE = 'itavern-stage-facade-result';
export const CARD_STAGE_FACADE_TELEMETRY_TYPE = 'itavern-stage-telemetry';
export const CARD_STAGE_FACADE_TELEMETRY_REQUEST_TYPE = 'itavern-stage-telemetry-request';
export const CARD_STAGE_FACADE_TELEMETRY_MAX_REQUESTS = 32;
export const CARD_STAGE_FACADE_TELEMETRY_MAX_SEQUENCE = 4 + CARD_STAGE_FACADE_TELEMETRY_MAX_REQUESTS;
export const CARD_STAGE_FACADE_LIFECYCLE_EVENT_TYPE = 'itavern-stage-lifecycle-event';
export const CARD_STAGE_FACADE_CHAT_UPDATE_TYPE = 'itavern-stage-chat-update';
/** Host-to-frame lifecycle delivery is deliberately narrower than the in-frame event bus. */
export const CARD_STAGE_FACADE_LIFECYCLE_EVENTS = ['chat_id_changed', 'generation_ended', 'generation_after_commands'] as const;
export const CARD_STAGE_FACADE_GENERATION_GRANT_TYPE = 'itavern-stage-generation-grant';
export const CARD_STAGE_FACADE_GENERATION_REQUEST_TYPE = 'itavern-stage-generation-request';
export const CARD_STAGE_FACADE_GENERATION_RESPONSE_TYPE = 'itavern-stage-generation-response';
/** Frame-side transport bounds only; the host owns the real authorization and token/model budget. */
export const CARD_STAGE_FACADE_GENERATION_LIMITS = {
  maxPending: 4,
  maxRequestsPerGrant: 8,
  defaultMaxOutputChars: 100000,
  maxOutputChars: 100000,
  defaultTimeoutMs: 60000,
  minTimeoutMs: 50,
  maxTimeoutMs: 60000,
  maxInputBytes: 256 * 1024,
  maxMessages: 64,
  maxOrderedPrompts: 32,
  // Matches the gateway's existing per-message character bound (backend.card_stage_generation.MAX_MESSAGE_CHARS).
  maxOrderedPromptChars: 65536,
  maxOrderedPromptTotalChars: 131072,
  maxStopSequences: 4,
} as const;
export const CARD_STAGE_FACADE_GENERATION_REJECTION_LIMITS = { records: 16, keys: 40, nameLength: 64, reasonLength: 96, elements: 12, elementKeys: 20 } as const;
export const CARD_STAGE_FACADE_GENERATION_REJECTION_LENGTH_BUCKETS = ['<=100', '<=1000', '<=10000', '>10000', '<=16000', '<=20000', '<=24000', '<=28000', '<=32000', '<=36000', '<=40000', '<=48000', '<=56000', '<=64000', '>64000'] as const;
export const CARD_STAGE_FACADE_TELEMETRY_DELAYS_MS = [100, 500, 1500, 3000] as const;
export const CARD_STAGE_FACADE_STRUCTURE_SELECTORS = ['#chat', '#chat_history', '#send_form', '#send_textarea', '#sheld', '#rightSendForm', '#leftSendForm', '#form_sheld', '#movingDivs', '#movingDivsInner', '#top-settings-holder', '#top-bar', '#extensionsMenu', '.mes', '.mes_block', '.mes_text'] as const;
export const CARD_STAGE_FACADE_STRUCTURE_LIMITS = { elements: 40, bodyChildren: 40, classes: 16, attributeKeys: 16, parentChain: 10, windowGlobals: 64, lastDelays: 8, tokenLength: 64 } as const;
export const CARD_STAGE_FACADE_PROPERTY_READ_LABELS = ['window', 'document', 'TavernHelper', 'SillyTavern', 'eventTypes'] as const;
export const CARD_STAGE_FACADE_PROPERTY_READ_KINDS = ['undefined', 'function', 'object', 'string', 'number', 'boolean', 'other'] as const;
export const CARD_STAGE_FACADE_PROPERTY_READ_LIMITS = { names: 200, reads: 5000, nameLength: 64 } as const;
export const CARD_STAGE_FACADE_PROPERTY_READ_EXCLUDED = ['token', 'secret', 'password', 'cookie', 'header', 'auth', 'key'] as const;

export interface CardStageFacadeChatReadMessage {
  message_id: number;
  name: string;
  role: string;
  message: string;
}

/** Bounded, plain chat view copied from a snapshot lease; never contains other snapshot sections. */
export interface CardStageFacadeChatReadModel {
  messages: CardStageFacadeChatReadMessage[];
}

/**
 * Safe old-style TavernHelper worldbook entry shape, projected from the stage lorebook snapshot.
 * Native ST names (key/keysecondary/constant/selective/disable) and the legacy helper aliases
 * (keys/enabled/type) are derived only from fields already present in the snapshot projection.
 */
export interface CardStageFacadeLorebookEntry {
  uid: number;
  key: string[];
  keysecondary: string[];
  keys: string[];
  comment: string;
  content: string;
  constant: boolean;
  selective: boolean;
  enabled: boolean;
  disable: boolean;
  type: 'constant' | 'selective' | 'vectorized';
  order: number;
  position: string;
  probability: number;
  depth: number | null;
}

export interface CardStageFacadeLorebookBook {
  name: string;
  entries: CardStageFacadeLorebookEntry[];
}

/** Bounded worldbooks associated with the current card; delivered only over postMessage. */
export interface CardStageFacadeLorebookReadModel {
  books: CardStageFacadeLorebookBook[];
}

/** Full replacement for the frame-local read model. The implicit initial snapshot revision is 1. */
export interface CardStageFacadeChatUpdate {
  type: typeof CARD_STAGE_FACADE_CHAT_UPDATE_TYPE;
  nonce: string;
  revision: number;
  messages: CardStageFacadeChatReadMessage[];
}

export interface CardStageFacadeChatUpdateStats {
  updatesReceived: number;
  rejected: number;
  revision: number;
}

export interface CardStageFacadePacketOptions {
  snapshot?: CardStageSnapshot;
}

export interface CardStageFacadeExecutionPacket {
  type: typeof CARD_STAGE_FACADE_PACKET_TYPE;
  protocolVersion: typeof CARD_STAGE_FACADE_PROTOCOL_VERSION;
  nonce: string;
  scripts: CardStageExecutionPacketScript[];
  readModel?: CardStageFacadeChatReadModel;
  lorebookReadModel?: CardStageFacadeLorebookReadModel;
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

export interface CardStageFacadeHostApiRangeStat {
  label: string;
  count: number;
}

export interface CardStageFacadeHostApiCall {
  name: string;
  count: number;
  rejected: number;
  threw: number;
  succeeded: number;
  returnedMessageCount: number;
  signatures: CardStageFacadeHostApiSignature[];
  omittedSignatures: number;
  ranges: CardStageFacadeHostApiRangeStat[];
  omittedRanges: number;
}

export interface CardStageFacadeHostEventName {
  name: string;
  on: number;
  once: number;
  emit: number;
  removed: number;
  active: number;
}

export interface CardStageFacadeHostFrameState {
  persisted: false;
  saveSettingsCalls: number;
  saveSettingsDebouncedCalls: number;
  saveSettingsDebouncedFired: number;
  saveSettingsDebouncedCoalesced: number;
  saveSettingsDebouncedPending: boolean;
  saveSettingsDebounceDelayMs: number;
  extensionSettingKeys: number;
  toastr: { total: number; info: number; success: number; warning: number; error: number; show: number };
}

export type CardStageFacadeGenerationValueKind = 'undefined' | 'string' | 'number' | 'boolean' | 'object' | 'array' | 'function' | 'other';

export interface CardStageFacadeGenerationRejectionKey {
  name: string;
  kind: CardStageFacadeGenerationValueKind;
}

export type CardStageFacadeGenerationRejectionLengthBucket = typeof CARD_STAGE_FACADE_GENERATION_REJECTION_LENGTH_BUCKETS[number];

export interface CardStageFacadeGenerationRejectionElementKey {
  name: string;
  kind: CardStageFacadeGenerationValueKind;
  lengthBucket?: CardStageFacadeGenerationRejectionLengthBucket;
}

export type CardStageFacadeGenerationRejectionElement =
  | { kind: 'string'; lengthBucket: CardStageFacadeGenerationRejectionLengthBucket }
  | { kind: 'array'; lengthBucket: CardStageFacadeGenerationRejectionLengthBucket }
  | { kind: 'object'; keys: CardStageFacadeGenerationRejectionElementKey[] }
  | { kind: 'other' };

/** Rejected argument shape only: bounded safe key names and value kinds, never values or nested contents. */
export interface CardStageFacadeGenerationRejection {
  reason: string;
  keys: CardStageFacadeGenerationRejectionKey[];
  count: number;
  /** First rejected ordered_prompts array only; capped element count and schema-only element kinds. */
  length?: number;
  elements?: CardStageFacadeGenerationRejectionElement[];
}

/** Fixed counters and rejected-shape codes only: request ids, prompts, messages, replies and host error text are never retained. */
export interface CardStageFacadeGenerationDiagnostics {
  granted: boolean;
  grantsReceived: number;
  grantsRejected: number;
  revocations: number;
  requests: number;
  inFlight: number;
  succeeded: number;
  rejected: number;
  invalidArguments: number;
  limitRejected: number;
  hostErrors: number;
  cancelled: number;
  timedOut: number;
  budgetExceeded: number;
  invalidResponses: number;
  ignoredResponses: number;
  maxPending: number;
  maxRequestsPerGrant: number;
  maxOutputChars: number | null;
  timeoutMs: number | null;
  requestBudgetRemaining: number;
  generateRawRejections: CardStageFacadeGenerationRejection[];
}

export interface CardStageFacadeHostDiagnostics {
  generation: CardStageFacadeGenerationDiagnostics;
  frameState: CardStageFacadeHostFrameState;
  apiCalls: {
    total: number;
    rejected: number;
    threw: number;
    succeeded: number;
    returnedMessageCount: number;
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

export interface CardStageFacadeHostEdits {
  hostEventsReceived: number;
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
  hostEdits: CardStageFacadeHostEdits;
  chatUpdates: CardStageFacadeChatUpdateStats;
  popupHtml: CardStagePopupHtmlDiagnostics;
}

export type CardStageFacadeTelemetryErrorCode =
  | 'error' | 'type-error' | 'reference-error' | 'reference-missing' | 'not-callable' | 'not-iterable'
  | 'null-property-read' | 'null-property-write' | 'null-destructure' | 'syntax-error' | 'security-error'
  | 'dom-exception' | 'range-error' | 'uri-error' | 'eval-error' | 'aggregate-error' | 'quota-exceeded'
  | 'host-api-unavailable' | 'host-api-invalid-arguments' | 'non-error' | 'non-error-rejection' | 'resource-error';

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

export interface CardStageFacadeTelemetryDelayBuckets {
  zero: number;
  le16: number;
  le100: number;
  le500: number;
  le2000: number;
  gt2000: number;
}

export interface CardStageFacadeTelemetryTimers {
  scheduled: number;
  fired: number;
  cleared: number;
  pending: number;
  pendingTimeouts: number;
  pendingIntervals: number;
  intervalsScheduled: number;
  intervalTicks: number;
  maxDelayMs: number;
  delaysAtLeast1s: number;
  delaysAtLeast5s: number;
  trackingCapped: boolean;
  delayBuckets: CardStageFacadeTelemetryDelayBuckets;
  pendingDelayBuckets: CardStageFacadeTelemetryDelayBuckets;
  lastScheduledDelaysMs: number[];
}

/** Structural identifiers only: no text, attribute values or inline style is ever retained. */
export interface CardStageFacadeTelemetryNodeRef {
  tag: string;
  id: string | null;
  classes: string[];
  omittedClasses: number;
}

export interface CardStageFacadeTelemetryElement extends CardStageFacadeTelemetryNodeRef {
  attributeKeys: string[];
  omittedAttributeKeys: number;
  display: string;
  visibility: string;
  inert: boolean;
  openShadowRoot: boolean;
  textLength: number;
  childElementCount: number;
  parents: CardStageFacadeTelemetryNodeRef[];
  parentChainTruncated: boolean;
}

export interface CardStageFacadeTelemetryDomStructure {
  addedTotal: number;
  addedOmitted: number;
  added: CardStageFacadeTelemetryElement[];
  bodyChildrenTotal: number;
  bodyChildrenOmitted: number;
  bodyChildren: CardStageFacadeTelemetryElement[];
  openShadowRoots: number;
  customElementCount: number;
  selectors: Record<string, boolean>;
}

export interface CardStageFacadeTelemetryWindowGlobals {
  observed: boolean;
  baselineCount: number;
  added: string[];
  omitted: number;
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

export type CardStageFacadePropertyReadLabel = typeof CARD_STAGE_FACADE_PROPERTY_READ_LABELS[number];
export type CardStageFacadePropertyReadKind = typeof CARD_STAGE_FACADE_PROPERTY_READ_KINDS[number];
export type CardStageFacadePropertyReadKinds = Record<CardStageFacadePropertyReadKind, number>;

/** Fixed-shape read counters: only allowlisted property names and value types, never values. */
export interface CardStageFacadePropertyRead {
  name: string;
  label: CardStageFacadePropertyReadLabel;
  count: number;
  kinds: CardStageFacadePropertyReadKinds;
}

export interface CardStageFacadePropertyReadStats {
  total: number;
  recorded: number;
  missing: number;
  unique: number;
  droppedNames: number;
  droppedReads: number;
  excludedReads: number;
  trackingCapped: boolean;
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
  dom: CardStageFacadeTelemetryDom & { structure: CardStageFacadeTelemetryDomStructure | null };
  globals: Record<string, boolean>;
  windowGlobals: CardStageFacadeTelemetryWindowGlobals;
  jquery: { active: boolean; version: string | null; ready: boolean };
  propertyReads: CardStageFacadePropertyRead[];
  propertyReadStats: CardStageFacadePropertyReadStats;
  hostFacade: CardStageFacadeHostDiagnostics;
  hostEdits: CardStageFacadeHostEdits;
  chatUpdates: CardStageFacadeChatUpdateStats;
  popupHtml: CardStagePopupHtmlDiagnostics;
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

const FACADE_IDENTITY_PLACEHOLDER = '__ITA_CARD_STAGE_FACADE_IDENTITY__';

/** Only the session id and display name cross into the fixed bootstrap; no prompt, settings or lease token. */
function cardStageFacadeIdentity(snapshot: CardStageSnapshot): { chatId: string; characterName: string } {
  let chatId = '';
  let characterName = '';
  if (snapshot !== null && typeof snapshot === 'object' && !Array.isArray(snapshot)) {
    const lease = (snapshot as unknown as Record<string, unknown>).lease;
    if (lease !== null && typeof lease === 'object' && !Array.isArray(lease)) {
      const candidate = (lease as Record<string, unknown>).sessionId;
      if (typeof candidate === 'string') chatId = candidate.slice(0, 256);
    }
    const character = snapshot.character;
    if (character !== null && typeof character === 'object' && !Array.isArray(character)) {
      const candidate = (character as Record<string, unknown>).name;
      if (typeof candidate === 'string') characterName = candidate.slice(0, 256);
    }
  }
  return { chatId, characterName };
}

function scriptSafeJson(value: unknown): string {
  return JSON.stringify(value).replace(/[<>&\u2028\u2029]/g, (character) => '\\u' + character.charCodeAt(0).toString(16).padStart(4, '0'));
}

// Frame-local, empty SillyTavern-shaped roots for card feature detection and UI mounting. They carry
// no chat rows, handlers or host references; the only interactive default (the textarea) is neutralized
// and inert, and #chat only reserves a minimal transparent line so cards can mount their own visible UI.
const FACADE_SKELETON_STYLE = '<style data-stage-facade-skeleton="empty-st-roots">'
  + '#chat{min-height:24px;}'
  + '#send_textarea{appearance:none;-webkit-appearance:none;display:block;flex:0 0 0;width:0;height:0;min-height:0;margin:0;padding:0;border:0;background:transparent;color:inherit;font:inherit;line-height:0;opacity:0;overflow:hidden;pointer-events:none;resize:none;}'
  + '</style>';
const FACADE_DOM_SKELETON = [
  '<div id="sheld">',
  '<div id="chat"></div>',
  '<div id="form_sheld" inert><div id="send_form"><div id="leftSendForm"></div><textarea id="send_textarea"></textarea><div id="rightSendForm"></div></div></div>',
  '</div>',
  '<div id="movingDivs"><div id="movingDivsInner"></div></div>',
  '<div id="top-settings-holder"><div id="top-bar"></div></div>',
  '<div id="extensionsMenu"></div>',
].join('');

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
  const newBody = '<body data-stage-execution="facade-experiment" data-stage-facade="memory-shadow">\n' + FACADE_DOM_SKELETON;
  const bootstrap = FACADE_BOOTSTRAP.replace(FACADE_IDENTITY_PLACEHOLDER, () => scriptSafeJson(cardStageFacadeIdentity(snapshot)));
  if (bootstrap === FACADE_BOOTSTRAP) throw new Error('card stage facade identity could not be placed');
  let document = base.slice(0, rawStart) + bootstrap + '\n' + base.slice(bodyEnd);
  if (!document.includes('</head>')) throw new Error('card stage facade could not extend the document head');
  document = document.replace('</head>', () => FACADE_SKELETON_STYLE + '\n</head>');
  if (!document.includes(oldBody)) throw new Error('card stage facade could not mark the execution document');
  document = document.replace(oldBody, () => newBody);
  return document;
}

const MAX_FACADE_READ_MESSAGES = 512;
const MAX_FACADE_READ_TEXT_BYTES = 4 * 1024 * 1024;
const FACADE_READ_ROLES = new Set(['system', 'user', 'assistant']);
const MAX_FACADE_READ_LOREBOOK_BOOKS = 1024;
const MAX_FACADE_READ_LOREBOOK_ENTRIES = 512;
const MAX_FACADE_READ_LOREBOOK_NAME_CHARS = 512;
const MAX_FACADE_READ_LOREBOOK_BYTES = 16 * 1024 * 1024;
const MAX_FACADE_READ_LOREBOOK_STRING_ITEMS = 4096;

function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) { bytes += 4; i += 1; } else bytes += 3;
    } else bytes += 3;
  }
  return bytes;
}

/** Copies only the active swipe text and stable display fields of snapshot messages. */
export function buildCardStageChatReadModel(snapshot: CardStageSnapshot): CardStageFacadeChatReadModel {
  if (snapshot === null || typeof snapshot !== 'object' || Array.isArray(snapshot)
    || snapshot.kind !== 'card-stage.snapshot' || snapshot.readOnly !== true) {
    throw new Error('invalid card stage facade read model snapshot');
  }
  const chat: unknown = snapshot.chat;
  if (chat === null || typeof chat !== 'object' || Array.isArray(chat)) {
    throw new Error('invalid card stage facade read model chat');
  }
  const rawMessages = (chat as Record<string, unknown>).messages;
  if (!Array.isArray(rawMessages) || rawMessages.length > MAX_FACADE_READ_MESSAGES) {
    throw new Error('invalid card stage facade read model messages');
  }
  const messages: CardStageFacadeChatReadMessage[] = [];
  let expectedIndex: number | null = null;
  let textBytes = 0;
  for (const raw of rawMessages) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('invalid card stage facade read model message');
    }
    const item = raw as Record<string, unknown>;
    const index = item.index;
    const role = item.role;
    const content = item.content;
    if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0) {
      throw new Error('invalid card stage facade read model message index');
    }
    if (typeof role !== 'string' || !FACADE_READ_ROLES.has(role) || typeof content !== 'string') {
      throw new Error('invalid card stage facade read model message fields');
    }
    if (expectedIndex !== null && index !== expectedIndex) {
      throw new Error('card stage facade read model messages must be contiguous');
    }
    const name = typeof item.name === 'string' ? item.name : '';
    textBytes += utf8ByteLength(name) + utf8ByteLength(role) + utf8ByteLength(content);
    if (textBytes > MAX_FACADE_READ_TEXT_BYTES) throw new Error('card stage facade read model text is too large');
    messages.push({ message_id: index, name, role, message: content });
    expectedIndex = index + 1;
  }
  return { messages };
}

function facadeStringArray(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.length > MAX_FACADE_READ_LOREBOOK_STRING_ITEMS) {
    throw new Error('invalid card stage facade lorebook entry ' + label);
  }
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') throw new Error('invalid card stage facade lorebook entry ' + label);
    result.push(item);
  }
  return result;
}

/**
 * Projects only safe, already-snapshotted worldbook fields. Internal ids, raw JSON, scripts,
 * metadata and host paths never enter this model; callers receive fresh plain clones on each API call.
 */
export function buildCardStageLorebookReadModel(snapshot: CardStageSnapshot): CardStageFacadeLorebookReadModel {
  if (snapshot === null || typeof snapshot !== 'object' || Array.isArray(snapshot)
    || snapshot.kind !== 'card-stage.snapshot' || snapshot.readOnly !== true) {
    throw new Error('invalid card stage facade lorebook snapshot');
  }
  const lorebook: unknown = snapshot.lorebook;
  if (lorebook === null || typeof lorebook !== 'object' || Array.isArray(lorebook)
    || (lorebook as Record<string, unknown>).kind !== 'lorebook') {
    throw new Error('invalid card stage facade lorebook projection');
  }
  const rawBooks = (lorebook as Record<string, unknown>).books;
  if (!Array.isArray(rawBooks) || rawBooks.length > MAX_FACADE_READ_LOREBOOK_BOOKS) {
    throw new Error('invalid card stage facade lorebook books');
  }
  const books: CardStageFacadeLorebookBook[] = [];
  let totalEntries = 0;
  let totalBytes = 0;
  let nameBytes = 0;
  for (const rawBook of rawBooks) {
    if (rawBook === null || typeof rawBook !== 'object' || Array.isArray(rawBook)) {
      throw new Error('invalid card stage facade lorebook book');
    }
    const book = rawBook as Record<string, unknown>;
    if (typeof book.name !== 'string' || book.name.length > MAX_FACADE_READ_LOREBOOK_NAME_CHARS
      || !Array.isArray(book.entries)) {
      throw new Error('invalid card stage facade lorebook book');
    }
    nameBytes += utf8ByteLength(book.name);
    if (nameBytes > MAX_FACADE_READ_LOREBOOK_BYTES) throw new Error('card stage facade lorebook model is too large');
    const entries: CardStageFacadeLorebookEntry[] = [];
    for (const rawEntry of book.entries) {
      if (rawEntry === null || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
        throw new Error('invalid card stage facade lorebook entry');
      }
      const entry = rawEntry as Record<string, unknown>;
      const title = entry.title;
      const content = entry.content;
      const strategy = entry.strategy;
      const position = entry.position;
      const order = entry.order;
      const probability = entry.probability;
      if (typeof title !== 'string' || typeof content !== 'string' || typeof strategy !== 'string'
        || typeof position !== 'string' || typeof entry.enabled !== 'boolean') {
        throw new Error('invalid card stage facade lorebook entry fields');
      }
      if (typeof order !== 'number' || !Number.isSafeInteger(order)
        || typeof probability !== 'number' || !Number.isSafeInteger(probability) || probability < 0 || probability > 100) {
        throw new Error('invalid card stage facade lorebook entry numbers');
      }
      const depth = entry.depth;
      if (depth !== undefined && depth !== null && (typeof depth !== 'number' || !Number.isSafeInteger(depth) || depth < 0)) {
        throw new Error('invalid card stage facade lorebook entry depth');
      }
      const key = facadeStringArray(entry.keys, 'keys');
      const keysecondary = facadeStringArray(entry.secondaryKeys, 'secondaryKeys');
      const constant = strategy === '常驻' || strategy === 'constant';
      const vectorized = !constant && (strategy === '向量化' || strategy === 'vectorized');
      const enabled = entry.enabled === true && strategy !== '禁用';
      const projected: CardStageFacadeLorebookEntry = {
        uid: entries.length,
        key,
        keysecondary,
        keys: key.slice(),
        comment: title,
        content,
        constant,
        selective: keysecondary.length > 0,
        enabled,
        disable: !enabled,
        type: constant ? 'constant' : vectorized ? 'vectorized' : 'selective',
        order,
        position,
        probability,
        depth: typeof depth === 'number' ? depth : null,
      };
      const size = utf8ByteLength(JSON.stringify(projected));
      totalEntries += 1;
      totalBytes += size;
      if (totalEntries > MAX_FACADE_READ_LOREBOOK_ENTRIES) throw new Error('card stage facade lorebook model has too many entries');
      if (totalBytes > MAX_FACADE_READ_LOREBOOK_BYTES) throw new Error('card stage facade lorebook model is too large');
      entries.push(projected);
    }
    books.push({ name: book.name, entries });
  }
  return { books };
}

/** Copies only id/name/source and, when supplied, minimal read-only models; never serializes srcdoc. */
export function buildCardStageFacadePacket(
  nonce: string,
  scripts: readonly CardStageRuntimeScript[],
  options?: CardStageFacadePacketOptions,
): CardStageFacadeExecutionPacket {
  assertNonce(nonce);
  assertScripts(scripts);
  const packet: CardStageFacadeExecutionPacket = {
    type: CARD_STAGE_FACADE_PACKET_TYPE,
    protocolVersion: CARD_STAGE_FACADE_PROTOCOL_VERSION,
    nonce,
    scripts: scripts.map((script) => ({ id: script.id, name: script.name, source: script.source })),
  };
  if (options !== undefined) {
    if (options === null || typeof options !== 'object' || Array.isArray(options)) {
      throw new Error('invalid card stage facade packet options');
    }
    const keys = Object.keys(options);
    if (keys.some((key) => key !== 'snapshot')) throw new Error('invalid card stage facade packet options');
    if (options.snapshot !== undefined) {
      packet.readModel = buildCardStageChatReadModel(options.snapshot);
      const lorebook: unknown = options.snapshot.lorebook;
      if (lorebook !== null && typeof lorebook === 'object' && !Array.isArray(lorebook)
        && (lorebook as Record<string, unknown>).kind === 'lorebook') {
        packet.lorebookReadModel = buildCardStageLorebookReadModel(options.snapshot);
      }
    }
  }
  return packet;
}

const RAW_BOOTSTRAP_OPEN = '<script data-stage-execution-bootstrap="probe-only">';

const FACADE_BOOTSTRAP = `<script data-stage-facade-bootstrap="experiment">
(function () {
  'use strict';
  var expectedNonce = document.documentElement.getAttribute('data-stage-nonce') || '';
  if (!/^[0-9a-f]{64}$/.test(expectedNonce)) return;
  var SNAPSHOT_IDENTITY = ${FACADE_IDENTITY_PLACEHOLDER};
  var snapshotChatId = SNAPSHOT_IDENTITY && typeof SNAPSHOT_IDENTITY.chatId === 'string' ? SNAPSHOT_IDENTITY.chatId : '';
  var snapshotCharacterName = SNAPSHOT_IDENTITY && typeof SNAPSHOT_IDENTITY.characterName === 'string' ? SNAPSHOT_IDENTITY.characterName : '';
  var nativeWindow = window;
  var nativeParent = nativeWindow.parent;
  var nativePost = nativeParent && typeof nativeParent.postMessage === 'function' ? nativeParent.postMessage.bind(nativeParent) : null;
  var nativeNow = typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now.bind(performance) : null;
  var nativeGetComputedStyle = typeof nativeWindow.getComputedStyle === 'function' ? nativeWindow.getComputedStyle.bind(nativeWindow) : null;
  var nativeGetOwnPropertyNames = Object.getOwnPropertyNames;
  var nativeQuerySelector = nativeWindow.Document && nativeWindow.Document.prototype && typeof nativeWindow.Document.prototype.querySelector === 'function' ? nativeWindow.Document.prototype.querySelector : null;
  var NativePromise = nativeWindow.Promise;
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
  var TELEMETRY_REQUEST_TYPE = 'itavern-stage-telemetry-request';
  var MAX_TELEMETRY_REQUESTS = ${CARD_STAGE_FACADE_TELEMETRY_MAX_REQUESTS};
  var MAX_TELEMETRY_SEQUENCE = ${CARD_STAGE_FACADE_TELEMETRY_MAX_SEQUENCE};
  var MAX_TELEMETRY_ERRORS = 24;
  var MAX_TRACKED_TIMERS = 2048;
  var MAX_COUNTER = 1000000000;
  var MAX_TIMER_DELAY = 2147483647;
  var PROPERTY_READ_KINDS = ${JSON.stringify(CARD_STAGE_FACADE_PROPERTY_READ_KINDS)};
  var PROPERTY_READ_EXCLUDED = ${JSON.stringify(CARD_STAGE_FACADE_PROPERTY_READ_EXCLUDED)};
  var PROPERTY_READ_NAME_RE = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/;
  var MAX_PROPERTY_READ_NAMES = ${CARD_STAGE_FACADE_PROPERTY_READ_LIMITS.names};
  var MAX_PROPERTY_READS = ${CARD_STAGE_FACADE_PROPERTY_READ_LIMITS.reads};
  var propertyReadRecords = new Map();
  var propertyReadTotals = { total: 0, recorded: 0, missing: 0, droppedNames: 0, droppedReads: 0, excludedReads: 0, trackingCapped: false };
  var GLOBAL_API_NAMES = ['TavernHelper', 'SillyTavern', 'eventOn', 'eventOnce', 'eventEmit', 'eventRemoveListener', 'getVariables', 'replaceVariables', 'getChatMessages', 'getCurrentCharPrimaryLorebook', 'getLorebookEntries', 'toastr', 'Mvu'];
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
        var result;
        if (property === 'defaultView') result = getFacadeWindow();
        else {
          var value = Reflect.get(realDocument, property, realDocument);
          if (typeof value === 'function') {
            if (bound.has(property)) result = bound.get(property);
            else { result = value.bind(realDocument); bound.set(property, result); }
          } else result = value;
        }
        if (typeof property === 'string') recordPropertyRead('document', property, result);
        return result;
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
    function readNativeWindow(property) {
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
    }
    var proxy = new Proxy(target, {
      get: function (ignored, property) {
        var result;
        if (typeof property === 'string') {
          if (selfProps[property] === true) result = proxy;
          else if (property === 'document') result = realDocument;
          else if (property === 'localStorage') result = local;
          else if (property === 'sessionStorage') result = session;
          else if (property === 'indexedDB') result = idb;
          // Diagnostic host API shadows exist only on this facade, never on the native frame globals.
          else if (hasProvision(property)) result = provisions[property];
          else result = readNativeWindow(property);
          recordPropertyRead('window', property, result);
          return result;
        }
        return readNativeWindow(property);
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
  var MAX_HOST_RANGE_CATEGORIES = 24;
  var MAX_LIFECYCLE_EVENT_ARGS = 8;
  var MAX_LIFECYCLE_STRING_LENGTH = 512;
  var LIFECYCLE_EVENTS = Object.create(null);
  for (var lifecycleEventIndex = 0; lifecycleEventIndex < ${JSON.stringify(CARD_STAGE_FACADE_LIFECYCLE_EVENTS)}.length; lifecycleEventIndex += 1) {
    LIFECYCLE_EVENTS[${JSON.stringify(CARD_STAGE_FACADE_LIFECYCLE_EVENTS)}[lifecycleEventIndex]] = true;
  }
  var hostEditStats = { hostEventsReceived: 0 };
  var MAX_CHAT_READ_MESSAGES = 512;
  var MAX_CHAT_TEXT_BYTES = 4 * 1024 * 1024;
  var MAX_CHAT_REVISION = MAX_COUNTER;
  var chatUpdateStats = { updatesReceived: 0, rejected: 0 };
  var chatRevision = 0;
  var MAX_SAFE_INTEGER = 9007199254740991;
  var HOST_INVALID_ARGUMENTS_CODE = 'ITA_HOST_API_INVALID_ARGUMENTS';
  var CHAT_ROLE_VALUES = Object.create(null);
  CHAT_ROLE_VALUES.system = true;
  CHAT_ROLE_VALUES.user = true;
  CHAT_ROLE_VALUES.assistant = true;
  var chatReadAvailable = false;
  var chatReadMessages = Object.freeze([]);
  var lorebookReadAvailable = false;
  var lorebookBooks = new Map();
  var lorebookPrimaryName = null;
  var MAX_LOREBOOK_BOOKS = ${MAX_FACADE_READ_LOREBOOK_BOOKS};
  var MAX_LOREBOOK_ENTRIES = ${MAX_FACADE_READ_LOREBOOK_ENTRIES};
  var MAX_LOREBOOK_NAME_CHARS = ${MAX_FACADE_READ_LOREBOOK_NAME_CHARS};
  var MAX_LOREBOOK_STRING_ITEMS = ${MAX_FACADE_READ_LOREBOOK_STRING_ITEMS};
  var MAX_LOREBOOK_MODEL_BYTES = ${MAX_FACADE_READ_LOREBOOK_BYTES};
  var LOREBOOK_ENTRY_KEYS = ['uid', 'key', 'keysecondary', 'keys', 'comment', 'content', 'constant', 'selective', 'enabled', 'disable', 'type', 'order', 'position', 'probability', 'depth'];
  var LOREBOOK_ENTRY_TYPES = Object.create(null);
  LOREBOOK_ENTRY_TYPES.constant = true;
  LOREBOOK_ENTRY_TYPES.selective = true;
  LOREBOOK_ENTRY_TYPES.vectorized = true;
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
  var hostApiTotals = { total: 0, rejected: 0, threw: 0, succeeded: 0, returnedMessageCount: 0, droppedNames: 0, droppedCalls: 0 };
  var hostApiRecords = new Map();
  var hostEventTotals = { registrations: 0, emits: 0, removals: 0, activeListeners: 0, droppedNames: 0, droppedCalls: 0, droppedUnknownConstants: 0 };
  var hostEventRecords = new Map();
  var hostUnknownEventConstants = new Map();
  var FRAME_SETTINGS_DEBOUNCE_MS = 50;
  var MAX_TOAST_QUEUE = 32;
  var frameStateTotals = {
    saveSettingsCalls: 0, saveSettingsDebouncedCalls: 0, saveSettingsDebouncedFired: 0, saveSettingsDebouncedCoalesced: 0,
    toastrTotal: 0, toastrInfo: 0, toastrSuccess: 0, toastrWarning: 0, toastrError: 0, toastrShow: 0
  };
  var saveSettingsDebounceTimer = null;
  var hostExtensionSettings = {};
  var hostChatMetadata = {};
  var hostToastQueue = [];

  // Settings are frame-local state only: no host storage RPC exists behind this facade.
  function frameSaveSettings() {
    bump(frameStateTotals, 'saveSettingsCalls');
  }
  function frameSaveSettingsDebounced() {
    bump(frameStateTotals, 'saveSettingsDebouncedCalls');
    if (saveSettingsDebounceTimer !== null) {
      var previous = saveSettingsDebounceTimer;
      saveSettingsDebounceTimer = null;
      bump(frameStateTotals, 'saveSettingsDebouncedCoalesced');
      try { if (nativeTimers.clearTimeout) nativeTimers.clearTimeout(previous); } catch (ignored) {}
    }
    if (!nativeTimers.setTimeout) return;
    var id = nativeTimers.setTimeout(function () {
      if (saveSettingsDebounceTimer !== id) return;
      saveSettingsDebounceTimer = null;
      bump(frameStateTotals, 'saveSettingsDebouncedFired');
    }, FRAME_SETTINGS_DEBOUNCE_MS);
    saveSettingsDebounceTimer = id;
  }
  function createHostToastr() {
    var toastr = {};
    var kinds = ['info', 'success', 'warning', 'error', 'show'];
    for (var i = 0; i < kinds.length; i += 1) {
      (function (kind) {
        var counter = 'toastr' + kind.charAt(0).toUpperCase() + kind.slice(1);
        toastr[kind] = function () {
          bump(frameStateTotals, 'toastrTotal');
          bump(frameStateTotals, counter);
          if (hostToastQueue.length >= MAX_TOAST_QUEUE) hostToastQueue.shift();
          hostToastQueue.push({ kind: kind });
        };
      })(kinds[i]);
    }
    return toastr;
  }
  function projectChatMessage(stored) {
    return {
      name: stored.name, mes: stored.message, is_user: stored.role === 'user', is_system: stored.role === 'system',
      send_date: '', extra: {}
    };
  }
  function projectChat() {
    var result = [];
    for (var i = 0; i < chatReadMessages.length; i += 1) result.push(projectChatMessage(chatReadMessages[i]));
    return result;
  }
  function projectCharacter() {
    return { name: snapshotCharacterName, avatar: 'none', description: '', personality: '', scenario: '', first_mes: '' };
  }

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

  function TavernHelperInvalidArgumentsError(apiName) {
    var safeName = safeSymbol(apiName);
    var error = new Error(safeName ? 'ITA host API invalid arguments: ' + safeName : 'ITA host API invalid arguments');
    try { Object.setPrototypeOf(error, TavernHelperInvalidArgumentsError.prototype); } catch (ignored) {}
    error.name = 'TavernHelperInvalidArgumentsError';
    error.code = HOST_INVALID_ARGUMENTS_CODE;
    if (safeName) error.api = safeName;
    return error;
  }
  TavernHelperInvalidArgumentsError.prototype = Object.create(Error.prototype);
  TavernHelperInvalidArgumentsError.prototype.constructor = TavernHelperInvalidArgumentsError;

  function argumentTypeName(value) {
    try {
      if (value === null) return 'null';
      if (Array.isArray(value)) return 'array';
      return typeof value;
    } catch (ignored) { return 'unknown'; }
  }
  function isChatMessagesApiName(name) {
    return name === 'getChatMessages' || name === 'TavernHelper.getChatMessages' || name === 'SillyTavern.getChatMessages';
  }
  function isSafeInteger(value) {
    return typeof value === 'number' && isFinite(value) && Math.floor(value) === value && Math.abs(value) <= MAX_SAFE_INTEGER;
  }
  function parseRangeInteger(text) {
    if (!/^-?\\d+$/.test(text)) return null;
    var value = Number(text);
    if (!isSafeInteger(value)) return null;
    return value === 0 ? 0 : value;
  }
  function normalizeRangeEndpoint(token) {
    if (token === 'latest' || token === 'last') return 'latest';
    return parseRangeInteger(token);
  }
  function parseChatRange(value) {
    if (typeof value === 'number') {
      if (!isSafeInteger(value)) return null;
      var number = value === 0 ? 0 : value;
      return { rawType: 'number', kind: 'single', start: number, end: number };
    }
    if (typeof value !== 'string') return null;
    var text = value.trim().replace(/\\{\\{\\s*lastMessageId\\s*\\}\\}/g, 'latest');
    text = text.split('$' + '{lastMessageId}').join('latest');
    if (!text) return null;
    if (text === 'latest' || text === 'last') return { rawType: 'string', kind: 'single', start: 'latest', end: 'latest' };
    var single = normalizeRangeEndpoint(text);
    if (single !== null) return { rawType: 'string', kind: 'single', start: single, end: single };
    var range = /^(-?\\d+|latest|last)\\s*-\\s*(-?\\d+|latest|last)?$/.exec(text);
    if (!range) return null;
    var start = normalizeRangeEndpoint(range[1]);
    var end = range[2] === undefined ? null : normalizeRangeEndpoint(range[2]);
    if (start === null || (range[2] !== undefined && end === null)) return null;
    return { rawType: 'string', kind: 'range', start: start, end: end };
  }
  function chatRangeTelemetryLabel(value) {
    var parsed = parseChatRange(value);
    if (parsed === null) {
      if (typeof value === 'number') return 'number:invalid';
      if (typeof value === 'string') return 'invalid-string:length=' + Math.min(value.length, MAX_COUNTER);
      return 'invalid:' + argumentTypeName(value);
    }
    function endpoint(token) { return token === 'latest' ? 'latest' : String(token); }
    if (parsed.kind === 'single') return parsed.rawType + ':' + endpoint(parsed.start);
    return parsed.rawType + '-range:' + endpoint(parsed.start) + '-' + (parsed.end === null ? 'open' : endpoint(parsed.end));
  }
  function recordHostApiRange(record, args) {
    var label;
    try { label = chatRangeTelemetryLabel(args.length > 0 ? args[0] : undefined); }
    catch (ignored) { label = 'unreadable'; }
    var existing = record.rangeIndex.get(label);
    if (existing) { bump(existing, 'count'); return; }
    if (record.ranges.length >= MAX_HOST_RANGE_CATEGORIES) { bump(record, 'omittedRanges'); return; }
    var entry = { label: label, count: 1 };
    record.ranges.push(entry);
    record.rangeIndex.set(label, entry);
  }
  function bumpHostApiOutcome(record, outcome, returned) {
    if (outcome !== 'rejected' && outcome !== 'threw' && outcome !== 'succeeded') return;
    bump(hostApiTotals, outcome);
    if (record) bump(record, outcome);
    if (outcome !== 'succeeded') return;
    if (typeof returned !== 'number' || !isFinite(returned) || returned < 0 || returned > MAX_COUNTER) returned = 0;
    returned = Math.floor(returned);
    if (returned > 0) {
      hostApiTotals.returnedMessageCount = Math.min(MAX_COUNTER, hostApiTotals.returnedMessageCount + returned);
      if (record) record.returnedMessageCount = Math.min(MAX_COUNTER, record.returnedMessageCount + returned);
    }
  }
  function recordHostApiCall(name, outcome, args) {
    bump(hostApiTotals, 'total');
    var safeName = typeof name === 'string' ? safeSymbol(name) : null;
    if (!safeName) { bump(hostApiTotals, 'droppedCalls'); bumpHostApiOutcome(null, outcome, 0); return; }
    var record = hostApiRecords.get(safeName);
    if (!record) {
      if (hostApiRecords.size >= MAX_HOST_API_NAMES) { bump(hostApiTotals, 'droppedNames'); bump(hostApiTotals, 'droppedCalls'); bumpHostApiOutcome(null, outcome, 0); return; }
      record = {
        name: safeName, count: 0, rejected: 0, threw: 0, succeeded: 0, returnedMessageCount: 0,
        signatures: [], signatureIndex: new Map(), omittedSignatures: 0,
        ranges: [], rangeIndex: new Map(), omittedRanges: 0
      };
      hostApiRecords.set(safeName, record);
    }
    bump(record, 'count');
    bumpHostApiOutcome(record, outcome, 0);
    var argCount = 0;
    try { argCount = args.length; } catch (ignored) { argCount = 0; }
    if (!(argCount >= 0) || argCount > MAX_COUNTER) argCount = 0;
    var types = [];
    var keep = Math.min(argCount, MAX_HOST_CALL_ARGS);
    for (var i = 0; i < keep; i += 1) types.push(argumentTypeName(args[i]));
    var signatureKey = String(argCount) + ':' + types.join(',');
    var signature = record.signatureIndex.get(signatureKey);
    if (signature) bump(signature, 'count');
    else if (record.signatures.length < MAX_HOST_CALL_SIGNATURES) {
      signature = { argCount: argCount, types: types, count: 1 };
      record.signatures.push(signature);
      record.signatureIndex.set(signatureKey, signature);
    } else bump(record, 'omittedSignatures');
    if (isChatMessagesApiName(safeName)) recordHostApiRange(record, args);
  }
  function recordHostApiCompletion(name, outcome, returned) {
    var safeName = typeof name === 'string' ? safeSymbol(name) : null;
    bumpHostApiOutcome(safeName ? hostApiRecords.get(safeName) || null : null, outcome, returned);
  }
  function createUnavailableApi(name) {
    return function () {
      var args = arguments;
      recordHostApiCall(name, 'rejected', args);
      return NativePromise.reject(new TavernHelperUnavailableError(name));
    };
  }
  function parseChatOptions(raw) {
    if (raw === undefined) return { roleFilter: null };
    if (!isRecord(raw)) return null;
    var keys = Object.keys(raw);
    for (var i = 0; i < keys.length; i += 1) {
      if (keys[i] !== 'role' && keys[i] !== 'hide_state' && keys[i] !== 'include_swipes') return null;
    }
    var role = raw.role;
    var roleFilter = null;
    if (role !== undefined) {
      if (typeof role === 'string') {
        if (role === 'all') roleFilter = null;
        else if (CHAT_ROLE_VALUES[role] === true) { roleFilter = Object.create(null); roleFilter[role] = true; }
        else return null;
      } else if (Array.isArray(role)) {
        var selected = Object.create(null);
        var includeAll = false;
        for (var j = 0; j < role.length; j += 1) {
          var entry = role[j];
          if (typeof entry !== 'string') return null;
          if (entry === 'all') includeAll = true;
          else if (CHAT_ROLE_VALUES[entry] === true) selected[entry] = true;
          else return null;
        }
        roleFilter = includeAll ? null : selected;
      } else return null;
    }
    if (raw.hide_state !== undefined && raw.hide_state !== 'all') return null;
    if (raw.include_swipes !== undefined && raw.include_swipes !== false) return null;
    return { roleFilter: roleFilter };
  }
  function queryChatMessages(range, rawOptions) {
    var parsed = parseChatRange(range);
    if (parsed === null) return null;
    var options = parseChatOptions(rawOptions);
    if (options === null) return null;
    var length = chatReadMessages.length;
    if (length === 0) return [];
    var oldest = chatReadMessages[0].message_id;
    function position(token) {
      if (token === 'latest') return length - 1;
      return token < 0 ? length + token : token - oldest;
    }
    var first;
    var last;
    if (parsed.kind === 'single') {
      first = position(parsed.start);
      last = first;
    } else {
      first = Math.max(0, position(parsed.start));
      last = parsed.end === null ? length - 1 : Math.min(length - 1, position(parsed.end));
    }
    if (first < 0) first = 0;
    if (last > length - 1) last = length - 1;
    if (first > last) return [];
    var result = [];
    for (var i = first; i <= last; i += 1) {
      var stored = chatReadMessages[i];
      if (options.roleFilter !== null && options.roleFilter[stored.role] !== true) continue;
      result.push({ message_id: stored.message_id, name: stored.name, role: stored.role, message: stored.message });
    }
    return result;
  }
  function invokeGetLastMessageId() {
    return chatReadMessages.length === 0 ? -1 : chatReadMessages[chatReadMessages.length - 1].message_id;
  }
  function createReadApi(name, resultCountsMessages) {
    return function () {
      var args = arguments;
      if (!chatReadAvailable) {
        recordHostApiCall(name, 'rejected', args);
        return NativePromise.reject(new TavernHelperUnavailableError(name));
      }
      recordHostApiCall(name, 'pending', args);
      var value;
      try {
        value = resultCountsMessages
          ? queryChatMessages(args.length > 0 ? args[0] : undefined, args.length > 1 ? args[1] : undefined)
          : invokeGetLastMessageId();
      } catch (error) {
        recordHostApiCompletion(name, 'threw', 0);
        return NativePromise.reject(error);
      }
      if (value === null) {
        recordHostApiCompletion(name, 'rejected', 0);
        return NativePromise.reject(new TavernHelperInvalidArgumentsError(name));
      }
      var returned = resultCountsMessages ? value.length : 0;
      recordHostApiCompletion(name, 'succeeded', returned);
      // Upstream getLastMessageId is synchronous; callers interpolate it directly into range strings.
      if (!resultCountsMessages) return value;
      return NativePromise.resolve(value);
    };
  }
  function validateChatMessages(rawMessages) {
    if (!Array.isArray(rawMessages) || rawMessages.length > MAX_CHAT_READ_MESSAGES) return null;
    var messages = [];
    var previous = null;
    var textBytes = 0;
    for (var i = 0; i < rawMessages.length; i += 1) {
      var item = rawMessages[i];
      if (!isRecord(item)) return null;
      var itemKeys = Object.keys(item);
      if (itemKeys.length !== 4 || !Object.prototype.hasOwnProperty.call(item, 'message_id')
        || !Object.prototype.hasOwnProperty.call(item, 'role') || !Object.prototype.hasOwnProperty.call(item, 'name')
        || !Object.prototype.hasOwnProperty.call(item, 'message')) return null;
      if (!isSafeInteger(item.message_id) || item.message_id < 0 || CHAT_ROLE_VALUES[item.role] !== true
        || typeof item.name !== 'string' || typeof item.message !== 'string') return null;
      if (previous !== null && item.message_id !== previous + 1) return null;
      // UTF-8 bytes are never fewer than UTF-16 code units, so this rejects oversized text before scanning it.
      if (item.name.length + item.role.length + item.message.length > MAX_CHAT_TEXT_BYTES - textBytes) return null;
      textBytes += utf8ByteLength(item.name) + utf8ByteLength(item.role) + utf8ByteLength(item.message);
      if (textBytes > MAX_CHAT_TEXT_BYTES) return null;
      messages.push(Object.freeze({ message_id: item.message_id, name: item.name, role: item.role, message: item.message }));
      previous = item.message_id;
    }
    return Object.freeze(messages);
  }
  function validateChatReadModel(raw) {
    try {
      if (!isRecord(raw)) return null;
      var keys = Object.keys(raw);
      if (keys.length !== 1 || keys[0] !== 'messages') return null;
      var messages = validateChatMessages(raw.messages);
      if (messages === null) return null;
      return Object.freeze(messages);
    } catch (ignored) { return null; }
  }
  function addLorebookModelBytes(budget, text) {
    budget.bytes += utf8ByteLength(text);
    return budget.bytes <= MAX_LOREBOOK_MODEL_BYTES;
  }
  function copyLorebookStringArray(raw, budget) {
    if (!Array.isArray(raw) || raw.length > MAX_LOREBOOK_STRING_ITEMS) return null;
    var copy = [];
    for (var i = 0; i < raw.length; i += 1) {
      var item = raw[i];
      if (typeof item !== 'string' || !addLorebookModelBytes(budget, item)) return null;
      copy.push(item);
    }
    return copy;
  }
  // Validates and freezes the packet's lorebook projection; returned entry objects are never shared with scripts.
  function validateLorebookEntry(raw, index, budget) {
    if (!isRecord(raw)) return null;
    var names = Object.keys(raw);
    if (names.length !== LOREBOOK_ENTRY_KEYS.length) return null;
    for (var n = 0; n < names.length; n += 1) {
      if (LOREBOOK_ENTRY_KEYS.indexOf(names[n]) < 0) return null;
    }
    if (!isSafeInteger(raw.uid) || raw.uid !== index) return null;
    if (typeof raw.constant !== 'boolean' || typeof raw.selective !== 'boolean'
      || typeof raw.enabled !== 'boolean' || typeof raw.disable !== 'boolean') return null;
    if (typeof raw.type !== 'string' || LOREBOOK_ENTRY_TYPES[raw.type] !== true) return null;
    if (!isSafeInteger(raw.order) || !isSafeInteger(raw.probability) || raw.probability < 0 || raw.probability > 100) return null;
    if (raw.depth !== null && (!isSafeInteger(raw.depth) || raw.depth < 0)) return null;
    if (typeof raw.comment !== 'string' || typeof raw.content !== 'string' || typeof raw.position !== 'string') return null;
    if (!addLorebookModelBytes(budget, raw.comment) || !addLorebookModelBytes(budget, raw.content)
      || !addLorebookModelBytes(budget, raw.position)) return null;
    var key = copyLorebookStringArray(raw.key, budget);
    var keysecondary = copyLorebookStringArray(raw.keysecondary, budget);
    var keys = copyLorebookStringArray(raw.keys, budget);
    if (key === null || keysecondary === null || keys === null) return null;
    if (keys.length !== key.length) return null;
    for (var i = 0; i < key.length; i += 1) if (keys[i] !== key[i]) return null;
    if (raw.disable !== !raw.enabled) return null;
    if (raw.constant !== (raw.type === 'constant') || raw.selective !== (keysecondary.length > 0)) return null;
    return Object.freeze({
      uid: raw.uid, key: Object.freeze(key), keysecondary: Object.freeze(keysecondary), keys: Object.freeze(keys),
      comment: raw.comment, content: raw.content, constant: raw.constant, selective: raw.selective,
      enabled: raw.enabled, disable: raw.disable, type: raw.type, order: raw.order, position: raw.position,
      probability: raw.probability, depth: raw.depth
    });
  }
  function validateLorebookReadModel(raw) {
    try {
      if (!isRecord(raw)) return null;
      var topKeys = Object.keys(raw);
      if (topKeys.length !== 1 || topKeys[0] !== 'books') return null;
      if (!Array.isArray(raw.books) || raw.books.length > MAX_LOREBOOK_BOOKS) return null;
      var books = new Map();
      var primaryName = null;
      var totalEntries = 0;
      var budget = { bytes: 0 };
      for (var b = 0; b < raw.books.length; b += 1) {
        var rawBook = raw.books[b];
        if (!isRecord(rawBook)) return null;
        var bookKeys = Object.keys(rawBook);
        if (bookKeys.length !== 2 || !Object.prototype.hasOwnProperty.call(rawBook, 'name')
          || !Object.prototype.hasOwnProperty.call(rawBook, 'entries')) return null;
        var name = rawBook.name;
        var rawEntries = rawBook.entries;
        if (typeof name !== 'string' || name.length > MAX_LOREBOOK_NAME_CHARS || !Array.isArray(rawEntries)) return null;
        if (!addLorebookModelBytes(budget, name)) return null;
        var entries = [];
        for (var e = 0; e < rawEntries.length; e += 1) {
          totalEntries += 1;
          if (totalEntries > MAX_LOREBOOK_ENTRIES) return null;
          var entry = validateLorebookEntry(rawEntries[e], entries.length, budget);
          if (entry === null) return null;
          entries.push(entry);
        }
        var frozenEntries = Object.freeze(entries);
        if (!books.has(name)) books.set(name, frozenEntries);
        if (primaryName === null && name.length > 0) primaryName = name;
      }
      return { primaryName: primaryName, books: books };
    } catch (ignored) { return null; }
  }
  // Ordinary fresh clones: callers may reorder, add, remove or mutate entries without touching the cache.
  function cloneLorebookEntries(storedEntries) {
    var result = [];
    for (var i = 0; i < storedEntries.length; i += 1) {
      var entry = storedEntries[i];
      result.push({
        uid: entry.uid, key: entry.key.slice(), keysecondary: entry.keysecondary.slice(), keys: entry.keys.slice(),
        comment: entry.comment, content: entry.content, constant: entry.constant, selective: entry.selective,
        enabled: entry.enabled, disable: entry.disable, type: entry.type, order: entry.order, position: entry.position,
        probability: entry.probability, depth: entry.depth
      });
    }
    return result;
  }
  function createPrimaryLorebookApi(name) {
    return function () {
      var args = arguments;
      if (!lorebookReadAvailable) {
        recordHostApiCall(name, 'rejected', args);
        return NativePromise.reject(new TavernHelperUnavailableError(name));
      }
      recordHostApiCall(name, 'pending', args);
      recordHostApiCompletion(name, 'succeeded', 0);
      // Upstream declares this accessor as synchronous string|null; await still works for callers that wrap it.
      return lorebookPrimaryName;
    };
  }
  function createLorebookEntriesApi(name) {
    return function () {
      var args = arguments;
      if (!lorebookReadAvailable) {
        recordHostApiCall(name, 'rejected', args);
        return NativePromise.reject(new TavernHelperUnavailableError(name));
      }
      recordHostApiCall(name, 'pending', args);
      var requested = args.length > 0 ? args[0] : undefined;
      var stored = typeof requested === 'string' ? lorebookBooks.get(requested) : undefined;
      if (typeof requested !== 'string' || stored === undefined) {
        recordHostApiCompletion(name, 'rejected', 0);
        return NativePromise.reject(new TavernHelperInvalidArgumentsError(name));
      }
      try {
        var entries = cloneLorebookEntries(stored);
        recordHostApiCompletion(name, 'succeeded', 0);
        return NativePromise.resolve(entries);
      } catch (error) {
        recordHostApiCompletion(name, 'threw', 0);
        return NativePromise.reject(error);
      }
    };
  }
  // Upstream getLorebooks returns a synchronous fresh copy of the worldbook name list.
  function createLorebookNamesApi(name) {
    return function () {
      var args = arguments;
      if (!lorebookReadAvailable) {
        recordHostApiCall(name, 'rejected', args);
        return NativePromise.reject(new TavernHelperUnavailableError(name));
      }
      recordHostApiCall(name, 'pending', args);
      try {
        var names = [];
        lorebookBooks.forEach(function (ignored, bookName) { names.push(bookName); });
        recordHostApiCompletion(name, 'succeeded', 0);
        return names;
      } catch (error) {
        recordHostApiCompletion(name, 'threw', 0);
        return NativePromise.reject(error);
      }
    };
  }
  // Typed deprecated options: current character only, optional projection over primary/additional.
  function parseCharLorebooksOptions(args) {
    if (args.length === 0 || args[0] === undefined) return { type: 'all' };
    var raw = args[0];
    if (!isRecord(raw)) return null;
    var keys = Object.keys(raw);
    for (var i = 0; i < keys.length; i += 1) {
      if (keys[i] !== 'name' && keys[i] !== 'type') return null;
    }
    if (raw.name !== undefined) {
      if (typeof raw.name !== 'string') return null;
      if (raw.name !== 'current' && (snapshotCharacterName === '' || raw.name !== snapshotCharacterName)) return null;
    }
    var projection = 'all';
    if (raw.type !== undefined) {
      if (raw.type !== 'all' && raw.type !== 'primary' && raw.type !== 'additional') return null;
      projection = raw.type;
    }
    return { type: projection };
  }
  // Upstream returns synchronous fresh {primary, additional}; never resolves another character's bindings.
  function createCharLorebooksApi(name) {
    return function () {
      var args = arguments;
      if (!lorebookReadAvailable) {
        recordHostApiCall(name, 'rejected', args);
        return NativePromise.reject(new TavernHelperUnavailableError(name));
      }
      recordHostApiCall(name, 'pending', args);
      var options = parseCharLorebooksOptions(args);
      if (options === null) {
        recordHostApiCompletion(name, 'rejected', 0);
        return NativePromise.reject(new TavernHelperInvalidArgumentsError(name));
      }
      try {
        var primary = lorebookPrimaryName;
        var additional = [];
        lorebookBooks.forEach(function (ignored, bookName) { if (bookName !== primary) additional.push(bookName); });
        if (options.type === 'primary') additional = [];
        else if (options.type === 'additional') primary = null;
        recordHostApiCompletion(name, 'succeeded', 0);
        return { primary: primary, additional: additional };
      } catch (error) {
        recordHostApiCompletion(name, 'threw', 0);
        return NativePromise.reject(error);
      }
    };
  }
  function chatUpdateDiagnostics() {
    return { updatesReceived: chatUpdateStats.updatesReceived, rejected: chatUpdateStats.rejected, revision: chatRevision };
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
        var result = undefined;
        if (property === 'then' || property === 'toJSON' || property === 'valueOf' || property === 'toString' || property === 'constructor') result = undefined;
        else if (Object.prototype.hasOwnProperty.call(target, property)) result = target[property];
        else {
          recordUnknownEventConstant(property);
          result = API_IDENTIFIER_RE.test(property) ? property : undefined;
        }
        recordPropertyRead('eventTypes', property, result);
        return result;
      }
    });
  }

  // TavernHelper.generateRaw transport only. A grant is an explicit, nonce-checked parent capability;
  // without one, calls keep the original TavernHelperUnavailableError path. The frame never sees
  // provider keys, endpoints, token accounting or the real host request/response objects.
  var GENERATION_GRANT_TYPE = ${JSON.stringify(CARD_STAGE_FACADE_GENERATION_GRANT_TYPE)};
  var GENERATION_REQUEST_TYPE = ${JSON.stringify(CARD_STAGE_FACADE_GENERATION_REQUEST_TYPE)};
  var GENERATION_RESPONSE_TYPE = ${JSON.stringify(CARD_STAGE_FACADE_GENERATION_RESPONSE_TYPE)};
  var GENERATION_MAX_PENDING = ${CARD_STAGE_FACADE_GENERATION_LIMITS.maxPending};
  var GENERATION_MAX_REQUESTS = ${CARD_STAGE_FACADE_GENERATION_LIMITS.maxRequestsPerGrant};
  var GENERATION_DEFAULT_MAX_OUTPUT = ${CARD_STAGE_FACADE_GENERATION_LIMITS.defaultMaxOutputChars};
  var GENERATION_MAX_OUTPUT = ${CARD_STAGE_FACADE_GENERATION_LIMITS.maxOutputChars};
  var GENERATION_DEFAULT_TIMEOUT = ${CARD_STAGE_FACADE_GENERATION_LIMITS.defaultTimeoutMs};
  var GENERATION_MIN_TIMEOUT = ${CARD_STAGE_FACADE_GENERATION_LIMITS.minTimeoutMs};
  var GENERATION_MAX_TIMEOUT = ${CARD_STAGE_FACADE_GENERATION_LIMITS.maxTimeoutMs};
  var GENERATION_MAX_INPUT_BYTES = ${CARD_STAGE_FACADE_GENERATION_LIMITS.maxInputBytes};
  var GENERATION_MAX_MESSAGES = ${CARD_STAGE_FACADE_GENERATION_LIMITS.maxMessages};
  var GENERATION_MAX_ORDERED_PROMPTS = ${CARD_STAGE_FACADE_GENERATION_LIMITS.maxOrderedPrompts};
  var GENERATION_MAX_ORDERED_PROMPT_CHARS = ${CARD_STAGE_FACADE_GENERATION_LIMITS.maxOrderedPromptChars};
  var GENERATION_MAX_ORDERED_TOTAL_CHARS = ${CARD_STAGE_FACADE_GENERATION_LIMITS.maxOrderedPromptTotalChars};
  var GENERATION_MAX_STOP = ${CARD_STAGE_FACADE_GENERATION_LIMITS.maxStopSequences};
  var GENERATION_OPTION_KEYS = ['prompt', 'messages', 'ordered_prompts', 'should_stream', 'temperature', 'top_p', 'max_tokens', 'stop'];
  var GENERATION_MESSAGE_KEYS = ['role', 'content'];
  var GENERATION_GRANT_KEYS = ['type', 'nonce', 'enabled', 'maxOutputChars', 'timeoutMs'];
  var GENERATION_OK_KEYS = ['type', 'nonce', 'id', 'status', 'text'];
  var GENERATION_FAILURE_KEYS = ['type', 'nonce', 'id', 'status', 'message'];
  var GENERATION_REJECTION_MAX_RECORDS = ${CARD_STAGE_FACADE_GENERATION_REJECTION_LIMITS.records};
  var GENERATION_REJECTION_MAX_KEYS = ${CARD_STAGE_FACADE_GENERATION_REJECTION_LIMITS.keys};
  var GENERATION_REJECTION_MAX_ELEMENTS = ${CARD_STAGE_FACADE_GENERATION_REJECTION_LIMITS.elements};
  var GENERATION_REJECTION_MAX_ELEMENT_KEYS = ${CARD_STAGE_FACADE_GENERATION_REJECTION_LIMITS.elementKeys};
  var GENERATION_REJECTION_NAME_RE = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/;
  var GENERATION_REJECTION_REASON_RE = /^(?:argumentCount|invalidArguments|notRecord|nonPlainRecord|unreadable|circular|tooManyKeys|symbolKey|forbiddenKey|unsupportedKeyName(?::[A-Za-z_$][A-Za-z0-9_$]{0,63})?|accessorProperty(?::[A-Za-z_$][A-Za-z0-9_$]{0,63})?|missingInput|conflictingInput|invalidValue:(?:prompt|messages|ordered_prompts|should_stream|temperature|top_p|max_tokens|stop|content)|invalidMessageFields|invalidMessageRole|inputTooLarge)$/;
  var GENERATION_REJECTION_EXCLUDED = ['token', 'secret', 'password', 'cookie', 'auth', 'header', 'key', 'url'];
  var generationGrant = null;
  var generationPending = new Map();
  var generationIssued = 0;
  var generationIdCounter = 0;
  var generationRejections = [];
  var generationOrderedPromptsCaptured = false;
  var generationReadReason = 'invalidArguments';
  var generationStats = {
    grantsReceived: 0, grantsRejected: 0, revocations: 0, requests: 0, succeeded: 0, rejected: 0,
    invalidArguments: 0, limitRejected: 0, hostErrors: 0, cancelled: 0, timedOut: 0, budgetExceeded: 0,
    invalidResponses: 0, ignoredResponses: 0
  };
  function TavernHelperGenerationError(code, status) {
    var messages = {
      ITA_GENERATION_INVALID_ARGUMENTS: 'ITA generation invalid arguments',
      ITA_GENERATION_LIMIT_EXCEEDED: 'ITA generation request limit exceeded',
      ITA_GENERATION_FAILED: 'ITA generation failed',
      ITA_GENERATION_BUDGET_EXCEEDED: 'ITA generation budget exceeded',
      ITA_GENERATION_CANCELLED: 'ITA generation cancelled',
      ITA_GENERATION_TIMEOUT: 'ITA generation timed out',
      ITA_GENERATION_INVALID_RESPONSE: 'ITA generation invalid response'
    };
    var error = new Error(messages[code] || 'ITA generation failed');
    try { Object.setPrototypeOf(error, TavernHelperGenerationError.prototype); } catch (ignored) {}
    error.name = 'TavernHelperGenerationError';
    error.code = code;
    error.status = status;
    return error;
  }
  TavernHelperGenerationError.prototype = Object.create(Error.prototype);
  TavernHelperGenerationError.prototype.constructor = TavernHelperGenerationError;
  function generationKeyNameIsSensitive(name) {
    var lower = name.toLowerCase();
    for (var i = 0; i < GENERATION_REJECTION_EXCLUDED.length; i += 1) {
      if (lower.indexOf(GENERATION_REJECTION_EXCLUDED[i]) >= 0) return true;
    }
    return false;
  }
  function generationDiagnosticName(name) {
    if (typeof name !== 'string' || !GENERATION_REJECTION_NAME_RE.test(name)) return null;
    return generationKeyNameIsSensitive(name) ? null : name;
  }
  function generationDiagnosticKind(value) {
    if (value === undefined) return 'undefined';
    var kind = typeof value;
    if (kind === 'string' || kind === 'number' || kind === 'boolean' || kind === 'function') return kind;
    if (kind !== 'object') return 'other';
    if (value === null) return 'object';
    try { return Array.isArray(value) ? 'array' : 'object'; } catch (ignored) { return 'other'; }
  }
  // Only own enumerable names and descriptors are inspected; getters and value contents are never read.
  function readGenerationRejectionShape(raw) {
    var shape = { keys: [], count: 0 };
    try {
      if (raw === null || (typeof raw !== 'object' && typeof raw !== 'function')) return shape;
      var names = Object.keys(raw);
      shape.count = Math.min(names.length, MAX_COUNTER);
      var limit = Math.min(names.length, GENERATION_REJECTION_MAX_KEYS);
      for (var i = 0; i < limit; i += 1) {
        var name = generationDiagnosticName(names[i]);
        if (name === null) continue;
        var kind = 'other';
        try {
          var descriptor = Object.getOwnPropertyDescriptor(raw, name);
          if (descriptor && descriptor.enumerable === true && 'value' in descriptor) kind = generationDiagnosticKind(descriptor.value);
        } catch (ignored) {}
        shape.keys.push({ name: name, kind: kind });
      }
    } catch (ignored) {}
    return shape;
  }
  function generationRejectionArrayLength(value) {
    try {
      var descriptor = Object.getOwnPropertyDescriptor(value, 'length');
      if (!descriptor || !('value' in descriptor)) return null;
      var length = descriptor.value;
      if (typeof length !== 'number' || length !== length || length < 0 || length > 4294967295 || Math.floor(length) !== length) return null;
      return length;
    } catch (ignored) { return null; }
  }
  function generationRejectionLengthBucket(length) {
    if (length <= 100) return '<=100';
    if (length <= 1000) return '<=1000';
    if (length <= 10000) return '<=10000';
    return '>10000';
  }
  function generationRejectionContentBucket(length) {
    if (length <= 100) return '<=100';
    if (length <= 1000) return '<=1000';
    if (length <= 10000) return '<=10000';
    if (length <= 16000) return '<=16000';
    if (length <= 32000) return '<=32000';
    if (length <= 36000) return '<=36000';
    if (length <= 40000) return '<=40000';
    if (length <= 48000) return '<=48000';
    if (length <= 56000) return '<=56000';
    if (length <= 64000) return '<=64000';
    return '>64000';
  }
  // Schema-only element inspection: primitives are never stringified, property values are never kept and accessors are never invoked.
  function generationRejectionElementShape(value) {
    if (typeof value === 'string') return { kind: 'string', lengthBucket: generationRejectionLengthBucket(value.length) };
    if (value === null || typeof value !== 'object') return { kind: 'other' };
    var isArray = false;
    try { isArray = Array.isArray(value); } catch (ignored) { return { kind: 'other' }; }
    if (isArray) {
      var arrayLength = generationRejectionArrayLength(value);
      return arrayLength === null ? { kind: 'other' } : { kind: 'array', lengthBucket: generationRejectionLengthBucket(arrayLength) };
    }
    var keys = [];
    try {
      var names = Object.keys(value);
      var limit = Math.min(names.length, GENERATION_REJECTION_MAX_ELEMENT_KEYS);
      for (var i = 0; i < limit; i += 1) {
        var name = generationDiagnosticName(names[i]);
        if (name === null) continue;
        var kind = 'other';
        try {
          var descriptor = Object.getOwnPropertyDescriptor(value, name);
          if (descriptor && descriptor.enumerable === true && 'value' in descriptor) kind = generationDiagnosticKind(descriptor.value);
          if (name === 'content' && descriptor && 'value' in descriptor && typeof descriptor.value === 'string') {
            keys.push({ name: name, kind: kind, lengthBucket: generationRejectionContentBucket(descriptor.value.length) });
            continue;
          }
        } catch (ignored) {}
        keys.push({ name: name, kind: kind });
      }
    } catch (ignored) {}
    return { kind: 'object', keys: keys };
  }
  // Only the first rejected own enumerable data property named ordered_prompts is summarized, never its text.
  function readGenerationOrderedPromptsShape(raw) {
    try {
      if (raw === null || (typeof raw !== 'object' && typeof raw !== 'function')) return null;
      var descriptor = Object.getOwnPropertyDescriptor(raw, 'ordered_prompts');
      if (!descriptor || descriptor.enumerable !== true || !('value' in descriptor)) return null;
      var list = descriptor.value;
      if (!Array.isArray(list)) return null;
      var arrayLength = generationRejectionArrayLength(list);
      if (arrayLength === null) return null;
      var elements = [];
      var limit = Math.min(arrayLength, GENERATION_REJECTION_MAX_ELEMENTS);
      for (var i = 0; i < limit; i += 1) {
        var child = null;
        try {
          var childDescriptor = Object.getOwnPropertyDescriptor(list, String(i));
          if (childDescriptor && 'value' in childDescriptor) child = childDescriptor.value;
          else { elements.push({ kind: 'other' }); continue; }
        } catch (ignored) { elements.push({ kind: 'other' }); continue; }
        elements.push(generationRejectionElementShape(child));
      }
      return { length: Math.min(arrayLength, MAX_COUNTER), elements: elements };
    } catch (ignored) { return null; }
  }
  function recordGenerationRejection(reason, raw) {
    try {
      if (generationRejections.length >= GENERATION_REJECTION_MAX_RECORDS) return;
      if (typeof reason !== 'string' || !GENERATION_REJECTION_REASON_RE.test(reason)) reason = 'invalidArguments';
      var shape = readGenerationRejectionShape(raw);
      var entry = { reason: reason, keys: shape.keys, count: shape.count };
      if (!generationOrderedPromptsCaptured) {
        var orderedPrompts = readGenerationOrderedPromptsShape(raw);
        if (orderedPrompts !== null) {
          generationOrderedPromptsCaptured = true;
          entry.length = orderedPrompts.length;
          entry.elements = orderedPrompts.elements;
        }
      }
      generationRejections.push(entry);
    } catch (ignored) {}
  }
  function generationHasCycle(raw) {
    var budget = 128;
    function visit(value, ancestors, depth) {
      if (budget <= 0 || depth > 12 || value === null || typeof value !== 'object') return false;
      for (var a = 0; a < ancestors.length; a += 1) { if (ancestors[a] === value) return true; }
      ancestors.push(value);
      try {
        var names = Object.getOwnPropertyNames(value);
        for (var i = 0; i < names.length && budget > 0; i += 1) {
          var descriptor = null;
          try { descriptor = Object.getOwnPropertyDescriptor(value, names[i]); } catch (ignored) { continue; }
          if (!descriptor || !('value' in descriptor)) continue;
          var child = descriptor.value;
          if (child === null || typeof child !== 'object') continue;
          budget -= 1;
          if (visit(child, ancestors, depth + 1)) return true;
        }
      } catch (ignored) {}
      ancestors.pop();
      return false;
    }
    try { return visit(raw, [], 0); } catch (ignored) { return false; }
  }
  // Failure-only classifier; diagnostics never decide validation or access property values.
  function generationRecordFailure(raw, allowed) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return 'notRecord';
    try {
      var proto = Object.getPrototypeOf(raw);
      if (proto !== Object.prototype && proto !== null) return 'nonPlainRecord';
    } catch (ignored) { return 'unreadable'; }
    var names;
    var enumerable;
    try {
      if (Object.getOwnPropertySymbols(raw).length !== 0) return 'symbolKey';
      names = Object.getOwnPropertyNames(raw);
      enumerable = Object.keys(raw);
    } catch (ignored) { return 'unreadable'; }
    if (enumerable.length > GENERATION_REJECTION_MAX_KEYS) return 'tooManyKeys';
    if (generationHasCycle(raw)) return 'circular';
    var unknownSafe = null;
    var unknownUnsafe = false;
    var unknownSensitive = false;
    var accessorName = null;
    var accessorSafe = false;
    for (var i = 0; i < names.length; i += 1) {
      var descriptor;
      try { descriptor = Object.getOwnPropertyDescriptor(raw, names[i]); } catch (ignored) { return 'unreadable'; }
      if (!descriptor) return 'unreadable';
      if (!('value' in descriptor)) {
        if (accessorName === null) { accessorName = names[i]; accessorSafe = generationDiagnosticName(names[i]) !== null; }
        continue;
      }
      if (allowed.indexOf(names[i]) >= 0) continue;
      var safeName = generationDiagnosticName(names[i]);
      if (safeName !== null) { if (unknownSafe === null) unknownSafe = safeName; }
      else if (generationKeyNameIsSensitive(names[i])) unknownSensitive = true;
      else unknownUnsafe = true;
    }
    if (accessorName !== null) return accessorSafe ? 'accessorProperty:' + accessorName : 'accessorProperty';
    if (unknownSafe !== null) return 'unsupportedKeyName:' + unknownSafe;
    if (unknownSensitive) return 'forbiddenKey';
    if (unknownUnsafe) return 'unsupportedKeyName';
    return null;
  }
  function generationDiagnostics() {
    var grant = generationGrant;
    return {
      granted: grant !== null,
      grantsReceived: generationStats.grantsReceived,
      grantsRejected: generationStats.grantsRejected,
      revocations: generationStats.revocations,
      requests: generationStats.requests,
      inFlight: generationPending.size,
      succeeded: generationStats.succeeded,
      rejected: generationStats.rejected,
      invalidArguments: generationStats.invalidArguments,
      limitRejected: generationStats.limitRejected,
      hostErrors: generationStats.hostErrors,
      cancelled: generationStats.cancelled,
      timedOut: generationStats.timedOut,
      budgetExceeded: generationStats.budgetExceeded,
      invalidResponses: generationStats.invalidResponses,
      ignoredResponses: generationStats.ignoredResponses,
      maxPending: GENERATION_MAX_PENDING,
      maxRequestsPerGrant: GENERATION_MAX_REQUESTS,
      maxOutputChars: grant === null ? null : grant.maxOutputChars,
      timeoutMs: grant === null ? null : grant.timeoutMs,
      requestBudgetRemaining: grant === null ? 0 : Math.max(0, GENERATION_MAX_REQUESTS - generationIssued),
      generateRawRejections: generationRejections.map(function (entry) {
        var output = { reason: entry.reason, keys: entry.keys.map(function (key) { return key.lengthBucket ? { name: key.name, kind: key.kind, lengthBucket: key.lengthBucket } : { name: key.name, kind: key.kind }; }), count: entry.count };
        if (entry.elements) {
          output.length = entry.length;
          output.elements = entry.elements.map(function (element) {
            if (element.kind === 'object') return { kind: 'object', keys: element.keys.map(function (key) { return key.lengthBucket ? { name: key.name, kind: key.kind, lengthBucket: key.lengthBucket } : { name: key.name, kind: key.kind }; }) };
            if (element.kind === 'array') return { kind: 'array', lengthBucket: element.lengthBucket };
            if (element.kind === 'string') return { kind: 'string', lengthBucket: element.lengthBucket };
            return { kind: 'other' };
          });
        }
        return output;
      })
    };
  }
  function isPlainGenerationRecord(value) {
    if (!isRecord(value)) return false;
    try {
      var proto = Object.getPrototypeOf(value);
      return proto === Object.prototype || proto === null;
    } catch (ignored) { return false; }
  }
  // Own data descriptors and symbols are inspected without invoking getters or proxy traps unguarded.
  function hasOnlyGenerationDataKeys(value, allowed) {
    if (!isPlainGenerationRecord(value)) return false;
    try {
      if (Object.getOwnPropertySymbols(value).length !== 0) return false;
      var names = Object.getOwnPropertyNames(value);
      for (var i = 0; i < names.length; i += 1) {
        if (allowed.indexOf(names[i]) < 0) return false;
        var descriptor = Object.getOwnPropertyDescriptor(value, names[i]);
        if (!descriptor || !('value' in descriptor)) return false;
      }
      return true;
    } catch (ignored) { return false; }
  }
  function readGenerationArray(value, maxLength) {
    if (!Array.isArray(value) || value.length > maxLength) return null;
    try {
      if (Object.getOwnPropertySymbols(value).length !== 0) return null;
      var names = Object.getOwnPropertyNames(value);
      if (names.length !== value.length + 1) return null;
      for (var i = 0; i < value.length; i += 1) {
        var descriptor = Object.getOwnPropertyDescriptor(value, String(i));
        if (!descriptor || !('value' in descriptor)) return null;
      }
    } catch (ignored) { return null; }
    return value;
  }
  function generationReadFailure(reason) {
    generationReadReason = typeof reason === 'string' && GENERATION_REJECTION_REASON_RE.test(reason) ? reason : 'invalidArguments';
    return null;
  }
  function isGenerationMessageRole(role) {
    return role === 'system' || role === 'user' || role === 'assistant';
  }
  // Copies only primitive values into fresh plain objects. Unknown keys (including API keys or base URLs),
  // accessors, wrong prototypes, symbols, holes and cyclic structures are rejected before any postMessage.
  // ordered_prompts is normalized into messages; should_stream is accepted as a boolean hint only.
  // generateRaw is unary here: should_stream is never forwarded and the Promise always resolves to the final string.
  function readGenerationOptions(raw) {
    generationReadReason = 'invalidArguments';
    if (!hasOnlyGenerationDataKeys(raw, GENERATION_OPTION_KEYS)) {
      var topFailure = generationRecordFailure(raw, GENERATION_OPTION_KEYS);
      return generationReadFailure(topFailure === null ? 'invalidArguments' : topFailure);
    }
    var payload = {};
    var totalBytes = 0;
    var hasPrompt = Object.prototype.hasOwnProperty.call(raw, 'prompt');
    var hasMessages = Object.prototype.hasOwnProperty.call(raw, 'messages');
    var hasOrderedPrompts = Object.prototype.hasOwnProperty.call(raw, 'ordered_prompts');
    if (!hasPrompt && !hasMessages && !hasOrderedPrompts) return generationReadFailure('missingInput');
    if ((hasPrompt ? 1 : 0) + (hasMessages ? 1 : 0) + (hasOrderedPrompts ? 1 : 0) > 1) return generationReadFailure('conflictingInput');
    if (Object.prototype.hasOwnProperty.call(raw, 'should_stream') && typeof raw.should_stream !== 'boolean') return generationReadFailure('invalidValue:should_stream');
    if (hasPrompt) {
      if (typeof raw.prompt !== 'string') return generationReadFailure('invalidValue:prompt');
      totalBytes += utf8ByteLength(raw.prompt);
      payload.prompt = raw.prompt;
    }
    if (hasMessages) {
      var rawMessages = readGenerationArray(raw.messages, GENERATION_MAX_MESSAGES);
      if (rawMessages === null || rawMessages.length === 0) return generationReadFailure('invalidValue:messages');
      var messages = [];
      for (var m = 0; m < rawMessages.length; m += 1) {
        var item = rawMessages[m];
        if (!hasOnlyGenerationDataKeys(item, GENERATION_MESSAGE_KEYS)) {
          var itemFailure = generationRecordFailure(item, GENERATION_MESSAGE_KEYS);
          return generationReadFailure(itemFailure === null ? 'invalidMessageFields' : itemFailure);
        }
        if (!Object.prototype.hasOwnProperty.call(item, 'role') || !Object.prototype.hasOwnProperty.call(item, 'content')) return generationReadFailure('invalidMessageFields');
        if (!isGenerationMessageRole(item.role)) return generationReadFailure('invalidMessageRole');
        if (typeof item.content !== 'string') return generationReadFailure('invalidValue:content');
        totalBytes += utf8ByteLength(item.content);
        messages.push({ role: item.role, content: item.content });
      }
      payload.messages = messages;
    }
    if (hasOrderedPrompts) {
      var orderedPrompts = readGenerationArray(raw.ordered_prompts, GENERATION_MAX_ORDERED_PROMPTS);
      if (orderedPrompts === null || orderedPrompts.length === 0) return generationReadFailure('invalidValue:ordered_prompts');
      var orderedMessages = [];
      var orderedChars = 0;
      for (var o = 0; o < orderedPrompts.length; o += 1) {
        var orderedItem = orderedPrompts[o];
        if (!hasOnlyGenerationDataKeys(orderedItem, GENERATION_MESSAGE_KEYS)) {
          var orderedFailure = generationRecordFailure(orderedItem, GENERATION_MESSAGE_KEYS);
          return generationReadFailure(orderedFailure === null ? 'invalidMessageFields' : orderedFailure);
        }
        var orderedKeys;
        try { orderedKeys = Object.keys(orderedItem); } catch (ignored) { return generationReadFailure('invalidMessageFields'); }
        if (orderedKeys.length !== GENERATION_MESSAGE_KEYS.length
          || !Object.prototype.hasOwnProperty.call(orderedItem, 'role')
          || !Object.prototype.hasOwnProperty.call(orderedItem, 'content')) return generationReadFailure('invalidMessageFields');
        if (!isGenerationMessageRole(orderedItem.role)) return generationReadFailure('invalidMessageRole');
        if (typeof orderedItem.content !== 'string') return generationReadFailure('invalidValue:content');
        if (orderedItem.content.length > GENERATION_MAX_ORDERED_PROMPT_CHARS) return generationReadFailure('invalidValue:content');
        orderedChars += orderedItem.content.length;
        if (orderedChars > GENERATION_MAX_ORDERED_TOTAL_CHARS) return generationReadFailure('inputTooLarge');
        totalBytes += utf8ByteLength(orderedItem.content);
        orderedMessages.push({ role: orderedItem.role, content: orderedItem.content });
      }
      payload.messages = orderedMessages;
    }
    if (Object.prototype.hasOwnProperty.call(raw, 'temperature')) {
      var temperature = raw.temperature;
      if (typeof temperature !== 'number' || !isFinite(temperature) || temperature < 0 || temperature > 2) return generationReadFailure('invalidValue:temperature');
      payload.temperature = temperature;
    }
    if (Object.prototype.hasOwnProperty.call(raw, 'top_p')) {
      var topP = raw.top_p;
      if (typeof topP !== 'number' || !isFinite(topP) || topP < 0 || topP > 1) return generationReadFailure('invalidValue:top_p');
      payload.top_p = topP;
    }
    if (Object.prototype.hasOwnProperty.call(raw, 'max_tokens')) {
      var maxTokens = raw.max_tokens;
      if (!isSafeInteger(maxTokens) || maxTokens < 1 || maxTokens > 100000) return generationReadFailure('invalidValue:max_tokens');
      payload.max_tokens = maxTokens;
    }
    if (Object.prototype.hasOwnProperty.call(raw, 'stop')) {
      var stop = raw.stop;
      if (typeof stop === 'string') {
        totalBytes += utf8ByteLength(stop);
        payload.stop = stop;
      } else {
        var rawStop = readGenerationArray(stop, GENERATION_MAX_STOP);
        if (rawStop === null) return generationReadFailure('invalidValue:stop');
        var stops = [];
        for (var s = 0; s < rawStop.length; s += 1) {
          if (typeof rawStop[s] !== 'string') return generationReadFailure('invalidValue:stop');
          totalBytes += utf8ByteLength(rawStop[s]);
          stops.push(rawStop[s]);
        }
        payload.stop = stops;
      }
    }
    if (totalBytes > GENERATION_MAX_INPUT_BYTES) return generationReadFailure('inputTooLarge');
    return { payload: payload };
  }
  function nextGenerationId() {
    var randomPart = '';
    try {
      var nativeCrypto = nativeWindow.crypto;
      if (nativeCrypto && typeof nativeCrypto.getRandomValues === 'function') {
        var bytes = new Uint8Array(12);
        nativeCrypto.getRandomValues(bytes);
        for (var i = 0; i < bytes.length; i += 1) randomPart += (bytes[i] < 16 ? '0' : '') + bytes[i].toString(16);
      }
    } catch (ignored) { randomPart = ''; }
    if (!randomPart) randomPart = Math.floor(Math.random() * 0xffffffff).toString(16) + Math.floor(Math.random() * 0xffffffff).toString(16);
    generationIdCounter += 1;
    return 'g' + generationIdCounter.toString(36) + '-' + randomPart;
  }
  function clearGenerationTimer(entry) {
    if (entry.timer === null) return;
    var timer = entry.timer;
    entry.timer = null;
    try { if (nativeTimers.clearTimeout) nativeTimers.clearTimeout(timer); } catch (ignored) {}
  }
  function takeGenerationEntry(id) {
    var entry = generationPending.get(id);
    if (!entry) return null;
    generationPending.delete(id);
    clearGenerationTimer(entry);
    return entry;
  }
  function failGenerationEntry(entry, counter, code, status) {
    generationStats[counter] += 1;
    generationStats.rejected += 1;
    recordHostApiCompletion('TavernHelper.generateRaw', 'rejected', 0);
    entry.reject(TavernHelperGenerationError(code, status));
  }
  function rejectInvalidGenerationResponse(entry) {
    if (!entry) { generationStats.ignoredResponses += 1; return; }
    generationStats.invalidResponses += 1;
    generationStats.rejected += 1;
    recordHostApiCompletion('TavernHelper.generateRaw', 'rejected', 0);
    entry.reject(TavernHelperGenerationError('ITA_GENERATION_INVALID_RESPONSE', 'error'));
  }
  function cancelGenerationPending() {
    var entries = [];
    generationPending.forEach(function (entry) { entries.push(entry); });
    generationPending.clear();
    for (var i = 0; i < entries.length; i += 1) {
      clearGenerationTimer(entries[i]);
      failGenerationEntry(entries[i], 'cancelled', 'ITA_GENERATION_CANCELLED', 'cancelled');
    }
  }
  function acceptGenerationGrant(data) {
    try {
      if (!isRecord(data) || data.type !== GENERATION_GRANT_TYPE) return false;
      if (data.nonce !== expectedNonce) return false;
      if (!hasOnlyGenerationDataKeys(data, GENERATION_GRANT_KEYS)) { generationStats.grantsRejected += 1; return true; }
      var enabled = data.enabled;
      if (typeof enabled !== 'boolean') { generationStats.grantsRejected += 1; return true; }
      if (!enabled) {
        if (generationGrant !== null) { generationGrant = null; cancelGenerationPending(); }
        generationIssued = 0;
        generationStats.revocations += 1;
        return true;
      }
      var maxOutputChars = GENERATION_DEFAULT_MAX_OUTPUT;
      if (Object.prototype.hasOwnProperty.call(data, 'maxOutputChars')) {
        maxOutputChars = data.maxOutputChars;
        if (!isSafeInteger(maxOutputChars) || maxOutputChars < 1 || maxOutputChars > GENERATION_MAX_OUTPUT) { generationStats.grantsRejected += 1; return true; }
      }
      var timeoutMs = GENERATION_DEFAULT_TIMEOUT;
      if (Object.prototype.hasOwnProperty.call(data, 'timeoutMs')) {
        timeoutMs = data.timeoutMs;
        if (!isSafeInteger(timeoutMs) || timeoutMs < GENERATION_MIN_TIMEOUT || timeoutMs > GENERATION_MAX_TIMEOUT) { generationStats.grantsRejected += 1; return true; }
      }
      if (generationGrant !== null) { generationGrant = null; cancelGenerationPending(); }
      generationGrant = { maxOutputChars: maxOutputChars, timeoutMs: timeoutMs };
      generationIssued = 0;
      generationStats.grantsReceived += 1;
      return true;
    } catch (ignored) { generationStats.grantsRejected += 1; return true; }
  }
  function acceptGenerationResponse(data) {
    if (!isRecord(data) || data.type !== GENERATION_RESPONSE_TYPE) return false;
    var id = null;
    try {
      if (data.nonce !== expectedNonce) { generationStats.ignoredResponses += 1; return true; }
      if (typeof data.id !== 'string' || data.id.length > 96) { generationStats.ignoredResponses += 1; return true; }
      id = data.id;
      if (!generationPending.has(id)) { generationStats.ignoredResponses += 1; return true; }
      var status = data.status;
      if (status === 'ok') {
        if (!hasOnlyGenerationDataKeys(data, GENERATION_OK_KEYS)) { rejectInvalidGenerationResponse(takeGenerationEntry(id)); return true; }
        var names = Object.getOwnPropertyNames(data);
        if (names.length !== GENERATION_OK_KEYS.length || !Object.prototype.hasOwnProperty.call(data, 'text')) { rejectInvalidGenerationResponse(takeGenerationEntry(id)); return true; }
        var text = data.text;
        var entry = takeGenerationEntry(id);
        if (entry === null) { generationStats.ignoredResponses += 1; return true; }
        if (typeof text !== 'string' || text.length > entry.maxOutputChars) { rejectInvalidGenerationResponse(entry); return true; }
        generationStats.succeeded += 1;
        recordHostApiCompletion('TavernHelper.generateRaw', 'succeeded', 0);
        entry.resolve(text);
        return true;
      }
      if (status === 'error' || status === 'cancelled' || status === 'timeout' || status === 'budget_exceeded') {
        if (!hasOnlyGenerationDataKeys(data, GENERATION_FAILURE_KEYS)) { rejectInvalidGenerationResponse(takeGenerationEntry(id)); return true; }
        var failureNames = Object.getOwnPropertyNames(data);
        if (failureNames.length > 5) { rejectInvalidGenerationResponse(takeGenerationEntry(id)); return true; }
        if (failureNames.length === 5) {
          if (!Object.prototype.hasOwnProperty.call(data, 'message') || typeof data.message !== 'string' || data.message.length > 512) { rejectInvalidGenerationResponse(takeGenerationEntry(id)); return true; }
        }
        var failed = takeGenerationEntry(id);
        if (failed === null) { generationStats.ignoredResponses += 1; return true; }
        if (status === 'error') failGenerationEntry(failed, 'hostErrors', 'ITA_GENERATION_FAILED', 'error');
        else if (status === 'cancelled') failGenerationEntry(failed, 'cancelled', 'ITA_GENERATION_CANCELLED', 'cancelled');
        else if (status === 'timeout') failGenerationEntry(failed, 'timedOut', 'ITA_GENERATION_TIMEOUT', 'timeout');
        else failGenerationEntry(failed, 'budgetExceeded', 'ITA_GENERATION_BUDGET_EXCEEDED', 'budget_exceeded');
        return true;
      }
      rejectInvalidGenerationResponse(takeGenerationEntry(id));
      return true;
    } catch (ignored) {
      // A malformed pending entry is settled as invalid; unknown ids and mismatched nonces stay ignored.
      if (id !== null && generationPending.has(id)) rejectInvalidGenerationResponse(takeGenerationEntry(id));
      return true;
    }
  }
  function createGenerationRawApi() {
    return function () {
      var args = arguments;
      var apiName = 'TavernHelper.generateRaw';
      function rejectLocal(code, status, counter) {
        generationStats[counter] += 1;
        recordHostApiCall(apiName, 'rejected', args);
        return NativePromise.reject(TavernHelperGenerationError(code, status));
      }
      function rejectInvalidArguments(reason, raw) {
        recordGenerationRejection(reason, raw);
        return rejectLocal('ITA_GENERATION_INVALID_ARGUMENTS', 'error', 'invalidArguments');
      }
      if (generationGrant === null) return createUnavailableApi(apiName).apply(null, args);
      if (args.length !== 1) return rejectInvalidArguments('argumentCount', args.length > 0 ? args[0] : undefined);
      var rawArgument = args[0];
      var checked = readGenerationOptions(rawArgument);
      if (checked === null) return rejectInvalidArguments(generationReadReason, rawArgument);
      if (generationPending.size >= GENERATION_MAX_PENDING || generationIssued >= GENERATION_MAX_REQUESTS) {
        return rejectLocal('ITA_GENERATION_LIMIT_EXCEEDED', 'error', 'limitRejected');
      }
      if (!nativePost || !nativeTimers.setTimeout || !nativeTimers.clearTimeout) return rejectLocal('ITA_GENERATION_FAILED', 'error', 'hostErrors');
      var grant = generationGrant;
      var id = nextGenerationId();
      return new NativePromise(function (resolve, reject) {
        var entry = { resolve: resolve, reject: reject, timer: null, maxOutputChars: grant.maxOutputChars };
        generationPending.set(id, entry);
        generationIssued += 1;
        generationStats.requests += 1;
        recordHostApiCall(apiName, 'pending', args);
        entry.timer = nativeTimers.setTimeout(function () {
          var current = takeGenerationEntry(id);
          if (current !== entry) return;
          failGenerationEntry(current, 'timedOut', 'ITA_GENERATION_TIMEOUT', 'timeout');
        }, grant.timeoutMs);
        try {
          nativePost({ type: GENERATION_REQUEST_TYPE, nonce: expectedNonce, id: id, payload: checked.payload }, '*');
        } catch (error) {
          var current = takeGenerationEntry(id);
          if (current === entry) failGenerationEntry(current, 'hostErrors', 'ITA_GENERATION_FAILED', 'error');
        }
      });
    };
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
    var known = ['generate', 'generateRaw', 'triggerSlash', 'getLorebooks', 'getCharLorebooks', 'getCurrentCharPrimaryLorebook', 'getLorebookEntries', 'getLastMessageId', 'getChatMessages', 'getVariables', 'replaceVariables', 'updateVariablesWith', 'insertOrAssignVariables', 'deleteVariable', 'getWorldbookNames', 'getCharWorldbookNames', 'getCharName', 'getCharAvatarPath', 'getCurrentChatId', 'isGenerating', 'stopAllGeneration'];
    for (var i = 0; i < known.length; i += 1) target[known[i]] = createUnavailableApi('TavernHelper.' + known[i]);
    // Only TavernHelper.generateRaw gains a grant-gated transport; bare generateRaw and SillyTavern raw helpers stay unavailable.
    var generationRawUnavailable = target.generateRaw;
    var generationRawRpc = createGenerationRawApi();
    target.generateRaw = function () {
      if (generationGrant !== null) return generationRawRpc.apply(null, arguments);
      return generationRawUnavailable.apply(null, arguments);
    };
    target.getLastMessageId = createReadApi('TavernHelper.getLastMessageId', false);
    target.getChatMessages = createReadApi('TavernHelper.getChatMessages', true);
    target.getLorebooks = createLorebookNamesApi('TavernHelper.getLorebooks');
    target.getCharLorebooks = createCharLorebooksApi('TavernHelper.getCharLorebooks');
    target.getCurrentCharPrimaryLorebook = createPrimaryLorebookApi('TavernHelper.getCurrentCharPrimaryLorebook');
    target.getLorebookEntries = createLorebookEntriesApi('TavernHelper.getLorebookEntries');
    var cache = new Map();
    return new Proxy(target, {
      get: function (ignored, property) {
        if (typeof property !== 'string') return Reflect.get(target, property);
        var result;
        if (Reflect.has(target, property)) result = Reflect.get(target, property);
        else {
          var inherited = Reflect.get(target, property);
          if (inherited !== undefined) result = inherited;
          else if (property === 'then' || property === 'toJSON') result = undefined;
          else {
            var cached = cache.get(property);
            if (cached) result = cached;
            else {
              var apiName = API_IDENTIFIER_RE.test(property) ? 'TavernHelper.' + property : null;
              var stub = createUnavailableApi(apiName);
              if (apiName && cache.size < MAX_HOST_API_NAMES) cache.set(property, stub);
              result = stub;
            }
          }
        }
        recordPropertyRead('TavernHelper', property, result);
        return result;
      }
    });
  }
  // Upstream popup.js exposes these values through getContext(); SillyTavern.* mirrors the context here.
  var POPUP_TYPE = Object.freeze({ TEXT: 1, CONFIRM: 2, INPUT: 3, DISPLAY: 4, CROP: 5 });
  var POPUP_RESULT = Object.freeze({
    AFFIRMATIVE: 1, NEGATIVE: 0, CANCELLED: null,
    CUSTOM1: 1001, CUSTOM2: 1002, CUSTOM3: 1003, CUSTOM4: 1004, CUSTOM5: 1005,
    CUSTOM6: 1006, CUSTOM7: 1007, CUSTOM8: 1008, CUSTOM9: 1009
  });
  // Upstream this_chid is the selected character's string index, or undefined when none is selected.
  var currentCharacterId = snapshotCharacterName ? '0' : undefined;
  var popupStyleNode = null;
  // Static, script-free HTML display for DISPLAY payloads: independent allowlist sanitizer rendered into
  // frame-local light DOM under .popup-content with ID-scoped CSS, so authorized frame scripts can delegate.
  // Text/CONFIRM/INPUT keep the literal text path.
  var popupHtmlRuntime = ${CARD_STAGE_POPUP_HTML_RUNTIME_SOURCE};
  function popupHtmlDiagnostics() {
    try { return popupHtmlRuntime.diagnostics(); }
    catch (ignored) { return { attempts: 0, htmlRendered: 0, textFallbacks: 0, renderErrors: 1, mode: 'none', last: null }; }
  }
  var POPUP_STYLE_TEXT = [
    '.popup{box-sizing:border-box;width:min(440px,calc(100vw - 32px));max-height:calc(100vh - 32px);margin:auto;padding:0;border:1px solid #4b5568;border-radius:10px;background:#1c2230;color:#eef2f8;font:14px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif;box-shadow:0 18px 48px rgba(0,0,0,.55);overflow:hidden;}',
    '.popup::backdrop{background:rgba(4,8,16,.62);}',
    '.popup-body{display:flex;flex-direction:column;gap:12px;padding:16px;max-height:calc(100vh - 34px);overflow:auto;}',
    '.popup-content{white-space:pre-wrap;overflow-wrap:anywhere;max-height:42vh;overflow:auto;}',
    '.popup.popup-html{width:min(92vw,880px);max-height:85vh;}',
    '.popup.popup-html .popup-body{max-height:calc(85vh - 2px);overflow:hidden;min-height:0;}',
    '.popup.popup-html .popup-content{white-space:normal;overflow-wrap:normal;box-sizing:border-box;width:100%;min-width:0;min-height:0;max-height:calc(85vh - 34px);overflow:auto;overscroll-behavior:contain;}',
    '.popup-input{box-sizing:border-box;display:block;width:100%;min-height:64px;resize:vertical;border:1px solid #566178;border-radius:6px;background:#111722;color:inherit;padding:8px 10px;font:inherit;}',
    '.popup-controls{display:flex;justify-content:flex-end;gap:8px;flex-wrap:wrap;}',
    '.popup-button-ok,.popup-button-cancel,.popup-button-close{appearance:none;border:1px solid #5d6b84;border-radius:6px;background:#2a3446;color:inherit;padding:7px 14px;font:inherit;cursor:pointer;}',
    '.popup-button-ok,.popup-button-close{background:#3b6fd8;border-color:#5285eb;}',
    '.popup-button-ok.menu_button_default,.popup-button-cancel.menu_button_default{outline:2px solid #b8d1ff;outline-offset:1px;}',
    '.popup-button-close{position:absolute;top:6px;right:8px;padding:2px 8px;line-height:1.2;}',
    '.popup-button-ok:hover,.popup-button-cancel:hover,.popup-button-close:hover{filter:brightness(1.14);}',
    '.popup-button-ok:focus-visible,.popup-button-cancel:focus-visible,.popup-button-close:focus-visible,.popup-input:focus-visible{outline:2px solid #b8d1ff;outline-offset:2px;}'
  ].join('');
  // Styles live in the frame document only; no parent document or host stylesheet is touched.
  function ensureFacadePopupStyle(doc) {
    if (popupStyleNode !== null && popupStyleNode.isConnected === true) return;
    var style = doc.createElement('style');
    style.setAttribute('data-stage-facade-popup-style', 'frame-local');
    style.textContent = POPUP_STYLE_TEXT;
    (doc.head || doc.documentElement).appendChild(style);
    popupStyleNode = style;
  }
  // String, Element and jQuery content is projected to plain text; markup is never interpolated.
  function popupText(content) {
    if (typeof content === 'string') return content;
    if (content === null || content === undefined) return '';
    if (typeof content === 'object') {
      try {
        if (typeof content.text === 'function') {
          var text = content.text();
          if (typeof text === 'string') return text;
        }
      } catch (ignored) {}
      try {
        if (typeof content.textContent === 'string') return content.textContent;
      } catch (ignored) {}
    }
    return '';
  }
  // Frame-local, non-blocking modal with upstream completion values. No network, host state or host DOM is involved.
  function callGenericPopup(content, type, inputValue, popupOptions) {
    var apiName = 'SillyTavern.callGenericPopup';
    recordHostApiCall(apiName, 'pending', arguments);
    var popupDialog = null;
    try {
      if (type !== POPUP_TYPE.TEXT && type !== POPUP_TYPE.CONFIRM && type !== POPUP_TYPE.INPUT && type !== POPUP_TYPE.DISPLAY) {
        recordHostApiCompletion(apiName, 'rejected', 0);
        return NativePromise.reject(type === POPUP_TYPE.CROP ? new Error('ITA popup type is unsupported: CROP') : new TypeError('ITA popup type is invalid'));
      }
      if (popupOptions !== undefined && popupOptions !== null && typeof popupOptions !== 'object' && typeof popupOptions !== 'function') {
        throw new TypeError('ITA popup options are invalid');
      }
      var options = popupOptions === undefined || popupOptions === null ? {} : popupOptions;
      var doc = nativeWindow.document;
      ensureFacadePopupStyle(doc);
      var dialog = doc.createElement('dialog');
      popupDialog = dialog;
      dialog.className = 'popup';
      dialog.setAttribute('role', 'dialog');
      dialog.setAttribute('aria-modal', 'true');
      dialog.setAttribute('aria-label', 'SillyTavern popup');
      dialog.setAttribute('data-stage-facade-popup', type === POPUP_TYPE.TEXT ? 'text' : type === POPUP_TYPE.CONFIRM ? 'confirm' : type === POPUP_TYPE.INPUT ? 'input' : 'display');
      dialog.setAttribute('data-popup-type', String(type));
      var body = doc.createElement('div');
      body.className = 'popup-body';
      var contentNode = doc.createElement('div');
      contentNode.className = 'popup-content';
      var htmlRender = null;
      if (type === POPUP_TYPE.DISPLAY) {
        if (typeof content === 'string') htmlRender = popupHtmlRuntime.renderDisplay(contentNode, content, doc);
        if (htmlRender === null || typeof htmlRender !== 'object') htmlRender = { rendered: false, mode: 'text' };
        dialog.setAttribute('data-stage-popup-render', htmlRender.rendered === true ? 'light-dom' : 'text');
        dialog.setAttribute('data-stage-popup-html-rendered', htmlRender.rendered === true ? 'true' : 'false');
        if (htmlRender.rendered === true) {
          dialog.classList.add('popup-html');
          var renderCounts = htmlRender.counts || {};
          dialog.setAttribute('data-stage-popup-elements', String(renderCounts.elements || 0));
          dialog.setAttribute('data-stage-popup-styles', String(renderCounts.styles || 0));
          dialog.setAttribute('data-stage-popup-style-tags', String(renderCounts.styleTags || 0));
          dialog.setAttribute('data-stage-popup-removed', String(renderCounts.removedElements || 0));
          dialog.setAttribute('data-stage-popup-attrs-removed', String(renderCounts.removedAttributes || 0));
          dialog.setAttribute('data-stage-popup-css-rules', String(renderCounts.cssRules || 0));
          dialog.setAttribute('data-stage-popup-text-chars', String(renderCounts.textChars || 0));
          dialog.setAttribute('data-stage-popup-truncated', renderCounts.truncated === true ? 'true' : 'false');
        }
      }
      if (htmlRender === null || htmlRender.rendered !== true) contentNode.textContent = popupText(content);
      if (type !== POPUP_TYPE.INPUT && typeof options.tooltip === 'string') contentNode.title = options.tooltip;
      body.appendChild(contentNode);

      var mainInput = null;
      if (type === POPUP_TYPE.INPUT) {
        mainInput = doc.createElement('textarea');
        mainInput.className = 'popup-input text_pole result-control';
        mainInput.setAttribute('data-result', '1');
        mainInput.value = typeof inputValue === 'string' ? inputValue : inputValue === null || inputValue === undefined ? '' : String(inputValue);
        var rows = typeof options.rows === 'number' && isFinite(options.rows) ? Math.floor(options.rows) : 1;
        if (rows < 1) rows = 1;
        if (rows > 32) rows = 32;
        mainInput.rows = rows;
        if (typeof options.placeholder === 'string') mainInput.placeholder = options.placeholder;
        if (typeof options.tooltip === 'string') mainInput.title = options.tooltip;
        mainInput.setAttribute('aria-label', typeof options.placeholder === 'string' && options.placeholder.length > 0 ? options.placeholder : 'Popup input');
        body.appendChild(mainInput);
      }

      var defaultResult = options.defaultResult === undefined ? POPUP_RESULT.AFFIRMATIVE : options.defaultResult;
      var okButton = null;
      var cancelButton = null;
      var closeButton = null;
      var controls = null;
      if (type === POPUP_TYPE.DISPLAY) {
        closeButton = doc.createElement('button');
        closeButton.type = 'button';
        closeButton.className = 'popup-button-close right_menu_button';
        closeButton.setAttribute('data-result', '0');
        closeButton.setAttribute('aria-label', 'Close popup');
        closeButton.title = 'Close popup';
        closeButton.textContent = '×';
      } else {
        controls = doc.createElement('div');
        controls.className = 'popup-controls';
        var okLabel = type === POPUP_TYPE.CONFIRM ? 'Yes' : type === POPUP_TYPE.INPUT ? 'Save' : 'OK';
        if (typeof options.okButton === 'string' && (options.okButton.length > 0 || type === POPUP_TYPE.TEXT)) okLabel = options.okButton;
        var cancelLabel = type === POPUP_TYPE.CONFIRM ? 'No' : 'Cancel';
        if (typeof options.cancelButton === 'string' && options.cancelButton.length > 0) cancelLabel = options.cancelButton;
        if (options.okButton !== false) {
          okButton = doc.createElement('button');
          okButton.type = 'button';
          okButton.className = 'popup-button-ok menu_button result-control';
          okButton.setAttribute('data-result', '1');
          okButton.textContent = okLabel;
          if (defaultResult === POPUP_RESULT.AFFIRMATIVE) okButton.classList.add('menu_button_default');
          controls.appendChild(okButton);
        }
        var showCancel = type === POPUP_TYPE.TEXT
          ? options.cancelButton === true || (typeof options.cancelButton === 'string' && options.cancelButton.length > 0)
          : options.cancelButton !== false;
        if (showCancel) {
          cancelButton = doc.createElement('button');
          cancelButton.type = 'button';
          cancelButton.className = 'popup-button-cancel menu_button result-control';
          cancelButton.setAttribute('data-result', '0');
          cancelButton.textContent = cancelLabel;
          if (defaultResult === POPUP_RESULT.NEGATIVE) cancelButton.classList.add('menu_button_default');
          controls.appendChild(cancelButton);
        }
        if (controls.childNodes.length > 0) body.appendChild(controls);
      }
      dialog.appendChild(body);
      if (closeButton !== null) dialog.appendChild(closeButton);

      var settled = false;
      var resolvePopup = null;
      var promise = new NativePromise(function (resolve) { resolvePopup = resolve; });
      function complete(result) {
        if (settled) return;
        settled = true;
        var value = result;
        if (type === POPUP_TYPE.INPUT) {
          if (typeof result === 'number' && result >= POPUP_RESULT.AFFIRMATIVE) value = mainInput !== null ? mainInput.value : '';
          else if (result === POPUP_RESULT.NEGATIVE) value = false;
          else value = null;
        }
        try { if (dialog.open === true && typeof dialog.close === 'function') dialog.close(); } catch (ignored) {}
        if (dialog.parentNode) dialog.parentNode.removeChild(dialog);
        recordHostApiCompletion(apiName, 'succeeded', 0);
        resolvePopup(value);
      }
      if (okButton !== null) okButton.addEventListener('click', function () { complete(POPUP_RESULT.AFFIRMATIVE); });
      if (cancelButton !== null) cancelButton.addEventListener('click', function () { complete(POPUP_RESULT.NEGATIVE); });
      if (closeButton !== null) closeButton.addEventListener('click', function () { complete(POPUP_RESULT.NEGATIVE); });
      dialog.addEventListener('cancel', function (event) { event.preventDefault(); complete(POPUP_RESULT.CANCELLED); });
      if (mainInput !== null) {
        dialog.addEventListener('keydown', function (event) {
          if (event.key === 'Enter' && (event.ctrlKey || (!event.shiftKey && mainInput.rows <= 1))) {
            event.preventDefault();
            complete(POPUP_RESULT.AFFIRMATIVE);
          }
        });
      }
      doc.body.appendChild(dialog);
      if (typeof dialog.showModal === 'function') dialog.showModal();
      else dialog.setAttribute('open', '');
      var focusTarget = mainInput !== null ? mainInput : defaultResult === POPUP_RESULT.AFFIRMATIVE && okButton !== null ? okButton : defaultResult === POPUP_RESULT.NEGATIVE && cancelButton !== null ? cancelButton : closeButton;
      if (focusTarget !== null && typeof focusTarget.focus === 'function') {
        try { focusTarget.focus({ preventScroll: true }); } catch (ignored) { try { focusTarget.focus(); } catch (ignoredAgain) {} }
      }
      return promise;
    } catch (error) {
      if (popupDialog !== null && popupDialog.parentNode) popupDialog.parentNode.removeChild(popupDialog);
      recordHostApiCompletion(apiName, 'threw', 0);
      return NativePromise.reject(error);
    }
  }
  function createHostSillyTavern(bus, constants, saveSettings, saveSettingsDebounced) {
    var target = { eventSource: bus, eventTypes: constants, event_types: constants, POPUP_TYPE: POPUP_TYPE, POPUP_RESULT: POPUP_RESULT, callGenericPopup: callGenericPopup };
    target.extensionSettings = hostExtensionSettings;
    target.chatMetadata = hostChatMetadata;
    // Fresh ordinary projections: script edits can never reach the frame's frozen read model or the host.
    Object.defineProperties(target, {
      chat: { enumerable: true, configurable: true, get: function () { return projectChat(); } },
      chatId: { enumerable: true, configurable: true, get: function () { return snapshotChatId; } },
      characters: { enumerable: true, configurable: true, get: function () { return [projectCharacter()]; } },
      groups: { enumerable: true, configurable: true, get: function () { return []; } },
      this_chid: { enumerable: true, configurable: true, get: function () { return currentCharacterId; } }
    });
    target.getCurrentChatId = function () { return snapshotChatId; };
    target.getContext = function () {
      return {
        chat: projectChat(), chatId: snapshotChatId, characters: [projectCharacter()], groups: [],
        extensionSettings: hostExtensionSettings, chatMetadata: hostChatMetadata,
        eventSource: bus, eventTypes: constants, event_types: constants,
        getCurrentChatId: target.getCurrentChatId, saveSettings: saveSettings, saveSettingsDebounced: saveSettingsDebounced,
        callGenericPopup: callGenericPopup, POPUP_TYPE: POPUP_TYPE, POPUP_RESULT: POPUP_RESULT, characterId: currentCharacterId
      };
    };
    var known = ['getRequestHeaders', 'deleteLastMessage', 'stopGeneration', 'stopGenerationById', 'stopAllGeneration', 'generate', 'generateRaw', 'triggerSlash', 'getLastMessageId', 'getChatMessages', 'getLorebookEntries'];
    for (var i = 0; i < known.length; i += 1) target[known[i]] = createUnavailableApi('SillyTavern.' + known[i]);
    target.getLastMessageId = createReadApi('SillyTavern.getLastMessageId', false);
    target.getChatMessages = createReadApi('SillyTavern.getChatMessages', true);
    return new Proxy(target, {
      get: function (ignored, property) {
        if (typeof property !== 'string') return Reflect.get(target, property);
        // Unknown SillyTavern members are absent (undefined), never fabricated callables.
        var result = Reflect.get(target, property);
        recordPropertyRead('SillyTavern', property, result);
        return result;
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
    provisions.saveSettings = frameSaveSettings;
    provisions.saveSettingsDebounced = frameSaveSettingsDebounced;
    provisions.toastr = createHostToastr();
    provisions.TavernHelper = createHostTavernHelper(bus, constants);
    provisions.SillyTavern = createHostSillyTavern(bus, constants, frameSaveSettings, frameSaveSettingsDebounced);
    provisions.TavernHelperUnavailableError = TavernHelperUnavailableError;
    var bare = ['generate', 'generateRaw', 'triggerSlash', 'getLorebooks', 'getCharLorebooks', 'getCurrentCharPrimaryLorebook', 'getLorebookEntries', 'getLastMessageId', 'getChatMessages', 'getVariables', 'replaceVariables', 'updateVariablesWith', 'insertOrAssignVariables', 'deleteVariable', 'getWorldbookNames', 'getCharWorldbookNames', 'getCharName', 'getCharAvatarPath', 'getCurrentChatId', 'isGenerating', 'stopAllGeneration', 'stopGeneration'];
    for (var i = 0; i < bare.length; i += 1) {
      if (bare[i] === 'getLastMessageId') provisions[bare[i]] = createReadApi('getLastMessageId', false);
      else if (bare[i] === 'getChatMessages') provisions[bare[i]] = createReadApi('getChatMessages', true);
      else if (bare[i] === 'getLorebooks') provisions[bare[i]] = createLorebookNamesApi('getLorebooks');
      else if (bare[i] === 'getCharLorebooks') provisions[bare[i]] = createCharLorebooksApi('getCharLorebooks');
      else if (bare[i] === 'getCurrentCharPrimaryLorebook') provisions[bare[i]] = createPrimaryLorebookApi('getCurrentCharPrimaryLorebook');
      else if (bare[i] === 'getLorebookEntries') provisions[bare[i]] = createLorebookEntriesApi('getLorebookEntries');
      else provisions[bare[i]] = createUnavailableApi(bare[i]);
    }
    return provisions;
  }
  function hostFacadeDiagnostics() {
    var calls = [];
    hostApiRecords.forEach(function (record) {
      calls.push({
        name: record.name, count: record.count, rejected: record.rejected, threw: record.threw,
        succeeded: record.succeeded, returnedMessageCount: record.returnedMessageCount,
        signatures: record.signatures.map(function (signature) { return { argCount: signature.argCount, types: signature.types.slice(), count: signature.count }; }),
        omittedSignatures: record.omittedSignatures,
        ranges: record.ranges.map(function (range) { return { label: range.label, count: range.count }; }),
        omittedRanges: record.omittedRanges
      });
    });
    var names = [];
    hostEventRecords.forEach(function (record) {
      names.push({ name: record.name, on: record.on, once: record.once, emit: record.emit, removed: record.removed, active: record.active });
    });
    var unknownConstants = [];
    hostUnknownEventConstants.forEach(function (entry) { unknownConstants.push({ name: entry.name, count: entry.count }); });
    return {
      generation: generationDiagnostics(),
      frameState: {
        persisted: false,
        saveSettingsCalls: frameStateTotals.saveSettingsCalls,
        saveSettingsDebouncedCalls: frameStateTotals.saveSettingsDebouncedCalls,
        saveSettingsDebouncedFired: frameStateTotals.saveSettingsDebouncedFired,
        saveSettingsDebouncedCoalesced: frameStateTotals.saveSettingsDebouncedCoalesced,
        saveSettingsDebouncedPending: saveSettingsDebounceTimer !== null,
        saveSettingsDebounceDelayMs: FRAME_SETTINGS_DEBOUNCE_MS,
        extensionSettingKeys: Object.keys(hostExtensionSettings).length,
        toastr: { total: frameStateTotals.toastrTotal, info: frameStateTotals.toastrInfo, success: frameStateTotals.toastrSuccess, warning: frameStateTotals.toastrWarning, error: frameStateTotals.toastrError, show: frameStateTotals.toastrShow }
      },
      apiCalls: { total: hostApiTotals.total, rejected: hostApiTotals.rejected, threw: hostApiTotals.threw, succeeded: hostApiTotals.succeeded, returnedMessageCount: hostApiTotals.returnedMessageCount, calls: calls, droppedNames: hostApiTotals.droppedNames, droppedCalls: hostApiTotals.droppedCalls },
      events: { registrations: hostEventTotals.registrations, emits: hostEventTotals.emits, removals: hostEventTotals.removals, activeListeners: hostEventTotals.activeListeners, names: names, droppedNames: hostEventTotals.droppedNames, droppedCalls: hostEventTotals.droppedCalls, unknownConstants: unknownConstants, droppedUnknownConstants: hostEventTotals.droppedUnknownConstants }
    };
  }
  var HOST_FACADE_GLOBAL_NAMES = ['TavernHelper', 'SillyTavern', 'TavernHelperUnavailableError', 'eventSource', 'eventOn', 'eventOnce', 'eventEmit', 'eventRemoveListener', 'eventTypes', 'event_types', 'tavern_events', 'generate', 'generateRaw', 'triggerSlash', 'getLorebooks', 'getCharLorebooks', 'getCurrentCharPrimaryLorebook', 'getLorebookEntries', 'getLastMessageId', 'getChatMessages', 'getVariables', 'replaceVariables', 'updateVariablesWith', 'insertOrAssignVariables', 'deleteVariable', 'getWorldbookNames', 'getCharWorldbookNames', 'getCharName', 'getCharAvatarPath', 'getCurrentChatId', 'isGenerating', 'stopAllGeneration', 'stopGeneration'];
  var hostProvisions = createHostFacadeProvisions();
  for (var hostProvisionIndex = 0; hostProvisionIndex < HOST_FACADE_GLOBAL_NAMES.length; hostProvisionIndex += 1) {
    if (typeof hostProvisions[HOST_FACADE_GLOBAL_NAMES[hostProvisionIndex]] === 'undefined') throw new Error('Card Stage facade provision missing: ' + HOST_FACADE_GLOBAL_NAMES[hostProvisionIndex]);
  }

  var facadeWindow = null;
  var facadeDocument = createFacadeDocument(document, function () { return facadeWindow; });
  facadeWindow = createFacadeWindow(nativeWindow, facadeDocument, memoryStorage, memorySessionStorage, blockedIDB, hostProvisions);
  var jqueryRuntime = null;
  var jqueryLoadedVersion = null;
  var vendorJqueryContextPatched = false;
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

  // Delegated jQuery handlers match their selector through jQuery.find(selector, documentProxy, ...).
  // Sizzle's seeded matching rejects the Proxy document even though querySelector works, so only that
  // context boundary is mapped to the native frame document; vendor identity and source stay untouched.
  function patchVendorJqueryDocumentContext(realJquery) {
    if (vendorJqueryContextPatched) return true;
    if (typeof realJquery.find !== 'function') return false;
    var originalFind = realJquery.find;
    var originalContains = realJquery.contains;
    var facadeContext = facadeDocument;
    var nativeDocument = nativeWindow.document;
    realJquery.find = new Proxy(originalFind, {
      apply: function (target, thisArg, args) {
        if (args.length >= 2 && args[1] === facadeContext) args[1] = nativeDocument;
        return Reflect.apply(target, thisArg, args);
      }
    });
    if (typeof originalContains === 'function') {
      realJquery.contains = function (container, contained) {
        if (container === facadeContext) container = nativeDocument;
        if (contained === facadeContext) contained = nativeDocument;
        return originalContains.call(this, container, contained);
      };
    }
    vendorJqueryContextPatched = true;
    return true;
  }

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
    if (failure === null && typeof candidate === 'function' && candidate.fn && candidate.fn.jquery === JQUERY_VERSION
      && patchVendorJqueryDocumentContext(candidate)) {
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
  var telemetrySequence = 0;
  var telemetryRequestsServed = 0;
  var telemetryFinalDelivered = false;
  var timersInstrumented = false;
  var TIMER_BUCKET_KEYS = ['zero', 'le16', 'le100', 'le500', 'le2000', 'gt2000'];
  function emptyDelayBuckets() { return { zero: 0, le16: 0, le100: 0, le500: 0, le2000: 0, gt2000: 0 }; }
  function timerDelayBucket(delay) {
    if (delay === 0) return 'zero';
    if (delay <= 16) return 'le16';
    if (delay <= 100) return 'le100';
    if (delay <= 500) return 'le500';
    if (delay <= 2000) return 'le2000';
    return 'gt2000';
  }
  function copyDelayBuckets(source) {
    var copy = emptyDelayBuckets();
    for (var i = 0; i < TIMER_BUCKET_KEYS.length; i += 1) copy[TIMER_BUCKET_KEYS[i]] = source[TIMER_BUCKET_KEYS[i]];
    return copy;
  }
  function removeTrackedTimer(id) {
    var tracked = trackedTimers.get(id);
    if (!tracked) return false;
    trackedTimers.delete(id);
    if (tracked.repeat) { if (timerStats.pendingIntervals > 0) timerStats.pendingIntervals -= 1; }
    else if (timerStats.pendingTimeouts > 0) timerStats.pendingTimeouts -= 1;
    if (tracked.bucket && timerStats.pendingDelayBuckets[tracked.bucket] > 0) timerStats.pendingDelayBuckets[tracked.bucket] -= 1;
    return true;
  }
  var timerStats = { scheduled: 0, fired: 0, cleared: 0, pendingTimeouts: 0, pendingIntervals: 0, intervalsScheduled: 0, intervalTicks: 0, maxDelayMs: 0, delaysAtLeast1s: 0, delaysAtLeast5s: 0, trackingCapped: false, delayBuckets: emptyDelayBuckets(), pendingDelayBuckets: emptyDelayBuckets(), lastScheduledDelaysMs: [] };
  var trackedTimers = new Map();
  var STRUCTURE_SELECTORS = ${JSON.stringify(CARD_STAGE_FACADE_STRUCTURE_SELECTORS)};
  var STRUCTURE_LIMITS = ${JSON.stringify(CARD_STAGE_FACADE_STRUCTURE_LIMITS)};
  var TOKEN_RE = /^[A-Za-z0-9_-]{1,64}$/;
  var TAG_RE = /^[a-z][a-z0-9_-]{0,63}$/;
  var DATA_ATTRIBUTE_RE = /^data-[a-z0-9][a-z0-9_-]{0,63}$/;
  var DISPLAY_RE = /^[a-z][a-z -]{0,47}$/;
  var SAFE_ATTRIBUTE_KEYS = { role: true, 'aria-hidden': true, hidden: true, inert: true };
  var SAFE_VISIBILITY = { visible: true, hidden: true, collapse: true };
  var domBaseline = null;
  var domBaselineNodes = null;
  var domCompleteBaseline = null;
  var domObserver = null;
  var domMutations = { mutations: 0, addedElements: 0, removedElements: 0, addedTextNodes: 0, removedTextNodes: 0, attributeChanges: 0, characterDataChanges: 0 };
  var windowGlobalBaseline = null;
  var IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/;
  var KNOWN_ERROR_NAME_RE = /^(Error|EvalError|RangeError|ReferenceError|SyntaxError|TypeError|URIError|AggregateError|DOMException|SecurityError|QuotaExceededError|NotAllowedError|InvalidStateError|DataCloneError|AbortError)$/;

  function bump(target, key) {
    if (target[key] < MAX_COUNTER) target[key] += 1;
  }
  // Property-read diagnostics retain only an allowlisted name, a fixed label and value kinds; never the value.
  function emptyPropertyReadKinds() {
    var kinds = {};
    for (var i = 0; i < PROPERTY_READ_KINDS.length; i += 1) kinds[PROPERTY_READ_KINDS[i]] = 0;
    return kinds;
  }
  function propertyValueKind(value) {
    var type = typeof value;
    if (type === 'boolean') return 'boolean';
    if (type === 'undefined' || type === 'function' || type === 'object' || type === 'string' || type === 'number') return type;
    return 'other';
  }
  function recordPropertyRead(label, property, value) {
    if (typeof property !== 'string' || property.length > STRUCTURE_LIMITS.tokenLength || !PROPERTY_READ_NAME_RE.test(property)) return;
    var lower = property.toLowerCase();
    for (var e = 0; e < PROPERTY_READ_EXCLUDED.length; e += 1) {
      if (lower.indexOf(PROPERTY_READ_EXCLUDED[e]) >= 0) { bump(propertyReadTotals, 'excludedReads'); return; }
    }
    var kind = propertyValueKind(value);
    bump(propertyReadTotals, 'total');
    if (kind === 'undefined') bump(propertyReadTotals, 'missing');
    if (propertyReadTotals.recorded >= MAX_PROPERTY_READS) {
      bump(propertyReadTotals, 'droppedReads');
      propertyReadTotals.trackingCapped = true;
      return;
    }
    var key = label + '|' + property;
    var record = propertyReadRecords.get(key);
    if (!record) {
      if (propertyReadRecords.size >= MAX_PROPERTY_READ_NAMES) { bump(propertyReadTotals, 'droppedNames'); return; }
      record = { name: property, label: label, count: 0, kinds: emptyPropertyReadKinds() };
      propertyReadRecords.set(key, record);
    }
    bump(propertyReadTotals, 'recorded');
    bump(record, 'count');
    bump(record.kinds, kind);
  }
  function propertyReadDiagnostics() {
    var reads = [];
    propertyReadRecords.forEach(function (record) {
      var kinds = {};
      for (var k = 0; k < PROPERTY_READ_KINDS.length; k += 1) kinds[PROPERTY_READ_KINDS[k]] = record.kinds[PROPERTY_READ_KINDS[k]];
      reads.push({ name: record.name, label: record.label, count: record.count, kinds: kinds });
    });
    reads.sort(function (a, b) {
      if (a.label !== b.label) return a.label < b.label ? -1 : 1;
      if (a.name !== b.name) return a.name < b.name ? -1 : 1;
      return 0;
    });
    return {
      reads: reads,
      stats: {
        total: propertyReadTotals.total,
        recorded: propertyReadTotals.recorded,
        missing: propertyReadTotals.missing,
        unique: propertyReadRecords.size,
        droppedNames: propertyReadTotals.droppedNames,
        droppedReads: propertyReadTotals.droppedReads,
        excludedReads: propertyReadTotals.excludedReads,
        trackingCapped: propertyReadTotals.trackingCapped === true
      }
    };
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
    if (rawCode === HOST_INVALID_ARGUMENTS_CODE) {
      var invalidArgumentsApi = null;
      if (typeof rawMessage === 'string' && rawMessage.indexOf('ITA host API invalid arguments: ') === 0) invalidArgumentsApi = safeSymbol(rawMessage.slice('ITA host API invalid arguments: '.length));
      return { code: 'host-api-invalid-arguments', name: 'TavernHelperInvalidArgumentsError', api: invalidArgumentsApi || undefined };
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
  function captureWindowGlobalsBaseline() {
    windowGlobalBaseline = null;
    try {
      if (typeof nativeGetOwnPropertyNames !== 'function') return;
      var names = nativeGetOwnPropertyNames(nativeWindow);
      var known = new Set();
      for (var i = 0; i < names.length; i += 1) if (typeof names[i] === 'string') known.add(names[i]);
      windowGlobalBaseline = { names: known, count: known.size };
    } catch (ignored) { windowGlobalBaseline = null; }
  }
  function collectWindowGlobals() {
    var result = { observed: windowGlobalBaseline !== null, baselineCount: windowGlobalBaseline ? windowGlobalBaseline.count : 0, added: [], omitted: 0 };
    if (windowGlobalBaseline === null) return result;
    try {
      var names = nativeGetOwnPropertyNames(nativeWindow);
      for (var i = 0; i < names.length; i += 1) {
        var name = names[i];
        if (typeof name !== 'string' || windowGlobalBaseline.names.has(name)) continue;
        if (name.length <= STRUCTURE_LIMITS.tokenLength && IDENTIFIER_RE.test(name)) {
          if (result.added.length < STRUCTURE_LIMITS.windowGlobals) result.added.push(name);
          else bump(result, 'omitted');
        } else bump(result, 'omitted');
      }
    } catch (ignored) {}
    return result;
  }
  function readStructureNodeRef(element, includeAttributes) {
    if (!element || element.nodeType !== 1) return null;
    var tag = 'unknown';
    try {
      var rawTag = typeof element.tagName === 'string' ? element.tagName.toLowerCase() : '';
      if (TAG_RE.test(rawTag)) tag = rawTag;
    } catch (ignored) {}
    var id = null;
    try { var rawId = element.id; if (typeof rawId === 'string' && rawId.length <= STRUCTURE_LIMITS.tokenLength && TOKEN_RE.test(rawId)) id = rawId; } catch (ignored) {}
    var classes = [];
    var omittedClasses = 0;
    try {
      var tokens = element.classList;
      var total = tokens && typeof tokens.length === 'number' ? tokens.length : 0;
      var scanned = Math.min(total, STRUCTURE_LIMITS.classes + 32);
      for (var i = 0; i < scanned; i += 1) {
        var token = tokens[i];
        if (classes.length < STRUCTURE_LIMITS.classes && typeof token === 'string' && token.length <= STRUCTURE_LIMITS.tokenLength && TOKEN_RE.test(token)) classes.push(token);
        else omittedClasses += 1;
      }
      if (total > scanned) omittedClasses += total - scanned;
    } catch (ignored) {}
    if (omittedClasses > MAX_COUNTER) omittedClasses = MAX_COUNTER;
    var ref = { tag: tag, id: id, classes: classes, omittedClasses: omittedClasses };
    if (includeAttributes === true) {
      var attributeKeys = [];
      var omittedAttributeKeys = 0;
      try {
        var attributes = element.attributes;
        var attributeCount = attributes && typeof attributes.length === 'number' ? attributes.length : 0;
        for (var a = 0; a < attributeCount; a += 1) {
          var attribute = attributes.item(a);
          var rawName = attribute && typeof attribute.name === 'string' ? attribute.name.toLowerCase() : '';
          if (rawName === 'id' || rawName === 'class' || rawName === '') continue;
          if (SAFE_ATTRIBUTE_KEYS[rawName] === true || DATA_ATTRIBUTE_RE.test(rawName)) {
            if (attributeKeys.length < STRUCTURE_LIMITS.attributeKeys) attributeKeys.push(rawName);
            else omittedAttributeKeys += 1;
          } else omittedAttributeKeys += 1;
        }
      } catch (ignored) {}
      if (omittedAttributeKeys > MAX_COUNTER) omittedAttributeKeys = MAX_COUNTER;
      ref.attributeKeys = attributeKeys;
      ref.omittedAttributeKeys = omittedAttributeKeys;
    }
    return ref;
  }
  function describeStructureElement(element) {
    var ref = readStructureNodeRef(element, true);
    if (ref === null) return null;
    var display = 'unknown';
    var visibility = 'unknown';
    try {
      var style = nativeGetComputedStyle ? nativeGetComputedStyle(element) : null;
      if (style) {
        var rawDisplay = style.display;
        var rawVisibility = style.visibility;
        if (typeof rawDisplay === 'string' && rawDisplay.length <= 48 && DISPLAY_RE.test(rawDisplay)) display = rawDisplay;
        if (typeof rawVisibility === 'string' && SAFE_VISIBILITY[rawVisibility] === true) visibility = rawVisibility;
      }
    } catch (ignored) {}
    ref.display = display;
    ref.visibility = visibility;
    var inert = false;
    try { inert = element.inert === true; } catch (ignored) {}
    ref.inert = inert;
    var openShadowRoot = false;
    try { openShadowRoot = element.shadowRoot !== null && element.shadowRoot !== undefined; } catch (ignored) {}
    ref.openShadowRoot = openShadowRoot;
    var textLength = 0;
    try {
      var text = element.textContent;
      if (typeof text === 'string') textLength = Math.min(text.length, MAX_COUNTER);
    } catch (ignored) {}
    ref.textLength = textLength;
    var childElementCount = 0;
    try { childElementCount = Math.min(element.childElementCount, MAX_COUNTER); } catch (ignored) {}
    ref.childElementCount = childElementCount;
    var parents = [];
    var parentChainTruncated = false;
    try {
      var parent = element.parentElement;
      while (parent) {
        if (parents.length >= STRUCTURE_LIMITS.parentChain) { parentChainTruncated = true; break; }
        var parentRef = readStructureNodeRef(parent, false);
        if (parentRef !== null) parents.push(parentRef);
        parent = parent.parentElement;
      }
    } catch (ignored) {}
    ref.parents = parents;
    ref.parentChainTruncated = parentChainTruncated;
    return ref;
  }
  function collectElementList(collection, limit) {
    var info = { total: 0, omitted: 0, elements: [] };
    if (!collection) return info;
    for (var i = 0; i < collection.length; i += 1) {
      info.total += 1;
      if (info.elements.length >= limit) { info.omitted += 1; continue; }
      var entry = null;
      try { entry = describeStructureElement(collection[i]); } catch (ignored) { entry = null; }
      if (entry === null) { info.omitted += 1; continue; }
      info.elements.push(entry);
    }
    if (info.total > MAX_COUNTER) info.total = MAX_COUNTER;
    if (info.omitted > MAX_COUNTER) info.omitted = MAX_COUNTER;
    return info;
  }
  function collectDomStructure() {
    var result = { addedTotal: 0, addedOmitted: 0, added: [], bodyChildrenTotal: 0, bodyChildrenOmitted: 0, bodyChildren: [], openShadowRoots: 0, customElementCount: 0, selectors: {} };
    var doc = nativeWindow.document;
    var added = [];
    try {
      var all = doc.getElementsByTagName('*');
      for (var i = 0; i < all.length; i += 1) {
        var element = all[i];
        try {
          if (domBaselineNodes !== null && !domBaselineNodes.has(element)) {
            result.addedTotal += 1;
            if (added.length < STRUCTURE_LIMITS.elements) added.push(element);
            else result.addedOmitted += 1;
          }
        } catch (ignored) {}
        try { if (element.shadowRoot) result.openShadowRoots += 1; } catch (ignored) {}
        try { var tag = typeof element.tagName === 'string' ? element.tagName : ''; if (tag.indexOf('-') > 0) result.customElementCount += 1; } catch (ignored) {}
      }
    } catch (ignored) {}
    try {
      var addedInfo = collectElementList(added, STRUCTURE_LIMITS.elements);
      result.added = addedInfo.elements;
      result.addedOmitted += addedInfo.omitted;
      result.addedTotal = Math.min(result.addedTotal, MAX_COUNTER);
      result.addedOmitted = Math.min(result.addedOmitted, MAX_COUNTER);
    } catch (ignored) {}
    try {
      var bodyInfo = collectElementList(doc.body ? doc.body.children : null, STRUCTURE_LIMITS.bodyChildren);
      result.bodyChildren = bodyInfo.elements;
      result.bodyChildrenTotal = bodyInfo.total;
      result.bodyChildrenOmitted = bodyInfo.omitted;
    } catch (ignored) {}
    if (result.openShadowRoots > MAX_COUNTER) result.openShadowRoots = MAX_COUNTER;
    if (result.customElementCount > MAX_COUNTER) result.customElementCount = MAX_COUNTER;
    for (var s = 0; s < STRUCTURE_SELECTORS.length; s += 1) {
      var matched = false;
      try { matched = nativeQuerySelector !== null && nativeQuerySelector.call(doc, STRUCTURE_SELECTORS[s]) !== null; } catch (ignored) { matched = false; }
      result.selectors[STRUCTURE_SELECTORS[s]] = matched;
    }
    return result;
  }
  function startDomObservation() {
    domBaseline = readDocumentSize();
    domBaselineNodes = null;
    try {
      var initial = nativeWindow.document.getElementsByTagName('*');
      var baselineNodes = new Set();
      for (var n = 0; n < initial.length; n += 1) baselineNodes.add(initial[n]);
      domBaselineNodes = baselineNodes;
    } catch (ignored) { domBaselineNodes = null; }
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
      var bucket = null;
      try {
        var delay = Number(rawDelay);
        if (!isFinite(delay) || delay < 0) delay = 0;
        if (delay > MAX_TIMER_DELAY) delay = MAX_TIMER_DELAY;
        delay = Math.floor(delay);
        bucket = timerDelayBucket(delay);
        bump(timerStats.delayBuckets, bucket);
        timerStats.lastScheduledDelaysMs.push(delay);
        if (timerStats.lastScheduledDelaysMs.length > STRUCTURE_LIMITS.lastDelays) timerStats.lastScheduledDelaysMs.shift();
        if (delay > timerStats.maxDelayMs) timerStats.maxDelayMs = delay;
        if (delay >= 1000) bump(timerStats, 'delaysAtLeast1s');
        if (delay >= 5000) bump(timerStats, 'delaysAtLeast5s');
      } catch (ignored) {}
      return bucket;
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
        var bucket = noteDelay(delay);
        bump(timerStats, 'scheduled');
        if (repeat) bump(timerStats, 'intervalsScheduled');
        var functionCallback = typeof callback === 'function';
        var id;
        if (functionCallback) {
          args[0] = function () {
            if (repeat) { bump(timerStats, 'intervalTicks'); bump(timerStats, 'fired'); }
            else { removeTrackedTimer(id); bump(timerStats, 'fired'); }
            return callback.apply(this, arguments);
          };
        }
        id = nativeFn.apply(nativeWindow, args);
        trackedTimers.set(id, { repeat: repeat, bucket: bucket });
        if (repeat) bump(timerStats, 'pendingIntervals');
        else bump(timerStats, 'pendingTimeouts');
        if (bucket !== null) bump(timerStats.pendingDelayBuckets, bucket);
        return id;
      };
    }
    function wrapClear(nativeFn) {
      if (typeof nativeFn !== 'function') return null;
      return function (id) {
        if (removeTrackedTimer(id)) bump(timerStats, 'cleared');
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
  function telemetrySnapshot(sequence, final) {
    var now = nativeNow ? nativeNow() : Date.now();
    var size = readDocumentSize();
    var baseline = domBaseline || size;
    var complete = domCompleteBaseline || baseline;
    var propertyReads = propertyReadDiagnostics();
    return {
      type: 'itavern-stage-telemetry',
      protocolVersion: '1',
      nonce: expectedNonce,
      marker: 'facade-experiment',
      sequence: sequence,
      final: final === true,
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
        pendingTimeouts: timerStats.pendingTimeouts,
        pendingIntervals: timerStats.pendingIntervals,
        intervalsScheduled: timerStats.intervalsScheduled,
        intervalTicks: timerStats.intervalTicks,
        maxDelayMs: timerStats.maxDelayMs,
        delaysAtLeast1s: timerStats.delaysAtLeast1s,
        delaysAtLeast5s: timerStats.delaysAtLeast5s,
        trackingCapped: timerStats.trackingCapped === true,
        delayBuckets: copyDelayBuckets(timerStats.delayBuckets),
        pendingDelayBuckets: copyDelayBuckets(timerStats.pendingDelayBuckets),
        lastScheduledDelaysMs: timerStats.lastScheduledDelaysMs.slice()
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
        characterDataChanges: domMutations.characterDataChanges,
        structure: final === true ? collectDomStructure() : null
      },
      globals: presentGlobalApis(),
      windowGlobals: collectWindowGlobals(),
      jquery: {
        active: jqueryRuntime !== null && jqueryLoadedVersion === JQUERY_VERSION,
        version: jqueryLoadedVersion,
        ready: jqueryRuntime !== null && jqueryRuntime.isReady === true
      },
      propertyReads: propertyReads.reads,
      propertyReadStats: propertyReads.stats,
      hostFacade: hostFacadeDiagnostics(),
      hostEdits: { hostEventsReceived: hostEditStats.hostEventsReceived },
      chatUpdates: chatUpdateDiagnostics(),
      popupHtml: popupHtmlDiagnostics()
    };
  }
  // Scheduled and on-demand snapshots share one bounded monotonic sequence. Only the scheduled
  // final sample (or a request served after it) may expose the final structure projection.
  function emitTelemetry(scheduledFinal) {
    if (telemetrySequence >= MAX_TELEMETRY_SEQUENCE) return false;
    telemetrySequence += 1;
    if (scheduledFinal === true) telemetryFinalDelivered = true;
    var snapshot = telemetrySnapshot(telemetrySequence, telemetryFinalDelivered === true);
    post(snapshot);
    return true;
  }
  function scheduleTelemetry() {
    if (!nativeTimers.setTimeout) return;
    for (var i = 0; i < TELEMETRY_DELAYS.length; i += 1) {
      (function (isFinal, delay) {
        nativeTimers.setTimeout(function () {
          try { emitTelemetry(isFinal); } catch (ignored) {}
        }, delay);
      })(i === TELEMETRY_DELAYS.length - 1, TELEMETRY_DELAYS[i]);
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
    captureWindowGlobalsBaseline();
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
        hostFacade: hostFacadeDiagnostics(),
        hostEdits: { hostEventsReceived: hostEditStats.hostEventsReceived },
        chatUpdates: chatUpdateDiagnostics(),
        popupHtml: popupHtmlDiagnostics()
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
    var incomingReadModel = null;
    if (data.readModel !== undefined) {
      incomingReadModel = validateChatReadModel(data.readModel);
      if (incomingReadModel === null) return;
    }
    var incomingLorebookModel = null;
    if (data.lorebookReadModel !== undefined) {
      incomingLorebookModel = validateLorebookReadModel(data.lorebookReadModel);
      if (incomingLorebookModel === null) return;
    }
    if (!phaseRendered()) { if (pending === null) pending = data; return; }
    started = true;
    if (incomingReadModel !== null) {
      chatReadMessages = incomingReadModel;
      chatReadAvailable = true;
      chatRevision = 1;
    }
    if (incomingLorebookModel !== null) {
      lorebookBooks = incomingLorebookModel.books;
      lorebookPrimaryName = incomingLorebookModel.primaryName;
      lorebookReadAvailable = true;
    }
    run(data.scripts);
  }

  function isBoundedLifecycleArgument(value) {
    if (value === null || typeof value === 'boolean') return true;
    if (typeof value === 'number') return isFinite(value);
    if (typeof value === 'string') return value.length <= MAX_LIFECYCLE_STRING_LENGTH;
    return false;
  }
  // Full immutable chat replacements: authenticated, strictly newer safe-integer revisions only.
  // The frame validates and copies the whole payload before atomically swapping its local read model.
  // Rejected deliveries only bump bounded counters; no content, revision value or error text is retained.
  function acceptHostChatUpdate(data) {
    if (!isRecord(data) || data.type !== 'itavern-stage-chat-update') return false;
    bump(chatUpdateStats, 'updatesReceived');
    function rejectUpdate() { bump(chatUpdateStats, 'rejected'); return true; }
    try {
      if (data.nonce !== expectedNonce || !started || !chatReadAvailable) return rejectUpdate();
      var keys = Object.keys(data);
      if (keys.length !== 4) return rejectUpdate();
      for (var k = 0; k < keys.length; k += 1) {
        if (keys[k] !== 'type' && keys[k] !== 'nonce' && keys[k] !== 'revision' && keys[k] !== 'messages') return rejectUpdate();
      }
      var revision = data.revision;
      if (!isSafeInteger(revision) || revision < 1 || revision > MAX_CHAT_REVISION || revision <= chatRevision) return rejectUpdate();
      var incomingMessages = validateChatMessages(data.messages);
      if (incomingMessages === null) return rejectUpdate();
      chatReadMessages = incomingMessages;
      chatRevision = revision;
      return true;
    } catch (ignored) { return rejectUpdate(); }
  }
  // The only host-to-frame event channel: authenticated lifecycle names, delivered to the frame-local bus.
  // It cannot select a helper, set a global or carry objects/functions into the frame.
  function acceptHostLifecycleEvent(data) {
    if (!isRecord(data) || data.type !== 'itavern-stage-lifecycle-event') return false;
    if (data.nonce !== expectedNonce || !started) return false;
    var name = data.event;
    if (typeof name !== 'string' || LIFECYCLE_EVENTS[name] !== true) return false;
    var incoming = data.args;
    var args = [];
    if (incoming !== undefined) {
      if (!Array.isArray(incoming) || incoming.length > MAX_LIFECYCLE_EVENT_ARGS) return false;
      for (var i = 0; i < incoming.length; i += 1) {
        if (!isBoundedLifecycleArgument(incoming[i])) return false;
        args.push(incoming[i]);
      }
    }
    bump(hostEditStats, 'hostEventsReceived');
    var emit = hostProvisions.eventSource.emit;
    emit.apply(hostProvisions.eventSource, [name].concat(args));
    return true;
  }

  // The parent may only ask for another read-only aggregate snapshot. The request is a fixed
  // two-field shape: no callbacks, code, selectors or other strings are read or retained.
  function acceptTelemetryRequest(data) {
    if (!isRecord(data) || data.type !== TELEMETRY_REQUEST_TYPE) return false;
    if (data.nonce !== expectedNonce) return false;
    var keys = Object.keys(data);
    if (keys.length !== 2) return false;
    for (var k = 0; k < keys.length; k += 1) {
      if (keys[k] !== 'type' && keys[k] !== 'nonce') return false;
    }
    if (!started || telemetryRequestsServed >= MAX_TELEMETRY_REQUESTS) return true;
    telemetryRequestsServed += 1;
    try { emitTelemetry(false); } catch (ignored) {}
    return true;
  }

  nativeWindow.addEventListener('message', function (event) {
    if (event.source !== nativeParent) return;
    if (acceptGenerationGrant(event.data)) return;
    if (acceptGenerationResponse(event.data)) return;
    if (acceptTelemetryRequest(event.data)) return;
    if (acceptHostChatUpdate(event.data)) return;
    if (acceptHostLifecycleEvent(event.data)) return;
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
