<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useChatStore } from '../../stores/chat';
import { useChatMediaStore } from '../../stores/chatMedia';
import { useChatOptionsStore } from '../../stores/chatOptions';
import { useSessionStore } from '../../stores/session';
import { useSettingsStore } from '../../stores/settings';
import { useToastStore } from '../../stores/toast';

const chat = useChatStore();
const replyOptions = useChatOptionsStore();
const media = useChatMediaStore();
const session = useSessionStore();
const settings = useSettingsStore();
const toast = useToastStore();
const count = computed(() => chat.contextData?.total ?? 0);
const windowSize = computed(() => chat.contextData?.window ?? 8192);
const canSend = computed(() => !!chat.composer.trim() && !chat.isBusy && !!chat.contextData?.resolvedConfig && !!(chat.contextData?.configId || chat.contextData?.directProviderId));
const drawCommand = computed(() => /^\/画(?:\s|$)/.test(chat.composer.trim()));

const composerRoot = ref<HTMLElement | null>(null);
let composerResizeObserver: ResizeObserver | null = null;
const phoneComposer = ref(false);
let phoneComposerQuery: MediaQueryList | null = null;
function syncPhoneComposer(e?: MediaQueryListEvent) { phoneComposer.value = e ? e.matches : !!phoneComposerQuery?.matches; }
function publishComposerHeight() {
  const height = composerRoot.value?.getBoundingClientRect().height || 0;
  if (height > 0) document.documentElement.style.setProperty('--v-composer-height', `${Math.round(height)}px`);
}
onMounted(() => {
  phoneComposerQuery = window.matchMedia('(max-width: 599.98px)'); syncPhoneComposer(); phoneComposerQuery.addEventListener('change', syncPhoneComposer);
  publishComposerHeight();
  if (typeof ResizeObserver !== 'undefined' && composerRoot.value) {
    composerResizeObserver = new ResizeObserver(publishComposerHeight);
    composerResizeObserver.observe(composerRoot.value);
  }
});

const composerInput = ref<HTMLTextAreaElement | null>(null);
const audioInput = ref<HTMLInputElement | null>(null);
const caretPos = ref<number | null>(null);
const recording = ref(false);
const recordingElapsed = ref(0);
const recorder = ref<MediaRecorder | null>(null);
const micStream = ref<MediaStream | null>(null);
let recordingTimer: ReturnType<typeof setInterval> | null = null;
let alive = true;
let micRequestSeq = 0;
let pendingMicToken = 0;
let cancelActiveRecording: (() => void) | null = null;

const uploadingAudio = ref(0);
const pendingTranscripts = new Set<string>();
const autoSendCountdown = ref(0);
const autoSendText = ref('');
let autoSendTimer: ReturnType<typeof setInterval> | null = null;
const sttProcessing = computed(() => (media.jobs || []).some((j) => j.kind === 'stt' && ['pending', 'generating', 'queued'].includes(String(j.status).toLowerCase())));
const sttBusy = computed(() => uploadingAudio.value > 0 || sttProcessing.value);
const hasSttBinding = computed(() => !!media.bindings.stt && media.options.stt.some((c) => c.id === media.bindings.stt));

function fmtElapsed(seconds: number) {
  const safe = Math.max(0, Math.floor(seconds));
  return String(Math.floor(safe / 60)).padStart(2, '0') + ':' + String(safe % 60).padStart(2, '0');
}
function rememberCaret() {
  const el = composerInput.value;
  if (el && typeof el.selectionStart === 'number') caretPos.value = el.selectionStart;
}
function clearRecordingTimer() { if (recordingTimer) { clearInterval(recordingTimer); recordingTimer = null; } }

