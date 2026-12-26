<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import type { Message } from '../../types';
import { usePluginsStore, type StCompatRecord } from '../../stores/plugins';
import { useCatalogStore } from '../../stores/catalog';
import { useSessionStore } from '../../stores/session';

const plugins = usePluginsStore();
const catalog = useCatalogStore();
const session = useSessionStore();

const USER_NAME = '你';
const FALLBACK_CHARACTER_NAME = '角色';
const MAX_CHAT_MESSAGES = 400;
const MAX_MESSAGE_CHARS = 20000;
const MAX_CHARACTERS = 200;
const MAX_CHARACTER_FIELD = 12000;
const MAX_AVATAR_CHARS = 4096;

const EVENT_TYPES: Record<string, string> = {
  APP_READY: 'app_ready',
  SETTINGS_LOADED: 'settings_loaded',
  SETTINGS_SAVED: 'settings_saved',
  SETTINGS_UPDATED: 'settings_updated',
  CHAT_CHANGED: 'chat_id_changed',
  CHAT_CREATED: 'chat_created',
  CHAT_DELETED: 'chat_deleted',
  MESSAGE_SENT: 'message_sent',
  MESSAGE_RECEIVED: 'message_received',
  MESSAGE_EDITED: 'message_edited',
  MESSAGE_DELETED: 'message_deleted',
  MESSAGE_SWIPED: 'message_swiped',
  MESSAGE_UPDATED: 'message_updated',
  MESSAGE_SWIPE_DELETED: 'message_swipe_deleted',
  CHARACTER_MESSAGE_RENDERED: 'character_message_rendered',
  USER_MESSAGE_RENDERED: 'user_message_rendered',
  GENERATION_STARTED: 'generation_started',
  GENERATION_STOPPED: 'generation_stopped',
  GENERATION_ENDED: 'generation_ended',
  CHARACTER_EDITED: 'character_edited',
  CHARACTER_DELETED: 'character_deleted',
  GROUP_UPDATED: 'group_updated',
  EXTENSIONS_LOADED: 'extensions_loaded',
  ONLINE_STATUS_CHANGED: 'online_status_changed',
  STREAM_TOKEN_RECEIVED: 'stream_token_received',
};

interface StHostCharacter {
  id: string;
  name: string;
  avatar: string;
  description: string;
  personality: string;
  scenario: string;
  first_mes: string;
}
interface StHostMessage {
  name: string;
  is_user: boolean;
  is_system: false;
  mes: string;
}
interface StHostContext {
  chatId: string;
  characterId: string;
  characters: StHostCharacter[];
  chat: StHostMessage[];
  name1: string;
  name2: string;
  groups: unknown[];
  groupId: null;
  chatMetadata: Record<string, unknown>;
  powerUserSettings: Record<string, unknown>;
  eventSource: null;
  event_types: Record<string, string>;
}
interface StRuntimeStatus {
  level: 'ok' | 'error';
  message: string;
}

const nonces = reactive(new Map<string, string>());
const statuses = reactive<Record<string, StRuntimeStatus>>({});
const activeId = ref('');
const frameEl = ref<HTMLIFrameElement | null>(null);

const enabled = computed<StCompatRecord[]>(() => plugins.stEnabled);
const active = computed<StCompatRecord | null>(() => enabled.value.find((ext) => ext.id === activeId.value) || null);
const activeNonce = computed(() => (activeId.value ? nonces.get(activeId.value) || '' : ''));
const frameKey = computed(() => (active.value ? `${active.value.id}:${activeNonce.value}` : ''));
const activeError = computed(() => {
  const status = activeId.value ? statuses[activeId.value] : null;
  return status?.level === 'error' ? status.message : '';
});

