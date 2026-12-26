<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { useStageStore } from '../../stores/stage';
import { useSettingsStore, STAGE_ROLES } from '../../../../../src/stores/settings';
import { useCatalogStore } from '../../../../../src/stores/catalog';
import { useAppStore } from '../../../../../src/stores/app';
import { useToastStore } from '../../../../../src/stores/toast';
import type { StageEvent, StagePerformanceSettings } from '../../../../../src/types';
import { STAGE_CHARACTER_FIELD_OPTIONS, STAGE_LORE_SOURCES, cloneStagePerformance } from '../../../../../src/constants/stage';

const stage = useStageStore();
const settings = useSettingsStore();
const catalog = useCatalogStore();
const app = useAppStore();
const toast = useToastStore();

const input = ref('');
const scroller = ref<HTMLElement | null>(null);
const composerEl = ref<HTMLTextAreaElement | null>(null);
const createOpen = ref(false);
const debugOpen = ref(false);
const confirmDelete = ref(false);
const form = reactive({ title: '', characterIds: [] as string[], sceneTitle: '第一幕', location: '旧港档案馆', timeLabel: '夜 · 十一点', description: '雨声漫过石阶，铜灯只照亮柜台一角。', playerName: '旅人', playerDescription: '刚推门而入的旅人，衣角还带着雨气。', performance: cloneStagePerformance() as StagePerformanceSettings });
let stickToBottom = true;

const active = computed(() => stage.detail);
const config = computed(() => stage.detail?.config || null);
const visible = computed(() => stage.visibleEvents);
const status = computed(() => stage.runtime.status || active.value?.status || 'waiting_player');
const STATUS_LABELS: Record<string, string> = { waiting_player: '等待玩家', running: '演出中', paused: '已暂停', exhausted: '预算耗尽', error: '演出中断', ended: '演出结束' };
const INTENT_LABELS: Record<string, string> = { speak: '对白', act: '行动', move: '移动', observe: '观察', retreat: '退让', end: '收束' };
const ROLE_LABELS: Record<string, string> = { character: '角色决策', narrator: '旁白演出', world: '世界裁定', director: '导演' };
function sessionStatusLabel(s: string) { return STATUS_LABELS[s] || s; }
function intentLabel(i: string) { return INTENT_LABELS[i] || i || '演出'; }
function roleLabel(r: string) { return ROLE_LABELS[r] || r; }
const statusLabel = computed(() => STATUS_LABELS[status.value] || status.value);
const statusClass = computed(() => status.value === 'waiting_player' ? 'is-waiting' : status.value === 'running' ? 'is-running' : status.value === 'paused' ? 'is-paused' : status.value === 'exhausted' ? 'is-exhausted' : status.value === 'error' ? 'is-error' : 'is-ended');
const connectionLabel = computed(() => stage.connection === 'open' ? '事件流已连接' : stage.connection === 'reconnecting' ? '事件流重连中…' : stage.connection === 'connecting' ? '正在连接事件流…' : stage.connection === 'error' ? '事件流已断开' : '');
const replaying = computed(() => stage.replay.active);
const canInput = computed(() => !!active.value && !replaying.value && !stage.loading && !stage.sending && !['exhausted', 'ended'].includes(status.value));
const canInterject = computed(() => canInput.value && (status.value === 'running' || !!stage.liveDraft));
const canPause = computed(() => !!active.value && !replaying.value && status.value === 'running');
const canResume = computed(() => !!active.value && !replaying.value && ['paused', 'waiting_player', 'error'].includes(status.value));
const resumeLabel = computed(() => status.value === 'error' ? '重试' : status.value === 'waiting_player' ? '继续自主演出' : '继续');
const canAdvance = computed(() => !!active.value && !replaying.value && !['running', 'exhausted', 'ended'].includes(status.value));
const canSkip = computed(() => !!active.value && !replaying.value && status.value === 'running');
const beatsCount = computed(() => visible.value.filter((e) => e.type === 'beat.narration').length);
const usageView = computed(() => stage.usage);

