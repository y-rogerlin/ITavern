// ITavern SillyTavern compatibility bridge. Runs inside a sandboxed, opaque-origin frame.
const EXTENSION_ID = __EXTENSION_ID__;
const ENTRY_URL = __ENTRY_URL__;
const STYLE_URL = __STYLE_URL__;
const ADAPTER_PROFILE = __ADAPTER_PROFILE__;
const ADAPTER_URL = __ADAPTER_URL__;
const SOURCE = 'itavern-st-compat';
const CONTEXT_UPDATED_EVENT = 'itavern-st-context-updated';
// These root paths are where the browser resolves the supported extensions' deep relative ST imports.
// Static ITavern-authored shims export only the listed symbols; this is not general ST module emulation.
const VIRTUAL_MODULE_SHIMS = Object.freeze({
    '/script.js': Object.freeze(['name2', 'eventSource', 'event_types', 'isStreamingEnabled', 'saveSettingsDebounced']),
    '/extensions.js': Object.freeze(['extension_settings']),
    '/group-chats.js': Object.freeze(['selected_group']),
    '/i18n.js': Object.freeze(['t']),
});
const JQUERY_SHIM = 'minimal-show-hide-only';
// Informational only: the scaffold is parsed in frame.html before this module and the extension entry load.
const DOM_SCAFFOLD = Object.freeze({
    id: 'minimal-subset',
    note: 'Frame-local, inert SillyTavern-shaped DOM subset only; not the full SillyTavern DOM and no SillyTavern stylesheet, theme variables or icon font is implied.',
    ids: Object.freeze(['sheld', 'chat', 'send_form', 'send_textarea', 'rightSendForm', 'leftSendForm', 'extensionsMenu', 'extensions_settings', 'extensions_settings2']),
});
// Opaque-origin frames cannot touch real Web Storage, so provide frame-local, bounded, ephemeral Storage objects instead.
const STORAGE_LIMITS = Object.freeze({
    maxKeys: 256,
    maxKeyChars: 512,
    maxValueChars: 512 * 1024,
    maxTotalChars: 2 * 1024 * 1024,
});

function storageQuotaError(message) {
    if (typeof DOMException === 'function') return new DOMException(message, 'QuotaExceededError');
    const error = new Error(message);
    error.name = 'QuotaExceededError';
    return error;
}

function createEphemeralStorage(label) {
    const entries = new Map();
    let totalChars = 0;

    function normalizeKey(key) {
        const text = String(key);
        if (text.length > STORAGE_LIMITS.maxKeyChars) throw storageQuotaError(label + ' key exceeds ' + STORAGE_LIMITS.maxKeyChars + ' characters');
        return text;
    }

    function setItem(key, value) {
        const name = normalizeKey(key);
        const text = String(value);
        if (text.length > STORAGE_LIMITS.maxValueChars) throw storageQuotaError(label + ' value exceeds ' + STORAGE_LIMITS.maxValueChars + ' characters');
        const previous = entries.get(name);
        if (previous === undefined && entries.size >= STORAGE_LIMITS.maxKeys) throw storageQuotaError(label + ' exceeds ' + STORAGE_LIMITS.maxKeys + ' keys');
        const nextTotal = totalChars - (previous === undefined ? 0 : previous.length) + text.length;
        if (nextTotal > STORAGE_LIMITS.maxTotalChars) throw storageQuotaError(label + ' exceeds ' + STORAGE_LIMITS.maxTotalChars + ' total characters');
        entries.set(name, text);
        totalChars = nextTotal;
    }

    function removeItem(key) {
        const name = String(key);
        const previous = entries.get(name);
        if (previous === undefined) return;
        totalChars -= previous.length;
        entries.delete(name);
    }

    const methods = Object.freeze({
        getItem(key) {
            const name = String(key);
            return entries.has(name) ? entries.get(name) : null;
        },
        setItem,
        removeItem,
        clear() {
            entries.clear();
            totalChars = 0;
        },
        key(index) {
            const position = Math.trunc(Number(index));
            if (!Number.isFinite(position) || position < 0 || position >= entries.size) return null;
            let current = 0;
            for (const name of entries.keys()) {
                if (current === position) return name;
                current += 1;
            }
            return null;
        },
    });

    // Named-property access (storage.foo / storage['foo']) mirrors real Storage and is used by bundled libraries such as emoji-mart.
    return new Proxy(Object.create(null), {
        get(_target, property) {
            if (property === 'length') return entries.size;
            if (typeof property !== 'string') return undefined;
            if (Object.prototype.hasOwnProperty.call(methods, property)) return methods[property];
            return entries.has(property) ? entries.get(property) : undefined;
        },
        set(_target, property, value) {
            if (typeof property !== 'string' || property === 'length' || Object.prototype.hasOwnProperty.call(methods, property)) return false;
            setItem(property, value);
            return true;
        },
        has(_target, property) {
            return typeof property === 'string' && (entries.has(property) || property === 'length' || Object.prototype.hasOwnProperty.call(methods, property));
        },
        deleteProperty(_target, property) {
            if (typeof property === 'string') removeItem(property);
            return true;
        },
        ownKeys() {
            return Array.from(entries.keys());
        },
        getOwnPropertyDescriptor(_target, property) {
            if (typeof property !== 'string' || !entries.has(property)) return undefined;
            return { value: entries.get(property), writable: true, enumerable: true, configurable: true };
        },
        defineProperty(_target, property, descriptor) {
            if (typeof property !== 'string' || !('value' in descriptor)) return false;
            setItem(property, descriptor.value);
            return true;
        },
    });
}