function extractText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return value.map(extractText).filter(Boolean).join('\n');
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    if (typeof obj.text === 'string') return obj.text;
    if (typeof obj.content === 'string') return obj.content;
  }
  return '';
}
function clipText(value: unknown, max: number): string {
  const text = extractText(value);
  return text.length > max ? `${text.slice(0, max)}…` : text;
}
function currentCharacterId(): string {
  return String(session.activeSession?.charId || catalog.selectedCharacterId || '');
}
function activeCharacterName(characterId: string): string {
  const character = catalog.characters.find((item) => item.id === characterId)
    || catalog.characters.find((item) => item.id === catalog.selectedCharacterId);
  return String(character?.name || FALLBACK_CHARACTER_NAME);
}
function messageText(message: Message): string {
  const candidates = Array.isArray(message.candidates) ? message.candidates : [];
  if (!candidates.length) return '';
  const rawIndex = Number(message.activeSwipe);
  const index = Number.isFinite(rawIndex) ? Math.min(Math.max(Math.trunc(rawIndex), 0), candidates.length - 1) : 0;
  return clipText(candidates[index], MAX_MESSAGE_CHARS);
}
// Everything below is a fresh plain snapshot: whitelisted fields only, no providers/configs/API keys.
function buildContext(): StHostContext {
  const chatId = String(session.activeId || '');
  const characterId = currentCharacterId();
  const name1 = USER_NAME;
  const name2 = activeCharacterName(characterId);
  const characters: StHostCharacter[] = catalog.characters.slice(0, MAX_CHARACTERS).map((character) => {
    const avatar = typeof character.avatar === 'string' && character.avatar.length <= MAX_AVATAR_CHARS ? character.avatar : '';
    return {
      id: String(character.id || ''),
      name: clipText(character.name, 256),
      avatar,
      description: clipText(character.description, MAX_CHARACTER_FIELD),
      personality: clipText(character.personality, MAX_CHARACTER_FIELD),
      scenario: clipText(character.scenario, MAX_CHARACTER_FIELD),
      first_mes: clipText(character.firstMes, MAX_CHARACTER_FIELD),
    };
  });
  const chat: StHostMessage[] = [];
  for (const message of session.messages) {
    if (!message || (message.role !== 'user' && message.role !== 'assistant')) continue;
    const isUser = message.role === 'user';
    chat.push({ name: isUser ? name1 : name2, is_user: isUser, is_system: false, mes: messageText(message) });
  }
  return {
    chatId,
    characterId,
    characters,
    chat: chat.length > MAX_CHAT_MESSAGES ? chat.slice(-MAX_CHAT_MESSAGES) : chat,
    name1,
    name2,
    groups: [],
    groupId: null,
    chatMetadata: {},
    powerUserSettings: {},
    eventSource: null,
    event_types: { ...EVENT_TYPES },
  };
}

function randomNonce(): string {
  const bytes = new Uint8Array(24);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}
function clearTransientState(): void {
  nonces.clear();
  for (const key of Object.keys(statuses)) delete statuses[key];
}
function deactivateExtension(): void {
  clearTransientState();
  activeId.value = '';
}
function activateExtension(id: string): void {
  if (!id) { deactivateExtension(); return; }
  if (activeId.value === id && nonces.has(id)) return;
  clearTransientState();
  activeId.value = id;
  nonces.set(id, randomNonce());
}
function selectExtension(id: string): void {
  if (!id || id === activeId.value || !enabled.value.some((ext) => ext.id === id)) return;
  activateExtension(id);
}
function tabStatus(ext: StCompatRecord): 'ok' | 'error' | 'idle' {
  const status = statuses[ext.id];
  return status?.level === 'error' ? 'error' : status?.level === 'ok' ? 'ok' : 'idle';
}

function frameSrc(ext: StCompatRecord): string {
  const nonce = nonces.get(ext.id) || '';
  const commit = String(ext.source?.commit || '').slice(0, 10);
  return `/st-extensions/${encodeURIComponent(ext.id)}/__compat__/frame.html?nonce=${encodeURIComponent(nonce)}&v=${encodeURIComponent(commit)}`;
}

// Target origin is '*' only because the sandboxed frame has an opaque origin; messages carry no credentials.
function postToFrame(extId: string, nonce: string, body: Record<string, unknown>): boolean {
  if (!extId || !nonce || activeId.value !== extId || nonces.get(extId) !== nonce) return false;
  const frame = frameEl.value;
  if (!frame || frame.dataset.stFrame !== extId) return false;
  const target = frame.contentWindow;
  if (!target) return false;
  try {
    target.postMessage({ source: 'itavern-st-host', nonce, ...body }, '*');
    return true;
  } catch {
    return false;
  }
}
function errorMessageOf(data: Record<string, any>): string {
  const raw = data.message ?? data.error ?? data.detail ?? '扩展运行出错';
  const message = clipText(raw, 4000).trim();
  return message || '扩展运行出错';
}

async function onMessage(event: MessageEvent): Promise<void> {
  const id = activeId.value;
  if (!id) return;
  const nonce = nonces.get(id) || '';
  const frame = frameEl.value;
  if (!nonce || !frame || event.source !== frame.contentWindow) return;
  const data = event.data;
  if (!data || typeof data !== 'object' || data.source !== 'itavern-st-compat' || data.nonce !== nonce) return;

  switch (data.type) {
    case 'hello': {
      let settings: Record<string, any> = {};
      try {
        const response = await plugins.getStSettings(id);
        settings = response.settings && typeof response.settings === 'object' ? response.settings : {};
      } catch {
        settings = {};
      }
      postToFrame(id, nonce, { type: 'init', settings, context: buildContext() });
      return;
    }
    case 'save-settings': {
      const settings = data.settings && typeof data.settings === 'object' ? data.settings : {};
      try { await plugins.saveStSettings(id, settings); } catch { /* best effort: the sandbox cannot surface host save errors */ }
      return;
    }
    case 'load-error':
    case 'error': {
      const message = errorMessageOf(data);
      statuses[id] = { level: 'error', message };
      plugins.reportSt(id, 'error', message).catch(() => {});
      return;
    }
    case 'activated': {
      statuses[id] = { level: 'ok', message: '已激活' };
      return;
    }
    default:
      return;
  }
}

