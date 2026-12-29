import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';
import { GoogleGenAI } from '@google/genai';
import type Database from 'better-sqlite3';
import { ASSETS_DIR, EXPORTS_DIR, config, redactSecrets } from '../config.ts';
import { addOwnerLog, nowIso } from '../db.ts';
import { asDbClient, type DbClient } from '../db/client.ts';
import { resolveConfinedStudioFile, resolveSafePath } from '../security.ts';
import {
  generateSynchronizedSceneVisuals,
  generateVideoThumbnailPng,
  resolveBundledFontsDir,
  type RenderedSceneVisual,
  type SceneTimingSegment,
} from './visuals.ts';
import type { CharacterAction, SceneEmotion } from './llm.ts';
import { type CharacterDesignConfig } from './training.ts';
import {
  assertGeminiQuotaAvailable,
  classifyGeminiApiError,
  createGeminiRequestId,
  GeminiGatewayError,
  getDefaultGeminiTranscribeModel,
  getDefaultGeminiTtsModel,
  getGeminiAudioClient,
  isDeprecatedGeminiModel,
  isPaidOnlyGeminiModel,
  isServerFreeTierEnforced,
  recordGeminiUsage,
  withGeminiRetry,
} from './geminiGateway.ts';

const execFileAsync = promisify(execFile);

export const VALID_GEMINI_TTS_VOICES = ['Kore', 'Puck', 'Charon', 'Fenrir', 'Zephyr'] as const;
export const VALID_TTS_EFFECTS = ['studio', 'warm_podcast', 'energetic_shorts', 'narrative', 'natural'] as const;
export type TtsEffectPreset = (typeof VALID_TTS_EFFECTS)[number];

export function buildVoiceoverAudioFilter(effect?: string): string {
  const e = String(effect || 'studio').trim().toLowerCase();
  switch (e) {
    case 'warm_podcast':
      return 'highpass=f=75,equalizer=f=180:t=q:w=1.1:g=2.5,equalizer=f=3200:t=q:w=1.2:g=1.8,acompressor=threshold=-19dB:ratio=3:attack=8:release=110:makeup=2,alimiter=limit=0.92';
    case 'energetic_shorts':
      return 'highpass=f=95,equalizer=f=2800:t=q:w=1.3:g=3.0,equalizer=f=5500:t=q:w=1.4:g=2.2,acompressor=threshold=-16dB:ratio=4:attack=5:release=80:makeup=3.2,alimiter=limit=0.92';
    case 'narrative':
      return 'highpass=f=70,equalizer=f=220:t=q:w=1.0:g=1.8,equalizer=f=4000:t=q:w=1.4:g=1.5,acompressor=threshold=-20dB:ratio=2.4:attack=10:release=140:makeup=1.6,alimiter=limit=0.92';
    case 'natural':
      return 'highpass=f=60,acompressor=threshold=-20dB:ratio=1.8:attack=12:release=150:makeup=1.0,alimiter=limit=0.94';
    case 'studio':
    default:
      return 'highpass=f=85,equalizer=f=240:t=q:w=1.2:g=1.4,equalizer=f=3400:t=q:w=1.3:g=2.4,acompressor=threshold=-18dB:ratio=3.2:attack=6:release=90:makeup=2.4,alimiter=limit=0.92';
  }
}

export async function masterAudioFileWithEffect(
  inputPath: string,
  outWavPath: string,
  effect?: string,
): Promise<void> {
  const { bin: ffmpegBin } = resolveFfmpegBinary();
  const af = buildVoiceoverAudioFilter(effect);
  await execFileAsync(
    ffmpegBin,
    ['-y', '-hide_banner', '-loglevel', 'error', '-i', inputPath, '-af', af, '-ar', '48000', '-ac', '1', outWavPath],
    { timeout: 15000 },
  );
}

const COMMON_FFMPEG_PATHS = ['/usr/bin/ffmpeg', '/usr/local/bin/ffmpeg', '/opt/homebrew/bin/ffmpeg'];
const COMMON_FFPROBE_PATHS = ['/usr/bin/ffprobe', '/usr/local/bin/ffprobe', '/opt/homebrew/bin/ffprobe'];
const TOOLCHAIN_SUCCESS_CACHE_MS = 60_000;
let cachedToolchainSuccess: { status: MediaToolchainStatus; expiresAt: number } | null = null;
const nodeRequire = createRequire(import.meta.url);

function isExistingFile(filePath: string): boolean {
  try {
    return Boolean(filePath) && fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function resolveFfmpegBinary(): { bin: string; source: 'env' | 'bundled' | 'path' } {
  const envPath = (process.env.FFMPEG_PATH || '').trim();
  if (envPath && isExistingFile(envPath)) {
    return { bin: envPath, source: 'env' };
  }
  for (const candidate of COMMON_FFMPEG_PATHS) {
    if (isExistingFile(candidate)) {
      return { bin: candidate, source: 'path' };
    }
  }
  try {
    const bundled = nodeRequire('ffmpeg-static') as string | null;
    if (typeof bundled === 'string' && isExistingFile(bundled)) {
      return { bin: bundled, source: 'bundled' };
    }
  } catch {
    // Optional dependency not installed; fall back to PATH lookup
  }
  return { bin: 'ffmpeg', source: 'path' };
}

function resolveOptionalFfprobeBinary(): string | null {
  const envPath = (process.env.FFPROBE_PATH || '').trim();
  if (envPath && isExistingFile(envPath)) {
    return envPath;
  }
  for (const candidate of COMMON_FFPROBE_PATHS) {
    if (isExistingFile(candidate)) {
      return candidate;
    }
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
  captionAlignment: 'audio_duration_synced' | 'estimated_from_script';
  visualEngine: string;
  error: string | null;
}

export async function detectMediaToolchain(options?: { bypassCache?: boolean }): Promise<MediaToolchainStatus> {
  if (!options?.bypassCache && cachedToolchainSuccess && Date.now() < cachedToolchainSuccess.expiresAt) {
    const effectiveTtsProvider =
      config.ttsProvider === 'none' && config.geminiApiKey ? 'gemini' : config.ttsProvider;
    const ttsConfigured =
      (effectiveTtsProvider === 'elevenlabs' && Boolean(config.elevenLabsApiKey && config.elevenLabsVoiceId)) ||
      (effectiveTtsProvider === 'gemini' && Boolean(config.geminiApiKey && config.geminiTtsModel));
    return {
      ...cachedToolchainSuccess.status,
      ttsConfigured,
      ttsProvider: effectiveTtsProvider,
      captionAlignment: ttsConfigured ? 'audio_duration_synced' : 'estimated_from_script',
    };
  }

  let ffmpegAvailable = false;
  let ffprobeAvailable = false;
  let ffmpegVersion: string | null = null;
  let nvencAvailable = false;
  let error: string | null = null;
  const { bin: ffmpegBin, source: ffmpegSource } = resolveFfmpegBinary();
  const ffprobeBin = resolveOptionalFfprobeBinary();

  try {
    const { stdout } = await execFileAsync(ffmpegBin, ['-version'], { timeout: 10000 });
    ffmpegAvailable = true;
    ffmpegVersion = stdout.split('\n')[0]?.trim() || 'ffmpeg detected';
  } catch (err) {
    error = `FFmpeg unavailable (${ffmpegSource}): ${err instanceof Error ? err.message : String(err)}`;
  }

  if (ffmpegAvailable) {
    if (ffprobeBin) {
      try {
        await execFileAsync(ffprobeBin, ['-version'], { timeout: 10000 });
        ffprobeAvailable = true;
      } catch {
        ffprobeAvailable = false;
      }
    }

    try {
      const { stdout } = await execFileAsync(ffmpegBin, ['-hide_banner', '-encoders'], { timeout: 10000 });
      nvencAvailable = /\bh264_nvenc\b/.test(stdout);
    } catch {
      nvencAvailable = false;
    }
  }

  const effectiveTtsProvider =
    config.ttsProvider === 'none' && config.geminiApiKey ? 'gemini' : config.ttsProvider;
  const ttsConfigured =
    (effectiveTtsProvider === 'elevenlabs' && Boolean(config.elevenLabsApiKey && config.elevenLabsVoiceId)) ||
    (effectiveTtsProvider === 'gemini' && Boolean(config.geminiApiKey && config.geminiTtsModel));

  const result: MediaToolchainStatus = {
    ffmpegAvailable,
    ffprobeAvailable,
    ffmpegVersion,
    ffmpegSource,
    nvencAvailable,
    recommendedEncoder: ffmpegAvailable ? (nvencAvailable ? 'h264_nvenc' : 'libx264') : null,
    ttsConfigured,
    ttsProvider: effectiveTtsProvider,
    captionAlignment: ttsConfigured ? 'audio_duration_synced' : 'estimated_from_script',
    visualEngine: 'synchronous_relatable_scenes',
    error,
  };
  if (ffmpegAvailable) {
    cachedToolchainSuccess = { status: result, expiresAt: Date.now() + TOOLCHAIN_SUCCESS_CACHE_MS };
  }
  return result;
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

export function getOwnerNarrationPath(ownerUid: string, channelId: number, contentId: number): string {
  const exportPath = getOwnerExportPath(ownerUid, channelId, contentId);
  return exportPath.replace(/\.mp4$/, '.narration.wav');
}

export type BuildPartStatus = 'pending' | 'running' | 'ready' | 'failed' | 'skipped' | 'offline_fallback';

export interface BuildPartState {
  status: BuildPartStatus;
  error?: string | null;
  provider?: string;
  updated_at: string;
}

export interface BuildPartsMap {
  script?: BuildPartState;
  voiceover?: BuildPartState;
  visuals?: BuildPartState;
  subtitles?: BuildPartState;
  thumbnail?: BuildPartState;
  video?: BuildPartState;
  publish?: BuildPartState;
}

export function parseBuildPartsJson(raw: unknown): BuildPartsMap {
  if (!raw || typeof raw !== 'string') return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as BuildPartsMap) : {};
  } catch {
    return {};
  }
}

export function mergeBuildParts(
  existingRaw: unknown,
  patch: Partial<BuildPartsMap>,
): BuildPartsMap {
  const base = parseBuildPartsJson(existingRaw);
  return { ...base, ...patch };
}

let cachedLocalTtsInfo: { available: boolean; engine: 'windows_sapi' | 'espeak_ng' | 'espeak' | 'macos_say' | 'none'; checkedAt: number } | null = null;

export async function detectLocalOfflineTts(): Promise<{
  available: boolean;
  engine: 'windows_sapi' | 'espeak_ng' | 'espeak' | 'macos_say' | 'none';
}> {
  if (cachedLocalTtsInfo && Date.now() - cachedLocalTtsInfo.checkedAt < 60_000) {
    return { available: cachedLocalTtsInfo.available, engine: cachedLocalTtsInfo.engine };
  }
  const probe = async (bin: string, args: string[]) => {
    try {
      await execFileAsync(bin, args, { timeout: 4000 });
      return true;
    } catch {
      return false;
    }
  };
  let engine: 'windows_sapi' | 'espeak_ng' | 'espeak' | 'macos_say' | 'none' = 'none';
  if (process.platform === 'win32') {
    const ok = await probe('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      'Add-Type -AssemblyName System.Speech; [void](New-Object System.Speech.Synthesis.SpeechSynthesizer)',
    ]);
    if (ok) engine = 'windows_sapi';
  } else if (process.platform === 'darwin') {
    if (await probe('which', ['say'])) engine = 'macos_say';
  } else {
    if (await probe('espeak-ng', ['--version'])) engine = 'espeak_ng';
    else if (await probe('espeak', ['--version'])) engine = 'espeak';
  }
  cachedLocalTtsInfo = { available: engine !== 'none', engine, checkedAt: Date.now() };
  return { available: engine !== 'none', engine };
}

/**
 * Generates free offline narration audio using OS-native speech synthesis (Windows SAPI, espeak-ng/espeak, macOS say).
 * Zero API key and zero internet required.
 */
export async function generateLocalOfflineNarration(
  text: string,
  outWavPath: string,
): Promise<{ engine: 'windows_sapi' | 'espeak_ng' | 'espeak' | 'macos_say' }> {
  const cleanText = String(text || '')
    .replace(/\r?\n+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 12000);
  if (!cleanText) {
    throw new Error('Cannot synthesize offline narration from empty script text.');
  }
  const local = await detectLocalOfflineTts();
  if (!local.available || local.engine === 'none') {
    throw new Error('No free offline TTS engine detected (install espeak-ng on Linux or run on Windows with System.Speech).');
  }

  fs.mkdirSync(path.dirname(outWavPath), { recursive: true });
  const tmpTxtPath = `${outWavPath}.tts-input.txt`;
  fs.writeFileSync(tmpTxtPath, cleanText, 'utf8');

  try {
    if (local.engine === 'windows_sapi') {
      const escapedTxt = tmpTxtPath.replace(/'/g, "''");
      const escapedWav = outWavPath.replace(/'/g, "''");
      const psScript = [
        'Add-Type -AssemblyName System.Speech;',
        '$s = New-Object System.Speech.Synthesis.SpeechSynthesizer;',
        '$s.Rate = 0;',
        `$text = [System.IO.File]::ReadAllText('${escapedTxt}', [System.Text.Encoding]::UTF8);`,
        `$s.SetOutputToWaveFile('${escapedWav}');`,
        '$s.Speak($text);',
        '$s.Dispose();',
      ].join(' ');
      await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', psScript],
        { timeout: 120_000 },
      );
    } else if (local.engine === 'macos_say') {
      const tmpAiff = `${outWavPath}.aiff`;
      try {
        await execFileAsync('say', ['-f', tmpTxtPath, '-o', tmpAiff], { timeout: 120_000 });
        const { bin: ffmpegBin } = resolveFfmpegBinary();
        await execFileAsync(ffmpegBin, ['-y', '-hide_banner', '-loglevel', 'error', '-i', tmpAiff, '-ar', '24000', '-ac', '1', outWavPath], { timeout: 30_000 });
      } finally {
        fs.rmSync(tmpAiff, { force: true });
      }
    } else {
      const bin = local.engine === 'espeak_ng' ? 'espeak-ng' : 'espeak';
      await execFileAsync(bin, ['-f', tmpTxtPath, '-w', outWavPath, '-s', '165'], { timeout: 120_000 });
    }

    if (!fs.existsSync(outWavPath) || fs.statSync(outWavPath).size < 200) {
      throw new Error(`Offline TTS engine (${local.engine}) did not produce a valid audio file.`);
    }
    return { engine: local.engine };
  } finally {
    fs.rmSync(tmpTxtPath, { force: true });
  }
}

/**
 * Losslessly replaces/attaches the audio track on an existing rendered MP4 without re-rendering video frames.
 * Used for fast "Retry Voiceover" when video visuals already succeeded.
 */
export async function remuxNarrationIntoVideo(params: {
  videoPath: string;
  narrationPath: string;
  ttsEffect?: string;
}): Promise<{ outputPath: string; durationSeconds: number | null }> {
  if (!fs.existsSync(params.videoPath)) {
    throw new Error('Existing rendered MP4 file not found on disk.');
  }
  if (!fs.existsSync(params.narrationPath)) {
    throw new Error('Voiceover audio file not found on disk.');
  }
  const { bin: ffmpegBin } = resolveFfmpegBinary();
  const tmpOut = `${params.videoPath}.remux.tmp.mp4`;
  const audioDur = await probeMediaDuration(params.narrationPath);
  const videoDur = await probeMediaDuration(params.videoPath);
  const targetDur = videoDur && audioDur ? Math.max(videoDur, Math.min(videoDur + 0.25, audioDur + 0.25)) : videoDur || audioDur;

  const args = [
    '-y',
    '-hide_banner',
    '-loglevel',
    'error',
    '-i',
    params.videoPath,
    '-i',
    params.narrationPath,
    '-map',
    '0:v:0',
    '-map',
    '1:a:0',
    '-c:v',
    'copy',
    '-af',
    `${buildVoiceoverAudioFilter(params.ttsEffect)},apad`,
    '-c:a',
    'aac',
    '-ar',
    '48000',
    '-b:a',
    '128k',
    ...(targetDur ? ['-t', String(Math.round(targetDur * 100) / 100)] : ['-shortest']),
    '-movflags',
    '+faststart',
    tmpOut,
  ];
  try {
    await execFileAsync(ffmpegBin, args, { timeout: 120_000 });
    if (!fs.existsSync(tmpOut) || fs.statSync(tmpOut).size < 1000) {
      throw new Error('FFmpeg audio remux produced an empty MP4 file.');
    }
    fs.renameSync(tmpOut, params.videoPath);
    return { outputPath: params.videoPath, durationSeconds: targetDur ?? null };
  } catch (err) {
    fs.rmSync(tmpOut, { force: true });
    throw err;
  }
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

/**
 * Ensures raw PCM audio bytes (e.g. 24kHz 16-bit mono from Gemini TTS) have a valid RIFF WAVE header
 * so FFmpeg always decodes narration reliably.
 */
export function ensureValidWavBuffer(rawBuf: Buffer, sampleRate = 24000, channels = 1, bitsPerSample = 16): Buffer {
  if (
    rawBuf.length >= 44 &&
    rawBuf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    rawBuf.subarray(8, 12).toString('ascii') === 'WAVE'
  ) {
    return rawBuf;
  }
  const byteRate = (sampleRate * channels * bitsPerSample) / 8;
  const blockAlign = (channels * bitsPerSample) / 8;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + rawBuf.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16); // PCM fmt chunk size
  header.writeUInt16LE(1, 20); // PCM format
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(rawBuf.length, 40);
  return Buffer.concat([header, rawBuf]);
}

export function buildSpokenNarrationScript(params: {
  title?: string;
  hook?: string;
  scriptText?: string;
  suggestedScenes?: SuggestedRenderScene[];
}): string {
  const sceneNarration = (params.suggestedScenes || [])
    .map((s) => String(s.narration_line || '').trim())
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  const hookClean = String(params.hook || '').trim();
  const scriptClean = String(params.scriptText || '').trim();
  const combinedScript =
    hookClean && scriptClean && !scriptClean.toLowerCase().includes(hookClean.toLowerCase().slice(0, 20))
      ? `${hookClean} ${scriptClean}`
      : scriptClean || hookClean;

  const sceneWords = sceneNarration ? sceneNarration.split(/\s+/).filter(Boolean).length : 0;
  const scriptWords = combinedScript ? combinedScript.split(/\s+/).filter(Boolean).length : 0;
  // Prefer scene narration ONLY when it genuinely covers the full spoken script (not short 2-word headings)
  const useSceneLines =
    sceneNarration.length >= 40 &&
    (scriptWords === 0 || (sceneNarration.length >= Math.round(combinedScript.length * 0.6) && sceneWords >= Math.round(scriptWords * 0.6)));

  const raw = useSceneLines ? sceneNarration : combinedScript || sceneNarration;
  return raw
    .replace(/\[[^\]]{1,80}\]/g, ' ')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 36000);
}

