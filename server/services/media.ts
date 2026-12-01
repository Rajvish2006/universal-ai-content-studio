import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import ffmpegStatic from 'ffmpeg-static';
import { GoogleGenAI } from '@google/genai';
import type Database from 'better-sqlite3';
import { ASSETS_DIR, EXPORTS_DIR, config, redactSecrets } from '../config.ts';
import { addOwnerLog, nowIso } from '../db.ts';
import { resolveSafePath } from '../security.ts';

const execFileAsync = promisify(execFile);

export function resolveFfmpegBinary(): { bin: string; source: 'env' | 'bundled' | 'path' } {
  const envPath = (process.env.FFMPEG_PATH || '').trim();
  if (envPath && fs.existsSync(envPath)) {
    return { bin: envPath, source: 'env' };
  }
  const bundled = typeof ffmpegStatic === 'string' ? ffmpegStatic : '';
  if (bundled && fs.existsSync(bundled)) {
    try {
      if (process.platform !== 'win32') fs.chmodSync(bundled, 0o755);
    } catch {
      // ignore chmod errors if read-only
    }
    return { bin: bundled, source: 'bundled' };
  }
  return { bin: 'ffmpeg', source: 'path' };
}

function resolveOptionalFfprobeBinary(): string | null {
  const envPath = (process.env.FFPROBE_PATH || '').trim();
  if (envPath && fs.existsSync(envPath)) {
    return envPath;
  }
  return 'ffprobe';
}

export interface MediaToolchainStatus {
  ffmpegAvailable: boolean;
  ffprobeAvailable: boolean;
  ffmpegVersion: string | null;
  ffmpegSource: 'env' | 'bundled' | 'path';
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
  const { bin: ffmpegBin, source: ffmpegSource } = resolveFfmpegBinary();
  const ffprobeBin = resolveOptionalFfprobeBinary();

  try {
    const { stdout } = await execFileAsync(ffmpegBin, ['-version'], { timeout: 5000 });
    ffmpegAvailable = true;
    ffmpegVersion = stdout.split('\n')[0]?.trim() || 'ffmpeg detected';
  } catch (err) {
    error = `FFmpeg unavailable (${ffmpegSource}): ${err instanceof Error ? err.message : String(err)}`;
  }

