import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import type Database from 'better-sqlite3';
import { getOrInitUserSettings, openDatabase } from '../server/db.ts';
import { createStudioApp } from '../server/app.ts';
import type { TokenVerifier } from '../server/auth.ts';
import {
  GeminiProvider,
  OllamaProvider,
  ProviderError,
  buildGeminiFallbackChain,
  extractJsonFromModelText,
  isPaidOnlyGeminiModel,
  selectBestScriptCandidate,
  validateStructuredDraftPayload,
} from '../server/services/llm.ts';
import {
  assertGeminiModelAllowed,
  assertGeminiQuotaAvailable,
  bindGeminiUsageDatabase,
  checkGeminiConnectivity,
  computeBackoffDelayMs,
  getGeminiQuotaStatus,
  isDeprecatedGeminiModel,
  parseRetryAfterMs,
  recordGeminiUsage,
  resetGeminiGatewayState,
  withGeminiRetry,
} from '../server/services/geminiGateway.ts';
import { transcribeAudioBuffer, transcribeAudioToSrt } from '../server/services/media.ts';
import { getMediaStorageStatus, isGeminiStagedFileValid, isValidDefaultBucketUrl } from '../server/services/storage.ts';
import { backupDatabaseSnapshotToR2, verifyRoundTripRestore } from '../server/services/backup.ts';
import { isFullAutoPublishingAllowed } from '../server/services/agent.ts';
import { buildGoogleNewsRssUrl, evaluateTrendForChannelPlan, filterAndScoreTrendsForChannel, parseFeedXml } from '../server/services/research.ts';
import {
  buildMonthScheduleSlots,
  buildRollingWaveSlots,
  planChannelMonth,
  resolveContentFormatSpec,
} from '../server/services/autopilot.ts';
import { computeScheduleTimerSnapshot, getLocalDatePartsInTimezone } from '../server/services/timezone.ts';
import {
  assertSafeExternalHttpUrl,
  decryptJson,
  encryptJson,
  resolveConfinedStudioFile,
  resolveSafePath,
  signOAuthState,
  verifyOAuthState,
} from '../server/security.ts';
import {
  isWithinChannelPublishWindow,
  processNextPendingJob,
  recoverInterruptedJobs,
  setSchedulerPaused,
} from '../server/services/scheduler.ts';
import { publishToInstagramReel, publishToYouTube } from '../server/services/publishing.ts';
import {
  computePublishContentHash,
  recordHumanPublishApproval,
  type PublishPlatform,
} from '../server/services/publishApproval.ts';
import { getRedirectUri, handleOAuthCallback, isLegacyDeadPort8000Redirect } from '../server/services/oauth.ts';

function seedHumanPublishApproval(db: Database.Database, contentId: number, platform: PublishPlatform) {
  const row = db
    .prepare('SELECT id, owner_uid, channel_id, tenant_id, title, caption_text, script, rendered_path FROM content_projects WHERE id = ?')
    .get(contentId) as {
    id: number;
    owner_uid: string;
    channel_id: number;
    tenant_id?: string;
    title: string;
    caption_text?: string;
    script?: string;
    rendered_path?: string | null;
  };
  const contentSha256 = computePublishContentHash({
    contentId: row.id,
    channelId: row.channel_id,
    platform,
    title: row.title,
    caption: row.caption_text || '',
    script: row.script || '',
    renderedPath: row.rendered_path || '',
  });
  recordHumanPublishApproval(db, {
    tenantId: row.tenant_id || '',
    ownerUid: row.owner_uid,
    channelId: row.channel_id,
    contentId: row.id,
    platform,
    contentSha256,
    approverUid: row.owner_uid,
    approverRole: 'creator',
    actorType: 'human',
    decision: 'approved',
    note: 'Test human review approval',
    ttlSeconds: 3600,
  });
}
import { ASSETS_DIR, EXPORTS_DIR, config, validateOllamaUrl } from '../server/config.ts';
import { Resvg } from '@resvg/resvg-js';
import {
  buildGeminiTranscribeModelChain,
  buildGeminiTtsModelChain,
  buildSpokenNarrationScript,
  buildSrtSubtitles,
  buildStoryboardAss,
  buildVoiceoverAudioFilter,
  buildWebVttSubtitles,
  cleanCaptionText,
  detectMediaToolchain,
  ensureValidWavBuffer,
  extractCaptionSegments,
  masterAudioFileWithEffect,
  probeMediaDuration,
  resolveFfmpegBinary,
  runPersistentRenderJob,
  srtToWebVtt,
  synthesizeShortVoiceReply,
} from '../server/services/media.ts';
import {
  buildCharacterExplainerFrameSvg,
  buildSceneSearchQuery,
  deriveSceneTeachingContent,
  generateSynchronizedSceneVisuals,
  isPhotoCandidateRelevant,
  rankPhotoCandidates,
  resolveBundledFontsDir,
  resolveResvgFontOptions,
  resolveVisualFontFiles,
} from '../server/services/visuals.ts';
import { DEFAULT_CHARACTER_DESIGN, buildTrainedPromptBlock, exportTrainingDatasetJsonl } from '../server/services/training.ts';
import { getChannelPlanQuota, pauseOrResumeAutomation, runDueChannelAgents } from '../server/services/agent.ts';
import { runContentQualityGate } from '../server/services/qualityGate.ts';
import { ingestKnowledgeDocument, retrieveChannelRagContext } from '../server/services/rag.ts';
import {
  buildDailyReportDigest,
  dispatchDailyReportForOwner,
  dispatchDueMorningReportsIST,
} from '../server/services/reports.ts';
import { reclaimExpiredWorkerLeases } from '../server/services/workerQueue.ts';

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
    if (token === 'token-viewer') {
      return { uid: 'user_viewer_uid', email: 'viewer@example.com', emailVerified: true, name: 'Viewer', role: 'viewer', authProvider: 'password' };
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

    seedHumanPublishApproval(db, contentId, 'youtube');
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
    // 1. FFmpeg resolves cleanly via FFMPEG_PATH or system PATH
    const binInfo = resolveFfmpegBinary();
    assert.ok(['env', 'path'].includes(binInfo.source));
    const toolchain = await detectMediaToolchain();
    assert.equal(toolchain.ffmpegAvailable, true);
    assert.ok(['env', 'path'].includes(toolchain.ffmpegSource));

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

    seedHumanPublishApproval(db, contentId, 'youtube');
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

    seedHumanPublishApproval(db, contentId, 'instagram');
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
              {
                url: `https://mock-photos.example.org/quantum-computer-lab-${photoQueries}.png`,
                title: `Quantum computer chip cryogenic cloud data lab ${photoQueries}`,
              },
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
        publishing_mode: 'full_auto',
        confirm_full_auto: true,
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
    seedHumanPublishApproval(db, draftId, 'youtube');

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
            publishing_mode: 'full_auto',
            confirm_full_auto: true,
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
          publishing_mode: 'full_auto',
          confirm_full_auto: true,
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

test('Gemini free-tier fallback chain recovers from 429 and strips abstract buzzwords from scene image queries', async () => {
  const attemptedModels: string[] = [];
  const mockClient = {
    models: {
      generateContent: async (args: { model: string }) => {
        attemptedModels.push(args.model);
        if (args.model === 'gemini-4-hydrogen') {
          throw new Error('429 RESOURCE_EXHAUSTED quota exceeded');
        }
        return {
          text: JSON.stringify({
            title: 'Home Solar Battery Costs Explained',
            hook: 'Most homeowners size their solar battery pack wrong and overpay by thousands.',
            script:
              'Here is the real math behind sizing a home lithium iron phosphate solar battery pack in 2026 so blackouts never shut down your fridge or router.',
            description:
              'Learn how to calculate kilowatt-hour capacity, inverter surge watts, and federal tax credit payback timelines for residential solar battery systems.',
            hashtags: ['#solar', '#battery', '#homeenergy', '#cleanpower'],
            suggested_scenes: [
              {
                timestamp_range: '0-8s',
                visual_cue: 'Technician inspecting wall-mounted lithium solar battery',
                narration_line: 'Most homeowners size their solar battery pack wrong.',
                image_search_query: 'abstract futuristic innovation success',
                visual_motif: 'tech',
              },
            ],
            claims_to_check: [],
            cited_source_urls: [],
            sourced_facts: [],
            creative_suggestions: ['Show breaker box meter overlay'],
          }),
        };
      },
      list: async () => ({ page: [] }),
    },
  };

  const chain = buildGeminiFallbackChain('gemini-4-hydrogen', true);
  assert.deepEqual(chain, [
    'gemini-4-hydrogen',
    'gemini-helium',
    'gemini-3.5-flash-lite',
    'gemini-3.5-flash',
    'gemini-3.6-flash',
    'gemini-3.1-flash-lite',
  ]);

  const provider = new GeminiProvider(
    'test-key-123',
    'gemini-4-hydrogen',
    mockClient as unknown as ConstructorParameters<typeof GeminiProvider>[2],
  );
  const draft = await provider.generateDraft(
    {
      platform: 'youtube',
      niche: 'Clean Energy',
      topic: 'Home Solar Battery Sizing',
      language: 'English',
      audience: 'Homeowners',
      durationSeconds: 30,
      tone: 'Practical',
      style: 'Educational Explainer',
    },
    undefined,
    { freeTierOnly: true },
  );

  assert.deepEqual(Array.from(new Set(attemptedModels)), ['gemini-4-hydrogen', 'gemini-helium']);
  assert.ok(attemptedModels.includes('gemini-helium'));
  assert.equal(draft.model, 'gemini-helium');
  assert.ok(draft.suggested_scenes[0]?.image_search_query);
  const q = draft.suggested_scenes[0].image_search_query!.toLowerCase();
  assert.ok(!q.includes('abstract') && !q.includes('innovation'), `Expected abstract words stripped, got "${q}"`);
  assert.ok(q.includes('solar') || q.includes('battery'), `Expected topic keywords preserved, got "${q}"`);

  // Paid model must still be blocked when freeTierOnly is true
  await assert.rejects(
    () =>
      provider.generateDraft(
        {
          platform: 'youtube',
          niche: 'Clean Energy',
          topic: 'Home Solar Battery Sizing',
          language: 'English',
          audience: 'Homeowners',
          durationSeconds: 30,
          tone: 'Practical',
          style: 'Educational Explainer',
        },
        'gemini-4-carbon',
        { freeTierOnly: true },
      ),
    (err: Error & { code?: string }) => err.code === 'PAID_MODEL_BLOCKED',
  );
});

test('rankPhotoCandidates filters logos/icons and prioritizes topic-matching photos', () => {
  const ranked = rankPhotoCandidates(
    [
      {
        url: 'https://commons.wikimedia.org/wiki/Special:FilePath/Solar_company_logo.jpg',
        title: 'Solar company official logo icon',
        source: 'wikimedia_photo',
        width: 1200,
        height: 1200,
      },
      {
        url: 'https://upload.wikimedia.org/wikipedia/commons/mountain.jpg',
        title: 'Snowy mountain sunset landscape',
        source: 'openverse_photo',
        width: 1600,
        height: 900,
      },
      {
        url: 'https://upload.wikimedia.org/wikipedia/commons/rooftop_solar_battery.jpg',
        title: 'Solar battery storage unit installation',
        source: 'wikimedia_photo',
        width: 1080,
        height: 1920,
      },
    ],
    'solar battery unit',
    'Home Solar Battery Sizing',
  );

  assert.equal(ranked.length, 2, 'Logo/icon candidate must be filtered out');
  assert.equal(ranked[0].title, 'Solar battery storage unit installation');
});

test('POST /api/content/:content_id/regenerate enforces owner isolation and resets stale render metadata', async () => {
  const { db, tmpDir } = makeTempDb();
  const mockOllama = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => {
      body += c.toString();
    });
    req.on('end', () => {
      if (req.url === '/api/tags') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ models: [{ name: 'llama3.2:latest' }] }));
        return;
      }
      if (req.url === '/api/chat') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            message: {
              content: JSON.stringify({
                title: 'Freshly Regenerated Electric Scooter Breakdown',
                hook: 'Do not buy a commuter scooter before checking these two battery specs.',
                script:
                  'First check peak motor wattage and UL 2272 battery certification. Next compare pneumatic tires against solid rubber wheels on wet pavement.',
                description: 'Detailed guide to picking a reliable daily electric commuter scooter in 2026.',
                hashtags: ['#escooter', '#commute', '#tech'],
                suggested_scenes: [
                  {
                    timestamp_range: '0-10s',
                    visual_cue: 'Rider folding electric scooter beside city curb',
                    narration_line: 'Do not buy a commuter scooter before checking these two specs.',
                    image_search_query: 'electric scooter commuter street',
                    visual_motif: 'tech',
                  },
                ],
                claims_to_check: [],
                cited_source_urls: [],
                sourced_facts: [],
                creative_suggestions: [],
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
    const srv = await startTestServer(db);
    try {
      await fetch(srv.baseUrl + '/api/settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
        body: JSON.stringify({
          llm_provider: 'ollama',
          ollama_url: mockOllamaUrl,
          ollama_model: 'llama3.2:latest',
        }),
      });

      const chRes = await fetch(srv.baseUrl + '/api/channels', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
        body: JSON.stringify({ name: 'Mobility Desk', platform: 'youtube', niche_id: 1 }),
      });
      const channel = await chRes.json();

      const now = new Date().toISOString();
      const ins = db
        .prepare(
          `INSERT INTO content_projects (owner_uid, channel_id, title, hook, topic, script, description, hashtags_json, approval_status, status, rendered_path, provider_name, model_id, created_at, updated_at)
           VALUES ('user_a_uid', ?, 'Old Off-Topic Draft', 'Old Hook', 'Electric Scooter Commute Guide', 'Old thin script.', 'Old desc', '[]', 'approved', 'ready', '/tmp/nonexistent-stale.mp4', 'ollama', 'llama3.2:latest', ?, ?)`,
        )
        .run(channel.id, now, now);
      const draftId = Number(ins.lastInsertRowid);

      // User B must be denied (404)
      const forbiddenRes = await fetch(`${srv.baseUrl}/api/content/${draftId}/regenerate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-b' },
        body: JSON.stringify({}),
      });
      assert.equal(forbiddenRes.status, 404);

      // User A regenerates and resets stale approval/render metadata
      const regenRes = await fetch(`${srv.baseUrl}/api/content/${draftId}/regenerate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
        body: JSON.stringify({ prefer_alternate_model: true }),
      });
      assert.equal(regenRes.status, 200);
      const regenBody = await regenRes.json();
      assert.equal(regenBody.title, 'Freshly Regenerated Electric Scooter Breakdown');
      assert.equal(regenBody.provider, 'ollama');
      assert.equal(regenBody.approval_status, 'pending_review');

      const row = db
        .prepare('SELECT rendered_path, approval_status, status, title FROM content_projects WHERE id = ?')
        .get(draftId) as { rendered_path: string | null; approval_status: string; status: string; title: string };
      assert.equal(row.rendered_path, null);
      assert.equal(row.approval_status, 'pending_review');
      assert.equal(row.status, 'draft');
      assert.equal(row.title, 'Freshly Regenerated Electric Scooter Breakdown');
    } finally {
      await srv.close();
    }
  } finally {
    await new Promise<void>((resolve) => mockOllama.close(() => resolve()));
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Voiceover audio mastering filters, WAV processing, and preview/settings validation work cleanly', async () => {
  const studioFilter = buildVoiceoverAudioFilter('studio');
  const warmFilter = buildVoiceoverAudioFilter('warm_podcast');
  const shortsFilter = buildVoiceoverAudioFilter('energetic_shorts');
  assert.ok(studioFilter.includes('acompressor') && studioFilter.includes('alimiter'));
  assert.notEqual(studioFilter, warmFilter);
  assert.notEqual(warmFilter, shortsFilter);

  // Verify real FFmpeg mastering works on a synthetic PCM WAV file
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tts-master-'));
  try {
    const samples = new Int16Array(24000 * 1); // 1 second @ 24kHz
    for (let i = 0; i < samples.length; i++) {
      samples[i] = Math.round(Math.sin((2 * Math.PI * 220 * i) / 24000) * 6000);
    }
    const rawWav = ensureValidWavBuffer(Buffer.from(samples.buffer), 24000, 1, 16);
    const inPath = path.join(tmpDir, 'raw.wav');
    const outPath = path.join(tmpDir, 'mastered.wav');
    fs.writeFileSync(inPath, rawWav);

    await masterAudioFileWithEffect(inPath, outPath, 'energetic_shorts');
    assert.ok(fs.existsSync(outPath), 'Mastered WAV should be produced');
    const outBuf = fs.readFileSync(outPath);
    assert.equal(outBuf.subarray(0, 4).toString('ascii'), 'RIFF');
    assert.ok(outBuf.length > 20000);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // Test settings persistence & preview validation on /api/settings and /api/ai/tts/preview
  const { db, tmpDir: dbDir } = makeTempDb();
  const srv = await startTestServer(db);
  try {
    const patchRes = await fetch(srv.baseUrl + '/api/settings', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({ tts_effect: 'warm_podcast', presenter_mode: 'character_only' }),
    });
    assert.equal(patchRes.status, 200);
    const updated = await patchRes.json();
    assert.equal(updated.tts_effect, 'warm_podcast');
    assert.equal(updated.presenter_mode, 'character_only');

    const badPreview = await fetch(srv.baseUrl + '/api/ai/tts/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({ text: 'ok' }),
    });
    assert.equal(badPreview.status, 422);
  } finally {
    await srv.close();
    db.close();
    fs.rmSync(dbDir, { recursive: true, force: true });
  }
});

test('Animated 4-frame explainer character replaces ungrounded scenes and renders cleanly to MP4 via FFmpeg', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'char-render-'));
  const { db, tmpDir: dbDir } = makeTempDb();
  try {
    // 1. Visuals service must output 4 animated character PNG poses when character_only or when visualMode='character'
    const visuals = await generateSynchronizedSceneVisuals({
      workDir: tmpDir,
      topic: 'How Compound Interest Works',
      title: 'Compound Interest in 30 Seconds',
      presenterMode: 'character_only',
      characterDesign: {
        ...DEFAULT_CHARACTER_DESIGN,
        characterName: 'Maya',
        roleTitle: 'Finance Coach',
        hairStyle: 'bun',
        outfitColor: '#065f46',
        accentColor: '#34d399',
        accessories: 'glasses',
      },
      segments: [
        {
          index: 0,
          start: 0,
          end: 2.2,
          main: 'Start investing early so your returns earn returns too.',
          cue: 'Character explains compound growth curve',
          visualMode: 'character',
        },
        {
          index: 1,
          start: 2.2,
          end: 4.4,
          main: 'Even small monthly savings multiply over 10 years.',
          cue: 'Monthly habit breakdown',
          visualMode: 'character',
        },
      ],
      enableExternalPhotoSearch: false,
    });

    assert.equal(visuals.length, 2);
    for (const v of visuals) {
      assert.equal(v.sourceType, 'character_explainer');
      assert.equal(v.label, 'Maya');
      assert.ok(Array.isArray(v.framePaths) && v.framePaths.length === 4, 'Must render 4 animation poses per scene');
      for (const fp of v.framePaths) {
        assert.ok(fs.existsSync(fp) && fs.statSync(fp).size > 4000, `Expected valid PNG frame at ${fp}`);
      }
    }

    // 2. End-to-end FFmpeg video render in character_only mode without any showwaves overlay
    const now = new Date().toISOString();
    const chIns = db
      .prepare(
        `INSERT INTO channels (owner_uid, name, platform, niche_id, language, style, tone, duration_seconds, posts_per_day, preferred_times_json, timezone, created_at, updated_at)
         VALUES ('user_a_uid', 'Finance Lab', 'youtube', 1, 'English', 'Educational Explainer', 'Practical', 4, 1, '["12:00"]', 'UTC', ?, ?)`,
      )
      .run(now, now);
    const channelId = Number(chIns.lastInsertRowid);

    const contentIns = db
      .prepare(
        `INSERT INTO content_projects (owner_uid, channel_id, title, hook, topic, script, description, hashtags_json, scenes_json, duration_seconds, presenter_mode, status, created_at, updated_at)
         VALUES ('user_a_uid', ?, 'Compound Interest Explained', 'Here is why starting small wins.', 'Compound Interest', 'Start small today. Reinvest every gain cleanly.', 'Desc', '[]', ?, 4, 'character_only', 'draft', ?, ?)`,
      )
      .run(
        channelId,
        JSON.stringify([
          {
            timestamp_range: '0-2s',
            visual_cue: 'Maya introduces compounding',
            narration_line: 'Start small today so every dollar works harder.',
            visual_mode: 'character',
          },
          {
            timestamp_range: '2-4s',
            visual_cue: 'Maya shows long term effect',
            narration_line: 'Reinvest every gain cleanly over time.',
            visual_mode: 'character',
          },
        ]),
        now,
        now,
      );
    const contentId = Number(contentIns.lastInsertRowid);
    const jobIns = db
      .prepare(
        `INSERT INTO publishing_jobs (owner_uid, channel_id, content_id, job_type, status, stage, progress, attempts, idempotency_key, created_at, updated_at)
         VALUES ('user_a_uid', ?, ?, 'render', 'running', 'ffmpeg_render', 10, 1, 'char-test-job', ?, ?)`,
      )
      .run(channelId, contentId, now, now);
    const jobId = Number(jobIns.lastInsertRowid);

    const renderRes = await runPersistentRenderJob(db, {
      ownerUid: 'user_a_uid',
      channelId,
      contentId,
      jobId,
      title: 'Compound Interest Explained',
      hook: 'Here is why starting small wins.',
      topic: 'Compound Interest',
      scriptText: 'Start small today. Reinvest every gain cleanly.',
      suggestedScenes: [
        {
          timestamp_range: '0-2s',
          visual_cue: 'Maya introduces compounding',
          narration_line: 'Start small today so every dollar works harder.',
          visual_mode: 'character',
        },
        {
          timestamp_range: '2-4s',
          visual_cue: 'Maya shows long term effect',
          narration_line: 'Reinvest every gain cleanly over time.',
          visual_mode: 'character',
        },
      ],
      durationSeconds: 4,
      includeNarration: false,
      subtitleStyle: 'Bold',
      presenterMode: 'character_only',
      ttsEffect: 'studio',
      characterDesign: {
        ...DEFAULT_CHARACTER_DESIGN,
        characterName: 'Maya',
        roleTitle: 'Finance Coach',
      },
    });

    assert.ok(fs.existsSync(renderRes.outputPath), 'Rendered MP4 must exist');
    assert.ok(fs.statSync(renderRes.outputPath).size > 8000, 'Rendered MP4 must not be empty');
    assert.equal(renderRes.visualSources.filter((s) => s === 'character_explainer').length, 2);
    const probed = await probeMediaDuration(renderRes.outputPath);
    assert.ok((probed || 0) >= 3.0, `Expected >= 3s MP4 duration, got ${probed}`);
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(dbDir, { recursive: true, force: true });
  }
});

