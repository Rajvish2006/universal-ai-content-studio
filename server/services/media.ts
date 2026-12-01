import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { GoogleGenAI } from '@google/genai';
import type Database from 'better-sqlite3';
import { ASSETS_DIR, EXPORTS_DIR, config, redactSecrets } from '../config.ts';
import { addOwnerLog, nowIso } from '../db.ts';
import { resolveSafePath } from '../security.ts';

const execFileAsync = promisify(execFile);

export interface MediaToolchainStatus {
  ffmpegAvailable: boolean;
  ffprobeAvailable: boolean;
  ffmpegVersion: string | null;
  nvencAvailable: boolean;
  recommendedEncoder: 'h264_nvenc' | 'libx264' | null;
  ttsConfigured: boolean;
  ttsProvider: string;
  captionAlignment: 'estimated_from_script';
  error: string | null;
}

export async function detectMediaToolchain(): Promise<MediaToolchainStatus> {
  let ffmpegAvailable = false;
  let ffprobeAvailable = false;
  let ffmpegVersion: string | null = null;
  let nvencAvailable = false;
  let error: string | null = null;

  try {
    const { stdout } = await execFileAsync('ffmpeg', ['-version'], { timeout: 5000 });
    ffmpegAvailable = true;
    ffmpegVersion = stdout.split('\n')[0]?.trim() || 'ffmpeg detected';
  } catch (err) {
    error = `FFmpeg not found on PATH: ${err instanceof Error ? err.message : String(err)}`;
  }

  if (ffmpegAvailable) {
    try {
      await execFileAsync('ffprobe', ['-version'], { timeout: 5000 });
      ffprobeAvailable = true;
    } catch {
      ffprobeAvailable = false;
    }

    try {
      const { stdout } = await execFileAsync('ffmpeg', ['-hide_banner', '-encoders'], { timeout: 5000 });
      nvencAvailable = /\bh264_nvenc\b/.test(stdout);
    } catch {
      nvencAvailable = false;
    }
  }

  const ttsConfigured =
    (config.ttsProvider === 'elevenlabs' && Boolean(config.elevenLabsApiKey && config.elevenLabsVoiceId)) ||
    (config.ttsProvider === 'gemini' && Boolean(config.geminiApiKey && config.geminiTtsModel));

  return {
    ffmpegAvailable,
    ffprobeAvailable,
    ffmpegVersion,
    nvencAvailable,
    recommendedEncoder: ffmpegAvailable ? (nvencAvailable ? 'h264_nvenc' : 'libx264') : null,
    ttsConfigured,
    ttsProvider: config.ttsProvider,
    captionAlignment: 'estimated_from_script',
    error,
  };
}

export async function probeMediaDuration(filePath: string): Promise<number | null> {
  try {
    const { stdout } = await execFileAsync(
      'ffprobe',
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', filePath],
      { timeout: 8000 },
    );
    const parsed = Number.parseFloat(stdout.trim());
    return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed * 10) / 10 : null;
  } catch {
    return null;
  }
}

