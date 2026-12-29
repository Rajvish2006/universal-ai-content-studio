import pg from 'pg';
import { redactSecrets } from '../config.ts';

const { Pool } = pg;

export interface PostgresPoolConfig {
  connectionString: string;
  max?: number;
  idleTimeoutMillis?: number;
  connectionTimeoutMillis?: number;
  rejectUnauthorized?: boolean;
  label?: string;
}

const TRANSIENT_PG_CODES = new Set([
  '08000', // connection_exception
  '08001', // sqlclient_unable_to_establish_sqlconnection
  '08003', // connection_does_not_exist
  '08006', // connection_failure
  '57P01', // admin_shutdown
  '57P02', // crash_shutdown
  '57P03', // cannot_connect_now (Neon cold wake)
]);

let pooledInstance: pg.Pool | null = null;
let directInstance: pg.Pool | null = null;

export function buildPgPool(opts: PostgresPoolConfig): pg.Pool {
  const url = String(opts.connectionString || '').trim();
  if (!url) {
    throw new Error(`Missing PostgreSQL connection string (${opts.label || 'DATABASE_URL'}).`);
  }
  const parsed = new URL(url);
  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw new Error(`Invalid PostgreSQL URL protocol for ${opts.label || 'DATABASE_URL'}.`);
  }

  const isLocal = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
  const ssl = isLocal
    ? false
    : {
        rejectUnauthorized: opts.rejectUnauthorized !== false,
      };

  const pool = new Pool({
    connectionString: url,
    max: opts.max ?? 5,
    idleTimeoutMillis: opts.idleTimeoutMillis ?? 30_000,
    connectionTimeoutMillis: opts.connectionTimeoutMillis ?? 15_000, // handles Neon 5m cold wake-up
    ssl,
    application_name: `uacs-${opts.label || 'api'}`,
  });

  pool.on('error', (err) => {
    console.error(`[pg:${opts.label || 'pool'}] Idle client error: ${redactSecrets(err)}`);
  });

  return pool;
}

export function isPostgresConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(String(env.DATABASE_URL || '').trim());
}

/**
 * Pooled endpoint (Neon PgBouncer) for application queries & bounded workers.
 * Does NOT connect until the first query is executed.
 */
export function getPostgresPool(env: NodeJS.ProcessEnv = process.env): pg.Pool {
  if (!pooledInstance) {
    pooledInstance = buildPgPool({
      connectionString: String(env.DATABASE_URL || ''),
      max: Math.min(10, Math.max(1, Number(env.PG_POOL_MAX || 5) || 5)),
      label: 'pooled',
    });
  }
  return pooledInstance;
}

/**
 * Direct unpooled endpoint (Neon direct host) strictly for DDL migrations & bulk imports.
 */
export function getPostgresDirectPool(env: NodeJS.ProcessEnv = process.env): pg.Pool {
  if (!directInstance) {
    const raw = String(env.DATABASE_URL_DIRECT || env.DATABASE_URL || '');
    directInstance = buildPgPool({
      connectionString: raw,
      max: 2,
      label: 'direct',
    });
  }
  return directInstance;
}

export async function closePostgresPools(): Promise<void> {
  const closers: Array<Promise<void>> = [];
  if (pooledInstance) {
    closers.push(pooledInstance.end());
    pooledInstance = null;
  }
  if (directInstance) {
    closers.push(directInstance.end());
    directInstance = null;
  }
  await Promise.allSettled(closers);
}

/**
 * Retry wrapper for transient Neon cold-start / auto-suspend wake errors only.
 * Never retries constraint violations, syntax errors, or permission denials.
 */
export async function withPgColdStartRetry<T>(
  operation: () => Promise<T>,
  options?: { maxAttempts?: number; baseDelayMs?: number },
): Promise<T> {
  const maxAttempts = Math.max(1, Math.min(4, options?.maxAttempts ?? 3));
  const baseDelayMs = Math.max(50, options?.baseDelayMs ?? 300);

  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await operation();
    } catch (err) {
      lastErr = err;
      const code = (err as { code?: string })?.code || '';
      const msg = String((err as { message?: string })?.message || '');
      const transient =
        TRANSIENT_PG_CODES.has(code) ||
        /Connection terminated unexpectedly|timeout exceeded when trying to connect/i.test(msg);
      if (!transient || attempt >= maxAttempts) {
        throw err;
      }
      const jitter = Math.floor(Math.random() * 120);
      await new Promise((r) => setTimeout(r, baseDelayMs * 2 ** (attempt - 1) + jitter));
    }
  }
  throw lastErr;
}

export async function checkPostgresReady(pool: pg.Pool): Promise<{
  ok: boolean;
  latencyMs: number;
  databaseBytes?: number;
  error?: string;
}> {
  const start = Date.now();
  try {
    const res = await withPgColdStartRetry(
      () => pool.query<{ db_bytes: string }>('SELECT pg_database_size(current_database())::text AS db_bytes'),
      { maxAttempts: 2 },
    );
    return {
      ok: true,
      latencyMs: Date.now() - start,
      databaseBytes: Number(res.rows[0]?.db_bytes || 0),
    };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - start,
      error: redactSecrets(err),
    };
  }
}
