# Card compatibility status (v1.11.0)

This matrix records what is wired into the running product. A passing pure module is not counted as a user-facing feature until its runtime path is tested.

| Area | Runtime status | Evidence / remaining gap |
|---|---|---|
| Per-card regex trust | **Implemented** | Settings → 功能开关 → 角色卡兼容; default off; explicit confirmation; SHA-256 rule fingerprint; changes/re-import revoke; raw/derived versions separate. |
| Display regex (AI output) | **Implemented** | Trusted rules only, Worker per-rule timeout, zero-based depth, bounds inclusive; timeout/error falls back to raw with warning. Real card static panel smoke passed. |
| Prompt regex | **Implemented with limits** | Prompt-only and ordinary rules on outgoing copy; placement 1/2; zero-based depth; display-only skipped. `substituteRegex` modes 0/1/2 and static macro expansion in pattern/replacement/captures/trim are implemented; dynamic/random/time/variable/setter macros stay literal. Test-only unsupported flags are skipped and reported. |
| Regex plain replacement semantics | **Implemented** | Literal replacement strings only; `{{match}}`/$0, captures, named groups, capture trim; JS functions never executed. Bounded replacement cap raised to 262,144 for real full-page templates. |
| Scoped rich HTML/CSS | **Implemented** | Closed inert Shadow DOM; allowlisted sanitizer; scripts/handlers/SVG/MathML/frames/remote images/fonts/CSS URLs blocked; native controls inert. Not arbitrary CSS/HTML fidelity. |
| Streaming | **Partial** | Partial stream is never regex-transformed; after completion Worker runs. Real long streaming under trusted rules not fully exercised. |
| Macro engine | **Implemented with limits** | Bounded eval-free parser; identity fields, persona, conditionals, random/pick/roll, time/date, text controls and chat/global variables. Prompt fields, worldbook and depth prompts use engine. Stored history is not macro-expanded on sends. `pick` hash is stable but not byte-identical to upstream seedrandom. |
| Macro persistence | **Implemented** | Additive `session_variables`/`global_variables`; ordered set/delete operations persisted atomically after context build; next turn reads; session isolation and raw non-mutation tested. Not an arbitrary scripting VM. |
| Worldbook persistence + runtime | **Implemented with limits** | Raw entry JSON additive/backfill; advanced engine wired to structured, plain and fallback prompt builds. Unsupported: generation triggers, char/persona/tag filters, `@@activate`, worldbook regex pipeline. |
| Timed worldbook effects | **Partial** | Per-session sticky/cooldown/delay with reset guards; branches do not inherit timed effects. Not fully upstream-equivalent across every swipe/edit/branch. |
| `depth_prompt` | **Implemented** | V3 extension prompt/depth/role injected on history copy after macro render; empty prompt injects nothing. |
| V3 metadata | **Read-only exposed** | `nickname`, bounded `talkativeness`, `groupOnlyGreetings` exposed; group greetings excluded from solo swipes. Group-reply probability behaviour not implemented in classic solo chat. |
| Embedded scripts / TavernHelper | **Not executed** | Import warns with count/bytes. Arbitrary JS needs a separately consented privileged runtime; deterministic regex does not execute it. Opt-in declarative widgets now support set/inc/delete/roll, text bindings, form models and restricted show/hide conditions. Scripts are not automatically rewritten.
| Declarative card widgets | **Implemented** | Validated atomic session-variable set/inc/delete/roll, server echo text bindings, per-card lock/rollback; text/textarea/number/range/checkbox/radio/select model binding; restricted show-if/hide-if comparisons. No arbitrary expressions. True V3 card does not yet use these attributes. | |
| Real V3 card | **Partial compatibility** | Local validation-only `蛊真人 v3.0` (SHA-256 a2eeefb7…61d2): 11/11 isolated smoke checks. Static welcome page renders ~949×2680 in closed Shadow DOM; prompt-only rules apply at depth; revoke restores raw. ~795KB TavernHelper bundle, inline interaction scripts, remote fonts/icons, clipped layout and inert controls mean it is NOT fully playable. Card content is not redistributed. |
| Native Android / Windows clients | **Scaffold only** | Debug Compose APK and desktop app image were built in a separate exploratory track; Chaquopy offline backend, Python sidecar packaging, EXE installer and full native UI remain unfinished and are not part of this release. |

## Canonical references

- [Upstream semantics snapshot](SILLYTAVERN-SEMANTICS.md) — pinned to SillyTavern `ee4bd4fd7bca…`.
- [Native interaction runtime boundary](NATIVE-CARD-RUNTIME.md) — three tiers and security gates.
- [v1.7.0](../../docs/releases/v1.7.0.md) — trusted regex and rich renderer.
- [v1.8.0](../../docs/releases/v1.8.0.md) — worldbook runtime, depth prompt, variables.
- [v1.8.1](../../docs/releases/v1.8.1.md) — honest import review.
- [v1.8.2](../../docs/releases/v1.8.2.md) — V3 metadata and runtime boundary.

