import uuid
import json
import os
import secrets
from pathlib import Path
from datetime import datetime, timezone
from fastapi import APIRouter, Depends, HTTPException, UploadFile, File, Form, Request
from fastapi.responses import RedirectResponse
from sqlalchemy import select, func
from sqlalchemy.orm import Session
from ..database import get_db
from ..models import Niche, Channel, PlatformAccount, Trend, ContentProject, PublishingJob, SystemLog, MediaAsset
from ..schemas import NicheCreate, ChannelCreate, ChannelOut, GenerateRequest, JobOut, YouTubePublishRequest
from ..services.research import discover
from ..services.queue import run_pending
from ..config import settings
from ..services.security import encrypt_token
from ..services.oauth import youtube_auth_url, youtube_flow, instagram_auth_url, read_state
from ..services.render import render_short
from ..config import ROOT
from ..services.youtube import upload_short
from googleapiclient.errors import HttpError
import httpx

router = APIRouter(prefix="/api")
DEFAULT_NICHES = ["Gaming","Technology","Artificial Intelligence","Business","Finance","Education","Motivation","Facts","History","Science","Entertainment","Movies and entertainment news","Anime","Sports","Cricket","Football","Fitness","Health education","Travel","Food","Cooking","Lifestyle","Fashion","Automobile","Real estate","News and current affairs","Personal development","Other"]

@router.get("/health")
def health(): return {"status":"ok","simulation_mode":settings.simulation_mode,"automation_enabled":settings.automation_enabled}

@router.get("/dashboard")
def dashboard(db: Session = Depends(get_db)):
    channels = db.scalars(select(Channel)).all()
    return {"total_channels":len(channels),"active_channels":sum(c.active for c in channels),"generated_today":db.scalar(select(func.count(ContentProject.id)).where(ContentProject.status.in_(["ready","draft"]))) or 0,"published_today":db.scalar(select(func.count(PublishingJob.id)).where(PublishingJob.status=="published")) or 0,"pending_jobs":db.scalar(select(func.count(PublishingJob.id)).where(PublishingJob.status.in_(["pending","researching","scripting","rendering","scheduled"]))) or 0,"failed_jobs":db.scalar(select(func.count(PublishingJob.id)).where(PublishingJob.status=="failed")) or 0,"simulation_mode":settings.simulation_mode,"automation_enabled":settings.automation_enabled}

@router.get("/niches")
def niches(db: Session=Depends(get_db)):
    if not db.scalar(select(func.count(Niche.id))):
        db.add_all([Niche(name=n, sensitivity="high" if n in {"Finance","Health education","News and current affairs"} else "standard") for n in DEFAULT_NICHES]); db.commit()
    return db.scalars(select(Niche).order_by(Niche.name)).all()

@router.post("/niches")
def add_niche(payload:NicheCreate, db:Session=Depends(get_db)):
    obj=Niche(**payload.model_dump()); db.add(obj)
    try: db.commit(); db.refresh(obj)
    except Exception: db.rollback(); raise HTTPException(409,"Niche already exists")
    return obj

@router.get("/channels",response_model=list[ChannelOut])
def channels(db:Session=Depends(get_db)): return db.scalars(select(Channel).order_by(Channel.created_at.desc())).all()

@router.post("/channels",response_model=ChannelOut)
def add_channel(payload:ChannelCreate, db:Session=Depends(get_db)):
    if payload.platform.lower() not in ("youtube","instagram"): raise HTTPException(422,"Platform must be youtube or instagram")
    if not db.get(Niche,payload.niche_id): raise HTTPException(404,"Niche not found")
    obj=Channel(**payload.model_dump(),platform=payload.platform.lower()); db.add(obj); db.flush(); db.add(PlatformAccount(channel_id=obj.id)); db.commit(); db.refresh(obj); return obj

