export interface CardCssResult {
  css: string;
  warnings: string[];
}

export const CARD_ROOT_CLASS = 'lts-card-root';

const LIMITS = {
  cssChars: 128 * 1024,
  inlineChars: 8 * 1024,
  valueChars: 2048,
  selectorChars: 1024,
  selectorsPerRule: 64,
  rules: 2000,
  keyframes: 64,
  nesting: 8,
  mediaChars: 400,
  functionDepth: 32,
  bracketDepth: 16,
  warningLines: 18,
} as const;

const ROOT_SELECTOR = `:where(.${CARD_ROOT_CLASS})`;
const ROOT_PREFIX_RE = /^(?::root|html|body)(?![A-Za-z0-9_-])(?:\s+(?::root|html|body)(?![A-Za-z0-9_-]))*/i;
const HOST_PSEUDOS = new Set(['host', 'host-context', 'slotted', 'has-slotted']);
const POSITION_VALUES = new Set(['static', 'relative', 'absolute']);
const NUMBER_RE = /[+-]?(?:\d*\.\d+|\d+\.?\d*)(?:[eE][+-]?\d+)?/y;
const PLAIN_CUSTOM_PROPERTY = /^--[A-Za-z0-9_-]{1,64}$/;
const PLAIN_KEYFRAMES_NAME = /^-?[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const MEDIA_CHARS = /^[A-Za-z0-9_\-.,:%()\s/+<>=!]+$/;
const MEDIA_BLOCKED_WORDS = /\b(?:url|expression|import|javascript|vbscript|behavior|binding)\b/i;

const PUNCTUATION: Record<string, CssTokenType> = {
  '{': 'lbrace',
  '}': 'rbrace',
  '(': 'lparen',
  ')': 'rparen',
  '[': 'lbracket',
  ']': 'rbracket',
  ':': 'colon',
  ';': 'semicolon',
  ',': 'comma',
};

const DANGEROUS_VALUE_NAMES = new Set([
  'url', 'src', 'image', 'image-set', '-webkit-image-set', 'cross-fade', '-webkit-cross-fade',
  'element', '-moz-element', 'paint', '-webkit-canvas', '-webkit-named-image', '-moz-image-rect',
  'expression', 'javascript', 'vbscript', 'behavior', '-moz-binding', '-ms-behavior', 'binding',
  'import', '-webkit-format', 'attr',
]);

const ALLOWED_FUNCTIONS = new Set([
  'rgb', 'rgba', 'hsl', 'hsla', 'hwb', 'lab', 'lch', 'oklab', 'oklch', 'color', 'color-mix',
  'light-dark', 'contrast-color', 'calc', 'clamp', 'min', 'max', 'round', 'mod', 'rem', 'abs',
  'sign', 'sin', 'cos', 'tan', 'asin', 'acos', 'atan', 'atan2', 'pow', 'sqrt', 'hypot', 'log', 'exp',
  'linear-gradient', 'radial-gradient', 'conic-gradient', 'repeating-linear-gradient',
  'repeating-radial-gradient', 'repeating-conic-gradient', '-webkit-linear-gradient',
  '-moz-linear-gradient', '-o-linear-gradient', '-ms-linear-gradient', '-webkit-radial-gradient',
  '-moz-radial-gradient', '-webkit-repeating-linear-gradient', '-webkit-repeating-radial-gradient',
  '-webkit-gradient', 'translate', 'translatex', 'translatey', 'translatez', 'translate3d', 'scale',
  'scalex', 'scaley', 'scalez', 'scale3d', 'rotate', 'rotatex', 'rotatey', 'rotatez', 'rotate3d',
  'skew', 'skewx', 'skewy', 'matrix', 'matrix3d', 'perspective', 'blur', 'brightness', 'contrast',
  'drop-shadow', 'grayscale', 'hue-rotate', 'invert', 'opacity', 'saturate', 'sepia', 'circle',
  'ellipse', 'inset', 'polygon', 'path', 'rect', 'xywh', 'shape', 'fit-content', 'minmax', 'repeat',
  'cubic-bezier', 'steps', 'linear', 'var', 'env', 'counter', 'counters', 'symbols',
]);

const ALLOWED_PROPERTIES = new Set([
  'display', 'position', 'top', 'right', 'bottom', 'left', 'inset', 'inset-block', 'inset-block-start',
  'inset-block-end', 'inset-inline', 'inset-inline-start', 'inset-inline-end', 'z-index', 'float',
  'clear', 'box-sizing', 'width', 'min-width', 'max-width', 'height', 'min-height', 'max-height',
  'inline-size', 'min-inline-size', 'max-inline-size', 'block-size', 'min-block-size', 'max-block-size',
  'aspect-ratio', 'margin', 'margin-top', 'margin-right', 'margin-bottom', 'margin-left', 'margin-block',
  'margin-block-start', 'margin-block-end', 'margin-inline', 'margin-inline-start', 'margin-inline-end',
  'padding', 'padding-top', 'padding-right', 'padding-bottom', 'padding-left', 'padding-block',
  'padding-block-start', 'padding-block-end', 'padding-inline', 'padding-inline-start', 'padding-inline-end',
  'overflow', 'overflow-x', 'overflow-y', 'overflow-wrap', 'overscroll-behavior', 'overscroll-behavior-x',
  'overscroll-behavior-y', 'visibility', 'opacity', 'object-fit', 'object-position', 'flex', 'flex-grow',
  'flex-shrink', 'flex-basis', 'flex-direction', 'flex-wrap', 'flex-flow', 'order', 'justify-content',
  'justify-items', 'justify-self', 'align-content', 'align-items', 'align-self', 'place-content',
  'place-items', 'place-self', 'gap', 'row-gap', 'column-gap', 'grid', 'grid-template',
  'grid-template-columns', 'grid-template-rows', 'grid-template-areas', 'grid-auto-flow',
  'grid-auto-columns', 'grid-auto-rows', 'grid-column', 'grid-column-start', 'grid-column-end',
  'grid-row', 'grid-row-start', 'grid-row-end', 'grid-area', 'grid-gap', 'grid-row-gap',
  'grid-column-gap', 'font', 'font-family', 'font-size', 'font-style', 'font-weight', 'font-variant',
  'font-variant-numeric', 'font-variant-caps', 'font-stretch', 'font-feature-settings',
  'font-variation-settings', 'font-kerning', 'font-optical-sizing', 'font-synthesis', 'font-size-adjust',
  'line-height', 'letter-spacing', 'word-spacing', 'text-align', 'text-align-last', 'text-indent',
  'text-transform', 'text-decoration', 'text-decoration-line', 'text-decoration-color',
  'text-decoration-style', 'text-decoration-thickness', 'text-underline-offset', 'text-underline-position',
  'text-shadow', 'text-overflow', 'text-wrap', 'text-wrap-mode', 'text-wrap-style', 'white-space',
  'white-space-collapse', 'word-break', 'word-wrap', 'hyphens', 'vertical-align', 'unicode-bidi',
  'direction', 'writing-mode', 'text-orientation', 'line-clamp', '-webkit-line-clamp',
  '-webkit-box-orient', '-webkit-text-fill-color', '-webkit-text-stroke', '-webkit-text-stroke-color',
  '-webkit-text-stroke-width', 'list-style', 'list-style-type', 'list-style-position', 'list-style-image',
  'color', 'background', 'background-color', 'background-image', 'background-position',
  'background-position-x', 'background-position-y', 'background-size', 'background-repeat',
  'background-attachment', 'background-origin', 'background-clip', 'background-blend-mode',
  '-webkit-background-clip', '-webkit-background-origin', '-webkit-background-size', 'accent-color',
  'caret-color', 'color-scheme', 'print-color-adjust', '-webkit-print-color-adjust', 'border',
  'border-width', 'border-style', 'border-color', 'border-top', 'border-right', 'border-bottom',
  'border-left', 'border-top-width', 'border-right-width', 'border-bottom-width', 'border-left-width',
  'border-top-style', 'border-right-style', 'border-bottom-style', 'border-left-style', 'border-top-color',
  'border-right-color', 'border-bottom-color', 'border-left-color', 'border-block', 'border-block-start',
  'border-block-end', 'border-block-width', 'border-block-style', 'border-block-color', 'border-inline',
  'border-inline-start', 'border-inline-end', 'border-inline-width', 'border-inline-style',
  'border-inline-color', 'border-radius', 'border-top-left-radius', 'border-top-right-radius',
  'border-bottom-right-radius', 'border-bottom-left-radius', 'border-start-start-radius',
  'border-start-end-radius', 'border-end-start-radius', 'border-end-end-radius', 'border-collapse',
  'border-spacing', 'border-image', 'border-image-source', 'border-image-slice', 'border-image-width',
  'border-image-outset', 'border-image-repeat', 'outline', 'outline-color', 'outline-style',
  'outline-width', 'outline-offset', 'box-shadow', 'filter', 'backdrop-filter', '-webkit-backdrop-filter',
  '-webkit-filter', 'mix-blend-mode', 'isolation', 'clip-path', 'clip', 'mask', 'mask-image',
  'mask-position', 'mask-size', 'mask-repeat', 'mask-origin', 'mask-clip', 'mask-composite', 'mask-mode',
  '-webkit-mask', '-webkit-mask-image', '-webkit-mask-position', '-webkit-mask-size', '-webkit-mask-repeat',
  '-webkit-mask-origin', '-webkit-mask-clip', '-webkit-mask-composite', 'transform', 'transform-origin',
  'transform-style', 'transform-box', 'perspective', 'perspective-origin', 'backface-visibility',
  'translate', 'rotate', 'scale', 'transition', 'transition-property', 'transition-duration',
  'transition-timing-function', 'transition-delay', 'transition-behavior', 'animation', 'animation-name',
  'animation-duration', 'animation-timing-function', 'animation-delay', 'animation-iteration-count',
  'animation-direction', 'animation-fill-mode', 'animation-play-state', 'animation-composition',
  '-webkit-transform', '-webkit-transform-origin', '-webkit-transform-style', '-webkit-perspective',
  '-webkit-perspective-origin', '-webkit-backface-visibility', '-webkit-transition',
  '-webkit-transition-property', '-webkit-transition-duration', '-webkit-transition-timing-function',
  '-webkit-transition-delay', '-webkit-animation', '-webkit-animation-name', '-webkit-animation-duration',
  '-webkit-animation-timing-function', '-webkit-animation-delay', '-webkit-animation-iteration-count',
  '-webkit-animation-direction', '-webkit-animation-fill-mode', '-webkit-animation-play-state',
  'table-layout', 'caption-side', 'empty-cells', 'columns', 'column-count', 'column-width', 'column-rule',
  'column-rule-color', 'column-rule-style', 'column-rule-width', 'column-span', 'column-fill',
  'break-inside', 'break-before', 'break-after', 'page-break-inside', 'page-break-before',
  'page-break-after', 'orphans', 'widows', 'content', 'quotes', 'counter-reset', 'counter-increment',
  'counter-set', 'cursor', 'pointer-events', 'touch-action', 'user-select', '-webkit-user-select',
  'scrollbar-color', 'scrollbar-width', 'scroll-behavior', 'scroll-margin', 'scroll-margin-top',
  'scroll-padding', 'scroll-padding-top', 'scroll-snap-align', 'scroll-snap-type', 'scroll-snap-stop',
  'resize', 'all', 'will-change', '-webkit-box-flex', '-webkit-box-pack', '-webkit-box-align',
  '-webkit-box-ordinal-group', '-webkit-align-items', '-webkit-align-content', '-webkit-align-self',
  '-webkit-justify-content', '-webkit-flex', '-webkit-flex-grow', '-webkit-flex-shrink',
  '-webkit-flex-basis', '-webkit-flex-direction', '-webkit-flex-wrap', '-webkit-flex-flow', '-webkit-order',
]);

type CssTokenType =
  | 'whitespace' | 'comment' | 'ident' | 'function' | 'at' | 'number' | 'string' | 'bad-string'
  | 'lbrace' | 'rbrace' | 'lparen' | 'rparen' | 'lbracket' | 'rbracket' | 'colon' | 'semicolon'
  | 'comma' | 'delim';

interface CssToken {
  type: CssTokenType;
  raw: string;
  value: string;
}

interface TokenizeResult {
  tokens: CssToken[];
  unterminatedComment: boolean;
}

interface ParseContext {
  warnings: WarningBag;
  rules: number;
  keyframes: number;
}

interface BlockParts {
  decls: string[];
  parts: string[];
}

interface AtRuleResult {
  css: string;
  next: number;
}

class WarningBag {
  private readonly counts = new Map<string, number>();

  add(message: string): void {
    this.addCount(message, 1);
  }

  addCount(message: string, count: number): void {
    if (!message || count <= 0) return;
    this.counts.set(message, (this.counts.get(message) ?? 0) + count);
  }

  finish(limit = LIMITS.warningLines): string[] {
    const out: string[] = [];
    let omitted = 0;
    for (const [message, count] of this.counts) {
      if (out.length >= limit) {
        omitted += count;
        continue;
      }
      out.push(count > 1 ? `${message} (x${count})` : message);
    }
    if (omitted > 0) out.push(`...and ${omitted} more warning(s) omitted`);
    return out;
  }
}

function toSource(input: unknown): string {
  if (typeof input === 'string') return input;
  return input == null ? '' : String(input);
}

function label(value: string, max = 32): string {
  return value.replace(/[^A-Za-z0-9_-]/g, '?').slice(0, max);
}

function isWhitespace(ch: string | undefined): boolean {
  return ch === ' ' || ch === '\n' || ch === '\r' || ch === '\t' || ch === '\f';
}

function isHexCode(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102);
}

