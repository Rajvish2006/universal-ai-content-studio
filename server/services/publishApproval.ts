import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { asDbClient, type DbClient } from '../db/client.ts';

export type PublishPlatform = 'youtube' | 'instagram';
export type ApprovalDecision = 'approved' | 'rejected' | 'revoked';

const ALLOWED_HUMAN_ROLES = new Set([
  'admin',
  'creator',
  'user',
  'Super Admin',
  'Tenant Admin',
  'Channel Manager',
]);

const FORBIDDEN_ACTOR_PREFIXES = ['worker:', 'agent:', 'system:', 'cron:'];

export class PublishApprovalError extends Error {
  status = 403;
  code: string;

  constructor(code: string, message: string, status = 403) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export function ensurePublishApprovalsTableSync(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS publish_approvals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id TEXT NOT NULL DEFAULT '',
      owner_uid TEXT NOT NULL,
      channel_id INTEGER NOT NULL,
      content_id INTEGER NOT NULL,
      platform TEXT NOT NULL CHECK (platform IN ('youtube', 'instagram')),
      content_sha256 TEXT NOT NULL,
      approver_uid TEXT NOT NULL,
      approver_role TEXT NOT NULL,
      decision TEXT NOT NULL CHECK (decision IN ('approved', 'rejected', 'revoked')),
      note TEXT NOT NULL DEFAULT '',
      approved_at TEXT NOT NULL,
      expires_at TEXT,
      consumed_by_job_id INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_publish_approvals_lookup
      ON publish_approvals (content_id, platform, decision, approved_at DESC);
  `);
}

/**
 * Computes a deterministic SHA-256 hash tying an explicit human approval to the
 * exact video artifact, title, caption, script, and target platform/channel.
 * Any post-approval edit invalidates the hash and requires re-approval.
 */
export function computePublishContentHash(input: {
  contentId: number;
  channelId: number;
  platform: PublishPlatform;
  title: string;
  caption: string;
  script?: string;
  mediaSha256?: string;
  renderedPath?: string;
}): string {
  const canonical = JSON.stringify({
    contentId: Number(input.contentId),
    channelId: Number(input.channelId),
    platform: input.platform,
    title: String(input.title || '').trim(),
    caption: String(input.caption || '').trim(),
    script: String(input.script || '').trim(),
    mediaSha256: String(input.mediaSha256 || '').trim(),
    renderedPath: String(input.renderedPath || '').trim(),
  });
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

function assertHumanActor(approverUid: string, approverRole: string, actorType?: string): void {
  const cleanUid = String(approverUid || '').trim();
  const cleanRole = String(approverRole || '').trim();
  if (!cleanUid) {
    throw new PublishApprovalError('MISSING_APPROVER', 'Explicit authenticated human approver UID is required.');
  }
  if (actorType && actorType !== 'human') {
    throw new PublishApprovalError(
      'NON_HUMAN_APPROVAL_BLOCKED',
      `Review Mode forbids "${actorType}" actors from approving publishing operations.`,
    );
  }
  if (FORBIDDEN_ACTOR_PREFIXES.some((p) => cleanUid.toLowerCase().startsWith(p))) {
    throw new PublishApprovalError(
      'NON_HUMAN_APPROVAL_BLOCKED',
      'Automated agents, workers, and cron jobs cannot approve publishing in Review Mode.',
    );
  }
  if (!ALLOWED_HUMAN_ROLES.has(cleanRole)) {
    throw new PublishApprovalError(
      'INSUFFICIENT_APPROVER_ROLE',
      `Role "${cleanRole}" is not authorized to approve publishing operations.`,
    );
  }
}

export function recordHumanPublishApproval(
  db: Database.Database,
  params: {
    tenantId?: string;
    ownerUid: string;
    channelId: number;
    contentId: number;
    platform: PublishPlatform;
    contentSha256: string;
    approverUid: string;
    approverRole: string;
    actorType?: 'human' | 'agent' | 'worker' | 'system';
    decision: ApprovalDecision;
    note?: string;
    ttlSeconds?: number;
  },
): { id: number; approvedAt: string; expiresAt: string | null } {
  ensurePublishApprovalsTableSync(db);
  assertHumanActor(params.approverUid, params.approverRole, params.actorType || 'human');

  if (!/^[a-f0-9]{64}$/.test(params.contentSha256)) {
    throw new PublishApprovalError('INVALID_CONTENT_HASH', 'A valid SHA-256 content hash is required.', 422);
  }

  const now = new Date();
  const approvedAt = now.toISOString();
  const expiresAt =
    typeof params.ttlSeconds === 'number' && params.ttlSeconds > 0
      ? new Date(now.getTime() + params.ttlSeconds * 1000).toISOString()
      : null;

  const info = db
    .prepare(
      `INSERT INTO publish_approvals
        (tenant_id, owner_uid, channel_id, content_id, platform, content_sha256,
         approver_uid, approver_role, decision, note, approved_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      String(params.tenantId || ''),
      params.ownerUid,
      params.channelId,
      params.contentId,
      params.platform,
      params.contentSha256,
      params.approverUid,
      params.approverRole,
      params.decision,
      String(params.note || '').slice(0, 500),
      approvedAt,
      expiresAt,
    );

  return { id: Number(info.lastInsertRowid), approvedAt, expiresAt };
}

/**
 * Non-bypassable backend Review Mode gate.
 * Ignores frontend controls and legacy agent_auto_approve flags completely.
 * Must be called inside publishing services before uploading to YouTube or Instagram.
 */
export function assertHumanPublishApproval(
  db: Database.Database,
  params: {
    ownerUid: string;
    channelId: number;
    contentId: number;
    platform: PublishPlatform;
    contentSha256: string;
  },
): { approvalId: number; approverUid: string; approvedAt: string } {
  ensurePublishApprovalsTableSync(db);

  const latest = db
    .prepare(
      `SELECT id, approver_uid, approver_role, decision, content_sha256, approved_at, expires_at
       FROM publish_approvals
       WHERE owner_uid = ? AND channel_id = ? AND content_id = ? AND platform = ?
       ORDER BY id DESC
       LIMIT 1`,
    )
    .get(params.ownerUid, params.channelId, params.contentId, params.platform) as
    | {
        id: number;
        approver_uid: string;
        approver_role: string;
        decision: ApprovalDecision;
        content_sha256: string;
        approved_at: string;
        expires_at: string | null;
      }
    | undefined;

  if (!latest) {
    throw new PublishApprovalError(
      'APPROVAL_REQUIRED',
      'Review Mode requires an explicit human approval record before publishing.',
    );
  }
  assertHumanActor(latest.approver_uid, latest.approver_role, 'human');

  if (latest.decision !== 'approved') {
    throw new PublishApprovalError(
      'APPROVAL_NOT_GRANTED',
      `Latest review decision is "${latest.decision}". Explicit re-approval is required before publishing.`,
    );
  }
  if (latest.content_sha256 !== params.contentSha256) {
    throw new PublishApprovalError(
      'APPROVAL_STALE_HASH',
      'Video or metadata changed after approval. Re-approve the updated version before publishing.',
      409,
    );
  }
  if (latest.expires_at && Date.parse(latest.expires_at) <= Date.now()) {
    throw new PublishApprovalError(
      'APPROVAL_EXPIRED',
      'Human publish approval has expired. Approve again before publishing.',
    );
  }

  return {
    approvalId: latest.id,
    approverUid: latest.approver_uid,
    approvedAt: latest.approved_at,
  };
}

export async function recordHumanPublishApprovalAsync(
  dbOrClient: Database.Database | DbClient,
  params: {
    tenantId?: string;
    ownerUid: string;
    channelId: number;
    contentId: number;
    platform: PublishPlatform;
    contentSha256: string;
    approverUid: string;
    approverRole: string;
    actorType?: 'human' | 'agent' | 'worker' | 'system';
    decision: ApprovalDecision;
    note?: string;
    ttlSeconds?: number;
  },
): Promise<{ id: number; approvedAt: string; expiresAt: string | null }> {
  if (!('dialect' in dbOrClient)) {
    ensurePublishApprovalsTableSync(dbOrClient);
  }
  assertHumanActor(params.approverUid, params.approverRole, params.actorType || 'human');

  if (!/^[a-f0-9]{64}$/.test(params.contentSha256)) {
    throw new PublishApprovalError('INVALID_CONTENT_HASH', 'A valid SHA-256 content hash is required.', 422);
  }

  const client = asDbClient(dbOrClient);
  const now = new Date();
  const approvedAt = now.toISOString();
  const expiresAt =
    typeof params.ttlSeconds === 'number' && params.ttlSeconds > 0
      ? new Date(now.getTime() + params.ttlSeconds * 1000).toISOString()
      : null;

  const insertSql =
    client.dialect === 'postgres'
      ? `INSERT INTO publish_approvals
          (tenant_id, owner_uid, channel_id, content_id, platform, content_sha256,
           approver_uid, approver_role, decision, note, approved_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         RETURNING id`
      : `INSERT INTO publish_approvals
          (tenant_id, owner_uid, channel_id, content_id, platform, content_sha256,
           approver_uid, approver_role, decision, note, approved_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

  const info = await client.run(insertSql, [
    String(params.tenantId || ''),
    params.ownerUid,
    params.channelId,
    params.contentId,
    params.platform,
    params.contentSha256,
    params.approverUid,
    params.approverRole,
    params.decision,
    String(params.note || '').slice(0, 500),
    approvedAt,
    expiresAt,
  ]);

  if (info.lastInsertRowid === null || info.lastInsertRowid === undefined) {
    throw new PublishApprovalError('APPROVAL_WRITE_FAILED', 'Failed to persist publish approval record.', 500);
  }
  return { id: Number(info.lastInsertRowid), approvedAt, expiresAt };
}

export async function assertHumanPublishApprovalAsync(
  dbOrClient: Database.Database | DbClient,
  params: {
    ownerUid: string;
    channelId: number;
    contentId: number;
    platform: PublishPlatform;
    contentSha256: string;
  },
): Promise<{ approvalId: number; approverUid: string; approvedAt: string }> {
  if (!('dialect' in dbOrClient)) {
    ensurePublishApprovalsTableSync(dbOrClient);
  }
  const client = asDbClient(dbOrClient);

  const latest = await client.get<{
    id: number | string;
    approver_uid: string;
    approver_role: string;
    decision: ApprovalDecision;
    content_sha256: string;
    approved_at: string;
    expires_at: string | null;
  }>(
    `SELECT id, approver_uid, approver_role, decision, content_sha256, approved_at, expires_at
     FROM publish_approvals
     WHERE owner_uid = ? AND channel_id = ? AND content_id = ? AND platform = ?
     ORDER BY id DESC
     LIMIT 1`,
    [params.ownerUid, params.channelId, params.contentId, params.platform],
  );

  if (!latest) {
    throw new PublishApprovalError(
      'APPROVAL_REQUIRED',
      'Review Mode requires an explicit human approval record before publishing.',
    );
  }
  assertHumanActor(latest.approver_uid, latest.approver_role, 'human');

  if (latest.decision !== 'approved') {
    throw new PublishApprovalError(
      'APPROVAL_NOT_GRANTED',
      `Latest review decision is "${latest.decision}". Explicit re-approval is required before publishing.`,
    );
  }
  if (latest.content_sha256 !== params.contentSha256) {
    throw new PublishApprovalError(
      'APPROVAL_STALE_HASH',
      'Video or metadata changed after approval. Re-approve the updated version before publishing.',
      409,
    );
  }
  if (latest.expires_at && Date.parse(latest.expires_at) <= Date.now()) {
    throw new PublishApprovalError(
      'APPROVAL_EXPIRED',
      'Human publish approval has expired. Approve again before publishing.',
    );
  }

  return {
    approvalId: Number(latest.id),
    approverUid: latest.approver_uid,
    approvedAt: latest.approved_at,
  };
}
