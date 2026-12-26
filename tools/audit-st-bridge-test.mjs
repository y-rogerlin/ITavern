// Focused regression for the ST compat host watcher. Executes the pure diff helpers
// compiled from the real SFC normal script; no browser, server, or build is required.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from '@vue/compiler-sfc';
import ts from 'typescript';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workspacePath = path.join(root, 'src', 'components', 'plugins', 'StCompatWorkspace.vue');
const workspaceSource = readFileSync(workspacePath, 'utf8');
const bridgeSource = readFileSync(path.join(root, 'backend', 'st_compat_assets', 'bridge.js'), 'utf8');
const { descriptor, errors } = parse(workspaceSource, { filename: 'StCompatWorkspace.vue' });
assert.deepEqual(errors, [], 'StCompatWorkspace.vue parses cleanly');
assert.ok(descriptor.script && descriptor.script.lang === 'ts', 'workspace exposes its pure TypeScript helper block');
const transpiled = ts.transpileModule(descriptor.script.content, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
});
const helpers = await import(`data:text/javascript;base64,${Buffer.from(transpiled.outputText, 'utf8').toString('base64')}`);
const { collectStBridgeState, createStBridgeTracker, ST_BRIDGE_SYNC_INTERVAL_MS } = helpers;

const msg = (id, role, candidates, extra = {}) => ({ id, role, candidates, activeSwipe: 0, included: true, sequence: 0, ...extra });
const state = (messages, { chatId = 'chat-1', loading = false } = {}) => collectStBridgeState(chatId, messages, loading);
const names = (plan) => plan.events.map((item) => item.event);

test('collects only visible messages, normalizes the active candidate, and copies arrays', () => {
  const candidates = ['zero', 'one'];
  const source = [
    msg('u1', 'user', ['hi']),
    { id: 'sys', role: 'system', candidates: ['hidden'], activeSwipe: 0 },
    null,
    msg('a1', 'assistant', candidates, { activeSwipe: 9, streaming: true, stopped: 0 }),
  ];
  const collected = collectStBridgeState('chat-9', source, true);
  assert.equal(collected.chatId, 'chat-9');
  assert.equal(collected.loading, true);
  assert.deepEqual(collected.messages, [
    { id: 'u1', role: 'user', candidates: ['hi'], activeSwipe: 0, streaming: false, stopped: false },
    { id: 'a1', role: 'assistant', candidates: ['zero', 'one'], activeSwipe: 1, streaming: true, stopped: false },
  ]);
  assert.notEqual(collected.messages[1].candidates, candidates);
  assert.equal(collectStBridgeState(null, null).chatId, '');
});

test('seeds quietly, then reports appended user and assistant messages', () => {
  const user = msg('u1', 'user', ['hello']);
  const placeholder = msg('a1', 'assistant', [''], { streaming: true });
  const tracker = createStBridgeTracker();
  assert.deepEqual(tracker.update(state([])), { snapshot: true, events: [] });
  assert.deepEqual(tracker.update(state([])), { snapshot: false, events: [] });

  let plan = tracker.update(state([user]));
  assert.equal(plan.snapshot, true);
  assert.deepEqual(plan.events, [{ event: 'message_sent', args: [0] }]);

  plan = tracker.update(state([user, placeholder]));
  assert.equal(plan.snapshot, true);
  assert.deepEqual(plan.events, [
    { event: 'generation_started', args: ['normal', {}, false] },
    { event: 'message_received', args: [1] },
  ]);
});

test('reports in-place streaming growth, same-length rewrites, finalization, and silence', () => {
  const user = msg('u1', 'user', ['hello']);
  const streaming = (text) => msg('a1', 'assistant', [text], { streaming: true });
  const tracker = createStBridgeTracker(state([user, streaming('')]));

  let plan = tracker.update(state([user, streaming('Hel')]));
  assert.equal(plan.snapshot, true);
  assert.deepEqual(plan.events, [
    { event: 'stream_token_received', args: [1, 'Hel'] },
    { event: 'message_edited', args: [1] },
  ]);

  plan = tracker.update(state([user, streaming('Hello')]));
  assert.deepEqual(plan.events, [
    { event: 'stream_token_received', args: [1, 'lo'] },
    { event: 'message_edited', args: [1] },
  ]);

  plan = tracker.update(state([user, streaming('Hallo')]));
  assert.deepEqual(plan.events, [{ event: 'message_edited', args: [1] }], 'same-length content rewrite still notifies');

  const finished = state([user, msg('a1', 'assistant', ['Hallo'])]);
  plan = tracker.update(finished);
  assert.equal(plan.snapshot, true);
  assert.deepEqual(plan.events, [
    { event: 'message_updated', args: [1] },
    { event: 'generation_ended', args: [1] },
  ]);
  assert.deepEqual(tracker.update(finished), { snapshot: false, events: [] });
});