  if (ffmpegAvailable) {
    if (ffprobeBin) {
      try {
        await execFileAsync(ffprobeBin, ['-version'], { timeout: 5000 });
        ffprobeAvailable = true;
      } catch {
        ffprobeAvailable = false;
      }
    }

    try {
      const { stdout } = await execFileAsync(ffmpegBin, ['-hide_banner', '-encoders'], { timeout: 5000 });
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
    ffmpegSource,
    nvencAvailable,
    recommendedEncoder: ffmpegAvailable ? (nvencAvailable ? 'h264_nvenc' : 'libx264') : null,
    ttsConfigured,
    ttsProvider: config.ttsProvider,
    captionAlignment: 'estimated_from_script',
    error,
  };
}

function parseFfmpegDurationSeconds(output: string): number | null {
  const match = output.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  if (!match) return null;
  const hours = Number.parseInt(match[1], 10);
  const mins = Number.parseInt(match[2], 10);
  const secs = Number.parseFloat(match[3]);
  const total = hours * 3600 + mins * 60 + secs;
  return Number.isFinite(total) && total > 0 ? Math.round(total * 10) / 10 : null;
}

export async function probeMediaDuration(filePath: string): Promise<number | null> {
  const ffprobeBin = resolveOptionalFfprobeBinary();
  if (ffprobeBin) {
    try {
      const { stdout } = await execFileAsync(
        ffprobeBin,
        ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', filePath],
        { timeout: 8000 },
      );
      const parsed = Number.parseFloat(stdout.trim());
      if (Number.isFinite(parsed) && parsed > 0) {
        return Math.round(parsed * 10) / 10;
      }
    } catch {
      // Fall back to ffmpeg -i inspection below when standalone ffprobe is not installed
    }
  }

  try {
    const { bin: ffmpegBin } = resolveFfmpegBinary();
    const { stdout, stderr } = await execFileAsync(ffmpegBin, ['-hide_banner', '-i', filePath], { timeout: 8000 });
    return parseFfmpegDurationSeconds(`${stdout}\n${stderr}`);
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string };
    const combined = `${e.stdout || ''}\n${e.stderr || ''}`;
    return parseFfmpegDurationSeconds(combined);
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

function formatAssTime(totalSeconds: number): string {
  const s = Math.max(0, totalSeconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = Math.floor(s % 60);
  const cs = Math.floor((s - Math.floor(s)) * 100);
  return `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

function escapeAssText(raw: string, maxChars = 140): string {
  return raw
    .replace(/\r?\n+/g, ' ')
    .replace(/[{}]/g, '')
    .replace(/\\/g, '/')
    .trim()
    .slice(0, maxChars);
}

function formatSrtTime(totalSeconds: number): string {
  const s = Math.max(0, totalSeconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = Math.floor(s % 60);
  const ms = Math.floor((s - Math.floor(s)) * 1000);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
}

export function mapLanguageToIso639(language?: string | null): string {
  const lower = String(language || 'English').trim().toLowerCase();
  if (lower.startsWith('hi') && !lower.includes('hinglish')) return 'hi';
  if (lower.startsWith('es') || lower.includes('spanish')) return 'es';
  if (lower.startsWith('fr')) return 'fr';
  if (lower.startsWith('de')) return 'de';
  if (lower.startsWith('pt')) return 'pt';
  if (lower.startsWith('ja')) return 'ja';
  return 'en';
}

function extractCaptionSegments(params: {
  duration: number;
  title?: string;
  hook?: string;
  scriptText?: string;
  suggestedScenes?: Array<{ timestamp_range?: string; visual_cue?: string; narration_line?: string }>;
}): Array<{ start: number; end: number; main: string; cue: string }> {
  const scenes = (params.suggestedScenes || []).filter((s) => (s.narration_line || s.visual_cue || '').trim());
  const scriptLines = (params.scriptText || '')
    .split(/(?<=[.!?])\s+|\n+/)
    .map((x) => x.trim())
    .filter(Boolean);
  const hookClean = (params.hook || '').trim();
  const combinedLines =
    hookClean && (!scriptLines.length || !scriptLines[0].toLowerCase().includes(hookClean.toLowerCase().slice(0, 20)))
      ? [hookClean, ...scriptLines]
      : scriptLines.length > 0
        ? scriptLines
        : [hookClean || params.title || 'Automated short-form video.'];

  const chunks: Array<{ main: string; cue: string }> =
    scenes.length > 0
      ? scenes.map((s) => ({
          main: escapeAssText(s.narration_line || s.visual_cue || '', 150),
          cue: escapeAssText(s.visual_cue ? `Visual: ${s.visual_cue}` : '', 90),
        }))
      : combinedLines.slice(0, 10).map((line) => ({ main: escapeAssText(line, 150), cue: '' }));

  const safeChunks = chunks.length > 0 ? chunks : [{ main: escapeAssText(params.title || 'Short-form draft'), cue: '' }];
  const slice = params.duration / safeChunks.length;
  return safeChunks.map((chunk, idx) => ({
    start: idx * slice,
    end: idx === safeChunks.length - 1 ? params.duration : (idx + 1) * slice,
    main: chunk.main,
    cue: chunk.cue,
  }));
}

export function buildSrtSubtitles(params: {
  duration: number;
  title?: string;
  hook?: string;
  scriptText?: string;
  suggestedScenes?: Array<{ timestamp_range?: string; visual_cue?: string; narration_line?: string }>;
}): string {
  const duration = Math.min(180, Math.max(5, Number(params.duration) || 35));
  const segments = extractCaptionSegments({ ...params, duration });
  return segments
    .map(
      (seg, idx) =>
        `${idx + 1}\n${formatSrtTime(seg.start)} --> ${formatSrtTime(seg.end)}\n${seg.main}`,
    )
    .join('\n\n')
    .concat('\n');
}

function buildStoryboardAss(params: {
  duration: number;
  title?: string;
  hook?: string;
  scriptText?: string;
  suggestedScenes?: Array<{ timestamp_range?: string; visual_cue?: string; narration_line?: string }>;
  subtitleStyle?: string;
}): string {
  const styleChoice = (params.subtitleStyle || 'Bold').toLowerCase();
  const sceneStyle =
    styleChoice === 'minimal'
      ? 'Style: Scene,Noto Sans,42,&H00FFFFFF,&H000000FF,&H00000000,&H60000000,0,0,0,0,100,100,0,0,1,3,2,2,75,75,180,1'
      : styleChoice === 'high contrast'
        ? 'Style: Scene,Noto Sans,56,&H0000FFFF,&H000000FF,&H00000000,&HE0000000,-1,0,0,0,100,100,0,0,3,20,0,5,70,70,150,1'
        : 'Style: Scene,Noto Sans,50,&H00F8FAFC,&H000000FF,&H000F172A,&HC0090B11,-1,0,0,0,100,100,0,0,3,18,0,5,75,75,140,1';

  const header = `[Script Info]
ScriptType: v4.00+
PlayResX: 1080
PlayResY: 1920
WrapStyle: 1

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Title,Noto Sans,56,&H00FFFFFF,&H000000FF,&H000F172A,&HB0090B11,-1,0,0,0,100,100,0,0,3,16,0,8,70,70,150,1
${sceneStyle}
Style: Cue,Noto Sans,34,&H0093C5FD,&H000000FF,&H000F172A,&HA0090B11,0,0,0,0,100,100,0,0,3,12,0,2,75,75,170,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;

  const lines: string[] = [];
  const headline = escapeAssText(params.hook || params.title || 'AI Creator Studio', 110);
  if (headline) {
    lines.push(`Dialogue: 0,0:00:00.00,${formatAssTime(params.duration)},Title,,0,0,0,,${headline}`);
  }

  const segments = extractCaptionSegments(params);
  segments.forEach((seg) => {
    lines.push(`Dialogue: 0,${formatAssTime(seg.start)},${formatAssTime(seg.end)},Scene,,0,0,0,,${seg.main}`);
    if (seg.cue) {
      lines.push(`Dialogue: 0,${formatAssTime(seg.start)},${formatAssTime(seg.end)},Cue,,0,0,0,,${seg.cue}`);
    }
  });

  return header + lines.join('\n') + '\n';
}

export async function runPersistentRenderJob(
  db: Database.Database,
  params: {
    jobId: number;
    ownerUid: string;
    channelId: number;
    contentId: number;
    assetPath?: string | null;
    durationSeconds: number;
    includeNarration?: boolean;
    ttsProvider?: string;
    subtitleStyle?: string;
    title?: string;
    hook?: string;
    scriptText?: string;
    suggestedScenes?: Array<{ timestamp_range?: string; visual_cue?: string; narration_line?: string }>;
  },
): Promise<{ outputPath: string; subtitlePath: string; encoder: string; mode: 'user_footage' | 'ai_synthesized' }> {
  const toolchain = await detectMediaToolchain();
  if (!toolchain.ffmpegAvailable) {
    throw new Error(
      toolchain.error ||
        'FFmpeg is required for video rendering. Install FFmpeg and ensure it is on the system PATH.',
    );
  }

  let resolvedInput: string | null = null;
  if (params.assetPath) {
    const safe = resolveSafePath(ASSETS_DIR, params.assetPath);
    if (!fs.existsSync(safe)) {
      throw new Error('Selected channel video asset no longer exists on disk.');
    }
    resolvedInput = safe;
  }

  const outputPath = getOwnerExportPath(params.ownerUid, params.channelId, params.contentId);
  const subtitlePath = outputPath.replace(/\.mp4$/, '.srt');
  const assPath = outputPath.replace(/\.mp4$/, '.ass');
  const duration = Math.min(180, Math.max(5, Number(params.durationSeconds) || 35));
  const burnSubtitles = (params.subtitleStyle || 'Bold').trim().toLowerCase() !== 'none';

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
  if (params.includeNarration && params.scriptText && activeTtsProvider !== 'none') {
    appendJobLog(`Generating narration via ${activeTtsProvider}...`, 15);
    narrationPath = outputPath.replace(/\.mp4$/, activeTtsProvider === 'gemini' ? '.wav' : '.mp3');
    await generateOptionalNarration(params.scriptText, narrationPath, activeTtsProvider);
  }

  // Always write persistent .srt subtitle track for closed captions & download
  fs.writeFileSync(
    subtitlePath,
    buildSrtSubtitles({
      duration,
      title: params.title,
      hook: params.hook,
      scriptText: params.scriptText,
      suggestedScenes: params.suggestedScenes,
    }),
    'utf8',
  );

  if (burnSubtitles) {
    fs.writeFileSync(
      assPath,
      buildStoryboardAss({
        duration,
        title: params.title,
        hook: params.hook,
        scriptText: params.scriptText,
        suggestedScenes: params.suggestedScenes,
        subtitleStyle: params.subtitleStyle,
      }),
      'utf8',
    );
  }

  const safeAssFilterPath = assPath.replace(/\\/g, '/').replace(/:/g, '\\:');
  const renderMode: 'user_footage' | 'ai_synthesized' = resolvedInput ? 'user_footage' : 'ai_synthesized';

  const runFfmpeg = (encoder: 'h264_nvenc' | 'libx264'): Promise<void> =>
    new Promise((resolve, reject) => {
      const videoInputs = resolvedInput
        ? ['-stream_loop', '-1', '-i', resolvedInput]
        : [
            '-f',
            'lavfi',
            '-i',
            `gradients=s=1080x1920:r=30:speed=0.04:c0=0x0f172a:c1=0x1e1b4b:c2=0x312e81:c3=0x0f766e:d=${duration}`,
          ];

      const audioInputs = narrationPath
        ? ['-i', narrationPath]
        : ['-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo'];

      const subtitleFilter = burnSubtitles ? `ass=${safeAssFilterPath},` : '';
      const vf = resolvedInput
        ? `scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,fps=30,eq=brightness=-0.10:contrast=1.06,${subtitleFilter}drawbox=x=0:y=1906:w=iw*(t/${duration}):h=14:color=0x38bdf8@0.9:t=fill`
        : `${subtitleFilter}drawbox=x=0:y=1906:w=iw*(t/${duration}):h=14:color=0x38bdf8@0.9:t=fill`;

      const args = [
        '-y',
        ...videoInputs,
        ...audioInputs,
        '-map',
        '0:v:0',
        '-map',
        '1:a:0',
        '-t',
        String(duration),
        '-vf',
        vf,
        ...(narrationPath ? ['-af', 'apad'] : []),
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

      const { bin: ffmpegBin } = resolveFfmpegBinary();
      const child = spawn(ffmpegBin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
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
  appendJobLog(
    `Starting vertical 1080x1920 render (${renderMode}, ${usedEncoder}, subtitles=${params.subtitleStyle || 'Bold'})...`,
    35,
  );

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
    if (fs.existsSync(assPath)) {
      fs.rmSync(assPath, { force: true });
    }
  }

  appendJobLog(
    `Render complete (${renderMode}, ${usedEncoder}) with .srt subtitle track ready.`,
    100,
  );
  addOwnerLog(
    db,
    params.ownerUid,
    'renderer',
    `Rendered content #${params.contentId} (${renderMode}, ${usedEncoder}) + .srt subtitles.`,
    params.channelId,
  );
  return { outputPath, subtitlePath, encoder: usedEncoder, mode: renderMode };
}