function cancelAutoSend(notify = false) {
  if (autoSendTimer) { clearInterval(autoSendTimer); autoSendTimer = null; }
  autoSendCountdown.value = 0; autoSendText.value = '';
  if (notify) toast.notify('已取消自动发送');
}
function insertAtCaret(text: string) {
  const current = chat.composer;
  const pos = caretPos.value == null ? current.length : Math.min(Math.max(caretPos.value, 0), current.length);
  const before = current.slice(0, pos);
  const after = current.slice(pos);
  // True inline insertion is exact; appending at the end keeps the historical single-space separation.
  const inserted = !after && before && !/\s$/.test(before) ? ' ' + text : text;
  chat.composer = before + inserted + after;
  const nextPos = before.length + inserted.length;
  caretPos.value = nextPos;
  void nextTick(() => {
    const el = composerInput.value;
    if (el && document.activeElement === el) el.setSelectionRange(nextPos, nextPos);
  });
}
function appendTranscript(text: string) {
  const clean = text.trim();
  if (!clean) return;
  cancelAutoSend(false);
  if (media.automation.voiceAutoSend) {
    // Auto-send keeps its original semantics: the confirmed transcript replaces the draft and is sent only if untouched.
    chat.composer = clean;
    caretPos.value = clean.length;
    const snapshot = clean;
    autoSendText.value = snapshot;
    autoSendCountdown.value = 3;
    toast.notify('3 秒后发送 · 编辑即取消', { kind: 'info', ms: 3300, actionLabel: '取消', action: () => cancelAutoSend(true) });
    autoSendTimer = setInterval(() => {
      autoSendCountdown.value -= 1;
      if (autoSendCountdown.value > 0) return;
      const shouldSend = chat.composer.trim() === snapshot.trim() && !!session.activeId;
      cancelAutoSend(false);
      if (shouldSend) void chat.sendMessage();
    }, 1000);
    return;
  }
  insertAtCaret(clean);
  toast.notify('已转写到输入框');
}
watch(() => chat.composer, (value) => {
  if (autoSendTimer && value.trim() !== autoSendText.value.trim()) cancelAutoSend(false);
});
watch(() => media.automation.voiceAutoSend, (enabled) => {
  if (!enabled && autoSendTimer) cancelAutoSend(false);
});

function manualSend() {
  if (autoSendTimer) cancelAutoSend(false);
  void chat.sendMessage();
}
function chooseReplyOption(text: string) {
  if (!text) return;
  cancelAutoSend(false);
  chat.composer = text;
  replyOptions.clear();
  void nextTick(() => {
    const el = composerInput.value;
    if (!el) return;
    el.focus();
    el.setSelectionRange(text.length, text.length);
  });
}
function refreshReplyOptions() {
  const list = session.messages;
  const last = list[list.length - 1];
  const ctx = chat.contextData;
  const sid = session.activeId;
  if (!sid || !last || last.role !== 'assistant' || !ctx || ctx.sessionId !== sid) return;
  const route = ctx.configId ? { configId: ctx.configId } : { directProviderId: ctx.directProviderId, presetId: ctx.presetId || null };
  void replyOptions.load(sid, last.id, route, `${last.updatedAt || ''}|${last.activeSwipe}`, true).catch(() => {});
}

