import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import type { ContextData, Message, Session } from '../types';
import { ApiError, post, streamChat } from '../services/api';
import { useSessionStore } from './session';
import { useSettingsStore } from './settings';
import { useCatalogStore } from './catalog';
import { useToastStore } from './toast';

function localMessageId() {
  const rnd = (globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(16).slice(2)}`).replace(/-/g, '').slice(0, 18);
  return 'm-' + rnd;
}

export const useChatStore = defineStore('chat', () => {
  const composer = ref('');
  const streamingId = ref<string | null>(null);
  const streamAbort = ref<AbortController | null>(null);
  const error = ref('');
  const authorNoteOn = ref(false);
  const authorNote = ref('');
  const contextData = ref<ContextData | null>(null);
  const contextLoading = ref(false);
  const inspectorOpen = ref(true);
  const fullscreen = ref(false);
  const mobileConvsOpen = ref(false);
  const isStreaming = computed(() => !!streamingId.value);
  const lastAssistant = computed(() => {
    const session = useSessionStore();
    for (let i = session.messages.length - 1; i >= 0; i--) if (session.messages[i].role === 'assistant') return session.messages[i];
    return null;
  });
  // Most recent assistant reply that actually reported usage; stopped/aborted replies without usage do not hide it.
  const lastUsage = computed(() => {
    const session = useSessionStore();
    for (let i = session.messages.length - 1; i >= 0; i--) {
      const m = session.messages[i];
      if (m.role === 'assistant' && m.usage) return m.usage;
    }
    return null;
  });

  async function refreshContext(excludeMessageId?: string | null, continueGeneration = false) {
    const session = useSessionStore();
    const sid = session.activeId;
    if (!sid) { contextData.value = null; return null; }
    contextLoading.value = true;
    try {
      const ctx = await post<ContextData>(`/api/sessions/${encodeURIComponent(sid)}/context`, { authorNote: authorNoteOn.value ? authorNote.value : '', excludeMessageId: excludeMessageId || null, continueGeneration: !!continueGeneration });
      if (session.activeId === sid) contextData.value = ctx;
      return ctx;
    } finally { contextLoading.value = false; }
  }

  function connectionPayload() {
    const settings = useSettingsStore();
    // Classic chat only needs a saved, valid chat configuration. Effective params/headers are resolved server-side.
    return settings.chatConfigs.some((c) => c.valid) || settings.activeConfigValid;
  }
  function fail(message: string) {
    error.value = message;
    useToastStore().notify(message, { kind: 'error' });
  }
  function setBusy(id: string | null) { streamingId.value = id; }

  async function persistFinished(target: Message, mode: 'send' | 'regenerate' | 'continue', stopped: boolean) {
    const session = useSessionStore();
    const sid = session.activeId;
    if (!sid) return;
    const live = session.messages.find((m) => m.id === target.id);
    if (!live) return;
    live.streaming = false; live.stopped = stopped;
    const active = Math.max(0, Math.min(live.activeSwipe, live.candidates.length - 1));
    const text = String(live.candidates[active] || '');
    if (mode === 'send') {
      if (!text.trim()) {
        session.messages = session.messages.filter((m) => m.id !== live.id);
        const summary = await session.refreshSessionSummary(sid).catch(() => null);
        if (summary) { session.total = summary.messageCount; session.cacheCurrent(); }
        return;
      }
      const saved = await session.addMessage(sid, { id: live.id, sequence: live.sequence, role: live.role, candidates: [...live.candidates], activeSwipe: active, included: live.included, usage: live.usage || null, stopped, createdAt: live.createdAt });
      session.replaceMessage(saved);
    } else {
      await session.patchMessage(sid, live.id, { candidates: [...live.candidates], activeSwipe: active, usage: live.usage || null, stopped });
    }
    const summary = await session.refreshSessionSummary(sid).catch(() => null);
    if (summary) { session.total = summary.messageCount; session.cacheCurrent(); }
    refreshContext().catch(() => {});
  }

  async function runStream(target: Message, ctx: ContextData, mode: 'send' | 'regenerate' | 'continue') {
    const session = useSessionStore();
    const settings = useSettingsStore();
    if (!connectionPayload() || !ctx.configId) { target.streaming = false; setBusy(null); throw new ApiError('请先在「配置 → 配置」中保存并激活一个有效的对话配置（模型 + 预设）'); }
    const ctrl = new AbortController();
    streamAbort.value = ctrl;
    setBusy(target.id);
    target.streaming = true; target.stopped = false; error.value = '';
    let stopped = false;
    try {
      // Send only the config reference at request time: model advanced defaults + preset overrides resolve live on the backend.
      await streamChat({ configId: ctx.configId, messages: ctx.messages }, {
        onDelta: (delta) => session.appendDelta(target.id, delta),
        onUsage: (usage) => { const live = session.messages.find((m) => m.id === target.id); if (live) live.usage = usage; },
        onReasoning: () => { /* reasoning can be surfaced later; display stays token-isolated */ },
      }, ctrl.signal);
    } catch (err: any) {
      if (err?.name === 'AbortError' || ctrl.signal.aborted) stopped = true;
      else {
        const msg = err instanceof Error ? err.message : String(err);
        error.value = msg;
        stopped = true;
        useToastStore().notify(msg, { kind: 'error' });
        if (mode === 'regenerate') {
          const live = session.messages.find((m) => m.id === target.id);
          if (live && !(live.candidates[live.activeSwipe] || '').trim() && live.candidates.length > 1) {
            live.candidates.pop(); live.activeSwipe = Math.max(0, live.candidates.length - 1);
          }
        }
      }
    } finally {
      streamAbort.value = null;
      setBusy(null);
      try {
        const live = session.messages.find((m) => m.id === target.id);
        if (live) await persistFinished(live, mode, stopped);
      } catch (e: any) {
        const msg = e instanceof Error ? e.message : String(e);
        error.value = '保存回复失败：' + msg;
        useToastStore().notify(error.value, { kind: 'error' });
      }
    }
  }

  async function sendMessage() {
    const session = useSessionStore();
    if (streamingId.value) return;
    const text = composer.value.trim();
    if (!text) return;
    const sid = session.activeId;
    if (!sid) { fail('请先新建一个会话'); return; }
    if (!connectionPayload()) { fail('尚未保存对话配置。请到「配置 → 配置」保存一个模型+预设组合并设为当前。'); return; }
    error.value = '';
    let userMsg: Message | null = null;
    try {
      userMsg = await session.addMessage(sid, { role: 'user', candidates: [text], activeSwipe: 0, included: true });
      session.replaceMessage(userMsg);
      session.messages.sort((a, b) => a.sequence - b.sequence);
      composer.value = '';
      session.upsertSession({ ...(session.activeSession as Session), preview: text.slice(0, 48), messageCount: (session.activeSession?.messageCount || 0) + 1 });
      const ctx = await refreshContext();
      if (!ctx) throw new ApiError('无法生成上下文');
      const assistant: Message = { id: localMessageId(), sequence: userMsg.sequence + 1, role: 'assistant', candidates: [''], activeSwipe: 0, included: true, usage: null, streaming: true, createdAt: new Date().toISOString() };
      session.messages.push(assistant);
      await runStream(assistant, ctx, 'send');
    } catch (err: any) {
      const msg = err instanceof Error ? err.message : String(err);
      error.value = msg;
      useToastStore().notify(msg, { kind: 'error' });
      if (!userMsg) composer.value = text;
    }
  }

  async function regenerateMessage(id: string) {
    const session = useSessionStore();
    if (streamingId.value) return;
    const target = session.messages.find((m) => m.id === id);
    if (!target || target.role !== 'assistant') return;
    if (!connectionPayload()) { fail('尚未保存有效的对话配置'); return; }
    error.value = '';
    const oldLen = target.candidates.length;
    target.candidates.push('');
    target.activeSwipe = target.candidates.length - 1;
    try {
      const ctx = await refreshContext(id);
      if (!ctx) throw new Error('无法生成上下文');
      await runStream(target, ctx, 'regenerate');
    } catch (err: any) {
      target.candidates.splice(oldLen); target.activeSwipe = Math.max(0, oldLen - 1);
      fail(err instanceof Error ? err.message : String(err));
    }
  }

  async function continueMessage(id: string) {
    const session = useSessionStore();
    if (streamingId.value) return;
    const target = session.messages.find((m) => m.id === id);
    if (!target || target.role !== 'assistant') return;
    if (!connectionPayload()) { fail('尚未保存有效的对话配置'); return; }
    error.value = '';
    try {
      const ctx = await refreshContext(null, true);
      if (!ctx) throw new Error('无法生成上下文');
      await runStream(target, ctx, 'continue');
    } catch (err: any) { fail(err instanceof Error ? err.message : String(err)); }
  }
  function stopGeneration() { streamAbort.value?.abort(); }

  async function swipeMessage(id: string, dir: number) {
    const session = useSessionStore();
    if (streamingId.value) return;
    const m = session.messages.find((x) => x.id === id);
    if (!m || m.candidates.length <= 1) return;
    const active = ((m.activeSwipe + dir + m.candidates.length) % m.candidates.length);
    if (!session.activeId) return;
    await session.patchMessage(session.activeId, id, { candidates: [...m.candidates], activeSwipe: active });
    refreshContext().catch(() => {});
  }
  async function editMessage(id: string, text: string) {
    const session = useSessionStore();
    const m = session.messages.find((x) => x.id === id);
    if (!m || !session.activeId || !text.trim()) return;
    m.candidates[m.activeSwipe] = text;
    await session.patchMessage(session.activeId, id, { candidates: [...m.candidates], activeSwipe: m.activeSwipe });
    refreshContext().catch(() => {});
  }
  async function toggleInclude(id: string) {
    const session = useSessionStore();
    const m = session.messages.find((x) => x.id === id);
    if (!m || !session.activeId) return;
    await session.patchMessage(session.activeId, id, { included: !m.included });
    refreshContext().catch(() => {});
  }
  async function deleteMessage(id: string) {
    const session = useSessionStore();
    if (!session.activeId || streamingId.value === id) return;
    const sid = session.activeId;
    const removed = await session.deleteMessageApi(sid, id);
    session.messages = session.messages.filter((m) => m.id !== id);
    session.total = Math.max(0, session.total - 1);
    const summary = await session.refreshSessionSummary(sid).catch(() => null);
    if (summary) { session.total = summary.messageCount; }
    session.cacheCurrent();
    useToastStore().notify('已删除消息', { actionLabel: '撤销', action: async () => {
      const restored = await session.restoreMessageApi(sid, removed);
      await session.loadLatest();
      session.replaceMessage(restored);
      session.total = Math.max(session.total, session.messages.length);
      const restoredSummary = await session.refreshSessionSummary(sid).catch(() => null);
      if (restoredSummary) session.total = restoredSummary.messageCount;
      session.cacheCurrent();
      await refreshContext().catch(() => {});
    } });
    refreshContext().catch(() => {});
  }
  async function branchMessage(id: string) {
    const session = useSessionStore();
    if (streamingId.value || !session.activeId) return;
    const m = session.messages.find((x) => x.id === id);
    if (!m) return;
    const created = await post<Session>(`/api/sessions/${encodeURIComponent(session.activeId)}/branch`, { upToSequence: m.sequence });
    await session.refreshSessions();
    await session.selectSession(created.id);
    contextData.value = null;
    useToastStore().notify(`已从第 ${m.sequence} 条消息另开分支`);
  }
  async function switchConversation(id: string) {
    const session = useSessionStore();
    if (session.activeId === id) return;
    if (streamingId.value) stopGeneration();
    error.value = '';
    await session.selectSession(id);
    await refreshContext().catch(() => {});
  }
  async function addGreeting(sid: string, charId: string) {
    const session = useSessionStore();
    const catalog = useCatalogStore();
    const greeting = String(catalog.characters.find((c) => c.id === charId)?.firstMes || '').trim();
    if (!greeting) return;
    try {
      const saved = await session.addMessage(sid, { role: 'assistant', candidates: [greeting], activeSwipe: 0, included: true });
      if (session.activeId === sid) {
        session.replaceMessage(saved);
        session.total = Math.max(session.total, session.messages.length);
        const summary = await session.refreshSessionSummary(sid).catch(() => null);
        if (summary) session.total = summary.messageCount;
        session.cacheCurrent();
      }
    } catch (err) {
      useToastStore().notify('写入开场白失败：' + (err instanceof Error ? err.message : String(err)), { kind: 'error' });
    }
  }
  async function createConversation(charId?: string) {
    const session = useSessionStore();
    const catalog = useCatalogStore();
    const cid = charId || session.activeSession?.charId || catalog.selectedCharacterId || catalog.characters[0]?.id;
    if (!cid) { useToastStore().notify('请先新建角色或导入角色卡', { kind: 'error' }); return null; }
    if (streamingId.value) stopGeneration();
    const settings = useSettingsStore();
    const configId = settings.activeChatConfig?.id || null;
    const created = await session.createSession({ charId: cid, title: '新会话', configId });
    await session.selectSession(created.id);
    contextData.value = null;
    await addGreeting(created.id, cid);
    return created;
  }
  /** Legacy startChatForCharacter: reuse the most recent conversation with this character, else open a new one with its greeting. */
  async function startChatForCharacter(charId: string) {
    const session = useSessionStore();
    const catalog = useCatalogStore();
    if (!catalog.characters.some((c) => c.id === charId)) { useToastStore().notify('角色不存在', { kind: 'error' }); return null; }
    const existing = session.sessions.find((s) => s.charId === charId) || null;
    if (existing) { await switchConversation(existing.id); return existing; }
    return await createConversation(charId);
  }
  async function deleteConversation(id: string) {
    const session = useSessionStore();
    if (streamingId.value) stopGeneration();
    const removed = await session.deleteSession(id);
    contextData.value = null;
    const toast = useToastStore();
    toast.notify(`已删除会话「${removed.title}」`, { actionLabel: '撤销', action: async () => {
      try {
        const restored = await session.restoreSession(removed as unknown as Record<string, unknown>);
        await session.selectSession(restored.id);
        contextData.value = null;
        await refreshContext().catch(() => {});
        toast.notify(`已恢复会话「${restored.title}」`);
      } catch (err) { toast.notify('恢复会话失败：' + (err instanceof Error ? err.message : String(err)), { kind: 'error' }); }
    } });
    return removed;
  }
  async function updateSessionAppearance(updater: (a: any) => any) {
    const session = useSessionStore();
    const s = session.activeSession;
    if (!s) return;
    const next = updater({ ...(s.appearance || {}) });
    await session.updateSession(s.id, { appearance: next });
  }
  return { composer, streamingId, error, authorNoteOn, authorNote, contextData, contextLoading, inspectorOpen, fullscreen, mobileConvsOpen, isStreaming, lastAssistant, lastUsage, refreshContext, setBusy, sendMessage, regenerateMessage, continueMessage, stopGeneration, swipeMessage, editMessage, toggleInclude, deleteMessage, branchMessage, switchConversation, createConversation, startChatForCharacter, deleteConversation, updateSessionAppearance };
});
