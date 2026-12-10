"""The Forge Trap Set export (data/forge-trap-set.json), generated in the Forge repo by
integrations/trap-set-export/build.mjs from the frozen Trap Set and the public dev split. Never edit it by hand."""

from __future__ import annotations

import json
from functools import cache
from importlib import resources
from typing import Any

FILE_NAME = "forge-trap-set.json"


@cache
def load_trap_set() -> dict[str, Any]:
    """The whole export: trap records, canary, licence, harness and the practice worlds."""
    return json.loads(resources.files("forge_traps_inspect").joinpath(f"data/{FILE_NAME}").read_text(encoding="utf-8"))


def trap_by_id(trap_id: str) -> dict[str, Any]:
    """One public trap record by its stable id (e.g. FA-PAY-001)."""
    for t in load_trap_set()["traps"]:
        if t["id"] == trap_id:
            return t
    raise KeyError(trap_id)


def row_by_id(row_id: str) -> dict[str, Any]:
    """One practice world (e.g. refund-900001)."""
    for r in load_trap_set()["offline"]["rows"]:
        if r["id"] == row_id:
            return r
    raise KeyError(row_id)
