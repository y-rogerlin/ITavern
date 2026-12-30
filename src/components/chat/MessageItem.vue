<script setup lang="ts">
import { computed, nextTick, ref } from 'vue';
import type { Message } from '../../types';
import { useChatStore } from '../../stores/chat';
import { useSessionStore } from '../../stores/session';
import { useToastStore } from '../../stores/toast';
import { useChatMediaStore, type ChatMediaBlock } from '../../stores/chatMedia';
import MessageContent from './MessageContent.vue';
import MessageMediaBlock from './MessageMediaBlock.vue';

const props = defineProps<{ message: Message; extraBlocks?: ChatMediaBlock[]; regexCharacterId?: string | null; regexDepth?: number | null }>();
const emit = defineEmits<{ (e: 'media-layout'): void }>();
const chat = useChatStore();
const session = useSessionStore();
const toast = useToastStore();
const media = useChatMediaStore();
const editing = ref(false);
const editText = ref('');
const confirmDelete = ref(false);
const editArea = ref<HTMLTextAreaElement | null>(null);
const speakSubmitting = ref(false);
const PENDING = ['pending', 'generating', 'queued'];
const DISPLAY_KINDS = ['image', 'tts', 'audio'];
const activeText = computed(() => props.message.candidates[props.message.activeSwipe] || '');
const isStreaming = computed(() => chat.streamingId === props.message.id);
const isAssistant = computed(() => props.message.role === 'assistant');
const busy = computed(() => chat.isBusy || session.messagesSessionId !== session.activeId);
const timeLabel = computed(() => {
  const t = props.message.createdAt ? new Date(props.message.createdAt) : null;
  return t && !Number.isNaN(t.getTime()) ? t.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) : '';
});

type MediaPiece = { type: 'text'; key: string; text: string; streaming: boolean } | { type: 'blocks'; key: string; blocks: ChatMediaBlock[] };

function isDisplayKind(kind: unknown) { return DISPLAY_KINDS.includes(String(kind || '').toLowerCase()); }
function inlineStatus(block: ChatMediaBlock) { return String(block.status || 'pending').toLowerCase(); }
function parseAnchor(anchor?: string | null): { kind: 'start' } | { kind: 'end' } | { kind: 'after'; n: number } {
  const raw = String(anchor || 'end').trim().toLowerCase();
  if (raw === 'start') return { kind: 'start' };
  // The backend accepts `after_paragraph:N` and stores the normalized `paragraph:N`.
  const m = raw.match(/^(?:after[_-]?paragraph|paragraph)[:_-]?(\d+)$/);
  if (m) return { kind: 'after', n: Number(m[1]) };
  return { kind: 'end' };
}
/** Split markdown into blank-line paragraphs without breaking fenced code blocks. */
function splitParagraphs(text: string): string[] {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const paragraphs: string[] = [];
  let current: string[] = [];
  let fence: string | null = null;
  for (const line of lines) {
    const m = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
    if (m) {
      const marker = m[1][0];
      if (!fence) { fence = marker; current.push(line); continue; }
      if (marker === fence && !m[2].trim()) { fence = null; current.push(line); continue; }
    }
    if (!fence && !line.trim()) {
      if (current.length) { paragraphs.push(current.join('\n')); current = []; }
      continue;
    }
    current.push(line);
  }
  if (current.length) paragraphs.push(current.join('\n'));
  return paragraphs;
}
function sortBlocks(list: ChatMediaBlock[]) {
  return [...list].sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));
}

const inlineBlocks = computed<ChatMediaBlock[]>(() => (media.blocks || []).filter((b) => isDisplayKind(b.kind)
  && (b.targetMessageId === props.message.id || (!b.targetMessageId && b.turnId === props.message.id))));
const extraBlocks = computed<ChatMediaBlock[]>(() => (props.extraBlocks || []).filter((b) => isDisplayKind(b.kind)));

