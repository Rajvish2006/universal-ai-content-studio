import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { config } from '../config.ts';
import { asDbClient, type DbClient } from '../db/client.ts';
import { nowIso } from '../db.ts';
import { recordAuditLog, recordAuditLogAsync } from './tenant.ts';

export interface VerifiedMetaSignedRequest {
  userId: string;
  issuedAt: number | null;
  algorithm: string;
  rawPayload: Record<string, unknown>;
}

export interface DataDeletionRecord {
  id: number;
  confirmation_code: string;
  signed_request_hash: string;
  meta_user_id: string;
  status: 'pending' | 'completed' | 'failed';
  revoked_accounts_count: number;
  affected_tenants_json: string;
  error_message: string | null;
  requested_at: string;
  completed_at: string | null;
  updated_at: string;
}

function base64UrlDecode(input: string): Buffer {
  const normalized = input.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  return Buffer.from(padded, 'base64');
}

export function getConfiguredMetaAppSecrets(): string[] {
  const candidates = [
    config.metaAppSecret,
    process.env.INSTAGRAM_APP_SECRET || '',
  ]
    .map((s) => s.trim())
    .filter(Boolean);
  return Array.from(new Set(candidates));
}

export function hashSignedRequest(signedRequest: string): string {
  return crypto.createHash('sha256').update(signedRequest.trim()).digest('hex');
}

export function parseAndVerifyMetaSignedRequest(
  signedRequest: string,
  appSecrets: string[] = getConfiguredMetaAppSecrets(),
): VerifiedMetaSignedRequest {
  if (!signedRequest || typeof signedRequest !== 'string') {
    throw Object.assign(new Error('Missing signed_request parameter.'), { status: 400 });
  }
  if (!appSecrets.length) {
    throw Object.assign(
      new Error('Meta app secret is not configured on the server; cannot verify signed_request.'),
      { status: 503 },
    );
  }

  const parts = signedRequest.trim().split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw Object.assign(new Error('Malformed signed_request format.'), { status: 400 });
  }

  const [encodedSig, encodedPayload] = parts;
  let receivedSig: Buffer;
  let payloadText: string;
  let payloadObj: Record<string, unknown>;
  try {
    receivedSig = base64UrlDecode(encodedSig);
    payloadText = base64UrlDecode(encodedPayload).toString('utf8');
    payloadObj = JSON.parse(payloadText) as Record<string, unknown>;
  } catch {
    throw Object.assign(new Error('Invalid base64url or JSON payload in signed_request.'), { status: 400 });
  }

  const algorithm = String(payloadObj.algorithm || '').toUpperCase();
  if (algorithm !== 'HMAC-SHA256') {
    throw Object.assign(new Error(`Unsupported signed_request algorithm: ${algorithm || 'missing'}.`), { status: 400 });
  }

  let signatureValid = false;
  for (const secret of appSecrets) {
    const expectedSig = crypto.createHmac('sha256', secret).update(encodedPayload).digest();
    if (expectedSig.length === receivedSig.length && crypto.timingSafeEqual(expectedSig, receivedSig)) {
      signatureValid = true;
      break;
    }
  }
  if (!signatureValid) {
    throw Object.assign(new Error('Invalid signed_request signature.'), { status: 401 });
  }

  const userId = String(payloadObj.user_id || '').trim();
  if (!userId || userId.length > 128) {
    throw Object.assign(new Error('signed_request payload is missing a valid user_id.'), { status: 400 });
  }

  const issuedAtNum = Number(payloadObj.issued_at);
  const issuedAt = Number.isFinite(issuedAtNum) && issuedAtNum > 0 ? Math.floor(issuedAtNum) : null;

  return {
    userId,
    issuedAt,
    algorithm,
    rawPayload: payloadObj,
  };
}

