import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import type { AppSettingsRoot, MemoryConfig, ModelConfig, Provider, SettingsPrefs, UiBgPrefs, CustomTheme, StageRole, StageSettings } from '../types';
import { get, patch, post, del } from '../services/api';
import { applyAppearance } from '../utils/appearance';
import { DEFAULT_CUSTOM_THEME } from '../utils/themes';
import { cloneStagePerformance } from '../constants/stage';
import { useCatalogStore } from './catalog';

const FALLBACK_PREFS: SettingsPrefs = {
  msgSize: 17, msgLeading: 1.75, theme: 'ink-copper', customTheme: { accent: '#DA702C', canvas: '#100F0F', panel: '#1C1B1A', text: '#CECDC3' },
  uiBg: { kind: 'none', custom: '', dim: 0.58, opacity: 0.8, blur: 0, glass: 0 },
  conversationBg: { kind: 'none', custom: '', dim: 0.68 },
};
const FALLBACK_MEMORY: MemoryConfig = { threshold: 0.42, topK: 4, scope: { chat: true, character: false, global: false } };
export const STAGE_ROLES: { id: StageRole; label: string; hint: string }[] = [
  { id: 'director', label: '导演', hint: '低频剧情规划与干预（后续阶段启用）；选择对话配置作为模型来源' },
  { id: 'world', label: '世界裁定', hint: '环境与模糊因果裁定（后续阶段启用）；选择对话配置作为模型来源' },
  { id: 'character', label: '角色决策', hint: '独立视角输出结构化 intent/emotion JSON；模型、采样参数与提示词全部来自所选配置里的模型+预设' },
  { id: 'narrator', label: '旁白演出', hint: '把已裁定决策流式渲染为演出正文；模型、采样参数与提示词全部来自所选配置里的模型+预设' },
];
const FALLBACK_STAGE: StageSettings = {
  enabled: false,
  roleRoutes: {
    director: { configId: null }, world: { configId: null }, character: { configId: null }, narrator: { configId: null },
  },
  runtime: { autoPlay: true, maxAutoBeats: 2, pauseOnLeave: true, maxCallsPerBeat: 4, decisionRetries: 1, maxBeatsPerSession: 200, maxTokensPerSession: 200000, recentEvents: 24, snapshotEvery: 1, engine: 'card', maxCharactersPerTick: 4, maxTokensPerBeat: 6000, globalMaxConcurrentCalls: 4, characterCooldownSeconds: 0, directorEveryTicks: 4, directorMaxInterventions: 20, proposalTimeout: 45, narratorFallback: true },
  memory: { topK: 4, threshold: 0.42, embeddingConfigId: null, rerankConfigId: null },
  media: { imageConfigId: null, ttsConfigId: null, sttConfigId: null, autoIllustrate: false, autoNarrate: false, voiceMap: {} },
  performance: cloneStagePerformance(),
};
function mergeStage(raw: any): StageSettings {
  const src = raw && typeof raw === 'object' ? raw : {};
  const out: StageSettings = structuredClone(FALLBACK_STAGE);
  out.enabled = !!src.enabled;
  for (const r of STAGE_ROLES) {
    const route = src.roleRoutes?.[r.id];
    if (route && typeof route === 'object') out.roleRoutes[r.id] = { configId: route.configId || null };
  }
  if (src.runtime && typeof src.runtime === 'object') out.runtime = { ...out.runtime, ...src.runtime };
  if (src.memory && typeof src.memory === 'object') out.memory = { ...out.memory, ...src.memory };
  if (src.media && typeof src.media === 'object') out.media = { ...out.media!, ...src.media, voiceMap: (src.media.voiceMap && typeof src.media.voiceMap === 'object') ? { ...src.media.voiceMap } : out.media!.voiceMap };
  out.performance = cloneStagePerformance(src.performance);
  return out;
}

