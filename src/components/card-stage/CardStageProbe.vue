<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue';
import { ApiError, fetchCardStageSnapshot, get, issueCardStageLease, revokeCardStageLease } from '../../services/api';
import {
  buildCardStageSrcdoc, CARD_STAGE_NONCE_PATTERN, CARD_STAGE_PROTOCOL_VERSION, generateCardStageNonce,
  type CardStageMetrics, type CardStageNetworkProbe, type CardStageRenderedAck, type CardStageSnapshot,
} from '../../utils/cardStageDocument';

const props = withDefaults(defineProps<{ characterId: string; characterName?: string; ttlSeconds?: number }>(), {
  characterName: '',
  ttlSeconds: 60,
});
const emit = defineEmits<{ (e: 'close'): void }>();

interface StageSessionOption { id: string; title: string; updatedAt: string }
interface LeaseMeta { epoch: number; expiresAt: string; maxActions: number }
type Phase = 'sessions' | 'empty' | 'loading' | 'waiting' | 'rendering' | 'rendered' | 'error' | 'expired';

const phase = ref<Phase>('sessions');
const sessions = ref<StageSessionOption[]>([]);
const sessionsLoaded = ref(false);
const selectedSessionId = ref('');
const errorText = ref('');
const errorCode = ref('');
const srcdoc = ref('');
const frameAlive = ref(false);
const frameEl = ref<HTMLIFrameElement | null>(null);
const closeBtn = ref<HTMLButtonElement | null>(null);
const ack = shallowRef<CardStageRenderedAck | null>(null);
const networkProbe = shallowRef<CardStageNetworkProbe | null>(null);
const leaseMeta = shallowRef<LeaseMeta | null>(null);

let disposed = false;
let attempt = 0;
let leaseToken = '';
let nonce = '';
let pendingSnapshot: CardStageSnapshot | null = null;
let expiryTimer: number | undefined;

const ttlSeconds = computed(() => Math.min(300, Math.max(1, Math.trunc(Number(props.ttlSeconds) || 60))));
const busy = computed(() => ['sessions', 'loading', 'waiting', 'rendering'].includes(phase.value));
const statusLabel = computed(() => {
  switch (phase.value) {
    case 'sessions': return '正在查找该角色绑定的会话…';
    case 'empty': return '暂无可预览的会话';
    case 'loading': return '正在申请短期租约并读取只读快照…';
    case 'waiting': return '快照已取得，等待隔离舞台就绪…';
    case 'rendering': return '正在向隔离渲染器传递只读快照…';
    case 'rendered': return '只读快照已渲染 · 纯文本显示 · 脚本未执行';
    case 'expired': return '短期租约已到期 · 沙箱已关闭';
    default: return '只读舞台未能载入';
  }
});
const networkLabel = computed(() => {
  if (!networkProbe.value) return ack.value ? '检测中…' : '—';
  return networkProbe.value.blocked ? `已阻止 · ${networkProbe.value.directive || 'connect-src'}` : '未确认阻止';
});

function isCurrent(run: number): boolean { return !disposed && run === attempt; }
function clearLeaseTimer() {
  if (expiryTimer !== undefined) { window.clearTimeout(expiryTimer); expiryTimer = undefined; }
}
/** Removes the only frame and forgets its handshake material; the lease token is dropped separately by the caller. */
function releaseFrame() {
  frameAlive.value = false;
  srcdoc.value = '';
  ack.value = null;
  networkProbe.value = null;
  nonce = '';
  pendingSnapshot = null;
}

