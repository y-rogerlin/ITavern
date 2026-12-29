# SillyTavern semantics for card compatibility

Verified 2026-12-29 against upstream `release` at `ee4bd4fd7bcafc58e35bbad0df2af8b8498859e4`. **[S]** upstream source inspected (high confidence at snapshot); **[D]** official docs; **[I]** inference/gap.

## 1. Regex scripts

**[S]** [engine.js](https://github.com/SillyTavern/SillyTavern/blob/ee4bd4fd7bcafc58e35bbad0df2af8b8498859e4/public/scripts/extensions/regex/engine.js), [utils.js](https://github.com/SillyTavern/SillyTavern/blob/ee4bd4fd7bcafc58e35bbad0df2af8b8498859e4/public/scripts/utils.js).

`placement[]`: `0` MD_DISPLAY (deprecated), `1` USER_INPUT, `2` AI_OUTPUT, `3` SLASH_COMMAND, `4` reserved legacy, `5` WORLD_INFO, `6` REASONING. Runs only if placement matches and `disabled` is falsy; empty input/findRegex, disabled extension, invalid regex, or disabled-command invocation is a no-op.

Order: **global (`settings` regex) → scoped (`data.extensions.regex_scripts`, avatar allowlisted) → preset (API/preset allowlisted)**; array order within each list; each output feeds the next script. Embedded scripts are not auto-trusted; import needs an explicit trust decision.

```js
getRegexedString(raw, placement, {isMarkdown, isPrompt, isEdit, depth}) {
  if (typeof raw !== "string") return "";
  if (extensionDisabled || !raw || placement === undefined) return raw;
  for (const s of allowedScripts /* global, scoped, preset */) {
    if (!((s.markdownOnly && isMarkdown) || (s.promptOnly && isPrompt) ||
      (!s.markdownOnly && !s.promptOnly && !isMarkdown && !isPrompt))) continue;
    if (isEdit && !s.runOnEdit) continue;
    if (typeof depth === "number") {
      if (!isNaN(s.minDepth) && s.minDepth !== null && s.minDepth >= -1 && depth < s.minDepth) continue;
      if (!isNaN(s.maxDepth) && s.maxDepth !== null && s.maxDepth >= 0 && depth > s.maxDepth) continue;
    }
    if (s.placement.includes(placement)) raw = runRegexScript(s, raw, {characterOverride});
  }
  return raw;
}
```

Bounds are **inclusive**. Depth is zero-based from newest to oldest; absent/non-number depth bypasses filtering. Prompt depth is `includedMessages.length - index - 1`; the prefix extended on Continue has depth `-1`. Display counts visible non-system messages after the current one. `minDepth:0` includes newest, `maxDepth:0` only depth 0, `minDepth:-1` has no lower bound. Generated output/swipes get an ordinary ingestion pass without depth filtering. Edit calls omit markdown/prompt flags, so only ordinary scripts run, gated by `runOnEdit`.

| markdownOnly | promptOnly | Stored JSONL | Effect |
|---|---|---|---|
| false | false | changed on ingestion | Shared baseline; not rerun in prompt/display passes |
| true | false | unchanged | Display only (`isMarkdown`) |
| false | true | unchanged | Outgoing prompt only (`isPrompt`) |
| true | true | unchanged | Both, applied independently |

**[S]** Replacement:

```js
if (!s || !!s.disabled || !s.findRegex || !raw) return raw;
src = Number(s.substituteRegex) === 1 ? substituteParamsExtended(s.findRegex)
    : Number(s.substituteRegex) === 2 ? substituteParamsExtended(s.findRegex, {}, sanitizeRegexMacro)
    : s.findRegex;                              // 0 and unknown values use raw
re = compile(src); if (!re) return raw;
return raw.replace(re, (...args) => {
  let tpl = s.replaceString.replace(/{{match}}/gi, "$0");
  tpl = tpl.replaceAll(/\$(\d+)|\$<([^>]+)>/g, (_, n, name) => {
    let m = n ? args[Number(n)] : args.at(-1)?.[name];
    if (!m) return "";
    for (const trim of s.trimStrings)
      m = m.replaceAll(substituteParams(trim, {name2Override: characterOverride}), "");
    return m;
  });
  return substituteParams(tpl);
});
```

- `{{match}}` (case-insensitive) aliases full match `$0`; `$1…` numbered captures; `$<name>` named captures. Missing/unmatched captures return `""`; other JS replacement shorthands stay literal. Only captures are trimmed: each `trimStrings` item is macro-expanded, then removed literally from capture values. Replacement/captures are finally macro-expanded.
- `substituteRegex`: `0` none; `1` raw macro expansion in `findRegex`; `2` same with regex metacharacters/control characters escaped. Missing/unknown acts as raw.
- [regexFromString](https://github.com/SillyTavern/SillyTavern/blob/ee4bd4fd7bcafc58e35bbad0df2af8b8498859e4/public/scripts/utils.js) parses `/pat/flags` using delimiter capture `(\/?)(.+)\1([a-z]*)`. Allowed non-duplicate flags: `gmixXsuUAJ`; invalid flags fall back to `RegExp(input)` (**whole input as pattern, no flags**); compile failure → undefined/no-op. Usually usable: `g,i,m,s,u`; legacy `x,X,U,A,J` may fail. `y,d,v` are not recognized as flags. Native `String.replace`: `g` replaces all non-overlapping matches, otherwise first only; output is not rescanned by the same script.
- `replaceString` is **plain data**, not code. Upstream accepts no JS replacement function, replacement `/pattern/flags`, `eval`, or `new Function`. Those callbacks are engine internals.

**[S]** User send: ordinary regex → stored text → `substituteParams`. New AI output and alternate swipes pass ordinary regex in `cleanUpMessage` before saving. Prompt assembly runs `isPrompt:true, depth` on a history copy; display runs `isMarkdown:true, depth`. Display-only rewrites never enter prompts; prompt-only rewrites are not saved; ordinary rewrites already exist in storage. Editing uses `isEdit:true`; without `runOnEdit`, ordinary scripts do not reprocess.

## 2. Macros

**[S/D]** [MacroEngine](https://github.com/SillyTavern/SillyTavern/blob/ee4bd4fd7bcafc58e35bbad0df2af8b8498859e4/public/scripts/macros/engine/MacroEngine.js), [macros docs](https://docs.sillytavern.app/usage/core-concepts/macros/). New installs default to the experimental engine; legacy remains behind a setting. Target new behavior: nesting, stable parsing, scoped syntax. Names are case-insensitive; separator whitespace ignored. Legacy `<USER>`, `<BOT>`, `<CHAR>`, `<GROUP>`, `<CHARIFNOTGROUP>` map to curly macros; escaped braces stay literal. **Unknown macros stay literal** (nested ones may have resolved); failures return original syntax and log. Never erase unknown names.

- **Identity/card:** `user`, `char`, `persona` (user description), `description`, `personality`, `scenario`, `charPrompt`, `charInstruction`, `charDepthPrompt`, `mesExamples`, `mesExamplesRaw`, `charVersion`, `charCreatorNotes`, `original`, `group`, `groupNotMuted`, `charIfNotGroup`, `notChar`; other history/state/prompt macros exist.
- **Random:** `{{random::a::b}}` re-rolls every resolution; comma lists accepted. `{{pick::a::b}}` is stable for chat + source-content hash + macro position; rerollable by command. `{{roll::1d20}}` uses droll; bare digits become `1dN`; invalid formula → empty. Exact compatibility needs upstream hash/seed; inject RNG for tests.
- **Time:** `time`, `date`, `isotime`, `isodate`, `weekday`, `datetimeformat::format`, UTC variants. Locale/time dependent.
- **Text/control:** `newline`, `space` (optional count), `noop`, `trim` (surrounding newlines), `reverse`, comments. `{{if condition}}…{{else}}…{{/if}}`, optional `!` inversion. Falsy: empty, `false`, `0`, `off`, `no`; only chosen branch evaluates. Scoped form `{{name args}}…{{/name}}` trims/dedents unless `#` flag.
- **Variables:** local `getvar/setvar/addvar/incvar/decvar/hasvar/deletevar` (+ `getvarkey/setvarkey`); global `getglobalvar/setglobalvar/...`; shorthands `{{.n}}` / `{{$n}}` with `=`, `++`, `+=`, comparisons, fallbacks. Local values persist in **chat metadata** (`chat_metadata.variables`), global values in **settings** (`extension_settings.variables.global`) across chats. Setters have side effects, return empty, and are order-sensitive. Upstream reads coerce numeric-looking strings to Number.

**Implement deterministic first:** identity/card fields; newline/space/noop/trim; local/global get/set/inc/dec/has/delete and comparisons; `if/else` with selected-branch evaluation; simple scoped syntax. **Needs scripting:** arbitrary computation, loops, DOM/network/extension hooks, event-driven views. Put random/time/pick behind injectable adapters.

Order is path-specific **[S]**: worldbook expands `entry.content` macros at activation, then applies `getRegexedString(...,WORLD_INFO,{depth: atDepth depth or null,isPrompt:true})` at insertion. History regex does not itself expand macros; saved text is already expanded. Find-regex macro expansion optionally precedes compilation; replacement/capture macros resolve per match.

## 3. Worldbook selection

**[S/D]** [world-info.js](https://github.com/SillyTavern/SillyTavern/blob/ee4bd4fd7bcafc58e35bbad0df2af8b8498859e4/public/scripts/world-info.js), [World Info docs](https://docs.sillytavern.app/usage/core-concepts/worldinfo/). Names below are internal.

1. Load chat, persona, then character/global entries under the configured strategy, descending `order`; parse leading `@@activate` / `@@dont_activate`. Skip disabled, trigger-excluded, character-filter-rejected and timed-unavailable entries.
2. Scan the newest messages up to `scanDepth` (entry override, else global + min-activation skew), with optional name prefixes and `\x01` separators; optional character/persona fields may be appended. Any matching primary key activates, subject to secondary logic. Constant/sticky bypass keywords.
3. Apply groups and probability. Macro-expand content; reject budget overflow unless `ignoreBudget`. Entries without `preventRecursion` feed content into recursive sweeps when enabled; max steps 0 means budget-bound.

**Matching:** `matchKeys` first tries `parseRegexFromString(key)`; a valid regex runs `regex.test(haystack)` and overrides case/whole-word settings. Literal matching is substring, lowercased unless case-sensitive. `matchWholeWords` affects only keys without whitespace: `(?:^|\W)(escaped)(?:$|\W)`; multiword keys still use substring. Keys are macro-expanded/trimmed. Per-entry `scanDepth`, `caseSensitive`, `matchWholeWords`, `useGroupScoring` override globals.

**Secondary:** only if `selective` and non-empty `keysecondary`. `selectiveLogic`: `0=AND_ANY` any secondary; `1=NOT_ALL` at least one secondary absent; `2=NOT_ANY` none present; `3=AND_ALL` all present. Primary is always required; missing logic = 0.

**Recursion:** `excludeRecursion` blocks activation by recursive sweeps. `preventRecursion` permits activation but excludes its content from feeding recursion. `delayUntilRecursion` blocks initial sweeps; `true` = level 1, numeric levels unlock ascending after normal recursion stops. Sticky bypasses suppression.

**Timed effects [S/D]:** integer message counts, not exchanges; chat-local, inherited by branches. `sticky:N` auto-activates for N messages and ignores probability rolls. `cooldown:N` blocks activation for N messages after activation or sticky ends; repeated triggers do not refresh. `delay:N` requires at least N chat messages to exist. Swiping/deleting last message removes active effects; editing an active entry clears them.

**Probability/groups:** if `!useProbability || probability===100` passes; otherwise native `Math.random()*100 <= probability`. Sticky bypasses. At zero, native RNG can theoretically return 0; treating 0 as disabled is an approximation. Groups are comma-separated labels; same-label candidates compete **before probability**. Sticky members evict non-sticky ones. If scoring is enabled globally or for a member, scored members below the group's maximum are removed; score counts matching primary keys, plus secondary matches for AND_ANY, or for AND_ALL only when all match. Else `groupOverride` members choose highest `order`; otherwise weighted random by `groupWeight` (default 100). Multi-group entries can lose through any group. Probability-rejected winners are not replaced.

**Placement:** numeric `position`: `0` before char defs, `1` after char defs, `2` Author's Note top, `3` AN bottom, `4` in-chat at `depth` (default 4), `5` before example messages, `6` after examples, `7` outlet (not auto-inserted; retrieved by name). At-depth `role`: `0` system, `1` user, `2` assistant; default system. Within each source, candidates process descending `order` (stickies first per sweep), so larger order wins budget earlier within that source. Final buckets prepend globally order-sorted results, so text ascends `order`: higher sits closer to the end. At-depth entries group by depth+role; base regex depth is that entry depth.

## 4. Character cards

**[S/D]** [CCv3](https://github.com/kwaroran/character-card-spec-v3/blob/main/SPEC_V3.md), [V2](https://github.com/malfoyslastname/character-card-spec-v2/blob/main/spec_v2.md), [characters endpoint](https://github.com/SillyTavern/SillyTavern/blob/ee4bd4fd7bcafc58e35bbad0df2af8b8498859e4/src/endpoints/characters.js).

- **V2:** `spec:"chara_card_v2"`, `spec_version:"2.0"`, `data{name,description,personality,scenario,first_mes,mes_example,creator_notes,system_prompt,post_history_instructions,alternate_greetings[],tags[],creator,character_version,extensions{},character_book?}`. Treat `data` as authoritative; ST exports duplicate legacy top-level fields. `system_prompt`/`post_history_instructions` override prompts only when user preferences prefer character ones. `first_mes` is swipe 0; `alternate_greetings` are additional swipes.
- **V3:** `chara_card_v3`/`3.0`, V2 superset plus `group_only_greetings[]` (group-chat-only greetings), optional `nickname`, `creator_notes_multilingual`, `source[]`, asset descriptors, Unix-second dates. Core group-only support is an installable Group Greetings extension, outside normal greeting flow **[D/I]**; preserve, don't treat as ordinary alternates.
- **ST extensions:** `data.extensions.world` is a lorebook **name reference**, not inline data. ST export embeds its linked book in `data.character_book`; import preserves embedded books, while installing/linking uses “Import Card Lore”. `data.extensions.talkativeness` (0–1, default 0.5; mirrored top-level) weights natural-order group reply probability, not solo prompting. `fav` is bookkeeping; `regex_scripts` is scoped regex. PNG `ccv3` base64-JSON tEXt chunk takes precedence over `chara` **[S]**.
- **Depth prompt:** `data.extensions.depth_prompt{prompt,depth,role}`. `prompt` is trimmed/macro-expanded and injected in-chat at `depth` (default 4), role `system|user|assistant` (default/fallback `system`), in its own extension slot with optional WI scanning. Empty prompt injects nothing. ST extension, not CCv3 core.
- **`character_book`:** optional `{name,description,scan_depth?,token_budget?,recursive_scanning?,extensions,entries[]}`. Entry: `keys[]`, `secondary_keys[]`, `content`, `extensions`, `enabled`, `insertion_order`, optional `constant`, `selective`, `case_sensitive`, `id/comment/name/priority`; V3 requires `use_regex`; `position:'before_char'|'after_char'`. ST maps `keys→key`, `secondary_keys→keysecondary`, `insertion_order→order`, `enabled→!disable`, `id→uid`; numeric `extensions.position` overrides string position. Probability, depth, role, group, timed/recursion flags, matching overrides, triggers, budget bypass come from `extensions`. ST ignores `use_regex` during conversion and regex-sniffs every key **[S]**.

## 5. Trust boundary and native scope

**[S/I]** Regex output is text substitution inside a privileged host, not execution. Vanilla ST renders through DOMPurify; HTML/CSS/SVG may be interpreted within sanitizer policy, but `<script>` or event handlers do not execute merely by appearing in `replaceString`. JS needs a distinct runtime: card scripts consumed by TavernHelper/another extension, or a renderer deliberately evaluating scripts. Never `eval` regex output to emulate a card.

Lead-supplied aggregate only (not independently re-read): V3, 5 regex scripts, 2 display scripts emitting HTML/CSS plus inline script, TavernHelper scripts, 148 lorebook entries. Recommended native tiers **[I]**: (1) deterministic regex/macros/lorebook and declarative HTML/CSS status views; (2) sandboxed computed views driven by chat variables for counters, meters, conditionals and responsive widgets without arbitrary DOM access; (3) explicitly opt-in isolated script host only for real browser API/event/network needs. Tier 1 must not become arbitrary JS.
