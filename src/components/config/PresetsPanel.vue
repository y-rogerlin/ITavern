<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue';
import type { ModelKind, Preset, Prompt } from '../../types';
import { useCatalogStore } from '../../stores/catalog';
import { useToastStore } from '../../stores/toast';
import { MODEL_KINDS, MODEL_KIND_META } from '../../constants/models';
import ModelParamsEditor from './ModelParamsEditor.vue';

const catalog = useCatalogStore();
const toast = useToastStore();
const filterKind = ref<'all' | ModelKind>('all');
const addOpen = ref(false);
const newPreset = reactive({ name: '', kind: 'chat' as ModelKind });
const draftParams = ref<Record<string, any>>({});
const draftExtraText = ref('{}');
const draftHeadersText = ref('{}');
const promptIndex = ref<number | null>(null);
const confirmDelete = ref(false);
const promptDraft = reactive({ name: '', role: 'system', position: '相对', depth: '' as string | number, triggers: [] as string[], content: '' });
const allTriggers = ['正常', '继续', 'Swipe', '重生成', '静默'];
const visible = computed(() => filterKind.value === 'all' ? catalog.presets : catalog.presets.filter((p) => (p.kind || 'chat') === filterKind.value));
const selected = computed<Preset | null>(() => catalog.selectedPreset);
const kind = computed<ModelKind>(() => (selected.value?.kind || 'chat') as ModelKind);
const meta = computed(() => MODEL_KIND_META[kind.value]);
const editingPrompt = computed<Prompt | null>(() => promptIndex.value === null ? null : selected.value?.prompts[promptIndex.value] || null);
const counts = computed(() => Object.fromEntries(MODEL_KINDS.map((k) => [k, catalog.presets.filter((p) => (p.kind || 'chat') === k).length])) as Record<ModelKind, number>);
function tokens(text: string) { const s = String(text || ''); return s ? Math.ceil(s.length / 1.8) : 0; }

