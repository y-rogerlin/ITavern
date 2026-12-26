<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { useChatMediaStore, type ChatMediaJob } from '../../stores/chatMedia';
import { useChatStore } from '../../stores/chat';
import { useSessionStore } from '../../stores/session';
import { useToastStore } from '../../stores/toast';

const media = useChatMediaStore();
const chat = useChatStore();
const session = useSessionStore();
const toast = useToastStore();
const imageOpen = ref(false);
const bindingsOpen = ref(false);
const prompt = ref('');
const submitting = ref(false);
const recording = ref(false);
const recorder = ref<MediaRecorder | null>(null);
const micStream = ref<MediaStream | null>(null);
const audioInput = ref<HTMLInputElement | null>(null);
const editBindings = ref({ image: null as string | null, tts: null as string | null, stt: null as string | null });
const toolEnabled = ref(false); const plannerId = ref<string | null>(null);
const autoIllustrate = ref(false); const autoNarrate = ref(false); const voiceAutoSend = ref(false);
const autoSendCountdown = ref(0); const autoSendText = ref(''); let autoSendTimer: ReturnType<typeof setInterval> | null = null;
const pendingTranscripts = new Set<string>();
const KIND_LABELS: Record<string, string> = { image: '生图', tts: '语音合成', stt: '语音转写' };
const STATUS_LABELS: Record<string, string> = { pending: '等待中', generating: '生成中', ready: '已完成', failed: '失败', cancelled: '已取消' };
const jobs = computed(() => media.jobs || []);
const hasAnyBinding = computed(() => !!(media.bindings.image || media.bindings.tts || media.bindings.stt));

