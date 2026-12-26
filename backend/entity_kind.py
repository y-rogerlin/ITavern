"""Core worldbook entry classification shared by the base product and the stage plugin."""
from __future__ import annotations

import re
from typing import Any

_ENTITY_CHARACTER = {"character", "actor", "person", "npc", "人物", "角色", "人物/角色", "人物角色", "人物·角色", "人物 · 角色"}
_ENTITY_OTHER = {"other", "non_character", "noncharacter", "非角色", "其他", "其他设定", "非人物"}
_ACTOR_TITLE_RE = re.compile(r"^(人物|角色|NPC)(?:[｜|¦:：·・\-—]|$)", re.IGNORECASE)
_ACTOR_GENERIC_TITLES = {"角色档案", "角色设定", "角色卡", "人物档案", "人物设定", "人物志", "角色志", "角色资料", "人物资料"}


def normalize_entity_kind(value: Any) -> str:
    raw = str(value or "").strip().lower()
    if raw in _ENTITY_CHARACTER:
        return "character"
    if raw in _ENTITY_OTHER:
        return "other"
    return ""


def classify_world_entry(title: Any, content: Any, entity_kind: Any = None) -> bool:
    kind = normalize_entity_kind(entity_kind)
    if kind:
        return kind == "character"
    title_text = re.sub(r"\s+", "", str(title or ""))
    if _ACTOR_TITLE_RE.match(title_text) or title_text in _ACTOR_GENERIC_TITLES:
        return True
    body = str(content or "").lstrip()
    if re.match(r"^(角色|人物|NPC)[：:]", body, re.IGNORECASE):
        return True
    return bool(re.match(r"^<[^>\n]{1,40}>", body) and re.search(r"(?m)^(?:姓名|角色|身份)[：:]", body[:900]))
