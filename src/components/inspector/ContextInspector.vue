<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useChatStore } from '../../stores/chat';
import { useSessionStore } from '../../stores/session';

const chat = useChatStore();
const session = useSessionStore();
const expanded = ref<string[]>([]);
const showFinal = ref(false);
const ctx = computed(() => chat.contextData);
const total = computed(() => ctx.value?.total || 0);
const windowSize = computed(() => ctx.value?.window || 8192);
const percent = computed(() => Math.min(100, Math.round(total.value / Math.max(1, windowSize.value) * 100)));
const usage = computed(() => chat.lastUsage);
const inputTokens = computed(() => usage.value?.prompt_tokens ?? usage.value?.input_tokens ?? null);
const outputTokens = computed(() => usage.value?.completion_tokens ?? usage.value?.output_tokens ?? null);
const cacheHit = computed(() => usage.value?.prompt_tokens_details?.cached_tokens ?? usage.value?.prompt_cache_hit_tokens ?? null);
const hitRate = computed(() => cacheHit.value != null && inputTokens.value ? (cacheHit.value / inputTokens.value * 100).toFixed(1) + '%' : '—');
const shownInput = computed(() => inputTokens.value != null ? inputTokens.value : total.value);
const isActual = computed(() => inputTokens.value != null);
function fmt(n: number | null | undefined) { return n == null ? '—' : Number(n).toLocaleString(); }
function toggle(id: string) { expanded.value = expanded.value.includes(id) ? expanded.value.filter((x) => x !== id) : [...expanded.value, id]; }
watch(() => session.activeId, () => { chat.refreshContext().catch(() => {}); });
</script>

<template>
  <aside class="v-inspector inspector" aria-label="本轮上下文检查器">
    <header class="v-panel-head">
      <div><strong>本轮上下文</strong><span class="foot-note">按发送顺序组装</span></div>
      <button class="icon-btn xs" type="button" title="收起检查器 F2" @click="chat.inspectorOpen = false">×</button>
    </header>
    <div class="v-inspector-body">
      <section class="v-insp-section">
        <div class="v-budget-head"><span>估算总 tokens</span><strong class="mono">{{ fmt(total) }} / {{ fmt(windowSize) }}</strong></div>
        <div class="v-progress"><div :style="{ width: percent + '%' }" :class="{ 'is-high': percent > 85 }"></div></div>
        <div v-if="ctx" class="v-insp-meta"><span>历史：{{ ctx.usedHistory }} 条 / 包含 {{ ctx.includedMessages }} 条</span><span v-if="ctx.omittedMessages" class="tag warn">已裁剪 {{ ctx.omittedMessages }} 条较早消息</span></div>
        <div v-else class="foot-note">尚无上下文数据</div>
      </section>
      <section class="v-insp-section">
        <div class="field-label">最近一次回复 usage</div>
        <div class="usage-grid">
          <div><span>输入</span><strong class="mono">{{ fmt(shownInput) }}</strong><small>{{ isActual ? '实际 usage' : '估算' }}</small></div>
          <div><span>输出</span><strong class="mono">{{ fmt(outputTokens) }}</strong><small>{{ outputTokens != null ? '实际 usage' : '—' }}</small></div>
          <div><span>缓存命中</span><strong class="mono">{{ fmt(cacheHit) }}</strong><small>{{ hitRate }}</small></div>
        </div>
      </section>
      <div class="v-insp-actions">
        <button class="btn btn-secondary btn-sm" type="button" :disabled="chat.contextLoading" @click="chat.refreshContext()">{{ chat.contextLoading ? '刷新中…' : '刷新上下文' }}</button>
        <button class="btn btn-secondary btn-sm" type="button" @click="chat.authorNoteOn = !chat.authorNoteOn; chat.refreshContext().catch(() => {})">作者注：{{ chat.authorNoteOn ? '开' : '关' }}</button>
      </div>
      <section class="v-insp-section">
        <div class="field-label">上下文块</div>
        <div class="v-insp-blocks">
          <div v-for="b in ctx?.blocks || []" :key="b.id" class="v-ctx-block">
            <button class="v-ctx-row" type="button" @click="toggle(b.id)">
              <span class="v-ctx-kind">{{ b.kind }}</span><span class="v-ctx-label">{{ b.label }}</span><span class="mono dim">{{ fmt(b.tokens) }}</span>
            </button>
            <p v-if="expanded.includes(b.id)" class="v-ctx-preview">{{ b.preview }}</p>
          </div>
          <div v-if="!ctx?.blocks?.length" class="foot-note">还没有可显示的上下文块</div>
        </div>
      </section>
      <section v-if="ctx?.memoryHits?.length" class="v-insp-section">
        <div class="field-label">记忆命中（{{ ctx.memoryHits.length }}）</div>
        <div v-for="hit in ctx.memoryHits" :key="hit.id" class="v-hit-row"><span class="v-ctx-label">{{ hit.sourceName }}</span><span class="mono dim">{{ hit.score.toFixed(2) }}</span></div>
      </section>
      <section class="v-insp-section">
        <button class="v-text-btn" type="button" @click="showFinal = !showFinal">{{ showFinal ? '收起' : '查看' }}最终发送文本（{{ ctx?.messages?.length || 0 }} 条）</button>
        <pre v-if="showFinal" class="v-final-messages">{{ (ctx?.messages || []).map((m) => `[${m.role}]\n${m.content}`).join('\n\n———\n\n') }}</pre>
      </section>
    </div>
  </aside>
</template>
