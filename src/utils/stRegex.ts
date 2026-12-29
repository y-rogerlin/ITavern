// Browser-safe, data-only subset of SillyTavern regex scripts. Never evaluates code.
export const ST_REGEX_PLACEMENT = {
  MD_DISPLAY: 0,
  USER_INPUT: 1,
  AI_OUTPUT: 2,
  SLASH_COMMAND: 3,
  WORLD_INFO: 5,
  REASONING: 6,
} as const;

export type StRegexPlacement = number;
export const ST_REGEX_FLAGS = 'gmixXsuUAJ';

export interface StRegexLimits {
  maxPatternLength: number;
  maxReplacementLength: number;
  maxTrimStrings: number;
  maxTrimStringLength: number;
  maxInputLength: number;
  maxOutputLength: number;
  maxMatchesPerRule: number;
  maxRules: number;
  ruleTimeoutMs: number;
}

export const ST_REGEX_LIMITS: Readonly<StRegexLimits> = Object.freeze({
  maxPatternLength: 8192,
  maxReplacementLength: 262144,
  maxTrimStrings: 64,
  maxTrimStringLength: 1024,
  maxInputLength: 1_000_000,
  maxOutputLength: 1_000_000,
  maxMatchesPerRule: 10_000,
  maxRules: 256,
  ruleTimeoutMs: 500,
});

function limitOverride(value: number | undefined, fallback: number, minimum = 1): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= minimum
    ? Math.floor(value)
    : fallback;
}

export function resolveRegexLimits(overrides: Partial<StRegexLimits> = {}): StRegexLimits {
  return {
    maxPatternLength: limitOverride(overrides.maxPatternLength, ST_REGEX_LIMITS.maxPatternLength),
    maxReplacementLength: limitOverride(overrides.maxReplacementLength, ST_REGEX_LIMITS.maxReplacementLength),
    maxTrimStrings: limitOverride(overrides.maxTrimStrings, ST_REGEX_LIMITS.maxTrimStrings, 0),
    maxTrimStringLength: limitOverride(overrides.maxTrimStringLength, ST_REGEX_LIMITS.maxTrimStringLength, 0),
    maxInputLength: limitOverride(overrides.maxInputLength, ST_REGEX_LIMITS.maxInputLength),
    maxOutputLength: limitOverride(overrides.maxOutputLength, ST_REGEX_LIMITS.maxOutputLength),
    maxMatchesPerRule: limitOverride(overrides.maxMatchesPerRule, ST_REGEX_LIMITS.maxMatchesPerRule),
    maxRules: limitOverride(overrides.maxRules, ST_REGEX_LIMITS.maxRules),
    ruleTimeoutMs: limitOverride(overrides.ruleTimeoutMs, ST_REGEX_LIMITS.ruleTimeoutMs),
  };
}

export type StRegexErrorCode =
  | 'not-an-object'
  | 'executable-value'
  | 'invalid-find-regex'
  | 'empty-pattern'
  | 'pattern-too-long'
  | 'invalid-pattern'
  | 'invalid-replacement'
  | 'replacement-too-long'
  | 'invalid-trim-strings'
  | 'trim-limit'
  | 'invalid-placement'
  | 'unsupported-substitute-regex'
  | 'input-limit'
  | 'output-limit'
  | 'match-limit';

export class StRegexError extends Error {
  readonly code: StRegexErrorCode;
  readonly field?: string;

  constructor(code: StRegexErrorCode, message: string, field?: string) {
    super(message);
    this.name = 'StRegexError';
    this.code = code;
    if (field !== undefined) this.field = field;
  }
}

export type StSubstituteRegex = 0 | 1 | 2;

export interface StRegexRule {
  id: string;
  name: string;
  sourceIndex: number;
  findRegex: string;
  replaceString: string;
  trimStrings: string[];
  placement: number[];
  markdownOnly: boolean;
  promptOnly: boolean;
  runOnEdit: boolean;
  minDepth: number | null;
  maxDepth: number | null;
  substituteRegex: StSubstituteRegex;
  disabled: boolean;
}

export interface StRegexLiteral {
  pattern: string;
  flags: string;
  fallback: boolean;
}

export interface RegexRuleRejection {
  sourceIndex: number;
  code: StRegexErrorCode;
  message: string;
  field?: string;
}

export type NormalizeRegexRuleResult =
  | { ok: true; rule: StRegexRule }
  | { ok: false; error: RegexRuleRejection };

export interface NormalizeRegexRulesResult {
  rules: StRegexRule[];
  rejected: RegexRuleRejection[];
}

