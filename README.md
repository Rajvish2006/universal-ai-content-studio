# Universal AI Content Studio

Owner-isolated creator studio for managing independent YouTube and Instagram professional channel profiles, source-linked research & review, configurable Gemini/Ollama script drafting, vertical FFmpeg rendering, OAuth account linking, simulation-first publishing, persistent job scheduling, and official platform analytics.

## Runtime & Architecture

- **Frontend (`frontend/`)**: React + Vite + Tailwind workspace authenticating users via Firebase Auth Web SDK (`Email/Password` + `Google` popup) and calling `/api/*` with `Authorization: Bearer <firebase-id-token>`.
- **Backend (`server.ts`, `server/`)**: Node.js 22 + Express TypeScript server (running on port `3000` for AI Studio preview and local Windows deployment) using `firebase-admin` `verifyIdToken()` and **SQLite** (`data/studio.db` via `better-sqlite3`) with forward schema migrations and strict `owner_uid` tenant isolation on every table and file path.
  - *Architecture note*: The original repository used Python FastAPI; because the AI Studio container lacks `pip` and requires Node.js 22 (`server.ts`) on port `3000`, all routes, SQLite models, migrations, OAuth encryption, FFmpeg rendering, and publishing adapters were ported into modular TypeScript services under `server/`.
- **Database (`data/studio.db`)**: SQLite in WAL mode with foreign keys enabled and versioned migrations in `schema_migrations`. User-uploaded footage and rendered exports are isolated under `data/assets/<uid>/` and `data/exports/<uid>/`.

## Requirements

- **Node.js 22+** (runs TypeScript natively via `node server.ts` and Vite frontend build).
- **FFmpeg & FFprobe** on `PATH` for vertical `1080×1920` rendering and duration probing (supports `h264_nvenc` with automatic CPU `libx264` fallback).
- **Firebase Project** for user authentication (client config in `firebase-applet-config.json`).

## Local Windows Setup

1. Run `install.bat` (installs npm dependencies, copies `.env.example` to `.env` if missing, and builds the frontend).
2. Edit `.env` with your environment secrets (never commit `.env` or `APP_SECRET`).
3. Run `start.bat` (or `powershell -ExecutionPolicy Bypass -File start.ps1`) and open `http://127.0.0.1:3000`.
4. Run `stop.bat` to stop the background server.

For development:
```bash
npm run dev
```

## Firebase Authentication Setup (Required)

Firebase Authentication secures user sign-in to Universal AI Content Studio itself (it is **separate** from YouTube/Instagram channel OAuth).

