"""Data-only SillyTavern regex replacement for the backend prompt pass.

Replacement strings are treated as plain templates; nothing is evaluated as code.
This mirrors the browser engine in ``src/utils/stRegex.ts`` for the subset the
backend needs: ``/pattern/flags`` literal parsing, ``{{match}}``/``$n``/``$<name>``
capture expansion and capture trimming. Macro expansion is optional and driven
by a caller-supplied static mapping of identity fields: with ``macro_context``
the rule follows ST's ``substituteRegex`` modes (1 = raw expansion of
``find_regex``, 2 = expanded values escaped for regex metas/controls, 0/unknown
= raw pattern), ``trim_strings`` items are macro-expanded before literal
removal, and the final replacement (captures included) is macro-expanded per
match. Only fixed values are substituted: unknown/dynamic macros stay literal,
no variable operations or random/time sources are evaluated. Without
``macro_context`` macros stay literal (legacy behaviour).

Python ``re`` is not JavaScript RegExp: JS-only syntax outside simple named
groups may fail to compile and is reported as a skipped rule. Catastrophic
backtracking cannot be interrupted (no regex timeout); input/output/match size
caps bound the result size but not backtracking work.
"""
from __future__ import annotations

import re
from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from typing import Any

UPSTREAM_VALID_FLAGS = "gmixXsuUAJ"
# Flags accepted as literal tokens by ST but unsupported (or unsafe to ignore) in Python.
_UNSUPPORTED_RUNTIME_FLAGS = frozenset("xXAJ")
_UPSTREAM_LITERAL = re.compile(r"(/?)(.+)\1([a-z]*)", re.IGNORECASE)
_JS_NAMED_GROUP = re.compile(r"\(\?<([A-Za-z_][A-Za-z0-9_]*)>")
_JS_NAMED_BACKREF = re.compile(r"\\k<([A-Za-z_][A-Za-z0-9_]*)>")
_FULL_MATCH = object()


@dataclass(frozen=True)
class RegexLimits:
    max_pattern_length: int = 8192
    max_replacement_length: int = 262144
    max_trim_strings: int = 64
    max_trim_string_length: int = 1024
    max_input_length: int = 1_000_000
    max_output_length: int = 1_000_000
    max_matches_per_rule: int = 10_000
    max_rules: int = 256


class _RuleAbort(Exception):
    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason


def _field(rule: Mapping[str, Any], snake: str, camel: str, default: Any = None) -> Any:
    if snake in rule and rule[snake] is not None:
        return rule[snake]
    if camel in rule and rule[camel] is not None:
        return rule[camel]
    return default


_MACRO_TOKEN = re.compile(r"\{\{\s*([A-Za-z][A-Za-z0-9_-]*)\s*\}\}")
_MACRO_NEVER = frozenset({"match"})
_REGEX_MACRO_SPECIAL = frozenset("\n\r\t\v\f\0.^$*+?{}[]\\/|()")
_REGEX_MACRO_ESCAPES = {"\n": "\\n", "\r": "\\r", "\t": "\\t", "\v": "\\v", "\f": "\\f", "\0": "\\0"}
_MACRO_BUILTINS = {"newline": "\n", "space": " ", "noop": ""}
# Field name -> (snake/camel keys, lowercase macro aliases). Order is not significant.
_CHAR_MACRO_FIELDS: tuple[tuple[tuple[str, ...], tuple[str, ...]], ...] = (
    (("name", "charName"), ("char",)),
    (("description", "charDescription"), ("description", "chardescription")),
    (("personality", "charPersonality"), ("personality", "charpersonality")),
    (("scenario", "charScenario"), ("scenario", "charscenario")),
    (("charPrompt", "systemPrompt", "system_prompt", "system"), ("charprompt",)),
    (("charInstruction", "postHistoryInstructions", "post_history_instructions", "jailbreak"), ("charinstruction", "posthistoryinstructions")),
    (("mesExamples", "mesExample", "mes_example"), ("mesexamples",)),
    (("mesExamplesRaw", "mesExample", "mes_example", "mesExamples"), ("mesexamplesraw",)),
    (("charVersion", "version"), ("charversion",)),
    (("charCreatorNotes", "creatorNotes", "creator_notes"), ("charcreatornotes", "creatornotes")),
)


