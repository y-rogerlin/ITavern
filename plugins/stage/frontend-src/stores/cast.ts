import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import { del, get, patch, post } from '../../../../src/services/api';

export interface CastActor {
  id: string; kind: 'card' | 'worldbook' | 'manual'; sourceId: string; name: string; glyph: string; tone: string;
  sourceLabel: string; summary: string; enabled: boolean; configId: string | null; primaryWorldTree: boolean;
  tags?: string[]; firstMesPreview?: string; bookId?: string; entryId?: string; bookName?: string;
}
export interface CastSources {
  cards: { total: number; active: number; requiresQuery: boolean };
  worldbooks: { id: string; name: string; scopeKey: string; linkedCharId: string | null; characterCount: number; activeCount: number }[];
  worldbookCharacterTotal: number; worldbookActiveTotal: number; manual: { active: number };
}
export interface WorldbookCharacter {
  id: string; kind: 'worldbook'; sourceId: string; bookId: string; bookName: string; name: string; glyph: string; tone: string;
  enabled: boolean; configId: string | null; teaser: string;
}
export interface CardSearchItem { id: string; name: string; glyph: string; tone: string; author: string; sourceLabel: string; stageActor: boolean; }
export interface CardLinkedBook { id: string; name: string; scopeKey: string; linkedCharId?: string | null; characterCount: number; activeCount: number; }
export interface CardDetail extends CardSearchItem { kind: 'card'; tags: string[]; configId: string | null; previewText: string; firstMesText: string; firstMesTruncated: boolean; bookCount: number; linkedBooks: CardLinkedBook[]; }

const EMPTY_SOURCES = (): CastSources => ({ cards: { total: 0, active: 0, requiresQuery: true }, worldbooks: [], worldbookCharacterTotal: 0, worldbookActiveTotal: 0, manual: { active: 0 } });

export const useStageCastStore = defineStore('stageCast', () => {
  const items = ref<CastActor[]>([]);
  const defaultConfigId = ref<string | null>(null);
  const sources = ref<CastSources>(EMPTY_SOURCES());
  const counts = ref<Record<string, number>>({ total: 0, enabled: 0, card: 0, worldbook: 0, manual: 0, independentModels: 0 });
  const loading = ref(false);
  const loaded = ref(false);
  const errorText = ref('');

  const byId = computed<Record<string, CastActor>>(() => Object.fromEntries(items.value.map((a) => [a.id, a])));
  const active = computed(() => items.value.filter((a) => a.enabled));
  const manualActors = computed(() => items.value.filter((a) => a.kind === 'manual'));

  async function load() {
    loading.value = true;
    try {
      const [res, src] = await Promise.all([get<any>('/api/stage/cast'), get<CastSources>('/api/stage/cast/sources')]);
      items.value = res.items || [];
      defaultConfigId.value = res.defaultConfigId || null;
      counts.value = res.counts || counts.value;
      sources.value = { ...EMPTY_SOURCES(), ...(src || {}) };
      errorText.value = '';
      loaded.value = true;
    } catch (err) {
      errorText.value = err instanceof Error ? err.message : String(err);
      throw err;
    } finally {
      loading.value = false;
    }
    return items.value;
  }

  async function setCardActor(characterId: string, enabled: boolean) {
    await post('/api/stage/cast/cards', { characterId, stageActor: enabled });
    await load();
  }
  async function updateActor(id: string, data: Record<string, unknown>) {
    const res = await patch<CastActor>(`/api/stage/cast/${encodeURIComponent(id)}`, data);
    await load();
    return res;
  }
  async function bindMany(actorIds: string[], configId: string | null) {
    const res = await post<any>('/api/stage/cast/bind', { actorIds, configId });
    await load();
    return res;
  }
  async function addManual(data: Record<string, unknown>) {
    const actor = await post<CastActor>('/api/stage/cast/manual', data);
    await load();
    return actor;
  }
  async function removeManual(id: string) {
    await del(`/api/stage/cast/${encodeURIComponent(id)}`);
    await load();
  }
  async function searchCards(query: string, limit = 5) {
    const q = query.trim();
    if (!q) return { items: [] as CardSearchItem[], query: '', limit, hasMore: false, requiresQuery: true };
    return get<{ items: CardSearchItem[]; query: string; limit: number; returned: number; hasMore: boolean; requiresQuery: boolean }>(`/api/stage/cast/cards/search?q=${encodeURIComponent(q)}&limit=${limit}`);
  }
  async function cardDetail(id: string) { return get<CardDetail>(`/api/stage/cast/cards/${encodeURIComponent(id)}`); }
  async function bookCharacters(bookId: string, opts: { query?: string; offset?: number; limit?: number } = {}) {
    const params = new URLSearchParams({ q: opts.query || '', offset: String(opts.offset || 0), limit: String(opts.limit || 12) });
    return get<{ bookId: string; bookName: string; items: WorldbookCharacter[]; total: number; matched: number; offset: number; limit: number; hasMore: boolean }>(`/api/stage/cast/worldbooks/${encodeURIComponent(bookId)}/characters?${params.toString()}`);
  }
  function reset() {
    items.value = []; defaultConfigId.value = null; loaded.value = false; sources.value = EMPTY_SOURCES();
    counts.value = { total: 0, enabled: 0, card: 0, worldbook: 0, manual: 0, independentModels: 0 };
  }

  return { items, defaultConfigId, sources, counts, loading, loaded, errorText, byId, active, manualActors, load, setCardActor, updateActor, bindMany, addManual, removeManual, searchCards, cardDetail, bookCharacters, reset };
});