function installOpaqueStorageFallback() {
    const installed = [];
    for (const name of ['localStorage', 'sessionStorage']) {
        let native = null;
        try { native = window[name]; } catch { native = null; }
        if (native) continue;
        try {
            const storage = createEphemeralStorage(name);
            Object.defineProperty(window, name, { configurable: true, enumerable: true, get() { return storage; } });
            installed.push(name);
        } catch {
            // If Window cannot be extended, leave native behavior untouched.
        }
    }
    return installed;
}

const ephemeralStorageNames = installOpaqueStorageFallback();
const storageInfo = Object.freeze({
    mode: ephemeralStorageNames.length ? 'ephemeral-memory' : 'native',
    fallbackFor: Object.freeze(ephemeralStorageNames.slice()),
    persistent: ephemeralStorageNames.length === 0,
    limits: STORAGE_LIMITS,
});

const nonce = new URL(location.href).searchParams.get('nonce') || '';
const parentWindow = window.parent;
const hasParent = parentWindow && parentWindow !== window;
const pendingRpc = new Map();
let rpcCounter = 0;

function callHost(action, payload) {
    return new Promise((resolve, reject) => {
        const id = 'rpc-' + (++rpcCounter);
        const timer = setTimeout(() => {
            pendingRpc.delete(id);
            reject(new Error('host RPC timed out'));
        }, 15000);
        pendingRpc.set(id, { resolve, reject, timer });
        if (!post({ type: 'rpc', id, action, payload: isRecord(payload) ? payload : {} })) {
            clearTimeout(timer);
            pendingRpc.delete(id);
            reject(new Error('host RPC unavailable'));
        }
    });
}

const DEFAULT_EVENT_TYPES = Object.freeze({
    APP_READY: 'app_ready',
    EXTRAS_CONNECTED: 'extras_connected',
    SETTINGS_LOADED: 'settings_loaded',
    SETTINGS_SAVED: 'settings_saved',
    SETTINGS_UPDATED: 'settings_updated',
    EXTENSION_SETTINGS_LOADED: 'extension_settings_loaded',
    EXTENSIONS_FIRST_LOAD: 'extensions_first_load',
    EXTENSIONS_LOADED: 'extensions_loaded',
    EXTENSIONS_SETTINGS_UPDATED: 'extensions_settings_updated',
    CHAT_CHANGED: 'chat_id_changed',
    CHAT_LOADED: 'chat_loaded',
    CHAT_CREATED: 'chat_created',
    CHAT_DELETED: 'chat_deleted',
    CHAT_RENAMED: 'chat_renamed',
    MESSAGE_SENT: 'message_sent',
    MESSAGE_RECEIVED: 'message_received',
    MESSAGE_SWIPED: 'message_swiped',
    MESSAGE_SWIPE_DELETED: 'message_swipe_deleted',
    MESSAGE_EDITED: 'message_edited',
    MESSAGE_DELETED: 'message_deleted',
    MESSAGE_UPDATED: 'message_updated',
    MESSAGE_FILE_EMBEDDED: 'message_file_embedded',
    MORE_MESSAGES_LOADED: 'more_messages_loaded',
    USER_MESSAGE_RENDERED: 'user_message_rendered',
    CHARACTER_MESSAGE_RENDERED: 'character_message_rendered',
    CHARACTER_SELECTED: 'character_selected',
    CHARACTER_EDITED: 'character_edited',
    CHARACTER_DELETED: 'character_deleted',
    CHARACTER_DUPLICATED: 'character_duplicated',
    CHARACTER_IMPORTED: 'character_imported',
    CHARACTER_EXPORTED: 'character_exported',
    CHARACTER_UPDATED: 'character_updated',
    GROUP_CHAT_CREATED: 'group_chat_created',
    GROUP_CHAT_DELETED: 'group_chat_deleted',
    GROUP_CHAT_EDITED: 'group_chat_edited',
    GROUP_CHAT_SELECTED: 'group_chat_selected',
    GROUP_CHAT_UPDATED: 'group_chat_updated',
    GROUP_UPDATED: 'group_updated',
    GROUP_CHAT_RENAMED: 'group_chat_renamed',
    GENERATION_STARTING: 'generation_starting',
    GENERATION_STARTED: 'generation_started',
    GENERATION_STOPPED: 'generation_stopped',
    GENERATION_ENDED: 'generation_ended',
    GENERATION_BEFORE_COMMANDS: 'generation_before_commands',
    GENERATION_AFTER_COMMANDS: 'generation_after_commands',
    STREAM_TOKEN_RECEIVED: 'stream_token_received',
    STREAM_REASONING_DELTA: 'stream_reasoning_delta',
    STREAM_REASONING_DONE: 'stream_reasoning_done',
    WORLDINFO_UPDATED: 'worldinfo_updated',
    WORLDINFO_ENTRIES_LOADED: 'worldinfo_entries_loaded',
    PRESET_CHANGED: 'preset_changed',
    PRESET_UPDATED: 'preset_updated',
    PRESET_DELETED: 'preset_deleted',
    THEME_CHANGED: 'theme_changed',
    ONLINE_STATUS_CHANGED: 'online_status_changed',
    TOOL_CALLS_PERFORMED: 'tool_calls_performed',
    TOOL_CALLS_RENDERED: 'tool_calls_rendered',
});

