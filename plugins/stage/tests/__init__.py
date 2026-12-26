"""Stage plugin tests.

Importing this package registers the plugin source's backend root on ``backend.__path__`` so
``backend.stage.*`` resolves from the plugin source without copying anything into core.
"""
from __future__ import annotations

import pathlib
import sys

ROOT = pathlib.Path(__file__).resolve().parents[3]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import backend  # noqa: E402

PLUGIN_BACKEND = str(pathlib.Path(__file__).resolve().parents[1] / "backend")
if PLUGIN_BACKEND not in backend.__path__:
    backend.__path__.append(PLUGIN_BACKEND)
