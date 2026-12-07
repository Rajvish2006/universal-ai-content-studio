"""
Visual asset and scene slide preparation for both Shorts (9:16 1080x1920)
and Long-Form YouTube / Storyteller videos (16:9 1920x1080).
"""
from __future__ import annotations

import textwrap
from pathlib import Path
from typing import Any, Dict, List, Tuple

from PIL import Image, ImageDraw, ImageFont


class VideoProcessor:
    @staticmethod
    def get_canvas_size(format_mode: str) -> Tuple[int, int]:
        if (format_mode or "").lower() in ("long_form", "long", "16:9", "landscape"):
            return (1920, 1080)
        return (1080, 1920)

    def build_scene_slides(
        self,
        scenes: List[Dict[str, Any]],
        title: str,
        output_dir: Path,
        format_mode: str = "shorts",
        source_assets: OptionalListPath = None,
    ) -> List[Path]:
        output_dir.mkdir(parents=True, exist_ok=True)
        width, height = self.get_canvas_size(format_mode)
        asset_paths = source_assets or []
        slides: List[Path] = []

        usable_scenes = scenes if scenes else [{"narration_line": title, "key_term": title}]
        for idx, scene in enumerate(usable_scenes):
            out_path = output_dir / f"slide_{idx:03d}.png"
            base_img = Image.new("RGB", (width, height), (11, 16, 32))

            if idx < len(asset_paths) and asset_paths[idx].exists():
                try:
                    loaded = Image.open(asset_paths[idx]).convert("RGB")
                    base_img = self._cover_resize(loaded, width, height)
                except Exception:
                    pass

            overlay = Image.new("RGBA", (width, height), (6, 10, 22, 130))
            composed = Image.alpha_composite(base_img.convert("RGBA"), overlay)
            draw = ImageDraw.Draw(composed)

            key_term = str(scene.get("key_term") or scene.get("chapter_title") or title).strip()[:64]
            body = str(
                scene.get("term_explanation")
                or scene.get("relevant_example")
                or scene.get("narration_line")
                or title
            ).strip()[:220]

            font_title = self._load_font(54 if width >= 1920 else 44)
            font_body = self._load_font(34 if width >= 1920 else 30)

            box_x = 90
            box_y = int(height * 0.14)
            box_w = width - 180
            box_h = int(height * 0.38)
            draw.rounded_rectangle(
                [box_x, box_y, box_x + box_w, box_y + box_h],
                radius=24,
                fill=(10, 14, 24, 215),
                outline=(56, 189, 248, 190),
                width=3,
            )

            wrapped_title = textwrap.fill(key_term, width=36 if width >= 1920 else 24)
            wrapped_body = textwrap.fill(body, width=54 if width >= 1920 else 34)
            draw.multiline_text((box_x + 42, box_y + 36), wrapped_title, fill=(248, 250, 252), font=font_title)
            draw.multiline_text((box_x + 42, box_y + 160), wrapped_body, fill=(203, 213, 225), font=font_body)

            composed.convert("RGB").save(out_path, "PNG")
            slides.append(out_path)

        return slides

    @staticmethod
    def _cover_resize(img: Image.Image, target_w: int, target_h: int) -> Image.Image:
        src_w, src_h = img.size
        scale = max(target_w / max(1, src_w), target_h / max(1, src_h))
        new_w, new_h = int(src_w * scale), int(src_h * scale)
        resized = img.resize((new_w, new_h), Image.Resampling.LANCZOS)
        left = max(0, (new_w - target_w) // 2)
        top = max(0, (new_h - target_h) // 2)
        return resized.crop((left, top, left + target_w, top + target_h))

    @staticmethod
    def _load_font(size: int) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
        for candidate in [
            "C:/Windows/Fonts/arialbd.ttf",
            "C:/Windows/Fonts/segoeui.ttf",
            "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
        ]:
            if Path(candidate).exists():
                try:
                    return ImageFont.truetype(candidate, size=size)
                except Exception:
                    pass
        return ImageFont.load_default()


OptionalListPath = List[Path] | None
