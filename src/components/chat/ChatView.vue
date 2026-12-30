<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import type { Session } from '../../types';
import { useAppStore } from '../../stores/app';
import { useCatalogStore } from '../../stores/catalog';
import { useSessionStore } from '../../stores/session';
import { useChatStore } from '../../stores/chat';
import { useChatOptionsStore } from '../../stores/chatOptions';
import { useSettingsStore } from '../../stores/settings';
import { useToastStore } from '../../stores/toast';
import { conversationBgStyle } from '../../utils/appearance';
import { paletteFromUploadedBackground, paletteNeedsExtraction, paletteSwatches, resolveSessionPalette, sessionPaletteStyle, sessionPaletteDescription } from '../../utils/sessionPalette';
import MessageList from './MessageList.vue';
import ChatComposer from './ChatComposer.vue';
import ContextInspector from '../inspector/ContextInspector.vue';
import ChatBackstage from './ChatBackstage.vue';

const app = useAppStore();
const catalog = useCatalogStore();
const session = useSessionStore();
const chat = useChatStore();
const replyOptions = useChatOptionsStore();
const settings = useSettingsStore();
const toast = useToastStore();

const convQuery = ref('');
const mobileActionsOpen = ref(false);
const threadActionsRef = ref<HTMLElement | null>(null);
const sessionSettingsOpen = ref(false);
const editTitle = ref('');
const editPinned = ref(false);
const confirmDelete = ref(false);
const bgKinds = [{ id: 'none', label: '无背景' }, { id: 'harbor', label: '港雾' }, { id: 'letter', label: '信笺' }];

const active = computed(() => session.activeSession);
const char = computed(() => catalog.characters.find((c) => c.id === active.value?.charId) || null);
const chatProviders = computed(() => settings.providers.filter((p) => (p.kind || 'chat') === 'chat' && p.baseUrl && p.model));
const chatPresets = computed(() => catalog.presets.filter((p) => (p.kind || 'chat') === 'chat'));
const threadTitle = computed(() => char.value?.name || active.value?.title || '空白对话');
const modelSourceValue = computed(() => {
  const current = active.value;
  if (!current) return '';
  if (current.configId) return `config:${current.configId}`;
  if (current.directProviderId) return `model:${current.directProviderId}`;
  return chat.contextData?.modelSource === 'global' ? 'global' : '';
});
const filteredSessions = computed(() => {
  const q = convQuery.value.trim().toLowerCase();
  return session.sessions.filter((s) => !q || (s.title || '').toLowerCase().includes(q) || (s.preview || '').toLowerCase().includes(q));
});
const appearance = computed(() => active.value?.appearance || {});
const bgKind = computed(() => appearance.value.kind || appearance.value.background || 'none');
const bgStyle = computed(() => conversationBgStyle(active.value?.appearance, settings.prefs.conversationBg));
const hasBg = computed(() => Object.keys(bgStyle.value).length > 0);
const paletteStyle = computed(() => sessionPaletteStyle(active.value?.appearance));
const bgPalette = computed(() => resolveSessionPalette(active.value?.appearance));
const bgPaletteDesc = computed(() => sessionPaletteDescription(active.value?.appearance));
let paletteJob = 0;

async function ensureAutoPalette() {
  const current = active.value;
  if (!current) return;
  const need = paletteNeedsExtraction(current.appearance);
  if (!need) return;
  const sid = current.id;
  const job = ++paletteJob;
  try {
    const sampled = await import('../../utils/palette').then((m) => m.extractPaletteFromImageSource(need.src));
    if (job !== paletteJob || session.activeId !== sid) return;
    const palette = need.kind === 'custom'
      ? { ...sampled.colors, source: 'custom', key: need.key }
      : { ...sampled.colors, source: need.key };
    await chat.updateSessionAppearance((a) => {
      const nowKind = a.kind || a.background || 'none';
      if (need.kind === 'custom' && (nowKind !== 'custom' || (a.customBg || a.custom || '') !== need.src)) return a;
      if (need.kind === 'builtin' && nowKind !== need.key.replace('builtin:', '')) return a;
      return { ...a, palette };
    });
  } catch { /* palette extraction is best-effort; the global theme stays as fallback */ }
}

