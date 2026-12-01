# Universal AI Content Studio

Local-first Windows content workspace for independent YouTube and Instagram channel profiles. The build includes the React dashboard, FastAPI service, SQLite persistence and forward schema migrations, channel and custom niche management, source-linked RSS discovery, Ollama-assisted script drafting, a persistent SQLite job queue, channel-owned footage import, vertical FFmpeg rendering, OAuth account linking, and simulation-first safety defaults.

## Architecture

- `frontend/`: React + Vite + Tailwind dashboard. It calls the API at `127.0.0.1:8000` and never receives OAuth secrets.
- `backend/app/`: FastAPI routes, SQLAlchemy models, RSS research and local Ollama drafting, plus an APScheduler worker polling persistent jobs.
- `data/studio.db`: SQLite database created on first run. Assets and exports stay under `data/`.
- External services are adapters configured through `.env`. Simulation mode is enabled and public publishing is disabled by default.

## Development checklist

- [x] Inspect workspace; start clean project without overwriting an existing app.
- [x] Establish API, database, frontend and provider boundaries.
- [x] Create channel-specific data ownership and niche templates.
- [x] Build local dashboard, channel manager, topic discovery and draft queue.
- [x] Add local encryption-key setup, signed OAuth state, localhost-only services, and forward schema migration.
- [x] Implement Google/YouTube and Instagram professional-account OAuth callbacks; encrypt token payloads at rest.
- [x] Implement user-owned footage import, vertical FFmpeg render, ASS karaoke captions, thumbnail extraction, and NVENC probe with CPU fallback.
- [x] Implement explicit YouTube resumable upload with confirmation IDs, retries, idempotency, and simulation-mode guard.
- [ ] Implement secure external short-lived media storage and Instagram Reel publishing; local paths cannot be passed to Meta.
- [ ] Implement narration, transcript-aligned captions, expanded source validation, and official platform analytics adapters.
- [ ] Expand provider integration and application-recovery tests before production use.

## Requirements

- Windows 11, Python 3.11+, Node.js 20+.
- FFmpeg for rendering (optional for current dashboard and draft features).
- Ollama is optional; configure `OLLAMA_URL` and `OLLAMA_MODEL` in `.env` for local script generation. Without it, the queue creates a review-only draft that prompts for source verification.
- NVIDIA drivers/NVENC are optional; CPU fallback is intended when rendering is available.

## Install and run

1. Run `install.bat`.
2. Edit `.env` as needed. Keep the generated `APP_SECRET` private and back it up securely; losing it makes encrypted OAuth tokens unrecoverable.
3. Run `start.bat` and open `http://127.0.0.1:5173`.
4. API documentation is at `http://127.0.0.1:8000/docs`.
5. Run `stop.bat` to stop the local services.

For development, run the backend from the project root with `.venv\Scripts\python.exe -m uvicorn app.main:app --app-dir backend --host 127.0.0.1 --port 8000`, and the frontend from `frontend` with `npm run dev`.

## Database and backup

Stop the app, then copy `data/studio.db` and the `data/assets` and `data/exports` folders to a private backup location. The database is created from SQLAlchemy models at startup. For a clean restore, stop the app and restore all three together. Do not put token keys or OAuth secrets in a public repository.

## Provider setup

### Local LLM

Install Ollama separately, download a model that fits available memory, then set `OLLAMA_URL` and `OLLAMA_MODEL`. Local drafting uses `/api/generate` with JSON output. Treat every generated item as a draft until its facts and rights have been reviewed.

### YouTube

In Google Cloud Console, create a project, enable YouTube Data API v3, configure the OAuth consent screen, and create OAuth credentials. Add the local callback URI from `.env` to the credential. Add a YouTube channel profile and use its **Connect / refresh account** action. The upload adapter uses the official `videos.insert` resumable upload method; scheduled uploads are left private with `publishAt`, and uploads are never sent in simulation mode. API quota, account status, and Google verification rules still apply. See the [official upload guide](https://developers.google.com/youtube/data/guides/uploading_a_video).

### Instagram

Create a Meta developer app with Instagram API using Instagram Login, configure the redirect URI, and request only the professional-account basic and content-publishing permissions. Add an Instagram channel profile and use **Connect / refresh account**. The OAuth connection is implemented, but Reel publishing is disabled until short-lived signed media delivery is configured. A local disk path cannot be passed to Meta. The current Instagram Login API documents the `instagram_business_basic` and `instagram_business_content_publishing` permissions; verify the scopes enabled in your app dashboard before connecting. Check [Meta's Instagram API documentation](https://developers.facebook.com/docs/instagram-platform/) and its [Instagram API changelog](https://developers.facebook.com/docs/instagram/platform/instagram-api/changelog/).

## Safety and limitations

- Simulation mode is on; no live publish request is made by the current build.
- No social password is requested or stored. OAuth tokens are encrypted server-side using a local Fernet key. This is not Windows DPAPI yet; protect `.env` and the computer account.
- RSS source lists are a small starting set. Discovery does not calculate live search volume, and no trend statistic is fabricated.
- The queue creates reviewable scripts, but does not yet create voiceovers or automatically gather licensed assets. Subtitle timing is estimated from the text; it is not aligned to generated narration.
- YouTube publishing is an explicit API action and needs a connected account, an approved rendered video, and simulation mode disabled. Full automatic cross-platform publishing is not ready: the scheduler, Instagram publishing, public media delivery, and analytics integrations remain to be completed.
- Metrics are not fabricated; platform analytics are not yet connected.
- Do not use third-party creator footage/music without appropriate rights.

## Troubleshooting

- **UI cannot connect**: check that `start.bat` opened backend on port 8000; visit `/api/health`.
- **Install fails**: verify Python and Node versions, rerun `install.bat`, and inspect terminal output.
- **Draft falls back to review template**: verify Ollama is running and `OLLAMA_MODEL` exists locally.
- **DB locked**: stop duplicate backend processes and restart the app.
- **Encryption error**: ensure `.env` contains a valid generated Fernet `APP_SECRET`; replacing the key makes existing tokens unreadable.

## Tests

Activate `.venv`, set `PYTHONPATH=backend`, and run `pytest backend/tests`. Current automated checks cover API health and sensitive-niche initialization. Provider, renderer, OAuth, upload and recovery tests are still required before production use.
