# Frontend and code-quality audit - ITavern v1.16.0

## Scope and measurements

Read-only review of `src/`, both Vite configs, and the existing prebuilt `dist/` and `plugins/stage/frontend-dist/` at HEAD `7cc8453ff2cbfbf21942249a8c8284607685beb76ab3b09902d357bd977f4d19`. No build or browser tests were run. The artifacts were built at 19:47, one minute before the HEAD commit, and were not rebuilt, so they are evidence of the deployed shape rather than a byte-for-byte reproducibility check.

Counts below are physical lines, UTF-8 bytes, and AST nodes in the TypeScript scripts (both script blocks for multi-script Vue files). "Callables" combines named declarations/methods/accessors with arrows and function expressions; it excludes template handlers and JavaScript embedded in strings. `any` means explicit `AnyKeyword` nodes, not every weakly typed value.

| Area | Lines | Bytes | Callables | Explicit `any` |
|---|---:|---:|---:|---:|
| All executable TS/Vue modules (65 files) | 21,148 | 1,213,178 | 1,725 (875 named + 850 arrows/expressions) | 161 |
| Active/reachable modules (61 files) | 15,948 | - | 1,643 | 160 |
| Prototype-only utility modules (4 files) | 5,200 | 276,985 | 82 | 1 |

The `any` debt is concentrated at data boundaries, not the security parsers: `src/services/api.ts` 19, `src/stores/app.ts` 19, `src/stores/catalog.ts` 19, `src/types.ts` 15, `src/components/chat/ChatBackstage.vue` 11, `src/stores/chat.ts` 8, `src/stores/chatMedia.ts` 8. `safeCardHtml.ts`, `safeCardCss.ts`, `stRegex.ts`, `CardStageProbe.vue`, `CardGenerationBinding.vue`, and `ChatComposer.vue` have zero explicit `any`. Strict mode is on, but `noUnusedLocals` and `noUnusedParameters` are off (`tsconfig.json:17-18`).

| Representative active module | Lines / bytes | Callables | Explicit `any` | Role |
|---|---:|---:|---:|---|
| `src/utils/safeCardHtml.ts` | 1,478 / 55,619 | 67 | 0 | Active sanitizer and closed-shadow card renderer |
| `src/utils/safeCardCss.ts` | 1,037 / 40,792 | 41 | 0 | Active CSS allowlist/tokenizer |
| `src/utils/stRegex.ts` | 1,001 / 37,641 | 62 | 0 | Active display-regex engine; worker wrapper is separate |
| `src/components/plugins/PluginCenter.vue` | 893 / 63,971 | 52 | 1 | Active; about 293 script, 367 template, 227 style lines |
| `src/components/plugins/StCompatWorkspace.vue` | 715 / 31,087 | 67 | 8 | Experimental but mounted when an ST extension is enabled; about 623 script, 53 template, 36 style lines |
| `src/components/settings/CardGenerationBinding.vue` | 518 / 30,926 | 43 | 0 | Active; about 333 script, 43 template, 58 style lines |
| `src/services/api.ts` | 632 / 33,016 | 55 | 19 | Transport plus several card-domain clients |
| `src/stores/chat.ts` | 440 / 23,710 | 77 | 8 | Streaming, persistence, conversation mutations |
| `src/stores/catalog.ts` | 358 / 23,911 | 103 | 19 | Normalizers and catalog commands |
| `src/components/chat/ChatComposer.vue` | 407 / 23,303 | 50 | 0 | Composer, recording, transcription polling |

The largest files are not automatically the worst: the sanitizers and regex engine are substantial because they implement security-sensitive parsers with explicit limits. Splitting those by line count would weaken review visibility. The actionable size problems are the test-only duplicate sanitizer and the number of unrelated responsibilities in `api.ts` and the chat store.

## Production wiring versus prototypes

- **Active core.** `App.vue:11-21` statically imports every workspace except the external stage, which is an iframe when `plugins.stageEnabled` (`App.vue:35-48,142-153`). Rich card HTML is active on the default message path (`MessageContent.vue:9,228-233` -> `SafeCardHtml.vue` -> `safeCardHtml.ts`), alongside the regex worker and `markdown.ts`'s dynamic Shiki import. Card-script consent and generation binding are mounted in `SettingsDrawer.vue:107-109`.
- **Active read-only prototype.** `ScriptTrustSettings.vue:12,394` lazy-loads `CardStageProbe.vue` only for a trusted, globally enabled card. It fetches a lease and snapshot through `api.ts:501-524`, then renders escaped text in a sandboxed opaque-origin iframe using `cardStageDocument.ts`. The built `dist/assets` contains a separate `CardStageProbe` JS/CSS chunk. Neither this probe nor the consent UI executes card scripts.
- **Test-only prototypes: unwired from production, not dead.** `cardStageFacadeDocument.ts` (3,702 lines / 185,929 bytes), `cardStagePopupHtml.ts` (955 / 65,571), `cardStageExecutionDocument.ts` (528 / 24,848), and `vendorJquery.ts` (15 / 637) are imported only by `tools/*card-stage*` and `real-card-*` probes, not by any `src/` module. Scans found no embedded jQuery runtime markers in any of the 332 built JavaScript files; the main bundle also lacked facade packet and execution-document builder markers. Facade lines 753-3702 are mostly one generated HTML/JS template string containing 164 textual named function declarations; the TypeScript AST sees only 16 callables in that file, and none of that embedded runtime is type-checked. `cardStagePopupHtml.ts:4-7,82,955` deliberately duplicates the active sanitizer policy as a serialized closure. This is a parallel security surface outside TypeScript checking waiting for future wiring, not currently shipped behavior.

