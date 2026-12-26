<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { useStageCastStore, type CardDetail, type CardLinkedBook, type CardSearchItem, type WorldbookCharacter } from '../../stores/cast';
import { useSettingsStore } from '../../../../../src/stores/settings';
import { useToastStore } from '../../../../../src/stores/toast';

const emit = defineEmits<{ back: [] }>();
const cast = useStageCastStore();
const settings = useSettingsStore();
const toast = useToastStore();

const selected = ref<string[]>([]);
const seenIds = ref<Set<string>>(new Set());
const actorQuery = ref('');
const addTab = ref<'cards' | 'worldbook' | 'manual'>('cards');
const bulkConfig = ref('');
const pendingRemove = ref('');
const saving = ref('');
const manual = reactive({ name: '', description: '', personality: '', scenario: '', systemPrompt: '', configId: '' });

const cardQuery = ref('');
const cardSearching = ref(false);
const cardSearched = ref(false);
const cardResults = ref<CardSearchItem[]>([]);
const cardHasMore = ref(false);
const cardSearchError = ref('');
const cardDetailError = ref('');
const selectedCardId = ref('');
const cardDetail = ref<CardDetail | null>(null);
const detailLoading = ref(false);
let cardSearchSeq = 0;
let detailSeq = 0;

const LINKED_PAGE_SIZE = 12;
interface LinkedBookState { bookId: string; items: WorldbookCharacter[]; total: number; matched: number; hasMore: boolean; loading: boolean; error: string; }
const activeLinkedBookId = ref('');
const linkedBook = ref<LinkedBookState | null>(null);
let linkedSeq = 0;

interface BookDrawer { items: WorldbookCharacter[]; total: number; matched: number; hasMore: boolean; loading: boolean; error: string; query: string; }
const openBookId = ref('');
const bookStates = reactive<Record<string, BookDrawer>>({});

const chatConfigs = computed(() => settings.chatConfigs.filter((c) => c.valid));
const defaultConfig = computed(() => chatConfigs.value.find((c) => c.id === settings.stage.roleRoutes.character.configId) || null);
const defaultName = computed(() => defaultConfig.value?.name || '尚未设置默认模型');
const active = computed(() => cast.active);
const visibleActors = computed(() => {
  const q = actorQuery.value.trim().toLowerCase();
  return active.value.filter((a) => !q || `${a.name} ${a.sourceLabel} ${a.summary}`.toLowerCase().includes(q));
});
const activeIds = computed(() => active.value.map((a) => a.id));
const allChecked = computed(() => activeIds.value.length > 0 && activeIds.value.every((id) => selected.value.includes(id)));
const someChecked = computed(() => selected.value.length > 0 && !allChecked.value);
const independentCount = computed(() => active.value.filter((a) => !!a.configId).length);
const sourceBooks = computed(() => cast.sources.worldbooks || []);
const linkedBooks = computed<CardLinkedBook[]>(() => cardDetail.value?.linkedBooks || []);
const tabs = computed(() => [
  { id: 'cards' as const, label: '角色卡检索', hint: `${cast.sources.cards.active}/${cast.sources.cards.total}` },
  { id: 'worldbook' as const, label: '世界书人物', hint: `${cast.sources.worldbookActiveTotal}/${cast.sources.worldbookCharacterTotal}` },
  { id: 'manual' as const, label: '手动添加', hint: `${cast.sources.manual.active || 0}` },
]);

watch(() => cast.items.map((a) => `${a.id}:${a.enabled}`).join('|'), () => {
  const valid = new Set(activeIds.value);
  selected.value = selected.value.filter((id) => valid.has(id));
  for (const id of activeIds.value) if (!seenIds.value.has(id)) selected.value.push(id);
  seenIds.value = new Set(cast.items.map((a) => a.id));
});

function configLabel(id?: string | null) { const c = chatConfigs.value.find((x) => x.id === id); return c ? `${c.name} · ${c.modelName || c.modelModel || '模型'}` : '未选择'; }
function kindLabel(kind: string) { return ({ card: '角色卡', worldbook: '世界书人物', manual: '手动添加' } as any)[kind] || kind; }
function toggleSelect(id: string, checked: boolean) { if (checked) { if (!selected.value.includes(id)) selected.value.push(id); } else selected.value = selected.value.filter((x) => x !== id); }
function toggleAll(checked: boolean) { selected.value = checked ? [...activeIds.value] : []; }

async function changeDefault(e: Event) {
  const id = (e.target as HTMLSelectElement).value || null;
  settings.stage.roleRoutes.character.configId = id;
  saving.value = 'default';
  try { await settings.saveStageNow(); await cast.load(); toast.notify(`默认角色模型已切换为：${configLabel(id)}`); }
  catch (err) { toast.notify('保存默认模型失败：' + (err instanceof Error ? err.message : String(err)), { kind: 'error' }); }
  finally { saving.value = ''; }
}
async function applyBulk() {
  if (!selected.value.length) { toast.notify('请先勾选至少一个已启用的角色', { kind: 'error' }); return; }
  saving.value = 'bulk';
  try {
    const target = bulkConfig.value || null;
    const res = await cast.bindMany([...selected.value], target);
    toast.notify(target ? `已将 ${res.updated} 个角色绑定到：${configLabel(target)}` : `已让 ${res.updated} 个角色跟随默认模型：${defaultName.value}`);
  } catch (err) { toast.notify('批量绑定失败：' + (err instanceof Error ? err.message : String(err)), { kind: 'error' }); }
  finally { saving.value = ''; }
}
async function changeActorModel(actor: any, e: Event) {
  const id = (e.target as HTMLSelectElement).value || null;
  saving.value = actor.id;
  try { await cast.updateActor(actor.id, { configId: id }); toast.notify(`${actor.name} 已${id ? '独立绑定到：' + configLabel(id) : '改为跟随默认模型'}`); }
  catch (err) { toast.notify('绑定失败：' + (err instanceof Error ? err.message : String(err)), { kind: 'error' }); }
  finally { saving.value = ''; }
}
function linkedBookActive(book: CardLinkedBook) {
  const live = (cast.sources.worldbooks || []).find((b) => b.id === book.id);
  return live ? live.activeCount : book.activeCount;
}
function syncCandidateEnabled(actorId: string, enabled: boolean, configId: string | null) {
  for (const st of [linkedBook.value, ...Object.values(bookStates)]) {
    if (!st) continue;
    const row = st.items.find((x) => x.id === actorId);
    if (row) { row.enabled = enabled; row.configId = configId; }
  }
}
async function removeActor(actor: any) {
  if (actor.kind === 'manual') { pendingRemove.value = actor.id; return; }
  saving.value = actor.id;
  try {
    const res = await cast.updateActor(actor.id, { enabled: false });
    syncCandidateEnabled(actor.id, false, null);
    toast.notify(`「${res.name || actor.name}」已停用，仍保留在所属世界书`);
  } catch (err) { toast.notify('停用角色失败：' + (err instanceof Error ? err.message : String(err)), { kind: 'error' }); }
  finally { saving.value = ''; }
}
async function removeManual(actor: any) {
  saving.value = actor.id;
  try { await cast.removeManual(actor.id); pendingRemove.value = ''; toast.notify(`已移除手动角色：${actor.name}`); }
  catch (err) { toast.notify('移除失败：' + (err instanceof Error ? err.message : String(err)), { kind: 'error' }); }
  finally { saving.value = ''; }
}

