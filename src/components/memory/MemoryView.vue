<script setup lang="ts">
import { computed, reactive, ref } from 'vue';
import type { MemorySource } from '../../types';
import { useCatalogStore } from '../../stores/catalog';
import { useSessionStore } from '../../stores/session';
import { useSettingsStore } from '../../stores/settings';
import { useToastStore } from '../../stores/toast';

const catalog = useCatalogStore();
const session = useSessionStore();
const settings = useSettingsStore();
const toast = useToastStore();

const query = ref('');
const noteOpen = ref(false);
const confirmNote = ref(false);
const noteForm = reactive({ name: '', type: '笔记', scopeKey: 'global', characterId: '', sessionId: '', content: '' });
const confirmDeleteSource = ref(false);
const reindexing = ref(false);
const detail = computed(() => catalog.memoryDetail);
const hits = computed(() => catalog.memoryResults);
const detailChunks = computed(() => detail.value?.chunks || []);
const totalChunks = computed(() => catalog.memorySources.reduce((n, s) => n + (s.chunkCount || 0), 0));
const indexedCount = computed(() => catalog.memorySources.filter((s) => s.status === '已索引').length);
const scopeOptions = [['chat', '当前会话'], ['character', '当前角色'], ['global', '全局']] as const;
const scopeLabels: Record<string, string> = { chat: '当前会话', character: '当前角色', global: '全局' };

function tokens(text: string) { const s = String(text || ''); return s ? Math.ceil(s.length / 1.8) : 0; }
function truncate(text: string, n: number) { const s = String(text || '').replace(/\s+/g, ' '); return s.length > n ? s.slice(0, n) + '…' : s; }
function scopeLabel(key?: string | null) { return scopeLabels[key || 'global'] || key || '全局'; }
function sourceTypeGlyph(type: string) { return type === '笔记' ? '记' : type === 'PDF' ? 'P' : type === 'Markdown' ? 'M' : '文'; }

async function runSearch() {
  if (!query.value.trim()) { toast.notify('请输入检索关键词', { kind: 'error' }); return; }
  try { await catalog.searchMemory(query.value, session.activeId, settings.memoryCfg); }
  catch (err) { toast.notify('检索失败：' + (err instanceof Error ? err.message : String(err)), { kind: 'error' }); }
}
function setScope(key: 'chat' | 'character' | 'global', value: boolean) { settings.memoryCfg.scope[key] = value; settings.scheduleMemorySave(); }
function setThreshold(e: Event) { settings.memoryCfg.threshold = Number((e.target as HTMLInputElement).value); settings.scheduleMemorySave(); }
function setTopK(e: Event) { settings.memoryCfg.topK = Number((e.target as HTMLSelectElement).value); settings.scheduleMemorySave(); }
async function openSource(id: string) {
  try { await catalog.openMemorySource(id); confirmDeleteSource.value = false; }
  catch (err) { toast.notify('读取资料失败：' + (err instanceof Error ? err.message : String(err)), { kind: 'error' }); }
}
async function removeSource(s: MemorySource) {
  try {
    const removed = await catalog.deleteMemorySource(s.id);
    confirmDeleteSource.value = false;
    toast.notify(`已删除资料「${removed.name}」`, { actionLabel: '撤销', action: async () => { await catalog.restoreMemorySource(removed); toast.notify('资料已恢复'); } });
  } catch (err) { toast.notify('删除失败：' + (err instanceof Error ? err.message : String(err)), { kind: 'error' }); }
}
function openNote() {
  const cid = session.activeSession?.charId || catalog.selectedCharacterId || '';
  Object.assign(noteForm, { name: '', type: '笔记', scopeKey: 'global', characterId: cid, sessionId: session.activeId || '', content: '' });
  confirmNote.value = false; noteOpen.value = true;
}
async function submitNote() {
  if (!noteForm.name.trim()) { toast.notify('资料名称不能为空', { kind: 'error' }); return false; }
  if (!noteForm.content.trim()) { toast.notify('笔记内容不能为空', { kind: 'error' }); return false; }
  if (noteForm.scopeKey === 'chat' && !noteForm.sessionId) { toast.notify('当前会话范围需要选择一个会话', { kind: 'error' }); return false; }
  if (noteForm.scopeKey === 'character' && !noteForm.characterId) { toast.notify('当前角色范围需要选择一个角色', { kind: 'error' }); return false; }
  try {
    await catalog.createMemorySource({ name: noteForm.name.trim(), type: noteForm.type || '笔记', scopeKey: noteForm.scopeKey, characterId: noteForm.scopeKey === 'character' ? noteForm.characterId : null, sessionId: noteForm.scopeKey === 'chat' ? noteForm.sessionId : null, content: noteForm.content, status: '已索引', progress: 100 });
    noteOpen.value = false;
    toast.notify('笔记已创建并分块索引');
    return true;
  } catch (err) { toast.notify('创建失败：' + (err instanceof Error ? err.message : String(err)), { kind: 'error' }); return false; }
}
async function reindex() {
  if (reindexing.value) return;
  reindexing.value = true;
  try {
    const res = await catalog.reindexMemory();
    toast.notify(`索引已重建：${res.sources} 份资料 · ${res.chunks} 个分块`, { kind: 'ok' });
  } catch (err) { toast.notify('重建索引失败：' + (err instanceof Error ? err.message : String(err)), { kind: 'error' }); }
  finally { reindexing.value = false; }
}
</script>

