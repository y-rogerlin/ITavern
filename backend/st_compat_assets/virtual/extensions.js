// Explicit compatibility shim for the /extensions.js symbol used by supported extensions.
// This is ITavern-authored code, not SillyTavern's extensions.js, and not general module emulation.
export const extension_settings = (() => {
    const context = globalThis.SillyTavern && typeof globalThis.SillyTavern.getContext === 'function'
        ? globalThis.SillyTavern.getContext()
        : {};
    return context.extensionSettings || context.extension_settings || {};
})();
