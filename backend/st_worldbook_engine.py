"""Pure-Python SillyTavern World Info activation, with no database or web dependencies.

Reference semantics were checked against SillyTavern/SillyTavern ``release``
``public/scripts/world-info.js`` at blob 3496172fba158b62af522ee370faca328365d50c.
This module performs activation only: it does not assemble prompts, apply the
global regex extension pipeline, execute slash commands, or run vector storage.

Public API
----------
``activate_world_entries(entries, messages, *, char=None, persona=None,
scan_depth=4, budget=None, rng=None, token_counter=None, now=0, state=None,
recursive=True, max_recursion_steps=0, case_sensitive=False,
match_whole_words=False, use_group_scoring=False, include_names=None)``

``entries`` is a list of raw ST entries, a ``{"entries": ...}`` book, or a
mapping from ids to entries. Raw camelCase ST fields and V2 character-book
snake_case fields (top level or under ``extensions``) are accepted. The
``normalize_worldbook`` projection (``keywords``, ``secondaryKeywords``,
``meta``, localized ``position`` labels, ``strategy='常驻'``) is also accepted.
``raw`` on each result item is the original entry; it is never overloaded.

``messages`` is chronological (oldest to newest) and may contain mappings with
``role``/``content`` (or ``text``), optional ``name`` and ``included=False``;
plain strings are user messages. The latest included, nonblank messages win.

Returned ``ActivationResult.selected`` contains ``ActivatedEntry`` records in
prompt order: ascending numeric insertion ``order``, ties by input index. The
scan itself, probability rolls and budget all use ST's descending order (ties
by input index), with active sticky entries first for group/probability work.
Each record includes ``reasons`` (``constant``, ``keyword`` or ``sticky``),
``via`` (``initial`` or ``recursion``), normalized numeric ``position`` and
``role``, canonical ``position_name``/``role_name``, ``depth``, ``order``,
``tokens``, ``content`` and the original ``raw`` entry. ``skipped`` maps each
unselected entry's final reason to a count; ``stats`` has totals, sweep count,
invalid-regex counters, tokens used and limit flags. ``next_state`` is plain
JSON-compatible data; input ``state`` is never mutated.


Matching and priorities
-----------------------
* Disabled entries never activate. Constants activate unconditionally (then
  still pass groups, probability and budget). Enabled nonconstant entries need
  a nonempty primary key match. Empty content is not selected.
* Every key is regex-sniffed as in ST: only keys shaped ``/pattern/flags`` are
  regexes (``g``/``u`` ignored, ``i/m/s`` mapped to Python flags, ``y`` anchors
  at the start). Other flags or unescaped inner slashes make the key invalid.
  V3's entry-level ``use_regex``/``useRegex`` field is accepted but, like ST's
  character-book conversion, does not force non-delimited keys to become
  patterns and does not disable slash-sniffing. Python ``re`` is not JavaScript
  regex: JS-only constructs (named-group syntax, property escapes, etc.) are
  reported as invalid keys. Unlike upstream's literal fallback for a malformed
  slash key, an invalid regex key never matches here.
* Python ``re`` has no per-match timeout. Safety is bounded by
  ``MAX_REGEX_PATTERN_CHARS``, ``MAX_REGEX_KEYS_PER_ENTRY``, and the finite
  recursion/sweep bounds; this does not make catastrophic backtracking
  impossible. Only run trusted lorebooks with attacker-controlled regexes.
* Plain keys ignore case by default and otherwise use substring matching.
  With whole-word matching, a single-token key needs non-JS-word characters
  (not ASCII ``[A-Za-z0-9_]``) or string ends on both sides; a key containing
  whitespace stays a substring match. Raw entry or ``extensions`` flags win;
  otherwise the keyword arguments above supply the global defaults. Regex
  keys ignore these two plain-text flags, exactly as upstream.

Secondary keys / Selective Logic
--------------------------------
When ``selective`` is true and secondary keys exist, a primary match is gated
by ``selectiveLogic``: 0 ``AND_ANY`` any secondary matches; 1 ``NOT_ALL`` not
all secondaries match; 2 ``NOT_ANY`` none match; 3 ``AND_ALL`` all match.
``selective`` defaults to true for native/normalized entries and to false for
a raw V2 character-book entry that omits it, matching ST's native template
versus its character-book conversion. Invalid regex keys count as non-matches.
With ``selective`` false, secondaries do not gate.

Recursion
---------
The initial sweep scans chat. Only selected entries that passed groups,
probability and budget contribute their rendered content to the recursion
buffer; entries with ``prevent_recursion`` do not. Recursive sweeps still
include that growing buffer for every entry. ``exclude_recursion`` blocks an
entry on recursive sweeps (an initial direct match is still allowed).
``delay_until_recursion`` suppresses an entry in the initial sweep; ``true``
means level 1. During recursion only entries at or below the current level are
eligible, and remaining levels are visited in ascending order once normal
recursion stops. Active sticky entries bypass these two recursion restrictions,
but not a timed ``delay`` threshold. `recursive=False` disables all recursive
sweeps, including delayed entries.
Sweeps are capped by ``max_recursion_steps`` (total sweeps, including the
initial one; 0 means no user cap) and always by ``MAX_SCAN_SWEEPS``.

Inclusion groups
----------------
``group`` is a comma-separated list. In each sweep, active sticky members beat
non-sticky members of a group. With group scoring enabled globally or by an
entry's ``useGroupScoring``, scored entries below the group's maximum key-count
score are removed (AND_ANY adds secondary matches; AND_ALL adds them only when
all secondary keys match; negative modes score primaries only). A
``groupOverride`` member wins deterministically by highest numeric order. With
no override, a weighted roll (default weight 100) chooses among the survivors.
Groups already represented by a selected entry cannot select another member.
Upstream has underspecified/buggy corners for one entry in several groups (it
does not always propagate removal across groups). Here a winner also removes
its other-group competitors, and active sticky members are never treated as
cooldown losers. Single-group behavior follows upstream.

State, probability and budget
-----------------------------
``now`` is a nonnegative integer evaluation clock in ST's units: the number of
chat messages including the greeting. Pass the same monotone clock and the
previous ``next_state`` on the next generation. A missing/advanced clock drops
old unprotected effects, as upstream. Probability uses ``rng.random()``; a
seeded ``random.Random`` makes rolls and weighted group choices reproducible.
Probability is skipped for sticky-forced entries and for 100%/disabled
probability. ``probability=0`` is treated as an unconditional failure without
consuming a random value (upstream's native RNG could theoretically return
exactly 0). A failed probability check is final for that activation call.
Timed effects: ``delay=N`` blocks while ``now < N`` (it is checked before
sticky and suppresses sticky entries too, as upstream). On selection, sticky and
cooldown intervals start at ``now`` and end at ``now + N``; they are active
while ``now < end``. Sticky wins over cooldown, skips probability and is
selected without key matching; keyword hits do not refresh an existing effect.
When sticky expires, a configured cooldown starts at the observation time and
is protected from the no-advance cleanup. Intervals follow upstream's
half-open clock (active while ``now < end``): with activation at clock ``L``,
sticky is forced at ``L+1 ... L+N-1``; the activation evaluation itself is the
first of its N message counts. Cooldown observed at clock ``E`` suppresses
``E ... E+N-1``. Effects are keyed by ``world.uid`` (when ``uid`` exists),
else ``id``, else the mapping key or input index; ids must be unique. A changed
entry fingerprint discards its old effects.

``budget`` is an optional token ceiling (None means unlimited). Token counts
come from ``token_counter(content)`` or a deterministic ceil(len/4) estimate;
the counter is called for entries reaching the budget stage and reported on
each selected record. Like current upstream, a normal entry is rejected when
its cost would make the cumulative selected total ``>=`` budget, and
``ignoreBudget`` entries bypass that rejection (their tokens still count
toward later normal entries). Unlike upstream, this implementation budgets
cumulatively across sweeps and only feeds actually selected entries into
recursion/timed state. Current upstream processes strictly descending
insertion order; constants are not exempt from budget (mark them
``ignoreBudget`` to guarantee insertion). Budget overflow stops further
recursion. Deterministic tie-breaks here are input order rather than upstream
JS sort/unshift quirks.

``char``/``persona`` may be strings (names) or mappings with ``name`` and the
optional description fields. When either name is present, scanned messages are
prefixed ``Name: `` and separated/prefixed with ST's ``\\x01`` marker; set
``include_names`` explicitly to override. Only ``{{char}}`` and ``{{user}}``
are substituted here (in keys and returned content); other macros are left
for the prompt renderer. Raw ``matchCharacterDescription``,
``matchCharacterPersonality``, ``matchCharacterDepthPrompt``, ``matchScenario``,
``matchCreatorNotes`` and persona counterparts opt in to appending those
char/persona fields to the scan buffer.

Not implemented: generation-type ``triggers`` and character/persona/tag
``characterFilter`` are not evaluated (all entries are treated as eligible);
``@@activate``/``@@dont_activate`` decorators, vectorized activation, minimum
activations beyond scan depth, the regex-script pass over content, arbitrary
macro expansion beyond ``{{char}}``/``{{user}}`` and outlet assembly are outside
this module. Position 7 outlet entries are returned with ``outlet_name`` so
the caller can group them; they are not auto-inserted into the prompt.
"""
from __future__ import annotations

