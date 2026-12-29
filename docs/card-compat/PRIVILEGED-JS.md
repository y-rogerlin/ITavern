# Privileged card JavaScript: a hosted card-stage architecture

Status: design only. Nothing here is implemented or authorizes execution today. This refines the tier-3 proposal in [the native runtime design](NATIVE-CARD-RUNTIME.md); no card script was read or copied for it.

## Decision

Give a card its own browser surface inside ITavern, not access to ITavern's page. The first-party **Card Stage runtime** renders a small SillyTavern-shaped transcript inside an isolated iframe or embedded WebView. Trusted card code runs there, manipulates that DOM freely, and reaches ITavern only through a versioned Host API. The host retains model calls, storage, generation and authority.

Two profiles implement this:

- **Isolated**, the default privileged profile: an opaque-origin iframe with `sandbox="allow-scripts"` and no `allow-same-origin`; no ambient browser storage or network. The runtime supplies persistent, namespaced storage and assets through the host. This works in an ordinary browser without a new domain.
- **Connected**, only if compatibility evidence requires real browser storage or direct third-party requests: a distinct, per-card HTTPS origin, or an isolated browser profile in a packaged WebView. Card code may use real origin storage and an explicitly granted network allowlist. It still cannot reach the app's DOM or use its cookies. This profile needs deployment work and stronger consent.

Keep declarative card actions as the default for cards that can use them and as the native no-WebView fallback. Do not offer a same-origin script mode.

## Why privilege and fidelity are separate

The reported card needs both authority (TavernHelper calls) and a particular environment (jQuery selectors such as `.mes`, event handlers, browser storage). A same-origin iframe with `allow-scripts allow-same-origin` supplies authority but not that environment. It can read `parent.document`, borrow the app's fetch, call authenticated endpoints, remove its own sandbox and change the UI. A CSP on the child does not restrict its access to the parent. A sandbox is a browser flag, not a token that can be scoped to individual APIs. Combining those two flags is effectively installing an extension into the app page and should be described that way. It is not a useful containment option, and it still does not provide a TavernHelper DOM.

An opaque sandbox does separate the page, but browser storage APIs then fail. An iframe on another path is same-origin; another port is another origin but cookies are scoped by host, not port. A subdomain or distinct hostname is needed for storage isolation. Host-only app cookies do not follow a subdomain; never use `Domain` cookies. A sibling origin is still same-site, so the backend must reject its exact `Origin`; SameSite alone is not protection.

| Option | What it gives | Why it is not the primary runtime |
|---|---|---|
| A. In-page iframe | Fastest access to existing app state | Same-origin is full trust without ST DOM. Cross-origin requires the same Stage DOM and bridge as below. |
| B. QuickJS/GraalJS in a worker | Interruptible computation, no ambient browser authority | No layout, CSS, jQuery or Web APIs. A shim large enough for this card becomes a second browser; native reuse still needs that shim. |
| C. Embedded SillyTavern | Closest upstream environment | AGPL and source obligations need legal review; a second authenticated app, updater and process to secure; duplicated secrets and chat state; a Node application is heavy offline native baggage. A user-run external ST could be a reference oracle, not the shipped runtime. |
| D. Declarative native actions | Deterministic, reviewable, portable to native UI | Suitable for new cards, but the real card does not emit these attributes. Arbitrary bundles cannot be converted automatically. |

## The stage and its host

```text
ITavern chrome / Vue transcript (trusted)     native host services
                 |                                   |
       authenticated typed commands        model gateway, SQLite, assets
                 +-------- Host broker --------------+
                                ^  MessagePort or native WebView bridge
                 +--------------+------------------+
                 |  Card Stage (opaque or card origin) |
                 |  jQuery + ST-shaped DOM + TH shim  |
                 |  installed card code, inert markup |
                 +------------------------------------+
```

When a card is running, one runtime instance owns a stage region for that character and chat; it replaces the normal transcript there. The host still owns the composer, navigation, settings, trust dialogs and notifications. Those are never in the stage document. A stage holds the card definition, selected persona, a read-only view of the current branch's messages and presentation-ready content. The runtime builds `.mes`-like nodes, handles local DOM changes and runs jQuery against them. Local DOM edits are presentation only. Sending a message, changing a stored message or advancing a turn is an RPC followed by a new host view.

This DOM adapter is real work: the runtime must provide the selectors, attributes, events and ordering that the card uses, and omit unsafe/unneeded ST globals. It is scoped from observed calls, not a blanket copy of SillyTavern's DOM. DOM state cannot be the canonical chat. Streaming drafts may be painted from host events, but a reload rebuilds them from committed messages. Only one runtime per chat serializes actions and makes event order meaningful.

The runtime ships versioned, first-party JavaScript with a pinned jQuery. Card bytes are loaded separately as code. HTML from the model, a matched regex capture or a user paste is inserted inert. Installed regex rules may contribute an inline script only when that script is invariant template code. A script containing captures or macros is generated code: it needs a separate, visibly flagged “model-derived code” grant because a model reply can then cause privileged calls. The host must never automatically execute scripts merely because they appeared in rendered output. Card code that deliberately calls `eval` on model text creates the same risk and must be disclosed; no bridge can prevent it.

## Authority through typed commands

