import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import type { DbClient } from '../db/client.ts';
import { SqliteAsyncAdapter } from '../db/client.ts';

export interface ClaimedQueueJob {
  id: number;
  owner_uid: string;
  tenant_id: string;
  channel_id: number;
  content_id: number | null;
  job_type: string;
  status: string;
  stage: string;
  attempts: number;
  max_attempts: number;
  idempotency_key: string;
  lease_token: string;
  lease_expires_at: string;
  checkpoint_stage: string;
  checkpoint_json: string;
}

export interface ClaimOptions {
  workerId: string;
  leaseDurationSeconds?: number;
  jobTypes?: readonly string[];
  now?: Date;
}

function asDbClient(dbOrClient: Database.Database | DbClient): DbClient {
  return 'dialect' in dbOrClient ? dbOrClient : new SqliteAsyncAdapter(dbOrClient);
}

function ensureQueueColumnsSqlite(db: Database.Database): void {
  const cols = new Set(
    (db.prepare('PRAGMA table_info("publishing_jobs")').all() as Array<{ name: string }>).map((c) => c.name),
  );
  if (!cols.has('priority')) {
    db.exec('ALTER TABLE publishing_jobs ADD COLUMN priority INTEGER NOT NULL DEFAULT 100');
  }
  if (!cols.has('checkpoint_stage')) {
    db.exec("ALTER TABLE publishing_jobs ADD COLUMN checkpoint_stage TEXT NOT NULL DEFAULT ''");
  }
  if (!cols.has('checkpoint_json')) {
    db.exec("ALTER TABLE publishing_jobs ADD COLUMN checkpoint_json TEXT NOT NULL DEFAULT '{}'");
  }
  if (!cols.has('dead_letter_at')) {
    db.exec('ALTER TABLE publishing_jobs ADD COLUMN dead_letter_at TEXT');
  }
}

export function ensureQueueColumnsSync(db: Database.Database): void {
  ensureQueueColumnsSqlite(db);
}

/**
 * Atomically claims the next due job with a unique lease token and expiration.
 * Uses FOR UPDATE SKIP LOCKED on PostgreSQL and BEGIN IMMEDIATE on SQLite.
 */
export async function claimNextDueJob(
  dbOrClient: Database.Database | DbClient,
  options: ClaimOptions,
): Promise<ClaimedQueueJob | null> {
  const client = asDbClient(dbOrClient);
  const now = options.now || new Date();
  const nowIso = now.toISOString();
  const leaseSeconds = Math.max(30, Math.min(900, options.leaseDurationSeconds ?? 300));
  const leaseExpiresAt = new Date(now.getTime() + leaseSeconds * 1000).toISOString();
  const leaseToken = `lease_${crypto.randomBytes(16).toString('hex')}`;

  return client.transaction(async (tx) => {
    const typeFilter =
      options.jobTypes && options.jobTypes.length > 0
        ? `AND job_type IN (${options.jobTypes.map(() => '?').join(', ')})`
        : '';
    const selectParams: unknown[] = [nowIso, nowIso, ...(options.jobTypes || [])];
    const skipLocked = tx.dialect === 'postgres' ? 'FOR UPDATE SKIP LOCKED' : '';

    const candidate = await tx.get<Omit<ClaimedQueueJob, 'lease_token' | 'lease_expires_at'>>(
      `SELECT id, owner_uid, tenant_id, channel_id, content_id, job_type, status, stage,
              attempts, max_attempts, idempotency_key,
              COALESCE(checkpoint_stage, '') AS checkpoint_stage,
              COALESCE(checkpoint_json, '{}') AS checkpoint_json
       FROM publishing_jobs
       WHERE status IN ('pending', 'scheduled')
         AND (next_retry_at IS NULL OR next_retry_at <= ?)
         AND (lease_expires_at IS NULL OR lease_expires_at < ?)
         ${typeFilter}
       ORDER BY COALESCE(priority, 100) ASC, COALESCE(scheduled_at, created_at) ASC, id ASC
       LIMIT 1
       ${skipLocked}`,
      selectParams,
    );

    if (!candidate) return null;

    const updated = await tx.run(
      `UPDATE publishing_jobs
       SET status = 'running',
           worker_id = ?,
           lease_token = ?,
           lease_expires_at = ?,
           heartbeat_at = ?,
           attempts = attempts + 1,
           updated_at = ?
       WHERE id = ? AND status IN ('pending', 'scheduled')`,
      [options.workerId, leaseToken, leaseExpiresAt, nowIso, nowIso, candidate.id],
    );

    if (updated.changes !== 1) return null;

    return {
      ...candidate,
      status: 'running',
      attempts: Number(candidate.attempts || 0) + 1,
      lease_token: leaseToken,
      lease_expires_at: leaseExpiresAt,
    };
  });
}

