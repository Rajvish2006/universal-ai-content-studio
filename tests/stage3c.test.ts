import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import Database from 'better-sqlite3';
import { openInitializedDatabase } from '../server/db.ts';
import { createStudioApp } from '../server/app.ts';
import { signStudioSessionToken } from '../server/auth.ts';
import {
  claimCronExecutionWindow,
  computeCronSignature,
  CronAuthError,
  ensureCronTablesSync,
  verifyAndConsumeCronRequest,
} from '../server/services/cronAuth.ts';
import {
  claimNextDueJob,
  ensureQueueColumnsSync,
  failJobWithBackoffOrDlq,
  reclaimExpiredAtomicLeases,
  renewJobLease,
  saveJobCheckpoint,
} from '../server/services/jobQueue.ts';
import {
  assertGeminiRpmAvailable,
  computeGeminiCacheKey,
  getCachedGeminiResponse,
  getGeminiPauseState,
  recordGeminiQuotaExhaustion,
  resetGeminiRpmAndCacheForTests,
  setCachedGeminiResponse,
} from '../server/services/geminiGateway.ts';

function makeTestDb(): Database.Database {
  return openInitializedDatabase(':memory:');
}

test('cronAuth enforces HMAC, timestamp skew, nonce replay, dual-key rotation, and window idempotency', async () => {
  const db = makeTestDb();
  try {
    ensureCronTablesSync(db);
    const ring = {
      currentKeyId: 'v2',
      currentSecret: 'current-secret-key-for-test-only-1234',
      previousKeyId: 'v1',
      previousSecret: 'previous-secret-key-for-test-only-5678',
    };
    const nowMs = Date.now();
    const ts = String(Math.floor(nowMs / 1000));
    const nonce1 = 'nonce_abc12345';
    const body = '{}';
    const sig1 = computeCronSignature({ secret: ring.currentSecret, timestamp: ts, nonce: nonce1, rawBody: body });

    const ok1 = await verifyAndConsumeCronRequest(db, ring, { keyId: 'v2', timestamp: ts, nonce: nonce1, signature: sig1, rawBody: body, nowMs });
    assert.equal(ok1.keyId, 'v2');

    // Replay blocked
    await assert.rejects(
      () => verifyAndConsumeCronRequest(db, ring, { keyId: 'v2', timestamp: ts, nonce: nonce1, signature: sig1, rawBody: body, nowMs }),
      (e: unknown) => e instanceof CronAuthError && e.code === 'CRON_NONCE_REPLAYED',
    );

    // Previous key accepted during rotation
    const nonce2 = 'nonce_rot98765';
    const sigPrev = computeCronSignature({ secret: ring.previousSecret, timestamp: ts, nonce: nonce2, rawBody: body });
    const okPrev = await verifyAndConsumeCronRequest(db, ring, { keyId: 'v1', timestamp: ts, nonce: nonce2, signature: sigPrev, rawBody: body, nowMs });
    assert.equal(okPrev.keyId, 'v1');

    // Skewed timestamp rejected
    const oldTs = String(Math.floor((nowMs - 300_000) / 1000));
    const sigOld = computeCronSignature({ secret: ring.currentSecret, timestamp: oldTs, nonce: 'nonce_old11111', rawBody: body });
    await assert.rejects(
      () => verifyAndConsumeCronRequest(db, ring, { keyId: 'v2', timestamp: oldTs, nonce: 'nonce_old11111', signature: sigOld, rawBody: body, nowMs }),
      (e: unknown) => e instanceof CronAuthError && e.code === 'CRON_TIMESTAMP_SKEW',
    );

    // Window idempotency
    assert.equal(await claimCronExecutionWindow(db, ok1.windowKey), true);
    assert.equal(await claimCronExecutionWindow(db, ok1.windowKey), false);
  } finally {
    db.close();
  }
});

