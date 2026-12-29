# Universal AI Content Studio (ContentOS) — Current Application Overview

This document describes what the application actually is right now based on the live codebase (`frontend/`, `server/`, `firestore.rules`, and `data/studio.db`).

---

## 1. Purpose & High-Level Architecture

**Universal AI Content Studio (ContentOS)** is a full-stack, multi-user short-form video campaign studio for **YouTube Shorts** and **Instagram Reels**. Creators connect channels via real OAuth, research verified niche news via RSS, generate structured scripts, render vertical **1080×1920** MP4 videos with AI voiceover + synced scene visuals + burned-in/SRT captions, chat with a Live AI Channel Manager (text or voice), and publish directly to YouTube or Instagram.

- **Runtime Entry Point**: `server.ts` (Express on port `3000`, mounting Vite dev middlewares in development or serving built `frontend/dist` in production, plus starting the persistent background scheduler & autonomous agent loop).
- **Frontend**: React 18 SPA (`frontend/src/pages/Studio.jsx`, Tailwind + `frontend/src/styles.css` + `frontend/src/extra.css`, Lucide icons).
- **Backend API**: Express + TypeScript (`server/app.ts`, `server/auth.ts`, `server/config.ts`, `server/db.ts`, `server/security.ts`, and `server/services/*`).
- **Local Persistence**: SQLite via `better-sqlite3` (`data/studio.db`), storing per-user channels, encrypted OAuth tokens, trends, content projects, campaign batches, publishing/render jobs, AI agent runs & chat history, settings, and logs.
- **Cloud Sync & Republish Survival**: Firebase Authentication + Cloud Firestore (`frontend/src/lib/firebase.js`, `firestore.rules`) backs up verified users' `userSettings`, `channels`, `trends`, `contentDrafts`, and `publishedPosts`, and automatically restores them to SQLite after republishing (respecting `cloud_purge_pending` when resetting workspace creations).
- **Media Storage**: Staged MP4s for Instagram Reels can use Firebase Default Storage Bucket (`storageBucket` in `firebase-applet-config.json`), Gemini Files, or optional S3-compatible object storage (`MEDIA_STORAGE_PROVIDER`).

---

## 2. Authentication & Security Model

- **Sign-In / Sign-Up / Reset (`AuthScreen` in `frontend/src/pages/Studio.jsx`)**:
  - 3-tab auth flow: **Sign In**, **Sign Up**, **Reset**, plus **Continue with Google** (`signInWithPopup` via Firebase Auth).
  - Supports Firebase Email/Password & Google Sign-In, as well as server-signed studio session tokens (`sts1.*`) if provisioned (`POST /api/auth/client-login`).
  - Note: **Main Admin** UI/sidebar portal has been removed from the frontend; every signed-in user lands directly on **Your Video Campaigns**.
- **Strict Per-User Isolation**: Every API route under `/api/*` checks `requireAuth` (`server/auth.ts`), scopes every SQLite query by `owner_uid`, encrypts OAuth tokens at rest using **AES-256-GCM** (`server/security.ts`), validates external URLs against SSRF (`assertSafeExternalHttpUrl` / `validateOllamaUrl`), and isolates Firestore documents via `firestore.rules`.

---

## 3. Workspace Pages (5 Main Sections)

### 1. Campaigns (`CampaignBoardPage` — Default Home)
- Visualizes every single-video creation and multi-day wave campaign side by side.
- Shows clear step-by-step progress stages: **Idea → Script → Dynamic Video & Captions → Ready to Upload / Published**.
- Displays real-time render percentages (`job_progress`), retry/cancel controls, `.srt` subtitle download, preview/upload shortcuts, and **Reset All Creations** (for starting fresh on a new channel niche/format).

