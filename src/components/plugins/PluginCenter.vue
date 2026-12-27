<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { usePluginsStore, type InstalledPlugin, type AvailablePlugin, type StCompatRecord, type StCompatIssue } from '../../stores/plugins';
import { useToastStore } from '../../stores/toast';
const plugins = usePluginsStore();
const activePanel = ref<'installed' | 'install'>('installed');
const panelChosen = ref(false);
const installedCount = computed(() => plugins.items.length + plugins.stItems.length);
function setPanel(panel: 'installed' | 'install') { activePanel.value = panel; panelChosen.value = true; }
watch([() => plugins.loaded, () => plugins.stLoaded], ([nativeLoaded, stLoaded]) => {
  if (!panelChosen.value && nativeLoaded && stLoaded) activePanel.value = installedCount.value ? 'installed' : 'install';
}, { immediate: true });
const toast = useToastStore();
const pending = ref('');
const actionError = ref('');
const confirmId = ref('');
const fileInput = ref<HTMLInputElement | null>(null);
const selectedFile = ref<File | null>(null);

const stUrl = ref('');
const stRef = ref('');
const stBusy = ref('');
const stActionError = ref('');
const confirmStId = ref('');

const busy = computed(() => !!pending.value);
const stIsBusy = computed(() => !!stBusy.value);
const headerSummary = computed(() => plugins.loading && !plugins.loaded
  ? '正在同步插件列表…'
  : `${installedCount.value} 个已安装 · ${plugins.available.length} 个官方可选 · ${plugins.stItems.length} 个 ST 兼容`);

