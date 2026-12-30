<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useAppStore } from './stores/app';
import { useSettingsStore } from './stores/settings';
import { useCatalogStore } from './stores/catalog';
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
const catalog = useCatalogStore();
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
// Chat only needs the lite session list and model settings; catalog-heavy workspaces wait for full data.
const catalogViews = new Set(['library', 'import', 'worldbook', 'config', 'memory', 'compat']);
const needsFullCatalog = computed(() => app.loaded && catalogViews.has(app.view) && !catalog.hydrated);
const catalogBusy = computed(() => catalog.hydrating && !catalog.error);
function retryCatalog() { void catalog.ensureFull().catch(() => { /* catalog.error carries the failure */ }); }
watch(() => [app.loaded, app.view], () => {
  if (app.loaded && (catalogViews.has(app.view) || app.commandOpen || app.settingsOpen)) retryCatalog();
}, { immediate: true });
watch(() => [app.commandOpen, app.settingsOpen], () => {
  if (app.loaded && (app.commandOpen || app.settingsOpen) && !catalog.hydrated) retryCatalog();
});
function openConfig(tab: 'models' | 'presets' | 'configs') { app.configTab = tab; app.view = 'config'; }
const importCount = computed(() => imports.rows.filter((r) => r.status === 'ready' || r.status === 'review' || r.status === 'error').length);
const mobileNavOpen = ref(false);
watch(() => app.view, () => { mobileNavOpen.value = false; });

