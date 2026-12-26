<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue';
import type { ModelConfig, ModelKind } from '../../types';
import { useAppStore } from '../../stores/app';
import { useSettingsStore } from '../../stores/settings';
import { useCatalogStore } from '../../stores/catalog';
import { useToastStore } from '../../stores/toast';
import { MODEL_KINDS, MODEL_KIND_META } from '../../constants/models';
import { csrfHeaders, redirectIfUnauthorized } from '../../services/api';

const app = useAppStore();
const settings = useSettingsStore();
const catalog = useCatalogStore();
const toast = useToastStore();
const draft = reactive({ kind: 'chat' as ModelKind, modelId: '', presetId: '', name: '', note: '' });
const filterKind = ref<'all' | ModelKind>('all');
const confirmDeleteId = ref<string | null>(null);
const editingId = ref<string | null>(null);
const editName = ref('');
const testBusyId = ref<string | null>(null);
const testResults = reactive<Record<string, string>>({});
const visible = computed(() => filterKind.value === 'all' ? settings.configs : settings.configs.filter((c) => c.kind === filterKind.value));
const modelsForKind = computed(() => settings.providers.filter((p) => (p.kind || 'chat') === draft.kind));
const presetsForKind = computed(() => catalog.presets.filter((p) => (p.kind || 'chat') === draft.kind));
const invokeConfig = computed<ModelConfig | null>(() => settings.configs.find((c) => c.id === app.configInvokeId) || null);
const counts = computed(() => Object.fromEntries(MODEL_KINDS.map((k) => [k, settings.configs.filter((c) => c.kind === k).length])) as Record<ModelKind, number>);
watch(() => draft.kind, () => { draft.modelId = modelsForKind.value[0]?.id || ''; draft.presetId = presetsForKind.value[0]?.id || ''; });
watch(() => app.configTab, (t) => { if (t === 'configs') { if (!draft.modelId) draft.modelId = modelsForKind.value[0]?.id || ''; if (!draft.presetId) draft.presetId = presetsForKind.value[0]?.id || ''; settings.reloadConfigs().catch(() => {}); } }, { immediate: true });
function kindLabel(k: string) { return MODEL_KIND_META[k as ModelKind]?.label || k; }
function providerOf(c: ModelConfig) { return settings.providers.find((p) => p.id === c.modelId); }
function resolvedSummary(c: ModelConfig) {
  if (!c.resolved) return c.error || '不可用';
  const r = c.resolved; const p = r.params || {};
  const kind = r.kind as ModelKind;
  if (kind === 'chat') return `temperature ${p.temperature} · top_p ${p.top_p} · max_tokens ${p.max_tokens} · context ${p.context}`;
  if (kind === 'embedding') return `encoding_format ${p.encoding_format} · dimensions ${p.dimensions ?? '模型默认'} · user ${p.user || '—'}`;
  if (kind === 'image') return `${p.output_format || '默认'}/${p.response_format} · ${p.size} · n=${p.n} · quality ${p.quality || '默认'}`;
  if (kind === 'rerank') return `top_n ${p.top_n} · return_documents ${p.return_documents ? '开' : '关'}`;
  if (kind === 'stt') return `response_format ${p.response_format} · language ${p.language || '自动'} · temperature ${p.temperature ?? '默认'}`;
  return `voice ${p.voice} · ${p.response_format} · speed ${p.speed}` + (p.instructions ? ' · 含语气指令' : '');
}
async function saveConfig() {
  if (!draft.modelId || !draft.presetId) { toast.notify('请先选择模型与预设；同类别的模型与预设才能组成配置', { kind: 'error' }); return; }
  try {
    const c = await settings.createConfig({ kind: draft.kind, modelId: draft.modelId, presetId: draft.presetId, name: draft.name.trim() || undefined, note: draft.note.trim() });
    toast.notify(`已保存配置「${c.name}」：模型 ${c.modelName} + 预设 ${c.presetName}`); draft.name = ''; draft.note = '';
  } catch (err) { toast.notify('保存配置失败：' + (err instanceof Error ? err.message : String(err)), { kind: 'error' }); }
}
async function activate(c: ModelConfig) {
  try { await settings.activateConfig(c.id, true); toast.notify(`已设为当前配置「${c.name}」；新对话与新建设定使用它`); }
  catch (err) { toast.notify('切换配置失败：' + (err instanceof Error ? err.message : String(err)), { kind: 'error' }); }
}
async function setDefault(c: ModelConfig) { try { await settings.setDefaultConfig(c.id); toast.notify(`已设为默认配置「${c.name}」`); } catch (err) { toast.notify('设默认失败：' + (err instanceof Error ? err.message : String(err)), { kind: 'error' }); } }
async function test(c: ModelConfig) {
  if (testBusyId.value) return; testBusyId.value = c.id;
  try { const res = await settings.testConfig(c.id); testResults[c.id] = res.ok ? `连接成功${res.models?.length ? ' · 模型：' + res.models.slice(0, 4).join(', ') : ''}${res.detail ? ' · ' + res.detail : ''}` : '连接失败：' + (res.error || '未知错误'); toast.notify(testResults[c.id], { kind: res.ok ? 'ok' : 'error' }); }
  catch (err) { testResults[c.id] = '连接失败：' + (err instanceof Error ? err.message : String(err)); toast.notify(testResults[c.id], { kind: 'error' }); }
  finally { testBusyId.value = null; }
}
function startRename(c: ModelConfig) { editingId.value = c.id; editName.value = c.name; }
async function saveRename(c: ModelConfig) { if (!editName.value.trim()) return; try { await settings.updateConfig(c.id, { name: editName.value.trim() }); editingId.value = null; toast.notify('配置名称已更新'); } catch (err) { toast.notify('重命名失败：' + (err instanceof Error ? err.message : String(err)), { kind: 'error' }); } }
async function remove(c: ModelConfig) {
  confirmDeleteId.value = null;
  try { const removed = await settings.deleteConfig(c.id); if (app.configInvokeId === c.id) app.configInvokeId = null; toast.notify(`已删除配置「${removed.name}」`, { actionLabel: '撤销', action: async () => { try { await settings.restoreConfig(removed); toast.notify('配置已恢复'); } catch (err) { toast.notify('撤销失败：' + (err instanceof Error ? err.message : String(err)), { kind: 'error' }); } } }); }
  catch (err) { toast.notify('删除配置失败：' + (err instanceof Error ? err.message : String(err)), { kind: 'error' }); }
}

