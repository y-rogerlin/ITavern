<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { DEFAULT_STAGE_PACING, useWorldStageStore, type StagePacing } from '../../stores/worldStage';
import { useToastStore } from '../../../../../src/stores/toast';
import { displayStoryTitle } from '../../../../../src/utils/storyTitle';
import RelationshipNetwork from './RelationshipNetwork.vue';
import MemoryVectorGraph from './MemoryVectorGraph.vue';

const props = defineProps<{ open: boolean }>();
const emit = defineEmits<{ close: [] }>();
const show = useWorldStageStore();
const toast = useToastStore();

type BackstageTab = 'pacing' | 'states' | 'timeline' | 'memory' | 'usage';

const tab = ref<BackstageTab>('pacing');
const tabs: ReadonlyArray<{ id: BackstageTab; label: string }> = [
  { id: 'pacing', label: '推进调度' },
  { id: 'states', label: '角色状态' },
  { id: 'timeline', label: '时间线' },
  { id: 'memory', label: '记忆' },
  { id: 'usage', label: '模型用量' },
];

const nowMs = ref(Date.now());
let clockTimer: ReturnType<typeof setInterval> | null = null;
function stopPacingClock() {
  if (clockTimer) { clearInterval(clockTimer); clockTimer = null; }
}
function startPacingClock() {
  nowMs.value = Date.now();
  if (!clockTimer) clockTimer = setInterval(() => { nowMs.value = Date.now(); }, 250);
}
onBeforeUnmount(stopPacingClock);

watch([() => props.open, () => show.activeId], async ([o], old) => {
  const wasOpen = Boolean(old?.[0]);
  if (o) {
    if (!wasOpen) { tab.value = 'pacing'; startPacingClock(); }
    await show.refreshAllExtras();
  } else {
    stopPacingClock();
  }
}, { immediate: true });

const TIMELINE_LIMIT = 80;
const MEMORY_LIMIT = 60;
const CALL_LIMIT = 80;
const ACTOR_CHANGE_LIMIT = 4;
const ACTOR_RELATION_LIMIT = 12;
const MEMORY_GRAPH_LIMIT = 240;

const REL_DIMENSION_LABELS: Record<string, string> = { affinity: '好感', trust: '信任', tension: '紧张', respect: '尊重' };
const REL_DIMENSIONS = ['affinity', 'trust', 'tension', 'respect'];
const REL_DIM_META = REL_DIMENSIONS.map((key) => ({ key, label: REL_DIMENSION_LABELS[key] }));
const ACTOR_CHANGE_TYPES: ReadonlySet<string> = new Set(['character.acted', 'character.moved', 'character.action_failed', 'character.emotion_changed', 'relationship.changed']);

const EVENT_LABELS: Record<string, string> = {
  'character.acted': '角色行动',
  'character.moved': '位置变化',
  'character.action_failed': '行动受阻',
  'character.emotion_changed': '神情变化',
  'relationship.changed': '关系变化',
  'world.environment_changed': '环境变化',
  'plot.changed': '剧情线索',
  'narrative.committed': '旁白续写',
  'director.intervention': '导演介入',
  'schedule.fired': '日程触发',
  'runtime.error': '运行错误',
  'runtime.interrupted': '中断',
  'player.action': '玩家行动',
  'scene.open': '开场',
  'time.advanced': '时间推进',
  'runtime.paused': '运行暂停',
  'runtime.resumed': '继续运行',
  'runtime.notice': '运行提示',
  'schedule.created': '日程创建',
  'faction.reputation_changed': '阵营声望',
  'faction.membership_changed': '阵营变动',
};

const ENV_KEYS = ['date', 'time', 'location', 'weather', 'lighting', 'ambient', 'label'];
const ENV_FIELD_LABELS: Record<string, string> = { date: '日期', time: '时间', location: '地点', weather: '天气', lighting: '光线', ambient: '氛围', label: '时刻' };
const ENV_LABEL_FIELDS = new Set(['date', 'time', 'location', 'weather', 'lighting', 'ambient', 'label']);

const SPECIAL_ACTOR_NAMES: Record<string, string> = { narrator: '旁白', director: '导演', world: '世界', runtime: '运行时', system: '系统' };
const INTERRUPT_REASON_LABELS: Record<string, string> = { skip: '玩家跳过当前一拍', server_restart: '服务重启导致中断' };
const PLOT_STATUS_LABELS: Record<string, string> = { open: '待展开', active: '推进中', resolved: '已解决', failed: '已失败' };
const USAGE_GROUP_DEFS: ReadonlyArray<{ key: string; label: string }> = [
  { key: 'byRole', label: '按角色分工' },
  { key: 'byModel', label: '按模型' },
  { key: 'byActor', label: '按成员' },
];

const FALLBACK_TEXT_KEYS = ['message', 'action', 'description', 'content', 'title', 'summary', 'note', 'text', 'target', 'expression', 'emotion', 'location', 'reason', 'status', 'kind', 'code', 'name'];
const SENSITIVE_KEY_PATTERN = /reasoning|thinking|thought|analysis|prompt|message|request|response|secret|private|hidden|raw|stack|debug|chain/i;

function scalar(value: any): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  if (typeof value === 'boolean') return String(value);
  return '';
}

function clip(value: any, max = 160): string {
  const raw = typeof value === 'string' ? value : scalar(value);
  const flat = raw.replace(/\s+/g, ' ').trim();
  if (!flat) return '';
  return flat.length > max ? `${flat.slice(0, Math.max(1, max - 1))}…` : flat;
}

function toCount(value: any): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function fmtNumber(value: any): string {
  const n = Number(value);
  if (!Number.isFinite(n)) return '0';
  const rounded = Number(n.toFixed(2));
  return String(Object.is(rounded, -0) ? 0 : rounded);
}

function fmtDelta(value: any): string {
  const n = Number(value);
  if (!Number.isFinite(n)) return '0';
  const rounded = Number(n.toFixed(2));
  if (rounded === 0) return '0';
  return rounded > 0 ? `+${rounded}` : String(rounded);
}

function fmtMetric(value: any): string {
  if (value === null || value === undefined || value === '') return '—';
  const n = Number(value);
  return Number.isFinite(n) ? String(Number(n.toFixed(4))) : (scalar(value) || '—');
}

function seqNumber(ev: any): number {
  const n = Number(ev?.seq);
  return Number.isFinite(n) ? n : 0;
}

function placeName(value: any): string {
  const key = scalar(value);
  if (!key) return '';
  const locations = show.world?.locations;
  if (Array.isArray(locations)) {
    const hit = locations.find((item: any) => typeof item === 'string' ? item === key : scalar(item?.id) === key);
    if (typeof hit === 'string') return hit;
    const name = scalar(hit?.name);
    if (name) return name;
  } else if (locations && typeof locations === 'object') {
    const hit = locations[key];
    if (typeof hit === 'string' && hit.trim()) return hit.trim();
    const name = scalar(hit?.name);
    if (name) return name;
  }
  return key;
}

function actorName(value: any): string {
  const id = scalar(value);
  if (!id) return '—';
  let name = '';
  const characters = show.world?.characters;
  if (Array.isArray(characters)) {
    const hit = characters.find((item: any) => scalar(item?.id) === id);
    if (hit) name = scalar(hit.name);
  } else if (characters && typeof characters === 'object') {
    const hit = characters[id];
    if (typeof hit === 'string') name = hit.trim();
    else if (hit) name = scalar(hit.name);
  }
  if (!name) {
    const cast = show.detail?.config?.cast;
    if (Array.isArray(cast)) {
      const hit = cast.find((item: any) => scalar(item?.id) === id);
      if (hit) name = scalar(hit.name);
    }
  }
  if (!name && id === 'player') name = scalar(show.detail?.config?.player?.name) || scalar(show.world?.player?.name) || scalar(show.detail?.player?.name);
  if (!name) name = SPECIAL_ACTOR_NAMES[id] || id;
  return name;
}

function environmentValue(key: string, value: any): string {
  const text = scalar(value);
  if (!text) return '';
  if (key === 'location') return placeName(text);
  return text;
}

function eventLabel(type: any): string {
  const key = scalar(type);
  return EVENT_LABELS[key] || key || '事件';
}

function eventTick(ev: any): string {
  const value = ev?.worldTick ?? ev?.payload?.tick;
  return value === null || value === undefined || value === '' ? '—' : String(value);
}

function eventActorName(ev: any): string {
  const payload = ev?.payload && typeof ev.payload === 'object' ? ev.payload : {};
  return scalar(payload.actorName) || scalar(payload.characterName) || actorName(ev?.actorId);
}

function relationDeltas(payload: any): Array<[string, number]> {
  const entries: Array<[string, number]> = [];
  const dims = payload?.dimensions && typeof payload.dimensions === 'object' && !Array.isArray(payload.dimensions) ? payload.dimensions : {};
  for (const [key, value] of Object.entries(dims)) {
    if (typeof value === 'number' && Number.isFinite(value)) entries.push([key, value]);
  }
  if (!entries.length) {
    for (const key of REL_DIMENSIONS) {
      const value = payload?.[key];
      if (typeof value === 'number' && Number.isFinite(value)) entries.push([key, value]);
    }
  }
  return entries;
}

function relationshipSummary(payload: any): string {
  const fromRaw = scalar(payload?.from);
  const toRaw = scalar(payload?.to);
  let out = fromRaw || toRaw ? `${fromRaw ? actorName(fromRaw) : '—'} → ${toRaw ? actorName(toRaw) : '—'}` : '';
  const deltas = relationDeltas(payload).map(([key, value]) => `${REL_DIMENSION_LABELS[key] || key} ${fmtDelta(value)}`).join('、');
  if (deltas) out += `${out ? '：' : ''}${deltas}`;
  const reason = scalar(payload?.reason);
  if (reason) out += `${out ? ' ' : ''}（${reason}）`;
  return out;
}

function environmentChangesSummary(payload: any): string {
  const changes = payload?.changes && typeof payload.changes === 'object' && !Array.isArray(payload.changes) ? payload.changes : {};
  const parts: string[] = [];
  for (const [key, value] of Object.entries(changes)) {
    const text = ENV_LABEL_FIELDS.has(key) && key === 'location' ? placeName(value) : scalar(value);
    if (!text) continue;
    parts.push(`${ENV_FIELD_LABELS[key] || key}→${text}`);
  }
  let out = parts.join('；');
  const reason = scalar(payload?.reason);
  if (reason) out = out ? `${out}（${reason}）` : reason;
  return out;
}

function sanitizePublic(value: any, depth = 0): any {
  if (depth > 3) return undefined;
  if (typeof value === 'string') return value.length > 160 ? value.slice(0, 160) : value;
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value;
  if (Array.isArray(value)) {
    const items: any[] = [];
    for (const item of value.slice(0, 12)) {
      const clean = sanitizePublic(item, depth + 1);
      if (clean !== undefined) items.push(clean);
    }
    return items;
  }
  if (value && typeof value === 'object') {
    const out: Record<string, any> = {};
    let count = 0;
    for (const [key, item] of Object.entries(value)) {
      if (SENSITIVE_KEY_PATTERN.test(key)) continue;
      const clean = sanitizePublic(item, depth + 1);
      if (clean === undefined) continue;
      out[key] = clean;
      count += 1;
      if (count >= 16) break;
    }
    return out;
  }
  return undefined;
}

function fallbackSummary(payload: any): string {
  for (const key of FALLBACK_TEXT_KEYS) {
    const text = scalar(payload?.[key]);
    if (text) return text;
  }
  try {
    const clean = sanitizePublic(payload);
    const json = JSON.stringify(clean);
    if (json && json !== '{}' && json !== '[]' && json !== 'null') return clip(json, 160);
  } catch { /* ignore unserializable payloads */ }
  return '';
}

function summarizeEvent(ev: any, max = 220): string {
  if (!ev || typeof ev !== 'object') return '无更多公开详情';
  const payload = ev.payload && typeof ev.payload === 'object' ? ev.payload : {};
  const type = scalar(ev.type);
  let out = '';
  switch (type) {
    case 'relationship.changed':
      out = relationshipSummary(payload);
      break;
    case 'character.moved': {
      const from = placeName(payload.from);
      const to = placeName(payload.to);
      const action = scalar(payload.action);
      const route = from && to ? `${from} → ${to}` : to ? `前往 ${to}` : from ? `离开 ${from}` : '';
      out = route && action ? `${route} · ${action}` : (route || action);
      break;
    }
    case 'character.acted': {
      const action = scalar(payload.action);
      const dialogue = scalar(payload.dialogue);
      if (action && dialogue && action !== dialogue) out = `${action} · 「${dialogue}」`;
      else if (action) out = action;
      else if (dialogue) out = `「${dialogue}」`;
      else out = scalar(payload.intent) ? `意图：${scalar(payload.intent)}` : '';
      break;
    }
    case 'character.action_failed': {
      const attempt = scalar(payload.action) || scalar(payload.intent);
      const reason = scalar(payload.reason);
      if (attempt && reason) out = `${attempt} 未成行：${reason}`;
      else if (attempt) out = `${attempt} 未成行`;
      else if (reason) out = `行动受阻：${reason}`;
      break;
    }
    case 'character.emotion_changed': {
      const expression = scalar(payload.expression);
      const emotion = scalar(payload.emotion);
      out = expression && emotion && expression !== emotion ? `${expression}（${emotion}）` : (expression || emotion);
      break;
    }
    case 'world.environment_changed':
      out = environmentChangesSummary(payload);
      break;
    case 'plot.changed': {
      const title = scalar(payload.title) || scalar(payload.plotId);
      const bits: string[] = [];
      if (title) bits.push(`《${title}》`);
      const status = scalar(payload.status);
      if (status) bits.push(`状态 ${PLOT_STATUS_LABELS[status] || status}`);
      const delta = Number(payload.progressDelta);
      if (Number.isFinite(delta) && delta !== 0) bits.push(`进度 ${fmtDelta(delta)}`);
      const note = scalar(payload.note);
      if (note) bits.push(note);
      out = bits.join(' · ');
      break;
    }
    case 'narrative.committed':
      out = scalar(payload.text);
      break;
    case 'director.intervention': {
      const kind = scalar(payload.kind);
      const kindLabel = kind === 'environment' ? '环境' : kind === 'plot' ? '剧情' : kind;
      const summary = scalar(payload.summary);
      out = summary ? `${kindLabel ? `${kindLabel}干预：` : ''}${summary}` : (kindLabel ? `${kindLabel}干预` : '');
      break;
    }
    case 'schedule.fired': {
      const scheduleId = scalar(payload.scheduleId);
      const kind = scalar(payload.kind);
      const kindLabel = kind === 'environment' ? '环境' : kind === 'plot' ? '剧情' : kind;
      out = [scheduleId ? `日程 ${scheduleId}` : '日程触发', kindLabel].filter(Boolean).join(' · ');
      break;
    }
    case 'runtime.error':
      out = scalar(payload.message) || scalar(payload.reason) || scalar(payload.code);
      break;
    case 'runtime.interrupted': {
      const reason = scalar(payload.reason);
      out = scalar(payload.message) || INTERRUPT_REASON_LABELS[reason] || reason;
      break;
    }
    case 'runtime.paused': {
      const by = scalar(payload.by);
      out = scalar(payload.message) || scalar(payload.reason) || (by ? `由 ${actorName(by)} 暂停` : '已暂停');
      break;
    }
    case 'runtime.resumed': {
      const by = scalar(payload.by);
      out = scalar(payload.message) || scalar(payload.reason) || (by ? `由 ${actorName(by)} 恢复` : '已恢复');
      break;
    }
    case 'runtime.notice':
      out = scalar(payload.message) || scalar(payload.reason) || '运行提示';
      break;
    case 'time.advanced':
      out = `推进至第 ${payload.tick ?? payload.worldTick ?? '—'} 刻`;
      break;
    case 'player.action':
      out = scalar(payload.content) || scalar(payload.message);
      break;
    case 'scene.open':
      out = [scalar(payload.title), scalar(payload.description)].filter(Boolean).join(' · ');
      break;
    default:
      out = '';
  }
  if (!out) out = fallbackSummary(payload);
  out = clip(out, max);
  return out || '无更多公开详情';
}

