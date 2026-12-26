import { createApp } from 'vue';
import { createPinia } from 'pinia';
import StagePluginShell from './StagePluginShell.vue';
import '../../../assets/app.css';
import '../../../src/styles.css';
import './shell.css';
import { useAppStore } from '../../../src/stores/app';
import { useSessionStore } from '../../../src/stores/session';
import { useChatStore } from '../../../src/stores/chat';
import { useSettingsStore } from '../../../src/stores/settings';
import { useCatalogStore } from '../../../src/stores/catalog';
import { useImportStore } from '../../../src/stores/import';
import { useToastStore } from '../../../src/stores/toast';
import { useStageStore } from '../frontend-src/stores/stage';
import { useWorldStageStore } from '../frontend-src/stores/worldStage';
import { useStageCastStore } from '../frontend-src/stores/cast';

const pinia = createPinia();
createApp(StagePluginShell).use(pinia).mount('#app');

// This SPA runs inside the host's stage iframe and owns its own Pinia instance.
// The browser regression hook mirrors the pre-plugin shape for the plugin frame only.
(window as any).__itavern = {
  app: useAppStore(pinia), session: useSessionStore(pinia), chat: useChatStore(pinia),
  settings: useSettingsStore(pinia), catalog: useCatalogStore(pinia), imports: useImportStore(pinia), toast: useToastStore(pinia),
  stage: useStageStore(pinia), worldStage: useWorldStageStore(pinia), stageCast: useStageCastStore(pinia),
};