watch(() => [session.activeId, active.value?.appearance?.kind, active.value?.appearance?.background, active.value?.appearance?.customBg, active.value?.appearance?.custom, active.value?.appearance?.palette?.source, active.value?.appearance?.palette?.key], () => { ensureAutoPalette(); }, { immediate: true });
watch(() => session.activeId, (id) => { if (id) chat.refreshContext().catch(() => {}); });
// Fullscreen is an explicit choice for an open conversation; an empty workspace must always keep host navigation.
watch(active, (current) => { if (!current && chat.fullscreen) chat.fullscreen = false; }, { immediate: true });
watch(() => [session.activeId, chat.fullscreen], () => { mobileActionsOpen.value = false; });
function onMobileActionsPointerDown(e: PointerEvent) {
  if (!mobileActionsOpen.value) return;
  const root = threadActionsRef.value;
  if (root && e.target instanceof Node && !root.contains(e.target)) mobileActionsOpen.value = false;
}
function onMobileActionsKeydown(e: KeyboardEvent) {
  if (e.key !== 'Escape' || !mobileActionsOpen.value) return;
  e.stopPropagation();
  mobileActionsOpen.value = false;
  threadActionsRef.value?.querySelector<HTMLButtonElement>('.v-mobile-actions-btn')?.focus();
}
onMounted(() => {
  if (session.activeId) chat.refreshContext().catch(() => {});
  document.addEventListener('pointerdown', onMobileActionsPointerDown, true);
  document.addEventListener('keydown', onMobileActionsKeydown);
});
onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', onMobileActionsPointerDown, true);
  document.removeEventListener('keydown', onMobileActionsKeydown);
});

// Suggestions belong only to the latest settled, persisted assistant reply of the visible session.
watch(() => {
  const list = session.messages;
  const last = list[list.length - 1];
  const ctx = chat.contextData;
  return [
    !!settings.prefs.replyOptions, session.activeId, session.messagesSessionId, chat.isStreaming, !!chat.streamingId,
    last?.id || '', last?.role || '', last?.updatedAt || '', last?.activeSwipe ?? 0, last?.streaming ? '1' : '0',
    last?.role === 'assistant' ? String(last.candidates[last.activeSwipe] || '').trim() : '',
    ctx?.sessionId || '', !!ctx?.resolvedConfig, ctx?.configId || '', ctx?.directProviderId || '', ctx?.presetId || '',
  ];
}, () => {
  const list = session.messages;
  const last = list[list.length - 1];
  const ctx = chat.contextData;
  const sid = session.activeId;
  const text = last?.role === 'assistant' ? String(last.candidates[last.activeSwipe] || '').trim() : '';
  const available = !!settings.prefs.replyOptions && !!sid && session.messagesSessionId === sid && !!last && last.role === 'assistant'
    && !chat.isStreaming && !chat.streamingId && !last.streaming && !!last.updatedAt && !!text
    && !!ctx?.sessionId && ctx.sessionId === sid && !!ctx.resolvedConfig && !!(ctx.configId || ctx.directProviderId);
  if (!available) { replyOptions.clear(); return; }
  const route = ctx.configId ? { configId: ctx.configId } : { directProviderId: ctx.directProviderId, presetId: ctx.presetId || null };
  replyOptions.load(sid, last.id, route, `${last.updatedAt}|${last.activeSwipe}`).catch(() => {});
}, { immediate: true });

