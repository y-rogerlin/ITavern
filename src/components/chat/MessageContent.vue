<script setup lang="ts">
import { ref, watch } from 'vue';
import { cachedMessage, renderMessage, renderStats } from '../../utils/markdown';
import { useSettingsStore } from '../../stores/settings';

const props = defineProps<{ text: string; streaming?: boolean }>();
const settings = useSettingsStore();
const html = ref('');
const rendered = ref(false);
let requestId = 0;

function options() { return { jsonRender: !!settings.prefs.jsonRender, htmlRender: !!settings.prefs.htmlRender }; }

async function update() {
  const id = ++requestId;
  if (props.streaming) { rendered.value = false; return; }
  const opts = options();
  const cached = cachedMessage(props.text, opts);
  if (cached !== undefined) { renderStats.cacheHits += 1; html.value = cached; rendered.value = true; return; }
  rendered.value = false;
  const result = await renderMessage(props.text, opts);
  if (id === requestId && !props.streaming) { html.value = result; rendered.value = true; }
}
watch([() => props.text, () => props.streaming, () => settings.prefs.jsonRender, () => settings.prefs.htmlRender], update, { immediate: true });
</script>

<template>
  <div class="v-message-content message-text">
    <div v-if="streaming" class="v-streaming-text" data-render-mode="streaming">{{ text }}<span class="v-cursor" aria-hidden="true">▌</span></div>
    <div v-else-if="rendered" class="v-markdown" data-render-mode="completed" v-html="html"></div>
    <div v-else class="v-streaming-text v-pending-render" data-render-mode="pending">{{ text }}</div>
  </div>
</template>
