import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { createStudioApp } from '../server/app.ts';
import { nowIso, openInitializedDatabase } from '../server/db.ts';
import type { TokenVerifier } from '../server/auth.ts';

async function startTestApp(db: ReturnType<typeof openInitializedDatabase>) {
  const tokenVerifier: TokenVerifier = async (token) => {
    if (token === 'token-a') {
      return { uid: 'prod_dash_a', email: 'a@example.com', emailVerified: true, name: 'User A', role: 'creator' };
    }
    if (token === 'token-b') {
      return { uid: 'prod_dash_b', email: 'b@example.com', emailVerified: true, name: 'User B', role: 'creator' };
    }
    throw new Error('Unauthorized');
  };
  const app = createStudioApp(db, { tokenVerifier });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    baseUrl,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('Production dashboard reports 5-stage counts, live server status, validation checks, review items, actionable failures, and owner isolation', async () => {
  const db = openInitializedDatabase(':memory:');
  const srv = await startTestApp(db);
  try {
    const ts = nowIso();
    for (const uid of ['prod_dash_a', 'prod_dash_b']) {
      db.prepare(
        `INSERT OR IGNORE INTO users (uid, email, display_name, role, created_at, updated_at)
         VALUES (?, ?, 'User', 'creator', ?, ?)`,
      ).run(uid, `${uid}@example.com`, ts, ts);
      db.prepare(
        `INSERT OR IGNORE INTO tenants (id, name, slug, owner_uid, created_at, updated_at)
         VALUES (?, 'Tenant', ?, ?, ?, ?)`,
      ).run(`ten_${uid}`, uid, uid, ts, ts);
      db.prepare(
        `INSERT OR IGNORE INTO user_settings (
           owner_uid, automation_enabled, simulation_mode, emergency_stop,
           routing_mode, free_tier_only, timezone, updated_at
         ) VALUES (?, 1, 1, 0, 'intelligent', 1, 'UTC', ?)`,
      ).run(uid, ts);
    }
    db.prepare(
      `INSERT INTO niches (owner_uid, name, description, created_at)
       VALUES ('prod_dash_a', 'Tech', 'Tech', ?)`,
    ).run(ts);
    const nicheId = Number(
      (db.prepare("SELECT id FROM niches WHERE owner_uid = 'prod_dash_a' LIMIT 1").get() as { id: number }).id,
    );

    const chId = Number(
      db
        .prepare(
          `INSERT INTO channels (
             tenant_id, owner_uid, name, platform, niche_id, language, audience, style, tone,
             duration_seconds, posts_per_day, publish_window_start, publish_window_end, timezone,
             automation_mode, publishing_mode, approval_required, agent_enabled, active, created_at, updated_at
           ) VALUES ('ten_prod_dash_a', 'prod_dash_a', 'SafeYT', 'youtube', ?, 'English', 'Devs', 'Explainer', 'Clear',
             35, 2, '09:00', '21:00', 'UTC', 'auto', 'review', 1, 1, 1, ?, ?)`,
        )
        .run(nicheId, ts, ts).lastInsertRowid,
    );
    db.prepare(
      `INSERT INTO platform_accounts (tenant_id, owner_uid, channel_id, platform, connected, updated_at)
       VALUES ('ten_prod_dash_a', 'prod_dash_a', ?, 'youtube', 0, ?)`,
    ).run(chId, ts);

    const draftId = Number(
      db
        .prepare(
          `INSERT INTO content_projects (
             tenant_id, owner_uid, channel_id, topic, title, language, duration_seconds,
             tone, approval_status, status, rendered_path, created_at, updated_at
           ) VALUES ('ten_prod_dash_a', 'prod_dash_a', ?, 'Topic 1', 'Draft awaiting review', 'English', 35,
             'Clear', 'pending_review', 'ready', '/nonexistent/file.mp4', ?, ?)`,
        )
        .run(chId, ts, ts).lastInsertRowid,
    );

    db.prepare(
      `INSERT INTO publishing_jobs (
         tenant_id, owner_uid, channel_id, content_id, job_type, status, stage,
         progress, error, last_error_code, idempotency_key, created_at, updated_at
       ) VALUES
         ('ten_prod_dash_a', 'prod_dash_a', ?, ?, 'publish_youtube', 'needs_review', 'oauth_required',
          0, 'Connect OAuth first', 'AUTH_MISSING', 'idem_pd_fail_1', ?, ?),
         ('ten_prod_dash_a', 'prod_dash_a', ?, ?, 'render', 'rendering', 'encoding',
          40, NULL, NULL, 'idem_pd_render_1', ?, ?)`,
    ).run(chId, draftId, ts, ts, chId, draftId, ts, ts);

    // Fetch as User A
    const resA = await fetch(`${srv.baseUrl}/api/automation/dashboard`, {
      headers: { Authorization: 'Bearer token-a' },
    });
    assert.equal(resA.status, 200);
    const bodyA = (await resA.json()) as Record<string, any>;

    assert.equal(bodyA.server_status.status, 'online');
    assert.equal(bodyA.server_status.data_backend, 'sqlite');
    assert.equal(bodyA.simulation_mode, true);
    assert.equal(bodyA.summary.pending_review, 1);
    assert.equal(bodyA.summary.rendering, 1);
    assert.equal(bodyA.summary.needs_review_jobs, 1);

    assert.equal(bodyA.review_items.length, 1);
    assert.equal(bodyA.review_items[0].id, draftId);
    assert.equal(bodyA.review_items[0].has_rendered_file, false);

    assert.equal(bodyA.recent_failures.length, 1);
    assert.equal(bodyA.recent_failures[0].action_target, 'channels');
    assert.match(bodyA.recent_failures[0].recommended_action, /OAuth/i);

    assert.equal(bodyA.channels.length, 1);
    assert.equal(bodyA.channels[0].publishing_mode, 'review');
    assert.equal(bodyA.channels[0].approval_required, true);
    assert.equal(bodyA.channels[0].validation.can_enable_full_auto, false);
    assert.ok(bodyA.channels[0].validation.blockers.some((b: string) => /OAuth/i.test(b)));

    // Explicit opt-in validation via agent-policy endpoint
    const badOptIn = await fetch(`${srv.baseUrl}/api/channels/${chId}/agent-policy`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-a' },
      body: JSON.stringify({ publishing_mode: 'full_auto' }),
    });
    assert.equal(badOptIn.status, 400);

    const okOptIn = await fetch(`${srv.baseUrl}/api/channels/${chId}/agent-policy`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-a' },
      body: JSON.stringify({ publishing_mode: 'full_auto', confirm_full_auto: true }),
    });
    assert.equal(okOptIn.status, 200);
    const opted = (await okOptIn.json()) as Record<string, any>;
    assert.equal(opted.publishing_mode, 'full_auto');
    assert.equal(opted.approval_required, false);

    const audit = db
      .prepare("SELECT action FROM audit_logs WHERE actor_uid = 'prod_dash_a' AND action = 'channel.publishing_mode_change'")
      .get() as { action: string } | undefined;
    assert.equal(audit?.action, 'channel.publishing_mode_change');

    // Revert back to Review Mode cleanly
    const revert = await fetch(`${srv.baseUrl}/api/channels/${chId}/agent-policy`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-a' },
      body: JSON.stringify({ publishing_mode: 'review' }),
    });
    assert.equal(revert.status, 200);
    const reverted = (await revert.json()) as Record<string, any>;
    assert.equal(reverted.publishing_mode, 'review');
    assert.equal(reverted.approval_required, true);

    // Owner isolation check for User B
    const resB = await fetch(`${srv.baseUrl}/api/automation/dashboard`, {
      headers: { Authorization: 'Bearer token-b' },
    });
    assert.equal(resB.status, 200);
    const bodyB = (await resB.json()) as Record<string, any>;
    assert.equal(bodyB.channels.length, 0);
    assert.equal(bodyB.review_items.length, 0);
    assert.equal(bodyB.recent_failures.length, 0);
  } finally {
    await srv.close();
    db.close();
  }
});
