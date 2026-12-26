<script setup lang="ts">
import { computed, onMounted, reactive, ref, watch } from 'vue';
import type { Character } from '../../types';
import { useAppStore } from '../../stores/app';
import { useCatalogStore } from '../../stores/catalog';
import { useChatStore } from '../../stores/chat';
import { useToastStore } from '../../stores/toast';

const app = useAppStore();
const catalog = useCatalogStore();
const chat = useChatStore();
const toast = useToastStore();
const query = ref('');
const filter = ref<'全部' | '收藏'>('全部');
const tab = ref<'overview' | 'edit' | 'books'>('overview');
const confirmDelete = ref(false);
const edit = reactive({ name: '', author: '', version: '', description: '', personality: '', scenario: '', firstMes: '', systemPrompt: '', tags: '' });

const filtered = computed(() => catalog.characters.filter((c) => {
  if (filter.value === '收藏' && !c.favorite) return false;
  const q = query.value.trim().toLowerCase();
  return !q || [c.name, c.author, c.description, c.tags.join(' ')].join(' ').toLowerCase().includes(q);
}));
const selected = computed(() => catalog.selectedCharacter);
const linkedBooks = computed(() => catalog.books.filter((b) => selected.value?.bookIds?.includes(b.id)));

function syncForm() {
  const c = selected.value;
  if (!c) return;
  Object.assign(edit, { name: c.name, author: c.author, version: c.version, description: c.description, personality: c.personality, scenario: c.scenario, firstMes: c.firstMes, systemPrompt: c.systemPrompt, tags: c.tags.join(', ') });
  confirmDelete.value = false;
}
watch(() => catalog.selectedCharacterId, () => { syncForm(); tab.value = 'overview'; });
onMounted(() => { syncForm(); });

async function save() {
  if (!selected.value) return;
  if (!edit.name.trim()) { toast.notify('角色名称不能为空', { kind: 'error' }); return; }
  await catalog.updateCharacter(selected.value.id, { name: edit.name.trim(), author: edit.author, version: edit.version, description: edit.description, personality: edit.personality, scenario: edit.scenario, firstMes: edit.firstMes, systemPrompt: edit.systemPrompt, tags: edit.tags.split(/[,，]/).map((x) => x.trim()).filter(Boolean) });
  tab.value = 'overview'; toast.notify('角色已保存');
}
async function createNew() {
  const c = await catalog.createCharacter({ name: '未命名角色' });
  syncForm(); tab.value = 'edit'; toast.notify(`已新建角色「${c.name}」`);
}
async function toggleFavorite(c: Character) { await catalog.updateCharacter(c.id, { favorite: !c.favorite }); }
async function toggleStageActor(e: Event) {
  const c = selected.value;
  if (!c) return;
  const checked = (e.target as HTMLInputElement).checked;
  try { await catalog.updateCharacter(c.id, { stageActor: checked }); toast.notify(checked ? `已将「${c.name}」勾选为演出角色，可在演出左侧「角色」中绑定模型` : `「${c.name}」已取消演出角色勾选，仍保留在经典角色库`); }
  catch (err) { toast.notify('更新演出角色失败：' + (err instanceof Error ? err.message : String(err)), { kind: 'error' }); (e.target as HTMLInputElement).checked = !checked; }
}
async function startChat() {
  if (!selected.value) return;
  await chat.startChatForCharacter(selected.value.id);
  app.setView('chat');
}
function openBook(id: string) { catalog.selectBook(id); app.setView('worldbook'); }
async function removeCharacter() {
  const c = selected.value;
  if (!c) return;
  const removed = await catalog.deleteCharacter(c.id);
  await app.refresh();
  const restored = removed;
  toast.notify(`已删除角色「${c.name}」及其会话`, { actionLabel: '撤销', action: async () => {
    try {
      await catalog.restoreCharacter(restored as any);
      await app.refresh();
      toast.notify(`已恢复角色「${c.name}」及其会话与世界书绑定`);
    } catch (err) { toast.notify('恢复角色失败：' + (err instanceof Error ? err.message : String(err)), { kind: 'error' }); }
  } });
  confirmDelete.value = false;
}
</script>

