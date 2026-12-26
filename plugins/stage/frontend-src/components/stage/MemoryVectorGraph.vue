<script setup lang="ts">
import { computed } from 'vue';

interface MemoryNode {
  id: string;
  content: string;
  memoryType: string;
  typeLabel: string;
  color: string;
  x: number;
  y: number;
  px: number;
  py: number;
  r: number;
  hasEmbedding: boolean;
  degraded: boolean;
  pending: boolean;
  degree: number;
}
interface MemoryEdge {
  key: string;
  source: string;
  target: string;
  kind: 'vector' | 'keyword';
  weight: number;
  width: number;
  opacity: number;
  title: string;
}

const props = withDefaults(defineProps<{ graph?: any; loading?: boolean; error?: string; selectedId?: string | null }>(), {
  graph: null,
  loading: false,
  error: '',
  selectedId: null,
});
const emit = defineEmits<{ select: [id: string | null] }>();

const VIEW_W = 420;
const VIEW_H = 300;
const CX = VIEW_W / 2;
const CY = VIEW_H / 2;

const TYPE_META: Record<string, { label: string; color: string }> = {
  fact: { label: '事实', color: '#58bfb6' },
  character_belief: { label: '角色认知', color: '#a58bd3' },
  speculation: { label: '推测', color: '#d8b565' },
  rumor: { label: '传闻', color: '#e28779' },
};
const FALLBACK_COLOR = '#8b9ba8';
const TYPE_LEGEND = [
  { key: 'fact', label: '事实', color: '#58bfb6' },
  { key: 'character_belief', label: '角色认知', color: '#a58bd3' },
  { key: 'speculation', label: '推测', color: '#d8b565' },
  { key: 'rumor', label: '传闻', color: '#e28779' },
];

