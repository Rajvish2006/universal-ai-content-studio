# Windows Local AI Worker (`C:\AIChannelWorker`)

Hardware target: **Windows 11 · NVIDIA RTX 3060 · 16 GB RAM · Local Ollama**

## Security & Connectivity Model
- **Strictly Outbound HTTPS Polling**: Calls `/v1/worker/jobs/lease`, `/heartbeat`, `/complete`, and `/fail` on your Cloud Run / Studio backend.
- **No Cloudflare Tunnel**, **no public `localhost:11434` exposure**, and **no Firebase Admin SDK keys** on your PC.

## Quick Setup
1. Copy the contents of `windows-worker/` to `C:\AIChannelWorker`.
2. Ensure Ollama, FFmpeg (`winget install Gyan.FFmpeg`), and Python 3.11+ are installed.
3. Pull models tailored to 16 GB RAM + RTX 3060 12 GB VRAM:
   ```powershell
   ollama pull qwen3:8b
   ollama pull qwen3:4b
   ollama pull llama3.2:latest
   ollama pull nomic-embed-text
   ```
4. Run `install-worker.bat`.
5. In the Studio web dashboard -> **Local Workers**, create a worker device token (`wkt_...`) and paste it into `C:\AIChannelWorker\.env` alongside your `CLOUD_API_URL`.
6. Start interactively with `start-worker.bat`, or install headless auto-start after Windows login (no browser, hidden window, auto-restart on failure) via elevated PowerShell:
   ```powershell
   powershell -ExecutionPolicy Bypass -File C:\AIChannelWorker\register-task.ps1
   Start-ScheduledTask -TaskName AIChannelLocalWorker
   ```

## Headless Management Commands (PowerShell)
```powershell
# Check status
Get-ScheduledTask -TaskName AIChannelLocalWorker | Get-ScheduledTaskInfo

# Tail structured rotating logs (tokens are automatically redacted)
Get-Content -Path C:\AIChannelWorker\logs\worker.log -Tail 50 -Wait

# Stop safely / restart
Stop-ScheduledTask -TaskName AIChannelLocalWorker
Start-ScheduledTask -TaskName AIChannelLocalWorker

# Remove auto-start task
powershell -ExecutionPolicy Bypass -File C:\AIChannelWorker\register-task.ps1 -Unregister
```

## Offline Recovery & Security
- Monitors both **internet reachability** and **local Ollama** (`/api/tags`) health on every poll cycle.
- Uses exponential backoff when the backend is unreachable.
- Persists finished job results to `work\pending_completions.json` if the connection drops during upload/completion and replays them automatically once online (idempotent via `idempotency_key`).
- Redacts `Bearer`, `wkt_`, `AIza`, and `EA...` tokens from rotating disk logs (`logs\worker.log`) and heartbeat log tails.