def _first_text(mapping: Any, *keys: str) -> str:
    if not isinstance(mapping, Mapping):
        return ""
    for key in keys:
        value = mapping.get(key)
        if isinstance(value, str) and value:
            return value
        if isinstance(value, (int, float)) and not isinstance(value, bool):
            return str(value)
    return ""


def _as_macro_values(macro_context: Any) -> dict[str, str] | None:
    """Normalize a static macro mapping (or zero-arg callable) to lowercase keys; None disables expansion."""
    if macro_context is None:
        return None
    source = macro_context() if callable(macro_context) else macro_context
    if not isinstance(source, Mapping):
        return {}
    values: dict[str, str] = {}
    for key, value in source.items():
        if isinstance(key, str) and isinstance(value, str):
            values[key.strip().lower()] = value
    return values


def build_static_macro_values(char: Mapping[str, Any] | None = None, persona: Mapping[str, Any] | str | None = None) -> dict[str, str]:
    """Build deterministic identity-only macro values from character/persona data.

    The result contains no chat state, time, RNG or variables, so using it cannot
    cause side effects. Keys are lowercase; unknown macros are simply absent.
    """
    char = char if isinstance(char, Mapping) else {}
    values: dict[str, str] = {}
    for keys, aliases in _CHAR_MACRO_FIELDS:
        text = _first_text(char, *keys)
        for alias in aliases:
            values[alias] = text
    depth_prompt = _first_text(char, "charDepthPrompt", "char_depth_prompt")
    if not depth_prompt:
        extensions = char.get("extensions")
        depth = extensions.get("depth_prompt") if isinstance(extensions, Mapping) else None
        if isinstance(depth, Mapping):
            depth_prompt = _first_text(depth, "prompt")
    values["chardepthprompt"] = depth_prompt
    if isinstance(persona, Mapping):
        persona_name = _first_text(persona, "name", "personaName", "userName", "user_name", "username")
        persona_description = _first_text(persona, "description", "personaDescription", "persona", "text")
    elif isinstance(persona, str):
        persona_name, persona_description = "", persona
    else:
        persona_name, persona_description = "", ""
    persona_name = persona_name.strip() or "旅人"
    char_name = values["char"]
    values["user"] = persona_name
    values["personaname"] = persona_name
    values["persona"] = persona_description
    # This backend only builds solo-character prompts, so group aliases resolve to the active character.
    values["group"] = char_name
    values["groupnotmuted"] = char_name
    values["charifnotgroup"] = char_name
    values["notchar"] = persona_name if persona_name.casefold() != char_name.casefold() else ""
    return values


def escape_regex_macro_value(value: str) -> str:
    """Mirror ST's sanitizeRegexMacro: escape regex metacharacters and control characters."""
    return "".join(_REGEX_MACRO_ESCAPES.get(ch) or ("\\" + ch if ch in _REGEX_MACRO_SPECIAL else ch) for ch in value)


def expand_static_macros(
    text: str,
    macro_values: Mapping[str, str] | None,
    *,
    escape_regex: bool = False,
    max_length: int | None = None,
    limit_reason: str = "output_limit",
) -> str:
    """Single-pass substitution of fixed macro values; unknown/macro-like tokens stay literal.

    Values are inserted verbatim (never re-scanned), so a value containing macro
    syntax cannot trigger further expansion. ``None`` disables expansion entirely.
    """
    if macro_values is None or not isinstance(text, str) or "{{" not in text:
        return text
    parts: list[str] = []
    size = 0
    last = 0
    changed = False
    for match in _MACRO_TOKEN.finditer(text):
        name = match.group(1).lower()
        if name in _MACRO_NEVER:
            continue
        value = macro_values.get(name)
        if value is None:
            value = _MACRO_BUILTINS.get(name)
        if value is None:
            continue
        piece = escape_regex_macro_value(value) if escape_regex else value
        literal = text[last:match.start()]
        size += len(literal) + len(piece)
        if max_length is not None and size > max_length:
            raise _RuleAbort(limit_reason)
        parts.append(literal)
        parts.append(piece)
        last = match.end()
        changed = True
    if not changed:
        return text
    tail = text[last:]
    size += len(tail)
    if max_length is not None and size > max_length:
        raise _RuleAbort(limit_reason)
    parts.append(tail)
    return "".join(parts)