function scalar(value: any): string {
  return typeof value === 'string' ? value.trim() : (typeof value === 'number' && Number.isFinite(value) ? String(value) : '');
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function finiteNumber(value: any): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

function clipText(value: any, max = 46): string {
  const flat = scalar(value).replace(/\s+/g, ' ');
  if (!flat) return '（无内容）';
  const chars = Array.from(flat);
  return chars.length > max ? `${chars.slice(0, Math.max(1, max - 1)).join('')}…` : flat;
}

function typeMeta(value: any): { label: string; color: string } {
  const key = scalar(value);
  if (TYPE_META[key]) return TYPE_META[key];
  return { label: key || '其他', color: FALLBACK_COLOR };
}

const mode = computed<'vector' | 'keyword'>(() => (props.graph?.mode === 'vector' ? 'vector' : 'keyword'));

const nodes = computed<MemoryNode[]>(() => {
  const rawNodes = Array.isArray(props.graph?.nodes) ? props.graph.nodes : [];
  const out: MemoryNode[] = [];
  let index = 0;
  for (const raw of rawNodes) {
    if (!raw || typeof raw !== 'object') continue;
    const id = scalar(raw.id);
    if (!id) continue;
    let nx = finiteNumber(raw.x);
    let ny = finiteNumber(raw.y);
    if (nx === null || ny === null) {
      const angle = index * 2.399963229728653;
      const radius = Math.min(0.9, 0.2 + Math.sqrt(index) * 0.115);
      nx = Math.cos(angle) * radius;
      ny = Math.sin(angle) * radius;
    }
    nx = clamp(nx, -1, 1);
    ny = clamp(ny, -1, 1);
    const importanceRaw = finiteNumber(raw.importance);
    const importance = clamp(importanceRaw === null ? 0.5 : importanceRaw, 0, 1);
    const degreeRaw = finiteNumber(raw.degree);
    const degree = Math.max(0, degreeRaw === null ? 0 : degreeRaw);
    const radius = 5 + importance * 4 + Math.min(degree, 6) * 0.7;
    const hasEmbedding = Boolean(raw.hasEmbedding);
    const degraded = Boolean(raw.degraded);
    const meta = typeMeta(raw.memoryType);
    out.push({
      id,
      content: scalar(raw.content),
      memoryType: scalar(raw.memoryType) || 'unknown',
      typeLabel: meta.label,
      color: meta.color,
      x: nx,
      y: ny,
      px: CX + nx * 170,
      py: CY + ny * 112,
      r: radius,
      hasEmbedding,
      degraded,
      pending: !hasEmbedding || degraded,
      degree,
    });
    index += 1;
  }
  return out;
});

const nodeMap = computed(() => new Map(nodes.value.map((n) => [n.id, n] as const)));
const hasPending = computed(() => nodes.value.some((n) => n.pending));

const edges = computed<MemoryEdge[]>(() => {
  const map = nodeMap.value;
  const rawEdges = Array.isArray(props.graph?.edges) ? props.graph.edges : [];
  const out: MemoryEdge[] = [];
  let index = 0;
  for (const raw of rawEdges) {
    if (!raw || typeof raw !== 'object') continue;
    const source = scalar(raw.source);
    const target = scalar(raw.target);
    if (!source || !target || source === target) continue;
    const a = map.get(source);
    const b = map.get(target);
    if (!a || !b) continue;
    const kind: 'vector' | 'keyword' = raw.kind === 'vector' ? 'vector' : 'keyword';
    const weightRaw = finiteNumber(raw.weight);
    const weight = clamp(weightRaw === null ? 0 : weightRaw, 0, 1);
    const width = kind === 'vector' ? 0.8 + weight * 2 : 0.8 + weight * 1.5;
    const opacity = kind === 'vector' ? 0.42 + weight * 0.42 : 0.5 + weight * 0.34;
    const similarity = kind === 'vector' ? '向量相似' : '关键词共现';
    out.push({
      key: `${kind}:${source}|${target}:${index}`,
      source,
      target,
      kind,
      weight,
      width,
      opacity,
      title: `${clipText(a.content, 28)} ↔ ${clipText(b.content, 28)} · ${similarity} ${weight.toFixed(2)}`,
    });
    index += 1;
  }
  out.sort((a, b) => (a.kind === b.kind ? a.weight - b.weight : a.kind === 'keyword' ? -1 : 1));
  return out;
});

function edgeClass(edge: MemoryEdge): Record<string, boolean> {
  const selected = props.selectedId;
  if (!selected) return {};
  const incident = edge.source === selected || edge.target === selected;
  return { 'is-highlight': incident, 'is-muted': !incident };
}

function nodeTitle(node: MemoryNode): string {
  const suffix = node.degraded ? ' · 降级向量' : node.hasEmbedding ? ' · 已有向量' : ' · 尚无向量';
  return `${node.typeLabel}${suffix}：${clipText(node.content, 140)}`;
}

function nodeAria(node: MemoryNode): string {
  return `${node.typeLabel}记忆：${clipText(node.content, 56)}${node.pending ? '，待补算或降级' : ''}，查看详情`;
}
</script>

<template>
  <div class="v-memory-graph" data-testid="memory-vector-graph" :data-mode="mode">
    <template v-if="graph && nodes.length">
      <div class="v-memory-canvas">
        <svg class="v-memory-svg" :viewBox="`0 0 ${VIEW_W} ${VIEW_H}`" preserveAspectRatio="xMidYMid meet" role="img" aria-label="记忆图谱，节点越近表示语义或关键词关联越强">
          <g class="v-memory-edges">
            <path
              v-for="edge in edges"
              :key="edge.key"
              class="v-memory-edge"
              :class="[`is-${edge.kind}`, edgeClass(edge)]"
              :d="`M ${round(nodeMap.get(edge.source)?.px ?? 0)} ${round(nodeMap.get(edge.source)?.py ?? 0)} L ${round(nodeMap.get(edge.target)?.px ?? 0)} ${round(nodeMap.get(edge.target)?.py ?? 0)}`"
              :stroke="edge.kind === 'vector' ? '#62c4bf' : '#d8a862'"
              :stroke-width="edge.width"
              :opacity="edge.opacity"
              :data-testid="'memory-graph-edge'"
              :data-source="edge.source"
              :data-target="edge.target"
              :data-kind="edge.kind"
              :data-weight="edge.weight"
            >
              <title>{{ edge.title }}</title>
            </path>
          </g>
          <g class="v-memory-nodes">
            <g
              v-for="node in nodes"
              :key="node.id"
              class="v-memory-node"
              :class="{ 'is-selected': selectedId === node.id, 'is-pending': node.pending, 'is-degraded': node.degraded }"
              :transform="`translate(${round(node.px)} ${round(node.py)})`"
              role="button"
              tabindex="0"
              :aria-pressed="selectedId === node.id ? 'true' : 'false'"
              :aria-label="nodeAria(node)"
              :data-testid="'memory-node'"
              :data-memory-id="node.id"
              :data-mode="graph.mode || mode"
              :data-memory-type="node.memoryType"
              :data-has-embedding="node.hasEmbedding ? 'true' : 'false'"
              :data-degraded="node.degraded ? 'true' : 'false'"
              :data-degree="node.degree"
              @click="emit('select', node.id)"
              @keydown.enter.prevent="emit('select', node.id)"
              @keydown.space.prevent="emit('select', node.id)"
            >
              <title>{{ nodeTitle(node) }}</title>
              <circle v-if="selectedId === node.id" class="v-memory-node-halo" :r="node.r + 5.5"></circle>
              <circle v-if="node.pending" class="v-memory-node-pending-ring" :r="node.r + 3" :stroke="node.color"></circle>
              <circle class="v-memory-node-body" :r="node.r" :fill="node.color"></circle>
            </g>
          </g>
        </svg>
        <div v-if="loading" class="v-memory-updating" role="status">更新中…</div>
      </div>

      <div class="v-memory-legend" aria-label="记忆图谱图例">
        <span v-for="item in TYPE_LEGEND" :key="item.key" class="v-memory-legend-item">
          <i class="v-memory-legend-dot" :style="{ background: item.color }" aria-hidden="true"></i>{{ item.label }}
        </span>
        <span class="v-memory-legend-sep" aria-hidden="true"></span>
        <span v-if="mode === 'vector'" class="v-memory-legend-item"><i class="v-memory-legend-line is-vector" aria-hidden="true"></i>向量相似</span>
        <span class="v-memory-legend-item"><i class="v-memory-legend-line is-keyword" aria-hidden="true"></i>关键词共现</span>
        <span v-if="hasPending" class="v-memory-legend-item"><i class="v-memory-legend-ring" aria-hidden="true"></i>{{ mode === 'vector' ? '待补算/降级' : '尚未嵌入/降级' }}</span>
      </div>
    </template>

    <div v-else-if="!graph" class="v-memory-empty" :class="{ 'is-error': Boolean(error) }" role="status">
      <template v-if="error">记忆图谱加载失败：{{ error }}</template>
      <template v-else-if="loading">正在加载记忆图谱…</template>
      <template v-else>记忆图谱尚未载入。</template>
    </div>
    <div v-else class="v-memory-empty" role="status">
      <template v-if="Number(graph.stats?.total) > 0">当前阈值下没有可绘制的记忆节点，可尝试降低{{ mode === 'vector' ? '相似度' : '共现' }}阈值。</template>
      <template v-else>还没有可绘制的记忆。归档记忆并完成向量补算后，节点会出现在这里。</template>
    </div>

    <div v-if="graph && error" class="v-memory-error-note" role="status">图谱刷新失败：{{ error }}；当前仍显示上次结果。</div>
  </div>
</template>

<style scoped>
.v-memory-graph{display:flex;flex-direction:column;gap:8px;min-width:0}
.v-memory-canvas{position:relative;min-width:0;border:1px solid rgba(147,188,190,.12);border-radius:11px;background:radial-gradient(230px 160px at 50% 48%,rgba(56,102,105,.18),transparent 76%),radial-gradient(180px 120px at 80% 12%,rgba(139,109,168,.07),transparent 74%),#0d1317;box-shadow:inset 0 1px 0 rgba(255,255,255,.028),0 8px 22px rgba(0,0,0,.16);overflow:hidden}
.v-memory-canvas::before{content:"";position:absolute;inset:0;pointer-events:none;background-image:radial-gradient(rgba(190,215,215,.075) .7px,transparent .8px);background-size:16px 16px;mask-image:radial-gradient(ellipse at center,#000 34%,transparent 88%)}
.v-memory-svg{position:relative;display:block;width:100%;height:auto;user-select:none;-webkit-user-select:none}
.v-memory-edge{fill:none;stroke-linecap:round;pointer-events:stroke;transition:opacity .15s ease}
.v-memory-edge.is-keyword{stroke-dasharray:3.5 3}
.v-memory-edge.is-highlight{opacity:.95!important}
.v-memory-edge.is-muted{opacity:.1!important}
.v-memory-node{cursor:pointer;outline:none}
.v-memory-node-body{stroke:rgba(9,14,18,.86);stroke-width:1.05;transition:stroke .15s ease,stroke-width .15s ease,filter .15s ease}
.v-memory-node:hover .v-memory-node-body{stroke:#fff6e8;stroke-width:1.7;filter:drop-shadow(0 0 5px rgba(238,209,173,.45))}
.v-memory-node:focus-visible .v-memory-node-body{stroke:#fff9ef;stroke-width:2}
.v-memory-node.is-selected .v-memory-node-body{stroke:#fff2dd;stroke-width:1.9;filter:drop-shadow(0 0 6px rgba(240,188,139,.52))}
.v-memory-node-halo{fill:rgba(226,143,87,.09);stroke:rgba(243,184,125,.86);stroke-width:1.05;pointer-events:none}
.v-memory-node-pending-ring{fill:none;stroke-width:1;stroke-dasharray:2 2.4;opacity:.62;pointer-events:none}
.v-memory-updating{position:absolute;top:7px;right:8px;padding:2px 7px;border:1px solid rgba(255,233,210,.1);border-radius:999px;background:rgba(16,22,26,.88);color:#c9b6a0;font:500 9px/1.5 var(--vbs-ui,"Segoe UI","Microsoft YaHei",sans-serif);letter-spacing:.03em;pointer-events:none}
.v-memory-legend{display:flex;align-items:center;flex-wrap:wrap;gap:3px 9px;min-width:0;padding:0 2px;color:#938779;font:400 9px/1.6 var(--vbs-ui,"Segoe UI","Microsoft YaHei",sans-serif);letter-spacing:.018em}
.v-memory-legend-item{display:inline-flex;align-items:center;gap:4px;flex:none;white-space:nowrap}
.v-memory-legend-dot{width:7px;height:7px;border-radius:50%;opacity:.92}
.v-memory-legend-sep{width:1px;height:9px;background:rgba(255,233,210,.12)}
.v-memory-legend-line{display:inline-block;width:15px;height:0;border-top:2px solid #62c4bf}
.v-memory-legend-line.is-keyword{border-top:2px dashed #d8a862}
.v-memory-legend-ring{display:inline-block;width:8px;height:8px;border:1px dashed #c69a75;border-radius:50%}
.v-memory-empty{padding:25px 14px;border:1px dashed rgba(255,235,215,.12);border-radius:11px;background:radial-gradient(220px 120px at 50% 40%,rgba(56,102,105,.14),transparent 78%),rgba(255,255,255,.016);color:#a99a89;font:400 11px/1.8 var(--vbs-ui,"Segoe UI","Microsoft YaHei",sans-serif);letter-spacing:.012em;text-align:center;overflow-wrap:anywhere}
.v-memory-empty.is-error{border-color:rgba(225,138,128,.25);color:#e0aca5;background:rgba(150,69,60,.075)}
.v-memory-error-note{padding:5px 9px;border:1px dashed rgba(225,138,128,.24);border-radius:8px;background:rgba(150,69,60,.07);color:#d9ada6;font:400 10px/1.65 var(--vbs-ui,"Segoe UI","Microsoft YaHei",sans-serif);overflow-wrap:anywhere}
@media (prefers-reduced-motion:reduce){.v-memory-graph *{transition:none!important}}
</style>
