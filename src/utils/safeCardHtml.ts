import { CARD_ROOT_CLASS, sanitizeCardCss, sanitizeCardInlineStyle } from './safeCardCss';

export interface CardDocument {
  html: string;
  css: string;
  warnings: string[];
}

export type CardActionName = 'set' | 'inc' | 'delete' | 'roll';

/**
 * Declarative action requested by a `data-itavern-action` control, shaped as the
 * backend card-action payload ({action,name,value,by,formula}); never evaluated here.
 */
export interface CardActionSpec {
  action: CardActionName;
  name?: string;
  value?: unknown;
  by?: number;
  formula?: string;
}

export interface CreateCardFrameOptions {
  mode?: 'open' | 'closed';
  document?: Document;
  onWarning?: (warning: string) => void;
  onAction?: (actionSpec: CardActionSpec) => void | Promise<void>;
  initialVariables?: Record<string, unknown>;
}

export interface CardFrameFeatures {
  actions: number;
  bindings: number;
}

export const CARD_ACTION_ATTR = 'data-itavern-action';
export const CARD_VAR_ATTR = 'data-itavern-var';
export const CARD_VALUE_ATTR = 'data-itavern-value';
export const CARD_BY_ATTR = 'data-itavern-by';
export const CARD_FORMULA_ATTR = 'data-itavern-formula';
export const CARD_TEXT_ATTR = 'data-itavern-text';
export const CARD_EMPTY_ATTR = 'data-itavern-empty';

const LIMITS = {
  htmlChars: 512 * 1024,
  elements: 3000,
  depth: 64,
  attributes: 32,
  classTokens: 16,
  classesChars: 256,
  idChars: 128,
  titleChars: 512,
  nameChars: 64,
  dataChars: 1024,
  ariaChars: 256,
  valueChars: 1024,
  inlineStyleChars: 8 * 1024,
  dataImageChars: 384 * 1024,
  warningLines: 24,
} as const;

const ALLOWED_TAGS = new Set([
  'a', 'abbr', 'address', 'article', 'aside', 'b', 'bdi', 'bdo', 'big', 'blockquote', 'br', 'button',
  'caption', 'center', 'cite', 'code', 'col', 'colgroup', 'dd', 'del', 'details', 'dfn', 'dialog', 'div',
  'dl', 'dt', 'em', 'fieldset', 'figcaption', 'figure', 'footer', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'header', 'hr', 'i', 'img', 'input', 'ins', 'kbd', 'label', 'legend', 'li', 'main', 'mark', 'menu',
  'meter', 'nav', 'ol', 'optgroup', 'option', 'output', 'p', 'pre', 'progress', 'q', 'rp', 'rt', 'ruby',
  's', 'samp', 'search', 'section', 'select', 'small', 'span', 'strong', 'sub', 'summary', 'sup', 'table',
  'tbody', 'td', 'textarea', 'tfoot', 'th', 'thead', 'time', 'tr', 'u', 'ul', 'var', 'wbr',
]);

const DROP_WITH_CONTENT = new Set([
  'applet', 'area', 'audio', 'base', 'canvas', 'embed', 'frame', 'frameset', 'fencedframe', 'iframe',
  'link', 'map', 'math', 'meta', 'noembed', 'noframes', 'noscript', 'object', 'param', 'picture', 'portal',
  'script', 'slot', 'source', 'style', 'svg', 'template', 'title', 'track', 'video', 'xmp',
]);

const VOID_TAGS = new Set(['br', 'col', 'hr', 'img', 'input', 'wbr']);
const FORBIDDEN_INPUT_TYPES = new Set(['file', 'image', 'password']);
const ALLOWED_INPUT_TYPES = new Set([
  'button', 'checkbox', 'color', 'date', 'datetime-local', 'email', 'hidden', 'month', 'number', 'radio',
  'range', 'reset', 'search', 'submit', 'tel', 'text', 'time', 'url', 'week',
]);
const GLOBAL_ATTRS = new Set(['class', 'id', 'title', 'lang', 'dir', 'hidden', 'inert', 'role', 'style', 'tabindex']);
const BOOLEAN_ATTRS = new Set(['open', 'disabled', 'checked', 'readonly', 'required', 'multiple', 'selected']);

const CLASS_RE = /^-{0,2}[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const ID_RE = /^-{0,2}[A-Za-z_][A-Za-z0-9_-]{0,127}$/;
const NAME_RE = /^[A-Za-z_][A-Za-z0-9_.:-]{0,63}$/;
const LANG_RE = /^[A-Za-z]{1,8}(?:-[A-Za-z0-9]{1,8})*$/;
const ROLE_RE = /^[A-Za-z][A-Za-z0-9-]*(?: [A-Za-z][A-Za-z0-9-]*){0,3}$/;
const DATETIME_RE = /^[0-9A-Za-z:+. -]{1,64}$/;
const NUMBER_RE = /^[+-]?(?:\d{1,9}(?:\.\d{1,6})?|\.\d{1,6})$/;
const INPUT_DATE_RE = /^(?:\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?)?|\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?|\d{4}-\d{2}|\d{4}-W\d{2})$/;
const DIMENSION_RE = /^(\d{1,4})(?:\.(\d{1,2}))?(%?)$/;
const DATA_IMAGE_RE = /^data:image\/(png|jpe?g|gif|webp|avif);base64,([A-Za-z0-9+/]+={0,2})$/i;

