"""
Main entrypoint for C:\\AIChannelWorker (Windows 11 + RTX 3060 + Ollama).
Starts outbound HTTPS polling against the AI Studio / Cloud Run worker queue.
"""
from __future__ import annotations

import signal
import sys
from pathlib import Path

from cloud_client import CloudWorkerClient
from config import WorkerConfig
from firebase_auth import FirebaseWorkerAuth
from job_manager import JobManager
from logger import setup_logger


def main() -> int:
    cfg = WorkerConfig.load(Path(__file__).resolve().parent)
    log = setup_logger(cfg.log_dir)

    if not cfg.worker_token and not (cfg.firebase_web_api_key and cfg.worker_email and cfg.worker_password):
        log.error(
            "Worker authentication not configured. Set WORKER_TOKEN or FIREBASE_WEB_API_KEY + FIREBASE_WORKER_EMAIL + FIREBASE_WORKER_PASSWORD in .env."
        )
        return 1

    auth = FirebaseWorkerAuth(cfg)
    cloud = CloudWorkerClient(cfg, auth)
    manager = JobManager(cfg, cloud, log)

    def _handle_sig(_signum: int, _frame: object) -> None:
        log.info("Shutdown signal received; stopping worker loop cleanly...")
        manager.stop()

    signal.signal(signal.SIGINT, _handle_sig)
    signal.signal(signal.SIGTERM, _handle_sig)

    manager.run_forever()
    return 0


if __name__ == "__main__":
    sys.exit(main())
