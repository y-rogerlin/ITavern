<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { createCardFrame } from '../../utils/safeCardHtml';

const props = defineProps<{ html: string; label?: string }>();
const emit = defineEmits<{ (e: 'resize', height: number): void }>();
const mount = ref<HTMLElement | null>(null);
const warningLines = ref<string[]>([]);
const failure = ref('');
let host: HTMLElement | null = null;
let observer: ResizeObserver | null = null;

const warningTitle = computed(() => {
  const text = warningLines.value.join('\n');
  return text.length > 480 ? text.slice(0, 477) + '…' : text;
});

function teardown() {
  if (observer) { observer.disconnect(); observer = null; }
  if (host) { host.remove(); host = null; }
  if (mount.value) mount.value.style.removeProperty('height');
}

function build() {
  teardown();
  const target = mount.value;
  if (!target) return;
  const warnings: string[] = [];
  let frame: HTMLElement;
  try {
    // createCardFrame sanitizes HTML/CSS and mounts the result inside a closed shadow root.
    frame = createCardFrame(props.html, { mode: 'closed', onWarning: (warning) => { if (warnings.length < 24) warnings.push(warning); } });
  } catch (err) {
    warningLines.value = [];
    failure.value = err instanceof Error ? err.message : String(err);
    return;
  }
  failure.value = '';
  warningLines.value = warnings;
  host = frame;
  host.classList.add('v-card-html-host');
  host.setAttribute('data-card-html-host', '1');
  host.setAttribute('inert', '');
  try { host.inert = true; } catch { /* older engines only support the attribute */ }
  host.setAttribute('role', 'group');
  host.setAttribute('aria-label', props.label || '角色卡渲染内容（只读）');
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
}

onMounted(build);
watch(() => props.html, build);
onBeforeUnmount(teardown);
</script>

<template>
  <div class="v-card-html" data-card-html="1">
    <div ref="mount" class="v-card-html-mount" data-card-html-mount="1"></div>
    <span v-if="failure" class="v-card-html-warning is-failed" role="status" data-card-html-failed="1" :title="failure.slice(0, 480)">卡片内容未能安全渲染</span>
    <span v-else-if="warningLines.length" class="v-card-html-warning" role="status" data-card-html-sanitized="1" :title="warningTitle">已隔离 {{ warningLines.length }} 项不兼容内容</span>
  </div>
</template>

<style scoped>
.v-card-html { display: block; min-width: 0; max-width: 100%; }
.v-card-html-mount { display: block; min-width: 0; max-width: 100%; }
.v-card-html-host { display: block; max-width: 100%; min-width: 0; box-sizing: border-box; }
.v-card-html-warning { display: inline-block; margin-top: 4px; padding: 1px 6px; border: 1px solid var(--line); border-radius: 4px; color: var(--text-3); font-family: var(--font-ui); font-size: 10.5px; line-height: 1.6; cursor: help; }
.v-card-html-warning.is-failed { border-color: var(--danger, #c03e35); color: var(--danger-text, #e8705f); }
</style>
