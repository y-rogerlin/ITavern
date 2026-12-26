<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue';
import type { ViewId } from '../types';
import { useAppStore } from '../stores/app';
import { useCatalogStore } from '../stores/catalog';
import { useChatStore } from '../stores/chat';
import { useSessionStore } from '../stores/session';
import { useSettingsStore } from '../stores/settings';
import { useToastStore } from '../stores/toast';
import { usePluginsStore } from '../stores/plugins';

interface Cmd { id: string; section: string; label: string; detail?: string; glyph: string }
const app = useAppStore();
const catalog = useCatalogStore();
const chat = useChatStore();
const session = useSessionStore();
const settings = useSettingsStore();
const toast = useToastStore();
const plugins = usePluginsStore();
const query = ref('');
const index = ref(0);
const inputEl = ref<HTMLInputElement | null>(null);
const baseViewTabs: { id: ViewId; label: string; glyph: string }[] = [
  { id: 'chat', label: '对话', glyph: '语' }, { id: 'library', label: '角色库', glyph: '角' }, { id: 'import', label: '导入', glyph: '入' },
  { id: 'worldbook', label: '世界书', glyph: '册' }, { id: 'config', label: '配置', glyph: '配' }, { id: 'memory', label: '记忆', glyph: '忆' }, { id: 'appearance', label: '外观', glyph: '色' },
  { id: 'plugins', label: '插件', glyph: '拼' },
];
// 剧情 only appears while the external stage plugin is installed and enabled.
const viewTabs = computed<{ id: ViewId; label: string; glyph: string }[]>(() => {
  const list = [...baseViewTabs];
  if (plugins.stageEnabled) list.splice(1, 0, { id: 'stage' as ViewId, label: '剧情', glyph: '剧' });
  return list;
});
const allCommands = computed<Cmd[]>(() => {
  const list: Cmd[] = [];
  viewTabs.value.forEach((v, i) => list.push({ id: 'view:' + v.id, section: '跳转', label: '打开 ' + v.label, detail: `Ctrl ${i + 1}`, glyph: v.glyph }));
  list.push({ id: 'open-settings', section: '动作', label: '打开设置', detail: '数据备份', glyph: '设' });
  list.push({ id: 'open-config', section: '动作', label: '打开配置工作区', detail: '模型 / 预设 / 配置', glyph: '配' });
  list.push({ id: 'toggle-inspector', section: '动作', label: '切换 本轮上下文检查器', detail: 'F2', glyph: '检' });
  list.push({ id: 'new-conversation', section: '动作', label: '新建会话', detail: '当前角色', glyph: '＋' });
  list.push({ id: 'import-file', section: '动作', label: '导入文件…', detail: '打开导入工作区', glyph: '入' });
  list.push({ id: 'toggle-json-render', section: '动作', label: '切换 JSON 渲染', detail: settings.prefs.jsonRender ? '当前 开' : '当前 关', glyph: 'J' });
  list.push({ id: 'toggle-html-render', section: '动作', label: '切换 HTML 渲染', detail: settings.prefs.htmlRender ? '当前 开（已净化）' : '当前 关', glyph: 'H' });
  catalog.characters.forEach((c) => list.push({ id: 'char:' + c.id, section: '角色', label: `开始与 ${c.name} 对话`, detail: `${c.author || '未知作者'}${c.version ? ' · ' + c.version : ''}`, glyph: c.glyph || '角' }));
  catalog.books.forEach((b) => list.push({ id: 'book:' + b.id, section: '世界书', label: `打开 世界书：${b.name}`, detail: `${b.scopeKey === 'global' ? '全局' : '角色'} · ${b.entries.length} 条`, glyph: '册' }));
  settings.configs.filter((c) => c.kind === 'chat' && c.valid).forEach((c) => list.push({ id: 'config:' + c.id, section: '配置', label: `切换对话配置：${c.name}`, detail: `${c.modelName || '模型'} + ${c.presetName || '预设'}${c.isDefault ? ' · 默认' : ''}`, glyph: '配' }));
  return list;
});
const filtered = computed<Cmd[]>(() => {
  const q = query.value.trim().toLowerCase();
  if (!q) return allCommands.value.slice(0, 14);
  return allCommands.value.filter((c) => [c.label, c.detail || '', c.section].join(' ').toLowerCase().includes(q)).slice(0, 16);
});
const groups = computed(() => {
  const out: { section: string; items: { cmd: Cmd; idx: number }[] }[] = [];
  filtered.value.forEach((cmd, idx) => {
    let g = out.find((x) => x.section === cmd.section);
    if (!g) { g = { section: cmd.section, items: [] }; out.push(g); }
    g.items.push({ cmd, idx });
  });
  return out;
});
watch(query, () => { index.value = 0; });
watch(() => filtered.value.length, (len) => { if (index.value >= len) index.value = Math.max(0, len - 1); });

