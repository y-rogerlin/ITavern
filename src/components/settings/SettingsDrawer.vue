<script setup lang="ts">
import { ref } from 'vue';
import { useAppStore } from '../../stores/app';
import { useSettingsStore } from '../../stores/settings';
import { useCatalogStore } from '../../stores/catalog';
import { useSessionStore } from '../../stores/session';
import { useImportStore } from '../../stores/import';
import { useToastStore } from '../../stores/toast';
import { usePluginsStore } from '../../stores/plugins';
import { csrfHeaders, get, post, redirectIfUnauthorized } from '../../services/api';
import { clearChatCache } from '../../composables/useChatPersistence';
import RegexTrustSettings from './RegexTrustSettings.vue';
import ScriptTrustSettings from './ScriptTrustSettings.vue';

const app = useAppStore();
const settings = useSettingsStore();
const catalog = useCatalogStore();
const session = useSessionStore();
const imports = useImportStore();
const plugins = usePluginsStore();
const toast = useToastStore();
// Model connections / presets / saved configurations are managed exclusively in the 配置 workspace.
// Stage/剧情 settings belong to the optional external plugin and are rendered inside its own workspace.
const tabs = [{ id: 'features', label: '功能开关' }, { id: 'data', label: '数据备份' }, { id: 'account', label: '账号安全' }] as const;
type SettingsTab = (typeof tabs)[number]['id'];
const activeTab = ref<SettingsTab>('features');
const currentPassword = ref(''); const newPassword = ref(''); const confirmPassword = ref('');
const passwordError = ref(''); const changingPassword = ref(false);
async function changePassword() {
  if (changingPassword.value) return;
  passwordError.value = '';
  if (!currentPassword.value) { passwordError.value = '请输入当前密码'; return; }
  if (newPassword.value.length < 8) { passwordError.value = '新密码至少需要 8 个字符'; return; }
  if (newPassword.value !== newPassword.value.trim()) { passwordError.value = '新密码首尾不能包含空白字符'; return; }
  if (newPassword.value === currentPassword.value) { passwordError.value = '新密码不能与当前密码相同'; return; }
  if (newPassword.value !== confirmPassword.value) { passwordError.value = '两次输入的新密码不一致'; return; }
  changingPassword.value = true;
  try {
    await post('/api/auth/change-password', { currentPassword: currentPassword.value, newPassword: newPassword.value });
    currentPassword.value = ''; newPassword.value = ''; confirmPassword.value = '';
    toast.notify('密码已修改，全部旧会话已失效，请使用新密码重新登录', { kind: 'ok', ms: 4500 });
    window.setTimeout(() => window.location.replace('/login?next=%2F'), 350);
  } catch (err) {
    passwordError.value = err instanceof Error ? err.message : String(err);
  } finally { changingPassword.value = false; }
}
const exporting = ref(false); const confirmReset = ref(false); const resetting = ref(false);
const includeSecrets = ref(false); const importing = ref(false); const importInput = ref<HTMLInputElement | null>(null);
async function importState(e: Event) {
  const file = (e.target as HTMLInputElement).files?.[0]; (e.target as HTMLInputElement).value = ''; if (!file || importing.value) return; importing.value = true;
  try {
    const data = JSON.parse(await file.text()); const resp = await fetch('/api/import', { method: 'POST', headers: { 'Content-Type': 'application/json', ...csrfHeaders('POST') }, credentials: 'same-origin', body: JSON.stringify(data) });
    if (redirectIfUnauthorized(resp)) return;
    const res = await resp.json(); if (!resp.ok) throw new Error(res.error || `HTTP ${resp.status}`); await app.refresh(); await clearChatCache();
    toast.notify(`已导入 ${file.name}：脱敏占位保留本机凭据，新明文已在后台加密`); includeSecrets.value = false;
  } catch (err) { toast.notify('导入失败：' + (err instanceof Error ? err.message : String(err)), { kind: 'error' }); } finally { importing.value = false; }
}
function setTab(id: SettingsTab) { activeTab.value = id; }
function toggleFeature(key: 'jsonRender' | 'htmlRender' | 'replyOptions', value: boolean) {
  settings.updatePref(key, value);
  const label = key === 'jsonRender' ? 'JSON 渲染' : key === 'htmlRender' ? 'HTML 渲染' : '回复选项';
  toast.notify(`${label}：${value ? '开' : '关'}`);
}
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
        <div><div class="overlay-title">设置</div><div class="overlay-sub">v{{ app.version || '0.8' }}</div></div>
        <button class="icon-btn" type="button" title="关闭设置" aria-label="关闭设置" @click="app.settingsOpen = false">×</button>
      </header>
      <div class="settings-grid">
        <nav class="settings-nav" aria-label="设置分区">
          <button v-for="t in tabs" :key="t.id" class="settings-tab" :class="{ active: activeTab === t.id }" type="button" @click="setTab(t.id)">{{ t.label }}</button>
          <div class="settings-foot-links"><button class="btn btn-secondary btn-sm" type="button" data-action="settings-go-models" @click="goModels">配置工作区 →</button></div>
        </nav>
        <div class="settings-content">
          <template v-if="activeTab === 'features'">
          <div class="settings-section v-settings-features" data-testid="settings-features">
            <div class="settings-section-title">消息显示与回复<HelpTip text="HTML 渲染会先净化脚本、事件属性和危险 URL。回复选项开启后，每条最终助手回复会额外调用一次当前对话模型生成 4 条短建议，仅填入输入框。" /></div>
            <div class="settings-feature-list" data-testid="feature-switches">
              <label class="setting-switch-row compact" data-testid="json-render-setting"><span class="setting-switch-copy"><strong>JSON 渲染</strong></span><input class="switch-input" type="checkbox" role="switch" :checked="!!settings.prefs.jsonRender" aria-label="JSON 渲染" @change="toggleFeature('jsonRender', ($event.target as HTMLInputElement).checked)" /><span class="switch-state mono">{{ settings.prefs.jsonRender ? '开' : '关' }}</span></label>
              <label class="setting-switch-row compact" data-testid="html-render-setting"><span class="setting-switch-copy"><strong>HTML 渲染</strong></span><input class="switch-input" type="checkbox" role="switch" :checked="!!settings.prefs.htmlRender" aria-label="HTML 渲染" @change="toggleFeature('htmlRender', ($event.target as HTMLInputElement).checked)" /><span class="switch-state mono">{{ settings.prefs.htmlRender ? '开' : '关' }}</span></label>
              <label class="setting-switch-row compact" data-testid="reply-options-setting"><span class="setting-switch-copy"><strong>回复选项</strong><small>回复后生成 · 仅填入</small></span><input class="switch-input" type="checkbox" role="switch" :checked="!!settings.prefs.replyOptions" aria-label="回复选项" @change="toggleFeature('replyOptions', ($event.target as HTMLInputElement).checked)" /><span class="switch-state mono">{{ settings.prefs.replyOptions ? '开' : '关' }}</span></label>
            </div>
            <RegexTrustSettings />
          </div>
          <ScriptTrustSettings />
          </template>
          <div v-else-if="activeTab === 'data'" class="settings-section">
            <div class="settings-section-title">数据与备份</div>
            <div class="info-grid">
              <div><span>数据位置</span><strong>本机 SQLite（规范化表 · data/lin-tavern.db）</strong></div>
              <div><span>持久化</span><strong>WAL · 自动保存 · 刷新保留</strong></div>
              <div><span>当前数据</span><strong class="mono">{{ catalog.characters.length }} 角色 · {{ catalog.presets.length }} 预设 · {{ settings.configs.length }} 配置 · {{ session.sessions.length }} 会话</strong></div>
              <div><span>模型调用</span><strong>六类模型 · 后端统一解析与代理</strong></div>
              <div><span>遥测</span><strong>关闭</strong></div>
              <div><span>原始上传</span><strong>保存在 data/uploads，未暴露管理界面</strong></div>
            </div>
            <div class="inline-alert"><strong>{{ app.authRequired ? '登录保护已开启' : '登录保护已关闭' }}</strong><span class="inline-alert-help">{{ app.authRequired ? '当前使用 HTTP' : '请勿在公网使用' }}<HelpTip :text="app.authRequired ? '页面、静态资源和 API 都需要登录。当前为 HTTP 明文传输，请仅在可信网络使用；退出登录访问 /logout。' : '访问者无需登录即可打开页面并调用 API，请勿在公网填写重要凭据。'" /></span></div>
            <div class="settings-hint"><strong>仅导出配置，不是整库备份。</strong><HelpTip text="包含模型、预设与已保存配置。会话、消息、上传、插件数据和主密钥不包含。完整备份见 docs/DEPLOYMENT.md，主密钥须单独保管。" /></div>
            <div class="settings-actions">
              <button class="btn btn-primary btn-sm" type="button" :disabled="exporting" data-action="export-state" @click="exportState">{{ exporting ? '导出中…' : '导出配置 JSON' }}</button>
              <button class="btn btn-secondary btn-sm" type="button" :disabled="importing" data-action="import-state" @click="importInput?.click()">{{ importing ? '导入中…' : '导入数据 JSON' }}</button>
              <input ref="importInput" type="file" accept="application/json,.json" hidden @change="importState" />
              <button class="btn btn-secondary btn-sm btn-delete" type="button" @click="confirmReset = true">重置为空状态</button>
            </div>
            <div v-if="confirmReset" class="v-inline-confirm" role="alert">
              <span>确认清空全部业务数据？原始上传和主密钥保留。<HelpTip text="将清除角色、会话与消息、预设、配置、世界书、记忆、模型和凭据，并恢复默认外观。原始上传仍在 data/uploads。" /></span>
              <button id="confirm-reset-btn" class="btn btn-danger btn-sm" type="button" :disabled="resetting" @click="doReset">{{ resetting ? '重置中…' : '确认重置' }}</button>
              <button class="btn btn-secondary btn-sm" type="button" :disabled="resetting" @click="confirmReset = false">取消</button>
            </div>
            <label class="settings-hint" style="display:flex;align-items:flex-start;gap:8px;cursor:pointer"><input v-model="includeSecrets" type="checkbox" data-setting="export-include-secrets" style="margin-top:4px;accent-color:var(--accent)" /><span><strong>包含明文凭据（高风险）</strong></span></label>
            <div class="settings-hint">脱敏导入保留本机凭据<HelpTip text="同 ID 的本机凭据会保留，跨环境需重新填写密钥。导入的明文备份会立即在后台加密；重置不会删除主密钥文件。" /></div>
          </div>
          <div v-else class="settings-section" data-testid="account-security">
            <div class="settings-section-title">账号安全<HelpTip text="密码使用随机盐和至少 600,000 次 PBKDF2-SHA256 保存；服务端不保存或回显明文密码。" /></div>
            <div v-if="!app.authRequired" class="inline-alert"><strong>登录门未启用</strong><p>当前无登录密码，因此没有可修改的账号密码。启用登录门后，此处可用于修改凭据。</p></div>
            <form v-else class="v-password-form" data-testid="change-password-form" @submit.prevent="changePassword">
              <div class="settings-hint"><strong>改密后所有设备需重新登录。</strong><HelpTip text="所有登录会话立即失效，包括当前页面。当前使用 HTTP 明文传输，请仅在可信网络下修改密码。" /></div>
              <label class="form-row" for="current-password"><span>当前密码</span><input id="current-password" v-model="currentPassword" class="input" type="password" autocomplete="current-password" data-testid="current-password" maxlength="256" /></label>
              <label class="form-row" for="new-password"><span>新密码 <small>8–128 个字符</small></span><input id="new-password" v-model="newPassword" class="input" type="password" autocomplete="new-password" data-testid="new-password" maxlength="128" /></label>
              <label class="form-row" for="confirm-new-password"><span>确认新密码</span><input id="confirm-new-password" v-model="confirmPassword" class="input" type="password" autocomplete="new-password" data-testid="confirm-new-password" maxlength="128" /></label>
              <div v-if="passwordError" class="v-password-error" role="alert" data-testid="password-change-error">{{ passwordError }}</div>
              <div class="settings-actions"><button class="btn btn-primary btn-sm" type="submit" data-action="change-password" data-testid="change-password-submit" :disabled="changingPassword">{{ changingPassword ? '正在修改…' : '修改密码' }}</button></div>
                    </form>
          </div>
        </div>
      </div>
      <footer class="overlay-foot"><span></span><button class="btn btn-secondary" type="button" @click="app.settingsOpen = false">关闭</button></footer>
    </aside>
  </div>