def substitute_regex_mode(rule: Mapping[str, Any]) -> int:
    """Return ST's effective findRegex macro mode: 1 or 2, otherwise 0 (raw)."""
    raw = _field(rule, "substitute_regex", "substituteRegex", 0)
    if raw is None or isinstance(raw, bool):
        return 0
    if isinstance(raw, (int, float)):
        number = float(raw)
    elif isinstance(raw, str):
        try:
            number = float(raw.strip() or "nan")
        except ValueError:
            return 0
    else:
        return 0
    return 1 if number == 1 else 2 if number == 2 else 0


def parse_regex_literal(find_regex: str) -> tuple[str, str, bool] | str:
    """Return ``(pattern, flags, fallback)`` or a skip reason string.

    Mirrors ST's ``regexFromString``: the delimiter capture is greedy; a trailing
    lowercase token that is not a non-duplicate ST flag makes the whole raw
    input the pattern with no flags.
    """
    if not isinstance(find_regex, str):
        return "invalid_find_regex"
    if find_regex == "":
        return "empty_pattern"
    match = _UPSTREAM_LITERAL.search(find_regex)
    if match is None:
        return "invalid_pattern"
    pattern, flags = match.group(2), match.group(3)
    if flags and not (len(flags) == len(set(flags)) and all(ch in UPSTREAM_VALID_FLAGS for ch in flags)):
        return find_regex, "", True
    return pattern, flags, False


def _translate_pattern(pattern: str) -> str:
    # JS named groups use (?<name>...), Python uses (?P<name>...). Do not touch lookbehinds.
    pattern = _JS_NAMED_GROUP.sub(r"(?P<\1>", pattern)
    return _JS_NAMED_BACKREF.sub(r"(?P=\1)", pattern)


def compile_rule(find_regex: str) -> tuple[re.Pattern[str], bool] | str:
    """Compile to ``(pattern, global)`` or return a skip reason."""
    parsed = parse_regex_literal(find_regex)
    if isinstance(parsed, str):
        return parsed
    pattern, flags, _fallback = parsed
    if any(ch in _UNSUPPORTED_RUNTIME_FLAGS for ch in flags):
        return "unsupported_flag"
    py_flags = 0
    if "i" in flags:
        py_flags |= re.IGNORECASE
    if "m" in flags:
        py_flags |= re.MULTILINE
    if "s" in flags:
        py_flags |= re.DOTALL
    # ``u`` is a JS flag with no Python switch needed for str patterns; ``g`` only controls count.
    try:
        return re.compile(_translate_pattern(pattern), py_flags), "g" in flags
    except (re.error, RecursionError, OverflowError, ValueError):
        return "invalid_pattern"


def _parse_template(template: str) -> list[tuple[str, Any]]:
    tokens: list[tuple[str, Any]] = []
    literal: list[str] = []

    def flush() -> None:
        if literal:
            tokens.append(("literal", "".join(literal)))
            literal.clear()

    cursor = 0
    length = len(template)
    while cursor < length:
        if template[cursor:cursor + 9].lower() == "{{match}}":
            flush()
            tokens.append(("full", None))
            cursor += 9
            continue
        if template[cursor] == "$":
            nxt = template[cursor + 1] if cursor + 1 < length else ""
            if nxt and "0" <= nxt <= "9":
                end = cursor + 1
                while end < length and "0" <= template[end] <= "9":
                    end += 1
                number = int(template[cursor + 1:end])
                flush()
                if number == 0:
                    tokens.append(("full", None))
                else:
                    tokens.append(("group", number - 1))
                cursor = end
                continue
            if nxt == "<":
                close = template.find(">", cursor + 2)
                if close > cursor + 2:
                    flush()
                    tokens.append(("named", template[cursor + 2:close]))
                    cursor = close + 1
                    continue
        literal.append(template[cursor])
        cursor += 1
    flush()
    return tokens


