# Autonomous AI Channel Manager & Video Studio — Capabilities Guide

This document describes the complete production architecture and live feature set across **ContentOS** (`Universal AI Content Studio`), including **Multi-Tenant Governance**, **Intelligent Gemini + Ollama Routing**, **Windows Local AI Worker (`C:\AIChannelWorker`)**, **Shorts / 16:9 Long-Form / Storyteller Video Engines**, **Quality Gate**, **RAG Learning Memory**, **QLoRA Fine-Tuning**, and **Daily 10:00 AM IST Email Reports**.

---

## 1. Platform Architecture & Connectivity

- **Cloud Control Plane (Google Cloud Run / Node.js + Express + SQLite + Firebase Sync)**:
  - Firebase Authentication (`uid`, `emailVerified`, token verification).
  - Real-time tenant-isolated workspace sync to Cloud Firestore (`gleaming-dispatch-1kx2q`) and media staging to Firebase Storage (`gleaming-dispatch-1kx2q.firebasestorage.app`).
  - Firebase Cloud Functions (`functions/src/index.ts`) for daily 10:00 AM IST email trigger, stale worker lease sweeper, and tenant audit archival.
- **Windows 11 Local AI Worker (`windows-worker/` → `C:\AIChannelWorker`)**:
  - Uses **strict outbound HTTPS polling** (`POST /v1/worker/jobs/lease`, `/heartbeat`, `/upload`, `/complete`, `/fail`).
  - **No Cloudflare Tunnel required**, **no exposed `localhost:11434`**, **no inbound PC firewall ports**, and **no Firebase Admin private keys stored on the Windows machine**.
  - When your Windows PC is offline, local tasks remain cleanly queued while cloud-only tasks continue via Gemini.

---

## 2. Multi-Tenant RBAC, Safety & Governance

- **Strict Tenant Isolation**: Every tenant-owned record carries `tenant_id` (`tenants`, `tenant_members`, `channels`, `worker_devices`, `video_episodes`, `video_templates`, `knowledge_chunks`, `training_examples`, `voice_profiles`, `usage_ledger`, `daily_reports`, `audit_logs`, `notifications`).
- **7 RBAC Roles**:
  - `Super Admin` (bootstrapped on owner account)
  - `Tenant Admin`
  - `Channel Manager`
  - `Editor`
  - `Creator`
  - `Viewer`
  - `Worker` (restricted exclusively to `/v1/worker/*` job endpoints; blocked from `/api/*` admin/channel routes)
- **Emergency Stop**: Instant workspace-wide kill switch (`POST /api/emergency-stop`) in the top bar that halts autonomous agents, pauses scheduled runs (`paused_emergency`), and blocks live YouTube/Instagram publishing until explicitly cleared.
- **Notifications & Audit Logs**: Real-time alerts for Quality Gate failures, worker disconnects/errors, emergency stops, and daily report dispatches, backed by immutable `audit_logs`.

---

## 3. Intelligent AI Model Management & Routing

- **Cloud AI (`Gemini API`)**:
  - Configurable primary model and automatic free-tier fallback chain (`FREE_TIER_ONLY` guard blocks paid-only models like `veo-*`, `lyria-*`, `genie-4`).
  - Routed by default for: `research`, `topic_analysis`, `content_planning`, `complex_scripts`, `metadata`, `strategic_analysis`.
- **Local AI (`Ollama on RTX 3060 / 16 GB RAM`)**:
  - Configured for `qwen3:8b`, `qwen3:4b`, `llama3.2:latest`, and `nomic-embed-text` embeddings.
  - Routed by default for: `script_rewriting`, `content_adaptation`, `local_generation`, `feedback_analysis`, `rag_retrieval`.
- **Automatic Cross-Provider Fallback & Usage Ledger**:
  - If Gemini hits quota/rate limits before side-effects commit, `routeAiJsonTask` fails over cleanly to configured Ollama (or vice versa) without duplicating jobs.
  - Every provider call logs model, latency (`latency_ms`), video seconds, and status in `/api/usage/ledger`.

---

## 4. Video Creation Engine (3 Formats + Templates + Quality Gate)

### A. YouTube Shorts & Instagram Reels (`9:16` · `1080×1920`)
- Single video or Rolling 3-Day Wave Campaigns (7 / 14 / 30 days) with strict `posts_per_day` quota compliance and best-script scoring.
- Supports English, Hindi, Hinglish, and Spanish with natural Hinglish romanized phrasing rules.
- Animated 4-pose SVG explainer character (`@resvg/resvg-js`) or strict-relevance verified Openverse/Wikimedia stock photography.
- Studio-mastered Gemini TTS voiceovers (`studio`, `warm_podcast`, `energetic_shorts`, `narrative`, `natural`) + Whisper/timed `.srt` and clean burned-in ASS captions.

### B. Long-Form YouTube Videos (`16:9` · `1920×1080` · 5–40+ min)
- Dedicated `POST /api/long-form/generate` workflow generating structured chapters, deep narration, synced visual scenes, 16:9 widescreen rendering, burned-in or `.srt` captions, and automatic `.thumb.png` video thumbnails uploaded to YouTube.

### C. Episodic Storyteller Series (`video_episodes`)
- Dedicated `POST /api/episodes/generate` engine tracking `series_id`, sequential `episode_number`, persistent character roster (`name`, `role`, `voice_profile`, `personality`), previous episode `recap_summary`, `continuity_notes`, `next_episode_hook`, and `future_episode_ideas`.

### D. Pre-Publish Quality Gate & Duplicate Prevention
- Before any video goes live (YouTube Data API or Instagram Graph API), `runContentQualityGate` validates:
  1. Rendered MP4 exists on disk with valid H.264/AAC video stream metadata via `ffprobe` (blocks 0-byte or corrupt files).
  2. Frame dimensions & aspect ratio match channel/project format (`9:16` vs `16:9`).
  3. Subtitle `.srt` integrity, non-empty metadata/caption, and verified asset licensing rights.
  4. Post-error reconciliation & idempotency checks to recover cleanly from transient network failures without publishing duplicate videos.

---

## 5. RAG Learning Memory, QLoRA Fine-Tuning & 10:00 AM IST Reports

- **RAG Knowledge Memory (`knowledge_chunks`)**: Chunks and embeds channel style guides, winning hooks, series lore, and analytics takeaways (`nomic-embed-text` when Ollama is available, or deterministic hashed cosine vectors) with strict `tenant_id` filtering.
- **QLoRA Fine-Tuning Pipeline (`training_examples` + `training/qlora_train.py`)**: Collects curated high-score pairs and approved drafts, exports deduplicated `channel-training-dataset.jsonl`, trains LoRA adapters locally on your RTX 3060 12 GB GPU (`bitsandbytes` 4-bit), and registers a Modelfile back into Ollama.
- **Automated Daily Email Reports (`10:00 AM IST`)**: Scheduled scheduler tick and Cloud Function trigger compile daily published counts, renders, failures, analytics, and an AI strategy summary into an HTML/text digest sent via **Resend** or **SMTP TLS/STARTTLS**, deduplicated by `(owner_uid, report_date)`.