test('AI Training Profiles CRUD, owner isolation, prompt injection, and Ollama /api/create model training work cleanly', async () => {
  const { db, tmpDir } = makeTempDb();
  let createdOllamaPayload: Record<string, unknown> | null = null;
  const availableOllamaModels = ['llama3.2:latest'];
  const receivedPrompts: string[] = [];

  const draftResponsePayload = {
    title: 'AI Budget Rule With Aria',
    hook: 'Do not buy tech gear before checking this 30-day purchase rule.',
    script:
      'Stop impulse buying tech gear without a simple 30-day cool-off list. First write the item name and price on paper and wait thirty full days before tapping checkout. Second move twenty percent of every paycheck into an automatic reserve account on payday. Third review your list at month end so you only fund tools you still actually need.',
    description:
      'Simple personal finance habit explained by Aria to help creators curb impulse purchases and grow emergency savings steadily over time.',
    hashtags: ['#personalfinance', '#budgeting', '#savings', '#moneyhabits', '#creatorfinance'],
    suggested_scenes: [
      {
        timestamp_range: '0-8s',
        visual_cue: 'Aria explains the 30-day purchase delay rule',
        narration_line: 'Stop impulse buying tech gear without checking this 30-day cool-off list.',
        image_search_query: '',
        visual_motif: 'finance',
        visual_mode: 'character',
      },
      {
        timestamp_range: '8-16s',
        visual_cue: 'Aria breaks down the payday savings split',
        narration_line: 'First move twenty percent of every paycheck into your reserve fund automatically.',
        image_search_query: '',
        visual_motif: 'savings',
        visual_mode: 'character',
      },
      {
        timestamp_range: '16-24s',
        visual_cue: 'Aria compares impulsive spending vs planned goals',
        narration_line: 'Write every non-essential purchase down and revisit it after thirty days.',
        image_search_query: '',
        visual_motif: 'checklist',
        visual_mode: 'character',
      },
      {
        timestamp_range: '24-30s',
        visual_cue: 'Aria wraps up with clear action step',
        narration_line: 'Try the thirty-day rule this month and share how much you keep.',
        image_search_query: '',
        visual_motif: 'summary',
        visual_mode: 'character',
      },
    ],
    claims_to_check: [],
    cited_source_urls: [],
    sourced_facts: [],
    creative_suggestions: ['Highlight 30-day rule on upper board', 'Use Warm Podcast voiceover effect'],
  };

  const mockOllama = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => {
      body += c.toString();
    });
    req.on('end', () => {
      if (req.url === '/api/tags') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ models: availableOllamaModels.map((name) => ({ name })) }));
        return;
      }
      if (req.url === '/api/create') {
        createdOllamaPayload = JSON.parse(body || '{}');
        if (typeof createdOllamaPayload?.model === 'string' && !availableOllamaModels.includes(createdOllamaPayload.model)) {
          availableOllamaModels.push(createdOllamaPayload.model);
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'success' }));
        return;
      }
      if (req.url === '/api/generate') {
        const parsed = JSON.parse(body || '{}') as { prompt?: string };
        if (parsed.prompt) receivedPrompts.push(parsed.prompt);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ response: JSON.stringify(draftResponsePayload) }));
        return;
      }
      if (req.url === '/api/chat') {
        const parsed = JSON.parse(body || '{}') as { messages?: Array<{ role: string; content: string }> };
        receivedPrompts.push((parsed.messages || []).map((m) => m.content).join('\n'));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message: { content: JSON.stringify(draftResponsePayload) } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise<void>((resolve) => mockOllama.listen(0, '127.0.0.1', resolve));
  const mockOllamaUrl = `http://127.0.0.1:${(mockOllama.address() as { port: number }).port}`;

  try {
    const srv = await startTestServer(db);
    try {
      await fetch(srv.baseUrl + '/api/settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
        body: JSON.stringify({
          llm_provider: 'ollama',
          ollama_url: mockOllamaUrl,
          ollama_model: 'llama3.2:latest',
        }),
      });

      // 1. Create training profile for User A and set active
      const createRes = await fetch(srv.baseUrl + '/api/training/profiles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
        body: JSON.stringify({
          name: 'Aria Finance Coach',
          target_type: 'character_and_script',
          base_provider: 'ollama',
          base_model: 'llama3.2:latest',
          system_instructions: 'Speak calmly like Aria the Finance Coach and give actionable numbers.',
          style_rules: 'Always use character_explainer mode for rule breakdowns.',
          sample_examples: [
            {
              user_prompt: 'Explain the 50/30/20 rule',
              ideal_output: 'Split take-home pay: 50 needs, 30 wants, 20 savings.',
            },
          ],
          character_design: {
            characterName: 'Aria',
            roleTitle: 'Money Mentor',
            hairStyle: 'wavy',
            outfitColor: '#0f766e',
            accentColor: '#2dd4bf',
            accessories: 'glasses',
            presenterMode: 'character_only',
          },
          set_active: true,
        }),
      });
      assert.equal(createRes.status, 201);
      const profile = await createRes.json();
      assert.equal(profile.character_design.characterName, 'Aria');
      assert.equal(profile.character_design.presenterMode, 'character_only');

      const promptBlock = buildTrainedPromptBlock(profile);
      assert.ok(promptBlock.includes('Aria the Finance Coach'));
      assert.ok(promptBlock.includes('Explain the 50/30/20 rule'));

      // 2. Owner isolation: User B gets 404 when patching/deleting User A's profile
      const forbiddenPatch = await fetch(`${srv.baseUrl}/api/training/profiles/${profile.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-b' },
        body: JSON.stringify({ name: 'Hijacked' }),
      });
      assert.equal(forbiddenPatch.status, 404);

      const forbiddenDelete = await fetch(`${srv.baseUrl}/api/training/profiles/${profile.id}`, {
        method: 'DELETE',
        headers: { Authorization: 'Bearer token-user-b' },
      });
      assert.equal(forbiddenDelete.status, 404);

      // 3. Compile custom Ollama model via /api/training/profiles/:id/train-ollama
      const trainRes = await fetch(`${srv.baseUrl}/api/training/profiles/${profile.id}/train-ollama`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
        body: JSON.stringify({
          base_model: 'llama3.2:latest',
          custom_model_name: 'aria-finance-v1',
        }),
      });
      assert.equal(trainRes.status, 200);
      const trainBody = await trainRes.json();
      assert.equal(trainBody.trained_model, 'aria-finance-v1');
      assert.equal(createdOllamaPayload?.model, 'aria-finance-v1');
      assert.equal(createdOllamaPayload?.from, 'llama3.2:latest');

      // 4. Draft generation injects trained persona/examples & binds profile + character_only presenter mode
      const chRes = await fetch(srv.baseUrl + '/api/channels', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
        body: JSON.stringify({ name: 'Aria Money', platform: 'youtube', niche_id: 1, training_profile_id: profile.id }),
      });
      const channel = await chRes.json();
      assert.equal(channel.training_profile_id, profile.id);

      const genRes = await fetch(srv.baseUrl + '/api/content/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
        body: JSON.stringify({
          channel_id: channel.id,
          topic: '30-Day Purchase Delay Budget Rule',
          duration_seconds: 30,
        }),
      });
      assert.equal(genRes.status, 201);
      const draft = await genRes.json();
      assert.equal(draft.presenter_mode, 'character_only');
      assert.equal(draft.training_profile_id, profile.id);
      assert.equal(draft.model, 'aria-finance-v1');
      assert.ok(
        receivedPrompts.some((p) => p.includes('Aria Finance Coach') && p.includes('Explain the 50/30/20 rule')),
        'Trained system prompt and few-shot examples must be injected into LLM',
      );

      // 5. Delete profile clears bindings cleanly
      const delRes = await fetch(`${srv.baseUrl}/api/training/profiles/${profile.id}`, {
        method: 'DELETE',
        headers: { Authorization: 'Bearer token-user-a' },
      });
      assert.equal(delRes.status, 200);
    } finally {
      await srv.close();
    }
  } finally {
    await new Promise<void>((resolve) => mockOllama.close(() => resolve()));
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Clean ASS/SRT Captions strip markdown/brackets, remove giant box & title clutter, and split into concise 1-2 line cues', () => {
  const cleaned = cleanCaptionText('[Upbeat intro] **Narrator:** #1 Learn *Compound Interest* `fast` — every day.');
  assert.ok(!cleaned.includes('**'), 'Markdown bold markers must be stripped');
  assert.ok(!cleaned.includes('[Upbeat intro]'), 'Stage directions must be stripped');
  assert.ok(!cleaned.includes('Narrator:'), 'Speaker prefix must be stripped');
  assert.ok(cleaned.includes('Compound Interest'));

  const ass = buildStoryboardAss({
    duration: 12,
    title: 'Compound Interest Explained',
    hook: '[Pause] **Here is how** compound interest grows.',
    subtitleStyle: 'Bold',
    suggestedScenes: [
      {
        timestamp_range: '0-6s',
        visual_cue: 'Character explains term',
        narration_line: '**First**, your initial deposit earns steady returns every single year, and those returns also earn returns.',
        visual_mode: 'character',
      },
      {
        timestamp_range: '6-12s',
        visual_cue: 'Example breakdown',
        narration_line: '[Smile] Putting 100 dollars monthly at eight percent turns twelve thousand into over eighteen thousand.',
        visual_mode: 'character',
      },
    ],
  });

  assert.ok(!ass.includes('Style: Title'), 'Permanent top Title box style must be removed');
  assert.ok(!ass.includes(',3,18,0,') && !ass.includes(',3,20,0,'), 'Giant BorderStyle=3 boxes must not be rendered');
  assert.ok(!ass.includes('**') && !ass.includes('[Smile]'), 'Markdown/stage brackets must not leak into ASS dialogues');
  const dialogueCount = ass.split('\n').filter((l) => l.startsWith('Dialogue:')).length;
  assert.ok(dialogueCount >= 3, `Expected multi-beat short caption cues, got ${dialogueCount}`);
});

test('Strict Photo Relevance rejects unrelated stock photos and routes to Character Term & Example Explainer', async () => {
  // 1. Unrelated photo fails isPhotoCandidateRelevant, matching photo passes
  assert.equal(
    isPhotoCandidateRelevant(
      { url: 'https://example.org/sunset-flower.jpg', title: 'Pink rose sunset beach garden', source: 'openverse_photo', width: 1200, height: 800 },
      'quantum computer chip',
      'Quantum Computing',
    ),
    false,
  );
  assert.equal(
    isPhotoCandidateRelevant(
      { url: 'https://example.org/qchip.jpg', title: 'Quantum computer chip inside lab', source: 'openverse_photo', width: 1200, height: 800 },
      'quantum computer chip',
      'Quantum Computing',
    ),
    true,
  );

  // 2. When Openverse returns only irrelevant images, generateSynchronizedSceneVisuals must fall back to character_explainer with keyTerm & relevantExample
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rel-visuals-'));
  const samplePng = Buffer.from(
    new Resvg('<svg xmlns="http://www.w3.org/2000/svg" width="600" height="600"><rect width="600" height="600" fill="#1e293b"/></svg>')
      .render()
      .asPng(),
  );
  const unrelatedFetch: typeof fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('api.openverse.org/v1/images')) {
      return new Response(
        JSON.stringify({
          results: [
            { url: 'https://mock-bad.example.org/flower.png', title: 'Yellow flower in meadow', width: 1200, height: 900 },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url.includes('commons.wikimedia.org')) {
      return new Response(JSON.stringify({ query: { pages: {} } }), { status: 200 });
    }
    if (url.includes('mock-bad.example.org')) {
      return new Response(samplePng, { status: 200, headers: { 'content-type': 'image/png' } });
    }
    return new Response('{}', { status: 404 });
  }) as typeof fetch;

  try {
    const visuals = await generateSynchronizedSceneVisuals({
      workDir: tmpDir,
      topic: 'Solar Panel Efficiency',
      title: 'How Solar Panels Convert Sunlight',
      presenterMode: 'photo_first',
      fetchFn: unrelatedFetch,
      enableExternalPhotoSearch: true,
      segments: [
        {
          index: 0,
          start: 0,
          end: 4,
          main: 'Photovoltaic cells convert sunlight directly into electric current.',
          cue: 'Rooftop solar panel cells',
          imageSearchQuery: 'solar panel technician roof',
          visualMode: 'photo',
          keyTerm: 'Photovoltaic Effect',
          termExplanation: 'Silicon cells knock electrons loose when sunlight hits them to create electricity.',
          relevantExample: 'A 400W rooftop panel powers a laptop and router all afternoon cleanly.',
        },
      ],
    });

    assert.equal(visuals.length, 1);
    assert.equal(visuals[0].sourceType, 'character_explainer', 'Unrelated photo must be rejected in favor of animated character explainer');
    assert.ok(Array.isArray(visuals[0].framePaths) && visuals[0].framePaths.length === 4);

    // 3. Teaching board renders Key Term + Explanation + Relevant Example cleanly
    const teaching = deriveSceneTeachingContent(
      {
        index: 0,
        start: 0,
        end: 4,
        main: 'Photovoltaic cells convert sunlight directly into electric current.',
        cue: 'Rooftop solar panel cells',
        keyTerm: 'Photovoltaic Effect',
        termExplanation: 'Silicon cells release electrons from sunlight to generate DC power.',
        relevantExample: 'One 400W panel can run a refrigerator or home office setup.',
      },
      'Solar Panel Efficiency',
    );
    assert.equal(teaching.keyTerm, 'Photovoltaic Effect');
    assert.ok(teaching.relevantExample.includes('400W panel'));

    const svg = buildCharacterExplainerFrameSvg({
      segment: {
        index: 0,
        start: 0,
        end: 4,
        main: 'Photovoltaic cells convert sunlight directly into electric current.',
        cue: 'Rooftop solar panel cells',
        keyTerm: 'Photovoltaic Effect',
        termExplanation: 'Silicon cells release electrons from sunlight to generate DC power.',
        relevantExample: 'One 400W panel can run a refrigerator or home office setup.',
      },
      totalSegments: 1,
      topic: 'Solar Panel Efficiency',
      poseIndex: 1,
    });
    assert.ok(svg.includes('RELEVANT EXAMPLE'));
    assert.ok(svg.includes('Photovoltaic Effect'));
    assert.ok(svg.includes('400W panel'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Strict Plan Quota, Content Filtering, Best-Script Selection & Videos-Only Wipe', async () => {
  // 1. Content filter rejects off-plan trading spam, poultry PR, and duplicate topics while keeping on-plan tech tools
  const filtered = filterAndScoreTrendsForChannel(
    [
      {
        id: 1,
        topic: 'Trade Spotlight: How should you trade Lenskart Solutions and Nykaa on October 29',
        source_title: 'Trade Spotlight: How should you trade Lenskart Solutions, BSE, and Nykaa on October 29',
        verified: 1,
        published_at: new Date().toISOString(),
      },
      {
        id: 2,
        topic: 'Hyderabad expo to spotlight poultry technology and farm efficiency',
        source_title: 'Hyderabad expo to spotlight poultry technology, trade and farm efficiency',
        verified: 1,
        published_at: new Date().toISOString(),
      },
      {
        id: 3,
        topic: 'AI Agent CLI Workflow Tool Launched',
        source_title: 'New Open-Source AI Coding Agent CLI Tool Launches for Developers',
        summary: 'CLI tool automates code review and terminal debugging for developers.',
        verified: 1,
        published_at: new Date().toISOString(),
      },
      {
        id: 4,
        topic: 'Local Video Compression Utility Update',
        source_title: 'Local Video Compression App Update',
        verified: 1,
        published_at: new Date().toISOString(),
      },
    ],
    {
      nicheName: 'Technology',
      contentKind: 'Product & Tool Spotlight',
      contentBrief: 'Daily product and tool spotlight related to tech',
      usedTopics: ['Local Video Compression App Update'],
      usedTrendIds: [],
    },
  );
  assert.equal(filtered.accepted.length, 1);
  assert.equal(filtered.accepted[0].id, 3);
  assert.equal(filtered.rejected.length, 3);
  assert.equal(filtered.rejected.find((r) => r.id === 1)?.reason, 'off_plan_stock_tip');
  assert.equal(filtered.rejected.find((r) => r.id === 2)?.reason, 'off_plan_unrelated_industry');
  assert.equal(filtered.rejected.find((r) => r.id === 4)?.reason, 'duplicate_topic');

  // 2. Best-script selector picks rich structured script over short filler script
  const weakDraft = validateStructuredDraftPayload(
    {
      title: 'Quick Thought',
      hook: 'Stay tuned.',
      script: 'In todays fast paced world technology is a game changer so unlock your potential today.',
      description: 'Short description about tech.',
      hashtags: ['#tech'],
      suggested_scenes: [
        { timestamp_range: '0-5s', visual_cue: 'abstract', narration_line: 'Intro', image_search_query: 'abstract background' },
      ],
    },
    'ollama',
    'llama3.2',
    undefined,
    35,
    'Open-Source AI Coding Agent CLI Tool',
  );
  const strongDraft = validateStructuredDraftPayload(
    {
      title: 'Open-Source AI CLI Tool That Cuts Debug Time In Half',
      hook: 'Why spend forty minutes reading stack traces when one open-source AI CLI tool finds the bug in ten seconds?',
      script:
        'A new open-source AI coding agent runs directly inside your terminal and inspects failing tests locally. First, it indexes repository files without uploading private code to paid cloud APIs. Second, it runs a targeted stack-trace diff so junior and senior developers spot root causes three times faster. For example, a two-hundred-line TypeScript regression gets isolated in under twelve seconds. Try pairing it with strict unit checks and tell me your fastest workflow win.',
      description:
        'See how this open-source terminal AI coding tool inspects local repos, isolates TypeScript regressions cleanly, and speeds up debugging without cloud lock-in.',
      hashtags: ['#ai', '#devtools', '#coding', '#opensource', '#tech'],
      suggested_scenes: [
        {
          timestamp_range: '0-8s',
          visual_cue: 'Developer laptop terminal running automated test diff',
          narration_line: 'A new open-source AI coding agent runs directly inside your terminal and inspects failing tests locally.',
          image_search_query: 'software developer terminal laptop',
          visual_mode: 'photo',
          key_term: 'Local CLI Indexing',
          term_explanation: 'Scans project files on your own machine without sending private source code out.',
          relevant_example: 'Finds a failing import across 40 files in 4 seconds.',
        },
        {
          timestamp_range: '8-17s',
          visual_cue: 'Character explaining code diff safety',
          narration_line: 'First, it indexes repository files without uploading private code to paid cloud APIs.',
          image_search_query: 'programmer coding dark desk',
          visual_mode: 'character',
          key_term: 'Zero-Upload Privacy',
          term_explanation: 'Keeps proprietary tokens and business logic off external servers.',
          relevant_example: 'Financial startups keep compliance clean while running local AI checks.',
        },
        {
          timestamp_range: '17-26s',
          visual_cue: 'Split-screen benchmark test speed graph',
          narration_line: 'Second, it runs a targeted stack-trace diff so developers spot root causes three times faster.',
          image_search_query: 'computer monitor analytics dashboard',
          visual_mode: 'character',
          key_term: 'Stack-Trace Diffing',
          term_explanation: 'Compares failing assertions against recent edits to highlight exact breakage.',
          relevant_example: 'A 200-line TypeScript regression isolated in 12 seconds.',
        },
        {
          timestamp_range: '26-35s',
          visual_cue: 'Engineer closing terminal after tests pass',
          narration_line: 'Try pairing it with strict unit checks and share your fastest workflow win in comments.',
          image_search_query: 'developer workspace keyboard monitor',
          visual_mode: 'photo',
          key_term: 'Verified Patch Loop',
          term_explanation: 'Only accepts generated edits that pass automated tests locally.',
          relevant_example: 'Cuts broken PR commits by over half on small teams.',
        },
      ],
    },
    'ollama',
    'llama3.2',
    undefined,
    35,
    'Open-Source AI Coding Agent CLI Tool',
  );

  const pick = selectBestScriptCandidate(
    [
      { draft: weakDraft, topic: 'Generic tech filler', trendScore: 45 },
      { draft: strongDraft, topic: 'New Open-Source AI Coding Agent CLI Tool Launches for Developers', trendScore: 88 },
    ],
    {
      niche: 'Technology',
      contentKind: 'Product & Tool Spotlight',
      contentBrief: 'Daily product and tool spotlight related to tech',
      durationSeconds: 35,
    },
  );
  assert.equal(pick.winner.draft.title, strongDraft.title);
  assert.ok(pick.winnerScore.score > pick.rejected[0].score);

  // 3. Strict plan quota prevents redundant agent creation + wipe-videos cleans scripts & jobs cleanly
  const { db, tmpDir } = makeTempDb();
  const mockOllama = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (req.url === '/api/chat') {
        const parsed = JSON.parse(body || '{}');
        const msg = JSON.stringify(parsed.messages || []);
        const content = msg.includes('EXACT TOPIC TO COVER')
          ? JSON.stringify({
              title: 'Edge AI Coding Tool',
              hook: 'One lightweight coding tool cuts build debug loops cleanly without external cloud fees.',
              script:
                'First, this local coding utility inspects your repository directly on your laptop. Second, it isolates broken types and missing tests in under ten seconds using structured rules. Third, teams see faster pull requests without leaking proprietary code. Try running it on your next project and drop your favorite workflow tip below.',
              description: 'How a lightweight local coding tool speeds up developer debugging cleanly.',
              hashtags: ['#tech', '#devtools', '#coding', '#ai', '#software'],
              suggested_scenes: [
                { timestamp_range: '0-8s', visual_cue: 'Laptop code editor', narration_line: 'First, this local coding utility inspects your repository directly on your laptop.', image_search_query: 'developer laptop code', visual_mode: 'photo' },
                { timestamp_range: '8-17s', visual_cue: 'Character explaining rule', narration_line: 'Second, it isolates broken types and missing tests in under ten seconds using structured rules.', image_search_query: 'computer terminal desk', visual_mode: 'character', key_term: 'Type Isolation', term_explanation: 'Checks exact files changed before running full builds.', relevant_example: 'Drops test wait time from 6 minutes to 18 seconds.' },
                { timestamp_range: '17-26s', visual_cue: 'Engineer reviewing code', narration_line: 'Third, teams see faster pull requests without leaking proprietary code.', image_search_query: 'software team workspace', visual_mode: 'character' },
                { timestamp_range: '26-35s', visual_cue: 'Desktop monitor green check', narration_line: 'Try running it on your next project and drop your favorite workflow tip below.', image_search_query: 'keyboard monitor desk', visual_mode: 'photo' },
              ],
              claims_to_check: [],
              sourced_facts: [],
              creative_suggestions: ['Show terminal output clearly'],
              cited_source_urls: [],
            })
          : JSON.stringify({
              summary: 'Filtered niche trends, picked highest-scoring script per 1/day plan.',
              actions: [
                { tool: 'create_viral_video_drafts', args: { count: 3 } },
                { tool: 'queue_voice_and_visual_renders', args: { include_narration: true } },
              ],
            });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ model: 'llama3.2:latest', message: { role: 'assistant', content } }));
        return;
      }
      res.writeHead(404).end();
    });
  });

  await new Promise<void>((resolve) => mockOllama.listen(0, '127.0.0.1', () => resolve()));
  const ollamaAddr = mockOllama.address() as { port: number };
  const srv = await startTestServer(db);
  setSchedulerPaused(true);

  try {
    await fetch(`${srv.baseUrl}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({
        llm_provider: 'ollama',
        ollama_url: `http://127.0.0.1:${ollamaAddr.port}`,
        ollama_model: 'llama3.2:latest',
        tts_provider: 'none',
        automation_enabled: true,
        confirm_automation: true,
        simulation_mode: true,
      }),
    });

    const chRes = await fetch(`${srv.baseUrl}/api/channels`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({
        name: 'Strict Tech Spotlight',
        platform: 'youtube',
        niche_id: 2,
        posts_per_day: 1,
        content_kind: 'Product & Tool Spotlight',
        content_brief: 'Daily product and tool spotlight related to tech',
        agent_enabled: true,
        agent_auto_approve: true,
        automation_mode: 'auto',
        publishing_mode: 'full_auto',
        confirm_full_auto: true,
      }),
    });
    const channel = await chRes.json();

    // First manual run: even though mock LLM asks for count: 3, strict plan enforces posts_per_day=1 -> creates only 1 best video!
    const run1 = await fetch(`${srv.baseUrl}/api/agent/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({ channel_id: channel.id }),
    });
    assert.equal(run1.status, 200);
    const draftsAfterRun1 = await (await fetch(`${srv.baseUrl}/api/content`, { headers: { Authorization: 'Bearer token-user-a' } })).json();
    assert.equal(draftsAfterRun1.length, 1, 'Strict 1/day plan must cap draft creation at 1 best script even when LLM requests 3');

    const quotaFull = getChannelPlanQuota(db, 'user_a_uid', channel);
    assert.equal(quotaFull.openSlots, 0);

    // First autonomous sweep may run strictly to auto-approve the pending draft, NEVER creating a 2nd video
    db.prepare('UPDATE channels SET agent_last_run_at = NULL WHERE id = ?').run(channel.id);
    await runDueChannelAgents(db);
    const draftsAfterAutoApproveSweep = await (await fetch(`${srv.baseUrl}/api/content`, { headers: { Authorization: 'Bearer token-user-a' } })).json();
    assert.equal(draftsAfterAutoApproveSweep.length, 1, 'Autonomous sweep must NEVER create extra video while plan is full');
    assert.equal(draftsAfterAutoApproveSweep[0].approval_status, 'approved');

    // Now with 1 approved active video and OAuth not connected / simulation ON, next sweep MUST skip completely (0 executed)
    db.prepare('UPDATE channels SET agent_last_run_at = NULL WHERE id = ?').run(channel.id);
    const bgRan = await runDueChannelAgents(db);
    assert.equal(bgRan, 0, 'Autonomous sweep must skip channel completely once daily plan is stocked and approved');

    // Second manual run while 1/day slot is occupied must also refuse extra creation
    const run2 = await fetch(`${srv.baseUrl}/api/agent/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({ channel_id: channel.id }),
    });
    assert.equal(run2.status, 200);
    const draftsAfterRun2 = await (await fetch(`${srv.baseUrl}/api/content`, { headers: { Authorization: 'Bearer token-user-a' } })).json();
    assert.equal(draftsAfterRun2.length, 1, 'Repeated run must not add redundant drafts once plan quota is full');

    // 4. Wipe videos & scripts while keeping the channel intact
    const wipeRes = await fetch(`${srv.baseUrl}/api/workspace/wipe-videos`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token-user-a' },
    });
    assert.equal(wipeRes.status, 200);
    const wipeJson = await wipeRes.json();
    assert.equal(wipeJson.reset, true);
    assert.equal(wipeJson.include_channels, false);
    assert.equal(wipeJson.deleted_drafts, 1);
    assert.equal(wipeJson.deleted_channels, 0);
    assert.equal(wipeJson.cloud_purge_mode, 'videos_only');

    const draftsAfterWipe = await (await fetch(`${srv.baseUrl}/api/content`, { headers: { Authorization: 'Bearer token-user-a' } })).json();
    assert.equal(draftsAfterWipe.length, 0);
    const jobsAfterWipe = await (await fetch(`${srv.baseUrl}/api/jobs`, { headers: { Authorization: 'Bearer token-user-a' } })).json();
    assert.equal(jobsAfterWipe.length, 0);
    const channelsAfterWipe = await (await fetch(`${srv.baseUrl}/api/channels`, { headers: { Authorization: 'Bearer token-user-a' } })).json();
    assert.equal(channelsAfterWipe.length, 1);

    const settingsAfterWipe = await (await fetch(`${srv.baseUrl}/api/settings`, { headers: { Authorization: 'Bearer token-user-a' } })).json();
    assert.equal(settingsAfterWipe.cloud_purge_pending, true);
    assert.equal(settingsAfterWipe.cloud_purge_mode, 'videos_only');
  } finally {
    setSchedulerPaused(false);
    await srv.close();
    await new Promise<void>((resolve) => mockOllama.close(() => resolve()));
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Regression: disconnected OAuth publish gating, recovery, /api/batches phase accuracy & PATCH /api/channels normalization', async () => {
  const { db, tmpDir } = makeTempDb();
  const srv = await startTestServer(db);
  setSchedulerPaused(true);

  try {
    const chRes = await fetch(`${srv.baseUrl}/api/channels`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({
        name: 'createxlocal',
        platform: 'youtube',
        niche_id: 2,
        posts_per_day: 1,
        content_kind: 'Educational Explainer',
      }),
    });
    assert.equal(chRes.status, 201);
    const channel = await chRes.json();

    // PATCH content_kind syncs style & returns normalized booleans matching GET /api/channels
    const patchRes = await fetch(`${srv.baseUrl}/api/channels/${channel.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({ content_kind: 'Product & Tool Spotlight' }),
    });
    assert.equal(patchRes.status, 200);
    const patchedChannel = await patchRes.json();
    assert.equal(patchedChannel.content_kind, 'Product & Tool Spotlight');
    assert.equal(patchedChannel.style, 'Product & Tool Spotlight');
    assert.equal(patchedChannel.connected, false);
    assert.equal(patchedChannel.active, 1);
    assert.equal(Array.isArray(patchedChannel.preferred_times), true);

    const now = new Date().toISOString();
    const pastIso = new Date(Date.now() - 60_000).toISOString();
    const fakeRenderPath = path.join(tmpDir, 'ready-video.mp4');
    fs.writeFileSync(fakeRenderPath, Buffer.from('mp4-stub'));

    // Ready rendered video with a queued publish_youtube job while OAuth is disconnected
    const readyInsert = db
      .prepare(
        `INSERT INTO content_projects
         (owner_uid, channel_id, title, hook, topic, language, duration_seconds, tone, script, description,
          hashtags_json, scenes_json, batch_id, approval_status, status, rendered_path, created_at, updated_at)
         VALUES (?, ?, ?, 'hook', 'topic', 'English', 35, 'Clear', 'script body', 'desc',
                 '[]', '[]', 'batch-regression-1', 'approved', 'ready', ?, ?, ?)`,
      )
      .run('user_a_uid', channel.id, 'Ready Spotlight Video', fakeRenderPath, now, now);
    const readyId = Number(readyInsert.lastInsertRowid);

    // Sibling canceled draft in same campaign batch must not stall completion
    db.prepare(
      `INSERT INTO content_projects
       (owner_uid, channel_id, title, hook, topic, language, duration_seconds, tone, script, description,
        hashtags_json, scenes_json, batch_id, approval_status, status, created_at, updated_at)
       VALUES (?, ?, 'Canceled Sibling', 'hook', 'topic', 'English', 35, 'Clear', 'script body', 'desc',
               '[]', '[]', 'batch-regression-1', 'pending_review', 'canceled', ?, ?)`,
    ).run('user_a_uid', channel.id, now, now);

    db.prepare(
      `INSERT INTO publishing_jobs
       (owner_uid, channel_id, content_id, job_type, status, stage, progress, attempts, scheduled_at, idempotency_key, created_at, updated_at)
       VALUES (?, ?, ?, 'publish_youtube', 'pending', 'queued', 0, 0, ?, 'pub-reg-1', ?, ?)`,
    ).run('user_a_uid', channel.id, readyId, pastIso, now, now);

    setSchedulerPaused(false);
    const processed = await processNextPendingJob(db);
    setSchedulerPaused(true);
    assert.equal(processed, true);

    const jobRow = db
      .prepare('SELECT status, stage, attempts, error FROM publishing_jobs WHERE content_id = ?')
      .get(readyId) as { status: string; stage: string; attempts: number; error: string };
    assert.equal(jobRow.status, 'needs_review');
    assert.equal(jobRow.stage, 'oauth_required');
    assert.equal(jobRow.attempts, 0, 'OAuth missing publish job must not burn retries');

    const projAfterPublishFail = db
      .prepare('SELECT status FROM content_projects WHERE id = ?')
      .get(readyId) as { status: string };
    assert.equal(projAfterPublishFail.status, 'ready', 'Disconnected OAuth publish job must keep rendered video ready');

    // Simulate legacy corrupted status='failed' with rendered_path and confirm recoverInterruptedJobs restores it to 'ready'
    db.prepare("UPDATE content_projects SET status = 'failed' WHERE id = ?").run(readyId);
    const recovered = recoverInterruptedJobs(db);
    assert.equal(recovered >= 1, true);
    const projAfterRecovery = db
      .prepare('SELECT status FROM content_projects WHERE id = ?')
      .get(readyId) as { status: string };
    assert.equal(projAfterRecovery.status, 'ready');

    // /api/batches should ignore canceled item and publish_youtube oauth_required failure -> phase === 'completed'
    const batchesRes = await fetch(`${srv.baseUrl}/api/batches`, {
      headers: { Authorization: 'Bearer token-user-a' },
    });
    assert.equal(batchesRes.status, 200);
    const batches = await batchesRes.json();
    const targetBatch = batches.find((b: { batch_id: string }) => b.batch_id === 'batch-regression-1');
    assert.ok(targetBatch);
    assert.equal(targetBatch.current_phase, 'completed');
    assert.equal(targetBatch.videos_completed, 1);
  } finally {
    setSchedulerPaused(false);
    await srv.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Regression: legal/courtroom headline filter, pause_or_resume_automation & Gemini TTS chain', async () => {
  const { db, tmpDir } = makeTempDb();
  setSchedulerPaused(true);

  try {
    // 1. Off-plan legal/courtroom headline rejection for Product & Tool Spotlight channels
    const rejectedCourtroom = evaluateTrendForChannelPlan(
      {
        topic: "Jensen Huang's Testimony Backfires in Antitrust Lawsuit",
        source_title: "Jensen Huang's Testimony Backfires in Antitrust Lawsuit",
        summary: 'Senate hearing and courtroom testimony spark antitrust investigation.',
        publisher: 'Reuters',
        verified: 1,
      },
      {
        nicheName: 'Technology',
        contentKind: 'Product & Tool Spotlight',
        contentBrief: 'Practical free AI developer tools and coding workflow spotlights',
      },
    );
    assert.equal(rejectedCourtroom.accepted, false);
    assert.equal(rejectedCourtroom.reason, 'off_plan_legal_or_corporate_drama');

    const acceptedTool = evaluateTrendForChannelPlan(
      {
        topic: 'New Open-Source Code Linter Cuts TypeScript Build Time in Half',
        source_title: 'New Open-Source Code Linter Cuts TypeScript Build Time in Half',
        summary: 'A practical open-source tool release benchmarks TypeScript workflow speedups.',
        publisher: 'GitHub Blog',
        verified: 1,
      },
      {
        nicheName: 'Technology',
        contentKind: 'Product & Tool Spotlight',
        contentBrief: 'Practical free AI developer tools and coding workflow spotlights',
      },
    );
    assert.equal(acceptedTool.accepted, true);

    // 2. pauseOrResumeAutomation cancels ongoing queued/rendering work while keeping ready & published items intact
    const now = new Date().toISOString();
    getOrInitUserSettings(db, 'user_a_uid');
    db.prepare("UPDATE user_settings SET automation_enabled = 1, updated_at = ? WHERE owner_uid = 'user_a_uid'").run(now);

    const chIns = db
      .prepare(
        `INSERT INTO channels (owner_uid, name, platform, niche_id, language, audience, style, tone, duration_seconds, posts_per_day, agent_enabled, automation_mode, created_at, updated_at)
         VALUES ('user_a_uid', 'Pause Test', 'youtube', 2, 'English', 'Devs', 'Product & Tool Spotlight', 'Clear', 35, 1, 1, 'auto', ?, ?)`,
      )
      .run(now, now);
    const channelId = Number(chIns.lastInsertRowid);

    const queuedId = Number(
      db
        .prepare(
          `INSERT INTO content_projects
           (owner_uid, channel_id, title, hook, topic, language, duration_seconds, tone, script, description, hashtags_json, scenes_json, status, created_at, updated_at)
           VALUES ('user_a_uid', ?, 'Ongoing Queue Item', 'h', 't', 'English', 35, 'Clear', 's', 'd', '[]', '[]', 'rendering', ?, ?)`,
        )
        .run(channelId, now, now).lastInsertRowid,
    );
    const readyId = Number(
      db
        .prepare(
          `INSERT INTO content_projects
           (owner_uid, channel_id, title, hook, topic, language, duration_seconds, tone, script, description, hashtags_json, scenes_json, status, rendered_path, created_at, updated_at)
           VALUES ('user_a_uid', ?, 'Finished Video', 'h', 't', 'English', 35, 'Clear', 's', 'd', '[]', '[]', 'ready', '/tmp/video.mp4', ?, ?)`,
        )
        .run(channelId, now, now).lastInsertRowid,
    );
    db.prepare(
      `INSERT INTO publishing_jobs (owner_uid, channel_id, content_id, job_type, status, stage, idempotency_key, created_at, updated_at)
       VALUES ('user_a_uid', ?, ?, 'render', 'pending', 'queued', 'pause-job-1', ?, ?)`,
    ).run(channelId, queuedId, now, now);

    const paused = pauseOrResumeAutomation(db, 'user_a_uid', channelId, {
      action: 'pause',
      scope: 'all_channels',
      cancelActiveJobs: true,
    });
    assert.equal(paused.canceled_jobs, 1);
    assert.equal(paused.canceled_projects, 1);
    assert.equal(paused.automation_enabled, false);

    const qProj = db.prepare('SELECT status FROM content_projects WHERE id = ?').get(queuedId) as { status: string };
    const rProj = db.prepare('SELECT status FROM content_projects WHERE id = ?').get(readyId) as { status: string };
    const job = db.prepare('SELECT status FROM publishing_jobs WHERE content_id = ?').get(queuedId) as { status: string };
    const settingsRow = db.prepare('SELECT automation_enabled FROM user_settings WHERE owner_uid = ?').get('user_a_uid') as {
      automation_enabled: number;
    };
    const chRow = db.prepare('SELECT agent_enabled, automation_mode FROM channels WHERE id = ?').get(channelId) as {
      agent_enabled: number;
      automation_mode: string;
    };
    assert.equal(qProj.status, 'canceled');
    assert.equal(rProj.status, 'ready', 'Pausing ongoing creation must never clobber already rendered videos');
    assert.equal(job.status, 'canceled');
    assert.equal(settingsRow.automation_enabled, 0);
    assert.equal(chRow.agent_enabled, 0);
    assert.equal(chRow.automation_mode, 'manual');

    const resumed = pauseOrResumeAutomation(db, 'user_a_uid', channelId, {
      action: 'resume',
      scope: 'channel',
    });
    assert.equal(resumed.automation_enabled, true);
    assert.equal(resumed.agent_enabled, true);

    // 3. Gemini TTS & Transcribe fallback chain verification
    const ttsChain = buildGeminiTtsModelChain();
    assert.equal(ttsChain.includes('gemini-3.8-flash-lite-tts'), true);
    assert.equal(ttsChain.includes('gemini-3.8-flash-tts'), true);
    assert.equal(ttsChain.includes('gemini-3.1-flash-tts-preview'), true);
    assert.equal(ttsChain.includes('gemini-2.5-flash-preview-tts'), true);

    const transcribeChain = buildGeminiTranscribeModelChain();
    assert.equal(transcribeChain[0], 'gemini-3.5-transcribe');
    assert.equal(transcribeChain.includes('gemini-3.5-flash-lite'), true);
    assert.equal(transcribeChain.includes('gemini-2.5-flash'), false);
  } finally {
    setSchedulerPaused(false);
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Multi-Tenant RBAC, Emergency Stop, Audit Logs & Windows Worker Outbound Queue Lifecycle', async () => {
  const { db, tmpDir } = makeTempDb();
  const srv = await startTestServer(db);
  setSchedulerPaused(true);

  try {
    // 1. Viewer role is blocked from Channel Manager & Tenant Admin mutations
    const viewerWorkerAttempt = await fetch(`${srv.baseUrl}/api/workers/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-viewer' },
      body: JSON.stringify({ device_name: 'BlockedViewerPC' }),
    });
    assert.equal(viewerWorkerAttempt.status, 403);

    const viewerStopAttempt = await fetch(`${srv.baseUrl}/api/emergency-stop`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-viewer' },
      body: JSON.stringify({ active: true }),
    });
    assert.equal(viewerStopAttempt.status, 403);

    // 2. Tenant Admin can inspect tenant context, invite members with RBAC roles, and register a Windows worker
    const tenantRes = await fetch(`${srv.baseUrl}/api/tenant`, {
      headers: { Authorization: 'Bearer token-user-a' },
    });
    assert.equal(tenantRes.status, 200);
    const tenantJson = await tenantRes.json();
    assert.equal(tenantJson.context.role, 'Tenant Admin');
    assert.ok(Array.isArray(tenantJson.available_roles) && tenantJson.available_roles.includes('Worker'));

    const inviteRes = await fetch(`${srv.baseUrl}/api/tenant/members`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({ email: 'editor-a@example.com', role: 'Editor' }),
    });
    assert.equal(inviteRes.status, 201);
    const inviteJson = await inviteRes.json();
    assert.ok(inviteJson.members.some((m: { email: string; role: string }) => m.email === 'editor-a@example.com' && m.role === 'Editor'));

    // 3. Emergency Stop pauses pending jobs and clears cleanly
    const chRes = await fetch(`${srv.baseUrl}/api/channels`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({
        name: 'Autonomous Worker Channel',
        platform: 'youtube',
        niche_id: 2,
        content_format: 'long_video',
        default_privacy_status: 'public',
        execution_preference: 'local_worker',
        duration_seconds: 600,
      }),
    });
    assert.equal(chRes.status, 201);
    const channel = await chRes.json();
    assert.equal(channel.content_format, 'long_video');
    assert.equal(channel.default_privacy_status, 'public');
    assert.equal(channel.execution_preference, 'local_worker');

    const enqRes = await fetch(`${srv.baseUrl}/api/workers/enqueue`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({ channel_id: channel.id, job_type: 'render_local', payload: { sceneCount: 4 } }),
    });
    assert.equal(enqRes.status, 201);
    const enqJson = await enqRes.json();
    assert.equal(enqJson.execution_target, 'local_worker');

    const unauthStop = await fetch(`${srv.baseUrl}/api/emergency-stop`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ active: true }),
    });
    assert.equal(unauthStop.status, 401);

    const stopOn = await fetch(`${srv.baseUrl}/api/emergency-stop`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({ active: true }),
    });
    assert.equal(stopOn.status, 200);
    assert.equal((await stopOn.json()).emergency_stop, true);
    const pausedJob = db.prepare('SELECT status FROM publishing_jobs WHERE id = ?').get(enqJson.job_id) as { status: string };
    assert.equal(pausedJob.status, 'paused_emergency');

    const stopOff = await fetch(`${srv.baseUrl}/api/emergency-stop`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({ active: false }),
    });
    assert.equal(stopOff.status, 200);
    const resumedJob = db.prepare('SELECT status FROM publishing_jobs WHERE id = ?').get(enqJson.job_id) as { status: string };
    assert.equal(resumedJob.status, 'pending');

    // 4. Register worker token, verify Worker token is blocked from /api/channels, and verify atomic lease/heartbeat/complete
    const regRes = await fetch(`${srv.baseUrl}/api/workers/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({ device_name: 'Windows-RTX3060-Test' }),
    });
    assert.equal(regRes.status, 201);
    const workerReg = await regRes.json();
    assert.ok(String(workerReg.worker_token).startsWith('wkt_'));

    const workerBlockedAdmin = await fetch(`${srv.baseUrl}/api/channels`, {
      headers: { Authorization: `Bearer ${workerReg.worker_token}` },
    });
    assert.equal(workerBlockedAdmin.status, 403);

    const bundleRes = await fetch(`${srv.baseUrl}/v1/worker/bundle`, {
      headers: { Authorization: `Bearer ${workerReg.worker_token}` },
    });
    assert.equal(bundleRes.status, 200);
    const bundleJson = await bundleRes.json();
    assert.ok(bundleJson.files['worker.py']);
    assert.ok(bundleJson.files['config.py']);

    const lease1 = await fetch(`${srv.baseUrl}/v1/worker/jobs/lease`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${workerReg.worker_token}` },
      body: JSON.stringify({
        capabilities: ['render_local', 'generate_local'],
        telemetry: { gpu_name: 'Tesla T4', gpu_vram_used_mb: 128, gpu_vram_total_mb: 15360, ram_percent: 38, ollama_models: ['qwen3:8b', 'qwen3:4b'] },
      }),
    });
    assert.equal(lease1.status, 200);
    const lease1Json = await lease1.json();
    assert.equal(lease1Json.job.job_id, enqJson.job_id);
    assert.ok(lease1Json.job.lease_token);

    // Concurrent second poll must NOT double-lease the same running job
    const lease2 = await fetch(`${srv.baseUrl}/v1/worker/jobs/lease`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${workerReg.worker_token}` },
      body: JSON.stringify({ supported_job_types: ['render_local'] }),
    });
    assert.equal((await lease2.json()).job, null);

    // Uploading a subtitle artifact using kind='subtitles_srt' must normalize to file_kind='subtitle'
    const srtForm = new FormData();
    srtForm.append('lease_token', lease1Json.job.lease_token);
    srtForm.append('kind', 'subtitles_srt');
    srtForm.append('file', new Blob(['1\n00:00:00,000 --> 00:00:02,000\nHello Kaggle\n'], { type: 'text/plain' }), 'captions.srt');
    const srtUploadRes = await fetch(`${srv.baseUrl}/v1/worker/jobs/${enqJson.job_id}/upload`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${workerReg.worker_token}` },
      body: srtForm,
    });
    assert.equal(srtUploadRes.status, 200);
    const srtUploadJson = await srtUploadRes.json();
    assert.equal(srtUploadJson.file_kind, 'subtitle');
    if (srtUploadJson.path && fs.existsSync(srtUploadJson.path)) {
      fs.rmSync(srtUploadJson.path, { force: true });
    }

    const hb = await fetch(`${srv.baseUrl}/v1/worker/jobs/${enqJson.job_id}/heartbeat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${workerReg.worker_token}` },
      body: JSON.stringify({
        lease_token: lease1Json.job.lease_token,
        progress: 55,
        stage: 'ffmpeg_nvenc',
        logs: ['Checking Tesla T4 telemetry', 'Encoding 1080p stream with h264_nvenc'],
      }),
    });
    assert.equal(hb.status, 200);
    assert.equal((await hb.json()).progress, 55);

    const complete1 = await fetch(`${srv.baseUrl}/v1/worker/jobs/${enqJson.job_id}/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${workerReg.worker_token}` },
      body: JSON.stringify({
        lease_token: lease1Json.job.lease_token,
        result: { status: 'ok', duration_seconds: 42, model: 'qwen3:8b' },
      }),
    });
    assert.equal(complete1.status, 200);
    assert.equal((await complete1.json()).idempotent, false);

    // Idempotent duplicate complete must succeed cleanly without re-applying side effects
    const complete2 = await fetch(`${srv.baseUrl}/v1/worker/jobs/${enqJson.job_id}/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${workerReg.worker_token}` },
      body: JSON.stringify({
        lease_token: lease1Json.job.lease_token,
        result: { status: 'ok' },
      }),
    });
    assert.equal(complete2.status, 200);
    assert.equal((await complete2.json()).idempotent, true);

    // 5. Expired worker lease reclaim + notifications + audit trail check
    const staleJobId = Number(
      db
        .prepare(
          `INSERT INTO publishing_jobs (tenant_id, owner_uid, channel_id, job_type, execution_target, status, worker_id, lease_token, lease_expires_at, attempts, max_attempts, idempotency_key, created_at, updated_at)
           VALUES (?, 'user_a_uid', ?, 'generate_local', 'local_worker', 'running', ?, 'stale_tok', '2020-01-01T00:00:00.000Z', 1, 3, 'stale-k1', ?, ?)`,
        )
        .run(tenantJson.context.tenantId, channel.id, workerReg.device_id, new Date().toISOString(), new Date().toISOString()).lastInsertRowid,
    );
    const reclaimed = reclaimExpiredWorkerLeases(db);
    assert.equal(reclaimed, 1);
    const staleAfter = db.prepare('SELECT status, stage FROM publishing_jobs WHERE id = ?').get(staleJobId) as { status: string; stage: string };
    assert.equal(staleAfter.status, 'pending');
    assert.equal(staleAfter.stage, 'lease_expired_requeued');

    const auditRes = await fetch(`${srv.baseUrl}/api/audit-logs`, { headers: { Authorization: 'Bearer token-user-a' } });
    assert.equal(auditRes.status, 200);
    const auditLogs = await auditRes.json();
    assert.ok(auditLogs.length >= 3);
  } finally {
    setSchedulerPaused(false);
    await srv.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Long-Form 16:9, Storyteller Series Continuity, Templates, Quality Gate, RAG Isolation, QLoRA JSONL & Daily Reports', async () => {
  const { db, tmpDir } = makeTempDb();
  const safeExportDir = path.join(EXPORTS_DIR, 'user_a_uid', 'channel-qg');
  fs.mkdirSync(safeExportDir, { recursive: true });
  const emptyMp4 = path.join(safeExportDir, 'empty.mp4');
  const validMp4 = path.join(safeExportDir, 'valid.mp4');
  fs.writeFileSync(emptyMp4, Buffer.alloc(0));
  fs.writeFileSync(validMp4, Buffer.alloc(2048, 0x41));

  const mockOllama = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (req.url === '/api/tags') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ models: [{ name: 'qwen3:8b' }] }));
        return;
      }
      if (req.url === '/api/chat') {
        const isStoryteller = body.includes('recap_summary') || body.includes('Episode #');
        const payload = isStoryteller
          ? {
              title: 'Midnight Startup Files Episode',
              hook: 'At 2 AM every revenue graph froze except one hidden server.',
              script:
                'Aarav checked the terminal logs twice before realizing an autonomous backup worker was rewriting invoices across three timezones. Here is how episode continuity tracks every clue forward.',
              description: 'Episodic Hinglish tech thriller with persistent character continuity.',
              hashtags: ['#storyteller', '#hinglish', '#series', '#techstory', '#ai'],
              suggested_scenes: [
                {
                  timestamp_range: '0-10s',
                  visual_cue: 'Founder checking dark server telemetry',
                  narration_line: 'At 2 AM every revenue graph froze except one hidden server.',
                  image_search_query: 'developer dark desk analytics',
                  visual_mode: 'character',
                  key_term: 'Episode Hook',
                  term_explanation: 'Opens the continuing investigation cleanly.',
                  relevant_example: 'Server logs show unexpected midnight activity.',
                },
              ],
              chapters: [{ timestamp: '00:00', title: 'Midnight Alert', summary: 'Log discovery' }],
              claims_to_check: [],
              sourced_facts: [],
              creative_suggestions: ['Hold dramatic pause before reveal'],
              cited_source_urls: [],
              recap_summary: 'Aarav traced the 2 AM billing anomaly to a hidden worker node.',
              continuity_notes: 'Keep Aarav suspicious of the CFO and preserve the red USB drive prop.',
              next_episode_hook: 'Next episode uncovers who issued the worker token.',
              future_episode_ideas: ['Episode 2: Token Audit', 'Episode 3: The Vault'],
              characters: [{ name: 'Aarav', role: 'Lead Investigator', voice_profile: 'Charon', personality: 'Sharp and methodical' }],
            }
          : {
              title: 'Complete Guide to Local AI Workflows (16:9)',
              hook: 'Running local models alongside cloud AI saves quota and keeps raw footage private.',
              script:
                'Chapter one covers hardware allocation on a twelve gigabyte GPU. Chapter two explains hybrid routing between Gemini planning and Ollama script rewrites. Chapter three demonstrates automated quality checks before public YouTube upload.',
              description: 'Comprehensive 16:9 architecture walkthrough for hybrid local and cloud AI video pipelines.',
              hashtags: ['#longform', '#ollama', '#gemini', '#youtube', '#automation'],
              suggested_scenes: [
                {
                  timestamp_range: '0-20s',
                  visual_cue: 'Architecture overview diagram',
                  narration_line: 'Running local models alongside cloud AI saves quota and keeps raw footage private.',
                  image_search_query: 'computer workstation dual monitor',
                  visual_mode: 'photo',
                  key_term: 'Hybrid Routing',
                  term_explanation: 'Splits planning vs rewriting workloads automatically.',
                  relevant_example: 'Gemini plans weekly topics while Ollama adapts drafts locally.',
                },
              ],
              chapters: [
                { timestamp: '00:00', title: 'Hardware Architecture', summary: 'RTX 3060 sizing' },
                { timestamp: '03:00', title: 'Hybrid Routing', summary: 'Gemini + Ollama failover' },
              ],
              claims_to_check: [],
              sourced_facts: [],
              creative_suggestions: ['Show clear chapter cards'],
              cited_source_urls: [],
            };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ model: 'qwen3:8b', message: { role: 'assistant', content: JSON.stringify(payload) } }));
        return;
      }
      res.writeHead(404).end();
    });
  });

  await new Promise<void>((resolve) => mockOllama.listen(0, '127.0.0.1', () => resolve()));
  const ollamaPort = (mockOllama.address() as { port: number }).port;
  const srv = await startTestServer(db);
  const prevResendKey = config.resendApiKey;
  const prevGeminiKey = config.geminiApiKey;

  try {
    config.geminiApiKey = ''; // Force Ollama path deterministically in unit test

    await fetch(`${srv.baseUrl}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({
        llm_provider: 'ollama',
        ollama_url: `http://127.0.0.1:${ollamaPort}`,
        ollama_model: 'qwen3:8b',
      }),
    });

    const chRes = await fetch(`${srv.baseUrl}/api/channels`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({ name: 'Long-Form Studio', platform: 'youtube', niche_id: 2, content_format: 'long_video' }),
    });
    const channel = await chRes.json();

    // 1. Templates CRUD
    const tplList = await (await fetch(`${srv.baseUrl}/api/templates`, { headers: { Authorization: 'Bearer token-user-a' } })).json();
    assert.ok(tplList.some((t: { is_system: boolean }) => t.is_system));

    const createTpl = await fetch(`${srv.baseUrl}/api/templates`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({ name: '16:9 Documentary Test', content_format: 'long_video', aspect_ratio: '16:9', duration_seconds: 600 }),
    });
    assert.equal(createTpl.status, 201);
    const tpl = await createTpl.json();

    const delTpl = await fetch(`${srv.baseUrl}/api/templates/${tpl.id}`, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer token-user-a' },
    });
    assert.equal(delTpl.status, 200);

    // 2. RAG Memory Ingestion & Strict Cross-Tenant Isolation
    const tenantA = db.prepare("SELECT tenant_id FROM channels WHERE id = ?").get(channel.id) as { tenant_id: string };
    const ing = await ingestKnowledgeDocument(db, {
      tenantId: tenantA.tenant_id,
      ownerUid: 'user_a_uid',
      channelId: channel.id,
      sourceType: 'brand_note',
      title: 'RTX 3060 Hybrid Architecture Rule',
      text: 'Always use qwen3:8b for local script rewrites and reserve Gemini 2.5 Flash for deep weekly topic planning and analytics reviews.',
    });
    assert.equal(ing.insertedChunks, 1);

    const ragMatchA = await retrieveChannelRagContext(db, {
      tenantId: tenantA.tenant_id,
      ownerUid: 'user_a_uid',
      channelId: channel.id,
      query: 'qwen3:8b script rewrites Gemini analytics',
    });
    assert.equal(ragMatchA.matches.length, 1);

    const ragLeakB = await retrieveChannelRagContext(db, {
      tenantId: 'tenant_user_b_uid',
      ownerUid: 'user_b_uid',
      query: 'qwen3:8b script rewrites Gemini analytics',
    });
    assert.equal(ragLeakB.matches.length, 0, 'RAG query must enforce strict tenant_id isolation');

    // 3. Long-Form 16:9 Generation + Usage Ledger
    const lfRes = await fetch(`${srv.baseUrl}/api/long-form/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({
        channel_id: channel.id,
        topic: 'Complete Guide to Local AI Workflows',
        duration_seconds: 600,
        language: 'English',
      }),
    });
    assert.equal(lfRes.status, 201);
    const lfJson = await lfRes.json();
    assert.equal(lfJson.aspect_ratio, '16:9');
    assert.equal(lfJson.content_format, 'long_video');
    assert.ok(lfJson.rag_matches_used >= 1);

    // 4. Storyteller Series Episode Continuity (Ep 1 -> Ep 2)
    const ep1Res = await fetch(`${srv.baseUrl}/api/episodes/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({
        channel_id: channel.id,
        series_title: 'Midnight Startup Files',
        premise: 'A founder uncovers hidden midnight billing jobs on a local server.',
        language: 'Hinglish',
        format_mode: 'long_form',
        duration_seconds: 300,
      }),
    });
    assert.equal(ep1Res.status, 201);
    const ep1 = await ep1Res.json();
    assert.equal(ep1.draft.suggested_scenes.length >= 1, true);

    const ep2Res = await fetch(`${srv.baseUrl}/api/episodes/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({
        channel_id: channel.id,
        series_id: ep1.series_id,
        series_title: 'Midnight Startup Files',
        premise: 'Aarav inspects the worker token audit logs to find who started the job.',
        language: 'Hinglish',
      }),
    });
    assert.equal(ep2Res.status, 201);
    const epsList = await (await fetch(`${srv.baseUrl}/api/episodes?channel_id=${channel.id}`, { headers: { Authorization: 'Bearer token-user-a' } })).json();
    assert.equal(epsList.length, 2);
    assert.equal(epsList[0].episode_number, 1);
    assert.equal(epsList[1].episode_number, 2);

    // 5. Content Quality Gate validation
    const now = new Date().toISOString();
    const corruptProjId = Number(
      db
        .prepare(
          `INSERT INTO content_projects (tenant_id, owner_uid, channel_id, title, topic, script, description, hashtags_json, duration_seconds, rendered_path, status, created_at, updated_at)
           VALUES (?, 'user_a_uid', ?, 'Valid Title Here', 'Topic', 'Valid spoken script content for check.', 'Detailed video description over twenty characters.', '["#ai"]', 30, ?, 'ready', ?, ?)`,
        )
        .run(tenantA.tenant_id, channel.id, emptyMp4, now, now).lastInsertRowid,
    );
    const corruptQg = await runContentQualityGate(db, 'user_a_uid', corruptProjId, { persist: true, notifyOnFail: true });
    assert.equal(corruptQg.passed, false);
    assert.ok(corruptQg.issues.some((i) => i.code === 'CORRUPT_VIDEO_SIZE'));

    db.prepare('UPDATE content_projects SET rendered_path = ? WHERE id = ?').run(validMp4, corruptProjId);
    const passQg = await runContentQualityGate(db, 'user_a_uid', corruptProjId, { persist: true, notifyOnFail: false });
    assert.equal(passQg.passed, true);

    // 6. QLoRA JSONL Deduplication & Filtering
    await fetch(`${srv.baseUrl}/api/training/examples`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({
        channel_id: channel.id,
        user_prompt: 'Explain local RAG in 30s',
        ideal_output: 'RAG grounds every AI script inside your verified channel notes without hallucinations.',
        quality_score: 92,
      }),
    });
    await fetch(`${srv.baseUrl}/api/training/examples`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({
        channel_id: channel.id,
        user_prompt: 'Explain local RAG in 30s',
        ideal_output: 'Duplicate copy that should be deduplicated automatically during export.',
        quality_score: 88,
      }),
    });
    await fetch(`${srv.baseUrl}/api/training/examples`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({
        channel_id: channel.id,
        user_prompt: 'Low quality prompt',
        ideal_output: 'Low quality draft below min score threshold.',
        quality_score: 20,
      }),
    });
    const ds = exportTrainingDatasetJsonl(db, 'user_a_uid', { channelId: channel.id, minScore: 60 });
    assert.equal(ds.deduplicatedCount, 1);
    assert.ok(ds.rejectedCount >= 2);
    assert.ok(ds.jsonl.includes('Explain local RAG in 30s'));

    // 7. Daily 10:00 AM IST Email Report Digest & Duplicate-Send Prevention
    const digest = buildDailyReportDigest(db, { ownerUid: 'user_a_uid', tenantId: tenantA.tenant_id, reportDate: '2026-12-06' });
    assert.equal(digest.timezone, 'Asia/Kolkata');
    assert.equal(digest.reportDate, '2026-12-06');

    config.resendApiKey = 're_test_mock_key';
    let emailRequests = 0;
    const mockResendFetch: typeof fetch = async () => {
      emailRequests++;
      return new Response(JSON.stringify({ id: 'email_123' }), { status: 200 });
    };

    const send1 = await dispatchDailyReportForOwner(db, {
      ownerUid: 'user_a_uid',
      tenantId: tenantA.tenant_id,
      recipientEmail: 'alice@example.com',
      reportDate: '2026-12-06',
      fetchFn: mockResendFetch,
    });
    assert.equal(send1.status, 'sent');
    assert.equal(emailRequests, 1);

    // Same owner + IST date must skip without force=true
    const send2 = await dispatchDailyReportForOwner(db, {
      ownerUid: 'user_a_uid',
      tenantId: tenantA.tenant_id,
      recipientEmail: 'alice@example.com',
      reportDate: '2026-12-06',
      fetchFn: mockResendFetch,
    });
    assert.equal(send2.status, 'duplicate_skipped');
    assert.equal(emailRequests, 1);
  } finally {
    config.resendApiKey = prevResendKey;
    config.geminiApiKey = prevGeminiKey;
    await srv.close();
    await new Promise<void>((resolve) => mockOllama.close(() => resolve()));
    db.close();
    fs.rmSync(safeExportDir, { recursive: true, force: true });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Regression: Background async render reads content_format/execution_target cleanly and recovers stalled format_mode jobs', async () => {
  const { db, tmpDir } = makeTempDb();
  const srv = await startTestServer(db);
  setSchedulerPaused(false);
  const safeExportDir = path.join(EXPORTS_DIR, 'user_a_uid');

  try {
    // 1. Cloud async render path
    const chRes = await fetch(`${srv.baseUrl}/api/channels`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({
        name: 'Async Render Fix Channel',
        platform: 'youtube',
        niche_id: 2,
        content_format: 'short',
        execution_preference: 'cloud',
        duration_seconds: 15,
      }),
    });
    assert.equal(chRes.status, 201);
    const channel = await chRes.json();

    const now = new Date().toISOString();
    const draftInfo = db
      .prepare(
        `INSERT INTO content_projects (
           tenant_id, owner_uid, channel_id, title, hook, topic, language, duration_seconds,
           content_format, aspect_ratio, tone, script, description, scenes_json,
           presenter_mode, subtitle_style, approval_status, status, created_at, updated_at
         ) VALUES ('ten_user_a_uid', 'user_a_uid', ?, 'Compound Interest Basics', 'Start early.', 'Compound Interest', 'English', 12, 'short', '9:16', 'Educational', 'Compounding rewards consistency over time.', 'Short guide.', ?, 'character_only', 'Minimal', 'approved', 'draft', ?, ?)`,
      )
      .run(
        channel.id,
        JSON.stringify([
          {
            timestamp_range: '00:00-00:12',
            visual_cue: 'Animated explainer breaks down compounding',
            narration_line: 'Compounding rewards consistency over time.',
            visual_mode: 'character',
            key_term: 'Compounding',
            term_explanation: 'Returns earning extra returns every cycle.',
          },
        ]),
        now,
        now,
      );
    const contentId = Number(draftInfo.lastInsertRowid);

    // Seed a stalled render job with the exact previous SQL error and verify recoverInterruptedJobs requeues it
    const stalledJobInfo = db
      .prepare(
        `INSERT INTO publishing_jobs (
           tenant_id, owner_uid, channel_id, content_id, job_type, execution_target,
           status, stage, progress, attempts, max_attempts, error, next_retry_at,
           idempotency_key, created_at, updated_at
         ) VALUES ('ten_user_a_uid', 'user_a_uid', ?, ?, 'render', 'cloud', 'pending', 'queued_render', 0, 1, 3, 'no such column: format_mode', '2099-01-01T00:00:00.000Z', 'stalled-format-mode-fix', ?, ?)`,
      )
      .run(channel.id, contentId, now, now);
    const stalledJobId = Number(stalledJobInfo.lastInsertRowid);

    const recoveredCount = recoverInterruptedJobs(db);
    assert.ok(recoveredCount >= 1);

    const processed = await processNextPendingJob(db, false);
    assert.equal(processed, true);

    const jobAfter = db.prepare('SELECT status, stage, progress, error FROM publishing_jobs WHERE id = ?').get(stalledJobId) as {
      status: string;
      stage: string;
      progress: number;
      error: string | null;
    };
    assert.equal(jobAfter.status, 'ready');
    assert.equal(jobAfter.progress, 100);
    assert.equal(jobAfter.error, null);

    // 2. Local worker routing path must set execution_target = 'local_worker' without crashing
    const wkChRes = await fetch(`${srv.baseUrl}/api/channels`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({
        name: 'Local Worker Routed Channel',
        platform: 'youtube',
        niche_id: 2,
        content_format: 'long_video',
        execution_preference: 'local_worker',
        duration_seconds: 300,
      }),
    });
    assert.equal(wkChRes.status, 201);
    const wkChannel = await wkChRes.json();

    const regRes = await fetch(`${srv.baseUrl}/api/workers/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({ device_name: 'RTX3060-RenderTest' }),
    });
    assert.equal(regRes.status, 201);

    const wkDraftInfo = db
      .prepare(
        `INSERT INTO content_projects (
           tenant_id, owner_uid, channel_id, title, hook, topic, language, duration_seconds,
           content_format, aspect_ratio, tone, script, description, scenes_json,
           presenter_mode, subtitle_style, approval_status, status, created_at, updated_at
         ) VALUES ('ten_user_a_uid', 'user_a_uid', ?, 'Local Render Routing', 'Hook.', 'Local AI', 'English', 300, 'long_video', '16:9', 'Technical', 'Script text.', 'Desc.', '[]', 'photo_first', 'Minimal', 'approved', 'draft', ?, ?)`,
      )
      .run(wkChannel.id, now, now);
    const wkContentId = Number(wkDraftInfo.lastInsertRowid);

    const wkJobInfo = db
      .prepare(
        `INSERT INTO publishing_jobs (
           tenant_id, owner_uid, channel_id, content_id, job_type, execution_target,
           status, stage, progress, attempts, max_attempts, idempotency_key, created_at, updated_at
         ) VALUES ('ten_user_a_uid', 'user_a_uid', ?, ?, 'render', 'cloud', 'pending', 'queued_render', 0, 0, 3, 'wk-route-check-1', ?, ?)`,
      )
      .run(wkChannel.id, wkContentId, now, now);
    const wkJobId = Number(wkJobInfo.lastInsertRowid);

    const routed = await processNextPendingJob(db, false);
    assert.equal(routed, true);

    const wkJobAfter = db.prepare('SELECT status, stage, execution_target, error FROM publishing_jobs WHERE id = ?').get(wkJobId) as {
      status: string;
      stage: string;
      execution_target: string;
      error: string | null;
    };
    assert.equal(wkJobAfter.status, 'pending');
    assert.equal(wkJobAfter.stage, 'awaiting_local_worker');
    assert.equal(wkJobAfter.execution_target, 'local_worker');
    assert.equal(wkJobAfter.error, null);
  } finally {
    setSchedulerPaused(false);
    await srv.close();
    db.close();
    fs.rmSync(safeExportDir, { recursive: true, force: true });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Regression: Instagram OAuth validation, Invalid platform app hint, orphaned ready recovery, & worker asset metadata', async () => {
  setSchedulerPaused(true);
  const { db, tmpDir } = makeTempDb();
  const srv = await startTestServer(db);
  const prevMetaId = config.metaAppId;
  const prevMetaSecret = config.metaAppSecret;
  const safeAssetDir = path.join(ASSETS_DIR, 'user_a_uid');

  try {
    // 1. Create an Instagram channel
    const chRes = await fetch(`${srv.baseUrl}/api/channels`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({
        name: 'Instagram Validation Channel',
        platform: 'instagram',
        niche_id: 2,
        posts_per_day: 1,
      }),
    });
    assert.equal(chRes.status, 201);
    const channel = await chRes.json();

    // 2. Non-numeric META_APP_ID must fail loudly with 422 and Instagram App ID instructions
    config.metaAppId = 'not-a-numeric-app-id';
    config.metaAppSecret = 'secret_abc';

    const settingsBad = await (
      await fetch(`${srv.baseUrl}/api/settings`, { headers: { Authorization: 'Bearer token-user-a' } })
    ).json();
    assert.equal(settingsBad.meta_oauth_configured, true);
    assert.equal(settingsBad.meta_oauth_status.app_id_valid, false);
    assert.ok(String(settingsBad.meta_oauth_status.issue).includes('Instagram App ID'));

    const startBad = await fetch(`${srv.baseUrl}/api/oauth/instagram/start?channel_id=${channel.id}`, {
      headers: { Authorization: 'Bearer token-user-a' },
    });
    assert.equal(startBad.status, 422);
    const badJson = await startBad.json();
    assert.ok(String(badJson.detail).includes('Instagram App ID'));

    // 3. Valid numeric Instagram App ID succeeds & generates instagram.com/oauth/authorize URL with single-use state
    config.metaAppId = '123456789012345';
    const settingsGood = await (
      await fetch(`${srv.baseUrl}/api/settings`, { headers: { Authorization: 'Bearer token-user-a' } })
    ).json();
    assert.equal(settingsGood.meta_oauth_status.app_id_valid, true);
    assert.equal(settingsGood.meta_oauth_status.issue, null);

    const startGood = await fetch(`${srv.baseUrl}/api/oauth/instagram/start?channel_id=${channel.id}`, {
      headers: { Authorization: 'Bearer token-user-a' },
    });
    assert.equal(startGood.status, 200);
    const goodJson = await startGood.json();
    assert.ok(String(goodJson.auth_url).startsWith('https://www.instagram.com/oauth/authorize?'));
    const parsedAuthUrl = new URL(goodJson.auth_url);
    const state = parsedAuthUrl.searchParams.get('state') || '';
    assert.ok(state.length > 10);

    // 4. Invalid platform app error from Meta callback includes actionable setup hint
    await assert.rejects(
      () =>
        handleOAuthCallback(db, 'instagram', {
          state,
          error: 'access_denied',
          error_description: 'Invalid Request: Request parameters are invalid: Invalid platform app',
        }),
      (err: Error) =>
        err.message.includes('Invalid platform app') && err.message.includes('API setup with Instagram login'),
    );

    // 5. Orphaned status='ready' without rendered_path or staged_video_url resets safely to 'draft' in recoverInterruptedJobs & workspace restore
    const now = new Date().toISOString();
    const orphanRes = db
      .prepare(
        `INSERT INTO content_projects (
           tenant_id, owner_uid, channel_id, title, hook, topic, duration_seconds,
           script, description, approval_status, status, rendered_path, staged_video_url, created_at, updated_at
         ) VALUES ('ten_user_a_uid', 'user_a_uid', ?, 'Orphan IG Video', 'Hook', 'AI', 30, 'Script.', 'Desc.', 'approved', 'ready', NULL, NULL, ?, ?)`,
      )
      .run(channel.id, now, now);
    const orphanId = Number(orphanRes.lastInsertRowid);

    const recovered = recoverInterruptedJobs(db);
    assert.ok(recovered >= 1);
    const orphanRow = db.prepare('SELECT status FROM content_projects WHERE id = ?').get(orphanId) as { status: string };
    assert.equal(orphanRow.status, 'draft');

    // Workspace restore must not restore status='ready' when stagedVideoUrl is empty
    const restoreRes = await fetch(`${srv.baseUrl}/api/workspace/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({
        channels: [
          {
            id: 'cloud_ig_ch_orphan',
            name: 'Restored IG Channel',
            platform: 'instagram',
            nicheName: 'Technology',
          },
        ],
        drafts: [
          {
            id: 'cloud_ig_draft_orphan',
            channelId: 'cloud_ig_ch_orphan',
            title: 'Restored Unstaged IG Draft',
            topic: 'AI',
            script: 'Script text.',
            status: 'ready',
            approvalStatus: 'approved',
            stagedVideoUrl: '',
          },
        ],
      }),
    });
    assert.equal(restoreRes.status, 200);
    const restoredRow = db
      .prepare("SELECT status FROM content_projects WHERE cloud_id = 'cloud_ig_draft_orphan'")
      .get() as { status: string };
    assert.equal(restoredRow.status, 'draft');

    // 6. Worker asset download uses media_assets.metadata_json instead of non-existent filename column
    const regRes = await fetch(`${srv.baseUrl}/api/workers/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({ device_name: 'AssetCheckWorker' }),
    });
    assert.equal(regRes.status, 201);
    const workerCreds = await regRes.json();

    fs.mkdirSync(safeAssetDir, { recursive: true });
    const assetFilePath = path.join(safeAssetDir, 'test-clip-1.txt');
    fs.writeFileSync(assetFilePath, 'asset-payload-ok', 'utf-8');

    const assetIns = db
      .prepare(
        `INSERT INTO media_assets (owner_uid, channel_id, asset_type, mime_type, rights, path, metadata_json, created_at)
         VALUES ('user_a_uid', ?, 'video', 'text/plain', 'user_owned', ?, ?, ?)`,
      )
      .run(channel.id, assetFilePath, JSON.stringify({ filename: 'clip-custom.txt' }), now);
    const assetId = Number(assetIns.lastInsertRowid);

    const wkJobIns = db
      .prepare(
        `INSERT INTO publishing_jobs (
           tenant_id, owner_uid, channel_id, content_id, job_type, execution_target,
           worker_id, lease_token, lease_expires_at, status, stage, idempotency_key, created_at, updated_at
         ) VALUES ('ten_user_a_uid', 'user_a_uid', ?, ?, 'render_local', 'local_worker', ?, 'lease_tok_1', '2099-01-01T00:00:00.000Z', 'running', 'worker_leased', 'wk-asset-check-1', ?, ?)`,
      )
      .run(channel.id, orphanId, workerCreds.device_id, now, now);
    const wkJobId = Number(wkJobIns.lastInsertRowid);

    const assetDlRes = await fetch(`${srv.baseUrl}/v1/worker/jobs/${wkJobId}/assets/${assetId}`, {
      headers: { Authorization: `Bearer ${workerCreds.worker_token}` },
    });
    assert.equal(assetDlRes.status, 200);
    assert.ok((assetDlRes.headers.get('content-disposition') || '').includes('clip-custom.txt'));
    assert.equal(await assetDlRes.text(), 'asset-payload-ok');
  } finally {
    config.metaAppId = prevMetaId;
    config.metaAppSecret = prevMetaSecret;
    setSchedulerPaused(false);
    await srv.close();
    db.close();
    fs.rmSync(safeAssetDir, { recursive: true, force: true });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Alternative Instagram Publishing: Webhook Bridge, Facebook Page OAuth (graph.facebook.com), & Server Token', async () => {
  setSchedulerPaused(true);
  const { db, tmpDir } = makeTempDb();
  let capturedWebhookBody: Record<string, unknown> | null = null;
  let capturedFacebookCalls: string[] = [];

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.startsWith('https://hook.make.test/ig-reels')) {
      capturedWebhookBody = JSON.parse(String(init?.body || '{}'));
      return new Response(JSON.stringify({ id: 'wh_post_99', permalink: 'https://instagram.com/reel/wh99' }), {
        status: 200,
      });
    }
    if (url.startsWith('https://graph.instagram.com/') && url.includes('/me?')) {
      return new Response(JSON.stringify({ user_id: 'ig_srv_1', username: 'creator_direct', account_type: 'MEDIA_CREATOR' }), {
        status: 200,
      });
    }
    if (url.startsWith('https://graph.facebook.com/')) {
      capturedFacebookCalls.push(url);
      if (url.includes('/oauth/access_token')) {
        return new Response(JSON.stringify({ access_token: 'fb_sdk_short_tok', expires_in: 5184000 }), { status: 200 });
      }
      if (url.includes('/me/accounts')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 'page_sdk_1',
                name: 'SDK Linked Page',
                instagram_business_account: { id: '17841455555', username: 'sdk_creator' },
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes('/media_publish')) {
        return new Response(JSON.stringify({ id: 'fb_ig_media_77' }), { status: 200 });
      }
      if (url.includes('/media')) {
        return new Response(JSON.stringify({ id: 'fb_container_1' }), { status: 200 });
      }
      if (url.includes('fields=status_code')) {
        return new Response(JSON.stringify({ status_code: 'FINISHED' }), { status: 200 });
      }
      if (url.includes('fields=permalink')) {
        return new Response(JSON.stringify({ permalink: 'https://instagram.com/reel/fb77' }), { status: 200 });
      }
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  const srv = await startTestServer(db, mockFetch);
  const prevMetaId = config.metaAppId;
  const prevMetaSecret = config.metaAppSecret;
  const prevIgAppId = config.instagramAppId;
  const prevIgAppSecret = config.instagramAppSecret;
  const prevFbConfigId = config.metaFbConfigId;
  const prevIgTok = config.instagramAccessToken;

  try {
    // Turn off simulation mode for live publish verification
    await fetch(`${srv.baseUrl}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({ simulation_mode: false }),
    });

    // 1. Webhook Bridge Channel + Test Payload
    const whCh = await (
      await fetch(`${srv.baseUrl}/api/channels`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
        body: JSON.stringify({ name: 'IG Webhook Channel', platform: 'instagram', niche_id: 2 }),
      })
    ).json();

    // Private/non-https webhook must be blocked
    const badWh = await fetch(`${srv.baseUrl}/api/oauth/${whCh.id}/instagram-webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({ webhook_url: 'http://127.0.0.1:9000/hook' }),
    });
    assert.ok(badWh.status >= 400);

    const goodWh = await fetch(`${srv.baseUrl}/api/oauth/${whCh.id}/instagram-webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({ webhook_url: 'https://hook.make.test/ig-reels', label: 'Make IG Flow' }),
    });
    assert.equal(goodWh.status, 200);
    const whConn = await goodWh.json();
    assert.equal(whConn.account_type, 'WEBHOOK_BRIDGE');

    const whTestRes = await fetch(`${srv.baseUrl}/api/oauth/${whCh.id}/instagram-webhook/test`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token-user-a' },
    });
    assert.equal(whTestRes.status, 200);
    const whTestJson = await whTestRes.json();
    assert.equal(whTestJson.ok, true);
    assert.equal((capturedWebhookBody as { event?: string } | null)?.event, 'instagram.webhook.test');
    assert.equal((capturedWebhookBody as { test?: boolean } | null)?.test, true);
    assert.ok(String((capturedWebhookBody as { video_url?: string } | null)?.video_url || '').startsWith('https://'));

    const now = new Date().toISOString();
    const stagedUrl = `https://firebasestorage.googleapis.com/v0/b/${config.defaultBucket}/o/reels%2Fuser_a_uid%2Fwh-reel.mp4?alt=media`;
    const whDraftId = Number(
      db
        .prepare(
          `INSERT INTO content_projects (
             tenant_id, owner_uid, channel_id, title, hook, topic, duration_seconds,
             script, description, hashtags_json, approval_status, status, staged_video_url, created_at, updated_at
           ) VALUES ('ten_user_a_uid', 'user_a_uid', ?, 'Webhook Reel', 'Hook', 'AI', 25,
             'Webhook narration script.', 'Webhook description', '["#ai","#reels"]', 'approved', 'ready', ?, ?, ?)`,
        )
        .run(whCh.id, stagedUrl, now, now).lastInsertRowid,
    );

    seedHumanPublishApproval(db, whDraftId, 'instagram');
    const whPubRes = await fetch(`${srv.baseUrl}/api/publish/instagram/${whDraftId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({ confirm_live: true }),
    });
    assert.equal(whPubRes.status, 200);
    const whPubJson = await whPubRes.json();
    assert.equal(whPubJson.via, 'webhook_bridge');
    assert.equal(whPubJson.media_id, 'wh_post_99');
    assert.equal((capturedWebhookBody as { video_url?: string } | null)?.video_url, stagedUrl);
    assert.equal((capturedWebhookBody as { event?: string } | null)?.event, 'instagram.reel.publish');

    // 2. Separate INSTAGRAM_APP_ID vs Facebook App ID + META_FB_CONFIG_ID
    config.metaAppId = '987654321098765';
    config.metaAppSecret = 'fb_secret_test';
    config.instagramAppId = '112233445566778';
    config.instagramAppSecret = 'ig_secret_test';
    config.metaFbConfigId = '445566778899001';

    const igStartRes = await fetch(`${srv.baseUrl}/api/oauth/instagram/start?channel_id=${whCh.id}`, {
      headers: { Authorization: 'Bearer token-user-a' },
    });
    assert.equal(igStartRes.status, 200);
    const igStartJson = await igStartRes.json();
    assert.ok(String(igStartJson.auth_url).startsWith('https://www.instagram.com/oauth/authorize'));
    assert.ok(String(igStartJson.auth_url).includes('client_id=112233445566778'));

    const fbStartRes = await fetch(`${srv.baseUrl}/api/oauth/instagram/start?channel_id=${whCh.id}&method=facebook`, {
      headers: { Authorization: 'Bearer token-user-a' },
    });
    assert.equal(fbStartRes.status, 200);
    const fbStartJson = await fbStartRes.json();
    assert.ok(String(fbStartJson.auth_url).startsWith('https://www.facebook.com/'));
    assert.ok(String(fbStartJson.auth_url).includes('client_id=987654321098765'));
    assert.ok(String(fbStartJson.auth_url).includes('config_id=445566778899001'));
    assert.ok(String(fbStartJson.auth_url).includes('override_default_response_type=true'));
    assert.ok(!String(fbStartJson.auth_url).includes('instagram_basic'));

    // Also verify user-saved meta_fb_config_id works even when META_FB_CONFIG_ID env var is empty
    config.metaFbConfigId = '';
    const badCfgPatch = await fetch(`${srv.baseUrl}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({ meta_fb_config_id: 'not-numeric' }),
    });
    assert.equal(badCfgPatch.status, 422);

    const badAppPatch = await fetch(`${srv.baseUrl}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({ meta_fb_app_id: 'bad-app-id' }),
    });
    assert.equal(badAppPatch.status, 422);

    const cfgPatch = await fetch(`${srv.baseUrl}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({ meta_fb_app_id: '2182826355974603', meta_fb_config_id: '2580070375825742' }),
    });
    assert.equal(cfgPatch.status, 200);
    const cfgSettings = await (
      await fetch(`${srv.baseUrl}/api/settings`, { headers: { Authorization: 'Bearer token-user-a' } })
    ).json();
    assert.equal(cfgSettings.meta_fb_app_id, '2182826355974603');
    assert.equal(cfgSettings.meta_fb_config_id, '2580070375825742');
    assert.equal(cfgSettings.meta_api_version, 'v23.0');
    assert.equal(cfgSettings.meta_oauth_status.fb_config_id_configured, true);
    assert.equal(cfgSettings.meta_oauth_status.fb_sdk_ready, true);

    const fbUserCfgRes = await fetch(`${srv.baseUrl}/api/oauth/instagram/start?channel_id=${whCh.id}&method=facebook`, {
      headers: { Authorization: 'Bearer token-user-a' },
    });
    assert.equal(fbUserCfgRes.status, 200);
    const fbUserCfgJson = await fbUserCfgRes.json();
    assert.ok(String(fbUserCfgJson.auth_url).includes('/v23.0/dialog/oauth'));
    assert.ok(String(fbUserCfgJson.auth_url).includes('client_id=2182826355974603'));
    assert.ok(String(fbUserCfgJson.auth_url).includes('config_id=2580070375825742'));
    assert.ok(String(fbUserCfgJson.auth_url).includes('override_default_response_type=true'));
    assert.ok(String(fbUserCfgJson.auth_url).includes('sessionInfoVersion'));

    // Verify Facebook JS SDK endpoint exchanges code WITHOUT redirect_uri
    capturedFacebookCalls = [];
    const sdkCompleteRes = await fetch(`${srv.baseUrl}/api/oauth/instagram/facebook-sdk-complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({ channel_id: whCh.id, code: 'js_sdk_code_99', app_id: '2182826355974603' }),
    });
    assert.equal(sdkCompleteRes.status, 200);
    const sdkCompleteJson = await sdkCompleteRes.json();
    assert.equal(sdkCompleteJson.connected, true);
    assert.equal(sdkCompleteJson.account_label, '@sdk_creator (FB Page)');
    const sdkTokenExchangeCall = capturedFacebookCalls.find((u) => u.includes('/oauth/access_token') && u.includes('js_sdk_code_99'));
    assert.ok(sdkTokenExchangeCall, 'expected JS SDK oauth/access_token exchange call');
    assert.ok(!sdkTokenExchangeCall.includes('redirect_uri='), 'JS SDK code exchange must omit redirect_uri');

    // Verify missing META_APP_SECRET returns actionable 503 for code exchange
    config.metaAppSecret = '';
    const noSecretRes = await fetch(`${srv.baseUrl}/api/oauth/instagram/facebook-sdk-complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({ channel_id: whCh.id, code: 'js_sdk_code_100', app_id: '2182826355974603' }),
    });
    assert.equal(noSecretRes.status, 503);
    assert.ok(String((await noSecretRes.json()).detail || '').includes('META_APP_SECRET'));
    config.metaAppSecret = 'fb_secret_test';

    // Verify Facebook Business Login callback resolves IG account via debug_token granular_scopes when /me/accounts returns empty
    const bizState = new URL(fbUserCfgJson.auth_url).searchParams.get('state') || '';
    const bizMockFetch: typeof fetch = async (input) => {
      const u = String(input);
      if (u.includes('/oauth/access_token')) {
        return new Response(JSON.stringify({ access_token: 'biz_sys_tok_1', expires_in: 5184000 }), { status: 200 });
      }
      if (u.includes('/me/accounts')) {
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }
      if (u.includes('/debug_token')) {
        return new Response(
          JSON.stringify({
            data: {
              granular_scopes: [{ scope: 'instagram_basic', target_ids: ['17841499999'] }],
            },
          }),
          { status: 200 },
        );
      }
      if (u.includes('/17841499999?')) {
        return new Response(JSON.stringify({ id: '17841499999', username: 'biz_creator' }), { status: 200 });
      }
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    };
    const bizCbResult = await handleOAuthCallback(db, 'instagram', { state: bizState, code: 'fb_code_123' }, bizMockFetch);
    assert.equal(bizCbResult.accountLabel, '@biz_creator (FB Page)');

    // Also verify /me/businesses -> owned_instagram_accounts discovery when /me/accounts and target_ids are empty
    const bizPortfolioStartRes = await fetch(`${srv.baseUrl}/api/oauth/instagram/start?channel_id=${whCh.id}&method=facebook`, {
      headers: { Authorization: 'Bearer token-user-a' },
    });
    const bizPortfolioState = new URL((await bizPortfolioStartRes.json()).auth_url).searchParams.get('state') || '';
    const bizPortfolioFetch: typeof fetch = async (input) => {
      const u = String(input);
      if (u.includes('/oauth/access_token')) {
        return new Response(JSON.stringify({ access_token: 'biz_port_tok_1', expires_in: 5184000 }), { status: 200 });
      }
      if (u.includes('/me/businesses')) {
        return new Response(JSON.stringify({ data: [{ id: '1443936207153310', name: 'Main Business' }] }), { status: 200 });
      }
      if (u.includes('/1443936207153310/owned_instagram_accounts')) {
        return new Response(JSON.stringify({ data: [{ id: '17841488888', username: 'portfolio_ig' }] }), { status: 200 });
      }
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    };
    const bizPortfolioResult = await handleOAuthCallback(
      db,
      'instagram',
      { state: bizPortfolioState, code: 'fb_code_port' },
      bizPortfolioFetch,
    );
    assert.equal(bizPortfolioResult.accountLabel, '@portfolio_ig (FB Page)');

    // Verify callback failure writes actionable error into platform_accounts.last_error & system_logs
    const errStartRes = await fetch(`${srv.baseUrl}/api/oauth/instagram/start?channel_id=${whCh.id}&method=facebook`, {
      headers: { Authorization: 'Bearer token-user-a' },
    });
    const errState = new URL((await errStartRes.json()).auth_url).searchParams.get('state') || '';
    const failFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ error: { message: 'Error validating client secret.' } }), { status: 400 });
    await assert.rejects(
      () => handleOAuthCallback(db, 'instagram', { state: errState, code: 'bad_code' }, failFetch),
      /Verify META_APP_ID and META_APP_SECRET/,
    );
    const errRow = db
      .prepare('SELECT last_error FROM platform_accounts WHERE channel_id = ?')
      .get(whCh.id) as { last_error: string };
    assert.ok(String(errRow.last_error || '').includes('Verify META_APP_ID and META_APP_SECRET'));

    const fbCh = await (
      await fetch(`${srv.baseUrl}/api/channels`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
        body: JSON.stringify({ name: 'IG FB Graph Channel', platform: 'instagram', niche_id: 2 }),
      })
    ).json();

    const fbEnc = encryptJson({
      access_token: 'fb_page_tok_abc',
      graph_host: 'graph.facebook.com',
      mode: 'facebook_oauth',
      obtained_at: now,
    });
    db.prepare(
      `UPDATE platform_accounts
       SET connected = 1, account_id = '17841400001', account_label = '@fb_linked_ig (FB Page)',
           account_type = 'FACEBOOK_GRAPH_IG', granted_scopes = 'instagram_basic,instagram_content_publish',
           token_ciphertext = ?, updated_at = ?
       WHERE channel_id = ? AND owner_uid = 'user_a_uid'`,
    ).run(fbEnc, now, fbCh.id);

    const fbDraftId = Number(
      db
        .prepare(
          `INSERT INTO content_projects (
             tenant_id, owner_uid, channel_id, title, hook, topic, duration_seconds,
             script, description, hashtags_json, approval_status, status, staged_video_url, created_at, updated_at
           ) VALUES ('ten_user_a_uid', 'user_a_uid', ?, 'FB Graph Reel', 'Hook', 'Tech', 25,
             'FB Graph narration script.', 'FB desc', '["#tech"]', 'approved', 'ready', ?, ?, ?)`,
        )
        .run(fbCh.id, stagedUrl, now, now).lastInsertRowid,
    );

    seedHumanPublishApproval(db, fbDraftId, 'instagram');
    const fbPub = await publishToInstagramReel(
      db,
      'user_a_uid',
      fbDraftId,
      { confirmLive: true, bypassQualityGate: true },
      mockFetch,
    );
    assert.equal(fbPub.media_id, 'fb_ig_media_77');
    assert.ok(capturedFacebookCalls.some((u) => u.includes('graph.facebook.com') && u.includes('/media_publish')));

    // 3. Direct Server IG Token Connect
    config.instagramAccessToken = 'IG_TEST_DIRECT_TOKEN';
    const srvTokRes = await fetch(`${srv.baseUrl}/api/oauth/${fbCh.id}/instagram-server-token`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token-user-a' },
    });
    assert.equal(srvTokRes.status, 200);
    const srvTokJson = await srvTokRes.json();
    assert.equal(srvTokJson.account_label, '@creator_direct');

    // 4. Public Meta Compliance Legal Pages (no auth required)
    const privacyRes = await fetch(`${srv.baseUrl}/privacy`);
    assert.equal(privacyRes.status, 200);
    const privacyHtml = await privacyRes.text();
    assert.ok(privacyHtml.includes('Privacy Policy'));
    assert.ok(privacyHtml.includes('instagram_content_publish'));

    const termsRes = await fetch(`${srv.baseUrl}/terms`);
    assert.equal(termsRes.status, 200);
    assert.ok((await termsRes.text()).includes('Terms of Service'));

    const deletionGetRes = await fetch(`${srv.baseUrl}/data-deletion`);
    assert.equal(deletionGetRes.status, 200);
    assert.ok((await deletionGetRes.text()).includes('User Data Deletion'));

    // Unsigned/empty Meta data-deletion callback must be rejected with 400
    const unsignedDeletionRes = await fetch(`${srv.baseUrl}/data-deletion`, { method: 'POST' });
    assert.equal(unsignedDeletionRes.status, 400);

    // Valid HMAC-SHA256 signed_request must be accepted and return confirmation metadata
    const payloadB64 = Buffer.from(
      JSON.stringify({
        algorithm: 'HMAC-SHA256',
        issued_at: Math.floor(Date.now() / 1000),
        user_id: 'meta_user_compliance_123',
      }),
      'utf8',
    ).toString('base64url');
    const sigB64 = crypto
      .createHmac('sha256', config.metaAppSecret)
      .update(payloadB64)
      .digest('base64url');
    const signedRequest = `${sigB64}.${payloadB64}`;
    const deletionPostRes = await fetch(`${srv.baseUrl}/data-deletion`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ signed_request: signedRequest }).toString(),
    });
    assert.equal(deletionPostRes.status, 200);
    const deletionPostJson = await deletionPostRes.json();
    assert.ok(String(deletionPostJson.url).includes('/data-deletion?code='));
    assert.ok(String(deletionPostJson.confirmation_code).startsWith('del_'));
  } finally {
    config.metaAppId = prevMetaId;
    config.metaAppSecret = prevMetaSecret;
    config.instagramAppId = prevIgAppId;
    config.instagramAppSecret = prevIgAppSecret;
    config.metaFbConfigId = prevFbConfigId;
    config.instagramAccessToken = prevIgTok;
    setSchedulerPaused(false);
    await srv.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Long Video Pipeline: 36000-char narration, 600s SRT/ASS sync, and segmented >8 scene 16:9 FFmpeg render', async () => {
  const { db, tmpDir } = makeTempDb();
  const srv = await startTestServer(db);
  let renderedOutputToClean = '';
  try {
    // 1. Spoken narration preserves >2600-char scripts
    const longParagraph = 'This long form deep dive explains how modern GPU kernels schedule warp memory efficiently. '.repeat(45);
    assert.ok(longParagraph.length > 3500);
    const spoken = buildSpokenNarrationScript({ scriptText: longParagraph });
    assert.ok(spoken.length > 3000, `Expected spoken script > 3000 chars, got ${spoken.length}`);

    // 2. SRT & ASS support >180s durations with karaoke timing locked to explicit scene timings
    const longScenes = Array.from({ length: 10 }, (_, idx) => ({
      timestamp_range: `${idx * 60}-${(idx + 1) * 60}s`,
      visual_cue: `Stage board ${idx + 1}`,
      narration_line: `Chapter ${idx + 1} breaks down architecture step ${idx + 1} clearly.`,
      visual_mode: 'character' as const,
      emotion: 'confident' as const,
      action: 'explaining' as const,
    }));
    const srt = buildSrtSubtitles({
      duration: 600,
      title: 'GPU Architecture Masterclass',
      hook: 'Everything you need to know about modern compute.',
      scriptText: spoken,
      suggestedScenes: longScenes,
    });
    assert.ok(srt.includes('00:09:') || srt.includes('00:10:00'), 'Expected 600s SRT timestamps reaching 00:09/00:10');

    const ass = buildStoryboardAss({
      duration: 600,
      title: 'GPU Architecture Masterclass',
      hook: 'Everything you need to know.',
      scriptText: spoken,
      suggestedScenes: longScenes,
      segments: longScenes.map((sc, i) => ({
        index: i,
        start: i * 60,
        end: (i + 1) * 60,
        main: sc.narration_line,
        cue: sc.visual_cue,
      })),
      playResX: 1280,
      playResY: 720,
      subtitleStyle: 'Bold',
    });
    assert.ok(ass.includes('PlayResX: 1280') && ass.includes('PlayResY: 720'));
    assert.ok(ass.includes('{\\kf'), 'Expected karaoke fill timing tags in ASS');

    // 3. Render a 10-scene 16:9 Long Video via segmented FFmpeg (>8 scenes)
    const chRes = await fetch(srv.baseUrl + '/api/channels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({
        name: 'Long Form Tech',
        platform: 'youtube',
        niche_id: 1,
        content_format: 'long_video',
        duration_seconds: 480,
      }),
    });
    assert.equal(chRes.status, 201);
    const channel = await chRes.json();

    const now = new Date().toISOString();
    const tenScenes = Array.from({ length: 10 }, (_, idx) => ({
      timestamp_range: `${idx * 1.5}-${(idx + 1) * 1.5}s`,
      visual_cue: `Slide ${idx + 1}`,
      narration_line: `Scene ${idx + 1} explains step ${idx + 1}.`,
      visual_mode: 'character',
      emotion: idx % 2 === 0 ? 'excited' : 'thinking',
      action: idx % 2 === 0 ? 'pointing_board' : 'presenting_data',
    }));
    const projId = Number(
      db
        .prepare(
          `INSERT INTO content_projects (
             owner_uid, channel_id, title, hook, topic, content_format, aspect_ratio, duration_seconds,
             script, description, hashtags_json, scenes_json, status, created_at, updated_at
           ) VALUES ('user_a_uid', ?, 'Segmented 16:9 Long Video', 'Deep Dive Hook', 'GPU Compute', 'long_video', '16:9', 15,
             'Full multi-scene breakdown.', 'Desc', '["#tech"]', ?, 'draft', ?, ?)`,
        )
        .run(channel.id, JSON.stringify(tenScenes), now, now).lastInsertRowid,
    );

    const renderRes = await fetch(`${srv.baseUrl}/api/content/${projId}/render`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({ include_narration: false }),
    });
    assert.equal(renderRes.status, 200);
    const rowAfter = db.prepare('SELECT rendered_path, status FROM content_projects WHERE id = ?').get(projId) as {
      rendered_path: string;
      status: string;
    };
    assert.equal(rowAfter.status, 'ready');
    assert.ok(fs.existsSync(rowAfter.rendered_path));
    renderedOutputToClean = rowAfter.rendered_path;
    const probed = await probeMediaDuration(rowAfter.rendered_path);
    assert.ok(probed !== null && probed >= 13 && probed <= 17, `Expected ~15s multi-segment video, got ${probed}`);
  } finally {
    if (renderedOutputToClean && fs.existsSync(renderedOutputToClean)) {
      fs.rmSync(renderedOutputToClean, { force: true });
    }
    await srv.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Dynamic Character Emotions, Actions, Scene Editing PATCH & Live PNG Preview Endpoint', async () => {
  const { db, tmpDir } = makeTempDb();
  const srv = await startTestServer(db);
  try {
    const svgExcited = buildCharacterExplainerFrameSvg({
      segment: {
        index: 0,
        start: 0,
        end: 10,
        main: 'Look at these massive speedups!',
        cue: 'Celebration stage',
        visualMode: 'character',
        emotion: 'excited',
        action: 'celebrating',
      },
      totalSegments: 2,
      topic: 'AI Agents',
      poseIndex: 0,
      width: 1280,
      height: 720,
    });
    const svgThinking = buildCharacterExplainerFrameSvg({
      segment: {
        index: 1,
        start: 10,
        end: 20,
        main: 'Let us think through why that works.',
        cue: 'Thought board',
        visualMode: 'character',
        emotion: 'curious',
        action: 'thinking',
      },
      totalSegments: 2,
      topic: 'AI Agents',
      poseIndex: 1,
      width: 1280,
      height: 720,
    });
    assert.notEqual(svgExcited, svgThinking);
    assert.ok(svgExcited.includes('<svg'));

    const chRes = await fetch(srv.baseUrl + '/api/channels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({ name: 'Dynamic Host', platform: 'youtube', niche_id: 1 }),
    });
    const ch = await chRes.json();
    const now = new Date().toISOString();
    const contentId = Number(
      db
        .prepare(
          `INSERT INTO content_projects (
             owner_uid, channel_id, title, hook, topic, content_format, aspect_ratio, duration_seconds,
             script, description, hashtags_json, scenes_json, status, created_at, updated_at
           ) VALUES ('user_a_uid', ?, 'Dynamic Expressions', 'Hook', 'Creator Audio', 'long_video', '16:9', 60,
             'Scene 1 text.', 'Desc', '[]', '[{"timestamp_range":"0-30s","visual_cue":"Board","narration_line":"Hello creators","visual_mode":"character"}]',
             'draft', ?, ?)`,
        )
        .run(ch.id, now, now).lastInsertRowid,
    );

    const patchRes = await fetch(`${srv.baseUrl}/api/content/${contentId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({
        suggested_scenes: [
          {
            timestamp_range: '0-30s',
            visual_cue: 'Board with bar chart',
            narration_line: 'Hello creators',
            visual_mode: 'character',
            emotion: 'urgent',
            action: 'warning_hand',
            voice_style: 'energetic punchy',
          },
        ],
      }),
    });
    assert.equal(patchRes.status, 200);

    const listJson = await (
      await fetch(`${srv.baseUrl}/api/content`, { headers: { Authorization: 'Bearer token-user-a' } })
    ).json();
    const updatedItem = listJson.find((i: { id: number }) => i.id === contentId);
    assert.equal(updatedItem.suggested_scenes[0].emotion, 'urgent');
    assert.equal(updatedItem.suggested_scenes[0].action, 'warning_hand');
    assert.equal(updatedItem.suggested_scenes[0].voice_style, 'energetic punchy');

    const pngRes = await fetch(
      `${srv.baseUrl}/api/content/${contentId}/scenes/0/preview?emotion=excited&action=pointing_board`,
      { headers: { Authorization: 'Bearer token-user-a' } },
    );
    assert.equal(pngRes.status, 200);
    assert.equal(pngRes.headers.get('content-type'), 'image/png');
    const pngBuf = Buffer.from(await pngRes.arrayBuffer());
    assert.equal(pngBuf[0], 0x89);
    assert.equal(pngBuf[1], 0x50);
    assert.equal(pngBuf[2], 0x4e);
    assert.equal(pngBuf[3], 0x47);
  } finally {
    await srv.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Content Plan Formats (Shorts vs Long Video) & Timezone-Aware Scheduler Timer / DST Slots', async () => {
  setSchedulerPaused(true);
  const { db, tmpDir } = makeTempDb();
  const srv = await startTestServer(db);
  const prevGeminiKey = config.geminiApiKey;
  const prevGeminiModel = config.geminiModel;
  try {
    const longSpec = resolveContentFormatSpec({ contentFormat: 'long_video', durationSeconds: 600 });
    assert.equal(longSpec.aspectRatio, '16:9');
    assert.equal(longSpec.durationSeconds, 600);
    const shortSpec = resolveContentFormatSpec({ contentFormat: 'short', durationSeconds: 900 });
    assert.equal(shortSpec.aspectRatio, '9:16');
    assert.equal(shortSpec.durationSeconds, 180);

    const setTzRes = await fetch(`${srv.baseUrl}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({ timezone: 'America/New_York' }),
    });
    assert.equal(setTzRes.status, 200);
    assert.equal((await setTzRes.json()).timezone, 'America/New_York');

    const chRes = await fetch(`${srv.baseUrl}/api/channels`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({
        name: 'NY Morning Brief',
        platform: 'youtube',
        niche_id: 1,
        timezone: 'America/New_York',
        publish_window_start: '09:00',
        publish_window_end: '18:00',
        schedule_timer_time: '14:30',
        content_format: 'long_video',
        duration_seconds: 600,
      }),
    });
    assert.equal(chRes.status, 201);
    const ch = await chRes.json();
    assert.equal(ch.timezone, 'America/New_York');
    assert.equal(ch.schedule_timer_time, '14:30');
    assert.equal(ch.content_format, 'long_video');

    const statusRes = await fetch(`${srv.baseUrl}/api/scheduler/status?channel_id=${ch.id}&timezone=Asia/Tokyo`, {
      headers: { Authorization: 'Bearer token-user-a' },
    });
    assert.equal(statusRes.status, 200);
    const statusJson = await statusRes.json();
    assert.equal(statusJson.timezone, 'Asia/Tokyo');
    assert.equal(statusJson.timer.timezone, 'Asia/Tokyo');
    assert.equal(statusJson.timer.schedule_timer_time, '14:30');
    assert.ok(typeof statusJson.timer.seconds_until_next_trigger === 'number');

    const dstSlots = buildRollingWaveSlots({
      days: 4,
      postsPerDay: 1,
      publishWindowStart: '09:00',
      publishWindowEnd: '21:00',
      timezone: 'America/New_York',
      startAt: new Date('2026-03-07T06:00:00.000Z'),
    });
    assert.equal(dstSlots.length, 4);
    for (const s of dstSlots) {
      const localParts = getLocalDatePartsInTimezone(new Date(s.slotIso), 'America/New_York');
      assert.equal(localParts.hhmm, '15:00', `Expected midpoint wall clock 15:00 across DST boundary, got ${localParts.hhmm}`);
    }

    config.geminiApiKey = 'fake-key-format-test';
    config.geminiModel = 'gemini-2.5-flash';
    const planRes = await fetch(`${srv.baseUrl}/api/channels/${ch.id}/plan-month`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({
        days: 2,
        posts_per_day: 1,
        rolling_window_days: 2,
        content_format: 'long_video',
        duration_seconds: 540,
        timezone: 'America/New_York',
        auto_research: false,
        auto_render: false,
      }),
    });
    assert.equal(planRes.status, 201);
    const planJson = await planRes.json();
    const plannedRow = db
      .prepare('SELECT content_format, aspect_ratio, duration_seconds FROM content_projects WHERE id = ?')
      .get(planJson.content_ids[0]) as { content_format: string; aspect_ratio: string; duration_seconds: number };
    assert.equal(plannedRow.content_format, 'long_video');
    assert.equal(plannedRow.aspect_ratio, '16:9');
    assert.equal(plannedRow.duration_seconds, 540);
  } finally {
    setSchedulerPaused(false);
    config.geminiApiKey = prevGeminiKey;
    config.geminiModel = prevGeminiModel;
    await srv.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AI Manager Streaming Chat & Mid-Stream Stop (AbortController) Cancellation', async () => {
  const { db, tmpDir } = makeTempDb();
  const srv = await startTestServer(db);
  const prevGeminiKey = config.geminiApiKey;
  const prevGeminiModel = config.geminiModel;
  const origFetch = globalThis.fetch;
  try {
    const chRes = await fetch(`${srv.baseUrl}/api/channels`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({ name: 'Stream Test Ch', platform: 'youtube', niche_id: 1 }),
    });
    const ch = await chRes.json();

    await fetch(`${srv.baseUrl}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({
        llm_provider: 'ollama',
        ollama_url: 'https://mock-ollama.trycloudflare.com',
        ollama_model: 'llama3.2',
      }),
    });

    let enteredOllamaChat = false;
    let notifyEnteredChat: (() => void) | null = null;
    const enteredChatPromise = new Promise<void>((resolve) => {
      notifyEnteredChat = resolve;
    });
    let serverSawAbort = false;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith(srv.baseUrl)) {
        return origFetch(input, init);
      }
      if (url.endsWith('/api/tags')) {
        return new Response(JSON.stringify({ models: [{ name: 'llama3.2' }] }), { status: 200 });
      }
      if (url.endsWith('/api/generate') || url.endsWith('/api/chat')) {
        enteredOllamaChat = true;
        notifyEnteredChat?.();
        return await new Promise<Response>((_resolve, reject) => {
          const sig = init?.signal;
          if (sig?.aborted) {
            serverSawAbort = true;
            reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
            return;
          }
          sig?.addEventListener('abort', () => {
            serverSawAbort = true;
            reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
          });
        });
      }
      return origFetch(input, init);
    }) as typeof fetch;

    const ac = new AbortController();
    const streamRes = await origFetch(`${srv.baseUrl}/api/agent/chat/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({ channel_id: ch.id, message: 'Write a detailed strategy report' }),
      signal: ac.signal,
    });
    assert.equal(streamRes.status, 200);
    await enteredChatPromise;
    assert.equal(enteredOllamaChat, true);
    ac.abort();
    await new Promise((r) => setTimeout(r, 120));

    const msgs = db
      .prepare("SELECT role FROM agent_messages WHERE owner_uid = 'user_a_uid' AND channel_id = ?")
      .all(ch.id) as Array<{ role: string }>;
    assert.equal(msgs.some((m) => m.role === 'assistant'), false, 'Aborted stream must not save partial assistant reply');
    assert.equal(serverSawAbort, true, 'Upstream fetch AbortSignal should propagate on disconnect');
  } finally {
    globalThis.fetch = origFetch;
    config.geminiApiKey = prevGeminiKey;
    config.geminiModel = prevGeminiModel;
    await srv.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Regression: OllamaProvider formats network errors, SVG escapes XML before slicing, and agent preserves primary error', async () => {
  const origFetch = globalThis.fetch;
  try {
    // 1. OllamaProvider.generateJson must wrap raw TypeError: fetch failed into readable ProviderError
    globalThis.fetch = (async () => {
      throw new TypeError('fetch failed');
    }) as typeof fetch;
    const ollama = new OllamaProvider('https://offline-tunnel.trycloudflare.com', 'llama3.2:latest');
    await assert.rejects(
      () => ollama.generateJson('System', 'Hello'),
      (err: unknown) => {
        assert.ok(err instanceof ProviderError, 'Must wrap fetch failed as ProviderError');
        assert.match(err.message, /Could not connect to Ollama/i);
        return true;
      },
    );

    // 2. Character names with XML special chars (&, <, >) must not truncate mid-entity in SVG rendering
    const svg = buildCharacterExplainerFrameSvg({
      segment: {
        index: 0,
        start: 0,
        end: 5,
        main: 'Explain compound savings & growth.',
        cue: 'Savings board',
        keyTerm: 'Rule & Growth',
        termExplanation: 'Small steps compound rapidly.',
        relevantExample: 'Save 10% < monthly > gain.',
      },
      totalSegments: 4,
      topic: 'Finance & Investing',
      design: {
        ...DEFAULT_CHARACTER_DESIGN,
        characterName: 'Sam & Taylor <Pro>',
        roleTitle: 'Host & Mentor',
      },
      poseIndex: 1,
      width: 1080,
      height: 1920,
    });
    const pngBuf = new Resvg(svg, { fitTo: { mode: 'width', value: 360 } }).render().asPng();
    assert.ok(pngBuf.length > 5000, 'SVG with escaped ampersands must render cleanly via Resvg');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('Regression: Bundled Fonts Render Text Without System Fonts, Clean Word-Boundary Wrapping & WebVTT/Reference Card API', async () => {
  const { db, tmpDir } = makeTempDb();
  const srv = await startTestServer(db);
  try {
    // 1. Bundled font files and fonts dir must resolve inside workspace
    const fontsDir = resolveBundledFontsDir();
    const fontFiles = resolveVisualFontFiles();
    assert.ok(fontsDir && fs.existsSync(fontsDir), 'Bundled fonts directory must exist');
    assert.ok(fontFiles.length >= 2, 'Bundled regular + bold TTF fonts must resolve');

    // 2. Resvg with loadSystemFonts: false MUST still render visible text glyphs using bundled fontFiles
    const sampleSeg = {
      index: 0,
      start: 0,
      end: 6,
      main: 'Automate your daily content workflow with real captions and clean examples.',
      cue: 'Board explainer',
      keyTerm: 'Content Workflow',
      termExplanation: 'Automate your daily content workflow reliably.',
      relevantExample: 'Turn one topic into a scripted Short with synced subtitles.',
      emotion: 'confident' as const,
      action: 'pointing_board' as const,
    };
    const svg = buildCharacterExplainerFrameSvg({
      segment: sampleSeg,
      totalSegments: 4,
      topic: 'Creator Automation',
      design: DEFAULT_CHARACTER_DESIGN,
      poseIndex: 0,
      width: 1080,
      height: 1920,
    });
    const noFontBuf = new Resvg(svg, {
      fitTo: { mode: 'width', value: 360 },
      font: { fontFiles: [], loadSystemFonts: false },
    }).render().asPng();
    const bundledFontBuf = new Resvg(svg, {
      fitTo: { mode: 'width', value: 360 },
      font: { ...resolveResvgFontOptions(), loadSystemFonts: false },
    }).render().asPng();
    assert.ok(
      bundledFontBuf.length > noFontBuf.length + 1000,
      `Bundled font render (${bundledFontBuf.length} bytes) must contain visible glyphs compared to fontless render (${noFontBuf.length} bytes)`,
    );

    // 3. Word-boundary cleaning & HTML entity decoding (no mid-word chops or 'In practice: apply "..."')
    const teaching = deriveSceneTeachingContent(
      {
        index: 1,
        start: 6,
        end: 14,
        main: "Open-weight AI models run right on creator laptops without expensive cloud GPUs—let&#8217;s see how.",
        cue: 'Show laptop example &amp; speed stats',
      },
      'AI Models &amp; Local Workflows',
    );
    assert.ok(!teaching.termExplanation.includes('&#8217;'), 'Must decode HTML entities');
    assert.ok(!teaching.relevantExample.includes('In practice: apply'), 'Must not use awkward repetitive prefix');
    assert.ok(!teaching.keyTerm.endsWith('AI mo'), 'Must not chop mid-word');

    // 4. WebVTT builder + authenticated /subtitles?format=vtt & ?format=json + /api/batches reference fields
    const vttText = buildWebVttSubtitles({
      duration: 12,
      title: 'Local AI Short',
      hook: 'Run AI models locally without GPU rent.',
      scriptText: 'Step one downloads the quantized model. Step two generates synchronized script captions.',
    });
    assert.ok(vttText.startsWith('WEBVTT'));
    assert.ok(vttText.includes('00:00:00.000 -->'));

    const chRes = await fetch(srv.baseUrl + '/api/channels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({ name: 'Caption & Reference Ch', platform: 'youtube', niche_id: 1 }),
    });
    assert.equal(chRes.status, 201);
    const channel = await chRes.json();

    const now = new Date().toISOString();
    const projRes = db
      .prepare(
        `INSERT INTO content_projects (
          owner_uid, channel_id, batch_id, title, hook, topic, duration_seconds, script, description,
          hashtags_json, scenes_json, subtitle_style, status, created_at, updated_at
        ) VALUES ('user_a_uid', ?, 'batch_ref_vtt', 'Local AI Short', 'Run AI locally today.', 'Local AI Workflows', 12,
          'Open models run fast on CPU and GPU. They keep your drafts private.', 'Desc',
          '["#ai"]', ?, 'None', 'draft', ?, ?)`,
      )
      .run(
        channel.id,
        JSON.stringify([
          {
            timestamp_range: '0-6s',
            visual_cue: 'Show laptop benchmark card',
            narration_line: 'Open models run fast on CPU and GPU.',
            key_term: 'Local Inference',
            term_explanation: 'Run quantized models directly on your machine.',
            relevant_example: 'Llama 3.2 runs offline on an 8GB laptop.',
            emotion: 'confident',
            action: 'pointing_board',
          },
        ]),
        now,
        now,
      );
    const contentId = Number(projRes.lastInsertRowid);

    const vttRes = await fetch(`${srv.baseUrl}/api/exports/${channel.id}/${contentId}/subtitles?format=vtt`, {
      headers: { Authorization: 'Bearer token-user-a' },
    });
    assert.equal(vttRes.status, 200);
    assert.ok((vttRes.headers.get('content-type') || '').includes('text/vtt'));
    const vttBody = await vttRes.text();
    assert.ok(vttBody.startsWith('WEBVTT'));
    assert.ok(vttBody.includes('Run AI locally today.'));

    const jsonRes = await fetch(`${srv.baseUrl}/api/exports/${channel.id}/${contentId}/subtitles?format=json`, {
      headers: { Authorization: 'Bearer token-user-a' },
    });
    assert.equal(jsonRes.status, 200);
    const subJson = await jsonRes.json();
    assert.equal(subJson.content_id, contentId);
    assert.ok(subJson.vtt.startsWith('WEBVTT'));
    assert.ok(Array.isArray(subJson.segments) && subJson.segments.length >= 1);
    assert.equal(subJson.segments[0].key_term, 'Local Inference');
    assert.equal(subJson.segments[0].relevant_example, 'Llama 3.2 runs offline on an 8GB laptop.');

    const batchesRes = await fetch(`${srv.baseUrl}/api/batches`, {
      headers: { Authorization: 'Bearer token-user-a' },
    });
    assert.equal(batchesRes.status, 200);
    const batches = await batchesRes.json();
    const targetBatch = batches.find((b: { batch_id: string }) => b.batch_id === 'batch_ref_vtt');
    assert.ok(targetBatch);
    assert.equal(targetBatch.items[0].channel_id, channel.id);
    assert.ok(Array.isArray(targetBatch.items[0].suggested_scenes));
    assert.equal(targetBatch.items[0].suggested_scenes[0].relevant_example, 'Llama 3.2 runs offline on an 8GB laptop.');
  } finally {
    await srv.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Regression: Signed Media Token HTTP 206 Range Streaming & Malformed Scene JSON Preview Guard', async () => {
  const { db, tmpDir } = makeTempDb();
  const srv = await startTestServer(db);
  const safeExportDir = path.join(EXPORTS_DIR, 'user_a_uid', 'channel-range');
  fs.mkdirSync(safeExportDir, { recursive: true });
  const videoFile = path.join(safeExportDir, 'range-video.mp4');
  fs.writeFileSync(videoFile, Buffer.from('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ'));

  try {
    const chRes = await fetch(srv.baseUrl + '/api/channels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({ name: 'Stream Range Ch', platform: 'youtube', niche_id: 1 }),
    });
    assert.equal(chRes.status, 201);
    const channel = await chRes.json();

    const now = new Date().toISOString();
    const projRes = db
      .prepare(
        `INSERT INTO content_projects (
          owner_uid, channel_id, title, hook, topic, duration_seconds, script, description,
          hashtags_json, scenes_json, rendered_path, status, created_at, updated_at
        ) VALUES ('user_a_uid', ?, 'Range Video', 'Hook', 'Streaming Topic', 10, 'Script body.', 'Desc',
          '[]', 'null', ?, 'ready', ?, ?)`,
      )
      .run(channel.id, videoFile, now, now);
    const contentId = Number(projRes.lastInsertRowid);

    // 1. Scene preview with scenes_json='null' must NOT crash with 500
    const sceneRes = await fetch(`${srv.baseUrl}/api/content/${contentId}/scenes/0/preview`, {
      headers: { Authorization: 'Bearer token-user-a' },
    });
    assert.equal(sceneRes.status, 200);
    assert.equal(sceneRes.headers.get('content-type'), 'image/png');

    // 2. Signed media token enables byte-Range (206 Partial Content) streaming
    const tokenRes = await fetch(`${srv.baseUrl}/api/exports/${channel.id}/${contentId}/media-token`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token-user-a' },
    });
    assert.equal(tokenRes.status, 200);
    const { url: signedPath } = await tokenRes.json();
    assert.ok(signedPath.includes('?mt=mt1.'));

    const rangeRes = await fetch(`${srv.baseUrl}${signedPath}`, {
      headers: { Range: 'bytes=0-9' },
    });
    assert.equal(rangeRes.status, 206);
    assert.equal(await rangeRes.text(), '0123456789');

    // 3. Tampered or cross-content media token is rejected with 401
    const badRes = await fetch(`${srv.baseUrl}/api/exports/${channel.id}/${contentId + 1}?mt=${encodeURIComponent(signedPath.split('mt=')[1])}`);
    assert.equal(badRes.status, 401);
  } finally {
    fs.rmSync(safeExportDir, { recursive: true, force: true });
    await srv.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Zero-SMTP In-App Cloud Reports & Cloud Run Automatic + AI Mode activation', async () => {
  const { db, tmpDir } = makeTempDb();
  let wakeups = 0;
  const verifier: TokenVerifier = async (token) => {
    if (token === 'token-user-a') {
      return { uid: 'user_a_uid', email: 'alice@example.com', emailVerified: true, name: 'Alice', authProvider: 'google.com' };
    }
    if (token === 'token-admin') {
      return { uid: 'admin_uid', email: 'admin@example.com', emailVerified: true, name: 'Admin', role: 'admin', authProvider: 'google.com' };
    }
    throw new Error('Unauthorized');
  };
  const srv = createStudioApp(db, {
    tokenVerifier: verifier,
    onAutomationWakeup: () => {
      wakeups++;
    },
  });
  await new Promise<void>((resolve) => {
    const httpSrv = http.createServer(srv);
    httpSrv.listen(0, '127.0.0.1', () => {
      const addr = httpSrv.address() as { port: number };
      const baseUrl = `http://127.0.0.1:${addr.port}`;
      (httpSrv as unknown as { baseUrl: string }).baseUrl = baseUrl;
      resolve();
    });
    (srv as unknown as { __httpSrv: http.Server }).__httpSrv = httpSrv;
  });
  const httpSrv = (srv as unknown as { __httpSrv: http.Server }).__httpSrv;
  const baseUrl = (httpSrv as unknown as { baseUrl: string }).baseUrl;

  const prevResend = config.resendApiKey;
  const prevSmtpHost = config.smtpHost;
  const prevSmtpUser = config.smtpUser;
  const prevSmtpPass = config.smtpPass;
  const prevGeminiKey = config.geminiApiKey;

  try {
    config.resendApiKey = '';
    config.smtpHost = '';
    config.smtpUser = '';
    config.smtpPass = '';
    config.geminiApiKey = 'fake-gemini-key-for-cloud-ai-test';

    // 1. Public health stays minimal; diagnostics live behind admin-only /api/admin/diagnostics
    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const healthJson = await healthRes.json();
    assert.deepEqual(healthJson, { status: 'ok' });

    const diagUnauth = await fetch(`${baseUrl}/api/admin/diagnostics`);
    assert.equal(diagUnauth.status, 401);

    const diagUser = await fetch(`${baseUrl}/api/admin/diagnostics`, {
      headers: { Authorization: 'Bearer token-user-a' },
    });
    assert.equal(diagUser.status, 403);

    const diagRes = await fetch(`${baseUrl}/api/admin/diagnostics`, {
      headers: { Authorization: 'Bearer token-admin' },
    });
    assert.equal(diagRes.status, 200);
    const diagJson = await diagRes.json();
    assert.equal(diagJson.report_delivery_mode, 'in_app');
    assert.equal(diagJson.smtp_configured, false);
    assert.equal(diagJson.ai_mode_ready, true);
    assert.ok(diagJson.effective_gemini_model);

    // 2. New channel defaults to Cloud execution
    const chRes = await fetch(`${baseUrl}/api/channels`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({
        name: 'Cloud Auto Channel',
        platform: 'youtube',
        niche_id: 1,
        execution_preference: 'local_worker',
      }),
    });
    assert.equal(chRes.status, 201);
    const ch = await chRes.json();
    assert.equal(ch.execution_preference, 'local_worker');

    const defaultCloudRes = await fetch(`${baseUrl}/api/channels`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({
        name: 'Default Cloud Channel',
        platform: 'youtube',
        niche_id: 1,
      }),
    });
    assert.equal(defaultCloudRes.status, 201);
    const defaultCloudCh = await defaultCloudRes.json();
    assert.equal(defaultCloudCh.execution_preference, 'cloud');

    // Seed a stalled awaiting_local_worker render job on ch
    const now = new Date().toISOString();
    const projId = Number(
      db
        .prepare(
          `INSERT INTO content_projects (tenant_id, owner_uid, channel_id, title, topic, script, status, created_at, updated_at)
           VALUES ('ten_user_a_uid', 'user_a_uid', ?, 'Cloud Promotion Test', 'Topic', 'Script body', 'queued', ?, ?)`,
        )
        .run(ch.id, now, now).lastInsertRowid,
    );
    const jobId = Number(
      db
        .prepare(
          `INSERT INTO publishing_jobs (tenant_id, owner_uid, channel_id, content_id, job_type, execution_target, status, stage, progress, scheduled_at, idempotency_key, created_at, updated_at)
           VALUES ('ten_user_a_uid', 'user_a_uid', ?, ?, 'render', 'local_worker', 'scheduled', 'awaiting_local_worker', 0, '2099-01-01T00:00:00.000Z', 'cloud-promote-1', ?, ?)`,
        )
        .run(ch.id, projId, now, now).lastInsertRowid,
    );

    // 3. One-click Cloud AI Auto Mode switches channels to Cloud + Auto-Pilot and promotes stalled jobs
    const aiModeRes = await fetch(`${baseUrl}/api/automation/cloud-ai-mode`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({}),
    });
    assert.equal(aiModeRes.status, 200);
    const aiModeJson = await aiModeRes.json();
    assert.equal(aiModeJson.ok, true);
    assert.equal(aiModeJson.promoted_jobs, 1);
    assert.equal(aiModeJson.report_delivery_mode, 'in_app');
    assert.equal(aiModeJson.settings.automation_enabled, 1);
    assert.ok(wakeups >= 1);

    const chAfter = db.prepare('SELECT execution_preference, automation_mode, agent_enabled, agent_auto_approve, publishing_mode, approval_required FROM channels WHERE id = ?').get(ch.id) as {
      execution_preference: string;
      automation_mode: string;
      agent_enabled: number;
      agent_auto_approve: number;
      publishing_mode: string;
      approval_required: number;
    };
    assert.equal(chAfter.execution_preference, 'cloud');
    assert.equal(chAfter.automation_mode, 'auto');
    assert.equal(chAfter.agent_enabled, 1);
    // Stage B safeguard: Review Mode remains the default until explicit Full Auto confirmation.
    assert.equal(chAfter.publishing_mode, 'review');
    assert.equal(chAfter.approval_required, 1);
    assert.equal(chAfter.agent_auto_approve, 0);

    const jobAfter = db.prepare('SELECT execution_target, stage FROM publishing_jobs WHERE id = ?').get(jobId) as {
      execution_target: string;
      stage: string;
    };
    assert.equal(jobAfter.execution_target, 'cloud');
    assert.notEqual(jobAfter.stage, 'awaiting_local_worker');

    // 4. Zero-SMTP In-App daily report works without email address or SMTP server
    const reportSendRes = await fetch(`${baseUrl}/api/reports/daily/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({ force: true }),
    });
    assert.equal(reportSendRes.status, 200);
    const reportSendJson = await reportSendRes.json();
    assert.equal(reportSendJson.status, 'stored_in_app');
    assert.equal(reportSendJson.provider, 'in_app');

    const reportsListRes = await fetch(`${baseUrl}/api/reports/daily`, {
      headers: { Authorization: 'Bearer token-user-a' },
    });
    assert.equal(reportsListRes.status, 200);
    const reportsListJson = await reportsListRes.json();
    assert.equal(reportsListJson.delivery_mode, 'in_app');
    assert.equal(reportsListJson.reports.length, 1);
    assert.ok(reportsListJson.reports[0].summary?.textBody);

    // Clear today's report and confirm 10:30 AM IST morning cron works with zero SMTP
    db.prepare('DELETE FROM daily_reports WHERE owner_uid = ?').run('user_a_uid');
    const after10AmIst = new Date('2026-12-08T05:15:00.000Z'); // 10:45 AM IST
    const sentCount = await dispatchDueMorningReportsIST(db, after10AmIst);
    assert.ok(sentCount >= 1);
  } finally {
    config.resendApiKey = prevResend;
    config.smtpHost = prevSmtpHost;
    config.smtpUser = prevSmtpUser;
    config.smtpPass = prevSmtpPass;
    config.geminiApiKey = prevGeminiKey;
    setSchedulerPaused(false);
    await new Promise<void>((resolve) => httpSrv.close(() => resolve()));
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Phase A Security: SSRF bypass protection (centralized validator, DNS lookup, redirect blocking, connectivity.ts)', async () => {
  const {
    isBlockedIpAddress,
    safeFetchExternalUrl,
    validateExternalUrlWithDns,
  } = await import('../server/urlValidation.ts');
  const { probeOllamaModels, validateOllamaUrl: connValidateOllamaUrl } = await import(
    '../server/services/connectivity.ts'
  );
  const { db, tmpDir } = makeTempDb();
  const srv = await startTestServer(db);

  try {
    // 1. connectivity.ts no longer uses a weaker duplicate validator
    assert.equal(connValidateOllamaUrl, validateOllamaUrl);

    const blockedExternal = [
      'http://127.0.0.1:11434/api/tags',
      'http://localhost:11434/api/tags',
      'http://[::1]:11434/api/tags',
      'http://0.0.0.0:11434',
      'http://[::]:11434',
      'http://169.254.169.254/latest/meta-data/',
      'http://metadata.google.internal/computeMetadata/v1/',
      'http://metadata.goog/',
      'http://10.0.0.1/admin',
      'http://172.16.5.4/internal',
      'http://192.168.1.10/status',
      'http://100.64.0.1/internal',
      'http://[::ffff:127.0.0.1]:8080/',
      'http://[::ffff:169.254.169.254]/latest/meta-data/',
      'http://[::ffff:7f00:1]/',
      'http://[fc00::1]/',
      'http://[fe80::1]/',
      'http://2130706433/',
      'http://0x7f000001/',
      'http://0177.0.0.1/',
      'http://internal-service.local/api',
      'http://db.internal/health',
      'http://router.home.arpa/',
      'file:///etc/passwd',
      'ftp://example.com/file',
      'javascript:alert(1)',
      'https://user:pass@example.com/api',
    ];
    for (const url of blockedExternal) {
      assert.throws(() => assertSafeExternalHttpUrl(url), `Expected external SSRF block for ${url}`);
    }

    // 2. validateOllamaUrl blocks metadata, private, mapped IPv6, alt notations, internal hostnames, creds
    for (const url of [
      'http://169.254.169.254/latest/meta-data',
      'http://metadata.google.internal/computeMetadata/v1/',
      'http://0.0.0.0:11434',
      'http://10.0.0.2:11434',
      'http://192.168.1.5:11434',
      'http://[::ffff:169.254.169.254]/',
      'http://[fe80::1]:11434',
      'http://2852039166/latest/meta-data',
      'http://0xa9fea9fe/latest/meta-data',
      'http://service.internal:11434',
      'https://user:pass@example-tunnel.trycloudflare.com',
      'file:///etc/passwd',
    ]) {
      assert.throws(() => validateOllamaUrl(url), `Expected Ollama SSRF block for ${url}`);
    }

    // 3. IP classification checks
    assert.equal(isBlockedIpAddress('169.254.169.254'), true);
    assert.equal(isBlockedIpAddress('::ffff:169.254.169.254'), true);
    assert.equal(isBlockedIpAddress('::ffff:10.0.0.5'), true);
    assert.equal(isBlockedIpAddress('0x7f000001'), true);
    assert.equal(isBlockedIpAddress('93.184.216.34'), false);

    // 4. DNS rebinding / private DNS resolution protection
    await assert.rejects(
      () =>
        validateExternalUrlWithDns('https://rebind.example.com/hook', {
          lookupFn: async () => [{ address: '169.254.169.254', family: 4 }],
        }),
      /blocked/i,
    );
    await assert.rejects(
      () =>
        validateExternalUrlWithDns('https://private.example.com/hook', {
          lookupFn: async () => [{ address: '10.20.30.40', family: 4 }],
        }),
      /blocked/i,
    );
    let fetched = false;
    const dnsBlockedProbe = await probeOllamaModels(
      'https://rebind-ollama.example.com',
      async () => {
        fetched = true;
        return new Response('{}', { status: 200 });
      },
      2000,
      async () => [{ address: '169.254.169.254', family: 4 }],
    );
    assert.equal(fetched, false);
    assert.equal(dnsBlockedProbe.online, false);
    assert.match(dnsBlockedProbe.error || '', /blocked/i);

    // 5. Redirect-based SSRF protection
    let redirectCalls = 0;
    await assert.rejects(
      () =>
        safeFetchExternalUrl(
          'https://public.example.com/start',
          {},
          {
            fetchFn: async () => {
              redirectCalls += 1;
              return new Response(null, {
                status: 302,
                headers: { location: 'http://169.254.169.254/latest/meta-data/' },
              });
            },
            lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
            maxRedirects: 2,
          },
        ),
      /blocked/i,
    );
    assert.equal(redirectCalls, 1);

    // 6. GET /api/ollama/models rejects metadata URL with HTTP 400
    const badModels = await fetch(
      `${srv.baseUrl}/api/ollama/models?url=${encodeURIComponent('http://169.254.169.254/latest/meta-data')}`,
      { headers: { Authorization: 'Bearer token-user-a' } },
    );
    assert.equal(badModels.status, 400);
    const badModelsJson = await badModels.json();
    assert.equal(badModelsJson.online, false);
  } finally {
    await srv.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Phase A Security: APP_SECRET fails fast in production, keeps dev fallback, and SMTP enforces TLS', async () => {
  const net = await import('node:net');
  const { resolveAppSecret, validateProductionConfig } = await import('../server/config.ts');
  const { sendSmtpEmailRaw, DAILY_REPORT_CRON, DAILY_REPORT_HOUR, DAILY_REPORT_TIMEZONE, dispatchDueMorningReportsIST } =
    await import('../server/services/reports.ts');

  const tmpSecretDir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-secret-test-'));
  try {
    // 1. Production fails fast without APP_SECRET (never falls back to disk or memory)
    assert.throws(
      () => resolveAppSecret({ env: { NODE_ENV: 'production' }, isProduction: true, dataRoot: tmpSecretDir }),
      /APP_SECRET must be set/,
    );
    assert.equal(fs.existsSync(path.join(tmpSecretDir, '.app_secret')), false);

    // 2. Production rejects too-short APP_SECRET
    assert.throws(
      () =>
        resolveAppSecret({
          env: { NODE_ENV: 'production', APP_SECRET: 'short' },
          isProduction: true,
          dataRoot: tmpSecretDir,
        }),
      /APP_SECRET must be set/,
    );
    assert.throws(() => validateProductionConfig({ NODE_ENV: 'production' }), /APP_SECRET must be set/);

    // 3. Production accepts strong env APP_SECRET and warns only when 16..31 chars
    const okStrong = resolveAppSecret({
      env: { NODE_ENV: 'production', APP_SECRET: 'a-very-strong-persistent-secret-value-123456' },
      isProduction: true,
      dataRoot: tmpSecretDir,
    });
    assert.equal(okStrong.source, 'env:APP_SECRET');
    assert.equal(okStrong.ephemeral, false);
    assert.equal(okStrong.warning, '');

    const okWarn = resolveAppSecret({
      env: { NODE_ENV: 'production', APP_SECRET: '1234567890abcdef' },
      isProduction: true,
      dataRoot: tmpSecretDir,
    });
    assert.equal(okWarn.source, 'env:APP_SECRET');
    assert.ok(okWarn.warning.length > 0);

    // 4. Local development still preserves persistent .app_secret fallback
    const devCreated = resolveAppSecret({ env: {}, isProduction: false, dataRoot: tmpSecretDir });
    assert.equal(devCreated.source, 'local-file-generated');
    const devReloaded = resolveAppSecret({ env: {}, isProduction: false, dataRoot: tmpSecretDir });
    assert.equal(devReloaded.source, 'local-file');
    assert.equal(devReloaded.secret, devCreated.secret);

    // 5. SMTP fails securely without STARTTLS and never transmits credentials over plaintext
    const receivedCommands: string[] = [];
    const smtpServer = net.createServer((sock) => {
      sock.write('220 mock.smtp.local ESMTP Ready\r\n');
      sock.on('data', (chunk) => {
        const line = chunk.toString('utf8').trim();
        receivedCommands.push(line);
        if (line.toUpperCase().startsWith('EHLO')) {
          sock.write('250-mock.smtp.local\r\n250 AUTH LOGIN\r\n');
        } else {
          sock.write('250 OK\r\n');
        }
      });
    });
    await new Promise<void>((resolve) => smtpServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = smtpServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      const secretPass = 'super-secret-smtp-password-999';
      await assert.rejects(
        () =>
          sendSmtpEmailRaw({
            host: '127.0.0.1',
            port,
            requireTls: true,
            user: 'smtp-user@example.com',
            pass: secretPass,
            from: 'sender@example.com',
            to: 'recipient@example.com',
            subject: 'TLS Enforcement Test',
            textBody: 'hello',
            htmlBody: '<p>hello</p>',
          }),
        (err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          assert.match(msg, /STARTTLS/i);
          assert.equal(msg.includes(secretPass), false);
          return true;
        },
      );
      const joined = receivedCommands.join('\n').toUpperCase();
      assert.equal(joined.includes('AUTH LOGIN'), false);
      assert.equal(joined.includes(Buffer.from(secretPass).toString('base64').toUpperCase()), false);
    } finally {
      await new Promise<void>((resolve) => smtpServer.close(() => resolve()));
    }

    // 6. Reporting schedule stays strictly 10:00 AM IST (Asia/Kolkata)
    assert.equal(DAILY_REPORT_TIMEZONE, 'Asia/Kolkata');
    assert.equal(DAILY_REPORT_HOUR, 10);
    assert.equal(DAILY_REPORT_CRON, '0 10 * * *');

    const { db, tmpDir } = makeTempDb();
    try {
      const ts = new Date().toISOString();
      db.prepare('INSERT INTO users (uid, email, email_verified, created_at, updated_at) VALUES (?, ?, 1, ?, ?)').run(
        'ist_user',
        'ist@example.com',
        ts,
        ts,
      );
      db.prepare(
        "INSERT INTO user_settings (owner_uid, timezone, daily_report_enabled, updated_at) VALUES (?, 'Asia/Kolkata', 1, ?)",
      ).run('ist_user', ts);

      // 09:59 AM IST = 04:29 UTC -> must NOT dispatch
      const before10Ist = new Date('2026-12-08T04:29:00.000Z');
      assert.equal(await dispatchDueMorningReportsIST(db, before10Ist), 0);

      // 10:00 AM IST = 04:30 UTC -> MUST dispatch
      const at10Ist = new Date('2026-12-08T04:30:00.000Z');
      assert.equal(await dispatchDueMorningReportsIST(db, at10Ist), 1);
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmpSecretDir, { recursive: true, force: true });
  }
});

test('Phase A Security: /api/health is minimal, /api/admin/diagnostics is admin-only, and Functions targets named Firestore DB at 10:00 AM IST', async () => {
  const { db, tmpDir } = makeTempDb();
  const srv = await startTestServer(db);
  try {
    // 1. Public /api/health returns only { status: 'ok' }
    const healthRes = await fetch(`${srv.baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const healthJson = await healthRes.json();
    assert.deepEqual(healthJson, { status: 'ok' });

    // 2. /api/admin/diagnostics requires auth (401) and admin role (403)
    const unauth = await fetch(`${srv.baseUrl}/api/admin/diagnostics`);
    assert.equal(unauth.status, 401);

    const nonAdmin = await fetch(`${srv.baseUrl}/api/admin/diagnostics`, {
      headers: { Authorization: 'Bearer token-user-a' },
    });
    assert.equal(nonAdmin.status, 403);

    // 3. Real bootstrapped admin can read diagnostics (HTTP 200)
    const bootRes = await fetch(`${srv.baseUrl}/api/admin/bootstrap`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        display_name: 'Phase A Admin',
        email: 'admin@contentos.in',
        password: 'AdminPass_Test_123',
        confirm_password: 'AdminPass_Test_123',
      }),
    });
    assert.equal(bootRes.status, 201);
    const bootJson = await bootRes.json();
    const adminRes = await fetch(`${srv.baseUrl}/api/admin/diagnostics`, {
      headers: { Authorization: `Bearer ${bootJson.token}` },
    });
    assert.equal(adminRes.status, 200);
    const diag = await adminRes.json();
    assert.equal(diag.daily_report_schedule?.cron, '0 10 * * *');
    assert.equal(diag.daily_report_schedule?.timezone, 'Asia/Kolkata');
    assert.equal(diag.smtp_require_tls, true);
    assert.equal(diag.firestore_database_id, 'ai-studio-universalaiconte-7279f73f-d890-477c-9074-1ba4c99ed1bd');

    // 4. Cloud Functions source targets named Firestore DB and 10:00 AM IST schedule
    const fnSrc = fs.readFileSync(path.resolve(process.cwd(), 'functions/src/index.ts'), 'utf8');
    assert.match(fnSrc, /ai-studio-universalaiconte-7279f73f-d890-477c-9074-1ba4c99ed1bd/);
    assert.match(fnSrc, /getFirestore\(app,\s*databaseId\)/);
    assert.match(fnSrc, /DAILY_REPORT_CRON\s*=\s*'0 10 \* \* \*'/);
    assert.match(fnSrc, /DAILY_REPORT_TIMEZONE\s*=\s*'Asia\/Kolkata'/);
  } finally {
    await srv.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Phase B — Gemini Gateway free-tier enforcement, paid/deprecated blocking & connectivity', async () => {
  const prevFreeTierEnv = process.env.GEMINI_FREE_TIER_ONLY;
  const prevApiKey = config.geminiApiKey;
  process.env.GEMINI_FREE_TIER_ONLY = 'true';
  resetGeminiGatewayState();
  try {
    // Paid models strictly blocked even if caller passes freeTierOnly: false
    for (const paid of ['gemini-4-carbon', 'gemini-4-neon', 'gemini-4-argon', 'veo-3', 'lyria-4', 'gemini-nano-banana-3']) {
      assert.equal(isPaidOnlyGeminiModel(paid), true, `${paid} should be classified paid`);
      assert.throws(
        () => assertGeminiModelAllowed(paid, { freeTierOnly: false }),
        (err: unknown) => (err as { code?: string; status?: number }).code === 'PAID_MODEL_BLOCKED' && (err as { status?: number }).status === 403,
      );
    }

    // Deprecated models blocked
    for (const dep of ['gemini-1.5-flash', 'gemini-2.0-flash', 'gemini-pro']) {
      assert.equal(isDeprecatedGeminiModel(dep), true, `${dep} should be deprecated`);
      assert.throws(
        () => assertGeminiModelAllowed(dep, { freeTierOnly: false }),
        (err: unknown) => (err as { code?: string; status?: number }).code === 'DEPRECATED_MODEL_BLOCKED' && (err as { status?: number }).status === 400,
      );
    }

    // Free-tier fallback chain excludes paid & deprecated models
    const chain = buildGeminiFallbackChain('gemini-4-carbon', true);
    assert.equal(chain.some((m) => isPaidOnlyGeminiModel(m)), false);
    assert.equal(chain.some((m) => isDeprecatedGeminiModel(m)), false);
    assert.equal(chain.length > 0, true);

    // Missing API key connectivity check
    const missing = await checkGeminiConnectivity({ clientOverride: null });
    assert.equal(missing.ok, false);
    assert.equal(missing.status, 'missing_key');

    // Mocked connectivity check succeeds & filters paid/deprecated models
    const fakeClient = {
      models: {
        list: async () => ({
          async *[Symbol.asyncIterator]() {
            yield { name: 'models/gemini-4-hydrogen' };
            yield { name: 'models/gemini-4-carbon' };
            yield { name: 'models/gemini-1.5-flash' };
            yield { name: 'models/gemini-helium' };
          },
        }),
      },
    } as unknown as Parameters<typeof checkGeminiConnectivity>[0]['clientOverride'];
    const okRes = await checkGeminiConnectivity({ clientOverride: fakeClient });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.status, 'connected');
    assert.deepEqual(okRes.models_sample, ['gemini-4-hydrogen', 'gemini-helium']);

    // Invalid API key error redacts any secret text
    config.geminiApiKey = 'AIzaSyFakeSecretKeyValueForPhaseBTest12345';
    const badKeyClient = {
      models: {
        list: async () => {
          throw new Error(`401 API_KEY_INVALID key=${config.geminiApiKey}`);
        },
      },
    } as unknown as Parameters<typeof checkGeminiConnectivity>[0]['clientOverride'];
    const badRes = await checkGeminiConnectivity({ clientOverride: badKeyClient });
    assert.equal(badRes.ok, false);
    assert.equal(badRes.status, 'error');
    assert.equal(String(badRes.error || '').includes(config.geminiApiKey), false);
  } finally {
    config.geminiApiKey = prevApiKey;
    if (prevFreeTierEnv === undefined) delete process.env.GEMINI_FREE_TIER_ONLY;
    else process.env.GEMINI_FREE_TIER_ONLY = prevFreeTierEnv;
    resetGeminiGatewayState();
  }
});