test('jobQueue supports atomic claim, fenced lease renewal, checkpoints, backoff DLQ, and crash recovery', async () => {
  const db = makeTestDb();
  try {
    ensureQueueColumnsSync(db);
    const now = new Date('2026-12-26T00:00:00.000Z');
    const nowIso = now.toISOString();

    db.prepare(
      "INSERT INTO channels (owner_uid, name, platform, niche_id, created_at, updated_at) VALUES ('u1', 'Ch1', 'youtube', 1, ?, ?)",
    ).run(nowIso, nowIso);
    const chId = Number((db.prepare('SELECT id FROM channels LIMIT 1').get() as { id: number }).id);

    // Insert 1 render job (max_attempts=2) and 1 publish job
    db.prepare(
      `INSERT INTO publishing_jobs (owner_uid, channel_id, job_type, status, stage, max_attempts, idempotency_key, created_at, updated_at)
       VALUES ('u1', ?, 'render', 'pending', 'queued', 2, 'key_r1', ?, ?)`,
    ).run(chId, nowIso, nowIso);
    db.prepare(
      `INSERT INTO publishing_jobs (owner_uid, channel_id, job_type, status, stage, max_attempts, idempotency_key, created_at, updated_at)
       VALUES ('u1', ?, 'publish_instagram', 'pending', 'queued', 3, 'key_p1', ?, ?)`,
    ).run(chId, nowIso, nowIso);

    const job1 = await claimNextDueJob(db, { workerId: 'w1', now });
    assert.ok(job1);
    assert.equal(job1.job_type, 'render');
    assert.equal(job1.attempts, 1);

    // Fenced renewal & checkpoint
    assert.equal(await renewJobLease(db, { jobId: job1.id, leaseToken: 'wrong_lease', now }), false);
    assert.equal(await renewJobLease(db, { jobId: job1.id, leaseToken: job1.lease_token, now }), true);
    assert.equal(
      await saveJobCheckpoint(db, { jobId: job1.id, leaseToken: job1.lease_token, checkpointStage: 'voice_done', checkpointData: { secs: 32 } }),
      true,
    );

    // First failure schedules retry
    const fail1 = await failJobWithBackoffOrDlq(db, { jobId: job1.id, leaseToken: job1.lease_token, errorMessage: 'temp error', now });
    assert.equal(fail1.status, 'pending');
    assert.equal(fail1.deadLetter, false);

    // Re-claim after retry window -> second failure moves to dead_letter
    const later = new Date(now.getTime() + 120_000);
    const job1Again = await claimNextDueJob(db, { workerId: 'w1', jobTypes: ['render'], now: later });
    assert.ok(job1Again);
    assert.equal(job1Again.checkpoint_stage, 'voice_done');
    const fail2 = await failJobWithBackoffOrDlq(db, { jobId: job1Again.id, leaseToken: job1Again.lease_token, errorMessage: 'hard fail', now: later });
    assert.equal(fail2.status, 'failed');
    assert.equal(fail2.deadLetter, true);

    // Ambiguous publish moves to needs_review (never blind retries)
    const pubJob = await claimNextDueJob(db, { workerId: 'w1', jobTypes: ['publish_instagram'], now: later });
    assert.ok(pubJob);
    const amb = await failJobWithBackoffOrDlq(db, { jobId: pubJob.id, leaseToken: pubJob.lease_token, errorMessage: 'timeout', ambiguousPublish: true, now: later });
    assert.equal(amb.status, 'needs_review');

    // Expired lease reclamation returns render->pending and upload->needs_review
    db.prepare(
      `INSERT INTO publishing_jobs (owner_uid, channel_id, job_type, status, stage, lease_token, lease_expires_at, idempotency_key, created_at, updated_at)
       VALUES ('u1', ?, 'render', 'running', 'rendering', 'l_exp1', '2026-12-25T00:00:00.000Z', 'key_exp1', ?, ?),
              ('u1', ?, 'publish_youtube', 'uploading', 'uploading', 'l_exp2', '2026-12-25T00:00:00.000Z', 'key_exp2', ?, ?)`,
    ).run(chId, nowIso, nowIso, chId, nowIso, nowIso);
    const rec = await reclaimExpiredAtomicLeases(db, now);
    assert.equal(rec.reclaimedRenders, 1);
    assert.equal(rec.heldUploadsForReview, 1);
  } finally {
    db.close();
  }
});