test('distinguishes active-candidate swipes from candidate edits', () => {
  const base = (candidates, activeSwipe) => state([msg('a1', 'assistant', candidates, { activeSwipe })]);
  const tracker = createStBridgeTracker(base(['first', 'second'], 0));

  let plan = tracker.update(base(['first', 'second'], 1));
  assert.deepEqual(plan.events, [{ event: 'message_swiped', args: [0] }], 'swipe reports swiped without a fake edit');

  plan = tracker.update(base(['first edited', 'second'], 1));
  assert.deepEqual(plan.events, [{ event: 'message_edited', args: [0] }]);

  plan = tracker.update(base(['first edited', 'second!'], 1));
  assert.deepEqual(plan.events, [{ event: 'message_edited', args: [0] }], 'editing an inactive candidate is still reported');
});

test('regenerate reports a new candidate as swipe plus edit and generation start', () => {
  const tracker = createStBridgeTracker(state([msg('a1', 'assistant', ['first'])]));
  const plan = tracker.update(state([msg('a1', 'assistant', ['first', ''], { activeSwipe: 1, streaming: true })]));
  assert.deepEqual(plan.events, [
    { event: 'generation_started', args: ['regenerate', {}, false] },
    { event: 'message_swiped', args: [0] },
    { event: 'message_edited', args: [0] },
  ]);
});

test('continue reports appended delta on the existing candidate', () => {
  const tracker = createStBridgeTracker(state([msg('a1', 'assistant', ['Hello'])]));
  const plan = tracker.update(state([msg('a1', 'assistant', ['Hello world'], { streaming: true })]));
  assert.deepEqual(plan.events, [
    { event: 'generation_started', args: ['continue', {}, false] },
    { event: 'stream_token_received', args: [0, ' world'] },
    { event: 'message_edited', args: [0] },
  ]);
});

test('stopped generation and normal completion are distinguishable', () => {
  const streaming = msg('a1', 'assistant', ['Hello'], { streaming: true });
  let tracker = createStBridgeTracker(state([streaming]));
  let plan = tracker.update(state([msg('a1', 'assistant', ['Hello!'], { stopped: true })]));
  assert.deepEqual(plan.events, [
    { event: 'stream_token_received', args: [0, '!'] },
    { event: 'message_edited', args: [0] },
    { event: 'generation_stopped', args: [] },
  ]);

  tracker = createStBridgeTracker(state([streaming]));
  plan = tracker.update(state([msg('a1', 'assistant', ['Hello!'])]));
  assert.deepEqual(plan.events, [
    { event: 'stream_token_received', args: [0, '!'] },
    { event: 'message_edited', args: [0] },
    { event: 'generation_ended', args: [0] },
  ]);

  tracker = createStBridgeTracker(state([streaming]));
  plan = tracker.update(state([msg('a1', 'assistant', ['Hello'], { stopped: true })]));
  assert.deepEqual(plan.events, [
    { event: 'message_updated', args: [0] },
    { event: 'generation_stopped', args: [] },
  ], 'status-only stop still notifies listeners');
});

test('deletions and removed empty placeholders are reported without phantom events', () => {
  const user = msg('u1', 'user', ['hello']);
  const tracker = createStBridgeTracker(state([user, msg('a1', 'assistant', ['gone'])]));
  let plan = tracker.update(state([user]));
  assert.equal(plan.snapshot, true);
  assert.deepEqual(plan.events, [{ event: 'message_deleted', args: [1] }]);

  const placeholder = msg('a2', 'assistant', [''], { streaming: true });
  tracker.reset(state([user, placeholder]));
  plan = tracker.update(state([user]));
  assert.deepEqual(plan.events, [
    { event: 'message_deleted', args: [1] },
    { event: 'generation_ended', args: [1] },
  ]);
});

