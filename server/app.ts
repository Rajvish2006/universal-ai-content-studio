import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import express, { type NextFunction, type Request, type Response } from 'express';
import multer from 'multer';
import type Database from 'better-sqlite3';
import {
  ASSETS_DIR,
  EXPORTS_DIR,
  config,
  firebaseConfig,
  getAllowedCorsOrigins,
  redactSecrets,
  validateOllamaUrl,
} from './config.ts';
import { addOwnerLog, ensureOwnerCloudIds, getOrInitUserSettings, nowIso } from './db.ts';
import { createAuthMiddleware, type AuthedRequest, type TokenVerifier } from './auth.ts';
import { resolveSafePath } from './security.ts';
import { createLlmProvider, ProviderError } from './services/llm.ts';
import { discoverNicheTrends } from './services/research.ts';
import {
  VALID_GEMINI_TTS_VOICES,
  buildSrtSubtitles,
  cancelRenderJobProcess,
  detectMediaToolchain,
  getOwnerAssetDir,
  probeMediaDuration,
  runPersistentRenderJob,
  transcribeAudioBuffer,
} from './services/media.ts';
import { converseWithChannelAgent, runChannelAutomationAgent } from './services/agent.ts';
import {
  disconnectChannelAccount,
  getRedirectUri,
  handleOAuthCallback,
  isLegacyDeadPort8000Redirect,
  startChannelOAuth,
} from './services/oauth.ts';
import { getMediaStorageStatus, isValidDefaultBucketUrl, stageVideoToGeminiDefaultFiles } from './services/storage.ts';
import {
  createDeterministicIdempotencyKey,
  publishToInstagramReel,
  publishToYouTube,
} from './services/publishing.ts';
import { fetchChannelAnalytics } from './services/analytics.ts';
import {
  isSchedulerPaused,
  processNextPendingJob,
  setSchedulerPaused,
} from './services/scheduler.ts';
import {
  cancelBatchAndJobs,
  cancelContentAndJobs,
  createRollingBatchFromTrends,
  planChannelMonth,
} from './services/autopilot.ts';

