import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { validateExternalUrlSync } from './urlValidation.ts';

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

export function resolveServerPort(value: string | undefined): number {
  if (!value?.trim()) return 3000;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('PORT must be an integer between 1 and 65535.');
  }
  return port;
}

export function isProductionRuntime(env: NodeJS.ProcessEnv = process.env): boolean {
  const nodeEnv = (env.NODE_ENV || '').trim().toLowerCase();
  if (nodeEnv === 'production') return true;
  if (nodeEnv === 'development' || nodeEnv === 'test') return false;
  return Boolean(env.K_SERVICE || env.CLOUD_RUN_JOB || env.K_REVISION);
}

export interface ResolvedAppSecret {
  secret: string;
  ephemeral: boolean;
  source: string;
  warning: string;
}

export function resolveAppSecret(options: {
  env?: NodeJS.ProcessEnv;
  isProduction?: boolean;
  dataRoot?: string;
} = {}): ResolvedAppSecret {
  const env = options.env ?? process.env;
  const prod = options.isProduction ?? isProductionRuntime(env);
  const onCloudRun = Boolean(env.K_SERVICE || env.CLOUD_RUN_JOB || env.K_REVISION);
  const dataRoot = options.dataRoot ?? DATA_ROOT;
  const envSecret = (env.APP_SECRET || '').trim();

  if (envSecret.length >= 16) {
    return {
      secret: envSecret,
      ephemeral: false,
      source: 'env:APP_SECRET',
      warning:
        envSecret.length < 32
          ? 'APP_SECRET is shorter than the recommended 32 characters; use a 32+ byte secret in Secret Manager.'
          : '',
    };
  }

  if (prod) {
    throw new Error(
      'APP_SECRET must be set via environment / Secret Manager in production (minimum 16 characters, 32+ recommended). Refusing to start with a local disk or ephemeral secret.',
    );
  }

  const cloudRunWarning = onCloudRun
    ? 'APP_SECRET is not set via environment/Secret Manager. Production deployments (NODE_ENV=production) refuse to start without it.'
    : '';

  const localKeyPath = path.join(dataRoot, '.app_secret');
  try {
    if (fs.existsSync(localKeyPath)) {
      const existing = fs.readFileSync(localKeyPath, 'utf8').trim();
      if (existing.length >= 32) {
        return { secret: existing, ephemeral: false, source: 'local-file', warning: cloudRunWarning };
      }
    }
    const generated = crypto.randomBytes(32).toString('base64url');
    fs.writeFileSync(localKeyPath, generated, { mode: 0o600 });
    return { secret: generated, ephemeral: false, source: 'local-file-generated', warning: cloudRunWarning };
  } catch {
    return {
      secret: crypto.randomBytes(32).toString('base64url'),
      ephemeral: true,
      source: 'memory-ephemeral',
      warning: 'APP_SECRET fell back to an ephemeral in-memory value for local development only.',
    };
  }
}

