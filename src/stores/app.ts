import { defineStore } from 'pinia';
import { ref } from 'vue';
import type { Bootstrap, BootstrapLite, ViewId } from '../types';
import { ApiError, getWithTimeout, post, streamNdjson } from '../services/api';
import { useSettingsStore } from './settings';
import { useCatalogStore } from './catalog';
import { useSessionStore } from './session';
import { readCachedSessionList } from '../composables/useChatPersistence';

const DEFAULT_BOOTSTRAP_TIMEOUT_MS = 30000;
const STAGE_LABELS: Record<string, string> = {
  auth: '验证本地会话',
  settings: '读取已保存设置',
  providers_configs: '载入模型提供商与配置',
  characters_lite: '载入角色索引',
  presets: '载入预设摘要',
  sessions: '恢复会话列表',
  done: '工作台已就绪',
};
export interface LoadStageMark { percent: number | null; phase: string; at: number }

/** Tests may override the startup timeout through this global before navigating. */
function bootstrapTimeoutMs(): number {
  const override = typeof window !== 'undefined' ? Number((window as any).__ITAVERN_BOOTSTRAP_TIMEOUT_MS__) : 0;
  return Number.isFinite(override) && override > 0 ? Math.max(50, override) : DEFAULT_BOOTSTRAP_TIMEOUT_MS;
}
function remainingMs(deadline: number): number { return Math.max(0, Math.floor(deadline - Date.now())); }
function isFatalStartupError(err: unknown): boolean {
  return err instanceof ApiError && (err.status === 401 || err.status === 403 || err.code === 'aborted');
}
function isLiteBoot(boot: any): boolean {
  return !!boot && typeof boot === 'object' && (boot.lite === true || Array.isArray(boot.deferred) || boot.partial === true);
}
function isBootLike(value: any): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return !!value.settings && (Array.isArray(value.sessions) || Array.isArray(value.sessions_lite) || Array.isArray(value.sessionsLite));
}
function sessionsOf(boot: any): any[] {
  const raw = boot?.sessions ?? boot?.sessions_lite ?? boot?.sessionsLite ?? [];
  return Array.isArray(raw) ? raw : [];
}
function percentOf(value: unknown): number | null {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return null;
  const scaled = n > 0 && n < 1 ? n * 100 : n;
  return Math.max(0, Math.min(100, Math.round(scaled)));
}
function stageLabel(stage: string, event: any): string {
  const label = STAGE_LABELS[stage] || (stage ? `载入${stage}` : '准备工作台数据');
  const completed = Number(event?.completedStages);
  const total = Number(event?.totalStages);
  if (Number.isFinite(completed) && completed > 0 && Number.isFinite(total) && total > 0) return `${label} · ${Math.min(completed, total)}/${total}`;
  return label;
}
function nextFrame(callback: () => void) {
  let done = false;
  let raf = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const run = () => { if (done) return; done = true; if (raf && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf); if (timer) clearTimeout(timer); callback(); };
  if (typeof requestAnimationFrame === 'function') raf = requestAnimationFrame(run);
  // rAF is throttled in hidden tabs; never let startup depend on it firing.
  timer = setTimeout(run, 80);
}
function accumulateFragment(target: any, stage: string, data: any) {
  const d = data && typeof data === 'object' ? data : {};
  if (stage === 'auth') { if (d.version !== undefined) target.version = d.version; if (d.authRequired !== undefined) target.authRequired = d.authRequired; }
  else if (stage === 'settings') { if (d.settings) target.settings = d.settings; }
  else if (stage === 'providers_configs') { if (Array.isArray(d.providers)) target.providers = d.providers; if (Array.isArray(d.configs)) target.configs = d.configs; }
  else if (stage === 'characters_lite') { if (Array.isArray(d.characters)) target.characters = d.characters; }
  else if (stage === 'presets') { if (Array.isArray(d.presets)) target.presets = d.presets; }
  else if (stage === 'sessions') { if (Array.isArray(d.sessions)) target.sessions = d.sessions; }
  else Object.assign(target, d);
}
function liteFromFragments(fragments: any): BootstrapLite | null {
  if (!fragments.settings || !Array.isArray(fragments.sessions) || !Array.isArray(fragments.providers) || !Array.isArray(fragments.configs)) return null;
  return {
    lite: true,
    deferred: ['characterDetails', 'books', 'memory', 'importLog'],
    version: fragments.version,
    authRequired: fragments.authRequired,
    settings: fragments.settings,
    providers: fragments.providers,
    configs: fragments.configs,
    characters: Array.isArray(fragments.characters) ? fragments.characters : [],
    presets: Array.isArray(fragments.presets) ? fragments.presets : [],
    sessions: fragments.sessions,
  };
}

