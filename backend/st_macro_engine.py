"""Bounded, pure-Python SillyTavern-style macro rendering. No eval and no I/O.

``render_macros(text, *, char, persona=None, context=None, variables=None,
rng=None, clock=None, limits=None, strip_output=True) -> (rendered, operations)``

* ``char`` accepts repo keys (``mesExample``, ``systemPrompt``,
  ``postHistoryInstructions``) and native ST snake_case card keys.
* ``persona`` is ``{"name": str, "description": str}``. When omitted, a
  mapping/string ``context["persona"]`` is used, then context ``personaName`` /
  ``userName`` / ``user_name`` / ``name1`` / ``user`` for the name.
* Recognized ``context`` keys: ``lastMessage``, ``lastUserMessage``,
  ``original`` (one-shot), ``group``, ``groupNotMuted``, ``notChar``,
  ``charIfNotGroup``, ``model``, ``chatId``, ``pickSeed``.
* ``variables`` is ``{"chat": {...}, "globals": {...}}``; ``local`` and
  ``global`` are accepted aliases. Inputs are never mutated.
* ``operations["ops"]`` is the ordered, authoritative write log:
  ``{"op": "set", "scope": "chat"|"globals", "name": str, "value": any}`` or
  ``{"op": "delete", "scope": ..., "name": str}``. Replay it in order to persist.
  ``operations["sets"]`` / ``["deletes"]`` are a net changed-key summary for
  patch-style consumers (apply sets before deletes), not full history.
* Known macros are case-insensitive. Unknown names, malformed calls, and
  ``{{datetime}}`` / ``{{groupOnly}}`` (not official macro names) stay literal.
* ``if`` and shorthand fallbacks are lazy. Falsy strings: empty,
  ``false``, ``0``, ``off``, ``no`` (case-insensitive); ``!`` inverts.
  Shorthands support get, ``=``, ``++``, ``--``, ``+=``, ``-=``, ``||``, ``??``,
  ``||=``, ``??=``, ``==``, ``!=``, ``>``, ``>=``, ``<``, ``<=``.
  Legacy ``<USER>``, ``<BOT>``, ``<CHAR>``, ``<GROUP>``, ``<CHARIFNOTGROUP>``
  markers are recognized in templates.
* Substituted values are re-rendered as templates up to ``max_depth``;
  at the cap the remaining value is emitted literally. Unknown macro output is
  never re-scanned. Escaped braces ``\\{\\{`` / ``\\}\\}`` stay literal.
* ``rng()`` returns a float in [0, 1); the default is ``secrets.randbelow``.
  ``clock()`` returns a datetime (naive values are treated as UTC for offsets).
  ``pick`` is position/chat/seed deterministic and does not consume ``rng``.
* Trim markers are output-boundary controls: ``{{trim}}`` removes adjacent
  CR/LF runs (ST legacy), ``{{trimStart}}`` strips whitespace after the marker,
  ``{{trimEnd}}`` strips whitespace before it. Default final ``strip()`` is
  legacy lin-tavern parity; pass ``strip_output=False`` to keep outer text.
* Resource caps raise ``MacroLimitError``. Runaway recursion is cut at
  ``max_depth`` and leaves the unresolved value visible.
"""

from __future__ import annotations

import copy
import hashlib
import json
import math
import re
import secrets
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Any


@dataclass(frozen=True)
class MacroLimits:
    max_input_chars: int = 200_000
    max_output_chars: int = 1_000_000
    max_work_chars: int = 4_000_000
    max_macro_calls: int = 50_000
    max_depth: int = 8
    max_nesting: int = 32
    max_dice: int = 100
    max_sides: int = 1_000_000
    max_collection_items: int = 1_000

    def __post_init__(self) -> None:
        for name in (
            "max_input_chars", "max_output_chars", "max_work_chars", "max_macro_calls",
            "max_nesting", "max_dice", "max_sides", "max_collection_items",
        ):
            value = getattr(self, name)
            if isinstance(value, bool) or not isinstance(value, int) or value < 1:
                raise ValueError(f"{name} must be a positive integer")
        if isinstance(self.max_depth, bool) or not isinstance(self.max_depth, int) or self.max_depth < 0:
            raise ValueError("max_depth must be a non-negative integer")


class MacroLimitError(ValueError):
    """Raised when input, expansion work, output size, or nesting exceeds limits."""


@dataclass(slots=True)
class _Text:
    text: str


@dataclass(slots=True)
class _Macro:
    inner: str
    raw: str
    pos: int


@dataclass(slots=True)
class _If:
    condition: str
    then_nodes: list
    else_nodes: list | None
    pos: int


@dataclass(slots=True)
class _Scoped:
    name: str
    call: _Call
    preserve_ws: bool
    content_nodes: list
    pos: int


@dataclass(slots=True)
class _Call:
    name: str
    args: list[str]
    shorthand: tuple[str, str, str, str] | None = None


_NAME_RE = re.compile(r"[A-Za-z][A-Za-z0-9_-]*", re.ASCII)
_SHORTHAND_RE = re.compile(r"([.$])([A-Za-z](?:[A-Za-z0-9_-]*[A-Za-z0-9])?)", re.ASCII)
_VAR_NAME_RE = re.compile(r"[A-Za-z](?:[A-Za-z0-9_-]*[A-Za-z0-9])?", re.ASCII)
_SH_OPERATORS = ("||=", "??=", "|=", "++", "--", "+=", "-=", "==", "!=", ">=", "<=", "||", "??", "=", ">", "<", "|")
_OPEN_IF_RE = re.compile(r"\s*(?:#\s*)?if(?=\s|$)", re.I | re.ASCII)
_CLOSE_IF_RE = re.compile(r"\s*/\s*if\s*", re.I | re.ASCII)
_CLOSE_ANY_RE = re.compile(r"\s*/\s*([A-Za-z][A-Za-z0-9_-]*)\s*", re.ASCII)
_ELSE_RE = re.compile(r"\s*else\s*", re.I | re.ASCII)
_SCOPED_NAMES = frozenset({"setvar", "addvar", "setglobalvar", "addglobalvar", "reverse", "trim"})
_DIGITS_RE = re.compile(r"\d+", re.ASCII)
_ROLL_RE = re.compile(r"([1-9]\d*)?d([1-9]\d*)([+-]\d+)?", re.I | re.ASCII)
_NUMBER_RE = re.compile(r"[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?", re.ASCII)
_INTEGER_RE = re.compile(r"[+-]?\d+", re.ASCII)
_UTC_OFFSET_RE = re.compile(r"UTC([+-]\d+)", re.I | re.ASCII)
_LEGACY_UTC_RE = re.compile(r"time_UTC([+-]\d+)", re.I | re.ASCII)
_FALSE_STRINGS = frozenset({"off", "false", "0", "no"})
_LEGACY_MARKERS_RE = re.compile(r"<USER>|<BOT>|<CHAR>|<GROUP>|<CHARIFNOTGROUP>", re.I | re.ASCII)
_LEGACY_MARKERS = {
    "<user>": "{{user}}", "<bot>": "{{char}}", "<char>": "{{char}}",
    "<group>": "{{group}}", "<charifnotgroup>": "{{charIfNotGroup}}",
}
_UNKNOWN = object()
_MISSING = object()