test('geminiGateway RPM throttle, SHA-256 response cache, and quota pause state work accurately', () => {
  resetGeminiRpmAndCacheForTests();
  const base = Date.now();
  assertGeminiRpmAvailable({ nowMs: base, limit: 2 });
  assertGeminiRpmAvailable({ nowMs: base + 1000, limit: 2 });
  assert.throws(() => assertGeminiRpmAvailable({ nowMs: base + 2000, limit: 2 }), /RPM throttle reached/);
  assertGeminiRpmAvailable({ nowMs: base + 61_000, limit: 2 });

  const k = computeGeminiCacheKey('gemini-4-hydrogen', 'hello world');
  assert.equal(getCachedGeminiResponse(k, base), undefined);
  setCachedGeminiResponse(k, { ok: true }, 5000, base);
  assert.deepEqual(getCachedGeminiResponse(k, base + 1000), { ok: true });
  assert.equal(getCachedGeminiResponse(k, base + 6000), undefined);

  const p = recordGeminiQuotaExhaustion('RPD hit', base);
  assert.ok(p.pausedUntil);
  assert.equal(getGeminiPauseState(base).paused, true);
  assert.equal(getGeminiPauseState(Date.parse(p.pausedUntil) + 1000).paused, false);
  resetGeminiRpmAndCacheForTests();
});