function kindHint(kind: string) { return kind === 'image' ? '先绑定可用的图像生成配置，再输入画面描述。' : kind === 'tts' ? '在助手消息下方点击「朗读」。' : '点击麦克风开始录音，再次点击停止并转写；也可上传音频文件。'; }
function syncBindings() { editBindings.value = { image: media.bindings.image, tts: media.bindings.tts, stt: media.bindings.stt }; toolEnabled.value = media.tools.enabled; plannerId.value = media.tools.plannerConfigId; autoIllustrate.value = media.automation.autoIllustrate; autoNarrate.value = media.automation.autoNarrate; voiceAutoSend.value = media.automation.voiceAutoSend; }
async function openBindings() { if (!bindingsOpen.value) { await media.loadSettings(); syncBindings(); } bindingsOpen.value = !bindingsOpen.value; imageOpen.value = false; }
async function saveBindings() {
  try { await media.saveBindings({ ...editBindings.value }); await media.saveTools({ enabled: toolEnabled.value, plannerConfigId: plannerId.value }); const auto = { autoIllustrate: autoIllustrate.value && !!editBindings.value.image, autoNarrate: autoNarrate.value && !!editBindings.value.tts, voiceAutoSend: voiceAutoSend.value && !!editBindings.value.stt }; await media.saveAutomation(auto); autoIllustrate.value = auto.autoIllustrate; autoNarrate.value = auto.autoNarrate; voiceAutoSend.value = auto.voiceAutoSend; bindingsOpen.value = false; toast.notify('对话媒体、规划与自动化设置已保存'); }
  catch (err) { toast.notify('保存失败：' + (err instanceof Error ? err.message : String(err)), { kind: 'error' }); }
}
async function generateImage() {
  const text = prompt.value.trim(); if (!text || submitting.value) return;
  submitting.value = true;
  try {
    await media.submit({ kind: 'image', prompt: text, ...(chat.lastAssistant?.id ? { messageId: chat.lastAssistant.id } : {}) });
    prompt.value = ''; imageOpen.value = false; toast.notify('生图任务已提交，聊天不会被阻塞');
  } catch (err) { toast.notify('生图失败：' + (err instanceof Error ? err.message : String(err)), { kind: 'error' }); }
  finally { submitting.value = false; }
}
function cancelAutoSend(notify = false) {
  if (autoSendTimer) { clearInterval(autoSendTimer); autoSendTimer = null; }
  autoSendCountdown.value = 0; autoSendText.value = '';
  if (notify) toast.notify('已取消语音自动发送，转写保留在输入框');
}
function appendTranscript(text: string) {
  const clean = text.trim(); if (!clean) return;
  cancelAutoSend(false);
  if (media.automation.voiceAutoSend) {
    autoSendText.value = clean; chat.composer = clean; autoSendCountdown.value = 3;
    toast.notify('语音转写完成，3 秒后自动发送；修改输入即可取消', { kind: 'info', ms: 3300, actionLabel: '取消自动发送', action: () => cancelAutoSend(true) });
    autoSendTimer = setInterval(() => {
      autoSendCountdown.value -= 1;
      if (autoSendCountdown.value > 0) return;
      cancelAutoSend(false);
      if (chat.composer.trim() === clean && session.activeId) void chat.sendMessage();
    }, 1000);
    return;
  }
  chat.composer = chat.composer.trim() ? `${chat.composer.trimEnd()} ${clean}` : clean;
  toast.notify('转写结果已放入输入框，可编辑后再发送');
}
watch(() => chat.composer, (value) => { if (autoSendTimer && value.trim() !== autoSendText.value) cancelAutoSend(false); });
function stopMic() {
  try { if (recorder.value && recorder.value.state !== 'inactive') recorder.value.stop(); } catch { /* recorder already stopped */ }
  micStream.value?.getTracks().forEach((t) => t.stop()); micStream.value = null;
  recording.value = false;
}
async function toggleRecording() {
  if (recording.value) { stopMic(); return; }
  if (!media.bindings.stt) { await openBindings(); toast.notify('请先为对话绑定语音转文字模型', { kind: 'error' }); return; }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true }); micStream.value = stream;
    const rec = new MediaRecorder(stream, { ...(MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? { mimeType: 'audio/webm;codecs=opus' } : {}) });
    const chunks: BlobPart[] = [];
    rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    rec.onstop = () => {
      const mime = (rec.mimeType || 'audio/webm').split(';')[0];
      const blob = new Blob(chunks, { type: mime || 'audio/webm' });
      void uploadAudio(blob, mime, 'recorded.' + (mime.includes('ogg') ? 'ogg' : mime.includes('mp4') ? 'm4a' : 'webm'));
    };
    rec.onerror = () => { recording.value = false; toast.notify('录音失败，请检查麦克风权限', { kind: 'error' }); };
    recorder.value = rec; recording.value = true; rec.start();
  } catch { recording.value = false; toast.notify('无法访问麦克风，可点击上传已有音频文件', { kind: 'error' }); }
}
function blobToDataUrl(blob: Blob) { return new Promise<string>((resolve, reject) => { const r = new FileReader(); r.onload = () => resolve(String(r.result || '')); r.onerror = () => reject(new Error('读取录音失败')); r.readAsDataURL(blob); }); }
async function uploadAudio(blob: Blob, mime: string, filename: string) {
  if (!blob.size) { toast.notify('录音内容为空', { kind: 'error' }); return; }
  if (blob.size > 24 * 1024 * 1024) { toast.notify('录音文件不能超过 24 MB', { kind: 'error' }); return; }
  try {
    const audioBase64 = await blobToDataUrl(blob);
    await media.submit({ kind: 'stt', audioBase64, mimeType: mime, filename });
    toast.notify('语音已提交，正在后台转写');
  } catch (err) { toast.notify('上传录音失败：' + (err instanceof Error ? err.message : String(err)), { kind: 'error' }); }
}
function pickAudio() { if (!media.bindings.stt) { void openBindings(); toast.notify('请先为对话绑定语音转文字模型', { kind: 'error' }); return; } audioInput.value?.click(); }
async function onAudioPicked(e: Event) {
  const input = e.target as HTMLInputElement; const file = input.files?.[0]; input.value = ''; if (!file) return;
  if (!file.type.startsWith('audio/') && file.type !== 'video/webm') { toast.notify('请选择音频文件', { kind: 'error' }); return; }
  await uploadAudio(file, file.type.split(';')[0] || 'audio/webm', file.name);
}
async function retry(job: ChatMediaJob) { try { await media.retryJob(job.id); } catch (err) { toast.notify('重试失败：' + (err instanceof Error ? err.message : String(err)), { kind: 'error' }); } }
async function cancel(job: ChatMediaJob) { try { await media.cancelJob(job.id); } catch (err) { toast.notify('取消失败：' + (err instanceof Error ? err.message : String(err)), { kind: 'error' }); } }
function errorText(job: ChatMediaJob) { return job.error || ''; }

watch(() => session.activeId, () => { pendingTranscripts.clear(); void media.ensureSession(); }, { immediate: true });
watch(() => media.jobs, (list) => {
  for (const job of list || []) {
    if (job.kind !== 'stt') continue;
    if (['pending', 'generating'].includes(job.status)) { pendingTranscripts.add(job.id); continue; }
    if (job.status === 'ready' && pendingTranscripts.has(job.id)) {
      pendingTranscripts.delete(job.id);
      if (job.sessionId === session.activeId && job.transcript) appendTranscript(job.transcript);
    }
  }
}, { deep: true });
onBeforeUnmount(() => { stopMic(); cancelAutoSend(false); media.stopPolling(); });
</script>

