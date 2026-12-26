import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import type { Bootstrap, ImportRow } from '../types';
import { post, uploadFiles } from '../services/api';
import { useToastStore } from './toast';

export const FILTERS = ['全部', '角色卡', '预设', '世界书', '记忆资料', '扩展', '可导入', '待确认', '已导入', '失败'];

export const useImportStore = defineStore('import', () => {
  const rows = ref<ImportRow[]>([]);
  const uploading = ref(false);
  const committing = ref(false);
  const activeId = ref<string | null>(null);
  const activeTab = ref<'overview' | 'mapping' | 'report' | 'permissions'>('overview');
  const filter = ref('全部');
  const query = ref('');
  const visibleRows = computed(() => rows.value.filter((r) => {
    const f = filter.value;
    if (f === '可导入' && r.status !== 'ready') return false;
    if (f === '待确认' && r.status !== 'review') return false;
    if (f === '已导入' && r.status !== 'imported') return false;
    if (f === '失败' && r.status !== 'error') return false;
    if (!['全部', '可导入', '待确认', '已导入', '失败'].includes(f) && r.type !== f) return false;
    const q = query.value.trim().toLowerCase();
    if (q && ![r.name, r.type, r.format, r.summary].join(' ').toLowerCase().includes(q)) return false;
    return true;
  }));
  const activeRow = computed(() => rows.value.find((r) => r.id === activeId.value) || null);
  const selectable = computed(() => rows.value.filter((r) => ['ready', 'review', 'pending'].includes(r.status)));
  const selectedReady = computed(() => rows.value.filter((r) => r.status === 'ready' && r.selected));
  const allSelected = computed(() => selectable.value.length > 0 && selectable.value.every((r) => r.selected));
  const counts = computed(() => ({
    all: rows.value.length,
    ready: rows.value.filter((r) => r.status === 'ready').length,
    review: rows.value.filter((r) => r.status === 'review').length,
    error: rows.value.filter((r) => r.status === 'error').length,
    imported: rows.value.filter((r) => r.status === 'imported').length,
  }));
  async function upload(files: File[]) {
    if (!files.length || uploading.value) return;
    uploading.value = true;
    try {
      const res = await uploadFiles(files);
      rows.value = [...(res.rows || []), ...rows.value];
      activeId.value = res.rows?.[0]?.id || activeId.value;
      activeTab.value = 'overview';
      const ok = (res.rows || []).filter((r) => r.status === 'ready').length;
      useToastStore().notify(`解析完成：${ok} 个可导入，${(res.rows || []).length - ok} 个需要检查`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      useToastStore().notify('导入失败：' + msg, { kind: 'error' });
    } finally { uploading.value = false; }
  }
  function toggle(id: string) { const r = rows.value.find((x) => x.id === id); if (r && ['ready', 'review', 'pending'].includes(r.status)) r.selected = !r.selected; }
  function toggleAll() { const next = !allSelected.value; selectable.value.forEach((r) => { r.selected = next; }); }
  function selectRow(id: string) { activeId.value = id; activeTab.value = 'overview'; }
  function removeRow(id: string) {
    const r = rows.value.find((x) => x.id === id);
    if (!r) return null;
    if (['running', 'pending', 'imported'].includes(r.status)) return null;
    rows.value = rows.value.filter((x) => x.id !== id);
    if (activeId.value === id) activeId.value = rows.value[0]?.id || null;
    return r;
  }
  function restoreRow(row: ImportRow) { if (!rows.value.some((r) => r.id === row.id)) rows.value.unshift(row); }
  function clear() { rows.value = []; activeId.value = null; }
  async function commit() {
    if (committing.value) return null;
    const ids = selectedReady.value.map((r) => r.id);
    if (!ids.length) { useToastStore().notify('没有可提交的就绪文件', { kind: 'error' }); return null; }
    committing.value = true;
    for (const r of rows.value) if (ids.includes(r.id)) r.status = 'running';
    try {
      const res = await post<{ results: { id: string; ok: boolean; error?: string; kind?: string; name?: string }[]; bootstrap: Bootstrap }>('/api/import/commit', { ids });
      for (const r of rows.value) {
        const result = res.results.find((x) => x.id === r.id);
        if (result?.ok) { r.status = 'imported'; r.selected = false; r.summary = (r.summary || '') + ' · 已导入'; if (result.name) r.target = result.name; }
        else if (result) { r.status = 'error'; r.selected = false; r.summary = result.error || '导入失败'; }
        else if (r.status === 'running') r.status = 'ready';
      }
      const ok = res.results.filter((x) => x.ok).length;
      useToastStore().notify(ok ? `导入完成：${ok} 项已写入本机 SQLite` : '导入失败', { kind: ok ? 'ok' : 'error' });
      return res;
    } catch (err) {
      for (const r of rows.value) if (r.status === 'running') r.status = 'ready';
      useToastStore().notify('导入失败：' + (err instanceof Error ? err.message : String(err)), { kind: 'error' });
      return null;
    } finally { committing.value = false; }
  }
  return { rows, uploading, committing, activeId, activeTab, filter, query, visibleRows, activeRow, selectable, selectedReady, allSelected, counts, upload, toggle, toggleAll, selectRow, removeRow, restoreRow, clear, commit };
});
