<script setup lang="ts">
import { computed, onMounted, reactive, ref, watch } from 'vue';
import { useCatalogStore } from '../../stores/catalog';
import { cardRegexStates, characterRegexCount, ensureCharacterRegex, setCharacterRegexTrust, type CardRegexState } from '../../services/api';
import type { Character } from '../../types';

const catalog = useCatalogStore();
const errors = reactive<Record<string, string>>({});
const busy = reactive<Record<string, boolean>>({});
const discovered = reactive(new Map<string, number>());
const confirmId = ref<string | null>(null);
const probing = ref(false);

function stateOf(id: string): CardRegexState | undefined {
  return cardRegexStates.get(id) as CardRegexState | undefined;
}
function countOf(character: Character): number {
  const hint = characterRegexCount(character);
  const state = stateOf(character.id);
  return Math.max(hint ?? 0, discovered.get(character.id) ?? 0, state?.count ?? 0);
}
const rows = computed(() => catalog.characters
  .map((character) => ({ character, count: countOf(character) }))
  .filter((row) => row.count > 0));
const loading = computed(() => probing.value || rows.value.some((row) => {
  const state = stateOf(row.character.id);
  return !state || state.phase === 'idle' || state.phase === 'loading';
}));

function isEffective(state: CardRegexState | undefined): boolean {
  return !!state && state.phase === 'ready' && state.trusted && state.effective;
}
function statusLabel(state: CardRegexState | undefined): string {
  if (!state || state.phase === 'idle' || state.phase === 'loading') return '正在读取信任状态…';
  if (state.phase === 'unavailable') return '当前后端未提供角色卡正则接口';
  if (state.phase === 'error') return '读取失败';
  if (state.effective) return state.missingRules ? '已信任 · 生效中（规则正文未返回）' : '已信任 · 生效中';
  if (state.trusted) return '未生效（规则版本可能已变化，请重新确认信任）';
  return '未信任 · 不生效';
}
function rowError(id: string): string { return errors[id] || ''; }

async function loadRow(id: string) {
  delete errors[id];
  await ensureCharacterRegex(id);
}
function retry(id: string) { void loadRow(id); }

async function refresh() {
  const characters = catalog.characters;
  const hinted = characters.filter((character) => (characterRegexCount(character) ?? 0) > 0);
  if (hinted.length) { for (const character of hinted) void ensureCharacterRegex(character.id); return; }
  if (!characters.length || probing.value) return;
  probing.value = true;
  try {
    // Catalog may predate regexCount fields; probe lazily so rules-bearing cards still appear.
    await Promise.all(characters.map(async (character) => {
      const state = await ensureCharacterRegex(character.id);
      if (state.phase === 'ready' && state.count > 0) discovered.set(character.id, state.count);
    }));
  } finally { probing.value = false; }
}

function onToggle(character: Character, event: Event) {
  const input = event.target as HTMLInputElement;
  const want = input.checked;
  const state = stateOf(character.id);
  // The switch is controlled by authoritative backend state; revert the optimistic DOM flip until it succeeds.
  input.checked = isEffective(state);
  if (busy[character.id]) return;
  delete errors[character.id];
  if (want) { confirmId.value = character.id; return; }
  if (isEffective(state)) void revoke(character);
}

async function confirmTrust(character: Character) {
  if (busy[character.id]) return;
  busy[character.id] = true; delete errors[character.id];
  try {
    const next = await setCharacterRegexTrust(character.id, true);
    const state = stateOf(character.id) || next;
    if (state.phase === 'unavailable') errors[character.id] = '当前后端未提供角色卡正则接口';
    else if (state.phase === 'error') errors[character.id] = '已提交信任，但读取规则失败：' + (state.error || '未知错误');
    else if (!state.trusted || !state.effective) errors[character.id] = '后端未确认生效：规则可能已变化，请重新核对后重试';
    confirmId.value = null;
  } catch (err) {
    errors[character.id] = '信任失败：' + (err instanceof Error ? err.message : String(err));
  } finally { busy[character.id] = false; }
}

async function revoke(character: Character) {
  if (busy[character.id]) return;
  busy[character.id] = true; delete errors[character.id]; confirmId.value = null;
  try {
    await setCharacterRegexTrust(character.id, false);
  } catch (err) {
    errors[character.id] = '撤销失败：' + (err instanceof Error ? err.message : String(err));
  } finally { busy[character.id] = false; }
}

function cancelConfirm(character: Character) {
  if (busy[character.id]) return;
  confirmId.value = null; delete errors[character.id];
}

onMounted(() => { void refresh(); });
watch(() => catalog.characters.map((character) => character.id + ':' + (characterRegexCount(character) ?? -1)).join('|'), () => { void refresh(); });
</script>

