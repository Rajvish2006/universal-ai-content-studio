import type Database from 'better-sqlite3';
import { config, redactSecrets, validateOllamaUrl } from '../config.ts';
import { nowIso } from '../db.ts';
import { asDbClient, type DbClient } from '../db/client.ts';
import { type DnsLookupFn, validateExternalUrlWithDns } from '../urlValidation.ts';

export { validateOllamaUrl };

export type PlatformApiStatus = 'unknown' | 'available' | 'unavailable' | 'degraded';
export type AutomationState = 'running' | 'paused' | 'stopped';

export interface ConnectivitySnapshot {
  internet_online: boolean;
  internet_latency_ms: number | null;
  youtube_api_status: PlatformApiStatus;
  youtube_latency_ms: number | null;
  instagram_api_status: PlatformApiStatus;
  instagram_latency_ms: number | null;
  ollama_online: boolean;
  ollama_url: string;
  ollama_models: string[];
  ollama_latency_ms: number | null;
  ollama_error: string | null;
  gemini_configured?: boolean;
  gemini_free_tier_only?: boolean;
  legacy_ollama_enabled?: boolean;
  checked_at: string;
  recovered_from_offline: boolean;
}

export interface RuntimeStateRow {
  id: number;
  automation_state: AutomationState;
  internet_online: number;
  youtube_api_status: PlatformApiStatus;
  instagram_api_status: PlatformApiStatus;
  ollama_online: number;
  ollama_url: string;
  ollama_models_json: string;
  last_connectivity_check_at: string | null;
  last_internet_recovery_at: string | null;
  last_daily_workflow_at: string | null;
  last_error: string | null;
  updated_at: string;
}

export interface ConnectivityProbeOptions {
  ollamaUrl?: string;
  force?: boolean;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
  onRecovered?: (snapshot: ConnectivitySnapshot) => void | Promise<void>;
}

const DEFAULT_CACHE_TTL_MS = 15_000;
let lastCachedSnapshot: ConnectivitySnapshot | null = null;
let lastCachedAtMs = 0;

export function clearConnectivityCache(): void {
  lastCachedSnapshot = null;
  lastCachedAtMs = 0;
}

export function getRuntimeState(db: Database.Database): RuntimeStateRow {
  const existing = db.prepare('SELECT * FROM system_runtime_state WHERE id = 1').get() as RuntimeStateRow | undefined;
  if (existing) return existing;
  const ts = nowIso();
  db.prepare(
    `INSERT OR IGNORE INTO system_runtime_state (
       id, automation_state, internet_online, youtube_api_status, instagram_api_status,
       ollama_online, ollama_url, ollama_models_json, updated_at
     ) VALUES (1, 'running', 0, 'unknown', 'unknown', 0, ?, '[]', ?)`,
  ).run(config.ollamaUrl || '', ts);
  return db.prepare('SELECT * FROM system_runtime_state WHERE id = 1').get() as RuntimeStateRow;
}

export function setAutomationState(db: Database.Database, state: AutomationState, note?: string | null): RuntimeStateRow {
  const ts = nowIso();
  getRuntimeState(db);
  db.prepare(
    `UPDATE system_runtime_state
     SET automation_state = ?, last_error = COALESCE(?, last_error), updated_at = ?
     WHERE id = 1`,
  ).run(state, note === undefined ? null : note, ts);
  return getRuntimeState(db);
}

