# Production Deployment & Windows 11 RTX 3060 Worker Guide

This guide walks step-by-step through deploying **ContentOS** to Google Cloud & Firebase and connecting your Windows 11 local AI workstation (`C:\AIChannelWorker`) using secure outbound HTTPS polling.

---

## 1. Environment Variables (Cloud Run / Server Backend)

Copy `.env.example` and configure the following secrets in Google Cloud Run / Secret Manager (never commit real secrets or expose them to the frontend):

| Variable | Purpose |
| :--- | :--- |
| `GEMINI_API_KEY` | Google Gemini API key for cloud planning, TTS & scripts |
| `GEMINI_MODEL` | Default cloud model (e.g. `gemini-2.5-flash`) |
| `FREE_TIER_ONLY` | Keep `true` to block paid-only models (`veo-*`, `lyria-*`) |
| `TOKEN_ENCRYPTION_KEY` | Random 32+ byte secret for AES-256-GCM OAuth token encryption |
| `OAUTH_STATE_SECRET` | Random secret signing OAuth state nonces |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | YouTube Data API + Analytics OAuth credentials |
| `META_APP_ID` / `META_APP_SECRET` | Instagram Business Login App ID & Secret |
| `APP_URL` | Public HTTPS URL of the Cloud Run backend |
| `RESEND_API_KEY` **or** `SMTP_HOST` + `SMTP_PORT` + `SMTP_USER` + `SMTP_PASS` | Outbound mailer for 10:00 AM IST daily reports |
| `REPORT_FROM_EMAIL` | Verified sender address (e.g. `reports@yourdomain.com`) |
| `DAILY_REPORT_CRON_SECRET` | Shared secret header (`x-cron-secret`) for Cloud Scheduler / Cloud Function calls |
| `SUPER_ADMIN_EMAILS` | Comma-separated Super Admin emails (includes `vraj56630@gmail.com`) |

---

## 2. Firebase & Cloud Run Deployment

### A. Firestore Rules & Storage Rules
1. Ensure Firebase CLI is authenticated against project `gleaming-dispatch-1kx2q`.
2. Deploy rules:
   ```bash
   firebase deploy --only firestore:rules,storage
   ```
   *(Already includes `firestore.rules` for multi-tenant isolation and `storage.rules` for owner/worker access under `gleaming-dispatch-1kx2q.firebasestorage.app`.)*

### B. Firebase Cloud Functions (`functions/`)
1. Install and deploy Cloud Functions:
   ```bash
   cd functions && npm install && cd ..
   firebase deploy --only functions
   ```
2. Set Cloud Function runtime env vars (`STUDIO_API_BASE`, `DAILY_REPORT_CRON_SECRET`) so the `10:00 AM IST` scheduled function (`0 10 * * *`, `Asia/Kolkata`) triggers `POST /api/reports/cron-dispatch` securely every morning, while `reclaimStaleWorkerLeases` and `archiveOldAuditLogs` maintain hygiene.

### C. Build & Run Cloud Run Container
```bash
npm ci
npm run build
npm start
```
Ensure `PORT=3000` (or Cloud Run `$PORT` mapped via `server.ts`), and attach persistent volume / Cloud Storage bucket backup for `/app/data` if using single-instance SQLite alongside Firestore cloud sync.

---

## 3. Windows 11 Local AI Worker Setup (`C:\AIChannelWorker`)

Hardware profile supported out of the box:
- **OS**: Windows 11
- **GPU**: NVIDIA RTX 3060 (12 GB VRAM) with NVENC `h264_nvenc`
- **RAM**: 16 GB RAM
- **Local AI**: Ollama (`qwen3:8b`, `qwen3:4b`, `llama3.2:latest`, `nomic-embed-text`)

### Step 1: Install Prerequisites on Windows 11
1. Install **Python 3.11+** (check "Add Python to PATH").
2. Install **Ollama** (`https://ollama.com/download/windows`) and pull your starter models:
   ```powershell
   ollama pull qwen3:8b
   ollama pull qwen3:4b
   ollama pull llama3.2:latest
   ollama pull nomic-embed-text
   ```
3. Install **FFmpeg** (with `h264_nvenc` support) and verify `ffmpeg -version` works in Command Prompt.

### Step 2: Generate a Worker Device Token in the Web Studio
1. Open the **ContentOS** web app → **Workers & AI Router** tab.
2. Enter your device label (e.g., `Windows-RTX3060`) and click **Generate Worker Device Token**.
3. Copy the generated `.env` configuration block (`STUDIO_API_BASE`, `WORKER_TOKEN` starting with `wkt_...`, `WORKER_DEVICE_ID`).

### Step 3: Copy & Install `C:\AIChannelWorker`
1. Copy the contents of `/windows-worker/` from this repository into `C:\AIChannelWorker\`.
2. Open PowerShell in `C:\AIChannelWorker\` and run:
   ```cmd
   install-worker.bat
   ```
   This creates `.venv`, installs dependencies (`requests`, `psutil`, `python-dotenv`, `faster-whisper`, optional `nvidia-ml-py3`), and scaffolds `.env` if missing.
3. Paste your `STUDIO_API_BASE`, `WORKER_TOKEN`, and `WORKER_DEVICE_ID` into `C:\AIChannelWorker\.env`.

### Step 4: Start & Verify Outbound Polling
Run:
```cmd
start-worker.bat
```
Within 5 seconds, your PC will appear as **`online`** in the Studio UI under **Workers & AI Router**, showing real GPU model, VRAM usage, RAM %, installed Ollama models, and heartbeats — with **zero open inbound ports** and **zero Cloudflare Tunnels**.

### Step 5: Enable Windows Task Scheduler Auto-Start
Run PowerShell as Administrator in `C:\AIChannelWorker\`:
```powershell
powershell -ExecutionPolicy Bypass -File .\register-task.ps1
```
This registers `AIChannelWorker` to start automatically on boot/logon and restart cleanly on power recovery.

---

## 4. Local QLoRA Fine-Tuning on RTX 3060 (Optional)

1. Go to **AI Training & Characters** → **QLoRA JSONL Fine-Tuning** → **Download `.jsonl`**.
2. On your Windows PC, install PyTorch CUDA + `transformers`, `peft`, `trl`, `bitsandbytes`, `datasets`.
3. Run:
   ```cmd
   python training\qlora_train.py --dataset channel-training-dataset.jsonl --base-model unsloth/Qwen2.5-7B-Instruct-bnb-4bit --output-dir ./lora_out
   ```
4. Register the exported GGUF/Modelfile in Ollama (`ollama create my-channel-voice -f ./lora_out/Modelfile`) and select it in **Account & Settings**.