async function newConversation() {
  const created = await chat.createConversation();
  if (created) chat.mobileConvsOpen = false;
}
async function switchTo(id: string) {
  // Collapse the overlay list before switching so it also hides when the tapped row is already active.
  chat.mobileConvsOpen = false;
  await chat.switchConversation(id);
}
async function openSettingsFor(s: Session) {
  if (s.id !== session.activeId) await chat.switchConversation(s.id);
  await openSessionSettings();
}
async function openSessionSettings() {
  if (!active.value) return;
  editTitle.value = active.value.title;
  editPinned.value = active.value.pinned;
  confirmDelete.value = false;
  sessionSettingsOpen.value = true;
  chat.mobileConvsOpen = false;
  mobileActionsOpen.value = false;
}
async function saveSessionMeta() {
  if (!active.value) return;
  if (!editTitle.value.trim()) { toast.notify('会话名称不能为空', { kind: 'error' }); return; }
  await session.updateSession(active.value.id, { title: editTitle.value.trim(), pinned: editPinned.value });
  sessionSettingsOpen.value = false;
}
async function onModelSourceChange(e: Event) {
  if (!active.value) return;
  const value = (e.target as HTMLSelectElement).value;
  if (!value || value === 'global') return;
  mobileActionsOpen.value = false;
  try {
    if (value.startsWith('config:')) {
      await session.updateSession(active.value.id, { configId: value.slice(7) });
      toast.notify('本会话改用所选配置（模型与预设）');
    } else if (value.startsWith('model:')) {
      await session.updateSession(active.value.id, { directProviderId: value.slice(6), presetId: null });
      toast.notify('本会话直接使用所选对话模型，按模型默认参数调用');
    }
    await chat.refreshContext();
  } catch (err) { toast.notify('切换对话模型失败：' + (err instanceof Error ? err.message : String(err)), { kind: 'error' }); chat.refreshContext().catch(() => {}); }
}
async function onDirectPresetChange(e: Event) {
  if (!active.value?.directProviderId) return;
  const presetId = (e.target as HTMLSelectElement).value || null;
  mobileActionsOpen.value = false;
  try {
    await session.updateSession(active.value.id, { directProviderId: active.value.directProviderId, presetId });
    toast.notify(presetId ? '已为直接模型叠加所选预设' : '已切换为模型默认参数');
    await chat.refreshContext();
  } catch (err) { toast.notify('切换预设失败：' + (err instanceof Error ? err.message : String(err)), { kind: 'error' }); chat.refreshContext().catch(() => {}); }
}
async function setBgKind(kind: string) {
  await chat.updateSessionAppearance((a) => ({ ...a, kind, background: kind, palette: null, customBg: kind === 'custom' ? (a.customBg || a.custom || '') : (a.customBg || ''), dim: a.dim ?? 0.68 }));
  if (kind !== 'none' && kind !== 'custom') toast.notify(`已设置对话背景，并自动匹配${kind === 'harbor' ? '港雾' : '信笺'}配色`);
}
async function chooseBg(e: Event) {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) return;
  if (!file.type.startsWith('image/')) { toast.notify('请选择图片文件', { kind: 'error' }); input.value = ''; return; }
  try {
    const { dataUrl, palette } = await paletteFromUploadedBackground(file);
    await chat.updateSessionAppearance((a) => ({ ...a, kind: 'custom', background: 'custom', customBg: dataUrl, custom: dataUrl, palette, dim: a.dim ?? 0.68 }));
    toast.notify('已设置当前会话背景，并从图片自动取色到对话框配色');
  } catch (err) { toast.notify((err instanceof Error ? err.message : String(err)) || '背景处理失败', { kind: 'error' }); }
  input.value = '';
}
async function setBgDim(e: Event) {
  const dim = Number((e.target as HTMLInputElement).value);
  await chat.updateSessionAppearance((a) => ({ ...a, dim }));
}
async function clearBg() {
  await chat.updateSessionAppearance((a) => ({ kind: 'none', background: 'none', palette: null, custom: '', customBg: '', dim: a.dim ?? 0.68 }));
}
async function removeSession() {
  if (!active.value) return;
  await chat.deleteConversation(active.value.id);
  sessionSettingsOpen.value = false;
  confirmDelete.value = false;
}
</script>