function syncDraft() {
  const p = selected.value; if (!p) return;
  draftParams.value = JSON.parse(JSON.stringify(p.params || {}));
  draftExtraText.value = JSON.stringify(p.extraParams || {}, null, 2);
  draftHeadersText.value = JSON.stringify(p.extraHeaders || {}, null, 2);
  promptIndex.value = null; confirmDelete.value = false;
}
watch(() => selected.value?.id, syncDraft, { immediate: true });
function choosePreset(id: string) { catalog.selectPreset(id); }
function parseObject(text: string, field: string, stringsOnly = false): Record<string, any> | null {
  let obj: any;
  try { obj = JSON.parse(text.trim() || '{}'); } catch (err) { toast.notify(`${field} 不是合法 JSON：${err instanceof Error ? err.message : String(err)}`, { kind: 'error' }); return null; }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) { toast.notify(`${field} 必须是 JSON 对象`, { kind: 'error' }); return null; }
  if (stringsOnly) for (const [k, v] of Object.entries(obj)) {
    if (typeof v !== 'string' && typeof v !== 'number') { toast.notify(`${field}.${k} 必须是字符串或数字`, { kind: 'error' }); return null; }
    if (/\r|\n/.test(String(v))) { toast.notify(`${field}.${k} 不能包含换行`, { kind: 'error' }); return null; }
  }
  return obj;
}
async function saveOverrides() {
  const p = selected.value; if (!p) return;
  const extra = parseObject(draftExtraText.value, '自定义参数'); if (!extra) return;
  const headers = parseObject(draftHeadersText.value, '自定义请求头', true); if (!headers) return;
  try {
    await catalog.updatePreset(p.id, { params: JSON.parse(JSON.stringify(draftParams.value)), extraParams: extra, extraHeaders: headers });
    toast.notify('预设参数与自定义覆盖已保存（优先级高于模型高级设置）');
    syncDraft();
  } catch (err) { toast.notify('保存失败：' + (err instanceof Error ? err.message : String(err)), { kind: 'error' }); }
}
async function saveName() {
  const p = selected.value; if (!p || !p.name.trim()) return;
  await catalog.updatePreset(p.id, { name: p.name.trim() });
}
async function createNew() {
  if (!newPreset.name.trim()) { toast.notify('预设名称不能为空', { kind: 'error' }); return; }
  try {
    const k = newPreset.kind;
    const p = await catalog.createPreset({ name: newPreset.name.trim(), kind: k, mode: k === 'chat' ? 'Chat Completion' : MODEL_KIND_META[k].label, params: {}, extraParams: {}, extraHeaders: {}, prompts: [], isDefault: false });
    addOpen.value = false; newPreset.name = ''; filterKind.value = 'all'; catalog.selectPreset(p.id);
    toast.notify(`已创建${MODEL_KIND_META[k].label}预设；请设置参数/覆盖，再到「配置」页与模型保存为配置`);
  } catch (err) { toast.notify('创建预设失败：' + (err instanceof Error ? err.message : String(err)), { kind: 'error' }); }
}
async function duplicate() { if (!selected.value) return; const copy = await catalog.duplicatePreset(selected.value.id); toast.notify(`已复制为「${copy.name}」`); }
async function removePreset() {
  if (!selected.value) return; const removed = await catalog.deletePreset(selected.value.id); confirmDelete.value = false;
  toast.notify(`已删除预设「${removed.name}」及关联配置`, { actionLabel: '撤销', action: async () => { await catalog.restorePreset(removed); toast.notify('预设已恢复；请到「配置」页重新保存关联配置'); } });
}
async function setDefault() { if (!selected.value) return; await catalog.setDefaultPreset(selected.value.id); toast.notify(`已设为默认对话预设「${selected.value.name}」`); }
async function togglePrompt(idx: number) { const p = selected.value; if (!p) return; const next = p.prompts.map((x, i) => i === idx ? { ...x, enabled: !x.enabled } : x); await catalog.updatePreset(p.id, { prompts: next }); }
async function movePrompt(idx: number, dir: number) {
  const p = selected.value; if (!p) return; const to = idx + dir; if (to < 0 || to >= p.prompts.length) return;
  const next = p.prompts.slice(); [next[idx], next[to]] = [next[to], next[idx]]; await catalog.updatePreset(p.id, { prompts: next });
  if (promptIndex.value !== null) promptIndex.value = promptIndex.value === idx ? to : promptIndex.value === to ? idx : promptIndex.value;
}
function openPrompt(idx: number) {
  const p = selected.value?.prompts[idx]; if (!p || p.special) return;
  promptIndex.value = idx;
  Object.assign(promptDraft, { name: p.name, role: p.rawRole || (p.role !== '—' ? p.role : 'system'), position: p.position || '相对', triggers: [...(p.triggers || [])], content: p.content || '', depth: p.depth == null ? '' : p.depth });
}
function toggleTrigger(t: string) { const i = promptDraft.triggers.indexOf(t); if (i >= 0) promptDraft.triggers.splice(i, 1); else promptDraft.triggers.push(t); }
async function savePrompt() {
  const p = selected.value; const idx = promptIndex.value; if (!p || idx === null) return;
  if (!promptDraft.name.trim()) { toast.notify('提示词名称不能为空', { kind: 'error' }); return; }
  const depth = promptDraft.depth === '' || promptDraft.depth === null ? null : Number(promptDraft.depth);
  const next = p.prompts.map((x, i) => i === idx ? { ...x, name: promptDraft.name.trim(), role: promptDraft.role, rawRole: promptDraft.role, position: promptDraft.position, triggers: [...promptDraft.triggers], content: promptDraft.content, depth: promptDraft.position === '@历史' ? depth : null } : x);
  await catalog.updatePreset(p.id, { prompts: next }); toast.notify('提示词已保存'); promptIndex.value = null;
}
async function addPrompt() {
  const p = selected.value; if (!p) return;
  const next = [...p.prompts, { name: '新提示词', role: 'system', enabled: true, position: '相对', depth: null, triggers: ['正常', '继续', '重生成'], content: '', special: false, marker: false, identifier: '', rawRole: 'system' } as Prompt];
  await catalog.updatePreset(p.id, { prompts: next }); promptIndex.value = next.length - 1;
  Object.assign(promptDraft, { name: '新提示词', role: 'system', position: '相对', depth: '', triggers: ['正常', '继续', '重生成'], content: '' });
}
async function removePrompt() {
  const p = selected.value; const idx = promptIndex.value; if (!p || idx === null) return;
  const old = p.prompts.map((x) => ({ ...x })); const removed = old[idx]; const next = old.filter((_, i) => i !== idx);
  await catalog.updatePreset(p.id, { prompts: next }); promptIndex.value = null;
  toast.notify(`已删除提示词「${removed.name}」`, { actionLabel: '撤销', action: async () => { await catalog.updatePreset(p.id, { prompts: old }); } });
}
</script>

