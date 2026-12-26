// Explicit compatibility shim for the /group-chats.js symbol used by supported extensions.
// This is ITavern-authored code, not SillyTavern's group-chats.js, and not general module emulation.
const CONTEXT_EVENT = 'itavern-st-context-updated';

function readContext() {
    const api = globalThis.SillyTavern;
    return api && typeof api.getContext === 'function' ? api.getContext() : {};
}

export let selected_group = readContext().groupId ?? null;

addEventListener(CONTEXT_EVENT, () => {
    selected_group = readContext().groupId ?? null;
});
