from datetime import datetime, timezone
from sqlalchemy import select
from ..database import SessionLocal
from ..models import PublishingJob, SystemLog
from .ai import generate_script

async def run_pending():
    db = SessionLocal()
    active_job_id = None
    try:
        job = db.scalar(select(PublishingJob).where(PublishingJob.status == "pending").order_by(PublishingJob.created_at).limit(1))
        if not job: return
        active_job_id = job.id
        job.status = "researching"; job.stage = "scripting"; db.commit()
        from ..models import Channel, ContentProject, Niche
        channel = db.get(Channel, job.channel_id); niche = db.get(Niche, channel.niche_id)
        project = db.get(ContentProject, job.content_id)
        result = await generate_script(niche=niche.name, topic=project.topic, language=project.language, style=channel.style, audience=channel.audience, duration=35)
        project.title = result.get("title", project.topic); project.script = result.get("script", ""); project.description = result.get("description", ""); project.hashtags = result.get("hashtags", [])
        project.status = "ready"; job.status = "ready"; job.stage = "quality_check"; job.updated_at = datetime.now(timezone.utc)
        db.add(SystemLog(component="pipeline", channel_id=channel.id, message=f"Draft generated for {channel.name}; review required before publishing."))
        db.commit()
    except Exception as exc:
        db.rollback()
        # A failing item is retained and observable; bounded retry policy is explicit.
        job = db.get(PublishingJob,active_job_id) if active_job_id else None
        if job:
            job.attempts += 1; job.error = str(exc)[:1000]; job.status = "failed" if job.attempts >= 3 else "pending"; db.commit()
    finally: db.close()