function attrSet(...names: string[]): ReadonlySet<string> {
  return new Set(names);
}
const EMPTY_ATTRS: ReadonlySet<string> = new Set();
const TAG_ATTRS: Record<string, ReadonlySet<string>> = {
  a: attrSet('href'),
  img: attrSet('src', 'alt', 'width', 'height'),
  table: attrSet('width', 'height', 'align'),
  caption: attrSet('align'),
  colgroup: attrSet('span', 'width', 'align', 'valign'),
  col: attrSet('span', 'width', 'align', 'valign'),
  thead: attrSet('align', 'valign'),
  tbody: attrSet('align', 'valign'),
  tfoot: attrSet('align', 'valign'),
  tr: attrSet('align', 'valign'),
  td: attrSet('colspan', 'rowspan', 'headers', 'width', 'height', 'align', 'valign'),
  th: attrSet('colspan', 'rowspan', 'headers', 'scope', 'abbr', 'width', 'height', 'align', 'valign'),
  ol: attrSet('start', 'type', 'reversed'),
  li: attrSet('value'),
  details: attrSet('open'),
  dialog: attrSet('open'),
  time: attrSet('datetime'),
  label: attrSet('for'),
  button: attrSet('type', 'name', 'value', 'disabled'),
  input: attrSet('type', 'name', 'value', 'placeholder', 'disabled', 'checked', 'readonly', 'required', 'min', 'max', 'step', 'minlength', 'maxlength', 'size', 'multiple'),
  select: attrSet('name', 'disabled', 'required', 'multiple', 'size'),
  option: attrSet('value', 'selected', 'disabled', 'label'),
  optgroup: attrSet('label', 'disabled'),
  textarea: attrSet('name', 'rows', 'cols', 'placeholder', 'disabled', 'readonly', 'required', 'maxlength', 'minlength', 'wrap'),
  fieldset: attrSet('name', 'disabled'),
  output: attrSet('name', 'for'),
  progress: attrSet('value', 'max'),
  meter: attrSet('value', 'min', 'max', 'low', 'high', 'optimum'),
};

const BASELINE_CSS = `
:where(.${CARD_ROOT_CLASS}) {
  all: initial;
  display: block;
  box-sizing: border-box;
  width: auto;
  max-width: 100%;
  min-width: 0;
  margin: 0;
  padding: 0;
  border: 0;
  color: #1f2937;
  font-family: system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
  font-size: 16px;
  font-weight: 400;
  font-style: normal;
  line-height: 1.5;
  letter-spacing: normal;
  word-spacing: normal;
  text-align: left;
  text-indent: 0;
  text-transform: none;
  white-space: normal;
  direction: ltr;
  unicode-bidi: isolate;
  color-scheme: light;
  background: transparent;
  overflow-wrap: break-word;
  -webkit-text-size-adjust: 100%;
  text-size-adjust: 100%;
}
`;

const BOUNDARY_STYLES: ReadonlyArray<readonly [string, string]> = [
  ['display', 'block'],
  ['position', 'relative'],
  ['box-sizing', 'border-box'],
  ['width', 'auto'],
  ['height', 'auto'],
  ['max-width', '100%'],
  ['min-width', '0'],
  ['margin', '0'],
  ['padding', '0'],
  ['border', '0'],
  ['background', 'transparent'],
  ['contain', 'layout paint'],
  ['overflow', 'clip'],
  ['isolation', 'isolate'],
  ['opacity', '1'],
  ['visibility', 'visible'],
  ['transform', 'none'],
  ['filter', 'none'],
  ['clip-path', 'none'],
  ['z-index', 'auto'],
  ['direction', 'ltr'],
  ['unicode-bidi', 'isolate'],
];

interface SanitizerState {
  outDoc: Document;
  log: WarningLog;
  elements: number;
  stopped: boolean;
  droppedTags: Map<string, number>;
  unwrappedTags: Map<string, number>;
  forms: number;
  eventAttrs: number;
  disallowedAttrs: number;
  invalidAttrs: number;
  invalidClasses: number;
  disallowedInputs: number;
  unsafeUrls: number;
  unsafeImages: number;
}

class WarningLog {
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

function safeTag(tag: string): string {
  const cleaned = tag.replace(/[^A-Za-z0-9_-]/g, '?').slice(0, 32);
  return cleaned || '?';
}

function stripControls(value: string): string {
  return value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, '');
}

