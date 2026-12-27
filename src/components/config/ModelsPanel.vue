<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue';
import type { ModelKind, Provider } from '../../types';
import { useSettingsStore } from '../../stores/settings';
import { useToastStore } from '../../stores/toast';
import { MODEL_KINDS, MODEL_KIND_META, emptyModelDefaults } from '../../constants/models';
import { PROVIDERS } from '../../constants/providers';
import { post } from '../../services/api';
import ModelParamsEditor from './ModelParamsEditor.vue';

const settings = useSettingsStore();
const toast = useToastStore();
const activeKind = ref<ModelKind>('chat');
const selectedId = ref<string | null>(null);
const addOpen = ref(false);
const addTab = ref<'basic' | 'params' | 'extra' | 'headers'>('basic');
const editTab = ref<'basic' | 'params' | 'extra' | 'headers'>('basic');
const confirmDeleteId = ref<string | null>(null);
const testing = ref<'' | 'add' | 'edit'>('');
const testResult = ref<{ target: 'add' | 'edit'; ok: boolean; message: string; models: string[] } | null>(null);
const models = computed(() => settings.providers.filter((p) => (p.kind || 'chat') === activeKind.value));
const selected = computed<Provider | null>(() => models.value.find((p) => p.id === selectedId.value) || null);
const kindCounts = computed(() => Object.fromEntries(MODEL_KINDS.map((k) => [k, settings.providers.filter((p) => (p.kind || 'chat') === k).length])) as Record<ModelKind, number>);
const templateChoices = PROVIDERS.filter((p) => p.available);
const addTabs = computed(() => ([
  { id: 'basic', label: '基础连接' }, { id: 'params', label: `高级参数 · ${MODEL_KIND_META[activeKind.value].label}` },
  { id: 'extra', label: '自定义参数' }, { id: 'headers', label: '自定义请求头' },
] as const));
const editTabs = computed(() => ([
  { id: 'basic', label: '基础连接' }, { id: 'params', label: `高级参数 · ${MODEL_KIND_META[activeKind.value].label}` },
  { id: 'extra', label: '自定义参数' }, { id: 'headers', label: '自定义请求头' },
] as const));

interface Draft { kind: ModelKind; name: string; template: string; baseUrl: string; apiKey: string; model: string; timeout: number; proxy: string; }
function blankDraft(kind: ModelKind): Draft { return { kind, name: '', template: 'openai-compatible', baseUrl: '', apiKey: '', model: '', timeout: 120, proxy: '' }; }
const draft = reactive<Draft>(blankDraft('chat'));
const draftDefaults = ref<Record<string, any>>({});
const draftExtra = ref<Record<string, any>>({});
const draftHeaders = ref<Record<string, string>>({});
const draftExtraText = ref('{}');
const draftHeadersText = ref('{}');
const edit = reactive<Draft>(blankDraft('chat'));
const editDefaults = ref<Record<string, any>>({});
const editExtraText = ref('{}');
const editHeadersText = ref('{}');
const editExtra = ref<Record<string, any>>({});
const editHeaders = ref<Record<string, string>>({});