const environmentItems = computed(() => {
  const env = show.world?.environment;
  if (!env || typeof env !== 'object' || Array.isArray(env)) return [];
  const items: Array<{ key: string; label: string; value: string }> = [];
  for (const key of ENV_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(env, key)) continue;
    const value = environmentValue(key, env[key]);
    if (value) items.push({ key, label: ENV_FIELD_LABELS[key] || key, value });
  }
  return items;
});

function isActorChangeEvent(ev: any, actorId: string): boolean {
  if (!actorId || !ev || typeof ev !== 'object' || !ACTOR_CHANGE_TYPES.has(ev.type)) return false;
  const payload = ev.payload && typeof ev.payload === 'object' ? ev.payload : {};
  if (ev.type === 'relationship.changed') return scalar(payload.from) === actorId || scalar(payload.to) === actorId;
  return scalar(ev.actorId) === actorId || scalar(payload.actorId) === actorId || scalar(payload.characterId) === actorId;
}

function actorRelations(actorId: string) {
  const all = Array.isArray(show.relationships) ? show.relationships : [];
  const rows = all.filter((rel: any) => {
    if (!rel || typeof rel !== 'object') return false;
    const from = scalar(rel.from);
    const to = scalar(rel.to);
    if (from !== actorId && to !== actorId) return false;
    if (toCount(rel.updatedSeq) > 0) return true;
    return REL_DIMENSIONS.some((dim) => Number.isFinite(Number(rel[dim])) && Number(rel[dim]) !== 0);
  }).map((rel: any) => {
    const from = scalar(rel.from);
    const to = scalar(rel.to);
    const outgoing = from === actorId;
    const magnitude = REL_DIMENSIONS.reduce((sum, dim) => sum + Math.abs(toCount(rel[dim])), 0);
    return {
      key: `${from}->${to}`,
      from,
      to,
      outgoing,
      peer: actorName(outgoing ? to : from),
      affinity: rel.affinity,
      trust: rel.trust,
      tension: rel.tension,
      respect: rel.respect,
      updatedSeq: toCount(rel.updatedSeq),
      magnitude,
    };
  });
  rows.sort((a: any, b: any) => b.updatedSeq - a.updatedSeq || b.magnitude - a.magnitude);
  return { rows: rows.slice(0, ACTOR_RELATION_LIMIT), total: rows.length };
}

function actorGlyph(actor: any): string {
  const label = scalar(actor?.name) || scalar(actor?.id) || '?';
  return Array.from(label)[0]?.toUpperCase() || '?';
}

function actorStatus(actor: any, tick: number): string {
  const raw = scalar(actor?.status);
  if (raw) return raw;
  if (actor?.active === false) return '停用';
  return toCount(actor?.busyUntilTick) > tick ? '忙碌' : '待命';
}

const fallbackCastActors = computed<any[]>(() => {
  const cast = show.detail?.config?.cast;
  if (!Array.isArray(cast)) return [];
  const actors: any[] = [];
  for (const item of cast) {
    if (!item || typeof item !== 'object' || !scalar(item.id)) continue;
    actors.push({ id: scalar(item.id), name: scalar(item.name) || scalar(item.id), expression: '平静', status: '', goal: '' });
  }
  return actors;
});

const actorStates = computed(() => {
  const liveActors = Array.isArray(show.worldCharacters) ? show.worldCharacters.filter((actor: any) => actor && typeof actor === 'object' && scalar(actor.id)) : [];
  const actors = liveActors.length ? liveActors : fallbackCastActors.value;
  const events = Array.isArray(show.events) ? show.events : [];
  const tick = toCount(show.runtime?.tick);
  return actors.map((actor: any) => {
    const id = scalar(actor.id);
    const changes = events.filter((ev: any) => isActorChangeEvent(ev, id)).sort((a: any, b: any) => seqNumber(b) - seqNumber(a)).slice(0, ACTOR_CHANGE_LIMIT);
    const relations = actorRelations(id);
    const goal = scalar(actor.goal);
    return {
      actor,
      id,
      glyph: actorGlyph(actor),
      name: scalar(actor.name) || id,
      location: placeName(actor.location) || '位置未知',
      mood: scalar(actor.expression) || scalar(actor.emotion) || '—',
      status: actorStatus(actor, tick),
      goal: goal || scalar(actor.lastAction) || '尚无行动',
      goalLabel: goal ? '目标' : '行动',
      busy: toCount(actor.busyUntilTick) > tick,
      changes,
      relations: relations.rows,
      relationTotal: relations.total,
    };
  });
});

const networkActors = computed<any[]>(() => (Array.isArray(show.worldCharacters) ? show.worldCharacters : []).filter((actor: any) => actor && typeof actor === 'object' && scalar(actor.id) && !actor.isPlayer));

const networkPlayer = computed<any | null>(() => {
  const characters = show.world?.characters;
  if (!characters || typeof characters !== 'object') return null;
  const list: any[] = Array.isArray(characters) ? characters : Object.values(characters);
  const raw = list.find((item: any) => item && typeof item === 'object' && (item.isPlayer || scalar(item.id) === 'player'));
  if (!raw) return null;
  const playerConfig = show.detail?.config?.player && typeof show.detail.config.player === 'object' ? show.detail.config.player : {};
  const name = scalar(playerConfig.name) || scalar(raw.name) || scalar(show.world?.player?.name) || '你';
  return { ...raw, id: scalar(raw.id) || 'player', name };
});

const relationshipNodeCount = computed(() => networkActors.value.length + (networkPlayer.value ? 1 : 0));
const selectedActorId = ref<string | null>(null);

function actorDetailRow(actor: any, id: string) {
  const events = Array.isArray(show.events) ? show.events : [];
  const tick = toCount(show.runtime?.tick);
  const changes = events.filter((ev: any) => isActorChangeEvent(ev, id)).sort((a: any, b: any) => seqNumber(b) - seqNumber(a)).slice(0, ACTOR_CHANGE_LIMIT);
  const relations = actorRelations(id);
  const goal = scalar(actor?.goal);
  return {
    actor,
    id,
    glyph: actorGlyph(actor),
    name: scalar(actor?.name) || id,
    location: placeName(actor?.location) || '位置未知',
    mood: scalar(actor?.expression) || scalar(actor?.emotion) || '—',
    status: actorStatus(actor, tick),
    goal: goal || scalar(actor?.lastAction) || '尚无行动',
    goalLabel: goal ? '目标' : '行动',
    busy: toCount(actor?.busyUntilTick) > tick,
    changes,
    relations: relations.rows,
    relationTotal: relations.total,
  };
}

const selectedDetail = computed<any | null>(() => {
  const id = selectedActorId.value;
  if (!id) return null;
  const actorRow = actorStates.value.find((row: any) => row.id === id);
  if (actorRow) return { ...actorRow, isPlayer: false, description: '' };
  const player = networkPlayer.value;
  if (!player || player.id !== id) return null;
  const playerConfig = show.detail?.config?.player && typeof show.detail.config.player === 'object' ? show.detail.config.player : {};
  return {
    ...actorDetailRow(player, id),
    isPlayer: true,
    description: scalar(player.description) || scalar(playerConfig.description) || scalar(show.detail?.player?.description) || '',
  };
});

const sceneOverview = computed(() => {
  const config = show.detail?.config && typeof show.detail.config === 'object' ? show.detail.config : {};
  const base = config.scene && typeof config.scene === 'object' ? config.scene : {};
  const tree = config.worldTree && typeof config.worldTree === 'object' ? config.worldTree : {};
  let opened: any = null;
  const events = Array.isArray(show.events) ? show.events : [];
  for (const ev of events) {
    if (ev?.type === 'scene.open' && ev.payload && typeof ev.payload === 'object') opened = ev.payload;
  }
  const location = scalar(base.location);
  const rawTitle = scalar(base.title) || scalar(opened?.title);
  const title = displayStoryTitle(rawTitle);
  return {
    title,
    description: scalar(base.description) || scalar(opened?.description),
    location,
    timeLabel: scalar(base.timeLabel),
    sourceName: scalar(tree.name) || scalar(opened?.worldTree?.name),
    participants: actorStates.value.length,
  };
});

const timelineAll = computed<any[]>(() => Array.isArray(show.timeline) ? show.timeline.filter((ev: any) => ev && typeof ev === 'object') : []);
const timelineNewest = computed<any[]>(() => [...timelineAll.value].sort((a: any, b: any) => seqNumber(b) - seqNumber(a)).slice(0, TIMELINE_LIMIT));
const timelineTruncated = computed(() => timelineAll.value.length > timelineNewest.value.length);

function memoryTypeLabel(value: any): string {
  const map: Record<string, string> = { fact: '事实', character_belief: '角色认知', speculation: '推测', rumor: '传闻' };
  const key = scalar(value);
  return map[key] || key || '—';
}

function ownerName(m: any): string {
  return scalar(m?.ownerId) ? actorName(m.ownerId) : '—';
}

function knownByText(m: any): string {
  const raw = Array.isArray(m?.knownBy) ? m.knownBy : [];
  if (!raw.length) return '—';
  return raw.map((id: any) => actorName(id)).join('、');
}

const memoryAll = computed<any[]>(() => Array.isArray(show.memory?.items) ? show.memory.items.filter((m: any) => m && typeof m === 'object') : []);
const memoryItems = computed<any[]>(() => {
  const rows = [...memoryAll.value];
  if (rows.some((m: any) => Number.isFinite(Number(m.tick)))) rows.sort((a: any, b: any) => toCount(b.tick) - toCount(a.tick));
  return rows.slice(0, MEMORY_LIMIT);
});
const memoryTruncated = computed(() => memoryAll.value.length > memoryItems.value.length);
const memoryTotal = computed(() => {
  const total = Number(show.memory?.stats?.total);
  return Number.isFinite(total) && total >= 0 ? total : memoryAll.value.length;
});
const memoryTypeCounts = computed<Array<{ key: string; count: number }>>(() => {
  const rows: Array<{ key: string; count: number }> = [];
  const byType = show.memory?.stats?.byType;
  if (byType && typeof byType === 'object' && !Array.isArray(byType)) {
    for (const [key, value] of Object.entries(byType)) {
      const count = Number(value);
      if (Number.isFinite(count)) rows.push({ key, count });
    }
  }
  if (!rows.length && memoryAll.value.length) {
    const counts: Record<string, number> = {};
    for (const m of memoryAll.value) {
      const key = scalar(m.memoryType) || 'unknown';
      counts[key] = (counts[key] || 0) + 1;
    }
    for (const [key, count] of Object.entries(counts)) rows.push({ key, count });
  }
  return rows;
});

const memoryThreshold = ref(0.55);
const selectedMemoryId = ref<string | null>(null);
const memoryRebuilding = ref(false);
const memoryEmbeddingToggling = ref(false);

const memoryGraph = computed<any | null>(() => (show.memoryGraph && typeof show.memoryGraph === 'object' ? show.memoryGraph : null));
const memoryGraphMode = computed<'vector' | 'keyword'>(() => (memoryGraph.value?.mode === 'vector' ? 'vector' : 'keyword'));
const memoryGraphEmbedding = computed(() => {
  const raw = memoryGraph.value?.embedding && typeof memoryGraph.value.embedding === 'object' ? memoryGraph.value.embedding : {};
  return {
    configured: Boolean(raw.configured),
    paused: Boolean(raw.paused),
    model: scalar(raw.model),
    dimensions: toCount(raw.dimensions),
    done: toCount(raw.done),
    pending: toCount(raw.pending),
    failed: toCount(raw.failed),
    skipped: toCount(raw.skipped),
    total: toCount(raw.total),
  };
});
const memoryGraphStats = computed(() => {
  const stats = memoryGraph.value?.stats && typeof memoryGraph.value.stats === 'object' ? memoryGraph.value.stats : {};
  const nodes = Array.isArray(memoryGraph.value?.nodes) ? memoryGraph.value.nodes.length : 0;
  const edges = Array.isArray(memoryGraph.value?.edges) ? memoryGraph.value.edges.length : 0;
  const totalRaw = Number(stats.total);
  return {
    nodes: stats.nodes !== undefined && Number.isFinite(Number(stats.nodes)) ? toCount(stats.nodes) : nodes,
    edges: stats.edges !== undefined && Number.isFinite(Number(stats.edges)) ? toCount(stats.edges) : edges,
    total: Number.isFinite(totalRaw) && totalRaw >= 0 ? totalRaw : memoryTotal.value,
    visibleVectorNodes: toCount(stats.visibleVectorNodes),
    keywordOnlyNodes: toCount(stats.keywordOnlyNodes),
  };
});
const memoryGraphTotal = computed(() => (memoryGraph.value ? memoryGraphStats.value.total : memoryTotal.value));
const memoryGraphTypeCounts = computed<Array<{ key: string; count: number; label: string }>>(() => {
  const byType = memoryGraph.value?.stats?.byType;
  if (byType && typeof byType === 'object' && !Array.isArray(byType)) {
    const rows: Array<{ key: string; count: number; label: string }> = [];
    for (const [key, value] of Object.entries(byType)) {
      const count = Number(value);
      if (Number.isFinite(count)) rows.push({ key, count, label: memoryTypeLabel(key) });
    }
    if (rows.length) return rows;
  }
  return memoryTypeCounts.value.map((row) => ({ ...row, label: memoryTypeLabel(row.key) }));
});

