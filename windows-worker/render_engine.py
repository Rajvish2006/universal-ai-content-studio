"""
FFmpeg GPU/CPU video render engine + RTX 3060 / system RAM hardware telemetry.
"""
from __future__ import annotations

import os
import shutil
import subprocess
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional

import psutil

from config import WorkerConfig


class RenderEngine:
    def __init__(self, cfg: WorkerConfig) -> None:
        self.cfg = cfg

    def get_hardware_telemetry(self) -> Dict[str, Any]:
        vm = psutil.virtual_memory()
        telemetry: Dict[str, Any] = {
            "ram_total_gb": round(vm.total / (1024 ** 3), 2),
            "ram_used_gb": round(vm.used / (1024 ** 3), 2),
            "ram_percent": vm.percent,
            "cpu_percent": psutil.cpu_percent(interval=0.1),
            "gpu_available": False,
            "gpu_name": None,
            "gpu_vram_used_mb": None,
            "gpu_vram_total_mb": None,
            "gpu_utilization_percent": None,
            "gpu_temp_c": None,
            "nvenc_ready": self.is_nvenc_available(),
        }

        if shutil.which("nvidia-smi"):
            try:
                proc = subprocess.run(
                    [
                        "nvidia-smi",
                        "--query-gpu=name,memory.used,memory.total,utilization.gpu,temperature.gpu",
                        "--format=csv,noheader,nounits",
                    ],
                    capture_output=True,
                    text=True,
                    timeout=5,
                )
                if proc.returncode == 0 and proc.stdout.strip():
                    parts = [p.strip() for p in proc.stdout.strip().splitlines()[0].split(",")]
                    if len(parts) >= 5:
                        telemetry.update(
                            {
                                "gpu_available": True,
                                "gpu_name": parts[0],
                                "gpu_vram_used_mb": int(float(parts[1])),
                                "gpu_vram_total_mb": int(float(parts[2])),
                                "gpu_utilization_percent": int(float(parts[3])),
                                "gpu_temp_c": int(float(parts[4])),
                            }
                        )
            except Exception:
                pass
        return telemetry

    def is_nvenc_available(self) -> bool:
        if not self.cfg.prefer_nvenc or not shutil.which(self.cfg.ffmpeg_bin):
            return False
        try:
            proc = subprocess.run(
                [self.cfg.ffmpeg_bin, "-hide_banner", "-encoders"],
                capture_output=True,
                text=True,
                timeout=8,
            )
            return "h264_nvenc" in (proc.stdout or "")
        except Exception:
            return False

    def render_video(
        self,
        slides: List[Path],
        audio_path: Optional[Path],
        srt_path: Optional[Path],
        output_mp4_path: Path,
        duration_seconds: float,
        width: int = 1080,
        height: int = 1920,
        on_progress: Optional[Callable[[int], None]] = None,
    ) -> Dict[str, Any]:
        if not slides:
            raise ValueError("At least one slide image is required to render.")
        output_mp4_path.parent.mkdir(parents=True, exist_ok=True)
        total_dur = max(6.0, float(duration_seconds or 35.0))
        slide_dur = total_dur / len(slides)

        concat_file = output_mp4_path.with_suffix(".concat.txt")
        lines: List[str] = []
        for s in slides:
            escaped = str(s.resolve()).replace("\\", "/").replace("'", "'\\''")
            lines.append(f"file '{escaped}'")
            lines.append(f"duration {slide_dur:.3f}")
        last_escaped = str(slides[-1].resolve()).replace("\\", "/").replace("'", "'\\''")
        lines.append(f"file '{last_escaped}'")
        concat_file.write_text("\n".join(lines) + "\n", encoding="utf-8")

        encoder = "h264_nvenc" if self.is_nvenc_available() else "libx264"
        try:
            self._run_ffmpeg(
                concat_file=concat_file,
                audio_path=audio_path,
                srt_path=srt_path,
                output_mp4_path=output_mp4_path,
                total_dur=total_dur,
                width=width,
                height=height,
                encoder=encoder,
                on_progress=on_progress,
            )
        except Exception:
            if encoder == "h264_nvenc":
                encoder = "libx264"
                self._run_ffmpeg(
                    concat_file=concat_file,
                    audio_path=audio_path,
                    srt_path=srt_path,
                    output_mp4_path=output_mp4_path,
                    total_dur=total_dur,
                    width=width,
                    height=height,
                    encoder="libx264",
                    on_progress=on_progress,
                )
            else:
                raise
        finally:
            if concat_file.exists():
                concat_file.unlink(missing_ok=True)

        return {
            "output_path": str(output_mp4_path),
            "encoder": encoder,
            "width": width,
            "height": height,
            "duration_seconds": total_dur,
            "file_size_bytes": output_mp4_path.stat().st_size,
        }

    def _run_ffmpeg(
        self,
        concat_file: Path,
        audio_path: Optional[Path],
        srt_path: Optional[Path],
        output_mp4_path: Path,
        total_dur: float,
        width: int,
        height: int,
        encoder: str,
        on_progress: Optional[Callable[[int], None]] = None,
    ) -> None:
        vf_parts = [f"scale={width}:{height}:force_original_aspect_ratio=decrease", f"pad={width}:{height}:(ow-iw)/2:(oh-ih)/2", "fps=24"]
        if srt_path and srt_path.exists():
            escaped_srt = (
                str(srt_path.resolve())
                .replace("\\", "/")
                .replace(":", "\\:")
                .replace("'", "\\'")
            )
            font_name = "Arial" if os.name == "nt" else "DejaVu Sans"
            vf_parts.append(
                f"subtitles='{escaped_srt}':force_style='FontName={font_name},FontSize=15,PrimaryColour=&H00FFFFFF,OutlineColour=&H00000000,BorderStyle=3,Outline=1,Alignment=2,MarginV=70'"
            )

        cmd = [
            self.cfg.ffmpeg_bin,
            "-y",
            "-f",
            "concat",
            "-safe",
            "0",
            "-i",
            str(concat_file),
        ]
        if audio_path and audio_path.exists():
            cmd.extend(["-i", str(audio_path)])
        else:
            cmd.extend(["-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo"])

        cmd.extend(
            [
                "-vf",
                ",".join(vf_parts),
                "-t",
                f"{total_dur:.2f}",
                "-map",
                "0:v:0",
                "-map",
                "1:a:0",
                "-c:v",
                encoder,
                "-preset",
                "p4" if encoder == "h264_nvenc" else "fast",
                "-pix_fmt",
                "yuv420p",
                "-c:a",
                "aac",
                "-ar",
                "48000",
                "-b:a",
                "128k",
                "-movflags",
                "+faststart",
                str(output_mp4_path),
            ]
        )

        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=max(300, int(total_dur * 5)))
        if proc.returncode != 0 or not output_mp4_path.exists():
            raise RuntimeError(f"FFmpeg ({encoder}) failed: {proc.stderr[-500:]}")
        if on_progress:
            on_progress(95)
