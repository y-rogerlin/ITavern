<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, watch } from 'vue';
import { useAppStore } from './stores/app';
import { useSettingsStore } from './stores/settings';
import { useChatStore } from './stores/chat';
import { useToastStore } from './stores/toast';
import { useImportStore } from './stores/import';
import { usePluginsStore } from './stores/plugins';
import type { ViewId } from './types';
import ChatView from './components/chat/ChatView.vue';
import LibraryView from './components/library/LibraryView.vue';
import ImportView from './components/import/ImportView.vue';
import WorldView from './components/world/WorldView.vue';
import ConfigView from './components/config/ConfigView.vue';
import MemoryView from './components/memory/MemoryView.vue';
import AppearanceView from './components/appearance/AppearanceView.vue';
import PluginCenter from './components/plugins/PluginCenter.vue';
import StCompatWorkspace from './components/plugins/StCompatWorkspace.vue';
import SettingsDrawer from './components/settings/SettingsDrawer.vue';
import CommandPalette from './components/CommandPalette.vue';

const app = useAppStore();
const settings = useSettingsStore();
const chat = useChatStore();
const toast = useToastStore();
const imports = useImportStore();
const plugins = usePluginsStore();
const baseTabs: { id: ViewId; label: string; glyph: string }[] = [
  { id: 'chat', label: '对话', glyph: '语' }, { id: 'library', label: '角色库', glyph: '角' }, { id: 'import', label: '导入', glyph: '入' },
  { id: 'worldbook', label: '世界书', glyph: '册' }, { id: 'config', label: '配置', glyph: '配' }, { id: 'memory', label: '记忆', glyph: '忆' }, { id: 'appearance', label: '外观', glyph: '色' },
  { id: 'plugins', label: '插件', glyph: '拼' },
];
// The 剧情 workspace only exists while the external stage plugin is installed AND enabled.
// The ST 扩展 workspace only exists while at least one sandboxed compatibility extension is enabled.
const tabs = computed(() => {
  const list = [...baseTabs];
  if (plugins.stageEnabled) list.splice(1, 0, { id: 'stage' as ViewId, label: '剧情', glyph: '剧' });
  if (plugins.stEnabled.length) list.push({ id: 'compat' as ViewId, label: 'ST 扩展', glyph: '适' });
  return list;
});
const views: Record<string, any> = { chat: ChatView, plugins: PluginCenter, library: LibraryView, import: ImportView, worldbook: WorldView, config: ConfigView, memory: MemoryView, appearance: AppearanceView, compat: StCompatWorkspace };
const activeComponent = computed(() => {
  if (app.view === 'stage') return plugins.stageEnabled ? null : ChatView;
  if (app.view === 'compat') return plugins.stEnabled.length ? StCompatWorkspace : ChatView;
  return views[app.view] || ChatView;
});
const connectedLabel = computed(() => settings.activeChatConfig?.name || '未选对话配置');
function openConfig(tab: 'models' | 'presets' | 'configs') { app.configTab = tab; app.view = 'config'; }
const importCount = computed(() => imports.rows.filter((r) => r.status === 'ready' || r.status === 'review' || r.status === 'error').length);

function onKey(e: KeyboardEvent) {
  const target = e.target as HTMLElement | null;
  const tag = target?.tagName || '';
  const typing = ['INPUT', 'TEXTAREA', 'SELECT'].includes(tag) || target?.isContentEditable;
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); app.commandOpen = !app.commandOpen; return; }
  if (e.key === 'Escape') {
    if (app.commandOpen) { app.commandOpen = false; return; }
    if (app.settingsOpen) { app.settingsOpen = false; return; }
    if (app.view === 'plugins') { app.setView('chat'); return; }
    if (app.view === 'chat' && chat.backstageOpen) { chat.backstageOpen = false; return; }
    if (chat.fullscreen) { chat.fullscreen = false; return; }
    if (chat.isStreaming && document.activeElement?.closest('.v-composer')) { chat.stopGeneration(); return; }
  }
  if ((e.ctrlKey || e.metaKey) && !typing && /^[1-9]$/.test(e.key)) { const tab = tabs.value[Number(e.key) - 1]; if (tab) { e.preventDefault(); app.setView(tab.id); } return; }
  if (e.key === 'F2' && app.view === 'chat' && !typing) { e.preventDefault(); chat.inspectorOpen = !chat.inspectorOpen; }
}
onMounted(() => {
  if (window.innerWidth < 1500) chat.inspectorOpen = false;
  app.load();
  plugins.load();
  plugins.loadSt();
  window.addEventListener('keydown', onKey);
});
onBeforeUnmount(() => window.removeEventListener('keydown', onKey));
watch(() => settings.prefs, () => settings.apply(), { deep: true });
// Disabling or uninstalling the plugin while 剧情 is open returns to chat; legacy settings.stage.enabled is ignored here.
watch(() => plugins.stageEnabled, (enabled) => { if (!enabled && app.view === 'stage') app.setView('chat'); });
// Disabling or uninstalling the last enabled compatibility extension returns to chat and removes the ST 扩展 tab.
watch(() => plugins.stEnabled.length, (count) => { if (!count && app.view === 'compat') app.setView('chat'); }, { immediate: true });
</script>

