import json, time
from datetime import datetime, timezone
from pathlib import Path
from google.auth.transport.requests import Request
from googleapiclient.discovery import build
from googleapiclient.errors import HttpError
from googleapiclient.http import MediaFileUpload
from ..models import PlatformAccount
from .security import decrypt_token, encrypt_token

def upload_short(account:PlatformAccount, file_path:Path, *, title:str, description:str, tags:list[str], privacy:str="private", publish_at:datetime|None=None):
    if not account.token_ciphertext: raise RuntimeError("YouTube account has no stored OAuth token")
    from google.oauth2.credentials import Credentials
    raw=json.loads(decrypt_token(account.token_ciphertext))
    credentials=Credentials.from_authorized_user_info(raw,scopes=["https://www.googleapis.com/auth/youtube.upload","https://www.googleapis.com/auth/youtube.readonly"])
    if credentials.expired and credentials.refresh_token:
        credentials.refresh(Request()); account.token_ciphertext=encrypt_token(credentials.to_json())
    youtube=build("youtube","v3",credentials=credentials,cache_discovery=False)
    status={"privacyStatus":privacy,"selfDeclaredMadeForKids":False}
    if publish_at:
        if privacy!="private": raise ValueError("YouTube scheduled publishing requires private visibility until its publish time")
        if publish_at.tzinfo is None: publish_at=publish_at.replace(tzinfo=timezone.utc)
        status["publishAt"]=publish_at.astimezone(timezone.utc).isoformat().replace("+00:00","Z")
    request=youtube.videos().insert(part="snippet,status",body={"snippet":{"title":title[:100],"description":description[:5000],"tags":tags[:500],"categoryId":"22"},"status":status},media_body=MediaFileUpload(str(file_path),mimetype="video/mp4",chunksize=8*1024*1024,resumable=True))
    response=None; retries=0
    while response is None:
        try: _,response=request.next_chunk()
        except (HttpError,ConnectionError,TimeoutError) as exc:
            retries+=1
            if retries>5: raise
            if isinstance(exc,HttpError) and exc.resp.status<500 and exc.resp.status!=429: raise
            time.sleep(min(2**retries,30))
    if not response or not response.get("id"): raise RuntimeError("YouTube did not confirm the video upload")
    return response
