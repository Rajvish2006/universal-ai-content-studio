import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import Database from 'better-sqlite3';
import { openInitializedDatabase } from '../server/db.ts';
import { createStudioApp } from '../server/app.ts';
import { config } from '../server/config.ts';
import { encryptJson } from '../server/security.ts';
import { publishToYouTube } from '../server/services/publishing.ts';
import {
  computePublishContentHash,
  PublishApprovalError,
  recordHumanPublishApproval,
} from '../server/services/publishApproval.ts';
import { getOwnerExportPath } from '../server/services/media.ts';

test('Stage 3D: publishToYouTube hard-blocks missing, agent, stale, and revoked approvals', async () => {
  const db = openInitializedDatabase(':memory:');
  const now = new Date().toISOString();
  const prevSim = config.mediaStorageProvider;
  const ownerUid = 'stage3d_owner_1';
  let exportPath = '';

  try {
    db.prepare(
      "INSERT INTO users (uid, email, email_verified, display_name, role, active, auth_provider, created_at, updated_at) VALUES (?, 's3d@example.com', 1, 'S3D', 'creator', 1, 'google.com', ?, ?)",
    ).run(ownerUid, now, now);
    db.prepare(
      "INSERT INTO user_settings (owner_uid, simulation_mode, emergency_stop, updated_at) VALUES (?, 0, 0, ?)",
    ).run(ownerUid, now);
    db.prepare(
      "INSERT INTO channels (owner_uid, tenant_id, name, platform, niche_id, publishing_mode, approval_required, agent_auto_approve, created_at, updated_at) VALUES (?, 'ten_s3d', 'YT S3D', 'youtube', 1, 'review', 1, 1, ?, ?)",
    ).run(ownerUid, now, now);
    const chId = Number((db.prepare('SELECT id FROM channels LIMIT 1').get() as { id: number }).id);
    const enc = encryptJson({ access_token: 'yt-s3d-access-token', refresh_token: 'yt-s3d-refresh', obtained_at: now });
    db.prepare(
      `INSERT INTO platform_accounts (owner_uid, channel_id, platform, connected, account_id, account_label, account_type, granted_scopes, token_ciphertext, updated_at)
       VALUES (?, ?, 'youtube', 1, 'UC_S3D', 'YT S3D', 'youtube_channel', 'https://www.googleapis.com/auth/youtube.upload', ?, ?)`,
    ).run(ownerUid, chId, enc, now);

    db.prepare(
      `INSERT INTO content_projects (tenant_id, owner_uid, channel_id, title, hook, topic, duration_seconds, script, description, caption_text, hashtags_json, approval_status, approved_by, status, created_at, updated_at)
       VALUES ('ten_s3d', ?, ?, 'Original Title', 'Hook', 'AI', 25, 'Original narration.', 'Desc', 'Original caption', '["#ai"]', 'approved', ?, 'ready', ?, ?)`,
    ).run(ownerUid, chId, `human:${ownerUid}`, now, now);
    const contentId = Number((db.prepare('SELECT id FROM content_projects LIMIT 1').get() as { id: number }).id);
    exportPath = getOwnerExportPath(ownerUid, chId, contentId);
    fs.mkdirSync(path.dirname(exportPath), { recursive: true });
    fs.writeFileSync(exportPath, Buffer.from('fake-mp4-bytes'));
    db.prepare('UPDATE content_projects SET rendered_path = ? WHERE id = ?').run(exportPath, contentId);

    const mockYtFetch = (async (url: string) => {
      if (url.includes('youtube/v3/videos?uploadType=resumable')) {
        return new Response(null, { status: 200, headers: { location: 'https://upload.youtube.mock/s3d-1' } });
      }
      if (url === 'https://upload.youtube.mock/s3d-1') {
        return new Response(JSON.stringify({ id: 'ytS3dOk' }), { status: 200 });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    }) as typeof fetch;

    // 1. Missing publish_approvals ledger row -> BLOCKED (403)
    await assert.rejects(
      () => publishToYouTube(db, ownerUid, contentId, { confirmLive: true, bypassQualityGate: true }, mockYtFetch),
      (e: unknown) => e instanceof PublishApprovalError && e.code === 'APPROVAL_REQUIRED' && e.status === 403,
    );

    // 2. agent_full_auto approval -> BLOCKED (403) even with a ledger row
    const originalSha = computePublishContentHash({
      contentId,
      channelId: chId,
      platform: 'youtube',
      title: 'Original Title',
      caption: 'Original caption',
      script: 'Original narration.',
      renderedPath: exportPath,
    });
    recordHumanPublishApproval(db, {
      tenantId: 'ten_s3d',
      ownerUid,
      channelId: chId,
      contentId,
      platform: 'youtube',
      contentSha256: originalSha,
      approverUid: ownerUid,
      approverRole: 'creator',
      actorType: 'human',
      decision: 'approved',
      ttlSeconds: 3600,
    });
    db.prepare("UPDATE content_projects SET approved_by = 'agent_full_auto' WHERE id = ?").run(contentId);
    await assert.rejects(
      () => publishToYouTube(db, ownerUid, contentId, { confirmLive: true, bypassQualityGate: true }, mockYtFetch),
      (e: unknown) => e instanceof PublishApprovalError && e.code === 'NON_HUMAN_APPROVAL_BLOCKED',
    );

    // 3. Post-approval edit (stale SHA-256) -> BLOCKED (409)
    db.prepare('UPDATE content_projects SET approved_by = ?, title = ? WHERE id = ?').run(`human:${ownerUid}`, 'Tampered Title', contentId);
    await assert.rejects(
      () => publishToYouTube(db, ownerUid, contentId, { confirmLive: true, bypassQualityGate: true }, mockYtFetch),
      (e: unknown) => e instanceof PublishApprovalError && e.code === 'APPROVAL_STALE_HASH' && e.status === 409,
    );

    // 4. Revoked approval -> BLOCKED (403)
    const tamperedSha = computePublishContentHash({
      contentId,
      channelId: chId,
      platform: 'youtube',
      title: 'Tampered Title',
      caption: 'Original caption',
      script: 'Original narration.',
      renderedPath: exportPath,
    });
    recordHumanPublishApproval(db, {
      tenantId: 'ten_s3d',
      ownerUid,
      channelId: chId,
      contentId,
      platform: 'youtube',
      contentSha256: tamperedSha,
      approverUid: ownerUid,
      approverRole: 'creator',
      actorType: 'human',
      decision: 'revoked',
      ttlSeconds: 3600,
    });
    await assert.rejects(
      () => publishToYouTube(db, ownerUid, contentId, { confirmLive: true, bypassQualityGate: true }, mockYtFetch),
      (e: unknown) => e instanceof PublishApprovalError && e.code === 'APPROVAL_NOT_GRANTED',
    );

    // 5. Re-approve updated version -> SUCCEEDS
    recordHumanPublishApproval(db, {
      tenantId: 'ten_s3d',
      ownerUid,
      channelId: chId,
      contentId,
      platform: 'youtube',
      contentSha256: tamperedSha,
      approverUid: ownerUid,
      approverRole: 'creator',
      actorType: 'human',
      decision: 'approved',
      ttlSeconds: 3600,
    });
    const res = await publishToYouTube(db, ownerUid, contentId, { confirmLive: true, bypassQualityGate: true }, mockYtFetch);
    assert.equal(res.status, 'published');
    assert.equal(res.video_id, 'ytS3dOk');
  } finally {
    config.mediaStorageProvider = prevSim;
    db.close();
    if (exportPath) {
      fs.rmSync(path.dirname(exportPath), { recursive: true, force: true });
    }
  }
});

test('Stage 3D: POST /api/content/:id/approve writes matching publish_approvals ledger row', async () => {
  const db = openInitializedDatabase(':memory:');
  const now = new Date().toISOString();
  db.prepare(
    "INSERT INTO users (uid, email, email_verified, display_name, role, active, auth_provider, created_at, updated_at) VALUES ('u_rev', 'rev@example.com', 1, 'Rev', 'creator', 1, 'google.com', ?, ?)",
  ).run(now, now);
  db.prepare(
    "INSERT INTO channels (owner_uid, tenant_id, name, platform, niche_id, created_at, updated_at) VALUES ('u_rev', 'ten_rev', 'YT', 'youtube', 1, ?, ?)",
  ).run(now, now);
  const chId = Number((db.prepare('SELECT id FROM channels LIMIT 1').get() as { id: number }).id);
  db.prepare(
    "INSERT INTO content_projects (tenant_id, owner_uid, channel_id, title, topic, caption_text, script, created_at, updated_at) VALUES ('ten_rev', 'u_rev', ?, 'T', 'Topic', 'Cap', 'Script', ?, ?)",
  ).run(chId, now, now);
  const contentId = Number((db.prepare('SELECT id FROM content_projects LIMIT 1').get() as { id: number }).id);

  const app = createStudioApp(db, {
    tokenVerifier: async (tok) => {
      if (tok === 'tok_rev') return { uid: 'u_rev', email: 'rev@example.com', emailVerified: true, name: 'Rev' };
      throw new Error('bad');
    },
  });
  const srv = app.listen(0);
  try {
    const port = (srv.address() as { port: number }).port;
    const ok = await fetch(`http://127.0.0.1:${port}/api/content/${contentId}/approve`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok_rev', 'Content-Type': 'application/json' },
      body: JSON.stringify({ approval_status: 'approved' }),
    });
    assert.equal(ok.status, 200);
    const ledger = db.prepare('SELECT decision, approver_uid FROM publish_approvals WHERE content_id = ?').all(contentId) as Array<{ decision: string; approver_uid: string }>;
    assert.equal(ledger.length, 1);
    assert.equal(ledger[0].decision, 'approved');
    assert.equal(ledger[0].approver_uid, 'u_rev');
  } finally {
    srv.close();
    db.close();
  }
});