<template>
  <div class="v-config-panel v-presets-panel">
    <div class="v-config-panel-head">
      <div><h2>预设</h2><p>对话预设有提示词栈；所有类型预设都可定义类型化参数覆盖、自定义参数与自定义请求头，<strong>同名字段永远优先于模型高级设置</strong>，未填写的字段继承模型。</p></div>
      <button class="btn btn-primary btn-sm" type="button" data-action="preset-add" @click="addOpen = !addOpen">＋ 新建预设</button>
    </div>
    <form v-if="addOpen" class="v-preset-create" data-preset-create @submit.prevent="createNew">
      <label class="form-row"><span>预设名称</span><input v-model="newPreset.name" class="input" data-preset-new-name placeholder="例如 深夜克制冷感" /></label>
      <label class="form-row"><span>类型</span><select v-model="newPreset.kind" class="select" data-preset-new-kind><option v-for="k in MODEL_KINDS" :key="k" :value="k">{{ MODEL_KIND_META[k].label }}</option></select></label>
      <button class="btn btn-primary btn-sm" type="submit" data-action="preset-create">创建</button>
    </form>
    <div class="v-kind-tabs compact" role="tablist" aria-label="预设类型筛选">
      <button class="v-filter-chip" :class="{ active: filterKind === 'all' }" type="button" data-preset-filter="all" @click="filterKind = 'all'">全部 {{ catalog.presets.length }}</button>
      <button v-for="k in MODEL_KINDS" :key="k" class="v-filter-chip" :class="{ active: filterKind === k }" type="button" :data-preset-filter="k" @click="filterKind = k">{{ MODEL_KIND_META[k].label }} {{ counts[k] }}</button>
    </div>
    <div class="v-preset-layout">
      <aside class="v-preset-side">
        <button v-for="p in visible" :key="p.id" class="v-preset-row" :class="{ active: selected?.id === p.id }" type="button" :data-preset-id="p.id" @click="choosePreset(p.id)">
          <span class="v-preset-row-main"><strong>{{ p.name }}</strong><small>{{ MODEL_KIND_META[(p.kind || 'chat') as ModelKind]?.label }} · {{ (p.kind || 'chat') === 'chat' ? p.prompts.length + ' 个提示词块' : Object.keys(p.params || {}).length + ' 项参数覆盖' }}</small></span>
          <span v-if="p.isDefault" class="tag accent">默认</span>
        </button>
        <div v-if="!visible.length" class="empty-inline">该类型还没有预设。可点击「新建预设」，或到导入页导入。</div>
      </aside>
      <section v-if="selected" class="v-preset-editor" data-preset-editor>
        <div class="v-preset-head">
          <div class="v-preset-title"><input class="input v-preset-name-input" :value="selected.name" aria-label="预设名称" @change="selected.name = ($event.target as HTMLInputElement).value; saveName()" /><span class="tag">{{ meta.label }}</span><span v-if="selected.isDefault" class="tag accent">默认对话预设</span></div>
          <div class="v-preset-actions">
            <button v-if="kind === 'chat' && !selected.isDefault" class="btn btn-secondary btn-sm" type="button" @click="setDefault">设为默认对话预设</button>
            <button class="btn btn-secondary btn-sm" type="button" data-action="preset-duplicate" @click="duplicate">复制</button>
            <button class="btn btn-secondary btn-sm btn-delete" type="button" data-action="preset-delete" @click="confirmDelete = true">删除预设</button>
          </div>
        </div>
        <div v-if="confirmDelete" class="v-inline-confirm" role="alert"><span>确认删除预设「{{ selected.name }}」？引用它的配置会一起移除，可在提示中撤销恢复预设（关联配置需重新保存）。</span><button class="btn btn-danger btn-sm" type="button" @click="removePreset">确认删除</button><button class="btn btn-secondary btn-sm" type="button" @click="confirmDelete = false">取消</button></div>
        <div v-if="kind === 'chat'" class="v-preset-prompts" data-chat-prompts>
          <div class="v-preset-section-title">提示词栈 <span class="foot-note">{{ selected.prompts.filter((x) => x.enabled).length }} / {{ selected.prompts.length }} 启用 · 约 {{ selected.prompts.filter((x) => x.enabled && !x.special).reduce((n, x) => n + tokens(x.content), 0) }} tok</span><button class="btn btn-secondary btn-sm" type="button" data-action="prompt-add" @click="addPrompt">＋ 提示词</button></div>
          <div class="v-prompt-list">
            <div v-for="(p, i) in selected.prompts" :key="(p.id || '') + i" class="v-prompt-row" :class="{ disabled: !p.enabled, active: promptIndex === i, special: p.special }" :data-prompt-index="i">
              <button class="v-prompt-toggle" type="button" :title="p.enabled ? '停用' : '启用'" :data-action="'prompt-toggle-' + i" @click="togglePrompt(i)">{{ p.enabled ? '●' : '○' }}</button>
              <button class="v-prompt-main" type="button" :disabled="!!p.special" @click="openPrompt(i)"><strong>{{ p.name }}</strong><small>{{ p.role }} · {{ p.position }}{{ p.special ? ' · 内置标记' : '' }} · {{ tokens(p.content) }} tok</small></button>
              <span class="v-prompt-arrows"><button type="button" class="v-text-btn" title="上移" :disabled="i === 0" @click="movePrompt(i, -1)">↑</button><button type="button" class="v-text-btn" title="下移" :disabled="i === selected.prompts.length - 1" @click="movePrompt(i, 1)">↓</button></span>
            </div>
          </div>
          <div v-if="editingPrompt && promptIndex !== null" class="v-prompt-editor" data-prompt-editor>
            <div class="v-prompt-editor-grid">
              <label class="form-row"><span>名称</span><input v-model="promptDraft.name" class="input" data-prompt-field="name" /></label>
              <label class="form-row"><span>角色</span><select v-model="promptDraft.role" class="select" data-prompt-field="role"><option value="system">system</option><option value="user">user</option><option value="assistant">assistant</option></select></label>
              <label class="form-row"><span>位置</span><select v-model="promptDraft.position" class="select" data-prompt-field="position"><option value="相对">相对</option><option value="@历史">@历史深度</option></select></label>
              <label v-if="promptDraft.position === '@历史'" class="form-row"><span>深度</span><input v-model.number="promptDraft.depth" class="input mono" type="number" min="0" max="100" data-prompt-field="depth" /></label>
            </div>
            <div class="v-prompt-triggers"><span class="field-label">触发条件</span><label v-for="t in allTriggers" :key="t"><input type="checkbox" :checked="promptDraft.triggers.includes(t)" @change="toggleTrigger(t)" />{{ t }}</label></div>
            <label class="form-row"><span>提示词内容</span><textarea v-model="promptDraft.content" class="textarea" rows="6" data-prompt-field="content"></textarea></label>
            <div class="v-prompt-editor-actions"><button class="btn btn-primary btn-sm" type="button" data-action="prompt-save" @click="savePrompt">保存提示词</button><button class="btn btn-secondary btn-sm btn-delete" type="button" data-action="prompt-delete" @click="removePrompt">删除提示词</button><button class="btn btn-secondary btn-sm" type="button" @click="promptIndex = null">关闭</button></div>
          </div>
        </div>
        <div v-else class="v-service-preset-note">该预设属于「{{ meta.label }}」类型，没有对话提示词栈；它作为参数覆盖层与对应类型模型组成配置。</div>
        <div class="v-preset-section-title">类型化参数覆盖 <span class="foot-note">留空＝继承模型高级设置；填写＝覆盖模型值</span></div>
        <ModelParamsEditor v-model="draftParams" :kind="kind" override scope="preset" />
        <div class="v-preset-json-grid">
          <label class="form-row"><span>自定义参数覆盖（JSON 对象）<small>同名键覆盖模型自定义参数；预设优先</small></span><textarea v-model="draftExtraText" class="textarea mono" data-preset-extra rows="6" spellcheck="false"></textarea></label>
          <label class="form-row"><span>自定义请求头覆盖（JSON 对象）<small>同名头忽略大小写覆盖模型；预设优先</small></span><textarea v-model="draftHeadersText" class="textarea mono" data-preset-headers rows="6" spellcheck="false"></textarea></label>
        </div>
        <div class="v-preset-save-row"><button class="btn btn-primary btn-sm" type="button" data-action="preset-save-overrides" @click="saveOverrides">保存预设参数与覆盖</button><span class="foot-note">经典对话与新建演出立即使用新值；已开场演出保留开场快照。</span></div>
      </section>
      <section v-else class="v-preset-editor empty-inline">还没有预设。导入 SillyTavern 预设或点击「新建预设」创建。</section>
    </div>
  </div>