export function getOwnerAssetDir(ownerUid: string, channelId: number): string {
  const safeUid = ownerUid.replace(/[^a-zA-Z0-9_-]/g, '_');
  const dir = resolveSafePath(ASSETS_DIR, path.join(ASSETS_DIR, safeUid, `channel-${channelId}`));
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function getOwnerExportPath(ownerUid: string, channelId: number, contentId: number): string {
  const safeUid = ownerUid.replace(/[^a-zA-Z0-9_-]/g, '_');
  const dir = resolveSafePath(EXPORTS_DIR, path.join(EXPORTS_DIR, safeUid, `channel-${channelId}`));
  fs.mkdirSync(dir, { recursive: true });
  return resolveSafePath(EXPORTS_DIR, path.join(dir, `content-${contentId}.mp4`));
}

// Track active child processes so users can safely cancel an in-flight render
const activeRenderProcesses = new Map<number, { kill: () => void }>();

export function cancelRenderJobProcess(jobId: number): boolean {
  const proc = activeRenderProcesses.get(jobId);
  if (!proc) return false;
  proc.kill();
  activeRenderProcesses.delete(jobId);
  return true;
}

export async function generateOptionalNarration(
  text: string,
  outAudioPath: string,
  providerOverride?: string,
): Promise<void> {
  const provider = (providerOverride || config.ttsProvider || 'none').toLowerCase();
  if (provider === 'none') {
    throw new Error('Narration provider is disabled (TTS_PROVIDER=none).');
  }
  if (provider === 'gemini') {
    if (!config.geminiApiKey) {
      throw new Error('Gemini TTS selected, but GEMINI_API_KEY is not configured in server Secrets.');
    }
    const ttsModel = (config.geminiTtsModel || 'gemini-3.8-flash-lite-tts').trim();
    const ai = new GoogleGenAI({
      apiKey: config.geminiApiKey,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });
    const response = await ai.models.generateContent({
      model: ttsModel,
      contents: [
        {
          role: 'user',
          parts: [
            {
              text: text.slice(0, 2500),
            },
          ],
        },
      ],
      config: {
        responseModalities: ['AUDIO'],
        speechConfig: {
          voiceConfig: {
            prebuiltVoiceConfig: { voiceName: 'Kore' },
          },
        },
      },
    });
    const base64Audio = response.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
    if (!base64Audio) {
      throw new Error(`Gemini TTS model "${ttsModel}" did not return audio data.`);
    }
    fs.writeFileSync(outAudioPath, Buffer.from(base64Audio, 'base64'));
    return;
  }
  if (provider === 'elevenlabs') {
    if (!config.elevenLabsApiKey || !config.elevenLabsVoiceId) {
      throw new Error('ElevenLabs TTS selected, but ELEVENLABS_API_KEY or ELEVENLABS_VOICE_ID is missing.');
    }
    const res = await fetch(
      `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(config.elevenLabsVoiceId)}`,
      {
        method: 'POST',
        headers: {
          'xi-api-key': config.elevenLabsApiKey,
          'Content-Type': 'application/json',
          Accept: 'audio/mpeg',
        },
        body: JSON.stringify({ text: text.slice(0, 2500) }),
      },
    );
    if (!res.ok) {
      throw new Error(`ElevenLabs TTS failed with HTTP ${res.status}`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    fs.writeFileSync(outAudioPath, buf);
    return;
  }
  throw new Error(`Narration provider "${provider}" is not configured with a valid voice model.`);
}

export async function runPersistentRenderJob(
  db: Database.Database,
  params: {
    jobId: number;
    ownerUid: string;
    channelId: number;
    contentId: number;
    assetPath: string;
    durationSeconds: number;
    includeNarration?: boolean;
    ttsProvider?: string;
    scriptText?: string;
  },
): Promise<{ outputPath: string; encoder: string }> {
  const toolchain = await detectMediaToolchain();
  if (!toolchain.ffmpegAvailable) {
    throw new Error(
      toolchain.error ||
        'FFmpeg is required for video rendering. Install FFmpeg and ensure it is on the system PATH.',
    );
  }

  const resolvedInput = resolveSafePath(ASSETS_DIR, params.assetPath);
  if (!fs.existsSync(resolvedInput)) {
    throw new Error('Source media file no longer exists on disk.');
  }
  const outputPath = getOwnerExportPath(params.ownerUid, params.channelId, params.contentId);
  const duration = Math.min(180, Math.max(5, Number(params.durationSeconds) || 35));

  const appendJobLog = (line: string, progress?: number) => {
    const job = db
      .prepare('SELECT logs_json FROM publishing_jobs WHERE id = ? AND owner_uid = ?')
      .get(params.jobId, params.ownerUid) as { logs_json: string } | undefined;
    const logs = job ? (JSON.parse(job.logs_json || '[]') as string[]) : [];
    logs.push(`[${nowIso()}] ${redactSecrets(line)}`);
    db.prepare(
      `UPDATE publishing_jobs SET logs_json = ?, progress = COALESCE(?, progress), updated_at = ? WHERE id = ? AND owner_uid = ?`,
    ).run(JSON.stringify(logs.slice(-40)), progress ?? null, nowIso(), params.jobId, params.ownerUid);
  };

  let narrationPath: string | null = null;
  const activeTtsProvider = (params.ttsProvider || config.ttsProvider || 'none').toLowerCase();
  if (params.includeNarration && params.scriptText) {
    appendJobLog(`Generating narration via ${activeTtsProvider}...`, 15);
    narrationPath = outputPath.replace(/\.mp4$/, activeTtsProvider === 'gemini' ? '.wav' : '.mp3');
    await generateOptionalNarration(params.scriptText, narrationPath, activeTtsProvider);
  }

  const runFfmpeg = (encoder: 'h264_nvenc' | 'libx264'): Promise<void> =>
    new Promise((resolve, reject) => {
      const args = [
        '-y',
        '-stream_loop',
        '-1',
        '-i',
        resolvedInput,
        ...(narrationPath ? ['-i', narrationPath, '-map', '0:v:0', '-map', '1:a:0'] : []),
        '-t',
        String(duration),
        '-vf',
        'scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,fps=30',
        '-c:v',
        encoder,
        ...(encoder === 'libx264' ? ['-preset', 'veryfast'] : ['-preset', 'p4']),
        '-pix_fmt',
        'yuv420p',
        '-r',
        '30',
        '-c:a',
        'aac',
        '-ar',
        '48000',
        '-b:a',
        '192k',
        '-movflags',
        '+faststart',
        outputPath,
      ];

      const child = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
      activeRenderProcesses.set(params.jobId, { kill: () => child.kill('SIGTERM') });

      let stderrTail = '';
      child.stderr.on('data', (chunk: Buffer) => {
        stderrTail = (stderrTail + chunk.toString('utf8')).slice(-1500);
      });

      const timeout = setTimeout(() => {
        child.kill('SIGTERM');
        reject(new Error('FFmpeg render exceeded 180s timeout.'));
      }, 180000);

      child.on('error', (err) => {
        clearTimeout(timeout);
        activeRenderProcesses.delete(params.jobId);
        reject(err);
      });

      child.on('close', (code, signal) => {
        clearTimeout(timeout);
        activeRenderProcesses.delete(params.jobId);
        if (signal === 'SIGTERM') {
          reject(new Error('Render job was canceled.'));
        } else if (code === 0 && fs.existsSync(outputPath)) {
          resolve();
        } else {
          reject(new Error(`FFmpeg (${encoder}) exited with code ${code}: ${stderrTail.slice(-300)}`));
        }
      });
    });

  let usedEncoder: 'h264_nvenc' | 'libx264' = toolchain.nvencAvailable ? 'h264_nvenc' : 'libx264';
  appendJobLog(`Starting vertical 1080x1920 render (${usedEncoder})...`, 35);

  try {
    await runFfmpeg(usedEncoder);
  } catch (err) {
    const jobRow = db
      .prepare('SELECT status FROM publishing_jobs WHERE id = ?')
      .get(params.jobId) as { status: string } | undefined;
    if (jobRow?.status === 'canceled') throw err;

    if (usedEncoder === 'h264_nvenc') {
      appendJobLog('NVENC failed; falling back to CPU libx264 encoder.', 50);
      usedEncoder = 'libx264';
      await runFfmpeg('libx264');
    } else {
      throw err;
    }
  } finally {
    if (narrationPath && fs.existsSync(narrationPath)) {
      fs.rmSync(narrationPath, { force: true });
    }
  }

  appendJobLog(`Render complete (${usedEncoder}). Captions remain unaligned unless transcript timing is provided.`, 100);
  addOwnerLog(db, params.ownerUid, 'renderer', `Rendered content #${params.contentId} using ${usedEncoder}.`, params.channelId);
  return { outputPath, encoder: usedEncoder };
}
