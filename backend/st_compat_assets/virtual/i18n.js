// Explicit compatibility shim for the /i18n.js `t` export used by supported extensions.
// This is ITavern-authored code, not SillyTavern's i18n.js, and not general module emulation.
// It performs template interpolation only: no locale negotiation and no SillyTavern translation catalogs are loaded.

export function t(template, ...values) {
    if (typeof template === 'string') return template;
    if (!Array.isArray(template)) return template == null ? '' : String(template);
    let output = '';
    for (let index = 0; index < template.length; index += 1) {
        output += template[index];
        if (index < values.length) output += values[index] == null ? '' : String(values[index]);
    }
    return output;
}