function errorInfo(err: unknown): { code: string; text: string } {
  let code = err instanceof ApiError ? err.code : '';
  if (err instanceof ApiError && err.body && typeof err.body === 'object') {
    const bodyCode = (err.body as Record<string, unknown>).code;
    if (!code && typeof bodyCode === 'string') code = bodyCode;
  }
  const known: Record<string, string> = {
    revoked: '卡片脚本授权已撤销，无法申请只读租约。',
    not_granted: '卡片尚未授权，无法申请只读租约。',
    global_disabled: '卡片脚本总开关已暂停，无法申请只读租约。',
    fingerprint_mismatch: '卡片脚本指纹已变化，请重新检查并授权。',
    unknown_character: '角色卡不存在，无法申请只读租约。',
    unavailable: '授权状态暂不可用，无法申请只读租约。',
    session_not_associated: '所选会话未绑定到该角色卡，无法读取只读快照。',
    session_not_found: '所选会话不存在或已被删除。',
    lease_expired: '短期租约已到期，请重新申请。',
    lease_revoked: '只读租约已被撤销，请重新申请。',
    invalid_lease: '只读租约无效，请重新申请。',
    invalid_lease_response: '只读舞台租约响应无效。',
    invalid_snapshot_response: '只读舞台快照响应无效。',
  };
  if (code && known[code]) return { code, text: known[code] };
  return { code: code || 'request_failed', text: err instanceof Error && err.message ? err.message : '只读舞台请求失败。' };
}

async function loadBoundSessions(): Promise<StageSessionOption[]> {
  const raw = await get<unknown>('/api/sessions');
  const items = raw && typeof raw === 'object' && Array.isArray((raw as { items?: unknown }).items)
    ? (raw as { items: unknown[] }).items : null;
  if (!items) throw new Error('会话列表响应无效。');
  const out: StageSessionOption[] = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    if (row.charId !== props.characterId || typeof row.id !== 'string' || !row.id) continue;
    out.push({
      id: row.id,
      title: typeof row.title === 'string' && row.title.trim() ? row.title : '未命名会话',
      updatedAt: typeof row.updatedAt === 'string' ? row.updatedAt : '',
    });
  }
  return out;
}

function remainingLeaseMs(expiresAt: string): number {
  const serverExpiry = Date.parse(expiresAt);
  if (Number.isFinite(serverExpiry)) {
    const delta = serverExpiry - Date.now();
    if (delta > 0) return Math.min(delta, ttlSeconds.value * 1000);
  }
  return ttlSeconds.value * 1000;
}

function armLeaseExpiry(run: number, expiresAt: string) {
  clearLeaseTimer();
  // Local clock skew can only shorten the viewing window; the backend stays authoritative for reads.
  const delay = Math.max(1, remainingLeaseMs(expiresAt));
  expiryTimer = window.setTimeout(() => onLeaseExpired(run), delay);
}

function onLeaseExpired(run: number) {
  if (!isCurrent(run) || !['loading', 'waiting', 'rendering', 'rendered'].includes(phase.value)) return;
  attempt += 1;
  clearLeaseTimer();
  leaseToken = '';
  leaseMeta.value = null;
  releaseFrame();
  phase.value = 'expired';
  errorCode.value = 'lease_expired';
  errorText.value = '短期租约已到期，只读舞台已关闭。重新载入会申请新的短期租约。';
}

async function startStage(refreshSessions: boolean) {
  if (disposed) return;
  const run = ++attempt;
  clearLeaseTimer();
  releaseFrame();
  leaseToken = '';
  leaseMeta.value = null;
  errorText.value = '';
  errorCode.value = '';
  try {
    if (refreshSessions || !sessionsLoaded.value) {
      phase.value = 'sessions';
      const items = await loadBoundSessions();
      if (!isCurrent(run)) return;
      sessions.value = items;
      sessionsLoaded.value = true;
      if (!items.length) { phase.value = 'empty'; return; }
      if (!items.some((item) => item.id === selectedSessionId.value)) selectedSessionId.value = items[0].id;
    }
    const sessionId = selectedSessionId.value;
    if (!sessionId) { phase.value = 'empty'; return; }
    phase.value = 'loading';
    const issued = await issueCardStageLease(props.characterId, sessionId, ttlSeconds.value);
    if (!isCurrent(run)) return;
    if (issued.protocolVersion !== CARD_STAGE_PROTOCOL_VERSION || issued.kind !== 'card-stage.lease' || !issued.leaseToken) {
      throw new Error('只读舞台租约协议不匹配。');
    }
    leaseToken = issued.leaseToken;
    leaseMeta.value = { epoch: issued.lease.epoch, expiresAt: issued.lease.expiresAt, maxActions: issued.lease.maxActions };
    armLeaseExpiry(run, issued.lease.expiresAt);
    const snapshot = await fetchCardStageSnapshot(leaseToken);
    if (!isCurrent(run)) return;
    if (snapshot.protocolVersion !== CARD_STAGE_PROTOCOL_VERSION || snapshot.kind !== 'card-stage.snapshot' || snapshot.readOnly !== true) {
      throw new Error('只读舞台快照协议不匹配。');
    }
    pendingSnapshot = snapshot;
    nonce = generateCardStageNonce();
    srcdoc.value = buildCardStageSrcdoc(nonce);
    frameAlive.value = true;
    phase.value = 'waiting';
    await nextTick();
    if (!isCurrent(run)) return;
  } catch (err) {
    if (!isCurrent(run)) return;
    clearLeaseTimer();
    leaseToken = '';
    leaseMeta.value = null;
    releaseFrame();
    const info = errorInfo(err);
    errorCode.value = info.code;
    errorText.value = info.text;
    phase.value = 'error';
  }
}

