<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { useChatMediaStore, type ChatMediaBlock } from '../../stores/chatMedia';
import { useCatalogStore } from '../../stores/catalog';
import { useToastStore } from '../../stores/toast';

const props = defineProps<{ block: ChatMediaBlock }>();
const emit = defineEmits<{ (e: 'layout'): void }>();
const media = useChatMediaStore();
const catalog = useCatalogStore();
const toast = useToastStore();
const PENDING = ['pending', 'generating', 'queued'];

const busyAction = ref<'' | 'retry' | 'cancel'>('');
const previewOpen = ref(false);
const job = computed(() => (props.block.jobId ? media.jobs.find((j) => j.id === props.block.jobId) : undefined));
const kind = computed(() => String(props.block.kind || '').toLowerCase());
const isImage = computed(() => kind.value === 'image');
const isAudio = computed(() => kind.value === 'tts' || kind.value === 'audio');
const status = computed(() => String(props.block.status || job.value?.status || 'pending').toLowerCase());
const contentUrl = computed(() => props.block.contentUrl || job.value?.contentUrl || '');
const isPending = computed(() => PENDING.includes(status.value));
const isFailed = computed(() => status.value === 'failed');
const isReady = computed(() => status.value === 'ready' && !!contentUrl.value);
const errorText = computed(() => props.block.error || job.value?.error || '');
const jobId = computed(() => props.block.jobId || job.value?.id || props.block.id);
const altText = computed(() => props.block.alt || props.block.caption || job.value?.prompt || '生成的图片');
const imageDescription = computed(() => job.value?.prompt || props.block.caption || '');
const ownerCharacter = computed(() => catalog.characters.find((c) => c.id === (props.block.targetCharacterId || props.block.ownerId)) || null);
const isCharacterCard = computed(() => props.block.slot === 'character_card' || props.block.ownerType === 'character');
const isGallery = computed(() => props.block.slot === 'gallery');
const headerLabel = computed(() => {
  if (isCharacterCard.value) return ownerCharacter.value?.name ? `角色卡媒体 · ${ownerCharacter.value.name}` : '角色卡媒体';
  if (isGallery.value) return '画廊';
  return '';
});
const automationLabel = computed(() => {
  const raw = String(props.block.automation || '').toLowerCase();
  if (!raw) return '';
  if (raw.includes('illustrat') || raw === 'image') return '自动配图';
  if (raw.includes('narrat') || raw === 'tts') return '自动朗读';
  return '自动生成';
});
const canRetry = computed(() => isFailed.value || status.value === 'cancelled');
const canCancel = computed(() => isPending.value);
const showActions = computed(() => canRetry.value || canCancel.value);
const imageTitle = computed(() => {
  if (isFailed.value) return '图片生成失败';
  if (status.value === 'cancelled') return '图片生成已取消';
  if (status.value === 'ready') return '图片已生成，但暂时无法读取附件';
  return '正在生成图片…';
});
const audioTitle = computed(() => {
  if (isFailed.value) return '语音生成失败';
  if (status.value === 'cancelled') return '语音生成已取消';
  if (status.value === 'ready') return '语音已生成，但暂时无法读取附件';
  return '正在生成语音…';
});

async function retry() {
  if (busyAction.value) return;
  busyAction.value = 'retry';
  try { await media.retryJob(jobId.value); emit('layout'); }
  catch (err) { toast.notify('重试失败：' + (err instanceof Error ? err.message : String(err)), { kind: 'error' }); }
  finally { busyAction.value = ''; }
}
async function cancel() {
  if (busyAction.value) return;
  busyAction.value = 'cancel';
  try { await media.cancelJob(jobId.value); }
  catch (err) { toast.notify('取消失败：' + (err instanceof Error ? err.message : String(err)), { kind: 'error' }); }
  finally { busyAction.value = ''; }
}
function openPreview() { if (isImage.value && isReady.value) previewOpen.value = true; }
function onKeydown(e: KeyboardEvent) { if (e.key === 'Escape') previewOpen.value = false; }
watch(previewOpen, (open) => {
  if (typeof window === 'undefined') return;
  if (open) window.addEventListener('keydown', onKeydown);
  else window.removeEventListener('keydown', onKeydown);
});
onBeforeUnmount(() => { if (typeof window !== 'undefined') window.removeEventListener('keydown', onKeydown); });
</script>

