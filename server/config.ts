import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(__dirname, '..');
export const DATA_ROOT = path.resolve(ROOT_DIR, 'data');
export const ASSETS_DIR = path.join(DATA_ROOT, 'assets');
export const EXPORTS_DIR = path.join(DATA_ROOT, 'exports');
export const DB_PATH = path.resolve(
  process.env.DATABASE_PATH || path.join(DATA_ROOT, 'studio.db'),
);

fs.mkdirSync(DATA_ROOT, { recursive: true });
fs.mkdirSync(ASSETS_DIR, { recursive: true });
fs.mkdirSync(EXPORTS_DIR, { recursive: true });

export interface FirebaseAppletConfig {
  apiKey?: string;
  projectId?: string;
  appId?: string;
  authDomain?: string;
  firestoreDatabaseId?: string;
  storageBucket?: string;
  messagingSenderId?: string;
}

export function loadFirebaseAppletConfig(): FirebaseAppletConfig {
  try {
    const raw = fs.readFileSync(path.join(ROOT_DIR, 'firebase-applet-config.json'), 'utf8');
    return JSON.parse(raw) as FirebaseAppletConfig;
  } catch {
    return {};
  }
}

export const firebaseConfig = loadFirebaseAppletConfig();

function loadOrCreateLocalSecret(): { secret: string; ephemeral: boolean; source: string } {
  if (process.env.APP_SECRET && process.env.APP_SECRET.trim().length >= 16) {
    return { secret: process.env.APP_SECRET.trim(), ephemeral: false, source: 'env:APP_SECRET' };
  }
  const localKeyPath = path.join(DATA_ROOT, '.app_secret');
  try {
    if (fs.existsSync(localKeyPath)) {
      const existing = fs.readFileSync(localKeyPath, 'utf8').trim();
      if (existing.length >= 32) {
        return { secret: existing, ephemeral: false, source: 'local-file' };
      }
    }
    const generated = crypto.randomBytes(32).toString('base64url');
    fs.writeFileSync(localKeyPath, generated, { mode: 0o600 });
    return { secret: generated, ephemeral: false, source: 'local-file-generated' };
  } catch {
    return {
      secret: crypto.randomBytes(32).toString('base64url'),
      ephemeral: true,
      source: 'memory-ephemeral',
    };
  }
}

const secretInfo = loadOrCreateLocalSecret();
const rawStorageProvider = (process.env.MEDIA_STORAGE_PROVIDER || '').trim().toLowerCase();
const defaultStorageProvider: 'firebase_default' | 'gemini_files' | 's3' | 'none' =
  rawStorageProvider === 's3' ||
  rawStorageProvider === 'gemini_files' ||
  rawStorageProvider === 'firebase_default' ||
  rawStorageProvider === 'none'
    ? rawStorageProvider
    : firebaseConfig.storageBucket
      ? 'firebase_default'
      : 'none';

