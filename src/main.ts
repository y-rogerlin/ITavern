import { createApp } from 'vue';
import { createPinia } from 'pinia';
import App from './App.vue';
import '../assets/app.css';
import './styles.css';
import { useAppStore } from './stores/app';
import { useSessionStore } from './stores/session';
import { useChatStore } from './stores/chat';
import { useSettingsStore } from './stores/settings';
import { useCatalogStore } from './stores/catalog';
import { usePluginsStore } from './stores/plugins';
import { useImportStore } from './stores/import';

const pinia = createPinia();
const app = createApp(App).use(pinia);
app.mount('#app');

// Devtools / browser regression hook (same role as legacy window.__linApp); not used by app logic.
// Stage UI lives in the external plugin bundle with its own Pinia and window.__itavern instance.
(window as any).__itavern = {
  app: useAppStore(pinia), session: useSessionStore(pinia), chat: useChatStore(pinia),
  settings: useSettingsStore(pinia), catalog: useCatalogStore(pinia), imports: useImportStore(pinia), plugins: usePluginsStore(pinia),
};