function parseObject(text: string, field: string, stringsOnly = false): Record<string, any> | null {
  let obj: any;
  try { obj = JSON.parse(text.trim() || '{}'); } catch (err) { toast.notify(`${field} 不是合法 JSON：${err instanceof Error ? err.message : String(err)}`, { kind: 'error' }); return null; }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) { toast.notify(`${field} 必须是 JSON 对象（键→值），不能是数组或字符串`, { kind: 'error' }); return null; }
  if (stringsOnly) {
    for (const [k, v] of Object.entries(obj)) {
      if (typeof v !== 'string' && typeof v !== 'number') { toast.notify(`${field}.${k} 必须是字符串或数字`, { kind: 'error' }); return null; }
      if (/\r|\n/.test(String(v))) { toast.notify(`${field}.${k} 不能包含换行`, { kind: 'error' }); return null; }
    }
  }
  return obj;
}
function selectKind(kind: ModelKind) { activeKind.value = kind; addOpen.value = false; confirmDeleteId.value = null; selectedId.value = models.value[0]?.id || null; editTab.value = 'basic'; }
watch(models, () => { if (!selectedId.value || !models.value.some((p) => p.id === selectedId.value)) selectedId.value = models.value[0]?.id || null; }, { immediate: true });
watch(selected, (p) => {
  testResult.value = null; testing.value = '';
  if (!p) return;
  Object.assign(edit, { kind: p.kind || 'chat', name: p.name || '', template: p.template || 'openai-compatible', baseUrl: p.baseUrl || '', apiKey: p.apiKey || '', model: p.model || '', timeout: Number(p.timeout || 120), proxy: p.proxy || '' });
  editDefaults.value = JSON.parse(JSON.stringify(p.defaults || {}));
  editExtra.value = JSON.parse(JSON.stringify(p.extraParams || {})); editHeaders.value = JSON.parse(JSON.stringify(p.extraHeaders || {}));
  editExtraText.value = JSON.stringify(p.extraParams || {}, null, 2); editHeadersText.value = JSON.stringify(p.extraHeaders || {}, null, 2);
}, { immediate: true });