<template>
  <div id="ui-bg" aria-hidden="true"></div>
  <div id="app" :class="{ 'is-chat-immersive': app.view === 'chat' && chat.fullscreen, 'is-chat-backstage': app.view === 'chat' && chat.backstageOpen }">
    <header class="topbar">
      <button class="brand" type="button" title="ITavern · 对话工作台" @click="app.setView('chat')">
        <span class="brand-mark brand-glyph" aria-hidden="true">IT</span>
        <span class="brand-name">ITavern</span>
      </button>
      <nav class="ws-tabs" aria-label="工作区">
        <button v-for="t in tabs" :key="t.id" class="ws-tab" :class="{ active: app.view === t.id }" :data-id="t.id" @click="app.setView(t.id)">
          <span class="v-tab-glyph">{{ t.glyph }}</span><span>{{ t.label }}</span>
          <span v-if="t.id === 'import' && importCount" class="nav-count">{{ importCount }}</span>
        </button>
      </nav>
      <div class="topbar-right">
        <button class="cmd-trigger" type="button" title="命令板 Ctrl+K" @click="app.commandOpen = true">
          <span class="v-keycap">⌘</span><span class="cmd-label">命令</span><span class="kbd">Ctrl K</span>
        </button>
        <button class="connection" :class="{ 'is-on': settings.connected }" type="button" title="当前对话配置 · 点击进入配置工作区" data-topbar-config @click="openConfig('configs')">
          <span class="sq" :class="settings.connected ? 'ok' : 'muted'"></span><span class="conn-label">{{ connectedLabel }}</span>
        </button>
        <button class="icon-btn" type="button" title="设置" aria-label="设置" @click="app.settingsOpen = true; app.settingsTab = 'data'">⚙</button>
      </div>
    </header>
    <main id="main">
      <div v-if="app.loading && !app.loaded" class="v-app-loading" role="status" aria-live="polite" data-testid="app-loading">
        <div class="v-app-loading-mark" aria-hidden="true">IT</div>
        <div class="v-app-loading-copy"><strong>正在载入工作台</strong><span>{{ app.loadPhase }}</span></div>
        <div class="v-app-progress" role="progressbar" aria-label="工作台载入进度" aria-valuemin="0" aria-valuemax="100" :aria-valuenow="app.loadProgress"><i :style="{ width: app.loadProgress + '%' }"></i></div>
        <span class="v-app-progress-value mono">{{ app.loadProgress }}%</span>
      </div>
      <div v-else-if="app.error && !app.loaded" class="v-error-screen">
        <h1>无法连接 ITavern 后端</h1>
        <p>{{ app.error }}</p>
        <pre>python -m backend.main --port 8765</pre>
        <p class="foot-note">先运行后端再打开 http://127.0.0.1:8765/；本页面需要真实 SQLite 与规范化 API。</p>
        <button class="btn btn-primary" @click="app.load()">重试</button>
      </div>
      <template v-else-if="app.view === 'stage'">
        <iframe
          v-if="plugins.stageEnabled"
          class="v-plugin-frame"
          :src="plugins.stageFrontendUrl"
          :title="(plugins.stagePlugin?.name || '剧情') + ' · 插件工作区'"
          data-plugin-frame="stage"
          allow="fullscreen"
          allowfullscreen
        ></iframe>
        <div v-else class="empty-block tall"><strong>剧情插件未启用，正在返回对话…</strong></div>
      </template>
      <component v-else :is="activeComponent" />
      <div v-if="app.error && app.loaded" class="v-offline-banner" role="status">无法连接后端，当前显示本地缓存（会话列表与最近消息只读）· {{ app.error }}</div>
    </main>
    <div v-if="toast.text" class="v-toast" :class="'is-' + toast.kind" role="status" aria-live="polite">
      <span class="v-toast-text">{{ toast.text }}</span>
      <button v-if="toast.actionLabel" class="btn btn-secondary btn-sm" type="button" @click="toast.runAction()">{{ toast.actionLabel }}</button>
      <button class="icon-btn xs" type="button" aria-label="关闭提示" @click="toast.clear()">×</button>
    </div>
    <SettingsDrawer v-if="app.settingsOpen" />
    <CommandPalette v-if="app.commandOpen" />
  </div>
</template>

<style scoped>
.v-plugin-frame { display: block; width: 100%; height: 100%; box-sizing: border-box; padding: 0 env(safe-area-inset-right, 0px) env(safe-area-inset-bottom, 0px) env(safe-area-inset-left, 0px); border: 0; background: var(--surface-canvas); }
.v-app-loading { min-height: calc(100dvh - 54px); display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 12px; padding: 30px; background: radial-gradient(560px 280px at 50% 40%, rgba(218,112,44,.1), transparent 72%), var(--surface-canvas); }
.v-app-loading-mark { width: 42px; height: 42px; display: grid; place-items: center; border: 1px solid rgba(229,143,87,.55); border-radius: 11px; background: rgba(218,112,44,.1); color: var(--accent-hover); font: 700 13px/1 var(--font-mono); letter-spacing: .04em; }
.v-app-loading-copy { display: flex; flex-direction: column; align-items: center; gap: 3px; }
.v-app-loading-copy strong { color: var(--text-strong); font-size: 14px; font-weight: 600; }
.v-app-loading-copy span { color: var(--text-3); font-size: 11px; }
.v-app-progress { width: min(330px, 72vw); height: 5px; overflow: hidden; border-radius: 999px; background: rgba(255,236,220,.09); }
.v-app-progress i { display: block; height: 100%; border-radius: inherit; background: linear-gradient(90deg, #b85c2c, var(--accent-hover), #ffd5ae); transition: width .26s ease; }
.v-app-progress-value { color: #dba780; font-size: 10px; font-variant-numeric: tabular-nums; }
</style>
