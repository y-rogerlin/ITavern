import { defineStore } from 'pinia';
import { computed, reactive, ref } from 'vue';
import type { Bootstrap, Book, Character, MemoryHit, MemorySource, Preset, Prompt, WorldEntry, ImportLog } from '../types';
import { ApiError, get, isUnsupportedStatus, post, patch, del } from '../services/api';

type CatalogDomain = 'characters' | 'books' | 'presets' | 'memory' | 'importLog';
type DomainStatus = 'missing' | 'partial' | 'full';
const DOMAINS: CatalogDomain[] = ['characters', 'books', 'presets', 'memory', 'importLog'];
const DOMAIN_LABELS: Record<CatalogDomain, string> = { characters: '角色详情', books: '世界书', presets: '预设提示词', memory: '记忆资料', importLog: '导入记录' };

const text = (value: unknown, fallback = ''): string => (typeof value === 'string' ? value : value == null ? fallback : String(value));
const record = (value: unknown): Record<string, any> => (value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : {});
const list = (value: unknown): any[] => (Array.isArray(value) ? value : []);
const strings = (value: unknown): string[] => list(value).filter((x) => typeof x === 'string') as string[];
const bool = (value: unknown): boolean => value === true || value === 1;

function normalizeCharacter(raw: any): Character {
  const src = record(raw);
  const name = text(src.name, '未命名角色');
  const description = text(src.description);
  return {
    ...src,
    id: text(src.id),
    name,
    author: text(src.author),
    version: text(src.version),
    description,
    personality: text(src.personality),
    scenario: text(src.scenario),
    firstMes: text(src.firstMes ?? src.first_mes),
    alternateGreetings: strings(src.alternateGreetings ?? src.alternate_greetings),
    mesExample: text(src.mesExample ?? src.mes_example),
    systemPrompt: text(src.systemPrompt ?? src.system_prompt),
    postHistoryInstructions: text(src.postHistoryInstructions ?? src.post_history_instructions),
    creatorNotes: text(src.creatorNotes ?? src.creator_notes),
    tags: strings(src.tags),
    favorite: bool(src.favorite),
    avatar: text(src.avatar),
    previewText: text(src.previewText ?? src.preview ?? src.description),
    glyph: text(src.glyph) || Array.from(name)[0] || '角',
    tone: text(src.tone, 'paper') || 'paper',
    replies: strings(src.replies),
    bookIds: strings(src.bookIds ?? src.book_ids),
    stageActor: bool(src.stageActor ?? src.stage_actor),
    source: record(src.source),
    extensions: record(src.extensions),
    createdAt: text(src.createdAt ?? src.created_at),
    updatedAt: text(src.updatedAt ?? src.updated_at),
  };
}
function normalizePrompt(raw: any): Prompt {
  const src = record(raw);
  const role = text(src.role, 'system');
  return {
    ...src,
    name: text(src.name, '未命名提示词'),
    role,
    enabled: src.enabled !== false,
    position: text(src.position, '相对'),
    depth: src.depth ?? null,
    triggers: strings(src.triggers),
    content: text(src.content),
    special: bool(src.special),
    marker: bool(src.marker),
    identifier: text(src.identifier),
    rawRole: text(src.rawRole, role),
  };
}
function normalizePreset(raw: any): Preset {
  const src = record(raw);
  const prompts = list(src.prompts).map(normalizePrompt);
  const count = Number(src.promptCount);
  return {
    ...src,
    id: text(src.id),
    name: text(src.name, '未命名预设'),
    mode: text(src.mode, 'Chat Completion'),
    kind: src.kind || 'chat',
    isDefault: bool(src.isDefault),
    params: record(src.params),
    ...(src.extraParams && typeof src.extraParams === 'object' ? { extraParams: src.extraParams } : {}),
    ...(src.extraHeaders && typeof src.extraHeaders === 'object' ? { extraHeaders: src.extraHeaders } : {}),
    prompts,
    ...(Number.isFinite(count) && count >= 0 ? { promptCount: count } : Array.isArray(src.prompts) ? {} : { promptCount: prompts.length }),
  };
}
function normalizeEntry(raw: any, index: number): WorldEntry {
  const src = record(raw);
  return {
    ...src,
    id: text(src.id),
    title: text(src.title, '未命名条目'),
    enabled: src.enabled !== false,
    strategy: text(src.strategy, '关键词'),
    keywords: strings(src.keywords),
    content: text(src.content),
    position: text(src.position, '角色定义后'),
    probability: Number.isFinite(Number(src.probability)) ? Number(src.probability) : 100,
    order: Number.isFinite(Number(src.order)) ? Number(src.order) : index,
  };
}
function normalizeBook(raw: any): Book {
  const src = record(raw);
  return {
    ...src,
    id: text(src.id),
    name: text(src.name, '未命名世界书'),
    scopeKey: text(src.scopeKey ?? src.scope_key, 'global'),
    linkedCharId: src.linkedCharId ?? src.linked_char_id ?? null,
    updatedAt: text(src.updatedAt ?? src.updated_at),
    entries: list(src.entries).map(normalizeEntry),
  };
}
function normalizeMemory(raw: any): MemorySource {
  const src = record(raw);
  const chunks = Array.isArray(src.chunks)
    ? src.chunks.map((chunk: any, index: number) => { const c = record(chunk); return { ...c, id: text(c.id), no: Number.isFinite(Number(c.no)) ? Number(c.no) : index, indexed: bool(c.indexed), content: text(c.content) }; })
    : undefined;
  const count = Number(src.chunkCount ?? src.chunk_count ?? chunks?.length ?? 0);
  return {
    ...src,
    id: text(src.id),
    name: text(src.name, '未命名资料'),
    type: text(src.type, '资料'),
    scopeKey: text(src.scopeKey ?? src.scope_key, 'global'),
    characterId: src.characterId ?? null,
    sessionId: src.sessionId ?? null,
    status: text(src.status, '已索引'),
    progress: Number.isFinite(Number(src.progress)) ? Number(src.progress) : 0,
    rawFileId: src.rawFileId ?? src.raw_file_id ?? null,
    chunkCount: Number.isFinite(count) ? count : 0,
    createdAt: text(src.createdAt ?? src.created_at),
    updatedAt: text(src.updatedAt ?? src.updated_at),
    ...(typeof src.content === 'string' ? { content: src.content } : {}),
    ...(chunks ? { chunks } : {}),
  };
}
function normalizeImportLog(raw: any): ImportLog {
  const src = record(raw);
  return { ...src, id: Number(src.id) || 0, filename: text(src.filename), kind: text(src.kind), status: text(src.status), detail: text(src.detail), createdAt: text(src.createdAt ?? src.created_at) };
}

