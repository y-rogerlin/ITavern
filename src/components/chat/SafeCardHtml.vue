<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { ApiError, fetchCardState, submitCardAction } from '../../services/api';
import { useSessionStore } from '../../stores/session';
import { cardFrameFeatures, createCardFrame, updateCardVariables, type CardActionSpec } from '../../utils/safeCardHtml';

const props = defineProps<{ html: string; label?: string; sessionId?: string | null }>();
const emit = defineEmits<{ (e: 'resize', height: number): void }>();
const session = useSessionStore();
const mount = ref<HTMLElement | null>(null);
const warningLines = ref<string[]>([]);
const failure = ref('');
const actionNotice = ref<{ kind: 'unavailable' | 'error'; text: string; title: string } | null>(null);
const rollResult = ref('');
const sessionId = computed(() => String(props.sessionId || session.activeId || ''));
let host: HTMLElement | null = null;
let observer: ResizeObserver | null = null;
let buildToken = 0;
let interactive = false;
let stateReady = false;
let busy = false;

const warningTitle = computed(() => {
  const text = warningLines.value.join('\n');
  return text.length > 480 ? text.slice(0, 477) + '…' : text;
});

function errorText(err: unknown): string {
  if (err instanceof ApiError) return err.status ? `HTTP ${err.status}：${err.message}` : err.message;
  return err instanceof Error ? err.message : String(err);
}

function setInert(frame: HTMLElement, inert: boolean) {
  if (inert) {
    frame.setAttribute('inert', '');
    try { frame.inert = true; } catch { /* older engines only support the attribute */ }
  } else {
    frame.removeAttribute('inert');
    try { frame.inert = false; } catch { /* older engines only support the attribute */ }
  }
}

function formatResult(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  try { return JSON.stringify(value) ?? ''; } catch { return ''; }
}

function teardown() {
  buildToken += 1;
  if (observer) { observer.disconnect(); observer = null; }
  if (host) { host.remove(); host = null; }
  if (mount.value) mount.value.style.removeProperty('height');
  interactive = false;
  stateReady = false;
  busy = false;
}

async function loadState(frame: HTMLElement, sid: string, token: number) {
  try {
    const variables = await fetchCardState(sid);
    if (token !== buildToken || host !== frame) return;
    updateCardVariables(frame, variables);
    stateReady = true;
    setInert(frame, false);
    frame.setAttribute('data-card-html-interactive', '1');
    if (!props.label) frame.setAttribute('aria-label', '角色卡交互内容');
  } catch (err) {
    if (token !== buildToken || host !== frame) return;
    const status = err instanceof ApiError ? err.status : 0;
    const unavailable = status === 404 || status === 405 || status === 501;
    actionNotice.value = {
      kind: unavailable ? 'unavailable' : 'error',
      text: unavailable ? '卡片交互暂不可用' : '卡片状态读取失败',
      title: '卡片交互不可用：' + errorText(err),
    };
  }
}

async function handleAction(token: number, spec: CardActionSpec): Promise<void> {
  const frame = host;
  const sid = sessionId.value;
  if (token !== buildToken || !frame || !sid || !interactive || !stateReady) return;
  if (busy) return;
  busy = true;
  actionNotice.value = null;
  rollResult.value = '';
  try {
    const response = await submitCardAction(sid, spec);
    if (token !== buildToken || host !== frame) return;
    updateCardVariables(frame, response.variables);
    const result = formatResult(response.result);
    if (result) rollResult.value = `掷骰结果：${result.slice(0, 200)}`;
  } catch (err) {
    if (token !== buildToken || host !== frame) return;
    actionNotice.value = { kind: 'error', text: '卡片操作未生效', title: '卡片操作未生效：' + errorText(err) };
  } finally {
    if (token === buildToken) busy = false;
  }
}