### 2. Live AI Manager (`LiveAiManagerPage`)
- Interactive **text and voice chat** (`POST /api/agent/chat`, `POST /api/agent/transcribe`) scoped per channel.
- Uses microphone recording (`MediaRecorder` -> `/api/agent/transcribe` via Gemini) or browser speech recognition fallback, and optional spoken AI voice replies (`synthesizeShortVoiceReply` via Gemini TTS or browser `speechSynthesis`).
- Can execute live channel tools (`server/services/agent.ts`):
  - `audit_channel_state`
  - `fetch_live_analytics` (reads real YouTube / Instagram channel metrics via `server/services/analytics.ts`)
  - `research_niche_trends`
  - `optimize_channel_strategy`
  - `create_viral_video_drafts`
  - `queue_voice_and_visual_renders`
  - `approve_verified_drafts`
  - `schedule_ready_uploads`
  - `publish_or_schedule_by_analytics`
- Includes a **Background Auto-Pilot** panel (`/api/channels/:channel_id/agent-policy`, `/api/agent/run`) that can autonomously check channels every 6 hours when `automation_enabled` and `agent_enabled` are both enabled.

### 3. Channels & Insights (`ChannelsAndInsightsPage`)
- **Channels**: Create YouTube or Instagram channel profiles (niche, language, target audience, default video style, duration, subtitle style, daily post cap, publishing window, timezone) and connect/disconnect **real YouTube OAuth** or **Instagram Professional OAuth** (`server/services/oauth.ts`).
- **Insights / Research**: Discover verified RSS/publisher stories per niche or custom feed URL (`server/services/research.ts`), review/approve/reject sources, and send approved stories directly to single videos or rolling multi-day wave batches.

### 4. Video Studio & Upload (`VideoStudioPage`)
- **Create Tab**:
  - **Single Video**: Generates structured JSON script (`title`, `hook`, `script`, `description`, `hashtags`, `suggested_scenes`, `sourced_facts`, `creative_suggestions`, `claims_to_check`, `cited_source_urls`) via Gemini or Ollama, with optional immediate async render.
  - **Multi-Day Wave Campaign**: Schedules 7, 14, or 30 days of content in rolling 2–5 day waves (`planChannelMonth` in `server/services/autopilot.ts`).
  - **Custom Footage Import**: Optional upload of user-owned MP4/MOV/WebM clips (`/api/assets/import`).
- **Review & Upload Tab**:
  - Edit scripts, captions, and `.srt` subtitles (`/api/content/:id`, `/api/exports/:channel_id/:content_id/subtitles`).
  - Render or re-render MP4s asynchronously (`202 Accepted`) and preview rendered videos in-browser.
  - Approve and publish live (or run Test/Simulation Mode) to YouTube Shorts (with optional closed caption track upload via `youtube.force-ssl`) or Instagram Reels (via cloud-staged public URL).

### 5. Account & Settings (`AccountSettingsPage`)
- **Safety, Voiceover & Automation**:
  - Toggle **Free-Tier Models Only** (`free_tier_only`), **Test Mode** (`simulation_mode`), and **Background Auto-Scheduling** (`automation_enabled` with confirmation).
  - Select **AI Voiceover** (`gemini` via `gemini-3.8-flash-lite-tts` or `none`) and speaker voice (`Kore`, `Puck`, `Charon`, `Fenrir`, `Zephyr`).
- **AI Brain & Local Ollama Setup**:
  - Switch between **Google Gemini (Free Tier)** and **Local Ollama / Tunnel**.
  - Live **Test URL** (`POST /api/ai/ollama/test`) and **Save & Connect**, automatic URL normalization (auto-adding scheme, stripping `/api/tags`, `/v1`, etc.), automatic model discovery & resolution, human-readable tunnel diagnostics (Cloudflare Error 1033 / HTTP 530, 403, 502, localhost-from-cloud detection), 1-click **Switch to Free Google Gemini Instead**, and a copyable 2-step `cloudflared` checklist.
- **Workspace Reset & Account Deletion**:
  - Clear drafts/batches/jobs (and optionally channels) across both SQLite and Firestore (`POST /api/workspace/reset`, `purgeUserCreationsFromFirestore`, `POST /api/workspace/confirm-cloud-reset`), or permanently delete account (`DELETE /api/account`).

---

## 4. AI, Voice & Video Rendering Pipeline

