import { defineStore } from 'pinia';
import { ref } from 'vue';
import { get, patch, post } from '../services/api';
import { useSessionStore } from './session';

export interface ChatMediaJob {
  id: string; sessionId: string; messageId?: string | null; kind: 'image' | 'tts' | 'stt'; status: 'pending' | 'generating' | 'ready' | 'failed' | 'cancelled';
  configId?: string | null; configName?: string; model?: string; prompt?: string; attempts: number; maxAttempts: number; error?: string;
  mime?: string; filename?: string; hasOutput?: boolean; transcript?: string; result?: any; contentUrl?: string; createdAt?: string; updatedAt?: string; completedAt?: string | null;
  turnId?: string | null; placement?: Record<string, any> | null;
}
/** An inline media placement produced by the backend for a message or pending reply turn. */
export interface ChatMediaBlock {
  id: string; jobId?: string | null; triggerMessageId?: string | null; targetMessageId?: string | null; turnId?: string | null;
  kind: 'image' | 'tts' | 'stt' | 'audio' | string; ownerType?: string | null; ownerId?: string | null; targetCharacterId?: string | null;
  slot?: string | null; anchor?: string | null; caption?: string | null; alt?: string | null; order?: number | null;
  status: string; error?: string | null; mime?: string | null; contentUrl?: string | null; source?: string | null; automation?: string | null;
}
type Kind = 'image' | 'tts' | 'stt';
type Bindings = Record<Kind, string | null>;
const PENDING = ['pending', 'generating', 'queued'];

function normalizeBlock(raw: any): ChatMediaBlock {
  return {
    ...raw,
    id: String(raw?.id ?? raw?.jobId ?? ''),
    jobId: raw?.jobId ?? null,
    kind: String(raw?.kind || '').toLowerCase(),
    status: String(raw?.status || 'pending').toLowerCase(),
    order: Number.isFinite(Number(raw?.order)) ? Number(raw.order) : 0,
  };
}

export const useChatMediaStore = defineStore('chatMedia', () => {
  const jobs = ref<ChatMediaJob[]>([]);
  const blocks = ref<ChatMediaBlock[]>([]);
  const bindings = ref<Bindings>({ image: null, tts: null, stt: null });
  const options = ref<Record<Kind, { id: string; name: string; kind: Kind; valid: boolean }[]>>({ image: [], tts: [], stt: [] });
  const tools = ref({ enabled: false, plannerConfigId: null as string | null });
  const planners = ref<{ id: string; name: string; valid: boolean }[]>([]);
  const automation = ref({ autoIllustrate: false, autoNarrate: false, voiceAutoSend: false, maxAutoImagesPerSession: 6, maxAutoSpeechPerSession: 20, autoImageMinIntervalSeconds: 30 });
  const loading = ref(false);
  const error = ref('');
  let timer: ReturnType<typeof setTimeout> | null = null;
  let token = 0;
  let loadedFor = '';
  function stopPolling() { if (timer) { clearTimeout(timer); timer = null; } }
  function hasPending() {
    return jobs.value.some((j) => PENDING.includes(j.status)) || blocks.value.some((b) => PENDING.includes(b.status));
  }
  function schedule(sid: string) {
    stopPolling();
    if (!hasPending()) return;
    timer = setTimeout(() => { refresh(sid, true).catch(() => {}); }, 650);
  }
  async function refresh(sid = useSessionStore().activeId || '', silent = false) {
    if (!sid) { jobs.value = []; blocks.value = []; loadedFor = ''; stopPolling(); return []; }
    const mine = ++token;
    if (!silent) loading.value = true;
    try {
      const res = await get<{ items: ChatMediaJob[]; blocks?: ChatMediaBlock[] }>(`/api/chat/media?sessionId=${encodeURIComponent(sid)}`);
      if (mine === token && sid === (useSessionStore().activeId || '')) {
        jobs.value = res.items || [];
        blocks.value = Array.isArray(res.blocks) ? res.blocks.map(normalizeBlock) : [];
        loadedFor = sid;
        error.value = '';
      }
    } catch (err) { if (mine === token) error.value = err instanceof Error ? err.message : String(err); }
    finally { if (mine === token) loading.value = false; }
    schedule(sid);
    return jobs.value;
  }
  async function loadSettings() {
    try {
      const res = await get<{ bindings: Bindings; options: Record<Kind, any[]>; tools?: any; planners?: any[]; automation?: any }>('/api/chat/media/settings');
      bindings.value = { image: res.bindings.image || null, tts: res.bindings.tts || null, stt: res.bindings.stt || null };
      options.value = { image: res.options.image || [], tts: res.options.tts || [], stt: res.options.stt || [] };
      tools.value = { enabled: !!res.tools?.enabled, plannerConfigId: res.tools?.plannerConfigId || null }; planners.value = res.planners || []; automation.value = { ...automation.value, ...(res.automation || {}) };
    } catch (err) { error.value = err instanceof Error ? err.message : String(err); }
  }
  async function saveBindings(next: Bindings) {
    await patch('/api/settings', { chatMedia: { imageConfigId: next.image, ttsConfigId: next.tts, sttConfigId: next.stt } });
    bindings.value = { ...next };
  }
  async function saveTools(next: { enabled: boolean; plannerConfigId: string | null }) {
    await patch('/api/settings', { chatTools: { enabled: !!next.enabled, plannerConfigId: next.plannerConfigId || null } });
    tools.value = { enabled: !!next.enabled, plannerConfigId: next.plannerConfigId || null };
  }
  async function saveAutomation(next: Partial<typeof automation.value>) {
    await patch('/api/settings', { chatAutomation: { ...next } }); automation.value = { ...automation.value, ...next };
  }
  async function submit(payload: Record<string, any>) {
    const sid = payload.sessionId || useSessionStore().activeId || '';
    if (!sid) throw new Error('请先选择会话');
    const res = await post<{ job: ChatMediaJob; block?: ChatMediaBlock }>('/api/chat/media', { ...payload, sessionId: sid });
    if (sid === (useSessionStore().activeId || '')) {
      jobs.value = [res.job, ...jobs.value.filter((j) => j.id !== res.job.id)];
      // Pull the freshly created inline block so pending placeholders show inside the reply immediately.
      await refresh(sid, true).catch(() => {});
      schedule(sid);
    }
    return res.job;
  }
  async function retryJob(id: string) { const sid = useSessionStore().activeId || ''; await post(`/api/chat/media/${encodeURIComponent(id)}/retry`, {}); if (sid) await refresh(sid, true); }
  async function cancelJob(id: string) { const sid = useSessionStore().activeId || ''; await post(`/api/chat/media/${encodeURIComponent(id)}/cancel`, {}); if (sid) await refresh(sid, true); }
  async function ensureSession() {
    const sid = useSessionStore().activeId || '';
    if (!sid) { jobs.value = []; blocks.value = []; loadedFor = ''; stopPolling(); return; }
    if (loadedFor !== sid) {
      jobs.value = []; blocks.value = [];
      await Promise.all([refresh(sid), loadSettings()]);
    } else {
      await refresh(sid, true);
    }
  }
  return { jobs, blocks, bindings, options, tools, planners, automation, loading, error, refresh, loadSettings, saveBindings, saveTools, saveAutomation, submit, retryJob, cancelJob, ensureSession, stopPolling };
});
