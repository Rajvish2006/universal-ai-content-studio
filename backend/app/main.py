from contextlib import asynccontextmanager
from pathlib import Path
from fastapi import FastAPI
from fastapi.staticfiles import StaticFiles
from fastapi.middleware.cors import CORSMiddleware
from apscheduler.schedulers.asyncio import AsyncIOScheduler
from apscheduler.triggers.interval import IntervalTrigger
from .database import Base, engine
from . import models
from .config import settings, ROOT
from .migrations import migrate_schema
from .api.routes import router
from .services.queue import run_pending

scheduler=AsyncIOScheduler(timezone=settings.timezone)
@asynccontextmanager
async def lifespan(app:FastAPI):
    (ROOT/"data"/"assets").mkdir(parents=True,exist_ok=True); (ROOT/"data"/"exports").mkdir(parents=True,exist_ok=True); (ROOT/"logs").mkdir(parents=True,exist_ok=True)
    Base.metadata.create_all(bind=engine)
    migrate_schema()
    scheduler.add_job(run_pending,IntervalTrigger(seconds=5),id="persistent_queue",replace_existing=True,max_instances=1)
    scheduler.start()
    yield
    scheduler.shutdown(wait=False)

app=FastAPI(title=settings.app_name,version="0.1.0",lifespan=lifespan)
app.mount("/exports",StaticFiles(directory=ROOT/"data"/"exports",check_dir=False),name="exports")
app.add_middleware(CORSMiddleware,allow_origins=[x.strip() for x in settings.cors_origins.split(",")],allow_credentials=True,allow_methods=["GET","POST","PATCH","DELETE"],allow_headers=["Content-Type","Authorization"])
app.include_router(router)