The bootstrap receives a random, per-mount capability handle and a `MessagePort` (or the equivalent native envelope). The host registry binds it to the card fingerprint, runtime version, chat and lease epoch. The handle selects what is permitted; it is not a password for ITavern's HTTP API. Every request has an operation ID, bounded JSON arguments, an expected resource revision and a deadline. Results and events are bounded and schema-checked. The runtime has no generic fetch, SQL, filesystem, process, settings or credential call.

| Domain | First slice | Contract |
|---|---|---|
| Chat | `getChatMessages`, field-level edits, append and delete | Current branch and card only. Return stable message IDs and swipes, not database rows. Every edit is revision-checked. |
| Variables | Read, compare-and-set patches, serializable updates | Existing per-chat/global scopes and ordered operations. Chat scope is default; global scope is a separate grant. Run the script's closure in the runtime, then submit its effect. Never transport a callback for the host to evaluate. |
| Lorebook | `getLorebookEntries`, staged entry edits and commit | Linked book by default; other books and global edits need their own grant. Stage the book, commit atomically, report conflicts. |
| Generation | Typed generation and slash-command requests | `/send`, `/pass`, `/trigger`, stop and a small proven allowlist, parsed and executed as host actions. Split pipes and validate all of them before running any. No raw slash interpreter, provider credentials, model settings or arbitrary tool calls. |
| Events | `eventOn`, `eventOnce`, removal, custom emits | Host-curated lifecycle events with monotonic sequence numbers: mount, committed chat/turn changes, generation start/end, variable/book changes. Emits stay inside that card's runtime. No ambient DOM events. |
| Storage and assets | Namespaced key/value storage; card images/fonts | Bounded values, server-side per fingerprint. Archive assets become short-lived blob/data URLs. No pass-through URL proxy. |

Async RPC alone breaks synchronous APIs such as settings reads and `localStorage`. Before card scripts run, the host hydrates a snapshot of granted chat data, variables and card storage. Synchronous getters read that snapshot, and local writes update a write-through overlay so the script sees its own changes. Mutations still complete asynchronously. On reconnect the host replaces the overlay with authoritative state and reports rejected or conflicting local writes; unacknowledged writes are not promises of durability. Real `localStorage` belongs only to the Connected profile. IndexedDB, service workers and extension installation are outside the first slice.

ITavern remains authoritative under a backend command gateway. Match the existing variable operation log where it fits; add message and book transactions rather than making the client assemble writes. Commit with idempotency and compare-and-set, then emit each event once. Normal edits inside a grant run without repeated prompts, or the card is not playable. Whole-book replacement, branch/chat deletion, global resets and similar irreversible actions require a host dialog that the stage cannot draw or click. Retain versioned, size-capped before-images and offer a revision-aware restore. Revocation increments the lease epoch: dispatch and commit both check it, queued calls fail and the frame is discarded. Already committed writes and already dispatched model work cannot be undone by revocation.

## Network, storage and process limits

Isolated mode blocks exfiltration with browser policy: a response CSP with `default-src 'none'`, only runtime/card script and local blob/data assets permitted, `connect-src 'none'`, and no frames, objects or forms. Sandbox flags omit popups, top navigation, downloads and forms. Remove WebRTC entry points as well; CSP does not cover everything they can do. Test with a canary listener rather than trusting the policy list. Native hosts must also deny requests at the engine/profile layer.

Connected mode is for cards whose real task fails under that policy. Use a distinct hostname per installed card, such as an operator-configured wildcard-DNS/wildcard-TLS card domain; a packaged app can instead use a separate WebView profile. Local loopback hostnames work only where the browser resolves them and must be tested. Give each card its own real storage so cards cannot read each other's settings. Permit only declared network destinations where the WebView can enforce that; otherwise label it unrestricted internet access. It can still send abroad anything it was shown. The profile grants no ITavern cookies, parent DOM or API relay.

Compute is the weak point of a browser iframe. Card code can block its renderer or consume memory. A timer in the runtime cannot interrupt a synchronous loop. Cross-origin site isolation often places the stage in another process, making removal effective, but ordinary web deployment cannot promise preemption. Packaged WebView profiles are the point where a stopped runtime can reliably be killed. RPC quotas, generation budgets and a stop button are required in both; they are not CPU sandboxes.

## Consent and evidence

Enable privileged execution from a separate card action, not regex trust. Show the fingerprint, script sources and capabilities in plain language: read this card's chat and persona; edit messages/variables; rewrite the linked book; trigger replies that may cost model credit; direct network access if Connected. Every code, fingerprint, grant or relevant runtime-contract change revokes the grant and asks again. A persistent badge identifies the active card and exposes Stop and Revoke. Capability handles, keys and provider configuration never enter the runtime. Diagnostics keep counts, method names, revisions, timings and error codes locally; omit message text, values, prompts and script source by default. Even Isolated cards can alter granted data, spend credit through generation and include chat text in a model request. Consent is informed use, not proof of safety.

Implement in gates: first the backend command gateway and revision tests; then the opaque stage with core reads, events and a read-only probe of the real user-supplied card; then guarded writes, generation quotas, snapshots and restore; only then inline-script and Connected cases justified by recorded failures. Native/offline work reuses the runtime bundle, DOM adapter and command protocol inside WebView2/Android WebView, with native services behind the bridge and bundled assets. It does not make arbitrary browser code runnable in Compose, and cards using Connected network access are not offline-capable. Reuse of real-card fixtures is local and pinned by hash; repository tests use synthetic probes and report aggregate calls, not card content.