const memoryGraphFallbackNote = computed(() => {
  if (!memoryGraph.value) return '';
  if (memoryGraphMode.value === 'vector') return memoryGraphEmbedding.value.pending > 0 ? '真实向量已参与构图；待补算或降级的记忆以虚线外圈标记。' : '';
  const reason = scalar(memoryGraph.value?.fallbackReason);
  if (reason === 'embedding_not_configured') return '尚未配置嵌入模型，当前连线仅表示关键词共现，不代表语义相似度。';
  if (reason === 'no_vectors') return '还没有可用的真实向量，当前连线仅表示关键词共现，不代表语义相似度。';
  return '当前未使用真实向量，连线仅表示关键词共现，不代表语义相似度。';
});

const memoryEmbeddingActionLabel = computed(() => {
  if (memoryEmbeddingToggling.value) return '处理中…';
  if (!memoryGraph.value) return '暂停补算';
  if (!memoryGraphEmbedding.value.configured) return '未配置嵌入模型';
  return memoryGraphEmbedding.value.paused ? '继续补算' : '暂停补算';
});

const selectedMemory = computed<any | null>(() => {
  const id = selectedMemoryId.value;
  if (!id) return null;
  const rawNodes = memoryGraph.value?.nodes;
  if (!Array.isArray(rawNodes)) return null;
  const node = rawNodes.find((item: any) => item && scalar(item.id) === id);
  if (!node) return null;
  const hasEmbedding = Boolean(node.hasEmbedding);
  const degraded = Boolean(node.degraded);
  let embeddingLabel = '尚无向量';
  if (hasEmbedding) embeddingLabel = degraded ? '已有真实向量 · 降级使用' : '已有真实向量';
  else if (memoryGraphMode.value === 'keyword') embeddingLabel = '尚无向量 · 仅参与关键词共现';
  else embeddingLabel = '尚无向量 · 待补算';
  return {
    ...node,
    typeLabel: memoryTypeLabel(node.memoryType),
    ownerLabel: ownerName(node),
    embeddingLabel,
    statusLabel: scalar(node.status) || '—',
    confirmedLabel: node.confirmed ? '已确认' : '未确认',
    tickLabel: node.tick !== null && node.tick !== undefined && scalar(node.tick) !== '' ? String(node.tick) : '—',
    degreeLabel: String(toCount(node.degree)),
  };
});

watch(() => show.activeId, () => {
  selectedActorId.value = null;
  selectedMemoryId.value = null;
  memoryThreshold.value = 0.55;
});

watch(
  () => [props.open, tab.value, show.activeId] as const,
  ([isOpen, activeTab, sid]) => {
    if (isOpen && activeTab === 'memory' && sid) void show.refreshMemoryGraph(sid, memoryThreshold.value, MEMORY_GRAPH_LIMIT);
  },
  { immediate: true },
);

async function onMemoryThresholdChange() {
  const sid = show.activeId;
  if (!sid || !props.open || tab.value !== 'memory') return;
  await show.refreshMemoryGraph(sid, Number(memoryThreshold.value), MEMORY_GRAPH_LIMIT);
}

async function rebuildMemoryGraph() {
  if (memoryRebuilding.value || !show.activeId) return;
  const sid = show.activeId;
  const wasPaused = memoryGraphEmbedding.value.paused;
  memoryRebuilding.value = true;
  try {
    await show.reindexMemory();
    if (show.activeId !== sid) return;
    toast.notify(wasPaused ? '已提交向量重建；后台补算当前已暂停' : '已提交向量重建', { kind: 'ok' });
  } catch (err) {
    toast.notify('重建向量失败：' + pacingErrorText(err), { kind: 'error' });
  } finally {
    memoryRebuilding.value = false;
  }
}

async function toggleMemoryEmbedding() {
  if (memoryEmbeddingToggling.value || !show.activeId || !memoryGraphEmbedding.value.configured) return;
  const sid = show.activeId;
  const nextPaused = !memoryGraphEmbedding.value.paused;
  memoryEmbeddingToggling.value = true;
  try {
    await show.toggleMemoryEmbeddingPaused(nextPaused);
    if (show.activeId !== sid) return;
    toast.notify(nextPaused ? '已暂停后台向量补算' : '已继续后台向量补算', { kind: 'ok' });
  } catch (err) {
    toast.notify((nextPaused ? '暂停' : '继续') + '补算失败：' + pacingErrorText(err), { kind: 'error' });
  } finally {
    memoryEmbeddingToggling.value = false;
  }
}

const rawCalls = computed<any[]>(() => Array.isArray(show.calls) ? show.calls.filter((c: any) => c && typeof c === 'object') : []);
const callsNewest = computed<any[]>(() => {
  const rows = [...rawCalls.value];
  if (rows.some((c: any) => scalar(c.createdAt))) rows.sort((a: any, b: any) => scalar(b.createdAt).localeCompare(scalar(a.createdAt)));
  return rows.slice(0, CALL_LIMIT);
});
const callsTruncated = computed(() => rawCalls.value.length > callsNewest.value.length);

const usageTotals = computed(() => {
  const totals = show.costs && typeof show.costs === 'object' && show.costs.totals && typeof show.costs.totals === 'object' ? show.costs.totals : {};
  const usage = show.runtime?.usage && typeof show.runtime.usage === 'object' ? show.runtime.usage : {};
  return {
    calls: toCount(totals.calls),
    ok: toCount(totals.ok),
    error: toCount(totals.error),
    cancelled: toCount(totals.cancelled),
    totalTokens: toCount(totals.totalTokens ?? usage.totalTokens),
    promptTokens: toCount(totals.promptTokens ?? usage.promptTokens),
    completionTokens: toCount(totals.completionTokens ?? usage.completionTokens),
    cachedTokens: toCount(totals.cachedTokens ?? usage.cachedTokens),
    latencyMs: toCount(totals.latencyMs ?? usage.latencyMs),
  };
});

const usageMetrics = computed(() => {
  const totals = usageTotals.value;
  return [
    { key: 'calls', label: '调用次数', value: totals.calls, suffix: '' },
    { key: 'ok', label: '成功', value: totals.ok, suffix: '' },
    { key: 'error', label: '错误', value: totals.error, suffix: '' },
    { key: 'cancelled', label: '取消', value: totals.cancelled, suffix: '' },
    { key: 'totalTokens', label: '总 tokens', value: totals.totalTokens, suffix: '' },
    { key: 'promptTokens', label: 'Prompt tokens', value: totals.promptTokens, suffix: '' },
    { key: 'completionTokens', label: 'Completion tokens', value: totals.completionTokens, suffix: '' },
    { key: 'cachedTokens', label: 'Cached tokens', value: totals.cachedTokens, suffix: '' },
    { key: 'latencyMs', label: '总延迟', value: totals.latencyMs, suffix: 'ms' },
  ];
});

const pricingNote = computed(() => scalar(show.costs?.pricing?.note) || '账本只记录用量；金额未内置供应商单价。');

const usageGroups = computed(() => {
  const costs = show.costs;
  if (!costs || typeof costs !== 'object') return [];
  const groups: Array<{ key: string; label: string; rows: Array<{ key: string; name: string; calls: number; totalTokens: number; latencyMs: number }> }> = [];
  for (const def of USAGE_GROUP_DEFS) {
    const bucket = (costs as any)[def.key];
    if (!bucket || typeof bucket !== 'object' || Array.isArray(bucket)) continue;
    const rows: Array<{ key: string; name: string; calls: number; totalTokens: number; latencyMs: number }> = [];
    for (const [rawKey, value] of Object.entries(bucket)) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
      const calls = Number((value as any).calls);
      const totalTokens = Number((value as any).totalTokens);
      const latencyMs = Number((value as any).latencyMs);
      if (![calls, totalTokens, latencyMs].some((n) => Number.isFinite(n))) continue;
      rows.push({
        key: rawKey,
        name: def.key === 'byActor' ? actorName(rawKey) : (rawKey || '—'),
        calls: Number.isFinite(calls) ? calls : 0,
        totalTokens: Number.isFinite(totalTokens) ? totalTokens : 0,
        latencyMs: Number.isFinite(latencyMs) ? latencyMs : 0,
      });
    }
    if (rows.length) groups.push({ key: def.key, label: def.label, rows: rows.slice(0, 12) });
  }
  return groups;
});

function callStatusClass(status: any): string {
  const value = scalar(status);
  if (value === 'ok') return 'is-ok';
  if (value === 'error') return 'is-error';
  if (value === 'cancelled') return 'is-cancelled';
  return '';
}

const tabCounts = computed<Record<BackstageTab, number | string>>(() => ({
  pacing: pacing.value.auto ? '自动' : '手动',
  states: actorStates.value.length,
  timeline: timelineAll.value.length,
  memory: memoryTotal.value,
  usage: show.costs && typeof show.costs === 'object' && show.costs.totals && typeof show.costs.totals === 'object' ? usageTotals.value.calls : rawCalls.value.length,
}));

const pacing = computed<StagePacing>(() => show.runtime?.pacing || DEFAULT_STAGE_PACING);
const pacingAction = ref<'' | 'save' | 'start' | 'stop' | 'tick'>('');
const intervalValue = ref<string | number>('30');
const intervalUnit = ref('seconds');
const tickMinutesValue = ref<string | number>('10');

function syncPacingForm(p: StagePacing) {
  const seconds = Number(p?.tickIntervalSeconds);
  if (Number.isFinite(seconds) && seconds > 0) {
    if (seconds >= 60 && Math.abs((seconds % 60)) < 1e-9) {
      intervalUnit.value = 'minutes';
      intervalValue.value = String(seconds / 60);
    } else {
      intervalUnit.value = 'seconds';
      intervalValue.value = String(seconds);
    }
  }
  const minutes = Number(p?.tickMinutes);
  if (Number.isFinite(minutes)) tickMinutesValue.value = String(minutes);
}

watch(
  () => [pacing.value.tickIntervalSeconds, pacing.value.tickMinutes, show.activeId] as const,
  () => syncPacingForm(pacing.value),
  { immediate: true },
);

watch(
  () => [pacing.value.auto, pacing.value.phase, pacing.value.nextTickAt] as const,
  () => { nowMs.value = Date.now(); },
);

function pacingErrorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

const pacingStateLabel = computed(() => {
  const p = pacing.value;
  if (p.phase === 'running') return p.auto ? '自动推进中 · 正在推进当前刻' : '正在推进当前刻';
  if (p.auto) return '自动推进中';
  return '手动模式 · 已停止';
});

const pacingCountdown = computed(() => {
  const p = pacing.value;
  if (p.phase === 'running') return '正在执行一刻…';
  if (!p.auto) return '未开启自动推进';
  if (p.phase === 'waiting' && typeof p.nextTickAt === 'number' && Number.isFinite(p.nextTickAt)) {
    const remaining = Math.max(0, Math.ceil(p.nextTickAt - nowMs.value / 1000));
    return `下次自动推进：${remaining}s`;
  }
  return '准备中…';
});

const pacingSummary = computed(() => {
  const p = pacing.value;
  return `每 ${p.tickIntervalSeconds} 秒推进一刻 · 每刻剧情内前进 ${p.tickMinutes} 分钟`;
});

const lastSelection = computed(() => {
  const sel = pacing.value.lastSelection;
  if (!sel || typeof sel !== 'object') return null;
  const ids = Array.isArray(sel.actorIds) ? sel.actorIds : [];
  return {
    source: sel.source === 'director' ? 'director' : 'fallback',
    sourceLabel: sel.source === 'director' ? '导演模型' : '规则兜底',
    names: ids.map((id) => actorName(id)).join('、'),
    summary: clip(sel.summary, 180),
  };
});

const pacingTerminal = computed(() => ['exhausted', 'ended', 'error'].includes(String(show.runtime?.status || '')));
const pacingRunning = computed(() => pacing.value.phase === 'running' || show.runtime?.status === 'running');
const canAutoStart = computed(() => Boolean(show.activeId) && !pacingAction.value && !pacing.value.auto && !pacingRunning.value && !pacingTerminal.value);
const canAutoStop = computed(() => Boolean(show.activeId) && !pacingAction.value && (pacing.value.auto || pacingRunning.value));
const canManualTick = computed(() => Boolean(show.activeId) && !pacingAction.value && !pacingRunning.value && !pacingTerminal.value);

async function savePacingSettings() {
  if (pacingAction.value) return;
  const interval = Number(intervalValue.value) * (intervalUnit.value === 'minutes' ? 60 : 1);
  if (!Number.isFinite(interval) || interval < 0.2 || interval > 86400) {
    toast.notify('保存失败：现实等待间隔需在 0.2 至 86400 秒之间', { kind: 'error' });
    return;
  }
  const tick = Number(tickMinutesValue.value);
  if (!Number.isInteger(tick) || tick < 1 || tick > 1440) {
    toast.notify('保存失败：每刻剧情内时长需为 1 至 1440 分钟的整数', { kind: 'error' });
    return;
  }
  const sid = show.activeId;
  pacingAction.value = 'save';
  try {
    const res = await show.updatePacing({ tickIntervalSeconds: interval, tickMinutes: tick });
    if (show.activeId !== sid) return;
    syncPacingForm(res?.pacing ? { ...DEFAULT_STAGE_PACING, ...res.pacing } : pacing.value);
    toast.notify('推进调度已更新并即时生效', { kind: 'ok' });
  } catch (err) {
    toast.notify('保存推进调度失败：' + pacingErrorText(err), { kind: 'error' });
  } finally {
    pacingAction.value = '';
  }
}

async function startAutoPacing() {
  if (pacingAction.value || !canAutoStart.value) return;
  pacingAction.value = 'start';
  try {
    await show.autoStart();
    toast.notify('已启动自动推进', { kind: 'ok' });
  } catch (err) {
    toast.notify('启动自动推进失败：' + pacingErrorText(err), { kind: 'error' });
  } finally {
    pacingAction.value = '';
  }
}

async function stopAutoPacing() {
  if (pacingAction.value || !canAutoStop.value) return;
  pacingAction.value = 'stop';
  try {
    await show.autoStop();
    toast.notify('已停止自动推进', { kind: 'ok' });
  } catch (err) {
    toast.notify('停止自动推进失败：' + pacingErrorText(err), { kind: 'error' });
  } finally {
    pacingAction.value = '';
  }
}

async function tickManualPacing() {
  if (pacingAction.value || !canManualTick.value) return;
  pacingAction.value = 'tick';
  try {
    await show.manualTick();
    toast.notify('已提交手动推进', { kind: 'ok' });
  } catch (err) {
    toast.notify('手动推进失败：' + pacingErrorText(err), { kind: 'error' });
  } finally {
    pacingAction.value = '';
  }
}
</script>

