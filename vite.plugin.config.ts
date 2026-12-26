import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import { fileURLToPath, URL } from 'node:url';
import { resolve } from 'node:path';

const repoRoot = fileURLToPath(new URL('.', import.meta.url));

// Standalone SPA for the external official stage plugin. Built assets live in
// plugins/stage/frontend-dist and are served by the backend at /plugin-assets/stage/.
export default defineConfig({
  root: resolve(repoRoot, 'plugins/stage/frontend'),
  base: './',
  plugins: [vue()],
  build: {
    outDir: resolve(repoRoot, 'plugins/stage/frontend-dist'),
    emptyOutDir: true,
    target: 'es2022',
    chunkSizeWarningLimit: 2000,
  },
});
