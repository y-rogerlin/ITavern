<script setup lang="ts">
import { computed, nextTick, ref } from 'vue';
import type { Message } from '../../types';
import { useChatStore } from '../../stores/chat';
import { useSessionStore } from '../../stores/session';
import { useToastStore } from '../../stores/toast';
import { useChatMediaStore } from '../../stores/chatMedia';
import MessageContent from './MessageContent.vue';

const props = defineProps<{ message: Message }>();
const chat = useChatStore();
const session = useSessionStore();
const toast = useToastStore();
const media = useChatMediaStore();
const editing = ref(false);
const editText = ref('');
const confirmDelete = ref(false);
const editArea = ref<HTMLTextAreaElement | null>(null);
const activeText = computed(() => props.message.candidates[props.message.activeSwipe] || '');
const isStreaming = computed(() => chat.streamingId === props.message.id);
const isAssistant = computed(() => props.message.role === 'assistant');
const busy = computed(() => !!chat.streamingId);
const timeLabel = computed(() => {
  const t = props.message.createdAt ? new Date(props.message.createdAt) : null;
  return t && !Number.isNaN(t.getTime()) ? t.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) : '';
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
  const text = activeText.value.trim();
  if (!text || busy.value || isStreaming.value) return;
  try { await media.submit({ kind: 'tts', messageId: props.message.id, text }); toast.notify('朗读任务已提交，音频会出现在输入栏上方'); }
  catch (err) { toast.notify('朗读失败：' + (err instanceof Error ? err.message : String(err)), { kind: 'error' }); }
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
    <MessageContent v-else :text="activeText" :streaming="isStreaming" />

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
          <button class="v-text-btn" type="button" data-action="message-speak" :disabled="busy || isStreaming || !activeText.trim()" @click="speak">朗读</button>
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