<template>
  <section class="v-media-dock" data-testid="chat-media-dock" aria-label="对话媒体">
    <div class="v-media-toolbar">
      <button type="button" class="v-media-btn" :class="{ active: imageOpen }" data-action="media-image-toggle" @click="imageOpen = !imageOpen; bindingsOpen = false"><span>图</span>生图</button>
      <button type="button" class="v-media-btn" :class="{ active: recording }" data-action="media-record-toggle" :title="recording ? '停止并转写' : '录音转文字'" @click="toggleRecording"><span>{{ recording ? '■' : '语' }}</span>{{ recording ? '停止转写' : '语音输入' }}</button>
      <button type="button" class="v-media-btn" data-action="media-audio-upload" title="上传已有音频转写" @click="pickAudio"><span>文</span>音频转文字</button>
      <button type="button" class="v-media-btn v-media-bind-btn" :class="{ active: bindingsOpen }" data-action="media-bindings-toggle" @click="openBindings"><span>模</span>媒体模型{{ hasAnyBinding ? '' : ' · 未绑定' }}</button>
      <span class="v-media-toolbar-note">仅手动触发 · 不占用主对话模型</span>
      <input ref="audioInput" type="file" accept="audio/*,video/webm" hidden data-testid="chat-media-audio-file" @change="onAudioPicked" />
    </div>
    <form v-if="imageOpen" class="v-media-form" data-testid="chat-image-form" @submit.prevent="generateImage">
      <label><span>画面描述</span><textarea v-model="prompt" rows="2" maxlength="8000" data-testid="chat-image-prompt" placeholder="描述想生成的画面、构图、光线与风格…"></textarea></label>
      <div><button type="button" class="v-text-btn" @click="imageOpen = false">取消</button><button type="submit" class="btn btn-primary btn-sm" data-testid="chat-image-submit" :disabled="submitting || !prompt.trim()">{{ submitting ? '提交中…' : '开始生图' }}</button></div>
      <p>{{ kindHint('image') }}</p>
    </form>
    <div v-if="bindingsOpen" class="v-media-bindings" data-testid="chat-media-bindings">
      <div class="v-media-binding-head"><strong>对话媒体模型</strong><small>只绑定已有且有效的对应类型配置，不会自动借用对话模型</small></div>
      <label v-for="kind in (['image','tts','stt'] as const)" :key="kind"><span>{{ KIND_LABELS[kind] }}</span><select v-model="editBindings[kind]" class="select" :data-binding="kind"><option :value="null">未绑定</option><option v-for="c in media.options[kind]" :key="c.id" :value="c.id">{{ c.name }}</option></select></label>
      <div class="v-media-tool-assist" data-testid="chat-tool-assist-settings"><label class="v-media-tool-check"><input v-model="toolEnabled" type="checkbox" data-testid="chat-tool-assist-toggle" /><span>启用辅助生图规划（可选、默认关闭）</span></label><label><span>规划文本模型</span><select v-model="plannerId" class="select" :disabled="!toolEnabled" data-testid="chat-planner-select"><option :value="null">未选择</option><option v-for="c in media.planners" :key="c.id" :value="c.id">{{ c.name }}</option></select></label><p>开启后每轮仅在主回复前最多调用 1 次规划模型；只允许提出一次生图，由宿主校验并异步执行，失败自动降级纯文本。不会自动朗读或转写。</p></div>
      <div class="v-media-tool-assist v-media-auto-settings" data-testid="chat-automation-settings"><strong class="v-media-auto-title">可选自动化 · 默认全部关闭</strong><label class="v-media-tool-check"><input v-model="autoIllustrate" type="checkbox" data-testid="chat-auto-illustrate" :disabled="!editBindings.image" /><span>自动配图：每个新助手回复生成一张（冷却 {{ media.automation.autoImageMinIntervalSeconds }} 秒，每会话上限 {{ media.automation.maxAutoImagesPerSession }} 张）</span></label><label class="v-media-tool-check"><input v-model="autoNarrate" type="checkbox" data-testid="chat-auto-narrate" :disabled="!editBindings.tts" /><span>自动朗读：每个新助手回复生成语音，不自动播放（每会话上限 {{ media.automation.maxAutoSpeechPerSession }} 次）</span></label><label class="v-media-tool-check"><input v-model="voiceAutoSend" type="checkbox" data-testid="chat-voice-auto-send" :disabled="!editBindings.stt" /><span>语音自动发送：转写后倒计时 3 秒发送，可取消；编辑输入会取消本次发送</span></label><p>自动媒体仅由已保存的助手消息异步触发，后端按来源消息去重并强制预算/冷却；不会自动生成文本或修改正文。</p></div>
      <div class="v-media-binding-foot"><button type="button" class="v-text-btn" @click="bindingsOpen = false">取消</button><button type="button" class="btn btn-primary btn-sm" data-action="media-bindings-save" @click="saveBindings">保存绑定</button></div>
      <p v-if="!media.options.image.length && !media.options.tts.length && !media.options.stt.length">还没有可用的生图、TTS 或 STT 配置，请先到「配置」工作区保存对应模型与预设。</p>
    </div>
    <div v-if="jobs.length" class="v-media-strip" data-testid="chat-media-jobs">
      <article v-for="job in jobs" :key="job.id" class="v-media-job" :data-kind="job.kind" :data-status="job.status" :data-job-id="job.id">
        <div class="v-media-job-preview">
          <img v-if="job.kind === 'image' && job.status === 'ready' && job.contentUrl" :src="job.contentUrl" :alt="job.prompt || '生成图片'" loading="lazy" />
          <audio v-else-if="job.kind === 'tts' && job.status === 'ready' && job.contentUrl" :src="job.contentUrl" controls preload="none"></audio>
          <div v-else class="v-media-job-wait"><i v-if="['pending','generating'].includes(job.status)"></i><span>{{ STATUS_LABELS[job.status] || job.status }}</span></div>
        </div>
        <div class="v-media-job-copy">
          <strong>{{ KIND_LABELS[job.kind] }} · {{ STATUS_LABELS[job.status] || job.status }}</strong>
          <small v-if="job.model">{{ job.model }}<template v-if="job.attempts"> · 尝试 {{ job.attempts }}/{{ job.maxAttempts }}</template></small>
          <p v-if="job.kind === 'image' && job.prompt">{{ job.prompt }}</p>
          <p v-else-if="job.kind === 'stt' && job.status === 'ready'">{{ job.transcript }}</p>
          <p v-else-if="job.kind === 'tts' && job.status === 'ready'">朗读音频已生成，可点击播放；不会随入上下文。</p>
          <p v-if="job.error && job.status !== 'cancelled'" class="v-media-job-error">{{ job.error }}</p>
          <div v-if="job.status === 'failed' || job.status === 'cancelled'" class="v-media-job-actions"><button type="button" @click="retry(job)">重试</button></div>
          <div v-if="job.status === 'pending' || job.status === 'generating'" class="v-media-job-actions"><button type="button" @click="cancel(job)">取消</button></div>
        </div>
      </article>
    </div>
  </section>
