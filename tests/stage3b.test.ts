import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { SqliteAsyncAdapter, translatePlaceholdersToPg } from '../server/db/client.ts';
import {
  buildPgPool,
  withPgColdStartRetry,
} from '../server/db/pg.ts';
import {
  resolveDataBackendMode,
  buildPostgresCapabilities,
} from '../server/repositories/index.ts';
import {
  assertResourceWithinLimit,
  ensureResourceUsageTableSync,
  recordResourceUsage,
  ResourceLimitExceededError,
} from '../server/services/resourceGuard.ts';
import {
  assertRenderDurationAllowed,
  assertRenderedFileSizeAllowed,
  buildBoundedFfmpegFlags,
  FfmpegLimitError,
  withRenderConcurrencySlot,
} from '../server/services/ffmpegGuard.ts';
import {
  assertHumanPublishApproval,
  computePublishContentHash,
  PublishApprovalError,
  recordHumanPublishApproval,
} from '../server/services/publishApproval.ts';
import {
  assertOwnedObjectKey,
  shouldDeleteStagedMedia,
} from '../server/services/storage.ts';
import {
  createFullDatabaseBackup,
  restoreDatabaseSnapshot,
} from '../server/services/backup.ts';

test('translatePlaceholdersToPg handles literals, comments, identifiers, and dollar quotes safely', () => {
  const sql = `
    SELECT id, '?' AS literal_q, "col?name" FROM tbl -- comment ? ignored
    WHERE a = ? AND b = 'it''s ?' AND c = $$dollar ? quote$$ /* block ? comment */ AND d = ?
  `;
  const out = translatePlaceholdersToPg(sql);
  assert.ok(out.includes('a = $1'));
  assert.ok(out.includes('d = $2'));
  assert.ok(out.includes("'?'"));
  assert.ok(out.includes('"col?name"'));
  assert.ok(out.includes("'it''s ?'"));
  assert.ok(out.includes('$$dollar ? quote$$'));
  assert.ok(!out.includes('$3'));
});

test('SqliteAsyncAdapter executes CRUD and rolls back failed transactions cleanly', async () => {
  const db = new Database(':memory:');
  try {
    const adapter = new SqliteAsyncAdapter(db);
    await adapter.exec('CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL)');
    const r = await adapter.run('INSERT INTO items (name) VALUES (?)', ['alpha']);
    assert.equal(r.changes, 1);
    assert.equal(r.lastInsertRowid, 1);

    await assert.rejects(
      () =>
        adapter.transaction(async (tx) => {
          await tx.run('INSERT INTO items (name) VALUES (?)', ['beta']);
          throw new Error('force rollback');
        }),
      /force rollback/,
    );

    const rows = await adapter.all<{ name: string }>('SELECT name FROM items ORDER BY id');
    assert.deepEqual(rows.map((x) => x.name), ['alpha']);
  } finally {
    db.close();
  }
});

test('buildPgPool validates URL protocol and resolveDataBackendMode supports postgres while defaulting to sqlite', () => {
  assert.equal(resolveDataBackendMode(undefined), 'sqlite');
  assert.equal(resolveDataBackendMode('postgres'), 'postgres');
  const caps = buildPostgresCapabilities('postgres');
  assert.equal(caps.effectiveServerBackend, 'postgres');
  assert.equal(caps.clientSdkFirestoreSupported, false);
  assert.throws(() => buildPgPool({ connectionString: 'mysql://localhost/db' }), /Invalid PostgreSQL URL/);
});

test('withPgColdStartRetry retries transient connection error and succeeds without retrying syntax errors', async () => {
  let attempts = 0;
  const val = await withPgColdStartRetry(
    async () => {
      attempts++;
      if (attempts === 1) {
        const e = new Error('transient');
        (e as { code?: string }).code = '57P03';
        throw e;
      }
      return 'ok';
    },
    { baseDelayMs: 5 },
  );
  assert.equal(val, 'ok');
  assert.equal(attempts, 2);

  let nonRetryAttempts = 0;
  await assert.rejects(() =>
    withPgColdStartRetry(
      async () => {
        nonRetryAttempts++;
        const e = new Error('syntax error');
        (e as { code?: string }).code = '42601';
        throw e;
      },
      { baseDelayMs: 5 },
    ),
  );
  assert.equal(nonRetryAttempts, 1);
});