function assertStaticData(root: unknown): void {
  const seen = new WeakSet<object>();
  const pending: unknown[] = [root];
  while (pending.length > 0) {
    const value = pending.pop();
    if (typeof value === 'function' || typeof value === 'symbol') {
      throw new StRegexError('executable-value', 'Regex scripts must contain plain data; executable values are not supported.');
    }
    if (value === null || typeof value !== 'object' || seen.has(value)) continue;
    seen.add(value);
    for (const key of Reflect.ownKeys(value)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor) continue;
      if ('get' in descriptor || 'set' in descriptor) {
        throw new StRegexError('executable-value', 'Regex scripts must contain plain data; accessors are not supported.');
      }
      if ('value' in descriptor) pending.push(descriptor.value);
    }
  }
}

const UPSTREAM_LITERAL_PARTS = /(\/?)(.+)\1([a-z]*)/i;
const UPSTREAM_VALID_FLAGS = /^(?!.*?(.).*?\1)[gmixXsuUAJ]+$/;

export function parseRegexLiteral(findRegex: string, limits: Partial<StRegexLimits> = {}): StRegexLiteral {
  const resolved = resolveRegexLimits(limits);
  if (typeof findRegex !== 'string') {
    throw new StRegexError('invalid-find-regex', 'findRegex must be a string.', 'findRegex');
  }
  if (findRegex.length === 0) {
    throw new StRegexError('empty-pattern', 'findRegex must not be empty.', 'findRegex');
  }
  if (findRegex.length > resolved.maxPatternLength) {
    throw new StRegexError('pattern-too-long', `findRegex exceeds the ${resolved.maxPatternLength} character limit.`, 'findRegex');
  }
  const parts = UPSTREAM_LITERAL_PARTS.exec(findRegex);
  if (!parts) {
    throw new StRegexError('invalid-pattern', 'findRegex cannot be parsed as a regular expression.', 'findRegex');
  }
  const [, , pattern, flags] = parts;
  // ST falls back to compiling the whole raw input, unescaped and without flags, when a trailing flag token is invalid.
  if (flags.length > 0 && !UPSTREAM_VALID_FLAGS.test(flags)) {
    return { pattern: findRegex, flags: '', fallback: true };
  }
  return { pattern, flags, fallback: false };
}

export function compileRegexLiteral(findRegex: string, limits: Partial<StRegexLimits> = {}): RegExp {
  const { pattern, flags } = parseRegexLiteral(findRegex, limits);
  try {
    return new RegExp(pattern, flags);
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'invalid syntax';
    throw new StRegexError('invalid-pattern', `Invalid regular expression: ${detail}`, 'findRegex');
  }
}

function normalizeReplacement(value: unknown, limits: StRegexLimits): string {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') {
    throw new StRegexError('invalid-replacement', 'replaceString must be a string.', 'replaceString');
  }
  if (value.length > limits.maxReplacementLength) {
    throw new StRegexError('replacement-too-long', `replaceString exceeds the ${limits.maxReplacementLength} character limit.`, 'replaceString');
  }
  return value;
}

function normalizeTrimStrings(value: unknown, limits: StRegexLimits): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new StRegexError('invalid-trim-strings', 'trimStrings must be an array of strings.', 'trimStrings');
  }
  if (value.length > limits.maxTrimStrings) {
    throw new StRegexError('trim-limit', `trimStrings exceeds the ${limits.maxTrimStrings} entry limit.`, 'trimStrings');
  }
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') {
      throw new StRegexError('invalid-trim-strings', 'trimStrings must contain only strings.', 'trimStrings');
    }
    if (item.length > limits.maxTrimStringLength) {
      throw new StRegexError('trim-limit', `A trim string exceeds the ${limits.maxTrimStringLength} character limit.`, 'trimStrings');
    }
    if (item.length > 0) result.push(item);
  }
  return result;
}

function normalizePlacement(value: unknown): number[] {
  if (value === undefined || value === null) return [];
  const values = typeof value === 'number' ? [value] : value;
  if (!Array.isArray(values)) {
    throw new StRegexError('invalid-placement', 'placement must be an array of numeric placement ids.', 'placement');
  }
  const result: number[] = [];
  const seen = new Set<number>();
  for (const item of values) {
    if (typeof item !== 'number' || !Number.isFinite(item) || !Number.isInteger(item)) {
      throw new StRegexError('invalid-placement', 'placement must contain only finite integers.', 'placement');
    }
    if (!seen.has(item)) {
      seen.add(item);
      result.push(item);
    }
  }
  return result;
}

function normalizeDepth(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  // ST's !isNaN checks ignore missing or non-numeric bounds rather than rejecting the rule.
  return null;
}

function normalizeSubstituteRegex(value: unknown): StSubstituteRegex {
  if (typeof value === 'number') return value === 1 ? 1 : value === 2 ? 2 : 0;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return parsed === 1 ? 1 : parsed === 2 ? 2 : 0;
  }
  return 0;
}