function resetLinkedBook() {
  linkedSeq++;
  activeLinkedBookId.value = '';
  linkedBook.value = null;
}
function resetCardView() {
  detailSeq++;
  selectedCardId.value = '';
  cardDetail.value = null;
  detailLoading.value = false;
  cardDetailError.value = '';
  resetLinkedBook();
}
async function searchCards() {
  const q = cardQuery.value.trim();
  const seq = ++cardSearchSeq;
  resetCardView();
  cardSearching.value = false; cardHasMore.value = false;
  if (!q) { cardSearchError.value = '请输入角色名、作者或标签中的关键词，再检索角色卡。'; cardResults.value = []; cardSearched.value = false; return; }
  cardSearching.value = true; cardSearchError.value = ''; cardResults.value = []; cardSearched.value = false;
  try {
    const res = await cast.searchCards(q, 5);
    if (seq !== cardSearchSeq) return;
    cardResults.value = res.items || []; cardHasMore.value = !!res.hasMore; cardSearched.value = true;
  } catch (err) { if (seq === cardSearchSeq) { cardSearchError.value = err instanceof Error ? err.message : String(err); cardSearched.value = true; } }
  finally { if (seq === cardSearchSeq) cardSearching.value = false; }
}
async function openCardDetail(item: CardSearchItem) {
  const seq = ++detailSeq;
  resetLinkedBook();
  selectedCardId.value = item.id; cardDetail.value = null; cardDetailError.value = ''; detailLoading.value = true;
  try {
    const detail = await cast.cardDetail(item.id);
    if (seq !== detailSeq) return;
    const books = Array.isArray(detail?.linkedBooks) ? detail.linkedBooks : [];
    cardDetail.value = { ...detail, linkedBooks: books };
    detailLoading.value = false;
    if (books.length) selectLinkedBook(books[0].id);
  } catch (err) {
    if (seq !== detailSeq) return;
    cardDetailError.value = err instanceof Error ? err.message : String(err);
    detailLoading.value = false;
  }
}
function retryCardDetail() {
  const item = cardResults.value.find((r) => r.id === selectedCardId.value);
  if (item) void openCardDetail(item);
}
function selectLinkedBook(bookId: string) {
  const detail = cardDetail.value;
  if (!detail || !(detail.linkedBooks || []).some((b) => b.id === bookId)) return;
  const current = linkedBook.value;
  if (activeLinkedBookId.value === bookId && current && current.bookId === bookId && (current.loading || !current.error)) return;
  linkedSeq++;
  activeLinkedBookId.value = bookId;
  linkedBook.value = { bookId, items: [], total: 0, matched: 0, hasMore: false, loading: false, error: '' };
  void loadLinkedCandidates(bookId, false);
}
async function loadLinkedCandidates(bookId: string, append: boolean) {
  const st = linkedBook.value;
  if (!st || st.bookId !== bookId || activeLinkedBookId.value !== bookId || st.loading) return;
  if (append && !st.hasMore) return;
  const req = ++linkedSeq;
  st.loading = true; st.error = '';
  const offset = append ? st.items.length : 0;
  const isCurrent = () => linkedSeq === req && linkedBook.value === st && activeLinkedBookId.value === bookId;
  try {
    const res = await cast.bookCharacters(bookId, { offset, limit: LINKED_PAGE_SIZE });
    if (!isCurrent()) return;
    const page = Array.isArray(res.items) ? res.items : [];
    st.items = append ? [...st.items, ...page] : page;
    st.total = typeof res.total === 'number' ? res.total : st.items.length;
    st.matched = typeof res.matched === 'number' ? res.matched : st.total;
    st.hasMore = !!res.hasMore;
  } catch (err) {
    if (isCurrent()) st.error = err instanceof Error ? err.message : String(err);
  } finally {
    if (isCurrent()) st.loading = false;
  }
}
function retryLinked() {
  const st = linkedBook.value;
  if (!st || st.loading) return;
  void loadLinkedCandidates(st.bookId, st.items.length > 0 && st.hasMore);
}
function loadMoreLinked() {
  const st = linkedBook.value;
  if (st) void loadLinkedCandidates(st.bookId, true);
}
async function toggleLinkedCandidate(candidate: WorldbookCharacter, checked: boolean, e: Event) {
  if (saving.value) { (e.target as HTMLInputElement).checked = candidate.enabled; return; }
  saving.value = candidate.id;
  try {
    const res = await cast.updateActor(candidate.id, { enabled: checked });
    const enabled = !!res.enabled;
    syncCandidateEnabled(candidate.id, enabled, res.configId || null);
    toast.notify(enabled ? `「${candidate.name}」已启用；可在左侧单独指定模型` : `「${candidate.name}」已停用，仍保留在所属世界书`);
  } catch (err) {
    (e.target as HTMLInputElement).checked = candidate.enabled;
    toast.notify('更新世界书人物失败：' + (err instanceof Error ? err.message : String(err)), { kind: 'error' });
  } finally { saving.value = ''; }
}

function ensureBookState(bookId: string): BookDrawer {
  if (!bookStates[bookId]) bookStates[bookId] = { items: [], total: 0, matched: 0, hasMore: false, loading: false, error: '', query: '' };
  return bookStates[bookId];
}
async function toggleBook(bookId: string) {
  if (openBookId.value === bookId) { openBookId.value = ''; return; }
  // Only one isolated worldbook drawer stays mounted / cached at a time.
  for (const key of Object.keys(bookStates)) if (key !== bookId) delete bookStates[key];
  openBookId.value = bookId;
  const st = ensureBookState(bookId);
  if (!st.items.length && !st.error) await loadBook(bookId, false);
}
async function loadBook(bookId: string, append: boolean) {
  const st = ensureBookState(bookId);
  if (st.loading) return;
  st.loading = true; st.error = '';
  const offset = append ? st.items.length : 0;
  try {
    const res = await cast.bookCharacters(bookId, { query: st.query.trim(), offset, limit: 12 });
    if (bookStates[bookId] !== st) return;
    st.items = append ? [...st.items, ...res.items] : res.items;
    st.total = res.total; st.matched = res.matched; st.hasMore = res.hasMore;
  } catch (err) { if (bookStates[bookId] === st) st.error = err instanceof Error ? err.message : String(err); }
  finally { st.loading = false; }
}
async function searchBook(bookId: string) {
  const st = ensureBookState(bookId);
  st.items = []; st.total = 0; st.hasMore = false;
  await loadBook(bookId, false);
}
async function toggleWbCandidate(actor: WorldbookCharacter, checked: boolean, e: Event) {
  if (saving.value) { (e.target as HTMLInputElement).checked = actor.enabled; return; }
  saving.value = actor.id;
  try {
    const res = await cast.updateActor(actor.id, { enabled: checked });
    const enabled = !!res.enabled;
    syncCandidateEnabled(actor.id, enabled, res.configId || null);
    toast.notify(enabled ? `「${actor.name}」已启用；可回到左侧名单单独指定模型` : `「${actor.name}」已停用，仍保留在所属世界书`);
  } catch (err) {
    (e.target as HTMLInputElement).checked = actor.enabled;
    toast.notify('更新世界书人物失败：' + (err instanceof Error ? err.message : String(err)), { kind: 'error' });
  } finally { saving.value = ''; }
}
async function addManual() {
  if (!manual.name.trim()) { toast.notify('请填写角色名称', { kind: 'error' }); return; }
  saving.value = 'manual';
  try {
    const actor = await cast.addManual({ name: manual.name.trim(), description: manual.description.trim(), personality: manual.personality.trim(), scenario: manual.scenario.trim(), systemPrompt: manual.systemPrompt.trim(), configId: manual.configId || null });
    Object.assign(manual, { name: '', description: '', personality: '', scenario: '', systemPrompt: '', configId: '' });
    toast.notify(`已添加手动角色：${actor.name}`);
  } catch (err) { toast.notify('添加失败：' + (err instanceof Error ? err.message : String(err)), { kind: 'error' }); }
  finally { saving.value = ''; }
}

