<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useSettingsStore } from '../../stores/settings';
import { useSessionStore } from '../../stores/session';
import { useCatalogStore } from '../../stores/catalog';
import { useToastStore } from '../../stores/toast';
import { THEMES, DEFAULT_CUSTOM_THEME } from '../../utils/themes';
import { deriveCustomTheme, extractPaletteFromImage, extractPaletteFromImageSource, imageFileToDataUrl } from '../../utils/palette';
import { paletteFromUploadedBackground, paletteSwatches, resolveSessionPalette, sessionPaletteDescription } from '../../utils/sessionPalette';

const settings = useSettingsStore();
const session = useSessionStore();
const catalog = useCatalogStore();
const toast = useToastStore();
const paletteInput = ref<HTMLInputElement | null>(null);
const uiBgInput = ref<HTMLInputElement | null>(null);
const convBgInput = ref<HTMLInputElement | null>(null);
const paletteBusy = ref(false);
const uiBgBusy = ref(false);
const convPaletteBusy = ref(false);
const section = ref<'typography' | 'appearance'>('appearance');

const themeCards = computed<{ id: string; name: string; note: string; swatches: string[] }[]>(() => {
  const cards: { id: string; name: string; note: string; swatches: string[] }[] = (Object.keys(THEMES) as (keyof typeof THEMES)[]).map((id) => ({ id: id as string, name: THEMES[id].name as string, note: THEMES[id].note as string, swatches: [...THEMES[id].swatches] as string[] }));
  const c = deriveCustomTheme(settings.prefs.customTheme || DEFAULT_CUSTOM_THEME);
  cards.push({ id: 'custom', name: '自定义', note: '手动色盘 / 图片取色', swatches: [c.canvas, c.panel, c.accent, c.text] });
  return cards;
});
const themeName = computed(() => themeCards.value.find((t) => t.id === settings.prefs.theme)?.name || '墨铜');
const uiBg = computed(() => settings.prefs.uiBg);
const target = computed(() => session.sessions.find((s) => s.id === settings.appearanceScope.convId) || session.activeSession || session.sessions[0] || null);
const scope = computed(() => (settings.appearanceScope.scope === 'conversation' && target.value ? 'conversation' : 'global'));
const convAppearance = computed<any>(() => target.value?.appearance || {});
const convKind = computed(() => convAppearance.value.kind || convAppearance.value.background || 'none');
const hasConvOverride = computed(() => convKind.value !== 'none' || !!(convAppearance.value.customBg || convAppearance.value.custom));
const bgLabel = (k: string) => ({ none: '无背景', harbor: '港雾', letter: '信笺', custom: '自定义图片' }[k] || '无背景');
const convPalette = computed(() => resolveSessionPalette(target.value?.appearance));
const convPaletteDesc = computed(() => sessionPaletteDescription(target.value?.appearance));
const headerSummary = computed(() => section.value === 'typography'
  ? `正文字号 ${settings.prefs.msgSize}px · 行高 ${Number(settings.prefs.msgLeading).toFixed(2)}`
  : `${themeName.value} · ${uiBg.value.kind === 'none' ? '无界面背景' : bgLabel(uiBg.value.kind)}`);
const customFields = [['accent', '强调色'], ['canvas', '背景色'], ['panel', '面板色'], ['text', '文字色']] as const;

