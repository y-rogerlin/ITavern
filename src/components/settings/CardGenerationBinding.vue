<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useCatalogStore } from '../../stores/catalog';
import { useSessionStore } from '../../stores/session';
import { useToastStore } from '../../stores/toast';
import {
  ApiError, fetchCardGenerationBinding, fetchCardGenerationModels, fetchCardGenerationUsage, isUnsupportedStatus,
  saveCardGenerationBinding, type CardGenerationBinding, type CardGenerationModelOption, type CardGenerationUsage,
} from '../../services/api';

const props = defineProps<{ globalEnabled: boolean; trustedCount: number }>();

type LoadPhase = 'loading' | 'ready' | 'error' | 'unavailable';
type UsagePhase = 'idle' | 'loading' | 'ready' | 'error' | 'unavailable';

const catalog = useCatalogStore();
const session = useSessionStore();
const toast = useToastStore();

const bindingPhase = ref<LoadPhase>('loading');
const binding = ref<CardGenerationBinding | null>(null);
const bindingLoading = ref(false);
const bindingError = ref('');
const modelsPhase = ref<LoadPhase>('loading');
const models = ref<CardGenerationModelOption[]>([]);
const modelsLoading = ref(false);
const modelsError = ref('');
const selectedConfigId = ref('');
const pendingAction = ref<'' | 'save' | 'clear'>('');
const writeError = ref('');
const infoMessage = ref('');
const usagePhase = ref<UsagePhase>('idle');
const usage = ref<CardGenerationUsage | null>(null);
const usageLoading = ref(false);
const usageError = ref('');

let alive = true;
let bindingToken = 0;
let modelsToken = 0;
let usageToken = 0;
let usageForCharacter = '';

const usageCharacterId = computed(() => String(session.activeSession?.charId || catalog.selectedCharacterId || ''));
const usageCharacterName = computed(() => {
  const id = usageCharacterId.value;
  if (!id) return '';
  return catalog.characters.find((character) => character.id === id)?.name || '当前角色';
});
const remaining = computed(() => {
  const current = usage.value;
  if (!current) return null;
  return {
    calls: Math.max(0, current.limits.calls - current.calls),
    outputTokens: Math.max(0, current.limits.outputTokens - current.outputTokens),
    inputChars: Math.max(0, current.limits.inputChars - current.inputChars),
  };
});

const bindingReady = computed(() => bindingPhase.value === 'ready' && binding.value !== null);
const busy = computed(() => pendingAction.value !== '' || bindingLoading.value || modelsLoading.value);
const refreshing = computed(() => bindingLoading.value || modelsLoading.value || usageLoading.value);
const canRefresh = computed(() => pendingAction.value === '' && !refreshing.value);
const currentOption = computed(() => {
  const id = binding.value?.configId;
  return id ? models.value.find((option) => option.id === id) || null : null;
});
const selectedOption = computed(() => {
  const id = selectedConfigId.value;
  return id ? models.value.find((option) => option.id === id) || null : null;
});
const selectDisabled = computed(() => !bindingReady.value || busy.value || modelsPhase.value !== 'ready' || models.value.length === 0);
const selectPlaceholder = computed(() => {
  if (modelsPhase.value === 'loading') return '正在读取已保存的配置…';
  if (modelsPhase.value === 'unavailable' || modelsPhase.value === 'error') return '配置列表不可用';
  if (!models.value.length) return '暂无可绑定的对话配置';
  return '请选择已保存的对话配置';
});
const canSave = computed(() => bindingReady.value && modelsPhase.value === 'ready' && selectedOption.value !== null && !busy.value);
const canClear = computed(() => bindingReady.value && binding.value?.configured === true && !busy.value);
const bindingStateKind = computed<'ready' | 'warn' | 'off' | 'unknown'>(() => {
  if (bindingPhase.value === 'unavailable') return 'unknown';
  if (binding.value?.configured) return binding.value.available ? 'ready' : 'warn';
  if (binding.value) return 'off';
  return 'unknown';
});
const bindingStatusLabel = computed(() => {
  if (bindingPhase.value === 'loading' && !binding.value) return '读取中…';
  if (bindingPhase.value === 'unavailable') return '后端不支持';
  if (bindingPhase.value === 'error' && !binding.value) return '读取失败';
  if (binding.value?.configured) return binding.value.available ? '已配置 · 可用' : '已配置 · 不可用';
  return '未配置';
});
const currentLabel = computed(() => {
  const state = binding.value;
  if (!state?.configured) return '';
  if (currentOption.value) return optionLabel(currentOption.value);
  return state.available ? '已绑定的配置（当前列表未提供详情）' : '绑定的配置不在可用列表中';
});