def _clean(value: str, trim_strings: tuple[str, ...]) -> str:
    for literal in trim_strings:
        if literal:
            value = value.replace(literal, "")
    return value


def _render_replacement(
    tokens: list[tuple[str, Any]],
    match: re.Match[str],
    trim_strings: tuple[str, ...],
    max_length: int,
    macro_values: Mapping[str, str] | None = None,
    intermediate_limit: int | None = None,
) -> str:
    full = match.group(0)
    groups = match.re.groupindex
    parts: list[str] = []
    size = 0
    # The un-expanded template may be longer than the final output (macros can shrink), but stays bounded.
    hard_limit = max_length + 262144 if intermediate_limit is None else max(intermediate_limit, max_length)
    for kind, value in tokens:
        if kind == "literal":
            piece = value
        elif kind == "full":
            piece = _clean(full, trim_strings)
        elif kind == "group":
            try:
                captured = match.group(value + 1)
            except (IndexError, re.error):
                captured = None
            piece = _clean(captured, trim_strings) if isinstance(captured, str) else ""
        else:
            piece = ""
            if value in groups:
                captured = match.group(value)
                if isinstance(captured, str):
                    piece = _clean(captured, trim_strings)
        size += len(piece)
        if size > hard_limit:
            raise _RuleAbort("output_limit")
        if piece:
            parts.append(piece)
    rendered = "".join(parts)
    # ST runs substituteParams on the final per-match template, so macros in literal text and in captured values expand here.
    return expand_static_macros(rendered, macro_values, max_length=max_length, limit_reason="output_limit")


def apply_rule(
    text: str,
    rule: Mapping[str, Any],
    limits: RegexLimits | None = None,
    *,
    macro_context: Any = None,
) -> tuple[str, int, str | None]:
    """Apply one rule. Returns ``(new_text, replacements, error_reason)``; on error text is unchanged.

    ``macro_context`` is an optional static mapping (or zero-arg callable returning one)
    of macro name -> literal value. When omitted, macros are left untouched.
    """
    limits = limits or RegexLimits()
    if _field(rule, "disabled", "disabled", False):
        return text, 0, "disabled"
    find_regex = _field(rule, "find_regex", "findRegex", "")
    replace_string = _field(rule, "replace_string", "replaceString", "")
    if not isinstance(find_regex, str) or not find_regex:
        return text, 0, "empty_pattern"
    if not isinstance(replace_string, str):
        return text, 0, "invalid_replacement"
    if len(replace_string) > limits.max_replacement_length:
        return text, 0, "replacement_too_long"
    if len(find_regex) > limits.max_pattern_length:
        return text, 0, "pattern_too_long"
    if not isinstance(text, str):
        return "", 0, None
    if text == "":
        return text, 0, None
    if len(text) > limits.max_input_length:
        return text, 0, "input_limit"
    macro_values = _as_macro_values(macro_context)
    find_source = find_regex
    mode = substitute_regex_mode(rule)
    if mode and macro_values is not None:
        try:
            find_source = expand_static_macros(
                find_regex,
                macro_values,
                escape_regex=(mode == 2),
                max_length=limits.max_pattern_length,
                limit_reason="pattern_too_long",
            )
        except _RuleAbort as abort:
            return text, 0, abort.reason
        if find_source == "":
            return text, 0, "empty_pattern"
        if len(find_source) > limits.max_pattern_length:
            return text, 0, "pattern_too_long"
    compiled = compile_rule(find_source)
    if isinstance(compiled, str):
        return text, 0, compiled
    pattern, global_replace = compiled
    trim_raw = _field(rule, "trim_strings", "trimStrings", []) or []
    if not isinstance(trim_raw, (list, tuple)):
        return text, 0, "invalid_trim_strings"
    if len(trim_raw) > limits.max_trim_strings:
        return text, 0, "trim_limit"
    trim_strings: list[str] = []
    for item in trim_raw:
        if not isinstance(item, str):
            return text, 0, "invalid_trim_strings"
        if len(item) > limits.max_trim_string_length:
            return text, 0, "trim_limit"
        if item:
            try:
                expanded_trim = expand_static_macros(
                    item, macro_values, max_length=limits.max_trim_string_length, limit_reason="trim_limit"
                )
            except _RuleAbort as abort:
                return text, 0, abort.reason
            if expanded_trim:
                trim_strings.append(expanded_trim)
    tokens = _parse_template(replace_string)
    matches = 0
    output_length = len(text)

    def repl(match: re.Match[str]) -> str:
        nonlocal matches, output_length
        matches += 1
        if matches > limits.max_matches_per_rule:
            raise _RuleAbort("match_limit")
        budget = max(0, limits.max_output_length - (output_length - len(match.group(0))))
        replacement = _render_replacement(
            tokens, match, tuple(trim_strings), budget, macro_values,
            intermediate_limit=budget + limits.max_replacement_length,
        )
        output_length += len(replacement) - len(match.group(0))
        if output_length > limits.max_output_length:
            raise _RuleAbort("output_limit")
        return replacement

    try:
        result = pattern.sub(repl, text, count=0 if global_replace else 1)
    except _RuleAbort as abort:
        return text, 0, abort.reason
    except (re.error, RecursionError, MemoryError, OverflowError):
        return text, 0, "invalid_pattern"
    return result, matches, None