## P1 - fix before treating the frontend as robust

### P1-1. Microphone capture survives unmount and double activation

`ChatComposer.vue:135-183` has no pending guard around `await navigator.mediaDevices.getUserMedia(...)` at line 143. `onBeforeUnmount` (`:256-259`) can only stop the recorder and tracks already stored. If permission resolves after navigation, or two clicks enter before `recording` becomes true, the late continuation assigns a new stream/recorder and calls `rec.start()` with `discardOnStop=false` even though the component is gone. The orphaned recorder and microphone tracks are no longer referenced by `stopMic` and can persist until reload.

**Targeted fix:** set a synchronous `micPending` guard before awaiting; use an activation generation plus a mounted check and stop tracks immediately if stale. On unmount invalidate the generation before calling `stopMic`. Add a delayed-permission test covering navigate-away and double-click.

### P1-2. Send/regenerate are not exclusive across preflight awaits

`sendMessage` checks only `streamingId` (`chat.ts:199-201`), but that flag is not set until `runStream` (`:138-145`), after awaited message persistence (`:217`), context refresh (`:228`), optional image submission (`:237`), and the call itself (`:242`). The composer remains enabled because `canSend` also tests only `isStreaming` (`ChatComposer.vue:18,353-354`), and Enter calls `manualSend` directly (`:298`). Two rapid sends persist two user messages; both then start generation, overwrite the single `streamAbort` (`chat.ts:143,186`), and orphan the first controller. Sequences assigned locally at `:232` can also collide with the second persisted user message. Regenerate/continue have the same check-then-await hole.

**Targeted fix:** claim an operation token synchronously before the first await, covering all three entry points; use it for button disabling and reject re-entry inside `runStream`. Never overwrite a live controller. Test double-clicks while persistence/context are delayed.

### P1-3. Background auto-media is submitted against the wrong active session

When the user switches away during generation, `persistFinished` correctly saves to the origin cache, but `runStream` still calls `maybeAutoMedia(origin.sid, target)` (`chat.ts:190`). Both automatic submissions omit `sessionId` (`:127,131`). `chatMedia.submit` then falls back to the currently active session (`chatMedia.ts:92-100`), so the old message id is sent with the new session id. The backend requires that message to belong to that session (`backend/chat_media.py:203-209`) and returns 404, so enabled auto-illustration/auto-narration is silently lost or reported as a misleading error in the new conversation. After those failures, `maybeAutoMedia` still calls `refresh(originSid)` (`chat.ts:134`), which uses the shared token and can schedule polling for the old sid (`chatMedia.ts:56-70`), disrupting the visible session's polling.

**Targeted fix:** pass explicit `sessionId: origin.sid` to both auto submissions and make background submission require an explicit session rather than inferring one from activity. Keep polling/token state per session; a background refresh must not invalidate or schedule the visible session. Test switching sessions while a reply settles with automation enabled.

### P1-4. A truncated model stream can be saved as a completed reply

`streamChat` skips malformed data lines (`api.ts:133`), marks `finished` only on `ev.done` (`:229`), but after EOF calls `onDone({})` even when `finished` is false (`:236`). `runStream` supplies no `onDone` (`chat.ts:166-170`) and always reaches `persistFinished` (`:188-190`); only thrown errors or abort set `stopped`. Therefore a clean early EOF is persisted and displayed as a normal complete answer. The error path also collapses every failure into `stopped=true` (`:171-177`), so an upstream failure is saved with the same status as an intentional user stop. The startup NDJSON reader is stricter (`api.ts:125-156`); chat SSE is not.

**Targeted fix:** require an explicit terminal event, reject premature EOF and malformed-only streams with a typed `ApiError`, and model completion as `complete | user_aborted | failed` rather than one `stopped` bit. Persist a failed partial explicitly as partial, not complete or user-stopped.

### P1-5. Provider secrets remain readable in the live browser page