### Script & Agent Brain (`server/services/llm.ts`, `server/services/agent.ts`)
- **Google Gemini** (`@google/genai`): Supports free-tier Gemini models, blocks paid-only models (`veo-*`, `lyria-*`, `genie-4`, `gemini-4-carbon/neon/argon`, `*-pro-image`) when `free_tier_only` is enabled, uses `gemini-4-hydrogen` (with Google Search + function calling) for Live AI Manager when available.
- **Ollama** (`OllamaProvider`): Supports `/api/tags`, `/api/generate` (`format: 'json'`), `/api/chat` (`format: 'json'` and plain fallback), `<think>` tag + fenced JSON extraction, automatic resolution of installed models (e.g., `qwen2.5:7b` or `llama3.2:latest`), and shared `generateJson()` support for Live AI Manager and Autonomous Agent.

### Synchronized Visuals, Voiceover & Dynamic MP4 Render (`server/services/media.ts`, `server/services/visuals.ts`)
1. **Voiceover Synthesis**: Generates natural narration via free Gemini TTS (`gemini-3.8-flash-lite-tts`) and normalizes PCM/WAV into standard RIFF WAV (`ensureValidWavBuffer`) so duration & sample rate are exact.
2. **Synchronized Relatable Scene Visuals**: Splits narration across timed scenes (`0-3s`, `3-6s`, ...) and sources campaign-relevant CC0/permissive photos (Openverse & Wikimedia Commons) or Gemini/motif-styled high-contrast SVGs rendered to PNG via `@resvg/resvg-js`.
3. **Dynamic Vertical Video Assembly (Bundled `ffmpeg-static`)**:
   - Encodes **1080×1920**, **24fps**, H.264 + AAC MP4 (`fast` preset + `hwaccel`/NVENC detection when present).
   - Animates scenes dynamically per campaign style (`Educational Explainer`, `News Breakdown`, `Top Tips / Listicle`, `Myth vs Fact`, `Storytelling`, `Tutorial / How-To`, `Product & Tool Spotlight`) using FFmpeg `zoompan` camera motion, `xfade` transitions, live audio waveform (`showwaves` + `asplit`), progress bar overlay, and burned-in ASS/SRT captions synchronized to exact voiceover duration.
   - Streams live FFmpeg percentage progress (`0% → 100%`) directly to the database for UI polling (`180s` render safety timeout + active process cancellation support).

---

## 5. Connecting Local Ollama to the Cloud Studio

Because the hosted studio backend runs in the cloud (`ais-dev-...run.app` / `ais-pre-...run.app`), `http://127.0.0.1:11434` points inside the cloud server rather than your own PC. To use your local Ollama models:

1. Start Ollama locally:
   ```bash
   ollama serve
   ollama pull llama3.2
   ```
2. Open a Cloudflare Quick Tunnel (keep the terminal window open):
   ```bash
   cloudflared tunnel --url http://localhost:11434 --http-host-header="localhost:11434"
   ```
3. Copy the printed `https://<random-name>.trycloudflare.com` URL into **Account & Settings → AI Brain & Local Ollama Setup**, click **Test URL**, then **Save & Connect**.
4. **Why Error 1033 / HTTP 530 happens**: Quick `trycloudflare.com` URLs expire as soon as `cloudflared` stops or your PC sleeps. Simply re-run `cloudflared`, paste the new URL, or click **Switch to Free Google Gemini Instead** anytime.

---

## 6. Key Files & Verification

- **Frontend**: `frontend/src/pages/Studio.jsx`, `frontend/src/lib/api.js`, `frontend/src/lib/firebase.js`, `frontend/src/styles.css`, `frontend/src/extra.css`
- **Server**: `server.ts`, `server/app.ts`, `server/auth.ts`, `server/config.ts`, `server/db.ts`, `server/security.ts`, `server/services/*.ts`
- **Database & Rules**: `data/studio.db` (SQLite), `firestore.rules`, `firebase-applet-config.json`
- **Tests**: `tests/studio.test.ts` (run with `npm test`), TypeScript check (`npm run lint`), production build (`npm run build`).
