<script setup lang="ts">
import { computed, nextTick, reactive, ref, watch } from 'vue';
import type { Prompt } from '../../types';
import { useAppStore } from '../../stores/app';
import { useCatalogStore } from '../../stores/catalog';
import { useChatStore } from '../../stores/chat';
import { useSettingsStore } from '../../stores/settings';
import { useToastStore } from '../../stores/toast';
import { DEFAULT_MODEL_PARAMS } from '../../constants/providers';

const app = useAppStore();
const catalog = useCatalogStore();
const chat = useChatStore();
const settings = useSettingsStore();
const toast = useToastStore();

const confirmDelete = ref(false);
const promptIndex = ref<number | null>(null);
const confirmPromptDelete = ref(false);
const promptDraft = reactive({ name: '', role: 'system', position: '相对', triggers: [] as string[], content: '', depth: '' as string | number });
const allTriggers = ['正常', '继续', 'Swipe', '重生成', '静默'];
const paramsForm = reactive({ temperature: 0.85, top_p: 0.95, max_tokens: 1024, context: 8192, frequency_penalty: 0, presence_penalty: 0, stream: true });

const selected = computed(() => catalog.selectedPreset);
const editingPrompt = computed<Prompt | null>(() => (promptIndex.value === null ? null : selected.value?.prompts[promptIndex.value] || null));
const enabledCount = computed(() => selected.value?.prompts.filter((p) => p.enabled && !p.special).length || 0);
const normalCount = computed(() => selected.value?.prompts.filter((p) => !p.special).length || 0);
const totalTokens = computed(() => selected.value?.prompts.filter((p) => p.enabled && !p.special).reduce((n, p) => n + tokens(p.content), 0) || 0);
const paramsDirty = computed(() => {
  const p = selected.value?.params || {};
  return Number(p.temperature ?? DEFAULT_MODEL_PARAMS.temperature) !== Number(paramsForm.temperature)
    || Number(p.top_p ?? DEFAULT_MODEL_PARAMS.top_p) !== Number(paramsForm.top_p)
    || Number(p.max_tokens ?? DEFAULT_MODEL_PARAMS.max_tokens) !== Number(paramsForm.max_tokens)
    || Number(p.context ?? DEFAULT_MODEL_PARAMS.context) !== Number(paramsForm.context)
    || Number(p.frequency_penalty ?? DEFAULT_MODEL_PARAMS.frequency_penalty) !== Number(paramsForm.frequency_penalty)
    || Number(p.presence_penalty ?? DEFAULT_MODEL_PARAMS.presence_penalty) !== Number(paramsForm.presence_penalty)
    || !!p.stream !== !!paramsForm.stream;
});

function tokens(text: string) { const s = String(text || ''); return s ? Math.ceil(s.length / 1.8) : 0; }
function truncate(text: string, n: number) { const s = String(text || '').replace(/\s+/g, ' '); return s.length > n ? s.slice(0, n) + '…' : s; }
function syncParams() {
  const p = selected.value?.params || {};
  Object.assign(paramsForm, {
    temperature: Number(p.temperature ?? DEFAULT_MODEL_PARAMS.temperature), top_p: Number(p.top_p ?? DEFAULT_MODEL_PARAMS.top_p),
    max_tokens: Number(p.max_tokens ?? DEFAULT_MODEL_PARAMS.max_tokens), context: Number(p.context ?? DEFAULT_MODEL_PARAMS.context),
    frequency_penalty: Number(p.frequency_penalty ?? DEFAULT_MODEL_PARAMS.frequency_penalty), presence_penalty: Number(p.presence_penalty ?? DEFAULT_MODEL_PARAMS.presence_penalty),
    stream: p.stream !== false,
  });
}
watch(() => selected.value?.id, () => { syncParams(); promptIndex.value = null; confirmDelete.value = false; }, { immediate: true });