This is not an import leak: the static graph contains only browser packages, with no environment/server imports or hard-coded key patterns. The raw jQuery `?raw` import is prototype-only and absent from every built JS file. The exposure is runtime wiring. The provider API returns decrypted `apiKey` values (`backend/main.py:661-662`, `backend/database/repo.py:937-940`), the frontend stores them in Pinia (`types.ts:26`, `settings.ts:51,75-76,134`), and `main.ts:34-36` publishes the entire settings store on `window.__itavern`. Model editing copies the raw key into plain-text inputs (`ModelsPanel.vue:66,156,194`). Any same-origin script, including the unsandboxed stage iframe (`App.vue:143-151`), can read that global; the inputs also invite shoulder-surfing. The explicit "include secrets" backup checkbox (`SettingsDrawer.vue:48,69-72,134`) is an informed action and a separate concern.

**Targeted fix:** make keys write-only from the browser. Return masked metadata plus `hasApiKey`; send a replacement key only when edited; test saved providers by id on the server. Remove store objects from the production global (or expose only a secret-free dev facade), and use password inputs with an explicit reveal control. Verify no key material is serialized into debug globals, props, or snapshots.

## P2 - targeted maintainability, lifecycle, and UX work

### P2-1. Dispose of prototype code and the retired stage-settings layer explicitly

The 5,200 prototype-only lines are 24.6% of measured frontend lines. `cardStagePopupHtml` duplicates sanitizers used by real cards; facade embeds an untyped runtime; tests import source through a custom transpile path. Keeping this inside the shipping `src/` tree makes it look supported and lets policy fixes diverge. Meanwhile the old in-core stage settings are definitely unwired: `App.vue:88-89` and `SettingsDrawer.vue:22-23` say the stage belongs to the external plugin, yet `settings.ts:16-45,56-99,111-115,231-238` still builds, hydrates, merges, and saves `StageSettings`; no component reads it. `styles.css:477-746` retains roughly 270 lines of retired `.v-stage-*` workspace CSS, with further legacy selectors at `:762-768,789-799`.

**Targeted fix:** product-decide the facade experiment. If it remains, move the generated runtime and duplicate popup sanitizer into a separately versioned experimental package/generator with its own typecheck and policy-conformance tests; do not ship it incrementally through core `src/`. Remove the unused stage slice and CSS from core after confirming no persisted compatibility need. Delete the active Probe's stale lifecycle claims as part of that cleanup: `CardStageProbe.vue:371` says no revoke route exists while `:205-211` calls one.

### P2-2. Close the active probe's lease lifecycle gaps

`requestClose` waits for the revoke network call before emitting close (`CardStageProbe.vue:205-211`), so with a stalled server a single close request leaves the modal open despite the promised immediate unmount; only a second close attempt returns early because the first call already cleared `leaseToken`. Closing while `issueCardStageLease` is pending discards the eventual token at `:167-168` without revoking it; reload/session change clears `leaseToken` at `:145-150` without revoking the previous lease. Current generic API calls have no timeout or abort signal (`api.ts:52-62,511-516`).

**Targeted fix:** emit close and tear down locally first, then revoke with a short bounded best-effort request. Accept an `AbortSignal`, revoke a late-issued lease if its run became stale, and explicitly release the old lease before reload or session replacement.

### P2-3. Failed writes and partial writes are not consistently surfaced

Scheduled appearance saves call `saveNow().catch(...)` with an empty handler (`settings.ts:106-119`); memory settings use the same pattern (`:116-119,240-243`). A 403, validation failure, or lost connection leaves the UI looking saved. Only explicit appearance actions call `saveNow` with error feedback (`AppearanceView.vue:112`). Media settings are three independent PATCHes (`chatMedia.ts:81-91`, `ChatBackstage.vue:78-87`): if the second or third fails, earlier slices remain committed while the user sees one generic failure and the form is not reconciled. Generic `api()`/`uploadFiles` also have no timeout or caller cancellation.

**Targeted fix:** return/display debounced-save failures and reconcile with server state on failure; make related media settings one atomic server operation or report committed slices accurately. Add optional `AbortSignal`/timeout support to the transport for cancellable writes, without blindly retrying non-idempotent requests.

### P2-4. Several "latest wins" guards are missing or too coarse

`catalog.searchMemory` has only a boolean, no query token or abort (`catalog.ts:351-355`); Enter bypasses the disabled button (`MemoryView.vue:33-36,108-109`), so earlier responses can overwrite later hits and the first completion clears `memorySearching` while another request is pending. `session.loadLatest` checks only `activeId === sid` (`session.ts:82-105`), so an A -> B -> A switch allows the first A response to overwrite the newer A load. Production code already demonstrates better patterns: sequence guards in `plugins.ts:193-223`, token/active checks in `chatMedia.ts`, and `alive` plus per-resource tokens in `CardGenerationBinding.vue:37-41,164-248`. `MessageContent.vue:63,140-204` correctly rejects stale renders with `requestId`, though it does not cancel the underlying worker.