import copy
import hashlib
import json
import math
import random
import re
from collections import Counter
from collections.abc import Callable, Iterable, Mapping
from dataclasses import dataclass, field
from typing import Any

UPSTREAM_REFERENCE = "SillyTavern/SillyTavern public/scripts/world-info.js blob 3496172fba158b62af522ee370faca328365d50c"
MAX_REGEX_PATTERN_CHARS = 512
MAX_REGEX_KEYS_PER_ENTRY = 32
MAX_SCAN_DEPTH = 1000
MAX_SCAN_SWEEPS = 64
DEFAULT_DEPTH = 4
DEFAULT_ORDER = 100
DEFAULT_GROUP_WEIGHT = 100
STATE_VERSION = 1

SELECTIVE_LOGIC_NAMES = {0: "AND_ANY", 1: "NOT_ALL", 2: "NOT_ANY", 3: "AND_ALL"}
POSITION_NAMES = {
    0: "before_char",
    1: "after_char",
    2: "before_an",
    3: "after_an",
    4: "at_depth",
    5: "before_examples",
    6: "after_examples",
    7: "outlet",
}
ROLE_NAMES = {0: "system", 1: "user", 2: "assistant"}

SKIP_REASONS = (
    "disabled", "empty_content", "no_keys", "invalid_regex", "not_triggered",
    "secondary_not_matched", "delay", "cooldown", "exclude_recursion",
    "delay_until_recursion", "probability", "budget", "group_loser",
)

_JOINER = "\n\x01"


@dataclass(frozen=True)
class ActivatedEntry:
    """One entry that would be injected, normalized for prompt assembly."""

    key: str
    id: Any
    uid: Any
    index: int
    title: str
    content: str
    reasons: tuple[str, ...]
    via: str
    position: int
    position_name: str
    depth: int
    role: int
    role_name: str
    order: int | float
    tokens: int
    group: str
    outlet_name: str
    raw: Mapping[str, Any] = field(repr=False, compare=False)

    @property
    def number(self) -> int | float:
        """Alias for numeric insertion order."""
        return self.order

    def to_dict(self, *, include_raw: bool = False) -> dict[str, Any]:
        data = {
            "key": self.key, "id": self.id, "uid": self.uid, "index": self.index,
            "title": self.title, "content": self.content, "reasons": list(self.reasons),
            "via": self.via, "position": self.position, "position_name": self.position_name,
            "depth": self.depth, "role": self.role, "role_name": self.role_name,
            "order": self.order, "number": self.order, "tokens": self.tokens, "group": self.group,
            "outlet_name": self.outlet_name,
        }
        if include_raw:
            data["raw"] = copy.deepcopy(dict(self.raw))
        return data


@dataclass
class ActivationResult:
    """Selected entries, per-entry skip statistics and the next timed state."""

    selected: list[ActivatedEntry]
    skipped: dict[str, int]
    next_state: dict[str, Any]
    stats: dict[str, Any] = field(default_factory=dict)

    @property
    def skip_stats(self) -> dict[str, int]:
        return dict(self.skipped)

    def to_dict(self, *, include_raw: bool = False) -> dict[str, Any]:
        return {
            "selected": [entry.to_dict(include_raw=include_raw) for entry in self.selected],
            "skipped": dict(self.skipped), "next_state": copy.deepcopy(self.next_state),
            "stats": copy.deepcopy(self.stats),
        }


# ---------------------------------------------------------------------------
# Field normalization (raw ST, V2 character book, and normalize_worldbook output)
# ---------------------------------------------------------------------------
@dataclass(frozen=True)
class _RegexKey:
    pattern: re.Pattern[str]
    sticky: bool = False


@dataclass(frozen=True)
class _PlainKey:
    text: str


@dataclass
class _EntrySpec:
    raw: Mapping[str, Any]
    index: int
    key: str
    id: Any
    uid: Any
    title: str
    content: str
    fingerprint: str
    enabled: bool
    constant: bool
    order: int | float
    position: int
    depth: int
    role: int
    primary: tuple[Any, ...]
    secondary: tuple[Any, ...]
    selective: bool
    selective_logic: int
    use_regex: bool | None
    case_sensitive: bool | None
    match_whole_words: bool | None
    scan_depth: int | None
    probability: float
    use_probability: bool
    group_labels: tuple[str, ...]
    group_override: bool
    group_weight: float
    group_scoring: bool | None
    exclude_recursion: bool
    prevent_recursion: bool
    delay_until_recursion: int
    sticky: int
    cooldown: int
    delay: int
    ignore_budget: bool
    outlet_name: str
    match_fields: tuple[str, ...]
    invalid_regex_keys: int = 0
    regex_keys_over_limit: int = 0