## Compatibility stop conditions

1. No raw third-party JavaScript runs in the host page, app cookie origin, Python process with secrets, or native clients.
2. Prompt-affecting regex requires explicit per-card trust and fingerprint match.
3. Script-driven interactions are not called compatible until a real pinned bundle completes documented actions through a separately approved capability layer.
4. Native clients must pass the same rule/state contract tests before claiming parity.

## v1.11.0 addendum

- Storage/engine/UI substituteRegex modes and static secondary macros are implemented and tested; dynamic macros remain literal.
- The privileged JavaScript runtime is **not implemented**. Before building it, the product owner must approve its origin, network policy, exposed host RPCs, revocation UX, storage and incident handling. Until then, existing TavernHelper cards receive static/prompt compatibility only.

## v1.14.0 addendum

- Read-only Card Stage host snapshot/lease backend exists, authenticated and fail-closed; no stage UI or script runtime consumes it yet.
- Privileged scripts remain disabled; consent `active` is not execution.

## v1.15.0 addendum

- A real read-only isolated Card Stage probe consumes leases/snapshots under explicit global+card consent. Still no third-party or card JavaScript executed. Closing does not server-revoke; leases use short TTL.

### v1.15.1 correction

Closing the preview now explicitly best-effort revokes the lease through authenticated host API; TTL stays as fallback on network failure.

### v1.16.0

- Host-only lease-gated runtime bundle reader exists for enabled helper scripts; no execution/loading into stage yet, inline scripts excluded pending separate permission.

### v1.16.0 follow-up: isolated execution transport proof (not shipped UI)

- New `cardStageExecutionDocument.ts` transports authorized synthetic scripts only inside opaque-origin iframe via nonce-checked postMessage and `script.textContent`; strict CSP remains. Real Edge proof 8/8: two probes execute, disabled source absent, errors isolated, wrong nonce ignored, parent/global/storage/cookie blocked, no external requests, host removes unacknowledged iframe.
- **Not mounted in production UI and not TavernHelper compatible.** No ST/TavernHelper API, event bus, DOM adapter, host write commands or generation bridge exist yet. Frame ack probes are self-reported; host-side assertions supplement them.

### v1.16.0 follow-up: isolated window facade experiment (not shipped UI)

- Facade prototype wraps only transported code in opaque iframe with shadow `window/parent/top/self/globalThis`, bounded per-frame memory Storage, blocked IndexedDB, local frame document. Synthetic Edge proof 7/7: native parent/storage/cookie remain blocked, host DOM unchanged, eval blocked, wrong nonce ignored.
- Real local V3 diagnostic advanced from native cross-origin SecurityError to `ReferenceError: $ is not defined` at 7764:3. No jQuery/TavernHelper API/stub or production execution. Facade is compatibility shadowing, not a new security boundary; document.body.ownerDocument.defaultView remains native frame window.

### v1.16.0 follow-up: real jQuery 3.7.1 in facade prototype (not shipped UI)

- Pinned MIT jquery@3.7.1 raw vendor loaded once frame-locally before wrapped scripts; `$`/`jQuery` selectors, events and ready callback work inside opaque stage. Synthetic Edge proof 7/7; production bundle contains no facade bootstrap or vendor markers.
- One local real-card run: top-level synchronous script completed (`1/1 executed, 0 failed, 93ms`), original hash unchanged. This does NOT prove async timer/event behavior, TavernHelper APIs, UI updates or playability; no runtime execution is mounted.

### v1.16.0 follow-up: bounded async telemetry (prototype only)

- Facade emits four cumulative telemetry samples after immediate ACK; synthetic async proof 5/5 and original facade proof 7/7. Reports sanitized error/rejection categories, timer counts, DOM deltas/mutations and global-presence names; never raw messages/stacks/card text/source.
- Real local card one run: ACK 92ms, 1/1 scripts executed, jQuery ready, four samples to ~3s. Errors/rejections 0; two timers scheduled and fired; DOM stayed 42 elements and mutations 0 (text delta only bootstrap labels); TavernHelper and helper globals absent, script referenced none. Interpretation: script exits quietly without host integration; this is NOT a functioning card runtime or playable UI.

### v1.16.0 follow-up: TavernHelper observation facade (prototype only)

- In-frame eventSource/on/once/emit/remove and read/API call telemetry added; unavailable host helpers reject explicitly without calling host/network. Synthetic proof 7/7; existing facade7/7 and async5/5.
- Real local card ~3s telemetry: 5 event registrations (chat_id_changed,generation_ended,generation_after_commands,message_deleted,message_swiped), DOM created inside frame (+1 element/+984 text/13 mutations), six helper calls all rejected (getLastMessageId×3, getChatMessages×3), three unhandled rejections attributed to getLastMessageId. Next required step: supply read-only chat data from the already-issued snapshot via controlled bridge. Still no production execution or playability claim.