function reloadStage() {
  if (busy.value) return;
  void startStage(!sessionsLoaded.value || phase.value === 'empty');
}
function onSessionChange() { void startStage(false); }
async function releaseServerLease() {
  const token = leaseToken;
  leaseToken = '';
  if (!token) return;
  try { await revokeCardStageLease(token); } catch { /* short TTL remains the fallback */ }
}
async function requestClose() { await releaseServerLease(); emit('close'); }

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function asCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}
function sanitizeAck(raw: Record<string, unknown>): CardStageRenderedAck | null {
  if (raw.readOnly !== true || !isRecord(raw.metrics)) return null;
  const m = raw.metrics;
  const metrics: CardStageMetrics = {
    rendered: m.rendered === true,
    runtime: typeof m.runtime === 'string' ? m.runtime.slice(0, 64) : '',
    originOpaque: m.originOpaque === true,
    parentDocumentBlocked: m.parentDocumentBlocked === true,
    localStorageBlocked: m.localStorageBlocked === true,
    sessionStorageBlocked: m.sessionStorageBlocked === true,
    cookieVisible: m.cookieVisible === true,
    cardScriptsExecuted: asCount(m.cardScriptsExecuted),
    messageCount: asCount(m.messageCount),
    variableCount: asCount(m.variableCount),
    lorebookBooks: asCount(m.lorebookBooks),
    lorebookEntries: asCount(m.lorebookEntries),
  };
  return { type: 'itavern-stage-rendered', nonce, readOnly: true, metrics };
}

function onWindowMessage(event: MessageEvent) {
  const target = frameEl.value?.contentWindow;
  if (!frameAlive.value || !target || event.source !== target || event.origin !== 'null') return;
  const data: unknown = event.data;
  if (!isRecord(data) || typeof data.nonce !== 'string' || data.nonce !== nonce || !CARD_STAGE_NONCE_PATTERN.test(nonce)) return;
  if (data.type === 'itavern-stage-ready') {
    if (phase.value !== 'waiting' || data.protocolVersion !== CARD_STAGE_PROTOCOL_VERSION || !pendingSnapshot) return;
    phase.value = 'rendering';
    target.postMessage({ type: 'itavern-stage-snapshot', protocolVersion: CARD_STAGE_PROTOCOL_VERSION, nonce, snapshot: pendingSnapshot }, '*');
  } else if (data.type === 'itavern-stage-rendered') {
    if (phase.value !== 'rendering') return;
    const next = sanitizeAck(data);
    if (!next) return;
    ack.value = next;
    phase.value = 'rendered';
  } else if (data.type === 'itavern-stage-probe' && data.probe === 'fetch') {
    if (phase.value !== 'rendered' && phase.value !== 'rendering') return;
    networkProbe.value = {
      probe: 'fetch',
      blocked: data.blocked === true,
      directive: typeof data.directive === 'string' ? data.directive.slice(0, 80) : '',
    };
  }
}

