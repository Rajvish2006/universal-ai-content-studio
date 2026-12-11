"""
Configuration loader for C:\\AIChannelWorker.
All worker settings come from environment variables or .env (no Firebase Admin credentials).
"""
from __future__ import annotations

import os
import socket
from dataclasses import dataclass
from pathlib import Path


def _load_dotenv(env_path: Path) -> None:
    if not env_path.exists():
        return
    for raw_line in env_path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, val = line.split("=", 1)
        key = key.strip()
        val = val.strip().strip('"').strip("'")
        if key and key not in os.environ:
            os.environ[key] = val


@dataclass(frozen=True)
class WorkerConfig:
    cloud_api_url: str
    worker_device_id: str
    worker_device_name: str
    worker_token: str
    firebase_web_api_key: str
    worker_email: str
    worker_password: str
    tenant_id: str
    ollama_url: str
    ollama_primary_model: str
    ollama_fallback_model: str
    ollama_embed_model: str
    whisper_model: str
    ffmpeg_bin: str
    ffprobe_bin: str
    prefer_nvenc: bool
    poll_interval_seconds: int
    heartbeat_interval_seconds: int
    max_concurrency: int
    work_dir: Path
    log_dir: Path
    state_file: Path
    request_timeout_seconds: int

    @classmethod
    def load(cls, base_dir: Path | None = None) -> "WorkerConfig":
        root = base_dir or Path(__file__).resolve().parent
        _load_dotenv(root / ".env")

        work_dir = Path(os.environ.get("WORKER_WORK_DIR", str(root / "work"))).resolve()
        log_dir = Path(os.environ.get("WORKER_LOG_DIR", str(root / "logs"))).resolve()
        work_dir.mkdir(parents=True, exist_ok=True)
        log_dir.mkdir(parents=True, exist_ok=True)

        cloud_url = (
            os.environ.get("CLOUD_API_URL")
            or os.environ.get("STUDIO_URL")
            or os.environ.get("STUDIO_API_BASE")
            or "http://127.0.0.1:3000"
        ).strip().rstrip("/")
        if cloud_url.startswith("http://") and not (
            "127.0.0.1" in cloud_url or "localhost" in cloud_url
        ):
            raise ValueError("CLOUD_API_URL must use HTTPS for non-local backend hosts.")

        worker_token = os.environ.get("WORKER_TOKEN", "").strip()
        inferred_device_id = ""
        if worker_token.startswith("wkt_") and "." in worker_token:
            inferred_device_id = worker_token[4:].split(".", 1)[0].strip()

        ollama_url = (
            os.environ.get("OLLAMA_URL")
            or os.environ.get("OLLAMA_HOST")
            or "http://127.0.0.1:11434"
        ).strip().rstrip("/")
        ollama_primary = (
            os.environ.get("OLLAMA_PRIMARY_MODEL")
            or os.environ.get("OLLAMA_DEFAULT_MODEL")
            or "qwen3:8b"
        ).strip()

        return cls(
            cloud_api_url=cloud_url,
            worker_device_id=(os.environ.get("WORKER_DEVICE_ID") or inferred_device_id or socket.gethostname()).strip(),
            worker_device_name=os.environ.get("WORKER_DEVICE_NAME", f"Worker-{socket.gethostname()}").strip(),
            worker_token=worker_token,
            firebase_web_api_key=os.environ.get("FIREBASE_WEB_API_KEY", "").strip(),
            worker_email=os.environ.get("FIREBASE_WORKER_EMAIL", "").strip(),
            worker_password=os.environ.get("FIREBASE_WORKER_PASSWORD", "").strip(),
            tenant_id=os.environ.get("TENANT_ID", "").strip(),
            ollama_url=ollama_url,
            ollama_primary_model=ollama_primary,
            ollama_fallback_model=os.environ.get("OLLAMA_FALLBACK_MODEL", "qwen3:4b").strip(),
            ollama_embed_model=os.environ.get("OLLAMA_EMBED_MODEL", "nomic-embed-text").strip(),
            whisper_model=os.environ.get("WHISPER_MODEL", "base").strip(),
            ffmpeg_bin=os.environ.get("FFMPEG_BIN", "ffmpeg").strip(),
            ffprobe_bin=os.environ.get("FFPROBE_BIN", "ffprobe").strip(),
            prefer_nvenc=os.environ.get("PREFER_NVENC", "true").strip().lower() in ("1", "true", "yes"),
            poll_interval_seconds=max(3, int(os.environ.get("POLL_INTERVAL_SECONDS", "5"))),
            heartbeat_interval_seconds=max(5, int(os.environ.get("HEARTBEAT_INTERVAL_SECONDS", "15"))),
            max_concurrency=max(1, min(3, int(os.environ.get("MAX_CONCURRENCY", "1")))),
            work_dir=work_dir,
            log_dir=log_dir,
            state_file=work_dir / "worker_state.json",
            request_timeout_seconds=max(15, int(os.environ.get("REQUEST_TIMEOUT_SECONDS", "120"))),
        )