/**
 * Fenced lease renewal / heartbeat: fails safely if another worker reclaimed the job.
 */
export async function renewJobLease(
  dbOrClient: Database.Database | DbClient,
  params: { jobId: number; leaseToken: string; extendSeconds?: number; now?: Date },
): Promise<boolean> {
  const client = asDbClient(dbOrClient);
  const now = params.now || new Date();
  const nowIso = now.toISOString();
  const extendSeconds = Math.max(30, Math.min(900, params.extendSeconds ?? 300));
  const nextExpiry = new Date(now.getTime() + extendSeconds * 1000).toISOString();

  const res = await client.run(
    `UPDATE publishing_jobs
     SET lease_expires_at = ?, heartbeat_at = ?, updated_at = ?
     WHERE id = ? AND lease_token = ? AND status = 'running'`,
    [nextExpiry, nowIso, nowIso, params.jobId, params.leaseToken],
  );
  return res.changes === 1;
}

/**
 * Persists durable stage checkpoint (fenced by lease_token) so restarts resume cleanly.
 */
export async function saveJobCheckpoint(
  dbOrClient: Database.Database | DbClient,
  params: { jobId: number; leaseToken: string; checkpointStage: string; checkpointData: Record<string, unknown> },
): Promise<boolean> {
  const client = asDbClient(dbOrClient);
  const nowIso = new Date().toISOString();
  const res = await client.run(
    `UPDATE publishing_jobs
     SET checkpoint_stage = ?, checkpoint_json = ?, stage = ?, heartbeat_at = ?, updated_at = ?
     WHERE id = ? AND lease_token = ?`,
    [
      params.checkpointStage,
      JSON.stringify(params.checkpointData || {}),
      params.checkpointStage,
      nowIso,
      nowIso,
      params.jobId,
      params.leaseToken,
    ],
  );
  return res.changes === 1;
}

/**
 * Records failure with exponential backoff + jitter. Transitions to `needs_review`
 * on ambiguous publish states or `failed` (DLQ marked via dead_letter_at) when exhausted.
 */