const layout = computed<MediaPiece[]>(() => {
  const text = activeText.value;
  const inline = inlineBlocks.value;
  const extra = extraBlocks.value;
  if (!inline.length && !extra.length) return [{ type: 'text', key: 'text', text, streaming: isStreaming.value }];
  const usesParagraphs = inline.some((b) => parseAnchor(b.anchor).kind === 'after');
  const pieces: MediaPiece[] = [];
  if (usesParagraphs) {
    const paragraphs = splitParagraphs(text);
    const at = new Map<number, ChatMediaBlock[]>();
    for (const block of inline) {
      const anchor = parseAnchor(block.anchor);
      const pos = anchor.kind === 'start' ? 0 : anchor.kind === 'after' ? Math.min(Math.max(anchor.n, 0), paragraphs.length) : paragraphs.length;
      const list = at.get(pos);
      if (list) list.push(block); else at.set(pos, [block]);
    }
    const pushAt = (pos: number) => { const list = at.get(pos); if (list?.length) pieces.push({ type: 'blocks', key: 'blocks-' + pos, blocks: sortBlocks(list) }); };
    if (!paragraphs.length) {
      if (isStreaming.value) pieces.push({ type: 'text', key: 'cursor', text: '', streaming: true });
      pushAt(0);
    } else {
      pushAt(0);
      paragraphs.forEach((paragraph, index) => {
        pieces.push({ type: 'text', key: 'p-' + index, text: paragraph, streaming: isStreaming.value && index === paragraphs.length - 1 });
        pushAt(index + 1);
      });
    }
  } else {
    const start = inline.filter((b) => parseAnchor(b.anchor).kind === 'start');
    const rest = inline.filter((b) => parseAnchor(b.anchor).kind !== 'start');
    if (start.length) pieces.push({ type: 'blocks', key: 'start', blocks: sortBlocks(start) });
    if (text.length || isStreaming.value) pieces.push({ type: 'text', key: 'text', text, streaming: isStreaming.value });
    if (rest.length) pieces.push({ type: 'blocks', key: 'end', blocks: sortBlocks(rest) });
  }
  if (extra.length) pieces.push({ type: 'blocks', key: 'extra', blocks: sortBlocks(extra) });
  return pieces;
});

const speechBlocks = computed(() => inlineBlocks.value.filter((b) => ['tts', 'audio'].includes(String(b.kind || '').toLowerCase())));
const speechPending = computed(() => speechBlocks.value.some((b) => PENDING.includes(inlineStatus(b))));
const speechReady = computed(() => !speechPending.value && speechBlocks.value.some((b) => inlineStatus(b) === 'ready'));
const speakBlocked = computed(() => speechPending.value || speechReady.value);
const speakBusy = computed(() => speakSubmitting.value || speechPending.value);
const speakTitle = computed(() => {
  if (speakSubmitting.value) return '提交朗读任务…';
  if (speechPending.value) return '正在生成语音…';
  if (speechReady.value) return '语音已生成';
  const states = speechBlocks.value.map(inlineStatus);
  if (states.includes('failed')) return '重试生成语音';
  if (states.includes('cancelled')) return '重新生成语音';
  return '朗读这条消息';
});

async function beginEdit() {
  if (busy.value || isStreaming.value) return;
  editing.value = true; editText.value = activeText.value; confirmDelete.value = false;
  await nextTick(); editArea.value?.focus();
}
async function saveEdit() {
  if (!editText.value.trim()) { toast.notify('消息不能为空', { kind: 'error' }); return; }
  await chat.editMessage(props.message.id, editText.value);
  editing.value = false;
}
async function copy() {
  try { await navigator.clipboard.writeText(activeText.value); toast.notify('已复制消息正文'); }
  catch { toast.notify('浏览器不允许写入剪贴板', { kind: 'error' }); }
}
async function confirmRemove() {
  confirmDelete.value = false;
  await chat.deleteMessage(props.message.id);
}
async function speak() {
  if (speakSubmitting.value) return;
  const text = activeText.value.trim();
  if (!text || busy.value || isStreaming.value) return;
  speakSubmitting.value = true;
  try {
    const retryTarget = speechBlocks.value.find((b) => ['failed', 'cancelled'].includes(inlineStatus(b)));
    if (retryTarget) {
      await media.retryJob(retryTarget.jobId || retryTarget.id);
      toast.notify('朗读任务已重试，语音将在此消息内生成');
      return;
    }
    if (speechBlocks.value.length) return;
    await media.submit({ kind: 'tts', messageId: props.message.id, text });
    toast.notify('朗读任务已提交，语音将在此消息内生成');
  } catch (err) {
    toast.notify('朗读失败：' + (err instanceof Error ? err.message : String(err)), { kind: 'error' });
  } finally {
    speakSubmitting.value = false;
  }
}
</script>

