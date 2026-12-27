// Profile-scoped first-party virtual exports for the audited TopInfoBar adapter only.
// ITavern has no ST group chats; the audited helpers stay empty.
const CONTEXT_EVENT = 'itavern-st-context-updated';
function readContext() {
    const api = globalThis.SillyTavern;
    return api && typeof api.getContext === 'function' ? api.getContext() : {};
}
export let selected_group = readContext().groupId ?? null;
addEventListener(CONTEXT_EVENT, () => { selected_group = readContext().groupId ?? null; });
export async function getGroupPastChats() { return []; }