</template>

<style scoped>
.settings-feature-list { display: flex; flex-direction: column; gap: 8px; max-width: 460px; }
.settings-feature-list .setting-switch-row { margin: 0; align-items: center; min-height: 48px; padding: 10px 12px; border-radius: 8px; }
.settings-feature-list .setting-switch-row:focus-within { border-color: var(--accent); }
.settings-feature-list .setting-switch-copy strong { font-size: 12px; }
.settings-feature-list .setting-switch-copy small { font-size: 11px; }
.settings-feature-list .switch-state { margin-top: 0; }
.settings-foot-links { display: flex; flex-direction: column; gap: 6px; margin-top: 16px; padding-top: 12px; border-top: 1px solid var(--line); }
.settings-foot-links .foot-note { margin: 0; line-height: 1.55; }
.v-password-form { display: flex; flex-direction: column; gap: 11px; max-width: 460px; }
.v-password-form .form-row { margin: 0; display: flex; flex-direction: column; gap: 5px; color: var(--text-2); font-size: 11.5px; }
.v-password-form .form-row small { color: var(--text-3); font-size: 10px; }
.v-password-error { padding: 8px 10px; border: 1px solid var(--danger, #c03e35); color: var(--danger-text, #e8705f); font-size: 11.5px; line-height: 1.5; }
</style>
