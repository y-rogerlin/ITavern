# Native card runtime: architecture and security

Status: tiers 2–3 are design only; nothing here grants script execution. Tier 1 is implemented; see [SillyTavern semantics](SILLYTAVERN-SEMANTICS.md). No compatibility percentage or real card content is included.

## Trust boundary

HTML, CSS, regex output, lorebook text, scripts and model output are untrusted. Tier 1 renders text and sanitized HTML/CSS. `createCardFrame` strips scripts, event attributes, `style` elements and forms, while accepting inert `data-*`. Shadow DOM isolates styles, not privileges: `data-lt-action` is only a hint; model output carrying one does nothing.

## Tier 2: declarative native actions

The host compiles installed card markup into nodes and a private action plan. Actions are allowlisted JSON, e.g. `{"op":"inc","var":"hp","by":1}`. Ops are `inc`, `dec`, `set`, `choose`, `rollCheck`, `updateText` and presentation-only `showTab`/`toggleDisclosure`. Numbers are finite and bounded; names, options, ranges and lengths come from the plan. Permissions bind to the installed source—card fingerprint, regex-script ID or book entry—and scope/name allowlists. Regex output has no independent authority; it instantiates only that script's authorized plan. Model output and pasted text cannot mint actions.

The host maps compiled control nodes to actions. A shadow-root listener handles trusted `click`, `change` and explicit submit gestures only, resolving controls via `composedPath()`, not `target` or nearest attributes. Controls stay inert until bound; forms remain neutralized. Tabs use host-maintained visibility or native `<details>`, neither granting script access. Views re-render via the deterministic macro engine from an authoritative variable snapshot, never by evaluating expressions.

The backend is authoritative. The client submits an action ID, an idempotency key, the last observed revision and, for `updateText`, a bounded string; targets and operations come from the stored compiled plan. One serialized transaction per chat validates the plan digest and grants, reads current values, atomically read-modify-writes, rolls checks with server-owned RNG, applies effects and increments the revision. The existing ordered variable log and `apply_operations` provide atomic replay and all-or-nothing rollback; increments and rolls need these new primitives, not client-computed writes. Limits remain 256 keys per scope, 32,768 canonical JSON characters per value and 262,144 per scope. Add bounded batch size, text lengths, action rate and execution time. Stale revisions fail with the current snapshot; retries with a used idempotency key return the original result. Chat scope follows the branch; global scope requires separate permission because it crosses chats.

Successful transactions record before-images for undo. Undo is another authorized transaction, refused if a value changed since. It covers action writes, not render-time macro writes unless saved under the same snapshot. This supports reload persistence, concurrent clicks and rollback, not TavernHelper DOM APIs.

## Tier 3: explicit privileged JavaScript

Same-document JavaScript can read host DOM and credentials, call same-origin APIs, forge clicks and exfiltrate data. Closed Shadow DOM and a parent CSP do not contain it. Workers lack DOM and jQuery; Compose cannot provide TavernHelper's browser DOM surface, so DOM/jQuery compatibility requires a real browser engine.

The proposed runtime is a credentialless, separate-origin iframe with `sandbox="allow-scripts"` and no `allow-same-origin`, loading only runtime code and card bytes. A restrictive CSP (`default-src 'none'`, allowing only the runtime's script source) blocks network requests, images, fonts and frames; omitting navigation/popup sandbox flags blocks those. Isolation is browser-enforced and testable, not a consequence of opaque source.

The child talks over a transferred `MessagePort`. Host-minted capability handles live in host-side registries bound to that port/window, mount, card fingerprint and version, granted methods, scope/name prefixes, expiry and quotas. They are authority references, not stored secrets; code can use only what was granted. RPCs: `getChatMessages`, `setChatMessages`, `getVariables`, `updateVariablesWith`, `getLorebookEntries`, `updateLorebookEntries`, `triggerSlash`, `eventOn` and `eventEmit`. Reads are filtered and bounded. Writes validate schema, revision and ownership; `updateVariablesWith` becomes a serializable reducer DSL evaluated by the host, never a transported callback. Lorebook edits are staged and committed per book. `triggerSlash` permits only named safe commands—no scripting, shell, export, configuration or secret-access commands. Events are host-curated, redacted and payload-bounded, never ambient DOM events. Network stays denied; API keys and ambient authentication are never exposed.

Consent is explicit per card fingerprint/version, naming each grant; any byte or version change requires re-consent. Global or per-grant revocation immediately tears down timers, listeners and ports, rejects in-flight calls and survives restart. Logs contain time, fingerprint, method, outcome and counts—not values, message text or credentials. Rate limits cover calls and bytes per method, with a compute watchdog that kills the frame. Before privileged writes, retain versioned, size-capped snapshots of affected chat, variables and books; restore and rollback must be rehearsed. Destructive overwrites still require confirmation.

## Roadmap and decision gates

- **M0 — baseline:** opt-in offline fixtures and a test profile record action constructs and RPC methods exercised. Gate: no raw card content in fixtures or logs.
- **M1 — native actions:** test atomic increments, checks, reload, branch scope, undo conflicts, stale retries, quota rejection and rejection of injected markers. Gate: target interactions complete without JavaScript; otherwise record the gap.
- **M2 — isolated host:** adversarial probes must fail to read host storage, cookies or DOM, or reach a canary server; grants, revocation and restore pass. Gate: independent security review. Without a suitable browser origin, no tier 3 and no worker substitute.
- **M3 — script pilot:** run the user-supplied AutoCardUpdater (reported as 795 KB; not inspected here). Record startup, each RPC allowed or denied, unsupported interfaces, timeouts and manually completed tasks. Gate: publish exact failures; only repeated real task success supports compatibility claims.
- **M4 — rollout:** review denied calls and restore drills before widening access. Any isolation regression disables tier 3 by default.