function clampText(raw: string, max: number): string {
  return stripControls(raw).replace(/\r\n?/g, '\n').trim().slice(0, max);
}

function cleanClasses(raw: string, state: SanitizerState): string {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const token of stripControls(raw).split(/\s+/)) {
    if (!token) continue;
    if (out.length >= LIMITS.classTokens || !CLASS_RE.test(token)) {
      state.invalidClasses++;
      continue;
    }
    if (!seen.has(token)) {
      seen.add(token);
      out.push(token);
    }
  }
  if (out.join(' ').length > LIMITS.classesChars) {
    state.invalidClasses++;
    return '';
  }
  return out.join(' ');
}

function cleanIdList(raw: string, maxItems: number): string {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const token of stripControls(raw).split(/\s+/)) {
    if (!token) continue;
    if (!ID_RE.test(token)) continue;
    if (!seen.has(token) && out.length < maxItems) {
      seen.add(token);
      out.push(token);
    }
  }
  return out.join(' ');
}

function parseInteger(raw: string, min: number, max: number): string | null {
  const value = raw.trim();
  if (!/^[+-]?\d{1,9}$/.test(value)) return null;
  const number = Number(value);
  if (!Number.isFinite(number) || number < min || number > max) return null;
  return String(number === 0 ? 0 : number);
}

function cleanNumberAttr(raw: string, allowAny: boolean, positiveOnly: boolean): string | null {
  const value = raw.trim();
  if (allowAny && value.toLowerCase() === 'any') return 'any';
  if (!NUMBER_RE.test(value)) return null;
  const number = Number(value);
  if (!Number.isFinite(number) || Math.abs(number) > 1e9) return null;
  if (positiveOnly && number <= 0) return null;
  return String(number === 0 ? 0 : number);
}

function cleanDimension(raw: string, allowPercent: boolean): string | null {
  const value = stripControls(raw).trim();
  const match = DIMENSION_RE.exec(value);
  if (!match) return null;
  const whole = Number(match[1]);
  const fraction = match[2] ? Number(`0.${match[2]}`) : 0;
  const amount = whole + fraction;
  if (!Number.isFinite(amount)) return null;
  if (match[3]) {
    if (!allowPercent || amount > 1000) return null;
    return `${amount}%`;
  }
  if (amount > 8192) return null;
  return String(amount);
}

