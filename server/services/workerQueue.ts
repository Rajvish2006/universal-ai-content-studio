import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { EXPORTS_DIR, config } from '../config.ts';
import { addOwnerLog, createNotification, ensureDefaultTenantForUser, nowIso, recordUsageEntry } from '../db.ts';
import { resolveSafePath } from '../security.ts';
import { recordAuditLog } from './tenant.ts';
import { createDeterministicIdempotencyKey } from './publishing.ts';

export interface WorkerRegisterResult {
  device_id: string;
  tenant_id: string;
  device_name: string;
  worker_uid: string;
  worker_token: string;
}

export function registerWorkerDevice(
  db: Database.Database,
  input: {
    ownerUid: string;
    tenantId?: string;
    deviceName: string;
    workerUid?: string;
    workerEmail?: string;
  },
): WorkerRegisterResult {
  const tenantId = input.tenantId || ensureDefaultTenantForUser(db, input.ownerUid);
  const deviceId = `wrk_${crypto.randomBytes(8).toString('hex')}`;
  const rawToken = `wkt_${deviceId}.${crypto.randomBytes(24).toString('base64url')}`;
  const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
  const now = nowIso();
  const workerUid = (input.workerUid || '').trim() || `worker_${deviceId}`;

  db.prepare(
    `INSERT INTO worker_devices (
       id, tenant_id, owner_uid, device_name, worker_uid, token_hash, status,
       hardware_json, ollama_models_json, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, 'offline', '{}', '[]', ?, ?)`,
  ).run(deviceId, tenantId, input.ownerUid, input.deviceName.slice(0, 120), workerUid, tokenHash, now, now);

  if (input.workerUid && input.workerUid !== input.ownerUid) {
    db.prepare(
      `INSERT OR IGNORE INTO tenant_members (tenant_id, uid, email, role, active, invited_by, created_at, updated_at)
       VALUES (?, ?, ?, 'Worker', 1, ?, ?, ?)`,
    ).run(tenantId, workerUid, (input.workerEmail || '').toLowerCase(), input.ownerUid, now, now);
  }

  addOwnerLog(db, input.ownerUid, 'worker', `Registered local Windows worker "${input.deviceName}" (${deviceId}).`);
  recordAuditLog(db, {
    tenantId,
    actorUid: input.ownerUid,
    action: 'worker.register',
    resourceType: 'worker_devices',
    resourceId: deviceId,
    details: { deviceName: input.deviceName },
  });

  return {
    device_id: deviceId,
    tenant_id: tenantId,
    device_name: input.deviceName.slice(0, 120),
    worker_uid: workerUid,
    worker_token: rawToken,
  };
}

export function listWorkerDevices(db: Database.Database, ownerUid: string) {
  const rows = db
    .prepare(
      `SELECT id, tenant_id, owner_uid, device_name, worker_uid, status, hardware_json,
              ollama_models_json, active_ollama_model, active_job_id, render_progress,
              completed_jobs_count, failed_jobs_count, last_heartbeat_at, last_error, created_at, updated_at
       FROM worker_devices
       WHERE owner_uid = ?
       ORDER BY created_at DESC`,
    )
    .all(ownerUid) as Array<Record<string, unknown>>;

  const nowMs = Date.now();
  return rows.map((r) => {
    const lastHbMs = r.last_heartbeat_at ? Date.parse(String(r.last_heartbeat_at)) : 0;
    const stale = r.status !== 'revoked' && (!lastHbMs || nowMs - lastHbMs > config.workerLeaseSeconds * 2 * 1000);
    return {
      id: String(r.id),
      tenant_id: String(r.tenant_id),
      device_name: String(r.device_name),
      worker_uid: String(r.worker_uid),
      status: r.status === 'revoked' ? 'revoked' : stale ? 'offline' : String(r.status),
      hardware: safeJson(r.hardware_json, {}),
      ollama_models: safeJson(r.ollama_models_json, []),
      active_ollama_model: String(r.active_ollama_model || ''),
      active_job_id: r.active_job_id ? Number(r.active_job_id) : null,
      render_progress: Number(r.render_progress || 0),
      completed_jobs_count: Number(r.completed_jobs_count || 0),
      failed_jobs_count: Number(r.failed_jobs_count || 0),
      last_heartbeat_at: r.last_heartbeat_at ? String(r.last_heartbeat_at) : null,
      last_error: r.last_error ? String(r.last_error) : null,
      created_at: String(r.created_at),
      updated_at: String(r.updated_at),
    };
  });
}

