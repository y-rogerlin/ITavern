<script setup lang="ts">
import { computed } from 'vue';
import { useSettingsStore, STAGE_ROLES } from '../../../../../src/stores/settings';
import { useToastStore } from '../../../../../src/stores/toast';
import { STAGE_CHARACTER_FIELD_OPTIONS, STAGE_LORE_SOURCES } from '../../../../../src/constants/stage';
import type { StageRole } from '../../../../../src/types';

const emit = defineEmits<{ openModel: [] }>();
const settings = useSettingsStore();
const toast = useToastStore();
const stage = computed(() => settings.stage);
function goModel() { emit('openModel'); }
const missing = computed(() => {
  if (!stage.value.enabled) return [];
  const out: string[] = [];
  for (const role of ['character', 'narrator'] as const) {
    const route = stage.value.roleRoutes[role];
    const cfg = settings.configs.find((x) => x.id === route.configId);
    if (!cfg || !cfg.valid || cfg.kind !== 'chat') out.push(role);
  }
  return out;
});
const noChatConfigs = computed(() => !settings.chatConfigs.some((c) => c.valid));
const roleLabel = (id: string) => STAGE_ROLES.find((r) => r.id === id)?.label || id;
function configName(id: string | null) { const c = settings.configs.find((x) => x.id === id); return c ? `${c.name}${c.valid ? '' : '（失效）'}` : '未选择配置'; }
function routeSummary(role: StageRole) {
  const c = settings.configs.find((x) => x.id === settings.stage.roleRoutes[role].configId);
  return c ? `${c.name} · ${c.resolved?.model || c.modelModel || ''}` : '未选择对话配置';
}

async function toggleStage(e: Event) {
  const checked = (e.target as HTMLInputElement).checked;
  settings.setStageEnabled(checked);
  try { await settings.saveStageNow(); toast.notify(checked ? '剧情推进已开启；顶栏「剧情」工作区由插件中心的启用/停用控制' : '剧情推进已关闭；运行中的剧情已暂停，数据保留'); }
  catch (err) { toast.notify('保存演出设置失败：' + (err instanceof Error ? err.message : String(err)), { kind: 'error' }); }
}
function touch() { settings.scheduleStageSave(); }
async function saveNow() {
  try { await settings.saveStageNow(); toast.notify('剧情推进设置已保存'); }
  catch (err) { toast.notify('保存失败：' + (err instanceof Error ? err.message : String(err)), { kind: 'error' }); }
}
</script>

