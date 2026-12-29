"""
Authorized asset download & rendered video upload client.
Uses signed upload URLs or authenticated backend upload API (never Firebase Admin keys).
"""
from __future__ import annotations

from pathlib import Path
from typing import Any, Dict, List, Optional

from cloud_client import CloudWorkerClient
from config import WorkerConfig


class StorageClient:
    def __init__(self, cfg: WorkerConfig, cloud: CloudWorkerClient) -> None:
        self.cfg = cfg
        self.cloud = cloud

    def fetch_authorized_assets(self, job_id: int, asset_ids: List[int], work_dir: Path) -> List[Path]:
        downloaded: List[Path] = []
        assets_dir = work_dir / f"job_{job_id}" / "assets"
        for aid in asset_ids:
            dest = assets_dir / f"asset_{aid}.bin"
            try:
                self.cloud.download_job_asset(job_id, aid, dest)
                downloaded.append(dest)
            except Exception:
                continue
        return downloaded

    def upload_rendered_outputs(
        self,
        job_id: int,
        lease_token: str,
        mp4_path: Optional[Path],
        srt_path: Optional[Path],
        signed_video_upload_url: Optional[str] = None,
        signed_srt_upload_url: Optional[str] = None,
    ) -> Dict[str, Any]:
        uploaded: Dict[str, Any] = {}
        if mp4_path and mp4_path.exists():
            uploaded["video"] = self.cloud.upload_job_artifact(
                job_id=job_id,
                lease_token=lease_token,
                file_path=mp4_path,
                kind="rendered_video",
                signed_upload_url=signed_video_upload_url,
            )
        if srt_path and srt_path.exists():
            uploaded["subtitles"] = self.cloud.upload_job_artifact(
                job_id=job_id,
                lease_token=lease_token,
                file_path=srt_path,
                kind="subtitles_srt",
                signed_upload_url=signed_srt_upload_url,
            )
        return uploaded