function createV1BetaGeminiClient(): GoogleGenAI | null {
  if (!config.geminiApiKey) return null;
  return getGeminiAudioClient();
}

function createTtsClient(): GoogleGenAI | null {
  return createV1BetaGeminiClient();
}

export function buildGeminiTtsModelChain(): string[] {
  const preferred = getDefaultGeminiTtsModel();
  const candidates = [
    preferred,
    'gemini-3.8-flash-lite-tts',
    'gemini-3.8-flash-tts',
    'gemini-3.1-flash-tts-preview',
    'gemini-2.5-flash-preview-tts',
  ];
  return Array.from(new Set(candidates.filter(Boolean)));
}

export function buildGeminiTranscribeModelChain(): string[] {
  const safePreferred = getDefaultGeminiTranscribeModel();
  const candidates = [
    safePreferred,
    'gemini-3.5-transcribe',
    'gemini-3.5-flash-lite',
    'gemini-3.5-flash',
  ];
  return Array.from(
    new Set(
      candidates.filter((m) => {
        if (!m || isDeprecatedGeminiModel(m)) return false;
        if (isServerFreeTierEnforced() && isPaidOnlyGeminiModel(m)) return false;
        return true;
      }),
    ),
  );
}

export function resolveTtsStyleTone(
  emotion?: SceneEmotion,
  voiceStyle?: string,
  baseTone?: string,
): string {
  const explicit = String(voiceStyle || '').trim();
  if (explicit) return explicit.slice(0, 80);
  const emotionMap: Record<SceneEmotion, string> = {
    confident: 'Clear, authoritative, engaging creator delivery',
    excited: 'Upbeat, energetic, enthusiastic delivery',
    curious: 'Inquisitive, conversational, thought-provoking delivery',
    serious: 'Calm, analytical, measured documentary delivery',
    surprised: 'Expressive, dramatic reveal emphasis',
    warm: 'Warm, friendly, encouraging storyteller delivery',
    urgent: 'Crisp, fast-paced, high-urgency headline delivery',
  };
  if (emotion && emotionMap[emotion]) {
    return emotionMap[emotion];
  }
  return String(baseTone || 'Clear, engaging, well-paced narration').trim().slice(0, 80);
}

