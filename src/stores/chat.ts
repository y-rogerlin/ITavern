import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import type { ContextData, Message, Session } from '../types';
import { ApiError, post, streamChat } from '../services/api';
import { cacheMessagesIfNotNewer } from '../composables/useChatPersistence';
import { useChatMediaStore } from './chatMedia';
import { useSessionStore } from './session';
import { useSettingsStore } from './settings';
import { useCatalogStore } from './catalog';
import { useToastStore } from './toast';

function localMessageId() {
  const rnd = (globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(16).slice(2)}`).replace(/-/g, '').slice(0, 18);
  return 'm-' + rnd;
}

function appendCandidateDelta(target: Message, delta: string) {
  const i = Math.min(Math.max(target.activeSwipe, 0), target.candidates.length - 1);
  target.candidates[i] = (target.candidates[i] || '') + delta;
}

interface GenerationOrigin {
  sid: string;
  messages: Message[];
  hasMore: boolean;
  total: number;
  startedAt: number;
}

export const useChatStore = defineStore('chat', () => {
  const composer = ref('');
  const streamingId = ref<string | null>(null);
  const turnStarting = ref(false);
  const streamAbort = ref<AbortController | null>(null);
  let turnToken = 0;
  let streamOwner = 0;
  const error = ref('');
  const authorNoteOn = ref(false);
  const authorNote = ref('');
  const contextData = ref<ContextData | null>(null);
  const contextLoading = ref(false);
  const inspectorOpen = ref(true);
  const fullscreen = ref(false);
  const backstageOpen = ref(false);
  const backstageTab = ref<'overview' | 'calls' | 'media' | 'automation'>('overview');
  const mobileConvsOpen = ref(false);
  const isStreaming = computed(() => !!streamingId.value);
  const isBusy = computed(() => isStreaming.value || turnStarting.value);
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

  function connectionPayload(ctx: ContextData | null) {
    // The backend resolves either a saved config, a direct chat model (+ optional preset), or legacy global fallback.
    return !!ctx?.resolvedConfig && !!(ctx.configId || ctx.directProviderId);
  }
  function fail(message: string) {
    error.value = message;
    useToastStore().notify(message, { kind: 'error' });
  }
  function setBusy(id: string | null) { streamingId.value = id; }
  function beginTurn() { turnStarting.value = true; return ++turnToken; }
  function endTurn(token: number) { if (token === turnToken) turnStarting.value = false; }
  /** Leaving a conversation releases its preflight/stream ownership immediately so the new view is never blocked or cleared by the old turn. */
  function cancelTurn() {
    streamAbort.value?.abort();
    turnToken += 1;
    streamOwner += 1;
    turnStarting.value = false;
    streamingId.value = null;
    streamAbort.value = null;
  }

  async function persistFinished(origin: GenerationOrigin, target: Message, mode: 'send' | 'regenerate' | 'continue', stopped: boolean) {
    const session = useSessionStore();
    const sid = origin.sid;
    const ownsVisible = () => session.activeId === sid && session.messagesSessionId === sid;
    target.streaming = false; target.stopped = stopped;
    const active = Math.max(0, Math.min(target.activeSwipe, target.candidates.length - 1));
    const text = String(target.candidates[active] || '');
    let saved: Message;
    if (mode === 'send') {
      if (!text.trim()) {
        if (ownsVisible()) session.messages = session.messages.filter((m) => m.id !== target.id);
        const summary = await session.refreshSessionSummary(sid).catch(() => null);
        if (summary && ownsVisible()) { session.total = summary.messageCount; session.cacheCurrent(); }
        return;
      }
      saved = await session.addMessage(sid, { id: target.id, sequence: target.sequence, role: target.role, candidates: [...target.candidates], activeSwipe: active, included: target.included, usage: target.usage || null, stopped, createdAt: target.createdAt });
    } else {
      saved = await session.patchMessage(sid, target.id, { candidates: [...target.candidates], activeSwipe: active, usage: target.usage || null, stopped });
    }
    if (ownsVisible()) session.replaceMessage(saved);
    const summary = await session.refreshSessionSummary(sid).catch(() => null);
    if (ownsVisible()) {
      if (summary) { session.total = summary.messageCount; session.cacheCurrent(); }
      refreshContext().catch(() => {});
      // A pending inline image submitted against this turn id can now bind to the persisted message.
      const media = useChatMediaStore();
      if (media.jobs.length || media.blocks.length) media.refresh(sid, true).catch(() => {});
      return;
    }
    // Origin is in the background: refresh only its own cache key, never the visible session or a newer snapshot.
    const snapshot = origin.messages.map((m) => (m.id === saved.id ? saved : m));
    if (!snapshot.some((m) => m.id === saved.id)) snapshot.push(saved);
    snapshot.sort((a, b) => a.sequence - b.sequence);
    const total = summary?.messageCount ?? Math.max(origin.total, snapshot.length);
    await cacheMessagesIfNotNewer(sid, snapshot, origin.hasMore, total, origin.startedAt);
  }

  async function maybeAutoMedia(sid: string, target: Message) {
    const media = useChatMediaStore();
    const auto = media.automation;
    if (!auto.autoIllustrate && !auto.autoNarrate) return;
    const text = String(target.candidates[target.activeSwipe] || '').trim();
    if (!text) return;
    const notices: string[] = [];
    if (auto.autoIllustrate) {
      try { await media.submit({ sessionId: sid, kind: 'image', messageId: target.id, prompt: `为这段故事配一张插画，柔和叙事氛围。画面内容：${text.slice(0, 900)}`, automation: 'illustrate', placement: { slot: 'inline', target: 'current_reply', anchor: 'end', owner: 'current_speaker' } }); }
      catch (err) { const msg = err instanceof Error ? err.message : String(err); if (!/冷却|预算/.test(msg)) notices.push('自动配图：' + msg); }
    }
    if (auto.autoNarrate) {
      try { await media.submit({ sessionId: sid, kind: 'tts', messageId: target.id, text: text.slice(0, 11800), automation: 'narrate' }); }
      catch (err) { const msg = err instanceof Error ? err.message : String(err); if (!/冷却|预算|去重/.test(msg)) notices.push('自动朗读：' + msg); }
    }
    await media.refresh(sid, true).catch(() => {});
    if (notices.length) useToastStore().notify(notices.join('；'), { kind: 'info', ms: 5500 });
  }

  async function runStream(originSid: string, target: Message, ctx: ContextData, mode: 'send' | 'regenerate' | 'continue') {
    const session = useSessionStore();
    const settings = useSettingsStore();
    if (!connectionPayload(ctx)) { target.streaming = false; if (streamingId.value === target.id) setBusy(null); throw new ApiError('当前会话没有可用的对话模型。请在顶部选择「直接使用对话模型」或「使用配置」。'); }
    const ctrl = new AbortController();
    const owner = ++streamOwner;
    streamAbort.value = ctrl;
    setBusy(target.id);
    target.streaming = true; target.stopped = false; error.value = '';
    // Stream deltas and the final write stay bound to the originating session/target even if the user switches away.
    const origin: GenerationOrigin = { sid: originSid, messages: session.messages, hasMore: session.hasMore, total: session.total, startedAt: Date.now() };
    let stopped = false;
    try {
      let outboundMessages = ctx.messages;
      if (mode === 'send') {
        try {
          const lastUser = [...ctx.messages].reverse().find((m) => m.role === 'user');
          const plan = await post<any>('/api/chat/tools/plan', { sessionId: origin.sid, messageId: target.id, turnId: target.id, userText: lastUser?.content || '', recent: ctx.messages.slice(-7, -1) });
          if (plan?.toolResults?.length) {
            outboundMessages = [...ctx.messages, ...plan.toolResults];
            if (plan.jobs?.length) { useToastStore().notify(`辅助规划已创建 ${plan.jobs.length} 个生图任务，图像将在后台异步生成`, { kind: 'ok' }); const media = useChatMediaStore(); await media.refresh(origin.sid, true).catch(() => {}); }
          }
          if (plan?.warning) useToastStore().notify('辅助规划：' + plan.warning, { kind: 'info', ms: 6500 });
        } catch (err) {
          useToastStore().notify('辅助规划暂不可用，已按普通纯文本继续：' + (err instanceof Error ? err.message : String(err)), { kind: 'info', ms: 5000 });
        }
      }
      // Send only a saved reference: model defaults + preset overrides resolve live on the backend; no keys reach the browser here.
      const route = ctx.configId ? { configId: ctx.configId } : { directProviderId: ctx.directProviderId, presetId: ctx.presetId || null };
      await streamChat({ ...route, messages: outboundMessages, sessionId: origin.sid, messageId: target.id, mode }, {
        onDelta: (delta) => appendCandidateDelta(target, delta),
        onUsage: (usage) => { target.usage = usage; },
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
          const live = target;
          if (live && !(live.candidates[live.activeSwipe] || '').trim() && live.candidates.length > 1) {
            live.candidates.pop(); live.activeSwipe = Math.max(0, live.candidates.length - 1);
          }
        }
      }
    } finally {
      if (streamAbort.value === ctrl) streamAbort.value = null;
      if (streamOwner === owner) setBusy(null);
      try {
        await persistFinished(origin, target, mode, stopped);
        if (!stopped && String(target.candidates[target.activeSwipe] || '').trim()) await maybeAutoMedia(origin.sid, target);
      } catch (e: any) {
        const msg = e instanceof Error ? e.message : String(e);
        error.value = '保存回复失败：' + msg;
        useToastStore().notify(error.value, { kind: 'error' });
      }
    }
  }

  async function sendMessage() {
    const session = useSessionStore();
    if (streamingId.value || turnStarting.value) return;
    const rawText = composer.value.trim();
    if (!rawText) return;
    const turn = beginTurn();
    try {
    // `/画 <画面描述>` stays a normal turn, but the visible user text drops the command and the image is embedded in this reply.
    const drawMatch = rawText.match(/^\/画\s+([\s\S]+)$/);
    const drawPrompt = drawMatch ? drawMatch[1].trim() : '';
    const text = drawPrompt || rawText;
    if (/^\/画(?:\s|$)/.test(rawText) && !drawPrompt) { fail('请在「/画」后填写画面描述，例如：/画 雨夜港口的灯塔'); return; }
    const sid = session.activeId;
    if (!sid) { fail('请先新建一个会话'); return; }
    if (!contextData.value || contextData.value.sessionId !== sid) await refreshContext().catch(() => null);
    if (!connectionPayload(contextData.value)) { fail('当前会话没有可用的对话模型。请在顶部选择「直接使用对话模型」或「使用配置」。'); return; }
    error.value = '';
    let userMsg: Message | null = null;
    const stillHere = () => session.activeId === sid && session.messagesSessionId === sid;
    try {
      userMsg = await session.addMessage(sid, { role: 'user', candidates: [text], activeSwipe: 0, included: true });
      if (turn !== turnToken || !stillHere()) {
        // The user message is already persisted on its origin; never replay it into the session now on screen.
        if (composer.value.trim() === rawText) composer.value = '';
        await session.refreshSessionSummary(sid).catch(() => null);
        return;
      }
      session.replaceMessage(userMsg);
      session.messages.sort((a, b) => a.sequence - b.sequence);
      composer.value = '';
      session.upsertSession({ ...(session.activeSession as Session), preview: text.slice(0, 48), messageCount: (session.activeSession?.messageCount || 0) + 1 });
      const ctx = await refreshContext();
      if (!ctx) throw new ApiError('无法生成上下文');
      // Switched away while the context was being built: generation never started, so do not attach it to another session.
      if (turn !== turnToken || !stillHere()) return;
      const assistant: Message = { id: localMessageId(), sequence: userMsg.sequence + 1, role: 'assistant', candidates: [''], activeSwipe: 0, included: true, usage: null, streaming: true, createdAt: new Date().toISOString() };
      session.messages.push(assistant);
      if (drawPrompt) {
        const media = useChatMediaStore();
        try {
          await media.submit({ kind: 'image', prompt: drawPrompt, turnId: assistant.id, placement: { slot: 'inline', target: 'current_reply', anchor: 'end', owner: 'current_speaker' } });
        } catch (err) {
          useToastStore().notify('生图失败：' + (err instanceof Error ? err.message : String(err)), { kind: 'error', ms: 5500 });
        }
      }
      if (turn !== turnToken || !stillHere()) return;
      await runStream(sid, assistant, ctx, 'send');
    } catch (err: any) {
      const msg = err instanceof Error ? err.message : String(err);
      if (userMsg && !stillHere()) return;
      error.value = msg;
      useToastStore().notify(msg, { kind: 'error' });
      if (!userMsg && stillHere() && !composer.value.trim()) composer.value = rawText;
    }
    } finally { endTurn(turn); }
  }

  async function regenerateMessage(id: string) {
    const session = useSessionStore();
    if (streamingId.value || turnStarting.value) return;
    const sid = session.activeId;
    if (!sid || session.messagesSessionId !== sid) return;
    const found = session.messages.find((m) => m.id === id);
    if (!found || found.role !== 'assistant') return;
    let target: Message = found;
    if (!connectionPayload(contextData.value)) { fail('当前会话没有可用的对话模型或配置'); return; }
    const turn = beginTurn();
    error.value = '';
    let oldLen = target.candidates.length;
    target.candidates.push('');
    target.activeSwipe = target.candidates.length - 1;
    const rollback = () => { target.candidates.splice(oldLen); target.activeSwipe = Math.max(0, oldLen - 1); };
    const stillHere = () => session.activeId === sid && session.messagesSessionId === sid;
    try {
      const ctx = await refreshContext(id);
      if (!ctx) throw new Error('无法生成上下文');
      if (turn !== turnToken || !stillHere()) { rollback(); return; }
      const visible = session.messages.find((m) => m.id === id);
      if (!visible || visible.role !== 'assistant') { rollback(); return; }
      if (visible !== target) {
        // Reloading the session while context was pending replaced the array: move the reservation to the visible message.
        rollback();
        target = visible;
        oldLen = target.candidates.length;
        target.candidates.push('');
        target.activeSwipe = target.candidates.length - 1;
      }
      await runStream(sid, target, ctx, 'regenerate');
    } catch (err: any) {
      rollback();
      if (stillHere()) fail(err instanceof Error ? err.message : String(err));
    } finally { endTurn(turn); }
  }

  async function continueMessage(id: string) {
    const session = useSessionStore();
    if (streamingId.value || turnStarting.value) return;
    const sid = session.activeId;
    if (!sid || session.messagesSessionId !== sid) return;
    const found = session.messages.find((m) => m.id === id);
    if (!found || found.role !== 'assistant') return;
    let target: Message = found;
    if (!connectionPayload(contextData.value)) { fail('当前会话没有可用的对话模型或配置'); return; }
    const turn = beginTurn();
    error.value = '';
    const stillHere = () => session.activeId === sid && session.messagesSessionId === sid;
    try {
      const ctx = await refreshContext(null, true);
      if (!ctx) throw new Error('无法生成上下文');
      if (turn !== turnToken || !stillHere()) return;
      target = session.messages.find((m) => m.id === id) || target;
      await runStream(sid, target, ctx, 'continue');
    } catch (err: any) { if (stillHere()) fail(err instanceof Error ? err.message : String(err)); }
    finally { endTurn(turn); }
  }
  function stopGeneration() { streamAbort.value?.abort(); }
  /** Open the chat backstage directly on its settings-bearing media tab. */
  async function openMediaSettings() {
    backstageTab.value = 'media';
    backstageOpen.value = true;
    await useChatMediaStore().loadSettings().catch(() => {});
  }

  async function swipeMessage(id: string, dir: number) {
    const session = useSessionStore();
    if (streamingId.value || !session.activeId || session.messagesSessionId !== session.activeId) return;
    const m = session.messages.find((x) => x.id === id);
    if (!m || m.candidates.length <= 1) return;
    const active = ((m.activeSwipe + dir + m.candidates.length) % m.candidates.length);
    await session.patchMessage(session.activeId, id, { candidates: [...m.candidates], activeSwipe: active });
    refreshContext().catch(() => {});
  }
  async function editMessage(id: string, text: string) {
    const session = useSessionStore();
    const m = session.messages.find((x) => x.id === id);
    if (!m || !session.activeId || session.messagesSessionId !== session.activeId || !text.trim()) return;
    m.candidates[m.activeSwipe] = text;
    await session.patchMessage(session.activeId, id, { candidates: [...m.candidates], activeSwipe: m.activeSwipe });
    refreshContext().catch(() => {});
  }
  async function toggleInclude(id: string) {
    const session = useSessionStore();
    const m = session.messages.find((x) => x.id === id);
    if (!m || !session.activeId || session.messagesSessionId !== session.activeId) return;
    await session.patchMessage(session.activeId, id, { included: !m.included });
    refreshContext().catch(() => {});
  }
  async function deleteMessage(id: string) {
    const session = useSessionStore();
    if (!session.activeId || session.messagesSessionId !== session.activeId || streamingId.value === id) return;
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
    if (streamingId.value || !session.activeId || session.messagesSessionId !== session.activeId) return;
    const m = session.messages.find((x) => x.id === id);
    if (!m) return;
    if (turnStarting.value) cancelTurn();
    const created = await post<Session>(`/api/sessions/${encodeURIComponent(session.activeId)}/branch`, { upToSequence: m.sequence });
    await session.refreshSessions();
    await session.selectSession(created.id);
    contextData.value = null;
    useToastStore().notify(`已从第 ${m.sequence} 条消息另开分支`);
  }
  async function switchConversation(id: string) {
    const session = useSessionStore();
    if (session.activeId === id) return;
    cancelTurn();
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
    const cid = charId || null;
    const character = cid ? catalog.characters.find((c) => c.id === cid) : null;
    if (cid && !character) { useToastStore().notify('角色不存在', { kind: 'error' }); return null; }
    cancelTurn();
    const settings = useSettingsStore();
    const configId = settings.activeChatConfig?.id || null;
    const direct = !configId && !cid ? settings.providers.find((p) => (p.kind || 'chat') === 'chat' && p.baseUrl && p.model) : null;
    const created = await session.createSession({
      charId: cid, title: character?.name || '空白对话', configId,
      ...(direct ? { directProviderId: direct.id, presetId: null } : {}),
    });
    await session.selectSession(created.id);
    contextData.value = null;
    if (cid) await addGreeting(created.id, cid);
    else refreshContext().catch(() => {});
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
    cancelTurn();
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
  return { composer, streamingId, error, authorNoteOn, authorNote, contextData, contextLoading, inspectorOpen, fullscreen, backstageOpen, backstageTab, mobileConvsOpen, isStreaming, isBusy, lastAssistant, lastUsage, refreshContext, setBusy, sendMessage, regenerateMessage, continueMessage, stopGeneration, openMediaSettings, swipeMessage, editMessage, toggleInclude, deleteMessage, branchMessage, switchConversation, createConversation, startChatForCharacter, deleteConversation, updateSessionAppearance };
});