const BINDING_REASONS: Record<string, string> = {
  config_not_found: '绑定的配置已不存在，可能已被删除。',
  config_not_chat: '绑定的配置不再是对话模型配置。',
  config_invalid: '绑定的配置已失效，或其模型、预设不完整。',
  config_unresolvable: '绑定的配置暂时无法解析，请检查模型与预设。',
  invalid_binding_setting: '已保存的绑定值无效，请重新选择配置。',
  settings_unavailable: '暂时无法读取已保存的设置，请稍后刷新。',
};
const unavailableReason = computed(() => {
  const reason = binding.value?.reason || '';
  return BINDING_REASONS[reason] || '绑定的配置当前不可用，请重新选择有效的对话配置，或清除绑定。';
});

function optionLabel(option: CardGenerationModelOption): string {
  const detail = [option.provider, option.model].filter(Boolean).join(' / ');
  return detail ? `${option.name} · ${detail}` : option.name;
}
function shortId(id: string): string {
  return id.length > 16 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id;
}
function formatNumber(value: number): string {
  return value.toLocaleString('en-US');
}
function apiStatus(err: unknown): number {
  return err instanceof ApiError ? err.status : 0;
}
function apiCode(err: unknown): string {
  if (!(err instanceof ApiError)) return '';
  const body = err.body && typeof err.body === 'object' && !Array.isArray(err.body) ? err.body as Record<string, unknown> : {};
  return typeof body.code === 'string' ? body.code : '';
}
function isUnsupported(err: unknown): boolean {
  return err instanceof ApiError && isUnsupportedStatus(err.status);
}
function readError(err: unknown, subject: string): string {
  if (err instanceof ApiError) {
    if (err.status === 401) return '登录已失效，请重新登录后再试。';
    if (err.status === 403) return `当前账号无权查看${subject}。`;
    if (err.status === 0) return '无法连接后端，请检查本地服务后重试。';
  }
  return `${subject}读取失败，请稍后重试。`;
}
function usageLoadError(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.status === 401) return '登录已失效，请重新登录后再试。';
    if (err.status === 400) return '无法读取该角色的今日额度。';
    if (err.status === 0) return '无法连接后端，请检查本地服务后重试。';
  }
  return '今日额度暂时无法读取，请稍后重试。';
}
function writeFailure(err: unknown, action: 'save' | 'clear'): string {
  const code = apiCode(err);
  if (code === 'generation_config_not_found') return '所选配置已不存在，请刷新后重新选择。';
  if (code === 'generation_binding_not_chat') return '仅可绑定有效的对话模型配置。';
  if (code === 'invalid_generation_binding') return '绑定请求无效，请重新选择配置。';
  if (code === 'generation_unavailable') return action === 'save' ? '生成模型绑定暂时无法保存，请稍后重试。' : '生成模型绑定暂时无法清除，请稍后重试。';
  const status = apiStatus(err);
  if (status === 401) return '登录已失效，请重新登录后再试。';
  if (status === 403) return '当前账号无权修改生成模型绑定。';
  if (status === 0) return '无法连接后端，请检查本地服务后重试。';
  if (isUnsupportedStatus(status)) return '当前后端未提供生成模型绑定接口。';
  return action === 'save' ? '保存生成模型绑定失败，请稍后重试。' : '清除生成模型绑定失败，请稍后重试。';
}

async function loadBinding(): Promise<void> {
  const token = ++bindingToken;
  bindingLoading.value = true;
  if (!binding.value) bindingPhase.value = 'loading';
  try {
    const state = await fetchCardGenerationBinding();
    if (!alive || token !== bindingToken) return;
    binding.value = state;
    bindingPhase.value = 'ready';
    bindingError.value = '';
  } catch (err) {
    if (!alive || token !== bindingToken) return;
    if (isUnsupported(err)) {
      binding.value = null;
      bindingPhase.value = 'unavailable';
      bindingError.value = '';
    } else {
      bindingPhase.value = 'error';
      bindingError.value = readError(err, '生成模型绑定');
    }
  } finally {
    if (alive && token === bindingToken) bindingLoading.value = false;
  }
}

