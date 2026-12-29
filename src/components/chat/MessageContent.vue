<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { cachedMessage, renderMessage, renderStats, type RenderOptions } from '../../utils/markdown';
import { looksLikeRichHtml } from '../../utils/safeHtml';
import { ST_REGEX_PLACEMENT, transformRegexTextInWorker, type StRegexContext, type StRegexSkippedRule, type StRegexTransformResult } from '../../utils/stRegex';
import { useSettingsStore } from '../../stores/settings';
import { useCatalogStore } from '../../stores/catalog';
import { cardRegexStates, ensureCharacterRegex, type CardRegexState } from '../../services/api';
import SafeCardHtml from './SafeCardHtml.vue';

const props = defineProps<{ text: string; streaming?: boolean; characterId?: string | null; depth?: number | null }>();
const emit = defineEmits<{ (e: 'layout'): void }>();
const settings = useSettingsStore();
const catalog = useCatalogStore();

function recordOf(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function firstText(...values: unknown[]): string {
  for (const value of values) if (typeof value === 'string' && value !== '') return value;
  return '';
}
/** Static identity-only macro values (no chat variables/time/RNG), mirroring the backend prompt resolver. */
function staticMacroValues(characterId: string | null): Record<string, string> {
  const values: Record<string, string> = {};
  const character = characterId ? catalog.characters.find((item) => item.id === characterId) : undefined;
  const charName = typeof character?.name === 'string' ? character.name : '';
  const text = (value: unknown) => typeof value === 'string' ? value : '';
  values.char = charName;
  values.description = text(character?.description);
  values.personality = text(character?.personality);
  values.scenario = text(character?.scenario);
  values.charprompt = text(character?.systemPrompt);
  values.charinstruction = text(character?.postHistoryInstructions);
  values.posthistoryinstructions = values.charinstruction;
  values.mesexamples = text(character?.mesExample);
  values.mesexamplesraw = values.mesexamples;
  values.charversion = text(character?.version);
  values.creatornotes = text(character?.creatorNotes);
  values.charcreatornotes = values.creatornotes;
  values.chardepthprompt = text(recordOf(recordOf(character?.extensions).depth_prompt).prompt);
  values.charifnotgroup = charName;
  values.group = charName;
  values.groupnotmuted = charName;
  const root = settings.prefs as unknown as Record<string, unknown>;
  const top = recordOf(root.persona);
  const flat = recordOf(root.settings);
  const userName = firstText(top.name, flat.personaName, flat.userName, flat.user_name, root.personaName, root.userName).trim() || '旅人';
  const personaDescription = firstText(top.description, flat.personaDescription, flat.persona, root.personaDescription);
  values.user = userName;
  values.personaname = userName;
  values.persona = personaDescription;
  values.notchar = userName.toLowerCase() !== charName.toLowerCase() ? userName : '';
  return values;
}
const html = ref('');
const rendered = ref(false);
type DisplaySegment = { kind: 'markdown'; html: string } | { kind: 'card'; html: string };
const segments = ref<DisplaySegment[] | null>(null);
const regexApplied = ref(false);
const regexWarning = ref<{ count: number; title: string } | null>(null);
const processing = ref(false);
let requestId = 0;

const COMPAT_WARNING_REASONS = new Set(['timeout', 'worker-error', 'input-limit', 'output-limit', 'match-limit', 'invalid-pattern', 'rule-limit', 'invalid-rule']);

function options(): RenderOptions { return { jsonRender: !!settings.prefs.jsonRender, htmlRender: !!settings.prefs.htmlRender }; }
function regexState(): CardRegexState | undefined {
  const id = props.characterId;
  return id ? cardRegexStates.get(id) as CardRegexState | undefined : undefined;
}
const regexLoading = computed(() => {
  if (!props.characterId) return false;
  const state = regexState();
  return !state || state.phase === 'idle' || state.phase === 'loading';
});

function warningText(skipped: StRegexSkippedRule[]): { count: number; title: string } | null {
  const lines = skipped.filter((entry) => COMPAT_WARNING_REASONS.has(entry.reason)).map((entry) => `${entry.name || '规则'}：${entry.message || entry.reason}`);
  if (!lines.length) return null;
  return { count: lines.length, title: lines.join('\n').slice(0, 800) };
}
function appendWarning(base: { count: number; title: string } | null, line: string): { count: number; title: string } {
  if (!base) return { count: 1, title: line.slice(0, 800) };
  return { count: base.count + 1, title: (base.title + '\n' + line).slice(0, 800) };
}

async function renderOrdinary(text: string, opts: RenderOptions, id: number) {
  const cached = cachedMessage(text, opts);
  if (cached !== undefined) {
    renderStats.cacheHits += 1;
    if (id === requestId && !props.streaming) { segments.value = null; html.value = cached; rendered.value = true; processing.value = false; }
    return;
  }
  rendered.value = false;
  const result = await renderMessage(text, opts);
  if (id === requestId && !props.streaming) { segments.value = null; html.value = result; rendered.value = true; processing.value = false; }
}

type FencePart = { kind: 'text'; text: string } | { kind: 'fence'; lang: string; body: string; raw: string };
function splitFences(source: string): FencePart[] | null {
  if (((source.match(/```/g) || []).length % 2) === 1) return null;
  const parts: FencePart[] = [];
  let last = 0; let match: RegExpExecArray | null;
  const fence = /```([^\r\n`]*)\r?\n?([\s\S]*?)```/g;
  while ((match = fence.exec(source))) {
    if (match.index > last) parts.push({ kind: 'text', text: source.slice(last, match.index) });
    parts.push({ kind: 'fence', lang: String(match[1] || '').trim().toLowerCase(), body: match[2], raw: match[0] });
    last = match.index + match[0].length;
  }
  if (last < source.length) parts.push({ kind: 'text', text: source.slice(last) });
  return parts;
}

/** Regex-produced rich HTML is isolated in shadow roots; ordinary markdown stays on the existing renderer. */
async function buildCompatibilitySegments(source: string, opts: RenderOptions): Promise<DisplaySegment[] | null> {
  const parts = splitFences(source);
  if (!parts) return null;
  const hasHtmlFence = parts.some((part) => part.kind === 'fence' && (part.lang === 'html' || part.lang === 'htm') && part.body.trim());
  if (hasHtmlFence) {
    const out: DisplaySegment[] = [];
    const markdownOpts: RenderOptions = { jsonRender: !!opts.jsonRender, htmlRender: false };
    for (const part of parts) {
      if (part.kind === 'text') {
        if (!part.text.trim()) continue;
        out.push({ kind: 'markdown', html: await renderMessage(part.text, markdownOpts) });
      } else if ((part.lang === 'html' || part.lang === 'htm') && part.body.trim()) {
        // The fenced wrapper is removed; the sanitizer receives only the HTML body.
        out.push({ kind: 'card', html: part.body });
      } else {
        out.push({ kind: 'markdown', html: await renderMessage(part.raw, markdownOpts) });
      }
    }
    return out.length ? out : null;
  }
  if (looksLikeRichHtml(source)) return [{ kind: 'card', html: source }];
  return null;
}

async function update() {
  const id = ++requestId;
  const charId = props.characterId || null;
  if (props.streaming) { rendered.value = false; segments.value = null; regexApplied.value = false; regexWarning.value = null; processing.value = false; return; }
  let state = regexState();
  if (charId && (!state || state.phase === 'idle' || state.phase === 'loading')) {
    if (!state || state.phase === 'idle') void ensureCharacterRegex(charId);
    // Never flash untransformed raw markup while the trust/rules lookup is in flight.
    rendered.value = false; segments.value = null; regexApplied.value = false; regexWarning.value = null; processing.value = false;
    return;
  }
  const opts = options();
  const active = !!charId && !!state && state.phase === 'ready' && state.trusted && state.effective;
  if (!active || !state) {
    regexApplied.value = false;
    regexWarning.value = state && state.phase === 'error' ? { count: 1, title: (state.error || '规则状态读取失败') + '\n已显示原文' } : null;
    await renderOrdinary(props.text, opts, id);
    return;
  }
  if (!state.rules.length) {
    regexApplied.value = false;
    regexWarning.value = state.missingRules ? { count: 1, title: '后端仅返回了规则摘要，未返回可执行的规则正文；已显示原文' } : null;
    await renderOrdinary(props.text, opts, id);
    return;
  }
  rendered.value = false; segments.value = null; regexWarning.value = null; processing.value = true;
  let result: StRegexTransformResult;
  try {
    const context: StRegexContext = { placement: ST_REGEX_PLACEMENT.AI_OUTPUT, isMarkdown: true };
    if (typeof props.depth === 'number' && Number.isFinite(props.depth)) context.depth = props.depth;
    // Static values only: substituteRegex modes and per-match replacement macros expand from these fixed fields.
    context.macroValues = staticMacroValues(charId);
    result = await transformRegexTextInWorker(props.text, state.rules, context);
  } catch (err) {
    if (id !== requestId) return;
    regexApplied.value = false; processing.value = false;
    regexWarning.value = { count: 1, title: '显示规则执行失败，已显示原文：' + (err instanceof Error ? err.message : String(err)) };
    await renderOrdinary(props.text, opts, id);
    return;
  }
  if (id !== requestId || props.streaming) return;
  const applied = result.applied.length > 0;
  let warning = result.truncated || result.skipped.length ? warningText(result.skipped) : null;
  if (result.truncated && !warning) warning = { count: 1, title: '部分规则因安全限制未执行，已显示可安全渲染的内容' };
  if (state.rejected > 0) warning = appendWarning(warning, `${state.rejected} 条规则格式无效，已跳过`);
  regexWarning.value = warning;
  regexApplied.value = applied;
  if (!applied) {
    await renderOrdinary(props.text, opts, id);
    return;
  }
  try {
    if (opts.htmlRender) {
      const plan = await buildCompatibilitySegments(result.text, opts);
      if (id !== requestId || props.streaming) return;
      if (plan) { segments.value = plan; rendered.value = true; processing.value = false; return; }
    }
    const out = await renderMessage(result.text, opts);
    if (id === requestId && !props.streaming) { segments.value = null; html.value = out; rendered.value = true; processing.value = false; }
  } catch (err) {
    if (id !== requestId) return;
    regexWarning.value = appendWarning(warning, '显示结果渲染失败，已回退原文：' + (err instanceof Error ? err.message : String(err)));
    regexApplied.value = false; processing.value = false;
    await renderOrdinary(props.text, opts, id);
  }
}

function onCardResize() { emit('layout'); }

watch([
  () => props.text, () => props.streaming, () => settings.prefs.jsonRender, () => settings.prefs.htmlRender,
  () => props.characterId, () => props.depth,
  () => {
    const values = staticMacroValues(props.characterId || null);
    return [values.char, values.user, values.persona, values.description, values.personality, values.scenario, values.charprompt, values.charinstruction, values.mesexamples, values.charversion, values.creatornotes, values.chardepthprompt].join('\u0000');
  },
  () => {
    const state = regexState();
    return state ? [state.phase, state.trusted, state.effective, state.fingerprint ?? '', state.rules.length, state.rejected, state.missingRules, state.error].join('|') : 'none';
  },
], update, { immediate: true });
</script>

<template>
  <div class="v-message-content message-text">
    <div v-if="streaming" class="v-streaming-text" data-render-mode="streaming">{{ text }}<span class="v-cursor" aria-hidden="true">▌</span></div>
    <template v-else-if="rendered">
      <div v-if="segments" class="v-markdown v-markdown-compat" data-render-mode="completed" data-render-engine="card-html">
        <template v-for="(segment, index) in segments" :key="index">
          <SafeCardHtml v-if="segment.kind === 'card'" :html="segment.html" @resize="onCardResize" />
          <div v-else class="v-md-segment" v-html="segment.html"></div>
        </template>
      </div>
      <div v-else class="v-markdown" data-render-mode="completed" v-html="html"></div>
    </template>
    <div v-else class="v-streaming-text v-pending-render" data-render-mode="pending">{{ regexLoading || processing ? '正在处理消息显示…' : text }}</div>
    <span v-if="!streaming && regexWarning" class="v-regex-warning" role="status" data-card-regex-warning="1" :title="regexWarning.title">兼容性提示：{{ regexWarning.count }} 条显示规则未完全生效</span>
  </div>
</template>

<style scoped>
.v-regex-warning { display: inline-block; margin-top: 4px; padding: 1px 6px; border: 1px solid var(--line); border-radius: 4px; color: var(--text-3); font-family: var(--font-ui); font-size: 10.5px; line-height: 1.6; cursor: help; }
.v-markdown-compat .v-md-segment > :first-child { margin-top: 0; }
.v-markdown-compat .v-md-segment > :last-child { margin-bottom: 0; }
</style>
