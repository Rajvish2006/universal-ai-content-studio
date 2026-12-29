import assert from 'node:assert/strict';
import test from 'node:test';
import type { DbClient, DbRunResult } from '../server/db/client.ts';
import { ensureDefaultTenantForUserAsync, openInitializedDatabase } from '../server/db.ts';
import {
  assertHumanPublishApprovalAsync,
  computePublishContentHash,
  PublishApprovalError,
  recordHumanPublishApprovalAsync,
} from '../server/services/publishApproval.ts';
import {
  addOrUpdateTenantMemberAsync,
  listTenantMembersAsync,
  recordAuditLogAsync,
  resolveTenantContextAsync,
} from '../server/services/tenant.ts';
import {
  executeMetaDataDeletionRequestAsync,
  getDataDeletionStatusByCodeAsync,
  listRecentDataDeletionRequestsAsync,
} from '../server/services/dataDeletion.ts';
import {
  getWorkerAndQueueHealthAsync,
  reconcileOrphanedQueuedVideosAsync,
} from '../server/services/backup.ts';

function createRecordingPgClient(handlers: {
  get?: (sql: string, params: readonly unknown[]) => unknown;
  all?: (sql: string, params: readonly unknown[]) => unknown[];
  run?: (sql: string, params: readonly unknown[]) => DbRunResult;
}): { client: DbClient; queries: Array<{ op: string; sql: string; params: readonly unknown[] }> } {
  const queries: Array<{ op: string; sql: string; params: readonly unknown[] }> = [];
  const client: DbClient = {
    dialect: 'postgres',
    async get<T>(sql: string, params: readonly unknown[] = []): Promise<T | undefined> {
      queries.push({ op: 'get', sql, params });
      return handlers.get ? (handlers.get(sql, params) as T | undefined) : undefined;
    },
    async all<T>(sql: string, params: readonly unknown[] = []): Promise<T[]> {
      queries.push({ op: 'all', sql, params });
      return handlers.all ? (handlers.all(sql, params) as T[]) : [];
    },
    async run(sql: string, params: readonly unknown[] = []): Promise<DbRunResult> {
      queries.push({ op: 'run', sql, params });
      return handlers.run ? handlers.run(sql, params) : { changes: 1, lastInsertRowid: null };
    },
    async exec(sql: string): Promise<void> {
      queries.push({ op: 'exec', sql, params: [] });
    },
    async transaction<T>(fn: (tx: DbClient) => Promise<T>): Promise<T> {
      return fn(client);
    },
  };
  return { client, queries };
}

test('Batch 3B: publishApproval async enforces Review Mode and emits PG RETURNING id with no runtime DDL', async () => {
  const db = openInitializedDatabase(':memory:');
  try {
    const sha = computePublishContentHash({
      contentId: 10,
      channelId: 1,
      platform: 'youtube',
      title: 'Test Title',
      caption: 'Test Caption',
      script: 'Hello world',
    });

    // Non-human actor blocked
    await assert.rejects(
      () =>
        recordHumanPublishApprovalAsync(db, {
          tenantId: 'ten_a',
          ownerUid: 'u1',
          channelId: 1,
          contentId: 10,
          platform: 'youtube',
          contentSha256: sha,
          approverUid: 'agent:auto',
          approverRole: 'creator',
          decision: 'approved',
        }),
      (e: unknown) => e instanceof PublishApprovalError && e.code === 'NON_HUMAN_APPROVAL_BLOCKED',
    );

    const saved = await recordHumanPublishApprovalAsync(db, {
      tenantId: 'ten_a',
      ownerUid: 'u1',
      channelId: 1,
      contentId: 10,
      platform: 'youtube',
      contentSha256: sha,
      approverUid: 'u1',
      approverRole: 'creator',
      actorType: 'human',
      decision: 'approved',
      ttlSeconds: 3600,
    });
    assert.ok(saved.id > 0);

    const verified = await assertHumanPublishApprovalAsync(db, {
      ownerUid: 'u1',
      channelId: 1,
      contentId: 10,
      platform: 'youtube',
      contentSha256: sha,
    });
    assert.equal(verified.approvalId, saved.id);

    // Stale hash blocked with 409
    await assert.rejects(
      () =>
        assertHumanPublishApprovalAsync(db, {
          ownerUid: 'u1',
          channelId: 1,
          contentId: 10,
          platform: 'youtube',
          contentSha256: '0'.repeat(64),
        }),
      (e: unknown) => e instanceof PublishApprovalError && e.code === 'APPROVAL_STALE_HASH' && e.status === 409,
    );

    // PostgreSQL compatibility: no CREATE TABLE DDL, uses RETURNING id, coerces string BIGINT id
    const { client, queries } = createRecordingPgClient({
      run: () => ({ changes: 1, lastInsertRowid: '42' }),
      get: () => ({
        id: '42',
        approver_uid: 'u1',
        approver_role: 'Tenant Admin',
        decision: 'approved',
        content_sha256: sha,
        approved_at: new Date().toISOString(),
        expires_at: null,
      }),
    });
    const pgSaved = await recordHumanPublishApprovalAsync(client, {
      tenantId: 'ten_pg',
      ownerUid: 'u1',
      channelId: 1,
      contentId: 10,
      platform: 'instagram',
      contentSha256: sha,
      approverUid: 'u1',
      approverRole: 'Tenant Admin',
      decision: 'approved',
    });
    assert.equal(pgSaved.id, 42);
    assert.ok(!queries.some((q) => /CREATE TABLE/i.test(q.sql)), 'PG path must not run SQLite DDL');
    assert.ok(queries.some((q) => /RETURNING id/i.test(q.sql)), 'PG insert must request RETURNING id');

    const pgVerified = await assertHumanPublishApprovalAsync(client, {
      ownerUid: 'u1',
      channelId: 1,
      contentId: 10,
      platform: 'instagram',
      contentSha256: sha,
    });
    assert.equal(pgVerified.approvalId, 42);
  } finally {
    db.close();
  }
});

