import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { rolldown } from 'rolldown';

// Synthetic rules only. The local TypeScript and worker entries are bundled with the installed rolldown.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tempDir = await mkdtemp(path.join(os.tmpdir(), 'lin-tavern-st-regex-'));

async function bundle(entry, outfile) {
  const bundle = await rolldown({ input: path.join(root, entry) });
  try {
    await bundle.write({ file: outfile, format: 'esm' });
  } finally {
    await bundle.close();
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
    worker.on('message', (data) => {
      for (const listener of [...messageListeners]) listener(data);
    });
    worker.on('error', (error) => {
      for (const listener of [...errorListeners]) listener(error);
    });
    worker.on('messageerror', (error) => {
      for (const listener of [...errorListeners]) listener(error);
    });
    worker.on('exit', (code) => {
      if (code !== 0 && !intentionallyStopped) {
        for (const listener of [...errorListeners]) listener(new Error(`Worker exited with code ${code}`));
      }
    });
    return {
      postMessage: (message) => worker.postMessage(message),
      terminate: () => {
        intentionallyStopped = true;
        terminated++;
        return worker.terminate();
      },
      subscribe: (onMessage, onError) => {
        messageListeners.add(onMessage);
        errorListeners.add(onError);
        return () => {
          messageListeners.delete(onMessage);
          errorListeners.delete(onError);
        };
      },
    };
  };
  return {
    factory,
    get created() { return created; },
    get terminated() { return terminated; },
  };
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
  // The shipped worker targets a browser DedicatedWorkerGlobalScope; this tiny shim exposes Node's parentPort through that shape.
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
  ST_REGEX_LIMITS,
  ST_REGEX_PLACEMENT,
  compileRegexLiteral,
  normalizeRegexRule,
  normalizeRegexRules,
  parseRegexLiteral,
  selectRegexRules,
  transformRegexText,
  transformRegexTextInWorker,
} = engine;

function normalize(raw, index = 0, limits) {
  const result = normalizeRegexRule(raw, index, limits);
  assert.equal(result.ok, true, result.ok ? '' : `${result.error.code}: ${result.error.message}`);
  return result.rule;
}

function normalizeAll(raws, limits) {
  const result = normalizeRegexRules(raws, limits);
  assert.deepEqual(result.rejected, []);
  return result.rules;
}

function run(text, raw, context = { placement: ST_REGEX_PLACEMENT.AI_OUTPUT }, limits = {}) {
  return transformRegexText(text, [normalize({ placement: [ST_REGEX_PLACEMENT.AI_OUTPUT], ...raw })], context, limits);
}

function replaced(text, raw, context, limits) {
  return run(text, raw, context, limits).text;
}

function simple(id, overrides = {}) {
  return {
    id,
    scriptName: id,
    findRegex: 'x',
    replaceString: 'X',
    placement: [ST_REGEX_PLACEMENT.AI_OUTPUT],
    ...overrides,
  };
}

