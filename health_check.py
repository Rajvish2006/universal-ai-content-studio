import argparse, base64, os, shutil, subprocess, sys
from pathlib import Path
ROOT=Path(__file__).resolve().parent
parser=argparse.ArgumentParser();parser.add_argument('--init',action='store_true');args=parser.parse_args()
print('Python:',sys.version.split()[0], 'OK' if sys.version_info >= (3,11) else 'upgrade required')
print('Node:',shutil.which('node') or 'not found')
ffmpeg=shutil.which('ffmpeg');print('FFmpeg:',ffmpeg or 'not found (video rendering unavailable)')
if ffmpeg:
    try:
        out=subprocess.run([ffmpeg,'-hide_banner','-encoders'],capture_output=True,text=True,timeout=15).stdout
        print('NVENC:', 'h264_nvenc available' if 'h264_nvenc' in out else 'not available; CPU fallback')
    except Exception as exc: print('FFmpeg probe failed:',exc)
try:
    gpu=subprocess.run(['nvidia-smi','--query-gpu=name','--format=csv,noheader'],capture_output=True,text=True,timeout=10)
    print('NVIDIA GPU:',gpu.stdout.strip() if gpu.returncode==0 else 'not detected')
except (FileNotFoundError,subprocess.TimeoutExpired): print('NVIDIA GPU: nvidia-smi unavailable')
if args.init:
    (ROOT/'data'/'assets').mkdir(parents=True,exist_ok=True);(ROOT/'data'/'exports').mkdir(parents=True,exist_ok=True);(ROOT/'logs').mkdir(exist_ok=True)
    env=ROOT/'.env'
    if not env.exists(): shutil.copy(ROOT/'.env.example',env)
    text=env.read_text(encoding='utf-8')
    if 'APP_SECRET=\n' in text:
        key=base64.urlsafe_b64encode(os.urandom(32)).decode()
        text=text.replace('APP_SECRET=\n',f'APP_SECRET={key}\n',1);env.write_text(text,encoding='utf-8')
    print('Local data directories prepared; .env created with an encryption key.')