function openAdd() {
  const kind = activeKind.value;
  Object.assign(draft, blankDraft(kind));
  draftDefaults.value = emptyModelDefaults(kind); draftExtra.value = {}; draftHeaders.value = {}; draftExtraText.value = '{}'; draftHeadersText.value = '{}';
  addTab.value = 'basic'; addOpen.value = true; confirmDeleteId.value = null; testResult.value = null; testing.value = '';
}
async function testConnection(target: 'add' | 'edit') {
  if (testing.value) return;
  const form = target === 'add' ? draft : edit;
  if (!form.baseUrl.trim()) { toast.notify('测试连接前请填写 Base URL', { kind: 'error' }); return; }
  if (!form.model.trim()) { toast.notify('测试连接前请填写模型 ID', { kind: 'error' }); return; }
  testing.value = target; testResult.value = null;
  try {
    const res = await post<{ ok: boolean; error?: string; detail?: string; models?: string[] }>('/api/providers/test', { connection: {
      baseUrl: form.baseUrl.trim(), apiKey: form.apiKey || '', model: form.model.trim(), timeout: Math.max(1, Math.min(3600, Math.round(Number(form.timeout) || 120))), proxy: form.proxy.trim(),
    } });
    const models = Array.isArray(res.models) ? res.models.slice(0, 5) : [];
    testResult.value = { target, ok: !!res.ok, message: res.ok ? (res.detail || '连接成功') + (models.length ? ' · ' + models.join('、') : '') : (res.error || '连接失败'), models };
    toast.notify(res.ok ? `连接成功：${form.name || form.model}` : `连接失败：${res.error || '请检查地址与密钥'}`, { kind: res.ok ? 'ok' : 'error' });
  } catch (err) {
    testResult.value = { target, ok: false, message: err instanceof Error ? err.message : String(err), models: [] };
  } finally { testing.value = ''; }
}
function onTemplate(e: Event) {
  const id = (e.target as HTMLSelectElement).value;
  const t = PROVIDERS.find((x) => x.id === id);
  draft.template = id;
  if (t) { draft.name = t.name === 'OpenAI Compatible' ? (draft.name || '') : t.name; draft.baseUrl = t.baseUrl || ''; draft.model = t.model || ''; }
}
async function saveNew() {
  if (!draft.name.trim()) { toast.notify('模型名称不能为空', { kind: 'error' }); return; }
  if (!draft.baseUrl.trim()) { toast.notify('Base URL 不能为空', { kind: 'error' }); return; }
  if (!draft.model.trim()) { toast.notify('模型 ID 不能为空', { kind: 'error' }); return; }
  const extra = parseObject(draftExtraText.value, '自定义参数'); if (!extra) { addTab.value = 'extra'; return; }
  const headers = parseObject(draftHeadersText.value, '自定义请求头', true); if (!headers) { addTab.value = 'headers'; return; }
  try {
    const p = await settings.createProvider({ kind: draft.kind, name: draft.name.trim(), template: draft.template, baseUrl: draft.baseUrl.trim(), apiKey: draft.apiKey, model: draft.model.trim(), timeout: Math.max(1, Math.min(3600, Math.round(Number(draft.timeout) || 120))), proxy: draft.proxy.trim(), defaults: JSON.parse(JSON.stringify(draftDefaults.value)), extraParams: extra, extraHeaders: headers });
    activeKind.value = p.kind || draft.kind; selectedId.value = p.id; addOpen.value = false;
    toast.notify(`已添加${MODEL_KIND_META[activeKind.value].label}「${p.name}」。请到「配置」页选择它与一个${MODEL_KIND_META[activeKind.value].label}预设保存为配置。`);
  } catch (err) { toast.notify('保存模型失败：' + (err instanceof Error ? err.message : String(err)), { kind: 'error' }); }
}
async function saveEdit() {
  if (!selected.value) return;
  if (!edit.name.trim()) { toast.notify('模型名称不能为空', { kind: 'error' }); return; }
  if (!edit.baseUrl.trim()) { toast.notify('Base URL 不能为空', { kind: 'error' }); return; }
  if (!edit.model.trim()) { toast.notify('模型 ID 不能为空', { kind: 'error' }); return; }
  const extra = parseObject(editExtraText.value, '自定义参数'); if (!extra) { editTab.value = 'extra'; return; }
  const headers = parseObject(editHeadersText.value, '自定义请求头', true); if (!headers) { editTab.value = 'headers'; return; }
  try {
    await settings.updateProvider(selected.value.id, { name: edit.name.trim(), baseUrl: edit.baseUrl.trim(), apiKey: edit.apiKey, model: edit.model.trim(), timeout: Math.max(1, Math.min(3600, Math.round(Number(edit.timeout) || 120))), proxy: edit.proxy.trim(), defaults: JSON.parse(JSON.stringify(editDefaults.value)), extraParams: extra, extraHeaders: headers });
    toast.notify('模型高级设置已保存；引用它的配置会实时使用新值，已开场演出保留开场快照');
  } catch (err) { toast.notify('保存失败：' + (err instanceof Error ? err.message : String(err)), { kind: 'error' }); }
}
async function removeModel(p: Provider) {
  confirmDeleteId.value = null;
  try {
    const removed = await settings.deleteProvider(p.id);
    toast.notify(`已删除模型「${removed.name}」及关联配置`, { actionLabel: '撤销', action: async () => { try { await settings.restoreProvider(removed); toast.notify('模型与配置已恢复'); } catch (err) { toast.notify('撤销失败：' + (err instanceof Error ? err.message : String(err)), { kind: 'error' }); } } });
  } catch (err) { toast.notify('删除失败：' + (err instanceof Error ? err.message : String(err)), { kind: 'error' }); }
}
</script>