function isNameStartCode(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code >= 128;
}

function isNameCode(code: number): boolean {
  return isNameStartCode(code) || (code >= 48 && code <= 57) || code === 45;
}

function isNameStartAt(src: string, index: number): boolean {
  if (index >= src.length) return false;
  return isNameStartCode(src.charCodeAt(index));
}

function isEscapeStart(src: string, index: number): boolean {
  if (src[index] !== '\\') return false;
  const next = src[index + 1];
  return next !== undefined && next !== '\n' && next !== '\r' && next !== '\f';
}

function startsIdentifier(src: string, index: number): boolean {
  const ch = src[index];
  if (!ch) return false;
  if (ch === '-') {
    const next = src[index + 1];
    return next === '-' || isNameStartAt(src, index + 1) || isEscapeStart(src, index + 1);
  }
  return isNameStartAt(src, index) || isEscapeStart(src, index);
}

function consumeEscape(src: string, index: number): { end: number; value: string } {
  let i = index + 1;
  let hex = '';
  while (i < src.length && hex.length < 6 && isHexCode(src.charCodeAt(i))) {
    hex += src[i];
    i++;
  }
  if (hex) {
    if (i < src.length && isWhitespace(src[i])) {
      i += src[i] === '\r' && src[i + 1] === '\n' ? 2 : 1;
    }
    let point = Number.parseInt(hex, 16);
    if (!point || point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff)) point = 0xfffd;
    return { end: i, value: String.fromCodePoint(point) };
  }
  if (i >= src.length) return { end: i, value: '\ufffd' };
  return { end: i + 1, value: src[i] };
}