onMounted(async () => { try { await cast.load(); } catch (err) { toast.notify('载入角色列表失败：' + (err instanceof Error ? err.message : String(err)), { kind: 'error' }); } });
onBeforeUnmount(() => { cardSearchSeq++; detailSeq++; linkedSeq++; });
</script>

<template>
  <div class="v-cast-page">
    <header class="v-cast-head">
      <div class="v-cast-intro">
        <div class="v-cast-eyebrow"><button type="button" class="v-cast-back" data-action="cast-back-to-show" @click="emit('back')">← 返回剧情</button><span>ROLES · 角色与模型</span></div>
        <h1>角色与模型绑定</h1>
        <p>角色由你显式启用，每个角色共用默认模型或独立模型。角色卡是设定来源，不是角色本身；检索角色卡可查看并启用它关联世界书里的人物。世界书人物按所属世界书分别读取，展开哪一本就只读取哪一本；没有对应来源时再手动添加。</p>
      </div>
      <div class="v-cast-stats">
        <div><strong>{{ cast.counts.enabled ?? 0 }}</strong><span>已启用</span></div>
        <div><strong>{{ cast.sources.cards.active }}</strong><span>来自角色卡</span></div>
        <div><strong>{{ cast.counts.worldbook ?? 0 }}</strong><span>世界书人物</span></div>
        <div><strong>{{ cast.counts.manual ?? 0 }}</strong><span>手动添加</span></div>
        <div class="is-accent"><strong>{{ independentCount }}</strong><span>独立模型</span></div>
      </div>
    </header>

    <section class="v-cast-default">
      <div class="v-cast-default-copy">
        <div class="v-cast-card-label">默认模型 <small>未单独指定模型的角色共用这份对话配置；旁白模型在设置中单独选择</small></div>
        <select class="select v-cast-default-select" data-cast="default-config" :value="settings.stage.roleRoutes.character.configId || ''" :disabled="saving === 'default'" @change="changeDefault">
          <option value="">未设置默认模型</option>
          <option v-for="c in chatConfigs" :key="c.id" :value="c.id">{{ c.name }} · {{ c.modelName }} + {{ c.presetName }}</option>
        </select>
        <p v-if="!chatConfigs.length" class="v-cast-warn">还没有有效的对话配置，请先到「配置」工作区保存模型＋预设。</p>
      </div>
      <div class="v-cast-batch">
        <div><strong>批量绑定 <em>仅对当前勾选的角色生效</em></strong><small>已勾选 {{ selected.length }} / {{ activeIds.length }} 位 · 默认全选；可以只改绑其中几位，或让全部跟随默认</small></div>
        <div class="v-cast-batch-row">
          <select class="select" data-cast="bulk-config" v-model="bulkConfig">
            <option value="">跟随默认（清除独立绑定）</option>
            <option v-for="c in chatConfigs" :key="c.id" :value="c.id">{{ c.name }} · {{ c.modelName }}</option>
          </select>
          <button class="btn btn-primary btn-sm" type="button" data-action="cast-bind-selected" :disabled="!selected.length || !!saving" @click="applyBulk">{{ saving === 'bulk' ? '绑定中…' : (bulkConfig ? '绑定到该模型' : '恢复跟随默认') }}</button>
        </div>
      </div>
    </section>

    <div class="v-cast-grid">
      <main class="v-cast-roster">
        <div class="v-cast-roster-head">
          <div><strong>已启用角色</strong><span class="tag accent">{{ active.length }}</span><small>新建剧情时默认带入全部已启用角色，创建前仍可增减</small></div>
          <div class="v-cast-search"><span aria-hidden="true">⌕</span><input v-model="actorQuery" type="search" placeholder="筛选已启用角色…" aria-label="筛选已启用角色" /></div>
        </div>
        <div class="v-cast-table">
          <div class="v-cast-tr v-cast-thead">
            <label class="v-cast-checkbox" title="全选已启用角色"><input type="checkbox" data-cast="select-all" :checked="allChecked" :indeterminate="someChecked" @change="toggleAll(($event.target as HTMLInputElement).checked)" /><span>全选</span></label>
            <span>角色 / 来源</span><span>模型绑定</span><span>操作</span>
          </div>
          <div v-if="!visibleActors.length" class="v-cast-empty">
            <strong>{{ active.length ? '没有匹配的已启用角色' : '还没有启用任何角色' }}</strong>
            <p v-if="active.length">换个关键词，或清空筛选。</p>
            <p v-else>角色不会自动启用。到右侧「角色卡检索」找一张卡，再启用它关联世界书里的人物；也可以在「世界书人物」里按书启用，或直接手动添加。未启用的角色不会载入左侧名单。</p>
          </div>
          <div v-for="actor in visibleActors" :key="actor.id" class="v-cast-tr v-cast-actor" :data-actor-id="actor.id" :data-kind="actor.kind">
            <label class="v-cast-checkbox"><input type="checkbox" class="v-cast-select" :checked="selected.includes(actor.id)" :aria-label="'选择 ' + actor.name" @change="toggleSelect(actor.id, ($event.target as HTMLInputElement).checked)" /></label>
            <div class="v-cast-who">
              <span class="v-cast-glyph" :class="'is-' + actor.kind">{{ actor.glyph || actor.name.slice(0, 1) }}</span>
              <div><strong>{{ actor.name }}<span class="v-cast-kind" :class="'is-' + actor.kind">{{ kindLabel(actor.kind) }}</span><span v-if="actor.configId" class="v-cast-kind is-override">独立模型</span></strong><small>{{ actor.sourceLabel }} · {{ actor.summary }}</small></div>
            </div>
            <select class="select v-cast-actor-model" :aria-label="actor.name + ' 的模型'" :value="actor.configId || ''" :disabled="!!saving" @change="changeActorModel(actor, $event)">
              <option value="">跟随默认 · {{ defaultName }}</option>
              <option v-for="c in chatConfigs" :key="c.id" :value="c.id">{{ c.name }} · {{ c.modelName }}</option>
            </select>
            <div class="v-cast-row-actions">
              <span v-if="actor.kind === 'card'" class="v-cast-row-note">由角色库管理</span>
              <template v-else-if="actor.kind === 'manual'"><button v-if="pendingRemove !== actor.id" class="btn btn-ghost btn-sm" type="button" @click="pendingRemove = actor.id">移除</button><template v-else><button class="btn btn-danger btn-sm" type="button" @click="removeManual(actor)">确认</button><button class="btn btn-secondary btn-sm" type="button" @click="pendingRemove = ''">取消</button></template></template>
              <button v-else class="btn btn-ghost btn-sm" type="button" :disabled="!!saving" @click="removeActor(actor)">停用</button>
            </div>
          </div>
        </div>
        <p class="v-cast-footnote"><strong>只在创建剧情时快照。</strong>这里的启用、停用与模型绑定只影响之后新建的剧情；已经创建的剧情保留当时的角色、主卡与逐角色模型来源，不会中途被改动。</p>
      </main>

      <aside class="v-cast-add">
        <div class="v-cast-add-head"><div><strong>启用角色</strong><small>按需检索或按书启用，不会一次读取整个角色库</small></div><span class="tag">{{ cast.items.length }} 位已启用</span></div>
        <div class="v-cast-tabs" role="tablist">
          <button v-for="t in tabs" :key="t.id" type="button" role="tab" :class="{ active: addTab === t.id }" :data-cast-tab="t.id" @click="addTab = t.id">{{ t.label }}<small>{{ t.hint }}</small></button>
        </div>

        <div v-if="addTab === 'cards'" class="v-cast-pane">
          <div class="v-cast-pane-note">角色卡只提供设定，不会在这里被启用为角色。输入关键词手动检索，结果只列短名单；点开一张卡时只读取这张卡的文字摘要，以及它关联世界书里的人物候选。</div>
          <form class="v-cast-card-search" @submit.prevent="searchCards">
            <div class="v-cast-search is-wide"><span aria-hidden="true">⌕</span><input v-model="cardQuery" type="search" data-cast="card-query" placeholder="输入角色名、作者或标签…" aria-label="按关键词手动检索角色卡" /></div>
            <button class="btn btn-secondary btn-sm" type="submit" data-action="cast-search-cards" :disabled="cardSearching">{{ cardSearching ? '检索中…' : '检索角色卡' }}</button>
          </form>
          <p v-if="cardSearchError" class="v-cast-warn">{{ cardSearchError }}</p>
          <div v-if="cardSearching" class="v-cast-initial is-loading"><div class="v-cast-initial-mark">查</div><strong>正在检索角色卡…</strong></div>
          <div v-else-if="!cardSearched && !cardSearchError" class="v-cast-initial">
            <div class="v-cast-initial-mark">卡</div><strong>输入关键词，手动检索角色卡</strong><p>例如输入「沈知微」再点「检索角色卡」。不会预先加载整库；点开一张卡后，可启用它关联世界书里的人物。</p>
          </div>
          <div v-else-if="cardSearched && !cardResults.length && !cardSearchError" class="v-cast-empty is-small"><strong>没有匹配角色卡</strong><p>换个关键词或到「角色库」新建。不会自动退回显示全部卡片。</p></div>
          <template v-if="cardResults.length">
            <div class="v-cast-result-label">短名单 · {{ cardResults.length }} 张{{ cardHasMore ? '（仅显示前几张，可继续缩小关键词）' : '' }}</div>
            <button v-for="r in cardResults" :key="r.id" type="button" class="v-card-result" :class="{ selected: selectedCardId === r.id }" :data-card-result-id="r.id" @click="openCardDetail(r)">
              <span class="v-cast-glyph is-card">{{ r.glyph }}</span>
              <span><strong>{{ r.name }}</strong><small>{{ r.author || '未知作者' }} · {{ r.sourceLabel }}</small></span>
              <em v-if="r.stageActor" class="is-on">角色库已勾选</em>
            </button>
          </template>
          <div v-if="detailLoading" class="v-cast-initial is-loading"><div class="v-cast-initial-mark">读</div><strong>正在读取这张角色卡…</strong></div>
          <div v-else-if="cardDetailError" class="v-card-detail-error" role="alert"><span>读取角色卡失败：{{ cardDetailError }}</span><button type="button" data-action="cast-card-detail-retry" @click="retryCardDetail">重试</button></div>
          <article v-else-if="cardDetail" class="v-card-detail" data-testid="card-detail">
            <header><span class="v-cast-glyph is-card">{{ cardDetail.glyph }}</span><div><strong>{{ cardDetail.name }}</strong><small>{{ cardDetail.sourceLabel }} · {{ cardDetail.bookCount }} 本关联世界书</small></div><em v-if="cardDetail.stageActor" class="is-on">角色库已勾选</em></header>
            <div v-if="cardDetail.tags.length" class="v-card-detail-tags"><span v-for="t in cardDetail.tags" :key="t">{{ t }}</span></div>
            <p v-if="cardDetail.previewText"><b>简介</b>{{ cardDetail.previewText }}</p>
            <p v-if="cardDetail.firstMesText"><b>开场摘录{{ cardDetail.firstMesTruncated ? '（已截断）' : '' }}</b>{{ cardDetail.firstMesText }}</p>
            <p v-if="!cardDetail.previewText && !cardDetail.firstMesText" class="foot-note">这张卡没有可展示的文字简介。</p>
            <section class="v-card-linked">
              <div class="v-card-linked-head"><strong>关联世界书人物</strong><small v-if="linkedBooks.length">这张卡关联 {{ linkedBooks.length }} 本世界书，选择一本查看其中的人物；勾选即启用为参与角色。</small></div>
              <div v-if="!linkedBooks.length" class="v-card-linked-empty">
                <strong>没有关联的世界书人物候选</strong>
                <p>这张角色卡没有关联的世界书，或关联的世界书里没有可识别的人物条目。</p>
                <p>角色卡只是设定来源，不会在这里被添加为角色。可以在「角色库」显式勾选这张卡，或切换到「手动添加」新建角色。</p>
              </div>
              <template v-else>
                <div class="v-card-linked-books" role="tablist" aria-label="关联世界书">
                  <button v-for="book in linkedBooks" :key="book.id" type="button" role="tab" class="v-card-linked-book" :class="{ active: activeLinkedBookId === book.id }" :aria-selected="activeLinkedBookId === book.id" :data-book-id="book.id" @click="selectLinkedBook(book.id)">
                    <strong>{{ book.name }}</strong>
                    <small>{{ book.characterCount }} 位人物 · 已启用 {{ linkedBookActive(book) }}</small>
                  </button>
                </div>
                <div v-if="linkedBook" class="v-card-linked-panel" role="tabpanel">
                  <div v-if="linkedBook.error" class="v-card-linked-error" role="alert"><span>读取人物候选失败：{{ linkedBook.error }}</span><button type="button" data-action="cast-card-retry" :disabled="linkedBook.loading" @click="retryLinked">{{ linkedBook.loading ? '重试中…' : '重试' }}</button></div>
                  <div v-if="linkedBook.loading && !linkedBook.items.length" class="v-card-linked-status">正在读取这本世界书里的人物…</div>
                  <div v-else-if="!linkedBook.items.length && !linkedBook.error" class="v-card-linked-status">这本世界书没有可启用的人物条目。</div>
                  <div v-else-if="linkedBook.items.length" class="v-card-linked-list">
                    <div v-for="candidate in linkedBook.items" :key="candidate.id" class="v-card-linked-character" :class="{ selected: candidate.enabled }" :data-actor-id="candidate.id">
                      <label>
                        <input type="checkbox" :checked="candidate.enabled" :disabled="!!saving" @change="toggleLinkedCandidate(candidate, ($event.target as HTMLInputElement).checked, $event)" />
                        <span class="v-cast-glyph is-worldbook">{{ candidate.glyph || candidate.name.slice(0, 1) }}</span>
                        <span class="v-card-linked-who"><strong>{{ candidate.name }}</strong><small v-if="candidate.teaser">{{ candidate.teaser }}</small></span>
                      </label>
                      <em class="v-card-linked-state-tag">{{ candidate.enabled ? '已启用' : '未启用' }}</em>
                    </div>
                  </div>
                  <div v-if="linkedBook.items.length && linkedBook.hasMore" class="v-card-linked-more">
                    <span>已显示 {{ linkedBook.items.length }} / {{ linkedBook.total }} 位</span>
                    <button type="button" data-action="cast-card-load-more" :disabled="linkedBook.loading || !!linkedBook.error" @click="loadMoreLinked">{{ linkedBook.loading ? '读取中…' : '加载更多' }}</button>
                  </div>
                  <div v-else-if="linkedBook.items.length && !linkedBook.loading && !linkedBook.error" class="v-card-linked-more is-end"><span>已显示全部 {{ linkedBook.items.length }} 位人物</span></div>
                </div>
                <div v-else class="v-card-linked-status">正在读取这本世界书里的人物…</div>
              </template>
            </section>
          </article>
        </div>

        <div v-else-if="addTab === 'worldbook'" class="v-cast-pane">
          <div class="v-cast-pane-note">不同世界书各自成抽屉，互不混排、不会同时读取。展开一本才查询该书的「人物｜…」「角色：…」条目；启用后才会出现在左侧名单，成为参与角色。</div>
          <div v-if="!sourceBooks.length" class="v-cast-empty is-small"><strong>没有识别到世界书人物</strong><p>到「世界书」给人物条目使用「人物｜名字」标题，或在条目编辑里把字段设为「人物 · 角色」。</p></div>
          <div v-for="book in sourceBooks" :key="book.id" class="v-cast-book" :class="{ 'is-open': openBookId === book.id }" :data-book-id="book.id">
            <button type="button" class="v-cast-book-head" data-action="cast-toggle-book" :aria-expanded="openBookId === book.id" @click="toggleBook(book.id)">
              <span class="v-cast-book-glyph">册</span>
              <span><strong>{{ book.name }}</strong><small>{{ book.scopeKey === 'global' ? '全局世界书' : '角色关联 / 内嵌世界书' }}</small></span>
              <em>{{ book.characterCount }} 位人物<span>{{ book.activeCount }} 位已启用</span></em><i aria-hidden="true">{{ openBookId === book.id ? '−' : '+' }}</i>
            </button>
            <div v-if="openBookId === book.id" class="v-cast-book-drawer">
              <div class="v-cast-book-tools">
                <input v-model="bookStates[book.id].query" type="search" data-cast="book-query" :aria-label="'在 ' + book.name + ' 中筛选人物'" placeholder="只在这本世界书里筛选人物…" @keydown.enter.prevent="searchBook(book.id)" />
                <button type="button" data-action="cast-search-book" :disabled="bookStates[book.id].loading" @click="searchBook(book.id)">筛选</button>
              </div>
              <div v-if="bookStates[book.id].error" class="v-cast-warn">{{ bookStates[book.id].error }} <button type="button" @click="loadBook(book.id, false)">重试</button></div>
              <div v-else-if="bookStates[book.id].loading && !bookStates[book.id].items.length" class="v-cast-book-loading">正在读取「{{ book.name }}」的人物…</div>
              <div v-else-if="!bookStates[book.id].items.length" class="v-cast-book-loading">{{ bookStates[book.id].query ? '这本世界书里没有匹配的人物。' : '这本世界书没有可启用的人物条目。' }}</div>
              <div v-for="candidate in bookStates[book.id].items" :key="candidate.id" class="v-cast-wb-candidate" :class="{ selected: candidate.enabled }" :data-actor-id="candidate.id">
                <label><input type="checkbox" :checked="candidate.enabled" :disabled="!!saving" @change="toggleWbCandidate(candidate, ($event.target as HTMLInputElement).checked, $event)" /><span class="v-cast-glyph is-worldbook">{{ candidate.glyph }}</span><span><strong>{{ candidate.name }}</strong><small>{{ candidate.enabled ? '已启用 · 可单独绑定模型' : '仅在本世界书候选中' }}</small></span></label>
                <span class="v-cast-wb-status">{{ candidate.enabled ? '已启用' : '未启用' }}</span>
              </div>
              <div v-if="bookStates[book.id].hasMore" class="v-cast-book-more"><span>已显示 {{ bookStates[book.id].items.length }} / {{ bookStates[book.id].total }}</span><button type="button" data-action="cast-load-more-book" :disabled="bookStates[book.id].loading" @click="loadBook(book.id, true)">{{ bookStates[book.id].loading ? '读取中…' : '加载更多' }}</button></div>
              <div v-else-if="bookStates[book.id].items.length" class="v-cast-book-more is-end"><span>已显示全部 {{ bookStates[book.id].total }} 位匹配人物</span></div>
            </div>
          </div>
        </div>

        <form v-else class="v-cast-pane v-cast-manual" @submit.prevent="addManual">
          <div class="v-cast-pane-note">没有对应角色卡和世界书人物时，可以直接写一个自定义角色。它作为扩展角色参与剧情，不会取代主卡，也不会抢占开场。</div>
          <label class="form-row"><span>角色名称 <small>必填</small></span><input class="input" data-cast="manual-name" v-model="manual.name" maxlength="80" placeholder="如：档案馆夜班抄写员" /></label>
          <label class="form-row"><span>简介 / 行动倾向</span><textarea class="textarea" data-cast="manual-description" rows="3" v-model="manual.description" placeholder="想做什么、知道什么、如何行动…"></textarea></label>
          <div class="v-cast-form-grid"><label class="form-row"><span>性格</span><input class="input" data-cast="manual-personality" v-model="manual.personality" placeholder="克制、好奇、口是心非…" /></label><label class="form-row"><span>当前处境</span><input class="input" data-cast="manual-scenario" v-model="manual.scenario" placeholder="夜里独自值守…" /></label></div>
          <label class="form-row"><span>补充设定 / 行为约束（可选）</span><textarea class="textarea" data-cast="manual-system-prompt" rows="2" v-model="manual.systemPrompt" placeholder="只写角色自己的行动原则…"></textarea></label>
          <label class="form-row"><span>独立模型（可选）</span><select class="select" data-cast="manual-config" v-model="manual.configId"><option value="">跟随默认 · {{ defaultName }}</option><option v-for="c in chatConfigs" :key="c.id" :value="c.id">{{ c.name }} · {{ c.modelName }}</option></select></label>
          <button class="btn btn-primary" type="submit" data-action="cast-add-manual" :disabled="!!saving">{{ saving === 'manual' ? '添加中…' : '添加并启用' }}</button>
        </form>
      </aside>
    </div>
  </div>
