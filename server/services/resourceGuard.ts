import type Database from 'better-sqlite3';
import { asDbClient, type DbClient } from '../db/client.ts';

export type ResourceKey =
  | 'neon_db_bytes'
  | 'neon_cu_hours'
  | 'neon_egress_bytes'
  | 'r2_storage_bytes'
  | 'r2_class_a_ops'
  | 'r2_class_b_ops'
  | 'gemini_daily_requests'
  | 'resend_monthly_emails';

export interface ResourceQuotaSpec {
  key: ResourceKey;
  providerLimit: number;
  internalLimit: number;
  unit: string;
  reconciliationNote: string;
}

/**
 * Official free-tier ceilings paired with conservative 80% internal guardrails.
 * Application counters measure app-originated operations accurately; provider
 * dashboards remain required for SDK retries, direct presigned fetches, and exact billing.
 */
export const DEFAULT_FREE_TIER_SPECS: Record<ResourceKey, ResourceQuotaSpec> = {
  neon_db_bytes: {
    key: 'neon_db_bytes',
    providerLimit: 1024 * 1024 * 1024, // 1 GB
    internalLimit: 800 * 1024 * 1024, // 800 MB
    unit: 'bytes',
    reconciliationNote: 'Reconcile via pg_database_size(current_database()).',
  },
  neon_cu_hours: {
    key: 'neon_cu_hours',
    providerLimit: 100,
    internalLimit: 80,
    unit: 'cu_hours',
    reconciliationNote: 'Reconcile monthly in Neon Console (autoscales up to 2 CU).',
  },
  neon_egress_bytes: {
    key: 'neon_egress_bytes',
    providerLimit: 5 * 1024 * 1024 * 1024, // 5 GB
    internalLimit: 4 * 1024 * 1024 * 1024, // 4 GB
    unit: 'bytes',
    reconciliationNote: 'Reconcile monthly in Neon Console public transfer meter.',
  },
  r2_storage_bytes: {
    key: 'r2_storage_bytes',
    providerLimit: 10 * 1024 * 1024 * 1024, // 10 GB-month
    internalLimit: 8 * 1024 * 1024 * 1024, // 8 GB
    unit: 'bytes',
    reconciliationNote: 'Reconcile monthly in Cloudflare R2 dashboard (card required; no hard cap).',
  },
  r2_class_a_ops: {
    key: 'r2_class_a_ops',
    providerLimit: 1_000_000,
    internalLimit: 800_000,
    unit: 'ops',
    reconciliationNote: 'Includes SDK retries & multipart ops; verify in Cloudflare R2 dashboard.',
  },
  r2_class_b_ops: {
    key: 'r2_class_b_ops',
    providerLimit: 10_000_000,
    internalLimit: 8_000_000,
    unit: 'ops',
    reconciliationNote: 'Direct presigned fetches (Meta/browser) require Cloudflare dashboard reconciliation.',
  },
  gemini_daily_requests: {
    key: 'gemini_daily_requests',
    providerLimit: 1500,
    internalLimit: 1200,
    unit: 'requests_per_day',
    reconciliationNote: 'Override with GEMINI_DAILY_REQUEST_LIMIT per model tier.',
  },
  resend_monthly_emails: {
    key: 'resend_monthly_emails',
    providerLimit: 3000,
    internalLimit: 2400,
    unit: 'emails',
    reconciliationNote: 'Free tier limit is 3,000/month and 100/day.',
  },
};

export interface ResourceUsageStatus {
  periodYm: string;
  key: ResourceKey;
  usedValue: number;
  internalLimit: number;
  providerLimit: number;
  pctOfInternal: number;
  alert80Triggered: boolean;
  limitPaused: boolean;
  unit: string;
  reconciliationNote: string;
}

export class ResourceLimitExceededError extends Error {
  status = 429;
  code = 'FREE_TIER_LIMIT_REACHED';
  resourceKey: ResourceKey;
  usedValue: number;
  internalLimit: number;

