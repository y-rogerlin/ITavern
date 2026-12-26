<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import MessageContent from '../../../../../src/components/chat/MessageContent.vue';
import StageCastView from './StageCastView.vue';
import StageBackstage from './StageBackstage.vue';
import { useWorldStageStore } from '../../stores/worldStage';
import { useStageCastStore } from '../../stores/cast';
import { useCatalogStore } from '../../../../../src/stores/catalog';
import { useSettingsStore } from '../../../../../src/stores/settings';
import { useToastStore } from '../../../../../src/stores/toast';
import { useAppStore } from '../../../../../src/stores/app';
import { plainPreview, plainStoryText } from '../../utils/plainText';
import { displayStoryTitle } from '../../../../../src/utils/storyTitle';

const show = useWorldStageStore();
const cast = useStageCastStore();
const catalog = useCatalogStore();
const settings = useSettingsStore();
const toast = useToastStore();
const app = useAppStore();

const input = ref('');
const composer = ref<HTMLTextAreaElement | null>(null);
const busy = ref(false);
const creating = ref(false);
const wizardOpen = ref(false);
const confirmDelete = ref(false);
const replayPlaying = ref(false);
const panel = ref<'show' | 'cast'>('show');
const backstageOpen = ref(false);
const immersive = ref(false);
const backgroundOpen = ref(false);
const backgroundBusy = ref(false);
const backgroundError = ref('');
const backgroundInput = ref<HTMLInputElement | null>(null);
const nativeFullscreenRequested = ref(false);
const worldQuery = ref('');
const nowSec = ref(Date.now() / 1000);
const pacingPending = ref<'' | 'start' | 'stop' | 'tick'>('');
let replayTimer: any = null;
let pacingClock: ReturnType<typeof setInterval> | null = null;

const form = reactive({
  title: '', primaryCardId: '', actorIds: [] as string[],
  playerName: '', playerDescription: '',
  sceneTitle: '', location: '', timeLabel: '', sceneDescription: '',
});

const active = computed(() => show.detail);
const replaying = computed(() => show.replay.active);
const status = computed(() => show.runtime.status || active.value?.status || 'waiting_player');
const pacing = computed<any>(() => show.runtime?.pacing || {});
const worldTick = computed(() => Number(show.runtime?.worldTick ?? show.runtime?.tick ?? active.value?.worldTick ?? 0));
const STATUS_LABELS: Record<string, string> = { waiting_player: '等待你的行动', running: '多模型推进中', paused: '已暂停', exhausted: '已达篇幅上限', error: '推进受阻', ended: '已完结' };
const statusLabel = computed(() => {
  if (status.value === 'running') return pacing.value.auto && pacing.value.phase === 'waiting' ? '自动推进中' : '多模型推进中';
  return STATUS_LABELS[status.value] || status.value;
});
const pacingText = computed(() => {
  const p = pacing.value;
  if (status.value === 'running') {
    if (!p.auto) return '正在推进一刻…';
    if (p.phase === 'running') return `正在推进第 ${worldTick.value} 刻`;
    if (p.phase === 'waiting' && p.nextTickAt != null) return `下次自动推进 ${Math.max(0, Math.ceil(Number(p.nextTickAt) - nowSec.value))}s`;
    return '自动推进准备中';
  }
  if (status.value === 'paused' && !p.auto) return '自动推进已停止 · 可手动推进一刻';
  return `每刻 ${p.tickMinutes ?? 10} 分钟 · 间隔 ${p.tickIntervalSeconds ?? 30} 秒`;
});
const statusClass = computed(() => status.value === 'running' ? 'is-running' : status.value === 'waiting_player' ? 'is-waiting' : status.value === 'paused' ? 'is-paused' : status.value === 'error' ? 'is-error' : status.value === 'exhausted' ? 'is-exhausted' : 'is-ended');
const config = computed<any>(() => active.value?.config || {});
const storyBackground = computed<any>(() => active.value?.background || null);
const storyBackgroundStyle = computed<Record<string, string>>(() => {
  const style: Record<string, string> = {};
  const url = storyBackground.value?.url;
  if (typeof url === 'string' && url) style['--story-bg'] = `url("${url}")`;
  return style;
});
const scene = computed(() => {
  const base = config.value.scene || {};
  const open = show.visibleEvents.find((e: any) => e.type === 'scene.open');
  const p = open?.payload || {};
  return { title: p.title || base.title || '', location: p.locationName || base.location || '', timeLabel: p.timeLabel || base.timeLabel || '', description: p.description || base.description || '' };
});
const openingText = computed(() => {
  const fromOpen = [...show.events].reverse().find((e: any) => e.type === 'scene.open')?.payload?.openingText;
  // Sanitize defensively too: sessions saved before v1.2 may still carry raw card HTML in their genesis event.
  return plainStoryText(fromOpen || config.value.worldTree?.openingText || '', 6000);
});
const worldTree = computed<any>(() => config.value.worldTree || {});
const narrativeEvents = computed(() => show.visibleEvents.filter((e: any) => e.type === 'narrative.committed'));
const latestNarrative = computed<any>(() => narrativeEvents.value.length ? narrativeEvents.value[narrativeEvents.value.length - 1] : null);
const draftText = computed(() => show.liveDraft?.text || '');
const isStreaming = computed(() => !!show.liveDraft);
const isOpening = computed(() => !show.liveDraft && !latestNarrative.value);
const cardText = computed(() => {
  if (show.liveDraft) return draftText.value;
  if (latestNarrative.value) return latestNarrative.value.payload?.text || '';
  return openingText.value || scene.value.description || '故事正等待新的进展。';
});
const headerCast = computed<any[]>(() => {
  const live = (show.worldCharacters as any[]) || [];
  if (live.length) return live.map((c) => ({ id: c.id, name: c.name, expression: c.expression || '平静' }));
  return (config.value.cast || []).map((c: any) => ({ id: c.id, name: c.name, expression: '平静' }));
});
const beatActors = computed<string[]>(() => {
  const p = latestNarrative.value?.payload || {};
  const castIds = new Set((config.value.cast || []).map((c: any) => c.id));
  const fromBeats = Array.isArray(p.beats) ? p.beats.filter((x: any) => typeof x === 'string' && x.startsWith('character.') && x.includes(':')).map((x: string) => x.slice(x.indexOf(':') + 1)).filter((id: string) => castIds.has(id)) : [];
  if (fromBeats.length) return [...new Set(fromBeats)] as string[];
  return p.actorId && castIds.has(p.actorId) ? [p.actorId] : [];
});
const speakingIds = computed<string[]>(() => show.liveDraft?.actorId ? [show.liveDraft.actorId] : beatActors.value);
const cardKicker = computed(() => {
  if (show.liveDraft) return '旁白正在续写';
  if (latestNarrative.value) {
    const actors = headerCast.value.filter((a) => beatActors.value.includes(a.id));
    if (actors.length > 1) return `${actors.slice(0, 2).map((a) => a.name).join('、')}${actors.length > 2 ? ` 等 ${actors.length} 人` : ''} · 同时决策`;
    if (actors.length === 1) return `${actors[0].name} · ${actors[0].expression}`;
    return latestNarrative.value.payload?.actorName ? `${latestNarrative.value.payload.actorName} · 此刻` : '此刻';
  }
  if (openingText.value) return `主卡 · ${worldTree.value.name || '开场'}`;
  return '开场';
});
const cardOrdinal = computed(() => latestNarrative.value ? `第 ${narrativeEvents.value.length || 1} 拍 · 最新进展` : '开场');
const activeCount = computed(() => headerCast.value.length);
const canInput = computed(() => !!active.value && !replaying.value && !busy.value && !['exhausted', 'ended'].includes(status.value));
const canInterject = computed(() => canInput.value && (status.value === 'running' || !!show.liveDraft));
const pacingUnavailable = computed(() => ['exhausted', 'ended', 'error'].includes(status.value));
const canManualTick = computed(() => status.value !== 'running' && !pacingUnavailable.value);
const stageEnabled = computed(() => settings.stage.enabled);
const readyForStage = computed(() => settings.stageReady);
const primaryPreview = computed(() => catalog.characters.find((c) => c.id === form.primaryCardId) || null);
const primaryOpeningPreview = computed(() => {
  const card = primaryPreview.value;
  if (!card) return '';
  const raw = String(card.firstMes || '')
    .replace(/\{\{\s*user\s*\}\}|<user>/gi, form.playerName.trim() || '你')
    .replace(/\{\{\s*char\s*\}\}|<bot>/gi, card.name || '主角');
  return plainStoryText(raw, 420);
});
const worldCards = computed(() => {
  const query = worldQuery.value.trim().toLowerCase();
  if (!query) return catalog.characters;
  return catalog.characters.filter((c) => `${c.name} ${c.author} ${c.description} ${c.previewText} ${(c.tags || []).join(' ')}`.toLowerCase().includes(query));
});
const visibleWorldCards = computed(() => worldCards.value.slice(0, worldQuery.value.trim() ? 18 : 8));
const cardBlurb = (card: any) => plainPreview(card.description || card.previewText || card.personality || '', 62) || '未填写简介';
function actorKind(kind: string) { return kind === 'card' ? '角色卡直接启用' : kind === 'worldbook' ? '世界书人物' : '手动'; }
const selectedCount = computed(() => form.actorIds.length);
const disabledCreate = computed(() => creating.value || !stageEnabled.value || !form.primaryCardId || !form.actorIds.length);
const createHint = computed(() => stageEnabled.value ? '请先选择主卡并至少保留一位参与角色。' : '剧情推进已关闭，请先取消并到「推进设置」开启，再新建剧情。');
const defaultActorConfig = computed(() => settings.chatConfigs.find((c) => c.id === settings.stage.roleRoutes.character.configId && c.valid) || null);

