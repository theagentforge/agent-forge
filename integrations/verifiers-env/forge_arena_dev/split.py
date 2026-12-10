"""The published dev split file (data/dev_split.json).

Kept apart from sim.py so the referee port names no package's data path: sim.py is shipped byte for byte inside
forge-traps-inspect too (ADR 0167), which reads its worlds from its own data file.
"""

from __future__ import annotations

import json
from importlib import resources


def load_split() -> dict:
    """The published dev split: rows of (job, seed, brief, tools, initial world)."""
    return json.loads(resources.files("forge_arena_dev").joinpath("data/dev_split.json").read_text(encoding="utf-8"))
