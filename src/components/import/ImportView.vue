<script setup lang="ts">
import { computed, ref } from 'vue';
import type { ImportRow } from '../../types';
import { useImportStore, FILTERS } from '../../stores/import';
import { useAppStore } from '../../stores/app';
import { useToastStore } from '../../stores/toast';

const imports = useImportStore();
const app = useAppStore();
const toast = useToastStore();
const fileInput = ref<HTMLInputElement | null>(null);
const dragging = ref(false);
let dragDepth = 0;

const counts = computed(() => imports.counts);
const tabs = computed(() => FILTERS.map((label) => {
  let count = counts.value.all;
  if (label === '角色卡' || label === '预设' || label === '世界书' || label === '记忆资料' || label === '扩展') count = imports.rows.filter((r) => r.type === label).length;
  else if (label === '可导入') count = counts.value.ready;
  else if (label === '待确认') count = counts.value.review;
  else if (label === '已导入') count = counts.value.imported;
  else if (label === '失败') count = counts.value.error;
  return { label, count };
}).filter((t) => t.label === '全部' || t.label === '失败' || t.label === '可导入' || t.label === '待确认' || t.label === '已导入' || t.count > 0));
const rows = computed(() => imports.visibleRows);
const active = computed(() => imports.activeRow);
const selectedCount = computed(() => imports.rows.filter((r) => r.selected && ['ready', 'review', 'pending'].includes(r.status)).length);
const statusLabel: Record<string, string> = { pending: '待解析', running: '导入中', ready: '就绪', review: '待确认', error: '错误', imported: '已导入', skipped: '已跳过' };

function triggerPicker() { fileInput.value?.click(); }
async function onFiles(e: Event) {
  const input = e.target as HTMLInputElement;
  const files = Array.from(input.files || []);
  if (files.length) await imports.upload(files);
  input.value = '';
}
function onDragEnter(e: DragEvent) { if (!e.dataTransfer?.types?.includes('Files')) return; dragDepth += 1; dragging.value = true; }
function onDragLeave() { dragDepth = Math.max(0, dragDepth - 1); if (dragDepth === 0) dragging.value = false; }
async function onDrop(e: DragEvent) {
  dragDepth = 0; dragging.value = false;
  const files = Array.from(e.dataTransfer?.files || []);
  if (files.length) await imports.upload(files);
}
async function commitAll() {
  const res = await imports.commit();
  if (!res) return;
  await app.refresh().catch(() => {});
  app.view = 'import';
}
function openRow(row: ImportRow) { imports.selectRow(row.id); }
function mapRows(row: ImportRow): any[] { return (row.mappingRows || []).map((x: any) => Array.isArray(x) ? x : [x.src || x.source || '', x.dst || x.target || '', x.how || x.treatment || '']); }
function treatmentClass(v: string) { return v.includes('授权') || v.includes('确认') || v.includes('处理') ? 'warn' : v === '保真' ? '' : 'info'; }
function removeActive() {
  if (!active.value) return;
  const row = imports.removeRow(active.value.id);
  if (!row) { toast.notify('该行正在处理中或已入库，不能移出队列', { kind: 'error' }); return; }
  toast.notify(`已从队列移除「${row.name}」`, { actionLabel: '撤销', action: () => imports.restoreRow(row) });
}
function clearFilter() { imports.filter = '全部'; imports.query = ''; }
function statusClass(status: string) { return status === 'ready' || status === 'imported' ? 'ok' : status === 'error' ? 'err' : status === 'review' ? 'warn' : ''; }
</script>