export function enqueueWorkerJob(
  db: Database.Database,
  input: {
    ownerUid: string;
    tenantId?: string;
    channelId: number;
    contentId?: number | null;
    platform?: string | null;
    jobType: 'generate_local' | 'render_local' | 'transcribe_local' | 'embed_local' | 'tts_local';
    payload?: Record<string, unknown>;
    scheduledAt?: string | null;
    maxAttempts?: number;
    reprocessAttempt?: number | string | null;
  },
): number {
  const tenantId = input.tenantId || ensureDefaultTenantForUser(db, input.ownerUid);
  const now = nowIso();
  const idempotencyKey = createDeterministicIdempotencyKey({
    ownerUid: input.ownerUid,
    channelId: input.channelId,
    contentId: input.contentId ?? 0,
    platform: input.platform || 'local',
    jobType: input.jobType,
    scheduledSlot: input.scheduledAt || 'immediate',
    reprocessAttempt: input.reprocessAttempt,
  });

  const info = db
    .prepare(
      `INSERT OR IGNORE INTO publishing_jobs (
         tenant_id, owner_uid, channel_id, content_id, job_type, execution_target,
         status, stage, progress, scheduled_at, attempts, max_attempts,
         payload_json, idempotency_key, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, 'local_worker', 'pending', 'queued_local_worker', 0, ?, 0, ?, ?, ?, ?, ?)`,
    )
    .run(
      tenantId,
      input.ownerUid,
      input.channelId,
      input.contentId ?? null,
      input.jobType,
      input.scheduledAt || null,
      Math.min(5, Math.max(1, input.maxAttempts || 3)),
      JSON.stringify(input.payload || {}),
      idempotencyKey,
      now,
      now,
    );

  if (info.changes > 0) {
    return Number(info.lastInsertRowid);
  }
  const existing = db
    .prepare('SELECT id FROM publishing_jobs WHERE idempotency_key = ?')
    .get(idempotencyKey) as { id: number } | undefined;
  if (existing) return existing.id;
  throw new Error('Failed to enqueue deterministic worker job.');
}

export function reclaimExpiredWorkerLeases(db: Database.Database): number {
  const now = nowIso();
  const expired = db
    .prepare(
      `SELECT id, owner_uid, tenant_id, channel_id, attempts, max_attempts, worker_id
       FROM publishing_jobs
       WHERE execution_target = 'local_worker'
         AND status = 'running'
         AND lease_expires_at IS NOT NULL
         AND lease_expires_at < ?`,
    )
    .all(now) as Array<{
    id: number;
    owner_uid: string;
    tenant_id: string;
    channel_id: number;
    attempts: number;
    max_attempts: number;
    worker_id: string | null;
  }>;

  if (expired.length === 0) return 0;

  const tx = db.transaction(() => {
    for (const job of expired) {
      if (job.attempts < job.max_attempts) {
        db.prepare(
          `UPDATE publishing_jobs
           SET status = 'pending', stage = 'lease_expired_requeued', lease_token = NULL, lease_expires_at = NULL,
               worker_id = NULL, error = 'Worker lease expired before completion; requeued automatically.', updated_at = ?
           WHERE id = ?`,
        ).run(now, job.id);
      } else {
        db.prepare(
          `UPDATE publishing_jobs
           SET status = 'failed', stage = 'lease_expired_failed', lease_token = NULL, lease_expires_at = NULL,
               error = 'Worker lease expired after maximum attempts.', updated_at = ?
           WHERE id = ?`,
        ).run(now, job.id);
        createNotification(db, {
          ownerUid: job.owner_uid,
          tenantId: job.tenant_id,
          channelId: job.channel_id,
          severity: 'error',
          category: 'worker',
          title: `Local worker job #${job.id} failed`,
          message: 'Worker lease timed out after max retries. Check Windows worker connectivity and Ollama status.',
        });
      }
      if (job.worker_id) {
        db.prepare("UPDATE worker_devices SET status = 'offline', active_job_id = NULL, updated_at = ? WHERE id = ? AND active_job_id = ?").run(
          now,
          job.worker_id,
          job.id,
        );
      }
    }
  });
  tx();
  return expired.length;
}

