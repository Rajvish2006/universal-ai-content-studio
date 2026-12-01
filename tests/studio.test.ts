import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { openDatabase } from '../server/db.ts';
import { createStudioApp } from '../server/app.ts';
import type { TokenVerifier } from '../server/auth.ts';
import {
  GeminiProvider,
  OllamaProvider,
  extractJsonFromModelText,
  isPaidOnlyGeminiModel,
  validateStructuredDraftPayload,
} from '../server/services/llm.ts';
import { getMediaStorageStatus, isValidDefaultBucketUrl } from '../server/services/storage.ts';
import { buildGoogleNewsRssUrl, parseFeedXml } from '../server/services/research.ts';
import { buildMonthScheduleSlots, planChannelMonth } from '../server/services/autopilot.ts';
import { assertSafeExternalHttpUrl, decryptJson, encryptJson, signOAuthState, verifyOAuthState } from '../server/security.ts';
import {
  isWithinChannelPublishWindow,
  processNextPendingJob,
  recoverInterruptedJobs,
  setSchedulerPaused,
} from '../server/services/scheduler.ts';
import { publishToYouTube } from '../server/services/publishing.ts';
import { getRedirectUri, isLegacyDeadPort8000Redirect } from '../server/services/oauth.ts';
import { EXPORTS_DIR, config, validateOllamaUrl } from '../server/config.ts';
import { buildSrtSubtitles, detectMediaToolchain, probeMediaDuration, resolveFfmpegBinary } from '../server/services/media.ts';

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

test('OAuth Redirect URI Resolution: ignores legacy port 8000, honors trusted active origins, and rejects spoofed hosts', () => {
  const prevGoogleRedirect = config.googleRedirectUri;
  const prevAppUrl = config.appUrl;
  try {
    config.googleRedirectUri = 'http://127.0.0.1:8000/api/oauth/youtube/callback';
    config.appUrl = 'https://ais-dev-example.asia-southeast1.run.app';

    assert.equal(isLegacyDeadPort8000Redirect('http://127.0.0.1:8000/api/oauth/youtube/callback'), true);
    assert.equal(
      getRedirectUri('youtube', 'https://universal-ai-content-studio.ai.studio'),
      'https://universal-ai-content-studio.ai.studio/api/oauth/youtube/callback',
    );
    assert.equal(
      getRedirectUri('youtube', 'http://127.0.0.1:3000'),
      'http://127.0.0.1:3000/api/oauth/youtube/callback',
    );
    assert.equal(
      getRedirectUri('youtube', 'https://evil-phish.example.com'),
      'https://ais-dev-example.asia-southeast1.run.app/api/oauth/youtube/callback',
    );
  } finally {
    config.googleRedirectUri = prevGoogleRedirect;
    config.appUrl = prevAppUrl;
  }
});