<template>
  <div
    v-if="isImage || isAudio"
    class="v-media-block"
    :class="[isImage ? 'v-media-image' : 'v-media-audio', 'is-' + status]"
    data-testid="message-media-block"
    :data-media-block-id="block.id"
    :data-media-job-id="jobId"
    :data-media-kind="block.kind"
    :data-media-status="status"
    :data-media-slot="block.slot || 'inline'"
  >
    <header v-if="headerLabel || automationLabel" class="v-media-block-head">
      <span v-if="headerLabel">{{ headerLabel }}</span>
      <small v-if="automationLabel">{{ automationLabel }}</small>
    </header>

    <template v-if="isImage">
      <button v-if="isReady" type="button" class="v-media-image-btn" :aria-label="'查看大图：' + altText" @click="openPreview">
        <img :src="contentUrl" :alt="altText" loading="lazy" @load="emit('layout')" />
      </button>
      <div v-else class="v-media-placeholder v-media-image-placeholder" :class="{ 'is-loading': isPending, 'is-failed': isFailed }">
        <i v-if="isPending" class="v-media-spinner" aria-hidden="true"></i>
        <span v-else class="v-media-fail-glyph" aria-hidden="true">{{ status === 'cancelled' ? '—' : '!' }}</span>
        <div class="v-media-placeholder-copy">
          <strong :class="{ 'v-media-shimmer-text': isPending }" role="status">{{ imageTitle }}</strong>
          <small v-if="isPending && imageDescription">{{ imageDescription }}</small>
          <p v-if="isFailed && errorText" class="v-media-error" role="alert">{{ errorText }}</p>
        </div>
      </div>
      <figcaption v-if="isReady && block.caption" class="v-media-caption">{{ block.caption }}</figcaption>
    </template>

    <template v-else>
      <div v-if="isReady" class="v-media-audio-ready">
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 5 6.5 8.5H3v7h3.5L11 19z" /><path d="M15.5 8.5a5 5 0 0 1 0 7" /><path d="M18.2 6a8.5 8.5 0 0 1 0 12" /></svg>
        <audio :src="contentUrl" controls preload="metadata" :aria-label="block.caption || '消息朗读音频'" @loadedmetadata="emit('layout')"></audio>
      </div>
      <div v-else class="v-media-placeholder v-media-audio-placeholder" :class="{ 'is-loading': isPending, 'is-failed': isFailed }">
        <i v-if="isPending" class="v-media-spinner" aria-hidden="true"></i>
        <span v-else class="v-media-fail-glyph" aria-hidden="true">{{ status === 'cancelled' ? '—' : '!' }}</span>
        <div class="v-media-placeholder-copy">
          <strong :class="{ 'v-media-shimmer-text': isPending }" role="status">{{ audioTitle }}</strong>
          <small v-if="isPending">生成后可直接在此消息内播放，不会自动播放</small>
          <p v-if="isFailed && errorText" class="v-media-error" role="alert">{{ errorText }}</p>
        </div>
      </div>
      <figcaption v-if="isReady && block.caption" class="v-media-caption">{{ block.caption }}</figcaption>
    </template>

    <div v-if="showActions" class="v-media-block-actions">
      <button v-if="canRetry" type="button" data-action="media-block-retry" :disabled="!!busyAction" @click="retry">{{ busyAction === 'retry' ? '重试中…' : '重试' }}</button>
      <button v-if="canCancel" type="button" data-action="media-block-cancel" :disabled="!!busyAction" @click="cancel">{{ busyAction === 'cancel' ? '取消中…' : '取消' }}</button>
    </div>

    <Teleport to="body">
      <div v-if="previewOpen" class="v-media-lightbox" role="dialog" aria-modal="true" aria-label="图片预览" @click.self="previewOpen = false">
        <button type="button" class="v-media-lightbox-close" aria-label="关闭图片预览" @click="previewOpen = false">×</button>
        <img :src="contentUrl" :alt="altText" />
        <p v-if="block.caption">{{ block.caption }}</p>
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
.v-media-block{display:flex;flex-direction:column;gap:6px;min-width:0;max-width:100%}
.v-media-block-head{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:9.5px;line-height:1.4;color:var(--text-3);letter-spacing:.03em}
.v-media-block-head span{color:var(--accent-hover);font-weight:600}
.v-media-block-head small{padding:1px 5px;border:1px solid rgba(226,143,87,.22);border-radius:4px;background:rgba(218,112,44,.08);color:#dfa675;font-size:8.5px;font-weight:500;letter-spacing:0}
.v-media-image-btn{display:block;align-self:flex-start;max-width:min(100%,560px);padding:0;border:1px solid var(--line-2);border-radius:11px;background:var(--surface-raised);overflow:hidden;cursor:zoom-in;line-height:0;transition:border-color .16s ease,box-shadow .16s ease}
.v-media-image-btn:hover{border-color:rgba(226,143,87,.55);box-shadow:0 8px 26px rgba(0,0,0,.3)}
.v-media-image-btn:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.v-media-image-btn img{display:block;width:auto;max-width:100%;height:auto;max-height:min(540px,70vh);object-fit:contain;border-radius:10px}
.v-media-caption{margin:0;max-width:min(100%,560px);color:var(--text-2);font-size:11px;line-height:1.65;overflow-wrap:anywhere}
.v-media-placeholder{display:flex;align-items:center;gap:10px;width:min(100%,420px);min-height:56px;padding:10px 12px;border:1px dashed var(--line-2);border-radius:11px;background:linear-gradient(120deg,rgba(255,255,255,.032),rgba(255,255,255,.012));box-sizing:border-box}
.v-media-image-placeholder{width:min(100%,360px);min-height:74px}
.v-media-placeholder.is-failed{border-color:rgba(225,138,128,.34);background:linear-gradient(120deg,rgba(150,69,60,.13),rgba(255,255,255,.012))}
.v-media-image.is-cancelled .v-media-placeholder,.v-media-audio.is-cancelled .v-media-placeholder{opacity:.82}
.v-media-placeholder-copy{display:flex;flex-direction:column;gap:3px;min-width:0;flex:1}
.v-media-placeholder-copy strong{font-family:var(--font-ui);font-size:11.5px;font-weight:600;line-height:1.5;color:var(--text);letter-spacing:.01em}
.v-media-placeholder-copy small{display:-webkit-box;flex:none;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;color:var(--text-3);font-size:10px;line-height:1.55;overflow-wrap:anywhere}
.v-media-error{margin:0;color:var(--danger-text);font-size:10px;line-height:1.6;overflow-wrap:anywhere}
.v-media-spinner{flex:none;width:15px;height:15px;border:1.5px solid rgba(230,160,105,.25);border-top-color:var(--accent-hover);border-radius:50%;animation:vMediaBlockSpin .8s linear infinite}
.v-media-fail-glyph{flex:none;display:grid;place-items:center;width:19px;height:19px;border:1px solid rgba(225,138,128,.4);border-radius:50%;color:#efaba1;font:600 11px/1 var(--font-mono)}
.v-media-shimmer-text{background:linear-gradient(90deg,var(--text-2) 0%,var(--text) 42%,var(--text-2) 84%);background-size:220% 100%;-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent;color:transparent;animation:vMediaBlockShimmer 1.7s linear infinite}
.v-media-audio{width:min(100%,470px)}
.v-media-audio-ready{display:flex;align-items:center;gap:8px;width:100%;padding:6px 9px;border:1px solid var(--line);border-radius:11px;background:var(--surface-raised);box-sizing:border-box}
.v-media-audio-ready>svg{flex:none;color:var(--accent-hover)}
.v-media-audio-ready audio{flex:1;min-width:0;width:100%;height:36px;accent-color:var(--accent)}
.v-media-block-actions{display:flex;align-items:center;gap:6px}
.v-media-block-actions button{padding:3px 10px;border:1px solid rgba(226,143,87,.28);border-radius:6px;background:rgba(218,112,44,.08);color:#e9ba90;font:500 10px/1.5 var(--font-ui);cursor:pointer;transition:border-color .14s ease,background .14s ease,color .14s ease}
.v-media-block-actions button:hover:not(:disabled){border-color:rgba(232,160,108,.55);background:rgba(218,112,44,.16);color:#ffe1c6}
.v-media-block-actions button:disabled{opacity:.5;cursor:wait}
.v-media-lightbox{position:fixed;inset:0;z-index:320;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px;padding:28px;background:rgba(5,7,10,.86);-webkit-backdrop-filter:blur(8px);backdrop-filter:blur(8px)}
.v-media-lightbox img{max-width:min(94vw,1400px);max-height:82vh;object-fit:contain;border-radius:10px;box-shadow:0 24px 80px rgba(0,0,0,.55);background:rgba(255,255,255,.03)}
.v-media-lightbox p{margin:0;max-width:min(760px,90vw);color:#e5d8c8;font-size:12px;line-height:1.7;text-align:center}
.v-media-lightbox-close{position:absolute;top:16px;right:20px;width:34px;height:34px;border:1px solid rgba(255,235,215,.2);border-radius:50%;background:rgba(255,255,255,.06);color:#eadaca;font:400 20px/1 system-ui;cursor:pointer}
.v-media-lightbox-close:hover{border-color:rgba(232,160,108,.55);color:#ffe2c6}
@keyframes vMediaBlockSpin{to{transform:rotate(360deg)}}
@keyframes vMediaBlockShimmer{0%{background-position:100% 0}100%{background-position:-100% 0}}
@media(max-width:640px){.v-media-image-btn img{max-height:60vh}.v-media-audio{width:100%}.v-media-lightbox{padding:16px}.v-media-lightbox img{max-height:76vh}}
</style>