function openTypography() { section.value = 'typography'; }
function openGlobalAppearance() { section.value = 'appearance'; setScope('global'); }
function openConversation(s: any) { section.value = 'appearance'; setScope('conversation', s.id); }
function resetTypography() { settings.prefs.msgSize = 17; settings.prefs.msgLeading = 1.75; settings.scheduleSave(); toast.notify('已恢复默认排印：17px / 1.75'); }
function setTheme(id: string) { settings.setTheme(id); }
function updateColor(key: 'accent' | 'canvas' | 'panel' | 'text', e: Event) {
  const value = (e.target as HTMLInputElement).value.toUpperCase();
  settings.updateCustomTheme(key, value);
}
function resetCustom() {
  settings.prefs.customTheme = { ...DEFAULT_CUSTOM_THEME };
  settings.setTheme('custom');
  toast.notify('已恢复默认自定义色盘');
}
function choosePaletteImage() { paletteInput.value?.click(); }
async function applyImageBackground(file: File): Promise<{ dark: boolean }> {
  // Decode both outputs before mutating prefs so a failed upload never leaves a half-applied background or palette.
  const [extracted, data] = await Promise.all([extractPaletteFromImage(file), imageFileToDataUrl(file, 1920)]);
  settings.prefs.theme = 'custom';
  settings.prefs.customTheme = { ...extracted.colors };
  settings.updateUiBg({ custom: data, kind: 'custom', paletteSynced: true });
  settings.apply();
  return extracted;
}
// Older builds persisted a custom background without its palette. Heal that state once from the stored image;
// an explicit theme choice after a synced upload keeps its marker and is not overridden on later visits.
async function healLegacyBackgroundPalette() {
  if (settings.prefs.uiBg.kind !== 'custom' || !settings.prefs.uiBg.custom || settings.prefs.uiBg.paletteSynced) return;
  try {
    const sampled = await extractPaletteFromImageSource(settings.prefs.uiBg.custom);
    settings.prefs.customTheme = { ...sampled.colors };
    settings.prefs.theme = 'custom';
    settings.updateUiBg({ paletteSynced: true });
    settings.apply();
    toast.notify('已根据已保存的背景图片补齐全局配色');
  } catch { /* keep the existing appearance retryable on the next visit */ }
}
onMounted(() => { void healLegacyBackgroundPalette(); });
async function onPaletteFile(e: Event) {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file || paletteBusy.value) return;
  paletteBusy.value = true;
  try {
    const extracted = await applyImageBackground(file);
    toast.notify(`已从图片生成配色并设为界面背景（图片${extracted.dark ? '偏暗' : '偏亮'}）`, { kind: 'ok' });
  } catch (err) { toast.notify('图片取色失败：' + (err instanceof Error ? err.message : String(err)), { kind: 'error' }); }
  finally { paletteBusy.value = false; }
}
function setUiBgKind(kind: 'none' | 'harbor' | 'letter') { settings.updateUiBg({ kind }); }
function chooseUiBg() { uiBgInput.value?.click(); }
async function onUiBgFile(e: Event) {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0]; input.value = '';
  if (!file || uiBgBusy.value) return;
  uiBgBusy.value = true;
  try {
    const extracted = await applyImageBackground(file);
    toast.notify(`已更新软件界面背景，并同步生成全局配色（图片${extracted.dark ? '偏暗' : '偏亮'}）`, { kind: 'ok' });
  } catch (err) { toast.notify((err instanceof Error ? err.message : String(err)) || '图片处理失败', { kind: 'error' }); }
  finally { uiBgBusy.value = false; }
}
function setUiBgNumber(key: 'dim' | 'opacity' | 'blur' | 'glass', e: Event) { settings.updateUiBg({ [key]: Number((e.target as HTMLInputElement).value) }); }
function toggleRender(key: 'jsonRender' | 'htmlRender' | 'replyOptions', value: boolean) {
  settings.updatePref(key, value);
  const label = key === 'jsonRender' ? 'JSON 渲染' : key === 'htmlRender' ? 'HTML 渲染' : '回复选项';
  toast.notify(`${label}：${value ? '开' : '关'}`);
}
async function setScope(next: 'global' | 'conversation', id?: string) {
  const convId = next === 'conversation' ? (id || target.value?.id || null) : (settings.appearanceScope.convId || null);
  if (next === 'conversation' && !convId) return;
  settings.appearanceScope = { scope: next === 'conversation' ? 'conversation' : 'global', convId };
  try { await settings.saveNow(); } catch (err) { toast.notify('保存外观范围失败：' + (err instanceof Error ? err.message : String(err)), { kind: 'error' }); }
}
async function patchConv(next: Record<string, unknown>, okMessage?: string) {
  if (!target.value) return;
  try {
    await session.updateSession(target.value.id, { appearance: { ...(convAppearance.value || {}), ...next } });
    if (okMessage) toast.notify(okMessage);
  } catch (err) { toast.notify('保存会话外观失败：' + (err instanceof Error ? err.message : String(err)), { kind: 'error' }); }
}
function setConvKind(kind: 'none' | 'harbor' | 'letter') {
  if (!target.value) return;
  if (kind === 'none') { patchConv({ kind: 'none', background: 'none', palette: null, dim: convAppearance.value.dim ?? 0.68 }); return; }
  patchConv({ kind, background: kind, palette: null, dim: convAppearance.value.dim ?? 0.68 }, `已设置对话背景，并自动匹配${kind === 'harbor' ? '港雾' : '信笺'}配色`);
}
function chooseConvBg() { if (!target.value) return; convBgInput.value?.click(); }
async function onConvBgFile(e: Event) {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0]; input.value = '';
  if (!file || !target.value || convPaletteBusy.value) return;
  convPaletteBusy.value = true;
  try {
    const { dataUrl, palette } = await paletteFromUploadedBackground(file);
    await patchConv({ kind: 'custom', background: 'custom', customBg: dataUrl, custom: dataUrl, palette, dim: convAppearance.value.dim ?? 0.68 }, '已更新对话背景，并从图片自动取色到当前会话对话框');
  } catch (err) { toast.notify((err instanceof Error ? err.message : String(err)) || '图片处理失败', { kind: 'error' }); }
  finally { convPaletteBusy.value = false; }
}
function setConvDim(e: Event) { patchConv({ dim: Number((e.target as HTMLInputElement).value) }); }
function clearConv() { patchConv({ kind: 'none', background: 'none', custom: '', customBg: '', palette: null, dim: 0.68 }); }
function resetAppearance() {
  if (scope.value === 'global') { settings.resetGlobalAppearance(); toast.notify('已重置全局外观'); }
  else { clearConv(); toast.notify('已清除会话背景'); }
}
function conversationSubtitle(s: any) { const a: any = s.appearance || {}; const k = a.kind || a.background || 'none'; return k === 'none' ? '无背景' : `${bgLabel(k)} · 压暗 ${Math.round((a.dim ?? 0.68) * 100)}%`; }
</script>

