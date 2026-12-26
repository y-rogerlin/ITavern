const DROP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD', 'TITLE']);
const BLOCK = new Set(['P', 'DIV', 'SECTION', 'ARTICLE', 'HEADER', 'FOOTER', 'ASIDE', 'LI', 'UL', 'OL', 'TR', 'TABLE', 'BLOCKQUOTE', 'PRE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HR']);

function walk(node: Node): string {
  if (node.nodeType === 3) return node.nodeValue || '';
  if (node.nodeType !== 1) return '';
  const el = node as Element;
  if (DROP.has(el.tagName)) return '';
  if (el.tagName === 'BR') return '\n';
  let out = '';
  for (const child of Array.from(el.childNodes)) out += walk(child);
  return BLOCK.has(el.tagName) ? `\n${out}\n` : out;
}

function readable(value: unknown, preserveParagraphs: boolean): string {
  const raw = String(value ?? '').replace(/\r\n?/g, '\n');
  let text: string;
  if (typeof DOMParser !== 'undefined') {
    // DOMParser creates an inert document: scripts are not executed and resources are not loaded.
    const doc = new DOMParser().parseFromString(`<!doctype html><html><body>${raw}</body></html>`, 'text/html');
    text = walk(doc.body);
  } else {
    text = raw.replace(/<(script|style|noscript|template)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ').replace(/<br\s*\/?>|<\/(?:p|div|li|tr|h[1-6])>/gi, '\n').replace(/<[^>]*>/g, ' ');
  }
  text = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ');
  if (!preserveParagraphs) return text.replace(/\s+/g, ' ').trim();
  return text.split('\n').map((line) => line.replace(/[ \t\u00a0]+/g, ' ').trim()).join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

export function plainPreview(value: unknown, limit = 180): string {
  return readable(value, false).slice(0, Math.max(0, limit));
}

export function plainStoryText(value: unknown, limit = 6000): string {
  return readable(value, true).slice(0, Math.max(0, limit));
}
