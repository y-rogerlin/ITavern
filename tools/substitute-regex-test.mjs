import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { rolldown } from 'rolldown';

// Synthetic rules only. Both TypeScript entries are bundled with the installed rolldown.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tempDir = await mkdtemp(path.join(os.tmpdir(), 'lin-tavern-substitute-regex-'));

async function bundle(entry, outfile) {
  const build = await rolldown({ input: path.join(root, entry) });
  try {
    await build.write({ file: outfile, format: 'esm' });
  } finally {
    await build.close();
  }
}

function threadedFactory(workerUrl) {
  let created = 0;
  let terminated = 0;
  const factory = () => {
    created++;
    const worker = new Worker(new URL(workerUrl));
    const messageListeners = new Set();
    const errorListeners = new Set();
    let intentionallyStopped = false;
    worker.on('message', (data) => { for (const listener of [...messageListeners]) listener(data); });
    worker.on('error', (error) => { for (const listener of [...errorListeners]) listener(error); });
    worker.on('messageerror', (error) => { for (const listener of [...errorListeners]) listener(error); });
    worker.on('exit', (code) => {
      if (code !== 0 && !intentionallyStopped) {
        for (const listener of [...errorListeners]) listener(new Error(`Worker exited with code ${code}`));
      }
    });
    return {
      postMessage: (message) => worker.postMessage(message),
      terminate: () => { intentionallyStopped = true; terminated++; return worker.terminate(); },
      subscribe: (onMessage, onError) => {
        messageListeners.add(onMessage);
        errorListeners.add(onError);
        return () => { messageListeners.delete(onMessage); errorListeners.delete(onError); };
      },
    };
  };
  return { factory, get created() { return created; }, get terminated() { return terminated; } };
}

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`ok ${results.length} - ${name}`);
  } catch (error) {
    results.push({ name, ok: false, error });
    console.error(`not ok ${results.length} - ${name}`);
    console.error(error?.stack ?? error);
  }
}

let engine;
let workerUrl;
try {
  const corePath = path.join(tempDir, 'stRegex.mjs');
  const workerPath = path.join(tempDir, 'stRegex.worker.mjs');
  const adapterPath = path.join(tempDir, 'node-worker-adapter.mjs');
  await bundle('src/utils/stRegex.ts', corePath);
  await bundle('src/workers/stRegex.worker.ts', workerPath);
  await writeFile(adapterPath, [
    "import { parentPort } from 'node:worker_threads';",
    "if (!parentPort) throw new Error('Expected a worker_threads parentPort');",
    "Object.defineProperty(globalThis, 'postMessage', { configurable: true, writable: true, value: (message) => parentPort.postMessage(message) });",
    "let handler = null;",
    "Object.defineProperty(globalThis, 'onmessage', {",
    "  configurable: true,",
    "  get() { return handler; },",
    "  set(next) { handler = next; parentPort.on('message', (data) => { if (handler) handler({ data }); }); },",
    "});",
    "await import(new URL('./stRegex.worker.mjs', import.meta.url).href);",
    '',
  ].join('\n'));
  engine = await import(pathToFileURL(corePath).href);
  workerUrl = pathToFileURL(adapterPath).href;
} catch (error) {
  await rm(tempDir, { recursive: true, force: true });
  console.error(error?.stack ?? error);
  process.exit(1);
}

const {
  ST_REGEX_PLACEMENT,
  applyRegexRule,
  normalizeRegexRule,
  normalizeRegexRules,
  selectRegexRules,
  transformRegexText,
  transformRegexTextInWorker,
} = engine;

const AI = ST_REGEX_PLACEMENT.AI_OUTPUT;
const VALUES = Object.freeze({
  char: 'Aria',
  user: 'Aster',
  persona: 'Wandering archivist',
  description: 'A wandering mage.',
  personality: 'calm and curious',
  scenario: 'The glass tower',
  charprompt: 'CARD SYSTEM',
  charinstruction: 'CARD PHI',
  posthistoryinstructions: 'CARD PHI',
  mesexamples: '<START>',
  mesexamplesraw: '<START>',
  charVersion: '1.4',
  creatorNotes: 'Synthetic notes',
  chardepthprompt: 'DEEP NOTE',
  charifnotgroup: 'Aria',
  group: 'Aria',
  groupnotmuted: 'Aria',
  notchar: 'Aster',
});

