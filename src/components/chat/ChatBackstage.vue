<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { get } from '../../services/api';
import { useSessionStore } from '../../stores/session';
import { useChatStore } from '../../stores/chat';
import { useSettingsStore } from '../../stores/settings';
import { useCatalogStore } from '../../stores/catalog';
import { useChatMediaStore } from '../../stores/chatMedia';
import { useToastStore } from '../../stores/toast';

const props = defineProps<{ open: boolean }>();
const emit = defineEmits<{ (e: 'close'): void }>();
const session = useSessionStore();
const chat = useChatStore();
const settings = useSettingsStore();
const catalog = useCatalogStore();
const mediaStore = useChatMediaStore();
const toast = useToastStore();
const tab = ref<'overview' | 'calls' | 'media' | 'automation'>('overview');
const data = ref<any>(null);
const loading = ref(false);
const error = ref('');
let timer: ReturnType<typeof setInterval> | null = null;
let seq = 0;

const active = computed(() => session.activeSession);
const char = computed(() => catalog.characters.find((c) => c.id === active.value?.charId) || null);
const context = computed(() => chat.contextData);
const config = computed(() => settings.chatConfigs.find((c) => c.id === (active.value?.configId || settings.activeChatConfig?.id)) || settings.activeChatConfig || null);
const provider = computed(() => settings.providers.find((p) => p.id === config.value?.modelId) || null);
const preset = computed(() => catalog.presets.find((p) => p.id === config.value?.presetId) || null);
const contextPct = computed(() => {
  const total = Number(context.value?.total || 0), window = Number(context.value?.window || 0);
  return window > 0 ? Math.min(100, Math.round(total / window * 100)) : 0;
});
const stats = computed<any>(() => data.value?.stats || {});
const calls = computed<any[]>(() => data.value?.calls || []);
const mediaJobs = computed<any[]>(() => data.value?.mediaJobs || []);
const plannerName = computed(() => mediaStore.planners.find((p) => p.id === mediaStore.tools.plannerConfigId)?.name || '未选择有效规划配置');
const autoEnabled = computed(() => mediaStore.automation.autoIllustrate || mediaStore.automation.autoNarrate || mediaStore.automation.voiceAutoSend);
const MEDIA_KINDS: Record<string, string> = { image: '生图', tts: '朗读', stt: '语音转写' };
const MEDIA_STATUS: Record<string, string> = { pending: '等待中', generating: '生成中', ready: '已完成', failed: '失败', cancelled: '已取消' };
async function retryMedia(job: any) { try { await mediaStore.retryJob(job.id); await refresh(); } catch (err) { toast.notify('重试失败：' + (err instanceof Error ? err.message : String(err)), { kind: 'error' }); } }
async function cancelMedia(job: any) { try { await mediaStore.cancelJob(job.id); await refresh(); } catch (err) { toast.notify('取消失败：' + (err instanceof Error ? err.message : String(err)), { kind: 'error' }); } }
const includedMessages = computed(() => Number(data.value?.messages?.included ?? context.value?.includedMessages ?? 0));
const totalMessages = computed(() => Number(data.value?.messages?.total ?? active.value?.messageCount ?? 0));
const ctxBlocks = computed<any[]>(() => Array.isArray(context.value?.blocks) ? context.value.blocks : []);
const memoryHits = computed<any[]>(() => Array.isArray(context.value?.memoryHits) ? context.value.memoryHits : []);
const statusText = computed(() => chat.isStreaming ? '生成中' : settings.connected ? '就绪' : '未连接');
const MODE_LABELS: Record<string, string> = { send: '发送', regenerate: '重新生成', continue: '续写', chat: '对话', planner: '辅助规划' };
const STATUS_LABELS: Record<string, string> = { ok: '成功', error: '失败', cancelled: '已取消', running: '进行中' };

function fmtClock(value?: string | null) {
  if (!value) return '—';
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
}
function fmtMs(value: any) { const n = Number(value); return value != null && Number.isFinite(n) ? (n >= 1000 ? `${(n / 1000).toFixed(1)}s` : `${Math.round(n)}ms`) : '—'; }
function fmtTokens(value: any) { const n = Number(value || 0); return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n); }