export function executeMetaDataDeletionRequest(
  db: Database.Database,
  params: {
    metaUserId: string;
    signedRequestHash: string;
    baseUrl: string;
  },
): {
  confirmation_code: string;
  url: string;
  status: 'pending' | 'completed' | 'failed';
  revoked_accounts_count: number;
  idempotent_replay: boolean;
} {
  const cleanUserId = params.metaUserId.trim();
  const baseUrl = params.baseUrl.replace(/\/+$/, '');

  // Safe idempotent replay: return existing record if identical signed_request was already processed
  const existingByHash = db
    .prepare('SELECT * FROM data_deletion_requests WHERE signed_request_hash = ? LIMIT 1')
    .get(params.signedRequestHash) as DataDeletionRecord | undefined;

  if (existingByHash && existingByHash.status === 'completed') {
    return {
      confirmation_code: existingByHash.confirmation_code,
      url: `${baseUrl}/data-deletion?code=${encodeURIComponent(existingByHash.confirmation_code)}`,
      status: existingByHash.status,
      revoked_accounts_count: existingByHash.revoked_accounts_count,
      idempotent_replay: true,
    };
  }

  const ts = nowIso();
  const confirmationCode = existingByHash?.confirmation_code || `del_${crypto.randomBytes(10).toString('hex')}`;

  if (!existingByHash) {
    db.prepare(
      `INSERT INTO data_deletion_requests (
         confirmation_code, signed_request_hash, meta_user_id, status,
         revoked_accounts_count, affected_tenants_json, requested_at, updated_at
       ) VALUES (?, ?, ?, 'pending', 0, '[]', ?, ?)`,
    ).run(confirmationCode, params.signedRequestHash, cleanUserId, ts, ts);
  } else {
    db.prepare("UPDATE data_deletion_requests SET status = 'pending', error_message = NULL, updated_at = ? WHERE id = ?").run(
      ts,
      existingByHash.id,
    );
  }

  try {
    const affectedTenants = new Set<string>();
    let revokedCount = 0;

    const tx = db.transaction(() => {
      // Match strictly on Meta platform_accounts belonging to this exact Meta user/account ID.
      // Never touch YouTube accounts or unrelated Instagram accounts belonging to other users/tenants.
      const matched = db
        .prepare(
          `SELECT id, owner_uid, tenant_id, channel_id, account_id
           FROM platform_accounts
           WHERE platform = 'instagram' AND account_id = ?`,
        )
        .all(cleanUserId) as Array<{
        id: number;
        owner_uid: string;
        tenant_id: string;
        channel_id: number;
        account_id: string;
      }>;

      const revokeStmt = db.prepare(
        `UPDATE platform_accounts
         SET connected = 0,
             token_ciphertext = NULL,
             granted_scopes = '',
             expires_at = NULL,
             last_refreshed_at = NULL,
             last_error = 'Cleared via Meta data deletion callback',
             updated_at = ?
         WHERE id = ?`,
      );

      for (const row of matched) {
        revokeStmt.run(ts, row.id);
        revokedCount += 1;
        if (row.tenant_id) affectedTenants.add(row.tenant_id);

        recordAuditLog(db, {
          tenantId: row.tenant_id || undefined,
          actorUid: 'meta_data_deletion_callback',
          actorRole: 'system',
          action: 'meta_data_deletion_revoked_account',
          resourceType: 'platform_account',
          resourceId: String(row.channel_id),
          details: {
            confirmation_code: confirmationCode,
            platform: 'instagram',
            meta_user_id_hash: crypto.createHash('sha256').update(cleanUserId).digest('hex').slice(0, 16),
          },
        });
      }

      db.prepare(
        `UPDATE data_deletion_requests
         SET status = 'completed',
             revoked_accounts_count = ?,
             affected_tenants_json = ?,
             completed_at = ?,
             updated_at = ?
         WHERE confirmation_code = ?`,
      ).run(revokedCount, JSON.stringify(Array.from(affectedTenants)), ts, ts, confirmationCode);

      if (matched.length === 0) {
        recordAuditLog(db, {
          actorUid: 'meta_data_deletion_callback',
          actorRole: 'system',
          action: 'meta_data_deletion_completed_no_match',
          resourceType: 'data_deletion_request',
          resourceId: confirmationCode,
          details: {
            meta_user_id_hash: crypto.createHash('sha256').update(cleanUserId).digest('hex').slice(0, 16),
          },
        });
      }
    });
    tx();

    return {
      confirmation_code: confirmationCode,
      url: `${baseUrl}/data-deletion?code=${encodeURIComponent(confirmationCode)}`,
      status: 'completed',
      revoked_accounts_count: revokedCount,
      idempotent_replay: false,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message.slice(0, 400) : 'Deletion processing failed.';
    db.prepare(
      "UPDATE data_deletion_requests SET status = 'failed', error_message = ?, updated_at = ? WHERE confirmation_code = ?",
    ).run(msg, nowIso(), confirmationCode);
    throw err;
  }
}

export function getDataDeletionStatusByCode(
  db: Database.Database,
  confirmationCode: string,
): Pick<
  DataDeletionRecord,
  'confirmation_code' | 'status' | 'revoked_accounts_count' | 'requested_at' | 'completed_at' | 'updated_at'
> | null {
  const clean = String(confirmationCode || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
  if (!clean) return null;
  const row = db
    .prepare(
      `SELECT confirmation_code, status, revoked_accounts_count, requested_at, completed_at, updated_at
       FROM data_deletion_requests
       WHERE confirmation_code = ?
       LIMIT 1`,
    )
    .get(clean) as
    | Pick<
        DataDeletionRecord,
        'confirmation_code' | 'status' | 'revoked_accounts_count' | 'requested_at' | 'completed_at' | 'updated_at'
      >
    | undefined;
  return row || null;
}

export function listRecentDataDeletionRequests(
  db: Database.Database,
  limit = 50,
): Array<
  Pick<
    DataDeletionRecord,
    'id' | 'confirmation_code' | 'status' | 'revoked_accounts_count' | 'requested_at' | 'completed_at' | 'updated_at'
  > & { meta_user_id_masked: string }
> {
  const safeLimit = Math.min(200, Math.max(1, Math.round(limit)));
  const rows = db
    .prepare(
      `SELECT id, confirmation_code, meta_user_id, status, revoked_accounts_count, requested_at, completed_at, updated_at
       FROM data_deletion_requests
       ORDER BY requested_at DESC
       LIMIT ?`,
    )
    .all(safeLimit) as Array<DataDeletionRecord>;

  return rows.map((r) => {
    const uid = String(r.meta_user_id || '');
    const masked = uid.length <= 4 ? '****' : `${'*'.repeat(Math.min(8, uid.length - 4))}${uid.slice(-4)}`;
    return {
      id: r.id,
      confirmation_code: r.confirmation_code,
      meta_user_id_masked: masked,
      status: r.status,
      revoked_accounts_count: r.revoked_accounts_count,
      requested_at: r.requested_at,
      completed_at: r.completed_at,
      updated_at: r.updated_at,
    };
  });
}

export async function executeMetaDataDeletionRequestAsync(
  dbOrClient: Database.Database | DbClient,
  params: {
    metaUserId: string;
    signedRequestHash: string;
    baseUrl: string;
  },
): Promise<{
  confirmation_code: string;
  url: string;
  status: 'pending' | 'completed' | 'failed';
  revoked_accounts_count: number;
  idempotent_replay: boolean;
}> {
  const client = asDbClient(dbOrClient);
  const cleanUserId = params.metaUserId.trim();
  const baseUrl = params.baseUrl.replace(/\/+$/, '');
  const ts = nowIso();

  let confirmationCode = '';
  try {
    const outcome = await client.transaction(async (tx) => {
      const selectSql =
        tx.dialect === 'postgres'
          ? 'SELECT * FROM data_deletion_requests WHERE signed_request_hash = ? LIMIT 1 FOR UPDATE'
          : 'SELECT * FROM data_deletion_requests WHERE signed_request_hash = ? LIMIT 1';
      const existing = await tx.get<DataDeletionRecord>(selectSql, [params.signedRequestHash]);

      if (existing && existing.status === 'completed') {
        return {
          confirmation_code: existing.confirmation_code,
          url: `${baseUrl}/data-deletion?code=${encodeURIComponent(existing.confirmation_code)}`,
          status: existing.status,
          revoked_accounts_count: Number(existing.revoked_accounts_count || 0),
          idempotent_replay: true,
        };
      }

      confirmationCode = existing?.confirmation_code || `del_${crypto.randomBytes(10).toString('hex')}`;
      if (!existing) {
        const emptyTenantsExpr = tx.dialect === 'postgres' ? "'[]'::jsonb" : "'[]'";
        await tx.run(
          `INSERT INTO data_deletion_requests (
             confirmation_code, signed_request_hash, meta_user_id, status,
             revoked_accounts_count, affected_tenants_json, requested_at, updated_at
           ) VALUES (?, ?, ?, 'pending', 0, ${emptyTenantsExpr}, ?, ?)`,
          [confirmationCode, params.signedRequestHash, cleanUserId, ts, ts],
        );
      } else {
        await tx.run(
          "UPDATE data_deletion_requests SET status = 'pending', error_message = NULL, updated_at = ? WHERE id = ?",
          [ts, existing.id],
        );
      }

      const affectedTenants = new Set<string>();
      let revokedCount = 0;

      // Strictly scoped to Instagram accounts matching this exact Meta user/account ID.
      const matched = await tx.all<{
        id: number | string;
        owner_uid: string;
        tenant_id: string;
        channel_id: number | string;
        account_id: string;
      }>(
        `SELECT id, owner_uid, tenant_id, channel_id, account_id
         FROM platform_accounts
         WHERE platform = 'instagram' AND account_id = ?`,
        [cleanUserId],
      );

      for (const row of matched) {
        await tx.run(
          `UPDATE platform_accounts
           SET connected = 0,
               token_ciphertext = NULL,
               granted_scopes = '',
               expires_at = NULL,
               last_refreshed_at = NULL,
               last_error = 'Cleared via Meta data deletion callback',
               updated_at = ?
           WHERE id = ?`,
          [ts, row.id],
        );
        revokedCount += 1;
        if (row.tenant_id) affectedTenants.add(row.tenant_id);

        await recordAuditLogAsync(tx, {
          tenantId: row.tenant_id || undefined,
          actorUid: 'meta_data_deletion_callback',
          actorRole: 'system',
          action: 'meta_data_deletion_revoked_account',
          resourceType: 'platform_account',
          resourceId: String(row.channel_id),
          details: {
            confirmation_code: confirmationCode,
            platform: 'instagram',
            meta_user_id_hash: crypto.createHash('sha256').update(cleanUserId).digest('hex').slice(0, 16),
          },
        });
      }

      const tenantsExpr = tx.dialect === 'postgres' ? '?::jsonb' : '?';
      await tx.run(
        `UPDATE data_deletion_requests
         SET status = 'completed',
             revoked_accounts_count = ?,
             affected_tenants_json = ${tenantsExpr},
             completed_at = ?,
             updated_at = ?
         WHERE confirmation_code = ?`,
        [revokedCount, JSON.stringify(Array.from(affectedTenants)), ts, ts, confirmationCode],
      );

      if (matched.length === 0) {
        await recordAuditLogAsync(tx, {
          actorUid: 'meta_data_deletion_callback',
          actorRole: 'system',
          action: 'meta_data_deletion_completed_no_match',
          resourceType: 'data_deletion_request',
          resourceId: confirmationCode,
          details: {
            meta_user_id_hash: crypto.createHash('sha256').update(cleanUserId).digest('hex').slice(0, 16),
          },
        });
      }

      return {
        confirmation_code: confirmationCode,
        url: `${baseUrl}/data-deletion?code=${encodeURIComponent(confirmationCode)}`,
        status: 'completed' as const,
        revoked_accounts_count: revokedCount,
        idempotent_replay: false,
      };
    });

    return outcome;
  } catch (err) {
    if (confirmationCode) {
      const msg = err instanceof Error ? err.message.slice(0, 400) : 'Deletion processing failed.';
      await client.run(
        "UPDATE data_deletion_requests SET status = 'failed', error_message = ?, updated_at = ? WHERE confirmation_code = ?",
        [msg, nowIso(), confirmationCode],
      );
    }
    throw err;
  }
}

export async function getDataDeletionStatusByCodeAsync(
  dbOrClient: Database.Database | DbClient,
  confirmationCode: string,
): Promise<Pick<
  DataDeletionRecord,
  'confirmation_code' | 'status' | 'revoked_accounts_count' | 'requested_at' | 'completed_at' | 'updated_at'
> | null> {
  const clean = String(confirmationCode || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
  if (!clean) return null;
  const client = asDbClient(dbOrClient);
  const row = await client.get<
    Pick<
      DataDeletionRecord,
      'confirmation_code' | 'status' | 'revoked_accounts_count' | 'requested_at' | 'completed_at' | 'updated_at'
    >
  >(
    `SELECT confirmation_code, status, revoked_accounts_count, requested_at, completed_at, updated_at
     FROM data_deletion_requests
     WHERE confirmation_code = ?
     LIMIT 1`,
    [clean],
  );
  if (!row) return null;
  return {
    ...row,
    revoked_accounts_count: Number(row.revoked_accounts_count || 0),
  };
}

export async function listRecentDataDeletionRequestsAsync(
  dbOrClient: Database.Database | DbClient,
  limit = 50,
): Promise<
  Array<
    Pick<
      DataDeletionRecord,
      'id' | 'confirmation_code' | 'status' | 'revoked_accounts_count' | 'requested_at' | 'completed_at' | 'updated_at'
    > & { meta_user_id_masked: string }
  >
> {
  const safeLimit = Math.min(200, Math.max(1, Math.round(limit)));
  const client = asDbClient(dbOrClient);
  const rows = await client.all<DataDeletionRecord>(
    `SELECT id, confirmation_code, meta_user_id, status, revoked_accounts_count, requested_at, completed_at, updated_at
     FROM data_deletion_requests
     ORDER BY requested_at DESC
     LIMIT ?`,
    [safeLimit],
  );

  return rows.map((r) => {
    const uid = String(r.meta_user_id || '');
    const masked = uid.length <= 4 ? '****' : `${'*'.repeat(Math.min(8, uid.length - 4))}${uid.slice(-4)}`;
    return {
      id: Number(r.id),
      confirmation_code: r.confirmation_code,
      meta_user_id_masked: masked,
      status: r.status,
      revoked_accounts_count: Number(r.revoked_accounts_count || 0),
      requested_at: r.requested_at,
      completed_at: r.completed_at,
      updated_at: r.updated_at,
    };
  });
}
