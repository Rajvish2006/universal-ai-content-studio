from pathlib import Path
from pydantic_settings import BaseSettings, SettingsConfigDict

ROOT = Path(__file__).resolve().parents[2]

class Settings(BaseSettings):
    app_name: str = "Universal AI Content Studio"
    database_url: str = f"sqlite:///{(ROOT / 'data' / 'studio.db').as_posix()}"
    app_secret: str = ""
    cors_origins: str = "http://127.0.0.1:5173,http://localhost:5173"
    simulation_mode: bool = True
    automation_enabled: bool = False
    render_workers: int = 1
    timezone: str = "Asia/Kolkata"
    ollama_url: str = "http://127.0.0.1:11434"
    ollama_model: str = "llama3.2"
    google_client_id: str = ""
    google_client_secret: str = ""
    google_redirect_uri: str = "http://127.0.0.1:8000/api/oauth/youtube/callback"
    meta_app_id: str = ""
    meta_app_secret: str = ""
    meta_redirect_uri: str = "http://127.0.0.1:8000/api/oauth/instagram/callback"
    meta_api_version: str = "v27.0"
    model_config = SettingsConfigDict(env_file=ROOT / ".env", extra="ignore")

settings = Settings()