function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function defineValue(target, key, value) {
    Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });
}

function formatError(error) {
    let text;
    if (error instanceof Error) text = error.name + ': ' + error.message;
    else if (typeof error === 'string') text = error;
    else {
        try { text = String(error); } catch { text = 'Unknown error'; }
    }
    return text.length > 1000 ? text.slice(0, 997) + '...' : text;
}

function post(message) {
    try {
        parentWindow.postMessage(Object.assign({ source: SOURCE, nonce }, message), '*');
        return true;
    } catch {
        return false;
    }
}

function reportError(error, context) {
    const prefix = context ? context + ': ' : '';
    post({ type: 'error', message: (prefix + formatError(error)).slice(0, 1000) });
}

let settings = {};
let initialized = false;
const ctx = {};
const hostKeys = new Set();
let eventTypes = DEFAULT_EVENT_TYPES;

function getRequestHeaders() {
    return { 'Content-Type': 'application/json' };
}

function getCurrentChatId() {
    return ctx.chatId;
}

function getCharacters() {
    return Array.isArray(ctx.characters) ? ctx.characters : [];
}

function getContext() {
    return ctx;
}

let saveTimer = null;

function saveSettings() {
    if (saveTimer !== null) {
        clearTimeout(saveTimer);
        saveTimer = null;
    }
    if (!post({ type: 'save-settings', settings })) {
        reportError(new Error('extension_settings could not be serialized'), 'save-settings');
    }
}

function saveSettingsDebounced() {
    if (saveTimer !== null) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
        saveTimer = null;
        saveSettings();
    }, 200);
}

const listeners = new Map();

function takeListeners(event) {
    const current = listeners.get(event) || [];
    listeners.set(event, current.filter((entry) => !entry.once));
    return current;
}

function on(event, listener, once = false) {
    if (typeof event !== 'string' || typeof listener !== 'function') return;
    const current = listeners.get(event) || [];
    current.push({ fn: listener, once: Boolean(once) });
    listeners.set(event, current);
}

function once(event, listener) {
    on(event, listener, true);
}

function off(event, listener) {
    if (!listeners.has(event)) return;
    if (listener === undefined) {
        listeners.delete(event);
        return;
    }
    const current = (listeners.get(event) || []).filter((entry) => entry.fn !== listener);
    if (current.length) listeners.set(event, current);
    else listeners.delete(event);
}

function invokeListeners(event, args) {
    const current = takeListeners(event);
    const results = [];
    for (const entry of current) {
        try {
            results.push({ ok: true, value: entry.fn.apply(eventSource, args) });
        } catch (error) {
            reportError(error, 'Event handler for ' + event);
            results.push({ ok: false });
        }
    }
    return results;
}

function emit(event, ...args) {
    for (const result of invokeListeners(event, args)) {
        if (result.ok && result.value && typeof result.value.then === 'function') {
            Promise.resolve(result.value).catch((error) => reportError(error, 'Async event handler for ' + event));
        }
    }
    return Promise.resolve();
}