// ---------- per-config real invocation trial ----------
const inv = reactive<any>({ loading: false, error: '', result: null as any, text: '', prompt: '雨夜的旧港档案馆，铜灯与石阶上的水光，电影质感', negativePrompt: '', query: '钟楼停摆的真相', docs: '潮汐与渔获的记录\n钟楼在十一点整停了三分钟\n档案馆的铜灯永不熄灭\n地下二层的黄铜钥匙', input: '雨从傍晚下到深夜。', language: '', audioName: '', audioPreview: '' });
let audioPayload: { b64: string; mime: string; name: string } | null = null;
let audioObjectUrl = '';
watch(() => app.configInvokeId, () => { inv.loading = false; inv.error = ''; inv.result = null; inv.text = ''; audioPayload = null; inv.audioName = ''; if (audioObjectUrl) { URL.revokeObjectURL(audioObjectUrl); audioObjectUrl = ''; } inv.audioPreview = ''; });
function resetInvoke() { inv.result = null; inv.error = ''; }
async function runInvoke() {
  const c = invokeConfig.value; if (!c || inv.loading) return;
  inv.loading = true; inv.error = ''; inv.result = null; inv.text = '';
  try {
    const kind = c.kind;
    if (kind === 'chat') {
      const res = await fetch('/api/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json', ...csrfHeaders('POST') }, body: JSON.stringify({ configId: c.id, messages: [{ role: 'user', content: inv.input.trim() }] }) });
      if (redirectIfUnauthorized(res)) return;
      if (!res.ok) { let msg = `HTTP ${res.status}`; try { const e = await res.json(); msg = e.error || msg; } catch { /* */ } throw new Error(msg); }
      const raw = await res.text(); let text = ''; let errMsg = '';
      for (const block of raw.split(/\n\n/)) for (const line of block.split('\n')) { if (!line.startsWith('data:')) continue; const s = line.slice(5).trim(); if (!s || s === '[DONE]') continue; try { const ev = JSON.parse(s); if (ev.error) errMsg = ev.error; if (ev.delta) text += ev.delta; } catch { /* */ } }
      if (errMsg) throw new Error(errMsg); inv.text = text || raw; inv.result = { ok: true, kind, model: c.resolved?.model };
    } else {
      let payload: any = { configId: c.id };
      if (kind === 'embedding') payload.input = inv.input.split(/\n+/).map((x: string) => x.trim()).filter(Boolean);
      else if (kind === 'image') { payload.prompt = inv.prompt.trim(); if (inv.negativePrompt.trim()) payload.negativePrompt = inv.negativePrompt.trim(); }
      else if (kind === 'rerank') { payload.query = inv.query.trim(); payload.documents = inv.docs.split(/\n/).map((x: string) => x.trim()).filter(Boolean); }
      else if (kind === 'stt') { if (!audioPayload) throw new Error('请先选择音频文件'); payload.audioBase64 = audioPayload.b64; payload.filename = audioPayload.name; payload.mimeType = audioPayload.mime; if (inv.language.trim()) payload.language = inv.language.trim(); }
      else if (kind === 'tts') payload.input = inv.input.trim();
      const res = await fetch(`/api/models/${kind}/invoke`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...csrfHeaders('POST') }, body: JSON.stringify(payload) });
      if (redirectIfUnauthorized(res)) return;
      const obj = await res.json();
      if (!res.ok) throw new Error(obj.error || `HTTP ${res.status}`);
      if (!obj.ok) throw new Error(obj.error || '调用失败');
      inv.result = obj;
    }
  } catch (err) { inv.error = err instanceof Error ? err.message : String(err); }
  finally { inv.loading = false; }
}
async function onAudioFile(e: Event) {
  const file = (e.target as HTMLInputElement).files?.[0]; if (!file) return;
  if (file.size > 24 * 1024 * 1024) { toast.notify('音频需 ≤ 24MB', { kind: 'error' }); return; }
  const dataUrl = await new Promise<string>((resolve, reject) => { const r = new FileReader(); r.onload = () => resolve(String(r.result || '')); r.onerror = () => reject(new Error('读取音频失败')); r.readAsDataURL(file); });
  audioPayload = { b64: dataUrl.split(',')[1] || '', mime: file.type || 'application/octet-stream', name: file.name };
  inv.audioName = file.name; if (audioObjectUrl) URL.revokeObjectURL(audioObjectUrl); audioObjectUrl = URL.createObjectURL(file); inv.audioPreview = audioObjectUrl;
}
function vectorPreview(vec: number[]) { return '[' + vec.slice(0, 8).map((v) => Number(v).toFixed(4)).join(', ') + (vec.length > 8 ? ', …' : '') + ']'; }
</script>