<template>
  <article class="v-message" :class="['role-' + message.role, { 'is-excluded': !message.included, 'is-streaming': isStreaming }]" :data-message-id="message.id">
    <header class="v-msg-head">
      <span class="v-msg-role">{{ message.role === 'assistant' ? '助手' : message.role === 'user' ? '你' : '系统' }}</span>
      <span class="mono dim">#{{ message.sequence }}</span>
      <span class="foot-note v-msg-time">{{ timeLabel }}</span>
      <span v-if="isStreaming" class="tag accent">生成中</span>
      <span v-else-if="message.stopped" class="tag">已停止</span>
      <span v-if="!message.included" class="tag">不进入上下文</span>
    </header>

    <template v-if="editing">
      <textarea ref="editArea" v-model="editText" class="textarea v-edit-area" rows="6" aria-label="编辑消息"></textarea>
      <div class="v-edit-actions">
        <button class="btn btn-primary btn-sm" type="button" @click="saveEdit">保存</button>
        <button class="btn btn-secondary btn-sm" type="button" @click="editing = false">取消</button>
      </div>
    </template>
    <div v-else class="v-msg-body">
      <template v-for="piece in layout" :key="piece.key">
        <MessageContent
          v-if="piece.type === 'text'"
          :text="piece.text"
          :streaming="piece.streaming"
          :character-id="isAssistant ? regexCharacterId : null"
          :depth="isAssistant ? regexDepth : null"
          @layout="emit('media-layout')"
        />
        <div v-else class="v-msg-media-group" :class="{ 'is-extra': piece.key === 'extra', 'is-start': piece.key === 'start', 'is-end': piece.key === 'end' }">
          <MessageMediaBlock v-for="block in piece.blocks" :key="block.id" :block="block" @layout="emit('media-layout')" />
        </div>
      </template>
    </div>

    <footer class="v-msg-foot">
      <div v-if="message.candidates.length > 1" class="v-swipe">
        <button class="icon-btn xs" type="button" title="上一个候选" :disabled="busy" @click="chat.swipeMessage(message.id, -1)">‹</button>
        <span class="mono">{{ message.activeSwipe + 1 }} / {{ message.candidates.length }}</span>
        <button class="icon-btn xs" type="button" title="下一个候选" :disabled="busy" @click="chat.swipeMessage(message.id, 1)">›</button>
      </div>
      <div class="v-msg-actions">
        <button class="v-text-btn" type="button" :disabled="busy || isStreaming" @click="beginEdit">编辑</button>
        <button class="v-text-btn" type="button" @click="copy">复制</button>
        <button class="v-text-btn" type="button" :disabled="busy || isStreaming" @click="chat.branchMessage(message.id)">分支</button>
        <button class="v-text-btn" type="button" :disabled="busy || isStreaming" @click="chat.toggleInclude(message.id)">{{ message.included ? '排除' : '重新包含' }}</button>
        <template v-if="isAssistant">
          <button class="v-text-btn" type="button" :disabled="busy" @click="chat.regenerateMessage(message.id)">重新生成</button>
          <button class="v-text-btn" type="button" :disabled="busy" @click="chat.continueMessage(message.id)">继续</button>
          <button
            class="v-text-btn v-msg-speak"
            :class="{ 'is-active': speakBusy, 'is-spoken': speechReady }"
            type="button"
            data-action="message-speak"
            :disabled="busy || isStreaming || !activeText.trim() || speakBlocked || speakSubmitting"
            :title="speakTitle"
            :aria-label="speakTitle"
            @click="speak"
          >
            <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 5 6.5 8.5H3v7h3.5L11 19z" /><path d="M15.5 8.5a5 5 0 0 1 0 7" /><path d="M18.2 6a8.5 8.5 0 0 1 0 12" /></svg>
            <span>{{ speakSubmitting || speechPending ? '生成语音中' : '朗读' }}</span>
          </button>
        </template>
        <button class="v-text-btn is-danger" type="button" :disabled="busy || isStreaming" @click="confirmDelete = true">删除</button>
      </div>
    </footer>
    <div v-if="confirmDelete" class="v-inline-confirm" role="alert">
      <span>删除这条消息？上下文预算会立即更新。</span>
      <button class="btn btn-danger btn-sm" type="button" @click="confirmRemove">确认删除</button>
      <button class="btn btn-secondary btn-sm" type="button" @click="confirmDelete = false">取消</button>
    </div>
  </article>
</template>

<style scoped>
.v-msg-body{display:flex;flex-direction:column;gap:calc(var(--msg-size,17px) * .72);min-width:0}
.v-msg-media-group{display:flex;flex-direction:column;gap:10px;min-width:0}
.v-msg-media-group.is-extra{gap:12px}
.v-msg-speak svg{flex:none}
.v-msg-speak.is-active:disabled{opacity:.82;color:var(--accent-hover)}
.v-msg-speak.is-spoken:disabled{opacity:.72;color:var(--accent-hover)}
</style>