<template>
  <div class="v-config-panel v-models-panel">
    <div class="v-config-panel-head">
      <div><h2>模型</h2><p>按模型类型管理连接、协议参数与默认高级设置。「测试连接」直接验证当前表单（含未保存修改）。对话会可在顶部直接选择对话模型并可选叠加预设，或改用保存的完整配置；无需为每个会话重复创建配置。</p></div>
      <button class="btn btn-primary btn-sm" type="button" data-action="model-add" @click="openAdd">＋ 添加模型</button>
    </div>
    <div class="v-kind-tabs" role="tablist" aria-label="模型类型">
      <button v-for="k in MODEL_KINDS" :key="k" class="v-kind-tab" :class="{ active: activeKind === k }" type="button" role="tab" :aria-selected="activeKind === k" :data-kind-tab="k" @click="selectKind(k)">
        <span class="v-kind-glyph">{{ MODEL_KIND_META[k].glyph }}</span><span><strong>{{ MODEL_KIND_META[k].label }}</strong><small>{{ kindCounts[k] }} 个</small></span>
      </button>
    </div>
    <div class="v-kind-note"><strong>{{ MODEL_KIND_META[activeKind].label }}</strong> · {{ MODEL_KIND_META[activeKind].note }}</div>

    <form v-if="addOpen" class="v-model-form" data-model-form="add" @submit.prevent="saveNew">
      <div class="v-model-form-head"><strong>添加{{ MODEL_KIND_META[activeKind].label }}</strong><span class="tag">{{ activeKind }}</span></div>
      <div class="v-subtabs" role="tablist">
        <button v-for="t in addTabs" :key="t.id" class="v-subtab" :class="{ active: addTab === t.id }" type="button" :data-model-tab="t.id" @click="addTab = t.id">{{ t.label }}</button>
      </div>
      <div v-if="addTab === 'basic'" class="v-model-basic">
        <label class="form-row"><span>服务商模板</span><select class="select" data-model-field="template" :value="draft.template" @change="onTemplate"><option v-for="t in templateChoices" :key="t.id" :value="t.id">{{ t.name }} · {{ t.note }}</option></select></label>
        <label class="form-row"><span>模型名称</span><input v-model="draft.name" class="input" data-model-field="name" required maxlength="80" placeholder="例如 我的 DeepSeek / gpt-image-1" /></label>
        <label class="form-row"><span>Base URL <small>OpenAI 兼容根地址，通常以 /v1 结尾</small></span><input v-model="draft.baseUrl" class="input mono" data-model-field="baseUrl" required placeholder="https://api.example.com/v1" /></label>
        <label class="form-row"><span>API Key <small>AES-256-GCM 加密存于本机 SQLite，主密钥独立存放</small></span><input v-model="draft.apiKey" class="input mono" data-model-field="apiKey" autocomplete="off" /></label>
        <label class="form-row"><span>模型 ID</span><input v-model="draft.model" class="input mono" data-model-field="model" required placeholder="deepseek-chat / text-embedding-3-small / gpt-image-1 / whisper-1 / tts-1" /></label>
        <label class="form-row"><span>超时（秒）</span><input v-model.number="draft.timeout" class="input mono" type="number" min="1" max="3600" data-model-field="timeout" /></label>
        <label class="form-row"><span>代理地址 <small>仅作用于该模型请求，可留空</small></span><input v-model="draft.proxy" class="input mono" data-model-field="proxy" placeholder="http://127.0.0.1:7890" /></label>
      </div>
      <div v-else-if="addTab === 'params'" class="v-model-tab-body">
        <div class="v-priority-banner">这里是该模型的<strong>默认高级设置</strong>，不同模型类型字段不同（{{ MODEL_KIND_META[activeKind].label }}）。预设中显式填写的同名字段永远覆盖模型值。</div>
        <ModelParamsEditor v-model="draftDefaults" :kind="activeKind" scope="model-add" />
      </div>
      <div v-else-if="addTab === 'extra'" class="v-model-tab-body">
        <label class="form-row"><span>自定义参数（JSON 对象）<small>作为模型默认请求体扩展，例如 top_k / guidance_scale / vendor 专有字段</small></span><textarea v-model="draftExtraText" class="textarea mono" data-model-field="extraParams" rows="7" spellcheck="false"></textarea></label>
        <div class="v-priority-banner">预设的「自定义参数」按同名键覆盖这里；预设未写的键保留模型值。协议保留字段（model/messages/input 等）由类型化字段控制，不能在此覆盖。</div>
      </div>
      <div v-else class="v-model-tab-body">
        <label class="form-row"><span>自定义请求头（JSON 对象：名称 → 字符串）<small>作为模型默认请求头；例如 X-Custom: value</small></span><textarea v-model="draftHeadersText" class="textarea mono" data-model-field="extraHeaders" rows="7" spellcheck="false"></textarea></label>
        <div class="v-priority-banner">预设的「自定义请求头」按请求头名称（忽略大小写）覆盖模型值；Authorization 可由预设自定义，Host/Content-Length 等协议头禁止设置。</div>
      </div>
      <div class="v-model-form-actions"><button class="btn btn-primary btn-sm" type="submit" data-action="model-save-new">保存模型</button><button class="btn btn-secondary btn-sm" type="button" data-action="model-test-new" :disabled="!!testing" @click="testConnection('add')">{{ testing === 'add' ? '测试中…' : '测试连接' }}</button><button class="btn btn-secondary btn-sm" type="button" @click="addOpen = false">取消</button><span v-if="testResult?.target === 'add'" class="v-model-test-result" :class="testResult.ok ? 'is-ok' : 'is-error'" role="status" data-testid="model-test-new-result">{{ testResult.ok ? '✓ ' : '✗ ' }}{{ testResult.message }}</span><span class="foot-note">测试当前基础连接字段，含未保存修改</span></div>
    </form>

    <div class="v-models-layout">
      <aside class="v-models-list">
        <button v-for="p in models" :key="p.id" class="v-model-row" :class="{ active: selected?.id === p.id }" type="button" :data-model-id="p.id" @click="selectedId = p.id; addOpen = false">
          <span class="v-kind-glyph small">{{ MODEL_KIND_META[(p.kind || 'chat') as ModelKind]?.glyph || '模' }}</span>
          <span class="v-model-row-main"><strong>{{ p.name }}</strong><small class="mono">{{ p.model }} · {{ p.baseUrl }}</small></span>
          <span v-if="settings.activeConfig?.modelId === p.id" class="tag accent">当前配置使用</span>
        </button>
        <div v-if="!models.length" class="empty-inline">还没有{{ MODEL_KIND_META[activeKind].label }}。点击「添加模型」；每种类型的连接与高级参数都不同。</div>
      </aside>
      <section v-if="selected" class="v-model-editor">
        <div class="v-model-editor-head"><div><strong>{{ selected.name }}</strong><span class="tag">{{ MODEL_KIND_META[(selected.kind || 'chat') as ModelKind]?.label || '对话模型' }}</span><small class="mono">{{ selected.model }}</small></div><button class="btn btn-secondary btn-sm btn-delete" type="button" data-action="model-delete" @click="confirmDeleteId = selected.id">删除模型</button></div>
        <div v-if="confirmDeleteId === selected.id" class="v-inline-confirm" role="alert"><span>确认删除「{{ selected.name }}」？引用它的已保存配置会一并删除（可在提示中撤销恢复）。</span><button class="btn btn-danger btn-sm" type="button" @click="removeModel(selected)">确认删除</button><button class="btn btn-secondary btn-sm" type="button" @click="confirmDeleteId = null">取消</button></div>
        <div class="v-subtabs" role="tablist">
          <button v-for="t in editTabs" :key="t.id" class="v-subtab" :class="{ active: editTab === t.id }" type="button" :data-model-edit-tab="t.id" @click="editTab = t.id">{{ t.label }}</button>
        </div>
        <div v-if="editTab === 'basic'" class="v-model-basic">
          <label class="form-row"><span>模型名称</span><input v-model="edit.name" class="input" data-model-edit-field="name" /></label>
          <label class="form-row"><span>Base URL</span><input v-model="edit.baseUrl" class="input mono" data-model-edit-field="baseUrl" /></label>
          <label class="form-row"><span>API Key <small>AES-256-GCM 加密存储；仅已登录管理员可查看与修改</small></span><input v-model="edit.apiKey" class="input mono" data-model-edit-field="apiKey" autocomplete="off" /></label>
          <label class="form-row"><span>模型 ID</span><input v-model="edit.model" class="input mono" data-model-edit-field="model" /></label>
          <label class="form-row"><span>超时（秒）</span><input v-model.number="edit.timeout" class="input mono" type="number" min="1" max="3600" data-model-edit-field="timeout" /></label>
          <label class="form-row"><span>代理地址</span><input v-model="edit.proxy" class="input mono" data-model-edit-field="proxy" /></label>
          <div class="foot-note">当前引用此模型的配置：{{ settings.configs.filter((c) => c.modelId === selected?.id).map((c) => c.name).join('、') || '尚无（到「配置」页保存模型+预设）' }}</div>
        </div>
        <div v-else-if="editTab === 'params'" class="v-model-tab-body">
          <div class="v-priority-banner">模型高级设置（默认层）。预设里明确填写的同名字段优先，且同一字段在预设中留空时回退到这里。</div>
          <ModelParamsEditor v-model="editDefaults" :kind="(selected.kind || 'chat') as ModelKind" scope="model-edit" />
        </div>
        <div v-else-if="editTab === 'extra'" class="v-model-tab-body">
          <label class="form-row"><span>自定义参数（模型默认 JSON）</span><textarea v-model="editExtraText" class="textarea mono" data-model-edit-field="extraParams" rows="8" spellcheck="false"></textarea></label>
          <div class="v-priority-banner">预设自定义参数同名键覆盖这里，其它模型默认键保留。</div>
        </div>
        <div v-else class="v-model-tab-body">
          <label class="form-row"><span>自定义请求头（模型默认 JSON）</span><textarea v-model="editHeadersText" class="textarea mono" data-model-edit-field="extraHeaders" rows="8" spellcheck="false"></textarea></label>
          <div class="v-priority-banner">预设请求头按名称忽略大小写覆盖模型默认头。</div>
        </div>
        <div class="v-model-form-actions"><button class="btn btn-primary btn-sm" type="button" data-action="model-save-edit" @click="saveEdit">保存模型高级设置</button><button class="btn btn-secondary btn-sm" type="button" data-action="model-test-edit" :disabled="!!testing" @click="testConnection('edit')">{{ testing === 'edit' ? '测试中…' : '测试连接' }}</button><span v-if="testResult?.target === 'edit'" class="v-model-test-result" :class="testResult.ok ? 'is-ok' : 'is-error'" role="status" data-testid="model-test-edit-result">{{ testResult.ok ? '✓ ' : '✗ ' }}{{ testResult.message }}</span><span class="foot-note">测试当前基础连接字段，含未保存修改；不会保存或切换当前配置。</span></div>
      </section>
      <section v-else class="v-model-editor empty-inline">{{ addOpen ? '' : `还没有${MODEL_KIND_META[activeKind].label}可编辑；点击右上角「添加模型」开始。` }}</section>
    </div>
  </div>