function consumeIdentifier(src: string, index: number): { end: number; value: string } {
  let i = index;
  let value = '';
  while (i < src.length) {
    const ch = src[i];
    if (isNameCode(src.charCodeAt(i))) {
      value += ch;
      i++;
    } else if (ch === '\\' && isEscapeStart(src, i)) {
      const escaped = consumeEscape(src, i);
      value += escaped.value;
      i = escaped.end;
    } else {
      break;
    }
  }
  return { end: i, value };
}

function tokenize(src: string): TokenizeResult {
  const tokens: CssToken[] = [];
  let unterminatedComment = false;
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (isWhitespace(ch)) {
      const start = i;
      while (i < src.length && isWhitespace(src[i])) i++;
      tokens.push({ type: 'whitespace', raw: src.slice(start, i), value: '' });
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      if (end < 0) {
        unterminatedComment = true;
        tokens.push({ type: 'comment', raw: src.slice(i), value: '' });
        i = src.length;
      } else {
        tokens.push({ type: 'comment', raw: src.slice(i, end + 2), value: '' });
        i = end + 2;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      const start = i;
      i++;
      let bad = false;
      let closed = false;
      while (i < src.length) {
        const c = src[i];
        if (c === quote) {
          i++;
          closed = true;
          break;
        }
        if (c === '\\') {
          const next = src[i + 1];
          if (next === undefined) {
            i++;
            bad = true;
            break;
          }
          if (next === '\n' || next === '\f') {
            i += 2;
            continue;
          }
          if (next === '\r') {
            i += src[i + 2] === '\n' ? 3 : 2;
            continue;
          }
          i = consumeEscape(src, i).end;
          continue;
        }
        if (c === '\n' || c === '\r' || c === '\f') {
          bad = true;
          break;
        }
        i++;
      }
      if (!closed) bad = true;
      tokens.push({ type: bad ? 'bad-string' : 'string', raw: src.slice(start, i), value: '' });
      continue;
    }
    if (ch === '@') {
      if (startsIdentifier(src, i + 1)) {
        const ident = consumeIdentifier(src, i + 1);
        tokens.push({ type: 'at', raw: src.slice(i, ident.end), value: ident.value.toLowerCase() });
        i = ident.end;
        continue;
      }
    }
    if (startsIdentifier(src, i)) {
      const ident = consumeIdentifier(src, i);
      if (src[ident.end] === '(') {
        tokens.push({ type: 'function', raw: src.slice(i, ident.end + 1), value: ident.value.toLowerCase() });
        i = ident.end + 1;
      } else {
        tokens.push({ type: 'ident', raw: src.slice(i, ident.end), value: ident.value });
        i = ident.end;
      }
      continue;
    }
    NUMBER_RE.lastIndex = i;
    const number = NUMBER_RE.exec(src);
    if (number) {
      tokens.push({ type: 'number', raw: number[0], value: number[0] });
      i += number[0].length;
      continue;
    }
    const punctuation = PUNCTUATION[ch];
    if (punctuation) {
      tokens.push({ type: punctuation, raw: ch, value: ch });
      i++;
      continue;
    }
    tokens.push({ type: 'delim', raw: ch, value: ch });
    i++;
  }
  return { tokens, unterminatedComment };
}