function safeExternalUrl(raw: string): string | null {
  if (!raw || raw.length > 2048) return null;
  const compact = raw.replace(/[\u0000-\u0020\u007f-\u009f]/g, '');
  if (!/^https?:\/\//i.test(compact)) return null;
  try {
    const url = new URL(compact);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (!url.hostname || url.username || url.password) return null;
    return url.href;
  } catch {
    return null;
  }
}

function safeEmbeddedImage(raw: string): string | null {
  if (!raw || raw.length > LIMITS.dataImageChars) return null;
  const value = raw.trim();
  if (!value || value.length > LIMITS.dataImageChars) return null;
  const match = DATA_IMAGE_RE.exec(value);
  if (!match) return null;
  const subtype = match[1].toLowerCase() === 'jpg' ? 'jpeg' : match[1].toLowerCase();
  const payload = match[2];
  if (payload.length < 8 || payload.length % 4 === 1) return null;
  return `data:image/${subtype};base64,${payload}`;
}

function isGlobalAttribute(name: string): boolean {
  return GLOBAL_ATTRS.has(name) || /^data-[a-z0-9][a-z0-9_.:-]{0,63}$/.test(name) || /^aria-[a-z]+(?:-[a-z]+)*$/.test(name);
}

function cleanElementAttributes(source: Element, tag: string, out: Element, state: SanitizerState): boolean {
  const attrs = Array.from(source.attributes);
  if (attrs.length > LIMITS.attributes) {
    state.log.addCount(`Dropped attributes beyond ${LIMITS.attributes} per element`, attrs.length - LIMITS.attributes);
  }
  const tagAttrs = TAG_ATTRS[tag] ?? EMPTY_ATTRS;
  let keep = true;

  for (let index = 0; index < attrs.length && index < LIMITS.attributes; index++) {
    const attr = attrs[index];
    const name = attr.name.toLowerCase();
    const raw = attr.value;

    if (name.startsWith('on')) {
      state.eventAttrs++;
      continue;
    }
    if (!isGlobalAttribute(name) && !tagAttrs.has(name)) {
      state.disallowedAttrs++;
      continue;
    }
    if (name.startsWith('data-')) {
      out.setAttribute(name, clampText(raw, LIMITS.dataChars));
      continue;
    }
    if (name.startsWith('aria-')) {
      out.setAttribute(name, clampText(raw, LIMITS.ariaChars));
      continue;
    }

    switch (name) {
      case 'class': {
        const classes = cleanClasses(raw, state);
        if (classes) out.setAttribute('class', classes);
        break;
      }
      case 'id': {
        const id = stripControls(raw).trim();
        if (ID_RE.test(id)) out.setAttribute('id', id);
        else state.invalidAttrs++;
        break;
      }
      case 'title': {
        const title = clampText(raw, LIMITS.titleChars);
        if (title) out.setAttribute('title', title);
        break;
      }
      case 'lang': {
        const lang = stripControls(raw).trim();
        if (LANG_RE.test(lang) && lang.length <= 35) out.setAttribute('lang', lang);
        else state.invalidAttrs++;
        break;
      }
      case 'dir': {
        const dir = raw.trim().toLowerCase();
        if (dir === 'ltr' || dir === 'rtl' || dir === 'auto') out.setAttribute('dir', dir);
        else state.invalidAttrs++;
        break;
      }
      case 'role': {
        const role = stripControls(raw).trim().replace(/\s+/g, ' ');
        if (ROLE_RE.test(role) && role.length <= 80) out.setAttribute('role', role);
        else state.invalidAttrs++;
        break;
      }
      case 'style': {
        if (raw.length > LIMITS.inlineStyleChars) {
          state.log.addCount('Dropped oversized inline style attribute', 1);
          break;
        }
        const result = sanitizeCardInlineStyle(raw);
        if (result.css) out.setAttribute('style', result.css);
        for (const warning of result.warnings) state.log.add(warning);
        break;
      }
      case 'tabindex': {
        const tabindex = raw.trim();
        if (tabindex === '0' || tabindex === '-1') out.setAttribute('tabindex', tabindex);
        else state.invalidAttrs++;
        break;
      }
      case 'hidden':
      case 'inert': {
        out.setAttribute(name, '');
        break;
      }
      case 'href': {
        const href = safeExternalUrl(raw);
        if (href) out.setAttribute('href', href);
        else state.unsafeUrls++;
        break;
      }
      case 'src': {
        const src = safeEmbeddedImage(raw);
        if (src) out.setAttribute('src', src);
        else state.unsafeImages++;
        break;
      }
      case 'alt': {
        out.setAttribute('alt', clampText(raw, LIMITS.titleChars));
        break;
      }
      case 'width':
      case 'height': {
        const dimension = cleanDimension(raw, tag !== 'img');
        if (dimension !== null) out.setAttribute(name, dimension);
        else state.invalidAttrs++;
        break;
      }
      case 'start': {
        const start = parseInteger(raw, -1000000, 1000000);
        if (start !== null) out.setAttribute('start', start);
        else state.invalidAttrs++;
        break;
      }
      case 'reversed': {
        out.setAttribute('reversed', '');
        break;
      }
      case 'scope': {
        const scope = raw.trim().toLowerCase();
        if (scope === 'row' || scope === 'col' || scope === 'rowgroup' || scope === 'colgroup') out.setAttribute('scope', scope);
        else state.invalidAttrs++;
        break;
      }
      case 'colspan':
      case 'rowspan': {
        const span = parseInteger(raw, 1, 100);
        if (span !== null) out.setAttribute(name, span);
        else state.invalidAttrs++;
        break;
      }
      case 'span': {
        const span = parseInteger(raw, 1, 100);
        if (span !== null) out.setAttribute('span', span);
        else state.invalidAttrs++;
        break;
      }
      case 'headers': {
        const headers = cleanIdList(raw, 16);
        if (headers) out.setAttribute('headers', headers);
        else state.invalidAttrs++;
        break;
      }
      case 'abbr': {
        const abbr = clampText(raw, 64);
        if (abbr) out.setAttribute('abbr', abbr);
        else state.invalidAttrs++;
        break;
      }
      case 'datetime': {
        const datetime = stripControls(raw).trim();
        if (DATETIME_RE.test(datetime)) out.setAttribute('datetime', datetime);
        else state.invalidAttrs++;
        break;
      }
      case 'open':
      case 'disabled':
      case 'checked':
      case 'readonly':
      case 'required':
      case 'multiple':
      case 'selected': {
        if (BOOLEAN_ATTRS.has(name)) out.setAttribute(name, '');
        break;
      }
      case 'for': {
        if (tag === 'label') {
          const target = stripControls(raw).trim();
          if (ID_RE.test(target)) out.setAttribute('for', target);
          else state.invalidAttrs++;
        } else if (tag === 'output') {
          const targets = cleanIdList(raw, 16);
          if (targets) out.setAttribute('for', targets);
          else state.invalidAttrs++;
        } else {
          state.disallowedAttrs++;
        }
        break;
      }
      case 'type': {
        if (tag === 'button') {
          const type = raw.trim().toLowerCase();
          out.setAttribute('type', type === 'submit' || type === 'reset' ? type : 'button');
        } else if (tag === 'input') {
          const type = raw.trim().toLowerCase() || 'text';
          if (ALLOWED_INPUT_TYPES.has(type) && !FORBIDDEN_INPUT_TYPES.has(type)) {
            out.setAttribute('type', type);
          } else {
            state.disallowedInputs++;
            keep = false;
          }
        } else if (tag === 'ol') {
          const type = raw.trim();
          if (type === '1' || type === 'a' || type === 'A' || type === 'i' || type === 'I') out.setAttribute('type', type);
          else state.invalidAttrs++;
        } else {
          state.disallowedAttrs++;
        }
        break;
      }
      case 'name': {
        const nameValue = stripControls(raw).trim();
        if (NAME_RE.test(nameValue)) out.setAttribute('name', nameValue);
        else state.invalidAttrs++;
        break;
      }
      case 'value': {
        if (tag === 'li') {
          const number = parseInteger(raw, -1000000, 1000000);
          if (number !== null) out.setAttribute('value', number);
          else state.invalidAttrs++;
        } else {
          out.setAttribute('value', clampText(raw, LIMITS.valueChars));
        }
        break;
      }
      case 'placeholder': {
        const placeholder = clampText(raw, 256);
        if (placeholder) out.setAttribute('placeholder', placeholder);
        break;
      }
      case 'label': {
        const labelText = clampText(raw, 128);
        if (labelText) out.setAttribute('label', labelText);
        break;
      }
      case 'min':
      case 'max':
      case 'step':
      case 'low':
      case 'high':
      case 'optimum': {
        const isStep = name === 'step';
        let cleaned = cleanNumberAttr(raw, isStep, isStep);
        if (cleaned === null && tag === 'input' && (name === 'min' || name === 'max')) {
          const dateValue = stripControls(raw).trim();
          if (INPUT_DATE_RE.test(dateValue)) cleaned = dateValue;
        }
        if (cleaned !== null) out.setAttribute(name, cleaned);
        else state.invalidAttrs++;
        break;
      }
      case 'minlength':
      case 'maxlength': {
        const length = parseInteger(raw, 0, 100000);
        if (length !== null) out.setAttribute(name, length);
        else state.invalidAttrs++;
        break;
      }
      case 'size': {
        const size = parseInteger(raw, tag === 'select' ? 0 : 1, 1000);
        if (size !== null) out.setAttribute('size', size);
        else state.invalidAttrs++;
        break;
      }
      case 'rows':
      case 'cols': {
        const count = parseInteger(raw, 1, 1000);
        if (count !== null) out.setAttribute(name, count);
        else state.invalidAttrs++;
        break;
      }
      case 'wrap': {
        const wrap = raw.trim().toLowerCase();
        if (wrap === 'soft' || wrap === 'hard') out.setAttribute('wrap', wrap);
        else state.invalidAttrs++;
        break;
      }
      case 'align': {
        const align = raw.trim().toLowerCase();
        if (align === 'left' || align === 'center' || align === 'right' || align === 'justify') out.setAttribute('align', align);
        else state.invalidAttrs++;
        break;
      }
      case 'valign': {
        const valign = raw.trim().toLowerCase();
        if (valign === 'top' || valign === 'middle' || valign === 'bottom' || valign === 'baseline') out.setAttribute('valign', valign);
        else state.invalidAttrs++;
        break;
      }
      default: {
        state.disallowedAttrs++;
      }
    }
    if (!keep) break;
  }

  if (!keep) return false;

  if (tag === 'a' && out.hasAttribute('href')) {
    out.setAttribute('target', '_blank');
    out.setAttribute('rel', 'noopener noreferrer nofollow');
    out.setAttribute('referrerpolicy', 'no-referrer');
  }
  if (tag === 'img') {
    if (!out.getAttribute('src')) return false;
    out.setAttribute('loading', 'lazy');
    out.setAttribute('decoding', 'async');
    out.setAttribute('draggable', 'false');
    out.setAttribute('referrerpolicy', 'no-referrer');
  }
  if (tag === 'form') {
    state.forms++;
    if (!out.hasAttribute('role')) out.setAttribute('role', 'group');
  }
  return true;
}

function walkChildren(sourceParent: Node, targetParent: Node, depth: number, state: SanitizerState): void {
  if (state.stopped) return;
  for (const node of Array.from(sourceParent.childNodes)) {
    if (state.stopped) return;
    if (node.nodeType === 3) {
      targetParent.appendChild(state.outDoc.createTextNode(node.nodeValue ?? ''));
      continue;
    }
    if (node.nodeType !== 1) continue;
    const element = node as Element;
    state.elements++;
    if (state.elements > LIMITS.elements) {
      state.log.addCount(`Stopped HTML sanitization after ${LIMITS.elements} elements; later content was omitted`, 1);
      state.stopped = true;
      return;
    }
    if (depth > LIMITS.depth) {
      state.log.addCount(`Dropped HTML nested deeper than ${LIMITS.depth} levels`, 1);
      continue;
    }
    const tag = (element.localName || element.tagName || '').toLowerCase();
    const safeName = safeTag(tag);

    if (DROP_WITH_CONTENT.has(tag)) {
      state.droppedTags.set(safeName, (state.droppedTags.get(safeName) ?? 0) + 1);
      continue;
    }
    const isForm = tag === 'form';
    if (!isForm && !ALLOWED_TAGS.has(tag)) {
      state.unwrappedTags.set(safeName, (state.unwrappedTags.get(safeName) ?? 0) + 1);
      walkChildren(element, targetParent, depth + 1, state);
      continue;
    }

    const outputTag = isForm ? 'div' : tag;
    const outElement = state.outDoc.createElement(outputTag);
    if (!cleanElementAttributes(element, tag, outElement, state)) continue;
    targetParent.appendChild(outElement);
    if (VOID_TAGS.has(tag)) continue;
    walkChildren(element, outElement, depth + 1, state);
  }
}

function flushWarnings(state: SanitizerState): void {
  for (const [tag, count] of state.droppedTags) {
    state.log.addCount(`Removed <${tag}> and its contents`, count);
  }
  for (const [tag, count] of state.unwrappedTags) {
    state.log.addCount(`Unwrapped disallowed <${tag}> element and kept its children`, count);
  }
  if (state.forms) state.log.addCount('Neutralized <form> as an inert <div> with no action or submission attributes', state.forms);
  if (state.eventAttrs) state.log.addCount('Stripped event-handler attributes', state.eventAttrs);
  if (state.disallowedAttrs) state.log.addCount('Stripped disallowed attributes', state.disallowedAttrs);
  if (state.invalidAttrs) state.log.addCount('Dropped invalid attribute values', state.invalidAttrs);
  if (state.invalidClasses) state.log.addCount('Dropped invalid or excess CSS class names', state.invalidClasses);
  if (state.disallowedInputs) state.log.addCount('Removed <input> elements with a disallowed type', state.disallowedInputs);
  if (state.unsafeUrls) state.log.addCount('Blocked unsafe or non-HTTP(S) link URLs', state.unsafeUrls);
  if (state.unsafeImages) state.log.addCount('Blocked non-embedded or non-raster image URLs', state.unsafeImages);
}

function sanitizeParsedBody(doc: Document, log: WarningLog): string {
  const outDoc = doc.implementation.createHTMLDocument('');
  const state: SanitizerState = {
    outDoc,
    log,
    elements: 0,
    stopped: false,
    droppedTags: new Map(),
    unwrappedTags: new Map(),
    forms: 0,
    eventAttrs: 0,
    disallowedAttrs: 0,
    invalidAttrs: 0,
    invalidClasses: 0,
    disallowedInputs: 0,
    unsafeUrls: 0,
    unsafeImages: 0,
  };
  walkChildren(doc.body, outDoc.body, 0, state);
  flushWarnings(state);
  return outDoc.body.innerHTML;
}

export function sanitizeCardDocument(html: unknown): CardDocument {
  if (typeof DOMParser === 'undefined') {
    throw new Error('sanitizeCardDocument requires a browser DOM (DOMParser is unavailable).');
  }
  const raw = toSource(html);
  const log = new WarningLog();
  if (raw.length > LIMITS.htmlChars) {
    log.addCount(`HTML omitted: input exceeds ${LIMITS.htmlChars} characters`, 1);
    return { html: '', css: '', warnings: log.finish() };
  }

  const doc = new DOMParser().parseFromString(raw, 'text/html');
  const cssParts: string[] = [];
  for (const style of Array.from(doc.querySelectorAll('style'))) {
    cssParts.push(style.textContent ?? '');
    style.remove();
  }
  for (const headChild of Array.from(doc.head.children)) {
    log.addCount(`Ignored disallowed <${safeTag((headChild.localName || '').toLowerCase())}> in document head`, 1);
  }

  const firstPass = sanitizeParsedBody(doc, log);
  const secondDoc = new DOMParser().parseFromString(firstPass, 'text/html');
  for (const style of Array.from(secondDoc.querySelectorAll('style'))) style.remove();
  const cleanHtml = sanitizeParsedBody(secondDoc, new WarningLog());

  const cssSource = cssParts.join('\n');
  const cssResult = cssSource.trim() ? sanitizeCardCss(cssSource) : { css: '', warnings: [] };
  for (const warning of cssResult.warnings) log.add(warning);

  return { html: cleanHtml, css: cssResult.css, warnings: log.finish() };
}

interface CardBinding {
  element: Element;
  /** Authored data-itavern-empty hint, restored whenever the variable becomes missing again. */
  emptyHint: string;
}

interface CardFrameState {
  root: HTMLElement;
  vars: Record<string, unknown>;
  bindings: CardBinding[];
  onAction?: (actionSpec: CardActionSpec) => void | Promise<void>;
  pending: boolean;
}

/** Closed shadow roots stay private; the host element is the only public handle. */
const CARD_FRAME_STATES = new WeakMap<HTMLElement, CardFrameState>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function displayText(variables: Record<string, unknown>, name: string): string | undefined {
  if (!name || !Object.prototype.hasOwnProperty.call(variables, name)) return undefined;
  const value = variables[name];
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  return undefined;
}

function applyBindings(state: CardFrameState): void {
  for (const { element, emptyHint } of state.bindings) {
    const name = element.getAttribute(CARD_TEXT_ATTR) ?? '';
    const text = displayText(state.vars, name);
    if (text === undefined) {
      if (element.textContent !== '') element.textContent = '';
      if (element.getAttribute(CARD_EMPTY_ATTR) !== emptyHint) element.setAttribute(CARD_EMPTY_ATTR, emptyHint);
    } else {
      if (element.textContent !== text) element.textContent = text;
      if (element.hasAttribute(CARD_EMPTY_ATTR)) element.removeAttribute(CARD_EMPTY_ATTR);
    }
  }
}

/** Replace a frame's variables and refresh `data-itavern-text` bindings using textContent only. */
export function updateCardVariables(host: HTMLElement, variables: Record<string, unknown> | null | undefined): void {
  if (!host || typeof host !== 'object') return;
  const state = CARD_FRAME_STATES.get(host);
  if (!state) return;
  state.vars = isRecord(variables) ? { ...variables } : {};
  applyBindings(state);
}

/** Counts the declarative controls and bindings that survived sanitization in a frame. */
export function cardFrameFeatures(host: HTMLElement): CardFrameFeatures {
  const state = host && typeof host === 'object' ? CARD_FRAME_STATES.get(host) : undefined;
  if (!state) return { actions: 0, bindings: 0 };
  const actions = Array.from(state.root.querySelectorAll(`[${CARD_ACTION_ATTR}]`))
    .filter((control) => isActionControl(control, state.root) && readActionSpec(control) !== null).length;
  return { actions, bindings: state.bindings.length };
}

function isActionControl(control: Element, root: HTMLElement): boolean {
  if (!root.contains(control)) return false;
  const tag = control.localName;
  if (tag === 'a' && control.hasAttribute('href')) return false;
  let buttonLike = false;
  if (tag === 'button') buttonLike = true;
  else if (tag === 'input') {
    const type = (control.getAttribute('type') || 'text').trim().toLowerCase();
    buttonLike = type === 'button' || type === 'submit' || type === 'reset';
  } else {
    const role = (control.getAttribute('role') || '').trim().toLowerCase().split(/\s+/);
    buttonLike = role.includes('button');
  }
  if (!buttonLike) return false;
  if (control.hasAttribute('disabled')) return false;
  if ((control.getAttribute('aria-disabled') || '').trim().toLowerCase() === 'true') return false;
  // Native :disabled also covers controls inside a disabled <fieldset>; the sanitizer neutralizes forms but keeps fieldsets.
  if (tag === 'button' || tag === 'input') {
    try { if ((control as HTMLButtonElement).matches(':disabled')) return false; } catch { /* non-HTML documents may not support :disabled */ }
  }
  if (control.closest('fieldset[disabled]')) return false;
  return true;
}

const NUMBER_LITERAL_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

/** `data-itavern-value` is text, so JSON literals become native values; anything else stays a literal string. */
function parseAttributeValue(raw: string): unknown {
  const text = raw.trim();
  if (!text) return '';
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === 'number' && !Number.isFinite(parsed)) return raw;
    return parsed;
  } catch {
    return raw;
  }
}