</template>

<style scoped>
.v-config-panel { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
.v-config-panel-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 14px; }
.v-config-panel-head h2 { margin: 0 0 3px; color: var(--text-strong); font-size: 15px; }
.v-config-panel-head p { margin: 0; color: var(--text-3); font-size: 11px; line-height: 1.6; max-width: 760px; }
.v-kind-tabs { display: flex; flex-wrap: wrap; gap: 6px; padding: 6px; border: 1px solid var(--line-2); background: var(--surface-canvas); }
.v-kind-tab { display: flex; align-items: center; gap: 7px; padding: 6px 10px; border: 1px solid transparent; background: transparent; color: var(--text-2); cursor: pointer; text-align: left; }
.v-kind-tab:hover { background: var(--surface-raised); color: var(--text); }
.v-kind-tab.active { border-color: var(--accent); background: var(--surface-raised); color: var(--text-strong); box-shadow: inset 2px 0 0 var(--accent); }
.v-kind-tab strong { display: block; font-size: 11.5px; font-weight: 600; white-space: nowrap; }
.v-kind-tab small { display: block; color: var(--text-3); font-size: 9.5px; }
.v-kind-glyph { flex: none; display: inline-grid; place-items: center; width: 24px; height: 24px; border: 1px solid var(--line-2); border-radius: 6px; color: var(--accent-hover); font-family: var(--font-serif); font-size: 12px; }
.v-kind-glyph.small { width: 22px; height: 22px; font-size: 11px; }
.v-kind-note { color: var(--text-3); font-size: 10.5px; padding: 0 2px; }
.v-kind-note strong { color: var(--text-2); }
.v-model-form { padding: 11px 12px; border: 1px solid var(--line-2); background: var(--surface-canvas); display: flex; flex-direction: column; gap: 9px; }
.v-model-form-head, .v-model-editor-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.v-model-form-head strong { color: var(--text-strong); font-size: 12.5px; }
.v-subtabs { display: flex; gap: 4px; border-bottom: 1px solid var(--line); overflow-x: auto; }
.v-subtab { flex: none; padding: 6px 10px; border: 1px solid transparent; border-bottom: 2px solid transparent; background: transparent; color: var(--text-3); font-size: 10.5px; cursor: pointer; white-space: nowrap; }
.v-subtab:hover { color: var(--text); }
.v-subtab.active { color: var(--text-strong); border-bottom-color: var(--accent); background: var(--surface-raised); }
.v-model-basic { display: grid; grid-template-columns: repeat(auto-fit, minmax(230px, 1fr)); gap: 8px 12px; }
.v-model-basic .form-row { margin: 0; gap: 3px; }
.v-model-basic .foot-note { grid-column: 1 / -1; margin: 0; }
.v-model-tab-body { display: flex; flex-direction: column; gap: 8px; }
.v-priority-banner { padding: 6px 9px; border-left: 2px solid var(--accent); background: var(--surface-raised); color: var(--text-2); font-size: 10.5px; line-height: 1.55; }
.v-priority-banner strong { color: var(--text-strong); }
.v-model-form-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-top: 2px; }
.v-models-layout { display: grid; grid-template-columns: minmax(210px, 280px) minmax(0, 1fr); gap: 10px; align-items: start; }
.v-models-list { display: flex; flex-direction: column; gap: 3px; }
.v-model-row { display: flex; align-items: center; gap: 7px; width: 100%; padding: 7px 8px; border: 1px solid transparent; background: transparent; color: var(--text-2); text-align: left; cursor: pointer; }
.v-model-row:hover { background: var(--surface-raised); color: var(--text); }
.v-model-row.active { border-color: var(--line-2); background: var(--surface-raised); box-shadow: inset 2px 0 0 var(--accent); }
.v-model-row-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 1px; }
.v-model-row-main strong { font-size: 11.5px; color: var(--text-strong); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.v-model-row-main small { font-size: 9.2px; color: var(--text-3); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.v-model-editor { display: flex; flex-direction: column; gap: 9px; padding: 10px 11px; border: 1px solid var(--line-2); background: var(--surface-canvas); min-width: 0; }
.v-model-editor-head { justify-content: space-between; }
.v-model-editor-head > div { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; }
.v-model-editor-head strong { color: var(--text-strong); font-size: 12.5px; }
.v-model-editor-head small { color: var(--text-3); font-size: 10px; }
.v-model-form-actions { flex-wrap: wrap; align-items: center; }
.v-model-test-result { font-size: 11px; line-height: 1.55; overflow-wrap: anywhere; }
.v-model-test-result.is-ok { color: var(--success, #70c78a); }
.v-model-test-result.is-error { color: var(--danger, #f18b83); }
@media (max-width: 860px) { .v-models-layout { grid-template-columns: 1fr; } .v-models-list { max-height: 190px; overflow-y: auto; } }
</style>
