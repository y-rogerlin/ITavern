<script setup lang="ts">
import { computed, ref } from 'vue';
import { useAppStore } from '../../stores/app';
import { useSettingsStore } from '../../stores/settings';
import { useCatalogStore } from '../../stores/catalog';
import { useSessionStore } from '../../stores/session';
import { useImportStore } from '../../stores/import';
import { useToastStore } from '../../stores/toast';
import { usePluginsStore } from '../../stores/plugins';
import { get, redirectIfUnauthorized } from '../../services/api';
import { clearChatCache } from '../../composables/useChatPersistence';

const app = useAppStore();
const settings = useSettingsStore();
const catalog = useCatalogStore();
const session = useSessionStore();
const imports = useImportStore();
const plugins = usePluginsStore();
const toast = useToastStore();
// Model connections / presets / saved configurations are managed exclusively in the 配置 workspace.
// Stage/剧情 settings belong to the optional external plugin and are rendered inside its own workspace.
const tabs = [{ id: 'data', label: '数据备份' }] as const;
const activeTab = computed(() => 'data');
const exporting = ref(false); const confirmReset = ref(false); const resetting = ref(false);
const includeSecrets = ref(false); const importing = ref(false); const importInput = ref<HTMLInputElement | null>(null);
async function importState(e: Event) {
  const file = (e.target as HTMLInputElement).files?.[0]; (e.target as HTMLInputElement).value = ''; if (!file || importing.value) return; importing.value = true;
  try {
    const data = JSON.parse(await file.text()); const resp = await fetch('/api/import', { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin', body: JSON.stringify(data) });
    if (redirectIfUnauthorized(resp)) return;
    const res = await resp.json(); if (!resp.ok) throw new Error(res.error || `HTTP ${resp.status}`); await app.refresh(); await clearChatCache();
    toast.notify(`已导入 ${file.name}：脱敏占位保留本机凭据，新明文已在后台加密`); includeSecrets.value = false;
  } catch (err) { toast.notify('导入失败：' + (err instanceof Error ? err.message : String(err)), { kind: 'error' }); } finally { importing.value = false; }
}
function setTab(_id: string) { app.settingsTab = 'data'; }
function goModels() { app.settingsOpen = false; app.view = 'config'; app.configTab = 'models'; }
function stamp() { const d = new Date(); const p = (n: number) => String(n).padStart(2, '0'); return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`; }
async function exportState() {
  if (exporting.value) return; exporting.value = true;
  try {
    const state = await get<any>(`/api/export?includeSecrets=${includeSecrets.value ? '1' : '0'}`);
    const blob = new Blob([JSON.stringify(state, null, 2)], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob); const a = document.createElement('a'); a.href = url; a.download = `itavern-export-${stamp()}.json`; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 1500);
    toast.notify(includeSecrets.value ? '已导出数据（包含明文凭据，请仅存于安全位置并在使用后删除）' : '已导出数据（凭据与敏感参数已脱敏）', { kind: 'ok' });
  } catch (err) { toast.notify('导出失败：' + (err instanceof Error ? err.message : String(err)), { kind: 'error' }); } finally { exporting.value = false; }
}
async function doReset() {
  if (resetting.value) return; resetting.value = true;
  try {
    await app.resetAll(); await clearChatCache(); imports.clear(); confirmReset.value = false;
    await plugins.load();
    toast.notify('已重置为空状态：对话、模型、配置与相关数据已清空', { kind: 'ok' });
  } catch (err) { toast.notify('重置失败：' + (err instanceof Error ? err.message : String(err)), { kind: 'error' }); } finally { resetting.value = false; }
}
</script>

<template>
  <div class="overlay-layer">
    <div class="overlay-scrim" @click="app.settingsOpen = false"></div>
    <aside class="overlay-drawer settings-drawer v-settings-drawer" role="dialog" aria-modal="true" aria-label="设置">
      <header class="overlay-head">
        <div><div class="overlay-title">设置</div><div class="overlay-sub">v{{ app.version || '0.8' }} · 数据与备份设置 · 模型/预设/配置在「配置」工作区 · 剧情扩展设置由插件自行提供</div></div>
        <button class="icon-btn" type="button" title="关闭设置" aria-label="关闭设置" @click="app.settingsOpen = false">×</button>
      </header>
      <div class="settings-grid">
        <nav class="settings-nav" aria-label="设置分区">
          <button v-for="t in tabs" :key="t.id" class="settings-tab" :class="{ active: activeTab === t.id }" type="button" @click="setTab(t.id)">{{ t.label }}</button>
          <div class="settings-foot-links"><button class="btn btn-secondary btn-sm" type="button" data-action="settings-go-models" @click="goModels">前往配置工作区 →</button><p class="foot-note">模型连接、预设与已保存的「模型+预设」配置都在这里管理；设置页不再保留模型界面。</p><p class="foot-note">剧情推进等扩展功能属于可选插件：请在顶栏「插件」中安装并启用，启用后在该插件的工作区内打开推进设置。</p></div>
        </nav>
        <div class="settings-content">
          <div class="settings-section">
            <div class="settings-section-title">数据与备份</div>
            <div class="info-grid">
              <div><span>数据位置</span><strong>本机 SQLite（规范化表 · data/lin-tavern.db）</strong></div>
              <div><span>持久化</span><strong>WAL · 自动保存 · 刷新保留</strong></div>
              <div><span>当前数据</span><strong class="mono">{{ catalog.characters.length }} 角色 · {{ catalog.presets.length }} 预设 · {{ settings.configs.length }} 配置 · {{ session.sessions.length }} 会话</strong></div>
              <div><span>模型调用</span><strong>六类模型 · 后端统一解析与代理</strong></div>
              <div><span>遥测</span><strong>关闭</strong></div>
              <div><span>原始上传</span><strong>保存在 data/uploads，未暴露管理界面</strong></div>
            </div>
            <div class="inline-alert"><strong>{{ app.authRequired ? '登录门已开启' : '登录门已关闭' }}</strong><p>{{ app.authRequired ? '页面、静态资源与 API 均需登录后访问；当前仍是 HTTP，退出登录请访问 /logout。' : '当前访问者无需登录即可打开页面并调用 API；请勿在公网填写重要 Key。' }}</p></div>
            <div class="settings-actions">
              <button class="btn btn-primary btn-sm" type="button" :disabled="exporting" data-action="export-state" @click="exportState">{{ exporting ? '导出中…' : '导出当前数据 JSON' }}</button>
              <button class="btn btn-secondary btn-sm" type="button" :disabled="importing" data-action="import-state" @click="importInput?.click()">{{ importing ? '导入中…' : '导入数据 JSON' }}</button>
              <input ref="importInput" type="file" accept="application/json,.json" hidden @change="importState" />
              <button class="btn btn-secondary btn-sm btn-delete" type="button" @click="confirmReset = true">重置为空状态</button>
            </div>
            <div v-if="confirmReset" class="v-inline-confirm" role="alert">
              <span>确认重置为空状态？将清空角色、经典会话与消息、预设、已保存配置、世界书、记忆、模型与自定义请求头，并恢复默认外观与关闭演出模式；原始上传文件仍留在 data/uploads。</span>
              <button id="confirm-reset-btn" class="btn btn-danger btn-sm" type="button" :disabled="resetting" @click="doReset">{{ resetting ? '重置中…' : '确认重置' }}</button>
              <button class="btn btn-secondary btn-sm" type="button" :disabled="resetting" @click="confirmReset = false">取消</button>
            </div>
            <label class="settings-hint" style="display:flex;align-items:flex-start;gap:8px;cursor:pointer"><input v-model="includeSecrets" type="checkbox" data-setting="export-include-secrets" style="margin-top:4px;accent-color:var(--accent)" /><span><strong>导出时包含明文凭据（高风险，默认关闭）</strong><br />默认导出会清空 API Key，并将自定义请求头与敏感自定义参数替换为脱敏占位符。只有勾选后才会导出明文；文件请离线加密保管，使用后删除。模型凭据在本机数据库中使用 AES-256-GCM 加密，主密钥不在数据库内。</span></label>
            <div class="settings-hint">导入脱敏备份时，同 ID 的本机凭据会保留；跨环境需重新填写密钥。导入明文备份后立即在后台加密。重置只清空业务数据，不会删除主密钥文件。</div>
          </div>
        </div>
      </div>
      <footer class="overlay-foot"><span class="foot-note">无遥测 · 本地持久化 · 规范化 SQLite</span><button class="btn btn-secondary" type="button" @click="app.settingsOpen = false">关闭</button></footer>
    </aside>
  </div>
</template>

<style scoped>
.settings-foot-links { display: flex; flex-direction: column; gap: 6px; margin-top: 16px; padding-top: 12px; border-top: 1px solid var(--line); }
.settings-foot-links .foot-note { margin: 0; line-height: 1.55; }
</style>
