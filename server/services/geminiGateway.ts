import crypto from 'node:crypto';
import { GoogleGenAI } from '@google/genai';
import type Database from 'better-sqlite3';
import { config, redactSecrets } from '../config.ts';
import { asDbClient, type DbClient } from '../db/client.ts';
import { nowIso, recordUsageEntry } from '../db.ts';

export const FREE_TIER_GEMINI_MODELS = [
  'gemini-4-hydrogen',
  'gemini-helium',
  'gemini-3.5-flash-lite',
  'gemini-3.5-flash',
  'gemini-3.6-flash',
  'gemini-3.1-flash-lite',
] as const;

export const PAID_ONLY_GEMINI_MODELS = new Set([
  'gemini-4-carbon',
  'gemini-4-neon',
  'gemini-4-argon',
  'gemini-3-pro-image',
  'gemini-nano-banana-2.1',
  'gemini-nano-banana-3',
  'gemini-3.1-flash-lite-image',
  'gemini-omni-1.2-flash',
  'genie-4',
  'lyria-4',
  'lyria-3.5',
  'lyria-3-clip-preview',
  'lyria-3-pro-preview',
]);

export class GeminiGatewayError extends Error {
  status: number;
  code: string;
  retryable: boolean;
  retryAfterMs?: number;

  constructor(
    message: string,
    status = 502,
    code = 'GEMINI_ERROR',
    retryable = false,
    retryAfterMs?: number,
  ) {
    super(redactSecrets(message));
    this.status = status;
    this.code = code;
    this.retryable = retryable;
    if (typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
      this.retryAfterMs = retryAfterMs;
    }
  }
}