test('history loading and explicit resync replace the baseline without message events', () => {
  const first = msg('a1', 'assistant', ['one']);
  const second = msg('a2', 'assistant', ['two']);
  const tracker = createStBridgeTracker(state([first]));
  assert.deepEqual(tracker.update(state([first], { loading: true })), { snapshot: true, events: [] });
  assert.deepEqual(tracker.update(state([first, second], { loading: true })), { snapshot: true, events: [] });
  assert.deepEqual(tracker.update(state([first, second])), { snapshot: true, events: [] });
  assert.deepEqual(tracker.update(state([first, second])), { snapshot: false, events: [] });
  assert.deepEqual(tracker.update(state([second]), { resync: true }), { snapshot: true, events: [] });
});

test('chat switches emit only chat_id_changed after the snapshot', () => {
  const tracker = createStBridgeTracker(state([msg('a1', 'assistant', ['one'])], { chatId: 'one' }));
  const plan = tracker.update(state([msg('b1', 'user', ['two'])], { chatId: 'two', loading: true }));
  assert.deepEqual(plan, { snapshot: true, events: [{ event: 'chat_id_changed', args: ['two'] }] });
});

test('prepended older history is not mistaken for new messages', () => {
  const older = msg('m1', 'user', ['one']);
  const existing = [msg('m2', 'assistant', ['two']), msg('m3', 'user', ['three'])];
  const tracker = createStBridgeTracker(state(existing));
  const plan = tracker.update(state([older, ...existing]));
  assert.deepEqual(plan, { snapshot: true, events: [{ event: 'more_messages_loaded', args: [] }] });
});

test('batched user send and assistant placeholder keep message index order', () => {
  const first = msg('u1', 'user', ['hello']);
  const tracker = createStBridgeTracker(state([first]));
  const plan = tracker.update(state([first, msg('u2', 'user', ['again']), msg('a1', 'assistant', [''], { streaming: true })]));
  assert.deepEqual(names(plan), ['generation_started', 'message_sent', 'message_received']);
  assert.deepEqual(plan.events.map((item) => item.args), [['normal', {}, false], [1], [2]]);
});

test('workspace uses a deep derived watcher, throttles, snapshots first, and clears timers', () => {
  assert.match(workspaceSource, /watch\(\s*\(\) => \[session\.activeId, session\.loading, session\.messages\] as const,[\s\S]*?\{ deep: true \},/);
  assert.doesNotMatch(workspaceSource, /session\.messages\.length\] as const/);
  assert.match(workspaceSource, /createStBridgeTracker\(\)/);
  assert.match(workspaceSource, /collectStBridgeState\(session\.activeId, session\.messages, session\.loading\)/);
  assert.match(workspaceSource, /bridgeTracker\.reset\(readBridgeState\(\)\)/);
  assert.match(workspaceSource, /if \(loading\) scheduleBridgeSync\(true\)/);
  assert.match(workspaceSource, /flush: 'sync'/);
  assert.match(workspaceSource, /ST_BRIDGE_SYNC_INTERVAL_MS - \(Date\.now\(\) - bridgeLastSync\)/);
  assert.match(workspaceSource, /onBeforeUnmount\(\(\) => \{[\s\S]*?clearTimeout\(bridgeSyncTimer\)/);
  assert.equal(ST_BRIDGE_SYNC_INTERVAL_MS, 30);
  const snapshotAt = workspaceSource.indexOf("if (plan.snapshot && !postToFrame(id, nonce, { type: 'snapshot'");
  const eventsAt = workspaceSource.indexOf('for (const item of plan.events) postToFrame');
  assert.ok(snapshotAt > 0 && eventsAt > snapshotAt, 'snapshot is posted before derived events');
});

test('every emitted event name is declared by both bridge defaults and host event_types', () => {
  const emitted = [
    'chat_id_changed', 'more_messages_loaded', 'generation_started', 'generation_stopped', 'generation_ended',
    'message_sent', 'message_received', 'message_swiped', 'message_edited', 'message_updated', 'message_deleted',
    'stream_token_received',
  ];
  const hostBlock = workspaceSource.match(/const EVENT_TYPES: Record<string, string> = \{([\s\S]*?)\};/);
  assert.ok(hostBlock, 'host EVENT_TYPES mapping is present');
  for (const name of emitted) {
    assert.ok(bridgeSource.includes(`'${name}'`), `${name} is declared by bridge.js`);
    assert.ok(hostBlock[1].includes(`'${name}'`), `${name} is exposed by the host event_types mapping`);
  }
});
