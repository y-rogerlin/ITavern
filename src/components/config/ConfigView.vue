<script setup lang="ts">
import { computed } from 'vue';
import { useAppStore } from '../../stores/app';
import { useSettingsStore } from '../../stores/settings';
import { useCatalogStore } from '../../stores/catalog';
import ModelsPanel from './ModelsPanel.vue';
import PresetsPanel from './PresetsPanel.vue';
import ConfigsPanel from './ConfigsPanel.vue';

const app = useAppStore();
const settings = useSettingsStore();
const catalog = useCatalogStore();
const tabs = [
  { id: 'models', label: '模型', note: '六类模型连接 · 高级参数 · 自定义参数/请求头' },
  { id: 'presets', label: '预设', note: '对话提示词栈 · 类型化参数覆盖 · 自定义覆盖' },
  { id: 'configs', label: '配置', note: '保存模型＋预设组合 · 当前配置 · 试调用' },
] as const;
const active = computed(() => (tabs.some((t) => t.id === app.configTab) ? app.configTab : 'configs'));
const summary = computed(() => `${settings.providers.length} 个模型 · ${catalog.presets.length} 个预设 · ${settings.configs.length} 个配置`);
const activeLabel = computed(() => settings.activeConfig?.valid ? settings.activeConfig.name : '尚无当前对话配置');
</script>

<template>
  <div class="view config-view v-config-view">
    <header class="view-header">
      <div class="view-heading">
        <h1 class="view-title">配置</h1>
        <span class="view-count mono">{{ summary }}</span>
        <span class="view-sub">当前对话配置：{{ activeLabel }}</span>
      </div>
      <div class="view-actions"><span class="tag accent">预设优先于模型高级设置</span></div>
    </header>
    <div class="config-body v-config-body">
      <nav class="v-config-tabs" role="tablist" aria-label="配置工作区">
        <button v-for="t in tabs" :key="t.id" class="v-config-tab" :class="{ active: active === t.id }" type="button" role="tab" :aria-selected="active === t.id" :data-config-tab="t.id" @click="app.configTab = t.id">
          <strong>{{ t.label }}</strong><small>{{ t.note }}</small>
        </button>
      </nav>
      <div class="v-config-content">
        <ModelsPanel v-if="active === 'models'" />
        <PresetsPanel v-else-if="active === 'presets'" />
        <ConfigsPanel v-else />
      </div>
    </div>
  </div>
</template>

<style scoped>
.v-config-view { display: flex; flex-direction: column; min-height: 0; height: 100%; }
.v-config-body { flex: 1; min-height: 0; display: flex; flex-direction: column; gap: 8px; padding: 10px 14px 14px; overflow: hidden; }
.v-config-tabs { flex: none; display: flex; gap: 4px; padding: 4px; border: 1px solid var(--line-2); background: var(--surface-canvas); overflow-x: auto; }
.v-config-tab { flex: 1 1 0; min-width: 160px; display: flex; flex-direction: column; align-items: flex-start; gap: 2px; padding: 7px 12px; border: 1px solid transparent; background: transparent; color: var(--text-3); cursor: pointer; text-align: left; }
.v-config-tab:hover { background: var(--surface-raised); color: var(--text); }
.v-config-tab.active { border-color: var(--line-3); background: var(--surface-raised); color: var(--text-strong); box-shadow: inset 0 -2px 0 var(--accent); }
.v-config-tab strong { font-size: 12.5px; font-weight: 600; }
.v-config-tab small { font-size: 9.7px; color: var(--text-3); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 100%; }
.v-config-content { flex: 1; min-height: 0; overflow-y: auto; padding: 12px 14px; border: 1px solid var(--line); border-radius: var(--radius-panel); background: var(--surface-panel); }
@media (max-width: 760px) { .v-config-body { padding: 6px; } .v-config-content { padding: 9px 8px; } .v-config-tab { min-width: 120px; padding: 6px 8px; } .v-config-tab small { display: none; } }
</style>