_SCALAR_MACROS = frozenset({
    "char", "user", "persona", "personaname", "description", "personality", "scenario",
    "charprompt", "posthistoryinstructions", "charinstruction", "chardepthprompt",
    "mesexamples", "mesexamplesraw", "charversion", "charcreatornotes", "creatornotes",
    "lastmessage", "lastusermessage", "original", "group", "groupnotmuted", "notchar",
    "model", "charifnotgroup", "chardescription", "charpersonality", "charscenario",
})

_MONTHS = (
    "January", "February", "March", "April", "May", "June",
    "July", "August", "September", "October", "November", "December",
)
_WEEKDAYS = ("Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday")
_WEEKDAYS_SHORT = ("Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun")
_WEEKDAYS_MIN = ("Mo", "Tu", "We", "Th", "Fr", "Sa", "Su")
_MOMENT_LOCAL = {
    "LT": "h:mm A", "LTS": "h:mm:ss A", "L": "MM/DD/YYYY", "LL": "MMMM D, YYYY",
    "LLL": "MMMM D, YYYY h:mm A", "LLLL": "dddd, MMMM D, YYYY h:mm A",
    "l": "M/D/YYYY", "ll": "MMM D, YYYY", "lll": "MMM D, YYYY h:mm A",
    "llll": "ddd, MMM D, YYYY h:mm A",
}
_MOMENT_TOKENS = tuple(sorted((
    "LLLL", "LLL", "LTS", "llll", "lll", "LT", "LL", "ll", "L", "l",
    "YYYY", "YY", "MMMM", "MMM", "MM", "M", "DDDD", "DDD", "DD", "Do", "D",
    "dddd", "ddd", "dd", "d", "HH", "H", "hh", "h", "kk", "k", "mm", "m",
    "ss", "s", "SSS", "A", "a", "ZZ", "Z", "X", "x", "Qo", "Q", "E", "e",
), key=len, reverse=True))


def _stringify(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, str):
        return value
    if isinstance(value, int):
        return str(value)
    if isinstance(value, float):
        if math.isnan(value) or math.isinf(value):
            return ""
        if value.is_integer():
            return str(int(value))
        return str(value)
    if isinstance(value, (list, dict)):
        return json.dumps(value, ensure_ascii=False, separators=(",", ":"), default=str)
    return str(value)


def _to_number(value: Any) -> int | float | None:
    if isinstance(value, bool):
        return int(value)
    if isinstance(value, int):
        return value
    if isinstance(value, float):
        return value if math.isfinite(value) else None
    if isinstance(value, str):
        text = value.strip()
        if not _NUMBER_RE.fullmatch(text):
            return None
        if _INTEGER_RE.fullmatch(text):
            try:
                return int(text)
            except ValueError:
                return None
        try:
            number = float(text)
        except ValueError:
            return None
        return number if math.isfinite(number) else None
    return None


def _first_text(mapping: Mapping, *keys: str) -> str:
    for key in keys:
        if key in mapping and mapping[key] is not None:
            return _stringify(mapping[key])
    return ""


def _ordinal(number: int) -> str:
    if 10 <= abs(number) % 100 <= 20:
        suffix = "th"
    else:
        suffix = {1: "st", 2: "nd", 3: "rd"}.get(abs(number) % 10, "th")
    return f"{number}{suffix}"


