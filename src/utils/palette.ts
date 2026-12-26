import type { CustomTheme } from '../types';

function hexToRgb(hex: string): [number, number, number] {
  const m = String(hex || '#100F0F').replace('#', '');
  const v = m.length === 3 ? m.split('').map((x) => x + x).join('') : m.padEnd(6, '0').slice(0, 6);
  return [parseInt(v.slice(0, 2), 16) || 0, parseInt(v.slice(2, 4), 16) || 0, parseInt(v.slice(4, 6), 16) || 0];
}
function rgbToHex([r, g, b]: number[]): string {
  return '#' + [r, g, b].map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('').toUpperCase();
}
export function suffixHex(hex: string): string { return String(hex || '#100F0F').replace('#', '').match(/../g)?.map((x) => parseInt(x, 16)).join(', ') || '16, 15, 15'; }
export function mix(a: string, b: string, t: number): string {
  const x = hexToRgb(a), y = hexToRgb(b);
  return rgbToHex(x.map((v, i) => v * (1 - t) + y[i] * t));
}
export function luminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex).map((v) => v / 255).map((c) => c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
export function contrastRatio(a: string, b: string): number {
  const l1 = luminance(a), l2 = luminance(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}
export function normalizeHexColor(v: string, fallback: string): string {
  const m = String(v || '').trim();
  if (/^#[0-9a-f]{6}$/i.test(m)) return m.toUpperCase();
  if (/^#[0-9a-f]{3}$/i.test(m)) return ('#' + m.slice(1).split('').map((x) => x + x).join('')).toUpperCase();
  return fallback;
}
export function deriveCustomTheme(raw: Partial<CustomTheme>): Required<CustomTheme> & { raised: string; hover: string; line: string; line2: string; line3: string; text2: string; text3: string; accentHover: string; accentPressed: string; memory: string; success: string; warning: string; danger: string; dangerText: string; paper: string; assistant: string; deep: string; strong: string; muted: string } {
  const canvas = normalizeHexColor(raw.canvas || '#100F0F', '#100F0F');
  const panel = normalizeHexColor(raw.panel || '#1C1B1A', '#1C1B1A');
  const accent = normalizeHexColor(raw.accent || '#DA702C', '#DA702C');
  const text = normalizeHexColor(raw.text || '#CECDC3', '#CECDC3');
  return {
    canvas, panel, accent, text,
    raised: mix(panel, '#FFFFFF', 0.065), hover: mix(panel, '#FFFFFF', 0.115),
    line: mix(panel, '#FFFFFF', 0.10), line2: mix(panel, '#FFFFFF', 0.15), line3: mix(panel, '#FFFFFF', 0.23),
    text2: mix(text, canvas, 0.22), text3: mix(text, canvas, 0.36), muted: mix(text, canvas, 0.46), strong: mix(text, '#FFFFFF', 0.55),
    accentHover: mix(accent, '#FFFFFF', 0.16), accentPressed: mix(accent, '#000000', 0.18),
    memory: '#3AA99F', success: '#879A39', warning: '#D0A215', danger: '#C03E35', dangerText: '#E8705F',
    paper: mix(text, '#FFFFFF', 0.42), assistant: mix(canvas, panel, 0.45), deep: mix(canvas, '#000000', 0.2),
  };
}
export function fileReadDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('读取图片失败'));
    reader.readAsDataURL(file);
  });
}
export async function imageFileToDataUrl(file: File, maxWidth = 1920): Promise<string> {
  if (!file) throw new Error('没有选择图片');
  if (!/^image\/(png|jpeg|webp|gif)$/i.test(file.type)) throw new Error('仅支持 PNG / JPEG / WebP / GIF 图片');
  if (file.size > 12 * 1024 * 1024) throw new Error('图片请控制在 12 MB 以内');
  const raw = await fileReadDataUrl(file);
  const img = new Image();
  await new Promise<void>((resolve, reject) => { img.onload = () => resolve(); img.onerror = () => reject(new Error('图片解析失败')); img.src = raw; });
  const scale = Math.min(1, maxWidth / Math.max(1, img.naturalWidth));
  const w = Math.max(1, Math.round(img.naturalWidth * scale));
  const h = Math.max(1, Math.round(img.naturalHeight * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) return raw;
  ctx.fillStyle = '#100F0F'; ctx.fillRect(0, 0, w, h);
  ctx.drawImage(img, 0, 0, w, h);
  let out = '';
  try { out = canvas.toDataURL('image/jpeg', 0.86); } catch { out = raw; }
  if (!/^data:image\/(png|jpeg|webp|gif);base64,/i.test(out)) out = raw;
  return out;
}
export interface PaletteExtraction { colors: CustomTheme; dataUrl: string; dark: boolean; }
export interface SampledPalette { colors: CustomTheme; dark: boolean; }

function samplePalette(pixels: Uint8ClampedArray): SampledPalette {
  let r = 0, g = 0, b = 0, n = 0;
  const buckets = new Map<number, { r: number; g: number; b: number; n: number; sat: number }>();
  for (let i = 0; i < pixels.length; i += 4) {
    const pr = pixels[i], pg = pixels[i + 1], pb = pixels[i + 2];
    r += pr; g += pg; b += pb; n += 1;
    const max = Math.max(pr, pg, pb), min = Math.min(pr, pg, pb);
    const sat = max - min;
    const key = ((pr >> 5) << 6) | ((pg >> 5) << 3) | (pb >> 5);
    const cur = buckets.get(key) || { r: 0, g: 0, b: 0, n: 0, sat: 0 };
    cur.r += pr; cur.g += pg; cur.b += pb; cur.n += 1; cur.sat += sat; buckets.set(key, cur);
  }
  r /= n; g /= n; b /= n;
  const avgLum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
  let best = Array.from(buckets.values()).sort((a, b) => (b.sat / b.n) - (a.sat / a.n))[0] || { r, g, b, n: 1 };
  let accent = rgbToHex([best.r / best.n, best.g / best.n, best.b / best.n]);
  let canvas = rgbToHex([r * 0.11 + 6, g * 0.11 + 6, b * 0.11 + 6]);
  if (luminance(canvas) > 0.055) canvas = mix(canvas, '#080808', 0.6);
  let panel = mix(canvas, accent, 0.09);
  if (contrastRatio(accent, canvas) < 4.5) accent = mix(accent, '#FFFFFF', 0.45);
  if (contrastRatio(accent, canvas) < 4.5) accent = '#DA702C';
  let text = avgLum < 0.46 ? '#D7D5CD' : '#CECDC3';
  if (contrastRatio(text, canvas) < 7) text = '#F2EFE5';
  return { colors: { accent, canvas, panel, text }, dark: avgLum < 0.5 };
}

export async function extractPaletteFromImage(file: File): Promise<PaletteExtraction> {
  const bitmap = await createImageBitmap(file);
  const c = document.createElement('canvas');
  c.width = 56; c.height = 56;
  const ctx = c.getContext('2d', { willReadFrequently: true })!;
  ctx.fillStyle = '#100F0F'; ctx.fillRect(0, 0, c.width, c.height);
  ctx.drawImage(bitmap, 0, 0, c.width, c.height);
  bitmap.close?.();
  const sampled = samplePalette(ctx.getImageData(0, 0, c.width, c.height).data);
  const dataUrl = c.toDataURL('image/jpeg', 0.82);
  return { ...sampled, dataUrl };
}

/** Extract palette from any same-origin URL or data URL (used for conversation backgrounds, including built-in SVGs). */
export async function extractPaletteFromImageSource(src: string): Promise<SampledPalette> {
  if (!src) throw new Error('背景图片为空');
  const img = new Image();
  img.decoding = 'async';
  await new Promise<void>((resolve, reject) => { img.onload = () => resolve(); img.onerror = () => reject(new Error('背景图片解析失败')); img.src = src; });
  const c = document.createElement('canvas');
  c.width = 56; c.height = 56;
  const ctx = c.getContext('2d', { willReadFrequently: true })!;
  ctx.fillStyle = '#100F0F'; ctx.fillRect(0, 0, c.width, c.height);
  ctx.drawImage(img, 0, 0, c.width, c.height);
  return samplePalette(ctx.getImageData(0, 0, c.width, c.height).data);
}
