import assert from 'node:assert/strict';
import test from 'node:test';
import { getOrInitUserSettings, nowIso, openInitializedDatabase } from '../server/db.ts';
import { createAgentToolset } from '../server/services/agent.ts';

function seedFixture() {
  const db = openInitializedDatabase(':memory:');
  const ts = nowIso();

  for (const uid of ['owner_a', 'owner_b']) {
    db.prepare(
      `INSERT INTO users (uid, email, display_name, role, created_at, updated_at)
       VALUES (?, ?, 'Creator', 'creator', ?, ?)`,
    ).run(uid, `${uid}@example.com`, ts, ts);
    db.prepare(
      `INSERT INTO tenants (id, name, slug, owner_uid, created_at, updated_at)
       VALUES (?, 'Tenant', ?, ?, ?, ?)`,
    ).run(`ten_${uid}`, uid, uid, ts, ts);
    db.prepare(
      `INSERT INTO user_settings (
         owner_uid, automation_enabled, simulation_mode, emergency_stop,
         routing_mode, free_tier_only, timezone, updated_at
       ) VALUES (?, 1, 1, 0, 'intelligent', 1, 'UTC', ?)`,
    ).run(uid, ts);
    db.prepare(
      `INSERT INTO niches (owner_uid, name, description, created_at)
       VALUES (?, 'Tech', 'Tech news', ?)`,
    ).run(uid, ts);
  }

  const nicheA = Number(
    (db.prepare("SELECT id FROM niches WHERE owner_uid = 'owner_a' LIMIT 1").get() as { id: number }).id,
  );
  const nicheB = Number(
    (db.prepare("SELECT id FROM niches WHERE owner_uid = 'owner_b' LIMIT 1").get() as { id: number }).id,
  );

  const chA = Number(
    db
      .prepare(
        `INSERT INTO channels (
           tenant_id, owner_uid, name, platform, niche_id, language, audience, style, tone,
           duration_seconds, posts_per_day, publish_window_start, publish_window_end, timezone,
           automation_mode, publishing_mode, approval_required, agent_enabled, active, created_at, updated_at
         ) VALUES ('ten_owner_a', 'owner_a', 'AlphaYT', 'youtube', ?, 'English', 'Devs', 'Explainer', 'Warm',
           35, 2, '09:00', '21:00', 'UTC', 'auto', 'review', 1, 1, 1, ?, ?)`,
      )
      .run(nicheA, ts, ts).lastInsertRowid,
  );

  const chB = Number(
    db
      .prepare(
        `INSERT INTO channels (
           tenant_id, owner_uid, name, platform, niche_id, language, audience, style, tone,
           duration_seconds, posts_per_day, publish_window_start, publish_window_end, timezone,
           automation_mode, publishing_mode, approval_required, agent_enabled, active, created_at, updated_at
         ) VALUES ('ten_owner_b', 'owner_b', 'BetaIG', 'instagram', ?, 'English', 'All', 'Shorts', 'Fun',
           30, 1, '10:00', '20:00', 'UTC', 'manual', 'review', 1, 0, 1, ?, ?)`,
      )
      .run(nicheB, ts, ts).lastInsertRowid,
  );

  const draftA = Number(
    db
      .prepare(
        `INSERT INTO content_projects (
           tenant_id, owner_uid, channel_id, topic, title, language, duration_seconds,
           tone, script, description, approval_status, status, rendered_path, created_at, updated_at
         ) VALUES ('ten_owner_a', 'owner_a', ?, 'AI news', 'Alpha Draft 1', 'English', 35,
           'Warm', 'Hello world script', 'Caption 1', 'pending_review', 'ready', '/tmp/alpha.mp4', ?, ?)`,
      )
      .run(chA, ts, ts).lastInsertRowid,
  );

  const draftB = Number(
    db
      .prepare(
        `INSERT INTO content_projects (
           tenant_id, owner_uid, channel_id, topic, title, language, duration_seconds,
           tone, script, description, approval_status, status, rendered_path, created_at, updated_at
         ) VALUES ('ten_owner_b', 'owner_b', ?, 'Other', 'Beta Secret Draft', 'English', 30,
           'Fun', 'Other script', 'Other caption', 'pending_review', 'ready', '/tmp/beta.mp4', ?, ?)`,
      )
      .run(chB, ts, ts).lastInsertRowid,
  );

  const channelRowA = db.prepare('SELECT * FROM channels WHERE id = ?').get(chA) as any;
  return { db, chA, chB, draftA, draftB, channelRowA, ts };
}

