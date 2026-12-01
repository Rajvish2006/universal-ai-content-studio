import base64, os
from cryptography.fernet import Fernet, InvalidToken
from ..config import settings

def _fernet():
    # Key is generated once and persisted in .env by setup; tokens are never sent to the client.
    key = settings.app_secret
    if not key:
        raise RuntimeError("APP_SECRET is missing. Run install.bat to create a local encryption key.")
    try: return Fernet(key.encode())
    except Exception as exc: raise RuntimeError("APP_SECRET must be a valid Fernet key") from exc

def encrypt_token(value: str) -> str: return _fernet().encrypt(value.encode()).decode()
def decrypt_token(value: str) -> str: return _fernet().decrypt(value.encode()).decode()