def _moments(dt: datetime, fmt: str, depth: int = 0) -> str:
    if depth > 4:
        return fmt
    out: list[str] = []
    i = 0
    hour = dt.hour
    while i < len(fmt):
        char = fmt[i]
        if char == "[":
            end = fmt.find("]", i + 1)
            if end != -1:
                out.append(fmt[i + 1:end])
                i = end + 1
                continue
        if char == "\\" and i + 1 < len(fmt):
            out.append(fmt[i + 1])
            i += 2
            continue
        token = next((t for t in _MOMENT_TOKENS if fmt.startswith(t, i)), None)
        if token is None:
            out.append(char)
            i += 1
            continue
        i += len(token)
        if token in _MOMENT_LOCAL:
            out.append(_moments(dt, _MOMENT_LOCAL[token], depth + 1))
        elif token == "YYYY":
            out.append(f"{dt.year:04d}")
        elif token == "YY":
            out.append(f"{dt.year % 100:02d}")
        elif token == "MMMM":
            out.append(_MONTHS[dt.month - 1])
        elif token == "MMM":
            out.append(_MONTHS[dt.month - 1][:3])
        elif token == "MM":
            out.append(f"{dt.month:02d}")
        elif token == "M":
            out.append(str(dt.month))
        elif token == "DDDD":
            out.append(f"{dt.timetuple().tm_yday:03d}")
        elif token == "DDD":
            out.append(str(dt.timetuple().tm_yday))
        elif token == "DD":
            out.append(f"{dt.day:02d}")
        elif token == "Do":
            out.append(_ordinal(dt.day))
        elif token == "D":
            out.append(str(dt.day))
        elif token == "dddd":
            out.append(_WEEKDAYS[dt.weekday()])
        elif token == "ddd":
            out.append(_WEEKDAYS_SHORT[dt.weekday()])
        elif token == "dd":
            out.append(_WEEKDAYS_MIN[dt.weekday()])
        elif token == "d":
            out.append(str((dt.weekday() + 1) % 7))
        elif token == "HH":
            out.append(f"{hour:02d}")
        elif token == "H":
            out.append(str(hour))
        elif token == "hh":
            out.append(f"{(hour % 12) or 12:02d}")
        elif token == "h":
            out.append(str((hour % 12) or 12))
        elif token == "kk":
            out.append(f"{hour or 24:02d}")
        elif token == "k":
            out.append(str(hour or 24))
        elif token == "mm":
            out.append(f"{dt.minute:02d}")
        elif token == "m":
            out.append(str(dt.minute))
        elif token == "ss":
            out.append(f"{dt.second:02d}")
        elif token == "s":
            out.append(str(dt.second))
        elif token == "SSS":
            out.append(f"{dt.microsecond // 1000:03d}")
        elif token == "A":
            out.append("AM" if hour < 12 else "PM")
        elif token == "a":
            out.append("am" if hour < 12 else "pm")
        elif token in ("Z", "ZZ"):
            offset = dt.utcoffset()
            minutes = int(offset.total_seconds() // 60) if offset is not None else 0
            sign = "+" if minutes >= 0 else "-"
            minutes = abs(minutes)
            zone = f"{sign}{minutes // 60:02d}"
            out.append(zone + (f":{minutes % 60:02d}" if token == "Z" else f"{minutes % 60:02d}"))
        elif token == "X":
            aware = dt if dt.tzinfo is not None else dt.replace(tzinfo=timezone.utc)
            out.append(str(int(aware.timestamp())))
        elif token == "x":
            aware = dt if dt.tzinfo is not None else dt.replace(tzinfo=timezone.utc)
            out.append(str(int(aware.timestamp() * 1000)))
        elif token == "Qo":
            out.append(_ordinal((dt.month - 1) // 3 + 1))
        elif token == "Q":
            out.append(str((dt.month - 1) // 3 + 1))
        elif token == "E":
            out.append(str(dt.isoweekday()))
        elif token == "e":
            out.append(str(dt.weekday()))
    return "".join(out)


class _Engine:
    def __init__(
        self,
        text: Any,
        *,
        char: Mapping,
        persona: Any,
        context: Any,
        variables: Any,
        rng: Callable[[], float] | None,
        clock: Callable[[], Any] | None,
        limits: MacroLimits | None,
        strip_output: bool,
    ) -> None:
        if not isinstance(char, Mapping):
            raise TypeError("char must be a mapping")
        if context is not None and not isinstance(context, Mapping):
            raise TypeError("context must be a mapping or None")
        if rng is not None and not callable(rng):
            raise TypeError("rng must be callable or None")
        if clock is not None and not callable(clock):
            raise TypeError("clock must be callable or None")
        if limits is None:
            limits = MacroLimits()
        elif not isinstance(limits, MacroLimits):
            raise TypeError("limits must be a MacroLimits instance or None")
        self.limits = limits
        self.rng = rng
        self.clock = clock
        self.strip_output = bool(strip_output)
        self.ctx: Mapping = context or {}
        self.char: Mapping = char
        source = "" if text is None else text if isinstance(text, str) else str(text)
        if len(source) > limits.max_input_chars:
            raise MacroLimitError("input exceeds max_input_chars")
        self.source = source
        self._work_chars = 0
        self._calls = 0
        self._original_used = False
        self._now: datetime | None = None
        self._nonce = "\ue000" + secrets.token_hex(12) + "\ue001"
        self._tok_open = self._nonce + "OPEN;"
        self._tok_close = self._nonce + "CLOSE;"
        self._tok_trim = self._nonce + "TRIM;"
        self._tok_trim_start = self._nonce + "TRIMS;"
        self._tok_trim_end = self._nonce + "TRIME;"

        raw_chat: Any = {}
        raw_globals: Any = {}
        if variables is not None:
            if not isinstance(variables, Mapping):
                raise TypeError("variables must be a mapping or None")
            if any(k in variables for k in ("chat", "local", "globals", "global")):
                raw_chat = variables.get("chat", variables.get("local")) or {}
                raw_globals = variables.get("globals", variables.get("global")) or {}
            else:
                raw_chat = variables
            if not isinstance(raw_chat, Mapping) or not isinstance(raw_globals, Mapping):
                raise TypeError("variable scopes must be mappings")
        self.scopes: dict[str, dict[str, Any]] = {
            "chat": copy.deepcopy(dict(raw_chat)),
            "globals": copy.deepcopy(dict(raw_globals)),
        }
        self._dirty: dict[str, set[str]] = {"chat": set(), "globals": set()}
        self._deleted: dict[str, set[str]] = {"chat": set(), "globals": set()}
        self._ops: list[dict] = []
        self._persona_name, self._persona_description = self._read_persona(persona)

    def _read_persona(self, persona: Any) -> tuple[str, str]:
        source = persona if persona is not None else self.ctx.get("persona", _MISSING)
        if isinstance(source, Mapping):
            name = _first_text(source, "name", "personaName", "userName", "user_name", "username")
            description = _first_text(source, "description", "personaDescription", "persona", "text")
            return name, description
        if source is not _MISSING and source is not None and not isinstance(source, str):
            raise TypeError("persona must be a mapping, string, or None")
        description = source if isinstance(source, str) else _first_text(self.ctx, "personaDescription")
        name = _first_text(self.ctx, "personaName", "userName", "user_name", "name1", "user")
        return name, description

    def _now_dt(self) -> datetime:
        if self._now is None:
            if self.clock is None:
                self._now = datetime.now().astimezone()
            else:
                value = self.clock()
                if isinstance(value, datetime):
                    self._now = value
                elif isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value):
                    self._now = datetime.fromtimestamp(value, tz=timezone.utc)
                else:
                    raise TypeError("clock must return a datetime or numeric timestamp")
        return self._now

    def _run(self) -> tuple[str, dict]:
        rendered = self._render_template(self.source, 0, 0)
        output = self._sanitize_output(rendered)
        if len(output) > self.limits.max_output_chars:
            raise MacroLimitError("output exceeds max_output_chars")
        if self.strip_output:
            output = output.strip()
        operations = {
            "ops": list(self._ops),
            "sets": {"chat": {}, "globals": {}},
            "deletes": {"chat": [], "globals": []},
        }
        for scope_name in ("chat", "globals"):
            scope = self.scopes[scope_name]
            for name in sorted(self._dirty[scope_name]):
                if name not in self._deleted[scope_name] and name in scope:
                    operations["sets"][scope_name][name] = self._sanitize_value(scope[name])
            operations["deletes"][scope_name] = sorted(self._deleted[scope_name])
        return output, operations

    def _sanitize_text(self, text: str) -> str:
        text = text.replace(self._tok_open, "{{").replace(self._tok_close, "}}")
        return text.replace(self._tok_trim, "{{trim}}").replace(
            self._tok_trim_start, "{{trimStart}}").replace(self._tok_trim_end, "{{trimEnd}}")

    def _sanitize_value(self, value: Any) -> Any:
        if isinstance(value, str):
            return self._sanitize_output(value)
        if isinstance(value, list):
            return [self._sanitize_value(item) for item in value]
        if isinstance(value, dict):
            return {self._sanitize_text(key) if isinstance(key, str) else key: self._sanitize_value(item)
                    for key, item in value.items()}
        return copy.deepcopy(value)

    def _sanitize_output(self, text: str) -> str:
        text = re.sub(r"(?:\r?\n)*" + re.escape(self._tok_trim) + r"(?:\r?\n)*", "", text)
        text = re.sub(r"\s*" + re.escape(self._tok_trim_end), "", text)
        text = re.sub(re.escape(self._tok_trim_start) + r"\s*", "", text)
        return text.replace(self._tok_open, "{{").replace(self._tok_close, "}}")

    def _charge(self) -> None:
        self._calls += 1
        if self._calls > self.limits.max_macro_calls:
            raise MacroLimitError("macro call budget exceeded")

    def _append(self, parts: list[str], text: str) -> None:
        if not text:
            return
        size = len(text)
        if size > self.limits.max_output_chars or self._work_chars + size > self.limits.max_work_chars:
            raise MacroLimitError("output or expansion work budget exceeded")
        self._work_chars += size
        parts.append(text)

    def _render_value(self, template: str, depth: int, level: int) -> str:
        if depth > self.limits.max_depth:
            return template
        return self._render_template(template, depth, level)

    def _render_template(self, text: str, depth: int, level: int) -> str:
        if level > self.limits.max_nesting:
            raise MacroLimitError("macro nesting exceeds max_nesting")
        if "<" in text and ">" in text:
            text = _LEGACY_MARKERS_RE.sub(lambda m: _LEGACY_MARKERS[m.group(0).lower()], text)
        nodes = self._parse(text, level)
        return self._eval_nodes(nodes, depth, level)

    def _read_macro(self, text: str, start: int, level: int) -> tuple[str, int] | None:
        i = start + 2
        nesting = 1
        length = len(text)
        while i < length:
            if text.startswith("\\{\\{", i) or text.startswith("\\}\\}", i):
                i += 4
                continue
            if text.startswith("{{", i):
                nesting += 1
                if nesting > self.limits.max_nesting:
                    raise MacroLimitError("macro nesting exceeds max_nesting")
                i += 2
                continue
            if text.startswith("}}", i):
                nesting -= 1
                i += 2
                if nesting == 0:
                    return text[start + 2:i - 2], i
                continue
            i += 1
        return None

    def _parse(self, text: str, level: int) -> list:
        nodes, _kind, _raw, _pos = self._parse_until(text, 0, level, None)
        return nodes

    def _parse_until(self, text: str, pos: int, level: int, stop: str | None) -> tuple[list, str | None, str, int]:
        if level > self.limits.max_nesting:
            raise MacroLimitError("macro nesting exceeds max_nesting")
        nodes: list = []
        buf: list[str] = []

        def flush() -> None:
            if buf:
                nodes.append(_Text("".join(buf)))
                buf.clear()

        length = len(text)
        while pos < length:
            if text.startswith("\\{\\{", pos):
                buf.append(self._tok_open)
                pos += 4
                continue
            if text.startswith("\\}\\}", pos):
                buf.append(self._tok_close)
                pos += 4
                continue
            if not text.startswith("{{", pos):
                buf.append(text[pos])
                pos += 1
                continue
            flush()
            macro_pos = pos
            read = self._read_macro(text, pos, level)
            if read is None:
                buf.append(text[pos:])
                pos = length
                break
            inner, end = read
            raw = text[pos:end]
            stripped = inner.strip()
            if stripped.startswith("//"):
                if stripped == "//":
                    comment_end = text.find("{{///}}", end)
                    if comment_end != -1:
                        pos = comment_end + len("{{///}}")
                        continue
                pos = end
                continue
            closing = _CLOSE_ANY_RE.fullmatch(inner)
            if closing or _ELSE_RE.fullmatch(inner):
                if stop == "if" and _ELSE_RE.fullmatch(inner):
                    return nodes, "else", raw, end
                if closing and stop is not None and closing.group(1).lower() == stop:
                    return nodes, "/" + stop, raw, end
                nodes.append(_Text(raw))
                pos = end
                continue
            if _OPEN_IF_RE.match(inner):
                condition = inner[_OPEN_IF_RE.match(inner).end():].strip()
                then_nodes, kind, stop_raw, next_pos = self._parse_until(text, end, level + 1, "if")
                else_nodes: list | None = None
                if kind == "else":
                    else_nodes, kind, stop_raw2, next_pos = self._parse_until(text, next_pos, level + 1, "if")
                    if kind != "/if":
                        nodes.append(_Text(raw))
                        nodes.extend(then_nodes)
                        nodes.append(_Text(stop_raw))
                        nodes.extend(else_nodes)
                        if kind == "else":
                            nodes.append(_Text(stop_raw2))
                        pos = next_pos
                        continue
                elif kind != "/if":
                    nodes.append(_Text(raw))
                    nodes.extend(then_nodes)
                    pos = next_pos
                    continue
                nodes.append(_If(condition, then_nodes, else_nodes, macro_pos))
                pos = next_pos
                continue
            scoped = self._scoped_candidate(inner)
            if scoped is not None:
                scoped_name, header_call, preserve_ws = scoped
                content_nodes, kind, _stop_raw2, next_pos = self._parse_until(
                    text, end, level + 1, scoped_name)
                if kind == "/" + scoped_name:
                    nodes.append(_Scoped(scoped_name, header_call, preserve_ws, content_nodes, macro_pos))
                else:
                    nodes.append(_Macro(inner, raw, macro_pos))
                    nodes.extend(content_nodes)
                pos = next_pos
                continue
            nodes.append(_Macro(inner, raw, macro_pos))
            pos = end
        flush()
        return nodes, None, "", pos

    def _split_args(self, raw: str) -> list[str]:
        parts: list[str] = []
        start = 0
        i = 0
        nesting = 0
        length = len(raw)
        while i < length:
            if raw.startswith("\\{\\{", i) or raw.startswith("\\}\\}", i):
                i += 4
                continue
            if raw.startswith("{{", i):
                nesting += 1
                i += 2
                continue
            if raw.startswith("}}", i):
                if nesting:
                    nesting -= 1
                i += 2
                continue
            if nesting == 0 and raw.startswith("::", i):
                parts.append(raw[start:i].strip())
                i += 2
                start = i
                continue
            i += 1
        parts.append(raw[start:].strip())
        return parts

    def _parse_call(self, inner: str) -> _Call | None:
        body = inner.strip()
        legacy_utc = _LEGACY_UTC_RE.fullmatch(body)
        if legacy_utc:
            return _Call("time", ["UTC" + legacy_utc.group(1)])
        if body.startswith((".", "$")):
            name_match = _VAR_NAME_RE.match(body, 1)
            if not name_match:
                return None
            rest = body[name_match.end():].strip()
            scope_name = "chat" if body[0] == "." else "globals"
            var_name = body[1:name_match.end()]
            if not rest:
                return _Call(body, [], (scope_name, var_name, "get", ""))
            operator = next((op for op in _SH_OPERATORS if rest.startswith(op)), None)
            if operator is None:
                return None
            return _Call(body, [], (scope_name, var_name, operator, rest[len(operator):].strip()))
        match = _NAME_RE.match(body)
        if not match:
            return None
        name = match.group(0)
        tail = body[match.end():]
        if not tail:
            return _Call(name, [])
        if tail.startswith("::"):
            return _Call(name, self._split_args(tail[2:]))
        if tail.startswith(":"):
            argument = tail[1:].strip()
            return _Call(name, [argument] if argument else [])
        if tail[0].isspace():
            return _Call(name, [tail.strip()])
        return None

    def _scoped_candidate(self, inner: str) -> tuple[str, _Call, bool] | None:
        body = inner.strip()
        preserve_ws = body.startswith("#")
        if preserve_ws:
            body = body[1:].strip()
        if not body or body.startswith((".", "$")):
            return None
        call = self._parse_call(body)
        if call is None or call.shorthand is not None:
            return None
        name = call.name.lower()
        if name not in _SCOPED_NAMES:
            return None
        if name in ("setvar", "addvar", "setglobalvar", "addglobalvar") and len(call.args) < 2:
            return name, call, preserve_ws
        if name == "reverse" and not call.args:
            return name, call, preserve_ws
        if name == "trim":
            return name, call, preserve_ws
        return None

    def _eval_nodes(self, nodes: list, depth: int, level: int) -> str:
        parts: list[str] = []
        for node in nodes:
            if isinstance(node, _Text):
                self._append(parts, node.text)
            elif isinstance(node, _If):
                condition = self._eval_condition(node.condition, depth, level + 1)
                branch = node.then_nodes if condition else node.else_nodes
                if branch:
                    self._append(parts, self._eval_nodes(branch, depth, level + 1))
            elif isinstance(node, _Scoped):
                self._append(parts, self._eval_scoped(node, depth, level))
            else:
                self._append(parts, self._eval_macro(node, depth, level))
        return "".join(parts)

    def _materialize(self, text: str) -> str:
        for token, literal in (
            (self._tok_trim_start, "{{trimStart}}"), (self._tok_trim_end, "{{trimEnd}}"),
            (self._tok_trim, "{{trim}}"), (self._tok_open, "{{"), (self._tok_close, "}}"),
        ):
            text = text.replace(token, literal)
        return text

    def _protect_braces(self, text: str) -> str:
        return text.replace("{{", self._tok_open).replace("}}", self._tok_close)

    def _trim_scoped_content(self, content: str) -> str:
        if not content:
            return ""
        lines = content.split("\n")
        base_indent = 0
        for line in lines:
            if line.strip() != "":
                base_indent = len(line) - len(line.lstrip(" \t"))
                break
        if base_indent == 0:
            return content.strip()
        dedented: list[str] = []
        for line in lines:
            indent = len(line) - len(line.lstrip(" \t"))
            dedented.append(line[base_indent:] if indent >= base_indent else line.lstrip())
        return "\n".join(dedented).strip()

    def _eval_scoped(self, node: _Scoped, depth: int, level: int) -> str:
        self._charge()
        args = [self._render_value(argument, depth, level + 1) for argument in node.call.args]
        content = self._eval_nodes(node.content_nodes, depth, level + 1)
        if not node.preserve_ws:
            content = self._trim_scoped_content(content)
        if node.name == "trim":
            return content
        if node.name == "reverse":
            return self._protect_braces(self._materialize(content)[::-1])
        values = args + [content]
        if len(values) < 2:
            return ""
        scope_name = "chat" if node.name in ("setvar", "addvar") else "globals"
        var_name = values[0].strip()
        if not var_name:
            return ""
        value = "::".join(values[1:])
        if node.name in ("setvar", "setglobalvar"):
            self._set_variable(scope_name, var_name, value)
        else:
            self._add_variable(scope_name, var_name, value)
        return ""

    def _eval_condition(self, raw: str, depth: int, level: int) -> bool:
        inverted = False
        condition = raw.strip()
        if condition.startswith("!"):
            inverted = True
            condition = condition[1:].strip()
        value = self._render_value(condition, depth, level)
        stripped = value.strip()
        shorthand = _SHORTHAND_RE.fullmatch(stripped)
        if shorthand:
            value = self._read_variable("chat" if shorthand.group(1) == "." else "globals",
                                        shorthand.group(2), depth, level)
        elif stripped.lower() in _SCALAR_MACROS:
            self._charge()
            value = self._scalar(stripped.lower(), depth, level)
        stripped = value.strip()
        falsy = value == "" or stripped.lower() in _FALSE_STRINGS
        if inverted:
            falsy = not falsy
        return not falsy

    def _scalar_raw(self, name: str) -> str:
        char = self.char
        ctx = self.ctx
        if name == "char":
            return _first_text(char, "name", "charName")
        if name == "user" or name == "personaname":
            return self._persona_name
        if name == "persona":
            return self._persona_description
        if name in ("description", "chardescription"):
            return _first_text(char, "description", "charDescription")
        if name in ("personality", "charpersonality"):
            return _first_text(char, "personality", "charPersonality")
        if name in ("scenario", "charscenario"):
            return _first_text(char, "scenario", "charScenario")
        if name == "charprompt":
            return _first_text(char, "charPrompt", "systemPrompt", "system_prompt", "system")
        if name in ("posthistoryinstructions", "charinstruction"):
            return _first_text(char, "charInstruction", "postHistoryInstructions", "post_history_instructions",
                               "jailbreak")
        if name == "mesexamples":
            return _first_text(char, "mesExamples", "mesExample", "mes_example")
        if name == "mesexamplesraw":
            return _first_text(char, "mesExamplesRaw", "mesExample", "mes_example", "mesExamples")
        if name == "charversion":
            return _first_text(char, "charVersion", "version")
        if name in ("charcreatornotes", "creatornotes"):
            return _first_text(char, "charCreatorNotes", "creatorNotes", "creator_notes")
        if name == "chardepthprompt":
            value = _first_text(char, "charDepthPrompt", "char_depth_prompt")
            if not value:
                extensions = char.get("extensions")
                depth_prompt = extensions.get("depth_prompt") if isinstance(extensions, Mapping) else None
                if isinstance(depth_prompt, Mapping):
                    value = _first_text(depth_prompt, "prompt")
            return value
        if name == "lastmessage":
            value = _first_text(ctx, "lastMessage", "last_message")
            return value if value else _first_text(char, "lastMessage", "last_message")
        if name == "lastusermessage":
            value = _first_text(ctx, "lastUserMessage", "last_user_message")
            return value if value else _first_text(char, "lastUserMessage", "last_user_message")
        if name == "model":
            return _first_text(ctx, "model", "modelName", "model_name")
        if name == "original":
            if self._original_used:
                return ""
            self._original_used = True
            value = ctx.get("original", _MISSING)
            if value is _MISSING:
                value = char.get("original", "")
            return _stringify(value)
        if name in ("group", "groupnotmuted", "notchar", "charifnotgroup"):
            return self._group_value(name)
        return ""

    def _group_value(self, name: str) -> str:
        ctx = self.ctx
        explicit = {
            "group": _first_text(ctx, "group") if isinstance(ctx.get("group"), str) else "",
            "groupnotmuted": _first_text(ctx, "groupNotMuted", "group_not_muted"),
            "notchar": _first_text(ctx, "notChar", "not_char"),
            "charifnotgroup": _first_text(ctx, "charIfNotGroup", "char_if_not_group"),
        }
        raw_group = ctx.get("group", _MISSING)
        if raw_group is _MISSING or raw_group is None:
            names: list[str] | None = None
        elif isinstance(raw_group, str):
            names = [item.strip() for item in raw_group.split(",") if item.strip()]
        elif isinstance(raw_group, (list, tuple)):
            names = []
            for item in raw_group:
                if isinstance(item, Mapping):
                    member = _first_text(item, "name", "charName")
                    if member:
                        names.append(member)
                elif item is not None:
                    member = _stringify(item)
                    if member:
                        names.append(member)
        else:
            raise TypeError("context['group'] must be a string, list, tuple, or None")
        char_name = _first_text(self.char, "name", "charName")
        if name == "charifnotgroup":
            if explicit["charifnotgroup"]:
                return explicit["charifnotgroup"]
            return "" if names else char_name
        if names is None:
            if name == "group":
                return char_name
            if name == "groupnotmuted":
                return char_name
            if explicit["notchar"]:
                return explicit["notchar"]
            return self._persona_name if self._persona_name != char_name else ""
        if name == "group":
            return explicit["group"] or ", ".join(names)
        if name == "groupnotmuted":
            if explicit["groupnotmuted"]:
                return explicit["groupnotmuted"]
            muted_free = []
            for item in raw_group if isinstance(raw_group, (list, tuple)) else ():
                if isinstance(item, Mapping) and item.get("muted") is True:
                    continue
                if isinstance(item, Mapping):
                    member = _first_text(item, "name", "charName")
                else:
                    member = _stringify(item)
                if member:
                    muted_free.append(member)
            if isinstance(raw_group, str):
                muted_free = names
            return ", ".join(muted_free or names)
        if explicit["notchar"]:
            return explicit["notchar"]
        others = [member for member in names if member.casefold() != char_name.casefold()]
        if self._persona_name and all(member.casefold() != self._persona_name.casefold() for member in others):
            others.append(self._persona_name)
        return ", ".join(others)

    def _scalar(self, name: str, depth: int, level: int) -> str:
        return self._render_value(self._scalar_raw(name), depth + 1, level + 1)

    def _normalized_read(self, value: Any) -> str:
        if isinstance(value, str):
            number = _to_number(value)
            if number is not None:
                return _stringify(number)
            return value
        return _stringify(value)

    def _read_variable(self, scope_name: str, name: str, depth: int, level: int) -> str:
        if not name:
            return ""
        value = self.scopes[scope_name].get(name, "")
        return self._render_value(self._normalized_read(value), depth + 1, level + 1)

    def _record_set(self, scope_name: str, name: str, value: Any) -> None:
        self._ops.append({"op": "set", "scope": scope_name, "name": name,
                          "value": self._sanitize_value(value)})

    def _mark_set(self, scope_name: str, name: str) -> None:
        self._dirty[scope_name].add(name)
        self._deleted[scope_name].discard(name)

    def _mark_deleted(self, scope_name: str, name: str) -> None:
        existed = name in self.scopes[scope_name] or name in self._dirty[scope_name]
        self._dirty[scope_name].discard(name)
        if existed:
            self._deleted[scope_name].add(name)

    def _set_variable(self, scope_name: str, name: str, value: Any) -> None:
        if not name:
            return
        self.scopes[scope_name][name] = value
        self._mark_set(scope_name, name)
        self._record_set(scope_name, name, value)

    def _add_variable(self, scope_name: str, name: str, increment: Any) -> Any:
        if not name:
            return _MISSING
        scope = self.scopes[scope_name]
        current = scope.get(name, _MISSING)
        if isinstance(current, str):
            try:
                parsed = json.loads(current)
            except (ValueError, TypeError):
                parsed = None
            if isinstance(parsed, list):
                if len(parsed) >= self.limits.max_collection_items:
                    raise MacroLimitError("collection exceeds max_collection_items")
                parsed = copy.deepcopy(parsed)
                parsed.append(increment)
                scope[name] = json.dumps(parsed, ensure_ascii=False, separators=(",", ":"))
                self._mark_set(scope_name, name)
                self._record_set(scope_name, name, scope[name])
                return scope[name]
        if isinstance(current, list):
            if len(current) >= self.limits.max_collection_items:
                raise MacroLimitError("collection exceeds max_collection_items")
            current.append(increment)
            self._mark_set(scope_name, name)
            self._record_set(scope_name, name, current)
            return current
        base: Any = 0 if current is _MISSING or current is None or current == "" else current
        if isinstance(base, bool):
            base = int(base)
        left = _to_number(base)
        right = _to_number(increment)
        if left is not None and right is not None:
            result: Any = left + right
            if isinstance(left, float) or isinstance(right, float):
                result = float(result)
                if result.is_integer():
                    result = int(result)
        else:
            if left is not None:
                prefix = "" if left == 0 else _stringify(left)
            else:
                prefix = "" if base in (None, "") else _stringify(base)
            result = prefix + _stringify(increment)
        scope[name] = result
        self._mark_set(scope_name, name)
        self._record_set(scope_name, name, result)
        return result

    def _delete_variable(self, scope_name: str, name: str) -> None:
        if not name:
            return
        existed = name in self.scopes[scope_name]
        was_dirty = name in self._dirty[scope_name]
        if existed:
            del self.scopes[scope_name][name]
        if existed or was_dirty:
            self._mark_deleted(scope_name, name)
            self._deleted[scope_name].add(name)
            self._ops.append({"op": "delete", "scope": scope_name, "name": name})

    def _get_key(self, scope_name: str, name: str, key: str) -> Any:
        current = self.scopes[scope_name].get(name, _MISSING)
        if current is _MISSING or current is None:
            return ""
        if isinstance(current, str):
            try:
                current = json.loads(current)
            except (ValueError, TypeError):
                return ""
        if not isinstance(current, (list, dict)):
            return ""
        number = _to_number(key)
        if isinstance(current, list):
            if number is None or (isinstance(number, float) and not number.is_integer()):
                return ""
            index = int(number)
            if index < 0 or index >= len(current):
                return ""
            return current[index]
        if key in current:
            return current[key]
        if number is not None and (not isinstance(number, float) or number.is_integer()):
            normalized = str(int(number))
            if normalized in current:
                return current[normalized]
        return ""

    def _set_key(self, scope_name: str, name: str, key: str, value: str) -> bool:
        if not name:
            return False
        scope = self.scopes[scope_name]
        current = scope.get(name, _MISSING)
        from_json = False
        if current is _MISSING or current is None:
            container: Any = None
        elif isinstance(current, (list, dict)):
            container = current
        elif isinstance(current, str):
            try:
                parsed = json.loads(current)
            except (ValueError, TypeError):
                return False
            if not isinstance(parsed, (list, dict)):
                return False
            container = parsed
            from_json = True
        else:
            return False
        number = _to_number(key)
        integral = number is not None and (isinstance(number, int) or number.is_integer())
        if container is None:
            if integral:
                container = []
            else:
                container = {}
        if isinstance(container, list):
            if not integral:
                return False
            index = int(number)
            if index < 0 or index >= self.limits.max_collection_items:
                return False
            if index >= len(container):
                if index + 1 > self.limits.max_collection_items:
                    return False
                container.extend([None] * (index + 1 - len(container)))
            container[index] = value
        elif isinstance(container, dict):
            dict_key = str(key)
            if dict_key not in container and len(container) >= self.limits.max_collection_items:
                return False
            container[dict_key] = value
        else:
            return False
        scope[name] = json.dumps(container, ensure_ascii=False, separators=(",", ":")) if from_json else container
        self._mark_set(scope_name, name)
        self._record_set(scope_name, name, scope[name])
        return True

    def _choice_list(self, args: list[str]) -> list[str]:
        if len(args) != 1:
            return list(args)
        single = args[0]
        if "::" in single:
            return [item.strip() for item in single.split("::")]
        items: list[str] = []
        buf: list[str] = []
        i = 0
        while i < len(single):
            if single[i] == "\\" and i + 1 < len(single) and single[i + 1] == ",":
                buf.append(",")
                i += 2
            elif single[i] == ",":
                items.append("".join(buf).strip())
                buf = []
                i += 1
            else:
                buf.append(single[i])
                i += 1
        items.append("".join(buf).strip())
        return items

    def _randbelow(self, upper: int) -> int:
        if self.rng is None:
            return secrets.randbelow(upper)
        value = self.rng()
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            raise TypeError("rng must return a float in [0, 1)")
        number = float(value)
        if not math.isfinite(number) or number < 0 or number >= 1:
            raise ValueError("rng must return a float in [0, 1)")
        return int(number * upper)

    def _roll(self, formula: str) -> str:
        formula = formula.strip()
        if _DIGITS_RE.fullmatch(formula):
            formula = "1d" + formula
        match = _ROLL_RE.fullmatch(formula)
        if not match:
            return ""
        count = int(match.group(1) or "1")
        sides = int(match.group(2))
        modifier = int(match.group(3) or "0")
        if count > self.limits.max_dice or sides > self.limits.max_sides:
            return ""
        total = modifier
        for _ in range(count):
            total += 1 + self._randbelow(sides)
        return str(total)

    def _pick_index(self, size: int, pos: int) -> int:
        seed = "\x1f".join((
            _first_text(self.ctx, "chatId", "chat_id"),
            self.source,
            str(pos),
            _first_text(self.ctx, "pickSeed", "pick_reroll_seed", "rerollSeed"),
        ))
        digest = hashlib.sha256(seed.encode("utf-8", "surrogatepass")).digest()
        return int.from_bytes(digest[:8], "big") % size

    def _eval_shorthand(self, scope_name: str, var_name: str, op: str, rhs: str,
                        depth: int, level: int) -> str:
        scope = self.scopes[scope_name]
        exists = var_name in scope
        raw = scope.get(var_name, "")
        current = self._normalized_read(raw)
        if op == "get":
            return self._render_value(current, depth + 1, level + 1)
        if op == "=":
            value = self._render_value(rhs, depth, level + 1)
            self._set_variable(scope_name, var_name, value)
            return ""
        if op in ("++", "--"):
            result = self._add_variable(scope_name, var_name, 1 if op == "++" else -1)
            return "" if result is _MISSING else self._normalized_read(result)
        if op == "+=":
            self._add_variable(scope_name, var_name, self._render_value(rhs, depth, level + 1))
            return ""
        if op == "-=":
            number = _to_number(self._render_value(rhs, depth, level + 1))
            if number is not None:
                self._add_variable(scope_name, var_name, -number)
            return ""
        if op == "|=":
            op = "||="
        if op in ("||", "||="):
            if not (current == "" or current.strip().lower() in _FALSE_STRINGS):
                return self._render_value(current, depth + 1, level + 1)
            fallback = self._render_value(rhs, depth, level + 1)
            if op == "||=":
                self._set_variable(scope_name, var_name, fallback)
            return fallback
        if op in ("??", "??="):
            if exists:
                return self._render_value(current, depth + 1, level + 1)
            fallback = self._render_value(rhs, depth, level + 1)
            if op == "??=":
                self._set_variable(scope_name, var_name, fallback)
            return fallback
        if op in ("==", "!="):
            left = self._render_value(current, depth + 1, level + 1)
            right = self._render_value(rhs, depth, level + 1)
            equal = left == right
            return "true" if equal == (op == "==") else "false"
        if op in (">", ">=", "<", "<="):
            left = _to_number(self._render_value(current, depth + 1, level + 1))
            right = _to_number(self._render_value(rhs, depth, level + 1))
            if left is None or right is None:
                return "false"
            result = {">": left > right, ">=": left >= right, "<": left < right, "<=": left <= right}[op]
            return "true" if result else "false"
        return ""

    def _eval_macro(self, node: _Macro, depth: int, level: int) -> str:
        call = self._parse_call(node.inner)
        if call is None:
            return node.raw
        if call.shorthand is not None:
            self._charge()
            return self._eval_shorthand(*call.shorthand, depth, level)
        name = call.name.lower()

        args: list[str] | None = None

        def rendered_args() -> list[str]:
            nonlocal args
            if args is None:
                args = [self._render_value(arg, depth, level + 1) for arg in call.args]
            return args

        if name in _SCALAR_MACROS:
            self._charge()
            return self._scalar(name, depth, level)
        if name in ("newline", "space", "noop", "trim", "trimstart", "trimend"):
            self._charge()
            if name == "noop":
                return ""
            if name in ("trim", "trimstart", "trimend"):
                return {"trim": self._tok_trim, "trimstart": self._tok_trim_start,
                        "trimend": self._tok_trim_end}[name]
            values = rendered_args()
            count = 1
            if values:
                if not _DIGITS_RE.fullmatch(values[0]):
                    return ""
                count = int(values[0])
            if count > self.limits.max_output_chars:
                raise MacroLimitError("repetition exceeds max_output_chars")
            return ("\n" if name == "newline" else " ") * count
        if name == "reverse":
            self._charge()
            values = rendered_args()
            if not values:
                return node.raw
            return self._protect_braces(self._materialize(values[0])[::-1])
        if name in ("random", "pick"):
            self._charge()
            choices = self._choice_list(rendered_args())
            if not choices:
                return ""
            if name == "pick":
                index = self._pick_index(len(choices), node.pos)
            else:
                index = self._randbelow(len(choices))
            return choices[index]
        if name == "roll":
            self._charge()
            values = rendered_args()
            if len(values) != 1:
                return ""
            return self._roll(values[0])
        if name in ("time", "date", "weekday", "isotime", "isodate", "datetimeformat"):
            self._charge()
            return self._time_macro(name, rendered_args())
        if name == "getvar" or name == "getglobalvar":
            self._charge()
            values = rendered_args()
            if not values:
                return node.raw
            scope_name = "chat" if name == "getvar" else "globals"
            return self._read_variable(scope_name, values[0], depth, level)
        if name in ("setvar", "setglobalvar", "addvar", "addglobalvar"):
            self._charge()
            values = rendered_args()
            if len(values) < 2:
                return node.raw
            scope_name = "chat" if name in ("setvar", "addvar") else "globals"
            var_name = values[0].strip()
            value = "::".join(values[1:])
            if not var_name:
                return ""
            if name in ("setvar", "setglobalvar"):
                self._set_variable(scope_name, var_name, value)
            else:
                self._add_variable(scope_name, var_name, value)
            return ""
        if name in ("incvar", "decvar", "incglobalvar", "decglobalvar"):
            self._charge()
            values = rendered_args()
            if not values or not values[0].strip():
                return node.raw
            scope_name = "chat" if name in ("incvar", "decvar") else "globals"
            result = self._add_variable(scope_name, values[0].strip(), 1 if name.startswith("inc") else -1)
            return "" if result is _MISSING else _stringify(result)
        if name in ("hasvar", "hasglobalvar", "varexists"):
            self._charge()
            values = rendered_args()
            if not values:
                return "false"
            scope_name = "chat" if name in ("hasvar", "varexists") else "globals"
            return "true" if values[0].strip() in self.scopes[scope_name] else "false"
        if name in ("deletevar", "deleteglobalvar", "flushvar", "flushglobalvar"):
            self._charge()
            values = rendered_args()
            if not values:
                return ""
            scope_name = "chat" if name in ("deletevar", "flushvar") else "globals"
            self._delete_variable(scope_name, values[0].strip())
            return ""
        if name in ("getvarkey", "getglobalvarkey", "getvarindex", "getglobalvarindex"):
            self._charge()
            values = rendered_args()
            if len(values) < 2 or not values[1]:
                return ""
            scope_name = "chat" if name in ("getvarkey", "getvarindex") else "globals"
            result = self._get_key(scope_name, values[0], values[1])
            return self._render_value(self._normalized_read(result), depth + 1, level + 1)
        if name in ("setvarkey", "setglobalvarkey", "setvarindex", "setglobalvarindex"):
            self._charge()
            values = rendered_args()
            if len(values) < 3 or not values[1]:
                return ""
            scope_name = "chat" if name in ("setvarkey", "setvarindex") else "globals"
            self._set_key(scope_name, values[0], values[1], "::".join(values[2:]))
            return ""
        return node.raw

    def _time_macro(self, name: str, args: list[str]) -> str:
        now = self._now_dt()
        if name == "time":
            if not args or not args[0].strip():
                return _moments(now, "LT")
            match = _UTC_OFFSET_RE.fullmatch(args[0].strip())
            if not match:
                return _moments(now, "LT")
            hours = int(match.group(1))
            if abs(hours) > 23:
                return _moments(now, "LT")
            aware = now.replace(tzinfo=timezone.utc) if now.tzinfo is None else now.astimezone(timezone.utc)
            return _moments(aware.astimezone(timezone(timedelta(hours=hours))), "LT")
        if name == "date":
            return _moments(now, "LL")
        if name == "weekday":
            return _moments(now, "dddd")
        if name == "isotime":
            return _moments(now, "HH:mm")
        if name == "isodate":
            return _moments(now, "YYYY-MM-DD")
        if name == "datetimeformat":
            if not args or not args[0]:
                return ""
            return _moments(now, args[0])
        return ""


def render_macros(
    text: Any,
    *,
    char: dict,
    persona: dict | str | None = None,
    context: dict | None = None,
    variables: dict | None = None,
    rng: Callable[[], float] | None = None,
    clock: Callable[[], Any] | None = None,
    limits: MacroLimits | None = None,
    strip_output: bool = True,
) -> tuple[str, dict]:
    """Render macros and return ``(rendered_text, variable_operations)``; inputs are not mutated."""
    return _Engine(
        text, char=char, persona=persona, context=context, variables=variables,
        rng=rng, clock=clock, limits=limits, strip_output=strip_output,
    )._run()