def _as_text(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, str):
        return value
    if isinstance(value, (int, float, bool)):
        return str(value)
    try:
        return json.dumps(value, ensure_ascii=False, default=str)
    except (TypeError, ValueError):
        return str(value)


def _as_bool(value: Any, default: bool = False) -> bool:
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return value != 0
    if isinstance(value, str):
        low = value.strip().lower()
        if low in {"true", "1", "yes", "on", "是"}:
            return True
        if low in {"false", "0", "no", "off", "否", ""}:
            return False
    return default


def _optional_bool(value: Any) -> bool | None:
    if value is None or value == "":
        return None
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return value != 0
    if isinstance(value, str):
        low = value.strip().lower()
        if low in {"true", "1", "yes", "on"}:
            return True
        if low in {"false", "0", "no", "off"}:
            return False
    return None


def _as_number(value: Any, default: float) -> float:
    if value is None or isinstance(value, bool):
        return default
    try:
        number = float(value)
    except (TypeError, ValueError, OverflowError):
        return default
    return number if math.isfinite(number) else default


def _as_int(value: Any, default: int) -> int:
    number = _as_number(value, float(default))
    try:
        return int(number)
    except (OverflowError, ValueError):
        return default


def _lookup(entry: Mapping[str, Any], ext: Mapping[str, Any], names: tuple[str, ...]) -> Any:
    for name in names:
        if name in entry and entry[name] is not None:
            return entry[name]
    for name in names:
        if name in ext and ext[name] is not None:
            return ext[name]
    return None


def _extensions(entry: Mapping[str, Any]) -> Mapping[str, Any]:
    for name in ("extensions", "meta"):
        value = entry.get(name)
        if isinstance(value, Mapping):
            return value
    return {}


def _key_list(value: Any) -> tuple[str, ...]:
    if value is None:
        return ()
    if isinstance(value, str):
        items: Iterable[Any] = value.split(",")
    elif isinstance(value, (list, tuple, set, frozenset)):
        items = value
    else:
        items = (value,)
    result = []
    for item in items:
        if item is None:
            continue
        text = _as_text(item).strip()
        if text:
            result.append(text)
    return tuple(result)


def _group_labels(value: Any) -> tuple[str, ...]:
    if value is None:
        return ()
    if isinstance(value, str):
        values: Iterable[Any] = value.split(",")
    elif isinstance(value, (list, tuple, set, frozenset)):
        values = value
    else:
        values = (value,)
    result: list[str] = []
    for item in values:
        label = _as_text(item).strip()
        if label and label not in result:
            result.append(label)
    return tuple(result)


_POSITION_ALIASES = {
    "before_char": 0, "before_char_defs": 0, "before": 0, "角色定义前": 0,
    "after_char": 1, "after_char_defs": 1, "after": 1, "角色定义后": 1,
    "before_an": 2, "before_author": 2, "an_top": 2, "作者注前": 2,
    "after_an": 3, "after_author": 3, "an_bottom": 3, "作者注后": 3,
    "at_depth": 4, "in_chat": 4, "atdepth": 4, "@d": 4,
    "before_em": 5, "before_examples": 5, "example_messages_before": 5,
    "em_top": 5, "emtop": 5, "示例消息前": 5,
    "after_em": 6, "after_examples": 6, "example_messages_after": 6,
    "em_bottom": 6, "embottom": 6, "示例消息后": 6,
    "outlet": 7,
}
_ROLE_ALIASES = {"system": 0, "user": 1, "assistant": 2, "system_prompt": 0,
                 "human": 1, "ai": 2, "char": 2, "character": 2}
_LOGIC_ALIASES = {name: value for value, name in SELECTIVE_LOGIC_NAMES.items()}


def _parse_position(value: Any) -> int | None:
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        number = _as_int(value, -1)
        return number if number in POSITION_NAMES else None
    if isinstance(value, str):
        raw = value.strip()
        if re.fullmatch(r"[+-]?\d+", raw):
            number = int(raw)
            return number if number in POSITION_NAMES else None
        low = raw.lower()
        if low in _POSITION_ALIASES:
            return _POSITION_ALIASES[low]
        if raw.startswith("@深度"):
            # normalize_worldbook emits "@深度 N" for at-depth entries.
            return 4
    return None


def _parse_role(value: Any) -> int:
    if value is None or isinstance(value, bool):
        return 0
    if isinstance(value, (int, float)):
        number = _as_int(value, 0)
        return number if number in ROLE_NAMES else 0
    if isinstance(value, str):
        raw = value.strip().lower()
        if raw in _ROLE_ALIASES:
            return _ROLE_ALIASES[raw]
        if re.fullmatch(r"[+-]?\d+", raw):
            number = int(raw)
            return number if number in ROLE_NAMES else 0
    return 0


def _parse_logic(value: Any) -> int:
    if isinstance(value, str):
        raw = value.strip().upper().replace("WORLD_INFO_LOGIC.", "")
        if raw in _LOGIC_ALIASES:
            return _LOGIC_ALIASES[raw]
    number = _as_int(value, 0)
    return number if number in SELECTIVE_LOGIC_NAMES else 0


def _parse_delay_level(value: Any) -> int:
    if isinstance(value, bool):
        return 1 if value else 0
    return max(0, _as_int(value, 0))


def _fingerprint(entry: Mapping[str, Any]) -> str:
    canonical = json.dumps(entry, sort_keys=True, ensure_ascii=False, default=str, separators=(",", ":"))
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def _entry_identity(raw: Mapping[str, Any], index: int, fallback: str | None) -> tuple[str, Any, Any]:
    uid = raw["uid"] if "uid" in raw and raw["uid"] is not None else None
    entry_id = raw["id"] if "id" in raw and raw["id"] is not None else None
    if uid is not None:
        world = _as_text(raw.get("world") or "")
        return f"{world}.{uid}", entry_id if entry_id is not None else str(uid), uid
    if entry_id is not None:
        return f"id:{entry_id}", entry_id, None
    if fallback is not None:
        return f"key:{fallback}", fallback, None
    return f"index:{index}", None, None


def _render_params(text: str, char_name: str, user_name: str) -> str:
    if not text or "{{" not in text:
        return text
    def replace(match: re.Match[str]) -> str:
        kind = match.group(1).lower()
        name = char_name if kind == "char" else user_name
        return name if name else match.group(0)
    return re.sub(r"\{\{\s*(char|user)\s*\}\}", replace, text, flags=re.IGNORECASE)


def _split_messages(messages: Any) -> list[tuple[Mapping[str, Any] | None, str]]:
    if messages is None:
        return []
    if isinstance(messages, (str, Mapping)):
        messages = [messages]
    result: list[tuple[Mapping[str, Any] | None, str]] = []
    for message in messages:
        if isinstance(message, Mapping):
            if message.get("included") is False or message.get("included") == 0:
                continue
            value = message.get("content", message.get("text", message.get("message", "")))
            text = value if isinstance(value, str) else _as_text(value)
            result.append((message, text.strip()))
        elif isinstance(message, str):
            result.append((None, message.strip()))
        else:
            result.append((None, _as_text(message).strip()))
    return result


