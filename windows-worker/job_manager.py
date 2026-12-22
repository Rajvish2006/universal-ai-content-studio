"""
Job execution orchestrator for Windows Local AI Worker.
Handles:
- Outbound HTTPS lease polling
- Periodic background heartbeats (with GPU/RAM/Ollama status + logs)
- Local AI generation (scripts, rewrites, embeddings via Ollama)
- Audio TTS + Whisper SRT + FFmpeg NVENC rendering
- Crash/restart recovery via persisted state + server idempotency keys
- Network & Ollama connectivity monitoring with offline pending-completion flush
"""
from __future__ import annotations

import json
import logging
import socket
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Dict, List, Optional

from audio_processor import AudioProcessor
from cloud_client import CloudWorkerClient
from config import WorkerConfig
from logger import get_recent_logs
from ollama_client import OllamaClient
from render_engine import RenderEngine
from storage_client import StorageClient
from video_processor import VideoProcessor


class JobManager:
    def __init__(self, cfg: WorkerConfig, cloud: CloudWorkerClient, log: logging.Logger) -> None:
        self.cfg = cfg
        self.cloud = cloud
        self.log = log
        self.ollama = OllamaClient(cfg)
        self.audio = AudioProcessor(cfg)
        self.video = VideoProcessor()
        self.render = RenderEngine(cfg)
        self.storage = StorageClient(cfg, cloud)
        self._stop_event = threading.Event()
        self._pending_completions_file = self.cfg.work_dir / "pending_completions.json"
        self._last_online_state: Optional[bool] = None

    def stop(self) -> None:
        self._stop_event.set()

    @staticmethod
    def _check_network_online(timeout_sec: float = 2.5) -> bool:
        try:
            with socket.create_connection(("1.1.1.1", 443), timeout=timeout_sec):
                return True
        except OSError:
            return False

    def collect_telemetry(self, active_job_id: Optional[int] = None) -> Dict[str, Any]:
        hw = self.render.get_hardware_telemetry()
        ollama_health = self.ollama.health_check()
        internet_online = self._check_network_online()
        return {
            **hw,
            "internet_online": internet_online,
            "ollama_ok": ollama_health["ok"],
            "ollama_latency_ms": ollama_health["latency_ms"],
            "ollama_models": ollama_health["models"],
            "active_job_id": active_job_id,
            "device_name": self.cfg.worker_device_name,
        }

    def run_forever(self) -> None:
        self._recover_pending_state()
        self.log.info(
            "Windows Local Worker started (device=%s, primary_model=%s, cloud=%s)",
            self.cfg.worker_device_id,
            self.cfg.ollama_primary_model,
            self.cfg.cloud_api_url,
        )

        capabilities = [
            "generate_local",
            "render_local",
            "transcribe_local",
            "embed_local",
            "tts_local",
            "ollama_script",
            "ollama_embed",
            "whisper_srt",
            "tts_voiceover",
            "ffmpeg_render_shorts",
            "ffmpeg_render_long",
        ]

        offline_streak = 0
        while not self._stop_event.is_set():
            try:
                telemetry = self.collect_telemetry()
                is_online = bool(telemetry.get("internet_online", True))
                if self._last_online_state is None or self._last_online_state != is_online:
                    self.log.info(
                        "Connectivity state changed: internet=%s, ollama=%s (%s models)",
                        "online" if is_online else "offline",
                        "online" if telemetry.get("ollama_ok") else "offline",
                        len(telemetry.get("ollama_models") or []),
                    )
                    self._last_online_state = is_online

                self._flush_pending_completions()

                job = self.cloud.lease_next_job(capabilities=capabilities, telemetry=telemetry)
                offline_streak = 0
                if not job:
                    self._stop_event.wait(self.cfg.poll_interval_seconds)
                    continue

                self.execute_job(job)
            except KeyboardInterrupt:
                self.stop()
                break
            except Exception as exc:
                offline_streak = min(offline_streak + 1, 6)
                backoff = min(60, self.cfg.poll_interval_seconds * (2 ** min(offline_streak, 4)))
                if offline_streak <= 2 or offline_streak % 5 == 0:
                    self.log.warning("Worker poll retry in %ss: %s", backoff, exc)
                self._stop_event.wait(backoff)

    def execute_job(self, job: Dict[str, Any]) -> None:
        job_id = int(job.get("job_id") or job["id"])
        lease_token = str(job["lease_token"])
        job_type = str(job.get("job_type") or "render_local")
        payload = job.get("payload") or {}
        idempotency_key = str(job.get("idempotency_key") or f"wkr_{job_id}_{uuid.uuid4().hex[:12]}")

        self._save_state({"active_job_id": job_id, "job_type": job_type, "idempotency_key": idempotency_key})
        self.log.info(
            "Leased job #%s (type=%s, channel=%s)",
            job_id,
            job_type,
            job.get("channel_id") or payload.get("channel_id"),
        )

        progress_state = {"progress": 10, "stage": "leased"}
        hb_stop = threading.Event()

        def heartbeat_loop() -> None:
            while not hb_stop.wait(self.cfg.heartbeat_interval_seconds):
                try:
                    self.cloud.send_heartbeat(
                        job_id=job_id,
                        lease_token=lease_token,
                        progress=progress_state["progress"],
                        stage=progress_state["stage"],
                        telemetry=self.collect_telemetry(active_job_id=job_id),
                        logs_tail=get_recent_logs(20),
                    )
                except Exception as hb_err:
                    self.log.warning("Heartbeat failed for job #%s: %s", job_id, hb_err)

        hb_thread = threading.Thread(target=heartbeat_loop, daemon=True)
        hb_thread.start()

        try:
            if job_type in ("ollama_script", "script_rewrite", "generate_local"):
                result = self._handle_ollama_script(job, payload, progress_state)
            elif job_type in ("ollama_embed", "embed_local"):
                result = self._handle_ollama_embed(payload, progress_state)
            elif job_type in ("transcribe_local", "whisper_srt"):
                result = self._handle_transcribe_job(job_id, job, payload, progress_state)
            else:
                result = self._handle_render_job(job_id, lease_token, job, payload, progress_state)

            progress_state["progress"] = 100
            progress_state["stage"] = "completed"
            try:
                self.cloud.complete_job(
                    job_id=job_id,
                    lease_token=lease_token,
                    result=result,
                    idempotency_key=idempotency_key,
                )
                self.log.info("Completed job #%s successfully.", job_id)
            except Exception as complete_err:
                self.log.warning(
                    "Job #%s completed locally but backend report failed; queued for replay on reconnect: %s",
                    job_id,
                    complete_err,
                )
                self._enqueue_pending_completion(
                    {
                        "job_id": job_id,
                        "lease_token": lease_token,
                        "result": result,
                        "idempotency_key": idempotency_key,
                        "saved_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                    }
                )
        except Exception as exc:
            self.log.exception("Job #%s failed: %s", job_id, exc)
            try:
                self.cloud.fail_job(
                    job_id=job_id,
                    lease_token=lease_token,
                    error_message=str(exc),
                    retryable=True,
                    logs_tail=get_recent_logs(25),
                )
            except Exception as report_err:
                self.log.error("Unable to report failure for job #%s: %s", job_id, report_err)
        finally:
            hb_stop.set()
            hb_thread.join(timeout=2)
            self._clear_state()

    def _handle_ollama_script(self, job: Dict[str, Any], payload: Dict[str, Any], state: Dict[str, Any]) -> Dict[str, Any]:
        state["progress"] = 25
        state["stage"] = "ollama_generating"
        project = job.get("project") or {}
        channel = job.get("channel") or {}
        topic = str(payload.get("topic") or project.get("topic") or project.get("title") or "Creator Insight")
        language = str(payload.get("language") or project.get("language") or channel.get("language") or "English")
        format_mode = str(payload.get("format_mode") or project.get("content_format") or channel.get("content_format") or "shorts")
        requested_model = payload.get("model")

        system_prompt = (
            "You are a senior scriptwriter for YouTube & Instagram. "
            "Respond ONLY with valid JSON containing keys: title, hook, script, description, hashtags, suggested_scenes."
        )
        user_prompt = (
            f"Topic: {topic}\nLanguage: {language}\nFormat: {format_mode}\n"
            f"Channel Style: {payload.get('style_notes') or channel.get('style') or 'Crisp educational creator'}\n"
            f"RAG Context: {payload.get('rag_context', '')}\n"
            f"Rewrite/Notes: {payload.get('instructions', 'Write engaging spoken lines with concrete examples.')}"
        )
        res = self.ollama.generate_json(system_prompt=system_prompt, user_prompt=user_prompt, model=requested_model)
        draft = res["data"] if isinstance(res["data"], dict) else {}
        state["progress"] = 90
        state["stage"] = "script_ready"
        return {
            "provider": "ollama",
            "model": res["model"],
            "duration_ms": res["latency_ms"],
            "latency_ms": res["latency_ms"],
            "fallback_used": res["fallback_used"],
            "title": draft.get("title"),
            "hook": draft.get("hook"),
            "script": draft.get("script"),
            "draft": draft,
        }

    def _handle_ollama_embed(self, payload: Dict[str, Any], state: Dict[str, Any]) -> Dict[str, Any]:
        state["progress"] = 30
        state["stage"] = "embedding_chunks"
        texts = payload.get("texts") or []
        vectors: List[List[float]] = []
        for t in texts:
            vectors.append(self.ollama.embed_text(str(t), model=payload.get("model")))
        state["progress"] = 95
        state["stage"] = "embeddings_ready"
        return {
            "model": payload.get("model") or self.cfg.ollama_embed_model,
            "embeddings": vectors,
        }

    def _handle_transcribe_job(
        self,
        job_id: int,
        job: Dict[str, Any],
        payload: Dict[str, Any],
        state: Dict[str, Any],
    ) -> Dict[str, Any]:
        job_dir = self.cfg.work_dir / f"job_{job_id}"
        job_dir.mkdir(parents=True, exist_ok=True)
        project = job.get("project") or {}
        script_text = str(payload.get("script") or project.get("script") or project.get("title") or "Watch this breakdown.")
        duration_seconds = float(payload.get("duration_seconds") or project.get("duration_seconds") or 35)
        job_assets = job.get("assets") or []
        asset_ids = [int(a) for a in (payload.get("asset_ids") or [x.get("id") for x in job_assets]) if str(a).isdigit()]

        state["progress"] = 35
        state["stage"] = "transcribing_subtitles"
        downloaded = self.storage.fetch_authorized_assets(job_id, asset_ids[:1], self.cfg.work_dir)
        audio_input = downloaded[0] if downloaded else (job_dir / "missing.mp3")
        srt_path = self.audio.transcribe_to_srt(
            audio_path=audio_input,
            output_srt_path=job_dir / "captions.srt",
            fallback_script=script_text,
            duration_seconds=duration_seconds,
        )
        srt_content = srt_path.read_text(encoding="utf-8") if srt_path.exists() else ""
        state["progress"] = 92
        state["stage"] = "subtitles_ready"
        return {
            "srt_content": srt_content,
            "subtitles_generated": bool(srt_content),
            "model": f"whisper-{self.cfg.whisper_model}",
        }

    def _handle_render_job(
        self,
        job_id: int,
        lease_token: str,
        job: Dict[str, Any],
        payload: Dict[str, Any],
        state: Dict[str, Any],
    ) -> Dict[str, Any]:
        job_dir = self.cfg.work_dir / f"job_{job_id}"
        job_dir.mkdir(parents=True, exist_ok=True)

        project = job.get("project") or {}
        channel = job.get("channel") or {}
        job_assets = job.get("assets") or []

        title = str(payload.get("title") or project.get("title") or payload.get("topic") or project.get("topic") or f"Content #{job_id}")
        script_text = str(payload.get("script") or project.get("script") or title)
        language = str(payload.get("language") or project.get("language") or channel.get("language") or "English")
        voice_name = str(payload.get("voice_name") or "en-US-AndrewNeural")
        format_mode = str(payload.get("format_mode") or project.get("content_format") or channel.get("content_format") or "shorts")
        target_dur = float(payload.get("duration_seconds") or project.get("duration_seconds") or (480 if format_mode == "long_form" else 35))
        scenes = payload.get("suggested_scenes") or project.get("scenes") or []
        asset_ids = [int(a) for a in (payload.get("asset_ids") or [x.get("id") for x in job_assets]) if str(a).isdigit()]

        state["progress"] = 18
        state["stage"] = "fetching_assets"
        downloaded_assets = self.storage.fetch_authorized_assets(job_id, asset_ids, self.cfg.work_dir)

        state["progress"] = 32
        state["stage"] = "synthesizing_voice"
        audio_path = self.audio.synthesize_voiceover(
            text=script_text,
            output_audio_path=job_dir / "voiceover.mp3",
            voice_name=voice_name,
            language=language,
        )
        if audio_path and audio_path.exists():
            target_dur = max(target_dur, self.audio.probe_duration(audio_path, target_dur))

        state["progress"] = 48
        state["stage"] = "transcribing_subtitles"
        srt_path = self.audio.transcribe_to_srt(
            audio_path=audio_path or (job_dir / "missing.mp3"),
            output_srt_path=job_dir / "captions.srt",
            fallback_script=script_text,
            duration_seconds=target_dur,
        )

        state["progress"] = 62
        state["stage"] = "building_scenes"
        slides = self.video.build_scene_slides(
            scenes=scenes,
            title=title,
            output_dir=job_dir / "slides",
            format_mode=format_mode,
            source_assets=downloaded_assets,
        )

        state["progress"] = 74
        state["stage"] = "ffmpeg_rendering"
        width, height = self.video.get_canvas_size(format_mode)
        output_mp4 = job_dir / f"render_{job_id}.mp4"
        render_info = self.render.render_video(
            slides=slides,
            audio_path=audio_path,
            srt_path=srt_path,
            output_mp4_path=output_mp4,
            duration_seconds=target_dur,
            width=width,
            height=height,
            on_progress=lambda p: state.update({"progress": max(state["progress"], p)}),
        )

        state["progress"] = 92
        state["stage"] = "uploading_artifacts"
        uploads = self.storage.upload_rendered_outputs(
            job_id=job_id,
            lease_token=lease_token,
            mp4_path=output_mp4,
            srt_path=srt_path,
            signed_video_upload_url=payload.get("signed_video_upload_url"),
            signed_srt_upload_url=payload.get("signed_srt_upload_url"),
        )

        return {
            "encoder": render_info.get("encoder"),
            "duration_seconds": render_info.get("duration_seconds"),
            "render": render_info,
            "uploads": uploads,
            "voice_generated": bool(audio_path),
            "subtitles_generated": srt_path.exists(),
        }

    def _save_state(self, data: Dict[str, Any]) -> None:
        self.cfg.state_file.write_text(json.dumps(data, indent=2), encoding="utf-8")

    def _clear_state(self) -> None:
        if self.cfg.state_file.exists():
            self.cfg.state_file.unlink(missing_ok=True)

    def _load_pending_completions(self) -> List[Dict[str, Any]]:
        if not self._pending_completions_file.exists():
            return []
        try:
            data = json.loads(self._pending_completions_file.read_text(encoding="utf-8"))
            return data if isinstance(data, list) else []
        except Exception:
            return []

    def _enqueue_pending_completion(self, entry: Dict[str, Any]) -> None:
        items = self._load_pending_completions()
        items = [x for x in items if x.get("idempotency_key") != entry.get("idempotency_key")]
        items.append(entry)
        self._pending_completions_file.write_text(json.dumps(items[-50:], indent=2), encoding="utf-8")

    def _flush_pending_completions(self) -> None:
        items = self._load_pending_completions()
        if not items:
            return
        remaining: List[Dict[str, Any]] = []
        for entry in items:
            try:
                self.cloud.complete_job(
                    job_id=int(entry["job_id"]),
                    lease_token=str(entry["lease_token"]),
                    result=entry.get("result") or {},
                    idempotency_key=str(entry["idempotency_key"]),
                )
                self.log.info("Replayed cached completion for job #%s after reconnect.", entry.get("job_id"))
            except Exception as exc:
                msg = str(exc)
                if "409" in msg or "404" in msg:
                    self.log.info("Dropping stale cached completion for job #%s (%s).", entry.get("job_id"), msg)
                else:
                    remaining.append(entry)
        if remaining:
            self._pending_completions_file.write_text(json.dumps(remaining, indent=2), encoding="utf-8")
        elif self._pending_completions_file.exists():
            self._pending_completions_file.unlink(missing_ok=True)

    def _recover_pending_state(self) -> None:
        self._flush_pending_completions()
        if not self.cfg.state_file.exists():
            return
        try:
            prev = json.loads(self.cfg.state_file.read_text(encoding="utf-8"))
            self.log.warning(
                "Recovered after Windows restart; previous in-flight job #%s will be cleanly re-leased by cloud queue once lease expires.",
                prev.get("active_job_id"),
            )
        except Exception:
            pass
        finally:
            self._clear_state()