function messageOf(err: unknown): string { return err instanceof Error ? err.message : String(err); }
function glyphOf(id: string): string { return id === 'stage' ? '剧' : '件'; }
function nameOf(pkg: { id: string; name?: string }): string {
  return pkg.name || (pkg.id === 'stage' ? '舞台剧情' : pkg.id);
}
function descOf(pkg: { id: string; description?: string }): string {
  return pkg.description || (pkg.id === 'stage'
    ? '可选的官方剧情扩展：单窗口多模型剧情推进、角色管理与推进设置。核心前端不包含该界面，安装并启用后顶栏才会出现「剧情」。'
    : '该官方插件暂未提供说明。');
}
function hashOf(pkg: any): string {
  return String(pkg?.sha256 || pkg?.packageSha256 || pkg?.package_sha256 || '');
}
function formatSize(value: unknown): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return typeof value === 'string' && value ? value : '—';
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(value < 10240 ? 1 : 0)} KB`;
  return `${(value / 1024 / 1024).toFixed(2)} MB`;
}
function formatTime(value: unknown): string {
  if (value == null || value === '') return '未知';
  let date: Date;
  if (typeof value === 'number') date = new Date(value < 1e12 ? value * 1000 : value);
  else date = new Date(String(value));
  if (Number.isNaN(date.getTime())) return String(value);
  try {
    return date.toLocaleString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
  } catch { return date.toISOString(); }
}
function installedOf(id: string): InstalledPlugin | null { return plugins.items.find((item) => item.id === id) || null; }
function availableOf(id: string): AvailablePlugin | null { return plugins.available.find((item) => item.id === id) || null; }
function isPending(action: string, id: string): boolean { return pending.value === `${action}:${id}`; }
function downloadName(pkg: AvailablePlugin): string { return pkg.file || `${pkg.id}-${pkg.version || '0'}.itavern-plugin.zip`; }
function pendingText(p: InstalledPlugin): string {
  if (isPending('enable', p.id)) return `正在启用「${nameOf(p)}」…`;
  if (isPending('disable', p.id)) return `正在停用「${nameOf(p)}」…`;
  return `正在卸载「${nameOf(p)}」…`;
}
function report(prefix: string, err: unknown): void {
  const message = `${prefix}：${messageOf(err)}`;
  actionError.value = message;
  toast.notify(message, { kind: 'error' });
}

function isGithubRepoUrl(raw: string): boolean {
  if (!raw.startsWith('https://github.com/')) return false;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== 'github.com' || url.port || url.username || url.password || url.search || url.hash) return false;
    return /^\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/?$/.test(url.pathname);
  } catch { return false; }
}
function stName(ext: StCompatRecord): string { return ext.name || ext.id || '未命名兼容扩展'; }
function safeStSource(ext: StCompatRecord): string {
  const url = ext.source?.url || '';
  return isGithubRepoUrl(url) ? url : '';
}
function stBlocked(ext: StCompatRecord): boolean { return ext.compatibility?.level !== 'ready'; }
function stEntries(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(stEntries);
  return typeof value === 'string' && value.trim() ? [value] : [];
}
function noticeText(item: StCompatIssue | string): string {
  if (typeof item === 'string') return item;
  return `${item.message || item.code || '未知兼容问题'}${item.file ? ` · ${item.file}` : ''}`;
}
function stIssueSummary(ext: StCompatRecord): string {
  const messages = (ext.compatibility?.issues || []).map((issue) => noticeText(issue)).filter(Boolean);
  return messages.length ? messages.join('；') : '存在兼容性问题，请查看卡片中的兼容性报告';
}
function stIsPending(action: string, id: string): boolean { return stBusy.value === `${action}:${id}`; }
function stPendingText(ext: StCompatRecord): string {
  if (stIsPending('enable', ext.id)) return `正在启用「${stName(ext)}」…`;
  if (stIsPending('disable', ext.id)) return `正在停用「${stName(ext)}」…`;
  return `正在卸载「${stName(ext)}」…`;
}
function reportSt(prefix: string, err: unknown): void {
  const message = `${prefix}：${messageOf(err)}`;
  stActionError.value = message;
  toast.notify(message, { kind: 'error' });
}

async function refresh(): Promise<void> {
  actionError.value = '';
  stActionError.value = '';
  confirmId.value = '';
  confirmStId.value = '';
  await Promise.all([plugins.load(), plugins.loadSt()]);
  if (plugins.error) toast.notify('刷新插件列表失败：' + plugins.error, { kind: 'error' });
  if (plugins.stError) toast.notify('刷新兼容扩展列表失败：' + plugins.stError, { kind: 'error' });
}

async function refreshSt(): Promise<void> {
  if (stIsBusy.value) return;
  stActionError.value = '';
  confirmStId.value = '';
  await plugins.loadSt();
  if (plugins.stError) toast.notify('刷新兼容扩展列表失败：' + plugins.stError, { kind: 'error' });
}

async function installSt(): Promise<void> {
  if (stIsBusy.value) return;
  const url = stUrl.value.trim();
  const ref = stRef.value.trim();
  stActionError.value = '';
  confirmStId.value = '';
  if (!url) { stActionError.value = '请输入 GitHub 仓库链接，例如 https://github.com/owner/repo。'; return; }
  if (!isGithubRepoUrl(url)) { stActionError.value = '仅支持 https://github.com/owner/repo 形式的 GitHub 仓库链接（不包含子路径或查询参数）。'; return; }
  stBusy.value = 'install';
  try {
    const record = await plugins.installStLink(url, ref);
    if (stBlocked(record)) {
      toast.notify(`已安装但需要适配：${stIssueSummary(record)}`, { kind: 'info' });
    } else {
      toast.notify(`已从链接安装兼容扩展「${stName(record)}」`, { kind: 'ok' });
    }
    stUrl.value = '';
    stRef.value = '';
    setPanel('installed');
  } catch (err) { reportSt('安装失败', err); }
  finally { stBusy.value = ''; }
}

async function enableExtension(ext: StCompatRecord): Promise<void> {
  if (stIsBusy.value || stBlocked(ext) || ext.enabled) return;
  stBusy.value = `enable:${ext.id}`;
  stActionError.value = '';
  confirmStId.value = '';
  try {
    await plugins.enableSt(ext.id);
    toast.notify(`已启用兼容扩展「${stName(ext)}」，可在顶栏「ST 扩展」打开`, { kind: 'ok' });
  } catch (err) { reportSt('启用失败', err); }
  finally { stBusy.value = ''; }
}

async function disableExtension(ext: StCompatRecord): Promise<void> {
  if (stIsBusy.value || !ext.enabled) return;
  stBusy.value = `disable:${ext.id}`;
  stActionError.value = '';
  confirmStId.value = '';
  try {
    await plugins.disableSt(ext.id);
    toast.notify(`已停用兼容扩展「${stName(ext)}」，扩展设置保留`, { kind: 'ok' });
  } catch (err) { reportSt('停用失败', err); }
  finally { stBusy.value = ''; }
}

async function uninstallExtension(ext: StCompatRecord): Promise<void> {
  if (stIsBusy.value) return;
  if (confirmStId.value !== ext.id) { confirmStId.value = ext.id; stActionError.value = ''; return; }
  confirmStId.value = '';
  stBusy.value = `uninstall:${ext.id}`;
  stActionError.value = '';
  try {
    await plugins.uninstallSt(ext.id);
    toast.notify(`已卸载兼容扩展「${stName(ext)}」`, { kind: 'ok' });
  } catch (err) { reportSt('卸载失败', err); }
  finally { stBusy.value = ''; }
}

async function installOfficial(pkg: AvailablePlugin): Promise<void> {
  if (busy.value) return;
  const updating = !!installedOf(pkg.id);
  pending.value = `install:${pkg.id}`;
  actionError.value = '';
  confirmId.value = '';
  try {
    await plugins.installOfficial(pkg.id);
    const label = nameOf(pkg);
    toast.notify(`${updating ? '已更新并启用' : '已安装并启用'}插件「${label}」${pkg.id === 'stage' ? '，顶栏已出现「剧情」工作区' : ''}`, { kind: 'ok' });
    setPanel('installed');
  } catch (err) { report(updating ? '更新失败' : '安装失败', err); }
  finally { pending.value = ''; }
}

async function enablePlugin(p: InstalledPlugin): Promise<void> {
  if (busy.value) return;
  pending.value = `enable:${p.id}`;
  actionError.value = '';
  confirmId.value = '';
  try {
    await plugins.enable(p.id);
    toast.notify(`已启用插件「${nameOf(p)}」${p.id === 'stage' ? '，顶栏已出现「剧情」工作区' : ''}`, { kind: 'ok' });
  } catch (err) { report('启用失败', err); }
  finally { pending.value = ''; }
}

async function disablePlugin(p: InstalledPlugin): Promise<void> {
  if (busy.value) return;
  pending.value = `disable:${p.id}`;
  actionError.value = '';
  confirmId.value = '';
  try {
    await plugins.disable(p.id);
    toast.notify(`已停用插件「${nameOf(p)}」${p.id === 'stage' ? '，顶栏「剧情」已移除，数据保留' : '，数据保留'}`, { kind: 'ok' });
  } catch (err) { report('停用失败', err); }
  finally { pending.value = ''; }
}

async function togglePlugin(p: InstalledPlugin): Promise<void> {
  if (busy.value) return;
  if (p.enabled) await disablePlugin(p); else await enablePlugin(p);
}

async function uninstallPlugin(p: InstalledPlugin): Promise<void> {
  if (busy.value) return;
  if (confirmId.value !== p.id) { confirmId.value = p.id; actionError.value = ''; return; }
  confirmId.value = '';
  pending.value = `uninstall:${p.id}`;
  actionError.value = '';
  try {
    await plugins.uninstall(p.id);
    toast.notify(`已卸载插件「${nameOf(p)}」${p.id === 'stage' ? '，顶栏「剧情」已移除，剧情数据保留' : ''}`, { kind: 'ok' });
  } catch (err) { report('卸载失败', err); }
  finally { pending.value = ''; }
}

function onFileChange(event: Event): void {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0] || null;
  selectedFile.value = file;
  actionError.value = '';
  if (file && !/\.zip$/i.test(file.name)) {
    actionError.value = '仅支持 .zip 格式的插件安装包（官方安装包通常命名为 .itavern-plugin.zip）。';
  }
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error || new Error('读取安装包文件失败'));
    reader.onload = () => {
      const result = String(reader.result || '');
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.readAsDataURL(file);
  });
}

async function importSelected(): Promise<void> {
  if (busy.value) return;
  const file = selectedFile.value;
  if (!file) { actionError.value = '请先选择 .itavern-plugin.zip 安装包。'; return; }
  if (!/\.zip$/i.test(file.name)) { actionError.value = '仅支持 .zip 格式的插件安装包（官方安装包通常命名为 .itavern-plugin.zip）。'; return; }
  if (!file.size) { actionError.value = '安装包为空，无法导入。'; return; }
  pending.value = 'import';
  actionError.value = '';
  confirmId.value = '';
  try {
    const packageBase64 = await fileToBase64(file);
    await plugins.installPackage(packageBase64);
    toast.notify(`已从安装包导入并启用插件（${file.name}），请在「已安装」中确认状态`, { kind: 'ok' });
    selectedFile.value = null;
    if (fileInput.value) fileInput.value.value = '';
    setPanel('installed');
  } catch (err) { report('导入失败', err); }
  finally { pending.value = ''; }
}

onMounted(() => { plugins.load(); plugins.loadSt(); });
</script>

<template>
  <div class="view v-plugins-view v-plugin-inline" data-testid="plugin-center">
      <header class="view-header v-pl-inline-head">
        <div class="view-heading">
          <h1 class="view-title">插件</h1>
          <span class="view-count">{{ headerSummary }}</span>
          <span class="view-sub">管理已安装与发现安装分开 · 启停即时生效</span>
        </div>
        <div class="view-actions">
          <button class="btn btn-secondary btn-sm" type="button" :disabled="plugins.loading" data-action="plugin-refresh" @click="refresh">{{ plugins.loading || plugins.stLoading ? '同步中…' : '刷新列表' }}</button>
        </div>
      </header>
      <nav class="v-pl-panel-tabs" role="tablist" aria-label="插件视图">
        <button class="v-pl-panel-tab" :class="{ active: activePanel === 'installed' }" role="tab" :aria-selected="activePanel === 'installed'" data-plugin-panel="installed" data-testid="plugin-panel-installed" @click="setPanel('installed')"><span class="v-pl-tab-glyph">已</span><span><strong>已安装</strong><small>官方插件与 ST 兼容扩展 · 启停卸载</small></span><em>{{ installedCount }}</em></button>
        <button class="v-pl-panel-tab" :class="{ active: activePanel === 'install' }" role="tab" :aria-selected="activePanel === 'install'" data-plugin-panel="install" data-testid="plugin-panel-install" @click="setPanel('install')"><span class="v-pl-tab-glyph">装</span><span><strong>安装插件</strong><small>官方包、GitHub 链接与本地安装包</small></span><em>{{ plugins.available.length + plugins.stItems.length }}</em></button>
      </nav>
      <div v-if="plugins.loading || plugins.stLoading" class="v-pl-syncbar" role="progressbar" aria-label="同步插件列表"><i></i></div>
      <div class="v-pl-scroll">
        <div class="v-pl-inner">
        <div class="v-pl-notice" role="note">
          <span class="v-pl-notice-icon" aria-hidden="true">!</span>
          <p><strong>插件是可选的，核心应用不包含任何插件界面。</strong>插件后端代码会以与本应用相同的权限运行，请仅安装你信任的官方安装包。停用或卸载插件不会删除其业务数据（例如剧情记录），重新安装并启用后可继续使用。</p>
        </div>
        <div v-if="actionError || plugins.error" class="v-pl-alert" role="alert">
          <span class="v-pl-alert-icon" aria-hidden="true">!</span>
          <div class="v-pl-alert-copy">
            <strong>{{ actionError ? '操作未完成' : '无法读取插件列表' }}</strong>
            <p>{{ actionError || plugins.error }}</p>
          </div>
          <button v-if="!actionError" class="btn btn-secondary btn-sm" type="button" :disabled="plugins.loading" @click="refresh">重试</button>
        </div>
        <div v-if="pending === 'import'" class="v-pl-progress" role="status"><i></i><span>正在读取安装包并上传校验，请稍候…</span></div>
          <template v-if="activePanel === 'installed'">
        <section class="v-pl-section" aria-labelledby="v-pl-installed-title">
          <div class="v-pl-sec-head">
            <div class="v-pl-sec-title">
              <span class="v-pl-sec-index" aria-hidden="true">01</span>
              <h2 id="v-pl-installed-title">已安装</h2>
              <span class="tag" :class="{ accent: plugins.items.length }">{{ plugins.items.length }}</span>
            </div>
            <span class="v-pl-sec-hint">启用、停用与卸载即时生效 · 无需重启</span>
          </div>

          <div v-if="!plugins.items.length" class="v-pl-empty" data-testid="plugin-installed-empty">
            <span class="v-pl-empty-glyph" aria-hidden="true">拼</span>
            <div>
              <strong>{{ plugins.loading && !plugins.loaded ? '正在读取已安装插件…' : '尚未安装任何插件' }}</strong>
              <p>当前是纯核心工作台，顶栏不会出现「剧情」。请切换到「安装插件」选择官方包，或导入本地安装包。</p>
            </div>
          </div>

          <div v-else class="v-pl-list">
            <article v-for="p in plugins.items" :key="p.id" class="v-pl-card v-pl-installed" :class="{ 'is-enabled': p.enabled }" :data-plugin-id="p.id">
              <div class="v-pl-card-head">
                <span class="v-pl-glyph" :class="{ 'is-on': p.enabled }" aria-hidden="true">{{ glyphOf(p.id) }}</span>
                <div class="v-pl-card-main">
                  <div class="v-pl-title-row">
                    <h3>{{ nameOf(p) }}</h3>
                    <span class="v-pl-id mono">{{ p.id }}</span>
                    <span class="v-pl-state" :class="p.enabled ? 'is-on' : 'is-off'" :data-plugin-status="p.enabled ? 'enabled' : 'disabled'"><i></i>{{ p.enabled ? '已启用' : '已停用' }}</span>
                    <span v-if="p.error" class="v-pl-state is-warn"><i></i>运行异常</span>
                  </div>
                  <p class="v-pl-desc">{{ descOf(p) }}</p>
                </div>
                <button
                  class="v-pl-switch" :class="{ 'is-on': p.enabled }" type="button" role="switch" :aria-checked="p.enabled"
                  :aria-label="(p.enabled ? '停用插件 ' : '启用插件 ') + nameOf(p)" data-action="plugin-toggle" :disabled="busy" @click="togglePlugin(p)"
                >
                  <span class="v-pl-switch-track"><i></i></span>
                </button>
              </div>

              <div v-if="p.error" class="v-pl-runtime-error" role="alert">插件运行异常：{{ p.error }}</div>

              <dl class="v-pl-meta">
                <div><dt>版本</dt><dd class="mono">v{{ p.version || '—' }}</dd></div>
                <div><dt>安装时间</dt><dd class="mono">{{ formatTime(p.installedAt) }}</dd></div>
                <div><dt>安装包大小</dt><dd class="mono">{{ formatSize(p.size ?? availableOf(p.id)?.size) }}</dd></div>
                <div><dt>运行状态</dt><dd>{{ p.enabled ? (p.runtime === 'inactive' ? '等待下次载入' : '运行中') : '已停用' }}</dd></div>
              </dl>

              <div class="v-pl-hash">
                <span class="v-pl-hash-label">SHA256</span>
                <code>{{ hashOf(p) || hashOf(availableOf(p.id) || {}) || '未提供' }}</code>
              </div>

              <p v-if="p.id === 'stage' && p.enabled" class="v-pl-tip">顶栏已出现「剧情」工作区。该界面由独立插件包提供，核心前端不包含剧情界面；停用或卸载不会删除已有剧情数据。</p>
              <p v-else-if="p.id === 'stage'" class="v-pl-tip is-muted">插件已安装但处于停用状态；启用后顶栏才会出现「剧情」，已有剧情数据保留。</p>

              <div class="v-pl-card-foot">
                <div class="v-pl-actions">
                  <button
                    class="btn btn-sm" :class="p.enabled ? 'btn-secondary' : 'btn-primary'" type="button"
                    :data-action="p.enabled ? 'plugin-disable' : 'plugin-enable'" :disabled="busy" @click="p.enabled ? disablePlugin(p) : enablePlugin(p)"
                  >
                    {{ isPending(p.enabled ? 'disable' : 'enable', p.id) ? (p.enabled ? '停用中…' : '启用中…') : (p.enabled ? '停用' : '启用') }}
                  </button>
                  <button
                    class="btn btn-sm" :class="confirmId === p.id ? 'btn-danger' : 'btn-secondary btn-delete'" type="button"
                    data-action="plugin-uninstall" :disabled="busy" @click="uninstallPlugin(p)"
                  >
                    {{ isPending('uninstall', p.id) ? '卸载中…' : confirmId === p.id ? '确认卸载' : '卸载' }}
                  </button>
                  <button v-if="confirmId === p.id" class="btn btn-ghost btn-sm" type="button" :disabled="busy" @click="confirmId = ''">取消</button>
                </div>
                <span v-if="pending.startsWith('enable:') || pending.startsWith('disable:') || pending.startsWith('uninstall:')" class="v-pl-working" role="status"><i></i>{{ pendingText(p) }}</span>
              </div>

              <div v-if="confirmId === p.id" class="v-pl-confirm" role="alert">
                <strong>确认卸载「{{ nameOf(p) }}」？</strong>
                <span>将移除插件文件与界面{{ p.id === 'stage' ? '，顶栏「剧情」随即消失' : '' }}；剧情记录等业务数据会保留。再次点击「确认卸载」继续。</span>
              </div>
            </article>
          </div>
        </section>
            <section class="v-pl-section v-st-section" aria-labelledby="v-pl-st-installed-title">
              <div class="v-pl-sec-head"><div class="v-pl-sec-title"><span class="v-pl-sec-index" aria-hidden="true">02</span><h2 id="v-pl-st-installed-title">SillyTavern 兼容扩展 · 已安装</h2><span class="tag" :class="{ accent: plugins.stEnabled.length }">{{ plugins.stItems.length }}</span></div><span class="v-pl-sec-hint">沙箱隔离 · 仅管理，不在此处安装</span></div>
          <div v-if="stActionError || plugins.stError" class="v-pl-alert v-st-alert" role="alert">
            <span class="v-pl-alert-icon" aria-hidden="true">!</span>
            <div class="v-pl-alert-copy">
              <strong>{{ stActionError ? '操作未完成' : '无法读取兼容扩展列表' }}</strong>
              <p>{{ stActionError || plugins.stError }}</p>
            </div>
            <button v-if="!stActionError" class="btn btn-secondary btn-sm" type="button" :disabled="plugins.stLoading || stIsBusy" @click="refreshSt">重试</button>
          </div>
          <div v-if="!plugins.stItems.length" class="v-pl-empty v-st-empty" data-testid="st-installed-empty">
            <span class="v-pl-empty-glyph" aria-hidden="true">适</span>
            <div>
              <strong>{{ plugins.stLoading && !plugins.stLoaded ? '正在读取兼容扩展…' : '尚未安装 SillyTavern 兼容扩展' }}</strong>
              <p>这里只列出已安装的兼容扩展，与原生插件互不影响。当前没有已安装的兼容扩展；请切换到「安装插件」粘贴 GitHub 仓库链接，安装并通过前置检查后即可启用。</p>
            </div>
          </div>

          <div v-else class="v-pl-list v-st-list">
            <article
              v-for="ext in plugins.stItems" :key="ext.id"
              class="v-pl-card v-st-card" :class="{ 'is-enabled': ext.enabled, 'is-st-blocked': stBlocked(ext) }"
              :data-st-id="ext.id" :data-st-status="ext.enabled ? 'enabled' : 'disabled'" :data-st-level="ext.compatibility.level"
            >
              <div class="v-pl-card-head">
                <span class="v-pl-glyph v-st-glyph" :class="{ 'is-on': ext.enabled }" aria-hidden="true">适</span>
                <div class="v-pl-card-main">
                  <div class="v-pl-title-row">
                    <h3>{{ stName(ext) }}</h3>
                    <span class="v-pl-id mono">{{ ext.id }}</span>
                    <span class="v-pl-state" :class="ext.enabled ? 'is-on' : 'is-off'" :data-st-state="ext.enabled ? 'enabled' : 'disabled'"><i></i>{{ ext.enabled ? '已启用' : '已停用' }}</span>
                    <span class="v-pl-state v-st-compat" :class="stBlocked(ext) ? 'is-blocked' : 'is-ready'" :data-st-compat="ext.compatibility.level"><i></i>{{ stBlocked(ext) ? '需要适配' : '前置检查通过' }}</span>
                  </div>
                  <p class="v-st-byline">
                    <span>版本 v{{ ext.version || '—' }}</span>
                    <span>作者 {{ ext.author || '未知' }}</span>
                    <span v-if="typeof ext.fileCount === 'number'">{{ ext.fileCount }} 个文件</span>
                    <span v-if="typeof ext.size === 'number'">{{ formatSize(ext.size) }}</span>
                  </p>
                </div>
              </div>

              <div v-if="ext.lastRun && ext.lastRun.level === 'error'" class="v-pl-runtime-error v-st-last-error" role="alert">
                <strong>上次运行错误：</strong>{{ ext.lastRun.message }}<span v-if="ext.lastRun.at"> · {{ formatTime(ext.lastRun.at) }}</span>
              </div>

              <dl class="v-pl-meta v-st-meta">
                <div class="v-st-source-cell">
                  <dt>来源仓库</dt>
                  <dd class="v-st-source">
                    <a v-if="safeStSource(ext)" :href="safeStSource(ext)" target="_blank" rel="noopener" data-st-source>{{ safeStSource(ext) }}</a>
                    <span v-else>来源地址未通过校验</span>
                  </dd>
                </div>
                <div><dt>固定提交</dt><dd><code class="mono" :title="ext.source.commit" data-st-commit>{{ ext.source.commit ? ext.source.commit.slice(0, 10) : '—' }}</code></dd></div>
                <div><dt>安装时间</dt><dd class="mono">{{ formatTime(ext.installedAt) }}</dd></div>
                <div v-if="ext.source.requestedRef"><dt>请求引用</dt><dd class="mono">{{ ext.source.requestedRef }}</dd></div>
              </dl>

              <div class="v-st-entries">
                <div class="v-st-entry-group">
                  <span class="v-st-entry-label">JS 入口</span>
                  <div class="v-st-entry-values"><code v-for="(entry, idx) in stEntries(ext.manifest.js)" :key="'js-' + idx">{{ entry }}</code><span v-if="!stEntries(ext.manifest.js).length" class="v-st-entry-none">—</span></div>
                </div>
                <div v-if="stEntries(ext.manifest.css).length" class="v-st-entry-group">
                  <span class="v-st-entry-label">CSS 入口</span>
                  <div class="v-st-entry-values"><code v-for="(entry, idx) in stEntries(ext.manifest.css)" :key="'css-' + idx">{{ entry }}</code></div>
                </div>
              </div>

              <div v-if="ext.compatibility.issues.length" class="v-st-issues-box">
                <strong class="v-st-issues-title">需要适配的问题（{{ ext.compatibility.issues.length }}）</strong>
                <ul class="v-st-issues">
                  <li v-for="(issue, idx) in ext.compatibility.issues" :key="idx">
                    <span>{{ issue.message }}</span><code v-if="issue.file">{{ issue.file }}</code>
                  </li>
                </ul>
              </div>

              <details v-if="ext.compatibility.warnings.length" class="v-st-warnings">
                <summary>兼容性警告（{{ ext.compatibility.warnings.length }}）</summary>
                <ul><li v-for="(warning, idx) in ext.compatibility.warnings" :key="idx">{{ noticeText(warning) }}</li></ul>
              </details>

              <div class="v-pl-card-foot">
                <div class="v-pl-actions">
                  <button
                    v-if="ext.enabled" class="btn btn-secondary btn-sm" type="button" data-action="st-disable"
                    :disabled="stIsBusy" @click="disableExtension(ext)"
                  >{{ stIsPending('disable', ext.id) ? '停用中…' : '停用' }}</button>
                  <button
                    v-else class="btn btn-sm" :class="stBlocked(ext) ? 'btn-secondary' : 'btn-primary'" type="button" data-action="st-enable"
                    :disabled="stIsBusy || stBlocked(ext)" :title="stBlocked(ext) ? '先解决兼容问题' : '启用扩展'" @click="enableExtension(ext)"
                  >{{ stIsPending('enable', ext.id) ? '启用中…' : '启用' }}</button>
                  <button
                    class="btn btn-sm" :class="confirmStId === ext.id ? 'btn-danger' : 'btn-secondary btn-delete'" type="button"
                    data-action="st-uninstall" :disabled="stIsBusy" @click="uninstallExtension(ext)"
                  >{{ stIsPending('uninstall', ext.id) ? '卸载中…' : confirmStId === ext.id ? '确认卸载' : '卸载' }}</button>
                  <button v-if="confirmStId === ext.id" class="btn btn-ghost btn-sm" type="button" :disabled="stIsBusy" @click="confirmStId = ''">取消</button>
                </div>
                <span
                  v-if="stIsPending('enable', ext.id) || stIsPending('disable', ext.id) || stIsPending('uninstall', ext.id)"
                  class="v-pl-working" role="status"
                ><i></i>{{ stPendingText(ext) }}</span>
                <span v-else-if="ext.enabled" class="v-pl-foot-note">已显示在顶栏「ST 扩展」工作区</span>
                <span v-else-if="stBlocked(ext)" class="v-pl-foot-note">修复兼容问题后重新安装并启用</span>
                <span v-else class="v-pl-foot-note">启用后可在顶栏「ST 扩展」打开界面</span>
              </div>

              <div v-if="confirmStId === ext.id" class="v-pl-confirm" role="alert">
                <strong>确认卸载兼容扩展「{{ stName(ext) }}」？</strong>
                <span>将移除扩展文件与界面；如果没有其他已启用的兼容扩展，顶栏「ST 扩展」入口也会消失。再次点击「确认卸载」继续。</span>
              </div>
            </article>
          </div>
            </section>
          </template>
          <template v-else>
            <div class="v-pl-install-intro" data-testid="plugin-install-panel">
              <strong>安装新插件</strong><p>下方分别为：SillyTavern 兼容扩展链接安装、官方可选原生插件、本地原生安装包。已安装的内容请切换到「已安装」管理。</p>
            </div>
            <section class="v-pl-section v-st-section v-st-section-install" aria-labelledby="v-pl-st-title">
              <div class="v-pl-sec-head"><div class="v-pl-sec-title"><span class="v-pl-sec-index" aria-hidden="true">01</span><h2 id="v-pl-st-title">安装 SillyTavern 兼容扩展</h2><span class="tag">GitHub</span></div><span class="v-pl-sec-hint">实验性 · 独立沙箱 · 固定提交</span></div>
          <div class="v-pl-notice v-st-notice" role="note">
            <span class="v-pl-notice-icon" aria-hidden="true">!</span>
            <p><strong>兼容扩展是第三方 JavaScript，与官方原生插件彼此独立。</strong>它们隔离在独立沙箱中运行，无法注入本应用主界面，也无法访问宿主 DOM 或凭据。这里仅支持可静态兼容的 SillyTavern 扩展子集，并非所有 ST 扩展都能运行；仅接受 GitHub 仓库链接，安装时固定到具体提交，不会运行 npm 脚本、安装钩子或子模块。请仅安装你信任的来源。</p>
          </div>
          <div v-if="stActionError || plugins.stError" class="v-pl-alert v-st-alert" role="alert">
            <span class="v-pl-alert-icon" aria-hidden="true">!</span>
            <div class="v-pl-alert-copy">
              <strong>{{ stActionError ? '操作未完成' : '无法读取兼容扩展列表' }}</strong>
              <p>{{ stActionError || plugins.stError }}</p>
            </div>
            <button v-if="!stActionError" class="btn btn-secondary btn-sm" type="button" :disabled="plugins.stLoading || stIsBusy" @click="refreshSt">重试</button>
          </div>
          <form class="v-st-install" @submit.prevent="installSt">
            <div class="v-st-install-copy">
              <strong>从 GitHub 仓库安装</strong>
              <p>解析仓库快照并执行静态前置检查。存在阻断项时仍会安装但保持停用，安装后会切到「已安装」并列出需解决的兼容问题；可选填分支、标签或提交，留空使用默认分支。</p>
            </div>
            <div class="v-st-install-row">
              <label class="v-st-field is-url">
                <span>仓库链接</span>
                <input
                  v-model="stUrl" type="text" inputmode="url" autocomplete="off" spellcheck="false"
                  data-st-url placeholder="https://github.com/owner/repo" :disabled="stIsBusy" aria-label="GitHub 仓库链接"
                />
              </label>
              <label class="v-st-field is-ref">
                <span>分支 / 标签 / 提交（可选）</span>
                <input
                  v-model="stRef" type="text" autocomplete="off" spellcheck="false"
                  data-st-ref placeholder="分支 / 标签 / 提交（留空默认分支）" :disabled="stIsBusy" aria-label="分支、标签或提交"
                />
              </label>
              <button class="btn btn-primary btn-sm v-st-install-btn" type="submit" data-action="st-install-link" :disabled="stIsBusy">
                {{ stBusy === 'install' ? '正在安装…' : '从链接安装' }}
              </button>
            </div>
            <div v-if="stBusy === 'install'" class="v-pl-working" role="status"><i></i><span>正在获取仓库快照并执行静态兼容检查，请稍候…</span></div>
          </form>
            </section>
        <section class="v-pl-section" aria-labelledby="v-pl-available-title">
          <div class="v-pl-sec-head">
            <div class="v-pl-sec-title">
              <span class="v-pl-sec-index" aria-hidden="true">03</span>
              <h2 id="v-pl-available-title">官方可选插件</h2>
              <span class="tag">{{ plugins.available.length }}</span>
            </div>
            <span class="v-pl-sec-hint">随应用提供的官方安装包 · 仅安装需要的功能</span>
          </div>

          <div v-if="!plugins.available.length" class="v-pl-empty is-compact">
            <span class="v-pl-empty-glyph" aria-hidden="true">件</span>
            <div>
              <strong>当前没有可用的官方插件包</strong>
              <p>这不影响已有插件；仍可在下方导入本地 .itavern-plugin.zip 安装包。</p>
            </div>
          </div>

          <div v-else class="v-pl-list">
            <article v-for="pkg in plugins.available" :key="pkg.id" class="v-pl-card v-pl-available" :class="{ 'is-installed': !!installedOf(pkg.id) }" :data-package-id="pkg.id">
              <div class="v-pl-card-head">
                <span class="v-pl-glyph" :class="{ 'is-on': !!installedOf(pkg.id) }" aria-hidden="true">{{ glyphOf(pkg.id) }}</span>
                <div class="v-pl-card-main">
                  <div class="v-pl-title-row">
                    <h3>{{ nameOf(pkg) }}</h3>
                    <span class="v-pl-id mono">{{ pkg.id }}</span>
                    <span class="v-pl-badge">官方</span>
                    <span v-if="pkg.updateAvailable" class="v-pl-state is-update"><i></i>可更新</span>
                    <span v-else-if="installedOf(pkg.id)" class="v-pl-state is-on"><i></i>已安装</span>
                  </div>
                  <p class="v-pl-desc">{{ descOf(pkg) }}</p>
                </div>
                <div class="v-pl-version-chip"><small>版本</small><strong class="mono">v{{ pkg.version || '—' }}</strong></div>
              </div>

              <dl class="v-pl-meta">
                <div><dt>安装包大小</dt><dd class="mono">{{ formatSize(pkg.size) }}</dd></div>
                <div><dt>安装包文件</dt><dd class="mono v-pl-file-name" :title="pkg.file">{{ pkg.file || downloadName(pkg) }}</dd></div>
                <div v-if="pkg.updateAvailable && pkg.installedVersion"><dt>版本变化</dt><dd class="mono">v{{ pkg.installedVersion }} → v{{ pkg.version }}</dd></div>
                <div v-else-if="installedOf(pkg.id)"><dt>已安装版本</dt><dd class="mono">v{{ installedOf(pkg.id)?.version || pkg.installedVersion || '—' }}</dd></div>
              </dl>

              <div class="v-pl-hash">
                <span class="v-pl-hash-label">SHA256</span>
                <code>{{ hashOf(pkg) || '未提供' }}</code>
              </div>

              <div class="v-pl-card-foot">
                <div class="v-pl-actions">
                  <button
                    class="btn btn-sm" :class="installedOf(pkg.id) ? 'btn-secondary' : 'btn-primary'" type="button"
                    data-action="plugin-install" :disabled="busy" @click="installOfficial(pkg)"
                  >
                    {{ isPending('install', pkg.id) ? (installedOf(pkg.id) ? '更新中…' : '安装中…') : (installedOf(pkg.id) ? '更新' : '安装') }}
                  </button>
                  <a
                    class="btn btn-secondary btn-sm v-pl-download" :href="plugins.packageUrl(pkg.id)" :download="downloadName(pkg)"
                    data-action="plugin-install-download"
                  ><span aria-hidden="true">↓</span> 下载安装包</a>
                </div>
                <span v-if="isPending('install', pkg.id)" class="v-pl-working" role="status"><i></i>正在校验安装包并{{ installedOf(pkg.id) ? '更新' : '安装' }}…</span>
                <span v-else-if="installedOf(pkg.id)" class="v-pl-foot-note">{{ pkg.updateAvailable ? '更新会保留插件数据' : '点击「更新」可用当前官方包重新安装' }}</span>
                <span v-else-if="pkg.id === 'stage'" class="v-pl-foot-note">安装后自动启用，顶栏出现「剧情」</span>
                <span v-else class="v-pl-foot-note">安装后自动启用</span>
              </div>
            </article>
          </div>
        </section>
        <section class="v-pl-section" aria-labelledby="v-pl-upload-title">
          <div class="v-pl-sec-head">
            <div class="v-pl-sec-title">
              <span class="v-pl-sec-index" aria-hidden="true">04</span>
              <h2 id="v-pl-upload-title">导入本地安装包</h2>
              <span class="v-pl-sec-optional">离线 / 自定义来源</span>
            </div>
            <span class="v-pl-sec-hint">.itavern-plugin.zip</span>
          </div>
          <div class="v-pl-upload" :class="{ 'has-file': !!selectedFile }">
            <div class="v-pl-upload-copy">
              <strong>选择官方插件安装包</strong>
              <p>仅支持 ZIP 格式的 ITavern 插件包（通常命名为 <code>.itavern-plugin.zip</code>）。选择的文件会以 Base64 编码提交到本机后端校验、解包并安装；官方源不可用时仍可在此离线导入。</p>
            </div>
            <div class="v-pl-upload-controls">
              <input
                id="plugin-package-file" ref="fileInput" class="v-pl-file" data-plugin-file type="file"
                accept=".itavern-plugin.zip,.zip,application/zip" :disabled="busy" aria-label="选择插件安装包" @change="onFileChange"
              />
              <button class="btn btn-primary btn-sm" type="button" data-action="plugin-import" :disabled="busy || !selectedFile" @click="importSelected">
                {{ pending === 'import' ? '正在导入安装…' : '导入并安装' }}
              </button>
            </div>
            <div class="v-pl-upload-foot">
              <span v-if="selectedFile" class="v-pl-selected"><strong>{{ selectedFile.name }}</strong><span class="mono">{{ formatSize(selectedFile.size) }}</span></span>
              <span v-else class="v-pl-foot-note">尚未选择文件 · 仅接受 .zip 安装包</span>
              <span v-if="pending === 'import'" class="v-pl-working" role="status"><i></i>正在读取安装包并上传…</span>
            </div>
          </div>
        </section>
          </template>
        </div>
      </div>
  </div>
</template>

<style scoped>
.v-plugins-view { background: var(--surface-canvas); }
.v-pl-scroll { flex: 1; min-height: 0; overflow-y: auto; padding: 18px clamp(14px, 3vw, 34px) 46px; background: radial-gradient(900px 320px at 18% -8%, rgba(218, 112, 44, .075), transparent 68%), linear-gradient(180deg, #131211, var(--surface-canvas)); }
.v-pl-inner { width: min(1080px, 100%); margin: 0 auto; display: flex; flex-direction: column; gap: 22px; }

.v-pl-notice { display: flex; gap: 12px; align-items: flex-start; padding: 13px 15px; border: 1px solid #5a3a25; border-left: 3px solid var(--accent); border-radius: 10px; background: linear-gradient(100deg, rgba(218, 112, 44, .11), rgba(28, 27, 26, .75) 48%); color: var(--text-2); font-size: 11.5px; line-height: 1.8; }
.v-pl-notice p { margin: 0; }
.v-pl-notice strong { color: #f1d7bd; font-weight: 600; margin-right: 4px; }
.v-pl-notice-icon { flex: none; width: 24px; height: 24px; margin-top: 2px; display: grid; place-items: center; border: 1px solid rgba(236, 139, 73, .55); border-radius: 50%; background: rgba(218, 112, 44, .1); color: var(--accent-hover); font: 600 12px/1 var(--font-mono); }

.v-pl-alert { display: flex; align-items: flex-start; gap: 10px; padding: 11px 13px; border: 1px solid #6b2f2a; border-radius: 10px; background: rgba(112, 49, 44, .2); color: #efb8b0; font-size: 11.5px; line-height: 1.7; }
.v-pl-alert-icon { flex: none; width: 22px; height: 22px; display: grid; place-items: center; border: 1px solid rgba(232, 112, 95, .55); border-radius: 50%; color: #f0a39a; font: 600 11px/1 var(--font-mono); }
.v-pl-alert-copy { flex: 1; min-width: 0; }
.v-pl-alert strong { display: block; color: #ffd4cd; font-size: 12px; }
.v-pl-alert p { margin: 2px 0 0; overflow-wrap: anywhere; }
.v-pl-progress { display: flex; align-items: center; gap: 8px; padding: 8px 12px; border: 1px solid #68401f; border-radius: 8px; background: var(--accent-wash); color: #f1c49a; font-size: 10.5px; }
.v-pl-progress i, .v-pl-working i { flex: none; width: 5px; height: 5px; border-radius: 50%; background: var(--accent-hover); animation: vPlPulse 1s ease-in-out infinite; }

.v-pl-section { display: flex; flex-direction: column; gap: 10px; }
.v-pl-sec-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 0 2px; }
.v-pl-sec-title { display: flex; align-items: center; gap: 9px; min-width: 0; }
.v-pl-sec-index { color: var(--accent-hover); font: 500 9.5px/1 var(--font-mono); letter-spacing: .08em; }
.v-pl-sec-title h2 { margin: 0; color: var(--text-strong); font: 600 15px/1.3 var(--font-ui); letter-spacing: .02em; white-space: nowrap; }
.v-pl-sec-hint { color: var(--text-3); font-size: 10px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.v-pl-sec-optional { padding: 2px 7px; border: 1px solid var(--line); border-radius: 999px; color: var(--text-3); font-size: 9.5px; line-height: 1.4; white-space: nowrap; }
.v-pl-list { display: flex; flex-direction: column; gap: 10px; }

.v-pl-card { position: relative; padding: 16px 18px 14px; border: 1px solid var(--line-2); border-radius: 12px; background: linear-gradient(160deg, rgba(40, 39, 38, .72), rgba(24, 23, 22, .9)); box-shadow: 0 10px 30px rgba(0, 0, 0, .12); overflow: hidden; transition: border-color .18s, box-shadow .18s; }
.v-pl-card::before { content: ""; position: absolute; left: 0; top: 0; bottom: 0; width: 2px; background: transparent; }
.v-pl-card.is-enabled::before, .v-pl-card.is-installed::before { background: linear-gradient(180deg, var(--accent-hover), rgba(218, 112, 44, 0)); }
.v-pl-card:hover { border-color: var(--line-3); box-shadow: 0 12px 34px rgba(0, 0, 0, .2); }
.v-pl-card-head { display: flex; align-items: flex-start; gap: 12px; }
.v-pl-glyph { flex: none; display: grid; place-items: center; width: 42px; height: 42px; border: 1px solid var(--line-2); border-radius: 11px; background: linear-gradient(145deg, #2c2825, #1a1918); color: var(--text-2); font: 500 19px/1 var(--font-serif); }
.v-pl-glyph.is-on { border-color: rgba(226, 137, 84, .45); background: linear-gradient(145deg, rgba(218, 112, 44, .22), rgba(76, 45, 28, .24)); color: #ffd8b5; box-shadow: inset 0 1px 0 rgba(255, 225, 195, .08); }
.v-pl-card-main { flex: 1; min-width: 0; }
.v-pl-title-row { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 8px; min-height: 22px; }
.v-pl-title-row h3 { margin: 0; color: var(--text-strong); font: 600 14px/1.35 var(--font-ui); letter-spacing: .015em; }
.v-pl-id { padding: 1px 5px; border: 1px solid var(--line); border-radius: 4px; color: var(--text-3); font-size: 9px; line-height: 1.5; }
.v-pl-badge { display: inline-flex; align-items: center; height: 19px; padding: 0 6px; border: 1px solid #68401f; border-radius: 4px; background: var(--accent-wash); color: var(--accent-hover); font-size: 9px; letter-spacing: .08em; line-height: 1; }
.v-pl-state { display: inline-flex; align-items: center; gap: 5px; height: 20px; padding: 0 8px; border: 1px solid var(--line-2); border-radius: 999px; font-size: 9.5px; line-height: 1; white-space: nowrap; }
.v-pl-state i { width: 5px; height: 5px; border-radius: 50%; background: currentColor; opacity: .9; }
.v-pl-state.is-on { color: #a8c7b1; border-color: #385248; background: rgba(104, 153, 123, .1); }
.v-pl-state.is-on i { background: #8fc4a5; box-shadow: 0 0 6px rgba(143, 196, 165, .65); }
.v-pl-state.is-off { color: var(--text-3); background: rgba(255, 255, 255, .02); }
.v-pl-state.is-warn { color: #e5c48e; border-color: #5c491e; background: rgba(208, 162, 21, .06); }
.v-pl-state.is-update { color: #f1c49a; border-color: #68401f; background: var(--accent-wash); }
.v-pl-desc { margin: 5px 0 0; color: var(--text-2); font-size: 11px; line-height: 1.65; overflow-wrap: anywhere; }
.v-pl-version-chip { flex: none; display: flex; flex-direction: column; align-items: flex-end; gap: 2px; padding: 4px 9px; border: 1px solid var(--line); border-radius: 8px; background: rgba(10, 10, 10, .25); }
.v-pl-version-chip small { color: var(--text-3); font-size: 8.5px; letter-spacing: .1em; }
.v-pl-version-chip strong { color: #e7c9a9; font-size: 10.5px; font-weight: 500; }

.v-pl-switch { flex: none; width: 38px; height: 24px; margin-top: 2px; display: inline-flex; align-items: center; justify-content: center; border-radius: 999px; }
.v-pl-switch:disabled { opacity: .5; cursor: not-allowed; }
.v-pl-switch-track { position: relative; display: block; width: 36px; height: 20px; border: 1px solid var(--line-3); border-radius: 999px; background: var(--surface-canvas); transition: all .18s; }
.v-pl-switch-track i { position: absolute; left: 2px; top: 2px; width: 14px; height: 14px; border-radius: 50%; background: #8e8880; transition: all .18s; }
.v-pl-switch.is-on .v-pl-switch-track { border-color: rgba(226, 137, 84, .62); background: rgba(218, 112, 44, .24); }
.v-pl-switch.is-on .v-pl-switch-track i { left: 18px; background: #f6c498; box-shadow: 0 0 8px rgba(240, 163, 101, .45); }
.v-pl-switch:hover:not(:disabled) .v-pl-switch-track { border-color: var(--accent); }
.v-pl-switch:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }

.v-pl-runtime-error { margin: 10px 0 0 54px; padding: 7px 10px; border: 1px solid rgba(208, 162, 21, .28); border-radius: 7px; background: rgba(208, 162, 21, .06); color: #e5c48e; font-size: 10.5px; line-height: 1.6; overflow-wrap: anywhere; }
.v-pl-meta { display: flex; flex-wrap: wrap; gap: 8px 0; margin: 12px 0 0 54px; padding: 9px 0; border-top: 1px solid var(--line); border-bottom: 1px dashed var(--line); }
.v-pl-meta > div { display: flex; flex-direction: column; gap: 3px; min-width: 0; padding: 0 16px; border-left: 1px solid var(--line); }
.v-pl-meta > div:first-child { padding-left: 0; border-left: 0; }
.v-pl-meta dt { color: var(--text-3); font-size: 9px; letter-spacing: .09em; text-transform: uppercase; }
.v-pl-meta dd { margin: 0; color: var(--text); font-size: 10.5px; line-height: 1.45; overflow-wrap: anywhere; }
.v-pl-file-name { max-width: 260px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.v-pl-hash { display: flex; align-items: flex-start; gap: 9px; margin: 10px 0 0 54px; padding: 7px 9px; border: 1px solid var(--line); border-radius: 7px; background: rgba(10, 10, 10, .32); }
.v-pl-hash-label { flex: none; color: var(--accent-hover); font: 600 8.5px/1.7 var(--font-mono); letter-spacing: .08em; }
.v-pl-hash code { min-width: 0; color: var(--text-3); font: 400 9.5px/1.7 var(--font-mono); word-break: break-all; }
.v-pl-tip { margin: 10px 0 0 54px; color: #d8b794; font-size: 10.5px; line-height: 1.7; }
.v-pl-tip.is-muted { color: var(--text-3); }

.v-pl-card-foot { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px 12px; margin-top: 12px; }
.v-pl-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 7px; }
.v-pl-actions .btn { min-width: 66px; height: 28px; }
.v-pl-download { gap: 4px; text-decoration: none; }
.v-pl-download > span { color: var(--accent-hover); font-family: var(--font-mono); font-size: 11px; line-height: 1; }
.v-pl-foot-note { color: var(--text-3); font-size: 10px; line-height: 1.55; }
.v-pl-working { display: inline-flex; align-items: center; gap: 6px; color: #e6b78f; font-size: 10px; }
.v-pl-confirm { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 8px; margin-top: 10px; padding: 9px 11px; border: 1px solid #6b2f2a; border-radius: 8px; background: rgba(112, 49, 44, .22); color: #efb8b0; font-size: 10.5px; line-height: 1.7; }
.v-pl-confirm strong { color: #ffd4cd; font-weight: 600; white-space: nowrap; }
.v-pl-confirm span { flex: 1; min-width: 210px; }

.v-pl-empty { display: flex; align-items: center; gap: 14px; padding: 22px 20px; border: 1px dashed var(--line-2); border-radius: 12px; background: rgba(22, 21, 20, .55); }
.v-pl-empty.is-compact { padding: 15px 18px; }
.v-pl-empty-glyph { flex: none; display: grid; place-items: center; width: 42px; height: 42px; border: 1px solid var(--line-2); border-radius: 11px; color: var(--text-3); font: 500 19px/1 var(--font-serif); background: linear-gradient(145deg, #242220, #181716); }
.v-pl-empty strong { display: block; color: var(--text); font-size: 12px; font-weight: 600; }
.v-pl-empty p { margin: 4px 0 0; max-width: 640px; color: var(--text-3); font-size: 10.5px; line-height: 1.7; }

.v-pl-upload { display: flex; flex-direction: column; gap: 11px; padding: 16px 18px; border: 1px dashed var(--line-3); border-radius: 12px; background: linear-gradient(160deg, rgba(33, 31, 29, .72), rgba(21, 20, 19, .9)); transition: border-color .18s; }
.v-pl-upload:hover { border-color: rgba(226, 137, 84, .48); }
.v-pl-upload.has-file { border-style: solid; border-color: rgba(226, 137, 84, .4); }
.v-pl-upload-copy strong { display: block; color: var(--text-strong); font-size: 12px; font-weight: 600; }
.v-pl-upload-copy p { margin: 4px 0 0; color: var(--text-3); font-size: 10.5px; line-height: 1.75; }
.v-pl-upload-copy code { color: var(--text-2); font-family: var(--font-mono); font-size: 10px; }
.v-pl-upload-controls { display: flex; align-items: center; flex-wrap: wrap; gap: 9px; }
.v-pl-file { flex: 1; min-width: 220px; max-width: 100%; padding: 5px 7px; border: 1px solid var(--line-2); border-radius: 8px; background: var(--surface-canvas); color: var(--text-2); font-size: 10.5px; }
.v-pl-file::file-selector-button { margin-right: 10px; padding: 4px 10px; border: 1px solid var(--line-3); border-radius: 6px; background: var(--surface-raised); color: var(--text); font: 500 10.5px/1.5 var(--font-ui); cursor: pointer; }
.v-pl-file::file-selector-button:hover { border-color: var(--accent); color: var(--accent-hover); }
.v-pl-file:disabled { opacity: .55; }
.v-pl-upload-foot { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 7px 12px; min-height: 20px; }
.v-pl-selected { display: inline-flex; align-items: baseline; flex-wrap: wrap; gap: 7px; color: #e7d4be; font-size: 10.5px; overflow-wrap: anywhere; }
.v-pl-selected span { color: var(--text-3); font-size: 9.5px; }

/* SillyTavern sandboxed compatibility extensions */
.v-st-notice { border-color: #5c491e; border-left-color: #d9a441; background: linear-gradient(100deg, rgba(208, 162, 21, .09), rgba(28, 27, 26, .75) 48%); }
.v-st-notice strong { color: #f1d9ad; }
.v-st-notice .v-pl-notice-icon { border-color: rgba(229, 196, 142, .55); background: rgba(208, 162, 21, .08); color: #f1d39a; }
.v-st-install { display: flex; flex-direction: column; gap: 10px; padding: 14px 16px; border: 1px solid var(--line-2); border-radius: 12px; background: linear-gradient(160deg, rgba(36, 34, 31, .72), rgba(22, 21, 20, .9)); }
.v-st-install-copy strong { display: block; color: var(--text-strong); font-size: 12px; font-weight: 600; }
.v-st-install-copy p { margin: 4px 0 0; color: var(--text-3); font-size: 10.5px; line-height: 1.7; }
.v-st-install-row { display: flex; flex-wrap: wrap; align-items: flex-end; gap: 9px; }
.v-st-field { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.v-st-field > span { color: var(--text-3); font-size: 9.5px; letter-spacing: .04em; }
.v-st-field input { width: 100%; height: 30px; padding: 0 9px; border: 1px solid var(--line-2); border-radius: 8px; background: var(--surface-canvas); color: var(--text); font-size: 11px; outline: none; transition: border-color .15s; }
.v-st-field input::placeholder { color: var(--text-3); opacity: .82; }
.v-st-field input:focus { border-color: var(--accent); box-shadow: 0 0 0 2px rgba(218, 112, 44, .12); }
.v-st-field input:disabled { opacity: .55; }
.v-st-field.is-url { flex: 1.25 1 280px; }
.v-st-field.is-ref { flex: 1 1 220px; }
.v-st-install-btn { flex: none; min-width: 104px; height: 30px; }

.v-st-card.is-st-blocked::before { background: linear-gradient(180deg, #d9a441, rgba(208, 162, 21, 0)); }
.v-st-glyph { border-color: #5c491e; color: #e5c48e; }
.v-st-byline { display: flex; flex-wrap: wrap; align-items: center; gap: 2px 10px; margin: 5px 0 0; color: var(--text-2); font-size: 10.5px; line-height: 1.6; overflow-wrap: anywhere; }
.v-st-compat.is-ready { color: #a8c7b1; border-color: #385248; background: rgba(104, 153, 123, .1); }
.v-st-compat.is-ready i { background: #8fc4a5; }
.v-st-compat.is-blocked { color: #e5c48e; border-color: #5c491e; background: rgba(208, 162, 21, .07); }
.v-st-compat.is-blocked i { background: #e5c48e; }
.v-st-last-error { margin-left: 0; }
.v-st-last-error strong { color: #f0d49b; font-weight: 600; }
.v-st-source-cell { flex: 1 1 250px; }
.v-st-source a { color: #e7b98f; text-decoration: underline; text-underline-offset: 2px; overflow-wrap: anywhere; }
.v-st-source a:hover { color: var(--accent-hover); }
.v-st-meta code { color: var(--text); }
.v-st-entries { display: flex; flex-direction: column; gap: 6px; margin-top: 10px; padding: 8px 10px; border: 1px solid var(--line); border-radius: 8px; background: rgba(10, 10, 10, .26); }
.v-st-entry-group { display: flex; align-items: flex-start; gap: 8px; min-width: 0; }
.v-st-entry-label { flex: none; width: 48px; padding-top: 1px; color: var(--accent-hover); font: 600 8.5px/1.8 var(--font-mono); letter-spacing: .05em; }
.v-st-entry-values { display: flex; flex-wrap: wrap; gap: 4px 6px; min-width: 0; }
.v-st-entry-values code { max-width: 100%; padding: 1px 5px; border: 1px solid var(--line); border-radius: 4px; color: var(--text-2); font: 400 9.5px/1.6 var(--font-mono); overflow-wrap: anywhere; }
.v-st-entry-none { color: var(--text-3); font-size: 10px; line-height: 1.7; }
.v-st-issues-box { margin-top: 10px; padding: 9px 11px; border: 1px solid #6b4e22; border-radius: 8px; background: rgba(208, 162, 21, .055); }
.v-st-issues-title { display: block; margin-bottom: 4px; color: #f1d39a; font-size: 10.5px; font-weight: 600; }
.v-st-issues { display: flex; flex-direction: column; gap: 4px; margin: 0; padding-left: 17px; color: #e5c48e; font-size: 10.5px; line-height: 1.7; }
.v-st-issues li { overflow-wrap: anywhere; }
.v-st-issues code { display: inline-block; margin-left: 5px; padding: 0 4px; border: 1px solid rgba(208, 162, 21, .25); border-radius: 4px; color: #d8b794; font: 400 9px/1.6 var(--font-mono); }
.v-st-warnings { margin-top: 8px; color: var(--text-3); font-size: 10px; line-height: 1.65; }
.v-st-warnings summary { width: fit-content; color: #cbb58d; cursor: pointer; user-select: none; }
.v-st-warnings summary:hover { color: var(--text-2); }
.v-st-warnings ul { display: flex; flex-direction: column; gap: 2px; margin: 5px 0 0; padding-left: 18px; overflow-wrap: anywhere; }

@keyframes vPlPulse { 0%, 100% { opacity: .35; transform: scale(.85); } 50% { opacity: 1; transform: scale(1); } }
@media (max-width: 680px) {
  .v-pl-meta, .v-pl-hash, .v-pl-tip, .v-pl-runtime-error { margin-left: 0; }
  .v-pl-sec-hint { display: none; }
  .v-pl-card { padding: 14px; }
  .v-pl-meta > div { padding: 0 10px; }
  .v-pl-empty { align-items: flex-start; }
  .v-pl-version-chip { display: none; }
}


/* v3.2 bottom-sheet workspace with distinct installed and installation panels. */
.v-plugins-view.v-plugin-inline { display: flex; flex-direction: column; height: 100%; min-height: 0; background: #131211; overflow: hidden; }
.v-pl-inline-head { flex: none; padding: 14px clamp(16px, 2.2vw, 30px); border-bottom: 1px solid var(--line); background: linear-gradient(100deg, rgba(218,112,44,.065), transparent 42%); }
.v-pl-inline-head .view-title { font-size: 21px; }
.v-pl-panel-tabs { flex: none; display: flex; gap: 8px; padding: 12px clamp(16px, 2.2vw, 30px) 0; background: #151413; }
.v-pl-panel-tab { position: relative; display: flex; align-items: center; gap: 10px; flex: 1 1 0; min-width: 0; padding: 10px 13px; border: 1px solid var(--line-2); border-radius: 10px 10px 0 0; background: rgba(255,255,255,.018); color: var(--text-2); text-align: left; cursor: pointer; transition: background .16s, border-color .16s, color .16s; }
.v-pl-panel-tab > span:nth-child(2) { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.v-pl-panel-tab strong { color: inherit; font-size: 12.5px; font-weight: 600; }
.v-pl-panel-tab small { color: var(--text-3); font-size: 9.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.v-pl-panel-tab em { margin-left: auto; min-width: 24px; padding: 2px 7px; border-radius: 999px; background: rgba(255,255,255,.055); color: var(--text-2); font: 600 10px/1.5 var(--font-mono); text-align: center; font-style: normal; }
.v-pl-panel-tab:hover { background: rgba(255,255,255,.04); color: var(--text); }
.v-pl-panel-tab.active { border-color: rgba(228,143,91,.46); background: linear-gradient(180deg, rgba(218,112,44,.15), rgba(218,112,44,.035)); color: #f4ddc6; }
.v-pl-panel-tab.active::after { content: ""; position: absolute; left: 14px; right: 14px; bottom: -1px; height: 2px; background: var(--accent); }
.v-pl-panel-tab.active em { background: rgba(218,112,44,.2); color: #ffd8b6; }
.v-pl-tab-glyph { flex: none; width: 27px; height: 27px; display: inline-flex; align-items: center; justify-content: center; border: 1px solid rgba(255,231,208,.13); border-radius: 7px; background: rgba(0,0,0,.18); color: #c5ac95; font-size: 11px; }
.v-pl-panel-tab.active .v-pl-tab-glyph { border-color: rgba(236,150,95,.45); color: var(--accent-hover); }
.v-pl-syncbar { flex: none; height: 2px; overflow: hidden; background: rgba(255,255,255,.04); }
.v-pl-syncbar i { display: block; width: 34%; height: 100%; background: linear-gradient(90deg, transparent, var(--accent), #ffd4ac, transparent); animation: vPlSyncbar 1.05s linear infinite; }
.v-plugins-view .v-pl-sec-title h2 { font-size: 14px; }
.v-plugins-view .v-pl-scroll { background: radial-gradient(900px 320px at 18% -8%, rgba(218, 112, 44, .07), transparent 68%), linear-gradient(180deg, #151413, var(--surface-canvas)); }
@keyframes vPlSyncbar { from { transform: translateX(-110%); } to { transform: translateX(310%); } }
@media (max-width: 680px) { .v-pl-inline-head, .v-pl-panel-tabs { padding-left: 14px; padding-right: 14px; } .v-pl-panel-tab { padding: 9px 10px; gap: 7px; } .v-pl-panel-tab small { display: none; } }
.v-plugins-view.v-plugin-inline { padding-left: env(safe-area-inset-left, 0px); padding-right: env(safe-area-inset-right, 0px); padding-bottom: env(safe-area-inset-bottom, 0px); }
@media (max-width: 760px) {
  .v-pl-panel-tab { min-height: 44px; }
  .v-plugins-view .btn { min-height: 44px; }
  .v-pl-actions .btn { height: auto; }
  .v-pl-switch { width: 44px; height: 44px; margin-top: 0; }
  .v-pl-file { min-height: 44px; font-size: 16px; }
  .v-st-field input { height: 44px; font-size: 16px; }
  .v-st-install-btn { height: 44px; }
  .v-st-warnings summary { display: inline-flex; align-items: center; min-height: 44px; }
}

/* Plugin workspace uses the same live theme tokens as the rest of ITavern: wallpaper remains visible through glass
   surfaces and an extracted image accent recolours tabs, active states, glyphs, switches and focus rings. */
.v-plugins-view.v-plugin-inline { background: transparent; }
.v-plugin-inline .v-pl-inline-head { background: linear-gradient(100deg, color-mix(in srgb, var(--accent) 10%, transparent), transparent 46%); border-bottom-color: var(--line); }
.v-plugin-inline .v-pl-panel-tabs { background: transparent; }
.v-plugin-inline .v-pl-panel-tab { background: color-mix(in srgb, var(--surface-panel) 68%, transparent); border-color: var(--line-2); color: var(--text-2); }
.v-plugin-inline .v-pl-panel-tab:hover { background: var(--surface-raised); color: var(--text); }
.v-plugin-inline .v-pl-panel-tab.active { border-color: color-mix(in srgb, var(--accent) 56%, transparent); background: linear-gradient(180deg, color-mix(in srgb, var(--accent) 18%, transparent), color-mix(in srgb, var(--accent) 4%, transparent)); color: var(--text-strong); }
.v-plugin-inline .v-pl-panel-tab.active::after { background: var(--accent); }
.v-plugin-inline .v-pl-panel-tab.active em { background: color-mix(in srgb, var(--accent) 22%, transparent); color: var(--text-strong); }
.v-plugin-inline .v-pl-panel-tab em { background: color-mix(in srgb, var(--surface-canvas) 55%, transparent); color: var(--text-2); }
.v-plugin-inline .v-pl-tab-glyph { border-color: var(--line-2); background: var(--surface-canvas); color: var(--text-3); }
.v-plugin-inline .v-pl-panel-tab.active .v-pl-tab-glyph { border-color: color-mix(in srgb, var(--accent) 52%, transparent); background: color-mix(in srgb, var(--accent) 14%, transparent); color: var(--accent-hover); }
.v-plugin-inline .v-pl-scroll { background: transparent; }
.v-plugin-inline .v-pl-section .v-pl-sec-index { color: var(--accent-hover); }
.v-plugin-inline .v-pl-card { background: linear-gradient(160deg, color-mix(in srgb, var(--surface-raised) 88%, transparent), color-mix(in srgb, var(--surface-panel) 90%, transparent)); box-shadow: 0 10px 30px rgba(0, 0, 0, .14); }
.v-plugin-inline .v-pl-card.is-enabled::before, .v-plugin-inline .v-pl-card.is-installed::before { background: linear-gradient(180deg, var(--accent-hover), transparent); }
.v-plugin-inline .v-pl-glyph { background: var(--surface-raised); color: var(--text-2); }
.v-plugin-inline .v-pl-glyph.is-on { border-color: color-mix(in srgb, var(--accent) 50%, transparent); background: color-mix(in srgb, var(--accent) 18%, var(--surface-panel)); color: var(--accent-hover); }
.v-plugin-inline .v-pl-version-chip, .v-plugin-inline .v-pl-hash, .v-plugin-inline .v-st-entries { background: color-mix(in srgb, var(--surface-canvas) 68%, transparent); }
.v-plugin-inline .v-pl-version-chip strong, .v-plugin-inline .v-pl-tip, .v-plugin-inline .v-pl-working, .v-plugin-inline .v-st-source a { color: var(--accent-hover); }
.v-plugin-inline .v-pl-selected { color: var(--text-2); }
.v-plugin-inline .v-pl-switch.is-on .v-pl-switch-track { border-color: color-mix(in srgb, var(--accent) 62%, transparent); background: color-mix(in srgb, var(--accent) 28%, transparent); }
.v-plugin-inline .v-pl-switch.is-on .v-pl-switch-track i { background: var(--accent-hover); box-shadow: 0 0 8px color-mix(in srgb, var(--accent) 55%, transparent); }
.v-plugin-inline .v-pl-empty { background: color-mix(in srgb, var(--surface-panel) 70%, transparent); }
.v-plugin-inline .v-pl-empty-glyph { background: var(--surface-raised); }
.v-plugin-inline .v-pl-upload, .v-plugin-inline .v-st-install { background: linear-gradient(160deg, color-mix(in srgb, var(--surface-raised) 84%, transparent), color-mix(in srgb, var(--surface-panel) 88%, transparent)); }
.v-plugin-inline .v-pl-notice { border-color: color-mix(in srgb, var(--accent) 32%, transparent); border-left-color: var(--accent); background: linear-gradient(100deg, color-mix(in srgb, var(--accent) 12%, transparent), color-mix(in srgb, var(--surface-panel) 84%, transparent) 48%); }
.v-plugin-inline .v-pl-notice strong { color: var(--text-strong); }
.v-plugin-inline .v-pl-notice-icon { border-color: color-mix(in srgb, var(--accent) 55%, transparent); background: color-mix(in srgb, var(--accent) 12%, transparent); color: var(--accent-hover); }
.v-plugin-inline .v-st-notice { border-color: color-mix(in srgb, var(--warning) 35%, transparent); border-left-color: var(--warning); background: linear-gradient(100deg, color-mix(in srgb, var(--warning) 10%, transparent), color-mix(in srgb, var(--surface-panel) 86%, transparent) 48%); }
.v-plugin-inline .v-st-field input, .v-plugin-inline .v-pl-file { background: color-mix(in srgb, var(--surface-canvas) 80%, transparent); }
.v-plugin-inline .v-st-field input:focus { border-color: var(--accent); box-shadow: 0 0 0 2px color-mix(in srgb, var(--accent) 16%, transparent); }
</style>
