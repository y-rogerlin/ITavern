import { defineStore } from 'pinia';
import { ref } from 'vue';
import type { Bootstrap, ViewId } from '../types';
import { get, post } from '../services/api';
import { useSettingsStore } from './settings';
import { useCatalogStore } from './catalog';
import { useSessionStore } from './session';
import { readCachedSessionList, cacheSessionList } from '../composables/useChatPersistence';

export const useAppStore = defineStore('app', () => {
  const view = ref<ViewId>('chat');
  const loaded = ref(false);
  const loading = ref(false);
  const loadProgress = ref(0);
  const loadPhase = ref('准备载入工作台');
  const error = ref('');
  const version = ref('');
  const authRequired = ref(false);
  const commandOpen = ref(false);
  const settingsOpen = ref(false);
  const settingsTab = ref<'stage' | 'data'>('data');
  const configTab = ref<'models' | 'presets' | 'configs'>('configs');
  const configInvokeId = ref<string | null>(null);

  async function hydrateBoot(boot: Bootstrap, trackStartup = false) {
    const settings = useSettingsStore();
    const catalog = useCatalogStore();
    const session = useSessionStore();
    if (trackStartup) { loadProgress.value = 46; loadPhase.value = '载入角色、模型配置与外观设置'; }
    version.value = boot.version || '';
    authRequired.value = !!boot.authRequired;
    catalog.hydrate(boot);
    settings.hydrate(boot.settings, boot.providers || [], boot.configs || []);
    if (trackStartup) { loadProgress.value = 68; loadPhase.value = '恢复会话列表与最近对话'; await new Promise<void>((resolve) => requestAnimationFrame(() => resolve())); }
    await session.hydrate(boot.sessions || []);
    if (trackStartup) { loadProgress.value = 94; loadPhase.value = '完成界面准备'; }
  }
  async function load() {
    if (loading.value) return;
    loading.value = true; error.value = ''; loadProgress.value = 8; loadPhase.value = '连接本地服务';
    try {
      const pendingBoot = get<Bootstrap>('/api/bootstrap');
      loadProgress.value = 18; loadPhase.value = '读取数据库与已保存设置';
      const boot = await pendingBoot;
      loadProgress.value = 38; loadPhase.value = '解析回复数据';
      await hydrateBoot(boot, true);
      loadProgress.value = 100; loadPhase.value = '载入完成';
    } catch (err) {
      loadPhase.value = '网络不可用，尝试本地缓存';
      error.value = err instanceof Error ? err.message : String(err);
      const cached = await readCachedSessionList();
      if (cached) {
        const session = useSessionStore();
        session.sessions = cached.sessions || [];
        session.sortSessions();
        if (!session.activeId && session.sessions[0]) {
          session.activeId = session.sessions[0].id;
          await session.loadLatest().catch(() => {});
        }
      }
    } finally { loadProgress.value = 100; loading.value = false; loaded.value = true; }
  }
  async function refresh() {
    try {
      const boot = await get<Bootstrap>('/api/bootstrap');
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
  }
  function setView(id: ViewId) { view.value = id; }
  return { view, loaded, loading, loadProgress, loadPhase, error, version, authRequired, commandOpen, settingsOpen, settingsTab, configTab, configInvokeId, load, refresh, resetAll, setView };
});