function stopRecordingTracks(stream: MediaStream | null) {
  stream?.getTracks().forEach((t) => t.stop());
}
function clearRecordingUi() {
  clearRecordingTimer();
  recording.value = false;
  recordingElapsed.value = 0;
}
/** Cancel an in-flight permission request or active capture without uploading its bytes. */
function discardRecording() {
  micRequestSeq += 1;
  pendingMicToken = 0;
  const cancel = cancelActiveRecording;
  cancelActiveRecording = null;
  cancel?.();
  clearRecordingUi();
}
/** User stop: finalize this capture so its onstop uploads against the captured origin. */
function stopMic() {
  clearRecordingTimer();
  const rec = recorder.value;
  recording.value = false;
  if (rec && rec.state !== 'inactive') {
    try { rec.stop(); } catch { /* onstop/onerror performs cleanup */ }
  } else {
    cancelActiveRecording?.();
    cancelActiveRecording = null;
  }
}
async function toggleRecording() {
  if (recording.value) { stopMic(); return; }
  if (pendingMicToken) { discardRecording(); return; }
  if (!hasSttBinding.value) {
    toast.notify('请先绑定语音转文字模型', { kind: 'error' });
    void chat.openMediaSettings();
    return;
  }
  const request = ++micRequestSeq;
  pendingMicToken = request;
  const originSid = session.activeId || '';
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    if (!alive || request !== pendingMicToken || request !== micRequestSeq) {
      stopRecordingTracks(stream);
      return;
    }
    pendingMicToken = 0;
    const rec = new MediaRecorder(stream, { ...(MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? { mimeType: 'audio/webm;codecs=opus' } : {}) });
    const chunks: BlobPart[] = [];
    let failed = false;
    let cancelled = false;
    rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    rec.onstop = () => {
      stopRecordingTracks(stream);
      if (micStream.value === stream) micStream.value = null;
      if (recorder.value === rec) {
        recorder.value = null;
        cancelActiveRecording = null;
        clearRecordingUi();
      }
      if (cancelled || failed || !alive) return;
      const mime = (rec.mimeType || 'audio/webm').split(';')[0];
      const blob = new Blob(chunks, { type: mime || 'audio/webm' });
      void uploadAudio(blob, mime, 'recorded.' + (mime.includes('ogg') ? 'ogg' : mime.includes('mp4') ? 'm4a' : 'webm'), originSid);
    };
    rec.onerror = () => {
      failed = true;
      stopRecordingTracks(stream);
      if (micStream.value === stream) micStream.value = null;
      if (recorder.value === rec) {
        recorder.value = null;
        cancelActiveRecording = null;
        clearRecordingUi();
        if (alive && !cancelled) toast.notify('录音失败，请检查麦克风权限', { kind: 'error' });
      }
    };
    cancelActiveRecording = () => {
      cancelled = true;
      stopRecordingTracks(stream);
      if (micStream.value === stream) micStream.value = null;
      if (recorder.value === rec) recorder.value = null;
      if (rec.state !== 'inactive') { try { rec.stop(); } catch { /* already stopped */ } }
    };
    micStream.value = stream;
    recorder.value = rec;
    recording.value = true;
    recordingElapsed.value = 0;
    rec.start();
    const startedAt = Date.now();
    clearRecordingTimer();
    recordingTimer = setInterval(() => { if (recording.value) recordingElapsed.value = Math.floor((Date.now() - startedAt) / 1000); }, 250);
  } catch {
    if (request === pendingMicToken) {
      pendingMicToken = 0;
      if (alive) toast.notify('无法访问麦克风，可上传音频', { kind: 'error' });
    }
  }
}
function blobToDataUrl(blob: Blob) {
  return new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result || ''));
    r.onerror = () => reject(new Error('读取录音失败'));
    r.readAsDataURL(blob);
  });
}
async function uploadAudio(blob: Blob, mime: string, filename: string, sid?: string) {
  if (!blob.size) { toast.notify('录音内容为空', { kind: 'error' }); return; }
  if (blob.size > 24 * 1024 * 1024) { toast.notify('录音文件不能超过 24 MB', { kind: 'error' }); return; }
  if (!hasSttBinding.value) {
    toast.notify('请先绑定语音转文字模型', { kind: 'error' });
    void chat.openMediaSettings();
    return;
  }
  uploadingAudio.value += 1;
  try {
    const audioBase64 = await blobToDataUrl(blob);
    const job = await media.submit({ kind: 'stt', audioBase64, mimeType: mime, filename, ...(sid ? { sessionId: sid } : {}) });
    pendingTranscripts.add(job.id);
    if (!job.sessionId || job.sessionId === session.activeId) toast.notify('正在转写');
  } catch (err) {
    toast.notify('上传录音失败：' + (err instanceof Error ? err.message : String(err)), { kind: 'error' });
  } finally { uploadingAudio.value = Math.max(0, uploadingAudio.value - 1); }
}
function pickAudio() {
  if (!hasSttBinding.value) {
    toast.notify('请先绑定语音转文字模型', { kind: 'error' });
    void chat.openMediaSettings();
    return;
  }
  audioInput.value?.click();
}
async function onAudioPicked(e: Event) {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;
  if (!file.type.startsWith('audio/') && file.type !== 'video/webm') { toast.notify('请选择音频文件', { kind: 'error' }); return; }
  await uploadAudio(file, file.type.split(';')[0] || 'audio/webm', file.name);
}

