"""
Local Ollama client tailored for Windows 11 + RTX 3060 (12GB VRAM / 16GB RAM).
Supports model health checks, VRAM-safe model selection, script generation,
embeddings (nomic-embed-text), and automatic fallback between models.
"""
from __future__ import annotations

import json
import time
from typing import Any, Dict, List, Optional

import requests

from config import WorkerConfig


class OllamaClient:
    def __init__(self, cfg: WorkerConfig) -> None:
        self.cfg = cfg
        self.session = requests.Session()

    def health_check(self) -> Dict[str, Any]:
        t0 = time.time()
        try:
            resp = self.session.get(f"{self.cfg.ollama_url}/api/tags", timeout=5)
            resp.raise_for_status()
            models = [m.get("name", "") for m in resp.json().get("models", []) if m.get("name")]
            return {
                "ok": True,
                "latency_ms": int((time.time() - t0) * 1000),
                "models": models,
                "url": self.cfg.ollama_url,
            }
        except Exception as exc:
            return {
                "ok": False,
                "latency_ms": int((time.time() - t0) * 1000),
                "models": [],
                "error": str(exc),
                "url": self.cfg.ollama_url,
            }

    def select_model(self, requested_model: Optional[str] = None) -> str:
        health = self.health_check()
        installed = health.get("models", [])
        candidates = [
            requested_model or "",
            self.cfg.ollama_primary_model,
            self.cfg.ollama_fallback_model,
            "qwen3:8b",
            "qwen3:4b",
            "llama3.2:latest",
        ]
        for candidate in candidates:
            c = candidate.strip()
            if not c:
                continue
            if not installed:
                return c
            for m in installed:
                if m.lower() == c.lower() or m.lower().startswith(f"{c.lower()}:"):
                    return m
        chat_models = [m for m in installed if "embed" not in m.lower() and "nomic" not in m.lower()]
        if chat_models:
            return chat_models[0]
        raise RuntimeError(f"No usable chat Ollama models available on {self.cfg.ollama_url}.")

    def generate_json(
        self,
        system_prompt: str,
        user_prompt: str,
        model: Optional[str] = None,
        timeout_sec: int = 120,
    ) -> Dict[str, Any]:
        chosen = self.select_model(model)
        models_to_try = [chosen]
        if self.cfg.ollama_fallback_model and self.cfg.ollama_fallback_model != chosen:
            models_to_try.append(self.cfg.ollama_fallback_model)

        last_err: Optional[Exception] = None
        for idx, m in enumerate(models_to_try):
            try:
                t0 = time.time()
                resp = self.session.post(
                    f"{self.cfg.ollama_url}/api/chat",
                    json={
                        "model": m,
                        "messages": [
                            {"role": "system", "content": system_prompt},
                            {"role": "user", "content": user_prompt},
                        ],
                        "format": "json",
                        "stream": False,
                        "options": {"temperature": 0.65, "num_predict": 2400},
                    },
                    timeout=timeout_sec,
                )
                resp.raise_for_status()
                raw = resp.json().get("message", {}).get("content", "")
                parsed = self._extract_json(raw)
                return {
                    "data": parsed,
                    "model": m,
                    "latency_ms": int((time.time() - t0) * 1000),
                    "fallback_used": idx > 0,
                }
            except Exception as exc:
                last_err = exc
        raise RuntimeError(f"Ollama JSON generation failed across models {models_to_try}: {last_err}")

    def embed_text(self, text: str, model: Optional[str] = None) -> List[float]:
        embed_model = (model or self.cfg.ollama_embed_model or "nomic-embed-text").strip()
        resp = self.session.post(
            f"{self.cfg.ollama_url}/api/embeddings",
            json={"model": embed_model, "prompt": text},
            timeout=30,
        )
        resp.raise_for_status()
        vec = resp.json().get("embedding", [])
        if not isinstance(vec, list) or not vec:
            raise RuntimeError("Ollama returned empty embedding vector.")
        return [float(x) for x in vec]

    @staticmethod
    def _extract_json(text: str) -> Dict[str, Any]:
        cleaned = text.strip()
        if "```" in cleaned:
            cleaned = cleaned.replace("```json", "").replace("```", "").strip()
        start = cleaned.find("{")
        end = cleaned.rfind("}")
        if start >= 0 and end > start:
            cleaned = cleaned[start : end + 1]
        parsed = json.loads(cleaned)
        if not isinstance(parsed, dict):
            raise ValueError("Expected JSON object from Ollama.")
        return parsed
