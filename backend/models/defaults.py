"""Server-side defaults; UI-only state stays in the frontend stores.

The core keeps the neutral stage settings shape for backward-compatible API payloads only;
the stage implementation lives in the separately installed plugin.
"""
from __future__ import annotations
import copy

DEFAULT_CHARACTER_FIELDS: dict[str, bool] = {
    "description": True, "personality": True, "scenario": True, "systemPrompt": True,
    "postHistoryInstructions": True, "mesExample": True, "firstMes": True,
    "alternateGreetings": False, "tags": True, "creatorNotes": False,
}
DEFAULT_LORE_SETTINGS: dict[str, bool | int] = {
    "enabled": True,
    "embeddedWorldbook": True,
    "linkedBooks": True,
    "globalBooks": True,
    "triggerMode": "triggered",
    "maxEntries": 48,
    "maxChars": 3600,
    "maxEntryChars": 1200,
    "scanRecentEvents": 8,
}
DEFAULT_STAGE_CONFIG: dict[str, object] = {
    "enabled": False,
    "roleRoutes": {
        "director": {"configId": None},
        "world": {"configId": None},
        "character": {"configId": None},
        "narrator": {"configId": None},
    },
    "performance": {
        "characterFields": copy.deepcopy(DEFAULT_CHARACTER_FIELDS),
        "lore": copy.deepcopy(DEFAULT_LORE_SETTINGS),
    },
    "runtime": {
        "autoPlay": True,
        "maxAutoBeats": 2,
        "tickIntervalSeconds": 30.0,
        "tickMinutes": 10,
        "pauseOnLeave": True,
        "maxCallsPerBeat": 64,
        "decisionRetries": 1,
        "maxBeatsPerSession": 200,
        "maxTokensPerSession": 2000000,
        "recentEvents": 24,
        "snapshotEvery": 1,
        "engine": "card",
        "maxCharactersPerTick": 4,
        "maxTokensPerBeat": 96000,
        "globalMaxConcurrentCalls": 4,
        "characterCooldownSeconds": 0,
        "directorEveryTicks": 4,
        "directorMaxInterventions": 20,
        "proposalTimeout": 45,
        "narratorFallback": True,
    },
    "memory": {"topK": 4, "threshold": 0.42},
    "media": {"imageConfigId": None, "ttsConfigId": None, "sttConfigId": None, "autoIllustrate": False, "autoNarrate": False, "voiceMap": {}},
}

DEFAULT_SETTINGS = {
    "settings": {
        "msgSize": 17, "msgLeading": 1.75, "jsonRender": False, "htmlRender": False, "replyOptions": False,
        "theme": "ink-copper",
        "customTheme": {"accent": "#DA702C", "canvas": "#100F0F", "panel": "#1C1B1A", "text": "#CECDC3"},
        "uiBg": {"kind": "none", "custom": "", "dim": 0.58, "opacity": 0.8, "blur": 0, "glass": 0},
        "conversationBg": {"kind": "none", "custom": "", "dim": 0.68},
    },
    "appearanceScope": {"scope": "global", "convId": None},
    "activeProviderId": None,
    "connectionEnabled": False,
    "activeConfigId": None,
    "configs": {"selectedId": None, "defaultId": None},
    "memory": {"threshold": 0.42, "topK": 4, "scope": {"chat": True, "character": False, "global": False}},
    "chatMedia": {"imageConfigId": None, "ttsConfigId": None, "sttConfigId": None},
    "chatTools": {"enabled": False, "plannerConfigId": None, "maxPlannerCallsPerTurn": 1, "maxToolsPerTurn": 2, "maxImageCallsPerTurn": 1},
    "chatAutomation": {"autoIllustrate": False, "autoNarrate": False, "voiceAutoSend": False, "maxAutoImagesPerSession": 6, "maxAutoSpeechPerSession": 20, "autoImageMinIntervalSeconds": 30},
    "presets": {"selectedId": None, "defaultId": None},
    "worldbooks": {"selectedBookId": None},
    "characters": {"selectedId": None},
    "importState": {"filter": "全部", "query": ""},
    # Stage mode is off by default; classic chat is unchanged until the plugin is installed and enabled.
    "stage": copy.deepcopy(DEFAULT_STAGE_CONFIG),
}


def default_settings() -> dict:
    return copy.deepcopy(DEFAULT_SETTINGS)
