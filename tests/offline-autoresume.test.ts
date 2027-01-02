import assert from 'node:assert/strict';
import test from 'node:test';
import { nowIso, openInitializedDatabase } from '../server/db.ts';
import {
  processNextPendingJob,
  resumeWaitingForInternetJobs,
  runScheduledDailyWorkflows,
} from '../server/services/scheduler.ts';
import type { ConnectivitySnapshot } from '../server/services/connectivity.ts';

function seedUserAndChannel(
  db: ReturnType<typeof openInitializedDatabase>,
  opts: {
    ownerUid: string;
    publishingMode: 'review' | 'full_auto';
    approvalRequired: 0 | 1;
    channelName: string;
  },
) {
  const ts = nowIso();
  db.prepare(
    `INSERT OR IGNORE INTO users (uid, email, display_name, role, created_at, updated_at)
     VALUES (?, ?, 'Test User', 'creator', ?, ?)`,
  ).run(opts.ownerUid, `${opts.ownerUid}@example.com`, ts, ts);
  db.prepare(
    `INSERT OR IGNORE INTO tenants (id, name, slug, owner_uid, created_at, updated_at)
     VALUES (?, 'Test Tenant', ?, ?, ?, ?)`,
  ).run(`ten_${opts.ownerUid}`, opts.ownerUid, opts.ownerUid, ts, ts);
  db.prepare(
    `INSERT OR IGNORE INTO user_settings (
       owner_uid, automation_enabled, simulation_mode, emergency_stop,
       routing_mode, free_tier_only, timezone, updated_at
     ) VALUES (?, 1, 0, 0, 'intelligent', 1, 'UTC', ?)`,
  ).run(opts.ownerUid, ts);
  db.prepare(
    `INSERT OR IGNORE INTO niches (owner_uid, name, description, created_at)
     VALUES (?, 'Tech', 'Tech niche', ?)`,
  ).run(opts.ownerUid, ts);
  const niche = db.prepare('SELECT id FROM niches WHERE owner_uid = ? LIMIT 1').get(opts.ownerUid) as { id: number };
  const chRes = db
    .prepare(
      `INSERT INTO channels (
         tenant_id, owner_uid, name, platform, niche_id, language, audience, style, tone,
         duration_seconds, posts_per_day, publish_window_start, publish_window_end, timezone,
         automation_mode, publishing_mode, approval_required, agent_enabled, active, created_at, updated_at
       ) VALUES (?, ?, ?, 'youtube', ?, 'English', 'General', 'Explainer', 'Engaging',
         35, 2, '00:00', '23:59', 'UTC', 'auto', ?, ?, 1, 1, ?, ?)`,
    )
    .run(
      `ten_${opts.ownerUid}`,
      opts.ownerUid,
      opts.channelName,
      niche.id,
      opts.publishingMode,
      opts.approvalRequired,
      ts,
      ts,
    );
  const channelId = Number(chRes.lastInsertRowid);
  db.prepare(
    `INSERT INTO platform_accounts (tenant_id, owner_uid, channel_id, platform, connected, updated_at)
     VALUES (?, ?, ?, 'youtube', 1, ?)`,
  ).run(`ten_${opts.ownerUid}`, opts.ownerUid, channelId, ts);
  return { channelId, nicheId: niche.id, ts };
}