def _names_from(char: Any, persona: Any) -> tuple[str, str, Mapping[str, Any], Mapping[str, Any]]:
    char_map = char if isinstance(char, Mapping) else {}
    persona_map = persona if isinstance(persona, Mapping) else {}
    char_name = _as_text(char_map.get("name") or char_map.get("char_name") or (char if isinstance(char, str) else "")).strip()
    user_name = _as_text(persona_map.get("name") or persona_map.get("username") or (persona if isinstance(persona, str) else "")).strip()
    return char_name, user_name, char_map, persona_map


def _message_texts(messages: Any, char_name: str, user_name: str, include_names: bool) -> list[str]:
    """Newest-first scan lines, optionally prefixed with their speaker name."""
    lines: list[str] = []
    for message, content in _split_messages(messages):
        if not content:
            continue
        role = _as_text(message.get("role") if message is not None else "user").strip().lower() or "user"
        explicit_name = _as_text(message.get("name") if message is not None else "").strip()
        if include_names:
            speaker = explicit_name
            if not speaker:
                if role == "assistant":
                    speaker = char_name or "assistant"
                elif role == "user":
                    speaker = user_name or "user"
                else:
                    speaker = role
            lines.append(f"{speaker}: {content}" if speaker else content)
        else:
            lines.append(content)
    lines.reverse()
    return lines


# ---------------------------------------------------------------------------
# Regex/plain key compilation and matching
# ---------------------------------------------------------------------------
def _parse_slash_regex(text: str) -> tuple[str, str] | None:
    if not text.startswith("/"):
        return None
    end = len(text)
    while end > 1 and text[end - 1] in "gimsuy":
        end -= 1
    if end - 1 <= 0 or text[end - 1] != "/":
        return None
    pattern = text[1:end - 1]
    flags = text[end:]
    if not pattern:
        return None
    for i, char in enumerate(pattern):
        if char == "/" and (i == 0 or pattern[i - 1] != "\\"):
            return None
    pattern = pattern.replace("\\/", "/", 1)
    return pattern, flags


def _compile_regex_key(text: str, _use_regex: bool | None) -> tuple[_RegexKey | _PlainKey | None, bool]:
    """Return (token, counted_regex). token None means an invalid regex key.

    ``use_regex`` is intentionally inert: ST sniffs every key for the slash
    form, and V3 files commonly set the flag on entries with literal keys.
    """
    parsed = _parse_slash_regex(text)
    if parsed is None:
        return _PlainKey(text), False
    pattern, flags = parsed
    if len(pattern) > MAX_REGEX_PATTERN_CHARS:
        return None, True
    py_flags = 0
    if "i" in flags:
        py_flags |= re.IGNORECASE
    if "m" in flags:
        py_flags |= re.MULTILINE
    if "s" in flags:
        py_flags |= re.DOTALL
    try:
        compiled = re.compile(pattern, py_flags)
    except (re.error, RecursionError, OverflowError, ValueError):
        return None, True
    return _RegexKey(compiled, sticky="y" in flags), True


def _compile_key_sides(primary_keys: tuple[str, ...], secondary_keys: tuple[str, ...], use_regex: bool | None) -> tuple[tuple[Any, ...], tuple[Any, ...], int, int]:
    """Compile both key lists under one per-entry regex-key ceiling."""
    sides: list[list[Any]] = [[], []]
    invalid = 0
    over_limit = 0
    regex_used = 0
    for side, keys in zip(sides, (primary_keys, secondary_keys)):
        for key in keys:
            token, counted_regex = _compile_regex_key(key, use_regex)
            if counted_regex:
                if regex_used >= MAX_REGEX_KEYS_PER_ENTRY:
                    over_limit += 1
                    continue
                regex_used += 1
            if token is None:
                invalid += 1
            else:
                side.append(token)
    return tuple(sides[0]), tuple(sides[1]), invalid, over_limit


def _is_js_word(char: str) -> bool:
    return ("a" <= char <= "z") or ("A" <= char <= "Z") or ("0" <= char <= "9") or char == "_"


def _whole_word_match(haystack: str, needle: str) -> bool:
    start = haystack.find(needle)
    while start != -1:
        before_ok = start == 0 or not _is_js_word(haystack[start - 1])
        end = start + len(needle)
        after_ok = end == len(haystack) or not _is_js_word(haystack[end])
        if before_ok and after_ok:
            return True
        start = haystack.find(needle, start + 1)
    return False


def _plain_matches(haystack: str, needle: str, *, case_sensitive: bool, match_whole_words: bool) -> bool:
    if not needle:
        return False
    hay = haystack if case_sensitive else haystack.lower()
    key = needle if case_sensitive else needle.lower()
    if not match_whole_words or len(key.split()) > 1:
        # Upstream uses (?:\W) ASCII-style boundaries; non-ASCII letters are
        # therefore non-word characters for whole-word plain keys.
        return key in hay
    return _whole_word_match(hay, key)


def _key_matches(token: Any, haystack: str, spec: _EntrySpec, case_sensitive: bool, whole_words: bool) -> bool:
    if isinstance(token, _RegexKey):
        try:
            found = token.pattern.match(haystack) if token.sticky else token.pattern.search(haystack)
        except (RecursionError, MemoryError):
            return False
        return found is not None
    return _plain_matches(haystack, token.text, case_sensitive=case_sensitive,
                          match_whole_words=whole_words)


def _secondary_passes(matches: list[bool], logic: int) -> bool:
    if logic == 0:  # AND_ANY
        return any(matches)
    if logic == 1:  # NOT_ALL
        return not all(matches)
    if logic == 2:  # NOT_ANY
        return not any(matches)
    return all(matches)  # 3 AND_ALL


# ---------------------------------------------------------------------------
# Scan buffer and entry normalization
# ---------------------------------------------------------------------------
_MATCH_FLAG_ALIASES = {
    "personaDescription": ("matchPersonaDescription", "match_persona_description"),
    "characterDescription": ("matchCharacterDescription", "match_character_description"),
    "characterPersonality": ("matchCharacterPersonality", "match_character_personality"),
    "characterDepthPrompt": ("matchCharacterDepthPrompt", "match_character_depth_prompt"),
    "scenario": ("matchScenario", "match_scenario"),
    "creatorNotes": ("matchCreatorNotes", "match_creator_notes"),
}