function splitNarrationTextIntoChunks(text: string, maxChunkChars = 1900): string[] {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  if (clean.length <= maxChunkChars) return [clean];
  const sentences = clean.split(/(?<=[.!?।])\s+/).filter(Boolean);
  const chunks: string[] = [];
  let current = '';
  for (const s of sentences) {
    if (s.length > maxChunkChars) {
      if (current) {
        chunks.push(current);
        current = '';
      }
      const words = s.split(/\s+/).filter(Boolean);
      for (const w of words) {
        if (!current) current = w;
        else if (current.length + 1 + w.length <= maxChunkChars) current += ` ${w}`;
        else {
          chunks.push(current);
          current = w;
        }
      }
      continue;
    }
    if (!current) current = s;
    else if (current.length + 1 + s.length <= maxChunkChars) current += ` ${s}`;
    else {
      chunks.push(current);
      current = s;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

function stripWavHeaderToPcm(rawBuf: Buffer): Buffer {
  if (
    rawBuf.length >= 44 &&
    rawBuf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    rawBuf.subarray(8, 12).toString('ascii') === 'WAVE'
  ) {
    const dataIdx = rawBuf.indexOf(Buffer.from('data', 'ascii'), 12);
    if (dataIdx >= 12 && dataIdx + 8 <= rawBuf.length) {
      return rawBuf.subarray(dataIdx + 8);
    }
    return rawBuf.subarray(44);
  }
  return rawBuf;
}

export async function generateOptionalNarration(
  text: string,
  outAudioPath: string,
  providerOverride?: string,
  options?: {
    voiceName?: string;
    styleTone?: string;
    allowOfflineFallback?: boolean;
    maxRetries?: number;
  },
): Promise<{ providerUsed: string; offlineFallback: boolean }> {
  const provider = (providerOverride || config.ttsProvider || 'none').toLowerCase();
  if (provider === 'none') {
    throw new Error('Narration provider is disabled (TTS_PROVIDER=none).');
  }
  const cleanText = String(text || '').trim().slice(0, 36000);
  if (!cleanText) {
    throw new Error('Cannot synthesize narration from empty script text.');
  }

  if (provider === 'local') {
    const res = await generateLocalOfflineNarration(cleanText, outAudioPath);
    return { providerUsed: res.engine, offlineFallback: false };
  }

  const tryOfflineFallback = async (cloudErr: unknown): Promise<{ providerUsed: string; offlineFallback: boolean }> => {
    if (options?.allowOfflineFallback === false) {
      throw cloudErr;
    }
    const local = await detectLocalOfflineTts();
    if (!local.available) {
      throw cloudErr;
    }
    const res = await generateLocalOfflineNarration(cleanText, outAudioPath);
    return { providerUsed: res.engine, offlineFallback: true };
  };

  if (provider === 'gemini') {
    const ttsAi = createTtsClient();
    if (!ttsAi) {
      return tryOfflineFallback(
        new Error('Gemini TTS selected, but GEMINI_API_KEY is not configured in server Secrets.'),
      );
    }
    const ttsModels = buildGeminiTtsModelChain();
    const chosenVoice = VALID_GEMINI_TTS_VOICES.includes(
      String(options?.voiceName || '') as (typeof VALID_GEMINI_TTS_VOICES)[number],
    )
      ? String(options?.voiceName)
      : config.geminiTtsVoice || 'Kore';

    const chunks = splitNarrationTextIntoChunks(cleanText, 1900);
    const pcmParts: Buffer[] = [];
    const reqId = createGeminiRequestId('tts');

    try {
      for (const chunkText of chunks) {
        const modelErrors: string[] = [];
        let sawRateLimit = false;
        let sawInvalidKey = false;
        let sawNetworkError = false;
        let chunkRaw: Buffer | null = null;
        for (const ttsModel of ttsModels) {
          const supportsSpeechMetadata = ttsModel.includes('gemini-3.8');
          const invokeGeminiTts = (withStyleMetadata: boolean) => {
            const textPart: Record<string, unknown> = { text: chunkText };
            if (withStyleMetadata && options?.styleTone && options.styleTone.trim()) {
              textPart.speechMetadata = { style: options.styleTone.trim().slice(0, 80) };
            }
            return ttsAi.models.generateContent({
              model: ttsModel,
              contents: [
                {
                  role: 'user',
                  parts: [textPart],
                },
              ],
              config: {
                responseModalities: ['AUDIO'],
                speechConfig: {
                  voiceConfig: {
                    prebuiltVoiceConfig: { voiceName: chosenVoice },
                  },
                },
              },
            });
          };

          const hasStyle = supportsSpeechMetadata && Boolean(options?.styleTone && options.styleTone.trim());
          try {
            const { result: response, latencyMs } = await withGeminiRetry(
              'tts_generate',
              async () => {
                try {
                  return await invokeGeminiTts(hasStyle);
                } catch (firstErr) {
                  if (hasStyle && !/401|403|429|RESOURCE_EXHAUSTED|ENOTFOUND|ECONNREFUSED/i.test(String(firstErr))) {
                    return await invokeGeminiTts(false);
                  }
                  throw firstErr;
                }
              },
              {
                model: ttsModel,
                maxRetries: options?.maxRetries ?? 1,
                timeoutMs: Math.min(90_000, Math.max(25_000, config.geminiTimeoutMs)),
                baseDelayMs: 600,
              },
            );
            const audioPart = response.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data);
            const base64Audio = audioPart?.inlineData?.data;
            if (!base64Audio) {
              throw new Error(`Gemini TTS model "${ttsModel}" did not return audio data.`);
            }
            const rawBuf = Buffer.from(base64Audio, 'base64');
            if (rawBuf.length < 100) {
              throw new Error(`Gemini TTS model "${ttsModel}" returned truncated audio.`);
            }
            recordGeminiUsage({
              model: ttsModel,
              operation: 'tts_generate',
              requestId: reqId,
              countedRequest: true,
              latencyMs,
              status: 'ok',
            });
            chunkRaw = rawBuf;
            break;
          } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err);
            if (/429|RESOURCE_EXHAUSTED|quota|rate limit/i.test(errMsg)) sawRateLimit = true;
            if (/401|403|API_KEY_INVALID|invalid api key/i.test(errMsg)) sawInvalidKey = true;
            if (/enotfound|econnrefused|econnreset|etimedout|fetch failed|network|offline|timeout/i.test(errMsg)) {
              sawNetworkError = true;
            }
            modelErrors.push(`${ttsModel}: ${errMsg.slice(0, 140)}`);
            if (sawInvalidKey) break;
          }
        }
        if (!chunkRaw) {
          if (sawInvalidKey) {
            throw Object.assign(
              new Error('Gemini API key was rejected for audio generation. Verify GEMINI_API_KEY in server Secrets.'),
              { status: 403 },
            );
          }
          if (sawNetworkError) {
            throw Object.assign(
              new Error('Network unavailable while reaching Gemini TTS. Retry voiceover when online or use free offline TTS.'),
              { status: 503 },
            );
          }
          if (sawRateLimit) {
            throw Object.assign(
              new Error('Gemini TTS daily quota or rate limit exceeded across available voice models (429). Wait a minute or switch to offline TTS in Settings.'),
              { status: 429 },
            );
          }
          throw Object.assign(
            new Error(
              modelErrors.length > 0
                ? `All Gemini TTS models failed (${modelErrors.join(' | ')})`
                : 'All Gemini TTS models failed.',
            ),
            { status: 503 },
          );
        }
        pcmParts.push(chunks.length === 1 ? chunkRaw : stripWavHeaderToPcm(chunkRaw));
      }

      const wavBuf =
        chunks.length === 1
          ? ensureValidWavBuffer(pcmParts[0], 24000, 1, 16)
          : ensureValidWavBuffer(Buffer.concat(pcmParts), 24000, 1, 16);
      fs.writeFileSync(outAudioPath, wavBuf);
      return { providerUsed: 'gemini', offlineFallback: false };
    } catch (cloudErr) {
      return tryOfflineFallback(cloudErr);
    }
  }
  if (provider === 'elevenlabs') {
    if (!config.elevenLabsApiKey || !config.elevenLabsVoiceId) {
      return tryOfflineFallback(
        new Error('ElevenLabs TTS selected, but ELEVENLABS_API_KEY or ELEVENLABS_VOICE_ID is missing.'),
      );
    }
    try {
      const res = await fetch(
        `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(config.elevenLabsVoiceId)}`,
        {
          method: 'POST',
          headers: {
            'xi-api-key': config.elevenLabsApiKey,
            'Content-Type': 'application/json',
            Accept: 'audio/mpeg',
          },
          body: JSON.stringify({ text: cleanText.slice(0, 4800) }),
        },
      );
      if (!res.ok) {
        throw new Error(`ElevenLabs TTS failed with HTTP ${res.status}`);
      }
      const buf = Buffer.from(await res.arrayBuffer());
      fs.writeFileSync(outAudioPath, buf);
      return { providerUsed: 'elevenlabs', offlineFallback: false };
    } catch (cloudErr) {
      return tryOfflineFallback(cloudErr);
    }
  }
  throw new Error(`Narration provider "${provider}" is not configured with a valid voice model.`);
}

export async function synthesizeVoiceoverPreview(params: {
  text: string;
  voiceName?: string;
  ttsEffect?: string;
  styleTone?: string;
  providerOverride?: string;
}): Promise<{ base64Audio: string; mimeType: 'audio/wav' | 'audio/mpeg'; effect: TtsEffectPreset; durationSeconds: number | null }> {
  const cleanEffect = VALID_TTS_EFFECTS.includes(String(params.ttsEffect || 'studio') as TtsEffectPreset)
    ? (String(params.ttsEffect) as TtsEffectPreset)
    : 'studio';
  const tmpId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const tmpDir = path.join(EXPORTS_DIR, 'tts-previews');
  fs.mkdirSync(tmpDir, { recursive: true });
  const provider = (params.providerOverride || (config.geminiApiKey ? 'gemini' : config.ttsProvider) || 'gemini').toLowerCase();
  const rawPath = path.join(tmpDir, `raw-${tmpId}.${provider === 'elevenlabs' ? 'mp3' : 'wav'}`);
  const masteredPath = path.join(tmpDir, `master-${tmpId}.wav`);

  try {
    await generateOptionalNarration(params.text, rawPath, provider, {
      voiceName: params.voiceName,
      styleTone: params.styleTone,
    });
    try {
      await masterAudioFileWithEffect(rawPath, masteredPath, cleanEffect);
      const outBuf = fs.readFileSync(masteredPath);
      const dur = await probeMediaDuration(masteredPath);
      return {
        base64Audio: outBuf.toString('base64'),
        mimeType: 'audio/wav',
        effect: cleanEffect,
        durationSeconds: dur,
      };
    } catch {
      // If FFmpeg unavailable in constrained preview environment, return raw valid WAV
      const rawBuf = fs.readFileSync(rawPath);
      const dur = await probeMediaDuration(rawPath).catch(() => null);
      return {
        base64Audio: rawBuf.toString('base64'),
        mimeType: provider === 'elevenlabs' ? 'audio/mpeg' : 'audio/wav',
        effect: cleanEffect,
        durationSeconds: dur,
      };
    }
  } finally {
    fs.rmSync(rawPath, { force: true });
    fs.rmSync(masteredPath, { force: true });
  }
}