### v1.16.0 follow-up: snapshot-backed chat reads in facade (prototype only)

- Authorization snapshot read model feeds getLastMessageId/getChatMessages with cloned bounded messages. Critical semantic fix: getLastMessageId is synchronous like upstream; returning a Promise produced `[object Promise]` range. Literal `${lastMessageId}` template placeholder is normalized without interpolation by host.
- Synthetic chat-read proof 7/7. Real local diagnostic: getLastMessageId 3/3 succeeded; getChatMessages('0-0') 3/3 succeeded returning one message each; zero errors/rejections; DOM unchanged beyond initial 43 elements. Script now awaits host lifecycle events; no generation API invoked yet. Prototype only, production unchanged.

### v1.16.0 follow-up: host lifecycle event into facade (prototype only)

- Nonce-authenticated host lifecycle messages restricted to chat_id_changed + bounded primitive args emit into frame-local bus. Synthetic proof 6/6; invalid deliveries ignored, callback errors captured, host untouched.
- Real local card after one chat_id_changed: event accepted/emitted once, five active listeners retained, read API calls 6→10 all succeeded (getLastMessageId/getChatMessages), zero errors/rejections/network/dialogs. DOM stayed 43 elements/+984 text; timers 50 scheduled/49 fired/1 pending. Script entered polling/waiting; no new rendered panel and no generate APIs yet. Prototype only, prod unchanged.

### v1.16.0 follow-up: generation lifecycle notifications diagnostic only

- Host event allowlist expands to chat_id_changed, generation_ended, generation_after_commands with nonce + bounded primitives. New gen-ended synthetic proof 6/6, lifecycle6/6.
- Real local runs delivering generation_ended and optionally generation_after_commands (empty args, no model output): 2/3 events accepted, all gates pass, reads still exactly10 succeeded; zero errors/network/dialogs, no generate calls, DOM unchanged at43 elements. Synthetic lifecycle alone does not advance card logic; needs genuine host flags/message state and more missing APIs. Prototype only, prod unchanged.

### v1.16.0 follow-up: versioned read-only chat mirror updates (prototype only)

- Nonce-authenticated `itavern-stage-chat-update` atomically replaces frozen frame-local read model only for strictly increasing revision; bounded 512 messages/4MiB total text, rejects malformed/stale updates. Synthetic proof7/7; existing read/lifecycle/facade suites pass.
- Real local run: initial rev1 then host rev2 adding synthetic assistant message accepted once. Polling switched to getChatMessages range0-1 returning two messages each; 10 calls succeeded, zero errors/rejections/network/dialogs. No getVariables calls, no generate calls, DOM still43 elements and no post-update growth. Reading new data alone does not activate the card interface. Prototype only, prod unchanged.

### v1.16.0 follow-up: structural telemetry corrects earlier UI interpretation

- Earlier element +1 was only a non-rendered `<script>` inserted under head, not card UI. Visible body remains stage plus baseline scripts; no ST selector roots, shadow roots or custom elements.
- Script adds window names AutoCardUpdaterAPI, ACU_Visualizer_Refresh and uscript bridge markers. Timers are one-shot only: scheduled51/fired50/pending1, delay buckets mostly 50ms plus6 up to2000ms; final pending one in<=2000 and burst polling drains. No intervals or cleared timers.
- Therefore current prototype registers polling/bridge scaffolding only and waits on host initialization. Zero generated UI or interactive card surface; next investigate facade property reads/init predicates rather than counting DOM nodes. Diagnostic only, not production.

### 2026-12-29 clean-room upstream research and read tracing

- Upstream review: TavernHelper docs list script/events, variables, worldbooks, chat messages, generation, regex, presets, characters, audio and Slash commands. JS-Slash-Runner is PolyForm Noncommercial 1.0.0; do not copy implementation. See UPSTREAM-RESEARCH.md.
- Real-card one run with value-free read trace: ACK1/1, 0 errors,10/10 helper calls success,5 active listeners, revision2 delivered; still no visible UI. 180 reads/42 unique names/23 undefined reads across10 names. Missing reads include window.saveSettings x2, saveSettingsDebounced x2, toastr x1, bridge marker/original helper probes and jQuery feature probes. No single missing read conclusively blocks startup; bridge installed then polls.
- Important type correction: SillyTavern.chat/chatId undefined properties currently yield callable stubs, so scripts' typeof/function checks can pass without real host data. Replace these with accurate typed projections rather than generic function fallback before broader runtime work.

### 2026-12-29 typed host projections in prototype