function readActionSpec(control: Element): CardActionSpec | null {
  const action = (control.getAttribute(CARD_ACTION_ATTR) || '').trim().toLowerCase();
  const name = (control.getAttribute(CARD_VAR_ATTR) || '').trim();
  if (action === 'set') {
    if (!name) return null;
    const rawValue = control.getAttribute(CARD_VALUE_ATTR);
    if (rawValue === null) return null;
    return { action, name, value: parseAttributeValue(rawValue) };
  }
  if (action === 'inc') {
    if (!name) return null;
    const rawBy = (control.getAttribute(CARD_BY_ATTR) || '').trim();
    if (!rawBy) return { action, name };
    if (!NUMBER_LITERAL_RE.test(rawBy)) return null;
    const by = Number(rawBy);
    if (!Number.isFinite(by) || Math.abs(by) > 1_000_000) return null;
    return { action, name, by };
  }
  if (action === 'delete') {
    if (!name) return null;
    return { action, name };
  }
  if (action === 'roll') {
    const formula = (control.getAttribute(CARD_FORMULA_ATTR) || '').trim();
    if (!formula) return null;
    return name ? { action, name, formula } : { action, formula };
  }
  return null;
}

function findActionControl(target: EventTarget | null, root: HTMLElement): Element | null {
  const node = target as Node | null;
  if (!node || node.nodeType !== 1) return null;
  const element = target as Element;
  const control = typeof element.closest === 'function' ? element.closest(`[${CARD_ACTION_ATTR}]`) : null;
  if (!control || !isActionControl(control, root)) return null;
  return control;
}

