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

const app = useAppStore();
const settings = useSettingsStore();
const catalog = useCatalogStore();
const session = useSessionStore();
const imports = useImportStore();
const plugins = usePluginsStore();
const toast = useToastStore();
// Model connections / presets / saved configurations are managed exclusively in the 配置 workspace.
// Stage/剧情 settings belong to the optional external plugin and are rendered inside its own workspace.
const tabs = [{ id: 'data', label: '数据备份' }, { id: 'account', label: '账号安全' }] as const;
const activeTab = ref<'data' | 'account'>('data');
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
function setTab(id: 'data' | 'account') { activeTab.value = id; }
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
          <div v-if="activeTab === 'data'" class="settings-section">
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
            <div class="settings-hint"><strong>导出仅覆盖可移植配置（模型、预设、配置），不是整库备份。</strong> 会话、消息、上传、插件数据及主密钥不在此 JSON 中；完整备份请按 docs/DEPLOYMENT.md 处理，且主密钥必须单独保管。</div>
            <div class="settings-actions">
              <button class="btn btn-primary btn-sm" type="button" :disabled="exporting" data-action="export-state" @click="exportState">{{ exporting ? '导出中…' : '导出配置 JSON' }}</button>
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
          <div v-else class="settings-section" data-testid="account-security">
            <div class="settings-section-title">账号安全</div>
            <div v-if="!app.authRequired" class="inline-alert"><strong>登录门未启用</strong><p>当前无登录密码，因此没有可修改的账号密码。启用登录门后，此处可用于修改凭据。</p></div>
            <form v-else class="v-password-form" data-testid="change-password-form" @submit.prevent="changePassword">
              <div class="settings-hint">修改成功后，<strong>所有浏览器上的登录会话都会立即失效</strong>（包括当前页面），需要用新密码重新登录。当前公网为 HTTP 明文传输，请仅在可信网络下输入密码。</div>
              <label class="form-row" for="current-password"><span>当前密码</span><input id="current-password" v-model="currentPassword" class="input" type="password" autocomplete="current-password" data-testid="current-password" maxlength="256" /></label>
              <label class="form-row" for="new-password"><span>新密码 <small>至少 8 个字符，最多 128 个字符</small></span><input id="new-password" v-model="newPassword" class="input" type="password" autocomplete="new-password" data-testid="new-password" maxlength="128" /></label>
              <label class="form-row" for="confirm-new-password"><span>确认新密码</span><input id="confirm-new-password" v-model="confirmPassword" class="input" type="password" autocomplete="new-password" data-testid="confirm-new-password" maxlength="128" /></label>
              <div v-if="passwordError" class="v-password-error" role="alert" data-testid="password-change-error">{{ passwordError }}</div>
              <div class="settings-actions"><button class="btn btn-primary btn-sm" type="submit" data-action="change-password" data-testid="change-password-submit" :disabled="changingPassword">{{ changingPassword ? '正在修改密码…' : '修改密码并重新登录' }}</button></div>
              <p class="foot-note">服务端会验证当前密码，以随机盐和至少 600,000 次 PBKDF2-SHA256 保存新哈希，并以原子方式替换认证文件；不会保存或回显明文密码。</p>
            </form>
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
.v-password-form { display: flex; flex-direction: column; gap: 11px; max-width: 460px; }
.v-password-form .form-row { margin: 0; display: flex; flex-direction: column; gap: 5px; color: var(--text-2); font-size: 11.5px; }
.v-password-form .form-row small { color: var(--text-3); font-size: 10px; }
.v-password-error { padding: 8px 10px; border: 1px solid var(--danger, #c03e35); color: var(--danger-text, #e8705f); font-size: 11.5px; line-height: 1.5; }
</style>