export async function synthesizeShortVoiceReply(
  text: string,
  voiceName?: string,
  ttsEffect?: string,
): Promise<{ base64Audio: string; mimeType: 'audio/wav' } | null> {
  const cleanText = String(text || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[*_`#]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 750);
  if (!cleanText) return null;
  const ttsAi = createTtsClient();
  if (!ttsAi) return null;
  try {
    const res = await synthesizeVoiceoverPreview({
      text: cleanText,
      voiceName,
      ttsEffect: ttsEffect || 'studio',
      styleTone: 'Warm, conversational, clear',
      providerOverride: 'gemini',
    });
    return {
      base64Audio: res.base64Audio,
      mimeType: 'audio/wav',
    };
  } catch {
    return null;
  }
}

export async function transcribeAudioBuffer(
  audioBuffer: Buffer,
  mimeType = 'audio/webm',
  options?: { clientOverride?: Pick<GoogleGenAI, 'interactions'> | null; requestId?: string },
): Promise<{ text: string; model: string }> {
  if (!audioBuffer || audioBuffer.length === 0) {
    throw Object.assign(new Error('Audio payload is empty.'), { status: 400 });
  }
  if (audioBuffer.length > 15 * 1024 * 1024) {
    throw Object.assign(new Error('Audio clip must be under 15 MB.'), { status: 413 });
  }
  const cleanMime = String(mimeType || 'audio/webm').split(';')[0].trim().toLowerCase();
  const allowedMimes = new Set([
    'audio/webm',
    'audio/ogg',
    'audio/wav',
    'audio/wave',
    'audio/x-wav',
    'audio/mp4',
    'audio/m4a',
    'audio/aac',
    'audio/mpeg',
    'audio/mp3',
    'audio/flac',
    'video/webm',
  ]);
  if (!allowedMimes.has(cleanMime)) {
    throw Object.assign(new Error(`Unsupported audio mime type: ${cleanMime}`), { status: 415 });
  }

  const ai = options?.clientOverride !== undefined ? options.clientOverride : createV1BetaGeminiClient();
  if (!ai) {
    throw Object.assign(
      new Error('Voice transcription requires GEMINI_API_KEY in server Secrets (or use browser voice / typing).'),
      { status: 422 },
    );
  }
  assertGeminiQuotaAvailable();
  const normalizedMime = cleanMime === 'video/webm' ? 'audio/webm' : cleanMime;
  const models = buildGeminiTranscribeModelChain();
  const base64Audio = audioBuffer.toString('base64');
  const reqId = options?.requestId || createGeminiRequestId('transcribe');
  let lastErrMsg = '';
  let sawRateLimit = false;
  let sawInvalidKey = false;
  let sawEmptyTranscript = false;

  for (const model of models) {
    try {
      const { result: interaction, latencyMs } = await withGeminiRetry(
        'transcribe_audio',
        () =>
          ai.interactions.create({
            model,
            input: [
              {
                type: 'audio',
                data: base64Audio,
                mime_type: normalizedMime,
              },
              {
                type: 'text',
                text: 'Transcribe the creator voice command verbatim in plain text. Return only the spoken words without extra commentary.',
              },
            ],
            store: false,
          }),
        { model, timeoutMs: Math.min(60000, config.geminiTimeoutMs) },
      );
      const transcript = String((interaction as { output_text?: string })?.output_text || '').trim();
      if (transcript) {
        recordGeminiUsage({
          model,
          operation: 'transcribe_audio',
          requestId: reqId,
          countedRequest: true,
          latencyMs,
          status: 'ok',
          metadata: { mime_type: normalizedMime, bytes: audioBuffer.length },
        });
        return { text: transcript, model };
      }
      sawEmptyTranscript = true;
    } catch (err) {
      if (err instanceof GeminiGatewayError && err.code === 'DAILY_QUOTA_EXCEEDED') {
        throw Object.assign(new Error(err.message), { status: 429, code: err.code });
      }
      const classified = classifyGeminiApiError(err, model);
      lastErrMsg = classified.message;
      if (classified.code === 'INVALID_API_KEY') {
        sawInvalidKey = true;
        break;
      }
      if (classified.code === 'RATE_LIMITED') {
        sawRateLimit = true;
      }
    }
  }

  if (sawInvalidKey) {
    throw Object.assign(
      new Error('Gemini API key was rejected for audio transcription. Verify GEMINI_API_KEY in server Secrets.'),
      { status: 403 },
    );
  }
  if (sawEmptyTranscript && !lastErrMsg) {
    throw Object.assign(new Error('Could not detect speech in audio clip. Try speaking closer to your mic.'), { status: 422 });
  }
  if (sawRateLimit) {
    throw Object.assign(
      new Error('Voice transcription quota or rate limit exceeded (429). Please retry in a moment or type your message.'),
      { status: 429 },
    );
  }
  throw Object.assign(
    new Error(
      sawEmptyTranscript
        ? 'Could not detect speech in audio clip. Try speaking closer to your mic.'
        : `Audio transcription failed: ${lastErrMsg.slice(0, 220) || 'service unavailable'}`,
    ),
    { status: sawEmptyTranscript ? 422 : 503 },
  );
}

export async function transcribeAudioToSrt(params: {
  audioPath: string;
  language?: string;
  durationSeconds?: number;
  fallbackScript?: string;
  clientOverride?: Pick<GoogleGenAI, 'interactions'> | null;
}): Promise<{
  srt: string;
  engine: 'whisper_cli' | 'gemini_transcribe' | 'aligned_script';
  warning?: string;
}> {
  const srtOutPath = `${params.audioPath}.whisper.srt`;
  if (fs.existsSync(params.audioPath) && config.whisperCmd) {
    try {
      await execFileAsync(
        config.whisperCmd,
        [
          params.audioPath,
          '--model',
          config.whisperModel || 'base',
          '--output_format',
          'srt',
          '--output_dir',
          path.dirname(params.audioPath),
        ],
        { timeout: 120000 },
      );
      const produced = path.join(
        path.dirname(params.audioPath),
        `${path.basename(params.audioPath, path.extname(params.audioPath))}.srt`,
      );
      if (fs.existsSync(produced)) {
        const content = fs.readFileSync(produced, 'utf8');
        fs.rmSync(produced, { force: true });
        if (content.trim()) return { srt: content, engine: 'whisper_cli' };
      }
    } catch {
      // Fall through cleanly to Gemini transcription or timed script alignment
    }
  }
  if (fs.existsSync(srtOutPath)) {
    fs.rmSync(srtOutPath, { force: true });
  }

  let transcriptionWarning = '';
  const ai = params.clientOverride !== undefined ? params.clientOverride : createV1BetaGeminiClient();
  if (fs.existsSync(params.audioPath) && ai) {
    try {
      const stats = fs.statSync(params.audioPath);
      if (stats.size > 15_000_000) {
        transcriptionWarning = `Audio file (${Math.round(stats.size / 1_048_576)} MB) exceeded 15 MB inline transcription limit; used aligned script fallback.`;
      } else if (stats.size > 0) {
        assertGeminiQuotaAvailable();
        const audioBuf = fs.readFileSync(params.audioPath);
        const ext = path.extname(params.audioPath).toLowerCase();
        const mimeType =
          ext === '.mp3' ? 'audio/mpeg' : ext === '.ogg' ? 'audio/ogg' : ext === '.webm' ? 'audio/webm' : 'audio/wav';
        const base64Data = audioBuf.toString('base64');
        const reqId = createGeminiRequestId('transcribe_srt');
        for (const model of buildGeminiTranscribeModelChain()) {
          try {
            const { result: interaction, latencyMs } = await withGeminiRetry(
              'transcribe_srt',
              () =>
                ai.interactions.create({
                  model,
                  input: [
                    {
                      type: 'audio',
                      data: base64Data,
                      mime_type: mimeType,
                    },
                    {
                      type: 'text',
                      text: `Transcribe the spoken narration cleanly in ${params.language || 'English'} as standard SRT subtitles with accurate timestamps.`,
                    },
                  ],
                  store: false,
                }),
              { model, timeoutMs: Math.min(90000, Math.max(30000, config.geminiTimeoutMs)) },
            );
            const txt = String((interaction as { output_text?: string })?.output_text || '').trim();
            if (txt.includes('-->')) {
              recordGeminiUsage({
                model,
                operation: 'transcribe_srt',
                requestId: reqId,
                countedRequest: true,
                audioSeconds: params.durationSeconds || 0,
                latencyMs,
                status: 'ok',
                metadata: { language: params.language || 'English', bytes: stats.size },
              });
              return { srt: txt.endsWith('\n') ? txt : `${txt}\n`, engine: 'gemini_transcribe' };
            }
          } catch (err) {
            const classified = classifyGeminiApiError(err, model);
            transcriptionWarning = classified.message;
            if (classified.code === 'INVALID_API_KEY' || classified.code === 'DAILY_QUOTA_EXCEEDED') {
              break;
            }
          }
        }
      }
    } catch (err) {
      transcriptionWarning = redactSecrets(err);
    }
  }

  const srt = buildSrtSubtitles({
    duration: Math.max(5, params.durationSeconds || 35),
    scriptText: params.fallbackScript || 'Video breakdown.',
  });
  return transcriptionWarning
    ? { srt, engine: 'aligned_script', warning: transcriptionWarning }
    : { srt, engine: 'aligned_script' };
}

function formatAssTime(totalSeconds: number): string {
  const s = Math.max(0, totalSeconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = Math.floor(s % 60);
  const cs = Math.floor((s - Math.floor(s)) * 100);
  return `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

export function cleanCaptionText(raw: string, maxChars = 360): string {
  return String(raw || '')
    .replace(/\[[^\]]{1,80}\]/g, ' ')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/(^|\s)[*_]([^*_]+)[*_](?=\s|[.,!?;:]|$)/g, '$1$2')
    .replace(/^\s*(?:narrator|host|speaker|voiceover)\s*:\s*/i, '')
    .replace(/(?:^|\s)[-*•]+\s+/g, ' ')
    .replace(/(?:^|\s)#{1,6}\s*/g, ' ')
    .replace(/\r?\n+/g, ' ')
    .replace(/[{}]/g, '')
    .replace(/\\/g, '/')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxChars);
}

function escapeAssText(raw: string, maxChars = 360): string {
  return cleanCaptionText(raw, maxChars);
}

function wrapAssLines(text: string, maxLineLen = 32, maxLines = 2): string {
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length === 0) return '';
  const lines: string[] = [];
  let current = '';
  for (const w of words) {
    if (!current) {
      current = w;
    } else if (current.length + 1 + w.length <= maxLineLen) {
      current += ` ${w}`;
    } else {
      lines.push(current);
      current = w;
      if (lines.length >= maxLines) break;
    }
  }
  if (current && lines.length < maxLines) lines.push(current);
  return lines.slice(0, maxLines).join('\\N');
}

function formatKaraokeCueLines(wrappedText: string, start: number, end: number): string {
  const totalCs = Math.max(12, Math.round(Math.max(0.15, end - start) * 100));
  const lines = wrappedText.split('\\N');
  const lineWords = lines.map((line) => line.split(/\s+/).filter(Boolean));
  const flatWords = lineWords.flat();
  if (flatWords.length === 0) return '';
  const weights = flatWords.map((w) => Math.max(2, w.length));
  const totalWeight = weights.reduce((a, b) => a + b, 0) || flatWords.length;

  let allocated = 0;
  const wordDurations = flatWords.map((_, idx) => {
    if (idx === flatWords.length - 1) {
      return Math.max(4, totalCs - allocated);
    }
    const d = Math.max(4, Math.round((weights[idx] / totalWeight) * totalCs));
    allocated += d;
    return d;
  });

  let wordCursor = 0;
  return lineWords
    .map((words) =>
      words
        .map((w) => {
          const cs = wordDurations[wordCursor++] ?? 10;
          return `{\\kf${cs}}${w}`;
        })
        .join(' '),
    )
    .join('\\N');
}