const scene = computed(() => {
  const base = stage.detail?.state?.scene || { id: '', title: '第一幕', location: '', timeLabel: '', description: '' };
  const open = [...visible.value].reverse().find((e) => e.type === 'scene.open');
  if (!open) return base;
  return { id: open.payload?.sceneId || base.id, title: open.payload?.title || base.title, location: open.payload?.location || base.location, timeLabel: open.payload?.timeLabel || base.timeLabel, description: open.payload?.description || base.description };
});
const tickView = computed(() => {
  const adv = [...visible.value].reverse().find((e) => e.type === 'time.advanced');
  return adv ? Number(adv.payload?.tick ?? 0) : (replaying.value ? 0 : Number(stage.detail?.worldTick ?? 0));
});
const castView = computed(() => {
  const cards = config.value?.cast || [];
  const runtime: Record<string, { expression: string; emotion: string; location: string; lastAction: string }> = {};
  for (const c of cards) runtime[c.id] = { expression: '平静', emotion: 'calm', location: stage.detail?.state?.scene?.location || '', lastAction: '' };
  for (const ev of visible.value) {
    const p = ev.payload || {};
    if (ev.type === 'beat.expression' && p.actorId && runtime[p.actorId]) {
      runtime[p.actorId].expression = p.expression || '平静';
      runtime[p.actorId].emotion = p.emotion || 'calm';
    } else if (ev.type === 'beat.narration' && p.actorId && runtime[p.actorId]) {
      runtime[p.actorId].emotion = p.emotion || runtime[p.actorId].emotion;
      runtime[p.actorId].expression = p.emotionLabel || runtime[p.actorId].expression;
      runtime[p.actorId].lastAction = p.action || p.dialogue || '';
    }
  }
  return cards.map((c) => ({ ...c, ...(runtime[c.id] || { expression: '平静', emotion: 'calm', location: '', lastAction: '' }) }));
});
const speakerId = computed(() => {
  if (stage.liveDraft) return stage.liveDraft.actorId;
  const last = [...visible.value].reverse().find((e) => e.type === 'beat.narration');
  return last?.payload?.actorId || '';
});
const draftActor = computed(() => castView.value.find((c) => c.id === stage.liveDraft?.actorId) || null);
const readyForStage = computed(() => settings.stageReady);
const selectedCount = computed(() => form.characterIds.length);
function routeLabel(role: 'character' | 'narrator') {
  const route = settings.stage.roleRoutes[role];
  const c = settings.configs.find((x) => x.id === route.configId);
  return c ? `${c.name}（${c.modelName || '模型'} + ${c.presetName || '预设'}）` : '未选择配置';
}
const formLoreSummary = computed(() => {
  const lore = form.performance.lore;
  if (!lore.enabled) return '世界书注入：关闭';
  const selected = catalog.characters.filter((c) => form.characterIds.includes(c.id));
  const books = catalog.books.filter((b) => {
    const linked = (b.linkedCharId && form.characterIds.includes(b.linkedCharId)) || selected.some((c) => (c.bookIds || []).includes(b.id));
    if (!linked) return b.scopeKey === 'global' && lore.globalBooks;
    return (b.name || '').includes('内嵌世界书') ? lore.embeddedWorldbook : lore.linkedBooks;
  });
  const entries = books.reduce((n, b) => n + (b.entries || []).filter((e) => e.enabled).length, 0);
  return `${books.length} 本世界书 · ${entries} 条启用条目（${lore.triggerMode === 'all' ? '全部注入' : '常驻 + 关键词触发'}）`;
});
const enabledFieldCount = computed(() => Object.values(form.performance.characterFields).filter(Boolean).length);

function systemLabel(ev: StageEvent) {
  const p = ev.payload || {};
  if (ev.type === 'runtime.paused') return p.by === 'settings' ? '演出模式已关闭 · 会话暂停并完整保留' : '演出已暂停';
  if (ev.type === 'runtime.resumed') return p.by === 'advance' ? '手动推进一拍' : '演出继续';
  if (ev.type === 'runtime.interrupted') return p.reason === 'skip' ? '玩家跳过了当前这一拍' : p.reason === 'server_restart' ? '服务重启 · 已恢复到最近已提交事件' : '演出被打断';
  return ev.type;
}
function scrollBottom(force = false) {
  nextTick(() => requestAnimationFrame(() => {
    const el = scroller.value;
    if (el && (force || stickToBottom)) el.scrollTop = el.scrollHeight;
  }));
}
function onScriptScroll() {
  const el = scroller.value;
  if (!el) return;
  stickToBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 150;
}
function focusComposer() { nextTick(() => composerEl.value?.focus()); }
function openCreate() {
  Object.assign(form, { title: '', characterIds: [], sceneTitle: '第一幕', location: '旧港档案馆', timeLabel: '夜 · 十一点', description: '雨声漫过石阶，铜灯只照亮柜台一角。', playerName: '旅人', playerDescription: '刚推门而入的旅人，衣角还带着雨气。', performance: cloneStagePerformance(settings.stage.performance) });
  createOpen.value = true;
}
function closeCreate() { createOpen.value = false; }
function toggleCast(id: string) {
  const i = form.characterIds.indexOf(id);
  if (i >= 0) form.characterIds.splice(i, 1);
  else if (form.characterIds.length < 8) form.characterIds.push(id);
}
async function submitCreate() {
  if (!form.characterIds.length) { toast.notify('请至少选择一名角色', { kind: 'error' }); return; }
  try {
    const created = await stage.createSession({
      title: form.title.trim(), characterIds: [...form.characterIds],
      player: { name: form.playerName.trim() || '旅人', description: form.playerDescription.trim() },
      scene: { title: form.sceneTitle.trim() || '第一幕', location: form.location.trim() || '未命名场景', timeLabel: form.timeLabel.trim() || '夜', description: form.description.trim() },
      configOverrides: { performance: cloneStagePerformance(form.performance) },
    });
    createOpen.value = false;
    confirmDelete.value = false;
    stickToBottom = true;
    toast.notify(`演出已开场：${created.title}`);
    scrollBottom(true);
  } catch (err) { toast.notify(err instanceof Error ? err.message : String(err), { kind: 'error' }); }
}
async function sendAct() {
  const text = input.value.trim();
  if (!text || !canInput.value) return;
  try { await stage.act(text); input.value = ''; stickToBottom = true; focusComposer(); } catch { /* toast already shown */ }
}
async function sendInterject() {
  const text = input.value.trim();
  if (!text || !canInterject.value) return;
  try { await stage.interject(text); input.value = ''; stickToBottom = true; focusComposer(); } catch { /* toast already shown */ }
}
function onComposerKey(e: KeyboardEvent) {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); sendAct(); }
}
async function control(action: 'pause' | 'resume' | 'skip' | 'advance') {
  try {
    if (action === 'pause') await stage.pause();
    else if (action === 'resume') await stage.resume();
    else if (action === 'skip') await stage.skip();
    else if (action === 'advance') await stage.advance();
  } catch { /* store shows toast for HTTP rejection; async command errors arrive as runtime.notice */ }
}
async function removeActive() {
  if (!active.value) return;
  try { await stage.deleteSession(active.value.id); confirmDelete.value = false; toast.notify('演出会话已删除（经典对话不受影响）'); }
  catch (err) { toast.notify('删除失败：' + (err instanceof Error ? err.message : String(err)), { kind: 'error' }); }
}
async function choose(id: string) { confirmDelete.value = false; stickToBottom = true; await stage.selectSession(id).catch(() => {}); scrollBottom(true); }
function openStageSettings() { app.settingsTab = 'stage'; app.settingsOpen = true; }
function openLibrary() { app.setView('library'); }