test('Autonomous FFmpeg Video Synthesis, Universal RSS <source> Extraction, and 30-Day Month Planner', async () => {
  const { db, tmpDir } = makeTempDb();
  const srv = await startTestServer(db);
  const prevGeminiKey = config.geminiApiKey;
  const prevGeminiModel = config.geminiModel;
  let renderedOutputToClean = '';

  try {
    // 1. Universal Google News RSS URL & <source> publisher extraction
    const gnewsUrl = buildGoogleNewsRssUrl('AI tools Anime');
    assert.ok(gnewsUrl.startsWith('https://news.google.com/rss/search?'));
    const gnewsXml = `
      <rss version="2.0"><channel><item>
        <title>New Open-Source Video Model Launches</title>
        <link>https://news.google.com/rss/articles/CBMi123</link>
        <pubDate>Tue, 01 Dec 2026 08:00:00 GMT</pubDate>
        <source url="https://techcrunch.com">TechCrunch</source>
      </item></channel></rss>
    `;
    const parsed = parseFeedXml(gnewsXml, 'Google News RSS', '2026-12-01T09:00:00.000Z');
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].publisher, 'TechCrunch');
    assert.equal(parsed[0].verified, true);

    // 2. Create a channel with chosen content_kind & content_brief (no uploaded footage!)
    const chRes = await fetch(srv.baseUrl + '/api/channels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({
        name: 'Autonomous AI Shorts',
        platform: 'youtube',
        niche_id: 1,
        content_kind: 'News Breakdown',
        content_brief: 'Daily developer tool launches',
        duration_seconds: 10,
      }),
    });
    assert.equal(chRes.status, 201);
    const channel = await chRes.json();
    assert.equal(channel.content_kind, 'News Breakdown');

    // 3. Create a draft directly & render MP4 WITHOUT uploading any video asset
    const now = new Date().toISOString();
    const projRes = db
      .prepare(
        `INSERT INTO content_projects (
           owner_uid, channel_id, title, hook, topic, duration_seconds, script, description,
           hashtags_json, scenes_json, status, created_at, updated_at
         ) VALUES ('user_a_uid', ?, 'AI Video Render Test', 'FFmpeg builds this video directly!', 'AI Video', 5,
           'Scene one explains autonomous video creation. Scene two wraps up cleanly.', 'Desc',
           '["#shorts"]', '[{"timestamp_range":"0-2.5s","visual_cue":"Card 1","narration_line":"Autonomous vertical video synthesis."}]',
           'draft', ?, ?)`,
      )
      .run(channel.id, now, now);
    const contentId = Number(projRes.lastInsertRowid);

    const renderRes = await fetch(`${srv.baseUrl}/api/content/${contentId}/render`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({ include_narration: false }),
    });
    assert.equal(renderRes.status, 200);
    const renderJson = await renderRes.json();
    assert.equal(renderJson.render_mode, 'ai_synthesized');
    const rowAfterRender = db.prepare('SELECT rendered_path, status FROM content_projects WHERE id = ?').get(contentId) as {
      rendered_path: string;
      status: string;
    };
    assert.equal(rowAfterRender.status, 'ready');
    assert.ok(fs.existsSync(rowAfterRender.rendered_path));
    assert.ok(fs.statSync(rowAfterRender.rendered_path).size > 5000);
    const probedDuration = await probeMediaDuration(rowAfterRender.rendered_path);
    assert.ok(probedDuration !== null && probedDuration >= 4.5 && probedDuration <= 5.5, `Expected ~5s probed duration, got ${probedDuration}`);
    renderedOutputToClean = rowAfterRender.rendered_path;

    // 4. 30-day schedule slot builder & planChannelMonth
    const slots = buildMonthScheduleSlots({
      days: 30,
      postsPerDay: 1,
      publishWindowStart: '09:00',
      publishWindowEnd: '21:00',
    });
    assert.equal(slots.length, 30);

    config.geminiApiKey = 'fake-key-for-planning-test';
    config.geminiModel = 'gemini-2.5-flash';
    const plan = await planChannelMonth(db, 'user_a_uid', {
      channelId: channel.id,
      days: 30,
      postsPerDay: 1,
      contentKind: 'Top Tips / Listicle',
      contentBrief: 'Daily AI productivity tips',
      autoResearch: false,
      autoRender: true,
      includeNarration: false,
    });
    assert.equal(plan.total_planned, 30);
    assert.equal(plan.content_ids.length, 30);

    // 5. Batch approve & schedule explicit rendered draft
    const schedRes = await fetch(`${srv.baseUrl}/api/content/approve-and-schedule`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({ channel_id: channel.id, schedule_live: true, confirm_schedule: true }),
    });
    assert.equal(schedRes.status, 200);
    const schedJson = await schedRes.json();
    assert.equal(schedJson.approved, 1); // Only the drafted/non-queued item with script!
    assert.equal(schedJson.scheduled, 1);
  } finally {
    config.geminiApiKey = prevGeminiKey;
    config.geminiModel = prevGeminiModel;
    if (renderedOutputToClean && fs.existsSync(renderedOutputToClean)) {
      fs.rmSync(renderedOutputToClean, { force: true });
    }
    await srv.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Ollama Per-User Tunnel URL Persistence & SSRF Validation', async () => {
  const { db, tmpDir } = makeTempDb();
  const srv = await startTestServer(db);
  try {
    assert.equal(
      validateOllamaUrl('https://example-tunnel.trycloudflare.com/api/'),
      'https://example-tunnel.trycloudflare.com',
    );
    assert.throws(() => validateOllamaUrl('http://169.254.169.254/latest/meta-data/'));

    const badPatch = await fetch(srv.baseUrl + '/api/settings', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({ ollama_url: 'http://169.254.169.254' }),
    });
    assert.equal(badPatch.status, 400);

    const goodPatch = await fetch(srv.baseUrl + '/api/settings', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({
        llm_provider: 'ollama',
        ollama_url: 'https://presentations-olive-discounted-bruce.trycloudflare.com/',
        ollama_model: 'llama3.2',
      }),
    });
    assert.equal(goodPatch.status, 200);

    const settingsA = await (
      await fetch(srv.baseUrl + '/api/settings', { headers: { Authorization: 'Bearer token-user-a' } })
    ).json();
    assert.equal(settingsA.llm_provider, 'ollama');
    assert.equal(settingsA.ollama_url, 'https://presentations-olive-discounted-bruce.trycloudflare.com');
    assert.equal(settingsA.ollama_model, 'llama3.2');
    assert.equal(settingsA.ollama_configured, true);

    const settingsB = await (
      await fetch(srv.baseUrl + '/api/settings', { headers: { Authorization: 'Bearer token-user-b' } })
    ).json();
    assert.equal(settingsB.ollama_url, '');
  } finally {
    await srv.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Bundled FFmpeg, Rolling 3-Day Waves, Research Batch Actions & Flexible Cancellation', async () => {
  setSchedulerPaused(true);
  const { db, tmpDir } = makeTempDb();
  const srv = await startTestServer(db);
  const prevGeminiKey = config.geminiApiKey;
  const prevGeminiModel = config.geminiModel;

  try {
    // 1. Bundled FFmpeg works independently of system PATH
    const binInfo = resolveFfmpegBinary();
    assert.equal(binInfo.source, 'bundled');
    assert.ok(fs.existsSync(binInfo.bin));
    const toolchain = await detectMediaToolchain();
    assert.equal(toolchain.ffmpegAvailable, true);
    assert.equal(toolchain.ffmpegSource, 'bundled');

    // 2. Setup channel + 5 research sources for user A
    config.geminiApiKey = 'fake-key-rolling-test';
    config.geminiModel = 'gemini-2.5-flash';
    const chRes = await fetch(srv.baseUrl + '/api/channels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({
        name: 'Rolling Shorts',
        platform: 'youtube',
        niche_id: 1,
        posts_per_day: 1,
      }),
    });
    assert.equal(chRes.status, 201);
    const channel = await chRes.json();

    const now = new Date().toISOString();
    const trendIds: number[] = [];
    for (let i = 1; i <= 5; i++) {
      const tr = db
        .prepare(
          `INSERT INTO trends (owner_uid, niche_id, channel_id, topic, source_title, source_url, publisher, fetched_at, verified, review_status)
           VALUES ('user_a_uid', 1, ?, ?, ?, ?, 'TechFeed', ?, 1, 'pending')`,
        )
        .run(channel.id, `Topic ${i}`, `Verified Source Headline ${i}`, `https://example.com/news/${i}`, now);
      trendIds.push(Number(tr.lastInsertRowid));
    }

    // 3. Batch review selected sources in Research & Review
    const revBatch = await fetch(srv.baseUrl + '/api/trends/review-batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({ trend_ids: trendIds, review_status: 'approved' }),
    });
    assert.equal(revBatch.status, 200);
    assert.equal((await revBatch.json()).updated, 5);

    // 4. Create rolling 3-day batch from approved sources with answered production questions
    const srcBatchRes = await fetch(srv.baseUrl + '/api/trends/create-batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({
        channel_id: channel.id,
        trend_ids: trendIds,
        content_kind: 'Myth vs Fact',
        audience: 'Beginner coders',
        cta: 'Comment which myth surprised you!',
        angle: 'Debunk common AI coding myths',
        rolling_window_days: 3,
        wave_lead_days: 1,
        auto_render: true,
      }),
    });
    assert.equal(srcBatchRes.status, 201);
    const srcBatch = await srcBatchRes.json();
    assert.equal(srcBatch.total_planned, 5);
    assert.equal(srcBatch.immediate_wave_count, 3); // First 3 upcoming days immediate
    assert.equal(srcBatch.waves.length, 2); // Wave 1 (Days 1-3) + Wave 2 (Days 4-5)

    // Verify Wave 1 jobs are 'pending' now while Wave 2 jobs are 'scheduled' ~2 days ahead
    const jobs = db
      .prepare('SELECT status, stage, scheduled_at FROM publishing_jobs WHERE owner_uid = ? ORDER BY id ASC')
      .all('user_a_uid') as Array<{ status: string; stage: string; scheduled_at: string }>;
    assert.equal(jobs.length, 5);
    assert.equal(jobs[0].status, 'pending');
    assert.equal(jobs[2].status, 'pending');
    assert.equal(jobs[3].status, 'scheduled');
    assert.equal(jobs[4].status, 'scheduled');
    const wave2DelayHours = (Date.parse(jobs[3].scheduled_at) - Date.now()) / 3600000;
    assert.ok(wave2DelayHours >= 46 && wave2DelayHours <= 50, `Expected Wave 2 ~48h ahead, got ${wave2DelayHours}h`);

    // Verify guided production questions were persisted on project
    const firstProj = db
      .prepare('SELECT production_brief_json FROM content_projects WHERE id = ?')
      .get(srcBatch.content_ids[0]) as { production_brief_json: string };
    const parsedBrief = JSON.parse(firstProj.production_brief_json);
    assert.equal(parsedBrief.audience, 'Beginner coders');
    assert.equal(parsedBrief.cta, 'Comment which myth surprised you!');

    // 5. Flexible cancellation: single item cancel, then batch cancel
    const cancelOne = await fetch(`${srv.baseUrl}/api/content/${srcBatch.content_ids[0]}/cancel`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token-user-a' },
    });
    assert.equal(cancelOne.status, 200);
    assert.equal((await cancelOne.json()).status, 'canceled');

    const cancelBatch = await fetch(`${srv.baseUrl}/api/batches/${srcBatch.batch_id}/cancel`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token-user-a' },
    });
    assert.equal(cancelBatch.status, 200);
    const cancelBatchJson = await cancelBatch.json();
    assert.equal(cancelBatchJson.canceled_jobs, 4);

    // 6. Plan 30-day rolling schedule -> generates 3 days at a time across 10 waves, then bulk-cancel
    const monthPlan = await planChannelMonth(db, 'user_a_uid', {
      channelId: channel.id,
      days: 30,
      postsPerDay: 1,
      rollingWindowDays: 3,
      waveLeadDays: 1,
      contentKind: 'Educational Explainer',
      contentBrief: 'Daily software tips',
      autoResearch: false,
      autoRender: true,
      includeNarration: false,
    });
    assert.equal(monthPlan.total_planned, 30);
    assert.equal(monthPlan.immediate_wave_count, 3);
    assert.equal(monthPlan.waves.length, 10);

    const bulkCancel = await fetch(`${srv.baseUrl}/api/jobs/cancel-bulk`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({}),
    });
    assert.equal(bulkCancel.status, 200);
    assert.equal((await bulkCancel.json()).canceled, 30);
  } finally {
    setSchedulerPaused(false);
    config.geminiApiKey = prevGeminiKey;
    config.geminiModel = prevGeminiModel;
    await srv.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});test('Ollama HTTP 400 Fallback, Detailed Error Surfacing & Think-Tag JSON Extraction', async () => {
  const extracted = extractJsonFromModelText(
    `<think>Let me craft the JSON draft...</think>\n\`\`\`json\n{"title":"AI Note","hook":"Watch this","script":"Hello world","description":"Desc"}\n\`\`\``,
  ) as { title: string; script: string };
  assert.equal(extracted.title, 'AI Note');
  assert.equal(extracted.script, 'Hello world');

  const origFetch = globalThis.fetch;
  try {
    // 1. /api/generate rejects format:json with HTTP 400 -> auto-falls back to /api/chat and resolves available model
    const calls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      if (url.endsWith('/api/tags')) {
        return new Response(JSON.stringify({ models: [{ name: 'qwen2.5:7b' }] }), { status: 200 });
      }
      if (url.endsWith('/api/generate')) {
        return new Response(JSON.stringify({ error: 'json format unsupported on generate' }), { status: 400 });
      }
      if (url.endsWith('/api/chat')) {
        return new Response(
          JSON.stringify({
            message: {
              content:
                '<think>reasoning</think>\n```json\n{"title":"Ollama Recovered Title","hook":"Quick hook","script":"Full script content here.","description":"Video desc","hashtags":["ai"]}\n```',
            },
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected Ollama URL: ${url}`);
    }) as typeof fetch;

    const provider = new OllamaProvider('https://mock-ollama.trycloudflare.com', 'llama3.2');
    const draft = await provider.generateDraft({
      platform: 'youtube',
      niche: 'Technology',
      topic: 'Local LLMs',
      language: 'English',
      audience: 'Creators',
      durationSeconds: 30,
      tone: 'Clear',
      style: 'Explainer',
    });
    assert.equal(draft.title, 'Ollama Recovered Title');
    assert.equal(draft.model, 'qwen2.5:7b');
    assert.ok(calls.some((u) => u.endsWith('/api/generate')));
    assert.ok(calls.some((u) => u.endsWith('/api/chat')));

    // 2. Hard HTTP 400 from Ollama exposes detailed Ollama {"error": ...} message
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/tags')) {
        return new Response(JSON.stringify({ models: [{ name: 'llama3.2:latest' }] }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: 'num_ctx exceeds available VRAM' }), { status: 400 });
    }) as typeof fetch;

    await assert.rejects(
      () =>
        provider.generateDraft({
          platform: 'youtube',
          niche: 'Technology',
          topic: 'Fail case',
          language: 'English',
          audience: 'Creators',
          durationSeconds: 30,
          tone: 'Clear',
          style: 'Explainer',
        }),
      (err: unknown) => {
        const msg = (err as Error).message;
        return msg.includes('HTTP 400') && msg.includes('num_ctx exceeds available VRAM');
      },
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('Script-First Scheduler Ordering, Non-Blocking Async Render (202), & Batch-Wise Progress API', async () => {
  setSchedulerPaused(true);
  const { db, tmpDir } = makeTempDb();
  const srv = await startTestServer(db);
  const origFetch = globalThis.fetch;

  try {
    const chRes = await fetch(srv.baseUrl + '/api/channels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({ name: 'Batch Flow YT', platform: 'youtube', niche_id: 1, duration_seconds: 10 }),
    });
    assert.equal(chRes.status, 201);
    const channel = await chRes.json();

    // 1. Seed two items in same batch: one 'render' job created BEFORE a 'generate' job -> scheduler must still pick 'generate' FIRST
    const now = new Date().toISOString();
    const pRenderReady = db
      .prepare(
        `INSERT INTO content_projects (owner_uid, channel_id, batch_id, title, hook, topic, duration_seconds, script, description, hashtags_json, status, wave_index, created_at, updated_at)
         VALUES ('user_a_uid', ?, 'batch_order_1', 'Item A', 'Hook A', 'Topic A', 4, 'Script A', 'Desc A', '[]', 'draft', 0, ?, ?)`,
      )
      .run(channel.id, now, now);
    const pScriptNeeded = db
      .prepare(
        `INSERT INTO content_projects (owner_uid, channel_id, batch_id, title, hook, topic, duration_seconds, script, description, hashtags_json, provider_name, model_id, status, auto_render, wave_index, created_at, updated_at)
         VALUES ('user_a_uid', ?, 'batch_order_1', 'Item B', '', 'Topic B', 4, '', '', '[]', 'ollama', 'llama3.2', 'queued', 0, 0, ?, ?)`,
      )
      .run(channel.id, now, now);

    const renderId = Number(pRenderReady.lastInsertRowid);
    const genId = Number(pScriptNeeded.lastInsertRowid);

    const setRes = await fetch(srv.baseUrl + '/api/settings', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({ llm_provider: 'ollama', ollama_url: 'https://mock-ollama.trycloudflare.com', ollama_model: 'llama3.2' }),
    });
    assert.equal(setRes.status, 200);

    db.prepare(
      "INSERT INTO publishing_jobs (owner_uid, channel_id, content_id, job_type, status, stage, idempotency_key, scheduled_at, created_at, updated_at) VALUES ('user_a_uid', ?, ?, 'render', 'pending', 'queued_render', 'k-render-first', ?, ?, ?)",
    ).run(channel.id, renderId, now, now, now);
    db.prepare(
      "INSERT INTO publishing_jobs (owner_uid, channel_id, content_id, job_type, status, stage, idempotency_key, scheduled_at, created_at, updated_at) VALUES ('user_a_uid', ?, ?, 'generate', 'pending', 'queued_wave_1', 'k-gen-second', ?, ?, ?)",
    ).run(channel.id, genId, now, now, now);

    // Mock Ollama so script generation completes cleanly in one tick
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/api/tags')) {
        return new Response(JSON.stringify({ models: [{ name: 'llama3.2' }] }), { status: 200 });
      }
      if (url.endsWith('/api/generate')) {
        return new Response(
          JSON.stringify({
            response: JSON.stringify({
              title: 'Script B Generated First',
              hook: 'Hook B',
              script: 'Body B line one.',
              description: 'Desc B',
              hashtags: ['shorts'],
            }),
          }),
          { status: 200 },
        );
      }
      return origFetch(input, init);
    }) as typeof fetch;

    setSchedulerPaused(false);
    const processed = await processNextPendingJob(db, false);
    globalThis.fetch = origFetch;
    setSchedulerPaused(true);
    assert.equal(processed, true);

    const genJobRow = db.prepare("SELECT status FROM publishing_jobs WHERE idempotency_key = 'k-gen-second'").get() as { status: string };
    const renderJobRow = db.prepare("SELECT status FROM publishing_jobs WHERE idempotency_key = 'k-render-first'").get() as { status: string };
    assert.equal(genJobRow.status, 'ready', 'Generate job should run BEFORE pending render job');
    assert.equal(renderJobRow.status, 'pending', 'Render job remains pending until script generation tick completes');

    // 2. Non-blocking async render returns 202 and /api/batches summarizes script vs video counts accurately
    const asyncRenderRes = await fetch(`${srv.baseUrl}/api/content/${renderId}/render`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({ async: true, subtitle_style: 'High Contrast', include_narration: false }),
    });
    assert.equal(asyncRenderRes.status, 202);
    const asyncJson = await asyncRenderRes.json();
    assert.equal(asyncJson.queued, true);
    assert.equal(asyncJson.subtitle_style, 'High Contrast');

    const batchesRes = await fetch(srv.baseUrl + '/api/batches', {
      headers: { Authorization: 'Bearer token-user-a' },
    });
    assert.equal(batchesRes.status, 200);
    const batches = await batchesRes.json();
    const batch = batches.find((b: { batch_id: string }) => b.batch_id === 'batch_order_1');
    assert.ok(batch);
    assert.equal(batch.total_items, 2);
    assert.equal(batch.scripts_completed, 2);
    assert.equal(batch.videos_completed, 0);
    assert.equal(batch.current_phase, 'rendering_videos');
  } finally {
    globalThis.fetch = origFetch;
    setSchedulerPaused(false);
    await srv.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('SRT Subtitle Generation/Export & YouTube Closed Caption Upload (youtube.force-ssl)', async () => {
  const { db, tmpDir } = makeTempDb();
  const srv = await startTestServer(db);
  const safeExportDir = path.join(EXPORTS_DIR, 'user_a_uid', 'channel-cc');
  fs.mkdirSync(safeExportDir, { recursive: true });
  const renderedFile = path.join(safeExportDir, 'content-cc.mp4');
  fs.writeFileSync(renderedFile, Buffer.from('fake-mp4-for-captions-test'));

  try {
    // 1. Verify SRT builder format
    const srt = buildSrtSubtitles({
      duration: 6,
      title: 'Captions Test',
      hook: 'Watch this subtitle line.',
      scriptText: 'Second line explains captions.',
    });
    assert.ok(srt.includes('00:00:00,000 -->'));
    assert.ok(srt.includes('Watch this subtitle line.'));

    const now = new Date().toISOString();
    db.prepare("INSERT OR IGNORE INTO users (uid, email, email_verified, display_name, created_at, updated_at) VALUES ('user_a_uid', 'a@test.com', 1, 'A', ?, ?)").run(now, now);
    const chRes = await fetch(srv.baseUrl + '/api/channels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({ name: 'YT CC Channel', platform: 'youtube', niche_id: 1 }),
    });
    assert.equal(chRes.status, 201);
    const ch = await chRes.json();

    const enc = encryptJson({ access_token: 'yt-cc-token', obtained_at: now });
    db.prepare(
      `UPDATE platform_accounts
       SET connected = 1, account_id = 'UC_CC', account_label = 'YT CC Channel', account_type = 'youtube_channel',
           granted_scopes = 'https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.force-ssl',
           token_ciphertext = ?, updated_at = ?
       WHERE channel_id = ? AND owner_uid = 'user_a_uid'`,
    ).run(enc, now, ch.id);

    const projRes = db
      .prepare(
        `INSERT INTO content_projects (owner_uid, channel_id, title, hook, topic, script, description, hashtags_json, approval_status, rendered_path, subtitle_style, status, created_at, updated_at)
         VALUES ('user_a_uid', ?, 'CC Short', 'Caption hook line', 'Topic', 'Main voiceover sentence.', 'Desc', '["#shorts"]', 'approved', ?, 'Bold', 'ready', ?, ?)`,
      )
      .run(ch.id, renderedFile, now, now);
    const contentId = Number(projRes.lastInsertRowid);

    // 2. Verify authenticated SRT download route
    const srtRes = await fetch(`${srv.baseUrl}/api/exports/${ch.id}/${contentId}/subtitles?download=1`, {
      headers: { Authorization: 'Bearer token-user-a' },
    });
    assert.equal(srtRes.status, 200);
    assert.ok((srtRes.headers.get('content-disposition') || '').includes(`content-${contentId}.srt`));
    const downloadedSrt = await srtRes.text();
    assert.ok(downloadedSrt.includes('Caption hook line'));

    // 3. Publish live with custom captionText and uploadSubtitles=true -> calls YouTube videos AND captions endpoints
    const simOffRes = await fetch(srv.baseUrl + '/api/settings', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({ simulation_mode: false }),
    });
    assert.equal(simOffRes.status, 200);
    let videoInitPayload: Record<string, unknown> | null = null;
    let captionsCalled = false;
    let captionMultipartBody = '';

    const mockYtFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('youtube/v3/videos?uploadType=resumable')) {
        videoInitPayload = JSON.parse(String(init?.body || '{}'));
        return new Response(null, { status: 200, headers: { location: 'https://upload.youtube.mock/cc-session' } });
      }
      if (url === 'https://upload.youtube.mock/cc-session') {
        return new Response(JSON.stringify({ id: 'ytCC777' }), { status: 200 });
      }
      if (url.includes('youtube/v3/captions?uploadType=multipart')) {
        captionsCalled = true;
        captionMultipartBody = String(init?.body || '');
        return new Response(JSON.stringify({ id: 'capTrack1' }), { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const pubResult = await publishToYouTube(
      db,
      'user_a_uid',
      contentId,
      {
        confirmLive: true,
        privacyStatus: 'private',
        title: 'Custom Shorts Title #shorts',
        captionText: 'Custom caption with subtitles #ai',
        uploadSubtitles: true,
        subtitleLanguage: 'English',
      },
      mockYtFetch,
    );

    assert.equal(pubResult.status, 'published');
    assert.equal(pubResult.caption_track_uploaded, true);
    assert.equal(captionsCalled, true);
    assert.equal((videoInitPayload as { snippet?: { title?: string; description?: string } } | null)?.snippet?.title, 'Custom Shorts Title #shorts');
    assert.equal((videoInitPayload as { snippet?: { description?: string } } | null)?.snippet?.description, 'Custom caption with subtitles #ai');
    assert.ok(captionMultipartBody.includes('Caption hook line'));
  } finally {
    fs.rmSync(renderedFile, { force: true });
    await srv.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

