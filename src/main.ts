import { createApp } from 'vue';
import { createPinia } from 'pinia';
import App from './App.vue';
import HelpTip from './components/ui/HelpTip.vue';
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
app.component('HelpTip', HelpTip);
app.mount('#app');

// A back/forward-cache restore does not rerun the app boot. Revalidate the server session so an expired or
// revoked login can never be resurrected from the DOM or IndexedDB cache.
window.addEventListener('pageshow', (event) => {
  if (!event.persisted) return;
  // Revalidate through the lightweight endpoint: a bfcache restore must not re-download heavy catalogs.
  fetch('/api/bootstrap/lite', { credentials: 'same-origin', cache: 'no-store' }).then((res) => {
    if (res.status !== 401) return;
    const next = window.location.pathname + window.location.search + window.location.hash;
    window.location.replace('/login?next=' + encodeURIComponent(next || '/'));
  }).catch(() => { /* offline mode remains read-only until connectivity/auth can be checked */ });
});

// Devtools / browser regression hook (same role as legacy window.__linApp); not used by app logic.
// Stage UI lives in the external plugin bundle with its own Pinia and window.__itavern instance.
(window as any).__itavern = {
  app: useAppStore(pinia), session: useSessionStore(pinia), chat: useChatStore(pinia),
  settings: useSettingsStore(pinia), catalog: useCatalogStore(pinia), imports: useImportStore(pinia), plugins: usePluginsStore(pinia),
};
