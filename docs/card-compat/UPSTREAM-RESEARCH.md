# TavernHelper / AutoCardUpdater compatibility research

Date: 2026-12-29. Sources are public upstream information, not instructions for this repository.

## Upstream findings

- **JS-Slash-Runner / TavernHelper**: <https://github.com/N0VI028/JS-Slash-Runner>, default branch `main`, about 1573 stars at inspection. License is **PolyForm Noncommercial 1.0.0** (GitHub API reports `NOASSERTION`; the project's documentation homepage explicitly names PolyForm Noncommercial 1.0.0). Do not copy its implementation into ITavern without a separate licensing decision. Independent compatibility implementation from public documentation and observed API calls is the safe engineering path.
- **Official docs**: <https://n0vi028.github.io/JS-Slash-Runner-Doc/> and docs repository `N0VI028/JS-Slash-Runner-Doc` (132 files). Topics include variables (get/replace/register schemas), worldbooks, messages, character cards, presets, regex, events, prompt injection, generation requests, audio, third-party libraries, Slash commands and extension APIs.
- **AutoCardUpdater**: public repository `1830488003/AutoCardUpdaterExtension` is not proof of the exact generator of every bundled `tavern_helper` script. The real local card wrapped a much larger compiled ACU bundle. No explicit license was reported by the repository API; never vendor that code. Treat the card's script as proprietary user-supplied data used only as a local compatibility test fixture.
- **Runtime contract**: these are page/extension scripts, not a small utility library. Real playability depends on the combination of DOM, events, data stores and generation hooks, not simply defining global function names.

## Clean-room API inventory by need

| Capability | Typical API family | Risk | Runtime owner |
|---|---|---|---|
| Event lifecycle | `eventOn`, `eventOnce`, `eventEmit`, `eventRemoveListener`; ST event names | low read, possible loops | fixed frame event bus, host forwards committed events |
| Chat read | `getLastMessageId`, `getChatMessages`, current swipe | read-only | snapshot + versioned mirrors already prototyped |
| Variables | `getVariables`, `replaceVariables`, MVU stat data | medium writes | frame read cache; host transactional variable RPC with revision/idempotency |
| Worldbooks | `getLorebookEntries`, `getLorebooks`, `getWorldbookNames` | read medium, write high | host read projection first; writes later via optimistic concurrency and audit |
| Messages | create/update/delete/format message, set chat messages | high | validated host commands only; raw/derived storage separation |
| Generation | `generate`, `generateRaw`, custom API, stop, streaming events | costs money / prompt injection | explicit user grant, model config chosen by host, budget/ledger/cancel |
| UI | DOM roots, iframes, style sandbox, input/button events | DOM clobbering / exfiltration | frame-local only, no host DOM, no arbitrary parent access |
| Settings/personas/presets | extension settings, personas, presets | write high | namespaced settings; persona/preset changes separately authorized |
| Audio | BGM/SFX playback | low | frame-local or explicit host media command with user gesture |
| Slash commands / other extensions | SlashCommandParser, triggerSlash, arbitrary plugin API | very high | not generic passthrough; whitelist specific semantic commands |

## Architecture decision

Use an independently authored **Stage Host Facade** in the opaque sandbox, with a fixed, versioned RPC protocol to ITavern. No upstream bundle is embedded in the application. Third-party scripts stay data under their own per-card consent; no raw network, host DOM, cookies, credentials, Node/Python privileges, arbitrary eval bridge or host `postMessage` are exposed.

The binding should be authored explicitly, not by adding fields to `window` until scripts stop throwing. A useful runtime must let the script:

1. initialize after events/provider readiness;
2. read chat/variables/worldbooks through a coherent immutable view with revision;
3. render into its own shadow/iframe zone with compatible DOM and jQuery available locally;
4. submit validated intent (write variable/message/worldbook/generate) to host;
5. receive accepted/rejected outcome with new revision and rollback/error information;
6. be stopped on revocation, with all leases/timers/queued commands cancelled.

## Next diagnostic before implementing broad APIs

The real-card prototype currently executes without errors and polls, but adds only an inert injected `<script>` and no visible UI. It reads chat successfully and registers no unsupported method calls. The init guard therefore likely depends on a property existence/value check, event availability/order, or provider readiness rather than an immediate function call.

Instrument the facade with **property-read tracing** limited to allowlisted TavernHelper/SillyTavern/companion global names. Record only identifier names and value kinds (never values or chat contents), then correlate reads before and after lifecycle events. Use that to implement the actual missing capability, not guessed APIs. Do not turn tracing into a data exfiltration path or write permission.

## Delivery gates

- Synthetic contract tests for each API, including invalid types, revisions, concurrency and cancellation.
- Real-card diagnostic reports aggregate counts/error categories only; never copy card text or proprietary script into repository, logs, screenshots or docs.
- A capability is **not playable** until the actual card renders its own visible interactive controls and a defined action produces a durable host-side result after refresh.
- Host data writes and model generation only open after explicit per-card privilege consent, fingerprint invalidation, bounded quotas, idempotency, and stop/rollback tests.
