import assert from 'node:assert/strict';
import { createServer } from 'vite';
import { createPinia, setActivePinia } from 'pinia';

const chat = { id: 'cfg-chat', name: '有效对话配置', kind: 'chat', valid: true, modelName: 'mock-model', presetName: 'mock-preset' };
const saved = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, opts = {}) => {
  if (url === '/api/settings' && opts.method === 'PATCH') {
    const body = JSON.parse(opts.body);
    saved.push(body);
    return new Response(JSON.stringify({ stage: body.stage }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  throw new Error(`unexpected request in stage-ready test: ${opts.method || 'GET'} ${url}`);
};

const server = await createServer({ server: { middlewareMode: true }, appType: 'custom', logLevel: 'silent' });
try {
  const { useSettingsStore } = await server.ssrLoadModule('/src/stores/settings.ts');
  setActivePinia(createPinia());
  const store = useSettingsStore();
  store.configs = [chat];
  store.activeConfigId = chat.id;
  store.stage.roleRoutes.character.configId = chat.id;
  store.stage.roleRoutes.narrator.configId = chat.id;

  assert.equal(store.stageReady, false, 'valid role bindings alone must not mark a disabled stage ready');

  store.setStageEnabled(true);
  assert.equal(store.stageReady, true, 'enabling with valid character/narrator bindings makes the stage ready');
  await store.saveStageNow();
  assert.equal(saved.at(-1).stage.enabled, true, 'the enable path still persists stage.enabled');
  assert.equal(saved.at(-1).stage.roleRoutes.character.configId, chat.id);

  store.setStageEnabled(false);
  assert.equal(store.stageReady, false, 'disabling keeps the routes but clears readiness');
  await store.saveStageNow();
  assert.equal(saved.at(-1).stage.enabled, false, 'disabling persists through the same save path');
  assert.equal(saved.at(-1).stage.roleRoutes.character.configId, chat.id, 'disabling preserves role bindings');

  store.stage.roleRoutes.character.configId = null;
  store.stage.roleRoutes.narrator.configId = null;
  store.setStageEnabled(true);
  assert.equal(store.stage.roleRoutes.character.configId, chat.id, 'first enable auto-binds the character route to the active chat config');
  assert.equal(store.stage.roleRoutes.narrator.configId, chat.id, 'first enable auto-binds the narrator route to the active chat config');
  assert.equal(store.stageReady, true, 'the auto-bound enable path reaches ready');
  await store.saveStageNow();
  assert.equal(saved.at(-1).stage.enabled, true);
  assert.equal(saved.at(-1).stage.roleRoutes.narrator.configId, chat.id);

  store.configs = [{ ...chat, valid: false }];
  assert.equal(store.stageReady, false, 'invalid bound configs still block readiness while enabled');
  console.log('stage-ready-test: 13 assertions passed');
} finally {
  globalThis.fetch = realFetch;
  await server.close();
}