watch(enabled, (list) => {
  const ids = list.map((ext) => ext.id);
  if (activeId.value && ids.includes(activeId.value) && nonces.has(activeId.value)) return;
  const next = activeId.value && ids.includes(activeId.value) ? activeId.value : (ids[0] || '');
  if (next) activateExtension(next);
  else deactivateExtension();
}, { immediate: true });

// Best-effort host events: a fresh snapshot always precedes chat/message events. Not the full SillyTavern event set.
watch(
  () => [session.activeId, session.messages.length] as const,
  ([chatId, length], previous) => {
    const id = activeId.value;
    const nonce = id ? nonces.get(id) || '' : '';
    if (!id || !nonce) return;
    const [previousChatId, previousLength] = previous || [chatId, length];
    if (chatId !== previousChatId) {
      if (postToFrame(id, nonce, { type: 'snapshot', context: buildContext() })) {
        postToFrame(id, nonce, { type: 'event', event: 'chat_id_changed', args: [chatId || ''] });
      }
      return;
    }
    if (length > previousLength) {
      const context = buildContext();
      if (!postToFrame(id, nonce, { type: 'snapshot', context })) return;
      if (session.loading) return;
      const added = session.messages.slice(previousLength, length)
        .filter((message) => message && (message.role === 'user' || message.role === 'assistant'));
      if (!added.length) return;
      let index = Math.max(0, context.chat.length - added.length);
      for (const message of added) {
        postToFrame(id, nonce, {
          type: 'event',
          event: message.role === 'user' ? 'message_sent' : 'message_received',
          args: [index],
        });
        index += 1;
      }
      return;
    }
    if (length < previousLength) postToFrame(id, nonce, { type: 'snapshot', context: buildContext() });
  },
);

onMounted(() => window.addEventListener('message', onMessage));
onBeforeUnmount(() => {
  window.removeEventListener('message', onMessage);
  clearTransientState();
  activeId.value = '';
});
</script>

<template>
  <div class="v-st-workspace" data-st-workspace>
    <header class="v-st-toolbar">
      <div class="v-st-brand">
        <span class="v-st-brand-glyph" aria-hidden="true">适</span>
        <strong class="v-st-brand-name">SillyTavern 兼容模式</strong>
        <span class="v-st-experimental">实验性</span>
      </div>
      <nav class="v-st-tabs" role="tablist" aria-label="已启用的 SillyTavern 兼容扩展">
        <button
          v-for="ext in enabled" :key="ext.id" class="v-st-tab" :class="{ active: ext.id === activeId }"
          type="button" role="tab" :aria-selected="ext.id === activeId" :data-st-tab="ext.id"
          :title="ext.name" @click="selectExtension(ext.id)"
        >
          <i class="v-st-tab-dot" :class="'is-' + tabStatus(ext)" aria-hidden="true"></i>
          <span class="v-st-tab-label">{{ ext.name }}</span>
        </button>
      </nav>
      <span class="v-st-sandbox-chip" title="iframe sandbox=&quot;allow-scripts&quot;，无同源权限">沙箱隔离</span>
    </header>

    <p class="v-st-note">
      <span class="v-st-note-mark" aria-hidden="true">◇</span>
      独立沙箱运行，与本应用主界面隔离：这里仅显示已启用且静态兼容的扩展界面，其他 ST 扩展不会出现在此处；每个扩展的设置单独保存。
    </p>

    <div v-if="activeError" class="v-st-runtime-error" data-st-runtime-error role="alert">
      <span class="v-st-runtime-error-tag">运行错误</span>
      <span class="v-st-runtime-error-text">{{ activeError }}</span>
    </div>

    <div v-if="active" class="v-st-frame-wrap">
      <iframe
        v-if="activeNonce"
        :key="frameKey"
        ref="frameEl"
        class="v-st-frame"
        :src="frameSrc(active)"
        sandbox="allow-scripts"
        referrerpolicy="no-referrer"
        :data-st-frame="active.id"
        :title="active.name + ' · SillyTavern 兼容扩展'"
      ></iframe>
    </div>
    <div v-else class="v-st-empty">
      <span class="v-st-empty-glyph" aria-hidden="true">适</span>
      <strong>暂无可显示的兼容扩展</strong>
      <p>在「插件」中启用通过前置检查的 SillyTavern 兼容扩展后，其界面会在这里以独立沙箱打开。</p>
    </div>
  </div>
</template>