def _normalize_entry(raw: Mapping[str, Any], index: int, fallback: str | None, *, char_name: str, user_name: str,
                     global_scan_depth: int, global_case: bool, global_words: bool) -> _EntrySpec:
    ext = _extensions(raw)
    key, entry_id, uid = _entry_identity(raw, index, fallback)
    title = _as_text(raw.get("comment") if raw.get("comment") not in (None, "") else
                     raw.get("title") if raw.get("title") not in (None, "") else raw.get("name", "")).strip()
    raw_content = _as_text(raw.get("content", ""))
    content = _render_params(raw_content, char_name, user_name)

    # V2 books put native numeric fields in extensions; native ST uses top level.
    v2_like = any(name in raw for name in ("keys", "secondary_keys", "insertion_order")) or raw.get("enabled") is False
    raw_position = raw.get("position")
    position: int | None = None
    if isinstance(raw_position, str) and raw_position.strip().lower() in {"before_char", "before_char_defs", "after_char", "after_char_defs"}:
        ext_position = _parse_position(ext.get("position")) if isinstance(ext, Mapping) else None
        position = ext_position if ext_position is not None else (0 if raw_position.strip().lower().startswith("before") else 1)
    else:
        position = _parse_position(raw_position)
    if position is None:
        position = _parse_position(ext.get("position")) if isinstance(ext, Mapping) else None
    if position is None:
        position = 1 if v2_like else 0

    depth_value = _lookup(raw, ext, ("depth",))
    if depth_value is None and position == 4 and isinstance(raw_position, str):
        found_depth = re.search(r"@深度\s*([+-]?\d+)", raw_position)
        if found_depth:
            depth_value = found_depth.group(1)
    depth = max(0, _as_int(depth_value, DEFAULT_DEPTH))
    role = _parse_role(_lookup(raw, ext, ("role",)))

    order_value = _lookup(raw, ext, ("order", "insertion_order", "insertionOrder"))
    order_number = _as_number(order_value, float(DEFAULT_ORDER))
    order: int | float = int(order_number) if order_number.is_integer() else order_number

    primary_raw = _lookup(raw, ext, ("key", "keys", "keywords"))
    secondary_raw = _lookup(raw, ext, ("keysecondary", "secondary_keys", "secondaryKeys", "secondaryKeywords"))
    primary_keys = _key_list(primary_raw)
    secondary_keys = _key_list(secondary_raw)

    use_regex = _optional_bool(_lookup(raw, ext, ("use_regex", "useRegex", "useRegexKeys", "use_regex_keys")))
    # Keys are macro-substituted before matching upstream; compiled forms are
    # cached on the spec for all sweeps of this call.
    rendered_primary = tuple(_render_params(k, char_name, user_name) for k in primary_keys)
    rendered_secondary = tuple(_render_params(k, char_name, user_name) for k in secondary_keys)
    primary, secondary, invalid, over_limit = _compile_key_sides(rendered_primary, rendered_secondary, use_regex)

    raw_selective = _lookup(raw, ext, ("selective",))
    if raw_selective is not None:
        selective = _as_bool(raw_selective, True)
    else:
        # ST's native template defaults selective=true, while convertCharacterBook
        # uses `entry.selective || false` for V2 entries that omit the field.
        raw_v2_entry = ("keys" in raw or "secondary_keys" in raw or "insertion_order" in raw) and "key" not in raw and "keysecondary" not in raw
        selective = not raw_v2_entry
    selective_logic = _parse_logic(_lookup(raw, ext, ("selectiveLogic", "selective_logic")))

    case_sensitive = _optional_bool(_lookup(raw, ext, ("caseSensitive", "case_sensitive")))
    whole_words = _optional_bool(_lookup(raw, ext, ("matchWholeWords", "match_whole_words")))
    raw_scan_depth = _lookup(raw, ext, ("scanDepth", "scan_depth"))
    scan_depth = None if raw_scan_depth is None else min(MAX_SCAN_DEPTH, max(0, _as_int(raw_scan_depth, global_scan_depth)))

    probability = max(0.0, min(100.0, _as_number(_lookup(raw, ext, ("probability",)), 100.0)))
    raw_use_probability = _lookup(raw, ext, ("useProbability", "use_probability"))
    use_probability = True if raw_use_probability is None else _as_bool(raw_use_probability, True)

    group_labels = _group_labels(_lookup(raw, ext, ("group",)))
    group_override = _as_bool(_lookup(raw, ext, ("groupOverride", "group_override")), False)
    group_weight = max(0.0, _as_number(_lookup(raw, ext, ("groupWeight", "group_weight")), float(DEFAULT_GROUP_WEIGHT)))
    group_scoring = _optional_bool(_lookup(raw, ext, ("useGroupScoring", "use_group_scoring")))

    exclude_recursion = _as_bool(_lookup(raw, ext, ("excludeRecursion", "exclude_recursion")), False)
    prevent_recursion = _as_bool(_lookup(raw, ext, ("preventRecursion", "prevent_recursion")), False)
    delay_until = _parse_delay_level(_lookup(raw, ext, ("delayUntilRecursion", "delay_until_recursion")))
    sticky = max(0, _as_int(_lookup(raw, ext, ("sticky",)), 0))
    cooldown = max(0, _as_int(_lookup(raw, ext, ("cooldown",)), 0))
    delay = max(0, _as_int(_lookup(raw, ext, ("delay",)), 0))
    ignore_budget = _as_bool(_lookup(raw, ext, ("ignoreBudget", "ignore_budget")), False)
    outlet_name = _as_text(_lookup(raw, ext, ("outletName", "outlet_name"))).strip()

    strategy = _as_text(_lookup(raw, ext, ("strategy",)) or "").strip().lower()
    disabled = (
        raw.get("disable") is True or raw.get("disabled") is True
        or _as_bool(raw.get("enabled"), True) is False or raw.get("enabled") == 0
        or strategy in {"禁用", "disabled", "disable", "off", "never"}
    )
    if isinstance(raw.get("disable"), str) and _as_bool(raw.get("disable"), False):
        disabled = True
    if isinstance(raw.get("disable"), (int, float)) and not isinstance(raw.get("disable"), bool) and raw.get("disable") != 0:
        disabled = True
    constant = _as_bool(_lookup(raw, ext, ("constant", "alwaysActive", "always_active")), False) or strategy in {"常驻", "constant", "always"}

    match_fields = tuple(field_name for field_name, aliases in _MATCH_FLAG_ALIASES.items()
                         if _as_bool(_lookup(raw, ext, aliases), False))

    return _EntrySpec(
        raw=raw, index=index, key=key, id=entry_id, uid=uid, title=title, content=content,
        fingerprint=_fingerprint(raw), enabled=not disabled, constant=constant, order=order,
        position=position, depth=depth, role=role, primary=primary, secondary=secondary,
        selective=selective, selective_logic=selective_logic, use_regex=use_regex,
        case_sensitive=case_sensitive, match_whole_words=whole_words, scan_depth=scan_depth,
        probability=probability, use_probability=use_probability, group_labels=group_labels,
        group_override=group_override, group_weight=group_weight, group_scoring=group_scoring,
        exclude_recursion=exclude_recursion, prevent_recursion=prevent_recursion,
        delay_until_recursion=delay_until, sticky=sticky, cooldown=cooldown, delay=delay,
        ignore_budget=ignore_budget, outlet_name=outlet_name, match_fields=match_fields,
        invalid_regex_keys=invalid, regex_keys_over_limit=over_limit,
    )