export function leaseNextWorkerJob(
  db: Database.Database,
  input: {
    workerId: string;
    tenantId: string;
    ownerUid: string;
    supportedJobTypes?: string[];
    hardware?: Record<string, unknown>;
    ollamaModels?: string[];
    activeOllamaModel?: string;
    leaseSeconds?: number;
  },
) {
  reclaimExpiredWorkerLeases(db);

  const now = nowIso();
  const leaseSec = Math.min(900, Math.max(30, input.leaseSeconds || config.workerLeaseSeconds || 120));
  const leaseExpiresAt = new Date(Date.now() + leaseSec * 1000).toISOString();
  const leaseToken = crypto.randomBytes(24).toString('hex');

  const leased = db.transaction(() => {
    db.prepare(
      `UPDATE worker_devices
       SET status = 'online',
           hardware_json = COALESCE(?, hardware_json),
           ollama_models_json = COALESCE(?, ollama_models_json),
           active_ollama_model = CASE WHEN ? != '' THEN ? ELSE active_ollama_model END,
           last_heartbeat_at = ?,
           updated_at = ?
       WHERE id = ? AND tenant_id = ? AND status != 'revoked'`,
    ).run(
      input.hardware ? JSON.stringify(input.hardware) : null,
      input.ollamaModels ? JSON.stringify(input.ollamaModels) : null,
      input.activeOllamaModel || '',
      input.activeOllamaModel || '',
      now,
      now,
      input.workerId,
      input.tenantId,
    );

    const job = db
      .prepare(
        `SELECT *
         FROM publishing_jobs
         WHERE tenant_id = ?
           AND owner_uid = ?
           AND execution_target = 'local_worker'
           AND status = 'pending'
           AND (scheduled_at IS NULL OR scheduled_at <= ?)
           AND (next_retry_at IS NULL OR next_retry_at <= ?)
         ORDER BY created_at ASC, id ASC
         LIMIT 1`,
      )
      .get(input.tenantId, input.ownerUid, now, now) as Record<string, unknown> | undefined;

    if (!job) return null;

    if (
      Array.isArray(input.supportedJobTypes) &&
      input.supportedJobTypes.length > 0 &&
      !input.supportedJobTypes.includes(String(job.job_type))
    ) {
      return null;
    }

    const jobId = Number(job.id);
    const upd = db
      .prepare(
        `UPDATE publishing_jobs
         SET status = 'running',
             stage = 'leased_to_worker',
             worker_id = ?,
             lease_token = ?,
             lease_expires_at = ?,
             heartbeat_at = ?,
             attempts = attempts + 1,
             updated_at = ?
         WHERE id = ? AND status = 'pending'`,
      )
      .run(input.workerId, leaseToken, leaseExpiresAt, now, now, jobId);

    if (upd.changes === 0) return null;

    db.prepare(
      "UPDATE worker_devices SET status = 'busy', active_job_id = ?, render_progress = ?, last_heartbeat_at = ?, updated_at = ? WHERE id = ?",
    ).run(jobId, Number(job.progress || 0), now, now, input.workerId);

    const channel = db
      .prepare('SELECT id, name, platform, language, style, content_kind, tone, content_format, subtitle_style, duration_seconds FROM channels WHERE id = ?')
      .get(Number(job.channel_id)) as Record<string, unknown> | undefined;

    const project = job.content_id
      ? (db
          .prepare('SELECT * FROM content_projects WHERE id = ? AND owner_uid = ?')
          .get(Number(job.content_id), input.ownerUid) as Record<string, unknown> | undefined)
      : undefined;

    const assets = db
      .prepare('SELECT id, asset_type, mime_type, rights, duration_seconds, metadata_json FROM media_assets WHERE channel_id = ? AND owner_uid = ? ORDER BY created_at DESC LIMIT 10')
      .all(Number(job.channel_id), input.ownerUid) as Array<Record<string, unknown>>;

    return {
      job_id: jobId,
      lease_token: leaseToken,
      lease_expires_at: leaseExpiresAt,
      job_type: String(job.job_type),
      channel_id: Number(job.channel_id),
      content_id: job.content_id ? Number(job.content_id) : null,
      idempotency_key: String(job.idempotency_key),
      payload: safeJson(job.payload_json, {}),
      channel: channel || null,
      project: project
        ? {
            id: Number(project.id),
            title: String(project.title || ''),
            hook: String(project.hook || ''),
            topic: String(project.topic || ''),
            language: String(project.language || 'English'),
            duration_seconds: Number(project.duration_seconds || 35),
            content_format: String(project.content_format || 'short'),
            aspect_ratio: String(project.aspect_ratio || '9:16'),
            tone: String(project.tone || ''),
            script: String(project.script || ''),
            subtitle_style: String(project.subtitle_style || 'Bold'),
            scenes: safeJson(project.scenes_json, []),
            chapters: safeJson(project.chapters_json, []),
          }
        : null,
      assets: assets.map((a) => ({
        id: Number(a.id),
        asset_type: String(a.asset_type),
        mime_type: String(a.mime_type),
        rights: String(a.rights),
        duration_seconds: a.duration_seconds ? Number(a.duration_seconds) : null,
        download_path: `/v1/worker/jobs/${jobId}/assets/${a.id}`,
      })),
    };
  })();

  return leased;
}

