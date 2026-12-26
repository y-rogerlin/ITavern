<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue';
import type { Book, WorldEntry } from '../../types';
import { useAppStore } from '../../stores/app';
import { useCatalogStore } from '../../stores/catalog';
import { useToastStore } from '../../stores/toast';

const app = useAppStore();
const catalog = useCatalogStore();
const toast = useToastStore();
const filter = ref('全部');
const query = ref('');
const editingId = ref<string | null>(null);
const isNew = computed(() => editingId.value === '__new__');
const drawerTab = ref<'rules' | 'test'>('rules');
const confirmBookDelete = ref(false);
const confirmEntryDelete = ref(false);
const testText = ref('');
const testRun = ref(false);
const positions = ['角色定义前', '角色定义后', '示例消息前', '示例消息后', '作者注顶部', '作者注底部', '@深度 1', '@深度 2', '@深度 4', 'Outlet'];
const form = reactive({ title: '', strategy: '关键词', probability: 100, keywords: '', content: '', order: 0, position: '角色定义后', entityKind: 'auto' as 'auto' | 'character' | 'other' });
const bookName = ref('');

const book = computed<Book | null>(() => catalog.selectedBook || catalog.books[0] || null);
const entries = computed(() => {
  if (!book.value) return [];
  const q = query.value.trim().toLowerCase();
  return book.value.entries.filter((e) => {
    const f = filter.value;
    if (f === '已启用' && !e.enabled) return false;
    if (f === '已停用' && e.enabled) return false;
    if ((f === '常驻' || f === '关键词') && e.strategy !== f) return false;
    if (!q) return true;
    return [e.title, e.content, (e.keywords || []).join(' ')].join(' ').toLowerCase().includes(q);
  }).slice().sort((a, b) => Number(a.order) - Number(b.order));
});
const enabledCount = computed(() => book.value?.entries.filter((e) => e.enabled).length || 0);
const allPositions = computed(() => (form.position && !positions.includes(form.position) ? [form.position, ...positions] : positions));
const editingEntry = computed(() => book.value?.entries.find((e) => e.id === editingId.value) || null);
const testHits = computed(() => {
  if (!book.value) return [];
  const text = testText.value;
  return book.value.entries.map((e) => ({ entry: e, reason: matchEntry(e, text) })).filter((x) => x.reason).sort((a, b) => a.entry.order - b.entry.order);
});
const testTokens = computed(() => testHits.value.reduce((n, h) => n + tokens(h.entry.content), 0));

watch(() => book.value?.id, () => { bookName.value = book.value?.name || ''; editingId.value = null; confirmBookDelete.value = false; confirmEntryDelete.value = false; testText.value = ''; testRun.value = false; }, { immediate: true });
watch(() => book.value?.name, (name) => { if (name && document.activeElement?.classList?.contains('v-book-name-input') !== true) bookName.value = name; });