test('Stage 3C API routes enforce ready probe, quotas, HMAC cron tick, dual-proof linking, and Review Mode approvals', async () => {
  const prevCronKey = process.env.CRON_SIGNING_KEY_CURRENT;
  const prevCronId = process.env.CRON_SIGNING_KEY_ID;
  process.env.CRON_SIGNING_KEY_CURRENT = 'stage3c-test-cron-signing-key-abcdef123456';
  process.env.CRON_SIGNING_KEY_ID = 'k1';

  const db = makeTestDb();
  const now = new Date().toISOString();
  db.prepare(
    "INSERT INTO users (uid, email, email_verified, display_name, role, active, auth_provider, created_at, updated_at) VALUES ('fb_u1', 'owner@example.com', 1, 'Owner', 'admin', 1, 'google.com', ?, ?)",
  ).run(now, now);
  db.prepare(
    "INSERT INTO users (uid, email, email_verified, display_name, role, active, auth_provider, password_hash, token_version, created_at, updated_at) VALUES ('legacy_u1', 'legacy@example.com', 1, 'Legacy', 'user', 1, 'client_password', 'test-hash-value', 1, ?, ?)",
  ).run(now, now);
  db.prepare(
    "INSERT INTO channels (owner_uid, name, platform, niche_id, created_at, updated_at) VALUES ('fb_u1', 'YT', 'youtube', 1, ?, ?)",
  ).run(now, now);
  const chId = Number((db.prepare('SELECT id FROM channels LIMIT 1').get() as { id: number }).id);
  db.prepare(
    "INSERT INTO content_projects (owner_uid, channel_id, title, topic, created_at, updated_at) VALUES ('fb_u1', ?, 'Demo', 'Demo topic', ?, ?)",
  ).run(chId, now, now);
  const projId = Number((db.prepare('SELECT id FROM content_projects LIMIT 1').get() as { id: number }).id);

  const app = createStudioApp(db, {
    tokenVerifier: async (tok) => {
      if (tok === 'tok_fb_u1') return { uid: 'fb_u1', email: 'owner@example.com', emailVerified: true, name: 'Owner' };
      if (tok === 'tok_fb_new') return { uid: 'fb_new_99', email: 'different@example.com', emailVerified: true, name: 'New FB' };
      throw new Error('bad token');
    },
  });

  const server = app.listen(0);
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    // 1. /api/ready
    const readyRes = await fetch(`${baseUrl}/api/ready`);
    assert.equal(readyRes.status, 200);
    const readyJson = await readyRes.json() as { status: string; data_backend: string };
    assert.equal(readyJson.status, 'ready');
    assert.equal(readyJson.data_backend, 'sqlite');

    // 2. /api/system/capabilities & /api/system/quotas
    const capRes = await fetch(`${baseUrl}/api/system/capabilities`, { headers: { Authorization: 'Bearer tok_fb_u1' } });
    assert.equal(capRes.status, 200);
    assert.equal((await capRes.json() as { review_mode_mandatory: boolean }).review_mode_mandatory, true);

    const quotaRes = await fetch(`${baseUrl}/api/system/quotas`, { headers: { Authorization: 'Bearer tok_fb_u1' } });
    assert.equal(quotaRes.status, 200);
    const quotaJson = await quotaRes.json() as { resources: unknown[] };
    assert.equal(quotaJson.resources.length, 8);

    // 3. /api/cron/tick (missing sig -> 401; valid sig -> executed; second valid sig same window -> skipped)
    const unauthCron = await fetch(`${baseUrl}/api/cron/tick`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(unauthCron.status, 401);

    const rawBody = '{}';
    const ts = String(Math.floor(Date.now() / 1000));
    const nonceA = `n_${crypto.randomBytes(8).toString('hex')}`;
    const sigA = computeCronSignature({ secret: process.env.CRON_SIGNING_KEY_CURRENT!, timestamp: ts, nonce: nonceA, rawBody });
    const cronOk = await fetch(`${baseUrl}/api/cron/tick`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Cron-Key-Id': 'k1',
        'X-Cron-Timestamp': ts,
        'X-Cron-Nonce': nonceA,
        'X-Cron-Signature': sigA,
      },
      body: rawBody,
    });
    assert.equal(cronOk.status, 200);
    assert.equal((await cronOk.json() as { skipped: boolean }).skipped, false);

    const nonceB = `n_${crypto.randomBytes(8).toString('hex')}`;
    const sigB = computeCronSignature({ secret: process.env.CRON_SIGNING_KEY_CURRENT!, timestamp: ts, nonce: nonceB, rawBody });
    const cronDup = await fetch(`${baseUrl}/api/cron/tick`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Cron-Key-Id': 'k1',
        'X-Cron-Timestamp': ts,
        'X-Cron-Nonce': nonceB,
        'X-Cron-Signature': sigB,
      },
      body: rawBody,
    });
    assert.equal(cronDup.status, 200);
    assert.equal((await cronDup.json() as { skipped: boolean }).skipped, true);

    // 4. Explicit dual-proof Firebase account linking
    const legacyToken = signStudioSessionToken({
      sub: 'legacy_u1',
      email: 'legacy@example.com',
      name: 'Legacy',
      role: 'user',
      auth_type: 'client_password',
      tv: 1,
    });
    const linkMissingConfirm = await fetch(`${baseUrl}/api/auth/link-firebase`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${legacyToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ firebase_id_token: 'tok_fb_new' }),
    });
    assert.equal(linkMissingConfirm.status, 422);

    const linkOk = await fetch(`${baseUrl}/api/auth/link-firebase`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${legacyToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ firebase_id_token: 'tok_fb_new', confirm: true }),
    });
    assert.equal(linkOk.status, 200);
    assert.equal((await linkOk.json() as { linked_event_recorded: boolean }).linked_event_recorded, true);

    // 5. Human Review Mode approval ledger
    const appRes = await fetch(`${baseUrl}/api/projects/${projId}/review-approval`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok_fb_u1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ platform: 'youtube', decision: 'approved', note: 'Reviewed cleanly' }),
    });
    assert.equal(appRes.status, 200);
    assert.equal((await appRes.json() as { decision: string }).decision, 'approved');

    const listRes = await fetch(`${baseUrl}/api/projects/${projId}/review-approval`, {
      headers: { Authorization: 'Bearer tok_fb_u1' },
    });
    assert.equal(listRes.status, 200);
    assert.equal(((await listRes.json() as { approvals: unknown[] }).approvals).length, 1);
  } finally {
    server.close();
    db.close();
    if (prevCronKey === undefined) delete process.env.CRON_SIGNING_KEY_CURRENT;
    else process.env.CRON_SIGNING_KEY_CURRENT = prevCronKey;
    if (prevCronId === undefined) delete process.env.CRON_SIGNING_KEY_ID;
    else process.env.CRON_SIGNING_KEY_ID = prevCronId;
  }
});