watch(() => session.activeId, () => {
  pendingTranscripts.clear();
  cancelAutoSend(false);
  discardRecording();
  void media.ensureSession().catch(() => {});
}, { immediate: true });
watch(() => media.jobs, (list) => {
  const activeSid = session.activeId;
  for (const job of list || []) {
    if (job.kind !== 'stt') continue;
    const status = String(job.status || '').toLowerCase();
    if (['pending', 'generating', 'queued'].includes(status)) { pendingTranscripts.add(job.id); continue; }
    if (!pendingTranscripts.has(job.id)) continue;
    if (status === 'ready') {
      pendingTranscripts.delete(job.id);
      if (job.sessionId === activeSid && job.transcript) appendTranscript(job.transcript);
    } else if (status === 'failed' || status === 'cancelled') {
      pendingTranscripts.delete(job.id);
      if (status === 'failed' && job.sessionId === activeSid) toast.notify('语音转写失败：' + (job.error || '未知错误'), { kind: 'error', ms: 5500 });
    }
  }
}, { deep: true });
onBeforeUnmount(() => {
  phoneComposerQuery?.removeEventListener('change', syncPhoneComposer); phoneComposerQuery = null;
  alive = false;
  composerResizeObserver?.disconnect();
  composerResizeObserver = null;
  document.documentElement.style.removeProperty('--v-composer-height');
  discardRecording();
  cancelAutoSend(false);
  media.stopPolling();
});
</script>

