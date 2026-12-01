from fastapi.testclient import TestClient
from app.main import app
from app.services.oauth import make_state, read_state
from app.services.security import encrypt_token, decrypt_token
from app.services.render import make_ass
from cryptography.fernet import Fernet
from pathlib import Path
import pytest
import shutil, subprocess
from app.services.render import render_short

@pytest.fixture(autouse=True)
def local_test_key(monkeypatch):
    monkeypatch.setattr("app.services.security.settings.app_secret",Fernet.generate_key().decode())
    monkeypatch.setattr("app.services.oauth.settings.app_secret",Fernet.generate_key().decode())

def test_health():
    with TestClient(app) as client:
        response=client.get("/api/health")
        assert response.status_code==200
        assert response.json()["status"]=="ok"

def test_sensitive_default_niches():
    with TestClient(app) as client:
        rows=client.get("/api/niches").json()
        assert any(x["name"]=="Finance" and x["sensitivity"]=="high" for x in rows)

def test_signed_oauth_state_rejects_tampering():
    state=make_state("youtube",73)
    assert read_state(state,"youtube")==73
    with pytest.raises(Exception): read_state(state+"x","youtube")

def test_token_encryption_round_trip():
    secret="refresh-token-test-only"
    encrypted=encrypt_token(secret)
    assert encrypted!=secret
    assert decrypt_token(encrypted)==secret

def test_ass_subtitles_have_timed_dialogue(tmp_path:Path):
    dest=tmp_path/"sample.ass"
    make_ass("A short script with highlighted ideas",dest)
    result=dest.read_text(encoding="utf-8-sig")
    assert "[Events]" in result and "Dialogue:" in result

def test_ffmpeg_vertical_render_and_thumbnail(tmp_path:Path):
    ffmpeg=shutil.which("ffmpeg")
    if not ffmpeg: pytest.skip("FFmpeg is not installed")
    source=tmp_path/"owned-clip.mp4"; output=tmp_path/"vertical.mp4"
    result=subprocess.run([ffmpeg,"-y","-f","lavfi","-i","color=c=navy:s=320x240:r=30","-t","2","-c:v","libx264","-pix_fmt","yuv420p",str(source)],capture_output=True,text=True,timeout=45)
    if result.returncode: pytest.skip("This FFmpeg build cannot generate the synthetic test fixture")
    rendered=render_short("An original short with reviewed captions",[source],output,duration=2)
    assert output.exists() and Path(rendered["thumbnail"]).exists()
    assert rendered["width"]==1080 and rendered["height"]==1920 and rendered["fps"]==30