<template>
  <div class="view import-view v-import-view" @dragenter.prevent="onDragEnter" @dragover.prevent @dragleave.prevent="onDragLeave" @drop.prevent="onDrop">
    <header class="view-header">
      <div class="view-heading">
        <h1 class="view-title">导入</h1>
        <span class="view-count mono">{{ counts.all }} 个文件 · {{ counts.ready }} 就绪 · {{ counts.review }} 待确认 · {{ counts.error }} 错误</span>
        <span class="view-sub">先核对字段、权限与报告，再进入本地库</span>
      </div>
      <div class="view-actions">
        <button class="btn btn-secondary" type="button" :disabled="imports.uploading" @click="triggerPicker">{{ imports.uploading ? '解析中…' : '批量导入' }}</button>
        <button class="btn btn-primary" type="button" :disabled="imports.committing || !imports.selectedReady.length" :title="imports.selectedReady.length ? '把选中的文件写入本机 SQLite' : '先选择可导入项'" @click="commitAll">
          {{ imports.committing ? '正在导入…' : imports.selectedReady.length ? `导入所选 ${imports.selectedReady.length} 项` : '选择可导入项' }}
        </button>
      </div>
    </header>
    <div class="toolbar">
      <div class="filter-tabs">
        <button v-for="t in tabs" :key="t.label" class="filter-tab" :class="{ active: imports.filter === t.label }" type="button" @click="imports.filter = t.label">{{ t.label }}<span class="mono">{{ t.count }}</span></button>
      </div>
      <button v-if="imports.selectable.length" class="btn btn-secondary btn-sm import-select-all" type="button" @click="imports.toggleAll()">{{ imports.allSelected ? '取消全选' : '全选' }}</button>
      <div class="search-box small"><input id="import-search" v-model="imports.query" type="text" placeholder="搜索文件…" autocomplete="off" /></div>
      <span class="toolbar-info">显示 {{ rows.length }} / {{ counts.all }} · 已选 {{ selectedCount }}</span>
    </div>
    <div class="page-body">
      <div class="main-pane import-main v-import-main">
        <div class="table-wrap v-import-table">
          <div v-if="!rows.length" class="empty-block tall">
            <strong>{{ imports.rows.length ? '没有符合条件的文件' : '还没有待导入文件' }}</strong>
            <p>{{ imports.rows.length ? '换个筛选或搜索词。' : '点击「批量导入」或把角色卡 PNG/JSON、预设、世界书、记忆资料拖到此处，一次解析多个文件。' }}</p>
            <button v-if="imports.rows.length" class="btn btn-secondary btn-sm" type="button" @click="clearFilter">清除筛选</button>
            <button v-else class="btn btn-primary btn-sm" type="button" @click="triggerPicker">选择文件</button>
          </div>
          <table v-else class="data-table import-table v-table">
            <thead><tr><th style="width:38px"></th><th>文件</th><th style="width:78px">类型</th><th style="width:70px">大小</th><th style="width:104px">状态</th><th style="width:150px">目标</th></tr></thead>
            <tbody>
              <tr v-for="r in rows" :key="r.id" :class="{ selected: imports.activeId === r.id, 'is-imported': r.status === 'imported' }" @click="openRow(r)">
                <td @click.stop>
                  <input v-if="['ready', 'review', 'pending'].includes(r.status)" type="checkbox" :checked="!!r.selected" :aria-label="'选择 ' + r.name" @change="imports.toggle(r.id)" />
                </td>
                <td>
                  <div class="file-cell">
                    <span class="file-glyph" :class="'tone-' + (r.tone || 'paper')">{{ r.glyph || '文' }}</span>
                    <div><div class="file-name">{{ r.name }}</div><div class="file-sub">{{ r.format || '—' }}</div></div>
                  </div>
                </td>
                <td>{{ r.type || '—' }}</td>
                <td class="mono">{{ r.size || '—' }}</td>
                <td><span class="status-text" :class="statusClass(r.status)"><i class="sq" :class="statusClass(r.status) === 'ok' ? 'ok' : statusClass(r.status) === 'err' ? 'danger' : statusClass(r.status) === 'warn' ? 'warn' : 'muted'"></i>{{ statusLabel[r.status] || r.status }}</span></td>
                <td class="cell-ellipsis">{{ r.target || '—' }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <div class="import-footerline"><span>{{ imports.rows.length ? `当前队列 ${imports.rows.length} 个文件 · 已选 ${selectedCount} 个` : '还没有导入记录' }}</span><span class="proto-inline">真实解析 · 写入本机 SQLite</span></div>
      </div>
      <aside v-if="active" class="detail-drawer import-drawer v-import-drawer" aria-label="导入检查抽屉">
        <header class="drawer-head">
          <div class="drawer-heading">
            <span class="file-glyph large" :class="'tone-' + (active.tone || 'paper')">{{ active.glyph || '文' }}</span>
            <div><div class="drawer-title">{{ active.name }}</div><div class="drawer-sub">{{ active.format || '—' }} · {{ active.size || '—' }} · {{ active.type || '—' }}</div></div>
          </div>
          <div class="drawer-head-actions">
            <button class="btn btn-secondary btn-sm btn-delete" type="button" :disabled="['running', 'pending'].includes(active.status)" @click="removeActive">移出队列</button>
            <button class="icon-btn" type="button" aria-label="关闭导入检查" @click="imports.activeId = null">×</button>
          </div>
        </header>
        <div class="drawer-tabs">
          <button v-for="t in [{ id: 'overview', label: '概览' }, { id: 'mapping', label: '字段映射' }, { id: 'permissions', label: '权限' }, { id: 'report', label: '报告' }]" :key="t.id" class="drawer-tab" :class="{ active: imports.activeTab === t.id }" type="button" @click="imports.activeTab = t.id as any">{{ t.label }}</button>
        </div>
        <div v-if="imports.activeTab === 'overview'" class="drawer-body">
          <div class="import-preview">
            <span class="file-glyph xl" :class="'tone-' + (active.tone || 'paper')">{{ active.glyph || '文' }}</span>
            <div>
              <div class="preview-name">{{ active.name }}</div>
              <div class="preview-status"><span class="status-text" :class="statusClass(active.status)"><i class="sq" :class="statusClass(active.status) === 'ok' ? 'ok' : statusClass(active.status) === 'err' ? 'danger' : statusClass(active.status) === 'warn' ? 'warn' : 'muted'"></i>{{ statusLabel[active.status] || active.status }}</span></div>
              <div class="preview-summary">{{ active.summary || '—' }}</div>
            </div>
          </div>
          <div v-if="active.status === 'error'" class="inline-alert danger"><strong>解析失败</strong><p>{{ active.summary }}</p></div>
          <div v-else-if="active.status === 'imported'" class="inline-alert success"><strong>已导入</strong><p>已写入本机 SQLite，可在对应工作区查看。</p></div>
          <div v-else-if="active.status === 'ready'" class="inline-alert"><strong>可导入</strong><p>核对下方字段映射与报告后，勾选本行并点击右上角「导入所选」。</p></div>
          <div v-if="active.previewText" class="import-text-preview"><div class="field-label">{{ active.previewLabel || '文字预览' }}</div><p class="v-prewrap">{{ active.previewText }}</p></div>
          <div class="info-grid">
            <div><span>载体 / 格式</span><strong>{{ active.format || '—' }}</strong></div>
            <div><span>文件大小</span><strong class="mono">{{ active.size || '—' }}</strong></div>
            <div><span>目标库</span><strong>{{ active.target || '—' }}</strong></div>
            <div><span>未知字段</span><strong class="mono">{{ active.unknown ?? 0 }} 个 · 原样保留</strong></div>
            <div><span>字段保真</span><strong class="mono">{{ active.fields || '—' }}</strong></div>
            <div><span>自动映射</span><strong class="mono">{{ active.mapped ?? 0 }} 项</strong></div>
          </div>
          <div class="read-note">文件由本机后端真实解析；提交后写入 SQLite，原始文件保存在 data/uploads。</div>
        </div>
        <div v-else-if="imports.activeTab === 'mapping'" class="drawer-body template-wide">
          <template v-if="mapRows(active).length">
            <div class="section-note">源字段 → 内部规范化模型。未知字段永远不会被丢弃。</div>
            <div class="map-table">
              <div class="map-head"><span>源字段</span><span>目标字段</span><span>处理</span></div>
              <div v-for="(m, i) in mapRows(active)" :key="i" class="map-row"><code>{{ m[0] }}</code><span>{{ m[1] }}</span><span class="tag" :class="treatmentClass(String(m[2]))">{{ m[2] }}</span></div>
            </div>
            <div class="map-legend"><span><i class="sq ok"></i>保真</span><span><i class="sq warn"></i>需授权 / 待确认</span><span><i class="sq info"></i>归一化 / 保留</span></div>
          </template>
          <div v-else class="empty-block"><p>此文件没有可用的字段映射。</p></div>
        </div>
        <div v-else-if="imports.activeTab === 'permissions'" class="drawer-body">
          <div class="inline-alert"><strong>当前版本不执行导入的可执行扩展</strong><p>JS 扩展与正则脚本会保留原文并记录来源；不会自动在浏览器或后端执行。扩展沙盒与逐项授权留待后续迭代。</p></div>
        </div>
        <div v-else class="drawer-body">
          <div class="stat-grid two">
            <div class="stat-cell"><span>字段保真</span><strong class="mono">{{ active.fields || '—' }}</strong></div>
            <div class="stat-cell"><span>自动映射</span><strong class="mono">{{ active.mapped ?? 0 }}</strong></div>
            <div class="stat-cell"><span>原样保留</span><strong class="mono">{{ active.unknown ?? 0 }}</strong></div>
            <div class="stat-cell"><span>丢弃</span><strong class="mono">{{ active.status === 'error' ? '—' : '0' }}</strong></div>
          </div>
          <div class="read-block">
            <div class="field-label">提示与警告</div>
            <ul v-if="active.warnings?.length" class="warning-list"><li v-for="(w, i) in active.warnings" :key="i"><i class="sq" :class="active.status === 'error' ? 'danger' : 'warn'"></i><span>{{ w }}</span></li></ul>
            <p v-else>没有待处理项。</p>
          </div>
          <div v-if="active.unknown" class="unknown-fields"><div class="field-label">未知字段</div><code v-for="(n, i) in (active.unknownNames?.length ? active.unknownNames : Array.from({ length: Math.min(Number(active.unknown) || 0, 24) }, (_, j) => 'unknown_field_' + (j + 1)))" :key="i">{{ n }}</code></div>
          <div class="read-note">报告来自本机后端真实解析；原始文件已保存在 data/uploads，未知字段保留在角色来源 JSON 中。</div>
        </div>
        <footer class="drawer-foot">
          <span class="foot-note">{{ active.status === 'imported' ? '已完成 · 已写入本机 SQLite' : active.status === 'error' ? '错误文件不会入库；修正后可重新添加' : active.selected ? '已包含在本次导入' : '未选中' }}</span>
          <button v-if="['ready', 'review'].includes(active.status)" class="btn btn-secondary btn-sm" type="button" @click="imports.toggle(active.id)">{{ active.selected ? '从导入中移除' : '加入本次导入' }}</button>
          <button v-else-if="active.status === 'error'" class="btn btn-secondary btn-sm" type="button" @click="triggerPicker">重新选择文件</button>
        </footer>
      </aside>
    </div>
    <div class="import-drop-overlay" :class="{ visible: dragging }" aria-hidden="true"><strong>松开即可批量导入</strong><span>角色卡、预设、世界书、记忆资料或扩展文件，多个文件一次解析</span></div>
    <input ref="fileInput" class="v-file-input" type="file" multiple accept=".png,.json,.charx,.zip,.txt,.md,.markdown,.js" hidden @change="onFiles" />
  </div>
</template>