export const config = {
  port: 3000,
  appName: 'Universal AI Content Studio',
  appUrl: (process.env.APP_URL || '').replace(/\/+$/, ''),
  appSecret: secretInfo.secret,
  appSecretSource: secretInfo.source,
  appSecretEphemeral: secretInfo.ephemeral,
  adminEmail: (process.env.ADMIN_EMAIL || '').trim().toLowerCase(),
  adminPasscode: (process.env.ADMIN_PASSCODE || '').trim(),
  simulationMode: process.env.SIMULATION_MODE
    ? process.env.SIMULATION_MODE.trim().toLowerCase() !== 'false'
    : true,
  automationEnabled: process.env.AUTOMATION_ENABLED
    ? process.env.AUTOMATION_ENABLED.trim().toLowerCase() === 'true'
    : false,
  freeTierOnly: process.env.FREE_TIER_ONLY
    ? process.env.FREE_TIER_ONLY.trim().toLowerCase() !== 'false'
    : true,
  renderWorkers: Math.max(1, Number(process.env.RENDER_WORKERS || 1) || 1),
  timezone: process.env.TIMEZONE || 'Asia/Kolkata',
  corsOrigins: (process.env.CORS_ORIGINS || '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean),
  // AI Providers
  llmProvider: (process.env.LLM_PROVIDER || 'gemini').toLowerCase() as 'gemini' | 'ollama',
  geminiApiKey: process.env.GEMINI_API_KEY || '',
  geminiModel: (process.env.GEMINI_MODEL || '').trim(),
  ollamaUrl: (process.env.OLLAMA_URL || '').replace(/\/+$/, ''),
  ollamaModel: (process.env.OLLAMA_MODEL || '').trim(),
  // Free Narration Provider (defaults to Gemini Flash-Lite TTS when GEMINI_API_KEY is present)
  ttsProvider: (
    process.env.TTS_PROVIDER || (process.env.GEMINI_API_KEY ? 'gemini' : 'none')
  ).toLowerCase() as 'none' | 'gemini' | 'elevenlabs',
  elevenLabsApiKey: process.env.ELEVENLABS_API_KEY || '',
  elevenLabsVoiceId: process.env.ELEVENLABS_VOICE_ID || '',
  geminiTtsModel: (process.env.GEMINI_TTS_MODEL || 'gemini-3.8-flash-lite-tts').trim(),
  geminiTtsVoice: (process.env.GEMINI_TTS_VOICE || 'Kore').trim(),
  geminiAgentModel: (process.env.GEMINI_AGENT_MODEL || 'gemini-4-hydrogen').trim(),
  // YouTube OAuth
  googleClientId: process.env.GOOGLE_CLIENT_ID || '',
  googleClientSecret: process.env.GOOGLE_CLIENT_SECRET || '',
  googleRedirectUri: process.env.GOOGLE_REDIRECT_URI || '',
  // Meta / Instagram OAuth
  metaApiVersion: (process.env.META_API_VERSION || 'v23.0').trim(),
  metaAppId: (process.env.META_APP_ID || '').trim().replace(/^["']|["']$/g, ''),
  metaAppSecret: (process.env.META_APP_SECRET || '').trim().replace(/^["']|["']$/g, ''),
  metaFbConfigId: (process.env.META_FB_CONFIG_ID || '').trim().replace(/^["']|["']$/g, ''),
  metaRedirectUri: (process.env.META_REDIRECT_URI || '').trim().replace(/^["']|["']$/g, ''),
  instagramAppId: (process.env.INSTAGRAM_APP_ID || '').trim().replace(/^["']|["']$/g, ''),
  instagramAppSecret: (process.env.INSTAGRAM_APP_SECRET || '').trim().replace(/^["']|["']$/g, ''),
  instagramAccessToken: (process.env.INSTAGRAM_ACCESS_TOKEN || '').trim().replace(/^["']|["']$/g, ''),
  instagramAccountId: (process.env.INSTAGRAM_ACCOUNT_ID || '').trim().replace(/^["']|["']$/g, ''),
  // Default Free Bucket (Firebase default bucket from firebase-applet-config.json) or Optional S3/R2
  mediaStorageProvider: defaultStorageProvider,
  defaultBucket: (firebaseConfig.storageBucket || '').trim(),
  s3Bucket: process.env.S3_BUCKET || '',
  s3Region: process.env.S3_REGION || 'us-east-1',
  s3Endpoint: process.env.S3_ENDPOINT || '',
  s3AccessKeyId: process.env.S3_ACCESS_KEY_ID || '',
  s3SecretAccessKey: process.env.S3_SECRET_ACCESS_KEY || '',
  s3ForcePathStyle: process.env.S3_FORCE_PATH_STYLE === 'true',
  mediaSignedUrlTtlSeconds: Math.min(
    3600,
    Math.max(60, Number(process.env.MEDIA_SIGNED_URL_TTL_SECONDS || 900) || 900),
  ),
  // Daily Email Reporting (10:00 AM IST)
  smtpHost: (process.env.SMTP_HOST || '').trim(),
  smtpPort: Math.max(1, Number(process.env.SMTP_PORT || 587) || 587),
  smtpSecure: process.env.SMTP_SECURE === 'true',
  smtpUser: (process.env.SMTP_USER || '').trim(),
  smtpPass: process.env.SMTP_PASS || '',
  smtpFrom: (process.env.SMTP_FROM || '').trim(),
  resendApiKey: (process.env.RESEND_API_KEY || '').trim(),
  reportRecipientEmail: (process.env.REPORT_RECIPIENT_EMAIL || '').trim().toLowerCase(),
  // Local Worker & Transcription Settings
  workerLeaseSeconds: Math.min(900, Math.max(30, Number(process.env.WORKER_LEASE_SECONDS || 120) || 120)),
  whisperCmd: (process.env.WHISPER_CMD || '').trim(),
  whisperModel: (process.env.WHISPER_MODEL || 'base').trim(),
  geminiTranscribeModel: (process.env.GEMINI_TRANSCRIBE_MODEL || 'gemini-3.5-transcribe').trim(),
};

export function getAllowedCorsOrigins(): string[] {
  const defaults = [
    'http://localhost:3000',
    'http://127.0.0.1:3000',
    'http://localhost:5173',
    'http://127.0.0.1:5173',
    'https://universal-ai-content-studio.ai.studio',
  ];
  if (config.appUrl) defaults.push(config.appUrl);
  return Array.from(new Set([...defaults, ...config.corsOrigins]));
}

export function isAllowedAppOrigin(origin: string): boolean {
  if (!origin) return false;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const normalized = `${parsed.protocol}//${parsed.host}`;
    if (getAllowedCorsOrigins().includes(normalized)) return true;
    if (parsed.protocol === 'https:' && (parsed.hostname.endsWith('.run.app') || parsed.hostname.endsWith('.ai.studio'))) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function redactSecrets(input: unknown): string {
  let text = typeof input === 'string' ? input : input instanceof Error ? input.message : String(input ?? '');
  const sensitiveValues = [
    config.appSecret,
    config.adminPasscode,
    config.geminiApiKey,
    config.googleClientSecret,
    config.metaAppSecret,
    config.instagramAppSecret,
    config.instagramAccessToken,
    config.s3SecretAccessKey,
    config.s3AccessKeyId,
    config.elevenLabsApiKey,
    config.smtpPass,
    config.resendApiKey,
  ].filter((v) => v && v.length >= 6);

  for (const val of sensitiveValues) {
    text = text.split(val).join('[REDACTED]');
  }
  text = text
    .replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer [REDACTED]')
    .replace(/(access_token|refresh_token|client_secret|api_key|token_ciphertext|lease_token)=([^\s&"']+)/gi, '$1=[REDACTED]')
    .replace(/(AIza[0-9A-Za-z\-_]{20,}|ya29\.[0-9A-Za-z\-_]+)/g, '[REDACTED_TOKEN]');
  return text;
}

export function validateOllamaUrl(rawUrl: string): string {
  let trimmed = String(rawUrl || '').trim().replace(/^["'`]+|["'`]+$/g, '').trim();
  if (!trimmed) return '';

  // Auto-prepend scheme only when user omitted it (e.g. "my-tunnel.trycloudflare.com" or "localhost:11434")
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    if (/^(localhost|127\.0\.0\.1)(:|\/|$)/i.test(trimmed)) {
      trimmed = `http://${trimmed}`;
    } else if (/^[a-zA-Z0-9.-]+(?::\d+)?(?:\/.*)?$/.test(trimmed)) {
      trimmed = `https://${trimmed}`;
    }
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Ollama URL must be a valid http:// or https:// URL.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Ollama URL must start with http:// or https://.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Ollama URL must not embed credentials.');
  }
  const host = parsed.hostname.toLowerCase();
  if (
    host === 'metadata.google.internal' ||
    host === 'metadata.goog' ||
    host === '0.0.0.0' ||
    host.startsWith('169.254.') ||
    host === '::' ||
    host.startsWith('fe80:')
  ) {
    throw new Error('Ollama URL points to a blocked internal/metadata host.');
  }
  let cleanPath = parsed.pathname.replace(/\/+$/, '');
  cleanPath = cleanPath.replace(/\/(api\/(tags|chat|generate|version|show|pull)|api|v1\/chat\/completions|v1)$/i, '');
  return `${parsed.protocol}//${parsed.host}${cleanPath}`;
}