@router.patch("/channels/{channel_id}")
def update_channel(channel_id:int, patch:dict, db:Session=Depends(get_db)):
    obj=db.get(Channel,channel_id)
    if not obj: raise HTTPException(404,"Channel not found")
    allowed={"name","niche_id","language","audience","style","voice","subtitle_style","posts_per_day","preferred_times","timezone","automation_mode","active"}
    for key,value in patch.items():
        if key in allowed: setattr(obj,key,value)
    db.commit(); db.refresh(obj); return obj

@router.delete("/channels/{channel_id}")
def delete_channel(channel_id:int, db:Session=Depends(get_db)):
    obj=db.get(Channel,channel_id)
    if not obj: raise HTTPException(404,"Channel not found")
    db.delete(obj); db.commit(); return {"deleted":True}

@router.post("/trends/discover/{niche_id}")
async def refresh_trends(niche_id:int, db:Session=Depends(get_db)):
    niche=db.get(Niche,niche_id)
    if not niche: raise HTTPException(404,"Niche not found")
    found=await discover(niche.name); count=0
    for item in found:
        if db.scalar(select(Trend.id).where(Trend.niche_id==niche_id,Trend.source_url==item["source_url"])): continue
        db.add(Trend(niche_id=niche_id,**item)); count+=1
    db.commit(); return {"discovered":count,"niche":niche.name,"source_count":len(found)}

@router.get("/trends")
def trends(niche_id:int|None=None, db:Session=Depends(get_db)):
    q=select(Trend).order_by(Trend.discovered_at.desc()).limit(100)
    if niche_id: q=q.where(Trend.niche_id==niche_id)
    return db.scalars(q).all()

@router.post("/content/generate")
def queue_content(payload:GenerateRequest, db:Session=Depends(get_db)):
    channel=db.get(Channel,payload.channel_id)
    if not channel: raise HTTPException(404,"Channel not found")
    project=ContentProject(channel_id=channel.id,topic=payload.topic,language=payload.language or channel.language,status="queued")
    db.add(project); db.flush()
    key=f"{channel.id}:{uuid.uuid4()}"
    job=PublishingJob(channel_id=channel.id,content_id=project.id,idempotency_key=key,status="pending",stage="researching")
    db.add(job); db.add(SystemLog(component="pipeline",channel_id=channel.id,message=f"Content draft queued: {payload.topic}")); db.commit(); db.refresh(job)
    return {"job_id":job.id,"status":job.status,"simulation_mode":settings.simulation_mode}

@router.get("/jobs",response_model=list[JobOut])
def jobs(db:Session=Depends(get_db)): return db.scalars(select(PublishingJob).order_by(PublishingJob.created_at.desc()).limit(100)).all()

@router.post("/jobs/{job_id}/run")
async def run_job(job_id:int, db:Session=Depends(get_db)):
    obj=db.get(PublishingJob,job_id)
    if not obj: raise HTTPException(404,"Job not found")
    if obj.status not in ("pending","failed"): raise HTTPException(409,f"Job is {obj.status}")
    obj.status="pending"; db.commit(); await run_pending(); db.refresh(obj); return {"id":obj.id,"status":obj.status,"stage":obj.stage}

@router.get("/content")
def content(channel_id:int|None=None,db:Session=Depends(get_db)):
    q=select(ContentProject).order_by(ContentProject.created_at.desc()).limit(100)
    if channel_id: q=q.where(ContentProject.channel_id==channel_id)
    return [{"id":x.id,"channel_id":x.channel_id,"trend_id":x.trend_id,"title":x.title,"topic":x.topic,"language":x.language,"script":x.script,"description":x.description,"hashtags":x.hashtags,"status":x.status,"rendered_url":f"/exports/channel-{x.channel_id}/content-{x.id}.mp4" if x.rendered_path else None,"created_at":x.created_at} for x in db.scalars(q).all()]

@router.get("/logs")
def logs(db:Session=Depends(get_db)): return db.scalars(select(SystemLog).order_by(SystemLog.created_at.desc()).limit(100)).all()