test('get_production_overview returns accurate counts and isolates owners', async () => {
  const { db, chA, chB, draftA, draftB, channelRowA, ts } = seedFixture();
  try {
    db.prepare(
      `INSERT INTO publishing_jobs (
         tenant_id, owner_uid, channel_id, content_id, job_type, status, stage,
         progress, error, idempotency_key, created_at, updated_at
       ) VALUES
         ('ten_owner_a', 'owner_a', ?, ?, 'publish_youtube', 'failed', 'upload', 0, 'Timeout', 'idem_a1', ?, ?),
         ('ten_owner_a', 'owner_a', ?, ?, 'publish_youtube', 'waiting_for_internet', 'offline', 0, 'Offline', 'idem_a2', ?, ?),
         ('ten_owner_b', 'owner_b', ?, ?, 'publish_instagram', 'failed', 'upload', 0, 'Other fail', 'idem_b1', ?, ?)`,
    ).run(chA, draftA, ts, ts, chA, draftA, ts, ts, chB, draftB, ts, ts);

    const toolset = createAgentToolset(db, 'owner_a', channelRowA, getOrInitUserSettings(db, 'owner_a'), {
      triggerType: 'manual',
    });
    const overview = (await toolset.executeTool('get_production_overview', {})) as any;

    assert.equal(overview.channels.length, 1);
    assert.equal(overview.channels[0].name, 'AlphaYT');
    assert.equal(overview.pipeline_counts.pending_review, 1);
    assert.equal(overview.pipeline_counts.failed, 1);
    assert.equal(overview.pipeline_counts.waiting_for_internet, 1);
    assert.equal(overview.recent_failures.length, 2);
    assert.equal(overview.safety.simulation_mode, true);
    assert.equal(overview.safety.emergency_stop, false);
  } finally {
    db.close();
  }
});

test('list_and_manage_jobs blocks retrying already-published posts and cancels active jobs cleanly', async () => {
  const { db, chA, draftA, channelRowA, ts } = seedFixture();
  try {
    const failedJobId = Number(
      db
        .prepare(
          `INSERT INTO publishing_jobs (
             tenant_id, owner_uid, channel_id, content_id, job_type, status, stage,
             progress, error, idempotency_key, created_at, updated_at
           ) VALUES ('ten_owner_a', 'owner_a', ?, ?, 'publish_youtube', 'failed', 'upload', 0, 'Net err', 'idem_dup_1', ?, ?)`,
        )
        .run(chA, draftA, ts, ts).lastInsertRowid,
    );

    const pendingJobId = Number(
      db
        .prepare(
          `INSERT INTO publishing_jobs (
             tenant_id, owner_uid, channel_id, content_id, job_type, status, stage,
             progress, error, idempotency_key, created_at, updated_at
           ) VALUES ('ten_owner_a', 'owner_a', ?, ?, 'render', 'pending', 'queued', 0, '', 'idem_cancel_1', ?, ?)`,
        )
        .run(chA, draftA, ts, ts).lastInsertRowid,
    );

    // Insert published_posts record to simulate already-published content
    db.prepare(
      `INSERT INTO published_posts (
         tenant_id, owner_uid, channel_id, content_id, platform, platform_post_id, platform_url,
         privacy_status, published_at
       ) VALUES ('ten_owner_a', 'owner_a', ?, ?, 'youtube', 'yt_123', 'https://youtube.com/watch?v=yt_123', 'private', ?)`,
    ).run(chA, draftA, ts);

    const toolset = createAgentToolset(db, 'owner_a', channelRowA, getOrInitUserSettings(db, 'owner_a'), {
      triggerType: 'manual',
    });

    // Retry must be blocked due to duplicate published_posts entry
    const retryRes = (await toolset.executeTool('list_and_manage_jobs', {
      action: 'retry',
      job_id: failedJobId,
    })) as any;
    assert.equal(retryRes.code, 'DUPLICATE_PREVENTED');

    // Cancel pending render job works and logs audit event
    const cancelRes = (await toolset.executeTool('list_and_manage_jobs', {
      action: 'cancel',
      job_id: pendingJobId,
    })) as any;
    assert.equal(cancelRes.canceled, true);
    const row = db.prepare('SELECT status FROM publishing_jobs WHERE id = ?').get(pendingJobId) as { status: string };
    assert.equal(row.status, 'canceled');
  } finally {
    db.close();
  }
});