<template>
  <section ref="composerRoot" class="v-composer" aria-label="消息输入">
    <div v-if="chat.error" class="composer-warning" role="alert">
      <span>{{ chat.error }}</span>
      <button class="icon-btn xs" type="button" aria-label="关闭错误" @click="chat.error = ''">×</button>
    </div>
    <div v-if="chat.authorNoteOn" class="v-author-note">
      <label for="author-note-input">作者注</label>
      <input id="author-note-input" v-model="chat.authorNote" class="input" type="text" placeholder="本轮有效，不计入正文" />
    </div>
    <div v-if="settings.prefs.replyOptions && (replyOptions.loading || replyOptions.options.length || replyOptions.error)" class="v-reply-options" data-testid="reply-options" aria-label="回复选项">
      <span class="v-reply-options-label">回复选项</span>
      <div v-if="replyOptions.loading" class="v-reply-options-status" role="status"><i class="v-reply-spinner" aria-hidden="true"></i>正在想怎么接…</div>
      <div v-else-if="replyOptions.error" class="v-reply-options-status is-error" role="alert"><span>选项生成失败</span><button type="button" class="v-reply-options-retry" @click="refreshReplyOptions">重试</button></div>
      <div v-else class="v-reply-options-list">
        <button v-for="(option, index) in replyOptions.options" :key="index" type="button" class="v-reply-option" :data-testid="`reply-option-${index}`" :title="option" @click="chooseReplyOption(option)">{{ option }}</button>
      </div>
      <span class="v-reply-options-spacer"></span>
      <button v-if="!replyOptions.loading && replyOptions.options.length" type="button" class="v-reply-options-icon" data-testid="reply-options-refresh" title="换一批" aria-label="换一批回复选项" @click="refreshReplyOptions">↻</button>
      <button type="button" class="v-reply-options-icon" data-testid="reply-options-dismiss" title="收起选项" aria-label="收起回复选项" @click="replyOptions.clear()">×</button>
    </div>
    <div class="v-composer-inner">
      <div class="v-composer-entry">
      <textarea
        id="composer-input"
        ref="composerInput"
        v-model="chat.composer"
        class="v-composer-textarea"
        rows="2"
        :placeholder="phoneComposer ? '说点什么…' : undefined"
        aria-description="输入 /画 加画面描述可在回复内嵌生图"
        spellcheck="false"
        @select="rememberCaret"
        @click="rememberCaret"
        @keyup="rememberCaret"
        @input="rememberCaret"
        @keydown.enter.exact.prevent="manualSend"
      ></textarea>
      <div class="v-composer-send-slot">
        <button v-if="chat.isStreaming" id="stop-btn" class="btn btn-secondary btn-sm" type="button" @click="chat.stopGeneration()">停止生成</button>
        <button v-else id="send-btn" class="btn btn-primary btn-sm send-btn" type="button" :disabled="!canSend" @click="manualSend">发送</button>
      </div>
      </div>

      <div v-if="recording || (!recording && sttBusy) || autoSendCountdown > 0 || drawCommand" class="v-composer-voicebar">
        <span v-if="recording" class="v-voice-chip is-recording" data-testid="voice-recording-state" role="status">
          <i class="v-voice-rec-dot" aria-hidden="true"></i>
          <span>录音中</span>
          <b class="mono">{{ fmtElapsed(recordingElapsed) }}</b>
          <button type="button" class="v-voice-chip-action" data-action="media-record-stop" @click="toggleRecording">停止并转写</button>
        </span>
        <span v-else-if="sttBusy" class="v-voice-chip is-processing" data-testid="voice-transcribing-state" role="status">
          <i class="v-voice-spinner" aria-hidden="true"></i>
          <span>正在转写语音…</span>
        </span>
        <span v-if="autoSendCountdown > 0" class="v-voice-chip is-countdown" data-testid="voice-autosend-countdown" role="status">
          <span>转写完成，<b>{{ autoSendCountdown }}</b> 秒后自动发送</span>
          <button type="button" class="v-voice-chip-action" data-action="voice-autosend-cancel" @click="cancelAutoSend(true)">取消发送</button>
        </span>
        <span v-if="drawCommand" class="v-voice-chip is-hint" data-testid="composer-draw-hint">
          <span>/画 · 生图将嵌入本轮回复</span>
        </span>
      </div>

      <div class="v-composer-tools">
        <button class="v-text-btn v-composer-desktop-tool" type="button" :class="{ 'is-active': chat.authorNoteOn }" @click="chat.authorNoteOn = !chat.authorNoteOn">作者注</button>
        <button class="v-text-btn v-composer-desktop-tool" type="button" @click="chat.inspectorOpen = !chat.inspectorOpen">上下文</button>
        <details class="v-composer-fold">
          <summary class="v-composer-icon-btn v-composer-fold-toggle" title="写作工具" aria-label="展开作者注与上下文工具">
            <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 20h4L19 9l-4-4L4 16v4Z"/><path d="m13.5 6.5 4 4"/></svg>
          </summary>
          <div class="v-composer-fold-tray" role="group" aria-label="写作工具">
            <button class="v-composer-icon-btn" type="button" :class="{ 'is-active': chat.authorNoteOn }" data-testid="composer-author-tool" aria-label="作者注" title="作者注" :aria-pressed="chat.authorNoteOn" @click="chat.authorNoteOn = !chat.authorNoteOn">
              <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L8 18l-4 1 1-4Z"/></svg>
            </button>
            <button class="v-composer-icon-btn" type="button" :class="{ 'is-active': chat.inspectorOpen && !chat.fullscreen }" data-testid="composer-context-tool" aria-label="上下文" title="上下文" :aria-pressed="chat.inspectorOpen && !chat.fullscreen" @click="chat.inspectorOpen = !chat.inspectorOpen">
              <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/></svg>
            </button>
          </div>
        </details>
        <span class="v-composer-media-tools" role="group" aria-label="语音与媒体">
          <button
            type="button"
            class="v-composer-icon-btn"
            :class="{ 'is-recording': recording }"
            data-action="media-record-toggle"
            data-testid="composer-mic-btn"
            :aria-label="recording ? '停止录音并转写' : '录音转文字'"
            :aria-pressed="recording"
            :title="recording ? '停止并转写' : '录音转文字'"
            @click="toggleRecording"
          >
            <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3" /><path d="M5.5 11a6.5 6.5 0 0 0 13 0" /><path d="M12 17.5V21" /><path d="M8.5 21h7" /></svg>
          </button>
          <button
            type="button"
            class="v-composer-icon-btn"
            data-action="media-audio-upload"
            data-testid="composer-audio-upload-btn"
            aria-label="上传音频转文字"
            title="上传音频转文字"
            @click="pickAudio"
          >
            <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20.5 11.5 12 20a6 6 0 0 1-8.5-8.5l8-8a4 4 0 0 1 5.7 5.7l-8 8a2 2 0 0 1-2.8-2.8l7.4-7.4" /></svg>
          </button>
        </span>
        <span class="mono dim v-context-count">≈ {{ count ? count.toLocaleString() : '—' }} / {{ windowSize.toLocaleString() }} tokens</span>
        <span v-if="!chat.contextData?.resolvedConfig || !(chat.contextData?.configId || chat.contextData?.directProviderId)" class="foot-note v-composer-off">当前会话未选择可用模型或配置</span>
        <span class="v-composer-spacer"></span>
      </div>
      <input ref="audioInput" type="file" accept="audio/*,video/webm" hidden data-testid="chat-media-audio-file" @change="onAudioPicked" />
    </div>
  </section>
