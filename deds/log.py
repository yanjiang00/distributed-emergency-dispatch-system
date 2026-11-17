"""Structured event logging: one JSON object per line, one file per node."""
from __future__ import annotations

import json
import logging
import sys
from datetime import datetime, timezone
from pathlib import Path


class JsonFormatter(logging.Formatter):
    def format(self, record: logging.LogRecord) -> str:
        entry = {
            "ts": datetime.fromtimestamp(record.created, timezone.utc).isoformat(timespec="milliseconds"),
            "level": record.levelname,
            "node": record.name,
            "event": record.getMessage(),
        }
        entry.update(getattr(record, "fields", {}))
        return json.dumps(entry)


def setup_logger(node_id: str, log_dir: str | Path = "logs") -> logging.Logger:
    logger = logging.getLogger(node_id)
    logger.setLevel(logging.INFO)
    logger.propagate = False
    logger.handlers.clear()
    Path(log_dir).mkdir(parents=True, exist_ok=True)
    for handler in (logging.FileHandler(Path(log_dir) / f"{node_id}.jsonl"), logging.StreamHandler(sys.stderr)):
        handler.setFormatter(JsonFormatter())
        logger.addHandler(handler)
    return logger


def log_event(logger: logging.Logger, event: str, level: int = logging.INFO, **fields) -> None:
    logger.log(level, event, extra={"fields": fields})