function tokens(text: string) { const s = String(text || ''); return s ? Math.ceil(s.length / 1.8) : 0; }
function scopeLabel(b: Book) { if (b.scopeKey === 'global') return '全局'; const c = catalog.characters.find((x) => x.id === b.linkedCharId); return c ? `角色 · ${c.name}` : '角色'; }
function matchEntry(e: WorldEntry, text: string): string | null {
  if (!e.enabled) return null;
  if (e.strategy === '常驻') return '常驻';
  if (e.strategy === '禁用') return null;
  const hay = String(text || '').toLowerCase();
  const hit = (e.keywords || []).find((k) => k && hay.includes(String(k).toLowerCase()));
  return hit ? `关键词「${hit}」` : null;
}
function selectBook(id: string) { catalog.selectBook(id); }
async function newBook() {
  const names = new Set(catalog.books.map((b) => b.name));
  let n = catalog.books.length + 1; let name = `新世界书 ${n}`;
  while (names.has(name)) { n += 1; name = `新世界书 ${n}`; }
  await catalog.createBook({ name, scopeKey: 'global', entries: [] });
  toast.notify(`已新建「${name}」，可在标题处改名`);
}
async function saveBookMeta() {
  if (!book.value) return;
  const name = bookName.value.trim();
  if (!name) { toast.notify('世界书名称不能为空', { kind: 'error' }); bookName.value = book.value.name; return; }
  if (name === book.value.name) return;
  await catalog.updateBook(book.value.id, { name });
  toast.notify('世界书名称已更新');
}
async function changeScope(e: Event) {
  if (!book.value) return;
  const scopeKey = (e.target as HTMLSelectElement).value;
  if (scopeKey === 'character') {
    const cid = book.value.linkedCharId || catalog.characters[0]?.id;
    if (!cid) { toast.notify('还没有角色可绑定；请先新建或导入角色', { kind: 'error' }); (e.target as HTMLSelectElement).value = book.value.scopeKey; return; }
    await catalog.updateBook(book.value.id, { scopeKey, linkedCharId: cid });
  } else {
    await catalog.updateBook(book.value.id, { scopeKey: 'global', linkedCharId: null });
  }
}
async function changeLinkedChar(e: Event) {
  if (!book.value) return;
  const cid = (e.target as HTMLSelectElement).value || null;
  await catalog.updateBook(book.value.id, { linkedCharId: cid, scopeKey: cid ? 'character' : 'global' });
}
function openEntry(entry: WorldEntry) {
  if (editingEntry.value?.id === entry.id) return;
  editingId.value = entry.id; drawerTab.value = 'rules'; confirmEntryDelete.value = false;
  Object.assign(form, { title: entry.title, strategy: entry.strategy || '关键词', probability: entry.probability, keywords: (entry.keywords || []).join(', '), content: entry.content, order: entry.order, position: entry.position || '角色定义后', entityKind: entry.entityKind || 'auto' });
}
function addEntry() {
  if (!book.value) { toast.notify('请先新建世界书', { kind: 'error' }); return; }
  editingId.value = '__new__'; drawerTab.value = 'rules'; confirmEntryDelete.value = false;
  const maxOrder = book.value.entries.reduce((n, e) => Math.max(n, Number(e.order) || 0), 0);
  Object.assign(form, { title: '新条目', strategy: '关键词', probability: 100, keywords: '', content: '', order: maxOrder + 10, position: '角色定义后', entityKind: 'auto' });
}
function closeEntry() { editingId.value = null; confirmEntryDelete.value = false; confirmBookDelete.value = false; }
async function saveEntry() {
  if (!book.value) return;
  if (!form.title.trim()) { toast.notify('条目标题不能为空', { kind: 'error' }); return; }
  const payload = { title: form.title.trim(), strategy: form.strategy, probability: Math.max(0, Math.min(100, Math.round(Number(form.probability) || 0))), keywords: form.keywords.split(/[,，]/).map((x) => x.trim()).filter(Boolean), content: form.content, order: Number(form.order) || 0, position: form.position || '角色定义后', enabled: editingEntry.value ? editingEntry.value.enabled : true, entityKind: form.entityKind };
  if (isNew.value) {
    const created = await catalog.createEntry(book.value.id, payload);
    editingId.value = created.id;
    form.order = created.order;
    toast.notify('条目已创建');
  } else if (editingEntry.value) {
    await catalog.updateEntry({ ...editingEntry.value, ...payload } as WorldEntry, book.value.id);
    toast.notify('条目已保存');
  }
}
async function toggleEntry(e: WorldEntry) {
  if (!book.value) return;
  await catalog.updateEntry({ ...e, enabled: !e.enabled }, book.value.id);
}
async function removeEntry() {
  if (!book.value || !editingEntry.value) return;
  const bid = book.value.id; const removed = await catalog.deleteEntry(editingEntry.value.id, bid);
  editingId.value = null; confirmEntryDelete.value = false;
  toast.notify(`已删除条目「${removed.title}」`, { actionLabel: '撤销', action: async () => {
    const created = await catalog.createEntry(bid, removed as any);
    await catalog.updateEntry({ ...created, ...removed, id: created.id, order: removed.order } as WorldEntry, bid);
  } });
}
async function removeBook() {
  if (!book.value) return;
  const removed = await catalog.deleteBook(book.value.id);
  confirmBookDelete.value = false; editingId.value = null;
  toast.notify(`已删除世界书「${removed.name}」`, { actionLabel: '撤销', action: async () => { await catalog.restoreBook(removed); toast.notify('世界书已恢复'); } });
}
function clearFilter() { filter.value = '全部'; query.value = ''; }
</script>

