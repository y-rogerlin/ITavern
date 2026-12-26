"""Stage cast registry: opted-in actors, isolated worldbook sources, on-demand card lookup and per-actor routes."""
from __future__ import annotations

import hashlib
import html
import json
import re
from contextlib import closing
from html.parser import HTMLParser
from typing import Any

from ..database.connection import connect, new_id, now_iso, transaction
from ..entity_kind import _ACTOR_GENERIC_TITLES, classify_world_entry, normalize_entity_kind
from .contracts import normalize_stage_config

CARD = "card"
WORLDBOOK = "worldbook"
MANUAL = "manual"


def _actor_tone(seed: str) -> str:
    tones = ("paper", "plum", "teal", "amber")
    return tones[int(hashlib.sha256(seed.encode("utf-8")).hexdigest()[:2], 16) % len(tones)]


def _clean_text(value: Any, limit: int) -> str:
    text = re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]", "", str(value or "")).replace("\r\n", "\n").strip()
    return text[:limit]


def plain_text(value: Any, limit: int = 240) -> str:
    raw = str(value or "")
    raw = re.sub(r"<(script|style)\b[^>]*>.*?</\1>", " ", raw, flags=re.IGNORECASE | re.DOTALL)
    raw = re.sub(r"<br\s*/?>|</(?:p|div|li|tr|h[1-6])>", " ", raw, flags=re.IGNORECASE)
    raw = re.sub(r"<[^>]*>", " ", raw)
    raw = html.unescape(raw)
    raw = re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]", " ", raw)
    return re.sub(r"\s+", " ", raw).strip()[:limit]


_STORY_IGNORE_TAGS = frozenset({"script", "style", "head"})
_STORY_HEAD_TAGS = frozenset({"title", "base", "link", "meta", "style", "script", "noscript", "template"})
_STORY_BLOCK_TAGS = frozenset({
    "br", "p", "div", "li", "ul", "ol", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "hr", "tr", "td", "th",
    "pre", "table", "thead", "tbody", "tfoot", "section", "article", "header", "footer", "aside", "nav", "main",
    "figure", "figcaption", "dl", "dt", "dd", "address", "form", "fieldset",
})


class _StoryTextParser(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.parts: list[str] = []
        self._skip = {"head": 0, "script": 0, "style": 0}

    def _suppressed(self) -> bool:
        return any(self._skip.values())

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        tag = tag.lower()
        if tag in _STORY_IGNORE_TAGS:
            self._skip[tag] += 1
            return
        if self._suppressed():
            if self._skip["head"] and tag not in _STORY_HEAD_TAGS:
                # Tolerate a missing </head>: body content starts a new section.
                self._skip["head"] = 0
                if self._skip["script"] or self._skip["style"]:
                    return
            else:
                return
        if tag in _STORY_BLOCK_TAGS:
            self.parts.append("\n")

    def handle_startendtag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag.lower() in _STORY_IGNORE_TAGS:
            return
        self.handle_starttag(tag, attrs)

    def handle_endtag(self, tag: str) -> None:
        tag = tag.lower()
        if tag in _STORY_IGNORE_TAGS:
            if self._skip[tag]:
                self._skip[tag] -= 1
            return
        if self._suppressed() or tag in ("br", "hr"):
            return
        if tag in _STORY_BLOCK_TAGS:
            self.parts.append("\n")

    def handle_data(self, data: str) -> None:
        if not self._suppressed():
            self.parts.append(data)


def plain_story_text(value: Any, limit: int = 6000) -> str:
    """Extract readable story text from HTML first messages without leaking tags, CSS or scripts."""
    parser = _StoryTextParser()
    parser.feed(str(value or ""))
    parser.close()
    text = "".join(parser.parts).replace("\r\n", "\n").replace("\r", "\n").replace("\xa0", " ")
    text = re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]", "", text)
    text = "\n".join(line.rstrip() for line in text.split("\n")).strip()
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text[:max(0, int(limit))].rstrip()


def _summary(value: Any, limit: int = 140) -> str:
    return plain_text(value, limit)


