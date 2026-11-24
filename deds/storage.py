"""Persistent node storage: metadata and append-only write-ahead log (WAL).

Persists current_term, voted_for, and log entries to disk with fsync, ensuring
durable recovery across node crashes and restarts.
"""
from __future__ import annotations

from dataclasses import dataclass, field
import json
import os
from pathlib import Path
from typing import List, Optional, Tuple


@dataclass
class LogEntry:
    index: int
    term: int
    command: dict = field(default_factory=dict)

    def to_dict(self) -> dict:
        return {"index": self.index, "term": self.term, "command": self.command}

    @classmethod
    def from_dict(cls, data: dict) -> "LogEntry":
        return cls(
            index=int(data.get("index", 0)),
            term=int(data.get("term", 0)),
            command=data.get("command", {}),
        )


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


class WALStorage:
    def __init__(self, data_dir: str | Path, node_id: str):
        self.data_dir = Path(data_dir)
        self.node_id = node_id
        self.filepath = self.data_dir / f"{node_id}_wal.jsonl"
        self.data_dir.mkdir(parents=True, exist_ok=True)

    def load(self) -> List[LogEntry]:
        """Read all log entries from the append-only JSONL file."""
        if not self.filepath.exists():
            return []
        entries: List[LogEntry] = []
        has_corrupt_line = False
        try:
            with open(self.filepath, "r", encoding="utf-8") as f:
                for line in f:
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        d = json.loads(line)
                        entries.append(LogEntry.from_dict(d))
                    except json.JSONDecodeError:
                        # Gracefully skip incomplete trailing line if crash occurred mid-write
                        has_corrupt_line = True
                        continue
        except OSError:
            return []

        # If a partial/corrupted trailing line was found, rewrite the WAL with clean valid entries
        # so subsequent appends are not glued to corrupted trailing content.
        if has_corrupt_line:
            self.rewrite(entries)

        return entries

    def append(self, entries: List[LogEntry]) -> None:
        """Append log entries and sync to disk with fsync."""
        if not entries:
            return
        with open(self.filepath, "a", encoding="utf-8") as f:
            for entry in entries:
                f.write(json.dumps(entry.to_dict()) + "\n")
            f.flush()
            os.fsync(f.fileno())

    def rewrite(self, entries: List[LogEntry]) -> None:
        """Atomically overwrite the WAL (e.g. after truncating uncommitted conflicting entries)."""
        temp_path = self.filepath.with_suffix(".tmp")
        with open(temp_path, "w", encoding="utf-8") as f:
            for entry in entries:
                f.write(json.dumps(entry.to_dict()) + "\n")
            f.flush()
            os.fsync(f.fileno())
        os.replace(temp_path, self.filepath)