function bindingLabel(actor: any) {
  if (actor.configId) { const c = settings.chatConfigs.find((x) => x.id === actor.configId); if (c) return `${c.name} · ${c.modelName || '模型'}`; }
  return `默认 · ${defaultActorConfig.value?.name || '未绑定模型'}`;
}
function openSettings() { app.settingsTab = 'stage'; app.settingsOpen = true; }
function openBackground() { backgroundError.value = ''; backgroundOpen.value = true; }
function closeBackground() { if (!backgroundBusy.value) backgroundOpen.value = false; }
function pickBackground() { backgroundError.value = ''; backgroundInput.value?.click(); }
async function onBackgroundPicked(e: Event) {
  const inputEl = e.target as HTMLInputElement;
  const file = inputEl.files?.[0] || null;
  inputEl.value = '';
  if (!file) return;
  backgroundError.value = '';
  if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(file.type)) { backgroundError.value = '仅支持 PNG、JPEG、WebP 或 GIF 图片'; return; }
  if (file.size > 8 * 1024 * 1024) { backgroundError.value = '背景图片不能超过 8 MB，请压缩后再上传'; return; }
  backgroundBusy.value = true;
  try {
    const dataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('读取本地图片失败'));
      reader.readAsDataURL(file);
    });
    await show.setBackground(dataUrl, file.name);
    toast.notify('剧情背景已更新，仅作用于当前剧情');
  } catch (err) {
    backgroundError.value = err instanceof Error ? err.message : String(err);
  } finally {
    backgroundBusy.value = false;
  }
}
async function clearBackground() {
  if (backgroundBusy.value) return;
  backgroundBusy.value = true; backgroundError.value = '';
  try {
    await show.deleteBackground();
    toast.notify('已恢复默认剧情背景');
  } catch (err) {
    backgroundError.value = err instanceof Error ? err.message : String(err);
  } finally {
    backgroundBusy.value = false;
  }
}
function goCast() { wizardOpen.value = false; backstageOpen.value = false; panel.value = 'cast'; cast.load().catch(() => {}); }
function openWizard() {
  backstageOpen.value = false;
  panel.value = 'show';
  const first = catalog.selectedCharacterId && catalog.characters.some((c) => c.id === catalog.selectedCharacterId) ? catalog.selectedCharacterId : catalog.characters[0]?.id || '';
  Object.assign(form, { title: '', primaryCardId: first, actorIds: cast.active.map((a) => a.id), playerName: '', playerDescription: '', sceneTitle: '', location: '', timeLabel: '', sceneDescription: '' });
  worldQuery.value = '';
  wizardOpen.value = true;
  cast.load().catch(() => {});
}
function toggleActor(id: string) {
  const i = form.actorIds.indexOf(id);
  if (i >= 0) form.actorIds.splice(i, 1); else form.actorIds.push(id);
}
async function createShow() {
  if (!stageEnabled.value) { toast.notify('剧情推进已关闭，请先在「推进设置」开启', { kind: 'error' }); return; }
  if (!form.primaryCardId) { toast.notify('请先选择一张主卡', { kind: 'error' }); return; }
  if (!form.actorIds.length) { toast.notify('至少保留一位参与角色，可先到左侧「角色」中启用', { kind: 'error' }); return; }
  creating.value = true;
  try {
    const created = await show.createSession({
      engine: 'world', title: form.title.trim(), primaryCardId: form.primaryCardId, actorIds: [...form.actorIds],
      player: { name: form.playerName.trim(), description: form.playerDescription.trim() },
      scene: { title: form.sceneTitle.trim(), location: form.location.trim(), timeLabel: form.timeLabel.trim(), description: form.sceneDescription.trim() },
    });
    wizardOpen.value = false; confirmDelete.value = false;
    toast.notify(`剧情已创建：${created.title}`, { kind: 'ok' });
  } catch (err) { toast.notify('创建失败：' + (err instanceof Error ? err.message : String(err)), { kind: 'error' }); }
  finally { creating.value = false; }
}
async function choose(id: string) { panel.value = 'show'; confirmDelete.value = false; backgroundOpen.value = false; backgroundError.value = ''; try { await show.selectSession(id); } catch (err) { toast.notify('载入剧情失败：' + (err instanceof Error ? err.message : String(err)), { kind: 'error' }); } }
async function send(interject = false) {
  const text = input.value.trim();
  if (!text || !canInput.value) return;
  if (interject && !canInterject.value) return;
  busy.value = true;
  try { await show.act(text, interject); input.value = ''; composer.value?.focus(); }
  catch (err) { toast.notify('发送失败：' + (err instanceof Error ? err.message : String(err)), { kind: 'error' }); }
  finally { busy.value = false; }
}
function onComposerKey(e: KeyboardEvent) {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(false); }
}
async function runPacing(action: 'start' | 'stop' | 'tick') {
  if (pacingPending.value) return;
  pacingPending.value = action;
  try {
    if (action === 'start') await show.autoStart();
    else if (action === 'stop') await show.autoStop();
    else await show.manualTick();
  } catch (err) {
    const label = action === 'start' ? '自动推进' : action === 'stop' ? '停止推进' : '手动推进一刻';
    toast.notify(`${label}失败：` + (err instanceof Error ? err.message : String(err)), { kind: 'error' });
  } finally {
    pacingPending.value = '';
  }
}
async function removeActive() {
  if (!active.value) return;
  try { await show.deleteSession(active.value.id); confirmDelete.value = false; toast.notify('剧情记录已删除，角色与世界书不受影响'); }
  catch (err) { toast.notify('删除失败：' + (err instanceof Error ? err.message : String(err)), { kind: 'error' }); }
}
function stopReplayPlay() { replayPlaying.value = false; if (replayTimer) { clearInterval(replayTimer); replayTimer = null; } }
function startReplay() { stopReplayPlay(); show.startReplay(0); }
function togglePlay() {
  if (!show.replay.active) show.startReplay(0);
  if (replayPlaying.value) { stopReplayPlay(); return; }
  if (show.replay.cursor >= show.replay.maxSeq) show.seekReplay(0);
  replayPlaying.value = true;
  replayTimer = setInterval(() => {
    if (!show.replay.active || show.replay.cursor >= show.replay.maxSeq) { stopReplayPlay(); return; }
    show.seekReplay(Math.min(show.replay.maxSeq, show.replay.cursor + 1));
  }, 420);
}
function exitReplay() { stopReplayPlay(); show.stopReplay(); }

watch(() => show.replay.active, (on) => { if (!on) stopReplayPlay(); });
watch(() => show.activeId, () => { confirmDelete.value = false; input.value = ''; stopReplayPlay(); });
watch(() => status.value, (v) => { if (v === 'error' || v === 'exhausted') show.refreshCalls().catch(() => {}); });
function syncImmersiveClass() { document.documentElement.classList.toggle('v-plot-immersive', immersive.value); }
function toggleBackstage() { if (immersive.value) return; backstageOpen.value = !backstageOpen.value; }
async function enterImmersive() {
  backstageOpen.value = false;
  immersive.value = true;
  syncImmersiveClass();
  const root = document.documentElement;
  if (root.requestFullscreen && !document.fullscreenElement) {
    try { await root.requestFullscreen(); nativeFullscreenRequested.value = true; }
    catch { nativeFullscreenRequested.value = false; }
  }
}
async function exitImmersive() {
  immersive.value = false;
  nativeFullscreenRequested.value = false;
  syncImmersiveClass();
  if (document.fullscreenElement) { try { await document.exitFullscreen(); } catch { /* browser-owned fullscreen */ } }
}
async function toggleImmersive() { if (immersive.value || document.fullscreenElement) await exitImmersive(); else await enterImmersive(); }
function onFullscreenChange() {
  if (document.fullscreenElement) { nativeFullscreenRequested.value = true; backstageOpen.value = false; backgroundOpen.value = false; return; }
  if (nativeFullscreenRequested.value) { nativeFullscreenRequested.value = false; immersive.value = false; syncImmersiveClass(); }
}
function onGlobalKeydown(e: KeyboardEvent) {
  if (e.key !== 'Escape') return;
  if (backgroundOpen.value) { closeBackground(); return; }
  if (backstageOpen.value) { backstageOpen.value = false; return; }
  if (immersive.value && !document.fullscreenElement) exitImmersive();
}
watch(() => show.activeId, () => { backstageOpen.value = false; backgroundOpen.value = false; backgroundError.value = ''; });

onMounted(async () => {
  nowSec.value = Date.now() / 1000;
  pacingClock = setInterval(() => { nowSec.value = Date.now() / 1000; }, 250);
  document.addEventListener('fullscreenchange', onFullscreenChange);
  window.addEventListener('keydown', onGlobalKeydown);
  syncImmersiveClass();
  await Promise.allSettled([show.enterView(), cast.load()]);
});
onBeforeUnmount(() => {
  if (pacingClock) { clearInterval(pacingClock); pacingClock = null; }
  document.removeEventListener('fullscreenchange', onFullscreenChange);
  window.removeEventListener('keydown', onGlobalKeydown);
  stopReplayPlay();
  immersive.value = false;
  nativeFullscreenRequested.value = false;
  syncImmersiveClass();
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  show.leaveView(settings);
});
</script>

