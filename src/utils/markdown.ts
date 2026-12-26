import MarkdownIt from 'markdown-it';
import type { Highlighter } from 'shiki';
import { renderCache, hashString } from './renderCache';
import { sanitize, looksLikeRichHtml } from './safeHtml';

export interface RenderOptions { jsonRender?: boolean; htmlRender?: boolean }

/** Observability for perf tests / devtools; never used for control flow. */
export const renderStats = { parses: 0, cacheHits: 0, richHtml: 0 };
if (typeof globalThis !== 'undefined') (globalThis as any).__itavernRenderStats = renderStats;

function escapeHtml(text: string) {
  return text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
}
function nl2br(text: string) {
  return escapeHtml(String(text || '')).replace(/\r\n?/g, '\n').replace(/\n/g, '<br>');
}
function highlightJson(json: string) {
  const pattern = /("(?:\\u[a-fA-F0-9]{4}|\\[^u]|[^\\"])*")(\s*:)?|\b(?:true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+\-]?\d+)?/g;
  return String(json).replace(pattern, (match, str, colon) => {
    let cls = 'json-number';
    if (str !== undefined) cls = colon ? 'json-key' : 'json-string';
    else if (/^(true|false)$/.test(match)) cls = 'json-boolean';
    else if (match === 'null') cls = 'json-null';
    return `<span class="${cls}">${escapeHtml(match)}</span>`;
  });
}
function renderJsonBlock(obj: unknown) {
  const pretty = JSON.stringify(obj, null, 2) ?? '';
  const lines = pretty.split('\n').length;
  return `<div class="json-render"><div class="json-render-head"><span class="json-badge">JSON</span><span>${lines} 行 · 只读格式化</span></div><pre class="json-block"><code>${highlightJson(pretty)}</code></pre></div>`;
}

const md = new MarkdownIt({ html: false, linkify: true, breaks: true, typographer: false });

interface CodeSpec { code: string; lang: string }
(md.renderer.rules as any).fence = (tokens: any[], idx: number, _options: any, env: any) => {
  const token = tokens[idx];
  const lang = String(token.info || '').trim().split(/\s+/)[0].toLowerCase() || 'text';
  const code = token.content || '';
  if (lang === 'json' && env.options?.jsonRender) {
    try { return renderJsonBlock(JSON.parse(code)); } catch { /* invalid JSON falls back to a highlighted code block */ }
  }
  const key = 'c' + hashString(lang + '\u0000' + code);
  env.codes[key] = { code, lang };
  return `<div class="md-code" data-code-key="${key}"></div>`;
};

const hlLanguages = ['json', 'javascript', 'typescript', 'vue', 'html', 'css', 'python', 'bash', 'markdown', 'yaml', 'sql', 'diff', 'shell', 'jsx', 'tsx'];
let highlighterPromise: Promise<Highlighter | null> | null = null;
function getHighlighter(): Promise<Highlighter | null> {
  if (!highlighterPromise) {
    highlighterPromise = import('shiki').then(async ({ createHighlighter }) => await createHighlighter({ themes: ['github-dark-default'], langs: hlLanguages })).catch(() => null);
  }
  return highlighterPromise;
}
async function highlightBlock(spec: CodeSpec): Promise<string> {
  const hl = await getHighlighter();
  const lang = hlLanguages.includes(spec.lang) ? spec.lang : 'text';
  if (hl && hl.getLoadedLanguages().includes(lang)) {
    try { return await hl.codeToHtml(spec.code, { lang, theme: 'github-dark-default' }); } catch { /* fallback below */ }
  }
  return `<pre class="md-fallback"><code>${escapeHtml(spec.code)}</code></pre>`;
}

async function renderMarkdownCore(text: string, options: RenderOptions): Promise<string> {
  const env: { codes: Record<string, CodeSpec>; options: RenderOptions } = { codes: {}, options };
  let html = md.render(text || '', env);
  const entries = Object.entries(env.codes);
  if (entries.length) {
    const highlighted = await Promise.all(entries.map(([, spec]) => highlightBlock(spec)));
    entries.forEach(([codeKey], i) => {
      const marker = `<div class="md-code" data-code-key="${codeKey}"></div>`;
      // Function replacer: highlighted source may contain `$&`/`$'` sequences that a string replacement would expand.
      html = html.replace(marker, () => `<div class="md-code">${highlighted[i]}</div>`);
    });
  }
  return html;
}

