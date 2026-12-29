<script setup lang="ts">
import { computed, defineAsyncComponent, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { useCatalogStore } from '../../stores/catalog';
import { useToastStore } from '../../stores/toast';
import {
  ApiError, fetchCardScripts, grantCardScript, isUnsupportedStatus, revokeCardScript, setCardScriptGlobal,
  type CardScriptItem, type CardScriptOverview,
} from '../../services/api';
import HelpTip from '../ui/HelpTip.vue';
import CardGenerationBinding from './CardGenerationBinding.vue';

const CardStageProbe = defineAsyncComponent(() => import('../card-stage/CardStageProbe.vue'));
const bindingRef = ref<{ reload: () => Promise<void> } | null>(null);
const previewTarget = ref<CardScriptItem | null>(null);
function openPreview(item: CardScriptItem) {
  if (!isGranted(item) || !globalEnabled.value || busy[item.characterId] || busy.global) return;
  grantTarget.value = null;
  revokeTarget.value = null;
  globalConfirm.value = false;
  previewTarget.value = { ...item };
}
function closePreview() { previewTarget.value = null; }

const catalog = useCatalogStore();
const toast = useToastStore();
const phase = ref<'loading' | 'ready' | 'error'>('loading');
const overview = ref<CardScriptOverview | null>(null);
const loadError = ref('');
const actionError = ref('');
const refreshing = ref(false);
const busy = reactive<Record<string, boolean>>({});
const errors = reactive<Record<string, string>>({});
const globalConfirm = ref(false);
const grantTarget = ref<CardScriptItem | null>(null);
const revokeTarget = ref<CardScriptItem | null>(null);
const anyBusy = computed(() => busy.global === true || Object.values(busy).some(Boolean));
let loadToken = 0;

const HELP_TEXT = '内嵌 TavernHelper 脚本及正则中的内联脚本默认不会运行。总开关默认关闭，关闭时暂停全部卡片脚本；开启总开关不会信任任何卡片，仍需逐卡核对脚本指纹并授权。授权后脚本在隔离环境中可读取当前聊天与用户设定（persona）、修改变量与消息、改写关联世界书，并可能触发额外模型调用（可能产生费用）。隔离并非不可攻破的沙箱。当前版本仅保存授权，运行引擎尚未启用，不会执行任何脚本。';

const globalEnabled = computed(() => overview.value?.globalEnabled === true);
const rows = computed<CardScriptItem[]>(() => (overview.value?.items || []).filter((item) => item.eligible === true && (item.scriptCount > 0 || item.inlineScriptCount > 0)));
const trustedCount = computed(() => rows.value.filter((item) => isGranted(item)).length);
const loading = computed(() => phase.value === 'loading' && !overview.value);

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
function totalBytes(item: CardScriptItem): number {
  if (!Array.isArray(item.scripts)) return 0;
  return item.scripts.reduce((sum, script) => sum + (Number.isFinite(Number(script.size)) && Number(script.size) > 0 ? Number(script.size) : 0), 0);
}
function formatBytes(bytes: number): string {
  const value = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  if (value < 1024) return `${value} B`;
  const kb = value / 1024;
  if (kb < 1024) return `${kb >= 100 ? Math.round(kb) : Number(kb.toFixed(1))} KB`;
  return `${Number((kb / 1024).toFixed(1))} MB`;
}
function shortFingerprint(fingerprint: string): string {
  const value = String(fingerprint || '');
  if (!value) return '—';
  return value.length > 20 ? `${value.slice(0, 12)}…${value.slice(-6)}` : value;
}
/** A saved grant is valid only for the exact script fingerprint it was recorded against. */
function isGranted(item: CardScriptItem): boolean {
  if (item.status === 'revoked' || item.reason === 'revoked') return false;
  if (item.scope !== 'isolated') return false;
  return typeof item.grantedFingerprint === 'string' && !!item.grantedFingerprint && item.grantedFingerprint === item.fingerprint;
}
function isStale(item: CardScriptItem): boolean {
  if (isGranted(item)) return false;
  if (item.status === 'revoked' || item.reason === 'revoked') return false;
  if (item.status === 'stale' || item.reason === 'fingerprint_mismatch') return true;
  return typeof item.grantedFingerprint === 'string' && !!item.grantedFingerprint && item.grantedFingerprint !== item.fingerprint;
}
function statusLabel(item: CardScriptItem): string {
  if (!globalEnabled.value) return '总开关关闭';
  if (isGranted(item)) return '已授权隔离 · 运行尚未启用';
  if (isStale(item)) return '指纹变化需重新授权';
  return '未授权';
}
function statusTone(item: CardScriptItem): string {
  if (!globalEnabled.value) return 'off';
  if (isGranted(item)) return 'ok';
  if (isStale(item)) return 'warn';
  return 'off';
}
function grantBlockedReason(item: CardScriptItem): string {
  if (!globalEnabled.value) return '请先开启总开关';
  if (!item.fingerprint) return '暂无可核对的脚本指纹';
  if (busy[item.characterId] || busy.global) return '正在提交…';
  return '';
}
function rowError(id: string): string { return errors[id] || ''; }

function applyOverview(data: CardScriptOverview) {
  overview.value = data;
  const enabled = data.globalEnabled === true;
  if (globalConfirm.value && enabled) globalConfirm.value = false;
  if (grantTarget.value) {
    const fresh = data.items.find((item) => item.characterId === grantTarget.value?.characterId);
    if (!fresh || !enabled || isGranted(fresh) || fresh.fingerprint !== grantTarget.value.fingerprint) grantTarget.value = null;
  }
  if (revokeTarget.value) {
    const fresh = data.items.find((item) => item.characterId === revokeTarget.value?.characterId);
    if (!fresh || !isGranted(fresh)) revokeTarget.value = null;
  }
  for (const key of Object.keys(errors)) if (!data.items.some((item) => item.characterId === key)) delete errors[key];
}
function applyItem(item: CardScriptItem) {
  if (!overview.value) return;
  const exists = overview.value.items.some((existing) => existing.characterId === item.characterId);
  const items = exists ? overview.value.items.map((existing) => existing.characterId === item.characterId ? item : existing) : [...overview.value.items, item];
  overview.value = { ...overview.value, items };
}

async function load(): Promise<boolean> {
  const token = ++loadToken;
  refreshing.value = true;
  loadError.value = '';
  if (!overview.value) phase.value = 'loading';
  try {
    const data = await fetchCardScripts();
    if (token !== loadToken) return false;
    applyOverview(data);
    phase.value = 'ready';
    return true;
  } catch (err) {
    if (token !== loadToken) return false;
    const unavailable = err instanceof ApiError && isUnsupportedStatus(err.status);
    loadError.value = unavailable ? '当前后端未提供卡片脚本授权接口' : errorMessage(err);
    if (!overview.value) phase.value = 'error';
    return false;
  } finally {
    if (token === loadToken) refreshing.value = false;
  }
}

function reload() {
  if (refreshing.value) return;
  for (const key of Object.keys(errors)) delete errors[key];
  actionError.value = '';
  void load();
  void bindingRef.value?.reload();
}

function onGlobalToggle(event: Event) {
  const input = event.target as HTMLInputElement;
  const want = input.checked;
  // Backend state is authoritative; never paint an enabled switch before it confirms.
  input.checked = globalEnabled.value;
  if (busy.global || phase.value !== 'ready') return;
  actionError.value = '';
  if (want) {
    if (globalEnabled.value) return;
    grantTarget.value = null;
    revokeTarget.value = null;
    globalConfirm.value = true;
  } else if (globalEnabled.value) {
    void applyGlobal(false);
  }
}

async function applyGlobal(enabled: boolean) {
  if (busy.global) return;
  busy.global = true;
  actionError.value = '';
  try {
    const result = await setCardScriptGlobal(enabled);
    if (overview.value) overview.value = { ...overview.value, globalEnabled: result.globalEnabled, globalUpdatedAt: result.updatedAt ?? overview.value.globalUpdatedAt ?? null };
    if (result.globalEnabled !== enabled) throw new Error('后端未确认总开关状态');
    globalConfirm.value = false;
    if (!enabled) { grantTarget.value = null; }
    toast.notify(enabled ? '已开启卡片脚本总开关；未自动授权任何卡片' : '已关闭卡片脚本总开关；全部卡片脚本已暂停', { kind: enabled ? 'ok' : 'info', ms: 4500 });
    void load();
  } catch (err) {
    actionError.value = (enabled ? '开启失败：' : '关闭失败：') + errorMessage(err);
    globalConfirm.value = false;
    void load();
  } finally {
    busy.global = false;
  }
}

function cancelGlobalConfirm() {
  if (busy.global) return;
  globalConfirm.value = false;
  actionError.value = '';
}

function openGrant(item: CardScriptItem) {
  if (isGranted(item) || grantBlockedReason(item)) return;
  grantTarget.value = { ...item };
  revokeTarget.value = null;
  globalConfirm.value = false;
  delete errors[item.characterId];
}

function cancelGrant() {
  const target = grantTarget.value;
  if (!target || busy[target.characterId]) return;
  grantTarget.value = null;
  delete errors[target.characterId];
}

async function confirmGrant() {
  const target = grantTarget.value;
  if (!target) return;
  const id = target.characterId;
  if (busy[id]) return;
  busy[id] = true;
  delete errors[id];
  try {
    const item = await grantCardScript(id, target.fingerprint);
    grantTarget.value = null;
    applyItem(item);
    toast.notify('已保存授权；脚本运行引擎尚未启用', { kind: 'ok', ms: 4500 });
    void load();
  } catch (err) {
    grantTarget.value = null;
    errors[id] = '授权失败：' + errorMessage(err);
    void load();
  } finally {
    busy[id] = false;
  }
}

function openRevoke(item: CardScriptItem) {
  if (!isGranted(item) || busy[item.characterId] || busy.global) return;
  revokeTarget.value = { ...item };
  grantTarget.value = null;
  globalConfirm.value = false;
  delete errors[item.characterId];
}

function cancelRevoke() {
  const target = revokeTarget.value;
  if (!target || busy[target.characterId]) return;
  revokeTarget.value = null;
  delete errors[target.characterId];
}

async function confirmRevoke() {
  const target = revokeTarget.value;
  if (!target) return;
  const id = target.characterId;
  if (busy[id]) return;
  busy[id] = true;
  delete errors[id];
  try {
    const item = await revokeCardScript(id);
    revokeTarget.value = null;
    applyItem(item);
    toast.notify(`已撤销「${target.name}」的脚本授权`, { kind: 'ok', ms: 4500 });
    void load();
  } catch (err) {
    revokeTarget.value = null;
    errors[id] = '撤销失败：' + errorMessage(err);
    void load();
  } finally {
    busy[id] = false;
  }
}

onMounted(() => { void load(); });
onBeforeUnmount(() => { loadToken += 1; });
watch(
  () => catalog.characters.map((character) => `${character.id}:${character.updatedAt || ''}:${character.name || ''}`).join('|'),
  () => { if (!anyBusy.value) void load(); },
);
</script>

<template>
  <section class="script-trust" data-testid="script-trust-settings" aria-labelledby="script-trust-heading">
    <div class="script-trust-head">
      <div class="script-trust-title-row">
        <strong id="script-trust-heading">卡片脚本 · 高权限</strong>
        <span class="script-trust-badge mono" data-testid="script-runtime-badge">运行引擎尚未启用</span>
        <button class="script-trust-link script-trust-refresh" type="button" :disabled="refreshing || busy.global" data-action="script-trust-refresh" @click="reload">{{ refreshing ? '检查中…' : '重新检查' }}</button>
      </div>
      <small class="script-trust-intro">脚本可读取当前聊天并改写变量/世界书，仅授权可信卡。<HelpTip :text="HELP_TEXT" /></small>
    </div>

    <div v-if="loading" class="script-trust-empty" data-testid="script-trust-loading" role="status">正在检查卡片脚本…</div>
    <div v-else-if="phase === 'error' && !overview" class="script-trust-empty script-trust-error" role="alert" data-testid="script-trust-error">
      读取失败：{{ loadError }}
      <button class="script-trust-link" type="button" data-action="script-trust-retry" @click="reload">重试</button>
    </div>
    <template v-else>
      <div v-if="loadError" class="script-trust-error script-trust-banner" role="alert" data-testid="script-trust-error">
        刷新失败：{{ loadError }}
        <button class="script-trust-link" type="button" data-action="script-trust-retry" @click="reload">重试</button>
      </div>

      <div class="script-trust-global" :class="{ 'is-on': globalEnabled }" data-testid="script-global-settings">
        <label class="script-trust-global-main">
          <span class="script-trust-global-copy">
            <strong>允许卡片脚本</strong>
            <small>{{ globalEnabled ? '总开关已开启 · 仍需逐卡授权' : '总开关 · 默认关闭' }}</small>
          </span>
          <input
            id="card-script-global-switch"
            class="switch-input" type="checkbox" role="switch"
            :checked="globalEnabled"
            :disabled="busy.global"
            aria-label="卡片脚本总开关"
            aria-describedby="card-script-global-state"
            data-action="script-global-toggle"
            @change="onGlobalToggle"
          />
          <span id="card-script-global-state" class="script-trust-switch-state mono" aria-hidden="true">{{ globalEnabled ? '开' : '关' }}</span>
        </label>
      </div>
      <div v-if="actionError" class="script-trust-error script-trust-banner" role="alert" data-testid="script-global-error">{{ actionError }}</div>

      <div v-if="globalConfirm" class="script-trust-confirm" role="alertdialog" aria-label="确认开启卡片脚本总开关" data-testid="script-global-confirm">
        <strong>开启卡片脚本总开关？</strong>
        <p>开启后，只有获得单独授权的卡片脚本才可能在隔离环境中运行；<b>不会自动信任或授权任何卡片</b>。</p>
        <ul class="script-trust-risks">
          <li>脚本可读取当前聊天与用户设定（persona），并修改变量、消息与关联世界书。</li>
          <li>脚本可能触发模型调用并产生费用，也可能改写或外传它被允许读取的内容。</li>
          <li>隔离降低风险，但不是不可攻破的沙箱；仅授权可信来源。</li>
        </ul>
        <p class="script-trust-note">当前仅保存授权，运行引擎尚未启用；开启总开关不会执行任何脚本。关闭总开关可立即暂停全部卡片脚本。</p>
        <div class="script-trust-actions">
          <button class="btn btn-primary btn-sm" type="button" :disabled="busy.global" data-action="script-global-confirm-yes" data-testid="script-global-confirm-yes" @click="applyGlobal(true)">{{ busy.global ? '提交中…' : '确认开启' }}</button>
          <button class="btn btn-secondary btn-sm" type="button" :disabled="busy.global" data-action="script-global-confirm-no" data-testid="script-global-confirm-no" @click="cancelGlobalConfirm">取消</button>
        </div>
      </div>

      <div v-if="!rows.length" class="script-trust-empty" data-testid="script-trust-empty">暂无包含脚本的角色卡。</div>
      <div v-else class="script-trust-list">
        <div
          v-for="card in rows" :key="card.characterId" class="script-trust-row"
          data-testid="script-trust-row" :data-character-id="card.characterId"
          :data-trusted="isGranted(card) ? '1' : '0'" :data-status="card.status || ''" :data-active="card.active ? '1' : '0'"
        >
          <div class="script-trust-row-head">
            <div class="script-trust-row-title">
              <span class="script-trust-name" :title="card.name">{{ card.name }}</span>
              <span class="script-trust-tag" :class="'is-' + statusTone(card)" data-testid="script-trust-state" aria-live="polite">{{ statusLabel(card) }}</span>
            </div>
            <div class="script-trust-meta">
              <span class="mono" data-testid="script-card-meta">{{ card.scriptCount }} 个脚本 · 启用 {{ card.enabledScriptCount }} · {{ formatBytes(totalBytes(card)) }}</span>
              <span v-if="card.inlineScriptCount > 0" class="script-trust-inline mono" data-testid="script-inline-count">内联脚本 {{ card.inlineScriptCount }} 个</span>
            </div>
          </div>
          <div class="script-trust-row-foot">
            <span class="script-trust-fp mono" data-testid="script-fingerprint-wrap">
              <span class="script-trust-fp-label">指纹</span>
              <code class="script-trust-fp-code" data-testid="script-fingerprint" :title="card.fingerprint || '无指纹'">{{ shortFingerprint(card.fingerprint) }}</code>
            </span>
            <button v-if="isGranted(card) && globalEnabled" class="btn btn-secondary btn-sm" type="button" :disabled="!!busy[card.characterId] || busy.global" data-action="script-preview" :data-character-id="card.characterId" title="在隔离的只读舞台中查看快照，不执行卡片脚本" @click="openPreview(card)">只读预览</button>
            <button v-if="isGranted(card)" class="btn btn-secondary btn-sm" type="button" :disabled="!!busy[card.characterId] || busy.global" data-action="script-revoke" :data-character-id="card.characterId" @click="openRevoke(card)">撤销授权</button>
            <button v-else class="btn btn-primary btn-sm" type="button" :disabled="!!grantBlockedReason(card)" :title="grantBlockedReason(card) || undefined" data-action="script-grant" :data-character-id="card.characterId" @click="openGrant(card)">授权运行</button>
          </div>

          <div v-if="grantTarget?.characterId === card.characterId" class="script-trust-confirm" role="alertdialog" aria-label="确认授权卡片脚本" data-testid="script-grant-confirm">
            <strong>授权「{{ card.name }}」的内嵌脚本？</strong>
            <p>保存授权后，在运行引擎支持时，此卡脚本可在隔离环境中：</p>
            <ul class="script-trust-risks" data-testid="script-grant-capabilities">
              <li>读取当前聊天与用户设定（persona）</li>
              <li>修改变量与消息</li>
              <li>改写关联世界书</li>
              <li>可能触发模型调用（可能产生费用）</li>
            </ul>
            <p class="script-trust-note">隔离并非不可攻破的沙箱，仍可能被绕过或改写已授权数据；仅授权可信卡。</p>
            <p class="script-trust-note"><b>当前仅保存授权，脚本运行引擎尚未启用，不会执行任何脚本。</b></p>
            <div class="script-trust-fp-full">
              <span>将绑定到此脚本指纹（授权时原样提交）：</span>
              <code class="mono" data-testid="script-grant-fingerprint">{{ grantTarget.fingerprint }}</code>
            </div>
            <div class="script-trust-actions">
              <button class="btn btn-primary btn-sm" type="button" :disabled="!!busy[card.characterId]" data-action="script-grant-confirm-yes" :data-character-id="card.characterId" @click="confirmGrant">{{ busy[card.characterId] ? '提交中…' : '确认授权' }}</button>
              <button class="btn btn-secondary btn-sm" type="button" :disabled="!!busy[card.characterId]" data-action="script-grant-confirm-no" :data-character-id="card.characterId" @click="cancelGrant">取消</button>
            </div>
          </div>

          <div v-if="revokeTarget?.characterId === card.characterId" class="script-trust-confirm" role="alertdialog" aria-label="确认撤销卡片脚本授权" data-testid="script-revoke-confirm">
            <strong>撤销「{{ card.name }}」的脚本授权？</strong>
            <p>撤销后此卡脚本不再被允许运行；再次运行需要重新核对当前指纹并授权。当前运行引擎尚未启用，已有授权也从未执行脚本。</p>
            <div class="script-trust-actions">
              <button class="btn btn-primary btn-sm" type="button" :disabled="!!busy[card.characterId]" data-action="script-revoke-confirm-yes" :data-character-id="card.characterId" @click="confirmRevoke">{{ busy[card.characterId] ? '提交中…' : '确认撤销' }}</button>
              <button class="btn btn-secondary btn-sm" type="button" :disabled="!!busy[card.characterId]" data-action="script-revoke-confirm-no" :data-character-id="card.characterId" @click="cancelRevoke">取消</button>
            </div>
          </div>

          <div v-if="rowError(card.characterId)" class="script-trust-error" role="alert" data-testid="script-trust-error">{{ rowError(card.characterId) }}</div>
        </div>
      </div>
      <CardGenerationBinding ref="bindingRef" :global-enabled="globalEnabled" :trusted-count="trustedCount" />
    </template>
    <CardStageProbe v-if="previewTarget" :character-id="previewTarget.characterId" :character-name="previewTarget.name" :ttl-seconds="60" @close="closePreview" />
  </section>
</template>

<style scoped>
.script-trust { display: flex; flex-direction: column; gap: 8px; max-width: 460px; margin-top: 16px; padding-top: 12px; border-top: 1px solid var(--line); min-width: 0; }
.script-trust-head { display: flex; flex-direction: column; gap: 3px; }
.script-trust-title-row { display: flex; align-items: center; gap: 6px 8px; flex-wrap: wrap; }
.script-trust-title-row strong { color: var(--text-strong, var(--text)); font-size: 12px; }
.script-trust-badge { flex: none; padding: 1px 6px; border: 1px solid var(--line-2); border-radius: 999px; background: var(--surface-deep, transparent); color: var(--text-2, var(--text-3)); font-size: 9.5px; line-height: 1.5; white-space: nowrap; }
.script-trust-intro { color: var(--text-3); font-size: 10.5px; line-height: 1.55; }
.script-trust-empty { color: var(--text-3); font-size: 11px; line-height: 1.6; padding: 6px 0; }
.script-trust-error { color: var(--danger-text, #e8705f); font-size: 11px; line-height: 1.5; overflow-wrap: anywhere; }
.script-trust-banner { padding: 6px 9px; border: 1px solid #5B2C28; border-radius: 6px; background: rgba(192, 62, 53, .08); }
.script-trust-link { padding: 0; border: 0; background: none; color: var(--accent-hover); font-size: 10.5px; line-height: 1.5; cursor: pointer; text-decoration: underline; }
.script-trust-link:disabled { opacity: .55; cursor: default; }
.script-trust-link:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: 2px; }
.script-trust-refresh { margin-left: auto; flex: none; min-height: 24px; }
.script-trust-global { border: 1px solid var(--line); border-radius: 8px; background: var(--surface-canvas, var(--surface-deep, transparent)); }
.script-trust-global.is-on { border-color: var(--line-3, var(--line-2)); }
.script-trust-global-main { display: flex; align-items: center; gap: 10px; min-height: 48px; padding: 8px 10px; cursor: pointer; }
.script-trust-global-copy { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.script-trust-global-copy strong { color: var(--text); font-size: 12px; font-weight: 600; }
.script-trust-global-copy small { color: var(--text-3); font-size: 10.5px; line-height: 1.5; }
.script-trust-switch-state { flex: none; min-width: 1.3em; color: var(--text-3); font-size: 10px; text-align: center; }
.script-trust-global-main input:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.script-trust-list { display: flex; flex-direction: column; gap: 8px; }
.script-trust-row { display: flex; flex-direction: column; gap: 6px; padding: 8px 10px; border: 1px solid var(--line); border-radius: 8px; background: var(--surface-deep, transparent); min-width: 0; }
.script-trust-row-head { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
.script-trust-row-title { display: flex; align-items: center; gap: 6px 8px; flex-wrap: wrap; min-width: 0; }
.script-trust-name { min-width: 0; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--text); font-size: 12px; font-weight: 600; }
.script-trust-tag { flex: none; max-width: 100%; padding: 1px 6px; border: 1px solid var(--line-2); border-radius: 4px; color: var(--text-3); font-size: 10px; line-height: 1.5; }
.script-trust-tag.is-ok { color: var(--success, #6aa36f); border-color: rgba(106, 163, 111, .45); }
.script-trust-tag.is-warn { color: #d5a24a; border-color: #6b5326; }
.script-trust-tag.is-off { color: var(--text-3); }
.script-trust-meta { display: flex; align-items: center; gap: 4px 8px; flex-wrap: wrap; color: var(--text-3); font-size: 10.5px; line-height: 1.5; }
.script-trust-inline { flex: none; padding: 0 5px; border: 1px solid #6b5326; border-radius: 4px; color: #d5a24a; font-size: 10px; line-height: 1.5; }
.script-trust-row-foot { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; min-width: 0; }
.script-trust-fp { flex: 1 1 110px; min-width: 0; display: inline-flex; align-items: center; gap: 5px; color: var(--text-3); font-size: 10px; }
.script-trust-fp-label { flex: none; }
.script-trust-fp-code { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--text-2, var(--text)); font-size: 10px; }
.script-trust-row-foot .btn { flex: none; }
.script-trust-confirm { display: flex; flex-direction: column; gap: 5px; padding: 9px 10px; border: 1px solid #6b5326; border-radius: 6px; background: rgba(180, 140, 60, .1); color: var(--text); font-size: 11px; line-height: 1.55; overflow-wrap: anywhere; }
.script-trust-confirm strong { display: block; color: var(--text-strong, var(--text)); font-size: 11.5px; }
.script-trust-confirm p { margin: 0; color: var(--text-2); }
.script-trust-confirm b { color: var(--text); font-weight: 600; }
.script-trust-risks { margin: 0; padding-left: 17px; color: var(--text-2); font-size: 11px; line-height: 1.6; }
.script-trust-risks li { margin: 0; }
.script-trust-note { color: var(--text-2); font-size: 10.8px; }
.script-trust-fp-full { display: flex; flex-direction: column; gap: 3px; padding: 6px 8px; border: 1px solid var(--line-2); border-radius: 5px; background: var(--surface-canvas, var(--surface-deep, transparent)); color: var(--text-3); font-size: 10.5px; }
.script-trust-fp-full code { color: var(--text); font-size: 10.5px; line-height: 1.55; overflow-wrap: anywhere; word-break: break-all; user-select: all; }
.script-trust-actions { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 2px; }
.script-trust-actions .btn { min-height: 28px; }
@media (max-width: 839.98px) {
  .script-trust-global-main .switch-input[type="checkbox"] { width: 48px; height: 28px; margin-top: 0; }
  .script-trust-global-main .switch-input[type="checkbox"]::before { left: 4px; top: 4px; width: 18px; height: 18px; }
  .script-trust-global-main .switch-input[type="checkbox"]:checked::before { transform: translateX(20px); }
  .script-trust-refresh { min-height: 48px; padding: 0 4px; }
  .script-trust-actions .btn { min-height: 48px; }
  .script-trust-row-foot .btn { min-height: 48px; }
}
</style>