<template>
  <section class="view v-library-view">
    <header class="view-header">
      <div class="view-heading"><h1 class="view-title">角色库</h1><span class="view-count">显示 {{ filtered.length }} / {{ catalog.characters.length }}</span></div>
      <div class="view-actions"><button class="btn btn-primary btn-sm" type="button" @click="createNew">＋ 新建角色</button></div>
    </header>
    <div class="toolbar">
      <div class="search-box"><input id="library-search" v-model="query" type="text" placeholder="搜索名字、作者、简介、标签…" autocomplete="off" /></div>
      <div class="filter-tabs"><button class="filter-tab" :class="{ active: filter === '全部' }" type="button" @click="filter = '全部'">全部</button><button class="filter-tab" :class="{ active: filter === '收藏' }" type="button" @click="filter = '收藏'">收藏</button></div>
      <span class="toolbar-info">数据存于本机 SQLite</span>
    </div>
    <div class="page-body v-library-body">
      <div class="v-library-list">
        <button v-for="c in filtered" :key="c.id" class="v-char-row" :class="{ active: c.id === catalog.selectedCharacterId }" type="button" @click="catalog.selectCharacter(c.id)">
          <span class="v-char-avatar">{{ c.avatar ? '' : c.glyph }}<img v-if="c.avatar" :src="c.avatar" :alt="c.name + ' 封面'" /></span>
          <span class="v-char-main"><span class="v-char-name">{{ c.name }}<span v-if="c.version" class="version">{{ c.version }}</span></span><span class="v-char-sub">{{ c.author || '未知作者' }}</span><span class="v-char-preview">{{ c.previewText || '暂无简介' }}</span></span>
          <span class="v-char-side"><span v-if="c.stageActor" class="tag accent">演出角色</span><span v-if="c.favorite" class="v-star">★</span><span v-for="b in c.bookIds" :key="b" class="tag">书</span></span>
        </button>
        <div v-if="!filtered.length" class="empty-block tall"><strong>{{ catalog.characters.length ? '没有匹配的角色' : '还没有角色' }}</strong><p>{{ catalog.characters.length ? '换个搜索词或清空筛选。' : '从导入页上传角色卡，或新建一个空白角色。' }}</p></div>
      </div>
      <div v-if="selected" class="v-library-detail">
        <div class="v-detail-cover"><span class="v-detail-avatar">{{ selected.avatar ? '' : selected.glyph }}<img v-if="selected.avatar" :src="selected.avatar" :alt="selected.name + ' 封面'" /></span><div class="v-detail-heading"><div class="v-detail-name">{{ selected.name }}<span v-if="selected.version" class="version">{{ selected.version }}</span></div><div class="foot-note">{{ selected.author || '未知作者' }}</div><div class="v-detail-actions"><button class="btn btn-primary btn-sm" type="button" @click="startChat">开始对话</button><button class="btn btn-secondary btn-sm" type="button" @click="toggleFavorite(selected)">{{ selected.favorite ? '★ 已收藏' : '☆ 收藏' }}</button></div></div></div>
        <div class="v-detail-tabs"><button v-for="t in [{ id: 'overview', label: '概览' }, { id: 'edit', label: '编辑' }, { id: 'books', label: '世界书' }]" :key="t.id" class="v-detail-tab" :class="{ active: tab === t.id }" type="button" @click="tab = t.id as any">{{ t.label }}</button></div>
        <div class="v-detail-scroll">
          <template v-if="tab === 'overview'">
            <div class="v-read-block"><div class="field-label">简介</div><p>{{ selected.description || '暂无简介' }}</p></div>
            <div class="v-read-block"><div class="field-label">性格</div><p>{{ selected.personality || '—' }}</p></div>
            <div class="v-read-block"><div class="field-label">场景</div><p>{{ selected.scenario || '—' }}</p></div>
            <div v-if="selected.tags.length" class="v-tag-row"><span v-for="t in selected.tags" :key="t" class="tag">{{ t }}</span></div>
            <label class="v-read-block" style="display:flex;align-items:flex-start;gap:10px;cursor:pointer">
              <input type="checkbox" data-library="stage-actor" :checked="!!selected.stageActor" style="margin-top:4px;accent-color:var(--accent);width:15px;height:15px" @change="toggleStageActor" />
              <span><strong style="color:var(--paper);font-weight:600">设为演出角色</strong><br /><small class="foot-note">角色卡不自动等于演出角色。勾选后这张卡才计入一名演出角色；未勾选仍可作为主卡提供开场和世界书，但不会自行参与推进。模型绑定在演出工作区左侧「角色」中单独配置。</small></span>
            </label>
            <div class="v-form-block v-danger-zone"><button class="btn btn-secondary btn-sm" type="button" @click="confirmDelete = true">删除角色</button><div v-if="confirmDelete" class="v-inline-confirm" role="alert"><span>删除「{{ selected.name }}」以及关联会话、记忆？世界书会保留并解绑。</span><button class="btn btn-danger btn-sm" type="button" @click="removeCharacter">确认删除</button><button class="btn btn-secondary btn-sm" type="button" @click="confirmDelete = false">取消</button></div></div>
          </template>
          <form v-else-if="tab === 'edit'" class="drawer-form v-edit-form" @submit.prevent="save">
            <div class="v-two-col"><label class="form-row"><span>名称</span><input v-model="edit.name" class="input" name="name" required /></label><label class="form-row"><span>作者</span><input v-model="edit.author" class="input" name="author" /></label></div>
            <div class="v-two-col"><label class="form-row"><span>版本（来自角色卡）</span><input v-model="edit.version" class="input" name="version" placeholder="角色卡未提供则留空" /></label><label class="form-row"><span>标签（逗号分隔）</span><input v-model="edit.tags" class="input" name="tags" /></label></div>
            <label class="form-row"><span>简介</span><textarea v-model="edit.description" class="textarea" rows="5"></textarea></label>
            <div class="v-two-col"><label class="form-row"><span>性格</span><textarea v-model="edit.personality" class="textarea" rows="3"></textarea></label><label class="form-row"><span>场景</span><textarea v-model="edit.scenario" class="textarea" rows="3"></textarea></label></div>
            <label class="form-row"><span>开场白</span><textarea v-model="edit.firstMes" class="textarea" rows="4"></textarea></label>
            <label class="form-row"><span>角色系统提示</span><textarea v-model="edit.systemPrompt" class="textarea" rows="3"></textarea></label>
            <div class="v-form-actions"><button class="btn btn-primary" type="submit">保存角色</button></div>
          </form>
          <div v-else>
            <div class="field-label">绑定的世界书</div>
            <div v-for="b in linkedBooks" :key="b.id" class="v-row-card"><span><strong>{{ b.name }}</strong><small>{{ b.entries.length }} 条 · {{ b.scopeKey === 'global' ? '全局' : '角色' }}</small></span><button class="btn btn-secondary btn-sm" type="button" @click="openBook(b.id)">打开</button></div>
            <div v-if="!linkedBooks.length" class="empty-block"><span>这个角色还没有绑定世界书。可到世界书工作区创建，或导入内嵌世界书的角色卡。</span></div>
          </div>
        </div>
      </div>
      <div v-else class="v-library-detail empty-block tall"><p>选择左侧角色查看详情。</p></div>
    </div>
  </section>
</template>