try {
  await test('canonical normalization, defaults and pure data copies', () => {
    const raw = {
      id: '  rule-7 ',
      scriptName: '  Synthetic rename ',
      findRegex: '/x/g',
      replaceString: '[$&]',
      trimStrings: ['-', '', '--'],
      placement: [2, 2],
      markdownOnly: true,
      promptOnly: false,
      runOnEdit: true,
      minDepth: '1',
      maxDepth: 3,
      substituteRegex: '2',
      disabled: true,
      unknownField: 'ignored',
    };
    const snapshot = structuredClone(raw);
    const rule = normalize(raw, 5);
    assert.deepEqual(raw, snapshot);
    assert.deepEqual(rule, {
      id: 'rule-7',
      name: 'Synthetic rename',
      sourceIndex: 5,
      findRegex: '/x/g',
      replaceString: '[$&]',
      trimStrings: ['-', '--'],
      placement: [2],
      markdownOnly: true,
      promptOnly: false,
      runOnEdit: true,
      minDepth: 1,
      maxDepth: 3,
      substituteRegex: 2,
      disabled: true,
    });
    raw.trimStrings.push('mutated');
    raw.placement.push(1);
    assert.deepEqual(rule.trimStrings, ['-', '--']);
    assert.deepEqual(rule.placement, [2]);

    const fallback = normalize({ findRegex: 'a', replaceString: 'A', scriptName: '  ', name: 'Alt' }, 3);
    assert.equal(fallback.id, 'st-regex-3');
    assert.equal(fallback.name, 'Alt');
    assert.equal(fallback.sourceIndex, 3);
    assert.equal(fallback.replaceString, 'A');
    assert.equal(fallback.substituteRegex, 0);
    assert.deepEqual(fallback.trimStrings, []);
    assert.deepEqual(fallback.placement, []);
    assert.equal(fallback.minDepth, null);
    assert.equal(fallback.maxDepth, null);
    const unnamed = normalize({ findRegex: 'a', placement: [2] }, 4);
    assert.equal(unnamed.id, 'st-regex-4');
    assert.equal(unnamed.name, 'st-regex-4');
    assert.equal(unnamed.replaceString, '');
    const truthy = normalize({ findRegex: 'a', placement: [2], markdownOnly: 1, promptOnly: 'yes', runOnEdit: {}, disabled: 'false' });
    assert.equal(truthy.markdownOnly, true);
    assert.equal(truthy.promptOnly, true);
    assert.equal(truthy.runOnEdit, true);
    assert.equal(truthy.disabled, true);
  });

  await test('batch normalization preserves source indexes and reports rejected rules', () => {
    const batch = normalizeRegexRules([
      { id: 'first', findRegex: 'a', replaceString: 'A', placement: [2] },
      { id: 'broken', findRegex: '/a(/', replaceString: 'A', placement: [2] },
      { id: 'third', findRegex: '/b/i', replaceString: 'B', placement: [1] },
    ]);
    assert.deepEqual(batch.rules.map((rule) => [rule.id, rule.sourceIndex]), [['first', 0], ['third', 2]]);
    assert.equal(batch.rejected.length, 1);
    assert.equal(batch.rejected[0].sourceIndex, 1);
    assert.equal(batch.rejected[0].code, 'invalid-pattern');
  });

  await test('literal parsing follows the authoritative ST capture order and flag whitelist', () => {
    assert.equal(engine.ST_REGEX_FLAGS, 'gmixXsuUAJ');
    assert.deepEqual(parseRegexLiteral('/a/gi'), { pattern: 'a', flags: 'gi', fallback: false });
    assert.deepEqual(parseRegexLiteral('/a/'), { pattern: 'a', flags: '', fallback: false });
    assert.deepEqual(parseRegexLiteral('a/b'), { pattern: 'a/b', flags: '', fallback: false });
    assert.deepEqual(parseRegexLiteral('a'), { pattern: 'a', flags: '', fallback: false });
    assert.deepEqual(parseRegexLiteral('/a\\/b/gi'), { pattern: 'a\\/b', flags: 'gi', fallback: false });
    assert.deepEqual(parseRegexLiteral('/abc'), { pattern: '/abc', flags: '', fallback: false });
    assert.deepEqual(parseRegexLiteral('/'), { pattern: '/', flags: '', fallback: false });
    // The upstream capture is unanchored: trailing non-letter input after a complete literal is not part of the match.
    assert.deepEqual(parseRegexLiteral('/a/g1'), { pattern: 'a', flags: 'g', fallback: false });
    assert.deepEqual(parseRegexLiteral('/a/1g'), { pattern: 'a', flags: '', fallback: false });
    assert.deepEqual(parseRegexLiteral('//g'), { pattern: '//g', flags: '', fallback: false });
    for (const flag of 'gimsu') {
      assert.doesNotThrow(() => compileRegexLiteral(`/a/${flag}`), `native flag ${flag}`);
    }
    for (const flag of 'xXUAJ') {
      assert.throws(() => compileRegexLiteral(`/a/${flag}`), (error) => error.code === 'invalid-pattern', `unusable legacy flag ${flag}`);
    }
  });

  await test('invalid or duplicate flags fall back to compiling the whole input without flags', () => {
    for (const raw of ['/a/z', '/a/gg', '/a/uv', '/a/d', '/a/y', '/a/ii', '/a/gY']) {
      assert.deepEqual(parseRegexLiteral(raw), { pattern: raw, flags: '', fallback: true }, raw);
    }
    const compiled = compileRegexLiteral('/a/z');
    assert.equal(compiled.flags, '');
    assert.equal(compiled.test('x /a/z y'), true);
    assert.equal(compiled.test('a'), false);
    assert.equal(replaced('x /a/z y', { findRegex: '/a/z', replaceString: 'hit' }), 'x hit y');
    assert.equal(replaced('x /a/gg y', { findRegex: '/a/gg', replaceString: 'hit' }), 'x hit y');
    assert.equal(replaced('x /a/d y', { findRegex: '/a/d', replaceString: 'hit' }), 'x hit y');
    assert.equal(replaced('x /a/y y', { findRegex: '/a/y', replaceString: 'hit' }), 'x hit y');
    assert.equal(replaced('x /A/Y y', { findRegex: '/a/y', replaceString: 'hit' }), 'x /A/Y y');
    assert.equal(replaced('x /a/z /a/z', { findRegex: '/a/z', replaceString: 'hit' }), 'x hit /a/z');
  });

  await test('global and case-insensitive flags, with no implicit global flag', () => {
    const globalRule = run('Cat cat CAT', { findRegex: '/cat/gi', replaceString: 'fox' });
    assert.equal(globalRule.text, 'fox fox fox');
    assert.equal(globalRule.applied[0].replacements, 3);
    assert.equal(replaced('Cat cat CAT', { findRegex: 'cat', replaceString: 'fox' }), 'Cat fox CAT');
    assert.equal(replaced('cat cat CAT', { findRegex: 'cat', replaceString: 'fox' }), 'fox cat CAT');
    assert.equal(replaced('CAT cat', { findRegex: '/cat/i', replaceString: 'fox' }), 'fox cat');
    assert.equal(replaced('aa', { findRegex: '/a/', replaceString: 'b' }), 'ba');
    assert.equal(replaced('aa', { findRegex: '/a/g', replaceString: 'b' }), 'bb');
  });

  await test('native multiline, dotAll and unicode flags keep their semantics', () => {
    assert.equal(replaced('x\nx', { findRegex: '/^x/gm', replaceString: 'Y' }), 'Y\nY');
    assert.equal(replaced('a\nb', { findRegex: '/a.b/s', replaceString: 'Z' }), 'Z');
    assert.equal(replaced('a\nb', { findRegex: '/a.b/', replaceString: 'Z' }), 'a\nb');
    assert.equal(replaced('😀', { findRegex: '/^.$/u', replaceString: 'face' }), 'face');
    assert.equal(replaced('😀', { findRegex: '/^.$/', replaceString: 'face' }), '😀');
    assert.equal(replaced('a\nb\nc', { findRegex: '/^[a-c]$/gm', replaceString: 'Y' }), 'Y\nY\nY');
  });

  await test('nested numbered and named captures, $0 and case-insensitive {{match}}', () => {
    const text = replaced('abcd abc', {
      findRegex: '/(a(b(c)))(?<named>d)?/g',
      replaceString: '[$1|$2|$3|$<named>|$&|{{MATCH}}]',
    });
    assert.equal(text, '[abc|bc|c|d|$&|abcd] [abc|bc|c||$&|abc]');
    assert.equal(
      replaced('a', { findRegex: '/(a)/', replaceString: '[$0][$1][$2][$<missing>][$x][$][$<open][$&]' }),
      '[a][a][][][$x][$][$<open][$&]',
    );
    assert.equal(replaced('a', { findRegex: '/(a)/', replaceString: '$10' }), '');
    assert.equal(replaced('a', { findRegex: '/(a)/', replaceString: '$01' }), 'a');
  });

  await test('replacement values are inserted once and other JS shorthands stay literal', () => {
    const capture = '$& {{match}} $1 $<named> $$';
    const result = run(capture, { findRegex: '/^(.+)$/s', replaceString: '<$1>' });
    assert.equal(result.text, `<${capture}>`);
    assert.equal(result.applied[0].replacements, 1);
    assert.equal(replaced('x', { findRegex: '/x/', replaceString: '{{match}}/$&/$1/$$/$`/$\'' }), "x/$&//$$/$`/$'");
    assert.equal(replaced('a', { findRegex: '/(a)/', replaceString: '$$1' }), '$a');
    assert.equal(replaced('x', { findRegex: 'x', replaceString: '{{other}} and {{user}}' }), '{{other}} and {{user}}');
  });

  await test('trimStrings are literal, ordered and applied only to match/capture substitutions per ST', () => {
    assert.equal(
      replaced('foobar', {
        findRegex: '/(foo)(bar)/',
        replaceString: '$1-$2-$&-literal-o',
        trimStrings: ['o', 'a'],
      }),
      'f-br-$&-literal-o',
    );
    assert.equal(replaced('apple', { findRegex: 'apple', replaceString: '**{{match}}**', trimStrings: ['le'] }), '**app**');
    assert.equal(replaced('abc', { findRegex: '/(abc)/', replaceString: '$1', trimStrings: ['ab', 'bc'] }), 'c');
    assert.equal(replaced('abc', { findRegex: '/(abc)/', replaceString: '$1', trimStrings: ['bc', 'ab'] }), 'a');
    assert.equal(replaced('x', { findRegex: 'x', replaceString: 'AA', trimStrings: ['A'] }), 'AA');
    assert.equal(replaced('abc', { findRegex: 'abc', replaceString: '$0', trimStrings: ['a.c'] }), 'abc');
    assert.equal(replaced('abc', { findRegex: 'abc', replaceString: '$&', trimStrings: ['abc'] }), '$&');
    assert.equal(replaced('a-a', { findRegex: 'a-a', replaceString: '$0', trimStrings: ['a', '-'] }), '');
  });

  await test('invalid, oversized and unsupported rule data is rejected without evaluation', () => {
    const invalidCases = [
      [{ findRegex: '/a(/' }, 'invalid-pattern'],
      [{ findRegex: '/a/x' }, 'invalid-pattern'],
      [{ findRegex: '/a/X' }, 'invalid-pattern'],
      [{ findRegex: '/a/U' }, 'invalid-pattern'],
      [{ findRegex: '/a/A' }, 'invalid-pattern'],
      [{ findRegex: '/a/J' }, 'invalid-pattern'],
      [{ findRegex: '/[/' }, 'invalid-pattern'],
      [{ findRegex: '' }, 'empty-pattern'],
      [{ findRegex: 123 }, 'invalid-find-regex'],
      [{}, 'invalid-find-regex'],
      [null, 'not-an-object'],
      [[], 'not-an-object'],
      [{ findRegex: 'a', replaceString: 123 }, 'invalid-replacement'],
      [{ findRegex: 'a', trimStrings: 'a' }, 'invalid-trim-strings'],
      [{ findRegex: 'a', trimStrings: [1] }, 'invalid-trim-strings'],
      [{ findRegex: 'a', placement: [2, '1'] }, 'invalid-placement'],
    ];
    for (const [raw, expected] of invalidCases) {
      const result = normalizeRegexRule(raw);
      assert.equal(result.ok, false, `${expected}: ${JSON.stringify(raw)}`);
      assert.equal(result.error.code, expected, `${expected}: ${JSON.stringify(raw)}`);
    }
    const longPattern = normalizeRegexRule({ findRegex: 'a'.repeat(ST_REGEX_LIMITS.maxPatternLength + 1) });
    assert.equal(longPattern.ok, false);
    assert.equal(longPattern.error.code, 'pattern-too-long');
    const longReplacement = normalizeRegexRule({ findRegex: 'a', replaceString: 'x'.repeat(ST_REGEX_LIMITS.maxReplacementLength + 1) });
    assert.equal(longReplacement.ok, false);
    assert.equal(longReplacement.error.code, 'replacement-too-long');
    const manyTrims = normalizeRegexRule({ findRegex: 'a', trimStrings: Array(ST_REGEX_LIMITS.maxTrimStrings + 1).fill('a') });
    assert.equal(manyTrims.ok, false);
    assert.equal(manyTrims.error.code, 'trim-limit');
    const longTrim = normalizeRegexRule({ findRegex: 'a', trimStrings: ['x'.repeat(ST_REGEX_LIMITS.maxTrimStringLength + 1)] });
    assert.equal(longTrim.ok, false);
    assert.equal(longTrim.error.code, 'trim-limit');
    const unusableBounds = normalize({ findRegex: 'a', placement: [2], minDepth: 'soon', maxDepth: Number.NaN });
    assert.equal(unusableBounds.minDepth, null);
    assert.equal(unusableBounds.maxDepth, null);
  });

  await test('function replacements, functions in metadata and accessors are detected without calling them', () => {
    let functionCalls = 0;
    let getterReads = 0;
    const replacement = () => {
      functionCalls++;
      return 'owned';
    };
    const direct = normalizeRegexRule({ findRegex: 'a', replaceString: replacement, placement: [2] });
    assert.equal(direct.ok, false);
    assert.equal(direct.error.code, 'executable-value');
    assert.equal(functionCalls, 0);

    const nested = normalizeRegexRule({ findRegex: 'a', placement: [2], metadata: { hook() { functionCalls++; } } });
    assert.equal(nested.ok, false);
    assert.equal(nested.error.code, 'executable-value');
    assert.equal(functionCalls, 0);

    const accessor = { findRegex: 'a', placement: [2] };
    Object.defineProperty(accessor, 'replaceString', {
      enumerable: true,
      get() {
        getterReads++;
        return 'read';
      },
    });
    const accessorResult = normalizeRegexRule(accessor);
    assert.equal(accessorResult.ok, false);
    assert.equal(accessorResult.error.code, 'executable-value');
    assert.equal(getterReads, 0);
  });

  await test('HTML and script-looking replacement text stays ordinary plain text', () => {
    const payload = '<img src=x onerror="alert(1)"><script>alert(1)</script>&amp;';
    const result = run('plain', { findRegex: '/plain/g', replaceString: payload });
    assert.equal(result.text, payload);
    assert.equal(typeof result.text, 'string');
    assert.equal(replaced('<b>x</b>', { findRegex: '/<b>(x)<\\/b>/', replaceString: '$1' }), 'x');
  });

  await test('placement selection uses ST ids, keeps order and reports each skip reason', () => {
    assert.deepEqual(ST_REGEX_PLACEMENT, {
      MD_DISPLAY: 0,
      USER_INPUT: 1,
      AI_OUTPUT: 2,
      SLASH_COMMAND: 3,
      WORLD_INFO: 5,
      REASONING: 6,
    });
    const rules = normalizeAll([
      simple('assistant', { placement: [2] }),
      simple('user', { placement: [1] }),
      simple('both', { placement: [1, 2] }),
      simple('disabled', { placement: [2], disabled: true }),
      simple('unplaced', { placement: [] }),
      simple('slash-reasoning', { placement: [3, 6] }),
      { findRegex: 'x', replaceString: 'X' },
    ]);
    const assistant = selectRegexRules(rules, { placement: ST_REGEX_PLACEMENT.AI_OUTPUT });
    assert.deepEqual(assistant.eligible.map((rule) => rule.id), ['assistant', 'both']);
    assert.deepEqual(assistant.eligibleIndexes, [0, 2]);
    assert.deepEqual(assistant.skipped.map((rule) => [rule.id, rule.reason]), [
      ['user', 'placement-mismatch'],
      ['disabled', 'disabled'],
      ['unplaced', 'no-placement'],
      ['slash-reasoning', 'placement-mismatch'],
      ['st-regex-6', 'no-placement'],
    ]);
    assert.equal(assistant.skipped.find((rule) => rule.id === 'user').index, 1);
    assert.equal(assistant.skipped.find((rule) => rule.id === 'user').sourceIndex, 1);
    const user = selectRegexRules(rules, { placement: ST_REGEX_PLACEMENT.USER_INPUT });
    assert.deepEqual(user.eligible.map((rule) => rule.id), ['user', 'both']);
    assert.equal(selectRegexRules(rules, {}).eligible.length, 0);
  });

  await test('minDepth and maxDepth are inclusive and ignore undefined depth or -1 sentinels', () => {
    function eligibleAt(depth, overrides = {}, placement = 2) {
      const rule = normalize(simple('depth', { minDepth: 1, maxDepth: 3, ...overrides }));
      const context = { placement };
      if (depth !== undefined) context.depth = depth;
      return selectRegexRules([rule], context);
    }
    assert.equal(eligibleAt(0).skipped[0].reason, 'depth-too-shallow');
    assert.equal(eligibleAt(1).eligible.length, 1);
    assert.equal(eligibleAt(3).eligible.length, 1);
    assert.equal(eligibleAt(4).skipped[0].reason, 'depth-too-deep');
    assert.equal(eligibleAt(undefined).eligible.length, 1);
    assert.equal(eligibleAt(0, { minDepth: 0, maxDepth: 0 }).eligible.length, 1);
    assert.equal(eligibleAt(1, { minDepth: 0, maxDepth: 0 }).skipped[0].reason, 'depth-too-deep');
    assert.equal(eligibleAt(0, { minDepth: -1, maxDepth: -1 }).eligible.length, 1);
    assert.equal(eligibleAt(undefined, { minDepth: null, maxDepth: null }).eligible.length, 1);
    assert.equal(eligibleAt(0, { minDepth: null, maxDepth: 2 }).eligible.length, 1);
    // ST applies the window whenever its caller supplies a numeric depth, including user-role prompt history.
    assert.equal(eligibleAt(0, { minDepth: 1, maxDepth: 3, placement: [1] }, ST_REGEX_PLACEMENT.USER_INPUT).skipped[0].reason, 'depth-too-shallow');
    assert.equal(eligibleAt(1, { minDepth: 1, maxDepth: 3, placement: [1] }, ST_REGEX_PLACEMENT.USER_INPUT).eligible.length, 1);
    const blockedAtZero = run('xa', { findRegex: 'x', replaceString: 'X', minDepth: 1, placement: [2] }, { placement: 2, depth: 0 });
    assert.equal(blockedAtZero.text, 'xa');
    assert.equal(blockedAtZero.skipped[0].reason, 'depth-too-shallow');
  });

  await test('markdownOnly/promptOnly matrix matches ST, including both flags in either context', () => {
    const rules = normalizeAll([
      simple('default'),
      simple('display', { markdownOnly: true }),
      simple('prompt', { promptOnly: true }),
      simple('both', { markdownOnly: true, promptOnly: true }),
    ]);
    const eligibleIds = (context) => selectRegexRules(rules, { placement: 2, ...context }).eligible.map((rule) => rule.id);
    assert.deepEqual(eligibleIds({}), ['default']);
    assert.deepEqual(eligibleIds({ isMarkdown: true }), ['display', 'both']);
    assert.deepEqual(eligibleIds({ isPrompt: true }), ['prompt', 'both']);
    assert.deepEqual(eligibleIds({ isMarkdown: true, isPrompt: true }), ['display', 'prompt', 'both']);
    assert.equal(selectRegexRules(rules, { placement: 2, isMarkdown: true }).skipped.find((rule) => rule.id === 'default').reason, 'context-mismatch');
  });

  await test('runOnEdit gates edits only and apply is faithful without edit context', () => {
    const rules = normalizeAll([
      simple('not-on-edit', { replaceString: 'N' }),
      simple('on-edit', { runOnEdit: true, replaceString: 'E' }),
      simple('omitted', { replaceString: 'O' }),
    ]);
    const editing = selectRegexRules(rules, { placement: 2, isEdit: true });
    assert.deepEqual(editing.eligible.map((rule) => rule.id), ['on-edit']);
    assert.deepEqual(editing.skipped.map((rule) => [rule.id, rule.reason]), [
      ['not-on-edit', 'run-on-edit-disabled'],
      ['omitted', 'run-on-edit-disabled'],
    ]);
    assert.deepEqual(selectRegexRules(rules, { placement: 2, isEdit: false }).eligible.map((rule) => rule.id), ['not-on-edit', 'on-edit', 'omitted']);
    assert.deepEqual(selectRegexRules(rules, { placement: 2 }).eligible.map((rule) => rule.id), ['not-on-edit', 'on-edit', 'omitted']);
  });

  await test('substituteRegex is canonicalized but macro-dependent find patterns are not run', () => {
    assert.equal(normalize({ findRegex: 'a', substituteRegex: 1 }).substituteRegex, 1);
    assert.equal(normalize({ findRegex: 'a', substituteRegex: 2 }).substituteRegex, 2);
    assert.equal(normalize({ findRegex: 'a', substituteRegex: 99 }).substituteRegex, 0);
    const result = run('alpha', { findRegex: '/a/', replaceString: 'X', substituteRegex: 1 });
    assert.equal(result.text, 'alpha');
    assert.equal(result.skipped[0].reason, 'unsupported-substitute-regex');
    assert.equal(result.truncated, false);
  });

  await test('pure pipeline chains eligible rules in order and leaves its input untouched', () => {
    const raw = [
      { id: 'a-to-b', findRegex: '/a/g', replaceString: 'b', placement: [2] },
      { id: 'disabled', findRegex: '/b/g', replaceString: '!', placement: [2], disabled: true },
      { id: 'b-to-c', findRegex: '/b/g', replaceString: 'c', placement: [2] },
      { id: 'nothing', findRegex: '/z/g', replaceString: 'c', placement: [2] },
    ];
    const snapshot = structuredClone(raw);
    const rules = normalizeAll(raw);
    const input = { value: 'a' };
    const result = transformRegexText(input.value, rules, { placement: 2 });
    assert.deepEqual(result, {
      text: 'c',
      applied: [
        { index: 0, id: 'a-to-b', name: 'a-to-b', sourceIndex: 0, replacements: 1 },
        { index: 2, id: 'b-to-c', name: 'b-to-c', sourceIndex: 2, replacements: 1 },
      ],
      skipped: [{ index: 1, id: 'disabled', name: 'disabled', sourceIndex: 1, reason: 'disabled', message: 'Rule is disabled.' }],
      truncated: false,
    });
    assert.equal(input.value, 'a');
    assert.deepEqual(raw, snapshot);
    const sameRule = normalize(simple('same', { findRegex: 'x', replaceString: 'x', placement: [2] }));
    const twice = transformRegexText('x', [sameRule, sameRule], { placement: 2 });
    assert.deepEqual(twice.applied.map((entry) => entry.index), [0, 1]);
  });

  await test('match and output limits are hard caps and rules are applied atomically', () => {
    const exactMatches = run('aaaa', { findRegex: '/a/g', replaceString: 'b' }, undefined, { maxMatchesPerRule: 4 });
    assert.equal(exactMatches.text, 'bbbb');
    assert.equal(exactMatches.applied[0].replacements, 4);
    const tooMany = run('aaaaa', { findRegex: '/a/g', replaceString: 'b' }, undefined, { maxMatchesPerRule: 4 });
    assert.equal(tooMany.text, 'aaaaa');
    assert.equal(tooMany.skipped[0].reason, 'match-limit');
    assert.equal(tooMany.truncated, true);
    const exactOutput = run('aa', { findRegex: '/a/g', replaceString: 'xx' }, undefined, { maxOutputLength: 4 });
    assert.equal(exactOutput.text, 'xxxx');
    const tooLarge = run('aa', { findRegex: '/a/g', replaceString: 'xx' }, undefined, { maxOutputLength: 3 });
    assert.equal(tooLarge.text, 'aa');
    assert.equal(tooLarge.skipped[0].reason, 'output-limit');
    assert.equal(tooLarge.truncated, true);
    const zeroWidth = run('ab', { findRegex: '/(?:)/g', replaceString: '-' }, undefined, { maxMatchesPerRule: 3 });
    assert.equal(zeroWidth.text, '-a-b-');
    const zeroWidthCapped = run('ab', { findRegex: '/(?:)/g', replaceString: '-' }, undefined, { maxMatchesPerRule: 2 });
    assert.equal(zeroWidthCapped.text, 'ab');
    assert.equal(zeroWidthCapped.skipped[0].reason, 'match-limit');
  });

  await test('real worker_threads adapter matches the pure pipeline and terminates its worker', async () => {
    const raw = [
      simple('case-fold', { findRegex: '/cat/gi', replaceString: 'fox' }),
      simple('named-capture', { findRegex: '/(?<word>fox)/g', replaceString: '[$<word>|$&|{{match}}]', trimStrings: ['o'] }),
      simple('display-only', { findRegex: '/fox/', replaceString: 'SHOULD_NOT_RUN', markdownOnly: true }),
    ];
    const rules = normalizeAll(raw);
    const snapshot = structuredClone(raw);
    const tracked = threadedFactory(workerUrl);
    const result = await transformRegexTextInWorker('CAT cat fox', rules, { placement: 2 }, {
      workerFactory: tracked.factory,
      limits: { ruleTimeoutMs: 5000 },
    });
    const expected = transformRegexText('CAT cat fox', rules, { placement: 2 });
    assert.deepEqual(result, expected);
    assert.equal(result.text, '[fx|$&|fx] [fx|$&|fx] [fx|$&|fx]');
    assert.equal(result.applied[0].replacements, 2);
    assert.equal(result.applied[1].replacements, 3);
    assert.deepEqual(result.applied.map((entry) => entry.id), ['case-fold', 'named-capture']);
    assert.equal(result.skipped[0].reason, 'context-mismatch');
    assert.equal(tracked.created, 1);
    assert.equal(tracked.terminated, 1);
    assert.deepEqual(raw, snapshot);
  });

  await test('display-only worker output is returned without changing raw storage or normal-mode text', async () => {
    const raw = [{ id: 'synthetic-bold', scriptName: 'Synthetic bold', findRegex: 'apple', replaceString: '**{{match}}**', placement: [2], markdownOnly: true }];
    const snapshot = structuredClone(raw);
    const rules = normalizeAll(raw);
    const tracked = threadedFactory(workerUrl);
    const display = await transformRegexTextInWorker('apple', rules, { placement: 2, isMarkdown: true }, {
      workerFactory: tracked.factory,
      limits: { ruleTimeoutMs: 5000 },
    });
    assert.equal(display.text, '**apple**');
    assert.equal(display.applied[0].id, 'synthetic-bold');
    assert.equal(display.applied[0].name, 'Synthetic bold');
    assert.deepEqual(raw, snapshot);
    const normal = transformRegexText('apple', rules, { placement: 2 });
    assert.equal(normal.text, 'apple');
    assert.equal(normal.applied.length, 0);
    assert.equal(normal.skipped[0].reason, 'context-mismatch');
  });

  await test('oversized input is rejected before creating a worker', async () => {
    const rule = normalize(simple('a-to-b', { findRegex: '/a/g', replaceString: 'b' }));
    const text = 'a'.repeat(11);
    let factoryCalls = 0;
    const result = await transformRegexTextInWorker(text, [rule], { placement: 2 }, {
      limits: { maxInputLength: 10 },
      workerFactory: () => {
        factoryCalls++;
        throw new Error('oversized input must not start a worker');
      },
    });
    assert.equal(factoryCalls, 0);
    assert.equal(result.text, text);
    assert.equal(result.truncated, true);
    assert.deepEqual(result.applied, []);
    assert.equal(result.skipped[0].reason, 'input-limit');
    assert.deepEqual(transformRegexText(text, [rule], { placement: 2 }, { maxInputLength: 10 }), result);
  });

  await test('worker reports match/output limits as nonfatal skips and continues with the same worker', async () => {
    const rules = normalizeAll([
      simple('too-many', { findRegex: '/a/g', replaceString: 'b' }),
      simple('too-long', { findRegex: '/a/g', replaceString: 'xxxxx' }),
      simple('safe-after', { findRegex: '/a/', replaceString: 'Q' }),
    ]);
    const tracked = threadedFactory(workerUrl);
    const result = await transformRegexTextInWorker('aaaa', rules, { placement: 2 }, {
      workerFactory: tracked.factory,
      limits: { maxMatchesPerRule: 2, maxOutputLength: 8, ruleTimeoutMs: 5000 },
    });
    assert.equal(result.text, 'Qaaa');
    assert.deepEqual(result.applied.map((entry) => entry.id), ['safe-after']);
    assert.deepEqual(result.skipped.map((entry) => [entry.id, entry.reason]), [
      ['too-many', 'match-limit'],
      ['too-long', 'output-limit'],
    ]);
    assert.equal(result.truncated, true);
    assert.equal(tracked.created, 1);
    assert.equal(tracked.terminated, 1);
  });

  await test('catastrophic backtracking is terminated per rule and the next rule gets a new worker', async () => {
    const input = `${'a'.repeat(40)}! END`;
    const rules = normalizeAll([
      simple('before', { findRegex: '/^/', replaceString: '>' }),
      simple('catastrophic', { findRegex: '/(a+)+$/', replaceString: 'NEVER' }),
      simple('after', { findRegex: '/END$/', replaceString: 'done' }),
    ]);
    const tracked = threadedFactory(workerUrl);
    const started = Date.now();
    const result = await transformRegexTextInWorker(input, rules, { placement: 2 }, {
      workerFactory: tracked.factory,
      limits: { ruleTimeoutMs: 300, maxOutputLength: 200 },
    });
    const elapsed = Date.now() - started;
    assert.equal(result.text, `>${'a'.repeat(40)}! done`);
    assert.deepEqual(result.applied.map((entry) => entry.id), ['before', 'after']);
    assert.equal(result.skipped.length, 1);
    assert.equal(result.skipped[0].id, 'catastrophic');
    assert.equal(result.skipped[0].reason, 'timeout');
    assert.equal(result.truncated, true);
    assert.equal(tracked.created, 2);
    assert.equal(tracked.terminated, 2);
    assert.ok(elapsed < 4000, `timeout handling took ${elapsed} ms`);
  });

  await test('a worker timeout against a silent fake port is still recovered without blocking', async () => {
    let created = 0;
    const terminated = [];
    const factory = () => {
      created++;
      const workerNumber = created;
      let onMessage = () => {};
      return {
        postMessage(message) {
          if (workerNumber === 1) return;
          if (message.rule.id === 'silent') return;
          queueMicrotask(() => onMessage({
            type: 'st-regex/result',
            id: message.id,
            result: { text: message.text.replace('x', 'Y'), replacements: 1 },
          }));
        },
        terminate() { terminated.push(workerNumber); },
        subscribe(nextMessage) { onMessage = nextMessage; return () => {}; },
      };
    };
    const rules = normalizeAll([simple('silent'), simple('recovered', { replaceString: 'Y' })]);
    const result = await transformRegexTextInWorker('x', rules, { placement: 2 }, {
      workerFactory: factory,
      limits: { ruleTimeoutMs: 30 },
    });
    assert.equal(result.text, 'Y');
    assert.deepEqual(result.applied.map((entry) => entry.id), ['recovered']);
    assert.deepEqual(result.skipped.map((entry) => [entry.id, entry.reason]), [['silent', 'timeout']]);
    assert.equal(result.truncated, true);
    assert.equal(created, 2);
    assert.deepEqual(terminated, [1, 2]);
  });

  await test('ineligible-only batches and empty text never spawn a worker', async () => {
    let calls = 0;
    const factory = () => {
      calls++;
      throw new Error('no eligible rules');
    };
    const disabled = normalize(simple('disabled', { disabled: true }));
    const disabledResult = await transformRegexTextInWorker('x', [disabled], { placement: 2 }, { workerFactory: factory });
    assert.equal(disabledResult.text, 'x');
    assert.equal(disabledResult.skipped[0].reason, 'disabled');
    assert.equal(disabledResult.truncated, false);
    const active = normalize(simple('active'));
    const emptyResult = await transformRegexTextInWorker('', [active], { placement: 2 }, { workerFactory: factory });
    assert.equal(emptyResult.text, '');
    assert.deepEqual(emptyResult.applied, []);
    assert.equal(calls, 0);
  });

  await test('eligible rule count is capped and the excess is reported as truncated', () => {
    const rules = normalizeAll([
      simple('one', { replaceString: 'x' }),
      simple('two', { replaceString: 'x' }),
      simple('three', { replaceString: 'x' }),
    ]);
    const result = transformRegexText('x', rules, { placement: 2 }, { maxRules: 2 });
    assert.equal(result.text, 'x');
    assert.deepEqual(result.applied.map((entry) => entry.id), ['one', 'two']);
    assert.equal(result.skipped[0].id, 'three');
    assert.equal(result.skipped[0].reason, 'rule-limit');
    assert.equal(result.truncated, true);
  });
} finally {
  await rm(tempDir, { recursive: true, force: true });
}

const failed = results.filter((result) => !result.ok);
console.log(`\n${results.length - failed.length}/${results.length} ST regex engine tests passed.`);
if (failed.length > 0) {
  for (const result of failed) console.error(`FAILED: ${result.name}`);
  process.exitCode = 1;
}