function isTrivia(token: CssToken): boolean {
  return token.type === 'whitespace' || token.type === 'comment';
}

function trimTrivia(tokens: CssToken[], start: number, end: number): [number, number] {
  while (start < end && isTrivia(tokens[start])) start++;
  while (end > start && isTrivia(tokens[end - 1])) end--;
  return [start, end];
}

function joinRaw(tokens: CssToken[], start: number, end: number): string {
  let out = '';
  for (let i = start; i < end; i++) out += tokens[i].raw;
  return out;
}

function meaningfulTokens(tokens: CssToken[], start: number, end: number): CssToken[] {
  const out: CssToken[] = [];
  for (let i = start; i < end; i++) if (!isTrivia(tokens[i])) out.push(tokens[i]);
  return out;
}

function findBlockStart(tokens: CssToken[], start: number, end: number): { open: number; terminator: number } {
  let paren = 0;
  let bracket = 0;
  for (let i = start; i < end; i++) {
    const token = tokens[i];
    if (token.type === 'function' || token.type === 'lparen') paren++;
    else if (token.type === 'rparen' && paren > 0) paren--;
    else if (token.type === 'lbracket') bracket++;
    else if (token.type === 'rbracket' && bracket > 0) bracket--;
    if (paren === 0 && bracket === 0) {
      if (token.type === 'lbrace') return { open: i, terminator: -1 };
      if (token.type === 'semicolon' || token.type === 'rbrace') return { open: -1, terminator: i };
    }
  }
  return { open: -1, terminator: end };
}