export const useAppStore = defineStore('app', () => {
  const view = ref<ViewId>('chat');
  const loaded = ref(false);
  const loading = ref(false);
  const loadProgress = ref(0);
  const loadIndeterminate = ref(true);
  const loadPhase = ref('准备载入工作台');
  const loadStages = ref<LoadStageMark[]>([]);
  const error = ref('');
  const version = ref('');
  const authRequired = ref(false);
  const commandOpen = ref(false);
  const settingsOpen = ref(false);
  const settingsTab = ref<'stage' | 'data'>('data');
  const configTab = ref<'models' | 'presets' | 'configs'>('configs');
  const configInvokeId = ref<string | null>(null);

  let loadToken = 0;
  let paintChain: Promise<void> = Promise.resolve();

  /** Real progress is painted on an animation frame, one stage at a time, monotonically. */
  function paintStage(token: number, percent: number | null, phase: string): Promise<void> {
    const step = () => new Promise<void>((resolve) => {
      nextFrame(() => {
        if (token !== loadToken) { resolve(); return; }
        if (percent !== null) {
          loadProgress.value = Math.max(loadProgress.value, Math.max(0, Math.min(100, Math.round(percent))));
          loadIndeterminate.value = false;
        }
        if (phase) loadPhase.value = phase;
        loadStages.value.push({ percent, phase, at: Date.now() });
        resolve();
      });
    });
    paintChain = paintChain.then(step);
    return paintChain;
  }
  async function waitForPaint() { await paintChain; }

  async function hydrateBoot(boot: Bootstrap | BootstrapLite | Record<string, any>, trackStartup = false) {
    const settings = useSettingsStore();
    const catalog = useCatalogStore();
    const session = useSessionStore();
    const src: any = boot && typeof boot === 'object' ? boot : {};
    if (trackStartup) { loadProgress.value = 46; loadPhase.value = '载入角色、模型配置与外观设置'; }
    version.value = typeof src.version === 'string' ? src.version : '';
    authRequired.value = !!src.authRequired;
    settings.hydrate(src.settings, Array.isArray(src.providers) ? src.providers : [], Array.isArray(src.configs) ? src.configs : []);
    catalog.hydrate(src);
    if (trackStartup) { loadProgress.value = 68; loadPhase.value = '恢复会话列表与最近对话'; await new Promise<void>((resolve) => nextFrame(resolve)); }
    await session.hydrate(sessionsOf(src));
    if (trackStartup) { loadProgress.value = 94; loadPhase.value = '完成界面准备'; }
  }

  async function readStartupProgress(token: number, deadline: number): Promise<any> {
    let snapshot: any = null;
    let streamFailure = '';
    const fragments: any = {};
    const timeout = remainingMs(deadline);
    if (timeout <= 0) throw new ApiError('连接本地服务超时，请检查后端是否正在启动', 0, null, 'timeout');
    try {
      await streamNdjson('/api/bootstrap/progress', (raw) => {
        if (token !== loadToken) return false;
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
        const event: any = raw;
        if (event.type === 'error' || event.status === 'error') {
          streamFailure = typeof event.error === 'string' && event.error ? event.error : '启动进度阶段失败';
          return false;
        }
        if (isBootLike(event)) { snapshot = event; return false; }
        if (event.type === 'stage' || typeof event.stage === 'string') {
          const stage = String(event.stage || '');
          if (event.data && typeof event.data === 'object') accumulateFragment(fragments, stage, event.data);
          if (stage === 'done' || event.type === 'done') {
            if (isBootLike(event.payload)) snapshot = event.payload;
            else {
              const built = liteFromFragments(fragments);
              if (built) snapshot = built;
            }
            return false;
          }
          // Each line is a measured completed server stage; before the first one the bar stays indeterminate.
          void paintStage(token, percentOf(event.percent), stageLabel(stage, event));
        }
      }, {
        timeoutMs: timeout,
        onOpen: () => { if (token === loadToken) void paintStage(token, null, '已连接本地服务，等待启动阶段'); },
      });
    } catch (err) {
      if (token !== loadToken) throw err;
      if (isFatalStartupError(err)) throw err;
      if (err instanceof ApiError && err.code !== 'timeout') {
        // A broken stream after every authoritative fragment arrived is still a usable lite snapshot.
        const recovered = liteFromFragments(fragments);
        if (recovered && Array.isArray(fragments.characters) && Array.isArray(fragments.presets)) {
          await waitForPaint();
          return recovered;
        }
      }
      throw err;
    }
    await waitForPaint();
    if (snapshot) return snapshot;
    if (streamFailure) throw new ApiError(streamFailure, 502, null, 'stream');
    const built = liteFromFragments(fragments);
    if (built) return built;
    throw new ApiError('启动进度流未返回完整数据', 502, null, 'malformed');
  }

  async function requestStartup(token: number, deadline: number): Promise<{ boot: any; mode: 'stream' | 'lite' | 'full' }> {
    let lastError: unknown = null;
    try {
      const boot = await readStartupProgress(token, deadline);
      return { boot, mode: isLiteBoot(boot) ? 'stream' : 'full' };
    } catch (err) {
      if (isFatalStartupError(err)) throw err;
      lastError = err;
    }
    // Old servers do not know the streaming route: use the lite snapshot if present, otherwise the legacy full bootstrap.
    if (remainingMs(deadline) > 0) {
      try {
        const boot = await getWithTimeout<any>('/api/bootstrap/lite', remainingMs(deadline));
        if (isBootLike(boot)) return { boot, mode: isLiteBoot(boot) ? 'lite' : 'full' };
        lastError = new ApiError('轻量启动接口返回了无法识别的数据', 502, null, 'malformed');
      } catch (err) {
        if (isFatalStartupError(err)) throw err;
        lastError = err;
      }
    }
    if (remainingMs(deadline) > 0) {
      try {
        const boot = await getWithTimeout<any>('/api/bootstrap', remainingMs(deadline));
        if (isBootLike(boot)) return { boot, mode: 'full' };
        lastError = new ApiError('启动接口返回了无法识别的数据', 502, null, 'malformed');
      } catch (err) {
        if (isFatalStartupError(err)) throw err;
        lastError = err;
      }
    }
    throw lastError instanceof Error ? lastError : new ApiError('无法连接后端，请稍后重试', 0, null, 'network');
  }

  async function applyStartupBoot(boot: any, mode: 'stream' | 'lite' | 'full', token: number) {
    const settings = useSettingsStore();
    const catalog = useCatalogStore();
    const session = useSessionStore();
    const settingsRoot = boot?.settings && typeof boot.settings === 'object' ? boot.settings : undefined;
    const providers = Array.isArray(boot?.providers) ? boot.providers : [];
    const configs = Array.isArray(boot?.configs) ? boot.configs : [];
    const sessions = sessionsOf(boot);
    version.value = typeof boot?.version === 'string' ? boot.version : '';
    authRequired.value = !!boot?.authRequired;
    if (mode === 'stream') {
      // Server-measured stages were already painted and flushed while reading the stream.
      settings.hydrate(settingsRoot, providers, configs);
      catalog.hydrateLite(boot);
      await session.hydrate(sessions, { backgroundMessages: true });
    } else if (mode === 'lite') {
      // No server events (lite JSON fallback): show each real client-side phase.
      await paintStage(token, 30, '应用设置与模型配置');
      settings.hydrate(settingsRoot, providers, configs);
      await paintStage(token, 58, '载入角色索引与预设摘要');
      catalog.hydrateLite(boot);
      await paintStage(token, 82, '恢复会话列表');
      await session.hydrate(sessions, { backgroundMessages: true });
      await paintStage(token, 94, '准备对话界面');
    } else {
      await paintStage(token, 48, '应用设置与目录数据');
      settings.hydrate(settingsRoot, providers, configs);
      catalog.hydrate(boot);
      await paintStage(token, 84, '恢复会话列表');
      await session.hydrate(sessions, { backgroundMessages: true });
      await paintStage(token, 94, '准备对话界面');
    }
  }

  function scheduleAfterFirstPaint(token: number, lite: boolean) {
    let ran = false;
    const run = () => {
      if (ran) return;
      ran = true;
      if (token !== loadToken) return;
      const catalog = useCatalogStore();
      if (!catalog.hydrated) void catalog.ensureFull().catch(() => { /* surfaced via catalog.error */ });
      const session = useSessionStore();
      if (lite && session.activeId && session.activeSession?.appearance === undefined) {
        // Lite summaries omit appearance/custom backgrounds; enrich the active session once without blocking chat.
        void session.refreshSessionSummary(session.activeId).catch(() => {});
      }
    };
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(run, 0)));
      // Background tabs throttle rAF; still begin lazy catalogs without relying on a visible frame.
      setTimeout(run, 500);
    } else setTimeout(run, 0);
  }

  async function load() {
    if (loading.value) return;
    const token = ++loadToken;
    paintChain = Promise.resolve();
    loading.value = true; loaded.value = false; error.value = '';
    loadProgress.value = 0; loadIndeterminate.value = true; loadPhase.value = '连接本地服务'; loadStages.value = [];
    const deadline = Date.now() + bootstrapTimeoutMs();
    try {
      const { boot, mode } = await requestStartup(token, deadline);
      if (token !== loadToken) return;
      await applyStartupBoot(boot, mode, token);
      // Keep the overlay for one painted frame so the last measured stage is actually visible before it detaches.
      await new Promise<void>((resolve) => nextFrame(resolve));
      if (token !== loadToken) return;
      loaded.value = true; loading.value = false;
      loadIndeterminate.value = false; loadProgress.value = 100; loadPhase.value = '载入完成';
      loadStages.value.push({ percent: 100, phase: '载入完成', at: Date.now() });
      scheduleAfterFirstPaint(token, isLiteBoot(boot));
    } catch (err) {
      if (token !== loadToken) return;
      const message = err instanceof Error ? err.message : String(err);
      error.value = message;
      loadIndeterminate.value = false;
      const fatal = isFatalStartupError(err);
      let cached: Awaited<ReturnType<typeof readCachedSessionList>> = undefined;
      if (!fatal) {
        try { cached = await readCachedSessionList(); } catch { cached = undefined; }
      }
      if (cached && Array.isArray(cached.sessions) && cached.sessions.length) {
        const session = useSessionStore();
        try { await session.hydrate(cached.sessions, { backgroundMessages: true }); } catch { /* shell still opens read-only */ }
        if (token !== loadToken) return;
        loaded.value = true; loading.value = false;
        loadPhase.value = '网络不可用，已显示本地缓存';
      } else {
        loaded.value = false; loading.value = false;
        loadPhase.value = '启动失败，请重试';
      }
    } finally {
      if (token === loadToken) loading.value = false;
    }
  }

  async function refresh() {
    try {
      const boot = await getWithTimeout<Bootstrap>('/api/bootstrap', bootstrapTimeoutMs());
      await hydrateBoot(boot);
      error.value = '';
    } catch (err) {
      error.value = err instanceof Error ? err.message : String(err);
      throw err;
    }
  }
  async function resetAll() {
    const result = await post<{ bootstrap: Bootstrap }>('/api/state/reset', { confirm: true });
    await hydrateBoot(result.bootstrap);
    error.value = '';
  }
  function setView(id: ViewId) { view.value = id; }
  return { view, loaded, loading, loadProgress, loadIndeterminate, loadPhase, loadStages, error, version, authRequired, commandOpen, settingsOpen, settingsTab, configTab, configInvokeId, load, refresh, resetAll, setView };
});