async function loadModels(resetSelection = false): Promise<void> {
  const token = ++modelsToken;
  modelsLoading.value = true;
  if (modelsPhase.value !== 'ready') modelsPhase.value = 'loading';
  try {
    const list = await fetchCardGenerationModels();
    if (!alive || token !== modelsToken) return;
    models.value = list;
    modelsPhase.value = 'ready';
    modelsError.value = '';
    // The draft is user input only: refresh may keep it or clear it, but never picks a config on the user's behalf.
    if (resetSelection || (selectedConfigId.value && !list.some((option) => option.id === selectedConfigId.value))) selectedConfigId.value = '';
  } catch (err) {
    if (!alive || token !== modelsToken) return;
    if (resetSelection) selectedConfigId.value = '';
    if (isUnsupported(err)) {
      modelsPhase.value = 'unavailable';
      modelsError.value = '当前后端未提供模型配置列表接口。';
    } else {
      modelsPhase.value = 'error';
      modelsError.value = readError(err, '模型配置列表');
    }
  } finally {
    if (alive && token === modelsToken) modelsLoading.value = false;
  }
}

async function loadUsage(): Promise<void> {
  const token = ++usageToken;
  const characterId = usageCharacterId.value;
  if (!characterId) {
    usage.value = null;
    usageForCharacter = '';
    usageError.value = '';
    usagePhase.value = 'idle';
    usageLoading.value = false;
    return;
  }
  const sameCharacter = usageForCharacter === characterId;
  if (!sameCharacter || !usage.value) usagePhase.value = 'loading';
  usageForCharacter = characterId;
  usageError.value = '';
  usageLoading.value = true;
  try {
    const data = await fetchCardGenerationUsage(characterId);
    if (!alive || token !== usageToken) return;
    usage.value = data;
    usageForCharacter = characterId;
    usagePhase.value = 'ready';
  } catch (err) {
    if (!alive || token !== usageToken) return;
    usage.value = null;
    if (isUnsupported(err)) usagePhase.value = 'unavailable';
    else {
      usagePhase.value = 'error';
      usageError.value = usageLoadError(err);
    }
  } finally {
    if (alive && token === usageToken) usageLoading.value = false;
  }
}

async function refreshAll(options: { resetSelection?: boolean } = {}): Promise<void> {
  await Promise.all([loadBinding(), loadModels(options.resetSelection === true), loadUsage()]);
}

async function reload(): Promise<void> {
  if (pendingAction.value) return;
  writeError.value = '';
  infoMessage.value = '';
  await refreshAll();
}

function retryBinding() { if (pendingAction.value === '') void loadBinding(); }
function retryModels() { if (pendingAction.value === '') void loadModels(false); }
function retryUsage() { void loadUsage(); }

async function saveBinding(): Promise<void> {
  if (pendingAction.value || !canSave.value) return;
  const option = selectedOption.value;
  if (!option) return;
  pendingAction.value = 'save';
  writeError.value = '';
  infoMessage.value = '';
  try {
    const result = await saveCardGenerationBinding(option.id);
    if (!alive) return;
    binding.value = result.binding;
    bindingPhase.value = 'ready';
    bindingError.value = '';
    selectedConfigId.value = '';
    infoMessage.value = result.changed ? '已保存生成模型绑定。' : '绑定未变化，已刷新当前状态。';
    toast.notify(result.changed ? `已保存生成模型「${option.name}」` : '生成模型绑定未变化', { kind: 'ok', ms: 4500 });
    await refreshAll({ resetSelection: true });
  } catch (err) {
    if (!alive) return;
    writeError.value = writeFailure(err, 'save');
    toast.notify(writeError.value, { kind: 'error', ms: 5000 });
    await refreshAll({ resetSelection: false });
  } finally {
    if (alive) pendingAction.value = '';
  }
}