def _worldbook_name(title: Any, content: Any) -> str:
    title_text = _clean_text(title, 120)
    match = re.match(r"^(?:人物|角色|NPC)\s*[｜|¦:：·・\-—]\s*(.+)$", title_text, re.IGNORECASE)
    if match and match.group(1).strip():
        return match.group(1).strip()[:80]
    if title_text in _ACTOR_GENERIC_TITLES or not title_text:
        body = _clean_text(content, 800)
        match = re.search(r"(?:角色|姓名)[：:]\s*([^\n，,。；;（(]{1,24})", body)
        if match and match.group(1).strip():
            return match.group(1).strip()
    return (title_text or "未命名角色")[:80]


def _source_label(source: Any) -> str:
    data = source if isinstance(source, dict) else {}
    return str(data.get("format") or data.get("file") or "角色卡")[:80]


def _is_eligible_entry(entry: dict[str, Any]) -> bool:
    return bool(entry.get("enabled")) and str(entry.get("strategy") or "").strip() != "禁用" and bool(entry.get("isCharacter") or classify_world_entry(entry.get("title"), entry.get("content"), entry.get("entityKind")))


class StageCastService:
    def __init__(self, repo):
        self.repo = repo
        self.db_path = repo.db_path

    # ---------- profile persistence ----------
    def _profiles(self) -> dict[str, dict[str, Any]]:
        with closing(connect(self.db_path)) as conn:
            tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()}
            if "stage_cast_profiles" not in tables:
                return {}
            rows = conn.execute("SELECT * FROM stage_cast_profiles").fetchall()
        return {r["id"]: dict(r) for r in rows}

    def _upsert_profile(self, actor_id: str, kind: str, *, source_id: str = "", config_id: Any = ..., enabled: Any = ..., manual: Any = ...) -> None:
        now = now_iso()
        with closing(connect(self.db_path)) as conn:
            with transaction(conn):
                row = conn.execute("SELECT * FROM stage_cast_profiles WHERE id=?", (actor_id,)).fetchone()
                if row is None:
                    conn.execute(
                        "INSERT INTO stage_cast_profiles(id,source_kind,source_id,config_id,enabled,manual_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)",
                        (
                            actor_id, kind, source_id or actor_id, None if config_id is ... else config_id,
                            1 if (enabled is ... or bool(enabled)) else 0, "{}" if manual is ... else json.dumps(manual, ensure_ascii=False), now, now,
                        ),
                    )
                    return
                updates: dict[str, Any] = {"updated_at": now}
                if config_id is not ...:
                    updates["config_id"] = config_id or None
                if enabled is not ...:
                    updates["enabled"] = 1 if enabled else 0
                if manual is not ...:
                    updates["manual_json"] = json.dumps(manual, ensure_ascii=False)
                conn.execute(f"UPDATE stage_cast_profiles SET {','.join(f'{k}=?' for k in updates)} WHERE id=?", [*updates.values(), actor_id])

    def _chat_config(self, config_id: Any) -> str | None:
        cid = str(config_id or "").strip()[:120] or None
        if cid is None:
            return None
        info = self.repo.get_config(cid)
        if not info or not info.get("valid") or info.get("kind") != "chat" or not info.get("resolved"):
            raise ValueError("角色模型必须是已保存且有效的对话配置（模型＋预设）。")
        return cid

    # ---------- compact row adapters / active roster ----------
    def _active_card_rows(self) -> list[dict[str, Any]]:
        with closing(connect(self.db_path)) as conn:
            cols = {r[1] for r in conn.execute("PRAGMA table_info(characters)").fetchall()}
            if "stage_actor" not in cols:
                return []
            rows = conn.execute("SELECT id,name,glyph,tone,substr(description,1,1600) AS description,substr(personality,1,600) AS personality,substr(preview_text,1,1200) AS preview_text,substr(first_mes,1,1600) AS first_mes,tags,source_json,stage_actor FROM characters WHERE stage_actor=1 ORDER BY favorite DESC, updated_at DESC, name COLLATE NOCASE").fetchall()
        out = []
        for r in rows:
            try: tags = json.loads(r["tags"] or "[]")
            except Exception: tags = []
            try: source = json.loads(r["source_json"] or "{}")
            except Exception: source = {}
            out.append({"id": r["id"], "name": r["name"], "glyph": r["glyph"] or (r["name"] or "角")[:1], "tone": r["tone"] or "paper", "description": r["description"] or "", "personality": r["personality"] or "", "previewText": r["preview_text"] or "", "firstMes": r["first_mes"] or "", "tags": tags if isinstance(tags, list) else [], "source": source if isinstance(source, dict) else {}, "stageActor": True})
        return out

    def _card_actor(self, char: dict[str, Any], profile: dict[str, Any] | None = None) -> dict[str, Any]:
        config_id = (profile or {}).get("config_id") or None
        return {
            "id": char["id"], "kind": CARD, "sourceId": char["id"], "name": char.get("name") or "未命名角色",
            "glyph": char.get("glyph") or (char.get("name") or "角")[:1], "tone": char.get("tone") or "paper",
            "sourceLabel": _source_label(char.get("source")), "summary": _summary(char.get("description") or char.get("previewText") or char.get("personality") or "角色卡未填写简介"),
            "enabled": True, "configId": config_id, "primaryWorldTree": False, "firstMesPreview": _summary(char.get("firstMes") or "", 80), "tags": list(char.get("tags") or []),
        }

    def _worldbook_actor(self, book: dict[str, Any], entry: dict[str, Any], profile: dict[str, Any] | None = None) -> dict[str, Any]:
        actor_id = "wb-" + str(entry["id"])
        content = _clean_text(entry.get("content"), 12000)
        name = _worldbook_name(entry.get("title"), content)
        return {
            "id": actor_id, "kind": WORLDBOOK, "sourceId": entry["id"], "bookId": book["id"], "entryId": entry["id"], "bookName": book.get("name") or "",
            "name": name, "glyph": name[:1] or "角", "tone": _actor_tone(actor_id), "sourceLabel": str(book.get("name") or "世界书")[:100],
            "summary": _summary(content), "enabled": bool(profile and profile.get("source_kind") == WORLDBOOK and profile.get("enabled")),
            "configId": (profile or {}).get("config_id") or None, "primaryWorldTree": False, "firstMes": "", "tags": ["世界书人物"], "content": content,
        }

    def _manual_actor(self, profile: dict[str, Any]) -> dict[str, Any]:
        try: data = json.loads(profile.get("manual_json") or "{}")
        except Exception: data = {}
        if not isinstance(data, dict): data = {}
        name = str(data.get("name") or "未命名角色")[:80] or "未命名角色"
        return {
            "id": profile["id"], "kind": MANUAL, "sourceId": profile["id"], "name": name, "glyph": name[:1] or "角", "tone": _actor_tone(profile["id"]),
            "sourceLabel": "手动添加", "summary": _summary(data.get("description") or data.get("personality") or "手动创建的演出角色"),
            "enabled": bool(profile.get("enabled")), "configId": profile.get("config_id") or None,
            "primaryWorldTree": False, "firstMes": "", "tags": ["手动角色"], "manual": data,
        }

    def _all_actors(self) -> tuple[list[dict[str, Any]], dict[str, dict[str, Any]]]:
        """Only explicitly active actors. Worldbook candidates are discovered lazily per book and never auto-enrolled."""
        profiles = self._profiles()
        actors: list[dict[str, Any]] = []
        active_cards = self._active_card_rows()
        for char in active_cards:
            actors.append(self._card_actor(char, profiles.get(char["id"])))
        active_wb = {pid for pid, p in profiles.items() if p.get("source_kind") == WORLDBOOK and p.get("enabled")}
        if active_wb:
            for book in self.repo.list_books():
                for entry in book.get("entries") or []:
                    actor_id = "wb-" + str(entry.get("id") or "")
                    if actor_id in active_wb and _is_eligible_entry(entry):
                        actors.append(self._worldbook_actor(book, entry, profiles.get(actor_id)))
        for pid, profile in profiles.items():
            if profile.get("source_kind") == MANUAL and profile.get("enabled"):
                actors.append(self._manual_actor(profile))
        return actors, profiles

    def _candidate_actor(self, actor_id: str, profiles: dict[str, dict[str, Any]]) -> dict[str, Any] | None:
        profile = profiles.get(actor_id)
        if profile and profile.get("source_kind") == MANUAL:
            return self._manual_actor(profile)
        if actor_id.startswith("wb-"):
            entry_id = actor_id[3:]
            for book in self.repo.list_books():
                for entry in book.get("entries") or []:
                    if str(entry.get("id")) == entry_id and _is_eligible_entry(entry):
                        return self._worldbook_actor(book, entry, profile)
        if profile and profile.get("source_kind") == CARD:
            char = self.repo.get_character(actor_id)
            if char and char.get("stageActor"):
                return self._card_actor(char, profile)
        return None

    def _public_actor(self, actor: dict[str, Any]) -> dict[str, Any]:
        return {k: v for k, v in actor.items() if k not in ("content", "manual")}

    def snapshot(self) -> dict[str, Any]:
        actors, _profiles = self._all_actors()
        stage = normalize_stage_config(self.repo.get_settings().get("stage"))
        items = [self._public_actor(a) for a in actors]
        enabled = [a for a in actors if a.get("enabled")]
        return {
            "items": items,
            "defaultConfigId": stage["roleRoutes"]["character"]["configId"],
            "counts": {
                "total": len(items), "enabled": len(enabled), "card": sum(1 for a in items if a["kind"] == CARD),
                "worldbook": sum(1 for a in items if a["kind"] == WORLDBOOK), "manual": sum(1 for a in items if a["kind"] == MANUAL),
                "independentModels": sum(1 for a in enabled if a.get("configId")),
            },
            "policy": {"cardsRequireOptIn": True, "worldbookCharactersLazyOptIn": True, "worldbookDrawersIsolated": True, "primaryCardIsSeparate": True},
        }

    # ---------- lazy catalog: counts, isolated worldbook drawers, single-card lookup ----------
    @staticmethod
    def _book_character_counts(book: dict[str, Any], profiles: dict[str, dict[str, Any]]) -> tuple[int, int]:
        eligible = [e for e in (book.get("entries") or []) if _is_eligible_entry(e)]
        active = sum(1 for e in eligible if (profiles.get("wb-" + str(e["id"])) or {}).get("enabled") and (profiles.get("wb-" + str(e["id"])) or {}).get("source_kind") == WORLDBOOK)
        return len(eligible), active

    def _book_summary(self, book: dict[str, Any], profiles: dict[str, dict[str, Any]]) -> dict[str, Any]:
        character_count, active_count = self._book_character_counts(book, profiles)
        return {
            "id": book["id"], "name": plain_text(book.get("name") or "世界书", 120), "scopeKey": str(book.get("scopeKey") or "global")[:24],
            "linkedCharId": book.get("linkedCharId") or None, "characterCount": character_count, "activeCount": active_count,
        }

    def sources(self) -> dict[str, Any]:
        profiles = self._profiles()
        with closing(connect(self.db_path)) as conn:
            row = conn.execute("SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN stage_actor=1 THEN 1 ELSE 0 END),0) AS active FROM characters").fetchone()
        card_total, card_active = int(row["total"]), int(row["active"])
        books = []
        for book in self.repo.list_books():
            character_count, active = self._book_character_counts(book, profiles)
            if not character_count:
                continue
            books.append(self._book_summary(book, profiles))
        books.sort(key=lambda b: (-b["characterCount"], b["name"]))
        manual = sum(1 for p in profiles.values() if p.get("source_kind") == MANUAL and p.get("enabled"))
        return {
            "cards": {"total": card_total, "active": card_active, "requiresQuery": True},
            "worldbooks": books, "worldbookCharacterTotal": sum(b["characterCount"] for b in books),
            "worldbookActiveTotal": sum(b["activeCount"] for b in books), "manual": {"active": manual},
        }

    def list_worldbook_characters(self, book_id: str, query: str = "", offset: int = 0, limit: int = 12) -> dict[str, Any]:
        book = self.repo.get_book(book_id)
        if not book:
            raise KeyError("worldbook not found")
        profiles = self._profiles()
        q = str(query or "").strip().lower()[:80]
        all_candidates = []
        for entry in book.get("entries") or []:
            if not _is_eligible_entry(entry): continue
            content = _clean_text(entry.get("content"), 12000)
            name = _worldbook_name(entry.get("title"), content)
            if q and q not in name.lower() and q not in str(entry.get("title") or "").lower() and q not in " ".join(str(k) for k in (entry.get("keywords") or [])).lower():
                continue
            actor_id = "wb-" + str(entry["id"]); profile = profiles.get(actor_id)
            active = bool(profile and profile.get("source_kind") == WORLDBOOK and profile.get("enabled"))
            all_candidates.append({"id": actor_id, "kind": WORLDBOOK, "sourceId": entry["id"], "bookId": book["id"], "bookName": book.get("name") or "", "name": name, "glyph": name[:1] or "角", "tone": _actor_tone(actor_id), "enabled": active, "configId": (profile or {}).get("config_id") or None, "teaser": plain_text(content, 56)})
        offset = max(0, int(offset)); limit = max(1, min(50, int(limit)))
        page = all_candidates[offset:offset + limit]
        return {"bookId": book["id"], "bookName": book.get("name") or "", "items": page, "total": len(all_candidates), "matched": len(all_candidates), "offset": offset, "limit": limit, "hasMore": offset + len(page) < len(all_candidates)}

    def search_cards(self, query: str = "", limit: int = 5) -> dict[str, Any]:
        q = str(query or "").strip()[:80]
        limit = max(1, min(20, int(limit)))
        if not q:
            return {"items": [], "query": "", "limit": limit, "requiresQuery": True}
        escaped = q.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
        pattern = "%" + escaped + "%"
        prefix = escaped + "%"
        sql = "SELECT id,name,glyph,tone,author,source_json,stage_actor FROM characters WHERE lower(name) LIKE ? ESCAPE '\\' OR lower(author) LIKE ? ESCAPE '\\' OR lower(preview_text) LIKE ? ESCAPE '\\' OR lower(coalesce(tags,'[]')) LIKE ? ESCAPE '\\' ORDER BY CASE WHEN lower(name)=? THEN 0 WHEN lower(name) LIKE ? ESCAPE '\\' THEN 1 ELSE 2 END, favorite DESC, updated_at DESC LIMIT ?"
        with closing(connect(self.db_path)) as conn:
            rows = conn.execute(sql, (pattern, pattern, pattern, pattern, escaped.lower(), pattern, limit + 1)).fetchall()
        has_more = len(rows) > limit
        items = []
        for r in rows[:limit]:
            try: source = json.loads(r["source_json"] or "{}")
            except Exception: source = {}
            items.append({"id": r["id"], "name": r["name"], "glyph": r["glyph"] or (r["name"] or "卡")[:1], "tone": r["tone"] or "paper", "author": r["author"] or "", "sourceLabel": _source_label(source), "stageActor": bool(r["stage_actor"])})
        return {"items": items, "query": q, "limit": limit, "returned": len(items), "hasMore": has_more, "requiresQuery": False}

    def card_detail(self, character_id: str) -> dict[str, Any]:
        char = self.repo.get_character(character_id)
        if not char:
            raise KeyError("character not found")
        profiles = self._profiles(); profile = profiles.get(character_id)
        preview = plain_text(char.get("description") or char.get("previewText") or char.get("personality") or "", 260)
        opening = plain_text(char.get("firstMes") or "", 260)
        book_ids = {str(x) for x in (char.get("bookIds") or [])}
        linked_books = [self._book_summary(book, profiles) for book in self.repo.list_books() if book.get("id") in book_ids or book.get("linkedCharId") == char["id"]]
        linked_books.sort(key=lambda b: (b["name"].casefold(), b["id"]))
        return {
            "id": char["id"], "kind": CARD, "name": char.get("name") or "未命名角色", "glyph": char.get("glyph") or "角", "tone": char.get("tone") or "paper",
            "author": char.get("author") or "", "sourceLabel": _source_label(char.get("source")), "tags": list(char.get("tags") or [])[:8],
            "stageActor": bool(char.get("stageActor")), "configId": (profile or {}).get("config_id") or None,
            "previewText": preview, "firstMesText": opening, "firstMesTruncated": len(plain_text(char.get("firstMes") or "", 5000)) > 260,
            "bookCount": len(linked_books), "linkedBooks": linked_books,
        }

    # ---------- mutations ----------
    def update_actor(self, actor_id: str, data: dict[str, Any]) -> dict[str, Any]:
        if not isinstance(data, dict):
            raise ValueError("actor patch must be an object")
        actors, profiles = self._all_actors()
        actor = next((a for a in actors if a["id"] == actor_id), None)
        if not actor:
            actor = self._candidate_actor(actor_id, profiles)
        if not actor:
            raise KeyError("actor not found")
        kind = actor["kind"]; config_given = "configId" in data
        config_id = self._chat_config(data.get("configId")) if config_given else ...
        enabled = bool(data.get("enabled")) if "enabled" in data else ...
        if kind == CARD:
            if enabled is not ...:
                if not self.repo.update_character(actor_id, {"stageActor": enabled}):
                    raise KeyError("character not found")
                if not enabled:
                    return self._public_actor(actor)
            if config_given:
                self._upsert_profile(actor_id, CARD, source_id=actor_id, config_id=config_id)
            return self._public_actor(actor)
        if kind == WORLDBOOK:
            # An isolated worldbook character becomes an actor only when explicitly added here.
            self._upsert_profile(actor_id, WORLDBOOK, source_id=actor.get("entryId") or actor_id, config_id=config_id, enabled=enabled)
            fresh = self._worldbook_actor({"id": actor.get("bookId"), "name": actor.get("sourceLabel") or actor.get("bookName") or ""}, {"id": actor.get("entryId"), "title": actor.get("name"), "content": actor.get("content") or actor.get("summary") or ""}, self._profiles().get(actor_id))
            fresh["name"] = actor.get("name") or fresh.get("name"); fresh["content"] = actor.get("content") or ""
            return self._public_actor(fresh)
        manual = dict(actor.get("manual") or {})
        for key, limit in (("name", 80), ("description", 6000), ("personality", 3000), ("scenario", 3000), ("systemPrompt", 4000)):
            if key in data: manual[key] = _clean_text(data.get(key), limit)
        if "name" in data and not manual.get("name"): raise ValueError("角色名称不能为空")
        self._upsert_profile(actor_id, MANUAL, source_id=actor_id, config_id=config_id, enabled=enabled, manual=manual)
        fresh = self._profiles().get(actor_id) or {"id": actor_id, "enabled": 1, "config_id": actor.get("configId"), "manual_json": json.dumps(manual, ensure_ascii=False)}
        return self._public_actor(self._manual_actor(fresh))

    def set_card_actor(self, character_id: str, enabled: bool, config_id: Any = ...) -> dict[str, Any]:
        char = self.repo.get_character(character_id)
        if not char:
            raise KeyError("character not found")
        self.repo.update_character(character_id, {"stageActor": bool(enabled)})
        if config_id is not ...:
            self._upsert_profile(character_id, CARD, source_id=character_id, config_id=self._chat_config(config_id))
        if not enabled:
            return {"id": character_id, "kind": CARD, "name": char.get("name") or "角色", "enabled": False}
        fresh = self.repo.get_character(character_id) or char
        return self._public_actor(self._card_actor(fresh, self._profiles().get(character_id)))

    def bind_many(self, actor_ids: list[Any], config_id: Any) -> dict[str, Any]:
        cid = self._chat_config(config_id)
        wanted = {str(x) for x in actor_ids}; actors, _profiles = self._all_actors(); changed = 0
        for actor in actors:
            if actor["id"] not in wanted: continue
            if actor["kind"] == CARD:
                self._upsert_profile(actor["id"], CARD, source_id=actor["id"], config_id=cid)
            elif actor["kind"] == WORLDBOOK:
                self._upsert_profile(actor["id"], WORLDBOOK, source_id=actor.get("entryId") or actor["id"], config_id=cid)
            else:
                self._upsert_profile(actor["id"], MANUAL, source_id=actor["id"], config_id=cid)
            changed += 1
        return {"updated": changed, "configId": cid}

    def add_manual(self, data: dict[str, Any]) -> dict[str, Any]:
        if not isinstance(data, dict): raise ValueError("manual actor payload must be an object")
        name = _clean_text(data.get("name"), 80)
        if not name: raise ValueError("角色名称不能为空")
        config_id = self._chat_config(data.get("configId"))
        manual = {"name": name}
        for key, limit in (("description", 6000), ("personality", 3000), ("scenario", 3000), ("systemPrompt", 4000)):
            manual[key] = _clean_text(data.get(key), limit)
        actor_id = new_id("cast")
        self._upsert_profile(actor_id, MANUAL, source_id=actor_id, config_id=config_id, enabled=True, manual=manual)
        return self._public_actor(self._manual_actor({"id": actor_id, "enabled": 1, "config_id": config_id, "manual_json": json.dumps(manual, ensure_ascii=False)}))

    def delete_manual(self, actor_id: str) -> bool:
        if not actor_id.startswith("cast-"): return False
        with closing(connect(self.db_path)) as conn:
            with transaction(conn):
                row = conn.execute("SELECT source_kind FROM stage_cast_profiles WHERE id=?", (actor_id,)).fetchone()
                if not row or row["source_kind"] != MANUAL: return False
                conn.execute("DELETE FROM stage_cast_profiles WHERE id=?", (actor_id,))
        return True

    # ---------- snapshot resolution for a new show ----------
    def resolve_actors(self, actor_ids: list[Any], *, primary_card_id: str = "") -> list[dict[str, Any]]:
        wanted = [str(x) for x in actor_ids if str(x or "").strip()]
        if not wanted: raise ValueError("至少选择一名演出角色")
        if len(wanted) > 32: raise ValueError("单场演出最多选择 32 名演出角色")
        actors, _profiles = self._all_actors(); by_id = {a["id"]: a for a in actors}; out: list[dict[str, Any]] = []; seen: set[str] = set()
        for aid in wanted:
            if aid in seen: continue
            seen.add(aid); actor = by_id.get(aid)
            if not actor: raise ValueError(f"演出角色不存在或未启用：{aid}")
            if not actor.get("enabled"): raise ValueError(f"演出角色「{actor.get('name') or aid}」未勾选加入演出")
            kind = actor["kind"]
            if kind == CARD:
                char = self.repo.get_character(aid) or {}; books = self.repo.list_books()
                linked = [b["id"] for b in books if b.get("id") in (char.get("bookIds") or []) or b.get("linkedCharId") == aid]
                card = {
                    "id": aid, "name": actor["name"], "glyph": actor.get("glyph") or "角", "tone": actor.get("tone") or "paper", "avatar": char.get("avatar") or "",
                    "description": char.get("description") or "", "personality": char.get("personality") or "", "scenario": char.get("scenario") or "",
                    "systemPrompt": char.get("systemPrompt") or "", "postHistoryInstructions": char.get("postHistoryInstructions") or "",
                    "firstMes": char.get("firstMes") or "", "alternateGreetings": list(char.get("alternateGreetings") or []), "mesExample": char.get("mesExample") or "",
                    "creatorNotes": char.get("creatorNotes") or "", "tags": list(char.get("tags") or []), "linkedBookIds": linked,
                    "sourceKind": CARD, "sourceLabel": actor.get("sourceLabel") or "角色卡", "isPrimary": aid == primary_card_id,
                    "extensionOnly": bool(primary_card_id) and aid != primary_card_id, "configId": actor.get("configId") or None,
                }
                if card["extensionOnly"]:
                    for key in ("firstMes", "mesExample", "postHistoryInstructions", "systemPrompt", "scenario", "creatorNotes"): card[key] = ""
                    card["alternateGreetings"] = []; card["tags"] = []; card["linkedBookIds"] = []
                out.append(card)
            elif kind == WORLDBOOK:
                out.append({
                    "id": aid, "name": actor["name"], "glyph": actor.get("glyph") or "角", "tone": actor.get("tone") or "paper", "avatar": "", "description": actor.get("content") or "",
                    "personality": "", "scenario": "", "systemPrompt": "", "postHistoryInstructions": "", "firstMes": "", "alternateGreetings": [], "mesExample": "", "creatorNotes": "",
                    "tags": ["世界书人物"], "linkedBookIds": [], "sourceKind": WORLDBOOK, "sourceLabel": actor.get("sourceLabel") or "", "sourceBookId": actor.get("bookId"), "sourceEntryId": actor.get("entryId"),
                    "isPrimary": False, "extensionOnly": False, "configId": actor.get("configId") or None,
                })
            else:
                manual = actor.get("manual") or {}
                out.append({
                    "id": aid, "name": actor["name"], "glyph": actor.get("glyph") or "角", "tone": actor.get("tone") or "paper", "avatar": "", "description": manual.get("description") or "",
                    "personality": manual.get("personality") or "", "scenario": manual.get("scenario") or "", "systemPrompt": manual.get("systemPrompt") or "",
                    "postHistoryInstructions": "", "firstMes": "", "alternateGreetings": [], "mesExample": "", "creatorNotes": "", "tags": ["手动角色"], "linkedBookIds": [],
                    "sourceKind": MANUAL, "sourceLabel": "手动添加", "isPrimary": False, "extensionOnly": False, "configId": actor.get("configId") or None,
                })
        return out