const secretInfo = resolveAppSecret();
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
  port: resolveServerPort(process.env.PORT),
  appName: 'Universal AI Content Studio',
  appUrl: (process.env.APP_URL || '').replace(/\/+$/, ''),
  appSecret: secretInfo.secret,
  appSecretSource: secretInfo.source,
  appSecretEphemeral: secretInfo.ephemeral,
  appSecretWarning: secretInfo.warning,
  adminEmail: (process.env.ADMIN_EMAIL || '').trim().toLowerCase(),
  adminPasscode: (process.env.ADMIN_PASSCODE || '').trim(),
  adminBootstrapToken: (process.env.ADMIN_BOOTSTRAP_TOKEN || '').trim(),
  allowPrivateOllamaUrl: process.env.ALLOW_PRIVATE_OLLAMA_URL === 'true',
  simulationMode: process.env.SIMULATION_MODE
    ? process.env.SIMULATION_MODE.trim().toLowerCase() !== 'false'
    : true,
  automationEnabled: process.env.AUTOMATION_ENABLED
    ? process.env.AUTOMATION_ENABLED.trim().toLowerCase() === 'true'
    : Boolean(process.env.K_SERVICE || process.env.CLOUD_RUN_JOB || process.env.K_REVISION),
  isProduction: isProductionRuntime(),
  isCloudRun: Boolean(process.env.K_SERVICE || process.env.CLOUD_RUN_JOB || process.env.K_REVISION),
  firestoreDatabaseId: (
    process.env.FIRESTORE_DATABASE_ID ||
    firebaseConfig.firestoreDatabaseId ||
    ''
  ).trim(),
  dataBackend: (() => {
    const raw = (process.env.DATA_BACKEND || 'sqlite').trim().toLowerCase();
    return raw === 'dual' || raw === 'firestore' ? raw : 'sqlite';
  })() as 'sqlite' | 'dual' | 'firestore',
  firebaseStorageBucket: (
    process.env.FIREBASE_STORAGE_BUCKET ||
    firebaseConfig.storageBucket ||
    ''
  ).trim(),
  migrationBatchSize: Math.min(400, Math.max(10, Math.floor(Number(process.env.MIGRATION_BATCH_SIZE || 250) || 250))),
  migrationDryRun: process.env.MIGRATION_DRY_RUN
    ? process.env.MIGRATION_DRY_RUN.trim().toLowerCase() !== 'false'
    : true,
  freeTierOnly: process.env.GEMINI_FREE_TIER_ONLY
    ? process.env.GEMINI_FREE_TIER_ONLY.trim().toLowerCase() !== 'false'
    : process.env.FREE_TIER_ONLY
      ? process.env.FREE_TIER_ONLY.trim().toLowerCase() !== 'false'
      : true,
  geminiFreeTierOnly: process.env.GEMINI_FREE_TIER_ONLY
    ? process.env.GEMINI_FREE_TIER_ONLY.trim().toLowerCase() !== 'false'
    : process.env.FREE_TIER_ONLY
      ? process.env.FREE_TIER_ONLY.trim().toLowerCase() !== 'false'
      : true,
  geminiDailyRequestLimit: Math.max(0, Math.floor(Number(process.env.GEMINI_DAILY_REQUEST_LIMIT || 0) || 0)),
  geminiTimeoutMs: Math.min(240000, Math.max(5000, Math.floor(Number(process.env.GEMINI_TIMEOUT_MS || 45000) || 45000))),
  geminiMaxRetries: Math.min(5, Math.max(0, Math.floor(Number(process.env.GEMINI_MAX_RETRIES ?? 2)))),
  geminiEmbeddingModel: (process.env.GEMINI_EMBEDDING_MODEL || 'gemini-embedding-2').trim(),
  geminiEmbeddingDimensions: Math.max(0, Math.floor(Number(process.env.GEMINI_EMBEDDING_DIMENSIONS || 0) || 0)),
  enableLegacyOllama: process.env.ENABLE_LEGACY_OLLAMA
    ? process.env.ENABLE_LEGACY_OLLAMA.trim().toLowerCase() === 'true'
    : !isProductionRuntime(),
  renderWorkers: Math.max(1, Number(process.env.RENDER_WORKERS || 1) || 1),
  timezone: process.env.TIMEZONE || 'Asia/Kolkata',
  dailyReportCron: '0 10 * * *',
  dailyReportHour: 10,
  dailyReportMinute: 0,
  dailyReportTimezone: 'Asia/Kolkata',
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
  // Daily Email Reporting (10:00 AM IST / Asia/Kolkata)
  smtpHost: (process.env.SMTP_HOST || '').trim(),
  smtpPort: Math.max(1, Number(process.env.SMTP_PORT || 587) || 587),
  smtpSecure: process.env.SMTP_SECURE === 'true',
  smtpRequireTls: isProductionRuntime()
    ? true
    : process.env.SMTP_REQUIRE_TLS
      ? process.env.SMTP_REQUIRE_TLS.trim().toLowerCase() !== 'false'
      : true,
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

export function validateProductionConfig(env: NodeJS.ProcessEnv = process.env): void {
  if (!isProductionRuntime(env)) return;
  resolveAppSecret({ env, isProduction: true });
}

function normalizeOrigin(raw: string): string {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.origin;
  } catch {
    return '';
  }
}

export function getAllowedCorsOrigins(): string[] {
  const defaults = [
    'http://localhost:3000',
    'http://127.0.0.1:3000',
    'http://localhost:5173',
    'http://127.0.0.1:5173',
    'https://universal-ai-content-studio.ai.studio',
  ];
  const rawList = [...defaults, config.appUrl, ...config.corsOrigins];
  const normalized = rawList.map(normalizeOrigin).filter(Boolean);
  return Array.from(new Set(normalized));
}

export function isAllowedAppOrigin(origin: string): boolean {
  if (!origin) return false;
  const normalized = normalizeOrigin(origin);
  if (!normalized) return false;
  return getAllowedCorsOrigins().includes(normalized);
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

  const parsed = validateExternalUrlSync(trimmed, {
    allowLoopback: !config.isProduction || config.allowPrivateOllamaUrl,
    allowPrivate: config.allowPrivateOllamaUrl,
    label: 'Ollama URL',
  });
  let cleanPath = parsed.pathname.replace(/\/+$/, '');
  cleanPath = cleanPath.replace(/\/(api\/(tags|chat|generate|version|show|pull)|api|v1\/chat\/completions|v1)$/i, '');
  return `${parsed.protocol}//${parsed.host}${cleanPath}`;
}