async function clearBinding(): Promise<void> {
  if (pendingAction.value || !canClear.value) return;
  pendingAction.value = 'clear';
  writeError.value = '';
  infoMessage.value = '';
  try {
    const result = await saveCardGenerationBinding(null);
    if (!alive) return;
    binding.value = result.binding;
    bindingPhase.value = 'ready';
    bindingError.value = '';
    selectedConfigId.value = '';
    infoMessage.value = '已清除生成模型绑定。';
    toast.notify('已清除生成模型绑定', { kind: 'ok', ms: 4500 });
    await refreshAll({ resetSelection: true });
  } catch (err) {
    if (!alive) return;
    writeError.value = writeFailure(err, 'clear');
    toast.notify(writeError.value, { kind: 'error', ms: 5000 });
    await refreshAll({ resetSelection: false });
  } finally {
    if (alive) pendingAction.value = '';
  }
}

watch(usageCharacterId, () => {
  usageToken += 1;
  usage.value = null;
  usageForCharacter = '';
  usageLoading.value = false;
  void loadUsage();
});
onMounted(() => { alive = true; void refreshAll(); });
onBeforeUnmount(() => {
  alive = false;
  bindingToken += 1;
  modelsToken += 1;
  usageToken += 1;
});
defineExpose({ reload });
</script>

