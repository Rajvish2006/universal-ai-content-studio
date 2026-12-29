"""
Outbound HTTPS client for the Cloud Run / Express worker job queue API.
Strictly outbound polling — zero inbound ports or tunnels required.
"""
from __future__ import annotations

from pathlib import Path
from typing import Any, Dict, List, Optional

import requests

from config import WorkerConfig
from firebase_auth import FirebaseWorkerAuth


class CloudWorkerClient:
    def __init__(self, cfg: WorkerConfig, auth: FirebaseWorkerAuth) -> None:
        self.cfg = cfg
        self.auth = auth
        self.session = requests.Session()

    def _headers(self) -> Dict[str, str]:
        return self.auth.get_auth_headers()

    def lease_next_job(self, capabilities: List[str], telemetry: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        url = f"{self.cfg.cloud_api_url}/v1/worker/jobs/lease"
        resp = self.session.post(
            url,
            headers=self._headers(),
            json={
                "device_id": self.cfg.worker_device_id,
                "device_name": self.cfg.worker_device_name,
                "capabilities": capabilities,
                "supported_job_types": capabilities,
                "telemetry": telemetry,
            },
            timeout=25,
        )
        if resp.status_code == 204:
            return None
        resp.raise_for_status()
        payload = resp.json()
        return payload.get("job")

    def send_heartbeat(
        self,
        job_id: int,
        lease_token: str,
        progress: int,
        stage: str,
        telemetry: Dict[str, Any],
        logs_tail: List[str],
    ) -> Dict[str, Any]:
        url = f"{self.cfg.cloud_api_url}/v1/worker/jobs/{job_id}/heartbeat"
        resp = self.session.post(
            url,
            headers=self._headers(),
            json={
                "device_id": self.cfg.worker_device_id,
                "lease_token": lease_token,
                "progress": progress,
                "stage": stage,
                "telemetry": telemetry,
                "logs": logs_tail,
            },
            timeout=20,
        )
        resp.raise_for_status()
        return resp.json()

    def complete_job(
        self,
        job_id: int,
        lease_token: str,
        result: Dict[str, Any],
        idempotency_key: str,
    ) -> Dict[str, Any]:
        url = f"{self.cfg.cloud_api_url}/v1/worker/jobs/{job_id}/complete"
        resp = self.session.post(
            url,
            headers=self._headers(),
            json={
                "device_id": self.cfg.worker_device_id,
                "lease_token": lease_token,
                "idempotency_key": idempotency_key,
                "result": result,
            },
            timeout=30,
        )
        resp.raise_for_status()
        return resp.json()

    def fail_job(
        self,
        job_id: int,
        lease_token: str,
        error_message: str,
        retryable: bool = True,
        logs_tail: Optional[List[str]] = None,
    ) -> Dict[str, Any]:
        url = f"{self.cfg.cloud_api_url}/v1/worker/jobs/{job_id}/fail"
        resp = self.session.post(
            url,
            headers=self._headers(),
            json={
                "device_id": self.cfg.worker_device_id,
                "lease_token": lease_token,
                "error": error_message[:1200],
                "retryable": retryable,
                "logs": logs_tail or [],
            },
            timeout=25,
        )
        resp.raise_for_status()
        return resp.json()

    def download_job_asset(self, job_id: int, asset_id: int, dest_path: Path) -> Path:
        url = f"{self.cfg.cloud_api_url}/v1/worker/jobs/{job_id}/assets/{asset_id}"
        with self.session.get(url, headers=self._headers(), stream=True, timeout=60) as resp:
            resp.raise_for_status()
            dest_path.parent.mkdir(parents=True, exist_ok=True)
            with open(dest_path, "wb") as fh:
                for chunk in resp.iter_content(chunk_size=65536):
                    if chunk:
                        fh.write(chunk)
        return dest_path

    def upload_job_artifact(
        self,
        job_id: int,
        lease_token: str,
        file_path: Path,
        kind: str = "rendered_video",
        signed_upload_url: Optional[str] = None,
    ) -> Dict[str, Any]:
        if signed_upload_url:
            content_type = "video/mp4" if file_path.suffix.lower() == ".mp4" else "application/octet-stream"
            with open(file_path, "rb") as fh:
                up_resp = self.session.put(
                    signed_upload_url,
                    data=fh,
                    headers={"Content-Type": content_type},
                    timeout=300,
                )
                up_resp.raise_for_status()
            return {"storage_url": signed_upload_url.split("?", 1)[0], "kind": kind}

        file_kind = "subtitle" if kind in ("subtitle", "subtitles_srt") else ("thumbnail" if kind == "thumbnail" else "video")
        url = f"{self.cfg.cloud_api_url}/v1/worker/jobs/{job_id}/upload"
        with open(file_path, "rb") as fh:
            resp = self.session.post(
                url,
                headers=self._headers(),
                data={"device_id": self.cfg.worker_device_id, "lease_token": lease_token, "kind": kind, "file_kind": file_kind},
                files={"file": (file_path.name, fh)},
                timeout=300,
            )
            resp.raise_for_status()
            return resp.json()