test('resourceGuard fires one-time 80% warning and enforces hard HTTP 429 limit at 100%', async () => {
  const db = new Database(':memory:');
  try {
    ensureResourceUsageTableSync(db);
    let warnCount = 0;
    let limitCount = 0;
    const specOverride = { internalLimit: 100, providerLimit: 125 };

    await recordResourceUsage(db, 'r2_class_a_ops', 70, {
      periodYm: '2026-12',
      specOverride,
      onWarning80: () => { warnCount++; },
      onLimitReached: () => { limitCount++; },
    });
    assert.equal(warnCount, 0);
    assert.equal(limitCount, 0);

    await recordResourceUsage(db, 'r2_class_a_ops', 15, {
      periodYm: '2026-12',
      specOverride,
      onWarning80: () => { warnCount++; },
      onLimitReached: () => { limitCount++; },
    });
    assert.equal(warnCount, 1);
    assert.equal(limitCount, 0);

    await recordResourceUsage(db, 'r2_class_a_ops', 5, {
      periodYm: '2026-12',
      specOverride,
      onWarning80: () => { warnCount++; },
      onLimitReached: () => { limitCount++; },
    });
    assert.equal(warnCount, 1, '80% warning must fire only once per period');

    await recordResourceUsage(db, 'r2_class_a_ops', 10, {
      periodYm: '2026-12',
      specOverride,
      onWarning80: () => { warnCount++; },
      onLimitReached: () => { limitCount++; },
    });
    assert.equal(limitCount, 1);

    await assert.rejects(
      () => assertResourceWithinLimit(db, 'r2_class_a_ops', 1, { periodYm: '2026-12', specOverride }),
      (err: unknown) => err instanceof ResourceLimitExceededError && err.status === 429,
    );
  } finally {
    db.close();
  }
});

test('ffmpegGuard enforces duration, output size, thread flags, and max-1 concurrency', async () => {
  assert.doesNotThrow(() => assertRenderDurationAllowed(60, 'shorts'));
  assert.throws(() => assertRenderDurationAllowed(240, 'shorts'), (e: unknown) => e instanceof FfmpegLimitError);
  assert.doesNotThrow(() => assertRenderDurationAllowed(480, 'long_form'));
  assert.throws(() => assertRenderDurationAllowed(900, 'long_form'), (e: unknown) => e instanceof FfmpegLimitError);
  assert.throws(() => assertRenderedFileSizeAllowed(120 * 1024 * 1024, 'shorts'), (e: unknown) => e instanceof FfmpegLimitError);
  assert.deepEqual(buildBoundedFfmpegFlags('shorts').slice(0, 2), ['-threads', '2']);

  let releaseFirst!: () => void;
  const firstHold = new Promise<void>((res) => { releaseFirst = res; });
  const first = withRenderConcurrencySlot('shorts', async () => {
    await firstHold;
    return 'done';
  }, { skipDiskCheck: true, skipMemoryCheck: true });

  await assert.rejects(
    () => withRenderConcurrencySlot('shorts', async () => 'second', { skipDiskCheck: true, skipMemoryCheck: true }),
    (e: unknown) => e instanceof FfmpegLimitError && e.code === 'RENDER_CONCURRENCY_BUSY',
  );
  releaseFirst();
  assert.equal(await first, 'done');
});

test('publishApproval enforces human-only Review Mode authorization and rejects stale hashes', () => {
  const db = new Database(':memory:');
  try {
    const hashV1 = computePublishContentHash({
      contentId: 10,
      channelId: 2,
      platform: 'youtube',
      title: 'Title v1',
      caption: 'Caption v1',
    });
    const hashV2 = computePublishContentHash({
      contentId: 10,
      channelId: 2,
      platform: 'youtube',
      title: 'Title v2 edited',
      caption: 'Caption v1',
    });

    // Missing approval blocked
    assert.throws(
      () => assertHumanPublishApproval(db, { ownerUid: 'u1', channelId: 2, contentId: 10, platform: 'youtube', contentSha256: hashV1 }),
      (e: unknown) => e instanceof PublishApprovalError && e.code === 'APPROVAL_REQUIRED',
    );

    // Agent/worker approval blocked
    assert.throws(
      () =>
        recordHumanPublishApproval(db, {
          ownerUid: 'u1',
          channelId: 2,
          contentId: 10,
          platform: 'youtube',
          contentSha256: hashV1,
          approverUid: 'agent:channel-2',
          approverRole: 'admin',
          actorType: 'agent',
          decision: 'approved',
        }),
      (e: unknown) => e instanceof PublishApprovalError && e.code === 'NON_HUMAN_APPROVAL_BLOCKED',
    );

    // Valid human approval passes
    recordHumanPublishApproval(db, {
      ownerUid: 'u1',
      channelId: 2,
      contentId: 10,
      platform: 'youtube',
      contentSha256: hashV1,
      approverUid: 'u1',
      approverRole: 'admin',
      actorType: 'human',
      decision: 'approved',
    });
    const verified = assertHumanPublishApproval(db, {
      ownerUid: 'u1',
      channelId: 2,
      contentId: 10,
      platform: 'youtube',
      contentSha256: hashV1,
    });
    assert.equal(verified.approverUid, 'u1');

    // Edited content hash invalidates prior approval
    assert.throws(
      () => assertHumanPublishApproval(db, { ownerUid: 'u1', channelId: 2, contentId: 10, platform: 'youtube', contentSha256: hashV2 }),
      (e: unknown) => e instanceof PublishApprovalError && e.code === 'APPROVAL_STALE_HASH',
    );

    // Revocation blocks publishing
    recordHumanPublishApproval(db, {
      ownerUid: 'u1',
      channelId: 2,
      contentId: 10,
      platform: 'youtube',
      contentSha256: hashV1,
      approverUid: 'u1',
      approverRole: 'admin',
      decision: 'revoked',
    });
    assert.throws(
      () => assertHumanPublishApproval(db, { ownerUid: 'u1', channelId: 2, contentId: 10, platform: 'youtube', contentSha256: hashV1 }),
      (e: unknown) => e instanceof PublishApprovalError && e.code === 'APPROVAL_NOT_GRANTED',
    );
  } finally {
    db.close();
  }
});