<template>
  <section
    class="card-generation" data-testid="card-generation-binding" aria-labelledby="card-generation-heading"
    :data-global-enabled="globalEnabled ? '1' : '0'"
    :data-configured="binding?.configured ? '1' : '0'" :data-available="binding?.available ? '1' : '0'"
    :data-reason="binding?.reason || ''"
  >
    <div class="card-generation-head">
      <div class="card-generation-title-row">
        <strong id="card-generation-heading">生成模型</strong>
        <span class="card-generation-badge" :class="'is-' + bindingStateKind" data-testid="generation-binding-state" aria-live="polite">{{ bindingStatusLabel }}</span>
        <button class="card-generation-link card-generation-refresh" type="button" :disabled="!canRefresh" data-action="generation-refresh" @click="reload">{{ pendingAction ? '处理中…' : refreshing ? '刷新中…' : '刷新' }}</button>
      </div>
      <small class="card-generation-intro">供受信卡脚本使用的对话模型；模型调用可能产生费用，请仅绑定可信配置。</small>
    </div>

    <div v-if="bindingPhase === 'loading'" class="card-generation-empty" data-testid="generation-loading" role="status">正在读取生成模型设置…</div>
    <div v-else-if="bindingPhase === 'unavailable'" class="card-generation-unavailable" data-testid="generation-unavailable" role="status">
      当前后端未提供卡片生成模型绑定接口，暂时无法查看或编辑。
    </div>
    <div v-else-if="bindingPhase === 'error' && !binding" class="card-generation-error card-generation-banner" role="alert" data-testid="generation-load-error">
      {{ bindingError }}
      <button class="card-generation-link" type="button" data-action="generation-binding-retry" @click="retryBinding">重试</button>
    </div>
    <template v-else-if="binding">
      <div v-if="bindingPhase === 'error'" class="card-generation-error card-generation-banner" role="alert" data-testid="generation-load-error">
        {{ bindingError }}
        <button class="card-generation-link" type="button" data-action="generation-binding-retry" @click="retryBinding">重试</button>
      </div>

      <div class="card-generation-current" :class="'is-' + bindingStateKind" data-testid="generation-current">
        <span class="card-generation-current-label">当前绑定</span>
        <template v-if="binding.configured && binding.available">
          <strong class="card-generation-current-value" data-testid="generation-current-model" :title="currentLabel">{{ currentLabel }}</strong>
          <code v-if="binding.configId" class="card-generation-current-id mono" data-testid="generation-current-id" :title="binding.configId">{{ shortId(binding.configId) }}</code>
        </template>
        <template v-else-if="binding.configured">
          <strong class="card-generation-current-value" data-testid="generation-current-model">当前绑定的配置不可用</strong>
          <span class="card-generation-reason" data-testid="generation-unavailable-reason">{{ unavailableReason }}</span>
          <code v-if="binding.configId" class="card-generation-current-id mono" data-testid="generation-current-id" :title="binding.configId">{{ shortId(binding.configId) }}</code>
        </template>
        <strong v-else class="card-generation-current-value" data-testid="generation-current-model">当前未配置生成模型。</strong>
        <div class="card-generation-scope">
          <span class="card-generation-scope-tag" data-testid="generation-scope">全局绑定 · 受信卡共用</span>
          <small>所有受信卡共用此模型，不会为单张卡单独保存；每日额度按角色分别计算。</small>
        </div>
      </div>

      <div v-if="!globalEnabled" class="card-generation-notice" role="status" data-testid="generation-global-off">
        <b>脚本总开关关闭，不会调用模型。</b>仍可预先保存绑定；绑定本身不会开启总开关、授权卡片或执行脚本。
      </div>
      <div v-else-if="trustedCount === 0" class="card-generation-notice is-muted" role="status" data-testid="generation-no-trusted">
        尚无已授权的卡片脚本；保存绑定不会自动授权，当前不会触发模型调用。
      </div>

      <div v-if="writeError" class="card-generation-error card-generation-banner" role="alert" data-testid="generation-write-error">{{ writeError }}</div>
      <div v-if="infoMessage" class="card-generation-info" role="status" data-testid="generation-info">{{ infoMessage }}</div>

      <form class="card-generation-form" novalidate @submit.prevent="saveBinding">
        <label class="card-generation-label" for="card-generation-config">选择已保存的对话配置</label>
        <select
          id="card-generation-config" v-model="selectedConfigId" class="select card-generation-select"
          :disabled="selectDisabled" :aria-busy="busy ? 'true' : 'false'" :title="selectedOption ? optionLabel(selectedOption) : undefined"
          data-testid="generation-config-select" aria-describedby="card-generation-select-hint"
        >
          <option value="">{{ selectPlaceholder }}</option>
          <option v-for="option in models" :key="option.id" :value="option.id">{{ optionLabel(option) }}</option>
        </select>
        <small id="card-generation-select-hint" class="card-generation-hint">仅列出有效的已保存对话配置，不会自动选择默认项。</small>

        <div v-if="modelsPhase === 'error' || modelsPhase === 'unavailable'" class="card-generation-error" role="alert" data-testid="generation-models-error">
          {{ modelsError }}
          <button v-if="modelsPhase === 'error'" class="card-generation-link" type="button" data-action="generation-models-retry" @click="retryModels">重试</button>
        </div>
        <div v-else-if="modelsPhase === 'ready' && !models.length" class="card-generation-empty card-generation-no-configs" data-testid="generation-no-configs">
          暂无可绑定的对话模型配置。请先在「模型与配置」工作区保存一个有效的对话模型配置。
        </div>

        <div class="card-generation-actions">
          <button class="btn btn-primary btn-sm" type="submit" :disabled="!canSave" data-action="generation-save" data-testid="generation-save">
            {{ pendingAction === 'save' ? '保存中…' : pendingAction === 'clear' ? '清除中…' : '保存生成模型' }}
          </button>
          <button v-if="binding.configured" class="btn btn-secondary btn-sm btn-delete" type="button" :disabled="!canClear" data-action="generation-clear" data-testid="generation-clear" @click="clearBinding">
            {{ pendingAction === 'clear' ? '清除中…' : '清除绑定' }}
          </button>
        </div>
        <small class="card-generation-hint">保存绑定不会开启总开关或自动授权卡片脚本。</small>
      </form>

      <div class="card-generation-usage" data-testid="generation-usage" :data-phase="usagePhase" :data-character-id="usageCharacterId">
        <div class="card-generation-usage-head">
          <strong>今日额度</strong>
          <span class="card-generation-usage-scope" data-testid="generation-usage-scope">
            <template v-if="usageCharacterId">当前角色 · {{ usageCharacterName }}<template v-if="usage"> · UTC {{ usage.day }}</template></template>
            <template v-else>未选择角色</template>
          </span>
        </div>
        <div v-if="usagePhase === 'idle'" class="card-generation-usage-note" data-testid="generation-usage-empty">选择角色后可查看其每日调用额度。</div>
        <div v-else-if="usagePhase === 'loading' && !usage" class="card-generation-usage-note" role="status" data-testid="generation-usage-loading">正在读取今日额度…</div>
        <div v-else-if="usagePhase === 'unavailable'" class="card-generation-usage-note" data-testid="generation-usage-unavailable">当前后端未提供今日生成额度接口。</div>
        <div v-else-if="usagePhase === 'error'" class="card-generation-error" role="alert" data-testid="generation-usage-error">
          {{ usageError }}
          <button class="card-generation-link" type="button" data-action="generation-usage-retry" @click="retryUsage">重试</button>
        </div>
        <div v-else-if="usage && remaining" class="card-generation-usage-grid">
          <div class="card-generation-meter" data-testid="generation-usage-calls" :data-remaining="remaining.calls" :data-used="usage.calls" :data-limit="usage.limits.calls">
            <span class="card-generation-meter-label">剩余调用</span>
            <strong class="card-generation-meter-value mono">{{ formatNumber(remaining.calls) }}<small> / {{ formatNumber(usage.limits.calls) }}</small></strong>
            <small class="card-generation-meter-sub">已用 {{ formatNumber(usage.calls) }} 次</small>
          </div>
          <div class="card-generation-meter" data-testid="generation-usage-output" :data-remaining="remaining.outputTokens" :data-used="usage.outputTokens" :data-limit="usage.limits.outputTokens">
            <span class="card-generation-meter-label">剩余输出 Token</span>
            <strong class="card-generation-meter-value mono">{{ formatNumber(remaining.outputTokens) }}<small> / {{ formatNumber(usage.limits.outputTokens) }}</small></strong>
            <small class="card-generation-meter-sub">已用 {{ formatNumber(usage.outputTokens) }}</small>
          </div>
          <div class="card-generation-meter" data-testid="generation-usage-input" :data-remaining="remaining.inputChars" :data-used="usage.inputChars" :data-limit="usage.limits.inputChars">
            <span class="card-generation-meter-label">剩余输入字符</span>
            <strong class="card-generation-meter-value mono">{{ formatNumber(remaining.inputChars) }}<small> / {{ formatNumber(usage.limits.inputChars) }}</small></strong>
            <small class="card-generation-meter-sub">已用 {{ formatNumber(usage.inputChars) }}</small>
          </div>
        </div>
      </div>
    </template>
  </section>