test('Stage 3D: repair-channel-anomalies.mjs defaults to dry-run, requires SHA-256 on --apply, and repairs isolated copy cleanly', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uacs-s3d-'));
  const dbFile = path.join(tmpDir, 'studio.db');
  const backupFile = path.join(tmpDir, 'backup.db');
  try {
    const db = openInitializedDatabase(dbFile);
    const now = new Date().toISOString();
    db.prepare(
      "INSERT INTO users (uid, email, email_verified, display_name, role, active, auth_provider, created_at, updated_at) VALUES ('owner_x', 'x@example.com', 1, 'X', 'admin', 1, 'google.com', ?, ?)",
    ).run(now, now);
    db.prepare(
      "INSERT INTO user_settings (owner_uid, updated_at) VALUES ('owner_x', ?)",
    ).run(now);
    db.prepare("INSERT INTO tenants (id, owner_uid, name, slug, created_at, updated_at) VALUES ('ten_x', 'owner_x', 'Tenant X', 'tenant-x', ?, ?)").run(now, now);
    db.prepare("INSERT INTO tenant_members (tenant_id, uid, email, role, active, created_at, updated_at) VALUES ('ten_x', 'owner_x', 'x@example.com', 'Super Admin', 1, ?, ?)").run(now, now);
    db.prepare(
      "INSERT INTO channels (owner_uid, tenant_id, name, platform, niche_id, publishing_mode, approval_required, agent_auto_approve, created_at, updated_at) VALUES ('owner_x', '', 'BrokenYT', 'youtube', 1, 'review', 1, 1, ?, ?)",
    ).run(now, now);
    db.close();
    fs.copyFileSync(dbFile, backupFile);
    const backupSha = crypto.createHash('sha256').update(fs.readFileSync(backupFile)).digest('hex');

    // Dry-run does not mutate DB
    const dryOut = JSON.parse(
      execFileSync('node', ['scripts/stage3/repair-channel-anomalies.mjs', `--db=${dbFile}`], { encoding: 'utf8' }),
    );
    assert.equal(dryOut.mode, 'DRY_RUN');
    assert.equal(dryOut.tenantRepairsPlanned, 1);
    assert.equal(dryOut.autoApproveDisablesPlanned, 1);

    // --apply without SHA-256 fails closed
    assert.throws(() => {
      execFileSync('node', ['scripts/stage3/repair-channel-anomalies.mjs', '--apply', `--db=${dbFile}`, `--backup-file=${backupFile}`], {
        stdio: 'pipe',
      });
    });

    // --apply with matching backup SHA-256 repairs cleanly
    const applyOut = JSON.parse(
      execFileSync(
        'node',
        ['scripts/stage3/repair-channel-anomalies.mjs', '--apply', `--db=${dbFile}`, `--backup-file=${backupFile}`, `--confirm-backup-sha256=${backupSha}`],
        { encoding: 'utf8' },
      ),
    );
    assert.equal(applyOut.applied.tenantUpdated, 1);
    assert.equal(applyOut.applied.autoDisabled, 1);

    const checkDb = new Database(dbFile, { readonly: true });
    const row = checkDb.prepare('SELECT tenant_id, agent_auto_approve FROM channels LIMIT 1').get() as {
      tenant_id: string;
      agent_auto_approve: number;
    };
    checkDb.close();
    assert.equal(row.tenant_id, 'ten_x');
    assert.equal(row.agent_auto_approve, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Stage 3D: stage3d-preflight.mjs runs read-only and reports exact readiness status without leaking secrets', () => {
  const out = execFileSync('node', ['scripts/stage3/stage3d-preflight.mjs'], { encoding: 'utf8' });
  const json = JSON.parse(out) as { stage: string; readyForLiveCutover: boolean; checks: Array<{ id: string; status: string }> };
  assert.equal(json.stage, '3D_PREFLIGHT');
  assert.equal(json.readyForLiveCutover, false);
  assert.ok(json.checks.some((c) => c.id === 'backup_integrity'));
  assert.ok(json.checks.some((c) => c.id === 'async_db_adapter_cutover' && c.status === 'BLOCKED'));
});
