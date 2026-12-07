"""
Audio synthesis (TTS) and Whisper subtitle alignment for the Windows Local Worker.
"""
from __future__ import annotations

import asyncio
import importlib
import subprocess
from pathlib import Path
from typing import Any, Dict, List, Optional

from config import WorkerConfig


class AudioProcessor:
    def __init__(self, cfg: WorkerConfig) -> None:
        self.cfg = cfg

    def synthesize_voiceover(
        self,
        text: str,
        output_audio_path: Path,
        voice_name: str = "en-US-AndrewNeural",
        language: str = "English",
    ) -> Optional[Path]:
        clean = " ".join((text or "").split()).strip()
        if not clean:
            return None

        output_audio_path.parent.mkdir(parents=True, exist_ok=True)
        resolved_voice = self._resolve_edge_voice(voice_name, language)

        # 1) Try edge-tts (natural neural voices, zero local VRAM cost)
        if importlib.util.find_spec("edge_tts") is not None:
            try:
                import edge_tts

                async def _save() -> None:
                    comm = edge_tts.Communicate(clean, resolved_voice)
                    await comm.save(str(output_audio_path))

                asyncio.run(_save())
                if output_audio_path.exists() and output_audio_path.stat().st_size > 1024:
                    return output_audio_path
            except Exception:
                pass

        # 2) Fallback: offline pyttsx3 (Windows SAPI5)
        if importlib.util.find_spec("pyttsx3") is not None:
            try:
                import pyttsx3

                wav_tmp = output_audio_path.with_suffix(".wav")
                engine = pyttsx3.init()
                engine.save_to_file(clean, str(wav_tmp))
                engine.runAndWait()
                if wav_tmp.exists() and wav_tmp.stat().st_size > 1024:
                    return wav_tmp
            except Exception:
                pass

        return None

    def transcribe_to_srt(
        self,
        audio_path: Path,
        output_srt_path: Path,
        fallback_script: str = "",
        duration_seconds: float = 35.0,
    ) -> Path:
        output_srt_path.parent.mkdir(parents=True, exist_ok=True)

        # Prefer faster-whisper on RTX 3060 / CPU if installed
        if audio_path.exists() and importlib.util.find_spec("faster_whisper") is not None:
            try:
                from faster_whisper import WhisperModel

                model = WhisperModel(self.cfg.whisper_model, device="auto", compute_type="int8")
                segments, _ = model.transcribe(str(audio_path), word_timestamps=False)
                lines: List[str] = []
                idx = 1
                for seg in segments:
                    txt = (seg.text or "").strip()
                    if not txt:
                        continue
                    lines.append(f"{idx}\n{_fmt_srt_ts(seg.start)} --> {_fmt_srt_ts(seg.end)}\n{txt}\n")
                    idx += 1
                if lines:
                    output_srt_path.write_text("\n".join(lines), encoding="utf-8")
                    return output_srt_path
            except Exception:
                pass

        # Fallback: openai-whisper CLI if installed
        if audio_path.exists():
            try:
                cmd = [
                    "whisper",
                    str(audio_path),
                    "--model",
                    self.cfg.whisper_model,
                    "--output_format",
                    "srt",
                    "--output_dir",
                    str(output_srt_path.parent),
                ]
                proc = subprocess.run(cmd, capture_output=True, text=True, timeout=180)
                produced = output_srt_path.parent / f"{audio_path.stem}.srt"
                if proc.returncode == 0 and produced.exists():
                    if produced != output_srt_path:
                        produced.replace(output_srt_path)
                    return output_srt_path
            except Exception:
                pass

        # Clean deterministic fallback SRT split from script sentences
        return self.build_clean_srt(fallback_script, output_srt_path, duration_seconds)

    def probe_duration(self, media_path: Path, default_seconds: float = 35.0) -> float:
        try:
            cmd = [
                self.cfg.ffprobe_bin,
                "-v",
                "error",
                "-show_entries",
                "format=duration",
                "-of",
                "default=noprint_wrappers=1:nokey=1",
                str(media_path),
            ]
            proc = subprocess.run(cmd, capture_output=True, text=True, timeout=15)
            val = float((proc.stdout or "").strip())
            if val > 0.5:
                return val
        except Exception:
            pass
        return default_seconds

    @staticmethod
    def build_clean_srt(script_text: str, output_srt_path: Path, duration_seconds: float) -> Path:
        words = (script_text or "Watch this breakdown.").split()
        chunks: List[str] = []
        chunk_size = 7
        for i in range(0, len(words), chunk_size):
            chunks.append(" ".join(words[i : i + chunk_size]))
        if not chunks:
            chunks = ["Watch this breakdown."]
        total_dur = max(6.0, float(duration_seconds or 35.0))
        step = total_dur / len(chunks)
        lines: List[str] = []
        for idx, chunk in enumerate(chunks, start=1):
            start = (idx - 1) * step
            end = min(total_dur, idx * step - 0.05)
            lines.append(f"{idx}\n{_fmt_srt_ts(start)} --> {_fmt_srt_ts(max(start + 0.4, end))}\n{chunk}\n")
        output_srt_path.write_text("\n".join(lines), encoding="utf-8")
        return output_srt_path

    @staticmethod
    def _resolve_edge_voice(voice_name: str, language: str) -> str:
        if "Neural" in (voice_name or ""):
            return voice_name
        lang_l = (language or "").lower()
        if "hinglish" in lang_l or "hindi" in lang_l:
            return "en-IN-PrabhatNeural"
        return "en-US-AndrewNeural"


def _fmt_srt_ts(seconds: float) -> str:
    ms_total = max(0, int(round(seconds * 1000)))
    hrs = ms_total // 3_600_000
    ms_total %= 3_600_000
    mins = ms_total // 60_000
    ms_total %= 60_000
    secs = ms_total // 1000
    ms = ms_total % 1000
    return f"{hrs:02d}:{mins:02d}:{secs:02d},{ms:03d}"