<template>
  <div class="v-config-panel v-configs-panel">
    <div class="v-config-panel-head">
      <div><h2>配置</h2><p><strong>一个配置 = 一个模型 + 一个同类型预设。</strong>配置本身不保存参数；经典对话每次请求实时解析当前/所属配置，演出在开场时快照合并后的有效参数。预设中的同名字段（类型化参数、自定义参数、请求头）永远优先于模型高级设置。</p></div>
    </div>
    <form class="v-config-create" data-config-create @submit.prevent="saveConfig">
      <div class="v-config-create-title">保存新配置 <span class="foot-note">先选类型，模型与预设只显示该类型</span></div>
      <div class="v-config-create-grid">
        <label class="form-row"><span>类型</span><select v-model="draft.kind" class="select" data-config-field="kind"><option v-for="k in MODEL_KINDS" :key="k" :value="k">{{ MODEL_KIND_META[k].label }}</option></select></label>
        <label class="form-row"><span>模型 <small>{{ modelsForKind.length }} 个可用</small></span><select v-model="draft.modelId" class="select" data-config-field="modelId"><option value="">未选择模型</option><option v-for="m in modelsForKind" :key="m.id" :value="m.id">{{ m.name }} · {{ m.model }}</option></select></label>
        <label class="form-row"><span>预设 <small>{{ presetsForKind.length }} 个可用</small></span><select v-model="draft.presetId" class="select" data-config-field="presetId"><option value="">未选择预设</option><option v-for="p in presetsForKind" :key="p.id" :value="p.id">{{ p.name }}{{ p.isDefault ? ' · 默认' : '' }}</option></select></label>
        <label class="form-row"><span>配置名称 <small>可留空自动生成</small></span><input v-model="draft.name" class="input" data-config-field="name" maxlength="120" placeholder="例如 深夜写作 · 低温度" /></label>
      </div>
      <div v-if="!modelsForKind.length || !presetsForKind.length" class="inline-alert"><strong>还缺{{ !modelsForKind.length && !presetsForKind.length ? '模型和预设' : !modelsForKind.length ? '模型' : '预设' }}</strong><p>请先在上方「模型」或「预设」标签添加一个{{ kindLabel(draft.kind) }}；配置只允许同类型的模型与预设组合。</p></div>
      <div class="v-config-create-actions"><button class="btn btn-primary btn-sm" type="submit" data-action="config-save" :disabled="!modelsForKind.length || !presetsForKind.length">保存配置（模型＋预设）</button><span class="foot-note">相同模型+预设组合唯一；保存后可在对话顶栏、会话或演出路由中选择</span></div>
    </form>
    <div class="v-kind-tabs compact">
      <button class="v-filter-chip" :class="{ active: filterKind === 'all' }" type="button" data-config-filter="all" @click="filterKind = 'all'">全部 {{ settings.configs.length }}</button>
      <button v-for="k in MODEL_KINDS" :key="k" class="v-filter-chip" :class="{ active: filterKind === k }" type="button" :data-config-filter="k" @click="filterKind = k">{{ MODEL_KIND_META[k].label }} {{ counts[k] }}</button>
    </div>
    <div class="v-config-list">
      <div v-if="!visible.length" class="empty-inline">还没有已保存配置。选择同类型的模型与预设后点击「保存配置」；对话与演出只通过配置调用模型。</div>
      <article v-for="c in visible" :key="c.id" class="v-config-card" :class="{ active: c.id === settings.activeConfigId, invalid: !c.valid }" :data-config-id="c.id" :data-config-kind="c.kind">
        <div class="v-config-card-main">
          <div class="v-config-card-title">
            <span class="v-kind-glyph small">{{ MODEL_KIND_META[c.kind]?.glyph || '配' }}</span>
            <template v-if="editingId === c.id"><input v-model="editName" class="input v-config-rename" data-config-rename @keyup.enter="saveRename(c)" /><button class="btn btn-primary btn-sm" type="button" @click="saveRename(c)">保存</button><button class="btn btn-secondary btn-sm" type="button" @click="editingId = null">取消</button></template>
            <template v-else><strong>{{ c.name }}</strong><button class="v-text-btn" type="button" title="重命名" @click="startRename(c)">✎</button></template>
            <span class="tag">{{ kindLabel(c.kind) }}</span><span v-if="c.isDefault" class="tag accent">默认</span><span v-if="c.id === settings.activeConfigId" class="tag ok" data-active-config>当前</span><span v-if="!c.valid" class="tag danger">失效</span>
          </div>
          <div class="v-config-card-refs"><span>模型 <strong>{{ c.modelName || '（已删除）' }}</strong><code class="mono">{{ c.modelModel }}</code></span><span>＋</span><span>预设 <strong>{{ c.presetName || '（已删除）' }}</strong></span><span class="mono v-config-id">{{ c.id }}</span></div>
          <div v-if="!c.valid" class="v-config-error" role="alert">{{ c.error || '配置引用的模型或预设不可用' }} <button class="btn btn-secondary btn-sm" type="button" @click="app.configTab = 'configs'">重建同类型配置</button></div>
          <div v-else class="v-config-effective"><span>有效参数（实时解析）</span><code class="mono">{{ resolvedSummary(c) }}</code><small v-if="c.resolved?.extraParams && Object.keys(c.resolved.extraParams).length">自定义参数：{{ Object.keys(c.resolved.extraParams).join('、') }}</small><small v-if="c.resolved?.extraHeaders && Object.keys(c.resolved.extraHeaders).length">自定义头：{{ Object.keys(c.resolved.extraHeaders).join('、') }}</small></div>
          <div v-if="testResults[c.id]" class="v-config-test-result" :data-config-test-result="c.id">{{ testResults[c.id] }}</div>
        </div>
        <div class="v-config-card-actions">
          <button class="btn btn-primary btn-sm" type="button" :disabled="!c.valid || c.id === settings.activeConfigId" data-action="config-activate" @click="activate(c)">{{ c.id === settings.activeConfigId ? '当前使用中' : '设为当前' }}</button>
          <button class="btn btn-secondary btn-sm" type="button" :disabled="!c.valid || c.isDefault" data-action="config-default" @click="setDefault(c)">设为默认</button>
          <button class="btn btn-secondary btn-sm" type="button" :disabled="!c.valid || testBusyId === c.id" data-action="config-test" @click="test(c)">{{ testBusyId === c.id ? '测试中…' : '测试连接' }}</button>
          <button class="btn btn-secondary btn-sm" type="button" :disabled="!c.valid || app.configInvokeId === c.id" data-action="config-invoke" @click="app.configInvokeId = c.id; resetInvoke()">{{ app.configInvokeId === c.id ? '试调用中 ↓' : (c.kind === 'chat' ? '试聊' : '试调用') }}</button>
          <button class="btn btn-secondary btn-sm btn-delete" type="button" data-action="config-delete" @click="confirmDeleteId = c.id">删除</button>
        </div>
        <div v-if="confirmDeleteId === c.id" class="v-inline-confirm" role="alert"><span>确认删除配置「{{ c.name }}」？使用它的会话/演出路由会回退或置空，可在提示中撤销恢复配置（仍指向同一模型与预设）。</span><button class="btn btn-danger btn-sm" type="button" @click="remove(c)">确认删除</button><button class="btn btn-secondary btn-sm" type="button" @click="confirmDeleteId = null">取消</button></div>
      </article>
    </div>
    <section v-if="invokeConfig" class="v-invoke-panel" :data-invoke-kind="invokeConfig.kind" :data-invoke-config="invokeConfig.id">
      <div class="v-invoke-head"><div><strong>试调用 · {{ invokeConfig.name }}</strong><span class="tag">{{ kindLabel(invokeConfig.kind) }}</span><code class="mono">{{ invokeConfig.resolved?.model }}</code></div><button class="btn btn-secondary btn-sm" type="button" @click="app.configInvokeId = null">收起</button></div>
      <div class="v-invoke-note">请求使用该配置实时解析出的模型、预设覆盖、自定义参数与自定义请求头；试调用不修改任何已保存设置。</div>
      <div v-if="invokeConfig.kind === 'chat'" class="v-invoke-form"><label class="form-row"><span>测试消息（发送到模型，按预设/模型参数生成）</span><textarea v-model="inv.input" class="textarea" rows="3" data-invoke-field="input"></textarea></label><button class="btn btn-primary btn-sm" type="button" :disabled="inv.loading || !inv.input.trim()" data-action="invoke-run" @click="runInvoke">{{ inv.loading ? '调用中…' : '发送试聊' }}</button></div>
      <div v-else-if="invokeConfig.kind === 'embedding'" class="v-invoke-form"><label class="form-row"><span>输入文本（每行一条，批量嵌入）</span><textarea v-model="inv.input" class="textarea" rows="3" data-invoke-field="input"></textarea></label><button class="btn btn-primary btn-sm" type="button" :disabled="inv.loading || !inv.input.trim()" data-action="invoke-run" @click="runInvoke">{{ inv.loading ? '计算中…' : '生成向量' }}</button></div>
      <div v-else-if="invokeConfig.kind === 'image'" class="v-invoke-form"><label class="form-row"><span>生图提示词 prompt</span><textarea v-model="inv.prompt" class="textarea" rows="3" data-invoke-field="prompt"></textarea></label><label class="form-row"><span>负向提示词（可选）</span><input v-model="inv.negativePrompt" class="input" data-invoke-field="negativePrompt" /></label><button class="btn btn-primary btn-sm" type="button" :disabled="inv.loading || !inv.prompt.trim()" data-action="invoke-run" @click="runInvoke">{{ inv.loading ? '生成中…' : '生成图片' }}</button></div>
      <div v-else-if="invokeConfig.kind === 'rerank'" class="v-invoke-form"><label class="form-row"><span>查询 query</span><input v-model="inv.query" class="input" data-invoke-field="query" /></label><label class="form-row"><span>候选文档（每行一条）</span><textarea v-model="inv.docs" class="textarea" rows="4" data-invoke-field="docs"></textarea></label><button class="btn btn-primary btn-sm" type="button" :disabled="inv.loading || !inv.query.trim() || !inv.docs.trim()" data-action="invoke-run" @click="runInvoke">{{ inv.loading ? '重排中…' : '重排序' }}</button></div>
      <div v-else-if="invokeConfig.kind === 'stt'" class="v-invoke-form"><label class="form-row"><span>音频文件（wav / mp3 / webm / m4a 等，≤24MB）</span><input type="file" accept="audio/*" class="input" data-invoke-field="audio" @change="onAudioFile" /></label><div class="v-invoke-row"><label class="form-row"><span>语言（可选）</span><input v-model="inv.language" class="input" placeholder="zh / en / 留空自动" data-invoke-field="language" /></label><button class="btn btn-primary btn-sm" type="button" :disabled="inv.loading || !audioPayload" data-action="invoke-run" @click="runInvoke">{{ inv.loading ? '识别中…' : '转写' }}</button></div><audio v-if="inv.audioPreview" :src="inv.audioPreview" controls class="v-invoke-player"></audio></div>
      <div v-else class="v-invoke-form"><label class="form-row"><span>要朗读的文本 input</span><textarea v-model="inv.input" class="textarea" rows="3" data-invoke-field="input"></textarea></label><button class="btn btn-primary btn-sm" type="button" :disabled="inv.loading || !inv.input.trim()" data-action="invoke-run" @click="runInvoke">{{ inv.loading ? '合成中…' : '生成语音' }}</button></div>
      <div v-if="inv.error" class="v-invoke-error" role="alert" data-invoke-error>{{ inv.error }}</div>
      <div v-if="inv.result" class="v-invoke-result" data-invoke-result>
        <div v-if="invokeConfig.kind === 'chat'" class="v-invoke-chat">{{ inv.text }}</div>
        <div v-else-if="invokeConfig.kind === 'embedding'"><div class="v-invoke-meta">模型 {{ inv.result.model }} · {{ inv.result.vectors?.length }} 条向量 · 维度 {{ inv.result.dimensions ?? 'base64/未知' }} · {{ inv.result.latencyMs }} ms</div><div v-for="v in inv.result.vectors" :key="v.index" class="mono v-invoke-vector">#{{ v.index }} {{ v.embedding ? vectorPreview(v.embedding) : '（base64 向量）' }}</div></div>
        <div v-else-if="invokeConfig.kind === 'image'"><div class="v-invoke-meta">模型 {{ inv.result.model }} · 请求尺寸 {{ inv.result.size }} · 返回格式 {{ inv.result.responseFormat }} · {{ inv.result.latencyMs }} ms</div><div class="v-invoke-images"><figure v-for="(img, i) in inv.result.images" :key="i"><img :src="img.dataUrl || img.url" alt="生成图片结果" /><figcaption class="mono">{{ img.format || 'url' }} · {{ img.revisedPrompt || '无改写提示' }}</figcaption></figure></div></div>
        <div v-else-if="invokeConfig.kind === 'rerank'"><div class="v-invoke-meta">模型 {{ inv.result.model }} · {{ inv.result.results?.length }} 条结果 · {{ inv.result.latencyMs }} ms</div><ol class="v-invoke-rerank"><li v-for="r in inv.result.results" :key="r.index"><strong class="mono">{{ r.relevanceScore.toFixed(4) }}</strong><span>{{ r.document }}</span><small class="mono">#{{ r.index }}</small></li></ol></div>
        <div v-else-if="invokeConfig.kind === 'stt'"><div class="v-invoke-meta">模型 {{ inv.result.model }} · 格式 {{ inv.result.responseFormat }} · {{ inv.result.latencyMs }} ms</div><div class="v-invoke-transcript" data-invoke-transcript>{{ inv.result.text }}</div><ul v-if="inv.result.segments?.length" class="v-invoke-segments"><li v-for="(s, i) in inv.result.segments" :key="i"><span class="mono">{{ s.start }}–{{ s.end }}s</span> {{ s.text }}</li></ul></div>
        <div v-else-if="invokeConfig.kind === 'tts'"><div class="v-invoke-meta">模型 {{ inv.result.model }} · {{ inv.result.format }} · {{ inv.result.bytes }} 字节 · {{ inv.result.mime }} · {{ inv.result.latencyMs }} ms</div><audio :src="inv.result.dataUrl" controls class="v-invoke-player" data-invoke-audio></audio></div>
      </div>
    </section>
  </div>