@router.get("/settings")
def get_settings(): return {"simulation_mode":settings.simulation_mode,"automation_enabled":settings.automation_enabled,"timezone":settings.timezone,"render_workers":settings.render_workers,"ollama_model":settings.ollama_model,"google_configured":bool(settings.google_client_id and settings.google_client_secret),"meta_configured":bool(settings.meta_app_id and settings.meta_app_secret)}

@router.get("/oauth/youtube/start")
def youtube_start(channel_id:int,db:Session=Depends(get_db)):
    channel=db.get(Channel,channel_id)
    if not channel or channel.platform!="youtube": raise HTTPException(404,"Select an existing YouTube channel profile")
    return RedirectResponse(youtube_auth_url(channel_id))

@router.get("/oauth/youtube/callback")
def youtube_callback(request:Request,db:Session=Depends(get_db)):
    state=request.query_params.get("state",""); channel_id=read_state(state,"youtube")
    channel=db.get(Channel,channel_id)
    if not channel or channel.platform!="youtube": raise HTTPException(400,"OAuth state channel is no longer available")
    flow=youtube_flow(state)
    try:
        flow.fetch_token(authorization_response=str(request.url))
        creds=flow.credentials
        from googleapiclient.discovery import build
        service=build("youtube","v3",credentials=creds,cache_discovery=False)
        response=service.channels().list(part="snippet",mine=True).execute()
        items=response.get("items",[])
        if not items: raise HTTPException(400,"No YouTube channel was returned for this Google account")
        item=items[0]
        account=db.scalar(select(PlatformAccount).where(PlatformAccount.channel_id==channel.id))
        account.token_ciphertext=encrypt_token(creds.to_json()); account.connected=True; account.account_label=item["snippet"].get("title","")
        channel.external_id=item["id"]; channel.name=channel.name or account.account_label
        db.add(SystemLog(component="oauth",channel_id=channel.id,message="YouTube account authorization completed.")); db.commit()
        return RedirectResponse("http://127.0.0.1:5173/?connected=youtube")
    except HTTPException: raise
    except Exception as exc:
        db.rollback(); raise HTTPException(400,f"YouTube authorization failed: {str(exc)[:300]}") from exc

@router.get("/oauth/instagram/start")
def instagram_start(channel_id:int,db:Session=Depends(get_db)):
    channel=db.get(Channel,channel_id)
    if not channel or channel.platform!="instagram": raise HTTPException(404,"Select an existing Instagram channel profile")
    return RedirectResponse(instagram_auth_url(channel_id))

@router.get("/oauth/instagram/callback")
async def instagram_callback(request:Request,db:Session=Depends(get_db)):
    state=request.query_params.get("state",""); channel_id=read_state(state,"instagram")
    channel=db.get(Channel,channel_id)
    if not channel or channel.platform!="instagram": raise HTTPException(400,"OAuth state channel is no longer available")
    if request.query_params.get("error"): raise HTTPException(400,"Instagram authorization was declined")
    code=request.query_params.get("code")
    if not code: raise HTTPException(400,"Instagram did not return an authorization code")
    try:
        async with httpx.AsyncClient(timeout=25) as client:
            token_res=await client.post("https://api.instagram.com/oauth/access_token",data={"client_id":settings.meta_app_id,"client_secret":settings.meta_app_secret,"grant_type":"authorization_code","redirect_uri":settings.meta_redirect_uri,"code":code})
            token_res.raise_for_status(); token_data=token_res.json(); token=token_data["access_token"]
            profile=await client.get(f"https://graph.instagram.com/{settings.meta_api_version}/me",params={"fields":"user_id,username,account_type","access_token":token})
            profile.raise_for_status(); profile_data=profile.json()
        if profile_data.get("account_type") not in ("BUSINESS","MEDIA_CREATOR",None): raise HTTPException(400,"Instagram account must be a professional Creator or Business account")
        account=db.scalar(select(PlatformAccount).where(PlatformAccount.channel_id==channel.id))
        token_data["profile"]=profile_data
        account.token_ciphertext=encrypt_token(json.dumps(token_data)); account.connected=True; account.account_label=profile_data.get("username","")
        channel.external_id=str(profile_data.get("user_id",profile_data.get("id","")))
        db.add(SystemLog(component="oauth",channel_id=channel.id,message="Instagram professional account authorization completed.")); db.commit()
        return RedirectResponse("http://127.0.0.1:5173/?connected=instagram")
    except HTTPException: raise
    except Exception as exc:
        db.rollback(); raise HTTPException(400,f"Instagram authorization failed: {str(exc)[:300]}") from exc