async function refresh(silent = false) {
  const sid = active.value?.id;
  if (!sid) { data.value = null; return; }
  const mine = ++seq;
  if (!silent) loading.value = true;
  try {
    const res = await get<any>(`/api/chat/backstage?sessionId=${encodeURIComponent(sid)}&limit=100`);
    if (mine === seq && sid === active.value?.id) { data.value = res; error.value = ''; }
  } catch (err) {
    if (mine === seq) error.value = err instanceof Error ? err.message : String(err);
  } finally {
    if (mine === seq) loading.value = false;
  }
}
function stopPolling() { if (timer) { clearInterval(timer); timer = null; } }
function syncPolling(open: boolean) {
  stopPolling();
  if (open) timer = setInterval(() => { if (active.value?.id) refresh(true); }, 1800);
}
watch(() => [session.activeId, chat.isStreaming, chat.contextData?.total], () => { if (props.open && active.value?.id) refresh(true); });
watch(() => props.open, (open) => { syncPolling(open); if (open) refresh(); }, { immediate: true });
onBeforeUnmount(stopPolling);
defineExpose({ refresh });
</script>

<template>
  <Teleport to="body">
    <div v-if="open" class="v-chat-bs-layer" data-testid="chat-backstage-layer">
      <button class="v-chat-bs-scrim" type="button" aria-label="关闭对话后台" @click="emit('close')"></button>
      <aside class="v-chat-bs" role="dialog" aria-modal="true" aria-label="对话后台" data-testid="chat-backstage">
        <header class="v-chat-bs-head">
          <div>
            <div class="v-chat-bs-eyebrow">CHAT BACKSTAGE · 只读</div>
            <h2>对话后台</h2>
            <p>{{ char?.name || '当前角色' }} · 模型调用、上下文与自动化状态</p>
          </div>
          <div class="v-chat-bs-head-actions">
            <button class="v-chat-bs-icon" type="button" title="刷新" aria-label="刷新后台数据" :disabled="loading" @click="refresh()">↻</button>
            <button class="v-chat-bs-icon" type="button" aria-label="关闭对话后台" data-action="chat-backstage-close" @click="emit('close')">×</button>
          </div>
        </header>
        <nav class="v-chat-bs-tabs" aria-label="对话后台页签">
          <button v-for="item in [{id:'overview',label:'概览'},{id:'calls',label:'模型调用'},{id:'media',label:'媒体任务'},{id:'automation',label:'自动化'}]" :key="item.id" type="button" :data-tab="item.id" :class="{ active: tab === item.id }" @click="tab = item.id as any">{{ item.label }}<small v-if="item.id === 'calls' && stats.calls">{{ stats.calls }}</small></button>
        </nav>
        <div class="v-chat-bs-body">
          <div v-if="error" class="v-chat-bs-alert" role="alert">后台数据载入失败：{{ error }} <button type="button" @click="refresh()">重试</button></div>

          <template v-if="tab === 'overview'">
            <section class="v-chat-bs-summary">
              <div class="v-chat-bs-identity">
                <div><span>当前会话</span><strong>{{ active?.title || '未选择会话' }}</strong></div>
                <span class="v-chat-bs-status" :class="{ live: chat.isStreaming }"><i></i>{{ statusText }}</span>
              </div>
              <div class="v-chat-bs-metrics">
                <div><span>消息</span><strong>{{ totalMessages }}</strong><small>本轮纳入 {{ includedMessages }} 条</small></div>
                <div><span>上下文</span><strong>{{ fmtTokens(context?.total) }}</strong><small>窗口 {{ fmtTokens(context?.window) }}</small></div>
                <div><span>累计调用</span><strong>{{ stats.calls || 0 }}</strong><small>成功 {{ stats.ok || 0 }} · 失败 {{ stats.error || 0 }}</small></div>
                <div><span>累计 Tokens</span><strong>{{ fmtTokens(stats.totalTokens) }}</strong><small>输入 {{ fmtTokens(stats.promptTokens) }} · 输出 {{ fmtTokens(stats.completionTokens) }}</small></div>
              </div>
              <div class="v-chat-bs-budget">
                <div class="v-chat-bs-row"><span>上下文预算占用</span><strong>{{ contextPct }}%</strong></div>
                <div class="v-chat-bs-meter" role="meter" :aria-valuenow="contextPct" aria-valuemin="0" aria-valuemax="100"><i :style="{ width: contextPct + '%' }"></i></div>
                <small>按后端实际下发的上下文估算；窗口来源为当前模型预设。聊天暂无独立费用上限，D 期再加入自动化预算。</small>
              </div>
            </section>
            <section class="v-chat-bs-card">
              <h3>本轮模型</h3>
              <dl class="v-chat-bs-kv">
                <dt>对话配置</dt><dd data-testid="backstage-config-name">{{ config?.name || '未绑定有效配置' }}</dd>
                <dt>模型</dt><dd>{{ provider?.model || '未找到模型' }}</dd>
                <dt>供应商</dt><dd>{{ provider?.name || '—' }}</dd>
                <dt>预设</dt><dd>{{ preset?.name || '—' }}<span v-if="preset?.kind" class="v-chat-bs-tag">{{ preset.kind }}</span></dd>
                <dt>会话独立配置</dt><dd>{{ active?.configId ? '已固定为本会话配置' : '跟随全局当前对话配置' }}</dd>
              </dl>
            </section>
            <section class="v-chat-bs-card">
              <h3>上下文与记忆注入</h3>
              <div class="v-chat-bs-chips"><span>上下文块 {{ ctxBlocks.length }}</span><span>历史消息 {{ includedMessages }}</span><span>记忆命中 {{ memoryHits.length }}</span></div>
              <div v-if="ctxBlocks.length" class="v-chat-bs-blocks">
                <div v-for="(b, i) in ctxBlocks.slice(0, 8)" :key="i"><span>{{ b.kind || b.role || 'block' }}</span><strong>{{ b.label || b.name || '上下文片段' }}</strong><small>{{ b.tokens || b.text?.length || 0 }} tokens</small></div>
              </div>
              <p v-else class="v-chat-bs-empty">尚无上下文快照。打开一个会话或发送一条消息后会显示实际组装结果。</p>
              <p class="v-chat-bs-note">此处只显示结构和计数，不展示系统提示、角色秘密或完整记忆正文。</p>
            </section>
          </template>

          <template v-else-if="tab === 'calls'">
            <div class="v-chat-bs-statrow">
              <span>总计 <strong>{{ stats.calls || 0 }}</strong></span><span class="is-ok">成功 <strong>{{ stats.ok || 0 }}</strong></span><span class="is-bad">失败 <strong>{{ stats.error || 0 }}</strong></span><span>取消 <strong>{{ stats.cancelled || 0 }}</strong></span><span>平均延迟 <strong>{{ fmtMs(stats.avgLatencyMs) }}</strong></span>
            </div>
            <div v-if="loading && !data" class="v-chat-bs-empty">正在读取调用记录…</div>
            <div v-else-if="!calls.length" class="v-chat-bs-empty">这个会话还没有经过配置解析的对话调用。发送消息、重新生成或续写后会在这里留下真实记录。</div>
            <article v-for="call in calls" :key="call.id" class="v-chat-bs-call" :data-call-status="call.status" :data-call-id="call.id">
              <header><span class="v-chat-bs-call-mode">{{ MODE_LABELS[call.mode] || call.mode }}</span><span class="v-chat-bs-call-status" :class="'is-' + call.status">{{ STATUS_LABELS[call.status] || call.status }}</span><time>{{ fmtClock(call.startedAt) }}</time></header>
              <strong class="v-chat-bs-call-model">{{ call.model || '未知模型' }}<small v-if="call.configName"> · {{ call.configName }}</small></strong>
              <div class="v-chat-bs-call-metrics"><span>延迟 <b>{{ fmtMs(call.latencyMs) }}</b></span><span>首 token <b>{{ fmtMs(call.firstTokenMs) }}</b></span><span>tokens <b>{{ fmtTokens(call.totalTokens || (call.promptTokens + call.completionTokens)) }}</b></span><span>输入 <b>{{ fmtTokens(call.promptTokens) }}</b></span><span>输出 <b>{{ fmtTokens(call.completionTokens) }}</b></span><span>字数 <b>{{ call.outputChars }}</b></span></div>
              <p class="v-chat-bs-call-provider">{{ call.providerName || '未知供应商' }}<template v-if="call.presetName"> · 预设 {{ call.presetName }}</template> · {{ call.stream ? '流式' : '非流式' }}<template v-if="call.cachedTokens"> · 缓存命中 {{ fmtTokens(call.cachedTokens) }}</template></p>
              <p v-if="call.error" class="v-chat-bs-call-error" role="note">{{ call.error }}</p>
            </article>
            <p class="v-chat-bs-note">只记录真实发生的上游请求。重新打开历史、切换会话与回放不会产生调用；已取消的流式请求也会保留已观测 tokens。</p>
          </template>

          <template v-else-if="tab === 'media'">
            <div class="v-chat-bs-statrow"><span>媒体任务 <strong>{{ mediaJobs.length }}</strong></span><span>已完成 <strong>{{ mediaJobs.filter(j => j.status === 'ready').length }}</strong></span><span>进行中 <strong>{{ mediaJobs.filter(j => ['pending','generating'].includes(j.status)).length }}</strong></span><span>失败 <strong>{{ mediaJobs.filter(j => j.status === 'failed').length }}</strong></span></div>
            <div v-if="!mediaJobs.length" class="v-chat-bs-empty" data-testid="backstage-media-empty">这个会话还没有媒体任务。到输入栏上方点击「生图」「语音输入」或助手消息的「朗读」，任务会在后台异步执行并显示在这里。</div>
            <template v-else><article v-for="job in mediaJobs" :key="job.id" class="v-chat-bs-call" :data-media-kind="job.kind" :data-media-status="job.status" :data-media-job-id="job.id">
              <header><span class="v-chat-bs-call-mode">{{ MEDIA_KINDS[job.kind] || job.kind }}<template v-if="job.automation"> · 自动</template></span><span class="v-chat-bs-call-status" :class="job.status === 'ready' ? 'is-ok' : job.status === 'failed' ? 'is-error' : job.status === 'cancelled' ? 'is-cancelled' : 'is-running'">{{ MEDIA_STATUS[job.status] || job.status }}</span><time>{{ fmtClock(job.createdAt) }}</time></header>
              <strong class="v-chat-bs-call-model">{{ job.model || '未知模型' }}<small v-if="job.configName"> · {{ job.configName }}</small></strong>
              <div class="v-chat-bs-call-metrics"><span>尝试 <b>{{ job.attempts }}/{{ job.maxAttempts }}</b></span><span v-if="job.messageId">来源消息 <b>{{ job.messageId }}</b></span><span v-if="job.mime">格式 <b>{{ job.mime }}</b></span></div>
              <p v-if="job.kind === 'image' && job.prompt" class="v-chat-bs-call-provider">描述：{{ job.prompt }}</p><p v-else-if="job.kind === 'stt' && job.transcript" class="v-chat-bs-call-provider">转写：{{ job.transcript }}</p><p v-else-if="job.kind === 'tts'" class="v-chat-bs-call-provider">{{ job.status === 'ready' ? '朗读音频已生成' : '文字转语音任务' }}</p>
              <div v-if="job.error && job.status !== 'cancelled'" class="v-chat-bs-call-error">{{ job.error }}</div>
              <div class="v-chat-bs-media-actions"><button v-if="['failed','cancelled'].includes(job.status)" type="button" data-action="media-retry" @click="retryMedia(job)">重试</button><button v-if="['pending','generating'].includes(job.status)" type="button" data-action="media-cancel" @click="cancelMedia(job)">取消</button><span v-if="job.status === 'ready' && job.contentUrl">附件只通过登录接口读取，不进入文本上下文</span></div>
            </article></template>
            <p class="v-chat-bs-note">任务由核心后台 worker 异步执行，失败自动重试至上限；重试/取消只影响该媒体任务，不修改文本消息或重放模型调用。刷新或重启后可恢复待处理任务。</p>
          </template>

          <template v-else>
            <section v-if="mediaStore.tools.enabled || autoEnabled" class="v-chat-bs-card" data-testid="backstage-automation-assisted">
              <h3>{{ autoEnabled ? '媒体自动化' : '辅助规划' }} · 已开启</h3>
              <dl class="v-chat-bs-kv"><template v-if="mediaStore.tools.enabled"><dt>规划模型</dt><dd>{{ plannerName }}</dd><dt>允许动作</dt><dd>仅 image.generate，由宿主校验参数与预算后异步入队</dd></template><dt>自动配图</dt><dd>{{ mediaStore.automation.autoIllustrate ? '开启 · 每个新回复最多一张，冷却与次数预算生效' : '关闭' }}</dd><dt>自动朗读</dt><dd>{{ mediaStore.automation.autoNarrate ? '开启 · 生成语音附件但不自动播放' : '关闭' }}</dd><dt>语音自动发送</dt><dd>{{ mediaStore.automation.voiceAutoSend ? '开启 · 转写后倒计时3秒，可取消或编辑取消' : '关闭' }}</dd><dt>次数上限</dt><dd>每会话自动配图 {{ mediaStore.automation.maxAutoImagesPerSession }} 张、自动朗读 {{ mediaStore.automation.maxAutoSpeechPerSession }} 次；按来源消息去重</dd><dt>失败策略</dt><dd>自动任务失败或超预算不回滚已保存正文；可在输入栏「媒体模型」中随时关闭</dd></dl>
              <div class="v-chat-bs-chips"><span v-if="mediaStore.tools.enabled">辅助规划：开启</span><span>自动配图：{{ mediaStore.automation.autoIllustrate ? '开启' : '关闭' }}</span><span>自动朗读：{{ mediaStore.automation.autoNarrate ? '开启' : '关闭' }}</span><span>语音自动发送：{{ mediaStore.automation.voiceAutoSend ? '开启' : '关闭' }}</span><span>后台读取：只读</span></div>
            </section>
            <section v-else class="v-chat-bs-placeholder" data-testid="backstage-automation-placeholder">
              <span class="v-chat-bs-placeholder-glyph">规</span><h3>自动化策略尚未启用</h3><p>当前只有显式发送一条消息才调用主对话模型。可在输入栏上方「媒体模型」中选择规划文本模型并启用辅助生图规划；自动配图、自动朗读、语音自动发送将在 D 期实现，默认关闭。</p>
              <div class="v-chat-bs-chips"><span>当前：纯手动</span><span>后台读取：只读</span><span>无隐藏模型调用</span></div>
            </section>
          </template>
        </div>
        <footer class="v-chat-bs-foot"><span>只读观测 · 仅媒体任务支持重试或取消，不修改聊天正文</span><button type="button" @click="refresh()">刷新数据</button></footer>
      </aside>
    </div>
  </Teleport>
