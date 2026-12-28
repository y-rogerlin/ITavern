import { defineStore } from 'pinia';
import { ref } from 'vue';
import { post } from '../services/api';

export interface ReplyOptionsRoute { configId?: string | null; directProviderId?: string | null; presetId?: string | null }

/** Ephemeral suggestions for the latest settled assistant reply. Persisted cache lives in SQLite. */
export const useChatOptionsStore = defineStore('chatOptions', () => {
  const options = ref<string[]>([]);
  const loading = ref(false);
  const error = ref('');
  const anchor = ref('');
  let generation = 0;

  function clear() {
    generation += 1;
    anchor.value = '';
    options.value = [];
    loading.value = false;
    error.value = '';
  }

  async function load(sessionId: string, messageId: string, route: ReplyOptionsRoute, revision = '', force = false) {
    const key = [sessionId, messageId, route.configId || '', route.directProviderId || '', route.presetId || '', revision].join('|');
    if (!force && anchor.value === key) return;
    const mine = ++generation;
    anchor.value = key;
    options.value = [];
    loading.value = true;
    error.value = '';
    try {
      const payload: Record<string, unknown> = { sessionId, messageId, force: !!force };
      if (route.configId) payload.configId = route.configId;
      else { payload.directProviderId = route.directProviderId; payload.presetId = route.presetId || null; }
      const out = await post<{ options: string[] }>('/api/chat/options', payload);
      if (mine !== generation) return;
      options.value = Array.isArray(out.options) ? out.options.filter((x) => typeof x === 'string' && x.trim()) : [];
    } catch (err) {
      if (mine !== generation) return;
      options.value = [];
      const message = err instanceof Error ? err.message : String(err);
      error.value = message || '无法生成回复选项';
    } finally {
      if (mine === generation) loading.value = false;
    }
  }

  return { options, loading, error, anchor, clear, load };
});