export function normalizeRegexRule(
  raw: unknown,
  sourceIndex = 0,
  limits: Partial<StRegexLimits> = {},
): NormalizeRegexRuleResult {
  try {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new StRegexError('not-an-object', 'A regex script must be a plain object.');
    }
    assertStaticData(raw);
    const resolved = resolveRegexLimits(limits);
    const source = raw as Record<string, unknown>;
    const findRegex = source.findRegex;
    if (typeof findRegex !== 'string') {
      throw new StRegexError('invalid-find-regex', 'findRegex must be a string.', 'findRegex');
    }
    const substituteRegex = normalizeSubstituteRegex(source.substituteRegex);
    if (substituteRegex === 0) {
      compileRegexLiteral(findRegex, resolved);
    } else {
      // Macro-dependent patterns are compiled only after expansion (e.g. `{{char}}` is invalid under the `u` flag raw).
      parseRegexLiteral(findRegex, resolved);
    }

    const id = typeof source.id === 'string' && source.id.trim() !== ''
      ? source.id.trim()
      : `st-regex-${sourceIndex}`;
    const scriptName = typeof source.scriptName === 'string' ? source.scriptName.trim() : '';
    const altName = typeof source.name === 'string' ? source.name.trim() : '';
    const name = scriptName || altName || id;
    const rule: StRegexRule = {
      id,
      name,
      sourceIndex,
      findRegex,
      replaceString: normalizeReplacement(source.replaceString, resolved),
      trimStrings: normalizeTrimStrings(source.trimStrings, resolved),
      placement: normalizePlacement(source.placement),
      markdownOnly: Boolean(source.markdownOnly),
      promptOnly: Boolean(source.promptOnly),
      runOnEdit: Boolean(source.runOnEdit),
      minDepth: normalizeDepth(source.minDepth),
      maxDepth: normalizeDepth(source.maxDepth),
      substituteRegex,
      disabled: Boolean(source.disabled),
    };
    return { ok: true, rule };
  } catch (error) {
    if (!(error instanceof StRegexError)) throw error;
    const rejection: RegexRuleRejection = {
      sourceIndex,
      code: error.code,
      message: error.message,
    };
    if (error.field !== undefined) rejection.field = error.field;
    return { ok: false, error: rejection };
  }
}

export function normalizeRegexRules(
  rawRules: readonly unknown[],
  limits: Partial<StRegexLimits> = {},
): NormalizeRegexRulesResult {
  const resolved = resolveRegexLimits(limits);
  const rules: StRegexRule[] = [];
  const rejected: RegexRuleRejection[] = [];
  for (let index = 0; index < rawRules.length; index++) {
    const normalized = normalizeRegexRule(rawRules[index], index, resolved);
    if (normalized.ok) rules.push(normalized.rule);
    else rejected.push(normalized.error);
  }
  return { rules, rejected };
}

export interface StRegexContext {
  placement?: StRegexPlacement;
  depth?: number;
  isMarkdown?: boolean;
  isPrompt?: boolean;
  isEdit?: boolean;
  /**
   * Static, already-resolved macro values (identity fields such as char/user/persona/description).
   * Providing this object enables substituteRegex 1/2 and per-match expansion of replacements,
   * captures and trimStrings. Omit it to keep legacy literal behaviour. Unknown macros stay literal.
   */
  macroValues?: Record<string, string>;
}

export interface StRegexRunOptions {
  macroValues?: Record<string, string>;
}

export type RegexSkipReason =
  | 'disabled'
  | 'context-mismatch'
  | 'run-on-edit-disabled'
  | 'depth-too-shallow'
  | 'depth-too-deep'
  | 'no-placement'
  | 'placement-mismatch'
  | 'unsupported-substitute-regex'
  | 'rule-limit'
  | 'input-limit'
  | 'output-limit'
  | 'match-limit'
  | 'invalid-pattern'
  | 'invalid-rule'
  | 'timeout'
  | 'worker-error';

export interface StRegexSkippedRule {
  index: number;
  id: string;
  name: string;
  sourceIndex: number;
  reason: RegexSkipReason;
  message?: string;
}

export interface StRegexAppliedRule {
  index: number;
  id: string;
  name: string;
  sourceIndex: number;
  replacements: number;
}

export interface StRegexRuleSelection {
  eligible: StRegexRule[];
  eligibleIndexes: number[];
  skipped: StRegexSkippedRule[];
}

function skipRule(rule: StRegexRule, index: number, reason: RegexSkipReason, message: string): StRegexSkippedRule {
  return { index, id: rule.id, name: rule.name, sourceIndex: rule.sourceIndex, reason, message };
}

