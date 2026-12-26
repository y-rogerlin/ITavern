#!/usr/bin/env python3
"""Run the Stage plugin tests against the plugin source tree.

Examples:
    python tools/run_plugin_tests.py                      # all plugins/stage/tests/test_stage*.py
    python tools/run_plugin_tests.py test_stage_world     # one module
    python tools/run_plugin_tests.py backend.test_plugins # core plugin lifecycle tests

The tests package registers plugins/stage/backend on backend.__path__, so ``backend.stage.*`` is
imported from the plugin source and no stage runtime is needed inside backend/.
"""
from __future__ import annotations

import pathlib
import sys
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import plugins.stage.tests  # noqa: E402,F401  (registers plugins/stage/backend on backend.__path__)


def main(argv: list[str] | None = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    available = sorted(p.stem for p in (ROOT / "plugins" / "stage" / "tests").glob("test_*.py"))
    if args and args[0] in ("--list", "-l"):
        print("\n".join(available))
        return 0
    names: list[str] = []
    if not args:
        names = [f"plugins.stage.tests.{name}" for name in available]
    else:
        for arg in args:
            if "." in arg:
                names.append(arg)
            else:
                names.append(f"plugins.stage.tests.{arg}")
    suite = unittest.defaultTestLoader.loadTestsFromNames(names)
    result = unittest.TextTestRunner(verbosity=2).run(suite)
    return 0 if result.wasSuccessful() else 1


if __name__ == "__main__":
    raise SystemExit(main())
