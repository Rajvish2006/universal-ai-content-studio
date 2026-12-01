import json, shutil, subprocess, tempfile
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont
from ..config import ROOT

def _ass_time(seconds: float) -> str:
    h=int(seconds//3600); m=int((seconds%3600)//60); s=seconds%60
    return f"{h}:{m:02}:{s:05.2f}"

def make_ass(script: str, path: Path, font: str="Arial", size:int=58):
    words=script.strip().split(); rows=[]
    rows.append(f"[Script Info]\nScriptType: v4.00+\nPlayResX: 1080\nPlayResY: 1920\nWrapStyle: 2\n\n[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\nStyle: Default,{font},{size},&H00FFFFFF,&H0000D8FF,&H00101010,&H99000000,1,0,1,4,1,2,90,90,250,1\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text")
    durations=[max(.18,min(.62,.19+len(w.strip(".,!?;:").strip("()[]").strip('"').strip("'"))*.035)) for w in words]
    start=0.0
    for idx in range(0,len(words),4):
        group=words[idx:idx+4]; spans=durations[idx:idx+4]; end=start+sum(spans)
        karaoke="".join("{\\kf"+str(max(1,int(d*100)))+"}"+w.replace("{","\\{").replace("}","\\}")+" " for w,d in zip(group,spans)).strip()
        rows.append(f"Dialogue: 0,{_ass_time(start)},{_ass_time(end)},Default,,0,0,0,,{karaoke}")
        start=end
    path.write_text("\n".join(rows),encoding="utf-8-sig")

def render_short(script: str, assets: list[Path], out_path: Path, title: str="", duration:int=35):
    ffmpeg=shutil.which("ffmpeg")
    if not ffmpeg: raise RuntimeError("FFmpeg was not found; install FFmpeg and reopen the studio.")
    if not assets: raise RuntimeError("Import at least one user-owned or licensed video asset before rendering.")
    for p in assets:
        if not p.exists() or p.suffix.lower() not in {".mp4",".mov",".mkv",".webm"}: raise RuntimeError(f"Unsupported or missing media file: {p.name}")
    out_path.parent.mkdir(parents=True,exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="studio-render-") as tmp:
        temp=Path(tmp); caption=temp/"captions.ass"; make_ass(script,caption)
        # Use one supplied clip in a loop; enforce a vertical frame and burn readable captions.
        cap_arg=str(caption).replace("\\","/").replace(":","\\:").replace("'","\\'")
        vf=f"scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,fps=30,ass='{cap_arg}'"
        primary=assets[0]
        enc=["-c:v","h264_nvenc","-preset","p4"]
        test=subprocess.run([ffmpeg,"-hide_banner","-f","lavfi","-i","color=c=black:s=16x16:d=0.1","-c:v","h264_nvenc","-f","null","-"],capture_output=True,text=True,timeout=30)
        if test.returncode: enc=["-c:v","libx264","-preset","veryfast"]
        cmd=[ffmpeg,"-y","-stream_loop","-1","-i",str(primary),"-t",str(duration),"-vf",vf,*enc,"-pix_fmt","yuv420p","-r","30","-c:a","aac","-ar","48000","-b:a","192k","-movflags","+faststart",str(out_path)]
        result=subprocess.run(cmd,capture_output=True,text=True,timeout=max(180,duration*15))
        if result.returncode: raise RuntimeError((result.stderr or "FFmpeg render failed")[-1800:])
        thumb=out_path.with_suffix(".jpg")
        subprocess.run([ffmpeg,"-y","-ss","1","-i",str(out_path),"-frames:v","1","-q:v","3",str(thumb)],capture_output=True,text=True,timeout=30,check=True)
    return {"path":str(out_path),"thumbnail":str(out_path.with_suffix('.jpg')),"encoder":"h264_nvenc" if enc[1]=="h264_nvenc" else "libx264","width":1080,"height":1920,"fps":30,"duration":duration,"has_audio":False}