/** Temporarily disables the triggering control and reports how to restore its authored state. */
function markInFlight(control: Element, root: HTMLElement): () => void {
  root.setAttribute('aria-busy', 'true');
  if (control.localName === 'button' || control.localName === 'input') {
    control.setAttribute('disabled', '');
    return () => {
      control.removeAttribute('disabled');
      root.removeAttribute('aria-busy');
    };
  }
  const previous = control.getAttribute('aria-disabled');
  control.setAttribute('aria-disabled', 'true');
  control.setAttribute('data-itavern-busy', '');
  return () => {
    control.removeAttribute('data-itavern-busy');
    if (previous === null) control.removeAttribute('aria-disabled');
    else control.setAttribute('aria-disabled', previous);
    root.removeAttribute('aria-busy');
  };
}

async function invokeAction(state: CardFrameState, control: Element, spec: CardActionSpec): Promise<void> {
  const onAction = state?.onAction;
  if (!onAction || state.pending) return;
  state.pending = true;
  const restore = markInFlight(control, state.root);
  try {
    await onAction(spec);
  } catch {
    // The callback owns user-facing error reporting; never update state or leak an unhandled rejection here.
  } finally {
    state.pending = false;
    restore();
  }
}

function bindActions(state: CardFrameState, shadow: ShadowRoot): void {
  shadow.addEventListener('click', (event) => {
    const mouse = event as MouseEvent;
    if (mouse.button !== 0) return;
    const control = findActionControl(event.target, state.root);
    if (!control) return;
    const spec = readActionSpec(control);
    if (!spec) return;
    void invokeAction(state, control, spec);
  });
  shadow.addEventListener('keydown', (event) => {
    const key = (event as KeyboardEvent).key;
    if (key !== 'Enter' && key !== ' ' && key !== 'Spacebar') return;
    const keyboard = event as KeyboardEvent;
    if (keyboard.repeat || event.defaultPrevented) return;
    if (keyboard.altKey || keyboard.ctrlKey || keyboard.metaKey) return;
    const control = findActionControl(event.target, state.root);
    if (!control) return;
    // Native buttons and button-type inputs synthesize their own click for Enter/Space.
    if (control.localName === 'button' || control.localName === 'input') return;
    const spec = readActionSpec(control);
    if (!spec) return;
    event.preventDefault();
    void invokeAction(state, control, spec);
  });
}

