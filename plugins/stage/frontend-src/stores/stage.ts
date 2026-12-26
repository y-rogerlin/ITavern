import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import type { StageCommand, StageDraft, StageEvent, StageModelCall, StageSessionDetail, StageSessionSummary, StageStatus, StageUsage } from '../../../../src/types';
import { del, get, post } from '../../../../src/services/api';
import { useToastStore } from '../../../../src/stores/toast';
import { useSettingsStore } from '../../../../src/stores/settings';

const EMPTY_USAGE: StageUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0, cachedTokens: 0 };

interface RuntimeStatus { status: StageStatus; error: string; headSeq: number; tick: number; autoBeats: number; beatCount: number; usage: StageUsage; }
interface ReplayState { active: boolean; playing: boolean; cursor: number; maxSeq: number; }

function newCommandId() {
  const c = (globalThis as any).crypto;
  if (c?.randomUUID) return 'cmd-' + c.randomUUID();
  return 'cmd-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
}

export const useStageStore = defineStore('stage', () => {
  const sessions = ref<StageSessionSummary[]>([]);
  const activeId = ref('');
  const detail = ref<StageSessionDetail | null>(null);
  const events = ref<StageEvent[]>([]);
  const draft = ref<StageDraft | null>(null);
  const calls = ref<StageModelCall[]>([]);
  const commands = ref<StageCommand[]>([]);
  const runtime = ref<RuntimeStatus>({ status: 'waiting_player', error: '', headSeq: 0, tick: 0, autoBeats: 0, beatCount: 0, usage: { ...EMPTY_USAGE } });
  const connection = ref<'idle' | 'connecting' | 'open' | 'reconnecting' | 'error'>('idle');
  const loading = ref(false);
  const sending = ref(false);
  const errorText = ref('');
  const replay = ref<ReplayState>({ active: false, playing: false, cursor: 0, maxSeq: 0 });
  let lastSeq = 0;
  let streamAbort: AbortController | null = null;
  let streamToken = 0;
  let replayTimer: ReturnType<typeof setInterval> | null = null;
  let gapSyncing: Promise<void> | null = null;
  let inView = false;

  const activeSummary = computed(() => sessions.value.find((s) => s.id === activeId.value) || null);
  const visibleEvents = computed(() => replay.value.active ? events.value.filter((e) => e.seq <= replay.value.cursor) : events.value);
  const liveDraft = computed(() => replay.value.active ? null : draft.value);
  const usage = computed(() => runtime.value.usage || EMPTY_USAGE);

  function applyUsage(next: Partial<StageUsage> | undefined | null) {
    runtime.value.usage = { promptTokens: Number(next?.promptTokens || 0), completionTokens: Number(next?.completionTokens || 0), totalTokens: Number(next?.totalTokens || 0), cachedTokens: Number(next?.cachedTokens || 0) };
  }
  function applyRuntimeStatus(payload: any) {
    if (!payload) return;
    runtime.value.status = payload.status || runtime.value.status;
    runtime.value.error = payload.error ?? runtime.value.error;
    runtime.value.headSeq = Number(payload.headSeq ?? runtime.value.headSeq ?? 0);
    runtime.value.tick = Number(payload.tick ?? runtime.value.tick ?? 0);
    runtime.value.autoBeats = Number(payload.autoBeats ?? runtime.value.autoBeats ?? 0);
    runtime.value.beatCount = Number(payload.beatCount ?? runtime.value.beatCount ?? 0);
    if (payload.usage) applyUsage(payload.usage);
    if (detail.value && detail.value.id === activeId.value) {
      detail.value.status = runtime.value.status;
      detail.value.error = runtime.value.error;
      detail.value.headSeq = Math.max(detail.value.headSeq || 0, runtime.value.headSeq || 0);
      detail.value.worldTick = runtime.value.tick;
      if (detail.value.state) {
        detail.value.state.status = runtime.value.status;
        detail.value.state.error = runtime.value.error;
        detail.value.state.tick = runtime.value.tick;
        detail.value.state.autoBeats = runtime.value.autoBeats;
        detail.value.state.beatCount = runtime.value.beatCount;
        detail.value.state.usage = { ...usage.value };
        detail.value.state.headSeq = runtime.value.headSeq;
      }
    }
    updateSummary({ status: runtime.value.status, headSeq: runtime.value.headSeq, worldTick: runtime.value.tick, error: runtime.value.error });
    if (!['running'].includes(runtime.value.status)) refreshCalls().catch(() => {});
  }
  function updateSummary(patch: Partial<StageSessionSummary>) {
    const idx = sessions.value.findIndex((s) => s.id === activeId.value);
    if (idx >= 0) sessions.value[idx] = { ...sessions.value[idx], ...patch };
  }
  function resetRuntime() {
    runtime.value = { status: 'waiting_player', error: '', headSeq: 0, tick: 0, autoBeats: 0, beatCount: 0, usage: { ...EMPTY_USAGE } };
    draft.value = null;
  }
  function resetLocal() {
    disconnect();
    stopReplay();
    sessions.value = [];
    activeId.value = '';
    detail.value = null;
    events.value = [];
    calls.value = [];
    commands.value = [];
    errorText.value = '';
    lastSeq = 0;
    resetRuntime();
    connection.value = 'idle';
  }

  async function loadSessions() {
    try {
      const res = await get<{ items: StageSessionSummary[] }>('/api/stage/sessions');
      sessions.value = res.items || [];
      errorText.value = '';
    } catch (err) { errorText.value = err instanceof Error ? err.message : String(err); throw err; }
    return sessions.value;
  }
  async function refreshCalls() {
    if (!activeId.value) return;
    try {
      const res = await get<{ items: StageModelCall[] }>(`/api/stage/sessions/${encodeURIComponent(activeId.value)}/calls`);
      calls.value = res.items || [];
    } catch { /* backstage is best effort */ }
  }
  async function refreshCommands() {
    if (!activeId.value) return;
    try {
      const res = await get<{ items: StageCommand[] }>(`/api/stage/sessions/${encodeURIComponent(activeId.value)}/commands`);
      commands.value = res.items || [];
    } catch { /* ignore */ }
  }
  async function fetchEvents(after: number) {
    const out: StageEvent[] = [];
    let cursor = after;
    for (let page = 0; page < 200; page += 1) {
      const res = await get<{ events: StageEvent[]; headSeq: number; hasMore: boolean }>(`/api/stage/sessions/${encodeURIComponent(activeId.value)}/events?after_seq=${cursor}&limit=500`);
      out.push(...(res.events || []));
      const last = res.events?.length ? res.events[res.events.length - 1].seq : cursor;
      cursor = Math.max(cursor, last);
      if (!res.hasMore) break;
    }
    return out;
  }
  function appendUnique(list: StageEvent[]) {
    if (!list.length) return;
    const existing = new Set(events.value.map((e) => e.seq));
    for (const ev of list) if (!existing.has(ev.seq)) events.value.push(ev);
    events.value.sort((a, b) => a.seq - b.seq);
    lastSeq = Math.max(lastSeq, events.value.length ? events.value[events.value.length - 1].seq : lastSeq);
  }
  async function syncGap() {
    if (gapSyncing) return gapSyncing;
    gapSyncing = (async () => {
      try {
        const sid = activeId.value;
        const from = lastSeq;
        if (!sid) return;
        // fetchEvents uses activeId; guard against switching session while a gap fill is in flight
        const fetched: StageEvent[] = [];
        let cursor = from;
        for (let page = 0; page < 50; page += 1) {
          const res = await get<{ events: StageEvent[]; hasMore: boolean }>(`/api/stage/sessions/${encodeURIComponent(sid)}/events?after_seq=${cursor}&limit=500`);
          fetched.push(...(res.events || []));
          const last = res.events?.length ? res.events[res.events.length - 1].seq : cursor;
          cursor = Math.max(cursor, last);
          if (!res.hasMore) break;
        }
        if (sid === activeId.value) appendUnique(fetched);
      } finally { gapSyncing = null; }
    })();
    return gapSyncing;
  }

  function reduceEvent(ev: StageEvent) {
    if (ev.type === 'beat.narration') {
      if (draft.value && draft.value.beatId === ev.payload?.beatId) draft.value = null;
      runtime.value.tick = Math.max(runtime.value.tick, Number(ev.worldTick ?? ev.payload?.tick ?? 0));
    } else if (ev.type === 'time.advanced') {
      runtime.value.tick = Math.max(runtime.value.tick, Number(ev.payload?.tick ?? ev.worldTick ?? 0));
    } else if (ev.type === 'runtime.paused') {
      runtime.value.status = 'paused';
    } else if (ev.type === 'runtime.resumed') {
      runtime.value.status = 'running';
      runtime.value.error = '';
    } else if (ev.type === 'runtime.error') {
      runtime.value.error = ev.payload?.message || '演出中断';
      runtime.value.status = ev.payload?.code?.startsWith('budget') ? 'exhausted' : 'error';
      if (draft.value) draft.value = null;
    } else if (ev.type === 'runtime.interrupted') {
      if (draft.value) draft.value = null;
      if (ev.payload?.reason === 'server_restart') { runtime.value.status = 'paused'; runtime.value.error = ev.payload?.message || ''; }
    }
    runtime.value.headSeq = Math.max(runtime.value.headSeq, ev.seq);
    updateSummary({ headSeq: Math.max(runtime.value.headSeq, ev.seq), worldTick: runtime.value.tick, status: runtime.value.status, error: runtime.value.error });
  }

  async function handleMessage(msg: any, token: number) {
    if (!msg || token !== streamToken) return;
    if (msg.kind === 'hello') {
      connection.value = 'open';
      if (msg.presence) {
        applyRuntimeStatus(msg.presence);
        draft.value = msg.presence.draft ? { ...msg.presence.draft, text: msg.presence.draft.text || '' } : null;
      }
      return;
    }
    if (msg.kind === 'event') {
      const ev = msg as StageEvent;
      if (typeof ev.seq !== 'number' || ev.seq <= lastSeq) return;
      if (ev.seq > lastSeq + 1) {
        await syncGap();
        if (token !== streamToken || ev.seq <= lastSeq) return;
      }
      events.value.push(ev);
      lastSeq = ev.seq;
      reduceEvent(ev);
      return;
    }
    if (msg.kind === 'transient') {
      const p = msg.payload || {};
      if (msg.type === 'runtime.status') { applyRuntimeStatus(p); return; }
      if (msg.type === 'runtime.notice') {
        if (p.message) { errorText.value = p.message; useToastStore().notify(p.message, { kind: 'error' }); }
        return;
      }
      if (msg.type === 'beat.start') { draft.value = { ...p, text: '' }; runtime.value.status = 'running'; return; }
      if (msg.type === 'beat.delta') {
        if (draft.value && draft.value.beatId === p.beatId) {
          draft.value = { ...draft.value, text: typeof p.text === 'string' ? p.text : (draft.value.text + String(p.delta || '')) };
        }
        return;
      }
      if (msg.type === 'beat.end') {
        if (draft.value && draft.value.beatId === p.beatId) draft.value = null;
        return;
      }
      return;
    }
    if (msg.kind === 'overflow') {
      // Force the reader loop to reconnect from lastSeq; canonical events are in SQLite.
      streamAbort?.abort();
    }
  }

  async function connectStream(id: string, token: number, startAfter: number) {
    let after = startAfter;
    let attempt = 0;
    while (token === streamToken && activeId.value === id) {
      const ctrl = new AbortController();
      streamAbort = ctrl;
      try {
        if (connection.value !== 'open') connection.value = attempt ? 'reconnecting' : 'connecting';
        const res = await fetch(`/api/stage/sessions/${encodeURIComponent(id)}/stream?after_seq=${after}`, { signal: ctrl.signal, headers: { Accept: 'text/event-stream' } });
        if (res.status === 404) { connection.value = 'error'; break; }
        if (!res.ok || !res.body) throw new Error(`SSE HTTP ${res.status}`);
        connection.value = 'open';
        attempt = 0;
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        try {
          while (token === streamToken) {
            const part = await reader.read();
            if (part.done) break;
            buffer += decoder.decode(part.value, { stream: true });
            let sep: number;
            while ((sep = buffer.indexOf('\n\n')) >= 0) {
              const block = buffer.slice(0, sep);
              buffer = buffer.slice(sep + 2);
              for (const rawLine of block.split('\n')) {
                const line = rawLine.trim();
                if (!line || line.startsWith(':') || !line.startsWith('data:')) continue;
                let msg: any;
                try { msg = JSON.parse(line.slice(5).trim()); } catch { continue; }
                await handleMessage(msg, token);
                if (msg?.kind === 'event' || (msg?.kind === 'transient' && msg?.type === 'runtime.status')) after = Math.max(after, lastSeq);
              }
            }
          }
        } finally { try { reader.releaseLock(); } catch { /* ignore */ } }
      } catch (err: any) {
        if (ctrl.signal.aborted && token !== streamToken) return;
        if (ctrl.signal.aborted) { /* overflow or intentional reconnect */ }
        else if (token === streamToken) connection.value = 'reconnecting';
      }
      if (token !== streamToken || activeId.value !== id) return;
      after = Math.max(after, lastSeq);
      connection.value = 'reconnecting';
      attempt += 1;
      // Backfill anything committed while disconnected, then resubscribe.
      await new Promise((r) => setTimeout(r, Math.min(2500, 350 * attempt)));
      try { await syncGap(); after = Math.max(after, lastSeq); } catch { /* next loop retries */ }
    }
    if (token === streamToken && connection.value !== 'open') connection.value = 'error';
  }

  function disconnect() {
    streamToken += 1;
    try { streamAbort?.abort(); } catch { /* ignore */ }
    streamAbort = null;
    connection.value = 'idle';
  }

  async function selectSession(id: string) {
    disconnect();
    stopReplay();
    activeId.value = id;
    detail.value = null;
    events.value = [];
    calls.value = [];
    commands.value = [];
    errorText.value = '';
    lastSeq = 0;
    resetRuntime();
    if (!id) return;
    loading.value = true;
    connection.value = 'connecting';
    try {
      const d = await get<StageSessionDetail>(`/api/stage/sessions/${encodeURIComponent(id)}`);
      if (activeId.value !== id) return;
      detail.value = d;
      applyRuntimeStatus({ status: d.status, error: d.error, headSeq: d.headSeq, tick: d.worldTick, usage: d.state?.usage, autoBeats: d.state?.autoBeats, beatCount: d.state?.beatCount });
      draft.value = null;
      const evs = await fetchEvents(0);
      if (activeId.value !== id) return;
      const existing = new Set<number>();
      for (const ev of evs) { if (!existing.has(ev.seq)) { events.value.push(ev); existing.add(ev.seq); } }
      events.value.sort((a, b) => a.seq - b.seq);
      lastSeq = Math.max(d.headSeq || 0, events.value.length ? events.value[events.value.length - 1].seq : 0);
      for (const ev of events.value) reduceEvent(ev);
      // runtime status derives from canonical control events and the session row
      applyRuntimeStatus({ status: d.status, error: d.error, headSeq: lastSeq, tick: d.worldTick, usage: d.state?.usage, autoBeats: d.state?.autoBeats, beatCount: d.state?.beatCount });
      const token = ++streamToken;
      connection.value = 'connecting';
      void connectStream(id, token, lastSeq);
      void refreshCalls();
      void refreshCommands();
    } catch (err) {
      errorText.value = err instanceof Error ? err.message : String(err);
      connection.value = 'error';
      throw err;
    } finally { if (activeId.value === id) loading.value = false; }
  }

  async function enterView() {
    inView = true;
    await loadSessions().catch(() => {});
    const keep = sessions.value.find((s) => s.id === activeId.value);
    const target = keep || sessions.value[0];
    if (target) await selectSession(target.id).catch(() => {});
  }
  function leaveView() {
    inView = false;
    const s = runtime.value.status;
    // Turning the whole mode off is paused authoritatively by the backend ("by: settings"); don't race it with a player pause.
    if (activeId.value && s === 'running' && detail.value?.config?.runtime?.pauseOnLeave && useSettingsStore().stage.enabled) pause().catch(() => {});
    disconnect();
    stopReplay();
  }

  async function createSession(payload: any) {
    loading.value = true;
    try {
      const created = await post<StageSessionDetail>('/api/stage/sessions', payload);
      await loadSessions();
      await selectSession(created.id);
      return created;
    } catch (err) { errorText.value = err instanceof Error ? err.message : String(err); throw err; }
    finally { loading.value = false; }
  }
  async function deleteSession(id?: string) {
    const target = id || activeId.value;
    if (!target) return;
    await del(`/api/stage/sessions/${encodeURIComponent(target)}`);
    if (target === activeId.value) {
      disconnect(); stopReplay();
      activeId.value = ''; detail.value = null; events.value = []; calls.value = []; commands.value = []; draft.value = null; resetRuntime();
    }
    await loadSessions();
    if (!activeId.value && sessions.value[0]) await selectSession(sessions.value[0].id).catch(() => {});
  }

  async function sendCommand(type: string, payload: Record<string, any> = {}, commandId?: string) {
    const sid = activeId.value;
    if (!sid) throw new Error('没有选中的演出会话');
    const cid = commandId || newCommandId();
    const res = await post<{ accepted: boolean; commandId: string; duplicate?: boolean; status?: string }>(`/api/stage/sessions/${encodeURIComponent(sid)}/commands`, { type, payload, commandId: cid });
    return res;
  }
  async function act(content: string) {
    if (sending.value) return;
    sending.value = true;
    try { await sendCommand('player.act', { content }); errorText.value = ''; }
    catch (err) { const m = err instanceof Error ? err.message : String(err); useToastStore().notify(m, { kind: 'error' }); throw err; }
    finally { sending.value = false; }
  }
  async function interject(content: string) {
    if (sending.value) return;
    sending.value = true;
    try { await sendCommand('player.interject', { content }); errorText.value = ''; }
    catch (err) { const m = err instanceof Error ? err.message : String(err); useToastStore().notify(m, { kind: 'error' }); throw err; }
    finally { sending.value = false; }
  }
  async function control(type: 'pause' | 'resume' | 'skip' | 'advance') {
    try { await sendCommand(type, {}); }
    catch (err) { const m = err instanceof Error ? err.message : String(err); useToastStore().notify(m, { kind: 'error' }); throw err; }
    finally { setTimeout(() => { refreshCommands().catch(() => {}); }, 250); }
  }
  const pause = () => control('pause');
  const resume = () => control('resume');
  const skip = () => control('skip');
  const advance = () => control('advance');

  // ---------- replay: purely local presentation over canonical events; never calls a model or mutates state ----------
  function clearReplayTimer() {
    if (replayTimer) { clearInterval(replayTimer); replayTimer = null; }
  }
  function stopReplay() {
    clearReplayTimer();
    replay.value = { active: false, playing: false, cursor: 0, maxSeq: 0 };
  }
  function startReplay(fromStart = true) {
    if (!events.value.length) return;
    clearReplayTimer();
    const maxSeq = events.value[events.value.length - 1].seq;
    replay.value = { active: true, playing: true, cursor: fromStart ? 0 : replay.value.cursor || maxSeq, maxSeq };
    scheduleReplayTick();
    tickReplay();
  }
  function scheduleReplayTick() {
    clearReplayTimer();
    replayTimer = setInterval(() => { tickReplay(); }, 720);
  }
  function tickReplay() {
    if (!replay.value.active) { clearReplayTimer(); return; }
    if (replay.value.cursor >= replay.value.maxSeq) { replay.value.playing = false; clearReplayTimer(); return; }
    replay.value.cursor = Math.min(replay.value.maxSeq, replay.value.cursor + 1);
  }
  function toggleReplayPlay() {
    if (!replay.value.active) return;
    replay.value.playing = !replay.value.playing;
    if (replay.value.playing) {
      if (replay.value.cursor >= replay.value.maxSeq) replay.value.cursor = 0;
      scheduleReplayTick();
      tickReplay();
    } else clearReplayTimer();
  }
  function stepReplay(delta: number) {
    if (!replay.value.active) return;
    replay.value.playing = false; clearReplayTimer();
    replay.value.cursor = Math.max(0, Math.min(replay.value.maxSeq, replay.value.cursor + delta));
  }
  function seekReplay(seq: number) {
    if (!replay.value.active) return;
    replay.value.cursor = Math.max(0, Math.min(replay.value.maxSeq, seq));
  }

  return {
    sessions, activeId, detail, events, draft, calls, commands, runtime, connection, loading, sending, errorText, replay,
    activeSummary, visibleEvents, liveDraft, usage, inView,
    loadSessions, refreshCalls, refreshCommands, selectSession, enterView, leaveView, createSession, deleteSession, resetLocal,
    act, interject, pause, resume, skip, advance, control, sendCommand,
    startReplay, stopReplay, toggleReplayPlay, stepReplay, seekReplay,
  };
});
