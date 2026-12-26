<script setup lang="ts">
import { computed } from 'vue';
import { useChatStore } from '../../stores/chat';
import { useSettingsStore } from '../../stores/settings';

const chat = useChatStore();
const settings = useSettingsStore();
const count = computed(() => chat.contextData?.total ?? 0);
const windowSize = computed(() => chat.contextData?.window ?? 8192);
const canSend = computed(() => !!chat.composer.trim() && !chat.isStreaming && !!settings.activeChatConfig);
</script>

<template>
  <section class="v-composer" aria-label="消息输入">
    <div v-if="chat.error" class="composer-warning" role="alert">
      <span>{{ chat.error }}</span>
      <button class="icon-btn xs" type="button" aria-label="关闭错误" @click="chat.error = ''">×</button>
    </div>
    <div v-if="chat.authorNoteOn" class="v-author-note">
      <label for="author-note-input">作者注</label>
      <input id="author-note-input" v-model="chat.authorNote" class="input" type="text" placeholder="只影响本轮上下文，不显示为消息；会随上下文估算计入" />
    </div>
    <div class="v-composer-inner">
      <textarea
        id="composer-input"
        v-model="chat.composer"
        class="v-composer-textarea"
        rows="2"
        placeholder="写下一句，或按住 Shift+Enter 换行…"
        spellcheck="false"
        @keydown.enter.exact.prevent="chat.sendMessage()"
      ></textarea>
      <div class="v-composer-tools">
        <button class="v-text-btn" type="button" :class="{ 'is-active': chat.authorNoteOn }" @click="chat.authorNoteOn = !chat.authorNoteOn">作者注</button>
        <button class="v-text-btn" type="button" @click="chat.inspectorOpen = !chat.inspectorOpen">上下文</button>
        <span class="mono dim v-context-count">≈ {{ count ? count.toLocaleString() : '—' }} / {{ windowSize.toLocaleString() }} tokens</span>
        <span v-if="!settings.connected" class="foot-note v-composer-off">未连接模型 · 先到设置测试连接</span>
        <span class="v-composer-spacer"></span>
        <button v-if="chat.isStreaming" id="stop-btn" class="btn btn-secondary btn-sm" type="button" @click="chat.stopGeneration()">停止生成</button>
        <button v-else id="send-btn" class="btn btn-primary btn-sm send-btn" type="button" :disabled="!canSend" @click="chat.sendMessage()">发送</button>
      </div>
    </div>
  </section>
</template>
