// Explicit compatibility shim for the /script.js symbols used by supported extensions.
// This is ITavern-authored code, not SillyTavern's script.js, and not general module emulation.
// It reads only the frame-local bridge context and never touches host storage, cookies or network APIs.
const CONTEXT_EVENT = 'itavern-st-context-updated';

function readContext() {
    const api = globalThis.SillyTavern;
    return api && typeof api.getContext === 'function' ? api.getContext() : {};
}

export let name2 = readContext().name2 || '';
export const eventSource = readContext().eventSource;
export const event_types = readContext().event_types || {};

export function saveSettingsDebounced() {
    const save = readContext().saveSettingsDebounced;
    return typeof save === 'function' ? save() : undefined;
}

// ITavern generations use the streaming transport, so the scoped default is true.
// A host snapshot may carry an explicit boolean isStreamingEnabled to override it.
export function isStreamingEnabled() {
    const value = readContext().isStreamingEnabled;
    return typeof value === 'boolean' ? value : true;
}

addEventListener(CONTEXT_EVENT, () => {
    name2 = readContext().name2 || '';
});