<template>
  <div class="view worldbook-view v-world-view">
    <header class="view-header">
      <div class="view-heading">
        <h1 class="view-title">世界书</h1>
        <span class="view-count mono">{{ catalog.books.length }} 本</span>
        <span class="view-sub">关键词规则引擎 · 作用域与预算可追溯</span>
      </div>
      <div class="view-actions">
        <button class="btn btn-secondary" type="button" @click="newBook">＋ 新建世界书</button>
        <button class="btn btn-secondary" type="button" :disabled="!book" @click="addEntry">＋ 添加条目</button>
        <button class="btn btn-secondary" type="button" @click="app.setView('import')">导入世界书</button>
      </div>
    </header>
    <div v-if="!book" class="empty-hero">
      <h2>还没有世界书</h2>
      <p>可以新建一本世界书，或从 SillyTavern World Info / Lorebook JSON 导入。</p>
      <div class="empty-hero-actions"><button class="btn btn-primary" type="button" @click="newBook">＋ 新建世界书</button><button class="btn btn-secondary" type="button" @click="app.setView('import')">导入世界书</button></div>
    </div>
    <div v-else class="page-body world-body">
      <aside class="book-sidebar">
        <div class="book-sidebar-head"><span class="side-title">世界书</span><span class="mono side-total">{{ catalog.books.length }}</span></div>
        <div class="book-list">
          <button v-for="b in catalog.books" :key="b.id" class="book-item" :class="{ active: b.id === book.id }" type="button" @click="selectBook(b.id)">
            <span class="book-item-title">{{ b.name }}</span>
            <span class="book-item-scope">{{ scopeLabel(b) }}</span>
            <span class="book-item-meta mono">{{ b.entries.length }} 条 · {{ b.entries.filter((e) => e.enabled).length }} 启用</span>
          </button>
        </div>
        <div class="sidebar-foot">按作用域自动匹配角色 / 人格 / 会话</div>
      </aside>
      <div class="main-pane entry-pane v-entry-pane">
        <div class="book-head">
          <div class="book-heading">
            <input v-model="bookName" class="input v-book-name-input" type="text" maxlength="80" aria-label="世界书名称" @change="saveBookMeta" @keydown.enter="($event.target as HTMLInputElement).blur()" />
            <span class="tag accent">{{ scopeLabel(book) }}</span>
          </div>
          <div class="book-head-actions">
            <select class="select small" :value="book.scopeKey" aria-label="世界书作用域" @change="changeScope"><option value="global">全局</option><option value="character">角色专属</option></select>
            <select v-if="book.scopeKey === 'character'" class="select small" :value="book.linkedCharId || ''" aria-label="绑定角色" @change="changeLinkedChar"><option value="">选择角色…</option><option v-for="c in catalog.characters" :key="c.id" :value="c.id">{{ c.name }}</option></select>
            <span class="book-meta">启用 <strong class="mono">{{ enabledCount }}</strong> / {{ book.entries.length }}</span>
            <button class="btn btn-secondary btn-sm btn-delete" type="button" @click="confirmBookDelete = true">删除世界书</button>
          </div>
        </div>
        <div v-if="confirmBookDelete" class="v-inline-confirm" role="alert">
          <span>删除世界书「{{ book.name }}」及其中 {{ book.entries.length }} 条条目？角色绑定会解除，可在提示中撤销。</span>
          <button class="btn btn-danger btn-sm" type="button" @click="removeBook">确认删除</button>
          <button class="btn btn-secondary btn-sm" type="button" @click="confirmBookDelete = false">取消</button>
        </div>
        <div class="toolbar inner-toolbar">
          <div class="search-box"><input id="world-search" v-model="query" type="text" placeholder="搜索标题、关键词、内容…" autocomplete="off" /></div>
          <select v-model="filter" class="select small" aria-label="筛选世界书条目"><option v-for="f in ['全部', '已启用', '已停用', '常驻', '关键词']" :key="f" :value="f">{{ f }}</option></select>
          <span class="toolbar-info">显示 {{ entries.length }} / {{ book.entries.length }} · 关键词匹配扫描最近一条用户消息</span>
        </div>
        <div class="table-wrap v-world-table">
          <div v-if="!entries.length" class="empty-block tall">
            <strong>{{ book.entries.length ? '没有符合条件的条目' : '这本世界书还没有条目' }}</strong>
            <p>{{ book.entries.length ? '换个筛选或清空搜索词。' : '点击「添加条目」写入关键词、内容与插入位置。' }}</p>
            <button v-if="book.entries.length" class="btn btn-secondary btn-sm" type="button" @click="clearFilter">清除筛选</button>
            <button v-else class="btn btn-primary btn-sm" type="button" @click="addEntry">＋ 添加条目</button>
          </div>
          <table v-else class="data-table world-table v-table">
            <thead><tr><th style="width:40px">启用</th><th style="width:52px">顺序</th><th>标题 / 备注</th><th style="width:170px">主关键词</th><th style="width:82px">策略</th><th style="width:112px">位置</th><th style="width:58px">≈tok</th><th style="width:64px">触发%</th></tr></thead>
            <tbody>
              <tr v-for="e in entries" :key="e.id" class="row-clickable" :class="{ selected: editingId === e.id, 'row-disabled': !e.enabled }" @click="openEntry(e)">
                <td @click.stop><input type="checkbox" :checked="e.enabled" :aria-label="(e.enabled ? '停用 ' : '启用 ') + e.title" @change="toggleEntry(e)" /></td>
                <td class="mono dim">{{ String(e.order).padStart(2, '0') }}</td>
                <td><span class="entry-title">{{ e.title }}</span><span v-if="e.isCharacter" class="tag accent" style="margin-left:6px" title="该条目会进入演出角色队列">人物 / 角色</span></td>
                <td><span class="keywords-cell">{{ (e.keywords || []).join(' · ') || '—' }}</span></td>
                <td><span class="tag" :class="{ accent: e.strategy === '常驻' }">{{ e.strategy }}</span></td>
                <td class="dim">{{ e.position || '—' }}</td>
                <td class="mono">{{ tokens(e.content).toLocaleString() }}</td>
                <td class="mono">{{ e.probability }}%</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
      <aside v-if="editingId" class="detail-drawer world-drawer v-world-drawer" aria-label="世界书条目编辑">
        <header class="drawer-head">
          <div class="drawer-heading"><div><div class="drawer-title">{{ isNew ? '新条目' : `条目 · ${editingEntry?.title || form.title}` }}</div><div class="drawer-sub">{{ book.name }} · 顺序 {{ String(form.order).padStart(2, '0') }} · {{ editingEntry && !editingEntry.enabled ? '已停用' : '已启用' }}</div></div></div>
          <button class="icon-btn" type="button" aria-label="关闭条目抽屉" @click="closeEntry">×</button>
        </header>
        <div class="drawer-tabs">
          <button class="drawer-tab" :class="{ active: drawerTab === 'rules' }" type="button" @click="drawerTab = 'rules'">规则</button>
          <button class="drawer-tab" :class="{ active: drawerTab === 'test' }" type="button" @click="drawerTab = 'test'">触发测试</button>
        </div>
        <form v-if="drawerTab === 'rules'" class="drawer-form" @submit.prevent="saveEntry">
          <div class="drawer-body">
            <label class="form-row"><span>标题 / 备注</span><input v-model="form.title" class="input" type="text" maxlength="120" required /></label>
            <div class="form-pair">
              <label class="form-row"><span>策略</span><select v-model="form.strategy" class="select"><option value="常驻">常驻</option><option value="关键词">关键词</option><option value="向量化">向量化</option><option value="禁用">禁用</option></select></label>
              <label class="form-row"><span>触发概率 %</span><input v-model.number="form.probability" class="input mono" type="number" min="0" max="100" /></label>
            </div>
            <label class="form-row"><span>主关键词 <small>逗号分隔；常驻策略不需要</small></span><input v-model="form.keywords" class="input" type="text" placeholder="钟楼, 钟声, 钟" /></label>
            <label class="form-row"><span>内容 <small>≈ {{ tokens(form.content).toLocaleString() }} tokens</small></span><textarea v-model="form.content" class="textarea entry-content" rows="9"></textarea></label>
            <div class="form-pair">
              <label class="form-row"><span>插入顺序</span><input v-model.number="form.order" class="input mono" type="number" /></label>
              <label class="form-row"><span>插入位置</span><select v-model="form.position" class="select"><option v-for="p in allPositions" :key="p" :value="p">{{ p }}</option></select></label>
            </div>
            <label class="form-row"><span>人物 / 角色字段 <small>标记为人物后，该启用条目会被演出模式识别为一个角色；「自动识别」会检查标题「人物｜…」与内容开头「角色：…」</small></span>
              <select v-model="form.entityKind" class="select" data-world="entity-kind"><option value="auto">自动识别</option><option value="character">人物 · 角色（计入演出角色）</option><option value="other">其他设定（不计入角色）</option></select>
            </label>
            <div class="read-note">常驻条目始终触发；关键词条目按最近一条用户消息做大小写不敏感包含匹配。位置区分「角色定义前」进入 worldInfoBefore，其余进入 worldInfoAfter。</div>
            <div v-if="confirmEntryDelete" class="v-inline-confirm" role="alert">
              <span>确认删除条目「{{ form.title }}」？可从提示中撤销。</span>
              <button class="btn btn-danger btn-sm" type="button" @click="removeEntry">确认删除</button>
              <button class="btn btn-secondary btn-sm" type="button" @click="confirmEntryDelete = false">取消</button>
            </div>
          </div>
          <footer class="drawer-foot">
            <button v-if="!isNew" class="btn btn-secondary btn-delete" type="button" @click="confirmEntryDelete = true">删除条目</button><span v-else></span>
            <div class="drawer-foot-actions"><button class="btn btn-secondary" type="button" @click="closeEntry">取消</button><button class="btn btn-primary" type="submit">{{ isNew ? '创建条目' : '保存条目' }}</button></div>
          </footer>
        </form>
        <div v-else class="drawer-body">
          <div class="section-note">输入一段模拟消息或近期对话。使用当前世界书的启用规则做关键词 / 常驻匹配，不写入真实会话。</div>
          <label class="form-row"><span>模拟消息</span><textarea v-model="testText" class="textarea" rows="5" placeholder="她抬头看了看潮汐塔的钟楼…"></textarea></label>
          <div class="test-run-row"><button class="btn btn-secondary" type="button" @click="testRun = true">运行扫描</button><span class="foot-note">只测试当前世界书 · 本地关键词 / 常驻匹配</span></div>
          <div v-if="testRun" class="test-result">
            <div class="test-result-head"><span>命中 {{ testHits.length }} 条 · 约 {{ testTokens.toLocaleString() }} tokens</span><span class="mono">{{ book.entries.length }} 条规则</span></div>
            <div v-for="h in testHits" :key="h.entry.id" class="test-hit"><span class="tag" :class="h.reason === '常驻' ? 'accent' : 'info'">{{ h.reason === '常驻' ? '常驻' : '关键词' }}</span><div class="test-hit-main"><strong>{{ h.entry.title }}</strong><span>{{ h.reason }} · 顺序 {{ h.entry.order }} · {{ tokens(h.entry.content).toLocaleString() }} tok</span></div></div>
            <div v-if="!testHits.length" class="empty-inline">没有条目命中。可修改关键词或测试文本再试。</div>
            <div class="test-foot">{{ book.entries.length - testHits.length }} 条未命中或已停用</div>
          </div>
        </div>
      </aside>
    </div>
  </div>
</template>