<template>
  <div class="view memory-view v-memory-view">
    <header class="view-header">
      <div class="view-heading">
        <h1 class="view-title">记忆</h1>
        <span class="view-count mono">{{ catalog.memorySources.length }} 份资料 · {{ totalChunks }} 块 · {{ indexedCount }} 已索引</span>
        <span class="view-sub">关键词检索与上下文注入分离 · 修改即时保存</span>
      </div>
      <div class="view-actions">
        <button class="btn btn-secondary" type="button" @click="openNote">＋ 新建笔记</button>
        <button class="btn btn-secondary" type="button" :disabled="reindexing" @click="reindex">{{ reindexing ? '重建中…' : '重建索引' }}</button>
      </div>
    </header>
    <div class="page-body memory-body v-memory-body">
      <aside class="memory-sidebar v-memory-sidebar">
        <div class="memory-side-head"><div class="side-title">资料库 <span class="side-total mono">{{ catalog.memorySources.length }}</span></div></div>
        <div class="source-list">
          <div v-if="!catalog.memorySources.length" class="empty-block"><strong>还没有记忆资料</strong><p>点击「新建笔记」写一条可检索资料，或在导入页上传 Markdown / 文本文件。</p></div>
          <button v-for="s in catalog.memorySources" :key="s.id" class="source-item" :class="{ active: detail?.id === s.id }" type="button" @click="openSource(s.id)">
            <span class="source-top"><span class="source-title">{{ s.name }}</span><span class="source-type">{{ s.type }}</span></span>
            <span class="source-scope">{{ scopeLabel(s.scopeKey) }} · {{ s.chunkCount }} 块</span>
            <span class="status-text" :class="{ warn: s.status !== '已索引' }"><i class="sq" :class="s.status === '已索引' ? 'ok' : 'warn'"></i>{{ s.status }}{{ s.status !== '已索引' && s.progress != null ? ' · ' + s.progress + '%' : '' }}</span>
          </button>
        </div>
        <div class="sidebar-foot">作用域：当前会话 / 当前角色 / 全局</div>
      </aside>
      <section class="main-pane memory-main v-memory-main">
        <div class="retrieval-head"><h2 class="pane-title">检索测试</h2><span class="foot-note">会话级检索需要先在左侧对话中打开一个会话；角色与全局按当前会话归属判断。</span></div>
        <div class="retrieval-search">
          <div class="search-box wide"><input id="memory-query" v-model="query" type="text" placeholder="例如：钟楼的钟为什么停过？" autocomplete="off" @keydown.enter="runSearch" /></div>
          <button class="btn btn-primary" type="button" :disabled="catalog.memorySearching" @click="runSearch">{{ catalog.memorySearching ? '检索中…' : '检索' }}</button>
        </div>
        <div class="retrieval-controls">
          <div class="scope-checks">
            <span class="control-label">范围</span>
            <label v-for="[key, label] in scopeOptions" :key="key" class="check-row"><input type="checkbox" :checked="settings.memoryCfg.scope[key]" @change="setScope(key, ($event.target as HTMLInputElement).checked)" /><span>{{ label }}</span></label>
          </div>
          <label class="range-control"><span class="control-label">阈值</span><input type="range" min="0.10" max="0.90" step="0.02" :value="settings.memoryCfg.threshold" @input="setThreshold" /><span class="mono">{{ Number(settings.memoryCfg.threshold).toFixed(2) }}</span></label>
          <label class="select-inline"><span class="control-label">Top K</span><select class="select small" :value="settings.memoryCfg.topK" @change="setTopK"><option v-for="n in [1, 2, 3, 4, 5, 6, 8, 12]" :key="n" :value="n">{{ n }}</option></select></label>
        </div>
        <div class="result-summary">
          <span v-if="query.trim()">命中 <strong class="mono">{{ hits.length }}</strong> 条 · Top K {{ settings.memoryCfg.topK }} · 阈值 {{ Number(settings.memoryCfg.threshold).toFixed(2) }}</span>
          <span v-else>输入问题后开始检索。当前会话：{{ session.activeSession?.title || '未打开' }}</span>
          <span class="tag mem">关键词评分</span>
        </div>
        <div class="table-wrap v-memory-results">
          <div v-if="!hits.length" class="empty-block tall">
            <strong>{{ catalog.memoryResults.length || query.trim() ? '没有达到阈值的记忆块' : '还没有检索结果' }}</strong>
            <p>尝试降低阈值、增加 Top K、勾选更多范围，或换一个更贴近资料原文的关键词。</p>
          </div>
          <table v-else class="data-table memory-table v-table">
            <thead><tr><th style="width:38px">#</th><th>资料 / 摘录</th><th style="width:66px">块号</th><th style="width:76px">范围</th><th style="width:70px">得分</th></tr></thead>
            <tbody>
              <tr v-for="(r, idx) in hits" :key="r.id" :class="{ selected: detailChunks.some((c) => c.id === r.id) }" class="row-clickable" @click="openSource(r.sourceId)">
                <td class="mono dim">{{ idx + 1 }}</td>
                <td><div class="result-source"><strong>{{ r.sourceName }}</strong> <span class="tag">记忆块</span></div><div class="result-snippet">{{ truncate(r.content, 110) }}</div></td>
                <td class="mono">#{{ r.no }}</td>
                <td>{{ scopeLabel(r.scopeKey) }}</td>
                <td class="mono"><strong>{{ r.score.toFixed(2) }}</strong></td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
      <aside v-if="detail" class="detail-drawer memory-drawer v-memory-drawer" aria-label="资料详情">
        <header class="drawer-head">
          <div class="drawer-heading"><span class="file-glyph tone-teal">{{ sourceTypeGlyph(detail.type) }}</span><div><div class="drawer-title">{{ detail.name }}</div><div class="drawer-sub">{{ scopeLabel(detail.scopeKey) }} · {{ detail.type }} · {{ detailChunks.length }} 块</div></div></div>
          <button class="icon-btn" type="button" aria-label="关闭资料详情" @click="catalog.memoryDetail = null">×</button>
        </header>
        <div class="drawer-body">
          <div class="info-grid">
            <div><span>范围</span><strong>{{ scopeLabel(detail.scopeKey) }}</strong></div>
            <div><span>索引状态</span><strong>{{ detail.status }}</strong></div>
            <div><span>资料类型</span><strong>{{ detail.type }}</strong></div>
            <div><span>分块数</span><strong class="mono">{{ detailChunks.length }}</strong></div>
          </div>
          <div class="section-label">分块 <span class="mono dim">{{ detailChunks.length }}</span></div>
          <div class="chunk-list">
            <div v-for="c in detailChunks" :key="c.id" class="chunk-row v-chunk-row">
              <span class="chunk-no mono">#{{ c.no }}</span>
              <span class="chunk-text">{{ c.content }}</span>
              <span class="tag" :class="c.indexed ? '' : 'warn'">{{ c.indexed ? '已索引' : '待索引' }}</span>
              <small class="mono dim">≈ {{ tokens(c.content).toLocaleString() }} tok</small>
            </div>
            <div v-if="!detailChunks.length" class="empty-inline">这份资料没有分块。</div>
          </div>
          <div v-if="confirmDeleteSource" class="v-inline-confirm" role="alert">
            <span>确认删除资料「{{ detail.name }}」及 {{ detailChunks.length }} 个分块？原始上传文件不会删除，可从提示中撤销。</span>
            <button class="btn btn-danger btn-sm" type="button" @click="removeSource(detail)">确认删除</button>
            <button class="btn btn-secondary btn-sm" type="button" @click="confirmDeleteSource = false">取消</button>
          </div>
        </div>
        <footer class="drawer-foot"><span class="foot-note">被上下文命中的资料块会注入 chatHistory 前的长期记忆区</span><button class="btn btn-secondary btn-delete" type="button" @click="confirmDeleteSource = true">删除资料</button></footer>
      </aside>
    </div>
    <div v-if="noteOpen" class="overlay-layer">
      <div class="overlay-scrim" @click="noteOpen = false"></div>
      <aside class="overlay-drawer v-memory-note-drawer" role="dialog" aria-modal="true" aria-label="新建记忆笔记">
        <header class="overlay-head"><div><div class="overlay-title">新建记忆笔记</div><div class="overlay-sub">保存即按段落切分并建立关键词索引</div></div><button class="icon-btn" type="button" aria-label="关闭新建笔记" @click="noteOpen = false">×</button></header>
        <form class="drawer-form" @submit.prevent="submitNote">
          <div class="drawer-body">
            <label class="form-row"><span>资料名称</span><input v-model="noteForm.name" class="input" type="text" maxlength="80" required placeholder="例如：旧港值更簿" /></label>
            <div class="form-pair">
              <label class="form-row"><span>类型</span><select v-model="noteForm.type" class="select"><option value="笔记">笔记</option><option value="资料">资料</option><option value="设定">设定</option></select></label>
              <label class="form-row"><span>作用域</span><select v-model="noteForm.scopeKey" class="select"><option value="global">全局</option><option value="character">当前角色</option><option value="chat">当前会话</option></select></label>
            </div>
            <label v-if="noteForm.scopeKey === 'character'" class="form-row"><span>归属角色</span><select v-model="noteForm.characterId" class="select"><option value="">选择角色…</option><option v-for="c in catalog.characters" :key="c.id" :value="c.id">{{ c.name }}</option></select></label>
            <label v-if="noteForm.scopeKey === 'chat'" class="form-row"><span>归属会话</span><select v-model="noteForm.sessionId" class="select"><option value="">选择会话…</option><option v-for="s in session.sessions" :key="s.id" :value="s.id">{{ s.title }}</option></select></label>
            <label class="form-row"><span>内容 <small>约 {{ tokens(noteForm.content).toLocaleString() }} tokens · 每个空行/标记标题分段</small></span><textarea v-model="noteForm.content" class="textarea" rows="12" required placeholder="写入希望角色在相关对话中回忆起的设定、事实或资料…"></textarea></label>
            <div class="read-note">全局资料需要勾选检索范围「全局」才会命中；角色 / 会话资料按归属自动限定。注入记忆会占用上下文窗口预算。</div>
          </div>
          <footer class="drawer-foot"><span class="foot-note">无遥测 · 保存到本机 SQLite</span><div class="drawer-foot-actions"><button class="btn btn-secondary" type="button" @click="noteOpen = false">取消</button><button class="btn btn-primary" type="submit">保存并索引</button></div></footer>
        </form>
      </aside>
    </div>
  </div>
</template>
