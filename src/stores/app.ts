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
  const error = ref('');
  const version = ref('');
  const authRequired = ref(false);
  const commandOpen = ref(false);
  const settingsOpen = ref(false);
  const settingsTab = ref<'stage' | 'data'>('data');
  const configTab = ref<'models' | 'presets' | 'configs'>('configs');
  const configInvokeId = ref<string | null>(null);

  async function hydrateBoot(boot: Bootstrap) {
    const settings = useSettingsStore();
    const catalog = useCatalogStore();
    const session = useSessionStore();
    version.value = boot.version || '';
    authRequired.value = !!boot.authRequired;
    catalog.hydrate(boot);
    settings.hydrate(boot.settings, boot.providers || [], boot.configs || []);
    await session.hydrate(boot.sessions || []);
  }
  async function load() {
    if (loading.value) return;
    loading.value = true; error.value = '';
    try {
      const boot = await get<Bootstrap>('/api/bootstrap');
      await hydrateBoot(boot);
    } catch (err) {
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
    } finally { loading.value = false; loaded.value = true; }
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
  return { view, loaded, loading, error, version, authRequired, commandOpen, settingsOpen, settingsTab, configTab, configInvokeId, load, refresh, resetAll, setView };
});