function displayContextMatches(rule: StRegexRule, context: StRegexContext): boolean {
  const isMarkdown = Boolean(context.isMarkdown);
  const isPrompt = Boolean(context.isPrompt);
  // ST runs "only" rules in their own context, both in either context, and default rules only in normal passes.
  return (rule.markdownOnly && isMarkdown)
    || (rule.promptOnly && isPrompt)
    || (!rule.markdownOnly && !rule.promptOnly && !isMarkdown && !isPrompt);
}

export function selectRegexRules(
  rules: readonly StRegexRule[],
  context: StRegexContext = {},
): StRegexRuleSelection {
  const eligible: StRegexRule[] = [];
  const eligibleIndexes: number[] = [];
  const skipped: StRegexSkippedRule[] = [];
  for (let index = 0; index < rules.length; index++) {
    const rule = rules[index];
    if (rule.disabled) {
      skipped.push(skipRule(rule, index, 'disabled', 'Rule is disabled.'));
      continue;
    }
    if (!displayContextMatches(rule, context)) {
      skipped.push(skipRule(rule, index, 'context-mismatch', 'Rule does not apply to this Markdown/prompt pass.'));
      continue;
    }
    if (context.isEdit && !rule.runOnEdit) {
      skipped.push(skipRule(rule, index, 'run-on-edit-disabled', 'Rule is not enabled for message edits.'));
      continue;
    }
    if (typeof context.depth === 'number') {
      if (rule.minDepth !== null && rule.minDepth >= -1 && context.depth < rule.minDepth) {
        skipped.push(skipRule(rule, index, 'depth-too-shallow', `Depth ${context.depth} is below minDepth ${rule.minDepth}.`));
        continue;
      }
      if (rule.maxDepth !== null && rule.maxDepth >= 0 && context.depth > rule.maxDepth) {
        skipped.push(skipRule(rule, index, 'depth-too-deep', `Depth ${context.depth} is above maxDepth ${rule.maxDepth}.`));
        continue;
      }
    }
    if (rule.placement.length === 0) {
      skipped.push(skipRule(rule, index, 'no-placement', 'Rule has no placements.'));
      continue;
    }
    if (context.placement === undefined || !rule.placement.includes(context.placement)) {
      skipped.push(skipRule(rule, index, 'placement-mismatch', 'Rule does not include this placement.'));
      continue;
    }
    if (rule.substituteRegex !== 0 && context.macroValues === undefined) {
      skipped.push(skipRule(rule, index, 'unsupported-substitute-regex', 'Macro substitution in findRegex requires static macro values in this engine.'));
      continue;
    }
    eligible.push(rule);
    eligibleIndexes.push(index);
  }
  return { eligible, eligibleIndexes, skipped };
}

export interface StRegexRuleRunResult {
  text: string;
  replacements: number;
}

type ReplacementToken =
  | { kind: 'literal'; value: string }
  | { kind: 'group'; index: number }
  | { kind: 'named'; name: string }
  | { kind: 'full' };

function parseReplacementTemplate(template: string): ReplacementToken[] {
  const tokens: ReplacementToken[] = [];
  let literal = '';
  const flush = () => {
    if (literal.length > 0) {
      tokens.push({ kind: 'literal', value: literal });
      literal = '';
    }
  };
  for (let cursor = 0; cursor < template.length;) {
    if (template.slice(cursor, cursor + 9).toLowerCase() === '{{match}}') {
      flush();
      tokens.push({ kind: 'full' });
      cursor += 9;
      continue;
    }
    if (template[cursor] === '$') {
      const next = template[cursor + 1];
      // ST only expands numbered and named captures; other JS replacement shorthands such as $& stay literal.
      if (next !== undefined && next >= '0' && next <= '9') {
        let end = cursor + 1;
        while (end < template.length && template[end] >= '0' && template[end] <= '9') end++;
        const number = Number(template.slice(cursor + 1, end));
        flush();
        tokens.push(number === 0 ? { kind: 'full' } : { kind: 'group', index: number - 1 });
        cursor = end;
        continue;
      }
      if (next === '<') {
        const close = template.indexOf('>', cursor + 2);
        if (close > cursor + 2) {
          flush();
          tokens.push({ kind: 'named', name: template.slice(cursor + 2, close) });
          cursor = close + 1;
          continue;
        }
      }
    }
    literal += template[cursor];
    cursor++;
  }
  flush();
  return tokens;
}

function filterTrimmed(value: string, trimStrings: readonly string[]): string {
  let result = value;
  for (const literal of trimStrings) result = result.split(literal).join('');
  return result;
}

