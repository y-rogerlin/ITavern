/**
 * Frame-local static HTML renderer for the diagnostic Card Stage popup facade.
 *
 * `cardStagePopupHtmlRuntime` is intentionally self-contained: it is serialized with
 * Function.prototype.toString and interpolated into the fixed facade bootstrap, so it must not
 * reference module-scope values. It mirrors the policy of src/utils/safeCardHtml.ts and
 * src/utils/safeCardCss.ts without sharing their implementation: allowlisted structural tags and
 * attributes only, data: raster images only, no links, no event handlers, no active content, and a
 * strict CSS allowlist rendered in a closed shadow root with a style baseline and boundary guard.
 */

export interface CardStagePopupHtmlCounts {
  elements: number;
  textChars: number;
  styleTags: number;
  styles: number;
  cssRules: number;
  cssRulesDropped: number;
  declarationsDropped: number;
  inlineStyles: number;
  removedElements: number;
  removedAttributes: number;
  truncated: boolean;
}

export interface CardStagePopupHtmlRawStats {
  sourceChars: number;
  scriptTags: number;
  scriptsExternal: number;
  scriptsInline: number;
  scriptInlineChars: number;
  buttonTags: number;
  inputTags: number;
  selectTags: number;
  textareaTags: number;
  formTags: number;
  anchorTags: number;
  anchorsWithHref: number;
  anchorsExternal: number;
  anchorsFragment: number;
  anchorsOtherHref: number;
  svgTags: number;
  imgTags: number;
  imagesRemote: number;
  imagesData: number;
  imagesOtherSrc: number;
  eventHandlerAttrs: number;
  styleTags: number;
  inlineStyleAttrs: number;
  cssRules: number;
  cssRuleParseFailures: number;
}

export interface CardStagePopupHtmlDiagnostics {
  attempts: number;
  htmlRendered: number;
  textFallbacks: number;
  renderErrors: number;
  mode: 'none' | 'closed-shadow' | 'text';
  last: CardStagePopupHtmlCounts | null;
  rawStats: CardStagePopupHtmlRawStats | null;
}

export interface CardStagePopupHtmlRenderResult {
  rendered: boolean;
  mode: 'closed-shadow' | 'text';
  counts?: CardStagePopupHtmlCounts;
  rawStats?: CardStagePopupHtmlRawStats;
}

export interface CardStagePopupHtmlRuntimeApi {
  renderDisplay(host: HTMLElement, raw: string, doc: Document): CardStagePopupHtmlRenderResult;
  diagnostics(): CardStagePopupHtmlDiagnostics;
}

/** Shared with synthetic tests so assertions use the sanctioned tag/attribute policy. */
export const CARD_STAGE_POPUP_HTML_ROOT_CLASS = 'lts-card-root';
export const CARD_STAGE_POPUP_HTML_MODE = 'closed-shadow';