export async function failJobWithBackoffOrDlq(
  dbOrClient: Database.Database | DbClient,
  params: {
    jobId: number;
    leaseToken: string;
    errorMessage: string;
    errorCode?: string;
    isPermanent?: boolean;
    ambiguousPublish?: boolean;
    now?: Date;
  },
): Promise<{ status: 'pending' | 'failed' | 'needs_review'; deadLetter: boolean; nextRetryAt: string | null }> {
  const client = asDbClient(dbOrClient);
  const now = params.now || new Date();
  const nowIso = now.toISOString();

  return client.transaction(async (tx) => {
    const job = await tx.get<{ attempts: number; max_attempts: number; job_type: string }>(
      'SELECT attempts, max_attempts, job_type FROM publishing_jobs WHERE id = ? AND lease_token = ?',
      [params.jobId, params.leaseToken],
    );
    if (!job) {
      throw new Error(`Lease lost for job #${params.jobId}; refusing stale failure update.`);
    }

    if (params.ambiguousPublish) {
      await tx.run(
        `UPDATE publishing_jobs
         SET status = 'needs_review', stage = 'ambiguous_publish_review',
             error = ?, last_error_code = ?, lease_token = NULL, lease_expires_at = NULL,
             status_reason = 'Ambiguous publish status; manual/API verification required to prevent duplicates.',
             updated_at = ?
         WHERE id = ? AND lease_token = ?`,
        [params.errorMessage.slice(0, 800), params.errorCode || 'AMBIGUOUS_PUBLISH', nowIso, params.jobId, params.leaseToken],
      );
      return { status: 'needs_review', deadLetter: false, nextRetryAt: null };
    }

    const attempts = Number(job.attempts || 1);
    const maxAttempts = Math.max(1, Number(job.max_attempts || 3));
    const exhausted = Boolean(params.isPermanent) || attempts >= maxAttempts;

    if (exhausted) {
      await tx.run(
        `UPDATE publishing_jobs
         SET status = 'failed', stage = 'dead_letter', dead_letter_at = ?,
             error = ?, last_error_code = ?, is_permanent_error = ?,
             lease_token = NULL, lease_expires_at = NULL, next_retry_at = NULL,
             status_reason = 'Moved to dead-letter after exhausting retry attempts.',
             updated_at = ?
         WHERE id = ? AND lease_token = ?`,
        [
          nowIso,
          params.errorMessage.slice(0, 800),
          params.errorCode || 'MAX_ATTEMPTS_EXCEEDED',
          params.isPermanent ? 1 : 0,
          nowIso,
          params.jobId,
          params.leaseToken,
        ],
      );
      return { status: 'failed', deadLetter: true, nextRetryAt: null };
    }

    const baseDelaySec = Math.min(3600, 30 * 2 ** Math.max(0, attempts - 1));
    const jitterSec = Math.floor(Math.random() * 15);
    const nextRetryAt = new Date(now.getTime() + (baseDelaySec + jitterSec) * 1000).toISOString();

    await tx.run(
      `UPDATE publishing_jobs
       SET status = 'pending', stage = 'retry_scheduled',
           error = ?, last_error_code = ?, next_retry_at = ?,
           lease_token = NULL, lease_expires_at = NULL,
           status_reason = 'Scheduled automatic retry with exponential backoff.',
           updated_at = ?
       WHERE id = ? AND lease_token = ?`,
      [params.errorMessage.slice(0, 800), params.errorCode || 'RETRYABLE_ERROR', nextRetryAt, nowIso, params.jobId, params.leaseToken],
    );
    return { status: 'pending', deadLetter: false, nextRetryAt };
  });
}

/**
 * Reclaims expired leases from crashed/killed workers safely:
 * - Renders/generations return to `pending` (resuming from checkpoint_stage).
 * - Publish/upload jobs move to `needs_review` (NEVER blind-retry uploads!).
 */
export async function reclaimExpiredAtomicLeases(
  dbOrClient: Database.Database | DbClient,
  now: Date = new Date(),
): Promise<{ reclaimedRenders: number; heldUploadsForReview: number }> {
  const client = asDbClient(dbOrClient);
  const nowIso = now.toISOString();

  return client.transaction(async (tx) => {
    const expired = await tx.all<{ id: number; job_type: string; status: string }>(
      `SELECT id, job_type, status FROM publishing_jobs
       WHERE status IN ('running', 'generating', 'rendering', 'uploading')
         AND lease_expires_at IS NOT NULL
         AND lease_expires_at < ?`,
      [nowIso],
    );

    let reclaimedRenders = 0;
    let heldUploadsForReview = 0;
    for (const row of expired) {
      const isUpload = row.job_type.startsWith('publish_') || row.status === 'uploading';
      if (isUpload) {
        await tx.run(
          `UPDATE publishing_jobs
           SET status = 'needs_review', stage = 'expired_upload_lease_review',
               lease_token = NULL, lease_expires_at = NULL,
               status_reason = 'Worker lease expired during upload; verify platform state before retrying.',
               updated_at = ?
           WHERE id = ?`,
          [nowIso, row.id],
        );
        heldUploadsForReview += 1;
      } else {
        await tx.run(
          `UPDATE publishing_jobs
           SET status = 'pending', stage = 'reclaimed_after_lease_expiry',
               lease_token = NULL, lease_expires_at = NULL,
               status_reason = 'Worker lease expired; returned to queue for checkpointed resume.',
               updated_at = ?
           WHERE id = ?`,
          [nowIso, row.id],
        );
        reclaimedRenders += 1;
      }
    }
    return { reclaimedRenders, heldUploadsForReview };
  });
}
