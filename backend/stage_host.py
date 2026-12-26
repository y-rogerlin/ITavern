"""Explicit host boundary for the trusted optional stage runtime.

The stage plugin is still operator-trusted and shares the application database, but it receives only the core
operations it actually needs rather than the whole Repo object. Extending this surface requires a deliberate edit
and review here.
"""
from __future__ import annotations

from typing import Any


class StageHost:
    """Narrow, stable facade over the core repository operations used by stage."""

    __slots__ = ("_repo", "db_path")

    def __init__(self, repo: Any):
        self._repo = repo
        self.db_path = repo.db_path

    def get_config(self, config_id: str) -> Any:
        return self._repo.get_config(config_id)

    def ensure_config_for(self, provider_id: str, preset_id: str) -> Any:
        return self._repo.ensure_config_for(provider_id, preset_id)

    def list_providers(self) -> Any:
        return self._repo.list_providers()

    def get_character(self, character_id: str) -> Any:
        return self._repo.get_character(character_id)

    def update_character(self, character_id: str, patch: dict[str, Any]) -> Any:
        return self._repo.update_character(character_id, patch)

    def list_books(self) -> Any:
        return self._repo.list_books()

    def get_book(self, book_id: str) -> Any:
        return self._repo.get_book(book_id)

    def get_preset(self, preset_id: str) -> Any:
        return self._repo.get_preset(preset_id)

    def get_settings(self) -> Any:
        return self._repo.get_settings()

    def save_settings(self, patch: dict[str, Any]) -> Any:
        return self._repo.save_settings(patch)

    def reset_all(self) -> Any:
        return self._repo.reset_all()
