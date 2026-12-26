import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import { api, del, get, post } from '../services/api';

export interface InstalledPlugin {
  id: string;
  name: string;
  description?: string;
  version?: string;
  apiVersion?: number;
  enabled: boolean;
  installed?: boolean;
  installedAt?: string;
  packageSha256?: string;
  sha256?: string;
  size?: number;
  capabilities?: string[];
  frontendUrl?: string | null;
  runtime?: string;
  error?: string | null;
  [key: string]: any;
}

export interface AvailablePlugin {
  id: string;
  name: string;
  description?: string;
  version?: string;
  apiVersion?: number;
  file?: string;
  size?: number;
  sha256?: string;
  downloadUrl?: string;
  installed?: boolean;
  installedVersion?: string | null;
  updateAvailable?: boolean;
  capabilities?: string[];
  [key: string]: any;
}

export type StCompatLevel = 'ready' | 'blocked';

export interface StCompatIssue {
  code: string;
  message: string;
  file?: string;
  [key: string]: unknown;
}

export type StCompatWarning = StCompatIssue | string;

export interface StCompatSource {
  url: string;
  commit: string;
  requestedRef?: string;
  archiveSha256?: string;
  [key: string]: unknown;
}

export interface StCompatManifest {
  js?: string | string[];
  css?: string | string[] | null;
  loadingOrder?: unknown;
  requires?: unknown;
  optional?: unknown;
  dependencies?: unknown;
  generateInterceptor?: unknown;
  [key: string]: unknown;
}

export interface StCompatCompatibility {
  level: StCompatLevel;
  issues: StCompatIssue[];
  warnings: StCompatWarning[];
  scannedFiles?: number | string[];
  [key: string]: unknown;
}

export interface StCompatLastRun {
  level: 'info' | 'error' | string;
  message: string;
  at?: string;
  [key: string]: unknown;
}

export interface StCompatRecord {
  id: string;
  name: string;
  version: string;
  author: string;
  homepage?: string;
  enabled: boolean;
  installedAt: string;
  source: StCompatSource;
  manifest: StCompatManifest;
  compatibility: StCompatCompatibility;
  size?: number;
  fileCount?: number;
  settingsBytes?: number;
  lastRun?: StCompatLastRun | null;
  [key: string]: unknown;
}

export interface StCompatRuntime {
  mode: 'sandboxed-compat' | string;
  apiLevel: number;
  note: string;
  [key: string]: unknown;
}

export interface StCompatSettingsResponse {
  id: string;
  settings: Record<string, any>;
}

interface PluginsPayload {
  items?: InstalledPlugin[];
  available?: AvailablePlugin[];
}