<template>
  <div class="settings-section v-stage-settings">
    <div class="settings-section-title">多模型剧情推进</div>
    <div class="v-stage-switch-row">
      <label class="v-stage-switch-label" for="stage-enabled-toggle">
        <input id="stage-enabled-toggle" type="checkbox" :checked="stage.enabled" @change="toggleStage" />
        <span><strong>开启多模型剧情推进能力</strong><small>顶栏是否出现「剧情」工作区由「插件中心」的启用/停用决定。此开关关闭时会暂停运行中的剧情并阻止新推进，但不会停用或卸载插件，也不删除任何剧情数据。</small></span>
      </label>
      <span class="tag">{{ stage.enabled ? '已开启' : '已关闭' }}</span>
    </div>
    <div v-if="stage.enabled && !settings.chatConfigs.length" class="inline-alert">
      <strong>尚未保存对话配置</strong><p>演出角色路由只选择「配置」（模型＋预设）。请先在「配置 → 配置」页保存一个有效的对话配置。</p>
      <button class="btn btn-secondary btn-sm" type="button" @click="goModel">去配置工作区</button>
    </div>
    <div v-else-if="stage.enabled && noChatConfigs" class="inline-alert">
      <strong>对话配置当前不可用</strong><p>已保存的对话配置引用的模型或预设失效；请到「配置」页修复或新建配置。</p>
    </div>
    <div v-else-if="stage.enabled && missing.length" class="inline-alert">
      <strong>还有演出角色未绑定配置</strong><p>{{ missing.map(roleLabel).join('、') }} 尚未选择有效的对话配置。未绑定时会话可以创建，但第一拍会报路由错误并暂停。</p>
    </div>

    <div class="settings-section-title spaced">演出角色配置路由 <span class="side-note">可折叠 · 只选择已保存的配置 · 开场时快照有效参数</span></div>
    <div class="v-stage-role-grid">
      <details v-for="role in STAGE_ROLES" :key="role.id" class="v-stage-role-card" :data-role="role.id">
        <summary class="v-stage-role-summary" :data-summary="role.id">
          <span class="v-stage-role-title"><strong>{{ role.label }}</strong><span class="mono dim">{{ role.id }}</span></span>
          <span class="v-stage-role-current">{{ routeSummary(role.id) }}</span>
          <span class="v-stage-role-chevron" aria-hidden="true">展开配置</span>
        </summary>
        <div class="v-stage-role-body">
          <p class="foot-note">{{ role.hint }}</p>
          <label class="form-row"><span>对话配置（模型＋预设）<small>只列出有效的对话类型配置</small></span>
            <select class="select" :data-setting="'route-config-' + role.id" :value="settings.stage.roleRoutes[role.id].configId || ''" @change="settings.stage.roleRoutes[role.id].configId = (($event.target as HTMLSelectElement).value || null); touch()">
              <option value="">未选择配置</option>
              <option v-for="c in settings.configs.filter((x) => x.kind === 'chat')" :key="c.id" :value="c.id" :disabled="!c.valid">{{ c.name }} · {{ c.modelName }} + {{ c.presetName }}{{ c.valid ? '' : '（失效）' }}</option>
            </select>
          </label>
          <p class="foot-note v-stage-route-note">路由不再分别选择模型与预设，也没有任何参数覆写输入。模型高级设置与预设覆盖在请求时合并（预设同名键优先）；新建演出会把合并后的有效参数快照到会话，之后改配置只影响新演出。</p>
        </div>
      </details>
    </div>

    <div class="settings-section-title spaced">角色卡抓取与世界书 <span class="side-note">快照写入每场演出 · 可在新建演出时逐场覆盖</span></div>
    <div class="v-stage-perf-grid">
      <fieldset class="v-stage-fieldset">
        <legend>角色卡字段抓取</legend>
        <label v-for="f in STAGE_CHARACTER_FIELD_OPTIONS" :key="f.key" class="v-stage-check compact">
          <input type="checkbox" :data-setting="'field-' + f.key" v-model="settings.stage.performance.characterFields[f.key]" @change="touch" />
          <span><strong>{{ f.label }}</strong><small>{{ f.hint }}</small></span>
        </label>
      </fieldset>
      <fieldset class="v-stage-fieldset">
        <legend>内置 / 关联 / 全局世界书</legend>
        <label class="v-stage-check compact">
          <input type="checkbox" data-setting="lore-enabled" v-model="settings.stage.performance.lore.enabled" @change="touch" />
          <span><strong>启用世界书注入</strong><small>关闭后不向演出上下文加入任何世界设定</small></span>
        </label>
        <label v-for="s in STAGE_LORE_SOURCES" :key="s.key" class="v-stage-check compact">
          <input type="checkbox" :data-setting="'lore-' + s.key" v-model="settings.stage.performance.lore[s.key]" :disabled="!settings.stage.performance.lore.enabled" @change="touch" />
          <span><strong>{{ s.label }}</strong><small>{{ s.hint }}</small></span>
        </label>
        <div class="v-stage-lore-config">
          <label class="form-row"><span>触发方式</span>
            <select class="select" data-setting="lore-triggerMode" v-model="settings.stage.performance.lore.triggerMode" @change="touch">
              <option value="triggered">常驻条目 + 关键词触发（推荐）</option>
              <option value="all">全部启用条目直接注入</option>
            </select>
          </label>
          <label class="form-row"><span>最多条目数</span><input class="input mono" type="number" min="1" max="200" step="1" data-setting="lore-maxEntries" v-model.number="settings.stage.performance.lore.maxEntries" @change="touch" /></label>
          <label class="form-row"><span>世界书总字符预算</span><input class="input mono" type="number" min="200" max="20000" step="100" data-setting="lore-maxChars" v-model.number="settings.stage.performance.lore.maxChars" @change="touch" /></label>
          <label class="form-row"><span>单条最大字符</span><input class="input mono" type="number" min="80" max="4000" step="40" data-setting="lore-maxEntryChars" v-model.number="settings.stage.performance.lore.maxEntryChars" @change="touch" /></label>
          <label class="form-row"><span>关键词扫描最近事件数</span><input class="input mono" type="number" min="0" max="50" step="1" data-setting="lore-scanRecentEvents" v-model.number="settings.stage.performance.lore.scanRecentEvents" @change="touch" /></label>
        </div>
        <p class="foot-note">角色卡内置世界书在导入时保存为「角色名 · 内嵌世界书」并自动关联角色；演出创建时按上方规则抓取启用条目，关键词触发的条目只在场景、玩家输入、角色行动或最近事件命中关键词时注入。</p>
      </fieldset>
    </div>

    <div class="settings-section-title spaced">推进引擎 <span class="side-note">默认单窗口剧情推进：一张故事卡、主卡设定来源、逐角色模型；其他引擎仅供调试或兼容</span></div>
    <div class="v-stage-runtime-grid">
      <label class="form-row"><span>活动引擎 <small>顶栏「剧情」默认使用单窗口多模型推进；调试工作台保留完整时间线 / 记忆 / 账本 / 媒体面板</small></span>
        <select class="select" data-setting="runtime-engine" :value="settings.stage.runtime.engine || 'card'" @change="settings.stage.runtime.engine = (($event.target as HTMLSelectElement).value as 'card' | 'world' | 'legacy'); touch()">
          <option value="card">单窗口剧情推进（默认 · 一张故事卡 / 多模型自主推进）</option>
          <option value="world">世界模拟工作台（高级调试 · 虚拟化时间线 / 记忆 / 账本）</option>
          <option value="legacy">旧演出（阶段1兼容）</option>
        </select>
      </label>
      <label class="form-row"><span>每刻最多并行角色提议</span><input class="input mono" type="number" min="1" max="8" step="1" data-setting="runtime-maxCharactersPerTick" v-model.number="settings.stage.runtime.maxCharactersPerTick" @change="touch" /></label>
      <label class="form-row"><span>每拍 token 预算上限</span><input class="input mono" type="number" min="1" max="100000000" step="100" data-setting="runtime-maxTokensPerBeat" v-model.number="settings.stage.runtime.maxTokensPerBeat" @change="touch" /></label>
      <label class="form-row"><span>全局最大并发模型调用</span><input class="input mono" type="number" min="1" max="32" step="1" data-setting="runtime-globalMaxConcurrentCalls" v-model.number="settings.stage.runtime.globalMaxConcurrentCalls" @change="touch" /></label>
      <label class="form-row"><span>角色调用冷却（秒）</span><input class="input mono" type="number" min="0" max="3600" step="0.1" data-setting="runtime-characterCooldownSeconds" v-model.number="settings.stage.runtime.characterCooldownSeconds" @change="touch" /></label>
      <label class="form-row"><span>导演最低间隔（世界刻）</span><input class="input mono" type="number" min="1" max="1000" step="1" data-setting="runtime-directorEveryTicks" v-model.number="settings.stage.runtime.directorEveryTicks" @change="touch" /></label>
      <label class="form-row"><span>导演每场最多干预</span><input class="input mono" type="number" min="0" max="1000" step="1" data-setting="runtime-directorMaxInterventions" v-model.number="settings.stage.runtime.directorMaxInterventions" @change="touch" /></label>
      <label class="form-row"><span>提议超时（秒）</span><input class="input mono" type="number" min="0.2" max="600" step="1" data-setting="runtime-proposalTimeout" v-model.number="settings.stage.runtime.proposalTimeout" @change="touch" /></label>
      <label class="v-stage-check"><input type="checkbox" data-setting="runtime-narratorFallback" v-model="settings.stage.runtime.narratorFallback" @change="touch" /><span><strong>旁白失败确定性回退</strong><small>旁白模型不可用时只用已裁定事实渲染正文</small></span></label>
      <label class="form-row"><span>记忆嵌入配置（可选 · Embedding）</span>
        <select class="select" data-setting="memory-embeddingConfigId" :value="settings.stage.memory.embeddingConfigId || ''" @change="settings.stage.memory.embeddingConfigId = (($event.target as HTMLSelectElement).value || null); touch()">
          <option value="">不绑定（关键词检索）</option>
          <option v-for="c in settings.configs.filter((x) => x.kind === 'embedding')" :key="c.id" :value="c.id" :disabled="!c.valid">{{ c.name }} · {{ c.modelName }}</option>
        </select>
      </label>
      <label class="form-row"><span>记忆重排配置（可选 · Rerank）</span>
        <select class="select" data-setting="memory-rerankConfigId" :value="settings.stage.memory.rerankConfigId || ''" @change="settings.stage.memory.rerankConfigId = (($event.target as HTMLSelectElement).value || null); touch()">
          <option value="">不绑定（融合排序）</option>
          <option v-for="c in settings.configs.filter((x) => x.kind === 'rerank')" :key="c.id" :value="c.id" :disabled="!c.valid">{{ c.name }} · {{ c.modelName }}</option>
        </select>
      </label>
      <label class="form-row"><span>媒体插画配置（可选 · Image）</span>
        <select class="select" data-setting="media-imageConfigId" :value="settings.stage.media?.imageConfigId || ''" @change="settings.stage.media!.imageConfigId = (($event.target as HTMLSelectElement).value || null); touch()">
          <option value="">不绑定图像模型</option>
          <option v-for="c in settings.configs.filter((x) => x.kind === 'image')" :key="c.id" :value="c.id" :disabled="!c.valid">{{ c.name }} · {{ c.modelName }}</option>
        </select>
      </label>
      <label class="form-row"><span>媒体语音配置（可选 · TTS）</span>
        <select class="select" data-setting="media-ttsConfigId" :value="settings.stage.media?.ttsConfigId || ''" @change="settings.stage.media!.ttsConfigId = (($event.target as HTMLSelectElement).value || null); touch()">
          <option value="">不绑定语音模型</option>
          <option v-for="c in settings.configs.filter((x) => x.kind === 'tts')" :key="c.id" :value="c.id" :disabled="!c.valid">{{ c.name }} · {{ c.modelName }}</option>
        </select>
      </label>
      <label class="form-row"><span>媒体转写配置（可选 · STT）</span>
        <select class="select" data-setting="media-sttConfigId" :value="settings.stage.media?.sttConfigId || ''" @change="settings.stage.media!.sttConfigId = (($event.target as HTMLSelectElement).value || null); touch()">
          <option value="">不绑定转写模型</option>
          <option v-for="c in settings.configs.filter((x) => x.kind === 'stt')" :key="c.id" :value="c.id" :disabled="!c.valid">{{ c.name }} · {{ c.modelName }}</option>
        </select>
      </label>
      <label class="v-stage-check"><input type="checkbox" data-setting="media-autoIllustrate" v-model="settings.stage.media!.autoIllustrate" @change="touch" /><span><strong>正典拍后自动排队插画</strong><small>只使用已提交叙事，后台生成不阻塞文字结算</small></span></label>
      <label class="v-stage-check"><input type="checkbox" data-setting="media-autoNarrate" v-model="settings.stage.media!.autoNarrate" @change="touch" /><span><strong>正典拍后自动排队旁白语音</strong><small>TTS 异步生成并可继续转写为文字</small></span></label>
    </div>

    <div class="settings-section-title spaced">自主推进与硬预算</div>
    <div class="v-stage-runtime-grid">
      <label class="v-stage-check"><input type="checkbox" data-setting="runtime-autoPlay" v-model="settings.stage.runtime.autoPlay" @change="touch" /><span><strong>行动后自动推进角色拍</strong><small>关闭后，玩家每次行动只记录，需手动「推进一拍」。</small></span></label>
      <label class="v-stage-check"><input type="checkbox" data-setting="runtime-pauseOnLeave" v-model="settings.stage.runtime.pauseOnLeave" @change="touch" /><span><strong>离开演出工作区时暂停</strong><small>切换其他工作区或关闭模式时冻结正在进行的生成，回来后手动继续。</small></span></label>
      <label class="form-row"><span>每轮最多自主拍数 <small>玩家行动后自动演出的拍数上限</small></span><input class="input mono" type="number" min="1" max="20" step="1" data-setting="runtime-maxAutoBeats" v-model.number="settings.stage.runtime.maxAutoBeats" @change="touch" /></label>
      <label class="form-row"><span>每拍最多模型调用 <small>含决策校验重试</small></span><input class="input mono" type="number" min="2" max="20" step="1" data-setting="runtime-maxCallsPerBeat" v-model.number="settings.stage.runtime.maxCallsPerBeat" @change="touch" /></label>
      <label class="form-row"><span>决策无效时重试次数</span><input class="input mono" type="number" min="0" max="3" step="1" data-setting="runtime-decisionRetries" v-model.number="settings.stage.runtime.decisionRetries" @change="touch" /></label>
      <label class="form-row"><span>单会话自主拍数硬上限</span><input class="input mono" type="number" min="1" max="100000" step="1" data-setting="runtime-maxBeatsPerSession" v-model.number="settings.stage.runtime.maxBeatsPerSession" @change="touch" /></label>
      <label class="form-row"><span>单会话 token 硬上限</span><input class="input mono" type="number" min="1" max="100000000" step="1000" data-setting="runtime-maxTokensPerSession" v-model.number="settings.stage.runtime.maxTokensPerSession" @change="touch" /></label>
      <label class="form-row"><span>提示词携带最近事件数</span><input class="input mono" type="number" min="2" max="200" step="1" data-setting="runtime-recentEvents" v-model.number="settings.stage.runtime.recentEvents" @change="touch" /></label>
    </div>
    <div class="settings-actions">
      <button class="btn btn-secondary btn-sm" type="button" @click="saveNow">立即保存演出设置</button>
      <span class="foot-note">新设置保存后只影响之后新建的演出会话；已有会话使用创建时的路由、抓取规则与预算快照。</span>
    </div>
    <div class="settings-hint">剧情会话与经典对话在数据、上下文、记忆、调用账本和撤销上完全隔离；角色卡与启用的世界书条目在创建剧情时做只读快照。推进流程为「角色模型决策 → 规则裁定 → 旁白续写」；导演与世界裁定路由继续预留。</div>
  </div>