  constructor(key: ResourceKey, usedValue: number, internalLimit: number) {
    super(
      `Free-tier internal limit reached for ${key} (${usedValue}/${internalLimit}). New operation blocked safely to protect existing data and avoid overages.`,
    );
    this.resourceKey = key;
    this.usedValue = usedValue;
    this.internalLimit = internalLimit;
  }
}

export function currentPeriodYm(date: Date = new Date()): string {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}

export function ensureResourceUsageTableSync(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS resource_usage_monthly (
      period_ym TEXT NOT NULL,
      resource_key TEXT NOT NULL,
      used_value REAL NOT NULL DEFAULT 0 CHECK (used_value >= 0),
      internal_limit REAL NOT NULL CHECK (internal_limit > 0),
      provider_limit REAL NOT NULL CHECK (provider_limit > 0),
      alert_80_sent INTEGER NOT NULL DEFAULT 0 CHECK (alert_80_sent IN (0, 1)),
      limit_paused INTEGER NOT NULL DEFAULT 0 CHECK (limit_paused IN (0, 1)),
      last_reconciled_at TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (period_ym, resource_key)
    );
  `);
}


function buildStatus(
  periodYm: string,
  spec: ResourceQuotaSpec,
  row: { used_value: number; internal_limit: number; provider_limit: number; alert_80_sent: number; limit_paused: number } | undefined,
): ResourceUsageStatus {
  const used = Number(row?.used_value || 0);
  const internalLimit = Number(row?.internal_limit || spec.internalLimit);
  const providerLimit = Number(row?.provider_limit || spec.providerLimit);
  return {
    periodYm,
    key: spec.key,
    usedValue: used,
    internalLimit,
    providerLimit,
    pctOfInternal: internalLimit > 0 ? Number(((used / internalLimit) * 100).toFixed(2)) : 0,
    alert80Triggered: Number(row?.alert_80_sent || 0) === 1,
    limitPaused: Number(row?.limit_paused || 0) === 1,
    unit: spec.unit,
    reconciliationNote: spec.reconciliationNote,
  };
}

export async function getResourceUsageStatus(
  dbOrClient: Database.Database | DbClient,
  key: ResourceKey,
  options?: { periodYm?: string; specOverride?: Partial<ResourceQuotaSpec> },
): Promise<ResourceUsageStatus> {
  const client = asDbClient(dbOrClient);
  const periodYm = options?.periodYm || currentPeriodYm();
  const base = DEFAULT_FREE_TIER_SPECS[key];
  const spec: ResourceQuotaSpec = { ...base, ...(options?.specOverride || {}) };
  const row = await client.get<{
    used_value: number;
    internal_limit: number;
    provider_limit: number;
    alert_80_sent: number;
    limit_paused: number;
  }>(
    'SELECT used_value, internal_limit, provider_limit, alert_80_sent, limit_paused FROM resource_usage_monthly WHERE period_ym = ? AND resource_key = ?',
    [periodYm, key],
  );
  return buildStatus(periodYm, spec, row);
}

/**
 * Checks whether adding `delta` would exceed the internal limit.
 * Throws HTTP 429 ResourceLimitExceededError safely without mutating/deleting data.
 */
export async function assertResourceWithinLimit(
  dbOrClient: Database.Database | DbClient,
  key: ResourceKey,
  delta = 1,
  options?: { periodYm?: string; specOverride?: Partial<ResourceQuotaSpec> },
): Promise<ResourceUsageStatus> {
  const status = await getResourceUsageStatus(dbOrClient, key, options);
  const safeDelta = Math.max(0, Number(delta) || 0);
  if (status.limitPaused || status.usedValue + safeDelta > status.internalLimit) {
    throw new ResourceLimitExceededError(key, status.usedValue + safeDelta, status.internalLimit);
  }
  return status;
}

/**
 * Increments usage atomically, triggers one-time 80% warning callback, and
 * marks limit_paused = 1 at >= 100% of internal limit (never upgrades providers).
 */
export async function recordResourceUsage(
  dbOrClient: Database.Database | DbClient,
  key: ResourceKey,
  delta: number,
  options?: {
    periodYm?: string;
    specOverride?: Partial<ResourceQuotaSpec>;
    onWarning80?: (status: ResourceUsageStatus) => void | Promise<void>;
    onLimitReached?: (status: ResourceUsageStatus) => void | Promise<void>;
  },
): Promise<ResourceUsageStatus> {
  const client = asDbClient(dbOrClient);
  const periodYm = options?.periodYm || currentPeriodYm();
  const base = DEFAULT_FREE_TIER_SPECS[key];
  const spec: ResourceQuotaSpec = { ...base, ...(options?.specOverride || {}) };
  const safeDelta = Math.max(0, Number(delta) || 0);
  const now = new Date().toISOString();

  let fireWarning = false;
  let fireLimit = false;
  let finalStatus!: ResourceUsageStatus;

  await client.transaction(async (tx) => {
    const internalLimit = Number(spec.internalLimit);
    const providerLimit = Number(spec.providerLimit);

    const seedSql =
      tx.dialect === 'postgres'
        ? `INSERT INTO resource_usage_monthly
            (period_ym, resource_key, used_value, internal_limit, provider_limit, alert_80_sent, limit_paused, updated_at)
           VALUES (?, ?, 0, ?, ?, 0, 0, ?)
           ON CONFLICT (period_ym, resource_key) DO NOTHING`
        : `INSERT OR IGNORE INTO resource_usage_monthly
            (period_ym, resource_key, used_value, internal_limit, provider_limit, alert_80_sent, limit_paused, updated_at)
           VALUES (?, ?, 0, ?, ?, 0, 0, ?)`;
    await tx.run(seedSql, [periodYm, key, internalLimit, providerLimit, now]);

    const selectSql =
      tx.dialect === 'postgres'
        ? 'SELECT used_value, internal_limit, provider_limit, alert_80_sent, limit_paused FROM resource_usage_monthly WHERE period_ym = ? AND resource_key = ? FOR UPDATE'
        : 'SELECT used_value, internal_limit, provider_limit, alert_80_sent, limit_paused FROM resource_usage_monthly WHERE period_ym = ? AND resource_key = ?';
    const existing = await tx.get<{
      used_value: number;
      internal_limit: number;
      provider_limit: number;
      alert_80_sent: number;
      limit_paused: number;
    }>(selectSql, [periodYm, key]);

    const prevUsed = Number(existing?.used_value || 0);
    const prevAlert = Number(existing?.alert_80_sent || 0) === 1;
    const prevPaused = Number(existing?.limit_paused || 0) === 1;
    const nextUsed = prevUsed + safeDelta;

    const hitWarning = nextUsed >= internalLimit * 0.8;
    const hitLimit = nextUsed >= internalLimit;

    if (hitWarning && !prevAlert) fireWarning = true;
    if (hitLimit && !prevPaused) fireLimit = true;

    const nextAlert = prevAlert || hitWarning ? 1 : 0;
    const nextPaused = prevPaused || hitLimit ? 1 : 0;

    await tx.run(
      `UPDATE resource_usage_monthly
       SET used_value = ?, internal_limit = ?, provider_limit = ?, alert_80_sent = ?, limit_paused = ?, updated_at = ?
       WHERE period_ym = ? AND resource_key = ?`,
      [nextUsed, internalLimit, providerLimit, nextAlert, nextPaused, now, periodYm, key],
    );

    finalStatus = buildStatus(periodYm, spec, {
      used_value: nextUsed,
      internal_limit: internalLimit,
      provider_limit: providerLimit,
      alert_80_sent: nextAlert,
      limit_paused: nextPaused,
    });
  });

  if (fireWarning && options?.onWarning80) {
    await options.onWarning80(finalStatus);
  }
  if (fireLimit && options?.onLimitReached) {
    await options.onLimitReached(finalStatus);
  }
  return finalStatus;
}

export async function listResourceUsageSummary(
  dbOrClient: Database.Database | DbClient,
  periodYm: string = currentPeriodYm(),
): Promise<ResourceUsageStatus[]> {
  const keys = Object.keys(DEFAULT_FREE_TIER_SPECS) as ResourceKey[];
  const out: ResourceUsageStatus[] = [];
  for (const k of keys) {
    out.push(await getResourceUsageStatus(dbOrClient, k, { periodYm }));
  }
  return out;
}
