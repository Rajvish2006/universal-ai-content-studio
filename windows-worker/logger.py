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


import re

_SECRET_PATTERNS = [
    re.compile(r"Bearer\s+[A-Za-z0-9\-._~+/]+=*", re.IGNORECASE),
    re.compile(r"\bwkt_[A-Za-z0-9_.\-]{8,}", re.IGNORECASE),
    re.compile(r"\bAIza[0-9A-Za-z\-_]{20,}"),
    re.compile(r"\bEA[A-Za-z0-9]{20,}"),
]


class _SecretRedactingFilter(logging.Filter):
    def filter(self, record: logging.LogRecord) -> bool:
        try:
            msg = record.getMessage()
            clean = msg
            for pat in _SECRET_PATTERNS:
                clean = pat.sub("[REDACTED]", clean)
            if clean != msg:
                record.msg = clean
                record.args = ()
        except Exception:
            pass
        return True


def setup_logger(log_dir: Path, name: str = "aichannel_worker") -> logging.Logger:
    logger = logging.getLogger(name)
    if logger.handlers:
        return logger

    logger.setLevel(logging.INFO)
    logger.addFilter(_SecretRedactingFilter())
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