</template>

<style scoped>
.v-stage-switch-row { display: flex; align-items: flex-start; gap: 12px; padding: 10px 12px; border: 1px solid var(--line-2); background: var(--surface-canvas); margin-bottom: 12px; }
.v-stage-switch-label { display: flex; align-items: flex-start; gap: 10px; flex: 1; cursor: pointer; }
.v-stage-switch-label input { accent-color: var(--accent); width: 16px; height: 16px; margin-top: 2px; flex: none; }
.v-stage-switch-label span { display: flex; flex-direction: column; gap: 3px; }
.v-stage-switch-label strong { color: var(--text-strong); font-size: 12.5px; }
.v-stage-switch-label small { color: var(--text-3); font-size: 10.5px; line-height: 1.55; }
.v-stage-settings .inline-alert .btn { margin-top: 6px; }
.v-stage-role-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 8px; margin-bottom: 14px; align-items: start; }
.v-stage-role-card { border: 1px solid var(--line); background: var(--surface-canvas); min-width: 0; }
.v-stage-role-card[open] { border-color: var(--line-2); }
.v-stage-role-summary { display: grid; grid-template-columns: auto 1fr auto; align-items: center; gap: 4px 10px; padding: 9px 10px; cursor: pointer; list-style: none; user-select: none; }
.v-stage-role-summary::-webkit-details-marker { display: none; }
.v-stage-role-title { display: inline-flex; align-items: baseline; gap: 6px; }
.v-stage-role-title strong { color: var(--text-strong); font-size: 12px; }
.v-stage-role-current { min-width: 0; color: var(--text-2); font-size: 10.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.v-stage-role-chevron { color: var(--accent-hover); font-size: 10px; white-space: nowrap; }
.v-stage-role-card[open] .v-stage-role-chevron { color: var(--text-3); }
.v-stage-role-body { display: flex; flex-direction: column; gap: 7px; padding: 2px 10px 10px; border-top: 1px solid var(--line); }
.v-stage-role-body .foot-note { margin: 6px 0 0; }
.v-stage-role-body .form-row { margin: 0; gap: 3px; }
.v-stage-role-body .input, .v-stage-role-body .select { height: 28px; font-size: 11px; }
.v-stage-route-note { padding-top: 6px; border-top: 1px dashed var(--line); line-height: 1.6; }
.v-stage-perf-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 10px; margin-bottom: 14px; align-items: start; }
.v-stage-fieldset { margin: 0; padding: 9px 10px 10px; border: 1px solid var(--line); background: var(--surface-canvas); min-width: 0; display: flex; flex-direction: column; gap: 5px; }
.v-stage-fieldset legend { padding: 0 5px; color: var(--text-strong); font-size: 11px; font-weight: 600; }
.v-stage-check.compact { padding: 5px 7px; }
.v-stage-lore-config { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 6px 8px; margin-top: 2px; }
.v-stage-lore-config .form-row { margin: 0; gap: 3px; }
.v-stage-lore-config .input, .v-stage-lore-config .select { height: 27px; font-size: 10.5px; }
.v-stage-runtime-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 8px 14px; margin-bottom: 12px; }
.v-stage-runtime-grid .form-row { margin: 0; gap: 4px; }
.v-stage-runtime-grid .input { height: 28px; font-size: 11px; }
.v-stage-check { display: flex; align-items: flex-start; gap: 8px; padding: 6px 8px; border: 1px solid var(--line); background: var(--surface-canvas); cursor: pointer; }
.v-stage-check input { accent-color: var(--accent); width: 14px; height: 14px; margin-top: 2px; flex: none; }
.v-stage-check span { display: flex; flex-direction: column; gap: 2px; }
.v-stage-check strong { color: var(--text); font-size: 11px; }
.v-stage-check small { color: var(--text-3); font-size: 9.5px; line-height: 1.45; }
.v-stage-settings .settings-actions { align-items: center; flex-wrap: wrap; gap: 8px; }
</style>