</template>

<style scoped>
.v-reply-options{width:100%;max-width:980px;margin:0 auto 6px;display:flex;align-items:center;gap:6px;min-height:28px;flex-wrap:wrap;flex:none}
.v-reply-options-label{flex:none;font-size:10px;letter-spacing:.08em;color:var(--text-3);white-space:nowrap}
.v-reply-options-list{display:flex;align-items:center;flex-wrap:wrap;gap:5px;min-width:0;flex:1}
.v-reply-option{display:inline-block;max-width:min(240px,100%);height:26px;padding:0 10px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;border:1px solid var(--line-2);border-radius:999px;background:rgba(var(--canvas-rgb),.62);color:var(--text);font-size:11px;line-height:24px;cursor:pointer;transition:border-color .15s ease,color .15s ease,background .15s ease}
.v-reply-option:hover{border-color:var(--accent);color:var(--text-strong);background:var(--surface-raised)}
.v-reply-option:focus-visible,.v-reply-options-icon:focus-visible,.v-reply-options-retry:focus-visible{outline:2px solid var(--accent);outline-offset:1px}
.v-reply-options-status{display:inline-flex;align-items:center;gap:6px;font-size:10.5px;color:var(--text-3);padding:3px 0}
.v-reply-options-status.is-error{color:var(--danger-text)}
.v-reply-spinner{display:inline-block;width:11px;height:11px;border:1.5px solid rgba(230,160,105,.25);border-top-color:var(--accent-hover);border-radius:50%;animation:vComposerSpin .8s linear infinite}
.v-reply-options-retry{height:24px;padding:0 8px;border:1px solid var(--line-2);border-radius:999px;background:transparent;color:var(--text-2);font-size:10px;cursor:pointer}
.v-reply-options-spacer{flex:none;width:0}
.v-reply-options-icon{flex:none;display:inline-grid;place-items:center;width:24px;height:24px;padding:0;border:1px solid transparent;border-radius:50%;background:transparent;color:var(--text-3);font-size:14px;line-height:1;cursor:pointer}
.v-reply-options-icon:hover{color:var(--text-strong);border-color:var(--line);background:var(--surface-raised)}
.v-composer-media-tools{display:inline-flex;align-items:center;gap:1px;margin-left:1px;padding-left:4px;border-left:1px solid var(--line)}
.v-composer-icon-btn{display:inline-grid;place-items:center;width:28px;height:26px;padding:0;border:1px solid transparent;border-radius:8px;background:transparent;color:var(--text-2);cursor:pointer;transition:color .15s ease,background .15s ease,border-color .15s ease}
.v-composer-entry,.v-composer-send-slot{display:contents}
.v-composer-fold{display:none}
.v-composer-icon-btn:hover{color:var(--accent-hover);background:var(--surface-raised);border-color:var(--line)}
.v-composer-icon-btn.is-active{color:var(--accent-hover);background:var(--accent-wash);border-color:var(--line-2)}
.v-composer-icon-btn:active{transform:translateY(1px)}
.v-composer-icon-btn:focus-visible{outline:2px solid var(--accent);outline-offset:1px}
.v-composer-icon-btn.is-recording{color:#f2b3a8;background:rgba(192,62,53,.16);border-color:rgba(225,138,128,.45);animation:vComposerMicPulse 1.35s ease-in-out infinite}
.v-composer-voicebar{display:flex;align-items:center;flex-wrap:wrap;gap:6px;padding:1px 0 5px}
.v-voice-chip{display:inline-flex;align-items:center;gap:6px;min-height:24px;padding:2px 8px;border:1px solid var(--line);border-radius:999px;background:var(--surface-raised);color:var(--text-2);font-size:10.5px;line-height:1.45;box-sizing:border-box}
.v-voice-chip b{color:var(--text-strong);font-weight:600;font-variant-numeric:tabular-nums}
.v-voice-chip.is-recording{border-color:rgba(225,138,128,.38);background:rgba(192,62,53,.12);color:#f0b8ad}
.v-voice-chip.is-recording b{color:#ffd9cf}
.v-voice-chip.is-processing{color:var(--text-2)}
.v-voice-chip.is-countdown{border-color:rgba(226,143,87,.38);background:rgba(218,112,44,.1);color:var(--accent-hover)}
.v-voice-chip.is-countdown b{color:var(--text-strong)}
.v-voice-chip.is-hint{border-style:dashed;color:var(--text-3);background:transparent}
.v-voice-chip-action{display:inline-flex;align-items:center;margin-left:2px;padding:1px 7px;border:1px solid currentColor;border-radius:999px;background:transparent;color:inherit;font:inherit;font-size:10px;line-height:1.5;cursor:pointer;opacity:.86}
.v-voice-chip-action:hover{opacity:1;background:rgba(255,255,255,.07)}
.v-voice-chip-action:focus-visible{outline:2px solid var(--accent);outline-offset:1px}
.v-voice-rec-dot{flex:none;width:7px;height:7px;border-radius:50%;background:#e57e70;animation:vComposerRecPulse 1.25s ease-out infinite}
.v-voice-spinner{flex:none;width:12px;height:12px;border:1.5px solid rgba(230,160,105,.25);border-top-color:var(--accent-hover);border-radius:50%;animation:vComposerSpin .8s linear infinite}
@keyframes vComposerSpin{to{transform:rotate(360deg)}}
@keyframes vComposerRecPulse{0%{box-shadow:0 0 0 0 rgba(229,126,112,.5)}70%{box-shadow:0 0 0 5px rgba(229,126,112,0)}100%{box-shadow:0 0 0 0 rgba(229,126,112,0)}}
@keyframes vComposerMicPulse{0%,100%{box-shadow:0 0 0 0 rgba(225,138,128,0)}50%{box-shadow:0 0 0 3px rgba(225,138,128,.14)}}
@media(max-width:640px){.v-voice-chip{font-size:10px}.v-composer-media-tools{padding-left:2px}}
@media(max-width:760px){
  .v-composer-icon-btn{width:44px;height:44px;border-radius:10px}
  .v-composer-media-tools{gap:2px;padding-left:4px}
  .v-composer-textarea{font-size:16px;line-height:1.6}
  .v-author-note .input{height:44px;font-size:16px}
  .v-voice-chip-action{min-height:32px;padding:3px 10px}
  .v-reply-options{margin-bottom:4px;gap:4px}.v-reply-options-label{display:none}.v-reply-options-list{display:grid;grid-template-columns:1fr 1fr;gap:4px;flex-basis:100%}.v-reply-option{height:32px;line-height:30px;max-width:none;font-size:11px;padding:0 8px}.v-reply-options-icon{width:32px;height:32px}.v-reply-options-spacer{display:none}
}
/* Phones (<600px): one horizontally scrollable row of 44px chips with ellipsis, controls always visible beside it. */
@media(max-width:599.98px){
  .v-reply-options{margin:0 auto 4px;gap:4px;min-height:0;flex-wrap:nowrap;align-items:center}
  .v-reply-options-label{display:none}
  .v-reply-options-list{display:flex;flex-wrap:nowrap;align-items:center;gap:6px;flex:1 1 0;min-width:0;overflow-x:auto;overflow-y:hidden;padding:0 0 1px;scrollbar-width:none;-webkit-overflow-scrolling:touch;overscroll-behavior-x:contain}
  .v-reply-options-list::-webkit-scrollbar{display:none}
  .v-reply-option{display:block;flex:0 0 auto;height:44px;min-height:44px;max-width:min(216px,62vw);padding:0 12px;line-height:42px;font-size:12px;text-align:left;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .v-reply-options-status{min-width:0;min-height:44px;padding:0;font-size:11px}
  .v-reply-options-retry{height:44px;min-height:44px;padding:0 12px;font-size:11px}
  .v-reply-options-spacer{display:none}
  .v-reply-options-icon{width:44px;height:44px;font-size:16px}
  /* Phone composer: one compact icon row; author note and context live in a folded tray. */
  .v-composer-desktop-tool{display:none !important}
  .v-context-count{display:none}
  .v-composer-tools{flex-wrap:nowrap;gap:2px;padding-top:0;min-height:44px}
  .v-composer-icon-btn{width:44px;height:44px;min-width:44px;border-radius:10px}
  .v-composer-fold{display:block;position:relative;flex:none}
  .v-composer-fold-toggle,.v-composer-icon-btn,.v-composer-send-slot .btn{-webkit-tap-highlight-color:transparent}
  .v-composer-fold-toggle{list-style:none;cursor:pointer}
  .v-composer-fold-toggle::-webkit-details-marker{display:none}
  .v-composer-fold-toggle::marker{content:''}
  .v-composer-fold[open] .v-composer-fold-toggle{color:var(--accent-hover);background:var(--accent-wash);border-color:var(--line-2)}
  .v-composer-fold:not([open]) .v-composer-fold-tray{display:none}
  .v-composer-fold[open] .v-composer-fold-tray{position:absolute;left:0;bottom:calc(100% + 7px);z-index:20;display:flex;align-items:center;gap:4px;padding:5px;border:1px solid var(--line-2);border-radius:12px;background:var(--surface-panel);box-shadow:0 10px 26px rgba(0,0,0,.48)}
  .v-composer-fold-tray .v-composer-icon-btn{border-radius:9px}
  .v-composer-media-tools{margin-left:0;padding-left:2px;gap:0}
  .v-composer-spacer{flex:1 1 auto}
  .v-composer-tools .send-btn,.v-composer-tools #stop-btn{min-width:68px;min-height:44px;height:44px;padding:0 12px}
  .v-composer-entry{display:flex;align-items:flex-end;gap:6px}
  .v-composer-send-slot{display:flex;align-items:flex-end;flex:none}
  .v-composer-textarea{flex:1 1 0;min-width:0;min-height:46px;padding:10px 4px 8px;max-height:140px}
  .v-composer-textarea::placeholder{color:var(--text-3);opacity:.92}
  .v-composer-send-slot .btn{min-width:52px;min-height:44px;height:44px;padding:0 10px;border-radius:10px;font-size:13px}
  .v-composer-tools{min-height:44px;margin-top:2px;padding-top:2px;border-top:1px solid var(--line);gap:0}
  .v-composer-media-tools{order:1;flex-direction:row-reverse;padding-left:0;border-left:0}
  .v-composer-media-tools .v-composer-icon-btn+.v-composer-icon-btn{border-left:1px solid var(--line);border-radius:0 9px 9px 0;margin-left:1px;padding-left:2px}
  .v-composer-fold{order:2;padding-left:3px;border-left:1px solid var(--line);margin-left:1px}
  .v-composer-tools .v-composer-spacer{order:4}
  .v-author-note{gap:6px !important}
  .v-author-note .input{min-width:0}
}
</style>