function findMatchingBrace(tokens: CssToken[], open: number, end: number): number {
  let depth = 1;
  for (let i = open + 1; i < end; i++) {
    const type = tokens[i].type;
    if (type === 'lbrace') depth++;
    else if (type === 'rbrace') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function afterAtRule(tokens: CssToken[], scan: { open: number; terminator: number }, end: number): number {
  if (scan.open >= 0) {
    const close = findMatchingBrace(tokens, scan.open, end);
    return close >= 0 ? close + 1 : end;
  }
  return scan.terminator < end ? scan.terminator + 1 : end;
}

function normalizeMediaCondition(tokens: CssToken[], start: number, end: number, ctx: ParseContext): string | null {
  let normalized = '';
  for (let i = start; i < end; i++) {
    const token = tokens[i];
    if (token.type === 'comment' || token.type === 'whitespace') normalized += ' ';
    else normalized += token.raw;
  }
  normalized = normalized.replace(/\s+/g, ' ').trim();
  let paren = 0;
  let balanced = true;
  for (const ch of normalized) {
    if (ch === '(') paren++;
    else if (ch === ')') {
      paren--;
      if (paren < 0) balanced = false;
    }
  }
  if (
    !normalized || normalized.length > LIMITS.mediaChars || !balanced || paren !== 0 ||
    !MEDIA_CHARS.test(normalized) || MEDIA_BLOCKED_WORDS.test(normalized) || normalized.includes('</')
  ) {
    ctx.warnings.add('Dropped CSS @media rule with an unsupported condition');
    return null;
  }
  const raw = joinRaw(tokens, start, end).trim();
  return raw || null;
}

function validateKeyframeSelector(raw: string): boolean {
  const parts = raw.split(',');
  if (!parts.length) return false;
  for (const part of parts) {
    const value = part.trim();
    if (/^(?:from|to)$/i.test(value)) continue;
    const match = /^([+-]?(?:\d+(?:\.\d+)?|\.\d+))%$/.exec(value);
    if (!match) return false;
    const number = Number(match[1]);
    if (!Number.isFinite(number) || number < 0 || number > 100) return false;
  }
  return true;
}

function parseKeyframes(tokens: CssToken[], start: number, end: number, depth: number, ctx: ParseContext): string {
  const rules: string[] = [];
  let i = start;
  while (i < end) {
    while (i < end && isTrivia(tokens[i])) i++;
    if (i >= end) break;
    if (tokens[i].type === 'semicolon') {
      i++;
      continue;
    }
    if (tokens[i].type === 'at') {
      ctx.warnings.add(`Blocked CSS at-rule inside @keyframes: @${label(tokens[i].value)}`);
      i = afterAtRule(tokens, findBlockStart(tokens, i + 1, end), end);
      continue;
    }
    const scan = findBlockStart(tokens, i, end);
    if (scan.open < 0) {
      if (scan.terminator < end) {
        ctx.warnings.add('Dropped malformed CSS @keyframes content');
        i = scan.terminator + 1;
        continue;
      }
      break;
    }
    const close = findMatchingBrace(tokens, scan.open, end);
    if (close < 0) {
      ctx.warnings.add('Dropped unclosed CSS @keyframes rule');
      break;
    }
    const selector = meaningfulTokens(tokens, i, scan.open).map((token) => token.raw).join('');
    if (!validateKeyframeSelector(selector)) {
      ctx.warnings.add('Dropped invalid CSS keyframe selector');
      i = close + 1;
      continue;
    }
    const parts = parseDeclarationBlock(tokens, scan.open + 1, close, depth, ctx, null);
    if (parts.decls.length) rules.push(`${selector} { ${parts.decls.join(' ')} }`);
    i = close + 1;
  }
  return rules.join('\n');
}

function parseAtRule(tokens: CssToken[], index: number, end: number, depth: number, ctx: ParseContext): AtRuleResult {
  const token = tokens[index];
  const name = token.value;
  const safeName = label(name);
  const scan = findBlockStart(tokens, index + 1, end);
  const next = afterAtRule(tokens, scan, end);

  if (name === 'import') {
    ctx.warnings.add('Blocked CSS @import');
    return { css: '', next };
  }
  if (name === 'charset') {
    ctx.warnings.add('Dropped CSS @charset');
    return { css: '', next };
  }
  if (name === 'font-face') {
    ctx.warnings.add('Blocked CSS @font-face');
    return { css: '', next };
  }
  if (name === 'keyframes' || name === '-webkit-keyframes') {
    if (scan.open < 0) {
      ctx.warnings.add(`Dropped invalid CSS @${safeName} rule`);
      return { css: '', next };
    }
    const close = findMatchingBrace(tokens, scan.open, end);
    if (close < 0) {
      ctx.warnings.add(`Dropped unclosed CSS @${safeName} rule`);
      return { css: '', next: end };
    }
    if (ctx.keyframes >= LIMITS.keyframes) {
      ctx.warnings.add('Dropped CSS @keyframes: keyframe limit reached');
      return { css: '', next: close + 1 };
    }
    const nameTokens = meaningfulTokens(tokens, index + 1, scan.open);
    if (nameTokens.length !== 1 || nameTokens[0].type !== 'ident' || !PLAIN_KEYFRAMES_NAME.test(nameTokens[0].value)) {
      ctx.warnings.add('Dropped CSS @keyframes with an invalid name');
      return { css: '', next: close + 1 };
    }
    const animationName = nameTokens[0].value;
    const body = parseKeyframes(tokens, scan.open + 1, close, depth + 1, ctx);
    if (!body) return { css: '', next: close + 1 };
    ctx.keyframes++;
    const printedName = name === '-webkit-keyframes' ? '-webkit-keyframes' : 'keyframes';
    return { css: `@${printedName} ${animationName} { ${body} }`, next: close + 1 };
  }
  if (name === 'media') {
    if (scan.open < 0) {
      ctx.warnings.add('Dropped invalid CSS @media rule');
      return { css: '', next };
    }
    const close = findMatchingBrace(tokens, scan.open, end);
    if (close < 0) {
      ctx.warnings.add('Dropped unclosed CSS @media rule');
      return { css: '', next: end };
    }
    if (depth >= LIMITS.nesting) {
      ctx.warnings.add('Dropped CSS @media: nesting limit reached');
      return { css: '', next: close + 1 };
    }
    const condition = normalizeMediaCondition(tokens, index + 1, scan.open, ctx);
    if (!condition) return { css: '', next: close + 1 };
    const inner = parseRuleList(tokens, scan.open + 1, close, depth + 1, ctx);
    return { css: inner ? `@media ${condition} { ${inner} }` : '', next: close + 1 };
  }
  ctx.warnings.add(`Blocked CSS at-rule @${safeName}`);
  return { css: '', next };
}

function validateSelector(selector: string): boolean {
  const scan = tokenize(selector);
  if (scan.unterminatedComment) return false;
  let paren = 0;
  let bracket = 0;
  let previous: CssToken | null = null;
  let meaningful = 0;
  for (const token of scan.tokens) {
    if (isTrivia(token)) continue;
    meaningful++;
    if (token.type === 'function') {
      if (previous?.type === 'colon' && HOST_PSEUDOS.has(token.value.toLowerCase())) return false;
      if (DANGEROUS_VALUE_NAMES.has(token.value)) return false;
      paren++;
      if (paren > LIMITS.functionDepth) return false;
    } else if (token.type === 'lparen') {
      paren++;
      if (paren > LIMITS.functionDepth) return false;
    } else if (token.type === 'rparen') {
      if (paren === 0) return false;
      paren--;
    } else if (token.type === 'lbracket') {
      bracket++;
      if (bracket > LIMITS.bracketDepth) return false;
    } else if (token.type === 'rbracket') {
      if (bracket === 0) return false;
      bracket--;
    } else if (token.type === 'ident') {
      if (previous?.type === 'colon' && HOST_PSEUDOS.has(token.value.toLowerCase())) return false;
    } else if (token.type === 'at' || token.type === 'semicolon' || token.type === 'lbrace' || token.type === 'rbrace' || token.type === 'bad-string') {
      return false;
    } else if (token.type === 'delim' && token.raw === '\\') {
      return false;
    }
    previous = token;
  }
  return meaningful > 0 && paren === 0 && bracket === 0;
}

function sanitizeSelectorList(raw: string, warnings: WarningBag): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    warnings.add('Dropped CSS rule with an empty selector');
    return null;
  }
  if (trimmed.length > LIMITS.selectorChars * LIMITS.selectorsPerRule) {
    warnings.add('Dropped CSS rule: selector list is too long');
    return null;
  }
  const tokens = tokenize(trimmed).tokens;
  const segments: CssToken[][] = [];
  let segmentStart = 0;
  let paren = 0;
  let bracket = 0;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.type === 'function' || token.type === 'lparen') paren++;
    else if (token.type === 'rparen' && paren > 0) paren--;
    else if (token.type === 'lbracket') bracket++;
    else if (token.type === 'rbracket' && bracket > 0) bracket--;
    if (token.type === 'comma' && paren === 0 && bracket === 0) {
      segments.push(tokens.slice(segmentStart, i));
      segmentStart = i + 1;
    }
  }
  segments.push(tokens.slice(segmentStart));
  if (segments.length > LIMITS.selectorsPerRule) {
    warnings.add('Dropped CSS rule: too many selectors');
    return null;
  }
  const selectors: string[] = [];
  for (const segment of segments) {
    const source = joinRaw(segment, 0, segment.length).trim();
    if (!source) {
      warnings.add('Dropped CSS rule with an empty selector');
      return null;
    }
    if (source.length > LIMITS.selectorChars) {
      warnings.add('Dropped CSS rule: selector is too long');
      return null;
    }
    const mapped = source.replace(ROOT_PREFIX_RE, ROOT_SELECTOR);
    if (!validateSelector(mapped)) {
      warnings.add('Dropped CSS rule with a disallowed or malformed selector');
      return null;
    }
    selectors.push(mapped);
  }
  return selectors.join(', ');
}