function renderOAuthPopupResultHtml(ok: boolean, platform: string, message: string): string {
  const safePayload = JSON.stringify({
    type: ok ? 'OAUTH_AUTH_SUCCESS' : 'OAUTH_AUTH_ERROR',
    platform,
    message,
  });
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>${platform} OAuth</title></head>
<body style="font-family:system-ui,sans-serif;background:#090b11;color:#e6e8f0;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:24px;">
  <div style="max-width:440px;background:#12151f;border:1px solid #272b38;border-radius:12px;padding:24px;text-align:center;">
    <h2 style="margin:0 0 10px;">${ok ? 'Account Connected' : 'Authorization Failed'}</h2>
    <p style="color:#a4a8b8;font-size:14px;line-height:1.5;">${message.replace(/[<>&"]/g, '')}</p>
    <p style="color:#777c8d;font-size:12px;">You may close this window if it does not close automatically.</p>
  </div>
  <script>
    try {
      if (window.opener) {
        window.opener.postMessage(${safePayload}, '*');
        setTimeout(function() { window.close(); }, 600);
      }
    } catch (e) {}
  </script>
</body>
</html>`;
}

export function createStudioApp(
  db: Database.Database,
  options?: { tokenVerifier?: TokenVerifier; fetchFn?: typeof fetch },
) {
  const app = express();
  app.set('trust proxy', 1);
  const requireAuth = createAuthMiddleware(db, options?.tokenVerifier);
  const fetchFn = options?.fetchFn || fetch;

  // Restrictive CORS (never wildcard '*' on authenticated endpoints)
  app.use((req: Request, res: Response, next: NextFunction) => {
    const origin = req.headers.origin;
    const allowed = getAllowedCorsOrigins();
    if (origin && (allowed.includes(origin) || origin.endsWith('.run.app') || origin.endsWith('.ai.studio'))) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
    }
    if (req.method === 'OPTIONS') {
      return res.status(204).end();
    }
    next();
  });

  app.use(express.json({ limit: '2mb' }));

  const upload = multer({
    storage: multer.diskStorage({
      destination: (req: AuthedRequest, _file, cb) => {
        try {
          const uid = req.authUser?.uid;
          const channelId = Number(req.body?.channel_id || 0);
          if (!uid || !Number.isInteger(channelId) || channelId <= 0) {
            return cb(new Error('Valid channel_id is required'), '');
          }
          const dir = getOwnerAssetDir(uid, channelId);
          cb(null, dir);
        } catch (err) {
          cb(err instanceof Error ? err : new Error('Invalid upload target'), '');
        }
      },
      filename: (_req, file, cb) => {
        const suffix = path.extname(file.originalname || '').toLowerCase().replace(/[^a-z0-9.]/g, '');
        cb(null, `${crypto.randomBytes(12).toString('hex')}${suffix}`);
      },
    }),
    limits: { fileSize: 512 * 1024 * 1024 },
  });

  const uploadAudio = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 15 * 1024 * 1024 },
  });

  // --- Public Health Route ---
  app.get('/api/health', async (_req, res) => {
    const toolchain = await detectMediaToolchain();
    res.json({
      status: 'ok',
      firebase_configured: Boolean(firebaseConfig.projectId && firebaseConfig.apiKey),
      simulation_mode_default: config.simulationMode,
      automation_enabled_default: config.automationEnabled,
      ffmpeg_available: toolchain.ffmpegAvailable,
      nvenc_available: toolchain.nvencAvailable,
      gemini_key_configured: Boolean(config.geminiApiKey),
      gemini_model: config.geminiModel || null,
      ollama_configured: Boolean(config.ollamaUrl && config.ollamaModel),
    });
  });

  // --- Public OAuth Callbacks (state cryptographically bound to owner_uid & channel_id + single-use nonce) ---
  app.get(['/api/oauth/youtube/callback', '/api/oauth/youtube/callback/'], async (req, res) => {
    try {
      const result = await handleOAuthCallback(db, 'youtube', req.query as Record<string, string>);
      res
        .status(200)
        .type('html')
        .send(renderOAuthPopupResultHtml(true, 'youtube', `YouTube channel "${result.accountLabel}" connected.`));
    } catch (err) {
      const msg = redactSecrets(err);
      res.status(400).type('html').send(renderOAuthPopupResultHtml(false, 'youtube', msg));
    }
  });

  app.get(['/api/oauth/instagram/callback', '/api/oauth/instagram/callback/'], async (req, res) => {
    try {
      const result = await handleOAuthCallback(db, 'instagram', req.query as Record<string, string>);
      res
        .status(200)
        .type('html')
        .send(
          renderOAuthPopupResultHtml(
            true,
            'instagram',
            `Instagram professional account "${result.accountLabel}" connected.`,
          ),
        );
    } catch (err) {
      const msg = redactSecrets(err);
      res.status(400).type('html').send(renderOAuthPopupResultHtml(false, 'instagram', msg));
    }
  });

  // --- Protected Firebase Identity & Account Lifecycle ---
  app.get('/api/auth/me', requireAuth, (req: AuthedRequest, res) => {
    const u = req.authUser!;
    res.json({
      uid: u.uid,
      email: u.email,
      email_verified: u.emailVerified,
    });
  });

  app.delete('/api/account', requireAuth, async (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    if (req.body?.confirm !== 'DELETE MY ACCOUNT') {
      return res.status(400).json({ detail: 'Type "DELETE MY ACCOUNT" to confirm account data removal.' });
    }

    const connectedChannels = db
      .prepare('SELECT channel_id FROM platform_accounts WHERE owner_uid = ? AND connected = 1')
      .all(uid) as Array<{ channel_id: number }>;

    for (const row of connectedChannels) {
      await disconnectChannelAccount(db, uid, row.channel_id).catch(() => {});
    }

    const safeUid = uid.replace(/[^a-zA-Z0-9_-]/g, '_');
    const userAssetDir = resolveSafePath(ASSETS_DIR, path.join(ASSETS_DIR, safeUid));
    const userExportDir = resolveSafePath(EXPORTS_DIR, path.join(EXPORTS_DIR, safeUid));
    fs.rmSync(userAssetDir, { recursive: true, force: true });
    fs.rmSync(userExportDir, { recursive: true, force: true });

    const tx = db.transaction(() => {
      db.prepare('DELETE FROM analytics_snapshots WHERE owner_uid = ?').run(uid);
      db.prepare('DELETE FROM agent_messages WHERE owner_uid = ?').run(uid);
      db.prepare('DELETE FROM agent_runs WHERE owner_uid = ?').run(uid);
      db.prepare('DELETE FROM published_posts WHERE owner_uid = ?').run(uid);
      db.prepare('DELETE FROM publishing_jobs WHERE owner_uid = ?').run(uid);
      db.prepare('DELETE FROM media_assets WHERE owner_uid = ?').run(uid);
      db.prepare('DELETE FROM content_projects WHERE owner_uid = ?').run(uid);
      db.prepare('DELETE FROM trends WHERE owner_uid = ?').run(uid);
      db.prepare('DELETE FROM platform_accounts WHERE owner_uid = ?').run(uid);
      db.prepare('DELETE FROM oauth_nonces WHERE owner_uid = ?').run(uid);
      db.prepare('DELETE FROM channels WHERE owner_uid = ?').run(uid);
      db.prepare('DELETE FROM niches WHERE owner_uid = ?').run(uid);
      db.prepare('DELETE FROM system_logs WHERE owner_uid = ?').run(uid);
      db.prepare('DELETE FROM user_settings WHERE owner_uid = ?').run(uid);
      db.prepare('DELETE FROM users WHERE uid = ?').run(uid);
    });
    tx();

    res.json({ deleted: true });
  });

  // --- AI Models & Capabilities ---
  app.get('/api/ai/models', requireAuth, async (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const userSettings = getOrInitUserSettings(db, uid);
    const providerName = String(req.query.provider || userSettings.llm_provider || 'gemini').toLowerCase() as
      | 'gemini'
      | 'ollama';
    if (providerName !== 'gemini' && providerName !== 'ollama') {
      return res.status(422).json({ detail: 'provider must be gemini or ollama' });
    }
    try {
      const freeTierOnly = Boolean(userSettings.free_tier_only);
      const provider = createLlmProvider(providerName, {
        geminiModel: userSettings.gemini_model,
        ollamaUrl: userSettings.ollama_url,
        ollamaModel: userSettings.ollama_model,
      });
      const models = await provider.listModels({ freeTierOnly });
      res.json({
        provider: providerName,
        free_tier_only: freeTierOnly,
        configured_model: providerName === 'gemini' ? userSettings.gemini_model || config.geminiModel : userSettings.ollama_model || config.ollamaModel,
        ollama_url: userSettings.ollama_url || config.ollamaUrl,
        models,
      });
    } catch (err) {
      if (err instanceof ProviderError) {
        return res.status(err.status).json({ detail: err.message, code: err.code, models: [] });
      }
      return res.status(502).json({ detail: redactSecrets(err), models: [] });
    }
  });

  // --- Dashboard (Real Owner-Scoped Counts Only) ---
  app.get('/api/dashboard', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const userSettings = getOrInitUserSettings(db, uid);
    const todayPrefix = nowIso().slice(0, 10);

    const totalChannels = (db.prepare('SELECT COUNT(*) as c FROM channels WHERE owner_uid = ?').get(uid) as { c: number }).c;
    const connectedChannels = (
      db.prepare('SELECT COUNT(*) as c FROM platform_accounts WHERE owner_uid = ? AND connected = 1').get(uid) as { c: number }
    ).c;
    const approvedDrafts = (
      db.prepare("SELECT COUNT(*) as c FROM content_projects WHERE owner_uid = ? AND approval_status = 'approved'").get(uid) as {
        c: number;
      }
    ).c;
    const pendingReviewDrafts = (
      db.prepare("SELECT COUNT(*) as c FROM content_projects WHERE owner_uid = ? AND approval_status = 'pending_review'").get(uid) as {
        c: number;
      }
    ).c;
    const pendingJobs = (
      db
        .prepare("SELECT COUNT(*) as c FROM publishing_jobs WHERE owner_uid = ? AND status IN ('pending','running','scheduled')")
        .get(uid) as { c: number }
    ).c;
    const failedJobs = (
      db.prepare("SELECT COUNT(*) as c FROM publishing_jobs WHERE owner_uid = ? AND status = 'failed'").get(uid) as { c: number }
    ).c;
    const publishedToday = (
      db
        .prepare('SELECT COUNT(*) as c FROM published_posts WHERE owner_uid = ? AND published_at LIKE ?')
        .get(uid, `${todayPrefix}%`) as { c: number }
    ).c;

    res.json({
      total_channels: totalChannels,
      connected_channels: connectedChannels,
      approved_drafts: approvedDrafts,
      pending_review_drafts: pendingReviewDrafts,
      pending_jobs: pendingJobs,
      failed_jobs: failedJobs,
      published_today: publishedToday,
      simulation_mode: Boolean(userSettings.simulation_mode),
      automation_enabled: Boolean(userSettings.automation_enabled),
      scheduler_paused: isSchedulerPaused(),
    });
  });

  // --- Niches ---
  app.get('/api/niches', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const rows = db
      .prepare('SELECT * FROM niches WHERE owner_uid IS NULL OR owner_uid = ? ORDER BY name ASC')
      .all(uid);
    res.json(rows);
  });

  app.post('/api/niches', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const name = String(req.body?.name || '').trim();
    if (name.length < 2 || name.length > 100) {
      return res.status(422).json({ detail: 'Niche name must be between 2 and 100 characters' });
    }
    const existing = db
      .prepare('SELECT id FROM niches WHERE LOWER(name) = LOWER(?) AND (owner_uid IS NULL OR owner_uid = ?)')
      .get(name, uid);
    if (existing) {
      return res.status(409).json({ detail: 'Niche already exists' });
    }
    const info = db
      .prepare(
        `INSERT INTO niches (owner_uid, name, description, sensitivity, research_rules_json, created_at)
         VALUES (?, ?, ?, ?, '{}', ?)`,
      )
      .run(
        uid,
        name,
        String(req.body?.description || '').slice(0, 300),
        req.body?.sensitivity === 'high' ? 'high' : 'standard',
        nowIso(),
      );
    const created = db.prepare('SELECT * FROM niches WHERE id = ?').get(info.lastInsertRowid);
    res.status(201).json(created);
  });

  // --- Channels (Strictly Owner-Scoped) ---
  app.get('/api/channels', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const rows = db
      .prepare(
        `SELECT c.*,
                COALESCE(pa.connected, 0) as connected,
                COALESCE(pa.account_id, '') as account_id,
                COALESCE(pa.account_label, '') as account_label,
                COALESCE(pa.account_type, '') as account_type,
                COALESCE(pa.granted_scopes, '') as granted_scopes,
                pa.expires_at,
                pa.last_refreshed_at,
                pa.last_error
         FROM channels c
         LEFT JOIN platform_accounts pa ON pa.channel_id = c.id AND pa.owner_uid = c.owner_uid
         WHERE c.owner_uid = ?
         ORDER BY c.created_at DESC`,
      )
      .all(uid) as Array<Record<string, unknown>>;

    res.json(
      rows.map((r) => ({
        ...r,
        connected: Boolean(r.connected),
        active: Boolean(r.active),
        approval_required: Boolean(r.approval_required),
        agent_enabled: Boolean(r.agent_enabled),
        agent_auto_approve: Boolean(r.agent_auto_approve),
        preferred_times: JSON.parse(String(r.preferred_times_json || '["12:30"]')),
      })),
    );
  });

  app.post('/api/channels', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const name = String(req.body?.name || '').trim();
    const platform = String(req.body?.platform || '').toLowerCase();
    const nicheId = Number(req.body?.niche_id);
    if (!name || name.length > 160) {
      return res.status(422).json({ detail: 'Channel name is required (max 160 chars)' });
    }
    if (platform !== 'youtube' && platform !== 'instagram') {
      return res.status(422).json({ detail: 'Platform must be youtube or instagram' });
    }
    const niche = db
      .prepare('SELECT id FROM niches WHERE id = ? AND (owner_uid IS NULL OR owner_uid = ?)')
      .get(nicheId, uid);
    if (!niche) {
      return res.status(404).json({ detail: 'Selected niche not found' });
    }

    const now = nowIso();
    const preferredTimes = Array.isArray(req.body?.preferred_times) ? req.body.preferred_times.slice(0, 10) : ['12:30'];
    const contentKind = String(req.body?.content_kind || req.body?.style || 'Educational Explainer').slice(0, 80);
    const contentBrief = String(req.body?.content_brief || '').slice(0, 300);
    const preferredFeedUrl = String(req.body?.preferred_feed_url || '').slice(0, 300);
    const info = db
      .prepare(
        `INSERT INTO channels (
           owner_uid, name, platform, niche_id, language, audience, style, tone,
           content_kind, content_brief, preferred_feed_url,
           duration_seconds, subtitle_style, posts_per_day, preferred_times_json,
           publish_window_start, publish_window_end, timezone, automation_mode,
           approval_required, active, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'manual', 1, 1, ?, ?)`,
      )
      .run(
        uid,
        name,
        platform,
        nicheId,
        String(req.body?.language || 'English').slice(0, 40),
        String(req.body?.audience || '').slice(0, 200),
        contentKind,
        String(req.body?.tone || 'Clear and informative').slice(0, 80),
        contentKind,
        contentBrief,
        preferredFeedUrl,
        Math.min(180, Math.max(10, Number(req.body?.duration_seconds) || 35)),
        String(req.body?.subtitle_style || 'Bold').slice(0, 40),
        Math.min(20, Math.max(1, Number(req.body?.posts_per_day) || 1)),
        JSON.stringify(preferredTimes),
        String(req.body?.publish_window_start || '08:00').slice(0, 5),
        String(req.body?.publish_window_end || '22:00').slice(0, 5),
        String(req.body?.timezone || config.timezone).slice(0, 80),
        now,
        now,
      );

    const channelId = Number(info.lastInsertRowid);
    db.prepare(
      `INSERT INTO platform_accounts (owner_uid, channel_id, platform, connected, updated_at)
       VALUES (?, ?, ?, 0, ?)`,
    ).run(uid, channelId, platform, now);

    addOwnerLog(db, uid, 'channels', `Created ${platform} channel profile "${name}".`, channelId);
    const created = db.prepare('SELECT * FROM channels WHERE id = ? AND owner_uid = ?').get(channelId, uid);
    res.status(201).json(created);
  });

  app.patch('/api/channels/:channel_id', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const channelId = Number(req.params.channel_id);
    const channel = db.prepare('SELECT * FROM channels WHERE id = ? AND owner_uid = ?').get(channelId, uid);
    if (!channel) return res.status(404).json({ detail: 'Channel not found' });

    const updates: string[] = [];
    const params: unknown[] = [];
    const stringFields: Array<[string, number]> = [
      ['name', 160],
      ['language', 40],
      ['audience', 200],
      ['style', 80],
      ['content_kind', 80],
      ['content_brief', 300],
      ['preferred_feed_url', 300],
      ['tone', 80],
      ['timezone', 80],
      ['publish_window_start', 5],
      ['publish_window_end', 5],
      ['automation_mode', 30],
    ];
    for (const [field, maxLen] of stringFields) {
      if (typeof req.body?.[field] === 'string') {
        updates.push(`${field} = ?`);
        params.push(req.body[field].trim().slice(0, maxLen));
      }
    }
    if (typeof req.body?.posts_per_day === 'number') {
      updates.push('posts_per_day = ?');
      params.push(Math.min(20, Math.max(1, Math.round(req.body.posts_per_day))));
    }
    if (typeof req.body?.duration_seconds === 'number') {
      updates.push('duration_seconds = ?');
      params.push(Math.min(180, Math.max(10, Math.round(req.body.duration_seconds))));
    }
    if (typeof req.body?.active === 'boolean') {
      updates.push('active = ?');
      params.push(req.body.active ? 1 : 0);
    }
    if (updates.length > 0) {
      updates.push('updated_at = ?');
      params.push(nowIso(), channelId, uid);
      db.prepare(`UPDATE channels SET ${updates.join(', ')} WHERE id = ? AND owner_uid = ?`).run(...params);
    }
    res.json(db.prepare('SELECT * FROM channels WHERE id = ? AND owner_uid = ?').get(channelId, uid));
  });

  app.delete('/api/channels/:channel_id', requireAuth, async (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const channelId = Number(req.params.channel_id);
    const channel = db.prepare('SELECT id, cloud_id FROM channels WHERE id = ? AND owner_uid = ?').get(channelId, uid) as
      | { id: number; cloud_id: string | null }
      | undefined;
    if (!channel) return res.status(404).json({ detail: 'Channel not found' });

    const draftCloudIds = (
      db
        .prepare("SELECT cloud_id FROM content_projects WHERE channel_id = ? AND owner_uid = ? AND cloud_id IS NOT NULL AND cloud_id != ''")
        .all(channelId, uid) as Array<{ cloud_id: string }>
    ).map((r) => r.cloud_id);
    const trendCloudIds = (
      db
        .prepare("SELECT cloud_id FROM trends WHERE channel_id = ? AND owner_uid = ? AND cloud_id IS NOT NULL AND cloud_id != ''")
        .all(channelId, uid) as Array<{ cloud_id: string }>
    ).map((r) => r.cloud_id);
    const postCloudIds = (
      db
        .prepare("SELECT cloud_id FROM published_posts WHERE channel_id = ? AND owner_uid = ? AND cloud_id IS NOT NULL AND cloud_id != ''")
        .all(channelId, uid) as Array<{ cloud_id: string }>
    ).map((r) => r.cloud_id);

    await disconnectChannelAccount(db, uid, channelId).catch(() => {});
    db.prepare('DELETE FROM channels WHERE id = ? AND owner_uid = ?').run(channelId, uid);
    res.json({
      deleted: true,
      cloud_id: channel.cloud_id || null,
      cascade_cloud_ids: {
        drafts: draftCloudIds,
        trends: trendCloudIds,
        published: postCloudIds,
      },
    });
  });

  // --- OAuth-only Account Linking ---
  app.get('/api/oauth/:platform/start', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const platform = req.params.platform;
    if (platform !== 'youtube' && platform !== 'instagram') {
      return res.status(400).json({ detail: 'Platform must be youtube or instagram' });
    }
    const channelId = Number(req.query.channel_id);
    const originHeader = typeof req.query.origin === 'string' ? req.query.origin : `${req.protocol}://${req.get('host')}`;
    try {
      const result = startChannelOAuth(db, uid, channelId, platform, originHeader);
      res.json({ auth_url: result.authUrl, redirect_uri: result.redirectUri });
    } catch (err) {
      const status = (err as { status?: number })?.status || 400;
      res.status(status).json({
        detail: err instanceof Error ? err.message : 'OAuth start failed',
        redirect_uri: getRedirectUri(platform, originHeader),
      });
    }
  });

  app.post('/api/oauth/:channel_id/disconnect', requireAuth, async (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const channelId = Number(req.params.channel_id);
    try {
      await disconnectChannelAccount(db, uid, channelId);
      res.json({ disconnected: true });
    } catch (err) {
      const status = (err as { status?: number })?.status || 400;
      res.status(status).json({ detail: err instanceof Error ? err.message : 'Disconnect failed' });
    }
  });

  // --- Research & Review ---
  app.post('/api/trends/discover/:niche_id', requireAuth, async (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const nicheId = Number(req.params.niche_id);
    const channelId = req.body?.channel_id ? Number(req.body.channel_id) : null;
    const customFeedUrl = typeof req.body?.feed_url === 'string' ? req.body.feed_url : undefined;
    const topicQuery = typeof req.body?.topic_query === 'string' ? req.body.topic_query : undefined;
    try {
      const result = await discoverNicheTrends(db, uid, nicheId, channelId, customFeedUrl, topicQuery);
      res.json(result);
    } catch (err) {
      const status = (err as { status?: number })?.status || 400;
      res.status(status).json({ detail: err instanceof Error ? err.message : 'Discovery failed' });
    }
  });

  app.post('/api/trends/approve-batch', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const nicheId = req.body?.niche_id ? Number(req.body.niche_id) : null;
    const now = nowIso();
    const info = nicheId
      ? db
          .prepare("UPDATE trends SET review_status = 'approved', reviewed_at = ? WHERE owner_uid = ? AND niche_id = ? AND review_status = 'pending' AND verified = 1")
          .run(now, uid, nicheId)
      : db
          .prepare("UPDATE trends SET review_status = 'approved', reviewed_at = ? WHERE owner_uid = ? AND review_status = 'pending' AND verified = 1")
          .run(now, uid);
    res.json({ approved: info.changes });
  });

  app.post('/api/trends/review-batch', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const rawIds: unknown[] = Array.isArray(req.body?.trend_ids) ? req.body.trend_ids : [];
    const trendIds = Array.from(new Set(rawIds.map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0))).slice(0, 100);
    const status = String(req.body?.review_status || '');
    if (trendIds.length === 0) {
      return res.status(422).json({ detail: 'Select at least one source item.' });
    }
    if (!['pending', 'approved', 'rejected'].includes(status)) {
      return res.status(422).json({ detail: 'review_status must be pending, approved, or rejected' });
    }
    const placeholders = trendIds.map(() => '?').join(',');
    const info = db
      .prepare(`UPDATE trends SET review_status = ?, reviewed_at = ? WHERE owner_uid = ? AND id IN (${placeholders})`)
      .run(status, nowIso(), uid, ...trendIds);
    res.json({ updated: info.changes, review_status: status });
  });

  app.post('/api/trends/create-batch', requireAuth, async (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const channelId = Number(req.body?.channel_id);
    const trendIds: number[] = Array.isArray(req.body?.trend_ids)
      ? req.body.trend_ids.map((x: unknown) => Number(x)).filter((x: number) => Number.isInteger(x) && x > 0)
      : [];
    try {
      const result = await createRollingBatchFromTrends(db, uid, {
        channelId,
        trendIds,
        postsPerDay: Number(req.body?.posts_per_day || 1),
        rollingWindowDays: Number(req.body?.rolling_window_days || 3),
        waveLeadDays: Number(req.body?.wave_lead_days || 1),
        contentKind: String(req.body?.content_kind || 'News Breakdown'),
        audience: typeof req.body?.audience === 'string' ? req.body.audience : undefined,
        cta: typeof req.body?.cta === 'string' ? req.body.cta : undefined,
        angle: typeof req.body?.angle === 'string' ? req.body.angle : undefined,
        language: typeof req.body?.language === 'string' ? req.body.language : undefined,
        tone: typeof req.body?.tone === 'string' ? req.body.tone : undefined,
        durationSeconds: req.body?.duration_seconds ? Number(req.body.duration_seconds) : undefined,
        subtitleStyle: typeof req.body?.subtitle_style === 'string' ? req.body.subtitle_style : undefined,
        autoRender: req.body?.auto_render !== false,
        includeNarration: Boolean(req.body?.include_narration),
        provider: req.body?.provider === 'ollama' ? 'ollama' : req.body?.provider === 'gemini' ? 'gemini' : undefined,
        model: typeof req.body?.model === 'string' ? req.body.model : undefined,
      });
      void processNextPendingJob(db);
      res.status(201).json(result);
    } catch (err) {
      if (err instanceof ProviderError) {
        return res.status(err.status).json({ detail: err.message, code: err.code });
      }
      const status = (err as { status?: number })?.status || 400;
      res.status(status).json({ detail: redactSecrets(err) });
    }
  });

  app.get('/api/trends', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const nicheId = req.query.niche_id ? Number(req.query.niche_id) : null;
    const reviewStatus = typeof req.query.review_status === 'string' ? req.query.review_status : '';
    const q = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';

    let sql = 'SELECT * FROM trends WHERE owner_uid = ?';
    const params: unknown[] = [uid];
    if (nicheId) {
      sql += ' AND niche_id = ?';
      params.push(nicheId);
    }
    if (['pending', 'approved', 'rejected'].includes(reviewStatus)) {
      sql += ' AND review_status = ?';
      params.push(reviewStatus);
    }
    if (q) {
      sql += ' AND (LOWER(topic) LIKE ? OR LOWER(publisher) LIKE ? OR LOWER(summary) LIKE ?)';
      const pat = `%${q}%`;
      params.push(pat, pat, pat);
    }
    sql += ' ORDER BY fetched_at DESC LIMIT 150';
    const rows = db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
    res.json(rows.map((r) => ({ ...r, verified: Boolean(r.verified) })));
  });

  app.patch('/api/trends/:trend_id/review', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const trendId = Number(req.params.trend_id);
    const status = String(req.body?.review_status || '');
    if (!['pending', 'approved', 'rejected'].includes(status)) {
      return res.status(422).json({ detail: 'review_status must be pending, approved, or rejected' });
    }
    const info = db
      .prepare('UPDATE trends SET review_status = ?, reviewed_at = ? WHERE id = ? AND owner_uid = ?')
      .run(status, nowIso(), trendId, uid);
    if (info.changes === 0) return res.status(404).json({ detail: 'Trend item not found' });
    res.json(db.prepare('SELECT * FROM trends WHERE id = ? AND owner_uid = ?').get(trendId, uid));
  });

  // --- Content Generation, Editing & Approval ---
  app.post('/api/content/generate', requireAuth, async (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const channelId = Number(req.body?.channel_id);
    const trendId = req.body?.trend_id ? Number(req.body.trend_id) : null;
    const topic = String(req.body?.topic || '').trim();
    if (topic.length < 3 || topic.length > 300) {
      return res.status(422).json({ detail: 'Topic must be between 3 and 300 characters' });
    }

    const channel = db
      .prepare('SELECT * FROM channels WHERE id = ? AND owner_uid = ?')
      .get(channelId, uid) as
      | {
          id: number;
          platform: 'youtube' | 'instagram';
          niche_id: number;
          language: string;
          audience: string;
          style: string;
          tone: string;
          duration_seconds: number;
        }
      | undefined;
    if (!channel) return res.status(404).json({ detail: 'Channel not found' });

    const niche = db.prepare('SELECT name FROM niches WHERE id = ?').get(channel.niche_id) as { name: string } | undefined;
    let trend:
      | {
          id: number;
          source_title: string;
          source_url: string;
          publisher: string;
          published_at: string | null;
          summary: string;
          verified: number;
          review_status: string;
        }
      | undefined;
    if (trendId) {
      trend = db
        .prepare('SELECT * FROM trends WHERE id = ? AND owner_uid = ?')
        .get(trendId, uid) as typeof trend;
      if (!trend) return res.status(404).json({ detail: 'Referenced trend source not found' });
      if (trend.review_status === 'rejected') {
        return res.status(409).json({ detail: 'Rejected trend sources cannot be converted into a draft project.' });
      }
    }

    const userSettings = getOrInitUserSettings(db, uid);
    const providerName = String(req.body?.provider || userSettings.llm_provider || 'gemini').toLowerCase() as
      | 'gemini'
      | 'ollama';
    const modelOverride = typeof req.body?.model === 'string' ? req.body.model.trim() : undefined;
    const language = String(req.body?.language || channel.language).slice(0, 40);
    const tone = String(req.body?.tone || channel.tone).slice(0, 80);
    const durationSeconds = Math.min(180, Math.max(10, Number(req.body?.duration_seconds) || channel.duration_seconds));
    const audience = String(req.body?.audience || channel.audience || '').trim().slice(0, 200);
    const cta = typeof req.body?.cta === 'string' ? req.body.cta.trim().slice(0, 200) : '';
    const angle = typeof req.body?.angle === 'string' ? req.body.angle.trim().slice(0, 300) : '';
    const contentKind = typeof req.body?.content_kind === 'string' && req.body.content_kind.trim()
      ? req.body.content_kind.trim().slice(0, 80)
      : channel.style;

    try {
      const provider = createLlmProvider(providerName, {
        geminiModel: userSettings.gemini_model,
        ollamaUrl: userSettings.ollama_url,
        ollamaModel: userSettings.ollama_model,
      });

      const generated = await provider.generateDraft(
        {
          platform: channel.platform,
          niche: niche?.name || 'General',
          topic,
          language,
          audience,
          durationSeconds,
          tone,
          style: contentKind,
          cta: cta || undefined,
          angle: angle || undefined,
          sourceMaterial: trend
            ? {
                title: trend.source_title,
                url: trend.source_url,
                publisher: trend.publisher,
                publishedAt: trend.published_at,
                summary: trend.summary,
                verified: Boolean(trend.verified),
              }
            : null,
        },
        modelOverride,
        { freeTierOnly: Boolean(userSettings.free_tier_only) },
      );

      const now = nowIso();
      const briefJson = JSON.stringify({ content_kind: contentKind, audience, cta, angle });
      const info = db
        .prepare(
          `INSERT INTO content_projects (
             owner_uid, channel_id, trend_id, title, hook, topic, language, duration_seconds, tone,
             script, description, hashtags_json, scenes_json, claims_to_check_json, source_urls_json,
             sourced_facts_json, creative_suggestions_json, provider_name, model_id,
             production_brief_json, approval_status, status, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending_review', 'draft', ?, ?)`,
        )
        .run(
          uid,
          channel.id,
          trend ? trend.id : null,
          generated.title,
          generated.hook,
          topic,
          language,
          durationSeconds,
          tone,
          generated.script,
          generated.description,
          JSON.stringify(generated.hashtags),
          JSON.stringify(generated.suggested_scenes),
          JSON.stringify(generated.claims_to_check),
          JSON.stringify(generated.cited_source_urls),
          JSON.stringify(generated.sourced_facts),
          JSON.stringify(generated.creative_suggestions),
          generated.provider,
          generated.model,
          briefJson,
          now,
          now,
        );

      const projectId = Number(info.lastInsertRowid);
      addOwnerLog(db, uid, 'pipeline', `Generated draft #${projectId} via ${generated.provider}:${generated.model}.`, channel.id);
      res.status(201).json({
        id: projectId,
        ...generated,
        approval_status: 'pending_review',
        status: 'draft',
      });
    } catch (err) {
      if (err instanceof ProviderError) {
        addOwnerLog(db, uid, 'pipeline', `Draft generation failed (${err.code}): ${err.message}`, channel.id, 'ERROR');
        return res.status(err.status).json({ detail: err.message, code: err.code, retryable: err.retryable });
      }
      return res.status(502).json({ detail: redactSecrets(err) });
    }
  });

  app.get('/api/content', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const channelId = req.query.channel_id ? Number(req.query.channel_id) : null;
    let sql = 'SELECT * FROM content_projects WHERE owner_uid = ?';
    const params: unknown[] = [uid];
    if (channelId) {
      sql += ' AND channel_id = ?';
      params.push(channelId);
    }
    sql += ' ORDER BY created_at DESC LIMIT 100';
    const rows = db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
    res.json(
      rows.map((r) => ({
        ...r,
        hashtags: JSON.parse(String(r.hashtags_json || '[]')),
        suggested_scenes: JSON.parse(String(r.scenes_json || '[]')),
        claims_to_check: JSON.parse(String(r.claims_to_check_json || '[]')),
        cited_source_urls: JSON.parse(String(r.source_urls_json || '[]')),
        sourced_facts: JSON.parse(String(r.sourced_facts_json || '[]')),
        creative_suggestions: JSON.parse(String(r.creative_suggestions_json || '[]')),
        production_brief: JSON.parse(String(r.production_brief_json || '{}')),
        subtitle_style: String(r.subtitle_style || 'Bold'),
        caption_text: String(r.caption_text || ''),
        rendered_url: r.rendered_path ? `/api/exports/${r.channel_id}/${r.id}` : null,
        subtitle_url:
          r.subtitle_path || r.rendered_path || r.script
            ? `/api/exports/${r.channel_id}/${r.id}/subtitles`
            : null,
      })),
    );
  });

  app.patch('/api/content/:content_id', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const contentId = Number(req.params.content_id);
    const existing = db
      .prepare('SELECT id, channel_id, subtitle_path FROM content_projects WHERE id = ? AND owner_uid = ?')
      .get(contentId, uid) as { id: number; channel_id: number; subtitle_path: string | null } | undefined;
    if (!existing) return res.status(404).json({ detail: 'Content project not found' });

    const updates: string[] = [];
    const params: unknown[] = [];
    let coreContentChanged = false;
    if (typeof req.body?.title === 'string') {
      updates.push('title = ?');
      params.push(req.body.title.trim().slice(0, 200));
      coreContentChanged = true;
    }
    if (typeof req.body?.hook === 'string') {
      updates.push('hook = ?');
      params.push(req.body.hook.trim().slice(0, 500));
      coreContentChanged = true;
    }
    if (typeof req.body?.script === 'string') {
      updates.push('script = ?');
      params.push(req.body.script.slice(0, 8000));
      coreContentChanged = true;
    }
    if (typeof req.body?.description === 'string') {
      updates.push('description = ?');
      params.push(req.body.description.slice(0, 4000));
      coreContentChanged = true;
    }
    if (Array.isArray(req.body?.hashtags)) {
      updates.push('hashtags_json = ?');
      params.push(JSON.stringify(req.body.hashtags.slice(0, 20)));
      coreContentChanged = true;
    }
    if (typeof req.body?.caption_text === 'string') {
      updates.push('caption_text = ?');
      params.push(req.body.caption_text.slice(0, 5000));
    }
    if (typeof req.body?.subtitle_style === 'string' && ['Bold', 'Minimal', 'High Contrast', 'None'].includes(req.body.subtitle_style)) {
      updates.push('subtitle_style = ?');
      params.push(req.body.subtitle_style);
    }
    if (typeof req.body?.srt_content === 'string') {
      const safeUid = uid.replace(/[^a-zA-Z0-9_-]/g, '_');
      const targetDir = path.join(EXPORTS_DIR, safeUid, `channel-${existing.channel_id}`);
      fs.mkdirSync(targetDir, { recursive: true });
      const targetSrt = resolveSafePath(EXPORTS_DIR, existing.subtitle_path || path.join(targetDir, `content-${contentId}.srt`));
      fs.writeFileSync(targetSrt, req.body.srt_content.slice(0, 50000), 'utf8');
      updates.push('subtitle_path = ?');
      params.push(targetSrt);
    }
    if (updates.length > 0) {
      if (coreContentChanged) {
        // Core script/title edits reset approval to pending_review
        updates.push("approval_status = 'pending_review'", 'approved_at = NULL');
      }
      updates.push('updated_at = ?');
      params.push(nowIso(), contentId, uid);
      db.prepare(`UPDATE content_projects SET ${updates.join(', ')} WHERE id = ? AND owner_uid = ?`).run(...params);
    }
    res.json({ updated: true });
  });

  app.post('/api/content/:content_id/approve', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const contentId = Number(req.params.content_id);
    const status = String(req.body?.approval_status || 'approved');
    if (!['approved', 'rejected', 'pending_review'].includes(status)) {
      return res.status(422).json({ detail: 'approval_status must be approved, rejected, or pending_review' });
    }
    const now = nowIso();
    const info = db
      .prepare('UPDATE content_projects SET approval_status = ?, approved_at = ?, updated_at = ? WHERE id = ? AND owner_uid = ?')
      .run(status, status === 'approved' ? now : null, now, contentId, uid);
    if (info.changes === 0) return res.status(404).json({ detail: 'Content project not found' });
    addOwnerLog(db, uid, 'review', `Content #${contentId} marked ${status}.`);
    res.json({ id: contentId, approval_status: status });
  });

  // --- Media Toolchain, Asset Import, Persistent Render & Authenticated Exports ---
  app.get('/api/media/toolchain', requireAuth, async (_req, res) => {
    const toolchain = await detectMediaToolchain();
    res.json({
      ...toolchain,
      storage: getMediaStorageStatus(),
    });
  });

  app.post('/api/assets/import', requireAuth, (req: AuthedRequest, res) => {
    upload.single('file')(req, res, async (uploadErr) => {
      if (uploadErr) {
        const msg = uploadErr instanceof Error ? uploadErr.message : 'File upload failed';
        const status = /File too large/i.test(msg) ? 413 : 400;
        return res.status(status).json({ detail: msg });
      }
      const uid = req.authUser!.uid;
      const file = req.file;
      const channelId = Number(req.body?.channel_id);
      const rights = String(req.body?.rights || 'user_owned');
      const rightsNote = String(req.body?.rights_note || '').slice(0, 300);

      const channel = db.prepare('SELECT id FROM channels WHERE id = ? AND owner_uid = ?').get(channelId, uid);
      if (!channel) {
        if (file) fs.rmSync(file.path, { force: true });
        return res.status(404).json({ detail: 'Channel not found for current user' });
      }
      if (!['user_owned', 'licensed', 'original_ai'].includes(rights)) {
        if (file) fs.rmSync(file.path, { force: true });
        return res.status(422).json({ detail: 'Rights must be user_owned, licensed, or original_ai' });
      }
      if (!file) {
        return res.status(400).json({ detail: 'Media file is required' });
      }

      const ext = path.extname(file.originalname || '').toLowerCase();
      if (!['.mp4', '.mov', '.mkv', '.webm'].includes(ext)) {
        fs.rmSync(file.path, { force: true });
        return res.status(415).json({ detail: 'Unsupported media format. Import MP4, MOV, MKV, or WebM files.' });
      }

      const duration = await probeMediaDuration(file.path);
      const info = db
        .prepare(
          `INSERT INTO media_assets (owner_uid, channel_id, path, asset_type, mime_type, rights, rights_note, duration_seconds, metadata_json, created_at)
           VALUES (?, ?, ?, 'video', ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          uid,
          channelId,
          file.path,
          file.mimetype || 'video/mp4',
          rights,
          rightsNote,
          duration,
          JSON.stringify({ filename: path.basename(file.originalname || file.filename), bytes: file.size }),
          nowIso(),
        );

      addOwnerLog(db, uid, 'media', `Imported ${rights} video asset (${file.size} bytes).`, channelId);
      res.status(201).json({
        id: Number(info.lastInsertRowid),
        channel_id: channelId,
        filename: path.basename(file.originalname || file.filename),
        bytes: file.size,
        duration_seconds: duration,
        rights,
      });
    });
  });

  app.get('/api/assets', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const channelId = req.query.channel_id ? Number(req.query.channel_id) : null;
    let sql = 'SELECT id, channel_id, asset_type, mime_type, rights, rights_note, duration_seconds, metadata_json, created_at FROM media_assets WHERE owner_uid = ?';
    const params: unknown[] = [uid];
    if (channelId) {
      sql += ' AND channel_id = ?';
      params.push(channelId);
    }
    sql += ' ORDER BY created_at DESC LIMIT 200';
    const rows = db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
    res.json(
      rows.map((r) => ({
        ...r,
        metadata: JSON.parse(String(r.metadata_json || '{}')),
      })),
    );
  });

  app.delete('/api/assets/:asset_id', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const assetId = Number(req.params.asset_id);
    const asset = db
      .prepare('SELECT id, path FROM media_assets WHERE id = ? AND owner_uid = ?')
      .get(assetId, uid) as { id: number; path: string } | undefined;
    if (!asset) return res.status(404).json({ detail: 'Media asset not found' });
    try {
      const safePath = resolveSafePath(ASSETS_DIR, asset.path);
      fs.rmSync(safePath, { force: true });
    } catch {
      // ignore invalid path
    }
    db.prepare('DELETE FROM media_assets WHERE id = ? AND owner_uid = ?').run(assetId, uid);
    res.json({ deleted: true });
  });

  app.post('/api/content/:content_id/render', requireAuth, async (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const contentId = Number(req.params.content_id);
    const project = db
      .prepare('SELECT * FROM content_projects WHERE id = ? AND owner_uid = ?')
      .get(contentId, uid) as
      | {
          id: number;
          channel_id: number;
          batch_id: string | null;
          title: string;
          hook: string;
          topic: string;
          tone: string;
          duration_seconds: number;
          script: string;
          scenes_json: string;
          include_narration?: number;
          subtitle_style?: string;
        }
      | undefined;
    if (!project) return res.status(404).json({ detail: 'Content project not found' });

    const assetId = req.body?.asset_id ? Number(req.body.asset_id) : null;
    const asset = assetId
      ? (db
          .prepare("SELECT * FROM media_assets WHERE id = ? AND channel_id = ? AND owner_uid = ? AND asset_type = 'video'")
          .get(assetId, project.channel_id, uid) as { path: string } | undefined)
      : (db
          .prepare("SELECT * FROM media_assets WHERE channel_id = ? AND owner_uid = ? AND asset_type = 'video' ORDER BY created_at DESC LIMIT 1")
          .get(project.channel_id, uid) as { path: string } | undefined);

    if (assetId && !asset) {
      return res.status(404).json({ detail: 'Requested channel video asset was not found.' });
    }

    const userSettings = getOrInitUserSettings(db, uid);
    const subtitleStyle = ['Bold', 'Minimal', 'High Contrast', 'None'].includes(String(req.body?.subtitle_style))
      ? String(req.body.subtitle_style)
      : project.subtitle_style || 'Bold';
    const includeNarration =
      req.body?.include_narration !== undefined
        ? Boolean(req.body.include_narration)
        : Boolean(project.include_narration || userSettings.tts_provider !== 'none' || config.geminiApiKey);
    const now = nowIso();

    // Non-blocking background queue mode for smooth UI transitions
    if (req.body?.async === true) {
      const queuedJob = db
        .prepare(
          `INSERT INTO publishing_jobs (owner_uid, channel_id, content_id, job_type, status, stage, progress, attempts, idempotency_key, created_at, updated_at)
           VALUES (?, ?, ?, 'render', 'pending', 'queued_render', 0, 0, ?, ?, ?)`,
        )
        .run(uid, project.channel_id, project.id, createDeterministicIdempotencyKey(`render-${project.id}`), now, now);
      const jobId = Number(queuedJob.lastInsertRowid);
      db.prepare(
        "UPDATE content_projects SET include_narration = ?, subtitle_style = ?, status = 'rendering', updated_at = ? WHERE id = ?",
      ).run(includeNarration ? 1 : 0, subtitleStyle, now, project.id);
      void processNextPendingJob(db);
      return res.status(202).json({
        queued: true,
        job_id: jobId,
        content_id: project.id,
        batch_id: project.batch_id || `single-${project.id}`,
        status: 'rendering',
        subtitle_style: subtitleStyle,
        include_narration: includeNarration,
      });
    }

    const jobRes = db
      .prepare(
        `INSERT INTO publishing_jobs (owner_uid, channel_id, content_id, job_type, status, stage, progress, attempts, idempotency_key, created_at, updated_at)
         VALUES (?, ?, ?, 'render', 'running', 'ffmpeg_render', 10, 1, ?, ?, ?)`,
      )
      .run(uid, project.channel_id, project.id, createDeterministicIdempotencyKey('render'), now, now);
    const jobId = Number(jobRes.lastInsertRowid);

    db.prepare(
      "UPDATE content_projects SET include_narration = ?, subtitle_style = ?, status = 'rendering', updated_at = ? WHERE id = ?",
    ).run(includeNarration ? 1 : 0, subtitleStyle, now, project.id);

    const suggestedScenes = JSON.parse(project.scenes_json || '[]') as Array<{
      timestamp_range?: string;
      visual_cue?: string;
      narration_line?: string;
      image_search_query?: string;
      visual_motif?: string;
    }>;

    try {
      const { outputPath, subtitlePath, encoder, mode, narrationIncluded, sceneCount, visualSources } =
        await runPersistentRenderJob(db, {
          jobId,
          ownerUid: uid,
          channelId: project.channel_id,
          contentId: project.id,
          assetPath: asset?.path || null,
          durationSeconds: project.duration_seconds || 35,
          includeNarration,
          ttsProvider: userSettings.tts_provider,
          ttsVoice: userSettings.tts_voice,
          tone: project.tone,
          subtitleStyle,
          title: project.title,
          hook: project.hook,
          topic: project.topic,
          scriptText: project.script,
          suggestedScenes,
        });
      const doneAt = nowIso();
      db.prepare(
        "UPDATE content_projects SET rendered_path = ?, subtitle_path = ?, render_encoder = ?, subtitle_style = ?, status = 'ready', updated_at = ? WHERE id = ?",
      ).run(outputPath, subtitlePath, encoder, subtitleStyle, doneAt, project.id);
      db.prepare("UPDATE publishing_jobs SET status = 'ready', stage = 'rendered', progress = 100, updated_at = ? WHERE id = ?").run(
        doneAt,
        jobId,
      );
      res.json({
        job_id: jobId,
        content_id: project.id,
        encoder,
        render_mode: mode,
        narration_included: narrationIncluded,
        scene_count: sceneCount,
        visual_sources: visualSources,
        subtitle_style: subtitleStyle,
        caption_alignment: narrationIncluded ? 'audio_duration_synced' : 'estimated_from_script',
        url: `/api/exports/${project.channel_id}/${project.id}`,
        subtitle_url: `/api/exports/${project.channel_id}/${project.id}/subtitles`,
      });
    } catch (err) {
      const msg = redactSecrets(err);
      const failAt = nowIso();
      db.prepare("UPDATE publishing_jobs SET status = 'failed', error = ?, updated_at = ? WHERE id = ?").run(
        msg.slice(0, 800),
        failAt,
        jobId,
      );
      db.prepare("UPDATE content_projects SET status = 'failed', updated_at = ? WHERE id = ?").run(failAt, project.id);
      res.status(500).json({ detail: msg, job_id: jobId });
    }
  });

  app.post('/api/channels/:channel_id/plan-month', requireAuth, async (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const channelId = Number(req.params.channel_id);
    try {
      const result = await planChannelMonth(db, uid, {
        channelId,
        days: Number(req.body?.days || 30),
        postsPerDay: Number(req.body?.posts_per_day || 1),
        rollingWindowDays: Number(req.body?.rolling_window_days || 3),
        waveLeadDays: Number(req.body?.wave_lead_days || 1),
        contentKind: String(req.body?.content_kind || 'Educational Explainer'),
        contentBrief: String(req.body?.content_brief || ''),
        audience: typeof req.body?.audience === 'string' ? req.body.audience : undefined,
        cta: typeof req.body?.cta === 'string' ? req.body.cta : undefined,
        angle: typeof req.body?.angle === 'string' ? req.body.angle : undefined,
        language: typeof req.body?.language === 'string' ? req.body.language : undefined,
        tone: typeof req.body?.tone === 'string' ? req.body.tone : undefined,
        durationSeconds: req.body?.duration_seconds ? Number(req.body.duration_seconds) : undefined,
        subtitleStyle: typeof req.body?.subtitle_style === 'string' ? req.body.subtitle_style : undefined,
        autoResearch: req.body?.auto_research !== false,
        autoRender: req.body?.auto_render !== false,
        includeNarration: Boolean(req.body?.include_narration),
        provider: req.body?.provider === 'ollama' ? 'ollama' : req.body?.provider === 'gemini' ? 'gemini' : undefined,
        model: typeof req.body?.model === 'string' ? req.body.model : undefined,
      });
      void processNextPendingJob(db);
      res.status(201).json(result);
    } catch (err) {
      if (err instanceof ProviderError) {
        return res.status(err.status).json({ detail: err.message, code: err.code });
      }
      const status = (err as { status?: number })?.status || 400;
      res.status(status).json({ detail: redactSecrets(err) });
    }
  });

  app.post('/api/content/:content_id/cancel', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const contentId = Number(req.params.content_id);
    try {
      res.json(cancelContentAndJobs(db, uid, contentId, cancelRenderJobProcess));
    } catch (err) {
      const status = (err as { status?: number })?.status || 400;
      res.status(status).json({ detail: redactSecrets(err) });
    }
  });

  app.post('/api/batches/:batch_id/cancel', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const batchId = String(req.params.batch_id || '').trim();
    try {
      res.json(cancelBatchAndJobs(db, uid, batchId, cancelRenderJobProcess));
    } catch (err) {
      const status = (err as { status?: number })?.status || 400;
      res.status(status).json({ detail: redactSecrets(err) });
    }
  });

  app.post('/api/content/approve-and-schedule', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const channelId = req.body?.channel_id ? Number(req.body.channel_id) : null;
    const scheduleLive = Boolean(req.body?.schedule_live && req.body?.confirm_schedule);
    const now = nowIso();

    let sql = "SELECT cp.*, c.platform FROM content_projects cp JOIN channels c ON c.id = cp.channel_id WHERE cp.owner_uid = ? AND cp.status NOT IN ('queued', 'canceled') AND cp.script != ''";
    const params: unknown[] = [uid];
    if (channelId) {
      sql += ' AND cp.channel_id = ?';
      params.push(channelId);
    }
    const projects = db.prepare(sql).all(...params) as Array<{
      id: number;
      channel_id: number;
      platform: 'youtube' | 'instagram';
      rendered_path: string | null;
      staged_video_url: string | null;
      scheduled_publish_at: string | null;
    }>;

    let approvedCount = 0;
    let scheduledCount = 0;
    const tx = db.transaction(() => {
      for (const p of projects) {
        db.prepare(
          "UPDATE content_projects SET approval_status = 'approved', approved_at = COALESCE(approved_at, ?), auto_publish = ?, updated_at = ? WHERE id = ? AND owner_uid = ?",
        ).run(now, scheduleLive ? 1 : 0, now, p.id, uid);
        approvedCount++;

        if (scheduleLive && p.rendered_path) {
          if (p.platform === 'youtube') {
            db.prepare(
              `INSERT OR IGNORE INTO publishing_jobs (owner_uid, channel_id, content_id, job_type, status, stage, progress, scheduled_at, idempotency_key, created_at, updated_at)
               VALUES (?, ?, ?, 'publish_youtube', 'scheduled', 'awaiting_publish_window', 0, ?, ?, ?, ?)`,
            ).run(
              uid,
              p.channel_id,
              p.id,
              p.scheduled_publish_at || now,
              createDeterministicIdempotencyKey(`auto-pub-yt-${p.id}`),
              now,
              now,
            );
            scheduledCount++;
          } else if (p.platform === 'instagram' && (p.staged_video_url || config.mediaStorageProvider === 's3')) {
            db.prepare(
              `INSERT OR IGNORE INTO publishing_jobs (owner_uid, channel_id, content_id, job_type, status, stage, progress, scheduled_at, idempotency_key, created_at, updated_at)
               VALUES (?, ?, ?, 'publish_instagram', 'scheduled', 'awaiting_publish_window', 0, ?, ?, ?, ?)`,
            ).run(
              uid,
              p.channel_id,
              p.id,
              p.scheduled_publish_at || now,
              createDeterministicIdempotencyKey(`auto-pub-ig-${p.id}`),
              now,
              now,
            );
            scheduledCount++;
          }
        }
      }
    });
    tx();

    addOwnerLog(db, uid, 'autopilot', `Approved ${approvedCount} draft(s); scheduled ${scheduledCount} publication job(s).`, channelId);
    res.json({ approved: approvedCount, scheduled: scheduledCount });
  });

  app.post('/api/content/:content_id/stage', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const contentId = Number(req.params.content_id);
    const project = db
      .prepare('SELECT id FROM content_projects WHERE id = ? AND owner_uid = ?')
      .get(contentId, uid) as { id: number } | undefined;
    if (!project) return res.status(404).json({ detail: 'Content project not found' });

    const stagedVideoUrl = String(req.body?.staged_video_url || '').trim();
    const stagedStoragePath = String(req.body?.staged_storage_path || '').trim();
    if (!isValidDefaultBucketUrl(stagedVideoUrl, uid)) {
      return res.status(422).json({
        detail: `Invalid staged bucket URL. Upload into your user path on default bucket "${config.defaultBucket || 'configured bucket'}".`,
      });
    }
    db.prepare(
      'UPDATE content_projects SET staged_video_url = ?, staged_storage_path = ?, updated_at = ? WHERE id = ? AND owner_uid = ?',
    ).run(stagedVideoUrl, stagedStoragePath.slice(0, 400), nowIso(), contentId, uid);
    addOwnerLog(db, uid, 'storage', `Staged content #${contentId} in default bucket (${config.defaultBucket}).`);
    res.json({ staged_video_url: stagedVideoUrl, staged_storage_path: stagedStoragePath });
  });

  app.delete('/api/content/:content_id/stage', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const contentId = Number(req.params.content_id);
    db.prepare(
      'UPDATE content_projects SET staged_video_url = NULL, staged_storage_path = NULL, updated_at = ? WHERE id = ? AND owner_uid = ?',
    ).run(nowIso(), contentId, uid);
    res.json({ cleared: true });
  });

  app.post('/api/content/:content_id/gemini-stage', requireAuth, async (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const contentId = Number(req.params.content_id);
    const project = db
      .prepare('SELECT id, title, rendered_path FROM content_projects WHERE id = ? AND owner_uid = ?')
      .get(contentId, uid) as { id: number; title: string; rendered_path: string | null } | undefined;
    if (!project) return res.status(404).json({ detail: 'Content project not found' });
    if (!project.rendered_path) {
      return res.status(409).json({ detail: 'Render the vertical MP4 first before staging to Gemini Files.' });
    }
    try {
      const safePath = resolveSafePath(EXPORTS_DIR, project.rendered_path);
      if (!fs.existsSync(safePath)) {
        return res.status(409).json({ detail: 'Rendered MP4 missing on disk.' });
      }
      const uploaded = await stageVideoToGeminiDefaultFiles({
        filePath: safePath,
        displayName: `${project.title || 'Studio Render'} (#${project.id})`,
      });
      db.prepare('UPDATE content_projects SET gemini_file_uri = ?, updated_at = ? WHERE id = ? AND owner_uid = ?').run(
        uploaded.uri,
        nowIso(),
        contentId,
        uid,
      );
      addOwnerLog(db, uid, 'storage', `Uploaded rendered MP4 #${contentId} to free Gemini Files bucket.`);
      res.json(uploaded);
    } catch (err) {
      const status = (err as { status?: number })?.status || 502;
      res.status(status).json({ detail: redactSecrets(err) });
    }
  });

  app.delete('/api/content/:content_id/render', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const contentId = Number(req.params.content_id);
    const project = db
      .prepare('SELECT id, rendered_path, subtitle_path FROM content_projects WHERE id = ? AND owner_uid = ?')
      .get(contentId, uid) as { id: number; rendered_path: string | null; subtitle_path: string | null } | undefined;
    if (!project) return res.status(404).json({ detail: 'Content project not found' });

    if (project.rendered_path) {
      try {
        const safePath = resolveSafePath(EXPORTS_DIR, project.rendered_path);
        fs.rmSync(safePath, { force: true });
      } catch {
        // ignore
      }
    }
    if (project.subtitle_path) {
      try {
        const safeSrtPath = resolveSafePath(EXPORTS_DIR, project.subtitle_path);
        fs.rmSync(safeSrtPath, { force: true });
      } catch {
        // ignore
      }
    }
    db.prepare(
      "UPDATE content_projects SET rendered_path = NULL, subtitle_path = NULL, render_encoder = NULL, staged_video_url = NULL, staged_storage_path = NULL, gemini_file_uri = NULL, status = 'draft', updated_at = ? WHERE id = ? AND owner_uid = ?",
    ).run(nowIso(), contentId, uid);
    res.json({ cleaned: true });
  });

  app.get('/api/exports/:channel_id/:content_id', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const channelId = Number(req.params.channel_id);
    const contentId = Number(req.params.content_id);
    const project = db
      .prepare('SELECT rendered_path FROM content_projects WHERE id = ? AND channel_id = ? AND owner_uid = ?')
      .get(contentId, channelId, uid) as { rendered_path: string | null } | undefined;
    if (!project || !project.rendered_path) {
      return res.status(404).json({ detail: 'Rendered export not found for this user' });
    }
    try {
      const safePath = resolveSafePath(EXPORTS_DIR, project.rendered_path);
      if (!fs.existsSync(safePath)) return res.status(404).json({ detail: 'Export file missing on disk' });
      if (req.query.download === '1') {
        return res.download(safePath, `content-${contentId}.mp4`);
      }
      return res.sendFile(safePath);
    } catch {
      return res.status(403).json({ detail: 'Access denied' });
    }
  });

  app.get('/api/exports/:channel_id/:content_id/subtitles', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const channelId = Number(req.params.channel_id);
    const contentId = Number(req.params.content_id);
    const project = db
      .prepare(
        'SELECT id, title, hook, duration_seconds, script, scenes_json, subtitle_path FROM content_projects WHERE id = ? AND channel_id = ? AND owner_uid = ?',
      )
      .get(contentId, channelId, uid) as
      | {
          id: number;
          title: string;
          hook: string;
          duration_seconds: number;
          script: string;
          scenes_json: string;
          subtitle_path: string | null;
        }
      | undefined;
    if (!project) {
      return res.status(404).json({ detail: 'Content subtitles not found for this user' });
    }

    let srtContent = '';
    if (project.subtitle_path) {
      try {
        const safeSrt = resolveSafePath(EXPORTS_DIR, project.subtitle_path);
        if (fs.existsSync(safeSrt)) {
          srtContent = fs.readFileSync(safeSrt, 'utf8');
        }
      } catch {
        // fallback below
      }
    }

    if (!srtContent) {
      srtContent = buildSrtSubtitles({
        duration: project.duration_seconds || 35,
        title: project.title,
        hook: project.hook,
        scriptText: project.script,
        suggestedScenes: JSON.parse(project.scenes_json || '[]'),
      });
    }

    res.setHeader('Content-Type', 'application/x-subrip; charset=utf-8');
    if (req.query.download === '1') {
      res.setHeader('Content-Disposition', `attachment; filename="content-${contentId}.srt"`);
    }
    return res.send(srtContent);
  });

  // --- Batch-Wise Pipeline Aggregation (Scripts -> Videos -> Ready/Published) ---
  app.get('/api/batches', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const rows = db
      .prepare(
        `SELECT cp.id, cp.channel_id, cp.batch_id, cp.title, cp.topic, cp.status, cp.approval_status,
                cp.script, cp.rendered_path, cp.staged_video_url, cp.subtitle_path, cp.subtitle_style, cp.caption_text,
                cp.auto_render, cp.wave_index, cp.generate_at, cp.scheduled_publish_at, cp.production_brief_json,
                cp.created_at, cp.updated_at,
                c.name AS channel_name, c.platform AS channel_platform,
                (SELECT pj.id FROM publishing_jobs pj WHERE pj.content_id = cp.id AND pj.owner_uid = cp.owner_uid ORDER BY pj.id DESC LIMIT 1) AS job_id,
                (SELECT pj.job_type FROM publishing_jobs pj WHERE pj.content_id = cp.id AND pj.owner_uid = cp.owner_uid ORDER BY pj.id DESC LIMIT 1) AS job_type,
                (SELECT pj.status FROM publishing_jobs pj WHERE pj.content_id = cp.id AND pj.owner_uid = cp.owner_uid ORDER BY pj.id DESC LIMIT 1) AS job_status,
                (SELECT pj.stage FROM publishing_jobs pj WHERE pj.content_id = cp.id AND pj.owner_uid = cp.owner_uid ORDER BY pj.id DESC LIMIT 1) AS job_stage,
                (SELECT pj.progress FROM publishing_jobs pj WHERE pj.content_id = cp.id AND pj.owner_uid = cp.owner_uid ORDER BY pj.id DESC LIMIT 1) AS job_progress,
                (SELECT pj.error FROM publishing_jobs pj WHERE pj.content_id = cp.id AND pj.owner_uid = cp.owner_uid ORDER BY pj.id DESC LIMIT 1) AS job_error
         FROM content_projects cp
         JOIN channels c ON c.id = cp.channel_id
         WHERE cp.owner_uid = ?
         ORDER BY cp.created_at DESC
         LIMIT 250`,
      )
      .all(uid) as Array<Record<string, unknown>>;

    const groups = new Map<string, Array<Record<string, unknown>>>();
    for (const r of rows) {
      const explicitBatchId = typeof r.batch_id === 'string' && r.batch_id.trim() ? r.batch_id.trim() : '';
      const hasRenderOrActive =
        Boolean(r.rendered_path) ||
        Boolean(r.staged_video_url) ||
        ['queued', 'rendering', 'failed'].includes(String(r.status || '')) ||
        Boolean(r.job_id);
      if (!explicitBatchId && !hasRenderOrActive) continue;
      const key = explicitBatchId || `single-${r.id}`;
      const list = groups.get(key) || [];
      list.push(r);
      groups.set(key, list);
    }

    const batches = Array.from(groups.entries())
      .slice(0, 25)
      .map(([batchId, items]) => {
        const sortedItems = [...items].sort((a, b) => Number(a.wave_index || 0) - Number(b.wave_index || 0) || Number(a.id) - Number(b.id));
        const first = sortedItems[0];
        let contentKind = '';
        try {
          contentKind = String(JSON.parse(String(first.production_brief_json || '{}')).content_kind || '');
        } catch {
          contentKind = '';
        }

        const hasItemVideo = (i: Record<string, unknown>) => Boolean(i.rendered_path) || Boolean(i.staged_video_url);
        const totalItems = sortedItems.length;
        const scriptsCompleted = sortedItems.filter((i) => String(i.script || '').trim().length > 0).length;
        const scriptsPending = sortedItems.filter(
          (i) => String(i.script || '').trim().length === 0 && i.status !== 'canceled' && i.status !== 'failed',
        ).length;
        const videosCompleted = sortedItems.filter(hasItemVideo).length;
        const videosRendering = sortedItems.filter(
          (i) => i.status === 'rendering' || (i.job_type === 'render' && (i.job_status === 'pending' || i.job_status === 'running')),
        ).length;
        const publishedCount = sortedItems.filter((i) => i.status === 'published').length;
        const approvedCount = sortedItems.filter((i) => i.approval_status === 'approved').length;
        const failedCount = sortedItems.filter((i) => i.status === 'failed' || i.job_status === 'failed').length;
        const canceledCount = sortedItems.filter((i) => i.status === 'canceled').length;
        const expectsRender = sortedItems.some((i) => Number(i.auto_render) === 1 || hasItemVideo(i) || i.job_type === 'render');

        let currentPhase = 'ready_for_review';
        if (canceledCount === totalItems) {
          currentPhase = 'canceled';
        } else if (publishedCount === totalItems) {
          currentPhase = 'published';
        } else if (scriptsPending > 0 && sortedItems.some((i) => i.job_type === 'generate' && (i.job_status === 'pending' || i.job_status === 'running'))) {
          currentPhase = 'generating_scripts';
        } else if (videosRendering > 0) {
          currentPhase = 'rendering_videos';
        } else if (expectsRender && videosCompleted >= totalItems - canceledCount && totalItems - canceledCount > 0) {
          currentPhase = 'completed';
        } else if (failedCount > 0 && scriptsPending === 0 && videosRendering === 0) {
          currentPhase = 'failed';
        }

        const activeDenom = Math.max(1, totalItems - canceledCount);
        const partialRenderFraction = sortedItems.reduce((sum, it) => {
          if (it.status === 'canceled' || hasItemVideo(it)) return sum;
          if (it.job_type === 'render' && it.job_status === 'running') {
            const p = Math.max(0, Math.min(99, Number(it.job_progress || 0)));
            return sum + p / 100;
          }
          return sum;
        }, 0);
        const overallProgress = expectsRender
          ? Math.min(
              100,
              Math.round(((scriptsCompleted + videosCompleted + partialRenderFraction) / (activeDenom * 2)) * 100),
            )
          : Math.min(100, Math.round((scriptsCompleted / activeDenom) * 100));

        const waveMap = new Map<
          number,
          { wave_index: number; total: number; scripts_done: number; videos_done: number; next_generate_at: string | null }
        >();
        for (const it of sortedItems) {
          const wIdx = Number(it.wave_index || 0);
          const cur = waveMap.get(wIdx) || {
            wave_index: wIdx,
            total: 0,
            scripts_done: 0,
            videos_done: 0,
            next_generate_at: it.generate_at ? String(it.generate_at) : null,
          };
          cur.total++;
          if (String(it.script || '').trim().length > 0) cur.scripts_done++;
          if (hasItemVideo(it)) cur.videos_done++;
          waveMap.set(wIdx, cur);
        }

        return {
          batch_id: batchId,
          is_batch: Boolean(first.batch_id),
          channel_id: Number(first.channel_id),
          channel_name: String(first.channel_name || ''),
          platform: String(first.channel_platform || ''),
          content_kind: contentKind,
          created_at: String(first.created_at),
          total_items: totalItems,
          scripts_completed: scriptsCompleted,
          scripts_pending: scriptsPending,
          videos_completed: videosCompleted,
          videos_rendering: videosRendering,
          published_count: publishedCount,
          approved_count: approvedCount,
          failed_count: failedCount,
          canceled_count: canceledCount,
          expects_render: expectsRender,
          current_phase: currentPhase,
          overall_progress: overallProgress,
          waves: Array.from(waveMap.values()).sort((a, b) => a.wave_index - b.wave_index),
          items: sortedItems.map((it) => ({
            id: Number(it.id),
            title: String(it.title || ''),
            topic: String(it.topic || ''),
            status: String(it.status || ''),
            approval_status: String(it.approval_status || ''),
            wave_index: Number(it.wave_index || 0),
            generate_at: it.generate_at ? String(it.generate_at) : null,
            scheduled_publish_at: it.scheduled_publish_at ? String(it.scheduled_publish_at) : null,
            subtitle_style: String(it.subtitle_style || 'Bold'),
            caption_text: String(it.caption_text || ''),
            has_script: String(it.script || '').trim().length > 0,
            rendered_url: it.rendered_path ? `/api/exports/${it.channel_id}/${it.id}` : null,
            staged_video_url: it.staged_video_url ? String(it.staged_video_url) : null,
            subtitle_url:
              it.subtitle_path || it.rendered_path || String(it.script || '').trim()
                ? `/api/exports/${it.channel_id}/${it.id}/subtitles`
                : null,
            job_id: it.job_id ? Number(it.job_id) : null,
            job_type: it.job_type ? String(it.job_type) : null,
            job_status: it.job_status ? String(it.job_status) : null,
            job_stage: it.job_stage ? String(it.job_stage) : null,
            job_progress: it.job_progress !== null && it.job_progress !== undefined ? Number(it.job_progress) : 0,
            job_error: it.job_error ? String(it.job_error) : null,
          })),
        };
      });

    res.json(batches);
  });

  // --- Persistent Queue & Scheduler Controls ---
  app.get('/api/jobs', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const rows = db
      .prepare('SELECT * FROM publishing_jobs WHERE owner_uid = ? ORDER BY created_at DESC LIMIT 100')
      .all(uid) as Array<Record<string, unknown>>;
    res.json(
      rows.map((r) => ({
        ...r,
        logs: JSON.parse(String(r.logs_json || '[]')),
        history: JSON.parse(String(r.history_json || '[]')),
      })),
    );
  });

  app.post('/api/jobs/:job_id/retry', requireAuth, async (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const jobId = Number(req.params.job_id);
    const job = db
      .prepare('SELECT * FROM publishing_jobs WHERE id = ? AND owner_uid = ?')
      .get(jobId, uid) as { id: number; status: string } | undefined;
    if (!job) return res.status(404).json({ detail: 'Job not found' });
    if (!['failed', 'canceled'].includes(job.status)) {
      return res.status(409).json({ detail: `Cannot retry job in "${job.status}" state` });
    }
    db.prepare("UPDATE publishing_jobs SET status = 'pending', error = NULL, next_retry_at = NULL, updated_at = ? WHERE id = ?").run(
      nowIso(),
      jobId,
    );
    void processNextPendingJob(db);
    res.json({ id: jobId, status: 'pending' });
  });

  app.post('/api/jobs/:job_id/cancel', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const jobId = Number(req.params.job_id);
    const job = db
      .prepare('SELECT * FROM publishing_jobs WHERE id = ? AND owner_uid = ?')
      .get(jobId, uid) as { id: number; status: string } | undefined;
    if (!job) return res.status(404).json({ detail: 'Job not found' });
    if (['published', 'canceled'].includes(job.status)) {
      return res.status(409).json({ detail: `Job is already ${job.status}` });
    }
    db.prepare("UPDATE publishing_jobs SET status = 'canceled', stage = 'canceled', updated_at = ? WHERE id = ?").run(nowIso(), jobId);
    cancelRenderJobProcess(jobId);
    res.json({ id: jobId, status: 'canceled' });
  });

  app.post('/api/jobs/cancel-bulk', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const rawIds: unknown[] = Array.isArray(req.body?.job_ids) ? req.body.job_ids : [];
    const jobIds = rawIds.map((x) => Number(x)).filter((x) => Number.isInteger(x) && x > 0);
    const rows =
      jobIds.length > 0
        ? (db
            .prepare(
              `SELECT id FROM publishing_jobs WHERE owner_uid = ? AND id IN (${jobIds.map(() => '?').join(',')}) AND status IN ('pending', 'running', 'scheduled')`,
            )
            .all(uid, ...jobIds) as Array<{ id: number }>)
        : (db
            .prepare("SELECT id FROM publishing_jobs WHERE owner_uid = ? AND status IN ('pending', 'running', 'scheduled')")
            .all(uid) as Array<{ id: number }>);

    for (const r of rows) {
      cancelRenderJobProcess(r.id);
    }
    const now = nowIso();
    let canceled = 0;
    if (rows.length > 0) {
      const ids = rows.map((r) => r.id);
      const info = db
        .prepare(
          `UPDATE publishing_jobs SET status = 'canceled', stage = 'canceled', updated_at = ? WHERE owner_uid = ? AND id IN (${ids.map(() => '?').join(',')})`,
        )
        .run(now, uid, ...ids);
      canceled = info.changes;
    }
    addOwnerLog(db, uid, 'cancel', `Bulk-canceled ${canceled} queued/scheduled job(s).`);
    res.json({ canceled });
  });

  app.get('/api/scheduler/status', requireAuth, (_req, res) => {
    res.json({ paused: isSchedulerPaused() });
  });

  app.post('/api/scheduler/pause', requireAuth, (req: AuthedRequest, res) => {
    setSchedulerPaused(true);
    addOwnerLog(db, req.authUser!.uid, 'scheduler', 'Queue processing paused by user.');
    res.json({ paused: true });
  });

  app.post('/api/scheduler/resume', requireAuth, (req: AuthedRequest, res) => {
    setSchedulerPaused(false);
    addOwnerLog(db, req.authUser!.uid, 'scheduler', 'Queue processing resumed by user.');
    void processNextPendingJob(db);
    res.json({ paused: false });
  });

  // --- Explicit Live Publishing (Simulation-Guarded & Approval-Gated) ---
  app.post('/api/publish/youtube/:content_id', requireAuth, async (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const contentId = Number(req.params.content_id);
    try {
      const result = await publishToYouTube(
        db,
        uid,
        contentId,
        {
          privacyStatus: req.body?.privacy_status || 'private',
          publishAt: req.body?.publish_at || null,
          confirmLive: Boolean(req.body?.confirm_live),
          title: typeof req.body?.title === 'string' ? req.body.title : undefined,
          captionText: typeof req.body?.caption_text === 'string' ? req.body.caption_text : undefined,
          uploadSubtitles: req.body?.upload_subtitles !== false,
          subtitleLanguage: typeof req.body?.subtitle_language === 'string' ? req.body.subtitle_language : undefined,
          srtContent: typeof req.body?.srt_content === 'string' ? req.body.srt_content : undefined,
        },
        fetchFn,
      );
      res.json(result);
    } catch (err) {
      const status = (err as { status?: number })?.status || 400;
      res.status(status).json({ detail: err instanceof Error ? err.message : 'YouTube upload failed' });
    }
  });

  app.post('/api/publish/instagram/:content_id', requireAuth, async (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const contentId = Number(req.params.content_id);
    try {
      const result = await publishToInstagramReel(
        db,
        uid,
        contentId,
        {
          caption: typeof req.body?.caption === 'string' ? req.body.caption : undefined,
          shareToFeed: req.body?.share_to_feed !== false,
          confirmLive: Boolean(req.body?.confirm_live),
          includeSubtitlesInCaption: Boolean(req.body?.include_subtitles_in_caption),
        },
        fetchFn,
      );
      res.json(result);
    } catch (err) {
      const status = (err as { status?: number })?.status || 400;
      res.status(status).json({ detail: err instanceof Error ? err.message : 'Instagram Reel publish failed' });
    }
  });

  app.get('/api/published', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const rows = db
      .prepare('SELECT * FROM published_posts WHERE owner_uid = ? ORDER BY published_at DESC LIMIT 100')
      .all(uid);
    res.json(rows);
  });

  // --- Real Platform Analytics ---
  app.get('/api/analytics/:channel_id', requireAuth, async (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const channelId = Number(req.params.channel_id);
    const days = Number(req.query.days || 28);
    try {
      const result = await fetchChannelAnalytics(db, uid, channelId, days, fetchFn);
      res.json(result);
    } catch (err) {
      const status = (err as { status?: number })?.status || 400;
      res.status(status).json({ detail: err instanceof Error ? err.message : 'Analytics fetch failed' });
    }
  });

  app.get('/api/analytics/:channel_id/history', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const channelId = Number(req.params.channel_id);
    const rows = db
      .prepare('SELECT * FROM analytics_snapshots WHERE owner_uid = ? AND channel_id = ? ORDER BY fetched_at DESC LIMIT 20')
      .all(uid, channelId) as Array<Record<string, unknown>>;
    res.json(rows.map((r) => ({ ...r, metrics: JSON.parse(String(r.metrics_json || '{}')) })));
  });

  // --- Settings & Logs ---
  app.get('/api/settings', requireAuth, async (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const userSettings = getOrInitUserSettings(db, uid);
    const toolchain = await detectMediaToolchain();
    const requestOrigin =
      typeof req.query.origin === 'string' && req.query.origin.trim()
        ? req.query.origin.trim()
        : typeof req.headers.origin === 'string' && req.headers.origin.trim()
          ? req.headers.origin.trim()
          : `${req.protocol}://${req.get('host')}`;
    res.json({
      simulation_mode: Boolean(userSettings.simulation_mode),
      automation_enabled: Boolean(userSettings.automation_enabled),
      free_tier_only: Boolean(userSettings.free_tier_only),
      llm_provider: userSettings.llm_provider,
      gemini_model: userSettings.gemini_model || config.geminiModel,
      ollama_url: userSettings.ollama_url || config.ollamaUrl,
      ollama_model: userSettings.ollama_model || config.ollamaModel,
      tts_provider: userSettings.tts_provider,
      tts_voice: userSettings.tts_voice || config.geminiTtsVoice || 'Kore',
      timezone: config.timezone,
      gemini_configured: Boolean(config.geminiApiKey),
      ollama_configured: Boolean(userSettings.ollama_url || config.ollamaUrl),
      google_oauth_configured: Boolean(config.googleClientId && config.googleClientSecret),
      meta_oauth_configured: Boolean(config.metaAppId && config.metaAppSecret),
      youtube_redirect_uri: getRedirectUri('youtube', requestOrigin),
      meta_redirect_uri: getRedirectUri('instagram', requestOrigin),
      legacy_redirect_uri_ignored:
        isLegacyDeadPort8000Redirect(config.googleRedirectUri) ||
        isLegacyDeadPort8000Redirect(config.metaRedirectUri),
      firebase_configured: Boolean(firebaseConfig.projectId && firebaseConfig.apiKey),
      default_bucket: config.defaultBucket,
      app_secret_source: config.appSecretSource,
      toolchain,
      storage: getMediaStorageStatus(),
    });
  });

  app.patch('/api/settings', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    getOrInitUserSettings(db, uid);
    const updates: string[] = [];
    const params: unknown[] = [];

    if (typeof req.body?.simulation_mode === 'boolean') {
      updates.push('simulation_mode = ?');
      params.push(req.body.simulation_mode ? 1 : 0);
    }
    if (typeof req.body?.automation_enabled === 'boolean') {
      if (req.body.automation_enabled && !req.body?.confirm_automation) {
        return res.status(400).json({ detail: 'Enabling automation requires explicit confirmation (confirm_automation=true).' });
      }
      updates.push('automation_enabled = ?');
      params.push(req.body.automation_enabled ? 1 : 0);
    }
    if (typeof req.body?.free_tier_only === 'boolean') {
      updates.push('free_tier_only = ?');
      params.push(req.body.free_tier_only ? 1 : 0);
    }
    if (req.body?.llm_provider === 'gemini' || req.body?.llm_provider === 'ollama') {
      updates.push('llm_provider = ?');
      params.push(req.body.llm_provider);
    }
    if (typeof req.body?.gemini_model === 'string') {
      updates.push('gemini_model = ?');
      params.push(req.body.gemini_model.trim().slice(0, 120));
    }
    if (typeof req.body?.ollama_url === 'string') {
      try {
        const normalizedUrl = validateOllamaUrl(req.body.ollama_url);
        updates.push('ollama_url = ?');
        params.push(normalizedUrl.slice(0, 300));
      } catch (err) {
        return res.status(400).json({ detail: err instanceof Error ? err.message : 'Invalid Ollama URL.' });
      }
    }
    if (typeof req.body?.ollama_model === 'string') {
      updates.push('ollama_model = ?');
      params.push(req.body.ollama_model.trim().slice(0, 120));
    }
    if (req.body?.tts_provider === 'none' || req.body?.tts_provider === 'gemini' || req.body?.tts_provider === 'elevenlabs') {
      updates.push('tts_provider = ?');
      params.push(req.body.tts_provider);
    }
    if (typeof req.body?.tts_voice === 'string' && VALID_GEMINI_TTS_VOICES.includes(req.body.tts_voice as (typeof VALID_GEMINI_TTS_VOICES)[number])) {
      updates.push('tts_voice = ?');
      params.push(req.body.tts_voice);
    }
    if (updates.length > 0) {
      updates.push('updated_at = ?');
      params.push(nowIso(), uid);
      db.prepare(`UPDATE user_settings SET ${updates.join(', ')} WHERE owner_uid = ?`).run(...params);
    }
    res.json(getOrInitUserSettings(db, uid));
  });

  // --- Free-Tier AI Channel Automation Agent ---
  app.get('/api/agent/runs', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const channelId = req.query.channel_id ? Number(req.query.channel_id) : null;
    const rows = (
      channelId
        ? db
            .prepare(
              `SELECT ar.*, c.name AS channel_name, c.platform AS channel_platform
               FROM agent_runs ar
               JOIN channels c ON c.id = ar.channel_id
               WHERE ar.owner_uid = ? AND ar.channel_id = ?
               ORDER BY ar.created_at DESC LIMIT 30`,
            )
            .all(uid, channelId)
        : db
            .prepare(
              `SELECT ar.*, c.name AS channel_name, c.platform AS channel_platform
               FROM agent_runs ar
               JOIN channels c ON c.id = ar.channel_id
               WHERE ar.owner_uid = ?
               ORDER BY ar.created_at DESC LIMIT 30`,
            )
            .all(uid)
    ) as Array<Record<string, unknown>>;

    res.json(
      rows.map((r) => ({
        ...r,
        steps: JSON.parse(String(r.steps_json || '[]')),
        actions: JSON.parse(String(r.actions_json || '[]')),
      })),
    );
  });

  app.patch('/api/channels/:channel_id/agent-policy', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const channelId = Number(req.params.channel_id);
    const channel = db.prepare('SELECT id FROM channels WHERE id = ? AND owner_uid = ?').get(channelId, uid);
    if (!channel) return res.status(404).json({ detail: 'Channel not found' });

    const updates: string[] = [];
    const params: unknown[] = [];
    if (typeof req.body?.agent_enabled === 'boolean') {
      updates.push('agent_enabled = ?');
      params.push(req.body.agent_enabled ? 1 : 0);
    }
    if (typeof req.body?.agent_auto_approve === 'boolean') {
      updates.push('agent_auto_approve = ?');
      params.push(req.body.agent_auto_approve ? 1 : 0);
    }
    if (typeof req.body?.agent_goal === 'string') {
      updates.push('agent_goal = ?');
      params.push(req.body.agent_goal.trim().slice(0, 400));
    }
    if (updates.length > 0) {
      updates.push('updated_at = ?');
      params.push(nowIso(), channelId, uid);
      db.prepare(`UPDATE channels SET ${updates.join(', ')} WHERE id = ? AND owner_uid = ?`).run(...params);
    }
    const updated = db.prepare('SELECT * FROM channels WHERE id = ? AND owner_uid = ?').get(channelId, uid) as Record<string, unknown>;
    res.json({
      ...updated,
      agent_enabled: Boolean(updated.agent_enabled),
      agent_auto_approve: Boolean(updated.agent_auto_approve),
    });
  });

  app.post('/api/agent/run', requireAuth, async (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const channelId = Number(req.body?.channel_id);
    if (!Number.isInteger(channelId) || channelId <= 0) {
      return res.status(422).json({ detail: 'channel_id is required' });
    }
    try {
      const result = await runChannelAutomationAgent(db, uid, {
        channelId,
        goal: typeof req.body?.goal === 'string' ? req.body.goal : undefined,
        triggerType: 'manual',
        allowAutoApprove: typeof req.body?.allow_auto_approve === 'boolean' ? req.body.allow_auto_approve : undefined,
      });
      void processNextPendingJob(db);
      res.status(200).json(result);
    } catch (err) {
      if (err instanceof ProviderError) {
        return res.status(err.status).json({ detail: err.message, code: err.code });
      }
      const status = (err as { status?: number })?.status || 500;
      res.status(status).json({ detail: redactSecrets(err) });
    }
  });

  // --- Live Conversational AI Manager (Text + Voice + Analytics Commands) ---
  app.get('/api/agent/chat', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const channelId = req.query.channel_id ? Number(req.query.channel_id) : null;
    const rows = (
      channelId
        ? db
            .prepare(
              `SELECT * FROM agent_messages
               WHERE owner_uid = ? AND channel_id = ?
               ORDER BY id DESC LIMIT 60`,
            )
            .all(uid, channelId)
        : db
            .prepare(
              `SELECT * FROM agent_messages
               WHERE owner_uid = ?
               ORDER BY id DESC LIMIT 60`,
            )
            .all(uid)
    ) as Array<Record<string, unknown>>;
    rows.reverse();

    res.json(
      rows.map((r) => ({
        id: Number(r.id),
        channel_id: Number(r.channel_id),
        role: String(r.role),
        text: String(r.text || ''),
        actions: JSON.parse(String(r.actions_json || '[]')),
        steps: JSON.parse(String(r.steps_json || '[]')),
        analytics: JSON.parse(String(r.analytics_json || '{}')),
        provider: String(r.provider || ''),
        model: String(r.model || ''),
        created_at: String(r.created_at),
      })),
    );
  });

  app.post('/api/agent/chat', requireAuth, async (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const channelId = Number(req.body?.channel_id);
    if (!Number.isInteger(channelId) || channelId <= 0) {
      return res.status(422).json({ detail: 'channel_id is required' });
    }
    const message = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
    if (!message) {
      return res.status(422).json({ detail: 'Message is required' });
    }
    try {
      const result = await converseWithChannelAgent(db, uid, {
        channelId,
        message,
        speakReply: Boolean(req.body?.speak_reply),
        allowLivePublish: Boolean(req.body?.allow_live_publish),
        allowAutoApprove: typeof req.body?.allow_auto_approve === 'boolean' ? req.body.allow_auto_approve : undefined,
        ttsVoice: typeof req.body?.tts_voice === 'string' ? req.body.tts_voice : undefined,
        fetchFn,
      });
      void processNextPendingJob(db);
      res.status(200).json(result);
    } catch (err) {
      if (err instanceof ProviderError) {
        return res.status(err.status).json({ detail: err.message, code: err.code });
      }
      const status = (err as { status?: number })?.status || 500;
      res.status(status).json({ detail: redactSecrets(err) });
    }
  });

  app.delete('/api/agent/chat', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const channelId = req.query.channel_id ? Number(req.query.channel_id) : null;
    const info = channelId
      ? db.prepare('DELETE FROM agent_messages WHERE owner_uid = ? AND channel_id = ?').run(uid, channelId)
      : db.prepare('DELETE FROM agent_messages WHERE owner_uid = ?').run(uid);
    res.json({ cleared: info.changes });
  });

  app.post('/api/agent/transcribe', requireAuth, (req: AuthedRequest, res) => {
    uploadAudio.single('file')(req, res, async (uploadErr) => {
      if (uploadErr) {
        const msg = uploadErr instanceof Error ? uploadErr.message : 'Audio upload failed';
        const status = /File too large/i.test(msg) ? 413 : 400;
        return res.status(status).json({ detail: msg });
      }
      try {
        let buf: Buffer | null = null;
        let mimeType = 'audio/webm';
        if (req.file?.buffer) {
          buf = req.file.buffer;
          mimeType = req.file.mimetype || 'audio/webm';
        } else if (typeof req.body?.audio_base64 === 'string' && req.body.audio_base64.trim()) {
          buf = Buffer.from(req.body.audio_base64.trim(), 'base64');
          mimeType = typeof req.body?.mime_type === 'string' ? req.body.mime_type : 'audio/webm';
        }
        if (!buf || buf.length === 0) {
          return res.status(400).json({ detail: 'Audio file or audio_base64 is required.' });
        }
        const result = await transcribeAudioBuffer(buf, mimeType);
        res.json(result);
      } catch (err) {
        const status = (err as { status?: number })?.status || 500;
        res.status(status).json({ detail: redactSecrets(err) });
      }
    });
  });

  app.get('/api/logs', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const rows = db
      .prepare('SELECT * FROM system_logs WHERE owner_uid = ? ORDER BY created_at DESC LIMIT 120')
      .all(uid) as Array<{ message: string; [k: string]: unknown }>;
    res.json(rows.map((r) => ({ ...r, message: redactSecrets(r.message) })));
  });

  // --- Cloud Firestore Workspace Snapshot Sync (Survives Container Republishes) ---
  app.get('/api/workspace/export', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    ensureOwnerCloudIds(db, uid);
    const userSettings = getOrInitUserSettings(db, uid);

    const channels = (
      db
        .prepare(
          `SELECT c.*, COALESCE(n.name, 'Other') AS niche_name
           FROM channels c
           LEFT JOIN niches n ON n.id = c.niche_id
           WHERE c.owner_uid = ?
           ORDER BY c.created_at ASC`,
        )
        .all(uid) as Array<Record<string, unknown>>
    ).map((r) => ({
      cloud_id: String(r.cloud_id),
      name: String(r.name || ''),
      platform: String(r.platform || 'youtube'),
      niche_name: String(r.niche_name || 'Other'),
      language: String(r.language || 'English'),
      audience: String(r.audience || ''),
      content_kind: String(r.content_kind || r.style || 'Educational Explainer'),
      content_brief: String(r.content_brief || ''),
      preferred_feed_url: String(r.preferred_feed_url || ''),
      tone: String(r.tone || 'Clear and informative'),
      duration_seconds: Number(r.duration_seconds || 35),
      subtitle_style: String(r.subtitle_style || 'Bold'),
      posts_per_day: Number(r.posts_per_day || 1),
      publish_window_start: String(r.publish_window_start || '08:00'),
      publish_window_end: String(r.publish_window_end || '22:00'),
      timezone: String(r.timezone || config.timezone),
      agent_enabled: Boolean(r.agent_enabled),
      agent_goal: String(r.agent_goal || ''),
      agent_auto_approve: Boolean(r.agent_auto_approve),
      active: Boolean(r.active),
      created_at: String(r.created_at),
      updated_at: String(r.updated_at),
    }));

    const trends = (
      db
        .prepare(
          `SELECT t.*, COALESCE(n.name, 'Other') AS niche_name, COALESCE(c.cloud_id, '') AS channel_cloud_id
           FROM trends t
           LEFT JOIN niches n ON n.id = t.niche_id
           LEFT JOIN channels c ON c.id = t.channel_id
           WHERE t.owner_uid = ?
           ORDER BY t.fetched_at DESC
           LIMIT 200`,
        )
        .all(uid) as Array<Record<string, unknown>>
    ).map((r) => ({
      cloud_id: String(r.cloud_id),
      channel_cloud_id: String(r.channel_cloud_id || ''),
      niche_name: String(r.niche_name || 'Other'),
      topic: String(r.topic || ''),
      source_title: String(r.source_title || ''),
      source_url: String(r.source_url || ''),
      publisher: String(r.publisher || ''),
      published_at: String(r.published_at || ''),
      verified: Boolean(r.verified),
      review_status: String(r.review_status || 'pending'),
      summary: String(r.summary || ''),
      fetched_at: String(r.fetched_at),
      reviewed_at: r.reviewed_at ? String(r.reviewed_at) : String(r.fetched_at),
    }));

    const drafts = (
      db
        .prepare(
          `SELECT cp.*, COALESCE(c.cloud_id, '') AS channel_cloud_id
           FROM content_projects cp
           JOIN channels c ON c.id = cp.channel_id
           WHERE cp.owner_uid = ?
           ORDER BY cp.created_at ASC
           LIMIT 250`,
        )
        .all(uid) as Array<Record<string, unknown>>
    ).map((r) => ({
      cloud_id: String(r.cloud_id),
      channel_cloud_id: String(r.channel_cloud_id),
      title: String(r.title || 'Untitled Draft'),
      hook: String(r.hook || ''),
      topic: String(r.topic || 'General'),
      language: String(r.language || 'English'),
      duration_seconds: Number(r.duration_seconds || 35),
      tone: String(r.tone || 'Educational'),
      script: String(r.script || ''),
      description: String(r.description || ''),
      hashtags: JSON.parse(String(r.hashtags_json || '[]')) as string[],
      subtitle_style: String(r.subtitle_style || 'Bold'),
      caption_text: String(r.caption_text || ''),
      approval_status: String(r.approval_status || 'pending_review'),
      status: String(r.status || 'draft'),
      staged_video_url: String(r.staged_video_url || ''),
      staged_storage_path: String(r.staged_storage_path || ''),
      batch_id: String(r.batch_id || ''),
      wave_index: Number(r.wave_index || 0),
      auto_render: Boolean(r.auto_render),
      include_narration: Boolean(r.include_narration),
      auto_publish: Boolean(r.auto_publish),
      scheduled_publish_at: String(r.scheduled_publish_at || ''),
      provider_name: String(r.provider_name || ''),
      model_id: String(r.model_id || ''),
      created_at: String(r.created_at),
      updated_at: String(r.updated_at),
    }));

    const published = (
      db
        .prepare(
          `SELECT pp.*, COALESCE(c.cloud_id, '') AS channel_cloud_id, COALESCE(cp.cloud_id, '') AS content_cloud_id
           FROM published_posts pp
           JOIN channels c ON c.id = pp.channel_id
           JOIN content_projects cp ON cp.id = pp.content_id
           WHERE pp.owner_uid = ?
           ORDER BY pp.published_at DESC
           LIMIT 200`,
        )
        .all(uid) as Array<Record<string, unknown>>
    )
      .filter((r) => Boolean(r.channel_cloud_id) && Boolean(r.content_cloud_id))
      .map((r) => ({
        cloud_id: String(r.cloud_id),
        channel_cloud_id: String(r.channel_cloud_id),
        content_cloud_id: String(r.content_cloud_id),
        platform: String(r.platform),
        platform_post_id: String(r.platform_post_id),
        platform_url: String(r.platform_url || ''),
        privacy_status: String(r.privacy_status || 'private'),
        published_at: String(r.published_at),
      }));

    res.json({
      settings: {
        simulation_mode: Boolean(userSettings.simulation_mode),
        automation_enabled: Boolean(userSettings.automation_enabled),
        free_tier_only: Boolean(userSettings.free_tier_only),
        llm_provider: userSettings.llm_provider,
        gemini_model: userSettings.gemini_model,
        ollama_url: userSettings.ollama_url,
        ollama_model: userSettings.ollama_model,
        tts_provider: userSettings.tts_provider,
        tts_voice: userSettings.tts_voice || 'Kore',
        updated_at: userSettings.updated_at,
      },
      channels,
      trends,
      drafts,
      published,
    });
  });

  app.post('/api/workspace/restore', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const now = nowIso();
    const idRe = /^[a-zA-Z0-9_-]{1,128}$/;

    const bodySettings =
      req.body?.settings && typeof req.body.settings === 'object' ? (req.body.settings as Record<string, unknown>) : null;
    const cloudChannels = Array.isArray(req.body?.channels) ? req.body.channels.slice(0, 100) : [];
    const cloudTrends = Array.isArray(req.body?.trends) ? req.body.trends.slice(0, 250) : [];
    const cloudDrafts = Array.isArray(req.body?.drafts) ? req.body.drafts.slice(0, 300) : [];
    const cloudPublished = Array.isArray(req.body?.published) ? req.body.published.slice(0, 250) : [];

    let restoredChannels = 0;
    let restoredTrends = 0;
    let restoredDrafts = 0;
    let restoredPublished = 0;
    let settingsRestored = false;

    const resolveOrCreateNicheId = (nicheNameRaw: unknown): number => {
      const cleanName = String(nicheNameRaw || 'Other').trim().slice(0, 100) || 'Other';
      const existing = db
        .prepare('SELECT id FROM niches WHERE LOWER(name) = LOWER(?) AND (owner_uid IS NULL OR owner_uid = ?) LIMIT 1')
        .get(cleanName, uid) as { id: number } | undefined;
      if (existing) return existing.id;
      const ins = db
        .prepare("INSERT INTO niches (owner_uid, name, description, sensitivity, research_rules_json, created_at) VALUES (?, ?, '', 'standard', '{}', ?)")
        .run(uid, cleanName, now);
      return Number(ins.lastInsertRowid);
    };

    const tx = db.transaction(() => {
      ensureOwnerCloudIds(db, uid);
      const localChannelCount = (
        db.prepare('SELECT COUNT(*) as c FROM channels WHERE owner_uid = ?').get(uid) as { c: number }
      ).c;
      const localDraftCount = (
        db.prepare('SELECT COUNT(*) as c FROM content_projects WHERE owner_uid = ?').get(uid) as { c: number }
      ).c;
      const localSettings = getOrInitUserSettings(db, uid);

      // Restore user settings when container is fresh (empty local workspace) or cloud timestamp is newer
      const cloudSettingsUpdatedAt = typeof bodySettings?.updatedAt === 'string' ? bodySettings.updatedAt : '';
      const shouldRestoreSettings =
        Boolean(bodySettings) &&
        ((localChannelCount === 0 && localDraftCount === 0) ||
          (cloudSettingsUpdatedAt && cloudSettingsUpdatedAt > localSettings.updated_at));

      if (shouldRestoreSettings && bodySettings) {
        let safeOllamaUrl = localSettings.ollama_url;
        if (typeof bodySettings.ollamaUrl === 'string') {
          try {
            safeOllamaUrl = validateOllamaUrl(bodySettings.ollamaUrl).slice(0, 300);
          } catch {
            // ignore invalid stored URL
          }
        }
        const llmProvider = bodySettings.llmProvider === 'ollama' ? 'ollama' : 'gemini';
        const ttsProvider =
          bodySettings.ttsProvider === 'gemini' || bodySettings.ttsProvider === 'elevenlabs'
            ? bodySettings.ttsProvider
            : 'none';
        const ttsVoice = VALID_GEMINI_TTS_VOICES.includes(String(bodySettings.ttsVoice || '') as (typeof VALID_GEMINI_TTS_VOICES)[number])
          ? String(bodySettings.ttsVoice)
          : localSettings.tts_voice || 'Kore';
        db.prepare(
          `UPDATE user_settings
           SET simulation_mode = ?, automation_enabled = ?, free_tier_only = ?,
               llm_provider = ?, gemini_model = ?, ollama_url = ?, ollama_model = ?,
               tts_provider = ?, tts_voice = ?, updated_at = ?
           WHERE owner_uid = ?`,
        ).run(
          typeof bodySettings.simulationMode === 'boolean' ? (bodySettings.simulationMode ? 1 : 0) : localSettings.simulation_mode,
          typeof bodySettings.automationEnabled === 'boolean' ? (bodySettings.automationEnabled ? 1 : 0) : localSettings.automation_enabled,
          typeof bodySettings.freeTierOnly === 'boolean' ? (bodySettings.freeTierOnly ? 1 : 0) : localSettings.free_tier_only,
          llmProvider,
          String(bodySettings.geminiModel ?? localSettings.gemini_model).slice(0, 120),
          safeOllamaUrl,
          String(bodySettings.ollamaModel ?? localSettings.ollama_model).slice(0, 120),
          ttsProvider,
          ttsVoice,
          cloudSettingsUpdatedAt || now,
          uid,
        );
        settingsRestored = true;
      }

      // 1. Restore Channels
      const channelMap = new Map<string, number>();
      const existingChannels = db
        .prepare('SELECT id, cloud_id, updated_at FROM channels WHERE owner_uid = ? AND cloud_id IS NOT NULL')
        .all(uid) as Array<{ id: number; cloud_id: string; updated_at: string }>;
      for (const ec of existingChannels) {
        channelMap.set(ec.cloud_id, ec.id);
      }

      for (const raw of cloudChannels) {
        if (!raw || typeof raw !== 'object') continue;
        const c = raw as Record<string, unknown>;
        const cloudId = String(c.id || c.cloud_id || '').trim();
        const name = String(c.name || '').trim().slice(0, 160);
        const platform = c.platform === 'instagram' ? 'instagram' : c.platform === 'youtube' ? 'youtube' : '';
        if (!idRe.test(cloudId) || !name || !platform) continue;

        const existingLocalId = channelMap.get(cloudId);
        if (existingLocalId) continue;

        const nicheId = resolveOrCreateNicheId(c.nicheName ?? c.niche_name);
        const contentKind = String(c.contentKind ?? c.content_kind ?? 'Educational Explainer').slice(0, 80);
        const createdAt = typeof c.createdAt === 'string' ? c.createdAt : now;
        const updatedAt = typeof c.updatedAt === 'string' ? c.updatedAt : createdAt;

        const ins = db
          .prepare(
            `INSERT INTO channels (
               owner_uid, cloud_id, name, platform, niche_id, language, audience, style, tone,
               content_kind, content_brief, preferred_feed_url,
               duration_seconds, subtitle_style, posts_per_day,
               publish_window_start, publish_window_end, timezone, automation_mode,
               agent_enabled, agent_goal, agent_auto_approve,
               approval_required, active, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'manual', ?, ?, ?, 1, ?, ?, ?)`,
          )
          .run(
            uid,
            cloudId,
            name,
            platform,
            nicheId,
            String(c.language || 'English').slice(0, 40),
            String(c.audience || '').slice(0, 200),
            contentKind,
            String(c.tone || 'Clear and informative').slice(0, 80),
            contentKind,
            String(c.contentBrief ?? c.content_brief ?? '').slice(0, 300),
            String(c.preferredFeedUrl ?? c.preferred_feed_url ?? '').slice(0, 300),
            Math.min(180, Math.max(10, Math.round(Number(c.durationSeconds ?? c.duration_seconds) || 35))),
            ['Bold', 'Minimal', 'High Contrast', 'None'].includes(String(c.subtitleStyle ?? c.subtitle_style))
              ? String(c.subtitleStyle ?? c.subtitle_style)
              : 'Bold',
            Math.min(20, Math.max(1, Math.round(Number(c.postsPerDay ?? c.posts_per_day) || 1))),
            String(c.publishWindowStart ?? c.publish_window_start ?? '08:00').slice(0, 5),
            String(c.publishWindowEnd ?? c.publish_window_end ?? '22:00').slice(0, 5),
            String(c.timezone || config.timezone).slice(0, 80),
            c.agentEnabled || c.agent_enabled ? 1 : 0,
            String(c.agentGoal ?? c.agent_goal ?? '').slice(0, 400),
            c.agentAutoApprove || c.agent_auto_approve ? 1 : 0,
            c.active === false ? 0 : 1,
            createdAt,
            updatedAt,
          );
        const newChId = Number(ins.lastInsertRowid);
        db.prepare('INSERT OR IGNORE INTO platform_accounts (owner_uid, channel_id, platform, connected, updated_at) VALUES (?, ?, ?, 0, ?)').run(
          uid,
          newChId,
          platform,
          now,
        );
        channelMap.set(cloudId, newChId);
        restoredChannels++;
      }

      // 2. Restore Trends
      const existingTrendIds = new Set(
        (
          db.prepare('SELECT cloud_id FROM trends WHERE owner_uid = ? AND cloud_id IS NOT NULL').all(uid) as Array<{
            cloud_id: string;
          }>
        ).map((r) => r.cloud_id),
      );
      for (const raw of cloudTrends) {
        if (!raw || typeof raw !== 'object') continue;
        const t = raw as Record<string, unknown>;
        const cloudId = String(t.id || t.cloud_id || '').trim();
        const sourceTitle = String(t.sourceTitle ?? t.source_title ?? '').trim().slice(0, 300);
        const sourceUrl = String(t.sourceUrl ?? t.source_url ?? '').trim().slice(0, 500);
        const topic = String(t.topic || '').trim().slice(0, 300);
        if (!idRe.test(cloudId) || !sourceTitle || !sourceUrl || !topic) continue;
        if (existingTrendIds.has(cloudId)) continue;

        const nicheId = resolveOrCreateNicheId(t.nicheName ?? t.niche_name);
        const chCloudId = String(t.channelId ?? t.channel_cloud_id ?? '').trim();
        const localChannelId = chCloudId ? channelMap.get(chCloudId) || null : null;
        const reviewStatus = ['pending', 'approved', 'rejected'].includes(String(t.reviewStatus ?? t.review_status))
          ? String(t.reviewStatus ?? t.review_status)
          : 'pending';
        const fetchedAt = typeof t.createdAt === 'string' ? t.createdAt : now;
        const updatedAt = typeof t.updatedAt === 'string' ? t.updatedAt : fetchedAt;

        db.prepare(
          `INSERT INTO trends (
             owner_uid, cloud_id, niche_id, channel_id, topic, source_title, source_url, publisher,
             published_at, fetched_at, verified, review_status, reviewed_at, summary
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(owner_uid, niche_id, source_url) DO UPDATE SET
             cloud_id = COALESCE(trends.cloud_id, excluded.cloud_id),
             review_status = excluded.review_status,
             verified = excluded.verified`,
        ).run(
          uid,
          cloudId,
          nicheId,
          localChannelId,
          topic,
          sourceTitle,
          sourceUrl,
          String(t.publisher || '').slice(0, 160),
          t.publishedAt ? String(t.publishedAt).slice(0, 64) : null,
          fetchedAt,
          t.verified === false ? 0 : 1,
          reviewStatus,
          reviewStatus !== 'pending' ? updatedAt : null,
          String(t.summary || '').slice(0, 2000),
        );
        existingTrendIds.add(cloudId);
        restoredTrends++;
      }

      // 3. Restore Content Drafts
      const draftMap = new Map<string, number>();
      const existingDrafts = db
        .prepare('SELECT id, cloud_id FROM content_projects WHERE owner_uid = ? AND cloud_id IS NOT NULL')
        .all(uid) as Array<{ id: number; cloud_id: string }>;
      for (const ed of existingDrafts) {
        draftMap.set(ed.cloud_id, ed.id);
      }

      for (const raw of cloudDrafts) {
        if (!raw || typeof raw !== 'object') continue;
        const d = raw as Record<string, unknown>;
        const cloudId = String(d.id || d.cloud_id || '').trim();
        const chCloudId = String(d.channelId ?? d.channel_cloud_id ?? '').trim();
        const title = String(d.title || '').trim().slice(0, 300);
        const topic = String(d.topic || 'General').trim().slice(0, 300);
        if (!idRe.test(cloudId) || !title) continue;
        if (draftMap.has(cloudId)) continue;

        const localChannelId = channelMap.get(chCloudId);
        if (!localChannelId) continue;

        const stagedUrl = String(d.stagedVideoUrl ?? d.staged_video_url ?? '').slice(0, 1500);
        const rawStatus = String(d.status || 'draft');
        const restoredStatus =
          rawStatus === 'rendering'
            ? stagedUrl
              ? 'ready'
              : 'draft'
            : ['queued', 'draft', 'rendering', 'ready', 'published', 'failed', 'canceled'].includes(rawStatus)
              ? rawStatus
              : 'draft';
        const approvalStatus = ['pending_review', 'approved', 'rejected'].includes(
          String(d.approvalStatus ?? d.approval_status),
        )
          ? String(d.approvalStatus ?? d.approval_status)
          : 'pending_review';
        const hashtags = Array.isArray(d.hashtags)
          ? d.hashtags.filter((x) => typeof x === 'string').slice(0, 20)
          : [];
        const createdAt = typeof d.createdAt === 'string' ? d.createdAt : now;
        const updatedAt = typeof d.updatedAt === 'string' ? d.updatedAt : createdAt;

        const ins = db
          .prepare(
            `INSERT INTO content_projects (
               owner_uid, cloud_id, channel_id, title, hook, topic, language, duration_seconds, tone,
               script, description, hashtags_json, subtitle_style, caption_text,
               approval_status, approved_at, status, staged_video_url, staged_storage_path,
               batch_id, wave_index, auto_render, include_narration, auto_publish,
               scheduled_publish_at, provider_name, model_id, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            uid,
            cloudId,
            localChannelId,
            title,
            String(d.hook || '').slice(0, 500),
            topic,
            String(d.language || 'English').slice(0, 40),
            Math.min(180, Math.max(5, Math.round(Number(d.durationSeconds ?? d.duration_seconds) || 35))),
            String(d.tone || 'Educational').slice(0, 80),
            String(d.script || '').slice(0, 8000),
            String(d.description || '').slice(0, 5000),
            JSON.stringify(hashtags),
            ['Bold', 'Minimal', 'High Contrast', 'None'].includes(String(d.subtitleStyle ?? d.subtitle_style))
              ? String(d.subtitleStyle ?? d.subtitle_style)
              : 'Bold',
            String(d.captionText ?? d.caption_text ?? '').slice(0, 5000),
            approvalStatus,
            approvalStatus === 'approved' ? updatedAt : null,
            restoredStatus,
            stagedUrl || null,
            String(d.stagedStoragePath ?? d.staged_storage_path ?? '').slice(0, 500) || null,
            String(d.batchId ?? d.batch_id ?? '').slice(0, 128) || null,
            Math.max(0, Math.min(1000, Math.round(Number(d.waveIndex ?? d.wave_index) || 0))),
            d.autoRender ? 1 : 0,
            d.includeNarration ? 1 : 0,
            d.autoPublish ? 1 : 0,
            String(d.scheduledPublishAt ?? d.scheduled_publish_at ?? '').slice(0, 64) || null,
            String(d.providerName ?? d.provider_name ?? '').slice(0, 40),
            String(d.modelId ?? d.model_id ?? '').slice(0, 120),
            createdAt,
            updatedAt,
          );
        draftMap.set(cloudId, Number(ins.lastInsertRowid));
        restoredDrafts++;
      }

      // 4. Restore Published Posts
      for (const raw of cloudPublished) {
        if (!raw || typeof raw !== 'object') continue;
        const p = raw as Record<string, unknown>;
        const cloudId = String(p.id || p.cloud_id || '').trim();
        const chCloudId = String(p.channelId ?? p.channel_cloud_id ?? '').trim();
        const drCloudId = String(p.contentId ?? p.content_cloud_id ?? '').trim();
        const platform = p.platform === 'instagram' ? 'instagram' : p.platform === 'youtube' ? 'youtube' : '';
        const platformPostId = String(p.platformPostId ?? p.platform_post_id ?? '').trim().slice(0, 200);
        if (!idRe.test(cloudId) || !platform || !platformPostId) continue;

        const localChannelId = channelMap.get(chCloudId);
        const localContentId = draftMap.get(drCloudId);
        if (!localChannelId || !localContentId) continue;

        const ins = db
          .prepare(
            `INSERT OR IGNORE INTO published_posts (
               owner_uid, cloud_id, channel_id, content_id, platform, platform_post_id, platform_url, privacy_status, published_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            uid,
            cloudId,
            localChannelId,
            localContentId,
            platform,
            platformPostId,
            String(p.platformUrl ?? p.platform_url ?? '').slice(0, 500),
            String(p.privacyStatus ?? p.privacy_status ?? 'private').slice(0, 40),
            String(p.publishedAt ?? p.published_at ?? now).slice(0, 64),
          );
        if (ins.changes > 0) restoredPublished++;
      }
    });

    tx();

    if (restoredChannels > 0 || restoredDrafts > 0 || restoredTrends > 0 || settingsRestored) {
      addOwnerLog(
        db,
        uid,
        'cloud-sync',
        `Restored workspace from Cloud Firestore (${restoredChannels} channel(s), ${restoredDrafts} draft(s), ${restoredTrends} source(s)).`,
      );
    }

    res.json({
      restored_channels: restoredChannels,
      restored_trends: restoredTrends,
      restored_drafts: restoredDrafts,
      restored_published: restoredPublished,
      settings_restored: settingsRestored,
    });
  });

  return app;
}