</template>

<style scoped>
.card-generation { display: flex; flex-direction: column; gap: 8px; margin-top: 8px; padding-top: 12px; border-top: 1px solid var(--line); min-width: 0; }
.card-generation-head { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
.card-generation-title-row { display: flex; align-items: center; gap: 6px 8px; flex-wrap: wrap; min-width: 0; }
.card-generation-title-row strong { color: var(--text-strong, var(--text)); font-size: 12px; }
.card-generation-badge { flex: none; padding: 1px 6px; border: 1px solid var(--line-2); border-radius: 999px; background: var(--surface-deep, transparent); color: var(--text-3); font-size: 9.5px; line-height: 1.5; white-space: nowrap; }
.card-generation-badge.is-ready { color: var(--success, #879A39); border-color: rgba(135, 154, 57, .45); }
.card-generation-badge.is-warn { color: #d5a24a; border-color: #6b5326; }
.card-generation-badge.is-off { color: var(--text-3); }
.card-generation-badge.is-unknown { color: var(--text-3); }
.card-generation-intro { color: var(--text-3); font-size: 10.5px; line-height: 1.55; }
.card-generation-link { padding: 0; border: 0; background: none; color: var(--accent-hover); font-size: 10.5px; line-height: 1.5; cursor: pointer; text-decoration: underline; }
.card-generation-link:disabled { opacity: .55; cursor: default; }
.card-generation-link:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: 2px; }
.card-generation-refresh { margin-left: auto; flex: none; min-height: 24px; }
.card-generation-empty { color: var(--text-3); font-size: 11px; line-height: 1.6; padding: 4px 0; }
.card-generation-hint { color: var(--text-3); font-size: 10.3px; line-height: 1.55; overflow-wrap: anywhere; }
.card-generation-error { color: var(--danger-text, #E8705F); font-size: 10.8px; line-height: 1.55; overflow-wrap: anywhere; }
.card-generation-banner { padding: 6px 9px; border: 1px solid #5B2C28; border-radius: 6px; background: rgba(192, 62, 53, .08); }
.card-generation-unavailable { color: var(--text-3); font-size: 11px; line-height: 1.6; padding: 8px 10px; border: 1px dashed var(--line-2); border-radius: 8px; overflow-wrap: anywhere; }
.card-generation-info { padding: 6px 9px; border: 1px solid rgba(135, 154, 57, .42); border-radius: 6px; background: rgba(135, 154, 57, .08); color: var(--text-2); font-size: 10.8px; line-height: 1.55; overflow-wrap: anywhere; }
.card-generation-notice { padding: 6px 9px; border: 1px solid #6b5326; border-radius: 6px; background: rgba(180, 140, 60, .1); color: var(--text-2); font-size: 10.8px; line-height: 1.6; overflow-wrap: anywhere; }
.card-generation-notice b { color: var(--text); font-weight: 600; }
.card-generation-notice.is-muted { border-color: var(--line-2); background: var(--surface-deep, transparent); color: var(--text-3); }
.card-generation-current { display: flex; flex-direction: column; gap: 3px; padding: 8px 10px; border: 1px solid var(--line); border-radius: 8px; background: var(--surface-deep, transparent); min-width: 0; }
.card-generation-current.is-warn { border-color: #6b5326; background: rgba(208, 162, 21, .07); }
.card-generation-current-label { color: var(--text-3); font-size: 10px; line-height: 1.5; }
.card-generation-current-value { color: var(--text); font-size: 11.5px; font-weight: 600; line-height: 1.55; overflow-wrap: anywhere; }
.card-generation-reason { color: #d5a24a; font-size: 10.5px; line-height: 1.55; overflow-wrap: anywhere; }
.card-generation-current-id { align-self: flex-start; max-width: 100%; color: var(--text-3); font-size: 9.5px; line-height: 1.5; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.card-generation-scope { display: flex; align-items: center; gap: 4px 7px; flex-wrap: wrap; margin-top: 4px; padding-top: 6px; border-top: 1px solid var(--line); min-width: 0; }
.card-generation-scope-tag { flex: none; padding: 1px 6px; border: 1px solid var(--line-2); border-radius: 4px; color: var(--text-2, var(--text)); font-size: 9.8px; line-height: 1.55; white-space: nowrap; }
.card-generation-scope small { flex: 1 1 180px; min-width: 0; color: var(--text-3); font-size: 10px; line-height: 1.5; overflow-wrap: anywhere; }
.card-generation-form { display: flex; flex-direction: column; gap: 5px; min-width: 0; }
.card-generation-label { color: var(--text-2, var(--text)); font-size: 10.8px; line-height: 1.5; }
.card-generation-select { width: 100%; min-width: 0; height: 32px; padding: 0 8px; border: 1px solid var(--line-2); border-radius: 6px; background: var(--surface-deep, var(--surface-canvas)); color: var(--text); font-family: var(--font-ui, inherit); font-size: 11px; cursor: pointer; text-overflow: ellipsis; }
.card-generation-select:focus { border-color: var(--accent); box-shadow: 0 0 0 2px rgba(218, 112, 44, .13); outline: none; }
.card-generation-select:disabled { opacity: .6; cursor: default; }
.card-generation-actions { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 2px; }
.card-generation-actions .btn { min-height: 28px; }
.card-generation-usage { display: flex; flex-direction: column; gap: 6px; padding: 8px 10px; border: 1px solid var(--line); border-radius: 8px; background: var(--surface-deep, transparent); min-width: 0; }
.card-generation-usage-head { display: flex; align-items: baseline; gap: 4px 8px; flex-wrap: wrap; min-width: 0; }
.card-generation-usage-head strong { color: var(--text); font-size: 11px; font-weight: 600; }
.card-generation-usage-scope { margin-left: auto; min-width: 0; color: var(--text-3); font-size: 9.8px; line-height: 1.5; overflow-wrap: anywhere; }
.card-generation-usage-note { color: var(--text-3); font-size: 10.5px; line-height: 1.55; }
.card-generation-usage-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 6px; min-width: 0; }
.card-generation-meter { display: flex; flex-direction: column; gap: 1px; min-width: 0; padding: 6px 7px; border: 1px solid var(--line); border-radius: 6px; background: var(--surface-canvas, transparent); }
.card-generation-meter-label { color: var(--text-3); font-size: 9.5px; line-height: 1.45; overflow-wrap: anywhere; }
.card-generation-meter-value { color: var(--text); font-size: 12px; font-weight: 600; line-height: 1.45; overflow-wrap: anywhere; }
.card-generation-meter-value small { color: var(--text-3); font-size: 9.5px; font-weight: 400; }
.card-generation-meter-sub { color: var(--text-3); font-size: 9.2px; line-height: 1.45; overflow-wrap: anywhere; }
@media (max-width: 839.98px) {
  .card-generation-refresh { min-height: 48px; padding: 0 4px; }
  .card-generation-actions .btn { min-height: 48px; }
  .card-generation-select { height: 48px; font-size: 16px; }
  .card-generation-link { min-height: 40px; }
}
</style>