function onWindowKeydown(event: KeyboardEvent) {
  if (event.key !== 'Escape') return;
  event.preventDefault();
  event.stopPropagation();
  event.stopImmediatePropagation();
  requestClose();
}

onMounted(() => {
  window.addEventListener('message', onWindowMessage);
  window.addEventListener('keydown', onWindowKeydown, true);
  void startStage(true);
  void nextTick(() => closeBtn.value?.focus());
});
onBeforeUnmount(() => {
  void releaseServerLease();
  disposed = true;
  attempt += 1;
  window.removeEventListener('message', onWindowMessage);
  window.removeEventListener('keydown', onWindowKeydown, true);
  clearLeaseTimer();
  leaseToken = '';
  leaseMeta.value = null;
  releaseFrame();
});
</script>

<template>
  <Teleport to="body">
    <div class="card-stage-overlay" data-testid="card-stage-probe" :data-stage-phase="phase" :data-error-code="errorCode" role="dialog" aria-modal="true" aria-labelledby="card-stage-probe-title">
      <div class="card-stage-scrim" aria-hidden="true"></div>
      <section class="card-stage-dialog" data-testid="card-stage-dialog">
        <header class="card-stage-head">
          <div class="card-stage-title">
            <p class="card-stage-eyebrow">ITavern · Card Stage · Protocol v1</p>
            <h2 id="card-stage-probe-title">只读舞台原型</h2>
            <p class="card-stage-sub">{{ characterName || characterId }} · 独立不透明源 iframe 内的纯文本快照</p>
          </div>
          <div class="card-stage-head-actions">
            <span class="card-stage-badge" data-testid="card-stage-badge">只读舞台原型 · 脚本未执行</span>
            <button ref="closeBtn" class="card-stage-close" type="button" aria-label="关闭只读舞台" title="关闭只读舞台（Esc）" data-action="card-stage-close" @click="requestClose">×</button>
          </div>
        </header>

        <div class="card-stage-toolbar">
          <label class="card-stage-picker">
            <span>预览会话</span>
            <select v-model="selectedSessionId" :disabled="busy || sessions.length === 0" data-testid="card-stage-session" aria-label="选择要预览的绑定会话" @change="onSessionChange">
              <option v-if="!sessions.length" value="">暂无可选会话</option>
              <option v-for="item in sessions" :key="item.id" :value="item.id">{{ item.title }}</option>
            </select>
          </label>
          <button class="card-stage-btn" type="button" :disabled="busy" data-action="card-stage-reload" @click="reloadStage">{{ busy ? '读取中…' : '重新载入' }}</button>
          <span class="card-stage-hint">短期租约 TTL {{ ttlSeconds }} 秒 · 到期自动关闭</span>
        </div>

        <p class="card-stage-notice">此处仅渲染只读快照。脚本授权只保存授权记录，运行引擎尚未启用；舞台不会加载或执行任何卡片脚本，也不会加载外部资源。</p>

        <div class="card-stage-status-row">
          <span class="card-stage-dot" :class="'is-' + phase" aria-hidden="true"></span>
          <span class="card-stage-status" role="status" aria-live="polite" data-testid="card-stage-status">{{ statusLabel }}</span>
          <code v-if="leaseMeta" class="card-stage-lease" data-testid="card-stage-lease">租约 #{{ leaseMeta.epoch }} · 可写操作上限 {{ leaseMeta.maxActions }} · 到期 {{ leaseMeta.expiresAt }}</code>
        </div>

        <div v-if="errorText" class="card-stage-error" :class="{ 'is-expired': phase === 'expired' }" role="alert" data-testid="card-stage-error">
          {{ errorText }}<span v-if="errorCode" class="card-stage-error-code">（{{ errorCode }}）</span>
        </div>
        <div v-if="phase === 'empty'" class="card-stage-empty" data-testid="card-stage-empty">该角色暂无可用会话。请先在对话工作区创建或打开与这张角色卡绑定的对话，再回来预览。</div>

        <div class="card-stage-frame-wrap" :class="{ 'is-live': frameAlive }">
          <iframe
            v-if="frameAlive"
            ref="frameEl"
            class="card-stage-frame"
            :srcdoc="srcdoc"
            sandbox="allow-scripts"
            title="只读舞台沙箱"
            referrerpolicy="no-referrer"
            data-testid="card-stage-frame"
          ></iframe>
          <div v-else class="card-stage-placeholder" aria-hidden="true">
            <span class="card-stage-placeholder-mark">IT</span>
            <span>{{ phase === 'expired' ? '租约到期，沙箱已卸载' : phase === 'error' || phase === 'empty' ? '未建立沙箱' : '正在准备隔离沙箱…' }}</span>
          </div>
        </div>

        <section v-if="ack" class="card-stage-metrics" data-testid="card-stage-ack"
          :data-rendered="ack.metrics.rendered ? '1' : '0'"
          :data-origin-opaque="ack.metrics.originOpaque ? '1' : '0'"
          :data-parent-blocked="ack.metrics.parentDocumentBlocked ? '1' : '0'"
          :data-local-storage-blocked="ack.metrics.localStorageBlocked ? '1' : '0'"
          :data-session-storage-blocked="ack.metrics.sessionStorageBlocked ? '1' : '0'"
          :data-cookie-visible="ack.metrics.cookieVisible ? '1' : '0'"
          :data-card-scripts-executed="ack.metrics.cardScriptsExecuted"
          :data-messages="ack.metrics.messageCount">
          <h3>隔离自检 <small>由舞台内固定渲染器回报</small></h3>
          <dl class="card-stage-metric-grid">
            <div><dt>父页面 DOM 访问</dt><dd :class="ack.metrics.parentDocumentBlocked ? 'is-ok' : 'is-bad'">{{ ack.metrics.parentDocumentBlocked ? '已阻止' : '未阻止' }}</dd></div>
            <div><dt>localStorage / sessionStorage</dt><dd :class="ack.metrics.localStorageBlocked && ack.metrics.sessionStorageBlocked ? 'is-ok' : 'is-bad'">{{ ack.metrics.localStorageBlocked ? 'localStorage 已阻止' : 'localStorage 可读' }} · {{ ack.metrics.sessionStorageBlocked ? 'sessionStorage 已阻止' : 'sessionStorage 可读' }}</dd></div>
            <div><dt>宿主 Cookie 可见</dt><dd :class="ack.metrics.cookieVisible ? 'is-bad' : 'is-ok'">{{ ack.metrics.cookieVisible ? '是' : '否' }}</dd></div>
            <div><dt>不透明源（无 allow-same-origin）</dt><dd :class="ack.metrics.originOpaque ? 'is-ok' : 'is-bad'">{{ ack.metrics.originOpaque ? '是' : '否' }}</dd></div>
            <div><dt>已渲染消息 / 变量 / 世界书</dt><dd>{{ ack.metrics.messageCount }} 条 · {{ ack.metrics.variableCount }} 项变量 · {{ ack.metrics.lorebookBooks }} 本书 {{ ack.metrics.lorebookEntries }} 条目</dd></div>
            <div><dt>渲染器回报的卡片脚本调用</dt><dd :class="ack.metrics.cardScriptsExecuted === 0 ? 'is-ok' : 'is-bad'">{{ ack.metrics.cardScriptsExecuted }} 次</dd></div>
            <div data-testid="card-stage-network-probe" :data-blocked="networkProbe ? (networkProbe.blocked ? '1' : '0') : ''"><dt>CSP 网络探测（fetch 外部地址）</dt><dd :class="networkProbe ? (networkProbe.blocked ? 'is-ok' : 'is-bad') : ''">{{ networkLabel }}</dd></div>
          </dl>
        </section>

        <p class="card-stage-foot">关闭会立即卸载沙箱 iframe 并丢弃内存中的租约；租约不会写入地址栏、日志或浏览器存储。后端没有单独的租约撤销路由，关闭后的旧租约最多在 TTL 到期后失效；撤销卡片授权会让已有租约立即失效。</p>
      </section>
    </div>
  </Teleport>