- Unknown SillyTavern properties now return undefined, not callable stubs. Accurate fresh read-only projections for chat, chatId, characters, groups, extensionSettings, chatMetadata, getCurrentChatId and minimal getContext. saveSettings/saveSettingsDebounced/toastr are frame-local only (`persisted:false`); debounce50ms cancels/coalesces; no raw arguments logged.
- All 11 card-stage synthetic E2ES pass; TH facade11/11, readtrace7/7, chat-read7/7, lifecycle6/6, update7/7, facade7/7. Typecheck/build pass.
- Real card one run: ACK1/1, errors0,96ms. 21 helper calls,16 success,5 rejected: getLastMessageId8/8, getChatMessages8/8 (16 rows), getCurrentCharPrimaryLorebook0/5 unavailable (2 unhandled rejections). Typed reads: SillyTavern.chat objectx16, chatId stringx3, characters objectx1; saveSettingsDebounced readx4 but calls0; toastr objectx1 and one success call; settings persisted:false. Timers80 scheduled/77 fired/3 pending. DOM +2 are style and script in head, mutations14, visible card UI none. Missing reads also SillyTavern.Chatx2,this_chidx1,bridge markers/jQuery internals.
- Next implement typed read-only getCurrentCharPrimaryLorebook -> associated book name and read-only getLorebookEntries for that book, then observe UI again.

### 2026-12-29 read-only primary lorebook projections in prototype

- getCurrentCharPrimaryLorebook returns synchronous string|null per upstream typings; getLorebookEntries(name) returns Promise of fresh sanitized safefield entry clones. Only books in current-role snapshot accessible; invalid/missing names reject via structured code. No host write.
- Synthetic lorebook test passed, TH facade11/11, build passed. Real card temp run: one book 148/148 entries (not truncated); ACK1/1 errors0; all50 helper calls success: primary16/16, entries16/16, lastId9/9, getChatMessages9/9 (18 rows), zero unhandled rejections. Timers165 scheduled/158 fired/7 pending no intervals; DOM44 vs42 baseline only head style+script, mutations14, no visible selectors/shadow roots/custom elements. Data reads are no longer the blocker; UI still does not render.

### 2026-12-29 ST-shaped frame skeleton unlocks first real visible UI (prototype only)

- Frame now renders empty unique ST-style roots before stage baseline: #sheld,#chat,#form_sheld,#send_form,#leftSendForm,#send_textarea,#rightSendForm,#movingDivs,#movingDivsInner,#top-settings-holder,#top-bar,#extensionsMenu. No fake messages or host references; placeholder form inert and neutralized.
- Synthetic suites: new DOM skeleton5/5 and all12 card-stage suites pass; typecheck/build pass.
- Real local-card run: ACK1/1 errors0; helper50/50 success (primary16,entries16,lastId9,getChatMessages9 returning18 rows); lifecycle delivered2, chat revision2 applied. Body children7, added6, all12 skeleton selectors present. Card mounted visible extensions-menu entry: div#guzhenren_v90-extensions-menu-container.extension_container.interactable with item div#guzhenren_v90-menu-item.list-group-item.flex-container.flexGap5.interactable, icon and label span. No #chat_history/.mes or main ACU panel appeared. First visible card-originated UI, NOT full playability.

### 2026-12-29 real card menu click diagnostic (prototype only)

- Probe extends Playwright trusted click on visible div#guzhenren_v90-menu-item after ACK. Click dispatched in12ms; target visible484x22. Transient mutations27->39, added17->24, removed6->9, attribute changes9; net DOM61 elements and body children7 unchanged at +7/+268/+772/+2511ms. Final .popup/.drawer/dialog/[role=dialog]/#ACU*/iframe/.mes/#chat_history all absent. #guzhenren*3 matched (2 rendered), extensions menu remains visible.
- One click-triggered unhandled rejection sanitized TypeError(null-property-read,undefined)x1; no window errors/dialogs; zero generateRaw/rejected helper calls after click. Newly missing reads: SillyTavern.POPUP_TYPE, SillyTavern.callGenericPopup, SillyTavern.this_chid. Final missing names11; timers6 pending no intervals. Real UI entry clickable but main panel not opening; next implement typed popup/character context APIs and inspect remaining null-read site.

### 2026-12-29 frame-local ST popups unlock real card DISPLAY dialog (prototype only)

