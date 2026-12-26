import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import type { Bootstrap, Book, Character, MemoryHit, MemorySource, Preset, Prompt, WorldEntry, ImportLog } from '../types';
import { get, post, patch, del } from '../services/api';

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
  const selectedCharacter = computed(() => characters.value.find((c) => c.id === selectedCharacterId.value) || null);
  const selectedBook = computed(() => books.value.find((b) => b.id === selectedBookId.value) || null);
  const selectedPreset = computed(() => presets.value.find((p) => p.id === selectedPresetId.value) || null);
  const defaultPreset = computed(() => presets.value.find((p) => p.isDefault) || presets.value[0] || null);

  function hydrate(boot: Bootstrap) {
    characters.value = boot.characters || [];
    books.value = boot.books || [];
    presets.value = boot.presets || [];
    memorySources.value = boot.memory || [];
    importLog.value = boot.importLog || [];
    if (!selectedCharacterId.value || !characters.value.some((c) => c.id === selectedCharacterId.value)) selectedCharacterId.value = characters.value[0]?.id || null;
    if (!selectedBookId.value || !books.value.some((b) => b.id === selectedBookId.value)) selectedBookId.value = books.value[0]?.id || null;
    if (!selectedPresetId.value || !presets.value.some((p) => p.id === selectedPresetId.value)) selectedPresetId.value = (defaultPreset.value?.id) || presets.value[0]?.id || null;
  }
  function selectCharacter(id: string | null) { selectedCharacterId.value = id; }
  function selectBook(id: string | null) { selectedBookId.value = id; }
  function selectPreset(id: string | null) { selectedPresetId.value = id; }
  function replaceCharacter(item: Character) { const i = characters.value.findIndex((c) => c.id === item.id); if (i >= 0) characters.value[i] = item; else characters.value.unshift(item); }
  async function createCharacter(data: Record<string, unknown>) { const c = await post<Character>('/api/characters', data); characters.value.unshift(c); selectedCharacterId.value = c.id; return c; }
  async function updateCharacter(id: string, data: Record<string, unknown>) { const c = await patch<Character>(`/api/characters/${encodeURIComponent(id)}`, data); replaceCharacter(c); return c; }
  async function deleteCharacter(id: string) { const removed = (await del<{ removed: Character }>(`/api/characters/${encodeURIComponent(id)}`)).removed; characters.value = characters.value.filter((c) => c.id !== id); if (selectedCharacterId.value === id) selectedCharacterId.value = characters.value[0]?.id || null; return removed; }
  async function restoreCharacter(removed: Character & Record<string, any>) { const c = await post<Character>('/api/characters/restore', removed); const i = characters.value.findIndex((x) => x.id === c.id); if (i >= 0) characters.value[i] = c; else characters.value.unshift(c); selectedCharacterId.value = c.id; return c; }

  function replaceBook(book: Book) { const i = books.value.findIndex((b) => b.id === book.id); if (i >= 0) books.value[i] = book; else books.value.unshift(book); }
  async function reloadBook(id: string) { const b = await get<Book>(`/api/books/${encodeURIComponent(id)}`); replaceBook(b); return b; }
  async function createBook(data: Record<string, unknown>) { const b = await post<Book>('/api/books', data); books.value.unshift(b); selectedBookId.value = b.id; return b; }
  async function reloadCharacters() { characters.value = (await get<{ items: Character[] }>('/api/characters')).items; if (!selectedCharacterId.value || !characters.value.some((c) => c.id === selectedCharacterId.value)) selectedCharacterId.value = characters.value[0]?.id || null; }
  async function updateBook(id: string, data: Record<string, unknown>) { const b = await patch<Book>(`/api/books/${encodeURIComponent(id)}`, data); replaceBook(b); if ('linkedCharId' in data || 'scopeKey' in data) await reloadCharacters().catch(() => {}); return b; }
  async function deleteBook(id: string) { const removed = (await del<{ removed: Book }>(`/api/books/${encodeURIComponent(id)}`)).removed; books.value = books.value.filter((b) => b.id !== id); if (selectedBookId.value === id) selectedBookId.value = books.value[0]?.id || null; await reloadCharacters().catch(() => {}); return removed; }
  async function restoreBook(removed: Book) { const b = await post<Book>('/api/books', removed); replaceBook(b); selectedBookId.value = b.id; await reloadCharacters().catch(() => {}); return b; }
  async function createEntry(bookId: string, data: Record<string, unknown>) { const e = await post<WorldEntry>(`/api/books/${encodeURIComponent(bookId)}/entries`, data); await reloadBook(bookId); return e; }
  async function updateEntry(entry: WorldEntry, bookId: string) { await patch<WorldEntry>(`/api/entries/${encodeURIComponent(entry.id)}`, entry); await reloadBook(bookId); return entry; }
  async function deleteEntry(entryId: string, bookId: string) { const removed = await del<{ removed: WorldEntry & { _bookId?: string; _index?: number } }>(`/api/entries/${encodeURIComponent(entryId)}`); await reloadBook(bookId); return removed.removed; }

  async function reloadPresets() { presets.value = (await get<{ items: Preset[] }>('/api/presets')).items; if (!selectedPresetId.value || !presets.value.some((p) => p.id === selectedPresetId.value)) selectedPresetId.value = defaultPreset.value?.id || presets.value[0]?.id || null; }
  async function createPreset(data: Record<string, unknown>) { const p = await post<Preset>('/api/presets', data); await reloadPresets(); selectedPresetId.value = p.id; return p; }
  async function updatePreset(id: string, data: Record<string, unknown>) { const p = await patch<Preset>(`/api/presets/${encodeURIComponent(id)}`, data); await reloadPresets(); selectedPresetId.value = p.id; return p; }
  async function deletePreset(id: string) { const removed = (await del<{ removed: Preset }>(`/api/presets/${encodeURIComponent(id)}`)).removed; await reloadPresets(); return removed; }
  async function restorePreset(removed: Preset) { const p = await post<Preset>('/api/presets', removed); await reloadPresets(); selectedPresetId.value = p.id; if (removed.isDefault) await setDefaultPreset(p.id); return p; }
  async function setDefaultPreset(id: string) { const p = await post<Preset>(`/api/presets/${encodeURIComponent(id)}/default`, {}); await reloadPresets(); selectedPresetId.value = p.id; return p; }
  async function duplicatePreset(id: string) { const p = await post<Preset>(`/api/presets/${encodeURIComponent(id)}/duplicate`, {}); await reloadPresets(); selectedPresetId.value = p.id; return p; }

  async function reloadMemorySources() { memorySources.value = (await get<{ items: MemorySource[] }>('/api/memory')).items; }
  async function createMemorySource(data: Record<string, unknown>) { const s = await post<MemorySource>('/api/memory', data); await reloadMemorySources(); memoryDetail.value = await get<MemorySource>(`/api/memory/${encodeURIComponent(s.id)}`); return memoryDetail.value; }
  async function openMemorySource(id: string) { memoryDetail.value = await get<MemorySource>(`/api/memory/${encodeURIComponent(id)}`); return memoryDetail.value; }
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
  return { characters, books, presets, memorySources, importLog, selectedCharacterId, selectedBookId, selectedPresetId, memoryDetail, memoryResults, memorySearching, selectedCharacter, selectedBook, selectedPreset, defaultPreset, hydrate, selectCharacter, selectBook, selectPreset, createCharacter, updateCharacter, deleteCharacter, restoreCharacter, reloadCharacters, reloadBook, createBook, updateBook, deleteBook, restoreBook, createEntry, updateEntry, deleteEntry, reloadPresets, createPreset, updatePreset, deletePreset, restorePreset, setDefaultPreset, duplicatePreset, reloadMemorySources, createMemorySource, openMemorySource, deleteMemorySource, restoreMemorySource, searchMemory, reindexMemory };
});