</template>

<style scoped>
.card-stage-overlay { position: fixed; inset: 0; z-index: 400; display: flex; align-items: center; justify-content: center; padding: 12px; }
.card-stage-scrim { position: absolute; inset: 0; background: rgba(5, 7, 10, .76); backdrop-filter: blur(3px); }
.card-stage-dialog { position: relative; z-index: 1; display: flex; flex-direction: column; gap: 9px; width: min(1080px, calc(100vw - 24px)); max-height: calc(100dvh - 24px); overflow-y: auto; padding: 16px 18px 13px; border: 1px solid var(--line-2, #3a3f48); border-radius: 14px; background: var(--surface-panel, #1b1e24); color: var(--text, #eae4da); box-shadow: 0 28px 90px rgba(0, 0, 0, .62); font-size: 12px; line-height: 1.55; }
.card-stage-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
.card-stage-title { min-width: 0; }
.card-stage-eyebrow { margin: 0 0 1px; color: var(--accent, #e7a56b); font-size: 10px; letter-spacing: .1em; text-transform: uppercase; }
.card-stage-title h2 { margin: 0; color: var(--text-strong, #f4efe7); font-size: 19px; line-height: 1.35; font-weight: 650; }
.card-stage-sub { margin: 2px 0 0; color: var(--text-3, #9aa1aa); font-size: 11px; overflow-wrap: anywhere; }
.card-stage-head-actions { display: flex; align-items: center; gap: 8px; flex: none; }
.card-stage-badge { display: inline-block; padding: 3px 9px; border: 1px solid rgba(139, 197, 154, .55); border-radius: 999px; background: rgba(139, 197, 154, .08); color: var(--success, #8bc59a); font-size: 10.5px; line-height: 1.55; white-space: nowrap; }
.card-stage-close { flex: none; width: 30px; height: 30px; border: 1px solid var(--line-2, #3a3f48); border-radius: 8px; background: transparent; color: var(--text-2, #cbd0d6); font-size: 19px; line-height: 1; cursor: pointer; }
.card-stage-close:hover { background: rgba(255, 255, 255, .06); color: var(--text-strong, #fff); }
.card-stage-close:focus-visible, .card-stage-btn:focus-visible, .card-stage-picker select:focus-visible { outline: 2px solid var(--accent, #e7a56b); outline-offset: 2px; }
.card-stage-toolbar { display: flex; align-items: center; gap: 8px 10px; flex-wrap: wrap; }
.card-stage-picker { display: inline-flex; align-items: center; gap: 7px; min-width: 0; color: var(--text-2, #cbd0d6); font-size: 11px; }
.card-stage-picker select { min-width: 160px; max-width: min(360px, 55vw); height: 30px; padding: 0 8px; border: 1px solid var(--line-2, #3a3f48); border-radius: 7px; background: var(--surface-deep, #15181d); color: var(--text, #eae4da); font-size: 11.5px; }
.card-stage-btn { height: 30px; padding: 0 12px; border: 1px solid var(--line-2, #3a3f48); border-radius: 7px; background: var(--surface-canvas, #22262d); color: var(--text, #eae4da); font-size: 11.5px; cursor: pointer; }
.card-stage-btn:hover:not(:disabled) { border-color: var(--accent, #e7a56b); }
.card-stage-btn:disabled { opacity: .55; cursor: default; }
.card-stage-hint { margin-left: auto; color: var(--text-3, #9aa1aa); font-size: 10.5px; }
.card-stage-notice { margin: 0; padding: 7px 10px; border: 1px solid rgba(213, 162, 74, .32); border-radius: 7px; background: rgba(180, 140, 60, .08); color: var(--text-2, #d8d2c7); font-size: 11px; line-height: 1.6; }
.card-stage-status-row { display: flex; align-items: center; gap: 6px 9px; flex-wrap: wrap; min-height: 20px; }
.card-stage-dot { flex: none; width: 7px; height: 7px; border-radius: 50%; background: #8a9099; }
.card-stage-dot.is-rendered { background: #8bc59a; box-shadow: 0 0 0 3px rgba(139, 197, 154, .14); }
.card-stage-dot.is-error, .card-stage-dot.is-expired { background: #e7a56b; }
.card-stage-dot.is-loading, .card-stage-dot.is-waiting, .card-stage-dot.is-rendering, .card-stage-dot.is-sessions { background: #d5a24a; animation: card-stage-pulse 1.2s ease-in-out infinite; }
.card-stage-status { color: var(--text-2, #d8d2c7); font-size: 11.5px; }
.card-stage-lease { margin-left: auto; color: var(--text-3, #9aa1aa); font-family: Consolas, "Cascadia Mono", ui-monospace, monospace; font-size: 10px; overflow-wrap: anywhere; }
.card-stage-error { padding: 7px 10px; border: 1px solid #6b3834; border-radius: 7px; background: rgba(192, 62, 53, .1); color: #f0a59a; font-size: 11.5px; overflow-wrap: anywhere; }
.card-stage-error.is-expired { border-color: #6b5326; background: rgba(180, 140, 60, .1); color: #e9c98f; }
.card-stage-error-code { opacity: .8; }
.card-stage-empty { padding: 18px 10px; color: var(--text-3, #9aa1aa); font-size: 12px; text-align: center; }
.card-stage-frame-wrap { position: relative; flex: none; height: clamp(300px, 46vh, 520px); min-height: 260px; overflow: hidden; border: 1px solid var(--line-2, #3a3f48); border-radius: 10px; background: #14161a; }
.card-stage-frame-wrap.is-live { border-color: rgba(139, 197, 154, .38); }
.card-stage-frame { display: block; width: 100%; height: 100%; border: 0; background: #14161a; }
.card-stage-placeholder { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 9px; height: 100%; color: #8f969f; font-size: 11.5px; text-align: center; }
.card-stage-placeholder-mark { display: inline-flex; align-items: center; justify-content: center; width: 44px; height: 44px; border: 1px solid #343a43; border-radius: 12px; color: #e7a56b; font-family: Consolas, ui-monospace, monospace; font-size: 15px; letter-spacing: .04em; }
.card-stage-metrics { padding: 9px 11px 10px; border: 1px solid var(--line, #2f343c); border-radius: 9px; background: var(--surface-deep, rgba(0, 0, 0, .16)); }
.card-stage-metrics h3 { margin: 0 0 7px; color: var(--text-2, #d8d2c7); font-size: 11.5px; font-weight: 600; }
.card-stage-metrics h3 small { margin-left: 6px; color: var(--text-3, #9aa1aa); font-size: 10px; font-weight: 400; }
.card-stage-metric-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(250px, 1fr)); gap: 5px 16px; margin: 0; }
.card-stage-metric-grid > div { display: flex; align-items: baseline; justify-content: space-between; gap: 10px; min-width: 0; padding: 2px 0; border-bottom: 1px dashed rgba(255, 255, 255, .055); }
.card-stage-metric-grid dt { flex: none; color: var(--text-3, #9aa1aa); font-size: 10.5px; }
.card-stage-metric-grid dd { margin: 0; color: var(--text-2, #d8d2c7); font-family: Consolas, "Cascadia Mono", ui-monospace, monospace; font-size: 10.5px; text-align: right; overflow-wrap: anywhere; }
.card-stage-metric-grid dd.is-ok { color: var(--success, #8bc59a); }
.card-stage-metric-grid dd.is-bad { color: #f0a59a; }
.card-stage-foot { margin: 0; color: var(--text-3, #9aa1aa); font-size: 10.5px; line-height: 1.6; overflow-wrap: anywhere; }
@keyframes card-stage-pulse { 0%, 100% { opacity: .45; } 50% { opacity: 1; } }
@media (prefers-reduced-motion: reduce) { .card-stage-dot { animation: none !important; } }
@media (max-width: 620px) {
  .card-stage-dialog { padding: 12px; }
  .card-stage-badge { white-space: normal; }
  .card-stage-hint { margin-left: 0; }
  .card-stage-frame-wrap { height: 44vh; }
}
</style>
