import type { SessionAppearance, SessionPalette } from '../types';
import { deriveCustomTheme, extractPaletteFromImageSource, imageFileToDataUrl, normalizeHexColor, suffixHex } from './palette';

// Pre-computed by the same image sampler against the bundled harbor/letter SVGs; avoids a palette flash for built-ins.
const BUILTIN_FALLBACK: Record<string, SessionPalette> = {
  harbor: { accent: '#D3A06A', canvas: '#0C1214', panel: '#172024', text: '#DFE5E2', source: 'builtin:harbor' },
  letter: { accent: '#D6A16B', canvas: '#17120F', panel: '#241B15', text: '#EADFD3', source: 'builtin:letter' },
};
const VALID_SOURCES = new Set(['custom', 'builtin:harbor', 'builtin:letter']);

export function imageRefKey(src: string): string {
  // Stable cheap fingerprint of a data URL; full hashing megabyte screenshots on every computed read is wasteful.
  let h = 2166136261;
  const sampleAt = [0, Math.floor(src.length / 4), Math.floor(src.length / 2), Math.floor((src.length * 3) / 4), src.length - 1];
  for (let i = 0; i < src.length; i += Math.max(1, Math.floor(src.length / 4096))) h = Math.imul(h ^ src.charCodeAt(i), 16777619);
  for (const idx of sampleAt) h = Math.imul(h ^ (src.charCodeAt(idx) || 0), 16777619);
  return `${src.length.toString(36)}-${(h >>> 0).toString(36)}`;
}

function normalizePalette(raw: any, expectedSource?: string, expectedKey?: string): SessionPalette | null {
  if (!raw || typeof raw !== 'object') return null;
  if (!VALID_SOURCES.has(String(raw.source || ''))) return null;
  if (expectedSource && raw.source !== expectedSource) return null;
  if (expectedKey !== undefined && raw.key !== expectedKey) return null;
  return {
    accent: normalizeHexColor(raw.accent, '#DA702C'), canvas: normalizeHexColor(raw.canvas, '#100F0F'),
    panel: normalizeHexColor(raw.panel, '#1C1B1A'), text: normalizeHexColor(raw.text, '#CECDC3'),
    source: String(raw.source), key: raw.key ? String(raw.key) : undefined,
  };
}

/** Returns the palette that belongs to the current appearance; stale palettes from a previous background are ignored. */
export function resolveSessionPalette(appearance?: SessionAppearance | null): SessionPalette | null {
  if (!appearance) return null;
  const kind = appearance.kind || appearance.background || 'none';
  if (kind === 'none') return null;
  if (kind === 'harbor' || kind === 'letter') {
    const stored = normalizePalette(appearance.palette, `builtin:${kind}`);
    return stored || BUILTIN_FALLBACK[kind] || null;
  }
  if (kind === 'custom') {
    const src = appearance.customBg || appearance.custom || '';
    if (!src) return null;
    return normalizePalette(appearance.palette, 'custom', imageRefKey(src));
  }
  return null;
}

export function paletteNeedsExtraction(appearance?: SessionAppearance | null): { kind: 'custom' | 'builtin'; src: string; key: string } | null {
  if (!appearance) return null;
  const kind = appearance.kind || appearance.background || 'none';
  if (kind === 'harbor' || kind === 'letter') {
    return normalizePalette(appearance.palette, `builtin:${kind}`) ? null : { kind: 'builtin', src: `/backgrounds/${kind}.svg`, key: `builtin:${kind}` };
  }
  if (kind === 'custom') {
    const src = appearance.customBg || appearance.custom || '';
    if (!src) return null;
    const key = imageRefKey(src);
    return normalizePalette(appearance.palette, 'custom', key) ? null : { kind: 'custom', src, key };
  }
  return null;
}

export async function buildSessionPalette(src: string, source: string, key?: string): Promise<SessionPalette> {
  const sampled = await extractPaletteFromImageSource(src);
  return { ...sampled.colors, source, key };
}

export function builtinPalette(kind: string): SessionPalette | null {
  return BUILTIN_FALLBACK[kind] || null;
}

export function paletteSwatches(palette: SessionPalette): string[] {
  const t = deriveCustomTheme(palette);
  return [t.canvas, t.panel, t.accent, t.text];
}

/** CSS variables applied on the conversation thread so its dialog boxes, composer and header follow the auto-extracted palette. */
export function sessionPaletteStyle(appearance?: SessionAppearance | null): Record<string, string> {
  const palette = resolveSessionPalette(appearance);
  if (!palette) return {};
  const t = deriveCustomTheme(palette);
  const panelAlpha = 0.84;
  const assistantAlpha = 0.88;
  const raisedAlpha = 0.92;
  const deepAlpha = 0.9;
  return {
    '--canvas': t.canvas, '--panel': t.panel, '--raised': t.raised, '--hover': t.hover,
    '--line': t.line, '--line-2': t.line2, '--line-3': t.line3, '--text': t.text, '--text-strong': t.strong,
    '--text-2': t.text2, '--text-3': t.text3, '--muted': t.muted, '--accent': t.accent,
    '--accent-hover': t.accentHover, '--accent-pressed': t.accentPressed, '--accent-wash': `rgba(${suffixHex(t.accent)}, .16)`,
    '--memory': t.memory, '--paper': t.paper, '--canvas-rgb': suffixHex(t.canvas),
    '--surface-canvas': t.canvas, '--surface-panel': `rgba(${suffixHex(t.panel)}, ${panelAlpha})`,
    '--surface-raised': `rgba(${suffixHex(t.raised)}, ${raisedAlpha})`, '--surface-hover': `rgba(${suffixHex(t.hover)}, .96)`,
    '--surface-assistant': `rgba(${suffixHex(t.assistant)}, ${assistantAlpha})`, '--surface-deep': `rgba(${suffixHex(t.deep)}, ${deepAlpha})`,
    '--on-accent': t.canvas, '--session-palette-accent': t.accent,
  };
}

export function sessionPaletteDescription(appearance?: SessionAppearance | null): string {
  const kind = appearance?.kind || appearance?.background || 'none';
  if (kind === 'none') return '';
  const p = resolveSessionPalette(appearance);
  if (!p) return '等待从背景自动取色…';
  return p.source === 'custom' ? '已根据当前背景图片自动取色' : '已根据内置背景自动配色';
}

export async function paletteFromUploadedBackground(file: File): Promise<{ dataUrl: string; palette: SessionPalette }> {
  const dataUrl = await imageFileToDataUrl(file, 1600);
  const sampled = await extractPaletteFromImageSource(dataUrl);
  return { dataUrl, palette: { ...sampled.colors, source: 'custom', key: imageRefKey(dataUrl) } };
}
