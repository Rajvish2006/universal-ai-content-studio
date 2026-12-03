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
import { publishToInstagramReel, publishToYouTube } from '../server/services/publishing.ts';
import { getRedirectUri, isLegacyDeadPort8000Redirect } from '../server/services/oauth.ts';
import { EXPORTS_DIR, config, validateOllamaUrl } from '../server/config.ts';
import { Resvg } from '@resvg/resvg-js';
import {
  buildSpokenNarrationScript,
  buildSrtSubtitles,
  detectMediaToolchain,
  ensureValidWavBuffer,
  extractCaptionSegments,
  probeMediaDuration,
  resolveFfmpegBinary,
  runPersistentRenderJob,
  synthesizeShortVoiceReply,
} from '../server/services/media.ts';
import { buildSceneSearchQuery } from '../server/services/visuals.ts';
import { runDueChannelAgents } from '../server/services/agent.ts';

function makeTempDb() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-test-'));
  const dbPath = path.join(tmpDir, 'test.db');
  const db = openDatabase(dbPath);
  return { db, tmpDir, dbPath };
}

async function startTestServer(db: ReturnType<typeof openDatabase>, mockFetch?: typeof fetch) {
  const verifier: TokenVerifier = async (token) => {
    if (token === 'token-user-a') {
      return { uid: 'user_a_uid', email: 'alice@example.com', emailVerified: true, name: 'Alice', authProvider: 'google.com' };
    }
    if (token === 'token-user-b') {
      return { uid: 'user_b_uid', email: 'bob@example.com', emailVerified: true, name: 'Bob', authProvider: 'password' };
    }
    if (token === 'token-unverified') {
      return { uid: 'user_unverified', email: 'unverified@example.com', emailVerified: false, name: 'Unverified', authProvider: 'password' };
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

test('Live FFmpeg Progress Increments Past 35% & Fast Render + Batch Partial Progress', async () => {
  setSchedulerPaused(true);
  const { db, tmpDir } = makeTempDb();
  const srv = await startTestServer(db);
  const cleanupFiles: string[] = [];

  try {
    const now = new Date().toISOString();
    const chRes = await fetch(srv.baseUrl + '/api/channels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({ name: 'Fast Render Shorts', platform: 'youtube', niche_id: 1, duration_seconds: 15 }),
    });
    assert.equal(chRes.status, 201);
    const channel = await chRes.json();

    const projRes = db
      .prepare(
        `INSERT INTO content_projects (
           owner_uid, channel_id, batch_id, title, hook, topic, duration_seconds, script, description,
           hashtags_json, status, auto_render, created_at, updated_at
         ) VALUES ('user_a_uid', ?, 'batch_prog_1', 'Live Progress Test', 'Watch percent rise smoothly!', 'FFmpeg', 15,
           'Line one talks about speed. Line two verifies smooth progress tracking.', 'Desc',
           '["#shorts"]', 'rendering', 1, ?, ?)`,
      )
      .run(channel.id, now, now);
    const contentId = Number(projRes.lastInsertRowid);

    const jobRes = db
      .prepare(
        `INSERT INTO publishing_jobs (owner_uid, channel_id, content_id, job_type, status, stage, progress, idempotency_key, created_at, updated_at)
         VALUES ('user_a_uid', ?, ?, 'render', 'running', 'ffmpeg_render', 10, 'k-live-prog-1', ?, ?)`,
      )
      .run(channel.id, contentId, now, now);
    const jobId = Number(jobRes.lastInsertRowid);

    const observedProgress = new Set<number>();
    const poller = setInterval(() => {
      try {
        if (!db.open) return;
        const row = db.prepare('SELECT progress FROM publishing_jobs WHERE id = ?').get(jobId) as { progress: number } | undefined;
        if (row) observedProgress.add(row.progress);
      } catch {
        // ignore
      }
    }, 60);

    const tStart = Date.now();
    const rendered = await runPersistentRenderJob(db, {
      jobId,
      ownerUid: 'user_a_uid',
      channelId: channel.id,
      contentId,
      durationSeconds: 15,
      includeNarration: false,
      subtitleStyle: 'Bold',
      title: 'Live Progress Test',
      hook: 'Watch percent rise smoothly!',
      scriptText: 'Line one talks about speed. Line two verifies smooth progress tracking.',
      enableExternalPhotoSearch: false,
    });
    const elapsedMs = Date.now() - tStart;
    clearInterval(poller);

    cleanupFiles.push(rendered.outputPath, rendered.subtitlePath);
    assert.ok(elapsedMs < 20000, `Expected 15s render to finish well under 20s, took ${elapsedMs}ms`);
    assert.ok(fs.existsSync(rendered.outputPath));
    assert.ok(fs.existsSync(rendered.subtitlePath));

    const probed = await probeMediaDuration(rendered.outputPath);
    assert.ok(probed !== null && probed >= 14.4 && probed <= 15.6, `Expected ~15s probed duration, got ${probed}`);

    const finalJob = db.prepare('SELECT progress FROM publishing_jobs WHERE id = ?').get(jobId) as { progress: number };
    assert.equal(finalJob.progress, 100);
    const intermediate = Array.from(observedProgress).filter((p) => p > 35 && p < 100);
    assert.ok(
      intermediate.length >= 1,
      `Expected live progress values strictly between 35 and 100, observed: [${Array.from(observedProgress).join(', ')}]`,
    );

    // Verify /api/batches reflects partial progress on an actively running render job
    const projRes2 = db
      .prepare(
        `INSERT INTO content_projects (
           owner_uid, channel_id, batch_id, title, hook, topic, duration_seconds, script, description,
           hashtags_json, status, auto_render, created_at, updated_at
         ) VALUES ('user_a_uid', ?, 'batch_prog_partial', 'Partial Batch', 'Hook', 'Topic', 15,
           'Ready script here.', 'Desc', '["#shorts"]', 'rendering', 1, ?, ?)`,
      )
      .run(channel.id, now, now);
    const contentId2 = Number(projRes2.lastInsertRowid);
    db.prepare(
      `INSERT INTO publishing_jobs (owner_uid, channel_id, content_id, job_type, status, stage, progress, idempotency_key, created_at, updated_at)
       VALUES ('user_a_uid', ?, ?, 'render', 'running', 'render', 68, 'k-partial-batch', ?, ?)`,
    ).run(channel.id, contentId2, now, now);

    const batchesRes = await fetch(srv.baseUrl + '/api/batches', {
      headers: { Authorization: 'Bearer token-user-a' },
    });
    assert.equal(batchesRes.status, 200);
    const batches = await batchesRes.json();
    const partialBatch = batches.find((b: { batch_id: string }) => b.batch_id === 'batch_prog_partial');
    assert.ok(partialBatch);
    assert.equal(partialBatch.overall_progress, 84); // (1 script + 0.68 render) / 2 = 84%
    assert.equal(partialBatch.items[0].job_progress, 68);
  } finally {
    for (const f of cleanupFiles) {
      fs.rmSync(f, { force: true });
    }
    setSchedulerPaused(false);
    await srv.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Republish Survival: Workspace Export, Firestore-Shaped Restore Idempotency & Cascade Cloud IDs', async () => {
  setSchedulerPaused(true);
  const first = makeTempDb();
  const srv1 = await startTestServer(first.db);
  const fresh = makeTempDb();
  const srv2 = await startTestServer(fresh.db);

  try {
    const now = new Date().toISOString();

    // 1. Populate User A settings, custom niche, channel, trend, drafts (ready + rendering), and published post
    const patchSettingsRes = await fetch(srv1.baseUrl + '/api/settings', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({
        llm_provider: 'ollama',
        ollama_url: 'https://persisted-ollama.trycloudflare.com',
        ollama_model: 'llama3.2',
        simulation_mode: false,
        automation_enabled: true,
        confirm_automation: true,
      }),
    });
    assert.equal(patchSettingsRes.status, 200);

    const customNicheRes = first.db
      .prepare("INSERT INTO niches (owner_uid, name, description, sensitivity, research_rules_json, created_at) VALUES ('user_a_uid', 'AI DevTools', 'Developer tooling', 'standard', '{}', ?)")
      .run(now);
    const customNicheId = Number(customNicheRes.lastInsertRowid);

    const chRes = await fetch(srv1.baseUrl + '/api/channels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({
        name: 'Cloud Persisted Channel',
        platform: 'youtube',
        niche_id: customNicheId,
        content_kind: 'Tutorial / How-To',
        content_brief: 'Local AI workflows',
        duration_seconds: 45,
        subtitle_style: 'High Contrast',
      }),
    });
    assert.equal(chRes.status, 201);
    const ch = await chRes.json();

    first.db
      .prepare(
        `INSERT INTO trends (owner_uid, niche_id, channel_id, topic, source_title, source_url, publisher, published_at, fetched_at, verified, review_status, summary)
         VALUES ('user_a_uid', ?, ?, 'AI Coding Agents', 'Open Agents Release Notes', 'https://example.com/agents-release', 'DevBlog', ?, ?, 1, 'approved', 'Key takeaways')`,
      )
      .run(customNicheId, ch.id, now, now);

    const readyDraftRes = first.db
      .prepare(
        `INSERT INTO content_projects (
           owner_uid, channel_id, title, hook, topic, duration_seconds, script, description, hashtags_json,
           subtitle_style, caption_text, approval_status, approved_at, status,
           staged_video_url, staged_storage_path, batch_id, wave_index, provider_name, model_id, created_at, updated_at
         ) VALUES (
           'user_a_uid', ?, 'Persisted Ready Video', 'Hook line', 'AI Agents', 45, 'Full script text.', 'Full description', '["#ai","#coding"]',
           'High Contrast', 'Custom IG/YT caption #ai', 'approved', ?, 'ready',
           'https://firebasestorage.googleapis.com/v0/b/test/o/reels%2Fuser_a_uid%2Fvideo.mp4?alt=media', 'reels/user_a_uid/video.mp4',
           'batch_cloud_1', 0, 'ollama', 'llama3.2', ?, ?
         )`,
      )
      .run(ch.id, now, now, now);
    const readyDraftId = Number(readyDraftRes.lastInsertRowid);

    first.db
      .prepare(
        `INSERT INTO content_projects (
           owner_uid, channel_id, title, hook, topic, duration_seconds, script, description, hashtags_json,
           status, created_at, updated_at
         ) VALUES (
           'user_a_uid', ?, 'Interrupted Render Draft', 'Interrupted hook', 'AI Agents', 30, 'Script ok', 'Desc', '["#shorts"]',
           'rendering', ?, ?
         )`,
      )
      .run(ch.id, now, now);

    first.db
      .prepare(
        `INSERT INTO published_posts (owner_uid, channel_id, content_id, platform, platform_post_id, platform_url, privacy_status, published_at)
         VALUES ('user_a_uid', ?, ?, 'youtube', 'yt_vid_persisted_1', 'https://youtube.com/watch?v=yt_vid_persisted_1', 'private', ?)`,
      )
      .run(ch.id, readyDraftId, now);

    // 2. Export workspace and verify cloud_ids are generated cleanly
    const exportRes = await fetch(srv1.baseUrl + '/api/workspace/export', {
      headers: { Authorization: 'Bearer token-user-a' },
    });
    assert.equal(exportRes.status, 200);
    const exported = await exportRes.json();

    assert.equal(exported.settings.ollama_url, 'https://persisted-ollama.trycloudflare.com');
    assert.equal(exported.channels.length, 1);
    assert.equal(exported.trends.length, 1);
    assert.equal(exported.drafts.length, 2);
    assert.equal(exported.published.length, 1);
    const idRe = /^[a-zA-Z0-9_-]+$/;
    assert.match(exported.channels[0].cloud_id, idRe);
    assert.match(exported.trends[0].cloud_id, idRe);
    assert.match(exported.drafts[0].cloud_id, idRe);
    assert.match(exported.published[0].cloud_id, idRe);

    // 3. Transform into Firestore camelCase shape & restore onto a wiped container SQLite DB
    const restorePayload = {
      settings: {
        simulationMode: exported.settings.simulation_mode,
        automationEnabled: exported.settings.automation_enabled,
        freeTierOnly: exported.settings.free_tier_only,
        llmProvider: exported.settings.llm_provider,
        geminiModel: exported.settings.gemini_model,
        ollamaUrl: exported.settings.ollama_url,
        ollamaModel: exported.settings.ollama_model,
        ttsProvider: exported.settings.tts_provider,
        updatedAt: exported.settings.updated_at,
      },
      channels: exported.channels.map((c: Record<string, unknown>) => ({
        id: c.cloud_id,
        name: c.name,
        platform: c.platform,
        nicheName: c.niche_name,
        language: c.language,
        audience: c.audience,
        contentKind: c.content_kind,
        contentBrief: c.content_brief,
        preferredFeedUrl: c.preferred_feed_url,
        tone: c.tone,
        durationSeconds: c.duration_seconds,
        subtitleStyle: c.subtitle_style,
        postsPerDay: c.posts_per_day,
        publishWindowStart: c.publish_window_start,
        publishWindowEnd: c.publish_window_end,
        timezone: c.timezone,
        active: c.active,
        createdAt: c.created_at,
        updatedAt: c.updated_at,
      })),
      trends: exported.trends.map((t: Record<string, unknown>) => ({
        id: t.cloud_id,
        channelId: t.channel_cloud_id,
        nicheName: t.niche_name,
        topic: t.topic,
        sourceTitle: t.source_title,
        sourceUrl: t.source_url,
        publisher: t.publisher,
        publishedAt: t.published_at,
        verified: t.verified,
        reviewStatus: t.review_status,
        summary: t.summary,
        createdAt: t.created_at,
      })),
      drafts: exported.drafts.map((d: Record<string, unknown>) => ({
        id: d.cloud_id,
        channelId: d.channel_cloud_id,
        title: d.title,
        hook: d.hook,
        topic: d.topic,
        language: d.language,
        durationSeconds: d.duration_seconds,
        tone: d.tone,
        script: d.script,
        description: d.description,
        hashtags: d.hashtags,
        subtitleStyle: d.subtitle_style,
        captionText: d.caption_text,
        approvalStatus: d.approval_status,
        status: d.status,
        stagedVideoUrl: d.staged_video_url,
        stagedStoragePath: d.staged_storage_path,
        batchId: d.batch_id,
        waveIndex: d.wave_index,
        autoRender: d.auto_render,
        includeNarration: d.include_narration,
        autoPublish: d.auto_publish,
        scheduledPublishAt: d.scheduled_publish_at,
        providerName: d.provider_name,
        modelId: d.model_id,
        createdAt: d.created_at,
        updatedAt: d.updated_at,
      })),
      published: exported.published.map((p: Record<string, unknown>) => ({
        id: p.cloud_id,
        channelId: p.channel_cloud_id,
        contentId: p.content_cloud_id,
        platform: p.platform,
        platformPostId: p.platform_post_id,
        platformUrl: p.platform_url,
        privacyStatus: p.privacy_status,
        publishedAt: p.published_at,
      })),
    };

    const restoreRes = await fetch(srv2.baseUrl + '/api/workspace/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify(restorePayload),
    });
    assert.equal(restoreRes.status, 200);
    const restoredSummary = await restoreRes.json();
    assert.equal(restoredSummary.settings_restored, true);
    assert.equal(restoredSummary.restored_channels, 1);
    assert.equal(restoredSummary.restored_trends, 1);
    assert.equal(restoredSummary.restored_drafts, 2);
    assert.equal(restoredSummary.restored_published, 1);

    // Verify restored data in fresh DB
    const settingsAfter = await (
      await fetch(srv2.baseUrl + '/api/settings', { headers: { Authorization: 'Bearer token-user-a' } })
    ).json();
    assert.equal(settingsAfter.llm_provider, 'ollama');
    assert.equal(settingsAfter.ollama_url, 'https://persisted-ollama.trycloudflare.com');
    assert.equal(settingsAfter.ollama_model, 'llama3.2');
    assert.equal(settingsAfter.simulation_mode, false);
    assert.equal(settingsAfter.automation_enabled, true);

    const channelsAfter = await (
      await fetch(srv2.baseUrl + '/api/channels', { headers: { Authorization: 'Bearer token-user-a' } })
    ).json();
    assert.equal(channelsAfter.length, 1);
    assert.equal(channelsAfter[0].name, 'Cloud Persisted Channel');
    assert.equal(channelsAfter[0].content_kind, 'Tutorial / How-To');

    const contentAfter = await (
      await fetch(srv2.baseUrl + '/api/content', { headers: { Authorization: 'Bearer token-user-a' } })
    ).json();
    assert.equal(contentAfter.length, 2);
    const restoredReady = contentAfter.find((x: { title: string }) => x.title === 'Persisted Ready Video');
    const restoredInterrupted = contentAfter.find((x: { title: string }) => x.title === 'Interrupted Render Draft');
    assert.equal(restoredReady.status, 'ready');
    assert.equal(restoredReady.caption_text, 'Custom IG/YT caption #ai');
    assert.equal(restoredReady.subtitle_style, 'High Contrast');
    assert.ok(restoredReady.staged_video_url.includes('firebasestorage.googleapis.com'));
    assert.equal(restoredInterrupted.status, 'draft'); // rendering without staged video resets safely to draft

    // 4. Verify restore is strictly idempotent when called again
    const restoreAgain = await (
      await fetch(srv2.baseUrl + '/api/workspace/restore', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
        body: JSON.stringify(restorePayload),
      })
    ).json();
    assert.equal(restoreAgain.restored_channels, 0);
    assert.equal(restoreAgain.restored_trends, 0);
    assert.equal(restoreAgain.restored_drafts, 0);
    assert.equal(restoreAgain.restored_published, 0);

    // 5. Verify DELETE /api/channels/:id returns cloud_id and cascade_cloud_ids for Firestore cleanup
    const delRes = await fetch(`${srv2.baseUrl}/api/channels/${channelsAfter[0].id}`, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer token-user-a' },
    });
    assert.equal(delRes.status, 200);
    const delJson = await delRes.json();
    assert.equal(delJson.deleted, true);
    assert.equal(delJson.cloud_id, exported.channels[0].cloud_id);
    assert.equal(delJson.cascade_cloud_ids.drafts.length, 2);
    assert.equal(delJson.cascade_cloud_ids.trends.length, 1);
    assert.equal(delJson.cascade_cloud_ids.published.length, 1);
  } finally {
    setSchedulerPaused(false);
    await srv1.close();
    await srv2.close();
    first.db.close();
    fresh.db.close();
    fs.rmSync(first.tmpDir, { recursive: true, force: true });
    fs.rmSync(fresh.tmpDir, { recursive: true, force: true });
  }
});

