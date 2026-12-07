"""
Structured rotating logger + in-memory log tail buffer for worker heartbeats.
"""
from __future__ import annotations

import logging
from collections import deque
from logging.handlers import RotatingFileHandler
from pathlib import Path
from typing import Deque, List


class RingBufferHandler(logging.Handler):
    def __init__(self, maxlen: int = 80) -> None:
        super().__init__()
        self._buffer: Deque[str] = deque(maxlen=maxlen)

    def emit(self, record: logging.LogRecord) -> None:
        try:
            self._buffer.append(self.format(record))
        except Exception:
            pass

    def tail(self, limit: int = 25) -> List[str]:
        items = list(self._buffer)
        return items[-max(1, limit) :]


_ring_handler = RingBufferHandler(maxlen=120)


def setup_logger(log_dir: Path, name: str = "aichannel_worker") -> logging.Logger:
    logger = logging.getLogger(name)
    if logger.handlers:
        return logger

    logger.setLevel(logging.INFO)
    fmt = logging.Formatter("%(asctime)s [%(levelname)s] %(message)s", "%Y-%m-%d %H:%M:%S")

    console = logging.StreamHandler()
    console.setFormatter(fmt)
    logger.addHandler(console)

    log_dir.mkdir(parents=True, exist_ok=True)
    file_handler = RotatingFileHandler(
        log_dir / "worker.log",
        maxBytes=5 * 1024 * 1024,
        backupCount=5,
        encoding="utf-8",
    )
    file_handler.setFormatter(fmt)
    logger.addHandler(file_handler)

    _ring_handler.setFormatter(fmt)
    logger.addHandler(_ring_handler)
    return logger


def get_recent_logs(limit: int = 25) -> List[str]:
    return _ring_handler.tail(limit)