watch(() => stage.events.length, () => { if (!replaying.value) scrollBottom(); });
watch(() => stage.liveDraft?.text, () => { if (stage.liveDraft && !replaying.value) scrollBottom(); });
watch(() => stage.detail?.id, () => { stickToBottom = true; confirmDelete.value = false; scrollBottom(true); });
watch(() => stage.replay.cursor, () => { if (replaying.value) scrollBottom(true); });
watch(() => status.value, (v) => { if (v === 'waiting_player' || v === 'paused' || v === 'error' || v === 'exhausted') stage.refreshCalls().catch(() => {}); });
watch(debugOpen, (open) => { if (open) { stage.refreshCalls().catch(() => {}); stage.refreshCommands().catch(() => {}); } });

onMounted(() => {
  stage.enterView().catch(() => {});
  scrollBottom(true);
});
onBeforeUnmount(() => { stage.leaveView(); });
</script>

<template>
  <div class="v-stage-view" :class="{ 'is-replaying': replaying }">
    <aside class="v-stage-sidebar" aria-label="演出场次">
      <div class="v-stage-side-head">
        <div><strong>演出场次</strong><small class="mono">{{ stage.sessions.length }} 场</small></div>
        <button class="btn btn-secondary btn-sm" type="button" data-action="new-stage" @click="openCreate">＋ 新演出</button>
      </div>
      <div class="v-stage-sessions">
        <button v-if="!stage.sessions.length" class="v-stage-empty-inline" type="button" @click="openCreate">还没有演出场次<br /><span>点击「新演出」开始第一场</span></button>
        <button v-for="s in stage.sessions" :key="s.id" class="v-stage-session" :class="{ active: s.id === stage.activeId }" type="button" :data-id="s.id" @click="choose(s.id)">
          <span class="v-stage-session-glyph" :class="'tone-' + (s.cast[0] ? 'paper' : 'plum')">{{ (s.cast[0]?.name || s.title || '演').slice(0, 1) }}</span>
          <span class="v-stage-session-main">
            <strong>{{ s.title }}</strong>
            <small>{{ s.scene?.location || s.sceneId || '未命名场景' }} · 第 {{ s.worldTick }} 刻</small>
            <small class="v-stage-session-meta"><i class="v-stage-dot" :class="'is-' + s.status"></i>{{ sessionStatusLabel(s.status) }} · {{ s.cast.map((c) => c.name).join('、') || '暂无角色' }}</small>
          </span>
          <span class="v-stage-session-usage mono" v-if="s.usage.tokens">≈{{ s.usage.tokens }} tok</span>
        </button>
      </div>
      <div class="v-stage-side-foot">
        <button class="btn btn-secondary btn-sm" type="button" data-action="stage-settings" @click="openStageSettings">演出设置</button>
        <button class="icon-btn xs" type="button" title="后台观察 · 模型账本" aria-label="后台观察" :class="{ 'is-on': debugOpen }" @click="debugOpen = !debugOpen">后</button>
      </div>
    </aside>

    <section class="v-stage-main">
      <div v-if="!active" class="v-stage-landing">
        <div class="v-stage-landing-copy">
          <div class="v-stage-eyebrow">STAGE ENGINE · {{ replaying ? '回放' : '实时演出' }}</div>
          <h1>单窗口实时演出</h1>
          <p>角色不再等待你逐句发问：他们有自己的目标与情绪。角色模型独立决定行动，规则引擎裁定意图与状态，旁白模型把这一拍流式演出。每一次行动、打断与暂停都写入不可变事件日志，可回放、可恢复。</p>
          <div class="v-stage-landing-points">
            <span>单窗口连续场景</span><span>角色自主推进</span><span>暂停 · 插话 · 跳过 · 回放</span><span>事件日志与快照</span><span>与会话级模型预算</span>
          </div>
          <div v-if="!readyForStage" class="v-stage-setup-hint">
            <strong>还差一步：为演出角色绑定模型</strong>
            <p>演出角色的路由只选择已保存的「配置」（模型＋预设）。请先在「配置」工作区保存模型与预设的组合，再到「设置 → 演出模式」为角色决策与旁白选择配置；开场时会快照合并后的有效参数。</p>
            <button class="btn btn-primary" type="button" data-action="stage-open-settings" @click="openStageSettings">打开演出设置</button>
          </div>
          <div v-else-if="!catalog.characters.length" class="foot-note">角色库为空，先到「角色库」新建角色或导入角色卡；也可以从左侧场次栏新建演出。</div>
        </div>
      </div>

      <template v-else>
        <header class="v-stage-header">
          <div class="v-stage-head-main">
            <div class="v-stage-scene-name"><span class="v-stage-scene-mark">幕</span><div><strong>{{ scene.title }}</strong><small>{{ scene.location }} · {{ scene.timeLabel || '—' }} · 第 {{ tickView }} 刻</small></div></div>
            <div class="v-stage-status-line">
              <span class="v-stage-status-pill" :class="statusClass" data-testid="stage-status"><i></i>{{ statusLabel }}</span>
              <span v-if="stage.connection && stage.connection !== 'open'" class="v-stage-conn">{{ connectionLabel }}</span>
              <span class="v-stage-usage mono" data-testid="stage-usage">{{ usageView.totalTokens }} tok · {{ usageView.promptTokens }} 入 / {{ usageView.completionTokens }} 出</span>
              <span class="v-stage-usage mono">{{ stage.runtime.beatCount }} 拍已提交</span>
            </div>
          </div>
          <div class="v-stage-controls" role="group" aria-label="演出控制">
            <template v-if="replaying">
              <button class="btn btn-primary btn-sm" type="button" data-action="replay-play" @click="stage.toggleReplayPlay()">{{ stage.replay.playing ? '暂停回放' : '播放回放' }}</button>
              <button class="btn btn-secondary btn-sm" type="button" data-action="replay-prev" :disabled="stage.replay.cursor <= 0" @click="stage.stepReplay(-1)">上一事件</button>
              <button class="btn btn-secondary btn-sm" type="button" data-action="replay-next" :disabled="stage.replay.cursor >= stage.replay.maxSeq" @click="stage.stepReplay(1)">下一事件</button>
              <span class="v-stage-replay-progress mono" data-testid="replay-progress">{{ stage.replay.cursor }} / {{ stage.replay.maxSeq }}</span>
              <button class="btn btn-secondary btn-sm" type="button" data-action="replay-exit" @click="stage.stopReplay()">返回现场</button>
            </template>
            <template v-else>
              <button v-if="canPause" class="btn btn-secondary btn-sm" type="button" data-action="pause" @click="control('pause')">暂停</button>
              <button v-if="canResume" class="btn btn-primary btn-sm" type="button" data-action="resume" @click="control('resume')">{{ resumeLabel }}</button>
              <button v-if="canAdvance" class="btn btn-secondary btn-sm" type="button" data-action="advance" @click="control('advance')">推进一拍</button>
              <button v-if="canSkip" class="btn btn-secondary btn-sm" type="button" data-action="skip" @click="control('skip')">跳过本拍</button>
              <button v-if="stage.events.length" class="btn btn-secondary btn-sm" type="button" data-action="replay" @click="stage.startReplay(true)">回放</button>
              <button class="icon-btn xs" type="button" title="删除本场演出" aria-label="删除本场演出" data-action="stage-delete" @click="confirmDelete = true">删</button>
            </template>
          </div>
        </header>
        <div v-if="confirmDelete" class="v-stage-delete-confirm" role="alert">
          <span>删除演出「{{ active.title }}」及其全部事件、快照与调用记录？经典对话、角色卡不受影响，此操作不可撤销。</span>
          <button class="btn btn-danger btn-sm" type="button" data-action="stage-delete-confirm" @click="removeActive">确认删除</button>
          <button class="btn btn-secondary btn-sm" type="button" @click="confirmDelete = false">取消</button>
        </div>
        <div v-if="replaying" class="v-stage-replay-banner" role="status">回放中 · 仅重演已提交的 {{ stage.replay.maxSeq }} 个正典事件，不调用模型、不改变世界状态。</div>

        <div class="v-stage-window">
          <div class="v-stage-scenery">
            <div class="v-stage-scene-caption">
              <div class="v-stage-eyebrow">{{ replaying ? 'REPLAY · 回放' : 'NOW PLAYING · 实时演出' }}</div>
              <h2>{{ scene.title }}</h2>
              <p>{{ scene.description || '舞台静候下一句对白。' }}</p>
              <div class="v-stage-scene-tags"><span>{{ scene.location }}</span><span>{{ scene.timeLabel }}</span><span>{{ castView.length }} 名在场角色</span></div>
            </div>
            <div class="v-stage-cast" aria-label="在场角色">
              <div v-for="actor in castView" :key="actor.id" class="v-stage-actor" :class="{ 'is-speaking': actor.id === speakerId && status === 'running', 'is-live': actor.id === stage.liveDraft?.actorId }" :data-actor-id="actor.id" :data-expression="actor.expression" :data-emotion="actor.emotion">
                <div class="v-stage-actor-portrait" :class="'tone-' + (actor.tone || 'paper')">
                  <img v-if="actor.avatar" :src="actor.avatar" :alt="actor.name" />
                  <span v-else>{{ actor.glyph || actor.name.slice(0, 1) }}</span>
                  <i v-if="actor.id === speakerId && status === 'running'" class="v-stage-speaker-mark">言</i>
                </div>
                <div class="v-stage-actor-meta">
                  <strong>{{ actor.name }}</strong>
                  <span class="v-stage-expression">{{ actor.expression }}</span>
                  <small>{{ actor.lastAction || actor.location || '静候场中' }}</small>
                </div>
              </div>
            </div>
          </div>

          <div ref="scroller" class="v-stage-script" data-testid="stage-script" @scroll.passive="onScriptScroll">
            <div v-if="!visible.length && !stage.liveDraft" class="v-stage-script-empty"><strong>幕布已拉开</strong><p>写下你的第一个行动，或等待角色先开口。角色的回应会在这里以连续演出的方式呈现。</p></div>
            <template v-for="ev in visible" :key="'ev-' + ev.seq">
              <div v-if="ev.type === 'scene.open'" class="v-stage-event v-stage-opening" :data-seq="ev.seq">
                <div class="v-stage-opening-rule"></div>
                <div class="v-stage-eyebrow">SCENE OPEN · 第 {{ ev.seq }} 号正典事件</div>
                <h3>{{ ev.payload.title }}</h3>
                <p class="v-stage-opening-desc">{{ ev.payload.description || '故事从这一刻开始。' }}</p>
                <div class="v-stage-opening-meta"><span>{{ ev.payload.location }}</span><span>{{ ev.payload.timeLabel }}</span><span>在场：{{ (ev.payload.cast || []).map((c: any) => c.name).join('、') }}</span></div>
              </div>

              <div v-else-if="ev.type === 'player.action'" class="v-stage-event v-stage-player" :data-seq="ev.seq" :data-interject="ev.payload.interject ? '1' : '0'">
                <div class="v-stage-player-head"><span class="v-stage-player-badge">{{ ev.payload.playerName || '旅人' }}</span><span v-if="ev.payload.interject" class="v-stage-tag is-interject">插话</span><span class="mono dim">#{{ ev.seq }}</span></div>
                <p>{{ ev.payload.content }}</p>
              </div>

              <article v-else-if="ev.type === 'beat.narration'" class="v-stage-event v-stage-beat" :class="{ 'is-live': ev.payload.actorId === stage.liveDraft?.actorId }" :data-seq="ev.seq" :data-beat-id="ev.payload.beatId" :data-actor-id="ev.payload.actorId" :data-intent="ev.payload.intent" :data-emotion="ev.payload.emotion">
                <div class="v-stage-beat-avatar" :class="'tone-' + (ev.payload.actorTone || 'paper')"><img v-if="config?.cast.find((c) => c.id === ev.payload.actorId)?.avatar" :src="config?.cast.find((c) => c.id === ev.payload.actorId)?.avatar" alt="" /><span v-else>{{ ev.payload.actorGlyph || ev.payload.actorName?.slice(0, 1) }}</span></div>
                <div class="v-stage-beat-body">
                  <div class="v-stage-beat-head"><strong>{{ ev.payload.actorName }}</strong><span class="v-stage-expression">{{ ev.payload.emotionLabel }}</span><span class="v-stage-beat-intent">{{ intentLabel(ev.payload.intent) }}</span><span class="mono dim">第 {{ ev.payload.tick }} 刻</span></div>
                  <p class="v-stage-beat-text">{{ ev.payload.text }}</p>
                </div>
              </article>

              <div v-else-if="ev.type === 'beat.expression'" class="v-stage-event v-stage-expression-line" :data-seq="ev.seq">
                <span>〔{{ ev.payload.actorName }} 的神情由「{{ ev.payload.previous || '平静' }}」转为「{{ ev.payload.expression }}」〕</span>
              </div>

              <div v-else-if="ev.type === 'time.advanced'" class="v-stage-event v-stage-tick" :data-seq="ev.seq"><span>— 世界时间 · 第 {{ ev.payload.tick }} 刻 —</span></div>

              <div v-else-if="ev.type === 'runtime.paused' || ev.type === 'runtime.resumed' || ev.type === 'runtime.interrupted'" class="v-stage-event v-stage-system" :data-seq="ev.seq" :data-type="ev.type"><span>{{ systemLabel(ev) }}</span></div>

              <div v-else-if="ev.type === 'runtime.error'" class="v-stage-event v-stage-error" :data-seq="ev.seq" role="alert">
                <strong>演出在提交前停住了</strong><p>{{ ev.payload.message }}</p><small>已提交的事件与状态保持不变；修正后可按「{{ status === 'exhausted' ? '新建演出' : '重试' }}」继续。</small>
              </div>

              <div v-else class="v-stage-event v-stage-system" :data-seq="ev.seq"><span>[{{ ev.type }}]</span></div>
            </template>

            <article v-if="stage.liveDraft" class="v-stage-event v-stage-beat v-stage-draft" :data-beat-id="stage.liveDraft.beatId" :data-actor-id="stage.liveDraft.actorId" :data-intent="stage.liveDraft.intent" :data-emotion="stage.liveDraft.emotion" aria-live="polite">
              <div class="v-stage-beat-avatar" :class="'tone-' + (stage.liveDraft.actorTone || draftActor?.tone || 'paper')"><img v-if="draftActor?.avatar" :src="draftActor.avatar" alt="" /><span v-else>{{ stage.liveDraft.actorGlyph || stage.liveDraft.actorName?.slice(0, 1) }}</span></div>
              <div class="v-stage-beat-body">
                <div class="v-stage-beat-head"><strong>{{ stage.liveDraft.actorName }}</strong><span class="v-stage-expression">{{ stage.liveDraft.emotionLabel }}</span><span class="v-stage-beat-intent">{{ intentLabel(stage.liveDraft.intent || '') }}</span><span class="v-stage-live-pill">正在演出</span><span class="mono dim">第 {{ stage.liveDraft.tick }} 刻</span></div>
                <p class="v-stage-beat-text">{{ stage.liveDraft.text }}<span v-if="!stage.liveDraft.text" class="v-stage-typing">…</span><span class="v-stage-cursor" aria-hidden="true">▌</span></p>
                <small class="v-stage-draft-note">仅当前这一拍在流式更新，尚未写入正典事件。</small>
              </div>
            </article>

            <div v-if="!replaying && !stage.liveDraft && status === 'running'" class="v-stage-thinking"><i></i><i></i><i></i><span>角色正在独立决策…</span></div>
          </div>
        </div>

        <div v-if="status === 'error' && stage.runtime.error" class="v-stage-banner is-error" role="alert"><strong>本拍未提交：</strong><span>{{ stage.runtime.error }}</span><button class="btn btn-secondary btn-sm" type="button" data-action="resume-error" @click="control('resume')">重试本拍</button></div>
        <div v-else-if="status === 'exhausted' && stage.runtime.error" class="v-stage-banner is-exhausted" role="status"><strong>硬上限已触发：</strong><span>{{ stage.runtime.error }}</span><button class="btn btn-secondary btn-sm" type="button" @click="openCreate">新建演出</button></div>
        <div v-else-if="status === 'paused'" class="v-stage-banner is-paused" role="status"><strong>演出已暂停。</strong><span>没有未提交的草稿会写入正典；点击「继续」恢复自主推进，或直接在下方写下新的行动。</span></div>

        <footer class="v-stage-composer">
          <div class="v-stage-composer-inner">
            <label class="sr-only" for="stage-input">你的行动、对白或插话</label>
            <textarea id="stage-input" ref="composerEl" v-model="input" class="v-stage-input" rows="2" :disabled="!canInput" :placeholder="replaying ? '回放中不可输入，返回现场后可继续行动' : status === 'exhausted' ? '本会话预算已耗尽，请新建演出' : status === 'running' ? '角色正在演出…输入后可「插话打断」当前未提交的一拍' : '描述你的行动或对白（Enter 发送，Shift+Enter 换行）'" @keydown="onComposerKey"></textarea>
            <div class="v-stage-composer-actions">
              <button class="btn btn-primary btn-sm" type="button" data-action="stage-act" :disabled="!canInput || !input.trim()" @click="sendAct">{{ status === 'running' ? '行动并打断' : status === 'error' ? '重新行动' : '行动' }}</button>
              <button class="btn btn-secondary btn-sm" type="button" data-action="stage-interject" :disabled="!canInterject || !input.trim()" @click="sendInterject">插话打断</button>
              <span class="v-stage-input-hint">Enter 行动 · Shift+Enter 换行<template v-if="stage.liveDraft"> · 草稿 {{ stage.liveDraft.text.length }} 字</template></span>
            </div>
          </div>
        </footer>
      </template>
    </section>

    <aside v-if="debugOpen && active" class="v-stage-backstage" data-testid="stage-backstage" aria-label="后台观察">
      <header><div><strong>后台观察</strong><small>只读 · 调用账本与命令</small></div><button class="icon-btn xs" type="button" @click="debugOpen = false" aria-label="关闭后台">×</button></header>
      <div class="v-stage-debug-section">
        <div class="v-stage-debug-title">会话快照</div>
        <div class="v-stage-debug-grid"><span>状态</span><b class="mono">{{ status }}</b><span>世界刻</span><b class="mono">{{ tickView }}</b><span>已提交拍</span><b class="mono">{{ stage.runtime.beatCount }}</b><span>自主配额</span><b class="mono">{{ stage.runtime.autoBeats }} / {{ config?.runtime.maxAutoBeats }}</b><span>总 tokens</span><b class="mono">{{ usageView.totalTokens }}</b><span>缓存命中</span><b class="mono">{{ usageView.cachedTokens }}</b></div>
      </div>
      <div class="v-stage-debug-section">
        <div class="v-stage-debug-title">模型调用账本 <small>{{ stage.calls.length }} 次</small></div>
        <div v-if="!stage.calls.length" class="foot-note">尚无调用。第一拍会依次记录角色决策与旁白演出。</div>
        <div v-for="c in stage.calls" :key="c.id" class="v-stage-call" :class="'is-' + c.status" :data-role="c.role" :data-model="c.model">
          <div><strong>{{ roleLabel(c.role) }}</strong><span class="mono">{{ c.model }}</span><span class="v-stage-call-status">{{ c.status }}</span></div>
          <small class="mono">{{ c.promptTokens }} 入 / {{ c.completionTokens }} 出 / {{ c.totalTokens }} 总 · {{ c.latencyMs }}ms<template v-if="c.attempt > 1"> · 第 {{ c.attempt }} 次尝试</template></small>
          <small v-if="c.error" class="v-stage-call-error">{{ c.error }}</small>
        </div>
      </div>
      <div class="v-stage-debug-section">
        <div class="v-stage-debug-title">最近命令 <small>{{ stage.commands.length }} 条</small></div>
        <div v-if="!stage.commands.length" class="foot-note">还没有玩家命令。</div>
        <div v-for="c in stage.commands" :key="c.commandId" class="v-stage-debug-command"><span class="mono">{{ c.type }}</span><b :class="'is-' + c.status">{{ c.status }}</b><small v-if="c.error">{{ c.error }}</small></div>
      </div>
      <div class="v-stage-debug-section">
        <div class="v-stage-debug-title">正典事件 <small>{{ stage.events.length }} 条</small></div>
        <div v-for="ev in [...stage.events].reverse().slice(0, 12)" :key="'d-' + ev.seq" class="v-stage-debug-event"><span class="mono">#{{ ev.seq }}</span><span>{{ ev.type }}</span><small class="mono">{{ ev.payload.actorName || ev.payload.actorId || ev.actorId || '' }}</small></div>
      </div>
    </aside>

    <div v-if="createOpen" class="overlay-layer v-stage-modal-layer">
      <div class="overlay-scrim" @click="closeCreate"></div>
      <section class="v-stage-create-dialog" role="dialog" aria-modal="true" aria-label="新建演出">
        <header class="overlay-head"><div><div class="overlay-title">新建演出</div><div class="overlay-sub">单窗口连续场景 · 创建时快照角色卡与世界书，之后的编辑不会影响本场</div></div><button class="icon-btn" type="button" aria-label="关闭新建演出" @click="closeCreate">×</button></header>
        <form class="v-stage-create-form" @submit.prevent="submitCreate">
          <label class="form-row"><span>场次标题 <small>可留空自动生成</small></span><input v-model="form.title" class="input" type="text" name="title" maxlength="100" placeholder="例如：旧港雨夜 · 第一场" autocomplete="off" /></label>
          <div class="form-row"><span>出演角色 <small>选择 1–8 名，按顺序轮换主动拍；每名角色有独立状态与视角</small></span>
            <div v-if="!catalog.characters.length" class="v-stage-empty-cast">角色库为空。请先在「角色库」新建角色或导入角色卡。<button class="btn btn-secondary btn-sm" type="button" @click="closeCreate(); openLibrary()">去角色库</button></div>
            <div v-else class="v-stage-cast-picker">
              <button v-for="c in catalog.characters" :key="c.id" class="v-stage-cast-option" :class="{ selected: form.characterIds.includes(c.id) }" type="button" :data-character-id="c.id" :aria-pressed="form.characterIds.includes(c.id)" @click="toggleCast(c.id)">
                <span class="v-stage-cast-portrait" :class="'tone-' + (c.tone || 'paper')"><img v-if="c.avatar" :src="c.avatar" :alt="c.name" /><span v-else>{{ c.glyph || c.name.slice(0, 1) }}</span></span>
                <span class="v-stage-cast-copy"><strong>{{ c.name }}</strong><small>{{ c.personality || c.description || c.author || '角色卡' }}</small></span>
                <span class="v-stage-cast-check">{{ form.characterIds.includes(c.id) ? '已选' : '选择' }}</span>
              </button>
            </div>
            <small class="v-stage-field-hint">已选 {{ selectedCount }} / 8。第 1 位选择的是第一位行动角色，后续角色按顺序轮换。</small>
          </div>
          <div class="v-stage-form-grid">
            <label class="form-row"><span>场景标题</span><input v-model="form.sceneTitle" class="input" type="text" name="sceneTitle" maxlength="80" /></label>
            <label class="form-row"><span>地点</span><input v-model="form.location" class="input" type="text" name="location" maxlength="80" /></label>
            <label class="form-row"><span>世界时间</span><input v-model="form.timeLabel" class="input" type="text" name="timeLabel" maxlength="40" /></label>
            <label class="form-row"><span>玩家名</span><input v-model="form.playerName" class="input" type="text" name="playerName" maxlength="40" /></label>
          </div>
          <label class="form-row"><span>场景描述 <small>会出现在开场事件与每次模型上下文中</small></span><textarea v-model="form.description" class="textarea" name="sceneDescription" rows="2" maxlength="1200"></textarea></label>
          <label class="form-row"><span>玩家设定 <small>可选</small></span><input v-model="form.playerDescription" class="input" type="text" name="playerDescription" maxlength="1000" placeholder="旅人的身份、外貌或处境" /></label>
          <details class="v-stage-create-extraction" data-stage-extraction open>
            <summary>角色卡字段抓取与世界书规则 <span class="foot-note">· 已启用 {{ enabledFieldCount }}/{{ STAGE_CHARACTER_FIELD_OPTIONS.length }} 个字段 · {{ formLoreSummary }}</span></summary>
            <div class="v-stage-create-extract-body">
              <div class="v-stage-create-extract-group">
                <strong>角色卡字段抓取（作用于本场全部出演角色的快照）</strong>
                <label v-for="f in STAGE_CHARACTER_FIELD_OPTIONS" :key="f.key" :title="f.hint"><input type="checkbox" :data-form-field="f.key" v-model="form.performance.characterFields[f.key]" />{{ f.label }}</label>
              </div>
              <div class="v-stage-create-extract-group">
                <strong>世界书抓取</strong>
                <label><input type="checkbox" data-form-lore="enabled" v-model="form.performance.lore.enabled" />启用世界书注入</label>
                <label v-for="s in STAGE_LORE_SOURCES" :key="s.key" :title="s.hint"><input type="checkbox" :data-form-lore="s.key" v-model="form.performance.lore[s.key]" :disabled="!form.performance.lore.enabled" />{{ s.label }}</label>
              </div>
              <div class="v-stage-create-extract-row">
                <label class="form-row"><span>触发方式</span><select class="select" data-form-lore="triggerMode" v-model="form.performance.lore.triggerMode" :disabled="!form.performance.lore.enabled"><option value="triggered">常驻 + 关键词触发</option><option value="all">全部启用条目</option></select></label>
                <label class="form-row"><span>最多条目数</span><input class="input mono" type="number" min="1" max="200" data-form-lore="maxEntries" v-model.number="form.performance.lore.maxEntries" :disabled="!form.performance.lore.enabled" /></label>
                <label class="form-row"><span>总字符预算</span><input class="input mono" type="number" min="200" max="20000" step="100" data-form-lore="maxChars" v-model.number="form.performance.lore.maxChars" :disabled="!form.performance.lore.enabled" /></label>
                <label class="form-row"><span>单条最大字符</span><input class="input mono" type="number" min="80" max="4000" step="40" data-form-lore="maxEntryChars" v-model.number="form.performance.lore.maxEntryChars" :disabled="!form.performance.lore.enabled" /></label>
                <label class="form-row"><span>扫描最近事件数</span><input class="input mono" type="number" min="0" max="50" data-form-lore="scanRecentEvents" v-model.number="form.performance.lore.scanRecentEvents" :disabled="!form.performance.lore.enabled || form.performance.lore.triggerMode !== 'triggered'" /></label>
              </div>
              <div class="v-stage-lore-preview">{{ formLoreSummary }}。角色卡内置世界书随导入保存在「角色名 · 内嵌世界书」并自动关联角色；关键词条目只在场景、玩家行动、角色台词或最近事件命中时注入，以上配置会随会话创建快照。</div>
            </div>
          </details>
          <div class="v-stage-create-summary"><span class="tag">角色路由快照</span><span>角色决策 · {{ routeLabel('character') }}</span><span>／</span><span>旁白演出 · {{ routeLabel('narrator') }}</span><span class="mono">每轮 ≤{{ settings.stage.runtime.maxAutoBeats }} 拍 · 会话 ≤{{ settings.stage.runtime.maxTokensPerSession }} tok</span></div>
          <footer class="v-stage-create-foot">
            <span class="foot-note">创建后即写入 scene.open 正典事件；不会修改或迁移任何经典对话。</span>
            <div><button class="btn btn-secondary" type="button" @click="closeCreate">取消</button><button class="btn btn-primary" type="submit" data-action="stage-create-submit" :disabled="!selectedCount || stage.loading">{{ stage.loading ? '开场中…' : '拉开序幕' }}</button></div>
          </footer>
        </form>
      </section>
    </div>
  </div>
</template>