<template>
  <div class="v-chat-layout" :class="{ 'is-fullscreen': chat.fullscreen, 'is-inspector-open': chat.inspectorOpen && !chat.fullscreen }">
    <button v-if="chat.fullscreen && chat.mobileConvsOpen" class="v-fullscreen-conv-scrim" type="button" aria-label="关闭会话列表" @click="chat.mobileConvsOpen = false"></button>
    <aside v-if="!chat.fullscreen || chat.mobileConvsOpen" class="v-conv-sidebar" :class="{ 'mobile-open': chat.mobileConvsOpen, 'is-fullscreen-drawer': chat.fullscreen }">
      <div class="v-conv-head">
        <div class="v-conv-head-title"><strong>会话</strong><span class="foot-note">{{ session.sessions.length }} 个</span></div>
        <div class="v-conv-head-actions">
          <button class="btn btn-primary btn-sm" type="button" @click="newConversation">＋ 新会话</button>
          <button class="icon-btn xs v-mobile-convs-close" type="button" title="关闭会话列表" aria-label="关闭会话列表" @click="chat.mobileConvsOpen = false">×</button>
        </div>
      </div>
      <div class="search-box v-conv-search">
        <input id="conv-search" v-model="convQuery" type="text" placeholder="搜索会话…" autocomplete="off" />
      </div>
      <div class="v-conv-list">
        <div v-for="s in filteredSessions" :key="s.id" class="v-conv-row" :class="{ active: s.id === session.activeId }">
          <button class="v-conv-select" type="button" :data-id="s.id" @click="switchTo(s.id)">
            <span class="v-conv-title"><span v-if="s.pinned" class="v-pin">◆</span><span class="v-conv-title-text">{{ s.title }}</span></span>
            <span class="v-conv-preview">{{ s.preview || '还没有消息' }}</span>
            <span class="v-conv-meta mono">{{ s.messageCount.toLocaleString() }} 条</span>
          </button>
          <button class="icon-btn xs v-conv-more" type="button" title="会话设置" aria-label="会话设置" @click="openSettingsFor(s)">⋯</button>
        </div>
        <div v-if="!filteredSessions.length" class="empty-block">
          <strong>{{ session.sessions.length ? '没有匹配的会话' : '还没有会话' }}</strong>
          <p>点上方「新会话」开始——需要先在角色库里有角色。</p>
        </div>
      </div>
    </aside>

    <section class="v-thread" :class="{ 'has-bg': hasBg }" :style="paletteStyle" :data-session-palette="bgPalette ? bgPalette.source : 'none'">
      <div v-if="active" class="v-thread-bg" :class="{ 'has-bg': hasBg }" :style="bgStyle" aria-hidden="true"></div>
      <template v-if="active">
        <header class="v-thread-head">
          <button v-if="chat.fullscreen" class="v-text-btn v-fullscreen-convs-btn" type="button" data-testid="chat-conv-toggle" :aria-expanded="!!chat.mobileConvsOpen" @click="chat.mobileConvsOpen = !chat.mobileConvsOpen">会话</button>
          <button v-if="!chat.fullscreen" class="v-text-btn v-mobile-convs-btn" type="button" @click="chat.mobileConvsOpen = !chat.mobileConvsOpen">会话</button>
          <div class="v-thread-title-group">
            <strong class="thread-title"><span class="thread-title-text">{{ threadTitle }}</span><span v-if="char?.version" class="version">{{ char.version }}</span><span v-if="chat.fullscreen" class="v-chat-live-state" :class="{ live: chat.isStreaming, idle: !chat.contextData?.resolvedConfig }" data-testid="chat-live-state"><i></i>{{ chat.isStreaming ? '生成中' : chat.contextData?.resolvedConfig ? '就绪' : '未选择模型' }}</span></strong>
            <span class="v-thread-sub">{{ !char || active.title === char?.name ? (active.preview || '还没有消息') : active.title }}</span>
          </div>
          <div ref="threadActionsRef" class="v-thread-actions" :class="{ 'is-open': mobileActionsOpen }">
            <div id="thread-actions-panel" class="v-thread-action-items">
              <select class="select v-preset-select" aria-label="本会话模型来源" data-chat-config-select :value="modelSourceValue" @change="onModelSourceChange">
                <option v-if="!modelSourceValue || modelSourceValue === 'global'" value="global">{{ settings.activeChatConfig ? '跟随全局 · ' + settings.activeChatConfig.name : '请选择对话模型或配置' }}</option>
                <optgroup label="使用配置（模型 + 预设）">
                  <option v-for="c in settings.chatConfigs" :key="c.id" :value="'config:' + c.id" :disabled="!c.valid">配置 · {{ c.name }}{{ c.isDefault ? ' · 默认' : '' }}{{ c.valid ? '' : '（失效）' }}</option>
                </optgroup>
                <optgroup label="直接使用对话模型">
                  <option v-for="p in chatProviders" :key="p.id" :value="'model:' + p.id">模型 · {{ p.name }}（{{ p.model }}）</option>
                </optgroup>
              </select>
              <select v-if="active.directProviderId" class="select v-preset-select v-direct-preset-select" aria-label="直接模型叠加预设（可选）" data-chat-direct-preset :value="active.presetId || ''" @change="onDirectPresetChange">
                <option value="">模型默认参数（不叠加预设）</option>
                <option v-for="p in chatPresets" :key="p.id" :value="p.id">预设 · {{ p.name }}</option>
              </select>
              <button class="btn btn-secondary btn-sm v-chat-action-secondary" type="button" title="本轮上下文 F2" @click="chat.inspectorOpen = !chat.inspectorOpen; mobileActionsOpen = false">上下文</button>
              <button class="btn btn-secondary btn-sm v-chat-backstage-btn" :class="{ 'is-active': chat.backstageOpen }" type="button" data-testid="chat-backstage-toggle" :aria-expanded="chat.backstageOpen" @click="chat.backstageOpen = !chat.backstageOpen; mobileActionsOpen = false">后台</button>
              <button class="btn btn-secondary btn-sm v-chat-fullscreen-toggle" type="button" data-testid="chat-fullscreen-toggle" @click="chat.fullscreen = !chat.fullscreen">{{ chat.fullscreen ? '退出全屏' : '全屏' }}</button>
              <button id="conv-settings-btn" class="btn btn-secondary btn-sm v-chat-action-secondary" type="button" @click="openSessionSettings">会话设置</button>
            </div>
            <button class="btn btn-secondary btn-sm v-mobile-actions-btn" type="button" data-testid="chat-more-actions" title="更多操作" aria-label="更多操作" aria-haspopup="true" aria-controls="thread-actions-panel" :aria-expanded="mobileActionsOpen" @click="mobileActionsOpen = !mobileActionsOpen"><span aria-hidden="true">⋯</span></button>
          </div>
        </header>
        <div class="v-thread-body">
          <MessageList />
          <ChatComposer />
        </div>
      </template>
      <div v-else class="empty-hero v-chat-empty">
        <h2>还没有会话</h2>
        <p>先导入或新建一个角色，再开始对话。</p>
        <div class="v-empty-actions">
          <button class="btn btn-primary" type="button" @click="app.setView('library')">去角色库</button>
          <button class="btn btn-secondary" type="button" @click="app.setView('import')">导入角色卡</button>
        </div>
      </div>
    </section>

    <ContextInspector v-if="chat.inspectorOpen && !chat.fullscreen && active" />
    <ChatBackstage :open="chat.backstageOpen && !!active" @close="chat.backstageOpen = false" />

    <div v-if="sessionSettingsOpen && active" class="overlay-layer">
      <div class="overlay-scrim" @click="sessionSettingsOpen = false"></div>
      <aside class="overlay-drawer v-session-drawer" role="dialog" aria-modal="true" aria-label="会话设置">
        <header class="overlay-head">
          <div><div class="overlay-title">会话设置</div><div class="overlay-sub">{{ char?.name || '空白对话' }} · {{ active.messageCount.toLocaleString() }} 条消息</div></div>
          <button class="icon-btn" type="button" aria-label="关闭会话设置" @click="sessionSettingsOpen = false">×</button>
        </header>
        <div class="drawer-body">
          <div class="v-form-block">
            <label class="form-row"><span>会话名称</span><input id="session-title-input" v-model="editTitle" class="input" type="text" maxlength="60" /></label>
            <label class="v-check-row"><input v-model="editPinned" type="checkbox" /> 置顶这个会话</label>
          </div>
          <div class="v-form-block">
            <div class="field-label">对话背景（只作用于当前会话）</div>
            <div class="v-bg-options">
              <button v-for="k in bgKinds" :key="k.id" class="v-bg-option" :class="{ active: bgKind === k.id }" type="button" @click="setBgKind(k.id)">
                <span class="v-bg-thumb" :style="k.id === 'none' ? {} : { backgroundImage: `url(/backgrounds/${k.id}.svg)` }"></span><span>{{ k.label }}</span>
              </button>
              <label class="v-bg-option" :class="{ active: bgKind === 'custom' }">
                <span class="v-bg-thumb" :style="appearance.customBg || appearance.custom ? { backgroundImage: `url(${appearance.customBg || appearance.custom})` } : {}"></span><span>上传图片</span>
                <input type="file" accept="image/*" hidden @change="chooseBg" />
              </label>
            </div>
            <div class="setting-row">
              <label for="chat-bg-dim">压暗</label>
              <input id="chat-bg-dim" type="range" min="0" max="0.85" step="0.02" :value="appearance.dim ?? 0.68" :disabled="bgKind === 'none'" @input="setBgDim" />
              <output class="mono">{{ Math.round((appearance.dim ?? 0.68) * 100) }}%</output>
            </div>
            <div v-if="bgKind !== 'none'" class="v-session-palette" data-chat-palette>
              <span v-if="bgPalette" class="v-session-palette-swatches"><i v-for="c in paletteSwatches(bgPalette)" :key="c" :style="{ background: c }"></i></span>
              <span>{{ bgPaletteDesc }}</span>
            </div>
            <button v-if="bgKind !== 'none'" class="v-text-btn" type="button" @click="clearBg">清除当前会话背景</button>
          </div>
          <div class="v-form-block v-danger-zone">
            <div class="field-label">危险操作</div>
            <button class="btn btn-secondary btn-sm" type="button" @click="confirmDelete = true">删除会话</button>
            <div v-if="confirmDelete" class="v-inline-confirm" role="alert">
              <span>删除会话「{{ active.title }}」及仅属于它的会话级记忆？</span>
              <button class="btn btn-danger btn-sm" type="button" @click="removeSession">确认删除</button>
              <button class="btn btn-secondary btn-sm" type="button" @click="confirmDelete = false">取消</button>
            </div>
          </div>
        </div>
        <footer class="overlay-foot">
          <span class="foot-note">变更会即时写入 SQLite</span>
          <div class="v-foot-actions">
            <button class="btn btn-secondary btn-sm" type="button" @click="sessionSettingsOpen = false">取消</button>
            <button class="btn btn-primary btn-sm" type="button" @click="saveSessionMeta">保存</button>
          </div>
        </footer>
      </aside>
    </div>
  </div>
</template>