</template>

<style scoped>
.v-kind-tabs.compact { padding: 4px; gap: 4px; }
.v-filter-chip { padding: 4px 9px; border: 1px solid transparent; background: transparent; color: var(--text-3); font-size: 10.5px; cursor: pointer; }
.v-filter-chip:hover { color: var(--text); background: var(--surface-raised); }
.v-filter-chip.active { color: var(--text-strong); border-color: var(--accent); background: var(--surface-raised); }
.v-preset-create { display: flex; flex-wrap: wrap; gap: 8px 12px; align-items: flex-end; padding: 9px 10px; border: 1px solid var(--line-2); background: var(--surface-canvas); }
.v-preset-create .form-row { margin: 0; gap: 3px; min-width: 190px; }
.v-preset-layout { display: grid; grid-template-columns: minmax(210px, 280px) minmax(0, 1fr); gap: 10px; align-items: start; }
.v-preset-side { display: flex; flex-direction: column; gap: 3px; max-height: 72vh; overflow-y: auto; }
.v-preset-row { display: flex; align-items: center; justify-content: space-between; gap: 6px; padding: 7px 8px; border: 1px solid transparent; background: transparent; color: var(--text-2); text-align: left; cursor: pointer; }
.v-preset-row:hover { background: var(--surface-raised); color: var(--text); }
.v-preset-row.active { border-color: var(--line-2); background: var(--surface-raised); box-shadow: inset 2px 0 0 var(--accent); }
.v-preset-row-main { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
.v-preset-row-main strong { color: var(--text-strong); font-size: 11.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.v-preset-row-main small { color: var(--text-3); font-size: 9.4px; }
.v-preset-editor { display: flex; flex-direction: column; gap: 10px; padding: 11px 12px; border: 1px solid var(--line-2); background: var(--surface-canvas); min-width: 0; }
.v-preset-head { display: flex; justify-content: space-between; align-items: center; gap: 10px; flex-wrap: wrap; }
.v-preset-title { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.v-preset-name-input { width: 220px; height: 29px; font-size: 12px; font-weight: 600; }
.v-preset-actions { display: flex; gap: 5px; flex-wrap: wrap; }
.v-preset-section-title { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; color: var(--text-strong); font-size: 11.5px; font-weight: 600; padding-top: 4px; border-top: 1px solid var(--line); }
.v-preset-section-title .foot-note { margin-right: auto; }
.v-prompt-list { display: flex; flex-direction: column; gap: 3px; }
.v-prompt-row { display: flex; align-items: center; gap: 5px; padding: 4px 6px; border: 1px solid var(--line); background: var(--surface-raised); }
.v-prompt-row.disabled { opacity: .55; }
.v-prompt-row.active { border-color: var(--accent); }
.v-prompt-row.special { background: var(--surface-canvas); }
.v-prompt-toggle { border: 0; background: transparent; color: var(--accent-hover); cursor: pointer; font-size: 11px; padding: 2px 4px; }
.v-prompt-main { flex: 1; min-width: 0; display: flex; flex-direction: column; align-items: flex-start; gap: 1px; border: 0; background: transparent; color: inherit; cursor: pointer; text-align: left; }
.v-prompt-main:disabled { cursor: default; }
.v-prompt-main strong { color: var(--text-strong); font-size: 10.8px; }
.v-prompt-main small { color: var(--text-3); font-size: 9.4px; }
.v-prompt-arrows { display: inline-flex; gap: 2px; }
.v-prompt-editor { display: flex; flex-direction: column; gap: 8px; padding: 9px 10px; border: 1px solid var(--line-2); background: var(--surface-raised); }
.v-prompt-editor-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 7px 10px; }
.v-prompt-editor .form-row { margin: 0; gap: 3px; }
.v-prompt-triggers { display: flex; flex-wrap: wrap; gap: 6px 10px; align-items: center; font-size: 10.5px; color: var(--text-2); }
.v-prompt-triggers label { display: inlineflex; display: inline-flex; align-items: center; gap: 3px; }
.v-prompt-editor-actions, .v-preset-save-row { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; }
.v-service-preset-note { padding: 7px 9px; border-left: 2px solid var(--memory); background: var(--surface-raised); color: var(--text-2); font-size: 10.5px; }
.v-preset-json-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 9px 12px; }
.v-preset-json-grid .form-row { margin: 0; gap: 3px; }
@media (max-width: 860px) { .v-preset-layout { grid-template-columns: 1fr; } .v-preset-side { max-height: 180px; } .v-preset-name-input { width: 160px; } }
</style>
