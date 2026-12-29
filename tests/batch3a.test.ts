import assert from 'node:assert/strict';
import test from 'node:test';
import type { DbClient, DbRunResult } from '../server/db/client.ts';
import { SqliteAsyncAdapter } from '../server/db/client.ts';
import { openInitializedDatabase } from '../server/db.ts';
import { createRenderDbWriteTracker } from '../server/services/media.ts';
import { dispatchDailyReportForOwner } from '../server/services/reports.ts';
import { ensureResourceUsageTableSync, recordResourceUsage } from '../server/services/resourceGuard.ts';
import { checkConnectivity } from '../server/services/connectivity.ts';
import {
  buildGeminiRequestIdExistsSql,
  buildGeminiUsageCountSql,
  countGeminiRequestsToday,
  countGeminiRequestsTodayAsync,
  getGeminiQuotaStatusAsync,
  isRequestIdAlreadyRecordedAsync,
} from '../server/services/geminiGateway.ts';

function createRecordingPgClient(handlers: {
  get?: (sql: string, params: readonly unknown[]) => unknown;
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
      return [];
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

test('Batch 3A: SqliteAsyncAdapter serializes overlapping async transactions and recovers from rollback', async () => {
  const db = openInitializedDatabase(':memory:');
  try {
    db.exec('CREATE TABLE tx_mutex_test (id INTEGER PRIMARY KEY, val INTEGER NOT NULL)');
    db.prepare('INSERT INTO tx_mutex_test (id, val) VALUES (1, 0)').run();

    const adapter = new SqliteAsyncAdapter(db);
    const order: string[] = [];

    const tasks = [0, 1, 2, 3, 4, 5].map((i) =>
      adapter.transaction(async (tx) => {
        order.push(`start-${i}`);
        const row = await tx.get<{ val: number }>('SELECT val FROM tx_mutex_test WHERE id = 1');
        // Force an async yield inside the transaction so unserialized calls would interleave.
        await new Promise((r) => setTimeout(r, 15 - (i % 3) * 4));
        const next = Number(row?.val || 0) + 1;
        await tx.run('UPDATE tx_mutex_test SET val = ? WHERE id = 1', [next]);
        if (i === 2) {
          order.push(`rollback-${i}`);
          throw new Error('intentional rollback');
        }
        order.push(`commit-${i}`);
        return next;
      }),
    );

    const settled = await Promise.allSettled(tasks);
    assert.equal(settled.filter((s) => s.status === 'fulfilled').length, 5);
    assert.equal(settled.filter((s) => s.status === 'rejected').length, 1);

    const finalRow = db.prepare('SELECT val FROM tx_mutex_test WHERE id = 1').get() as { val: number };
    assert.equal(finalRow.val, 5, '5 committed transactions should sum to 5 with 1 rolled back');

    // Verify strict sequential non-interleaved start -> end ordering.
    assert.deepEqual(order, [
      'start-0',
      'commit-0',
      'start-1',
      'commit-1',
      'start-2',
      'rollback-2',
      'start-3',
      'commit-3',
      'start-4',
      'commit-4',
      'start-5',
      'commit-5',
    ]);
  } finally {
    db.close();
  }
});

test('Batch 3A: createRenderDbWriteTracker detects rejected critical writes and observes >50 queued writes', async () => {
  // 1. Over 50 queued writes: none are silently dropped before settling.
  const trackerMany = createRenderDbWriteTracker();
  let completed = 0;
  for (let i = 0; i < 75; i += 1) {
    const delayMs = i < 5 ? 30 : 2; // earliest writes finish slowest so shift() would have dropped them
    trackerMany.enqueue(
      new Promise<void>((resolve, reject) => {
        setTimeout(() => {
          completed += 1;
          if (i === 1) {
            reject(new Error('early write failed'));
          } else {
            resolve();
          }
        }, delayMs);
      }),
      `write_${i}`,
      false,
    );
  }
  const manyRes = await trackerMany.flushAndAssert();
  assert.equal(completed, 75, 'all 75 queued writes must complete before flush resolves');
  assert.equal(manyRes.totalEnqueued, 75);
  assert.equal(manyRes.nonCriticalErrors.length, 1);
  assert.match(manyRes.nonCriticalErrors[0], /write_1: early write failed/);

  // 2. Critical write rejection MUST throw so render completion is never falsely reported.
  const trackerCrit = createRenderDbWriteTracker();
  trackerCrit.enqueue(Promise.reject(new Error('disk full')), 'final_job_log_progress', true);
  trackerCrit.enqueue(Promise.resolve(), 'render_progress_50', false);
  await assert.rejects(
    () => trackerCrit.flushAndAssert(),
    /Critical render database write failure\(s\) detected: final_job_log_progress: disk full/,
  );

  // 3. Synchronous critical failure before promise creation is also captured.
  const trackerSync = createRenderDbWriteTracker();
  trackerSync.recordSyncFailure('final_job_log_progress', new Error('sync boom'));
  await assert.rejects(
    () => trackerSync.flushAndAssert(),
    /final_job_log_progress: sync boom/,
  );
});

test('Batch 3A: dispatchDailyReportForOwner prevents duplicate claims under concurrent first-time execution', async () => {
  const db = openInitializedDatabase(':memory:');
  try {
    const now = new Date().toISOString();
    const ownerUid = 'batch3a_report_owner';
    db.prepare(
      `INSERT INTO users (uid, email, email_verified, display_name, role, active, auth_provider, created_at, updated_at)
       VALUES (?, 'b3a-reports@example.com', 1, 'B3A Reports', 'creator', 1, 'google.com', ?, ?)`,
    ).run(ownerUid, now, now);
    db.prepare(
      `INSERT INTO user_settings (owner_uid, timezone, report_email, updated_at)
       VALUES (?, 'Asia/Kolkata', 'b3a-reports@example.com', ?)`,
    ).run(ownerUid, now);

    const [r1, r2, r3] = await Promise.all([
      dispatchDailyReportForOwner(db, { ownerUid, tenantId: 'ten_b3a', reportDate: '2026-12-26' }),
      dispatchDailyReportForOwner(db, { ownerUid, tenantId: 'ten_b3a', reportDate: '2026-12-26' }),
      dispatchDailyReportForOwner(db, { ownerUid, tenantId: 'ten_b3a', reportDate: '2026-12-26' }),
    ]);

    const statuses = [r1.status, r2.status, r3.status];
    const winners = statuses.filter((s) => s !== 'duplicate_skipped' && s !== 'locked_skipped');
    assert.equal(winners.length, 1, `Expected exactly 1 winning dispatch, got: ${statuses.join(', ')}`);
    assert.ok(
      statuses.filter((s) => s === 'duplicate_skipped' || s === 'locked_skipped').length === 2,
      `Expected 2 skipped concurrent dispatches, got: ${statuses.join(', ')}`,
    );

    const rowCount = Number(
      (db.prepare('SELECT COUNT(*) AS cnt FROM daily_reports WHERE owner_uid = ? AND report_date = ?').get(ownerUid, '2026-12-26') as { cnt: number }).cnt,
    );
    assert.equal(rowCount, 1);
  } finally {
    db.close();
  }
});

test('Batch 3A: resourceGuard recordResourceUsage handles concurrent first-time writes and emits PG-safe upsert SQL', async () => {
  const db = openInitializedDatabase(':memory:');
  try {
    ensureResourceUsageTableSync(db);
    let warnings = 0;
    let limits = 0;

    const results = await Promise.all(
      [1, 2, 3, 4, 5, 6].map(() =>
        recordResourceUsage(db, 'gemini_daily_requests', 2, {
          periodYm: '2026-12',
          specOverride: { internalLimit: 10, providerLimit: 100 },
          onWarning80: () => {
            warnings += 1;
          },
          onLimitReached: () => {
            limits += 1;
          },
        }),
      ),
    );
    assert.equal(results.length, 6);
    assert.equal(warnings, 1, '80% warning callback must fire exactly once');
    assert.equal(limits, 1, '100% limit callback must fire exactly once');

    const stored = db
      .prepare('SELECT used_value, alert_80_sent, limit_paused FROM resource_usage_monthly WHERE period_ym = ? AND resource_key = ?')
      .get('2026-12', 'gemini_daily_requests') as { used_value: number; alert_80_sent: number; limit_paused: number };
    assert.equal(stored.used_value, 12);
    assert.equal(stored.alert_80_sent, 1);
    assert.equal(stored.limit_paused, 1);

    // Verify PostgreSQL dialect SQL uses ON CONFLICT DO NOTHING + FOR UPDATE.
    const { client, queries } = createRecordingPgClient({
      get: () => ({ used_value: 2, internal_limit: 10, provider_limit: 100, alert_80_sent: 0, limit_paused: 0 }),
    });
    await recordResourceUsage(client, 'gemini_daily_requests', 3, {
      periodYm: '2026-12',
      specOverride: { internalLimit: 10, providerLimit: 100 },
    });
    assert.ok(queries.some((q) => q.op === 'run' && /ON CONFLICT \(period_ym, resource_key\) DO NOTHING/i.test(q.sql)));
    assert.ok(queries.some((q) => q.op === 'get' && /FOR UPDATE/i.test(q.sql)));
  } finally {
    db.close();
  }
});

test('Batch 3A: checkConnectivity seeds system_runtime_state id=1 before UPDATE on both SQLite and PostgreSQL', async () => {
  const db = openInitializedDatabase(':memory:');
  try {
    db.prepare('DELETE FROM system_runtime_state').run();
    const offlineFetch = (async () => {
      throw new Error('offline mock');
    }) as typeof fetch;

    await checkConnectivity(db, { force: true, fetchFn: offlineFetch });
    const row = db.prepare('SELECT id, last_connectivity_check_at FROM system_runtime_state WHERE id = 1').get() as
      | { id: number; last_connectivity_check_at: string | null }
      | undefined;
    assert.ok(row, 'row id=1 should be bootstrapped on fresh SQLite');
    assert.ok(row.last_connectivity_check_at);

    const { client, queries } = createRecordingPgClient({});
    await checkConnectivity(client, { force: true, fetchFn: offlineFetch });
    assert.ok(
      queries.some((q) => q.op === 'run' && /INSERT INTO system_runtime_state[\s\S]*ON CONFLICT \(id\) DO NOTHING/i.test(q.sql)),
      'PG path must seed id=1 via ON CONFLICT (id) DO NOTHING',
    );
    assert.ok(
      queries.some((q) => q.op === 'run' && /ollama_models_json = \?::jsonb/i.test(q.sql)),
      'PG UPDATE must cast ollama_models_json as jsonb',
    );
  } finally {
    db.close();
  }
});

test('Batch 3A: geminiGateway async helpers preserve SQLite parity and generate PG-safe jsonb SQL', async () => {
  const db = openInitializedDatabase(':memory:');
  try {
    const now = new Date('2026-12-26T10:00:00.000Z');
    const insert = db.prepare(
      `INSERT INTO usage_ledger (tenant_id, owner_uid, provider, model, operation, status, metadata_json, created_at)
       VALUES ('ten_b3a', 'u1', 'gemini', 'gemini-3.5-flash', 'generate', ?, ?, ?)`,
    );
    insert.run('ok', JSON.stringify({ request_id: 'req-1', counted_request: 1 }), '2026-12-26T05:00:00.000Z');
    insert.run('rate_limited', JSON.stringify({ request_id: 'req-2', counted_request: true }), '2026-12-26T06:00:00.000Z');
    insert.run('ok', JSON.stringify({ request_id: 'req-3', counted_request: 0 }), '2026-12-26T07:00:00.000Z');
    insert.run('ok', JSON.stringify({ request_id: 'req-4', counted_request: false }), '2026-12-26T07:30:00.000Z');
    insert.run('ok', JSON.stringify({}), '2026-12-26T08:00:00.000Z'); // missing defaults to counted
    insert.run('error', JSON.stringify({ request_id: 'req-5', counted_request: 1 }), '2026-12-26T08:30:00.000Z');

    const syncCount = countGeminiRequestsToday(db, now);
    const asyncCount = await countGeminiRequestsTodayAsync(db, now);
    assert.equal(syncCount, 3);
    assert.equal(asyncCount, 3);
    assert.equal(await isRequestIdAlreadyRecordedAsync(db, 'req-1'), true);
    assert.equal(await isRequestIdAlreadyRecordedAsync(db, 'req-3'), false);
    assert.equal(await isRequestIdAlreadyRecordedAsync(db, 'req-4'), false);

    // Check PG SQL contains NO json_extract and uses jsonb ->> syntax.
    const pgCountSql = buildGeminiUsageCountSql('postgres');
    const pgExistsSql = buildGeminiRequestIdExistsSql('postgres');
    assert.ok(!/json_extract/i.test(pgCountSql));
    assert.ok(!/json_extract/i.test(pgExistsSql));
    assert.match(pgCountSql, /metadata_json::jsonb\s*->>\s*'counted_request'/);
    assert.match(pgExistsSql, /metadata_json::jsonb\s*->>\s*'request_id'/);

    // Verify Postgres BIGINT string counts are coerced cleanly to numbers.
    const { client } = createRecordingPgClient({
      get: (sql) => (sql.includes('COUNT(*)') ? { cnt: '7' } : { hit: 1 }),
    });
    const pgQuota = await getGeminiQuotaStatusAsync(client, now);
    assert.equal(pgQuota.used_today, 7);
    assert.equal(await isRequestIdAlreadyRecordedAsync(client, 'req-pg'), true);
  } finally {
    db.close();
  }
});