export const useCatalogStore = defineStore('catalog', () => {
  const characters = ref<Character[]>([]);
  const books = ref<Book[]>([]);
  const presets = ref<Preset[]>([]);
  const memorySources = ref<MemorySource[]>([]);
  const importLog = ref<ImportLog[]>([]);
  const selectedCharacterId = ref<string | null>(null);
  const selectedBookId = ref<string | null>(null);
  const selectedPresetId = ref<string | null>(null);
  const memoryDetail = ref<MemorySource | null>(null);
  const memoryResults = ref<MemoryHit[]>([]);
  const memorySearching = ref(false);
  // Full, heavy catalogs are deferred until after the first usable paint.
  const hydrated = ref(false);
  const hydrating = ref(false);
  const partial = ref(false);
  const error = ref('');
  const phase = ref('');
  const progress = ref(0);
  const domainState = reactive<Record<CatalogDomain, DomainStatus>>({ characters: 'missing', books: 'missing', presets: 'missing', memory: 'missing', importLog: 'missing' });
  const domainErrors = ref<Partial<Record<CatalogDomain, string>>>({});
  let fullGeneration = 0;
  let inflight: Promise<void> | null = null;

  const selectedCharacter = computed(() => characters.value.find((c) => c.id === selectedCharacterId.value) || null);
  const selectedBook = computed(() => books.value.find((b) => b.id === selectedBookId.value) || null);
  const selectedPreset = computed(() => presets.value.find((p) => p.id === selectedPresetId.value) || null);
  const defaultPreset = computed(() => presets.value.find((p) => p.isDefault) || presets.value[0] || null);

  function reconcileSelection() {
    if (!selectedCharacterId.value || !characters.value.some((c) => c.id === selectedCharacterId.value)) selectedCharacterId.value = characters.value[0]?.id || null;
    if (!selectedBookId.value || !books.value.some((b) => b.id === selectedBookId.value)) selectedBookId.value = books.value[0]?.id || null;
    if (!selectedPresetId.value || !presets.value.some((p) => p.id === selectedPresetId.value)) selectedPresetId.value = (defaultPreset.value?.id) || presets.value[0]?.id || null;
  }
  function refreshHydratedFlag() {
    hydrated.value = DOMAINS.every((d) => domainState[d] === 'full');
    partial.value = DOMAINS.some((d) => domainState[d] === 'partial');
  }
  function updateError() {
    const failed = DOMAINS.filter((d) => domainErrors.value[d]);
    if (!failed.length) { error.value = ''; return; }
    const detail = failed.map((d) => `${DOMAIN_LABELS[d]}：${domainErrors.value[d]}`).join('；');
    error.value = `部分目录载入失败（${detail}）`;
  }

  /** Full bootstrap hydration (refresh/reset and old servers): every catalog domain becomes authoritative. */
  function hydrate(boot: Bootstrap | Record<string, any>) {
    const src: any = boot && typeof boot === 'object' ? boot : {};
    fullGeneration += 1;
    inflight = null;
    characters.value = list(src.characters).map(normalizeCharacter).filter((c) => c.id);
    books.value = list(src.books).map(normalizeBook).filter((b) => b.id);
    presets.value = list(src.presets).map(normalizePreset).filter((p) => p.id);
    memorySources.value = list(src.memory).map(normalizeMemory).filter((s) => s.id);
    importLog.value = list(src.importLog).map(normalizeImportLog);
    for (const domain of DOMAINS) domainState[domain] = 'full';
    domainErrors.value = {};
    error.value = '';
    hydrating.value = false;
    phase.value = '完整目录已就绪';
    progress.value = 100;
    refreshHydratedFlag();
    reconcileSelection();
  }

  /** Hydrate only the lightweight summaries present in /api/bootstrap/lite (or progress done payload). */
  function hydrateLite(boot: Bootstrap | Record<string, any>) {
    const src: any = boot && typeof boot === 'object' ? boot : {};
    if (src.lite !== true && !Array.isArray(src.deferred) && src.partial !== true) { hydrate(src); return; }
    const deferred = new Set(strings(src.deferred));
    fullGeneration += 1;
    inflight = null;
    hydrating.value = false;
    domainErrors.value = {};
    error.value = '';
    const rawChars = list(src.characters);
    if (domainState.characters !== 'full') {
      characters.value = rawChars.map(normalizeCharacter).filter((c) => c.id);
      domainState.characters = deferred.has('characterDetails') || deferred.has('characters') || src.lite === true ? 'partial' : 'full';
    }
    const rawPresets = list(src.presets);
    if (domainState.presets !== 'full') {
      presets.value = rawPresets.map(normalizePreset).filter((p) => p.id);
      const promptsComplete = rawPresets.every((p: any) => Array.isArray(p?.prompts));
      domainState.presets = deferred.has('presets') || !Array.isArray(src.presets) || !promptsComplete ? 'partial' : 'full';
    }
    if (domainState.books !== 'full') {
      if (Array.isArray(src.books)) { books.value = src.books.map(normalizeBook).filter((b: Book) => b.id); domainState.books = deferred.has('books') ? 'partial' : 'full'; }
    }
    if (domainState.memory !== 'full') {
      if (Array.isArray(src.memory)) { memorySources.value = src.memory.map(normalizeMemory).filter((s: MemorySource) => s.id); domainState.memory = deferred.has('memory') ? 'partial' : 'full'; }
    }
    if (domainState.importLog !== 'full') {
      if (Array.isArray(src.importLog)) { importLog.value = src.importLog.map(normalizeImportLog); domainState.importLog = deferred.has('importLog') ? 'partial' : 'full'; }
    }
    phase.value = '轻量工作台已就绪，完整目录等待后台载入';
    progress.value = 0;
    refreshHydratedFlag();
    reconcileSelection();
  }

  async function fetchDomain(domain: CatalogDomain): Promise<any[]> {
    if (domain === 'characters') return list((await get<{ items: Character[] }>('/api/characters'))?.items);
    if (domain === 'books') return list((await get<{ items: Book[] }>('/api/books'))?.items);
    if (domain === 'presets') return list((await get<{ items: Preset[] }>('/api/presets'))?.items);
    if (domain === 'memory') return list((await get<{ items: MemorySource[] }>('/api/memory'))?.items);
    return list((await get<{ imports: ImportLog[] }>('/api/import/recent'))?.imports);
  }
  function applyDomain(domain: CatalogDomain, raw: any[]) {
    if (domain === 'characters') characters.value = raw.map(normalizeCharacter).filter((c) => c.id);
    else if (domain === 'books') books.value = raw.map(normalizeBook).filter((b) => b.id);
    else if (domain === 'presets') presets.value = raw.map(normalizePreset).filter((p) => p.id);
    else if (domain === 'memory') memorySources.value = raw.map(normalizeMemory).filter((s) => s.id);
    else importLog.value = raw.map(normalizeImportLog);
    domainState[domain] = 'full';
    reconcileSelection();
  }

  async function loadFull() {
    if (hydrated.value) return;
    const token = ++fullGeneration;
    const missing = DOMAINS.filter((domain) => domainState[domain] !== 'full');
    if (!missing.length) { refreshHydratedFlag(); return; }
    hydrating.value = true;
    error.value = '';
    domainErrors.value = {};
    phase.value = `后台载入${DOMAIN_LABELS[missing[0]]}`;
    progress.value = 0;
    let completed = 0;
    const failures: { domain: CatalogDomain; status: number }[] = [];
    await Promise.all(missing.map(async (domain) => {
      try {
        const raw = await fetchDomain(domain);
        if (token !== fullGeneration) return;
        applyDomain(domain, raw);
        completed += 1;
        progress.value = Math.round((completed / missing.length) * 100);
        phase.value = completed < missing.length ? `已载入${DOMAIN_LABELS[domain]}，继续载入其余目录` : '完整目录已就绪';
      } catch (err) {
        if (token !== fullGeneration) return;
        const message = err instanceof Error ? err.message : String(err);
        domainErrors.value = { ...domainErrors.value, [domain]: message };
        failures.push({ domain, status: err instanceof ApiError ? err.status : 0 });
      }
    }));
    if (token !== fullGeneration) return;
    // A server that only exposes the legacy aggregate endpoint still gets full catalogs.
    if (failures.length === missing.length && failures.every((f) => isUnsupportedStatus(f.status))) {
      try {
        const boot = await get<Bootstrap>('/api/bootstrap');
        if (token !== fullGeneration) return;
        hydrate(boot);
        return;
      } catch { /* report the granular failures below */ }
    }
    hydrating.value = false;
    refreshHydratedFlag();
    updateError();
    if (failures.length) phase.value = '部分目录未能载入，对话与已有数据仍可使用';
    else { phase.value = '完整目录已就绪'; progress.value = 100; }
  }

  /** Loads every missing full catalog in the background; a failure is non-fatal and retried on the next call. */
  function ensureFull(): Promise<void> {
    if (hydrated.value) return Promise.resolve();
    if (inflight) return inflight;
    const promise = loadFull().finally(() => { if (inflight === promise) inflight = null; });
    inflight = promise;
    return promise;
  }

  function selectCharacter(id: string | null) { selectedCharacterId.value = id; }
  function selectBook(id: string | null) { selectedBookId.value = id; }
  function selectPreset(id: string | null) { selectedPresetId.value = id; }
  function replaceCharacter(item: Character) { const c = normalizeCharacter(item); const i = characters.value.findIndex((x) => x.id === c.id); if (i >= 0) characters.value[i] = c; else characters.value.unshift(c); }
  async function createCharacter(data: Record<string, unknown>) { const c = normalizeCharacter(await post<Character>('/api/characters', data)); characters.value.unshift(c); selectedCharacterId.value = c.id; return c; }
  async function updateCharacter(id: string, data: Record<string, unknown>) { const c = normalizeCharacter(await patch<Character>(`/api/characters/${encodeURIComponent(id)}`, data)); replaceCharacter(c); return c; }
  async function deleteCharacter(id: string) { const removed = (await del<{ removed: Character }>(`/api/characters/${encodeURIComponent(id)}`)).removed; characters.value = characters.value.filter((c) => c.id !== id); if (selectedCharacterId.value === id) selectedCharacterId.value = characters.value[0]?.id || null; return removed; }
  async function restoreCharacter(removed: Character & Record<string, any>) { const c = normalizeCharacter(await post<Character>('/api/characters/restore', removed)); const i = characters.value.findIndex((x) => x.id === c.id); if (i >= 0) characters.value[i] = c; else characters.value.unshift(c); selectedCharacterId.value = c.id; return c; }

  function replaceBook(book: Book) { const b = normalizeBook(book); const i = books.value.findIndex((x) => x.id === b.id); if (i >= 0) books.value[i] = b; else books.value.unshift(b); }
  async function reloadBook(id: string) { const b = normalizeBook(await get<Book>(`/api/books/${encodeURIComponent(id)}`)); replaceBook(b); return b; }
  async function createBook(data: Record<string, unknown>) { const b = normalizeBook(await post<Book>('/api/books', data)); books.value.unshift(b); selectedBookId.value = b.id; return b; }
  async function reloadCharacters() { characters.value = list((await get<{ items: Character[] }>('/api/characters'))?.items).map(normalizeCharacter).filter((c) => c.id); domainState.characters = 'full'; refreshHydratedFlag(); reconcileSelection(); }
  async function updateBook(id: string, data: Record<string, unknown>) { const b = normalizeBook(await patch<Book>(`/api/books/${encodeURIComponent(id)}`, data)); replaceBook(b); if ('linkedCharId' in data || 'scopeKey' in data) await reloadCharacters().catch(() => {}); return b; }
  async function deleteBook(id: string) { const removed = (await del<{ removed: Book }>(`/api/books/${encodeURIComponent(id)}`)).removed; books.value = books.value.filter((b) => b.id !== id); if (selectedBookId.value === id) selectedBookId.value = books.value[0]?.id || null; await reloadCharacters().catch(() => {}); return removed; }
  async function restoreBook(removed: Book) { const b = normalizeBook(await post<Book>('/api/books', removed)); replaceBook(b); selectedBookId.value = b.id; await reloadCharacters().catch(() => {}); return b; }
  async function createEntry(bookId: string, data: Record<string, unknown>) { const e = await post<WorldEntry>(`/api/books/${encodeURIComponent(bookId)}/entries`, data); await reloadBook(bookId); return e; }
  async function updateEntry(entry: WorldEntry, bookId: string) { await patch<WorldEntry>(`/api/entries/${encodeURIComponent(entry.id)}`, entry); await reloadBook(bookId); return entry; }
  async function deleteEntry(entryId: string, bookId: string) { const removed = await del<{ removed: WorldEntry & { _bookId?: string; _index?: number } }>(`/api/entries/${encodeURIComponent(entryId)}`); await reloadBook(bookId); return removed.removed; }

  async function reloadPresets() { presets.value = list((await get<{ items: Preset[] }>('/api/presets'))?.items).map(normalizePreset).filter((p) => p.id); domainState.presets = 'full'; refreshHydratedFlag(); reconcileSelection(); }
  async function createPreset(data: Record<string, unknown>) { const p = normalizePreset(await post<Preset>('/api/presets', data)); await reloadPresets(); selectedPresetId.value = p.id; return p; }
  async function updatePreset(id: string, data: Record<string, unknown>) { const p = normalizePreset(await patch<Preset>(`/api/presets/${encodeURIComponent(id)}`, data)); await reloadPresets(); selectedPresetId.value = p.id; return p; }
  async function deletePreset(id: string) { const removed = (await del<{ removed: Preset }>(`/api/presets/${encodeURIComponent(id)}`)).removed; await reloadPresets(); return removed; }
  async function restorePreset(removed: Preset) { const p = normalizePreset(await post<Preset>('/api/presets', removed)); await reloadPresets(); selectedPresetId.value = p.id; if (removed.isDefault) await setDefaultPreset(p.id); return p; }
  async function setDefaultPreset(id: string) { const p = normalizePreset(await post<Preset>(`/api/presets/${encodeURIComponent(id)}/default`, {})); await reloadPresets(); selectedPresetId.value = p.id; return p; }
  async function duplicatePreset(id: string) { const p = normalizePreset(await post<Preset>(`/api/presets/${encodeURIComponent(id)}/duplicate`, {})); await reloadPresets(); selectedPresetId.value = p.id; return p; }

  async function reloadMemorySources() { memorySources.value = list((await get<{ items: MemorySource[] }>('/api/memory'))?.items).map(normalizeMemory).filter((s) => s.id); domainState.memory = 'full'; refreshHydratedFlag(); }
  async function createMemorySource(data: Record<string, unknown>) { const s = await post<MemorySource>('/api/memory', data); await reloadMemorySources(); memoryDetail.value = normalizeMemory(await get<MemorySource>(`/api/memory/${encodeURIComponent(s.id)}`)); return memoryDetail.value; }
  async function openMemorySource(id: string) { memoryDetail.value = normalizeMemory(await get<MemorySource>(`/api/memory/${encodeURIComponent(id)}`)); return memoryDetail.value; }
  async function deleteMemorySource(id: string) { const removed = (await del<{ removed: MemorySource }>(`/api/memory/${encodeURIComponent(id)}`)).removed; memorySources.value = memorySources.value.filter((s) => s.id !== id); if (memoryDetail.value?.id === id) memoryDetail.value = null; memoryResults.value = memoryResults.value.filter((r) => r.sourceId !== id); return removed; }
  async function restoreMemorySource(removed: MemorySource) {
    const content = removed.content || (removed.chunks || []).map((c) => c.content).join('\n\n');
    const s = await post<MemorySource>('/api/memory', { id: removed.id, name: removed.name, type: removed.type, scopeKey: removed.scopeKey, characterId: removed.characterId, sessionId: removed.sessionId, content, rawFileId: removed.rawFileId, chunkIds: (removed.chunks || []).map((c) => c.id) });
    await reloadMemorySources(); memoryDetail.value = await openMemorySource(s.id); return s;
  }
  async function searchMemory(query: string, sessionId: string | null, cfg: { threshold: number; topK: number; scope: { chat: boolean; character: boolean; global: boolean } }) {
    memorySearching.value = true;
    try { const res = await post<{ results: MemoryHit[] }>('/api/memory/search', { query, sessionId, ...cfg }); memoryResults.value = res.results || []; }
    finally { memorySearching.value = false; }
  }
  async function reindexMemory() { const res = await post<{ sources: number; chunks: number }>('/api/memory/reindex', {}); await reloadMemorySources(); if (memoryDetail.value) memoryDetail.value = await openMemorySource(memoryDetail.value.id); return res; }
  return { characters, books, presets, memorySources, importLog, selectedCharacterId, selectedBookId, selectedPresetId, memoryDetail, memoryResults, memorySearching, selectedCharacter, selectedBook, selectedPreset, defaultPreset, hydrated, hydrating, partial, error, phase, progress, domainState, domainErrors, hydrate, hydrateLite, ensureFull, selectCharacter, selectBook, selectPreset, createCharacter, updateCharacter, deleteCharacter, restoreCharacter, reloadCharacters, reloadBook, createBook, updateBook, deleteBook, restoreBook, createEntry, updateEntry, deleteEntry, reloadPresets, createPreset, updatePreset, deletePreset, restorePreset, setDefaultPreset, duplicatePreset, reloadMemorySources, createMemorySource, openMemorySource, deleteMemorySource, restoreMemorySource, searchMemory, reindexMemory };
});
