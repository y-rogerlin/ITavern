import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import type { Message, Session } from '../types';
import { get, post, patch, del } from '../services/api';
import { cacheMessages, cacheSessionList, readCachedMessages } from '../composables/useChatPersistence';

/** Lite session summaries omit appearance and may cap text; fill every field the chat UI reads. */
function normalizeSession(raw: any): Session {
  const src = raw && typeof raw === 'object' ? raw : {};
  const count = Number(src.messageCount ?? src.message_count);
  return {
    ...src,
    id: typeof src.id === 'string' || typeof src.id === 'number' ? String(src.id) : '',
    charId: src.charId ?? src.char_id ?? null,
    title: typeof src.title === 'string' && src.title ? src.title : '未命名会话',
    preview: typeof src.preview === 'string' ? src.preview : '',
    pinned: src.pinned === true || src.pinned === 1,
    presetId: src.presetId ?? null,
    configId: src.configId ?? null,
    directProviderId: src.directProviderId ?? null,
    memorySourceId: src.memorySourceId ?? null,
    messageCount: Number.isFinite(count) ? count : 0,
    ...(src.appearance && typeof src.appearance === 'object' ? { appearance: src.appearance } : { appearance: src.appearance ?? undefined }),
    createdAt: typeof src.createdAt === 'string' ? src.createdAt : '',
    updatedAt: typeof src.updatedAt === 'string' ? src.updatedAt : '',
  };
}