export const useSettingsStore = defineStore('settings', () => {
  const prefs = ref<SettingsPrefs>(structuredClone(FALLBACK_PREFS));
  const appearanceScope = ref<{ scope: string; convId: string | null }>({ scope: 'global', convId: null });
  const memoryCfg = ref<MemoryConfig>(structuredClone(FALLBACK_MEMORY));
  const providers = ref<Provider[]>([]);
  const configs = ref<ModelConfig[]>([]);
  const activeProviderId = ref<string | null>(null);
  const activeConfigId = ref<string | null>(null);
  const connectionEnabled = ref(false);
  const stage = ref<StageSettings>(mergeStage(null));
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stageTimer: ReturnType<typeof setTimeout> | null = null;
  let memoryTimer: ReturnType<typeof setTimeout> | null = null;
  let stageEditVersion = 0;

  function hydrate(root: AppSettingsRoot | null | undefined, list: Provider[] = [], configList: ModelConfig[] = []) {
    const source: any = root && typeof root === 'object' ? root : {};
    prefs.value = { ...structuredClone(FALLBACK_PREFS), ...(source.settings || {}) };
    prefs.value.customTheme = { ...DEFAULT_CUSTOM_THEME, ...(prefs.value.customTheme || {}) };
    prefs.value.uiBg = { ...FALLBACK_PREFS.uiBg, ...(prefs.value.uiBg || {}) };
    prefs.value.conversationBg = { ...FALLBACK_PREFS.conversationBg, ...(prefs.value.conversationBg || {}) };
    appearanceScope.value = source.appearanceScope || { scope: 'global', convId: null };
    memoryCfg.value = { ...structuredClone(FALLBACK_MEMORY), ...(source.memory || {}) };
    memoryCfg.value.scope = { ...FALLBACK_MEMORY.scope, ...(source.memory?.scope || {}) };
    activeProviderId.value = source.activeProviderId || null;
    activeConfigId.value = source.activeConfigId || null;
    connectionEnabled.value = !!source.connectionEnabled;
    stage.value = mergeStage(source.stage);
    providers.value = Array.isArray(list) ? list : [];
    configs.value = Array.isArray(configList) ? configList : [];
    apply();
  }
  const chatConfigs = computed(() => configs.value.filter((c) => c.kind === 'chat'));
  const activeConfig = computed<ModelConfig | null>(() => configs.value.find((c) => c.id === activeConfigId.value) || null);
  const activeConfigValid = computed(() => !!activeConfig.value?.valid && activeConfig.value?.kind === 'chat');
  const stageReady = computed(() => {
    if (!stage.value.enabled) return false;
    const ok = (role: StageRole) => {
      const cfg = configs.value.find((c) => c.id === stage.value.roleRoutes[role].configId);
      return !!cfg && cfg.valid && cfg.kind === 'chat';
    };
    return ok('character') && ok('narrator');
  });
  function setStageEnabled(enabled: boolean) {
    stage.value.enabled = enabled;
    if (enabled) {
      const fallback = activeConfigValid.value ? activeConfigId.value : (chatConfigs.value.find((c) => c.isDefault && c.valid) || chatConfigs.value.find((c) => c.valid))?.id || null;
      for (const r of STAGE_ROLES) {
        if (!stage.value.roleRoutes[r.id].configId && fallback) stage.value.roleRoutes[r.id].configId = fallback;
      }
    }
    scheduleStageSave();
  }
  function apply() { applyAppearance(prefs.value); }
  async function saveNow() {
    apply();
    if (timer) { clearTimeout(timer); timer = null; }
    await patch('/api/settings', { settings: prefs.value, appearanceScope: appearanceScope.value });
  }
  function scheduleSave(ms = 250) {
    apply();
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { timer = null; saveNow().catch(() => { /* toast handled by UI action if needed */ }); }, ms);
  }
  function scheduleStageSave(ms = 250) {
    stageEditVersion += 1;
    if (stageTimer) clearTimeout(stageTimer);
    stageTimer = setTimeout(() => { stageTimer = null; saveStageNow().catch(() => { /* toast handled by UI action if needed */ }); }, ms);
  }
  function scheduleMemorySave(ms = 120) {
    if (memoryTimer) clearTimeout(memoryTimer);
    memoryTimer = setTimeout(() => { memoryTimer = null; saveMemoryNow().catch(() => { /* toast handled by UI action if needed */ }); }, ms);
  }
  function updatePref<K extends keyof SettingsPrefs>(key: K, value: SettingsPrefs[K]) { prefs.value[key] = value; scheduleSave(); }
  function setTheme(id: string) { prefs.value.theme = id; scheduleSave(); }
  function updateCustomTheme(key: keyof CustomTheme, value: string) { prefs.value.theme = 'custom'; prefs.value.customTheme[key] = value; scheduleSave(); }
  function updateUiBg(patchObj: Partial<UiBgPrefs>) { prefs.value.uiBg = { ...prefs.value.uiBg, ...patchObj }; scheduleSave(); }
  function resetGlobalAppearance() {
    prefs.value.theme = 'ink-copper';
    prefs.value.customTheme = structuredClone(DEFAULT_CUSTOM_THEME);
    prefs.value.uiBg = structuredClone(FALLBACK_PREFS.uiBg);
    scheduleSave();
  }
  // Legacy active provider mirrors the chat model of the active configuration; kept for old data & labels.
  const activeProvider = computed(() => providers.value.find((p) => p.id === activeProviderId.value) || null);
  const activeChatConfig = computed<ModelConfig | null>(() => activeConfigValid.value ? activeConfig.value : (chatConfigs.value.find((c) => c.isDefault && c.valid) || chatConfigs.value.find((c) => c.valid) || null));
  const connected = computed(() => !!activeChatConfig.value);
  async function reloadProviders() { const res = await get<{ items: Provider[] }>('/api/providers'); providers.value = res.items; }
  async function reloadConfigs() {
    const res = await get<{ items: ModelConfig[]; activeConfigId?: string | null }>('/api/configs');
    configs.value = res.items || [];
    if (res.activeConfigId !== undefined) activeConfigId.value = res.activeConfigId;
  }
  async function createProvider(data: Partial<Provider>) {
    const p = await post<Provider>('/api/providers', data);
    if ((p.kind || 'chat') === 'chat') { activeProviderId.value = p.id; connectionEnabled.value = false; }
    await Promise.all([reloadProviders(), reloadConfigs()]);
    return p;
  }
  async function updateProvider(id: string, data: Partial<Provider>) {
    const p = await patch<Provider>(`/api/providers/${encodeURIComponent(id)}`, data);
    await Promise.all([reloadProviders(), reloadConfigs()]);
    return p;
  }
  async function deleteProvider(id: string) {
    const removed = (await del<{ removed: Provider }>(`/api/providers/${encodeURIComponent(id)}`)).removed;
    try {
      const root = await get<AppSettingsRoot>('/api/settings');
      activeProviderId.value = root.activeProviderId || null;
      activeConfigId.value = root.activeConfigId || null;
      connectionEnabled.value = !!root.connectionEnabled;
    } catch { /* settings refresh is best effort after deletion */ }
    await Promise.all([reloadProviders(), reloadConfigs()]);
    return removed;
  }
  async function restoreProvider(removed: Provider) {
    const copy: any = { ...removed };
    delete copy.createdAt; delete copy.updatedAt; delete copy.connected; delete copy.removedConfigs;
    // Keep the original id so saved configs/undo snapshots can re-bind exactly.
    const p = await post<Provider>('/api/providers', copy);
    for (const cfg of removed.removedConfigs || []) {
      try { await post('/api/configs/restore', cfg); } catch { /* pair may already exist */ }
    }
    if (removed.connected) await activateProvider(p.id, true);
    await Promise.all([reloadProviders(), reloadConfigs()]);
    return p;
  }
  async function activateProvider(id: string, connectedState?: boolean) {
    const res = await post<any>(`/api/providers/${encodeURIComponent(id)}/activate`, { connected: connectedState });
    activeProviderId.value = res.settings.activeProviderId;
    connectionEnabled.value = !!res.settings.connectionEnabled;
    if (res.settings.activeConfigId !== undefined) activeConfigId.value = res.settings.activeConfigId;
    await Promise.all([reloadProviders(), reloadConfigs()]);
  }
  async function testActiveProvider(): Promise<{ ok: boolean; error?: string; models?: string[] }> {
    const p = activeProvider.value;
    if (!p) return { ok: false, error: '尚未添加模型提供商' };
    const res = await post<{ ok: boolean; error?: string; models?: string[] }>('/api/providers/test', { connection: { baseUrl: p.baseUrl, apiKey: p.apiKey, model: p.model, timeout: p.timeout, proxy: p.proxy } });
    if (res.ok) await activateProvider(p.id, true);
    else { connectionEnabled.value = false; await reloadProviders(); }
    return res;
  }
  // ---------- saved Configurations = model + preset references ----------
  async function createConfig(data: Partial<ModelConfig> & { modelId: string; presetId: string }) {
    const c = await post<ModelConfig>('/api/configs', data);
    await Promise.all([reloadConfigs(), reloadProviders()]);
    return c;
  }
  async function updateConfig(id: string, data: Partial<ModelConfig>) {
    const c = await patch<ModelConfig>(`/api/configs/${encodeURIComponent(id)}`, data);
    await reloadConfigs();
    return c;
  }
  async function activateConfig(id: string, connectedState?: boolean) {
    const res = await post<any>(`/api/configs/${encodeURIComponent(id)}/activate`, { connected: connectedState });
    activeConfigId.value = res.settings.activeConfigId || id;
    activeProviderId.value = res.settings.activeProviderId || null;
    connectionEnabled.value = !!res.settings.connectionEnabled;
    await Promise.all([reloadConfigs(), reloadProviders()]);
    return res;
  }
  async function setDefaultConfig(id: string) {
    const c = await post<ModelConfig>(`/api/configs/${encodeURIComponent(id)}/default`, {});
    await Promise.all([reloadConfigs(), reloadProviders()]);
    return c;
  }
  async function deleteConfig(id: string) {
    const res = await del<{ removed: ModelConfig; settings?: any }>(`/api/configs/${encodeURIComponent(id)}`);
    if (res.settings) {
      activeConfigId.value = res.settings.activeConfigId || null;
      activeProviderId.value = res.settings.activeProviderId || null;
      connectionEnabled.value = !!res.settings.connectionEnabled;
    }
    await Promise.all([reloadConfigs(), reloadProviders()]);
    return res.removed;
  }
  async function restoreConfig(removed: ModelConfig) {
    const c = await post<ModelConfig>('/api/configs/restore', removed);
    await Promise.all([reloadConfigs(), reloadProviders()]);
    return c;
  }
  async function testConfig(id: string) {
    return await post<{ ok: boolean; error?: string; models?: string[]; detail?: string }>(`/api/configs/${encodeURIComponent(id)}/test`, {});
  }
  async function saveStageNow() {
    if (stageTimer) { clearTimeout(stageTimer); stageTimer = null; }
    stageEditVersion += 1;
    const version = stageEditVersion;
    const saved = await patch<AppSettingsRoot>('/api/settings', { stage: stage.value });
    // Do not replace stage edited locally while this save was in flight.
    if (saved?.stage && version === stageEditVersion) stage.value = mergeStage(saved.stage);
    return saved;
  }
  async function saveMemoryNow() {
    if (memoryTimer) { clearTimeout(memoryTimer); memoryTimer = null; }
    return await patch<AppSettingsRoot>('/api/settings', { memory: memoryCfg.value });
  }
  return { prefs, appearanceScope, memoryCfg, providers, configs, activeProviderId, activeConfigId, activeProvider, activeConfig, activeConfigValid, activeChatConfig, chatConfigs, connected, stage, stageReady, setStageEnabled, hydrate, apply, saveNow, saveStageNow, scheduleSave, scheduleStageSave, saveMemoryNow, scheduleMemorySave, updatePref, setTheme, updateCustomTheme, updateUiBg, resetGlobalAppearance, reloadProviders, reloadConfigs, activateProvider, createProvider, updateProvider, deleteProvider, restoreProvider, testActiveProvider, createConfig, updateConfig, activateConfig, setDefaultConfig, deleteConfig, restoreConfig, testConfig };
});
