import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { openDatabase } from '../server/db.ts';
import { createStudioApp } from '../server/app.ts';
import type { TokenVerifier } from '../server/auth.ts';
import { GeminiProvider, isPaidOnlyGeminiModel, validateStructuredDraftPayload } from '../server/services/llm.ts';
import { getMediaStorageStatus, isValidDefaultBucketUrl } from '../server/services/storage.ts';
import { parseFeedXml } from '../server/services/research.ts';
import { assertSafeExternalHttpUrl, decryptJson, encryptJson, signOAuthState, verifyOAuthState } from '../server/security.ts';
import { isWithinChannelPublishWindow, recoverInterruptedJobs } from '../server/services/scheduler.ts';
import { publishToYouTube } from '../server/services/publishing.ts';
import { EXPORTS_DIR, config } from '../server/config.ts';

function makeTempDb() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-test-'));
  const dbPath = path.join(tmpDir, 'test.db');
  const db = openDatabase(dbPath);
  return { db, tmpDir, dbPath };
}

async function startTestServer(db: ReturnType<typeof openDatabase>, mockFetch?: typeof fetch) {
  const verifier: TokenVerifier = async (token) => {
    if (token === 'token-user-a') {
      return { uid: 'user_a_uid', email: 'alice@example.com', emailVerified: true, name: 'Alice' };
    }
    if (token === 'token-user-b') {
      return { uid: 'user_b_uid', email: 'bob@example.com', emailVerified: true, name: 'Bob' };
    }
    if (token === 'token-unverified') {
      return { uid: 'user_unverified', email: 'unverified@example.com', emailVerified: false, name: 'Unverified' };
    }
    throw new Error('Firebase ID token expired or invalid');
  };

  const app = createStudioApp(db, { tokenVerifier: verifier, fetchFn: mockFetch });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('Auth & Multi-User Isolation: rejects unauthenticated requests, exposes verified /api/auth/me, and blocks cross-user access', async () => {
  const { db, tmpDir } = makeTempDb();
  const srv = await startTestServer(db);
  try {
    // 1. Unauthenticated access to private routes is rejected with 401
    for (const p of ['/api/auth/me', '/api/channels', '/api/content', '/api/jobs', '/api/settings']) {
      const r = await fetch(srv.baseUrl + p);
      assert.equal(r.status, 401, `Expected 401 on ${p}`);
    }

    // 2. Public health remains accessible
    const health = await fetch(srv.baseUrl + '/api/health');
    assert.equal(health.status, 200);

    // 3. /api/auth/me returns only verified uid, email, email_verified
    const meA = await fetch(srv.baseUrl + '/api/auth/me', {
      headers: { Authorization: 'Bearer token-user-a' },
    });
    assert.equal(meA.status, 200);
    const meJson = await meA.json();
    assert.deepEqual(meJson, {
      uid: 'user_a_uid',
      email: 'alice@example.com',
      email_verified: true,
    });

    // 4. User A creates a channel (ignoring any spoofed owner_uid in body)
    const createCh = await fetch(srv.baseUrl + '/api/channels', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer token-user-a',
      },
      body: JSON.stringify({
        owner_uid: 'user_b_uid', // spoof attempt must be ignored
        name: 'Alice Tech',
        platform: 'youtube',
        niche_id: 1,
      }),
    });
    assert.equal(createCh.status, 201);
    const channelA = await createCh.json();
    assert.equal(channelA.owner_uid, 'user_a_uid');

    // 5. User B cannot list, patch, delete, or fetch analytics for User A's channel
    const listB = await fetch(srv.baseUrl + '/api/channels', {
      headers: { Authorization: 'Bearer token-user-b' },
    });
    assert.equal(listB.status, 200);
    assert.equal((await listB.json()).length, 0);

    const patchB = await fetch(`${srv.baseUrl}/api/channels/${channelA.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-b' },
      body: JSON.stringify({ name: 'Hijacked' }),
    });
    assert.equal(patchB.status, 404);

    const delB = await fetch(`${srv.baseUrl}/api/channels/${channelA.id}`, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer token-user-b' },
    });
    assert.equal(delB.status, 404);

    const analyticsB = await fetch(`${srv.baseUrl}/api/analytics/${channelA.id}`, {
      headers: { Authorization: 'Bearer token-user-b' },
    });
    assert.equal(analyticsB.status, 404);
  } finally {
    await srv.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Gemini Provider & Schema Validation: requires configured GEMINI_MODEL and validates structured output', async () => {
  const providerWithoutModel = new GeminiProvider('fake-key-for-test', '');
  await assert.rejects(
    () =>
      providerWithoutModel.generateDraft({
        platform: 'youtube',
        niche: 'Technology',
        topic: 'Node 22 SQLite',
        language: 'English',
        audience: 'Developers',
        durationSeconds: 35,
        tone: 'Educational',
        style: 'Explainer',
      }),
    (err: unknown) => (err as { code?: string }).code === 'MISSING_GEMINI_MODEL',
  );

  assert.throws(
    () => validateStructuredDraftPayload({ hook: 'No title or script' }, 'gemini', 'gemini-2.5-flash'),
    (err: unknown) => (err as { code?: string }).code === 'INVALID_SCHEMA_OUTPUT',
  );

  const valid = validateStructuredDraftPayload(
    {
      title: 'Why SQLite WAL Matters',
      hook: 'Stop losing state on restart.',
      script: 'SQLite WAL keeps writes durable.',
      description: 'Quick guide to WAL mode.',
      hashtags: ['sqlite', '#backend'],
      suggested_scenes: [{ timestamp_range: '0-5s', visual_cue: 'Terminal', narration_line: 'Enable WAL' }],
      sourced_facts: [{ fact: 'WAL allows concurrent reads.', source_url: 'https://sqlite.org/wal.html' }],
      creative_suggestions: ['Use fast cuts'],
      claims_to_check: ['Verify benchmark numbers'],
      cited_source_urls: ['https://sqlite.org/wal.html'],
    },
    'gemini',
    'gemini-2.5-flash',
    'https://sqlite.org/wal.html',
  );
  assert.equal(valid.title, 'Why SQLite WAL Matters');
  assert.deepEqual(valid.hashtags, ['#sqlite', '#backend']);
  assert.equal(valid.cited_source_urls[0], 'https://sqlite.org/wal.html');
});

test('Security: AES-256-GCM token encryption, signed OAuth state, and SSRF protection', () => {
  const encrypted = encryptJson({ access_token: 'secret-token-123', refresh_token: 'ref-456' });
  assert.ok(!encrypted.includes('secret-token-123'));
  const decrypted = decryptJson<{ access_token: string; refresh_token: string }>(encrypted);
  assert.equal(decrypted?.access_token, 'secret-token-123');
  assert.equal(decrypted?.refresh_token, 'ref-456');

  const { state } = signOAuthState({
    platform: 'youtube',
    channelId: 42,
    ownerUid: 'user_a_uid',
    redirectUri: 'http://127.0.0.1:3000/api/oauth/youtube/callback',
  });
  const parsed = verifyOAuthState(state, 'youtube');
  assert.equal(parsed.channelId, 42);
  assert.equal(parsed.ownerUid, 'user_a_uid');

  assert.throws(() => verifyOAuthState(state, 'instagram'));
  assert.throws(() => verifyOAuthState(state + 'tamper', 'youtube'));

  assert.throws(() => assertSafeExternalHttpUrl('http://127.0.0.1:8000/feed.xml'));
  assert.throws(() => assertSafeExternalHttpUrl('http://169.254.169.254/latest/meta-data/'));
});

test('Research RSS Parser: extracts verified metadata and drops SSRF links', () => {
  const xml = `
    <rss version="2.0">
      <channel>
        <item>
          <title>Localhost Injection</title>
          <link>http://127.0.0.1/secret</link>
          <pubDate>Mon, 01 Dec 2025 10:00:00 GMT</pubDate>
        </item>
        <item>
          <title><![CDATA[AI Studio Release Notes]]></title>
          <link>https://example.com/news/release</link>
          <pubDate>Mon, 01 Dec 2025 10:00:00 GMT</pubDate>
          <description>Official announcement details.</description>
        </item>
      </channel>
    </rss>
  `;
  const items = parseFeedXml(xml, 'Example Publisher', '2025-12-01T11:00:00.000Z');
  assert.equal(items.length, 1);
  assert.equal(items[0].source_title, 'AI Studio Release Notes');
  assert.equal(items[0].publisher, 'Example Publisher');
  assert.equal(items[0].verified, true);
});

test('Publishing & Persistent Queue: simulation blocks network calls, mocked YouTube resumable upload succeeds when approved, and restart recovery resets interrupted jobs', async () => {
  const { db, tmpDir } = makeTempDb();
  const safeExportDir = path.join(EXPORTS_DIR, 'user_a_uid', 'channel-1');
  fs.mkdirSync(safeExportDir, { recursive: true });
  const renderedFile = path.join(safeExportDir, 'content-1.mp4');
  fs.writeFileSync(renderedFile, Buffer.from('fake-mp4-bytes-for-resumable-test'));

  try {
    const now = new Date().toISOString();
    db.prepare("INSERT INTO users (uid, email, email_verified, display_name, created_at, updated_at) VALUES ('user_a_uid', 'a@test.com', 1, 'A', ?, ?)").run(now, now);
    const chRes = db.prepare("INSERT INTO channels (owner_uid, name, platform, niche_id, created_at, updated_at) VALUES ('user_a_uid', 'YT A', 'youtube', 1, ?, ?)").run(now, now);
    const chId = Number(chRes.lastInsertRowid);

    const enc = encryptJson({ access_token: 'yt-access-token', obtained_at: now });
    db.prepare(
      `INSERT INTO platform_accounts (owner_uid, channel_id, platform, connected, account_id, account_label, account_type, granted_scopes, token_ciphertext, updated_at)
       VALUES ('user_a_uid', ?, 'youtube', 1, 'UC123', 'YT A', 'youtube_channel', 'https://www.googleapis.com/auth/youtube.upload', ?, ?)`,
    ).run(chId, enc, now);

    const projRes = db
      .prepare(
        `INSERT INTO content_projects (owner_uid, channel_id, title, topic, script, description, hashtags_json, approval_status, rendered_path, status, created_at, updated_at)
         VALUES ('user_a_uid', ?, 'Test Short', 'Topic', 'Script', 'Desc', '["#shorts"]', 'approved', ?, 'ready', ?, ?)`,
      )
      .run(chId, renderedFile, now, now);
    const contentId = Number(projRes.lastInsertRowid);

    // 1. Simulation mode active -> never calls fetchFn
    let networkCalls = 0;
    const simResult = await publishToYouTube(
      db,
      'user_a_uid',
      contentId,
      { confirmLive: true, privacyStatus: 'private' },
      async () => {
        networkCalls++;
        throw new Error('Should not be called in simulation mode');
      },
    );
    assert.equal(simResult.status, 'simulation');
    assert.equal(networkCalls, 0);

    // 2. Disable simulation mode -> live resumable upload against mocked YouTube API
    db.prepare("UPDATE user_settings SET simulation_mode = 0 WHERE owner_uid = 'user_a_uid'").run();
    const mockYtFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('uploadType=resumable')) {
        assert.equal(init?.method, 'POST');
        return new Response(null, {
          status: 200,
          headers: { location: 'https://upload.youtube.mock/session/123' },
        });
      }
      if (url === 'https://upload.youtube.mock/session/123') {
        assert.equal(init?.method, 'PUT');
        return new Response(JSON.stringify({ id: 'ytVid999' }), { status: 200 });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    const liveResult = await publishToYouTube(
      db,
      'user_a_uid',
      contentId,
      { confirmLive: true, privacyStatus: 'private' },
      mockYtFetch,
    );
    assert.equal(liveResult.status, 'published');
    assert.equal(liveResult.video_id, 'ytVid999');
    assert.equal(liveResult.video_url, 'https://www.youtube.com/watch?v=ytVid999');

    // 3. Duplicate publish attempt is blocked by idempotency
    await assert.rejects(
      () => publishToYouTube(db, 'user_a_uid', contentId, { confirmLive: true, privacyStatus: 'private' }, mockYtFetch),
      /Already published/,
    );

    // 4. Persistent queue recovery after simulated restart
    db.prepare(
      "INSERT INTO publishing_jobs (owner_uid, channel_id, content_id, job_type, status, idempotency_key, created_at, updated_at) VALUES ('user_a_uid', ?, ?, 'render', 'running', 'k-recover-1', ?, ?)",
    ).run(chId, contentId, now, now);
    const recovered = recoverInterruptedJobs(db);
    assert.equal(recovered, 1);
    const jobRow = db.prepare("SELECT status FROM publishing_jobs WHERE idempotency_key = 'k-recover-1'").get() as { status: string };
    assert.equal(jobRow.status, 'pending');

    // 5. Timezone window sanity check
    assert.equal(
      isWithinChannelPublishWindow({ timezone: 'UTC', publish_window_start: '00:00', publish_window_end: '23:59' }),
      true,
    );
  } finally {
    fs.rmSync(renderedFile, { force: true });
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Instagram Storage Checklist, OAuth Replay Protection, and Account Deletion Isolation', async () => {
  const { db, tmpDir } = makeTempDb();
  const srv = await startTestServer(db);
  try {
    // 1. User A creates Instagram channel
    const chRes = await fetch(srv.baseUrl + '/api/channels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({ name: 'IG Creator', platform: 'instagram', niche_id: 1 }),
    });
    assert.equal(chRes.status, 201);
    const channel = await chRes.json();

    // 2. User B cannot disconnect User A's channel
    const discB = await fetch(`${srv.baseUrl}/api/oauth/${channel.id}/disconnect`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token-user-b' },
    });
    assert.equal(discB.status, 404);

    // 3. OAuth callback rejects missing/tampered state cleanly with HTML
    const badCb = await fetch(`${srv.baseUrl}/api/oauth/instagram/callback?state=invalid&code=123`);
    assert.equal(badCb.status, 400);
    const badHtml = await badCb.text();
    assert.ok(badHtml.includes('OAUTH_AUTH_ERROR'));

    // 4. User A deletes account -> requires exact confirmation, then purges all owned data
    const badDel = await fetch(`${srv.baseUrl}/api/account`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({ confirm: 'wrong' }),
    });
    assert.equal(badDel.status, 400);

    const goodDel = await fetch(`${srv.baseUrl}/api/account`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({ confirm: 'DELETE MY ACCOUNT' }),
    });
    assert.equal(goodDel.status, 200);
    const chCount = (db.prepare("SELECT COUNT(*) as c FROM channels WHERE owner_uid = 'user_a_uid'").get() as { c: number }).c;
    assert.equal(chCount, 0);
  } finally {
    await srv.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('All-Free Mode & Default Bucket Staging: blocks paid Gemini models, validates default bucket owner path, and exposes free defaults', async () => {
  const { db, tmpDir } = makeTempDb();
  const srv = await startTestServer(db);
  try {
    // 1. Default storage uses Firebase Default Bucket from firebase-applet-config.json
    const storageStatus = getMediaStorageStatus();
    assert.equal(storageStatus.provider, 'firebase_default');
    assert.equal(storageStatus.defaultBucket, config.defaultBucket);
    assert.equal(storageStatus.ready, Boolean(config.defaultBucket));

    // 2. Paid-only Gemini model detection & All-Free Mode enforcement
    assert.equal(isPaidOnlyGeminiModel('gemini-4-carbon'), true);
    assert.equal(isPaidOnlyGeminiModel('gemini-2.5-flash'), false);

    const paidProvider = new GeminiProvider('fake-key-for-test', 'gemini-4-carbon');
    await assert.rejects(
      () =>
        paidProvider.generateDraft(
          {
            platform: 'youtube',
            niche: 'Technology',
            topic: 'Local AI',
            language: 'English',
            audience: 'Creators',
            durationSeconds: 30,
            tone: 'Clear',
            style: 'Explainer',
          },
          undefined,
          { freeTierOnly: true },
        ),
      (err: unknown) => (err as { code?: string; status?: number }).code === 'PAID_MODEL_BLOCKED' && (err as { status?: number }).status === 403,
    );

    // 3. Default bucket URL owner isolation check
    const validOwnerUrl = `https://firebasestorage.googleapis.com/v0/b/${config.defaultBucket}/o/${encodeURIComponent('reels/user_a_uid/channel-1/content-1.mp4')}?alt=media&token=abc`;
    const crossUserUrl = `https://firebasestorage.googleapis.com/v0/b/${config.defaultBucket}/o/${encodeURIComponent('reels/user_b_uid/channel-1/content-1.mp4')}?alt=media&token=abc`;
    const externalUrl = 'https://evil.example.com/video.mp4';

    assert.equal(isValidDefaultBucketUrl(validOwnerUrl, 'user_a_uid'), true);
    assert.equal(isValidDefaultBucketUrl(crossUserUrl, 'user_a_uid'), false);
    assert.equal(isValidDefaultBucketUrl(externalUrl, 'user_a_uid'), false);

    // 4. Settings expose All-Free defaults
    const settingsRes = await fetch(srv.baseUrl + '/api/settings', {
      headers: { Authorization: 'Bearer token-user-a' },
    });
    assert.equal(settingsRes.status, 200);
    const settingsJson = await settingsRes.json();
    assert.equal(settingsJson.free_tier_only, true);
    assert.equal(settingsJson.default_bucket, config.defaultBucket);
    assert.equal(settingsJson.storage.provider, 'firebase_default');

    // 5. Channel + project staging route validates owner path & rejects cross-user URLs
    const chRes = await fetch(srv.baseUrl + '/api/channels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({ name: 'IG Free Bucket', platform: 'instagram', niche_id: 1 }),
    });
    assert.equal(chRes.status, 201);
    const ch = await chRes.json();

    const now = new Date().toISOString();
    const projRes = db
      .prepare(
        `INSERT INTO content_projects (owner_uid, channel_id, title, topic, script, description, hashtags_json, status, created_at, updated_at)
         VALUES ('user_a_uid', ?, 'Bucket Test', 'Topic', 'Script', 'Desc', '["#reels"]', 'ready', ?, ?)`,
      )
      .run(ch.id, now, now);
    const contentId = Number(projRes.lastInsertRowid);

    const badStage = await fetch(`${srv.baseUrl}/api/content/${contentId}/stage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({ staged_video_url: crossUserUrl, staged_storage_path: 'reels/user_b_uid/x.mp4' }),
    });
    assert.equal(badStage.status, 422);

    const goodStage = await fetch(`${srv.baseUrl}/api/content/${contentId}/stage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({ staged_video_url: validOwnerUrl, staged_storage_path: 'reels/user_a_uid/channel-1/content-1.mp4' }),
    });
    assert.equal(goodStage.status, 200);
    const stagedRow = db.prepare('SELECT staged_video_url FROM content_projects WHERE id = ?').get(contentId) as { staged_video_url: string };
    assert.equal(stagedRow.staged_video_url, validOwnerUrl);
  } finally {
    await srv.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});