def _first_text(mapping: Mapping[str, Any], names: tuple[str, ...]) -> str:
    for name in names:
        value = mapping.get(name)
        if value is not None and _as_text(value).strip():
            return _as_text(value)
    return ""


class _ScanBuffer:
    """ST-style depth buffer: newest-first chat lines plus opt-in context."""

    def __init__(self, lines: list[str], scan_depth: int, global_values: Mapping[str, str]):
        self.lines = lines
        self.scan_depth = scan_depth
        self.global_values = dict(global_values)
        self.recursive_chunks: list[str] = []
        self._base: dict[int, str] = {}
        self._text: dict[int, str] = {}

    def _base_text(self, depth: int) -> str:
        if depth not in self._base:
            selected = self.lines[:depth]
            self._base[depth] = "\x01" + _JOINER.join(selected) if selected else "\x01"
        return self._base[depth]

    def add_recursion(self, chunk: str) -> None:
        if chunk:
            self.recursive_chunks.append(chunk)
            self._text.clear()

    def text_for(self, spec: _EntrySpec) -> str:
        if spec.index in self._text:
            return self._text[spec.index]
        depth = spec.scan_depth if spec.scan_depth is not None else self.scan_depth
        if depth <= 0:
            text = ""
        else:
            text = self._base_text(depth)
            for field_name in spec.match_fields:
                value = self.global_values.get(field_name, "")
                if value:
                    text += _JOINER + value
            if self.recursive_chunks:
                text += _JOINER + _JOINER.join(self.recursive_chunks)
        self._text[spec.index] = text
        return text


# ---------------------------------------------------------------------------
# Timed effects (sticky / cooldown / stateless delay threshold)
# ---------------------------------------------------------------------------
def _new_state() -> dict[str, Any]:
    return {"version": STATE_VERSION, "now": 0, "sticky": {}, "cooldown": {}}


def _load_state(state: Any) -> dict[str, Any]:
    result = _new_state()
    if not isinstance(state, Mapping):
        return result
    for kind in ("sticky", "cooldown"):
        effects = state.get(kind)
        if not isinstance(effects, Mapping):
            continue
        for key, effect in effects.items():
            if not isinstance(key, str) or not isinstance(effect, Mapping):
                continue
            start, end = effect.get("start"), effect.get("end")
            if isinstance(start, bool) or isinstance(end, bool) or not isinstance(start, (int, float)) or not isinstance(end, (int, float)):
                continue
            if not (math.isfinite(start) and math.isfinite(end)):
                continue
            result[kind][key] = {
                "hash": _as_text(effect.get("hash")),
                "start": start, "end": end, "protected": bool(effect.get("protected", False)),
            }
    return result


def _advance_timed_effects(state: dict[str, Any], specs_by_key: Mapping[str, _EntrySpec], now: int) -> tuple[set[str], set[str]]:
    """Mirror WorldInfoTimedEffects.checkTimedEffects on our JSON state."""
    sticky_active: set[str] = set()
    cooldown_active: set[str] = set()
    sticky_meta: dict[str, Any] = state["sticky"]
    cooldown_meta: dict[str, Any] = state["cooldown"]

    for key, effect in list(sticky_meta.items()):
        spec = specs_by_key.get(key)
        if spec is not None:
            if effect["hash"] != spec.fingerprint or spec.sticky <= 0:
                del sticky_meta[key]
                continue
        # Unprotected effects require the clock to advance past their start.
        if now <= effect["start"] and not effect["protected"]:
            del sticky_meta[key]
            continue
        if spec is None:
            if now >= effect["end"]:
                del sticky_meta[key]
            continue
        if now >= effect["end"]:
            del sticky_meta[key]
            if spec.cooldown > 0:
                # Sticky ended: cooldown starts at observation time and is
                # protected from the same-clock cleanup in upstream.
                cooldown_meta[key] = {
                    "hash": effect["hash"], "start": now, "end": now + spec.cooldown, "protected": True,
                }
                cooldown_active.add(key)
            continue
        sticky_active.add(key)

    for key, effect in list(cooldown_meta.items()):
        spec = specs_by_key.get(key)
        if spec is not None:
            if effect["hash"] != spec.fingerprint or spec.cooldown <= 0:
                del cooldown_meta[key]
                continue
        if now <= effect["start"] and not effect["protected"]:
            del cooldown_meta[key]
            continue
        if spec is None:
            if now >= effect["end"]:
                del cooldown_meta[key]
            continue
        if now >= effect["end"]:
            del cooldown_meta[key]
            continue
        cooldown_active.add(key)
    return sticky_active, cooldown_active


# ---------------------------------------------------------------------------
# Activation
# ---------------------------------------------------------------------------
@dataclass
class _Candidate:
    spec: _EntrySpec
    reason: str
    alive: bool = True


def _mark_timed_effects(spec: _EntrySpec, now: int, state: dict[str, Any]) -> None:
    # Existing effects are deliberately not refreshed by repeat activations.
    if spec.sticky > 0 and spec.key not in state["sticky"]:
        state["sticky"][spec.key] = {
            "hash": spec.fingerprint, "start": now, "end": now + spec.sticky, "protected": False,
        }
    if spec.cooldown > 0 and spec.key not in state["cooldown"]:
        state["cooldown"][spec.key] = {
            "hash": spec.fingerprint, "start": now, "end": now + spec.cooldown, "protected": False,
        }


def _score_entry(spec: _EntrySpec, buffer: _ScanBuffer, case_sensitive: bool, whole_words: bool) -> int:
    if not spec.primary:
        return 0
    text = buffer.text_for(spec)
    primary_score = sum(1 for token in spec.primary if _key_matches(token, text, spec, case_sensitive, whole_words))
    secondary_score = sum(1 for token in spec.secondary if _key_matches(token, text, spec, case_sensitive, whole_words))
    if spec.secondary:
        if spec.selective_logic == 0:  # AND_ANY
            return primary_score + secondary_score
        if spec.selective_logic == 3:  # AND_ALL adds only when every secondary matched
            return primary_score + secondary_score if secondary_score == len(spec.secondary) else primary_score
    return primary_score