<template>
  <div class="v-card-stage" :class="{ 'is-replaying': replaying, 'is-immersive': immersive, 'has-custom-bg': storyBackground }" :style="storyBackgroundStyle" :data-immersive="immersive ? 'true' : 'false'">
    <aside class="v-card-aside">
      <div class="v-card-aside-head">
        <div class="v-card-aside-brand"><span>剧情</span><small>MULTI-MODEL · 单窗口推进</small></div>
        <button class="v-card-new" type="button" data-action="card-new" @click="openWizard"><span>＋</span> 新建剧情</button>
      </div>
      <div class="v-card-aside-label">剧情记录 <span>{{ show.sessions.length }}</span></div>
      <nav class="v-card-sessions" aria-label="剧情记录">
        <div v-if="!show.sessions.length" class="v-card-aside-empty">还没有剧情记录<br /><span>点击上方「新建剧情」开始</span></div>
        <button v-for="s in show.sessions" :key="s.id" class="v-card-session" :class="{ active: s.id === show.activeId }" type="button" :data-id="s.id" @click="choose(s.id)">
          <i :class="'is-' + s.status"></i>
          <span><strong>{{ displayStoryTitle(s.title) || '未命名剧情' }}</strong><small>刻度 {{ s.worldTick || 0 }} · {{ s.headSeq || 0 }} 条记录</small></span>
          <b v-if="s.id === show.activeId">●</b>
        </button>
      </nav>
      <div class="v-card-aside-foot">
        <button type="button" data-action="card-open-cast" :class="{ 'is-active': panel === 'cast' }" @click="goCast"><span>角色</span><small>{{ cast.active.length }} 位已启用</small></button>
        <button type="button" data-action="card-open-settings" @click="openSettings"><span>推进设置</span><small>模型 · 节奏 · 预算</small></button>
      </div>
    </aside>

    <section class="v-card-main">
      <nav class="v-card-mobile-nav" aria-label="剧情导航" data-testid="card-mobile-nav">
        <div class="v-card-mobile-actions">
          <button class="v-card-mobile-btn is-primary" type="button" data-action="card-mobile-new" @click="openWizard"><span aria-hidden="true">＋</span>新建剧情</button>
          <button class="v-card-mobile-btn" :class="{ 'is-active': panel === 'cast' }" type="button" data-action="card-mobile-cast" :aria-pressed="panel === 'cast'" :aria-label="panel === 'cast' ? '返回剧情' : '管理角色'" @click="panel === 'cast' ? (panel = 'show') : goCast()">{{ panel === 'cast' ? '剧情' : '角色' }}</button>
          <button class="v-card-mobile-btn" :class="{ 'is-active': app.settingsOpen }" type="button" data-action="card-mobile-settings" :aria-pressed="app.settingsOpen" @click="openSettings">设置</button>
        </div>
        <div class="v-card-mobile-sessions" role="group" aria-label="剧情记录">
          <button
            v-for="s in show.sessions" :key="'mobile-' + s.id" class="v-card-mobile-session" :class="{ active: s.id === show.activeId }"
            type="button" :data-mobile-session="s.id" :aria-current="s.id === show.activeId ? 'true' : undefined" @click="choose(s.id)"
          ><i :class="'is-' + s.status" aria-hidden="true"></i><span>{{ displayStoryTitle(s.title) || '未命名剧情' }}</span></button>
          <span v-if="!show.sessions.length" class="v-card-mobile-empty">暂无剧情记录</span>
        </div>
      </nav>
      <StageCastView v-if="panel === 'cast'" @back="panel = 'show'" />
      <div v-else-if="!active" class="v-card-landing">
        <div class="v-card-landing-mist" aria-hidden="true"></div>
        <div class="v-card-landing-copy">
          <div class="v-card-eyebrow">MULTI-MODEL · {{ replaying ? '历史回放' : '单窗口剧情推进' }}</div>
          <h1>单窗口多模型剧情推进</h1>
          <p>多个角色模型各自判断目标与行动，规则引擎统一裁定结果，旁白模型把新进展写进同一张故事卡。你只需要在一个窗口里阅读、行动或插话；每次推进都会自动记录，可暂停、回看与续写。</p>
          <div class="v-card-landing-points"><span>单张故事卡连续阅读</span><span>多模型自主推进</span><span>随时行动 · 插话 · 暂停</span><span>主卡提供设定来源</span><span>每个角色独立模型</span></div>
          <div v-if="!stageEnabled" class="v-card-setup" data-testid="card-stage-disabled"><strong>多模型剧情推进已关闭</strong><p>开启后才能新建剧情或继续推进。关闭期间运行中的剧情会暂停，已有剧情记录仍会保留；顶栏「剧情」工作区由插件中心控制。</p><div><button class="v-card-textbtn" type="button" data-action="card-open-settings-hint" @click="openSettings">打开推进设置</button></div></div>
          <div v-else-if="!readyForStage" class="v-card-setup"><strong>还差一步：为角色决策与旁白绑定模型</strong><p>先到「配置」工作区保存模型＋预设，再在「设置」里选择角色与旁白使用的对话配置。每位角色还可以在左侧「角色」中单独指定模型。</p><div><button class="v-card-textbtn" type="button" data-action="card-open-settings-hint" @click="openSettings">打开推进设置</button><button class="v-card-textbtn" type="button" @click="goCast">管理角色</button></div></div>
          <div v-else class="v-card-landing-quiet"><i></i><span>从左侧选择剧情记录，或新建一篇。所有模型输出都会汇入同一个故事窗口。</span></div>
        </div>
      </div>

      <template v-else>
        <header class="v-card-head v-card-topbar" data-testid="card-header">
          <div class="v-card-topbar-main">
            <span class="v-card-status" :class="statusClass" data-testid="card-status"><i></i>{{ replaying ? '历史回放' : statusLabel }}</span>
            <span class="v-card-topbar-count">{{ activeCount }} 名参与角色</span>
          </div>
          <div class="v-card-topbar-actions">
            <button v-if="!immersive" class="v-card-topbar-btn" :class="{ 'is-active': storyBackground }" type="button" data-action="card-open-background" :aria-expanded="backgroundOpen" @click="openBackground">背景</button>
            <button v-if="!immersive" class="v-card-topbar-btn" :class="{ 'is-active': backstageOpen }" type="button" data-action="card-open-backstage" :aria-expanded="backstageOpen" @click="toggleBackstage">后台</button>
            <button class="v-card-topbar-btn" :class="{ 'is-active': immersive }" type="button" data-action="card-toggle-fullscreen" :aria-pressed="immersive" @click="toggleImmersive">{{ immersive ? '退出全屏' : '全屏' }}</button>
          </div>
        </header>

        <main class="v-card-deck" data-testid="story-deck">
          <div v-if="replaying" class="v-card-replay-note"><i></i>回放仅重放已经记录的 {{ show.replay.maxSeq }} 条内容，不调用模型，不改变任何角色或世界状态。</div>
          <article class="v-story-card" :class="{ 'is-streaming': isStreaming, 'is-opening': isOpening, 'is-breathing': status === 'running' && !isStreaming }" data-testid="story-card" aria-live="polite">
            <div class="v-story-ornament" aria-hidden="true"><span></span><b>◆</b><span></span></div>
            <div class="v-story-kicker"><span>{{ cardKicker }}</span><i></i><span>{{ cardOrdinal }}</span></div>
            <div class="v-story-body">
              <p v-if="isStreaming" class="v-story-stream">{{ cardText }}<b v-if="draftText" class="v-story-caret" aria-hidden="true"></b><span v-if="!draftText" class="v-story-thinking"><i></i><i></i><i></i></span></p>
              <MessageContent v-else :text="cardText" />
            </div>
            <footer class="v-story-foot"><span>{{ isOpening ? '开场' : '已记录' }}</span><span v-if="isStreaming">尚未提交，当前为实时草稿</span><span v-else-if="latestNarrative?.payload?.fallback">旁白模型暂歇 · 按已裁定事实生成</span><span v-else-if="isOpening && openingText">由主卡展开</span><span v-else-if="latestNarrative">记录 #{{ latestNarrative.seq }}</span><span v-else>单张故事卡</span></footer>
          </article>
          <div v-if="status === 'running' && !isStreaming" class="v-card-thinkingline"><i></i><i></i><i></i><span>{{ show.liveDraft ? '旁白正在续写这一拍' : '多个角色模型正在推演下一步' }}</span></div>
          <div v-if="status === 'error' && show.runtime.error" class="v-card-notice is-error" role="alert"><strong>这一步尚未写入记录</strong><span>{{ show.runtime.error }}</span></div>
          <div v-else-if="status === 'exhausted' && show.runtime.error" class="v-card-notice is-warn" role="status"><strong>本篇已抵达篇幅上限</strong><span>{{ show.runtime.error }}</span></div>
          <div v-else-if="status === 'paused'" class="v-card-notice is-soft" role="status"><strong>推进已暂停</strong><span>已写下的内容全部保留。点击底部「自动推进」或「手动推进一刻」，或者在输入栏写下你的行动。</span></div>
        </main>

        <footer class="v-card-composer" :class="{ 'is-disabled': !canInput }">
          <div class="v-card-composer-inner">
            <textarea ref="composer" id="card-story-input" v-model="input" rows="2" :disabled="!canInput" :placeholder="replaying ? '回放中不可输入，返回当前进度后可继续' : status === 'running' ? '角色模型正在推演。你也可以直接插话，打断当前这一步…' : '写下你的行动、对白或一个眼神，继续推进故事…'" aria-label="你的行动、对白或插话" @keydown="onComposerKey"></textarea>
            <div class="v-card-composer-actions">
              <button class="v-card-send" type="button" data-action="card-interject" :disabled="!canInterject || !input.trim() || busy" @click="send(true)">插话打断</button>
              <button class="v-card-send is-primary" type="button" data-action="card-act" :disabled="!canInput || !input.trim() || busy" @click="send(false)">写下行动 <span>Enter</span></button>
            </div>
          </div>
          <div class="v-card-composer-tools">
            <div class="v-card-run-controls" role="group" aria-label="剧情推进控制">
              <template v-if="replaying">
                <button class="v-card-ctl" type="button" data-action="card-replay-prev" :disabled="show.replay.cursor <= 0" @click="show.stepReplay(-1)">上一事件</button>
                <button class="v-card-ctl is-primary" type="button" data-action="card-replay-play" @click="togglePlay">{{ replayPlaying ? '暂停回放' : '播放回放' }}</button>
                <button class="v-card-ctl" type="button" data-action="card-replay-next" :disabled="show.replay.cursor >= show.replay.maxSeq" @click="show.stepReplay(1)">下一事件</button>
                <span class="v-card-progress">{{ show.replay.cursor }} / {{ show.replay.maxSeq }}</span>
                <button class="v-card-ctl" type="button" data-action="card-replay-exit" @click="exitReplay">返回当前进度</button>
              </template>
              <template v-else>
                <span class="v-card-pacing-status" :class="{ 'is-live': status === 'running' }" data-testid="card-pacing-status">{{ pacingText }}</span>
                <button v-if="status === 'running'" class="v-card-ctl is-stop" type="button" data-action="card-auto-stop" :disabled="!!pacingPending" :aria-busy="pacingPending === 'stop'" @click="runPacing('stop')">停止</button>
                <button v-if="status !== 'running'" class="v-card-ctl is-primary" type="button" data-action="card-auto-start" :disabled="pacingUnavailable || !!pacingPending" :aria-busy="pacingPending === 'start'" @click="runPacing('start')">自动推进</button>
                <button v-if="canManualTick" class="v-card-ctl" type="button" data-action="card-manual-tick" :disabled="!!pacingPending" :aria-busy="pacingPending === 'tick'" @click="runPacing('tick')">手动推进一刻</button>
                <button v-if="show.events.some((e: any) => e.type === 'narrative.committed')" class="v-card-ctl" type="button" data-action="card-replay" @click="startReplay">回放</button>
              </template>
            </div>
            <div class="v-card-composer-meta">
              <small class="v-card-composer-hint">Enter 行动 · Shift+Enter 换行{{ isStreaming ? ` · 草稿 ${draftText.length} 字` : '' }} · 已记录 {{ show.runtime.beatCount || 0 }} 拍</small>
              <button v-if="!replaying" class="v-card-delete-text" type="button" title="删除当前剧情记录" data-action="card-delete" @click="confirmDelete = true">删除本篇</button>
            </div>
          </div>
          <div v-if="confirmDelete" class="v-card-confirm" role="alert"><span>删除「{{ active.title }}」及其事件与快照？角色卡、世界书和经典对话不受影响，此操作不可撤销。</span><button type="button" @click="removeActive">确认删除</button><button type="button" @click="confirmDelete = false">取消</button></div>
        </footer>
      </template>
    </section>
    <StageBackstage v-if="active" :open="backstageOpen && !immersive" @close="backstageOpen = false" />

    <div v-if="backgroundOpen && active" class="v-card-modal" role="dialog" aria-modal="true" aria-label="自定义剧情背景" data-testid="story-background-dialog" @click.self="closeBackground">
      <div class="v-card-dialog v-bg-dialog">
        <header class="v-card-dialog-head">
          <div class="v-card-dialog-head-copy">
            <div class="v-card-eyebrow">STORY BACKGROUND · 自定义背景</div>
            <h2>自定义背景</h2>
            <p class="v-card-dialog-sub">仅作用于当前剧情，不会修改角色卡或全局外观。图片保存在本机数据库中，会随剧情归档与 Fork 保留。</p>
          </div>
          <button class="v-card-dialog-close" type="button" data-action="card-background-close" aria-label="关闭背景设置" :disabled="backgroundBusy" @click="closeBackground"><span aria-hidden="true">×</span></button>
        </header>
        <div class="v-bg-dialog-body">
          <div class="v-bg-preview" :class="{ 'has-image': storyBackground }" :style="storyBackgroundStyle" data-testid="story-background-preview">
            <img v-if="storyBackground" :src="storyBackground.url" :alt="storyBackground.filename || '当前剧情背景'" />
            <div v-else class="v-bg-empty"><span aria-hidden="true">▧</span><strong>当前使用默认背景</strong><small>上传一张图片作为这篇剧情的阅读背景</small></div>
          </div>
          <div v-if="storyBackground" class="v-bg-current"><span>当前图片</span><strong data-testid="story-background-name">{{ storyBackground.filename }}</strong><small>{{ Math.max(1, Math.round((storyBackground.size || 0) / 1024)) }} KB · 已保存到当前剧情</small></div>
          <p class="v-bg-hint">支持 PNG、JPEG、WebP、GIF，单张不超过 8 MB。界面会自动叠加暗色遮罩，保证故事正文清晰可读。</p>
          <p v-if="backgroundError" class="v-bg-error" role="alert">{{ backgroundError }}</p>
          <input ref="backgroundInput" class="v-bg-file" type="file" accept="image/png,image/jpeg,image/webp,image/gif" data-testid="story-background-file" @change="onBackgroundPicked" />
        </div>
        <footer class="v-bg-footer">
          <button v-if="storyBackground" class="v-card-ctl is-danger" type="button" data-action="card-background-clear" :disabled="backgroundBusy" @click="clearBackground">{{ backgroundBusy ? '正在处理…' : '恢复默认' }}</button>
          <span class="v-card-dialog-hint">背景图片仅通过登录后的剧情接口读取</span>
          <button class="v-card-send is-primary" type="button" data-action="card-background-pick" :disabled="backgroundBusy" @click="pickBackground">{{ backgroundBusy ? '正在保存…' : storyBackground ? '更换图片' : '选择图片' }}</button>
        </footer>
      </div>
    </div>

    <div v-if="wizardOpen" class="v-card-modal" role="dialog" aria-modal="true" aria-label="新建剧情" @click.self="wizardOpen = false">
      <form class="v-card-dialog" @submit.prevent="createShow">
        <header class="v-card-dialog-head">
          <div class="v-card-dialog-head-copy">
            <div class="v-card-eyebrow">NEW STORY · MULTI-MODEL WRITER</div>
            <h2>新建剧情</h2>
            <p class="v-card-dialog-sub">选一张卡作为设定来源，确认参与角色与起始情景，所有模型会在同一个故事窗口里继续推进。</p>
          </div>
          <button class="v-card-dialog-close" type="button" data-action="card-wizard-close" aria-label="关闭" @click="wizardOpen = false"><span aria-hidden="true">×</span></button>
        </header>
        <div class="v-card-dialog-body">
          <div class="v-card-dialog-grid">
            <div class="v-card-dialog-col">
              <section class="v-card-fieldset v-card-world-pick">
                <div class="v-card-section-title"><span>主卡</span><small>负责开场、世界书与叙事基调</small></div>
                <p class="v-card-help">单选一张。主卡只负责设定来源；其他角色以扩展人设参与，不会带入自己的世界书覆盖主卡设定。</p>
                <div class="v-card-world-search"><span aria-hidden="true">⌕</span><input v-model="worldQuery" type="search" data-wizard="world-search" aria-label="搜索主卡" placeholder="搜索主卡名称、作者或设定…" /><button v-if="worldQuery" type="button" aria-label="清空主卡搜索" @click="worldQuery = ''">×</button></div>
                <div v-if="!catalog.characters.length" class="v-card-inline-empty">角色库里还没有角色卡，请先到「角色库」创建或到「导入」上传一张主卡。</div>
                <div v-else-if="!worldCards.length" class="v-card-inline-empty">没有匹配「{{ worldQuery }}」的主卡，换个关键词或清空搜索。</div>
                <div v-else class="v-card-world-list">
                  <label v-for="card in visibleWorldCards" :key="card.id" class="v-card-world-option" :class="{ selected: form.primaryCardId === card.id }" :data-card-id="card.id" :title="cardBlurb(card)">
                    <input v-model="form.primaryCardId" type="radio" name="primaryCardId" :value="card.id" />
                    <span class="v-story-seal">{{ card.glyph }}</span>
                    <span class="v-card-world-copy"><strong>{{ card.name }}<em v-if="card.stageActor">角色库已启用为角色</em></strong><small>{{ card.source?.format || card.source?.file || '角色卡' }}{{ card.bookIds?.length ? ` · ${card.bookIds.length} 本关联世界书` : '' }}</small><em class="v-card-world-blurb">{{ cardBlurb(card) }}</em></span>
                  </label>
                </div>
                <small v-if="worldCards.length" class="v-card-world-count">显示 {{ visibleWorldCards.length }} / {{ worldCards.length }} 张{{ worldQuery ? '匹配结果' : '（其余请搜索）' }}；这里是紧凑选择，不加载整卡长文。</small>
                <div v-if="primaryPreview" class="v-card-primary-preview"><b>主卡开场摘录</b><span>{{ primaryOpeningPreview || '主卡未提供开场白，将以当前情景描述作为开始。' }}</span></div>
              </section>
            </div>
            <div class="v-card-dialog-col">
              <section class="v-card-fieldset">
                <div class="v-card-section-title"><span>参与角色</span><small>已选 {{ selectedCount }} / {{ cast.active.length }} · 启用角色默认全部参与</small><button type="button" class="v-card-link" data-action="card-wizard-cast-link" @click="goCast">管理角色 →</button></div>
                <div v-if="!cast.active.length" class="v-card-inline-empty">还没有启用的角色。请先到左侧「角色」：检索角色卡关联世界书中的人物并启用，或手动添加一位。</div>
                <div v-else class="v-card-actor-grid">
                  <label v-for="actor in cast.active" :key="actor.id" class="v-card-actor-option" :class="{ selected: form.actorIds.includes(actor.id) }" :data-actor-id="actor.id">
                    <input type="checkbox" :checked="form.actorIds.includes(actor.id)" @change="toggleActor(actor.id)" />
                    <span><strong>{{ actor.name }}<i>{{ actorKind(actor.kind) }}</i></strong><small>{{ bindingLabel(actor) }}</small></span>
                  </label>
                </div>
              </section>
              <section class="v-card-fieldset">
                <div class="v-card-section-title"><span>起始设定</span><small>全部可选 · 留空即不写入</small></div>
                <div class="v-card-form-grid">
                  <label><span>篇章标题</span><input v-model="form.title" name="title" /></label>
                  <label><span>章节名</span><input v-model="form.sceneTitle" name="sceneTitle" /></label>
                  <label><span>地点</span><input v-model="form.location" name="location" /></label>
                  <label><span>时间</span><input v-model="form.timeLabel" name="timeLabel" /></label>
                  <label><span>你的名字</span><input v-model="form.playerName" name="playerName" /></label>
                  <label><span>你的简短设定</span><input v-model="form.playerDescription" name="playerDescription" /></label>
                </div>
                <label class="v-card-scene-desc-field"><span>当前情景描述</span><textarea v-model="form.sceneDescription" name="sceneDescription" rows="2"></textarea></label>
              </section>
            </div>
          </div>
        </div>
        <footer><span v-if="disabledCreate && !creating" class="v-card-dialog-hint">{{ createHint }}</span><span v-else class="v-card-dialog-hint">创建时会快照主卡、角色与各自的模型绑定。</span><button class="v-card-ctl" type="button" @click="wizardOpen = false">取消</button><button class="v-card-send is-primary" type="submit" data-action="card-create-submit" :disabled="disabledCreate">{{ creating ? '正在创建…' : '开始推进' }}</button></footer>
      </form>
    </div>
  </div>