async function execute(id: string) {
  app.commandOpen = false;
  try {
    if (id.startsWith('view:')) { app.setView(id.slice(5) as ViewId); return; }
    if (id.startsWith('char:')) { const created = await chat.startChatForCharacter(id.slice(5)); if (created) app.setView('chat'); return; }
    if (id.startsWith('book:')) { catalog.selectBook(id.slice(5)); app.setView('worldbook'); return; }
    if (id.startsWith('config:')) {
      const cid = id.slice(7);
      if (app.view === 'chat' && session.activeId) { await session.updateSession(session.activeId, { configId: cid }); chat.refreshContext().catch(() => {}); toast.notify('本会话配置已切换（实时解析模型+预设）'); }
      else { await settings.activateConfig(cid, true); toast.notify('当前对话配置已切换'); }
      return;
    }
    if (id === 'open-config') { app.view = 'config'; app.configTab = 'configs'; return; }
    if (id === 'open-settings') { app.settingsOpen = true; app.settingsTab = 'data'; return; }
    if (id === 'toggle-inspector') { app.setView('chat'); chat.fullscreen = false; chat.inspectorOpen = true; toast.notify('已打开本轮上下文检查器'); return; }
    if (id === 'new-conversation') { app.setView('chat'); await chat.createConversation(); return; }
    if (id === 'import-file') { app.setView('import'); toast.notify('点击「批量导入」选择多个文件，或把文件直接拖入导入区。'); return; }
    if (id === 'toggle-json-render') { settings.updatePref('jsonRender', !settings.prefs.jsonRender); toast.notify(`JSON 渲染：${settings.prefs.jsonRender ? '开' : '关'}`); return; }
    if (id === 'toggle-html-render') { settings.updatePref('htmlRender', !settings.prefs.htmlRender); toast.notify(`HTML 渲染：${settings.prefs.htmlRender ? '开' : '关'}（已净化）`); return; }
  } catch (err) { toast.notify(err instanceof Error ? err.message : String(err), { kind: 'error' }); }
}
function runSelected() { const c = filtered.value[index.value]; if (c) execute(c.id); }
function move(delta: number) { const n = filtered.value.length; if (!n) return; index.value = (index.value + delta + n) % n; }
function onKeydown(e: KeyboardEvent) {
  if (e.key === 'ArrowDown') { e.preventDefault(); move(1); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); move(-1); }
  else if (e.key === 'Enter') { e.preventDefault(); runSelected(); }
  else if (e.key === 'Escape') { e.preventDefault(); app.commandOpen = false; }
}
onMounted(async () => { await nextTick(); inputEl.value?.focus(); });
</script>

<template>
  <div class="palette-layer">
    <div class="palette-scrim" @click="app.commandOpen = false"></div>
    <section class="command-palette" role="dialog" aria-modal="true" aria-label="搜索或命令">
      <div class="palette-input-row">
        <span class="v-tab-glyph">⌘</span>
        <input ref="inputEl" id="cmd-input" v-model="query" type="text" placeholder="搜索命令、角色、世界书、配置或预设…" autocomplete="off" spellcheck="false" @keydown="onKeydown" />
        <kbd class="kbd">Esc</kbd>
      </div>
      <div class="cmd-results">
        <div v-if="!filtered.length" class="cmd-empty">没有匹配的命令。<br /><span>试试“导入”“对话”“外观”“设置”。</span></div>
        <template v-for="g in groups" :key="g.section">
          <div class="cmd-group">{{ g.section }}</div>
          <button v-for="{ cmd, idx } in g.items" :key="cmd.id" class="cmd-item" :class="{ active: idx === index }" type="button" :data-cmd-id="cmd.id" @mousemove="index = idx" @click="execute(cmd.id)">
            <span class="v-tab-glyph">{{ cmd.glyph }}</span>
            <span class="cmd-item-label">{{ cmd.label }}</span>
            <span class="cmd-item-detail">{{ cmd.detail || '' }}</span>
          </button>
        </template>
      </div>
      <div class="palette-foot">
        <span><kbd class="kbd">↑</kbd><kbd class="kbd">↓</kbd> 选择</span><span><kbd class="kbd">Enter</kbd> 执行</span><span><kbd class="kbd">Esc</kbd> 关闭</span>
      </div>
    </section>
  </div>
</template>