function splitSegmentIntoSubtitleCues(
  text: string,
  start: number,
  end: number,
  maxCueChars = 62,
  maxLineLen = 32,
): Array<{ start: number; end: number; wrapped: string; karaoke: string }> {
  const clean = cleanCaptionText(text, 600);
  if (!clean) return [];
  const rawClauses = clean
    .split(/(?<=[.!?,;:])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const chunks: string[] = [];
  for (const clause of rawClauses.length > 0 ? rawClauses : [clean]) {
    if (clause.length <= maxCueChars) {
      const last = chunks[chunks.length - 1];
      if (last && last.length + 1 + clause.length <= maxCueChars) {
        chunks[chunks.length - 1] = `${last} ${clause}`;
      } else {
        chunks.push(clause);
      }
      continue;
    }
    const words = clause.split(/\s+/).filter(Boolean);
    let cur = '';
    for (const w of words) {
      if (!cur) {
        cur = w;
      } else if (cur.length + 1 + w.length <= maxCueChars) {
        cur += ` ${w}`;
      } else {
        chunks.push(cur);
        cur = w;
      }
    }
    if (cur) chunks.push(cur);
  }

  const safeChunks = chunks.length > 0 ? chunks : [clean];
  const span = Math.max(0.4, end - start);
  const weights = safeChunks.map((c) => Math.max(6, c.length));
  const totalWeight = weights.reduce((a, b) => a + b, 0) || safeChunks.length;

  let cursor = start;
  return safeChunks.map((chunk, idx) => {
    const cStart = cursor;
    const cSpan = idx === safeChunks.length - 1 ? Math.max(0.25, end - cursor) : (weights[idx] / totalWeight) * span;
    const cEnd = idx === safeChunks.length - 1 ? end : Math.min(end, cStart + cSpan);
    cursor = cEnd;
    const wrapped = wrapAssLines(chunk, maxLineLen, 2);
    return {
      start: cStart,
      end: cEnd,
      wrapped,
      karaoke: formatKaraokeCueLines(wrapped, cStart, cEnd),
    };
  });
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

export interface SuggestedRenderScene {
  timestamp_range?: string;
  visual_cue?: string;
  narration_line?: string;
  image_search_query?: string;
  visual_motif?: string;
  visual_mode?: 'photo' | 'character';
  key_term?: string;
  term_explanation?: string;
  relevant_example?: string;
  emotion?: SceneEmotion;
  action?: CharacterAction;
  voice_style?: string;
}

/**
 * Distributes scene segments proportionally by spoken character/word weight across the active duration
 * so voice narration, captions, and scene visuals switch right on cue.
 */
export function extractCaptionSegments(params: {
  duration: number;
  title?: string;
  hook?: string;
  scriptText?: string;
  suggestedScenes?: SuggestedRenderScene[];
}): SceneTimingSegment[] {
  const scenes = (params.suggestedScenes || []).filter((s) => (s.narration_line || s.visual_cue || '').trim());
  const scriptLines = (params.scriptText || '')
    .split(/(?<=[.!?])\s+|\n+/)
    .map((x) => cleanCaptionText(x, 600))
    .filter(Boolean);
  const hookClean = cleanCaptionText(params.hook || '', 300);
  const combinedLines =
    hookClean && (!scriptLines.length || !scriptLines[0].toLowerCase().includes(hookClean.toLowerCase().slice(0, 20)))
      ? [hookClean, ...scriptLines]
      : scriptLines.length > 0
        ? scriptLines
        : [hookClean || cleanCaptionText(params.title || 'Automated video.', 200)];

  const totalSceneNarrationWords = scenes.reduce(
    (sum, s) => sum + String(s.narration_line || '').trim().split(/\s+/).filter(Boolean).length,
    0,
  );
  const combinedScriptWords = combinedLines.join(' ').trim().split(/\s+/).filter(Boolean).length;
  const scenesHaveFullNarration =
    scenes.length > 0 &&
    totalSceneNarrationWords >= Math.max(scenes.length * 4, Math.round(combinedScriptWords * 0.55));

  const maxFallbackLines = Math.min(24, Math.max(8, Math.ceil((Number(params.duration) || 35) / 25)));
  const chunks: Array<{
    main: string;
    cue: string;
    imageSearchQuery?: string;
    visualMotif?: string;
    visualMode?: 'photo' | 'character';
    keyTerm?: string;
    termExplanation?: string;
    relevantExample?: string;
    emotion?: SceneEmotion;
    action?: CharacterAction;
    voiceStyle?: string;
  }> =
    scenes.length > 0
      ? scenes.map((s, idx) => {
          let mainLine = s.narration_line || '';
          if (!scenesHaveFullNarration && combinedLines.length > 0) {
            const startIdx = Math.floor((idx * combinedLines.length) / scenes.length);
            const endIdx =
              idx === scenes.length - 1
                ? combinedLines.length
                : Math.floor(((idx + 1) * combinedLines.length) / scenes.length);
            const mapped = combinedLines.slice(startIdx, Math.max(startIdx + 1, endIdx)).join(' ');
            if (mapped.trim().length > mainLine.trim().length) {
              mainLine = mapped;
            }
          }
          return {
            main: escapeAssText(mainLine || s.visual_cue || '', 600),
            cue: escapeAssText(s.visual_cue || '', 160),
            imageSearchQuery: s.image_search_query,
            visualMotif: s.visual_motif,
            visualMode: s.visual_mode === 'character' ? 'character' : s.visual_mode === 'photo' ? 'photo' : undefined,
            keyTerm: s.key_term ? cleanCaptionText(s.key_term, 60) : undefined,
            termExplanation: s.term_explanation ? cleanCaptionText(s.term_explanation, 180) : undefined,
            relevantExample: s.relevant_example ? cleanCaptionText(s.relevant_example, 200) : undefined,
            emotion: s.emotion,
            action: s.action,
            voiceStyle: s.voice_style,
          };
        })
      : combinedLines.slice(0, maxFallbackLines).map((line) => ({
          main: escapeAssText(line, 600),
          cue: '',
        }));

  const safeChunks = chunks.length > 0
    ? chunks
    : [{ main: escapeAssText(params.title || 'Short-form draft'), cue: '' }];

  const weights = safeChunks.map((c) => Math.max(8, c.main.length));
  const totalWeight = weights.reduce((a, b) => a + b, 0) || safeChunks.length;

  let cursor = 0;
  return safeChunks.map((chunk, idx) => {
    const start = cursor;
    const span = idx === safeChunks.length - 1
      ? Math.max(0.8, params.duration - cursor)
      : (weights[idx] / totalWeight) * params.duration;
    const end = idx === safeChunks.length - 1 ? params.duration : Math.min(params.duration, start + span);
    cursor = end;
    return {
      index: idx,
      start: Math.round(start * 100) / 100,
      end: Math.round(end * 100) / 100,
      main: chunk.main,
      cue: chunk.cue,
      imageSearchQuery: chunk.imageSearchQuery,
      visualMotif: chunk.visualMotif,
      visualMode: chunk.visualMode,
      keyTerm: chunk.keyTerm,
      termExplanation: chunk.termExplanation,
      relevantExample: chunk.relevantExample,
      emotion: chunk.emotion,
      action: chunk.action,
      voiceStyle: chunk.voiceStyle,
    };
  });
}

export function buildSrtSubtitles(params: {
  duration: number;
  title?: string;
  hook?: string;
  scriptText?: string;
  suggestedScenes?: SuggestedRenderScene[];
}): string {
  const duration = Math.min(2400, Math.max(5, Number(params.duration) || 35));
  const segments = extractCaptionSegments({ ...params, duration });
  return segments
    .map(
      (seg, idx) =>
        `${idx + 1}\n${formatSrtTime(seg.start)} --> ${formatSrtTime(seg.end)}\n${seg.main}`,
    )
    .join('\n\n')
    .concat('\n');
}

export function srtToWebVtt(srtContent: string): string {
  const normalized = String(srtContent || '')
    .replace(/\r\n/g, '\n')
    .trim();
  if (!normalized) return 'WEBVTT\n\n';
  const blocks = normalized
    .split(/\n{2,}/)
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block) => {
      const lines = block.split('\n');
      if (/^\d+$/.test(lines[0]?.trim() || '') && lines.length >= 2) {
        lines.shift();
      }
      if (lines[0] && lines[0].includes('-->')) {
        lines[0] = lines[0].replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2');
      }
      return lines.join('\n');
    });
  return `WEBVTT\n\n${blocks.join('\n\n')}\n`;
}

export function buildWebVttSubtitles(params: {
  duration: number;
  title?: string;
  hook?: string;
  scriptText?: string;
  suggestedScenes?: SuggestedRenderScene[];
}): string {
  return srtToWebVtt(buildSrtSubtitles(params));
}

export function buildStoryboardAss(params: {
  duration: number;
  title?: string;
  hook?: string;
  scriptText?: string;
  suggestedScenes?: SuggestedRenderScene[];
  subtitleStyle?: string;
  segments?: SceneTimingSegment[];
  playResX?: number;
  playResY?: number;
}): string {
  const playResX = params.playResX || 1080;
  const playResY = params.playResY || 1920;
  const isLandscape = playResX > playResY;
  const styleChoice = (params.subtitleStyle || 'Bold').toLowerCase();
  const marginV = isLandscape ? 88 : 220;
  const fontSize = isLandscape ? 42 : 46;
  const maxCueChars = isLandscape ? 88 : 62;
  const maxLineLen = isLandscape ? 44 : 32;
  // Clean progressive-fill typography: SecondaryColour (crisp white) fills to PrimaryColour (sky/gold) in word sync
  const sceneStyle =
    styleChoice === 'minimal'
      ? `Style: Scene,DejaVu Sans,${fontSize - 4},&H00F8BD38,&H00F8FAFC,&H000F172A,&H50000000,0,0,0,0,100,100,0,0,1,3,1,2,80,80,${marginV - 10},1`
      : styleChoice === 'high contrast'
        ? `Style: Scene,DejaVu Sans,${fontSize + 2},&H0047F5FB,&H00FFFFFF,&H00000000,&H90000000,-1,0,0,0,100,100,0,0,1,5,3,2,80,80,${marginV},1`
        : `Style: Scene,DejaVu Sans,${fontSize},&H0038BDF8,&H00FFFFFF,&H000F172A,&H64000000,-1,0,0,0,100,100,0,0,1,4,2,2,80,80,${marginV},1`;

  const header = `[Script Info]
ScriptType: v4.00+
PlayResX: ${playResX}
PlayResY: ${playResY}
WrapStyle: 0

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
${sceneStyle}

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;

  const lines: string[] = [];
  const segments = params.segments || extractCaptionSegments(params);
  segments.forEach((seg) => {
    const cues = splitSegmentIntoSubtitleCues(seg.main, seg.start, seg.end, maxCueChars, maxLineLen);
    cues.forEach((cue) => {
      if (cue.karaoke || cue.wrapped) {
        lines.push(`Dialogue: 0,${formatAssTime(cue.start)},${formatAssTime(cue.end)},Scene,,0,0,0,,${cue.karaoke || cue.wrapped}`);
      }
    });
  });

  return header + lines.join('\n') + '\n';
}

export interface CampaignMotionPreset {
  label: string;
  accentHex: string;
  transitions: string[];
  zoomStep: number;
}

export function resolveCampaignMotionPreset(campaignStyle?: string): CampaignMotionPreset {
  const s = String(campaignStyle || '').toLowerCase();
  if (/news|breaking|current|update/.test(s)) {
    return {
      label: 'News Breakdown',
      accentHex: '0x38bdf8',
      transitions: ['slideleft', 'slideright', 'wipedown'],
      zoomStep: 0.026,
    };
  }
  if (/listicle|tips|top\s?\d|ranking/.test(s)) {
    return {
      label: 'Top Tips / Listicle',
      accentHex: '0x34d399',
      transitions: ['slideup', 'slideleft', 'smoothleft'],
      zoomStep: 0.028,
    };
  }
  if (/myth|fact|debate|versus|vs/.test(s)) {
    return {
      label: 'Myth vs Fact',
      accentHex: '0xf59e0b',
      transitions: ['wipeleft', 'wiperight', 'slideup'],
      zoomStep: 0.028,
    };
  }
  if (/story|narrative|documentary|cinema/.test(s)) {
    return {
      label: 'Storytelling',
      accentHex: '0xf472b6',
      transitions: ['fade', 'dissolve', 'fadeblack'],
      zoomStep: 0.020,
    };
  }
  if (/tutorial|how-to|guide|workflow/.test(s)) {
    return {
      label: 'Tutorial / How-To',
      accentHex: '0x818cf8',
      transitions: ['smoothleft', 'wipeup', 'fade'],
      zoomStep: 0.024,
    };
  }
  if (/product|tool|review|spotlight/.test(s)) {
    return {
      label: 'Product & Tool Spotlight',
      accentHex: '0x60a5fa',
      transitions: ['circleopen', 'smoothleft', 'slideleft'],
      zoomStep: 0.026,
    };
  }
  return {
    label: 'Educational Explainer',
    accentHex: '0x22d3ee',
    transitions: ['smoothleft', 'fade', 'slideleft'],
    zoomStep: 0.024,
  };
}

function buildSceneZoompanFilter(sceneIndex: number, zoomStep: number, width = 1080, height = 1920): string {
  const rate = zoomStep.toFixed(4);
  const size = `${width}x${height}`;
  const mode = sceneIndex % 4;
  if (mode === 0) {
    // Smooth push-in toward center
    return `zoompan=z='min(1.14,1+${rate}*it)':d=1:x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':s=${size}:fps=24,fps=24,format=yuv420p,setsar=1,settb=1/24`;
  }
  if (mode === 1) {
    // Smooth pull-back + horizontal pan
    return `zoompan=z='max(1.01,1.14-${rate}*it)':d=1:x='(iw-iw/zoom)*min(1,max(0,0.2+0.12*it))':y='ih/2-(ih/zoom/2)':s=${size}:fps=24,fps=24,format=yuv420p,setsar=1,settb=1/24`;
  }
  if (mode === 2) {
    // Gentle vertical upward tilt at 1.09x
    return `zoompan=z='1.09':d=1:x='iw/2-(iw/zoom/2)':y='(ih-ih/zoom)*max(0.1,min(0.9,0.85-0.14*it))':s=${size}:fps=24,fps=24,format=yuv420p,setsar=1,settb=1/24`;
  }
  // Gentle horizontal sweep left -> right
  return `zoompan=z='min(1.12,1.04+0.015*it)':d=1:x='(iw-iw/zoom)*min(0.9,max(0.1,0.85-0.14*it))':y='(ih-ih/zoom)*0.42':s=${size}:fps=24,fps=24,format=yuv420p,setsar=1,settb=1/24`;
}

export interface RenderDbWriteFlushResult {
  totalEnqueued: number;
  criticalErrors: string[];
  nonCriticalErrors: string[];
}

export interface RenderDbWriteTracker {
  enqueue(promise: Promise<unknown>, label: string, critical?: boolean): void;
  recordSyncFailure(label: string, error: unknown): void;
  getSnapshot(): RenderDbWriteFlushResult & { inFlight: number };
  flushAndAssert(): Promise<RenderDbWriteFlushResult>;
}

/**
 * Tracks every asynchronous DB write during a render job without discarding
 * in-flight promises or swallowing rejections before completion checks run.
 */
