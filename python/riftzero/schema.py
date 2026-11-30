"""Encoder schema of a run (written by tools/train-schema.ts into runs/<name>/)."""
from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass
from functools import cached_property
from pathlib import Path

import numpy as np


@dataclass
class Schema:
    raw: dict
    schema_hash: int
    G: int
    F: int
    A: int
    P: int
    n_roles: int
    max_entities: int
    card_rows: int
    static_dim: int
    card_static: np.ndarray  # (card_rows, static_dim) f32

    @property
    def ptr_roles(self) -> list[str]:
        return self.raw["ptrRoles"]

    def index(self, kind: str, name: str) -> int:
        """Column of a named feature: kind in {'global', 'entity', 'action'} (schema.json `<kind>.names`)."""
        return self.raw[kind]["names"].index(name)

    def names(self, layout: str) -> list[str]:
        """Feature names of a layout: 'G' (global), 'F' (entity), 'A' (action) or 'S' (static card table)."""
        if layout == "S":
            return list(self.raw["cards"].get("staticNames", []))
        return list(self.raw[{"G": "global", "F": "entity", "A": "action"}[layout]]["names"])

    @cached_property
    def table_sha256(self) -> str:
        """sha256 of the static card table as loaded (the bytes of card_static.f32). Static values are not in the
        schema hash (spec §4.5): checkpoints record this and loaders warn when it differs."""
        return hashlib.sha256(np.ascontiguousarray(self.card_static, dtype="<f4").tobytes()).hexdigest()


def load_schema(run_dir: str | Path) -> Schema:
    run_dir = Path(run_dir)
    raw = json.loads((run_dir / "schema.json").read_text())
    rows, dim = raw["cards"]["nRows"], raw["cards"]["staticDim"]
    table = np.fromfile(run_dir / raw.get("cardStaticFile", "card_static.f32"), dtype="<f4")
    if table.size != rows * dim:
        raise ValueError(f"card_static.f32 has {table.size} floats, expected {rows}x{dim}")
    return Schema(
        raw=raw, schema_hash=int(raw["schemaHash"]),
        G=raw["global"]["dim"], F=raw["entity"]["dim"], A=raw["action"]["dim"], P=raw["maxPtrs"],
        n_roles=len(raw["ptrRoles"]), max_entities=raw["maxEntities"],
        card_rows=rows, static_dim=dim, card_static=table.reshape(rows, dim),
    )
