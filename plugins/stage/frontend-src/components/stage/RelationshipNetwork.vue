<script setup lang="ts">
import { computed, reactive, ref, type PropType } from 'vue';

type RelDim = 'affinity' | 'trust' | 'tension' | 'respect';
interface RelNode { id: string; name: string; glyph: string; kind: 'actor' | 'player'; actor: any; x: number; y: number; r: number; displayName: string; }

const props = defineProps<{
  characters?: any[];
  relationships?: any[];
  player?: any;
  selectedId?: string | null;
}>();
const emit = defineEmits<{ select: [id: string | null] }>();

const REL_DIMS: ReadonlyArray<{ key: RelDim; label: string; color: string }> = [
  { key: 'affinity', label: '好感', color: '#ee958d' },
  { key: 'trust', label: '信任', color: '#6fc7cb' },
  { key: 'tension', label: '紧张', color: '#e76d6d' },
  { key: 'respect', label: '尊重', color: '#dfb86c' },
];
const DIM_COLORS: Record<RelDim, string> = { affinity: '#ee958d', trust: '#6fc7cb', tension: '#e76d6d', respect: '#dfb86c' };
const activeDims = reactive<Record<RelDim, boolean>>({ affinity: true, trust: true, tension: true, respect: true });

const VIEW_W = 420;
const VIEW_H = 310;
const CX = VIEW_W / 2;
const CY = 152;
const uid = Math.random().toString(36).slice(2, 9);

function scalar(value: any): string {
  return typeof value === 'string' ? value.trim() : (typeof value === 'number' && Number.isFinite(value) ? String(value) : '');
}

function firstGlyph(value: string): string {
  return Array.from(value.trim())[0]?.toUpperCase() || '?';
}

function displayName(value: string): string {
  const chars = Array.from(value);
  return chars.length > 6 ? `${chars.slice(0, 5).join('')}…` : value;
}