</template>

<style scoped>
.v-media-dock{flex:none;position:relative;z-index:2;padding:0 16px;background:var(--surface-panel);border-top:1px solid var(--line)}
.v-chat-layout.is-fullscreen .v-media-dock{padding-left:clamp(16px,3.4vw,58px);padding-right:clamp(16px,3.4vw,58px);background:rgba(17,19,22,.72)}
.v-chat-layout.is-fullscreen .v-thread.has-bg .v-media-dock{background:rgba(10,14,21,.38);border-top-color:rgba(255,235,215,.08);-webkit-backdrop-filter:blur(10px) saturate(1.05);backdrop-filter:blur(10px) saturate(1.05)}
.v-media-toolbar{display:flex;align-items:center;gap:5px;flex-wrap:wrap;min-height:34px;padding:4px 0}
.v-media-btn{display:inline-flex;align-items:center;gap:4px;height:25px;padding:0 8px;border:1px solid rgba(255,235,215,.11);border-radius:7px;background:rgba(255,255,255,.03);color:#cbbcad;font:500 10px/1 var(--font-ui);cursor:pointer;white-space:nowrap}.v-media-btn>span{font:500 10px/1 var(--font-serif);color:#dba472}.v-media-btn:hover{border-color:rgba(230,153,100,.4);background:rgba(218,112,44,.08);color:#fbe2cd}.v-media-btn.active{border-color:rgba(230,153,100,.48);background:rgba(218,112,44,.14);color:#ffe1c1}.v-media-btn:disabled{opacity:.45;cursor:wait}.v-media-toolbar-note{margin-left:auto;color:#82796f;font-size:9px;white-space:nowrap}
.v-media-bind-btn{margin-left:2px}
.v-media-form,.v-media-bindings{margin:0 0 8px;padding:10px 11px;border:1px solid rgba(240,188,139,.17);border-radius:10px;background:rgba(22,23,25,.7)}.v-media-form label{display:flex;flex-direction:column;gap:4px;font-size:10px;color:#c6b49f}.v-media-form textarea{width:100%;resize:vertical;min-height:52px;max-height:150px;padding:7px 8px;border:1px solid rgba(255,235,215,.13);border-radius:7px;background:rgba(10,12,14,.45);color:#eddfcf;font:400 11.5px/1.65 var(--font-ui);outline:0}.v-media-form textarea:focus{border-color:rgba(227,148,91,.5)}.v-media-form>div{display:flex;justify-content:flex-end;gap:6px;margin-top:6px}.v-media-form p{margin:5px 0 0;color:#928473;font-size:9px;line-height:1.6}
.v-media-bindings{display:flex;flex-direction:column;gap:7px}.v-media-binding-head{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap}.v-media-binding-head strong{font-size:11px;color:#ead8c4}.v-media-binding-head small{font-size:9px;color:#928474}.v-media-bindings label{display:grid;grid-template-columns:86px minmax(0,1fr);align-items:center;gap:8px;font-size:10px;color:#bba993}.v-media-bindings .select{height:28px;font-size:10px}.v-media-tool-assist{display:flex;flex-direction:column;gap:6px;padding-top:7px;border-top:1px solid rgba(255,235,215,.08)}.v-media-tool-check{display:flex!important;grid-template-columns:none!important;align-items:center!important;gap:6px!important;color:#e4c49f!important;cursor:pointer}.v-media-tool-check input{accent-color:var(--accent)}.v-media-tool-check input:disabled{opacity:.4}.v-media-tool-assist p{margin:0}.v-media-auto-title{font-size:10px;color:#e0bb92;font-weight:600}.v-media-auto-settings .v-media-tool-check{align-items:flex-start!important;font-size:9.5px!important;line-height:1.55}
.v-media-binding-foot{display:flex;justify-content:flex-end;gap:6px}.v-media-bindings p{margin:0;color:#928473;font-size:9px;line-height:1.65}
.v-media-strip{display:flex;gap:7px;overflow-x:auto;padding:1px 0 8px;scrollbar-width:thin}.v-media-job{flex:0 0 min(310px,82vw);display:flex;gap:8px;min-width:0;padding:7px;border:1px solid rgba(255,233,210,.09);border-radius:9px;background:rgba(255,255,255,.032)}.v-media-job[data-status="failed"]{border-color:rgba(225,138,128,.26)}.v-media-job-preview{flex:none;width:96px;height:72px;display:flex;align-items:center;justify-content:center;overflow:hidden;border-radius:6px;background:rgba(0,0,0,.25)}.v-media-job-preview img{width:100%;height:100%;object-fit:cover;display:block}.v-media-job-preview audio{width:180px;height:32px}.v-media-job[data-kind="tts"]{flex-basis:min(370px,88vw)}.v-media-job-wait{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:5px;color:#ad9d8a;font-size:9px;text-align:center;padding:4px}.v-media-job-wait i{display:block;width:15px;height:15px;border:1.5px solid rgba(230,160,105,.25);border-top-color:#e5a470;border-radius:50%;animation:vMediaSpin .8s linear infinite}.v-media-job-copy{display:flex;flex-direction:column;gap:3px;min-width:0;flex:1}.v-media-job-copy strong{font-size:10.5px;color:#ead8c3;font-weight:600}.v-media-job-copy small{font-size:8.7px;color:#9f8f7d}.v-media-job-copy p{margin:0;color:#b9a993;font-size:9.5px;line-height:1.55;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}.v-media-job-copy p.v-media-job-error{color:#eba99f;-webkit-line-clamp:3}.v-media-job-actions{display:flex;gap:5px}.v-media-job-actions button{padding:2px 7px;border:1px solid rgba(255,233,210,.14);border-radius:5px;background:rgba(255,255,255,.035);color:#d2b798;font-size:9px;cursor:pointer}.v-media-job-actions button:hover{border-color:rgba(230,153,100,.5);color:#ffe0c1}
@keyframes vMediaSpin{to{transform:rotate(360deg)}}
@media(max-width:760px){.v-media-dock{padding:0 7px}.v-media-toolbar-note{display:none}.v-media-job{flex-basis:min(280px,86vw)}}
</style>