export function cardStagePopupHtmlRuntime(): CardStagePopupHtmlRuntimeApi {
  type A = any;
  var html = { attempts: 0, htmlRendered: 0, textFallbacks: 0, renderErrors: 0, mode: 'none' as 'none' | 'closed-shadow' | 'text', last: null as CardStagePopupHtmlCounts | null, rawStats: null as CardStagePopupHtmlRawStats | null };

  function count(value: A): number {
    var number = Number(value);
    if (!isFinite(number) || number < 0) return 0;
    number = Math.floor(number);
    return number > 1000000000 ? 1000000000 : number;
  }

  function setOf(list: string): A {
    var out: A = Object.create(null);
    var parts = list.split(/\s+/);
    for (var i = 0; i < parts.length; i += 1) if (parts[i]) out[parts[i]] = true;
    return out;
  }

  // ---------------------------------------------------------------------------------------------
  // CSS allowlist sanitizer (policy-aligned port of safeCardCss.ts)
  // ---------------------------------------------------------------------------------------------
  var CSS_ROOT_SELECTOR = ':where(.lts-card-root)';
  var CSS_ROOT_PREFIX_RE = /^(?::root|html|body)(?![A-Za-z0-9_-])(?:\s+(?::root|html|body)(?![A-Za-z0-9_-]))*/i;
  var CSS_HOST_PSEUDOS = setOf('host host-context slotted has-slotted');
  var CSS_POSITION_VALUES = setOf('static relative absolute');
  var CSS_NUMBER_RE = /[+-]?(?:\d*\.\d+|\d+\.?\d*)(?:[eE][+-]?\d+)?/y;
  var CSS_CUSTOM_PROPERTY_RE = /^--[A-Za-z0-9_-]{1,64}$/;
  var CSS_KEYFRAMES_NAME_RE = /^-?[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
  var CSS_MEDIA_CHARS_RE = /^[A-Za-z0-9_\-.,:%()\s/+<>=!]+$/;
  var CSS_MEDIA_BLOCKED_RE = /\b(?:url|expression|import|javascript|vbscript|behavior|binding)\b/i;
  var CSS_DANGEROUS_NAMES = setOf('url src image image-set -webkit-image-set cross-fade -webkit-cross-fade element -moz-element paint -webkit-canvas -webkit-named-image -moz-image-rect expression javascript vbscript behavior -moz-binding -ms-behavior binding import -webkit-format attr');
  var CSS_ALLOWED_FUNCTIONS = setOf('rgb rgba hsl hsla hwb lab lch oklab oklch color color-mix light-dark contrast-color calc clamp min max round mod rem abs sign sin cos tan asin acos atan atan2 pow sqrt hypot log exp linear-gradient radial-gradient conic-gradient repeating-linear-gradient repeating-radial-gradient repeating-conic-gradient -webkit-linear-gradient -moz-linear-gradient -o-linear-gradient -ms-linear-gradient -webkit-radial-gradient -moz-radial-gradient -webkit-repeating-linear-gradient -webkit-repeating-radial-gradient -webkit-gradient translate translatex translatey translatez translate3d scale scalex scaley scalez scale3d rotate rotatex rotatey rotatez rotate3d skew skewx skewy matrix matrix3d perspective blur brightness contrast drop-shadow grayscale hue-rotate invert opacity saturate sepia circle ellipse inset polygon path rect xywh shape fit-content minmax repeat cubic-bezier steps linear var env counter counters symbols');
  var CSS_ALLOWED_PROPERTIES = setOf([
    'display position top right bottom left inset inset-block inset-block-start inset-block-end inset-inline inset-inline-start inset-inline-end z-index float clear box-sizing',
    'width min-width max-width height min-height max-height inline-size min-inline-size max-inline-size block-size min-block-size max-block-size aspect-ratio',
    'margin margin-top margin-right margin-bottom margin-left margin-block margin-block-start margin-block-end margin-inline margin-inline-start margin-inline-end',
    'padding padding-top padding-right padding-bottom padding-left padding-block padding-block-start padding-block-end padding-inline padding-inline-start padding-inline-end',
    'overflow overflow-x overflow-y overflow-wrap overscroll-behavior overscroll-behavior-x overscroll-behavior-y visibility opacity object-fit object-position',
    'flex flex-grow flex-shrink flex-basis flex-direction flex-wrap flex-flow order justify-content justify-items justify-self align-content align-items align-self place-content place-items place-self gap row-gap column-gap',
    'grid grid-template grid-template-columns grid-template-rows grid-template-areas grid-auto-flow grid-auto-columns grid-auto-rows grid-column grid-column-start grid-column-end grid-row grid-row-start grid-row-end grid-area grid-gap grid-row-gap grid-column-gap',
    'font font-family font-size font-style font-weight font-variant font-variant-numeric font-variant-caps font-stretch font-feature-settings font-variation-settings font-kerning font-optical-sizing font-synthesis font-size-adjust line-height letter-spacing word-spacing text-align text-align-last text-indent text-transform',
    'text-decoration text-decoration-line text-decoration-color text-decoration-style text-decoration-thickness text-underline-offset text-underline-position text-shadow text-overflow text-wrap text-wrap-mode text-wrap-style white-space white-space-collapse word-break word-wrap hyphens vertical-align unicode-bidi direction writing-mode text-orientation line-clamp -webkit-line-clamp -webkit-box-orient -webkit-text-fill-color -webkit-text-stroke -webkit-text-stroke-color -webkit-text-stroke-width',
    'list-style list-style-type list-style-position list-style-image color background background-color background-image background-position background-position-x background-position-y background-size background-repeat background-attachment background-origin background-clip background-blend-mode -webkit-background-clip -webkit-background-origin -webkit-background-size accent-color caret-color color-scheme print-color-adjust -webkit-print-color-adjust',
    'border border-width border-style border-color border-top border-right border-bottom border-left border-top-width border-right-width border-bottom-width border-left-width border-top-style border-right-style border-bottom-style border-left-style border-top-color border-right-color border-bottom-color border-left-color border-block border-block-start border-block-end border-block-width border-block-style border-block-color border-inline border-inline-start border-inline-end border-inline-width border-inline-style border-inline-color border-radius border-top-left-radius border-top-right-radius border-bottom-right-radius border-bottom-left-radius border-start-start-radius border-start-end-radius border-end-start-radius border-end-end-radius border-collapse border-spacing border-image border-image-source border-image-slice border-image-width border-image-outset border-image-repeat',
    'outline outline-color outline-style outline-width outline-offset box-shadow filter backdrop-filter -webkit-backdrop-filter -webkit-filter mix-blend-mode isolation clip-path clip mask mask-image mask-position mask-size mask-repeat mask-origin mask-clip mask-composite mask-mode -webkit-mask -webkit-mask-image -webkit-mask-position -webkit-mask-size -webkit-mask-repeat -webkit-mask-origin -webkit-mask-clip -webkit-mask-composite',
    'transform transform-origin transform-style transform-box perspective perspective-origin backface-visibility translate rotate scale transition transition-property transition-duration transition-timing-function transition-delay transition-behavior animation animation-name animation-duration animation-timing-function animation-delay animation-iteration-count animation-direction animation-fill-mode animation-play-state animation-composition -webkit-transform -webkit-transform-origin -webkit-transform-style -webkit-perspective -webkit-perspective-origin -webkit-backface-visibility -webkit-transition -webkit-transition-property -webkit-transition-duration -webkit-transition-timing-function -webkit-transition-delay -webkit-animation -webkit-animation-name -webkit-animation-duration -webkit-animation-timing-function -webkit-animation-delay -webkit-animation-iteration-count -webkit-animation-direction -webkit-animation-fill-mode -webkit-animation-play-state',
    'table-layout caption-side empty-cells columns column-count column-width column-rule column-rule-color column-rule-style column-rule-width column-span column-fill break-inside break-before break-after page-break-inside page-break-before page-break-after orphans widows content quotes counter-reset counter-increment counter-set cursor pointer-events touch-action user-select -webkit-user-select scrollbar-color scrollbar-width scroll-behavior scroll-margin scroll-margin-top scroll-padding scroll-padding-top scroll-snap-align scroll-snap-type scroll-snap-stop resize all will-change',
    '-webkit-box-flex -webkit-box-pack -webkit-box-align -webkit-box-ordinal-group -webkit-align-items -webkit-align-content -webkit-align-self -webkit-justify-content -webkit-flex -webkit-flex-grow -webkit-flex-shrink -webkit-flex-basis -webkit-flex-direction -webkit-flex-wrap -webkit-flex-flow -webkit-order'
  ].join(' '));
  var CSS_MAX = { cssChars: 128 * 1024, inlineChars: 8 * 1024, valueChars: 2048, selectorChars: 1024, selectorsPerRule: 64, rules: 2000, keyframes: 64, nesting: 8, mediaChars: 400, functionDepth: 32, bracketDepth: 16 };
  var CSS_PUNCTUATION: A = { '{': 'lbrace', '}': 'rbrace', '(': 'lparen', ')': 'rparen', '[': 'lbracket', ']': 'rbracket', ':': 'colon', ';': 'semicolon', ',': 'comma' };

  function cssWhitespace(ch: string): boolean { return ch === ' ' || ch === '\n' || ch === '\r' || ch === '\t' || ch === '\f'; }
  function cssHex(code: number): boolean { return (code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102); }
  function cssNameStartCode(code: number): boolean { return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code >= 128; }
  function cssNameCode(code: number): boolean { return cssNameStartCode(code) || (code >= 48 && code <= 57) || code === 45; }
  function cssEscapeStart(src: string, index: number): boolean {
    if (src.charAt(index) !== '\\') return false;
    var next = src.charAt(index + 1);
    return next !== '' && next !== '\n' && next !== '\r' && next !== '\f';
  }
  function cssStartsIdentifier(src: string, index: number): boolean {
    var ch = src.charAt(index);
    if (!ch) return false;
    if (ch === '-') { var next = src.charAt(index + 1); return next === '-' || cssNameStartCode(src.charCodeAt(index + 1)) || cssEscapeStart(src, index + 1); }
    return cssNameStartCode(src.charCodeAt(index)) || cssEscapeStart(src, index);
  }
  function cssConsumeEscape(src: string, index: number): A {
    var i = index + 1; var hex = '';
    while (i < src.length && hex.length < 6 && cssHex(src.charCodeAt(i))) { hex += src.charAt(i); i += 1; }
    if (hex) {
      if (i < src.length && cssWhitespace(src.charAt(i))) i += src.charAt(i) === '\r' && src.charAt(i + 1) === '\n' ? 2 : 1;
      var point = parseInt(hex, 16);
      if (!point || point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff)) point = 0xfffd;
      return { end: i, value: String.fromCodePoint(point) };
    }
    if (i >= src.length) return { end: i, value: '\ufffd' };
    return { end: i + 1, value: src.charAt(i) };
  }
  function cssConsumeIdentifier(src: string, index: number): A {
    var i = index; var value = '';
    while (i < src.length) {
      var code = src.charCodeAt(i);
      if (cssNameCode(code)) { value += src.charAt(i); i += 1; }
      else if (src.charAt(i) === '\\' && cssEscapeStart(src, i)) { var escaped = cssConsumeEscape(src, i); value += escaped.value; i = escaped.end; }
      else break;
    }
    return { end: i, value: value };
  }
  function tokenizeCss(src: string): A {
    var tokens: A[] = []; var unterminated = false; var i = 0;
    while (i < src.length) {
      var ch = src.charAt(i);
      if (cssWhitespace(ch)) { var wsStart = i; while (i < src.length && cssWhitespace(src.charAt(i))) i += 1; tokens.push({ t: 'whitespace', r: src.slice(wsStart, i), v: '' }); continue; }
      if (ch === '/' && src.charAt(i + 1) === '*') {
        var commentEnd = src.indexOf('*/', i + 2);
        if (commentEnd < 0) { unterminated = true; tokens.push({ t: 'comment', r: src.slice(i), v: '' }); i = src.length; }
        else { tokens.push({ t: 'comment', r: src.slice(i, commentEnd + 2), v: '' }); i = commentEnd + 2; }
        continue;
      }
      if (ch === '"' || ch === "'") {
        var quote = ch; var strStart = i; i += 1; var bad = false; var closed = false;
        while (i < src.length) {
          var sc = src.charAt(i);
          if (sc === quote) { i += 1; closed = true; break; }
          if (sc === '\\') {
            var next = src.charAt(i + 1);
            if (next === '') { i += 1; bad = true; break; }
            if (next === '\n' || next === '\f') { i += 2; continue; }
            if (next === '\r') { i += src.charAt(i + 2) === '\n' ? 3 : 2; continue; }
            i = cssConsumeEscape(src, i).end; continue;
          }
          if (sc === '\n' || sc === '\r' || sc === '\f') { bad = true; break; }
          i += 1;
        }
        if (!closed) bad = true;
        tokens.push({ t: bad ? 'bad-string' : 'string', r: src.slice(strStart, i), v: '' });
        continue;
      }
      if (ch === '@' && cssStartsIdentifier(src, i + 1)) {
        var atIdent = cssConsumeIdentifier(src, i + 1);
        tokens.push({ t: 'at', r: src.slice(i, atIdent.end), v: atIdent.value.toLowerCase() });
        i = atIdent.end; continue;
      }
      if (cssStartsIdentifier(src, i)) {
        var ident = cssConsumeIdentifier(src, i);
        if (src.charAt(ident.end) === '(') { tokens.push({ t: 'function', r: src.slice(i, ident.end + 1), v: ident.value.toLowerCase() }); i = ident.end + 1; }
        else { tokens.push({ t: 'ident', r: src.slice(i, ident.end), v: ident.value }); i = ident.end; }
        continue;
      }
      CSS_NUMBER_RE.lastIndex = i;
      var number = CSS_NUMBER_RE.exec(src);
      if (number) { tokens.push({ t: 'number', r: number[0], v: number[0] }); i += number[0].length; continue; }
      var punct = CSS_PUNCTUATION[ch];
      if (punct) { tokens.push({ t: punct, r: ch, v: ch }); i += 1; continue; }
      tokens.push({ t: 'delim', r: ch, v: ch }); i += 1;
    }
    return { tokens: tokens, unterminated: unterminated };
  }
  function cssTrivia(token: A): boolean { return token.t === 'whitespace' || token.t === 'comment'; }
  function trimCssTrivia(tokens: A[], start: number, end: number): number[] {
    while (start < end && cssTrivia(tokens[start])) start += 1;
    while (end > start && cssTrivia(tokens[end - 1])) end -= 1;
    return [start, end];
  }
  function joinCssRaw(tokens: A[], start: number, end: number): string {
    var out = '';
    for (var i = start; i < end; i += 1) out += tokens[i].r;
    return out;
  }
  function meaningfulCss(tokens: A[], start: number, end: number): A[] {
    var out: A[] = [];
    for (var i = start; i < end; i += 1) if (!cssTrivia(tokens[i])) out.push(tokens[i]);
    return out;
  }
  function findCssBlockStart(tokens: A[], start: number, end: number): A {
    var paren = 0; var bracket = 0;
    for (var i = start; i < end; i += 1) {
      var token = tokens[i];
      if (token.t === 'function' || token.t === 'lparen') paren += 1;
      else if (token.t === 'rparen' && paren > 0) paren -= 1;
      else if (token.t === 'lbracket') bracket += 1;
      else if (token.t === 'rbracket' && bracket > 0) bracket -= 1;
      if (paren === 0 && bracket === 0) {
        if (token.t === 'lbrace') return { open: i, terminator: -1 };
        if (token.t === 'semicolon' || token.t === 'rbrace') return { open: -1, terminator: i };
      }
    }
    return { open: -1, terminator: end };
  }
  function findCssMatchingBrace(tokens: A[], open: number, end: number): number {
    var depth = 1;
    for (var i = open + 1; i < end; i += 1) {
      if (tokens[i].t === 'lbrace') depth += 1;
      else if (tokens[i].t === 'rbrace') { depth -= 1; if (depth === 0) return i; }
    }
    return -1;
  }
  function afterCssAtRule(tokens: A[], scan: A, end: number): number {
    if (scan.open >= 0) { var close = findCssMatchingBrace(tokens, scan.open, end); return close >= 0 ? close + 1 : end; }
    return scan.terminator < end ? scan.terminator + 1 : end;
  }
  function normalizeCssMedia(tokens: A[], start: number, end: number): string | null {
    var normalized = '';
    for (var i = start; i < end; i += 1) normalized += cssTrivia(tokens[i]) ? ' ' : tokens[i].r;
    normalized = normalized.replace(/\s+/g, ' ').replace(/^\s+|\s+$/g, '');
    var paren = 0; var balanced = true;
    for (var j = 0; j < normalized.length; j += 1) {
      var ch = normalized.charAt(j);
      if (ch === '(') paren += 1;
      else if (ch === ')') { paren -= 1; if (paren < 0) balanced = false; }
    }
    if (!normalized || normalized.length > CSS_MAX.mediaChars || !balanced || paren !== 0
      || !CSS_MEDIA_CHARS_RE.test(normalized) || CSS_MEDIA_BLOCKED_RE.test(normalized) || normalized.indexOf('</') >= 0) return null;
    var raw = joinCssRaw(tokens, start, end).replace(/^\s+|\s+$/g, '');
    return raw || null;
  }
  function validKeyframeSelector(raw: string): boolean {
    var parts = raw.split(',');
    if (!parts.length) return false;
    for (var i = 0; i < parts.length; i += 1) {
      var value = parts[i].replace(/^\s+|\s+$/g, '');
      if (/^(?:from|to)$/i.test(value)) continue;
      var match = /^([+-]?(?:\d+(?:\.\d+)?|\.\d+))%$/.exec(value);
      if (!match) return false;
      var number = Number(match[1]);
      if (!isFinite(number) || number < 0 || number > 100) return false;
    }
    return true;
  }
  function parseCssKeyframes(tokens: A[], start: number, end: number, depth: number, ctx: A): string {
    var rules: string[] = []; var i = start;
    while (i < end) {
      while (i < end && cssTrivia(tokens[i])) i += 1;
      if (i >= end) break;
      if (tokens[i].t === 'semicolon') { i += 1; continue; }
      if (tokens[i].t === 'at') { ctx.rulesDropped += 1; i = afterCssAtRule(tokens, findCssBlockStart(tokens, i + 1, end), end); continue; }
      var scan = findCssBlockStart(tokens, i, end);
      if (scan.open < 0) { if (scan.terminator < end) { ctx.rulesDropped += 1; i = scan.terminator + 1; continue; } break; }
      var close = findCssMatchingBrace(tokens, scan.open, end);
      if (close < 0) { ctx.rulesDropped += 1; break; }
      var selector = '';
      var selTokens = meaningfulCss(tokens, i, scan.open);
      for (var s = 0; s < selTokens.length; s += 1) selector += selTokens[s].r;
      if (!validKeyframeSelector(selector)) { ctx.rulesDropped += 1; i = close + 1; continue; }
      var parts = parseCssDeclarationBlock(tokens, scan.open + 1, close, depth, ctx, null);
      if (parts.decls.length) rules.push(selector + ' { ' + parts.decls.join(' ') + ' }');
      i = close + 1;
    }
    return rules.join('\n');
  }
  function parseCssAtRule(tokens: A[], index: number, end: number, depth: number, ctx: A): A {
    var name = tokens[index].v;
    var scan = findCssBlockStart(tokens, index + 1, end);
    var next = afterCssAtRule(tokens, scan, end);
    if (name === 'import' || name === 'charset' || name === 'font-face') { ctx.rulesDropped += 1; return { css: '', next: next }; }
    if (name === 'keyframes' || name === '-webkit-keyframes') {
      if (scan.open < 0) { ctx.rulesDropped += 1; return { css: '', next: next }; }
      var close = findCssMatchingBrace(tokens, scan.open, end);
      if (close < 0) { ctx.rulesDropped += 1; return { css: '', next: end }; }
      if (ctx.keyframes >= CSS_MAX.keyframes) { ctx.rulesDropped += 1; return { css: '', next: close + 1 }; }
      var nameTokens = meaningfulCss(tokens, index + 1, scan.open);
      if (nameTokens.length !== 1 || nameTokens[0].t !== 'ident' || !CSS_KEYFRAMES_NAME_RE.test(nameTokens[0].v)) { ctx.rulesDropped += 1; return { css: '', next: close + 1 }; }
      var body = parseCssKeyframes(tokens, scan.open + 1, close, depth + 1, ctx);
      ctx.keyframes += 1;
      var printedName = name === '-webkit-keyframes' ? '-webkit-keyframes' : 'keyframes';
      return { css: '@' + printedName + ' ' + nameTokens[0].v + ' { ' + body + ' }', next: close + 1 };
    }
    if (name === 'media') {
      if (scan.open < 0) { ctx.rulesDropped += 1; return { css: '', next: next }; }
      var closeMedia = findCssMatchingBrace(tokens, scan.open, end);
      if (closeMedia < 0) { ctx.rulesDropped += 1; return { css: '', next: end }; }
      if (depth >= CSS_MAX.nesting) { ctx.rulesDropped += 1; return { css: '', next: closeMedia + 1 }; }
      var condition = normalizeCssMedia(tokens, index + 1, scan.open);
      if (!condition) { ctx.rulesDropped += 1; return { css: '', next: closeMedia + 1 }; }
      var inner = parseCssRuleList(tokens, scan.open + 1, closeMedia, depth + 1, ctx);
      return { css: inner ? '@media ' + condition + ' { ' + inner + ' }' : '', next: closeMedia + 1 };
    }
    ctx.rulesDropped += 1;
    return { css: '', next: next };
  }
  function validCssSelector(selector: string): boolean {
    var scan = tokenizeCss(selector);
    if (scan.unterminated) return false;
    var paren = 0; var bracket = 0; var previous: A = null; var meaningful = 0;
    for (var i = 0; i < scan.tokens.length; i += 1) {
      var token = scan.tokens[i];
      if (cssTrivia(token)) continue;
      meaningful += 1;
      if (token.t === 'function') {
        if (previous && previous.t === 'colon' && CSS_HOST_PSEUDOS[token.v.toLowerCase()]) return false;
        if (CSS_DANGEROUS_NAMES[token.v.toLowerCase()]) return false;
        paren += 1; if (paren > CSS_MAX.functionDepth) return false;
      } else if (token.t === 'lparen') { paren += 1; if (paren > CSS_MAX.functionDepth) return false; }
      else if (token.t === 'rparen') { if (paren === 0) return false; paren -= 1; }
      else if (token.t === 'lbracket') { bracket += 1; if (bracket > CSS_MAX.bracketDepth) return false; }
      else if (token.t === 'rbracket') { if (bracket === 0) return false; bracket -= 1; }
      else if (token.t === 'ident') { if (previous && previous.t === 'colon' && CSS_HOST_PSEUDOS[token.v.toLowerCase()]) return false; }
      else if (token.t === 'at' || token.t === 'semicolon' || token.t === 'lbrace' || token.t === 'rbrace' || token.t === 'bad-string') return false;
      else if (token.t === 'delim' && token.r === '\\') return false;
      previous = token;
    }
    return meaningful > 0 && paren === 0 && bracket === 0;
  }
  function sanitizeCssSelectorList(raw: string, ctx: A): string | null {
    var trimmed = raw.replace(/^\s+|\s+$/g, '');
    if (!trimmed) { ctx.rulesDropped += 1; return null; }
    if (trimmed.length > CSS_MAX.selectorChars * CSS_MAX.selectorsPerRule) { ctx.rulesDropped += 1; return null; }
    var tokens = tokenizeCss(trimmed).tokens;
    var segments: A[][] = []; var segmentStart = 0; var paren = 0; var bracket = 0;
    for (var i = 0; i < tokens.length; i += 1) {
      var token = tokens[i];
      if (token.t === 'function' || token.t === 'lparen') paren += 1;
      else if (token.t === 'rparen' && paren > 0) paren -= 1;
      else if (token.t === 'lbracket') bracket += 1;
      else if (token.t === 'rbracket' && bracket > 0) bracket -= 1;
      if (token.t === 'comma' && paren === 0 && bracket === 0) { segments.push(tokens.slice(segmentStart, i)); segmentStart = i + 1; }
    }
    segments.push(tokens.slice(segmentStart));
    if (segments.length > CSS_MAX.selectorsPerRule) { ctx.rulesDropped += 1; return null; }
    var selectors: string[] = [];
    for (var s = 0; s < segments.length; s += 1) {
      var source = joinCssRaw(segments[s], 0, segments[s].length).replace(/^\s+|\s+$/g, '');
      if (!source) { ctx.rulesDropped += 1; return null; }
      if (source.length > CSS_MAX.selectorChars) { ctx.rulesDropped += 1; return null; }
      var mapped = source.replace(CSS_ROOT_PREFIX_RE, CSS_ROOT_SELECTOR);
      if (!validCssSelector(mapped)) { ctx.rulesDropped += 1; return null; }
      selectors.push(mapped);
    }
    return selectors.join(', ');
  }
  function validCssValue(tokens: A[], start: number, end: number, property: string): boolean {
    var paren = 0; var bracket = 0;
    for (var i = start; i < end; i += 1) {
      var token = tokens[i];
      if (cssTrivia(token)) continue;
      if (token.t === 'function') {
        if (!CSS_ALLOWED_FUNCTIONS[token.v]) return false;
        paren += 1; if (paren > CSS_MAX.functionDepth) return false;
      } else if (token.t === 'lparen') { paren += 1; if (paren > CSS_MAX.functionDepth) return false; }
      else if (token.t === 'rparen') { if (paren === 0) return false; paren -= 1; }
      else if (token.t === 'lbracket') { bracket += 1; if (bracket > CSS_MAX.bracketDepth) return false; }
      else if (token.t === 'rbracket') { if (bracket === 0) return false; bracket -= 1; }
      else if (token.t === 'ident') { if (CSS_DANGEROUS_NAMES[token.v.toLowerCase()]) return false; }
      else if (token.t === 'at' || token.t === 'lbrace' || token.t === 'rbrace' || token.t === 'semicolon' || token.t === 'bad-string') return false;
      else if (token.t === 'delim' && (token.r === '!' || token.r === '<' || token.r === '>' || token.r === '@' || token.r === '\\')) return false;
    }
    if (paren !== 0 || bracket !== 0) return false;
    if (property === 'position') {
      var meaningful = meaningfulCss(tokens, start, end);
      if (meaningful.length !== 1 || meaningful[0].t !== 'ident' || !CSS_POSITION_VALUES[meaningful[0].v.toLowerCase()]) return false;
    }
    if (property === 'background' || property === 'background-attachment') {
      for (var j = start; j < end; j += 1) if (tokens[j].t === 'ident' && tokens[j].v.toLowerCase() === 'fixed') return false;
    }
    return true;
  }
  function sanitizeCssDeclaration(tokens: A[], start: number, end: number, ctx: A): string {
    var trimmed = trimCssTrivia(tokens, start, end); var a = trimmed[0]; var b = trimmed[1];
    if (a >= b || tokens[a].t !== 'ident') { ctx.declarationsDropped += 1; return ''; }
    var token = tokens[a]; var property: string; var outputProperty: string;
    if (token.r.indexOf('--') === 0) {
      if (!CSS_CUSTOM_PROPERTY_RE.test(token.r)) { ctx.declarationsDropped += 1; return ''; }
      property = token.r; outputProperty = token.r;
    } else {
      property = token.v.toLowerCase();
      if (!CSS_ALLOWED_PROPERTIES[property]) { ctx.declarationsDropped += 1; return ''; }
      outputProperty = property;
    }
    var colon = a + 1;
    while (colon < b && cssTrivia(tokens[colon])) colon += 1;
    if (colon >= b || tokens[colon].t !== 'colon') { ctx.declarationsDropped += 1; return ''; }
    var valueRange = trimCssTrivia(tokens, colon + 1, b); var valueStart = valueRange[0]; var valueEnd = valueRange[1];
    if (valueStart >= valueEnd) return '';
    var important = false; var last = valueEnd - 1;
    while (last >= valueStart && cssTrivia(tokens[last])) last -= 1;
    if (last >= valueStart && tokens[last].t === 'ident' && tokens[last].v.toLowerCase() === 'important') {
      var bang = last - 1;
      while (bang >= valueStart && cssTrivia(tokens[bang])) bang -= 1;
      if (bang >= valueStart && tokens[bang].t === 'delim' && tokens[bang].r === '!') {
        important = true;
        var innerRange = trimCssTrivia(tokens, valueStart, bang); valueStart = innerRange[0]; valueEnd = innerRange[1];
      }
    }
    if (valueStart >= valueEnd) return '';
    var value = joinCssRaw(tokens, valueStart, valueEnd).replace(/^\s+|\s+$/g, '');
    if (value.length > CSS_MAX.valueChars) { ctx.declarationsDropped += 1; return ''; }
    if (!validCssValue(tokens, valueStart, valueEnd, property)) { ctx.declarationsDropped += 1; return ''; }
    return outputProperty + ': ' + value + (important ? ' !important' : '') + ';';
  }
  function parseCssDeclarationBlock(tokens: A[], start: number, end: number, depth: number, ctx: A, selector: string | null): A {
    var decls: string[] = []; var parts: string[] = []; var pending: string[] = [];
    var i = start; var statementStart = start; var paren = 0; var bracket = 0;
    function flushPending(): void { if (selector !== null && pending.length) parts.push(selector + ' { ' + pending.join(' ') + ' }'); pending = []; }
    function processStatement(from: number, to: number): void {
      var range = trimCssTrivia(tokens, from, to); var a = range[0]; var b = range[1];
      if (a >= b) return;
      if (tokens[a].t === 'at') { ctx.declarationsDropped += 1; return; }
      var declaration = sanitizeCssDeclaration(tokens, a, b, ctx);
      if (!declaration) return;
      decls.push(declaration);
      if (selector !== null) pending.push(declaration);
    }
    function processNested(headerStart: number, open: number, close: number): void {
      var header = meaningfulCss(tokens, headerStart, open);
      if (!header.length) return;
      if (header[0].t !== 'at') { ctx.rulesDropped += 1; return; }
      var name = header[0].v;
      if (name !== 'media' || selector === null) { ctx.rulesDropped += 1; return; }
      if (depth >= CSS_MAX.nesting) { ctx.rulesDropped += 1; return; }
      var firstAt = headerStart;
      while (firstAt < open && tokens[firstAt] !== header[0]) firstAt += 1;
      var condition = normalizeCssMedia(tokens, firstAt + 1, open);
      if (!condition) { ctx.rulesDropped += 1; return; }
      flushPending();
      var inner = parseCssDeclarationBlock(tokens, open + 1, close, depth + 1, ctx, selector);
      if (inner.parts.length) parts.push('@media ' + condition + ' { ' + inner.parts.join('\n') + ' }');
    }
    while (i < end) {
      var token = tokens[i];
      if (token.t === 'comment') { i += 1; continue; }
      if (token.t === 'function' || token.t === 'lparen') paren += 1;
      else if (token.t === 'rparen' && paren > 0) paren -= 1;
      else if (token.t === 'lbracket') bracket += 1;
      else if (token.t === 'rbracket' && bracket > 0) bracket -= 1;
      if (paren === 0 && bracket === 0) {
        if (token.t === 'semicolon') { processStatement(statementStart, i); statementStart = i + 1; i += 1; continue; }
        if (token.t === 'lbrace') {
          var close = findCssMatchingBrace(tokens, i, end);
          if (close < 0) { ctx.rulesDropped += 1; flushPending(); return { decls: decls, parts: parts }; }
          processNested(statementStart, i, close);
          i = close + 1; statementStart = i; continue;
        }
      }
      i += 1;
    }
    if (statementStart < end) processStatement(statementStart, end);
    flushPending();
    return { decls: decls, parts: parts };
  }
  function parseCssQualifiedRule(tokens: A[], open: number, close: number, selector: string, depth: number, ctx: A): string {
    if (depth > CSS_MAX.nesting) { ctx.rulesDropped += 1; return ''; }
    var result = parseCssDeclarationBlock(tokens, open + 1, close, depth, ctx, selector);
    if (!result.parts.length) return '';
    ctx.rules += 1;
    return result.parts.join('\n');
  }
  function parseCssRuleList(tokens: A[], start: number, end: number, depth: number, ctx: A): string {
    var out: string[] = []; var i = start;
    while (i < end) {
      while (i < end && cssTrivia(tokens[i])) i += 1;
      if (i >= end) break;
      var token = tokens[i];
      if (token.t === 'at') {
        var at = parseCssAtRule(tokens, i, end, depth, ctx);
        if (at.css) out.push(at.css);
        i = Math.max(at.next, i + 1); continue;
      }
      if (token.t === 'semicolon' || token.t === 'rbrace') { ctx.rulesDropped += 1; i += 1; continue; }
      var scan = findCssBlockStart(tokens, i, end);
      if (scan.open < 0) { ctx.rulesDropped += 1; if (scan.terminator >= end) break; i = scan.terminator + 1; continue; }
      var close = findCssMatchingBrace(tokens, scan.open, end);
      if (close < 0) { ctx.rulesDropped += 1; break; }
      var selector = sanitizeCssSelectorList(joinCssRaw(tokens, i, scan.open), ctx);
      if (selector) {
        if (ctx.rules >= CSS_MAX.rules) ctx.rulesDropped += 1;
        else { var css = parseCssQualifiedRule(tokens, scan.open, close, selector, depth + 1, ctx); if (css) out.push(css); }
      }
      i = close + 1;
    }
    return out.join('\n');
  }
  function collectCssInlineDeclarations(tokens: A[], start: number, end: number, ctx: A): string {
    var out: string[] = []; var segmentStart = start; var paren = 0; var bracket = 0;
    function process(from: number, to: number): void {
      var range = trimCssTrivia(tokens, from, to); var a = range[0]; var b = range[1];
      if (a >= b) return;
      if (tokens[a].t === 'at') { ctx.declarationsDropped += 1; return; }
      var declaration = sanitizeCssDeclaration(tokens, a, b, ctx);
      if (declaration) out.push(declaration);
    }
    for (var i = start; i < end; i += 1) {
      var token = tokens[i];
      if (token.t === 'function' || token.t === 'lparen') paren += 1;
      else if (token.t === 'rparen' && paren > 0) paren -= 1;
      else if (token.t === 'lbracket') bracket += 1;
      else if (token.t === 'rbracket' && bracket > 0) bracket -= 1;
      if (token.t === 'semicolon' && paren === 0 && bracket === 0) { process(segmentStart, i); segmentStart = i + 1; }
    }
    process(segmentStart, end);
    return out.join(' ');
  }
  function sanitizeCss(input: string, inline: boolean): A {
    var raw = String(input == null ? '' : input).replace(/\u0000/g, '\ufffd');
    if (!raw.replace(/\s+/g, '')) return { css: '', rules: 0, rulesDropped: 0, declarationsDropped: 0, kept: false };
    if (raw.length > (inline ? CSS_MAX.inlineChars : CSS_MAX.cssChars)) return { css: '', rules: 0, rulesDropped: 1, declarationsDropped: 0, kept: false };
    var scan = tokenizeCss(raw);
    if (scan.unterminated) return { css: '', rules: 0, rulesDropped: 1, declarationsDropped: 0, kept: false };
    var ctx: A = { rules: 0, keyframes: 0, rulesDropped: 0, declarationsDropped: 0 };
    var css = inline ? collectCssInlineDeclarations(scan.tokens, 0, scan.tokens.length, ctx) : parseCssRuleList(scan.tokens, 0, scan.tokens.length, 0, ctx);
    return { css: css, rules: ctx.rules, rulesDropped: ctx.rulesDropped, declarationsDropped: ctx.declarationsDropped, kept: !!css };
  }

  // ---------------------------------------------------------------------------------------------
  // HTML allowlist sanitizer (policy-aligned port of safeCardHtml.ts; no links, no active content)
  // ---------------------------------------------------------------------------------------------
  var HTML_TAGS = setOf('abbr address article aside b bdi bdo big blockquote br button caption center cite code col colgroup dd del details dfn dialog div dl dt em fieldset figcaption figure footer h1 h2 h3 h4 h5 h6 header hr i img input ins kbd label legend li main mark menu meter nav ol optgroup option output p pre progress q rp rt ruby s samp search section select small span strong sub summary sup table tbody td textarea tfoot th thead time tr u ul var wbr');
  var HTML_DROP_WITH_CONTENT = setOf('applet area audio base canvas embed frame frameset fencedframe iframe link map math meta noembed noframes noscript object param picture portal script slot source style svg template title track video xmp');
  var HTML_VOID = setOf('br col hr img input wbr');
  var HTML_INPUT_TYPES = setOf('button checkbox color date datetime-local email hidden month number radio range reset search submit tel text time url week');
  var HTML_GLOBAL_ATTRS = setOf('class id title lang dir hidden inert role style tabindex');
  var HTML_BOOLEAN_ATTRS = setOf('open disabled checked readonly required multiple selected');
  var HTML_TAG_ATTRS: A = {
    img: setOf('src alt width height'),
    table: setOf('width height align'), caption: setOf('align'), colgroup: setOf('span width align valign'), col: setOf('span width align valign'),
    thead: setOf('align valign'), tbody: setOf('align valign'), tfoot: setOf('align valign'), tr: setOf('align valign'),
    td: setOf('colspan rowspan headers width height align valign'), th: setOf('colspan rowspan headers scope abbr width height align valign'),
    ol: setOf('start type reversed'), li: setOf('value'), details: setOf('open'), dialog: setOf('open'), time: setOf('datetime'),
    label: setOf('for'), button: setOf('type name value disabled'),
    input: setOf('type name value placeholder disabled checked readonly required min max step minlength maxlength size multiple'),
    select: setOf('name disabled required multiple size'), option: setOf('value selected disabled label'), optgroup: setOf('label disabled'),
    textarea: setOf('name rows cols placeholder disabled readonly required maxlength minlength wrap'), fieldset: setOf('name disabled'),
    output: setOf('name for'), progress: setOf('value max'), meter: setOf('value min max low high optimum')
  };
  var HTML_LIMITS = { htmlChars: 512 * 1024, elements: 3000, depth: 64, attributes: 32, classTokens: 16, classesChars: 256, dataChars: 1024, ariaChars: 256, titleChars: 512, valueChars: 1024, inlineStyleChars: 8 * 1024, dataImageChars: 384 * 1024 };
  var CLASS_RE = /^-{0,2}[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
  var ID_RE = /^-{0,2}[A-Za-z_][A-Za-z0-9_-]{0,127}$/;
  var NAME_RE = /^[A-Za-z_][A-Za-z0-9_.:-]{0,63}$/;
  var LANG_RE = /^[A-Za-z]{1,8}(?:-[A-Za-z0-9]{1,8})*$/;
  var ROLE_RE = /^[A-Za-z][A-Za-z0-9-]*(?: [A-Za-z][A-Za-z0-9-]*){0,3}$/;
  var NUMBER_RE = /^[+-]?(?:\d{1,9}(?:\.\d{1,6})?|\.\d{1,6})$/;
  var DIMENSION_RE = /^(\d{1,4})(?:\.(\d{1,2}))?(%?)$/;
  var DATA_IMAGE_RE = /^data:image\/(png|jpe?g|gif|webp|avif);base64,([A-Za-z0-9+/]+={0,2})$/i;

  function newStats(): A {
    return { elements: 0, textChars: 0, styleTags: 0, styles: 0, cssRules: 0, cssRulesDropped: 0, declarationsDropped: 0, inlineStyles: 0, removedElements: 0, removedAttributes: 0, truncated: false, eventAttrs: 0 };
  }
  /** Pre-sanitize source aggregates only: lengths and counts, never markup, CSS, URLs, script text or attribute values. */
  function rawSourceStats(raw: string, doc: Document): CardStagePopupHtmlRawStats {
    var out: CardStagePopupHtmlRawStats = {
      sourceChars: count(raw.length), scriptTags: 0, scriptsExternal: 0, scriptsInline: 0, scriptInlineChars: 0,
      buttonTags: 0, inputTags: 0, selectTags: 0, textareaTags: 0, formTags: 0,
      anchorTags: 0, anchorsWithHref: 0, anchorsExternal: 0, anchorsFragment: 0, anchorsOtherHref: 0,
      svgTags: 0, imgTags: 0, imagesRemote: 0, imagesData: 0, imagesOtherSrc: 0,
      eventHandlerAttrs: 0, styleTags: 0, inlineStyleAttrs: 0, cssRules: 0, cssRuleParseFailures: 0
    };
    function countStyleRules(cssText: string): A {
      var rules = 0; var failures = 0;
      try {
        var sheet = new CSSStyleSheet();
        sheet.replaceSync(cssText);
        function walk(list: A, depth: number): void {
          if (!list || depth > 32) return;
          for (var r = 0; r < list.length; r += 1) {
            var rule = list[r];
            if (rule.type === 1) rules += 1;
            var nested = rule.cssRules;
            if (nested && nested.length) walk(nested, depth + 1);
          }
        }
        walk(sheet.cssRules, 0);
      } catch (ignored) { failures += 1; }
      return { rules: count(rules), failures: count(failures) };
    }
    var elements = doc.querySelectorAll('*');
    for (var i = 0; i < elements.length; i += 1) {
      var element: A = elements[i];
      var tag = String(element.localName || '').toLowerCase();
      if (tag === 'script') {
        out.scriptTags += 1;
        var scriptSrc = element.getAttribute('src');
        if (typeof scriptSrc === 'string' && scriptSrc.replace(/^\s+|\s+$/g, '').length > 0) out.scriptsExternal += 1;
        else { out.scriptsInline += 1; var scriptText = element.textContent; out.scriptInlineChars += typeof scriptText === 'string' ? scriptText.length : 0; }
      } else if (tag === 'button') out.buttonTags += 1;
      else if (tag === 'input') out.inputTags += 1;
      else if (tag === 'select') out.selectTags += 1;
      else if (tag === 'textarea') out.textareaTags += 1;
      else if (tag === 'form') out.formTags += 1;
      else if (tag === 'svg') out.svgTags += 1;
      else if (tag === 'a') {
        out.anchorTags += 1;
        if (element.hasAttribute('href')) {
          out.anchorsWithHref += 1;
          var href = String(element.getAttribute('href') || '').replace(/^\s+|\s+$/g, '');
          if (/^(?:https?:)?\/\//i.test(href)) out.anchorsExternal += 1;
          else if (href.indexOf('#') === 0) out.anchorsFragment += 1;
          else out.anchorsOtherHref += 1;
        }
      } else if (tag === 'img') {
        out.imgTags += 1;
        var src = element.getAttribute('src');
        src = typeof src === 'string' ? src.replace(/^\s+|\s+$/g, '') : '';
        if (/^data:/i.test(src)) out.imagesData += 1;
        else if (/^(?:https?:)?\/\//i.test(src)) out.imagesRemote += 1;
        else out.imagesOtherSrc += 1;
      }
      if (tag === 'style') {
        out.styleTags += 1;
        var styleText = element.textContent;
        var parsedStyle = countStyleRules(typeof styleText === 'string' ? styleText : '');
        out.cssRules += parsedStyle.rules;
        out.cssRuleParseFailures += parsedStyle.failures;
      }
      var attrs = element.attributes;
      for (var a = 0; a < attrs.length; a += 1) {
        var attrName = String(attrs[a].name || '').toLowerCase();
        if (attrName.indexOf('on') === 0) out.eventHandlerAttrs += 1;
        if (attrName === 'style') out.inlineStyleAttrs += 1;
      }
    }
    out.sourceChars = count(out.sourceChars); out.scriptTags = count(out.scriptTags); out.scriptsExternal = count(out.scriptsExternal); out.scriptsInline = count(out.scriptsInline); out.scriptInlineChars = count(out.scriptInlineChars);
    out.buttonTags = count(out.buttonTags); out.inputTags = count(out.inputTags); out.selectTags = count(out.selectTags); out.textareaTags = count(out.textareaTags); out.formTags = count(out.formTags);
    out.anchorTags = count(out.anchorTags); out.anchorsWithHref = count(out.anchorsWithHref); out.anchorsExternal = count(out.anchorsExternal); out.anchorsFragment = count(out.anchorsFragment); out.anchorsOtherHref = count(out.anchorsOtherHref);
    out.svgTags = count(out.svgTags); out.imgTags = count(out.imgTags); out.imagesRemote = count(out.imagesRemote); out.imagesData = count(out.imagesData); out.imagesOtherSrc = count(out.imagesOtherSrc);
    out.eventHandlerAttrs = count(out.eventHandlerAttrs); out.styleTags = count(out.styleTags); out.inlineStyleAttrs = count(out.inlineStyleAttrs); out.cssRules = count(out.cssRules); out.cssRuleParseFailures = count(out.cssRuleParseFailures);
    return out;
  }
  function stripControls(value: string): string { return value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, ''); }
  function clampText(raw: string, max: number): string { return stripControls(raw).replace(/\r\n?/g, '\n').replace(/^\s+|\s+$/g, '').slice(0, max); }
  function cleanClasses(raw: string, stats: A): string {
    var out: string[] = []; var seen: A = Object.create(null);
    var tokens = stripControls(raw).split(/\s+/);
    for (var i = 0; i < tokens.length; i += 1) {
      var token = tokens[i];
      if (!token) continue;
      if (out.length >= HTML_LIMITS.classTokens || !CLASS_RE.test(token)) { stats.removedAttributes += 1; continue; }
      if (!seen[token]) { seen[token] = true; out.push(token); }
    }
    var joined = out.join(' ');
    if (joined.length > HTML_LIMITS.classesChars) { stats.removedAttributes += 1; return ''; }
    return joined;
  }
  function parseIntegerAttr(raw: string, min: number, max: number): string | null {
    var value = raw.replace(/^\s+|\s+$/g, '');
    if (!/^[+-]?\d{1,9}$/.test(value)) return null;
    var number = Number(value);
    if (!isFinite(number) || number < min || number > max) return null;
    return String(number === 0 ? 0 : number);
  }
  function cleanNumberAttr(raw: string, allowAny: boolean, positiveOnly: boolean): string | null {
    var value = raw.replace(/^\s+|\s+$/g, '');
    if (allowAny && value.toLowerCase() === 'any') return 'any';
    if (!NUMBER_RE.test(value)) return null;
    var number = Number(value);
    if (!isFinite(number) || Math.abs(number) > 1e9) return null;
    if (positiveOnly && number <= 0) return null;
    return String(number === 0 ? 0 : number);
  }
  function cleanDimension(raw: string, allowPercent: boolean): string | null {
    var match = DIMENSION_RE.exec(stripControls(raw).replace(/^\s+|\s+$/g, ''));
    if (!match) return null;
    var amount = Number(match[1]) + (match[2] ? Number('0.' + match[2]) : 0);
    if (!isFinite(amount)) return null;
    if (match[3]) { if (!allowPercent || amount > 1000) return null; return amount + '%'; }
    if (amount > 8192) return null;
    return String(amount);
  }
  function safeEmbeddedImage(raw: string): string | null {
    if (!raw || raw.length > HTML_LIMITS.dataImageChars) return null;
    var value = raw.replace(/^\s+|\s+$/g, '');
    var match = DATA_IMAGE_RE.exec(value);
    if (!match) return null;
    var subtype = match[1].toLowerCase() === 'jpg' ? 'jpeg' : match[1].toLowerCase();
    if (match[2].length < 8 || match[2].length % 4 === 1) return null;
    return 'data:image/' + subtype + ';base64,' + match[2];
  }
  function isGlobalHtmlAttr(name: string): boolean {
    return !!HTML_GLOBAL_ATTRS[name] || /^data-[a-z0-9][a-z0-9_.:-]{0,63}$/.test(name) || /^aria-[a-z]+(?:-[a-z]+)*$/.test(name);
  }
  function cleanElementAttributes(source: Element, tag: string, out: Element, stats: A): boolean {
    var attrs = source.attributes;
    if (attrs.length > HTML_LIMITS.attributes) stats.removedAttributes += attrs.length - HTML_LIMITS.attributes;
    var tagAttrs: A = HTML_TAG_ATTRS[tag] || null;
    var keep = true;
    var limit = Math.min(attrs.length, HTML_LIMITS.attributes);
    for (var index = 0; index < limit; index += 1) {
      var attr = attrs[index];
      var name = attr.name.toLowerCase();
      var raw = attr.value;
      if (name.indexOf('on') === 0) { stats.eventAttrs += 1; stats.removedAttributes += 1; continue; }
      if (!isGlobalHtmlAttr(name) && !(tagAttrs && tagAttrs[name])) { stats.removedAttributes += 1; continue; }
      if (name.indexOf('data-') === 0) { out.setAttribute(name, clampText(raw, HTML_LIMITS.dataChars)); continue; }
      if (name.indexOf('aria-') === 0) { out.setAttribute(name, clampText(raw, HTML_LIMITS.ariaChars)); continue; }
      switch (name) {
        case 'class': { var classes = cleanClasses(raw, stats); if (classes) out.setAttribute('class', classes); break; }
        case 'id': { var id = stripControls(raw).replace(/^\s+|\s+$/g, ''); if (ID_RE.test(id)) out.setAttribute('id', id); else stats.removedAttributes += 1; break; }
        case 'title': { var title = clampText(raw, HTML_LIMITS.titleChars); if (title) out.setAttribute('title', title); break; }
        case 'lang': { var lang = stripControls(raw).replace(/^\s+|\s+$/g, ''); if (LANG_RE.test(lang) && lang.length <= 35) out.setAttribute('lang', lang); else stats.removedAttributes += 1; break; }
        case 'dir': { var dir = raw.replace(/^\s+|\s+$/g, '').toLowerCase(); if (dir === 'ltr' || dir === 'rtl' || dir === 'auto') out.setAttribute('dir', dir); else stats.removedAttributes += 1; break; }
        case 'role': { var role = stripControls(raw).replace(/^\s+|\s+$/g, '').replace(/\s+/g, ' '); if (ROLE_RE.test(role) && role.length <= 80) out.setAttribute('role', role); else stats.removedAttributes += 1; break; }
        case 'style': {
          if (raw.length > HTML_LIMITS.inlineStyleChars) { stats.removedAttributes += 1; break; }
          var inline = sanitizeCss(raw, true);
          stats.cssRulesDropped += inline.rulesDropped; stats.declarationsDropped += inline.declarationsDropped;
          if (inline.css) { out.setAttribute('style', inline.css); stats.inlineStyles += 1; }
          break;
        }
        case 'tabindex': { var tabindex = raw.replace(/^\s+|\s+$/g, ''); if (tabindex === '0' || tabindex === '-1') out.setAttribute('tabindex', tabindex); else stats.removedAttributes += 1; break; }
        case 'hidden': case 'inert': { out.setAttribute(name, ''); break; }
        case 'src': { var src = safeEmbeddedImage(raw); if (src) out.setAttribute('src', src); else stats.removedAttributes += 1; break; }
        case 'alt': { out.setAttribute('alt', clampText(raw, HTML_LIMITS.titleChars)); break; }
        case 'width': case 'height': { var dimension = cleanDimension(raw, tag !== 'img'); if (dimension !== null) out.setAttribute(name, dimension); else stats.removedAttributes += 1; break; }
        case 'align': { var align = raw.replace(/^\s+|\s+$/g, '').toLowerCase(); if (align === 'left' || align === 'center' || align === 'right' || align === 'justify') out.setAttribute('align', align); else stats.removedAttributes += 1; break; }
        case 'valign': { var valign = raw.replace(/^\s+|\s+$/g, '').toLowerCase(); if (valign === 'top' || valign === 'middle' || valign === 'bottom' || valign === 'baseline') out.setAttribute('valign', valign); else stats.removedAttributes += 1; break; }
        case 'scope': { var scope = raw.replace(/^\s+|\s+$/g, '').toLowerCase(); if (scope === 'row' || scope === 'col' || scope === 'rowgroup' || scope === 'colgroup') out.setAttribute('scope', scope); else stats.removedAttributes += 1; break; }
        case 'colspan': case 'rowspan': { var spanValue = parseIntegerAttr(raw, 1, 100); if (spanValue !== null) out.setAttribute(name, spanValue); else stats.removedAttributes += 1; break; }
        case 'span': { var spanAttr = parseIntegerAttr(raw, 1, 100); if (spanAttr !== null) out.setAttribute('span', spanAttr); else stats.removedAttributes += 1; break; }
        case 'headers': {
          var headersOut: string[] = []; var headerSeen: A = Object.create(null);
          var headerTokens = stripControls(raw).split(/\s+/);
          for (var h = 0; h < headerTokens.length && headersOut.length < 16; h += 1) { if (ID_RE.test(headerTokens[h]) && !headerSeen[headerTokens[h]]) { headerSeen[headerTokens[h]] = true; headersOut.push(headerTokens[h]); } }
          if (headersOut.length) out.setAttribute('headers', headersOut.join(' ')); else stats.removedAttributes += 1;
          break;
        }
        case 'abbr': { var abbr = clampText(raw, 64); if (abbr) out.setAttribute('abbr', abbr); else stats.removedAttributes += 1; break; }
        case 'datetime': { var datetime = stripControls(raw).replace(/^\s+|\s+$/g, ''); if (/^[0-9A-Za-z:+. -]{1,64}$/.test(datetime)) out.setAttribute('datetime', datetime); else stats.removedAttributes += 1; break; }
        case 'open': case 'disabled': case 'checked': case 'readonly': case 'required': case 'multiple': case 'selected': { if (HTML_BOOLEAN_ATTRS[name]) out.setAttribute(name, ''); break; }
        case 'reversed': { out.setAttribute('reversed', ''); break; }
        case 'for': {
          if (tag === 'label') { var target = stripControls(raw).replace(/^\s+|\s+$/g, ''); if (ID_RE.test(target)) out.setAttribute('for', target); else stats.removedAttributes += 1; }
          else if (tag === 'output') {
            var outputTargets: string[] = []; var targetSeen: A = Object.create(null); var targetTokens = stripControls(raw).split(/\s+/);
            for (var o = 0; o < targetTokens.length && outputTargets.length < 16; o += 1) { if (ID_RE.test(targetTokens[o]) && !targetSeen[targetTokens[o]]) { targetSeen[targetTokens[o]] = true; outputTargets.push(targetTokens[o]); } }
            if (outputTargets.length) out.setAttribute('for', outputTargets.join(' ')); else stats.removedAttributes += 1;
          } else stats.removedAttributes += 1;
          break;
        }
        case 'type': {
          if (tag === 'button') { var buttonType = raw.replace(/^\s+|\s+$/g, '').toLowerCase(); out.setAttribute('type', buttonType === 'submit' || buttonType === 'reset' ? buttonType : 'button'); }
          else if (tag === 'input') {
            var inputType = raw.replace(/^\s+|\s+$/g, '').toLowerCase() || 'text';
            if (HTML_INPUT_TYPES[inputType] && inputType !== 'file' && inputType !== 'image' && inputType !== 'password') out.setAttribute('type', inputType);
            else keep = false;
          } else if (tag === 'ol') { var olType = raw.replace(/^\s+|\s+$/g, ''); if (olType === '1' || olType === 'a' || olType === 'A' || olType === 'i' || olType === 'I') out.setAttribute('type', olType); else stats.removedAttributes += 1; }
          else stats.removedAttributes += 1;
          break;
        }
        case 'name': { var nameValue = stripControls(raw).replace(/^\s+|\s+$/g, ''); if (NAME_RE.test(nameValue)) out.setAttribute('name', nameValue); else stats.removedAttributes += 1; break; }
        case 'value': { if (tag === 'li') { var liValue = parseIntegerAttr(raw, -1000000, 1000000); if (liValue !== null) out.setAttribute('value', liValue); else stats.removedAttributes += 1; } else out.setAttribute('value', clampText(raw, HTML_LIMITS.valueChars)); break; }
        case 'placeholder': { var placeholder = clampText(raw, 256); if (placeholder) out.setAttribute('placeholder', placeholder); break; }
        case 'label': { var labelValue = clampText(raw, 128); if (labelValue) out.setAttribute('label', labelValue); break; }
        case 'min': case 'max': case 'step': case 'low': case 'high': case 'optimum': { var numeric = cleanNumberAttr(raw, name === 'step', name === 'step'); if (numeric !== null) out.setAttribute(name, numeric); else stats.removedAttributes += 1; break; }
        case 'minlength': case 'maxlength': { var lengthValue = parseIntegerAttr(raw, 0, 100000); if (lengthValue !== null) out.setAttribute(name, lengthValue); else stats.removedAttributes += 1; break; }
        case 'size': { var sizeValue = parseIntegerAttr(raw, tag === 'select' ? 0 : 1, 1000); if (sizeValue !== null) out.setAttribute('size', sizeValue); else stats.removedAttributes += 1; break; }
        case 'rows': case 'cols': { var countValue = parseIntegerAttr(raw, 1, 1000); if (countValue !== null) out.setAttribute(name, countValue); else stats.removedAttributes += 1; break; }
        case 'wrap': { var wrapValue = raw.replace(/^\s+|\s+$/g, '').toLowerCase(); if (wrapValue === 'soft' || wrapValue === 'hard') out.setAttribute('wrap', wrapValue); else stats.removedAttributes += 1; break; }
        default: stats.removedAttributes += 1;
      }
      if (!keep) break;
    }
    if (!keep) return false;
    if (tag === 'img') {
      if (!out.getAttribute('src')) return false;
      out.setAttribute('loading', 'lazy');
      out.setAttribute('decoding', 'async');
      out.setAttribute('draggable', 'false');
      out.setAttribute('referrerpolicy', 'no-referrer');
    }
    if (tag === 'form') out.setAttribute('role', 'group');
    return true;
  }
  function walkHtmlChildren(sourceParent: Node, targetParent: Node, depth: number, state: A): void {
    if (state.stopped) return;
    var children = sourceParent.childNodes;
    for (var c = 0; c < children.length; c += 1) {
      if (state.stopped) return;
      var node = children[c];
      if (node.nodeType === 3) {
        var value = node.nodeValue || '';
        targetParent.appendChild(state.outDoc.createTextNode(value));
        if (state.counting) state.outTextChars += value.length;
        continue;
      }
      if (node.nodeType !== 1) continue;
      var element: A = node;
      state.visited += 1;
      if (state.visited > HTML_LIMITS.elements) { state.truncated = true; state.stopped = true; return; }
      if (depth > HTML_LIMITS.depth) { state.removedElements += 1; continue; }
      var tag = (element.localName || element.tagName || '').toLowerCase();
      if (HTML_DROP_WITH_CONTENT[tag]) { state.removedElements += 1; continue; }
      var isForm = tag === 'form';
      if (!isForm && !HTML_TAGS[tag]) {
        state.removedElements += 1;
        walkHtmlChildren(element, targetParent, depth + 1, state);
        continue;
      }
      var outputTag = isForm ? 'div' : tag;
      var outElement = state.outDoc.createElement(outputTag);
      if (!cleanElementAttributes(element, tag, outElement, state.stats)) { state.removedElements += 1; continue; }
      targetParent.appendChild(outElement);
      if (state.counting) state.outElements += 1;
      if (HTML_VOID[tag]) continue;
      walkHtmlChildren(element, outElement, depth + 1, state);
    }
  }
  function sanitizeParsedBody(doc: Document, stats: A, counting: boolean): A {
    var outDoc = doc.implementation.createHTMLDocument('');
    var state: A = { outDoc: outDoc, stats: stats, visited: 0, stopped: false, truncated: false, counting: counting, outElements: 0, outTextChars: 0, removedElements: 0 };
    walkHtmlChildren(doc.body, outDoc.body, 0, state);
    stats.removedElements += state.removedElements;
    if (state.truncated) stats.truncated = true;
    return { html: outDoc.body.innerHTML, elements: state.outElements, textChars: state.outTextChars };
  }
  function sanitizePopupDocument(raw: string): A {
    if (raw.length > HTML_LIMITS.htmlChars) return { ok: false, reason: 'too-large' };
    var parser = new DOMParser();
    var doc = parser.parseFromString(raw, 'text/html');
    var rawStats = rawSourceStats(raw, doc);
    var stats = newStats();
    var styleNodes = doc.querySelectorAll('style');
    var cssParts: string[] = [];
    for (var s = 0; s < styleNodes.length; s += 1) {
      var styleNode = styleNodes[s];
      cssParts.push(styleNode.textContent || '');
      if (styleNode.parentNode) styleNode.parentNode.removeChild(styleNode);
    }
    stats.styleTags = cssParts.length;
    var firstPass = sanitizeParsedBody(doc, stats, false);
    var secondDoc = parser.parseFromString(firstPass.html, 'text/html');
    var residual = secondDoc.querySelectorAll('style');
    for (var r = 0; r < residual.length; r += 1) { var residualParent = residual[r].parentNode; if (residualParent) residualParent.removeChild(residual[r]); }
    var secondPass = sanitizeParsedBody(secondDoc, stats, true);
    stats.elements = secondPass.elements;
    stats.textChars = secondPass.textChars;
    var acceptedCss: string[] = [];
    for (var p = 0; p < cssParts.length; p += 1) {
      var part = sanitizeCss(cssParts[p], false);
      stats.cssRules += part.rules;
      stats.cssRulesDropped += part.rulesDropped;
      stats.declarationsDropped += part.declarationsDropped;
      if (part.css) { acceptedCss.push(part.css); stats.styles += 1; }
    }
    return { ok: true, html: secondPass.html, css: acceptedCss.join('\n'), stats: stats, rawStats: rawStats };
  }

  // ---------------------------------------------------------------------------------------------
  // Closed-shadow presentation: fixed baseline, sanitized author CSS, hidden guard and boundary.
  // ---------------------------------------------------------------------------------------------
  var BASELINE_CSS = ':where(.lts-card-root){all:initial;display:block;box-sizing:border-box;width:auto;max-width:100%;min-width:0;margin:0;padding:0;border:0;color:#1f2937;font-family:system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;font-size:16px;font-weight:400;font-style:normal;line-height:1.5;letter-spacing:normal;word-spacing:normal;text-align:left;text-indent:0;text-transform:none;white-space:normal;direction:ltr;unicode-bidi:isolate;color-scheme:light;background:transparent;overflow-wrap:break-word;-webkit-text-size-adjust:100%;text-size-adjust:100%;}';
  var HIDDEN_GUARD_CSS = ':where(.lts-card-root) [hidden]{display:none !important;}';
  var BOUNDARY_STYLES: A = [['display', 'block'], ['position', 'relative'], ['box-sizing', 'border-box'], ['width', 'auto'], ['height', 'auto'], ['max-width', '100%'], ['min-width', '0'], ['margin', '0'], ['padding', '0'], ['border', '0'], ['background', 'transparent'], ['contain', 'layout paint'], ['overflow', 'clip'], ['isolation', 'isolate'], ['opacity', '1'], ['visibility', 'visible'], ['transform', 'none'], ['filter', 'none'], ['clip-path', 'none'], ['z-index', 'auto'], ['direction', 'ltr'], ['unicode-bidi', 'isolate']];

  function looksLikeHtml(text: string): boolean {
    var trimmed = text.replace(/^\ufeff+/, '').replace(/^\s+/, '');
    if (!trimmed) return false;
    if (/^<!doctype\b/i.test(trimmed)) return true;
    if (trimmed.indexOf('<!--') === 0) return true;
    return /^<\/?[A-Za-z][A-Za-z0-9:-]*(?:[\s\/>]|$)/.test(trimmed);
  }
  function copyCounts(stats: A): CardStagePopupHtmlCounts {
    return {
      elements: count(stats.elements), textChars: count(stats.textChars), styleTags: count(stats.styleTags), styles: count(stats.styles),
      cssRules: count(stats.cssRules), cssRulesDropped: count(stats.cssRulesDropped), declarationsDropped: count(stats.declarationsDropped),
      inlineStyles: count(stats.inlineStyles), removedElements: count(stats.removedElements), removedAttributes: count(stats.removedAttributes), truncated: stats.truncated === true
    };
  }
  function copyRawStats(stats: A): CardStagePopupHtmlRawStats {
    var copy: A = {};
    var keys = ['sourceChars', 'scriptTags', 'scriptsExternal', 'scriptsInline', 'scriptInlineChars', 'buttonTags', 'inputTags', 'selectTags', 'textareaTags', 'formTags', 'anchorTags', 'anchorsWithHref', 'anchorsExternal', 'anchorsFragment', 'anchorsOtherHref', 'svgTags', 'imgTags', 'imagesRemote', 'imagesData', 'imagesOtherSrc', 'eventHandlerAttrs', 'styleTags', 'inlineStyleAttrs', 'cssRules', 'cssRuleParseFailures'];
    for (var k = 0; k < keys.length; k += 1) copy[keys[k]] = count(stats ? stats[keys[k]] : 0);
    return copy as CardStagePopupHtmlRawStats;
  }
  function buildShadow(contentHost: HTMLElement, sanitized: A, template: HTMLTemplateElement): void {
    var doc: A = contentHost.ownerDocument;
    var shadow = contentHost.attachShadow({ mode: 'closed' });
    var baseline = doc.createElement('style');
    baseline.textContent = BASELINE_CSS;
    shadow.appendChild(baseline);
    if (sanitized.css) {
      var author = doc.createElement('style');
      author.textContent = sanitized.css;
      shadow.appendChild(author);
    }
    var guard = doc.createElement('style');
    guard.textContent = HIDDEN_GUARD_CSS;
    shadow.appendChild(guard);
    var boundary = doc.createElement('div');
    boundary.setAttribute('data-stage-popup-boundary', 'inert');
    boundary.setAttribute('inert', '');
    boundary.style.setProperty('all', 'initial', 'important');
    for (var i = 0; i < BOUNDARY_STYLES.length; i += 1) boundary.style.setProperty(BOUNDARY_STYLES[i][0], BOUNDARY_STYLES[i][1], 'important');
    var root = doc.createElement('div');
    root.className = 'lts-card-root';
    root.appendChild(template.content);
    boundary.appendChild(root);
    shadow.appendChild(boundary);
  }
  function renderDisplay(contentHost: HTMLElement, raw: string, doc: Document): CardStagePopupHtmlRenderResult {
    html.attempts += 1;
    if (typeof raw !== 'string' || !looksLikeHtml(raw)) { html.textFallbacks += 1; html.mode = 'text'; return { rendered: false, mode: 'text' }; }
    try {
      var sanitized = sanitizePopupDocument(raw);
      if (!sanitized.ok) { html.textFallbacks += 1; html.mode = 'text'; return { rendered: false, mode: 'text' }; }
      var template = doc.createElement('template');
      template.innerHTML = sanitized.html;
      buildShadow(contentHost, sanitized, template);
      var counts = copyCounts(sanitized.stats);
      var rawStats = copyRawStats(sanitized.rawStats);
      html.htmlRendered += 1;
      html.mode = 'closed-shadow';
      html.last = counts;
      html.rawStats = rawStats;
      return { rendered: true, mode: 'closed-shadow', counts: counts, rawStats: copyRawStats(rawStats) };
    } catch (ignored) {
      html.renderErrors += 1;
      html.textFallbacks += 1;
      html.mode = 'text';
      return { rendered: false, mode: 'text' };
    }
  }
  function diagnostics(): CardStagePopupHtmlDiagnostics {
    var last: CardStagePopupHtmlCounts | null = null;
    if (html.last !== null) {
      last = {
        elements: count(html.last.elements), textChars: count(html.last.textChars), styleTags: count(html.last.styleTags), styles: count(html.last.styles),
        cssRules: count(html.last.cssRules), cssRulesDropped: count(html.last.cssRulesDropped), declarationsDropped: count(html.last.declarationsDropped),
        inlineStyles: count(html.last.inlineStyles), removedElements: count(html.last.removedElements), removedAttributes: count(html.last.removedAttributes), truncated: html.last.truncated === true
      };
    }
    return { attempts: count(html.attempts), htmlRendered: count(html.htmlRendered), textFallbacks: count(html.textFallbacks), renderErrors: count(html.renderErrors), mode: html.mode, last: last, rawStats: html.rawStats === null ? null : copyRawStats(html.rawStats) };
  }

  return { renderDisplay: renderDisplay, diagnostics: diagnostics };
}

/** Serialized at srcdoc build time; contains no card content and no closure references. */
export const CARD_STAGE_POPUP_HTML_RUNTIME_SOURCE = '(' + cardStagePopupHtmlRuntime.toString() + ')()';