</template>

<style scoped>
.v-chat-bs-layer{position:fixed;inset:0;z-index:190;display:flex;justify-content:flex-end}
.v-chat-bs-scrim{position:absolute;inset:0;border:0;background:rgba(5,7,10,.46);backdrop-filter:blur(2px);cursor:default}
.v-chat-bs{position:relative;z-index:1;width:min(476px,96vw);height:100%;display:flex;flex-direction:column;background:linear-gradient(160deg,#201d1d 0%,#191b1e 45%,#14171b 100%);border-left:1px solid rgba(255,231,208,.14);box-shadow:-24px 0 65px rgba(0,0,0,.48);color:#d8d0c3}
.v-chat-bs-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;padding:19px 18px 15px;border-bottom:1px solid rgba(255,231,208,.08)}
.v-chat-bs-eyebrow{font-size:9px;letter-spacing:.16em;color:#dfa273;font-weight:600}.v-chat-bs-head h2{margin:5px 0 3px;color:#f4e8d8;font-size:21px;line-height:1.3;font-weight:600}.v-chat-bs-head p{margin:0;color:#9e9081;font-size:10.5px;line-height:1.65}
.v-chat-bs-head-actions{display:flex;gap:5px}.v-chat-bs-icon{width:29px;height:29px;border:1px solid rgba(255,235,215,.13);border-radius:50%;background:rgba(255,255,255,.035);color:#d3c0aa;font:400 17px/1 system-ui;cursor:pointer}.v-chat-bs-icon:hover:not(:disabled){border-color:rgba(232,160,108,.5);background:rgba(218,112,44,.12);color:#ffe2c6}.v-chat-bs-icon:disabled{opacity:.45;cursor:wait}
.v-chat-bs-tabs{display:flex;gap:3px;padding:9px 12px 0;border-bottom:1px solid rgba(255,231,208,.075)}.v-chat-bs-tabs button{flex:1;min-width:0;position:relative;height:34px;border:1px solid transparent;border-radius:8px 8px 0 0;background:transparent;color:#a09485;font:500 11px/1 var(--font-ui);cursor:pointer;white-space:nowrap}.v-chat-bs-tabs button small{margin-left:4px;padding:1px 4px;border-radius:5px;background:rgba(255,255,255,.06);font:500 8.5px/1.4 var(--font-mono);color:#d5b491}.v-chat-bs-tabs button:hover{color:#f1e1ce}.v-chat-bs-tabs button.active{color:#ffd8b5;border-color:rgba(226,143,87,.24);border-bottom-color:transparent;background:linear-gradient(180deg,rgba(218,112,44,.15),rgba(218,112,44,.045))}
.v-chat-bs-body{flex:1;min-height:0;overflow:auto;padding:15px 14px 22px;display:flex;flex-direction:column;gap:11px;scrollbar-width:thin;scrollbar-color:rgba(226,177,132,.25) transparent}
.v-chat-bs-alert{padding:8px 10px;border:1px solid rgba(225,138,128,.32);border-radius:9px;background:rgba(160,73,63,.14);color:#f1b8af;font-size:10.5px;line-height:1.65}.v-chat-bs-alert button{margin-left:6px;border:1px solid rgba(241,184,175,.28);border-radius:5px;background:transparent;color:inherit;padding:2px 7px;font:inherit;cursor:pointer}
.v-chat-bs-summary{display:flex;flex-direction:column;gap:12px;padding:13px;border:1px solid rgba(240,188,139,.17);border-radius:12px;background:linear-gradient(145deg,rgba(79,48,31,.25),rgba(255,255,255,.025) 55%,rgba(255,255,255,.012))}
.v-chat-bs-identity{display:flex;align-items:flex-start;justify-content:space-between;gap:10px}.v-chat-bs-identity>div{display:flex;flex-direction:column;gap:3px;min-width:0}.v-chat-bs-identity span:first-child{font-size:9px;letter-spacing:.08em;color:#a59685}.v-chat-bs-identity strong{font-size:13px;color:#f1e3d0;font-weight:600;overflow-wrap:anywhere}.v-chat-bs-status{flex:none;display:inline-flex;align-items:center;gap:5px;padding:3px 8px;border:1px solid rgba(143,191,166,.23);border-radius:999px;background:rgba(143,191,166,.08);color:#afd0bc;font-size:9.5px;white-space:nowrap}.v-chat-bs-status i{width:5px;height:5px;border-radius:50%;background:currentColor}.v-chat-bs-status.live{border-color:rgba(232,160,108,.4);background:rgba(218,112,44,.12);color:#f3c495}.v-chat-bs-status.live i{animation:vChatBsPulse 1.2s ease-in-out infinite}
.v-chat-bs-metrics{display:grid;grid-template-columns:1fr 1fr;gap:6px}.v-chat-bs-metrics>div{display:flex;flex-direction:column;gap:2px;min-width:0;padding:8px 9px;border:1px solid rgba(255,233,210,.075);border-radius:8px;background:rgba(0,0,0,.14)}.v-chat-bs-metrics span{font-size:9.5px;color:#a49787}.v-chat-bs-metrics strong{font:600 18px/1.2 var(--font-mono);color:#f3dfc7;font-variant-numeric:tabular-nums}.v-chat-bs-metrics small{font-size:8.5px;color:#918474;line-height:1.5}
.v-chat-bs-budget{display:flex;flex-direction:column;gap:5px}.v-chat-bs-row{display:flex;justify-content:space-between;align-items:baseline;font-size:10px;color:#b6a58f}.v-chat-bs-row strong{font:600 11px var(--font-mono);color:#f0c797}.v-chat-bs-meter{height:5px;overflow:hidden;border-radius:99px;background:rgba(255,255,255,.07)}.v-chat-bs-meter i{display:block;height:100%;border-radius:inherit;background:linear-gradient(90deg,#b86c42,#e8aa72);transition:width .25s ease}.v-chat-bs-budget small{font-size:9px;line-height:1.6;color:#928473}
.v-chat-bs-card{padding:12px 13px;border:1px solid rgba(255,233,210,.085);border-radius:11px;background:rgba(255,255,255,.026)}.v-chat-bs-card h3{margin:0 0 10px;font-size:11.5px;color:#eadaca;font-weight:600;letter-spacing:.025em}
.v-chat-bs-kv{display:grid;grid-template-columns:86px minmax(0,1fr);gap:7px 9px;margin:0;font-size:10.5px;line-height:1.6}.v-chat-bs-kv dt{color:#998b7b}.v-chat-bs-kv dd{margin:0;color:#e4d5c1;min-width:0;overflow-wrap:anywhere}.v-chat-bs-tag{margin-left:6px;padding:1px 5px;border:1px solid rgba(226,143,87,.2);border-radius:4px;background:rgba(218,112,44,.08);color:#dca778;font:500 8.5px var(--font-mono)}
.v-chat-bs-chips{display:flex;gap:5px;flex-wrap:wrap}.v-chat-bs-chips span{padding:3px 7px;border:1px solid rgba(255,233,210,.085);border-radius:6px;background:rgba(255,255,255,.025);color:#c5ad91;font-size:9.5px;white-space:nowrap}
.v-chat-bs-blocks{display:flex;flex-direction:column;gap:4px;margin-top:9px}.v-chat-bs-blocks>div{display:flex;align-items:center;gap:7px;min-width:0;padding:5px 7px;border-left:2px solid rgba(226,143,87,.34);background:rgba(0,0,0,.15);font-size:9.5px}.v-chat-bs-blocks span{flex:none;color:#d9a46e;font:500 8.5px var(--font-mono);text-transform:uppercase}.v-chat-bs-blocks strong{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#cbbba7;font-weight:400}.v-chat-bs-blocks small{flex:none;color:#8e8172;font:9px var(--font-mono)}
.v-chat-bs-note{margin:7px 0 0;font-size:9.5px;line-height:1.7;color:#8f8171}.v-chat-bs-empty{padding:17px 12px;border:1px dashed rgba(255,235,215,.13);border-radius:10px;color:#a89a89;font-size:10.5px;line-height:1.8;text-align:center}
.v-chat-bs-statrow{display:flex;flex-wrap:wrap;gap:6px}.v-chat-bs-statrow span{padding:5px 8px;border:1px solid rgba(255,233,210,.085);border-radius:7px;background:rgba(255,255,255,.025);color:#a99b8a;font-size:9.5px;white-space:nowrap}.v-chat-bs-statrow strong{color:#ead9c5;font:600 10.5px var(--font-mono)}.v-chat-bs-statrow .is-ok strong{color:#9fcbae}.v-chat-bs-statrow .is-bad strong{color:#eca99f}
.v-chat-bs-call{display:flex;flex-direction:column;gap:6px;padding:10px 11px;border:1px solid rgba(255,233,210,.075);border-radius:10px;background:linear-gradient(145deg,rgba(255,255,255,.036),rgba(255,255,255,.014))}.v-chat-bs-call[data-call-status="error"]{border-color:rgba(225,138,128,.25);background:linear-gradient(145deg,rgba(150,69,60,.11),rgba(255,255,255,.014))}.v-chat-bs-call[data-call-status="cancelled"]{border-color:rgba(225,184,120,.2)}
.v-chat-bs-call header{display:flex;align-items:center;gap:6px;min-width:0}.v-chat-bs-call-mode{padding:1px 6px;border:1px solid rgba(226,143,87,.22);border-radius:5px;background:rgba(226,143,87,.09);color:#e6b485;font-size:9px}.v-chat-bs-call-status{padding:1px 6px;border-radius:999px;font-size:9px;border:1px solid rgba(255,233,210,.11);color:#b6a692}.v-chat-bs-call-status.is-ok{border-color:rgba(143,191,166,.25);background:rgba(143,191,166,.09);color:#a6ceb8}.v-chat-bs-call-status.is-error{border-color:rgba(225,138,128,.3);background:rgba(170,78,69,.13);color:#f0b4ac}.v-chat-bs-call-status.is-cancelled{border-color:rgba(225,184,120,.25);background:rgba(180,140,80,.09);color:#e4c590}.v-chat-bs-call-status.is-running{border-color:rgba(232,160,108,.35);color:#f4c697}.v-chat-bs-call header time{margin-left:auto;color:#8f8273;font:9px var(--font-mono)}
.v-chat-bs-call-model{font-size:11.5px;color:#f0dfca;font-weight:600;overflow-wrap:anywhere}.v-chat-bs-call-model small{font-size:9.5px;font-weight:400;color:#a49584}.v-chat-bs-call-metrics{display:flex;flex-wrap:wrap;gap:4px 10px;color:#928474;font-size:9.5px}.v-chat-bs-call-metrics b{color:#d9c6ad;font:500 10px var(--font-mono)}.v-chat-bs-call-provider{margin:0;color:#968878;font-size:9px;line-height:1.6;overflow-wrap:anywhere}.v-chat-bs-call-error{margin:0;padding:6px 8px;border-left:2px solid rgba(225,138,128,.5);border-radius:0 6px 6px 0;background:rgba(140,63,55,.12);color:#e7b1a8;font-size:10px;line-height:1.65;overflow-wrap:anywhere}
.v-chat-bs-media-actions{display:flex;align-items:center;gap:6px;font-size:9px;color:#968675}.v-chat-bs-media-actions button{padding:3px 9px;border:1px solid rgba(226,143,87,.28);border-radius:6px;background:rgba(218,112,44,.09);color:#e9ba90;font:500 9.5px var(--font-ui);cursor:pointer}.v-chat-bs-media-actions button:hover{border-color:rgba(232,160,108,.55);background:rgba(218,112,44,.16);color:#ffe1c6}
.v-chat-bs-placeholder{display:flex;flex-direction:column;align-items:center;text-align:center;gap:8px;padding:32px 23px;border:1px dashed rgba(255,235,215,.14);border-radius:13px;background:rgba(255,255,255,.018)}.v-chat-bs-placeholder-glyph{display:grid;place-items:center;width:43px;height:43px;border:1px solid rgba(226,143,87,.3);border-radius:13px;background:rgba(218,112,44,.09);color:#e4ac79;font:500 18px/1 var(--font-serif)}.v-chat-bs-placeholder h3{margin:2px 0 0;color:#eddfcd;font-size:13px;font-weight:600}.v-chat-bs-placeholder p{margin:0;color:#a49686;font-size:10.5px;line-height:1.85;max-width:330px}.v-chat-bs-placeholder .v-chat-bs-chips{justify-content:center;margin-top:3px}
.v-chat-bs-foot{flex:none;display:flex;align-items:center;justify-content:space-between;gap:9px;padding:10px 14px;border-top:1px solid rgba(255,231,208,.075);background:rgba(15,17,20,.4);color:#8f8171;font-size:9px}.v-chat-bs-foot button{padding:4px 9px;border:1px solid rgba(255,233,210,.13);border-radius:6px;background:rgba(255,255,255,.035);color:#d2b796;font-size:9.5px;cursor:pointer}.v-chat-bs-foot button:hover{border-color:rgba(232,160,108,.45);color:#ffe0c1}
@keyframes vChatBsPulse{0%,100%{opacity:.45}50%{opacity:1}}
@media(max-width:560px){.v-chat-bs{width:100vw}.v-chat-bs-body{padding:12px 10px 18px}.v-chat-bs-kv{grid-template-columns:76px minmax(0,1fr)}}
</style>