<template>
  <section class="regex-trust" data-testid="regex-trust-settings" aria-label="角色卡兼容">
    <div class="regex-trust-head">
      <strong>角色卡兼容</strong>
      <small>内嵌正则默认不可信。仅对可信来源逐卡开启，开启后规则可改写消息显示或影响相关处理；原文始终保留。</small>
    </div>
    <div v-if="loading" class="regex-trust-empty" data-testid="regex-trust-loading">正在检查角色卡规则…</div>
    <div v-else-if="!rows.length" class="regex-trust-empty" data-testid="regex-trust-empty">暂无包含正则脚本的角色卡。</div>
    <div v-else class="regex-trust-list">
      <div v-for="row in rows" :key="row.character.id" class="regex-trust-row" data-testid="regex-trust-row" :data-character-id="row.character.id" :data-trusted="isEffective(stateOf(row.character.id)) ? '1' : '0'">
        <div class="regex-trust-main">
          <span class="regex-trust-name">{{ row.character.name }}</span>
          <span class="regex-trust-count mono">{{ row.count }} 条规则</span>
          <label class="regex-trust-switch">
            <input
              type="checkbox" role="switch" class="switch-input"
              :checked="isEffective(stateOf(row.character.id))"
              :disabled="!!busy[row.character.id] || loading || stateOf(row.character.id)?.phase === 'unavailable' || stateOf(row.character.id)?.phase === 'error'"
              :aria-label="row.character.name + ' 的正则可信开关'"
              data-action="regex-trust-toggle"
              :data-character-id="row.character.id"
              @change="onToggle(row.character, $event)"
            />
            <span class="regex-trust-switch-state mono">{{ isEffective(stateOf(row.character.id)) ? '可信' : '不可信' }}</span>
          </label>
        </div>
        <div class="regex-trust-status" :class="{ 'is-ok': isEffective(stateOf(row.character.id)), 'is-error': stateOf(row.character.id)?.phase === 'error' || !!rowError(row.character.id) }" data-testid="regex-trust-state">
          {{ statusLabel(stateOf(row.character.id)) }}
          <button v-if="stateOf(row.character.id)?.phase === 'error'" class="regex-trust-link" type="button" @click="retry(row.character.id)">重试</button>
        </div>
        <div v-if="confirmId === row.character.id" class="regex-trust-confirm" role="alertdialog" :aria-label="'确认信任 ' + row.character.name + ' 的正则'" data-testid="regex-trust-confirm">
          <strong>确认信任「{{ row.character.name }}」的 {{ row.count }} 条正则？</strong>
          <p>可信规则可能改变助手消息的显示内容（含 HTML/CSS），并可能参与提示词或行为处理；仅在确认卡片来源可信时开启。未信任或规则变更后不会生效。</p>
          <div class="regex-trust-actions">
            <button class="btn btn-primary btn-sm" type="button" :disabled="!!busy[row.character.id]" data-action="regex-trust-confirm-yes" :data-character-id="row.character.id" @click="confirmTrust(row.character)">{{ busy[row.character.id] ? '提交中…' : '确认信任' }}</button>
            <button class="btn btn-secondary btn-sm" type="button" :disabled="!!busy[row.character.id]" data-action="regex-trust-confirm-no" :data-character-id="row.character.id" @click="cancelConfirm(row.character)">取消</button>
          </div>
        </div>
        <div v-if="rowError(row.character.id)" class="regex-trust-error" role="alert" data-testid="regex-trust-error">{{ rowError(row.character.id) }}</div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.regex-trust { display: flex; flex-direction: column; gap: 8px; max-width: 460px; margin-top: 16px; padding-top: 12px; border-top: 1px solid var(--line); }
.regex-trust-head { display: flex; flex-direction: column; gap: 3px; }
.regex-trust-head strong { color: var(--text-strong); font-size: 12px; }
.regex-trust-head small { color: var(--text-3); font-size: 10.5px; line-height: 1.55; }
.regex-trust-empty { color: var(--text-3); font-size: 11px; padding: 6px 0; }
.regex-trust-list { display: flex; flex-direction: column; gap: 8px; }
.regex-trust-row { display: flex; flex-direction: column; gap: 4px; padding: 8px 10px; border: 1px solid var(--line); border-radius: 8px; background: var(--surface-deep, transparent); }
.regex-trust-main { display: flex; align-items: center; gap: 8px; min-width: 0; }
.regex-trust-name { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--text); font-size: 12px; font-weight: 600; }
.regex-trust-count { flex: none; color: var(--text-3); font-size: 10.5px; }
.regex-trust-switch { flex: none; display: inline-flex; align-items: center; gap: 4px; cursor: pointer; }
.regex-trust-switch input:disabled { cursor: not-allowed; opacity: .55; }
.regex-trust-switch-state { color: var(--text-3); font-size: 10px; min-width: 2.6em; }
.regex-trust-status { color: var(--text-3); font-size: 10.5px; line-height: 1.5; }
.regex-trust-status.is-ok { color: var(--success, #6aa36f); }
.regex-trust-status.is-error { color: var(--danger-text, #e8705f); }
.regex-trust-link { margin-left: 6px; padding: 0; border: 0; background: none; color: var(--accent-hover); font-size: 10.5px; cursor: pointer; text-decoration: underline; }
.regex-trust-confirm { margin-top: 4px; padding: 8px 10px; border: 1px solid #6b5326; border-radius: 6px; background: rgba(180, 140, 60, .1); color: var(--text); font-size: 11px; line-height: 1.55; }
.regex-trust-confirm strong { display: block; color: var(--text-strong); font-size: 11.5px; }
.regex-trust-confirm p { margin: 4px 0 7px; color: var(--text-2); }
.regex-trust-actions { display: flex; gap: 6px; flex-wrap: wrap; }
.regex-trust-error { color: var(--danger-text, #e8705f); font-size: 11px; line-height: 1.5; overflow-wrap: anywhere; }
</style>
