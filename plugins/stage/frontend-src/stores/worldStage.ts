import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import { del, get, patch, post } from '../../../../src/services/api';
import { beginPacingRollback, canRollbackPacing, reconnectDelay } from '../utils/connectionState';
import type { PendingPacingRollback } from '../utils/connectionState';

export interface StagePacingSelection {
  source: 'director' | 'fallback' | string;
  actorIds: string[];
  summary: string;
  at: number;
}

export interface StagePacing {
  auto: boolean;
  tickIntervalSeconds: number;
  tickMinutes: number;
  nextTickAt: number | null;
  phase: 'idle' | 'waiting' | 'running' | string;
  lastTickAt: number | null;
  lastSelection: StagePacingSelection | null;
}

export const DEFAULT_STAGE_PACING: Readonly<StagePacing> = Object.freeze({
  auto: false,
  tickIntervalSeconds: 30,
  tickMinutes: 10,
  nextTickAt: null,
  phase: 'idle',
  lastTickAt: null,
  lastSelection: null,
});

function defaultPacing(): StagePacing { return { ...DEFAULT_STAGE_PACING }; }
function normalizePacing(raw: any): StagePacing { return { ...defaultPacing(), ...(raw && typeof raw === 'object' ? raw : {}) }; }

/** World-engine show store (phase 2.5+/3/4). Separate from the legacy phase-1 stage store so old sessions remain replayable. */
export const useWorldStageStore = defineStore('worldStage', () => {
  const sessions = ref<any[]>([]);
  const activeId = ref('');
  const detail = ref<any>(null);
  const events = ref<any[]>([]);
  const draft = ref<any>(null);
  const calls = ref<any[]>([]);
  const world = ref<any>(null);
  const memory = ref<any>({ items: [], stats: {}, traces: [] });
  const memoryGraph = ref<any>(null);
  const memoryGraphLoading = ref(false);
  const memoryGraphError = ref('');
  const costs = ref<any>(null);
  const media = ref<any>({ items: [], stats: {} });
  const runtime = ref<any>({ status: 'waiting_player', error: '', headSeq: 0, tick: 0, autoBeats: 0, beatCount: 0, usage: {}, engine: 'world', clockLabel: '', pacing: defaultPacing() });
  const connection = ref('idle');
  const errorText = ref('');
  const replay = ref({ active: false, cursor: 0, maxSeq: 0 });
  let lastSeq = 0;
  let controller: AbortController | null = null;
  let token = 0;
  let selectionSeq = 0;
  let pacingCommandSeq = 0;
  let reconnectTimer: any = null;
  let pendingPacingRollback: PendingPacingRollback<StagePacing> | null = null;
  let memoryGraphSeq = 0;
  const memoryGraphQuery = { threshold: 0.55, limit: 240 };

  const activeSummary = computed(() => sessions.value.find((s) => s.id === activeId.value) || null);
  const visibleEvents = computed(() => replay.value.active ? events.value.filter((e) => e.seq <= replay.value.cursor) : events.value);
  const timeline = computed(() => visibleEvents.value.filter((e) => ['narrative.committed', 'character.acted', 'character.moved', 'character.action_failed', 'world.environment_changed', 'relationship.changed', 'plot.changed', 'director.intervention', 'schedule.fired', 'runtime.error', 'runtime.interrupted'].includes(e.type)));
  const liveDraft = computed(() => replay.value.active ? null : draft.value);
  const worldCharacters = computed<any[]>(() => (Object.values(world.value?.characters || {}) as any[]).filter((c: any) => !c.isPlayer));
  const relationships = computed<any[]>(() => Object.values(world.value?.relationships || {}) as any[]);
  const plots = computed<any[]>(() => Object.values(world.value?.plots || {}) as any[]);
  const schedules = computed<any[]>(() => (world.value?.schedules || []) as any[]);
  const liveVisible = computed(() => {
    const cursor = replay.value.active ? replay.value.cursor : Number.POSITIVE_INFINITY;
    let sim = world.value;
    // For historical replay, prefer backend authoritative projection fetched by seekReplay().
    return sim || {};
  });

  function applyPresence(p: any) {
    if (!p) return;
    if (p.pacing && typeof p.pacing === 'object') pendingPacingRollback = null;
    const pacing = p.pacing && typeof p.pacing === 'object' ? { ...runtime.value.pacing, ...p.pacing } : runtime.value.pacing;
    runtime.value = { ...runtime.value, ...p, status: p.status || runtime.value.status, error: p.error ?? runtime.value.error, headSeq: Math.max(runtime.value.headSeq || 0, Number(p.headSeq || 0)), tick: Number(p.tick ?? runtime.value.tick ?? 0), autoBeats: Number(p.autoBeats ?? runtime.value.autoBeats ?? 0), beatCount: Number(p.beatCount ?? runtime.value.beatCount ?? 0), usage: p.usage || runtime.value.usage || {}, clockLabel: p.clockLabel || runtime.value.clockLabel || '', pacing };
    if (Object.prototype.hasOwnProperty.call(p, 'draft') && !p.draft) draft.value = null;
    if (detail.value && detail.value.id === activeId.value) { detail.value.status = runtime.value.status; detail.value.error = runtime.value.error; detail.value.headSeq = runtime.value.headSeq; detail.value.worldTick = runtime.value.tick; if (p.pacing && typeof p.pacing === 'object') { if (!detail.value.state || typeof detail.value.state !== 'object') detail.value.state = {}; detail.value.state.pacing = runtime.value.pacing; } }
    const idx = sessions.value.findIndex((s) => s.id === activeId.value); if (idx >= 0) sessions.value[idx] = { ...sessions.value[idx], status: runtime.value.status, headSeq: runtime.value.headSeq, worldTick: runtime.value.tick, error: runtime.value.error };
  }

  function disconnect() { token += 1; selectionSeq += 1; controller?.abort(); controller = null; if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; } pendingPacingRollback = null; connection.value = 'idle'; }

  async function fetchAllEvents(sid: string, after = 0) {
    const out: any[] = []; let cursor = after;
    for (let page = 0; page < 400; page += 1) {
      const res = await get<any>(`/api/stage/sessions/${encodeURIComponent(sid)}/events?after_seq=${cursor}&limit=1000`);
      const batch = res.events || []; out.push(...batch);
      const last = batch.length ? batch[batch.length - 1].seq : cursor; cursor = Math.max(cursor, last);
      if (!res.hasMore) break;
    }
    return out;
  }

  async function loadSessions() {
    try { const res = await get<any>('/api/stage/sessions'); sessions.value = (res.items || []).filter((s: any) => s.engine !== 'legacy'); errorText.value = ''; }
    catch (err) { errorText.value = err instanceof Error ? err.message : String(err); throw err; }
    return sessions.value;
  }
  async function refreshWorld(sid = activeId.value) {
    if (!sid) return null;
    try { const res = await get<any>(`/api/stage/sessions/${encodeURIComponent(sid)}/world${replay.value.active ? `?at_seq=${replay.value.cursor}` : ''}`); if (sid === activeId.value) world.value = res.world; return res.world; } catch { return null; }
  }
  async function refreshCalls(sid = activeId.value) { if (!sid) return; try { const res = await get<any>(`/api/stage/sessions/${encodeURIComponent(sid)}/calls`); if (sid === activeId.value) calls.value = res.items || []; } catch { /* best effort */ } }
  async function refreshCosts(sid = activeId.value) { if (!sid) return; try { const res = await get<any>(`/api/stage/sessions/${encodeURIComponent(sid)}/costs`); if (sid === activeId.value) costs.value = res; } catch { /* best effort */ } }
  async function refreshMemory(sid = activeId.value, query = '') { if (!sid) return; try { const res = await get<any>(`/api/stage/sessions/${encodeURIComponent(sid)}/memories${query}`); if (sid === activeId.value) memory.value = res; } catch { /* best effort */ } }
  async function refreshMemoryGraph(sid = activeId.value, threshold = memoryGraphQuery.threshold, limit = memoryGraphQuery.limit) {
    if (!sid) return null;
    const my = ++memoryGraphSeq;
    const rawThreshold = Number(threshold);
    const rawLimit = Math.round(Number(limit));
    const nextThreshold = Number.isFinite(rawThreshold) ? Math.min(0.95, Math.max(0.05, Math.round(rawThreshold * 100) / 100)) : 0.55;
    const nextLimit = Number.isFinite(rawLimit) ? Math.min(500, Math.max(1, rawLimit)) : 240;
    memoryGraphQuery.threshold = nextThreshold; memoryGraphQuery.limit = nextLimit;
    memoryGraphLoading.value = true; memoryGraphError.value = '';
    try {
      const query = `?threshold=${encodeURIComponent(String(nextThreshold))}&limit=${encodeURIComponent(String(nextLimit))}`;
      const res = await get<any>(`/api/stage/sessions/${encodeURIComponent(sid)}/memory-graph${query}`);
      if (my !== memoryGraphSeq || sid !== activeId.value) return null;
      memoryGraph.value = res;
      return res;
    } catch (err) {
      if (my === memoryGraphSeq && sid === activeId.value) memoryGraphError.value = err instanceof Error ? err.message : String(err);
      return null;
    } finally {
      if (my === memoryGraphSeq && sid === activeId.value) memoryGraphLoading.value = false;
    }
  }
  async function toggleMemoryEmbeddingPaused(paused: boolean) {
    if (!activeId.value) throw new Error('未选择剧情');
    const sid = activeId.value;
    const res = await post<any>(`/api/stage/sessions/${encodeURIComponent(sid)}/memories/embedding`, { paused: Boolean(paused) });
    if (sid !== activeId.value) return res;
    if (memoryGraph.value?.embedding) memoryGraph.value.embedding.paused = Boolean(res?.paused ?? paused);
    await Promise.all([refreshMemory(sid), refreshMemoryGraph(sid, memoryGraphQuery.threshold, memoryGraphQuery.limit)]);
    return res;
  }
  function resetMemoryGraph() { memoryGraphSeq += 1; memoryGraph.value = null; memoryGraphLoading.value = false; memoryGraphError.value = ''; }
  async function refreshMedia(sid = activeId.value) { if (!sid) return; try { const res = await get<any>(`/api/stage/sessions/${encodeURIComponent(sid)}/media`); if (sid === activeId.value) media.value = res; } catch { /* best effort */ } }
  async function refreshAllExtras() { await Promise.allSettled([refreshWorld(), refreshCalls(), refreshCosts(), refreshMemory(), refreshMedia()]); }

  async function syncGap(sid: string, my?: number) {
    if (sid !== activeId.value) return;
    const batch = await fetchAllEvents(sid, lastSeq);
    if (sid !== activeId.value || (my !== undefined && my !== token)) return;
    for (const ev of batch) { if (ev.seq > lastSeq) { events.value.push(ev); lastSeq = ev.seq; reduceLive(ev); } }
    if (batch.length) await refreshWorld();
  }

  function reduceLive(ev: any) {
    if (ev.type === 'narrative.committed') { if (draft.value && draft.value.beatId === ev.payload?.beatId) draft.value = null; runtime.value.beatCount = Math.max(runtime.value.beatCount || 0, countNarr(ev.seq)); }
    if (ev.type === 'runtime.error') { runtime.value.error = ev.payload?.message || '演出中断'; runtime.value.status = (ev.payload?.code || '').startsWith('budget') ? 'exhausted' : 'error'; }
    if (ev.type === 'runtime.interrupted' && ev.payload?.reason === 'skip') { runtime.value.status = 'waiting_player'; draft.value = null; }
    runtime.value.tick = Math.max(runtime.value.tick || 0, Number(ev.worldTick ?? ev.payload?.tick ?? runtime.value.tick ?? 0));
    runtime.value.headSeq = Math.max(runtime.value.headSeq || 0, ev.seq || 0);
  }
  function countNarr(seq: number) { return events.value.filter((e) => e.seq <= seq && e.type === 'narrative.committed').length; }

  async function connectStream(sid: string, startingAt = lastSeq, attempt = 0) {
    const my = ++token; const ctrl = new AbortController(); controller = ctrl; connection.value = attempt ? 'reconnecting' : 'connecting';
    let reconnectAfterGap = false;
    const scheduleReconnect = (nextAttempt: number) => {
      if (my !== token || sid !== activeId.value) return;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        if (my === token && sid === activeId.value) connectStream(sid, lastSeq, nextAttempt).catch(() => {});
      }, reconnectDelay(nextAttempt));
    };
    try {
      const resp = await fetch(`/api/stage/sessions/${encodeURIComponent(sid)}/stream?after_seq=${startingAt}`, { signal: ctrl.signal, headers: { Accept: 'text/event-stream' }, credentials: 'same-origin' });
      if (my !== token || sid !== activeId.value) return;
      if (!resp.ok || !resp.body) throw new Error(`SSE ${resp.status}`);
      connection.value = 'open';
      const reader = resp.body.getReader(); const decoder = new TextDecoder(); let buf = '';
      reading: while (my === token && sid === activeId.value) {
        const { done, value } = await reader.read(); if (done) break; buf += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, idx); buf = buf.slice(idx + 2);
          for (const line of block.split('\n')) {
            if (!line.startsWith('data: ')) continue;
            let msg: any; try { msg = JSON.parse(line.slice(6)); } catch { continue; }
            if (my !== token || sid !== activeId.value) return;
            if (msg.kind !== 'overflow') attempt = 0;
            if (msg.kind === 'hello') { applyPresence(msg.presence); if (msg.presence?.draft) draft.value = { ...msg.presence.draft }; continue; }
            if (msg.kind === 'overflow') {
              reconnectAfterGap = true; connection.value = 'reconnecting';
              try { await syncGap(sid, my); } catch { /* reconnect refetches from lastSeq */ }
              break reading;
            }
            if (msg.kind === 'event') {
              if (typeof msg.seq !== 'number' || msg.seq <= lastSeq) continue;
              if (msg.seq > lastSeq + 1) { await syncGap(sid, my); if (my !== token || sid !== activeId.value) return; }
              if (msg.seq <= lastSeq) continue;
              events.value.push(msg); lastSeq = msg.seq; reduceLive(msg);
              if (['narrative.committed', 'time.advanced', 'world.environment_changed', 'relationship.changed', 'plot.changed', 'character.moved'].includes(msg.type)) { refreshWorld(sid).catch(() => {}); refreshMemory(sid).catch(() => {}); }
              if (['narrative.committed', 'runtime.error', 'runtime.paused', 'runtime.interrupted', 'runtime.resumed'].includes(msg.type)) { refreshCalls(sid).catch(() => {}); refreshCosts(sid).catch(() => {}); }
              continue;
            }
            if (msg.kind === 'transient') {
              if (msg.type === 'beat.start') { draft.value = { ...msg, text: '' }; applyPresence({ ...runtime.value, status: 'running' }); }
              else if (msg.type === 'beat.delta') { if (!draft.value || draft.value.beatId === msg.beatId) draft.value = { ...(draft.value || {}), beatId: msg.beatId, actorId: msg.actorId, actorName: msg.actorName, text: msg.text || '' }; }
              else if (msg.type === 'beat.end') { draft.value = null; if (msg.fallback) runtime.value.error = '旁白模型不可用，本拍使用确定性事实回退'; }
              else if (msg.type === 'media.asset') { if (msg.asset?.id) { const idx = media.value.items.findIndex((x: any) => x.id === msg.asset.id); if (idx >= 0) media.value.items[idx] = msg.asset; else media.value.items.unshift(msg.asset); refreshMedia(sid).catch(() => {}); } }
              else if (msg.type === 'runtime.status') applyPresence(msg);
              else if (msg.type === 'runtime.notice') {
                const code = msg.code || msg.payload?.code;
                if (code === 'command_error') {
                  const pending = pendingPacingRollback;
                  if (pending && pending.sid === sid && sid === activeId.value) {
                    if (canRollbackPacing(pending, pending.token, sid, activeId.value, runtime.value.pacing, runtime.value.status)) {
                      runtime.value.pacing = pending.pacing;
                      runtime.value.status = pending.status;
                    }
                    pendingPacingRollback = null;
                  }
                  refreshPacing().catch(() => {});
                }
              }
            }
          }
        }
      }
      if (my !== token || sid !== activeId.value) return;
      if (reconnectAfterGap) ctrl.abort();
      if (controller === ctrl) controller = null;
      if (!reconnectAfterGap) connection.value = 'reconnecting';
      scheduleReconnect(attempt + 1);
    } catch (err: any) {
      if (my !== token || sid !== activeId.value) return;
      if (ctrl.signal.aborted && !reconnectAfterGap) return;
      if (controller === ctrl) controller = null;
      connection.value = 'error';
      scheduleReconnect(attempt + 1);
    }
  }

  async function selectSession(sid: string) {
    resetMemoryGraph(); disconnect(); const selection = ++selectionSeq; stopReplay(false); activeId.value = sid; draft.value = null; events.value = []; calls.value = []; world.value = null; errorText.value = ''; media.value = { items: [], stats: {} }; runtime.value.pacing = defaultPacing();
    const d = await get<any>(`/api/stage/sessions/${encodeURIComponent(sid)}`);
    if (selection !== selectionSeq || sid !== activeId.value) return d;
    detail.value = d;
    const history = await fetchAllEvents(sid, 0);
    if (selection !== selectionSeq || sid !== activeId.value) return d;
    events.value = history; lastSeq = history.length ? history[history.length - 1].seq : 0;
    runtime.value = { ...runtime.value, status: d.status, error: d.error || '', headSeq: d.headSeq || 0, tick: d.worldTick || 0, autoBeats: d.state?.autoBeats || 0, beatCount: d.state?.beatCount || 0, usage: d.state?.usage || {}, engine: 'world', clockLabel: d.state?.sim?.environment?.label || d.config?.scene?.timeLabel || '', pacing: normalizePacing(d.state?.pacing) };
    world.value = d.state?.sim || null; await refreshAllExtras();
    if (selection !== selectionSeq || sid !== activeId.value) return d;
    connectStream(sid, lastSeq).catch(() => {});
    return d;
  }
  async function enterView() { await loadSessions().catch(() => {}); const target = sessions.value.find((s) => s.id === activeId.value) || sessions.value.find((s) => s.status === 'running') || sessions.value[0]; if (target) await selectSession(target.id).catch(() => {}); else runtime.value.pacing = defaultPacing(); }
  function leaveView(settings: any) { const active = activeId.value && runtime.value.status === 'running'; disconnect(); if (active && settings?.stage?.enabled && detail.value?.config?.runtime?.pauseOnLeave !== false) pause().catch(() => {}); }
  async function createSession(payload: any) { const created = await post<any>('/api/stage/sessions', payload); await loadSessions(); await selectSession(created.id); return created; }
  async function deleteSession(sid = activeId.value) { if (!sid) return; await del(`/api/stage/sessions/${encodeURIComponent(sid)}`); if (sid === activeId.value) { resetMemoryGraph(); disconnect(); activeId.value = ''; detail.value = null; events.value = []; draft.value = null; runtime.value.pacing = defaultPacing(); runtime.value.status = 'waiting_player'; runtime.value.error = ''; } await loadSessions(); if (!activeId.value && sessions.value[0]) await selectSession(sessions.value[0].id); }
  function applyPacing(pacing: any) {
    if (!pacing || typeof pacing !== 'object') return;
    pendingPacingRollback = null;
    runtime.value.pacing = normalizePacing(pacing);
    if (detail.value && detail.value.id === activeId.value) {
      if (!detail.value.state || typeof detail.value.state !== 'object') detail.value.state = {};
      detail.value.state.pacing = { ...runtime.value.pacing };
    }
  }
  async function command(type: string, payload: any = {}) {
    if (!activeId.value) return;
    const sid = activeId.value;
    const cmd = ++pacingCommandSeq;
    const before: StagePacing = { ...runtime.value.pacing };
    const beforeStatus = runtime.value.status;
    let optimistic: StagePacing | null = null;
    if (type === 'auto.start') {
      optimistic = { ...before, auto: true, phase: before.phase === 'running' ? 'running' : 'waiting', nextTickAt: null };
      runtime.value.status = 'running';
      runtime.value.pacing = optimistic;
    } else if (type === 'auto.stop') {
      optimistic = { ...before, auto: false, phase: 'idle', nextTickAt: null };
      runtime.value.status = 'paused';
      runtime.value.pacing = optimistic;
    } else if (type === 'tick.manual') {
      optimistic = { ...before, auto: false, phase: 'running', nextTickAt: null };
      runtime.value.status = 'running';
      runtime.value.pacing = optimistic;
    }
    if (optimistic) pendingPacingRollback = beginPacingRollback(cmd, sid, before, beforeStatus, optimistic, runtime.value.status);
    try {
      const res = await post<any>(`/api/stage/sessions/${encodeURIComponent(sid)}/commands`, { type, payload });
      if (sid === activeId.value) {
        if (type === 'pause') { runtime.value.status = 'paused'; draft.value = null; }
        if (res?.pacing && typeof res.pacing === 'object') {
          if (!pendingPacingRollback || pendingPacingRollback.token <= cmd) applyPacing(res.pacing);
        } else if (optimistic && pendingPacingRollback?.token === cmd) {
          pendingPacingRollback = null;
        }
      }
      return res;
    } catch (err) {
      const pending = pendingPacingRollback;
      if (optimistic && sid === activeId.value && canRollbackPacing(pending, cmd, sid, activeId.value, runtime.value.pacing, runtime.value.status)) {
        runtime.value.pacing = pending.pacing;
        runtime.value.status = pending.status;
      }
      if (pending && pending.token === cmd) pendingPacingRollback = null;
      throw err;
    }
  }
  async function refreshPacing() {
    if (!activeId.value) return null;
    const sid = activeId.value;
    const res = await get<any>(`/api/stage/sessions/${encodeURIComponent(sid)}/pacing`);
    if (sid === activeId.value && res?.pacing) applyPacing(res.pacing);
    return res;
  }
  async function updatePacing(data: { tickIntervalSeconds?: number; tickMinutes?: number }) {
    if (!activeId.value) throw new Error('未选择剧情');
    const sid = activeId.value;
    const res = await patch<any>(`/api/stage/sessions/${encodeURIComponent(sid)}/pacing`, data);
    if (sid === activeId.value && res?.pacing) applyPacing(res.pacing);
    return res;
  }
  async function autoStart() { if (!activeId.value) throw new Error('未选择剧情'); return command('auto.start'); }
  async function autoStop() { if (!activeId.value) throw new Error('未选择剧情'); return command('auto.stop'); }
  async function manualTick() { if (!activeId.value) throw new Error('未选择剧情'); return command('tick.manual'); }
  async function act(content: string, interject = false) { return command(interject ? 'player.interject' : 'player.act', { content }); }
  async function pause() { return command('pause'); } async function resume() { return command('resume'); } async function advance() { return command('advance'); } async function skip() { return command('skip'); }

  function startReplay(cursor?: number) { replay.value.active = true; replay.value.cursor = cursor ?? 0; replay.value.maxSeq = lastSeq; draft.value = null; refreshWorld().catch(() => {}); }
  function seekReplay(cursor: number) { replay.value.cursor = Math.max(0, Math.min(lastSeq, Math.round(cursor))); refreshWorld().catch(() => {}); }
  function stepReplay(delta: number) { seekReplay(replay.value.cursor + delta); }
  function stopReplay(refresh = true) { replay.value.active = false; replay.value.cursor = 0; if (refresh) refreshWorld().catch(() => {}); }

  async function forkSession(atSeq?: number, title?: string) { if (!activeId.value) return null; const res = await post<any>(`/api/stage/sessions/${encodeURIComponent(activeId.value)}/fork`, { atSeq, title }); await loadSessions(); await selectSession(res.sessionId); return res; }
  async function exportArchive() { if (!activeId.value) return null; return get<any>(`/api/stage/sessions/${encodeURIComponent(activeId.value)}/archive`); }
  async function importArchive(bundle: any, title?: string) { const res = await post<any>('/api/stage/archive/import', { archive: bundle, title }); await loadSessions(); await selectSession(res.sessionId); return res; }
  async function addMemory(data: any) { if (!activeId.value) return; await post<any>(`/api/stage/sessions/${encodeURIComponent(activeId.value)}/memories`, data); await refreshMemory(); }
  async function retrieveMemory(actorId: string, query: string, topK = 4) { if (!activeId.value) return null; const res = await post<any>(`/api/stage/sessions/${encodeURIComponent(activeId.value)}/memories/retrieve`, { actorId, query, topK }); await refreshMemory(); return res; }
  async function reindexMemory(ids?: string[]) { if (!activeId.value) return; const sid = activeId.value; await post<any>(`/api/stage/sessions/${encodeURIComponent(sid)}/memories/reindex`, ids ? { memoryIds: ids } : {}); if (sid !== activeId.value) return; await Promise.all([refreshMemory(sid), refreshMemoryGraph(sid, memoryGraphQuery.threshold, memoryGraphQuery.limit)]); }
  async function processMemory() { if (!activeId.value) return; await post<any>(`/api/stage/sessions/${encodeURIComponent(activeId.value)}/memories/process`, {}); await refreshMemory(); }
  async function retryMemory() { if (!activeId.value) return; await post<any>(`/api/stage/sessions/${encodeURIComponent(activeId.value)}/memories/retry`, {}); await refreshMemory(); }
  async function updateMemory(id: string, data: any) { if (!activeId.value) return; await patch<any>(`/api/stage/sessions/${encodeURIComponent(activeId.value)}/memories/${encodeURIComponent(id)}`, data); await refreshMemory(); }
  async function submitMedia(data: any) { if (!activeId.value) return null; const res = await post<any>(`/api/stage/sessions/${encodeURIComponent(activeId.value)}/media`, data); await refreshMedia(); return res; }
  async function retryMedia(id: string) { if (!activeId.value) return; await post<any>(`/api/stage/sessions/${encodeURIComponent(activeId.value)}/media/${encodeURIComponent(id)}/retry`, {}); await refreshMedia(); }
  async function cancelMedia(id: string) { if (!activeId.value) return; await post<any>(`/api/stage/sessions/${encodeURIComponent(activeId.value)}/media/${encodeURIComponent(id)}/cancel`, {}); await refreshMedia(); }
  async function setBackground(dataUrl: string, filename: string) {
    const sid = activeId.value; if (!sid) return null;
    const res = await post<any>(`/api/stage/sessions/${encodeURIComponent(sid)}/background`, { dataUrl, filename });
    if (sid === activeId.value && detail.value?.id === sid) detail.value.background = res.background;
    return res.background;
  }
  async function deleteBackground() {
    const sid = activeId.value; if (!sid) return;
    await del(`/api/stage/sessions/${encodeURIComponent(sid)}/background`);
    if (sid === activeId.value && detail.value?.id === sid) detail.value.background = null;
  }

  function resetLocal() { resetMemoryGraph(); disconnect(); stopReplay(false); sessions.value = []; activeId.value = ''; detail.value = null; events.value = []; draft.value = null; calls.value = []; world.value = null; memory.value = { items: [], stats: {}, traces: [] }; media.value = { items: [], stats: {} }; costs.value = null; lastSeq = 0; runtime.value.pacing = defaultPacing(); runtime.value.status = 'waiting_player'; runtime.value.error = ''; }

  return { sessions, activeId, detail, events, draft, calls, world, memory, memoryGraph, memoryGraphLoading, memoryGraphError, media, costs, runtime, connection, errorText, replay, activeSummary, visibleEvents, liveDraft, timeline, worldCharacters, relationships, plots, schedules, liveVisible, loadSessions, selectSession, enterView, leaveView, createSession, deleteSession, command, refreshPacing, updatePacing, autoStart, autoStop, manualTick, act, pause, resume, advance, skip, startReplay, seekReplay, stepReplay, stopReplay, forkSession, exportArchive, importArchive, refreshAllExtras, refreshWorld, refreshMemory, refreshMemoryGraph, toggleMemoryEmbeddingPaused, refreshMedia, refreshCalls, refreshCosts, addMemory, retrieveMemory, reindexMemory, processMemory, retryMemory, updateMemory, submitMedia, retryMedia, cancelMedia, setBackground, deleteBackground, resetLocal };
});