def _filter_inclusion_groups(
    candidates: list[_Candidate], selected_specs: list[_EntrySpec], buffer: _ScanBuffer, *,
    sticky_active: set[str], global_case: bool, global_words: bool, global_group_scoring: bool,
    rng: Any, outcome: dict[int, str],
) -> None:
    groups: dict[str, list[_Candidate]] = {}
    for candidate in candidates:
        for label in candidate.spec.group_labels:
            groups.setdefault(label, []).append(candidate)
    if not groups:
        return

    sticky_groups: set[str] = set()
    for label, members in groups.items():
        sticky_members = [c for c in members if c.spec.key in sticky_active]
        if sticky_members:
            sticky_groups.add(label)
            for candidate in members:
                if candidate not in sticky_members:
                    candidate.alive = False
        for candidate in members:
            if not candidate.alive:
                outcome[candidate.spec.index] = "group_loser"

    selected_groups = {label for spec in selected_specs for label in spec.group_labels}
    for label, members in groups.items():
        alive = [c for c in members if c.alive]
        if not alive or label in sticky_groups:
            continue
        if label in selected_groups:
            for candidate in alive:
                candidate.alive = False
            continue
        if len(alive) <= 1:
            continue
        if global_group_scoring or any(c.spec.group_scoring is True for c in alive):
            scores = {id(c): _score_entry(c.spec, buffer, global_case, global_words) for c in alive}
            max_score = max(scores.values())
            for candidate in alive:
                scored = candidate.spec.group_scoring if candidate.spec.group_scoring is not None else global_group_scoring
                if scored and scores[id(candidate)] < max_score:
                    candidate.alive = False
            alive = [c for c in alive if c.alive]
            if len(alive) <= 1:
                continue
        overrides = [c for c in alive if c.spec.group_override]
        if overrides:
            winner = sorted(overrides, key=lambda c: (-c.spec.order, c.spec.index))[0]
        else:
            total_weight = sum(c.spec.group_weight for c in alive)
            if total_weight <= 0:
                winner = alive[0]
            else:
                roll = rng.random() * total_weight
                cumulative = 0.0
                winner = None
                for candidate in alive:
                    cumulative += candidate.spec.group_weight
                    if roll <= cumulative:
                        winner = candidate
                        break
                if winner is None:
                    # Only reachable for a nonstandard rng returning exactly 1.
                    winner = alive[-1]
        winner_groups = set(winner.spec.group_labels)
        for candidate in alive:
            if candidate is winner:
                continue
            if label in candidate.spec.group_labels or winner_groups.intersection(candidate.spec.group_labels):
                candidate.alive = False
    for candidate in candidates:
        if not candidate.alive:
            outcome[candidate.spec.index] = "group_loser"