@router.get("/oauth/accounts")
def oauth_accounts(db:Session=Depends(get_db)):
    rows=db.scalars(select(PlatformAccount)).all()
    return [{"channel_id":a.channel_id,"connected":a.connected,"account_label":a.account_label,"updated_at":a.updated_at} for a in rows]

@router.post("/oauth/{channel_id}/disconnect")
def disconnect_account(channel_id:int,db:Session=Depends(get_db)):
    account=db.scalar(select(PlatformAccount).where(PlatformAccount.channel_id==channel_id))
    if not account: raise HTTPException(404,"No account connection exists for this channel")
    account.connected=False; account.token_ciphertext=None; account.account_label=""
    db.add(SystemLog(component="oauth",channel_id=channel_id,message="Platform account disconnected; stored token removed.")); db.commit()
    return {"disconnected":True}

@router.post("/assets/import")
async def import_asset(channel_id:int=Form(...),rights:str=Form("user_owned"),file:UploadFile=File(...),db:Session=Depends(get_db)):
    channel=db.get(Channel,channel_id)
    if not channel: raise HTTPException(404,"Channel not found")
    if rights not in ("user_owned","licensed","original_ai"): raise HTTPException(422,"Rights must be user_owned, licensed, or original_ai")
    suffix=Path(file.filename or "").suffix.lower()
    if suffix not in (".mp4",".mov",".mkv",".webm"): raise HTTPException(415,"Import MP4, MOV, MKV, or WebM video files")
    folder=ROOT/"data"/"assets"/f"channel-{channel.id}"; folder.mkdir(parents=True,exist_ok=True)
    dest=folder/f"{secrets.token_hex(10)}{suffix}"; total=0
    try:
        with dest.open("wb") as output:
            while chunk:=await file.read(1024*1024):
                total+=len(chunk)
                if total>512*1024*1024: raise HTTPException(413,"Media imports are limited to 512 MB")
                output.write(chunk)
        asset=MediaAsset(channel_id=channel.id,path=str(dest),asset_type="video",rights=rights,metadata_json={"filename":Path(file.filename or dest.name).name,"bytes":total})
        db.add(asset); db.commit(); db.refresh(asset); return {"id":asset.id,"channel_id":channel.id,"filename":asset.metadata_json["filename"],"bytes":total,"rights":rights}
    except Exception:
        dest.unlink(missing_ok=True); raise

@router.get("/assets")
def assets(channel_id:int|None=None,db:Session=Depends(get_db)):
    q=select(MediaAsset).order_by(MediaAsset.created_at.desc())
    if channel_id is not None: q=q.where(MediaAsset.channel_id==channel_id)
    return db.scalars(q.limit(200)).all()

@router.post("/content/{content_id}/render")
async def render_content(content_id:int,db:Session=Depends(get_db)):
    project=db.get(ContentProject,content_id)
    if not project: raise HTTPException(404,"Content draft not found")
    media=db.scalars(select(MediaAsset).where(MediaAsset.channel_id==project.channel_id,MediaAsset.asset_type=="video").order_by(MediaAsset.created_at)).all()
    if not media: raise HTTPException(409,"Import at least one authorized video asset for this channel before rendering")
    output=ROOT/"data"/"exports"/f"channel-{project.channel_id}"/f"content-{project.id}.mp4"
    project.status="rendering"; db.commit()
    try:
        import asyncio
        result=await asyncio.to_thread(render_short,project.script,[Path(a.path) for a in media],output,project.title,35)
        project.rendered_path=result["path"]; project.status="ready"; db.add(SystemLog(component="renderer",channel_id=project.channel_id,message=f"Rendered content #{project.id} using {result['encoder']}.")); db.commit()
        return {"content_id":project.id,**result,"url":f"/exports/channel-{project.channel_id}/content-{project.id}.mp4"}
    except Exception as exc:
        db.rollback(); current=db.get(ContentProject,content_id); current.status="failed"; db.commit(); db.add(SystemLog(level="ERROR",component="renderer",channel_id=project.channel_id,message=f"Render failed for content #{content_id}: {str(exc)[:600]}")); db.commit(); raise HTTPException(500,f"Render failed: {str(exc)[:500]}") from exc