function normalize(raw, index = 0, limits) {
  const result = normalizeRegexRule({ placement: [AI], ...raw }, index, limits);
  assert.equal(result.ok, true, result.ok ? '' : `${result.error.code}: ${result.error.message}`);
  return result.rule;
}

function run(text, raw, context = {}, limits = {}) {
  return transformRegexText(text, [normalize(raw)], { placement: AI, ...context }, limits);
}

try {
  await test('mode 0 keeps findRegex raw and expands replacement macros only with macro values', () => {
    const raw = { findRegex: '/{{char}}/', replaceString: '[{{user}}-{{char}}]' };
    assert.equal(run('{{char}} Aria', raw).text, '[{{user}}-{{char}}] Aria');
    assert.equal(run('{{char}} Aria', raw, { macroValues: VALUES }).text, '[Aster-Aria] Aria');
    // Mode 0 never expands macros in the pattern, even when values are supplied.
    assert.equal(run('Aria', { findRegex: '/{{char}}/', replaceString: 'X' }, { macroValues: VALUES }).text, 'Aria');
    assert.equal(run('{{char}}', { findRegex: '/{{char}}/', replaceString: 'X' }, { macroValues: VALUES }).text, 'X');
  });

  await test('mode 1 expands findRegex raw, including regex metacharacters', () => {
    const result = run('Aria aria Aria', { findRegex: '/{{char}}/g', replaceString: 'X', substituteRegex: 1 }, { macroValues: VALUES });
    assert.equal(result.text, 'X aria X');
    assert.equal(result.applied[0].replacements, 2);
    const wildcard = { findRegex: '/^{{char}}$/', replaceString: 'X', substituteRegex: 1 };
    assert.equal(run('Abc', wildcard, { macroValues: { char: 'A.c' } }).text, 'X');
    assert.equal(run('Abc', { ...wildcard, substituteRegex: 0 }, { macroValues: { char: 'A.c' } }).text, 'Abc');
    // Raw `{{char}}` is invalid under the `u` flag, but the expanded `/Aria/u` is valid and must run.
    assert.equal(normalize({ findRegex: '/{{char}}/u', replaceString: 'X', substituteRegex: 1 }).substituteRegex, 1);
    assert.equal(run('Aria', { findRegex: '/{{char}}/u', replaceString: 'X', substituteRegex: 1 }, { macroValues: VALUES }).text, 'X');
    const rejectedRaw = normalizeRegexRule({ findRegex: '/{{char}}/u', replaceString: 'X' });
    assert.equal(rejectedRaw.ok, false);
    assert.equal(rejectedRaw.error.code, 'invalid-pattern');
  });

  await test('mode 2 escapes regex metacharacters and the delimiter in expanded values only', () => {
    const meta = { char: 'A.c+[x]' };
    const escaped = { findRegex: '/^{{char}}$/', replaceString: 'X', substituteRegex: 2 };
    assert.equal(run('A.c+[x]', escaped, { macroValues: meta }).text, 'X');
    assert.equal(run('Abcx', escaped, { macroValues: meta }).text, 'Abcx');
    // Only the substituted value is escaped: the literal "+" after the macro stays a quantifier.
    assert.equal(run('aaa', { findRegex: '/^{{char}}+/', replaceString: 'X', substituteRegex: 2 }, { macroValues: { char: 'a' } }).text, 'X');
    // A slash in the value cannot change regexFromString delimiter parsing.
    assert.equal(run('a/b', { findRegex: '/^{{char}}$/', replaceString: 'X', substituteRegex: 2 }, { macroValues: { char: 'a/b' } }).text, 'X');
    // Flags and literal suffix survive expansion.
    assert.equal(run('A.C+[x]!.tail', { findRegex: '/^{{char}}!\\.tail$/i', replaceString: 'Y', substituteRegex: 2 }, { macroValues: meta }).text, 'Y');
  });

  await test('mode 2 escapes control characters like upstream sanitizeRegexMacro', () => {
    const value = 'line1\nline2\tend\0end\v\f';
    const rule = { findRegex: '/^{{char}}$/', replaceString: 'OK', substituteRegex: 2 };
    assert.equal(run(value, rule, { macroValues: { char: value } }).text, 'OK');
    assert.equal(run('line1 line2 end', rule, { macroValues: { char: value } }).text, 'line1 line2 end');
    const literal = run('a.b\nc', { findRegex: '/^{{char}}$/', replaceString: 'Y', substituteRegex: 2 }, { macroValues: { char: 'a\nb\tc\0d' } });
    assert.equal(literal.text, 'a.b\nc');
  });

  await test('replacement and captured macros expand per match in every mode', () => {
    const pairs = run('one two three four', { findRegex: '/(\\w+) (\\w+)/g', replaceString: '$2 $1 {{char}}' }, { macroValues: VALUES });
    assert.equal(pairs.text, 'two one Aria four three Aria');
    assert.equal(pairs.applied[0].replacements, 2);
    // Captured macro syntax is expanded in the final per-match template.
    const captures = run('{{char}} and {{user}}', { findRegex: '/(\\{\\{\\w+\\}\\})/g', replaceString: '<$1>' }, { macroValues: VALUES });
    assert.equal(captures.text, '<Aria> and <Aster>');
    const named = run('{{user}}', { findRegex: '/(?<who>{{user}})/', replaceString: '<$<who>>|$1' }, { macroValues: VALUES });
    assert.equal(named.text, '<Aster>|Aster');
    // JS replacement shorthands other than $n/$<name> remain literal; a missing numbered capture becomes empty.
    assert.equal(run('a', { findRegex: '/a/', replaceString: '$& $$ ${x} $2' }, { macroValues: VALUES }).text, '$& $$ ${x} ');
  });

  await test('{{match}} aliases the full match before macro expansion and is never itself a macro', () => {
    const alias = run('{{char}}', { findRegex: '/({{char}})/', replaceString: '{{MaTcH}}|$0|$1' }, { macroValues: VALUES });
    assert.equal(alias.text, 'Aria|Aria|Aria');
    // A capture that literally yields {{match}} is not re-aliased to $0.
    assert.equal(run('x{{match}}', { findRegex: '/x(\\{\\{match\\}\\})/', replaceString: '$1' }, { macroValues: VALUES }).text, '{{match}}');
    // Even a caller-supplied "match" value is ignored in findRegex mode 1 and replacement parsing.
    assert.equal(run('{{match}}', { findRegex: '/{{match}}/', replaceString: 'X', substituteRegex: 1 }, { macroValues: { match: 'BAD' } }).text, 'X');
    assert.equal(run('m', { findRegex: '/m/', replaceString: '{{match}}!' }, { macroValues: { match: 'BAD' } }).text, 'm!');
  });

  await test('trimStrings are macro-expanded before literal removal and only affect captures', () => {
    const trimmed = { findRegex: '/<([^>]*)>/g', replaceString: '[$1]', trimStrings: ['{{user}}', '{{char}}'] };
    assert.equal(run('<AsterAriaTail> <AriaOnly>', trimmed, { macroValues: VALUES }).text, '[Tail] [Only]');
    assert.equal(run('<AsterAriaTail>', trimmed).text, '[AsterAriaTail]');
    const literal = { findRegex: '/<([^>]*)>/', replaceString: '{{user}}[$1]{{user}}', trimStrings: ['{{user}}'] };
    assert.equal(run('<AsterX>', literal, { macroValues: VALUES }).text, 'Aster[X]Aster');
    const whole = { findRegex: '/(Aster)(X)/', replaceString: '[{{match}}|$1|$2]', trimStrings: ['{{user}}'] };
    assert.equal(run('AsterX', whole, { macroValues: VALUES }).text, '[X||X]');
  });

  await test('unknown, dynamic and setter macros stay literal; nothing is executed or re-scanned', () => {
    const template = '{{random::a::b}}|{{roll::1d20}}|{{time}}|{{pick::x::y}}|{{getvar::x}}|{{setvar::x::1}}|{{getglobalvar::g}}|{{setglobalvar::g::2}}|{{incvar::n}}|{{7*7}}|{{if scenario}}yes{{else}}no{{/if}}|{{unknown}}|{{constructor}}|{{__proto__}}|{{toString}}|{{hasOwnProperty}}';
    assert.equal(run('a', { findRegex: '/^a$/', replaceString: template }, { macroValues: VALUES }).text, template);
    assert.equal(run('{{setvar::x::1}}', { findRegex: '/{{setvar::x::1}}/', replaceString: 'X', substituteRegex: 1 }, { macroValues: VALUES }).text, 'X');
    assert.equal(run('{{getvar::x}}', { findRegex: '/^{{getvar::x}}$/', replaceString: 'Y', substituteRegex: 1 }, { macroValues: VALUES }).text, 'Y');
    // Values are single-pass: a value containing macro syntax is not expanded again.
    assert.equal(run('x', { findRegex: '/x/', replaceString: '{{char}}' }, { macroValues: { char: '{{user}}', user: 'Aster' } }).text, '{{user}}');
    const codeLike = '${process.exit(1)} `code` <script>alert(1)</script> (x)=>x';
    assert.equal(run('x', { findRegex: '/x/', replaceString: '{{char}}' }, { macroValues: { char: codeLike } }).text, codeLike);
    assert.equal(run('x', { findRegex: '/x/', replaceString: '{{char}}|{{user}}' }, { macroValues: { char: 123, user: null } }).text, '{{char}}|{{user}}');
  });

  await test('macro names are case-insensitive with optional whitespace; newline/space/noop are pure builtins', () => {
    const template = '{{ CHAR }}|{{User}}|{{ persona }}|{{charversion}}|{{creatornotes}}|a{{newline}}b{{space}}c{{noop}}d|{{ match }}';
    const out = run('x', { findRegex: '/x/', replaceString: template }, { macroValues: VALUES }).text;
    assert.equal(out, 'Aria|Aster|Wandering archivist|1.4|Synthetic notes|a\nb cd|{{ match }}');
    assert.equal(run('x', { findRegex: '/x/', replaceString: '{{Char}}' }, { macroValues: { Char: 'K' } }).text, 'K');
  });

  await test('substituteRegex coercion follows ST: only numeric 1 and 2 expand, unknown is raw', () => {
    const base = { findRegex: '/^{{char}}$/', replaceString: 'X' };
    const cases = [[0, 'Abc'], [1, 'X'], [2, 'Abc'], ['0', 'Abc'], ['1', 'X'], ['2', 'Abc'], [1.0, 'X'], [99, 'Abc'], [-1, 'Abc'], [true, 'Abc'], ['abc', 'Abc'], ['', 'Abc']];
    for (const [value, expected] of cases) {
      const result = run('Abc', { ...base, substituteRegex: value }, { macroValues: { char: 'A.c' } });
      assert.equal(result.text, expected, String(value));
    }
    assert.equal(run('Abc', base, { macroValues: { char: 'A.c' } }).text, 'Abc');
  });

  await test('pattern, replacement and trim expansion respect safety caps atomically', () => {
    const growing = normalize({ findRegex: '/{{char}}/', replaceString: 'X', substituteRegex: 1 });
    assert.throws(
      () => applyRegexRule('x', growing, { maxPatternLength: 12 }, { macroValues: { char: '12345678901234' } }),
      (error) => error.code === 'pattern-too-long',
    );
    const blockedPattern = transformRegexText('x', [growing], { placement: AI, macroValues: { char: '12345678901234' } }, { maxPatternLength: 12 });
    assert.equal(blockedPattern.text, 'x');
    assert.equal(blockedPattern.skipped[0].reason, 'invalid-rule');
    assert.equal(blockedPattern.truncated, true);
    const tooLarge = run('aaa', { findRegex: '/a/g', replaceString: '{{char}}' }, { macroValues: { char: 'longname' } }, { maxOutputLength: 6 });
    assert.equal(tooLarge.text, 'aaa');
    assert.equal(tooLarge.skipped[0].reason, 'output-limit');
    assert.equal(tooLarge.truncated, true);
    // The raw macro token may be longer than the final expanded output.
    assert.equal(run('a', { findRegex: '/a/', replaceString: '{{char}}' }, { macroValues: { char: 'Aria' } }, { maxOutputLength: 4 }).text, 'Aria');
    const trimRule = normalize({ findRegex: '/x(\\w+)/', replaceString: '[$1]', trimStrings: ['{{char}}'] });
    assert.throws(
      () => applyRegexRule('xAAA', trimRule, { maxTrimStringLength: 4 }, { macroValues: { char: 'LongerThanFour' } }),
      (error) => error.code === 'trim-limit',
    );
    const blockedTrim = transformRegexText('xAAA', [trimRule], { placement: AI, macroValues: { char: 'LongerThanFour' } }, { maxTrimStringLength: 4 });
    assert.equal(blockedTrim.text, 'xAAA');
    assert.equal(blockedTrim.truncated, true);
    // An empty expanded pattern is a no-op, matching ST's falsy regexFromString result.
    const empty = run('abc', { findRegex: '{{char}}', replaceString: 'X', substituteRegex: 1 }, { macroValues: { char: '' } });
    assert.equal(empty.text, 'abc');
    assert.deepEqual(empty.applied, []);
    assert.equal(empty.truncated, false);
  });

  await test('substituteRegex modes require static macro values for eligibility', () => {
    const mode1 = normalize({ id: 'm1', findRegex: '/{{char}}/', replaceString: 'X', substituteRegex: 1 });
    const mode0 = normalize({ id: 'm0', findRegex: '/a/', replaceString: 'X' });
    const skipped = selectRegexRules([mode1, mode0], { placement: AI });
    assert.deepEqual(skipped.eligible.map((rule) => rule.id), ['m0']);
    assert.equal(skipped.skipped[0].reason, 'unsupported-substitute-regex');
    const enabled = selectRegexRules([mode1, mode0], { placement: AI, macroValues: {} });
    assert.deepEqual(enabled.eligible.map((rule) => rule.id), ['m1', 'm0']);
    const noMacro = run('Aria', { id: 'm1', findRegex: '/{{char}}/', replaceString: 'X', substituteRegex: 1 });
    assert.equal(noMacro.text, 'Aria');
    assert.equal(noMacro.skipped[0].reason, 'unsupported-substitute-regex');
    assert.equal(noMacro.truncated, false);
    // Direct calls without values keep the legacy explicit error.
    assert.throws(() => applyRegexRule('Aria', mode1), (error) => error.code === 'unsupported-substitute-regex');
  });

  await test('worker path carries static macroValues and matches the pure pipeline', async () => {
    const rawRules = [
      { id: 'w2', scriptName: 'w2', findRegex: '/^{{char}}+/', replaceString: '{{char}}!', placement: [AI], substituteRegex: 2 },
      { id: 'w1', scriptName: 'w1', findRegex: '/{{char}}/g', replaceString: '[{{user}}]', placement: [AI], substituteRegex: 1 },
      { id: 'w3', scriptName: 'w3', findRegex: '/(\\{\\{\\w+\\}\\})/', replaceString: '<$1>', placement: [AI] },
    ];
    const normalized = normalizeRegexRules(rawRules);
    assert.deepEqual(normalized.rejected, []);
    const text = 'Aria {{char}} Aria';
    const context = { placement: AI, macroValues: VALUES };
    const pure = transformRegexText(text, normalized.rules, context);
    assert.equal(pure.text, '[Aster]! <Aria> [Aster]');
    const threaded = threadedFactory(workerUrl);
    const viaWorker = await transformRegexTextInWorker(text, normalized.rules, context, { workerFactory: threaded.factory });
    assert.equal(viaWorker.text, pure.text);
    assert.deepEqual(viaWorker.applied, pure.applied);
    assert.deepEqual(viaWorker.skipped, pure.skipped);
    assert.equal(viaWorker.truncated, pure.truncated);
    assert.ok(threaded.created >= 1);
    assert.equal(threaded.terminated, threaded.created);
    // Without macroValues the main thread never schedules substituteRegex rules (legacy skip preserved).
    const noValues = threadedFactory(workerUrl);
    const substituteOnly = normalized.rules.filter((rule) => rule.substituteRegex !== 0);
    const skipped = await transformRegexTextInWorker('Aria', substituteOnly, { placement: AI }, { workerFactory: noValues.factory });
    assert.equal(skipped.text, 'Aria');
    assert.deepEqual(skipped.skipped.map((entry) => entry.reason), ['unsupported-substitute-regex', 'unsupported-substitute-regex']);
    assert.equal(noValues.created, 0);
  });
} finally {
  await rm(tempDir, { recursive: true, force: true });
}

const failed = results.filter((result) => !result.ok);
console.log(`\n${results.length - failed.length}/${results.length} ST substituteRegex tests passed.`);
if (failed.length > 0) {
  for (const result of failed) console.error(`FAILED: ${result.name}`);
  process.exitCode = 1;
}