const STATIC_MACRO_TOKEN = /\{\{\s*([A-Za-z][A-Za-z0-9_-]*)\s*\}\}/g;
// Same character set as ST's sanitizeRegexMacro: regex metacharacters, the '/' delimiter and controls.
const REGEX_MACRO_ESCAPE = /[\n\r\t\v\f\0.^$*+?{}[\]\\/|()]/g;
const REGEX_MACRO_CONTROLS: ReadonlyMap<string, string> = new Map([
  ['\n', '\\n'], ['\r', '\\r'], ['\t', '\\t'], ['\v', '\\v'], ['\f', '\\f'], ['\0', '\\0'],
]);
// A Map (not a plain object) so names like "constructor" or "__proto__" can never resolve inherited members.
const MACRO_BUILTINS: ReadonlyMap<string, string> = new Map([['newline', '\n'], ['space', ' '], ['noop', '']]);

function escapeRegexMacroValue(value: string): string {
  return value.replace(REGEX_MACRO_ESCAPE, (char) => REGEX_MACRO_CONTROLS.get(char) ?? '\\' + char);
}

function normalizeMacroValues(macroValues: Record<string, string> | undefined): Map<string, string> | null {
  if (macroValues === undefined || macroValues === null) return null;
  if (typeof macroValues !== 'object' || Array.isArray(macroValues)) return new Map();
  const values = new Map<string, string>();
  for (const key of Object.keys(macroValues)) {
    const value = macroValues[key];
    if (typeof value === 'string') values.set(key.trim().toLowerCase(), value);
  }
  return values;
}

/**
 * Single-pass substitution of static macro values (plus newline/space/noop). Values are inserted
 * verbatim and never re-scanned; unknown macros and {{match}} stay literal. Nothing is executed.
 */
function expandStaticMacros(
  text: string,
  values: Map<string, string> | null,
  options: { escapeRegex?: boolean; maxLength?: number; limitCode?: StRegexErrorCode } = {},
): string {
  if (values === null || text.length === 0 || !text.includes('{{')) return text;
  const { escapeRegex = false, maxLength, limitCode = 'output-limit' } = options;
  const parts: string[] = [];
  let size = 0;
  let last = 0;
  let changed = false;
  for (const match of text.matchAll(STATIC_MACRO_TOKEN)) {
    const name = match[1].toLowerCase();
    if (name === 'match') continue;
    let value = values.get(name);
    if (value === undefined) value = MACRO_BUILTINS.get(name);
    if (value === undefined) continue;
    const piece = escapeRegex ? escapeRegexMacroValue(value) : value;
    const literal = text.slice(last, match.index);
    size += literal.length + piece.length;
    if (maxLength !== undefined && size > maxLength) {
      throw new StRegexError(limitCode, 'Macro expansion exceeds the configured length limit.');
    }
    parts.push(literal, piece);
    last = (match.index ?? 0) + match[0].length;
    changed = true;
  }
  if (!changed) return text;
  const tail = text.slice(last);
  size += tail.length;
  if (maxLength !== undefined && size > maxLength) {
    throw new StRegexError(limitCode, 'Macro expansion exceeds the configured length limit.');
  }
  parts.push(tail);
  return parts.join('');
}

function renderReplacement(
  tokens: readonly ReplacementToken[],
  fullMatch: string,
  captures: readonly unknown[],
  groups: Record<string, string | undefined> | undefined,
  trimStrings: readonly string[],
  maxLength: number,
  macroValues: Map<string, string> | null,
  intermediateLimit: number,
): string {
  const parts: string[] = [];
  let length = 0;
  // The un-expanded template may be longer than the final output (macros can shrink), but stays bounded.
  const hardLimit = Math.max(intermediateLimit, maxLength);
  const append = (piece: string) => {
    length += piece.length;
    if (length > hardLimit) {
      throw new StRegexError('output-limit', 'Rule output exceeds the configured length limit.');
    }
    if (piece.length > 0) parts.push(piece);
  };
  const clean = (value: string) => trimStrings.length === 0 ? value : filterTrimmed(value, trimStrings);
  for (const token of tokens) {
    if (token.kind === 'literal') {
      append(token.value);
    } else if (token.kind === 'full') {
      append(clean(fullMatch));
    } else if (token.kind === 'group') {
      const value = captures[token.index];
      if (typeof value === 'string') append(clean(value));
    } else if (groups && Object.prototype.hasOwnProperty.call(groups, token.name)) {
      const value = groups[token.name];
      if (typeof value === 'string') append(clean(value));
    }
  }
  const rendered = parts.join('');
  // ST runs substituteParams on the final per-match template, so macros in literal text and captures expand here.
  return expandStaticMacros(rendered, macroValues, { maxLength, limitCode: 'output-limit' });
}

const RULE_ERROR_CODES: ReadonlySet<string> = new Set<StRegexErrorCode>([
  'not-an-object',
  'executable-value',
  'invalid-find-regex',
  'empty-pattern',
  'pattern-too-long',
  'invalid-pattern',
  'invalid-replacement',
  'replacement-too-long',
  'invalid-trim-strings',
  'trim-limit',
  'invalid-placement',
  'unsupported-substitute-regex',
  'input-limit',
  'output-limit',
  'match-limit',
]);

