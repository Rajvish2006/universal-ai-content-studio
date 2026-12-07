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
6. Start interactively with `start-worker.bat`, or install auto-start on boot via elevated PowerShell:
   ```powershell
   powershell -ExecutionPolicy Bypass -File C:\AIChannelWorker\register-task.ps1
   ```