def prompt_rule_can_run(rule: Mapping[str, Any]) -> bool:
    """Prompt-pass eligibility used by the backend.

    ST's exact isPrompt=true formula selects promptOnly rules only. The backend
    never persists ingestion rewrites, so ordinary rules (neither flag) are
    additionally applied to the prompt copy to emulate their stored result.
    Pure display-only rules (markdownOnly without promptOnly) never run here;
    rules marked both run in the prompt pass per the promptOnly term.
    """
    if _field(rule, "disabled", "disabled", False):
        return False
    markdown_only = bool(_field(rule, "markdown_only", "markdownOnly", False))
    prompt_only = bool(_field(rule, "prompt_only", "promptOnly", False))
    return prompt_only or not markdown_only


def _placement_matches(rule: Mapping[str, Any], placement: int) -> bool:
    raw = _field(rule, "placement", "placement", []) or []
    try:
        return placement in [int(item) for item in raw]
    except (TypeError, ValueError):
        return False


def _depth_allows(rule: Mapping[str, Any], depth: int | None) -> str | None:
    if depth is None:
        return None
    minimum = _field(rule, "min_depth", "minDepth", None)
    maximum = _field(rule, "max_depth", "maxDepth", None)
    if isinstance(minimum, (int, float)) and not isinstance(minimum, bool) and minimum >= -1 and depth < minimum:
        return "depth_too_shallow"
    if isinstance(maximum, (int, float)) and not isinstance(maximum, bool) and maximum >= 0 and depth > maximum:
        return "depth_too_deep"
    return None


