// Allowlist HTML sanitizer for rendered chat messages (browser only, no third-party code).
// Raw messages, editing, copying and token estimates never use this output.
const ALLOWED_TAGS = new Set([
  'a', 'abbr', 'article', 'aside', 'b', 'big', 'blockquote', 'br', 'caption', 'center',
  'cite', 'code', 'col', 'colgroup', 'dd', 'del', 'details', 'div', 'dl', 'dt', 'em',
  'figcaption', 'figure', 'footer', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr',
  'i', 'img', 'ins', 'kbd', 'li', 'main', 'mark', 'nav', 'ol', 'p', 'pre', 'q', 'rp',
  'rt', 'ruby', 's', 'section', 'small', 'span', 'strong', 'sub', 'summary', 'sup',
  'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'time', 'tr', 'u', 'ul', 'var', 'wbr',
]);
const DROP_TAGS = new Set([
  'script', 'style', 'iframe', 'object', 'embed', 'applet', 'base', 'link', 'meta',
  'noscript', 'template', 'svg', 'math', 'form', 'input', 'button', 'select', 'textarea',
  'option', 'optgroup', 'datalist', 'output', 'progress', 'meter', 'fieldset', 'legend',
  'video', 'audio', 'source', 'track', 'canvas', 'dialog', 'frame', 'frameset', 'portal',
  'slot', 'title', 'head', 'body', 'html', 'xmp', 'noembed', 'noframes', 'plaintext',
]);
const GLOBAL_ATTRS = new Set(['title', 'dir', 'lang', 'align', 'style']);
const TAG_ATTRS: Record<string, Set<string>> = {
  a: new Set(['href']),
  img: new Set(['src', 'alt', 'width', 'height']),
  table: new Set(['border', 'cellpadding', 'cellspacing', 'width', 'height']),
  td: new Set(['colspan', 'rowspan', 'width', 'height', 'valign']),
  th: new Set(['colspan', 'rowspan', 'width', 'height', 'valign', 'scope']),
  tr: new Set(['valign']),
  col: new Set(['span', 'width']),
  colgroup: new Set(['span']),
  ol: new Set(['start', 'type']),
  li: new Set(['value']),
  details: new Set(['open']),
  code: new Set(['class']),
  pre: new Set(['class']),
  time: new Set(['datetime']),
};
const EMPTY_ATTRS = new Set<string>();
const SAFE_STYLE_PROPERTIES = new Set([
  'color', 'background-color', 'border-color', 'border-radius',
  'border', 'border-top', 'border-right', 'border-bottom', 'border-left',
  'border-width', 'border-style', 'border-collapse', 'border-spacing',
  'font-size', 'font-weight', 'font-style', 'font-family', 'font-variant',
  'text-align', 'text-decoration', 'text-decoration-color', 'text-transform',
  'text-indent', 'text-shadow', 'line-height', 'letter-spacing', 'word-spacing',
  'white-space', 'word-break', 'overflow-wrap', 'vertical-align', 'opacity',
  'width', 'min-width', 'max-width', 'height', 'min-height', 'max-height',
  'margin', 'margin-top', 'margin-right', 'margin-bottom', 'margin-left',
  'padding', 'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
  'display', 'list-style-type', 'list-style-position', 'gap', 'row-gap', 'column-gap',
  'flex', 'flex-direction', 'flex-wrap', 'justify-content', 'align-items', 'align-content',
  'align-self', 'order', 'overflow', 'overflow-x', 'overflow-y', 'box-shadow',
]);
const COLOR_STYLE_PROPERTIES = new Set(['color', 'background-color', 'border-color', 'border-top-color', 'border-right-color', 'border-bottom-color', 'border-left-color', 'text-decoration-color']);
const SAFE_COLOR_VALUE = /^(?:#[0-9a-f]{3,8}|(?:rgba?|hsla?)\(\s*[0-9a-z.,%/+\- ]+\s*\)|currentcolor|transparent|[a-z]{3,24})$/i;
const UNSAFE_CSS = /(?:url\s*\(|expression\s*\(|javascript\s*:|vbscript\s*:|behavior\s*:|binding\s*:|@import|var\s*\(|env\s*\(|attr\s*\(|calc\s*\(|image-set\s*\(|element\s*\(|cross-fade\s*\(|\/\*|\*\/|[<>\\])/i;
const CSS_VALUE_CHARS = /^[A-Za-z0-9#%.,()+\-/ _'"]+$/;
const URL_PROTOCOLS = /^(?:https?:\/\/|mailto:|tel:)/i;
const IMAGE_DATA = /^data:image\/(?:png|jpe?g|gif|webp);base64,[a-z0-9+/=]+$/i;
const INTEGER = /^-?\d{1,7}$/;
const SIZE_VALUE = /^\d{1,4}(?:\.\d+)?%?$/;
const RICH_TAG_RE = /<\/?(?:a|abbr|article|aside|b|big|blockquote|br|caption|center|cite|code|col|colgroup|dd|del|details|div|dl|dt|em|figcaption|figure|footer|h[1-6]|header|hr|i|img|ins|kbd|li|main|mark|nav|ol|p|pre|q|rp|rt|ruby|s|section|small|span|strong|sub|summary|sup|table|tbody|td|tfoot|th|thead|time|tr|u|ul|var|wbr)(?:\s[^<>]*)?\/?>/i;

function stripControl(value: unknown): string {
  return String(value == null ? '' : value).replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim();
}
function safeUrl(raw: unknown, kind: 'image' | 'link'): string {
  const value = stripControl(raw);
  if (!value || value.length > 4096) return '';
  if (kind === 'image') {
    if (/^https?:\/\//i.test(value)) return value;
    if (value.length <= 4 * 1024 * 1024 && IMAGE_DATA.test(value)) return value;
    return '';
  }
  if (URL_PROTOCOLS.test(value)) return value;
  if (kind === 'link' && /^#[A-Za-z0-9_:.%-]+$/.test(value)) return value;
  return '';
}
function safeStyle(raw: unknown): string {
  const text = String(raw || '');
  if (!text || text.length > 4000) return '';
  const declarations: string[] = [];
  for (const piece of text.split(';')) {
    const colon = piece.indexOf(':');
    if (colon < 1) continue;
    const prop = piece.slice(0, colon).trim().toLowerCase();
    const value = piece.slice(colon + 1).replace(/\s+/g, ' ').trim();
    if (!SAFE_STYLE_PROPERTIES.has(prop) || !value || value.length > 260) continue;
    if (!CSS_VALUE_CHARS.test(value) || UNSAFE_CSS.test(value) || /!important/i.test(value)) continue;
    if (COLOR_STYLE_PROPERTIES.has(prop) && !SAFE_COLOR_VALUE.test(value)) continue;
    if (prop === 'font-size' && !/^(?:\d{1,3}(?:\.\d+)?(?:px|em|rem|%|pt)|xx-small|x-small|small|medium|large|x-large|xx-large|smaller|larger|inherit)$/i.test(value)) continue;
    if (prop === 'font-size' && /^\d+(?:\.\d+)?(?:px|pt)$/i.test(value) && parseFloat(value) > 64) continue;
    if (['width', 'min-width', 'max-width', 'height', 'min-height', 'max-height'].includes(prop) && /\d(?:vw|vh|vmin|vmax)\b/i.test(value)) continue;
    declarations.push(prop + ': ' + value);
    if (declarations.length >= 80) break;
  }
  return declarations.join('; ');
}
function cleanAttributes(el: Element, tag: string): boolean {
  const tagAllowed = TAG_ATTRS[tag] || EMPTY_ATTRS;
  const attrs = Array.from(el.attributes || []);
  for (const attr of attrs) {
    const name = attr.name.toLowerCase();
    const raw = attr.value;
    if (name === 'style') {
      const style = safeStyle(raw);
      if (style) el.setAttribute('style', style); else el.removeAttribute('style');
      continue;
    }
    if (!GLOBAL_ATTRS.has(name) && !tagAllowed.has(name)) { el.removeAttribute(name); continue; }
    if (name === 'href') {
      const url = safeUrl(raw, 'link');
      if (url) el.setAttribute('href', url); else el.removeAttribute('href');
    } else if (name === 'src') {
      const url = safeUrl(raw, 'image');
      if (url) el.setAttribute('src', url); else el.removeAttribute('src');
    } else if (name === 'width' || name === 'height') {
      if (SIZE_VALUE.test(stripControl(raw))) el.setAttribute(name, stripControl(raw)); else el.removeAttribute(name);
    } else if (name === 'colspan' || name === 'rowspan' || name === 'span') {
      const n = Number(stripControl(raw));
      if (Number.isInteger(n) && n >= 1 && n <= 100) el.setAttribute(name, String(n)); else el.removeAttribute(name);
    } else if (name === 'start' || name === 'value') {
      if (INTEGER.test(stripControl(raw))) el.setAttribute(name, stripControl(raw)); else el.removeAttribute(name);
    } else if (name === 'border' || name === 'cellpadding' || name === 'cellspacing') {
      const n = Number(stripControl(raw));
      if (Number.isInteger(n) && n >= 0 && n <= 50) el.setAttribute(name, String(n)); else el.removeAttribute(name);
    } else if (name === 'type') {
      if (/^(?:1|a|A|i|I)$/.test(stripControl(raw))) el.setAttribute('type', stripControl(raw)); else el.removeAttribute(name);
    } else if (name === 'open') {
      el.setAttribute('open', '');
    } else if (name === 'class') {
      const classes = stripControl(raw).split(/\s+/).filter((c) => /^language-[a-z0-9_+-]{1,24}$/i.test(c));
      if (classes.length) el.setAttribute('class', classes.slice(0, 2).join(' ')); else el.removeAttribute('class');
    } else if (name === 'dir') {
      if (/^(?:ltr|rtl|auto)$/i.test(stripControl(raw))) el.setAttribute('dir', stripControl(raw).toLowerCase()); else el.removeAttribute(name);
    } else if (name === 'lang') {
      if (/^[a-z]{1,8}(?:-[a-z0-9]{1,8})*$/i.test(stripControl(raw))) el.setAttribute('lang', stripControl(raw)); else el.removeAttribute(name);
    } else if (name === 'align') {
      if (/^(?:left|right|center|justify)$/i.test(stripControl(raw))) el.setAttribute('align', stripControl(raw).toLowerCase()); else el.removeAttribute(name);
    } else if (name === 'valign') {
      if (/^(?:top|middle|bottom|baseline)$/i.test(stripControl(raw))) el.setAttribute('valign', stripControl(raw).toLowerCase()); else el.removeAttribute(name);
    } else if (name === 'scope') {
      if (/^(?:row|col|rowgroup|colgroup)$/i.test(stripControl(raw))) el.setAttribute('scope', stripControl(raw).toLowerCase()); else el.removeAttribute(name);
    } else if (name === 'datetime') {
      if (/^[0-9A-Za-z:+. -]{1,40}$/.test(stripControl(raw))) el.setAttribute('datetime', stripControl(raw)); else el.removeAttribute(name);
    } else {
      el.setAttribute(name, stripControl(raw).slice(0, 500));
    }
  }
  if (tag === 'a') {
    const href = el.getAttribute('href') || '';
    el.removeAttribute('target'); el.removeAttribute('rel');
    if (/^https?:\/\//i.test(href)) {
      el.setAttribute('target', '_blank');
      el.setAttribute('rel', 'noopener noreferrer nofollow');
    }
  }
  if (tag === 'img') {
    if (!el.getAttribute('src')) return false;
    el.setAttribute('loading', 'lazy');
    el.setAttribute('decoding', 'async');
    el.setAttribute('referrerpolicy', 'no-referrer');
    el.setAttribute('draggable', 'false');
  }
  return true;
}
function sanitizeChildren(parent: Node, doc: Document, inPre: boolean): void {
  for (const child of Array.from(parent.childNodes || [])) {
    if (child.nodeType === 3) {
      const value = child.nodeValue || '';
      if (!inPre && /[\r\n]/.test(value) && value.trim()) {
        const frag = doc.createDocumentFragment();
        const lines = value.replace(/\r\n?/g, '\n').split('\n');
        lines.forEach((line, index) => {
          if (index) frag.appendChild(doc.createElement('br'));
          if (line) frag.appendChild(doc.createTextNode(line));
        });
        parent.replaceChild(frag, child);
      }
      continue;
    }
    if (child.nodeType !== 1) {
      if (child.nodeType === 8) child.remove();
      continue;
    }
    const el = child as Element;
    const tag = el.tagName.toLowerCase();
    if (DROP_TAGS.has(tag)) { el.remove(); continue; }
    if (!ALLOWED_TAGS.has(tag)) {
      sanitizeChildren(el, doc, inPre);
      const frag = doc.createDocumentFragment();
      while (el.firstChild) frag.appendChild(el.firstChild);
      el.replaceWith(frag);
      continue;
    }
    sanitizeChildren(el, doc, inPre || tag === 'pre' || tag === 'code');
    if (!cleanAttributes(el, tag)) el.remove();
  }
}
function sanitizeOnce(html: unknown): string {
  const doc = new DOMParser().parseFromString(String(html == null ? '' : html), 'text/html');
  if (!doc.body) return '';
  sanitizeChildren(doc.body, doc, false);
  return doc.body.innerHTML;
}
export function sanitize(html: unknown): string {
  // Re-serialize and sanitize once more so parser-normalised markup cannot reintroduce dropped nodes/attributes.
  return sanitizeOnce(sanitizeOnce(html));
}
export function looksLikeRichHtml(text: unknown): boolean {
  return RICH_TAG_RE.test(String(text || ''));
}