test('offline runtime state parks publish job in waiting_for_internet and resumes on reconnect', async () => {
  const db = openInitializedDatabase(':memory:');
  try {
    const ownerUid = 'offline_user_1';
    const { channelId, ts } = seedUserAndChannel(db, {
      ownerUid,
      publishingMode: 'full_auto',
      approvalRequired: 0,
      channelName: 'AutoYT',
    });

    const projRes = db
      .prepare(
        `INSERT INTO content_projects (
           tenant_id, owner_uid, channel_id, topic, title, language, duration_seconds,
           tone, approval_status, status, rendered_path, auto_publish, created_at, updated_at
         ) VALUES (?, ?, ?, 'Offline topic', 'Offline title', 'English', 35,
           'Engaging', 'approved', 'ready', '/tmp/fake.mp4', 1, ?, ?)`,
      )
      .run(`ten_${ownerUid}`, ownerUid, channelId, ts, ts);
    const contentId = Number(projRes.lastInsertRowid);

    const scheduledAt = '2026-12-28T10:00:00.000Z';
    const jobRes = db
      .prepare(
        `INSERT INTO publishing_jobs (
           tenant_id, owner_uid, channel_id, content_id, job_type, status, stage,
           progress, scheduled_at, idempotency_key, created_at, updated_at
         ) VALUES (?, ?, ?, ?, 'publish_youtube', 'scheduled', 'awaiting_publish_window',
           0, ?, 'idem_offline_test_1', ?, ?)`,
      )
      .run(`ten_${ownerUid}`, ownerUid, channelId, contentId, scheduledAt, ts, ts);
    const jobId = Number(jobRes.lastInsertRowid);

    // Simulate cached offline state probed by checkConnectivity
    db.prepare(
      `INSERT OR REPLACE INTO system_runtime_state (
         id, automation_state, internet_online, youtube_api_status, instagram_api_status,
         ollama_online, ollama_url, ollama_models_json, last_connectivity_check_at, updated_at
       ) VALUES (1, 'running', 0, 'unavailable', 'unavailable', 0, '', '[]', ?, ?)`,
    ).run(ts, ts);

    // Call WITHOUT connectivityOverride (same as 5s server.ts worker loop)
    const processed = await processNextPendingJob(db);
    assert.equal(processed, true);

    const parked = db
      .prepare('SELECT status, stage, original_scheduled_at, network_blocked_at FROM publishing_jobs WHERE id = ?')
      .get(jobId) as {
      status: string;
      stage: string;
      original_scheduled_at: string | null;
      network_blocked_at: string | null;
    };
    assert.equal(parked.status, 'waiting_for_internet');
    assert.equal(parked.stage, 'waiting_for_internet');
    assert.equal(parked.original_scheduled_at, scheduledAt);
    assert.ok(parked.network_blocked_at);

    // Now simulate internet + YouTube API recovery
    const onlineSnapshot: ConnectivitySnapshot = {
      internet_online: true,
      internet_latency_ms: 40,
      youtube_api_status: 'available',
      youtube_latency_ms: 55,
      instagram_api_status: 'available',
      instagram_latency_ms: 60,
      ollama_online: false,
      ollama_url: '',
      ollama_models: [],
      ollama_latency_ms: null,
      ollama_error: null,
      checked_at: nowIso(),
      recovered_from_offline: true,
    };
    const recovery = resumeWaitingForInternetJobs(db, onlineSnapshot);
    assert.equal(recovery.resumed, 1);
    assert.equal(recovery.skippedAuth, 0);

    const resumedJob = db
      .prepare('SELECT status, stage, original_scheduled_at, network_blocked_at FROM publishing_jobs WHERE id = ?')
      .get(jobId) as {
      status: string;
      stage: string;
      original_scheduled_at: string | null;
      network_blocked_at: string | null;
    };
    assert.equal(resumedJob.status, 'scheduled');
    assert.equal(resumedJob.stage, 'recovered_online_queued');
    assert.equal(resumedJob.original_scheduled_at, scheduledAt);
    assert.equal(resumedJob.network_blocked_at, null);
  } finally {
    db.close();
  }
});

test('runScheduledDailyWorkflows queues offline local drafts with full_auto flag and respects cooldown', async () => {
  const db = openInitializedDatabase(':memory:');
  try {
    const ownerUid = 'daily_offline_user';
    const fullAutoCh = seedUserAndChannel(db, {
      ownerUid,
      publishingMode: 'full_auto',
      approvalRequired: 0,
      channelName: 'FullAutoCh',
    });
    const reviewCh = seedUserAndChannel(db, {
      ownerUid,
      publishingMode: 'review',
      approvalRequired: 1,
      channelName: 'ReviewCh',
    });

    const offlineWithOllama: ConnectivitySnapshot = {
      internet_online: false,
      internet_latency_ms: null,
      youtube_api_status: 'unavailable',
      youtube_latency_ms: null,
      instagram_api_status: 'unavailable',
      instagram_latency_ms: null,
      ollama_online: true,
      ollama_url: 'http://127.0.0.1:11434',
      ollama_models: ['llama3.2'],
      ollama_latency_ms: 12,
      ollama_error: null,
      checked_at: nowIso(),
      recovered_from_offline: false,
    };

    const first = await runScheduledDailyWorkflows(db, {
      cooldownMs: 60_000,
      connectivityOverride: offlineWithOllama,
    });
    assert.equal(first.ownersProcessed, 1);
    assert.equal(first.draftsQueued, 2);

    const autoRow = db
      .prepare('SELECT auto_publish, approval_status FROM content_projects WHERE channel_id = ?')
      .get(fullAutoCh.channelId) as { auto_publish: number; approval_status: string };
    const reviewRow = db
      .prepare('SELECT auto_publish, approval_status FROM content_projects WHERE channel_id = ?')
      .get(reviewCh.channelId) as { auto_publish: number; approval_status: string };

    assert.equal(autoRow.auto_publish, 1);
    assert.equal(autoRow.approval_status, 'pending_review');
    assert.equal(reviewRow.auto_publish, 0);
    assert.equal(reviewRow.approval_status, 'pending_review');

    // Cooldown prevents spinning on immediate second call
    const second = await runScheduledDailyWorkflows(db, {
      cooldownMs: 60_000,
      connectivityOverride: offlineWithOllama,
    });
    assert.equal(second.ownersProcessed, 0);
    assert.equal(second.draftsQueued, 0);
  } finally {
    db.close();
  }
});