1. Open [Firebase Console](https://console.firebase.google.com/) and select your project (`gleaming-dispatch-1kx2q` or your own project).
2. Go to **Authentication -> Sign-in method** and enable:
   - **Email/Password** (enables email signup, sign-in, verification emails, and password resets).
   - **Google** (enables Google popup sign-in).
3. Go to **Authentication -> Settings -> Authorized domains** and add:
   - `127.0.0.1` and `localhost` (for local Windows use)
   - `universal-ai-content-studio.ai.studio` and your AI Studio `.run.app` hostnames
4. **Client configuration**: Stored in `firebase-applet-config.json` (contains public Firebase Web SDK identifiers and your default `storageBucket`, not server secrets).
5. **Backend verification**: `server/auth.ts` initializes `firebase-admin/app` with `projectId` to verify Firebase ID tokens cryptographically (`verifyIdToken`) and derives `owner_uid` strictly from the verified token. If you later add Admin IAM user-management calls, configure `GOOGLE_APPLICATION_CREDENTIALS` or Application Default Credentials server-side (never commit service-account JSON keys).

## All-Free Mode & Provider Configuration

By default, the studio runs in **All-Free Mode** (`FREE_TIER_ONLY=true`) and uses free/local defaults everywhere: SQLite storage, local FFmpeg (`libx264`), free-tier Gemini models or local Ollama, free Gemini Flash-Lite TTS, and the Firebase / Google default bucket (`storageBucket` in `firebase-applet-config.json`).

### 1. AI Content Generation (`GEMINI_API_KEY` / `GEMINI_MODEL` or Ollama)
- Set `LLM_PROVIDER=gemini`, `GEMINI_API_KEY` (in AI Studio **Settings -> Secrets** or `.env`), and `GEMINI_MODEL` to a free-tier model ID supported by your key (use `GET /api/ai/models` or the model dropdown in **Content & Media** to query usable models directly from your API key). Paid-only models are blocked while **All-Free Mode** is enabled (`403 PAID_MODEL_BLOCKED`), and unsupported or unset models fail clearly without silent fallback.
- For 100% local offline generation, set `LLM_PROVIDER=ollama`, `OLLAMA_URL=http://127.0.0.1:11434`, and `OLLAMA_MODEL`.

### 2. YouTube OAuth & Resumable Upload
1. In Google Cloud Console, enable **YouTube Data API v3** and **YouTube Analytics API**.
2. Create an OAuth 2.0 Web Client and add your callback URLs:
   - Local: `http://127.0.0.1:3000/api/oauth/youtube/callback`
   - Published: `https://universal-ai-content-studio.ai.studio/api/oauth/youtube/callback`
3. Set `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and optionally `GOOGLE_REDIRECT_URI`.
4. Uploads default to `private`, support scheduled `publishAt` when `privacyStatus=private`, and are blocked whenever `SIMULATION_MODE` is enabled.

### 3. Meta / Instagram Professional Account & Default Bucket Media Staging
1. Create a Meta App with **Instagram API with Instagram Login**, add callback URL `/api/oauth/instagram/callback` (for example `https://universal-ai-content-studio.ai.studio/api/oauth/instagram/callback`), and request:
   - `instagram_business_basic`
   - `instagram_business_content_publishing`
   - `instagram_business_manage_insights`
2. Set `META_APP_ID`, `META_APP_SECRET`, and `META_API_VERSION=v22.0`.
3. Only **Business** or **Creator** professional Instagram accounts are eligible; personal accounts are rejected with an explanation during OAuth callback.
4. Meta cannot fetch local file paths. By default (`MEDIA_STORAGE_PROVIDER=firebase_default`), signed-in creators stage rendered MP4s into `reels/<uid>/...` on the project's pre-configured Firebase default bucket (`gleaming-dispatch-1kx2q.firebasestorage.app` from `firebase-applet-config.json`, deploy `/storage.rules` in Firebase Storage). Free **Gemini Files API** (`ai.files.upload`, 48h ephemeral TTL) is also available for staging AI media. Optional S3/R2 override remains supported via `MEDIA_STORAGE_PROVIDER=s3`.

### 4. Optional Free Narration (TTS)
- Disabled by default (`TTS_PROVIDER=none`). Set **Free Narration Voiceover** to `gemini` (or `TTS_PROVIDER=gemini`) to synthesize free WAV narration with `gemini-3.8-flash-lite-tts` using your existing `GEMINI_API_KEY` and mux it with FFmpeg. Paid ElevenLabs remains optional only when `TTS_PROVIDER=elevenlabs` and All-Free Mode is off. Captions are labeled as estimated from script unless transcript alignment is explicitly implemented.

## Safety, Encryption & Backup

- **Simulation mode is ON by default** (`SIMULATION_MODE=true`) and **automation is OFF by default** (`AUTOMATION_ENABLED=false`). Live publishing requires turning simulation mode off, approving the draft, rendering an MP4, connecting an OAuth account, and checking explicit confirmation.
- **Token encryption**: OAuth tokens are encrypted at rest with AES-256-GCM using `HKDF(APP_SECRET)`. Set a strong `APP_SECRET` in `.env` / Secrets and back it up securely.
- **Backup & Restore**: Stop the app so SQLite WAL journals flush, then copy `data/studio.db`, `data/assets/`, `data/exports/`, and your `APP_SECRET` to a secure private location.
- **Account Deletion**: On the **Profile** page, typing `DELETE MY ACCOUNT` revokes/disconnects platform OAuth tokens, deletes all SQLite rows and media files owned by your UID, and deletes your Firebase Auth user.

## Running Checks & Tests

```bash
npm run lint
npm run build
npm test
```