async function duplicate() {
  if (!selected.value) return;
  const copy = await catalog.duplicatePreset(selected.value.id);
  toast.notify(`已复制为「${copy.name}」`);
}
async function removePreset() {
  if (!selected.value) return;
  const removed = await catalog.deletePreset(selected.value.id);
  confirmDelete.value = false; promptIndex.value = null;
  toast.notify(`已删除预设「${removed.name}」`, { actionLabel: '撤销', action: async () => { await catalog.restorePreset(removed); toast.notify('预设已恢复'); } });
}
async function togglePrompt(idx: number) {
  const preset = selected.value; if (!preset) return;
  const next = preset.prompts.map((p, i) => i === idx ? { ...p, enabled: !p.enabled } : p);
  await catalog.updatePreset(preset.id, { prompts: next });
}
async function movePrompt(idx: number, dir: number) {
  const preset = selected.value; if (!preset) return;
  const to = idx + dir;
  if (to < 0 || to >= preset.prompts.length) return;
  const next = preset.prompts.slice();
  [next[idx], next[to]] = [next[to], next[idx]];
  await catalog.updatePreset(preset.id, { prompts: next });
  if (promptIndex.value !== null) promptIndex.value = promptIndex.value === idx ? to : promptIndex.value === to ? idx : promptIndex.value;
}
function openPrompt(idx: number) {
  const p = selected.value?.prompts[idx];
  if (!p || p.special) return;
  promptIndex.value = idx; confirmPromptDelete.value = false;
  Object.assign(promptDraft, { name: p.name, role: p.rawRole || (p.role !== '—' ? p.role : 'system'), position: p.position || '相对', triggers: [...(p.triggers || [])], content: p.content || '', depth: p.depth == null ? '' : p.depth });
}
function closePrompt() { promptIndex.value = null; confirmPromptDelete.value = false; }
async function savePrompt() {
  const preset = selected.value; const idx = promptIndex.value;
  if (!preset || idx === null) return;
  if (!promptDraft.name.trim()) { toast.notify('提示词名称不能为空', { kind: 'error' }); return; }
  const rawDepth = promptDraft.depth === '' || promptDraft.depth === null ? null : Number(promptDraft.depth);
  const next = preset.prompts.map((p, i) => i === idx ? {
    ...p, name: promptDraft.name.trim(), role: promptDraft.role, rawRole: promptDraft.role, position: promptDraft.position,
    triggers: [...promptDraft.triggers], content: promptDraft.content, depth: promptDraft.position === '@历史' ? rawDepth : null,
    enabled: p.enabled,
  } : p);
  await catalog.updatePreset(preset.id, { prompts: next });
  toast.notify('提示词已保存');
  closePrompt();
}
async function addPrompt() {
  const preset = selected.value; if (!preset) return;
  const index = preset.prompts.length;
  const next = [...preset.prompts, { name: '新提示词', role: 'system', enabled: true, position: '相对', depth: null, triggers: ['正常', '继续', '重生成'], content: '', special: false, marker: false, identifier: '', rawRole: 'system' } as Prompt];
  await catalog.updatePreset(preset.id, { prompts: next });
  await nextTick();
  openPrompt(index);
}
async function removePrompt() {
  const preset = selected.value; const idx = promptIndex.value;
  if (!preset || idx === null) return;
  const oldPrompts = preset.prompts.map((p) => ({ ...p }));
  const removed = oldPrompts[idx];
  const next = oldPrompts.filter((_, i) => i !== idx);
  await catalog.updatePreset(preset.id, { prompts: next });
  closePrompt();
  toast.notify(`已删除提示词「${removed.name}」`, { actionLabel: '撤销', action: async () => { await catalog.updatePreset(preset.id, { prompts: oldPrompts }); } });
}
function resetParams() { Object.assign(paramsForm, { ...DEFAULT_MODEL_PARAMS }); }
async function saveParams(): Promise<boolean> {
  const preset = selected.value; if (!preset) return false;
  if (!paramsDirty.value) return true;
  const params = { ...preset.params, temperature: Number(paramsForm.temperature), top_p: Number(paramsForm.top_p), max_tokens: Math.round(Number(paramsForm.max_tokens)), context: Math.round(Number(paramsForm.context)), frequency_penalty: Number(paramsForm.frequency_penalty), presence_penalty: Number(paramsForm.presence_penalty), stream: !!paramsForm.stream };
  if (!Number.isFinite(params.temperature) || params.temperature < 0 || params.temperature > 2) { toast.notify('temperature 需在 0–2 之间', { kind: 'error' }); return false; }
  if (!Number.isFinite(params.top_p) || params.top_p < 0 || params.top_p > 1) { toast.notify('top_p 需在 0–1 之间', { kind: 'error' }); return false; }
  if (!Number.isFinite(params.max_tokens) || params.max_tokens < 1) { toast.notify('max_tokens 必须为正整数', { kind: 'error' }); return false; }
  if (!Number.isFinite(params.context) || params.context < 256) { toast.notify('context 不能小于 256', { kind: 'error' }); return false; }
  await catalog.updatePreset(preset.id, { params });
  syncParams();
  toast.notify('采样参数已保存');
  chat.refreshContext().catch(() => {});
  return true;
}
async function setCurrent() {
  const preset = selected.value; if (!preset) return;
  if (paramsDirty.value) { const ok = await saveParams(); if (!ok) return; }
  if (!preset.isDefault) await catalog.setDefaultPreset(preset.id);
  toast.notify(`已设为默认预设「${preset.name}」`);
  chat.refreshContext().catch(() => {});
}
function previewContext() { app.setView('chat'); chat.fullscreen = false; chat.inspectorOpen = true; chat.refreshContext().catch(() => {}); toast.notify('已打开本轮上下文检查器'); }
</script>