@router.post("/publish/youtube/{content_id}")
def publish_youtube(content_id:int,payload:YouTubePublishRequest,db:Session=Depends(get_db)):
    project=db.get(ContentProject,content_id)
    if not project: raise HTTPException(404,"Content item not found")
    channel=db.get(Channel,project.channel_id)
    if channel.platform!="youtube": raise HTTPException(422,"This content is not assigned to a YouTube channel")
    account=db.scalar(select(PlatformAccount).where(PlatformAccount.channel_id==channel.id))
    if not account or not account.connected: raise HTTPException(409,"Connect this YouTube channel first")
    if not project.rendered_path or not Path(project.rendered_path).is_file(): raise HTTPException(409,"Render and quality-check this video before publishing")
    if project.status!="ready": raise HTTPException(409,"Content must pass review and be marked ready before publishing")
    prior=db.scalar(select(PublishedPost.id).where(PublishedPost.channel_id==channel.id,PublishedPost.content_id==project.id,PublishedPost.platform=="youtube"))
    if prior: raise HTTPException(409,"This content already has a confirmed YouTube post")
    if settings.simulation_mode:
        db.add(SystemLog(component="publisher",channel_id=channel.id,message=f"Simulation only: YouTube upload for content #{project.id} was not sent.")); db.commit()
        return {"status":"simulation","uploaded":False,"message":"Simulation mode is on; no video was sent to YouTube."}
    idem=f"youtube:{channel.id}:{project.id}"
    job=db.scalar(select(PublishingJob).where(PublishingJob.idempotency_key==idem))
    if job and job.status in ("publishing","published"): raise HTTPException(409,"A publishing attempt for this content is already in progress or confirmed")
    if job:
        job.status="publishing"; job.stage="publishing"; job.error=None
    else:
        job=PublishingJob(channel_id=channel.id,content_id=project.id,idempotency_key=idem,status="publishing",stage="publishing")
        db.add(job)
    db.flush(); job_id=job.id; db.commit()
    try:
        response=upload_short(account,Path(project.rendered_path),title=project.title,description=project.description,tags=project.hashtags,privacy=payload.privacy_status,publish_at=payload.scheduled_at)
        post_id=response["id"]; account.connected=True
        db.add(PublishedPost(channel_id=channel.id,content_id=project.id,platform="youtube",platform_post_id=post_id,published_at=datetime.now(timezone.utc)))
        job.status="published"; job.stage="published"; job.platform_post_id=post_id; job.error=None
        db.add(SystemLog(component="publisher",channel_id=channel.id,message=f"YouTube confirmed video {post_id} for content #{project.id}.")); db.commit()
        return {"status":"published","platform":"youtube","platform_post_id":post_id,"confirmation":"YouTube API returned a video ID."}
    except Exception as exc:
        db.rollback()
        job=db.get(PublishingJob,job_id)
        job.status="failed"; job.attempts+=1; job.error=str(exc)[:1000]
        db.add(SystemLog(level="ERROR",component="publisher",channel_id=channel.id,message=f"YouTube upload failed for content #{project.id}: {str(exc)[:500]}")); db.commit()
        if isinstance(exc,HttpError) and exc.resp.status==403: raise HTTPException(403,"YouTube rejected the request; check API quota, channel permissions, and OAuth scopes.") from exc
        raise HTTPException(502,f"YouTube upload failed: {str(exc)[:400]}") from exc