function validateValue(tokens: CssToken[], start: number, end: number, property: string, ctx: ParseContext, description: string): boolean {
  let paren = 0;
  let bracket = 0;
  for (let i = start; i < end; i++) {
    const token = tokens[i];
    if (isTrivia(token)) continue;
    if (token.type === 'function') {
      if (!ALLOWED_FUNCTIONS.has(token.value)) {
        ctx.warnings.add(`Blocked CSS function ${label(token.value)}() in ${description}`);
        return false;
      }
      paren++;
      if (paren > LIMITS.functionDepth) {
        ctx.warnings.add(`Dropped CSS value for ${description}: function nesting is too deep`);
        return false;
      }
    } else if (token.type === 'lparen') {
      paren++;
      if (paren > LIMITS.functionDepth) {
        ctx.warnings.add(`Dropped CSS value for ${description}: function nesting is too deep`);
        return false;
      }
    } else if (token.type === 'rparen') {
      if (paren === 0) {
        ctx.warnings.add(`Dropped CSS value for ${description}: unbalanced parentheses`);
        return false;
      }
      paren--;
    } else if (token.type === 'lbracket') {
      bracket++;
      if (bracket > LIMITS.bracketDepth) {
        ctx.warnings.add(`Dropped CSS value for ${description}: bracket nesting is too deep`);
        return false;
      }
    } else if (token.type === 'rbracket') {
      if (bracket === 0) {
        ctx.warnings.add(`Dropped CSS value for ${description}: unbalanced brackets`);
        return false;
      }
      bracket--;
    } else if (token.type === 'ident') {
      if (DANGEROUS_VALUE_NAMES.has(token.value.toLowerCase())) {
        ctx.warnings.add(`Blocked CSS token ${label(token.value)} in ${description}`);
        return false;
      }
    } else if (token.type === 'at' || token.type === 'lbrace' || token.type === 'rbrace' || token.type === 'semicolon' || token.type === 'bad-string') {
      ctx.warnings.add(`Dropped CSS value for ${description}: disallowed token`);
      return false;
    } else if (token.type === 'delim' && (token.raw === '!' || token.raw === '<' || token.raw === '>' || token.raw === '@' || token.raw === '\\')) {
      ctx.warnings.add(`Dropped CSS value for ${description}: disallowed character`);
      return false;
    }
  }
  if (paren !== 0 || bracket !== 0) {
    ctx.warnings.add(`Dropped CSS value for ${description}: unbalanced brackets`);
    return false;
  }
  if (property === 'position') {
    const meaningful = meaningfulTokens(tokens, start, end);
    if (meaningful.length !== 1 || meaningful[0].type !== 'ident' || !POSITION_VALUES.has(meaningful[0].value.toLowerCase())) {
      ctx.warnings.add('Blocked CSS position value (only static, relative, and absolute are allowed)');
      return false;
    }
  }
  if (property === 'background' || property === 'background-attachment') {
    for (let i = start; i < end; i++) {
      const token = tokens[i];
      if (token.type === 'ident' && token.value.toLowerCase() === 'fixed') {
        ctx.warnings.add('Blocked CSS viewport-fixed background');
        return false;
      }
    }
  }
  return true;
}

