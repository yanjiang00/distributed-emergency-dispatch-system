"""Structured event logging: one JSON object per line, one file per node."""
from __future__ import annotations

import json
import logging
import sys
from collections import deque
from datetime import datetime, timezone
from pathlib import Path

# Sent several times per second by heartbeats; they would push everything else out of the event buffer
NOISY_EVENTS = {"msg_sent", "msg_received", "reply_received"}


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


class EventBuffer(logging.Handler):
    """Keeps the most recent events in memory so GET /events can return them (M7).

    Attach it to a node's logger. Every event gets a sequence number, so a client
    can ask for "everything after seq N" and only receive new events.
    """

    def __init__(self, size: int = 200):
        super().__init__()
        self.setFormatter(JsonFormatter())
        self.events: deque = deque(maxlen=size)
        self.last_seq = 0

    def emit(self, record: logging.LogRecord) -> None:
        if record.getMessage() in NOISY_EVENTS:
            return
        event = json.loads(self.format(record))
        self.last_seq += 1
        event["seq"] = self.last_seq
        self.events.append(event)

    def since(self, seq: int) -> list:
        return [e for e in self.events if e["seq"] > seq]