async function emitAsync(event, ...args) {
    for (const result of invokeListeners(event, args)) {
        if (!result.ok) continue;
        try {
            await result.value;
        } catch (error) {
            reportError(error, 'Async event handler for ' + event);
        }
    }
}

const eventSource = { on, once, off, removeListener: off, emit, emitAsync };

function applyContext(next) {
    if (!isRecord(next)) return;
    for (const key of Array.from(hostKeys)) {
        if (!Object.prototype.hasOwnProperty.call(next, key)) {
            delete ctx[key];
            hostKeys.delete(key);
        }
    }
    for (const key of Object.keys(next)) {
        if (key === 'eventSource' || key === 'event_types') continue;
        defineValue(ctx, key, next[key]);
        hostKeys.add(key);
    }
}

// Not jQuery: only $(Element).show(callback?) / .hide(callback?) for simple ST-style visibility toggles.
function createMinimalQueryShim() {
    function $(input) {
        if (!(input instanceof Element)) throw new TypeError('compat $ shim supports only $(Element) with show/hide');
        const element = input;
        function runCallback(callback) {
            if (typeof callback === 'function') setTimeout(() => { callback.call(element); }, 0);
        }
        return {
            get length() { return 1; },
            get(index) { return index === 0 ? element : undefined; },
            show(callback) {
                if (element instanceof HTMLElement) element.style.display = '';
                runCallback(callback);
                return this;
            },
            hide(callback) {
                if (element instanceof HTMLElement) element.style.display = 'none';
                runCallback(callback);
                return this;
            },
        };
    }
    return $;
}

function notifyContextUpdated() {
    try { window.dispatchEvent(new Event(CONTEXT_UPDATED_EVENT)); } catch { /* ignore context notification errors */ }
}

async function dispatchHostEvent(name, args) {
    // The host reports streamed generation as generation_started; ST extensions such as TypingIndicator listen for
    // generation_after_commands. Surface that scoped alias with the same (type, params, dryRun) arguments.
    const afterCommands = eventTypes.GENERATION_AFTER_COMMANDS;
    if (name === eventTypes.GENERATION_STARTED && typeof afterCommands === 'string' && afterCommands && afterCommands !== name) {
        await emitAsync(afterCommands, ...args);
    }
    await emitAsync(name, ...args);
}

function exposeGlobals() {
    defineValue(ctx, 'getRequestHeaders', getRequestHeaders);
    defineValue(ctx, 'getCurrentChatId', getCurrentChatId);
    defineValue(ctx, 'getCharacters', getCharacters);
    defineValue(ctx, 'saveSettings', saveSettings);
    defineValue(ctx, 'saveSettingsDebounced', saveSettingsDebounced);
    defineValue(ctx, 'eventSource', eventSource);
    defineValue(ctx, 'event_types', eventTypes);
    for (const alias of ['extension_settings', 'extensionSettings']) {
        Object.defineProperty(ctx, alias, {
            configurable: true,
            enumerable: true,
            get() { return settings; },
            set(value) { settings = isRecord(value) ? value : {}; },
        });
    }

    Object.defineProperty(window, 'extension_settings', {
        configurable: true,
        enumerable: true,
        get() { return settings; },
        set(value) { settings = isRecord(value) ? value : {}; },
    });
    Object.defineProperty(window, 'extensionSettings', {
        configurable: true,
        enumerable: true,
        get() { return settings; },
        set(value) { settings = isRecord(value) ? value : {}; },
    });
    window.eventSource = eventSource;
    window.event_types = eventTypes;
    window.getRequestHeaders = getRequestHeaders;
    window.getCurrentChatId = getCurrentChatId;
    window.getCharacters = getCharacters;
    window.saveSettings = saveSettings;
    window.saveSettingsDebounced = saveSettingsDebounced;
    window.getContext = getContext;
    const minimalQuery = createMinimalQueryShim();
    defineValue(window, '$', minimalQuery);
    defineValue(window, 'jQuery', minimalQuery);
    window.SillyTavern = {
        getContext,
        getRequestHeaders,
        getCurrentChatId,
        getCharacters,
        saveSettings,
        saveSettingsDebounced,
        eventSource,
        event_types: eventTypes,
    };
    window.__ITA_ST_COMPAT__ = Object.freeze({
        apiLevel: 1,
        extensionId: EXTENSION_ID,
        domScaffold: DOM_SCAFFOLD.id,
        domScaffoldNote: DOM_SCAFFOLD.note,
        domScaffoldIds: DOM_SCAFFOLD.ids,
        storage: storageInfo,
        virtualModules: ADAPTER_PROFILE === 'topinfobar-chat-actions' ? Object.freeze({
            '/script.js': Object.freeze(['name2', 'eventSource', 'event_types', 'isStreamingEnabled', 'saveSettingsDebounced', 'getPastCharacterChats', 'animation_duration', 'animation_easing', 'getGeneratingApi']),
            '/group-chats.js': Object.freeze(['selected_group', 'getGroupPastChats']),
            '/utils.js': Object.freeze(['debounce', 'timestampToMoment', 'sortMoments', 'uuidv4', 'waitUntilCondition']),
            '/constants.js': Object.freeze(['debounce_timeout']),
            '/i18n.js': Object.freeze(['t']),
        }) : VIRTUAL_MODULE_SHIMS,
        contextEvent: CONTEXT_UPDATED_EVENT,
        jquery: ADAPTER_PROFILE === 'topinfobar-chat-actions' ? 'topinfobar-scoped-find-each-highlight-subset' : JQUERY_SHIM,
        adapterProfile: ADAPTER_PROFILE,
    });
    if (ADAPTER_PROFILE === 'topinfobar-chat-actions') {
        defineValue(window, '__ITA_ST_COMPAT_RPC__', Object.freeze({ call: callHost }));
    }
}

