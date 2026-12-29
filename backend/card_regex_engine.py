"""Data-only SillyTavern regex replacement for the backend prompt pass.

Replacement strings are treated as plain templates; nothing is evaluated as code.
This mirrors the browser engine in ``src/utils/stRegex.ts`` for the subset the
backend needs: ``/pattern/flags`` literal parsing, ``{{match}}``/``$n``/``$<name>``
capture expansion and capture trimming. Macros are NOT expanded here (neither in
``find_regex``, replacement text, nor ``trim_strings``); rules relying on them
run with their literal text or are skipped when the pattern fails to compile.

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
) -> str:
    full = match.group(0)
    groups = match.re.groupindex
    parts: list[str] = []
    size = 0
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
        if size > max_length:
            raise _RuleAbort("output_limit")
        if piece:
            parts.append(piece)
    return "".join(parts)


def apply_rule(text: str, rule: Mapping[str, Any], limits: RegexLimits | None = None) -> tuple[str, int, str | None]:
    """Apply one rule. Returns ``(new_text, replacements, error_reason)``; on error text is unchanged."""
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
    compiled = compile_rule(find_regex)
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
            trim_strings.append(item)
    tokens = _parse_template(replace_string)
    matches = 0
    output_length = len(text)

    def repl(match: re.Match[str]) -> str:
        nonlocal matches, output_length
        matches += 1
        if matches > limits.max_matches_per_rule:
            raise _RuleAbort("match_limit")
        budget = limits.max_output_length - (output_length - len(match.group(0)))
        replacement = _render_replacement(tokens, match, tuple(trim_strings), max(0, budget))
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
) -> dict[str, Any]:
    """Run the prompt-pass rule chain over one message text.

    Returns ``{"text", "applied": [...], "skipped": [{"id","name","reason"}], "errors": [...]}``.
    Skipped/error entries carry identifiers and reasons only, never rule content.
    """
    limits = limits or RegexLimits()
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
        updated, replacements, error = apply_rule(current, rule, limits)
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
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """Apply prompt regexes to a chronological copy of the history.

    ``history`` items are ``{"role", "content"}`` oldest to newest. Depth is
    zero-based from the newest included message. User messages use placement 1
    and assistant messages placement 2. Returns new message dicts and a report
    with counts only (no replacement text).
    """
    rule_list = [rule for rule in rules if isinstance(rule, Mapping)]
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
        result = transform_text(content, rule_list, placement=placement, depth=depth, limits=limits)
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