export function createCardFrame(html: unknown, options: CreateCardFrameOptions = {}): HTMLElement {
  const doc = options.document ?? (typeof document !== 'undefined' ? document : null);
  if (!doc) throw new Error('createCardFrame requires a browser document.');

  const card = sanitizeCardDocument(html);
  if (options.onWarning) for (const warning of card.warnings) options.onWarning(warning);

  const host = doc.createElement('div');
  host.style.display = 'block';
  host.style.maxWidth = '100%';
  host.style.minWidth = '0';
  host.style.boxSizing = 'border-box';

  const shadow = host.attachShadow({ mode: options.mode === 'closed' ? 'closed' : 'open' });

  const baseline = doc.createElement('style');
  baseline.textContent = BASELINE_CSS;
  shadow.appendChild(baseline);

  if (card.css) {
    const cardStyle = doc.createElement('style');
    cardStyle.textContent = card.css;
    shadow.appendChild(cardStyle);
  }

  const boundary = doc.createElement('div');
  boundary.setAttribute('data-lts-card-boundary', '');
  boundary.style.setProperty('all', 'initial', 'important');
  for (const [property, value] of BOUNDARY_STYLES) boundary.style.setProperty(property, value, 'important');

  const root = doc.createElement('div');
  root.className = CARD_ROOT_CLASS;
  const template = doc.createElement('template');
  template.innerHTML = card.html;
  root.appendChild(template.content);

  boundary.appendChild(root);
  shadow.appendChild(boundary);
  shadow.addEventListener('submit', (event) => event.preventDefault());

  const state: CardFrameState = {
    root,
    vars: isRecord(options.initialVariables) ? { ...options.initialVariables } : {},
    bindings: Array.from(root.querySelectorAll(`[${CARD_TEXT_ATTR}]`)).map((element) => ({
      element,
      emptyHint: element.getAttribute(CARD_EMPTY_ATTR) ?? '',
    })),
    onAction: typeof options.onAction === 'function' ? options.onAction : undefined,
    pending: false,
  };
  CARD_FRAME_STATES.set(host, state);
  applyBindings(state);
  // Delegation lives inside the shadow root, so it also works for closed roots and never relies on inline handlers.
  bindActions(state, shadow);

  return host;
}