interface StCompatPayload {
  items?: StCompatRecord[];
  runtime?: Partial<StCompatRuntime> | null;
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function normalizeNotice(raw: unknown): StCompatIssue {
  if (typeof raw === 'string') return { code: '', message: raw };
  const obj = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  const file = typeof obj.file === 'string' && obj.file ? obj.file : undefined;
  return {
    ...obj,
    code: String(obj.code || ''),
    message: String(obj.message || obj.detail || obj.code || '未知兼容问题'),
    ...(file ? { file } : {}),
  };
}

function normalizeStRecord(raw: any): StCompatRecord {
  const src = raw && typeof raw === 'object' ? raw : {};
  const source = src.source && typeof src.source === 'object' ? src.source : {};
  const manifest = src.manifest && typeof src.manifest === 'object' ? src.manifest : {};
  const compatibility = src.compatibility && typeof src.compatibility === 'object' ? src.compatibility : {};
  const lastRun = src.lastRun && typeof src.lastRun === 'object'
    ? { ...src.lastRun, level: String(src.lastRun.level || 'info'), message: String(src.lastRun.message || '') }
    : null;
  return {
    ...src,
    id: String(src.id || ''),
    name: String(src.name || src.id || '未命名兼容扩展'),
    version: String(src.version || ''),
    author: String(src.author || ''),
    enabled: !!src.enabled,
    installedAt: String(src.installedAt || ''),
    source: {
      ...source,
      url: String(source.url || ''),
      commit: String(source.commit || ''),
    },
    manifest: { ...manifest },
    compatibility: {
      ...compatibility,
      level: compatibility.level === 'ready' ? 'ready' : 'blocked',
      issues: Array.isArray(compatibility.issues) ? compatibility.issues.map(normalizeNotice) : [],
      warnings: Array.isArray(compatibility.warnings) ? compatibility.warnings.map((w: unknown) => (
        typeof w === 'string' ? w : normalizeNotice(w)
      )) : [],
    },
    lastRun,
  };
}

function withVersion(raw: string, version: string): string {
  const hashAt = raw.indexOf('#');
  const hash = hashAt >= 0 ? raw.slice(hashAt) : '';
  const noHash = hashAt >= 0 ? raw.slice(0, hashAt) : raw;
  const queryAt = noHash.indexOf('?');
  const base = queryAt >= 0 ? noHash.slice(0, queryAt) : noHash;
  const query = queryAt >= 0 ? noHash.slice(queryAt + 1) : '';
  if (query.split('&').some((pair) => pair.split('=')[0] === 'v')) return raw;
  return `${base}${query ? `?${query}&` : '?'}v=${encodeURIComponent(version || '0')}${hash}`;
}

export const usePluginsStore = defineStore('plugins', () => {
  const items = ref<InstalledPlugin[]>([]);
  const available = ref<AvailablePlugin[]>([]);
  const loading = ref(false);
  const loaded = ref(false);
  const error = ref('');
  let requestSeq = 0;

  const stItems = ref<StCompatRecord[]>([]);
  const stLoading = ref(false);
  const stLoaded = ref(false);
  const stError = ref('');
  const stRuntime = ref<StCompatRuntime>({ mode: 'sandboxed-compat', apiLevel: 1, note: '' });
  let stRequestSeq = 0;

  async function load(): Promise<void> {
    const seq = ++requestSeq;
    loading.value = true;
    try {
      const res = await get<PluginsPayload>('/api/plugins');
      if (seq !== requestSeq) return;
      items.value = (Array.isArray(res?.items) ? res.items : [])
        .filter((item) => item && typeof item === 'object')
        .map((item) => ({ ...item, id: String(item.id || ''), enabled: !!item.enabled }));
      available.value = (Array.isArray(res?.available) ? res.available : [])
        .filter((item) => item && typeof item === 'object')
        .map((item) => ({ ...item, id: String(item.id || '') }));
      error.value = '';
    } catch (err) {
      if (seq !== requestSeq) return;
      error.value = messageOf(err);
    } finally {
      if (seq === requestSeq) {
        loading.value = false;
        loaded.value = true;
      }
    }
  }

  async function reloadAfterMutation(fallback: string): Promise<void> {
    await load();
    if (error.value) throw new Error(`${fallback}${error.value}`);
  }

  async function installPackage(packageBase64: string): Promise<void> {
    await post('/api/plugins/install', { packageBase64 });
    await reloadAfterMutation('安装包已上传，但刷新插件列表失败：');
  }

  async function installOfficial(id: string): Promise<void> {
    await post('/api/plugins/install', { id });
    await reloadAfterMutation('安装请求已提交，但刷新插件列表失败：');
  }

  async function enable(id: string): Promise<void> {
    await post(`/api/plugins/${encodeURIComponent(id)}/enable`, {});
    await reloadAfterMutation('启用请求已提交，但刷新插件列表失败：');
  }

  async function disable(id: string): Promise<void> {
    await post(`/api/plugins/${encodeURIComponent(id)}/disable`, {});
    await reloadAfterMutation('停用请求已提交，但刷新插件列表失败：');
  }

  async function uninstall(id: string): Promise<void> {
    await del(`/api/plugins/${encodeURIComponent(id)}`);
    await reloadAfterMutation('卸载请求已提交，但刷新插件列表失败：');
  }

  function installedOf(id: string): InstalledPlugin | null {
    return items.value.find((item) => item.id === id) || null;
  }

  function availableOf(id: string): AvailablePlugin | null {
    return available.value.find((item) => item.id === id) || null;
  }

  function packageUrl(id: string): string {
    return `/api/plugins/package/${encodeURIComponent(id)}`;
  }

  // ---------- SillyTavern sandboxed compatibility extensions ----------
  function stPath(id: string, suffix = ''): string {
    return `/api/st-compat/extensions/${encodeURIComponent(id)}${suffix}`;
  }

  async function loadSt(): Promise<void> {
    const seq = ++stRequestSeq;
    stLoading.value = true;
    try {
      const res = await get<StCompatPayload>('/api/st-compat/extensions');
      if (seq !== stRequestSeq) return;
      stItems.value = (Array.isArray(res?.items) ? res.items : [])
        .filter((item) => item && typeof item === 'object' && item.id)
        .map(normalizeStRecord);
      const runtime = res?.runtime && typeof res.runtime === 'object' ? res.runtime : {};
      stRuntime.value = {
        ...stRuntime.value,
        ...runtime,
        mode: String(runtime.mode || 'sandboxed-compat'),
        apiLevel: typeof runtime.apiLevel === 'number' ? runtime.apiLevel : 1,
        note: String(runtime.note || ''),
      };
      stError.value = '';
    } catch (err) {
      if (seq !== stRequestSeq) return;
      stError.value = messageOf(err);
    } finally {
      if (seq === stRequestSeq) {
        stLoading.value = false;
        stLoaded.value = true;
      }
    }
  }

  async function reloadStAfterMutation(fallback: string): Promise<void> {
    await loadSt();
    if (stError.value) throw new Error(`${fallback}${stError.value}`);
  }

  async function installStLink(url: string, ref: string): Promise<StCompatRecord> {
    const res = await post<StCompatRecord>('/api/st-compat/install-link', { url, ref });
    const record = normalizeStRecord(res);
    await reloadStAfterMutation('扩展已提交安装，但刷新兼容扩展列表失败：');
    return record;
  }

  async function enableSt(id: string): Promise<void> {
    await post(stPath(id, '/enable'), {});
    await reloadStAfterMutation('启用请求已提交，但刷新兼容扩展列表失败：');
  }

  async function disableSt(id: string): Promise<void> {
    await post(stPath(id, '/disable'), {});
    await reloadStAfterMutation('停用请求已提交，但刷新兼容扩展列表失败：');
  }

  async function uninstallSt(id: string): Promise<void> {
    await del(stPath(id));
    await reloadStAfterMutation('卸载请求已提交，但刷新兼容扩展列表失败：');
  }

  async function getStSettings(id: string): Promise<StCompatSettingsResponse> {
    const res = await get<Partial<StCompatSettingsResponse>>(stPath(id, '/settings'));
    return {
      id: String(res?.id || id),
      settings: res?.settings && typeof res.settings === 'object' ? res.settings : {},
    };
  }

  async function saveStSettings(id: string, settings: Record<string, any>): Promise<StCompatSettingsResponse> {
    // services/api.ts has no `put` export; its generic `api` helper performs the PUT.
    const res = await api<Partial<StCompatSettingsResponse>>('PUT', stPath(id, '/settings'), { settings });
    return {
      id: String(res?.id || id),
      settings: res?.settings && typeof res.settings === 'object' ? res.settings : settings,
    };
  }

  async function reportSt(id: string, level: 'info' | 'error', message: string): Promise<void> {
    await post(stPath(id, '/report'), { level, message });
  }

  const stagePlugin = computed<InstalledPlugin | null>(() => items.value.find((item) => item.id === 'stage') || null);
  const stageEnabled = computed(() => !!stagePlugin.value?.enabled);
  const stageFrontendUrl = computed(() => {
    const plugin = stagePlugin.value;
    if (!plugin?.enabled) return '';
    const raw = plugin.frontendUrl || '/plugin-assets/stage/index.html';
    return withVersion(raw, plugin.version || '0');
  });
  const stEnabled = computed<StCompatRecord[]>(() => stItems.value.filter((item) => item.enabled));

  return {
    items, available, loading, loaded, error,
    stagePlugin, stageEnabled, stageFrontendUrl,
    load, installPackage, installOfficial, enable, disable, uninstall,
    installedOf, availableOf, packageUrl,
    stItems, stLoading, stLoaded, stError, stRuntime, stEnabled,
    loadSt, installStLink, enableSt, disableSt, uninstallSt,
    getStSettings, saveStSettings, reportSt,
  };
});