function build() {
  teardown();
  const token = buildToken;
  const target = mount.value;
  if (!target) return;
  actionNotice.value = null;
  rollResult.value = '';
  const warnings: string[] = [];
  let frame: HTMLElement;
  try {
    // createCardFrame sanitizes HTML/CSS and mounts the result inside a closed shadow root.
    frame = createCardFrame(props.html, {
      mode: 'closed',
      onWarning: (warning) => { if (warnings.length < 24) warnings.push(warning); },
      onAction: (spec) => handleAction(token, spec),
      onModelError: (message) => {
        if (token !== buildToken) return;
        rollResult.value = '';
        actionNotice.value = { kind: 'error', text: message.slice(0, 60), title: message.slice(0, 480) };
      },
    });
  } catch (err) {
    warningLines.value = [];
    failure.value = err instanceof Error ? err.message : String(err);
    return;
  }
  failure.value = '';
  warningLines.value = warnings;
  const features = cardFrameFeatures(frame);
  const modelCount = features.models ?? 0;
  interactive = features.actions > 0 || features.bindings > 0 || modelCount > 0;
  const sid = sessionId.value;
  host = frame;
  host.classList.add('v-card-html-host');
  host.setAttribute('data-card-html-host', '1');
  host.setAttribute('role', 'group');
  host.setAttribute('aria-label', props.label || '角色卡渲染内容（只读）');
  if (interactive) host.setAttribute('data-card-html-declarative', features.actions > 0 ? 'actions' : modelCount > 0 ? 'models' : 'bindings');
  // Declarative cards stay inert until session state is confirmed; static cards remain read-only.
  setInert(host, true);
  target.replaceChildren(host);
  if (typeof ResizeObserver !== 'undefined') {
    observer = new ResizeObserver((entries) => {
      if (!host || !mount.value) return;
      const measured = entries[0]?.borderBoxSize?.[0]?.blockSize ?? host.getBoundingClientRect().height;
      const height = Math.max(0, Math.ceil(measured));
      if (!height) return;
      // The shadow content stays in normal flow; mirror its measured block size so hosts/virtual rows size synchronously.
      mount.value.style.height = `${height}px`;
      host.setAttribute('data-card-html-height', String(height));
      emit('resize', height);
    });
    observer.observe(host);
  }
  emit('resize', Math.ceil(host.getBoundingClientRect().height));
  if (!interactive) return;
  if (!sid) {
    actionNotice.value = { kind: 'unavailable', text: '卡片交互不可用：未关联会话', title: '卡片交互不可用：当前视图没有可用的会话 ID，仅显示静态内容' };
    return;
  }
  void loadState(frame, sid, token);
}

onMounted(build);
watch([() => props.html, sessionId], build);
onBeforeUnmount(teardown);
</script>

<template>
  <div class="v-card-html" data-card-html="1">
    <div ref="mount" class="v-card-html-mount" data-card-html-mount="1"></div>
    <span v-if="failure" class="v-card-html-warning is-failed" role="status" data-card-html-failed="1" :title="failure.slice(0, 480)">卡片内容未能安全渲染</span>
    <span v-else-if="warningLines.length" class="v-card-html-warning" role="status" data-card-html-sanitized="1" :title="warningTitle">已隔离 {{ warningLines.length }} 项不兼容内容</span>
    <span v-if="actionNotice" class="v-card-html-warning is-action" :class="{ 'is-failed': actionNotice.kind === 'error' }" role="status" data-card-action-notice="1" :data-card-action-notice-kind="actionNotice.kind" :title="actionNotice.title.slice(0, 480)">{{ actionNotice.text }}</span>
    <span v-if="rollResult" class="v-card-html-result" role="status" data-card-action-result="1">{{ rollResult }}</span>
  </div>
</template>

<style scoped>
.v-card-html { display: block; min-width: 0; max-width: 100%; }
.v-card-html-mount { display: block; min-width: 0; max-width: 100%; }
.v-card-html-host { display: block; max-width: 100%; min-width: 0; box-sizing: border-box; }
.v-card-html-warning { display: inline-block; margin-top: 4px; margin-right: 4px; padding: 1px 6px; border: 1px solid var(--line); border-radius: 4px; color: var(--text-3); font-family: var(--font-ui); font-size: 10.5px; line-height: 1.6; cursor: help; }
.v-card-html-warning.is-failed { border-color: var(--danger, #c03e35); color: var(--danger-text, #e8705f); }
.v-card-html-result { display: inline-block; margin-top: 4px; padding: 1px 6px; border: 1px solid var(--line); border-radius: 4px; color: var(--text-2, var(--text-3)); font-family: var(--font-ui); font-size: 10.5px; line-height: 1.6; }
</style>