export function createRenderDbWriteTracker(): RenderDbWriteTracker {
  const inFlight = new Set<Promise<void>>();
  const criticalErrors: string[] = [];
  const nonCriticalErrors: string[] = [];
  let totalEnqueued = 0;

  const formatErr = (error: unknown) => (error instanceof Error ? error.message : String(error));

  return {
    enqueue(promise: Promise<unknown>, label: string, critical = false) {
      totalEnqueued += 1;
      const tracked = promise.then(
        () => undefined,
        (err: unknown) => {
          const entry = `${label}: ${formatErr(err)}`;
          if (critical) {
            criticalErrors.push(entry);
          } else {
            nonCriticalErrors.push(entry);
          }
        },
      );
      inFlight.add(tracked);
      void tracked.finally(() => {
        inFlight.delete(tracked);
      });
    },
    recordSyncFailure(label: string, error: unknown) {
      totalEnqueued += 1;
      criticalErrors.push(`${label}: ${formatErr(error)}`);
    },
    getSnapshot() {
      return {
        totalEnqueued,
        inFlight: inFlight.size,
        criticalErrors: [...criticalErrors],
        nonCriticalErrors: [...nonCriticalErrors],
      };
    },
    async flushAndAssert(): Promise<RenderDbWriteFlushResult> {
      while (inFlight.size > 0) {
        await Promise.allSettled(Array.from(inFlight));
      }
      const result: RenderDbWriteFlushResult = {
        totalEnqueued,
        criticalErrors: [...criticalErrors],
        nonCriticalErrors: [...nonCriticalErrors],
      };
      if (criticalErrors.length > 0) {
        throw new Error(
          `Critical render database write failure(s) detected: ${criticalErrors.join(' | ')}`,
        );
      }
      return result;
    },
  };
}