export function applyRegexRule(
  text: string,
  rule: StRegexRule,
  limits: Partial<StRegexLimits> = {},
  options: StRegexRunOptions = {},
): StRegexRuleRunResult {
  if (typeof text !== 'string') throw new TypeError('text must be a string.');
  const resolved = resolveRegexLimits(limits);
  if (rule.disabled) return { text, replacements: 0 };
  const macroValues = normalizeMacroValues(options.macroValues);
  const substitute = normalizeSubstituteRegex(rule.substituteRegex);
  if (substitute !== 0 && macroValues === null) {
    throw new StRegexError('unsupported-substitute-regex', 'Macro substitution in findRegex requires static macro values in this engine.');
  }
  if (text.length > resolved.maxInputLength) {
    throw new StRegexError('input-limit', `Input exceeds the ${resolved.maxInputLength} character limit.`);
  }
  if (text.length === 0) return { text, replacements: 0 };
  let findRegex = rule.findRegex;
  if (substitute !== 0 && macroValues !== null) {
    findRegex = expandStaticMacros(findRegex, macroValues, {
      escapeRegex: substitute === 2,
      maxLength: resolved.maxPatternLength,
      limitCode: 'pattern-too-long',
    });
    // ST's regexFromString returns undefined for an empty expanded source, which is a no-op.
    if (findRegex.length === 0) return { text, replacements: 0 };
  }
  const regex = compileRegexLiteral(findRegex, resolved);
  if (typeof rule.replaceString !== 'string') {
    throw new StRegexError('invalid-replacement', 'replaceString must be a string.', 'replaceString');
  }
  if (rule.replaceString.length > resolved.maxReplacementLength) {
    throw new StRegexError('replacement-too-long', `replaceString exceeds the ${resolved.maxReplacementLength} character limit.`, 'replaceString');
  }
  let trimStrings = normalizeTrimStrings(rule.trimStrings, resolved);
  if (macroValues !== null && trimStrings.length > 0) {
    trimStrings = trimStrings
      .map((trim) => expandStaticMacros(trim, macroValues, {
        maxLength: resolved.maxTrimStringLength,
        limitCode: 'trim-limit',
      }))
      .filter((trim) => trim.length > 0);
  }
  const tokens = parseReplacementTemplate(rule.replaceString);
  regex.lastIndex = 0;
  let replacements = 0;
  let outputLength = text.length;
  const replaced = text.replace(regex, (...args: unknown[]) => {
    replacements++;
    if (replacements > resolved.maxMatchesPerRule) {
      throw new StRegexError('match-limit', `Rule exceeded the ${resolved.maxMatchesPerRule} replacement limit.`);
    }
    const fullMatch = typeof args[0] === 'string' ? args[0] : '';
    const tail = args[args.length - 1];
    const hasGroups = typeof tail === 'object' && tail !== null;
    const capturesEnd = args.length - (hasGroups ? 3 : 2);
    const captures = args.slice(1, capturesEnd);
    const groups = hasGroups ? tail as Record<string, string | undefined> : undefined;
    const unchangedBudget = resolved.maxOutputLength - (outputLength - fullMatch.length);
    const budget = Math.max(0, unchangedBudget);
    const replacement = renderReplacement(tokens, fullMatch, captures, groups, trimStrings, budget, macroValues, budget + resolved.maxReplacementLength);
    outputLength += replacement.length - fullMatch.length;
    if (outputLength > resolved.maxOutputLength) {
      throw new StRegexError('output-limit', `Rule output exceeds the ${resolved.maxOutputLength} character limit.`);
    }
    return replacement;
  });
  return { text: replaced, replacements };
}

function runtimeSkipReason(code: StRegexErrorCode): RegexSkipReason {
  if (code === 'input-limit' || code === 'output-limit' || code === 'match-limit' || code === 'invalid-pattern') return code;
  return 'invalid-rule';
}

export interface StRegexTransformResult {
  text: string;
  applied: StRegexAppliedRule[];
  skipped: StRegexSkippedRule[];
  /** True when a safety cap or worker failure stopped an otherwise-eligible rule; text is never cut mid-output. */
  truncated: boolean;
}