export function heartbeatWorkerJob(
  db: Database.Database,
  input: {
    jobId: number;
    workerId: string;
    tenantId: string;
    leaseToken: string;
    progress?: number;
    stage?: string;
    logLine?: string;
    hardware?: Record<string, unknown>;
    ollamaModels?: string[];
    activeOllamaModel?: string;
    leaseSeconds?: number;
  },
) {
  const job = db
    .prepare('SELECT id, lease_token, status, logs_json, progress, stage FROM publishing_jobs WHERE id = ? AND tenant_id = ?')
    .get(input.jobId, input.tenantId) as
    | { id: number; lease_token: string | null; status: string; logs_json: string; progress: number; stage: string }
    | undefined;

  if (!job) return { ok: false, status: 404, detail: 'Job not found' };
  if (job.status !== 'running' || !job.lease_token || job.lease_token !== input.leaseToken) {
    return { ok: false, status: 409, detail: 'Job lease is no longer valid or already closed.' };
  }

  const now = nowIso();
  const leaseSec = Math.min(900, Math.max(30, input.leaseSeconds || config.workerLeaseSeconds || 120));
  const nextExpiry = new Date(Date.now() + leaseSec * 1000).toISOString();
  const nextProgress =
    typeof input.progress === 'number' ? Math.min(100, Math.max(0, Math.round(input.progress))) : job.progress;
  const nextStage = input.stage ? input.stage.slice(0, 80) : job.stage;
  const logs = safeJson<string[]>(job.logs_json, []);
  if (input.logLine) {
    logs.push(`[${now}] ${input.logLine.slice(0, 500)}`);
  }

  db.prepare(
    `UPDATE publishing_jobs
     SET lease_expires_at = ?, heartbeat_at = ?, progress = ?, stage = ?, logs_json = ?, updated_at = ?
     WHERE id = ?`,
  ).run(nextExpiry, now, nextProgress, nextStage, JSON.stringify(logs.slice(-60)), now, input.jobId);

  db.prepare(
    `UPDATE worker_devices
     SET status = 'busy',
         hardware_json = COALESCE(?, hardware_json),
         ollama_models_json = COALESCE(?, ollama_models_json),
         active_ollama_model = CASE WHEN ? != '' THEN ? ELSE active_ollama_model END,
         render_progress = ?,
         last_heartbeat_at = ?,
         updated_at = ?
     WHERE id = ? AND tenant_id = ?`,
  ).run(
    input.hardware ? JSON.stringify(input.hardware) : null,
    input.ollamaModels ? JSON.stringify(input.ollamaModels) : null,
    input.activeOllamaModel || '',
    input.activeOllamaModel || '',
    nextProgress,
    now,
    now,
    input.workerId,
    input.tenantId,
  );

  return { ok: true, lease_expires_at: nextExpiry, progress: nextProgress };
}