test('storage ownership validation and DB-aware staging cleanup protect active/ambiguous/failed media', () => {
  assert.equal(
    assertOwnedObjectKey('users/uid_1/projects/5/video/out.mp4', 'uid_1'),
    'users/uid_1/projects/5/video/out.mp4',
  );
  assert.throws(() => assertOwnedObjectKey('users/uid_2/projects/5/video/out.mp4', 'uid_1'));
  assert.throws(() => assertOwnedObjectKey('users/uid_1/../uid_2/a.mp4', 'uid_1'));

  assert.equal(shouldDeleteStagedMedia({ state: 'published', hasActiveJob: true, platformAccountId: 1, containerId: 'c1', mediaId: 'm1', verifiedPublishedAt: '2026-12-26T00:00:00Z' }).allowed, false);
  assert.equal(shouldDeleteStagedMedia({ state: 'ambiguous', hasActiveJob: false }).allowed, false);
  assert.equal(shouldDeleteStagedMedia({ state: 'failed', hasActiveJob: false }).allowed, false);
  assert.equal(shouldDeleteStagedMedia({ state: 'published', hasActiveJob: false, platformAccountId: 1, containerId: 'c1' }).allowed, false);
  assert.equal(shouldDeleteStagedMedia({ state: 'published', hasActiveJob: false, platformAccountId: 1, containerId: 'c1', mediaId: 'm1', verifiedPublishedAt: '2026-12-26T00:00:00Z' }).allowed, true);
  assert.equal(shouldDeleteStagedMedia({ state: 'canceled', hasActiveJob: false, explicitlyCanceledByAdmin: false }).allowed, false);
  assert.equal(shouldDeleteStagedMedia({ state: 'canceled', hasActiveJob: false, explicitlyCanceledByAdmin: true }).allowed, true);
});

test('restoreDatabaseSnapshot removes stale -wal and -shm sidecars before swapping snapshot', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uacs-backup-wal-test-'));
  try {
    const srcPath = path.join(tmpDir, 'src.db');
    const srcDb = new Database(srcPath);
    srcDb.pragma('journal_mode = WAL');
    srcDb.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, val TEXT); INSERT INTO t VALUES (1, \'clean\');');
    const manifest = await createFullDatabaseBackup(srcDb, {
      backupDir: path.join(tmpDir, 'backups'),
      label: 'wal-test',
      uploadToCloud: false,
    });
    srcDb.close();

    const targetPath = path.join(tmpDir, 'target.db');
    fs.writeFileSync(`${targetPath}-wal`, Buffer.from('stale-wal-garbage'));
    fs.writeFileSync(`${targetPath}-shm`, Buffer.from('stale-shm-garbage'));

    const res = await restoreDatabaseSnapshot({
      backupFile: manifest.dbFile,
      targetDbPath: targetPath,
      expectedSha256: manifest.sha256,
    });
    assert.equal(res.restored, true);

    const checkDb = new Database(targetPath, { readonly: true });
    assert.equal(checkDb.pragma('integrity_check', { simple: true }), 'ok');
    assert.equal((checkDb.prepare('SELECT COUNT(*) AS c FROM t').get() as { c: number }).c, 1);
    assert.equal((checkDb.prepare('SELECT val FROM t WHERE id = 1').get() as { val: string }).val, 'clean');
    checkDb.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
