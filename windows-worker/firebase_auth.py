"""
Worker authentication client using either:
1. Device-scoped Worker Token (wkt_...) issued in Studio -> Workers UI, OR
2. Firebase Auth Email/Password REST API + automatic SecureToken refresh.

NEVER stores or uses Firebase Admin SDK service-account credentials on the Windows PC.
"""
from __future__ import annotations

import time
from typing import Dict

import requests

from config import WorkerConfig


class FirebaseWorkerAuth:
    def __init__(self, cfg: WorkerConfig) -> None:
        self.cfg = cfg
        self._id_token: str = ""
        self._refresh_token: str = ""
        self._expires_at: float = 0.0

    def get_auth_headers(self) -> Dict[str, str]:
        if self.cfg.worker_token:
            return {
                "Authorization": f"Bearer {self.cfg.worker_token}",
                "X-Worker-Device-Id": self.cfg.worker_device_id,
                **({"X-Tenant-Id": self.cfg.tenant_id} if self.cfg.tenant_id else {}),
            }

        token = self._ensure_firebase_id_token()
        return {
            "Authorization": f"Bearer {token}",
            "X-Worker-Device-Id": self.cfg.worker_device_id,
            **({"X-Tenant-Id": self.cfg.tenant_id} if self.cfg.tenant_id else {}),
        }

    def _ensure_firebase_id_token(self) -> str:
        now = time.time()
        if self._id_token and now < self._expires_at - 120:
            return self._id_token

        if self._refresh_token:
            try:
                return self._refresh_id_token()
            except Exception:
                self._id_token = ""

        return self._sign_in_with_password()

    def _sign_in_with_password(self) -> str:
        if not self.cfg.firebase_web_api_key or not self.cfg.worker_email or not self.cfg.worker_password:
            raise RuntimeError(
                "Missing WORKER_TOKEN or FIREBASE_WEB_API_KEY / FIREBASE_WORKER_EMAIL / FIREBASE_WORKER_PASSWORD."
            )
        url = (
            "https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword"
            f"?key={self.cfg.firebase_web_api_key}"
        )
        resp = requests.post(
            url,
            json={
                "email": self.cfg.worker_email,
                "password": self.cfg.worker_password,
                "returnSecureToken": True,
            },
            timeout=20,
        )
        resp.raise_for_status()
        data = resp.json()
        self._id_token = str(data["idToken"])
        self._refresh_token = str(data.get("refreshToken", ""))
        expires_in = int(data.get("expiresIn", 3600))
        self._expires_at = time.time() + expires_in
        return self._id_token

    def _refresh_id_token(self) -> str:
        url = f"https://securetoken.googleapis.com/v1/token?key={self.cfg.firebase_web_api_key}"
        resp = requests.post(
            url,
            data={"grant_type": "refresh_token", "refresh_token": self._refresh_token},
            timeout=20,
        )
        resp.raise_for_status()
        data = resp.json()
        self._id_token = str(data["id_token"])
        self._refresh_token = str(data.get("refresh_token", self._refresh_token))
        expires_in = int(data.get("expires_in", 3600))
        self._expires_at = time.time() + expires_in
        return self._id_token