test('list_and_review_drafts blocks autonomous approvals and allows authenticated human approvals', async () => {
  const { db, draftA, draftB, channelRowA } = seedFixture();
  try {
    const autoTools = createAgentToolset(db, 'owner_a', channelRowA, getOrInitUserSettings(db, 'owner_a'), {
      triggerType: 'autonomous',
    });
    const blocked = (await autoTools.executeTool('list_and_review_drafts', {
      action: 'approve',
      content_id: draftA,
    })) as any;
    assert.equal(blocked.code, 'NON_HUMAN_APPROVAL_BLOCKED');

    const manualTools = createAgentToolset(db, 'owner_a', channelRowA, getOrInitUserSettings(db, 'owner_a'), {
      triggerType: 'manual',
    });
    // Cross-owner draft cannot be reviewed
    const crossOwner = (await manualTools.executeTool('list_and_review_drafts', {
      action: 'approve',
      content_id: draftB,
    })) as any;
    assert.match(String(crossOwner.error || ''), /not found/i);

    // Owner draft approval succeeds and records publish_approvals row
    const approved = (await manualTools.executeTool('list_and_review_drafts', {
      action: 'approve',
      content_id: draftA,
      note: 'Looks good',
    })) as any;
    assert.equal(approved.decision, 'approved');
    assert.ok(approved.approval_id > 0);
    const approvalRow = db
      .prepare('SELECT approver_uid, decision FROM publish_approvals WHERE id = ?')
      .get(approved.approval_id) as { approver_uid: string; decision: string };
    assert.equal(approvalRow.approver_uid, 'owner_a');
    assert.equal(approvalRow.decision, 'approved');
  } finally {
    db.close();
  }
});

test('manage_channel_settings requires confirm_full_auto for full_auto, validates timezone, and records audit logs', async () => {
  const { db, chA, channelRowA } = seedFixture();
  try {
    const toolset = createAgentToolset(db, 'owner_a', channelRowA, getOrInitUserSettings(db, 'owner_a'), {
      triggerType: 'manual',
    });

    // Rejects invalid timezone
    const badTz = (await toolset.executeTool('manage_channel_settings', {
      action: 'update',
      channel_id: chA,
      timezone: 'Mars/Olympus',
    })) as any;
    assert.match(String(badTz.error || ''), /timezone/i);

    // Rejects full_auto without confirm_full_auto
    const unconfirmed = (await toolset.executeTool('manage_channel_settings', {
      action: 'update',
      channel_id: chA,
      publishing_mode: 'full_auto',
    })) as any;
    assert.equal(unconfirmed.code, 'CONFIRMATION_REQUIRED');
    const stillReview = db.prepare('SELECT publishing_mode, approval_required FROM channels WHERE id = ?').get(chA) as any;
    assert.equal(stillReview.publishing_mode, 'review');
    assert.equal(stillReview.approval_required, 1);

    // Accepts explicit confirmation and logs audit entry with actor_uid
    const confirmed = (await toolset.executeTool('manage_channel_settings', {
      action: 'update',
      channel_id: chA,
      publishing_mode: 'full_auto',
      confirm_full_auto: true,
    })) as any;
    assert.equal(confirmed.updated, true);

    const audit = db
      .prepare("SELECT actor_uid, action FROM audit_logs WHERE action = 'channel.publishing_mode_change' ORDER BY id DESC LIMIT 1")
      .get() as { actor_uid: string; action: string } | undefined;
    assert.equal(audit?.actor_uid, 'owner_a');

    // Revert cleanly back to review
    const reverted = (await toolset.executeTool('manage_channel_settings', {
      action: 'update',
      channel_id: chA,
      publishing_mode: 'review',
    })) as any;
    assert.equal(reverted.changes.publishing_mode, 'review');
    const finalRow = db.prepare('SELECT publishing_mode, approval_required FROM channels WHERE id = ?').get(chA) as any;
    assert.equal(finalRow.publishing_mode, 'review');
    assert.equal(finalRow.approval_required, 1);
  } finally {
    db.close();
  }
});

test('manage_safety_controls toggles test mode and emergency stop with runtime state sync', async () => {
  const { db, channelRowA } = seedFixture();
  try {
    const toolset = createAgentToolset(db, 'owner_a', channelRowA, getOrInitUserSettings(db, 'owner_a'), {
      triggerType: 'manual',
    });

    const off = (await toolset.executeTool('manage_safety_controls', {
      action: 'set_test_mode',
      enabled: false,
      reason: 'Unit test toggle',
    })) as any;
    assert.equal(off.simulation_mode, false);

    const stopped = (await toolset.executeTool('manage_safety_controls', {
      action: 'emergency_stop',
      reason: 'Unit test halt',
    })) as any;
    assert.equal(stopped.emergency_stop, true);
    assert.equal(stopped.automation_state, 'stopped');

    const cleared = (await toolset.executeTool('manage_safety_controls', {
      action: 'clear_emergency_stop',
      reason: 'Unit test resume',
    })) as any;
    assert.equal(cleared.emergency_stop, false);
    assert.equal(cleared.automation_state, 'running');
  } finally {
    db.close();
  }
});