def activate_world_entries(
    entries: Any,
    messages: Any = (),
    *,
    char: Any = None,
    persona: Any = None,
    scan_depth: int = 4,
    budget: float | None = None,
    rng: Any = None,
    token_counter: Callable[[str], int | float] | None = None,
    now: int = 0,
    state: Mapping[str, Any] | None = None,
    recursive: bool = True,
    max_recursion_steps: int = 0,
    case_sensitive: bool = False,
    match_whole_words: bool = False,
    use_group_scoring: bool = False,
    include_names: bool | None = None,
) -> ActivationResult:
    """Activate worldbook entries for one generation; see the module docstring."""
    if isinstance(now, bool) or not isinstance(now, (int, float)) or not math.isfinite(now) or now < 0 or int(now) != now:
        raise ValueError("now must be a nonnegative finite integer clock value")
    now_i = int(now)
    global_depth = min(MAX_SCAN_DEPTH, max(0, _as_int(scan_depth, 4)))
    global_case = _as_bool(case_sensitive, False)
    global_words = _as_bool(match_whole_words, False)
    global_group_scoring = _as_bool(use_group_scoring, False)
    if isinstance(budget, bool):
        raise ValueError("budget must be None or a nonnegative number")
    if budget is not None:
        try:
            budget_value = float(budget)
        except (TypeError, ValueError, OverflowError) as exc:
            raise ValueError("budget must be None or a nonnegative number") from exc
        if math.isnan(budget_value) or budget_value < 0:
            raise ValueError("budget must be None or a nonnegative number")
        if math.isinf(budget_value):
            budget_value = None
    else:
        budget_value = None

    raw_entries: list[tuple[Mapping[str, Any], str | None]] = []
    if isinstance(entries, Mapping):
        inner = entries.get("entries") if "entries" in entries else entries
        if isinstance(inner, Mapping):
            raw_entries = [(v, str(k)) for k, v in inner.items() if isinstance(v, Mapping)]
        elif isinstance(inner, (list, tuple)):
            raw_entries = [(v, None) for v in inner if isinstance(v, Mapping)]
    elif isinstance(entries, (list, tuple)):
        raw_entries = [(v, None) for v in entries if isinstance(v, Mapping)]
    elif entries is not None:
        raw_entries = [(v, None) for v in entries if isinstance(v, Mapping)]

    char_name, user_name, char_map, persona_map = _names_from(char, persona)
    specs: list[_EntrySpec] = []
    for index, (raw, fallback) in enumerate(raw_entries):
        specs.append(_normalize_entry(raw, index, fallback, char_name=char_name, user_name=user_name,
                                      global_scan_depth=global_depth, global_case=global_case,
                                      global_words=global_words))
    specs_by_key: dict[str, _EntrySpec] = {}
    for spec in specs:
        if spec.key in specs_by_key:
            raise ValueError(f"duplicate worldbook entry identity: {spec.key!r}")
        specs_by_key[spec.key] = spec

    # Optional global scan data. Only fields explicitly opted into per entry
    # are appended to that entry's scan text.
    global_values: dict[str, str] = {}
    if char_map:
        global_values["characterDescription"] = _render_params(_first_text(char_map, ("description", "characterDescription", "character_description")), char_name, user_name)
        global_values["characterPersonality"] = _render_params(_first_text(char_map, ("personality", "characterPersonality", "character_personality")), char_name, user_name)
        global_values["characterDepthPrompt"] = _render_params(_first_text(char_map, ("characterDepthPrompt", "character_depth_prompt", "depthPrompt", "depth_prompt")), char_name, user_name)
        global_values["scenario"] = _render_params(_first_text(char_map, ("scenario",)), char_name, user_name)
        global_values["creatorNotes"] = _render_params(_first_text(char_map, ("creatorNotes", "creator_notes")), char_name, user_name)
    if persona_map:
        global_values["personaDescription"] = _render_params(_first_text(persona_map, ("description", "personaDescription", "persona_description")), char_name, user_name)

    names_enabled = bool(char_name or user_name) if include_names is None else _as_bool(include_names, False)
    lines = _message_texts(messages, char_name, user_name, names_enabled)
    buffer = _ScanBuffer(lines, global_depth, global_values)

    next_state = _load_state(state)
    next_state["now"] = now_i
    sticky_active, cooldown_active = _advance_timed_effects(next_state, specs_by_key, now_i)

    generator = rng if rng is not None else random.Random()
    outcome: dict[int, str] = {}
    selected_by_key: dict[str, ActivatedEntry] = {}
    failed_probability: set[str] = set()
    sorted_specs = sorted(specs, key=lambda s: (-s.order, s.index))
    delay_levels = sorted({s.delay_until_recursion for s in specs if s.delay_until_recursion > 0})
    current_delay_level = delay_levels.pop(0) if delay_levels and recursive else 0
    if not recursive:
        delay_levels.clear()
    user_limit = max(0, _as_int(max_recursion_steps, 0))
    hard_limit = MAX_SCAN_SWEEPS if user_limit == 0 else min(user_limit, MAX_SCAN_SWEEPS)
    budget_used = 0
    overflowed = False
    sweeps = 0
    limit_hit = False
    scan_state = "initial"

    def count_tokens(text: str) -> int:
        if token_counter is None:
            return (len(text) + 3) // 4 if text else 0
        value = token_counter(text)
        try:
            number = float(value)
        except (TypeError, ValueError, OverflowError) as exc:
            raise ValueError("token_counter must return a nonnegative finite number") from exc
        if isinstance(value, bool) or not math.isfinite(number) or number < 0:
            raise ValueError("token_counter must return a nonnegative finite number")
        return int(number)

    while True:
        if sweeps >= hard_limit:
            limit_hit = True
            break
        sweeps += 1
        candidates: list[_Candidate] = []

        for spec in sorted_specs:
            if spec.key in selected_by_key or spec.key in failed_probability:
                continue
            if not spec.enabled:
                outcome[spec.index] = "disabled"
                continue
            key = spec.key
            is_sticky = key in sticky_active
            is_cooldown = key in cooldown_active
            is_delay = spec.delay > 0 and now_i < spec.delay
            if is_delay:
                outcome[spec.index] = "delay"
                continue
            if is_cooldown and not is_sticky:
                outcome[spec.index] = "cooldown"
                continue
            if scan_state != "recursion" and spec.delay_until_recursion > 0 and not is_sticky:
                outcome[spec.index] = "delay_until_recursion"
                continue
            if scan_state == "recursion" and spec.delay_until_recursion > 0 and spec.delay_until_recursion > current_delay_level and not is_sticky:
                outcome[spec.index] = "delay_until_recursion"
                continue
            if scan_state == "recursion" and recursive and spec.exclude_recursion and not is_sticky:
                outcome[spec.index] = "exclude_recursion"
                continue

            if spec.constant:
                candidates.append(_Candidate(spec, "constant"))
                continue
            if is_sticky:
                candidates.append(_Candidate(spec, "sticky"))
                continue
            if not spec.primary:
                outcome[spec.index] = "invalid_regex" if spec.invalid_regex_keys > 0 else "no_keys"
                continue
            text = buffer.text_for(spec)
            entry_case = spec.case_sensitive if spec.case_sensitive is not None else global_case
            entry_words = spec.match_whole_words if spec.match_whole_words is not None else global_words
            if not any(_key_matches(token, text, spec, entry_case, entry_words) for token in spec.primary):
                outcome[spec.index] = "not_triggered"
                continue
            if spec.selective and spec.secondary:
                secondary_hits = [_key_matches(token, text, spec, entry_case, entry_words) for token in spec.secondary]
                if not _secondary_passes(secondary_hits, spec.selective_logic):
                    outcome[spec.index] = "secondary_not_matched"
                    continue
            candidates.append(_Candidate(spec, "keyword"))

        # ST stable-sorts candidates to put active sticky entries first.
        candidates.sort(key=lambda c: 0 if c.spec.key in sticky_active else 1)
        _filter_inclusion_groups(
            candidates, [specs_by_key[key] for key in selected_by_key], buffer, sticky_active=sticky_active,
            global_case=global_case, global_words=global_words, global_group_scoring=global_group_scoring,
            rng=generator, outcome=outcome,
        )

        accepted: list[ActivatedEntry] = []
        for candidate in candidates:
            if not candidate.alive:
                continue
            spec = candidate.spec
            if overflowed and not spec.ignore_budget:
                outcome[spec.index] = "budget"
                continue
            if spec.use_probability and spec.probability < 100 and spec.key not in sticky_active:
                if spec.probability <= 0:
                    failed_probability.add(spec.key)
                    outcome[spec.index] = "probability"
                    continue
                roll = generator.random() * 100.0
                if not roll <= spec.probability:
                    failed_probability.add(spec.key)
                    outcome[spec.index] = "probability"
                    continue
            content = spec.content
            if not content.strip():
                outcome[spec.index] = "empty_content"
                continue
            cost = count_tokens(content)
            if budget_value is not None and not spec.ignore_budget and not overflowed:
                if budget_used + cost >= budget_value:
                    overflowed = True
                    outcome[spec.index] = "budget"
                    continue
            budget_used += cost
            activated = ActivatedEntry(
                key=spec.key, id=spec.id, uid=spec.uid, index=spec.index, title=spec.title,
                content=content, reasons=(candidate.reason,),
                via="recursion" if scan_state == "recursion" else "initial",
                position=spec.position, position_name=POSITION_NAMES[spec.position],
                depth=spec.depth, role=spec.role, role_name=ROLE_NAMES[spec.role],
                order=spec.order, tokens=cost, group=", ".join(spec.group_labels),
                outlet_name=spec.outlet_name, raw=spec.raw,
            )
            selected_by_key[spec.key] = activated
            outcome.pop(spec.index, None)
            accepted.append(activated)

        next_scan_state = "none"
        if overflowed:
            next_scan_state = "none"
        elif recursive and any(not specs_by_key[item.key].prevent_recursion for item in accepted):
            next_scan_state = "recursion"
        elif recursive and delay_levels:
            next_scan_state = "recursion"
            current_delay_level = delay_levels.pop(0)

        if next_scan_state == "none":
            break
        recursion_chunk = "\n".join(item.content for item in accepted if not specs_by_key[item.key].prevent_recursion)
        if recursion_chunk:
            buffer.add_recursion(recursion_chunk)
        scan_state = "recursion"

    selected = sorted(selected_by_key.values(), key=lambda e: (e.order, e.index))
    # Apply timed effects only to entries actually selected in this call.
    for entry in selected:
        _mark_timed_effects(specs_by_key[entry.key], now_i, next_state)
    skipped_counter = Counter(outcome.get(spec.index, "not_triggered") for spec in specs if spec.key not in selected_by_key)
    skipped = {reason: count for reason, count in skipped_counter.items() if count}
    invalid_regex_keys = sum(spec.invalid_regex_keys for spec in specs)
    regex_keys_over_limit = sum(spec.regex_keys_over_limit for spec in specs)
    stats = {
        "total_entries": len(specs), "selected_entries": len(selected), "skipped_entries": sum(skipped.values()),
        "sweeps": sweeps, "recursion_enabled": bool(recursive), "limit_hit": limit_hit,
        "hard_cap_hit": bool(limit_hit and sweeps >= MAX_SCAN_SWEEPS),
        "user_limit_hit": bool(limit_hit and user_limit > 0),
        "budget": budget_value, "budget_used": budget_used, "budget_overflowed": overflowed,
        "invalid_regex_keys": invalid_regex_keys, "regex_keys_over_limit": regex_keys_over_limit,
        "probabilistic_skips": len(failed_probability),
    }
    return ActivationResult(selected=selected, skipped=skipped, next_state=next_state, stats=stats)