</template>

<style scoped>
.v-card-stage{height:100%;min-height:0;display:grid;grid-template-columns:236px minmax(0,1fr);background:var(--surface-canvas);color:var(--text);overflow:hidden}
.v-card-aside{display:flex;flex-direction:column;min-height:0;padding:20px 12px 14px;border-right:1px solid rgba(255,255,255,.065);background:linear-gradient(180deg,rgba(35,29,26,.86),rgba(18,20,23,.92));position:relative;z-index:2}
.v-card-aside:after{content:"";position:absolute;top:0;right:-1px;width:1px;height:110px;background:linear-gradient(180deg,transparent,var(--accent),transparent);opacity:.75}
.v-card-aside-head{display:flex;flex-direction:column;gap:15px;padding:0 5px 16px}.v-card-aside-brand{display:flex;align-items:baseline;gap:9px}.v-card-aside-brand span{font:500 24px/1 var(--font-serif);letter-spacing:.22em;color:var(--paper)}.v-card-aside-brand small{font:500 8px/1 var(--font-mono);letter-spacing:.16em;color:var(--accent-hover)}
.v-card-new{display:flex;align-items:center;justify-content:center;gap:6px;height:36px;border:1px solid rgba(226,137,84,.45);border-radius:10px;background:linear-gradient(135deg,rgba(218,112,44,.22),rgba(134,74,43,.12));color:#f3d9bd;font:500 12px/1 var(--font-ui);letter-spacing:.05em;cursor:pointer;transition:all .18s}.v-card-new:hover{border-color:var(--accent);background:linear-gradient(135deg,rgba(218,112,44,.34),rgba(134,74,43,.2));transform:translateY(-1px)}.v-card-new span{font-size:15px;font-weight:400;color:var(--accent-hover)}
.v-card-aside-label{display:flex;justify-content:space-between;padding:0 8px 8px;color:var(--text-3);font:500 9.5px/1.2 var(--font-mono);letter-spacing:.14em}.v-card-aside-label span{color:var(--accent-hover)}
.v-card-sessions{flex:1;min-height:0;overflow:auto;display:flex;flex-direction:column;gap:4px;padding:0 2px;scrollbar-width:thin}.v-card-aside-empty{padding:20px 10px;text-align:center;color:var(--text-3);font-size:11px;line-height:1.8}.v-card-aside-empty span{font-size:10px;opacity:.75}
.v-card-session{position:relative;display:flex;align-items:center;gap:9px;width:100%;padding:10px 9px;border:1px solid transparent;border-radius:10px;background:transparent;color:var(--text-2);text-align:left;cursor:pointer;transition:all .15s}.v-card-session:hover{background:rgba(255,255,255,.035)}.v-card-session.active{border-color:rgba(218,112,44,.22);background:linear-gradient(100deg,rgba(218,112,44,.13),rgba(218,112,44,.025));color:var(--paper)}.v-card-session>i{flex:none;width:6px;height:6px;border-radius:50%;background:#77706a;box-shadow:0 0 0 3px rgba(255,255,255,.035)}.v-card-session>i.is-running{background:#e99a61;box-shadow:0 0 8px rgba(233,154,97,.7)}.v-card-session>i.is-waiting_player{background:#84ad98}.v-card-session>span{flex:1;min-width:0;display:flex;flex-direction:column;gap:4px}.v-card-session strong{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font:500 12px/1.3 var(--font-ui)}.v-card-session small{font-size:9.5px;color:var(--text-3)}.v-card-session>b{font-size:8px;color:var(--accent-hover);font-weight:400;opacity:.85}
.v-card-aside-foot{display:flex;flex-direction:column;gap:3px;padding-top:12px;margin-top:10px;border-top:1px solid rgba(255,255,255,.06)}.v-card-aside-foot button{display:flex;align-items:baseline;justify-content:space-between;width:100%;padding:8px 8px;border:0;border-radius:7px;background:transparent;color:var(--text-2);font-size:11px;cursor:pointer}.v-card-aside-foot button:hover{background:rgba(255,255,255,.04);color:var(--paper)}.v-card-aside-foot button.is-active{border:1px solid rgba(218,112,44,.24);background:linear-gradient(100deg,rgba(218,112,44,.14),rgba(218,112,44,.03));color:#ffe3c6}.v-card-aside-foot button.is-active small{color:#dba67d}.v-card-aside-foot small{font-size:9px;color:var(--text-3)}
.v-card-main{min-width:0;min-height:0;display:flex;flex-direction:column;position:relative;overflow:hidden}
.v-card-eyebrow{font:600 9px/1.2 var(--font-mono);letter-spacing:.22em;color:var(--accent-hover)}
.v-card-landing{flex:1;min-height:0;display:flex;align-items:center;justify-content:center;position:relative;overflow:auto;padding:36px clamp(26px,6vw,92px);background:radial-gradient(800px 440px at 22% 10%,rgba(108,63,41,.2),transparent 67%),linear-gradient(150deg,#171615,#101316 66%)}.v-card-landing-mist{position:absolute;inset:0;pointer-events:none;background:repeating-linear-gradient(115deg,transparent 0,transparent 68px,rgba(255,230,202,.018) 69px,transparent 70px);mask-image:linear-gradient(180deg,transparent,#000 20%,#000 75%,transparent)}.v-card-landing-copy{position:relative;z-index:1;max-width:770px;margin-top:-5vh}.v-card-landing-copy h1{margin:13px 0 16px;font:500 clamp(32px,4.3vw,54px)/1.2 var(--font-serif);letter-spacing:.08em;color:var(--paper);text-shadow:0 10px 38px rgba(0,0,0,.28)}.v-card-landing-copy>p{max-width:700px;margin:0;color:#c8beb1;font:400 14px/2.05 var(--font-ui);letter-spacing:.025em}.v-card-landing-points{display:flex;flex-wrap:wrap;gap:8px;margin-top:24px}.v-card-landing-points span{padding:6px 12px;border:1px solid rgba(255,225,199,.13);border-radius:999px;background:rgba(12,13,15,.22);color:#dccbb8;font-size:10.5px;letter-spacing:.025em}.v-card-landing-quiet{display:flex;align-items:center;gap:10px;margin-top:30px;color:var(--text-3);font-size:11px}.v-card-landing-quiet i{width:28px;height:1px;background:linear-gradient(90deg,var(--accent),transparent)}
.v-card-setup{margin-top:24px;padding:15px 17px;border:1px solid rgba(218,112,44,.24);border-radius:12px;background:rgba(55,37,27,.38)}.v-card-setup strong{display:block;font-size:12px;color:#f1d7bd}.v-card-setup p{margin:6px 0 10px;color:var(--text-2);font-size:11px;line-height:1.8}.v-card-setup>div{display:flex;gap:8px}.v-card-textbtn{padding:6px 11px;border:1px solid var(--line-2);border-radius:7px;background:rgba(255,255,255,.035);color:var(--paper);font-size:10.5px;cursor:pointer}.v-card-textbtn:hover{border-color:var(--accent);color:var(--accent-hover)}
.v-card-head{flex:none;display:flex;align-items:flex-start;justify-content:space-between;gap:20px;padding:22px clamp(22px,3.2vw,44px) 18px;background:linear-gradient(112deg,rgba(79,48,31,.5),rgba(38,29,27,.32) 44%,rgba(18,22,27,.12));border-bottom:1px solid rgba(255,235,215,.065);position:relative;z-index:1}
.v-card-head-copy{min-width:0;flex:1}.v-card-title-row{display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin:6px 0 5px}.v-card-title-row h1{margin:0;font:500 clamp(26px,2.8vw,36px)/1.28 var(--font-serif);letter-spacing:.1em;color:#f5eadc}.v-card-status{display:inline-flex;align-items:center;gap:6px;padding:4px 8px;border:1px solid rgba(255,255,255,.11);border-radius:999px;color:var(--text-2);font-size:9.5px;white-space:nowrap}.v-card-status i{width:5px;height:5px;border-radius:50%;background:#a49b8f}.v-card-status.is-running{border-color:rgba(224,142,86,.36);color:#f3c59d;background:rgba(218,112,44,.12)}.v-card-status.is-running i{background:#f0a365;box-shadow:0 0 7px rgba(240,163,101,.8);animation:vCardPulse 1.25s ease-in-out infinite}.v-card-status.is-waiting{border-color:rgba(126,164,145,.25);color:#b9d4c5}.v-card-status.is-waiting i{background:#8eb7a1}.v-card-status.is-error{border-color:rgba(202,93,81,.42);color:#efaaa3}.v-card-status.is-error i{background:#df786d}.v-card-status.is-paused,.v-card-status.is-exhausted{border-color:rgba(190,160,110,.3);color:#e2c792}.v-card-status.is-paused i,.v-card-status.is-exhausted i{background:#c9a66b}
.v-card-scene-desc{margin:0;max-width:810px;color:#cbbeb0;font:400 12px/1.8 var(--font-ui);letter-spacing:.02em}.v-card-meta{display:flex;flex-wrap:wrap;gap:7px;margin-top:11px}.v-card-pill{padding:4px 9px;border:1px solid rgba(255,235,215,.1);border-radius:999px;color:#c6b5a0;font-size:9.5px;letter-spacing:.035em;background:rgba(13,15,17,.16)}.v-card-pill.is-world{border-color:rgba(218,112,44,.24);color:#e7bf9a;background:rgba(218,112,44,.075)}
.v-card-castline{display:flex;flex-wrap:wrap;align-items:center;gap:6px 14px;margin-top:11px;min-height:18px}.v-card-castline span{display:inline-flex;align-items:center;gap:5px;font-size:10.5px;color:var(--text-3);transition:color .2s}.v-card-castline i{width:4px;height:4px;border-radius:50%;background:#8d7b69}.v-card-castline b{font-weight:500;color:#d5c7b7}.v-card-castline em{font-style:normal;padding-left:5px;border-left:1px solid rgba(255,255,255,.1);font-size:9.5px;color:#9e9487}.v-card-castline .is-speaking i{background:var(--accent-hover);box-shadow:0 0 6px rgba(226,137,84,.8)}.v-card-castline .is-speaking b{color:#ffd8b5}.v-card-castline .is-speaking em{color:#eebc90}
.v-card-controls{display:flex;align-items:center;justify-content:flex-end;gap:6px;flex-wrap:wrap;max-width:340px;flex:none}.v-card-ctl{height:29px;padding:0 11px;border:1px solid rgba(255,233,210,.15);border-radius:8px;background:rgba(20,20,21,.32);color:#d9cbbb;font-size:10.5px;cursor:pointer;transition:all .15s;white-space:nowrap}.v-card-ctl:hover:not(:disabled){border-color:rgba(255,222,189,.33);background:rgba(255,255,255,.07);color:#fff2e2}.v-card-ctl:disabled{opacity:.34;cursor:not-allowed}.v-card-ctl.is-primary{border-color:rgba(224,137,84,.55);background:linear-gradient(135deg,#d97d4b,#b65d35);color:#21150f;font-weight:600}.v-card-ctl.is-primary:hover:not(:disabled){background:linear-gradient(135deg,#ec9563,#cd7046);color:#17100b}.v-card-ctl.is-icon{padding:0 9px;color:#bb9184}.v-card-progress{font:500 10px/1 var(--font-mono);color:#d7bb9d;padding:0 4px}
.v-card-confirm{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:8px 34px;background:rgba(87,38,33,.45);border-bottom:1px solid rgba(202,100,86,.24);font-size:11px;color:#f1c1b9;flex:none}.v-card-confirm span{flex:1;min-width:220px}.v-card-confirm button{padding:5px 10px;border:1px solid rgba(241,193,185,.23);border-radius:6px;background:rgba(0,0,0,.15);color:#f1c1b9;font-size:10px;cursor:pointer}.v-card-confirm button:first-of-type{background:#a34c41;border-color:#bc665b;color:#fff2ee}
.v-card-deck{flex:1;min-height:0;position:relative;display:flex;flex-direction:column;align-items:center;justify-content:center;overflow:auto;padding:28px clamp(22px,4vw,72px) 22px;scrollbar-width:thin;background:radial-gradient(ellipse 720px 360px at 50% 40%,rgba(106,79,58,.12),transparent 72%),linear-gradient(160deg,#181819 0%,#13161a 55%,#111316 100%)}
.v-card-deck:before{content:"";position:absolute;inset:0;pointer-events:none;opacity:.42;background-image:repeating-linear-gradient(118deg,transparent 0,transparent 55px,rgba(236,206,174,.026) 56px,transparent 57px);mask-image:radial-gradient(ellipse at 50% 45%,#000,transparent 76%)}.v-card-deck-ambient{position:absolute;inset:0;overflow:hidden;pointer-events:none}.v-card-deck-ambient i{position:absolute;display:block;border:1px solid rgba(227,171,120,.055);border-radius:50%}.v-card-deck-ambient i:nth-child(1){width:540px;height:540px;left:50%;top:50%;transform:translate(-50%,-50%)}.v-card-deck-ambient i:nth-child(2){width:760px;height:760px;left:50%;top:50%;transform:translate(-50%,-50%);border-color:rgba(227,171,120,.035)}.v-card-deck-ambient i:nth-child(3){width:1px;height:75%;left:12%;top:12%;border:0;border-radius:0;background:linear-gradient(180deg,transparent,rgba(227,171,120,.08),transparent)}
.v-card-replay-note{position:relative;z-index:1;display:flex;align-items:center;gap:7px;margin-bottom:12px;color:#d7b796;font-size:10px;letter-spacing:.025em}.v-card-replay-note i{width:5px;height:5px;border-radius:50%;background:var(--accent-hover)}
.v-story-card{position:relative;z-index:1;width:min(830px,100%);min-height:330px;max-height:100%;display:flex;flex-direction:column;padding:25px clamp(26px,4vw,58px) 19px;border:1px solid rgba(239,200,156,.24);border-radius:20px;background:radial-gradient(620px 230px at 50% -10%,rgba(235,176,123,.12),transparent 70%),linear-gradient(140deg,rgba(55,43,36,.96),rgba(33,32,32,.975) 48%,rgba(24,28,33,.985));box-shadow:0 28px 65px rgba(0,0,0,.33),0 3px 14px rgba(0,0,0,.22),inset 0 1px 0 rgba(255,235,210,.09);overflow:hidden;flex:none}.v-story-card:before{content:"";position:absolute;left:0;right:0;top:0;height:1px;background:linear-gradient(90deg,transparent,rgba(241,188,139,.7),transparent);opacity:.55}.v-story-card:after{content:"";position:absolute;inset:10px;border:1px solid rgba(235,198,158,.085);border-radius:13px;pointer-events:none}
.v-story-card.is-breathing{box-shadow:0 28px 65px rgba(0,0,0,.33),0 0 40px rgba(218,112,44,.065),inset 0 1px 0 rgba(255,235,210,.09)}
.v-story-ornament{display:flex;align-items:center;gap:11px;color:rgba(226,157,101,.68);font-size:9px;margin-bottom:12px}.v-story-ornament span{flex:1;height:1px;background:linear-gradient(90deg,transparent,rgba(219,166,119,.26))}.v-story-ornament span:last-child{transform:scaleX(-1)}.v-story-ornament b{font-weight:400;font-size:9px}
.v-story-kicker{display:flex;align-items:center;gap:10px;color:#d8a477;font:500 9.5px/1.4 var(--font-mono);letter-spacing:.13em;margin-bottom:17px}.v-story-kicker i{width:18px;height:1px;background:rgba(224,164,116,.4)}
.v-story-body{flex:1;min-height:0;overflow:auto;padding:2px 3px 9px 0;scrollbar-width:thin;position:relative;z-index:1}.v-story-body :deep(.v-markdown),.v-story-body :deep(.v-streaming-text),.v-story-body :deep(.v-pending-render){color:#f0e6d9!important;font-family:var(--font-serif)!important;font-size:clamp(16px,1.5vw,19px)!important;line-height:2.12!important;letter-spacing:.055em!important;text-shadow:0 1px 0 rgba(0,0,0,.15)}.v-story-body :deep(.v-markdown p){margin:0 0 .85em}.v-story-body :deep(.v-markdown p:last-child){margin-bottom:0}.v-story-body :deep(.v-markdown strong){color:#ffe8cf;font-weight:600}.v-story-body :deep(.v-markdown em){color:#e7c9a9}.v-story-body :deep(.v-markdown blockquote){border-left-color:rgba(224,147,92,.52);color:#e5cdb4}
.v-story-stream{margin:0;white-space:pre-wrap;overflow-wrap:anywhere;color:#f0e6d9;font:400 clamp(16px,1.5vw,19px)/2.12 var(--font-serif);letter-spacing:.055em;text-shadow:0 1px 0 rgba(0,0,0,.15)}.v-story-caret{display:inline-block;width:1px;height:1.03em;vertical-align:-.16em;margin-left:3px;background:#e6a46e;animation:vCardBlink .95s step-end infinite}.v-story-thinking{display:inline-flex;gap:4px;vertical-align:middle;margin-left:3px}.v-story-thinking i,.v-card-thinkingline i{display:inline-block;width:4px;height:4px;border-radius:50%;background:#d59463;animation:vCardDots 1.1s ease-in-out infinite}.v-story-thinking i:nth-child(2),.v-card-thinkingline i:nth-child(2){animation-delay:.16s}.v-story-thinking i:nth-child(3),.v-card-thinkingline i:nth-child(3){animation-delay:.32s}
.v-story-foot{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-top:15px;padding-top:12px;border-top:1px solid rgba(238,200,156,.11);color:#a19180;font-size:9px;letter-spacing:.07em;position:relative;z-index:1}.v-story-foot span:first-child{color:#d1a377;font-family:var(--font-serif);letter-spacing:.14em;font-size:10px}
.v-card-thinkingline{display:flex;align-items:center;gap:5px;margin-top:14px;color:#b7a28e;font-size:10px;letter-spacing:.04em;position:relative;z-index:1}.v-card-thinkingline span{margin-left:4px}.v-card-notice{position:relative;z-index:1;display:flex;gap:10px;align-items:baseline;flex-wrap:wrap;max-width:830px;margin-top:14px;padding:9px 13px;border:1px solid rgba(255,255,255,.1);border-radius:9px;font-size:10.5px;line-height:1.7}.v-card-notice strong{font-weight:600;white-space:nowrap}.v-card-notice.is-error{border-color:rgba(202,93,81,.34);background:rgba(112,49,44,.21);color:#efb8b0}.v-card-notice.is-warn{border-color:rgba(198,164,108,.3);background:rgba(100,81,43,.18);color:#e5cc9e}.v-card-notice.is-soft{border-color:rgba(168,139,107,.23);background:rgba(74,61,48,.16);color:#d6c1ab}
.v-card-composer{flex:none;padding:12px clamp(22px,4vw,72px) 13px;display:flex;flex-direction:column;align-items:center;gap:6px;background:linear-gradient(180deg,rgba(19,21,24,.82),rgba(15,16,18,.98));border-top:1px solid rgba(255,231,206,.055);position:relative;z-index:2}.v-card-composer-inner{width:min(830px,100%);display:flex;align-items:flex-end;gap:10px;padding:8px 8px 8px 17px;border:1px solid rgba(240,196,150,.2);border-radius:15px;background:rgba(38,34,32,.66);box-shadow:0 10px 30px rgba(0,0,0,.15),inset 0 1px 0 rgba(255,255,255,.035);transition:border-color .18s,box-shadow .18s}.v-card-composer-inner:focus-within{border-color:rgba(230,151,95,.55);box-shadow:0 10px 34px rgba(0,0,0,.22),0 0 0 2px rgba(218,112,44,.07)}.v-card-composer textarea{flex:1;min-width:0;min-height:42px;max-height:118px;resize:vertical;border:0;outline:0;background:transparent;color:#eee3d5;font:400 13px/1.75 var(--font-serif);letter-spacing:.035em;padding:4px 0}.v-card-composer textarea::placeholder{color:#8e8276;font-family:var(--font-ui);letter-spacing:.01em}.v-card-composer.is-disabled .v-card-composer-inner{opacity:.64}
.v-card-composer-actions{display:flex;gap:5px;align-items:center;flex:none;padding-bottom:1px}.v-card-send{height:32px;padding:0 11px;border:1px solid rgba(255,235,215,.11);border-radius:9px;background:rgba(255,255,255,.035);color:#bbafa1;font:500 10.5px/1 var(--font-ui);cursor:pointer;white-space:nowrap;transition:all .15s}.v-card-send:hover:not(:disabled){color:#ffe8d2;border-color:rgba(255,220,183,.26);background:rgba(255,255,255,.065)}.v-card-send:disabled{opacity:.34;cursor:not-allowed}.v-card-send.is-primary{border-color:#e18d57;background:linear-gradient(135deg,#e58c56,#d47442);color:#21150f;font-weight:600;padding:0 14px}.v-card-send.is-primary:hover:not(:disabled){background:linear-gradient(135deg,#f19d68,#de8251);color:#160e09}.v-card-send.is-primary span{margin-left:5px;padding:2px 4px;border:1px solid rgba(58,28,13,.24);border-radius:3px;font:500 8px/1 var(--font-mono);opacity:.72}.v-card-composer-hint{color:#746c63;font-size:9px;letter-spacing:.035em}
.v-card-modal{position:fixed;inset:0;z-index:160;display:flex;align-items:center;justify-content:center;padding:26px;background:rgba(8,10,13,.72);backdrop-filter:blur(7px);animation:vCardFade .16s ease-out}.v-card-dialog{display:flex;flex-direction:column;width:min(790px,100%);max-height:calc(100vh - 52px);border:1px solid rgba(240,196,150,.25);border-radius:18px;background:linear-gradient(155deg,#29221e,#1b1d20 64%);box-shadow:0 36px 100px rgba(0,0,0,.62);overflow:hidden}.v-card-dialog>header{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;padding:21px 25px 16px;border-bottom:1px solid rgba(255,235,215,.07)}
.v-card-dialog-head-copy{flex:1;min-width:0}
.v-card-dialog>header h2{margin:6px 0 0;font:500 24px/1.3 var(--font-serif);letter-spacing:.08em;color:var(--paper)}
.v-card-dialog>header .v-card-dialog-close{flex:none;align-self:flex-start;display:inline-flex;align-items:center;justify-content:center;box-sizing:border-box;width:30px;height:30px;margin:0;padding:0;position:static;transform:none;appearance:none;border:1px solid rgba(255,235,215,.1);border-radius:50%;background:transparent;color:#baa896;font:400 19px/1 var(--font-ui);cursor:pointer}
.v-card-dialog>header .v-card-dialog-close>span{display:block;line-height:1}
.v-card-dialog>header .v-card-dialog-close:hover{background:rgba(255,255,255,.06);color:#fff}
.v-card-dialog>header .v-card-dialog-close:focus-visible{outline:2px solid rgba(232,161,108,.72);outline-offset:2px}
.v-card-dialog-body{overflow:auto;padding:18px 25px;display:flex;flex-direction:column;gap:21px;scrollbar-width:thin}.v-card-fieldset{border:0;padding:0;margin:0;min-width:0}.v-card-section-title{display:flex;align-items:baseline;gap:9px;flex-wrap:wrap;margin-bottom:8px}.v-card-section-title>span{font:600 12px/1.4 var(--font-ui);color:#f0e3d3;letter-spacing:.035em}.v-card-section-title small{font-size:10px;color:var(--text-3)}.v-card-link{margin-left:auto;border:0;background:transparent;color:var(--accent-hover);font-size:10px;cursor:pointer;padding:0}.v-card-link:hover{text-decoration:underline}.v-card-help{margin:0 0 9px;color:#a99a89;font-size:10.5px;line-height:1.75}.v-card-inline-empty{padding:15px;border:1px dashed rgba(255,235,215,.14);border-radius:10px;color:var(--text-3);font-size:11px;line-height:1.7}
.v-card-world-list{display:flex;flex-direction:column;gap:5px;max-height:195px;overflow:auto;padding-right:3px;scrollbar-width:thin}.v-card-world-option{display:flex;align-items:flex-start;gap:10px;padding:9px 11px;border:1px solid rgba(255,235,215,.075);border-radius:10px;background:rgba(255,255,255,.012);cursor:pointer;transition:all .15s}.v-card-world-option:hover{border-color:rgba(255,222,188,.19);background:rgba(255,255,255,.026)}.v-card-world-option.selected{border-color:rgba(226,143,87,.44);background:linear-gradient(100deg,rgba(218,112,44,.12),rgba(218,112,44,.025))}.v-card-world-option input{accent-color:#dd8653;margin-top:4px;flex:none}.v-card-world-option>span:last-child{min-width:0}.v-story-seal{display:inline-grid;place-items:center;flex:none;width:31px;height:31px;border:1px solid rgba(235,190,145,.27);border-radius:9px;background:rgba(95,62,40,.32);color:#f0d4b6;font:500 15px/1 var(--font-serif)}.v-card-world-option strong{display:flex;gap:7px;align-items:center;font-size:12px;color:#f0e4d5;font-weight:600}.v-card-world-option strong em{font-style:normal;font-weight:400;font-size:8.5px;color:#e9b88d;border:1px solid rgba(226,143,87,.3);border-radius:4px;padding:1px 4px}.v-card-world-option small{display:block;color:#918475;font-size:9.5px;margin-top:2px}.v-card-world-option p{margin:3px 0 0;color:#b4a593;font-size:10.5px;line-height:1.65;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}.v-card-primary-preview{display:flex;flex-direction:column;gap:3px;margin-top:8px;padding:9px 12px;border-left:2px solid rgba(227,148,96,.55);border-radius:0 8px 8px 0;background:rgba(12,13,14,.22)}.v-card-primary-preview b{font:500 9px/1.5 var(--font-mono);letter-spacing:.1em;color:#d6a074}.v-card-primary-preview span{color:#cdbdab;font:400 11px/1.8 var(--font-serif);display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden;white-space:pre-line}
.v-card-actor-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:6px}.v-card-actor-option{display:flex;align-items:flex-start;gap:8px;padding:9px 10px;border:1px solid rgba(255,235,215,.075);border-radius:9px;background:rgba(255,255,255,.012);cursor:pointer;transition:all .15s}.v-card-actor-option:hover{border-color:rgba(255,222,188,.18)}.v-card-actor-option.selected{border-color:rgba(226,143,87,.34);background:rgba(218,112,44,.07)}.v-card-actor-option input{accent-color:#dd8653;margin-top:2px;flex:none}.v-card-actor-option>span{display:flex;flex-direction:column;gap:3px;min-width:0}.v-card-actor-option strong{display:flex;align-items:center;gap:5px;font-size:11px;color:#f0e4d5;font-weight:600}.v-card-actor-option strong i{font-style:normal;font-size:8px;font-weight:400;color:#b5a28f;border:1px solid rgba(255,235,215,.12);border-radius:3px;padding:1px 3px}.v-card-actor-option small{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:9px;color:#958675}
.v-card-form-grid{display:grid;grid-template-columns:1fr 1fr;gap:10px 12px}.v-card-form-grid label,.v-card-scene-desc-field{display:flex;flex-direction:column;gap:4px;min-width:0}.v-card-form-grid label>span,.v-card-scene-desc-field>span{font-size:10px;color:#b3a28f;letter-spacing:.025em}.v-card-form-grid input,.v-card-scene-desc-field textarea{width:100%;height:31px;padding:4px 9px;border:1px solid rgba(255,235,215,.11);border-radius:7px;background:rgba(11,13,15,.32);color:#efe1cf;font-size:11px;outline:0;resize:vertical}.v-card-scene-desc-field{margin-top:10px}.v-card-scene-desc-field textarea{height:auto;line-height:1.7}.v-card-form-grid input:focus,.v-card-scene-desc-field textarea:focus{border-color:rgba(226,143,87,.55)}
.v-card-dialog>footer{display:flex;align-items:center;justify-content:flex-end;gap:8px;padding:14px 25px;border-top:1px solid rgba(255,235,215,.07);background:rgba(16,17,19,.27)}.v-card-dialog-hint{margin-right:auto;color:#8e8071;font-size:9.5px;line-height:1.5}.v-card-dialog>footer .v-card-ctl{height:33px;padding:0 15px}.v-card-dialog>footer .v-card-send{height:33px;padding:0 19px}
@keyframes vCardPulse{0%,100%{opacity:.55}50%{opacity:1}}@keyframes vCardBlink{0%,45%{opacity:1}46%,100%{opacity:0}}@keyframes vCardDots{0%,70%,100%{transform:translateY(0);opacity:.35}35%{transform:translateY(-3px);opacity:1}}@keyframes vCardFade{from{opacity:0}to{opacity:1}}
@media(max-width:1080px){.v-card-stage{grid-template-columns:200px minmax(0,1fr)}.v-card-head{flex-direction:column;gap:12px;padding-top:17px;padding-bottom:14px}.v-card-controls{max-width:none;justify-content:flex-start}.v-story-card{min-height:280px}.v-card-castline{gap:5px 10px}}
@media(max-width:760px){.v-card-stage{grid-template-columns:1fr}.v-card-aside{display:none}.v-card-head{padding:17px 16px 13px}.v-card-title-row h1{font-size:25px}.v-card-deck{padding:18px 12px}.v-story-card{padding:21px 22px 15px;border-radius:16px;min-height:260px}.v-card-composer{padding:10px 10px}.v-card-composer-inner{padding-left:12px;flex-wrap:wrap}.v-card-composer-actions{margin-left:auto}.v-card-form-grid{grid-template-columns:1fr}.v-card-dialog-body{padding:16px}.v-card-dialog>header,.v-card-dialog>footer{padding-left:17px;padding-right:17px}.v-card-dialog-hint{width:100%;flex-basis:100%}.v-story-body :deep(.v-markdown),.v-story-body :deep(.v-streaming-text),.v-story-stream{font-size:16px!important;line-height:2!important}}
/* Single-window plot workspace: compact pickers, sanitized previews and bottom run controls. */
.v-card-aside-brand span{letter-spacing:.16em}.v-card-aside-brand small{letter-spacing:.1em}
.v-card-head{padding:18px clamp(22px,3.2vw,44px) 16px;background:linear-gradient(112deg,rgba(61,43,34,.4),rgba(29,29,31,.3) 48%,rgba(18,22,27,.12))}
.v-card-deck{background:linear-gradient(160deg,#18191b 0%,#13161a 55%,#111316 100%)}.v-card-deck:before{display:none}
.v-card-dialog{width:min(1060px,100%);background:linear-gradient(155deg,#242120,#1a1c1f 65%)}.v-card-dialog>header{padding:18px 23px 14px}.v-card-dialog>header h2{font-size:22px;letter-spacing:.05em;margin-top:5px}.v-card-dialog-sub{margin:5px 0 0;color:#9d9081;font-size:10.5px;line-height:1.65}.v-card-dialog-body{padding:16px 23px;overflow:auto}.v-card-dialog-grid{display:grid;grid-template-columns:minmax(0,.98fr) minmax(0,1.02fr);gap:23px;align-items:start}.v-card-dialog-col{display:flex;flex-direction:column;gap:18px;min-width:0}
.v-card-section-title{margin-bottom:7px}.v-card-help{font-size:10px;line-height:1.7;margin-bottom:8px}
.v-card-world-search{display:flex;align-items:center;gap:6px;height:31px;padding:0 9px;margin-bottom:7px;border:1px solid rgba(255,235,215,.13);border-radius:8px;background:rgba(10,12,14,.34)}.v-card-world-search:focus-within{border-color:rgba(226,143,87,.56)}.v-card-world-search>span{color:#978a7c}.v-card-world-search input{flex:1;min-width:0;border:0;outline:0;background:transparent;color:#eee1d1;font-size:11px}.v-card-world-search input::placeholder{color:#887d71}.v-card-world-search button{width:20px;height:20px;border:0;border-radius:4px;background:rgba(255,255,255,.045);color:#b9aa99;cursor:pointer;line-height:1}
.v-card-world-list{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:6px;max-height:214px;overflow:auto;padding:1px 3px 1px 1px;scrollbar-width:thin}.v-card-world-option{align-items:center;gap:8px;padding:7px 8px;border-radius:8px;min-width:0}.v-card-world-option input{margin-top:0}.v-story-seal{width:28px;height:28px;border-radius:7px;font-size:13px}.v-card-world-copy{display:flex;flex-direction:column;min-width:0;flex:1}.v-card-world-option strong{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11.5px;line-height:1.45}.v-card-world-option strong em{display:inline-block;margin-left:4px;font-size:8px;vertical-align:1px;white-space:nowrap}.v-card-world-option small{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:8.5px;margin-top:1px;color:#8e8173}.v-card-world-blurb{display:block;font-style:normal;font-size:9px;line-height:1.55;margin-top:1px;color:#a79a8b;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.v-card-world-count{display:block;margin-top:6px;color:#897d70;font-size:9px;line-height:1.5}
.v-card-primary-preview{margin-top:10px;padding:8px 11px;border-left:2px solid rgba(227,148,96,.5);background:rgba(12,13,14,.23);border-radius:0 8px 8px 0}.v-card-primary-preview b{font-size:8.5px;letter-spacing:.08em}.v-card-primary-preview span{font-size:10.5px;line-height:1.72;display:-webkit-box;-webkit-line-clamp:4;-webkit-box-orient:vertical;overflow:hidden;white-space:pre-line}
.v-card-actor-grid{grid-template-columns:repeat(auto-fill,minmax(188px,1fr));gap:5px}.v-card-actor-option{padding:7px 8px;gap:7px;border-radius:8px}.v-card-actor-option input{margin-top:2px}.v-card-actor-option strong{font-size:10.5px;line-height:1.45}.v-card-actor-option small{font-size:8.5px;margin-top:0}.v-card-form-grid{gap:8px 10px}.v-card-form-grid input{height:29px;font-size:10.5px;padding:3px 8px}.v-card-scene-desc-field{margin-top:8px}.v-card-scene-desc-field textarea{font-size:10.5px;padding:5px 8px;min-height:48px;line-height:1.65}.v-card-dialog>footer{padding:12px 23px}.v-card-dialog>footer .v-card-ctl,.v-card-dialog>footer .v-card-send{height:31px}
.v-card-composer{padding:10px clamp(22px,4vw,72px) 11px;gap:7px}.v-card-composer-inner{padding:7px 8px 7px 15px}.v-card-composer textarea{min-height:38px;font-size:12.5px;line-height:1.7;font-family:var(--font-ui);letter-spacing:.015em}.v-card-composer-tools{width:min(830px,100%);display:flex;align-items:center;justify-content:space-between;gap:8px 12px;flex-wrap:wrap}.v-card-run-controls{display:flex;align-items:center;gap:6px;flex-wrap:wrap}.v-card-run-controls .v-card-ctl{height:27px;padding:0 10px;border-color:rgba(255,233,210,.13);background:rgba(255,255,255,.035);font-size:10px}.v-card-run-controls .v-card-ctl.is-primary{border-color:rgba(224,137,84,.55);background:linear-gradient(135deg,#d97d4b,#b65d35);color:#21150f}
.v-card-pacing-status{display:inline-flex;align-items:center;gap:5px;min-height:27px;padding:0 4px;color:#b8aa99;font:500 9.5px/1.35 var(--font-ui);letter-spacing:.02em;white-space:nowrap;font-variant-numeric:tabular-nums}
.v-card-pacing-status:before{content:"";flex:none;width:5px;height:5px;border-radius:50%;background:#877c70}
.v-card-pacing-status.is-live{color:#f0c49e}
.v-card-pacing-status.is-live:before{background:#f0a365;box-shadow:0 0 7px rgba(240,163,101,.8);animation:vCardPulse 1.25s ease-in-out infinite}
.v-card-run-controls .v-card-ctl.is-stop{border-color:rgba(226,156,115,.36);background:rgba(218,112,44,.09);color:#f2cfb3}
.v-card-run-controls .v-card-ctl.is-stop:hover:not(:disabled){border-color:rgba(240,167,116,.62);background:rgba(218,112,44,.18);color:#ffe9d6}
.v-card-composer-meta{display:flex;align-items:center;gap:8px;margin-left:auto}.v-card-composer-hint{color:#766e65;font-size:9px}.v-card-delete-text{border:0;border-radius:5px;padding:4px 6px;background:transparent;color:#9a8175;font-size:9.5px;cursor:pointer;white-space:nowrap}.v-card-delete-text:hover{color:#f0aaa1;background:rgba(160,70,60,.16)}.v-card-composer .v-card-confirm{width:min(830px,100%);padding:7px 10px;border:1px solid rgba(202,100,86,.24);border-radius:8px;background:rgba(87,38,33,.42);font-size:10px;gap:7px}.v-card-composer .v-card-confirm span{min-width:180px}
@media(max-width:960px){.v-card-dialog{width:min(800px,100%)}.v-card-dialog-grid{grid-template-columns:1fr;gap:17px}.v-card-dialog-col{gap:16px}.v-card-world-list{max-height:186px}}
@media(max-width:760px){.v-card-head{flex-direction:column;gap:8px}.v-card-dialog-sub{font-size:10px}.v-card-dialog>header{padding:15px 17px 12px}.v-card-dialog-body{padding:14px 16px}.v-card-dialog-grid{gap:15px}.v-card-world-list{max-height:176px}.v-card-composer-tools{align-items:flex-start;flex-direction:column}.v-card-composer-meta{margin-left:0;flex-wrap:wrap}.v-card-run-controls{gap:5px}.v-card-run-controls .v-card-ctl{height:28px}.v-card-composer textarea{font-size:12px}.v-card-composer-actions{flex-wrap:wrap;justify-content:flex-end}}
@media(max-width:460px){.v-card-world-list{grid-template-columns:1fr}.v-card-composer-actions{width:100%;margin-left:0;justify-content:flex-end}.v-card-send.is-primary{flex:1;justify-content:center}}
/* Compact plot meter and immersive reading mode. No illustration or scene metadata crowd the working bar. */
.v-card-head.v-card-topbar{flex:none;display:flex;align-items:center;justify-content:space-between;gap:12px;min-height:42px;padding:7px clamp(16px,3vw,34px);background:#181a1c;background-image:none;border-bottom:1px solid rgba(255,235,215,.075);position:relative;z-index:20}
.v-card-topbar-main{display:flex;align-items:center;gap:9px;min-width:0;flex:1}.v-card-topbar-title{margin:0;min-width:0;max-width:44vw;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#f2e7d7;font:600 12.5px/1.35 var(--font-ui);letter-spacing:.045em}.v-card-topbar .v-card-status{font-size:9px;padding:3px 7px;gap:5px}.v-card-topbar-count{color:#9d9183;font-size:10px;white-space:nowrap;padding-left:9px;border-left:1px solid rgba(255,235,215,.11)}
.v-card-topbar-actions{display:flex;align-items:center;gap:6px;flex:none}.v-card-topbar-btn{height:26px;padding:0 10px;border:1px solid rgba(255,235,215,.14);border-radius:7px;background:rgba(255,255,255,.035);color:#c9bcaa;font:500 10px/1 var(--font-ui);letter-spacing:.02em;cursor:pointer;transition:border-color .15s,background .15s,color .15s;white-space:nowrap}.v-card-topbar-btn:hover{border-color:rgba(226,149,96,.48);background:rgba(218,112,44,.09);color:#f6d0af}.v-card-topbar-btn.is-active{border-color:rgba(226,149,96,.52);background:rgba(218,112,44,.16);color:#ffd9b8}.v-card-topbar-btn:focus-visible{outline:2px solid rgba(232,161,108,.72);outline-offset:2px}
@media(max-width:760px){.v-card-head.v-card-topbar{padding:7px 12px;gap:7px}.v-card-topbar-main{gap:6px}.v-card-topbar-title{max-width:35vw;font-size:11.5px}.v-card-topbar-count{font-size:9px;padding-left:6px}.v-card-topbar-btn{height:26px;padding:0 8px}}
/* Per-story custom background: one continuous image covers the whole workspace from top bar through composer. */
.v-card-stage.has-custom-bg{background-color:#0d1218;background-image:linear-gradient(180deg,rgba(9,13,20,.50) 0%,rgba(9,13,18,.62) 45%,rgba(7,10,15,.80) 100%),var(--story-bg);background-size:cover;background-position:center;background-repeat:no-repeat}
.v-card-stage.has-custom-bg .v-card-head.v-card-topbar{background:linear-gradient(180deg,rgba(12,16,23,.72) 0%,rgba(11,15,21,.42) 100%);background-color:transparent;border-bottom-color:rgba(255,235,215,.09);-webkit-backdrop-filter:blur(9px) saturate(1.08);backdrop-filter:blur(9px) saturate(1.08)}
.v-card-stage.has-custom-bg .v-card-deck{background:transparent}
.v-card-stage.has-custom-bg .v-card-deck:before{opacity:.12}
.v-card-stage.has-custom-bg .v-card-composer{background:linear-gradient(180deg,rgba(10,14,21,.46) 0%,rgba(8,11,16,.82) 100%);background-color:transparent;border-top-color:rgba(255,235,215,.09);-webkit-backdrop-filter:blur(12px) saturate(1.06);backdrop-filter:blur(12px) saturate(1.06)}
.v-bg-dialog{width:min(600px,100%)}
.v-bg-dialog-body{display:flex;flex-direction:column;gap:11px;padding:16px 23px 18px;overflow:auto}
.v-bg-preview{position:relative;display:flex;align-items:center;justify-content:center;aspect-ratio:16/8.2;max-height:290px;overflow:hidden;border:1px solid rgba(255,235,215,.12);border-radius:13px;background:linear-gradient(145deg,#1b1c1f,#111418)}
.v-bg-preview.has-image{background-color:#0e1216;background-image:linear-gradient(180deg,rgba(10,14,18,.38),rgba(8,11,15,.55)),var(--story-bg);background-size:cover;background-position:center;background-repeat:no-repeat}
.v-bg-preview img{width:100%;height:100%;object-fit:cover;display:block;opacity:.82}
.v-bg-empty{display:flex;flex-direction:column;align-items:center;gap:6px;color:#cbbba7;text-align:center}
.v-bg-empty>span{display:grid;place-items:center;width:42px;height:42px;margin-bottom:2px;border:1px solid rgba(226,143,87,.32);border-radius:12px;background:rgba(218,112,44,.09);color:#e4ad7f;font-size:23px}
.v-bg-empty strong{font-size:12px;font-weight:600;color:#f0dfca}.v-bg-empty small{font-size:10px;color:#928475}
.v-bg-current{display:flex;align-items:baseline;gap:7px;flex-wrap:wrap;min-width:0;color:#a29383;font-size:9.5px}.v-bg-current strong{color:#eedfcd;font-weight:500;overflow-wrap:anywhere}.v-bg-current small{color:#817568}
.v-bg-hint{margin:0;color:#9c8f80;font-size:10px;line-height:1.75}.v-bg-error{margin:0;padding:7px 9px;border:1px solid rgba(225,138,128,.28);border-radius:8px;background:rgba(160,73,63,.12);color:#f1b8af;font-size:10px;line-height:1.65}
.v-bg-file{display:none}
.v-bg-footer{display:flex;align-items:center;justify-content:flex-end;gap:8px;padding:13px 23px;border-top:1px solid rgba(255,235,215,.07);background:rgba(16,17,19,.27)}
.v-bg-footer .v-card-dialog-hint{margin-right:auto}.v-bg-footer .v-card-ctl.is-danger{margin-right:0;border-color:rgba(225,138,128,.24);color:#e4b2a8}.v-bg-footer .v-card-ctl:disabled,.v-bg-footer .v-card-send:disabled{opacity:.5;cursor:wait}

/* Phone navigation mirrors the desktop aside so every story action stays reachable inside the iframe. */
.v-card-mobile-nav{display:none}
@media(max-width:760px){
  .v-card-mobile-nav{display:flex;flex:none;flex-direction:column;gap:6px;min-width:0;padding:8px 10px 7px;background:linear-gradient(180deg,#1d1b19,#16181b);border-bottom:1px solid rgba(255,235,215,.085);position:relative;z-index:22}
  .v-card-stage.has-custom-bg .v-card-mobile-nav{background:linear-gradient(180deg,rgba(22,24,27,.96),rgba(17,19,22,.9))}
  .v-card-mobile-actions{display:flex;align-items:stretch;gap:6px;min-width:0}
  .v-card-mobile-btn{display:inline-flex;align-items:center;justify-content:center;gap:4px;flex:1 1 0;min-width:0;min-height:44px;padding:0 8px;border:1px solid rgba(255,233,210,.15);border-radius:10px;background:rgba(255,255,255,.035);color:#dccfbd;font:500 12px/1.2 var(--font-ui);letter-spacing:.02em;white-space:nowrap;cursor:pointer;touch-action:manipulation;transition:border-color .15s ease,background .15s ease,color .15s ease}
  .v-card-mobile-btn:hover{border-color:rgba(226,149,96,.48);background:rgba(218,112,44,.09);color:#ffe0c3}
  .v-card-mobile-btn.is-primary{border-color:rgba(226,137,84,.55);background:linear-gradient(135deg,#d97d4b,#b65d35);color:#21150f;font-weight:600}
  .v-card-mobile-btn.is-primary:hover{background:linear-gradient(135deg,#ec9563,#cd7046);color:#17100b}
  .v-card-mobile-btn.is-active{border-color:rgba(226,149,96,.55);background:rgba(218,112,44,.17);color:#ffe2c6}
  .v-card-mobile-btn:focus-visible{outline:2px solid rgba(232,161,108,.78);outline-offset:2px}
  .v-card-mobile-sessions{display:flex;align-items:center;gap:6px;min-width:0;min-height:46px;overflow-x:auto;overflow-y:hidden;overscroll-behavior:contain;-webkit-overflow-scrolling:touch;scrollbar-width:none;padding:1px 0}
  .v-card-mobile-sessions::-webkit-scrollbar{display:none}
  .v-card-mobile-session{display:inline-flex;align-items:center;gap:6px;flex:0 0 auto;min-width:0;max-width:min(220px,68vw);min-height:44px;padding:0 12px;border:1px solid rgba(255,233,210,.11);border-radius:999px;background:rgba(255,255,255,.025);color:#cbbdaa;font:500 11.5px/1.3 var(--font-ui);white-space:nowrap;text-align:left;cursor:pointer;touch-action:manipulation}
  .v-card-mobile-session>i{flex:none;width:6px;height:6px;border-radius:50%;background:#77706a}
  .v-card-mobile-session>i.is-running{background:#e99a61;box-shadow:0 0 8px rgba(233,154,97,.7)}
  .v-card-mobile-session>i.is-waiting_player{background:#84ad98}
  .v-card-mobile-session>i.is-error{background:#df786d}
  .v-card-mobile-session>i.is-paused,.v-card-mobile-session>i.is-exhausted{background:#c9a66b}
  .v-card-mobile-session>span{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .v-card-mobile-session.active{border-color:rgba(218,112,44,.44);background:rgba(218,112,44,.15);color:#ffe0c3}
  .v-card-mobile-session:focus-visible{outline:2px solid rgba(232,161,108,.78);outline-offset:2px}
  .v-card-mobile-empty{display:inline-flex;align-items:center;min-height:44px;padding:0 3px;color:#948677;font-size:11px;white-space:nowrap}

  .v-card-head.v-card-topbar{flex-direction:row}
  .v-card-deck{justify-content:flex-start}
  .v-card-composer-tools{flex-direction:row;align-items:center;flex-wrap:nowrap;justify-content:flex-start;gap:8px;width:100%;max-width:100%;overflow-x:auto;overflow-y:hidden;overscroll-behavior:contain;scrollbar-width:none;padding:1px 0}
  .v-card-composer-tools::-webkit-scrollbar{display:none}
  .v-card-run-controls{flex:none;flex-wrap:nowrap}
  .v-card-composer-meta{flex:none;margin-left:0;flex-wrap:nowrap}
  .v-card-composer-hint{display:none}
  .v-card-topbar-btn{height:44px;min-width:44px;padding:0 9px;font-size:11px}
  .v-card-send{height:44px;min-height:44px;padding:0 12px;font-size:11px}
  .v-card-ctl{min-height:44px}
  .v-card-textbtn{min-height:44px;padding:0 14px}
  .v-card-link{display:inline-flex;align-items:center;min-height:44px;padding:0 6px}
  .v-card-delete-text{min-height:44px;padding:0 8px;font-size:11px}
  .v-card-dialog>header .v-card-dialog-close{width:44px;height:44px}
  .v-card-composer{padding-bottom:calc(11px + env(safe-area-inset-bottom,0px))}
  .v-card-composer textarea,.v-card-world-search input,.v-card-form-grid input,.v-card-scene-desc-field textarea{font-size:16px}
  .v-card-world-search{height:44px}
  .v-card-world-search button{width:36px;height:36px}
  .v-card-form-grid input{height:44px;padding:8px 10px}
  .v-card-scene-desc-field textarea{min-height:72px;padding:8px 10px}
}
</style>

<style>
/* Unscoped on purpose: these ancestors live outside this component and must be hidden in immersive mode. */
html.v-plot-immersive #ui-bg { display: none !important; }
html.v-plot-immersive #app .topbar { display: none !important; }
html.v-plot-immersive #app .v-card-stage { grid-template-columns: minmax(0, 1fr) !important; }
html.v-plot-immersive #app .v-card-stage:not(.has-custom-bg) { background: #111316 !important; }
html.v-plot-immersive #app .v-card-aside { display: none !important; }
html.v-plot-immersive #app .v-card-main { width: 100%; height: 100%; }
html.v-plot-immersive #app .v-card-stage:not(.has-custom-bg) .v-card-main { background: #13161a !important; }
html.v-plot-immersive #app .v-card-head.v-card-topbar { padding-left: clamp(14px, 3vw, 40px); padding-right: clamp(14px, 3vw, 40px); }
html.v-plot-immersive #app .v-card-stage:not(.has-custom-bg) .v-card-head.v-card-topbar { background: #15181b !important; }
html.v-plot-immersive #app .v-card-deck { padding: 20px clamp(18px, 6vw, 110px) 16px; }
html.v-plot-immersive #app .v-card-stage:not(.has-custom-bg) .v-card-deck { background: #13161a !important; }
html.v-plot-immersive #app .v-card-deck .v-story-card { width: min(1040px, 100%) !important; }
html.v-plot-immersive #app .v-card-composer { padding-bottom: 12px; }
html.v-plot-immersive #app .v-card-stage:not(.has-custom-bg) .v-card-composer { background: #111417 !important; }
html.v-plot-immersive #app .v-card-composer-inner,
html.v-plot-immersive #app .v-card-composer-tools { width: min(1040px, 100%) !important; }
</style>
