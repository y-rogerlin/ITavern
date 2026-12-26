import type { SettingsPrefs } from '../types';
import { THEMES, DEFAULT_CUSTOM_THEME } from './themes';
import { deriveCustomTheme, luminance, contrastRatio, mix } from './palette';

function setVar(root: CSSStyleDeclaration, name: string, value: string) { root.setProperty(name, value); }

export function suffixFromHex(hex: string) { return hex.replace('#', '').match(/../g)?.map((x) => parseInt(x, 16)).join(', ') || '16, 15, 15'; }

export function applyAppearance(prefs: SettingsPrefs) {
  const root = document.documentElement;
  const themeId = prefs.theme || 'ink-copper';
  let theme: any;
  if (themeId === 'custom') {
    theme = deriveCustomTheme(prefs.customTheme || DEFAULT_CUSTOM_THEME);
  } else {
    theme = (THEMES as any)[themeId] || (THEMES as any)['ink-copper'];
  }
  root.dataset.theme = themeId;
  const vars: Record<string, string> = {
    '--canvas': theme.canvas, '--panel': theme.panel, '--raised': theme.raised, '--hover': theme.hover,
    '--line': theme.line, '--line-2': theme.line2, '--line-3': theme.line3, '--text': theme.text,
    '--text-strong': theme.strong, '--text-2': theme.text2, '--text-3': theme.text3, '--muted': theme.muted,
    '--accent': theme.accent, '--accent-hover': theme.accentHover, '--accent-pressed': theme.accentPressed,
    '--memory': theme.memory, '--success': theme.success, '--warning': theme.warning, '--danger': theme.danger,
    '--danger-text': theme.dangerText, '--paper': theme.paper, '--canvas-rgb': suffixFromHex(theme.canvas),
  };
  for (const [key, value] of Object.entries(vars)) setVar(root.style, key, value);
  root.style.setProperty('--msg-size', `${prefs.msgSize || 17}px`);
  root.style.setProperty('--msg-leading', String(prefs.msgLeading || 1.75));
  const assistantColor = theme.assistant || mix(theme.canvas, theme.panel, 0.4);
  const deepColor = theme.deep || mix(theme.canvas, '#000000', 0.2);
  const rawBg = prefs.uiBg || ({} as Partial<SettingsPrefs['uiBg']>);
  const bg = { kind: rawBg.kind ?? 'none', custom: rawBg.custom ?? '', dim: rawBg.dim ?? 0.58, opacity: rawBg.opacity ?? 0.8, blur: rawBg.blur ?? 0, glass: rawBg.glass ?? 0 };
  const active = bg.kind !== 'none' && (bg.kind === 'custom' ? !!bg.custom : true);
  const opacity = active ? Math.max(0.55, Math.min(1, Number(bg.opacity) || 0.8)) : 1;
  // Main canvas stays mostly see-through when a UI background is active, while panels/messages honour the opacity slider.
  const canvasAlpha = active ? Math.max(0.12, Math.min(0.72, opacity - 0.46)) : 1;
  root.style.setProperty('--surface-canvas', active ? `rgba(${suffixFromHex(theme.canvas)}, ${canvasAlpha})` : theme.canvas);
  root.style.setProperty('--surface-panel', active ? `rgba(${suffixFromHex(theme.panel)}, ${opacity})` : theme.panel);
  root.style.setProperty('--surface-raised', active ? `rgba(${suffixFromHex(theme.raised)}, ${Math.min(1, opacity + 0.08)})` : theme.raised);
  root.style.setProperty('--surface-hover', active ? `rgba(${suffixFromHex(theme.hover)}, ${Math.min(1, opacity + 0.14)})` : theme.hover);
  root.style.setProperty('--surface-assistant', active ? `rgba(${suffixFromHex(assistantColor)}, ${Math.min(1, opacity + 0.04)})` : assistantColor);
  root.style.setProperty('--surface-deep', active ? `rgba(${suffixFromHex(deepColor)}, ${Math.min(1, opacity + 0.12)})` : deepColor);
  root.style.setProperty('--ui-dim', String(active ? Math.max(0, Math.min(1, Number(bg.dim) || 0)) : 0));
  const glass = active ? Math.max(0, Math.min(24, Number(bg.glass) || 0)) : 0;
  root.style.setProperty('--glass-blur', `${glass}px`);
  document.body.classList.toggle('glass-on', active && glass > 0);
  const el = document.getElementById('ui-bg') as HTMLElement | null;
  if (el) {
    if (active) {
      const url = bg.kind === 'custom' ? `url("${bg.custom}")` : `url("/backgrounds/${bg.kind}.svg")`;
      el.style.display = 'block';
      el.style.backgroundImage = url;
      el.style.filter = `blur(${Number(bg.blur) || 0}px)`;
      el.style.transform = `scale(${1 + Math.min(0.25, (Number(bg.blur) || 0) / 160)})`;
    } else {
      el.style.display = 'none'; el.style.backgroundImage = 'none'; el.style.filter = 'none'; el.style.transform = 'none';
    }
  }
  const accentText = contrastRatio(theme.text, theme.canvas) >= 4.5 ? theme.text : '#F2EFE5';
  root.style.setProperty('--text', accentText);
  // expose resolved palette for devtools/tests without relying on Tailwind or inline styles elsewhere
  document.documentElement.dataset.palette = themeId;
}

export function conversationBgStyle(sessionAppearance: any, fallback: { kind: string; custom: string; dim: number }): Record<string, string> {
  const kind = sessionAppearance?.kind || sessionAppearance?.background || fallback.kind || 'none';
  const custom = sessionAppearance?.custom || sessionAppearance?.customBg || fallback.custom || '';
  const dim = Number(sessionAppearance?.dim ?? fallback.dim ?? 0.68);
  if (!kind || kind === 'none' || (kind === 'custom' && !custom)) return {};
  const image = kind === 'custom' ? `url("${custom}")` : `url("/backgrounds/${kind}.svg")`;
  return { backgroundImage: image, opacity: String(1), '--conv-dim': String(Math.max(0, Math.min(1, dim))) } as Record<string, string>;
}

export function linearLuminance(hex: string) { return luminance(hex); }
