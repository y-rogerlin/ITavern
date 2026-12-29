#!/usr/bin/env node
/**
 * Synthetic-only Edge proof for the diagnostic TavernHelper/SillyTavern facade.
 * Throwaway localhost page and opaque frame only: no backend, real card or product UI.
 * Host helper canaries must stay untouched; helper stubs may only return local rejections.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire, registerHooks } from 'node:module';
import { randomBytes } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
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
  CARD_STAGE_FACADE_TELEMETRY_DELAYS_MS, buildCardStageFacadePacket, buildCardStageFacadeSrcdoc,
} = await import('../src/utils/cardStageFacadeDocument.ts');

const EDGE = [process.env.BROWSER_PATH, 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].filter((p) => fs.existsSync(p))[0];
const SOURCE_MARKER = 'SYNTHETIC_TH_FACADE_PROBE_NOT_A_CARD_SCRIPT';
const ARG_SECRET_ONE = 'SYNTHETIC_TH_ARG_SECRET_ONE';
const ARG_SECRET_TWO = 'SYNTHETIC_TH_ARG_SECRET_TWO';
const EVENT_SECRET = 'SYNTHETIC_TH_EVENT_SECRET';
const FORBIDDEN = [SOURCE_MARKER, ARG_SECRET_ONE, ARG_SECRET_TWO, EVENT_SECRET, '__thProbe', 'synthetic-th-facade-node', 'synthetic-future-event'];
const HOST_FN = '__cardStageThFacadeMount';
const HOST_KEY = '__cardStageThFacadeState';
const results = [];
const failures = [];
async function step(name, fn) {
  try { await fn(); results.push({ name, ok: true }); console.log('  PASS ' + name); }
  catch (error) { results.push({ name, ok: false }); failures.push(name + ': ' + (error?.message || error)); console.log('  FAIL ' + name + '\n    ' + String(error?.stack || error).split('\n').slice(0, 7).join('\n    ')); }
}

const TH_PROBE = [
  `/* ${SOURCE_MARKER}: harmless synthetic host facade probe. */`,
  `(function () {`,
  `  var p = window.__thProbe = { order: [], outcomes: {}, reentryRuns: 0 };`,
  `  var secretA = '${ARG_SECRET_ONE}';`,
  `  var secretB = '${ARG_SECRET_TWO}';`,
  `  var eventSecret = '${EVENT_SECRET}';`,
  `  p.identity = {`,
  `    tavernWindow: window.TavernHelper === TavernHelper,`,
  `    sillyWindow: window.SillyTavern === SillyTavern, eventWindow: window.eventSource === eventSource && window.eventOn === eventOn,`,
  `    sillyBus: SillyTavern.eventSource === eventSource && TavernHelper.eventSource === eventSource,`,
  `    helperFns: eventOn === eventSource.on && eventOnce === eventSource.once && eventEmit === eventSource.emit && eventRemoveListener === eventSource.removeListener,`,
  `    ownTavern: Object.prototype.hasOwnProperty.call(window, 'TavernHelper') && Object.keys(window).includes('TavernHelper'),`,
  `    ownHelper: Object.prototype.hasOwnProperty.call(window, 'generateRaw') && Object.keys(window).includes('generateRaw'),`,
  `    descriptor: (function () { var d = Object.getOwnPropertyDescriptor(window, 'eventSource'); return !!d && d.enumerable === true && d.configurable === true && d.writable === false; })(),`,
  `    inWindow: 'TavernHelper' in window && 'SillyTavern' in window && 'eventOn' in window,`,
  `    types: typeof TavernHelper === 'object' && typeof SillyTavern === 'object' && typeof generateRaw === 'function' && typeof getLorebookEntries === 'function' && typeof getLastMessageId === 'function' && typeof getChatMessages === 'function' && typeof getVariables === 'function' && typeof TavernHelper.generateRaw === 'function' && typeof TavernHelper.getLorebooks === 'function' && typeof SillyTavern.getRequestHeaders === 'function',`,
  `    notThenable: TavernHelper.then === undefined && SillyTavern.then === undefined,`,
  `    constants: eventTypes === event_types && event_types === tavern_events && eventTypes.CHAT_CHANGED === 'chat_id_changed' && eventTypes.GENERATION_END === 'generation_ended' && eventTypes.MESSAGE_UPDATED === 'message_updated' && eventTypes.APP_READY === 'app_ready' && TavernHelper.eventTypes === eventTypes && SillyTavern.event_types === eventTypes`,
  `  };`,
  `  p.typed = {`,
  `    chatArray: Array.isArray(SillyTavern.chat), chatLength: SillyTavern.chat.length, chatId: SillyTavern.chatId, getCurrentChatId: SillyTavern.getCurrentChatId(),`,
  `    charactersArray: Array.isArray(SillyTavern.characters) && SillyTavern.characters.length === 1,`,
  `    characterName: SillyTavern.characters[0].name, characterKeys: Object.keys(SillyTavern.characters[0]).sort().join(','), characterAvatar: SillyTavern.characters[0].avatar,`,
  `    characterCleared: SillyTavern.characters[0].description === '' && SillyTavern.characters[0].personality === '' && SillyTavern.characters[0].scenario === '' && SillyTavern.characters[0].first_mes === '',`,
  `    groupsArray: Array.isArray(SillyTavern.groups) && SillyTavern.groups.length === 0,`,
  `    extensionPlain: Object.getPrototypeOf(SillyTavern.extensionSettings) === Object.prototype && !Array.isArray(SillyTavern.extensionSettings) && Object.keys(SillyTavern.extensionSettings).length === 0,`,
  `    metadataPlain: Object.getPrototypeOf(SillyTavern.chatMetadata) === Object.prototype && !Array.isArray(SillyTavern.chatMetadata) && Object.keys(SillyTavern.chatMetadata).length === 0,`,
  `    getContextFunctions: typeof SillyTavern.getContext === 'function' && typeof SillyTavern.getCurrentChatId === 'function',`,
  `    unknownUndefined: SillyTavern.futureMember === undefined && SillyTavern.Chat === undefined && SillyTavern.toJSON === undefined && SillyTavern.then === undefined,`,
  `    unknownDescriptor: Object.getOwnPropertyDescriptor(SillyTavern, 'futureMember') === undefined, unknownNotInKeys: !Object.keys(SillyTavern).includes('futureMember'),`,
  `    knownKeys: ['chat','chatId','characters','groups','extensionSettings','chatMetadata','getContext','getCurrentChatId','eventSource','eventTypes','event_types'].every(function (key) { return Object.keys(SillyTavern).includes(key); }),`,
  `    descriptorsSafe: !!(Object.getOwnPropertyDescriptor(SillyTavern, 'chat') && Object.getOwnPropertyDescriptor(SillyTavern, 'characters') && Object.getOwnPropertyDescriptor(SillyTavern, 'extensionSettings')),`,
  `    ownKeysSafe: Reflect.ownKeys(SillyTavern).length > 0,`,
  `    windowUnknownUndefined: window.__thMissingWindowMember === undefined, windowUnknownDescriptor: Object.getOwnPropertyDescriptor(window, '__thMissingWindowMember') === undefined,`,
  `    windowFacilities: typeof window.saveSettings === 'function' && typeof window.saveSettingsDebounced === 'function' && typeof window.toastr === 'object' && ['info','success','warning','error','show'].every(function (key) { return typeof window.toastr[key] === 'function'; }),`,
  `    windowKeys: ['saveSettings','saveSettingsDebounced','toastr'].every(function (key) { return Object.keys(window).includes(key); }),`,
  `    windowDescriptors: ['saveSettings','saveSettingsDebounced','toastr'].every(function (key) { var d = Object.getOwnPropertyDescriptor(window, key); return !!d && d.enumerable === true && d.configurable === true; }),`,
  `    context: (function () { var c = SillyTavern.getContext(); return c.chatId === '' && Array.isArray(c.chat) && c.chat.length === 0 && Array.isArray(c.characters) && c.characters.length === 1 && c.characters[0].name === 'Synthetic TH facade character' && Array.isArray(c.groups) && c.groups.length === 0 && c.extensionSettings === SillyTavern.extensionSettings && c.eventSource === eventSource && c.eventTypes === eventTypes && typeof c.saveSettingsDebounced === 'function'; })()`,
  `  };`,
  `  var onChat = function (value) { p.order.push('chat:' + value); };`,
  `  var onLegacy = function (value) { p.order.push('legacy:' + value); };`,
  `  p.returns = {};`,
  `  p.returns.chatOn = eventSource.on('chat_id_changed', onChat) === eventSource;`,
  `  eventOn(eventTypes.CHAT_CHANGED, onLegacy);`,
  `  p.returns.chatEmitUpper = eventEmit('CHAT_CHANGED', 'synthetic-a') === true;`,
  `  p.returns.chatEmitLower = eventSource.emit('chat_id_changed', 'synthetic-b') === true;`,
  `  p.returns.chatRemove = eventSource.removeListener('CHAT_CHANGED', onChat) === eventSource;`,
  `  p.returns.chatLegacyRemove = eventRemoveListener('chat_id_changed', onLegacy) === eventSource;`,
  `  p.returns.updatedOnce = eventSource.once('MESSAGE_UPDATED', function (value) { p.order.push('updatedA:' + value); }) === eventSource;`,
  `  eventOnce('message_updated', function (value) { p.order.push('updatedB:' + value); });`,
  `  p.returns.updatedFirst = eventSource.emit('MESSAGE_UPDATED', 'synthetic-updated') === true;`,
  `  p.returns.updatedSecond = eventSource.emit('message_updated', 'ignored') === false;`,
  `  var onEnded = function (value) { p.order.push('ended:' + value); };`,
  `  eventSource.on('GENERATION_END', onEnded);`,
  `  p.returns.endedEmit = eventSource.emit('generation_ended', 'synthetic-ended') === true;`,
  `  eventSource.removeListener('GENERATION_ENDED', onEnded);`,
  `  var onAfter = function () { p.order.push('after'); };`,
  `  p.returns.afterOn = eventOn('GENERATION_AFTER_COMMANDS', onAfter) === eventSource;`,
  `  p.returns.afterEmit = eventEmit('generation_after_commands') === true;`,
  `  eventRemoveListener('GENERATION_AFTER_COMMANDS', onAfter);`,
  `  eventSource.on('MESSAGE_DELETED', function (value) { p.order.push('deleted:' + value); });`,
  `  p.returns.deletedEmit = eventSource.emit('message_deleted', 'synthetic-deleted') === true;`,
  `  eventSource.once('MESSAGE_SWIPED', function (value) { p.order.push('swiped:' + value); });`,
  `  p.returns.swipedEmit = eventSource.emit('message_swiped', 'synthetic-swiped') === true;`,
  `  p.returns.swipedSecond = eventSource.emit('MESSAGE_SWIPED', 'ignored') === false;`,
  `  eventSource.on('message_received', function () { p.order.push('received-unexpected'); });`,
  `  eventSource.once('synthetic_reentry', function () {`,
  `    p.reentryRuns += 1;`,
  `    p.returns.reentryNested = eventSource.emit('synthetic_reentry', eventSecret) === false;`,
  `  });`,
  `  p.returns.reentryOuter = eventSource.emit('synthetic_reentry') === true;`,
  `  var futureConstant = eventTypes.FUTURE_UNKNOWN_EVENT;`,
  `  p.unknownConstantValue = futureConstant === 'FUTURE_UNKNOWN_EVENT';`,
  `  var onFuture = function (value) { p.futureHits = (p.futureHits || 0) + 1; p.futureValue = value; };`,
  `  eventSource.on(futureConstant, onFuture);`,
  `  p.returns.futureEmit = eventSource.emit('future_unknown_event', eventSecret) === true;`,
  `  eventRemoveListener('FUTURE_UNKNOWN_EVENT', onFuture);`,
  `  try { eventSource.on('synthetic_invalid_listener', null); p.invalidListener = 'accepted'; } catch (error) { p.invalidListener = error.name; }`,
  `  function capture(key, invoke, api) {`,
  `    p.outcomes[key] = 'pending';`,
  `    invoke().then(function () { p.outcomes[key] = 'resolved'; }, function (error) {`,
  `      p.outcomes[key] = { name: error.name, code: error.code, api: error.api, expectedApi: api, instance: error instanceof TavernHelperUnavailableError, isError: error instanceof Error };`,
  `    });`,
  `  }`,
  `  capture('tavernGenerateRaw', function () { return TavernHelper.generateRaw({ secret: secretA, nested: { value: secretB } }, { tracing: false }); }, 'TavernHelper.generateRaw');`,
  `  capture('tavernGenerate', function () { return TavernHelper.generate(secretA); }, 'TavernHelper.generate');`,
  `  capture('tavernTriggerSlash', function () { return TavernHelper.triggerSlash('/synthetic ' + secretA); }, 'TavernHelper.triggerSlash');`,
  `  capture('tavernGetLorebooks', function () { return TavernHelper.getLorebooks(1); }, 'TavernHelper.getLorebooks');`,
  `  capture('bareGenerateString', function () { return generate(secretA); }, 'generate');`,
  `  capture('bareGenerateObject', function () { return generate({ user_input: secretA }); }, 'generate');`,
  `  capture('bareGenerateRaw', function () { return generateRaw({ user_input: secretA }, { ordered: false, hidden: secretB }); }, 'generateRaw');`,
  `  capture('bareTriggerSlash', function () { return triggerSlash('/synthetic ' + secretB); }, 'triggerSlash');`,
  `  capture('bareGetLastMessageId', function () { return getLastMessageId(); }, 'getLastMessageId');`,
  `  capture('bareGetChatMessages', function () { return getChatMessages('0-10', { role: 'assistant' }); }, 'getChatMessages');`,
  `  capture('bareGetLorebookEntries', function () { return getLorebookEntries('SyntheticWorldbook'); }, 'getLorebookEntries');`,
  `  capture('headers', function () { return SillyTavern.getRequestHeaders(); }, 'SillyTavern.getRequestHeaders');`,
  `  capture('stop', function () { return SillyTavern.stopGeneration(); }, 'SillyTavern.stopGeneration');`,
  `  p.futureMemberValue = SillyTavern.futureMember;`,
  `  p.futureMemberType = typeof SillyTavern.futureMember;`,
  `  getVariables(secretA);`,
  `  TavernHelper.futureApi(secretA, 7);`,
  `  SillyTavern.deleteLastMessage(secretB);`,
  `  var node = document.createElement('div');`,
  `  node.id = 'synthetic-th-facade-node';`,
  `  node.textContent = 'Synthetic TH facade frame-local node';`,
  `  document.getElementById('stage').appendChild(node);`,
  `})();`,
].join('\n');

const TYPED_USER_SECRET = 'SYNTHETIC_TYPED_USER_MESSAGE';
const TYPED_ASSISTANT_SECRET = 'SYNTHETIC_TYPED_ASSISTANT_MESSAGE';
const TYPED_SYSTEM_SECRET = 'SYNTHETIC_TYPED_SYSTEM_MESSAGE';
const TYPED_PROMPT_SECRET = 'SYNTHETIC_TYPED_PRIVATE_PROMPT';
const TYPED_SETTINGS_SECRET = 'SYNTHETIC_TYPED_SETTINGS_VALUE';
const TYPED_DEBOUNCE_SECRET = 'SYNTHETIC_TYPED_DEBOUNCE_VALUE';
const TYPED_TOAST_SECRET = 'SYNTHETIC_TYPED_TOAST_TEXT';
const TYPED_MUTATION_SECRET = 'SYNTHETIC_TYPED_MUTATION';
const TYPED_LEASE_SECRET = 'SYNTHETIC_TYPED_LEASE_TOKEN';
const TYPED_FORBIDDEN = [SOURCE_MARKER, TYPED_USER_SECRET, TYPED_ASSISTANT_SECRET, TYPED_SYSTEM_SECRET, TYPED_PROMPT_SECRET, TYPED_SETTINGS_SECRET, TYPED_DEBOUNCE_SECRET, TYPED_TOAST_SECRET, TYPED_MUTATION_SECRET, TYPED_LEASE_SECRET, '__typedProbe'];
const TYPED_PROBE = [
  `/* ${SOURCE_MARKER}: harmless synthetic typed projection probe. */`,
  `(function () {`,
  `  var p = window.__typedProbe = {};`,
  `  var userMessage = '${TYPED_USER_SECRET}';`,
  `  var assistantMessage = '${TYPED_ASSISTANT_SECRET}';`,
  `  var systemMessage = '${TYPED_SYSTEM_SECRET}';`,
  `  var mutation = '${TYPED_MUTATION_SECRET}';`,
  `  var chat = SillyTavern.chat;`,
  `  p.chatIsArray = Array.isArray(chat) && Object.getPrototypeOf(chat) === Array.prototype;`,
  `  p.chatLength = chat.length;`,
  `  p.rowKeys = chat.map(function (m) { return Object.keys(m).sort().join(','); });`,
  `  p.rowValues = chat.map(function (m) { return [m.name, m.mes, m.is_user, m.is_system, m.send_date, Object.keys(m.extra).length]; });`,
  `  p.chatId = SillyTavern.chatId; p.currentChatId = SillyTavern.getCurrentChatId();`,
  `  p.characters = (function () { var list = SillyTavern.characters; var c = list[0]; return { array: Array.isArray(list) && Object.getPrototypeOf(list) === Array.prototype, length: list.length, keys: Object.keys(c).sort().join(','), name: c.name, avatar: c.avatar, cleared: c.description === '' && c.personality === '' && c.scenario === '' && c.first_mes === '' }; })();`,
  `  p.groupsEmpty = Array.isArray(SillyTavern.groups) && SillyTavern.groups.length === 0;`,
  `  p.extensionPlain = Object.getPrototypeOf(SillyTavern.extensionSettings) === Object.prototype && !Array.isArray(SillyTavern.extensionSettings);`,
  `  p.metadataPlain = Object.getPrototypeOf(SillyTavern.chatMetadata) === Object.prototype && !Array.isArray(SillyTavern.chatMetadata);`,
  `  p.unknown = { type: typeof SillyTavern.futureMember, value: SillyTavern.futureMember === undefined, descriptor: Object.getOwnPropertyDescriptor(SillyTavern, 'futureMember') === undefined, keysExclude: !Object.keys(SillyTavern).includes('futureMember') };`,
  `  p.descriptorsSafe = !!(Object.getOwnPropertyDescriptor(SillyTavern, 'chat') && Object.getOwnPropertyDescriptor(SillyTavern, 'chatId') && Object.getOwnPropertyDescriptor(SillyTavern, 'characters') && Object.getOwnPropertyDescriptor(SillyTavern, 'groups') && Object.getOwnPropertyDescriptor(SillyTavern, 'extensionSettings') && Object.getOwnPropertyDescriptor(SillyTavern, 'chatMetadata'));`,
  `  p.windowUnknown = typeof window.__typedMissingGlobal === 'undefined' && Object.getOwnPropertyDescriptor(window, '__typedMissingGlobal') === undefined;`,
  `  p.unknownTavernHelperStillCallable = typeof TavernHelper.futureTypedProbe === 'function';`,
  `  var originalChat = SillyTavern.chat;`,
  `  originalChat[0].mes = mutation; originalChat[0].name = mutation;`,
  `  originalChat.push({ name: mutation, mes: mutation, is_user: false, is_system: false, send_date: '', extra: {} });`,
  `  originalChat.splice(1, 1); originalChat.reverse();`,
  `  var freshChat = SillyTavern.chat;`,
  `  p.chatEditIsolated = freshChat !== originalChat && freshChat.length === 3 && freshChat[0].mes === userMessage && freshChat[0].name === 'Synthetic Typed User' && freshChat[1].mes === assistantMessage && freshChat[2].mes === systemMessage;`,
  `  var firstChar = SillyTavern.characters; firstChar[0].name = mutation; firstChar[0].description = mutation; firstChar.push({ name: mutation });`,
  `  var freshCharacter = SillyTavern.characters[0];`,
  `  p.characterEditIsolated = SillyTavern.characters.length === 1 && freshCharacter.name === 'Synthetic Typed Character' && freshCharacter.description === '';`,
  `  var firstGroups = SillyTavern.groups; firstGroups.push({ id: mutation });`,
  `  p.groupsEditIsolated = SillyTavern.groups.length === 0;`,
  `  SillyTavern.extensionSettings['synthetic-projection-extension'] = { enabled: true, note: '${TYPED_SETTINGS_SECRET}' };`,
  `  SillyTavern.chatMetadata['synthetic-metadata'] = '${TYPED_SETTINGS_SECRET}';`,
  `  p.settingsLocalNames = Object.keys(SillyTavern.extensionSettings); p.metadataLocalNames = Object.keys(SillyTavern.chatMetadata);`,
  `  var ctx = SillyTavern.getContext();`,
  `  p.contextKeys = Object.keys(ctx).sort().join(',');`,
  `  p.contextSafe = ctx.chatId === 'session-synthetic-typed-001' && Array.isArray(ctx.chat) && ctx.chat.length === 3 && ctx.chat[0].mes === userMessage && Array.isArray(ctx.characters) && ctx.characters.length === 1 && ctx.characters[0].description === '' && Array.isArray(ctx.groups) && ctx.groups.length === 0 && ctx.extensionSettings === SillyTavern.extensionSettings && ctx.chatMetadata === SillyTavern.chatMetadata && ctx.eventSource === eventSource && ctx.eventTypes === eventTypes && typeof ctx.saveSettings === 'function' && typeof ctx.saveSettingsDebounced === 'function';`,
  `  p.contextLeaksPrivatePrompt = ('system_prompt' in ctx) || ('system_prompt' in ctx.characters[0]) || ctx.characters[0].description !== '' || JSON.stringify(ctx.characters).indexOf('${TYPED_PROMPT_SECRET}') >= 0;`,
  `  p.getMessagesResult = null;`,
  `  getChatMessages('0-2').then(function (rows) { p.getMessagesResult = { length: rows.length, keys: rows.map(function (row) { return Object.keys(row).sort().join(','); }), valuesUnchanged: rows.length === 3 && rows[0].message === userMessage && rows[1].message === assistantMessage && rows[2].message === systemMessage }; });`,
  `  var frameSave = window.saveSettings; var frameSaveDebounced = window.saveSettingsDebounced;`,
  `  p.saveReturns = [frameSave('${TYPED_SETTINGS_SECRET}'), frameSave({ secret: '${TYPED_SETTINGS_SECRET}' })];`,
  `  p.saveUndefined = typeof frameSave === 'function' && p.saveReturns.every(function (value) { return value === undefined; });`,
  `  p.debouncedReturns = [frameSaveDebounced('${TYPED_DEBOUNCE_SECRET}'), frameSaveDebounced({ secret: '${TYPED_DEBOUNCE_SECRET}' }), frameSaveDebounced()];`,
  `  p.debouncedUndefined = typeof frameSaveDebounced === 'function' && p.debouncedReturns.every(function (value) { return value === undefined; });`,
  `  var toast = window.toastr;`,
  `  p.toastrShape = typeof toast === 'object' && ['info','success','warning','error','show'].every(function (key) { return typeof toast[key] === 'function'; });`,
  `  p.toastrReturns = [toast.info('${TYPED_TOAST_SECRET}'), toast.info('${TYPED_TOAST_SECRET}', 'second'), toast.success({ text: '${TYPED_TOAST_SECRET}' }), toast.warning('${TYPED_TOAST_SECRET}'), toast.error('${TYPED_TOAST_SECRET}'), toast.show('${TYPED_TOAST_SECRET}'), toast.show('${TYPED_TOAST_SECRET}')];`,
  `  p.toastrUndefined = p.toastrReturns.every(function (value) { return value === undefined; });`,
  `  p.windowFacilityDescriptors = ['saveSettings','saveSettingsDebounced','toastr'].every(function (key) { var d = Object.getOwnPropertyDescriptor(window, key); return !!d && d.enumerable === true && d.configurable === true && Object.keys(window).includes(key); });`,
  `})();`,
].join('\n');

function installHost({ fnKey, stateKey }) {
  window[fnKey] = function mount(config) {
    try { if (window[stateKey] && typeof window[stateKey].destroy === 'function') window[stateKey].destroy(); } catch (ignored) {}
    return new Promise(function (resolve) {
      var iframe = document.createElement('iframe');
      iframe.setAttribute('data-testid', 'card-stage-th-facade-probe');
      iframe.setAttribute('data-stage-facade', 'experiment');
      iframe.setAttribute('sandbox', 'allow-scripts');
      iframe.setAttribute('title', 'Synthetic TavernHelper facade diagnostic');
      iframe.style.cssText = 'position:fixed;right:16px;bottom:16px;width:520px;height:360px;border:2px solid #e7a56b;z-index:2147483647;';
      var events = [];
      var telemetry = [];
      var telemetryMessages = 0;
      var state = 'mounting';
      var ack = null;
      var settled = false;
      var snapshotSent = false;
      var executionSent = false;
      var timer = null;
      var mountedAt = performance.now();
      function result() { return { state: state, ack: ack, telemetry: telemetry.slice(), telemetryMessages: telemetryMessages, events: events.slice(), elapsedMs: Math.round(performance.now() - mountedAt) }; }
      function destroy() {
        window.removeEventListener('message', onMessage);
        if (timer !== null) { clearTimeout(timer); timer = null; }
        if (iframe.parentNode) iframe.remove();
        if (window[stateKey] && window[stateKey].destroy === destroy) window[stateKey] = null;
      }
      function finish() { if (settled) return; settled = true; if (timer !== null) { clearTimeout(timer); timer = null; } resolve(result()); }
      function post(message) { if (iframe.contentWindow) iframe.contentWindow.postMessage(message, '*'); }
      function onMessage(event) {
        if (!iframe.contentWindow || event.source !== iframe.contentWindow) return;
        var data = event.data;
        if (!data || typeof data !== 'object') return;
        var nonceMatches = data.nonce === config.nonce;
        var type = typeof data.type === 'string' ? data.type.slice(0, 80) : '';
        events.push({ type: type, nonceMatches: nonceMatches });
        if (!nonceMatches) return;
        if (type === 'itavern-stage-ready' && !snapshotSent) {
          snapshotSent = true;
          post({ type: 'itavern-stage-snapshot', nonce: config.nonce, snapshot: config.snapshot });
        } else if (type === 'itavern-stage-rendered' && !executionSent) {
          executionSent = true;
          post(config.packet);
        } else if (type === 'itavern-stage-facade-result' && ack === null && !settled) {
          ack = data; state = 'observing';
          if (timer !== null) { clearTimeout(timer); timer = null; }
          timer = setTimeout(function () { if (settled) return; timer = null; state = 'complete'; finish(); }, config.observeMs || 4000);
        } else if (type === 'itavern-stage-telemetry') {
          if (telemetryMessages < 100) telemetryMessages += 1;
          if (telemetry.length < 8) telemetry.push(data);
        }
      }
      window.addEventListener('message', onMessage);
      window[stateKey] = { destroy: destroy };
      timer = setTimeout(function () { if (settled) return; settled = true; timer = null; state = 'timeout'; var output = result(); destroy(); resolve(output); }, config.timeoutMs || 9000);
      iframe.setAttribute('srcdoc', config.srcdoc);
      document.body.appendChild(iframe);
    });
  };
}

async function main() {
  assert.ok(EDGE, 'No Edge executable; set BROWSER_PATH');
  const nonce = randomBytes(32).toString('hex');
  const snapshot = { kind: 'card-stage.snapshot', readOnly: true, protocolVersion: '1', character: { name: 'Synthetic TH facade character' }, persona: {}, chat: { title: 'Synthetic', messages: [{ role: 'user', content: 'Synthetic inert TH facade message.' }] }, variables: { chat: {} }, lorebook: { books: [], totalEntries: 0, returnedEntries: 0 } };
  const scripts = [{ id: 'th-facade', name: 'SyntheticThFacade', source: TH_PROBE }];
  let srcdoc; let packet;
  await step('static: host facade text is fixed bootstrap only; probe source, arguments and event payloads are not embedded; strict CSP remains', async () => {
    srcdoc = buildCardStageFacadeSrcdoc(nonce, snapshot, scripts);
    packet = buildCardStageFacadePacket(nonce, scripts);
    assert.equal(CARD_STAGE_FACADE_TELEMETRY_TYPE, 'itavern-stage-telemetry');
    assert.deepEqual([...CARD_STAGE_FACADE_TELEMETRY_DELAYS_MS], [100, 500, 1500, 3000]);
    assert.ok(srcdoc.includes('ITA_HOST_API_UNAVAILABLE'));
    assert.ok(srcdoc.includes('hostFacade: hostFacadeDiagnostics()'));
    for (const directive of ["default-src 'none'", "script-src 'unsafe-inline'", "connect-src 'none'", "object-src 'none'"]) assert.ok(srcdoc.includes(directive), 'missing CSP ' + directive);
    for (const forbidden of FORBIDDEN) assert.ok(!srcdoc.includes(forbidden), 'srcdoc leaked ' + forbidden);
    assert.deepEqual(packet.scripts, scripts);
    assert.equal(srcdoc, buildCardStageFacadeSrcdoc(nonce, snapshot, scripts), 'static bootstrap is deterministic');
  });

  const server = http.createServer((request, response) => {
    if (request.method === 'GET' && request.url === '/') {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      response.end('<!doctype html><html><head><meta charset="utf-8"><title>Synthetic TH facade host</title></head><body><main id="host-root">Synthetic TH host only.</main></body></html>');
    } else { response.writeHead(404); response.end(); }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const base = 'http://127.0.0.1:' + server.address().port;
  let browser = null;
  try {
    browser = await chromium.launch({ headless: true, executablePath: EDGE, args: ['--disable-gpu', '--disable-background-networking'] });
    const context = await browser.newContext({ viewport: { width: 1200, height: 800 }, deviceScaleFactor: 1 });
    const requests = [];
    let armed = false;
    context.on('request', (request) => { try { const url = new URL(request.url()); if (armed && (url.protocol === 'http:' || url.protocol === 'https:')) requests.push({ host: url.hostname, path: url.pathname }); } catch { /* non-HTTP or opaque */ } });
    const page = await context.newPage(); page.setDefaultTimeout(15000);
    // Raw dialog/console text is not collected: it could quote untrusted card output.
    page.on('dialog', (dialog) => { dialog.dismiss().catch(() => {}); });
    await page.goto(base + '/', { waitUntil: 'domcontentloaded' });
    await page.evaluate(() => {
      localStorage.setItem('__thHostLocal', 'host-original');
      sessionStorage.setItem('__thHostSession', 'host-session-original');
      window.__thHostCanary = 'host-th-canary-original';
      window.__thHostCalls = { generate: 0, generateRaw: 0, triggerSlash: 0, getLorebooks: 0, getLorebookEntries: 0, getVariables: 0, getRequestHeaders: 0, deleteLastMessage: 0, eventOn: 0, eventEmit: 0 };
      window.TavernHelper = {
        generate: function () { window.__thHostCalls.generate += 1; return 'host-generate'; },
        generateRaw: function () { window.__thHostCalls.generateRaw += 1; return 'host-generateRaw'; },
        triggerSlash: function () { window.__thHostCalls.triggerSlash += 1; return 'host-triggerSlash'; },
        getLorebooks: function () { window.__thHostCalls.getLorebooks += 1; return 'host-getLorebooks'; },
      };
      window.generate = function () { window.__thHostCalls.generate += 1; return 'host-generate'; };
      window.generateRaw = function () { window.__thHostCalls.generateRaw += 1; return 'host-generateRaw'; };
      window.triggerSlash = function () { window.__thHostCalls.triggerSlash += 1; return 'host-triggerSlash'; };
      window.getLorebookEntries = function () { window.__thHostCalls.getLorebookEntries += 1; return []; };
      window.getVariables = function () { window.__thHostCalls.getVariables += 1; return {}; };
      window.SillyTavern = {
        getRequestHeaders: function () { window.__thHostCalls.getRequestHeaders += 1; return {}; },
        deleteLastMessage: function () { window.__thHostCalls.deleteLastMessage += 1; return true; },
        eventSource: { on: function () { window.__thHostCalls.eventOn += 1; return this; }, emit: function () { window.__thHostCalls.eventEmit += 1; return true; } },
      };
      window.eventSource = { on: window.SillyTavern.eventSource.on, emit: window.SillyTavern.eventSource.emit };
      window.eventOn = function () { window.__thHostCalls.eventOn += 1; };
      window.eventEmit = function () { window.__thHostCalls.eventEmit += 1; };
      window.__thHostRefs = { tavern: window.TavernHelper, silly: window.SillyTavern, generate: window.generate, eventSource: window.eventSource };
    });
    await page.evaluate(installHost, { fnKey: HOST_FN, stateKey: HOST_KEY });
    armed = true;
    const result = await page.evaluate(({ fnKey, cfg }) => window[fnKey](cfg), { fnKey: HOST_FN, cfg: { nonce, srcdoc, snapshot, packet, timeoutMs: 9000, observeMs: 3900 } });
    armed = false;
    const last = result.telemetry.at(-1);
    let inFrame = null;
    if (last) {
      const observer = await page.locator('[data-testid="card-stage-th-facade-probe"]').elementHandle();
      const frame = await observer.contentFrame();
      if (frame) inFrame = await frame.evaluate(() => ({ probe: window.__thProbe, phase: document.documentElement.getAttribute('data-stage-facade-phase') }));
    }

    await step('handshake: one synthetic script executes immediately; four nonce-bound telemetry samples end at the fixed final sample', async () => {
      assert.equal(result.state, 'complete');
      assert.ok(result.ack, 'ack received');
      assert.equal(result.ack.type, CARD_STAGE_FACADE_ACK_TYPE); assert.equal(result.ack.nonce, nonce); assert.equal(result.ack.marker, CARD_STAGE_FACADE_MARKER);
      assert.deepEqual(result.ack.counts, { received: 1, executed: 1, failed: 0 }); assert.deepEqual(result.ack.errors, []);
      assert.ok(result.ack.hostFacade && result.ack.hostFacade.apiCalls.total === 16, 'sync calls are already in ACK diagnostics');
      assert.equal(result.telemetryMessages, 4); assert.equal(result.telemetry.length, 4);
      assert.deepEqual(result.telemetry.map((entry) => entry.sequence), [1, 2, 3, 4]);
      assert.deepEqual(result.telemetry.map((entry) => entry.final), [false, false, false, true]);
      for (const entry of result.telemetry) {
        assert.equal(entry.type, CARD_STAGE_FACADE_TELEMETRY_TYPE); assert.equal(entry.nonce, nonce); assert.equal(entry.protocolVersion, '1'); assert.equal(entry.marker, CARD_STAGE_FACADE_MARKER);
        assert.equal(entry.hostFacade.apiCalls.total, 16);
        assert.equal(entry.hostFacade.frameState.persisted, false);
      }
      const types = result.events.map((entry) => entry.type);
      const readyAt = types.indexOf('itavern-stage-ready'); const renderedAt = types.indexOf('itavern-stage-rendered'); const ackAt = types.indexOf('itavern-stage-facade-result'); const telemetryAt = types.indexOf('itavern-stage-telemetry');
      assert.ok(readyAt >= 0 && renderedAt > readyAt && ackAt > renderedAt && telemetryAt > ackAt, 'ACK stays immediate: ' + types.join(','));
      assert.ok(result.events.every((entry) => entry.nonceMatches));
    });

    await step('identity: lexical and window globals resolve to facade-only provisions; native frame globals remain absent', async () => {
      assert.ok(inFrame, 'frame observable'); assert.equal(inFrame.phase, 'complete');
      const p = inFrame.probe;
      assert.deepEqual({ ...p.identity }, {
        tavernWindow: true, sillyWindow: true, eventWindow: true, sillyBus: true, helperFns: true,
        ownTavern: true, ownHelper: true, descriptor: true, inWindow: true, types: true, notThenable: true, constants: true,
      });
      assert.deepEqual({ ...p.typed }, {
        chatArray: true, chatLength: 0, chatId: '', getCurrentChatId: '',
        charactersArray: true, characterName: 'Synthetic TH facade character', characterKeys: 'avatar,description,first_mes,name,personality,scenario', characterAvatar: 'none', characterCleared: true,
        groupsArray: true, extensionPlain: true, metadataPlain: true, getContextFunctions: true,
        unknownUndefined: true, unknownDescriptor: true, unknownNotInKeys: true, knownKeys: true, descriptorsSafe: true, ownKeysSafe: true,
        windowUnknownUndefined: true, windowUnknownDescriptor: true, windowFacilities: true, windowKeys: true, windowDescriptors: true, context: true,
      }, 'typed SillyTavern projections and frame-local facilities are accurate values, not callable fallbacks');
      assert.equal(p.futureMemberValue, undefined, 'unknown SillyTavern member reads as undefined');
      assert.equal(p.futureMemberType, 'undefined');
      assert.equal(p.unknownConstantValue, true);
      assert.equal(p.invalidListener, 'TypeError');
      assert.equal(p.reentryRuns, 1, 'once listener is removed before re-entrant emit');
      assert.equal(p.futureHits, 1);
      assert.equal(p.futureValue, EVENT_SECRET, 'frame-local listener still receives its own payload');
      assert.deepEqual(p.order, ['chat:synthetic-a', 'legacy:synthetic-a', 'chat:synthetic-b', 'legacy:synthetic-b', 'updatedA:synthetic-updated', 'updatedB:synthetic-updated', 'ended:synthetic-ended', 'after', 'deleted:synthetic-deleted', 'swiped:synthetic-swiped']);
      assert.equal(last.globals.TavernHelper, false); assert.equal(last.globals.eventOn, false); assert.equal(last.globals.getVariables, false);
      assert.equal(last.jquery.active, true); assert.equal(last.jquery.version, '3.7.1'); assert.equal(last.jquery.ready, true);
    });

    await step('event bus: on/once/emit/removeListener and aliases work frame-locally with bounded name and call aggregates', async () => {
      const p = inFrame.probe;
      assert.deepEqual(p.returns, { chatOn: true, chatEmitUpper: true, chatEmitLower: true, chatRemove: true, chatLegacyRemove: true, updatedOnce: true, updatedFirst: true, updatedSecond: true, endedEmit: true, afterOn: true, afterEmit: true, deletedEmit: true, swipedEmit: true, swipedSecond: true, reentryNested: true, reentryOuter: true, futureEmit: true });
      const e = last.hostFacade.events;
      assert.equal(e.registrations, 11); assert.equal(e.emits, 12); assert.equal(e.removals, 9); assert.equal(e.activeListeners, 2);
      assert.equal(e.droppedNames, 0); assert.equal(e.droppedCalls, 0); assert.equal(e.droppedUnknownConstants, 0);
      assert.deepEqual(e.unknownConstants, [{ name: 'FUTURE_UNKNOWN_EVENT', count: 1 }]);
      const byName = Object.fromEntries(e.names.map((entry) => [entry.name, entry]));
      assert.deepEqual(Object.keys(byName).sort(), ['chat_id_changed', 'future_unknown_event', 'generation_after_commands', 'generation_ended', 'message_deleted', 'message_received', 'message_swiped', 'message_updated', 'synthetic_reentry']);
      assert.deepEqual(byName.chat_id_changed, { name: 'chat_id_changed', on: 2, once: 0, emit: 2, removed: 2, active: 0 });
      assert.deepEqual(byName.message_updated, { name: 'message_updated', on: 0, once: 2, emit: 2, removed: 2, active: 0 });
      assert.deepEqual(byName.generation_ended, { name: 'generation_ended', on: 1, once: 0, emit: 1, removed: 1, active: 0 });
      assert.deepEqual(byName.generation_after_commands, { name: 'generation_after_commands', on: 1, once: 0, emit: 1, removed: 1, active: 0 });
      assert.deepEqual(byName.message_deleted, { name: 'message_deleted', on: 1, once: 0, emit: 1, removed: 0, active: 1 });
      assert.deepEqual(byName.message_swiped, { name: 'message_swiped', on: 0, once: 1, emit: 2, removed: 1, active: 0 });
      assert.deepEqual(byName.message_received, { name: 'message_received', on: 1, once: 0, emit: 0, removed: 0, active: 1 });
      assert.deepEqual(byName.synthetic_reentry, { name: 'synthetic_reentry', on: 0, once: 1, emit: 2, removed: 1, active: 0 });
      assert.deepEqual(byName.future_unknown_event, { name: 'future_unknown_event', on: 1, once: 0, emit: 1, removed: 1, active: 0 });
      assert.equal(JSON.stringify(last.hostFacade).includes(EVENT_SECRET), false, 'event payload never enters diagnostics');
    });

    await step('helper stubs: every call is counted with argument types, rejects with the structured code, and never resolves real data', async () => {
      const p = inFrame.probe;
      const outcomes = Object.entries(p.outcomes).filter(([, value]) => value !== 'pending');
      assert.equal(outcomes.length, 13, 'attached rejections settled before the final sample');
      for (const [key, outcome] of outcomes) {
        assert.equal(typeof outcome, 'object', key + ' outcome shape'); assert.equal(outcome.name, 'TavernHelperUnavailableError', key); assert.equal(outcome.code, 'ITA_HOST_API_UNAVAILABLE', key);
        assert.equal(outcome.api, outcome.expectedApi, key); assert.equal(outcome.instance, true, key); assert.equal(outcome.isError, true, key);
      }
      const api = last.hostFacade.apiCalls;
      assert.deepEqual({ total: api.total, rejected: api.rejected, threw: api.threw, droppedNames: api.droppedNames, droppedCalls: api.droppedCalls }, { total: 16, rejected: 16, threw: 0, droppedNames: 0, droppedCalls: 0 });
      const calls = Object.fromEntries(api.calls.map((entry) => [entry.name, entry]));
      assert.equal(api.calls.length, 15);
      assert.equal(calls['SillyTavern.futureMember'], undefined, 'unknown SillyTavern member is not counted as an API call');
      const brief = (entry) => ({ count: entry.count, rejected: entry.rejected, threw: entry.threw, omittedSignatures: entry.omittedSignatures, signatures: Object.fromEntries(entry.signatures.map((sig) => [sig.argCount + ':' + sig.types.join(','), sig.count])) });
      assert.deepEqual(brief(calls['TavernHelper.generateRaw']), { count: 1, rejected: 1, threw: 0, omittedSignatures: 0, signatures: { '2:object,object': 1 } });
      assert.deepEqual(brief(calls['TavernHelper.generate']), { count: 1, rejected: 1, threw: 0, omittedSignatures: 0, signatures: { '1:string': 1 } });
      assert.deepEqual(brief(calls['TavernHelper.triggerSlash']), { count: 1, rejected: 1, threw: 0, omittedSignatures: 0, signatures: { '1:string': 1 } });
      assert.deepEqual(brief(calls['TavernHelper.getLorebooks']), { count: 1, rejected: 1, threw: 0, omittedSignatures: 0, signatures: { '1:number': 1 } });
      assert.deepEqual(brief(calls['TavernHelper.futureApi']), { count: 1, rejected: 1, threw: 0, omittedSignatures: 0, signatures: { '2:string,number': 1 } });
      assert.deepEqual(brief(calls.generate), { count: 2, rejected: 2, threw: 0, omittedSignatures: 0, signatures: { '1:string': 1, '1:object': 1 } });
      assert.deepEqual(brief(calls.generateRaw), { count: 1, rejected: 1, threw: 0, omittedSignatures: 0, signatures: { '2:object,object': 1 } });
      assert.deepEqual(brief(calls.triggerSlash), { count: 1, rejected: 1, threw: 0, omittedSignatures: 0, signatures: { '1:string': 1 } });
      assert.deepEqual(brief(calls.getLastMessageId), { count: 1, rejected: 1, threw: 0, omittedSignatures: 0, signatures: { '0:': 1 } });
      assert.deepEqual(brief(calls.getChatMessages), { count: 1, rejected: 1, threw: 0, omittedSignatures: 0, signatures: { '2:string,object': 1 } });
      assert.deepEqual(brief(calls.getLorebookEntries), { count: 1, rejected: 1, threw: 0, omittedSignatures: 0, signatures: { '1:string': 1 } });
      assert.deepEqual(brief(calls.getVariables), { count: 1, rejected: 1, threw: 0, omittedSignatures: 0, signatures: { '1:string': 1 } });
      assert.deepEqual(brief(calls['SillyTavern.getRequestHeaders']), { count: 1, rejected: 1, threw: 0, omittedSignatures: 0, signatures: { '0:': 1 } });
      assert.deepEqual(brief(calls['SillyTavern.deleteLastMessage']), { count: 1, rejected: 1, threw: 0, omittedSignatures: 0, signatures: { '1:string': 1 } });
      assert.deepEqual(brief(calls['SillyTavern.stopGeneration']), { count: 1, rejected: 1, threw: 0, omittedSignatures: 0, signatures: { '0:': 1 } });
      assert.equal(last.errors.unhandledRejections >= 3, true, 'uncaught unavailable rejections observed: ' + last.errors.unhandledRejections);
      const unavailable = last.errors.entries.filter((entry) => entry.kind === 'unhandledrejection' && entry.code === 'host-api-unavailable' && entry.name === 'TavernHelperUnavailableError');
      assert.deepEqual(unavailable.map((entry) => entry.api).sort(), ['SillyTavern.deleteLastMessage', 'TavernHelper.futureApi', 'getVariables']);
      for (const entry of unavailable) { assert.equal(entry.count, 1); assert.equal('message' in entry, false); assert.equal('stack' in entry, false); assert.equal('args' in entry, false); }
      for (const sample of result.telemetry) {
        assert.ok(sample.windowGlobals.added.every((name) => /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/.test(name)), 'only safe global identifiers may be reported');
      }
      // windowGlobals.added is intentionally a list of identifier names, never values. Strip those names
      // and DOM structural identifiers are intentionally reported by allowlist; no content/value fields may
      // contain synthetic probe names or argument/event values.
      const valueDiagnostics = result.telemetry.map(({ windowGlobals, dom, ...rest }) => ({ ...rest, windowGlobals: { ...windowGlobals, added: [] } }));
      const serialized = JSON.stringify({ ack: result.ack, telemetry: valueDiagnostics, events: result.events });
      for (const forbidden of FORBIDDEN) assert.equal(serialized.includes(forbidden), false, 'diagnostics leaked ' + forbidden);
      assert.equal(serialized.includes('Synthetic TH facade frame-local node'), false, 'DOM text not retained');
    });

    await step('DOM: synthetic script created a frame-local node counted by telemetry; host DOM has no such node', async () => {
      assert.ok(last.dom.observed); assert.ok(last.dom.elementDelta >= 1); assert.ok(last.dom.addedElements >= 1);
      const host = await page.evaluate(() => ({ node: document.getElementById('synthetic-th-facade-node'), probe: window.__thProbe, children: document.body.children.length, html: document.documentElement.outerHTML }));
      assert.equal(host.node, null); assert.equal(host.probe, undefined); assert.equal(host.children, 2, 'main plus one opaque iframe');
      for (const forbidden of FORBIDDEN) assert.ok(!host.html.includes(forbidden), 'host DOM leaked ' + forbidden);
    });

    await step('host isolation: parent helper canaries and refs are untouched, no network request is made, and sandbox stays allow-scripts', async () => {
      const host = await page.evaluate(() => ({
        canary: window.__thHostCanary, calls: window.__thHostCalls,
        tavernSame: window.TavernHelper === window.__thHostRefs.tavern, sillySame: window.SillyTavern === window.__thHostRefs.silly,
        generateSame: window.generate === window.__thHostRefs.generate, eventSourceSame: window.eventSource === window.__thHostRefs.eventSource,
        local: localStorage.getItem('__thHostLocal'), localKeys: localStorage.length,
        session: sessionStorage.getItem('__thHostSession'), sessionKeys: sessionStorage.length,
      }));
      assert.equal(host.canary, 'host-th-canary-original');
      assert.ok(Object.values(host.calls).every((value) => value === 0), 'host helper canary called: ' + JSON.stringify(host.calls));
      assert.equal(host.tavernSame, true); assert.equal(host.sillySame, true); assert.equal(host.generateSame, true); assert.equal(host.eventSourceSame, true);
      assert.equal(host.local, 'host-original'); assert.equal(host.localKeys, 1); assert.equal(host.session, 'host-session-original'); assert.equal(host.sessionKeys, 1);
      assert.deepEqual(requests, [], 'no HTTP request during helper calls or event handling');
      assert.equal(await page.locator('[data-testid="card-stage-th-facade-probe"]').getAttribute('sandbox'), 'allow-scripts');
    });

    const typedNonce = randomBytes(32).toString('hex');
    const typedSnapshot = {
      kind: 'card-stage.snapshot', readOnly: true, protocolVersion: '1',
      lease: { id: 'lease-synthetic-typed', kind: 'card-stage.lease', characterId: 'character-synthetic-typed', sessionId: 'session-synthetic-typed-001', epoch: 1, issuedAt: '2026-01-01T00:00:00.000Z', expiresAt: '2026-01-01T00:05:00.000Z', maxActions: 4, leaseToken: TYPED_LEASE_SECRET },
      character: { name: 'Synthetic Typed Character', description: TYPED_PROMPT_SECRET, personality: TYPED_PROMPT_SECRET, scenario: TYPED_PROMPT_SECRET, first_mes: TYPED_PROMPT_SECRET, system_prompt: TYPED_PROMPT_SECRET },
      persona: { name: 'Synthetic Typed Persona' },
      chat: { title: 'Synthetic Typed Chat title ' + TYPED_PROMPT_SECRET, messages: [
        { index: 0, role: 'user', name: 'Synthetic Typed User', content: TYPED_USER_SECRET },
        { index: 1, role: 'assistant', name: 'Synthetic Typed Character', content: TYPED_ASSISTANT_SECRET },
        { index: 2, role: 'system', name: 'Synthetic Typed System', content: TYPED_SYSTEM_SECRET },
      ] },
      variables: { chat: { synthetic: TYPED_PROMPT_SECRET } },
      lorebook: { books: [], totalEntries: 0, returnedEntries: 0 },
    };
    const typedScripts = [{ id: 'typed-projection', name: 'SyntheticTypedProjection', source: TYPED_PROBE }];
    let typedSrcdoc = ''; let typedPacket = null;
    await step('typed static: bootstrap carries only session id/character name, is deterministic, and never embeds prompts, chat text, lease token or probe source', async () => {
      typedSrcdoc = buildCardStageFacadeSrcdoc(typedNonce, typedSnapshot, typedScripts);
      typedPacket = buildCardStageFacadePacket(typedNonce, typedScripts, { snapshot: typedSnapshot });
      assert.equal(typedSrcdoc, buildCardStageFacadeSrcdoc(typedNonce, typedSnapshot, typedScripts));
      assert.ok(typedSrcdoc.includes('"chatId":"session-synthetic-typed-001"'));
      assert.ok(typedSrcdoc.includes('"characterName":"Synthetic Typed Character"'));
      for (const forbidden of TYPED_FORBIDDEN) assert.ok(!typedSrcdoc.includes(forbidden), 'typed srcdoc leaked ' + forbidden);
      assert.equal(typedPacket.readModel.messages.length, 3);
      assert.deepEqual(typedPacket.readModel.messages.map((row) => row.message), [TYPED_USER_SECRET, TYPED_ASSISTANT_SECRET, TYPED_SYSTEM_SECRET]);
    });
    armed = true;
    const typedResult = await page.evaluate(({ fnKey, cfg }) => window[fnKey](cfg), { fnKey: HOST_FN, cfg: { nonce: typedNonce, srcdoc: typedSrcdoc, snapshot: typedSnapshot, packet: typedPacket, timeoutMs: 9000, observeMs: 800 } });
    armed = false;
    let typedFrame = null;
    if (typedResult.telemetry.length) {
      const observer = await page.locator('[data-testid="card-stage-th-facade-probe"]').elementHandle();
      const frame = await observer.contentFrame();
      if (frame) typedFrame = await frame.evaluate(() => ({ probe: window.__typedProbe, phase: document.documentElement.getAttribute('data-stage-facade-phase') }));
    }

    await step('typed projections: SillyTavern data members are ordinary values from the current mirror/identity; unknown members are undefined and mutation-isolated', async () => {
      assert.equal(typedResult.state, 'complete'); assert.ok(typedResult.ack, 'typed ACK received');
      assert.deepEqual(typedResult.ack.counts, { received: 1, executed: 1, failed: 0 }); assert.deepEqual(typedResult.ack.errors, []);
      assert.ok(typedFrame, 'typed frame observable'); assert.equal(typedFrame.phase, 'complete');
      const p = typedFrame.probe;
      assert.equal(p.chatIsArray, true); assert.equal(p.chatLength, 3);
      const rowKeys = 'extra,is_system,is_user,mes,name,send_date';
      assert.deepEqual(p.rowKeys, [rowKeys, rowKeys, rowKeys]);
      assert.deepEqual(p.rowValues, [
        ['Synthetic Typed User', TYPED_USER_SECRET, true, false, '', 0],
        ['Synthetic Typed Character', TYPED_ASSISTANT_SECRET, false, false, '', 0],
        ['Synthetic Typed System', TYPED_SYSTEM_SECRET, false, true, '', 0],
      ]);
      assert.equal(p.chatId, 'session-synthetic-typed-001'); assert.equal(p.currentChatId, 'session-synthetic-typed-001');
      assert.deepEqual(p.characters, { array: true, length: 1, keys: 'avatar,description,first_mes,name,personality,scenario', name: 'Synthetic Typed Character', avatar: 'none', cleared: true });
      assert.equal(p.groupsEmpty, true); assert.equal(p.extensionPlain, true); assert.equal(p.metadataPlain, true);
      assert.deepEqual(p.unknown, { type: 'undefined', value: true, descriptor: true, keysExclude: true });
      assert.equal(p.descriptorsSafe, true); assert.equal(p.windowUnknown, true); assert.equal(p.windowFacilityDescriptors, true);
      assert.equal(p.unknownTavernHelperStillCallable, true, 'TavernHelper unknown helper remains an unavailable Promise producer');
      assert.equal(p.chatEditIsolated, true, 'script edits to SillyTavern.chat rows/array do not persist into the projection');
      assert.equal(p.characterEditIsolated, true); assert.equal(p.groupsEditIsolated, true);
      assert.deepEqual(p.settingsLocalNames, ['synthetic-projection-extension']); assert.deepEqual(p.metadataLocalNames, ['synthetic-metadata']);
      const expectedContextKeys = ['chat','chatId','characters','groups','extensionSettings','chatMetadata','eventSource','eventTypes','event_types','getCurrentChatId','saveSettings','saveSettingsDebounced','callGenericPopup','POPUP_TYPE','POPUP_RESULT','characterId'].sort().join(',');
      assert.equal(p.contextKeys, expectedContextKeys);
      assert.equal(p.contextSafe, true); assert.equal(p.contextLeaksPrivatePrompt, false);
      assert.deepEqual(p.getMessagesResult, { length: 3, keys: [ 'message,message_id,name,role', 'message,message_id,name,role', 'message,message_id,name,role' ], valuesUnchanged: true });
      assert.equal(p.saveUndefined, true); assert.equal(p.debouncedUndefined, true); assert.equal(p.toastrShape, true); assert.equal(p.toastrUndefined, true);
    });

    await step('frame-local state: saveSettings/toastr return undefined, debounced saves coalesce then fire, and counters persist nothing', async () => {
      const ackFacade = typedResult.ack.hostFacade;
      assert.deepEqual(ackFacade.frameState, {
        persisted: false, saveSettingsCalls: 2, saveSettingsDebouncedCalls: 3, saveSettingsDebouncedFired: 0, saveSettingsDebouncedCoalesced: 2,
        saveSettingsDebouncedPending: true, saveSettingsDebounceDelayMs: 50, extensionSettingKeys: 1,
        toastr: { total: 7, info: 2, success: 1, warning: 1, error: 1, show: 2 },
      }, 'ACK counters: immediate saves, three debounced calls with two cancellations, one pending timer, kind-only toasts');
      const api = ackFacade.apiCalls;
      assert.equal(api.total, 1); assert.equal(api.succeeded, 1); assert.equal(api.rejected, 0); assert.equal(api.threw, 0); assert.equal(api.returnedMessageCount, 3);
      assert.deepEqual(api.calls.map((entry) => ({ name: entry.name, count: entry.count, succeeded: entry.succeeded, rejected: entry.rejected, returnedMessageCount: entry.returnedMessageCount })), [{ name: 'getChatMessages', count: 1, succeeded: 1, rejected: 0, returnedMessageCount: 3 }]);
      assert.ok(typedResult.telemetry.length >= 2, 'server sample arrives after timer fires');
      const settled = typedResult.telemetry.find((entry) => entry.hostFacade.frameState.saveSettingsDebouncedFired === 1);
      assert.ok(settled, 'debounced timer fired in a later sample');
      assert.deepEqual(settled.hostFacade.frameState, {
        persisted: false, saveSettingsCalls: 2, saveSettingsDebouncedCalls: 3, saveSettingsDebouncedFired: 1, saveSettingsDebouncedCoalesced: 2,
        saveSettingsDebouncedPending: false, saveSettingsDebounceDelayMs: 50, extensionSettingKeys: 1,
        toastr: { total: 7, info: 2, success: 1, warning: 1, error: 1, show: 2 },
      }, 'only the last debounced save fires; no host persistence is claimed');
    });

    await step('typed privacy/isolation: frame-local mutations/settings/toasts never reach parent, host storage, DOM or diagnostics; no network request', async () => {
      const valueDiagnostics = typedResult.telemetry.map(({ windowGlobals, dom, ...rest }) => ({ ...rest, windowGlobals: { ...windowGlobals, added: [] } }));
      const serialized = JSON.stringify({ ack: typedResult.ack, telemetry: valueDiagnostics, events: typedResult.events });
      for (const forbidden of TYPED_FORBIDDEN) assert.equal(serialized.includes(forbidden), false, 'typed diagnostics leaked ' + forbidden);
      assert.equal(serialized.includes('synthetic-projection-extension'), false, 'frame-local settings namespace name is not logged');
      assert.equal(typedResult.ack.hostFacade.frameState.saveSettingsDebouncedPending, true);
      const host = await page.evaluate(() => ({
        canary: window.__thHostCanary, calls: window.__thHostCalls,
        tavernSame: window.TavernHelper === window.__thHostRefs.tavern, sillySame: window.SillyTavern === window.__thHostRefs.silly,
        local: localStorage.getItem('__thHostLocal'), localKeys: localStorage.length, session: sessionStorage.getItem('__thHostSession'), sessionKeys: sessionStorage.length,
        saveType: typeof window.saveSettings, debouncedType: typeof window.saveSettingsDebounced, toastType: typeof window.toastr,
        node: document.getElementById('synthetic-th-facade-node'), bodyChildren: document.body.children.length, html: document.documentElement.outerHTML,
      }));
      assert.equal(host.canary, 'host-th-canary-original'); assert.ok(Object.values(host.calls).every((value) => value === 0), 'host helper canary called');
      assert.equal(host.tavernSame, true); assert.equal(host.sillySame, true);
      assert.equal(host.saveType, 'undefined'); assert.equal(host.debouncedType, 'undefined'); assert.equal(host.toastType, 'undefined');
      assert.equal(host.local, 'host-original'); assert.equal(host.localKeys, 1); assert.equal(host.session, 'host-session-original'); assert.equal(host.sessionKeys, 1);
      assert.equal(host.node, null); assert.equal(host.bodyChildren, 2, 'main plus one opaque iframe');
      for (const forbidden of TYPED_FORBIDDEN) assert.ok(!host.html.includes(forbidden), 'host DOM leaked ' + forbidden);
      assert.equal(typedSnapshot.chat.messages[0].content, TYPED_USER_SECRET); assert.equal(typedSnapshot.chat.messages[1].content, TYPED_ASSISTANT_SECRET); assert.equal(typedSnapshot.chat.messages[2].content, TYPED_SYSTEM_SECRET);
      assert.equal(typedSnapshot.character.description, TYPED_PROMPT_SECRET); assert.equal(typedSnapshot.extensionSettings, undefined);
      assert.deepEqual(requests, [], 'no HTTP request during typed projection, settings or toastr handling');
      assert.equal(await page.locator('[data-testid="card-stage-th-facade-probe"]').getAttribute('sandbox'), 'allow-scripts');
      console.log('  Evidence: typed frameState at ACK=' + JSON.stringify(typedResult.ack.hostFacade.frameState) + ', apiCalls=' + JSON.stringify(typedResult.ack.hostFacade.apiCalls));
    });
    if (result.ack) console.log('  Evidence: ack=' + JSON.stringify({ counts: result.ack.counts, errors: result.ack.errors }));
    if (last) {
      console.log('  Evidence: hostFacade=' + JSON.stringify(last.hostFacade));
      console.log('  Evidence: dom.elementDelta=' + last.dom.elementDelta + ', unhandledRejections=' + last.errors.unhandledRejections + ', globalsPresent=' + JSON.stringify(Object.keys(last.globals).filter((name) => last.globals[name])));
    }
  } finally {
    try { await browser?.close(); } catch { /* ignore */ }
    await new Promise((resolve) => server.close(resolve));
  }
}

try { await main(); }
catch (error) { failures.push('harness: ' + (error?.stack || error)); console.error(error); }
const passed = results.filter((result) => result.ok).length;
console.log(`\nCard Stage TavernHelper facade synthetic E2E: ${passed}/${results.length} steps passed.`);
if (failures.length) { console.error('Failures:\n' + failures.join('\n')); process.exitCode = 1; }