function fmtSigned(value: number): string {
  const n = Math.round(value * 100) / 100;
  return n > 0 ? `+${n}` : String(n);
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

function ringPositions(count: number, rx: number, ry: number, phase = 0): Array<{ x: number; y: number }> {
  if (count <= 0) return [];
  return Array.from({ length: count }, (_, i) => {
    const angle = -Math.PI / 2 + phase + (i * Math.PI * 2) / count;
    return { x: CX + Math.cos(angle) * rx, y: CY + Math.sin(angle) * ry };
  });
}

function spreadPositions(count: number): Array<{ x: number; y: number }> {
  if (count <= 12) return ringPositions(count, 142, 94);
  const out: Array<{ x: number; y: number }> = [];
  let placed = 0;
  for (let level = 0; placed < count && level < 8; level += 1) {
    const take = Math.min(12, count - placed);
    const scale = 0.74 ** level;
    out.push(...ringPositions(take, 144 * scale, 96 * scale, level * (Math.PI / 12)));
    placed += take;
  }
  return out;
}

function toNode(raw: any, kind: 'actor' | 'player', x: number, y: number, r: number): RelNode | null {
  const id = scalar(raw?.id);
  if (!id) return null;
  const name = kind === 'player' ? (scalar(raw?.name) || '你') : (scalar(raw?.name) || id);
  return { id, name, glyph: firstGlyph(name), kind, actor: raw, x, y, r, displayName: displayName(name) };
}

const playerId = computed(() => (props.player ? scalar(props.player.id) || 'player' : ''));
const playerRaw = computed(() => (props.player ? { ...props.player, id: playerId.value } : null));

const nodes = computed<RelNode[]>(() => {
  const actors: RelNode[] = [];
  const seen = new Set<string>();
  for (const raw of Array.isArray(props.characters) ? props.characters : []) {
    if (!raw || typeof raw !== 'object') continue;
    const id = scalar(raw.id);
    if (!id || raw.isPlayer || id === playerId.value || seen.has(id)) continue;
    seen.add(id);
    actors.push({ id, name: scalar(raw.name) || id, glyph: firstGlyph(scalar(raw.name) || id), kind: 'actor', actor: raw, x: 0, y: 0, r: 18, displayName: '' });
  }
  for (const actor of actors) actor.displayName = displayName(actor.name);
  const player = playerRaw.value;
  if (!player) {
    const baseRadius = actors.length > 20 ? 13 : actors.length > 10 ? 15 : 18;
    return actors.map((actor, i) => ({ ...actor, ...spreadPositions(actors.length)[i], r: baseRadius }));
  }
  if (actors.length <= 8) {
    const spots = ringPositions(actors.length, 142, 94);
    const placedActors = actors.map((actor, i) => ({ ...actor, ...spots[i], r: 18 }));
    const center = toNode(player, 'player', CX, CY, 23);
    return center ? [...placedActors, center] : placedActors;
  }
  const combined: RelNode[] = [
    ...actors,
    ...(toNode(player, 'player', 0, 0, 18) ? [toNode(player, 'player', 0, 0, 18) as RelNode] : []),
  ];
  const baseActor = combined.length > 20 ? 13 : combined.length > 10 ? 15 : 18;
  const spots = spreadPositions(combined.length);
  return combined.map((node, i) => ({ ...node, ...spots[i], r: node.kind === 'player' ? Math.min(23, baseActor + 5) : baseActor }));
});

const nodeMap = computed(() => new Map(nodes.value.map((n) => [n.id, n] as const)));

const edges = computed(() => {
  const map = nodeMap.value;
  const out: Array<{ key: string; from: string; to: string; dim: RelDim; label: string; color: string; value: number; width: number; opacity: number; path: string; title: string }> = [];
  for (const rel of Array.isArray(props.relationships) ? props.relationships : []) {
    if (!rel || typeof rel !== 'object') continue;
    const from = scalar(rel.from);
    const to = scalar(rel.to);
    if (!from || !to || from === to) continue;
    const a = map.get(from);
    const b = map.get(to);
    if (!a || !b) continue;
    const forward = from < to;
    const sPos = forward ? a : b;
    const tPos = forward ? b : a;
    let dx = tPos.x - sPos.x;
    let dy = tPos.y - sPos.y;
    const chord = Math.hypot(dx, dy);
    if (chord < 1e-6) continue;
    dx /= chord; dy /= chord;
    const normalX = -dy;
    const normalY = dx;
    const midX = (a.x + b.x) / 2;
    const midY = (a.y + b.y) / 2;
    for (let dimIndex = 0; dimIndex < REL_DIMS.length; dimIndex += 1) {
      const dim = REL_DIMS[dimIndex];
      if (!activeDims[dim.key]) continue;
      const rawValue = Number(rel[dim.key]);
      if (!Number.isFinite(rawValue) || Math.abs(rawValue) <= 1e-6) continue;
      const apex = (forward ? 1 : -1) * (dimIndex + 1) * 10;
      const ctrlX = midX + normalX * apex * 2;
      const ctrlY = midY + normalY * apex * 2;
      let sx = ctrlX - a.x;
      let sy = ctrlY - a.y;
      const startLen = Math.hypot(sx, sy) || 1;
      sx /= startLen; sy /= startLen;
      let ex = b.x - ctrlX;
      let ey = b.y - ctrlY;
      const endLen = Math.hypot(ex, ey) || 1;
      ex /= endLen; ey /= endLen;
      const startX = a.x + sx * (a.r + 1.2);
      const startY = a.y + sy * (a.r + 1.2);
      const endX = b.x - ex * (b.r + 3.4);
      const endY = b.y - ey * (b.r + 3.4);
      const magnitude = Math.abs(rawValue);
      out.push({
        key: `${from}|${to}|${dim.key}`,
        from,
        to,
        dim: dim.key,
        label: dim.label,
        color: DIM_COLORS[dim.key],
        value: rawValue,
        width: 1.2 + Math.min(magnitude * 0.9, 3.3),
        opacity: 0.6 + Math.min(magnitude / 12, 0.32),
        path: `M ${round(startX)} ${round(startY)} Q ${round(ctrlX)} ${round(ctrlY)} ${round(endX)} ${round(endY)}`,
        title: `${a.name} → ${b.name} · ${dim.label} ${fmtSigned(rawValue)}`,
      });
    }
  }
  return out;
});

const hasAnyRelation = computed(() => {
  for (const rel of Array.isArray(props.relationships) ? props.relationships : []) {
    if (!rel || typeof rel !== 'object') continue;
    const from = scalar(rel.from);
    const to = scalar(rel.to);
    if (!nodeMap.value.has(from) || !nodeMap.value.has(to) || from === to) continue;
    if (REL_DIMS.some((dim) => Math.abs(Number(rel[dim.key])) > 1e-6)) return true;
  }
  return false;
});

const emptyEdgeNote = computed(() => {
  if (hasAnyRelation.value) return edges.value.length ? '' : '当前筛选下没有关系线，可勾选其他维度。';
  return '尚无关系变化；点击角色查看状态。';
});

function markerId(dim: RelDim): string {
  return `v-rel-arrow-${uid}-${dim}`;
}

function edgeClass(edge: { from: string; to: string }): Record<string, boolean> {
  const selected = props.selectedId;
  if (!selected) return {};
  const incident = edge.from === selected || edge.to === selected;
  return { 'is-incident': incident, 'is-muted': !incident };
}

const zoom = ref(1);
const pan = reactive({ x: 0, y: 0 });
const panning = ref(false);
const svgEl = ref<SVGSVGElement | null>(null);
let panStartX = 0;
let panStartY = 0;
let panOriginX = 0;
let panOriginY = 0;
let panScale = 1;
let movedDuringPan = false;
let suppressBackgroundClick = false;

const contentTransform = computed(() => `translate(${round(CX + pan.x)} ${round(CY + pan.y)}) scale(${zoom.value}) translate(${-CX} ${-CY})`);

function clampZoom(value: number): number {
  return Math.min(2.2, Math.max(0.7, Math.round(value * 100) / 100));
}

function zoomBy(factor: number) {
  zoom.value = clampZoom(zoom.value * factor);
}

function resetView() {
  zoom.value = 1;
  pan.x = 0;
  pan.y = 0;
}

function onWheel(event: WheelEvent) {
  zoomBy(event.deltaY < 0 ? 1.1 : 1 / 1.1);
}

function onPanStart(event: PointerEvent) {
  if (event.button !== 0) return;
  const target = event.target as Element | null;
  if (target && typeof target.closest === 'function' && target.closest('.v-rel-node')) return;
  const svg = event.currentTarget as SVGSVGElement | null;
  if (!svg) return;
  panning.value = true;
  movedDuringPan = false;
  panStartX = event.clientX;
  panStartY = event.clientY;
  panOriginX = pan.x;
  panOriginY = pan.y;
  const ctm = svg.getScreenCTM();
  panScale = ctm && ctm.a ? ctm.a : 1;
  try { svg.setPointerCapture(event.pointerId); } catch { /* pointer capture is best effort */ }
}

function onPanMove(event: PointerEvent) {
  if (!panning.value) return;
  const dx = (event.clientX - panStartX) / panScale;
  const dy = (event.clientY - panStartY) / panScale;
  if (Math.abs(dx) > 2 || Math.abs(dy) > 2) movedDuringPan = true;
  pan.x = panOriginX + dx;
  pan.y = panOriginY + dy;
}

function onPanEnd(event: PointerEvent) {
  if (!panning.value) return;
  panning.value = false;
  suppressBackgroundClick = movedDuringPan;
  const svg = event.currentTarget as SVGSVGElement | null;
  try { svg?.releasePointerCapture(event.pointerId); } catch { /* ignore */ }
  window.setTimeout(() => { suppressBackgroundClick = false; }, 0);
}

function onBackgroundClick(event: MouseEvent) {
  if (event.target !== event.currentTarget) return;
  if (suppressBackgroundClick) { suppressBackgroundClick = false; return; }
  emit('select', null);
}
</script>

<template>
  <div class="v-rel-network" data-testid="relationship-network">
    <div class="v-rel-toolbar">
      <span class="v-rel-toolbar-label">关系维度</span>
      <div class="v-rel-dims" role="group" aria-label="关系维度筛选">
        <label v-for="dim in REL_DIMS" :key="dim.key" class="v-rel-dim" :class="{ 'is-off': !activeDims[dim.key] }" :style="{ '--rel-dim': dim.color }">
          <input v-model="activeDims[dim.key]" type="checkbox" :data-relation-dim="dim.key" :aria-label="`显示${dim.label}关系`" />
          <span class="v-rel-dim-dot" aria-hidden="true"></span>
          <span class="v-rel-dim-text">{{ dim.label }}</span>
        </label>
      </div>
    </div>

    <div v-if="nodes.length" class="v-rel-canvas">
      <svg
        ref="svgEl"
        class="v-rel-svg"
        :class="{ 'is-panning': panning }"
        :viewBox="`0 0 ${VIEW_W} ${VIEW_H}`"
        preserveAspectRatio="xMidYMid meet"
        role="group"
        aria-label="角色关系图，可拖动空白平移"
        @pointerdown="onPanStart"
        @pointermove="onPanMove"
        @pointerup="onPanEnd"
        @pointercancel="onPanEnd"
        @wheel.prevent="onWheel"
        @click="onBackgroundClick"
      >
        <defs>
          <marker v-for="dim in REL_DIMS" :id="markerId(dim.key)" :key="dim.key" viewBox="0 0 8 8" markerWidth="8" markerHeight="8" refX="7.2" refY="4" orient="auto" markerUnits="userSpaceOnUse">
            <path d="M0,0 L8,4 L0,8 Z" :fill="dim.color" />
          </marker>
        </defs>
        <g :transform="contentTransform">
          <path
            v-for="edge in edges"
            :key="edge.key"
            class="v-rel-edge"
            :class="edgeClass(edge)"
            :d="edge.path"
            :stroke="edge.color"
            :stroke-width="edge.width"
            :opacity="edge.opacity"
            :marker-end="`url(#${markerId(edge.dim)})`"
            :data-testid="'relation-edge'"
            :data-from="edge.from"
            :data-to="edge.to"
            :data-dim="edge.dim"
            :data-weight="edge.value"
          >
            <title>{{ edge.title }}</title>
          </path>

          <g
            v-for="node in nodes"
            :key="node.id"
            class="v-rel-node"
            :class="[`is-${node.kind}`, { 'is-selected': selectedId === node.id }]"
            :transform="`translate(${round(node.x)} ${round(node.y)})`"
            role="button"
            tabindex="0"
            :aria-pressed="selectedId === node.id ? 'true' : 'false'"
            :aria-label="`${node.name}${node.kind === 'player' ? '（玩家）' : ''}，查看状态详情`"
            :data-testid="'relation-node'"
            :data-actor-id="node.id"
            :data-kind="node.kind"
            @click="emit('select', node.id)"
            @keydown.enter.prevent="emit('select', node.id)"
            @keydown.space.prevent="emit('select', node.id)"
          >
            <title>{{ node.name }}{{ node.kind === 'player' ? ' · 玩家' : '' }}</title>
            <circle class="v-rel-node-hit" :r="node.r + 8"></circle>
            <circle v-if="selectedId === node.id" class="v-rel-node-halo" :r="node.r + 6"></circle>
            <circle class="v-rel-node-body" :r="node.r"></circle>
            <text class="v-rel-node-glyph" text-anchor="middle" dominant-baseline="central" :y="node.kind === 'player' ? 1 : 0.5">{{ node.glyph }}</text>
            <text class="v-rel-node-label" text-anchor="middle" :y="node.r + 15">{{ node.displayName }}</text>
          </g>
        </g>
      </svg>

      <div class="v-rel-zoom" role="group" aria-label="图谱缩放">
        <button type="button" data-rel-zoom="in" title="放大关系图" aria-label="放大关系图" @click="zoomBy(1.2)">+</button>
        <button type="button" data-rel-zoom="out" title="缩小关系图" aria-label="缩小关系图" @click="zoomBy(1 / 1.2)">−</button>
        <button type="button" data-rel-zoom="reset" title="重置缩放与位置" aria-label="重置关系图视图" @click="resetView">↺</button>
      </div>
    </div>
    <div v-else class="v-rel-empty" role="status">暂无可显示的角色节点。</div>

    <div v-if="nodes.length && emptyEdgeNote" class="v-rel-note" role="status">{{ emptyEdgeNote }}</div>

    <div v-if="nodes.length" class="v-rel-foot">
      <span class="v-rel-kind"><i class="v-rel-kind-dot is-player" aria-hidden="true"></i>玩家</span>
      <span class="v-rel-kind"><i class="v-rel-kind-dot is-actor" aria-hidden="true"></i>角色</span>
      <span class="v-rel-foot-tip">拖动空白平移 · 点击节点查看详情</span>
    </div>
  </div>
</template>

<style scoped>
.v-rel-network{display:flex;flex-direction:column;gap:8px;min-width:0}
.v-rel-toolbar{display:flex;align-items:center;flex-wrap:wrap;gap:5px 8px;min-width:0}
.v-rel-toolbar-label{flex:none;color:#94887b;font:500 9.5px/1.5 var(--vbs-ui,"Segoe UI","Microsoft YaHei",sans-serif);letter-spacing:.05em}
.v-rel-dims{display:flex;align-items:center;flex-wrap:wrap;gap:5px;min-width:0}
.v-rel-dim{position:relative;display:inline-flex;align-items:center;gap:4px;min-height:24px;padding:2px 8px 2px 6px;border:1px solid color-mix(in srgb,var(--rel-dim) 32%,transparent);border-radius:999px;background:color-mix(in srgb,var(--rel-dim) 9%,transparent);color:#eadfd2;font:500 10px/1.4 var(--vbs-ui,"Segoe UI","Microsoft YaHei",sans-serif);letter-spacing:.02em;cursor:pointer;user-select:none;transition:opacity .15s ease,border-color .15s ease,background .15s ease}
.v-rel-dim:hover{border-color:color-mix(in srgb,var(--rel-dim) 55%,transparent)}
.v-rel-dim input{position:absolute;inset:0;width:100%;height:100%;margin:0;opacity:0;cursor:pointer}
.v-rel-dim:focus-within{outline:1px solid rgba(240,172,117,.72);outline-offset:1px}
.v-rel-dim-dot{flex:none;width:7px;height:7px;border-radius:50%;background:var(--rel-dim);box-shadow:0 0 0 2px color-mix(in srgb,var(--rel-dim) 16%,transparent)}
.v-rel-dim-text{white-space:nowrap}
.v-rel-dim.is-off{border-color:rgba(255,233,210,.09);background:rgba(255,255,255,.02);color:#877b6f}
.v-rel-dim.is-off .v-rel-dim-dot{background:transparent;box-shadow:inset 0 0 0 1px #756a60}
.v-rel-canvas{position:relative;min-width:0;border:1px solid rgba(160,190,190,.11);border-radius:11px;background:radial-gradient(240px 150px at 50% 46%,rgba(61,93,99,.22),transparent 75%),radial-gradient(150px 100px at 50% 50%,rgba(226,143,87,.055),transparent 72%),#0e1317;box-shadow:inset 0 1px 0 rgba(255,255,255,.028),0 8px 22px rgba(0,0,0,.16);overflow:hidden}
.v-rel-canvas::before{content:"";position:absolute;inset:0;pointer-events:none;background-image:radial-gradient(rgba(190,215,215,.08) .7px,transparent .8px);background-size:16px 16px;mask-image:radial-gradient(ellipse at center,#000 30%,transparent 82%)}
.v-rel-svg{position:relative;display:block;width:100%;height:auto;touch-action:none;cursor:grab;user-select:none;-webkit-user-select:none}
.v-rel-svg.is-panning{cursor:grabbing}
.v-rel-edge{fill:none;stroke-linecap:round;pointer-events:stroke;transition:opacity .15s ease}
.v-rel-edge.is-incident{opacity:1!important}
.v-rel-edge.is-muted{opacity:.12!important}
.v-rel-node{cursor:pointer;outline:none}
.v-rel-node-hit{fill:transparent}
.v-rel-node-body{fill:#1c2b31;stroke:#7aaead;stroke-width:1.5;transition:stroke .15s ease,fill .15s ease,filter .15s ease}
.v-rel-node-glyph{fill:#e3efec;font:600 14px/1 var(--vbs-serif,Georgia,"Noto Serif SC",serif);pointer-events:none}
.v-rel-node-label{fill:#c9d8d5;font:500 10px/1 var(--vbs-ui,"Segoe UI","Microsoft YaHei",sans-serif);letter-spacing:.03em;paint-order:stroke;stroke:#0e1317;stroke-width:3px;stroke-linejoin:round;pointer-events:none}
.v-rel-node.is-player .v-rel-node-body{fill:#3a2a1f;stroke:#e3a36b;stroke-width:1.9}
.v-rel-node.is-player .v-rel-node-glyph{fill:#ffe2c2;font-size:15px}
.v-rel-node.is-player .v-rel-node-label{fill:#f1d2b1}
.v-rel-node:hover .v-rel-node-body{stroke:#d9f0ec;filter:drop-shadow(0 0 5px rgba(122,174,173,.4))}
.v-rel-node.is-player:hover .v-rel-node-body{stroke:#ffd5ab;filter:drop-shadow(0 0 6px rgba(227,163,107,.42))}
.v-rel-node:focus-visible .v-rel-node-body{stroke:#fff5e6;stroke-width:2.4}
.v-rel-node-halo{fill:rgba(226,143,87,.11);stroke:rgba(243,184,125,.78);stroke-width:1.1;stroke-dasharray:2.5 3;pointer-events:none}
.v-rel-node.is-selected .v-rel-node-body{stroke:#ffcf9d;stroke-width:2.3;filter:drop-shadow(0 0 7px rgba(240,170,110,.4))}
.v-rel-node.is-selected .v-rel-node-label{fill:#fff0dd}
.v-rel-zoom{position:absolute;top:7px;right:7px;display:flex;flex-direction:column;gap:3px}
.v-rel-zoom button{display:grid;place-items:center;width:23px;height:23px;padding:0;border:1px solid rgba(255,233,210,.12);border-radius:6px;background:rgba(18,23,27,.88);color:#c9b9a6;font:500 12px/1 var(--vbs-mono,"Cascadia Code",Consolas,monospace);cursor:pointer;transition:border-color .15s ease,color .15s ease,background .15s ease}
.v-rel-zoom button:hover{border-color:rgba(240,188,139,.42);background:rgba(50,40,34,.95);color:#ffe2c4}
.v-rel-zoom button:focus-visible{outline:1px solid rgba(240,172,117,.72);outline-offset:1px}
.v-rel-empty{padding:22px 13px;border:1px dashed rgba(255,235,215,.12);border-radius:10px;background:rgba(255,255,255,.018);color:#a99a89;font:400 11px/1.8 var(--vbs-ui,"Segoe UI","Microsoft YaHei",sans-serif);text-align:center}
.v-rel-note{padding:5px 9px;border:1px dashed rgba(255,233,210,.1);border-radius:8px;background:rgba(255,255,255,.018);color:#a29586;font:400 10px/1.65 var(--vbs-ui,"Segoe UI","Microsoft YaHei",sans-serif);letter-spacing:.012em;text-align:center;overflow-wrap:anywhere}
.v-rel-foot{display:flex;align-items:center;flex-wrap:wrap;gap:2px 10px;min-width:0;padding:0 2px;color:#8d8175;font:400 9px/1.55 var(--vbs-ui,"Segoe UI","Microsoft YaHei",sans-serif);letter-spacing:.025em}
.v-rel-kind{display:inline-flex;align-items:center;gap:4px;flex:none}
.v-rel-kind-dot{display:inline-block;width:8px;height:8px;border-radius:50%;background:#1c2b31;box-shadow:inset 0 0 0 1.4px #7aaead}
.v-rel-kind-dot.is-player{background:#3a2a1f;box-shadow:inset 0 0 0 1.6px #e3a36b}
.v-rel-foot-tip{margin-left:auto;min-width:0;color:#796e64;text-align:right;overflow-wrap:anywhere}
@media (prefers-reduced-motion:reduce){.v-rel-network *{transition:none!important}}
</style>
