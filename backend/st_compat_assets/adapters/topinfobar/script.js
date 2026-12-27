// Profile-scoped first-party virtual exports for the audited TopInfoBar adapter only.
// Not SillyTavern's script.js and not general module emulation. Host reads go through the narrow frame RPC.
function rpc(action, payload) {
    const bridge = globalThis.__ITA_ST_COMPAT_RPC__;
    if (!bridge || typeof bridge.call !== 'function') return Promise.reject(new Error('host RPC unavailable'));
    return bridge.call(action, payload || {});
}

function context() {
    const api = globalThis.SillyTavern;
    return api && typeof api.getContext === 'function' ? api.getContext() : {};
}

export let name2 = context().name2 || '';
export const eventSource = context().eventSource;
export const event_types = context().event_types || {};
export function saveSettingsDebounced() {
    const fn = context().saveSettingsDebounced;
    return typeof fn === 'function' ? fn() : undefined;
}
export function isStreamingEnabled() {
    const value = context().isStreamingEnabled;
    return typeof value === 'boolean' ? value : true;
}
addEventListener('itavern-st-context-updated', () => { name2 = context().name2 || ''; });

export const animation_duration = 80;
export const animation_easing = 'ease';
export function getGeneratingApi() { return 'openai'; }

export async function getPastCharacterChats() {
    try {
        const result = await rpc('chats.list', {});
        return Array.isArray(result?.chats) ? result.chats : [];
    } catch {
        return [];
    }
}