export async function runPersistentRenderJob(
  db: Database.Database | DbClient,
  params: {
    jobId: number;
    ownerUid: string;
    channelId: number;
    contentId: number;
    assetPath?: string | null;
    durationSeconds: number;
    formatMode?: 'shorts' | 'long_form' | 'storyteller';
    aspectRatio?: '9:16' | '16:9';
    thumbnailTitle?: string;
    includeNarration?: boolean;
    pregeneratedNarrationPath?: string;
    ttsProvider?: string;
    ttsVoice?: string;
    ttsEffect?: string;
    presenterMode?: 'auto' | 'character_only' | 'photo_first';
    characterDesign?: CharacterDesignConfig;
    tone?: string;
    campaignStyle?: string;
    subtitleStyle?: string;
    title?: string;
    hook?: string;
    topic?: string;
    scriptText?: string;
    suggestedScenes?: SuggestedRenderScene[];
    fetchFn?: typeof fetch;
    enableExternalPhotoSearch?: boolean;
    reuseExistingNarration?: boolean;
    allowOfflineTtsFallback?: boolean;
    onPartUpdate?: (update: {
      narrationPath?: string | null;
      narrationStatus?: BuildPartStatus;
      narrationError?: string | null;
      narrationProvider?: string;
      subtitlePath?: string | null;
      thumbnailPath?: string | null;
      buildParts?: Partial<BuildPartsMap>;
    }) => void;
  },
): Promise<{
  outputPath: string;
  subtitlePath: string;
  thumbnailPath: string;
  narrationPath: string | null;
  narrationStatus: BuildPartStatus;
  narrationError: string | null;
  narrationProvider: string;
  subtitlesReady: boolean;
  thumbnailReady: boolean;
  buildParts: BuildPartsMap;
  aspectRatio: '9:16' | '16:9';
  encoder: string;
  mode: 'user_footage' | 'ai_synthesized';
  narrationIncluded: boolean;
  sceneCount: number;
  visualSources: string[];
}> {
  const toolchain = await detectMediaToolchain();
  if (!toolchain.ffmpegAvailable) {
    throw new Error(
      toolchain.error ||
        'FFmpeg is required for video rendering. Install FFmpeg and ensure it is on the system PATH.',
    );
  }

  let resolvedInput: string | null = null;
  if (params.assetPath) {
    let safe = '';
    try {
      safe = resolveConfinedStudioFile(ASSETS_DIR, params.assetPath, { expectedOwnerUid: params.ownerUid });
    } catch {
      throw new Error('Selected channel video asset path is invalid on this server. Re-upload the asset and try again.');
    }
    if (!fs.existsSync(safe)) {
      throw new Error('Selected channel video asset no longer exists on disk.');
    }
    resolvedInput = safe;
  }

  const formatMode = params.formatMode || 'shorts';
  const aspectRatio: '9:16' | '16:9' =
    params.aspectRatio === '16:9' || formatMode === 'long_form' ? '16:9' : '9:16';
  const outWidth = aspectRatio === '16:9' ? 1920 : 1080;
  const outHeight = aspectRatio === '16:9' ? 1080 : 1920;
  const maxRenderSeconds = formatMode === 'long_form' || formatMode === 'storyteller' ? 2400 : 180;

  const outputPath = getOwnerExportPath(params.ownerUid, params.channelId, params.contentId);
  const tempOutputPath = outputPath.replace(/\.mp4$/, `.tmp-${params.jobId}.mp4`);
  const persistentNarrationPath = getOwnerNarrationPath(params.ownerUid, params.channelId, params.contentId);
  const subtitlePath = outputPath.replace(/\.mp4$/, '.srt');
  const thumbnailPath = outputPath.replace(/\.mp4$/, '.thumb.png');
  const assPath = outputPath.replace(/\.mp4$/, '.ass');
  const sceneWorkDir = path.join(path.dirname(outputPath), `scenes-${params.contentId}-${params.jobId}`);
  const baseDuration = Math.min(maxRenderSeconds, Math.max(5, Number(params.durationSeconds) || 35));
  const burnSubtitles = (params.subtitleStyle || 'Bold').trim().toLowerCase() !== 'none';

  const client = asDbClient(db);
  const isDbOpen = () => ('dialect' in db ? true : db.open);
  const dbWriteTracker = createRenderDbWriteTracker();

  let logChain: Promise<void> = Promise.resolve();
  const appendJobLog = (line: string, progress?: number, critical = false) => {
    try {
      if (!isDbOpen()) return;
      const runLogWrite = logChain.then(async () => {
        if (!isDbOpen()) return;
        const job = await client.get<{ logs_json: string }>(
          'SELECT logs_json FROM publishing_jobs WHERE id = ? AND owner_uid = ?',
          [params.jobId, params.ownerUid],
        );
        const logs = job ? (JSON.parse(job.logs_json || '[]') as string[]) : [];
        logs.push(`[${nowIso()}] ${redactSecrets(line)}`);
        await client.run(
          `UPDATE publishing_jobs SET logs_json = ?, progress = COALESCE(?, progress), updated_at = ? WHERE id = ? AND owner_uid = ?`,
          [JSON.stringify(logs.slice(-40)), progress ?? null, nowIso(), params.jobId, params.ownerUid],
        );
      });
      // Keep the log chain advancing even if one write fails; failure is recorded by dbWriteTracker.
      logChain = runLogWrite.catch(() => undefined);
      dbWriteTracker.enqueue(runLogWrite, critical ? 'final_job_log_progress' : 'job_log', critical);
    } catch (err) {
      if (critical) {
        dbWriteTracker.recordSyncFailure('final_job_log_progress', err);
      }
    }
  };

  let narrationPath: string | null = null;
  let narrationStatus: BuildPartStatus = params.includeNarration ? 'pending' : 'skipped';
  let narrationError: string | null = null;
  let narrationProviderUsed = '';
  let audioDuration: number | null = null;
  const buildParts: BuildPartsMap = {};
  const requestedTts = (params.ttsProvider || config.ttsProvider || 'none').toLowerCase();
  const activeTtsProvider =
    params.includeNarration && requestedTts === 'none' && config.geminiApiKey
      ? 'gemini'
      : requestedTts;

  const existingCandidateAudio =
    params.pregeneratedNarrationPath && fs.existsSync(params.pregeneratedNarrationPath)
      ? params.pregeneratedNarrationPath
      : params.reuseExistingNarration !== false && fs.existsSync(persistentNarrationPath) && fs.statSync(persistentNarrationPath).size > 200
        ? persistentNarrationPath
        : null;

  if (params.includeNarration && existingCandidateAudio) {
    narrationPath = existingCandidateAudio;
    narrationStatus = 'ready';
    narrationProviderUsed = 'reused';
    audioDuration = await probeMediaDuration(narrationPath);
    buildParts.voiceover = { status: 'ready', provider: 'reused', updated_at: nowIso() };
    appendJobLog(`Reusing saved voiceover audio (${audioDuration ? `${audioDuration}s` : 'ready'}) — zero extra TTS quota used.`, 22);
    params.onPartUpdate?.({
      narrationPath,
      narrationStatus,
      narrationError: null,
      narrationProvider: narrationProviderUsed,
      buildParts: { voiceover: buildParts.voiceover },
    });
  } else if (params.includeNarration && (params.scriptText || params.suggestedScenes?.length)) {
    const spokenText = buildSpokenNarrationScript({
      hook: params.hook,
      scriptText: params.scriptText,
      suggestedScenes: params.suggestedScenes,
    });
    if (activeTtsProvider !== 'none' && spokenText) {
      try {
        appendJobLog(`Generating voiceover (${activeTtsProvider}, voice=${params.ttsVoice || config.geminiTtsVoice})...`, 12);
        const prelimSegments = extractCaptionSegments({
          duration: baseDuration,
          title: params.title,
          hook: params.hook,
          scriptText: params.scriptText,
          suggestedScenes: params.suggestedScenes,
        });
        const leadSeg = prelimSegments[0];
        const unifiedStyleTone = resolveTtsStyleTone(leadSeg?.emotion, leadSeg?.voiceStyle, params.tone);

        const synthRes = await generateOptionalNarration(spokenText, persistentNarrationPath, activeTtsProvider, {
          voiceName: params.ttsVoice,
          styleTone: unifiedStyleTone,
          allowOfflineFallback: params.allowOfflineTtsFallback !== false,
        });
        narrationPath = persistentNarrationPath;
        narrationProviderUsed = synthRes.providerUsed;
        narrationStatus = synthRes.offlineFallback ? 'offline_fallback' : 'ready';
        narrationError = synthRes.offlineFallback
          ? `Cloud TTS unavailable; used free offline voice (${synthRes.providerUsed}). Retry Voiceover when online for studio voice.`
          : null;
        audioDuration = await probeMediaDuration(persistentNarrationPath);
        buildParts.voiceover = {
          status: narrationStatus,
          provider: narrationProviderUsed,
          error: narrationError,
          updated_at: nowIso(),
        };
        params.onPartUpdate?.({
          narrationPath,
          narrationStatus,
          narrationError,
          narrationProvider: narrationProviderUsed,
          buildParts: { voiceover: buildParts.voiceover },
        });

        appendJobLog(
          synthRes.offlineFallback
            ? `Voiceover ready via offline fallback (${synthRes.providerUsed}, ${audioDuration ? `${audioDuration}s` : 'probed'}).`
            : `Voiceover ready (${audioDuration ? `${audioDuration}s` : 'duration probed'}) via ${synthRes.providerUsed}.`,
          22,
        );
      } catch (ttsErr) {
        const errMsg = redactSecrets(ttsErr);
        narrationPath = null;
        audioDuration = null;
        narrationStatus = 'failed';
        narrationError = errMsg.slice(0, 600);
        narrationProviderUsed = activeTtsProvider;
        buildParts.voiceover = {
          status: 'failed',
          provider: activeTtsProvider,
          error: narrationError,
          updated_at: nowIso(),
        };
        params.onPartUpdate?.({
          narrationPath: null,
          narrationStatus: 'failed',
          narrationError,
          narrationProvider: activeTtsProvider,
          buildParts: { voiceover: buildParts.voiceover },
        });
        appendJobLog(`Voiceover failed (${activeTtsProvider}): ${errMsg}. Continuing video build so you can retry voiceover later without rebuilding scenes.`, 20);
        if (isDbOpen() && !('dialect' in db)) {
          addOwnerLog(db, params.ownerUid, 'media', `Voiceover failed for content #${params.contentId} (${activeTtsProvider}): ${errMsg.slice(0, 220)}`, params.channelId, 'WARN');
        }
      }
    } else if (activeTtsProvider === 'none') {
      narrationStatus = 'skipped';
      buildParts.voiceover = { status: 'skipped', provider: 'none', updated_at: nowIso() };
      appendJobLog('Voiceover skipped: no TTS provider key configured (configure GEMINI_API_KEY for Free Gemini TTS or select Local Offline TTS).', 15);
    }
  } else {
    narrationStatus = 'skipped';
    buildParts.voiceover = { status: 'skipped', provider: 'none', updated_at: nowIso() };
  }

  // Ensure video covers full spoken narration so speech is never truncated
  const duration = audioDuration && audioDuration > 0
    ? Math.min(maxRenderSeconds, Math.max(baseDuration, Math.ceil(audioDuration + 0.6)))
    : baseDuration;

  const captionSyncDuration = audioDuration && audioDuration > 0
    ? Math.min(duration, audioDuration)
    : duration;

  const segments = extractCaptionSegments({
    duration: captionSyncDuration,
    title: params.title,
    hook: params.hook,
    scriptText: params.scriptText,
    suggestedScenes: params.suggestedScenes,
  });

  // Ensure last scene visual visually fills through the end of the video
  const visualSegments = segments.map((s, idx) =>
    idx === segments.length - 1 ? { ...s, end: Math.max(s.end, duration) } : s,
  );

  const motionPreset = resolveCampaignMotionPreset(params.campaignStyle);

  // Render crisp branded custom PNG thumbnail (for YouTube thumbnails/set)
  let thumbnailReady = false;
  try {
    generateVideoThumbnailPng({
      outputPath: thumbnailPath,
      title: params.thumbnailTitle || params.title || params.topic || 'Featured Video',
      kicker: formatMode === 'long_form' ? 'FULL BREAKDOWN' : formatMode === 'storyteller' ? 'SERIES EPISODE' : motionPreset.label,
      campaignStyle: params.campaignStyle,
      design: params.characterDesign,
      aspectRatio,
    });
    thumbnailReady = fs.existsSync(thumbnailPath);
    buildParts.thumbnail = {
      status: thumbnailReady ? 'ready' : 'failed',
      updated_at: nowIso(),
    };
    params.onPartUpdate?.({
      thumbnailPath: thumbnailReady ? thumbnailPath : null,
      buildParts: { thumbnail: buildParts.thumbnail },
    });
  } catch (thumbErr) {
    buildParts.thumbnail = {
      status: 'failed',
      error: redactSecrets(thumbErr).slice(0, 300),
      updated_at: nowIso(),
    };
    params.onPartUpdate?.({ buildParts: { thumbnail: buildParts.thumbnail } });
  }

  let sceneVisuals: RenderedSceneVisual[] = [];
  if (!resolvedInput) {
    appendJobLog(`Sourcing & compositing ${visualSegments.length} ${motionPreset.label} scene(s) (${outWidth}x${outHeight}, presenter=${params.presenterMode || 'auto'})...`, 25);
    sceneVisuals = await generateSynchronizedSceneVisuals({
      workDir: sceneWorkDir,
      topic: params.topic || params.title || 'Short-form creator topic',
      title: params.title,
      campaignStyle: params.campaignStyle,
      presenterMode: params.presenterMode,
      characterDesign: params.characterDesign,
      segments: visualSegments,
      width: outWidth,
      height: outHeight,
      fetchFn: params.fetchFn,
      enableExternalPhotoSearch: params.enableExternalPhotoSearch,
      onSceneProgress: (done, total, src) => {
        if (done === total) {
          appendJobLog(`Prepared ${done}/${total} synchronized visual(s) (latest: ${src}).`, 34);
        }
      },
    });
  }

  // Always write persistent .srt subtitle track synced with audio timing
  fs.writeFileSync(
    subtitlePath,
    segments
      .map((seg, idx) => `${idx + 1}\n${formatSrtTime(seg.start)} --> ${formatSrtTime(seg.end)}\n${seg.main}`)
      .join('\n\n')
      .concat('\n'),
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
        segments,
        playResX: outWidth,
        playResY: outHeight,
      }),
      'utf8',
    );
  }

  const safeAssFilterPath = assPath.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'");
  const bundledFontsDir = resolveBundledFontsDir();
  const safeFontsDir = bundledFontsDir
    ? bundledFontsDir.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'")
    : '';
  const assFilterClause = safeFontsDir
    ? `ass=${safeAssFilterPath}:fontsdir=${safeFontsDir},`
    : `ass=${safeAssFilterPath},`;
  const renderMode: 'user_footage' | 'ai_synthesized' = resolvedInput ? 'user_footage' : 'ai_synthesized';

  const runSinglePassFfmpeg = (
    encoder: 'h264_nvenc' | 'libx264',
    customArgs?: string[],
    progressRange: [number, number] = [35, 99],
  ): Promise<void> =>
    new Promise((resolve, reject) => {
      const subtitleFilter = burnSubtitles ? assFilterClause : '';
      const progressDrawbox = `drawbox=x=0:y=${outHeight - 16}:w=iw*(t/${duration}):h=16:color=${motionPreset.accentHex}@0.95:t=fill`;

      let args: string[];
      if (customArgs) {
        args = customArgs;
      } else {
        const inputArgs: string[] = [];
        const filterParts: string[] = [];
        let audioInputIndex = 1;

        if (resolvedInput) {
          inputArgs.push('-stream_loop', '-1', '-i', resolvedInput);
          audioInputIndex = 1;
          filterParts.push(
            `[0:v]scale=${outWidth}:${outHeight}:force_original_aspect_ratio=increase:flags=bilinear,crop=${outWidth}:${outHeight},fps=24,eq=brightness=-0.06:contrast=1.06[basev]`,
          );
        } else {
          const rawSegDurs = sceneVisuals.map((sv, idx) => {
            const isLast = idx === sceneVisuals.length - 1;
            return Math.max(0.6, (isLast ? duration : sv.end) - sv.start);
          });
          const minSegDur = rawSegDurs.reduce((min, d) => Math.min(min, d), duration);
          const fadeDur =
            sceneVisuals.length > 1 && minSegDur >= 1.25
              ? Math.min(0.35, Math.floor(minSegDur * 0.25 * 20) / 20)
              : 0;

          sceneVisuals.forEach((sv, idx) => {
            const isLast = idx === sceneVisuals.length - 1;
            const rawSegDur = rawSegDurs[idx];
            const inputDur = !isLast && fadeDur > 0 ? rawSegDur + fadeDur : rawSegDur;
            if (sv.framePaths && sv.framePaths.length > 1) {
              const concatPath = path.join(sceneWorkDir, `scene-${String(idx).padStart(2, '0')}-anim.txt`);
              const lines = ['ffconcat version 1.0'];
              for (const fp of sv.framePaths) {
                const escaped = fp.replace(/'/g, "'\\''");
                lines.push(`file '${escaped}'`);
                lines.push('duration 0.22');
              }
              lines.push(`file '${sv.framePaths[sv.framePaths.length - 1].replace(/'/g, "'\\''")}'`);
              lines.push('duration 0.22');
              fs.writeFileSync(concatPath, `${lines.join('\n')}\n`, 'utf8');
              inputArgs.push('-stream_loop', '-1', '-f', 'concat', '-safe', '0', '-i', concatPath);
              filterParts.push(
                `[${idx}:v]trim=duration=${inputDur.toFixed(3)},setpts=PTS-STARTPTS,scale=${outWidth}:${outHeight},fps=24,format=yuv420p,setsar=1,settb=1/24[v${idx}]`,
              );
            } else {
              inputArgs.push('-loop', '1', '-framerate', '24', '-t', inputDur.toFixed(3), '-i', sv.imagePath);
              filterParts.push(`[${idx}:v]${buildSceneZoompanFilter(idx, motionPreset.zoomStep, outWidth, outHeight)}[v${idx}]`);
            }
          });
          audioInputIndex = sceneVisuals.length;

          if (sceneVisuals.length === 1) {
            filterParts.push('[v0]null[basev]');
          } else if (fadeDur >= 0.15) {
            let prevNode = '[v0]';
            let cumulativeOffset = 0;
            for (let i = 0; i < sceneVisuals.length - 1; i++) {
              const transition = motionPreset.transitions[i % motionPreset.transitions.length] || 'fade';
              cumulativeOffset += rawSegDurs[i];
              const offset = Math.max(0.1, cumulativeOffset).toFixed(3);
              const isLastPair = i === sceneVisuals.length - 2;
              const outNode = isLastPair ? '[basev]' : `[xf${i}]`;
              filterParts.push(
                `${prevNode}[v${i + 1}]xfade=transition=${transition}:duration=${fadeDur.toFixed(3)}:offset=${offset},fps=24,settb=1/24${outNode}`,
              );
              prevNode = outNode;
            }
          } else {
            const streamLabels = sceneVisuals.map((_, i) => `[v${i}]`).join('');
            filterParts.push(`${streamLabels}concat=n=${sceneVisuals.length}:v=1:a=0,fps=24,settb=1/24[basev]`);
          }
        }

        if (narrationPath) {
          inputArgs.push('-i', narrationPath);
          filterParts.push(`[${audioInputIndex}:a:0]${buildVoiceoverAudioFilter(params.ttsEffect)},apad[aout]`);
          filterParts.push(`[basev]${subtitleFilter}${progressDrawbox}[vout]`);
        } else {
          inputArgs.push('-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo');
          filterParts.push(`[basev]${subtitleFilter}${progressDrawbox}[vout]`);
        }

        const filterComplex = filterParts.join(';');
        args = [
          '-y',
          '-nostats',
          '-progress',
          'pipe:1',
          ...inputArgs,
          '-filter_complex',
          filterComplex,
          '-map',
          '[vout]',
          '-map',
          narrationPath ? '[aout]' : `${audioInputIndex}:a:0`,
          '-t',
          String(duration),
          '-c:v',
          encoder,
          ...(encoder === 'libx264'
            ? ['-preset', 'ultrafast', '-tune', 'zerolatency', '-crf', '24', '-threads', '0']
            : ['-preset', 'p4']),
          '-pix_fmt',
          'yuv420p',
          '-r',
          '24',
          '-c:a',
          'aac',
          '-ar',
          '48000',
          '-b:a',
          '128k',
          '-movflags',
          '+faststart',
          tempOutputPath,
        ];
      }

      const { bin: ffmpegBin } = resolveFfmpegBinary();
      const child = spawn(ffmpegBin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      let canceledByUser = false;
      let timedOut = false;
      let settled = false;
      let forceKillTimer: NodeJS.Timeout | null = null;

      const terminateChild = () => {
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
        if (!forceKillTimer) {
          forceKillTimer = setTimeout(() => {
            try {
              child.kill('SIGKILL');
            } catch {
              // ignore
            }
          }, 2500);
          forceKillTimer.unref();
        }
      };

      activeRenderProcesses.set(params.jobId, {
        kill: () => {
          canceledByUser = true;
          terminateChild();
        },
      });

      const [minPct, maxPct] = progressRange;
      let lastReportedProgress = minPct;
      let lastProgressWriteAt = 0;
      const updateRenderProgress = (pct: number, force = false) => {
        const clamped = Math.min(maxPct, Math.max(minPct + 1, Math.round(pct)));
        if (clamped <= lastReportedProgress) return;
        const nowMs = Date.now();
        if (!force && clamped - lastReportedProgress < 3 && nowMs - lastProgressWriteAt < 350) {
          return;
        }
        lastReportedProgress = clamped;
        lastProgressWriteAt = nowMs;
        try {
          if (isDbOpen()) {
            const progressSql =
              client.dialect === 'postgres'
                ? `UPDATE publishing_jobs
                   SET progress = GREATEST(COALESCE(progress, 0), ?), updated_at = ?
                   WHERE id = ? AND owner_uid = ?`
                : `UPDATE publishing_jobs
                   SET progress = MAX(COALESCE(progress, 0), ?), updated_at = ?
                   WHERE id = ? AND owner_uid = ?`;
            dbWriteTracker.enqueue(
              client.run(progressSql, [clamped, nowIso(), params.jobId, params.ownerUid]),
              `render_progress_${clamped}`,
              force && clamped >= 100,
            );
          }
        } catch (err) {
          if (force && clamped >= 100) {
            dbWriteTracker.recordSyncFailure(`render_progress_${clamped}`, err);
          }
        }
      };

      let stdoutBuf = '';
      child.stdout.on('data', (chunk: Buffer) => {
        stdoutBuf += chunk.toString('utf8');
        const lines = stdoutBuf.split(/\r?\n/);
        stdoutBuf = lines.pop() ?? '';
        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line) continue;
          if (line.startsWith('out_time_us=')) {
            const us = Number.parseFloat(line.slice('out_time_us='.length));
            if (Number.isFinite(us) && us >= 0) {
              const renderedSec = us / 1_000_000;
              const ratio = Math.max(0, Math.min(1, renderedSec / duration));
              updateRenderProgress(minPct + ratio * (maxPct - minPct));
            }
          } else if (line.startsWith('out_time=')) {
            const m = line.slice('out_time='.length).match(/^(\d+):(\d+):(\d+(?:\.\d+)?)$/);
            if (m) {
              const renderedSec = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
              const ratio = Math.max(0, Math.min(1, renderedSec / duration));
              updateRenderProgress(minPct + ratio * (maxPct - minPct));
            }
          } else if (line === 'progress=end') {
            updateRenderProgress(maxPct, true);
          }
        }
      });

      let stderrTail = '';
      child.stderr.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf8');
        stderrTail = (stderrTail + text).slice(-1500);
        const timeMatch = text.match(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/);
        if (timeMatch) {
          const renderedSec = Number(timeMatch[1]) * 3600 + Number(timeMatch[2]) * 60 + Number(timeMatch[3]);
          const ratio = Math.max(0, Math.min(1, renderedSec / duration));
          updateRenderProgress(minPct + ratio * (maxPct - minPct));
        }
      });

      const timeoutMs = Math.max(240000, Math.round(duration * 6000));
      const timeout = setTimeout(() => {
        timedOut = true;
        terminateChild();
        if (!settled) {
          settled = true;
          activeRenderProcesses.delete(params.jobId);
          reject(new Error(`FFmpeg render exceeded ${Math.round(timeoutMs / 1000)}s timeout.`));
        }
      }, timeoutMs);

      const cleanupTimers = () => {
        clearTimeout(timeout);
        if (forceKillTimer) {
          clearTimeout(forceKillTimer);
          forceKillTimer = null;
        }
        activeRenderProcesses.delete(params.jobId);
      };

      child.on('error', (err) => {
        cleanupTimers();
        if (!settled) {
          settled = true;
          reject(err);
        }
      });

      child.on('close', (code, signal) => {
        cleanupTimers();
        if (settled) return;
        settled = true;
        if (timedOut) {
          reject(new Error(`FFmpeg render exceeded ${Math.round(timeoutMs / 1000)}s timeout.`));
        } else if (canceledByUser || signal === 'SIGTERM' || signal === 'SIGKILL') {
          reject(new Error('Render job was canceled.'));
        } else if (code === 0) {
          updateRenderProgress(maxPct, true);
          resolve();
        } else {
          reject(new Error(`FFmpeg (${encoder}) exited with code ${code}: ${stderrTail.slice(-300)}`));
        }
      });
    });

  // For long-form videos (>8 scenes), pre-encode each scene individually in bounded memory & concat cleanly
  // before a single audio + ASS subtitle mastering pass so 10-40 minute renders never OOM or fail xfade offsets.
  const runFfmpeg = async (encoder: 'h264_nvenc' | 'libx264'): Promise<void> => {
    if (resolvedInput || sceneVisuals.length <= 8) {
      await runSinglePassFfmpeg(encoder, undefined, [35, 99]);
      if (!fs.existsSync(tempOutputPath) || fs.statSync(tempOutputPath).size < 1000) {
        throw new Error('FFmpeg completed without writing a valid final MP4 output.');
      }
      fs.renameSync(tempOutputPath, outputPath);
      return;
    }

    const segPaths: string[] = [];
    for (let idx = 0; idx < sceneVisuals.length; idx++) {
      const sv = sceneVisuals[idx];
      const isLast = idx === sceneVisuals.length - 1;
      const segDur = Math.max(0.6, (isLast ? duration : sv.end) - sv.start);
      const segOutPath = path.join(sceneWorkDir, `seg-${String(idx).padStart(2, '0')}.mp4`);
      const segArgs: string[] = ['-y', '-nostats', '-progress', 'pipe:1'];
      if (sv.framePaths && sv.framePaths.length > 1) {
        const concatPath = path.join(sceneWorkDir, `scene-${String(idx).padStart(2, '0')}-anim.txt`);
        const lines = ['ffconcat version 1.0'];
        for (const fp of sv.framePaths) {
          lines.push(`file '${fp.replace(/'/g, "'\\''")}'`);
          lines.push('duration 0.22');
        }
        lines.push(`file '${sv.framePaths[sv.framePaths.length - 1].replace(/'/g, "'\\''")}'`);
        lines.push('duration 0.22');
        fs.writeFileSync(concatPath, `${lines.join('\n')}\n`, 'utf8');
        segArgs.push(
          '-stream_loop',
          '-1',
          '-f',
          'concat',
          '-safe',
          '0',
          '-i',
          concatPath,
          '-t',
          segDur.toFixed(3),
          '-vf',
          `trim=duration=${segDur.toFixed(3)},setpts=PTS-STARTPTS,scale=${outWidth}:${outHeight},fps=24,format=yuv420p,setsar=1,settb=1/24`,
        );
      } else {
        segArgs.push(
          '-loop',
          '1',
          '-framerate',
          '24',
          '-t',
          segDur.toFixed(3),
          '-i',
          sv.imagePath,
          '-t',
          segDur.toFixed(3),
          '-vf',
          buildSceneZoompanFilter(idx, motionPreset.zoomStep, outWidth, outHeight),
        );
      }
      segArgs.push(
        '-an',
        '-c:v',
        encoder,
        ...(encoder === 'libx264'
          ? ['-preset', 'ultrafast', '-tune', 'zerolatency', '-crf', '24', '-threads', '0']
          : ['-preset', 'p4']),
        '-pix_fmt',
        'yuv420p',
        '-r',
        '24',
        segOutPath,
      );
      const startPct = 35 + Math.round((idx / sceneVisuals.length) * 40);
      const endPct = 35 + Math.round(((idx + 1) / sceneVisuals.length) * 40);
      await runSinglePassFfmpeg(encoder, segArgs, [startPct, endPct]);
      segPaths.push(segOutPath);
    }

    const allConcatTxt = path.join(sceneWorkDir, 'all-segments.txt');
    fs.writeFileSync(
      allConcatTxt,
      `${segPaths.map((p) => `file '${p.replace(/'/g, "'\\''")}'`).join('\n')}\n`,
      'utf8',
    );
    const subtitleFilter = burnSubtitles ? assFilterClause : '';
    const progressDrawbox = `drawbox=x=0:y=${outHeight - 16}:w=iw*(t/${duration}):h=16:color=${motionPreset.accentHex}@0.95:t=fill`;
    const filterComplexParts: string[] = [`[0:v]${subtitleFilter}${progressDrawbox}[vout]`];
    const finalArgs: string[] = ['-y', '-nostats', '-progress', 'pipe:1', '-f', 'concat', '-safe', '0', '-i', allConcatTxt];
    if (narrationPath) {
      finalArgs.push('-i', narrationPath);
      filterComplexParts.push(`[1:a:0]${buildVoiceoverAudioFilter(params.ttsEffect)},apad[aout]`);
    } else {
      finalArgs.push('-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo');
    }
    finalArgs.push(
      '-filter_complex',
      filterComplexParts.join(';'),
      '-map',
      '[vout]',
      '-map',
      narrationPath ? '[aout]' : '1:a:0',
      '-t',
      String(duration),
      '-c:v',
      encoder,
      ...(encoder === 'libx264'
        ? ['-preset', 'ultrafast', '-tune', 'zerolatency', '-crf', '24', '-threads', '0']
        : ['-preset', 'p4']),
      '-pix_fmt',
      'yuv420p',
      '-r',
      '24',
      '-c:a',
      'aac',
      '-ar',
      '48000',
      '-b:a',
      '128k',
      '-movflags',
      '+faststart',
      tempOutputPath,
    );
    await runSinglePassFfmpeg(encoder, finalArgs, [76, 99]);
    if (!fs.existsSync(tempOutputPath) || fs.statSync(tempOutputPath).size < 1000) {
      throw new Error('FFmpeg completed without writing a valid final MP4 output.');
    }
    fs.renameSync(tempOutputPath, outputPath);
  };

  let usedEncoder: 'h264_nvenc' | 'libx264' = toolchain.nvencAvailable ? 'h264_nvenc' : 'libx264';
  const subtitlesReady = fs.existsSync(subtitlePath);
  buildParts.visuals = { status: 'ready', updated_at: nowIso() };
  buildParts.subtitles = { status: subtitlesReady ? 'ready' : 'failed', updated_at: nowIso() };
  params.onPartUpdate?.({
    subtitlePath: subtitlesReady ? subtitlePath : null,
    buildParts: { visuals: buildParts.visuals, subtitles: buildParts.subtitles },
  });

  appendJobLog(
    `Encoding ${outWidth}x${outHeight} ${aspectRatio} video (${renderMode}, ${sceneVisuals.length || 1} visual(s), voice=${narrationPath ? narrationStatus : 'OFF'}, ${usedEncoder})...`,
    35,
  );

  try {
    await runFfmpeg(usedEncoder);
    buildParts.video = { status: 'ready', provider: usedEncoder, updated_at: nowIso() };
  } catch (err) {
    const jobRow = await client.get<{ status: string }>(
      'SELECT status FROM publishing_jobs WHERE id = ?',
      [params.jobId],
    );
    if (jobRow?.status === 'canceled') {
      fs.rmSync(tempOutputPath, { force: true });
      throw err;
    }

    if (usedEncoder === 'h264_nvenc') {
      appendJobLog('NVENC failed; falling back to CPU libx264 encoder.', 40);
      usedEncoder = 'libx264';
      try {
        await runFfmpeg('libx264');
        buildParts.video = { status: 'ready', provider: usedEncoder, updated_at: nowIso() };
      } catch (cpuErr) {
        fs.rmSync(tempOutputPath, { force: true });
        buildParts.video = { status: 'failed', provider: usedEncoder, error: redactSecrets(cpuErr).slice(0, 500), updated_at: nowIso() };
        params.onPartUpdate?.({ buildParts: { video: buildParts.video } });
        throw cpuErr;
      }
    } else {
      fs.rmSync(tempOutputPath, { force: true });
      buildParts.video = { status: 'failed', provider: usedEncoder, error: redactSecrets(err).slice(0, 500), updated_at: nowIso() };
      params.onPartUpdate?.({ buildParts: { video: buildParts.video } });
      throw err;
    }
  } finally {
    // IMPORTANT: Keep persistent narrationPath on disk so Retry Video Build reuses it without wasting TTS quota,
    // and clean up only transient render scratch files.
    if (fs.existsSync(tempOutputPath)) {
      fs.rmSync(tempOutputPath, { force: true });
    }
    if (fs.existsSync(assPath)) {
      fs.rmSync(assPath, { force: true });
    }
    if (fs.existsSync(sceneWorkDir)) {
      fs.rmSync(sceneWorkDir, { recursive: true, force: true });
    }
  }

  appendJobLog(
    `Render complete (${renderMode}, ${aspectRatio}, ${sceneVisuals.length || 1} synced scene(s), voice=${narrationStatus}, ${usedEncoder}).`,
    100,
    true,
  );
  await dbWriteTracker.flushAndAssert();
  if (!('dialect' in db)) {
    addOwnerLog(
      db,
      params.ownerUid,
      'renderer',
      `Rendered content #${params.contentId} (${renderMode}, ${aspectRatio}, ${sceneVisuals.length || 1} scene visuals, voice=${narrationStatus}, ${usedEncoder}).`,
      params.channelId,
    );
  }
  return {
    outputPath,
    subtitlePath,
    thumbnailPath,
    narrationPath,
    narrationStatus,
    narrationError,
    narrationProvider: narrationProviderUsed,
    subtitlesReady,
    thumbnailReady,
    buildParts,
    aspectRatio,
    encoder: usedEncoder,
    mode: renderMode,
    narrationIncluded: Boolean(narrationPath),
    sceneCount: sceneVisuals.length || 1,
    visualSources: sceneVisuals.map((v) => v.sourceType),
  };
}