<template>
  <aside v-if="open" class="v-backstage" data-testid="backstage" aria-label="剧情后台" @keydown.esc="emit('close')">
    <header class="v-backstage-head">
      <div class="v-backstage-head-copy">
        <span class="v-backstage-eyebrow">BACKSTAGE · 调度可编辑</span>
        <h2 class="v-backstage-heading">
          <strong class="v-backstage-heading-title">剧情后台</strong>
          <span v-if="displayStoryTitle(show.detail?.title)" class="v-backstage-show-title">{{ displayStoryTitle(show.detail?.title) }}</span>
        </h2>
        <p class="v-backstage-sub">实时同步 · 调度、向量重建与补算可操作；其余只读</p>
      </div>
      <button class="v-backstage-close" type="button" data-action="backstage-close" aria-label="关闭剧情后台" title="关闭" @click="emit('close')">×</button>
    </header>

    <div class="v-backstage-tabs" role="tablist" aria-label="后台视图">
      <button
        v-for="t in tabs"
        :key="t.id"
        class="v-backstage-tab"
        :class="{ 'is-active': tab === t.id }"
        type="button"
        role="tab"
        :id="`v-backstage-tab-${t.id}`"
        :data-backstage-tab="t.id"
        :aria-selected="tab === t.id ? 'true' : 'false'"
        :aria-controls="`v-backstage-panel-${t.id}`"
        @click="tab = t.id"
      >
        <span class="v-backstage-tab-label">{{ t.label }}</span>
        <span class="v-backstage-tab-count">{{ tabCounts[t.id] }}</span>
      </button>
    </div>

    <div class="v-backstage-body" role="tabpanel" :id="`v-backstage-panel-${tab}`" :aria-labelledby="`v-backstage-tab-${tab}`" tabindex="0">
      <section v-if="tab === 'pacing'" class="v-backstage-pane v-backstage-pane-pacing" data-testid="pacing-panel" aria-label="推进调度">
        <section class="v-backstage-pacing-status" :data-pacing-phase="pacing.phase" :data-pacing-auto="pacing.auto ? 'true' : 'false'" aria-label="当前推进状态">
          <div class="v-backstage-pacing-status-head">
            <span class="v-backstage-pacing-status-dot" :class="{ 'is-auto': pacing.auto, 'is-running': pacing.phase === 'running' }" aria-hidden="true"></span>
            <span class="v-backstage-pacing-status-kicker">当前状态</span>
          </div>
          <strong class="v-backstage-pacing-state" data-testid="pacing-state" role="status" aria-live="polite">{{ pacingStateLabel }}</strong>
          <span class="v-backstage-pacing-countdown" data-testid="pacing-countdown" aria-live="off">{{ pacingCountdown }}</span>
          <span class="v-backstage-pacing-summary">{{ pacingSummary }}</span>
        </section>

        <div class="v-backstage-pacing-actions" role="group" aria-label="运行控制">
          <button class="v-backstage-pacing-btn is-primary" type="button" data-action="pacing-auto-start" :disabled="!canAutoStart" @click="startAutoPacing">启动自动推进</button>
          <button class="v-backstage-pacing-btn is-stop" type="button" data-action="pacing-auto-stop" :disabled="!canAutoStop" @click="stopAutoPacing">立即停止</button>
          <button class="v-backstage-pacing-btn" type="button" data-action="pacing-manual-tick" :disabled="!canManualTick" @click="tickManualPacing">手动推进一刻</button>
        </div>

        <form class="v-backstage-pacing-form" novalidate @submit.prevent="savePacingSettings">
          <div class="v-backstage-pacing-form-head">
            <h3 class="v-backstage-section-title">调度参数</h3>
            <span class="v-backstage-section-note">保存后立即生效</span>
          </div>
          <label class="v-backstage-pacing-field">
            <span class="v-backstage-pacing-label">现实等待间隔</span>
            <div class="v-backstage-pacing-control-row">
              <input
                class="v-backstage-pacing-input"
                data-pacing="interval-value"
                type="number"
                inputmode="decimal"
                :step="intervalUnit === 'minutes' ? 'any' : '0.1'"
                :min="intervalUnit === 'minutes' ? 0.2 / 60 : 0.2"
                :max="intervalUnit === 'minutes' ? 1440 : 86400"
                :disabled="pacingAction === 'save'"
                v-model="intervalValue"
                aria-label="现实等待间隔"
              />
              <select class="v-backstage-pacing-select" data-pacing="interval-unit" :disabled="pacingAction === 'save'" v-model="intervalUnit" aria-label="现实等待间隔单位">
                <option value="seconds">秒</option>
                <option value="minutes">分钟</option>
              </select>
            </div>
            <span class="v-backstage-pacing-help">两次自动推进之间等待的现实时间。</span>
          </label>
          <label class="v-backstage-pacing-field">
            <span class="v-backstage-pacing-label">每刻对应剧情内时长（分钟）</span>
            <div class="v-backstage-pacing-control-row is-minutes">
              <input
                class="v-backstage-pacing-input"
                data-pacing="tick-minutes"
                type="number"
                inputmode="numeric"
                min="1"
                max="1440"
                step="1"
                :disabled="pacingAction === 'save'"
                v-model="tickMinutesValue"
                aria-label="每刻对应剧情内时长（分钟）"
              />
              <span class="v-backstage-pacing-unit">分钟</span>
            </div>
            <span class="v-backstage-pacing-help">每次推进时，世界时间向前流逝的剧情内分钟数。</span>
          </label>
          <button class="v-backstage-pacing-save" type="submit" data-action="pacing-save" :disabled="Boolean(pacingAction)">{{ pacingAction === 'save' ? '正在保存…' : '保存并应用' }}</button>
          <p class="v-backstage-pacing-note">保存后立即应用到当前剧情，并作为之后新建剧情的默认调度参数。</p>
        </form>

        <section class="v-backstage-pacing-info" aria-label="选角规则与上次结果">
          <div class="v-backstage-section-head">
            <h3 class="v-backstage-section-title">选角规则</h3>
            <span class="v-backstage-section-note">只读 · 由运行时执行</span>
          </div>
          <p class="v-backstage-pacing-policy">每刻行动角色与人数由导演模型按剧情需要决定；未被选中的角色不调用模型。导演不可用时按规则轮转一名角色兜底。</p>
          <div v-if="lastSelection" class="v-backstage-pacing-selection" data-testid="pacing-selection" :data-source="lastSelection.source">
            <strong class="v-backstage-pacing-selection-source">上次选角：{{ lastSelection.sourceLabel }}</strong>
            <span v-if="lastSelection.names" class="v-backstage-pacing-selection-actors">选中角色：{{ lastSelection.names }}</span>
            <p v-if="lastSelection.summary" class="v-backstage-pacing-selection-summary">{{ lastSelection.summary }}</p>
          </div>
          <div v-else class="v-backstage-pacing-selection is-empty" data-testid="pacing-selection" data-source="none">尚未推进</div>
        </section>
      </section>

      <section v-else-if="tab === 'states'" class="v-backstage-pane v-backstage-pane-states" aria-label="角色关系网">
        <template v-if="!show.world">
          <div class="v-backstage-empty v-backstage-world-empty" role="status">世界状态尚未同步；若为旧记录可能没有结构化状态。</div>
        </template>
        <template v-else>
          <RelationshipNetwork
            v-if="relationshipNodeCount"
            :characters="networkActors"
            :relationships="Array.isArray(show.relationships) ? show.relationships : []"
            :player="networkPlayer"
            :selected-id="selectedActorId"
            @select="selectedActorId = $event"
          />
          <div v-else class="v-backstage-empty">暂无可显示的角色。世界同步后，这里会显示角色关系网。</div>

          <div v-if="relationshipNodeCount && !selectedActorId" class="v-backstage-detail-hint" data-testid="relationship-detail-hint">点击角色节点查看状态详情</div>
          <article
            v-else-if="selectedDetail"
            class="v-backstage-actor v-backstage-detail"
            data-testid="relationship-detail"
            :data-actor-id="selectedDetail.id"
            :data-actor-kind="selectedDetail.isPlayer ? 'player' : 'actor'"
            :data-busy="selectedDetail.busy ? 'true' : 'false'"
          >
            <header class="v-backstage-actor-head">
              <span class="v-backstage-actor-glyph" aria-hidden="true">{{ selectedDetail.glyph }}</span>
              <div class="v-backstage-actor-who">
                <strong class="v-backstage-actor-name">{{ selectedDetail.name }}</strong>
                <span class="v-backstage-actor-location">{{ selectedDetail.location }}</span>
              </div>
              <span v-if="selectedDetail.isPlayer" class="v-backstage-actor-busy is-player">玩家</span>
              <span v-else class="v-backstage-actor-busy" :class="{ 'is-busy': selectedDetail.busy }">{{ selectedDetail.busy ? `忙碌至第 ${selectedDetail.actor.busyUntilTick} 刻` : '本刻可行动' }}</span>
            </header>

            <template v-if="selectedDetail.isPlayer">
              <div v-if="selectedDetail.description" class="v-backstage-detail-desc">
                <span class="v-backstage-detail-desc-key">角色描述</span>
                <p class="v-backstage-detail-desc-text">{{ selectedDetail.description }}</p>
              </div>
            </template>
            <template v-else>
              <div class="v-backstage-actor-tags">
                <span class="v-backstage-chip"><span class="v-backstage-chip-key">神情</span><span class="v-backstage-chip-value">{{ selectedDetail.mood }}</span></span>
                <span class="v-backstage-chip"><span class="v-backstage-chip-key">状态</span><span class="v-backstage-chip-value">{{ selectedDetail.status }}</span></span>
              </div>

              <div class="v-backstage-actor-goal">
                <span class="v-backstage-actor-goal-key">{{ selectedDetail.goalLabel }}</span>
                <p class="v-backstage-actor-goal-text">{{ selectedDetail.goal }}</p>
              </div>
            </template>

            <div v-if="!selectedDetail.isPlayer || selectedDetail.changes.length" class="v-backstage-actor-changes">
              <div class="v-backstage-actor-subhead"><span>近期状态变化</span><span class="v-backstage-actor-subnote">最新 {{ selectedDetail.changes.length }} 条</span></div>
              <ol v-if="selectedDetail.changes.length" class="v-backstage-actor-change-list">
                <li v-for="(ev, idx) in selectedDetail.changes" :key="ev.seq ?? ev.id ?? idx" class="v-backstage-actor-change" :data-event-seq="ev.seq" :data-event-type="ev.type">
                  <span class="v-backstage-actor-change-meta">
                    <b class="v-backstage-actor-change-type">{{ eventLabel(ev.type) }}</b>
                    <span class="v-backstage-actor-change-tick">第 {{ eventTick(ev) }} 刻 · #{{ ev.seq ?? '—' }}</span>
                  </span>
                  <span class="v-backstage-actor-change-text">{{ summarizeEvent(ev, 160) }}</span>
                </li>
              </ol>
              <div v-else class="v-backstage-actor-nochange">尚无状态变化记录</div>
            </div>

            <div v-if="selectedDetail.relations.length" class="v-backstage-actor-relations">
              <div class="v-backstage-actor-subhead"><span>关系状态</span><span class="v-backstage-actor-subnote">{{ selectedDetail.relationTotal > selectedDetail.relations.length ? `显示 ${selectedDetail.relations.length} / ${selectedDetail.relationTotal} 条` : '当前值' }}</span></div>
              <div v-for="rel in selectedDetail.relations" :key="rel.key" class="v-backstage-relation" :data-relation-from="rel.from" :data-relation-to="rel.to">
                <span class="v-backstage-relation-peer">{{ rel.outgoing ? '→' : '←' }} {{ rel.peer }}</span>
                <span class="v-backstage-relation-dims">
                  <span v-for="dim in REL_DIM_META" :key="dim.key" class="v-backstage-rel-dim" :class="`is-${dim.key}`" :data-rel-dim="dim.key">{{ dim.label }} <b>{{ fmtNumber(rel[dim.key]) }}</b></span>
                </span>
              </div>
            </div>
          </article>

          <section class="v-backstage-scene" data-testid="backstage-scene" aria-label="本章概览">
            <div class="v-backstage-scene-head">
              <span class="v-backstage-scene-label">本章概览</span>
              <strong v-if="sceneOverview.title" class="v-backstage-scene-title">{{ sceneOverview.title }}</strong>
              <span class="v-backstage-scene-count">{{ sceneOverview.participants }} 名参与角色</span>
            </div>
            <div v-if="sceneOverview.location || sceneOverview.timeLabel" class="v-backstage-scene-meta">
              <span v-if="sceneOverview.location" class="v-backstage-scene-meta-item"><span class="v-backstage-scene-meta-key">地点</span>{{ sceneOverview.location }}</span>
              <span v-if="sceneOverview.timeLabel" class="v-backstage-scene-meta-item"><span class="v-backstage-scene-meta-key">时间</span>{{ sceneOverview.timeLabel }}</span>
            </div>
            <span v-if="sceneOverview.description" class="v-backstage-scene-desc">{{ sceneOverview.description }}</span>
            <span v-if="sceneOverview.sourceName" class="v-backstage-scene-source">主卡设定来源 · {{ sceneOverview.sourceName }}</span>
          </section>

          <section v-if="environmentItems.length" class="v-backstage-env" aria-label="世界环境">
            <div class="v-backstage-section-head">
              <h3 class="v-backstage-section-title">世界环境</h3>
              <span class="v-backstage-section-note">世界 v{{ show.world?.version ?? '—' }}</span>
            </div>
            <div class="v-backstage-env-chips">
              <span v-for="item in environmentItems" :key="item.key" class="v-backstage-env-chip" :data-env-key="item.key">
                <span class="v-backstage-env-key">{{ item.label }}</span>
                <span class="v-backstage-env-value">{{ item.value }}</span>
              </span>
            </div>
          </section>
        </template>
      </section>

      <section v-else-if="tab === 'timeline'" class="v-backstage-pane v-backstage-pane-timeline" aria-label="时间线">
        <template v-if="timelineNewest.length">
          <div class="v-backstage-list-meta">
            <span>最新在前</span>
            <span v-if="timelineTruncated" class="v-backstage-truncated">仅显示最新80条 · 共 {{ timelineAll.length }} 条</span>
          </div>
          <div class="v-backstage-events" role="list" aria-label="时间线事件（最新在前）">
            <article v-for="(ev, idx) in timelineNewest" :key="ev.seq ?? ev.id ?? idx" class="v-backstage-event" role="listitem" :data-seq="ev.seq" :data-type="ev.type">
              <header class="v-backstage-event-head">
                <span class="v-backstage-event-type">{{ eventLabel(ev.type) }}</span>
                <span class="v-backstage-event-tick">第 {{ eventTick(ev) }} 刻</span>
                <span class="v-backstage-event-seq">#{{ ev.seq ?? '—' }}</span>
                <span class="v-backstage-event-actor">{{ eventActorName(ev) }}</span>
              </header>
              <p class="v-backstage-event-text">{{ summarizeEvent(ev) }}</p>
            </article>
          </div>
        </template>
        <div v-else class="v-backstage-empty">还没有时间线事件。角色行动、环境变化与旁白续写会出现在这里。</div>
      </section>

      <section v-else-if="tab === 'memory'" class="v-backstage-pane v-backstage-pane-memory" aria-label="记忆图谱">
        <div class="v-backstage-memory-stats">
          <div class="v-backstage-memory-total"><span class="v-backstage-memory-total-label">记忆库</span><strong class="v-backstage-memory-total-value">{{ memoryGraphTotal }}</strong><span class="v-backstage-memory-total-unit">条</span></div>
          <div v-if="memoryGraphTypeCounts.length" class="v-backstage-memory-types">
            <span v-for="row in memoryGraphTypeCounts" :key="row.key" class="v-backstage-stat-tag v-backstage-memory-type-tag" :data-memory-type="row.key">{{ row.label }} {{ row.count }}</span>
          </div>
        </div>

        <div class="v-backstage-memory-graph-head">
          <div class="v-backstage-memory-graph-title-row">
            <h3 class="v-backstage-section-title">记忆图谱</h3>
            <span v-if="memoryGraph" class="v-backstage-memory-mode-badge" :class="`is-${memoryGraphMode}`" data-testid="memory-graph-mode">{{ memoryGraphMode === 'vector' ? '真实向量图谱' : '关键词共现图 · 非向量图' }}</span>
            <span v-if="memoryGraph && show.memoryGraphLoading" class="v-backstage-memory-refreshing" role="status">刷新中…</span>
          </div>
          <p v-if="memoryGraph && memoryGraphFallbackNote" class="v-backstage-memory-caption" :class="{ 'is-fallback': memoryGraphMode === 'keyword' }">{{ memoryGraphFallbackNote }}</p>
        </div>

        <div v-if="memoryGraph" class="v-backstage-memory-embedding" aria-label="向量补算状态">
          <div class="v-backstage-memory-embedding-chips">
            <span class="v-backstage-stat-tag v-backstage-embed-chip" data-embed-state="done">已补算 {{ memoryGraphEmbedding.done }} / {{ memoryGraphEmbedding.total }}</span>
            <span class="v-backstage-stat-tag v-backstage-embed-chip" data-embed-state="pending" :class="{ 'is-warn': memoryGraphEmbedding.pending > 0 }">待补算 {{ memoryGraphEmbedding.pending }}</span>
            <span class="v-backstage-stat-tag v-backstage-embed-chip" data-embed-state="failed" :class="{ 'is-bad': memoryGraphEmbedding.failed > 0 }">失败 {{ memoryGraphEmbedding.failed }}</span>
            <span class="v-backstage-stat-tag v-backstage-embed-chip" data-embed-state="skipped">跳过 {{ memoryGraphEmbedding.skipped }}</span>
          </div>
          <span v-if="memoryGraphEmbedding.model || memoryGraphEmbedding.dimensions" class="v-backstage-memory-embedding-model">{{ memoryGraphEmbedding.model || '嵌入模型' }}<template v-if="memoryGraphEmbedding.dimensions"> · {{ memoryGraphEmbedding.dimensions }} 维</template></span>
          <span v-if="memoryGraphEmbedding.configured && memoryGraphEmbedding.paused" class="v-backstage-memory-paused" data-embed-paused="true">后台补算已暂停，待补算记忆暂不处理。</span>
        </div>

        <div class="v-backstage-memory-controls" role="group" aria-label="记忆图谱控制">
          <label class="v-backstage-memory-threshold">
            <span class="v-backstage-memory-threshold-head">
              <span>{{ memoryGraphMode === 'vector' ? '相似度阈值' : '关键词共现阈值' }}</span>
              <output class="v-backstage-memory-threshold-value">{{ memoryThreshold.toFixed(2) }}</output>
            </span>
            <input
              v-model.number="memoryThreshold"
              type="range"
              min="0.05"
              max="0.95"
              step="0.05"
              data-testid="memory-graph-threshold"
              aria-label="记忆图谱阈值"
              :disabled="!show.activeId"
              @change="onMemoryThresholdChange"
            />
          </label>
          <div class="v-backstage-memory-actions">
            <button class="v-backstage-pacing-btn is-primary v-backstage-memory-action" type="button" data-action="memory-rebuild" :disabled="memoryRebuilding || !show.activeId || (show.memoryGraphLoading && !memoryGraph)" @click="rebuildMemoryGraph">{{ memoryRebuilding ? '正在重建…' : '重建向量' }}</button>
            <button class="v-backstage-pacing-btn v-backstage-memory-action" :class="{ 'is-resume': memoryGraphEmbedding.paused }" type="button" data-action="memory-toggle-embedding" :disabled="memoryEmbeddingToggling || !memoryGraphEmbedding.configured" @click="toggleMemoryEmbedding">{{ memoryEmbeddingActionLabel }}</button>
          </div>
        </div>

        <div v-if="memoryGraph" class="v-backstage-list-meta v-backstage-memory-graph-meta">
          <span>节点 {{ memoryGraphStats.nodes }} · 连线 {{ memoryGraphStats.edges }}</span>
          <span v-if="memoryGraphStats.total > memoryGraphStats.nodes" class="v-backstage-memory-shown-note">最多显示 {{ MEMORY_GRAPH_LIMIT }} 条 · 共 {{ memoryGraphStats.total }} 条</span>
        </div>

        <MemoryVectorGraph :graph="memoryGraph" :loading="show.memoryGraphLoading" :error="show.memoryGraphError" :selected-id="selectedMemoryId" @select="selectedMemoryId = $event" />

        <article v-if="selectedMemory" class="v-backstage-memory v-backstage-memory-detail" data-testid="memory-node-detail" :data-memory-id="selectedMemory.id" :data-memory-type="selectedMemory.memoryType || ''" :data-memory-status="selectedMemory.status || ''">
          <header class="v-backstage-memory-head">
            <span class="v-backstage-memory-kind" :title="memoryTypeLabel(selectedMemory.memoryType)">{{ selectedMemory.typeLabel }}</span>
            <span class="v-backstage-memory-status">{{ selectedMemory.statusLabel }}</span>
            <span class="v-backstage-memory-confirmed" :class="{ 'is-confirmed': !!selectedMemory.confirmed }">{{ selectedMemory.confirmedLabel }}</span>
          </header>
          <p class="v-backstage-memory-content">{{ selectedMemory.content }}</p>
          <footer class="v-backstage-memory-foot">
            <span>向量 <b data-memory-embed-state>{{ selectedMemory.embeddingLabel }}</b></span>
            <span>归属 <b>{{ selectedMemory.ownerLabel }}</b></span>
            <span>第 {{ selectedMemory.tickLabel }} 刻</span>
            <span>置信 <b>{{ fmtMetric(selectedMemory.confidence) }}</b></span>
            <span>重要度 <b>{{ fmtMetric(selectedMemory.importance) }}</b></span>
            <span>连接 <b>{{ selectedMemory.degreeLabel }}</b></span>
          </footer>
        </article>
        <div v-else-if="memoryGraph && selectedMemoryId" class="v-backstage-detail-hint" role="status">所选记忆已不在当前图谱中，请重新点选节点。</div>
        <div v-else-if="memoryGraph" class="v-backstage-detail-hint" data-testid="memory-node-detail-hint">点击记忆节点查看内容、来源与向量状态</div>
      </section>

      <section v-else class="v-backstage-pane v-backstage-pane-usage" aria-label="模型用量">
        <div class="v-backstage-usage-grid">
          <div v-for="metric in usageMetrics" :key="metric.key" class="v-backstage-usage" :data-usage-metric="metric.key">
            <span class="v-backstage-usage-label">{{ metric.label }}</span>
            <strong class="v-backstage-usage-value">{{ metric.value }}<small v-if="metric.suffix" class="v-backstage-usage-unit">{{ metric.suffix }}</small></strong>
          </div>
        </div>

        <p class="v-backstage-pricing-note">{{ pricingNote }}</p>

        <details v-if="usageGroups.length" class="v-backstage-usage-groups">
          <summary class="v-backstage-usage-groups-summary">分组用量</summary>
          <div class="v-backstage-usage-group-list">
            <div v-for="group in usageGroups" :key="group.key" class="v-backstage-usage-group" :data-usage-group="group.key">
              <div class="v-backstage-usage-group-title">{{ group.label }}</div>
              <div v-for="row in group.rows" :key="row.key" class="v-backstage-usage-row">
                <span class="v-backstage-usage-row-name">{{ row.name }}</span>
                <span class="v-backstage-usage-row-stats">{{ row.calls }} 次 · {{ row.totalTokens }} tokens · {{ row.latencyMs }} ms</span>
              </div>
            </div>
          </div>
        </details>

        <div class="v-backstage-section-head v-backstage-calls-head">
          <h3 class="v-backstage-section-title">模型调用记录</h3>
          <span class="v-backstage-section-note">最新在前 · 含配置溯源</span>
        </div>
        <div v-if="callsTruncated" class="v-backstage-list-meta">
          <span></span>
          <span class="v-backstage-truncated">仅显示最新80条 · 已载入 {{ rawCalls.length }} 条</span>
        </div>
        <div v-if="callsNewest.length" class="v-backstage-calls" role="list" aria-label="模型调用记录（最新在前）">
          <article v-for="(c, i) in callsNewest" :key="c.id || c.callId || i" class="v-backstage-call" role="listitem" :data-call-id="c.id || c.callId || i" :data-call-status="scalar(c.status) || 'unknown'">
            <header class="v-backstage-call-head">
              <div class="v-backstage-call-headline">
                <span class="v-backstage-call-role">{{ c.role || '—' }}</span>
                <span class="v-backstage-call-actor">{{ c.actorId || '—' }}</span>
                <span v-if="toCount(c.attempt) > 1" class="v-backstage-call-attempt">尝试 #{{ c.attempt }}</span>
              </div>
              <span class="v-backstage-call-status" :class="callStatusClass(c.status)">{{ c.status || '—' }}</span>
            </header>
            <div class="v-backstage-call-model">{{ c.model || '—' }}</div>
            <div class="v-backstage-call-metrics">
              <span class="v-backstage-call-tokens">{{ c.totalTokens ?? 0 }} tokens<span v-if="toCount(c.cachedTokens)" class="v-backstage-call-cached"> ({{ c.cachedTokens }} cached)</span></span>
              <span class="v-backstage-call-latency">{{ c.latencyMs ?? 0 }} ms</span>
            </div>
            <div v-if="c.configId || c.configVersion || c.promptVersion || c.schemaVersion" class="v-backstage-call-provenance">
              <span v-if="c.configId || c.configVersion" class="v-backstage-call-prov">{{ c.configId || '—' }}@{{ c.configVersion || '—' }}</span>
              <span v-if="c.promptVersion" class="v-backstage-call-prov">Prompt {{ c.promptVersion }}</span>
              <span v-if="c.schemaVersion" class="v-backstage-call-prov">Schema {{ c.schemaVersion }}</span>
            </div>
            <p v-if="c.error || c.responseExcerpt" class="v-backstage-call-excerpt" :class="{ 'is-error': !!c.error }">{{ c.error || c.responseExcerpt }}</p>
          </article>
        </div>
        <div v-else class="v-backstage-empty">还没有模型调用记录。</div>
      </section>
    </div>
  </aside>
