<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { get, post } from '../../services/api';

const props = defineProps<{ sessionId: string }>();
const API = '/api/st-compat/adapters/summaryception';
const state = ref<any>(null);
const busy = ref('');
const error = ref('');
const notice = ref('');
const draft = ref({ enabled: false, configId: '', maxChars: 1200, maxInputChars: 16000, maxOutputTokens: 320, timeoutSeconds: 30 });

function apply(value: any): void {
  state.value = value;
  const s = value?.settings || {};
  draft.value = { enabled: !!s.enabled, configId: s.configId || '', maxChars: Number(s.maxChars || 1200), maxInputChars: Number(s.maxInputChars || 16000), maxOutputTokens: Number(s.maxOutputTokens || 320), timeoutSeconds: Number(s.timeoutSeconds || 30) };
}
function messageOf(e: unknown): string { return e instanceof Error ? e.message : String(e); }
async function refresh(): Promise<void> {
  error.value = '';
  try { apply(await get(API + (props.sessionId ? `?sessionId=${encodeURIComponent(props.sessionId)}` : ''))); }
  catch (e) { error.value = messageOf(e); }
}
async function save(): Promise<void> {
  if (busy.value) return;
  busy.value = 'save'; error.value = ''; notice.value = '';
  try {
    apply(await post(API + '/settings', { ...draft.value, configId: draft.value.configId || null, sessionId: props.sessionId || null }));
    notice.value = draft.value.enabled ? '已保存并启用。之后新的助手回复提交后会生成摘要；后续聊天只注入当前会话这份摘要。' : '已保存并停用，不再自动生成或向聊天注入摘要。';
  } catch (e) { error.value = messageOf(e); } finally { busy.value = ''; }
}
async function generate(): Promise<void> {
  if (busy.value || !props.sessionId) return;
  busy.value = 'generate'; error.value = ''; notice.value = '正在调用独立摘要模型（非流式），聊天仍可继续使用…';
  try {
    const result = await post(API + '/generate', { sessionId: props.sessionId });
    if (result?.ok === false) { error.value = result.busy ? '当前会话已有摘要任务在进行，请稍候。' : String(result.error || '摘要生成失败，旧摘要与聊天正文保持不变。'); await refresh(); }
    else notice.value = '摘要已更新；下一轮聊天上下文将包含这份可撤销的记忆。';
  } catch (e) { error.value = messageOf(e); } finally { busy.value = ''; await refresh().catch(() => {}); }
}
async function clearCurrent(): Promise<void> {
  if (busy.value || !props.sessionId) return;
  busy.value = 'clear'; error.value = ''; notice.value = '';
  try { apply(await post(API + '/clear', { sessionId: props.sessionId })); notice.value = '已清除当前会话的摘要，不影响聊天消息或其他会话。'; }
  catch (e) { error.value = messageOf(e); } finally { busy.value = ''; }
}
const session = computed(() => state.value?.session);
const active = computed(() => !!state.value?.effective?.promptContributionActive);
onMounted(refresh);
watch(() => props.sessionId, () => { notice.value = ''; refresh(); });
</script>

<template>
  <section class="sc-host" data-testid="summaryception-host-adapter">
    <header class="sc-head">
      <div><strong>ITavern 原生摘要</strong><span class="sc-badge">实验性 · 单轮</span></div>
      <button class="btn btn-secondary btn-sm" type="button" :disabled="!!busy" @click="refresh">刷新状态</button>
    </header>
    <p class="sc-note">ITavern 主机托管，需绑定独立文字模型并另付模型费用；官方设置保持禁用。<HelpTip text="这是由 ITavern 主机管理的摘要闭环，不是官方插件内部引擎。显式启用并绑定后，新的助手回复提交时会自动生成一次摘要，并在后续对话中作为标明「不可信历史记忆」的片段注入；不会修改正文或原生记忆库。" /></p>
    <div v-if="error" class="sc-alert" role="alert">{{ error }}</div>
    <p v-if="notice" class="sc-notice" role="status">{{ notice }}</p>
    <div class="sc-form">
      <label class="sc-check"><input v-model="draft.enabled" type="checkbox" data-sc-enabled /> 启用摘要生成与上下文注入</label>
      <label class="sc-field is-wide"><span>摘要模型（仅已保存且有效的文字模型）</span>
        <select v-model="draft.configId" data-sc-config>
          <option value="">未绑定</option>
          <option v-for="c in state?.configs || []" :key="c.id" :value="c.id">{{ c.name }} · {{ c.model }}</option>
        </select>
      </label>
      <label class="sc-field"><span>摘要最多字符</span><input v-model.number="draft.maxChars" data-sc-maxchars type="number" min="120" max="8000" /></label>
      <label class="sc-field"><span>最大输出 tokens</span><input v-model.number="draft.maxOutputTokens" data-sc-maxtokens type="number" min="32" max="2048" /></label>
      <label class="sc-field is-wide"><span>最多读取最近消息字符</span><input v-model.number="draft.maxInputChars" data-sc-maxinput type="number" min="500" max="48000" /></label>
      <label class="sc-field"><span>超时秒数</span><input v-model.number="draft.timeoutSeconds" data-sc-timeout type="number" min="5" max="120" /></label>
    </div>
    <div class="sc-actions">
      <button class="btn btn-primary btn-sm" type="button" :disabled="!!busy" data-sc-save @click="save">{{ busy === 'save' ? '保存中…' : '保存设置' }}</button>
      <button class="btn btn-secondary btn-sm" type="button" :disabled="!!busy || !sessionId || !draft.enabled || !draft.configId" data-sc-generate @click="generate">{{ busy === 'generate' ? '生成中…' : '立即摘要当前会话' }}</button>
      <button class="btn btn-secondary btn-sm" type="button" :disabled="!!busy || !sessionId || !session?.hasSummary" data-sc-clear @click="clearCurrent">清除本会话摘要</button>
      <span class="sc-effective" :class="{ 'is-on': active }">{{ active ? '上下文贡献生效中' : '当前不注入摘要' }}</span>
    </div>
    <div v-if="session" class="sc-session" data-sc-session>
      <template v-if="session.hasSummary">
        <div class="sc-session-meta">生成于 {{ session.generatedAt || '—' }} · {{ session.model || '—' }} · {{ session.chars }} 字符 · 来源 {{ session.sourceMessageCount }} 条消息</div>
        <pre class="sc-summary" data-sc-summary>{{ session.summary }}</pre>
      </template>
      <p v-else class="sc-empty">尚无摘要。启用后发送新的助手回复，或点击「立即摘要当前会话」。</p>
      <p v-if="session.generating" class="sc-working" role="status">当前会话摘要正在生成…</p>
      <p v-if="session.lastError" class="sc-last-error" role="alert">上次摘要失败：{{ session.lastError }}（已保留旧摘要，聊天不受影响）</p>
    </div>
  </section>