/** Sanitized rich HTML path, ported from legacy renderRichHtmlIfEnabled; returns null when no live HTML is present. */
function renderRichHtmlIfEnabled(text: string, options: RenderOptions): string | null {
  if (!options.htmlRender) return null;
  const source = String(text || '');
  if (((source.match(/```/g) || []).length % 2) === 1) return null;
  const parts: ({ kind: 'text'; text: string } | { kind: 'fence'; lang: string; body: string; raw: string })[] = [];
  let last = 0; let m: RegExpExecArray | null;
  const fence = /```([^\r\n`]*)\r?\n?([\s\S]*?)```/g;
  while ((m = fence.exec(source))) {
    if (m.index > last) parts.push({ kind: 'text', text: source.slice(last, m.index) });
    parts.push({ kind: 'fence', lang: String(m[1] || '').trim().toLowerCase(), body: m[2], raw: m[0] });
    last = m.index + m[0].length;
  }
  if (last < source.length) parts.push({ kind: 'text', text: source.slice(last) });
  if (!parts.length && source) parts.push({ kind: 'text', text: source });
  let hasHtml = false;
  const rendered = parts.map((part) => {
    if (part.kind === 'text') {
      if (looksLikeRichHtml(part.text)) {
        let safe = '';
        try { safe = sanitize(part.text); } catch { safe = ''; }
        if (safe.trim()) {
          hasHtml = true;
          renderStats.richHtml += 1;
          return `<div class="rich-html" data-html-render="1">${safe}</div>`;
        }
      }
      return nl2br(part.text);
    }
    if (part.lang === 'html' || part.lang === 'htm') {
      let safe = '';
      try { safe = sanitize(part.body); } catch { safe = ''; }
      if (safe.trim()) {
        hasHtml = true;
        renderStats.richHtml += 1;
        return `<div class="rich-html" data-html-render="1">${safe}</div>`;
      }
      return `<pre class="rich-code"><code>${escapeHtml(part.raw)}</code></pre>`;
    }
    if (part.lang === 'json' && options.jsonRender) {
      try { return renderJsonBlock(JSON.parse(part.body)); } catch { return `<pre class="rich-code"><code>${escapeHtml(part.raw)}</code></pre>`; }
    }
    return `<pre class="rich-code"><code>${escapeHtml(part.raw)}</code></pre>`;
  });
  return hasHtml ? rendered.join('') : null;
}

function cacheKey(text: string, options: RenderOptions) {
  return `md:${options.jsonRender ? 1 : 0}${options.htmlRender ? 1 : 0}:` + text;
}

export function cachedMessage(text: string, options: RenderOptions = {}): string | undefined {
  return renderCache.get(cacheKey(text, options));
}

/** Renders a completed message: sanitized rich HTML when enabled + present, otherwise Markdown with optional JSON blocks. */
export async function renderMessage(text: string, options: RenderOptions = {}): Promise<string> {
  const key = cacheKey(text, options);
  const cached = renderCache.get(key);
  if (cached !== undefined) return cached;
  renderStats.parses += 1;
  const source = String(text || '');
  const rich = renderRichHtmlIfEnabled(source, options);
  let html: string;
  if (rich !== null) {
    html = rich;
  } else {
    if (options.jsonRender) {
      const trimmed = source.trim();
      if (/^[\[{]/.test(trimmed)) {
        try { html = renderJsonBlock(JSON.parse(trimmed)); renderCache.set(key, html); return html; } catch { /* not whole-body JSON */ }
      }
    }
    html = await renderMarkdownCore(source, options);
  }
  renderCache.set(key, html);
  return html;
}

export async function renderMarkdown(text: string): Promise<string> {
  return renderMessage(text, {});
}
export function cachedMarkdown(text: string): string | undefined {
  return cachedMessage(text, {});
}