export const useSessionStore = defineStore('session', () => {
  const sessions = ref<Session[]>([]);
  const activeId = ref<string | null>(null);
  const messages = ref<Message[]>([]);
  // Which session the visible messages array currently belongs to; activeId alone changes before loadLatest finishes.
  const messagesSessionId = ref<string | null>(null);
  const hasMore = ref(false);
  const total = ref(0);
  const loading = ref(false);
  const loadingOlder = ref(false);
  const activeSession = computed(() => sessions.value.find((s) => s.id === activeId.value) || null);

  function upsertSession(s: Session) {
    const normalized = normalizeSession(s);
    const i = sessions.value.findIndex((x) => x.id === normalized.id);
    if (i >= 0) sessions.value[i] = normalized; else sessions.value.unshift(normalized);
    cacheSessionList(sessions.value).catch(() => {});
  }
  function sortSessions() {
    sessions.value = [...sessions.value].sort((a, b) => Number(b.pinned) - Number(a.pinned) || String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  }
  /**
   * Installs the session list and starts lazy message loading for the newly selected session.
   * With backgroundMessages the shell renders immediately (MessageList shows its loading placeholder).
   */
  async function hydrate(list: Session[], options: { backgroundMessages?: boolean } = {}) {
    sessions.value = (Array.isArray(list) ? list : []).map(normalizeSession).filter((s) => s.id);
    sortSessions();
    cacheSessionList(sessions.value).catch(() => {});
    if (!activeId.value || !sessions.value.some((s) => s.id === activeId.value)) {
      activeId.value = sessions.value[0]?.id || null;
      if (activeId.value) {
        const pending = loadLatest().catch(() => { /* background message failure must not take down the shell */ });
        if (!options.backgroundMessages) await pending;
      }
      else { messages.value = []; messagesSessionId.value = null; hasMore.value = false; total.value = 0; }
    }
  }
  async function refreshSessions() {
    sessions.value = ((await get<{ items: Session[] }>('/api/sessions')).items || []).map(normalizeSession).filter((s) => s.id);
    sortSessions();
    cacheSessionList(sessions.value).catch(() => {});
  }
  async function refreshSessionSummary(sid: string) {
    const s = normalizeSession(await get<Session>(`/api/sessions/${encodeURIComponent(sid)}`));
    upsertSession(s);
    sortSessions();
    return s;
  }
  async function selectSession(id: string) {
    activeId.value = id;
    await loadLatest();
  }
  async function loadLatest() {
    const sid = activeId.value;
    if (!sid) { messages.value = []; messagesSessionId.value = null; hasMore.value = false; total.value = 0; return; }
    loading.value = true;
    const cached = await readCachedMessages(sid);
    if (cached && activeId.value === sid) {
      messages.value = cached.messages;
      messagesSessionId.value = sid;
      hasMore.value = cached.hasMore;
      total.value = cached.total;
    }
    try {
      const res = await get<{ messages: Message[]; hasMore: boolean; total: number }>(`/api/sessions/${encodeURIComponent(sid)}/messages?limit=120`);
      if (activeId.value !== sid) return;
      messages.value = res.messages;
      messagesSessionId.value = sid;
      hasMore.value = res.hasMore;
      total.value = res.total;
      cacheMessages(sid, messages.value, hasMore.value, total.value).catch(() => {});
    } catch (err) {
      if (!cached) throw err;
    } finally {
      if (activeId.value === sid) loading.value = false;
    }
  }
  async function loadOlder() {
    const sid = activeId.value;
    if (!sid || loadingOlder.value || !hasMore.value || !messages.value.length) return 0;
    loadingOlder.value = true;
    try {
      const before = messages.value[0].sequence;
      const res = await get<{ messages: Message[]; hasMore: boolean; total: number }>(`/api/sessions/${encodeURIComponent(sid)}/messages?before=${before}&limit=120`);
      if (activeId.value !== sid) return 0;
      const existing = new Set(messages.value.map((m) => m.id));
      const older = res.messages.filter((m) => !existing.has(m.id));
      messages.value = [...older, ...messages.value];
      hasMore.value = res.hasMore;
      total.value = res.total;
      cacheMessages(sid, messages.value, hasMore.value, total.value).catch(() => {});
      return older.length;
    } finally { loadingOlder.value = false; }
  }
  function cacheCurrent() {
    if (activeId.value && messagesSessionId.value === activeId.value) cacheMessages(activeId.value, messages.value, hasMore.value, total.value).catch(() => {});
  }
  function appendDelta(id: string, delta: string) {
    const m = messages.value.find((x) => x.id === id);
    if (!m) return;
    const i = Math.min(Math.max(m.activeSwipe, 0), m.candidates.length - 1);
    m.candidates[i] = (m.candidates[i] || '') + delta;
  }
  function replaceMessage(updated: Message) {
    const i = messages.value.findIndex((m) => m.id === updated.id);
    if (i >= 0) messages.value[i] = updated; else messages.value.push(updated);
    messages.value.sort((a, b) => a.sequence - b.sequence);
  }
  async function addMessage(sid: string, data: Partial<Message>) { return await post<Message>(`/api/sessions/${encodeURIComponent(sid)}/messages`, data); }
  async function patchMessage(sid: string, id: string, data: Partial<Message>) { const m = await patch<Message>(`/api/sessions/${encodeURIComponent(sid)}/messages/${encodeURIComponent(id)}`, data); if (activeId.value === sid && messagesSessionId.value === sid) replaceMessage(m); return m; }
  async function deleteMessageApi(sid: string, id: string) { return (await del<{ removed: Message }>(`/api/sessions/${encodeURIComponent(sid)}/messages/${encodeURIComponent(id)}`)).removed; }
  async function restoreMessageApi(sid: string, data: Message) { return await post<Message>(`/api/sessions/${encodeURIComponent(sid)}/messages/restore`, data); }
  async function createSession(data: { charId?: string | null; title?: string; presetId?: string | null; configId?: string | null; directProviderId?: string | null }) {
    const s = normalizeSession(await post<Session>('/api/sessions', data));
    sessions.value.unshift(s);
    sortSessions();
    return s;
  }
  async function updateSession(id: string, data: Record<string, unknown>) {
    const s = normalizeSession(await patch<Session>(`/api/sessions/${encodeURIComponent(id)}`, data));
    upsertSession(s);
    sortSessions();
    return s;
  }
  async function deleteSession(id: string) {
    const removed = (await del<{ removed: Session }>(`/api/sessions/${encodeURIComponent(id)}`)).removed;
    sessions.value = sessions.value.filter((s) => s.id !== id);
    if (activeId.value === id) {
      activeId.value = sessions.value[0]?.id || null;
      if (activeId.value) await loadLatest();
      else { messages.value = []; messagesSessionId.value = null; hasMore.value = false; total.value = 0; }
    }
    cacheSessionList(sessions.value).catch(() => {});
    return removed;
  }
  async function restoreSession(snapshot: Record<string, unknown>) {
    const restored = await post<Session>('/api/sessions/restore', snapshot);
    await refreshSessions();
    return restored;
  }
  return { sessions, activeId, messages, messagesSessionId, hasMore, total, loading, loadingOlder, activeSession, hydrate, sortSessions, refreshSessions, refreshSessionSummary, selectSession, loadLatest, loadOlder, cacheCurrent, appendDelta, replaceMessage, addMessage, patchMessage, deleteMessageApi, restoreMessageApi, createSession, updateSession, deleteSession, restoreSession, upsertSession };
});
