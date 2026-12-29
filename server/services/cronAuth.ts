import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import type { DbClient } from '../db/client.ts';
import { SqliteAsyncAdapter } from '../db/client.ts';

export interface CronKeyRing {
  currentKeyId: string;
  currentSecret: string;
  previousKeyId?: string;
  previousSecret?: string;
}

export interface CronAuthVerificationInput {
  keyId: string;
  timestamp: string;
  nonce: string;
  signature: string;
  rawBody: string | Buffer;
  nowMs?: number;
  maxSkewSeconds?: number;
}

export class CronAuthError extends Error {
  status: number;
  code: string;

  constructor(code: string, message: string, status = 401) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export function ensureCronTablesSync(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS cron_nonces (
      nonce TEXT PRIMARY KEY,
      key_id TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_cron_nonces_exp ON cron_nonces (expires_at);
    CREATE TABLE IF NOT EXISTS cron_executions (
      window_key TEXT PRIMARY KEY,
      status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed')),
      jobs_claimed INTEGER NOT NULL DEFAULT 0,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      started_at TEXT NOT NULL,
      completed_at TEXT
    );
  `);
}

function asDbClient(dbOrClient: Database.Database | DbClient): DbClient {
  return 'dialect' in dbOrClient ? dbOrClient : new SqliteAsyncAdapter(dbOrClient);
}

export function getConfiguredCronKeyRing(env: NodeJS.ProcessEnv = process.env): CronKeyRing | null {
  const currentSecret = String(env.CRON_SIGNING_KEY_CURRENT || '').trim();
  if (!currentSecret) return null;
  const currentKeyId = String(env.CRON_SIGNING_KEY_ID || 'v1').trim() || 'v1';
  const previousSecret = String(env.CRON_SIGNING_KEY_PREVIOUS || '').trim();
  const previousKeyId = String(env.CRON_SIGNING_KEY_PREVIOUS_ID || '').trim();
  return {
    currentKeyId,
    currentSecret,
    ...(previousSecret && previousKeyId ? { previousKeyId, previousSecret } : {}),
  };
}

export function resolveCronSecret(ring: CronKeyRing, keyId: string): string | null {
  if (keyId && keyId === ring.currentKeyId && ring.currentSecret) return ring.currentSecret;
  if (keyId && ring.previousKeyId && keyId === ring.previousKeyId && ring.previousSecret) return ring.previousSecret;
  return null;
}

export function computeCronSignature(params: {
  secret: string;
  timestamp: string;
  nonce: string;
  rawBody: string | Buffer;
}): string {
  const bodyHash = crypto
    .createHash('sha256')
    .update(Buffer.isBuffer(params.rawBody) ? params.rawBody : Buffer.from(params.rawBody || '', 'utf8'))
    .digest('hex');
  const message = `${params.timestamp}.${params.nonce}.${bodyHash}`;
  return crypto.createHmac('sha256', params.secret).update(message).digest('hex');
}

function timingSafeHexEqual(a: string, b: string): boolean {
  const cleanA = String(a || '').trim().toLowerCase();
  const cleanB = String(b || '').trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(cleanA) || !/^[a-f0-9]{64}$/.test(cleanB)) return false;
  return crypto.timingSafeEqual(Buffer.from(cleanA, 'hex'), Buffer.from(cleanB, 'hex'));
}

/**
 * Verifies HMAC-SHA256 signature, key rotation ID, timestamp skew (<= 120s),
 * and atomically persists nonce to block replay attacks.
 */
export async function verifyAndConsumeCronRequest(
  dbOrClient: Database.Database | DbClient,
  ring: CronKeyRing,
  input: CronAuthVerificationInput,
): Promise<{ keyId: string; windowKey: string; nonce: string }> {
  const keyId = String(input.keyId || '').trim();
  const timestamp = String(input.timestamp || '').trim();
  const nonce = String(input.nonce || '').trim();
  const signature = String(input.signature || '').trim();
  const maxSkewSeconds = Math.max(15, Math.min(300, input.maxSkewSeconds ?? 120));
  const nowMs = input.nowMs ?? Date.now();

  if (!keyId || !timestamp || !nonce || !signature) {
    throw new CronAuthError('MISSING_CRON_HEADERS', 'Missing required signed cron authentication headers.');
  }
  if (!/^[a-zA-Z0-9_-]{8,128}$/.test(nonce)) {
    throw new CronAuthError('INVALID_CRON_NONCE', 'Invalid cron nonce format.');
  }
  if (!/^\d{10,13}$/.test(timestamp)) {
    throw new CronAuthError('INVALID_CRON_TIMESTAMP', 'Invalid cron Unix timestamp.');
  }

  const secret = resolveCronSecret(ring, keyId);
  if (!secret) {
    throw new CronAuthError('UNKNOWN_CRON_KEY_ID', 'Unknown or rotated-out cron signing key ID.');
  }

  const tsSec = timestamp.length === 13 ? Math.floor(Number(timestamp) / 1000) : Number(timestamp);
  const nowSec = Math.floor(nowMs / 1000);
  if (!Number.isFinite(tsSec) || Math.abs(nowSec - tsSec) > maxSkewSeconds) {
    throw new CronAuthError('CRON_TIMESTAMP_SKEW', `Cron timestamp skew exceeds ${maxSkewSeconds}s replay window.`);
  }

  const expected = computeCronSignature({ secret, timestamp, nonce, rawBody: input.rawBody });
  if (!timingSafeHexEqual(signature, expected)) {
    throw new CronAuthError('INVALID_CRON_SIGNATURE', 'Cron HMAC signature verification failed.');
  }

  const client = asDbClient(dbOrClient);
  const nowIso = new Date(nowMs).toISOString();
  const expiresIso = new Date(nowMs + maxSkewSeconds * 2000).toISOString();

  await client.transaction(async (tx) => {
    await tx.run('DELETE FROM cron_nonces WHERE expires_at <= ?', [nowIso]);
    const existing = await tx.get<{ nonce: string }>('SELECT nonce FROM cron_nonces WHERE nonce = ?', [nonce]);
    if (existing) {
      throw new CronAuthError('CRON_NONCE_REPLAYED', 'Cron nonce has already been consumed.');
    }
    await tx.run(
      'INSERT INTO cron_nonces (nonce, key_id, expires_at, created_at) VALUES (?, ?, ?, ?)',
      [nonce, keyId, expiresIso, nowIso],
    );
  });

  // 5-minute idempotency window bucket (UTC)
  const bucketSec = Math.floor(nowSec / 300) * 300;
  const windowKey = `tick_${new Date(bucketSec * 1000).toISOString()}`;
  return { keyId, windowKey, nonce };
}

/**
 * Claims a cron execution window idempotently so duplicate ticks return skipped:true.
 */
export async function claimCronExecutionWindow(
  dbOrClient: Database.Database | DbClient,
  windowKey: string,
  nowIso: string = new Date().toISOString(),
): Promise<boolean> {
  const client = asDbClient(dbOrClient);
  return client.transaction(async (tx) => {
    const existing = await tx.get<{ window_key: string }>(
      'SELECT window_key FROM cron_executions WHERE window_key = ?',
      [windowKey],
    );
    if (existing) return false;
    await tx.run(
      `INSERT INTO cron_executions (window_key, status, jobs_claimed, duration_ms, started_at)
       VALUES (?, 'running', 0, 0, ?)`,
      [windowKey, nowIso],
    );
    return true;
  });
}

export async function completeCronExecutionWindow(
  dbOrClient: Database.Database | DbClient,
  params: { windowKey: string; status: 'completed' | 'failed'; jobsClaimed: number; durationMs: number },
): Promise<void> {
  const client = asDbClient(dbOrClient);
  await client.run(
    `UPDATE cron_executions
     SET status = ?, jobs_claimed = ?, duration_ms = ?, completed_at = ?
     WHERE window_key = ?`,
    [params.status, params.jobsClaimed, params.durationMs, new Date().toISOString(), params.windowKey],
  );
}
