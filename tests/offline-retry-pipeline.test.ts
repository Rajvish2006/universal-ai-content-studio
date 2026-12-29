import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openDatabase, getOrInitUserSettings, nowIso, runMigrations } from '../server/db.ts';
import {
  getOwnerNarrationPath,
  mergeBuildParts,
  parseBuildPartsJson,
} from '../server/services/media.ts';
import {
  processNextPendingJob,
  resumeWaitingForInternetJobs,
  setAutomationRuntimeControl,
} from '../server/services/scheduler.ts';
import { createStudioApp } from '../server/app.ts';
import { signLocalSessionToken } from '../server/auth.ts';

function seedUserAndChannel(db: ReturnType<typeof openDatabase>, uid = 'u_retry_test') {
  const ts = nowIso();
  db.prepare(
    "INSERT OR IGNORE INTO users (uid, email, email_verified, display_name, role, active, created_at, updated_at) VALUES (?, 'retry@example.com', 1, 'Retry Tester', 'user', 1, ?, ?)",
  ).run(uid, ts, ts);
  getOrInitUserSettings(db, uid);
  const niche = db.prepare('SELECT id FROM niches LIMIT 1').get() as { id: number };
  const ch = db
    .prepare(
      `INSERT INTO channels (
         owner_uid, name, platform, niche_id, language, audience, style, tone,
         duration_seconds, posts_per_day, publish_window_start, publish_window_end,
         timezone, automation_mode, approval_required, active, created_at, updated_at
       ) VALUES (?, 'Test Channel', 'youtube', ?, 'English', 'Creators', 'Educational', 'Clear', 35, 2, '00:00', '23:59', 'UTC', 'auto', 0, 1, ?, ?)`,
    )
    .run(uid, niche.id, ts, ts);
  const channelId = Number(ch.lastInsertRowid);
  const proj = db
    .prepare(
      `INSERT INTO content_projects (
         owner_uid, channel_id, topic, title, hook, script, language, duration_seconds,
         tone, status, approval_status, auto_render, include_narration, created_at, updated_at
       ) VALUES (?, ?, 'AI news', 'AI Breakdown', 'Watch this.', 'Here are three concrete AI breakthroughs shaping 2026.', 'English', 35, 'Clear', 'draft', 'approved', 1, 1, ?, ?)`,
    )
    .run(uid, channelId, ts, ts);
  return { uid, channelId, contentId: Number(proj.lastInsertRowid), ts };
}