export function completeWorkerJob(
  db: Database.Database,
  input: {
    jobId: number;
    workerId: string;
    tenantId: string;
    ownerUid: string;
    leaseToken: string;
    result: Record<string, unknown>;
    renderedLocalPath?: string;
    subtitleLocalPath?: string;
  },
) {
  const job = db
    .prepare('SELECT * FROM publishing_jobs WHERE id = ? AND tenant_id = ?')
    .get(input.jobId, input.tenantId) as Record<string, unknown> | undefined;

  if (!job) return { ok: false, status: 404, detail: 'Job not found' };
  if (job.status === 'ready' || job.status === 'published') {
    return { ok: true, idempotent: true, job_id: input.jobId, status: String(job.status) };
  }
  if (job.status !== 'running' || String(job.lease_token || '') !== input.leaseToken) {
    return { ok: false, status: 409, detail: 'Lease token mismatch or job already inactive.' };
  }

  const now = nowIso();
  const contentId = job.content_id ? Number(job.content_id) : null;
  const result = input.result || {};

  const tx = db.transaction(() => {
    if (contentId) {
      const updates: string[] = [];
      const params: unknown[] = [];
      if (typeof result.script === 'string' && result.script.trim()) {
        updates.push('script = ?');
        params.push(result.script.slice(0, 16000));
      }
      if (typeof result.title === 'string' && result.title.trim()) {
        updates.push('title = ?');
        params.push(result.title.trim().slice(0, 200));
      }
      if (typeof result.hook === 'string' && result.hook.trim()) {
        updates.push('hook = ?');
        params.push(result.hook.trim().slice(0, 500));
      }
      if (typeof result.staged_video_url === 'string' && result.staged_video_url.trim()) {
        updates.push('staged_video_url = ?');
        params.push(result.staged_video_url.trim().slice(0, 1500));
      }
      if (typeof result.staged_storage_path === 'string' && result.staged_storage_path.trim()) {
        updates.push('staged_storage_path = ?');
        params.push(result.staged_storage_path.trim().slice(0, 500));
      }
      if (input.renderedLocalPath) {
        updates.push('rendered_path = ?', 'render_encoder = ?');
        params.push(input.renderedLocalPath, String(result.encoder || 'windows_worker_nvenc'));
      }
      if (input.subtitleLocalPath) {
        updates.push('subtitle_path = ?');
        params.push(input.subtitleLocalPath);
      }
      if (typeof result.srt_content === 'string' && result.srt_content.trim() && !input.subtitleLocalPath) {
        const safeUid = input.ownerUid.replace(/[^a-zA-Z0-9_-]/g, '_');
        const dir = path.join(EXPORTS_DIR, safeUid, `channel-${job.channel_id}`);
        fs.mkdirSync(dir, { recursive: true });
        const srtPath = resolveSafePath(EXPORTS_DIR, path.join(dir, `content-${contentId}-worker.srt`));
        fs.writeFileSync(srtPath, result.srt_content.slice(0, 100000), 'utf8');
        updates.push('subtitle_path = ?');
        params.push(srtPath);
      }
      if (updates.length > 0) {
        const nextContentStatus =
          input.renderedLocalPath || typeof result.staged_video_url === 'string' ? 'ready' : 'draft';
        updates.push('status = ?', 'updated_at = ?');
        params.push(nextContentStatus, now, contentId, input.ownerUid);
        db.prepare(`UPDATE content_projects SET ${updates.join(', ')} WHERE id = ? AND owner_uid = ?`).run(...params);
      }
    }

    db.prepare(
      `UPDATE publishing_jobs
       SET status = 'ready', stage = 'worker_completed', progress = 100,
           lease_token = NULL, lease_expires_at = NULL, heartbeat_at = ?,
           result_json = ?, updated_at = ?
       WHERE id = ?`,
    ).run(now, JSON.stringify(result), now, input.jobId);

    db.prepare(
      `UPDATE worker_devices
       SET status = 'online', active_job_id = NULL, render_progress = 100,
           completed_jobs_count = completed_jobs_count + 1, last_heartbeat_at = ?, updated_at = ?
       WHERE id = ? AND tenant_id = ?`,
    ).run(now, now, input.workerId, input.tenantId);
  });
  tx();

  recordUsageEntry(db, {
    ownerUid: input.ownerUid,
    tenantId: input.tenantId,
    channelId: Number(job.channel_id),
    provider: 'local_worker',
    model: String(result.model || 'ollama'),
    operation: String(job.job_type),
    videoSeconds: Number(result.duration_seconds || 0),
    latencyMs: Number(result.duration_ms || 0),
    status: 'ok',
  });
  addOwnerLog(db, input.ownerUid, 'worker', `Windows worker completed ${job.job_type} job #${input.jobId}.`, Number(job.channel_id));
  return { ok: true, idempotent: false, job_id: input.jobId, status: 'ready' };
}