export function transformRegexText(
  text: string,
  rules: readonly StRegexRule[],
  context: StRegexContext = {},
  limits: Partial<StRegexLimits> = {},
): StRegexTransformResult {
  if (typeof text !== 'string') throw new TypeError('text must be a string.');
  const resolved = resolveRegexLimits(limits);
  const selection = selectRegexRules(rules, context);
  const skipped = selection.skipped.slice();
  const applied: StRegexAppliedRule[] = [];
  let current = text;
  let truncated = false;

  const eligible = selection.eligible.map((rule, position) => ({ rule, index: selection.eligibleIndexes[position] }));
  const withinBudget = eligible.slice(0, resolved.maxRules);
  for (const { rule, index } of eligible.slice(resolved.maxRules)) {
    skipped.push(skipRule(rule, index, 'rule-limit', `Only ${resolved.maxRules} eligible rules run per transform.`));
    truncated = true;
  }
  if (text.length > resolved.maxInputLength) {
    for (const { rule, index } of withinBudget) {
      skipped.push(skipRule(rule, index, 'input-limit', `Input exceeds the ${resolved.maxInputLength} character limit.`));
    }
    return { text, applied, skipped, truncated: true };
  }
  if (text.length === 0) return { text, applied, skipped, truncated };

  for (const { rule, index } of withinBudget) {
    try {
      const result = applyRegexRule(current, rule, resolved, { macroValues: context.macroValues });
      current = result.text;
      if (result.replacements > 0) {
        applied.push({ index, id: rule.id, name: rule.name, sourceIndex: rule.sourceIndex, replacements: result.replacements });
      }
    } catch (error) {
      if (!(error instanceof StRegexError)) throw error;
      skipped.push(skipRule(rule, index, runtimeSkipReason(error.code), error.message));
      truncated = true;
    }
  }
  return { text: current, applied, skipped, truncated };
}

export interface StRegexWorkerRunRequest {
  type: 'st-regex/run';
  id: number;
  text: string;
  rule: StRegexRule;
  limits: StRegexLimits;
  /** Static identity-only macro values resolved by the UI; never executable data. */
  macroValues?: Record<string, string>;
}

export interface StRegexWorkerErrorData {
  code: StRegexErrorCode | 'internal-error';
  message: string;
  field?: string;
}

export interface StRegexWorkerResultMessage {
  type: 'st-regex/result';
  id: number;
  result: StRegexRuleRunResult;
}

export interface StRegexWorkerErrorMessage {
  type: 'st-regex/error';
  id: number;
  error: StRegexWorkerErrorData;
}

export type StRegexWorkerResponse = StRegexWorkerResultMessage | StRegexWorkerErrorMessage;

export interface StRegexWorkerPort {
  postMessage(message: StRegexWorkerRunRequest): void;
  terminate(): void | Promise<unknown>;
  subscribe(onMessage: (message: unknown) => void, onError: (error: unknown) => void): () => void;
}

export type StRegexWorkerFactory = () => StRegexWorkerPort | Worker;

export interface StRegexTransformOptions {
  limits?: Partial<StRegexLimits>;
  workerFactory?: StRegexWorkerFactory;
}

function adaptWorker(candidate: StRegexWorkerPort | Worker): StRegexWorkerPort {
  if (typeof (candidate as StRegexWorkerPort).subscribe === 'function') return candidate as StRegexWorkerPort;
  const worker = candidate as Worker;
  return {
    postMessage: (message) => worker.postMessage(message),
    terminate: () => worker.terminate(),
    subscribe: (onMessage, onError) => {
      const handleMessage = (event: MessageEvent) => onMessage(event.data);
      const handleError = (event: ErrorEvent) => onError(event.error ?? new Error(event.message || 'Worker error'));
      const handleMessageError = (event: MessageEvent) => onError(event.data ?? new Error('Worker message error'));
      worker.addEventListener('message', handleMessage);
      worker.addEventListener('error', handleError);
      worker.addEventListener('messageerror', handleMessageError);
      return () => {
        worker.removeEventListener('message', handleMessage);
        worker.removeEventListener('error', handleError);
        worker.removeEventListener('messageerror', handleMessageError);
      };
    },
  };
}

function createBrowserRegexWorker(): StRegexWorkerPort {
  if (typeof Worker === 'undefined') throw new Error('Web Worker is unavailable in this environment.');
  const worker = new Worker(new URL('../workers/stRegex.worker.ts', import.meta.url), {
    type: 'module',
    name: 'st-regex-engine',
  });
  return adaptWorker(worker);
}

class StRegexRemoteError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'StRegexRemoteError';
    this.code = code;
  }
}

class StRegexWorkerFailure extends Error {
  readonly reason: 'timeout' | 'worker-error';

  constructor(reason: 'timeout' | 'worker-error', message: string) {
    super(message);
    this.name = 'StRegexWorkerFailure';
    this.reason = reason;
  }
}