async function withServer(app: ReturnType<typeof createStudioApp>, fn: (baseUrl: string) => Promise<void>) {
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('v21 migration adds partial build checkpoint columns and helpers preserve untouched parts', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uacs-v21-test-'));
  const dbPath = path.join(tmpDir, 'test.db');
  const db = openDatabase(dbPath);
  try {
    // Re-running migrations must be idempotent
    runMigrations(db);
    const cols = new Set(
      (db.prepare('PRAGMA table_info(content_projects)').all() as Array<{ name: string }>).map((c) => c.name),
    );
    for (const expected of [
      'narration_path',
      'narration_status',
      'narration_error',
      'narration_provider',
      'video_status',
      'video_error',
      'build_parts_json',
    ]) {
      assert.ok(cols.has(expected), `Missing column content_projects.${expected}`);
    }

    const jobCols = new Set(
      (db.prepare('PRAGMA table_info(publishing_jobs)').all() as Array<{ name: string }>).map((c) => c.name),
    );
    assert.ok(jobCols.has('priority'), 'Missing column publishing_jobs.priority');

    const initial = mergeBuildParts('{}', {
      script: { status: 'ready', updated_at: nowIso() },
      voiceover: { status: 'failed', error: '429 quota', updated_at: nowIso() },
    });
    const updated = mergeBuildParts(JSON.stringify(initial), {
      video: { status: 'ready', updated_at: nowIso() },
    });
    const parsed = parseBuildPartsJson(JSON.stringify(updated));
    assert.equal(parsed.script?.status, 'ready');
    assert.equal(parsed.voiceover?.status, 'failed');
    assert.equal(parsed.video?.status, 'ready');

    const narrPath = getOwnerNarrationPath('owner_1', 5, 9);
    assert.ok(narrPath.endsWith('content-9.narration.wav'));
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('resumeWaitingForInternetJobs restores build jobs to pending and publish jobs to scheduled', () => {
  const db = openDatabase(':memory:');
  try {
    const { uid, channelId, contentId, ts } = seedUserAndChannel(db);
    db.prepare(
      "INSERT INTO platform_accounts (owner_uid, channel_id, platform, connected, updated_at) VALUES (?, ?, 'youtube', 1, ?)",
    ).run(uid, channelId, ts);

    db.prepare(
      `INSERT INTO publishing_jobs (owner_uid, channel_id, content_id, job_type, status, stage, idempotency_key, created_at, updated_at)
       VALUES (?, ?, ?, 'generate', 'waiting_for_internet', 'waiting_for_internet', 'k_gen_off', ?, ?)`,
    ).run(uid, channelId, contentId, ts, ts);
    db.prepare(
      `INSERT INTO publishing_jobs (owner_uid, channel_id, content_id, job_type, status, stage, idempotency_key, created_at, updated_at)
       VALUES (?, ?, ?, 'retry_voiceover', 'waiting_for_internet', 'waiting_for_internet', 'k_vo_off', ?, ?)`,
    ).run(uid, channelId, contentId, ts, ts);
    db.prepare(
      `INSERT INTO publishing_jobs (owner_uid, channel_id, content_id, job_type, status, stage, idempotency_key, created_at, updated_at)
       VALUES (?, ?, ?, 'publish_youtube', 'waiting_for_internet', 'waiting_for_internet', 'k_pub_off', ?, ?)`,
    ).run(uid, channelId, contentId, ts, ts);

    const rec = resumeWaitingForInternetJobs(db, {
      internet_online: true,
      internet_latency_ms: 20,
      youtube_api_status: 'available',
      youtube_latency_ms: 25,
      instagram_api_status: 'available',
      instagram_latency_ms: 25,
      ollama_online: false,
      ollama_url: '',
      ollama_models: [],
      ollama_latency_ms: null,
      ollama_error: null,
      checked_at: ts,
      recovered_from_offline: true,
    });
    assert.equal(rec.resumed, 3);

    const byKey = new Map(
      (db.prepare('SELECT idempotency_key, status FROM publishing_jobs').all() as Array<{ idempotency_key: string; status: string }>).map(
        (r) => [r.idempotency_key, r.status],
      ),
    );
    assert.equal(byKey.get('k_gen_off'), 'pending');
    assert.equal(byKey.get('k_vo_off'), 'pending');
    assert.equal(byKey.get('k_pub_off'), 'scheduled');
  } finally {
    db.close();
  }
});

test('partial retry API, attempts reset, offline bulk queue actions, and active status handling work end-to-end', async () => {
  const db = openDatabase(':memory:');
  try {
    const { uid, channelId, contentId, ts } = seedUserAndChannel(db);
    setAutomationRuntimeControl(db, 'paused', 'test hold');

    // Simulate exhausted failed render job + saved voiceover WAV
    const fakeNarr = getOwnerNarrationPath(uid, channelId, contentId);
    fs.writeFileSync(fakeNarr, Buffer.alloc(512, 1));
    db.prepare(
      "UPDATE content_projects SET narration_path = ?, narration_status = 'ready', video_status = 'failed', status = 'failed' WHERE id = ?",
    ).run(fakeNarr, contentId);

    const insJob = db
      .prepare(
        `INSERT INTO publishing_jobs (
           owner_uid, channel_id, content_id, job_type, status, stage, attempts, max_attempts,
           error, idempotency_key, created_at, updated_at
         ) VALUES (?, ?, ?, 'render', 'failed', 'dead_letter', 3, 3, 'FFmpeg exit 1', 'k_fail_1', ?, ?)`,
      )
      .run(uid, channelId, contentId, ts, ts);
    const failedJobId = Number(insJob.lastInsertRowid);

    const insWorkerJob = db
      .prepare(
        `INSERT INTO publishing_jobs (
           owner_uid, channel_id, content_id, job_type, execution_target, status, stage,
           idempotency_key, created_at, updated_at
         ) VALUES (?, ?, ?, 'render', 'local_worker', 'pending', 'awaiting_local_worker', 'k_wrk_1', ?, ?)`,
      )
      .run(uid, channelId, contentId, ts, ts);
    const workerJobId = Number(insWorkerJob.lastInsertRowid);

    const token = signLocalSessionToken({ uid, email: 'retry@example.com', role: 'user', display_name: 'Retry Tester' });
    const headers = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    };

    const app = createStudioApp(db);
    await withServer(app, async (baseUrl) => {
      // 1) Manual retry resets attempts to 0 and clears failed project status
      const retryRes = await fetch(`${baseUrl}/api/automation/jobs/${failedJobId}/retry`, { method: 'POST', headers });
      assert.equal(retryRes.status, 200);
      const jobAfterRetry = db.prepare('SELECT status, attempts FROM publishing_jobs WHERE id = ?').get(failedJobId) as {
        status: string;
        attempts: number;
      };
      assert.equal(jobAfterRetry.status, 'pending');
      assert.equal(jobAfterRetry.attempts, 0);

      // 2) Partial retry: voiceover
      const voRes = await fetch(`${baseUrl}/api/content/${contentId}/retry-part`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ part: 'voiceover', allow_offline_tts: true }),
      });
      assert.equal(voRes.status, 202);
      const voJson = (await voRes.json()) as { job_type: string; part: string };
      assert.equal(voJson.job_type, 'retry_voiceover');

      // 3) Partial retry: video (reuses existing narration WAV)
      const vidRes = await fetch(`${baseUrl}/api/content/${contentId}/retry-part`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ part: 'video', reuse_narration: true }),
      });
      assert.equal(vidRes.status, 202);
      const vidJson = (await vidRes.json()) as { job_type: string; reusing_narration: boolean };
      assert.equal(vidJson.job_type, 'retry_video');
      assert.equal(vidJson.reusing_narration, true);

      // 4) Force server execution on stalled local worker job
      const fsRes = await fetch(`${baseUrl}/api/automation/jobs/${workerJobId}/force-server`, { method: 'POST', headers });
      assert.equal(fsRes.status, 200);
      const wkAfter = db.prepare('SELECT execution_target, status FROM publishing_jobs WHERE id = ?').get(workerJobId) as {
        execution_target: string;
        status: string;
      };
      assert.equal(wkAfter.execution_target, 'cloud');
      assert.equal(wkAfter.status, 'pending');

      // 5) Priority bump
      const prioRes = await fetch(`${baseUrl}/api/automation/jobs/${workerJobId}/priority`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ priority: 5 }),
      });
      assert.equal(prioRes.status, 200);
      const wkPrio = db.prepare('SELECT priority FROM publishing_jobs WHERE id = ?').get(workerJobId) as { priority: number };
      assert.equal(wkPrio.priority, 5);

      // 6) Settings allow local offline TTS provider
      const setRes = await fetch(`${baseUrl}/api/settings`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ tts_provider: 'local' }),
      });
      assert.equal(setRes.status, 200);

      // 7) Dashboard includes free_backend_status & build_parts
      const dashRes = await fetch(`${baseUrl}/api/automation/dashboard`, { headers });
      assert.equal(dashRes.status, 200);
      const dashJson = (await dashRes.json()) as { free_backend_status?: { ffmpeg_available?: boolean }; jobs: Array<{ has_narration?: boolean }> };
      assert.ok(dashJson.free_backend_status && typeof dashJson.free_backend_status.ffmpeg_available === 'boolean');
      assert.ok(dashJson.jobs.some((j) => j.has_narration === true));

      // 8) DELETE render preserves narration_path by default
      const delRes = await fetch(`${baseUrl}/api/content/${contentId}/render`, { method: 'DELETE', headers });
      assert.equal(delRes.status, 200);
      const delJson = (await delRes.json()) as { narration_preserved: boolean };
      assert.equal(delJson.narration_preserved, true);
      assert.ok(fs.existsSync(fakeNarr));

      // 9) Bulk cancel includes 'rendering' and 'generating' active statuses
      db.prepare("UPDATE publishing_jobs SET status = 'rendering' WHERE id = ?").run(failedJobId);
      const cancelBulkRes = await fetch(`${baseUrl}/api/jobs/cancel-bulk`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ job_ids: [failedJobId] }),
      });
      assert.equal(cancelBulkRes.status, 200);
      const cbJson = (await cancelBulkRes.json()) as { canceled: number };
      assert.equal(cbJson.canceled, 1);

      // 10) Clear canceled jobs works
      const clearRes = await fetch(`${baseUrl}/api/automation/jobs/clear-finished`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ include_ready: false }),
      });
      assert.equal(clearRes.status, 200);
      const clJson = (await clearRes.json()) as { cleared: number };
      assert.ok(clJson.cleared >= 1);
    });
    fs.rmSync(fakeNarr, { force: true });
  } finally {
    db.close();
  }
});