</template>

<style scoped>
.v-config-create { padding: 10px 12px; border: 1px solid var(--line-2); background: var(--surface-canvas); display: flex; flex-direction: column; gap: 8px; }
.v-config-create-title { color: var(--text-strong); font-size: 11.5px; font-weight: 600; display: flex; gap: 8px; align-items: baseline; flex-wrap: wrap; }
.v-config-create-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 8px 11px; }
.v-config-create-grid .form-row { margin: 0; gap: 3px; }
.v-config-create-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.v-config-list { display: flex; flex-direction: column; gap: 7px; }
.v-config-card { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: 9px 12px; padding: 9px 11px; border: 1px solid var(--line); background: var(--surface-canvas); }
.v-config-card.active { border-color: var(--accent); box-shadow: inset 2px 0 0 var(--accent); }
.v-config-card.invalid { border-color: var(--danger, #c03e35); }
.v-config-card-main { flex: 1 1 360px; min-width: 0; display: flex; flex-direction: column; gap: 4px; }
.v-config-card-title { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.v-config-card-title strong { color: var(--text-strong); font-size: 12.5px; }
.v-config-rename { width: 200px; height: 28px; font-size: 11.5px; }
.v-config-card-refs { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; color: var(--text-3); font-size: 10.3px; }
.v-config-card-refs strong { color: var(--text); font-weight: 600; }
.v-config-card-refs code { font-size: 10px; color: var(--text-2); }
.v-config-id { margin-left: auto; color: var(--text-3); font-size: 9.3px; }
.v-config-effective { display: flex; flex-wrap: wrap; gap: 4px 8px; align-items: baseline; font-size: 10px; color: var(--text-3); }
.v-config-effective code { color: var(--text-2); font-size: 10px; }
.v-config-effective small { color: var(--memory); }
.v-config-error { color: var(--danger-text, #e8705f); font-size: 10.5px; }
.v-config-test-result { font-size: 10px; color: var(--success, #879a39); overflow-wrap: anywhere; }
.v-config-card-actions { display: flex; flex-wrap: wrap; gap: 5px; justify-content: flex-end; align-items: center; }
.v-config-card .v-inline-confirm { flex-basis: 100%; }
.v-invoke-panel { margin-top: 4px; padding: 11px 12px; border: 1px solid var(--line-2); background: var(--surface-raised); display: flex; flex-direction: column; gap: 8px; }
.v-invoke-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; }
.v-invoke-head > div { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.v-invoke-head strong { color: var(--text-strong); font-size: 12.5px; }
.v-invoke-head code { color: var(--text-3); font-size: 10px; }
.v-invoke-note { color: var(--text-3); font-size: 10px; line-height: 1.55; }
.v-invoke-form { display: flex; flex-direction: column; gap: 8px; align-items: flex-start; }
.v-invoke-form .form-row { margin: 0; gap: 3px; width: 100%; }
.v-invoke-row { display: flex; align-items: flex-end; gap: 9px; flex-wrap: wrap; }
.v-invoke-row .form-row { width: auto; min-width: 190px; }
.v-invoke-error { padding: 7px 9px; border: 1px solid var(--danger, #c03e35); color: var(--danger-text, #e8705f); font-size: 11px; white-space: pre-wrap; }
.v-invoke-result { display: flex; flex-direction: column; gap: 7px; padding: 9px 10px; border: 1px solid var(--line); background: var(--surface-canvas); }
.v-invoke-meta { color: var(--text-3); font-size: 10px; }
.v-invoke-chat { white-space: pre-wrap; color: var(--text); font-family: var(--font-serif); font-size: 13px; line-height: 1.7; }
.v-invoke-vector { color: var(--text-2); font-size: 10px; overflow-wrap: anywhere; }
.v-invoke-images { display: flex; flex-wrap: wrap; gap: 10px; }
.v-invoke-images figure { margin: 0; display: flex; flex-direction: column; gap: 4px; max-width: min(360px, 100%); }
.v-invoke-images img { display: block; max-width: 100%; max-height: 320px; border: 1px solid var(--line-2); }
.v-invoke-images figcaption { color: var(--text-3); font-size: 9.5px; overflow-wrap: anywhere; }
.v-invoke-rerank { margin: 0; padding-left: 20px; display: flex; flex-direction: column; gap: 4px; }
.v-invoke-rerank li { color: var(--text-2); font-size: 11px; }
.v-invoke-rerank li strong { color: var(--accent-hover); margin-right: 6px; }
.v-invoke-rerank li small { color: var(--text-3); margin-left: 6px; }
.v-invoke-transcript { white-space: pre-wrap; color: var(--text); font-size: 12.5px; line-height: 1.7; }
.v-invoke-segments { margin: 0; padding-left: 18px; color: var(--text-2); font-size: 10.5px; }
.v-invoke-player { width: 100%; max-width: 520px; height: 36px; }
@media (max-width: 700px) { .v-config-card-actions { justify-content: flex-start; } .v-config-id { margin-left: 0; flex-basis: 100%; } }
</style>