</template>

<style scoped>
.v-backstage{
  --vbs-bg:#17191c;
  --vbs-text:#eee3d5;
  --vbs-text-2:#c9b9a6;
  --vbs-muted:#92867a;
  --vbs-accent:#e29a69;
  --vbs-accent-soft:rgba(226,143,87,.13);
  --vbs-line:rgba(255,233,210,.085);
  --vbs-line-soft:rgba(255,233,210,.06);
  --vbs-ui:var(--font-ui,"Segoe UI","Microsoft YaHei","PingFang SC",sans-serif);
  --vbs-mono:var(--font-mono,"Cascadia Code","SFMono-Regular",Consolas,monospace);
  --vbs-serif:var(--font-serif,Georgia,"Noto Serif SC","Songti SC",serif);
  position:absolute;
  inset:0 0 0 auto;
  width:min(448px,100%);
  max-width:100%;
  height:100%;
  z-index:25;
  overflow:hidden;
  display:flex;
  flex-direction:column;
  box-sizing:border-box;
  color:var(--vbs-text);
  font:400 12px/1.6 var(--vbs-ui);
  text-align:left;
  background-color:var(--vbs-bg);
  background-image:radial-gradient(460px 230px at 100% 0%,rgba(218,112,44,.115),transparent 72%),radial-gradient(340px 220px at 0% 100%,rgba(121,94,71,.07),transparent 76%),linear-gradient(180deg,#1c1b1b 0%,#17191c 42%,#131518 100%);
  border-left:1px solid rgba(240,188,139,.24);
  box-shadow:-24px 0 64px rgba(0,0,0,.52),-1px 0 0 rgba(255,222,189,.035);
  isolation:isolate;
  -webkit-font-smoothing:antialiased;
}
.v-backstage *,.v-backstage *::before,.v-backstage *::after{box-sizing:border-box}
.v-backstage h2,.v-backstage h3,.v-backstage p,.v-backstage ol,.v-backstage ul{margin:0}
.v-backstage button{font-family:inherit;-webkit-tap-highlight-color:transparent}
.v-backstage button:focus-visible,.v-backstage summary:focus-visible,.v-backstage-body:focus-visible{outline:1px solid rgba(240,172,117,.72);outline-offset:1px}
.v-backstage-head{
  flex:none;
  display:flex;
  align-items:flex-start;
  justify-content:space-between;
  gap:10px;
  padding:15px 16px 11px;
  background:linear-gradient(180deg,rgba(255,235,215,.035),rgba(255,235,215,0));
}
.v-backstage-head-copy{min-width:0;display:flex;flex-direction:column;gap:3px}
.v-backstage-eyebrow{font:600 8.5px/1.2 var(--vbs-mono);letter-spacing:.18em;color:#dca77b;white-space:nowrap}
.v-backstage-heading{display:flex;align-items:baseline;gap:9px;flex-wrap:wrap;min-width:0;font:inherit}
.v-backstage-heading-title{flex:none;font:600 18px/1.3 var(--vbs-serif);letter-spacing:.09em;color:#f5eadc;text-shadow:0 4px 18px rgba(0,0,0,.22)}
.v-backstage-show-title{min-width:0;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font:400 10.5px/1.4 var(--vbs-ui);letter-spacing:.025em;color:#c8b5a0}
.v-backstage-sub{margin:0;font:400 9.5px/1.55 var(--vbs-ui);letter-spacing:.025em;color:#96897b}
.v-backstage-close{flex:none;width:28px;height:28px;display:inline-grid;place-items:center;padding:0 0 1px;border:1px solid rgba(255,235,215,.12);border-radius:50%;background:rgba(255,255,255,.025);color:#cdbba8;font:300 18px/1 var(--vbs-ui);cursor:pointer;transition:background .15s ease,border-color .15s ease,color .15s ease}
.v-backstage-close:hover{border-color:rgba(240,188,139,.38);background:rgba(226,143,87,.1);color:#ffe6ce}
.v-backstage-tabs{flex:none;display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:4px;padding:0 12px 10px;border-bottom:1px solid var(--vbs-line-soft)}
.v-backstage-tab{display:inline-flex;align-items:center;justify-content:center;gap:3px;min-width:0;height:30px;padding:0 3px;border:1px solid transparent;border-radius:8px;background:transparent;color:#a09283;font:500 10.5px/1 var(--vbs-ui);letter-spacing:.02em;white-space:nowrap;cursor:pointer;transition:background .15s ease,border-color .15s ease,color .15s ease}
.v-backstage-tab:hover{color:#eadac8;background:rgba(255,255,255,.035)}
.v-backstage-tab.is-active{border-color:rgba(226,143,87,.32);background:linear-gradient(120deg,rgba(218,112,44,.18),rgba(218,112,44,.05));color:#ffe3c6}
.v-backstage-tab-label{min-width:0;overflow:hidden;text-overflow:ellipsis}
.v-backstage-tab-count{flex:none;display:inline-flex;align-items:center;justify-content:center;min-width:17px;height:16px;padding:0 4px;border-radius:999px;background:rgba(255,255,255,.055);color:#a79a8c;font:500 9px/1 var(--vbs-mono);font-variant-numeric:tabular-nums}
.v-backstage-tab.is-active .v-backstage-tab-count{background:rgba(226,143,87,.2);color:#ffd9b8}
.v-backstage-body{flex:1 1 auto;min-height:0;overflow-y:auto;overflow-x:hidden;overscroll-behavior:contain;scrollbar-width:thin;scrollbar-color:rgba(226,177,132,.24) transparent}
.v-backstage-body::-webkit-scrollbar{width:6px}
.v-backstage-body::-webkit-scrollbar-track{background:transparent}
.v-backstage-body::-webkit-scrollbar-thumb{border-radius:999px;background:rgba(226,177,132,.24)}
.v-backstage-body::-webkit-scrollbar-thumb:hover{background:rgba(226,177,132,.4)}
.v-backstage-pane{display:flex;flex-direction:column;gap:9px;min-width:0;padding:12px 14px 18px}
.v-backstage-empty{padding:15px 13px;border:1px dashed rgba(255,235,215,.12);border-radius:10px;background:rgba(255,255,255,.018);color:#a99a89;font:400 11px/1.8 var(--vbs-ui);letter-spacing:.01em;overflow-wrap:anywhere}
.v-backstage-section-head{display:flex;align-items:baseline;justify-content:space-between;gap:8px;min-width:0}
.v-backstage-section-title{margin:0;font:600 10.5px/1.4 var(--vbs-ui);letter-spacing:.06em;color:#e0ceb9}
.v-backstage-section-note{flex:none;font:400 9px/1.4 var(--vbs-ui);letter-spacing:.025em;color:#897d72;white-space:nowrap}
.v-backstage-list-meta{display:flex;align-items:center;justify-content:space-between;gap:4px 8px;flex-wrap:wrap;min-width:0;padding:0 1px;color:#8d8175;font:400 9.5px/1.5 var(--vbs-ui);letter-spacing:.025em}
.v-backstage-truncated{color:#d8a47a}

.v-backstage-scene{display:flex;flex-direction:column;gap:5px;min-width:0;padding:9px 10px 10px;border:1px solid rgba(240,188,139,.15);border-radius:10px;background:linear-gradient(140deg,rgba(79,48,31,.3),rgba(255,255,255,.025) 55%,rgba(255,255,255,.014));box-shadow:inset 0 1px 0 rgba(255,235,215,.035)}
.v-backstage-scene-head{display:flex;align-items:baseline;flex-wrap:wrap;gap:2px 8px;min-width:0}
.v-backstage-scene-label{flex:none;color:#d9a578;font:600 9px/1.5 var(--vbs-mono);letter-spacing:.12em;white-space:nowrap}
.v-backstage-scene-title{min-width:0;color:#f3e3d0;font:600 13px/1.45 var(--vbs-serif);letter-spacing:.06em;overflow-wrap:anywhere}
.v-backstage-scene-count{flex:none;margin-left:auto;padding:1px 6px;border:1px solid rgba(255,233,210,.09);border-radius:999px;background:rgba(0,0,0,.14);color:#c3ad95;font:400 9px/1.5 var(--vbs-ui);letter-spacing:.02em;white-space:nowrap}
.v-backstage-scene-meta{display:flex;align-items:baseline;flex-wrap:wrap;gap:1px 9px;min-width:0}
.v-backstage-scene-meta-item{min-width:0;color:#d3bda5;font:500 10px/1.6 var(--vbs-ui);letter-spacing:.025em;overflow-wrap:anywhere}
.v-backstage-scene-meta-key{margin-right:4px;color:#927f6d;font:400 9px/1.6 var(--vbs-ui);letter-spacing:.04em}
.v-backstage-scene-desc{display:block;min-width:0;color:#d0bfad;font:400 10.5px/1.75 var(--vbs-ui);letter-spacing:.018em;white-space:pre-wrap;overflow-wrap:anywhere}
.v-backstage-scene-source{align-self:flex-start;display:block;max-width:100%;padding:2px 7px;border:1px solid rgba(226,143,87,.2);border-radius:5px;background:rgba(218,112,44,.075);color:#e3b88f;font:500 9.5px/1.6 var(--vbs-ui);letter-spacing:.025em;overflow-wrap:anywhere}
.v-backstage-env{display:flex;flex-direction:column;gap:6px;min-width:0}
.v-backstage-env-chips{display:flex;flex-wrap:wrap;gap:5px;min-width:0}
.v-backstage-env-chip{display:inline-flex;align-items:baseline;gap:5px;max-width:100%;padding:3px 8px;border:1px solid rgba(255,235,215,.085);border-radius:7px;background:rgba(255,255,255,.028);line-height:1.5}
.v-backstage-env-key{flex:none;font:500 9px/1.5 var(--vbs-ui);letter-spacing:.04em;color:#9c8d7b}
.v-backstage-env-value{min-width:0;font:500 10.5px/1.5 var(--vbs-ui);color:#e3d4c1;overflow-wrap:anywhere}

.v-backstage-actors{display:flex;flex-direction:column;gap:8px;min-width:0}
.v-backstage-actor{display:flex;flex-direction:column;gap:7px;min-width:0;padding:10px 11px 11px;border:1px solid var(--vbs-line);border-radius:11px;background:linear-gradient(150deg,rgba(255,255,255,.038),rgba(255,255,255,.018) 52%,rgba(255,255,255,.01));box-shadow:inset 0 1px 0 rgba(255,235,215,.028)}
.v-backstage-actor-head{display:flex;align-items:center;gap:8px;min-width:0}
.v-backstage-actor-glyph{flex:none;width:28px;height:28px;display:grid;place-items:center;border:1px solid rgba(226,157,101,.38);border-radius:50%;background:radial-gradient(circle at 35% 25%,rgba(226,143,87,.2),rgba(218,112,44,.055));color:#f0d0af;font:500 13px/1 var(--vbs-serif)}
.v-backstage-actor-who{flex:1;min-width:0;display:flex;flex-direction:column;gap:1px}
.v-backstage-actor-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font:600 13px/1.4 var(--vbs-ui);letter-spacing:.035em;color:#f5eadc}
.v-backstage-actor-location{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font:400 10px/1.45 var(--vbs-ui);letter-spacing:.015em;color:#b7a48f}
.v-backstage-actor-busy{flex:none;display:inline-flex;align-items:center;gap:4px;padding:2px 7px;border:1px solid rgba(143,191,166,.22);border-radius:999px;background:rgba(143,191,166,.07);color:#a6c8b6;font:500 9.5px/1.5 var(--vbs-ui);white-space:nowrap}
.v-backstage-actor-busy::before{content:"";width:4px;height:4px;border-radius:50%;background:currentColor;opacity:.8}
.v-backstage-actor-busy.is-busy{border-color:rgba(225,184,120,.28);background:rgba(218,112,44,.105);color:#eac58f}
.v-backstage-actor-busy.is-busy::before{animation:v-backstage-pulse 1.8s ease-in-out infinite}
.v-backstage-actor-tags{display:flex;align-items:center;flex-wrap:wrap;gap:4px;min-width:0}
.v-backstage-chip{display:inline-flex;align-items:baseline;gap:4px;max-width:100%;padding:2px 7px;border:1px solid rgba(255,233,210,.075);border-radius:6px;background:rgba(0,0,0,.14);line-height:1.55}
.v-backstage-chip-key{flex:none;font:400 9px/1.55 var(--vbs-ui);letter-spacing:.035em;color:#92857a}
.v-backstage-chip-value{min-width:0;font:500 10px/1.55 var(--vbs-ui);color:#e0cdb6;overflow-wrap:anywhere}
.v-backstage-actor-goal{display:flex;align-items:baseline;gap:7px;min-width:0;padding:5px 8px;border-left:2px solid rgba(226,143,87,.46);border-radius:0 6px 6px 0;background:rgba(0,0,0,.15)}
.v-backstage-actor-goal-key{flex:none;font:500 9px/1.6 var(--vbs-ui);letter-spacing:.05em;color:#b8967c}
.v-backstage-actor-goal-text{min-width:0;margin:0;font:400 11px/1.7 var(--vbs-ui);color:#dbcdbd;letter-spacing:.012em;overflow-wrap:anywhere}
.v-backstage-actor-changes,.v-backstage-actor-relations{display:flex;flex-direction:column;gap:4px;min-width:0;padding-top:6px;border-top:1px solid var(--vbs-line-soft)}
.v-backstage-actor-subhead{display:flex;align-items:baseline;justify-content:space-between;gap:8px;color:#c1ad96;font:600 9.5px/1.5 var(--vbs-ui);letter-spacing:.055em}
.v-backstage-actor-subnote{flex:none;color:#807569;font:400 9px/1.5 var(--vbs-ui);letter-spacing:.015em}
.v-backstage-actor-change-list{display:flex;flex-direction:column;gap:3px;margin:0;padding:0;list-style:none}
.v-backstage-actor-change{position:relative;display:flex;flex-direction:column;gap:1px;min-width:0;padding:2px 0 2px 9px;border-left:1px solid rgba(255,233,210,.11)}
.v-backstage-actor-change::before{content:"";position:absolute;left:-2px;top:8px;width:3px;height:3px;border-radius:50%;background:#b08a6b}
.v-backstage-actor-change-meta{display:flex;align-items:baseline;flex-wrap:wrap;gap:1px 6px;min-width:0;line-height:1.45}
.v-backstage-actor-change-type{font:500 9.5px/1.45 var(--vbs-ui);letter-spacing:.035em;color:#e2b48d}
.v-backstage-actor-change-tick{font:400 9px/1.45 var(--vbs-mono);color:#897d72;font-variant-numeric:tabular-nums;white-space:nowrap}
.v-backstage-actor-change-text{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:3;overflow:hidden;min-width:0;font:400 10.5px/1.65 var(--vbs-ui);color:#c6b7a6;overflow-wrap:anywhere}
.v-backstage-actor-change[data-event-type="character.action_failed"] .v-backstage-actor-change-type{color:#e6a49b}
.v-backstage-actor-change[data-event-type="relationship.changed"] .v-backstage-actor-change-type{color:#d9aec5}
.v-backstage-actor-change[data-event-type="character.moved"] .v-backstage-actor-change-type{color:#a8c4c1}
.v-backstage-actor-nochange{padding-top:6px;border-top:1px solid var(--vbs-line-soft);color:#82766b;font:400 9.5px/1.5 var(--vbs-ui);letter-spacing:.025em}
.v-backstage-relation{display:flex;align-items:baseline;justify-content:space-between;flex-wrap:wrap;gap:1px 8px;min-width:0;padding:1px 0;line-height:1.6}
.v-backstage-relation-peer{min-width:0;color:#e0c4a8;font:500 10px/1.6 var(--vbs-ui);letter-spacing:.02em;overflow-wrap:anywhere}
.v-backstage-relation-dims{display:flex;flex-wrap:wrap;align-items:baseline;gap:0 7px;min-width:0;font:400 9.5px/1.6 var(--vbs-mono);font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
.v-backstage-rel-dim{display:inline-flex;align-items:baseline;gap:3px;white-space:nowrap;color:#9c9184}
.v-backstage-rel-dim b{font-weight:500;color:#d9c9b6}
.v-backstage-rel-dim.is-affinity b{color:#f0b2aa}
.v-backstage-rel-dim.is-trust b{color:#9dd8db}
.v-backstage-rel-dim.is-tension b{color:#f0a3a3}
.v-backstage-rel-dim.is-respect b{color:#ecd09a}
.v-backstage-detail-hint{padding:7px 10px;border:1px dashed rgba(255,235,215,.11);border-radius:9px;background:rgba(255,255,255,.016);color:#9f9283;font:400 10px/1.65 var(--vbs-ui);letter-spacing:.015em;text-align:center;overflow-wrap:anywhere}
.v-backstage-detail{padding:10px 11px 11px}
.v-backstage-actor-busy.is-player{border-color:rgba(226,143,87,.32);background:rgba(218,112,44,.11);color:#f0c493}
.v-backstage-detail-desc{display:flex;flex-direction:column;gap:2px;min-width:0;padding:6px 8px;border-left:2px solid rgba(226,143,87,.38);border-radius:0 6px 6px 0;background:rgba(0,0,0,.15)}
.v-backstage-detail-desc-key{color:#b8967c;font:500 9px/1.6 var(--vbs-ui);letter-spacing:.05em}
.v-backstage-detail-desc-text{margin:0;min-width:0;color:#dbcdbd;font:400 11px/1.75 var(--vbs-ui);letter-spacing:.012em;white-space:pre-wrap;overflow-wrap:anywhere}

.v-backstage-events,.v-backstage-memories,.v-backstage-calls{display:flex;flex-direction:column;gap:6px;min-width:0}
.v-backstage-event{display:flex;flex-direction:column;gap:3px;min-width:0;padding:8px 10px 8px 10px;border:1px solid rgba(255,233,210,.07);border-left:2px solid rgba(226,177,132,.28);border-radius:7px;background:rgba(255,255,255,.022)}
.v-backstage-event-head{display:flex;align-items:baseline;flex-wrap:wrap;gap:2px 6px;min-width:0;line-height:1.5}
.v-backstage-event-type{display:inline-flex;align-items:center;padding:1px 5px;border:1px solid rgba(226,143,87,.16);border-radius:4px;background:rgba(226,143,87,.09);color:#e5b78f;font:500 9px/1.5 var(--vbs-ui);letter-spacing:.035em;white-space:nowrap}
.v-backstage-event-tick,.v-backstage-event-seq{font:400 9px/1.5 var(--vbs-mono);color:#8e8175;font-variant-numeric:tabular-nums;white-space:nowrap}
.v-backstage-event-actor{margin-left:auto;max-width:100%;font:500 10px/1.5 var(--vbs-ui);letter-spacing:.02em;color:#c7ad93;overflow-wrap:anywhere}
.v-backstage-event-text{margin:0;min-width:0;font:400 11px/1.75 var(--vbs-ui);letter-spacing:.012em;color:#d2c3b3;overflow-wrap:anywhere}
.v-backstage-event[data-type="narrative.committed"]{border-left-color:rgba(226,143,87,.62);background:linear-gradient(100deg,rgba(218,112,44,.07),rgba(255,255,255,.022) 48%)}
.v-backstage-event[data-type="narrative.committed"] .v-backstage-event-type{border-color:rgba(226,143,87,.28);background:rgba(218,112,44,.13);color:#f0be96}
.v-backstage-event[data-type="narrative.committed"] .v-backstage-event-text{color:#ebdfd1;line-height:1.85}
.v-backstage-event[data-type="character.action_failed"],.v-backstage-event[data-type="runtime.error"]{border-left-color:rgba(225,138,128,.6);background:linear-gradient(100deg,rgba(160,73,63,.09),rgba(255,255,255,.018) 52%)}
.v-backstage-event[data-type="character.action_failed"] .v-backstage-event-type,.v-backstage-event[data-type="runtime.error"] .v-backstage-event-type{border-color:rgba(225,138,128,.24);background:rgba(170,78,69,.12);color:#e9b0a8}
.v-backstage-event[data-type="runtime.interrupted"]{border-left-color:rgba(225,184,120,.55)}
.v-backstage-event[data-type="runtime.interrupted"] .v-backstage-event-type{color:#e0bf8d}
.v-backstage-event[data-type="character.moved"]{border-left-color:rgba(135,175,173,.5)}
.v-backstage-event[data-type="character.moved"] .v-backstage-event-type{border-color:rgba(135,175,173,.2);background:rgba(112,150,148,.1);color:#a9c9c6}
.v-backstage-event[data-type="relationship.changed"]{border-left-color:rgba(203,155,182,.52)}
.v-backstage-event[data-type="relationship.changed"] .v-backstage-event-type{border-color:rgba(203,155,182,.2);background:rgba(160,110,140,.11);color:#dab1c7}
.v-backstage-event[data-type="plot.changed"]{border-left-color:rgba(213,178,112,.52)}
.v-backstage-event[data-type="plot.changed"] .v-backstage-event-type{border-color:rgba(213,178,112,.22);background:rgba(160,130,70,.1);color:#e0c48d}
.v-backstage-event[data-type="world.environment_changed"]{border-left-color:rgba(143,191,166,.52)}
.v-backstage-event[data-type="world.environment_changed"] .v-backstage-event-type{border-color:rgba(143,191,166,.22);background:rgba(112,158,134,.1);color:#a8ceb9}
.v-backstage-event[data-type="director.intervention"]{border-left-color:rgba(180,158,207,.5)}
.v-backstage-event[data-type="director.intervention"] .v-backstage-event-type{border-color:rgba(180,158,207,.2);background:rgba(143,119,173,.11);color:#cebde0}
.v-backstage-event[data-type="schedule.fired"]{border-left-color:rgba(181,170,134,.48)}
.v-backstage-event[data-type="schedule.fired"] .v-backstage-event-type{color:#d5c8a5}

.v-backstage-memory-stats{display:flex;align-items:center;flex-wrap:wrap;gap:7px 10px;min-width:0;padding:9px 10px;border:1px solid var(--vbs-line);border-radius:10px;background:linear-gradient(130deg,rgba(255,255,255,.04),rgba(255,255,255,.016))}
.v-backstage-memory-total{display:inline-flex;align-items:baseline;gap:4px;flex:none}
.v-backstage-memory-total-label{font:500 10px/1.4 var(--vbs-ui);letter-spacing:.055em;color:#bca992}
.v-backstage-memory-total-value{margin-left:2px;font:600 18px/1.1 var(--vbs-mono);color:#f2ddc4;font-variant-numeric:tabular-nums}
.v-backstage-memory-total-unit{font:400 9px/1.4 var(--vbs-ui);color:#918477}
.v-backstage-memory-types{display:flex;align-items:center;flex-wrap:wrap;gap:4px;min-width:0}
.v-backstage-stat-tag{display:inline-flex;align-items:center;padding:2px 6px;border:1px solid rgba(255,233,210,.075);border-radius:999px;background:rgba(0,0,0,.15);color:#bda992;font:400 9px/1.5 var(--vbs-mono);letter-spacing:.015em;overflow-wrap:anywhere}
.v-backstage-memories{gap:7px}
.v-backstage-memory{display:flex;flex-direction:column;gap:5px;min-width:0;padding:9px 10px;border:1px solid var(--vbs-line);border-radius:10px;background:linear-gradient(150deg,rgba(255,255,255,.034),rgba(255,255,255,.015))}
.v-backstage-memory.is-inactive{opacity:.62}
.v-backstage-memory[data-memory-status="retracted"] .v-backstage-memory-content{text-decoration:line-through;text-decoration-color:rgba(255,233,210,.25)}
.v-backstage-memory-head{display:flex;align-items:center;flex-wrap:wrap;gap:4px;min-width:0}
.v-backstage-memory-kind,.v-backstage-memory-status,.v-backstage-memory-confirmed{display:inline-flex;align-items:center;padding:1px 6px;border:1px solid rgba(255,233,210,.09);border-radius:5px;background:rgba(255,255,255,.03);color:#c5b39e;font:500 9px/1.55 var(--vbs-ui);letter-spacing:.025em;white-space:nowrap}
.v-backstage-memory-kind{font-family:var(--vbs-mono);border-color:rgba(226,143,87,.22);background:rgba(226,143,87,.09);color:#e9b88e}
.v-backstage-memory[data-memory-type="rumor"] .v-backstage-memory-kind{border-color:rgba(225,184,120,.26);background:rgba(174,137,76,.11);color:#e8c58d}
.v-backstage-memory[data-memory-type="speculation"] .v-backstage-memory-kind{border-color:rgba(180,158,207,.24);background:rgba(143,119,173,.11);color:#cebde0}
.v-backstage-memory[data-memory-type="character_belief"] .v-backstage-memory-kind{border-color:rgba(135,175,173,.24);background:rgba(112,150,148,.1);color:#aecbc8}
.v-backstage-memory-status{font-family:var(--vbs-mono);color:#a8c8b6}
.v-backstage-memory-confirmed{border-radius:999px;color:#9b8d7e}
.v-backstage-memory-confirmed.is-confirmed{border-color:rgba(143,191,166,.24);background:rgba(143,191,166,.09);color:#a9d0bb}
.v-backstage-memory-content{margin:0;min-width:0;font:400 11px/1.8 var(--vbs-ui);letter-spacing:.015em;color:#e2d5c4;white-space:pre-wrap;overflow-wrap:anywhere}
.v-backstage-memory-foot{display:flex;align-items:baseline;flex-wrap:wrap;gap:2px 10px;min-width:0;padding-top:4px;border-top:1px solid var(--vbs-line-soft);color:#8f8275;font:400 9.5px/1.65 var(--vbs-ui);letter-spacing:.015em}
.v-backstage-memory-foot b{font-weight:500;color:#c6b29a;overflow-wrap:anywhere}
.v-backstage-memory-type-tag{display:inline-flex;align-items:center;gap:4px}
.v-backstage-memory-type-tag::before{content:"";flex:none;width:6px;height:6px;border-radius:50%;background:#8b9ba8}
.v-backstage-memory-type-tag[data-memory-type="fact"]::before{background:#58bfb6}
.v-backstage-memory-type-tag[data-memory-type="character_belief"]::before{background:#a58bd3}
.v-backstage-memory-type-tag[data-memory-type="speculation"]::before{background:#d8b565}
.v-backstage-memory-type-tag[data-memory-type="rumor"]::before{background:#e28779}
.v-backstage-memory-graph-head{display:flex;flex-direction:column;gap:3px;min-width:0}
.v-backstage-memory-graph-title-row{display:flex;align-items:center;flex-wrap:wrap;gap:5px 8px;min-width:0}
.v-backstage-memory-mode-badge{display:inline-flex;align-items:center;padding:2px 7px;border:1px solid rgba(255,233,210,.12);border-radius:999px;background:rgba(255,255,255,.03);color:#c8b7a3;font:500 9.5px/1.55 var(--vbs-ui);letter-spacing:.02em;white-space:nowrap}
.v-backstage-memory-mode-badge.is-vector{border-color:rgba(111,199,203,.3);background:rgba(82,158,163,.12);color:#a9dcdb}
.v-backstage-memory-mode-badge.is-keyword{border-color:rgba(223,184,108,.3);background:rgba(180,141,80,.12);color:#ecd0a0}
.v-backstage-memory-refreshing{flex:none;margin-left:auto;color:#a89886;font:400 9px/1.5 var(--vbs-ui);letter-spacing:.025em;white-space:nowrap}
.v-backstage-memory-caption{margin:0;min-width:0;color:#aa9d8d;font:400 10px/1.7 var(--vbs-ui);letter-spacing:.012em;overflow-wrap:anywhere}
.v-backstage-memory-caption.is-fallback{color:#c7ad8c}
.v-backstage-memory-embedding{display:flex;align-items:center;flex-wrap:wrap;gap:5px 8px;min-width:0;padding:7px 9px;border:1px solid var(--vbs-line-soft);border-radius:9px;background:rgba(255,255,255,.018)}
.v-backstage-memory-embedding-chips{display:flex;align-items:center;flex-wrap:wrap;gap:4px 5px;min-width:0}
.v-backstage-embed-chip[data-embed-state="done"]{color:#a7cbbb;border-color:rgba(143,191,166,.16)}
.v-backstage-embed-chip[data-embed-state="pending"].is-warn{color:#e4c087;border-color:rgba(225,184,120,.25);background:rgba(180,140,80,.09)}
.v-backstage-embed-chip[data-embed-state="failed"].is-bad{color:#ecaea6;border-color:rgba(225,138,128,.3);background:rgba(170,78,69,.12)}
.v-backstage-embed-chip[data-embed-state="skipped"]{color:#9b9084}
.v-backstage-memory-embedding-model{min-width:0;color:#8d8175;font:400 9px/1.6 var(--vbs-mono);letter-spacing:.015em;overflow-wrap:anywhere}
.v-backstage-memory-paused{flex-basis:100%;min-width:0;color:#dfbd8d;font:400 9.5px/1.65 var(--vbs-ui);letter-spacing:.012em;overflow-wrap:anywhere}
.v-backstage-memory-controls{display:flex;flex-direction:column;gap:9px;min-width:0;padding:10px 11px 11px;border:1px solid var(--vbs-line);border-radius:11px;background:rgba(255,255,255,.022)}
.v-backstage-memory-threshold{display:flex;flex-direction:column;gap:4px;min-width:0}
.v-backstage-memory-threshold-head{display:flex;align-items:baseline;justify-content:space-between;gap:8px;min-width:0;color:#d9c5ad;font:500 10px/1.5 var(--vbs-ui);letter-spacing:.025em}
.v-backstage-memory-threshold-value{flex:none;color:#f0c497;font:500 11px/1.4 var(--vbs-mono);font-variant-numeric:tabular-nums}
.v-backstage-memory-threshold input[type="range"]{display:block;width:100%;height:18px;margin:0;padding:0;accent-color:#e29a69;cursor:pointer;color-scheme:dark}
.v-backstage-memory-threshold input[type="range"]:focus-visible{outline:1px solid rgba(240,172,117,.72);outline-offset:3px}
.v-backstage-memory-threshold input[type="range"]:disabled{opacity:.45;cursor:not-allowed}
.v-backstage-memory-actions{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:6px;min-width:0}
.v-backstage-memory-action{width:100%}
.v-backstage-memory-action.is-resume{border-color:rgba(143,191,166,.32);background:rgba(143,191,166,.08);color:#b6d6c4}
.v-backstage-memory-action.is-resume:hover:not(:disabled){border-color:rgba(143,191,166,.52);background:rgba(143,191,166,.14);color:#d5eee0}
.v-backstage-memory-graph-meta{padding:0 2px}
.v-backstage-memory-shown-note{color:#b59f89}
.v-backstage-memory-detail{margin-top:1px}
.v-backstage-memory-detail .v-backstage-memory-content{line-height:1.85}

.v-backstage-usage-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:6px;min-width:0}
.v-backstage-usage{display:flex;flex-direction:column;gap:3px;min-width:0;padding:8px 9px;border:1px solid var(--vbs-line);border-radius:9px;background:linear-gradient(145deg,rgba(255,255,255,.045),rgba(255,255,255,.015))}
.v-backstage-usage-label{min-width:0;color:#a69684;font:500 9px/1.4 var(--vbs-ui);letter-spacing:.03em;overflow-wrap:break-word}
.v-backstage-usage-value{min-width:0;color:#f0e0cd;font:600 15px/1.3 var(--vbs-mono);letter-spacing:-.01em;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
.v-backstage-usage[data-usage-metric="totalTokens"] .v-backstage-usage-value{color:#f5d8b9}
.v-backstage-usage-unit{margin-left:3px;color:#9d8f80;font:400 9px/1 var(--vbs-mono);letter-spacing:0}
.v-backstage-pricing-note{margin:0;padding:6px 8px;border:1px solid rgba(255,233,210,.055);border-radius:7px;background:rgba(255,255,255,.022);color:#a19484;font:400 9.5px/1.65 var(--vbs-ui);letter-spacing:.015em;overflow-wrap:anywhere}
.v-backstage-usage-groups{border:1px solid rgba(255,233,210,.075);border-radius:9px;background:rgba(255,255,255,.018);padding:0 9px}
.v-backstage-usage-groups-summary{padding:7px 0;color:#c9b6a0;font:500 10px/1.5 var(--vbs-ui);letter-spacing:.035em;cursor:pointer;user-select:none}
.v-backstage-usage-groups[open] .v-backstage-usage-groups-summary{border-bottom:1px solid var(--vbs-line-soft);margin-bottom:7px}
.v-backstage-usage-group-list{display:flex;flex-direction:column;gap:8px;padding-bottom:8px}
.v-backstage-usage-group{display:flex;flex-direction:column;gap:2px;min-width:0}
.v-backstage-usage-group-title{color:#a89886;font:600 9px/1.6 var(--vbs-ui);letter-spacing:.055em}
.v-backstage-usage-row{display:flex;align-items:baseline;justify-content:space-between;flex-wrap:wrap;gap:1px 8px;min-width:0;line-height:1.6}
.v-backstage-usage-row-name{min-width:0;color:#d9c4aa;font:500 9.5px/1.6 var(--vbs-mono);overflow-wrap:anywhere}
.v-backstage-usage-row-stats{min-width:0;color:#9e9080;font:400 9px/1.6 var(--vbs-mono);font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
.v-backstage-calls-head{margin-top:2px}
.v-backstage-calls{gap:7px}
.v-backstage-call{display:flex;flex-direction:column;gap:5px;min-width:0;padding:9px 10px;border:1px solid var(--vbs-line);border-radius:10px;background:linear-gradient(150deg,rgba(255,255,255,.034),rgba(255,255,255,.015))}
.v-backstage-call[data-call-status="error"]{border-color:rgba(225,138,128,.24);background:linear-gradient(150deg,rgba(150,69,60,.11),rgba(255,255,255,.015))}
.v-backstage-call-head{display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0}
.v-backstage-call-headline{display:flex;align-items:center;flex-wrap:wrap;gap:3px 6px;min-width:0}
.v-backstage-call-role{color:#f0d4b6;font:600 10.5px/1.5 var(--vbs-ui);letter-spacing:.035em;overflow-wrap:anywhere}
.v-backstage-call-actor{padding:1px 5px;border:1px solid rgba(255,233,210,.065);border-radius:4px;background:rgba(255,255,255,.04);color:#bdaa94;font:500 9.5px/1.5 var(--vbs-mono);overflow-wrap:anywhere}
.v-backstage-call-attempt{color:#e6bd8f;font:500 9px/1.5 var(--vbs-mono);white-space:nowrap}
.v-backstage-call-status{flex:none;display:inline-flex;align-items:center;padding:1px 6px;border:1px solid rgba(255,233,210,.11);border-radius:999px;background:rgba(255,255,255,.035);color:#c7b6a4;font:600 9px/1.5 var(--vbs-mono);letter-spacing:.025em;white-space:nowrap}
.v-backstage-call-status.is-ok{border-color:rgba(143,191,166,.26);background:rgba(143,191,166,.09);color:#a8d0bb}
.v-backstage-call-status.is-error{border-color:rgba(225,138,128,.32);background:rgba(170,78,69,.14);color:#f0b4ac}
.v-backstage-call-status.is-cancelled{border-color:rgba(225,184,120,.25);background:rgba(180,140,80,.09);color:#dfc28f}
.v-backstage-call-model{min-width:0;color:#e2d4c3;font:500 11px/1.5 var(--vbs-mono);overflow-wrap:anywhere}
.v-backstage-call-metrics{display:flex;align-items:baseline;flex-wrap:wrap;gap:1px 10px;min-width:0;color:#cfbda8;font:500 10px/1.55 var(--vbs-mono);font-variant-numeric:tabular-nums}
.v-backstage-call-tokens,.v-backstage-call-latency{min-width:0;overflow-wrap:anywhere}
.v-backstage-call-cached{color:#9f9284;font-weight:400}
.v-backstage-call-provenance{display:flex;flex-wrap:wrap;gap:3px 5px;min-width:0;padding-top:5px;border-top:1px dashed rgba(255,233,210,.075)}
.v-backstage-call-prov{display:inline-block;max-width:100%;padding:1px 5px;border-radius:4px;background:rgba(0,0,0,.16);color:#938678;font:400 8.5px/1.6 var(--vbs-mono);overflow-wrap:anywhere}
.v-backstage-call-excerpt{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:3;overflow:hidden;max-height:calc(1.65em * 3 + 10px);margin:0;padding:5px 7px;border-left:2px solid rgba(226,177,132,.22);border-radius:0 6px 6px 0;background:rgba(0,0,0,.16);color:#b9aa99;font:400 10px/1.65 var(--vbs-ui);white-space:pre-wrap;overflow-wrap:anywhere}
.v-backstage-call-excerpt.is-error{border-left-color:rgba(225,138,128,.55);background:rgba(140,63,55,.12);color:#e6b1a9}
.v-backstage-pane-pacing{gap:10px}
.v-backstage-pacing-status{display:flex;flex-direction:column;gap:3px;min-width:0;padding:11px 12px 12px;border:1px solid rgba(240,188,139,.18);border-radius:11px;background:linear-gradient(150deg,rgba(79,48,31,.28),rgba(255,255,255,.025) 58%,rgba(255,255,255,.014));box-shadow:inset 0 1px 0 rgba(255,235,215,.035)}
.v-backstage-pacing-status-head{display:flex;align-items:center;gap:6px;min-width:0}
.v-backstage-pacing-status-dot{flex:none;width:6px;height:6px;border-radius:50%;background:#93877b;box-shadow:0 0 0 3px rgba(147,135,123,.1)}
.v-backstage-pacing-status-dot.is-auto{background:#e1a36f;box-shadow:0 0 0 3px rgba(225,163,111,.12)}
.v-backstage-pacing-status-dot.is-running{background:#f0bd83;animation:v-backstage-pulse 1.2s ease-in-out infinite}
.v-backstage-pacing-status-kicker{font:500 9px/1.5 var(--vbs-ui);letter-spacing:.07em;color:#ad9a84}
.v-backstage-pacing-state{min-width:0;font:600 16px/1.4 var(--vbs-ui);letter-spacing:.025em;color:#f5e6d3;overflow-wrap:anywhere}
.v-backstage-pacing-countdown{min-width:0;font:500 11.5px/1.6 var(--vbs-mono);font-variant-numeric:tabular-nums;color:#efbb8a;overflow-wrap:anywhere}
.v-backstage-pacing-summary{display:block;min-width:0;margin-top:2px;padding-top:6px;border-top:1px solid var(--vbs-line-soft);color:#b7a48f;font:400 10px/1.65 var(--vbs-ui);letter-spacing:.015em;overflow-wrap:anywhere}
.v-backstage-pacing-actions{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:6px;min-width:0}
.v-backstage-pacing-btn{display:inline-flex;align-items:center;justify-content:center;min-width:0;min-height:32px;padding:5px 6px;border:1px solid rgba(255,233,210,.13);border-radius:8px;background:rgba(255,255,255,.035);color:#d8c8b5;font:500 10.5px/1.4 var(--vbs-ui);letter-spacing:.015em;text-align:center;cursor:pointer;transition:background .15s ease,border-color .15s ease,color .15s ease,opacity .15s ease;overflow-wrap:anywhere}
.v-backstage-pacing-btn:hover:not(:disabled){border-color:rgba(240,188,139,.36);background:rgba(226,143,87,.09);color:#ffe6ce}
.v-backstage-pacing-btn.is-primary{border-color:rgba(226,143,87,.42);background:linear-gradient(135deg,rgba(226,143,87,.24),rgba(218,112,44,.13));color:#ffe0c2}
.v-backstage-pacing-btn.is-primary:hover:not(:disabled){border-color:rgba(240,169,112,.65);background:linear-gradient(135deg,rgba(226,143,87,.34),rgba(218,112,44,.2))}
.v-backstage-pacing-btn.is-stop{border-color:rgba(225,138,128,.27);color:#e9b2aa}
.v-backstage-pacing-btn.is-stop:hover:not(:disabled){border-color:rgba(225,138,128,.5);background:rgba(160,73,63,.14);color:#ffd0c8}
.v-backstage-pacing-btn:disabled{opacity:.38;cursor:not-allowed}
.v-backstage-pacing-form{display:flex;flex-direction:column;gap:9px;min-width:0;padding:11px 12px 12px;border:1px solid var(--vbs-line);border-radius:11px;background:rgba(255,255,255,.024)}
.v-backstage-pacing-form-head{display:flex;align-items:baseline;justify-content:space-between;gap:8px;min-width:0}
.v-backstage-pacing-field{display:flex;flex-direction:column;gap:4px;min-width:0}
.v-backstage-pacing-label{font:500 10.5px/1.5 var(--vbs-ui);letter-spacing:.025em;color:#d9c5ad}
.v-backstage-pacing-control-row{display:flex;align-items:stretch;gap:6px;min-width:0}
.v-backstage-pacing-control-row.is-minutes{max-width:190px}
.v-backstage-pacing-input{flex:1 1 90px;min-width:0;width:100%;height:32px;padding:4px 9px;border:1px solid rgba(255,235,215,.14);border-radius:7px;background:rgba(11,13,15,.4);color:#f3e4d2;font:500 12px/1.4 var(--vbs-mono);font-variant-numeric:tabular-nums;outline:0;transition:border-color .15s ease,box-shadow .15s ease}
.v-backstage-pacing-input:hover:not(:disabled){border-color:rgba(240,188,139,.3)}
.v-backstage-pacing-input:focus{border-color:rgba(240,172,117,.65);box-shadow:0 0 0 2px rgba(226,143,87,.1)}
.v-backstage-pacing-input:disabled{opacity:.5;cursor:wait}
.v-backstage-pacing-select{flex:none;height:32px;min-width:64px;padding:4px 8px;border:1px solid rgba(255,235,215,.14);border-radius:7px;background-color:#1e1b19;color:#f0dfcb;font:500 11px/1.4 var(--vbs-ui);color-scheme:dark;outline:0;cursor:pointer}
.v-backstage-pacing-select:focus{border-color:rgba(240,172,117,.65);box-shadow:0 0 0 2px rgba(226,143,87,.1)}
.v-backstage-pacing-select:disabled{opacity:.5;cursor:wait}
.v-backstage-pacing-unit{flex:none;display:inline-flex;align-items:center;padding:0 2px;color:#a69785;font:400 10px/1.5 var(--vbs-ui);white-space:nowrap}
.v-backstage-pacing-help{color:#928678;font:400 9.5px/1.6 var(--vbs-ui);letter-spacing:.012em;overflow-wrap:anywhere}
.v-backstage-pacing-save{align-self:flex-start;min-height:32px;margin-top:1px;padding:5px 16px;border:1px solid rgba(226,143,87,.5);border-radius:8px;background:linear-gradient(135deg,#dc8953,#bd6c3e);color:#21150f;font:600 11px/1.4 var(--vbs-ui);letter-spacing:.025em;cursor:pointer;transition:filter .15s ease,opacity .15s ease}
.v-backstage-pacing-save:hover:not(:disabled){filter:brightness(1.08)}
.v-backstage-pacing-save:disabled{opacity:.5;cursor:not-allowed}
.v-backstage-pacing-note{margin:0;color:#8f8375;font:400 9.5px/1.65 var(--vbs-ui);letter-spacing:.012em;overflow-wrap:anywhere}
.v-backstage-pacing-info{display:flex;flex-direction:column;gap:7px;min-width:0;padding:10px 12px 11px;border:1px solid var(--vbs-line-soft);border-radius:11px;background:rgba(255,255,255,.018)}
.v-backstage-pacing-policy{margin:0;padding:7px 9px;border-left:2px solid rgba(226,143,87,.36);border-radius:0 7px 7px 0;background:rgba(0,0,0,.14);color:#c2b29f;font:400 10.5px/1.75 var(--vbs-ui);letter-spacing:.012em;overflow-wrap:anywhere}
.v-backstage-pacing-selection{display:flex;flex-direction:column;gap:2px;min-width:0;padding:8px 9px;border:1px solid rgba(255,233,210,.075);border-radius:8px;background:rgba(0,0,0,.14)}
.v-backstage-pacing-selection-source{font:500 10.5px/1.6 var(--vbs-ui);letter-spacing:.025em;color:#eac49f}
.v-backstage-pacing-selection[data-source="fallback"] .v-backstage-pacing-selection-source{color:#b7cdbf}
.v-backstage-pacing-selection-actors{color:#d8c8b5;font:400 10.5px/1.65 var(--vbs-ui);overflow-wrap:anywhere}
.v-backstage-pacing-selection-summary{margin:2px 0 0;color:#aa9b8a;font:400 10px/1.7 var(--vbs-ui);overflow-wrap:anywhere}
.v-backstage-pacing-selection.is-empty{color:#958878;font:400 10px/1.6 var(--vbs-ui)}
@keyframes v-backstage-pulse{0%,100%{opacity:.45}50%{opacity:1}}
@media (max-width:430px){
  .v-backstage-tabs{gap:3px;padding:0 10px 9px}
  .v-backstage-tab{gap:2px;padding:0 2px;font-size:10px}
  .v-backstage-tab-count{min-width:15px;padding:0 3px;font-size:8px}
}
@media (max-width:380px){
  .v-backstage-tabs{grid-template-columns:repeat(3,minmax(0,1fr));row-gap:4px}
  .v-backstage-pacing-actions{gap:5px}
  .v-backstage-pacing-btn{padding:5px 4px;font-size:10px}
}
@media (max-width:360px){
  .v-backstage-head{padding:13px 12px 10px}
  .v-backstage-heading-title{font-size:17px}
  .v-backstage-tabs{gap:3px;padding:0 10px 9px}
  .v-backstage-tab{gap:2px;padding:0 2px;font-size:10.5px}
  .v-backstage-tab-count{min-width:15px;padding:0 3px;font-size:8.5px}
  .v-backstage-pane{padding:10px 10px 16px}
  .v-backstage-actor{padding:9px 9px 10px}
  .v-backstage-usage-grid{gap:5px}
  .v-backstage-usage{padding:7px 7px}
  .v-backstage-usage-label{font-size:8.5px}
  .v-backstage-usage-value{font-size:14px}
}
@media (max-width:330px){
  .v-backstage-tabs{grid-template-columns:repeat(3,minmax(0,1fr))}
  .v-backstage-pacing-status{padding:10px}
  .v-backstage-pacing-form,.v-backstage-pacing-info{padding:10px}
}
@media (prefers-reduced-motion:reduce){
  .v-backstage *,.v-backstage *::before,.v-backstage *::after{animation:none!important;transition:none!important}
}
</style>