function sanitizeDeclaration(tokens: CssToken[], start: number, end: number, ctx: ParseContext): string {
  const [a, b] = trimTrivia(tokens, start, end);
  if (a >= b) return '';
  const propertyToken = tokens[a];
  if (propertyToken.type !== 'ident') {
    ctx.warnings.add('Dropped malformed CSS declaration');
    return '';
  }
  let property: string;
  let outputProperty: string;
  if (propertyToken.raw.startsWith('--')) {
    if (!PLAIN_CUSTOM_PROPERTY.test(propertyToken.raw)) {
      ctx.warnings.add('Dropped unsafe CSS custom property name');
      return '';
    }
    property = propertyToken.raw;
    outputProperty = propertyToken.raw;
  } else {
    property = propertyToken.value.toLowerCase();
    if (!ALLOWED_PROPERTIES.has(property)) {
      ctx.warnings.add(`Dropped CSS property: ${label(property)}`);
      return '';
    }
    outputProperty = property;
  }
  let colon = a + 1;
  while (colon < b && isTrivia(tokens[colon])) colon++;
  if (colon >= b || tokens[colon].type !== 'colon') {
    ctx.warnings.add('Dropped malformed CSS declaration');
    return '';
  }
  let [valueStart, valueEnd] = trimTrivia(tokens, colon + 1, b);
  if (valueStart >= valueEnd) return '';

  let important = false;
  let last = valueEnd - 1;
  while (last >= valueStart && isTrivia(tokens[last])) last--;
  if (last >= valueStart && tokens[last].type === 'ident' && tokens[last].value.toLowerCase() === 'important') {
    let bang = last - 1;
    while (bang >= valueStart && isTrivia(tokens[bang])) bang--;
    if (bang >= valueStart && tokens[bang].type === 'delim' && tokens[bang].raw === '!') {
      important = true;
      [valueStart, valueEnd] = trimTrivia(tokens, valueStart, bang);
    }
  }
  if (valueStart >= valueEnd) return '';

  const value = joinRaw(tokens, valueStart, valueEnd).trim();
  const description = property.startsWith('--') ? `custom property ${property}` : property;
  if (value.length > LIMITS.valueChars) {
    ctx.warnings.add(`Dropped CSS value for ${label(description)}: value is too long`);
    return '';
  }
  if (!validateValue(tokens, valueStart, valueEnd, property, ctx, description)) return '';
  return `${outputProperty}: ${value}${important ? ' !important' : ''};`;
}

function parseDeclarationBlock(
  tokens: CssToken[],
  start: number,
  end: number,
  depth: number,
  ctx: ParseContext,
  selector: string | null,
): BlockParts {
  const decls: string[] = [];
  const parts: string[] = [];
  let pending: string[] = [];
  let i = start;
  let statementStart = start;
  let paren = 0;
  let bracket = 0;

  const flushPending = (): void => {
    if (selector !== null && pending.length) parts.push(`${selector} { ${pending.join(' ')} }`);
    pending = [];
  };

  const processStatement = (from: number, to: number): void => {
    const [a, b] = trimTrivia(tokens, from, to);
    if (a >= b) return;
    if (tokens[a].type === 'at') {
      ctx.warnings.add(`Blocked CSS at-rule inside a style rule: @${label(tokens[a].value)}`);
      return;
    }
    const declaration = sanitizeDeclaration(tokens, a, b, ctx);
    if (!declaration) return;
    decls.push(declaration);
    if (selector !== null) pending.push(declaration);
  };

  const processNested = (headerStart: number, open: number, close: number): void => {
    const header = meaningfulTokens(tokens, headerStart, open);
    if (!header.length) return;
    if (header[0].type !== 'at') {
      ctx.warnings.add(selector === null
        ? 'Dropped nested CSS rule inside @keyframes'
        : 'Dropped nested CSS rule (CSS nesting is not supported)');
      return;
    }
    const name = header[0].value;
    if (name !== 'media' || selector === null) {
      ctx.warnings.add(`Blocked CSS at-rule inside a style rule: @${label(name)}`);
      return;
    }
    if (depth >= LIMITS.nesting) {
      ctx.warnings.add('Dropped nested CSS @media: nesting limit reached');
      return;
    }
    let firstAt = headerStart;
    while (firstAt < open && tokens[firstAt] !== header[0]) firstAt++;
    const condition = normalizeMediaCondition(tokens, firstAt + 1, open, ctx);
    if (!condition) return;
    flushPending();
    const inner = parseDeclarationBlock(tokens, open + 1, close, depth + 1, ctx, selector);
    if (inner.parts.length) parts.push(`@media ${condition} { ${inner.parts.join('\n')} }`);
  };

  while (i < end) {
    const token = tokens[i];
    if (token.type === 'comment') {
      i++;
      continue;
    }
    if (token.type === 'function' || token.type === 'lparen') paren++;
    else if (token.type === 'rparen' && paren > 0) paren--;
    else if (token.type === 'lbracket') bracket++;
    else if (token.type === 'rbracket' && bracket > 0) bracket--;

    if (paren === 0 && bracket === 0) {
      if (token.type === 'semicolon') {
        processStatement(statementStart, i);
        statementStart = i + 1;
        i++;
        continue;
      }
      if (token.type === 'lbrace') {
        const close = findMatchingBrace(tokens, i, end);
        if (close < 0) {
          ctx.warnings.add('Dropped malformed CSS block');
          flushPending();
          return { decls, parts };
        }
        processNested(statementStart, i, close);
        i = close + 1;
        statementStart = i;
        continue;
      }
    }
    i++;
  }
  if (statementStart < end) processStatement(statementStart, end);
  flushPending();
  return { decls, parts };
}