function errorDetail(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === 'string' ? error : 'Unknown worker failure';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isRunResult(value: unknown): value is StRegexRuleRunResult {
  return isRecord(value)
    && typeof value.text === 'string'
    && typeof value.replacements === 'number'
    && Number.isInteger(value.replacements)
    && value.replacements >= 0;
}

function stopWorker(port: StRegexWorkerPort | null): void {
  if (!port) return;
  try {
    void Promise.resolve(port.terminate()).catch(() => undefined);
  } catch {
    // A worker that is already gone cannot be terminated again.
  }
}

function requestWorkerRule(
  port: StRegexWorkerPort,
  request: StRegexWorkerRunRequest,
  timeoutMs: number,
): Promise<StRegexRuleRunResult> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let unsubscribe: () => void = () => undefined;
    const finish = (action: () => void) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      try {
        unsubscribe();
      } catch {
        // Listener cleanup must not mask the rule result.
      }
      action();
    };
    try {
      unsubscribe = port.subscribe(
        (raw) => {
          if (settled || !isRecord(raw) || raw.id !== request.id) return;
          if (raw.type === 'st-regex/result' && isRunResult(raw.result)) {
            const result = raw.result;
            finish(() => resolve(result));
          } else if (raw.type === 'st-regex/error' && isRecord(raw.error) && typeof raw.error.code === 'string') {
            const code = raw.error.code;
            const message = typeof raw.error.message === 'string' ? raw.error.message : 'Regex rule failed in worker.';
            finish(() => reject(new StRegexRemoteError(code, message)));
          } else {
            finish(() => reject(new StRegexWorkerFailure('worker-error', 'Worker returned a malformed response.')));
          }
        },
        (error) => finish(() => reject(new StRegexWorkerFailure('worker-error', errorDetail(error)))),
      );
      timer = setTimeout(() => {
        finish(() => reject(new StRegexWorkerFailure('timeout', `Rule exceeded the ${timeoutMs} ms execution timeout.`)));
      }, timeoutMs);
      port.postMessage(request);
    } catch (error) {
      finish(() => reject(new StRegexWorkerFailure('worker-error', errorDetail(error))));
    }
  });
}

export async function transformRegexTextInWorker(
  text: string,
  rules: readonly StRegexRule[],
  context: StRegexContext = {},
  options: StRegexTransformOptions = {},
): Promise<StRegexTransformResult> {
  if (typeof text !== 'string') throw new TypeError('text must be a string.');
  const resolved = resolveRegexLimits(options.limits);
  const selection = selectRegexRules(rules, context);
  const skipped = selection.skipped.slice();
  const applied: StRegexAppliedRule[] = [];
  const eligible = selection.eligible.map((rule, position) => ({ rule, index: selection.eligibleIndexes[position] }));
  const withinBudget = eligible.slice(0, resolved.maxRules);
  for (const { rule, index } of eligible.slice(resolved.maxRules)) {
    skipped.push(skipRule(rule, index, 'rule-limit', `Only ${resolved.maxRules} eligible rules run per transform.`));
  }
  let truncated = eligible.length > withinBudget.length;
  let current = text;
  if (text.length > resolved.maxInputLength) {
    for (const { rule, index } of withinBudget) {
      skipped.push(skipRule(rule, index, 'input-limit', `Input exceeds the ${resolved.maxInputLength} character limit.`));
    }
    return { text, applied, skipped, truncated: true };
  }
  if (text.length === 0 || withinBudget.length === 0) return { text, applied, skipped, truncated };

  const factory = options.workerFactory ?? createBrowserRegexWorker;
  let port: StRegexWorkerPort | null = null;
  let nextId = 1;
  const discard = () => {
    stopWorker(port);
    port = null;
  };
  try {
    for (let cursor = 0; cursor < withinBudget.length; cursor++) {
      const { rule, index } = withinBudget[cursor];
      if (!port) {
        try {
          port = adaptWorker(factory());
        } catch (error) {
          truncated = true;
          for (const remaining of withinBudget.slice(cursor)) {
            skipped.push(skipRule(remaining.rule, remaining.index, 'worker-error', `Worker could not start: ${errorDetail(error)}`));
          }
          break;
        }
      }
      const request: StRegexWorkerRunRequest = { type: 'st-regex/run', id: nextId++, text: current, rule, limits: resolved };
      if (context.macroValues !== undefined) request.macroValues = context.macroValues;
      try {
        const result = await requestWorkerRule(port, request, resolved.ruleTimeoutMs);
        current = result.text;
        if (result.replacements > 0) {
          applied.push({ index, id: rule.id, name: rule.name, sourceIndex: rule.sourceIndex, replacements: result.replacements });
        }
      } catch (error) {
        truncated = true;
        if (error instanceof StRegexRemoteError && RULE_ERROR_CODES.has(error.code)) {
          skipped.push(skipRule(rule, index, runtimeSkipReason(error.code as StRegexErrorCode), error.message));
        } else {
          const timedOut = error instanceof StRegexWorkerFailure && error.reason === 'timeout';
          discard();
          skipped.push(skipRule(rule, index, timedOut ? 'timeout' : 'worker-error', errorDetail(error)));
        }
      }
    }
  } finally {
    discard();
  }
  return { text: current, applied, skipped, truncated };
}