</template>

<style scoped>
.sc-host { margin: 0 14px 10px; padding: 11px 14px; border: 1px solid rgba(226, 149, 96, .3); border-radius: 12px; background: linear-gradient(160deg, rgba(58, 39, 28, .75), rgba(24, 25, 28, .94)); color: #d9cfc3; font-size: 12px; }
.sc-head, .sc-actions { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
.sc-head strong { color: #ffe0c3; font-size: 14px; letter-spacing: .02em; }
.sc-badge { margin-left: 8px; padding: 2px 7px; border: 1px solid #755433; border-radius: 999px; color: #e4b98e; font-size: 10px; }
.sc-note { margin: 6px 0 9px; color: #b5a89a; line-height: 1.55; max-width: 1080px; }
.sc-form { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 8px 10px; align-items: end; }
.sc-field { display: flex; flex-direction: column; gap: 4px; min-width: 0; color: #bea98f; font-size: 11px; }
.sc-field.is-wide { grid-column: span 2; }
.sc-field input, .sc-field select { width: 100%; min-width: 0; padding: 6px 8px; border: 1px solid rgba(235, 205, 177, .18); border-radius: 7px; background: #191b1f; color: #e6d9ca; font: inherit; font-size: 12px; }
.sc-check { grid-column: span 2; display: flex; align-items: center; gap: 7px; color: #f0d5b9; cursor: pointer; min-height: 30px; }
.sc-check input { accent-color: #d97d4b; width: 16px; height: 16px; }
.sc-actions { justify-content: flex-start; margin-top: 10px; }
.sc-effective { margin-left: auto; padding: 3px 8px; border-radius: 999px; background: rgba(255,255,255,.06); color: #a6a09a; font-size: 11px; }
.sc-effective.is-on { color: #b6ddc4; background: rgba(105, 184, 140, .12); }
.sc-alert { margin-top: 8px; padding: 7px 9px; border-radius: 7px; background: rgba(192, 72, 56, .15); color: #f3b5aa; }
.sc-notice { margin: 8px 0 0; color: #e6bf96; }
.sc-session { margin-top: 9px; padding-top: 8px; border-top: 1px solid rgba(255, 232, 211, .1); }
.sc-session-meta, .sc-empty, .sc-working, .sc-last-error { color: #b3a99d; font-size: 11px; margin: 0; }
.sc-summary { margin: 6px 0 0; padding: 8px 10px; max-height: 120px; overflow: auto; white-space: pre-wrap; word-break: break-word; border-radius: 7px; background: rgba(10, 12, 14, .5); color: #e8d9c3; font: 12px/1.6 ui-monospace, SFMono-Regular, Consolas, monospace; }
.sc-last-error { color: #e6b18e; margin-top: 5px; }
@media (max-width: 760px) { .sc-host { margin: 0 8px 8px; padding: 10px; } .sc-form { grid-template-columns: repeat(2, minmax(0, 1fr)); } .sc-field.is-wide, .sc-check { grid-column: span 2; } .sc-effective { margin-left: 0; } .sc-field input, .sc-field select { font-size: 16px; } }
</style>