<template>
  <div class="view appearance-view v-appearance-view">
    <header class="view-header">
      <div class="view-heading">
        <h1 class="view-title">外观</h1>
        <span class="view-count">{{ headerSummary }}</span>
        <span class="view-sub">字体排印 · 全局配色与界面背景 · 单会话背景与自动配色</span>
      </div>
      <div class="view-actions">
        <button v-if="section === 'appearance'" class="btn btn-secondary" type="button" :disabled="scope === 'conversation' && !hasConvOverride" @click="resetAppearance">重置{{ scope === 'global' ? '全局外观' : '会话背景' }}</button>
      </div>
    </header>
    <div class="page-body appearance-layout v-appearance-layout">
      <aside class="appearance-sidebar v-appearance-sidebar">
        <button class="appearance-scope-item" :class="{ active: section === 'typography' }" type="button" data-appearance-section="typography" @click="openTypography"><strong>字体</strong><span>正文字号 {{ settings.prefs.msgSize }}px · 行高 {{ Number(settings.prefs.msgLeading).toFixed(2) }}</span></button>
        <button class="appearance-scope-item" :class="{ active: section === 'appearance' && scope === 'global' }" type="button" data-appearance-section="global" @click="openGlobalAppearance"><strong>全局外观</strong><span>色盘 · 软件界面背景 · 面板通透度</span></button>
        <div class="section-label">单对话背景</div>
        <div class="appearance-scope-list v-appearance-scope-list">
          <div v-if="!session.sessions.length" class="empty-inline">暂无会话，导入角色并开始对话后可设置单会话背景。</div>
          <button v-for="s in session.sessions" :key="s.id" class="appearance-scope-item" :class="{ active: section === 'appearance' && scope === 'conversation' && target?.id === s.id }" type="button" @click="openConversation(s)"><strong>{{ s.title }}</strong><span>{{ conversationSubtitle(s) }}</span></button>
        </div>
      </aside>
      <section v-if="section === 'typography'" class="main-pane appearance-main v-appearance-main">
        <div class="appearance-content v-typography-panel">
          <div class="appearance-section-title">对话阅读排印</div>
          <div class="setting-row"><label for="setting-msg-size">正文字号</label><input id="setting-msg-size" type="range" min="14" max="20" step="1" :value="settings.prefs.msgSize" @input="settings.updatePref('msgSize', Number(($event.target as HTMLInputElement).value))" /><output class="mono">{{ settings.prefs.msgSize }}px</output></div>
          <div class="setting-row"><label for="setting-msg-leading">行高</label><input id="setting-msg-leading" type="range" min="1.5" max="2.1" step="0.05" :value="settings.prefs.msgLeading" @input="settings.updatePref('msgLeading', Number(($event.target as HTMLInputElement).value))" /><output class="mono">{{ Number(settings.prefs.msgLeading).toFixed(2) }}</output></div>
          <div class="type-preview">
            <div class="field-label">阅读预览 · Noto Serif SC</div>
            <div class="message-text">雨从傍晚下到深夜。档案馆只亮着柜台的一盏铜灯，沈知微把一封泛黄的信推到你面前，指尖在邮戳上停了停。<br /><br />“雨停之前，你最好别打开那封信。”</div>
          </div>
          <div class="settings-hint">界面使用 IBM Plex Sans / Noto Sans SC；消息正文使用 Noto Serif SC；数字与 tokens 使用 IBM Plex Mono。字号与行高只作用于对话正文，修改后即时生效并自动保存。</div>
          <div class="settings-actions"><button class="btn btn-secondary btn-sm" type="button" @click="resetTypography">恢复默认（17px / 1.75）</button></div>
        </div>
      </section>
      <section v-else-if="scope === 'global'" class="main-pane appearance-main v-appearance-main">
        <div class="appearance-content">
          <div class="appearance-section-title">全局配色</div>
          <div class="theme-grid v-theme-grid">
            <button v-for="t in themeCards" :key="t.id" class="theme-card" :class="{ active: settings.prefs.theme === t.id }" type="button" @click="setTheme(t.id)">
              <span class="theme-swatches"><i v-for="c in t.swatches" :key="c" :style="{ background: c }"></i></span>
              <strong>{{ t.name }}</strong><span>{{ t.note }}</span>
            </button>
          </div>
          <button class="palette-image-upload" type="button" :disabled="paletteBusy" @click="choosePaletteImage">
            <span><strong>{{ paletteBusy ? '正在取色…' : '从图片自动取色' }}</strong><small>提取图片主色与明暗，同步生成背景色、面板色、强调色和文字色，并设为软件界面背景（≤12MB）</small></span><span class="mono">上传图片</span>
          </button>
          <div v-if="settings.prefs.theme === 'custom'" class="custom-palette v-custom-palette">
            <div class="custom-palette-head"><span class="field-label">自定义色盘</span><button class="btn btn-secondary btn-sm" type="button" @click="resetCustom">恢复默认色盘</button></div>
            <div class="custom-palette-grid">
              <label v-for="[key, label] in customFields" :key="key" class="color-field"><span>{{ label }}</span><span class="color-control"><input type="color" :value="settings.prefs.customTheme[key]" :aria-label="label" @input="updateColor(key, $event)" /><code>{{ String(settings.prefs.customTheme[key] || '').toUpperCase() }}</code></span></label>
            </div>
          </div>

          <div class="appearance-section-title spaced">软件界面背景</div>
          <div class="bg-options bg-options-four v-bg-options">
            <button class="bg-option" :class="{ active: uiBg.kind === 'none' }" type="button" @click="setUiBgKind('none')"><span class="bg-thumb bg-none">□</span><span class="bg-option-name">无背景</span></button>
            <button class="bg-option" :class="{ active: uiBg.kind === 'harbor' }" type="button" @click="setUiBgKind('harbor')"><span class="bg-thumb bg-harbor"></span><span class="bg-option-name">港雾</span></button>
            <button class="bg-option" :class="{ active: uiBg.kind === 'letter' }" type="button" @click="setUiBgKind('letter')"><span class="bg-thumb bg-letter"></span><span class="bg-option-name">信笺</span></button>
            <button class="bg-option" :class="{ active: uiBg.kind === 'custom' }" type="button" title="上传图片并自动同步全局配色" :disabled="uiBgBusy" @click="chooseUiBg"><span class="bg-thumb bg-custom" :style="uiBg.custom ? { backgroundImage: `url(${uiBg.custom})` } : {}">{{ uiBg.custom ? '' : '＋' }}</span><span class="bg-option-name">{{ uiBgBusy ? '取色同步中…' : uiBg.custom ? '更换图片并配色' : '上传图片并配色' }}</span></button>
          </div>
          <div class="v-appearance-bg-controls" data-appearance="bg-controls">
            <div class="appearance-subtitle">背景与面板层次 · 更换背景图片会自动重新取色并同步全局配色；下方滑块可继续微调层次（默认 压暗 58% / 面板不透明度 80% / 背景模糊 0px / 面板毛玻璃 0px）</div>
            <div class="setting-row"><label for="ui-bg-dim">压暗 <small class="mono">{{ Math.round(Number(uiBg.dim) * 100) }}%</small></label><input id="ui-bg-dim" type="range" min="0" max="0.85" step="0.02" :value="uiBg.dim" :disabled="uiBg.kind === 'none'" @input="setUiBgNumber('dim', $event)" /><output class="mono">{{ Math.round(Number(uiBg.dim) * 100) }}%</output></div>
            <div class="setting-row"><label for="ui-bg-opacity">面板不透明度 <small class="mono">{{ Math.round(Number(uiBg.opacity) * 100) }}%</small></label><input id="ui-bg-opacity" type="range" min="0.55" max="1" step="0.01" :value="uiBg.opacity" :disabled="uiBg.kind === 'none'" @input="setUiBgNumber('opacity', $event)" /><output class="mono">{{ Math.round(Number(uiBg.opacity) * 100) }}%</output></div>
            <div class="setting-row"><label for="ui-bg-blur">背景模糊 <small class="mono">{{ Math.round(Number(uiBg.blur)) }}px</small></label><input id="ui-bg-blur" type="range" min="0" max="24" step="1" :value="uiBg.blur" :disabled="uiBg.kind === 'none'" @input="setUiBgNumber('blur', $event)" /><output class="mono">{{ Math.round(Number(uiBg.blur)) }}px</output></div>
            <div class="setting-row"><label for="ui-bg-glass">面板毛玻璃 <small class="mono">{{ Math.round(Number(uiBg.glass)) }}px</small></label><input id="ui-bg-glass" type="range" min="0" max="24" step="1" :value="uiBg.glass" :disabled="uiBg.kind === 'none'" @input="setUiBgNumber('glass', $event)" /><output class="mono">{{ Math.round(Number(uiBg.glass)) }}px</output></div>
          </div>
          <div class="appearance-inline-row">
            <span class="field-label">消息显示与回复</span>
            <label class="setting-switch-row compact"><span class="setting-switch-copy"><strong>JSON 渲染</strong><small>只影响显示</small></span><input class="switch-input" type="checkbox" role="switch" :checked="!!settings.prefs.jsonRender" aria-label="JSON 渲染" @change="toggleRender('jsonRender', ($event.target as HTMLInputElement).checked)" /><span class="switch-state mono">{{ settings.prefs.jsonRender ? '开' : '关' }}</span></label>
            <label class="setting-switch-row compact"><span class="setting-switch-copy"><strong>HTML 渲染</strong><small>只影响显示 · 已净化不安全标签</small></span><input class="switch-input" type="checkbox" role="switch" :checked="!!settings.prefs.htmlRender" aria-label="HTML 渲染" @change="toggleRender('htmlRender', ($event.target as HTMLInputElement).checked)" /><span class="switch-state mono">{{ settings.prefs.htmlRender ? '开' : '关' }}</span></label>
            <label class="setting-switch-row compact" data-testid="reply-options-setting"><span class="setting-switch-copy"><strong>回复选项</strong><small>助手回复后自动给 4 个快捷回复 · 仅填入输入框</small></span><input class="switch-input" type="checkbox" role="switch" :checked="!!settings.prefs.replyOptions" aria-label="回复选项" @change="toggleRender('replyOptions', ($event.target as HTMLInputElement).checked)" /><span class="switch-state mono">{{ settings.prefs.replyOptions ? '开' : '关' }}</span></label>
          </div>
          <div class="read-note">色盘即时生效并自动写入本机 SQLite；图片背景会压缩为 JPEG 保存在设置中。HTML 渲染先净化脚本、事件属性与危险 URL，默认关闭。回复选项开启后会在助手回复完成时额外调用一次当前对话模型，仅生成短回复建议，默认关闭。</div>
        </div>
      </section>
      <section v-else class="main-pane appearance-main v-appearance-main">
        <div v-if="target" class="appearance-content">
          <div class="appearance-target">
            <div><h2 class="pane-title">{{ target.title }}</h2><span class="foot-note">{{ catalog.characters.find((c) => c.id === target.charId)?.name || '' }} · 对话背景（仅当前会话）</span></div>
            <button class="btn btn-secondary btn-sm" type="button" :disabled="!hasConvOverride" @click="clearConv">清除背景</button>
          </div>
          <div class="appearance-section-title">对话背景</div>
          <div class="bg-options bg-options-four v-bg-options">
            <button class="bg-option" :class="{ active: convKind === 'none' }" type="button" @click="setConvKind('none')"><span class="bg-thumb bg-none">□</span><span class="bg-option-name">无背景</span></button>
            <button class="bg-option" :class="{ active: convKind === 'harbor' }" type="button" @click="setConvKind('harbor')"><span class="bg-thumb bg-harbor"></span><span class="bg-option-name">港雾</span></button>
            <button class="bg-option" :class="{ active: convKind === 'letter' }" type="button" @click="setConvKind('letter')"><span class="bg-thumb bg-letter"></span><span class="bg-option-name">信笺</span></button>
            <button class="bg-option" :class="{ active: convKind === 'custom' }" type="button" title="上传图片并自动取色" :disabled="convPaletteBusy" @click="chooseConvBg"><span class="bg-thumb bg-custom" :style="convAppearance.customBg || convAppearance.custom ? { backgroundImage: `url(${convAppearance.customBg || convAppearance.custom})` } : {}">{{ convAppearance.customBg || convAppearance.custom ? '' : '＋' }}</span><span class="bg-option-name">{{ convPaletteBusy ? '取色中…' : convAppearance.customBg || convAppearance.custom ? '更换图片' : '上传图片' }}</span></button>
          </div>
          <div class="setting-row"><label for="chat-bg-dim">压暗</label><input id="chat-bg-dim" type="range" min="0" max="0.9" step="0.02" :value="convAppearance.dim ?? 0.68" :disabled="convKind === 'none'" @input="setConvDim" /><output class="mono">{{ Math.round((convAppearance.dim ?? 0.68) * 100) }}%</output></div>
          <div v-if="convKind !== 'none'" class="v-session-palette" data-session-palette>
            <span class="v-session-palette-swatches" v-if="convPalette"><i v-for="c in paletteSwatches(convPalette)" :key="c" :style="{ background: c }"></i></span>
            <strong>当前会话对话框配色</strong><span>{{ convPaletteBusy ? '正在从背景图片自动取色…' : convPaletteDesc }}</span>
            <code v-if="convPalette">{{ convPalette.accent }} · {{ convPalette.canvas }} · {{ convPalette.panel }} · {{ convPalette.text }}</code>
            <button v-if="convKind === 'custom'" class="btn btn-secondary btn-sm" type="button" :disabled="convPaletteBusy" @click="chooseConvBg">{{ convPalette ? '更换图片并重新取色' : '重新取色' }}</button>
          </div>
          <div class="read-note">单会话背景只保存在该会话的 appearance 字段中，即时写入 SQLite；不影响全局界面背景与其他会话。选择上传图片后会自动取色，生成该会话专属的对话框、输入区与强调色配色，并持久化在会话外观中。</div>
        </div>
        <div v-else class="empty-block tall"><strong>暂无会话</strong><p>导入角色卡和预设并开始对话后，可在这里设置单会话背景。</p></div>
      </section>
    </div>
    <input ref="paletteInput" type="file" accept="image/png,image/jpeg,image/webp,image/gif" hidden @change="onPaletteFile" />
    <input ref="uiBgInput" type="file" accept="image/png,image/jpeg,image/webp,image/gif" hidden @change="onUiBgFile" />
    <input ref="convBgInput" type="file" accept="image/png,image/jpeg,image/webp,image/gif" hidden @change="onConvBgFile" />
  </div>
</template>