export interface GeminiUsageMetadata {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface GeminiQuotaStatus {
  enabled: boolean;
  limit: number;
  used_today: number;
  remaining: number | null;
  exhausted: boolean;
  resets_at: string;
  free_tier_only: boolean;
  api_key_configured: boolean;
  default_model: string;
  agent_model: string;
  embedding_model: string;
  tts_model: string;
  transcribe_model: string;
  timeout_ms: number;
  max_retries: number;
  legacy_ollama_enabled: boolean;
}

let boundUsageDb: Database.Database | null = null;
let cachedDefaultClient: GoogleGenAI | null = null;
let cachedDefaultClientKey = '';
let cachedAudioClient: GoogleGenAI | null = null;
let cachedAudioClientKey = '';

const RECENT_REQUEST_IDS_MAX = 2000;
const recentCountedRequestIds = new Set<string>();

export function bindGeminiUsageDatabase(db: Database.Database | null): void {
  boundUsageDb = db;
}

export function getBoundGeminiUsageDatabase(): Database.Database | null {
  if (boundUsageDb && boundUsageDb.open) return boundUsageDb;
  return null;
}

export function resetGeminiGatewayState(): void {
  cachedDefaultClient = null;
  cachedDefaultClientKey = '';
  cachedAudioClient = null;
  cachedAudioClientKey = '';
  recentCountedRequestIds.clear();
}

export function createGeminiRequestId(prefix = 'gem'): string {
  return `${prefix}-${crypto.randomUUID()}`;
}

export function getDefaultGeminiModel(): string {
  const configured = (config.geminiModel || config.geminiAgentModel || 'gemini-4-hydrogen')
    .trim()
    .replace(/^models\//, '');
  if (isDeprecatedGeminiModel(configured)) return 'gemini-4-hydrogen';
  if (isServerFreeTierEnforced() && isPaidOnlyGeminiModel(configured)) return 'gemini-4-hydrogen';
  return configured || 'gemini-4-hydrogen';
}

export function getDefaultGeminiAgentModel(): string {
  const configured = (config.geminiAgentModel || config.geminiModel || 'gemini-4-hydrogen')
    .trim()
    .replace(/^models\//, '');
  if (isDeprecatedGeminiModel(configured)) return 'gemini-4-hydrogen';
  if (isServerFreeTierEnforced() && isPaidOnlyGeminiModel(configured)) return 'gemini-4-hydrogen';
  return configured || 'gemini-4-hydrogen';
}

export function getDefaultGeminiEmbeddingModel(): string {
  const configured = (config.geminiEmbeddingModel || 'gemini-embedding-2').trim().replace(/^models\//, '');
  return configured || 'gemini-embedding-2';
}

export function getDefaultGeminiTtsModel(): string {
  const configured = (config.geminiTtsModel || 'gemini-3.8-flash-lite-tts').trim().replace(/^models\//, '');
  return configured || 'gemini-3.8-flash-lite-tts';
}

export function getDefaultGeminiTranscribeModel(): string {
  const configured = (config.geminiTranscribeModel || 'gemini-3.5-transcribe').trim().replace(/^models\//, '');
  if (/^(gemini-1\.|gemini-2\.0|gemini-2\.5-flash$)/i.test(configured)) {
    return 'gemini-3.5-transcribe';
  }
  return configured || 'gemini-3.5-transcribe';
}

export function isServerFreeTierEnforced(env: NodeJS.ProcessEnv = process.env): boolean {
  if (typeof env.GEMINI_FREE_TIER_ONLY === 'string' && env.GEMINI_FREE_TIER_ONLY.trim() !== '') {
    return env.GEMINI_FREE_TIER_ONLY.trim().toLowerCase() !== 'false';
  }
  if (typeof env.FREE_TIER_ONLY === 'string' && env.FREE_TIER_ONLY.trim() !== '') {
    return env.FREE_TIER_ONLY.trim().toLowerCase() !== 'false';
  }
  return Boolean(config.geminiFreeTierOnly);
}

export function isGeminiFreeTierOnly(userPreference?: boolean): boolean {
  // Strictest rule wins: if server enforces free tier, caller/user setting cannot silently bypass it.
  if (isServerFreeTierEnforced()) return true;
  if (typeof userPreference === 'boolean') return userPreference;
  return true;
}

export function getEffectiveGeminiDailyLimit(env: NodeJS.ProcessEnv = process.env): number {
  if (typeof env.GEMINI_DAILY_REQUEST_LIMIT === 'string' && env.GEMINI_DAILY_REQUEST_LIMIT.trim() !== '') {
    const parsed = Number(env.GEMINI_DAILY_REQUEST_LIMIT.trim());
    if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed);
    return 0;
  }
  return Math.max(0, Math.floor(Number(config.geminiDailyRequestLimit) || 0));
}

export function getEffectiveGeminiTimeoutMs(override?: number): number {
  const base = override && Number.isFinite(override) ? override : config.geminiTimeoutMs || 45000;
  return Math.min(240000, Math.max(1000, Math.floor(base)));
}

export function getEffectiveGeminiMaxRetries(override?: number): number {
  const base =
    typeof override === 'number' && Number.isFinite(override) ? override : config.geminiMaxRetries ?? 2;
  return Math.min(5, Math.max(0, Math.floor(base)));
}

export function isPaidOnlyGeminiModel(modelId: string): boolean {
  const clean = String(modelId || '').trim().replace(/^models\//, '').toLowerCase();
  if (!clean) return false;
  if (PAID_ONLY_GEMINI_MODELS.has(clean)) return true;
  return /^(gemini-4-(carbon|neon|argon)|veo-|lyria-|genie-|gemini-omni-|gemini-nano-banana-|.*-pro-image)/.test(
    clean,
  );
}

export function isDeprecatedGeminiModel(modelId: string): boolean {
  const clean = String(modelId || '').trim().replace(/^models\//, '').toLowerCase();
  if (!clean) return false;
  return /^(gemini-1\.|gemini-2\.0|gemini-pro$)/.test(clean);
}

export function assertGeminiModelAllowed(
  modelId: string,
  options?: { freeTierOnly?: boolean },
): string {
  const clean = String(modelId || '').trim().replace(/^models\//, '');
  if (!clean) {
    throw new GeminiGatewayError(
      'GEMINI_MODEL is not configured. Set GEMINI_MODEL in server environment variables or choose a free-tier model.',
      422,
      'MISSING_GEMINI_MODEL',
      false,
    );
  }
  if (isDeprecatedGeminiModel(clean)) {
    throw new GeminiGatewayError(
      `Gemini model "${clean}" is deprecated and blocked. Use a supported model such as "${getDefaultGeminiModel()}".`,
      400,
      'DEPRECATED_MODEL_BLOCKED',
      false,
    );
  }
  const enforceFreeTier = isGeminiFreeTierOnly(options?.freeTierOnly);
  if (enforceFreeTier && isPaidOnlyGeminiModel(clean)) {
    throw new GeminiGatewayError(
      `Model "${clean}" requires a paid Gemini API billing tier and is blocked while GEMINI_FREE_TIER_ONLY is active.`,
      403,
      'PAID_MODEL_BLOCKED',
      false,
    );
  }
  return clean;
}

export function buildCentralGeminiFallbackChain(
  primaryModel: string,
  freeTierOnly = true,
): string[] {
  const enforceFreeTier = isGeminiFreeTierOnly(freeTierOnly);
  const seen = new Set<string>();
  const rawList = [
    primaryModel,
    config.geminiModel,
    config.geminiAgentModel,
    ...FREE_TIER_GEMINI_MODELS,
  ];
  const out: string[] = [];
  for (const candidate of rawList) {
    const clean = String(candidate || '').trim().replace(/^models\//, '');
    if (!clean || seen.has(clean)) continue;
    if (isDeprecatedGeminiModel(clean)) continue;
    if (enforceFreeTier && isPaidOnlyGeminiModel(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

export function getGeminiClient(apiKeyOverride?: string): GoogleGenAI | null {
  const key = (apiKeyOverride ?? config.geminiApiKey ?? '').trim();
  if (!key) return null;
  if (cachedDefaultClient && cachedDefaultClientKey === key) {
    return cachedDefaultClient;
  }
  const client = new GoogleGenAI({
    apiKey: key,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
  if (apiKeyOverride === undefined) {
    cachedDefaultClient = client;
    cachedDefaultClientKey = key;
  }
  return client;
}

export function getGeminiAudioClient(apiKeyOverride?: string): GoogleGenAI | null {
  const key = (apiKeyOverride ?? config.geminiApiKey ?? '').trim();
  if (!key) return null;
  if (cachedAudioClient && cachedAudioClientKey === key) {
    return cachedAudioClient;
  }
  const client = new GoogleGenAI({
    apiKey: key,
    apiVersion: 'v1beta',
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
  if (apiKeyOverride === undefined) {
    cachedAudioClient = client;
    cachedAudioClientKey = key;
  }
  return client;
}

export function getStartOfUtcDayIso(now: Date = new Date()): string {
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 0, 0, 0));
  return start.toISOString();
}

export function getNextUtcDayResetIso(now: Date = new Date()): string {
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0, 0));
  return next.toISOString();
}

export function buildGeminiUsageCountSql(dialect: 'sqlite' | 'postgres'): string {
  const countedPredicate =
    dialect === 'postgres'
      ? `COALESCE(metadata_json::jsonb ->> 'counted_request', '1') IN ('1', 'true')`
      : `COALESCE(CAST(json_extract(metadata_json, '$.counted_request') AS INTEGER), 1) = 1`;
  return `SELECT COUNT(*) AS cnt
         FROM usage_ledger
         WHERE provider = 'gemini'
           AND created_at >= ?
           AND status IN ('ok', 'rate_limited')
           AND ${countedPredicate}`;
}

export function buildGeminiRequestIdExistsSql(dialect: 'sqlite' | 'postgres'): string {
  const requestIdExpr =
    dialect === 'postgres'
      ? `metadata_json::jsonb ->> 'request_id'`
      : `json_extract(metadata_json, '$.request_id')`;
  const countedPredicate =
    dialect === 'postgres'
      ? `COALESCE(metadata_json::jsonb ->> 'counted_request', '1') IN ('1', 'true')`
      : `COALESCE(CAST(json_extract(metadata_json, '$.counted_request') AS INTEGER), 1) = 1`;
  return `SELECT 1 AS hit FROM usage_ledger
         WHERE provider = 'gemini'
           AND ${requestIdExpr} = ?
           AND ${countedPredicate}
         LIMIT 1`;
}

export function countGeminiRequestsToday(
  db: Database.Database | null = getBoundGeminiUsageDatabase(),
  now: Date = new Date(),
): number {
  if (!db || !db.open) return 0;
  try {
    const startIso = getStartOfUtcDayIso(now);
    const row = db
      .prepare(buildGeminiUsageCountSql('sqlite'))
      .get(startIso) as { cnt?: number } | undefined;
    return Math.max(0, Number(row?.cnt || 0));
  } catch {
    return 0;
  }
}

export async function countGeminiRequestsTodayAsync(
  dbOrClient: Database.Database | DbClient | null = getBoundGeminiUsageDatabase(),
  now: Date = new Date(),
): Promise<number> {
  if (!dbOrClient) return 0;
  if (!('dialect' in dbOrClient) && !dbOrClient.open) return 0;
  const client = asDbClient(dbOrClient);
  try {
    const startIso = getStartOfUtcDayIso(now);
    const row = await client.get<{ cnt?: number | string }>(
      buildGeminiUsageCountSql(client.dialect),
      [startIso],
    );
    return Math.max(0, Number(row?.cnt || 0));
  } catch {
    return 0;
  }
}

function buildGeminiQuotaStatus(usedToday: number, now: Date): GeminiQuotaStatus {
  const limit = getEffectiveGeminiDailyLimit();
  const enabled = limit > 0;
  const remaining = enabled ? Math.max(0, limit - usedToday) : null;
  const exhausted = enabled && usedToday >= limit;
  return {
    enabled,
    limit,
    used_today: usedToday,
    remaining,
    exhausted,
    resets_at: getNextUtcDayResetIso(now),
    free_tier_only: isServerFreeTierEnforced(),
    api_key_configured: Boolean((config.geminiApiKey || '').trim()),
    default_model: getDefaultGeminiModel(),
    agent_model: getDefaultGeminiAgentModel(),
    embedding_model: getDefaultGeminiEmbeddingModel(),
    tts_model: getDefaultGeminiTtsModel(),
    transcribe_model: getDefaultGeminiTranscribeModel(),
    timeout_ms: getEffectiveGeminiTimeoutMs(),
    max_retries: getEffectiveGeminiMaxRetries(),
    legacy_ollama_enabled: Boolean(config.enableLegacyOllama),
  };
}

export function getGeminiQuotaStatus(
  db: Database.Database | null = getBoundGeminiUsageDatabase(),
  now: Date = new Date(),
): GeminiQuotaStatus {
  return buildGeminiQuotaStatus(countGeminiRequestsToday(db, now), now);
}

export async function getGeminiQuotaStatusAsync(
  dbOrClient: Database.Database | DbClient | null = getBoundGeminiUsageDatabase(),
  now: Date = new Date(),
): Promise<GeminiQuotaStatus> {
  return buildGeminiQuotaStatus(await countGeminiRequestsTodayAsync(dbOrClient, now), now);
}

export function assertGeminiQuotaAvailable(
  db: Database.Database | null = getBoundGeminiUsageDatabase(),
  options?: { now?: Date },
): void {
  const status = getGeminiQuotaStatus(db, options?.now);
  if (status.exhausted) {
    throw new GeminiGatewayError(
      `Daily Gemini API request quota exhausted (${status.used_today}/${status.limit}). Resets at ${status.resets_at}.`,
      429,
      'DAILY_QUOTA_EXCEEDED',
      false,
    );
  }
}

export async function assertGeminiQuotaAvailableAsync(
  dbOrClient: Database.Database | DbClient | null = getBoundGeminiUsageDatabase(),
  options?: { now?: Date },
): Promise<void> {
  const status = await getGeminiQuotaStatusAsync(dbOrClient, options?.now);
  if (status.exhausted) {
    throw new GeminiGatewayError(
      `Daily Gemini API request quota exhausted (${status.used_today}/${status.limit}). Resets at ${status.resets_at}.`,
      429,
      'DAILY_QUOTA_EXCEEDED',
      false,
    );
  }
}

function rememberRequestId(requestId: string): boolean {
  if (!requestId) return true;
  if (recentCountedRequestIds.has(requestId)) return false;
  if (recentCountedRequestIds.size >= RECENT_REQUEST_IDS_MAX) {
    const oldest = recentCountedRequestIds.values().next().value;
    if (oldest) recentCountedRequestIds.delete(oldest);
  }
  recentCountedRequestIds.add(requestId);
  return true;
}

function isRequestIdAlreadyRecorded(db: Database.Database, requestId: string): boolean {
  try {
    const row = db
      .prepare(buildGeminiRequestIdExistsSql('sqlite'))
      .get(requestId) as { hit?: number } | undefined;
    return Boolean(row?.hit);
  } catch {
    return false;
  }
}

export async function isRequestIdAlreadyRecordedAsync(
  dbOrClient: Database.Database | DbClient,
  requestId: string,
): Promise<boolean> {
  if (!('dialect' in dbOrClient) && !dbOrClient.open) return false;
  const client = asDbClient(dbOrClient);
  try {
    const row = await client.get<{ hit?: number | string }>(
      buildGeminiRequestIdExistsSql(client.dialect),
      [requestId],
    );
    return Boolean(row?.hit);
  } catch {
    return false;
  }
}

export function recordGeminiUsage(params: {
  db?: Database.Database | null;
  ownerUid?: string;
  tenantId?: string;
  channelId?: number | null;
  model: string;
  operation: string;
  requestId?: string;
  countedRequest?: boolean;
  inputTokens?: number;
  outputTokens?: number;
  audioSeconds?: number;
  videoSeconds?: number;
  latencyMs?: number;
  units?: number;
  status?: 'ok' | 'error' | 'rate_limited' | 'timeout' | 'blocked';
  metadata?: Record<string, unknown>;
}): boolean {
  const db = params.db ?? getBoundGeminiUsageDatabase();
  if (!db || !db.open) return false;
  const reqId = (params.requestId || '').trim();
  let shouldCount = params.countedRequest !== false && params.status !== 'error' && params.status !== 'blocked';

  if (shouldCount && reqId) {
    if (recentCountedRequestIds.has(reqId) || isRequestIdAlreadyRecorded(db, reqId)) {
      shouldCount = false;
    } else {
      rememberRequestId(reqId);
    }
  }

  recordUsageEntry(db, {
    ownerUid: params.ownerUid || 'system',
    tenantId: params.tenantId,
    channelId: params.channelId ?? null,
    provider: 'gemini',
    model: params.model,
    operation: params.operation,
    inputTokens: params.inputTokens || 0,
    outputTokens: params.outputTokens || 0,
    audioSeconds: params.audioSeconds || 0,
    videoSeconds: params.videoSeconds || 0,
    latencyMs: params.latencyMs || 0,
    estimatedCostUsd: 0,
    units: params.units ?? 1,
    status: params.status || 'ok',
    metadata: {
      ...(params.metadata || {}),
      ...(reqId ? { request_id: reqId } : {}),
      counted_request: shouldCount ? 1 : 0,
      free_tier_only: isServerFreeTierEnforced(),
    },
  });
  return shouldCount;
}

export function extractGeminiUsageMetadata(response: unknown): GeminiUsageMetadata {
  const obj = (response && typeof response === 'object' ? response : {}) as Record<string, unknown>;
  const meta = (obj.usageMetadata ?? obj.usage ?? {}) as Record<string, unknown>;
  const inputTokens = Number(meta.promptTokenCount ?? meta.input_tokens ?? meta.prompt_tokens ?? 0) || 0;
  const outputTokens =
    Number(meta.candidatesTokenCount ?? meta.output_tokens ?? meta.completion_tokens ?? 0) || 0;
  const totalTokens = Number(meta.totalTokenCount ?? meta.total_tokens ?? 0) || inputTokens + outputTokens;
  return {
    inputTokens: Math.max(0, Math.round(inputTokens)),
    outputTokens: Math.max(0, Math.round(outputTokens)),
    totalTokens: Math.max(0, Math.round(totalTokens)),
  };
}

export function parseRetryAfterMs(err: unknown, nowMs: number = Date.now()): number | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const obj = err as Record<string, unknown>;

  const readHeader = (headersLike: unknown): string | null => {
    if (!headersLike || typeof headersLike !== 'object') return null;
    if (typeof (headersLike as Headers).get === 'function') {
      return (headersLike as Headers).get('retry-after') || (headersLike as Headers).get('Retry-After');
    }
    const rec = headersLike as Record<string, unknown>;
    for (const [k, v] of Object.entries(rec)) {
      if (k.toLowerCase() === 'retry-after' && v !== undefined && v !== null) {
        return String(v);
      }
    }
    return null;
  };

  const resp = obj.response && typeof obj.response === 'object' ? (obj.response as Record<string, unknown>) : null;
  const rawHeader =
    readHeader(obj.headers) ?? readHeader(resp?.headers) ?? (typeof obj.retryAfter === 'string' || typeof obj.retryAfter === 'number' ? String(obj.retryAfter) : null);

  if (rawHeader) {
    const trimmed = rawHeader.trim();
    const numericSec = Number(trimmed);
    if (Number.isFinite(numericSec) && numericSec >= 0) {
      return Math.min(30_000, Math.max(50, Math.round(numericSec * 1000)));
    }
    const dateMs = Date.parse(trimmed);
    if (Number.isFinite(dateMs)) {
      const delta = dateMs - nowMs;
      return Math.min(30_000, Math.max(50, delta));
    }
  }

  // Google RPC RetryInfo format inside message or details (e.g. "retryDelay": "4.2s")
  const msg = typeof obj.message === 'string' ? obj.message : '';
  const match = msg.match(/retryDelay["']?\s*[:=]\s*["']?(\d+(?:\.\d+)?)s/i);
  if (match?.[1]) {
    const sec = Number(match[1]);
    if (Number.isFinite(sec) && sec >= 0) {
      return Math.min(30_000, Math.max(50, Math.round(sec * 1000)));
    }
  }
  return undefined;
}

export function computeBackoffDelayMs(params: {
  attempt: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  retryAfterMs?: number;
  randomFn?: () => number;
}): number {
  const maxDelay = Math.max(100, params.maxDelayMs ?? 15_000);
  if (typeof params.retryAfterMs === 'number' && Number.isFinite(params.retryAfterMs) && params.retryAfterMs > 0) {
    return Math.min(maxDelay, Math.max(50, Math.round(params.retryAfterMs)));
  }
  const base = Math.max(50, params.baseDelayMs ?? 500);
  const exp = Math.min(maxDelay, base * Math.pow(2, Math.max(0, params.attempt - 1)));
  const rand = (params.randomFn ?? Math.random)();
  const jitterFactor = 0.75 + Math.max(0, Math.min(1, rand)) * 0.5;
  return Math.min(maxDelay, Math.max(50, Math.round(exp * jitterFactor)));
}

export function classifyGeminiApiError(err: unknown, modelId = ''): GeminiGatewayError {
  if (err instanceof GeminiGatewayError) return err;
  const raw = err instanceof Error ? err.message : String(err);
  const msg = redactSecrets(raw);
  const retryAfterMs = parseRetryAfterMs(err);
  const statusHint = Number(
    (err as { status?: number; statusCode?: number })?.status ??
      (err as { statusCode?: number })?.statusCode ??
      0,
  );

  if (/401|403|PERMISSION_DENIED|API_KEY_INVALID|invalid api key/i.test(msg) || statusHint === 401 || statusHint === 403) {
    return new GeminiGatewayError(
      'Gemini API key was rejected (401/403). Verify GEMINI_API_KEY in server environment secrets.',
      403,
      'INVALID_API_KEY',
      false,
    );
  }
  if (/429|RESOURCE_EXHAUSTED|quota|rate limit/i.test(msg) || statusHint === 429) {
    return new GeminiGatewayError(
      'Gemini API rate limit or quota exceeded (429). Please retry shortly.',
      429,
      'RATE_LIMITED',
      true,
      retryAfterMs,
    );
  }
  if (/404|NOT_FOUND|not found|is not supported/i.test(msg) || statusHint === 404) {
    return new GeminiGatewayError(
      `Gemini model "${modelId || 'unknown'}" is unavailable for this API key.`,
      400,
      'UNSUPPORTED_MODEL',
      false,
    );
  }
  if (/abort|timed out|timeout|ETIMEDOUT/i.test(msg) || statusHint === 504) {
    return new GeminiGatewayError(
      `Gemini request timed out${modelId ? ` using model "${modelId}"` : ''}.`,
      504,
      'TIMEOUT',
      true,
    );
  }
  if (/ECONNRESET|ENOTFOUND|EAI_AGAIN|fetch failed|network/i.test(msg) || statusHint === 503 || statusHint === 502) {
    return new GeminiGatewayError(
      `Gemini temporary service interruption: ${msg.slice(0, 220)}`,
      503,
      'PROVIDER_OUTAGE',
      true,
      retryAfterMs,
    );
  }
  return new GeminiGatewayError(
    `Gemini error: ${msg.slice(0, 280)}`,
    statusHint >= 400 && statusHint < 600 ? statusHint : 502,
    'PROVIDER_ERROR',
    true,
    retryAfterMs,
  );
}

async function runWithTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new GeminiGatewayError(message, 504, 'TIMEOUT', true));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function withGeminiRetry<T>(
  operation: string,
  fn: (attempt: number) => Promise<T>,
  options?: {
    model?: string;
    timeoutMs?: number;
    maxRetries?: number;
    baseDelayMs?: number;
    maxDelayMs?: number;
    signal?: AbortSignal;
    sleepFn?: (ms: number) => Promise<void>;
    randomFn?: () => number;
    onRetry?: (info: { attempt: number; maxAttempts: number; delayMs: number; error: GeminiGatewayError }) => void;
  },
): Promise<{ result: T; attempts: number; latencyMs: number }> {
  const maxRetries = getEffectiveGeminiMaxRetries(options?.maxRetries);
  const maxAttempts = maxRetries + 1;
  const timeoutMs = getEffectiveGeminiTimeoutMs(options?.timeoutMs);
  const sleep = options?.sleepFn ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const startedAll = Date.now();
  let lastError: GeminiGatewayError | null = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (options?.signal?.aborted) {
      throw Object.assign(new Error('Generation stopped by user.'), { name: 'AbortError', status: 499 });
    }
    try {
      const result = await runWithTimeout(
        fn(attempt),
        timeoutMs,
        `Gemini ${operation} timed out after ${timeoutMs}ms${options?.model ? ` (${options.model})` : ''}.`,
      );
      return {
        result,
        attempts: attempt,
        latencyMs: Math.max(1, Date.now() - startedAll),
      };
    } catch (err) {
      if (options?.signal?.aborted || (err as { name?: string })?.name === 'AbortError') {
        throw err;
      }
      const classified = classifyGeminiApiError(err, options?.model);
      lastError = classified;
      if (!classified.retryable || attempt >= maxAttempts) {
        throw classified;
      }
      const delayMs = computeBackoffDelayMs({
        attempt,
        baseDelayMs: options?.baseDelayMs,
        maxDelayMs: options?.maxDelayMs,
        retryAfterMs: classified.retryAfterMs,
        randomFn: options?.randomFn,
      });
      options?.onRetry?.({ attempt, maxAttempts, delayMs, error: classified });
      await sleep(delayMs);
    }
  }
  throw lastError || new GeminiGatewayError(`Gemini ${operation} failed.`, 502, 'PROVIDER_ERROR', false);
}

export async function checkGeminiConnectivity(options?: {
  db?: Database.Database | null;
  clientOverride?: Pick<GoogleGenAI, 'models'> | null;
  timeoutMs?: number;
}): Promise<{
  ok: boolean;
  status: 'connected' | 'missing_key' | 'quota_exhausted' | 'error';
  models_sample: string[];
  latency_ms: number | null;
  error: string | null;
  quota: GeminiQuotaStatus;
}> {
  const quota = getGeminiQuotaStatus(options?.db);
  const client = options?.clientOverride !== undefined ? options.clientOverride : getGeminiClient();
  if (!client) {
    return {
      ok: false,
      status: 'missing_key',
      models_sample: [],
      latency_ms: null,
      error: 'GEMINI_API_KEY is not configured in server environment secrets.',
      quota,
    };
  }
  if (quota.exhausted) {
    return {
      ok: false,
      status: 'quota_exhausted',
      models_sample: [],
      latency_ms: null,
      error: `Daily Gemini quota exhausted (${quota.used_today}/${quota.limit}).`,
      quota,
    };
  }
  try {
    const { result: models, latencyMs } = await withGeminiRetry(
      'connectivity_check',
      async () => {
        const pager = await client.models.list();
        const out: string[] = [];
        for await (const m of pager) {
          const clean = String(m.name || '').replace(/^models\//, '').trim();
          if (!clean || isDeprecatedGeminiModel(clean)) continue;
          if (isServerFreeTierEnforced() && isPaidOnlyGeminiModel(clean)) continue;
          out.push(clean);
          if (out.length >= 12) break;
        }
        return out;
      },
      {
        timeoutMs: options?.timeoutMs ?? 12000,
        maxRetries: 1,
      },
    );
    return {
      ok: true,
      status: 'connected',
      models_sample: models,
      latency_ms: latencyMs,
      error: null,
      quota,
    };
  } catch (err) {
    const classified = classifyGeminiApiError(err);
    return {
      ok: false,
      status: 'error',
      models_sample: [],
      latency_ms: null,
      error: classified.message,
      quota,
    };
  }
}

// --- Stage 3C: Free-Tier RPM Limiter, SHA-256 Prompt Cache & Quota Pause State ---

const rpmWindowTimestamps: number[] = [];
const RESPONSE_CACHE_MAX = 200;
const responseCache = new Map<string, { value: unknown; expiresAt: number }>();

let quotaPausedUntilMs = 0;
let quotaPauseReason = '';

export function getConfiguredGeminiRpmLimit(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.GEMINI_RPM_LIMIT;
  if (raw === undefined || raw.trim() === '') return 12; // conservative free-tier default
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return 12;
  return Math.floor(parsed);
}

export function assertGeminiRpmAvailable(options?: { nowMs?: number; limit?: number }): void {
  const limit = options?.limit ?? getConfiguredGeminiRpmLimit();
  if (limit <= 0) return;
  const nowMs = options?.nowMs ?? Date.now();
  const cutoff = nowMs - 60_000;
  while (rpmWindowTimestamps.length > 0 && rpmWindowTimestamps[0] <= cutoff) {
    rpmWindowTimestamps.shift();
  }
  if (rpmWindowTimestamps.length >= limit) {
    const waitMs = Math.max(1000, rpmWindowTimestamps[0] + 60_000 - nowMs);
    throw new GeminiGatewayError(
      `Gemini free-tier RPM throttle reached (${limit} req/min). Retry after ${Math.ceil(waitMs / 1000)}s.`,
      429,
      'RPM_LIMIT_REACHED',
      true,
      waitMs,
    );
  }
  rpmWindowTimestamps.push(nowMs);
}

export function resetGeminiRpmAndCacheForTests(): void {
  rpmWindowTimestamps.length = 0;
  responseCache.clear();
  quotaPausedUntilMs = 0;
  quotaPauseReason = '';
}

export function computeGeminiCacheKey(model: string, prompt: string, extra?: string): string {
  return crypto
    .createHash('sha256')
    .update(`${String(model || '').trim()}::${String(extra || '')}::${String(prompt || '')}`)
    .digest('hex');
}

export function getCachedGeminiResponse<T>(key: string, nowMs: number = Date.now()): T | undefined {
  const entry = responseCache.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt <= nowMs) {
    responseCache.delete(key);
    return undefined;
  }
  // Refresh LRU order
  responseCache.delete(key);
  responseCache.set(key, entry);
  return entry.value as T;
}

export function setCachedGeminiResponse<T>(key: string, value: T, ttlMs = 15 * 60_000, nowMs: number = Date.now()): void {
  if (responseCache.size >= RESPONSE_CACHE_MAX) {
    const oldestKey = responseCache.keys().next().value;
    if (oldestKey) responseCache.delete(oldestKey);
  }
  responseCache.set(key, { value, expiresAt: nowMs + Math.max(1000, ttlMs) });
}

export function nextUtcMidnightIso(nowMs: number = Date.now()): string {
  const d = new Date(nowMs);
  const next = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 0, 1, 0);
  return new Date(next).toISOString();
}

export function recordGeminiQuotaExhaustion(reason = 'Daily free-tier Gemini quota exhausted.', nowMs: number = Date.now()): {
  pausedUntil: string;
  reason: string;
} {
  const pausedUntil = nextUtcMidnightIso(nowMs);
  quotaPausedUntilMs = Date.parse(pausedUntil);
  quotaPauseReason = redactSecrets(reason);
  return { pausedUntil, reason: quotaPauseReason };
}

export function getGeminiPauseState(nowMs: number = Date.now()): {
  paused: boolean;
  pausedUntil: string | null;
  reason: string | null;
} {
  if (quotaPausedUntilMs > nowMs) {
    return {
      paused: true,
      pausedUntil: new Date(quotaPausedUntilMs).toISOString(),
      reason: quotaPauseReason || 'Gemini quota temporarily exhausted.',
    };
  }
  if (quotaPausedUntilMs > 0) {
    quotaPausedUntilMs = 0;
    quotaPauseReason = '';
  }
  return { paused: false, pausedUntil: null, reason: null };
}