- Verified upstream contract callGenericPopup(content,type,inputValue,popupOptions); POPUP_TYPE TEXT1 CONFIRM2 INPUT3 DISPLAY4 CROP5; POPUP_RESULT also exposed frozen; this_chid is string "0" or undefined. Exposed SillyTavern.* and getContext only. Safe frame-local dialog using textContent; CROP explicitly rejects. Values for TEXT/CONFIRM/INPUT/DISPLAY follow upstream; no host DOM/popup.
- Synthetic popup suite11/11 plus six existing facade suites pass; typecheck/build pass.
- Real local card run: menu click succeeds, callGenericPopup recorded once with4 typed args, visible frame-local dialog.popup DISPLAY 440x185 role=dialog, literal text length97889, zero child elements, no OK/cancel/input. Probe does not auto-dismiss. Zero errors/unhandled rejections; POPUP_TYPE/callGenericPopup/this_chid now resolve. No identifiable ACU panel (#ACU*0); final missing reads8 include SillyTavern.Chat,jQuery internals,bridge markers. Still not playable; next inspect why it shows a long DISPLAY popup and respond via frame-local close/Escape if safe.

### 2026-12-29 real DISPLAY popup classified as HTML source shown literally (prototype only)

- Frame-local safe textContent correctly blocked scripts, but card passes html-like ~97,889-char/1,426-line payload to DISPLAY. Structure: first nonempty line begins with HTML tag; keywords ACU200,更新24,设置21,数据库8,error2; markdown0. This is card markup rendered as literal text, not an error stack.
- One trusted Escape closes dialog within10ms; at274/768/2519ms DOM stable62 elements/39 rendered; removed4 rendered nodes, no new panel/generation; returns to pre-click UI. Zero errors, helper51 success after click, no rejected calls. Missing reads8 only jQuery probes higher.
- Next: support sanitized, style-scoped HTML rendering inside frame-local popup (no scripts/handlers/external URLs), then retry real menu click. Do not log/copy popup content.

### 2026-12-29 real card HTML popup rendered as styled static UI in opaque stage (prototype only)

- Added src/utils/cardStagePopupHtml.ts and frame-local rendering for html-like TEXT/DISPLAY. Closed Shadow DOM, sanitized allowed structure/CSS; scripts/iframes/SVG removed with content, handlers stripped, remote images/links blocked, dangerous CSS (@import,url(),expression,behavior,fixed/sticky) removed. Controls inert at this stage.
- Synthetic popup suite13/13, existing facade7/7/update7/7 pass; typecheck/build pass.
- Real local-card run: ACK1/1 errors0; trusted menu click succeeded (12ms). Visible dialog.popup.popup-html478x306 open; mode closed-shadow, htmlRendered true; host444x1888 scrollable with495 elements,1 style block,115 CSS rules,470 inline styles retained,8 declarations dropped,3 elements removed, text length23606, truncatedfalse. Facade attempts1/htmlRendered1/textFallbacks0/renderErrors0. No auto-Escape; DOM stable over2.5s; zero errors/unhandled rejections. No main ACU panel (#ACU*0); only styled popup UI visible. Next test actual button/control actions with controlled host RPC, not fake clickability.

### 2026-12-29 popup interaction gap identified: closed Shadow DOM blocks card's own event delegation (prototype only)

- Raw DISPLAY payload:97889chars,0 scripts(inline/external),0 on* attrs,0 SVG/images/anchors/forms;61 buttons,55 inputs,9 selects,5 textareas,1 style115 rules. Sanitizer kept495 elements/115 rules/0 rules dropped/8 declarations dropped/3 removed inputs (not scripts). Note inline style telemetry double-counted across passes; raw style attrs237.
- Playwright CSS only saw outer close button; frame CDP piercing found62 buttons(1 close+61 content,10 visible) and66 inputs. Trusted click on visible `.acu-tab-button.active`(111x36) at8ms: popup and closed shadow unchanged over2.5s, DOM/text deltas0, errors0, helper reads already polling before click/all50 successful, no generation/mutation/network. Thus interaction is inert because card event listeners in frame cannot see closed-shadow nodes, not because markup lacks controls.
- Next prototype: render already-sanitized inert static markup into frame-local light DOM (opaque iframe remains security boundary) so the card's own parent script can bind delegated events; scope CSS and contain overflow within popup, maintain host isolation. Then trust-click tabs/inputs again.

### 2026-12-29 frame-local light DOM restores real card event delegation (prototype only)

- Sanitized HTML renders under per-popup #itavern-stage-popup-content-N .lts-card-root in the already opaque iframe. Author CSS selectors scoped; html/body/:root map root; @keyframes/@import dropped. Scripts/iframes/SVG/on*/external/dangerous CSS still removed. Controls live natively; native/keyboard input works. Pinned jQuery find/contains patch unwraps facade document Proxy to enable real $(document).on delegation. Host styles untouched.
- Synthetic popup13/13 and facade7/7 pass; typecheck/build pass.
- Real local card run: menu click then trusted click .acu-tab-button.active inside live root. Handler executed: root +355 elements,+139 visible,+16627 text chars;141 visible nodes added,2 removed; shapes b/tr/td/span; checkbox false->true; inputs value length0->3/1/1; changes by~815ms; dialog remained open. 57 helper calls since click:50 success,7 rejected (getCharLorebooks3,getLorebooks4);2 unhandled rejections both getCharLorebooks; errors0. getVariables/replaceVariables/updateVariablesWith not yet called. Timers322 scheduled/313 fired/9 pending. Next implement getLorebooks/getCharLorebooks projections then continue UI interaction toward save/generation.

### 2026-12-29 read-only lorebook name APIs; real card renders second view (prototype only)

- Added synchronous TavernHelper/bare getLorebooks and getCharLorebooks returning fresh plain values from snapshot names. getCharLorebooks supports typed optional {name,type} only for current character. No write APIs or extra aliases. Snapshot projection names currently lack explicit primary/additional binding; primary inferred first non-empty (real card has one).
- Names E2E, lorebook-read, TH facade11/11, typecheck/build pass.
- Real run: getLorebooks7/7 success 0args; getCharLorebooks3/3 success object args; facade total68 calls,67 success,0 rejected/threw,1 pending is still-open callGenericPopup. Errors/unhandled rejections0. No variable API read/invoked, no failed helpers. First trusted active-tab click popup root496->1729 elements, rendered91->230, text length23606->76753 = card rendered another content view. A second inactive tab click dispatched once but probe frame DOM reads returned null before/after, so no reliable second delta; do not claim verified. Next fix Playwright frame handle for light DOM light popup and test more tabs/settings controls toward actual save action and missing variable APIs.

### 2026-12-29 fresh-frame probe verifies three live ACU tabs; per-click telemetry window now limiting (prototype only)

- Reacquire frame each sample avoids stale handle after light DOM. Three trusted locator clicks on `.acu-tab-button` succeed without frame navigation; no extra non-tab buttons or confirmations clicked; dialog stays open.
- Tab1 active: root496->1728 elements,rendered90->229,text23606->76753 chars,controls66->408,checkboxes6->11,checked0->9;141 added visible peak. Tab2: active moves and stays; elements1728 unchanged,rendered229->116,text+16,height+47;101 added visible peak incl prompt-segment textareas/selects/buttons. Tab3: active moves consistently; elements/text unchanged,rendered116->60,height-1416; config/API controls visible. Card UI is now rendering and switching real views in opaque sandbox.
- Limitation: per-click facade attribution unavailable because epochs stored null (1e9 sanitizer drops epoch ms), and final fixed telemetry at~3s precedes later clicks. Cumulative since-ACK only:68 helpers,67 success,0 rejected/threw, no confirmed getVariables. Do not infer absence after final sample. Next extend bounded on-demand telemetry or heartbeat tied to click windows; then exercise settings/input/save to reach variable RPC. Still no persistence/generation/host write claim.

### 2026-12-29 on-demand telemetry attributes real tab clicks; second tab requires model generation (prototype only)

- Nonce-bound postMessage request `itavern-stage-telemetry-request` returns fresh bounded cumulative snapshot (valid requests cap32,max seq36); wrong nonce/type/extra fields/source ignored; no raw args/values. Synthetic new suite4/4, async5/5; typecheck/build pass.
- Real run per-click: active tab delta35 helpers all success (getCharLorebooks3,getLorebooks7,getLorebookEntries13,getLastMessageId3,getChatMessages3,getCurrentCharPrimaryLorebook6); DOM elements565->1798,+1233,text+53147,mutations+101,timeouts+9. No variable APIs. Second tab delta3: getCharLorebooks+1 success,getLorebookEntries+1 success, **TavernHelper.generateRaw +1 rejected**; zero unhandled errors; DOM same element count,text+16,mutations+8,timeouts-6. Probe safely skipped third tab once rejected generation call. No real model request, credentials, streaming or persistence occurred.
- Next real milestone is a host-owned generation gateway for TavernHelper.generateRaw: pick explicit saved model configuration, filtered minimal request prompts, ledger/budget/timeout/cancel, no keys or arbitrary baseURL in iframe. Only after that test further settings/save path.

### 2026-12-29 host-owned generation gateway core implemented (backend only, not wired)

- New backend/card_stage_generation.py with GenerationGateway(invoke,on_ledger,default_budget,clock): host opens opaque lease from TrustedContext(session_id,character_id,HostBinding); generate validates untrusted payload, enforces budgets and invokes host callback with (GenerationRequest,HostBinding,cancel_event). HostBinding policy is checked but actual saved-config resolution/attestation belongs to future integration.
- Payload object exactly one prompt or messages; roles user/assistant only, system rejected. Sensitive overrides (URL/key/model/headers/etc) rejected; benign unknown fields ignored/counted. Normalizes sampling whitelist. Defaults: concurrency1,calls8,input chars200000,output tokens4096,lease lifetime300s,call deadline120s. Errors/timeouts/cancellations keep reserved budget; text only sanitized result, UUID call id. Ledger hashes lease id, stores no raw prompts/credentials.
- Tests backend.test_card_stage_generation24/24 mock-only incl errors/timeouts/cancel/revoke/concurrency stress; existing card-stage gateway+bundle39 passed. NOT wired HTTP or iframe; unary only, no streaming, no persistence to chat_model_calls yet, no real model invocation. Next adapt trusted config binding and HTTP/lease auth then sandbox RPC.

### 2026-12-29 generation gateway wired to authenticated host HTTP and ledger (backend; iframe still rejected)

- POST /api/card-stage/generate requires normal host auth/CSRF + X-Card-Stage-Lease, raw generateRaw payload only. POST/GET /api/card-stage/generation-binding manage explicit saved chat config binding at settings.cardStage.scriptGenerationConfigId; never falls back to active/default. Missing binding409 generation_not_configured; deleted/invalid/non-chat/unresolvable409 generation_unavailable; forbidden overrides400.
- Host invoker uses model_runtime synchronous non-streaming invoke_chat via card_stage_generation_http service; per-stage lease budgets in process; result only callId/status/text/finishReason/usage/durationMs/sanitized error. chat_model_calls rows mode=card_stage actual bound config/provider/preset/model tokens latency status, no raw token/prompt/credential. Revoke/expiry/config-delete hooks drop mappings. Generic settings writes cannot modify cardStage directly.
- Tests new18/18 repeated; related125 passed; full package-aware backend discovery515/515 passed. Along the way fixed real legacy migration bug: init_db pre-added title_locked so Repo._migrate_session_titles skipped; now idempotent, preserves already role-named rows, resets only provable old auto titles. Title migration suite passes.
- Gaps: no UI for binding, no iframe RPC or streaming yet; budgets are in-memory per process and reset on new lease/rebind/restart; structural config unavailable checks only (no per-config disabled flag). Not deployed production in this round.

### 2026-12-29 durable SQLite generation budget primitives (not wired to gateway yet)

- New backend/card_stage_budget.py: additive card_stage_usage and reservations tables; per trusted character/day or lifetime counters. reserve() under BEGIN IMMEDIATE atomically checks and upfront charges calls,input_chars,max_output_tokens; settle() exactly-once converts reservation into actual output committed; errors caller settles full reservation; abandonment stays reserved fail-closed. Get_usage snapshots. No raw prompts/lease tokens. Supports existing transactions via SAVEPOINT.
- Tests backend.test_card_stage_budget27/27 (20-thread contention exact10 admitted, concurrent input/call limits, concurrent exactly-once settle, restart persistence, new-day/lifetime isolation, lowered limits, overshoot fail-closed, transaction commit/rollback).
- NOT yet wired into card_stage_generation or HTTP, so current deployed/unmounted gateway still uses in-memory budgets. Next integrate reserve/settle around host invoker using actual SQLite and error/overshoot tests; add binding UI before any production enablement.

### 2026-12-29 durable SQLite budgets enforced in host generation gateway (backend only)

- Gateway optional durable_budget replaces local call/input/output quotas; concurrency/deadline/expiry/cancellation remain in process. Reserve after lease,binding,payload validation but before invoker. Denials429 call/input/output_budget_exhausted + rejected ledger. Success positive completion tokens settle actual incl overshoot; errors/timeouts/cancel/local concurrency refusal/zero-missing usage settle full reservation. Reserve failure503 budget_unavailable; settle failure503 accounting_error discards text/keeps hold/reserved and logs only type.
- GET /api/card-stage/generation-usage requires host auth, optional characterId or lease header; returns day,calls,inputChars,outputTokens,limits. Defaults/day/character:8 calls,200000 input chars,4096 output tokens. Env overrides LIN_TAVERN_CARD_GEN_DAILY_CALLS/_INPUT_CHARS/_OUTPUT_TOKENS validated/clamped. Constructor injectable limits/clock.
- Tests gateway29+HTTP29+durable27=85 passed in24.3s; includes restart persistence, usage auth/shape, all quotas, overshoot, failures/timeouts, concurrent requests, UTC rollover, raised limits, accounting-store failures. No full-backend suite rerun; no commit/deploy before this commit. Still no UI binding, no iframe RPC, no streaming; not enabled production.

### 2026-12-29 explicit generation-model binding UI (tested, not deployed)

- Settings → 功能开关 → 卡片脚本新增 CardGenerationBinding section. API wrappers only expose safe saved chat config id/name/model/provider. User must explicitly select and save; no default/auto binding. Shared-global scope labeled 全局绑定·受信卡共用; per-character UTC daily remaining usage. Global script switch off shows warning but allows pre-binding; binding never enables execution. Clear sends null; configured-but-unavailable after config deletion; 404 hides editing; errors sanitized.
- Real Edge E2E9/9: no auto-binding, invalid/nonchat excluded, no secrets in DOM, persist reload, seed usage remaining correct, unavailable state, clear persist, concise errors/legacy hidden. Typecheck/build passed. Existing script consent E2E not rerun.
- Not deployed production; iframe→host generate RPC still absent, so real card generation remains rejected. Also included previously omitted backend/test_card_stage_generation.py expanded durable tests; no runtime difference.

### 2026-12-29 grant-gated generateRaw RPC prototype (not wired to real backend/UI)

- Facade generateRaw stays unavailable unless parent sends nonce-bound `itavern-stage-generation-grant` enabled. Frame validates plain serializable request, forwards only whitelist prompt/messages/params via `itavern-stage-generation-request` with request ID, never host URL/key. Host `itavern-stage-generation-response` matched by nonce+ID; statuses ok/error/cancelled/timeout/budget normalized, replies text-only bounded. Pending/total request limits, cancellation/timeout, revocation; diagnostics no prompt/reply content.
- Synthetic RPC10/10, TH facade11/11, typecheck/build pass. Confirms concurrency ID matching, whitelist filtering, bad nonce/ID ignore, oversize/nonstring reject, normalized errors/timeouts/cancel/budget, bounds.
- Real card one run: probe sent grant accepted; handler invoked TavernHelper.generateRaw once with one object argument; frame rejected locally `invalidArguments=1`; host observed0 requests/0 responses; no model call/errors. Actual options keys lie outside narrow allowlist. Next add privacy-safe option-key counter (names only) and allow only documented needed keys, then rerun synthetic host response to see handler continuation. This RPC is prototype-only and calls no real model.

### 2026-12-29 real generateRaw options shape captured safely: ordered_prompts[] + should_stream

- Added bounded value-free rejection diagnostics (reason code plus safe own enumerable key names/coarse kinds, sensitive-name filter, accessors not invoked/cap40). Host sanitizer allowlists reasons/names/kinds only. Synthetic RPC11/11, typecheck/build pass.
- Real one run reproduced local invalidArguments; host0 requests/responses. Rejection unsupportedKeyName:ordered_prompts. Keys: ordered_prompts(array), should_stream(boolean), own key count2. No values/card text logged. Do not have evidence yet of array element shapes; next inspect element kinds/keys safely, then normalize only prompt roles/content to backend prompt/messages and pass should_stream as requested flag (current backend is unary; must not claim streaming). Whitelist remains closed until verified.

### 2026-12-29 ordered_prompts normalized to messages; real payload exceeds tentative content bound

- Frame accepts ordered_prompts(array of plain {role,content}) + optional boolean should_stream, preserving order roles system|user|assistant; rejects invalid shape/roles/extra keys with value-free diagnostics. should_stream never forwarded (host unary only). Gateway now accepts card-supplied system role but still rejects tool/developer/etc; synthetic upstream confirms exact ordered messages and no secret leakage. Tentative frame content cap aligned to gateway16000 chars/message,total64000 after real rejection.
- Checks: backend gateway+HTTP58/58, synthetic RPC14/14 incl exact message roles, should_stream ignored, invalid role/extra rejects, canaries absent. Typecheck/build pass. Stabilized existing concurrency-test wait race.
- Real single run: card one generateRaw call; host requests0/responses0; helper rejected1 success0; frame reason invalidValue:content; keys ordered_prompts(array length10) + should_stream bool, all elements role/content strings. At run cap was tentatively12000; later aligned16000 without rerunning. If a message exceeds16000 or total64000 still rejects. Next expose per-message coarse length buckets only (not content), then decide documented safe max/gateway limit; do not log prompt text.

### 2026-12-29 real card generateRaw RPC succeeds with synthetic host replies (prototype only)

- Added content-length-only diagnostics buckets; fixed both facade and host sanitizers (earlier discrepancy was internal second sanitizer dropping field, not protocol). Real 10 prompts buckets:9 messages <=10000 chars; one long prompt in>56000..<=64000 chars. No content logged.
- Raised finite trusted bounds: frame/gateway per-message16000->65536 chars; total64000->131072; max32 messages. Daily durable input budget stays200000 chars and output token limits unchanged. Gateway/HTTP/durable85 tests pass; synthetic RPC14/14 incl oversize tests updated.
- REAL local-card run after build: grant accepted. Host received4 generation requests, each only key messages; first3 metadata:10 messages roles system,user,assistant,user,assistant,user,assistant,assistant,user,assistant; total chars71152. Probe deliberately answered3 synthetic strings,left1 unanswered over its max3 cap. Frame:requests3,succeeded3,rejected0,invalidArguments0,hostErrors0,budgetExceeded0,timeouts0,cancelled0; helper generateRaw count3,succeeded3,rejected0,threw0. windowErrors/unhandledRejections0. Fourth request remained pending due probe response cap, not an observed card error.
- No real model/network call; values are synthetic host strings ignored only for observing Promise continuation. Variable APIs still not invoked/read; no save/persistence claim. Next wire this RPC host side to actual local-mock HTTP gateway, not synthetic reply, with card handler parse result.

### v1.17.0 release boundary

All experiments above (facade/popup/RPC/generation HTTP) are frozen and not part of the server release: backend/main.py defaults to the v1.16.0 stable baseline plus only verified SSE EOF fix; default frontend build has no facade/RPC/generation binding markers. Experimental generation tests moved under experiments/card-stage-generation/tests and are not part of default unittest discovery. Do not describe any of these prototypes as shipped or playable.

