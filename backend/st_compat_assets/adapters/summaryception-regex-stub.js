// Explicit probe stub for the Summaryception UI-only adapter.
// The official bundle tries to import SillyTavern's regex engine from two absolute URLs. Those probes are mapped
// here by a frame-scoped import map; this module deliberately exports no getRegexedString, so the extension
// falls back to its own "regex engine not found" warning instead of producing failed network requests.
export const __itavernSummaryceptionRegexStub = true;