test('Cloud-staged rendered video uploads to Instagram without local disk MP4 & appears in /api/batches', async () => {
  setSchedulerPaused(true);
  const { db, tmpDir } = makeTempDb();
  const srv = await startTestServer(db);
  const prevBucket = config.defaultBucket;
  const prevProvider = config.mediaStorageProvider;
  config.defaultBucket = 'test-default-bucket.firebasestorage.app';
  config.mediaStorageProvider = 'firebase_default';

  try {
    // 1. Create Instagram channel + connect mock OAuth with publishing scope
    const chRes = await fetch(srv.baseUrl + '/api/channels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({ name: 'IG Reels Cloud Upload', platform: 'instagram', niche_id: 1, duration_seconds: 25 }),
    });
    assert.equal(chRes.status, 201);
    const channel = await chRes.json();

    const now = new Date().toISOString();
    const tokenCipher = encryptJson({ access_token: 'ig-mock-token', refresh_token: '' });
    db.prepare(
      `UPDATE platform_accounts
       SET account_id = 'ig_user_99', account_label = '@cloudreel', account_type = 'MEDIA_CREATOR',
           granted_scopes = 'instagram_business_content_publishing', token_ciphertext = ?, connected = 1, updated_at = ?
       WHERE channel_id = ? AND owner_uid = 'user_a_uid'`,
    ).run(tokenCipher, now, channel.id);

    // 2. Disable simulation mode for this user
    await fetch(srv.baseUrl + '/api/settings', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({ simulation_mode: false }),
    });

    // 3. Seed approved batch draft with staged_video_url ONLY (rendered_path = NULL after republish)
    const stagedUrl = `https://firebasestorage.googleapis.com/v0/b/${config.defaultBucket}/o/reels%2Fuser_a_uid%2Fchannel-${channel.id}%2Fcloud.mp4?alt=media`;
    const draftInsert = db
      .prepare(
        `INSERT INTO content_projects
         (owner_uid, channel_id, batch_id, title, hook, topic, duration_seconds, script, description, hashtags_json,
          approval_status, status, rendered_path, staged_video_url, staged_storage_path, auto_render, wave_index, created_at, updated_at)
         VALUES ('user_a_uid', ?, 'batch_cloud_1', 'Cloud Restored Reel', 'Hook', 'Cloud Video', 25, 'Hello cloud reel.', 'Desc', '["ai"]',
                 'approved', 'ready', NULL, ?, 'reels/user_a_uid/cloud.mp4', 1, 0, ?, ?)`,
      )
      .run(channel.id, stagedUrl, now, now);
    const contentId = Number(draftInsert.lastInsertRowid);

    // 4. Verify /api/batches detects cloud-staged video as completed and includes staged_video_url
    const batchesRes = await fetch(srv.baseUrl + '/api/batches', {
      headers: { Authorization: 'Bearer token-user-a' },
    });
    assert.equal(batchesRes.status, 200);
    const batches = await batchesRes.json();
    const cloudBatch = batches.find((b: { batch_id: string }) => b.batch_id === 'batch_cloud_1');
    assert.ok(cloudBatch);
    assert.equal(cloudBatch.videos_completed, 1);
    assert.equal(cloudBatch.current_phase, 'completed');
    assert.equal(cloudBatch.items[0].staged_video_url, stagedUrl);

    // 5. Verify Instagram publish succeeds using staged_video_url with no local rendered_path
    const metaCalls: Array<{ url: string; body?: string }> = [];
    const mockFetch: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      metaCalls.push({ url, body: typeof init?.body === 'string' ? init.body : String(init?.body || '') });
      if (url.endsWith('/media')) {
        return new Response(JSON.stringify({ id: 'ig_container_123' }), { status: 200 });
      }
      if (url.includes('ig_container_123?fields=status_code')) {
        return new Response(JSON.stringify({ status_code: 'FINISHED' }), { status: 200 });
      }
      if (url.endsWith('/media_publish')) {
        return new Response(JSON.stringify({ id: 'ig_post_456' }), { status: 200 });
      }
      if (url.includes('ig_post_456?fields=permalink')) {
        return new Response(JSON.stringify({ permalink: 'https://www.instagram.com/reel/CLOUD123/' }), { status: 200 });
      }
      throw new Error(`Unexpected Meta URL: ${url}`);
    }) as typeof fetch;

    const pubRes = await publishToInstagramReel(
      db,
      'user_a_uid',
      contentId,
      { confirmLive: true, caption: 'Cloud upload caption' },
      mockFetch,
    );
    assert.equal(pubRes.uploaded, true);
    assert.equal(pubRes.media_id, 'ig_post_456');
    assert.ok(metaCalls.some((c) => c.url.endsWith('/media') && (c.body || '').includes(encodeURIComponent(stagedUrl))));
  } finally {
    setSchedulerPaused(false);
    config.defaultBucket = prevBucket;
    config.mediaStorageProvider = prevProvider;
    await srv.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Synchronized Relatable Multi-Scene Visuals & RIFF WAV Voiceover Normalization', async () => {
  setSchedulerPaused(true);
  const { db, tmpDir } = makeTempDb();
  const cleanupFiles: string[] = [];

  try {
    // 1. Verify ensureValidWavBuffer wraps raw PCM with valid RIFF/WAVE header & preserves existing RIFF
    const rawPcm = Buffer.alloc(4800);
    const wrappedWav = ensureValidWavBuffer(rawPcm);
    assert.equal(wrappedWav.subarray(0, 4).toString('ascii'), 'RIFF');
    assert.equal(wrappedWav.subarray(8, 12).toString('ascii'), 'WAVE');
    assert.equal(wrappedWav.length, 44 + rawPcm.length);
    assert.equal(ensureValidWavBuffer(wrappedWav), wrappedWav);

    // 2. Verify proportional caption/scene timing & relatable search query extraction
    const segments = extractCaptionSegments({
      duration: 15,
      title: 'Quantum Chips',
      suggestedScenes: [
        {
          timestamp_range: '0-5s',
          visual_cue: 'Quantum microprocessor close-up in lab',
          narration_line: 'Quantum chips solve massive calculations in seconds.',
          image_search_query: 'quantum computer chip',
          visual_motif: 'tech',
        },
        {
          timestamp_range: '5-10s',
          visual_cue: 'Engineers inspecting cryogenic cooling tower',
          narration_line: 'Engineers cool these processors near absolute zero inside gold dilution refrigerators.',
          image_search_query: 'cryogenic computer lab',
          visual_motif: 'science',
        },
        {
          timestamp_range: '10-15s',
          visual_cue: 'Global cloud data center racks glowing',
          narration_line: 'Follow for daily deep tech explainers!',
          image_search_query: 'cloud data center',
          visual_motif: 'tech',
        },
      ],
    });
    assert.equal(segments.length, 3);
    assert.equal(segments[0].start, 0);
    assert.equal(segments[2].end, 15);
    assert.ok(segments[1].end - segments[1].start > segments[2].end - segments[2].start);
    assert.equal(buildSceneSearchQuery(segments[0], 'Quantum Computing'), 'quantum computer chip');

    // 3. Generate valid sample PNG bytes via Resvg for mocked Openverse photo fetch
    const samplePng = Buffer.from(
      new Resvg('<svg xmlns="http://www.w3.org/2000/svg" width="640" height="640"><rect width="640" height="640" fill="#1e3a8a"/><circle cx="320" cy="320" r="140" fill="#38bdf8"/></svg>')
        .render()
        .asPng(),
    );

    let photoQueries = 0;
    const mockVisualFetch: typeof fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('api.openverse.org/v1/images')) {
        photoQueries++;
        return new Response(
          JSON.stringify({
            results: [
              { url: `https://mock-photos.example.org/scene-${photoQueries}.png`, title: `Scene ${photoQueries}` },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('mock-photos.example.org/')) {
        return new Response(samplePng, { status: 200, headers: { 'content-type': 'image/png' } });
      }
      return new Response('{}', { status: 404 });
    }) as typeof fetch;

    const now = new Date().toISOString();
    const chIns = db
      .prepare("INSERT INTO channels (owner_uid, name, platform, niche_id, created_at, updated_at) VALUES ('user_a_uid', 'Visual Sync', 'youtube', 1, ?, ?)")
      .run(now, now);
    const channelId = Number(chIns.lastInsertRowid);
    const projIns = db
      .prepare(
        `INSERT INTO content_projects (owner_uid, channel_id, title, hook, topic, duration_seconds, script, description, hashtags_json, status, created_at, updated_at)
         VALUES ('user_a_uid', ?, 'Quantum Chips', 'Hook', 'Quantum Computing', 15, 'Full script', 'Desc', '["#tech"]', 'rendering', ?, ?)`,
      )
      .run(channelId, now, now);
    const contentId = Number(projIns.lastInsertRowid);
    const jobIns = db
      .prepare(
        `INSERT INTO publishing_jobs (owner_uid, channel_id, content_id, job_type, status, stage, progress, idempotency_key, created_at, updated_at)
         VALUES ('user_a_uid', ?, ?, 'render', 'running', 'ffmpeg_render', 10, 'k-visual-sync-1', ?, ?)`,
      )
      .run(channelId, contentId, now, now);
    const jobId = Number(jobIns.lastInsertRowid);

    const rendered = await runPersistentRenderJob(db, {
      jobId,
      ownerUid: 'user_a_uid',
      channelId,
      contentId,
      durationSeconds: 15,
      includeNarration: false,
      subtitleStyle: 'Bold',
      title: 'Quantum Chips',
      topic: 'Quantum Computing',
      suggestedScenes: [
        {
          timestamp_range: '0-5s',
          visual_cue: 'Quantum microprocessor close-up in lab',
          narration_line: 'Quantum chips solve massive calculations in seconds.',
          image_search_query: 'quantum computer chip',
          visual_motif: 'tech',
        },
        {
          timestamp_range: '5-10s',
          visual_cue: 'Cryogenic lab cooling tower',
          narration_line: 'Engineers cool processors near absolute zero.',
          image_search_query: 'cryogenic computer lab',
          visual_motif: 'science',
        },
        {
          timestamp_range: '10-15s',
          visual_cue: 'Cloud server racks glowing',
          narration_line: 'Follow for daily deep tech explainers!',
          image_search_query: 'cloud data center',
          visual_motif: 'tech',
        },
      ],
      fetchFn: mockVisualFetch,
      enableExternalPhotoSearch: true,
    });

    cleanupFiles.push(rendered.outputPath, rendered.subtitlePath);
    assert.equal(rendered.mode, 'ai_synthesized');
    assert.equal(rendered.sceneCount, 3);
    assert.equal(rendered.visualSources.length, 3);
    assert.ok(rendered.visualSources.includes('openverse_photo'));
    assert.ok(fs.existsSync(rendered.outputPath));
    assert.ok(fs.statSync(rendered.outputPath).size > 15000);
    const probed = await probeMediaDuration(rendered.outputPath);
    assert.ok(probed !== null && probed >= 14.0 && probed <= 16.5, `Expected ~15s MP4 duration, got ${probed}`);

    const srtContent = fs.readFileSync(rendered.subtitlePath, 'utf8');
    assert.ok(srtContent.includes('Quantum chips solve massive calculations'));
    assert.ok(srtContent.includes('Follow for daily deep tech explainers!'));
  } finally {
    for (const f of cleanupFiles) {
      fs.rmSync(f, { force: true });
    }
    setSchedulerPaused(false);
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Free-Tier AI Channel Automation Agent: policy control, tool plan execution, draft creation & render queueing', async () => {
  setSchedulerPaused(true);
  const { db, tmpDir } = makeTempDb();

  // Spin up local HTTP mock Ollama server to exercise real Ollama agent planner + draft creation loop
  let ollamaCallCount = 0;
  const mockOllamaServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => {
      body += c.toString('utf8');
    });
    req.on('end', () => {
      if (req.url === '/api/tags') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ models: [{ name: 'llama3.2:latest' }] }));
        return;
      }
      if (req.url === '/api/chat') {
        ollamaCallCount++;
        const parsed = JSON.parse(body || '{}');
        const userText = String(parsed?.messages?.[1]?.content || '');
        if (userText.includes('"actions"')) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              message: {
                content: JSON.stringify({
                  summary: 'Audited channel, tuned strategy, drafted 1 voiceover script, and queued render.',
                  actions: [
                    { tool: 'optimize_channel_strategy', args: { tone: 'Sharp & energetic', posts_per_day: 2 } },
                    { tool: 'create_viral_video_drafts', args: { count: 1, angle: 'Developer workflow boost', cta: 'Subscribe now!' } },
                    { tool: 'queue_voice_and_visual_renders', args: { include_narration: true } },
                    { tool: 'approve_verified_drafts', args: {} },
                  ],
                }),
              },
            }),
          );
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            message: {
              content: JSON.stringify({
                title: 'AI Agent Workflow Breakthrough',
                hook: 'This free-tier AI agent runs your whole channel pipeline!',
                script: 'Step one audits trends. Step two composes synced scene visuals and voiceover.',
                description: 'How an autonomous AI channel agent plans and renders Shorts.',
                hashtags: ['#ai', '#automation', '#shorts'],
                suggested_scenes: [
                  {
                    timestamp_range: '0-8s',
                    visual_cue: 'Developer coding dashboard with dark neon charts',
                    narration_line: 'This free-tier AI agent runs your whole channel pipeline!',
                    image_search_query: 'software developer coding screen',
                    visual_motif: 'tech',
                  },
                  {
                    timestamp_range: '8-20s',
                    visual_cue: 'Studio microphone & video timeline waveform',
                    narration_line: 'It matches synchronous scene images with natural spoken narration.',
                    image_search_query: 'podcast microphone studio',
                    visual_motif: 'media',
                  },
                ],
                sourced_facts: [{ fact: 'Verified local news source', source_url: 'https://example.com/ai-news' }],
                claims_to_check: [],
                cited_source_urls: ['https://example.com/ai-news'],
                creative_suggestions: ['Pin comment asking viewers what topic to automate next'],
              }),
            },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise<void>((resolve) => mockOllamaServer.listen(0, '127.0.0.1', resolve));
  const ollamaPort = (mockOllamaServer.address() as { port: number }).port;
  const mockOllamaUrl = `http://127.0.0.1:${ollamaPort}`;

  const srv = await startTestServer(db);
  try {
    // 1. Configure User A to Ollama free local endpoint pointing to mock server
    const settingsRes = await fetch(srv.baseUrl + '/api/settings', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({
        llm_provider: 'ollama',
        ollama_url: mockOllamaUrl,
        ollama_model: 'llama3.2',
      }),
    });
    assert.equal(settingsRes.status, 200);

    // 2. Create User A channel + verified trend
    const chRes = await fetch(srv.baseUrl + '/api/channels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({ name: 'Agent Automated Channel', platform: 'youtube', niche_id: 1 }),
    });
    assert.equal(chRes.status, 201);
    const channel = await chRes.json();

    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO trends (owner_uid, niche_id, channel_id, topic, source_title, source_url, publisher, published_at, fetched_at, verified, review_status, summary)
       VALUES ('user_a_uid', 1, ?, 'Autonomous Coding Agents', 'AI Agents Automate Creator Workflows', 'https://example.com/ai-news', 'TechFeed', ?, ?, 1, 'approved', 'Verified trend summary')`,
    ).run(channel.id, now, now);

    // 3. Configure channel autonomy policy & confirm tenant isolation
    const policyRes = await fetch(`${srv.baseUrl}/api/channels/${channel.id}/agent-policy`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({
        agent_enabled: true,
        agent_auto_approve: true,
        agent_goal: 'Keep voiceover Shorts stocked every day',
      }),
    });
    assert.equal(policyRes.status, 200);
    const updatedPolicy = await policyRes.json();
    assert.equal(updatedPolicy.agent_enabled, true);
    assert.equal(updatedPolicy.agent_auto_approve, true);

    const policyForbidden = await fetch(`${srv.baseUrl}/api/channels/${channel.id}/agent-policy`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-b' },
      body: JSON.stringify({ agent_enabled: false }),
    });
    assert.equal(policyForbidden.status, 404);

    // 4. Launch AI Channel Agent
    const runRes = await fetch(srv.baseUrl + '/api/agent/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({ channel_id: channel.id, allow_auto_approve: true }),
    });
    assert.equal(runRes.status, 200);
    const runResult = await runRes.json();
    assert.equal(runResult.status, 'completed');
    assert.equal(runResult.provider, 'ollama');
    assert.ok(ollamaCallCount >= 2);
    assert.ok(runResult.steps.some((s: { tool: string }) => s.tool === 'audit_channel_state'));
    assert.ok(runResult.steps.some((s: { tool: string }) => s.tool === 'create_viral_video_drafts'));
    assert.ok(runResult.steps.some((s: { tool: string }) => s.tool === 'queue_voice_and_visual_renders'));

    // 5. Verify draft created, approved (since claims=0 & verified source), render job queued, strategy updated, and agent_runs tenant-isolated
    const draftsA = await (await fetch(srv.baseUrl + '/api/content', { headers: { Authorization: 'Bearer token-user-a' } })).json();
    assert.equal(draftsA.length, 1);
    assert.equal(draftsA[0].title, 'AI Agent Workflow Breakthrough');
    assert.equal(draftsA[0].include_narration, 1);
    assert.equal(draftsA[0].approval_status, 'approved');
    assert.ok(Array.isArray(draftsA[0].suggested_scenes) && draftsA[0].suggested_scenes.length === 2);

    const jobsA = await (await fetch(srv.baseUrl + '/api/jobs', { headers: { Authorization: 'Bearer token-user-a' } })).json();
    assert.ok(jobsA.some((j: { job_type: string; content_id: number }) => j.job_type === 'render' && j.content_id === draftsA[0].id));

    const runsA = await (await fetch(srv.baseUrl + '/api/agent/runs', { headers: { Authorization: 'Bearer token-user-a' } })).json();
    assert.equal(runsA.length, 1);
    assert.equal(runsA[0].status, 'completed');

    const runsB = await (await fetch(srv.baseUrl + '/api/agent/runs', { headers: { Authorization: 'Bearer token-user-b' } })).json();
    assert.equal(runsB.length, 0);
  } finally {
    setSchedulerPaused(false);
    await srv.close();
    await new Promise<void>((resolve) => mockOllamaServer.close(() => resolve()));
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Live AI Manager Chat: persists conversation, reads live YouTube analytics, executes live publish, and isolates per-user chat', async () => {
  setSchedulerPaused(true);
  const { db, tmpDir } = makeTempDb();
  const safeExportDir = path.join(EXPORTS_DIR, 'user_a_uid', 'live-agent-chat-ch');
  fs.mkdirSync(safeExportDir, { recursive: true });
  const mp4File = path.join(safeExportDir, 'ready-video.mp4');
  fs.writeFileSync(mp4File, Buffer.from('mock-mp4-video-bytes-live-chat'));

  const mockOllamaServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => {
      body += c.toString('utf8');
    });
    req.on('end', () => {
      if (req.url === '/api/tags') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ models: [{ name: 'llama3.2:latest' }] }));
        return;
      }
      if (req.url === '/api/chat') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            message: {
              content: JSON.stringify({
                reply: 'I checked your live YouTube analytics (12,400 views) and uploaded your ready video right now.',
                actions: [
                  { tool: 'fetch_live_analytics', args: { days: 28 } },
                  { tool: 'publish_or_schedule_by_analytics', args: { max_items: 1, mode: 'publish_now', privacy_status: 'private' } },
                ],
              }),
            },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise<void>((resolve) => mockOllamaServer.listen(0, '127.0.0.1', resolve));
  const ollamaPort = (mockOllamaServer.address() as { port: number }).port;
  const mockOllamaUrl = `http://127.0.0.1:${ollamaPort}`;

  const mockYtFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.startsWith('https://www.googleapis.com/youtube/v3/channels')) {
      return new Response(
        JSON.stringify({
          items: [{ statistics: { viewCount: '12400', subscriberCount: '840', videoCount: '14' } }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url.startsWith('https://youtubeanalytics.googleapis.com/v2/reports')) {
      return new Response(
        JSON.stringify({ rows: [[3200, 4800, 290, 45]] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url.includes('uploadType=resumable')) {
      assert.equal(init?.method, 'POST');
      return new Response(null, {
        status: 200,
        headers: { location: 'https://upload.youtube.mock/session/live-agent-99' },
      });
    }
    if (url === 'https://upload.youtube.mock/session/live-agent-99') {
      assert.equal(init?.method, 'PUT');
      return new Response(JSON.stringify({ id: 'ytAgentLive99' }), { status: 200 });
    }
    throw new Error(`Unexpected fetch URL in live chat test: ${url}`);
  };

  const srv = await startTestServer(db, mockYtFetch);
  try {
    // 1. User A switches to Ollama + live publish mode (simulation_mode = false)
    const setRes = await fetch(srv.baseUrl + '/api/settings', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({
        llm_provider: 'ollama',
        ollama_url: mockOllamaUrl,
        ollama_model: 'llama3.2',
        simulation_mode: false,
      }),
    });
    assert.equal(setRes.status, 200);

    // 2. Create User A YouTube channel, connect mocked OAuth token, and seed ready approved MP4 video
    const chRes = await fetch(srv.baseUrl + '/api/channels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({ name: 'Live AI YouTube', platform: 'youtube', niche_id: 1 }),
    });
    assert.equal(chRes.status, 201);
    const channel = await chRes.json();

    const now = new Date().toISOString();
    const enc = encryptJson({ access_token: 'yt-live-token', obtained_at: now });
    db.prepare(
      `UPDATE platform_accounts
       SET connected = 1, account_id = 'UC_LIVE', account_label = 'Live AI YouTube',
           granted_scopes = 'https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/yt-analytics.readonly',
           token_ciphertext = ?, updated_at = ?
       WHERE channel_id = ? AND owner_uid = 'user_a_uid'`,
    ).run(enc, now, channel.id);

    const draftIns = db
      .prepare(
        `INSERT INTO content_projects (owner_uid, channel_id, title, hook, topic, script, description, hashtags_json, approval_status, rendered_path, status, created_at, updated_at)
         VALUES ('user_a_uid', ?, 'Analytics Driven Short', 'Hook', 'AI', 'Spoken script body', 'Video desc', '["#ai"]', 'approved', ?, 'ready', ?, ?)`,
      )
      .run(channel.id, mp4File, now, now);
    const draftId = Number(draftIns.lastInsertRowid);

    // 3. Send live command to AI Manager
    const chatRes = await fetch(srv.baseUrl + '/api/agent/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({
        channel_id: channel.id,
        message: 'Check my analytics and publish my ready video right now',
        speak_reply: false,
        allow_live_publish: true,
      }),
    });
    assert.equal(chatRes.status, 200);
    const chatJson = await chatRes.json();
    assert.ok(chatJson.reply.includes('12,400'));
    assert.equal(chatJson.analytics.total_channel_views, 12400);
    assert.equal(chatJson.analytics.period_views, 3200);
    assert.ok(chatJson.steps.some((s: { tool: string }) => s.tool === 'fetch_live_analytics'));
    assert.ok(chatJson.steps.some((s: { tool: string }) => s.tool === 'publish_or_schedule_by_analytics'));

    // 4. Confirm YouTube video was published via mocked endpoint & recorded
    const publishedA = await (await fetch(srv.baseUrl + '/api/published', { headers: { Authorization: 'Bearer token-user-a' } })).json();
    assert.equal(publishedA.length, 1);
    assert.equal(publishedA[0].content_id, draftId);
    assert.equal(publishedA[0].platform_post_id, 'ytAgentLive99');

    // 5. Confirm persisted chat history for User A and complete isolation for User B
    const histA = await (await fetch(`${srv.baseUrl}/api/agent/chat?channel_id=${channel.id}`, {
      headers: { Authorization: 'Bearer token-user-a' },
    })).json();
    assert.equal(histA.length, 2);
    assert.equal(histA[0].role, 'user');
    assert.equal(histA[1].role, 'agent');

    const histB = await (await fetch(`${srv.baseUrl}/api/agent/chat?channel_id=${channel.id}`, {
      headers: { Authorization: 'Bearer token-user-b' },
    })).json();
    assert.equal(histB.length, 0);

    const chatForbiddenB = await fetch(srv.baseUrl + '/api/agent/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-b' },
      body: JSON.stringify({ channel_id: channel.id, message: 'Hijack channel' }),
    });
    assert.equal(chatForbiddenB.status, 404);

    // 6. User A can clear chat history cleanly
    const delRes = await fetch(`${srv.baseUrl}/api/agent/chat?channel_id=${channel.id}`, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer token-user-a' },
    });
    assert.equal(delRes.status, 200);
    assert.equal((await delRes.json()).cleared, 2);
  } finally {
    setSchedulerPaused(false);
    await srv.close();
    await new Promise<void>((resolve) => mockOllamaServer.close(() => resolve()));
    fs.rmSync(mp4File, { force: true });
    fs.rmSync(safeExportDir, { recursive: true, force: true });
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Voice Transcription & Spoken Reply Safety: validates audio payload, MIME allowlist, and missing API key gracefully', async () => {
  const { db, tmpDir } = makeTempDb();
  const srv = await startTestServer(db);
  const origKey = config.geminiApiKey;
  try {
    // 1. Missing audio returns 400
    const missingRes = await fetch(srv.baseUrl + '/api/agent/transcribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({}),
    });
    assert.equal(missingRes.status, 400);

    // 2. Unsupported mime type is rejected cleanly when Gemini key present
    config.geminiApiKey = 'test-fake-key';
    const badMimeForm = new FormData();
    badMimeForm.append('file', new Blob([Buffer.from('not-audio')], { type: 'application/x-msdownload' }), 'bad.exe');
    const badMimeRes = await fetch(srv.baseUrl + '/api/agent/transcribe', {
      method: 'POST',
      headers: { Authorization: 'Bearer token-user-a' },
      body: badMimeForm,
    });
    assert.equal(badMimeRes.status, 415);

    // 3. When Gemini key is unset, /api/agent/transcribe responds 422 instructing browser fallback & synthesizeShortVoiceReply returns null
    config.geminiApiKey = '';
    const noKeyRes = await fetch(srv.baseUrl + '/api/agent/transcribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({
        audio_base64: Buffer.from('RIFF\x00\x00\x00\x00WAVEfmt ').toString('base64'),
        mime_type: 'audio/wav',
      }),
    });
    assert.equal(noKeyRes.status, 422);

    const ttsFallback = await synthesizeShortVoiceReply('Hello creator!', 'Kore');
    assert.equal(ttsFallback, null);
  } finally {
    config.geminiApiKey = origKey;
    await srv.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Admin Portal: first-run bootstrap, scrypt logins, strict RBAC, client CRUD, suspension, & session revocation', async () => {
  const { db, tmpDir } = makeTempDb();
  const srv = await startTestServer(db);
  const prevAdminEmail = config.adminEmail;
  const prevAdminPass = config.adminPasscode;
  config.adminEmail = '';
  config.adminPasscode = '';

  try {
    // 1. Bootstrap status reports needs_setup: true initially
    const statusBefore = await (await fetch(srv.baseUrl + '/api/admin/bootstrap-status')).json();
    assert.equal(statusBefore.needs_setup, true);
    assert.equal(statusBefore.has_db_admin, false);

    // 2. Non-admin Firebase user is blocked from all /api/admin/* endpoints (403)
    const userBlocked = await fetch(srv.baseUrl + '/api/admin/accounts', {
      headers: { Authorization: 'Bearer token-user-a' },
    });
    assert.equal(userBlocked.status, 403);

    const createBlocked = await fetch(srv.baseUrl + '/api/admin/accounts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({ display_name: 'Bad', email: 'bad@test.com', password: 'StrongPassword1' }),
    });
    assert.equal(createBlocked.status, 403);

    // 3. First-time Admin bootstrap claims admin@contentos.in with scrypt-hashed password (no plaintext stored)
    const bootRes = await fetch(srv.baseUrl + '/api/admin/bootstrap', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        display_name: 'ContentOS Admin',
        email: 'admin@contentos.in',
        password: 'AdminPass_Test_123',
        confirm_password: 'AdminPass_Test_123',
      }),
    });
    assert.equal(bootRes.status, 201);
    const bootJson = await bootRes.json();
    assert.ok(bootJson.token.startsWith('sts1.'));
    assert.equal(bootJson.user.is_admin, true);
    assert.equal(bootJson.user.email, 'admin@contentos.in');

    const credRow = db.prepare('SELECT email, password_hash FROM admin_credentials WHERE id = 1').get() as {
      email: string;
      password_hash: string;
    };
    assert.equal(credRow.email, 'admin@contentos.in');
    assert.ok(credRow.password_hash.startsWith('scrypt$'));
    assert.ok(!credRow.password_hash.includes('AdminPass_Test_123'));

    // Second bootstrap attempt is rejected (409)
    const secondBoot = await fetch(srv.baseUrl + '/api/admin/bootstrap', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'hijack@contentos.in',
        password: 'HijackPassword1',
        confirm_password: 'HijackPassword1',
      }),
    });
    assert.equal(secondBoot.status, 409);

    // 4. Admin login rejects bad password (401) and accepts valid password (200)
    const badLogin = await fetch(srv.baseUrl + '/api/auth/admin-login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin@contentos.in', password: 'WrongPassword1' }),
    });
    assert.equal(badLogin.status, 401);

    const goodAdminLogin = await fetch(srv.baseUrl + '/api/auth/admin-login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin@contentos.in', password: 'AdminPass_Test_123' }),
    });
    assert.equal(goodAdminLogin.status, 200);
    const adminSession = await goodAdminLogin.json();
    assert.ok(adminSession.token.startsWith('sts1.'));

    // 5. Admin creates a client account with login credentials & client details
    const createClientRes = await fetch(srv.baseUrl + '/api/admin/accounts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminSession.token}` },
      body: JSON.stringify({
        display_name: 'Client Studio One',
        email: 'client1@agency.com',
        password: 'ClientPass_Init_99',
        role: 'creator',
        company: 'Agency Media Pvt',
        phone: '+91 9876543210',
        notes: 'YouTube Shorts retainer',
        active: true,
      }),
    });
    assert.equal(createClientRes.status, 201);
    const createdClient = await createClientRes.json();
    assert.equal(createdClient.email, 'client1@agency.com');
    assert.equal(createdClient.company, 'Agency Media Pvt');
    assert.equal(createdClient.has_password_login, true);
    assert.equal((createdClient as { password_hash?: unknown }).password_hash, undefined);

    // 6. Client signs in with created email & password, gets isolated workspace, and cannot hit admin routes
    const clientLoginRes = await fetch(srv.baseUrl + '/api/auth/client-login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'client1@agency.com', password: 'ClientPass_Init_99' }),
    });
    assert.equal(clientLoginRes.status, 200);
    const clientAuth = await clientLoginRes.json();
    assert.equal(clientAuth.user.is_admin, false);
    assert.equal(clientAuth.user.role, 'creator');

    const clientChannels = await fetch(srv.baseUrl + '/api/channels', {
      headers: { Authorization: `Bearer ${clientAuth.token}` },
    });
    assert.equal(clientChannels.status, 200);
    assert.deepEqual(await clientChannels.json(), []);

    const clientAdminDenied = await fetch(srv.baseUrl + '/api/admin/overview', {
      headers: { Authorization: `Bearer ${clientAuth.token}` },
    });
    assert.equal(clientAdminDenied.status, 403);

    // 7. Admin resets client password -> old client Bearer token is revoked (401) & new password succeeds
    const resetRes = await fetch(`${srv.baseUrl}/api/admin/accounts/${createdClient.uid}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminSession.token}` },
      body: JSON.stringify({
        company: 'Updated Media Group',
        new_password: 'ClientPass_Rotated_2026',
      }),
    });
    assert.equal(resetRes.status, 200);
    assert.equal((await resetRes.json()).company, 'Updated Media Group');

    const revokedClientTokenTry = await fetch(srv.baseUrl + '/api/channels', {
      headers: { Authorization: `Bearer ${clientAuth.token}` },
    });
    assert.equal(revokedClientTokenTry.status, 401);

    const newClientLogin = await fetch(srv.baseUrl + '/api/auth/client-login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'client1@agency.com', password: 'ClientPass_Rotated_2026' }),
    });
    assert.equal(newClientLogin.status, 200);
    const freshClientAuth = await newClientLogin.json();

    // 8. Admin suspends client -> both active session and fresh logins receive 403
    const suspendRes = await fetch(`${srv.baseUrl}/api/admin/accounts/${createdClient.uid}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminSession.token}` },
      body: JSON.stringify({ active: false }),
    });
    assert.equal(suspendRes.status, 200);
    assert.equal((await suspendRes.json()).active, false);

    const suspendedSessionTry = await fetch(srv.baseUrl + '/api/channels', {
      headers: { Authorization: `Bearer ${freshClientAuth.token}` },
    });
    assert.ok([401, 403].includes(suspendedSessionTry.status));

    const suspendedLoginTry = await fetch(srv.baseUrl + '/api/auth/client-login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'client1@agency.com', password: 'ClientPass_Rotated_2026' }),
    });
    assert.equal(suspendedLoginTry.status, 403);

    // 9. Admin rotates admin password and receives fresh session token, then deletes client cleanly
    const rotateAdmin = await fetch(srv.baseUrl + '/api/admin/credentials', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminSession.token}` },
      body: JSON.stringify({
        email: 'admin@contentos.in',
        current_password: 'AdminPass_Test_123',
        new_password: 'AdminPass_Rotated_456',
      }),
    });
    assert.equal(rotateAdmin.status, 200);
    const rotatedJson = await rotateAdmin.json();
    assert.ok(rotatedJson.token?.startsWith('sts1.'));

    const delClient = await fetch(`${srv.baseUrl}/api/admin/accounts/${createdClient.uid}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${rotatedJson.token}` },
    });
    assert.equal(delClient.status, 200);
    assert.equal((await delClient.json()).deleted, true);

    const accountsAfterDel = await (
      await fetch(srv.baseUrl + '/api/admin/accounts', {
        headers: { Authorization: `Bearer ${rotatedJson.token}` },
      })
    ).json();
    assert.ok(!accountsAfterDel.some((a: { uid: string }) => a.uid === createdClient.uid));
  } finally {
    config.adminEmail = prevAdminEmail;
    config.adminPasscode = prevAdminPass;
    await srv.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Main Admin Analytics (OAuth & Usage Breakdown), Fresh-Channel Reset Flow, and Dynamic Campaign Video Format', async () => {
  setSchedulerPaused(true);
  const { db, tmpDir } = makeTempDb();
  const srv = await startTestServer(db);
  const prevAdminEmail = config.adminEmail;
  const prevAdminPass = config.adminPasscode;
  const prevGeminiKey = config.geminiApiKey;
  const prevGeminiModel = config.geminiModel;
  config.adminEmail = '';
  config.adminPasscode = '';
  config.geminiApiKey = '';
  config.geminiModel = '';
  const cleanupFiles: string[] = [];

  try {
    // 1. Bootstrap Admin
    const bootRes = await fetch(srv.baseUrl + '/api/admin/bootstrap', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        display_name: 'Main Admin',
        email: 'admin@contentos.in',
        password: 'MainAdmin_Pass_99',
        confirm_password: 'MainAdmin_Pass_99',
      }),
    });
    assert.equal(bootRes.status, 201);
    const { token: adminToken } = await bootRes.json();

    // 2. Authenticate Alice (Google OAuth) & Bob (Email/Password), plus create 1 Admin client account
    await fetch(srv.baseUrl + '/api/auth/me', { headers: { Authorization: 'Bearer token-user-a' } });
    await fetch(srv.baseUrl + '/api/auth/me', { headers: { Authorization: 'Bearer token-user-b' } });

    const adminCreateRes = await fetch(srv.baseUrl + '/api/admin/accounts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        display_name: 'Managed Client',
        email: 'managed@client.io',
        password: 'ClientPass_Test_99',
        role: 'user',
      }),
    });
    assert.equal(adminCreateRes.status, 201);

    // 3. Create YouTube channel for Alice + mark OAuth connected, then render a dynamic campaign-wise video
    const chRes = await fetch(srv.baseUrl + '/api/channels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({
        name: 'Alice Tech News',
        platform: 'youtube',
        niche_id: 1,
        content_kind: 'News Breakdown',
      }),
    });
    assert.equal(chRes.status, 201);
    const channel = await chRes.json();

    const now = new Date().toISOString();
    const tokenCipher = encryptJson({ access_token: 'yt-oauth-tok', obtained_at: now });
    db.prepare(
      `UPDATE platform_accounts
       SET connected = 1, account_id = 'UC_ALICE', account_label = 'Alice Tech News', token_ciphertext = ?, updated_at = ?
       WHERE channel_id = ? AND owner_uid = 'user_a_uid'`,
    ).run(tokenCipher, now, channel.id);

    const projIns = db
      .prepare(
        `INSERT INTO content_projects (owner_uid, channel_id, title, hook, topic, duration_seconds, script, description, hashtags_json, status, created_at, updated_at)
         VALUES ('user_a_uid', ?, 'Dynamic Campaign Test', 'Breaking update', 'Tech News', 6, 'First scene. Second scene.', 'Desc', '["#news"]', 'rendering', ?, ?)`,
      )
      .run(channel.id, now, now);
    const contentId = Number(projIns.lastInsertRowid);
    const jobIns = db
      .prepare(
        `INSERT INTO publishing_jobs (owner_uid, channel_id, content_id, job_type, status, stage, progress, idempotency_key, created_at, updated_at)
         VALUES ('user_a_uid', ?, ?, 'render', 'running', 'ffmpeg_render', 10, 'k-dyn-render-1', ?, ?)`,
      )
      .run(channel.id, contentId, now, now);
    const jobId = Number(jobIns.lastInsertRowid);

    // Write a tiny valid RIFF WAV voiceover so showwaves + asplit + zoompan + xfade all execute end-to-end
    const sampleRate = 24000;
    const pcmSamples = Buffer.alloc(sampleRate * 2 * 2); // 2s mono 16-bit PCM
    for (let i = 0; i < sampleRate * 2; i++) {
      pcmSamples.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 220 * i) / sampleRate) * 6000), i * 2);
    }
    const wavPath = path.join(tmpDir, 'voice.wav');
    fs.writeFileSync(wavPath, ensureValidWavBuffer(pcmSamples));
    cleanupFiles.push(wavPath);

    const rendered = await runPersistentRenderJob(db, {
      jobId,
      ownerUid: 'user_a_uid',
      channelId: channel.id,
      contentId,
      durationSeconds: 6,
      includeNarration: true,
      pregeneratedNarrationPath: wavPath,
      subtitleStyle: 'Bold',
      campaignStyle: 'News Breakdown',
      title: 'Dynamic Campaign Test',
      topic: 'Tech News',
      suggestedScenes: [
        { timestamp_range: '0-3s', visual_cue: 'Studio news ticker', narration_line: 'Scene one breaking headline.', visual_motif: 'news' },
        { timestamp_range: '3-6s', visual_cue: 'World data globe', narration_line: 'Scene two deep analysis.', visual_motif: 'tech' },
      ],
      enableExternalPhotoSearch: false,
    });
    cleanupFiles.push(rendered.outputPath, rendered.subtitlePath);
    assert.ok(fs.existsSync(rendered.outputPath));
    const probed = await probeMediaDuration(rendered.outputPath);
    assert.ok(probed !== null && probed >= 5.0 && probed <= 7.0, `Expected ~6s dynamic MP4, got ${probed}`);

    db.prepare('UPDATE content_projects SET rendered_path = ?, status = ? WHERE id = ?').run(rendered.outputPath, 'ready', contentId);

    // 4. Verify Main Admin overview + accounts directory track OAuth signups, email signups, active users, and connected OAuth channels
    const ov = await (
      await fetch(srv.baseUrl + '/api/admin/overview', { headers: { Authorization: `Bearer ${adminToken}` } })
    ).json();
    assert.equal(ov.total_accounts, 4); // admin + Alice + Bob + Managed Client
    assert.equal(ov.oauth_signups, 1); // Alice (google.com)
    assert.equal(ov.email_signups, 1); // Bob (password)
    assert.equal(ov.admin_created_accounts, 1); // Managed Client
    assert.equal(ov.connected_oauth_channels, 1);
    assert.equal(ov.youtube_connected_count, 1);
    assert.equal(ov.instagram_connected_count, 0);
    assert.equal(ov.total_rendered_videos, 1);
    assert.ok(ov.active_last_24h >= 3);

    const accs = await (
      await fetch(srv.baseUrl + '/api/admin/accounts', { headers: { Authorization: `Bearer ${adminToken}` } })
    ).json();
    const aliceRow = accs.find((a: { uid: string }) => a.uid === 'user_a_uid');
    assert.equal(aliceRow.auth_provider, 'google.com');
    assert.deepEqual(aliceRow.oauth_platforms, ['youtube']);
    assert.equal(aliceRow.rendered_count, 1);

    // 5. Reset Alice's workspace creations for a fresh channel build -> blocks stale restore until cloud reset is confirmed
    const resetRes = await fetch(srv.baseUrl + '/api/workspace/reset', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({ include_channels: true }),
    });
    assert.equal(resetRes.status, 200);
    const resetJson = await resetRes.json();
    assert.equal(resetJson.reset, true);
    assert.equal(resetJson.deleted_drafts, 1);
    assert.equal(resetJson.deleted_channels, 1);
    assert.equal(resetJson.cloud_purge_pending, true);

    const settingsAfterReset = await (
      await fetch(srv.baseUrl + '/api/settings', { headers: { Authorization: 'Bearer token-user-a' } })
    ).json();
    assert.equal(settingsAfterReset.cloud_purge_pending, true);

    const staleRestore = await (
      await fetch(srv.baseUrl + '/api/workspace/restore', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
        body: JSON.stringify({
          channels: [{ id: 'ch_old', name: 'Old Channel', platform: 'youtube', nicheName: 'Technology' }],
        }),
      })
    ).json();
    assert.equal(staleRestore.skipped_pending_reset, true);
    assert.equal(staleRestore.restored_channels, 0);

    const confirmRes = await fetch(srv.baseUrl + '/api/workspace/confirm-cloud-reset', {
      method: 'POST',
      headers: { Authorization: 'Bearer token-user-a' },
    });
    assert.equal(confirmRes.status, 200);
    assert.equal((await confirmRes.json()).cleared, true);

    const settingsConfirmed = await (
      await fetch(srv.baseUrl + '/api/settings', { headers: { Authorization: 'Bearer token-user-a' } })
    ).json();
    assert.equal(settingsConfirmed.cloud_purge_pending, false);
  } finally {
    for (const f of cleanupFiles) {
      fs.rmSync(f, { force: true });
    }
    setSchedulerPaused(false);
    config.adminEmail = prevAdminEmail;
    config.adminPasscode = prevAdminPass;
    config.geminiApiKey = prevGeminiKey;
    config.geminiModel = prevGeminiModel;
    await srv.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Ollama URL Normalization, Cloudflare Error 1033 Diagnostics, /api/ai/ollama/test, & Agent JSON Plan', async () => {
  const { db, tmpDir } = makeTempDb();
  const srv = await startTestServer(db);
  const origFetch = globalThis.fetch;

  try {
    // 1. URL normalization strips /api/tags or /v1 and auto-prepends scheme safely
    assert.equal(
      validateOllamaUrl('my-tunnel.trycloudflare.com/api/tags'),
      'https://my-tunnel.trycloudflare.com',
    );
    assert.equal(
      validateOllamaUrl('localhost:11434/v1/chat/completions'),
      'http://localhost:11434',
    );
    assert.throws(() => validateOllamaUrl('http://169.254.169.254/latest/meta-data/'));

    // 2. Cloudflare HTTP 530 / Error 1033 HTML response surfaces clean diagnosis without raw HTML
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith(srv.baseUrl)) {
        return origFetch(input, init);
      }
      return new Response(
        '<!doctype html><html><head><title>Cloudflare Tunnel error | Error 1033</title></head><body><h1>Error 1033</h1></body></html>',
        { status: 530 },
      );
    }) as typeof fetch;

    const failTestRes = await origFetch(srv.baseUrl + '/api/ai/ollama/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({
        ollama_url: 'https://offline-tunnel.trycloudflare.com/api/tags',
        ollama_model: 'llama3.2',
      }),
    });
    assert.equal(failTestRes.status, 503);
    const failJson = await failTestRes.json();
    assert.equal(failJson.ok, false);
    assert.equal(failJson.code, 'OLLAMA_TUNNEL_OFFLINE');
    assert.equal(failJson.normalized_url, 'https://offline-tunnel.trycloudflare.com');
    assert.ok(failJson.detail.includes('Error 1033'));
    assert.ok(!failJson.detail.includes('<!doctype html>'));

    // 3. Reachable Ollama returns models, resolved_model, and normalized_url
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith(srv.baseUrl)) {
        return origFetch(input, init);
      }
      if (url === 'https://live-ollama.trycloudflare.com/api/tags') {
        return new Response(JSON.stringify({ models: [{ name: 'qwen2.5:7b' }] }), { status: 200 });
      }
      if (url === 'https://live-ollama.trycloudflare.com/api/chat') {
        return new Response(
          JSON.stringify({
            message: { content: JSON.stringify({ reply: 'All set!', actions: [] }) },
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    const okTestRes = await fetch(srv.baseUrl + '/api/ai/ollama/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({
        ollama_url: 'live-ollama.trycloudflare.com/api/tags',
        ollama_model: 'llama3.2',
      }),
    });
    assert.equal(okTestRes.status, 200);
    const okJson = await okTestRes.json();
    assert.equal(okJson.ok, true);
    assert.equal(okJson.normalized_url, 'https://live-ollama.trycloudflare.com');
    assert.equal(okJson.resolved_model, 'qwen2.5:7b');
    assert.equal(okJson.models.length, 1);

    // 4. OllamaProvider.generateJson resolves installed model & parses JSON plan cleanly
    const prov = new OllamaProvider('https://live-ollama.trycloudflare.com', 'llama3.2');
    const jsonOut = await prov.generateJson('System', 'User');
    assert.equal(jsonOut.model, 'qwen2.5:7b');
    assert.equal(jsonOut.data.reply, 'All set!');
  } finally {
    globalThis.fetch = origFetch;
    await srv.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Script & Scene Richness, Full Voiceover Sync, Scheduler Non-Starvation, & Independent Automation', async () => {
  setSchedulerPaused(false);
  const { db, tmpDir } = makeTempDb();
  const origFetch = globalThis.fetch;

  let chatRound = 0;
  const mockOllama = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => {
      body += c.toString('utf8');
    });
    req.on('end', () => {
      if (req.url === '/api/tags') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ models: [{ name: 'llama3.2:latest' }] }));
        return;
      }
      if (req.url === '/api/chat') {
        chatRound++;
        const parsed = JSON.parse(body || '{}');
        const userText = String(parsed?.messages?.[1]?.content || '');
        if (userText.includes('"actions"')) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              message: {
                content: JSON.stringify({
                  summary: 'Checked pipeline and queued renders.',
                  actions: [{ tool: 'audit_channel_state', args: {} }],
                }),
              },
            }),
          );
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        if (chatRound === 1) {
          // 1st pass intentionally thin (short script, empty creative_suggestions, duplicate 0-5s timestamps, heading narration_line)
          res.end(
            JSON.stringify({
              message: {
                content: JSON.stringify({
                  title: 'Thin Initial Draft',
                  hook: 'Did you hear this AI news?',
                  script: 'Tech firms announced a major factory upgrade this week for faster local AI inference.',
                  description: 'Short summary',
                  hashtags: ['#ai'],
                  suggested_scenes: [
                    { timestamp_range: '0-5s', visual_cue: 'Office', narration_line: 'Intro Headline', image_search_query: 'tech office', visual_motif: 'tech' },
                    { timestamp_range: '0-5s', visual_cue: 'Factory', narration_line: 'Factory Update', image_search_query: 'server factory', visual_motif: 'tech' },
                  ],
                  claims_to_check: [],
                  cited_source_urls: [],
                  creative_suggestions: [],
                }),
              },
            }),
          );
          return;
        }
        // Expansion pass returns full rich 35s package
        res.end(
          JSON.stringify({
            message: {
              content: JSON.stringify({
                title: 'AI Factory Upgrade Changes Everything',
                hook: 'Why is every developer suddenly talking about local AI hardware this week?',
                script:
                  'Why is every developer suddenly talking about local AI hardware this week? Tech firms unveiled a next-generation assembly campus built specifically to cut inference latency in half. Engineers say moving compute closer to desktop workstations lowers cloud bills for small teams. Startups can now train and run private assistants without sending sensitive customer data overseas. Drop a comment on whether you run models locally or in the cloud, and subscribe for daily breakdowns.',
                description:
                  'A clear 35-second breakdown of the new local AI hardware factory upgrade, why inference speed and privacy matter for everyday builders, and what changes next for independent teams.',
                hashtags: ['#ai', '#technews', '#localai', '#developers', '#shorts'],
                suggested_scenes: [
                  {
                    timestamp_range: '0-8s',
                    visual_cue: 'Developer surprised looking at glowing benchmark charts',
                    narration_line: 'Why is every developer suddenly talking about local AI hardware this week?',
                    image_search_query: 'developer glowing computer screen',
                    visual_motif: 'tech',
                  },
                  {
                    timestamp_range: '8-17s',
                    visual_cue: 'Modern robotics hardware assembly facility',
                    narration_line: 'Tech firms unveiled a next-generation assembly campus built specifically to cut inference latency in half.',
                    image_search_query: 'modern semiconductor factory cleanroom',
                    visual_motif: 'tech',
                  },
                  {
                    timestamp_range: '17-26s',
                    visual_cue: 'Compact desktop GPU workstation running terminal code',
                    narration_line: 'Engineers say moving compute closer to desktop workstations lowers cloud bills for small teams.',
                    image_search_query: 'workstation computer gpu hardware',
                    visual_motif: 'data',
                  },
                  {
                    timestamp_range: '26-35s',
                    visual_cue: 'Creator studio desk with subscribe prompt overlay',
                    narration_line: 'Drop a comment on whether you run models locally or in the cloud, and subscribe for daily breakdowns.',
                    image_search_query: 'creator studio desk neon',
                    visual_motif: 'growth',
                  },
                ],
                claims_to_check: ['Verify exact latency percentage figure from primary press release'],
                cited_source_urls: [],
                creative_suggestions: [
                  'Pin a poll asking viewers their favorite local model.',
                  'Flash the 50% latency stat cleanly at 0:09.',
                  'Use high-contrast captions during the hardware close-up.',
                ],
              }),
            },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise<void>((resolve) => mockOllama.listen(0, '127.0.0.1', resolve));
  const mockOllamaUrl = `http://127.0.0.1:${(mockOllama.address() as { port: number }).port}`;

  try {
    // 1. Validate heading-only scenes + duplicate timestamps get repaired cleanly from script
    const normalized = validateStructuredDraftPayload(
      {
        title: 'AI Update',
        hook: 'Big update just dropped.',
        script:
          'First sentence explains what launched today. Second sentence covers the engineering team behind it. Third sentence shows what this means for creators. Fourth sentence invites viewers to subscribe.',
        description: '',
        hashtags: ['#ai'],
        suggested_scenes: [
          { timestamp_range: '0-5s', visual_cue: 'Chart', narration_line: 'Topic Overview', image_search_query: 'ai chart', visual_motif: 'data' },
          { timestamp_range: '0-5s', visual_cue: 'Lab', narration_line: 'Engineering Team', image_search_query: 'engineering lab', visual_motif: 'tech' },
          { timestamp_range: '0-5s', visual_cue: 'Studio', narration_line: 'Creator Impact', image_search_query: 'creator desk', visual_motif: 'media' },
        ],
        creative_suggestions: [],
      },
      'ollama',
      'llama3.2',
      undefined,
      35,
    );
    assert.equal(normalized.suggested_scenes[0].timestamp_range, '0-12s');
    assert.equal(normalized.suggested_scenes[2].timestamp_range, '23-35s');
    assert.ok(normalized.suggested_scenes[0].narration_line.includes('Big update'), 'Heading-only narration_line should be replaced by real script sentence');
    assert.ok(normalized.suggested_scenes[1].narration_line.length > 25);
    assert.ok(normalized.creative_suggestions.length >= 1);
    assert.ok(normalized.description.length > 30);

    // 2. Verify buildSpokenNarrationScript & extractCaptionSegments refuse 2-word headings when full script is richer
    const fullSpoken = buildSpokenNarrationScript({
      title: 'Test Title',
      hook: 'Did you know this tech shift is happening today?',
      scriptText: 'Companies are moving workloads fast. Engineers see huge gains across real deployments.',
      suggestedScenes: [
        { timestamp_range: '0-5s', visual_cue: 'A', narration_line: 'Tech Shift' },
        { timestamp_range: '0-5s', visual_cue: 'B', narration_line: 'Conclusion' },
      ],
    });
    assert.ok(fullSpoken.includes('Companies are moving workloads fast'), `Expected full script in TTS narration, got: ${fullSpoken}`);

    const richCaptions = extractCaptionSegments({
      duration: 30,
      title: 'Test Title',
      hook: 'Did you know this tech shift is happening today?',
      scriptText: 'Companies are moving workloads fast. Engineers see huge gains across real deployments.',
      suggestedScenes: [
        { timestamp_range: '0-5s', visual_cue: 'A', narration_line: 'Tech Shift' },
        { timestamp_range: '0-5s', visual_cue: 'B', narration_line: 'Conclusion' },
      ],
    });
    assert.ok(richCaptions.some((c) => c.main.includes('Companies are moving workloads fast')));
    assert.ok(!richCaptions.some((c) => c.main === 'Tech Shift'));

    // 3. Verify OllamaProvider automatically runs depth expansion when initial output is too short
    const ollama = new OllamaProvider(mockOllamaUrl, 'llama3.2:latest');
    const expanded = await ollama.generateDraft({
      platform: 'youtube',
      niche: 'Technology',
      topic: 'Local AI Factory Upgrade',
      language: 'English',
      audience: 'Developers',
      durationSeconds: 35,
      tone: 'Crisp and engaging',
      style: 'News Breakdown',
    });
    assert.equal(chatRound, 2, 'Expected automatic Ollama richness expansion pass');
    assert.ok(expanded.script.split(/\s+/).length >= 45);
    assert.equal(expanded.suggested_scenes.length, 4);
    assert.equal(expanded.creative_suggestions.length, 3);

    // 4. Verify Scheduler Non-Starvation + Auto-Approve & Auto-Publish Propagation
    const srv = await startTestServer(db);
    try {
      await fetch(srv.baseUrl + '/api/settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
        body: JSON.stringify({
          llm_provider: 'ollama',
          ollama_url: mockOllamaUrl,
          ollama_model: 'llama3.2:latest',
          automation_enabled: true,
          confirm_automation: true,
          simulation_mode: false,
        }),
      });

      // Pick a 1-minute UTC window 6 hours ago so it's strictly outside the publish window
      const outside = new Date(Date.now() - 6 * 3_600_000);
      const pad = (n: number) => String(n).padStart(2, '0');
      const winStart = `${pad(outside.getUTCHours())}:${pad(outside.getUTCMinutes())}`;
      const outsideEnd = new Date(outside.getTime() + 60_000);
      const winEnd = `${pad(outsideEnd.getUTCHours())}:${pad(outsideEnd.getUTCMinutes())}`;

      const chBlocked = await (
        await fetch(srv.baseUrl + '/api/channels', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
          body: JSON.stringify({
            name: 'Blocked Window Channel',
            platform: 'youtube',
            niche_id: 1,
            timezone: 'UTC',
            publish_window_start: winStart,
            publish_window_end: winEnd,
          }),
        })
      ).json();

      const chAuto = await (
        await fetch(srv.baseUrl + '/api/channels', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
          body: JSON.stringify({
            name: 'Full Auto Channel',
            platform: 'youtube',
            niche_id: 1,
            automation_mode: 'auto',
            agent_enabled: true,
            agent_auto_approve: true,
          }),
        })
      ).json();

      const now = new Date().toISOString();
      const pastIso = new Date(Date.now() - 120_000).toISOString();
      const blockedContentId = Number(
        db
          .prepare(
            `INSERT INTO content_projects (owner_uid, channel_id, title, hook, topic, script, description, hashtags_json, approval_status, status, rendered_path, created_at, updated_at)
             VALUES ('user_a_uid', ?, 'Blocked Ready', 'Hook', 'Topic', 'Script', 'Desc', '[]', 'approved', 'ready', '/tmp/fake.mp4', ?, ?)`,
          )
          .run(chBlocked.id, now, now).lastInsertRowid,
      );
      db.prepare(
        `INSERT INTO publishing_jobs (owner_uid, channel_id, content_id, job_type, status, stage, progress, scheduled_at, idempotency_key, created_at, updated_at)
         VALUES ('user_a_uid', ?, ?, 'publish_youtube', 'scheduled', 'awaiting_publish_window', 0, ?, 'k-blocked-win-1', ?, ?)`,
      ).run(chBlocked.id, blockedContentId, pastIso, now, now);

      const autoContentId = Number(
        db
          .prepare(
            `INSERT INTO content_projects (owner_uid, channel_id, title, hook, topic, duration_seconds, script, description, hashtags_json, approval_status, status, auto_render, auto_publish, created_at, updated_at)
             VALUES ('user_a_uid', ?, 'Queued Auto Gen', '', 'Local AI Agents', 35, '', '', '[]', 'pending_review', 'queued', 0, 1, ?, ?)`,
          )
          .run(chAuto.id, now, now).lastInsertRowid,
      );
      db.prepare(
        `INSERT INTO publishing_jobs (owner_uid, channel_id, content_id, job_type, status, stage, progress, scheduled_at, idempotency_key, created_at, updated_at)
         VALUES ('user_a_uid', ?, ?, 'generate', 'pending', 'queued', 0, ?, 'k-auto-gen-2', ?, ?)`,
      ).run(chAuto.id, autoContentId, pastIso, now, now);

      const processed = await processNextPendingJob(db);
      assert.equal(processed, true, 'Blocked publish job must not starve runnable generate job');
      const genUpdated = db
        .prepare('SELECT status, approval_status, auto_publish, script FROM content_projects WHERE id = ?')
        .get(autoContentId) as { status: string; approval_status: string; auto_publish: number; script: string };
      assert.equal(genUpdated.status, 'draft');
      assert.equal(genUpdated.approval_status, 'approved');
      assert.equal(genUpdated.auto_publish, 1);
      assert.ok(genUpdated.script.length > 40);

      // 5. Verify runDueChannelAgents proceeds on unrendered drafts even when upcomingReady >= 3 AND honors 15m failure cooldown
      for (let i = 0; i < 2; i++) {
        db.prepare(
          `INSERT INTO content_projects (owner_uid, channel_id, title, hook, topic, script, description, hashtags_json, approval_status, status, created_at, updated_at)
           VALUES ('user_a_uid', ?, ?, 'Hook', 'Topic', 'Script text here.', 'Desc', '[]', 'pending_review', 'draft', ?, ?)`,
        ).run(chAuto.id, `Unrendered Draft ${i}`, now, now);
      }

      // Mark blocked channel with agent_enabled=1 + recent failed autonomous run 2 minutes ago so it MUST be skipped by cooldown
      db.prepare('UPDATE channels SET agent_enabled = 1 WHERE id = ?').run(chBlocked.id);
      const twoMinAgo = new Date(Date.now() - 120_000).toISOString();
      db.prepare(
        `INSERT INTO agent_runs (owner_uid, channel_id, trigger_type, provider, model, goal, status, error, created_at, completed_at)
         VALUES ('user_a_uid', ?, 'autonomous', 'ollama', 'llama3.2:latest', 'Goal', 'failed', 'Timeout', ?, ?)`,
      ).run(chBlocked.id, twoMinAgo, twoMinAgo);

      const ranCount = await runDueChannelAgents(db);
      assert.equal(ranCount, 1, 'Expected chAuto to run (skipping chBlocked under 15m failure cooldown)');

      const queuedRenderJobs = db
        .prepare("SELECT COUNT(*) as c FROM publishing_jobs WHERE channel_id = ? AND job_type = 'render'")
        .get(chAuto.id) as { c: number };
      assert.ok(queuedRenderJobs.c >= 1, 'Autonomous run should follow through and queue render jobs for unrendered drafts');
    } finally {
      await srv.close();
    }
  } finally {
    globalThis.fetch = origFetch;
    setSchedulerPaused(false);
    await new Promise<void>((resolve) => mockOllama.close(() => resolve()));
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Regression: Scene synthesis, unclipped captions, graceful TTS render fallback, and autonomous follow-through without 6h lockout', async () => {
  // 1. validateStructuredDraftPayload synthesizes sequential scenes if omitted and preserves >150-char narration in extractCaptionSegments
  const synthesized = validateStructuredDraftPayload(
    {
      title: 'Deep Autonomous Production Pipeline',
      hook: 'Most creators stop after writing a two-line script, missing ninety percent of watch-time.',
      script:
        'First, build a crisp three-second hook that creates curiosity immediately. Second, deliver three concrete technical insights with real benchmark numbers instead of vague advice. Third, sync full spoken narration lines directly to scene transitions so captions never clip mid-sentence. Finally, invite viewers to share their own workflow in the comments.',
      description: '',
      hashtags: ['#creator', '#automation', '#shorts', '#workflow', '#video'],
      suggested_scenes: [],
    },
    'gemini',
    'gemini-2.5-flash',
    undefined,
    40,
  );
  assert.ok(synthesized.suggested_scenes.length >= 4, `Expected >=4 synthesized scenes, got ${synthesized.suggested_scenes.length}`);
  assert.ok(synthesized.description.length > 150);

  const longLine =
    'This complete spoken narration line intentionally exceeds one hundred and fifty characters so that burned subtitles and downloadable SRT caption files retain the entire explanation smoothly.';
  const segs = extractCaptionSegments({
    duration: 20,
    title: 'Long Caption Test',
    suggestedScenes: [{ timestamp_range: '0-20s', visual_cue: 'Studio desk', narration_line: longLine }],
  });
  assert.ok(segs[0].main.includes('entire explanation smoothly'), 'Captions must not be truncated at 150 chars');

  // 2. Render fallback when TTS provider fails, plus autonomous agent follow-through <6h after prior run & channel wakeup
  const { db, tmpDir } = makeTempDb();
  const cleanupFiles: string[] = [];
  const origFetch = globalThis.fetch;

  const mockOllama = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => {
      body += c.toString();
    });
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url === '/api/tags') {
        res.end(JSON.stringify({ models: [{ name: 'llama3.2:latest' }] }));
        return;
      }
      if (req.url === '/api/chat') {
        res.end(
          JSON.stringify({
            message: {
              content: JSON.stringify({
                summary: 'Approved ready video and kept autonomous pipeline moving.',
                actions: [],
              }),
            },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise<void>((resolve) => mockOllama.listen(0, '127.0.0.1', resolve));
  const mockOllamaUrl = `http://127.0.0.1:${(mockOllama.address() as { port: number }).port}`;

  try {
    let wakeupCount = 0;
    const verifier: TokenVerifier = async (token) => {
      if (token === 'token-user-a') {
        return { uid: 'user_a_uid', email: 'alice@example.com', emailVerified: true, name: 'Alice', authProvider: 'google.com' };
      }
      throw new Error('Invalid token');
    };
    const app = createStudioApp(db, {
      tokenVerifier: verifier,
      onAutomationWakeup: () => {
        wakeupCount++;
      },
    });
    const srv = http.createServer(app);
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;

    try {
      await fetch(baseUrl + '/api/settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
        body: JSON.stringify({
          llm_provider: 'ollama',
          ollama_url: mockOllamaUrl,
          ollama_model: 'llama3.2:latest',
          automation_enabled: true,
          confirm_automation: true,
          simulation_mode: false,
        }),
      });
      assert.ok(wakeupCount >= 1, 'Enabling automation_enabled should trigger onAutomationWakeup');

      const ch = await (
        await fetch(baseUrl + '/api/channels', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
          body: JSON.stringify({ name: 'Independent Auto Channel', platform: 'youtube', niche_id: 1 }),
        })
      ).json();

      const beforeWake = wakeupCount;
      const patchRes = await fetch(`${baseUrl}/api/channels/${ch.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
        body: JSON.stringify({
          agent_enabled: true,
          agent_auto_approve: true,
          automation_mode: 'auto',
          subtitle_style: 'High Contrast',
        }),
      });
      assert.equal(patchRes.status, 200);
      const patchedCh = await patchRes.json();
      assert.equal(patchedCh.agent_enabled, 1);
      assert.equal(patchedCh.agent_auto_approve, 1);
      assert.equal(patchedCh.subtitle_style, 'High Contrast');
      assert.ok(wakeupCount > beforeWake, 'PATCH /api/channels enabling agent/auto mode should trigger onAutomationWakeup');

      const now = new Date().toISOString();
      const projRes = db
        .prepare(
          `INSERT INTO content_projects (owner_uid, channel_id, title, hook, topic, duration_seconds, script, description, hashtags_json, scenes_json, approval_status, status, created_at, updated_at)
           VALUES ('user_a_uid', ?, 'TTS Fallback Render', 'Hook line', 'Tech automation', 6, 'First sentence plays captions cleanly. Second sentence completes render.', 'Desc', '[]', '[]', 'pending_review', 'draft', ?, ?)`,
        )
        .run(ch.id, now, now);
      const contentId = Number(projRes.lastInsertRowid);
      const jobRes = db
        .prepare(
          `INSERT INTO publishing_jobs (owner_uid, channel_id, content_id, job_type, status, stage, progress, idempotency_key, created_at, updated_at)
           VALUES ('user_a_uid', ?, ?, 'render', 'running', 'ffmpeg_render', 0, 'k-tts-fallback-1', ?, ?)`,
        )
        .run(ch.id, contentId, now, now);
      const jobId = Number(jobRes.lastInsertRowid);

      // Force TTS failure (elevenlabs without keys) and verify render falls back cleanly to visual + burned subtitle MP4
      const rendered = await runPersistentRenderJob(db, {
        jobId,
        ownerUid: 'user_a_uid',
        channelId: ch.id,
        contentId,
        durationSeconds: 6,
        includeNarration: true,
        ttsProvider: 'elevenlabs',
        subtitleStyle: 'High Contrast',
        title: 'TTS Fallback Render',
        hook: 'Hook line',
        topic: 'Tech automation',
        scriptText: 'First sentence plays captions cleanly. Second sentence completes render.',
        enableExternalPhotoSearch: false,
      });
      cleanupFiles.push(rendered.outputPath, rendered.subtitlePath);
      assert.ok(fs.existsSync(rendered.outputPath), 'Video render should still produce MP4 when TTS fails');
      assert.equal(rendered.narrationIncluded, false);

      db.prepare("UPDATE content_projects SET rendered_path = ?, subtitle_path = ?, status = 'ready', updated_at = ? WHERE id = ?").run(
        rendered.outputPath,
        rendered.subtitlePath,
        now,
        contentId,
      );

      // Simulate channel having already run 90 seconds ago (well inside old 6-hour lockout!)
      const ninetySecsAgo = new Date(Date.now() - 90_000).toISOString();
      db.prepare('UPDATE channels SET agent_last_run_at = ? WHERE id = ?').run(ninetySecsAgo, ch.id);

      // Add 2 more ready approved items so upcomingReady >= 3; actionable unapprovedPending on contentId should STILL trigger autonomous follow-through!
      for (let i = 0; i < 2; i++) {
        db.prepare(
          `INSERT INTO content_projects (owner_uid, channel_id, title, hook, topic, script, description, hashtags_json, approval_status, status, rendered_path, created_at, updated_at)
           VALUES ('user_a_uid', ?, ?, 'Hook', 'Topic', 'Script body', 'Desc', '[]', 'approved', 'ready', ?, ?, ?)`,
        ).run(ch.id, `Scheduled Ready ${i}`, rendered.outputPath, now, now);
      }

      const ran = await runDueChannelAgents(db);
      assert.equal(ran, 1, 'runDueChannelAgents must follow through on pending approval/scheduling without a 6-hour lockout');
      const updatedProj = db.prepare('SELECT approval_status FROM content_projects WHERE id = ?').get(contentId) as { approval_status: string };
      assert.equal(updatedProj.approval_status, 'approved', 'Autonomous follow-through should approve newly rendered ready item');
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  } finally {
    globalThis.fetch = origFetch;
    setSchedulerPaused(false);
    for (const f of cleanupFiles) {
      if (f && fs.existsSync(f)) fs.rmSync(f, { force: true });
    }
    await new Promise<void>((resolve) => mockOllama.close(() => resolve()));
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});