async function timedProbe(
  fetchFn: typeof fetch,
  url: string,
  timeoutMs: number,
  method: 'HEAD' | 'GET' = 'HEAD',
): Promise<{ ok: boolean; status: number; latencyMs: number; json?: unknown; error?: string }> {
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(url, {
      method,
      signal: controller.signal,
      redirect: 'manual',
    });
    const latencyMs = Math.max(1, Date.now() - started);
    let json: unknown;
    if (method === 'GET' && res.ok) {
      json = await res.json().catch(() => undefined);
    }
    return { ok: true, status: res.status, latencyMs, json };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      latencyMs: Math.max(1, Date.now() - started),
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

export function normalizePlatformProbeStatus(result: { ok: boolean; status: number }): PlatformApiStatus {
  if (!result.ok) return 'unavailable';
  // Reachable API host: 2xx/3xx/400/401/403/404 all prove the HTTPS endpoint is reachable (not 5xx or offline)
  if (result.status >= 500) return 'degraded';
  return 'available';
}

export async function probeOllamaModels(
  ollamaUrl?: string,
  fetchFn: typeof fetch = fetch,
  timeoutMs = 3500,
  lookupFn?: DnsLookupFn,
): Promise<{
  online: boolean;
  url: string;
  models: string[];
  latencyMs: number | null;
  error: string | null;
}> {
  if (!config.enableLegacyOllama && !ollamaUrl) {
    return {
      online: false,
      url: '',
      models: [],
      latencyMs: null,
      error: 'Legacy Ollama is disabled in cloud/production mode (Gemini Cloud AI active).',
    };
  }
  const candidate = String(
    ollamaUrl || config.ollamaUrl || (config.isProduction || !config.enableLegacyOllama ? '' : 'http://127.0.0.1:11434'),
  ).trim();
  if (!candidate) {
    return {
      online: false,
      url: '',
      models: [],
      latencyMs: null,
      error: 'Ollama URL is not configured or invalid.',
    };
  }

  let url = '';
  try {
    url = validateOllamaUrl(candidate);
    if (!url) {
      return {
        online: false,
        url: '',
        models: [],
        latencyMs: null,
        error: 'Ollama URL is not configured or invalid.',
      };
    }
    if (lookupFn || fetchFn === globalThis.fetch) {
      await validateExternalUrlWithDns(url, {
        allowLoopback: !config.isProduction || config.allowPrivateOllamaUrl,
        allowPrivate: config.allowPrivateOllamaUrl,
        label: 'Ollama URL',
        lookupFn,
      });
    }
  } catch (err) {
    return {
      online: false,
      url: '',
      models: [],
      latencyMs: null,
      error: redactSecrets(err instanceof Error ? err.message : 'Ollama URL is blocked or invalid.'),
    };
  }

  const probe = await timedProbe(fetchFn, `${url}/api/tags`, timeoutMs, 'GET');
  if (!probe.ok) {
    return {
      online: false,
      url,
      models: [],
      latencyMs: probe.latencyMs,
      error: redactSecrets(probe.error || 'Ollama endpoint unreachable.'),
    };
  }
  if (probe.status < 200 || probe.status >= 300) {
    return {
      online: false,
      url,
      models: [],
      latencyMs: probe.latencyMs,
      error: `Ollama returned HTTP ${probe.status}.`,
    };
  }
  const payload = probe.json as { models?: Array<{ name?: string; model?: string }> } | undefined;
  const models = Array.isArray(payload?.models)
    ? Array.from(
        new Set(
          payload.models
            .map((m) => String(m?.name || m?.model || '').trim())
            .filter(Boolean),
        ),
      )
    : [];
  return {
    online: true,
    url,
    models,
    latencyMs: probe.latencyMs,
    error: null,
  };
}

/**
 * Checks connectivity across 4 distinct dimensions without conflating them:
 * 1) General internet reachability
 * 2) YouTube Data API endpoint reachability
 * 3) Instagram / Meta Graph API endpoint reachability
 * 4) Local Ollama daemon + installed model catalog
 */
export async function checkConnectivity(
  db: Database.Database | DbClient,
  options: ConnectivityProbeOptions = {},
): Promise<ConnectivitySnapshot> {
  const client = asDbClient(db);
  const nowMs = Date.now();
  if (!options.force && lastCachedSnapshot && nowMs - lastCachedAtMs < DEFAULT_CACHE_TTL_MS) {
    return lastCachedSnapshot;
  }

  const fetchFn = options.fetchFn || fetch;
  const timeoutMs = Math.max(1000, Math.min(10000, Number(options.timeoutMs) || 3500));
  const prevState = 'dialect' in db
    ? ((await client.get<RuntimeStateRow>('SELECT * FROM system_runtime_state WHERE id = 1')) || {
        id: 1,
        internet_online: 1,
        youtube_api_status: 'unknown',
        instagram_api_status: 'unknown',
        ollama_online: 0,
        ollama_url: '',
        ollama_models_json: '[]',
        automation_state: 'running' as AutomationState,
        last_connectivity_check_at: null,
        last_internet_recovery_at: null,
        last_error: null,
        updated_at: nowIso(),
      })
    : getRuntimeState(db);
  const wasOffline = prevState.internet_online === 0;
  const rawOllamaTarget =
    options.ollamaUrl ||
    prevState.ollama_url ||
    config.ollamaUrl ||
    (config.isProduction || !config.enableLegacyOllama ? '' : 'http://127.0.0.1:11434');

  const [internetProbe, youtubeProbe, instagramProbe, ollamaInfo] = await Promise.all([
    timedProbe(fetchFn, 'https://clients3.google.com/generate_204', timeoutMs, 'HEAD'),
    timedProbe(fetchFn, 'https://www.googleapis.com/discovery/v1/apis/youtube/v3/rest', timeoutMs, 'HEAD'),
    timedProbe(fetchFn, `https://graph.instagram.com/${config.metaApiVersion}/me`, timeoutMs, 'HEAD'),
    config.enableLegacyOllama || options.ollamaUrl
      ? probeOllamaModels(rawOllamaTarget, fetchFn, timeoutMs)
      : Promise.resolve({
          online: false,
          url: '',
          models: [] as string[],
          latencyMs: null,
          error: null,
        }),
  ]);

  const ytStatus = normalizePlatformProbeStatus(youtubeProbe);
  const igStatus = normalizePlatformProbeStatus(instagramProbe);
  const internetOnline = internetProbe.ok || ytStatus === 'available' || igStatus === 'available';
  const recoveredFromOffline = wasOffline && internetOnline;
  const checkedAt = nowIso();

  const snapshot: ConnectivitySnapshot = {
    internet_online: internetOnline,
    internet_latency_ms: internetProbe.ok ? internetProbe.latencyMs : null,
    youtube_api_status: internetOnline ? ytStatus : 'unavailable',
    youtube_latency_ms: youtubeProbe.ok ? youtubeProbe.latencyMs : null,
    instagram_api_status: internetOnline ? igStatus : 'unavailable',
    instagram_latency_ms: instagramProbe.ok ? instagramProbe.latencyMs : null,
    ollama_online: ollamaInfo.online,
    ollama_url: ollamaInfo.url,
    ollama_models: ollamaInfo.models,
    ollama_latency_ms: ollamaInfo.latencyMs,
    ollama_error: ollamaInfo.error,
    gemini_configured: Boolean((config.geminiApiKey || '').trim()),
    gemini_free_tier_only: Boolean(config.geminiFreeTierOnly),
    legacy_ollama_enabled: Boolean(config.enableLegacyOllama),
    checked_at: checkedAt,
    recovered_from_offline: recoveredFromOffline,
  };

  if ('dialect' in db || db.open) {
    const seedSql =
      client.dialect === 'postgres'
        ? `INSERT INTO system_runtime_state (
             id, automation_state, internet_online, youtube_api_status, instagram_api_status,
             ollama_online, ollama_url, ollama_models_json, updated_at
           ) VALUES (1, 'running', 0, 'unknown', 'unknown', 0, ?, '[]'::jsonb, ?)
           ON CONFLICT (id) DO NOTHING`
        : `INSERT OR IGNORE INTO system_runtime_state (
             id, automation_state, internet_online, youtube_api_status, instagram_api_status,
             ollama_online, ollama_url, ollama_models_json, updated_at
           ) VALUES (1, 'running', 0, 'unknown', 'unknown', 0, ?, '[]', ?)`;
    await client.run(seedSql, [config.ollamaUrl || '', checkedAt]);

    const modelsExpr = client.dialect === 'postgres' ? '?::jsonb' : '?';
    await client.run(
      `UPDATE system_runtime_state
       SET internet_online = ?,
           youtube_api_status = ?,
           instagram_api_status = ?,
           ollama_online = ?,
           ollama_url = ?,
           ollama_models_json = ${modelsExpr},
           last_connectivity_check_at = ?,
           last_internet_recovery_at = CASE WHEN ? = 1 THEN ? ELSE last_internet_recovery_at END,
           last_error = ?,
           updated_at = ?
       WHERE id = 1`,
      [
        snapshot.internet_online ? 1 : 0,
        snapshot.youtube_api_status,
        snapshot.instagram_api_status,
        snapshot.ollama_online ? 1 : 0,
        snapshot.ollama_url,
        JSON.stringify(snapshot.ollama_models),
        checkedAt,
        recoveredFromOffline ? 1 : 0,
        checkedAt,
        ollamaInfo.online ? null : ollamaInfo.error,
        checkedAt,
      ],
    );
  }

  lastCachedSnapshot = snapshot;
  lastCachedAtMs = nowMs;

  if (recoveredFromOffline && options.onRecovered) {
    await options.onRecovered(snapshot);
  }

  return snapshot;
}

export function classifyPublishError(error: unknown): {
  kind: 'network_offline' | 'permanent_auth' | 'rate_limited' | 'duplicate' | 'transient' | 'permanent';
  code: string;
  shouldWaitForInternet: boolean;
  shouldMoveToReview: boolean;
  retryable: boolean;
  message: string;
} {
  const rawMessage = error instanceof Error ? error.message : String(error || 'Unknown error');
  const lower = rawMessage.toLowerCase();
  const status = Number((error as { status?: number; statusCode?: number })?.status || (error as { statusCode?: number })?.statusCode || 0);

  if (/already published|duplicate upload|duplicate reel|already claimed/i.test(rawMessage)) {
    return {
      kind: 'duplicate',
      code: 'DUPLICATE_BLOCKED',
      shouldWaitForInternet: false,
      shouldMoveToReview: false,
      retryable: false,
      message: rawMessage,
    };
  }

  if (
    status === 401 ||
    status === 403 ||
    /invalid_grant|token expired|token has been expired|revoked|unauthorized|oauth|connect this|missing approved instagram publish permission|missing the youtube\.upload|insufficient permission|authexception|session invalidated|oauth_required/i.test(
      rawMessage,
    )
  ) {
    return {
      kind: 'permanent_auth',
      code: status ? `AUTH_${status}` : 'AUTH_ERROR',
      shouldWaitForInternet: false,
      shouldMoveToReview: true,
      retryable: false,
      message: rawMessage,
    };
  }

  if (
    /enotfound|econnrefused|econnreset|etimedout|enetunreach|ehostunreach|eai_again|fetch failed|network error|socket hang up|failed to fetch|offline|no internet|internet unavailable|aborted/i.test(
      lower,
    )
  ) {
    return {
      kind: 'network_offline',
      code: 'NETWORK_UNAVAILABLE',
      shouldWaitForInternet: true,
      shouldMoveToReview: false,
      retryable: true,
      message: rawMessage,
    };
  }

  if (status === 429 || /quotaexceeded|rate limit|too many requests|quota exceeded/i.test(lower)) {
    return {
      kind: 'rate_limited',
      code: 'RATE_LIMITED',
      shouldWaitForInternet: false,
      shouldMoveToReview: false,
      retryable: true,
      message: rawMessage,
    };
  }

  if (status >= 500 && status < 600) {
    return {
      kind: 'transient',
      code: `HTTP_${status}`,
      shouldWaitForInternet: false,
      shouldMoveToReview: false,
      retryable: true,
      message: rawMessage,
    };
  }

  if (status === 400 || status === 404 || status === 409 || status === 422) {
    return {
      kind: 'permanent',
      code: `HTTP_${status}`,
      shouldWaitForInternet: false,
      shouldMoveToReview: true,
      retryable: false,
      message: rawMessage,
    };
  }

  return {
    kind: 'transient',
    code: 'RUNTIME_ERROR',
    shouldWaitForInternet: false,
    shouldMoveToReview: false,
    retryable: true,
    message: rawMessage,
  };
}