</template>

<style scoped>
.v-cast-page{height:100%;min-height:0;flex:1;width:100%;overflow:auto;padding:20px clamp(18px,2.4vw,34px) 30px;color:var(--text);background:radial-gradient(820px 340px at 6% -14%,rgba(218,112,44,.105),transparent 68%),radial-gradient(760px 380px at 100% 0%,rgba(86,112,156,.09),transparent 66%),linear-gradient(155deg,#19191a 0%,#141619 56%,#111316 100%);scrollbar-width:thin}
.v-cast-head{display:flex;align-items:flex-end;justify-content:space-between;gap:22px;max-width:1480px;margin:0 auto 16px}.v-cast-intro{min-width:0}.v-cast-eyebrow{display:flex;align-items:center;gap:10px;font:600 9.5px/1.2 var(--font-mono);letter-spacing:.19em;color:var(--accent-hover)}.v-cast-back{padding:5px 9px;border:1px solid rgba(255,232,207,.13);border-radius:7px;background:rgba(255,255,255,.025);color:#d7c2ae;font:500 10px/1.2 var(--font-ui);letter-spacing:.02em;cursor:pointer}.v-cast-back:hover{border-color:rgba(222,147,94,.48);color:#ffe0c3}.v-cast-head h1{margin:8px 0 6px;font:500 clamp(24px,2.5vw,32px)/1.25 var(--font-serif);letter-spacing:.07em;color:#f3e8da}.v-cast-head p{max-width:760px;margin:0;color:#aa9c8d;font-size:11.5px;line-height:1.8}
.v-cast-stats{display:flex;flex:none;gap:1px;border:1px solid rgba(255,232,207,.09);border-radius:11px;overflow:hidden;background:rgba(255,232,207,.08)}.v-cast-stats>div{min-width:77px;padding:10px 12px;background:#1b1a1a;display:flex;flex-direction:column;gap:3px}.v-cast-stats strong{font:500 21px/1.1 var(--font-serif);color:#f1e6d8}.v-cast-stats span{font-size:9px;color:#988a7b;white-space:nowrap}.v-cast-stats .is-accent strong{color:#e9aa77}
.v-cast-default{display:grid;grid-template-columns:minmax(0,1fr) minmax(340px,.78fr);gap:24px;max-width:1480px;margin:0 auto 13px;padding:14px 18px;border:1px solid rgba(218,112,44,.24);border-radius:13px;background:linear-gradient(113deg,#33241d,#211e1d 55%,#1c1c1d);box-shadow:0 14px 34px rgba(0,0,0,.18)}.v-cast-default-copy,.v-cast-batch{min-width:0}.v-cast-card-label{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap;margin-bottom:8px;font-size:11.5px;font-weight:600;color:#f0e2d1}.v-cast-card-label small,.v-cast-batch small{font-weight:400;color:#a39585;font-size:10px;line-height:1.6}.v-cast-default-select{width:100%;max-width:540px}.v-cast-warn{margin:7px 0 0;color:#e4ae75;font-size:10.5px;line-height:1.65}.v-cast-batch{display:flex;flex-direction:column;gap:8px}.v-cast-batch>div:first-child{display:flex;flex-direction:column;gap:3px;font-size:11.5px;color:#f0e2d1}.v-cast-batch strong em{font-style:normal;font-weight:400;color:#ba9a7c;font-size:9.5px;margin-left:4px}.v-cast-batch-row{display:flex;gap:7px;flex-wrap:wrap}.v-cast-batch-row .select{flex:1;min-width:170px}
.v-cast-grid{display:grid;grid-template-columns:minmax(0,1.28fr) minmax(365px,.72fr);gap:14px;max-width:1480px;margin:auto;align-items:start}.v-cast-roster,.v-cast-add{border:1px solid rgba(255,232,207,.085);border-radius:13px;background:#1b1b1c;box-shadow:0 18px 40px rgba(0,0,0,.21);overflow:hidden}.v-cast-roster{background:linear-gradient(155deg,#1d1c1c,#191a1c)}
.v-cast-roster-head{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:13px 16px;border-bottom:1px solid rgba(255,232,207,.065)}.v-cast-roster-head>div:first-child{display:flex;align-items:center;gap:7px;flex-wrap:wrap;font-size:12px;color:#f0e3d3}.v-cast-roster-head small{font-size:9.5px;color:#918576}.v-cast-search{display:flex;align-items:center;gap:5px;padding:5px 9px;border:1px solid rgba(255,232,207,.12);border-radius:8px;background:#151618;min-width:178px}.v-cast-search span{color:#8e8173}.v-cast-search input{width:100%;min-width:0;border:0;outline:0;background:transparent;color:#e8dbcc;font-size:10.5px}.v-cast-search.is-wide{margin-bottom:0}.v-cast-search input::placeholder{color:#7e7368}
.v-cast-table{min-width:0}.v-cast-tr{display:grid;grid-template-columns:50px minmax(0,1fr) minmax(172px,220px) 78px;align-items:center;gap:9px;padding:10px 13px;border-bottom:1px solid rgba(255,255,255,.045)}.v-cast-thead{font:500 9px/1.2 var(--font-mono);letter-spacing:.08em;color:#897d70;background:rgba(255,255,255,.02);text-transform:uppercase}.v-cast-actor:hover{background:rgba(255,255,255,.025)}.v-cast-checkbox{display:inline-flex;align-items:center;gap:4px;color:#a99a89;font-size:9px;cursor:pointer}.v-cast-checkbox input,.v-cast-wb-candidate input{accent-color:var(--accent);width:14px;height:14px}
.v-cast-who{display:flex;align-items:center;gap:9px;min-width:0}.v-cast-who>div{min-width:0;display:flex;flex-direction:column;gap:3px}.v-cast-who strong{display:flex;align-items:center;gap:5px;flex-wrap:wrap;color:#f1e5d6;font-size:12px;font-weight:600}.v-cast-who small{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#978a7b;font-size:10px}.v-cast-glyph{display:inline-grid;place-items:center;flex:none;width:32px;height:32px;border-radius:9px;border:1px solid rgba(255,255,255,.1);background:linear-gradient(145deg,rgba(255,255,255,.075),rgba(255,255,255,.012));font:500 15px/1 var(--font-serif);color:#f0e2d2}.v-cast-glyph.is-worldbook{color:#b8d4df;border-color:rgba(118,160,184,.25);background:rgba(65,103,124,.22)}.v-cast-glyph.is-manual{color:#e2c68c;border-color:rgba(220,176,105,.25);background:rgba(120,87,40,.22)}
.v-cast-kind{display:inline-block;padding:1px 4px;border:1px solid rgba(255,232,207,.13);border-radius:4px;font:500 8px/1.3 var(--font-ui);color:#b0a08e;letter-spacing:.02em}.v-cast-kind.is-worldbook{color:#a8c8d8;border-color:#35505c}.v-cast-kind.is-manual{color:#e2c68c;border-color:#5b4a2c}.v-cast-kind.is-override{color:#ebb084;border-color:#68401f;background:rgba(218,112,44,.12)}.v-cast-actor-model{width:100%;min-width:0;font-size:10px}.v-cast-row-actions{display:flex;justify-content:flex-end;gap:4px}.v-cast-row-actions .btn{padding-left:6px;padding-right:6px}.v-cast-empty{padding:34px 24px;text-align:center}.v-cast-empty strong{display:block;font:500 17px/1.4 var(--font-serif);color:#efe1cf;margin-bottom:6px}.v-cast-empty p{margin:0;color:#998b7b;font-size:11px;line-height:1.8}.v-cast-empty.is-small{padding:23px 14px;border:1px dashed rgba(255,232,207,.12);border-radius:10px}.v-cast-footnote{display:block;margin:0;padding:11px 16px;color:#8f8273;font-size:10px;line-height:1.7}.v-cast-footnote strong{color:#bfa992;font-weight:500}
.v-cast-add{background:linear-gradient(155deg,#1c1c1d,#18191b)}.v-cast-add-head{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:13px 15px;border-bottom:1px solid rgba(255,232,207,.065)}.v-cast-add-head>div{display:flex;flex-direction:column;gap:3px}.v-cast-add-head strong{color:#f0e3d3;font-size:12px}.v-cast-add-head small{color:#938676;font-size:9.5px}.v-cast-tabs{display:flex;gap:1px;padding:7px 8px 0;border-bottom:1px solid rgba(255,232,207,.07)}.v-cast-tabs button{flex:1;min-width:0;padding:8px 3px 9px;border:0;border-bottom:2px solid transparent;background:transparent;color:#9e9080;font-size:10.5px;cursor:pointer;white-space:nowrap}.v-cast-tabs button small{display:inline-block;margin-left:4px;padding:1px 4px;border:1px solid rgba(255,232,207,.1);border-radius:4px;color:#988a7b;font:500 8px/1.3 var(--font-mono)}.v-cast-tabs button:hover{color:#f1e4d4}.v-cast-tabs button.active{color:#f4b887;border-bottom-color:#dd8851;background:linear-gradient(180deg,transparent,rgba(218,112,44,.08))}.v-cast-tabs button.active small{color:#e0ad85;border-color:rgba(218,112,44,.23)}
.v-cast-pane{display:flex;flex-direction:column;gap:8px;padding:13px 14px 15px;max-height:calc(100vh - 320px);overflow:auto;scrollbar-width:thin}.v-cast-pane-note{margin:0;color:#9c8e7e;font-size:10px;line-height:1.75}.v-cast-card-search{display:flex;gap:6px;align-items:center}.v-cast-card-search .v-cast-search{flex:1;min-width:0}.v-cast-card-search .btn{flex:none;height:30px}.v-cast-initial{display:flex;flex-direction:column;align-items:center;gap:7px;padding:25px 20px;border:1px dashed rgba(255,232,207,.12);border-radius:11px;background:rgba(10,11,12,.18);text-align:center}.v-cast-initial-mark{display:grid;place-items:center;width:34px;height:34px;border:1px solid rgba(218,112,44,.28);border-radius:10px;background:rgba(218,112,44,.08);color:#e3aa7a;font:500 15px/1 var(--font-serif)}.v-cast-initial strong{color:#d8c8b5;font-size:11px;font-weight:500}.v-cast-initial p{margin:0;color:#8f8273;font-size:10px;line-height:1.7}.v-cast-initial.is-loading{padding:20px}.v-cast-result-label{font:500 8.5px/1.4 var(--font-mono);color:#8f8172;letter-spacing:.05em;padding:2px 1px 0}
.v-card-result{display:flex;align-items:center;gap:9px;width:100%;padding:8px 9px;border:1px solid rgba(255,232,207,.085);border-radius:9px;background:rgba(255,255,255,.018);text-align:left;cursor:pointer;color:#e6d8c7;transition:all .14s}.v-card-result:hover{border-color:rgba(226,149,96,.32);background:rgba(218,112,44,.055)}.v-card-result.selected{border-color:rgba(226,149,96,.45);background:rgba(218,112,44,.095)}.v-card-result>span:nth-child(2){display:flex;flex-direction:column;gap:2px;min-width:0;flex:1}.v-card-result strong{font-size:11px;font-weight:600;color:#f0e4d5}.v-card-result small{color:#928576;font-size:9px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.v-card-result>em{font-style:normal;font-size:8.5px;padding:2px 5px;border:1px solid rgba(255,232,207,.12);border-radius:4px;color:#a89a89;white-space:nowrap}.v-card-result>em.is-on{color:#edbc95;border-color:rgba(218,112,44,.4);background:rgba(218,112,44,.1)}
.v-card-detail{padding:12px;border:1px solid rgba(226,149,96,.29);border-radius:11px;background:#211e1c;box-shadow:0 12px 24px rgba(0,0,0,.18)}.v-card-detail>header{display:flex;align-items:center;gap:9px}.v-card-detail>header>div{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1}.v-card-detail>header strong{font-size:12.5px;color:#f5e7d5}.v-card-detail>header small{font-size:9px;color:#9c8d7d}.v-card-detail>header>em{font-style:normal;font-size:8.5px;padding:2px 5px;border:1px solid rgba(255,232,207,.13);border-radius:4px;color:#b0a08e;white-space:nowrap}.v-card-detail>header>em.is-on{color:#edbc95;border-color:rgba(218,112,44,.4)}.v-card-detail-tags{display:flex;gap:4px;flex-wrap:wrap;margin:8px 0 0}.v-card-detail-tags span{font-size:8.5px;padding:2px 5px;border-radius:4px;background:rgba(255,255,255,.045);color:#bdae9c}.v-card-detail p{display:flex;flex-direction:column;gap:3px;margin:9px 0 0;color:#cbbdad;font:400 10.5px/1.8 var(--font-serif)}.v-card-detail p b{font:500 8.5px/1.4 var(--font-mono);letter-spacing:.08em;color:#d3a278;font-style:normal}.v-card-detail>.btn{margin-top:11px;width:100%;justify-content:center}.v-card-detail-note{display:block;margin-top:6px;color:#918373;font-size:9px;line-height:1.65}
.v-cast-book{border:1px solid rgba(255,232,207,.085);border-radius:10px;background:#1e1e1f;overflow:hidden;transition:border-color .15s}.v-cast-book.is-open{border-color:rgba(226,149,96,.3);background:#1c1c1d}.v-cast-book-head{display:flex;align-items:center;gap:9px;width:100%;padding:9px 10px;border:0;background:transparent;color:#e7dac9;text-align:left;cursor:pointer}.v-cast-book-head:hover{background:rgba(255,255,255,.025)}.v-cast-book-glyph{display:grid;place-items:center;flex:none;width:29px;height:29px;border:1px solid rgba(118,160,184,.24);border-radius:8px;background:rgba(65,103,124,.17);color:#adc9d8;font:500 12px/1 var(--font-serif)}.v-cast-book-head>span:nth-child(2){display:flex;flex-direction:column;gap:2px;min-width:0;flex:1}.v-cast-book-head strong{font-size:10.5px;font-weight:600;color:#eee1d1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.v-cast-book-head small{font-size:8.5px;color:#8f8172}.v-cast-book-head>em{display:flex;flex-direction:column;align-items:flex-end;gap:2px;font-style:normal;font-size:9px;color:#d8b190;white-space:nowrap}.v-cast-book-head>em span{font-size:8px;color:#8f8172}.v-cast-book-head>i{font-style:normal;font-size:15px;font-weight:300;color:#c9a98e;width:14px;text-align:center}
.v-cast-book-drawer{padding:9px 10px 10px;border-top:1px solid rgba(255,232,207,.075);background:#171819;display:flex;flex-direction:column;gap:5px}.v-cast-book-tools{display:flex;gap:5px;margin-bottom:2px}.v-cast-book-tools input{flex:1;min-width:0;height:27px;padding:0 8px;border:1px solid rgba(255,232,207,.11);border-radius:6px;background:#111214;color:#e3d5c3;font-size:9.5px;outline:0}.v-cast-book-tools input:focus{border-color:rgba(226,149,96,.48)}.v-cast-book-tools button{height:27px;padding:0 9px;border:1px solid rgba(255,232,207,.13);border-radius:6px;background:rgba(255,255,255,.035);color:#c9b9a6;font-size:9px;cursor:pointer}.v-cast-book-tools button:hover:not(:disabled){border-color:rgba(226,149,96,.44);color:#f4d1b5}.v-cast-book-loading{padding:12px 8px;color:#918475;font-size:9.5px;text-align:center}.v-cast-wb-candidate{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 7px;border:1px solid transparent;border-radius:8px}.v-cast-wb-candidate:hover{background:rgba(255,255,255,.022)}.v-cast-wb-candidate.selected{border-color:rgba(226,149,96,.2);background:rgba(218,112,44,.065)}.v-cast-wb-candidate label{display:flex;align-items:center;gap:8px;min-width:0;cursor:pointer}.v-cast-wb-candidate label>span:last-child{display:flex;flex-direction:column;gap:1px;min-width:0}.v-cast-wb-candidate strong{font-size:10.5px;font-weight:500;color:#e9dece}.v-cast-wb-candidate small{font-size:8.5px;color:#908272}.v-cast-wb-candidate .v-cast-glyph{width:27px;height:27px;border-radius:7px;font-size:12px}.v-cast-wb-status{font-size:8.5px;color:#8f8172;white-space:nowrap}.v-cast-wb-candidate.selected .v-cast-wb-status{color:#e3ad81}.v-cast-book-more{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 4px 1px;color:#8f8172;font-size:8.5px}.v-cast-book-more button{padding:4px 8px;border:1px solid rgba(255,232,207,.13);border-radius:5px;background:rgba(255,255,255,.035);color:#d8b391;font-size:9px;cursor:pointer}.v-cast-book-more button:hover:not(:disabled){border-color:rgba(226,149,96,.46)}.v-cast-book-more.is-end{justify-content:center}
.v-cast-manual .form-row{gap:3px}.v-cast-manual .input,.v-cast-manual .select,.v-cast-manual .textarea{font-size:11px}.v-cast-form-grid{display:grid;grid-template-columns:1fr 1fr;gap:8px}
@media(max-width:1180px){.v-cast-head{align-items:flex-start;flex-direction:column}.v-cast-default{grid-template-columns:1fr}.v-cast-grid{grid-template-columns:1fr}.v-cast-stats>div{flex:1;min-width:0}.v-cast-pane{max-height:none}}
@media(max-width:680px){.v-cast-page{padding:14px 10px 22px}.v-cast-stats{display:grid;grid-template-columns:repeat(3,1fr)}.v-cast-tr{grid-template-columns:38px minmax(0,1fr) 96px;gap:6px;padding:9px 8px}.v-cast-tr>span:nth-child(3),.v-cast-thead>span:nth-child(3){display:none}.v-cast-actor-model{grid-column:2/4;width:100%}.v-cast-row-actions{grid-column:2/4;justify-content:flex-start}.v-cast-roster-head{align-items:flex-start;flex-direction:column}.v-cast-search{width:100%}.v-cast-form-grid{grid-template-columns:1fr}}
.v-cast-row-note{padding-right:2px;color:#8f8172;font-size:9px;line-height:1.5;white-space:nowrap}
.v-card-detail-error{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:9px 10px;border:1px solid rgba(202,100,86,.28);border-radius:9px;background:rgba(87,38,33,.26);color:#ebb8ae;font-size:10px;line-height:1.65}
.v-card-detail-error span{min-width:0;overflow-wrap:anywhere}
.v-card-detail-error button{flex:none;padding:4px 9px;border:1px solid rgba(241,193,185,.25);border-radius:5px;background:rgba(0,0,0,.16);color:#f3cbc2;font-size:9px;cursor:pointer}
.v-card-detail-error button:hover{border-color:rgba(241,193,185,.5);background:rgba(0,0,0,.26)}
.v-card-linked{display:flex;flex-direction:column;gap:8px;margin-top:12px;padding-top:11px;border-top:1px solid rgba(255,232,207,.085)}
.v-card-linked-head{display:flex;flex-direction:column;gap:2px}
.v-card-linked-head strong{font-size:11px;font-weight:600;color:#f0e1cf;letter-spacing:.02em}
.v-card-linked-head small{font-size:9px;line-height:1.65;color:#998b7b}
.v-card-linked-books{display:flex;flex-wrap:wrap;gap:5px}
.v-card-linked-book{display:flex;flex-direction:column;align-items:flex-start;gap:2px;max-width:100%;padding:6px 9px;border:1px solid rgba(255,232,207,.105);border-radius:8px;background:rgba(255,255,255,.022);color:#d9cbbb;font-family:inherit;text-align:left;cursor:pointer;transition:border-color .14s,background .14s}
.v-card-linked-book:hover{border-color:rgba(184,212,223,.3);background:rgba(65,103,124,.1)}
.v-card-linked-book.active{border-color:rgba(226,149,96,.5);background:rgba(218,112,44,.11)}
.v-card-linked-book:focus-visible{outline:1px solid rgba(226,149,96,.65);outline-offset:1px}
.v-card-linked-book strong{max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:10.5px;font-weight:600;color:#f0e4d5}
.v-card-linked-book small{font-size:8.5px;color:#9b8d7d;white-space:nowrap}
.v-card-linked-book.active strong{color:#ffe1c4}
.v-card-linked-book.active small{color:#d9ae8a}
.v-card-linked-panel{display:flex;flex-direction:column;gap:4px;padding:7px 8px 8px;border:1px solid rgba(255,232,207,.075);border-radius:9px;background:#17181a}
.v-card-linked-list{display:flex;flex-direction:column;gap:2px}
.v-card-linked-character{display:flex;align-items:flex-start;justify-content:space-between;gap:6px;padding:6px 7px;border:1px solid transparent;border-radius:8px;transition:background .14s,border-color .14s}
.v-card-linked-character:hover{background:rgba(255,255,255,.024)}
.v-card-linked-character.selected{border-color:rgba(226,149,96,.22);background:rgba(218,112,44,.065)}
.v-card-linked-character label{display:flex;align-items:flex-start;gap:8px;flex:1;min-width:0;cursor:pointer}
.v-card-linked-character input{flex:none;width:14px;height:14px;margin:6px 0 0;accent-color:var(--accent);cursor:pointer}
.v-card-linked-character input:disabled{cursor:not-allowed;opacity:.55}
.v-card-linked-character .v-cast-glyph{width:27px;height:27px;border-radius:7px;font-size:12px}
.v-card-linked-who{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1}
.v-card-linked-who strong{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:10.5px;font-weight:600;color:#ebe0d0}
.v-card-linked-character.selected .v-card-linked-who strong{color:#f7e7d5}
.v-card-linked-who small{display:-webkit-box;overflow:hidden;color:#938575;font-size:9px;line-height:1.55;-webkit-box-orient:vertical;-webkit-line-clamp:2}
.v-card-linked-state-tag{flex:none;margin-top:5px;font-style:normal;font-size:8.5px;color:#8f8172;white-space:nowrap}
.v-card-linked-character.selected .v-card-linked-state-tag{color:#e3ad81}
.v-card-linked-status{padding:13px 8px;color:#918475;font-size:9.5px;line-height:1.7;text-align:center}
.v-card-linked-error{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:7px 8px;border:1px solid rgba(202,100,86,.25);border-radius:8px;background:rgba(87,38,33,.24);color:#e7b3a9;font-size:9.5px;line-height:1.65}
.v-card-linked-error span{min-width:0;overflow-wrap:anywhere}
.v-card-linked-error button{flex:none;padding:4px 8px;border:1px solid rgba(241,193,185,.25);border-radius:5px;background:rgba(0,0,0,.14);color:#f1c7bd;font-size:9px;cursor:pointer}
.v-card-linked-error button:hover:not(:disabled){border-color:rgba(241,193,185,.5);background:rgba(0,0,0,.24)}
.v-card-linked-error button:disabled{opacity:.55;cursor:not-allowed}
.v-card-linked-more{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 3px 1px;color:#8f8172;font-size:8.5px}
.v-card-linked-more button{padding:4px 8px;border:1px solid rgba(255,232,207,.13);border-radius:5px;background:rgba(255,255,255,.035);color:#d8b391;font-size:9px;cursor:pointer;transition:border-color .14s,color .14s}
.v-card-linked-more button:hover:not(:disabled){border-color:rgba(226,149,96,.46);color:#f4d1b5}
.v-card-linked-more button:disabled{opacity:.55;cursor:not-allowed}
.v-card-linked-more.is-end{justify-content:center}
.v-card-linked-empty{padding:9px 10px;border:1px dashed rgba(255,232,207,.12);border-radius:8px;background:rgba(10,11,12,.18)}
.v-card-detail .v-card-linked-empty strong{display:block;margin-bottom:3px;font-size:10px;font-weight:600;color:#d9c7b2}
.v-card-detail .v-card-linked-empty p{display:block;margin:0;color:#a39585;font:400 9.5px/1.75 var(--font-ui)}
.v-card-detail .v-card-linked-empty p+p{margin-top:3px;color:#8f8173}
@media(max-width:760px){
  .v-cast-back{display:inline-flex;align-items:center;justify-content:center;min-height:44px;padding:0 12px;font-size:12px}
  .v-cast-tabs button{min-height:44px;padding:10px 6px;font-size:12px}
  .v-cast-card-search .btn{height:auto;min-height:44px;padding:0 12px}
  .v-cast-row-actions .btn{min-height:44px}
  .v-card-result{min-height:44px}
  .v-cast-book-tools input{height:44px;font-size:16px}
  .v-cast-book-tools button,.v-cast-book-more button,.v-card-linked-more button{min-height:44px;padding:0 10px}
  .v-cast-search input,.v-cast-manual .input,.v-cast-manual .select,.v-cast-manual .textarea{font-size:16px}
}
</style>