<template>
  <div class="view presets-view v-presets-view">
    <header class="view-header">
      <div class="view-heading">
        <h1 class="view-title">预设</h1>
        <span class="view-count mono">{{ catalog.presets.length }} 个对话预设</span>
        <span class="view-sub">提示词栈按实际发送顺序排列 · 修改会被对话检查器共用</span>
      </div>
      <div class="view-actions">
        <button v-if="selected" class="btn btn-secondary" type="button" @click="duplicate">复制当前预设</button>
        <button v-if="selected" class="btn btn-secondary btn-delete" type="button" @click="confirmDelete = true">删除预设</button>
        <button v-else class="btn btn-primary" type="button" @click="app.setView('import')">导入预设</button>
      </div>
    </header>
    <div v-if="!selected" class="empty-hero">
      <h2>还没有对话预设</h2>
      <p>导入一份 SillyTavern Chat Completion 预设后，可在这里编辑提示词栈、采样参数并设为默认。</p>
      <div class="empty-hero-actions"><button class="btn btn-primary" type="button" @click="app.setView('import')">导入预设</button></div>
    </div>
    <div v-else class="preset-layout">
      <aside class="preset-list">
        <div class="preset-list-head"><span class="side-title">对话补全预设</span><span class="mono side-total">{{ catalog.presets.length }}</span></div>
        <div class="v-preset-list-scroll">
          <button v-for="p in catalog.presets" :key="p.id" class="preset-item" :class="{ active: p.id === selected.id }" type="button" @click="catalog.selectPreset(p.id)">
            <span class="preset-item-top"><span class="preset-name">{{ p.name }}</span><span v-if="p.isDefault" class="tag accent">默认</span></span>
            <span class="preset-item-meta">{{ p.mode }} · {{ p.prompts.filter((x) => x.enabled).length }} 块启用</span>
            <span class="preset-item-meta mono">{{ p.prompts.length }} 个提示词块</span>
          </button>
        </div>
        <div class="sidebar-foot">仅 Chat Completion · 本地 SQLite</div>
      </aside>
      <section class="main-pane prompt-pane v-prompt-pane">
        <div class="preset-head">
          <div class="preset-heading"><h2 class="pane-title">{{ selected.name }}</h2><span class="tag">{{ selected.mode }}</span><span v-if="selected.isDefault" class="tag accent">默认预设</span><span v-if="paramsDirty" class="tag warn">参数未保存</span></div>
          <div class="preset-head-actions">
            <button class="btn btn-secondary btn-sm" type="button" @click="addPrompt">＋ 添加提示词</button>
            <button class="btn btn-secondary btn-sm" type="button" @click="previewContext">预览本轮上下文</button>
          </div>
        </div>
        <div v-if="confirmDelete" class="v-inline-confirm v-preset-delete-confirm" role="alert">
          <span>确认删除预设「{{ selected.name }}」及其中 {{ selected.prompts.length }} 个提示词块？使用它的会话将回退到默认或下一个可用预设。</span>
          <button class="btn btn-danger btn-sm" type="button" @click="removePreset">确认删除</button>
          <button class="btn btn-secondary btn-sm" type="button" @click="confirmDelete = false">取消</button>
        </div>
        <div class="prompt-table-wrap v-prompt-table-wrap">
          <table class="data-table prompt-table v-table">
            <thead><tr><th style="width:76px">顺序</th><th style="width:40px">启用</th><th style="width:88px">角色</th><th>提示词</th><th style="width:92px">位置</th><th style="width:54px">深度</th><th style="width:64px">≈tok</th></tr></thead>
            <tbody>
              <tr v-for="(p, idx) in selected.prompts" :key="p.id || idx" class="prompt-row" :class="{ 'row-disabled': !p.enabled, 'special-row': p.special, 'row-clickable': !p.special }" @click="openPrompt(idx)">
                <td>
                  <div class="prompt-order">
                    <span class="mono">{{ String(idx + 1).padStart(2, '0') }}</span>
                    <span class="move-btns">
                      <button class="icon-btn xs" type="button" title="上移提示词" :disabled="idx === 0" @click.stop="movePrompt(idx, -1)">↑</button>
                      <button class="icon-btn xs" type="button" title="下移提示词" :disabled="idx === selected.prompts.length - 1" @click.stop="movePrompt(idx, 1)">↓</button>
                    </span>
                  </div>
                </td>
                <td @click.stop>
                  <button class="cb" :class="{ on: p.enabled }" type="button" :disabled="!!p.special" :aria-pressed="p.enabled" :title="p.special ? '动态标记不可停用' : p.enabled ? '点击停用' : '点击启用'" @click="togglePrompt(idx)">{{ p.enabled && !p.special ? '✓' : '' }}</button>
                </td>
                <td><span class="role-token" :class="'role-' + (p.role === '—' ? 'marker' : p.role)">{{ p.role || '—' }}</span></td>
                <td>
                  <div class="prompt-name">{{ p.name }}<span v-if="p.special" class="tag">动态标记</span></div>
                  <div class="prompt-excerpt">{{ p.special ? (p.identifier ? `标识符：${p.identifier}` : '动态上下文') : truncate(p.content, 92) || '（空内容）' }}</div>
                </td>
                <td>{{ p.position || '—' }}{{ p.position === '@历史' && p.depth != null ? ` · ${p.depth}` : '' }}</td>
                <td class="mono">{{ p.special ? '动态' : p.depth == null ? '—' : p.depth }}</td>
                <td class="mono">{{ p.special ? '—' : tokens(p.content).toLocaleString() }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <div class="prompt-foot">
          <span>已启用 <strong class="mono">{{ enabledCount }}</strong> / {{ normalCount }} 个块 · 约 <strong class="mono">{{ totalTokens.toLocaleString() }}</strong> tokens（不含历史）</span>
          <span class="foot-note">点击一行编辑 · ↑↓ 调整实际发送顺序 · 标记行由角色卡 / 世界书 / 对话历史动态填充</span>
        </div>
      </section>
      <aside class="params-pane v-params-pane">
        <div class="params-head"><div><h2 class="pane-title">采样参数</h2><span class="foot-note">{{ settings.connected ? (settings.activeProvider?.model || '已连接') : '未连接模型' }}</span></div><span class="tag" :class="{ warn: paramsDirty }">{{ paramsDirty ? '未保存' : '已保存' }}</span></div>
        <div class="params-body">
          <label class="param-row"><span class="param-label mono">temperature</span><input v-model.number="paramsForm.temperature" class="input mono" type="number" min="0" max="2" step="0.05" /></label>
          <label class="param-row"><span class="param-label mono">top_p</span><input v-model.number="paramsForm.top_p" class="input mono" type="number" min="0" max="1" step="0.01" /></label>
          <label class="param-row"><span class="param-label mono">max_tokens</span><input v-model.number="paramsForm.max_tokens" class="input mono" type="number" min="64" max="32768" step="1" /></label>
          <label class="param-row"><span class="param-label mono">context</span><input v-model.number="paramsForm.context" class="input mono" type="number" min="2048" max="131072" step="256" /></label>
          <label class="param-row"><span class="param-label mono">frequency_penalty</span><input v-model.number="paramsForm.frequency_penalty" class="input mono" type="number" min="-2" max="2" step="0.05" /></label>
          <label class="param-row"><span class="param-label mono">presence_penalty</span><input v-model.number="paramsForm.presence_penalty" class="input mono" type="number" min="-2" max="2" step="0.05" /></label>
          <label class="check-row"><input v-model="paramsForm.stream" type="checkbox" /><span>流式输出</span><span class="mono dim">stream</span></label>
          <div class="params-divider"></div>
          <div class="params-note">修改采样参数后点击「保存参数」写入本机 SQLite；context 是本轮上下文的窗口上限。temperature 越高，叙事越不稳定。</div>
        </div>
        <div class="params-foot">
          <button class="btn btn-secondary btn-sm" type="button" @click="resetParams">重置</button>
          <span class="v-spacer"></span>
          <button class="btn btn-secondary btn-sm" type="button" :disabled="!paramsDirty" @click="saveParams">保存参数</button>
          <button class="btn btn-primary btn-sm" type="button" :disabled="selected.isDefault && !paramsDirty" @click="setCurrent">设为默认</button>
        </div>
      </aside>
    </div>
    <div v-if="editingPrompt" class="overlay-layer">
      <div class="overlay-scrim" @click="closePrompt"></div>
      <aside class="overlay-drawer prompt-drawer v-prompt-drawer" role="dialog" aria-modal="true" aria-label="编辑提示词">
        <header class="overlay-head"><div><div class="overlay-title">编辑提示词</div><div class="overlay-sub">{{ selected?.name }} · 位置顺序 {{ (promptIndex ?? 0) + 1 }}</div></div><button class="icon-btn" type="button" aria-label="关闭编辑抽屉" @click="closePrompt">×</button></header>
        <form class="drawer-form" @submit.prevent="savePrompt">
          <div class="drawer-body">
            <label class="form-row"><span>名称</span><input v-model="promptDraft.name" class="input" type="text" maxlength="60" required /></label>
            <div class="form-pair">
              <label class="form-row"><span>角色</span><select v-model="promptDraft.role" class="select"><option value="system">system</option><option value="user">user</option><option value="assistant">assistant</option></select></label>
              <label class="form-row"><span>位置</span><select v-model="promptDraft.position" class="select"><option value="相对">相对</option><option value="@历史">@历史</option></select></label>
            </div>
            <div class="form-row"><span>触发条件</span><div class="check-inline-group v-check-list"><label v-for="t in allTriggers" :key="t" class="check-inline"><input v-model="promptDraft.triggers" type="checkbox" :value="t" /><span>{{ t }}</span></label></div></div>
            <label class="form-row"><span>内容 <small>≈ {{ tokens(promptDraft.content).toLocaleString() }} tokens</small></span><textarea v-model="promptDraft.content" class="textarea prompt-content" rows="11"></textarea></label>
            <label class="form-row"><span>@历史深度 <small>仅位置为 @历史 时生效</small></span><input v-model="promptDraft.depth" class="input mono" type="number" min="0" max="20" placeholder="例如 4" /></label>
            <div class="read-note">保存后，提示词栈、token 估算与对话检查器共用同一份数据并写入本机 SQLite。内容支持 char / user / lastMessage / charPrompt 宏与 if/else 条件宏。</div>
            <div v-if="confirmPromptDelete" class="v-inline-confirm" role="alert">
              <span>确认删除提示词「{{ promptDraft.name }}」？可从提示中撤销。</span>
              <button class="btn btn-danger btn-sm" type="button" @click="removePrompt">确认删除</button>
              <button class="btn btn-secondary btn-sm" type="button" @click="confirmPromptDelete = false">取消</button>
            </div>
          </div>
          <footer class="drawer-foot">
            <button class="btn btn-secondary btn-delete" type="button" @click="confirmPromptDelete = true">删除提示词</button>
            <div class="drawer-foot-actions"><button class="btn btn-secondary" type="button" @click="closePrompt">取消</button><button class="btn btn-primary" type="submit">保存提示词</button></div>
          </footer>
        </form>
      </aside>
    </div>
  </div>
</template>