def transform_text(
    text: str,
    rules: Iterable[Mapping[str, Any]],
    *,
    placement: int,
    depth: int | None = None,
    limits: RegexLimits | None = None,
    macro_context: Any = None,
) -> dict[str, Any]:
    """Run the prompt-pass rule chain over one message text.

    Returns ``{"text", "applied": [...], "skipped": [{"id","name","reason"}], "errors": [...]}``.
    Skipped/error entries carry identifiers and reasons only, never rule content.
    ``macro_context`` is an optional static macro mapping (or zero-arg callable) shared by all rules.
    """
    limits = limits or RegexLimits()
    macro_values = _as_macro_values(macro_context)
    current = text
    applied: list[dict[str, Any]] = []
    skipped: list[dict[str, Any]] = []
    errors: list[dict[str, Any]] = []
    if not isinstance(current, str):
        current = ""
    count = 0
    for index, rule in enumerate(rules):
        if not isinstance(rule, Mapping):
            continue
        rule_id = str(_field(rule, "id", "id", "") or "")
        rule_name = str(_field(rule, "name", "name", _field(rule, "script_name", "scriptName", "")) or "")
        ident = {"id": rule_id, "name": rule_name}
        if _field(rule, "disabled", "disabled", False):
            skipped.append({**ident, "reason": "disabled"})
            continue
        markdown_only = bool(_field(rule, "markdown_only", "markdownOnly", False))
        prompt_only = bool(_field(rule, "prompt_only", "promptOnly", False))
        if not prompt_only and markdown_only:
            skipped.append({**ident, "reason": "display_only"})
            continue
        if not _placement_matches(rule, placement):
            skipped.append({**ident, "reason": "placement_mismatch"})
            continue
        # ST gate depth only for promptOnly runs; ordinary rules were ingestion-time (unfiltered).
        if prompt_only:
            denied = _depth_allows(rule, depth)
            if denied:
                skipped.append({**ident, "reason": denied})
                continue
        count += 1
        if count > limits.max_rules:
            skipped.append({**ident, "reason": "rule_limit"})
            errors.append({**ident, "reason": "rule_limit"})
            continue
        if current == "":
            continue
        updated, replacements, error = apply_rule(current, rule, limits, macro_context=macro_values)
        if error:
            skipped.append({**ident, "reason": error})
            errors.append({**ident, "reason": error})
            continue
        current = updated
        if replacements > 0:
            applied.append({**ident, "position": index, "placement": placement, "replacements": replacements})
    return {"text": current, "applied": applied, "skipped": skipped, "errors": errors}


def apply_prompt_rules(
    history: Iterable[Mapping[str, Any]],
    rules: Iterable[Mapping[str, Any]],
    *,
    limits: RegexLimits | None = None,
    macro_context: Any = None,
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """Apply prompt regexes to a chronological copy of the history.

    ``history`` items are ``{"role", "content"}`` oldest to newest. Depth is
    zero-based from the newest included message. User messages use placement 1
    and assistant messages placement 2. Returns new message dicts and a report
    with counts only (no replacement text). ``macro_context`` is an optional
    static macro mapping (or zero-arg callable) used for substituteRegex and
    per-match replacement/capture/trim expansion.
    """
    rule_list = [rule for rule in rules if isinstance(rule, Mapping)]
    macro_values = _as_macro_values(macro_context)
    source = [dict(message) for message in history]
    output: list[dict[str, Any]] = []
    applied: dict[tuple[str, str], dict[str, Any]] = {}
    applied_order: list[tuple[str, str]] = []
    skipped: dict[str, int] = {}
    errors: list[dict[str, Any]] = []
    error_keys: set[tuple[str, str, str]] = set()
    messages_changed = 0
    total_replacements = 0
    highest_depth = len(source) - 1
    for index, message in enumerate(source):
        role = message.get("role")
        placement = 2 if role == "assistant" else 1
        content = message.get("content")
        if not isinstance(content, str) or content == "":
            output.append(message)
            continue
        depth = highest_depth - index
        result = transform_text(content, rule_list, placement=placement, depth=depth, limits=limits, macro_context=macro_values)
        for entry in result["skipped"]:
            reason = str(entry["reason"])
            skipped[reason] = skipped.get(reason, 0) + 1
        for entry in result["errors"]:
            key = (str(entry.get("id") or ""), str(entry.get("name") or ""), str(entry["reason"]))
            if key not in error_keys:
                error_keys.add(key)
                errors.append({"id": key[0], "name": key[1], "reason": key[2]})
        for entry in result["applied"]:
            key = (str(entry.get("id") or ""), str(entry.get("name") or ""))
            if key not in applied:
                applied[key] = {"id": key[0], "name": key[1], "replacements": 0, "messages": 0}
                applied_order.append(key)
            applied[key]["replacements"] += int(entry["replacements"])
            applied[key]["messages"] += 1
            total_replacements += int(entry["replacements"])
        if result["text"] != content:
            messages_changed += 1
            message = {**message, "content": result["text"]}
        output.append(message)
    return output, {
        "rulesTotal": len(rule_list),
        "rulesConsidered": len(rule_list),
        "applied": [applied[key] for key in applied_order],
        "appliedRules": len(applied_order),
        "replacements": total_replacements,
        "messagesChanged": messages_changed,
        "skipped": skipped,
        "errors": errors,
    }
