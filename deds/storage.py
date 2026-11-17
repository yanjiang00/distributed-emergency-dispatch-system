"""Persistent node metadata storage.

Persists current_term and voted_for atomically to disk using a write-to-temp
and replace strategy, ensuring no corruption even if the process or VM crashes.
"""
from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Optional, Tuple


class MetadataStorage:
    def __init__(self, data_dir: str | Path, node_id: str):
        self.data_dir = Path(data_dir)
        self.node_id = node_id
        self.filepath = self.data_dir / f"{node_id}_meta.json"
        self.data_dir.mkdir(parents=True, exist_ok=True)

    def load(self) -> Tuple[int, Optional[str]]:
        """Load (current_term, voted_for) from disk. Defaults to (0, None)."""
        if not self.filepath.exists():
            return 0, None
        try:
            with open(self.filepath, "r", encoding="utf-8") as f:
                data = json.load(f)
                return int(data.get("current_term", 0)), data.get("voted_for")
        except (json.JSONDecodeError, OSError):
            return 0, None

    def save(self, current_term: int, voted_for: Optional[str]) -> None:
        """Atomically persist current_term and voted_for with fsync."""
        temp_path = self.filepath.with_suffix(".tmp")
        payload = {
            "current_term": current_term,
            "voted_for": voted_for,
        }
        with open(temp_path, "w", encoding="utf-8") as f:
            json.dump(payload, f)
            f.flush()
            os.fsync(f.fileno())
        os.replace(temp_path, self.filepath)