test('processNextPendingJob records clear status_reason when publish job is held by simulation mode', async () => {
  const db = openDatabase(':memory:');
  try {
    const { uid, channelId, contentId, ts } = seedUserAndChannel(db);
    setAutomationRuntimeControl(db, 'running', null);
    db.prepare(
      "INSERT INTO platform_accounts (owner_uid, channel_id, platform, connected, updated_at) VALUES (?, ?, 'youtube', 1, ?)",
    ).run(uid, channelId, ts);
    db.prepare("UPDATE user_settings SET simulation_mode = 1, automation_enabled = 1 WHERE owner_uid = ?").run(uid);

    const ins = db
      .prepare(
        `INSERT INTO publishing_jobs (owner_uid, channel_id, content_id, job_type, status, stage, idempotency_key, created_at, updated_at)
         VALUES (?, ?, ?, 'publish_youtube', 'scheduled', 'awaiting_publish_window', 'k_sim_hold', ?, ?)`,
      )
      .run(uid, channelId, contentId, ts, ts);
    const jobId = Number(ins.lastInsertRowid);

    await processNextPendingJob(db, false);
    const row = db.prepare('SELECT status_reason FROM publishing_jobs WHERE id = ?').get(jobId) as { status_reason: string };
    assert.match(row.status_reason, /Simulation Mode/i);
  } finally {
    db.close();
  }
});