**Targeted fix:** give memory search, message loading, and context refresh generation tokens scoped to the resource (and session for loading), with optional abort. Keep prior results until the newest request succeeds; clear busy only for the owning request. This is more reliable than adding another global flag.

### P2-5. Accessibility is good on touch sizing but incomplete on hidden focus and modal focus

- At `<=1180px`, the conversation sidebar is only translated off-screen (`styles.css:349-352`) while still mounted (`ChatView.vue:196-220`). Its buttons remain tabbable and exposed to assistive technology when closed; the normal mobile trigger at `:228` lacks `aria-expanded`/`aria-controls`, unlike the fullscreen trigger at `:227`.
- Settings, chat backstage, session settings, memory-note, command palette, and the probe declare modal dialog semantics, but none traps focus or restores it to the trigger. Among these, `CardStageProbe.vue:272-277` and the command palette (`CommandPalette.vue:95`) move initial focus. Escape is centralized only for command palette/settings/chat backstage (`App.vue:64-75`); session settings (`ChatView.vue:271-273`) and new-note (`MemoryView.vue:174-177`) have no Escape path.
- Strengths: mobile rules provide 48px touch targets, safe-area padding, stacked workspaces, horizontal table/tab scrolling, explicit labels/focus-visible outlines on custom icon controls, and reduced-motion handling for the main cursor/sidebar (`styles.css:398-401,849-922`). Coverage of new animations is inconsistent, e.g. `ChatBackstage.vue:323` pulsing has no reduced-motion override.

**Targeted fix:** use `inert` plus `aria-hidden` (or conditional mounting) on the closed sidebar and expose its expanded state. Introduce one small shared dialog behavior/composable for focus entry, trap, Escape, background inertness, and focus return, applied to the existing modal surfaces. Extend reduced-motion rules to every newly added infinite animation.

### P2-6. Initial bundle cost is hidden by raised Vite warnings

`vite.config.ts:15-20` raises `chunkSizeWarningLimit` to 1600 KB; `vite.plugin.config.ts:14-19` raises it to 2000 KB. Measured existing core output: main JS 739,837 bytes (238,029 gzip / 197,153 brotli), main CSS 285,164 bytes (48,134 gzip), plus a 13,366-byte lazy probe chunk. All 334 JS/CSS assets total 11.68 MB raw; 328 grammar-like chunks account for 10.57 MB and are dynamic, not an upfront download. The separate stage build has 418,872-byte JS (145,718 gzip) and 310,391-byte CSS (53,067 gzip), 331 assets totaling 11.36 MB raw. There are no `.map` files in either dist. Shiki is already loaded on demand (`markdown.ts:49-55`); the core problem is that every workspace and its component CSS enters the initial graph through static imports in `App.vue:11-21`.

**Targeted fix:** restore a meaningful warning threshold and budget main JS/CSS gzip in CI. Lazily import only heavy non-chat workspaces/panels on first use, keeping the chat shell, composer, message renderer, and critical CSS eager. Do not mechanically split the sanitizers, regex engine, or store modules.

### P2-7. API module combines transport with unrelated domain state machines

`api.ts` is only 632 lines, but callables and `any` are concentrated there: generic fetch/CSRF/JSON at `:34-63`, startup NDJSON at `:87-163`, chat SSE at `:181-237`, declarative card widgets at `:239-261`, regex trust/cache/inflight tokens at `:263-430`, script consent at `:432-499`, stage leases at `:501-524`, and generation binding/usage at `:526-632`. Strong runtime DTO checks in the card-generation functions coexist with `parseJson<any>` and untyped NDJSON/SSE events. This is a boundary monolith rather than a reason to split by arbitrary line count.

**Targeted fix:** keep one low-level transport (optionally wrapping errors with server `code`), and extract cohesive typed domain clients for regex trust, card consent/stage lease, and generation binding/quota. That also gives cancellation and request-sequence handling one clear owner per domain. No transport rewrite is needed to address the P1 stream bug.

## Recommended order

1. Fix microphone cancellation and make send/regenerate ownership synchronous (P1-1, P1-2).
2. Propagate origin session identity through background media and enforce stream completion (P1-3, P1-4).
3. Stop returning raw provider keys to page state; remove the production debug global (P1-5).
4. Decide the prototype's release boundary and remove dead legacy stage settings/CSS (P2-1, P2-2).
5. Add focused regression tests for these lifecycle paths, then address write error reporting, request ordering, modal/sidebar accessibility, and initial-load budgeting. No existing test result is claimed by this static audit.