test('Batch 3B: tenant async preserves strict tenant isolation, concurrent bootstrap safety, and PG JSONB audit logs', async () => {
  const db = openInitializedDatabase(':memory:');
  try {
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO users (uid, email, email_verified, display_name, role, active, auth_provider, created_at, updated_at)
       VALUES ('owner_a', 'a@example.com', 1, 'Alice', 'creator', 1, 'google.com', ?, ?),
              ('owner_b', 'b@example.com', 1, 'Bob', 'creator', 1, 'google.com', ?, ?)`,
    ).run(now, now, now, now);

    // Concurrent default tenant bootstrap must converge to a single tenant ID.
    const [tid1, tid2, tid3] = await Promise.all([
      ensureDefaultTenantForUserAsync(db, 'owner_a', 'a@example.com', 'Alice', 'Tenant Admin'),
      ensureDefaultTenantForUserAsync(db, 'owner_a', 'a@example.com', 'Alice', 'Tenant Admin'),
      ensureDefaultTenantForUserAsync(db, 'owner_a', 'a@example.com', 'Alice', 'Tenant Admin'),
    ]);
    assert.equal(tid1, tid2);
    assert.equal(tid2, tid3);

    const ctxA = await resolveTenantContextAsync(db, {
      uid: 'owner_a',
      email: 'a@example.com',
      emailVerified: true,
      name: 'Alice',
      role: 'creator',
    });
    assert.equal(ctxA.tenantId, tid1);

    // Bob requesting Alice's tenant MUST NOT gain access to Alice's tenant.
    const ctxB = await resolveTenantContextAsync(
      db,
      {
        uid: 'owner_b',
        email: 'b@example.com',
        emailVerified: true,
        name: 'Bob',
        role: 'creator',
      },
      ctxA.tenantId,
    );
    assert.notEqual(ctxB.tenantId, ctxA.tenantId);

    // Members remain isolated per tenant
    await addOrUpdateTenantMemberAsync(db, {
      tenantId: ctxA.tenantId,
      actorUid: 'owner_a',
      email: 'editor-a@example.com',
      role: 'Editor',
    });
    const membersA = await listTenantMembersAsync(db, ctxA.tenantId);
    const membersB = await listTenantMembersAsync(db, ctxB.tenantId);
    assert.equal(membersA.length, 2);
    assert.equal(membersB.length, 1);

    // PostgreSQL audit log uses ?::jsonb
    const { client, queries } = createRecordingPgClient({});
    await recordAuditLogAsync(client, {
      tenantId: 'ten_pg',
      actorUid: 'owner_a',
      action: 'test.action',
      resourceType: 'content',
      details: { ok: true },
    });
    assert.ok(queries.some((q) => /\?::jsonb/i.test(q.sql)), 'PG audit log must cast details_json to jsonb');
  } finally {
    db.close();
  }
});

test('Batch 3B: dataDeletion async handles concurrent idempotent replays, transaction rollback, and tenant scoping', async () => {
  const db = openInitializedDatabase(':memory:');
  try {
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO users (uid, email, email_verified, display_name, role, active, auth_provider, created_at, updated_at)
       VALUES ('u_meta', 'm@example.com', 1, 'Meta', 'creator', 1, 'google.com', ?, ?),
              ('u_other', 'o@example.com', 1, 'Other', 'creator', 1, 'google.com', ?, ?)`,
    ).run(now, now, now, now);
    db.prepare(
      `INSERT INTO channels (owner_uid, tenant_id, name, platform, niche_id, created_at, updated_at)
       VALUES ('u_meta', 'ten_meta', 'IG Meta', 'instagram', 1, ?, ?),
              ('u_meta', 'ten_meta', 'YT Meta', 'youtube', 1, ?, ?),
              ('u_other', 'ten_other', 'IG Other', 'instagram', 1, ?, ?)`,
    ).run(now, now, now, now, now, now);
    const channels = db.prepare('SELECT id, platform, owner_uid, tenant_id FROM channels ORDER BY id').all() as Array<{
      id: number;
      platform: string;
      owner_uid: string;
      tenant_id: string;
    }>;

    const insPa = db.prepare(
      `INSERT INTO platform_accounts (owner_uid, tenant_id, channel_id, platform, connected, account_id, token_ciphertext, updated_at)
       VALUES (?, ?, ?, ?, 1, ?, 'enc-tok', ?)`,
    );
    insPa.run('u_meta', 'ten_meta', channels[0].id, 'instagram', 'META_123', now);
    insPa.run('u_meta', 'ten_meta', channels[1].id, 'youtube', 'META_123', now); // Same ID on YT must NOT be touched!
    insPa.run('u_other', 'ten_other', channels[2].id, 'instagram', 'META_OTHER', now);

    // Concurrent identical requests -> exactly 1 fresh execution, 2 idempotent replays
    const [r1, r2, r3] = await Promise.all([
      executeMetaDataDeletionRequestAsync(db, { metaUserId: 'META_123', signedRequestHash: 'hash_abc', baseUrl: 'https://example.com' }),
      executeMetaDataDeletionRequestAsync(db, { metaUserId: 'META_123', signedRequestHash: 'hash_abc', baseUrl: 'https://example.com' }),
      executeMetaDataDeletionRequestAsync(db, { metaUserId: 'META_123', signedRequestHash: 'hash_abc', baseUrl: 'https://example.com' }),
    ]);
    const fresh = [r1, r2, r3].filter((r) => !r.idempotent_replay);
    const replays = [r1, r2, r3].filter((r) => r.idempotent_replay);
    assert.equal(fresh.length, 1);
    assert.equal(replays.length, 2);
    assert.equal(fresh[0].revoked_accounts_count, 1);

    // Verify isolation: only META_123 Instagram row was revoked
    const accounts = db.prepare('SELECT channel_id, platform, connected, token_ciphertext FROM platform_accounts ORDER BY channel_id').all() as Array<{
      channel_id: number;
      platform: string;
      connected: number;
      token_ciphertext: string | null;
    }>;
    assert.equal(accounts[0].connected, 0);
    assert.equal(accounts[0].token_ciphertext, null);
    assert.equal(accounts[1].connected, 1);
    assert.equal(accounts[1].token_ciphertext, 'enc-tok');
    assert.equal(accounts[2].connected, 1);
    assert.equal(accounts[2].token_ciphertext, 'enc-tok');

    // Status & listing helpers
    const status = await getDataDeletionStatusByCodeAsync(db, fresh[0].confirmation_code);
    assert.equal(status?.status, 'completed');
    const recent = await listRecentDataDeletionRequestsAsync(db, 10);
    assert.equal(recent.length, 1);
    assert.match(recent[0].meta_user_id_masked, /\*+_123$/);

    // Rollback test on simulated PostgreSQL failure during revocation UPDATE
    let hitUpdate = false;
    const { client: pgFail, queries: failQueries } = createRecordingPgClient({
      all: () => [{ id: 9, owner_uid: 'u_meta', tenant_id: 'ten_meta', channel_id: 1, account_id: 'META_123' }],
      run: (sql) => {
        if (/UPDATE platform_accounts/i.test(sql)) {
          hitUpdate = true;
          throw new Error('simulated pg write failure');
        }
        return { changes: 1, lastInsertRowid: null };
      },
    });
    await assert.rejects(
      () =>
        executeMetaDataDeletionRequestAsync(pgFail, {
          metaUserId: 'META_123',
          signedRequestHash: 'hash_fail',
          baseUrl: 'https://example.com',
        }),
      /simulated pg write failure/,
    );
    assert.equal(hitUpdate, true);
    assert.ok(failQueries.some((q) => /FOR UPDATE/i.test(q.sql)));
    assert.ok(failQueries.some((q) => /'\]'::jsonb/i.test(q.sql) || /'\[/.test(q.sql)));
    assert.ok(failQueries.some((q) => /SET status = 'failed'/i.test(q.sql)));
  } finally {
    db.close();
  }
});

test('Batch 3B: backup async health & orphan reconciliation work on SQLite and coerce PG BIGINT counts safely', async () => {
  const db = openInitializedDatabase(':memory:');
  try {
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO users (uid, email, email_verified, display_name, role, active, auth_provider, created_at, updated_at)
       VALUES ('u_bk', 'bk@example.com', 1, 'BK', 'creator', 1, 'google.com', ?, ?)`,
    ).run(now, now);
    db.prepare(
      `INSERT INTO channels (owner_uid, tenant_id, name, platform, niche_id, created_at, updated_at)
       VALUES ('u_bk', 'ten_bk', 'CH BK', 'youtube', 1, ?, ?)`,
    ).run(now, now);
    const chId = Number((db.prepare('SELECT id FROM channels LIMIT 1').get() as { id: number }).id);
    db.prepare(
      `INSERT INTO content_projects (tenant_id, owner_uid, channel_id, title, topic, script, status, auto_publish, created_at, updated_at)
       VALUES ('ten_bk', 'u_bk', ?, 'Orphan Script', 'AI', 'Narration text present', 'queued', 1, ?, ?),
              ('ten_bk', 'u_bk', ?, 'Orphan Empty', 'AI', '', 'queued', 1, ?, ?)`,
    ).run(chId, now, now, chId, now, now);

    const health = await getWorkerAndQueueHealthAsync(db);
    assert.equal(health.orphanedQueuedCount, 2);

    const dry = await reconcileOrphanedQueuedVideosAsync(db, { dryRun: true, ownerUid: 'u_bk' });
    assert.equal(dry.totalInspected, 2);
    assert.equal(dry.enqueuedRenderJobs, 0);

    const applied = await reconcileOrphanedQueuedVideosAsync(db, { dryRun: false, ownerUid: 'u_bk' });
    assert.equal(applied.movedToManualReview, 1);
    assert.equal(applied.enqueuedRenderJobs, 1);

    // PG compatibility: string BIGINT counts coerced + ON CONFLICT DO NOTHING used
    const { client, queries } = createRecordingPgClient({
      all: (sql) => {
        if (/GROUP BY status/i.test(sql)) return [{ status: 'pending', c: '5' }];
        if (/FROM content_projects p/i.test(sql)) {
          return [
            {
              id: '101',
              owner_uid: 'u_pg',
              channel_id: '7',
              channel_name: 'PG Ch',
              platform: 'youtube',
              scheduled_publish_at: null,
              script_len: '42',
              rendered_path: '',
              staged_url: '',
              connected: '1',
            },
          ];
        }
        return [];
      },
      get: () => ({ c: '3' }),
    });
    const pgHealth = await getWorkerAndQueueHealthAsync(client);
    assert.equal(pgHealth.jobsByStatus.pending, 5);
    assert.equal(pgHealth.orphanedQueuedCount, 3);
    assert.equal(pgHealth.expiredLeasesCount, 3);

    const pgRec = await reconcileOrphanedQueuedVideosAsync(client, { dryRun: false });
    assert.equal(pgRec.enqueuedRenderJobs, 1);
    assert.ok(queries.some((q) => /ON CONFLICT DO NOTHING/i.test(q.sql)));
  } finally {
    db.close();
  }
});
