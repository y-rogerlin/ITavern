<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue';
import StageCardView from '../frontend-src/components/stage/StageCardView.vue';
import StageSettingsPanel from '../frontend-src/components/settings/StageSettingsPanel.vue';
import { useAppStore } from '../../../src/stores/app';
import { useToastStore } from '../../../src/stores/toast';

const app = useAppStore();
const toast = useToastStore();
const booting = ref(true);
const bootError = ref('');

async function boot() {
  booting.value = true;
  bootError.value = '';
  try {
    await app.load();
  } catch (err) {
    if (!app.error) app.error = err instanceof Error ? err.message : String(err);
  }
  bootError.value = app.error || '';
  booting.value = false;
}
function closeSettings() { app.settingsOpen = false; }
function onOpenModel() {
  app.settingsOpen = false;
  toast.notify('请先在主界面顶栏进入「配置」工作区保存模型与对话配置，再回到「剧情」打开推进设置绑定模型。', { kind: 'info', ms: 8000 });
}
function onKey(e: KeyboardEvent) {
  if (e.key === 'Escape' && app.settingsOpen) { e.preventDefault(); e.stopPropagation(); app.settingsOpen = false; }
}
onMounted(() => { boot(); window.addEventListener('keydown', onKey, true); });
onBeforeUnmount(() => window.removeEventListener('keydown', onKey, true));
</script>

<template>
  <div class="v-plugin-shell">
    <div v-if="booting" class="v-plugin-boot" role="status">
      <span class="v-plugin-boot-mark" aria-hidden="true">剧</span>
      <strong>正在载入剧情工作区…</strong>
      <span>读取角色卡、对话配置与剧情记录</span>
    </div>
    <div v-else-if="bootError" class="v-plugin-boot is-error" role="alert">
      <span class="v-plugin-boot-mark" aria-hidden="true">!</span>
      <strong>无法载入剧情工作区</strong>
      <span>{{ bootError }}</span>
      <button class="btn btn-primary btn-sm" type="button" @click="boot">重试</button>
    </div>
    <template v-else>
      <StageCardView />

      <div v-if="app.settingsOpen" class="overlay-layer v-plugin-settings" role="presentation">
        <div class="overlay-scrim" @click="closeSettings"></div>
        <aside class="overlay-drawer settings-drawer v-settings-drawer v-plugin-settings-drawer" role="dialog" aria-modal="true" aria-label="剧情推进设置" data-testid="plugin-stage-settings">
          <header class="overlay-head">
            <div>
              <div class="overlay-title">剧情推进设置</div>
              <div class="overlay-sub">剧情插件本地设置 · 模型路由、角色抓取、推进引擎与预算</div>
            </div>
            <button class="icon-btn" type="button" title="关闭设置" aria-label="关闭设置" data-action="plugin-settings-close" @click="closeSettings">×</button>
          </header>
          <div class="v-plugin-settings-body">
            <StageSettingsPanel @open-model="onOpenModel" />
          </div>
          <footer class="overlay-foot">
            <span class="foot-note">设置与业务数据属于剧情插件，核心对话界面不包含这些设置</span>
            <button class="btn btn-secondary" type="button" @click="closeSettings">关闭</button>
          </footer>
        </aside>
      </div>
    </template>

    <div v-if="toast.text" class="v-toast" :class="'is-' + toast.kind" role="status" aria-live="polite">
      <span class="v-toast-text">{{ toast.text }}</span>
      <button v-if="toast.actionLabel" class="btn btn-secondary btn-sm" type="button" @click="toast.runAction()">{{ toast.actionLabel }}</button>
      <button class="icon-btn xs" type="button" aria-label="关闭提示" @click="toast.clear()">×</button>
    </div>
  </div>
</template>