function parseQualifiedRule(tokens: CssToken[], open: number, close: number, selector: string, depth: number, ctx: ParseContext): string {
  if (depth > LIMITS.nesting) {
    ctx.warnings.add('Dropped CSS rule: nesting limit reached');
    return '';
  }
  const result = parseDeclarationBlock(tokens, open + 1, close, depth, ctx, selector);
  if (!result.parts.length) return '';
  ctx.rules++;
  return result.parts.join('\n');
}

function parseRuleList(tokens: CssToken[], start: number, end: number, depth: number, ctx: ParseContext): string {
  const out: string[] = [];
  let i = start;
  while (i < end) {
    while (i < end && isTrivia(tokens[i])) i++;
    if (i >= end) break;
    const token = tokens[i];
    if (token.type === 'at') {
      const result = parseAtRule(tokens, i, end, depth, ctx);
      if (result.css) out.push(result.css);
      i = Math.max(result.next, i + 1);
      continue;
    }
    if (token.type === 'semicolon' || token.type === 'rbrace') {
      ctx.warnings.add('Dropped stray CSS token');
      i++;
      continue;
    }
    const scan = findBlockStart(tokens, i, end);
    if (scan.open < 0) {
      ctx.warnings.add('Dropped malformed CSS rule');
      if (scan.terminator >= end) break;
      i = scan.terminator + 1;
      continue;
    }
    const close = findMatchingBrace(tokens, scan.open, end);
    if (close < 0) {
      ctx.warnings.add('Dropped CSS rule with an unclosed block');
      break;
    }
    const selector = sanitizeSelectorList(joinRaw(tokens, i, scan.open), ctx.warnings);
    if (selector) {
      if (ctx.rules >= LIMITS.rules) {
        ctx.warnings.add('Dropped CSS rule: stylesheet rule limit reached');
      } else {
        const css = parseQualifiedRule(tokens, scan.open, close, selector, depth + 1, ctx);
        if (css) out.push(css);
      }
    }
    i = close + 1;
  }
  return out.join('\n');
}

function collectInlineDeclarations(tokens: CssToken[], start: number, end: number, ctx: ParseContext): string {
  const out: string[] = [];
  let segmentStart = start;
  let paren = 0;
  let bracket = 0;
  const process = (from: number, to: number): void => {
    const [a, b] = trimTrivia(tokens, from, to);
    if (a >= b) return;
    if (tokens[a].type === 'at') {
      ctx.warnings.add(`Blocked CSS at-rule in an inline style: @${label(tokens[a].value)}`);
      return;
    }
    const declaration = sanitizeDeclaration(tokens, a, b, ctx);
    if (declaration) out.push(declaration);
  };
  for (let i = start; i < end; i++) {
    const token = tokens[i];
    if (token.type === 'function' || token.type === 'lparen') paren++;
    else if (token.type === 'rparen' && paren > 0) paren--;
    else if (token.type === 'lbracket') bracket++;
    else if (token.type === 'rbracket' && bracket > 0) bracket--;
    if (token.type === 'semicolon' && paren === 0 && bracket === 0) {
      process(segmentStart, i);
      segmentStart = i + 1;
    }
  }
  process(segmentStart, end);
  return out.join(' ');
}

export function sanitizeCardCss(input: unknown): CardCssResult {
  const raw = toSource(input).replace(/\u0000/g, '\ufffd');
  const warnings = new WarningBag();
  if (!raw.trim()) return { css: '', warnings: [] };
  if (raw.length > LIMITS.cssChars) {
    return { css: '', warnings: [`CSS omitted: input exceeds ${LIMITS.cssChars} characters.`] };
  }
  const scan = tokenize(raw);
  if (scan.unterminatedComment) {
    return { css: '', warnings: ['CSS omitted: unterminated comment.'] };
  }
  const ctx: ParseContext = { warnings, rules: 0, keyframes: 0 };
  const css = parseRuleList(scan.tokens, 0, scan.tokens.length, 0, ctx);
  return { css, warnings: warnings.finish() };
}

export function sanitizeCardInlineStyle(input: unknown): CardCssResult {
  const raw = toSource(input).replace(/\u0000/g, '\ufffd');
  const warnings = new WarningBag();
  if (!raw.trim()) return { css: '', warnings: [] };
  if (raw.length > LIMITS.inlineChars) {
    return { css: '', warnings: [`Inline CSS omitted: input exceeds ${LIMITS.inlineChars} characters.`] };
  }
  const scan = tokenize(raw);
  if (scan.unterminatedComment) {
    return { css: '', warnings: ['Inline CSS omitted: unterminated comment.'] };
  }
  const ctx: ParseContext = { warnings, rules: 0, keyframes: 0 };
  const css = collectInlineDeclarations(scan.tokens, 0, scan.tokens.length, ctx);
  return { css, warnings: warnings.finish() };
}