<style scoped>
.v-st-workspace { height: 100%; min-width: 0; min-height: 0; display: flex; flex-direction: column; overflow: hidden; background: #16181c; color: #d8d5cf; font-family: var(--font-ui); }
.v-st-toolbar { flex: none; min-height: 46px; display: flex; align-items: center; gap: 12px; padding: 0 14px; background: #1b1c20; border-bottom: 1px solid #2b2e35; }
.v-st-brand { flex: none; display: flex; align-items: center; gap: 8px; min-width: 0; }
.v-st-brand-glyph { display: grid; place-items: center; width: 24px; height: 24px; border: 1px solid #5a4229; border-radius: 6px; background: #2b2119; color: #f1b581; font: 600 12px/1 var(--font-serif); }
.v-st-brand-name { color: #f0ece5; font-size: 12.5px; font-weight: 600; letter-spacing: .02em; white-space: nowrap; }
.v-st-experimental { padding: 1px 6px; border: 1px solid #6b4e22; border-radius: 999px; background: rgba(208, 162, 21, .08); color: #e5c48e; font-size: 9px; line-height: 1.55; letter-spacing: .06em; white-space: nowrap; }
.v-st-tabs { flex: 1; min-width: 0; display: flex; align-items: center; gap: 4px; overflow-x: auto; padding: 4px 0; scrollbar-width: thin; }
.v-st-tab { flex: none; display: inline-flex; align-items: center; gap: 6px; height: 30px; max-width: 220px; padding: 0 11px; border: 1px solid transparent; border-radius: 8px; background: transparent; color: #a9adb5; font-size: 11.5px; line-height: 1; transition: background .15s, color .15s, border-color .15s; }
.v-st-tab:hover { background: #24272d; color: #e8e5df; }
.v-st-tab.active { background: #282c34; border-color: #3d434e; color: #fff6ea; box-shadow: inset 0 1px 0 rgba(255, 255, 255, .035); }
.v-st-tab:focus-visible { outline: 2px solid #e08a4e; outline-offset: 1px; }
.v-st-tab-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.v-st-tab-dot { flex: none; width: 6px; height: 6px; border-radius: 50%; background: #6b7280; }
.v-st-tab-dot.is-ok { background: #86c9a3; box-shadow: 0 0 6px rgba(134, 201, 163, .65); }
.v-st-tab-dot.is-error { background: #f08a7c; box-shadow: 0 0 6px rgba(240, 138, 124, .65); }
.v-st-sandbox-chip { flex: none; padding: 2px 7px; border: 1px solid #343a44; border-radius: 999px; color: #9aa3b0; font-size: 9.5px; letter-spacing: .04em; white-space: nowrap; }
.v-st-note { flex: none; display: flex; align-items: center; gap: 6px; margin: 0; padding: 6px 14px; border-bottom: 1px solid #25282f; background: #17191d; color: #8f98a3; font-size: 10.5px; line-height: 1.6; }
.v-st-note-mark { color: #d9a05f; font-size: 9px; }
.v-st-runtime-error { flex: none; display: flex; align-items: flex-start; gap: 8px; padding: 7px 14px; border-bottom: 1px solid #6b2f2a; background: #2a1c1c; color: #efb8b0; font-size: 11px; line-height: 1.65; }
.v-st-runtime-error-tag { flex: none; padding: 1px 6px; border: 1px solid rgba(240, 163, 154, .45); border-radius: 4px; color: #ffd4cd; font-size: 9px; font-weight: 600; line-height: 1.65; letter-spacing: .04em; }
.v-st-runtime-error-text { flex: 1; min-width: 0; overflow-wrap: anywhere; white-space: pre-wrap; }
.v-st-frame-wrap { flex: 1; min-height: 0; min-width: 0; display: flex; background: #16181c; position: relative; }
.v-st-frame { flex: 1; display: block; width: 100%; height: 100%; min-height: 0; border: 0; background: #16181c; }
.v-st-empty { flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 8px; padding: 24px; text-align: center; background: #16181c; color: #8f98a3; }
.v-st-empty-glyph { display: grid; place-items: center; width: 42px; height: 42px; margin-bottom: 2px; border: 1px solid #343a44; border-radius: 11px; background: #1d2026; color: #c7a176; font: 500 19px/1 var(--font-serif); }
.v-st-empty strong { color: #e6e1d8; font-size: 13px; font-weight: 600; }
.v-st-empty p { max-width: 440px; margin: 0; color: #8f98a3; font-size: 11px; line-height: 1.75; }
@media (max-width: 700px) {
  .v-st-sandbox-chip { display: none; }
  .v-st-toolbar { gap: 8px; padding: 0 10px; }
  .v-st-brand-name { font-size: 11.5px; }
  .v-st-note { padding: 6px 10px; align-items: flex-start; }
  .v-st-note-mark { margin-top: 2px; }
}
</style>