exposeGlobals();

window.addEventListener('error', (event) => {
    if (event.error || event.message) reportError(event.error || event.message, 'Uncaught error');
});
window.addEventListener('unhandledrejection', (event) => {
    reportError(event.reason, 'Unhandled rejection');
});
window.addEventListener('pagehide', () => {
    if (saveTimer !== null) {
        clearTimeout(saveTimer);
        saveTimer = null;
        post({ type: 'save-settings', settings });
    }
});

function handleInit(data) {
    if (initialized) return;
    initialized = true;
    settings = isRecord(data.settings) ? data.settings : {};
    const hostTypes = isRecord(data.context) && isRecord(data.context.event_types) ? data.context.event_types : {};
    eventTypes = Object.freeze(Object.assign({}, DEFAULT_EVENT_TYPES, hostTypes));
    applyContext(data.context);
    ctx.event_types = eventTypes;
    window.event_types = eventTypes;
    window.SillyTavern.event_types = eventTypes;
    notifyContextUpdated();
    post({ type: 'initialized' });
    const entryUrl = new URL(ENTRY_URL, location.href).href;
    if (typeof STYLE_URL === 'string' && STYLE_URL) {
        const manifestStyle = document.createElement('link');
        manifestStyle.rel = 'stylesheet';
        manifestStyle.href = STYLE_URL;
        manifestStyle.dataset.stCompatManifestStyle = EXTENSION_ID;
        document.head.appendChild(manifestStyle);
    }
    (async () => {
        if (typeof ADAPTER_URL === 'string' && ADAPTER_URL) {
            const adapterModule = await import(new URL(ADAPTER_URL, location.href).href);
            if (!adapterModule || typeof adapterModule.install !== 'function') throw new Error('compatibility adapter module has no install() export');
            await adapterModule.install({ extensionId: EXTENSION_ID, profile: ADAPTER_PROFILE });
        }
        return import(entryUrl);
    })().then(async (module) => {
        post({ type: 'activated', exports: Object.keys(module).sort() });
        await emitAsync(eventTypes.APP_READY);
    }).catch((error) => {
        post({ type: 'load-error', message: formatError(error) });
    });
}

if (hasParent) {
    window.addEventListener('message', (event) => {
        if (event.source !== parentWindow) return;
        const data = event.data;
        if (!isRecord(data) || data.source !== 'itavern-st-host' || data.nonce !== nonce) return;
        if (data.type === 'init') {
            handleInit(data);
        } else if (data.type === 'snapshot') {
            if (initialized) {
                applyContext(data.context);
                notifyContextUpdated();
            }
        } else if (data.type === 'rpc-result') {
            const pending = pendingRpc.get(data.id);
            if (!pending) return;
            pendingRpc.delete(data.id);
            clearTimeout(pending.timer);
            if (data.ok) pending.resolve(data.result);
            else pending.reject(new Error(typeof data.error === 'string' ? data.error.slice(0, 300) : 'host RPC failed'));
        } else if (data.type === 'event') {
            if (!initialized || typeof data.event !== 'string' || !data.event || data.event.length > 128) return;
            const args = Array.isArray(data.args) ? data.args : [];
            void dispatchHostEvent(data.event, args);
        }
    });
    post({ type: 'hello' });
}
