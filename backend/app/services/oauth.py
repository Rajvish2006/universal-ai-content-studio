import base64, hashlib, hmac, json, secrets, time
from urllib.parse import urlencode
from fastapi import HTTPException
from ..config import settings

def _secret():
    if not settings.app_secret: raise HTTPException(503,"Encryption key is not initialized. Run install.bat.")
    return settings.app_secret.encode()

def make_state(platform: str, channel_id: int) -> str:
    body=f"{platform}:{channel_id}:{int(time.time())}:{secrets.token_urlsafe(12)}"
    sig=base64.urlsafe_b64encode(hmac.new(_secret(),body.encode(),hashlib.sha256).digest()).decode().rstrip("=")
    return base64.urlsafe_b64encode(body.encode()).decode().rstrip("=")+"."+sig

def read_state(state: str, platform: str) -> int:
    try:
        encoded_body,encoded_sig=state.split(".",1)
        body=base64.urlsafe_b64decode(encoded_body+"="*((4-len(encoded_body)%4)%4))
        sig=base64.urlsafe_b64decode(encoded_sig+"="*((4-len(encoded_sig)%4)%4))
        if not hmac.compare_digest(sig,hmac.new(_secret(),body,hashlib.sha256).digest()): raise ValueError()
        kind,cid,stamp,_=body.decode().split(":",3)
        if kind!=platform or time.time()-int(stamp)>600: raise ValueError()
        return int(cid)
    except Exception as exc: raise HTTPException(400,"OAuth state is invalid or expired") from exc

def youtube_flow(state: str):
    from google_auth_oauthlib.flow import Flow
    if not settings.google_client_id or not settings.google_client_secret: raise HTTPException(503,"Configure Google OAuth credentials in .env first")
    config={"web":{"client_id":settings.google_client_id,"client_secret":settings.google_client_secret,"auth_uri":"https://accounts.google.com/o/oauth2/auth","token_uri":"https://oauth2.googleapis.com/token","redirect_uris":[settings.google_redirect_uri]}}
    flow=Flow.from_client_config(config,scopes=["https://www.googleapis.com/auth/youtube.upload","https://www.googleapis.com/auth/youtube.readonly"],state=state)
    flow.redirect_uri=settings.google_redirect_uri
    return flow

def youtube_auth_url(channel_id:int):
    state=make_state("youtube",channel_id); flow=youtube_flow(state)
    return flow.authorization_url(access_type="offline",include_granted_scopes="true",prompt="consent")[0]

def instagram_auth_url(channel_id:int):
    if not settings.meta_app_id or not settings.meta_app_secret: raise HTTPException(503,"Configure Meta OAuth credentials in .env first")
    state=make_state("instagram",channel_id)
    params={"client_id":settings.meta_app_id,"redirect_uri":settings.meta_redirect_uri,"response_type":"code","scope":"instagram_business_basic,instagram_business_content_publishing","state":state}
    return "https://www.instagram.com/oauth/authorize?"+urlencode(params)
