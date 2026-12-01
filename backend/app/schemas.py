from datetime import datetime
from pydantic import BaseModel, Field, ConfigDict

class NicheCreate(BaseModel):
    name: str = Field(min_length=2, max_length=100)
    description: str = ""
    sensitivity: str = "standard"

class ChannelCreate(BaseModel):
    name: str = Field(min_length=1, max_length=160)
    platform: str
    niche_id: int
    language: str = "English"
    audience: str = ""
    style: str = "Educational"
    posts_per_day: int = Field(default=1, ge=1, le=20)
    preferred_times: list[str] = ["12:30"]
    timezone: str = "Asia/Kolkata"
    automation_mode: str = "manual"

class ChannelOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: int; name: str; platform: str; external_id: str | None; niche_id: int
    language: str; audience: str; style: str; posts_per_day: int; preferred_times: list
    timezone: str; automation_mode: str; active: bool; created_at: datetime

class GenerateRequest(BaseModel):
    channel_id: int
    topic: str = Field(min_length=3, max_length=300)
    language: str | None = None
    style: str | None = None
    duration_seconds: int = Field(default=35, ge=20, le=60)

class YouTubePublishRequest(BaseModel):
    privacy_status: str = Field(default="private", pattern="^(private|unlisted|public)$")
    scheduled_at: datetime | None = None

class JobOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: int; channel_id: int; content_id: int | None; status: str; stage: str
    scheduled_at: datetime | None; attempts: int; error: str | None; created_at: datetime