export function failWorkerJob(
  db: Database.Database,
  input: {
    jobId: number;
    workerId: string;
    tenantId: string;
    ownerUid: string;
    leaseToken: string;
    errorMessage: string;
    retryable?: boolean;
  },
) {
  const job = db
    .prepare('SELECT id, channel_id, attempts, max_attempts, lease_token, status FROM publishing_jobs WHERE id = ? AND tenant_id = ?')
    .get(input.jobId, input.tenantId) as
    | { id: number; channel_id: number; attempts: number; max_attempts: number; lease_token: string | null; status: string }
    | undefined;

  if (!job) return { ok: false, status: 404, detail: 'Job not found' };
  if (job.status !== 'running' || job.lease_token !== input.leaseToken) {
    return { ok: false, status: 409, detail: 'Lease token mismatch or job not running.' };
  }

  const now = nowIso();
  const canRetry = Boolean(input.retryable) && job.attempts < job.max_attempts;
  const nextRetry = canRetry ? new Date(Date.now() + 30_000 * job.attempts).toISOString() : null;
  const nextStatus = canRetry ? 'pending' : 'failed';

  const tx = db.transaction(() => {
    db.prepare(
      `UPDATE publishing_jobs
       SET status = ?, stage = ?, error = ?, next_retry_at = ?,
           lease_token = NULL, lease_expires_at = NULL, updated_at = ?
       WHERE id = ?`,
    ).run(
      nextStatus,
      canRetry ? 'worker_retry_scheduled' : 'worker_failed',
      input.errorMessage.slice(0, 1000),
      nextRetry,
      now,
      input.jobId,
    );

    db.prepare(
      `UPDATE worker_devices
       SET status = 'online', active_job_id = NULL, render_progress = 0,
           failed_jobs_count = failed_jobs_count + 1, last_error = ?, last_heartbeat_at = ?, updated_at = ?
       WHERE id = ? AND tenant_id = ?`,
    ).run(input.errorMessage.slice(0, 500), now, now, input.workerId, input.tenantId);
  });
  tx();

  if (!canRetry) {
    createNotification(db, {
      ownerUid: input.ownerUid,
      tenantId: input.tenantId,
      channelId: job.channel_id,
      severity: 'error',
      category: 'worker',
      title: `Worker job #${input.jobId} failed`,
      message: input.errorMessage.slice(0, 500),
    });
  }
  addOwnerLog(db, input.ownerUid, 'worker', `Worker job #${input.jobId} failed (${nextStatus}): ${input.errorMessage}`, job.channel_id, 'ERROR');
  return { ok: true, status: nextStatus, next_retry_at: nextRetry };
}

function safeJson<T>(raw: unknown, fallback: T): T {
  try {
    if (typeof raw === 'string' && raw.trim()) {
      return JSON.parse(raw) as T;
    }
  } catch {
    // ignore
  }
  return fallback;
}