test('Phase B — Daily quota enforcement in usage_ledger & duplicate request-count prevention', () => {
  const { db, tmpDir } = makeTempDb();
  const prevLimit = process.env.GEMINI_DAILY_REQUEST_LIMIT;
  process.env.GEMINI_DAILY_REQUEST_LIMIT = '2';
  resetGeminiGatewayState();
  bindGeminiUsageDatabase(db);
  try {
    const initial = getGeminiQuotaStatus(db);
    assert.equal(initial.enabled, true);
    assert.equal(initial.limit, 2);
    assert.equal(initial.used_today, 0);
    assert.equal(initial.remaining, 2);
    assert.equal(initial.exhausted, false);

    // Same requestId logged twice must count ONLY once
    const first = recordGeminiUsage({
      db,
      ownerUid: 'u1',
      model: 'gemini-4-hydrogen',
      operation: 'generate_draft',
      requestId: 'req-dup-1',
      inputTokens: 100,
      outputTokens: 200,
      latencyMs: 55,
      status: 'ok',
    });
    const dup = recordGeminiUsage({
      db,
      ownerUid: 'u1',
      model: 'gemini-4-hydrogen',
      operation: 'generate_draft_expand',
      requestId: 'req-dup-1',
      inputTokens: 50,
      outputTokens: 80,
      latencyMs: 40,
      status: 'ok',
    });
    assert.equal(first, true);
    assert.equal(dup, false);
    assert.equal(getGeminiQuotaStatus(db).used_today, 1);
    assert.doesNotThrow(() => assertGeminiQuotaAvailable(db));

    // Second distinct request exhausts quota
    recordGeminiUsage({
      db,
      ownerUid: 'u1',
      model: 'gemini-4-hydrogen',
      operation: 'generate_draft',
      requestId: 'req-unique-2',
      status: 'ok',
    });
    const afterTwo = getGeminiQuotaStatus(db);
    assert.equal(afterTwo.used_today, 2);
    assert.equal(afterTwo.remaining, 0);
    assert.equal(afterTwo.exhausted, true);

    assert.throws(
      () => assertGeminiQuotaAvailable(db),
      (err: unknown) => (err as { code?: string; status?: number }).code === 'DAILY_QUOTA_EXCEEDED' && (err as { status?: number }).status === 429,
    );
  } finally {
    if (prevLimit === undefined) delete process.env.GEMINI_DAILY_REQUEST_LIMIT;
    else process.env.GEMINI_DAILY_REQUEST_LIMIT = prevLimit;
    bindGeminiUsageDatabase(null);
    resetGeminiGatewayState();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Phase B — Retry-After parsing, exponential backoff with jitter, bounded 429 retries & timeouts', async () => {
  // Retry-After header (seconds)
  assert.equal(parseRetryAfterMs({ headers: new Headers({ 'Retry-After': '3' }) }), 3000);
  // Google RPC retryDelay in error message
  assert.equal(parseRetryAfterMs(new Error('RESOURCE_EXHAUSTED retryDelay: "1.5s"')), 1500);
  // Backoff honors Retry-After override
  assert.equal(computeBackoffDelayMs({ attempt: 1, retryAfterMs: 2500 }), 2500);
  // Exponential backoff + deterministic jitter check
  assert.equal(computeBackoffDelayMs({ attempt: 1, baseDelayMs: 500, randomFn: () => 0 }), 375);
  assert.equal(computeBackoffDelayMs({ attempt: 2, baseDelayMs: 500, randomFn: () => 1 }), 1250);

  // 429 retry succeeds on 3rd attempt (bounded maxRetries: 2)
  const delays: number[] = [];
  let calls = 0;
  const okAfter429 = await withGeminiRetry(
    'test_429',
    async () => {
      calls++;
      if (calls < 3) {
        const err = Object.assign(new Error('429 RESOURCE_EXHAUSTED'), {
          status: 429,
          headers: new Headers({ 'retry-after': '0.2' }),
        });
        throw err;
      }
      return 'recovered';
    },
    {
      maxRetries: 2,
      timeoutMs: 5000,
      sleepFn: async (ms) => {
        delays.push(ms);
      },
    },
  );
  assert.equal(okAfter429.result, 'recovered');
  assert.equal(calls, 3);
  assert.equal(okAfter429.attempts, 3);
  assert.equal(delays.length, 2);

  // Non-retryable 403 does not retry
  let authCalls = 0;
  await assert.rejects(
    () =>
      withGeminiRetry(
        'test_403',
        async () => {
          authCalls++;
          throw new Error('403 API_KEY_INVALID');
        },
        { maxRetries: 3, sleepFn: async () => {} },
      ),
    (err: unknown) => (err as { code?: string; status?: number }).code === 'INVALID_API_KEY' && (err as { status?: number }).status === 403,
  );
  assert.equal(authCalls, 1);

  // Bounded retries stop after maxRetries + 1 attempts
  let always429Calls = 0;
  await assert.rejects(
    () =>
      withGeminiRetry(
        'test_bounded_429',
        async () => {
          always429Calls++;
          throw Object.assign(new Error('429 rate limit exceeded'), { status: 429 });
        },
        { maxRetries: 2, sleepFn: async () => {} },
      ),
    (err: unknown) => (err as { code?: string }).code === 'RATE_LIMITED',
  );
  assert.equal(always429Calls, 3);

  // Request timeout surfaces 504 TIMEOUT
  await assert.rejects(
    () =>
      withGeminiRetry(
        'test_timeout',
        async () => new Promise(() => {}),
        { timeoutMs: 120, maxRetries: 0, sleepFn: async () => {} },
      ),
    (err: unknown) => (err as { code?: string; status?: number }).code === 'TIMEOUT' && (err as { status?: number }).status === 504,
  );
});

test('Phase B — v1beta Interactions API audio transcription, RAG metadata, /api/ai/status & legacy Ollama gating', async () => {
  const { db, tmpDir } = makeTempDb();
  const prevLegacy = config.enableLegacyOllama;
  const prevGeminiKey = config.geminiApiKey;
  const srv = await startTestServer(db);
  try {
    // 1. Transcription uses interactions.create on v1beta with gemini-3.5-transcribe & store: false
    const transcribeChain = buildGeminiTranscribeModelChain();
    assert.equal(transcribeChain[0], 'gemini-3.5-transcribe');
    assert.equal(transcribeChain.includes('gemini-transcribe-1'), false);

    let capturedPayload: Record<string, unknown> | null = null;
    const mockAudioClient = {
      interactions: {
        create: async (payload: Record<string, unknown>) => {
          capturedPayload = payload;
          return { output_text: 'Create a short video about solar batteries.' };
        },
      },
    } as unknown as Parameters<typeof transcribeAudioBuffer>[2]['clientOverride'];

    const tr = await transcribeAudioBuffer(Buffer.from('fake-wav-bytes'), 'audio/wav', {
      clientOverride: mockAudioClient,
      requestId: 'tr-test-1',
    });
    assert.equal(tr.text, 'Create a short video about solar batteries.');
    assert.equal(tr.model, 'gemini-3.5-transcribe');
    assert.equal(capturedPayload?.model, 'gemini-3.5-transcribe');
    assert.equal(capturedPayload?.store, false);

    // SRT transcription also uses interactions.create
    const audioPath = path.join(tmpDir, 'sample.wav');
    fs.writeFileSync(audioPath, Buffer.from('fake-audio-data'));
    const srtRes = await transcribeAudioToSrt({
      audioPath,
      language: 'English',
      durationSeconds: 10,
      fallbackScript: 'Fallback script text.',
      clientOverride: {
        interactions: {
          create: async () => ({
            output_text: '1\n00:00:00,000 --> 00:00:05,000\nHello from Gemini transcribe.\n',
          }),
        },
      } as unknown as Parameters<typeof transcribeAudioToSrt>[0]['clientOverride'],
    });
    assert.equal(srtRes.engine, 'gemini_transcribe');
    assert.match(srtRes.srt, /Hello from Gemini transcribe/);

    // 2. RAG records lexical fallback truthfully (not misattributed as 'ollama')
    config.geminiApiKey = '';
    resetGeminiGatewayState();
    const ingestRes = await ingestKnowledgeDocument(db, {
      tenantId: 'tenant-1',
      ownerUid: 'user_a_uid',
      sourceType: 'note',
      title: 'Solar Guide',
      text: 'Lithium iron phosphate batteries last longer in hot climates.',
    });
    assert.equal(ingestRes.insertedChunks, 1);
    assert.equal(ingestRes.embeddingModel, 'lexical-hash-v1');
    const chunkRow = db.prepare('SELECT metadata_json FROM knowledge_chunks ORDER BY id DESC LIMIT 1').get() as { metadata_json: string };
    const chunkMeta = JSON.parse(chunkRow.metadata_json);
    assert.equal(chunkMeta.embedding_provider, 'lexical');
    assert.equal(chunkMeta.embedding_status, 'lexical_fallback');
    const ledgerRow = db.prepare("SELECT provider FROM usage_ledger WHERE operation = 'rag_ingest' ORDER BY id DESC LIMIT 1").get() as { provider: string };
    assert.equal(ledgerRow.provider, 'lexical');

    // 3. /api/ai/status requires auth and never leaks API key
    const unauthStatus = await fetch(`${srv.baseUrl}/api/ai/status`);
    assert.equal(unauthStatus.status, 401);
    config.geminiApiKey = 'AIzaSySecretNeverLeakInStatusResponse12345';
    const authStatus = await fetch(`${srv.baseUrl}/api/ai/status`, {
      headers: { Authorization: 'Bearer token-user-a' },
    });
    assert.equal(authStatus.status, 200);
    const statusText = await authStatus.text();
    assert.equal(statusText.includes(config.geminiApiKey), false);
    const statusJson = JSON.parse(statusText);
    assert.equal(statusJson.provider, 'gemini');
    assert.equal(statusJson.api_key_configured, true);
    assert.equal(statusJson.free_tier_only, true);

    // 4. Legacy Ollama routes return 503 LEGACY_OLLAMA_DISABLED when disabled
    config.enableLegacyOllama = false;
    const ollamaModelsRes = await fetch(`${srv.baseUrl}/api/ollama/models`, {
      headers: { Authorization: 'Bearer token-user-a' },
    });
    assert.equal(ollamaModelsRes.status, 503);
    const ollamaModelsJson = await ollamaModelsRes.json();
    assert.equal(ollamaModelsJson.code, 'LEGACY_OLLAMA_DISABLED');

    const ollamaTestRes = await fetch(`${srv.baseUrl}/api/ai/ollama/test`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token-user-a', 'Content-Type': 'application/json' },
      body: JSON.stringify({ ollama_url: 'http://127.0.0.1:11434' }),
    });
    assert.equal(ollamaTestRes.status, 503);

    const dashRes = await fetch(`${srv.baseUrl}/api/automation/dashboard`, {
      headers: { Authorization: 'Bearer token-user-a' },
    });
    assert.equal(dashRes.status, 200);
    const dashJson = await dashRes.json();
    assert.equal(dashJson.gemini_status?.api_key_configured, true);
    assert.equal(dashJson.gemini_status?.legacy_ollama_enabled, false);
  } finally {
    config.enableLegacyOllama = prevLegacy;
    config.geminiApiKey = prevGeminiKey;
    resetGeminiGatewayState();
    await srv.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Path confinement: strict traversal blocking, cross-container re-anchoring & worker path validation', async () => {
  // 1. resolveSafePath strictly rejects empty, null-byte, relative escape, and outside paths
  assert.throws(() => resolveSafePath(EXPORTS_DIR, ''), /escapes confined studio directory/);
  assert.throws(() => resolveSafePath(EXPORTS_DIR, 'user_a/file.mp4\0.png'), /escapes confined studio directory/);
  assert.throws(() => resolveSafePath(EXPORTS_DIR, path.join(EXPORTS_DIR, '..', '..', 'etc', 'passwd')), /escapes confined studio directory/);
  assert.throws(() => resolveSafePath(EXPORTS_DIR, '/etc/passwd'), /escapes confined studio directory/);

  // 2. resolveConfinedStudioFile safely re-anchors legitimate cross-container/Windows paths for matching owner
  const expected = path.join(EXPORTS_DIR, 'user_a_uid', 'channel-2', 'content-13.mp4');
  assert.equal(
    resolveConfinedStudioFile(EXPORTS_DIR, '/old-root/app/data/exports/user_a_uid/channel-2/content-13.mp4', { expectedOwnerUid: 'user_a_uid' }),
    expected,
  );
  assert.equal(
    resolveConfinedStudioFile(EXPORTS_DIR, 'C:\\Studio\\data\\exports\\user_a_uid\\channel-2\\content-13.mp4', { expectedOwnerUid: 'user_a_uid' }),
    expected,
  );
  // Still rejects traversal segments, arbitrary outside paths, and mismatched owner UIDs
  assert.throws(
    () => resolveConfinedStudioFile(EXPORTS_DIR, '/old-root/data/exports/user_a_uid/../user_b_uid/content-1.mp4', { expectedOwnerUid: 'user_a_uid' }),
    /escapes confined studio directory/,
  );
  assert.throws(
    () => resolveConfinedStudioFile(EXPORTS_DIR, '/old-root/data/exports/user_b_uid/channel-1/content-1.mp4', { expectedOwnerUid: 'user_a_uid' }),
    /escapes confined studio directory/,
  );
  assert.throws(
    () => resolveConfinedStudioFile(EXPORTS_DIR, '/etc/passwd', { expectedOwnerUid: 'user_a_uid' }),
    /escapes confined studio directory/,
  );

  // 3. Worker completion endpoint rejects out-of-bounds rendered_local_path with 400
  const { db, tmpDir } = makeTempDb();
  const srv = await startTestServer(db);
  try {
    const chRes = await fetch(`${srv.baseUrl}/api/channels`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({ name: 'Worker Path Guard', platform: 'youtube', niche_id: 1, execution_preference: 'local_worker' }),
    });
    assert.equal(chRes.status, 201);
    const ch = await chRes.json();

    const enqRes = await fetch(`${srv.baseUrl}/api/workers/enqueue`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({ channel_id: ch.id, job_type: 'render_local', payload: {} }),
    });
    assert.equal(enqRes.status, 201);
    const enq = await enqRes.json();

    const regRes = await fetch(`${srv.baseUrl}/api/workers/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({ device_name: 'PathGuardWorker' }),
    });
    assert.equal(regRes.status, 201);
    const reg = await regRes.json();

    const leaseRes = await fetch(`${srv.baseUrl}/v1/worker/jobs/lease`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${reg.worker_token}` },
      body: JSON.stringify({ device_id: reg.device_id }),
    });
    assert.equal(leaseRes.status, 200);
    const lease = await leaseRes.json();

    const badComplete = await fetch(`${srv.baseUrl}/v1/worker/jobs/${enq.job_id}/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${reg.worker_token}` },
      body: JSON.stringify({
        lease_token: lease.job.lease_token,
        rendered_local_path: '/etc/passwd',
        result: { status: 'ok' },
      }),
    });
    assert.equal(badComplete.status, 400);
  } finally {
    await srv.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Stage B: path confinement blocks direct cross-owner paths, symlink escapes, and encoded traversal', () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-stageb-sec-'));
  const baseDir = path.join(tmpBase, 'exports');
  const outsideDir = path.join(tmpBase, 'outside');
  fs.mkdirSync(path.join(baseDir, 'user_a_uid', 'channel-1'), { recursive: true });
  fs.mkdirSync(path.join(baseDir, 'user_b_uid', 'channel-1'), { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  const outsideSecret = path.join(outsideDir, 'secret.mp4');
  fs.writeFileSync(outsideSecret, 'outside-secret');

  const symlinkFile = path.join(baseDir, 'user_a_uid', 'channel-1', 'escape.mp4');
  const symlinkDir = path.join(baseDir, 'user_a_uid', 'linked-out');
  fs.symlinkSync(outsideSecret, symlinkFile);
  fs.symlinkSync(outsideDir, symlinkDir);

  try {
    // 1. Direct-match cross-owner path MUST be rejected when expectedOwnerUid mismatches
    const crossOwnerDirect = path.join(baseDir, 'user_b_uid', 'channel-1', 'secret.mp4');
    assert.throws(
      () => resolveConfinedStudioFile(baseDir, crossOwnerDirect, { expectedOwnerUid: 'user_a_uid' }),
      /escapes confined studio directory/,
    );

    // 2. Valid direct-match same-owner path succeeds
    const ownDirect = path.join(baseDir, 'user_a_uid', 'channel-1', 'ok.mp4');
    assert.equal(
      resolveConfinedStudioFile(baseDir, ownDirect, { expectedOwnerUid: 'user_a_uid' }),
      ownDirect,
    );

    // 3. Symlink file escape MUST be rejected by both helpers
    assert.throws(() => resolveSafePath(baseDir, symlinkFile), /escapes confined studio directory/);
    assert.throws(
      () => resolveConfinedStudioFile(baseDir, symlinkFile, { expectedOwnerUid: 'user_a_uid' }),
      /escapes confined studio directory/,
    );

    // 4. New filename placed beneath symlinked parent directory MUST be rejected
    assert.throws(
      () => resolveSafePath(baseDir, path.join(symlinkDir, 'new-file.mp4')),
      /escapes confined studio directory/,
    );

    // 5. URL-encoded and double-encoded traversal MUST be rejected
    assert.throws(
      () => resolveSafePath(baseDir, `${baseDir}/%2e%2e/outside/secret.mp4`),
      /escapes confined studio directory/,
    );
    assert.throws(
      () => resolveConfinedStudioFile(baseDir, '/old/data/exports/user_a_uid/%252e%252e/user_b_uid/secret.mp4', { expectedOwnerUid: 'user_a_uid' }),
      /escapes confined studio directory/,
    );
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test('Stage B: Review Mode hard-gates auto-approve and requires explicit confirmation for Full Auto', async () => {
  assert.equal(isFullAutoPublishingAllowed({ publishing_mode: 'review', approval_required: 0 }), false);
  assert.equal(isFullAutoPublishingAllowed({ publishing_mode: 'full_auto', approval_required: 1 }), false);
  assert.equal(isFullAutoPublishingAllowed({ publishing_mode: 'full_auto', approval_required: 0 }), true);

  const { db, tmpDir } = makeTempDb();
  const srv = await startTestServer(db);
  try {
    // 1. Creating a channel with full_auto without confirm_full_auto fails with 400
    const badCreate = await fetch(`${srv.baseUrl}/api/channels`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({
        name: 'Blocked Auto',
        platform: 'youtube',
        niche_id: 1,
        publishing_mode: 'full_auto',
      }),
    });
    assert.equal(badCreate.status, 400);

    // 2. Default channel starts in Review Mode with approval_required=1
    const okCreate = await fetch(`${srv.baseUrl}/api/channels`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({
        name: 'Review Safe Channel',
        platform: 'youtube',
        niche_id: 1,
        automation_mode: 'auto',
      }),
    });
    assert.equal(okCreate.status, 201);
    const ch = await okCreate.json();
    assert.equal(ch.publishing_mode, 'review');
    assert.equal(ch.approval_required, 1);

    // 3. Patching to full_auto without confirm_full_auto fails with 400
    const badPatch = await fetch(`${srv.baseUrl}/api/channels/${ch.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({ publishing_mode: 'full_auto' }),
    });
    assert.equal(badPatch.status, 400);

    // 4. Patching to full_auto WITH confirm_full_auto succeeds and clears approval_required
    const okPatch = await fetch(`${srv.baseUrl}/api/channels/${ch.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({ publishing_mode: 'full_auto', confirm_full_auto: true }),
    });
    assert.equal(okPatch.status, 200);
    const patched = await okPatch.json();
    assert.equal(patched.publishing_mode, 'full_auto');
    assert.equal(patched.approval_required, 0);

    // 5. Manual approval records approved_by = human:<uid>
    const now = new Date().toISOString();
    const contentId = Number(
      db
        .prepare(
          `INSERT INTO content_projects (owner_uid, channel_id, title, hook, topic, script, description, hashtags_json, approval_status, status, created_at, updated_at)
           VALUES ('user_a_uid', ?, 'Human Approved', 'Hook', 'Topic', 'Script', 'Desc', '[]', 'pending_review', 'draft', ?, ?)`,
        )
        .run(ch.id, now, now).lastInsertRowid,
    );
    const approveRes = await fetch(`${srv.baseUrl}/api/content/${contentId}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-user-a' },
      body: JSON.stringify({ approval_status: 'approved' }),
    });
    assert.equal(approveRes.status, 200);
    const approvedJson = await approveRes.json();
    assert.equal(approvedJson.approved_by, 'human:user_a_uid');

    // 6. Content list exposes gemini expiry fields cleanly
    const listRes = await fetch(`${srv.baseUrl}/api/content?channel_id=${ch.id}`, {
      headers: { Authorization: 'Bearer token-user-a' },
    });
    assert.equal(listRes.status, 200);
    const items = await listRes.json();
    assert.equal(items[0].approved_by, 'human:user_a_uid');
    assert.equal(items[0].gemini_staging_expired, false);
  } finally {
    await srv.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Stage B: Gemini staging expiration helper checks validity, expiry, and safety margin', () => {
  const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const nearExpiry = new Date(Date.now() + 2 * 60 * 1000).toISOString();
  const past = new Date(Date.now() - 10 * 60 * 1000).toISOString();

  assert.equal(isGeminiStagedFileValid({ gemini_file_uri: 'https://generativelanguage.googleapis.com/v1beta/files/1', gemini_file_expires_at: future }), true);
  assert.equal(isGeminiStagedFileValid({ gemini_file_uri: 'https://generativelanguage.googleapis.com/v1beta/files/1', gemini_file_expires_at: nearExpiry }), false);
  assert.equal(isGeminiStagedFileValid({ gemini_file_uri: 'https://generativelanguage.googleapis.com/v1beta/files/1', gemini_file_expires_at: past }), false);
  assert.equal(isGeminiStagedFileValid({ gemini_file_uri: 'https://generativelanguage.googleapis.com/v1beta/files/1', gemini_file_expires_at: null }), false);
  assert.equal(isGeminiStagedFileValid({ gemini_file_uri: '', gemini_file_expires_at: future }), false);
});

test('Stage B: SQLite backup round-trip restore verification and truthful R2 unconfigured status', async () => {
  const { db, tmpDir } = makeTempDb();
  const backupDir = path.join(tmpDir, 'backups');
  const stagingDir = path.join(tmpDir, 'staging');
  try {
    const r2Res = await backupDatabaseSnapshotToR2(db, { backupDir, label: 'stageb-test' });
    // Local snapshot succeeded & verified, while R2 truthfully reports unconfigured in dev container
    assert.equal(r2Res.integrityOk, true);
    assert.equal(r2Res.foreignKeyViolations, 0);
    assert.equal(r2Res.configured, false);
    assert.equal(r2Res.uploaded, false);
    assert.equal(r2Res.ok, false);
    assert.match(String(r2Res.reason || ''), /not configured/i);

    const backupDbPath = path.join(backupDir, r2Res.backupId, 'studio.db');
    const roundTrip = await verifyRoundTripRestore({
      backupFile: backupDbPath,
      stagingDir,
      expectedSha256: r2Res.sha256,
    });
    assert.equal(roundTrip.ok, true);
    assert.equal(roundTrip.sha256, r2Res.sha256);
    assert.ok(fs.existsSync(roundTrip.stagingDbPath));
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});