function onKey(e: KeyboardEvent) {
  const target = e.target as HTMLElement | null;
  const tag = target?.tagName || '';
  const typing = ['INPUT', 'TEXTAREA', 'SELECT'].includes(tag) || target?.isContentEditable;
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); app.commandOpen = !app.commandOpen; return; }
  if (e.key === 'Escape') {
    if (mobileNavOpen.value) { mobileNavOpen.value = false; return; }
    if (app.commandOpen) { app.commandOpen = false; return; }
    if (app.settingsOpen) { app.settingsOpen = false; return; }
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
      <button class="v-mobile-ws-toggle" type="button" data-testid="mobile-nav-toggle" aria-label="工作区导航" title="工作区导航" aria-haspopup="true" aria-controls="workspace-tabs" :aria-expanded="mobileNavOpen" @click="mobileNavOpen = !mobileNavOpen"><span aria-hidden="true">☰</span></button>
      <button class="brand" type="button" title="ITavern · 对话工作台" @click="app.setView('chat'); mobileNavOpen = false">
        <span class="brand-name">ITavern</span>
      </button>
      <nav id="workspace-tabs" class="ws-tabs" :class="{ 'is-mobile-open': mobileNavOpen }" aria-label="工作区">
        <button v-for="t in tabs" :key="t.id" class="ws-tab" :class="{ active: app.view === t.id }" :data-id="t.id" @click="app.setView(t.id); mobileNavOpen = false">
          <span class="v-tab-glyph">{{ t.glyph }}</span><span>{{ t.label }}</span>
          <span v-if="t.id === 'import' && importCount" class="nav-count">{{ importCount }}</span>
        </button>
      </nav>
      <div class="topbar-right">
        <button class="cmd-trigger" type="button" title="命令板 Ctrl+K" @click="app.commandOpen = true">
          <span class="v-keycap">⌘</span><span class="cmd-label">命令</span><span class="kbd">Ctrl K</span>
        </button>
        <button class="connection" :class="{ 'is-on': settings.connected }" type="button" title="当前对话配置 · 点击打开配置" data-topbar-config @click="openConfig('configs')">
          <span class="sq" :class="settings.connected ? 'ok' : 'muted'"></span><span class="conn-label">{{ connectedLabel }}</span>
        </button>
        <button class="icon-btn" type="button" title="设置" aria-label="设置" @click="app.settingsOpen = true; app.settingsTab = 'data'">⚙</button>
      </div>
    </header>
    <button v-if="mobileNavOpen" class="v-mobile-nav-scrim" type="button" aria-label="关闭工作区导航" @click="mobileNavOpen = false"></button>
    <main id="main">
      <div v-if="app.loading && !app.loaded" class="v-app-loading" role="status" aria-live="polite" data-testid="app-loading">
        <div class="v-app-loading-mark" aria-hidden="true">IT</div>
        <div class="v-app-loading-copy"><strong>正在载入工作台</strong><span>{{ app.loadPhase }}</span></div>
        <div class="v-app-progress" :class="{ 'is-indeterminate': app.loadIndeterminate }" role="progressbar" aria-label="工作台载入进度" aria-valuemin="0" aria-valuemax="100" :aria-valuenow="app.loadIndeterminate ? undefined : app.loadProgress"><i :style="app.loadIndeterminate ? undefined : { width: app.loadProgress + '%' }"></i></div>
        <span v-if="!app.loadIndeterminate" class="v-app-progress-value mono">{{ app.loadProgress }}%</span>
        <span v-else class="v-app-progress-note">正在等待本地服务回应…</span>
      </div>
      <div v-else-if="app.error && !app.loaded" class="v-error-screen">
        <h1>无法连接 ITavern 后端</h1>
        <p>{{ app.error }}</p>
        <pre>python -m backend.main --port 8765</pre>
        <p class="foot-note">启动后端后刷新本页。</p>
        <button class="btn btn-primary" @click="app.load()">重试</button>
      </div>
      <div v-else-if="needsFullCatalog" class="v-app-loading v-catalog-loading" role="status" aria-live="polite" data-testid="catalog-loading">
        <div class="v-app-loading-mark" aria-hidden="true">IT</div>
        <div class="v-app-loading-copy">
          <strong>{{ catalog.error ? '完整目录暂时无法载入' : '正在载入完整目录' }}</strong>
          <span>{{ catalog.error || (catalogBusy ? (catalog.phase || '正在读取角色详情、世界书、预设与记忆资料') : '正在读取角色详情、世界书、预设与记忆资料') }}</span>
        </div>
        <div v-if="!catalog.error" class="v-app-progress" :class="{ 'is-indeterminate': !catalog.progress }" role="progressbar" aria-label="完整目录载入进度" aria-valuemin="0" aria-valuemax="100" :aria-valuenow="catalog.progress || undefined"><i :style="catalog.progress ? { width: catalog.progress + '%' } : undefined"></i></div>
        <button v-if="catalog.error" class="btn btn-primary btn-sm" type="button" data-testid="catalog-retry" @click="retryCatalog">重试载入目录</button>
        <span class="foot-note">对话无需等待目录，可以继续使用。</span>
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
      <div v-if="app.error && app.loaded" class="v-offline-banner" role="status">无法连接后端，当前显示本地缓存（会话列表与最近消息只读）· {{ app.error }} <button class="btn btn-secondary btn-sm" type="button" data-testid="offline-retry" @click="app.load()">重试连接</button></div>
      <div v-if="app.loaded && catalog.error && !app.error" class="v-offline-banner v-catalog-banner" role="status" data-testid="catalog-error-banner">完整目录尚未载入（对话仍可继续使用）· {{ catalog.error }} <button class="btn btn-secondary btn-sm" type="button" data-testid="catalog-banner-retry" @click="retryCatalog">重试</button></div>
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
.v-app-progress.is-indeterminate i { width: 36%; animation: v-boot-slide 1.15s ease-in-out infinite; }
@keyframes v-boot-slide { 0% { transform: translateX(-120%); } 100% { transform: translateX(310%); } }
@media (prefers-reduced-motion: reduce) { .v-app-progress.is-indeterminate i { animation-duration: 2.4s; } }
.v-app-progress-value { color: #dba780; font-size: 10px; font-variant-numeric: tabular-nums; }
.v-app-progress-note { color: var(--text-3); font-size: 10px; }
.v-catalog-loading { min-height: calc(100dvh - 54px); }
.v-catalog-loading .foot-note { margin-top: 2px; }
.v-offline-banner .btn { margin-left: 6px; vertical-align: middle; }

/* Phone shell: workspace tabs fold into a compact top-left explorer instead of a clipped second header row. */
.v-mobile-ws-toggle, .v-mobile-nav-scrim { display: none; }
@media (max-width: 599.98px) {
  .topbar { position: relative; z-index: 61; height: 48px; grid-template-columns: 44px minmax(0, 1fr); grid-template-areas: "menu actions"; align-items: center; }
  .brand { display: none; }
  .topbar-right { grid-area: actions; height: 48px; }
  .v-mobile-ws-toggle { display: inline-grid; place-items: center; grid-area: menu; width: 44px; height: 44px; margin-left: 2px; padding: 0; border: 1px solid var(--line-2); border-radius: 10px; background: var(--surface-raised); color: var(--accent-hover); font-size: 19px; line-height: 1; }
  .v-mobile-ws-toggle:focus-visible, .v-mobile-nav-scrim:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
  .topbar .ws-tabs { display: none; }
  .topbar .ws-tabs.is-mobile-open { position: absolute; top: calc(100% + 5px); left: 6px; z-index: 65; display: flex; flex-direction: column; align-items: stretch; width: min(204px, calc(100vw - 24px)); height: auto; max-height: calc(100dvh - 68px); margin: 0; padding: 5px; overflow-y: auto; border: 1px solid var(--line-3); border-radius: 11px; background: var(--surface-panel); box-shadow: 0 14px 36px rgba(0, 0, 0, .52); }
  .topbar .ws-tabs .ws-tab { flex: none; width: 100%; height: 42px; padding: 0 10px; justify-content: flex-start; gap: 8px; border-radius: 7px; font-size: 12.5px; }
  .topbar .ws-tabs .ws-tab.active { background: var(--accent-wash); }
  .topbar .ws-tabs .ws-tab.active::after { display: none; }
  .topbar .ws-tabs .nav-count { margin-left: auto; }
  .v-mobile-nav-scrim { display: block; position: fixed; inset: 48px 0 0; z-index: 50; width: 100%; height: calc(100dvh - 48px); padding: 0; border: 0; background: rgba(0, 0, 0, .24); }
}
</style>
